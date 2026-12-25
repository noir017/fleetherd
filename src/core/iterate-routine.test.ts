import { describe, expect, it } from 'vitest';
import { stepsOf, waitFacts, waitNow, type Facts, type Steps } from './iterate-due.js';
import { waitOf } from './iterate-list.js';
import { jobsText, jobText } from './iterate-list-text.js';
import { pickContext, pickMessage } from './iterate-pick.js';
import { beyondRoom } from './iterate-picking.js';
import { reduce, type IterateEvent } from './iterate-reduce.js';
import { dueNow, routinesOf } from './iterate-routine.js';
import { ITERATE, newIteration, type IterateRecord, type IterateSettings, type Iteration, type TakenHandIn } from './iterate.js';
import { parseAt } from './schedule.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TZ = 'Asia/Shanghai';
const DONE = { kind: 'done' } as const;
const at = (wall: string): number => parseAt(wall, TZ, 0)!;
const place = (thread: string) => ({ channel: 'main', thread });
const job = (what: string, touches?: string[]) => ({ what, evidence: 'e', done: 'd', verify: 'v', ...(touches ? { touches } : {}) });
const next = (what: string, n?: number): TakenHandIn => ({ kind: 'next', ...job(what), ...(n !== undefined ? { n } : {}) });
const NONE: TakenHandIn = { kind: 'none', looked: 'everywhere' };
const NIGHTLY = { id: 'abcdef', cron: '0 9 * * *', what: 'Bring the dependencies up to date', verify: 'npm outdated' };

/** An iteration with a clock on the wall and without agents. It starts on a Monday at eight. */
class Loop {
  now = at('2026-01-05 08:00');
  records = new Map<string, IterateRecord>();
  it: Iteration;
  constructor(settings: Partial<IterateSettings> = {}) {
    this.it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/i', platform: 'web', direction: 'Better.', settings }, this.now);
    this.send({ type: 'opened', topics: { main: place('m') } }, { type: 'start' }, { type: 'renewed', role: 'main' });
  }
  send(...events: IterateEvent[]): this {
    for (const ev of events) {
      const out = reduce(this.it, ev, this.now);
      this.it = JSON.parse(JSON.stringify(out.it)) as Iteration;
      for (const r of out.records) this.records.set(r.key, r);
    }
    return this;
  }
  to(wall: string): this {
    this.now = at(wall);
    return this;
  }
  after(ms: number): this {
    this.now += ms;
    return this;
  }
  steps(facts: Facts = {}): Steps {
    return stepsOf(this.it, { tz: TZ, ...facts }, this.now);
  }
  /** What the gateway does each time it looks: whatever has come due goes on record. */
  looks(): this {
    const due = dueNow(this.it, TZ, this.now, 'en');
    return due ? this.send({ type: 'due', due }) : this;
  }
  /** One picking as it is due, from its message to its end. */
  picks(...hands: TakenHandIn[]): this {
    const { pick } = this.steps();
    if (pick.do === 'pick') this.send({ type: 'pick', ...(pick.may ? { may: pick.may } : {}) });
    if (!this.it.pick) throw new Error(`nothing to pick: ${JSON.stringify(pick)}`);
    const { n } = this.it.round;
    this.send({ type: 'opened', topics: { pick: place(`p${n}`) }, n }, { type: 'sent', gen: this.it.pick.gen });
    for (const hand of hands) this.send({ type: 'handIn', hand });
    return this.send({ type: 'ended', role: 'pick', end: DONE });
  }
  /** Taken up and over, with this said of it. */
  does(n: number, how: 'skip' | 'unneeded' | 'empty' = 'skip'): this {
    this.send({ type: 'begin', n });
    if (how === 'skip') return this.send({ type: 'skip' });
    const gen = (): number => this.it.lines[0]!.gen;
    this.send({ type: 'prepared', gen: gen(), base: 'b' }, { type: 'sent', gen: gen() });
    if (how === 'unneeded') return this.send({ type: 'handIn', hand: { kind: 'unneeded', why: 'all of it is new' } });
    for (let i = 0; i <= ITERATE.nudges.worker; i++) this.send({ type: 'ended', role: 'worker', end: DONE, head: 'b', reply: 'no' }, { type: 'sent', gen: this.it.lines[0]?.gen ?? 0 });
    return this;
  }
  message(): string {
    return pickMessage(pickContext(this.it, { locale: 'en', tz: TZ, facts: waitFacts(this.it, this.now, undefined, TZ), routines: routinesOf(this.it, TZ, this.now), records: [...this.records.values()] }));
  }
  routine() {
    return this.it.routines![0]!;
  }
  waits(n: number) {
    return waitOf(this.it.entries.find((e) => e.n === n)!, this.it.entries, waitFacts(this.it, this.now, undefined, TZ));
  }
}
const WAIT_LOOK = { do: 'wait', why: 'look' };

