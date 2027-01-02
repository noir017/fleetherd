import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { findAgent, parseConfig, type Config } from '../../src/config/schema.js';
import type { ConversationAddress } from '../../src/core/conversation.js';
import { ConversationRegistry } from '../../src/daemon/conversation.js';
import { ConversationStore } from '../../src/daemon/conversation-store.js';
import { CrossSessionGuard } from '../../src/daemon/cross-session.js';
import type { AgentFactory, AgentSession } from '../../src/daemon/agent.js';
import { defineCapabilityMethod, PluginCapabilityRegistry } from '../../src/daemon/plugins/capabilities.js';
import { registerUiEntriesCapability } from '../../src/daemon/plugins/entries.js';
import { PluginEventBus, registerEventsSubscribeCapability } from '../../src/daemon/plugins/events.js';
import {
  PluginInstructionsStore,
  registerInstructionsManageCapability,
} from '../../src/daemon/plugins/instructions.js';
import { PluginOperationLedger, registerOperationsQueryCapability } from '../../src/daemon/plugins/operations.js';
import { registerSessionsActionsCapability } from '../../src/daemon/plugins/session-actions.js';
import { GatewayPluginSupervisor, type GatewayPluginSupervisorConfig } from '../../src/daemon/plugins/supervisor.js';
import {
  PluginTopicManager,
  createSuperAgentWorkSessionAuthorizer,
  registerTopicsManageCapability,
} from '../../src/daemon/plugins/topics.js';
import {
  PluginTriggerManager,
  registerTriggersManageCapability,
  type PluginTriggerClock,
} from '../../src/daemon/plugins/triggers.js';
import { HistoryStore } from '../../src/history/store.js';
import type { PlatformAdapter } from '../../src/platform/adapter.js';
import { ensureSuperAgentPlugin } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'dist', 'gateway-plugins');

beforeAll(() => {
  ensureSuperAgentPlugin();
}, 120_000);

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s04-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

class FakeClock implements PluginTriggerClock {
  private current: number;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private nextId = 1;

  constructor(isoStart: string) {
    this.current = Date.parse(isoStart);
  }

  now(): number {
    return this.current;
  }

  schedule(fn: () => void, ms: number): () => void {
    const id = this.nextId++;
    const at = this.current + Math.max(0, ms);
    this.timers.set(id, { at, fn });
    return () => {
      this.timers.delete(id);
    };
  }

  advance(ms: number): void {
    const target = this.current + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, entry] of this.timers.entries()) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.current = entry.at;
      entry.fn();
    }
    this.current = target;
  }
}

async function waitForRunning(supervisor: GatewayPluginSupervisor, pluginId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = supervisor.list().find((s) => s.id === pluginId || s.configId === pluginId);
    if (snap?.state === 'running') return;
    if (snap?.state === 'failed' || snap?.state === 'rejected') {
      throw new Error(`plugin ${pluginId} entered ${snap.state}: ${snap.reason ?? ''}`);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`timed out waiting for plugin ${pluginId} to reach running`);
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('timed out waiting for condition');
}

let globalThreadSeq = 0;

