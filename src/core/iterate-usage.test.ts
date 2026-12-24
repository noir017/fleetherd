import { describe, expect, it } from 'vitest';
import type { TurnUsage } from '../types.js';
import { addUp, jobUsageText, meterTurn, totalUsageLines, type MeteredSession, type Tally } from './iterate-usage.js';
import { jobOf, newIteration, type Desk, type TakenHandIn as HandIn, type IterateRecord, type Iteration } from './iterate.js';
import { recordText } from './iterate-messages.js';
import { reduce, type IterateEvent } from './iterate-reduce.js';
import type { OlderIteration } from './iterate-older.js';
import { asVersion2 } from './iterate.test-helpers.js';

const T0 = Date.UTC(2026, 0, 5, 2, 0, 0);
const NEXT: HandIn = { kind: 'next', what: 'Show the queue length', evidence: 'users ask', done: 'it shows', verify: 'open the page' };
const PROOF = [{ file: '1/1/out.txt', name: 'out.txt', size: 12 }];
const DONE = { kind: 'done' } as const;

const tokens = (n: number) => ({ total: n, input: n, cacheRead: 0, cacheWrite: 0, output: 0 });
/** A turn of `session`, not its first: `n` tokens, and what that conversation has cost by now. */
const again = (session: string, n?: number, cost?: number, more: Partial<TurnUsage> = {}): TurnUsage => ({
  session,
  subagents: 0,
  ...(n !== undefined ? { tokens: tokens(n) } : {}),
  ...(cost !== undefined ? { sessionCost: { amount: cost, currency: 'USD' } } : {}),
  ...more,
});
const first = (session: string, n?: number, cost?: number, more: Partial<TurnUsage> = {}): TurnUsage => again(session, n, cost, { opened: true, ...more });

/** An iteration without its daemon; every state goes through JSON, as a restart would have it. */
class Loop {
  now = T0;
  log = new Map<string, IterateRecord>();
  constructor(
    public it: Iteration = newIteration(
      { id: 'abc123', name: 'app', project: { host: 'local', dir: '/home/me/app', branch: 'main' }, home: '/home/me/.fleetherd/iterate/abc123', platform: 'web', direction: 'Better.' },
      T0
    )
  ) {}
  /** The state with the job under way and the shelf by name. */
  get flat(): OlderIteration {
    return asVersion2(this.it);
  }
  send(...events: IterateEvent[]): this {
    for (const ev of events) {
      const out = reduce(this.it, ev, (this.now += 1_000));
      this.it = JSON.parse(JSON.stringify(out.it)) as Iteration;
      for (const r of out.records) this.log.set(r.key, JSON.parse(JSON.stringify(r)) as IterateRecord);
    }
    return this;
  }
  used(role: Desk, used: TurnUsage, n = role === 'main' ? undefined : role === 'pick' ? this.it.round.n : this.flat.item?.n): this {
    return this.send({ type: 'used', role, ...(n !== undefined ? { n } : {}), used });
  }
  sent(): this {
    return this.send({ type: 'sent', gen: this.flat.gen });
  }
  /** Its message goes out, and the turn that answers it used that. */
  turn(role: Desk, used: TurnUsage): this {
    return this.sent().used(role, used);
  }
  /** Its own picking, or the one that is under way; the job is taken up at once. */
  picks(used: TurnUsage, ...hands: HandIn[]): this {
    if (!this.it.pick) this.send({ type: 'pick' });
    this.send({ type: 'sent', gen: this.it.pick!.gen }, ...(hands.length ? hands : [NEXT]).map((hand) => ({ type: 'handIn' as const, hand }))).used('pick', used);
    this.send({ type: 'ended', role: 'pick', end: DONE, page: { text: 'p', changed: true } });
    return hands.length ? this : this.send({ type: 'begin', n: this.it.items });
  }
  works(used: TurnUsage, head: string): this {
    if (this.flat.phase === 'prepare') this.send({ type: 'prepared', gen: this.flat.gen, base: 'base1' });
    return this.turn('worker', used).send({ type: 'ended', role: 'worker', end: DONE, head, files: ['src/a.ts'] });
  }
  judged(used: TurnUsage, verdict: 'pass' | 'redo'): this {
    return this.sent()
      .send({ type: 'handIn', hand: { kind: 'verdict', verdict, reason: 'seen' }, evidence: PROOF })
      .used('reviewer', used)
      .send({ type: 'ended', role: 'reviewer', end: DONE, head: this.flat.item?.commit });
  }
  merged(): this {
    return this.send({ type: 'merged', n: this.flat.item!.n, gen: this.flat.gen, result: { kind: 'ready' } });
  }
  rec(key: string): IterateRecord {
    return this.log.get(key)!;
  }
  /** Whole = by role = jobs + pickings that queued none or several + the rest, in every number. */
  addsUp(): Tally {
    return this.addsUpWith([]);
  }
  /** `queued`: what is with jobs that nobody has begun. */
  addsUpWith(queued: ReadonlyArray<Tally | undefined>): Tally {
    const { roles, other } = this.it.spent!;
    const whole = addUp([roles.main, roles.worker, roles.reviewer]);
    const open = this.flat.item;
    const parts = addUp([
      ...[...this.log.values()].filter((r) => r.key !== String(open?.n)).flatMap((r) => [r.picked, ...(r.steps ?? []).map((s) => s.spent)]),
      open?.picked,
      ...(open?.steps ?? []).map((s) => s.spent),
      this.it.pick?.spent,
      ...queued,
      other,
    ]);
    expect(parts).toEqual(whole);
    return whole;
  }
}
const running = (): Loop => new Loop().send({ type: 'start' });

