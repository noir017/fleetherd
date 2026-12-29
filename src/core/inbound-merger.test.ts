import { describe, expect, it, vi } from 'vitest';
import { InboundMerger, stopInputNote, type MergerDeps } from './inbound-merger.js';
import type { InboundMessage, SteerOutcome } from '../types.js';

/**
 * A message arriving while a turn runs never cancels it: it is offered to the running turn (steer),
 * and what the turn does not take waits behind it and runs as a fresh batch. `/stop` is the only
 * thing that cuts a turn short.
 */

function msg(id: string): InboundMessage {
  return {
    conversation: { platform: 'discord', channel: 'c', kind: 'group', user: 'u' },
    messageId: id,
    content: id,
    timestamp: 0,
  };
}

const reactions = { received: '👀', done: '✅', error: '❌' };

/** Minimal manual scheduler: schedule() records timers; advance() fires those past due. */
function makeClock() {
  let t = 0;
  const timers: Array<{ fn: () => void; at: number }> = [];
  return {
    now: () => t,
    schedule(fn: () => void, ms: number) {
      const entry = { fn, at: t + ms };
      timers.push(entry);
      return () => {
        const i = timers.indexOf(entry);
        if (i >= 0) timers.splice(i, 1);
      };
    },
    advance(ms: number) {
      t += ms;
      for (const e of timers.filter((e) => e.at <= t).sort((a, b) => a.at - b.at)) {
        const i = timers.indexOf(e);
        if (i >= 0) timers.splice(i, 1);
        e.fn();
      }
    },
  };
}

/** Flush pending microtasks/macrotasks (real timers, separate from the mocked clock). */
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A promise the test settles by hand — a steer the harness has not answered yet. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * `steer` absent = a runtime that cannot take input mid-turn; otherwise it answers each offer. The
 * first turn stays pending until resolveFirst(), so a second message lands mid-run.
 */
function harness(steer?: (batch: InboundMessage[]) => Promise<SteerOutcome>) {
  const clock = makeClock();
  const batches: string[][] = [];
  const signals: Array<AbortSignal | undefined> = [];
  let resolveFirst!: () => void;
  let n = 0;
  const abortTurn = vi.fn();
  const onIdle = vi.fn();
  const deps: MergerDeps = {
    now: clock.now,
    schedule: clock.schedule,
    addReaction: vi.fn().mockResolvedValue(undefined),
    runTurn: vi.fn((batch: InboundMessage[], signal?: AbortSignal) => {
      batches.push(batch.map((m) => m.messageId));
      signals.push(signal);
      n += 1;
      if (n === 1) return new Promise<void>((res) => (resolveFirst = res));
      return Promise.resolve();
    }),
    abortTurn,
    onIdle,
    ...(steer ? { steer: vi.fn(steer) } : {}),
  };
  const merger = new InboundMerger({ mergeWindowMs: 1500, maxMergeWindowMs: 5000, reactions }, deps);
  /** [messageId, emoji] for every reaction, in order. */
  const marks = () =>
    vi.mocked(deps.addReaction).mock.calls.map(([ref, emoji]) => [ref.messageId, emoji] as const);
  return { merger, clock, deps, batches, signals, abortTurn, onIdle, marks, resolveFirst: () => resolveFirst() };
}

/** Start the first (held) turn with message m1. */
async function startTurn(h: ReturnType<typeof harness>): Promise<void> {
  await h.merger.ingest(msg('m1'));
  h.clock.advance(1500); // merge window elapses → first turn dispatched (stays pending)
  expect(h.deps.runTurn).toHaveBeenCalledTimes(1);
}

