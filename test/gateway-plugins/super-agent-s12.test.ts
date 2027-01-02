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
import { handlePluginManage, type PluginManageDeps } from '../../src/daemon/plugins/chat-manage.js';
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

const EXPECTED_DEFAULT_INSTRUCTIONS = [
  '你是 Super Agent，负责派活、盯异常、跟进和汇报，自己不干活。',
  '',
  '用户交办时：能直接答的就答；要动手的用 `tasks.delegate` 派到普通话题。没指定 agent 和目录就用默认的，不反问，也不用等「开工」。派完说一句交给了谁，附话题链接；做完汇报结果。',
  '',
  '值班或排查异常时：先看原话题和相关记录，查清原因，再决定：',
  '- 不用管的，记一笔就行。',
  '- 原来的 agent 能接着做的，在原话题里告诉它原因和下一步。',
  '- 需要另外有人处理的，派出去，把查到的原因写进任务里。',
  '- 要用户拿主意的，通知用户，说清原因和选项。',
  '',
  '发现普通话题反复重跑或连续空回复时：先核实原因，再合并发一条重要通知给用户（写明话题、次数、原因和建议），默认只汇报不自动停；仅在用户明确要求或点击停止按钮时调用 `topics.stop` 停止当前回合。',
  '',
  '排查只看不改：可以读记录、日志和代码，不改文件、不重启、不部署。',
  '',
  '回复先说结论，说短，不贴源码细节。',
  '',
  '查看可用操作：运行 `fleetherd plugin-actions super-agent`；调用操作：运行 `fleetherd plugin-call super-agent <action> [json]`（无命令行、走外部 MCP 的会话改用 `plugins` 工具，传 `op: "actions"` / `op: "call"` 与 `plugin: "super-agent"`）。',
].join('\n');

beforeAll(() => {
  ensureSuperAgentPlugin();
}, 180_000);

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s12-'));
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

interface RecordedTurn {
  readonly conversationId: string;
  readonly prompt: string;
}

interface SentMessage {
  readonly address: ConversationAddress;
  readonly text: string;
}

let globalThreadSeq = 0;