describe('one turn against the last one of its conversation', () => {
  const meter = (used: TurnUsage[], from: MeteredSession[] = []): Tally[] => {
    let sessions = from;
    return used.flatMap((r, i) => {
      const out = meterTurn(sessions, r, T0 + i);
      if (out) sessions = JSON.parse(JSON.stringify(out.sessions)) as MeteredSession[];
      return out ? [out.turn] : [];
    });
  };

  it('costs what the total went up by, also in another process, and counts the conversation once', () => {
    expect(meter([first('S1', 10, 0.00172), again('S1', 30, 0.00688), again('S1', 20, 0.01058)])).toEqual([
      { turns: 1, agents: 1, tokens: tokens(10), cost: { USD: 0.00172 } },
      { turns: 1, agents: 0, tokens: tokens(30), cost: { USD: 0.00516 } },
      { turns: 1, agents: 0, tokens: tokens(20), cost: { USD: 0.0037 } },
    ]);
  });

  it('begins from nothing in a cleared conversation, and where a total was begun anew', () => {
    expect(meter([first('S1', 1, 5), first('S2', 1, 0.5), again('S1', 1, 5.25), again('S1', 1, 0.25)]).map((t) => t.cost)).toEqual([{ USD: 5 }, { USD: 0.5 }, { USD: 0.25 }, { USD: 0.25 }]);
    // A crashed result reads zero: nothing is known of that turn, and the next is measured from before it.
    expect(meter([first('S1', 1, 5), again('S1', 1, 0), again('S1', 1, 5.5)])).toMatchObject([{ cost: { USD: 5 } }, { costShort: true }, { cost: { USD: 0.5 } }]);
  });

  it('takes what a conversation cost before it was first seen for a start, and says that there was more', () => {
    const [seen, next] = meter([again('S1', 10, 40), again('S1', 10, 41)]);
    expect(seen).toEqual({ turns: 1, agents: 1, tokens: tokens(10), costShort: true });
    expect(next).toEqual({ turns: 1, agents: 0, tokens: tokens(10), cost: { USD: 1 } });
    // Also when it says its cost only later.
    expect(meter([again('S1', 10), again('S1', 10, 40), again('S1', 10, 41)]).map((t) => t.cost)).toEqual([undefined, undefined, { USD: 1 }]);
    // One seen from its start whose first turn was silent: the reading has that in it.
    expect(meter([first('S1'), again('S1', 10, 2)])[1]).toEqual({ turns: 1, agents: 0, tokens: tokens(10), cost: { USD: 2 } });
  });

  it('keeps currencies apart', () => {
    const eur = { sessionCost: { amount: 3, currency: 'EUR' } };
    expect(addUp(meter([first('S1', 1, 5), first('S2', 1, undefined, eur), again('S1', 1, 6)])).cost).toEqual({ USD: 6, EUR: 3 });
    expect(meter([first('S1', 1, 5), again('S1', 1, undefined, eur)])[1]).toMatchObject({ costShort: true });
  });

  it('counts a turn nobody saw the end of, unless what it used was on record before the gateway went away', () => {
    expect(meter([first('S1', 10, 1), again('S1', undefined, undefined, { unseen: T0 + 500 })])).toMatchObject([{}, { turns: 1, agents: 0, agentsShort: true, tokensShort: true, costShort: true }]);
    expect(meter([first('S1', 10, 1), again('S1', undefined, undefined, { unseen: T0 - 500 })])).toHaveLength(1);
    expect(meter([again('S9', undefined, undefined, { unseen: T0 })])).toEqual([{ turns: 1, agents: 1, agentsShort: true, tokensShort: true, costShort: true }]);
  });

  it('says of a sum that there is more as soon as one part does not say all', () => {
    const [all, none] = meter([first('S1', 10, 1), first('S2')]) as [Tally, Tally];
    expect(addUp([all, none])).toEqual({ turns: 2, agents: 2, tokens: tokens(10), cost: { USD: 1 }, tokensShort: true, costShort: true });
    expect(addUp([none, none])).toEqual({ turns: 2, agents: 2, tokensShort: true, costShort: true });
    expect(addUp([])).toEqual({ turns: 0, agents: 0 });
  });
});