describe('InboundMerger: a message sent mid-turn', () => {
  it('never cancels the running turn: with nothing to take it, it waits and runs next', async () => {
    const h = harness();
    await startTurn(h);

    await h.merger.ingest(msg('m2'));
    await tick();
    expect(h.abortTurn).not.toHaveBeenCalled();
    expect(h.signals[0]?.aborted).toBe(false);
    expect(h.deps.runTurn).toHaveBeenCalledTimes(1);

    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1'], ['m2']]);
    expect(h.merger.isIdle()).toBe(true);
  });

  it('joins the running turn when the agent takes it: not run again, and marked with that turn', async () => {
    const h = harness(() => Promise.resolve('joined'));
    await startTurn(h);

    await h.merger.ingest(msg('m2'));
    await tick();
    expect(h.deps.steer).toHaveBeenCalledWith([expect.objectContaining({ messageId: 'm2' })]);
    expect(h.abortTurn).not.toHaveBeenCalled();

    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1']]); // answered inside the first turn
    // The turn's ✅ lands on the message it joined too — that reply answers both.
    expect(h.marks()).toEqual([
      ['m1', '👀'],
      ['m2', '👀'],
      ['m1', '✅'],
      ['m2', '✅'],
    ]);
    expect(h.merger.isIdle()).toBe(true);
  });

  it('is not run again when the agent answers it outside the turn (detached)', async () => {
    const h = harness(() => Promise.resolve('detached'));
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    await tick();
    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1']]);
  });

  it('waits behind the turn when the agent refuses it, and runs as the next batch', async () => {
    const h = harness(() => Promise.resolve('refused'));
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    await tick();
    expect(h.deps.runTurn).toHaveBeenCalledTimes(1);
    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1'], ['m2']]);
  });

  it('treats a steer that throws as refused — the message is still ours to send', async () => {
    const h = harness(() => Promise.reject(new Error('ipc down')));
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    await tick();
    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1'], ['m2']]);
  });

  it('keeps arrival order: once one waits behind the turn, later ones are not offered past it', async () => {
    // m2 is refused (say, a slash command); m3 would be taken — but taking it would answer m3
    // before m2, so it queues behind m2 instead.
    const h = harness((batch) => Promise.resolve(batch[0]!.messageId === 'm2' ? 'refused' : 'joined'));
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    await h.merger.ingest(msg('m3'));
    await tick();
    expect(h.deps.steer).toHaveBeenCalledTimes(1);
    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1'], ['m2', 'm3']]);
  });

  it('decides offers one at a time, in arrival order', async () => {
    const first = deferred<SteerOutcome>();
    const answers = [first.promise, Promise.resolve<SteerOutcome>('joined')];
    const h = harness(() => answers.shift()!);
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    await h.merger.ingest(msg('m3'));
    await tick();
    expect(h.deps.steer).toHaveBeenCalledTimes(1); // m3 waits for m2's answer
    first.resolve('joined');
    await tick();
    expect(vi.mocked(h.deps.steer!).mock.calls.map((c) => c[0][0]!.messageId)).toEqual(['m2', 'm3']);
  });

  it('knows which messages no turn has yet: gathered, being offered, or behind the running one', async () => {
    const answers = [deferred<SteerOutcome>(), deferred<SteerOutcome>()];
    const offers = [...answers];
    const h = harness(() => offers.shift()!.promise);
    const waiting = (): string[] => h.merger.awaiting().map((m) => m.messageId).sort();
    await h.merger.ingest(msg('m1'));
    expect(waiting()).toEqual(['m1']);
    h.clock.advance(1500);
    expect(waiting()).toEqual([]);
    await h.merger.ingest(msg('m2'));
    await h.merger.ingest(msg('m3'));
    await tick();
    expect(waiting()).toEqual(['m2', 'm3']);
    answers[0]!.resolve('joined');
    await tick();
    expect(waiting()).toEqual(['m3']);
    answers[1]!.resolve('refused');
    h.merger.queueBehind(msg('m4'));
    await tick();
    expect(waiting()).toEqual(['m3', 'm4']);
    h.merger.interrupt();
    expect(waiting()).toEqual([]);
  });

  it('starts the next turn itself when the turn ended while it was being offered', async () => {
    const answer = deferred<SteerOutcome>();
    const h = harness(() => answer.promise);
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    await tick();

    h.resolveFirst(); // the turn ends with the offer still undecided
    await tick();
    // Not idle: the undecided offer is about to become the next turn, and the registry must not
    // reclaim the child that turn needs.
    expect(h.merger.isIdle()).toBe(false);
    expect(h.onIdle).not.toHaveBeenCalled();

    answer.resolve('refused'); // nothing left to join
    await tick();
    h.clock.advance(1500); // it enters a fresh merge window like any idle-time message
    await tick();
    expect(h.batches).toEqual([['m1'], ['m2']]);
    expect(h.merger.isIdle()).toBe(true);
    expect(h.onIdle).toHaveBeenCalledTimes(1);
  });
});

/**
 * runningSince — read by a busy `/usage` to say how long the turn has been going. Collecting is
 * busy but NOT running (nothing has reached the agent yet), so it reports no start time.
 */
/** A web UI message is all of what was sent (`isWhole`); a chat app's may be one of several parts. */
describe('InboundMerger: a message that arrives whole', () => {
  const web = (id: string): InboundMessage => ({ ...msg(id), conversation: { platform: 'web', channel: 'c', kind: 'direct', user: 'u' } });
  const wholeFromWeb = (h: ReturnType<typeof harness>): void => {
    h.deps.isWhole = (m) => m.conversation.platform === 'web';
  };

  it('starts its turn at once; a chat app\'s message still waits for the rest of it', async () => {
    const whole = harness();
    wholeFromWeb(whole);
    await whole.merger.ingest(web('m1'));
    whole.clock.advance(0);
    expect(whole.batches).toEqual([['m1']]);

    const parts = harness();
    wholeFromWeb(parts);
    await parts.merger.ingest(msg('text'));
    parts.clock.advance(1499);
    await parts.merger.ingest(msg('picture'));
    parts.clock.advance(1499);
    expect(parts.batches).toEqual([]);
    parts.clock.advance(1);
    expect(parts.batches).toEqual([['text', 'picture']]);
  });

  it('several sent in a row: the first starts, the rest join it where the agent takes them, else run next — none lost, in order', async () => {
    const joins = harness(() => Promise.resolve('joined'));
    wholeFromWeb(joins);
    const waits = harness();
    wholeFromWeb(waits);
    for (const h of [joins, waits]) {
      await h.merger.ingest(web('m1'));
      h.clock.advance(0);
      await h.merger.ingest(web('m2'));
      await h.merger.ingest(web('m3'));
      await tick();
      expect(h.batches).toEqual([['m1']]);
      h.resolveFirst();
      await tick();
    }
    expect(vi.mocked(joins.deps.steer!).mock.calls.map(([b]) => b.map((m) => m.messageId))).toEqual([['m2'], ['m3']]);
    expect(joins.batches).toEqual([['m1']]);
    expect(waits.batches).toEqual([['m1'], ['m2', 'm3']]);
  });

  it('what a restart puts back in one go is still one turn', async () => {
    const h = harness();
    wholeFromWeb(h);
    h.merger.restore({ held: [], queued: [web('m1'), web('m2'), web('m3')], solo: [] });
    h.clock.advance(0);
    expect(h.batches).toEqual([['m1', 'm2', 'm3']]);
  });

  it('in a shared conversation it takes a chat message still waiting along, ahead of it', async () => {
    const h = harness();
    wholeFromWeb(h);
    await h.merger.ingest(msg('chat'));
    h.clock.advance(200);
    await h.merger.ingest(web('page'));
    h.clock.advance(0);
    expect(h.batches).toEqual([['chat', 'page']]);
  });
});

