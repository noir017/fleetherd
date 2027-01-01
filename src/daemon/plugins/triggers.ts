import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { CATCH_UP_GRACE_MS } from '../../core/schedule.js';
import { parseWhen, plannedAfter, type ScheduleWhen } from '../../core/schedule-time.js';
import { StateFile } from '../../platform/state-file.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import type { PluginEventBus } from './events.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

export const TRIGGERS_MANAGE_CAPABILITY = 'triggers.manage' as const;
export const TRIGGERS_EVENT_SOURCE = 'gateway.triggers' as const;

export const TRIGGERS_METHODS = {
  upsert: 'triggers.upsert',
  get: 'triggers.get',
  list: 'triggers.list',
  pause: 'triggers.pause',
  resume: 'triggers.resume',
  delete: 'triggers.delete',
} as const;

export const TRIGGER_EVENT_TYPES = {
  fired: 'trigger.fired',
  scheduleFailed: 'schedule.failed',
} as const;

export const DEFAULT_TRIGGER_GRACE_MS = CATCH_UP_GRACE_MS;
export const MAX_TRIGGER_GRACE_MS = 24 * 60 * 60_000;
export const MAX_TRIGGER_PAYLOAD_BYTES = 8 * 1024;
export const MAX_TRIGGERS_PER_PLUGIN = 100;

const LOOK_AGAIN_MS = 60_000;
const MAX_CATCH_UP_STEPS = 100_000;
const STORE_VERSION = 1;
const TRIGGER_KEY_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;

export type PluginTriggerState = 'active' | 'paused' | 'done';
export type PluginTriggerLastStatus = 'fired' | 'missed' | 'skipped_unavailable';

export interface PluginTriggerRecord {
  readonly triggerId: string;
  readonly pluginId: string;
  readonly key: string;
  readonly when: ScheduleWhen;
  readonly state: PluginTriggerState;
  readonly graceMs: number;
  readonly payload?: Record<string, unknown>;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastPlannedAt?: number;
  readonly lastFiredAt?: number;
  readonly lastStatus?: PluginTriggerLastStatus;
  readonly lastError?: string;
  readonly fireCount: number;
}

export interface PluginTriggerSummary {
  readonly triggerId: string;
  readonly pluginId: string;
  readonly key: string;
  readonly cron?: string;
  readonly at?: string;
  readonly tz: string;
  readonly state: PluginTriggerState;
  readonly graceMs: number;
  readonly payload?: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly nextPlannedAt?: string;
  readonly lastPlannedAt?: string;
  readonly lastFiredAt?: string;
  readonly lastStatus?: PluginTriggerLastStatus;
  readonly lastError?: string;
  readonly fireCount: number;
}

export interface PluginTriggerFiredEventData {
  readonly triggerId: string;
  readonly key: string;
  readonly pluginId: string;
  readonly plannedAt: string;
  readonly firedAt: string;
  readonly lateMs: number;
  readonly oneShot: boolean;
  readonly payload?: Record<string, unknown>;
}

export interface ScheduleFailedEventData {
  readonly taskId: string;
  readonly taskName: string;
  readonly kind: string;
  readonly error: string;
  readonly plannedAt: string;
  readonly failedAt: string;
  readonly topicId?: string;
  readonly platform?: string;
  readonly channel?: string;
  readonly thread?: string;
}

export interface PluginTriggerClock {
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
}

export interface PluginTriggerManagerOptions {
  readonly baseDir: string;
  readonly eventBus: PluginEventBus;
  readonly isPluginEnabled: (pluginId: string) => boolean;
  readonly isPluginReady: (pluginId: string) => boolean;
  readonly clock?: PluginTriggerClock;
  readonly defaultTz?: string;
  readonly onLog?: (message: string) => void;
}

const DEFAULT_CLOCK: PluginTriggerClock = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

const KeySchema = z.string().regex(TRIGGER_KEY_RE, 'invalid trigger key');
const TriggerIdSchema = z.string().min(1).max(64);

