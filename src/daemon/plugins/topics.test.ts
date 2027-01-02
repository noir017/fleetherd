import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationAddress } from '../../core/conversation.js';
import type { ButtonSpec, PlatformAdapter } from '../../platform/adapter.js';
import type { ButtonInteraction, ConversationId, InboundMessage, MessageRef } from '../../types.js';
import { ConversationStore } from '../conversation-store.js';
import { HistoryStore, READ_CHAR_BUDGET, type HistoryTurnReply } from '../../history/store.js';
import { isSuperAgentDutyTopic } from './duty-topics.js';
import { createPluginCapabilityRegistry } from './capabilities.js';
import { PluginEventBus } from './events.js';
import { PluginOperationLedger } from './operations.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  PLUGIN_TOPIC_CONFIRM_PREFIX,
  PluginTopicManager,
  TOPICS_EVENT_SOURCE,
  TOPICS_MANAGE_CAPABILITY,
  TOPICS_METHODS,
  TOPIC_EVENT_TYPES,
  registerTopicsManageCapability,
  type WorkSessionAuthorizer,
} from './topics.js';

interface PostedCard {
  address: ConversationAddress;
  text: string;
  buttons: ButtonSpec[];
  edits: Array<{ text: string; buttons: ButtonSpec[] }>;
}

function makeFakeAdapter(opts: { buttons?: boolean } = {}) {
  const sent: Array<{ address: ConversationAddress; text: string }> = [];
  const cards: PostedCard[] = [];
  const renamed: Array<{ address: ConversationAddress; name: string }> = [];
  const reparented: Array<{ address: ConversationAddress; parent: ConversationAddress }> = [];
  let seq = 0;
  const adapter = {
    platform: 'web',
    capabilities: {
      thread: true,
      buttons: opts.buttons ?? true,
      editButtons: true,
      renameThread: true,
    },
    sendMessage: vi.fn(async (address: ConversationAddress, text: string): Promise<MessageRef> => {
      sent.push({ address, text });
      return { address, messageId: `m-${++seq}` };
    }),
    sendButtons: vi.fn(
      async (address: ConversationAddress, text: string, buttons: ButtonSpec[]): Promise<MessageRef> => {
        cards.push({ address, text, buttons, edits: [] });
        return { address, messageId: `card-${++seq}` };
      }
    ),
    editButtons: vi.fn(async (_ref: MessageRef, text: string, buttons: ButtonSpec[]) => {
      const last = cards[cards.length - 1];
      if (last) last.edits.push({ text, buttons });
    }),
    renameThread: vi.fn(async (address: ConversationAddress, name: string) => {
      renamed.push({ address, name });
    }),
    topics: {
      reparentThread: vi.fn((address: ConversationAddress, parent: ConversationAddress) => {
        reparented.push({ address, parent });
        return true;
      }),
    },
  } as unknown as PlatformAdapter;
  return { adapter, sent, cards, renamed, reparented };
}

class FakeClock {
  nowMs = 1_700_000_000_000;
  private timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];

  now = (): number => this.nowMs;

  schedule = (fn: () => void, ms: number): (() => void) => {
    const entry = { at: this.nowMs + ms, fn, cancelled: false };
    this.timers.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };

  advance(ms: number): void {
    this.nowMs += ms;
    const due = this.timers.filter((t) => !t.cancelled && t.at <= this.nowMs);
    this.timers = this.timers.filter((t) => !t.cancelled && t.at > this.nowMs);
    for (const t of due) t.fn();
  }
}

function makeHarness(opts: {
  dir: string;
  buttons?: boolean;
  authorizer?: WorkSessionAuthorizer;
  confirmTimeoutMs?: number;
  readyPlugins?: Set<string>;
  onGrantRevoked?: (listener: (grantId: string) => void) => () => void;
  readTurnFromHistory?: (key: ConversationId, turnSeq?: number) => HistoryTurnReply | undefined;
  canObserveOrdinaryTopics?: (pluginId: string) => boolean;
  listOrdinaryTopics?: () => Array<{ conversationId: ConversationId; record: import('../conversation-store.js').ConversationRecord }>;
}) {
  const clock = new FakeClock();
  const storeFile = path.join(opts.dir, 'conversations.json');
  const store = new ConversationStore(storeFile);
  const eventBus = new PluginEventBus({ clock });
  const operations = new PluginOperationLedger({ baseDir: opts.dir, clock });
  const fake = makeFakeAdapter({ buttons: opts.buttons ?? true });
  const platforms = new Map<string, PlatformAdapter>([['web', fake.adapter]]);
  const readyPlugins = opts.readyPlugins ?? new Set(['alpha', 'beta']);

  let threadSeq = 0;
  const openCalls: Array<Record<string, unknown>> = [];
  const sendCalls: Array<Record<string, unknown>> = [];
  const closedKeys: ConversationId[] = [];
  const historyTitles = new Map<ConversationId, string>();
  const historyReplies = new Map<ConversationId, { text: string; outcome?: 'done'; turnSeq?: number }>();
  const background: { tasks: number | undefined } = { tasks: undefined };

  const manager = new PluginTopicManager({
    store,
    eventBus,
    isPluginReady: (id) => readyPlugins.has(id),
    platforms,
    clock,
    isUserAllowed: (_platform, userId) => userId === 'owner-1',
    defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
    conversationKeyForMessage: (msg) =>
      `web:t:${msg.conversation.channel}:${msg.conversation.thread ?? 'root'}`,
    openManagedTopic: async (openOpts) => {
      openCalls.push(openOpts as unknown as Record<string, unknown>);
      const thread = `th-${++threadSeq}`;
      const key = `web:t:${openOpts.channel}:${thread}`;
      const address = { channel: openOpts.channel, thread };
      const baseTitle = openOpts.title ?? openOpts.managed.key;
      const title =
        (openOpts.managed.pluginId === 'super-agent' && openOpts.managed.role === 'primary') ||
        isSuperAgentDutyTopic(openOpts.managed.pluginId, openOpts.managed.key)
          ? baseTitle
          : `[${openOpts.agentId}] ${baseTitle}`;
      const ok = store.setManaged(key, openOpts.agentId, openOpts.managed, {
        platform: openOpts.platform,
        channel: openOpts.channel,
        thread,
      });
      if (!ok) throw new Error('conversation is already owned by another plugin or user');
      store.setConversationTitle(key, openOpts.agentId, title, true);
      if (openOpts.cwd) store.setConversationCwd(key, openOpts.agentId, openOpts.cwd);
      if (openOpts.model) store.setConversationChoice(key, openOpts.agentId, 'model', openOpts.model);
      if (openOpts.effort) store.setConversationChoice(key, openOpts.agentId, 'effort', openOpts.effort);
      return { key, platform: openOpts.platform, address, title };
    },
    sendManagedMessage: async (sendOpts) => {
      sendCalls.push(sendOpts as unknown as Record<string, unknown>);
      return 'started';
    },
    closeManagedSession: (key) => {
      closedKeys.push(key);
    },
    setTopicHistoryTitle: (key, title) => {
      historyTitles.set(key, title);
    },
    lastReplyFromHistory: (key) => historyReplies.get(key),
    ...(opts.readTurnFromHistory ? { readTurnFromHistory: opts.readTurnFromHistory } : {}),
    backgroundTasks: () => background.tasks,
    ...(opts.authorizer ? { authorizer: opts.authorizer } : {}),
    ...(opts.onGrantRevoked ? { onGrantRevoked: opts.onGrantRevoked } : {}),
    ...(opts.confirmTimeoutMs !== undefined ? { confirmTimeoutMs: opts.confirmTimeoutMs } : {}),
    ...(opts.canObserveOrdinaryTopics ? { canObserveOrdinaryTopics: opts.canObserveOrdinaryTopics } : {}),
    ...(opts.listOrdinaryTopics ? { listOrdinaryTopics: opts.listOrdinaryTopics } : {}),
  });

  const registry = createPluginCapabilityRegistry({ operations });
  registerTopicsManageCapability(registry, manager);

  async function callAs(pluginId: string, method: string, params: Record<string, unknown>) {
    const resolved = registry.resolveForManifest({
      capabilities: { required: [TOPICS_MANAGE_CAPABILITY] },
    });
    const entry = resolved.methods[method];
    if (!entry) throw new Error(`method ${method} not resolved`);
    return await entry.handler(params, {
      pluginId,
      grantedCapabilities: new Set([TOPICS_MANAGE_CAPABILITY]),
      signal: new AbortController().signal,
    });
  }

  return {
    clock,
    store,
    storeFile,
    eventBus,
    operations,
    fake,
    readyPlugins,
    openCalls,
    sendCalls,
    closedKeys,
    historyTitles,
    historyReplies,
    background,
    manager,
    callAs,
  };
}