describe('a routine', () => {
  const l = (settings: Partial<IterateSettings> = { look: { when: 'never' } }): Loop => new Loop(settings).send({ type: 'routine', routine: NIGHTLY });

  it('is a job that is ready to be done as soon as it is time, once, with what the person wrote and why it is there', () => {
    const r = l().to('2026-01-05 08:59').looks();
    expect(r.it.entries).toEqual([]);
    expect(routinesOf(r.it, TZ, r.now)[0]!.next).toBe(at('2026-01-05 09:00'));
    r.to('2026-01-05 09:00').looks().looks();
    expect(r.it.entries).toMatchObject([{ n: 1, state: 'queued', source: 'routine', routine: 'abcdef', notBefore: at('2026-01-05 09:00'), what: NIGHTLY.what, verify: 'npm outdated', done: 'What is asked above is done, and what worked before still does.' }]);
    expect(r.it.entries[0]!.evidence).toContain('A routine the person set up (`0 9 * * *`, Asia/Shanghai), due at 2026-01-05 09:00.');
    expect(r.routine().last).toEqual({ planned: at('2026-01-05 09:00'), n: 1 });
    expect(r.steps().line).toEqual({ do: 'begin', n: 1 });
    expect(routinesOf(r.it, TZ, r.now)[0]!.next).toBe(at('2026-01-06 09:00'));
  });

  it('is no job twice where one time is told of twice, also when its first is over by then', () => {
    const r = l().to('2026-01-05 09:00');
    const due = dueNow(r.it, TZ, r.now, 'en')!;
    r.send({ type: 'due', due }).does(1).send({ type: 'due', due });
    expect([r.it.entries, r.it.items, r.routine().last]).toEqual([[], 1, { planned: r.now, n: 1 }]);
    // Nor once it is switched off or gone.
    const off = l().to('2026-01-05 09:00').send({ type: 'routine', routine: { ...NIGHTLY, off: true } }, { type: 'due', due });
    expect(off.it.entries).toEqual([]);
    expect(off.send({ type: 'routineDrop', id: 'abcdef' }, { type: 'due', due }).it.entries).toEqual([]);
  });

  it('is skipped while its last one is not over, also when that waits for the person', () => {
    const r = l().to('2026-01-05 09:00').looks();
    for (const [day, state] of [['06', undefined], ['07', { state: 'doing' }], ['08', { state: 'waiting', shelf: 'waiting' }]] as const) {
      Object.assign(r.it.entries[0]!, state);
      r.to(`2026-01-${day} 09:00`).looks();
      expect(r.it.entries).toHaveLength(1);
      expect(r.routine().last).toEqual({ planned: r.now, n: 1, skipped: 'busy' });
    }
    r.it.entries = [];
    expect(r.to('2026-01-09 09:00').looks().it.entries).toMatchObject([{ n: 2 }]);
  });

  it.each([
    [10 * MIN, { n: 1 }],
    [59 * MIN, { n: 1 }],
    [61 * MIN, { skipped: 'missed' }],
  ])('is made up for once within the hour after a gateway was down for %d ms', (ms, last) => {
    const r = l().to('2026-01-05 09:00').after(ms).looks();
    expect(r.it.entries).toHaveLength('n' in last ? 1 : 0);
    expect(r.routine().last).toEqual({ planned: at('2026-01-05 09:00'), ...last });
  });

  it('is made up for once after three days, where the last time is not an hour ago', () => {
    const r = l().to('2026-01-08 09:30').looks();
    expect(r.it.entries).toHaveLength(1);
    expect(r.routine().last).toEqual({ planned: at('2026-01-08 09:00'), n: 1 });
    expect(l().to('2026-01-08 08:30').looks().routine().last).toEqual({ planned: at('2026-01-07 09:00'), skipped: 'missed' });
  });

  it('that finds nothing to change is as it should be: however often, it neither slows the loop down nor pauses it', () => {
    const r = l();
    for (let i = 1; i <= 10; i++) r.to('2026-01-05 09:00').after((i - 1) * DAY).looks().does(i, 'unneeded');
    expect([r.it.status, r.it.fruitless, r.it.slow]).toEqual(['running', undefined, undefined]);
    expect([...r.records.values()].map((x) => x.outcome)).toEqual(Array(10).fill('unneeded'));
    // An agent's own that comes to nothing counts, as ever.
    const own = new Loop().picks(next('a')).does(1, 'unneeded');
    expect(own.it.fruitless).toBe(1);
  });

  it('goes by outside the hours, within a limit that is used up and while none are looked for', () => {
    const r = l({ look: { when: 'always', perDay: 1 }, hours: { from: '20:00', to: '21:00' } }).to('2026-01-05 09:00').looks();
    expect(r.steps().line).toEqual({ do: 'begin', n: 1 });
    expect(r.it.found).toBeUndefined();
    // Even when the person has taken its time away.
    r.send({ type: 'when', n: 1, at: null });
    expect(r.steps().line).toEqual({ do: 'begin', n: 1 });
  });

  it('lets go by what falls in a pause, a draft or the time it was off, and says of the pause that it did', () => {
    const paused = l().send({ type: 'pause' }).to('2026-01-05 09:00').looks();
    expect(paused.it.entries).toEqual([]);
    expect(paused.routine().last).toEqual({ planned: paused.now, skipped: 'paused' });
    expect(paused.after(MIN).send({ type: 'resume' }).looks().it.entries).toEqual([]);
    // Nobody looked between the time and the going on.
    expect(l().send({ type: 'pause' }).to('2026-01-05 09:00').after(1).send({ type: 'resume' }).after(MIN).looks().it.entries).toEqual([]);
    expect(paused.to('2026-01-06 09:00').looks().it.entries).toHaveLength(1);

    const draft = l();
    draft.it.status = 'draft';
    expect(dueNow(draft.it, TZ, at('2026-01-05 09:05'), 'en')).toBeUndefined();
    expect(draft.to('2026-01-05 09:05').send({ type: 'start' }).looks().it.entries).toEqual([]);
    const off = l().send({ type: 'routine', routine: { ...NIGHTLY, off: true } }).to('2026-01-05 09:05').looks();
    expect([off.it.entries, off.routine().last]).toEqual([[], undefined]);
    expect(off.send({ type: 'routine', routine: NIGHTLY }).looks().it.entries).toEqual([]);
    const over = l().send({ type: 'end' }).to('2026-01-05 09:00').looks();
    expect(over.it.entries).toEqual([]);
    expect(over.after(MIN).send({ type: 'resume' }).looks().it.entries).toEqual([]);
  });

  it('begins anew with another time, and goes on with other words', () => {
    const r = l().to('2026-01-05 09:30').send({ type: 'routine', routine: { ...NIGHTLY, what: 'Bring them all up' } }).looks();
    expect(r.it.entries).toMatchObject([{ title: 'Bring them all up' }]);
    const moved = l().to('2026-01-05 09:30').send({ type: 'routine', routine: { ...NIGHTLY, cron: '15 9 * * *' } }).looks();
    expect([moved.it.entries, moved.routine().since]).toEqual([[], moved.now]);
    expect(moved.send({ type: 'routineDrop', id: 'abcdef' }).it.routines).toBeUndefined();
  });

  it('is one of twenty at most', () => {
    const r = new Loop();
    for (let i = 0; i < 25; i++) r.send({ type: 'routine', routine: { ...NIGHTLY, id: `r${i}` } });
    expect(r.it.routines).toHaveLength(ITERATE.routines);
    expect(r.send({ type: 'routine', routine: { ...NIGHTLY, id: 'r3', what: 'changed' } }).it.routines![3]!.what).toBe('changed');
  });

  it('is listed for the agents, with what comes next and what came of it last', () => {
    const r = l().to('2026-01-05 09:00').looks().to('2026-01-06 09:00').looks();
    r.send({ type: 'routine', routine: { ...NIGHTLY, id: 'other1', what: 'Weed the docs', off: true } });
    const o = { facts: waitFacts(r.it, r.now, undefined, TZ), branch: 'main', locale: 'en' as const, tz: TZ, routines: routinesOf(r.it, TZ, r.now) };
    const lines = '- Bring the dependencies up to date (`0 9 * * *`; next 2026-01-07 09:00; last 2026-01-06 09:00: skipped, #1 from the time before was not over)\n- Weed the docs (`0 9 * * *`; switched off)';
    expect(jobsText(r.it.entries, o)).toContain(lines);
    expect(jobsText([], o)).toContain(lines);
    expect(jobText(r.it.entries[0]!, r.it.entries, o)).toContain('From: a routine');
    r.send({ type: 'add', text: 'a sentence' });
    expect(r.picks(next('a', 2)).message()).toContain(lines);
  });
});