function makeFakeWebAdapter() {
  let msgSeq = 0;
  let pushAvailable = true;
  const posted: Array<{ address: ConversationAddress; text: string; kind?: string }> = [];
  const pushes: Array<{ address: ConversationAddress; title: string; body: string }> = [];
  const adapter: PlatformAdapter = {
    platform: 'web',
    platformType: 'webui',
    capabilities: {
      editMessage: true,
      deleteMessage: false,
      thread: true,
      buttons: true,
      fileUpload: false,
      reactions: false,
      maxMessageLength: 16_000,
    },
    async start() {},
    async stop() {},
    onMessage() {},
    measureRendered: (text: string) => text.length,
    async deleteMessage() {},
    async sendFile() {
      return { messageId: 'f-1' };
    },
    async addReaction() {},
    async sendButtons() {
      return { messageId: 'b-1' };
    },
    async editButtons() {},
    topics: {
      defaultAddress: () => ({ channel: 'main' }),
      create: async () => {
        globalThreadSeq++;
        return { channel: 'main', thread: `th-${globalThreadSeq}` };
      },
    } as unknown as PlatformAdapter['topics'],
    async createThread() {
      globalThreadSeq++;
      return { address: { channel: 'main', thread: `th-${globalThreadSeq}` } };
    },
    async sendMessage(address, text, opts) {
      msgSeq++;
      posted.push({ address, text, kind: opts?.kind });
      return { messageId: `m-${msgSeq}` };
    },
    async editMessage() {},
    async sendUrgentPush(address, notice) {
      if (!pushAvailable) return false;
      pushes.push({ address, title: notice.title, body: notice.body });
      return true;
    },
  } as unknown as PlatformAdapter;
  return {
    adapter,
    posted,
    pushes,
    setPushAvailable(v: boolean) {
      pushAvailable = v;
    },
  };
}

function makeStubFactory() {
  const sessions = new Map<string, AgentSession>();
  const prompts: Array<{ id: string; prompt: string }> = [];
  const factory = {
    getOrCreate(id: string): AgentSession {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async (prompt: string, cb?: { onText?: (t: string) => void }) => {
            prompts.push({ id, prompt });
            cb?.onText?.('ok');
          },
          abort: () => {},
          dispose: () => {},
          reclaimState: () => 'resumable',
          ensureSession: async () => {},
          backgroundTasks: () => ({ tasks: [], settled: [] }),
          stopBackground: () => false,
        } as unknown as AgentSession;
        sessions.set(id, s);
      }
      return s;
    },
    peek: (id: string) => sessions.get(id),
    dispose: (id: string) => {
      sessions.delete(id);
    },
  } as unknown as AgentFactory;
  return { factory, prompts };
}