describe('whose turn it is', () => {
  /** Picked in two turns, sent back once, passed the second check, told of; the worker's agent never says what it costs. */
  function whole(): Loop {
    return running()
      .turn('pick', first('M1', 100, 1))
      .send({ type: 'ended', role: 'pick', end: DONE })
      .picks(again('M1', 50, 1.5))
      .works(first('W1', 1000, undefined, { subagents: 2 }), 'c1')
      .judged(first('R1', 300, 0.75), 'redo')
      .works(again('W1', 400), 'c2')
      .judged(first('R2', 200, 0.25), 'pass')
      .merged();
  }

  it('is the job\'s that was picked, each step with its own, and the whole is what they add up to', () => {
    const l = whole();
    const rec = l.rec('1');
    expect(rec).toMatchObject({ outcome: 'waiting', picked: { turns: 2, agents: 1, tokens: { total: 150 }, cost: { USD: 1.5 } } });
    expect(rec.steps!.map(({ what, spent }) => ({ what, spent }))).toEqual([
      { what: 'work', spent: { turns: 1, agents: 3, tokens: tokens(1000), costShort: true } },
      { what: 'check', spent: { turns: 1, agents: 1, tokens: tokens(300), cost: { USD: 0.75 } } },
      // The same conversation again: no other agent.
      { what: 'work', spent: { turns: 1, agents: 0, tokens: tokens(400), costShort: true } },
      { what: 'check', spent: { turns: 1, agents: 1, tokens: tokens(200), cost: { USD: 0.25 } } },
      { what: 'merge' },
      { what: 'wait' },
    ]);
    // The person's talk with the main agent is no job's.
    l.used('main', first('T1', 70, 0.25));
    expect(l.it.spent).toMatchObject({ since: T0, other: { turns: 1, agents: 1, cost: { USD: 0.25 } }, roles: { main: { turns: 3, agents: 2 }, worker: { turns: 2, agents: 3 }, reviewer: { turns: 2, agents: 2 } } });
    expect(l.addsUp()).toEqual({ turns: 7, agents: 7, tokens: tokens(2120), cost: { USD: 2.75 }, costShort: true });
  });

  it('stays with the job when the person takes it, and goes on when that has to be reworked', () => {
    const l = whole().used('main', first('T1', 70, 0.25));
    l.send({ type: 'accept', n: 1 }, { type: 'merged', n: 1, result: { kind: 'conflict', main: 'mm', files: ['src/a.ts'] } });
    l.picks(first('M2', 10, 0.1), { kind: 'none', looked: 'nothing' }).send({ type: 'begin', n: 1 });
    expect(l.flat.item).toMatchObject({ n: 1, picked: { turns: 2 } });
    l.works(first('W2', 5), 'c3');
    const waited = ['work', 'check', 'work', 'check', 'merge', 'wait'];
    expect(l.rec('1').steps!.map((s) => s.what)).toEqual(waited);
    l.judged(first('R3', 6, 0.5), 'pass').merged().send({ type: 'accept', n: 1 }, { type: 'merged', n: 1, result: { kind: 'landed', sha: 'mm2' } });
    const more = [{ what: 'merge', bad: 'conflict' }, { what: 'work', spent: { agents: 1, tokens: { total: 5 } } }, { what: 'check', spent: { cost: { USD: 0.5 } } }, { what: 'merge' }, { what: 'wait' }, { what: 'merge' }];
    expect(l.rec('1')).toMatchObject({ outcome: 'landed', landed: 'mm2', steps: [...waited.map((what) => ({ what })), ...more] });
    l.addsUp();
  });

  it('is on a record of its own when nothing was found, it was given up, or only a question came of it', () => {
    const l = running().picks(first('M1', 10, 1), { kind: 'none', looked: 'nothing' });
    expect(l.rec('r1')).toMatchObject({ outcome: 'none', picked: { turns: 1, agents: 1, tokens: { total: 10 } } });
    l.send({ type: 'go' });
    for (let i = 0; i < 4; i++) l.turn('pick', i ? again('M2', 1, i + 1) : first('M2', 1, 1)).send({ type: 'ended', role: 'pick', end: DONE });
    for (let i = 0; i < 6 && !l.log.has('r2'); i++) l.sent().used('pick', again('M2')).send({ type: 'ended', role: 'pick', end: { kind: 'failed', note: 'x' } });
    expect(l.rec('r2').picked!.turns).toBeGreaterThan(4);
    l.addsUp();
    l.send({ type: 'go' });
    l.picks(first('M3', 7, 1), { kind: 'ask', question: 'q?', options: [] });
    expect(l.rec('r3').picked).toMatchObject({ turns: 1, tokens: { total: 7 } });
    expect(l.it.spent!.other).toBeUndefined();
    l.addsUp();
  });

  it('is the job\'s alone when a picking queued one, and nobody can tell whose when it queued more', () => {
    const l = running().picks(first('M1', 10, 1), NEXT, { ...NEXT, what: 'Another' } as HandIn, { kind: 'none', looked: 'the header, the footer' });
    expect([...l.log.keys()]).toEqual(['r1']);
    expect(l.rec('r1')).toMatchObject({ outcome: 'picked', title: '#1, #2', note: 'the header, the footer', picked: { turns: 1, tokens: { total: 10 } } });
    expect(l.it.entries.map((e) => e.picked)).toEqual([{ turns: 0, agents: 0 }, { turns: 0, agents: 0 }]);
    l.addsUpWith(l.it.entries.map((e) => e.picked));
    // Told of late: the turn was stopped, or its end was seen only by the next process.
    l.used('pick', again('M1', 5, 2), 1);
    expect(l.rec('r1').picked).toMatchObject({ turns: 2, tokens: { total: 15 }, cost: { USD: 2 } });
    // One job, and with it that there is nothing else: on record, where it cost nothing.
    const one = running().picks(first('M1', 10, 1), NEXT, { kind: 'none', looked: 'the footer' });
    expect(one.it.entries[0]!.picked).toMatchObject({ turns: 1, tokens: { total: 10 } });
    expect(one.rec('r1')).toMatchObject({ outcome: 'none', note: 'the footer' });
    expect(one.rec('r1')).not.toHaveProperty('picked');
    one.addsUpWith([one.it.entries[0]!.picked]);
  });

  it('goes to the one job wherever that is by then, also when its topic told of a turn too late', () => {
    const l = running().send({ type: 'opened', topics: { pick: { channel: 'main', thread: 'p1' } }, n: 1 }).sent().send({ type: 'handIn', hand: NEXT }, { type: 'begin', n: 1 }, { type: 'skip', reason: 'no' });
    expect(l.rec('1')).toMatchObject({ outcome: 'skipped', topics: { pick: 'p1' }, picked: { turns: 0 } });
    l.used('pick', first('M1', 10, 1)).send({ type: 'ended', role: 'pick', end: DONE });
    expect(l.rec('1').picked).toMatchObject({ turns: 1, tokens: { total: 10 } });
    l.used('pick', again('M1', 5, 2), 1);
    expect(l.rec('1').picked).toMatchObject({ turns: 2, tokens: { total: 15 } });
    expect(l.log.has('r1')).toBe(false);
    l.addsUp();
  });

  it('stays with a job that is crossed off before anybody began it', () => {
    const l = running().picks(first('M1', 10, 1), NEXT).picks(first('M2', 3, 1), { kind: 'decline', n: 1, why: 'it is so already' });
    expect(l.rec('1')).toMatchObject({ outcome: 'declined', picked: { turns: 1, tokens: { total: 10 } } });
    expect(l.rec('r2')).toMatchObject({ outcome: 'none', picked: { turns: 1, tokens: { total: 3 } } });
    l.addsUp();
    // By the picking that queued it: nothing is that job's yet, and the turn is on that picking's own record.
    const own = running().picks(first('M1', 10, 1), NEXT, { kind: 'decline', n: 1, why: 'it is so already' });
    expect(own.rec('r1')).toMatchObject({ outcome: 'none', picked: { turns: 1, tokens: { total: 10 } } });
    own.addsUp();
  });

  it('is nobody\'s while the main agent drafts or talks with the person', () => {
    const l = new Loop(newIteration({ ...new Loop().it, direction: undefined }, T0)).turn('main', first('M0', 5, 1));
    expect(l.it.spent!.other).toMatchObject({ turns: 1 });
    l.send({ type: 'direction', text: 'Better.' }, { type: 'start' }).picks(first('M1', 5, 1));
    l.used('main', again('M0', 9, 2));
    expect(l.it.spent!.other).toMatchObject({ turns: 2, tokens: { total: 14 } });
    expect(l.flat.item!.picked).toMatchObject({ turns: 1, tokens: { total: 5 } });
    l.addsUp();
  });

  it('is the step\'s for a turn that was stopped, failed, was reminded or tried again: each counts', () => {
    const l = running().picks(first('M1', 1, 1)).send({ type: 'prepared', gen: 3, base: 'b' });
    l.turn('worker', first('W1')).send({ type: 'ended', role: 'worker', end: { kind: 'stopped' } }, { type: 'resume' });
    l.turn('worker', again('W1', 10)).send({ type: 'ended', role: 'worker', end: { kind: 'failed', note: 'broke' } });
    l.turn('worker', again('W1', 10)).send({ type: 'ended', role: 'worker', end: DONE, head: 'b' });
    l.works(again('W1', 10), 'c1');
    expect(l.flat.item!.steps![0]!.spent).toEqual({ turns: 4, agents: 1, tokens: tokens(30), tokensShort: true, costShort: true });
    l.addsUp();
  });
});