describe('a job that has its time', () => {
  it('is written out at once and begun then, before anything else and whatever the hours', () => {
    const l = new Loop({ look: { when: 'never' }, hours: { from: '20:00', to: '21:00' } });
    l.send({ type: 'add', text: 'the footer' });
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'hours', until: at('2026-01-05 20:00') });
    l.send({ type: 'add', text: 'the header', at: at('2026-01-05 10:00') });
    expect(l.steps().pick).toEqual({ do: 'pick', may: { room: 0 } });
    l.picks(next('The header', 2), next('The footer', 1));
    expect(l.waits(2)).toEqual({ why: 'time', until: at('2026-01-05 10:00') });
    expect(l.waits(1)).toEqual({ why: 'hours', until: at('2026-01-05 20:00') });
    expect(l.steps().line).toEqual({ do: 'wait', why: 'hours', until: at('2026-01-05 20:00') });
    expect(l.to('2026-01-05 10:00').steps().line).toEqual({ do: 'begin', n: 2 });
    // It has not been missed, however late it gets.
    expect(l.to('2026-01-09 03:00').steps().line).toEqual({ do: 'begin', n: 2 });
    expect(l.does(2).steps().line).toMatchObject({ why: 'hours' });
    expect(l.to('2026-01-09 20:00').steps().line).toEqual({ do: 'begin', n: 1 });
  });

  it('can be given another, or none, as long as nobody has begun it', () => {
    const l = new Loop().picks(next('a'), next('b'), NONE).send({ type: 'when', n: 2, at: at('2026-01-05 10:00') });
    expect(l.steps().line).toEqual({ do: 'begin', n: 1 });
    l.does(1);
    // Alone it is what is waited for, until something else can be looked for, whichever is first.
    expect(l.steps().line).toEqual({ do: 'wait', why: 'turn', until: at('2026-01-05 10:00') });
    expect(waitNow(l.steps())).toMatchObject({ why: 'none' });
    l.it.rest!.until = at('2026-01-05 11:00');
    expect(waitNow(l.steps())).toEqual({ do: 'wait', why: 'turn', until: at('2026-01-05 10:00') });
    l.send({ type: 'when', n: 2, at: null });
    expect(l.it.entries[0]).not.toHaveProperty('notBefore');
    expect(l.steps().line).toEqual({ do: 'begin', n: 2 });
    l.send({ type: 'begin', n: 2 }, { type: 'when', n: 2, at: 5 }, { type: 'when', n: 9, at: 5 });
    expect(l.it.entries[0]).not.toHaveProperty('notBefore');
  });
});