describe('InboundMerger runningSince', () => {
  it('is undefined while idle and collecting, the dispatch time while running, and cleared after', async () => {
    const h = harness();
    expect(h.merger.runningSince()).toBeUndefined();

    await h.merger.ingest(msg('m1'));
    expect(h.merger.isIdle()).toBe(false);
    expect(h.merger.runningSince()).toBeUndefined(); // collecting: busy, but not started

    h.clock.advance(1500); // dispatched at t=1500
    expect(h.merger.runningSince()).toBe(1500);
    h.clock.advance(4000);
    expect(h.merger.runningSince()).toBe(1500); // the start, not the latest tick

    h.resolveFirst();
    await tick();
    expect(h.merger.isIdle()).toBe(true);
    expect(h.merger.runningSince()).toBeUndefined();
  });
});

/**
 * Solo turns (enqueueSolo) — a scheduled task firing into a conversation. Every case is about what a
 * timer must NOT do to a person: cancel their turn, merge into their batch, or jump their queue.
 */
describe('InboundMerger enqueueSolo', () => {
  it('waits behind a running turn — never offered to it, never cancelling it', async () => {
    const h = harness(() => Promise.resolve('joined'));
    await h.merger.ingest(msg('user'));
    h.clock.advance(1500); // the user's turn is running (pending)

    const done = h.merger.enqueueSolo(msg('sched'));
    await tick();
    expect(h.abortTurn).not.toHaveBeenCalled();
    expect(h.deps.steer).not.toHaveBeenCalled();
    expect(h.deps.runTurn).toHaveBeenCalledTimes(1);

    h.resolveFirst();
    expect(await done).toBe('ok');
    expect(h.batches).toEqual([['user'], ['sched']]);
    expect(h.merger.isIdle()).toBe(true);
  });

  it('is never merged into a batch the user is still collecting', async () => {
    const h = harness();
    await h.merger.ingest(msg('typing'));
    const done = h.merger.enqueueSolo(msg('sched'));
    h.clock.advance(1500); // the user's batch dispatches (first turn, pending)
    h.resolveFirst();
    await done;
    expect(h.batches).toEqual([['typing'], ['sched']]);
  });

  it('goes behind the user\'s own queued messages', async () => {
    const h = harness();
    await h.merger.ingest(msg('first'));
    h.clock.advance(1500);
    const done = h.merger.enqueueSolo(msg('sched'));
    await h.merger.ingest(msg('queued'));
    h.resolveFirst();
    await done;
    await tick();
    expect(h.batches).toEqual([['first'], ['queued'], ['sched']]);
  });

  it('runs at once on an idle conversation, with no merge window and no reactions', async () => {
    const h = harness();
    const done = h.merger.enqueueSolo(msg('sched'));
    // First turn in this harness stays pending: it started without the clock advancing.
    await tick();
    expect(h.batches).toEqual([['sched']]);
    h.resolveFirst();
    expect(await done).toBe('ok');
    expect(h.deps.addReaction).not.toHaveBeenCalled();
  });

  it('takes a message typed while it runs, ends ok, and marks only the person\'s message', async () => {
    const h = harness(() => Promise.resolve('joined'));
    const done = h.merger.enqueueSolo(msg('sched'));
    await tick();
    await h.merger.ingest(msg('person'));
    await tick();
    expect(h.abortTurn).not.toHaveBeenCalled();
    h.resolveFirst();
    expect(await done).toBe('ok');
    expect(h.batches).toEqual([['sched']]);
    // The scheduled prompt has no platform message to mark; the person's does.
    expect(h.marks()).toEqual([
      ['person', '👀'],
      ['person', '✅'],
    ]);
  });

  it('reports a failed turn as failed', async () => {
    const clock = makeClock();
    const merger = new InboundMerger(
      { mergeWindowMs: 1, maxMergeWindowMs: 1, reactions },
      { now: clock.now, schedule: clock.schedule, addReaction: vi.fn(), runTurn: () => Promise.reject(new Error('x')) }
    );
    expect(await merger.enqueueSolo(msg('sched'))).toBe('failed');
  });

  it('reports a turn the model refused as refused, and marks the person\'s message done, not ❌', async () => {
    const h = harness(() => Promise.resolve('joined'));
    let end!: (verdict: 'refused') => void;
    vi.mocked(h.deps.runTurn).mockImplementationOnce(() => new Promise((res) => (end = res)));
    const done = h.merger.enqueueSolo(msg('sched'));
    await tick();
    await h.merger.ingest(msg('person'));
    await tick();
    end('refused');
    expect(await done).toBe('refused');
    expect(h.marks()).toEqual([
      ['person', '👀'],
      ['person', '✅'],
    ]);
  });
});

