import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parseConfig, type Config } from '../../src/config/schema.js';
import type { ConversationAddress } from '../../src/core/conversation.js';
import { ConversationRegistry } from '../../src/daemon/conversation.js';
import { ConversationStore } from '../../src/daemon/conversation-store.js';
import { CrossSessionGuard } from '../../src/daemon/cross-session.js';
import type { AgentFactory, AgentSession } from '../../src/daemon/agent.js';
import { defineCapabilityMethod, PluginCapabilityRegistry } from '../../src/daemon/plugins/capabilities.js';
import { PluginOperationLedger } from '../../src/daemon/plugins/operations.js';
import { registerUiEntriesCapability } from '../../src/daemon/plugins/entries.js';
import { PluginEventBus } from '../../src/daemon/plugins/events.js';
import {
  PluginInstructionsStore,
  registerInstructionsManageCapability,
} from '../../src/daemon/plugins/instructions.js';
import { registerSessionsActionsCapability } from '../../src/daemon/plugins/session-actions.js';
import { GatewayPluginSupervisor, type GatewayPluginSupervisorConfig } from '../../src/daemon/plugins/supervisor.js';
import { PluginTopicManager, registerTopicsManageCapability } from '../../src/daemon/plugins/topics.js';
import { HistoryStore } from '../../src/history/store.js';
import { NATIVE_TOOLS } from '../../src/ipc/tools.js';
import type { PlatformAdapter } from '../../src/platform/adapter.js';
import { ensureSuperAgentPlugin } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'dist', 'gateway-plugins');

