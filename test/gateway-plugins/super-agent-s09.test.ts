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
import { PluginInstructionsStore } from '../../src/daemon/plugins/instructions.js';
import { PluginScopeGrantManager } from '../../src/daemon/plugins/scope-grants.js';
import type { SessionActionContext } from '../../src/daemon/plugins/session-actions.js';
import { GatewayPluginSupervisor } from '../../src/daemon/plugins/supervisor.js';
import { PluginTopicManager, createSuperAgentWorkSessionAuthorizer } from '../../src/daemon/plugins/topics.js';
import { HistoryStore } from '../../src/history/store.js';
import type { PlatformAdapter } from '../../src/platform/adapter.js';
import type { ConversationAddress, ConversationId, InboundMessage } from '../../src/types.js';
import { ensureSuperAgentPlugin } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'dist', 'gateway-plugins');

beforeAll(() => {
  ensureSuperAgentPlugin();
}, 180_000);

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s09-'));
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

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 8_000, label?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`timed out waiting for condition${label ? `: ${label()}` : ''}`);
}

interface SentMessage {
  readonly address: ConversationAddress;
  readonly text: string;
}

interface RecordedTurn {
  readonly conversationId: string;
  readonly prompt: string;
}

type TurnResponder = (
  conversationId: string,
  input: RunTurnInput,
  handlers: AgentStreamHandlers
) => Promise<void> | void;

let globalThreadSeq = 0;

function makeFakeWebAdapter(sent: SentMessage[]): {
  adapter: PlatformAdapter;
  emit: (msg: InboundMessage) => void;
} {
  let msgSeq = 0;
  let handler: ((msg: InboundMessage) => void) | undefined;
  const adapter = {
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
    onMessage(cb: (msg: InboundMessage) => void) {
      handler = cb;
    },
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
      create: async () => {
        globalThreadSeq++;
        return { channel: 'main', thread: `th-s09-${globalThreadSeq}` };
      },
      rename: async () => {},
      close: async () => {},
    },
    async createThread() {
      globalThreadSeq++;
      return { address: { channel: 'main', thread: `th-s09-${globalThreadSeq}` } };
    },
    async sendMessage(address: ConversationAddress, text: string) {
      msgSeq++;
      sent.push({ address, text });
      return { messageId: `m-${msgSeq}` };
    },
    async editMessage() {},
    async sendUrgentPush() {
      return true;
    },
  } as unknown as PlatformAdapter;
  return {
    adapter,
    emit: (msg) => {
      if (!handler) throw new Error('platform onMessage handler not wired');
      handler(msg);
    },
  };
}

interface S09Harness {
  readonly dir: string;
  readonly supervisor: GatewayPluginSupervisor;
  readonly registry: ConversationRegistry;
  readonly convStore: ConversationStore;
  readonly history: HistoryStore;
  readonly sent: SentMessage[];
  readonly turns: RecordedTurn[];
  readonly primaryTopicId: ConversationId;
  readonly primaryThread: string;
  readonly emit: (msg: InboundMessage) => void;
  readonly setResponder: (fn: TurnResponder) => void;
  readonly callAction: <T = Record<string, unknown>>(
    action: string,
    params?: Record<string, unknown>,
    ctx?: Partial<SessionActionContext>
  ) => Promise<T>;
  readonly uiAction: (params: { entry: string; conversation: string; topic?: string }) => Promise<Record<string, unknown>>;
  readonly close: () => Promise<void>;
}