/**
 * Lifecycle reactions (display.reactions.enabled).
 *
 * The emoji land on the USER's own message — 👀 while the turn runs, then ✅/❌ (Telegram maps those
 * into its allow-set as 👌/👎). In a single-operator DM that is pure noise: the reply itself already
 * proves the message was seen. Turning it off must suppress every one of the three, and must not
 * disturb the turn itself.
 */
describe('InboundMerger lifecycle reactions', () => {
  /** Harness with turns that settle immediately, so both the received and done paths are observable. */
  function reactionHarness(reactionsEnabled: boolean | undefined, failTurn = false) {
    const clock = makeClock();
    const reacted: string[] = [];
    const deps: MergerDeps = {
      now: clock.now,
      schedule: clock.schedule,
      addReaction: vi.fn(async (_ref, emoji: string) => void reacted.push(emoji)),
      runTurn: vi.fn(() => (failTurn ? Promise.reject(new Error('boom')) : Promise.resolve())),
    };
    const merger = new InboundMerger(
      {
        mergeWindowMs: 1500,
        maxMergeWindowMs: 5000,
        reactions,
        ...(reactionsEnabled === undefined ? {} : { reactionsEnabled }),
      },
      deps
    );
    return { merger, clock, deps, reacted };
  }

  it('enabled: marks the message 👀 on receipt and ✅ when the turn completes', async () => {
    const h = reactionHarness(true);
    await h.merger.ingest(msg('m1'));
    expect(h.reacted).toEqual(['👀']);
    h.clock.advance(1500);
    await tick();
    expect(h.reacted).toEqual(['👀', '✅']);
  });

  it('disabled: sends no reaction at all, and the turn still runs', async () => {
    const h = reactionHarness(false);
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await tick();
    // The actual bug being fixed: the user's message must come back unmarked.
    expect(h.deps.addReaction).not.toHaveBeenCalled();
    expect(h.reacted).toEqual([]);
    // Suppressing the decoration must not suppress the work.
    expect(h.deps.runTurn).toHaveBeenCalledTimes(1);
    expect(h.merger.isIdle()).toBe(true);
  });

  it('disabled: a FAILED turn is also left unmarked (no ❌ either)', async () => {
    // ❌ goes through the same choke point. Losing it costs no information: turn-runner sends a
    // readable "this turn failed" message in-channel regardless.
    const h = reactionHarness(false, true);
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await tick();
    expect(h.reacted).toEqual([]);
    expect(h.merger.isIdle()).toBe(true);
  });

  it('enabled: a failed turn is marked ❌', async () => {
    const h = reactionHarness(true, true);
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await tick();
    expect(h.reacted).toEqual(['👀', '❌']);
  });

  it('omitted: defaults to reacting, so an old caller keeps the previous behavior', async () => {
    const h = reactionHarness(undefined);
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await tick();
    expect(h.reacted).toEqual(['👀', '✅']);
  });
});

/**
 * Explicit interrupt (`/stop`) — now the only way a turn is cut short.
 *
 * What it must not do is run the backlog ("stop" would then mean "stop, then immediately start the
 * next thing") — nor drop it without a word, which is how a correction typed into a turn that would
 * not stop was lost on 2026-11-13. So what never reached the agent is kept for the person's next
 * message and reported; a second `/stop` drops it, and says so. A message that already joined the
 * turn gets no ✅ — the turn it joined did not finish.
 */