describe('a conversation whose first turn the gateway was killed in', () => {
  const lost = (session: string): TurnUsage => again(session, undefined, undefined, { unseen: T0 });
  /** At its first turn, in a conversation that was cleared for it or, as before this was kept, may not have been. */
  const atWork = (cleared = true): Loop => {
    const l = running().picks(first('M1', 10, 1)).send({ type: 'prepared', gen: 3, base: 'b' });
    return (cleared ? l.send({ type: 'renewed', role: 'worker' }) : l).sent();
  };
  const goesOn = (l: Loop, used: TurnUsage): Loop => l.send({ type: 'ended', role: 'worker', end: { kind: 'failed', note: 'gone' } }).turn('worker', used);
  const work = (l: Loop): Tally => l.flat.item!.steps![0]!.spent!;

  it('began with nothing when it was cleared for that turn: all it has cost counts, and there may be more', () => {
    const l = goesOn(atWork().used('worker', lost('W1')), again('W1', 10, 0.2));
    expect(work(l)).toEqual({ turns: 2, agents: 1, agentsShort: true, tokens: tokens(10), tokensShort: true, cost: { USD: 0.2 }, costShort: true });
    l.send({ type: 'skip' });
    expect(recordText(l.rec('1'), { branch: 'main', locale: 'en', tz: 'UTC', evidenceDir: '/e' })).toContain('- Work: agents at least 1 · turns 2 · tokens at least 10 · cost at least 0.2000 USD');
    l.addsUp();
    // The same for the main agent, whose conversation goes on when what it handed in stands.
    const m = running().send({ type: 'renewed', role: 'pick' }).sent().send({ type: 'handIn', hand: NEXT }).used('pick', lost('M1'));
    m.used('pick', again('M1', 5, 0.3));
    expect(m.it.spent!.roles.main!.cost).toEqual({ USD: 0.3 });
  });

  it('is only a point to measure from when nobody knows how it began', () => {
    const l = goesOn(atWork(false).used('worker', lost('W1')), again('W1', 10, 40));
    expect(work(l)).toMatchObject({ turns: 2, tokens: tokens(10), costShort: true });
    expect(work(l).cost).toBeUndefined();
  });

  it('is told from one that took its place after a turn was heard, which may be a copy with the cost of the first', () => {
    const l = goesOn(atWork().used('worker', again('W1', 10, 5)).used('worker', lost('W2')), again('W2', 10, 5.5));
    expect(work(l).cost).toEqual({ USD: 5 });
    // A turn of the last job's that is told of late is not the first of this one's.
    const other = atWork().used('worker', again('W0', 1, 9), 77).used('worker', lost('W1'));
    expect(work(goesOn(other, again('W1', 10, 0.2))).cost).toEqual({ USD: 0.2 });
  });
});

