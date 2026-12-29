import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ConversationAddress } from '../../core/conversation.js';
import type { PlatformAdapter } from '../../platform/adapter.js';
import type { ButtonInteraction, ConversationId, InboundMessage } from '../../types.js';
import { turnFailureReason } from '../agent.js';
import type { ConversationRecord, ConversationStore, ManagedTopicRecord, ManagedTopicRole } from '../conversation-store.js';
import type { TurnEnd } from '../turn-runner.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import type { PluginEvent, PluginEventBus } from './events.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

export const TOPICS_MANAGE_CAPABILITY = 'topics.manage' as const;
export const TOPICS_EVENT_SOURCE = 'gateway.topics' as const;

export const TOPICS_METHODS = {
  ensure: 'topics.ensure',
  open: 'topics.open',
  send: 'topics.send',
  get: 'topics.get',
  list: 'topics.list',
  getTurn: 'topics.turn',
  close: 'topics.close',
} as const;

export const TOPIC_EVENT_TYPES = {
  inbound: 'topic.inbound',
  opened: 'topic.opened',
  turnStarted: 'topic.turn.started',
  turnEnded: 'topic.turn.ended',
  closed: 'topic.closed',
} as const;

export const PLUGIN_TOPIC_CONFIRM_PREFIX = 'ptp:' as const;
export const DEFAULT_CONFIRM_TIMEOUT_MS = 60 * 60 * 1_000;
const MAX_PENDING_INBOUND_PER_TOPIC = 100;
const MAX_TURNS_PER_TOPIC = 50;
const PROMPT_PREVIEW_CHARS = 400;

export type PluginTurnStatus = 'running' | 'done' | 'failed' | 'stopped';
export type PluginTurnSource = 'user' | 'plugin';

export interface PluginTopicSummary {
  readonly topicId: ConversationId;
  readonly key: string;
  readonly role: ManagedTopicRole;
  readonly pluginId: string;
  readonly agentId: string;
  readonly platform?: string;
  readonly channel?: string;
  readonly thread?: string;
  readonly parentTopicId?: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly busy: boolean;
  readonly createdAt: number;
}

export interface PendingInboundItem {
  readonly inboundId: string;
  readonly topicId: ConversationId;
  readonly text: string;
  readonly sender: string;
  readonly platform: string;
  readonly channel: string;
  readonly thread?: string;
  readonly messageId: string;
  readonly at: number;
  consumed: boolean;
  dispatchedTurnId?: string;
}

export interface PluginTurnRecord {
  readonly turnId: string;
  readonly topicId: ConversationId;
  readonly agentId: string;
  readonly source: PluginTurnSource;
  status: PluginTurnStatus;
  readonly startedAt: number;
  endedAt?: number;
  reply?: string;
  error?: string;
  failureReason?: string;
  refused?: string;
  turnSeq?: number;
}

export interface WorkSessionLaunchRequest {
  readonly pluginId: string;
  readonly key: string;
  readonly agentId: string;
  readonly model?: string;
  readonly effort?: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly parentTopicId?: string;
  readonly prompt?: string;
  readonly grantId?: string;
  readonly scopeId?: string;
  readonly purpose?: string;
  readonly host?: string;
}

export type WorkSessionAuthorization =
  | { readonly decision: 'allow' }
  | { readonly decision: 'confirm'; readonly fallbackReason?: string }
  | { readonly decision: 'deny'; readonly reason: string };

export type WorkSessionAuthorizer = (
  request: WorkSessionLaunchRequest
) => WorkSessionAuthorization | Promise<WorkSessionAuthorization>;

export interface PluginTopicClock {
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
}

const DEFAULT_CLOCK: PluginTopicClock = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

export interface PluginTopicManagerDeps {
  readonly store: ConversationStore;
  readonly eventBus: PluginEventBus;
  readonly isPluginReady: (pluginId: string) => boolean;
  readonly platforms: ReadonlyMap<string, PlatformAdapter>;
  readonly isUserAllowed?: (platform: string, userId: string) => boolean;
  readonly defaultPlatform?: () => { platform: string; channel: string } | undefined;
  readonly conversationKeyForMessage: (msg: InboundMessage) => ConversationId;
  readonly openManagedTopic: (opts: {
    platform: string;
    channel: string;
    under?: ConversationAddress;
    agentId: string;
    managed: ManagedTopicRecord;
    title?: string;
    cwd?: string;
    model?: string;
    effort?: string;
  }) => Promise<{ key: ConversationId; platform: string; address: ConversationAddress; title: string }>;
  readonly sendManagedMessage: (opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId: string;
    text: string;
    source: PluginTurnSource;
    sender: string;
    pluginId: string;
    messageId?: string;
    model?: string;
    effort?: string;
    queue?: boolean;
  }) => Promise<'started' | 'joined' | 'queued'>;
  readonly closeManagedSession: (key: ConversationId) => void;
  readonly isBusy?: (key: ConversationId) => boolean;
  readonly lastReplyFromHistory?: (
    key: ConversationId
  ) => { text: string; outcome?: PluginTurnStatus; turnSeq?: number; at?: number } | undefined;
  readonly authorizer?: WorkSessionAuthorizer;
  readonly onGrantRevoked?: (listener: (grantId: string) => void) => () => void;
  readonly clock?: PluginTopicClock;
  readonly confirmTimeoutMs?: number;
  readonly onLog?: (message: string) => void;
}

