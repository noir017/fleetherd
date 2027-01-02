import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { findAgent, parseConfig, type Config } from '../../src/config/schema.js';
import type { AgentFactory, AgentSession } from '../../src/daemon/agent.js';
import { ConversationRegistry } from '../../src/daemon/conversation.js';
import { ConversationStore } from '../../src/daemon/conversation-store.js';
import { PluginScopeGrantManager } from '../../src/daemon/plugins/scope-grants.js';
import type { SessionActionContext } from '../../src/daemon/plugins/session-actions.js';
import { GatewayPluginSupervisor, type GatewayPluginSupervisorConfig } from '../../src/daemon/plugins/supervisor.js';
import {
  PluginTopicManager,
  createSuperAgentWorkSessionAuthorizer,
} from '../../src/daemon/plugins/topics.js';
import { HistoryStore } from '../../src/history/store.js';
import type { PlatformAdapter } from '../../src/platform/adapter.js';
import { ensureIterationPlugin, ensureSuperAgentPlugin } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'dist', 'gateway-plugins');

function ensureBothBundledPlugins(): void {
  ensureSuperAgentPlugin();
  ensureIterationPlugin();
  const goArch = process.arch === 'x64' ? 'amd64' : process.arch;
  const target = `${process.platform}-${goArch}`;
  const iterBin = path.join(BUNDLED_DIR, 'iteration', target, 'bin', 'iteration');
  if (!fs.existsSync(iterBin)) {
    const cleanEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (k.startsWith('FLEETHERD_') || k.startsWith('TALKCODE_')) continue;
      cleanEnv[k] = v;
    }
    cleanEnv.OFFLOAD = '0';
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-plugins.mjs'), '--native'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: cleanEnv,
    });
  }
}

beforeAll(() => {
  ensureBothBundledPlugins();
}, 180_000);

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s05-'));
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

let globalThreadSeq = 0;

function makeFakeWebAdapter(): PlatformAdapter {
  let msgSeq = 0;
  return {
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
    async sendMessage() {
      msgSeq++;
      return { messageId: `m-${msgSeq}` };
    },
    async editMessage() {},
    async sendUrgentPush() {
      return true;
    },
  } as unknown as PlatformAdapter;
}

