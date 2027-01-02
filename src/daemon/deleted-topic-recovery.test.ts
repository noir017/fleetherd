import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, type Config } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import { HistoryStore } from '../history/store.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { InboundMessage } from '../types.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers, RunTurnInput } from './agent.js';
import { ConversationRegistry } from './conversation.js';
import { ConversationStore } from './conversation-store.js';
import type { TurnEnd } from './turn-runner.js';

const settle = (ms = 25): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeConfig(locale: 'en' | 'zh-CN' = 'en'): Config {
  const parsed = parseConfig({
    locale,
    platforms: {
      web: { type: 'webui', host: '127.0.0.1', port: 8787, token: 'test-token-1234567890' },
      discord: { type: 'discord', token: 't' },
    },
    agents: [
      { id: 'svc', harness: 'custom', connect: { url: 'tcp://127.0.0.1:7790' } },
      { id: 'cc', harness: 'claude' },
    ],
    routing: { default: 'svc' },
  });
  return { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
}

interface RigOptions {
  store: ConversationStore;
  history: HistoryStore;
  aliveTopics: Set<string>;
  onTurnRun?: (input: RunTurnInput, handlers: AgentStreamHandlers, release: Promise<void>) => Promise<void>;
  onTurnEnded?: (id: string, end: TurnEnd) => void;
  locale?: 'en' | 'zh-CN';
}

function makeRig(opts: RigOptions) {
  const runs: Array<{ conversationId: string; reconnect: boolean; prompt: string }> = [];
  const sent: Array<{ platform: string; address: ConversationAddress; text: string }> = [];
  const releases = new Map<string, () => void>();
  const sessions = new Map<string, AgentSession>();

  const factory: AgentFactory = {
    getOrCreate(conversationId) {
      let s = sessions.get(conversationId);
      if (!s) {
        s = {
          conversationId,
          runTurn: async (input, handlers) => {
            runs.push({ conversationId, reconnect: input.reconnect === true, prompt: input.prompt });
            const p = new Promise<void>((r) => releases.set(conversationId, r));
            if (opts.onTurnRun) {
              await opts.onTurnRun(input, handlers, p);
            } else {
              await p;
            }
          },
          abort: () => releases.get(conversationId)?.(),
          supportsReconnect: () => true,
          dispose: () => {},
        };
        sessions.set(conversationId, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => sessions.delete(id),
  };

  const webAdapter: PlatformAdapter = {
    platform: 'web',
    platformType: 'webui',
    capabilities: {
      editMessage: true,
      wholeMessages: true,
      reaction: true,
      typing: true,
      reply: true,
      thread: true,
      standaloneThread: true,
      topicOnly: true,
      quietTopics: true,
      renameThread: true,
      buttons: true,
      editButtons: true,
      slashCommands: true,
      maxMessageLength: 20_000,
    },
    start: async () => {},
    stop: async () => {},
    onMessage: () => {},
    onButton: () => {},
    onCommand: () => {},
    registerCommands: async () => {},
    fetchHistory: async () => [],
    addReaction: async () => {},
    removeReaction: async () => {},
    replyMessage: async (ref, text) => {
      if (!ref.address.thread || !opts.aliveTopics.has(ref.address.thread)) {
        throw new Error(`[webui] replyMessage: no such topic main/${ref.address.thread ?? ''}`);
      }
      sent.push({ platform: 'web', address: ref.address, text });
      return { address: ref.address, messageId: `m${sent.length}` };
    },
    sendMessage: async (address, text) => {
      if (!address.thread || !opts.aliveTopics.has(address.thread)) {
        throw new Error(`[webui] sendMessage: no such topic main/${address.thread ?? ''}`);
      }
      sent.push({ platform: 'web', address, text });
      return { address, messageId: `m${sent.length}` };
    },
    editMessage: async () => {},
    deleteMessage: async () => {},
    startTyping: async () => {},
    stopTyping: async (address) => {
      if (!address.thread || !opts.aliveTopics.has(address.thread)) {
        throw new Error(`[webui] stopTyping: no such topic main/${address.thread ?? ''}`);
      }
    },
    createThread: async () => ({ address: { channel: 'main', thread: 't' } }),
    renameThread: async () => {},
    sendButtons: async (address, text) => {
      if (!address.thread || !opts.aliveTopics.has(address.thread)) {
        throw new Error(`[webui] sendButtons: no such topic main/${address.thread ?? ''}`);
      }
      sent.push({ platform: 'web', address, text });
      return { address, messageId: `m${sent.length}` };
    },
    editButtons: async () => {},
    sendFile: async (address) => ({ address, messageId: 'f1' }),
    measureRendered: (s: string) => s.length,
    topics: {
      parentOf: () => undefined,
      childrenOf: () => [],
      hasThread: (address) => address.channel === 'main' && address.thread !== undefined && opts.aliveTopics.has(address.thread),
      forkThread: async () => {
        throw new Error('unused');
      },
    },
  };

  const discordAdapter: PlatformAdapter = {
    platform: 'discord',
    platformType: 'discord',
    capabilities: {
      editMessage: true,
      reaction: true,
      typing: true,
      reply: true,
      thread: true,
      buttons: true,
      editButtons: true,
      slashCommands: true,
      maxMessageLength: 2000,
    },
    start: async () => {},
    stop: async () => {},
    onMessage: () => {},
    onButton: () => {},
    onCommand: () => {},
    registerCommands: async () => {},
    fetchHistory: async () => [],
    addReaction: async () => {},
    removeReaction: async () => {},
    measureRendered: (s: string) => s.length,
    replyMessage: async (ref, text) => {
      sent.push({ platform: 'discord', address: ref.address, text });
      return { address: ref.address, messageId: `dm${sent.length}` };
    },
    sendMessage: async (address, text) => {
      sent.push({ platform: 'discord', address, text });
      return { address, messageId: `dm${sent.length}` };
    },
    editMessage: async () => {},
    deleteMessage: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    createThread: async () => ({ address: { channel: 'ch' } }),
    renameThread: async () => {},
    sendButtons: async (address, text) => {
      sent.push({ platform: 'discord', address, text });
      return { address, messageId: `dm${sent.length}` };
    },
    editButtons: async () => {},
    sendFile: async (address) => ({ address, messageId: 'df1' }),
  };

  const platforms = new Map<string, PlatformAdapter>([
    ['web', webAdapter],
    ['discord', discordAdapter],
  ]);

  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
  };

  const reg = new ConversationRegistry(
    makeConfig(opts.locale),
    platforms,
    factory,
    clock,
    {
      onTurnEnded: (id, end) => opts.onTurnEnded?.(id, end),
    },
    opts.store,
    undefined,
    undefined,
    opts.history
  );

  return {
    reg,
    runs,
    sent,
    async sendWeb(topic: string, content: string) {
      const msg: InboundMessage = {
        conversation: { platform: 'web', channel: 'main', thread: topic, kind: 'direct', user: 'owner' },
        messageId: `in-${Date.now()}-${Math.random()}`,
        content,
        timestamp: Date.now(),
      };
      reg.route(msg);
      await settle();
    },
    async finish(conversationId: string) {
      releases.get(conversationId)?.();
      await settle();
    },
  };
}

describe('deleted topic & stalled restart recovery', () => {
  it('clears inFlight and closes history turn when a web topic is deleted mid-turn, and does not re-run on restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'del-topic-'));
    try {
      const storeFile = join(dir, 'conversations.json');
      const historyFile = join(dir, 'history.db');
      const aliveTopics = new Set(['t-gone']);
      const store1 = new ConversationStore(storeFile);
      const history1 = new HistoryStore(historyFile);

      const r1 = makeRig({ store: store1, history: history1, aliveTopics });
      await r1.sendWeb('t-gone', 'long running task');
      expect(r1.runs).toHaveLength(1);
      const convId = r1.runs[0]!.conversationId;

      // Topic is deleted while the turn is still running.
      aliveTopics.delete('t-gone');
      await r1.finish(convId);

      // inFlight must be cleared on disk despite stopTyping throwing "no such topic".
      const persisted = new ConversationStore(storeFile).recordOf(convId);
      expect(persisted?.inFlight).toBeUndefined();

      // History turn must no longer be running (outcome !== undefined / null).
      const lastTurn = history1.turnRecord(convId, 'last');
      expect(lastTurn).toBeDefined();
      expect(lastTurn?.outcome).not.toBe('running');

      // Simulate restart: must NOT re-run the finished turn.
      const store2 = new ConversationStore(storeFile);
      const history2 = new HistoryStore(historyFile);
      const r2 = makeRig({ store: store2, history: history2, aliveTopics });
      expect(r2.reg.recoverInterruptedTurns()).toBe(0);
      await settle();
      expect(r2.runs).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops stale inFlight on first startup when the topic no longer exists, closes history turn, and leaves chat platforms unchanged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stale-gone-'));
    try {
      const storeFile = join(dir, 'conversations.json');
      const historyFile = join(dir, 'history.db');
      const aliveTopics = new Set<string>(); // 't-old' is already gone

      const before = new ConversationStore(storeFile);
      const goneKey = 'web#main#t-old';
      before.bind(goneKey, 'svc');
      before.recordLane(goneKey, 'svc', 'web', { channel: 'main', thread: 't-old' }, 100);
      before.setInFlight(goneKey, 200);

      // Also a Discord conversation (no `topics.hasThread` capability) with inFlight set.
      const chatKey = 'discord#ch-1';
      before.bind(chatKey, 'svc');
      before.recordLane(chatKey, 'svc', 'discord', { channel: 'ch-1' }, 100);
      before.setInFlight(chatKey, 250);

      // Leave an open running turn in history (without reopening HistoryStore) to verify startup cleanup closes it too.
      const history = new HistoryStore(historyFile);
      const sessId = history.session({ key: goneKey, platform: 'web', kind: 'normal', agent: 'svc', at: 100 })!;
      history.startTurn(sessId, { agent: 'svc', generation: 0, trigger: 'person', at: 200 });
      expect(history.turnRecord(goneKey, 'last')?.outcome).toBe('running');

      const store = new ConversationStore(storeFile);
      const r = makeRig({ store, history, aliveTopics });
      expect(r.reg.recoverInterruptedTurns()).toBe(1);
      await settle();

      // Gone web topic: inFlight cleared, never re-run, history turn closed.
      expect(new ConversationStore(storeFile).recordOf(goneKey)?.inFlight).toBeUndefined();
      expect(r.runs.filter((x) => x.conversationId === goneKey)).toHaveLength(0);
      expect(history.turnRecord(goneKey, 'last')?.outcome).not.toBe('running');

      // Chat platform without hasThread: still reconnects normally.
      expect(r.runs.filter((x) => x.conversationId === chatKey && x.reconnect)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps resuming a long task across 5 restarts whenever each restart makes progress (text or tool call)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'long-progress-'));
    try {
      const storeFile = join(dir, 'conversations.json');
      const historyFile = join(dir, 'history.db');
      const aliveTopics = new Set(['t-long']);
      const ended: Array<{ id: string; end: TurnEnd }> = [];

      // Initial turn starts and is interrupted by restart #1.
      const r0 = makeRig({
        store: new ConversationStore(storeFile),
        history: new HistoryStore(historyFile),
        aliveTopics,
        onTurnEnded: (id, end) => ended.push({ id, end }),
      });
      await r0.sendWeb('t-long', 'big job');
      expect(r0.runs).toHaveLength(1);
      const convId = r0.runs[0]!.conversationId;

      for (let i = 1; i <= 5; i++) {
        const isLast = i === 5;
        const r = makeRig({
          store: new ConversationStore(storeFile),
          history: new HistoryStore(historyFile),
          aliveTopics,
          onTurnEnded: (id, end) => ended.push({ id, end }),
          onTurnRun: async (_input, handlers, release) => {
            if (i % 2 === 1) {
              handlers.onText(`progress step ${i}`);
            } else {
              handlers.onToolStart({ id: `call-${i}`, name: 'bash', inputPreview: `step ${i}` });
              handlers.onToolFinish({ id: `call-${i}`, name: 'bash', ok: true, durationMs: 10 });
            }
            if (!isLast) await release;
          },
        });
        expect(r.reg.recoverInterruptedTurns()).toBe(1);
        await settle();
        expect(r.runs).toHaveLength(1);
        expect(r.runs[0]!.reconnect).toBe(true);
      }

      // Finished cleanly on the 5th restart with no failure.
      expect(new ConversationStore(storeFile).recordOf(convId)?.inFlight).toBeUndefined();
      expect(ended.some((e) => e.end.kind === 'failed')).toBe(false);
      expect(ended.some((e) => e.end.kind === 'done')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops reconnecting after 3 consecutive restarts with no new progress and emits one failure event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stall-guard-'));
    try {
      const storeFile = join(dir, 'conversations.json');
      const historyFile = join(dir, 'history.db');
      const aliveTopics = new Set(['t-stuck']);
      const ended: Array<{ id: string; end: TurnEnd }> = [];

      // Initial turn starts and is interrupted.
      const r0 = makeRig({
        store: new ConversationStore(storeFile),
        history: new HistoryStore(historyFile),
        aliveTopics,
        onTurnEnded: (id, end) => ended.push({ id, end }),
      });
      await r0.sendWeb('t-stuck', 'stuck job');
      expect(r0.runs).toHaveLength(1);
      const convId = r0.runs[0]!.conversationId;

      // 3 consecutive restarts where reconnect produces no new text or tool call (notices & whitespace don't count).
      for (let i = 1; i <= 3; i++) {
        const r = makeRig({
          store: new ConversationStore(storeFile),
          history: new HistoryStore(historyFile),
          aliveTopics,
          onTurnEnded: (id, end) => ended.push({ id, end }),
          onTurnRun: async (_input, handlers, release) => {
            if (i === 1) handlers.onNotice?.('empty reply notice');
            if (i === 2) handlers.onText('   ');
            await release;
          },
        });
        expect(r.reg.recoverInterruptedTurns()).toBe(1);
        await settle();
        expect(r.runs).toHaveLength(1);
        expect(r.runs[0]!.reconnect).toBe(true);
      }

      expect(ended.filter((e) => e.end.kind === 'failed')).toHaveLength(0);

      // 4th restart: 3 consecutive no-progress reconnects already happened -> stop and fail once.
      const r4 = makeRig({
        store: new ConversationStore(storeFile),
        history: new HistoryStore(historyFile),
        aliveTopics,
        onTurnEnded: (id, end) => ended.push({ id, end }),
      });
      expect(r4.reg.recoverInterruptedTurns()).toBe(1);
      await settle();

      // Did not reconnect again.
      expect(r4.runs).toHaveLength(0);
      // Cleared inFlight on disk.
      expect(new ConversationStore(storeFile).recordOf(convId)?.inFlight).toBeUndefined();
      // Posted a failure notice to the lane.
      expect(r4.sent.some((m) => m.platform === 'web' && m.text.includes('3'))).toBe(true);
      // Emitted exactly one failure event for subscribers (e.g. Super Agent).
      const failures = ended.filter((e) => e.end.kind === 'failed');
      expect(failures).toHaveLength(1);
      expect(failures[0]!.id).toBe(convId);

      // 5th restart: nothing left to recover, no duplicate failure.
      const r5 = makeRig({
        store: new ConversationStore(storeFile),
        history: new HistoryStore(historyFile),
        aliveTopics,
        onTurnEnded: (id, end) => ended.push({ id, end }),
      });
      expect(r5.reg.recoverInterruptedTurns()).toBe(0);
      await settle();
      expect(r5.runs).toHaveLength(0);
      expect(ended.filter((e) => e.end.kind === 'failed')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
