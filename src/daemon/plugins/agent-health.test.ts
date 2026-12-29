import { describe, expect, it, vi } from 'vitest';
import type { AgentDef } from '../../config/schema.js';
import type { QuotaPool } from '../../types.js';
import { createQuotaHub, type QuotaClock } from '../quota-hub.js';
import {
  AGENT_EVENT_TYPES,
  AGENTS_EVENT_SOURCE,
  AGENTS_HEALTH_CAPABILITY,
  AGENTS_HEALTH_METHODS,
  PluginAgentHealthService,
  registerAgentsHealthCapability,
  type AgentHealthRecord,
  type AgentsHealthResult,
} from './agent-health.js';
import { createPluginCapabilityRegistry } from './capabilities.js';
import { PluginEventBus, type PluginEvent, type PluginEventSession } from './events.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import { BUILTIN_EVENT_SOURCES } from './supervisor.js';

function makeAgent(id: string, extra: Partial<AgentDef> = {}): AgentDef {
  return {
    id,
    harness: 'claude',
    cwd: '/tmp/work',
    env: {},
    ...extra,
  } as AgentDef;
}

function makeFakeClock(start = 1_700_000_000_000): {
  clock: QuotaClock;
  advance: (ms: number) => void;
} {
  let now = start;
  const timers = new Map<number, { due: number; fn: () => void }>();
  let nextId = 1;
  return {
    clock: {
      now: () => now,
      schedule: (fn, ms) => {
        const id = nextId++;
        timers.set(id, { due: now + ms, fn });
        return () => void timers.delete(id);
      },
    },
    advance: (ms) => {
      now += ms;
      for (const [id, t] of [...timers]) {
        if (t.due <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
  };
}

function makeFakeSession(pluginId: string): {
  session: PluginEventSession;
  delivered: PluginEvent[];
  gaps: Array<{ after: string; reason: string }>;
  close: () => void;
} {
  let closed = false;
  const closeListeners = new Set<() => void>();
  const delivered: PluginEvent[] = [];
  const gaps: Array<{ after: string; reason: string }> = [];
  const session: PluginEventSession = {
    pluginId,
    get closed() {
      return closed;
    },
    async request<TResult = unknown>(
      method: string,
      params?: Record<string, unknown>
    ): Promise<TResult> {
      if (method === 'events.deliver' && params) {
        if (Array.isArray(params.events)) {
          delivered.push(...(params.events as PluginEvent[]));
        }
        if (params.gap && typeof params.gap === 'object') {
          gaps.push(params.gap as { after: string; reason: string });
        }
        return { acked: true } as TResult;
      }
      return {} as TResult;
    },
    onClosed(cb: () => void): () => void {
      closeListeners.add(cb);
      return () => void closeListeners.delete(cb);
    },
  };
  return {
    session,
    delivered,
    gaps,
    close: () => {
      closed = true;
      for (const cb of [...closeListeners]) cb();
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
}

describe('PluginAgentHealthService & agents.health capability (G1)', () => {
  it('registers gateway.agents in BUILTIN_EVENT_SOURCES', () => {
    expect(BUILTIN_EVENT_SOURCES).toContain(AGENTS_EVENT_SOURCE);
  });

  it('reports local, online, offline, unknown host, cooldown, and unknown/known quota without triggering extra reads', () => {
    const { clock } = makeFakeClock(1_000_000);
    const quotaCommand = vi.fn(async () => ({ ok: true as const, output: '' }));
    const hub = createQuotaHub({
      command: quotaCommand,
      harnessQuota: () => ({ key: (d) => `source:${d.id}` }),
      clock,
    });

    const offlineHosts = new Set<string>(['node-b']);
    const cooling = new Map<string, number | undefined>([['remote-a', 1_060_000]]);

    const service = new PluginAgentHealthService({
      clock,
      getQuota: () => hub,
      isHostOffline: (hostId) => offlineHosts.has(hostId),
      isCoolingDown: (agentId) => cooling.has(agentId),
      getCooldownUntil: (agentId) => cooling.get(agentId),
    });

    const localDef = makeAgent('local-a', { quotaCommand: 'fake-quota' });
    const remoteOnline = makeAgent('remote-a', { host: 'node-a' });
    const remoteOffline = makeAgent('remote-b', { host: 'node-b' });
    const remoteUnknownHost = makeAgent('remote-c', { host: 'node-missing' });

    service.configure({
      agents: [localDef, remoteOnline, remoteOffline, remoteUnknownHost],
      hosts: { 'node-a': { ssh: 'node-a' }, 'node-b': { ssh: 'node-b' } },
    });

    // Only seed quota for remote-a via existing hub push; local-a has no reading yet.
    hub.record(remoteOnline, [
      {
        id: 'claude-5h',
        remaining: 0.72,
        resetsAt: 1_500_000,
        account: 'alice@example.com',
        accountKey: 'secret-auth-index-1',
        detail: '$12 / $100 (alice@example.com)',
      },
    ]);

    const res = service.getHealth();
    expect(quotaCommand).not.toHaveBeenCalled();

    const byId = new Map<string, AgentHealthRecord>(res.agents.map((a) => [a.agentId, a]));

    // local-a: no quota reading yet -> quotaStatus: 'unknown', never fabricated as 0 or 1.
    expect(byId.get('local-a')).toEqual({
      agentId: 'local-a',
      host: 'local',
      hostStatus: 'local',
      hostOnline: true,
      availability: 'available',
      available: true,
      coolingDown: false,
      quotaStatus: 'unknown',
    });

    // remote-a: host online, cooling down, quota sanitized (no account/email/accountKey/detail).
    const remoteARecord = byId.get('remote-a');
    expect(remoteARecord).toEqual({
      agentId: 'remote-a',
      host: 'node-a',
      hostStatus: 'online',
      hostOnline: true,
      availability: 'unavailable',
      available: false,
      unavailableReasons: ['cooldown'],
      coolingDown: true,
      cooldownUntil: 1_060_000,
      quotaStatus: 'known',
      quota: [{ id: 'claude-5h', remaining: 0.72, resetsAt: 1_500_000, readAt: 1_000_000 }],
    });
    expect(JSON.stringify(remoteARecord)).not.toContain('alice@example.com');
    expect(JSON.stringify(remoteARecord)).not.toContain('secret-auth-index-1');
    expect(JSON.stringify(remoteARecord)).not.toContain('$12');

    // remote-b: host offline -> unavailable with host_offline.
    expect(byId.get('remote-b')).toEqual({
      agentId: 'remote-b',
      host: 'node-b',
      hostStatus: 'offline',
      hostOnline: false,
      availability: 'unavailable',
      available: false,
      unavailableReasons: ['host_offline'],
      coolingDown: false,
      quotaStatus: 'unknown',
    });

    // remote-c: unconfigured host -> hostStatus unknown, availability unknown, no booleans guessed.
    expect(byId.get('remote-c')).toEqual({
      agentId: 'remote-c',
      host: 'node-missing',
      hostStatus: 'unknown',
      availability: 'unknown',
      coolingDown: false,
      quotaStatus: 'unknown',
    });

    // Filter by agentIds ignores unknown agent IDs cleanly.
    const filtered = service.getHealth(['local-a', 'nonexistent', 'local-a']);
    expect(filtered.agents.map((a) => a.agentId)).toEqual(['local-a']);

    service.dispose();
    hub.dispose();
  });

  it('aggregates multi-account pools without leaking accounts and evaluates quota exhaustion per model/family', () => {
    const { clock, advance } = makeFakeClock(2_000_000);
    const hub = createQuotaHub({
      harnessQuota: () => ({ key: (d) => `source:${d.id}` }),
      clock,
    });

    const service = new PluginAgentHealthService({ clock, getQuota: () => hub });
    const agyAny = makeAgent('agy-any', { harness: 'agy' });
    const agyGemini = makeAgent('agy-gemini', { harness: 'agy', model: 'gemini-2.5-pro' });
    const multiAcct = makeAgent('cc-pool', { harness: 'claude' });
    service.configure({ agents: [agyAny, agyGemini, multiAcct] });

    // agy-any: gemini exhausted, 3p still has 0.6 -> not exhausted without model constraint.
    hub.record(agyAny, [
      { id: 'gemini-5h', remaining: 0, resetsAt: 2_100_000 },
      { id: '3p-5h', remaining: 0.6, resetsAt: 2_100_000 },
    ]);
    // agy-gemini: model targets gemini -> exhausted.
    hub.record(agyGemini, [
      { id: 'gemini-5h', remaining: 0, resetsAt: 2_100_000 },
      { id: '3p-5h', remaining: 0.6, resetsAt: 2_100_000 },
    ]);
    // multi-account reading for cc-pool: deduplicated by pool id without leaking account names.
    const multiPools: QuotaPool[] = [
      { id: 'claude-5h', remaining: 0.1, resetsAt: 2_200_000, account: 'a@example.com' },
      { id: 'claude-5h', remaining: 0.85, resetsAt: 2_300_000, account: 'b@example.com' },
    ];
    hub.record(multiAcct, multiPools);

    const res = service.getHealth();
    const byId = new Map(res.agents.map((a) => [a.agentId, a]));

    expect(byId.get('agy-any')?.availability).toBe('available');
    expect(byId.get('agy-gemini')?.availability).toBe('unavailable');
    expect(byId.get('agy-gemini')?.unavailableReasons).toEqual(['quota_exhausted']);

    const cc = byId.get('cc-pool');
    expect(cc?.quota).toEqual([{ id: 'claude-5h', remaining: 0.85, resetsAt: 2_300_000, readAt: 2_000_000 }]);
    expect(JSON.stringify(cc)).not.toContain('example.com');

    // Past resetsAt, refilled() reflects available again without an extra read.
    advance(100_001);
    const afterRefill = service.getHealth(['agy-gemini']).agents[0];
    expect(afterRefill?.availability).toBe('available');
    expect(afterRefill?.quota?.find((p) => p.id === 'gemini-5h')?.remaining).toBe(1);

    service.dispose();
    hub.dispose();
  });

  it('publishes deduplicated availability/quota change events and supports reconnect replay + snapshot', async () => {
    const { clock, advance } = makeFakeClock(3_000_000);
    const hub = createQuotaHub({
      harnessQuota: () => ({ key: (d) => `source:${d.id}` }),
      clock,
    });
    const bus = new PluginEventBus({ generation: 'gen-g1', clock });
    const offlineHosts = new Set<string>();
    const cooling = new Map<string, number | undefined>();

    const service = new PluginAgentHealthService({
      eventBus: bus,
      clock,
      getQuota: () => hub,
      isHostOffline: (hostId) => offlineHosts.has(hostId),
      isCoolingDown: (agentId) => cooling.has(agentId),
      getCooldownUntil: (agentId) => cooling.get(agentId),
    });

    const def = makeAgent('worker-1', { host: 'box-1' });
    service.configure({ agents: [def], hosts: { 'box-1': { ssh: 'box-1' } } });

    const sub1 = makeFakeSession('plugin-a');
    const subRes = bus.subscribe(sub1.session, { source: AGENTS_EVENT_SOURCE });
    const initialCursor = subRes.cursor;

    // 1. Repeated no-op notifications must not spam events.
    service.notifyHostAvailabilityChanged();
    service.notifyCooldownChanged('worker-1');
    await flushMicrotasks();
    expect(sub1.delivered).toHaveLength(0);

    // 2. Host goes offline: available -> unavailable pushed once.
    offlineHosts.add('box-1');
    service.notifyHostAvailabilityChanged();
    service.notifyHostAvailabilityChanged();
    await flushMicrotasks();
    expect(sub1.delivered).toHaveLength(1);
    expect(sub1.delivered[0]?.type).toBe(AGENT_EVENT_TYPES.availabilityChanged);
    expect(sub1.delivered[0]?.object).toBe('worker-1');
    expect(sub1.delivered[0]?.data).toMatchObject({
      agentId: 'worker-1',
      previousAvailability: 'available',
      agent: { availability: 'unavailable', available: false, hostOnline: false },
    });

    // 3. Quota arrives: quota_changed pushed once. Re-reading identical remaining/resetsAt with newer readAt does not spam.
    hub.record(def, [{ id: 'claude-5h', remaining: 0.5, resetsAt: 4_000_000 }]);
    await flushMicrotasks();
    expect(sub1.delivered).toHaveLength(2);
    expect(sub1.delivered[1]?.type).toBe(AGENT_EVENT_TYPES.quotaChanged);

    advance(60_000);
    hub.record(def, [{ id: 'claude-5h', remaining: 0.5, resetsAt: 4_000_000 }]);
    await flushMicrotasks();
    expect(sub1.delivered).toHaveLength(2);

    // 4. Plugin disconnects while host recovers (unavailable -> available) and quota changes.
    const cursorBeforeDrop = sub1.delivered[1]!.cursor;
    sub1.close();

    offlineHosts.delete('box-1');
    service.notifyHostAvailabilityChanged();
    hub.record(def, [{ id: 'claude-5h', remaining: 0.4, resetsAt: 4_000_000 }]);

    // Reconnect with `after` cursor: receives missed events in order.
    const sub2 = makeFakeSession('plugin-a');
    bus.subscribe(sub2.session, { source: AGENTS_EVENT_SOURCE, after: cursorBeforeDrop });
    await flushMicrotasks();
    expect(sub2.delivered.map((e) => e.type)).toEqual([
      AGENT_EVENT_TYPES.availabilityChanged,
      AGENT_EVENT_TYPES.quotaChanged,
    ]);
    expect(sub2.delivered[0]?.data).toMatchObject({
      previousAvailability: 'unavailable',
      agent: { availability: 'available', available: true, hostOnline: true },
    });

    // Snapshot catches up full current state after a gap or cold start.
    const snapAll = await bus.snapshot(AGENTS_EVENT_SOURCE, '*', 'plugin-a');
    expect((snapAll.data as AgentsHealthResult).agents).toHaveLength(1);
    expect((snapAll.data as AgentsHealthResult).agents[0]?.quota?.[0]?.remaining).toBe(0.4);
    expect(snapAll.cursor).not.toBe(initialCursor);

    const snapOne = await bus.snapshot(AGENTS_EVENT_SOURCE, 'worker-1', 'plugin-a');
    expect((snapOne.data as AgentsHealthResult).agents.map((a) => a.agentId)).toEqual(['worker-1']);

    sub2.close();
    service.dispose();
    hub.dispose();
  });

  it('enforces capability gating and strict parameter validation on agents.health RPC', async () => {
    const service = new PluginAgentHealthService();
    service.configure({ agents: [makeAgent('cc')] });
    const registry = createPluginCapabilityRegistry();
    registerAgentsHealthCapability(registry, service);

    // Without declaring agents.health, the method is not exposed.
    const denied = registry.resolveForManifest({
      capabilities: { required: [], optional: [] },
    });
    expect(denied.availableCapabilities).not.toContain(AGENTS_HEALTH_CAPABILITY);
    expect(denied.methods[AGENTS_HEALTH_METHODS.get]).toBeUndefined();

    // With agents.health declared, valid calls succeed and invalid params are rejected.
    const allowed = registry.resolveForManifest({
      capabilities: { required: [AGENTS_HEALTH_CAPABILITY], optional: [] },
    });
    const methodSpec = allowed.methods[AGENTS_HEALTH_METHODS.get]!;
    const handler = typeof methodSpec === 'function' ? methodSpec : methodSpec.handler;
    const ctx = {
      pluginId: 'with-health',
      requestId: 1,
      signal: new AbortController().signal,
      grantedCapabilities: new Set(allowed.availableCapabilities),
    };

    const ok = (await handler({}, ctx)) as AgentsHealthResult;
    expect(ok.agents.map((a) => a.agentId)).toEqual(['cc']);

    await expect(Promise.resolve().then(() => handler({ unknownField: true }, ctx))).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
    });
    await expect(Promise.resolve().then(() => handler({ agentIds: [''] }, ctx))).rejects.toBeInstanceOf(PluginRpcError);
    service.dispose();
  });
});