describe('outside the hours it works in', () => {
  const HOURS = { hours: { from: '09:00', to: '18:00' } };

  it('no jobs are picked and none is begun, what is under way is finished, and what the person took goes in', () => {
    const l = new Loop(HOURS);
    const closed = { do: 'wait', why: 'hours', until: at('2026-01-05 09:00') };
    expect(l.it.pick).toBeUndefined();
    expect(l.steps()).toMatchObject({ line: { do: 'wait', why: 'turn' }, pick: closed });
    expect(waitNow(l.steps())).toEqual(closed);
    expect(l.to('2026-01-05 09:00').steps().pick).toEqual({ do: 'pick' });
    l.picks(next('a'), next('b'), next('c')).to('2026-01-05 17:59').send({ type: 'begin', n: 1 }).to('2026-01-05 18:00');
    const gen = (): number => l.it.lines[0]!.gen;
    expect(l.steps().line).toEqual({ do: 'prepare', gen: gen(), n: 1 });
    l.send({ type: 'prepared', gen: gen(), base: 'b' });
    expect(l.steps().line).toMatchObject({ do: 'send', role: 'worker' });
    l.send({ type: 'skip' });
    expect(l.steps().line).toEqual({ do: 'wait', why: 'hours', until: at('2026-01-06 09:00') });
    expect(l.waits(2)).toEqual({ why: 'hours', until: at('2026-01-06 09:00') });
    // It has to be done over before it can go in.
    Object.assign(l.it.entries[0]!, { state: 'waiting', shelf: 'rework', rework: 'conflict' });
    expect(l.steps().line).toEqual({ do: 'begin', n: 2 });
  });

  it('a picking that is under way goes on, and one the person asks for begins', () => {
    const l = new Loop(HOURS).to('2026-01-05 17:59').send({ type: 'pick' }).to('2026-01-05 18:01');
    expect(l.steps().pick).toMatchObject({ do: 'send', role: 'pick' });
    const asked = new Loop(HOURS).send({ type: 'go' });
    expect(asked.steps().pick).toMatchObject({ do: 'send', role: 'pick' });
    expect(asked.picks(next('a')).steps().line).toMatchObject({ why: 'hours' });
  });

  it('a sentence that has its time is written out, and nothing looked for beside it, though nothing else limits that', () => {
    const l = new Loop(HOURS).send({ type: 'add', text: 'the header', at: at('2026-01-05 08:30') });
    expect(l.steps().pick).toEqual({ do: 'pick', may: { room: 0 } });
    expect(new Loop(HOURS).to('2026-01-05 09:00').send({ type: 'add', text: 'the header', at: at('2026-01-05 09:30') }).steps().pick).toEqual({ do: 'pick' });
  });

  it('is said before the rest after jobs that came to nothing, and not while it is paused', () => {
    const l = new Loop(HOURS).to('2026-01-05 17:59').picks(next('a')).to('2026-01-05 19:00');
    l.it.slow = { until: l.now + HOUR, at: l.now };
    expect(l.steps().line).toMatchObject({ why: 'hours' });
    expect(l.send({ type: 'pause' }).waits(1)).toEqual({ why: 'paused' });
  });
});

