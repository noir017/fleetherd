import { z } from 'zod';
import type { AgentDef } from '../../config/schema.js';
import { markActivePools } from '../../core/quota-view.js';
import type { QuotaPool } from '../../types.js';
import type { QuotaReadout } from '../agent.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import type { PluginEventBus } from './events.js';

export const AGENTS_HEALTH_CAPABILITY = 'agents.health' as const;
export const AGENTS_EVENT_SOURCE = 'gateway.agents' as const;

export const AGENTS_HEALTH_METHODS = {
  get: 'agents.health',
} as const;

export const AGENT_EVENT_TYPES = {
  availabilityChanged: 'agent.availability_changed',
  quotaChanged: 'agent.quota_changed',
} as const;

export type AgentHostStatus = 'local' | 'online' | 'offline' | 'unknown';
export type AgentAvailabilityStatus = 'available' | 'unavailable' | 'unknown';
export type AgentQuotaStatus = 'known' | 'unknown';
export type AgentUnavailableReason = 'host_offline' | 'cooldown' | 'quota_exhausted';

export interface AgentQuotaPool {
  readonly id: string;
  readonly remaining: number;
  readonly resetsAt?: number;
  readonly readAt?: number;
}

export interface AgentHealthRecord {
  readonly agentId: string;
  readonly hostStatus: AgentHostStatus;
  readonly hostOnline?: boolean;
  readonly availability: AgentAvailabilityStatus;
  readonly available?: boolean;
  readonly unavailableReasons?: readonly AgentUnavailableReason[];
  readonly coolingDown: boolean;
  readonly cooldownUntil?: number;
  readonly quotaStatus: AgentQuotaStatus;
  readonly quota?: readonly AgentQuotaPool[];
}

export interface AgentsHealthResult {
  readonly agents: readonly AgentHealthRecord[];
}

export interface AgentAvailabilityChangedData {
  readonly agentId: string;
  readonly previousAvailability: AgentAvailabilityStatus;
  readonly agent: AgentHealthRecord;
}

export interface AgentQuotaChangedData {
  readonly agentId: string;
  readonly agent: AgentHealthRecord;
}

export interface AgentHealthConfigSlice {
  readonly agents?: readonly AgentDef[];
  readonly hosts?: Readonly<Record<string, unknown>>;
}

export interface PluginAgentHealthDeps {
  readonly eventBus?: PluginEventBus;
  readonly clock?: { readonly now: () => number };
  readonly getQuota?: () => QuotaReadout | undefined;
  readonly isHostOffline?: (hostId: string) => boolean;
  readonly isCoolingDown?: (agentId: string) => boolean;
  readonly getCooldownUntil?: (agentId: string) => number | undefined;
}

const MAX_AGENT_ID_FILTER = 256;

const GetAgentsHealthParamsSchema = z
  .object({
    agentIds: z.array(z.string().min(1).max(128)).max(MAX_AGENT_ID_FILTER).optional(),
  })
  .strict();

