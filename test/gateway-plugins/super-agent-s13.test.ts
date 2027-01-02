import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { findAgent, parseConfig, type Config } from '../../src/config/schema.js';
import type { ConversationAddress } from '../../src/core/conversation.js';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s13-'));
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

function makeFakeWebAdapter() {
  let msgSeq = 0;
  const posted: Array<{ address: ConversationAddress; text: string; kind?: string }> = [];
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
    async sendUrgentPush() {
      return true;
    },
  } as unknown as PlatformAdapter;
  return { adapter, posted };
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

interface IterTaskView {
  id: string;
  title: string;
  phase: string;
  runState?: string;
  waitReason?: string;
  revision?: number;
  needs?: string[];
}

interface DutyBatchRecord {
  topicId: string;
  text: string;
  inspectedIterations: Array<{ iterationId: string; tasks: IterTaskView[] }>;
  iterationUnavailable: boolean;
  notifyResults: Array<Record<string, unknown>>;
}

function createIsolatedS13Gateway(dir: string) {
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'README.md'), '# s13 test project\n');

  const cfg: Config = parseConfig({
    agents: [
      { id: 'main-butler', harness: 'claude', cwd: projectDir },
      { id: 'worker-a', harness: 'codex', cwd: projectDir },
    ],
    routing: { default: 'worker-a' },
    delegation: { confirm: false },
    platforms: {
      web: { type: 'webui', host: '127.0.0.1', port: 18096, token: 'test-token-s13' },
    },
  });

  const web = makeFakeWebAdapter();
  const platforms = new Map<string, PlatformAdapter>([['web', web.adapter]]);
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
  const dutyBatches: DutyBatchRecord[] = [];
  const primaryNotices: Array<{ topicId: string; text: string; source?: string }> = [];
  let simulatedNowMs = 1_700_000_000_000;
  let stuckRetryOutcome: 'fail' | 'complete' = 'fail';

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
            const batchRec: DutyBatchRecord = {
              topicId: opts.key,
              text: opts.text,
              inspectedIterations: [],
              iterationUnavailable: false,
              notifyResults: [],
            };
            // Simulate duty session following the batch prompt asynchronously.
            void (async () => {
              const dutyCtx: SessionActionContext = {
                conversation: opts.key,
                platform: 'web',
                agent: 'main-butler',
                topic: opts.key.split('/').pop()!,
                cwd: projectDir,
              };
              try {
                if (opts.text.includes('iterations list') && opts.text.includes('manage.view')) {
                  const listRes = await supervisor.callSessionAction({
                    pluginId: 'iteration',
                    action: 'manage.view',
                    params: {},
                    context: dutyCtx,
                  });
                  if (!listRes.ok) {
                    batchRec.iterationUnavailable = true;
                    const noteRes = await supervisor.callSessionAction({
                      pluginId: 'super-agent',
                      action: 'duty.notify',
                      params: {
                        tier: 'normal',
                        alertKey: `ordinary-patrol:${turnSeq}`,
                        summary: 'Iteration plugin unavailable; ordinary patrol handled normally.',
                        nowMs: simulatedNowMs,
                      },
                      context: dutyCtx,
                    });
                    if (noteRes.ok) batchRec.notifyResults.push(noteRes.result as Record<string, unknown>);
                  } else {
                    const listBody = listRes.result as { iterations?: Array<{ id: string; state: string }> };
                    for (const it of listBody.iterations ?? []) {
                      if (it.state !== 'running') continue;
                      const viewRes = await supervisor.callSessionAction({
                        pluginId: 'iteration',
                        action: 'manage.view',
                        params: { iteration: it.id },
                        context: dutyCtx,
                      });
                      if (!viewRes.ok) continue;
                      const tasks = ((viewRes.result as { tasks?: IterTaskView[] }).tasks ?? []);
                      batchRec.inspectedIterations.push({ iterationId: it.id, tasks });
                      for (const tk of tasks) {
                        const isStuck = tk.waitReason === 'run_failed' || tk.waitReason === 'needs_decision' || tk.runState === 'failed';
                        if (!isStuck) continue;
                        const fp = `${tk.phase}:${tk.runState ?? ''}:${tk.waitReason ?? ''}:r${tk.revision ?? 0}`;
                        const notifyRes = await supervisor.callSessionAction({
                          pluginId: 'super-agent',
                          action: 'duty.notify',
                          params: {
                            tier: 'important',
                            alertKey: `iteration:${it.id}:${tk.id}`,
                            stateFingerprint: fp,
                            summary: `Iteration ${it.id} task ${tk.id} (${tk.title}) needs attention: ${tk.waitReason || tk.runState}`,
                            nowMs: simulatedNowMs,
                          },
                          context: dutyCtx,
                        });
                        if (notifyRes.ok) {
                          batchRec.notifyResults.push(notifyRes.result as Record<string, unknown>);
                        }
                      }
                    }
                  }
                }
              } finally {
                dutyBatches.push(batchRec);
                const reply = 'Duty batch reviewed.';
                appendHistory(opts.key, 'agent', reply);
                if (!closed) {
                  turnSeq++;
                  tm.onTurnEnded(opts.key, { kind: 'done', text: reply });
                }
              }
            })();
            return 'started';
          }

          // Fake executor for iteration plugin work topics:
          // - HOLD_ACTIVE stays running (holds concurrency slot so dependent/later tasks stay normally queued).
          // - FAIL_ME fails on initial run (and follows stuckRetryOutcome on subsequent retries).
          if (opts.text.includes('HOLD_ACTIVE')) {
            return 'started';
          }
          const isFailTask = opts.text.includes('FAIL_ME');
          const shouldFail = isFailTask && stuckRetryOutcome === 'fail';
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
        deliverToTopic: async ({ key, text, source }) => {
          appendHistory(key, 'user', text);
          const managed = convStore.managedOf(key);
          if (managed?.pluginId === 'super-agent' && managed.key === 'main') {
            primaryNotices.push({ topicId: key, text, source });
          }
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
    return supervisor.callSessionAction({ pluginId, action, params, context });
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
    dutyBatches,
    posted: web.posted,
    primaryNotices,
    appendHistory,
    createOrdinaryTopic,
    callPlugin,
    applyPlugins,
    getTopicManager: () => topicManagerRef,
    advanceNowMs: (deltaMs: number) => {
      simulatedNowMs += deltaMs;
      return simulatedNowMs;
    },
    currentNowMs: () => simulatedNowMs,
    setStuckRetryOutcome: (outcome: 'fail' | 'complete') => {
      stuckRetryOutcome = outcome;
    },
    close: async () => {
      closed = true;
      await supervisor.stop();
      history.close();
    },
  };
}