describe('InboundMerger.interrupt (/stop)', () => {
  const emojis = (h: ReturnType<typeof harness>) =>
    vi.mocked(h.deps.addReaction).mock.calls.map((c) => c[1]);
  const ids = (msgs: InboundMessage[]) => msgs.map((m) => m.messageId);

  it('running: cancels the turn and keeps the backlog — not run, not dropped — and marks no ✅', async () => {
    const h = harness();

    await startTurn(h);
    await h.merger.ingest(msg('m2')); // queued behind it
    await tick();
    expect(h.abortTurn).not.toHaveBeenCalled();

    const report = h.merger.interrupt();
    expect(report.outcome).toBe('running');
    expect(ids(report.kept)).toEqual(['m2']);
    expect(report.dropped).toEqual([]);
    expect(h.abortTurn).toHaveBeenCalledTimes(1);
    expect(h.signals[0]?.aborted).toBe(true);

    h.resolveFirst();
    await tick();
    // Not promoted to a turn of its own: the stop stopped.
    expect(h.deps.runTurn).toHaveBeenCalledTimes(1);
    expect(h.merger.isIdle()).toBe(true);
    // 👀 for each of the two messages, and no ✅: the turn was stopped, not completed.
    expect(emojis(h)).toEqual(['👀', '👀']);

    // ...but it goes in with the next message, ahead of it.
    await h.merger.ingest(msg('m3'));
    h.clock.advance(1500);
    await tick();
    expect(h.batches).toEqual([['m1'], ['m2', 'm3']]);
  });

  it('running: keeps a message still being offered to the turn, whatever the agent then says', async () => {
    for (const answer of ['refused', 'joined'] as const) {
      const offer = deferred<SteerOutcome>();
      const h = harness(() => offer.promise);
      await startTurn(h);
      await h.merger.ingest(msg('m2'));
      await tick();

      // Listed as kept at once — the ack is written now, before the agent answers.
      expect(ids(h.merger.interrupt().kept)).toEqual(['m2']);
      // Joined or not, the cancel takes the turn down with it, so the agent never answers it there.
      offer.resolve(answer);
      h.resolveFirst();
      await tick();
      expect(h.deps.runTurn).toHaveBeenCalledTimes(1);

      await h.merger.ingest(msg('m3'));
      h.clock.advance(1500);
      await tick();
      expect(h.batches).toEqual([['m1'], ['m2', 'm3']]);
    }
  });

  it('running: a message that joined the turn goes down with it — no ✅ for it either', async () => {
    const h = harness(() => Promise.resolve('joined'));
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    await tick();
    expect(h.merger.interrupt().kept).toEqual([]); // the agent had it: it is not the backlog
    h.resolveFirst();
    await tick();
    expect(emojis(h)).toEqual(['👀', '👀']);
  });

  it('a message sent after /stop is not offered to the dying turn, and starts the next one when it ends', async () => {
    // #214115: `/stop`, then "give me a plan first" typed while the harness kept going.
    const h = harness(() => Promise.resolve('joined'));
    await startTurn(h);
    await h.merger.ingest(msg('before')); // joins the turn
    await tick();
    h.merger.interrupt();

    await h.merger.ingest(msg('plan first'));
    await tick();
    // The harness could take it, but it is unwinding: one that takes a message and then drops it
    // with the cancel would lose it.
    expect(h.deps.steer).toHaveBeenCalledTimes(1); // only `before`
    expect(h.merger.isIdle()).toBe(false);

    h.resolveFirst();
    await tick();
    // Written after the stop, it is the next thing: no further message needed.
    expect(h.batches).toEqual([['m1'], ['plan first']]);
  });

  it('a second /stop while the stopped turn is still running keeps what was sent in between', async () => {
    // The rest of #214115: the turn went on after the first stop, and the second one used to throw
    // the correction away.
    const h = harness();
    await startTurn(h);
    h.merger.interrupt();
    await h.merger.ingest(msg('plan first'));
    await tick();

    const second = h.merger.interrupt();
    expect(second.outcome).toBe('running');
    expect(ids(second.kept)).toEqual(['plan first']);
    expect(h.abortTurn).toHaveBeenCalledTimes(2);

    h.resolveFirst();
    await tick();
    expect(h.deps.runTurn).toHaveBeenCalledTimes(1);
    await h.merger.ingest(msg('go on'));
    h.clock.advance(1500);
    await tick();
    expect(h.batches).toEqual([['m1'], ['plan first', 'go on']]);
  });

  it('kept messages go in front of the post-stop ones when the stopped turn ends', async () => {
    const h = harness();
    await startTurn(h);
    await h.merger.ingest(msg('queued'));
    await tick();
    h.merger.interrupt();
    await h.merger.ingest(msg('after'));
    await tick();
    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1'], ['queued', 'after']]);
  });

  it('kept messages are not handed to a scheduled turn — only a person starts them', async () => {
    const h = harness();
    await startTurn(h);
    await h.merger.ingest(msg('queued'));
    await tick();
    h.merger.interrupt();
    h.resolveFirst();
    await tick();

    expect(await h.merger.enqueueSolo(msg('sched'))).toBe('ok');
    expect(h.batches).toEqual([['m1'], ['sched']]);
    await h.merger.ingest(msg('person'));
    h.clock.advance(1500);
    await tick();
    expect(h.batches).toEqual([['m1'], ['sched'], ['queued', 'person']]);
  });

  describe('before the agent has been sent the turn', () => {
    /** The first turn's input until `sent`, as the runner reports it (TurnRunner.unsentInput). */
    function starting(drop: InboundMessage[] = []) {
      const h = harness();
      let sent = false;
      h.deps.unsentInput = () => (sent ? undefined : { keep: drop.length > 0 ? [] : [msg('m1')], drop });
      return { h, send: () => (sent = true) };
    }

    it('keeps what started it: said at once, and first in the next turn', async () => {
      const { h } = starting();
      await startTurn(h);
      await h.merger.ingest(msg('m2'));
      await tick();

      const report = h.merger.interrupt();
      expect(report.outcome).toBe('collecting'); // nothing reached the agent
      expect(ids(report.kept)).toEqual(['m1', 'm2']);
      expect(h.abortTurn).toHaveBeenCalledTimes(1);
      // Again while the start unwinds: still the same two, not m1 twice.
      expect(ids(h.merger.interrupt().kept)).toEqual(['m1', 'm2']);

      h.resolveFirst();
      await tick();
      expect(h.deps.runTurn).toHaveBeenCalledTimes(1);
      await h.merger.ingest(msg('m3'));
      h.clock.advance(1500);
      await tick();
      expect(h.batches).toEqual([['m1'], ['m1', 'm2', 'm3']]);
    });

    it('once the prompt went, it is the agent\'s: not kept, and never sent twice', async () => {
      const { h, send } = starting();
      await startTurn(h);
      send();
      expect(h.merger.interrupt()).toEqual({ outcome: 'running', kept: [], dropped: [] });
    });

    it('drops a command it cannot put in front of the next message, and says so', async () => {
      const { h } = starting([msg('/compact')]);
      await startTurn(h);
      const report = h.merger.interrupt();
      expect(ids(report.dropped)).toEqual(['/compact']);
      expect(report.kept).toEqual([]);
    });

    it('is carried over a restart once, as kept', async () => {
      const { h } = starting();
      await startTurn(h);
      h.merger.interrupt();
      h.merger.handOff(true);
      const carried = h.merger.carried()!;
      expect([ids(carried.held), ids(carried.queued)]).toEqual([['m1'], []]);
    });

    it('goes in ahead of a queued message sent now in its place', async () => {
      const { h } = starting();
      await startTurn(h);
      await h.merger.ingest(msg('m2'));
      await tick();
      expect(ids(h.merger.sendNow('m2', { interrupt: true }))).toEqual(['m2']);
      h.resolveFirst();
      await tick();
      expect(h.batches).toEqual([['m1'], ['m1', 'm2']]);
    });
  });

  it('collecting: drops the batch before it ever reaches the agent, and says which', async () => {
    const h = harness();

    await h.merger.ingest(msg('m1')); // inside the merge window, nothing dispatched yet
    const report = h.merger.interrupt();
    expect(report.outcome).toBe('collecting');
    expect(ids(report.dropped)).toEqual(['m1']);

    h.clock.advance(5000); // the window would have elapsed long ago
    await tick();
    expect(h.deps.runTurn).not.toHaveBeenCalled();
    expect(h.abortTurn).not.toHaveBeenCalled(); // there was no turn to abort
    expect(h.merger.isIdle()).toBe(true);
  });

  it('idle: a second /stop drops what the first kept, and says which', async () => {
    const h = harness();
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    await tick();
    h.merger.interrupt();
    h.resolveFirst();
    await tick();

    const again = h.merger.interrupt();
    expect(again.outcome).toBe('idle');
    expect(ids(again.dropped)).toEqual(['m2']);
    expect(h.merger.interrupt().dropped).toEqual([]); // and it is gone

    await h.merger.ingest(msg('m3'));
    h.clock.advance(1500);
    await tick();
    expect(h.batches).toEqual([['m1'], ['m3']]);
  });

  it('dropKept: lets go of what a stop kept (for /new)', async () => {
    const h = harness();
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    await tick();
    h.merger.interrupt();
    h.resolveFirst();
    await tick();
    expect(ids(h.merger.dropKept())).toEqual(['m2']);
    expect(h.merger.dropKept()).toEqual([]);
  });

  it('idle: reports idle and touches nothing', async () => {
    const h = harness();
    expect(h.merger.interrupt()).toEqual({ outcome: 'idle', kept: [], dropped: [] });
    expect(h.abortTurn).not.toHaveBeenCalled();
    expect(h.deps.runTurn).not.toHaveBeenCalled();
  });
});