const UpsertParamsSchema = z
  .object({
    key: KeySchema,
    cron: z.string().min(1).max(256).optional(),
    at: z.string().min(1).max(128).optional(),
    tz: z.string().min(1).max(128).optional(),
    graceMs: z.number().int().min(0).max(MAX_TRIGGER_GRACE_MS).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((v) => (v.cron !== undefined) !== (v.at !== undefined), {
    message: 'exactly one of cron or at must be provided',
  });

const SelectorParamsSchema = z
  .object({
    triggerId: TriggerIdSchema.optional(),
    key: KeySchema.optional(),
  })
  .strict()
  .refine((v) => v.triggerId !== undefined || v.key !== undefined, {
    message: 'triggerId or key is required',
  });

const ListParamsSchema = z
  .object({
    state: z.enum(['active', 'paused', 'done']).optional(),
  })
  .strict();

function invalidParams(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, message, data);
}

function notFound(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, message, {
    reason: 'not_found',
    ...data,
  });
}

function permissionDenied(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, message, data);
}

function validatePayloadSize(payload: Record<string, unknown> | undefined): void {
  if (payload === undefined) return;
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  } catch {
    invalidParams('payload must be JSON-serializable');
  }
  if (bytes > MAX_TRIGGER_PAYLOAD_BYTES) {
    invalidParams(`payload exceeds ${MAX_TRIGGER_PAYLOAD_BYTES} bytes`, {
      maxBytes: MAX_TRIGGER_PAYLOAD_BYTES,
      actualBytes: bytes,
    });
  }
}

const StoredWhenSchema = z.union([
  z.object({ cron: z.string().min(1), tz: z.string().min(1) }).strict(),
  z.object({ at: z.number().finite(), tz: z.string().min(1) }).strict(),
]);

const StoredRecordSchema = z.object({
  triggerId: z.string().min(1),
  pluginId: z.string().min(1),
  key: z.string().min(1),
  when: StoredWhenSchema,
  state: z.enum(['active', 'paused', 'done']),
  graceMs: z.number().finite(),
  payload: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  lastPlannedAt: z.number().finite().optional(),
  lastFiredAt: z.number().finite().optional(),
  lastStatus: z.enum(['fired', 'missed', 'skipped_unavailable']).optional(),
  lastError: z.string().optional(),
  fireCount: z.number().finite(),
});

function parseStoredRecord(raw: unknown): PluginTriggerRecord | undefined {
  const parsed = StoredRecordSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const d = parsed.data;
  return {
    triggerId: d.triggerId,
    pluginId: d.pluginId,
    key: d.key,
    when: d.when,
    state: d.state,
    graceMs: Math.max(0, Math.min(MAX_TRIGGER_GRACE_MS, Math.floor(d.graceMs))),
    ...(d.payload !== undefined ? { payload: d.payload } : {}),
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    ...(d.lastPlannedAt !== undefined ? { lastPlannedAt: d.lastPlannedAt } : {}),
    ...(d.lastFiredAt !== undefined ? { lastFiredAt: d.lastFiredAt } : {}),
    ...(d.lastStatus !== undefined ? { lastStatus: d.lastStatus } : {}),
    ...(d.lastError !== undefined ? { lastError: d.lastError } : {}),
    fireCount: Math.max(0, Math.floor(d.fireCount)),
  };
}

function nextPlannedOf(record: PluginTriggerRecord, now: number): number | undefined {
  if (record.state !== 'active') return undefined;
  const from = Math.max(now, record.lastPlannedAt ?? -Infinity);
  return plannedAfter(record.when, from);
}

function summarizeTrigger(record: PluginTriggerRecord, now: number): PluginTriggerSummary {
  const next = nextPlannedOf(record, now);
  return {
    triggerId: record.triggerId,
    pluginId: record.pluginId,
    key: record.key,
    ...('cron' in record.when ? { cron: record.when.cron } : { at: new Date(record.when.at).toISOString() }),
    tz: record.when.tz,
    state: record.state,
    graceMs: record.graceMs,
    ...(record.payload !== undefined ? { payload: record.payload } : {}),
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
    ...(next !== undefined ? { nextPlannedAt: new Date(next).toISOString() } : {}),
    ...(record.lastPlannedAt !== undefined ? { lastPlannedAt: new Date(record.lastPlannedAt).toISOString() } : {}),
    ...(record.lastFiredAt !== undefined ? { lastFiredAt: new Date(record.lastFiredAt).toISOString() } : {}),
    ...(record.lastStatus !== undefined ? { lastStatus: record.lastStatus } : {}),
    ...(record.lastError !== undefined ? { lastError: record.lastError } : {}),
    fireCount: record.fireCount,
  };
}

