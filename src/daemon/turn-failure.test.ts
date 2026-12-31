import { describe, expect, it } from 'vitest';
import { ConversationRegistry } from './conversation.js';
import { FAILURE_NOTICE_CHARS, TurnRunner } from './turn-runner.js';
import { parseConfig, type Config } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers } from './agent.js';
import type { InboundMessage } from '../types.js';

/**
 * What a FAILED turn leaves in the chat.
 *
 * ── The bug this pins ─────────────────────────────────────────────────────────
 * Reply text is sent when its segment completes — at the next tool boundary, or when the turn is
 * finalized — so the last segment of every turn, usually its conclusion, exists only in the
 * buffer until the end. The failure path posted `❌ This turn failed` and skipped the finalize, so
 * that segment was thrown away. Reported 2026-09-29: claude-agent-acp never closed a turn whose
 * answer had fully arrived, the watchdog failed it ten minutes later, and the answer was never
 * sent — the chat showed the model's opening line, its tool bubbles, and then only the ❌.
 *
 * The streaming setting is left at its default (off) on purpose: that is the delivery mode in
 * which the unsent segment is the whole of the conclusion, rather than a few unflushed characters.
 */

const HUNG = 'agent "cc" sent no update for 600000ms; treating it as hung and aborting this turn';

function inbound(content: string): InboundMessage {
  return {
    conversation: { platform: 'discord', channel: 'c1', kind: 'direct', user: 'u1' },
    messageId: 'm1',
    content,
    timestamp: 0,
  };
}

/** Let the 1 ms merge window elapse, the turn run and fail, and the render chain drain. */
const drain = (): Promise<void> => new Promise((r) => setTimeout(r, 60));

function rig(runTurn: (h: AgentStreamHandlers) => Promise<void>) {
  const parsed = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc', pipeline: [] },
    display: { header: { enabled: false }, footer: { enabled: true } },
  });
  const cfg: Config = {
    ...parsed,
    inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 },
  };
  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  };

  /** Every message body the platform was asked to send, in order. */
  const sent: string[] = [];
  let seq = 0;
  const platform = {
    capabilities: { thread: false, editMessage: true, maxMessageLength: 2000 },
    measureRendered: (s: string) => s.length,
    sendMessage: async (address: { channel: string }, text: string) => {
      sent.push(text);
      return { address, messageId: `m${++seq}` };
    },
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
  } as unknown as PlatformAdapter;

  const factory: AgentFactory = {
    getOrCreate(conversationId): AgentSession {
      return {
        conversationId,
        runTurn: async (_input, h) => runTurn(h),
        abort: () => {},
        setFollowUpSink: () => {},
        dispose: () => {},
      };
    },
    peek: () => undefined,
    dispose: () => {},
  };

  const reg = new ConversationRegistry(cfg, new Map([['discord', platform]]), factory, clock);
  return { reg, sent };
}

describe('a failed turn', () => {
  it('still delivers the reply it had produced, before saying it failed', async () => {
    const h = rig(async (t) => {
      t.onText('The bridge is online and the backend accepts its token.');
      throw new Error(HUNG);
    });
    h.reg.route(inbound('is the bridge up?'));
    await drain();

    expect(h.sent).toEqual([
      'The bridge is online and the backend accepts its token.',
      `❌ This turn failed: ${HUNG}`,
    ]);
  });

  it('delivers the segment after the last tool — where the conclusion is', async () => {
    // The live shape: an opening line, tools, and then the answer. The opening line was always
    // delivered (a tool boundary sends it); the answer after the last tool was the part lost.
    const h = rig(async (t) => {
      t.onText('Checking the bridge from the backend.');
      t.onToolStart({ name: 'Bash', inputPreview: 'curl /health', index: 0 });
      t.onToolFinish({ name: 'Bash', ok: true, durationMs: 5, index: 0 });
      t.onSegmentBreak();
      t.onText('The bridge is online: /health answered 200.');
      throw new Error(HUNG);
    });
    h.reg.route(inbound('is the bridge up?'));
    await drain();

    const answer = h.sent.indexOf('The bridge is online: /health answered 200.');
    const failure = h.sent.indexOf(`❌ This turn failed: ${HUNG}`);
    expect(h.sent[0]).toBe('Checking the bridge from the backend.');
    expect(answer).toBeGreaterThan(0);
    expect(failure).toBeGreaterThan(answer);
  });

  it('carries no footer on the partial reply — the turn did not finish', async () => {
    // A footer is the mark of a completed answer; putting one on the text of a turn that is about
    // to say it failed would contradict the very next message.
    const h = rig(async (t) => {
      t.onText('Half of an answer');
      throw new Error(HUNG);
    });
    h.reg.route(inbound('go'));
    await drain();
    expect(h.sent[0]).toBe('Half of an answer');

    // Control: the same rig DOES footer a turn that finishes, so the assertion above is about the
    // failure path and not about a footer that was never going to appear.
    const ok = rig(async (t) => void t.onText('A whole answer'));
    ok.reg.route(inbound('go'));
    await drain();
    expect(ok.sent[0]).toMatch(/^A whole answer\n\n.+/s);
  });

  it('sends only the failure when the turn had produced nothing', async () => {
    const h = rig(async () => {
      throw new Error(HUNG);
    });
    h.reg.route(inbound('go'));
    await drain();

    expect(h.sent).toEqual([`❌ This turn failed: ${HUNG}`]);
  });
});

