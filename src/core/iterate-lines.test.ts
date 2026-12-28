import { describe, expect, it } from 'vitest';
import { addEntry } from './iterate-entries.js';
import { quotaNear, stepsIn, stepsOf, waitFacts, type Facts, type Step } from './iterate-due.js';
import { waitOf, type EntrySource } from './iterate-list.js';
import { reduce, type IterateEvent, type MergeResult } from './iterate-reduce.js';
import { addUp, type Tally } from './iterate-usage.js';
import { ITERATE, jobOf, lineNo, lineOf, linesOf, newIteration, type IterateEntry, type IterateRecord, type IterateSettingsChange, type Iteration } from './iterate.js';

const T0 = Date.UTC(2026, 0, 5, 8, 0, 0);
const MIN = 60_000;
const DONE = { kind: 'done' } as const;
const at = (thread: string) => ({ channel: 'main', thread });
const proof = [{ file: '1/1/a.txt', name: 'a.txt', size: 1 }];

/** An iteration that does several jobs at a time, with a clock and without agents. */
class Lines {
  now = T0;
  records = new Map<string, IterateRecord>();
  said: string[] = [];
  it: Iteration;
  constructor(settings: IterateSettingsChange = { lines: 3 }) {
    this.it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/i', platform: 'web', direction: 'Better.', settings }, T0);
    this.send({ type: 'opened', topics: { main: at('m') } }, { type: 'start' });
    // Nobody picks here: what is on the list was put there.
    this.it.pick = undefined;
  }
  send(...events: IterateEvent[]): this {
    for (const ev of events) {
      const out = reduce(this.it, ev, this.now);
      this.it = JSON.parse(JSON.stringify(out.it)) as Iteration;
      for (const r of out.records) this.records.set(r.key, r);
      this.said.push(...out.say.map((s) => (s.kind === 'paused' ? s.why : s.kind)));
    }
    return this;
  }
  add(touches?: string[], source: EntrySource = 'main', what = 'something'): number {
    const d = { it: structuredClone(this.it), records: [], dropped: [], now: this.now };
    const entry = addEntry(d, { source, job: { what, evidence: 'e', done: 'd', verify: 'v', ...(touches ? { touches } : {}) } });
    this.it = d.it;
    return entry.n;
  }
  steps(facts: Facts = {}): Step[] {
    return stepsIn(stepsOf(this.it, facts, this.now)).filter((s) => s.do !== 'wait' && s.do !== 'pick' && s.do !== 'seat');
  }
  /** Takes up whatever can be. */
  begins(facts: Facts = {}): number[] {
    for (;;) {
      const step = this.steps(facts).find((s) => s.do === 'begin');
      if (step?.do !== 'begin') return this.under;
      this.send({ type: 'begin', n: step.n });
    }
  }
  get under(): number[] {
    return this.it.lines.map((l) => l.n);
  }
  entry(n: number): IterateEntry {
    return this.it.entries.find((e) => e.n === n)!;
  }
  gen(n: number): number {
    return lineOf(this.it, n)!.gen;
  }
  /** Its copy is ready, its worker has its message. */
  asked(n: number): this {
    this.send({ type: 'prepared', gen: this.gen(n), base: 'main1' }, { type: 'opened', topics: { worker: at(`w${n}`) }, n });
    return this.send({ type: 'sent', gen: this.gen(n) });
  }
  commits(n: number, files: string[] = [`src/${n}.ts`], head = `c${n}`): this {
    this.send({ type: 'ended', role: 'worker', n, end: DONE, head, files });
    return this.send({ type: 'opened', topics: { reviewer: at(`r${n}`) }, n }, { type: 'sent', gen: this.gen(n) });
  }
  passes(n: number): this {
    return this.send({ type: 'handIn', n, hand: { kind: 'verdict', verdict: 'pass', reason: 'good' }, evidence: proof }, { type: 'ended', role: 'reviewer', n, end: DONE, head: this.entry(n).commit });
  }
  merges(n: number, result: MergeResult): this {
    return this.send({ type: 'merging', n, gen: this.gen(n) }, { type: 'merged', n, gen: this.gen(n), result });
  }
  waits(n: number): this {
    return this.asked(n).commits(n).passes(n).merges(n, { kind: 'ready' });
  }
  why(n: number, near = false): unknown {
    return waitOf(this.entry(n), this.it.entries, waitFacts(this.it, this.now, undefined, 'UTC', near));
  }
}

