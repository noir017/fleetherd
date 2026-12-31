import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Config } from '../../config/schema.js';
import type { ConversationAddress } from '../../core/conversation.js';
import { HistoryStore } from '../../history/store.js';
import type { PlatformAdapter } from '../../platform/adapter.js';
import type { InboundMessage, MessageRef } from '../../types.js';
import type { AgentFactory, AgentSession, RunTurnInput } from '../agent.js';
import { ConversationRegistry } from '../conversation.js';
import { ConversationStore } from '../conversation-store.js';
import { PluginEventBus } from './events.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  createTopicsManageCapability,
  PluginTopicManager,
  TOPIC_EVENT_TYPES,
  TOPICS_METHODS,
} from './topics.js';

const drain = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

let threadSeq = 0;

function makeRig(dir: string) {
  const workRoot = path.join(dir, 'work');
  fs.mkdirSync(workRoot, { recursive: true });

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
  const platform = {
    platform: 'web',
    capabilities: { thread: true, editMessage: true, buttons: true, editButtons: true, wholeMessages: true },
    createThread: vi.fn(async () => ({
      address: { channel: 'main', thread: `th-vis-${++threadSeq}` },
      messageId: `tmsg-${threadSeq}`,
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
    sendButtons: vi.fn(async (address: ConversationAddress): Promise<MessageRef> => ({
      address,
      messageId: `card-${++msgSeq}`,
    })),
    editButtons: vi.fn(async () => {}),
  } as unknown as PlatformAdapter;

  const store = new ConversationStore(path.join(dir, 'conversations.json'));
  const history = new HistoryStore(path.join(dir, 'history.db'));
  const eventBus = new PluginEventBus();

  let holdTurns = false;
  const pendingResolvers = new Map<string, Array<() => void>>();
  const sessions = new Map<string, AgentSession>();

  const factory: AgentFactory = {
    getOrCreate(conversationId, agentId) {
      let s = sessions.get(conversationId);
      if (!s) {
        s = {
          conversationId,
          runTurn: async (_input: RunTurnInput) => {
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
          dispose: () => {},
          reclaimState: () => 'resumable',
          ensureSession: async () => {
            store.setAgentSession(conversationId, agentId, `sess-${conversationId}`);
          },
          backgroundTasks: () => ({ tasks: [], settled: [] }),
          stopBackground: () => false,
        } as unknown as AgentSession;
        sessions.set(conversationId, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => sessions.delete(id),
  };

  const waitingTopics = new Set<string>();
  const failedTopics = new Set<string>();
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
    isPluginReady: () => true,
    platforms: new Map([['web', platform]]),
    clock,
    isUserAllowed: () => true,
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
    isWaitingForHuman: (key) => waitingTopics.has(key),
    isTopicFailed: (key) => failedTopics.has(key),
    humanVisibilityHoldMs: 5 * 60 * 1_000,
    authorizer: () => ({ decision: 'allow' }),
  });
  managerRef.current = manager;

  const cap = createTopicsManageCapability(manager);

  return {
    manager,
    cap,
    store,
    history,
    eventBus,
    waitingTopics,
    failedTopics,
    setHoldTurns: (v: boolean) => {
      holdTurns = v;
    },
    releaseTurns: (topicId: string) => {
      const list = pendingResolvers.get(topicId) ?? [];
      pendingResolvers.delete(topicId);
      for (const r of list) r();
    },
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    cleanup: () => {
      history.close();
    },
  };
}

describe('topics.set-visibility (G2)', () => {
  const topicIdOf = (res: Record<string, unknown>): string =>
    (res.topic as { topicId: string }).topicId;
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('collapses and restores only the calling plugin work sessions and rejects primary or foreign topics', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-vis-'));
    const rig = makeRig(dir);
    cleanups.push(() => {
      rig.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const primary = await rig.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
      title: 'Primary',
      pinned: true,
    });
    const primaryId = topicIdOf(primary);
    const work = await rig.manager.openWorkSession('plugin-a', {
      key: 'work-1',
      agentId: 'worker',
      parentTopicId: primaryId,
      title: 'Work 1',
    });
    const workId = topicIdOf(work);

    // Rejects primary topic
    expect(() =>
      rig.manager.setTopicVisibility('plugin-a', { topicId: primaryId, visibility: 'collapsed' })
    ).toThrow(/primary topics cannot be collapsed/);

    // Rejects other plugin
    expect(() =>
      rig.manager.setTopicVisibility('plugin-b', { topicId: workId, visibility: 'collapsed' })
    ).toThrow(/not owned by this plugin/);

    // Collapses idle work session & emits visibility changed event
    const publishSpy = vi.spyOn(rig.eventBus, 'publish');

    const collapsed = await rig.manager.setTopicVisibility('plugin-a', {
    // (sync call)
      topicId: workId,
      visibility: 'collapsed',
      reason: 'work_completed',
    });
    expect(collapsed.visibility).toBe('collapsed');
    expect(collapsed.changed).toBe(true);
    expect(collapsed.topicId).toBe(workId);
    expect(rig.store.managedOf(workId)?.visibility).toBe('collapsed');
    expect(publishSpy.mock.calls.some((c) => c[0]?.type === TOPIC_EVENT_TYPES.visibilityChanged)).toBe(true);

    // Idempotent repeat returns changed=false
    const again = await rig.manager.setTopicVisibility('plugin-a', {
      topicId: workId,
      visibility: 'collapsed',
    });
    expect(again.changed).toBe(false);

    // Capability RPC method works end-to-end
    const handler = rig.cap.methods[TOPICS_METHODS.setVisibility];
    expect(handler).toBeDefined();
    const restored = await handler!.handler(
      { topicId: workId, visibility: 'visible' },
      { pluginId: 'plugin-a' } as Parameters<NonNullable<typeof handler>['handler']>[1]
    ) as { visibility: string; changed: boolean };
    expect(restored.visibility).toBe('visible');
    expect(restored.changed).toBe(true);
  });

  it('rejects collapsing when running, waiting for human, failed, or taken over', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-vis-guards-'));
    const rig = makeRig(dir);
    cleanups.push(() => {
      rig.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const primary = await rig.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
      title: 'Primary',
    });
    const work = await rig.manager.openWorkSession('plugin-a', {
      key: 'work-guards',
      agentId: 'worker',
      parentTopicId: topicIdOf(primary),
      title: 'Work Guards',
    });
    const topicId = topicIdOf(work);

    // 1. Running
    rig.setHoldTurns(true);
    await rig.manager.dispatchMessage('plugin-a', topicId, { topicId, text: 'start work' });
    await drain(25);
    const expectDeniedReason = (reason: string) => {
      let caught: unknown;
      try {
        rig.manager.setTopicVisibility('plugin-a', { topicId, visibility: 'collapsed' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PluginRpcError);
      expect((caught as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.PERMISSION_DENIED);
      expect(((caught as PluginRpcError).data as { reason?: string })?.reason).toBe(reason);
    };
    expectDeniedReason('topic_running');
    rig.setHoldTurns(false);
    rig.releaseTurns(topicId);
    await drain(40);

    // 2. Waiting for human
    rig.waitingTopics.add(topicId);
    expectDeniedReason('waiting_human');
    rig.waitingTopics.delete(topicId);

    // 3. Failed
    rig.failedTopics.add(topicId);
    expectDeniedReason('topic_failed');
    rig.failedTopics.delete(topicId);

    // 4. Taken over
    rig.manager.humanControlTopic(topicId, 'takeover');
    expectDeniedReason('control_blocked');
  });

  it('restores visibility immediately when human opens or sends a message and blocks re-collapse during hold window', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-vis-human-'));
    const rig = makeRig(dir);
    cleanups.push(() => {
      rig.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const primary = await rig.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
      title: 'Primary',
    });
    const work = await rig.manager.openWorkSession('plugin-a', {
      key: 'work-human',
      agentId: 'worker',
      parentTopicId: topicIdOf(primary),
      title: 'Work Human',
    });
    const topicId = topicIdOf(work);

    await rig.manager.setTopicVisibility('plugin-a', { topicId, visibility: 'collapsed' });
    expect(rig.store.managedOf(topicId)?.visibility).toBe('collapsed');

    // Human manually opens the collapsed work session in WebUI
    const opened = rig.manager.humanRevealTopic(topicId, 'human_opened');
    expect(opened).toEqual({ visibility: 'visible', changed: true });
    expect(rig.store.managedOf(topicId)?.visibility).toBe('visible');

    // Immediate plugin re-collapse is rejected with human_active
    const expectHumanActive = () => {
      let caught: unknown;
      try {
        rig.manager.setTopicVisibility('plugin-a', { topicId, visibility: 'collapsed' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PluginRpcError);
      expect(((caught as PluginRpcError).data as { reason?: string })?.reason).toBe('human_active');
    };
    expectHumanActive();

    // After hold window expires, plugin can collapse again
    rig.advanceMs(6 * 60 * 1_000);
    const collapsedAgain = rig.manager.setTopicVisibility('plugin-a', { topicId, visibility: 'collapsed' });
    expect(collapsedAgain.visibility).toBe('collapsed');

    // Human sends a message in the collapsed work session -> immediately revealed & protected
    const msg: InboundMessage = {
      conversation: {
        platform: 'web',
        channel: 'main',
        thread: topicId.split('#').pop(),
        kind: 'direct',
        user: 'human-1',
      },
      messageId: 'u-1',
      content: 'Hello, checking on this session',
      timestamp: Date.now(),
      immediate: true,
    };
    rig.manager.interceptInbound(msg);
    expect(rig.store.managedOf(topicId)?.visibility).toBe('visible');

    expectHumanActive();
  });

  it('rejects collapsing a work session waiting for permission approval (C7c)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-vis-'));
    const rig = makeRig(dir);
    cleanups.push(() => {
      rig.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const primary = await rig.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
      title: 'Primary',
    });
    const work = await rig.manager.openWorkSession('plugin-a', {
      key: 'work-perm',
      agentId: 'worker',
      parentTopicId: topicIdOf(primary),
      title: 'Work Perm',
    });
    const topicId = topicIdOf(work);

    const req = {
      title: 'Bash: npm run build',
      options: [
        { optionId: 'allow-once', label: 'Allow once', allows: true },
        { optionId: 'reject-once', label: 'Reject', allows: false },
      ],
    };
    const requestId = rig.manager.onPermissionWaiting(topicId, req, 60_000);
    expect(requestId).toBeDefined();

    let caught: unknown;
    try {
      rig.manager.setTopicVisibility('plugin-a', { topicId, visibility: 'collapsed' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PluginRpcError);
    expect(((caught as PluginRpcError).data as { reason?: string })?.reason).toBe('waiting_human');

    rig.manager.onPermissionResolved(topicId, requestId!, req, {
      kind: 'selected',
      optionId: 'allow-once',
    });
    const collapsed = rig.manager.setTopicVisibility('plugin-a', { topicId, visibility: 'collapsed' });
    expect(collapsed.visibility).toBe('collapsed');
    expect(collapsed.changed).toBe(true);
  });

  it('persists finished summary metadata across reload and restores visibility on plugin rework dispatch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-vis-finished-'));
    const rig = makeRig(dir);
    cleanups.push(() => {
      rig.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const primary = await rig.manager.ensureTopic('plugin-a', {
      key: 'main',
      agentId: 'assistant',
      title: 'Primary',
    });
    const work = await rig.manager.openWorkSession('plugin-a', {
      key: 'work-fin',
      agentId: 'worker',
      parentTopicId: topicIdOf(primary),
      title: 'Work Finished',
    });
    const topicId = topicIdOf(work);

    const fin1 = { badge: 'work', title: 't1 Implement auth', finishedAt: 1_700_000_000_000 };
    const res1 = rig.manager.setTopicVisibility('plugin-a', {
      topicId,
      visibility: 'collapsed',
      reason: 'work_finished',
      finished: fin1,
    });
    expect(res1.visibility).toBe('collapsed');
    expect(res1.changed).toBe(true);
    expect(rig.store.managedOf(topicId)?.finished).toEqual(fin1);

    // Updating finished metadata on an already-collapsed topic persists and reports changed=true
    const fin2 = { badge: 'review', title: 't1 Implement auth', finishedAt: 1_700_000_060_000 };
    const res2 = rig.manager.setTopicVisibility('plugin-a', {
      topicId,
      visibility: 'collapsed',
      reason: 'work_finished',
      finished: fin2,
    });
    expect(res2.changed).toBe(true);
    expect(rig.store.managedOf(topicId)?.finished).toEqual(fin2);

    // Reload store from disk to verify persistence across daemon restart
    const reloaded = new ConversationStore(path.join(dir, 'conversations.json'));
    expect(reloaded.managedOf(topicId)?.visibility).toBe('collapsed');
    expect(reloaded.managedOf(topicId)?.finished).toEqual(fin2);

    // Dispatching a rework message via topics.send automatically restores visibility and clears finished
    await rig.manager.dispatchMessage('plugin-a', topicId, { topicId, text: 'rework please' });
    expect(rig.store.managedOf(topicId)?.visibility).toBe('visible');
    expect(rig.store.managedOf(topicId)?.finished).toBeUndefined();
  });
});
