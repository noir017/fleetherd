import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { findAgent, parseConfig, type Config } from '../../src/config/schema.js';
import type { ConversationAddress } from '../../src/core/conversation.js';
import { ConversationRegistry } from '../../src/daemon/conversation.js';
import { ConversationStore } from '../../src/daemon/conversation-store.js';
import { CrossSessionGuard } from '../../src/daemon/cross-session.js';
import type { AgentFactory, AgentSession } from '../../src/daemon/agent.js';
import { defineCapabilityMethod, PluginCapabilityRegistry } from '../../src/daemon/plugins/capabilities.js';
import { PluginOperationLedger, registerOperationsQueryCapability } from '../../src/daemon/plugins/operations.js';
import { registerUiEntriesCapability } from '../../src/daemon/plugins/entries.js';
import { PluginEventBus } from '../../src/daemon/plugins/events.js';
import {
  PluginInstructionsStore,
  registerInstructionsManageCapability,
} from '../../src/daemon/plugins/instructions.js';
import { registerSessionsActionsCapability } from '../../src/daemon/plugins/session-actions.js';
import { GatewayPluginSupervisor, type GatewayPluginSupervisorConfig } from '../../src/daemon/plugins/supervisor.js';
import {
  PluginTopicManager,
  createSuperAgentWorkSessionAuthorizer,
  registerTopicsManageCapability,
} from '../../src/daemon/plugins/topics.js';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s03-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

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

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('timed out waiting for condition');
}