function latestDueSlot(when: ScheduleWhen, first: number, now: number): number {
  let latest = first;
  for (let i = 0; i < MAX_CATCH_UP_STEPS; i++) {
    const after = plannedAfter(when, latest);
    if (after === undefined || after > now) break;
    latest = after;
  }
  return latest;
}

function defaultGraceMsForWhen(when: ScheduleWhen, refNow: number): number {
  if ('at' in when) return DEFAULT_TRIGGER_GRACE_MS;
  const first = plannedAfter(when, refNow);
  if (first === undefined) return DEFAULT_TRIGGER_GRACE_MS;
  const second = plannedAfter(when, first);
  if (second === undefined || second <= first) return DEFAULT_TRIGGER_GRACE_MS;
  const intervalMs = second - first;
  return Math.max(DEFAULT_TRIGGER_GRACE_MS, Math.min(MAX_TRIGGER_GRACE_MS, intervalMs));
}

export class PluginTriggerManager {
  private readonly filePath: string;
  private readonly stateFile: StateFile;
  private readonly eventBus: PluginEventBus;
  private readonly isPluginEnabled: (pluginId: string) => boolean;
  private readonly isPluginReady: (pluginId: string) => boolean;
  private readonly clock: PluginTriggerClock;
  private readonly defaultTz: string;
  private readonly onLog: (message: string) => void;
  private readonly records = new Map<string, PluginTriggerRecord>();
  private cancelTimer: (() => void) | null = null;
  private started = false;

  constructor(options: PluginTriggerManagerOptions) {
    this.filePath = path.join(options.baseDir, 'plugin-triggers.json');
    this.eventBus = options.eventBus;
    this.isPluginEnabled = options.isPluginEnabled;
    this.isPluginReady = options.isPluginReady;
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.defaultTz = options.defaultTz ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    this.onLog = options.onLog ?? ((msg) => console.log(msg));
    this.stateFile = new StateFile(this.filePath, {
      tag: 'plugins:triggers',
      unsaved: 'plugin trigger changes will not be saved',
      lost: 'Plugin triggers started empty.',
      log: this.onLog,
    });
    this.load();
    this.registerEventSource();
  }

  private registerEventSource(): void {
    this.eventBus.registerSource({
      name: TRIGGERS_EVENT_SOURCE,
      canReceive: (pluginId, event) => {
        if (event.type === TRIGGER_EVENT_TYPES.scheduleFailed) return true;
        const data = event.data as { pluginId?: unknown } | undefined;
        return data?.pluginId === pluginId;
      },
      onSubscribed: () => {
        if (this.started) this.look();
      },
      snapshot: (object, ctx) => {
        const pluginId = ctx?.pluginId;
        if (!pluginId) return { triggers: [] };
        if (object === '*' || object === '') {
          return { triggers: this.listTriggers(pluginId) };
        }
        const record = this.records.get(object);
        if (!record || record.pluginId !== pluginId) {
          return { trigger: null };
        }
        return { trigger: summarizeTrigger(record, this.clock.now()) };
      },
    });
  }

  private load(): void {
    const res = this.stateFile.read();
    if ('missing' in res) return;
    if ('damage' in res) {
      this.stateFile.recover(res.damage, () => this.save());
      return;
    }
    if (!Array.isArray(res.data.triggers)) {
      this.stateFile.recover('it has no triggers list', () => this.save());
      return;
    }
    for (const item of res.data.triggers) {
      const parsed = parseStoredRecord(item);
      if (parsed) this.records.set(parsed.triggerId, parsed);
    }
  }