describe('stopInputNote', () => {
  const m = (content: string, extra: Partial<InboundMessage> = {}): InboundMessage => ({ ...msg('x'), content, ...extra });

  it('says nothing when the stop kept and dropped nothing', () => {
    expect(stopInputNote([], [])).toBe('');
  });

  it('quotes what was kept, and how to send or drop it', () => {
    expect(stopInputNote([m('请你给我先出个完善的方案')], [])).toBe(
      'Kept this message for your next one — the agent has not seen it yet, and it goes in with whatever you send next. `/stop` again drops it:\n' +
        '> 请你给我先出个完善的方案'
    );
  });

  it('quotes what was dropped', () => {
    expect(stopInputNote([], [m('a'), m('b')])).toBe('Dropped these 2 messages — the agent never saw them:\n> a\n> b');
  });

  it('flattens and cuts a long message, counts attachments, and caps the list', () => {
    const long = 'x'.repeat(300);
    const note = stopInputNote(
      [m(`line one\n\nline two`), m(long), m('', { attachments: [{ type: 'image', url: 'u' }] }), m('4'), m('5'), m('6'), m('7')],
      []
    );
    const lines = note.split('\n');
    expect(lines[1]).toBe('> line one line two');
    expect(lines[2]!.length).toBeLessThan(130);
    expect(lines[2]!.endsWith('…')).toBe(true);
    expect(lines[3]).toBe('> [1 attachment]');
    expect(lines.at(-1)).toBe('> … and 2 more');
  });
});