function makeStubFactory(): AgentFactory {
  const sessions = new Map<string, AgentSession>();
  return {
    getOrCreate(id: string): AgentSession {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async (_prompt: string, cb?: { onText?: (t: string) => void }) => {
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
}

interface ActionAuditEntry {
  plugin: string;
  action: string;
  callerConversation: string;
  callerAgent: string;
  ok: boolean;
}

function createIsolatedS05Gateway(dir: string) {
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'README.md'), '# test project\n');

  const cfg: Config = parseConfig({
    agents: [
      { id: 'main-butler', harness: 'claude', cwd: projectDir },
      { id: 'worker-a', harness: 'codex', cwd: projectDir },
    ],
    routing: { default: 'worker-a' },
    delegation: { confirm: false },
    platforms: {
      web: { type: 'webui', host: '127.0.0.1', port: 18095, token: 'test-token-s05' },
    },
  });

  const adapter = makeFakeWebAdapter();
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const convStore = new ConversationStore(path.join(dir, 'conversations.json'));
  const history = new HistoryStore(path.join(dir, 'history.db'));
  const factory = makeStubFactory();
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
    factory,
    realClock,
    undefined,
    convStore,
    undefined,
    undefined,
    history,
  );

  const isPrivateAgent = (agentId: string): boolean => findAgent(cfg, agentId)?.private === true;
  const dutyPrompts: Array<{ topicId: string; text: string }> = [];
  const executorRuns: Array<{ topicId: string; pluginId: string; text: string; outcome: 'completed' | 'failed' }> = [];
  const actionAudit: ActionAuditEntry[] = [];

  const appendHistory = (key: string, role: 'user' | 'agent' | 'tool', text: string, ts = Date.now()) => {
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
      history.message(sid, { ts, role, kind: role === 'tool' ? 'tool' : 'normal', text });
    }
  };

  let closed = false;
  let topicManagerRef: PluginTopicManager | undefined;
  let turnSeq = 0;

  const supervisor = new GatewayPluginSupervisor({
    configDir: dir,
    bundledDir: BUNDLED_DIR,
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
    createTopics: ({ eventBus, isPluginReady, scopeGrants, validateTools }) => {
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
        sendManagedMessage: async (opts) => {
          appendHistory(opts.key, 'user', opts.text);
          const managed = convStore.managedOf(opts.key);
          const pluginId = managed?.pluginId ?? '';
          tm.onTurnStarted(opts.key);
          if (pluginId === 'super-agent' && managed?.key.startsWith('duty:')) {
            dutyPrompts.push({ topicId: opts.key, text: opts.text });
            const reply = 'Duty batch reviewed.';
            appendHistory(opts.key, 'agent', reply);
            setTimeout(() => {
              if (closed) return;
              turnSeq++;
              tm.onTurnEnded(opts.key, { kind: 'done', text: reply });
            }, 10);
            return 'started';
          }
          // Fake executor for iteration plugin work topics: fail tasks containing "FAIL_ME", complete others.
          const shouldFail = opts.text.includes('FAIL_ME');
          executorRuns.push({
            topicId: opts.key,
            pluginId,
            text: opts.text,
            outcome: shouldFail ? 'failed' : 'completed',
          });
          setTimeout(() => {
            if (closed) return;
            turnSeq++;
            if (shouldFail) {
              appendHistory(opts.key, 'agent', 'Build failed with exit code 1.');
              tm.onTurnEnded(opts.key, {
                kind: 'failed',
                error: new Error('simulated build failure (FAIL_ME)'),
              });
            } else {
              const reply = 'Task completed cleanly.';
              appendHistory(opts.key, 'agent', reply);
              tm.onTurnEnded(opts.key, { kind: 'done', text: reply });
            }
          }, 15);
          return 'started';
        },
        closeManagedSession: () => {},
        replaceManagedSession: async (opts) => ({
          agentId: opts.agentId ?? 'main-butler',
          generation: ++turnSeq,
          sessionId: `sess-${turnSeq}`,
        }),
        isBusy: () => false,
        hasActiveWork: () => false,
        createOrdinaryTopic: (opts) => registry.createOrdinaryTopic(opts),
        resolveTopicTarget: (ref) => registry.resolveTopicTarget(ref),
        readTopicHistory: (key, opts) =>
          history.read(key, { ...(opts.since !== undefined ? { since: opts.since } : {}), limit: opts.limit }),
        deliverToTopic: async ({ key, text }) => {
          appendHistory(key, 'user', text);
          return 'started';
        },
      });
      topicManagerRef = tm;
      return tm;
    },
  });

  const callPlugin = async (
    pluginId: string,
    action: string,
    params: Record<string, unknown> = {},
    caller: { conversation: string; agent: string; topic?: string } = {
      conversation: 'web:main/ordinary-1',
      agent: 'worker-a',
      topic: 'ordinary-1',
    },
  ) => {
    const context: SessionActionContext = {
      conversation: caller.conversation,
      platform: 'web',
      agent: caller.agent,
      ...(caller.topic ? { topic: caller.topic } : {}),
      cwd: projectDir,
    };
    const res = await supervisor.callSessionAction({ pluginId, action, params, context });
    actionAudit.push({
      plugin: pluginId,
      action,
      callerConversation: caller.conversation,
      callerAgent: caller.agent,
      ok: res.ok,
    });
    return res;
  };

  const applyPlugins = async (opts: { superAgent: boolean; iteration: boolean }) => {
    const entries: GatewayPluginSupervisorConfig['plugins'] = [];
    if (opts.superAgent) entries.push({ id: 'super-agent', enabled: true });
    if (opts.iteration) entries.push({ id: 'iteration', enabled: true });
    supervisor.configure({
      agents: cfg.agents,
      platforms: cfg.platforms,
      plugins: entries,
    });
    await supervisor.whenIdle();
    if (opts.superAgent) await waitForRunning(supervisor, 'super-agent');
    if (opts.iteration) await waitForRunning(supervisor, 'iteration');
  };

  const createOrdinaryTopic = async (title: string, firstMsg: string) => {
    const ord = await registry.createOrdinaryTopic({
      platform: 'web',
      channel: 'main',
      agentId: 'worker-a',
      title,
      cwd: projectDir,
    });
    appendHistory(ord.key, 'user', firstMsg);
    return ord.key;
  };

  return {
    projectDir,
    supervisor,
    convStore,
    dutyPrompts,
    executorRuns,
    actionAudit,
    appendHistory,
    createOrdinaryTopic,
    callPlugin,
    applyPlugins,
    getTopicManager: () => topicManagerRef,
    close: async () => {
      closed = true;
      await supervisor.stop();
      history.close();
    },
  };
}