describe('what is begun when several can be done at a time', () => {
  it('is as many as the person has it, each on a line of its own, and the next once one is free', () => {
    const l = new Lines();
    for (let i = 0; i < 5; i++) l.add([`src/${i}.ts`]);
    expect(l.begins()).toEqual([1, 2, 3]);
    expect(l.under.map((n) => lineNo(l.entry(n)))).toEqual([1, 2, 3]);
    expect(l.why(4)).toEqual({ why: 'line' });
    l.waits(2);
    expect(l.begins()).toEqual([1, 3, 4]);
    // Where that one was.
    expect(lineNo(l.entry(4))).toBe(2);
    expect(new Set(l.under.map(l.gen.bind(l))).size).toBe(3);
  });

  it('is one with nothing set, and what is on the line keeps the plain copies', () => {
    const l = new Lines({});
    [1, 2].forEach((i) => l.add([`src/${i}.ts`]));
    expect(l.begins()).toEqual([1]);
    expect(l.it.settings).not.toHaveProperty('lines');
    expect(l.entry(1)).not.toHaveProperty('line');
    expect(new Lines({ lines: 1 }).it.settings).not.toHaveProperty('lines');
  });

  it('never two that change the same place, nor one beside what waits for the person', () => {
    const l = new Lines();
    [['src/a.ts'], ['src/'], ['src/b.ts'], ['web/x.ts']].forEach((t) => l.add(t));
    expect(l.begins()).toEqual([1, 4]);
    expect(l.why(2)).toEqual({ why: 'entry', n: 1, paths: ['src/a.ts'], basis: 'planned' });
    // It changes a part of what the second does, which only waits for the first.
    expect(l.why(3)).toEqual({ why: 'line' });
    l.asked(1).commits(1, ['src/a.ts']).passes(1).merges(1, { kind: 'ready' });
    expect(l.why(2)).toEqual({ why: 'entry', n: 1, paths: ['src/a.ts'], basis: 'actual' });
    // That can take days: nothing is kept free for the second any more.
    expect(l.begins()).toEqual([4, 3]);
  });

  it('by itself where nobody said what it changes, and then nothing goes first that is behind it', () => {
    const l = new Lines();
    [['a.ts'], undefined, ['b.ts'], ['c.ts']].forEach((t) => l.add(t));
    expect(l.begins()).toEqual([1]);
    expect(l.why(2)).toEqual({ why: 'alone' });
    expect(l.why(3)).toEqual({ why: 'line' });
    l.waits(1);
    expect(l.begins()).toEqual([2]);
    expect(l.why(3)).toEqual({ why: 'alone', n: 2 });
    // Once its worker is done it is known.
    l.asked(2).commits(2, ['d.ts']);
    expect(l.begins()).toEqual([2, 3, 4]);
  });

  it('one at a time while the quota is nearly down to its floor, and those under way go on', () => {
    const l = new Lines();
    [1, 2, 3].forEach((i) => l.add([`${i}.ts`]));
    expect(l.begins({ quotaNear: true })).toEqual([1]);
    expect(l.why(2, true)).toEqual({ why: 'quota' });
    expect(l.begins()).toEqual([1, 2, 3]);
    expect(l.steps({ quotaNear: true }).map((s) => s.do)).toEqual(['prepare', 'prepare', 'prepare']);
    const pool = (remaining: number) => [{ id: 'p', label: 'p', remaining }] as never;
    expect([0.31, 0.4, 0.41].map((r) => quotaNear(pool(r), 30))).toEqual([true, true, false]);
    expect(quotaNear(pool(0.01), 0)).toBe(false);
  });

  it('nothing more once the shelf is full, until all are done and it pauses', () => {
    const l = new Lines();
    for (let i = 0; i < ITERATE.shelfMax + 5; i++) l.add([`${i}.ts`]);
    while (l.it.status === 'running') {
      l.begins();
      l.waits(l.under[0]!);
    }
    expect(l.it.pause?.why).toBe('shelf');
    expect(l.under).toEqual([]);
    expect(l.it.entries.filter((e) => e.state === 'waiting')).toHaveLength(ITERATE.shelfMax + 2);
  });
});