interface PendingConfirmation {
  readonly confirmId: string;
  readonly platform: string;
  readonly grantId?: string;
  readonly resolve: (approved: boolean) => void;
  readonly cancelTimer: () => void;
  settled: boolean;
}

const KeySchema = z.string().min(1).max(128);
const AgentIdSchema = z.string().min(1).max(128);
const OptionalShortString = z.string().min(1).max(256).optional();

const EnsureParamsSchema = z
  .object({
    key: KeySchema,
    role: z.literal('primary').optional(),
    agentId: AgentIdSchema,
    platform: OptionalShortString,
    channel: OptionalShortString,
    title: OptionalShortString,
    cwd: z.string().min(1).max(1024).optional(),
    model: OptionalShortString,
    effort: OptionalShortString,
  })
  .strict();

const OpenParamsSchema = z
  .object({
    key: KeySchema,
    agentId: AgentIdSchema,
    parentTopicId: z.string().min(1).max(256).optional(),
    platform: OptionalShortString,
    channel: OptionalShortString,
    title: OptionalShortString,
    cwd: z.string().min(1).max(1024).optional(),
    model: OptionalShortString,
    effort: OptionalShortString,
    prompt: z.string().min(1).max(65_536).optional(),
    grantId: z.string().min(1).max(128).optional(),
    scopeId: z.string().min(1).max(128).optional(),
    purpose: z.string().min(1).max(128).optional(),
    host: z.string().min(1).max(128).optional(),
  })
  .strict();

const SendParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    text: z.string().min(1).max(65_536).optional(),
    inboundId: z.string().min(1).max(128).optional(),
    agentId: AgentIdSchema.optional(),
    model: OptionalShortString,
    effort: OptionalShortString,
    queue: z.boolean().optional(),
    grantId: z.string().min(1).max(128).optional(),
    scopeId: z.string().min(1).max(128).optional(),
    purpose: z.string().min(1).max(128).optional(),
  })
  .strict();

const GetParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256).optional(),
    key: KeySchema.optional(),
  })
  .strict()
  .refine((v) => v.topicId !== undefined || v.key !== undefined, {
    message: 'topicId or key is required',
  });

const ListParamsSchema = z
  .object({
    role: z.enum(['primary', 'work']).optional(),
    parentTopicId: z.string().min(1).max(256).optional(),
  })
  .strict();

const GetTurnParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    turnId: z.string().min(1).max(128).optional(),
  })
  .strict();

const CloseParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
  })
  .strict();

function deny(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, message, data);
}

function invalidParams(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, message, data);
}

function pickGrantMeta(
  params: Pick<z.infer<typeof OpenParamsSchema>, 'grantId' | 'scopeId' | 'purpose' | 'host'>
): Partial<Pick<ManagedTopicRecord, 'grantId' | 'scopeId' | 'purpose' | 'host'>> {
  return {
    ...(params.grantId ? { grantId: params.grantId } : {}),
    ...(params.scopeId ? { scopeId: params.scopeId } : {}),
    ...(params.purpose ? { purpose: params.purpose } : {}),
    ...(params.host ? { host: params.host } : {}),
  };
}

function laneToAddress(lane: NonNullable<ConversationRecord['lane']>): ConversationAddress {
  return lane.thread ? { channel: lane.channel, thread: lane.thread } : { channel: lane.channel };
}

function buildWorkSessionAuthRequest(
  pluginId: string,
  params: z.infer<typeof OpenParamsSchema>
): WorkSessionLaunchRequest {
  return {
    pluginId,
    key: params.key,
    agentId: params.agentId,
    ...(params.model ? { model: params.model } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.title ? { title: params.title } : {}),
    ...(params.parentTopicId ? { parentTopicId: params.parentTopicId } : {}),
    ...(params.prompt ? { prompt: params.prompt } : {}),
    ...(params.grantId ? { grantId: params.grantId } : {}),
    ...(params.scopeId ? { scopeId: params.scopeId } : {}),
    ...(params.purpose ? { purpose: params.purpose } : {}),
    ...(params.host ? { host: params.host } : {}),
  };
}

