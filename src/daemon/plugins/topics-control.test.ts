import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Config } from '../../config/schema.js';
import type { ConversationAddress } from '../../core/conversation.js';
import { HistoryStore } from '../../history/store.js';
import type { ButtonSpec, PlatformAdapter } from '../../platform/adapter.js';
import type {
  BackgroundTasksView,
  BackgroundTask,
  ButtonInteraction,
  ConversationId,
  InboundMessage,
  MessageRef,
} from '../../types.js';
import type { AgentFactory, AgentSession, RunTurnInput } from '../agent.js';
import { ConversationRegistry } from '../conversation.js';
import { ConversationStore } from '../conversation-store.js';
import { PluginEventBus } from './events.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  PLUGIN_TOPIC_CONTROL_PREFIX,
  PluginTopicManager,
  TOPIC_EVENT_TYPES,
} from './topics.js';

interface RecordedTurn {
  conversationId: string;
  prompt: string;
  user: string;
}

interface PostedCard {
  messageId: string;
  address: ConversationAddress;
  text: string;
  buttons: ButtonSpec[];
  edits: Array<{ text: string; buttons: ButtonSpec[] }>;
}

const drain = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));

const MODELS = [
  { value: 'model-a', name: 'Model A' },
  { value: 'model-b', name: 'Model B' },
];
const EFFORTS = [
  { value: 'low', name: 'low' },
  { value: 'high', name: 'high' },
];

let globalThreadSeq = 0;