describe('others are picked', () => {
  const picks = (l: Lines, facts: Facts = {}): boolean => stepsOf(l.it, facts, l.now).pick.do === 'pick';

  it('with as many left as there are lines, or fewer, and then up to two more than that', () => {
    for (const lines of [1, 2, 3] as const) {
      const l = new Lines({ lines });
      // Nothing of it can be begun, so that all of it stays queued.
      const far = (n: number): void => void Object.assign(l.entry(n), { notBefore: l.now + 60 * MIN });
      for (let i = 0; i < lines; i++) far(l.add(['a.ts']));
      expect(picks(l), `${lines} lines`).toBe(true);
      far(l.add(['a.ts']));
      // A line is idle: as long as there is room.
      expect(picks(l)).toBe(true);
      far(l.add(['a.ts']));
      expect(picks(l)).toBe(false);
    }
  });

  it('while all lines are busy too, before any of them runs dry', () => {
    const l = new Lines();
    for (let i = 0; i < 7; i++) l.add([`${i}.ts`]);
    l.begins();
    expect([l.under.length, picks(l)]).toEqual([3, false]);
    l.send({ type: 'cross', n: 7 });
    expect(picks(l)).toBe(true);
  });

  it('when a line is idle though more than that are queued, but not for one that has to be alone', () => {
    const l = new Lines({ lines: 2 });
    [['a.ts'], ['a.ts'], ['a.ts'], ['a.ts']].forEach((t) => l.add(t));
    expect(l.begins()).toEqual([1]);
    expect(picks(l)).toBe(true);
    const alone = new Lines({ lines: 2 });
    [['a.ts'], undefined, ['b.ts'], ['c.ts']].forEach((t) => alone.add(t));
    expect(alone.begins()).toEqual([1]);
    expect(picks(alone)).toBe(false);
  });
});

describe('what happens on one line', () => {
  const three = (): Lines => {
    const l = new Lines();
    [1, 2, 3].forEach((i) => l.add([`${i}.ts`]));
    l.begins();
    return l.asked(1).asked(2).asked(3);
  };

  it('is nothing to the others: a failure, a limit, a reminder', () => {
    const l = three();
    const before = [1, 3].map((n) => structuredClone(lineOf(l.it, n)));
    l.send({ type: 'ended', role: 'worker', n: 2, end: { kind: 'failed', note: 'broke' } });
    expect(lineOf(l.it, 2)).toMatchObject({ fails: 1, notBefore: l.now + ITERATE.retryMs[0]! });
    l.now += ITERATE.retryMs[0]!;
    l.send({ type: 'sent', gen: l.gen(2) }, { type: 'ended', role: 'worker', n: 2, end: { kind: 'failed', note: 'limit', limit: true } });
    expect(lineOf(l.it, 2)).toMatchObject({ fails: 1, notBefore: l.now + ITERATE.limitMs });
    expect([1, 3].map((n) => lineOf(l.it, n))).toEqual(before);
    l.commits(1).passes(1).merges(1, { kind: 'ready' }).commits(3).passes(3).merges(3, { kind: 'ready' });
    expect(l.under).toEqual([2]);
    expect(l.it.status).toBe('running');
  });

  it('a stop holds that line alone, until the person has it go on or drops it', () => {
    const l = three();
    l.send({ type: 'ended', role: 'worker', n: 2, end: { kind: 'stopped' } });
    expect([l.it.status, l.said]).toEqual(['running', []]);
    expect(stepsOf(l.it, {}, l.now).beside!.lines[0]).toEqual({ n: 2, step: { do: 'wait', why: 'stopped' } });
    l.now += 24 * 60 * MIN;
    expect(l.steps()).toEqual([]);
    l.commits(1);
    expect(lineOf(l.it, 1)?.phase).toBe('check');
    l.send({ type: 'go', n: 2 });
    expect(l.steps()).toMatchObject([{ do: 'send', role: 'worker', n: 2, kind: 'nudge' }]);
    const other = three().send({ type: 'ended', role: 'worker', n: 2, end: { kind: 'stopped' } }, { type: 'skip', n: 2 });
    expect(other.under).toEqual([1, 3]);
    // A pause and going on again has all of them go on.
    const paused = three().send({ type: 'ended', role: 'worker', n: 2, end: { kind: 'stopped' } }, { type: 'pause' }, { type: 'resume' });
    expect(lineOf(paused.it, 2)).not.toHaveProperty('stopped');
  });

  it('with one line a stop is a pause, as ever', () => {
    const l = new Lines({});
    l.add(['a.ts']);
    l.begins();
    l.asked(1).send({ type: 'ended', role: 'worker', n: 1, end: { kind: 'stopped' } });
    expect(l.it.pause?.why).toBe('stopped');
  });

  it('an answer about another job, or one that is over, changes nothing', () => {
    const l = three();
    l.send({ type: 'skip', n: 2 });
    const was = structuredClone(l.it);
    l.send({ type: 'ended', role: 'worker', n: 2, end: DONE, head: 'x' }, { type: 'handIn', n: 2, hand: { kind: 'unneeded', why: 'no' } }, { type: 'forgot', role: 'worker', n: 2 });
    // Of which of the two it is, nobody can say.
    l.send({ type: 'ended', role: 'worker', end: DONE, head: 'x' }, { type: 'skip' });
    expect(l.it).toEqual(was);
  });

  it('what was said to one worker is for its job', () => {
    const l = three().send({ type: 'said', role: 'worker', n: 3, text: 'and the other one' });
    expect([1, 2, 3].map((n) => l.entry(n).added)).toEqual([undefined, undefined, ['and the other one']]);
  });

  it('what a turn cost is told from what its own conversation had cost, begun anew on each line', () => {
    const l = three();
    const cost = (n: number): unknown => l.entry(n).steps?.[0]?.spent;
    for (const n of [1, 2]) l.send({ type: 'renewed', role: 'worker', n });
    // As the next process tells of them: it only found the conversations there.
    for (const n of [1, 2]) l.send({ type: 'used', role: 'worker', n, used: { session: `s${n}`, subagents: 0, sessionCost: { amount: n, currency: 'USD' } } });
    expect([cost(1), cost(2)]).toMatchObject([{ cost: { USD: 1 } }, { cost: { USD: 2 } }]);
    expect(l.it.fresh).toBeUndefined();
  });

  it('a job that came through ends the rest after others that did not', () => {
    const l = three();
    for (const n of [1, 2]) l.send({ type: 'handIn', n, hand: { kind: 'unneeded', why: 'no' } });
    expect(l.it.slow).toBeDefined();
    l.commits(3).passes(3).merges(3, { kind: 'ready' });
    expect(l.it.slow).toBeUndefined();
  });
});