function makeFakeWebAdapter(
  sent: SentMessage[],
  threadTitles: Map<string, string>,
  renames: Array<{ thread: string; name: string }>
): {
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
      renameThread: true,
      buttons: true,
      editButtons: true,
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
      create: async (_parent: unknown, name: string) => {
        globalThreadSeq++;
        const thread = `th-${globalThreadSeq}`;
        threadTitles.set(thread, name);
        return { channel: 'main', thread };
      },
      rename: async () => {},
      close: async () => {},
    },
    async createThread(_origin: unknown, name: string) {
      globalThreadSeq++;
      const thread = `th-${globalThreadSeq}`;
      threadTitles.set(thread, name);
      return { address: { channel: 'main', thread } };
    },
    async renameThread(address: ConversationAddress, name: string) {
      if (!address.thread) throw new Error('missing thread');
      threadTitles.set(address.thread, name);
      renames.push({ thread: address.thread, name });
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

interface S12Harness {
  readonly dir: string;
  readonly supervisor: GatewayPluginSupervisor;
  readonly registry: ConversationRegistry;
  readonly convStore: ConversationStore;
  readonly history: HistoryStore;
  readonly topics: PluginTopicManager;
  readonly turns: RecordedTurn[];
  readonly sent: SentMessage[];
  readonly threadTitles: Map<string, string>;
  readonly renames: Array<{ thread: string; name: string }>;
  readonly workdirMenus: Array<{ conversationId: ConversationId; agentId: string }>;
  readonly emit: (msg: InboundMessage) => void;
  readonly primaryTopicId: ConversationId;
  readonly primaryThread: string;
  readonly setTurnHandler: (fn: (id: string, input: RunTurnInput, handlers: AgentStreamHandlers) => Promise<void>) => void;
  readonly manage: (action: Parameters<typeof handlePluginManage>[0]) => Promise<Record<string, unknown>>;
  readonly callAction: (action: string, params?: Record<string, unknown>, ctx?: Partial<SessionActionContext>) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

async function createS12Harness(opts?: {
  preseedPrimary?: { agent: string; title: string; thread?: string };
}): Promise<S12Harness> {
  const dir = makeTempDir();
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(path.join(projectDir, 'sub-a'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'sub-b'), { recursive: true });

  const cfg: Config = parseConfig({
    agents: [
      { id: 'agent-a', harness: 'claude', cwd: projectDir },
      { id: 'agent-b', harness: 'codex', cwd: projectDir },
    ],
    routing: { default: 'agent-a' },
    delegation: { confirm: false },
    platforms: {
      web: { type: 'webui', host: '127.0.0.1', port: 18099, token: 'test-token-s12' },
    },
    inbound: { mergeWindowMs: 1, maxMergeWindowMs: 1 },
  });

  const sent: SentMessage[] = [];
  const threadTitles = new Map<string, string>();
  const renames: Array<{ thread: string; name: string }> = [];
  const workdirMenus: Array<{ conversationId: ConversationId; agentId: string }> = [];
  const { adapter, emit } = makeFakeWebAdapter(sent, threadTitles, renames);
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const convStore = new ConversationStore(path.join(dir, 'conversations.json'));
  const history = new HistoryStore(path.join(dir, 'history.db'));
  const presence = new HumanPresenceTracker({});
  const hub = new PermissionHub({});
  const instructionsStore = new PluginInstructionsStore({ baseDir: dir });

  if (opts?.preseedPrimary) {
    const thread = opts.preseedPrimary.thread ?? 'th-legacy-primary';
    const key = `web#main#${thread}` as ConversationId;
    threadTitles.set(thread, opts.preseedPrimary.title);
    convStore.setManaged(
      key,
      opts.preseedPrimary.agent,
      {
        pluginId: 'super-agent',
        key: 'main',
        role: 'primary',
        pinned: true,
        createdAt: Date.now() - 60_000,
      },
      { platform: 'web', channel: 'main', thread }
    );
    convStore.setConversationTitle(key, opts.preseedPrimary.agent, opts.preseedPrimary.title, true);
  }

  const turns: RecordedTurn[] = [];
  let customTurnHandler: ((id: string, input: RunTurnInput, handlers: AgentStreamHandlers) => Promise<void>) | undefined;
  let topicsRef: PluginTopicManager | undefined;
  const sessions = new Map<string, AgentSession>();

  const agentFactory = {
    getOrCreate(id: string): AgentSession {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async (input: RunTurnInput, handlers: AgentStreamHandlers) => {
            turns.push({ conversationId: id, prompt: input.prompt });
            if (customTurnHandler) {
              await customTurnHandler(id, input, handlers);
              return;
            }
            handlers.onText?.(`done:${input.prompt.slice(-30)}`);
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
    peek: (id: string) => sessions.get(id),
    get: (id: string) => sessions.get(id),
    dispose: (id: string) => {
      sessions.delete(id);
    },
    disposeAll: () => {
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
      onWorkdirMenuRequest: (conversationId, agentId) => {
        workdirMenus.push({ conversationId, agentId });
      },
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
    gatewayVersion: '4.19.1',
    instructionsStore,
    agentsHealth: {
      listAgents: () => [
        { agentId: 'agent-a', harness: 'claude', host: '' },
        { agentId: 'agent-b', harness: 'codex', host: '' },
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
      topicsRef = new PluginTopicManager({
        store: convStore,
        eventBus,
        isPluginReady,
        validateTools,
        consumeSessionCallToken,
        humanPresence: presence,
        permissionHub: hub,
        askedByPerson: (key) => registry.askedByPerson(key),
        platforms,
        clock: realClock,
        isPrivateAgent,
        authorizer,
        defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
        conversationKeyForMessage: (msg) => registry.conversationKeyForMessage(msg),
        openManagedTopic: (o) => registry.openManagedTopic(o),
        sendManagedMessage: (o) => registry.sendManagedMessage(o),
        closeManagedSession: (key) => registry.closeManagedSession(key),
        stopManagedTopic: (key, o) => registry.stopManagedTopic(key, o),
        hasActiveWork: (key) => registry.hasManagedActiveWork(key),
        replaceManagedSession: (o) => registry.replaceManagedSession(o),
        controlStateFile: path.join(dir, 'plugin-topics-control.json'),
        isBusy: (key) => registry.isBusy(key),
        readTurnFromHistory: (key, seq) => history.turnReply(key, seq ?? 'last'),
        createOrdinaryTopic: (o) => registry.createOrdinaryTopic(o),
        resolveTopicTarget: (ref) => registry.resolveTopicTarget(ref),
        readTopicHistory: (key, o) => history.read(key, o),
        deliverToTopic: (o) => registry.deliverToTopic(o),
        setTopicHistoryTitle: (key, title) => history.setTitle(key, title),
      });
      return topicsRef;
    },
  });

  adapter.onMessage((msg) => registry.route(msg));

  supervisor.configure({
    agents: cfg.agents,
    platforms: cfg.platforms,
    plugins: [{ id: 'super-agent', enabled: true }],
  });
  await waitForRunning(supervisor, 'super-agent');

  await waitUntil(() => convStore.findManaged('super-agent', 'main') !== undefined, 15_000, () => 'primary topic created');
  const primary = convStore.findManaged('super-agent', 'main')!;
  const primaryTopicId = primary.conversationId;
  const primaryThread = primary.record.lane!.thread!;

  const baseManageDeps: PluginManageDeps = {
    supervisor,
    bundledDir: BUNDLED_DIR,
    reloadAll: async () => ({ ok: true, summary: 'reloaded' }),
    callerRole: 'ordinary',
    callerActor: 'chat:user-1',
    callerConversationId: 'web:main/user-chat',
    callerTurn: 1,
  };

  const manage = async (action: Parameters<typeof handlePluginManage>[0]): Promise<Record<string, unknown>> =>
    (await handlePluginManage(action, baseManageDeps)) as Record<string, unknown>;

  const callAction = async (
    action: string,
    params: Record<string, unknown> = {},
    ctx: Partial<SessionActionContext> = {}
  ): Promise<unknown> => {
    const res = await supervisor.callSessionAction({
      pluginId: 'super-agent',
      action,
      params,
      context: {
        agent: 'agent-a',
        conversation: primaryTopicId,
        platform: 'web',
        topic: primaryTopicId,
        cwd: projectDir,
        ...ctx,
      },
    });
    if (!res.ok) throw new Error(`action ${action} failed: ${res.error}`);
    return res.result;
  };

  return {
    dir,
    supervisor,
    registry,
    convStore,
    history,
    topics: topicsRef!,
    turns,
    sent,
    threadTitles,
    renames,
    workdirMenus,
    emit,
    primaryTopicId,
    primaryThread,
    setTurnHandler: (fn) => {
      customTurnHandler = fn;
    },
    manage,
    callAction,
    close: async () => {
      await supervisor.stop();
      history.close();
    },
  };
}

describe('Super Agent S12 fixes', () => {
  it('names primary topic without [agent] prefix, updates live on agent/title change, preserves manual title and other plugins', async () => {
    const h = await createS12Harness();
    try {
      // Initial creation with default agent: plain "Super Agent" without [agent-a] prefix.
      expect(h.convStore.conversationTitle(h.primaryTopicId)).toBe('Super Agent');
      expect(h.threadTitles.get(h.primaryThread)).toBe('Super Agent');

      // Change roles.main.agent and primary.title -> title updates immediately without prefix.
      const setRes = await h.manage({
        kind: 'plugin-manage',
        op: 'set',
        plugin: 'super-agent',
        values: {
          'roles.main.agent': 'agent-b',
          'primary.title': 'Ops Hub',
        },
      });
      expect(setRes.ok).toBe(true);

      await waitUntil(() => h.convStore.conversationTitle(h.primaryTopicId) === 'Ops Hub', 10_000, () =>
        `expected title Ops Hub, got ${h.convStore.conversationTitle(h.primaryTopicId)}`
      );
      expect(h.convStore.boundAgent(h.primaryTopicId)).toBe('agent-b');
      expect(h.threadTitles.get(h.primaryThread)).toBe('Ops Hub');
      expect(h.renames.at(-1)).toEqual({ thread: h.primaryThread, name: 'Ops Hub' });

      // User manually renames primary topic via /title -> subsequent primary.title change must NOT overwrite it.
      h.emit({
        conversation: { platform: 'web', channel: 'main', thread: h.primaryThread, kind: 'thread', user: 'user-1' },
        messageId: 'm-rename',
        content: '/title My Custom Name',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(() => (h.convStore.conversationTitle(h.primaryTopicId) ?? '').includes('My Custom Name'));
      const manualTitle = h.convStore.conversationTitle(h.primaryTopicId)!;

      const setRes2 = await h.manage({
        kind: 'plugin-manage',
        op: 'set',
        plugin: 'super-agent',
        values: {
          'primary.title': 'Should Not Overwrite',
        },
      });
      expect(setRes2.ok).toBe(true);
      await waitUntil(async () => {
        const status = (await h.callAction('status')) as { revision: number };
        return status.revision >= 2;
      });
      expect(h.convStore.conversationTitle(h.primaryTopicId)).toBe(manualTitle);
      expect(h.threadTitles.get(h.primaryThread)).toBe(manualTitle);

      // Other plugins' primary topics keep the [agent] prefix unchanged.
      const other = (await h.topics.ensureTopic('other-plugin', {
        key: 'main',
        agentId: 'agent-a',
        title: 'Other Primary',
        pinned: true,
      })) as { topic: { topicId: string; title?: string } };
      expect(h.convStore.conversationTitle(other.topic.topicId)).toBe('[agent-a] Other Primary');
    } finally {
      await h.close();
    }
  }, 45_000);

  it('upgrades legacy "[a] 管家" primary topic title to "Super Agent" on startup', async () => {
    const h = await createS12Harness({
      preseedPrimary: { agent: 'agent-a', title: '[agent-a] 管家', thread: 'th-legacy' },
    });
    try {
      await waitUntil(() => h.convStore.conversationTitle(h.primaryTopicId) === 'Super Agent', 10_000, () =>
        `expected upgraded title Super Agent, got ${h.convStore.conversationTitle(h.primaryTopicId)}`
      );
      expect(h.threadTitles.get('th-legacy')).toBe('Super Agent');
    } finally {
      await h.close();
    }
  }, 45_000);

  it('allows duty session to call tasks.delegate on failure event and reports completion back to primary topic', async () => {
    const h = await createS12Harness();
    try {
      // Seed an ordinary topic that fails, triggering duty.
      let delegatedTopicId = '';
      let dutyTopicId = '';
      h.setTurnHandler(async (id, input, handlers) => {
        if (input.prompt.includes('[Super Agent Duty Batch')) {
          dutyTopicId = id;
          const res = (await h.callAction(
            'tasks.delegate',
            {
              title: 'Fix failed job',
              task: 'Investigate failure cause and fix it',
              agent: 'agent-b',
            },
            { conversation: id, topic: id, agent: 'agent-a' }
          )) as { topic: { topicId: string; conversationKey: string } };
          delegatedTopicId = res.topic.conversationKey || res.topic.topicId;
          handlers.onText?.('Delegated fix to ordinary topic.');
          return;
        }
        if (delegatedTopicId && id === delegatedTopicId) {
          handlers.onText?.('All fixed and verified cleanly.');
          return;
        }
        handlers.onText?.('ok');
      });

      // Enqueue a failure event via source.ingest; wake duty if ingest didn't already wake it.
      const ingestRes = (await h.callAction('source.ingest', {
        source: 'ci',
        eventId: 'build-fail-1',
        targetRef: 'web:main/t-orig',
        kind: 'execution_failed',
        summary: 'Build failed on topic web:main/t-orig',
        readCmd: 'fleetherd sessions read web:main/t-orig',
        actionEntry: 'fleetherd plugin-call super-agent tasks.delegate',
      })) as { woke?: boolean };
      if (!ingestRes.woke) {
        await h.callAction('duty.drain', { nowMs: Date.now() });
      }

      await waitUntil(() => delegatedTopicId !== '', 15_000, () => 'duty delegated task');
      expect(dutyTopicId).not.toBe('');
      expect(delegatedTopicId).not.toBe(dutyTopicId);
      expect(delegatedTopicId).not.toBe(h.primaryTopicId);

      // Wait for delegated ordinary topic to finish and report completion back to primary topic.
      await waitUntil(
        () =>
          h.turns.some(
            (t) =>
              t.conversationId === h.primaryTopicId &&
              t.prompt.includes('All fixed and verified cleanly.')
          ),
        15_000,
        () => `expected completion report in primary topic; primary turns=${JSON.stringify(h.turns.filter((t) => t.conversationId === h.primaryTopicId))}`
      );
      // Duty topic must NOT receive the completion report.
      const dutyReportTurns = h.turns.filter(
        (t) => t.conversationId === dutyTopicId && t.prompt.includes('All fixed and verified cleanly.')
      );
      expect(dutyReportTurns).toHaveLength(0);
    } finally {
      await h.close();
    }
  }, 45_000);

  it('matches default behavioral instructions verbatim with manifest and suppresses workdir menu on /clear and /new in all managed topics only', async () => {
    const h = await createS12Harness();
    try {
      const initialGet = (await h.manage({
        kind: 'plugin-manage',
        op: 'instructions',
        plugin: 'super-agent',
        subop: 'get',
      })) as { ok: boolean; active: { activeVersion: number; content: string } };
      expect(initialGet.ok).toBe(true);
      expect(initialGet.active.activeVersion).toBe(0);
      expect(initialGet.active.content).toBe(EXPECTED_DEFAULT_INSTRUCTIONS);

      const manifestRaw = fs.readFileSync(
        path.join(REPO_ROOT, 'plugins', 'super-agent', 'fleetherd-gateway-plugin.json'),
        'utf8'
      );
      const manifest = JSON.parse(manifestRaw) as {
        contributes: {
          defaultInstructions: string;
          settings: Array<{ key: string; default: unknown }>;
        };
      };
      expect(manifest.contributes.defaultInstructions).toBe(EXPECTED_DEFAULT_INSTRUCTIONS);
      const titleSetting = manifest.contributes.settings.find((s) => s.key === 'primary.title');
      expect(titleSetting?.default).toBe('Super Agent');

      // /clear and /new in plugin primary topic: acked, NO workdir menu offered.
      h.workdirMenus.length = 0;
      h.emit({
        conversation: { platform: 'web', channel: 'main', thread: h.primaryThread, kind: 'thread', user: 'user-1' },
        messageId: 'm-clear-primary',
        content: '/clear',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      h.emit({
        conversation: { platform: 'web', channel: 'main', thread: h.primaryThread, kind: 'thread', user: 'user-1' },
        messageId: 'm-new-primary',
        content: '/new',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(() => h.sent.filter((m) => m.address.thread === h.primaryThread).length >= 2);
      expect(h.workdirMenus.filter((m) => m.conversationId === h.primaryTopicId)).toHaveLength(0);

      // /clear and /new in a plugin-managed work session (role: work, purpose: manager): acked, NO workdir menu offered.
      const workThread = 'th-work-manager';
      const workKey = `web#main#${workThread}` as ConversationId;
      expect(
        h.convStore.setManaged(
          workKey,
          'agent-a',
          {
            pluginId: 'iteration',
            key: 'iter:demo:manager',
            role: 'work',
            purpose: 'manager',
            createdAt: Date.now(),
          },
          { platform: 'web', channel: 'main', thread: workThread }
        )
      ).toBe(true);
      h.emit({
        conversation: { platform: 'web', channel: 'main', thread: workThread, kind: 'thread', user: 'user-1' },
        messageId: 'm-clear-work',
        content: '/clear',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      h.emit({
        conversation: { platform: 'web', channel: 'main', thread: workThread, kind: 'thread', user: 'user-1' },
        messageId: 'm-new-work',
        content: '/new',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(() => h.sent.filter((m) => m.address.thread === workThread).length >= 2);
      expect(h.workdirMenus.filter((m) => m.conversationId === workKey)).toHaveLength(0);

      // /clear and /new in an ordinary topic: workdir menu IS offered as before.
      const ordinaryThread = 'th-ordinary-clear';
      const ordinaryKey = `web#main#${ordinaryThread}` as ConversationId;
      h.emit({
        conversation: { platform: 'web', channel: 'main', thread: ordinaryThread, kind: 'thread', user: 'user-1' },
        messageId: 'm-clear-ordinary',
        content: '/clear',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(() => h.workdirMenus.some((m) => m.conversationId === ordinaryKey));

      h.workdirMenus.length = 0;
      h.emit({
        conversation: { platform: 'web', channel: 'main', thread: ordinaryThread, kind: 'thread', user: 'user-1' },
        messageId: 'm-new-ordinary',
        content: '/new',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(() => h.workdirMenus.some((m) => m.conversationId === ordinaryKey));
    } finally {
      await h.close();
    }
  }, 45_000);
});