function readRssKb(pid: number): number | undefined {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

let globalThreadSeq = 0;

function makeFakeWebAdapter() {
  let msgSeq = 0;
  const posted: Array<{ address: ConversationAddress; text: string; kind?: string }> = [];
  const adapter: PlatformAdapter = {
    name: 'web',
    capabilities: { edit: true, delete: false, thread: true, buttons: true, attachments: false, maxMessageLength: 16_000 },
    async start() {},
    async stop() {},
    onMessage() {},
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
  };
  return { adapter, posted };
}

/** Fake agent factory whose sessions intentionally report NO token usage (usage: undefined). */
function makeNoUsageStubFactory() {
  const sessions = new Map<string, AgentSession>();
  const waiters = new Map<string, Array<() => void>>();
  let holdMode = false;
  let runCount = 0;
  const usageReported = false;

  const factory = {
    getOrCreate(id: string): AgentSession {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async (_prompt: string, cb?: { onText?: (t: string) => void; onUsage?: (u: unknown) => void }) => {
            runCount++;
            if (holdMode) {
              await new Promise<void>((resolve) => {
                const list = waiters.get(id) ?? [];
                list.push(resolve);
                waiters.set(id, list);
              });
            }
            cb?.onText?.(`ok (no-usage agent run #${runCount})`);
            // Intentionally do NOT call cb.onUsage (usage === undefined).
          },
          abort: () => {
            for (const r of waiters.get(id) ?? []) r();
            waiters.delete(id);
          },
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
      for (const r of waiters.get(id) ?? []) r();
      waiters.delete(id);
      sessions.delete(id);
    },
  } as unknown as AgentFactory;

  return {
    factory,
    setHoldMode(hold: boolean) {
      holdMode = hold;
    },
    releaseAll() {
      for (const list of waiters.values()) {
        for (const r of list) r();
      }
      waiters.clear();
    },
    get runCount() {
      return runCount;
    },
    get usageReported() {
      return usageReported;
    },
  };
}

function createIsolatedGateway(dir: string, pluginConfig: Record<string, unknown> = {}) {
  const workerRoot = path.join(dir, 'worker-root');
  fs.mkdirSync(workerRoot, { recursive: true });

  const cfg: Config = parseConfig({
    agents: [
      { id: 'main-butler', harness: 'claude', cwd: workerRoot },
      { id: 'no-usage-worker', harness: 'codex', cwd: workerRoot },
      { id: 'worker-two', harness: 'codex', cwd: workerRoot },
      { id: 'private-vault', harness: 'gemini', cwd: workerRoot, private: true },
    ],
    routing: {
      default: 'no-usage-worker',
    },
    delegation: {
      confirm: true, // Security invariant #6: ordinary delegation still requires confirmation!
    },
    platforms: {
      web: { type: 'webui', host: '127.0.0.1', port: 18089, token: 'test-token-s03' },
    },
  });

  const { adapter, posted } = makeFakeWebAdapter();
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const convStore = new ConversationStore(path.join(dir, 'conversations.json'));
  const history = new HistoryStore(path.join(dir, 'history.db'));
  const guard = new CrossSessionGuard();
  const eventBus = new PluginEventBus();

  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref();
      return () => clearTimeout(t);
    },
  };
  const agentFactory = makeNoUsageStubFactory();
  const registry = new ConversationRegistry(
    cfg,
    platforms,
    agentFactory.factory,
    clock,
    undefined,
    convStore,
    undefined,
    undefined,
    history
  );

  const closedTopics: string[] = [];
  const isPrivateAgent = (agentId: string): boolean => findAgent(cfg, agentId)?.private === true;
  const isPluginReady = (): boolean => true;
  const appendHistory = (key: string, role: 'user' | 'agent', text: string, ts = Date.now()) => {
    const rec = convStore.recordOf(key);
    const sid = history.session({
      key,
      platform: rec?.lane?.platform ?? 'web',
      title: rec?.title ?? key,
      agent: rec?.agent ?? 'no-usage-worker',
      host: '',
      cwd: rec?.cwd ?? workerRoot,
      kind: 'normal',
      at: ts,
    });
    if (sid !== undefined) {
      history.message(sid, { ts, role, kind: 'normal', text });
    }
  };

  const topicManager = new PluginTopicManager({
    store: convStore,
    eventBus,
    isPluginReady,
    isPrivateAgent,
    platforms,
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
      setTimeout(() => {
        topicManager.onTurnStarted(opts.key);
        const session = agentFactory.factory.getOrCreate(opts.key) as unknown as {
          runTurn: (p: string, cb?: { onText?: (t: string) => void }) => Promise<void>;
        };
        let replyText = '';
        void session
          .runTurn(opts.text, {
            onText: (t) => {
              replyText += t;
              appendHistory(opts.key, 'agent', t);
            },
          })
          .then(() => {
            topicManager.onTurnEnded(opts.key, { kind: 'done', ...(replyText ? { reply: replyText } : {}) });
          });
      }, 0);
      return 'started';
    },
    closeManagedSession: (key) => {
      closedTopics.push(key);
      registry.closeManagedSession(key);
    },
    stopManagedTopic: (key, opts) => registry.stopManagedTopic(key, opts),
    replaceManagedSession: (opts) => registry.replaceManagedSession(opts),
    controlStateFile: path.join(dir, 'plugin-topics-control.json'),
    isBusy: () => false,
    backgroundTasks: () => 0,
    isWaitingForHuman: () => false,
    isTopicFailed: () => false,
    createOrdinaryTopic: (opts) => registry.createOrdinaryTopic(opts),
    resolveTopicTarget: (ref) => registry.resolveTopicTarget(ref),
    readTopicHistory: (key, opts) => history.read(key, { ...(opts.since !== undefined ? { since: opts.since } : {}), limit: opts.limit }),
    deliverToTopic: async (opts) => {
      appendHistory(opts.key, 'user', opts.text);
      return 'queued';
    },
    checkCrossSession: (src, dst) => guard.check(src, dst),
    recordCrossSession: (src, dst) => guard.record(src, dst),
  });

  const operationLedger = new PluginOperationLedger({ baseDir: dir });
  const instructionsStore = new PluginInstructionsStore({ baseDir: dir });
  const capRegistry = new PluginCapabilityRegistry({ operations: operationLedger });
  registerSessionsActionsCapability(capRegistry, () => undefined);
  registerInstructionsManageCapability(capRegistry, instructionsStore);
  registerTopicsManageCapability(capRegistry, topicManager);
  registerOperationsQueryCapability(capRegistry, operationLedger);
  capRegistry.register({
    name: 'agents.health',
    methods: {
      'agents.health': defineCapabilityMethod({
        paramsSchema: z.object({}).passthrough(),
        handler: () => ({
          agents: [
            { agentId: 'main-butler', availability: 'available', activeTurns: 0 },
            { agentId: 'no-usage-worker', availability: 'available', activeTurns: 0 },
            { agentId: 'worker-two', availability: 'available', activeTurns: 0 },
          ],
        }),
      }),
    },
  });

  const supervisor = new GatewayPluginSupervisor({
    configDir: dir,
    bundledDir: BUNDLED_DIR,
    registry: capRegistry,
    instructionsStore,
    operationLedger,
    eventBus,
  });
  registerUiEntriesCapability(capRegistry, supervisor.entries());

  const supervisorCfg: GatewayPluginSupervisorConfig = {
    agents: cfg.agents,
    platforms: cfg.platforms,
    plugins: [
      {
        id: 'super-agent',
        enabled: true,
        config: {
          'primary.title': 'Super Agent',
          'roles.main.agent': 'main-butler',
          'roles.work.agent': 'no-usage-worker',
          'runtime.max_concurrent_work': 2,
          'runtime.archive_delay_hours': 0,
          ...pluginConfig,
        },
      },
    ],
  };

  const callAction = (action: string, params: Record<string, unknown> = {}) =>
    supervisor.callSessionAction({
      pluginId: 'super-agent',
      action,
      params,
      context: { conversation: 'web:t:main:th-1', platform: 'web', topic: 'web:main/th-1', agent: 'main-butler', turn: 1 },
    });

  const setSettings = async (set: Record<string, unknown>) => {
    const view = supervisor.viewSettings('super-agent');
    if (!view) throw new Error('super-agent settings view unavailable');
    const res = await supervisor.updateSettings('super-agent', { revision: view.revision, set });
    if (!res.ok) throw new Error(`updateSettings failed: ${res.message}`);
    return res;
  };

  return {
    cfg,
    convStore,
    history,
    appendHistory,
    agentFactory,
    topicManager,
    operationLedger,
    supervisor,
    supervisorCfg,
    closedTopics,
    posted,
    callAction,
    setSettings,
  };
}