  private save(): void {
    const body = JSON.stringify({ version: STORE_VERSION, triggers: [...this.records.values()] }, null, 2);
    try {
      this.stateFile.write(body);
    } catch (err) {
      this.onLog(`[plugins:triggers] failed to save ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  start(): void {
    this.started = true;
    this.look();
  }

  stop(): void {
    this.started = false;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  /** Re-evaluate immediately when a plugin finishes handshake or config changes. */
  onPluginReady(_pluginId: string): void {
    if (this.started) this.look();
  }

  /** Broadcast a gateway scheduled-task failure to plugins subscribed to `gateway.triggers`. */
  publishScheduleFailed(
    input: Omit<ScheduleFailedEventData, 'failedAt'> & { readonly failedAt?: string }
  ): void {
    const failedAt = input.failedAt ?? new Date(this.clock.now()).toISOString();
    const data: ScheduleFailedEventData = {
      taskId: input.taskId,
      taskName: input.taskName,
      kind: input.kind,
      error: input.error,
      plannedAt: input.plannedAt,
      failedAt,
      ...(input.topicId ? { topicId: input.topicId } : {}),
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.channel ? { channel: input.channel } : {}),
      ...(input.thread ? { thread: input.thread } : {}),
    };
    this.eventBus.publish({
      source: TRIGGERS_EVENT_SOURCE,
      object: input.taskId,
      type: TRIGGER_EVENT_TYPES.scheduleFailed,
      at: failedAt,
      data,
    });
  }

  reconcile(): void {
    if (this.started) this.look();
  }

  private findByKey(pluginId: string, key: string): PluginTriggerRecord | undefined {
    for (const rec of this.records.values()) {
      if (rec.pluginId === pluginId && rec.key === key) return rec;
    }
    return undefined;
  }

  private resolveOwned(
    pluginId: string,
    selector: { triggerId?: string; key?: string }
  ): PluginTriggerRecord {
    if (selector.triggerId !== undefined) {
      const rec = this.records.get(selector.triggerId);
      if (!rec) notFound(`trigger "${selector.triggerId}" not found`);
      if (rec.pluginId !== pluginId) {
        permissionDenied(`trigger "${selector.triggerId}" belongs to another plugin`);
      }
      return rec;
    }
    const rec = this.findByKey(pluginId, selector.key!);
    if (!rec) notFound(`trigger key "${selector.key}" not found`);
    return rec;
  }

  upsertTrigger(
    pluginId: string,
    params: z.infer<typeof UpsertParamsSchema>
  ): { trigger: PluginTriggerSummary; created: boolean } {
    validatePayloadSize(params.payload);
    const now = this.clock.now();
    const parsed = parseWhen(
      {
        ...(params.cron !== undefined ? { cron: params.cron } : {}),
        ...(params.at !== undefined ? { at: params.at } : {}),
        ...(params.tz !== undefined ? { tz: params.tz } : {}),
      },
      { now, defaultTz: this.defaultTz }
    );
    if ('error' in parsed) invalidParams(parsed.error);

    const existing = this.findByKey(pluginId, params.key);
    if (existing) {
      const updated: PluginTriggerRecord = {
        ...existing,
        when: parsed,
        state: existing.state === 'done' ? 'active' : existing.state,
        graceMs: params.graceMs ?? existing.graceMs,
        ...(params.payload !== undefined ? { payload: params.payload } : {}),
        updatedAt: now,
        lastPlannedAt: Math.max(existing.lastPlannedAt ?? -Infinity, now),
      };
      this.records.set(updated.triggerId, updated);
      this.save();
      if (this.started) this.look();
      return { trigger: summarizeTrigger(updated, now), created: false };
    }

    const ownedCount = [...this.records.values()].filter((r) => r.pluginId === pluginId).length;
    if (ownedCount >= MAX_TRIGGERS_PER_PLUGIN) {
      invalidParams(`plugin "${pluginId}" reached the maximum of ${MAX_TRIGGERS_PER_PLUGIN} triggers`);
    }

    const record: PluginTriggerRecord = {
      triggerId: `trg_${randomBytes(8).toString('hex')}`,
      pluginId,
      key: params.key,
      when: parsed,
      state: 'active',
      graceMs: params.graceMs ?? defaultGraceMsForWhen(parsed, now),
      ...(params.payload !== undefined ? { payload: params.payload } : {}),
      createdAt: now,
      updatedAt: now,
      fireCount: 0,
    };
    this.records.set(record.triggerId, record);
    this.save();
    if (this.started) this.look();
    return { trigger: summarizeTrigger(record, now), created: true };
  }

  getTrigger(pluginId: string, selector: { triggerId?: string; key?: string }): PluginTriggerSummary {
    const rec = this.resolveOwned(pluginId, selector);
    return summarizeTrigger(rec, this.clock.now());
  }

  listTriggers(pluginId: string, filter?: { state?: PluginTriggerState }): PluginTriggerSummary[] {
    const now = this.clock.now();
    const out: PluginTriggerSummary[] = [];
    for (const rec of this.records.values()) {
      if (rec.pluginId !== pluginId) continue;
      if (filter?.state && rec.state !== filter.state) continue;
      out.push(summarizeTrigger(rec, now));
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  pauseTrigger(pluginId: string, selector: { triggerId?: string; key?: string }): PluginTriggerSummary {
    const rec = this.resolveOwned(pluginId, selector);
    const now = this.clock.now();
    if (rec.state === 'done') invalidParams(`trigger "${rec.key}" has already completed`);
    if (rec.state === 'paused') return summarizeTrigger(rec, now);
    const updated: PluginTriggerRecord = { ...rec, state: 'paused', updatedAt: now };
    this.records.set(updated.triggerId, updated);
    this.save();
    if (this.started) this.look();
    return summarizeTrigger(updated, now);
  }

  resumeTrigger(pluginId: string, selector: { triggerId?: string; key?: string }): PluginTriggerSummary {
    const rec = this.resolveOwned(pluginId, selector);
    const now = this.clock.now();
    if (rec.state === 'done') invalidParams(`trigger "${rec.key}" has already completed`);
    if (rec.state === 'active') return summarizeTrigger(rec, now);
    const updated: PluginTriggerRecord = {
      ...rec,
      state: 'active',
      updatedAt: now,
      lastPlannedAt: Math.max(rec.lastPlannedAt ?? -Infinity, now),
    };
    this.records.set(updated.triggerId, updated);
    this.save();
    if (this.started) this.look();
    return summarizeTrigger(updated, now);
  }

  deleteTrigger(pluginId: string, selector: { triggerId?: string; key?: string }): { deleted: boolean } {
    if (selector.triggerId !== undefined) {
      const rec = this.records.get(selector.triggerId);
      if (!rec) return { deleted: false };
      if (rec.pluginId !== pluginId) {
        permissionDenied(`trigger "${selector.triggerId}" belongs to another plugin`);
      }
      this.records.delete(rec.triggerId);
      this.save();
      if (this.started) this.look();
      return { deleted: true };
    }
    const rec = this.findByKey(pluginId, selector.key!);
    if (!rec) return { deleted: false };
    this.records.delete(rec.triggerId);
    this.save();
    if (this.started) this.look();
    return { deleted: true };
  }

  private look(): void {
    if (!this.started) return;
    this.cancelTimer?.();
    this.cancelTimer = null;

    const now = this.clock.now();
    let wake: number | undefined;
    let dirty = false;

    for (const rec of [...this.records.values()]) {
      if (rec.state !== 'active') continue;
      const result = this.evaluateTrigger(rec, now);
      if (result.dirty) dirty = true;
      if (result.nextAt !== undefined) {
        wake = wake === undefined ? result.nextAt : Math.min(wake, result.nextAt);
      }
    }

    if (dirty) this.save();
    if (wake !== undefined) {
      const delay = Math.max(0, Math.min(wake - now, LOOK_AGAIN_MS));
      this.cancelTimer = this.clock.schedule(() => this.look(), delay);
    }
  }

  private evaluateTrigger(
    rec: PluginTriggerRecord,
    now: number
  ): { dirty: boolean; nextAt?: number } {
    const from = rec.lastPlannedAt ?? rec.createdAt;
    const first = plannedAfter(rec.when, from);
    if (first === undefined) {
      this.records.set(rec.triggerId, { ...rec, state: 'done', updatedAt: now });
      return { dirty: true };
    }
    if (first > now) return { dirty: false, nextAt: first };

    const latest = latestDueSlot(rec.when, first, now);
    const oneShot = 'at' in rec.when;
    if (now - latest > rec.graceMs) {
      return this.recordMissed(rec, latest, now, oneShot);
    }
    if (!this.isPluginEnabled(rec.pluginId)) {
      return this.recordDisabledSkip(rec, latest, now, oneShot);
    }
    if (!this.isPluginReady(rec.pluginId) || !this.eventBus.hasSubscriber(TRIGGERS_EVENT_SOURCE, rec.pluginId)) {
      // Hold due slot while the enabled plugin is restarting/booting or has not yet subscribed to gateway.triggers.
      const expiry = latest + rec.graceMs + 1;
      return { dirty: false, nextAt: Math.min(now + LOOK_AGAIN_MS, expiry) };
    }
    return this.fireTrigger(rec, latest, now, oneShot);
  }

  private recordMissed(
    rec: PluginTriggerRecord,
    planned: number,
    now: number,
    oneShot: boolean
  ): { dirty: boolean; nextAt?: number } {
    const updated: PluginTriggerRecord = {
      ...rec,
      state: oneShot ? 'done' : 'active',
      lastPlannedAt: planned,
      lastStatus: 'missed',
      lastError: `missed planned slot by ${now - planned}ms (grace ${rec.graceMs}ms)`,
      updatedAt: now,
    };
    this.records.set(rec.triggerId, updated);
    this.onLog(`[plugins:triggers] ${rec.pluginId}/${rec.key} missed slot ${new Date(planned).toISOString()}`);
    const nextAt = oneShot ? undefined : plannedAfter(updated.when, planned);
    return { dirty: true, ...(nextAt !== undefined ? { nextAt } : {}) };
  }

  private recordDisabledSkip(
    rec: PluginTriggerRecord,
    planned: number,
    now: number,
    oneShot: boolean
  ): { dirty: boolean; nextAt?: number } {
    const updated: PluginTriggerRecord = {
      ...rec,
      state: oneShot ? 'done' : 'active',
      lastPlannedAt: planned,
      lastStatus: 'skipped_unavailable',
      lastError: 'plugin is disabled or uninstalled',
      updatedAt: now,
    };
    this.records.set(rec.triggerId, updated);
    const nextAt = oneShot ? undefined : plannedAfter(updated.when, planned);
    return { dirty: true, ...(nextAt !== undefined ? { nextAt } : {}) };
  }

  private fireTrigger(
    rec: PluginTriggerRecord,
    planned: number,
    now: number,
    oneShot: boolean
  ): { dirty: boolean; nextAt?: number } {
    const { lastError: _cleared, ...base } = rec;
    const updated: PluginTriggerRecord = {
      ...base,
      state: oneShot ? 'done' : 'active',
      lastPlannedAt: planned,
      lastFiredAt: now,
      lastStatus: 'fired',
      fireCount: rec.fireCount + 1,
      updatedAt: now,
    };
    // Persist lastPlannedAt BEFORE emitting so a crash mid-delivery never fires the same slot twice.
    this.records.set(rec.triggerId, updated);
    this.save();

    const data: PluginTriggerFiredEventData = {
      triggerId: rec.triggerId,
      key: rec.key,
      pluginId: rec.pluginId,
      plannedAt: new Date(planned).toISOString(),
      firedAt: new Date(now).toISOString(),
      lateMs: Math.max(0, now - planned),
      oneShot,
      ...(rec.payload !== undefined ? { payload: rec.payload } : {}),
    };
    this.eventBus.publish({
      source: TRIGGERS_EVENT_SOURCE,
      object: rec.triggerId,
      type: TRIGGER_EVENT_TYPES.fired,
      at: data.firedAt,
      data,
    });

    const nextAt = oneShot ? undefined : plannedAfter(updated.when, planned);
    return { dirty: false, ...(nextAt !== undefined ? { nextAt } : {}) };
  }
}

export function createTriggersManageCapability(manager: PluginTriggerManager): PluginCapabilitySpec {
  return {
    name: TRIGGERS_MANAGE_CAPABILITY,
    methods: {
      [TRIGGERS_METHODS.upsert]: defineCapabilityMethod({
        paramsSchema: UpsertParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.upsertTrigger(ctx.pluginId, params),
      }),
      [TRIGGERS_METHODS.get]: defineCapabilityMethod({
        paramsSchema: SelectorParamsSchema,
        handler: (params, ctx) => ({ trigger: manager.getTrigger(ctx.pluginId, params) }),
      }),
      [TRIGGERS_METHODS.list]: defineCapabilityMethod({
        paramsSchema: ListParamsSchema,
        handler: (params, ctx) => ({ triggers: manager.listTriggers(ctx.pluginId, params) }),
      }),
      [TRIGGERS_METHODS.pause]: defineCapabilityMethod({
        paramsSchema: SelectorParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => ({ trigger: manager.pauseTrigger(ctx.pluginId, params) }),
      }),
      [TRIGGERS_METHODS.resume]: defineCapabilityMethod({
        paramsSchema: SelectorParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => ({ trigger: manager.resumeTrigger(ctx.pluginId, params) }),
      }),
      [TRIGGERS_METHODS.delete]: defineCapabilityMethod({
        paramsSchema: SelectorParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.deleteTrigger(ctx.pluginId, params),
      }),
    },
  };
}

export function registerTriggersManageCapability(
  registry: PluginCapabilityRegistry,
  manager: PluginTriggerManager
): void {
  registry.register(createTriggersManageCapability(manager));
}
