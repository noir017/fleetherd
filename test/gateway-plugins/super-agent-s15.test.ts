import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { findAgent, parseConfig, type Config } from '../../src/config/schema.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers, RunTurnInput } from '../../src/daemon/agent.js';
import { ConversationRegistry } from '../../src/daemon/conversation.js';
import { ConversationStore } from '../../src/daemon/conversation-store.js';
import { HumanPresenceTracker } from '../../src/daemon/human-presence.js';
import { PermissionHub } from '../../src/daemon/permission-hub.js';
import { PluginScopeGrantManager } from '../../src/daemon/plugins/scope-grants.js';
import type { SessionActionContext } from '../../src/daemon/plugins/session-actions.js';
import { GatewayPluginSupervisor } from '../../src/daemon/plugins/supervisor.js';
import { PluginTopicManager, createSuperAgentWorkSessionAuthorizer } from '../../src/daemon/plugins/topics.js';
import { HistoryStore } from '../../src/history/store.js';
import type { PlatformAdapter } from '../../src/platform/adapter.js';
import type { ConversationAddress } from '../../src/types.js';
import { ensureSuperAgentPlugin } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'dist', 'gateway-plugins');

beforeAll(() => {
  ensureSuperAgentPlugin();
}, 180_000);

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s15-'));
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

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 15_000, label?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`timed out waiting for condition${label ? `: ${label()}` : ''}`);
}

