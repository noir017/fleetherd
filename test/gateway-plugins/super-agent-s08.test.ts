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
import { SCHEDULED_SENDER } from '../../src/daemon/turn-senders.js';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s08-'));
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
  readonly askedByPerson: boolean;
  readonly attachmentsSeen?: InboundMessage['attachments'];
}

interface SentMessage {
  readonly address: ConversationAddress;
  readonly text: string;
}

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
        return { channel: 'main', thread: `th-${globalThreadSeq}` };
      },
      rename: async () => {},
      close: async () => {},
    },
    async createThread() {
      globalThreadSeq++;
      return { address: { channel: 'main', thread: `th-${globalThreadSeq}` } };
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

interface TestHarness {
  readonly dir: string;
  readonly supervisor: GatewayPluginSupervisor;
  readonly registry: ConversationRegistry;
  readonly convStore: ConversationStore;
  readonly appendHistory: (key: string, role: 'user' | 'agent', text: string, ts?: number) => void;
  readonly instructionsStore: PluginInstructionsStore;
  readonly topics: PluginTopicManager;
  readonly hub: PermissionHub;
  readonly turns: RecordedTurn[];
  readonly managedAttachments: Array<{ key: ConversationId; attachments: InboundMessage['attachments'] }>;
  readonly sent: SentMessage[];
  readonly emit: (msg: InboundMessage) => void;
  readonly setHold: (hold: boolean) => void;
  readonly releaseNext: () => void;
  readonly releaseAll: () => void;
  readonly primaryTopicId: ConversationId;
  readonly primaryThread: string;
  readonly manage: (action: Parameters<typeof handlePluginManage>[0], overrides?: Partial<PluginManageDeps>) => Promise<Record<string, unknown>>;
  readonly callAction: (action: string, params?: Record<string, unknown>, ctx?: Partial<SessionActionContext>) => Promise<unknown>;
  readonly setPluginEnabled: (enabled: boolean) => Promise<void>;
  readonly close: () => Promise<void>;
}

async function createS08Harness(opts?: { allowFrom?: string[] }): Promise<TestHarness> {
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
      web: { type: 'webui', host: '127.0.0.1', port: 18098, token: 'test-token-s08' },
    },
    inbound: { mergeWindowMs: 1, maxMergeWindowMs: 1 },
    ...(opts?.allowFrom ? { access: { allowFrom: opts.allowFrom } } : {}),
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
  const managedAttachments: Array<{ key: ConversationId; attachments: InboundMessage['attachments'] }> = [];
  let hold = false;
  const waiters: Array<() => void> = [];
  const registryRef: { current?: ConversationRegistry } = {};
  let topicsRef: PluginTopicManager | undefined;
  let turnSeq = 0;

  const sessions = new Map<string, AgentSession>();
  const abortFns = new Map<string, () => void>();
  const agentFactory = {
    getOrCreate(id: string): AgentSession {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async (input: RunTurnInput, handlers: AgentStreamHandlers) => {
            const asked = registryRef.current?.askedByPerson(id as ConversationId) ?? false;
            turns.push({ conversationId: id, prompt: input.prompt, askedByPerson: asked });
            if (hold) {
              await new Promise<void>((resolve, reject) => {
                const finish = (): void => {
                  abortFns.delete(id);
                  resolve();
                };
                const onAbort = (): void => {
                  abortFns.delete(id);
                  const err = new Error('aborted');
                  err.name = 'AbortError';
                  reject(err);
                };
                abortFns.set(id, onAbort);
                waiters.push(finish);
              });
            }
            handlers.onText?.(`reply:${input.prompt.slice(-40)}`);
          },
          abort: () => {
            abortFns.get(id)?.();
          },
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
  registryRef.current = registry;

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
        sendManagedMessage: (opts) => {
          if (opts.attachments?.length) {
            managedAttachments.push({ key: opts.key, attachments: opts.attachments });
          }
          return registry.sendManagedMessage(opts);
        },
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

  // Wire platform inbound exactly like Daemon.onInbound.
  adapter.onMessage((msg) => {
    registry.route(msg);
  });

  supervisor.configure({
    agents: cfg.agents,
    platforms: cfg.platforms,
    plugins: [{ id: 'super-agent', enabled: true }],
  });
  await waitForRunning(supervisor, 'super-agent');

  await waitUntil(() =>
    convStore.listManaged('super-agent').some((r) => r.record.managed?.role === 'primary')
  );
  const primaryRec = convStore
    .listManaged('super-agent')
    .find((r) => r.record.managed?.role === 'primary')!;
  const primaryTopicId = primaryRec.conversationId as ConversationId;
  const primaryThread = primaryRec.record.lane!.thread!;

  const baseManageDeps: PluginManageDeps = {
    supervisor,
    bundledDir: BUNDLED_DIR,
    reloadAll: async () => ({ ok: true, summary: 'reloaded' }),
    callerRole: 'ordinary',
    callerActor: 'chat:user-1',
    callerConversationId: 'web:main/user-chat',
    callerTurn: 1,
  };

  return {
    dir,
    supervisor,
    registry,
    convStore,
    appendHistory: (key, role, text, ts = Date.now()) => {
      const rec = convStore.recordOf(key);
      const sid = history.session({
        key,
        platform: rec?.lane?.platform ?? 'web',
        title: rec?.title ?? key,
        agent: rec?.agent ?? 'worker-a',
        host: '',
        cwd: rec?.cwd ?? projectDir,
        kind: 'normal',
        at: ts,
      });
      if (sid !== undefined) {
        history.message(sid, { ts, role, kind: 'normal', text });
      }
    },
    instructionsStore,
    topics: topicsRef!,
    hub,
    turns,
    managedAttachments,
    sent,
    emit,
    setHold: (v) => {
      hold = v;
    },
    releaseNext: () => {
      const next = waiters.shift();
      next?.();
    },
    releaseAll: () => {
      hold = false;
      while (waiters.length > 0) waiters.shift()?.();
    },
    primaryTopicId,
    primaryThread,
    manage: (action, overrides) => handlePluginManage(action, { ...baseManageDeps, ...overrides }),
    callAction: async (action, params = {}, ctx = {}) => {
      const res = await supervisor.callSessionAction({
        pluginId: 'super-agent',
        action,
        params,
        context: {
          conversation: primaryTopicId,
          platform: 'web',
          topic: primaryTopicId,
          agent: 'main-butler',
          cwd: projectDir,
          ...ctx,
        },
      });
      if (!res.ok) throw new Error(`action ${action} failed: ${res.error}`);
      return res.result;
    },
    setPluginEnabled: async (enabled: boolean) => {
      supervisor.configure({
        agents: cfg.agents,
        platforms: cfg.platforms,
        plugins: [{ id: 'super-agent', enabled }],
      });
      await supervisor.whenIdle();
    },
    close: async () => {
      hold = false;
      while (waiters.length > 0) waiters.shift()?.();
      await supervisor.stop();
      history.close();
    },
  };
}

describe('Super Agent S08 primary topic reply & behavioral instructions E2E', () => {
  it('delivers user message from platform entry to primary topic once with askedByPerson=true and replies', async () => {
    const h = await createS08Harness();
    try {
      const userText = '你好，你是谁？';
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'user-1',
        },
        messageId: 'u-msg-1',
        content: userText,
        timestamp: Date.now(),
        mentionedSelf: true,
      });

      await waitUntil(
        () => h.turns.some((t) => t.conversationId === h.primaryTopicId),
        5_000,
        () => `turns=${JSON.stringify(h.turns)}`
      );
      await waitUntil(
        () => h.sent.some((m) => m.address.thread === h.primaryThread && m.text.includes('reply:')),
        5_000,
        () => `sent=${JSON.stringify(h.sent)}`
      );

      const primaryTurns = h.turns.filter((t) => t.conversationId === h.primaryTopicId);
      expect(primaryTurns).toHaveLength(1);
      expect(primaryTurns[0]!.prompt).toContain(userText);
      expect(primaryTurns[0]!.askedByPerson).toBe(true);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('handles busy agent (two messages queued/merged without drop), attachments, offline replay, and pause/takeover', async () => {
    const h = await createS08Harness();
    try {
      const makeMsg = (id: string, content: string, extra?: Partial<InboundMessage>): InboundMessage => ({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'user-1',
        },
        messageId: id,
        content,
        timestamp: Date.now(),
        mentionedSelf: true,
        ...extra,
      });

      // 1. Busy agent: hold turn 1, send two messages while busy -> neither dropped.
      h.setHold(true);
      h.emit(makeMsg('m-busy-1', 'first busy message'));
      await waitUntil(() => h.turns.filter((t) => t.conversationId === h.primaryTopicId).length === 1);

      h.emit(makeMsg('m-busy-2', 'second while busy'));
      h.emit(makeMsg('m-busy-3', 'third while busy'));
      await new Promise((r) => setTimeout(r, 200));
      h.releaseAll();

      await waitUntil(
        () =>
          h.turns
            .filter((t) => t.conversationId === h.primaryTopicId)
            .map((t) => t.prompt)
            .join('\n')
            .includes('third while busy'),
        8_000,
        () => `turns=${JSON.stringify(h.turns)}`
      );
      const allBusyText = h.turns
        .filter((t) => t.conversationId === h.primaryTopicId)
        .map((t) => t.prompt)
        .join('\n');
      expect(allBusyText).toContain('first busy message');
      expect(allBusyText).toContain('second while busy');
      expect(allBusyText).toContain('third while busy');
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);

      // 2. Attachments preserved end-to-end through interceptInbound -> topics.send -> sendManagedMessage.
      const beforeAttTurns = h.turns.filter((t) => t.conversationId === h.primaryTopicId).length;
      h.emit(
        makeMsg('m-att-1', 'check attached log', {
          attachments: [{ type: 'file', url: 'https://example.invalid/report.txt', name: 'report.txt', mime: 'text/plain', size: 42 }],
        })
      );
      await waitUntil(() => h.turns.filter((t) => t.conversationId === h.primaryTopicId).length > beforeAttTurns);
      expect(h.managedAttachments).toHaveLength(1);
      expect(h.managedAttachments[0]!.key).toBe(h.primaryTopicId);
      expect(h.managedAttachments[0]!.attachments?.[0]).toMatchObject({
        type: 'file',
        name: 'report.txt',
        url: 'https://example.invalid/report.txt',
      });
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);

      // 3. Plugin offline: message kept with offline notice, then replayed ONCE after plugin reconnects.
      await h.setPluginEnabled(false);
      const offlineText = 'arrived while plugin offline';
      h.emit(makeMsg('m-offline-1', offlineText));
      await waitUntil(() => h.sent.some((m) => m.text.toLowerCase().includes('offline')));
      const turnsBeforeReconnect = h.turns.filter((t) => t.conversationId === h.primaryTopicId).length;

      await h.setPluginEnabled(true);
      await waitForRunning(h.supervisor, 'super-agent');
      await waitUntil(
        () => h.turns.filter((t) => t.conversationId === h.primaryTopicId).length > turnsBeforeReconnect,
        8_000,
        () => `turns=${JSON.stringify(h.turns)}`
      );
      const offlineMatches = h.turns.filter((t) => t.conversationId === h.primaryTopicId && t.prompt.includes(offlineText));
      expect(offlineMatches).toHaveLength(1);
      expect(offlineMatches[0]!.askedByPerson).toBe(true);
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);

      // 4. Pause & Takeover: under gateway rules, paused/taken-over primary topic bypasses plugin interception
      //    and routes user messages directly to the agent.
      const beforePauseTurns = h.turns.filter((t) => t.conversationId === h.primaryTopicId).length;
      const pauseRes = h.topics.humanControlTopic(h.primaryTopicId, 'pause', 'test pause') as {
        topic: { controlStatus: string };
      };
      expect(pauseRes.topic.controlStatus).toBe('paused');
      h.emit(makeMsg('m-paused-1', 'human message while paused'));
      await waitUntil(() => h.turns.filter((t) => t.conversationId === h.primaryTopicId).length > beforePauseTurns);
      expect(h.turns.at(-1)!.prompt).toBe('human message while paused');
      expect(h.turns.at(-1)!.askedByPerson).toBe(true);
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);

      const beforeTakeoverTurns = h.turns.filter((t) => t.conversationId === h.primaryTopicId).length;
      const takeRes = h.topics.humanControlTopic(h.primaryTopicId, 'takeover', 'test takeover') as {
        topic: { controlStatus: string };
      };
      expect(takeRes.topic.controlStatus).toBe('taken_over');
      h.emit(makeMsg('m-takeover-1', 'human message during takeover'));
      await waitUntil(() => h.turns.filter((t) => t.conversationId === h.primaryTopicId).length > beforeTakeoverTurns);
      expect(h.turns.at(-1)!.prompt).toBe('human message during takeover');
      expect(h.turns.at(-1)!.askedByPerson).toBe(true);
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);
    } finally {
      await h.close();
    }
  }, 45_000);

  it('delivers default and updated behavioral instructions once per session across primary, duty, and work sessions, never unconfirmed proposals', async () => {
    const h = await createS08Harness();
    try {
      // 1. Default behavioral instructions are visible in `plugins instructions super-agent get`.
      const initialGet = (await h.manage({
        kind: 'plugin-manage',
        op: 'instructions',
        plugin: 'super-agent',
        subop: 'get',
      })) as { ok: boolean; active: { activeVersion: number; content: string } };
      expect(initialGet.ok).toBe(true);
      expect(initialGet.active.activeVersion).toBe(0);
      const defaultInstr = initialGet.active.content.trim();
      expect(defaultInstr).toContain('你是 Super Agent，负责派活、盯异常、跟进和汇报，自己不干活。');
      expect(defaultInstr).not.toContain('管家');
      expect(defaultInstr).toContain('plugin-actions super-agent');
      expect(defaultInstr).toContain('plugin-call super-agent');
      expect(defaultInstr).toContain('plugins');
      expect(defaultInstr).toContain('tasks.delegate');

      const sendPrimary = (id: string, text: string) =>
        h.emit({
          conversation: {
            platform: 'web',
            channel: 'main',
            thread: h.primaryThread,
            kind: 'thread',
            user: 'user-1',
          },
          messageId: id,
          content: text,
          timestamp: Date.now(),
          mentionedSelf: true,
        });

      // 2. Primary session: turn 1 gets default instructions; turn 2 does NOT repeat.
      sendPrimary('p-1', 'hello primary 1');
      await waitUntil(() => h.turns.filter((t) => t.conversationId === h.primaryTopicId).length === 1);
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);
      expect(h.turns[0]!.prompt).toContain(defaultInstr);
      expect(h.turns[0]!.prompt).toContain('hello primary 1');

      sendPrimary('p-2', 'hello primary 2');
      await waitUntil(() => h.turns.filter((t) => t.conversationId === h.primaryTopicId).length === 2);
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);
      expect(h.turns[1]!.prompt).toBe('hello primary 2');
      expect(h.turns[1]!.prompt).not.toContain(defaultInstr);

      // 3. Background work session: turn 1 gets default instructions; turn 2 does NOT repeat.
      const startedWork = (await h.callAction('work.start', {
        workKey: 'w-instr',
        title: 'Instr Work',
        agent: 'worker-a',
        prompt: 'work prompt 1',
      })) as { topic: { topicId: string } };
      const workTopicId = startedWork.topic.topicId as ConversationId;
      await waitUntil(() => h.turns.filter((t) => t.conversationId === workTopicId).length === 1);
      await waitUntil(() => h.registry.isBusy(workTopicId) === false);
      const workTurn1 = h.turns.find((t) => t.conversationId === workTopicId)!;
      expect(workTurn1.prompt).toContain(defaultInstr);
      expect(workTurn1.prompt).toContain('work prompt 1');

      await h.callAction('work.send', { workKey: 'w-instr', text: 'work prompt 2' });
      await waitUntil(() => h.turns.filter((t) => t.conversationId === workTopicId).length === 2);
      await waitUntil(() => h.registry.isBusy(workTopicId) === false);
      const workTurns = h.turns.filter((t) => t.conversationId === workTopicId);
      expect(workTurns[1]!.prompt).toBe('work prompt 2');
      expect(workTurns[1]!.prompt).not.toContain(defaultInstr);

      // 4. Duty session: first duty batch gets default instructions AND actionable plugin-call / plugins instructions.
      const delegated = (await h.callAction('tasks.delegate', {
        title: 'Watch task',
        agent: 'worker-a',
        task: 'initial delegated task',
        level: 'patrol',
      })) as { topic: { topicId: string; conversationKey: string } };
      const watchTopicId = (delegated.topic.conversationKey || delegated.topic.topicId) as ConversationId;
      await waitUntil(() => h.turns.some((t) => t.conversationId === watchTopicId));
      await waitUntil(() => h.registry.isBusy(watchTopicId) === false);
      // Patrol picks up the new delegated ordinary topic messages and wakes duty.
      const patrol1 = (await h.callAction('duty.patrol', {})) as { woke: boolean };
      expect(patrol1.woke).toBe(true);
      await waitUntil(() => h.convStore.listManaged('super-agent').some((r) => r.record.managed?.key.startsWith('duty:')));
      const dutyTopicId = h.convStore
        .listManaged('super-agent')
        .find((r) => r.record.managed?.key.startsWith('duty:'))!.conversationId as ConversationId;
      await waitUntil(() => h.turns.filter((t) => t.conversationId === dutyTopicId).length === 1);
      await waitUntil(() => h.registry.isBusy(dutyTopicId) === false);
      const dutyTurn1 = h.turns.find((t) => t.conversationId === dutyTopicId)!;
      expect(dutyTurn1.prompt).toContain(defaultInstr);
      expect(dutyTurn1.prompt).toContain('fleetherd plugin-call super-agent');
      expect(dutyTurn1.prompt).toContain('duty.notify');
      expect(dutyTurn1.prompt).toContain('duty.intervene');
      expect(dutyTurn1.prompt).toContain('"tier":"urgent"');
      expect(dutyTurn1.prompt).toContain('"summary"');
      expect(dutyTurn1.prompt).toContain('"targetTopicId"');
      expect(dutyTurn1.prompt).toContain('"text"');

      // 5. Unconfirmed proposal MUST NOT appear in any session.
      const unconfirmedRule = 'UNCONFIRMED_DRAFT_RULE_NEVER_SEND';
      const propRes = (await h.manage(
        {
          kind: 'plugin-manage',
          op: 'instructions',
          plugin: 'super-agent',
          subop: 'propose',
          content: `${unconfirmedRule}\n`,
          reason: 'draft only',
        },
        { callerTurn: 1 }
      )) as { ok: boolean; proposal: { id: string } };
      expect(propRes.ok).toBe(true);

      sendPrimary('p-3', 'hello primary 3');
      await waitUntil(() =>
        h.turns.some((t) => t.conversationId === h.primaryTopicId && t.prompt.includes('hello primary 3'))
      );
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);
      const p3Turn = h.turns.find((t) => t.conversationId === h.primaryTopicId && t.prompt.includes('hello primary 3'))!;
      expect(p3Turn.prompt).toBe('hello primary 3');
      expect(h.turns.some((t) => t.prompt.includes(unconfirmedRule))).toBe(false);

      // 6. Confirm new instructions (v1): appears ONCE in primary, work, and duty; does NOT repeat on next turn.
      const v1Rule = 'CONFIRMED_V1_RULE_ALWAYS_CHECK_LOGS';
      const propV1 = (await h.manage(
        {
          kind: 'plugin-manage',
          op: 'instructions',
          plugin: 'super-agent',
          subop: 'propose',
          content: `${v1Rule}\n`,
          reason: 'promote v1',
        },
        { callerTurn: 2 }
      )) as { ok: boolean; proposal: { id: string } };
      expect(propV1.ok).toBe(true);
      const applied = (await h.manage(
        {
          kind: 'plugin-manage',
          op: 'instructions',
          plugin: 'super-agent',
          subop: 'apply',
          proposalId: propV1.proposal.id,
          confirm: true,
        },
        { callerTurn: 3 }
      )) as { ok: boolean };
      expect(applied.ok).toBe(true);

      // Primary gets v1 once, then not on the next turn.
      sendPrimary('p-4', 'hello primary 4');
      await waitUntil(() =>
        h.turns.some((t) => t.conversationId === h.primaryTopicId && t.prompt.includes('hello primary 4'))
      );
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);
      const p4Turn = h.turns.find((t) => t.conversationId === h.primaryTopicId && t.prompt.includes('hello primary 4'))!;
      expect(p4Turn.prompt).toContain(v1Rule);
      expect(p4Turn.prompt).toContain('hello primary 4');

      sendPrimary('p-5', 'hello primary 5');
      await waitUntil(() =>
        h.turns.some((t) => t.conversationId === h.primaryTopicId && t.prompt.includes('hello primary 5'))
      );
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);
      const p5Turn = h.turns.find((t) => t.conversationId === h.primaryTopicId && t.prompt.includes('hello primary 5'))!;
      expect(p5Turn.prompt).toBe('hello primary 5');

      // Work session gets v1 once, then not on the next turn.
      await h.callAction('work.send', { workKey: 'w-instr', text: 'work prompt 3' });
      await waitUntil(() => h.turns.filter((t) => t.conversationId === workTopicId).length === 3);
      await waitUntil(() => h.registry.isBusy(workTopicId) === false);
      expect(h.turns.filter((t) => t.conversationId === workTopicId)[2]!.prompt).toContain(v1Rule);

      await h.callAction('work.send', { workKey: 'w-instr', text: 'work prompt 4' });
      await waitUntil(() => h.turns.filter((t) => t.conversationId === workTopicId).length === 4);
      await waitUntil(() => h.registry.isBusy(workTopicId) === false);
      expect(h.turns.filter((t) => t.conversationId === workTopicId)[3]!.prompt).toBe('work prompt 4');

      // Duty session gets v1 on next batch.
      h.appendHistory(watchTopicId, 'user', 'new patrol event 2 after v1', Date.now() + 2000);
      const patrol2 = (await h.callAction('duty.patrol', {})) as { woke: boolean };
      expect(patrol2).toMatchObject({ woke: true });
      const nextDuty = () =>
        h.convStore
          .listManaged('super-agent')
          .find((r) => r.record.managed?.key.startsWith('duty:') && r.conversationId !== dutyTopicId)?.conversationId;
      await waitUntil(() => h.turns.some((t) => t.conversationId === nextDuty()));
      expect(h.turns.find((t) => t.conversationId === nextDuty())!.prompt).toContain(v1Rule);
      expect(h.turns.filter((t) => t.conversationId === dutyTopicId)).toHaveLength(1);

      // 7. Rollback to v0 restores default instructions in `plugins instructions` and delivers them again.
      const rb = (await h.manage(
        {
          kind: 'plugin-manage',
          op: 'instructions',
          plugin: 'super-agent',
          subop: 'rollback',
          targetVersion: 0,
          confirm: true,
        },
        { callerTurn: 4 }
      )) as { ok: boolean; active: { activeVersion: number; content: string } };
      expect(rb.ok).toBe(true);
      expect(rb.active.content.trim()).toBe(defaultInstr);

      sendPrimary('p-6', 'hello primary 6');
      await waitUntil(() =>
        h.turns.some((t) => t.conversationId === h.primaryTopicId && t.prompt.includes('hello primary 6'))
      );
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);
      const p6Turn = h.turns.find((t) => t.conversationId === h.primaryTopicId && t.prompt.includes('hello primary 6'))!;
      expect(p6Turn.prompt).toContain(defaultInstr);
    } finally {
      await h.close();
    }
  }, 45_000);

  it('S06 counterexample: scheduled or plugin-triggered turn on primary topic still fails closed for chat_user permission approval', async () => {
    const h = await createS08Harness();
    try {
      const settled: Array<string | null> = [];
      const reqId = h.hub.register({
        requestId: 'req-s08-guard',
        topicId: 'web:main/work-guard-1' as ConversationId,
        agentId: 'worker-a',
        request: {
          title: 'Run shell command',
          options: [{ optionId: 'allow-once', label: 'Allow once', allows: true, always: false }],
        },
        timeoutMs: 60_000,
        isWorkSession: true,
        ownerPluginId: 'super-agent',
        settleExternal: (opt) => {
          settled.push(opt);
          return true;
        },
      });
      expect(reqId).toBe('req-s08-guard');

      // Scheduled turn on primary topic -> askedByPerson MUST be false -> chat_user denied.
      h.setHold(true);
      expect(
        h.registry.dispatchTo(h.primaryTopicId, {
          conversation: {
            platform: 'web',
            channel: 'main',
            thread: h.primaryThread,
            kind: 'thread',
            user: SCHEDULED_SENDER,
          },
          messageId: 'sched-1',
          content: 'scheduled check',
          timestamp: Date.now(),
          mentionedSelf: true,
        })
      ).toBe(true);
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === true);
      expect(h.registry.askedByPerson(h.primaryTopicId)).toBe(false);

      const schedDecide = (await h.callAction('permission.decide', {
        requestId: 'req-s08-guard',
        mode: 'chat_user',
        decision: 'select',
        optionId: 'allow-once',
        reason: 'scheduled must not approve',
      })) as { ok: boolean; code?: string };
      expect(schedDecide.ok).toBe(false);
      expect(schedDecide.code).toBe('not_human_turn');
      expect(settled).toHaveLength(0);

      h.releaseAll();
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);

      // Plugin-triggered turn on primary topic (source: 'plugin') -> askedByPerson MUST be false -> chat_user denied.
      h.setHold(true);
      await h.registry.sendManagedMessage({
        key: h.primaryTopicId,
        platform: 'web',
        address: { channel: 'main', thread: h.primaryThread },
        agentId: 'main-butler',
        text: 'plugin automated notice',
        source: 'plugin',
        sender: 'delegated',
        pluginId: 'super-agent',
      });
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === true);
      expect(h.registry.askedByPerson(h.primaryTopicId)).toBe(false);

      const pluginDecide = (await h.callAction('permission.decide', {
        requestId: 'req-s08-guard',
        mode: 'chat_user',
        decision: 'select',
        optionId: 'allow-once',
        reason: 'plugin turn must not approve',
      })) as { ok: boolean; code?: string };
      expect(pluginDecide.ok).toBe(false);
      expect(pluginDecide.code).toBe('not_human_turn');
      expect(settled).toHaveLength(0);

      h.releaseAll();
      await waitUntil(() => h.registry.isBusy(h.primaryTopicId) === false);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('handles gateway slash commands (/stop, /new) in primary topic without forwarding them to the agent', async () => {
    const h = await createS08Harness();
    try {
      // Start a held turn in the primary topic.
      h.setHold(true);
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'owner-1',
        },
        messageId: 'u-slash-1',
        content: '正在执行的长任务',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(
        () => h.turns.length === 1 && h.registry.isBusy(h.primaryTopicId) === true,
        15_000,
        () => `turns=${h.turns.length} busy=${h.registry.isBusy(h.primaryTopicId)}`
      );

      // Send /stop from platform entry while busy: must abort turn and NEVER reach the agent as text.
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'owner-1',
        },
        messageId: 'u-slash-stop',
        content: '/stop',
        timestamp: Date.now(),
        mentionedSelf: true,
      });

      await waitUntil(
        () => h.registry.isBusy(h.primaryTopicId) === false,
        5_000,
        () => `busy=${h.registry.isBusy(h.primaryTopicId)} sent=${JSON.stringify(h.sent.map((s) => s.text))}`
      );
      h.setHold(false);
      h.releaseAll();
      await new Promise((r) => setTimeout(r, 400));
      expect(h.turns.some((t) => t.prompt.includes('/stop'))).toBe(false);
      expect(h.turns).toHaveLength(1);

      // Send /new from platform entry: must reset session and NEVER reach the agent as text.
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'owner-1',
        },
        messageId: 'u-slash-new',
        content: '/new',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(h.turns.some((t) => t.prompt.includes('/new'))).toBe(false);
      expect(h.turns).toHaveLength(1);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('enforces access.allowFrom on primary topic (online and offline) while allowing listed users', async () => {
    const h = await createS08Harness({ allowFrom: ['web:user-1'] });
    try {
      // Unauthorized user-2 while plugin is online -> must not start turn or enter pendingInbound.
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'user-2',
        },
        messageId: 'u-deny-1',
        content: '未授权指令',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(h.turns).toHaveLength(0);
      const detailOnline = h.topics.getTopic('super-agent', { topicId: h.primaryTopicId }) as {
        pendingInbound: Array<{ text: string }>;
      };
      expect(detailOnline.pendingInbound).toHaveLength(0);

      // Unauthorized user-2 while plugin is offline -> must NOT be queued in pendingInbound.
      await h.setPluginEnabled(false);
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'user-2',
        },
        messageId: 'u-deny-offline',
        content: '离线未授权指令',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await new Promise((r) => setTimeout(r, 200));
      const detailOffline = h.topics.getTopic('super-agent', { topicId: h.primaryTopicId }) as {
        pendingInbound: Array<{ text: string }>;
      };
      expect(detailOffline.pendingInbound).toHaveLength(0);
      await h.setPluginEnabled(true);
      await new Promise((r) => setTimeout(r, 400));
      expect(h.turns).toHaveLength(0);

      // Authorized user-1 -> receives normal reply with askedByPerson=true.
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'user-1',
        },
        messageId: 'u-allow-1',
        content: '白名单用户你好',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(
        () => h.turns.length === 1 && h.sent.some((m) => m.address.thread === h.primaryThread && m.text.includes('reply:')),
        15_000,
        () => `turns=${JSON.stringify(h.turns)}`
      );
      expect(h.turns[0]!.askedByPerson).toBe(true);
      expect(h.turns[0]!.prompt).toContain('白名单用户你好');
    } finally {
      await h.close();
    }
  }, 30_000);

  it('re-delivers behavioral instructions once after resetConversation or /new in primary topic', async () => {
    const h = await createS08Harness();
    try {
      // Session 1, turn 1: includes behavioral instructions.
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'owner-1',
        },
        messageId: 'u-rst-1',
        content: '会话一第一句',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(() => h.turns.length === 1 && h.registry.isBusy(h.primaryTopicId) === false);
      expect(h.turns[0]!.prompt).toContain('[Behavioral Instructions]');

      // Reset via registry.resetConversation -> Session 2, turn 1 MUST receive behavioral instructions again.
      h.registry.resetConversation(h.primaryTopicId);
      await new Promise((r) => setTimeout(r, 200));
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'owner-1',
        },
        messageId: 'u-rst-2',
        content: '会话二第一句',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(() => h.turns.length === 2 && h.registry.isBusy(h.primaryTopicId) === false);
      expect(h.turns[1]!.prompt).toContain('[Behavioral Instructions]');
      expect(h.turns[1]!.prompt).toContain('会话二第一句');

      // Session 2, turn 2 -> MUST NOT repeat behavioral instructions.
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'owner-1',
        },
        messageId: 'u-rst-3',
        content: '会话二第二句',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(() => h.turns.length === 3 && h.registry.isBusy(h.primaryTopicId) === false);
      expect(h.turns[2]!.prompt).not.toContain('[Behavioral Instructions]');

      // Reset via /new from platform entry -> Session 3, turn 1 MUST receive behavioral instructions again.
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'owner-1',
        },
        messageId: 'u-rst-new',
        content: '/new',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await new Promise((r) => setTimeout(r, 300));
      h.emit({
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: h.primaryThread,
          kind: 'thread',
          user: 'owner-1',
        },
        messageId: 'u-rst-4',
        content: '会话三第一句',
        timestamp: Date.now(),
        mentionedSelf: true,
      });
      await waitUntil(() => h.turns.length === 4 && h.registry.isBusy(h.primaryTopicId) === false);
      expect(h.turns[3]!.prompt).toContain('[Behavioral Instructions]');
      expect(h.turns[3]!.prompt).toContain('会话三第一句');
    } finally {
      await h.close();
    }
  }, 30_000);

  it('delivers behavioral instructions on first turn only after changing roles.main.agent via plugins set', async () => {
    const h = await createS08Harness();
    try {
      const sendPrimary = (id: string, content: string): void => {
        h.emit({
          conversation: {
            platform: 'web',
            channel: 'main',
            thread: h.primaryThread,
            kind: 'thread',
            user: 'owner-1',
          },
          messageId: id,
          content,
          timestamp: Date.now(),
          mentionedSelf: true,
        });
      };

      // Turn 1 on main-butler: has instructions.
      sendPrimary('u-role-1', 'one');
      await waitUntil(() => h.turns.length === 1 && h.registry.isBusy(h.primaryTopicId) === false);
      expect(h.turns[0]!.prompt).toContain('[Behavioral Instructions]');
      expect(h.turns[0]!.prompt).toContain('one');

      // Switch roles.main.agent from main-butler to worker-a via plugin settings.
      const view = h.supervisor.viewSettings('super-agent');
      expect(view).toBeDefined();
      const setRes = await h.supervisor.updateSettings('super-agent', {
        revision: view!.revision,
        set: { 'roles.main.agent': 'worker-a' },
      });
      expect(setRes.ok).toBe(true);

      // Send two, three, four sequentially (waiting for each turn to finish, no fixed sleep).
      sendPrimary('u-role-2', 'two');
      await waitUntil(() => h.turns.length === 2 && h.registry.isBusy(h.primaryTopicId) === false);

      sendPrimary('u-role-3', 'three');
      await waitUntil(() => h.turns.length === 3 && h.registry.isBusy(h.primaryTopicId) === false);

      sendPrimary('u-role-4', 'four');
      await waitUntil(() => h.turns.length === 4 && h.registry.isBusy(h.primaryTopicId) === false);

      expect(h.turns[1]!.prompt).toContain('two');
      expect(h.turns[1]!.prompt).toContain('[Behavioral Instructions]');
      expect(h.turns[2]!.prompt).toContain('three');
      expect(h.turns[2]!.prompt).not.toContain('[Behavioral Instructions]');
      expect(h.turns[3]!.prompt).toContain('four');
      expect(h.turns[3]!.prompt).not.toContain('[Behavioral Instructions]');
    } finally {
      await h.close();
    }
  }, 30_000);

  it('delivers behavioral instructions on first turn only after /new and /agent switch in primary topic', async () => {
    const h = await createS08Harness();
    try {
      const sendPrimary = (id: string, content: string): void => {
        h.emit({
          conversation: {
            platform: 'web',
            channel: 'main',
            thread: h.primaryThread,
            kind: 'thread',
            user: 'owner-1',
          },
          messageId: id,
          content,
          timestamp: Date.now(),
          mentionedSelf: true,
        });
      };

      // Turn 1: has instructions.
      sendPrimary('u-sw-1', 'one');
      await waitUntil(() => h.turns.length === 1 && h.registry.isBusy(h.primaryTopicId) === false);
      expect(h.turns[0]!.prompt).toContain('[Behavioral Instructions]');
      expect(h.turns[0]!.prompt).toContain('one');

      // /new then /agent worker-a from platform entry.
      const sentBeforeNew = h.sent.length;
      sendPrimary('u-sw-new', '/new');
      await waitUntil(() => h.sent.length > sentBeforeNew);

      const sentBeforeAgent = h.sent.length;
      sendPrimary('u-sw-agent', '/agent worker-a');
      await waitUntil(() => h.sent.length > sentBeforeAgent);

      // Send two, three, four sequentially (waiting for each turn to finish, no fixed sleep).
      sendPrimary('u-sw-2', 'two');
      await waitUntil(() => h.turns.length === 2 && h.registry.isBusy(h.primaryTopicId) === false);

      sendPrimary('u-sw-3', 'three');
      await waitUntil(() => h.turns.length === 3 && h.registry.isBusy(h.primaryTopicId) === false);

      sendPrimary('u-sw-4', 'four');
      await waitUntil(() => h.turns.length === 4 && h.registry.isBusy(h.primaryTopicId) === false);

      expect(h.turns[1]!.prompt).toContain('two');
      expect(h.turns[1]!.prompt).toContain('[Behavioral Instructions]');
      expect(h.turns[2]!.prompt).toContain('three');
      expect(h.turns[2]!.prompt).not.toContain('[Behavioral Instructions]');
      expect(h.turns[3]!.prompt).toContain('four');
      expect(h.turns[3]!.prompt).not.toContain('[Behavioral Instructions]');
    } finally {
      await h.close();
    }
  }, 30_000);

  it('delivers behavioral instructions on first turn only when work.send switches agent', async () => {
    const h = await createS08Harness();
    try {
      const opened = (await h.callAction('work.start', {
        workKey: 'work-agent-switch',
        agent: 'worker-a',
        title: 'Work Agent Switch',
        prompt: 'work-one',
      })) as { work: { topicId: string } };
      const workTopicId = opened.work.topicId as ConversationId;
      await waitUntil(
        () =>
          h.turns.filter((t) => t.conversationId === workTopicId).length === 1 &&
          h.registry.isBusy(workTopicId) === false
      );

      // Switch agent on work.send from worker-a to main-butler.
      await h.callAction('work.send', { workKey: 'work-agent-switch', agent: 'main-butler', text: 'work-two' });
      await waitUntil(
        () =>
          h.turns.filter((t) => t.conversationId === workTopicId).length === 2 &&
          h.registry.isBusy(workTopicId) === false
      );

      // Follow-up on the same switched agent (both explicit and implicit agent).
      await h.callAction('work.send', { workKey: 'work-agent-switch', agent: 'main-butler', text: 'work-three' });
      await waitUntil(
        () =>
          h.turns.filter((t) => t.conversationId === workTopicId).length === 3 &&
          h.registry.isBusy(workTopicId) === false
      );

      await h.callAction('work.send', { workKey: 'work-agent-switch', text: 'work-four' });
      await waitUntil(
        () =>
          h.turns.filter((t) => t.conversationId === workTopicId).length === 4 &&
          h.registry.isBusy(workTopicId) === false
      );

      const wt = h.turns.filter((t) => t.conversationId === workTopicId);
      expect(wt[0]!.prompt).toContain('work-one');
      expect(wt[0]!.prompt).toContain('[Behavioral Instructions]');
      expect(wt[1]!.prompt).toContain('work-two');
      expect(wt[1]!.prompt).toContain('[Behavioral Instructions]');
      expect(wt[2]!.prompt).toContain('work-three');
      expect(wt[2]!.prompt).not.toContain('[Behavioral Instructions]');
      expect(wt[3]!.prompt).toContain('work-four');
      expect(wt[3]!.prompt).not.toContain('[Behavioral Instructions]');
    } finally {
      await h.close();
    }
  }, 30_000);
});