function makeButtonClick(buttonId: string, user = 'owner-1'): ButtonInteraction {
  return {
    conversation: { platform: 'web', channel: 'main', thread: 'th-1', kind: 'direct', user },
    messageId: 'card-1',
    buttonId,
  };
}

describe('PluginTopicManager (B02, B03, B16 gateway half)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function mkDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-b2-'));
    dirs.push(d);
    return d;
  }

  it('B02: persists managed topic ownership across restart, reclaims once, and blocks cross-plugin or ordinary-topic hijacking', async () => {
    const dir = mkDir();
    const h1 = makeHarness({ dir });

    // Seed an ordinary user conversation that no plugin may hijack.
    h1.store.bind('web:t:main:ordinary-1', 'cc');

    const first = (await h1.callAs('alpha', TOPICS_METHODS.ensure, {
      operationId: 'op-1',
      key: 'main',
      agentId: 'agent-a',
      title: 'Alpha Main',
    })) as { topic: { topicId: string; agentId: string }; created: boolean };
    expect(first.created).toBe(true);
    expect(h1.openCalls).toHaveLength(1);

    // Cross-plugin access refused with -32008.
    await expect(
      h1.callAs('beta', TOPICS_METHODS.get, { topicId: first.topic.topicId })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
    await expect(
      h1.callAs('beta', TOPICS_METHODS.send, {
        operationId: 'op-beta-hijack',
        topicId: first.topic.topicId,
        text: 'hijack',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Ordinary conversation cannot be claimed or read as a managed topic.
    expect(
      h1.store.setManaged('web:t:main:ordinary-1', 'agent-a', {
        pluginId: 'alpha',
        key: 'stolen',
        role: 'primary',
        createdAt: 1,
      })
    ).toBe(false);
    await expect(
      h1.callAs('alpha', TOPICS_METHODS.get, { topicId: 'web:t:main:ordinary-1' })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Simulate gateway restart (new ConversationStore + PluginTopicManager on same dir).
    const h2 = makeHarness({ dir });
    const reclaimed = (await h2.callAs('alpha', TOPICS_METHODS.ensure, {
      operationId: 'op-2-after-restart',
      key: 'main',
      agentId: 'agent-b',
    })) as { topic: { topicId: string; agentId: string }; created: boolean };

    expect(reclaimed.created).toBe(false);
    expect(reclaimed.topic.topicId).toBe(first.topic.topicId);
    expect(reclaimed.topic.agentId).toBe('agent-b');
    expect(h2.openCalls).toHaveLength(0);

    // Even when plugin is offline, persisted record & history remain readable.
    h2.readyPlugins.delete('alpha');
    expect(h2.store.recordOf(first.topic.topicId)?.agent).toBe('agent-b');
    expect(h2.store.managedOf(first.topic.topicId)?.pluginId).toBe('alpha');
  });

  it('B03: routes primary-topic inbound messages verbatim with user source, deduplicates replays, and keeps input when plugin is offline', async () => {
    const dir = mkDir();
    const h = makeHarness({ dir });

    const ensured = (await h.callAs('alpha', TOPICS_METHODS.ensure, {
      operationId: 'op-main',
      key: 'main',
      agentId: 'agent-a',
      title: 'Primary',
    })) as { topic: { topicId: string; thread: string } };
    const topicId = ensured.topic.topicId;

    const inboundMsg: InboundMessage = {
      conversation: {
        platform: 'web',
        channel: 'main',
        thread: ensured.topic.thread,
        kind: 'direct',
        user: 'owner-1',
      },
      messageId: 'u-msg-1',
      content: 'Check deployment status verbatim!',
      timestamp: 1_700_000_000_500,
    };

    expect(h.manager.interceptInbound(inboundMsg)).toBe(true);

    const detail = (await h.callAs('alpha', TOPICS_METHODS.get, { topicId })) as {
      pendingInbound: Array<{ inboundId: string; text: string; source: string }>;
    };
    expect(detail.pendingInbound).toHaveLength(1);
    const inboundId = detail.pendingInbound[0]!.inboundId;
    expect(detail.pendingInbound[0]!.text).toBe('Check deployment status verbatim!');
    expect(detail.pendingInbound[0]!.source).toBe('user');

    // Dispatch with inboundId: fake agent receives verbatim text and user source.
    const sent1 = (await h.callAs('alpha', TOPICS_METHODS.send, {
      operationId: 'op-dispatch-1',
      topicId,
      inboundId,
      agentId: 'agent-target',
      text: 'tampered text must be ignored when inboundId is used',
    })) as { turnId: string; status: string; source: string; deduplicated: boolean };
    expect(sent1.status).toBe('started');
    expect(sent1.source).toBe('user');
    expect(sent1.deduplicated).toBe(false);
    expect(h.sendCalls).toHaveLength(1);
    expect(h.sendCalls[0]).toMatchObject({
      text: 'Check deployment status verbatim!',
      source: 'user',
      sender: 'owner-1',
      agentId: 'agent-target',
    });

    // Replaying same inboundId with a new operationId must NOT run a second turn.
    const sent2 = (await h.callAs('alpha', TOPICS_METHODS.send, {
      operationId: 'op-dispatch-2-replay',
      topicId,
      inboundId,
      agentId: 'agent-target',
    })) as { turnId: string; status: string; deduplicated: boolean };
    expect(sent2.deduplicated).toBe(true);
    expect(sent2.turnId).toBe(sent1.turnId);
    expect(h.sendCalls).toHaveLength(1);

    // Replaying same operationId via ledger also must NOT run a second turn.
    const sent3 = (await h.callAs('alpha', TOPICS_METHODS.send, {
      operationId: 'op-dispatch-1',
      topicId,
      inboundId,
      agentId: 'agent-target',
      text: 'tampered text must be ignored when inboundId is used',
    })) as { turnId: string };
    expect(sent3.turnId).toBe(sent1.turnId);
    expect(h.sendCalls).toHaveLength(1);

    // Plugin offline: user message is kept and an explicit offline status notice is posted.
    h.readyPlugins.delete('alpha');
    const offlineMsg: InboundMessage = {
      ...inboundMsg,
      messageId: 'u-msg-2',
      content: 'Message while offline',
      timestamp: 1_700_000_001_000,
    };
    expect(h.manager.interceptInbound(offlineMsg)).toBe(true);
    expect(h.sendCalls).toHaveLength(1);
    expect(h.fake.sent).toHaveLength(1);
    expect(h.fake.sent[0]!.text).toContain('offline');

    // When plugin comes back online, the kept message is still in pendingInbound.
    h.readyPlugins.add('alpha');
    const afterReconnect = (await h.callAs('alpha', TOPICS_METHODS.get, { topicId })) as {
      pendingInbound: Array<{ text: string }>;
    };
    expect(afterReconnect.pendingInbound.map((i) => i.text)).toEqual(['Message while offline']);
  });

  it('B16: enforces human confirmation card by default (cancel, timeout, unavailable, and start)', async () => {
    const dir = mkDir();
    const h = makeHarness({ dir, confirmTimeoutMs: 5_000 });

    const primary = (await h.callAs('alpha', TOPICS_METHODS.ensure, {
      operationId: 'op-p',
      key: 'main',
      agentId: 'agent-main',
    })) as { topic: { topicId: string } };

    // 1. Cancel button refuses launch and opens 0 sessions.
    const cancelPromise = h.callAs('alpha', TOPICS_METHODS.open, {
      operationId: 'op-open-cancel',
      key: 'job-cancel',
      agentId: 'worker-1',
      parentTopicId: primary.topic.topicId,
      prompt: 'Do work',
    });
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(1));
    const cancelBtn = h.fake.cards[0]!.buttons.find((b) => b.id.endsWith(':cancel'))!;
    expect(cancelBtn.id.startsWith(PLUGIN_TOPIC_CONFIRM_PREFIX)).toBe(true);

    // Non-allowed user cannot approve/cancel.
    expect(h.manager.onButton(makeButtonClick(cancelBtn.id, 'stranger'))).toBe(true);
    // Allowed user cancels.
    expect(h.manager.onButton(makeButtonClick(cancelBtn.id, 'owner-1'))).toBe(true);

    await expect(cancelPromise).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'confirmation_declined' },
    });
    expect(h.openCalls).toHaveLength(1); // only primary, 0 work sessions

    // 2. Timeout refuses launch and opens 0 sessions.
    const timeoutPromise = h.callAs('alpha', TOPICS_METHODS.open, {
      operationId: 'op-open-timeout',
      key: 'job-timeout',
      agentId: 'worker-1',
      parentTopicId: primary.topic.topicId,
      prompt: 'Do work',
    });
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(2));
    h.clock.advance(5_001);
    await expect(timeoutPromise).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'confirmation_timeout' },
    });
    expect(h.openCalls).toHaveLength(1);

    // 3. Start button approves launch, creates child work session with model/effort/cwd/title and runs prompt.
    const startPromise = h.callAs('alpha', TOPICS_METHODS.open, {
      operationId: 'op-open-ok',
      key: 'job-ok',
      agentId: 'worker-1',
      parentTopicId: primary.topic.topicId,
      model: 'model-fast',
      effort: 'high',
      cwd: '/tmp/repo',
      title: 'Job OK',
      prompt: 'Inspect build',
    });
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(3));
    const startBtn = h.fake.cards[2]!.buttons.find((b) => b.id.endsWith(':start'))!;
    expect(h.manager.onButton(makeButtonClick(startBtn.id, 'owner-1'))).toBe(true);

    const opened = (await startPromise) as {
      topic: {
        topicId: string;
        role: string;
        parentTopicId: string;
        model: string;
        effort: string;
        cwd: string;
      };
      created: boolean;
      turn: { turnId: string; status: string };
    };
    expect(opened.created).toBe(true);
    expect(opened.topic.role).toBe('work');
    expect(opened.topic.parentTopicId).toBe(primary.topic.topicId);
    expect(opened.topic.model).toBe('model-fast');
    expect(opened.topic.effort).toBe('high');
    expect(opened.topic.cwd).toBe('/tmp/repo');
    expect(opened.turn.status).toBe('started');
    expect(h.openCalls).toHaveLength(2);
    expect(h.sendCalls).toHaveLength(1);

    // 4. Duplicate topics.open with same key does NOT open a second session or prompt again.
    const dup = (await h.callAs('alpha', TOPICS_METHODS.open, {
      operationId: 'op-open-ok-dup',
      key: 'job-ok',
      agentId: 'worker-1',
      parentTopicId: primary.topic.topicId,
    })) as { topic: { topicId: string }; created: boolean };
    expect(dup.created).toBe(false);
    expect(dup.topic.topicId).toBe(opened.topic.topicId);
    expect(h.openCalls).toHaveLength(2);
    expect(h.fake.cards).toHaveLength(3);

    // 5. Turn outcomes: done, failed, stopped are clearly distinguished and retrievable.
    h.manager.onTurnStarted(opened.topic.topicId);
    h.manager.onTurnEnded(opened.topic.topicId, { kind: 'done', text: 'All green', turn: 1 });
    const doneTurn = (await h.callAs('alpha', TOPICS_METHODS.getTurn, {
      topicId: opened.topic.topicId,
      turnId: opened.turn.turnId,
    })) as { turn: { status: string; reply: string; turnSeq: number } };
    expect(doneTurn.turn.status).toBe('done');
    expect(doneTurn.turn.reply).toBe('All green');
    expect(doneTurn.turn.turnSeq).toBe(1);

    const failSend = (await h.callAs('alpha', TOPICS_METHODS.send, {
      operationId: 'op-send-fail',
      topicId: opened.topic.topicId,
      text: 'Second step',
    })) as { turnId: string };
    h.manager.onTurnStarted(opened.topic.topicId);
    h.manager.onTurnEnded(opened.topic.topicId, {
      kind: 'failed',
      error: new Error('rate limit exceeded'),
      turn: 2,
    });
    const failedTurn = (await h.callAs('alpha', TOPICS_METHODS.getTurn, {
      topicId: opened.topic.topicId,
      turnId: failSend.turnId,
    })) as { turn: { status: string; error: string } };
    expect(failedTurn.turn.status).toBe('failed');
    expect(failedTurn.turn.error).toContain('rate limit');

    const stopSend = (await h.callAs('alpha', TOPICS_METHODS.send, {
      operationId: 'op-send-stop',
      topicId: opened.topic.topicId,
      text: 'Third step',
    })) as { turnId: string };
    h.manager.onTurnStarted(opened.topic.topicId);
    h.manager.onTurnEnded(opened.topic.topicId, { kind: 'stopped', turn: 3 });
    const stoppedTurn = (await h.callAs('alpha', TOPICS_METHODS.getTurn, {
      topicId: opened.topic.topicId,
      turnId: stopSend.turnId,
    })) as { turn: { status: string; turnSeq: number } };
    expect(stoppedTurn.turn.status).toBe('stopped');
    expect(stoppedTurn.turn.turnSeq).toBe(3);

    // 6. Close releases runtime resources while preserving persisted topic record.
    const closed = (await h.callAs('alpha', TOPICS_METHODS.close, {
      operationId: 'op-close-ok',
      topicId: opened.topic.topicId,
    })) as { closed: boolean };
    expect(closed.closed).toBe(true);
    expect(h.closedKeys).toEqual([opened.topic.topicId]);
    expect(h.store.managedOf(opened.topic.topicId)?.key).toBe('job-ok');

    // 7. After gateway restart, plugin still recognizes its opened work session via list/open.
    const hRestart = makeHarness({ dir });
    const listed = (await hRestart.callAs('alpha', TOPICS_METHODS.list, { role: 'work' })) as {
      topics: Array<{ topicId: string; key: string }>;
    };
    expect(listed.topics).toHaveLength(1);
    expect(listed.topics[0]!.topicId).toBe(opened.topic.topicId);
    expect(listed.topics[0]!.key).toBe('job-ok');
  });

  it('no Start / Cancel card outlives what it asks: the permission taken back while it is posted, the session opened anew', async () => {
    const revoked: Array<(grantId: string) => void> = [];
    const h = makeHarness({
      dir: mkDir(),
      authorizer: (req) => ({ decision: req.grantId === 'new' ? 'allow' : 'confirm' }),
      onGrantRevoked: (listener) => {
        revoked.push(listener);
        return () => {};
      },
    });
    const open = (operationId: string, grantId: string) => {
      const opening = h.callAs('alpha', TOPICS_METHODS.open, { operationId, key: 'check', agentId: 'worker-1', grantId });
      opening.catch(() => {}); // looked at below, once the next one is under way
      return opening;
    };
    const buttonsLeft = () => h.fake.cards.filter((c) => (c.edits.at(-1)?.buttons ?? c.buttons).length > 0);

    // Taken back while the card is on its way out.
    let out = (): void => {};
    vi.mocked(h.fake.adapter.sendButtons).mockImplementationOnce(async (address, text, buttons) => {
      await new Promise<void>((done) => (out = done));
      h.fake.cards.push({ address, text, buttons, edits: [] });
      return { address, messageId: 'slow' };
    });
    const first = open('op-1', 'old');
    await vi.waitFor(() => expect(h.fake.adapter.sendButtons).toHaveBeenCalledTimes(1));
    for (const tell of revoked) tell('old');
    out();
    await expect(first).rejects.toMatchObject({ data: { reason: 'confirmation_declined' } });
    expect(h.fake.cards).toHaveLength(1);
    expect(buttonsLeft()).toEqual([]);

    // Asked for under the permission that is gone, asked again, and then opened under the new one.
    const second = open('op-2', 'old');
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(2));
    const third = open('op-3', 'old');
    await expect(second).rejects.toMatchObject({ data: { reason: 'confirmation_withdrawn' } });
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(3));
    const start = h.fake.cards[2]!.buttons.find((b) => b.id.endsWith(':start'))!;
    expect(await open('op-4', 'new')).toMatchObject({ created: true });
    await expect(third).rejects.toMatchObject({ data: { reason: 'confirmation_withdrawn' } });
    expect(h.fake.cards[2]!.edits.at(-1)?.buttons).toEqual([]);
    h.manager.onButton(makeButtonClick(start.id));
    expect(h.openCalls).toHaveLength(1);

    // The same for a message: asked for under the one that is gone, then sent under the new one.
    const topicId = h.store.findManaged('alpha', 'check')!.conversationId;
    const send = (operationId: string, grantId: string) => {
      const sending = h.callAs('alpha', TOPICS_METHODS.send, { operationId, topicId, text: 'go on', grantId });
      sending.catch(() => {});
      return sending;
    };
    const asked = send('op-5', 'old');
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(4));
    await send('op-6', 'new');
    await expect(asked).rejects.toMatchObject({ data: { reason: 'confirmation_withdrawn' } });
    expect(h.fake.cards[3]!.edits.at(-1)?.buttons).toEqual([]);
  });

  it('B16: refuses launch when confirmation channel lacks button capability (failure to ask never becomes yes)', async () => {
    const dir = mkDir();
    const h = makeHarness({ dir, buttons: false });
    await expect(
      h.callAs('alpha', TOPICS_METHODS.open, {
        operationId: 'op-no-buttons',
        key: 'job-no-buttons',
        agentId: 'worker-1',
        prompt: 'Do work',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'confirmation_unavailable' },
    });
    expect(h.openCalls).toHaveLength(0);
  });

  it('B02/B16: isolates gateway.topics event delivery and snapshots per owning plugin', async () => {
    const dir = mkDir();
    const h = makeHarness({ dir, authorizer: () => ({ decision: 'allow' }) });

    const opened = (await h.callAs('alpha', TOPICS_METHODS.open, {
      operationId: 'op-evt-1',
      key: 'job-evt',
      agentId: 'worker-1',
    })) as { topic: { topicId: string } };

    // Alpha snapshot succeeds; beta snapshot on alpha's topic fails with -32008.
    const alphaSnap = await h.eventBus.snapshot(
      TOPICS_EVENT_SOURCE,
      opened.topic.topicId,
      'alpha'
    );
    expect((alphaSnap.data as { topic: { topicId: string } }).topic.topicId).toBe(
      opened.topic.topicId
    );
    await expect(
      h.eventBus.snapshot(TOPICS_EVENT_SOURCE, opened.topic.topicId, 'beta')
    ).rejects.toBeInstanceOf(PluginRpcError);

    // Event visibility filter only delivers turnEnded to alpha, not beta.
    const deliveredToBeta: unknown[] = [];
    const deliveredToAlpha: unknown[] = [];
    await h.eventBus.subscribe(
      {
        pluginId: 'alpha',
        closed: false,
        request: async (_m, p) => {
          deliveredToAlpha.push(p);
          return {} as never;
        },
      },
      { source: TOPICS_EVENT_SOURCE }
    );
    await h.eventBus.subscribe(
      {
        pluginId: 'beta',
        closed: false,
        request: async (_m, p) => {
          deliveredToBeta.push(p);
          return {} as never;
        },
      },
      { source: TOPICS_EVENT_SOURCE }
    );

    h.manager.onTurnEnded(opened.topic.topicId, { kind: 'done', text: 'secret result', turn: 1 });
    await vi.waitFor(() => expect(deliveredToAlpha.length).toBeGreaterThan(0));
    expect(deliveredToBeta).toHaveLength(0);
    const firstBatch = deliveredToAlpha[0] as { events: Array<{ type: string; data: { reply: string } }> };
    expect(firstBatch.events[0]!.type).toBe(TOPIC_EVENT_TYPES.turnEnded);
    expect(firstBatch.events[0]!.data.reply).toBe('secret result');
  });

  it('says how many background tasks an agent has left, and nothing where the gateway cannot tell', async () => {
    const h = makeHarness({ dir: mkDir(), authorizer: () => ({ decision: 'allow' }) });
    const { topic } = (await h.callAs('alpha', TOPICS_METHODS.open, {
      operationId: 'op-bg-1',
      key: 'job-bg',
      agentId: 'worker-1',
      prompt: 'build it',
    })) as { topic: { topicId: string } };
    const events: Array<Record<string, unknown>> = [];
    await h.eventBus.subscribe(
      {
        pluginId: 'alpha',
        closed: false,
        request: async (_m, p) => {
          events.push(...(p as { events: Array<{ type: string; data: Record<string, unknown> }> }).events.filter((e) => e.type === TOPIC_EVENT_TYPES.turnEnded).map((e) => e.data));
          return {} as never;
        },
      },
      { source: TOPICS_EVENT_SOURCE }
    );
    const look = async () =>
      (await h.callAs('alpha', TOPICS_METHODS.get, { topicId: topic.topicId })) as { topic: Record<string, unknown>; latestTurn: Record<string, unknown> };

    h.background.tasks = 2;
    h.manager.onTurnEnded(topic.topicId, { kind: 'done', text: 'it runs' });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ status: 'done', backgroundTasks: 2 });
    // The state says what is left now, the turn what was left as it ended.
    h.background.tasks = 0;
    expect(await look()).toMatchObject({ topic: { busy: false, backgroundTasks: 0 }, latestTurn: { backgroundTasks: 2 } });

    // An agent that does not say, or that does not run here since a restart: that is not "none".
    h.background.tasks = undefined;
    h.manager.onTurnEnded(topic.topicId, { kind: 'done', text: '' });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1]).not.toHaveProperty('backgroundTasks');
    const seen = await look();
    expect(seen.topic).not.toHaveProperty('backgroundTasks');
    expect(seen.latestTurn).not.toHaveProperty('backgroundTasks');
  });

  it('persists pinned flag on ensureTopic and updates it on subsequent ensure (B04)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-b04-'));
    try {
      const h = makeHarness({ dir });
      const created = (await h.manager.ensureTopic('alpha', {
        key: 'main',
        agentId: 'assistant-a',
        title: 'Assistant',
        pinned: true,
      })) as { topic: { topicId: string; pinned?: boolean }; created: boolean };
      expect(created.created).toBe(true);
      expect(created.topic.pinned).toBe(true);

      // Reload ConversationStore from disk to confirm pinned survives restart.
      const reloaded = new ConversationStore(h.storeFile);
      expect(reloaded.managedOf(created.topic.topicId)?.pinned).toBe(true);

      // Subsequent ensure can toggle pinned off while preserving topic identity.
      const updated = (await h.manager.ensureTopic('alpha', {
        key: 'main',
        agentId: 'assistant-a',
        pinned: false,
      })) as { topic: { topicId: string; pinned?: boolean }; created: boolean };
      expect(updated.created).toBe(false);
      expect(updated.topic.topicId).toBe(created.topic.topicId);
      expect(updated.topic.pinned).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists scopeId on ensureTopic and preserves it across subsequent ensures', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-ensure-scope-'));
    try {
      const h = makeHarness({ dir });
      const created = (await h.callAs('alpha', TOPICS_METHODS.ensure, {
        operationId: 'op-ensure-scope-1',
        key: 'iter:i1:main',
        role: 'primary',
        agentId: 'assistant-a',
        scopeId: 'i1',
      })) as { topic: { topicId: string }; created: boolean };
      expect(created.created).toBe(true);
      expect(h.store.managedOf(created.topic.topicId)?.scopeId).toBe('i1');

      const reloaded = new ConversationStore(h.storeFile);
      expect(reloaded.managedOf(created.topic.topicId)?.scopeId).toBe('i1');

      const updated = (await h.callAs('alpha', TOPICS_METHODS.ensure, {
        operationId: 'op-ensure-scope-2',
        key: 'iter:i1:main',
        role: 'primary',
        agentId: 'assistant-a',
        pinned: true,
      })) as { topic: { topicId: string; pinned?: boolean }; created: boolean };
      expect(updated.created).toBe(false);
      expect(updated.topic.topicId).toBe(created.topic.topicId);
      expect(h.store.managedOf(created.topic.topicId)?.scopeId).toBe('i1');
      expect(h.store.managedOf(created.topic.topicId)?.pinned).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records read-only per-turn token and cost usage on topic turns and turn.ended events (G1)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-g1-usage-'));
    try {
      const h = makeHarness({ dir });
      const opened = (await h.callAs('alpha', TOPICS_METHODS.ensure, {
        operationId: 'op-usage-topic',
        key: 'usage-main',
        agentId: 'assistant-a',
      })) as { topic: { topicId: string } };
      const sent = (await h.callAs('alpha', TOPICS_METHODS.send, {
        operationId: 'op-usage-turn-1',
        topicId: opened.topic.topicId,
        text: 'Count my tokens',
      })) as { turnId: string };

      h.manager.onTurnStarted(opened.topic.topicId);
      h.manager.onTurnUsage(opened.topic.topicId, {
        session: 'internal-harness-session-id',
        tokens: { total: 1500, input: 800, cacheRead: 400, cacheWrite: 100, output: 200 },
        tokensShort: true,
        sessionCost: { amount: 0.042, currency: 'USD' },
        subagents: 1,
      });
      h.manager.onTurnEnded(opened.topic.topicId, { kind: 'done', text: 'Done', turn: 1 });

      const gotTurn = (await h.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId: opened.topic.topicId,
        turnId: sent.turnId,
      })) as {
        turn: {
          turnId: string;
          usage?: {
            tokens?: { total: number; input: number; cacheRead: number; cacheWrite: number; output: number };
            tokensShort?: boolean;
            sessionCost?: { amount: number; currency: string };
            subagents: number;
            session?: string;
          };
        };
      };
      expect(gotTurn.turn.usage).toEqual({
        tokens: { total: 1500, input: 800, cacheRead: 400, cacheWrite: 100, output: 200 },
        tokensShort: true,
        sessionCost: { amount: 0.042, currency: 'USD' },
        subagents: 1,
      });
      expect(gotTurn.turn.usage?.session).toBeUndefined();

      const gotTopic = (await h.callAs('alpha', TOPICS_METHODS.get, {
        topicId: opened.topic.topicId,
      })) as { latestTurn?: { usage?: { tokens?: { total: number } } } };
      expect(gotTopic.latestTurn?.usage?.tokens?.total).toBe(1500);

      // When harness does not report tokens, omit tokens rather than fabricating zero.
      const sent2 = (await h.callAs('alpha', TOPICS_METHODS.send, {
        operationId: 'op-usage-turn-2',
        topicId: opened.topic.topicId,
        text: 'No token report',
      })) as { turnId: string };
      h.manager.onTurnStarted(opened.topic.topicId);
      h.manager.onTurnUsage(opened.topic.topicId, {
        session: 'internal-harness-session-id',
        subagents: 0,
      });
      h.manager.onTurnEnded(opened.topic.topicId, { kind: 'done', text: 'Done 2', turn: 2 });
      const gotTurn2 = (await h.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId: opened.topic.topicId,
        turnId: sent2.turnId,
      })) as { turn: { usage?: { tokens?: unknown; subagents: number } } };
      expect(gotTurn2.turn.usage).toEqual({ subagents: 0 });
      expect(gotTurn2.turn.usage?.tokens).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns full reply from history when includeFullReply is set, survives restart, distinguishes empty/unavailable/truncated, and enforces ownership', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-topics-full-reply-'));
    const historyFile = path.join(dir, 'history.db');
    const history = new HistoryStore(historyFile);
    try {
      const h1 = makeHarness({
        dir,
        authorizer: () => ({ decision: 'allow' }),
        readTurnFromHistory: (key, seq) => history.turnReply(key, seq ?? 'last'),
      });
      const opened = (await h1.callAs('alpha', TOPICS_METHODS.open, {
        operationId: 'op-full-open-1',
        key: 'task-full-1',
        agentId: 'worker-a',
        prompt: 'Implement feature and report.',
      })) as { topic: { topicId: string }; turn: { turnId: string } };
      const topicId = opened.topic.topicId;
      const turn1Id = opened.turn.turnId;

      // Record a 10,000-char reply ending in a code block in history.db, while TurnEnd keeps only 4,000 chars.
      const tailBlock = '\n```json\n{"delivered":true,"commit":"9f8e7d6"}\n```';
      const fullReply10k = `${'a'.repeat(10_000)}${tailBlock}`;
      const sid = history.session({ key: topicId, platform: 'web', agent: 'worker-a', at: h1.clock.now() })!;
      const hTurn1 = history.startTurn(sid, { agent: 'worker-a', generation: 0, trigger: 'person', at: h1.clock.now() })!;
      history.message(sid, { ts: h1.clock.now() + 1, role: 'agent', kind: 'normal', text: fullReply10k, turn: hTurn1 });
      history.endTurn(hTurn1, { outcome: 'done', at: h1.clock.now() + 2 });
      const seq1 = history.turnSeq(hTurn1)!;
      expect(seq1).toBe(1);

      h1.manager.onTurnStarted(topicId);
      h1.manager.onTurnEnded(topicId, { kind: 'done', text: fullReply10k.slice(0, 4_000), turn: seq1 });

      // Default call keeps existing bounded reply and omits fullReply fields.
      const defaultRes = (await h1.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId,
        turnId: turn1Id,
      })) as { turn: { reply?: string; turnSeq?: number }; fullReplyStatus?: string; fullReply?: string };
      expect(defaultRes.turn.reply?.length).toBe(4_000);
      expect(defaultRes.turn.reply?.endsWith(tailBlock)).toBe(false);
      expect(defaultRes.fullReplyStatus).toBeUndefined();
      expect(defaultRes.fullReply).toBeUndefined();

      // With includeFullReply: true, returns the full 10k reply including the trailing code block.
      const fullRes = (await h1.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId,
        turnId: turn1Id,
        includeFullReply: true,
      })) as { turn: { reply?: string; turnSeq?: number }; fullReplyStatus?: string; fullReply?: string };
      expect(fullRes.fullReplyStatus).toBe('complete');
      expect(fullRes.fullReply).toBe(fullReply10k);
      expect(fullRes.turn.reply).toBe(fullReply10k);
      expect(fullRes.fullReply?.endsWith(tailBlock)).toBe(true);

      // Turn 2: empty reply (tool-only turn, no agent message row in history).
      const sent2 = (await h1.callAs('alpha', TOPICS_METHODS.send, {
        operationId: 'op-full-send-2',
        topicId,
        text: 'Run check silently',
      })) as { turnId: string };
      const hTurn2 = history.startTurn(sid, { agent: 'worker-a', generation: 0, trigger: 'person', at: h1.clock.now() + 10 })!;
      history.message(sid, { ts: h1.clock.now() + 11, role: 'tool', kind: 'normal', text: 'Bash: git status', turn: hTurn2 });
      history.endTurn(hTurn2, { outcome: 'done', at: h1.clock.now() + 12 });
      const seq2 = history.turnSeq(hTurn2)!;
      h1.manager.onTurnStarted(topicId);
      h1.manager.onTurnEnded(topicId, { kind: 'done', text: '', turn: seq2 });

      const emptyRes = (await h1.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId,
        turnId: sent2.turnId,
        includeFullReply: true,
      })) as { turn?: { reply?: string }; fullReplyStatus?: string; fullReply?: string };
      expect(emptyRes.fullReplyStatus).toBe('empty');
      expect(emptyRes.fullReply).toBe('');
      expect(emptyRes.turn?.reply).toBe('');

      // Turn 3: exceeds 200k cap -> truncated.
      const sent3 = (await h1.callAs('alpha', TOPICS_METHODS.send, {
        operationId: 'op-full-send-3',
        topicId,
        text: 'Dump huge report',
      })) as { turnId: string };
      const hugeReply = 'z'.repeat(READ_CHAR_BUDGET + 250);
      const hTurn3 = history.startTurn(sid, { agent: 'worker-a', generation: 0, trigger: 'person', at: h1.clock.now() + 20 })!;
      history.message(sid, { ts: h1.clock.now() + 21, role: 'agent', kind: 'normal', text: hugeReply, turn: hTurn3 });
      history.endTurn(hTurn3, { outcome: 'done', at: h1.clock.now() + 22 });
      const seq3 = history.turnSeq(hTurn3)!;
      h1.manager.onTurnStarted(topicId);
      h1.manager.onTurnEnded(topicId, { kind: 'done', text: hugeReply.slice(0, 4_000), turn: seq3 });

      const truncRes = (await h1.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId,
        turnId: sent3.turnId,
        includeFullReply: true,
      })) as { turn?: { reply?: string }; fullReplyStatus?: string; fullReply?: string };
      expect(truncRes.fullReplyStatus).toBe('truncated');
      expect(truncRes.fullReply?.length).toBe(READ_CHAR_BUDGET);
      expect(truncRes.turn?.reply?.length).toBe(READ_CHAR_BUDGET);

      // Missing turn -> unavailable (distinct from empty).
      const missingRes = (await h1.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId,
        turnSeq: 99,
        includeFullReply: true,
      })) as { turn?: unknown; fullReplyStatus?: string; fullReply?: string };
      expect(missingRes.fullReplyStatus).toBe('unavailable');
      expect(missingRes.fullReply).toBeUndefined();
      expect(missingRes.turn).toBeUndefined();

      // Simulate gateway restart: fresh ConversationStore + PluginTopicManager on same dir, keeping history.db.
      const h2 = makeHarness({
        dir,
        authorizer: () => ({ decision: 'allow' }),
        readTurnFromHistory: (key, seq) => history.turnReply(key, seq ?? 'last'),
      });

      // By turnSeq after restart -> full 10k reply recovered.
      const afterBySeq = (await h2.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId,
        turnSeq: seq1,
        includeFullReply: true,
      })) as { turn?: { turnId: string; turnSeq?: number; reply?: string }; fullReplyStatus?: string; fullReply?: string };
      expect(afterBySeq.fullReplyStatus).toBe('complete');
      expect(afterBySeq.fullReply).toBe(fullReply10k);
      expect(afterBySeq.turn?.turnId).toBe('history-1');
      expect(afterBySeq.turn?.turnSeq).toBe(1);

      // By history-<seq> turnId after restart -> full 10k reply recovered.
      const afterByHistoryId = (await h2.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId,
        turnId: 'history-1',
        includeFullReply: true,
      })) as { turn?: { turnId: string; reply?: string }; fullReplyStatus?: string; fullReply?: string };
      expect(afterByHistoryId.fullReplyStatus).toBe('complete');
      expect(afterByHistoryId.fullReply).toBe(fullReply10k);

      // Pre-restart turn-<uuid> after restart -> unavailable (no separate persistence).
      const afterByOldUuid = (await h2.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId,
        turnId: turn1Id,
        includeFullReply: true,
      })) as { turn?: unknown; fullReplyStatus?: string; fullReply?: string };
      expect(afterByOldUuid.fullReplyStatus).toBe('unavailable');
      expect(afterByOldUuid.fullReply).toBeUndefined();
      expect(afterByOldUuid.turn).toBeUndefined();

      // Default call without includeFullReply after restart still bounds reply to 4,000 chars.
      const afterDefault = (await h2.callAs('alpha', TOPICS_METHODS.getTurn, {
        topicId,
        turnSeq: seq1,
      })) as { turn?: { reply?: string }; fullReplyStatus?: string; fullReply?: string };
      expect(afterDefault.turn?.reply?.length).toBe(4_000);
      expect(afterDefault.fullReplyStatus).toBeUndefined();
      expect(afterDefault.fullReply).toBeUndefined();

      // Ownership check still blocks foreign plugins.
      await expect(
        h2.callAs('beta', TOPICS_METHODS.getTurn, {
          topicId,
          turnSeq: seq1,
          includeFullReply: true,
        })
      ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
    } finally {
      history.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists scopeId and purpose across restart without setting parentTopicId for display grouping', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-plugin-topics-group-'));
    try {
      const h1 = makeHarness({ dir, authorizer: () => ({ decision: 'allow' }) });
      const mgr = (await h1.callAs('iteration', TOPICS_METHODS.open, {
        operationId: 'op-group-mgr-1',
        key: 'iter:it-1:manager',
        agentId: 'cc',
        scopeId: 'it-1',
        purpose: 'manager',
        title: 'Demo · main agent',
      })) as { topic: { topicId: string } };
      const work = (await h1.callAs('iteration', TOPICS_METHODS.open, {
        operationId: 'op-group-work-1',
        key: 'iter:it-1:t1:work',
        agentId: 'cc',
        scopeId: 'it-1',
        purpose: 'work',
        title: 'Demo · task 1',
      })) as { topic: { topicId: string } };

      // Reload fresh ConversationStore from disk to simulate restart
      const h2 = makeHarness({ dir, authorizer: () => ({ decision: 'allow' }) });
      const mgrRec = h2.store.recordOf(mgr.topic.topicId)?.managed;
      const workRec = h2.store.recordOf(work.topic.topicId)?.managed;
      expect(mgrRec).toMatchObject({ pluginId: 'iteration', scopeId: 'it-1', purpose: 'manager' });
      expect(workRec).toMatchObject({ pluginId: 'iteration', scopeId: 'it-1', purpose: 'work' });
      expect(mgrRec?.parentTopicId).toBeUndefined();
      expect(workRec?.parentTopicId).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records, updates, and persists changesDir on topics.open and topics.send', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-plugin-topics-changesdir-'));
    try {
      const h1 = makeHarness({ dir, authorizer: () => ({ decision: 'allow' }) });
      const opened = (await h1.callAs('demo', TOPICS_METHODS.open, {
        operationId: 'op-cd-open-1',
        key: 'job:1',
        agentId: 'worker-1',
        cwd: '/tmp/repo',
        changesDir: '/tmp/repo/.worktrees/t1',
      })) as { topic: { topicId: string; cwd?: string; changesDir?: string }; created: boolean };
      expect(opened.created).toBe(true);
      expect(opened.topic.cwd).toBe('/tmp/repo');
      expect(opened.topic.changesDir).toBe('/tmp/repo/.worktrees/t1');

      // Re-opening existing key with a new changesDir updates it in place
      const reopened = (await h1.callAs('demo', TOPICS_METHODS.open, {
        operationId: 'op-cd-open-2',
        key: 'job:1',
        agentId: 'worker-1',
        cwd: '/tmp/repo',
        changesDir: '/tmp/repo/.worktrees/t2',
      })) as { topic: { topicId: string; changesDir?: string }; created: boolean };
      expect(reopened.created).toBe(false);
      expect(reopened.topic.changesDir).toBe('/tmp/repo/.worktrees/t2');

      // topics.send with a new changesDir updates it before dispatching the turn
      await h1.callAs('demo', TOPICS_METHODS.send, {
        operationId: 'op-cd-send-1',
        topicId: opened.topic.topicId,
        text: 'do work',
        changesDir: '/tmp/repo/.worktrees/t3',
      });
      expect(h1.store.managedOf(opened.topic.topicId)?.changesDir).toBe('/tmp/repo/.worktrees/t3');

      // Persists across restart
      const h2 = makeHarness({ dir, authorizer: () => ({ decision: 'allow' }) });
      expect(h2.store.managedOf(opened.topic.topicId)?.changesDir).toBe('/tmp/repo/.worktrees/t3');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts sendRequest.instructions from protocol/gateway-plugins/v1/payloads/topics-manage.json', async () => {
    const fixturePath = path.resolve(import.meta.dirname, '../../../protocol/gateway-plugins/v1/payloads/topics-manage.json');
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
      sendRequest: { instructions?: string; agentId?: string };
    };
    expect(typeof fixture.sendRequest.instructions).toBe('string');
    expect(fixture.sendRequest.instructions!.length).toBeGreaterThan(0);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-topics-'));
    try {
      const h = makeHarness({ dir });
      const ensured = (await h.callAs('alpha', TOPICS_METHODS.ensure, {
        operationId: 'op-fixture-ensure',
        key: 'main',
        role: 'primary',
        agentId: 'worker-1',
        title: 'Primary',
      })) as { topic: { topicId: ConversationId; thread: string } };
      const inboundMsg: InboundMessage = {
        conversation: {
          platform: 'web',
          channel: 'main',
          thread: ensured.topic.thread,
          kind: 'direct',
          user: 'owner-1',
        },
        messageId: 'u-fix-1',
        content: 'hello',
        timestamp: 1_700_000_000_500,
      };
      expect(h.manager.interceptInbound(inboundMsg)).toBe(true);
      const detail = (await h.callAs('alpha', TOPICS_METHODS.get, { topicId: ensured.topic.topicId })) as {
        pendingInbound: Array<{ inboundId: string }>;
      };
      await h.callAs('alpha', TOPICS_METHODS.send, {
        operationId: 'op-fixture-send',
        topicId: ensured.topic.topicId,
        inboundId: detail.pendingInbound[0]!.inboundId,
        instructions: fixture.sendRequest.instructions,
      });
      expect(h.sendCalls).toHaveLength(1);
      expect(h.sendCalls[0]!.source).toBe('user');
      expect(h.sendCalls[0]!.text).toBe('hello');
      expect(h.sendCalls[0]!.instructions).toBe(fixture.sendRequest.instructions);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('paginates topics.list with limit/cursor/nextCursor while keeping unpaginated calls unchanged', async () => {
    const fixturePath = path.resolve(import.meta.dirname, '../../../protocol/gateway-plugins/v1/payloads/topics-manage.json');
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
      listRequest: { includeOrdinary?: boolean; limit?: number; cursor?: string };
      listResult: { topics: Array<{ topicId: string }>; nextCursor?: string };
    };
    expect(fixture.listRequest.limit).toBe(100);
    expect(fixture.listResult.nextCursor).toBe('web:t:main:th-101');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-topics-page-'));
    try {
      const ordinary = Array.from({ length: 12 }, (_, idx) => {
        const id = `web:t:main:ord-${String(idx + 1).padStart(3, '0')}`;
        return {
          conversationId: id as ConversationId,
          record: {
            agent: 'worker-1',
            agentSessions: {},
            title: `Ordinary topic ${idx + 1}`,
            lane: { platform: 'web', channel: 'main', thread: `ord-${String(idx + 1).padStart(3, '0')}` },
          },
        };
      });
      let removedId: string | undefined;
      const h = makeHarness({
        dir,
        canObserveOrdinaryTopics: () => true,
        listOrdinaryTopics: () => ordinary.filter((item) => item.conversationId !== removedId),
      });

      // Unpaginated call omits nextCursor and returns all topics as before.
      const unpaginated = (await h.callAs('alpha', TOPICS_METHODS.list, { includeOrdinary: true })) as {
        topics: Array<{ topicId: string }>;
        nextCursor?: string;
      };
      expect(unpaginated.topics).toHaveLength(12);
      expect(unpaginated.nextCursor).toBeUndefined();

      // Paginated walk with limit=5 traverses all 12 items deterministically across 3 pages.
      const collected: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = (await h.callAs('alpha', TOPICS_METHODS.list, {
          includeOrdinary: true,
          limit: 5,
          ...(cursor ? { cursor } : {}),
        })) as { topics: Array<{ topicId: string }>; nextCursor?: string };
        pages += 1;
        collected.push(...page.topics.map((t) => t.topicId));
        // Delete the cursor item before requesting the next page to verify keyset resilience.
        if (pages === 1 && page.nextCursor) {
          removedId = page.nextCursor;
        }
        cursor = page.nextCursor;
      } while (cursor);

      expect(pages).toBe(3);
      expect(collected).toEqual(ordinary.map((o) => o.conversationId));

      // Cursor past the end returns empty page with no nextCursor.
      const empty = (await h.callAs('alpha', TOPICS_METHODS.list, {
        includeOrdinary: true,
        limit: 5,
        cursor: 'zzz',
      })) as { topics: Array<{ topicId: string }>; nextCursor?: string };
      expect(empty.topics).toEqual([]);
      expect(empty.nextCursor).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('splits paginated topics.list pages by byte budget when topic summaries are large', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-topics-budget-'));
    try {
      const longTitle = '摘要'.repeat(600); // ~3.6 KiB UTF-8 per topic
      const ordinary = Array.from({ length: 300 }, (_, idx) => {
        const id = `web:t:main:big-${String(idx + 1).padStart(4, '0')}`;
        return {
          conversationId: id as ConversationId,
          record: {
            agent: 'worker-1',
            agentSessions: {},
            title: `${longTitle}-${idx + 1}`,
            cwd: '/tmp/workspace/very/long/project/directory/path/for/testing',
            lane: { platform: 'web', channel: 'main', thread: `big-${String(idx + 1).padStart(4, '0')}` },
          },
        };
      });
      const h = makeHarness({
        dir,
        canObserveOrdinaryTopics: () => true,
        listOrdinaryTopics: () => ordinary,
      });

      const collected: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = (await h.callAs('alpha', TOPICS_METHODS.list, {
          includeOrdinary: true,
          limit: 500,
          ...(cursor ? { cursor } : {}),
        })) as { topics: Array<{ topicId: string }>; nextCursor?: string };
        const frameBytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: page }), 'utf8');
        expect(frameBytes).toBeLessThan(1 << 20);
        pages += 1;
        collected.push(...page.topics.map((t) => t.topicId));
        cursor = page.nextCursor;
      } while (cursor);

      expect(pages).toBeGreaterThan(1);
      expect(collected).toHaveLength(300);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('S12: syncs super-agent primary topic title without [agent] prefix, upgrades legacy title, preserves manual rename, and leaves other plugins unchanged', async () => {
    const dir = mkDir();
    const h = makeHarness({ dir, readyPlugins: new Set(['super-agent', 'alpha']) });

    const created = (await h.callAs('super-agent', TOPICS_METHODS.ensure, {
      operationId: 'op-sa-1',
      key: 'primary',
      agentId: 'agent-a',
      title: 'Super Agent',
    })) as { topic: { topicId: string }; created: boolean };
    expect(created.created).toBe(true);
    expect(h.store.conversationTitle(created.topic.topicId)).toBe('Super Agent');

    // Changing agent + title updates title without [agent] prefix via adapter.renameThread and history.
    await h.callAs('super-agent', TOPICS_METHODS.ensure, {
      operationId: 'op-sa-2',
      key: 'primary',
      agentId: 'agent-b',
      title: 'Ops Desk',
    });
    expect(h.store.conversationTitle(created.topic.topicId)).toBe('Ops Desk');
    expect(h.historyTitles.get(created.topic.topicId)).toBe('Ops Desk');
    expect(h.fake.renamed.at(-1)?.name).toBe('Ops Desk');

    // Manual rename is preserved across subsequent primary.title changes.
    h.store.setConversationTitle(created.topic.topicId, 'agent-b', 'My Custom Title', true);
    const renameCountBefore = h.fake.renamed.length;
    await h.callAs('super-agent', TOPICS_METHODS.ensure, {
      operationId: 'op-sa-3',
      key: 'primary',
      agentId: 'agent-b',
      title: 'Should Not Overwrite',
    });
    expect(h.store.conversationTitle(created.topic.topicId)).toBe('My Custom Title');
    expect(h.fake.renamed.length).toBe(renameCountBefore);

    // Legacy "[agent-a] 管家" title upgrades automatically.
    const dirLegacy = mkDir();
    const hLegacy = makeHarness({ dir: dirLegacy, readyPlugins: new Set(['super-agent']) });
    hLegacy.store.setManaged(
      'web:t:main:th-legacy',
      'agent-a',
      { pluginId: 'super-agent', key: 'primary', role: 'primary', createdAt: 1 },
      { platform: 'web', channel: 'main', thread: 'th-legacy' }
    );
    hLegacy.store.setConversationTitle('web:t:main:th-legacy', 'agent-a', '[agent-a] 管家', true);
    await hLegacy.callAs('super-agent', TOPICS_METHODS.ensure, {
      operationId: 'op-legacy-1',
      key: 'primary',
      agentId: 'agent-a',
      title: 'Super Agent',
    });
    expect(hLegacy.store.conversationTitle('web:t:main:th-legacy')).toBe('Super Agent');
    expect(hLegacy.fake.renamed.at(-1)?.name).toBe('Super Agent');

    // Other plugin keeps its existing "[agent] <title>" format untouched.
    const other = (await h.callAs('alpha', TOPICS_METHODS.ensure, {
      operationId: 'op-alpha-1',
      key: 'main',
      agentId: 'agent-a',
      title: 'Alpha Main',
    })) as { topic: { topicId: string } };
    expect(h.store.conversationTitle(other.topic.topicId)).toBe('[agent-a] Alpha Main');
    await h.callAs('alpha', TOPICS_METHODS.ensure, {
      operationId: 'op-alpha-2',
      key: 'main',
      agentId: 'agent-b',
      title: 'Alpha Renamed',
    });
    expect(h.store.conversationTitle(other.topic.topicId)).toBe('[agent-a] Alpha Main');
  });

  it('S17: upgrades legacy top-level "[a] Duty" to "值班" under primary, while preserving manual rename and manual promote', async () => {
    const dir = mkDir();
    const h = makeHarness({
      dir,
      readyPlugins: new Set(['super-agent']),
      authorizer: () => ({ decision: 'allow' }),
    });

    const primary = (await h.callAs('super-agent', TOPICS_METHODS.ensure, {
      operationId: 'op-s17-main',
      key: 'main',
      agentId: 'agent-a',
      title: 'Super Agent',
    })) as { topic: { topicId: string } };

    // 1. Seed legacy top-level "[a] Duty" topic (no parentTopicId, no managedTitle).
    const legacyDutyId = 'web:t:main:th-legacy-duty';
    h.store.setManaged(
      legacyDutyId,
      'a',
      { pluginId: 'super-agent', key: 'duty', role: 'work', createdAt: 1 },
      { platform: 'web', channel: 'main', thread: 'th-legacy-duty' }
    );
    h.store.setConversationTitle(legacyDutyId, 'a', '[a] Duty', true);

    const upgraded = (await h.callAs('super-agent', TOPICS_METHODS.open, {
      operationId: 'op-s17-duty-sync-1',
      key: 'duty',
      agentId: 'a',
      parentTopicId: primary.topic.topicId,
      title: '值班',
    })) as { topic: { topicId: string; title?: string; parentTopicId?: string } };

    expect(upgraded.topic.topicId).toBe(legacyDutyId);
    expect(h.store.conversationTitle(legacyDutyId)).toBe('值班');
    expect(h.historyTitles.get(legacyDutyId)).toBe('值班');
    expect(h.fake.renamed.at(-1)?.name).toBe('值班');
    expect(h.store.managedOf(legacyDutyId)?.parentTopicId).toBe(primary.topic.topicId);
    expect(h.fake.reparented).toHaveLength(1);
    expect(h.fake.reparented[0]).toEqual({
      address: { channel: 'main', thread: 'th-legacy-duty' },
      parent: { channel: 'main', thread: 'th-1' },
    });

    // 2. Manual rename must be preserved on subsequent syncs.
    h.store.setConversationTitle(legacyDutyId, 'a', '我的值班室', true);
    const renameCountBefore = h.fake.renamed.length;
    await h.callAs('super-agent', TOPICS_METHODS.open, {
      operationId: 'op-s17-duty-sync-2',
      key: 'duty',
      agentId: 'a',
      parentTopicId: primary.topic.topicId,
      title: '值班',
    });
    expect(h.store.conversationTitle(legacyDutyId)).toBe('我的值班室');
    expect(h.fake.renamed.length).toBe(renameCountBefore);

    // 3. Manually promoted topic must NOT be pulled back under primary.
    expect(h.store.markManagedPromoted(legacyDutyId)).toBe(true);
    expect(h.store.managedOf(legacyDutyId)?.userPromoted).toBe(true);
    expect(h.store.managedOf(legacyDutyId)?.parentTopicId).toBeUndefined();
    const reparentCountBefore = h.fake.reparented.length;
    await h.callAs('super-agent', TOPICS_METHODS.open, {
      operationId: 'op-s17-duty-sync-3',
      key: 'duty',
      agentId: 'a',
      parentTopicId: primary.topic.topicId,
      title: '值班',
    });
    expect(h.store.managedOf(legacyDutyId)?.parentTopicId).toBeUndefined();
    expect(h.store.managedOf(legacyDutyId)?.userPromoted).toBe(true);
    expect(h.fake.reparented.length).toBe(reparentCountBefore);
  });

  it('titles a duty topic of one batch as the plugin says, without the agent, until a person renames it', async () => {
    const h = makeHarness({ dir: mkDir(), readyPlugins: new Set(['super-agent']), authorizer: () => ({ decision: 'allow' }) });
    const open = (operationId: string, title: string) =>
      h.callAs('super-agent', TOPICS_METHODS.open, { operationId, key: 'duty:batch-1', agentId: 'agent-a', title }) as Promise<{
        topic: { topicId: string };
      }>;

    const { topic } = await open('op-duty-1', '值班 10:30');
    await open('op-duty-2', '值班 10:30 · 无新通知');
    expect(h.store.conversationTitle(topic.topicId)).toBe('值班 10:30 · 无新通知');

    h.store.setConversationTitle(topic.topicId, 'agent-a', '留着看', true);
    await open('op-duty-3', '值班 10:30 · 2 条通知');
    expect(h.store.conversationTitle(topic.topicId)).toBe('留着看');
  });

  it('syncs iteration primary topic title, upgrades legacy "· main chat" title, and preserves manual renames', async () => {
    const dir = mkDir();
    const h = makeHarness({ dir, readyPlugins: new Set(['iteration']) });

    // 1. Newly created iteration primary topic keeps "[agent] <iteration title>" and tracks managedTitle.
    const created = (await h.callAs('iteration', TOPICS_METHODS.ensure, {
      operationId: 'op-iter-1',
      key: 'iter:i1:main',
      agentId: 'agent-a',
      title: 'Gateway Fixes',
    })) as { topic: { topicId: string }; created: boolean };
    expect(created.created).toBe(true);
    expect(h.store.conversationTitle(created.topic.topicId)).toBe('[agent-a] Gateway Fixes');

    // 2. Updating iteration title/agent syncs title via adapter.renameThread and history.
    await h.callAs('iteration', TOPICS_METHODS.ensure, {
      operationId: 'op-iter-2',
      key: 'iter:i1:main',
      agentId: 'agent-b',
      title: 'Gateway Polish',
    });
    expect(h.store.conversationTitle(created.topic.topicId)).toBe('[agent-b] Gateway Polish');
    expect(h.historyTitles.get(created.topic.topicId)).toBe('[agent-b] Gateway Polish');
    expect(h.fake.renamed.at(-1)?.name).toBe('[agent-b] Gateway Polish');

    // 3. Re-ensuring with the same title/agent is a no-op (no redundant rename).
    const renameCountSame = h.fake.renamed.length;
    await h.callAs('iteration', TOPICS_METHODS.ensure, {
      operationId: 'op-iter-3',
      key: 'iter:i1:main',
      agentId: 'agent-b',
      title: 'Gateway Polish',
    });
    expect(h.fake.renamed.length).toBe(renameCountSame);

    // 4. Manual rename after creation is preserved across subsequent ensure calls.
    h.store.setConversationTitle(created.topic.topicId, 'agent-b', 'My Custom Iter Chat', true);
    const renameCountManual = h.fake.renamed.length;
    await h.callAs('iteration', TOPICS_METHODS.ensure, {
      operationId: 'op-iter-4',
      key: 'iter:i1:main',
      agentId: 'agent-b',
      title: 'Should Not Overwrite',
    });
    expect(h.store.conversationTitle(created.topic.topicId)).toBe('My Custom Iter Chat');
    expect(h.fake.renamed.length).toBe(renameCountManual);

    // 5. Legacy pre-upgrade "[agent-a] Legacy Iter · main chat" upgrades in place, keeping same topicId.
    const legacyId = 'web:t:main:th-iter-legacy';
    h.store.setManaged(
      legacyId,
      'agent-a',
      { pluginId: 'iteration', key: 'iter:legacy:main', role: 'primary', createdAt: 1 },
      { platform: 'web', channel: 'main', thread: 'th-iter-legacy' }
    );
    h.store.setConversationTitle(legacyId, 'agent-a', '[agent-a] Legacy Iter · main chat', true);
    const upgraded = (await h.callAs('iteration', TOPICS_METHODS.ensure, {
      operationId: 'op-iter-legacy-1',
      key: 'iter:legacy:main',
      agentId: 'agent-a',
      title: 'Legacy Iter',
    })) as { topic: { topicId: string }; created: boolean };
    expect(upgraded.created).toBe(false);
    expect(upgraded.topic.topicId).toBe(legacyId);
    expect(h.store.conversationTitle(legacyId)).toBe('[agent-a] Legacy Iter');
    expect(h.historyTitles.get(legacyId)).toBe('[agent-a] Legacy Iter');
    expect(h.fake.renamed.at(-1)?.name).toBe('[agent-a] Legacy Iter');

    // 6. Legacy pre-upgrade manually renamed topic (no "· main chat", no managedTitle) is NOT overwritten.
    const legacyManualId = 'web:t:main:th-iter-legacy-manual';
    h.store.setManaged(
      legacyManualId,
      'agent-a',
      { pluginId: 'iteration', key: 'iter:legacy-manual:main', role: 'primary', createdAt: 1 },
      { platform: 'web', channel: 'main', thread: 'th-iter-legacy-manual' }
    );
    h.store.setConversationTitle(legacyManualId, 'agent-a', 'Pinned Personal Name', true);
    const renameCountLegacyManual = h.fake.renamed.length;
    await h.callAs('iteration', TOPICS_METHODS.ensure, {
      operationId: 'op-iter-legacy-manual-1',
      key: 'iter:legacy-manual:main',
      agentId: 'agent-a',
      title: 'Legacy Manual Iter',
    });
    expect(h.store.conversationTitle(legacyManualId)).toBe('Pinned Personal Name');
    expect(h.fake.renamed.length).toBe(renameCountLegacyManual);

    // 7. Legacy pre-upgrade long title clipped at 120 runes (so " · main chat" itself was clipped) still upgrades.
    const longTitle = '长'.repeat(115);
    const clippedLegacy = `${longTitle} · m…`;
    const legacyLongId = 'web:t:main:th-iter-legacy-long';
    h.store.setManaged(
      legacyLongId,
      'agent-a',
      { pluginId: 'iteration', key: 'iter:legacy-long:main', role: 'primary', createdAt: 1 },
      { platform: 'web', channel: 'main', thread: 'th-iter-legacy-long' }
    );
    h.store.setConversationTitle(legacyLongId, 'agent-a', `[agent-a] ${clippedLegacy}`, true);
    await h.callAs('iteration', TOPICS_METHODS.ensure, {
      operationId: 'op-iter-legacy-long-1',
      key: 'iter:legacy-long:main',
      agentId: 'agent-a',
      title: longTitle,
    });
    expect(h.store.conversationTitle(legacyLongId)).toBe(`[agent-a] ${longTitle}`);
  });
});