describe('InboundMerger: queueBehind (task-send --interrupt)', () => {
  it('never offers the message to the turn that was just stopped, even when the harness could take it', async () => {
    const h = harness(() => Promise.resolve('joined'));
    await startTurn(h);

    h.merger.queueBehind(msg('m2'));
    await tick();
    expect(h.deps.steer).not.toHaveBeenCalled();

    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1'], ['m2']]);
    expect(h.merger.isIdle()).toBe(true);
  });

  it('starts a turn as usual when nothing is running', async () => {
    const h = harness();
    h.merger.queueBehind(msg('m1'));
    h.clock.advance(1500);
    await tick();
    expect(h.batches).toEqual([['m1']]);
  });
});

describe('InboundMerger: gateway pending-steer queue, recall, and immediate send', () => {
  function pendingHarness(opts: { steerDelayMs?: number; canSteer?: () => boolean } = {}) {
    const clock = makeClock();
    const batches: string[][] = [];
    const steered: string[][] = [];
    const delivered: string[][] = [];
    const snapshots: Array<Array<{ id: string; reason: string; canSendNow: boolean }>> = [];
    let resolveFirst: () => void = () => {};
    const steer = vi.fn(async (batch: InboundMessage[]): Promise<SteerOutcome> => {
      steered.push(batch.map((m) => m.messageId));
      return 'joined';
    });
    const merger = new InboundMerger(
      {
        mergeWindowMs: 1500,
        maxMergeWindowMs: 5000,
        reactions,
        steerDelayMs: opts.steerDelayMs ?? 3000,
      },
      {
        now: clock.now,
        schedule: clock.schedule,
        addReaction: vi.fn().mockResolvedValue(undefined),
        runTurn: vi.fn((batch: InboundMessage[]) => {
          batches.push(batch.map((m) => m.messageId));
          if (batches.length === 1) return new Promise<void>((r) => (resolveFirst = r));
          return Promise.resolve();
        }),
        steer,
        canSteer: opts.canSteer,
        onPendingChange: (items) => {
          snapshots.push(items.map((i) => ({ id: i.id, reason: i.reason, canSendNow: i.canSendNow })));
        },
        onPendingDeliver: (msgs) => {
          delivered.push(msgs.map((m) => m.messageId));
        },
      }
    );
    return { clock, merger, batches, steered, delivered, snapshots, resolveFirst: () => resolveFirst() };
  }

  it('counts a message held for the running turn as one no turn has yet, until it is delivered', async () => {
    const h = pendingHarness();
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await h.merger.ingest(msg('m2'));
    expect(h.merger.awaiting().map((m) => m.messageId)).toEqual(['m2']);
    h.clock.advance(3000);
    await tick();
    expect(h.steered).toEqual([['m2']]);
    expect(h.merger.awaiting()).toEqual([]);
  });

  it('holds mid-turn messages during active tools and flushes them as one batch at tool finish', async () => {
    const h = pendingHarness();
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await tick();
    h.merger.setActiveTools(1, false);

    await h.merger.ingest(msg('m2'));
    await h.merger.ingest(msg('m3'));
    h.clock.advance(10_000);
    await tick();
    expect(h.steered).toEqual([]);
    expect(h.merger.pendingItems().map((i) => [i.id, i.reason, i.canSendNow])).toEqual([
      ['m2', 'tool', true],
      ['m3', 'tool', true],
    ]);

    h.merger.setActiveTools(0, true);
    await tick();
    expect(h.steered).toEqual([['m2', 'm3']]);
    expect(h.delivered).toEqual([['m2', 'm3']]);
    expect(h.merger.pendingItems()).toEqual([]);
  });

  it('waits steerDelayMs when no tool is active, pauses if a tool starts, and supports recall before delivery', async () => {
    const h = pendingHarness({ steerDelayMs: 3000 });
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await tick();

    await h.merger.ingest(msg('m2'));
    await h.merger.ingest(msg('m3'));
    expect(h.merger.pendingItems().map((i) => [i.id, i.reason])).toEqual([
      ['m2', 'delay'],
      ['m3', 'delay'],
    ]);

    // Recall m2 by id; m3 remains queued.
    const recalled = h.merger.recall({ messageId: 'm2' });
    expect(recalled.map((m) => m.messageId)).toEqual(['m2']);
    expect(h.merger.pendingItems().map((i) => i.id)).toEqual(['m3']);

    // A tool starts before the 3s timer fires -> switches from delay to tool wait.
    h.clock.advance(1000);
    h.merger.setActiveTools(1, false);
    h.clock.advance(5000);
    await tick();
    expect(h.steered).toEqual([]);
    expect(h.merger.pendingItems().map((i) => i.reason)).toEqual(['tool']);

    // Tool finishes -> only m3 is steered.
    h.merger.setActiveTools(0, true);
    await tick();
    expect(h.steered).toEqual([['m3']]);
  });

  it('supports immediate: true on ingest and sendNow() on queued items', async () => {
    const h = pendingHarness({ steerDelayMs: 3000 });
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await tick();
    h.merger.setActiveTools(1, false);

    // Immediate message bypasses the pending queue.
    await h.merger.ingest({ ...msg('fast'), immediate: true });
    await tick();
    expect(h.steered).toEqual([['fast']]);

    // Normal mid-turn message waits; sendNow promotes it immediately.
    await h.merger.ingest(msg('m2'));
    await h.merger.ingest(msg('m3'));
    expect(h.merger.pendingItems().map((i) => i.id)).toEqual(['m2', 'm3']);

    const sent = h.merger.sendNow('m2');
    expect(sent.map((m) => m.messageId)).toEqual(['m2']);
    await tick();
    expect(h.steered).toEqual([['fast'], ['m2']]);
    expect(h.merger.pendingItems().map((i) => i.id)).toEqual(['m3']);

    // Recall all clears remaining pending messages.
    expect(h.merger.recall({ all: true }).map((m) => m.messageId)).toEqual(['m3']);
    expect(h.merger.pendingItems()).toEqual([]);
  });

  it('keeps non-steerable mid-turn messages in queued (reason: turn, canSendNow: false) and allows recalling them', async () => {
    const h = pendingHarness({ steerDelayMs: 3000, canSteer: () => false });
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await tick();

    await h.merger.ingest(msg('m2'));
    expect(h.merger.pendingItems()).toEqual([
      expect.objectContaining({ id: 'm2', reason: 'turn', canSendNow: false }),
    ]);
    expect(h.merger.sendNow('m2')).toEqual([]);
    expect(h.merger.recall().map((m) => m.messageId)).toEqual(['m2']);

    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1']]);
  });

  it('aborts the running turn and immediately dispatches a queued message when sendNow is called with interrupt: true', async () => {
    const h = pendingHarness({ steerDelayMs: 3000, canSteer: () => false });
    await h.merger.ingest(msg('m1'));
    h.clock.advance(1500);
    await tick();

    await h.merger.ingest(msg('m2'));
    await h.merger.ingest(msg('m3'));
    expect(h.merger.sendNow('m3', { interrupt: true }).map((m) => m.messageId)).toEqual(['m3']);

    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1'], ['m3', 'm2']]);
    expect(h.delivered).toEqual([['m3', 'm2']]);
    expect(h.merger.pendingItems()).toEqual([]);
  });
});