describe('Super Agent S03 end-to-end (parallel background work, takeover, archive/reopen, restart reconciliation, rotation)', () => {
  it('runs 2 parallel work sessions, supports takeover/interjection/pause-all/resume-all, denies private agents, and enforces terminate finality across restart', async () => {
    const dir = makeTempDir();
    const gw = createIsolatedGateway(dir);
    gw.supervisor.configure(gw.supervisorCfg);
    await gw.supervisor.whenIdle();

    try {
      await waitForRunning(gw.supervisor, 'super-agent');
      await gw.setSettings({
        'runtime.max_concurrent_work': 2,
        'runtime.archive_delay_hours': 0,
      });
      gw.agentFactory.setHoldMode(true);

      // 1. Start two concurrent background work sessions autonomously despite delegation.confirm: true.
      const r1 = await gw.callAction('work.start', {
        workKey: 'bg-1',
        title: 'Audit logs',
        agent: 'no-usage-worker',
        prompt: 'Inspect service logs',
      });
      expect(r1.ok).toBe(true);
      const w1 = (r1.result as { work: { workKey: string; topicId: string } }).work;
      expect(w1.topicId).toBeTruthy();

      const r2 = await gw.callAction('work.start', {
        workKey: 'bg-2',
        title: 'Check backups',
        agent: 'worker-two',
        prompt: 'Verify latest snapshots',
      });
      expect(r2.ok).toBe(true);
      const w2 = (r2.result as { work: { workKey: string; topicId: string } }).work;
      expect(w2.topicId).toBeTruthy();
      await new Promise((r) => setTimeout(r, 20));
      expect(gw.agentFactory.runCount).toBeGreaterThanOrEqual(2);
      expect(gw.agentFactory.usageReported).toBe(false);

      // 3rd concurrent work session hits max_concurrent_work = 2.
      const r3 = await gw.callAction('work.start', { workKey: 'bg-3', title: 'Overflow', prompt: 'Should fail' });
      expect(r3.ok).toBe(false);
      expect(r3.error).toContain('max_concurrent_work');

      // Private agent is denied.
      const rPriv = await gw.callAction('work.start', {
        workKey: 'bg-priv',
        agent: 'private-vault',
        prompt: 'Should be denied',
      });
      expect(rPriv.ok).toBe(false);

      // 2. Human takes over bg-1 -> plugin cannot send to bg-1, while bg-2 accepts interjection & primary continues.
      gw.topicManager.humanControlTopic(w1.topicId, 'takeover');
      const blockedSend = await gw.callAction('work.send', { workKey: 'bg-1', text: 'plugin intrude' });
      expect(blockedSend.ok).toBe(false);

      const interject = await gw.callAction('work.send', { workKey: 'bg-2', text: 'interject: also check checksums' });
      expect(interject.ok).toBe(true);

      // 3. Pause bg-2, then pause-all + resume-all preserves bg-1 (taken_over) and bg-2 (paused).
      expect((await gw.callAction('work.pause', { workKey: 'bg-2', reason: 'hold' })).ok).toBe(true);
      expect((await gw.callAction('work.pause_all', { reason: 'maintenance' })).ok).toBe(true);
      expect((await gw.callAction('work.resume_all', { reason: 'done' })).ok).toBe(true);

      const g1 = await gw.callAction('work.get', { workKey: 'bg-1', refresh: true });
      const g2 = await gw.callAction('work.get', { workKey: 'bg-2', refresh: true });
      expect((g1.result as { work: { controlStatus: string } }).work.controlStatus).toBe('taken_over');
      expect((g2.result as { work: { controlStatus: string } }).work.controlStatus).toBe('paused');

      // 4. Terminate bg-2 -> cannot be revived by send, resume, reopen, or start.
      expect((await gw.callAction('work.terminate', { workKey: 'bg-2', reason: 'cancel' })).ok).toBe(true);
      expect((await gw.callAction('work.send', { workKey: 'bg-2', text: 'revive' })).ok).toBe(false);
      expect((await gw.callAction('work.resume', { workKey: 'bg-2' })).ok).toBe(false);
      expect((await gw.callAction('work.reopen', { workKey: 'bg-2' })).ok).toBe(false);
      expect((await gw.callAction('work.start', { workKey: 'bg-2', prompt: 'revive' })).ok).toBe(false);

      // Restart super-agent and confirm terminated bg-2 STILL cannot be revived.
      await gw.supervisor.stop();
      gw.history.close();

      const gw2 = createIsolatedGateway(dir);
      gw2.supervisor.configure(gw2.supervisorCfg);
      await gw2.supervisor.whenIdle();
      try {
        await waitForRunning(gw2.supervisor, 'super-agent');
        expect((await gw2.callAction('work.reopen', { workKey: 'bg-2' })).ok).toBe(false);
        expect((await gw2.callAction('work.send', { workKey: 'bg-2', text: 'revive after restart' })).ok).toBe(false);
      } finally {
        await gw2.supervisor.stop();
        gw2.history.close();
      }
    } finally {
      gw.agentFactory.releaseAll();
      await gw.supervisor.stop();
      gw.history.close();
    }
  }, 45_000);

  it('releases runtime on completion, supports immediate (0h) & delayed archiving + reopen, and leaves ordinary topics untouched', async () => {
    const dir = makeTempDir();
    const gw = createIsolatedGateway(dir, { 'runtime.archive_delay_hours': 0 });
    gw.supervisor.configure(gw.supervisorCfg);
    await gw.supervisor.whenIdle();

    try {
      await waitForRunning(gw.supervisor, 'super-agent');
      await gw.setSettings({ 'runtime.archive_delay_hours': 0 });

      // Create an ordinary topic via tasks.delegate to verify it is never affected by work session cleanup.
      const del = await gw.callAction('tasks.delegate', {
        task: 'Ordinary task must stay intact',
        requestId: 'req-ord-1',
      });
      expect(del.ok).toBe(true);
      const ordTopicId = (del.result as { topic: { topicId: string } }).topic.topicId;

      // Start & complete w-imm with archive_delay_hours = 0 -> immediate CloseTopic + plain collapsed.
      const s1 = await gw.callAction('work.start', { workKey: 'w-imm', title: 'Immediate archive', prompt: 'run' });
      expect(s1.ok).toBe(true);
      const tImm = (s1.result as { work: { topicId: string } }).work.topicId;
      await new Promise((r) => setTimeout(r, 20));
      expect(gw.agentFactory.runCount).toBeGreaterThanOrEqual(1);
      expect(gw.agentFactory.usageReported).toBe(false);

      const c1 = await gw.callAction('work.complete', {
        workKey: 'w-imm',
        summary: 'All checks passed',
        reportToPrimary: true,
      });
      expect(c1.ok).toBe(true);
      const c1Res = c1.result as { closed: boolean; archived: boolean; work: { visibility: string; status: string } };
      expect(c1Res.closed).toBe(true);
      expect(c1Res.archived).toBe(true);
      expect(c1Res.work.visibility).toBe('collapsed');
      expect(gw.closedTopics).toContain(tImm);

      // Verify plain collapsed (no finished struct) in ConversationStore so WebUI click auto-reopens.
      const managedImm = gw.convStore.managedOf(tImm);
      expect(managedImm?.visibility).toBe('collapsed');
      expect(managedImm?.finished).toBeUndefined();

      // Reopen archived work session -> visible again + accepts prompt.
      const ro = await gw.callAction('work.reopen', { workKey: 'w-imm', prompt: 'follow up check' });
      expect(ro.ok).toBe(true);
      expect(gw.convStore.managedOf(tImm)?.visibility).toBe('visible');

      // Switch to delayed archive (archive_delay_hours = 1) via settings.changed.
      await gw.setSettings({
        'runtime.archive_delay_hours': 1,
      });
      await new Promise((r) => setTimeout(r, 20));

      const c2 = await gw.callAction('work.complete', { workKey: 'w-imm', summary: 'Second pass done' });
      expect(c2.ok).toBe(true);
      const c2Res = c2.result as { closed: boolean; archived: boolean; work: { visibility: string; archiveAfter: number } };
      expect(c2Res.closed).toBe(true);
      expect(c2Res.archived).toBe(false);
      expect(c2Res.work.visibility).toBe('visible');
      expect(c2Res.work.archiveAfter).toBeGreaterThan(Date.now());

      // Sweep archive after delay elapses -> collapses w-imm without touching ordinary topic.
      const sweep = await gw.callAction('work.sweep_archive', { nowMs: Date.now() + 2 * 3600_000 });
      expect(sweep.ok).toBe(true);
      expect((sweep.result as { archived: string[] }).archived).toContain('w-imm');
      expect(gw.convStore.managedOf(tImm)?.visibility).toBe('collapsed');

      // Ordinary topic is still completely untouched (not closed, not managed).
      expect(gw.closedTopics).not.toContain(ordTopicId);
      expect(gw.convStore.managedOf(ordTopicId)).toBeUndefined();
    } finally {
      await gw.supervisor.stop();
      gw.history.close();
    }
  }, 45_000);

  it('reconciles interrupted in-flight deliveries on restart without blind resend, reads long history in batches, rotates no-usage sessions, and records idle/patrol RSS', async () => {
    const dir = makeTempDir();
    const gw = createIsolatedGateway(dir);
    gw.supervisor.configure(gw.supervisorCfg);
    await gw.supervisor.whenIdle();

    try {
      await waitForRunning(gw.supervisor, 'super-agent');

      // Measure idle RSS of super-agent child process.
      const snapIdle = gw.supervisor.list().find((s) => s.id === 'super-agent');
      const idleRssKb = snapIdle?.pid ? readRssKb(snapIdle.pid) : undefined;

      // Create an ordinary target topic and populate 10 messages for paginated history reading.
      const del = await gw.callAction('tasks.delegate', {
        task: 'Long history topic',
        requestId: 'req-hist-1',
      });
      expect(del.ok).toBe(true);
      const targetTopicId = (del.result as { topic: { topicId: string } }).topic.topicId;
      const targetConvKey = (del.result as { topic: { conversationKey: string } }).topic.conversationKey;

      for (let i = 1; i <= 10; i++) {
        gw.appendHistory(
          targetConvKey,
          i % 2 === 0 ? 'agent' : 'user',
          `History line #${i}: ${'x'.repeat(45)}`,
          Date.now() + i
        );
      }

      // 1. Paginated bounded history reading.
      // Verify initial pageLimit (3 < 10) reads oldest-first from message #1 without skipping old history!
      const batch1 = await gw.callAction('history.read_batch', {
        topicId: targetTopicId,
        maxChars: 5000,
        pageLimit: 3,
        maxPages: 1,
      });
      expect(batch1.ok).toBe(true);
      const b1 = batch1.result as { messages: Array<{ id: number; text: string }>; nextMessageId: number; hasMore: boolean; truncated: boolean };
      expect(b1.messages).toHaveLength(3);
      expect(b1.messages[0]!.text).toContain('History line #1:');
      expect(b1.messages[2]!.text).toContain('History line #3:');
      expect(b1.hasMore).toBe(true);

      const batch2 = await gw.callAction('history.read_batch', {
        topicId: targetTopicId,
        since: b1.nextMessageId,
        maxChars: 150,
        pageLimit: 3,
        maxPages: 2,
      });
      expect(batch2.ok).toBe(true);
      const b2 = batch2.result as { messages: Array<{ id: number; text: string }>; nextMessageId: number; hasMore: boolean; truncated: boolean };
      expect(b2.messages.length).toBeGreaterThan(0);
      expect(b2.messages.length).toBeLessThan(3);
      expect(b2.messages[0]!.text).toContain('History line #4:');
      expect(b2.hasMore).toBe(true);
      expect(b2.truncated).toBe(true);
      expect(b2.messages[0]!.id).toBeGreaterThan(b1.nextMessageId);

      const batch3 = await gw.callAction('history.read_batch', {
        topicId: targetTopicId,
        since: b2.nextMessageId,
        maxChars: 5000,
        pageLimit: 10,
      });
      expect(batch3.ok).toBe(true);
      const b3 = batch3.result as { messages: Array<{ id: number; text: string }>; hasMore: boolean };
      expect(b1.messages.length + b2.messages.length + b3.messages.length).toBe(10);
      expect(b3.messages[b3.messages.length - 1]!.text).toContain('History line #10:');
      expect(b3.hasMore).toBe(false);

      // 2. Simulate interrupted deliveries before & after send, then restart plugin to reconcile.
      // Put the "after-send" message into target topic history AND record an "unknown" op in gateway ledger.
      const afterSendText = 'Delivered payload marker [WORK-AFTER-99]';
      gw.appendHistory(targetConvKey, 'user', afterSendText, Date.now() + 100);
      const msgCountBeforeRestart = gw.history.read(targetConvKey, { limit: 100 }).messages.length;

      // Mark op-after-send as unknown in gateway ledger (simulating gateway crash after send, before ack).
      void gw.operationLedger.run(
        { pluginId: 'super-agent', operationId: 'op-after-send', method: 'topics.deliver', params: {} },
        () => new Promise<never>(() => {})
      );
      await new Promise((r) => setTimeout(r, 30));
      // Shutdown plugin cleanly, then reopen SQLite directly via sqlite3 CLI (or restart ledger) to simulate mid-flight crash state.
      await gw.supervisor.stop();

      // Re-open gateway operation ledger from disk -> running op-after-send transitions to `unknown`!
      const freshLedger = new PluginOperationLedger({ baseDir: dir });
      expect((await freshLedger.get('super-agent', 'op-after-send')).status).toBe('unknown');

      // Seed both inflight ops directly into super-agent's SQLite DB to simulate crash right before/after send.
      const dbPath = path.join(dir, 'plugin-data', 'super-agent', 'files', 'super-agent.db');
      expect(fs.existsSync(dbPath)).toBe(true);
      execFileSync('python3', [
        '-c',
        `import sqlite3, sys, time
db = sqlite3.connect(sys.argv[1])
now = int(time.time()*1000)
db.execute("INSERT OR REPLACE INTO inflight_ops (operation_id, kind, target_topic_id, work_key, work_id, payload_summary, status, detail, created_at, updated_at) VALUES (?, 'deliver', ?, '', 'WORK-BEFORE-1', 'Never sent payload', 'inflight', '', ?, ?)", ('op-before-send', sys.argv[2], now, now))
db.execute("INSERT OR REPLACE INTO inflight_ops (operation_id, kind, target_topic_id, work_key, work_id, payload_summary, status, detail, created_at, updated_at) VALUES (?, 'deliver', ?, '', 'WORK-AFTER-99', ?, 'inflight', '', ?, ?)", ('op-after-send', sys.argv[2], sys.argv[3], now, now))
db.commit()`,
        dbPath,
        targetTopicId,
        afterSendText,
      ]);

      // Rebuild supervisor with freshLedger (so op-after-send reports `unknown` on operations.get).
      const gw2 = createIsolatedGateway(dir);
      // Point gw2's operationLedger is already loaded from the same `dir`!
      expect((await gw2.operationLedger.get('super-agent', 'op-after-send')).status).toBe('unknown');
      expect((await gw2.operationLedger.get('super-agent', 'op-before-send')).status).toBe('not_found');

      gw2.supervisor.configure(gw2.supervisorCfg);
      await gw2.supervisor.whenIdle();
      try {
        await waitForRunning(gw2.supervisor, 'super-agent');

        // Startup reconcile runs asynchronously after Start; poll until both seeded rows leave inflight.
        const readInflightStatuses = (): Record<string, string> =>
          JSON.parse(
            execFileSync(
              'python3',
              [
                '-c',
                `import sqlite3, json, sys
db = sqlite3.connect(sys.argv[1])
rows = dict(db.execute("SELECT operation_id, status FROM inflight_ops").fetchall())
print(json.dumps(rows))`,
                dbPath,
              ],
              { encoding: 'utf8' }
            )
          ) as Record<string, string>;

        let recRows: Record<string, string> = {};
        await waitUntil(() => {
          recRows = readInflightStatuses();
          return (
            recRows['op-before-send'] !== undefined &&
            recRows['op-before-send'] !== 'inflight' &&
            recRows['op-after-send'] !== undefined &&
            recRows['op-after-send'] !== 'inflight'
          );
        }, 5_000);
        expect(recRows['op-before-send']).toBe('needs_retry');
        expect(recRows['op-after-send']).toBe('reconciled_delivered');

        // Target topic message count did NOT increase (no blind resend!).
        const msgCountAfterRestart = gw2.history.read(targetConvKey, { limit: 100 }).messages.length;
        expect(msgCountAfterRestart).toBe(msgCountBeforeRestart);

        // 3. Session rotation with no-usage-reporting agent restores ONLY unfinished items.
        gw2.agentFactory.setHoldMode(true);
        const wRun = await gw2.callAction('work.start', {
          workKey: 'rot-active',
          title: 'Active task before rotate',
          agent: 'no-usage-worker',
          prompt: 'keep going',
        });
        expect(wRun.ok).toBe(true);
        const wDone = await gw2.callAction('work.start', {
          workKey: 'rot-done',
          title: 'Finished task before rotate',
          agent: 'no-usage-worker',
          prompt: 'finish fast',
        });
        expect(wDone.ok).toBe(true);
        expect((await gw2.callAction('work.complete', { workKey: 'rot-done', summary: 'done' })).ok).toBe(true);

        const rot = await gw2.callAction('session.rotate', { reason: 'turn-boundary test (no-usage agent)' });
        expect(rot.ok).toBe(true);
        const rotRes = rot.result as { generation: number; recoveryBrief: string; unfinishedWorkCount: number };
        expect(rotRes.generation).toBeGreaterThanOrEqual(1);
        expect(rotRes.unfinishedWorkCount).toBe(1);
        expect(rotRes.recoveryBrief).toContain('rot-active');
        expect(rotRes.recoveryBrief).not.toContain('rot-done');

        // 4. Trigger patrol/reconcile and measure RSS.
        const patrolRes = await gw2.callAction('work.reconcile', {});
        expect(patrolRes.ok).toBe(true);
        const snapPatrol = gw2.supervisor.list().find((s) => s.id === 'super-agent');
        const patrolRssKb = snapPatrol?.pid ? readRssKb(snapPatrol.pid) : undefined;
        console.log(
          `[super-agent-s03] RSS measurement: idle=${idleRssKb ?? 'n/a'} KB, after-reconcile=${patrolRssKb ?? 'n/a'} KB`
        );
        if (patrolRssKb !== undefined) {
          expect(patrolRssKb).toBeLessThan(128 * 1024);
        }
      } finally {
        gw2.agentFactory.releaseAll();
        await gw2.supervisor.stop();
        gw2.history.close();
      }
    } finally {
      await gw.supervisor.stop().catch(() => {});
      gw.history.close();
    }
  }, 60_000);
});