describe('two that collide after all', () => {
  it('the later one goes back, and is not given up because others went in meanwhile', () => {
    const l = new Lines({ lines: 2 });
    [1, 2].forEach((i) => l.add([`${i}.ts`]));
    l.begins();
    l.asked(1).asked(2).commits(2).passes(2);
    for (let i = 2; i <= 6; i++) {
      l.merges(2, { kind: 'conflict', main: `main${i}`, files: ['CHANGELOG.md'] });
      expect(lineOf(l.it, 2)?.phase).toBe('work');
      l.send({ type: 'sent', gen: l.gen(2) }).commits(2, ['2.ts'], `c2-${i}`).passes(2);
    }
    // It was given this one to merge, and still collides.
    for (let i = 0; i < 2; i++) {
      l.merges(2, { kind: 'conflict', main: 'main6', files: ['CHANGELOG.md'] });
      l.send({ type: 'sent', gen: l.gen(2) }).commits(2, ['2.ts'], `c3-${i}`).passes(2);
    }
    l.merges(2, { kind: 'conflict', main: 'main6', files: ['CHANGELOG.md'] });
    expect(l.records.get('2')?.outcome).toBe('conflict');
  });
});

describe('what waits for the person and does not go onto the project any more', () => {
  const shelved = (settings: IterateSettingsChange = {}): Lines => {
    const l = new Lines(settings);
    [1, 2].forEach((i) => l.add([`${i}.ts`]));
    l.begins();
    for (const n of [1, 2]) {
      l.begins();
      l.waits(n);
    }
    return l;
  };

  it('goes back to its worker by itself, says what for, and waits again', () => {
    const l = shelved();
    l.send({ type: 'collides', n: 1, commit: 'c1', files: ['1.ts'], because: ['abc1234 Another way'] });
    expect(l.entry(1)).toMatchObject({ shelf: 'rework', rework: 'conflict', note: '1.ts', conflicts: 0 });
    expect(l.entry(1).steps?.at(-1)).toMatchObject({ what: 'merge', bad: 'conflict', why: '1.ts (abc1234 Another way)' });
    expect(l.entry(2).shelf).toBe('waiting');
    expect(l.begins()).toEqual([1]);
    l.asked(1).commits(1, ['1.ts'], 'c1b').passes(1).merges(1, { kind: 'ready' });
    expect(l.entry(1)).toMatchObject({ state: 'waiting', shelf: 'waiting' });
    expect(l.entry(1)).not.toHaveProperty('accepted');
  });

  it('is given back as it was when nothing comes of that, and not tried again by itself', () => {
    const l = shelved();
    const was = structuredClone(l.entry(1));
    const collides = (): Lines => {
      const other = new Lines({});
      other.it = structuredClone(l.it);
      other.records = new Map(l.records);
      return other.send({ type: 'collides', n: 1, commit: 'c1', files: ['1.ts'], because: ['abc1234 Another way'] });
    };
    const ways: Array<[string, (x: Lines) => unknown]> = [
      ['ended before it was begun', (x) => x.send({ type: 'end' })],
      ['ended while it was done', (x) => x.begins() && x.asked(1).send({ type: 'end' })],
      ['nothing to change', (x) => x.begins() && x.asked(1).send({ type: 'handIn', n: 1, hand: { kind: 'unneeded', why: 'it is in already' } })],
      ['turned down', (x) => x.begins() && x.asked(1).commits(1, ['1.ts'], 'worse').send({ type: 'handIn', n: 1, hand: { kind: 'verdict', verdict: 'drop', reason: 'no' }, evidence: proof }, { type: 'ended', role: 'reviewer', n: 1, end: DONE, head: 'worse' })],
    ];
    for (const [name, way] of ways) {
      const x = collides();
      way(x);
      expect(x.entry(1), name).toMatchObject({ state: 'waiting', shelf: 'blocked', commit: 'c1', files: was.files, verdict: was.verdict });
      expect(x.entry(1).note, name).toContain('1.ts (abc1234 Another way)');
      expect(x.under, name).toEqual([]);
      expect(x.records.get('1')?.outcome, name).toBe('waiting');
      expect(x.send({ type: 'collides', n: 1, commit: 'c1', files: ['1.ts'] }).entry(1).shelf, name).toBe('blocked');
      expect(x.send({ type: 'accept', n: 1 }).entry(1).shelf, name).toBe('accepted');
    }
    // The person drops it: that is their word on it.
    const dropped = collides();
    dropped.begins();
    expect(dropped.send({ type: 'skip', n: 1 }).entry(1)).toBeUndefined();
  });

  it('not one that was taken or done over meanwhile, nor while it is paused', () => {
    const l = shelved();
    const ev = { type: 'collides' as const, n: 1, commit: 'c1', files: ['1.ts'] };
    for (const before of [[{ type: 'accept', n: 1 }], [{ type: 'pause' }], [{ type: 'end' }]] as const) {
      const other = new Lines({});
      other.it = structuredClone(l.it);
      const was = other.send(...before).it;
      expect(other.send(ev).it.entries, before[0].type).toEqual(was.entries);
    }
    expect(l.send({ ...ev, commit: 'older' }).entry(1).shelf).toBe('waiting');
  });

  it('before what is queued, but not beside a job that changes the same', () => {
    const l = shelved({ lines: 2 });
    l.add(['9.ts']);
    l.begins();
    expect(l.under).toEqual([3]);
    l.asked(3).commits(3, ['9.ts', '1.ts']);
    l.add(['8.ts']);
    l.send({ type: 'collides', n: 1, commit: 'c1', files: ['1.ts'] });
    expect(l.begins()).toEqual([3, 4]);
    l.passes(3).merges(3, { kind: 'landed', sha: 'm9' });
    expect(l.begins()).toEqual([4, 1]);
  });
});