beforeAll(() => {
  ensureSuperAgentPlugin();
}, 120_000);

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s02-'));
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
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for plugin ${pluginId} to reach running`);
}

function makeFakeWebAdapter() {
  let threadSeq = 0;
  let msgSeq = 0;
  const posted: Array<{ address: ConversationAddress; text: string; kind?: string }> = [];
  const createdThreads: Array<{ title: string; address: ConversationAddress }> = [];
  const adapter: PlatformAdapter = {
    name: 'web',
    capabilities: { edit: true, delete: false, thread: true, buttons: true, attachments: false, maxMessageLength: 16_000 },
    async start() {},
    async stop() {},
    onMessage() {},
    async createThread(_origin, name) {
      threadSeq++;
      const address: ConversationAddress = { channel: 'main', thread: `th-${threadSeq}` };
      createdThreads.push({ title: name, address });
      return { address };
    },
    async sendMessage(address, text, opts) {
      msgSeq++;
      posted.push({ address, text, kind: opts?.kind });
      return { messageId: `m-${msgSeq}` };
    },
    async editMessage() {},
  };
  return { adapter, posted, createdThreads };
}

function makeStubFactory(): AgentFactory {
  const sessions = new Map<string, AgentSession>();
  return {
    getOrCreate(id: string): AgentSession {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async () => {},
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

describe('Super Agent S02 end-to-end (ordinary delegation, focus follow-up, incremental cursor, shared menu)', () => {
  it('delegates with manual defaults, enforces idempotency, follows incrementally without tool logs, reports once, shares menu entry, and keeps ordinary topic usable after plugin stop', async () => {
    const dir = makeTempDir();
    const defaultServerRoot = path.join(dir, 'default-server-root');
    const mainAgentRoot = path.join(dir, 'main-agent-root');
    const remoteAgentRoot = path.join(dir, 'remote-server-root');
    fs.mkdirSync(defaultServerRoot, { recursive: true });
    fs.mkdirSync(path.join(defaultServerRoot, 'alpha-repo'), { recursive: true });
    fs.mkdirSync(mainAgentRoot, { recursive: true });
    fs.mkdirSync(remoteAgentRoot, { recursive: true });

    // Main Agent ("main-butler") != ordinary default Agent ("default-worker").
    // Also verify WebUI manual routing parity: `when.chat: 'private'` (kind: 'direct') selects
    // "default-worker" over the group fallback "group-fallback".
    const cfg: Config = parseConfig({
      hosts: {
        buildbox: { ssh: 'buildbox' },
      },
      agents: [
        { id: 'main-butler', harness: 'claude', cwd: mainAgentRoot },
        { id: 'group-fallback', harness: 'codex', cwd: dir },
        { id: 'default-worker', harness: 'codex', cwd: defaultServerRoot },
        { id: 'remote-worker', harness: 'codex', host: 'buildbox', cwd: remoteAgentRoot },
        { id: 'private-vault', harness: 'gemini', cwd: dir, private: true },
      ],
      routing: {
        default: 'group-fallback',
        pipeline: [{ when: { chat: 'private' }, use: { agent: 'default-worker' } }],
      },
      platforms: {
        web: { type: 'webui', host: '127.0.0.1', port: 18080, token: 'test-token-for-s02' },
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
    const registry = new ConversationRegistry(
      cfg,
      platforms,
      makeStubFactory(),
      clock,
      undefined,
      convStore,
      undefined,
      undefined,
      history
    );

    const externalThreads = new Set<string>(['th-ext']);
    const iterThreads = new Set<string>(['th-iter']);
    let simulatedBg = 0;
    const toldMainAgent: string[] = [];
    let failNextReportDelivery = false;

    const topicManager = new PluginTopicManager({
      store: convStore,
      eventBus,
      isPluginReady: () => true,
      platforms,
      defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
      conversationKeyForMessage: (msg) => registry.conversationKeyForMessage(msg),
      openManagedTopic: (opts) => registry.openManagedTopic(opts),
      sendManagedMessage: (opts) => registry.sendManagedMessage(opts),
      closeManagedSession: (key) => registry.closeManagedSession(key),
      isBusy: (key) => registry.isBusy(key),
      backgroundTasks: (key) => simulatedBg || registry.backgroundLeft(key) || 0,
      isWaitingForHuman: () => false,
      readTurnFromHistory: (key, turnSeq) => history.turnReply(key, turnSeq ?? 'last'),
      createOrdinaryTopic: (opts) => registry.createOrdinaryTopic(opts),
      resolveTopicTarget: (ref) => registry.resolveTopicTarget(ref),
      readTopicHistory: (key, opts) => {
        try {
          return history.read(key, {
            ...(opts.since !== undefined ? { since: opts.since } : {}),
            limit: opts.limit,
          });
        } catch {
          return undefined;
        }
      },
      deliverToTopic: async (opts) => {
        if (failNextReportDelivery && opts.source === 'super-agent:follow') {
          failNextReportDelivery = false;
          throw new Error('transient delivery failure');
        }
        toldMainAgent.push(opts.text);
        return registry.deliverToTopic(opts);
      },
      isExternalTopic: (_p, a) => externalThreads.has(a.thread ?? ''),
      isIterationTopic: (_p, a) => iterThreads.has(a.thread ?? ''),
      checkCrossSession: (s, t) => guard.check(s, t),
      recordCrossSession: (s, t) => guard.record(s, t),
    });

    const instructionsStore = new PluginInstructionsStore({ baseDir: dir });
    const operationLedger = new PluginOperationLedger({ dbPath: path.join(dir, 'operations.db') });
    const capRegistry = new PluginCapabilityRegistry({ operations: operationLedger });
    registerSessionsActionsCapability(capRegistry);
    registerInstructionsManageCapability(capRegistry, instructionsStore);
    registerTopicsManageCapability(capRegistry, topicManager);
    capRegistry.register({
      name: 'agents.health',
      methods: {
        'agents.health': defineCapabilityMethod({
          paramsSchema: z.object({}).passthrough(),
          handler: () => ({
            agents: [
              { agentId: 'main-butler', availability: 'available', activeTurns: 0 },
              { agentId: 'default-worker', availability: 'available', activeTurns: 0 },
              { agentId: 'remote-worker', availability: 'available', activeTurns: 0 },
            ],
          }),
        }),
      },
    });

    const baselineNativeTools = [...NATIVE_TOOLS];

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
          },
        },
      ],
    };
    const supervisor = new GatewayPluginSupervisor({
      configDir: dir,
      bundledDir: BUNDLED_DIR,
      registry: capRegistry,
      instructionsStore,
      operationLedger,
    });
    registerUiEntriesCapability(capRegistry, supervisor.entries());

    supervisor.configure(supervisorCfg);
    await supervisor.whenIdle();
    try {
      await waitForRunning(supervisor, 'super-agent');

      // 0. Zero new global MCP tools for ordinary sessions.
      expect([...NATIVE_TOOLS]).toEqual(baselineNativeTools);
      expect(supervisor.listMcpTools('web:main/conv-user')).toEqual([]);

      const callAction = (
        action: string,
        params: Record<string, unknown>,
        topic = 'web:main/th-1'
      ): Promise<unknown> =>
        supervisor.callSessionAction({
          pluginId: 'super-agent',
          action,
          params,
          context: { conversation: 'web:t:main:th-1', platform: 'web', topic, agent: 'main-butler', turn: 1 },
        }).then((r) => {
          if (!r.ok) throw new Error(`session action ${action} failed: ${r.error}`);
          return r.result;
        });

      // The settings are read and the topic made after the plugin says it is ready.
      const status = await vi.waitFor(
        async () => {
          const now = (await callAction('status', {})) as {
            primaryTopic?: { topicId: string };
            roles: { main: { agent: string } };
          };
          expect(now.primaryTopic?.topicId).toBeTruthy();
          return now;
        },
        { timeout: 15_000 }
      );
      expect(status.roles.main.agent).toBe('main-butler');
      const primaryTopicId = status.primaryTopic?.topicId;
      expect(primaryTopicId).toBeTruthy();

      // 1. Compare manual ordinary topic creation vs delegated ordinary topic creation:
      //    main Agent ("main-butler") != ordinary default Agent ("default-worker").
      const manualTopic = await registry.createOrdinaryTopic({
        platform: 'web',
        channel: 'main',
        project: 'alpha-repo',
        title: 'Manual comparison',
      });
      const verbatimTask = 'Fix retry jitter in alpha-repo and summarize the root cause.';
      const delegated = (await callAction(
        'tasks.delegate',
        {
          requestId: 'req-s02-1',
          workId: 'work-s02-1',
          project: 'alpha-repo',
          title: 'Fix retry jitter',
          task: verbatimTask,
          sourceTopicId: primaryTopicId,
        },
        primaryTopicId!
      )) as {
        deduplicated: boolean;
        topicId: string;
        link: string;
        topic: { agentId: string; cwd: string; conversationKey: string; thread: string };
        watch: { topicId: string; level: string; status: string; lastMessageId: number };
      };

      expect(delegated.deduplicated).toBe(false);
      // Matches manual ordinary topic defaults (default-worker, NOT main-butler) and default server cwd + project.
      expect(delegated.topic.agentId).toBe(manualTopic.agentId);
      expect(delegated.topic.agentId).toBe('default-worker');
      expect(delegated.topic.cwd).toBe(manualTopic.cwd);
      expect(delegated.topic.cwd).toBe(path.join(defaultServerRoot, 'alpha-repo'));
      expect(delegated.link).toBe(`?t=${delegated.topic.thread}`);
      // Not plugin-managed (ordinary topic).
      expect(convStore.recordOf(delegated.topic.conversationKey)?.managed).toBeUndefined();
      // Verbatim task text delivered with explicit source + workId.
      const dispatchMsg = posted.find(
        (m) => m.address.thread === delegated.topic.thread && m.kind === 'dispatch'
      );
      expect(dispatchMsg?.text).toContain(verbatimTask);
      expect(dispatchMsg?.text).toContain('super-agent:main');
      expect(dispatchMsg?.text).toContain('work-s02-1');
      // Auto-added to focus follow-up.
      expect(delegated.watch.level).toBe('focus');
      expect(delegated.watch.status).toBe('active');

      // 2. Explicit agent/host/cwd override takes priority.
      const overridden = (await callAction(
        'tasks.delegate',
        {
          requestId: 'req-s02-2',
          host: 'buildbox',
          cwd: '/custom/override/path',
          task: 'Build release artifact on buildbox',
          sourceTopicId: primaryTopicId,
        },
        primaryTopicId!
      )) as { topic: { agentId: string; cwd: string; host?: string } };
      expect(overridden.topic.agentId).toBe('remote-worker');
      expect(overridden.topic.cwd).toBe('/custom/override/path');

      // 3. Duplicate request with same requestId/workId does NOT create a second topic or dispatch twice.
      const postedCountBeforeDup = posted.length;
      const dupDelegate = (await callAction(
        'tasks.delegate',
        {
          requestId: 'req-s02-1',
          workId: 'work-s02-1',
          project: 'alpha-repo',
          task: verbatimTask,
          sourceTopicId: primaryTopicId,
        },
        primaryTopicId!
      )) as { deduplicated: boolean; topicId: string };
      expect(dupDelegate.deduplicated).toBe(true);
      expect(dupDelegate.topicId).toBe(delegated.topicId);
      expect(posted.length).toBe(postedCountBeforeDup);

      // 4. Shared chat & WebUI topic-menu entry for existing topic follow-up.
      const menuAdd = await supervisor.entries().invokeAction({
        plugin: 'super-agent',
        entry: 'watch-toggle',
        conversation: manualTopic.key,
        topic: manualTopic.topicId,
      });
      expect(menuAdd.ok).toBe(true);
      if (menuAdd.ok) {
        expect(menuAdd.message).toMatch(/Added focus follow-up/i);
      }

      const getViaChat = (await callAction(
        'watch.get',
        { topicId: manualTopic.topicId },
        primaryTopicId!
      )) as { found: boolean; watch: { status: string; level: string } };
      expect(getViaChat.found).toBe(true);
      expect(getViaChat.watch.status).toBe('active');

      // Toggle off from chat -> reflected in menu & store.
      const chatRemove = (await callAction(
        'watch.remove',
        { topicId: manualTopic.topicId },
        primaryTopicId!
      )) as { watching: boolean; removed: boolean };
      expect(chatRemove.watching).toBe(false);
      expect(chatRemove.removed).toBe(true);

      // 5. Incremental reading by message ID: intermediate progress, tool logs, failure, final report, duplicate check.
      const execKey = delegated.topic.conversationKey;
      for (let i = 0; i < 250 && registry.isBusy(execKey); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const execMeta = {
        key: execKey,
        platform: 'web',
        title: 'Fix retry jitter',
        agent: 'default-worker',
        host: '',
        cwd: delegated.topic.cwd,
        kind: 'normal' as const,
        at: 1_700_000_000_000,
      };
      const execSid = history.session(execMeta)!;

      // Turn 1: tool call + intermediate progress reply.
      const turn1 = history.startTurn(execSid, { agent: 'default-worker', generation: 0, trigger: 'person', at: 1_700_000_000_000 });
      history.message(execSid, { ts: 1_700_000_000_100, role: 'tool', kind: 'normal', text: 'bash: go test ./...', turn: turn1 });
      history.message(execSid, { ts: 1_700_000_000_200, role: 'agent', kind: 'normal', text: '正在排查重试抖动原因，稍等我确认。', turn: turn1 });
      history.endTurn(turn1, { outcome: 'done', at: 1_700_000_000_300 });

      const check1 = (await callAction(
        'watch.check',
        { topicId: delegated.topicId },
        primaryTopicId!
      )) as {
        state: string;
        previousMessageId: number;
        nextMessageId: number;
        newMessages: Array<{ role: string; text: string }>;
        includedTools: boolean;
        reported: boolean;
        unwatched: boolean;
      };
      expect(check1.state).toBe('in_progress');
      expect(check1.includedTools).toBe(false);
      expect(check1.newMessages.some((m) => m.role === 'tool')).toBe(false);
      expect(check1.newMessages).toHaveLength(1);
      expect(check1.nextMessageId).toBeGreaterThan(check1.previousMessageId);
      expect(check1.reported).toBe(false);
      expect(check1.unwatched).toBe(false);

      // Turn 2: simulated failure does not count as completed.
      const turn2 = history.startTurn(execSid, { agent: 'default-worker', generation: 0, trigger: 'person', at: 1_700_000_001_000 });
      history.endTurn(turn2, { outcome: 'failed', detail: 'transient network error', at: 1_700_000_001_100 });
      const checkFail = (await callAction(
        'watch.check',
        { topicId: delegated.topicId },
        primaryTopicId!
      )) as { state: string; nextMessageId: number; reported: boolean };
      expect(checkFail.state).toBe('failed');
      expect(checkFail.nextMessageId).toBe(check1.nextMessageId);
      expect(checkFail.reported).toBe(false);

      // Turn 3: final report while busy=true still does NOT count as completed.
      const turn3 = history.startTurn(execSid, { agent: 'default-worker', generation: 0, trigger: 'person', at: 1_700_000_002_000 });
      history.message(execSid, { ts: 1_700_000_002_100, role: 'tool', kind: 'normal', text: 'edit: retry.ts', turn: turn3 });
      history.message(execSid, { ts: 1_700_000_002_200, role: 'agent', kind: 'normal', text: '已完成修复：改用满抖动退避并通过单元测试。', turn: turn3 });
      history.endTurn(turn3, { outcome: 'done', at: 1_700_000_002_300 });

      simulatedBg = 1;
      const checkBusy = (await callAction(
        'watch.check',
        { topicId: delegated.topicId },
        primaryTopicId!
      )) as { state: string; reported: boolean; nextMessageId: number };
      expect(checkBusy.state).toBe('running');
      expect(checkBusy.reported).toBe(false);
      // Cursor must NOT advance past unsettled messages while running/backgroundTasks > 0.
      expect(checkBusy.nextMessageId).toBe(checkFail.nextMessageId);
      simulatedBg = 0;

      // Transient delivery failure must NOT mark the watch completed or advance the cursor.
      failNextReportDelivery = true;
      await expect(
        callAction('watch.check', { topicId: delegated.topicId }, primaryTopicId!)
      ).rejects.toThrow(/transient delivery failure/i);
      const afterDeliveryFail = (await callAction(
        'watch.get',
        { topicId: delegated.topicId },
        primaryTopicId!
      )) as { found: boolean; watch: { status: string; lastMessageId: number } };
      expect(afterDeliveryFail.found).toBe(true);
      expect(afterDeliveryFail.watch.status).toBe('active');
      expect(afterDeliveryFail.watch.lastMessageId).toBe(checkFail.nextMessageId);

      // Now retry watch.check with NO new messages: turn 3's final report is still read and reported once.
      const reportsBefore = posted.filter((m) => m.text.includes('Task completed:')).length;
      const checkDone = (await callAction(
        'watch.check',
        { topicId: delegated.topicId },
        primaryTopicId!
      )) as {
        state: string;
        previousMessageId: number;
        nextMessageId: number;
        reported: boolean;
        unwatched: boolean;
        watch: { status: string };
      };
      expect(checkDone.state).toBe('completed');
      expect(checkDone.nextMessageId).toBeGreaterThan(checkDone.previousMessageId);
      expect(checkDone.reported).toBe(true);
      expect(checkDone.unwatched).toBe(true);
      expect(checkDone.watch.status).toBe('completed');
      const reportsAfterFirst = posted.filter((m) => m.text.includes('Task completed:')).length;
      expect(reportsAfterFirst).toBe(reportsBefore + 1);
      // The main agent is given the whole report; the page shows one line, and then what the agent makes of it.
      expect(toldMainAgent.some((t) => t.includes('已完成修复：改用满抖动退避并通过单元测试。'))).toBe(true);
      expect(posted.some((m) => m.text.includes('已完成修复：改用满抖动退避并通过单元测试。'))).toBe(false);

      // WorkRecord Meta written during delegation must be preserved after completion update.
      const workAfter = (await callAction(
        'records.get',
        { id: 'work-s02-1' },
        primaryTopicId!
      )) as { found: boolean; record: { status: string; meta: Record<string, unknown> } };
      expect(workAfter.found).toBe(true);
      expect(workAfter.record.status).toBe('completed');
      expect(workAfter.record.meta.link).toBe(delegated.link);
      expect(workAfter.record.meta.conversationKey).toBe(delegated.topic.conversationKey);
      expect(workAfter.record.meta.agentId).toBe('default-worker');
      expect(workAfter.record.meta.cwd).toBe(path.join(defaultServerRoot, 'alpha-repo'));
      expect(workAfter.record.meta.requestId).toBe('req-s02-1');

      // Duplicate check does NOT report a second time.
      const checkDup = (await callAction(
        'watch.check',
        { topicId: delegated.topicId },
        primaryTopicId!
      )) as { reported: boolean; alreadyReported: boolean };
      expect(checkDup.reported).toBe(false);
      expect(checkDup.alreadyReported).toBe(true);
      expect(posted.filter((m) => m.text.includes('Task completed:')).length).toBe(reportsAfterFirst);

      // 6. Cross-session delivery carries explicit source + workId and queues cleanly.
      const deliveredMsg = (await callAction(
        'messages.deliver',
        {
          operationId: 'msg-s02-1',
          topicId: delegated.topicId,
          text: 'Please double-check edge case X.',
          source: 'super-agent:duty',
          sourceTopicId: primaryTopicId,
          workId: 'work-s02-1',
        },
        primaryTopicId!
      )) as { status: string; source: string; workId: string };
      expect(['started', 'queued']).toContain(deliveredMsg.status);
      expect(deliveredMsg.source).toBe('super-agent:duty');
      expect(deliveredMsg.workId).toBe('work-s02-1');

      // 7. Stop / disable super-agent plugin: the delegated ordinary topic remains intact and usable.
      await supervisor.stop();
      const targetAfterStop = registry.resolveTopicTarget(delegated.topicId);
      expect(targetAfterStop).toBeDefined();
      expect(targetAfterStop?.agentId).toBe('default-worker');
      expect(targetAfterStop?.cwd).toBe(path.join(defaultServerRoot, 'alpha-repo'));
      expect(convStore.recordOf(delegated.topic.conversationKey)?.managed).toBeUndefined();
      // Can still deliver directly to the ordinary topic after plugin shutdown.
      const postStopStatus = await registry.deliverToTopic({
        key: targetAfterStop!.key,
        platform: targetAfterStop!.platform,
        address: targetAfterStop!.address,
        text: 'Human follow-up after plugin disabled',
        source: 'user',
      });
      expect(['started', 'queued']).toContain(postStopStatus);
    } finally {
      await supervisor.stop();
      history.close();
    }
  }, 60_000);
});