describe('jobs that are looked for', () => {
  it('never are not, while what the person adds is written out and done all the same', () => {
    const l = new Loop({ look: { when: 'never' } });
    expect(l.steps()).toMatchObject({ line: { do: 'wait', why: 'turn' }, pick: WAIT_LOOK });
    expect(waitNow(l.steps())).toEqual(WAIT_LOOK);
    l.send({ type: 'add', text: 'the footer' });
    expect(l.steps().pick).toEqual({ do: 'pick', may: { room: 0 } });
    l.send({ type: 'pick', may: { room: 0 } });
    expect(l.message()).toContain('Look for no new jobs this time');
    expect(l.message()).not.toContain('look for more until');
    expect(beyondRoom(l.it, next('one of its own') as never)).toBe(true);
    expect(beyondRoom(l.it, { kind: 'add', text: 'or as a sentence' })).toBe(true);
    expect(beyondRoom(l.it, next('The footer', 1) as never)).toBe(false);
    l.picks(next('The footer', 1));
    expect([l.it.rest, l.it.found]).toEqual([undefined, undefined]);
    expect(l.steps()).toMatchObject({ line: { do: 'begin', n: 1 }, pick: WAIT_LOOK });
  });

  const MAY_NOT = [{ look: { when: 'never' } }, { look: { when: 'always', perDay: 1 } }, { look: { when: 'cron', cron: '0 9 * * 1', max: 3 } }] as const;

  it.each(MAY_NOT)('or not: a sentence that was left as it was is taken up again, at the same intervals as ever, with %j', (settings) => {
    const l = new Loop(settings).to('2026-01-05 09:00');
    // What may be looked for is used up first, and that job over.
    if (settings.look.when !== 'never') l.picks(next('a'), NONE).after(MIN).does(1);
    l.after(MIN).send({ type: 'add', text: 'x' });
    for (const ms of [...ITERATE.noneMs, ITERATE.noneMs.at(-1)!]) {
      expect(l.steps().pick).toEqual({ do: 'pick', may: { room: 0 } });
      l.picks(NONE);
      expect(l.steps().pick).toEqual({ do: 'wait', why: 'rough', until: l.now + ms });
      expect(waitNow(l.steps())).toEqual({ do: 'wait', why: 'rough', until: l.now + ms });
      expect(l.after(ms - 1).steps().pick.do).toBe('wait');
      l.after(1);
    }
    // Written out, there is nothing more to it.
    l.picks(next('X', l.it.entries[0]!.n));
    expect([l.it.rest, l.steps().pick]).toMatchObject([undefined, WAIT_LOOK]);
  });

  it.each(MAY_NOT)('or not: a sentence nobody could write out is not given up, with %j', (settings) => {
    const l = new Loop(settings).to('2026-01-05 09:00');
    if (settings.look.when !== 'never') l.picks(next('a'), NONE).after(MIN).does(1);
    l.after(MIN).send({ type: 'add', text: 'x' }, { type: 'pick', may: { room: 0 } });
    for (let i = 0; i <= ITERATE.retryMs.length; i++) l.send({ type: 'trouble', gen: l.it.pick!.gen, note: 'no' });
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'trouble', until: l.now + ITERATE.troubleRestMs });
    expect(l.after(ITERATE.troubleRestMs).steps().pick).toEqual({ do: 'pick', may: { room: 0 } });
  });

  it('or not: what is asked about a sentence is waited for, and what the person says of it taken up as ever', () => {
    const l = new Loop({ look: { when: 'never' } }).send({ type: 'add', text: 'x' }).picks({ kind: 'ask', question: 'Which one?' } as TakenHandIn);
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'rough', until: l.now + ITERATE.noneMs[0] });
    expect(l.after(MIN).send({ type: 'said', role: 'main', text: 'The left one' }).steps().pick).toEqual({ do: 'pick', may: { room: 0 } });
  });

  it('or not: a sentence with its time is taken up again outside the hours too, and one without when they begin', () => {
    const l = new Loop({ hours: { from: '09:00', to: '18:00' } }).to('2026-01-05 20:00').send({ type: 'add', text: 'x', at: at('2026-01-05 23:00') }).picks(NONE);
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'rough', until: l.now + ITERATE.noneMs[0] });
    expect(l.after(ITERATE.noneMs[0]).steps().pick).toEqual({ do: 'pick', may: { room: 0 } });
    delete l.it.entries[0]!.notBefore;
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'hours', until: at('2026-01-06 09:00') });
  });

  it('are once when the person asks for it, whatever is set, as many as are missing', () => {
    const l = new Loop({ look: { when: 'never' } }).send({ type: 'go' });
    expect(l.it.pick!.room).toBe(3);
    expect(l.message()).toContain('Of jobs you find yourself, 3 at most this time');
    l.picks(next('a'), NONE);
    expect(l.steps().pick).toEqual(WAIT_LOOK);
    expect(l.it.found).toHaveLength(1);
    const day = new Loop({ look: { when: 'always', perDay: 1 } }).picks(next('a')).does(1);
    expect(day.steps().pick).toEqual({ ...WAIT_LOOK, until: at('2026-01-06 00:00') });
    expect(day.send({ type: 'go' }).it.pick!.room).toBe(3);
  });

  it('are so many a day at most, and again after midnight; what is written out for the person is not counted', () => {
    const l = new Loop({ look: { when: 'always', perDay: 4 } });
    expect(l.steps().pick).toEqual({ do: 'pick', may: { room: 4 } });
    l.send({ type: 'add', text: 'theirs' }).picks(next('Theirs', 1), next('a'), next('b'));
    expect(l.it.found).toHaveLength(2);
    l.does(1).does(2);
    expect(l.steps().pick).toEqual({ do: 'pick', may: { room: 2 } });
    // One more than is allowed is not taken; a small thing of a check is one it chose.
    l.send({ type: 'pick', may: { room: 2 } }, { type: 'handIn', hand: next('c') });
    l.it.entries.push({ n: 99, title: 'small', state: 'candidate', source: 'check', at: 0, checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 });
    expect(beyondRoom(l.it, next('small', 99) as never)).toBe(false);
    l.send({ type: 'handIn', hand: next('small', 99) });
    expect(l.it.pick!.room).toBe(0);
    expect(beyondRoom(l.it, next('d') as never)).toBe(true);
    l.send({ type: 'opened', topics: { pick: place('x') }, n: l.it.round.n }, { type: 'sent', gen: l.it.pick!.gen }, { type: 'ended', role: 'pick', end: DONE });
    for (const { n } of l.it.entries) l.does(n);
    expect(l.steps().pick).toEqual({ ...WAIT_LOOK, until: at('2026-01-06 00:00') });
    expect(l.to('2026-01-05 23:59').steps().pick).toEqual({ ...WAIT_LOOK, until: at('2026-01-06 00:00') });
    expect(l.to('2026-01-06 00:00').steps().pick).toEqual({ do: 'pick', may: { room: 4 } });
  });

  const DAILY = { look: { when: 'cron', cron: '0 9 * * *', max: 5 } } as const;

  it('are at the times that are set, up to as many as are set, and when none is found only at the next', () => {
    const l = new Loop(DAILY);
    expect(l.steps().pick).toEqual({ ...WAIT_LOOK, until: at('2026-01-05 09:00') });
    l.to('2026-01-05 09:00');
    const may = { room: 5, look: at('2026-01-05 09:00') };
    expect(l.steps().pick).toEqual({ do: 'pick', may });
    l.send({ type: 'pick', may });
    expect(l.message()).toContain('look for more until there are 5');
    // It takes its time: nothing is due meanwhile, and the time is not missed.
    expect(l.after(2 * HOUR).looks().it.looks?.last).toBeUndefined();
    l.picks(NONE);
    expect([l.it.rest, l.it.nones, l.it.looks?.last]).toEqual([undefined, 0, { planned: at('2026-01-05 09:00') }]);
    expect(l.steps().pick).toEqual({ ...WAIT_LOOK, until: at('2026-01-06 09:00') });
    l.to('2026-01-06 09:20').picks(...['a', 'b', 'c', 'd', 'e'].map((w) => next(w)));
    // One is left, and nobody looks for more before it is time.
    for (const n of [1, 2, 3, 4]) l.does(n);
    expect(l.steps().pick).toEqual({ ...WAIT_LOOK, until: at('2026-01-07 09:00') });
    expect(l.to('2026-01-07 09:00').steps().pick).toMatchObject({ may: { room: 4 } });
  });

  it.each([
    [10 * MIN, true],
    [59 * MIN, true],
    [61 * MIN, false],
    [3 * DAY + 10 * MIN, true],
    [3 * DAY - 10 * MIN, false],
  ])('are looked for once after %d ms in which the gateway was down, or it says they were not', (ms, does) => {
    const l = new Loop(DAILY).to('2026-01-05 09:00').after(ms).looks();
    expect(l.steps().pick.do).toBe(does ? 'pick' : 'wait');
    if (does) expect(l.picks(NONE).looks().steps().pick.do).toBe('wait');
    else expect(l.it.looks!.last).toMatchObject({ skipped: 'missed' });
  });

  it('are not where enough are queued, in a pause, or from before the time was set, and it says so of the first two', () => {
    const l = new Loop({ look: { when: 'cron', cron: '0 9 * * *', max: 1 } }).send({ type: 'add', text: 'x' }).picks(next('X', 1)).to('2026-01-05 09:00').looks();
    expect(l.it.looks!.last).toEqual({ planned: l.now, skipped: 'full' });
    expect(l.does(1).steps().pick).toMatchObject(WAIT_LOOK);
    const paused = new Loop(DAILY).send({ type: 'pause' }).to('2026-01-05 09:05').looks();
    expect(paused.it.looks!.last).toEqual({ planned: at('2026-01-05 09:00'), skipped: 'paused' });
    expect(paused.send({ type: 'resume' }).steps().pick).toMatchObject(WAIT_LOOK);
    const set = new Loop().to('2026-01-05 09:05').send({ type: 'settings', settings: DAILY });
    set.it.pick = undefined;
    expect(set.steps().pick).toEqual({ ...WAIT_LOOK, until: at('2026-01-06 09:00') });
    expect(set.send({ type: 'settings', settings: { look: { when: 'always' } } }).it.looks).toBeUndefined();
  });

  it('are tried again within the hour when nobody could pick, and while the machine is away for less than that', () => {
    const l = new Loop(DAILY).to('2026-01-05 09:00');
    expect(l.steps({ offline: true }).pick).toEqual({ do: 'wait', why: 'machine' });
    l.after(30 * MIN).send({ type: 'pick', may: { room: 5, look: at('2026-01-05 09:00') } });
    for (let i = 0; i <= ITERATE.retryMs.length; i++) l.send({ type: 'trouble', gen: l.it.pick!.gen, note: 'no' });
    expect(l.it.pick).toBeUndefined();
    expect(l.steps().pick).toMatchObject({ do: 'wait', why: 'trouble' });
    expect(l.after(ITERATE.troubleRestMs).steps().pick).toMatchObject({ do: 'pick' });
    expect(l.after(HOUR).looks().it.looks!.last).toMatchObject({ skipped: 'missed' });
  });

  it('are not where the hours do not let them, and it says that it is for those', () => {
    const l = new Loop({ look: { when: 'cron', cron: '0 18 * * *' }, hours: { from: '09:00', to: '18:00', days: [1, 2, 3, 4, 5] } });
    for (const day of ['05', '06', '10']) {
      l.to(`2026-01-${day} 18:00`).looks();
      expect(l.it.looks!.last, day).toEqual({ planned: l.now, skipped: 'hours' });
      expect(l.steps().pick.do).toBe('wait');
    }
    // Also where the gateway was away then, but what was in a pause is said to have been.
    expect(l.to('2026-01-11 23:00').looks().it.looks!.last).toEqual({ planned: at('2026-01-11 18:00'), skipped: 'hours' });
    expect(l.send({ type: 'pause' }).to('2026-01-12 18:00').looks().it.looks!.last).toEqual({ planned: l.now, skipped: 'paused' });
    // Those that begin within the hour are waited for.
    const early = new Loop({ look: { when: 'cron', cron: '30 8 * * *' }, hours: { from: '09:00', to: '18:00' } }).to('2026-01-05 08:30').looks();
    expect([early.it.looks?.last, early.steps().pick]).toEqual([undefined, { do: 'wait', why: 'hours', until: at('2026-01-05 09:00') }]);
    expect(early.to('2026-01-05 09:00').looks().steps().pick).toEqual({ do: 'pick', may: { room: 3, look: at('2026-01-05 08:30') } });
  });

  describe('by a picking under way are as many as is set meanwhile', () => {
    const under = (settings: Partial<IterateSettings>, ...found: string[]): Loop => {
      const l = new Loop(settings).to('2026-01-05 09:00');
      const { pick } = l.steps();
      l.send({ type: 'pick', ...(pick.do === 'pick' && pick.may ? { may: pick.may } : {}) });
      return l.send(...found.map((w) => ({ type: 'handIn' as const, hand: next(w) })));
    };
    const set = (l: Loop, look: IterateSettings['look']) => l.send({ type: 'settings', settings: { look }, tz: TZ }).it.pick!.room;
    const NOW = { when: 'always' } as const;

    it.each<[string, Loop, IterateSettings['look'], number | undefined]>([
      ['none', under({}), { when: 'never' }, 0],
      ['so many a day', under({}), { when: 'always', perDay: 1 }, 1],
      ['so many a day, of which it found some', under({}, 'a'), { when: 'always', perDay: 3 }, 2],
      ['fewer a day than it found', under({}, 'a', 'b'), { when: 'always', perDay: 1 }, 0],
      ['more a day', under({ look: { ...NOW, perDay: 1 } }, 'a'), { when: 'always', perDay: 3 }, 2],
      ['any number again', under({ look: { ...NOW, perDay: 1 } }, 'a'), NOW, undefined],
      ['those of a time that has not come', under({}), { when: 'cron', cron: '0 12 * * *' }, 0],
      ['more at its time', under({ look: { when: 'cron', cron: '0 9 * * *', max: 1 } }, 'a'), { when: 'cron', cron: '0 9 * * *', max: 4 }, 3],
    ])('%s', (_what, l, look, room) => {
      expect(set(l, look)).toBe(room);
      expect(beyondRoom(l.it, next('one more') as never)).toBe(room === 0);
    });

    it('and not others with a change of something else', () => {
      const asked = new Loop({ look: { when: 'never' } }).send({ type: 'go' });
      expect(asked.send({ type: 'settings', settings: { quotaFloor: 5, look: { when: 'never' } }, tz: TZ }).it.pick!.room).toBe(3);
    });

    it('with the day the person has, not that of the machine', () => {
      const l = under({}, 'a').to('2026-01-06 07:00');
      expect(l.now).toBeLessThan(Date.UTC(2026, 0, 6));
      expect(set(l, { when: 'always', perDay: 1 })).toBe(1);
    });
  });

  it('puts the main agent in the project where none is picked at the start, for the person to talk with', () => {
    for (const settings of [{ look: { when: 'never' } }, DAILY, { hours: { from: '09:00', to: '18:00' } }] as const) {
      const l = new Loop(settings);
      delete l.it.mainSince;
      expect(l.steps().main).toEqual({ do: 'seat' });
      expect(l.steps({ busy: { main: true } }).main).toEqual({ do: 'wait', why: 'busy', role: 'main' });
      expect(l.send({ type: 'renewed', role: 'main' }).steps().main).toEqual({ do: 'wait', why: 'turn' });
    }
    const plain = new Loop();
    delete plain.it.mainSince;
    expect(plain.steps().main).toEqual({ do: 'wait', why: 'turn' });
  });
});