describe('an answer that comes too late', () => {
  it('that a job went in does not end one that is being done over', () => {
    const l = new Lines();
    l.add(['a.ts']);
    l.begins();
    const gen = l.waits(1).it.gens;
    l.send({ type: 'collides', n: 1, commit: 'c1', files: ['a.ts'] });
    l.begins();
    l.send({ type: 'merged', n: 1, gen, result: { kind: 'landed', sha: 'm1' } });
    expect([l.under, l.records.get('1')?.outcome]).toEqual([[1], 'waiting']);
  });
});

describe('jobs that are not checked', () => {
  it('go from the work to the merge, and what they changed is known by then to those that wait for it', () => {
    const l = new Lines({ lines: 3, verify: 'none' });
    [undefined, ['b.ts'], ['c.ts']].forEach((t) => l.add(t));
    expect(l.begins()).toEqual([1]);
    l.asked(1).send({ type: 'ended', role: 'worker', n: 1, end: DONE, head: 'c1', files: ['b.ts'] });
    expect(lineOf(l.it, 1)?.phase).toBe('merge');
    expect(l.begins()).toEqual([1, 3]);
    expect(l.why(2)).toEqual({ why: 'entry', n: 1, paths: ['b.ts'], basis: 'actual' });
    l.merges(1, { kind: 'conflict', main: 'm2', files: ['b.ts'] }).send({ type: 'sent', gen: l.gen(1) }, { type: 'ended', role: 'worker', n: 1, end: DONE, head: 'c1b', files: ['b.ts'] });
    l.merges(1, { kind: 'ready' });
    // One that waits collides like any other, and has no verdict to be given back.
    l.send({ type: 'collides', n: 1, commit: 'c1b', files: ['b.ts'] }, { type: 'end' });
    expect(l.entry(1)).toMatchObject({ shelf: 'blocked', commit: 'c1b' });
    expect(l.entry(1)).not.toHaveProperty('verdict');
  });

  it('are one of several: its check alone is called off', () => {
    const l = new Lines();
    [1, 2, 3].forEach((i) => l.add([`${i}.ts`]));
    l.begins();
    for (const n of [1, 2, 3]) l.asked(n).commits(n);
    const others = [1, 3].map((n) => structuredClone(lineOf(l.it, n)));
    l.send({ type: 'verify', n: 2, need: false });
    expect(lineOf(l.it, 2)?.phase).toBe('merge');
    expect([1, 3].map((n) => lineOf(l.it, n))).toEqual(others);
    l.send({ type: 'settings', settings: { verify: 'none' } });
    expect(l.it.lines.map((x) => x.phase)).toEqual(['merge', 'merge', 'merge']);
  });
});