async function createS09Harness(responderInit?: TurnResponder): Promise<S09Harness> {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });

  const cfg: Config = parseConfig({
    agents: [
      { id: 'main-butler', harness: 'claude', cwd: projectDir },
      { id: 'worker-a', harness: 'codex', cwd: projectDir },
    ],
    routing: { default: 'main-butler' },
    delegation: { confirm: false },
    platforms: {
      web: { type: 'webui', host: '127.0.0.1', port: 18099, token: 'test-token-s09' },
    },
    inbound: { mergeWindowMs: 1, maxMergeWindowMs: 1 },
  });

  const sent: SentMessage[] = [];
  const { adapter, emit } = makeFakeWebAdapter(sent);
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const convStore = new ConversationStore(path.join(dir, 'conversations.json'));
  const history = new HistoryStore(path.join(dir, 'history.db'));
  const presence = new HumanPresenceTracker({});
  const hub = new PermissionHub({});
  const instructionsStore = new PluginInstructionsStore({ baseDir: dir });

  const turns: RecordedTurn[] = [];
  let topicsRef: PluginTopicManager | undefined;
  let turnSeq = 0;
  let responder: TurnResponder =
    responderInit ??
    ((_cid, input, handlers) => {
      handlers.onText?.(`已完成：${input.prompt.slice(0, 60)}`);
    });

  const sessions = new Map<string, AgentSession>();
  const agentFactory = {
    getOrCreate(id: string): AgentSession {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async (input: RunTurnInput, handlers: AgentStreamHandlers) => {
            turns.push({ conversationId: id, prompt: input.prompt });
            await responder(id, input, handlers);
          },
          abort: () => {},
          setFollowUpSink: () => {},
          dispose: () => {
            sessions.delete(id);
          },
          reclaimState: () => 'resumable',
          ensureSession: async () => {},
          backgroundTasks: () => ({ tasks: [], settled: [] }),
          stopBackground: () => false,
        } as unknown as AgentSession;
        sessions.set(id, s);
      }
      return s;
    },
    peek(id: string) {
      return sessions.get(id);
    },
    get(id: string) {
      return sessions.get(id);
    },
    dispose(id: string) {
      sessions.delete(id);
    },
    disposeAll() {
      sessions.clear();
    },
  } as unknown as AgentFactory;

  const realClock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  };
  const registry = new ConversationRegistry(
    cfg,
    platforms,
    agentFactory,
    realClock,
    {
      onTurnStarted: (key) => topicsRef?.onTurnStarted(key),
      onTurnEnded: (key, end) => topicsRef?.onTurnEnded(key, end),
      refusesAutomatedTurn: (key) => topicsRef?.refusesAutomatedTurn(key),
      onConversationEnded: (key) => supervisor.notifyConversationEnded(key, 'ended'),
      interceptPluginInbound: (msg) => topicsRef?.interceptInbound(msg) ?? false,
    },
    convStore,
    undefined,
    undefined,
    history
  );

  const isPrivateAgent = (agentId: string): boolean => findAgent(cfg, agentId)?.private === true;

  const supervisor = new GatewayPluginSupervisor({
    configDir: dir,
    bundledDir: BUNDLED_DIR,
    gatewayVersion: '4.17.0',
    instructionsStore,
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
        openManagedTopic: (opts) => registry.openManagedTopic(opts),
        sendManagedMessage: (opts) => registry.sendManagedMessage(opts),
        closeManagedSession: (key) => registry.closeManagedSession(key),
        replaceManagedSession: async (opts) => {
          registry.closeManagedSession(opts.key);
          return {
            agentId: opts.agentId ?? 'main-butler',
            generation: ++turnSeq,
            sessionId: `sess-${turnSeq}`,
          };
        },
        isBusy: (key) => registry.isBusy(key),
        hasActiveWork: () => false,
        createOrdinaryTopic: (opts) => registry.createOrdinaryTopic(opts),
        resolveTopicTarget: (ref) => registry.resolveTopicTarget(ref),
        readTopicHistory: (key, opts) =>
          history.read(key, { ...(opts.since !== undefined ? { since: opts.since } : {}), limit: opts.limit }),
        deliverToTopic: (opts) => registry.deliverToTopic(opts),
        humanPresence: presence,
        permissionHub: hub,
        askedByPerson: (key) => registry.askedByPerson(key),
        canObserveOrdinaryTopics: (pluginId) => pluginId === 'super-agent',
        consumeSessionCallToken,
      });
      topicsRef = tm;
      return tm;
    },
  });

  adapter.onMessage((msg) => {
    registry.route(msg);
  });

  supervisor.configure({
    agents: cfg.agents,
    platforms: cfg.platforms,
    plugins: [{ id: 'super-agent', enabled: true }],
  });
  await waitForRunning(supervisor, 'super-agent');

  await waitUntil(() => convStore.listManaged('super-agent').some((r) => r.record.managed?.role === 'primary'));
  const primaryEntry = convStore.listManaged('super-agent').find((r) => r.record.managed?.role === 'primary')!;
  const primaryTopicId = primaryEntry.conversationId as ConversationId;
  const primaryThread = primaryEntry.record.lane!.thread!;

  const callAction = async <T = Record<string, unknown>>(
    action: string,
    params: Record<string, unknown> = {},
    ctx?: Partial<SessionActionContext>
  ): Promise<T> => {
    const res = await supervisor.callSessionAction({
      pluginId: 'super-agent',
      action,
      params,
      context: {
        conversation: ctx?.conversation ?? primaryTopicId,
        topic: ctx?.topic ?? primaryTopicId,
        agent: ctx?.agent ?? 'main-butler',
        platform: ctx?.platform ?? 'web',
        cwd: projectDir,
        ...(ctx?.callToken ? { callToken: ctx.callToken } : {}),
      },
    });
    if (!res.ok) {
      throw new Error(`action ${action} failed: ${res.error ?? 'unknown'}`);
    }
    return res.result as T;
  };

  const uiAction = async (params: {
    entry: string;
    conversation: string;
    topic?: string;
  }): Promise<Record<string, unknown>> => {
    const res = await supervisor.entries().invokeAction({
      plugin: 'super-agent',
      ...params,
    });
    return res as unknown as Record<string, unknown>;
  };

  return {
    dir,
    supervisor,
    registry,
    convStore,
    history,
    sent,
    turns,
    primaryTopicId,
    primaryThread,
    emit,
    setResponder: (fn) => {
      responder = fn;
    },
    callAction,
    uiAction,
    close: async () => {
      await waitUntil(() => !registry.isBusy(primaryTopicId), 3_000).catch(() => {});
      await supervisor.stop();
      history.close();
    },
  };
}