function createIsolatedS04Gateway(dir: string, startIso = '2026-12-28T00:00:00.000Z') {
  const workerRoot = path.join(dir, 'worker-root');
  fs.mkdirSync(workerRoot, { recursive: true });

  const cfg: Config = parseConfig({
    agents: [
      { id: 'main-butler', harness: 'claude', cwd: workerRoot },
      { id: 'duty-worker', harness: 'codex', cwd: workerRoot },
      { id: 'private-vault', harness: 'gemini', cwd: workerRoot, private: true },
    ],
    routing: { default: 'duty-worker' },
    delegation: { confirm: true },
    platforms: {
      web: { type: 'webui', host: '127.0.0.1', port: 18094, token: 'test-token-s04' },
    },
  });

  const clock = new FakeClock(startIso);
  const { adapter, posted, pushes, setPushAvailable } = makeFakeWebAdapter();
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const convStore = new ConversationStore(path.join(dir, 'conversations.json'));
  const history = new HistoryStore(path.join(dir, 'history.db'));
  const guard = new CrossSessionGuard({ now: () => clock.now() });
  const eventBus = new PluginEventBus();
  const { factory } = makeStubFactory();
  const registry = new ConversationRegistry(cfg, platforms, factory, clock, undefined, convStore, undefined, undefined, history);

  const isPrivateAgent = (agentId: string): boolean => findAgent(cfg, agentId)?.private === true;
  const isPluginReady = (): boolean => true;

  const dutyCalls: Array<{ topicId: string; text: string; generation: number }> = [];
  const resetCalls: Array<{ topicId: string; reason?: string; generation: number }> = [];
  const deliveredOrdinary: Array<{ key: string; text: string; source: string }> = [];
  const pendingDutyResolvers: Array<() => void> = [];
  let holdDuty = false;
  let busyDuty = false;
  let generationSeq = 0;

  const appendHistory = (key: string, role: 'user' | 'agent' | 'tool', text: string, ts = clock.now()) => {
    const rec = convStore.recordOf(key);
    const sid = history.session({
      key,
      platform: rec?.lane?.platform ?? 'web',
      title: rec?.title ?? key,
      agent: rec?.agent ?? 'duty-worker',
      host: '',
      cwd: rec?.cwd ?? workerRoot,
      kind: 'normal',
      at: ts,
    });
    if (sid !== undefined) {
      history.message(sid, { ts, role, kind: role === 'tool' ? 'tool' : 'normal', text });
    }
  };

  const triggerManager = new PluginTriggerManager({
    baseDir: dir,
    eventBus,
    isPluginEnabled: () => true,
    isPluginReady,
    clock,
    defaultTz: 'UTC',
  });

  const topicManager = new PluginTopicManager({
    store: convStore,
    eventBus,
    isPluginReady,
    isPrivateAgent,
    platforms,
    clock,
    defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
    authorizer: createSuperAgentWorkSessionAuthorizer({
      isPluginReady,
      isPrivateAgent,
      fallback: () => ({ decision: 'confirm', fallbackReason: 'no_grant' }),
    }),
    conversationKeyForMessage: (msg) => registry.conversationKeyForMessage(msg),
    openManagedTopic: (opts) => registry.openManagedTopic(opts),
    sendManagedMessage: async (opts) => {
      appendHistory(opts.key, 'user', opts.text);
      const managed = convStore.managedOf(opts.key);
      if (managed?.key.startsWith('duty:')) {
        dutyCalls.push({ topicId: opts.key, text: opts.text, generation: generationSeq });
        busyDuty = true;
        // As in the gateway, the turn starts once the message is handed over.
        setImmediate(() => topicManager.onTurnStarted(opts.key));
        const complete = () => {
          busyDuty = false;
          appendHistory(opts.key, 'agent', `handled batch #${dutyCalls.length}`);
          topicManager.onTurnEnded(opts.key, { kind: 'done', text: `handled batch #${dutyCalls.length}` });
        };
        if (holdDuty) {
          pendingDutyResolvers.push(complete);
        } else {
          setTimeout(complete, 10);
        }
      }
    },
    closeManagedSession: () => {},
    replaceManagedSession: async (opts) => {
      generationSeq++;
      resetCalls.push({ topicId: opts.key, generation: generationSeq });
      const rec = convStore.recordOf(opts.key);
      if (rec) {
        convStore.setGeneration(opts.key, generationSeq);
      }
      return { agentId: opts.agentId ?? 'duty-worker', generation: generationSeq, sessionId: `sess-${generationSeq}` };
    },
    isBusy: (key) => {
      const managed = convStore.managedOf(key);
      return managed?.key.startsWith('duty:') ? busyDuty : false;
    },
    hasActiveWork: (key) => {
      const managed = convStore.managedOf(key);
      return managed?.key.startsWith('duty:') ? busyDuty : false;
    },
    createOrdinaryTopic: (opts) => registry.createOrdinaryTopic(opts),
    resolveTopicTarget: (ref) => registry.resolveTopicTarget(ref),
    readTopicHistory: (key, opts) => history.read(key, { ...(opts.since !== undefined ? { since: opts.since } : {}), limit: opts.limit }),
    deliverToTopic: async (opts) => {
      deliveredOrdinary.push({ key: opts.key, text: opts.text, source: opts.source });
      appendHistory(opts.key, 'user', opts.text);
      return 'started';
    },
    checkCrossSession: (src, dst) => guard.check(src, dst),
    recordCrossSession: (src, dst) => guard.record(src, dst),
    sendUrgentPush: async ({ platform, address, title, body }) =>
      (await platforms.get(platform)?.sendUrgentPush?.(address, { title, body })) ?? false,
    controlStateFile: path.join(dir, 'plugin-topics-control.json'),
  });

  const operations = new PluginOperationLedger({ baseDir: dir });
  const instructions = new PluginInstructionsStore({ baseDir: dir });
  const capabilities = new PluginCapabilityRegistry({ operations });
  registerSessionsActionsCapability(capabilities, () => undefined);
  registerInstructionsManageCapability(capabilities, instructions);
  registerOperationsQueryCapability(capabilities, operations);
  registerTopicsManageCapability(capabilities, topicManager);
  registerTriggersManageCapability(capabilities, triggerManager);
  registerEventsSubscribeCapability(capabilities, eventBus);
  capabilities.register({
    name: 'agents.health',
    methods: {
      'agents.health': defineCapabilityMethod({
        paramsSchema: z.object({}).passthrough(),
        handler: () => ({
          agents: [
            { agentId: 'main-butler', availability: 'available', activeTurns: 0 },
            { agentId: 'duty-worker', availability: 'available', activeTurns: 0 },
          ],
        }),
      }),
    },
  });

  const supervisor = new GatewayPluginSupervisor({
    configDir: dir,
    bundledDir: BUNDLED_DIR,
    registry: capabilities,
    instructionsStore: instructions,
    operationLedger: operations,
    eventBus,
    triggers: triggerManager,
  });
  registerUiEntriesCapability(capabilities, supervisor.entries());

  const supervisorCfg: GatewayPluginSupervisorConfig = {
    agents: cfg.agents,
    platforms: cfg.platforms,
    plugins: [
      {
        id: 'super-agent',
        enabled: true,
        config: {
          'roles.main.agent': 'main-butler',
          'roles.duty.agent': 'duty-worker',
          'runtime.patrol_interval_minutes': 30,
          'runtime.max_auto_retries': 1,
          'runtime.nudge_interval_minutes': 30,
          'notifications.alert_merge_window_minutes': 30,
        },
      },
    ],
  };

  return {
    clock,
    cfg,
    convStore,
    history,
    registry,
    topicManager,
    triggerManager,
    supervisor,
    supervisorCfg,
    posted,
    pushes,
    setPushAvailable,
    dutyCalls,
    resetCalls,
    deliveredOrdinary,
    appendHistory,
    setHoldDuty(v: boolean) {
      holdDuty = v;
    },
    releaseNextDuty() {
      const fn = pendingDutyResolvers.shift();
      if (!fn) throw new Error('no held duty batch to release');
      fn();
    },
  };
}