describe('another number of lines', () => {
  it('with fewer those there are finish theirs, and with more there are more at once', () => {
    const l = new Lines();
    for (let i = 0; i < 6; i++) l.add([`${i}.ts`]);
    l.begins();
    l.send({ type: 'settings', settings: { lines: 1 } });
    for (const n of [1, 2]) {
      l.waits(n);
      expect(l.begins()).toEqual([1, 2, 3].filter((x) => x > n));
    }
    l.waits(3);
    expect(l.begins()).toEqual([4]);
    expect(lineNo(l.entry(4))).toBe(1);
    l.send({ type: 'settings', settings: { lines: 3 } });
    expect(l.begins()).toEqual([4, 5, 6]);
  });

  it('a job that is done over where another is by now gets topics of its own', () => {
    const l = new Lines({ lines: 2 });
    [1, 2].forEach((i) => l.add([`${i}.ts`]));
    l.begins();
    l.waits(2);
    l.send({ type: 'settings', settings: { lines: 1 } }).waits(1);
    l.send({ type: 'collides', n: 2, commit: 'c2', files: ['2.ts'] });
    expect(l.begins()).toEqual([2]);
    expect(lineNo(l.entry(2))).toBe(1);
    expect(l.entry(2).topics).toEqual({});
    expect(l.it.gone).toEqual([{ role: 'reviewer', at: at('r2'), n: 2, line: 2 }, { role: 'worker', at: at('w2'), n: 2, line: 2 }]);
  });
});

// ── Whatever happens ──