function buildOpenTopicRequest(
  target: { platform: string; channel: string; under?: ConversationAddress },
  params: z.infer<typeof OpenParamsSchema>,
  managed: ManagedTopicRecord
): Parameters<PluginTopicManagerDeps['openManagedTopic']>[0] {
  return {
    platform: target.platform,
    channel: target.channel,
    agentId: params.agentId,
    managed,
    ...(target.under ? { under: target.under } : {}),
    ...(params.title ? { title: params.title } : {}),
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
  };
}

function toPublicInbound(item: PendingInboundItem): Record<string, unknown> {
  return {
    inboundId: item.inboundId,
    topicId: item.topicId,
    text: item.text,
    sender: item.sender,
    platform: item.platform,
    channel: item.channel,
    ...(item.thread ? { thread: item.thread } : {}),
    messageId: item.messageId,
    at: item.at,
    consumed: item.consumed,
    source: 'user',
  };
}

function toPublicTurn(turn: PluginTurnRecord): Record<string, unknown> {
  return {
    turnId: turn.turnId,
    topicId: turn.topicId,
    agentId: turn.agentId,
    source: turn.source,
    status: turn.status,
    startedAt: turn.startedAt,
    ...(turn.endedAt !== undefined ? { endedAt: turn.endedAt } : {}),
    ...(turn.reply !== undefined ? { reply: turn.reply } : {}),
    ...(turn.error !== undefined ? { error: turn.error } : {}),
    ...(turn.failureReason !== undefined ? { failureReason: turn.failureReason } : {}),
    ...(turn.refused !== undefined ? { refused: turn.refused } : {}),
    ...(turn.turnSeq !== undefined ? { turnSeq: turn.turnSeq } : {}),
  };
}

function formatConfirmCard(req: WorkSessionLaunchRequest): string {
  const lines = [
    `Plugin "${req.pluginId}" requests to start a work session:`,
    `• Agent: ${req.agentId}`,
    ...(req.model ? [`• Model: ${req.model}`] : []),
    ...(req.effort ? [`• Effort: ${req.effort}`] : []),
    ...(req.cwd ? [`• Directory: ${req.cwd}`] : []),
    ...(req.title ? [`• Title: ${req.title}`] : []),
  ];
  if (req.prompt) {
    const preview =
      req.prompt.length > PROMPT_PREVIEW_CHARS
        ? `${req.prompt.slice(0, PROMPT_PREVIEW_CHARS - 1)}…`
        : req.prompt;
    lines.push(`• Task: ${preview}`);
  }
  return lines.join('\n');
}

export class PluginTopicManager {
  private readonly clock: PluginTopicClock;
  private readonly confirmTimeoutMs: number;
  private readonly pendingInbounds = new Map<ConversationId, PendingInboundItem[]>();
  private readonly turnsByTopic = new Map<ConversationId, PluginTurnRecord[]>();
  private readonly activeTurnByTopic = new Map<ConversationId, PluginTurnRecord>();
  private readonly confirmations = new Map<string, PendingConfirmation>();
  private readonly unsubGrantRevoked: (() => void) | undefined;
  private eventSourceRegistered = false;

  constructor(private readonly deps: PluginTopicManagerDeps) {
    this.clock = deps.clock ?? DEFAULT_CLOCK;
    this.confirmTimeoutMs = deps.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
    this.registerEventSource();
    this.unsubGrantRevoked = deps.onGrantRevoked?.((grantId) => {
      this.cancelPendingForGrant(grantId);
    });
  }

  private registerEventSource(): void {
    if (this.eventSourceRegistered) return;
    this.eventSourceRegistered = true;
    this.deps.eventBus.registerSource({
      name: TOPICS_EVENT_SOURCE,
      canReceive: (pluginId, event) => this.canReceiveEvent(pluginId, event),
      snapshot: (object, ctx) => this.buildSnapshot(object, ctx?.pluginId),
    });
  }

  private canReceiveEvent(pluginId: string, event: PluginEvent): boolean {
    const managed = this.deps.store.managedOf(event.object);
    return managed?.pluginId === pluginId;
  }

  private buildSnapshot(object: string, pluginId: string | undefined): Record<string, unknown> {
    if (!pluginId) deny('plugin identity is required for topic snapshot');
    if (object === '*' || object === '') {
      const topics = this.listTopics(pluginId, {});
      return { topics };
    }
    this.requireOwned(pluginId, object);
    return this.buildTopicDetail(object);
  }