describe('a turn that is told of after its job was called off', () => {
  const working = (): Loop => running().picks(first('M1', 10, 1)).send({ type: 'prepared', gen: 3, base: 'b' }).sent();

  it('goes to the record that is there already, on the step that was stopped', () => {
    for (const off of [{ type: 'skip', reason: 'no' }, { type: 'end' }] as const) {
      const l = working().send(off);
      expect(l.rec('1')).toMatchObject({ outcome: 'skipped', steps: [{ what: 'work' }] });
      const at = l.rec('1').at;
      l.used('worker', first('W1', 500, 2), 1);
      expect(l.rec('1')).toMatchObject({ outcome: 'skipped', at, picked: { turns: 1 }, steps: [{ what: 'work', spent: { turns: 1, agents: 1, tokens: { total: 500 }, cost: { USD: 2 } } }] });
      expect(l.it.recent).toEqual([l.rec('1')]);
      l.addsUp();
    }
  });

  it('goes to a rework that was stopped, not to the work that was done', () => {
    const l = running().picks(first('M1', 10, 1)).works(first('W1', 100), 'c1').judged(first('R1', 1, 1), 'redo').sent().send({ type: 'skip' });
    l.used('worker', again('W1', 7), 1);
    expect(l.rec('1').steps!.map((s) => s.spent?.tokens?.total)).toEqual([100, 1, 7]);
    l.addsUp();
  });

  it('is told apart from the next job\'s, and stays with one that waits for the person', () => {
    const l = working().send({ type: 'skip' });
    l.used('main', first('T1', 1, 0.5));
    l.picks(first('M2', 1, 1)).works(first('W2', 20), 'c1').used('worker', first('W1', 500), 1);
    expect(l.rec('1').steps![0]!.spent!.tokens!.total).toBe(500);
    expect(l.flat.item!.steps![0]!.spent!.tokens!.total).toBe(20);
    l.judged(first('R2', 1, 1), 'pass').merged().used('reviewer', again('R2', 4, 2), 2);
    expect(l.flat.shelf[0]!.steps![1]!.spent).toMatchObject({ turns: 2, tokens: { total: 5 } });
    expect(l.rec('2').steps![1]!.spent).toMatchObject({ turns: 2, tokens: { total: 5 } });
    // Of a job nobody remembers it is still in the whole.
    l.used('worker', first('W0', 3), 77);
    expect(l.it.spent!.other!.tokens!.total).toBe(4);
    l.addsUp();
  });

  it('is on the record of a picking that was called off with the iteration', () => {
    const l = running().send({ type: 'opened', topics: { pick: { channel: 'main', thread: 'p1' } }, n: 1 }).sent().send({ type: 'end' });
    expect(l.rec('r1')).toMatchObject({ outcome: 'skipped', topics: { pick: 'p1' }, picked: { turns: 0 } });
    l.used('pick', first('M1', 5, 1), 1);
    expect(l.rec('r1')).toMatchObject({ outcome: 'skipped', picked: { turns: 1, tokens: { total: 5 } } });
    expect(l.it.spent!.other).toBeUndefined();
    l.addsUp();
  });
});