describe('Super Agent S13 — iteration check during patrol', () => {
  it(
    'checks stuck and queued iteration tasks via manage.view during patrol_delta, reports only stuck task to primary, deduplicates unchanged state across batches, and re-reports on state change',
    async () => {
      const dir = makeTempDir();
      const gw = createIsolatedS13Gateway(dir);
      try {
        // Create ordinary topic BEFORE starting super-agent so initDuty seeds its baseline with zero model calls.
        const ordTopic = await gw.createOrdinaryTopic('Ordinary work', 'initial message');
        await gw.applyPlugins({ superAgent: true, iteration: true });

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

        // Create a real iteration with:
        // 1) a stuck/failing task (FAIL_ME -> run_failed),
        // 2) an active running task (HOLD_ACTIVE -> stays working, occupying concurrency=1),
        // 3) a normally queued task waiting on the active task.
        const created = await gw.callPlugin(
          'iteration',
          'manage.create',
          {
            title: 'S13 Patrol Iteration',
            root: gw.projectDir,
            workspace: 'dir',
            workers: [{ agent: 'worker-a' }],
            verification: 'none',
            acceptance: 'all',
            planReview: 'auto',
            reworkLimit: 0,
            concurrency: 1,
            tasks: [
              { ref: 'stuck', title: 'Stuck task', body: 'FAIL_ME trigger error' },
              { ref: 'active', title: 'Active running task', body: 'HOLD_ACTIVE stays in progress' },
              { ref: 'queued', title: 'Queued normal task', body: 'runs after active', needs: ['active'] },
            ],
          },
          ordinaryCaller,
        );
        expect(created.ok).toBe(true);
        const iterId = (created.result as { iterationId?: string }).iterationId ?? '';
        expect(iterId).toBeTruthy();

        let stuckTaskId = '';
        let lastTasks: IterTaskView[] = [];
        await waitUntil(
          async () => {
            const viewed = await gw.callPlugin('iteration', 'manage.view', { iteration: iterId }, superCaller);
            if (!viewed.ok) return false;
            lastTasks = ((viewed.result as { tasks?: IterTaskView[] }).tasks ?? []);
            const stuck = lastTasks.find((t) => t.title === 'Stuck task');
            const active = lastTasks.find((t) => t.title === 'Active running task');
            const queued = lastTasks.find((t) => t.title === 'Queued normal task');
            if (stuck?.waitReason === 'run_failed' && active?.runState === 'working' && queued && !queued.waitReason) {
              stuckTaskId = stuck.id;
              return true;
            }
            return false;
          },
          15_000,
          () => JSON.stringify(lastTasks),
        );

        // Batch 1: ordinary topic gets a new message -> patrol_delta wakes duty session.
        gw.appendHistory(ordTopic, 'agent', 'Ordinary topic progress update #1');
        const p1 = await gw.callPlugin('super-agent', 'duty.patrol', { nowMs: gw.currentNowMs() }, superCaller);
        expect(p1.ok).toBe(true);
        expect((p1.result as { queued: number; woke: boolean }).woke).toBe(true);

        await waitUntil(() => gw.dutyBatches.length >= 1);
        const b1 = gw.dutyBatches[0]!;
        expect(b1.text).toContain('iterations list');
        expect(b1.text).toContain('iterations view <id>');
        expect(b1.text).toContain('manage.view');
        expect(b1.inspectedIterations).toHaveLength(1);
        const b1Tasks = b1.inspectedIterations[0]!.tasks;
        expect(b1Tasks.find((t) => t.title === 'Stuck task')?.waitReason).toBe('run_failed');
        expect(b1Tasks.find((t) => t.title === 'Queued normal task')?.waitReason ?? '').toBe('');
        expect(b1.notifyResults).toHaveLength(1);
        expect(b1.notifyResults[0]!.delivered).toBe(true);
        expect(b1.notifyResults[0]!.merged).toBe(false);
        const primaryPosted = () => gw.primaryNotices.filter((m) => m.source === 'super-agent:duty');
        expect(primaryPosted()).toHaveLength(1);
        expect(primaryPosted()[0]!.text).toContain(iterId);
        expect(primaryPosted()[0]!.text).toContain('Stuck task');
        expect(primaryPosted()[0]!.text).not.toContain('Queued normal task');

        // Batch 2 (3 hours later, beyond merge window): stuck task state is UNCHANGED -> must NOT re-report.
        gw.advanceNowMs(3 * 60 * 60_000);
        gw.appendHistory(ordTopic, 'agent', 'Ordinary topic progress update #2');
        await waitUntil(async () => {
          const st = await gw.callPlugin('super-agent', 'duty.status', {}, superCaller);
          return st.ok && (st.result as { duty?: { busy?: boolean } }).duty?.busy === false;
        });
        const p2 = await gw.callPlugin('super-agent', 'duty.patrol', { nowMs: gw.currentNowMs() }, superCaller);
        expect(p2.ok).toBe(true);
        expect((p2.result as { woke: boolean }).woke).toBe(true);

        await waitUntil(() => gw.dutyBatches.length >= 2);
        const b2 = gw.dutyBatches[1]!;
        expect(b2.notifyResults).toHaveLength(1);
        expect(b2.notifyResults[0]!.delivered).toBe(false);
        expect(b2.notifyResults[0]!.merged).toBe(true);
        expect(b2.notifyResults[0]!.unchanged).toBe(true);
        expect(primaryPosted()).toHaveLength(1);

        // Now change the stuck task's state by retrying it and letting it reach human_accept (different phase & waitReason).
        gw.setStuckRetryOutcome('complete');
        const retried = await gw.callPlugin(
          'iteration',
          'manage.retry',
          { iteration: iterId, task: stuckTaskId },
          ordinaryCaller,
        );
        expect(retried.ok).toBe(true);

        // Wait for stuck task's state to change (either revision increments or it reaches human_accept once slot frees,
        // or pause/resume not needed if we wait for revision change on retry).
        await waitUntil(async () => {
          const viewed = await gw.callPlugin('iteration', 'manage.view', { iteration: iterId }, superCaller);
          if (!viewed.ok) return false;
          const tasks = ((viewed.result as { tasks?: IterTaskView[] }).tasks ?? []);
          const tk = tasks.find((t) => t.id === stuckTaskId);
          return tk !== undefined && tk.waitReason !== 'run_failed';
        }, 10_000);

        // Complete the active task so the retried task can run and land in human_accept (a new attention state).
        const viewAfterRetry = await gw.callPlugin('iteration', 'manage.view', { iteration: iterId }, superCaller);
        const activeTask = ((viewAfterRetry.result as { tasks?: Array<IterTaskView & { workTopicId?: string }> }).tasks ?? [])
          .find((t) => t.title === 'Active running task');
        if (activeTask?.workTopicId) {
          gw.getTopicManager()?.onTurnEnded(activeTask.workTopicId, { kind: 'done', text: 'active finished' });
        }
        await waitUntil(
          async () => {
            const viewed = await gw.callPlugin('iteration', 'manage.view', { iteration: iterId }, superCaller);
            if (!viewed.ok) return false;
            lastTasks = ((viewed.result as { tasks?: IterTaskView[] }).tasks ?? []);
            const tk = lastTasks.find((t) => t.id === stuckTaskId);
            return tk?.waitReason === 'needs_decision';
          },
          5_000,
          () => JSON.stringify(lastTasks),
        );

        // Batch 3 (5 minutes after Batch 2 — even within merge window!): state CHANGED -> MUST report again.
        gw.advanceNowMs(5 * 60_000);
        gw.appendHistory(ordTopic, 'agent', 'Ordinary topic progress update #3');
        await waitUntil(async () => {
          const st = await gw.callPlugin('super-agent', 'duty.status', {}, superCaller);
          return st.ok && (st.result as { duty?: { busy?: boolean } }).duty?.busy === false;
        });
        const p3 = await gw.callPlugin('super-agent', 'duty.patrol', { nowMs: gw.currentNowMs() }, superCaller);
        expect(p3.ok).toBe(true);
        expect((p3.result as { woke: boolean }).woke).toBe(true);

        await waitUntil(() => gw.dutyBatches.length >= 3);
        const b3 = gw.dutyBatches[2]!;
        const stuckNotify = b3.notifyResults.find(
          (r) => r.alertKey === `iteration:${iterId}:${stuckTaskId}`,
        );
        expect(stuckNotify).toBeDefined();
        expect(stuckNotify!.delivered).toBe(true);
        expect(stuckNotify!.merged).toBe(false);
        expect(primaryPosted().filter((n) => n.text.includes(stuckTaskId))).toHaveLength(2);
      } finally {
        await gw.close();
      }
    },
    45_000,
  );

  it(
    'handles disabled iteration plugin gracefully while still patrolling ordinary topics, and makes zero model calls on empty patrol',
    async () => {
      const dir = makeTempDir();
      const gw = createIsolatedS13Gateway(dir);
      try {
        // Create ordinary topic BEFORE starting super-agent so baseline is seeded at startup.
        const ordTopic = await gw.createOrdinaryTopic('Ordinary without iteration', 'baseline message');
        // Start super-agent WITHOUT iteration plugin enabled.
        await gw.applyPlugins({ superAgent: true, iteration: false });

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

        // Empty patrol -> zero model calls.
        const emptyPatrol = await gw.callPlugin('super-agent', 'duty.patrol', { nowMs: gw.currentNowMs() }, superCaller);
        expect(emptyPatrol.ok).toBe(true);
        expect((emptyPatrol.result as { queued: number; woke: boolean }).queued).toBe(0);
        expect((emptyPatrol.result as { woke: boolean }).woke).toBe(false);
        expect(gw.dutyBatches).toHaveLength(0);

        // Ordinary topic gets a new message -> duty wakes up, detects iteration plugin unavailable, still handles ordinary topic.
        gw.appendHistory(ordTopic, 'agent', 'New ordinary update while iteration plugin is disabled');
        const activePatrol = await gw.callPlugin('super-agent', 'duty.patrol', { nowMs: gw.currentNowMs() }, superCaller);
        expect(activePatrol.ok).toBe(true);
        expect((activePatrol.result as { woke: boolean }).woke).toBe(true);

        await waitUntil(() => gw.dutyBatches.length >= 1);
        expect(gw.dutyBatches[0]!.iterationUnavailable).toBe(true);
        expect(gw.dutyBatches[0]!.notifyResults).toHaveLength(1);
        expect(gw.dutyBatches[0]!.notifyResults[0]!.ledgerOnly).toBe(true);

        // Wait for duty to finish, then run another empty patrol -> still zero additional model calls.
        await waitUntil(async () => {
          const st = await gw.callPlugin('super-agent', 'duty.status', {}, superCaller);
          return st.ok && (st.result as { duty?: { busy?: boolean } }).duty?.busy === false;
        });
        const emptyPatrol2 = await gw.callPlugin('super-agent', 'duty.patrol', { nowMs: gw.currentNowMs() }, superCaller);
        expect(emptyPatrol2.ok).toBe(true);
        expect((emptyPatrol2.result as { queued: number; woke: boolean }).queued).toBe(0);
        expect((emptyPatrol2.result as { woke: boolean }).woke).toBe(false);
        expect(gw.dutyBatches).toHaveLength(1);
      } finally {
        await gw.close();
      }
    },
    30_000,
  );
});