describe('Super Agent S09: real gateway event stream for delegated task completion & watch matching', () => {
  it('reports once with original topic link to primary topic and ends watch when delegated ordinary task completes', async () => {
    const h = await createS09Harness((cid, _input, handlers) => {
      if (cid !== h.primaryTopicId) {
        handlers.onText?.('已完成：排查并修复了缓存超时问题，所有单元测试通过。');
      } else {
        handlers.onText?.('收到汇报。');
      }
    });

    try {
      const delegated = await h.callAction<{
        topicId: string;
        link: string;
        topic: { topicId: string; conversationKey: string; link: string };
        watch: { topicId: string; conversationKey: string; status: string };
      }>('tasks.delegate', {
        title: '缓存超时排查',
        agent: 'worker-a',
        task: '排查并修复缓存超时问题',
        requestId: 'req-s09-complete-1',
      });

      const ordConvKey = delegated.topic.conversationKey;
      const ordLink = delegated.link;
      expect(delegated.topicId).toMatch(/^web:main\//);
      expect(ordConvKey).toMatch(/^web#main#/);
      expect(ordLink).toBeTruthy();

      // Wait for real gateway event stream to deliver completion report to primary topic and end the watch.
      await waitUntil(
        () => h.sent.some((m) => m.address.thread === h.primaryThread && m.text.includes(ordLink)),
        8_000,
        () => `primary messages: ${JSON.stringify(h.sent.filter((m) => m.address.thread === h.primaryThread))}`
      );

      await waitUntil(async () => {
        const got = await h.callAction<{ found: boolean; watch?: { status: string; reportedAt: number } }>('watch.get', {
          topicId: ordConvKey,
        });
        return got.found && got.watch?.status === 'completed';
      });

      const reports = h.sent.filter(
        (m) => m.address.thread === h.primaryThread && m.text.includes('Task completed:') && m.text.includes(ordLink)
      );
      expect(reports).toHaveLength(1);
      expect(reports[0]!.text).toContain('缓存超时排查');
      expect(reports[0]!.text).toContain(ordLink);

      // Watch lookup works with BOTH formats (web:main/<id> and web#main#<id>) and only 1 watch row exists.
      const byCanonical = await h.callAction<{ found: boolean; watch: { status: string } }>('watch.get', {
        topicId: delegated.topicId,
      });
      const byConvKey = await h.callAction<{ found: boolean; watch: { status: string } }>('watch.get', {
        topicId: ordConvKey,
      });
      expect(byCanonical.found).toBe(true);
      expect(byConvKey.found).toBe(true);
      expect(byCanonical.watch.status).toBe('completed');
      expect(byConvKey.watch.status).toBe('completed');

      const allWatches = await h.callAction<{ watches: Array<{ topicId: string }> }>('watch.list', {});
      expect(allWatches.watches).toHaveLength(1);
    } finally {
      await h.close();
    }
  }, 60_000);

  it('does not report on intermediate progress reply, reports once on final reply, and queues failed turns into duty_queue', async () => {
    let workerTurnCount = 0;
    const h = await createS09Harness((cid, input, handlers) => {
      if (cid === h.primaryTopicId) {
        handlers.onText?.('主话题已记录。');
        return;
      }
      if (input.prompt.includes('触发失败')) {
        throw new Error('synthetic worker failure in s09');
      }
      workerTurnCount++;
      if (workerTurnCount === 1) {
        handlers.onText?.('正在排查日志，稍等我确认根因。');
      } else {
        handlers.onText?.('已完成：根因定位完毕并已修复。');
      }
    });

    try {
      // 1. Intermediate reply must NOT trigger completion report or end watch.
      const delegated = await h.callAction<{
        topicId: string;
        link: string;
        topic: { conversationKey: string; thread?: string };
      }>('tasks.delegate', {
        title: '中间态与终态测试',
        agent: 'worker-a',
        task: '排查日志问题',
        requestId: 'req-s09-intermediate-1',
      });
      const ordConvKey = delegated.topic.conversationKey;
      const ordThread = ordConvKey.split('#')[2]!;

      await waitUntil(() => workerTurnCount === 1 && !h.registry.isBusy(ordConvKey as ConversationId));
      // Give event bus time to process turn.ended
      await new Promise((r) => setTimeout(r, 400));

      const reportsAfterIntermediate = h.sent.filter(
        (m) => m.address.thread === h.primaryThread && m.text.includes(delegated.link)
      );
      expect(reportsAfterIntermediate).toHaveLength(0);
      const watchMid = await h.callAction<{ found: boolean; watch: { status: string } }>('watch.get', {
        topicId: ordConvKey,
      });
      expect(watchMid.found).toBe(true);
      expect(watchMid.watch.status).toBe('active');

      // 2. Final reply triggers exactly one report and ends watch.
      h.emit({
        messageId: 'u-follow-2',
        timestamp: Date.now(),
        content: '请继续给出最终结论',
        mentionedSelf: true,
        conversation: { platform: 'web', channel: 'main', thread: ordThread, kind: 'thread', user: 'owner' },
      });

      await waitUntil(
        () => h.sent.some((m) => m.address.thread === h.primaryThread && m.text.includes(delegated.link)),
        8_000
      );
      await waitUntil(async () => {
        const w = await h.callAction<{ found: boolean; watch?: { status: string } }>('watch.get', {
          topicId: ordConvKey,
        });
        return w.found && w.watch?.status === 'completed';
      });
      const reportsAfterFinal = h.sent.filter(
        (m) => m.address.thread === h.primaryThread && m.text.includes('Task completed:') && m.text.includes(delegated.link)
      );
      expect(reportsAfterFinal).toHaveLength(1);

      // 3. Failed turn enters duty_queue (turn_failed) and does NOT report completion.
      const failedDel = await h.callAction<{
        topicId: string;
        link: string;
        topic: { conversationKey: string };
      }>('tasks.delegate', {
        title: '失败进值班队列测试',
        agent: 'worker-a',
        task: '触发失败场景',
        requestId: 'req-s09-fail-1',
      });

      await waitUntil(() => {
        const dutyEntry = h.convStore.listManaged('super-agent').find((r) => r.record.managed?.key === 'duty');
        if (!dutyEntry) return false;
        return h.turns.some(
          (t) =>
            t.conversationId === dutyEntry.conversationId &&
            t.prompt.includes('turn_failed') &&
            t.prompt.includes(failedDel.topic.conversationKey)
        );
      });
      const dutyStatus = await h.callAction<{ queue: { pending: number; processing: number; done: number } }>('duty.status', {});
      expect(dutyStatus.queue.pending + dutyStatus.queue.processing + dutyStatus.queue.done).toBeGreaterThanOrEqual(1);
      const failReports = h.sent.filter(
        (m) => m.address.thread === h.primaryThread && m.text.includes('Task completed:') && m.text.includes(failedDel.link)
      );
      expect(failReports).toHaveLength(0);
    } finally {
      await h.close();
    }
  }, 60_000);

  it('unifies watch.add and WebUI watch.toggle across topic ID formats without duplicates', async () => {
    const h = await createS09Harness((cid, _input, handlers) => {
      if (cid !== h.primaryTopicId) {
        handlers.onText?.('已完成：菜单和命令跟进均能命中。');
      } else {
        handlers.onText?.('主话题收到。');
      }
    });

    try {
      // Create an ordinary topic directly (not via tasks.delegate).
      const ord1 = await h.registry.createOrdinaryTopic({
        platform: 'web',
        channel: 'main',
        agentId: 'worker-a',
        title: '手动添加跟进',
      });
      // Add via watch.add with conversationKey (web#main#<id>), then again with canonical topicId (web:main/<id>).
      await h.callAction('watch.add', { topicId: ord1.key, level: 'focus' });
      await h.callAction('watch.add', { topicId: ord1.topicId, level: 'focus' });
      const list1 = await h.callAction<{ watches: Array<{ topicId: string }> }>('watch.list', {});
      expect(list1.watches).toHaveLength(1);

      // Toggle off via WebUI menu using web:main/<id> + web#main#<id>.
      const toggleOff = await h.uiAction({
        entry: 'watch-toggle',
        topic: ord1.topicId,
        conversation: ord1.key,
      });
      expect(String(toggleOff.message)).toContain('Removed');
      const afterOff = await h.callAction<{ found: boolean; watch: { status: string } }>('watch.get', {
        topicId: ord1.key,
      });
      expect(afterOff.watch.status).toBe('removed');

      // Toggle back ON via WebUI menu, then send a message to trigger real turn.ended -> report to primary.
      const toggleOn = await h.uiAction({
        entry: 'watch-toggle',
        topic: ord1.topicId,
        conversation: ord1.key,
      });
      expect(String(toggleOn.message)).toContain('Added');

      const ord1Thread = ord1.key.split('#')[2]!;
      h.emit({
        messageId: 'u-ord1-1',
        timestamp: Date.now(),
        content: '请完成任务',
        mentionedSelf: true,
        conversation: { platform: 'web', channel: 'main', thread: ord1Thread, kind: 'thread', user: 'owner' },
      });

      await waitUntil(
        () => h.sent.some((m) => m.address.thread === h.primaryThread && m.text.includes(ord1.link)),
        8_000
      );
      await waitUntil(async () => {
        const w = await h.callAction<{ found: boolean; watch?: { status: string } }>('watch.get', {
          topicId: ord1.topicId,
        });
        return w.found && w.watch?.status === 'completed';
      });
      const listFinal = await h.callAction<{ watches: Array<{ topicId: string }> }>('watch.list', {});
      expect(listFinal.watches).toHaveLength(1);
    } finally {
      await h.close();
    }
  }, 60_000);
});