describe('S04 super-agent automated duty, alerts, and review scheduling', () => {
  it('replays empty patrol, busy queueing + rotation, pause_all, duplicate alerts + push fallback, quota exhaustion, and review lifecycle', async () => {
    const dir = makeTempDir();
    const gw = createIsolatedS04Gateway(dir);

    gw.supervisor.configure(gw.supervisorCfg);
    await gw.supervisor.whenIdle();
    await waitForRunning(gw.supervisor, 'super-agent');
    gw.triggerManager.start();

    const callAction = async <T = Record<string, unknown>>(action: string, params: Record<string, unknown> = {}): Promise<T> => {
      const res = await gw.supervisor.callSessionAction({
        pluginId: 'super-agent',
        action,
        params,
        context: {
          conversation: 'web:t:main:th-1',
          platform: 'web',
          topic: 'web:main/th-1',
          agent: 'main-butler',
          turn: 1,
        },
      });
      if (!res.ok) {
        throw new Error(`action ${action} failed: ${res.error ?? 'unknown error'}`);
      }
      return res.result as T;
    };

    try {
      // Wait for startup patrol trigger to be registered.
      await waitUntil(() => gw.triggerManager.listTriggers('super-agent').some((t) => t.key === 'super-agent:patrol'));

      // Create one ordinary topic + one private ordinary topic.
      const ord = await gw.registry.createOrdinaryTopic({
        platform: 'web',
        channel: 'main',
        agentId: 'duty-worker',
        title: 'Ordinary Repo Task',
      });
      // Seed a user-owned private topic directly in the conversation store to verify it is hidden from patrol.
      const privKey = 'web#main#priv-1';
      gw.convStore.bind(privKey, 'private-vault');

      // Security invariant #6: private topics must never appear in includeOrdinary listing.
      const listed = gw.topicManager.listTopics('super-agent', { includeOrdinary: true });
      expect(listed.some((t) => t.topicId === ord.key)).toBe(true);
      expect(listed.some((t) => t.topicId === privKey)).toBe(false);

      // 1) Empty patrol + tool-only messages -> ZERO model calls.
      gw.appendHistory(ord.key, 'tool', 'ran grep -rn foo');
      gw.clock.advance(30 * 60_000);
      await new Promise((r) => setTimeout(r, 150));
      expect(gw.dutyCalls.length).toBe(0);

      // Explicit patrol with still no new non-tool messages -> ZERO model calls.
      const emptyPatrol = await callAction<{ scanned: number; changed: number; queued: number; woke: boolean }>('duty.patrol');
      expect(emptyPatrol.changed).toBe(0);
      expect(emptyPatrol.woke).toBe(false);
      expect(gw.dutyCalls.length).toBe(0);

      // 2) Busy-time events wait in queue without interrupting or spawning a 2nd concurrent duty session;
      //    next batch gets a topic, and so a session, of its own.
      gw.setHoldDuty(true);
      gw.topicManager.onTurnEnded(ord.key, { kind: 'failed', error: new Error('build exit 1') });
      await waitUntil(() => gw.dutyCalls.length === 1);

      // While duty is busy, push a schedule.failed and another non-quota failure.
      gw.triggerManager.publishScheduleFailed({
        taskId: 'sch_nightly',
        taskName: 'nightly-sync',
        kind: 'bash',
        error: 'exit code 2',
        plannedAt: new Date(gw.clock.now()).toISOString(),
        platform: 'web',
        channel: 'main',
      });
      gw.topicManager.onTurnEnded(ord.key, { kind: 'failed', error: new Error('lint exit 1') });
      await waitUntil(async () => {
        const st = await callAction<{ queue: { pending: number; processing: number } }>('duty.status');
        return st.queue.pending === 2 && st.queue.processing === 1;
      });
      // Still only 1 concurrent duty session — never interrupted, never spawned a 2nd one.
      expect(gw.dutyCalls.length).toBe(1);

      // Release Batch 1 -> Batch 2 drains both queued events in a new topic under the primary one.
      gw.setHoldDuty(false);
      gw.releaseNextDuty();
      await waitUntil(() => gw.dutyCalls.length === 2);
      expect(gw.resetCalls.length).toBe(0);
      const [batch1, batch2] = gw.dutyCalls.map((c) => c.topicId);
      expect(batch2).not.toBe(batch1);
      expect(gw.convStore.managedOf(batch2!)?.parentTopicId).toBe(gw.convStore.managedOf(batch1!)?.parentTopicId);
      // Batch 1 told the user nothing: its title says so, and it is put away.
      await waitUntil(() => gw.convStore.managedOf(batch1!)?.visibility === 'collapsed');
      expect(gw.convStore.conversationTitle(batch1!)).toMatch(/^值班 \d\d:\d\d · 无新通知$/);
      expect(gw.dutyCalls[1]!.text).toContain('nightly-sync');
      expect(gw.dutyCalls[1]!.text).toContain('lint exit 1');
      // Wait for Batch 2 to settle.
      await waitUntil(async () => {
        const st = await callAction<{ duty: { busy: boolean }; queue: { pending: number; processing: number } }>('duty.status');
        return !st.duty.busy && st.queue.pending === 0 && st.queue.processing === 0;
      });

      // 3) Pause (work.pause_all): events queue up with ZERO automated wakes; resume_all drains them.
      const callsBeforePause = gw.dutyCalls.length;
      await callAction('work.pause_all', { reason: 'operator maintenance' });
      gw.triggerManager.publishScheduleFailed({
        taskId: 'sch_paused',
        taskName: 'paused-job',
        kind: 'bash',
        error: 'failed while paused',
        plannedAt: new Date(gw.clock.now()).toISOString(),
      });
      await waitUntil(async () => {
        const st = await callAction<{ queue: { pending: number } }>('duty.status');
        return st.queue.pending === 1;
      });
      expect(gw.dutyCalls.length).toBe(callsBeforePause);

      const pausedIntervene = await callAction<{ allowed: boolean; reason: string }>('duty.intervene', {
        targetTopicId: ord.key,
        kind: 'nudge',
        text: 'check status',
        nowMs: gw.clock.now(),
      });
      expect(pausedIntervene.allowed).toBe(false);
      expect(pausedIntervene.reason).toBe('paused_all');

      await callAction('work.resume_all', { reason: 'maintenance done' });
      await waitUntil(() => gw.dutyCalls.length === callsBeforePause + 1);
      expect(new Set(gw.dutyCalls.map((c) => c.topicId)).size).toBe(gw.dutyCalls.length);
      await waitUntil(async () => !(await callAction<{ duty: { busy: boolean } }>('duty.status')).duty.busy);

      // 4) Notification tiers + duplicate merge + Web Push + push unavailable fallback.
      const postedBeforeNotify = gw.posted.length;
      const normalRes = await callAction<{ ledgerOnly: boolean; delivered: boolean }>('duty.notify', {
        tier: 'normal',
        alertKey: 'progress-ord',
        summary: 'step 1 done',
        nowMs: gw.clock.now(),
      });
      expect(normalRes.ledgerOnly).toBe(true);
      expect(normalRes.delivered).toBe(false);
      expect(gw.posted.length).toBe(postedBeforeNotify);
      expect(gw.pushes.length).toBe(0);

      const imp1 = await callAction<{ delivered: boolean; merged: boolean }>('duty.notify', {
        tier: 'important',
        alertKey: 'dup-ci',
        summary: 'CI failed on branch',
        nowMs: gw.clock.now(),
      });
      expect(imp1.delivered).toBe(true);
      expect(imp1.merged).toBe(false);
      // The main agent is given it, to tell the user in its own words.
      expect(gw.posted.length).toBe(postedBeforeNotify);
      const told = () => gw.deliveredOrdinary.filter((d) => d.source === 'super-agent:duty' && d.text.includes('CI '));
      expect(told()).toHaveLength(1);
      expect(told()[0]!.text).toContain('CI failed on branch');
      expect(gw.pushes.length).toBe(0);

      // Duplicate within 30m merge window -> merged, zero new posts or pushes.
      gw.clock.advance(5 * 60_000);
      const imp2 = await callAction<{ delivered: boolean; merged: boolean; mergeCount: number }>('duty.notify', {
        tier: 'important',
        alertKey: 'dup-ci',
        summary: 'CI still failing',
        nowMs: gw.clock.now(),
      });
      expect(imp2.delivered).toBe(false);
      expect(imp2.merged).toBe(true);
      expect(imp2.mergeCount).toBe(2);
      expect(told()).toHaveLength(1);

      // Urgent with Web Push available -> posts to primary + sends push.
      const urg1 = await callAction<{ delivered: boolean; pushStatus: string; fallback: boolean }>('duty.notify', {
        tier: 'urgent',
        alertKey: 'prod-alert',
        summary: 'Database disk full',
        title: 'Urgent Alert',
        nowMs: gw.clock.now(),
      });
      expect(urg1.delivered).toBe(true);
      expect(urg1.pushStatus).toBe('sent');
      expect(urg1.fallback).toBe(false);
      expect(gw.pushes.length).toBe(1);

      // Urgent when Web Push is unavailable -> degrades cleanly to primary topic notice.
      gw.setPushAvailable(false);
      const urgFallback = await callAction<{ delivered: boolean; pushStatus: string; fallback: boolean }>('duty.notify', {
        tier: 'urgent',
        alertKey: 'prod-alert-2',
        summary: 'Queue stalled',
        nowMs: gw.clock.now(),
      });
      expect(urgFallback.delivered).toBe(true);
      expect(urgFallback.pushStatus).toBe('unavailable');
      expect(urgFallback.fallback).toBe(true);
      expect(gw.pushes.length).toBe(1);

      // 5) Quota exhaustion -> record and report ONLY; no duty wake, no nudge/retry/agent switch.
      const callsBeforeQuota = gw.dutyCalls.length;
      const origAgent = gw.convStore.recordOf(ord.key)?.agent;
      gw.topicManager.onTurnEnded(ord.key, { kind: 'failed', error: new Error('HTTP 429 rate_limit: quota exceeded') });
      await waitUntil(() => gw.deliveredOrdinary.some((d) => d.source === 'super-agent:duty' && d.text.includes('quota exhausted')));
      expect(gw.dutyCalls.length).toBe(callsBeforeQuota);
      expect(gw.convStore.recordOf(ord.key)?.agent).toBe(origAgent);

      const quotaReceipts = await callAction<{ receipts: Array<{ kind: string; target: string }> }>('receipts.list', {
        kind: 'quota_exhausted',
      });
      expect(quotaReceipts.receipts.length).toBeGreaterThanOrEqual(1);
      expect(quotaReceipts.receipts[0]!.target).toBe(ord.key);

      const quotaNudge = await callAction<{ allowed: boolean; reason: string }>('duty.intervene', {
        targetTopicId: ord.key,
        kind: 'nudge',
        text: 'try again',
        nowMs: gw.clock.now(),
      });
      expect(quotaNudge.allowed).toBe(false);
      expect(quotaNudge.reason).toBe('quota_exhausted');

      // 6) Review schedules: idempotent single creation, reschedule, fire, and cancel.
      const rev1 = await callAction<{ created: boolean; reused: boolean; schedule: { triggerKey: string } }>('review.schedule', {
        reviewKey: 'pr-101',
        kind: 'recheck',
        at: new Date(gw.clock.now() + 20 * 60_000).toISOString(),
        topicId: ord.key,
        summary: 'Recheck PR 101 CI',
      });
      expect(rev1.created).toBe(true);
      expect(rev1.reused).toBe(false);

      // Second schedule call with same reviewKey reuses existing trigger (no duplicate).
      const revDup = await callAction<{ created: boolean; reused: boolean }>('review.schedule', {
        reviewKey: 'pr-101',
        kind: 'recheck',
        at: new Date(gw.clock.now() + 40 * 60_000).toISOString(),
        topicId: ord.key,
      });
      expect(revDup.created).toBe(false);
      expect(revDup.reused).toBe(true);
      expect(gw.triggerManager.listTriggers('super-agent').filter((t) => t.key === rev1.schedule.triggerKey)).toHaveLength(1);

      // Reschedule to +10m from now.
      const resched = await callAction<{ rescheduled: boolean }>('review.reschedule', {
        reviewKey: 'pr-101',
        at: new Date(gw.clock.now() + 10 * 60_000).toISOString(),
        summary: 'Recheck PR 101 sooner',
      });
      expect(resched.rescheduled).toBe(true);

      const callsBeforeReviewFire = gw.dutyCalls.length;
      gw.clock.advance(11 * 60_000);
      await waitUntil(() => gw.dutyCalls.length === callsBeforeReviewFire + 1);
      expect(gw.dutyCalls.at(-1)!.text).toContain('pr-101');
      await waitUntil(async () => !(await callAction<{ duty: { busy: boolean } }>('duty.status')).duty.busy);

      // Schedule a recurring briefing and cancel it before it fires.
      const briefRev = await callAction<{ created: boolean; schedule: { triggerKey: string } }>('review.schedule', {
        reviewKey: 'daily-brief',
        kind: 'briefing',
        cron: '0 9 * * *',
        tz: 'UTC',
        summary: 'Morning handover',
      });
      expect(briefRev.created).toBe(true);
      const cancelRes = await callAction<{ cancelled: boolean; deleted: boolean }>('review.cancel', {
        reviewKey: 'daily-brief',
      });
      expect(cancelRes.cancelled).toBe(true);
      expect(cancelRes.deleted).toBe(true);
      expect(gw.triggerManager.listTriggers('super-agent').some((t) => t.key === briefRev.schedule.triggerKey)).toBe(false);
    } finally {
      gw.triggerManager.stop();
      await gw.supervisor.stop();
      gw.history.close();
    }
  }, 60_000);

  it('does not backfill pre-existing ordinary topics on first enable, then reports only new messages', async () => {
    const dir = makeTempDir();
    const gw = createIsolatedS04Gateway(dir);

    // Seed 4 ordinary topics with prior conversation history BEFORE enabling super-agent.
    const existingTopics: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const ord = await gw.registry.createOrdinaryTopic({
        platform: 'web',
        channel: 'main',
        agentId: 'duty-worker',
        title: `Pre-existing Topic ${i}`,
      });
      gw.appendHistory(ord.key, 'user', `pre-enable-user-${i}-a`);
      gw.appendHistory(ord.key, 'agent', `pre-enable-agent-${i}-b`);
      existingTopics.push(ord.key);
    }

    gw.supervisor.configure(gw.supervisorCfg);
    await gw.supervisor.whenIdle();
    await waitForRunning(gw.supervisor, 'super-agent');
    gw.triggerManager.start();

    const callAction = async <T = Record<string, unknown>>(action: string, params: Record<string, unknown> = {}): Promise<T> => {
      const res = await gw.supervisor.callSessionAction({
        pluginId: 'super-agent',
        action,
        params,
        context: {
          conversation: 'web:t:main:th-1',
          platform: 'web',
          topic: 'web:main/th-1',
          agent: 'main-butler',
          turn: 1,
        },
      });
      if (!res.ok) {
        throw new Error(`action ${action} failed: ${res.error ?? 'unknown error'}`);
      }
      return res.result as T;
    };

    try {
      await waitUntil(() => gw.triggerManager.listTriggers('super-agent').some((t) => t.key === 'super-agent:patrol'));

      // First patrol after enabling: zero queued events, zero duty wakes, zero messages sent to duty agent.
      const firstPatrol = await callAction<{ scanned: number; changed: number; queued: number; woke: boolean }>('duty.patrol');
      expect(firstPatrol.scanned).toBe(4);
      expect(firstPatrol.changed).toBe(0);
      expect(firstPatrol.queued).toBe(0);
      expect(firstPatrol.woke).toBe(false);
      expect(gw.dutyCalls.length).toBe(0);
      const statusAfterFirst = await callAction<{ queue: { pending: number; processing: number } }>('duty.status');
      expect(statusAfterFirst.queue.pending).toBe(0);
      expect(statusAfterFirst.queue.processing).toBe(0);

      // Append one new message to the first topic; next patrol must report ONLY this message.
      const targetTopic = existingTopics[0]!;
      gw.appendHistory(targetTopic, 'user', 'brand-new-post-enable-message');

      const secondPatrol = await callAction<{
        scanned: number;
        changed: number;
        queued: number;
        woke: boolean;
        topics?: string[];
      }>('duty.patrol');
      expect(secondPatrol.changed).toBe(1);
      expect(secondPatrol.queued).toBe(1);
      expect(secondPatrol.woke).toBe(true);
      expect(secondPatrol.topics).toEqual([targetTopic]);

      await waitUntil(() => gw.dutyCalls.length === 1);
      expect(gw.dutyCalls[0]!.text).toContain('brand-new-post-enable-message');
      expect(gw.dutyCalls[0]!.text).toContain('has 1 new message(s)');
      expect(gw.dutyCalls[0]!.text).not.toContain('pre-enable-');
    } finally {
      gw.triggerManager.stop();
      await gw.supervisor.stop();
      gw.history.close();
    }
  }, 60_000);
});