/** Always the same row of numbers for a seed. */
function dice(seed: number): (below: number) => number {
  let a = seed >>> 0;
  return (below) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const sum = (parts: ReadonlyArray<Tally | undefined>): number => addUp(parts)?.turns ?? 0;

/** Thousands of times over: an `expect` for each would take most of the time there is. */
function must(ok: boolean, what: string): void {
  if (!ok) throw new Error(what);
}

function holds(it: Iteration, records: ReadonlyMap<string, IterateRecord>, when: string): void {
  const doing = it.entries.filter((e) => e.state === 'doing').map((e) => e.n);
  must(it.lines.length === doing.length && it.lines.every((l) => doing.includes(l.n)), `${when}: the lines and the list differ`);
  must(new Set(it.entries.map((e) => e.n)).size === it.entries.length, `${when}: one is on the list twice`);
  must(new Set(it.lines.map((l) => lineNo(jobOf(it, l.n)))).size === it.lines.length, `${when}: two on one line`);
  const gens = [...it.lines.map((l) => l.gen), ...(it.pick ? [it.pick.gen] : [])];
  must(new Set(gens).size === gens.length, `${when}: two asked under one number`);
  must(!it.entries.some((e) => (records.get(String(e.n))?.outcome ?? 'waiting') !== 'waiting'), `${when}: over, and on the list`);
  // What each turn took is in one place: a job's steps, its picking, that of a picking, or the rest.
  const steps = (s: IterateEntry['steps']): Array<Tally | undefined> => (s ?? []).map((x) => x.spent);
  const over = [...records.values()].filter((r) => !it.entries.some((e) => String(e.n) === r.key));
  const parts = [...it.entries.flatMap((e) => [e.picked, ...steps(e.steps)]), ...over.flatMap((r) => [r.picked, ...steps(r.steps)]), it.pick?.spent, it.spent?.other];
  must(sum(Object.values(it.spent!.roles)) === sum(parts), `${when}: what was used is not all accounted for`);
}

/** Something the gateway or an agent could say now, or could have said: about any job, late, twice, out of order. */
function anything(it: Iteration, roll: (below: number) => number, old: IterateEvent[]): IterateEvent {
  const n = 1 + roll(Math.max(1, it.items));
  const line = it.lines[roll(Math.max(1, it.lines.length))];
  const gen = roll(5) ? (line?.gen ?? it.pick?.gen ?? 0) : roll(it.gens + 2);
  const role = roll(2) ? 'worker' : 'reviewer';
  const job = roll(4) ? (line?.n ?? n) : n;
  const { commit } = it.entries.find((e) => e.n === job) ?? {};
  const results: MergeResult[] = [
    { kind: 'landed', sha: `m${roll(1e6)}` },
    { kind: 'ready' },
    { kind: 'conflict', main: `m${roll(3)}`, files: ['x'] },
    { kind: 'broken', main: 'm', output: 'no' },
    { kind: 'blocked', note: 'no' },
    { kind: 'moved', head: `h${roll(1e6)}`, files: ['y'] },
  ];
  const all: Array<() => IterateEvent> = [
    () => ({ type: 'begin', n }),
    () => ({ type: 'prepared', gen, base: `m${roll(3)}` }),
    () => ({ type: 'sent', gen }),
    () => ({ type: 'ended', role, n: job, end: DONE, head: `h${roll(1e6)}`, files: [`${roll(9)}.ts`] }),
    () => ({ type: 'ended', role: 'reviewer', n: job, end: DONE, ...(commit ? { head: commit } : {}) }),
    () => ({ type: 'handIn', n: job, hand: { kind: 'verdict', verdict: (['pass', 'pass', 'redo', 'drop'] as const)[roll(4)]!, reason: 'r' }, evidence: roll(5) ? proof : [] }),
    () => ({ type: 'merging', n: job, gen }),
    () => ({ type: 'merged', n: job, ...(roll(3) ? { gen } : {}), result: results[roll(results.length)]! }),
    () => ({ type: 'ended', role, n: job, end: roll(2) ? { kind: 'failed', note: 'f', ...(roll(2) ? { limit: true } : {}) } : { kind: 'stopped' } }),
    () => ({ type: 'trouble', gen, note: 't' }),
    () => ({ type: 'collides', n, commit: commit ?? 'none', files: ['x'] }),
    () => ({ type: 'used', role, n: job, used: { session: `s${roll(6)}`, opened: roll(2) === 0, subagents: 0 } as never }),
    () => ({ type: 'opened', topics: { [role]: at(`t${roll(1e6)}`) }, n: job }),
    () => ({ type: 'renewed', role, n: job }),
    () => ({ type: 'handIn', n: job, hand: { kind: 'unneeded', why: 'u' } }),
    () => ({ type: 'accept', n }),
    () => ({ type: 'refuse', n, reason: 'r' }),
    () => ({ type: 'skip', n: job }),
    () => ({ type: 'cross', n }),
    () => ({ type: 'forgot', role, n: job }),
    () => ({ type: 'go', ...(roll(2) ? { n: job } : {}) }),
    () => ({ type: roll(3) ? 'resume' : 'pause' }),
    () => ({ type: 'add', text: `a${roll(1e6)}` }),
    () => ({ type: 'pick' }),
    () => ({ type: 'handIn', hand: { kind: 'next', what: `w${roll(1e6)}`, evidence: 'e', done: 'd', verify: 'v', ...(roll(4) ? { touches: [`${roll(9)}.ts`] } : {}) } }),
    () => ({ type: 'ended', role: 'pick', end: DONE }),
    () => ({ type: 'main', sha: `m${roll(3)}` }),
  ];
  return roll(8) === 0 && old.length ? old[roll(old.length)]! : all[roll(all.length)]!();
}

/** Whoever has a message comes to an end with it, as every turn does, and the person takes what waits for them. */
function answers(l: Lines, i: number): void {
  if (l.it.status === 'paused') l.send({ type: 'resume' });
  for (const e of l.it.entries.filter((x) => x.state === 'waiting' && x.shelf !== 'rework')) {
    l.send(e.shelf === 'accepted' ? { type: 'merged', n: e.n, result: { kind: 'landed', sha: `z${e.n}` } } : { type: 'accept', n: e.n });
  }
  if (l.it.pick) l.send({ type: 'handIn', hand: { kind: 'none', looked: 'l' } }, { type: 'sent', gen: l.it.pick.gen }, { type: 'ended', role: 'pick', end: DONE });
  for (const { n, turn, stopped } of [...l.it.lines]) {
    if (stopped) l.send({ type: 'go', n });
    if (turn?.sent && turn.role === 'reviewer') l.passes(n);
    else if (turn?.sent) l.send({ type: 'ended', role: 'worker', n, end: DONE, head: `y${i}-${n}`, files: [`${n}.ts`] });
  }
}

/** The gateway does what is due. */
function does(l: Lines, s: Step): void {
  if (s.do === 'begin') l.send({ type: 'begin', n: s.n });
  else if (s.do === 'prepare') l.send({ type: 'prepared', gen: s.gen, base: 'z' });
  else if (s.do === 'merge') l.merges(s.n, { kind: 'landed', sha: `z${s.n}` });
  else if (s.do === 'send') l.send({ type: 'sent', gen: s.gen });
}

/** As long as there is something to do, something is done. */
function drains(l: Lines): void {
  l.send({ type: 'resume' }, { type: 'go' });
  for (let i = 0; i < 600; i++) {
    answers(l, i);
    if (l.it.entries.every((e) => e.state === 'rough' || e.state === 'candidate')) return;
    const steps = l.steps();
    if (!steps.length) l.now += 6 * 60 * MIN;
    for (const s of steps) does(l, s);
  }
  throw new Error(`it stands still: ${JSON.stringify({ lines: l.it.lines, entries: l.it.entries.map((e) => [e.n, e.state, e.shelf, e.touches]) })}`);
}

describe('whatever is said to it, and however late', () => {
  it.each([1, 2, 3] as const)('with %i at a time no job is in two places, no line has two, all that is used counts once, and nothing stands still', (lines) => {
    for (let seed = 1; seed <= 5; seed++) {
      const roll = dice(seed * 7919 + lines);
      const l = new Lines({ lines });
      const old: IterateEvent[] = [];
      for (let i = 0; i < 150; i++) {
        if (roll(12) === 0) l.add(roll(4) ? [`${roll(9)}.ts`] : undefined);
        if (roll(60) === 0) l.send({ type: 'settings', settings: { lines: (1 + roll(3)) as 1 | 2 | 3 } });
        const ev = anything(l.it, roll, old);
        old.push(ev);
        l.now += roll(3) * MIN;
        const before = l.it.lines.length;
        l.send(ev);
        const when = `${seed}/${i} ${ev.type}`;
        must(l.it.lines.length <= Math.max(before, linesOf(l.it)), `${when}: more than there are lines`);
        holds(l.it, l.records, when);
      }
      drains(l);
      holds(l.it, l.records, `${seed} at its end`);
      expect(l.it.entries.filter((e) => e.state !== 'rough' && e.state !== 'candidate')).toEqual([]);
    }
  });
});