describe('an iteration from before turns were counted', () => {
  /** What that version had on disk with a job under way. */
  function before(): Loop {
    const l = running().picks(first('M1', 10, 40)).send({ type: 'prepared', gen: 3, base: 'b' }).sent();
    const { spent: _s, sessions: _m, ...it } = l.it;
    delete jobOf(it)!.picked;
    l.it = it;
    l.log.clear();
    return l;
  }

  it('counts from the first turn on, and says of the job under way that there was more', () => {
    const l = before();
    // Its message goes out, then the turn is over.
    const asOf = l.now + 2_000;
    l.works(again('W1', 100, 40), 'c1').judged(first('R1', 10, 0.5), 'pass').merged();
    expect(l.it.spent!.since).toBe(asOf);
    const text = recordText(l.rec('1'), { branch: 'main', locale: 'en', tz: 'UTC', evidenceDir: '/e' });
    expect(text).toContain('Used: agents at least 2 · turns at least 2 · tokens at least 110 (input 110, cache read 0, cache write 0, output 0) · cost at least 0.5000 USD\n');
    expect(text).toContain('- main agent: -\n');
    expect(text).toContain('- worker: agents at least 1 · turns at least 1 · tokens at least 100 · cost -\n- checker: agents 1 ·');
    expect(text).toContain('- Work: agents at least 1 · turns at least 1 · tokens at least 100 · cost -\n- Check: agents 1 ·');
    // Of the iteration, since then, only what that conversation cost by then is not known.
    expect(l.it.spent!.roles.worker).toEqual({ turns: 1, agents: 1, tokens: tokens(100), costShort: true });
    expect(text).toContain('- Check: agents 1 · turns 1 · tokens 10 · cost 0.5000 USD');
    l.addsUp();
  });
});