function makeFakeWebAdapter(): PlatformAdapter {
  let threadSeq = 0;
  let msgSeq = 0;
  const threadTitles = new Map<string, string>();
  const threadParents = new Map<string, string>();
  return {
    platform: 'web',
    platformType: 'webui',
    capabilities: {
      editMessage: true,
      deleteMessage: false,
      thread: true,
      renameThread: true,
      buttons: true,
      editButtons: true,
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
    async startTyping() {},
    async stopTyping() {},
    topics: {
      defaultAddress: () => ({ channel: 'main' }),
      parentOf: (address: ConversationAddress) => {
        const p = address.thread ? threadParents.get(address.thread) : undefined;
        return p ? { channel: 'main', thread: p } : undefined;
      },
      childrenOf: (address: ConversationAddress) => {
        if (!address.thread) return [];
        const out: ConversationAddress[] = [];
        for (const [child, parent] of threadParents.entries()) {
          if (parent === address.thread) out.push({ channel: 'main', thread: child });
        }
        return out;
      },
      hasThread: (address: ConversationAddress) => Boolean(address.thread && threadTitles.has(address.thread)),
      titleOf: (address: ConversationAddress) => (address.thread ? threadTitles.get(address.thread) : undefined),
      reparentThread: (address: ConversationAddress, parent: ConversationAddress) => {
        if (!address.thread || !parent.thread || address.thread === parent.thread) return false;
        if (!threadTitles.has(address.thread) || !threadTitles.has(parent.thread)) return false;
        threadParents.set(address.thread, parent.thread);
        return true;
      },
      forkThread: async () => {
        throw new Error('unused');
      },
    },
    async createThread(_origin: unknown, name: string, opts?: { under?: ConversationAddress }) {
      threadSeq++;
      const thread = `th-${threadSeq}`;
      threadTitles.set(thread, name);
      if (opts?.under?.thread) threadParents.set(thread, opts.under.thread);
      return { address: { channel: 'main', thread } };
    },
    async renameThread(address: ConversationAddress, name: string) {
      if (address.thread) threadTitles.set(address.thread, name);
    },
    async sendMessage() {
      msgSeq++;
      return { messageId: `m-${msgSeq}` };
    },
    async editMessage() {},
  } as unknown as PlatformAdapter;
}

function makeCountingAgentFactory() {
  const sessions = new Map<string, AgentSession>();
  const turns: Array<{ id: string; text: string }> = [];
  const factory: AgentFactory = {
    getOrCreate(id: string) {
      let s = sessions.get(id);
      if (!s) {
        s = {
          id,
          runTurn: async (input: RunTurnInput, cb?: AgentStreamHandlers) => {
            turns.push({ id, text: input.text });
            cb?.onText?.('work done');
          },
          abort: () => {},
          setFollowUpSink: () => {},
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
  return {
    factory,
    turnCount: () => turns.length,
  };
}

interface HarnessOptions {
  patrolEnabled: boolean;
  archiveDelayHours: number;
  patrolIntervalMinutes: number;
}

async function startHarness(opts: HarnessOptions) {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  let now = Date.UTC(2027, 0, 1, 9, 0, 0);

  const cfg: Config = parseConfig({
    agents: [
      { id: 'main-butler', harness: 'claude', cwd: projectDir },
      { id: 'worker-a', harness: 'codex', cwd: projectDir },
    ],
    routing: { default: 'worker-a' },
    delegation: { confirm: false },
    platforms: {
      web: { type: 'webui', host: '127.0.0.1', port: 18095, token: 'test-token-s15' },
    },
    inbound: { mergeWindowMs: 1, maxMergeWindowMs: 1 },
  });

  const adapter = makeFakeWebAdapter();
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const convStore = new ConversationStore(path.join(dir, 'conversations.json'));
  const history = new HistoryStore(path.join(dir, 'history.db'));
  const agentFactory = makeCountingAgentFactory();
  const fakeClock = {
    now: () => now,
    schedule: (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  };
  const registry = new ConversationRegistry(
    cfg,
    platforms,
    agentFactory.factory,
    fakeClock,
    undefined,
    convStore,
    undefined,
    undefined,
    history
  );
  const isPrivateAgent = (agentId: string): boolean => findAgent(cfg, agentId)?.private === true;
  const presence = new HumanPresenceTracker({ clock: { now: () => now } });
  const hub = new PermissionHub({
    clock: { now: () => now },
    presence,
    isPrivateAgent,
  });

  let closed = false;
  let turnSeq = 0;
  let modelCalls = 0;
  let topicManager!: PluginTopicManager;

  const supervisor = new GatewayPluginSupervisor({
    configDir: dir,
    bundledDir: BUNDLED_DIR,
    clock: {
      now: () => now,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    },
    agentsHealth: {
      listAgents: () => [
        { agentId: 'main-butler', harness: 'claude', host: '' },
        { agentId: 'worker-a', harness: 'codex', host: '' },
      ],
      getQuota: () => ({}),
      isHostOffline: () => false,
      isCoolingDown: () => false,
      getCooldownUntil: () => undefined,
    },
    getTopicBinding: (conversationId) => {
      const managed = convStore.managedOf(conversationId);
      return managed ? { pluginId: managed.pluginId, tools: managed.tools ?? [] } : undefined;
    },
    createScopeGrants: ({ workspace, eventBus, consumeViewApprovalToken, consumeSessionCallToken }) =>
      new PluginScopeGrantManager({
        workspace,
        eventBus,
        platforms,
        store: convStore,
        isUserAllowed: () => true,
        defaultPlatform: () => ({ platform: 'web', address: { channel: 'main' } }),
        consumeViewApprovalToken,
        consumeSessionCallToken,
        sessionGrants: {
          where: () => ({ platform: 'web', address: { channel: 'main' } }),
          startsAtOnce: () => true,
          confirmed: () => true,
        },
      }),
    createTopics: ({ eventBus, isPluginReady, scopeGrants, validateTools, consumeSessionCallToken }) => {
      const authorizer = createSuperAgentWorkSessionAuthorizer({
        isPluginReady,
        isPrivateAgent,
        fallback: scopeGrants.createWorkSessionAuthorizer(),
      });
      const tm = new PluginTopicManager({
        store: convStore,
        eventBus,
        isPluginReady,
        validateTools,
        isPrivateAgent,
        platforms,
        isUserAllowed: () => true,
        defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
        authorizer,
        conversationKeyForMessage: (msg) => registry.conversationKeyForMessage(msg),
        openManagedTopic: (o) => registry.openManagedTopic(o),
        sendManagedMessage: async (o) => {
          modelCalls++;
          tm.onTurnStarted(o.key);
          setTimeout(() => {
            if (closed) return;
            tm.onTurnEnded(o.key, { kind: 'done', text: 'work done' });
          }, 10);
          return 'started';
        },
        closeManagedSession: () => {},
        replaceManagedSession: async (o) => ({
          agentId: o.agentId ?? 'main-butler',
          generation: ++turnSeq,
          sessionId: `sess-${turnSeq}`,
        }),
        isBusy: () => false,
        hasActiveWork: () => false,
        createOrdinaryTopic: (o) => registry.createOrdinaryTopic(o),
        resolveTopicTarget: (ref) => registry.resolveTopicTarget(ref),
        readTopicHistory: (key, o) =>
          history.read(key, { ...(o.since !== undefined ? { since: o.since } : {}), limit: o.limit }),
        deliverToTopic: async () => 'started',
        humanPresence: presence,
        permissionHub: hub,
        askedByPerson: (key) => registry.askedByPerson(key),
        canObserveOrdinaryTopics: (pluginId) => pluginId === 'super-agent',
        consumeSessionCallToken,
        clock: fakeClock,
      });
      topicManager = tm;
      return tm;
    },
  });

  supervisor.configure({
    agents: cfg.agents,
    platforms: cfg.platforms,
    plugins: [{ id: 'super-agent', enabled: true }],
  });
  await waitForRunning(supervisor, 'super-agent');

  const view = supervisor.viewSettings('super-agent');
  if (!view) throw new Error('super-agent settings view unavailable');
  const setRes = await supervisor.updateSettings('super-agent', {
    revision: view.revision,
    set: {
      'roles.main.agent': 'main-butler',
      'roles.duty.agent': 'worker-a',
      'roles.work.agent': 'worker-a',
      'subscriptions.patrol_enabled': opts.patrolEnabled,
      'runtime.patrol_interval_minutes': opts.patrolIntervalMinutes,
      'runtime.archive_delay_hours': opts.archiveDelayHours,
      'proxy.enabled': false,
    },
  });
  if (!setRes.ok) throw new Error(`updateSettings failed: ${JSON.stringify(setRes)}`);

  await waitUntil(() => convStore.listManaged('super-agent').some((r) => r.record.managed?.role === 'primary'));
  const primaryRec = convStore.listManaged('super-agent').find((r) => r.record.managed?.role === 'primary')!;
  const primaryCtx: SessionActionContext = {
    conversation: primaryRec.conversationId as SessionActionContext['conversation'],
    platform: 'web',
    topic: primaryRec.conversationId as SessionActionContext['topic'],
    agent: 'main-butler',
    cwd: projectDir,
  };

  async function call<T = Record<string, unknown>>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await supervisor.callSessionAction({
      pluginId: 'super-agent',
      action,
      params,
      context: primaryCtx,
    });
    if (!res.ok) throw new Error(`${action} failed: ${res.error.message}`);
    return res.result as T;
  }

  return {
    supervisor,
    convStore,
    topicManager,
    history,
    modelCalls: () => modelCalls + agentFactory.turnCount(),
    primaryCtx,
    call,
    now: () => now,
    advanceMs: (ms: number) => {
      now += ms;
    },
    stop: async () => {
      closed = true;
      await supervisor.stop();
      history.close();
    },
  };
}

interface WorkRecordView {
  workKey: string;
  topicId: string;
  status: string;
  controlStatus: string;
  visibility: string;
  archiveAfter: number;
  archivedAt: number;
}

describe('Super Agent S15 — automatic archive sweep after archive delay', () => {
  it('auto-archives due work sessions via gateway trigger without restart or manual sweep, preserves not-yet-due/taken-over/ordinary topics, allows reopen, and makes zero model calls', async () => {
    const h = await startHarness({
      patrolEnabled: true,
      archiveDelayHours: 1,
      patrolIntervalMinutes: 30,
    });
    try {
      // Seed an ordinary topic to confirm it is never affected by archive sweeps.
      const ordinaryTopicId = 'web:main/th-ordinary';
      h.convStore.bind(ordinaryTopicId, 'worker-a');

      // Start w-due and w-taken at t0; both finish via scripted turn_ended.
      const sDue = await h.call<{ work: WorkRecordView }>('work.start', {
        workKey: 'w-due',
        title: 'Due work',
        prompt: 'finish due work',
      });
      const sTaken = await h.call<{ work: WorkRecordView }>('work.start', {
        workKey: 'w-taken',
        title: 'Taken-over work',
        prompt: 'finish taken-over work',
      });

      await waitUntil(async () => {
        const g1 = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-due' });
        const g2 = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-taken' });
        return g1.work.status === 'completed' && g1.work.archiveAfter > 0 && g2.work.status === 'completed' && g2.work.archiveAfter > 0;
      });

      await waitUntil(
        () => h.supervisor.triggers().listTriggers('super-agent').some((t) => t.key === 'super-agent:archive-sweep' && t.state === 'active'),
        10_000,
        () => `super-agent:archive-sweep trigger not active before advancing clock`
      );

      // Human takes over w-taken before it becomes due.
      h.topicManager.humanControlTopic(sTaken.work.topicId, 'takeover');
      await waitUntil(async () => {
        const g = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-taken' });
        return g.work.controlStatus === 'taken_over';
      });

      // Advance 45m (< 1h delay): w-due is still not due; start & complete w-later (due at t0 + 1h45m).
      h.advanceMs(45 * 60_000);
      h.supervisor.triggers().reconcile();
      await h.call<{ work: WorkRecordView }>('work.start', {
        workKey: 'w-later',
        title: 'Later work',
        prompt: 'finish later work',
      });
      await waitUntil(async () => {
        const g = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-later' });
        return g.work.status === 'completed' && g.work.archiveAfter > 0;
      });

      const dueBefore = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-due' });
      expect(dueBefore.work.status).toBe('completed');
      expect(dueBefore.work.visibility).toBe('visible');

      // Snapshot model call count right before auto-archive sweeps.
      const modelCallsBeforeSweep = h.modelCalls();

      // Advance 45m (t0 + 1h30m): past w-due (1h), still before w-later (1h45m).
      // No restart, no work.sweep_archive, no work.reconcile — gateway trigger alone must archive w-due.
      h.advanceMs(45 * 60_000);
      h.supervisor.triggers().reconcile();

      await waitUntil(
        async () => {
          const g = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-due' });
          return g.work.status === 'archived' && g.work.visibility === 'collapsed';
        },
        10_000,
        () => `w-due not auto-archived at t0+90m`
      );

      // Verify store & gateway visibility for w-due, w-later, w-taken, and ordinary topic.
      expect(h.convStore.recordOf(sDue.work.topicId)?.managed?.visibility).toBe('collapsed');

      const laterAfterFirst = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-later' });
      expect(laterAfterFirst.work.status).toBe('completed');
      expect(laterAfterFirst.work.visibility).toBe('visible');

      const takenAfterFirst = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-taken' });
      expect(takenAfterFirst.work.status).toBe('completed');
      expect(takenAfterFirst.work.controlStatus).toBe('taken_over');
      expect(takenAfterFirst.work.visibility).toBe('visible');

      expect(h.convStore.recordOf(ordinaryTopicId)?.managed).toBeUndefined();
      expect(h.modelCalls()).toBe(modelCallsBeforeSweep);

      // Advance another 45m (t0 + 2h15m): w-later is now due too.
      h.advanceMs(45 * 60_000);
      h.supervisor.triggers().reconcile();

      await waitUntil(
        async () => {
          const g = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-later' });
          return g.work.status === 'archived' && g.work.visibility === 'collapsed';
        },
        10_000,
        () => `w-later not auto-archived at t0+135m`
      );

      // Taken-over session still unarchived; zero model calls throughout.
      const takenAfterSecond = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-taken' });
      expect(takenAfterSecond.work.status).toBe('completed');
      expect(takenAfterSecond.work.visibility).toBe('visible');
      expect(h.modelCalls()).toBe(modelCallsBeforeSweep);

      // Archived session can still be reopened.
      const reopened = await h.call<{ reopened: boolean; work: WorkRecordView }>('work.reopen', {
        workKey: 'w-due',
      });
      expect(reopened.reopened).toBe(true);
      expect(reopened.work.visibility).toBe('visible');
      expect(reopened.work.status).toBe('completed');
      expect(h.convStore.recordOf(sDue.work.topicId)?.managed?.visibility).toBe('visible');
      expect(h.modelCalls()).toBe(modelCallsBeforeSweep);
    } finally {
      await h.stop();
    }
  }, 60_000);

  it('auto-archives due work sessions even when patrol is disabled, with zero model calls', async () => {
    const h = await startHarness({
      patrolEnabled: false,
      archiveDelayHours: 1,
      patrolIntervalMinutes: 30,
    });
    try {
      // Patrol trigger must not be active when patrol_enabled=false.
      const patrolTrigger = h.supervisor.triggers().listTriggers('super-agent').find((t) => t.key === 'super-agent:patrol');
      expect(patrolTrigger?.state).not.toBe('active');

      const started = await h.call<{ work: WorkRecordView }>('work.start', {
        workKey: 'w-patrol-off',
        title: 'Work with patrol off',
        prompt: 'run work while patrol disabled',
      });

      await waitUntil(async () => {
        const g = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-patrol-off' });
        return g.work.status === 'completed' && g.work.archiveAfter > 0;
      });

      await waitUntil(
        () => h.supervisor.triggers().listTriggers('super-agent').some((t) => t.key === 'super-agent:archive-sweep' && t.state === 'active'),
        10_000,
        () => `super-agent:archive-sweep trigger not active before advancing clock`
      );

      const modelCallsBeforeSweep = h.modelCalls();

      // Advance past the 1h archive delay + one patrol interval (90m) and reconcile triggers.
      h.advanceMs(90 * 60_000);
      h.supervisor.triggers().reconcile();

      await waitUntil(
        async () => {
          const g = await h.call<{ work: WorkRecordView }>('work.get', { workKey: 'w-patrol-off' });
          return g.work.status === 'archived' && g.work.visibility === 'collapsed';
        },
        10_000,
        () => `w-patrol-off not auto-archived when patrol is disabled`
      );

      expect(h.convStore.recordOf(started.work.topicId)?.managed?.visibility).toBe('collapsed');
      expect(h.modelCalls()).toBe(modelCallsBeforeSweep);

      // Once no pending archive sessions remain, the archive sweep trigger is cleaned up.
      await waitUntil(() =>
        !h.supervisor.triggers().listTriggers('super-agent').some((t) => t.key === 'super-agent:archive-sweep' && t.state === 'active')
      );
    } finally {
      await h.stop();
    }
  }, 60_000);
});
