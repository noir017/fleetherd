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
import type { ConversationAddress, InboundMessage } from '../../src/types.js';
import { ensureSuperAgentPlugin } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'dist', 'gateway-plugins');

beforeAll(() => {
  ensureSuperAgentPlugin();
}, 180_000);

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s17-'));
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

interface FakeWebState {
  readonly threadTitles: Map<string, string>;
  readonly threadParents: Map<string, string>;
  readonly sent: Array<{ address: ConversationAddress; text: string }>;
  threadSeq: number;
}

function makeFakeWebAdapter(state: FakeWebState): {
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
      parentOf: (address: ConversationAddress) => {
        const p = address.thread ? state.threadParents.get(address.thread) : undefined;
        return p ? { channel: 'main', thread: p } : undefined;
      },
      childrenOf: (address: ConversationAddress) => {
        if (!address.thread) return [];
        const out: ConversationAddress[] = [];
        for (const [child, parent] of state.threadParents.entries()) {
          if (parent === address.thread) out.push({ channel: 'main', thread: child });
        }
        return out;
      },
      hasThread: (address: ConversationAddress) => Boolean(address.thread && state.threadTitles.has(address.thread)),
      titleOf: (address: ConversationAddress) => (address.thread ? state.threadTitles.get(address.thread) : undefined),
      reparentThread: (address: ConversationAddress, parent: ConversationAddress) => {
        if (!address.thread || !parent.thread || address.thread === parent.thread) return false;
        if (!state.threadTitles.has(address.thread) || !state.threadTitles.has(parent.thread)) return false;
        state.threadParents.set(address.thread, parent.thread);
        return true;
      },
      forkThread: async () => {
        throw new Error('unused');
      },
    },
    async createThread(_origin: unknown, name: string, opts?: { under?: ConversationAddress }) {
      state.threadSeq++;
      const thread = `th-${state.threadSeq}`;
      state.threadTitles.set(thread, name);
      if (opts?.under?.thread) state.threadParents.set(thread, opts.under.thread);
      return { address: { channel: 'main', thread } };
    },
    async renameThread(address: ConversationAddress, name: string) {
      if (!address.thread) throw new Error('missing thread');
      state.threadTitles.set(address.thread, name);
    },
    async sendMessage(address: ConversationAddress, text: string) {
      msgSeq++;
      state.sent.push({ address, text });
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

interface S17Instance {
  readonly supervisor: GatewayPluginSupervisor;
  readonly convStore: ConversationStore;
  readonly topics: PluginTopicManager;
  readonly callAction: (action: string, params?: Record<string, unknown>, ctx?: Partial<SessionActionContext>) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

async function bootS17Instance(dir: string, projectDir: string, webState: FakeWebState): Promise<S17Instance> {
  const cfg: Config = parseConfig({
    agents: [
      { id: 'agent-a', harness: 'claude', cwd: projectDir },
      { id: 'agent-b', harness: 'codex', cwd: projectDir },
    ],
    routing: { default: 'agent-a' },
    delegation: { confirm: false },
    platforms: {
      web: { type: 'webui', host: '127.0.0.1', port: 18117, token: 'test-token-s17' },
    },
    inbound: { mergeWindowMs: 1, maxMergeWindowMs: 1 },
  });

  const { adapter } = makeFakeWebAdapter(webState);
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const convStore = new ConversationStore(path.join(dir, 'conversations.json'));
  const history = new HistoryStore(path.join(dir, 'history.db'));
  const presence = new HumanPresenceTracker({});
  const hub = new PermissionHub({});
  const instructionsStore = new PluginInstructionsStore({ baseDir: dir });

  let topicsRef: PluginTopicManager | undefined;
  const sessions = new Map<string, AgentSession>();
  const agentFactory = {
    getOrCreate(id: string): AgentSession {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async (input: RunTurnInput, handlers: AgentStreamHandlers) => {
            handlers.onText?.(`ok:${input.prompt.slice(-20)}`);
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
    gatewayVersion: '4.20.1',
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
        conversation: ctx.conversation ?? 'web#main#caller',
        platform: ctx.platform ?? 'web',
        agent: ctx.agent ?? 'agent-a',
        ...(ctx.topic ? { topic: ctx.topic } : {}),
        ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
      },
    });
    if (!res.ok) {
      throw new Error(`action ${action} failed: ${res.code} ${res.error}`);
    }
    return res.result;
  };

  return {
    supervisor,
    convStore,
    topics: topicsRef!,
    callAction,
    close: async () => {
      await supervisor.stop();
      history.close();
      convStore.flush();
    },
  };
}

describe('Super Agent S17: primary topic recovery across restarts', () => {
  it('reclaims the exact same primary topic across two restarts after changing main agent without operation_conflict', async () => {
    const dir = makeTempDir();
    const projectDir = path.join(dir, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    const webState: FakeWebState = {
      threadTitles: new Map(),
      threadParents: new Map(),
      sent: [],
      threadSeq: 0,
    };

    // 1. First boot with default agent-a.
    const inst1 = await bootS17Instance(dir, projectDir, webState);
    let primaryId = '';
    try {
      await waitUntil(async () => {
        const st = (await inst1.callAction('status')) as { primaryTopic: { topicId: string; agentId: string } | null };
        if (st.primaryTopic?.topicId) {
          primaryId = st.primaryTopic.topicId;
          return true;
        }
        return false;
      }, 15_000, () => 'first boot primaryTopic claimed');

      // Switch main agent from agent-a to agent-b via persisted plugin settings.
      const settingsView = inst1.supervisor.viewSettings('super-agent');
      const upd = await inst1.supervisor.updateSettings('super-agent', {
        revision: settingsView?.revision ?? 0,
        set: { 'roles.main.agent': 'agent-b' },
      });
      expect(upd.ok).toBe(true);
      await waitUntil(async () => {
        const st = (await inst1.callAction('status')) as { primaryTopic: { topicId: string; agentId: string } | null };
        return st.primaryTopic?.topicId === primaryId && st.primaryTopic?.agentId === 'agent-b';
      }, 15_000, () => 'primary switched to agent-b');
    } finally {
      await inst1.close();
    }

    // 2. Restart #1 with the same configDir (real operations DB preserved).
    const inst2 = await bootS17Instance(dir, projectDir, webState);
    try {
      const st2 = (await inst2.callAction('status')) as { primaryTopic: { topicId: string; agentId: string } | null };
      expect(st2.primaryTopic).not.toBeNull();
      expect(st2.primaryTopic?.topicId).toBe(primaryId);
      expect(st2.primaryTopic?.agentId).toBe('agent-b');
      expect(inst2.convStore.listManaged('super-agent').filter((m) => m.record.managed?.role === 'primary')).toHaveLength(1);
    } finally {
      await inst2.close();
    }

    // 3. Restart #2 with the same configDir.
    const inst3 = await bootS17Instance(dir, projectDir, webState);
    try {
      const st3 = (await inst3.callAction('status')) as { primaryTopic: { topicId: string; agentId: string } | null };
      expect(st3.primaryTopic).not.toBeNull();
      expect(st3.primaryTopic?.topicId).toBe(primaryId);
      expect(st3.primaryTopic?.agentId).toBe('agent-b');
      expect(inst3.convStore.listManaged('super-agent').filter((m) => m.record.managed?.role === 'primary')).toHaveLength(1);
    } finally {
      await inst3.close();
    }
  }, 60_000);
});