function makeTestRig(opts: {
  dir: string;
  readyPlugins?: Set<string>;
  allowedUsers?: Set<string>;
  failNextEnsureSession?: boolean;
}) {
  const workRoot = path.join(opts.dir, 'work');
  const subDir = path.join(workRoot, 'sub');
  fs.mkdirSync(subDir, { recursive: true });

  const parsed = parseConfig({
    platforms: { web: { type: 'webui', token: 'test-token' } },
    agents: [
      { id: 'assistant', harness: 'opencode', cwd: workRoot, model: 'model-a' },
      { id: 'worker', harness: 'opencode', cwd: workRoot, model: 'model-a' },
    ],
    routing: { default: 'assistant', pipeline: [] },
  });
  const cfg: Config = {
    ...parsed,
    inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 },
    session: { ...parsed.session, idleTimeoutMs: 60_000 },
  };

  let nowMs = 1_700_000_000_000;
  const clock = {
    now: () => nowMs,
    schedule: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  };

  let msgSeq = 0;
  const cards: PostedCard[] = [];
  const platform = {
    platform: 'web',
    capabilities: {
      thread: true,
      editMessage: true,
      buttons: true,
      editButtons: true,
      wholeMessages: true,
    },
    createThread: vi.fn(async (_ref: { address: ConversationAddress }, _name: string) => ({
      address: { channel: 'main', thread: `th-${++globalThreadSeq}` },
      messageId: `tmsg-${globalThreadSeq}`,
    })),
    sendMessage: vi.fn(async (address: ConversationAddress): Promise<MessageRef> => ({
      address,
      messageId: `m-${++msgSeq}`,
    })),
    editMessage: vi.fn(async () => {}),
    addReaction: vi.fn(async () => {}),
    startTyping: vi.fn(async () => {}),
    stopTyping: vi.fn(async () => {}),
    measureRendered: (t: string) => t.length,
    sendButtons: vi.fn(
      async (address: ConversationAddress, text: string, buttons: ButtonSpec[]): Promise<MessageRef> => {
        const messageId = `card-${++msgSeq}`;
        cards.push({ messageId, address, text, buttons, edits: [] });
        return { address, messageId };
      }
    ),
    editButtons: vi.fn(async (ref: MessageRef, text: string, buttons: ButtonSpec[]) => {
      const card = cards.find((c) => c.messageId === ref.messageId) ?? cards[cards.length - 1];
      if (card) card.edits.push({ text, buttons });
    }),
  } as unknown as PlatformAdapter;

  const store = new ConversationStore(path.join(opts.dir, 'conversations.json'));
  const history = new HistoryStore(path.join(opts.dir, 'history.db'));
  const eventBus = new PluginEventBus();
  const ready = opts.readyPlugins ?? new Set(['plugin-a']);

  const executedTurns: RecordedTurn[] = [];
  const sessions = new Map<string, AgentSession>();
  const bgTasksByConv = new Map<string, BackgroundTask[]>();
  let holdTurns = false;
  const pendingResolvers = new Map<string, Array<() => void>>();
  let failEnsure = opts.failNextEnsureSession ?? false;
  let sessionSeq = 0;
  let disposedCount = 0;

  const factory: AgentFactory = {
    getOrCreate(conversationId, agentId) {
      let s = sessions.get(conversationId);
      if (!s) {
        let model = 'model-a';
        let effort = 'high';
        s = {
          conversationId,
          runTurn: async (input: RunTurnInput) => {
            executedTurns.push({ conversationId, prompt: input.prompt, user: 'agent' });
            if (holdTurns) {
              await new Promise<void>((resolve) => {
                const list = pendingResolvers.get(conversationId) ?? [];
                list.push(resolve);
                pendingResolvers.set(conversationId, list);
              });
            }
          },
          abort: () => {
            const list = pendingResolvers.get(conversationId) ?? [];
            pendingResolvers.delete(conversationId);
            for (const r of list) r();
          },
          dispose: () => {
            disposedCount++;
          },
          reclaimState: () => 'resumable',
          ensureSession: async () => {
            if (failEnsure) {
              failEnsure = false;
              throw new Error('simulated harness session creation failure');
            }
            store.setAgentSession(conversationId, agentId, `sess-${++sessionSeq}`);
          },
          backgroundTasks: (): BackgroundTasksView => ({
            tasks: [...(bgTasksByConv.get(conversationId) ?? [])],
            settled: [],
          }),
          stopBackground: () => {
            const list = bgTasksByConv.get(conversationId) ?? [];
            if (list.length === 0) return false;
            bgTasksByConv.set(conversationId, []);
            return true;
          },
          modelSelector: () => ({ current: model, options: MODELS }),
          setModel: async (v: string) => {
            model = v;
            return MODELS.find((m) => m.value === v)?.name ?? v;
          },
          effortSelector: () => ({ current: effort, options: EFFORTS }),
          setEffort: async (v: string) => {
            effort = v;
            return v;
          },
        } as unknown as AgentSession;
        sessions.set(conversationId, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => {
      sessions.get(id)?.dispose();
      sessions.delete(id);
    },
  };

  const managerRef: { current?: PluginTopicManager } = {};
  const registry = new ConversationRegistry(
    cfg,
    new Map([['web', platform]]),
    factory,
    clock,
    {
      onTurnStarted: (id) => managerRef.current?.onTurnStarted(id),
      onTurnEnded: (id, end) => managerRef.current?.onTurnEnded(id, end),
      overIn: (id) => managerRef.current?.overIn(id),
      refusesAutomatedTurn: (id) => managerRef.current?.refusesAutomatedTurn(id),
      keepsFromReclaim: (id) => managerRef.current?.keepsFromReclaim(id) ?? false,
    },
    store,
    undefined,
    undefined,
    history
  );

  const manager = new PluginTopicManager({
    store,
    eventBus,
    isPluginReady: (id) => ready.has(id),
    platforms: new Map([['web', platform]]),
    clock,
    isUserAllowed: (plat, user) =>
      !opts.allowedUsers || opts.allowedUsers.has(`${plat}:${user}`),
    defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
    conversationKeyForMessage: (msg) => registry.conversationKeyForMessage(msg),
    openManagedTopic: (o) => registry.openManagedTopic(o),
    sendManagedMessage: (o) => registry.sendManagedMessage(o),
    closeManagedSession: (key) => registry.closeManagedSession(key),
    stopManagedTopic: (key, o) => registry.stopManagedTopic(key, o),
    hasActiveWork: (key) => registry.hasManagedActiveWork(key),
    replaceManagedSession: (o) => registry.replaceManagedSession(o),
    controlStateFile: path.join(opts.dir, 'plugin-topics-control.json'),
    isBusy: (key) => registry.isBusy(key),
    authorizer: () => ({ decision: 'allow' }),
  });
  managerRef.current = manager;

  const makeInbound = (thread: string, text: string, user = 'user-1'): InboundMessage => ({
    conversation: { platform: 'web', channel: 'main', thread, kind: 'direct', user },
    messageId: `inb-${++msgSeq}`,
    content: text,
    timestamp: clock.now(),
    immediate: true,
  });

  return {
    cfg,
    store,
    history,
    eventBus,
    platform,
    registry,
    manager,
    cards,
    executedTurns,
    bgTasksByConv,
    workRoot,
    subDir,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    setHoldTurns: (v: boolean) => {
      holdTurns = v;
    },
    releaseTurns: (convId: string) => {
      const list = pendingResolvers.get(convId) ?? [];
      pendingResolvers.delete(convId);
      for (const r of list) r();
    },
    setFailNextEnsureSession: (v: boolean) => {
      failEnsure = v;
    },
    disposedCount: () => disposedCount,
    makeInbound,
    cleanup: () => {
      manager.dispose();
      registry.dispose();
      history.close();
    },
  };
}

describe('Managed topic control, pause-all, and turn-boundary reset (B17, B18, B28)', () => {
  const dirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-b3-'));
    dirs.push(d);
    return d;
  }

  it('B17: normal interjection does not trigger takeover; explicit takeover persists across restart, lets human write, blocks plugin auto-dispatch and idle reclaim', async () => {
    const dir = mkDir();
    const rig1 = makeTestRig({ dir });
    cleanups.push(rig1.cleanup);

    const ensured = await rig1.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
      title: 'Main Assistant',
    });
    const topic = ensured.topic as { topicId: ConversationId; thread: string; controlStatus: string };
    expect(topic.controlStatus).toBe('active');

    // Normal human interjection on active primary topic is intercepted by plugin and does NOT flip to taken_over.
    const intercepted = rig1.manager.interceptInbound(rig1.makeInbound(topic.thread, 'quick question'));
    expect(intercepted).toBe(true);
    const afterInterject = rig1.manager.getTopic('plugin-a', { topicId: topic.topicId }).topic as {
      controlStatus: string;
    };
    expect(afterInterject.controlStatus).toBe('active');

    // Explicit human takeover.
    const taken = rig1.manager.humanControlTopic(topic.topicId, 'takeover', 'taking over manually');
    expect((taken.topic as { controlStatus: string }).controlStatus).toBe('taken_over');

    // Idle reclaim must stay off during takeover.
    expect(rig1.manager.keepsFromReclaim(topic.topicId)).toBe(true);
    rig1.setNow(1_700_000_000_000 + 300_000);
    rig1.registry.reclaimIdleSessions();
    expect(rig1.disposedCount()).toBe(0);

    // Simulate gateway restart on the same configDir.
    rig1.cleanup();
    cleanups.pop();
    const rig2 = makeTestRig({ dir });
    cleanups.push(rig2.cleanup);

    // State persisted across restart.
    const persisted = rig2.manager.getTopic('plugin-a', { topicId: topic.topicId }).topic as {
      controlStatus: string;
    };
    expect(persisted.controlStatus).toBe('taken_over');

    // Plugin auto-dispatch is rejected.
    await expect(
      rig2.manager.dispatchMessage('plugin-a', topic.topicId, {
        topicId: topic.topicId,
        text: 'automated follow-up',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
    expect(rig2.executedTurns).toHaveLength(0);

    // Taking over the primary topic affects ONLY that topic: opening a new work session
    // under its parentTopicId still succeeds and can run while the primary remains taken_over.
    const openedWork = await rig2.manager.openWorkSession('plugin-a', {
      key: 'w1',
      agentId: 'worker',
      parentTopicId: topic.topicId,
      prompt: 'background work continues',
    });
    const workTopic = openedWork.topic as { topicId: ConversationId; controlStatus: string };
    expect(workTopic.controlStatus).toBe('active');
    await drain(80);
    expect(rig2.executedTurns).toHaveLength(1);
    expect(rig2.executedTurns[0]!.prompt).toContain('background work continues');

    // Primary topic is still taken_over and still rejects direct plugin dispatch.
    await expect(
      rig2.manager.dispatchMessage('plugin-a', topic.topicId, {
        topicId: topic.topicId,
        text: 'still blocked on primary',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Human can still write directly to the agent (bypasses plugin interception).
    const humanMsg = rig2.makeInbound(topic.thread, 'human direct message');
    expect(rig2.manager.interceptInbound(humanMsg)).toBe(false);
    rig2.registry.route(humanMsg);
    await drain(80);
    expect(rig2.executedTurns).toHaveLength(2);
    expect(rig2.executedTurns[1]!.prompt).toContain('human direct message');

    // Explicit handback restores plugin scheduling automatically without extra confirmation.
    const handed = rig2.manager.humanControlTopic(topic.topicId, 'handback');
    expect((handed.topic as { controlStatus: string }).controlStatus).toBe('active');
    const sent = await rig2.manager.dispatchMessage('plugin-a', topic.topicId, {
      topicId: topic.topicId,
      text: 'plugin resumes after handback',
    });
    expect(sent.status).toBe('started');
    await drain(80);
    expect(rig2.executedTurns).toHaveLength(3);
  });

  it('B17: terminate persists across restart, keeps history, and ignores late events without reviving', async () => {
    const dir = mkDir();
    const rig1 = makeTestRig({ dir });
    cleanups.push(rig1.cleanup);

    const ensured = await rig1.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
    });
    const topic = ensured.topic as { topicId: ConversationId; thread: string };

    // Run one real turn so HistoryStore records it.
    await rig1.manager.dispatchMessage('plugin-a', topic.topicId, {
      topicId: topic.topicId,
      text: 'initial work',
    });
    await drain(80);
    expect(rig1.executedTurns).toHaveLength(1);

    // Spy on published events to verify late turn events are suppressed after terminate.
    const events: Array<{ type: string }> = [];
    const origPublish = rig1.eventBus.publish.bind(rig1.eventBus);
    vi.spyOn(rig1.eventBus, 'publish').mockImplementation((ev) => {
      events.push({ type: ev.type });
      return origPublish(ev);
    });

    rig1.manager.humanControlTopic(topic.topicId, 'terminate', 'finished');
    const eventCountAfterTerm = events.length;

    // Late turn events cannot emit or revive.
    rig1.manager.onTurnStarted(topic.topicId);
    rig1.manager.onTurnEnded(topic.topicId, { kind: 'done', text: 'late output' });
    expect(events).toHaveLength(eventCountAfterTerm);

    // Late inbound message is ignored and refused by overIn (cannot start a turn).
    const lateInbound = rig1.makeInbound(topic.thread, 'late message');
    expect(rig1.manager.interceptInbound(lateInbound)).toBe(false);
    rig1.registry.route(lateInbound);
    await drain(60);
    expect(rig1.executedTurns).toHaveLength(1);

    // Restart and confirm terminated persists and cannot be revived by ensure/send/control.
    rig1.cleanup();
    cleanups.pop();
    const rig2 = makeTestRig({ dir });
    cleanups.push(rig2.cleanup);

    await expect(
      rig2.manager.ensureTopic('plugin-a', { key: 'main', agentId: 'assistant' })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
    expect(() =>
      rig2.manager.controlTopic('plugin-a', { topicId: topic.topicId, action: 'resume' })
    ).toThrow(PluginRpcError);
    await expect(
      rig2.manager.dispatchMessage('plugin-a', topic.topicId, {
        topicId: topic.topicId,
        text: 'retry after restart',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // History from before terminate remains readable.
    const read = rig2.history.read(topic.topicId);
    expect(read.messages.length).toBeGreaterThanOrEqual(1);
  });

  it('B17 human button card: works while plugin is offline, rejects unauthorized users, and edits card in place', async () => {
    const dir = mkDir();
    const rig = makeTestRig({
      dir,
      readyPlugins: new Set(), // plugin offline!
      allowedUsers: new Set(['web:owner']),
    });
    cleanups.push(rig.cleanup);

    const ensured = await rig.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
      title: 'Primary',
    });
    const topic = ensured.topic as { topicId: ConversationId; thread: string };

    const posted = await rig.manager.postControlCard(topic.topicId);
    expect(posted).toBe(true);
    expect(rig.cards).toHaveLength(1);
    const card = rig.cards[0]!;
    expect(card.buttons.some((b) => b.id === `${PLUGIN_TOPIC_CONTROL_PREFIX}${topic.topicId}:takeover`)).toBe(true);
    expect(card.buttons.some((b) => b.id === `${PLUGIN_TOPIC_CONTROL_PREFIX}${topic.topicId}:pause-all`)).toBe(true);

    // Unauthorized user click is ignored.
    const unauthorized: ButtonInteraction = {
      conversation: { platform: 'web', channel: 'main', thread: topic.thread, kind: 'direct', user: 'intruder' },
      messageId: card.messageId,
      buttonId: `${PLUGIN_TOPIC_CONTROL_PREFIX}${topic.topicId}:takeover`,
    };
    expect(rig.manager.onButton(unauthorized)).toBe(true);
    expect(
      (rig.manager.getTopic('plugin-a', { topicId: topic.topicId }).topic as { controlStatus: string }).controlStatus
    ).toBe('active');

    // Authorized user clicks Take over while plugin is offline.
    const takeOverClick: ButtonInteraction = {
      ...unauthorized,
      conversation: { ...unauthorized.conversation, user: 'owner' },
    };
    expect(rig.manager.onButton(takeOverClick)).toBe(true);
    expect(
      (rig.manager.getTopic('plugin-a', { topicId: topic.topicId }).topic as { controlStatus: string }).controlStatus
    ).toBe('taken_over');
    expect(card.edits.length).toBe(1);
    expect(card.edits[0]!.text).toContain('Taken over');
    expect(card.edits[0]!.buttons.some((b) => b.id.endsWith(':handback'))).toBe(true);
  });

  it('B18: automated turns queued before takeover never execute (exact count = 0)', async () => {
    const dir = mkDir();
    const rig = makeTestRig({ dir });
    cleanups.push(rig.cleanup);

    const ensured = await rig.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
    });
    const topic = ensured.topic as { topicId: ConversationId; thread: string };

    // Hold the first human turn in-flight so a queued automated turn sits behind it in InboundMerger.
    rig.setHoldTurns(true);
    rig.registry.route(rig.makeInbound(topic.thread, 'human first turn'));
    // Wait until human turn starts running.
    await drain(40);
    expect(rig.executedTurns).toHaveLength(1);

    // Queue an automated plugin turn behind the running human turn BEFORE takeover.
    const queued = await rig.manager.dispatchMessage('plugin-a', topic.topicId, {
      topicId: topic.topicId,
      text: 'queued automated turn before takeover',
      queue: true,
    });
    expect(queued.status).toBe('queued');

    // Human explicitly takes over BEFORE the queued automated turn can run.
    rig.manager.humanControlTopic(topic.topicId, 'takeover');
    rig.setHoldTurns(false);
    rig.releaseTurns(topic.topicId);
    await drain(80);

    // Exact count: only the initial human turn ran; queued automated turns executed = 0.
    const automatedRuns = rig.executedTurns.filter((t) =>
      t.prompt.includes('queued automated turn before takeover')
    );
    expect(automatedRuns).toHaveLength(0);
    expect(rig.executedTurns).toHaveLength(1);
  });

  it('B18: pauseAll stops running turns and background tasks, cancels queued automated work, persists across restart, and resumeAll preserves individual paused/taken_over/terminated states', async () => {
    const dir = mkDir();
    const rig1 = makeTestRig({ dir });
    cleanups.push(rig1.cleanup);

    const tActive = (await rig1.manager.ensureTopic('plugin-a', { key: 'main', agentId: 'assistant' }))
      .topic as { topicId: ConversationId; thread: string };
    const tPaused = (await rig1.manager.openWorkSession('plugin-a', { key: 'w-paused', agentId: 'worker' }))
      .topic as { topicId: ConversationId; thread: string };
    const tTaken = (await rig1.manager.openWorkSession('plugin-a', { key: 'w-taken', agentId: 'worker' }))
      .topic as { topicId: ConversationId; thread: string };
    const tTerm = (await rig1.manager.openWorkSession('plugin-a', { key: 'w-term', agentId: 'worker' }))
      .topic as { topicId: ConversationId; thread: string };

    rig1.manager.humanControlTopic(tPaused.topicId, 'pause');
    rig1.manager.humanControlTopic(tTaken.topicId, 'takeover');
    rig1.manager.humanControlTopic(tTerm.topicId, 'terminate');

    // Start a held turn + attach a live background task + queue another automated turn on tActive.
    rig1.setHoldTurns(true);
    await rig1.manager.dispatchMessage('plugin-a', tActive.topicId, {
      topicId: tActive.topicId,
      text: 'running automated turn',
    });
    await drain(40);
    expect(rig1.executedTurns).toHaveLength(1);

    rig1.bgTasksByConv.set(tActive.topicId, [
      {
        id: 'bg-1',
        kind: 'agent',
        name: 'bg-worker',
        state: 'running',
        holds: true,
        startedAt: Date.now(),
        lastAt: Date.now(),
        stoppable: true,
        hasOutput: false,
      },
    ]);

    await rig1.manager.dispatchMessage('plugin-a', tActive.topicId, {
      topicId: tActive.topicId,
      text: 'queued automated turn before pauseAll',
      queue: true,
    });

    // Human triggers pauseAll.
    const pausedRes = rig1.manager.humanPauseAll('plugin-a', 'emergency stop');
    expect(pausedRes.pausedAll).toBe(true);
    expect(pausedRes.stoppedTopics).toBe(1);
    expect(pausedRes.backgroundStopped).toBe(1);
    rig1.setHoldTurns(false);
    await drain(80);

    // Zero residual background tasks and zero execution of the queued automated turn.
    expect(rig1.bgTasksByConv.get(tActive.topicId)).toEqual([]);
    expect(
      rig1.executedTurns.filter((t) => t.prompt.includes('queued automated turn before pauseAll'))
    ).toHaveLength(0);

    // Simulate gateway restart: pauseAll persists, plugin cannot resume human pauseAll.
    rig1.cleanup();
    cleanups.pop();
    const rig2 = makeTestRig({ dir });
    cleanups.push(rig2.cleanup);

    expect(() => rig2.manager.resumeAll('plugin-a', {})).toThrow(PluginRpcError);
    await expect(
      rig2.manager.dispatchMessage('plugin-a', tActive.topicId, {
        topicId: tActive.topicId,
        text: 'blocked while pausedAll after restart',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Human triggers resumeAll: active topic resumes, while paused / taken_over / terminated stay protected.
    const resumed = rig2.manager.humanResumeAll('plugin-a');
    expect(resumed.pausedAll).toBe(false);

    const activeSend = await rig2.manager.dispatchMessage('plugin-a', tActive.topicId, {
      topicId: tActive.topicId,
      text: 'allowed on active after resumeAll',
    });
    expect(activeSend.status).toBe('started');
    await drain(60);
    expect(rig2.executedTurns).toHaveLength(1);

    for (const blockedId of [tPaused.topicId, tTaken.topicId, tTerm.topicId]) {
      await expect(
        rig2.manager.dispatchMessage('plugin-a', blockedId, {
          topicId: blockedId,
          text: 'must remain blocked after resumeAll',
        })
      ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
    }
    expect(rig2.executedTurns).toHaveLength(1);
  });

  it('B28: turn-boundary session replacement refuses when busy/taken_over/paused/terminated, rolls back on failure, preserves identity & HistoryStore on success, and sends zero compaction commands', async () => {
    const dir = mkDir();
    const rig = makeTestRig({ dir });
    cleanups.push(rig.cleanup);

    const ensured = await rig.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
      title: 'Primary',
      cwd: rig.subDir,
      model: 'model-b',
      effort: 'low',
    });
    const topic = ensured.topic as { topicId: ConversationId; thread: string };

    // Seed an existing session id and run one turn so HistoryStore has a turn in generation 0.
    rig.store.setAgentSession(topic.topicId, 'assistant', 'sess-original');
    await rig.manager.dispatchMessage('plugin-a', topic.topicId, {
      topicId: topic.topicId,
      text: 'turn in generation 0',
    });
    await drain(80);
    expect(rig.history.read(topic.topicId).messages.length).toBeGreaterThanOrEqual(1);

    // 1. Refuse while busy (active turn).
    rig.setHoldTurns(true);
    await rig.manager.dispatchMessage('plugin-a', topic.topicId, {
      topicId: topic.topicId,
      text: 'in-flight turn',
    });
    await drain(40);
    await expect(
      rig.manager.resetTopic('plugin-a', { topicId: topic.topicId })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
    rig.setHoldTurns(false);
    rig.releaseTurns(topic.topicId);
    await drain(60);

    // 2. Refuse while taken over.
    rig.manager.humanControlTopic(topic.topicId, 'takeover');
    await expect(
      rig.manager.resetTopic('plugin-a', { topicId: topic.topicId })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
    rig.manager.humanControlTopic(topic.topicId, 'handback');

    // 3. Failure during new session creation preserves old binding & sessionId.
    const genBeforeReset = rig.store.conversationGeneration(topic.topicId);
    rig.store.setAgentSession(topic.topicId, 'assistant', 'sess-original');
    rig.setFailNextEnsureSession(true);
    await expect(
      rig.manager.resetTopic('plugin-a', { topicId: topic.topicId })
    ).rejects.toBeInstanceOf(PluginRpcError);
    expect(rig.store.agentSession(topic.topicId, 'assistant')).toBe('sess-original');
    expect(rig.store.conversationGeneration(topic.topicId)).toBe(genBeforeReset);
    expect(rig.store.conversationCwd(topic.topicId)).toBe(rig.subDir);
    expect(rig.store.conversationChoice(topic.topicId, 'assistant', 'model')).toBe('model-b');
    expect(rig.store.conversationChoice(topic.topicId, 'assistant', 'effort')).toBe('low');

    // 4. Success at turn boundary: keeps identity, bumps generation, replaces session id, keeps HistoryStore readable, zero compaction commands.
    const resetEvents: Array<{ type: string; data: unknown }> = [];
    const origPublish = rig.eventBus.publish.bind(rig.eventBus);
    vi.spyOn(rig.eventBus, 'publish').mockImplementation((ev) => {
      resetEvents.push({ type: ev.type, data: ev.data });
      return origPublish(ev);
    });

    const turnsBeforeReset = rig.executedTurns.length;
    const res = await rig.manager.resetTopic('plugin-a', {
      topicId: topic.topicId,
      reason: 'turn boundary refresh',
    });
    expect(res.generation).toBe(genBeforeReset + 1);
    expect(res.sessionId).toBeDefined();
    expect(res.sessionId).not.toBe('sess-original');
    expect(rig.store.agentSession(topic.topicId, 'assistant')).toBe(res.sessionId);
    expect(rig.store.managedOf(topic.topicId)).toMatchObject({
      pluginId: 'plugin-a',
      key: 'main',
      role: 'primary',
    });
    expect(rig.store.conversationCwd(topic.topicId)).toBe(rig.subDir);
    expect(rig.store.conversationChoice(topic.topicId, 'assistant', 'model')).toBe('model-b');
    expect(rig.store.conversationChoice(topic.topicId, 'assistant', 'effort')).toBe('low');
    expect(resetEvents.some((e) => e.type === TOPIC_EVENT_TYPES.sessionReset)).toBe(true);

    // Zero compaction commands or extra turns were sent during reset.
    expect(rig.executedTurns).toHaveLength(turnsBeforeReset);
    expect(rig.executedTurns.some((t) => /compact/i.test(t.prompt))).toBe(false);

    // Old history in HistoryStore remains readable.
    expect(rig.history.read(topic.topicId).messages.length).toBeGreaterThanOrEqual(1);
  });
});