  private requireOwned(
    pluginId: string,
    topicId: ConversationId
  ): { record: ConversationRecord; managed: ManagedTopicRecord } {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed || record.managed.pluginId !== pluginId) {
      deny('topic is not owned by this plugin', { reason: 'not_topic_owner' });
    }
    return { record, managed: record.managed };
  }

  private describeTopic(topicId: ConversationId, record: ConversationRecord): PluginTopicSummary {
    const managed = record.managed!;
    return {
      topicId,
      key: managed.key,
      role: managed.role,
      pluginId: managed.pluginId,
      agentId: record.agent,
      ...(record.lane ? { platform: record.lane.platform, channel: record.lane.channel } : {}),
      ...(record.lane?.thread ? { thread: record.lane.thread } : {}),
      ...(managed.parentTopicId ? { parentTopicId: managed.parentTopicId } : {}),
      ...(record.title ? { title: record.title } : {}),
      ...(record.cwd ? { cwd: record.cwd } : {}),
      ...(record.model ? { model: record.model } : {}),
      ...(record.effort ? { effort: record.effort } : {}),
      busy: this.deps.isBusy?.(topicId) ?? this.activeTurnByTopic.has(topicId),
      createdAt: managed.createdAt,
    };
  }

  private buildTopicDetail(topicId: ConversationId): Record<string, unknown> {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed) deny('topic is not owned by this plugin', { reason: 'not_topic_owner' });
    const latest = this.latestTurnFor(topicId);
    const pending = (this.pendingInbounds.get(topicId) ?? [])
      .filter((item) => !item.consumed)
      .map(toPublicInbound);
    return {
      topic: this.describeTopic(topicId, record),
      ...(latest ? { latestTurn: toPublicTurn(latest) } : {}),
      pendingInbound: pending,
    };
  }

  private resolveTargetLane(opts: {
    platform?: string;
    channel?: string;
    parentRecord?: ConversationRecord;
  }): { platform: string; channel: string; under?: ConversationAddress } {
    if (opts.parentRecord?.lane) {
      const parentLane = opts.parentRecord.lane;
      return {
        platform: opts.platform ?? parentLane.platform,
        channel: opts.channel ?? parentLane.channel,
        under: parentLane.thread
          ? { channel: parentLane.channel, thread: parentLane.thread }
          : { channel: parentLane.channel },
      };
    }
    if (opts.platform && opts.channel) {
      return { platform: opts.platform, channel: opts.channel };
    }
    const fallback = this.deps.defaultPlatform?.();
    if (!fallback) {
      invalidParams('platform and channel are required when no default platform is configured');
    }
    return {
      platform: opts.platform ?? fallback.platform,
      channel: opts.channel ?? fallback.channel,
    };
  }

  async ensureTopic(
    pluginId: string,
    params: z.infer<typeof EnsureParamsSchema>
  ): Promise<Record<string, unknown>> {
    const existing = this.deps.store.findManaged(pluginId, params.key);
    if (existing) {
      if (existing.record.managed?.role !== 'primary') {
        invalidParams(`key "${params.key}" is already bound to a work session`);
      }
      if (existing.record.agent !== params.agentId) {
        this.deps.store.bind(existing.conversationId, params.agentId);
      }
      const updated = this.deps.store.recordOf(existing.conversationId) ?? existing.record;
      return { topic: this.describeTopic(existing.conversationId, updated), created: false };
    }

    const target = this.resolveTargetLane({
      ...(params.platform ? { platform: params.platform } : {}),
      ...(params.channel ? { channel: params.channel } : {}),
    });
    const managed: ManagedTopicRecord = {
      pluginId,
      key: params.key,
      role: 'primary',
      createdAt: this.clock.now(),
    };
    const opened = await this.openTopicOnRegistry({
      platform: target.platform,
      channel: target.channel,
      agentId: params.agentId,
      managed,
      ...(params.title ? { title: params.title } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
    });
    const record = this.deps.store.recordOf(opened.key)!;
    const summary = this.describeTopic(opened.key, record);
    this.publishEvent(opened.key, TOPIC_EVENT_TYPES.opened, { topic: summary });
    return { topic: summary, created: true };
  }

  async openWorkSession(
    pluginId: string,
    params: z.infer<typeof OpenParamsSchema>
  ): Promise<Record<string, unknown>> {
    const existing = this.deps.store.findManaged(pluginId, params.key);
    if (existing) {
      if (existing.record.managed?.role !== 'work') {
        invalidParams(`key "${params.key}" is already bound to a primary topic`);
      }
      const latest = this.latestTurnFor(existing.conversationId);
      return {
        topic: this.describeTopic(existing.conversationId, existing.record),
        created: false,
        ...(latest ? { turn: toPublicTurn(latest) } : {}),
      };
    }

    let parentRecord: ConversationRecord | undefined;
    if (params.parentTopicId) {
      parentRecord = this.requireOwned(pluginId, params.parentTopicId).record;
    }

    const target = this.resolveTargetLane({
      ...(params.platform ? { platform: params.platform } : {}),
      ...(params.channel ? { channel: params.channel } : {}),
      ...(parentRecord ? { parentRecord } : {}),
    });

    const authReq = buildWorkSessionAuthRequest(pluginId, params);
    const authVia = await this.authorizeWorkSession(
      authReq,
      target.platform,
      target.under ?? { channel: target.channel }
    );

    const managed: ManagedTopicRecord = {
      pluginId,
      key: params.key,
      role: 'work',
      ...(params.parentTopicId ? { parentTopicId: params.parentTopicId } : {}),
      ...(authVia === 'grant' ? pickGrantMeta(params) : {}),
      createdAt: this.clock.now(),
    };
    const opened = await this.openTopicOnRegistry(
      buildOpenTopicRequest(target, params, managed)
    );
    const record = this.deps.store.recordOf(opened.key)!;
    const summary = this.describeTopic(opened.key, record);
    this.publishEvent(opened.key, TOPIC_EVENT_TYPES.opened, { topic: summary });

    if (params.prompt) {
      const sent = await this.dispatchMessage(
        pluginId,
        opened.key,
        {
          topicId: opened.key,
          text: params.prompt,
          agentId: params.agentId,
        },
        { alreadyAuthorized: authVia === 'confirmed' }
      );
      return { topic: summary, created: true, turn: sent };
    }
    return { topic: summary, created: true };
  }

  private async openTopicOnRegistry(
    opts: Parameters<PluginTopicManagerDeps['openManagedTopic']>[0]
  ): Promise<{ key: ConversationId; platform: string; address: ConversationAddress; title: string }> {
    try {
      return await this.deps.openManagedTopic(opts);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('already owned')) deny(message, { reason: 'not_topic_owner' });
      invalidParams(message);
    }
  }

  private async authorizeWorkSession(
    req: WorkSessionLaunchRequest,
    confirmPlatform: string,
    confirmAddress: ConversationAddress
  ): Promise<'grant' | 'confirmed'> {
    const auth: WorkSessionAuthorization = this.deps.authorizer
      ? await this.deps.authorizer(req)
      : { decision: 'confirm' };
    if (auth.decision === 'allow') return 'grant';
    if (auth.decision === 'deny') {
      deny(auth.reason || 'work session launch denied', { reason: 'launch_denied' });
    }
    await this.requestHumanConfirmation(req, confirmPlatform, confirmAddress);
    return 'confirmed';
  }

  private async requestHumanConfirmation(
    req: WorkSessionLaunchRequest,
    platformId: string,
    address: ConversationAddress
  ): Promise<void> {
    const adapter = this.deps.platforms.get(platformId);
    if (!adapter?.capabilities.buttons) {
      deny('human confirmation is required but no interactive channel is available', {
        reason: 'confirmation_unavailable',
      });
    }

    const confirmId = randomUUID().slice(0, 12);
    const cardText = formatConfirmCard(req);
    const buttons = [
      { id: `${PLUGIN_TOPIC_CONFIRM_PREFIX}${confirmId}:start`, label: 'Start', style: 'primary' as const },
      { id: `${PLUGIN_TOPIC_CONFIRM_PREFIX}${confirmId}:cancel`, label: 'Cancel', style: 'danger' as const },
    ];

    let msgRef;
    try {
      msgRef = await adapter.sendButtons(address, cardText, buttons, undefined, { kind: 'dispatch' });
    } catch {
      deny('failed to post confirmation card', { reason: 'confirmation_unavailable' });
    }

    const outcome = await new Promise<'approved' | 'declined' | 'timeout'>((resolve) => {
      const cancelTimer = this.clock.schedule(() => {
        const entry = this.confirmations.get(confirmId);
        if (!entry || entry.settled) return;
        entry.settled = true;
        this.confirmations.delete(confirmId);
        resolve('timeout');
      }, this.confirmTimeoutMs);

      this.confirmations.set(confirmId, {
        confirmId,
        platform: platformId,
        ...(req.grantId ? { grantId: req.grantId } : {}),
        cancelTimer,
        settled: false,
        resolve: (approved) => resolve(approved ? 'approved' : 'declined'),
      });
    });

    if (adapter.capabilities.editButtons) {
      const statusLine =
        outcome === 'approved'
          ? '✓ Started'
          : outcome === 'declined'
            ? '✕ Cancelled'
            : '⏱ Confirmation timed out';
      void adapter.editButtons(msgRef, `${cardText}\n\n${statusLine}`, []).catch(() => {});
    }

    if (outcome === 'declined') {
      deny('work session cancelled by user', { reason: 'confirmation_declined' });
    }
    if (outcome === 'timeout') {
      deny('work session confirmation timed out', { reason: 'confirmation_timeout' });
    }
  }

  /** Handle a button click on a work-session confirmation card (`ptp:<id>:start|cancel`). */
  onButton(ev: ButtonInteraction): boolean {
    if (!ev.buttonId.startsWith(PLUGIN_TOPIC_CONFIRM_PREFIX)) return false;
    const rest = ev.buttonId.slice(PLUGIN_TOPIC_CONFIRM_PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) return false;
    const confirmId = rest.slice(0, sep);
    const action = rest.slice(sep + 1);
    if (action !== 'start' && action !== 'cancel') return false;

    const pending = this.confirmations.get(confirmId);
    if (!pending || pending.settled) {
      return true;
    }
    if (ev.conversation.platform !== pending.platform) return true;
    if (this.deps.isUserAllowed && !this.deps.isUserAllowed(ev.conversation.platform, ev.conversation.user)) {
      return true;
    }

    pending.settled = true;
    pending.cancelTimer();
    this.confirmations.delete(confirmId);
    pending.resolve(action === 'start');
    return true;
  }

  async dispatchMessage(
    pluginId: string,
    topicId: ConversationId,
    params: z.infer<typeof SendParamsSchema>,
    opts?: { readonly alreadyAuthorized?: boolean }
  ): Promise<Record<string, unknown>> {
    const { record, managed } = this.requireOwned(pluginId, topicId);
    if (!record.lane) invalidParams('managed topic has no persisted platform lane');

    let source: PluginTurnSource = 'plugin';
    let sender = 'delegated';
    let text = params.text;
    let messageId: string | undefined;
    let inboundItem: PendingInboundItem | undefined;

    if (params.inboundId !== undefined) {
      inboundItem = (this.pendingInbounds.get(topicId) ?? []).find(
        (item) => item.inboundId === params.inboundId
      );
      if (!inboundItem) {
        invalidParams(`unknown inboundId "${params.inboundId}" for topic`);
      }
      if (inboundItem.consumed) {
        return {
          topicId,
          turnId: inboundItem.dispatchedTurnId ?? '',
          status: 'deduplicated',
          deduplicated: true,
        };
      }
      source = 'user';
      sender = inboundItem.sender;
      text = inboundItem.text;
      messageId = inboundItem.messageId;
    } else if (!text) {
      invalidParams('text is required when inboundId is not provided');
    }

    const targetAgentId = params.agentId ?? record.agent;
    const address = laneToAddress(record.lane);
    await this.maybeAuthorizeWorkSend(opts?.alreadyAuthorized, pluginId, record, managed, params, targetAgentId, text!, address);

    const turnId = `turn-${randomUUID().slice(0, 12)}`;
    const turnRecord: PluginTurnRecord = {
      turnId,
      topicId,
      agentId: targetAgentId,
      source,
      status: 'running',
      startedAt: this.clock.now(),
    };
    if (inboundItem) {
      inboundItem.consumed = true;
      inboundItem.dispatchedTurnId = turnId;
    }
    this.recordTurn(topicId, turnRecord);

    let delivery: 'started' | 'joined' | 'queued';
    try {
      delivery = await this.deps.sendManagedMessage({
        key: topicId,
        platform: record.lane.platform,
        address,
        agentId: targetAgentId,
        text: text!,
        source,
        sender,
        pluginId,
        ...(messageId ? { messageId } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.effort ? { effort: params.effort } : {}),
        ...(params.queue ? { queue: true } : {}),
      });
    } catch (err) {
      if (inboundItem) {
        inboundItem.consumed = false;
        inboundItem.dispatchedTurnId = undefined;
      }
      this.activeTurnByTopic.delete(topicId);
      turnRecord.status = 'failed';
      turnRecord.error = err instanceof Error ? err.message : String(err);
      turnRecord.endedAt = this.clock.now();
      invalidParams(turnRecord.error);
    }

    return {
      topicId,
      turnId,
      status: delivery,
      source,
      agentId: targetAgentId,
      deduplicated: false,
    };
  }

  getTopic(pluginId: string, params: z.infer<typeof GetParamsSchema>): Record<string, unknown> {
    if (params.topicId) {
      this.requireOwned(pluginId, params.topicId);
      return this.buildTopicDetail(params.topicId);
    }
    const found = this.deps.store.findManaged(pluginId, params.key!);
    if (!found) {
      deny('topic is not owned by this plugin', { reason: 'not_topic_owner' });
    }
    return this.buildTopicDetail(found.conversationId);
  }

  listTopics(pluginId: string, params: z.infer<typeof ListParamsSchema>): PluginTopicSummary[] {
    return this.deps.store
      .listManaged(pluginId)
      .filter(({ record }) => {
        if (params.role && record.managed?.role !== params.role) return false;
        if (params.parentTopicId && record.managed?.parentTopicId !== params.parentTopicId) return false;
        return true;
      })
      .map(({ conversationId, record }) => this.describeTopic(conversationId, record));
  }

  getTurn(pluginId: string, params: z.infer<typeof GetTurnParamsSchema>): Record<string, unknown> {
    this.requireOwned(pluginId, params.topicId);
    const list = this.turnsByTopic.get(params.topicId) ?? [];
    if (params.turnId) {
      const match = list.find((t) => t.turnId === params.turnId);
      if (!match) invalidParams(`turn "${params.turnId}" not found for topic`);
      return { turn: toPublicTurn(match) };
    }
    const latest = this.latestTurnFor(params.topicId);
    return { ...(latest ? { turn: toPublicTurn(latest) } : {}) };
  }

  closeTopic(pluginId: string, topicId: ConversationId): Record<string, unknown> {
    this.requireOwned(pluginId, topicId);
    this.deps.closeManagedSession(topicId);
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.closed, { topicId });
    return { topicId, closed: true };
  }

  /**
   * Intercept inbound user messages for managed primary topics (B03).
   * Returns true if the message belongs to a managed primary topic and was handled here.
   */
  interceptInbound(msg: InboundMessage): boolean {
    const topicId = this.deps.conversationKeyForMessage(msg);
    const managed = this.deps.store.managedOf(topicId);
    if (!managed || managed.role !== 'primary') return false;

    const item: PendingInboundItem = {
      inboundId: `inb-${randomUUID().slice(0, 12)}`,
      topicId,
      text: msg.content,
      sender: msg.conversation.user,
      platform: msg.conversation.platform,
      channel: msg.conversation.channel,
      ...(msg.conversation.thread ? { thread: msg.conversation.thread } : {}),
      messageId: msg.messageId,
      at: msg.timestamp,
      consumed: false,
    };
    const queue = this.pendingInbounds.get(topicId) ?? [];
    queue.push(item);
    while (queue.length > MAX_PENDING_INBOUND_PER_TOPIC) queue.shift();
    this.pendingInbounds.set(topicId, queue);

    if (this.deps.isPluginReady(managed.pluginId)) {
      this.publishEvent(topicId, TOPIC_EVENT_TYPES.inbound, toPublicInbound(item));
      return true;
    }

    const adapter = this.deps.platforms.get(msg.conversation.platform);
    if (adapter) {
      const address: ConversationAddress = msg.conversation.thread
        ? { channel: msg.conversation.channel, thread: msg.conversation.thread }
        : { channel: msg.conversation.channel };
      void adapter
        .sendMessage(
          address,
          `Plugin "${managed.pluginId}" is currently offline. Your message was kept and will be processed when it reconnects.`
        )
        .catch(() => {});
    }
    return true;
  }

  /** Hook called by ConversationTurns when any turn begins running. */
  onTurnStarted(topicId: ConversationId): void {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed) return;
    let active = this.activeTurnByTopic.get(topicId);
    if (!active) {
      active = {
        turnId: `turn-${randomUUID().slice(0, 12)}`,
        topicId,
        agentId: record.agent,
        source: 'user',
        status: 'running',
        startedAt: this.clock.now(),
      };
      this.recordTurn(topicId, active);
    }
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.turnStarted, {
      topicId,
      turnId: active.turnId,
      agentId: active.agentId,
      source: active.source,
      startedAt: active.startedAt,
    });
  }

  /** Hook called by ConversationTurns when any turn ends (done, failed, or stopped). */
  onTurnEnded(topicId: ConversationId, end: TurnEnd): void {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed) return;
    let active = this.activeTurnByTopic.get(topicId);
    if (!active) {
      active = {
        turnId: `turn-${randomUUID().slice(0, 12)}`,
        topicId,
        agentId: record.agent,
        source: 'user',
        status: 'running',
        startedAt: this.clock.now(),
      };
      this.recordTurn(topicId, active);
    }
    this.activeTurnByTopic.delete(topicId);
    active.endedAt = this.clock.now();
    if (end.turn !== undefined) active.turnSeq = end.turn;

    switch (end.kind) {
      case 'done':
        active.status = 'done';
        active.reply = end.text;
        if (end.refused !== undefined) active.refused = end.refused;
        break;
      case 'failed':
        active.status = 'failed';
        active.error = end.error instanceof Error ? end.error.message : String(end.error);
        active.failureReason = turnFailureReason(end.error);
        break;
      case 'stopped':
        active.status = 'stopped';
        break;
      default: {
        const _exhaustive: never = end;
        throw new Error(`unknown TurnEnd: ${JSON.stringify(_exhaustive)}`);
      }
    }

    this.publishEvent(topicId, TOPIC_EVENT_TYPES.turnEnded, toPublicTurn(active));
  }

  private recordTurn(topicId: ConversationId, turn: PluginTurnRecord): void {
    const list = this.turnsByTopic.get(topicId) ?? [];
    list.push(turn);
    while (list.length > MAX_TURNS_PER_TOPIC) list.shift();
    this.turnsByTopic.set(topicId, list);
    this.activeTurnByTopic.set(topicId, turn);
  }

  private latestTurnFor(topicId: ConversationId): PluginTurnRecord | undefined {
    const list = this.turnsByTopic.get(topicId);
    if (list && list.length > 0) return list[list.length - 1];
    const fromHistory = this.deps.lastReplyFromHistory?.(topicId);
    const record = this.deps.store.recordOf(topicId);
    if (!fromHistory || !record) return undefined;
    return {
      turnId: `history-${fromHistory.turnSeq ?? 0}`,
      topicId,
      agentId: record.agent,
      source: 'plugin',
      status: fromHistory.outcome ?? 'done',
      startedAt: fromHistory.at ?? record.lastAt ?? record.managed?.createdAt ?? 0,
      ...(fromHistory.at !== undefined ? { endedAt: fromHistory.at } : {}),
      reply: fromHistory.text,
      ...(fromHistory.turnSeq !== undefined ? { turnSeq: fromHistory.turnSeq } : {}),
    };
  }

  private publishEvent(topicId: ConversationId, type: string, data: unknown): void {
    this.deps.eventBus.publish({
      source: TOPICS_EVENT_SOURCE,
      object: topicId,
      type,
      data,
    });
  }

  /** Cancel any in-flight confirmation timers on daemon shutdown. */
  dispose(): void {
    this.unsubGrantRevoked?.();
    for (const pending of this.confirmations.values()) {
      if (!pending.settled) {
        pending.settled = true;
        pending.cancelTimer();
        pending.resolve(false);
      }
    }
    this.confirmations.clear();
  }

  private async maybeAuthorizeWorkSend(
    alreadyAuthorized: boolean | undefined,
    pluginId: string,
    record: ConversationRecord,
    managed: ManagedTopicRecord,
    params: z.infer<typeof SendParamsSchema>,
    targetAgentId: string,
    text: string,
    address: ConversationAddress
  ): Promise<void> {
    if (alreadyAuthorized || managed.role !== 'work') return;
    const grantId = params.grantId ?? managed.grantId;
    if (!grantId && params.scopeId === undefined && params.purpose === undefined) return;
    const scopeId = params.scopeId ?? managed.scopeId;
    const purpose = params.purpose ?? managed.purpose;
    const req: WorkSessionLaunchRequest = {
      pluginId,
      key: managed.key,
      agentId: targetAgentId,
      ...(record.cwd ? { cwd: record.cwd } : {}),
      ...(managed.parentTopicId ? { parentTopicId: managed.parentTopicId } : {}),
      ...(grantId ? { grantId } : {}),
      ...(scopeId ? { scopeId } : {}),
      ...(purpose ? { purpose } : {}),
      ...(managed.host ? { host: managed.host } : {}),
      prompt: text,
    };
    await this.authorizeWorkSession(req, record.lane!.platform, address);
  }

  private cancelPendingForGrant(grantId: string): void {
    for (const [id, pending] of this.confirmations) {
      if (pending.grantId === grantId && !pending.settled) {
        pending.settled = true;
        pending.cancelTimer();
        this.confirmations.delete(id);
        pending.resolve(false);
      }
    }
  }
}