describe('InboundMerger: a gateway restart (handOff / restore)', () => {
  it('keeps what the agent does not have, and from then on runs nothing — what arrives later is kept too', async () => {
    const h = harness();
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    h.merger.handOff(false);
    await h.merger.ingest(msg('m3'));
    void h.merger.enqueueSolo(msg('s1'));
    h.resolveFirst();
    await tick();
    expect(h.batches).toEqual([['m1']]);
    const c = h.merger.carried()!;
    expect(c.queued.map((m) => m.messageId)).toEqual(['m2', 'm3']);
    expect(c.solo.map((b) => b.map((m) => m.messageId))).toEqual([['s1']]);
  });

  it('carries the running batch first when it never reached the agent', async () => {
    const h = harness();
    await startTurn(h);
    await h.merger.ingest(msg('m2'));
    h.merger.handOff(true);
    expect(h.merger.carried()!.queued.map((m) => m.messageId)).toEqual(['m1', 'm2']);
  });

  it('a batch still in its merge window is carried, and the conversation reads as between turns', async () => {
    const h = harness();
    await h.merger.ingest(msg('m1'));
    expect(h.merger.isIdle()).toBe(false);
    h.merger.handOff(false);
    expect(h.merger.isIdle()).toBe(true);
    h.clock.advance(5000);
    expect(h.deps.runTurn).not.toHaveBeenCalled();
    expect(h.merger.carried()!.queued.map((m) => m.messageId)).toEqual(['m1']);
  });

  it('has nothing to carry when nothing waited', async () => {
    const h = harness();
    await startTurn(h);
    h.merger.handOff(false);
    expect(h.merger.carried()).toBeUndefined();
  });

  it('restores behind the turn carried on: the person\'s messages next, then the solo turns', async () => {
    const h = harness();
    void h.merger.enqueueSolo(msg('reconnect'));
    await tick();
    h.merger.restore({ held: [], queued: [msg('m2'), msg('m3')], solo: [[msg('s1')]] });
    expect(h.merger.pendingItems().map((p) => p.content)).toEqual(['m2', 'm3']);
    h.resolveFirst();
    await tick();
    await tick();
    expect(h.batches).toEqual([['reconnect'], ['m2', 'm3'], ['s1']]);
  });

  it('restores into an idle conversation as the person\'s next batch, with what a stop kept in front', async () => {
    const h = harness();
    h.merger.restore({ held: [msg('k')], queued: [msg('m2')], solo: [] });
    h.clock.advance(1500);
    expect(h.batches).toEqual([['k', 'm2']]);
  });
});