describe('the numbers as text', () => {
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const picked: Tally = { turns: 1, agents: 1, tokens: { total: 5132, input: 120, cacheRead: 5000, cacheWrite: 0, output: 12 }, cost: { USD: 0.00172 } };

  it('have one line for a job, one for each role and one for each step, with `-` for what nobody reported', () => {
    const job = {
      picked,
      steps: [
        { what: 'work', spent: { turns: 2, agents: 3, tokensShort: true, costShort: true } },
        { what: 'check', spent: { turns: 1, agents: 1, tokens: { ...zero, total: 1000 }, cost: { USD: 1, EUR: 2 } } },
        { what: 'work', spent: { turns: 1, agents: 0, tokens: { ...zero, total: 7 }, costShort: true } },
        { what: 'check' },
      ],
    } as const;
    expect(jobUsageText({ ...job, steps: [...job.steps] }, 'en', false).split('\n')).toEqual([
      'Used: agents 5 · turns 5 · tokens at least 6,139 (input 120, cache read 5,000, cache write 0, output 12) · cost at least 1.0017 USD + 2.0000 EUR',
      'By agent:',
      '- main agent: agents 1 · turns 1 · tokens 5,132 · cost 0.0017 USD',
      '- worker: agents 3 · turns 3 · tokens at least 7 · cost -',
      '- checker: agents 1 · turns 1 · tokens 1,000 · cost 1.0000 USD + 2.0000 EUR',
      'By step:',
      '- Pick: agents 1 · turns 1 · tokens 5,132 · cost 0.0017 USD',
      '- Work: agents 3 · turns 2 · tokens - · cost -',
      '- Check: agents 1 · turns 1 · tokens 1,000 · cost 1.0000 USD + 2.0000 EUR',
      '- Rework: no new agent · turns 1 · tokens 7 · cost -',
      '- Check again: -',
    ]);
    expect(jobUsageText({ picked }, 'zh-CN', true)).toBe('用量：agent 1 个 · 1 轮 · token 5,132（输入 120，缓存读 5,000，缓存写 0，输出 12） · 费用 0.0017 USD');
    expect(jobUsageText({ steps: [{ what: 'work' }] }, 'en', false)).toBe('Used: -');
  });

  it('say of the whole since when it is counted, and what of it was for no job', () => {
    const worker: Tally = { turns: 4, agents: 2, tokens: { ...zero, total: 100 }, tokensShort: true, costShort: true };
    expect(totalUsageLines({ since: T0, roles: { main: picked, worker }, other: picked }, 'en', 'UTC')).toEqual([
      'Since 2026-01-05 02:00 (UTC): agents 3 · turns 5 · tokens at least 5,232 (input 120, cache read 5,000, cache write 0, output 12) · cost at least 0.0017 USD',
      'main agent: agents 1 · turns 1 · tokens 5,132 · cost 0.0017 USD',
      'worker: agents 2 · turns 4 · tokens at least 100 · cost -',
      'checker: -',
      'not for a job (drafting the direction, talking with the person): agents 1 · turns 1 · tokens 5,132 · cost 0.0017 USD',
    ]);
    expect(totalUsageLines(undefined, 'en', 'UTC')).toEqual(['-']);
  });
});