function sanitizeQuotaPools(pools: readonly QuotaPool[]): AgentQuotaPool[] {
  const byId = new Map<string, AgentQuotaPool>();
  for (const pool of pools) {
    if (!pool.id || !Number.isFinite(pool.remaining)) continue;
    const remaining = Math.min(1, Math.max(0, pool.remaining));
    const resetsAt =
      typeof pool.resetsAt === 'number' && Number.isFinite(pool.resetsAt) ? pool.resetsAt : undefined;
    const readAt =
      typeof pool.readAt === 'number' && Number.isFinite(pool.readAt) ? pool.readAt : undefined;
    const existing = byId.get(pool.id);
    if (!existing) {
      byId.set(pool.id, {
        id: pool.id,
        remaining,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(readAt !== undefined ? { readAt } : {}),
      });
      continue;
    }
    const betterRemaining = Math.max(existing.remaining, remaining);
    const mergedResetsAt = mergeResetsAt(existing, remaining, resetsAt);
    const mergedReadAt = mergeReadAt(existing.readAt, readAt);
    byId.set(pool.id, {
      id: pool.id,
      remaining: betterRemaining,
      ...(mergedResetsAt !== undefined ? { resetsAt: mergedResetsAt } : {}),
      ...(mergedReadAt !== undefined ? { readAt: mergedReadAt } : {}),
    });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function mergeResetsAt(
  existing: AgentQuotaPool,
  nextRemaining: number,
  nextResetsAt: number | undefined
): number | undefined {
  if (nextRemaining > existing.remaining) return nextResetsAt;
  if (nextRemaining < existing.remaining) return existing.resetsAt;
  if (existing.resetsAt === undefined) return nextResetsAt;
  if (nextResetsAt === undefined) return existing.resetsAt;
  return Math.min(existing.resetsAt, nextResetsAt);
}

function mergeReadAt(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function poolFamily(poolId: string): string {
  const prefix = poolId.split('-')[0]?.toLowerCase();
  if (prefix === 'gemini' || prefix === '3p') return prefix;
  return 'default';
}

function isQuotaExhausted(pools: readonly AgentQuotaPool[], model: string | undefined): boolean {
  if (pools.length === 0) return false;
  const marked = markActivePools(
    pools.map((p) => ({ id: p.id, remaining: p.remaining })),
    model
  );
  const relevant = marked.filter((p) => p.active !== false);
  if (relevant.length === 0) return false;

  const byFamily = new Map<string, boolean>();
  for (const pool of relevant) {
    const family = poolFamily(pool.id);
    const exhausted = pool.remaining <= 0;
    byFamily.set(family, (byFamily.get(family) ?? false) || exhausted);
  }
  for (const familyExhausted of byFamily.values()) {
    if (!familyExhausted) return false;
  }
  return true;
}

function availabilitySignature(record: AgentHealthRecord): string {
  return JSON.stringify([
    record.availability,
    record.hostStatus,
    record.coolingDown,
    record.cooldownUntil ?? null,
    record.unavailableReasons ?? [],
  ]);
}

function quotaSignature(record: AgentHealthRecord): string {
  return JSON.stringify([
    record.quotaStatus,
    (record.quota ?? []).map((p) => [p.id, p.remaining, p.resetsAt ?? null]),
  ]);
}

export class PluginAgentHealthService {
  private readonly eventBus: PluginEventBus | undefined;
  private readonly now: () => number;
  private readonly getQuota: () => QuotaReadout | undefined;
  private readonly isHostOffline: ((hostId: string) => boolean) | undefined;
  private readonly isCoolingDown: (agentId: string) => boolean;
  private readonly getCooldownUntil: (agentId: string) => number | undefined;

  private readonly agentsById = new Map<string, AgentDef>();
  private configuredHostIds = new Set<string>();
  private readonly lastSnapshots = new Map<string, AgentHealthRecord>();
  private seeded = false;
  private quotaUnsub: (() => void) | undefined;
  private subscribedQuota: QuotaReadout | undefined;
  private disposed = false;

  constructor(deps: PluginAgentHealthDeps = {}) {
    this.eventBus = deps.eventBus;
    this.now = deps.clock?.now ?? (() => Date.now());
    this.getQuota = deps.getQuota ?? (() => undefined);
    this.isHostOffline = deps.isHostOffline;
    this.isCoolingDown = deps.isCoolingDown ?? (() => false);
    this.getCooldownUntil = deps.getCooldownUntil ?? (() => undefined);

    if (this.eventBus) {
      this.eventBus.ensureSource({
        name: AGENTS_EVENT_SOURCE,
        snapshot: (object) => this.buildSnapshot(object),
      });
    }
    this.ensureQuotaSubscription();
  }

  configure(config: AgentHealthConfigSlice): void {
    if (this.disposed) return;
    this.ensureQuotaSubscription();
    const nextAgents = new Map<string, AgentDef>();
    for (const def of config.agents ?? []) {
      nextAgents.set(def.id, def);
    }
    this.configuredHostIds = new Set(Object.keys(config.hosts ?? {}));

    for (const removedId of [...this.agentsById.keys()]) {
      if (!nextAgents.has(removedId)) {
        this.agentsById.delete(removedId);
        this.lastSnapshots.delete(removedId);
      }
    }
    const existingIds: string[] = [];
    for (const [id, def] of nextAgents) {
      const existed = this.agentsById.has(id);
      this.agentsById.set(id, def);
      if (existed) existingIds.push(id);
    }

    if (!this.seeded) {
      this.seeded = true;
      for (const id of this.agentsById.keys()) {
        const snap = this.computeRecord(id);
        if (snap) this.lastSnapshots.set(id, snap);
      }
      return;
    }

    for (const id of this.agentsById.keys()) {
      if (!this.lastSnapshots.has(id)) {
        const snap = this.computeRecord(id);
        if (snap) this.lastSnapshots.set(id, snap);
      }
    }
    if (existingIds.length > 0) {
      this.refresh(existingIds);
    }
  }

  getHealth(agentIds?: readonly string[]): AgentsHealthResult {
    this.ensureQuotaSubscription();
    const targetIds = this.resolveTargetIds(agentIds);
    const agents: AgentHealthRecord[] = [];
    for (const id of targetIds) {
      const record = this.computeRecord(id);
      if (record) agents.push(record);
    }
    return { agents };
  }

  notifyHostAvailabilityChanged(): void {
    if (this.disposed) return;
    const remoteAgentIds: string[] = [];
    for (const [id, def] of this.agentsById) {
      if (def.host) remoteAgentIds.push(id);
    }
    if (remoteAgentIds.length > 0) {
      this.refresh(remoteAgentIds);
    }
  }

  notifyCooldownChanged(agentId: string): void {
    if (this.disposed) return;
    if (this.agentsById.has(agentId)) {
      this.refresh([agentId]);
    }
  }

  notifyQuotaSourceChanged(sourceKey: string): void {
    if (this.disposed) return;
    const quota = this.getQuota();
    const affected: string[] = [];
    for (const [id, def] of this.agentsById) {
      if (!quota || quota.sourceOf(def) === sourceKey) {
        affected.push(id);
      }
    }
    if (affected.length > 0) {
      this.refresh(affected);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.quotaUnsub?.();
    this.quotaUnsub = undefined;
    this.subscribedQuota = undefined;
  }

  private ensureQuotaSubscription(): void {
    if (this.disposed) return;
    const quota = this.getQuota();
    if (quota === this.subscribedQuota) return;
    this.quotaUnsub?.();
    this.quotaUnsub = undefined;
    this.subscribedQuota = quota;
    if (quota) {
      this.quotaUnsub = quota.subscribe((sourceKey) => {
        this.notifyQuotaSourceChanged(sourceKey);
      });
    }
  }

  private buildSnapshot(object: string): AgentsHealthResult {
    const trimmed = object.trim();
    if (trimmed === '' || trimmed === '*') {
      return this.getHealth();
    }
    return this.getHealth([trimmed]);
  }

  private resolveTargetIds(agentIds: readonly string[] | undefined): string[] {
    if (!agentIds) {
      return [...this.agentsById.keys()].sort();
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of agentIds) {
      if (seen.has(id) || !this.agentsById.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  private resolveHostStatus(def: AgentDef): {
    readonly hostStatus: AgentHostStatus;
    readonly hostOnline?: boolean;
  } {
    if (!def.host) {
      return { hostStatus: 'local', hostOnline: true };
    }
    if (!this.isHostOffline || !this.configuredHostIds.has(def.host)) {
      return { hostStatus: 'unknown' };
    }
    const offline = this.isHostOffline(def.host);
    return offline
      ? { hostStatus: 'offline', hostOnline: false }
      : { hostStatus: 'online', hostOnline: true };
  }

  private computeRecord(agentId: string): AgentHealthRecord | undefined {
    const def = this.agentsById.get(agentId);
    if (!def) return undefined;

    const host = this.resolveHostStatus(def);
    const coolingDown = this.isCoolingDown(agentId);
    const rawCooldownUntil = coolingDown ? this.getCooldownUntil(agentId) : undefined;
    const cooldownUntil =
      typeof rawCooldownUntil === 'number' && Number.isFinite(rawCooldownUntil)
        ? rawCooldownUntil
        : undefined;

    const quotaReadout = this.getQuota();
    const rawPools = quotaReadout?.cachedPools?.(def, this.now());
    const sanitizedPools = rawPools && rawPools.length > 0 ? sanitizeQuotaPools(rawPools) : undefined;
    const hasQuota = sanitizedPools !== undefined && sanitizedPools.length > 0;
    const quotaStatus: AgentQuotaStatus = hasQuota ? 'known' : 'unknown';

    const reasons: AgentUnavailableReason[] = [];
    if (host.hostStatus === 'offline') reasons.push('host_offline');
    if (coolingDown) reasons.push('cooldown');
    if (hasQuota && isQuotaExhausted(sanitizedPools, def.model)) {
      reasons.push('quota_exhausted');
    }

    let availability: AgentAvailabilityStatus;
    let available: boolean | undefined;
    if (reasons.length > 0) {
      availability = 'unavailable';
      available = false;
    } else if (host.hostStatus === 'unknown') {
      availability = 'unknown';
    } else {
      availability = 'available';
      available = true;
    }

    return {
      agentId,
      hostStatus: host.hostStatus,
      ...(host.hostOnline !== undefined ? { hostOnline: host.hostOnline } : {}),
      availability,
      ...(available !== undefined ? { available } : {}),
      ...(reasons.length > 0 ? { unavailableReasons: reasons } : {}),
      coolingDown,
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      quotaStatus,
      ...(hasQuota ? { quota: sanitizedPools } : {}),
    };
  }

  private refresh(agentIds: readonly string[]): void {
    for (const id of agentIds) {
      const next = this.computeRecord(id);
      if (!next) continue;
      const prev = this.lastSnapshots.get(id);
      this.lastSnapshots.set(id, next);
      if (!prev || !this.eventBus) continue;

      if (availabilitySignature(prev) !== availabilitySignature(next)) {
        const data: AgentAvailabilityChangedData = {
          agentId: id,
          previousAvailability: prev.availability,
          agent: next,
        };
        this.eventBus.publish({
          source: AGENTS_EVENT_SOURCE,
          object: id,
          type: AGENT_EVENT_TYPES.availabilityChanged,
          data,
        });
      }

      if (quotaSignature(prev) !== quotaSignature(next)) {
        const data: AgentQuotaChangedData = {
          agentId: id,
          agent: next,
        };
        this.eventBus.publish({
          source: AGENTS_EVENT_SOURCE,
          object: id,
          type: AGENT_EVENT_TYPES.quotaChanged,
          data,
        });
      }
    }
  }
}

export function createAgentsHealthCapability(
  service: PluginAgentHealthService
): PluginCapabilitySpec {
  return {
    name: AGENTS_HEALTH_CAPABILITY,
    methods: {
      [AGENTS_HEALTH_METHODS.get]: defineCapabilityMethod({
        paramsSchema: GetAgentsHealthParamsSchema,
        handler: ({ agentIds }) => service.getHealth(agentIds),
      }),
    },
  };
}

export function registerAgentsHealthCapability(
  registry: PluginCapabilityRegistry,
  service: PluginAgentHealthService
): void {
  registry.register(createAgentsHealthCapability(service));
}