describe('Super Agent S05 — iteration extension & generic source validation', () => {
  it(
    'reads normal, blocked, and failed iterations via normal plugin-call, enforces observe/assist/manage depth, and leaves ordinary agents unaffected',
    async () => {
      const dir = makeTempDir();
      const gw = createIsolatedS05Gateway(dir);
      try {
        await gw.applyPlugins({ superAgent: true, iteration: true });

        // Wait for Super Agent primary topic to be ready.
        let mainTopicId = '';
        await waitUntil(async () => {
          const st = await gw.callPlugin('super-agent', 'status');
          if (!st.ok) return false;
          const primary = (st.result as { primaryTopic?: { topicId?: string } }).primaryTopic;
          if (primary?.topicId) {
            mainTopicId = primary.topicId;
            return true;
          }
          return false;
        });

        const superCaller = { conversation: mainTopicId, agent: 'main-butler', topic: mainTopicId.split('/').pop()! };
        const ordinaryCaller = { conversation: 'web:main/ordinary-1', agent: 'worker-a', topic: 'ordinary-1' };

        // 1. Capability discovery via running gateway (plugin-actions iteration) and zero global MCP tools from super-agent.
        const iterActions = gw.supervisor.listSessionActions(mainTopicId, 'iteration');
        expect(iterActions).toHaveLength(1);
        expect(iterActions[0]!.command).toBe('iterations');
        const iterActionIds = iterActions[0]!.actions.map((a) => a.id);
        expect(iterActionIds).toEqual(
          expect.arrayContaining([
            'manage.view',
            'manage.create',
            'manage.tasks.add',
            'manage.task.edit',
            'manage.task.move',
            'manage.pause',
            'manage.resume',
            'manage.retry',
          ]),
        );
        const mcpToolsBefore = gw.supervisor.listMcpTools(ordinaryCaller.conversation);
        expect(mcpToolsBefore.filter((t) => t.pluginId === 'super-agent')).toHaveLength(0);

        // 2. Create a real iteration with normal (t1), failing (t2), and dependent blocked (t3) tasks.
        const created = await gw.callPlugin(
          'iteration',
          'manage.create',
          {
            title: 'S05 Verification Iteration',
            root: gw.projectDir,
            workspace: 'dir',
            workers: [{ agent: 'worker-a' }],
            verification: 'none',
            acceptance: 'auto',
            planReview: 'auto',
            reworkLimit: 0,
            concurrency: 2,
            tasks: [
              { ref: 'ok', title: 'Normal task', body: 'complete normally' },
              { ref: 'fail', title: 'Failing task', body: 'FAIL_ME trigger error' },
              { ref: 'dep', title: 'Dependent task', body: 'runs after fail', needs: ['fail'] },
            ],
          },
          ordinaryCaller,
        );
        expect(created.ok).toBe(true);
        const iterId = (created.result as { iterationId?: string }).iterationId ?? '';
        expect(iterId).toBeTruthy();

        // Wait until fake executor settles normal task (accepted) and failing task (blocked/failed).
        type ViewTask = {
          id: string;
          title: string;
          phase: string;
          runState?: string;
          waitReason?: string;
          needs?: string[];
        };
        let tasks: ViewTask[] = [];
        await waitUntil(async () => {
          const viewed = await gw.callPlugin('iteration', 'manage.view', { iteration: iterId }, superCaller);
          if (!viewed.ok) return false;
          const body = viewed.result as { tasks?: ViewTask[] };
          tasks = body.tasks ?? [];
          const okTask = tasks.find((t) => t.title === 'Normal task');
          const failTask = tasks.find((t) => t.title === 'Failing task');
          return okTask?.runState === 'collected' && failTask?.waitReason === 'run_failed';
        }, 15_000, () => JSON.stringify(tasks));

        const okTask = tasks.find((t) => t.title === 'Normal task');
        const failTask = tasks.find((t) => t.title === 'Failing task');
        const depTask = tasks.find((t) => t.title === 'Dependent task');
        expect(okTask?.phase).toBe('accept');
        expect(okTask?.runState).toBe('collected');
        expect(failTask?.waitReason).toBe('run_failed');
        expect(failTask?.runState).toBe('failed');
        expect(depTask?.phase).toBe('work');
        expect(depTask?.needs).toContain(failTask?.id); // blocked on failed prerequisite

        // 3. Default depth is assist: view & add allowed; pause/resume denied for Super Agent.
        const defaultPolicy = await gw.callPlugin(
          'super-agent',
          'collab.policy.get',
          { source: 'iteration', targetRef: iterId },
          superCaller,
        );
        expect(defaultPolicy.ok).toBe(true);
        expect((defaultPolicy.result as { effectiveDepth: string }).effectiveDepth).toBe('assist');

        const assistAddCheck = await gw.callPlugin(
          'super-agent',
          'collab.check',
          { source: 'iteration', targetRef: iterId, action: 'manage.tasks.add' },
          superCaller,
        );
        expect((assistAddCheck.result as { allowed: boolean }).allowed).toBe(true);

        const assistPauseCheck = await gw.callPlugin(
          'super-agent',
          'collab.check',
          { source: 'iteration', targetRef: iterId, action: 'manage.pause' },
          superCaller,
        );
        expect((assistPauseCheck.result as { allowed: boolean }).allowed).toBe(false);

        // Super Agent adds a task via normal plugin-call under assist.
        const addedBySuper = await gw.callPlugin(
          'iteration',
          'manage.tasks.add',
          { iteration: iterId, tasks: [{ title: 'Added under assist', body: 'follow up' }] },
          superCaller,
        );
        expect(addedBySuper.ok).toBe(true);

        // 4. Lower to observe: Super Agent is read-only, while ordinary agent is completely unaffected.
        const setObserve = await gw.callPlugin(
          'super-agent',
          'collab.policy.set',
          { source: 'iteration', targetRef: iterId, depth: 'observe', reason: 'read-only check' },
          superCaller,
        );
        expect(setObserve.ok).toBe(true);

        const observeView = await gw.callPlugin(
          'super-agent',
          'collab.check',
          { source: 'iteration', targetRef: iterId, action: 'manage.view' },
          superCaller,
        );
        expect((observeView.result as { allowed: boolean }).allowed).toBe(true);

        const observeAdd = await gw.callPlugin(
          'super-agent',
          'collab.check',
          { source: 'iteration', targetRef: iterId, action: 'manage.tasks.add' },
          superCaller,
        );
        expect((observeAdd.result as { allowed: boolean }).allowed).toBe(false);

        // Ordinary agent can still add tasks directly to the iteration plugin!
        const addedByOrdinary = await gw.callPlugin(
          'iteration',
          'manage.tasks.add',
          { iteration: iterId, tasks: [{ title: 'Added by ordinary agent', body: 'unaffected' }] },
          ordinaryCaller,
        );
        expect(addedByOrdinary.ok).toBe(true);

        // 5. Raise to manage: Super Agent can pause and resume the real iteration.
        const setManage = await gw.callPlugin(
          'super-agent',
          'collab.policy.set',
          { source: 'iteration', targetRef: iterId, depth: 'manage' },
          superCaller,
        );
        expect(setManage.ok).toBe(true);

        const managePauseCheck = await gw.callPlugin(
          'super-agent',
          'collab.check',
          { source: 'iteration', targetRef: iterId, action: 'manage.pause' },
          superCaller,
        );
        expect((managePauseCheck.result as { allowed: boolean }).allowed).toBe(true);

        const paused = await gw.callPlugin('iteration', 'manage.pause', { iteration: iterId }, superCaller);
        expect(paused.ok).toBe(true);
        const viewPaused = await gw.callPlugin('iteration', 'manage.view', { iteration: iterId }, superCaller);
        expect((viewPaused.result as { iteration?: { state?: string } }).iteration?.state).toBe('paused');

        const resumed = await gw.callPlugin('iteration', 'manage.resume', { iteration: iterId }, superCaller);
        expect(resumed.ok).toBe(true);
        const viewResumed = await gw.callPlugin('iteration', 'manage.view', { iteration: iterId }, superCaller);
        expect((viewResumed.result as { iteration?: { state?: string } }).iteration?.state).toBe('running');

        // Independent audit check: callers, action names, and results were recorded distinctly.
        expect(
          gw.actionAudit.some(
            (e) =>
              e.plugin === 'iteration' &&
              e.action === 'manage.tasks.add' &&
              e.callerConversation === ordinaryCaller.conversation &&
              e.callerAgent === 'worker-a' &&
              e.ok,
          ),
        ).toBe(true);
        expect(
          gw.actionAudit.some(
            (e) =>
              e.plugin === 'iteration' &&
              e.action === 'manage.pause' &&
              e.callerConversation === superCaller.conversation &&
              e.callerAgent === 'main-butler' &&
              e.ok,
          ),
        ).toBe(true);
      } finally {
        await gw.close();
      }
    },
    45_000,
  );

  it(
    'invalidates queued out-of-scope actions and duty events when intervention depth is lowered',
    async () => {
      const dir = makeTempDir();
      const gw = createIsolatedS05Gateway(dir);
      try {
        await gw.applyPlugins({ superAgent: true, iteration: false });
        const caller = { conversation: 'web:main/main-1', agent: 'main-butler', topic: 'main-1' };

        // Target iter-a under manage: queue manage.pause (manage), manage.tasks.add (assist), and a manage duty event.
        await gw.callPlugin('super-agent', 'collab.policy.set', {
          source: 'iteration',
          targetRef: 'iter-a',
          depth: 'manage',
        }, caller);

        const qPause = await gw.callPlugin('super-agent', 'collab.action.queue', {
          source: 'iteration',
          targetRef: 'iter-a',
          action: 'manage.pause',
          params: { iteration: 'iter-a' },
          dedupeKey: 'pause-iter-a',
        }, caller);
        expect((qPause.result as { queued: boolean }).queued).toBe(true);
        const pauseId = (qPause.result as { action: { id: number } }).action.id;

        const qAdd = await gw.callPlugin('super-agent', 'collab.action.queue', {
          source: 'iteration',
          targetRef: 'iter-a',
          action: 'manage.tasks.add',
          params: { iteration: 'iter-a', text: 'extra task' },
          dedupeKey: 'add-iter-a',
        }, caller);
        expect((qAdd.result as { queued: boolean }).queued).toBe(true);
        const addId = (qAdd.result as { action: { id: number } }).action.id;

        const ingested = await gw.callPlugin('super-agent', 'source.ingest', {
          source: 'iteration',
          eventId: 'ev-manage-1',
          targetRef: 'iter-a',
          summary: 'needs retry under manage',
          readCmd: 'fleetherd plugin-call iteration manage.view \'{"iteration":"iter-a"}\'',
          actionEntry: 'fleetherd plugin-actions iteration',
          requiredDepth: 'manage',
          wake: false,
        }, caller);
        expect((ingested.result as { queued: boolean }).queued).toBe(true);

        // Lower iter-a from manage -> observe: both queued actions invalidated & duty event dropped.
        const lowered = await gw.callPlugin('super-agent', 'collab.policy.set', {
          source: 'iteration',
          targetRef: 'iter-a',
          depth: 'observe',
          reason: 'user lowered depth',
        }, caller);
        expect(lowered.ok).toBe(true);
        const lowerBody = lowered.result as { invalidatedCount: number; invalidatedDutyEvents: number[] };
        expect(lowerBody.invalidatedCount).toBe(2);
        expect(lowerBody.invalidatedDutyEvents).toHaveLength(1);

        const takePause = await gw.callPlugin('super-agent', 'collab.action.take', { id: pauseId }, caller);
        expect((takePause.result as { allowed: boolean; status: string }).allowed).toBe(false);
        expect((takePause.result as { status: string }).status).toBe('invalidated');

        const takeAdd = await gw.callPlugin('super-agent', 'collab.action.take', { id: addId }, caller);
        expect((takeAdd.result as { allowed: boolean; status: string }).allowed).toBe(false);
        expect((takeAdd.result as { status: string }).status).toBe('invalidated');

        // Verify global default_depth drop via settings hot-reload also invalidates queued actions on targets using global default.
        const setManage = await gw.supervisor.settings().update('super-agent', {
          revision: 0,
          set: { 'collaboration.default_depth': 'manage' },
        });
        expect(setManage.ok).toBe(true);
        const qGlobal = await gw.callPlugin('super-agent', 'collab.action.queue', {
          source: 'iteration',
          targetRef: 'iter-global',
          action: 'manage.retry',
          dedupeKey: 'retry-iter-global',
        }, caller);
        expect((qGlobal.result as { queued: boolean }).queued).toBe(true);
        const globalActId = (qGlobal.result as { action: { id: number } }).action.id;

        const setObserve = await gw.supervisor.settings().update('super-agent', {
          revision: 1,
          set: { 'collaboration.default_depth': 'observe' },
        });
        expect(setObserve.ok).toBe(true);
        const takeGlobal = await gw.callPlugin('super-agent', 'collab.action.take', { id: globalActId }, caller);
        expect((takeGlobal.result as { allowed: boolean; status: string }).allowed).toBe(false);
        expect((takeGlobal.result as { status: string }).status).toBe('invalidated');
      } finally {
        await gw.close();
      }
    },
    30_000,
  );

  it(
    'handles each plugin disabled independently, reports timestamped snapshots when iteration is offline, and keeps ordinary follow-up working',
    async () => {
      const dir = makeTempDir();
      const gw = createIsolatedS05Gateway(dir);
      try {
        await gw.applyPlugins({ superAgent: true, iteration: true });
        const ordinaryCaller = { conversation: 'web:main/ordinary-2', agent: 'worker-a', topic: 'ordinary-2' };

        // Record a timestamped snapshot while iteration is online.
        const snapshotMs = Date.parse('2026-12-30T10:15:00.000Z');
        const snapRec = await gw.callPlugin('super-agent', 'source.snapshot.record', {
          source: 'iteration',
          targetRef: 'iter-offline-test',
          status: 'blocked',
          summary: 'task t2 waiting on build fix',
          readCmd: 'fleetherd plugin-call iteration manage.view \'{"iteration":"iter-offline-test"}\'',
          actionEntry: 'fleetherd plugin-actions iteration',
          capturedAtMs: snapshotMs,
        }, ordinaryCaller);
        expect(snapRec.ok).toBe(true);

        // 1. Disable iteration plugin; Super Agent remains running.
        await gw.applyPlugins({ superAgent: true, iteration: false });

        const iterOfflineCall = await gw.callPlugin('iteration', 'manage.view', {}, ordinaryCaller);
        expect(iterOfflineCall.ok).toBe(false);
        if (!iterOfflineCall.ok) {
          expect(iterOfflineCall.code).toBe('plugin_unavailable');
        }
        expect(gw.supervisor.listSessionActions(ordinaryCaller.conversation, 'iteration')).toHaveLength(0);

        // Super Agent reports unavailability with exact snapshot timestamp, and ordinary follow-up keeps working.
        const fallback = await gw.callPlugin('super-agent', 'source.snapshot.get', {
          source: 'iteration',
          targetRef: 'iter-offline-test',
          available: false,
          unavailableReason: 'plugin_unavailable',
        }, ordinaryCaller);
        expect(fallback.ok).toBe(true);
        const fbBody = fallback.result as {
          available: boolean;
          capturedAtIso: string;
          message: string;
          ordinaryFollowUpUnaffected: boolean;
        };
        expect(fbBody.available).toBe(false);
        expect(fbBody.capturedAtIso).toBe('2026-12-30T10:15:00Z');
        expect(fbBody.message).toContain('unavailable');
        expect(fbBody.message).toContain('2026-12-30T10:15:00Z');
        expect(fbBody.ordinaryFollowUpUnaffected).toBe(true);

        // Ordinary topic patrol continues working while iteration is disabled.
        await gw.createOrdinaryTopic('Ordinary Work', 'Please check deployment status');
        const patrol = await gw.callPlugin('super-agent', 'duty.patrol', {}, ordinaryCaller);
        expect(patrol.ok).toBe(true);
        expect((patrol.result as { queued: number; woke: boolean }).queued).toBeGreaterThanOrEqual(1);
        expect((patrol.result as { woke: boolean }).woke).toBe(true);

        // 2. Re-enable iteration, disable Super Agent; iteration continues working independently.
        await gw.applyPlugins({ superAgent: false, iteration: true });

        const superOffline = await gw.callPlugin('super-agent', 'status', {}, ordinaryCaller);
        expect(superOffline.ok).toBe(false);
        if (!superOffline.ok) {
          expect(superOffline.code).toBe('plugin_unavailable');
        }

        const iterStillRunning = await gw.callPlugin('iteration', 'manage.view', {}, ordinaryCaller);
        expect(iterStillRunning.ok).toBe(true);
        const iterActions = gw.supervisor.listSessionActions(ordinaryCaller.conversation, 'iteration');
        expect(iterActions).toHaveLength(1);
        expect(iterActions[0]!.actions.some((a) => a.id === 'manage.view')).toBe(true);
      } finally {
        await gw.close();
      }
    },
    45_000,
  );

  it(
    'connects a simulated event source into the existing duty queue and loop without adding any global MCP tools',
    async () => {
      const dir = makeTempDir();
      const gw = createIsolatedS05Gateway(dir);
      try {
        await gw.applyPlugins({ superAgent: true, iteration: true });
        const caller = { conversation: 'web:main/ordinary-3', agent: 'worker-a', topic: 'ordinary-3' };

        const toolsBefore = gw.supervisor.listMcpTools(caller.conversation).map((t) => t.name).sort();

        // Connect a brand-new simulated source ("ci-pipeline") with only eventId, targetRef, readCmd, actionEntry.
        const first = await gw.callPlugin('super-agent', 'source.ingest', {
          source: 'ci-pipeline',
          eventId: 'run-9001',
          targetRef: 'pipeline:release-main',
          summary: 'integration suite failed on linux-arm64',
          readCmd: 'ci-cli run view run-9001',
          actionEntry: 'ci-cli run --help',
          payload: { branch: 'main', exitCode: 1 },
        }, caller);
        expect(first.ok).toBe(true);
        const firstRes = first.result as { queued: boolean; created: boolean; drain: { woke: boolean } };
        expect(firstRes.queued).toBe(true);
        expect(firstRes.created).toBe(true);
        expect(firstRes.drain.woke).toBe(true);

        // Duty agent wakes on the existing unified loop with source, targetRef, readCmd, and actionEntry.
        await waitUntil(() => gw.dutyPrompts.some((p) => p.text.includes('ci-pipeline') && p.text.includes('ci-cli run view run-9001')));
        const prompt = gw.dutyPrompts.find((p) => p.text.includes('ci-pipeline'))!.text;
        expect(prompt).toContain('pipeline:release-main');
        expect(prompt).toContain('ci-cli run view run-9001');
        expect(prompt).toContain('ci-cli run --help');

        // Wait for the first duty turn to finish so its turn.ended callback doesn't drain the next queued event before dedupe check.
        await waitUntil(async () => {
          const st = await gw.callPlugin('super-agent', 'duty.status', {}, caller);
          if (!st.ok) return false;
          const body = st.result as { duty?: { busy?: boolean }; queue?: { processing?: number; pending?: number } };
          return body.duty?.busy === false && (body.queue?.processing ?? 1) === 0 && (body.queue?.pending ?? 1) === 0;
        });

        // Duplicate pending event with same (source, eventId) is deduplicated by the existing duty queue.
        const second = await gw.callPlugin('super-agent', 'source.ingest', {
          source: 'ci-pipeline',
          eventId: 'run-9002',
          targetRef: 'pipeline:release-main',
          summary: 'second event',
          readCmd: 'ci-cli run view run-9002',
          actionEntry: 'ci-cli run --help',
          wake: false,
        }, caller);
        const dup = await gw.callPlugin('super-agent', 'source.ingest', {
          source: 'ci-pipeline',
          eventId: 'run-9002',
          targetRef: 'pipeline:release-main',
          summary: 'second event duplicate',
          readCmd: 'ci-cli run view run-9002',
          actionEntry: 'ci-cli run --help',
          wake: false,
        }, caller);
        expect((second.result as { created: boolean }).created).toBe(true);
        expect((dup.result as { created: boolean }).created).toBe(false);

        // Compare global MCP tool list before and after connecting the simulated event source: identical (0 added).
        const toolsAfter = gw.supervisor.listMcpTools(caller.conversation).map((t) => t.name).sort();
        expect(toolsAfter).toEqual(toolsBefore);
      } finally {
        await gw.close();
      }
    },
    45_000,
  );
});