describe('a failed turn’s record', () => {
  it('keeps the whole error, not the opening the ❌ notice carries', async () => {
    // Longer than the 4,000-character update card: before this, the rest of it existed nowhere —
    // the chat notice has 300 characters and the library kept 500.
    const error = `Process exited 1:\n${'  at step (file.ts:1:1)\n'.repeat(600)}`;
    const ended: Array<{ outcome: string; detail?: string }> = [];
    const live: Array<{ turn?: number }> = [];
    const platform = {
      capabilities: { thread: false, editMessage: true, maxMessageLength: 2_000 },
      measureRendered: (s: string) => s.length,
      sendMessage: async (address: { channel: string }) => ({ address, messageId: 'm' }),
      editMessage: async () => {},
      addReaction: async () => {},
      startTyping: async () => {},
      stopTyping: async () => {},
    } as unknown as PlatformAdapter;
    const factory: AgentFactory = {
      getOrCreate: (conversationId): AgentSession => ({
        conversationId,
        runTurn: async () => {
          throw new Error(error);
        },
        abort: () => {},
        dispose: () => {},
      }),
      peek: () => undefined,
      dispose: () => {},
    };
    const cfg = parseConfig({
      platforms: { discord: { type: 'discord', token: 't' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc', pipeline: [] },
    });
    const runner = new TurnRunner(
      cfg,
      new Map([['discord', platform]]),
      factory,
      { now: () => 1_000, schedule: () => () => {} },
      {
        tokenFor: () => 'tok',
        agentIdOf: () => 'cc',
        getModelOverride: () => undefined,
        setLane: () => {},
        beginHistoryTurn: () => ({ id: 1, seq: 7 }),
        endHistoryTurn: (_id, end) => ended.push(end),
        recordTurnEnd: (_id, end) => live.push(end),
      }
    );

    await expect(runner.runTurn('discord#c1', [inbound('go')])).rejects.toThrow(/Process exited 1/);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.outcome).toBe('failed');
    expect(ended[0]!.detail).toBe(error);
    expect(ended[0]!.detail!.length).toBeGreaterThan(FAILURE_NOTICE_CHARS);
    // The live report carries the library's number for this turn, so the card can quote it by
    // number instead of by "last" (see TurnEnd.turn).
    expect(live).toEqual([{ kind: 'failed', error: expect.any(Error), turn: 7 }]);
  });

  it('writes the reason as an error row of the turn, so a read of the conversation shows it', async () => {
    // 2026-12: 25 failed turns in a week read as a prompt and nothing after it; the reason was only
    // in the turn's record, which `sessions read` does not print.
    const rows: Array<{ type: string; text?: string; turn?: number; kind?: string }> = [];
    const ended: Array<{ outcome: string; detail?: string }> = [];
    const platform = {
      capabilities: { thread: false, editMessage: true, maxMessageLength: 2_000 },
      measureRendered: (s: string) => s.length,
      sendMessage: async (address: { channel: string }) => ({ address, messageId: 'm' }),
      editMessage: async () => {},
      addReaction: async () => {},
      startTyping: async () => {},
      stopTyping: async () => {},
    } as unknown as PlatformAdapter;
    let fail = true;
    const factory: AgentFactory = {
      getOrCreate: (conversationId): AgentSession => ({
        conversationId,
        runTurn: async () => {
          if (fail) throw new Error('upstream 503: service unavailable');
        },
        abort: () => {},
        dispose: () => {},
      }),
      peek: () => undefined,
      dispose: () => {},
    };
    const cfg = parseConfig({
      platforms: { discord: { type: 'discord', token: 't' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc', pipeline: [] },
    });
    const runner = new TurnRunner(
      cfg,
      new Map([['discord', platform]]),
      factory,
      { now: () => 1_000, schedule: () => () => {} },
      {
        tokenFor: () => 'tok',
        agentIdOf: () => 'cc',
        getModelOverride: () => undefined,
        setLane: () => {},
        beginHistoryTurn: () => ({ id: 42, seq: 3 }),
        endHistoryTurn: (_id, end) => ended.push(end),
        recordHistory: (_id, event) => rows.push(event),
      }
    );

    await expect(runner.runTurn('discord#c1', [inbound('go')])).rejects.toThrow(/503/);
    const errors = rows.filter((r) => r.type === 'error');
    expect(errors).toEqual([{ type: 'error', text: 'upstream 503: service unavailable', kind: 'normal', at: 1_000, turn: 42 }]);
    expect(ended[0]).toMatchObject({ outcome: 'failed', detail: 'upstream 503: service unavailable' });

    // A turn that ends normally writes no such row.
    fail = false;
    rows.length = 0;
    await runner.runTurn('discord#c1', [inbound('again')]);
    expect(rows.filter((r) => r.type === 'error')).toEqual([]);
  });

  it('files a turn the model refused as refused: a normal end in the chat, not done in the record', async () => {
    // Sub-agent #484016 (2026-12-08): the reply was only the classifier's explanation, the turn was
    // filed done, and the agent that started it read that as an answer.
    const ended: Array<{ outcome: string; detail?: string }> = [];
    const live: Array<{ kind: string; refused?: string }> = [];
    const platform = {
      capabilities: { thread: false, editMessage: true, maxMessageLength: 2_000 },
      measureRendered: (s: string) => s.length,
      sendMessage: async (address: { channel: string }) => ({ address, messageId: 'm' }),
      editMessage: async () => {},
      addReaction: async () => {},
      startTyping: async () => {},
      stopTyping: async () => {},
    } as unknown as PlatformAdapter;
    let refuse = true;
    const factory: AgentFactory = {
      getOrCreate: (conversationId): AgentSession => ({
        conversationId,
        runTurn: async (_input, handlers) => {
          handlers.onText(refuse ? 'This request was blocked.' : 'done');
          if (refuse) handlers.onRefused?.('the agent refused this request (stopReason: refusal)');
        },
        abort: () => {},
        dispose: () => {},
      }),
      peek: () => undefined,
      dispose: () => {},
    };
    const cfg = parseConfig({
      platforms: { discord: { type: 'discord', token: 't' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc', pipeline: [] },
    });
    const runner = new TurnRunner(
      cfg,
      new Map([['discord', platform]]),
      factory,
      { now: () => 1_000, schedule: () => () => {} },
      {
        tokenFor: () => 'tok',
        agentIdOf: () => 'cc',
        getModelOverride: () => undefined,
        setLane: () => {},
        beginHistoryTurn: () => ({ id: 5, seq: 2 }),
        endHistoryTurn: (_id, end) => ended.push(end),
        recordTurnEnd: (_id, end) => live.push(end),
      }
    );

    await expect(runner.runTurn('discord#c1', [inbound('go')])).resolves.toBe('refused');
    expect(ended).toEqual([{ outcome: 'refused', at: 1_000, detail: 'the agent refused this request (stopReason: refusal)' }]);
    expect(live).toEqual([
      { kind: 'done', text: 'This request was blocked.', turn: 2, refused: 'the agent refused this request (stopReason: refusal)' },
    ]);

    refuse = false;
    ended.length = 0;
    await expect(runner.runTurn('discord#c1', [inbound('again')])).resolves.toBeUndefined();
    expect(ended).toEqual([{ outcome: 'done', at: 1_000 }]);
  });
});

describe('a turn stopped before the agent was asked', () => {
  it('never starts the agent, and ends as stopped', async () => {
    // `/stop` while the lane was resolved or the prompt built: the runtime had no turn to cancel, so
    // asking it now would run what the person had just stopped.
    let asked = 0;
    const ended: Array<{ outcome: string }> = [];
    const platform = {
      capabilities: { thread: false, editMessage: true, maxMessageLength: 2_000 },
      measureRendered: (s: string) => s.length,
      sendMessage: async (address: { channel: string }) => ({ address, messageId: 'm' }),
      editMessage: async () => {},
      addReaction: async () => {},
      startTyping: async () => {},
      stopTyping: async () => {},
    } as unknown as PlatformAdapter;
    const factory: AgentFactory = {
      getOrCreate: (conversationId): AgentSession => ({
        conversationId,
        runTurn: async () => {
          asked++;
        },
        abort: () => {},
        dispose: () => {},
      }),
      peek: () => undefined,
      dispose: () => {},
    };
    const cfg = parseConfig({
      platforms: { discord: { type: 'discord', token: 't' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc', pipeline: [] },
    });
    const runner = new TurnRunner(
      cfg,
      new Map([['discord', platform]]),
      factory,
      { now: () => 1_000, schedule: () => () => {} },
      {
        tokenFor: () => 'tok',
        agentIdOf: () => 'cc',
        getModelOverride: () => undefined,
        setLane: () => {},
        beginHistoryTurn: () => ({ id: 1, seq: 1 }),
        endHistoryTurn: (_id, end) => ended.push(end),
      }
    );

    const stop = new AbortController();
    stop.abort();
    await runner.runTurn('discord#c1', [inbound('go')], stop.signal);
    expect(asked).toBe(0);
    expect(ended.map((e) => e.outcome)).toEqual(['stopped']);
  });

  it('reports a completed follow-up burst through recordFollowUpEnd, and ignores stopped or empty bursts', async () => {
    const followUps: Array<{ id: string; text: string; turn?: number }> = [];
    let seq = 0;
    const platform = {
      id: 'discord',
      capabilities: {
        maxMessageLength: 2000,
        supportsEdit: true,
        supportsDelete: true,
        supportsTyping: true,
        supportsThreads: false,
        supportsStreaming: true,
        editRateLimitMs: 0,
      },
      sendMessage: async () => 'm1',
      editMessage: async () => {},
      deleteMessage: async () => {},
      startTyping: async () => {},
      stopTyping: async () => {},
    } as unknown as PlatformAdapter;
    const factory: AgentFactory = {
      getOrCreate: (conversationId): AgentSession => ({
        conversationId,
        runTurn: async () => {},
        abort: () => {},
        dispose: () => {},
      }),
      peek: () => undefined,
      dispose: () => {},
    };
    const cfg = parseConfig({
      platforms: { discord: { type: 'discord', token: 't' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc', pipeline: [] },
    });
    const runner = new TurnRunner(
      cfg,
      new Map([['discord', platform]]),
      factory,
      { now: () => 1_000, schedule: () => () => {} },
      {
        tokenFor: () => 'tok',
        agentIdOf: () => 'cc',
        getModelOverride: () => undefined,
        setLane: () => {},
        followUpTarget: () => ({ platformId: 'discord', address: { channel: 'c1' } }),
        beginHistoryTurn: () => {
          seq += 1;
          return { id: seq, seq };
        },
        endHistoryTurn: () => {},
        recordFollowUpEnd: (id, end) => followUps.push({ id, text: end.text, turn: end.turn }),
      }
    );

    const sink = runner.followUpSink('discord#c1');

    // Metadata-only burst opens no message and emits no follow-up end.
    sink.handlers();
    await sink.close('done');
    expect(followUps).toEqual([]);

    // Completed burst with text reports its final text and history turn seq.
    const h1 = sink.handlers();
    h1.onText('FINAL: build failed');
    await sink.close('done');
    expect(followUps).toEqual([{ id: 'discord#c1', text: 'FINAL: build failed', turn: 1 }]);

    // Stopped burst does not report as a completed follow-up.
    const h2 = sink.handlers();
    h2.onText('partial output');
    await sink.close('stopped');
    expect(followUps).toHaveLength(1);
  });
});