export function createTopicsManageCapability(manager: PluginTopicManager): PluginCapabilitySpec {
  return {
    name: TOPICS_MANAGE_CAPABILITY,
    methods: {
      [TOPICS_METHODS.ensure]: defineCapabilityMethod({
        paramsSchema: EnsureParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.ensureTopic(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.open]: defineCapabilityMethod({
        paramsSchema: OpenParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.openWorkSession(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.send]: defineCapabilityMethod({
        paramsSchema: SendParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.dispatchMessage(ctx.pluginId, params.topicId, params),
      }),
      [TOPICS_METHODS.get]: defineCapabilityMethod({
        paramsSchema: GetParamsSchema,
        handler: (params, ctx) => manager.getTopic(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.list]: defineCapabilityMethod({
        paramsSchema: ListParamsSchema,
        handler: (params, ctx) => ({ topics: manager.listTopics(ctx.pluginId, params) }),
      }),
      [TOPICS_METHODS.getTurn]: defineCapabilityMethod({
        paramsSchema: GetTurnParamsSchema,
        handler: (params, ctx) => manager.getTurn(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.close]: defineCapabilityMethod({
        paramsSchema: CloseParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.closeTopic(ctx.pluginId, params.topicId),
      }),
    },
  };
}

export function registerTopicsManageCapability(
  registry: PluginCapabilityRegistry,
  manager: PluginTopicManager
): void {
  registry.register(createTopicsManageCapability(manager));
}
