import { describe, expect, it } from 'vitest';
import { addEntry } from './iterate-entries.js';
import { stepOf, stepsOf, type Facts, type Steps } from './iterate-due.js';
import { repeats } from './iterate-picking.js';
import { reduce, type IterateEvent } from './iterate-reduce.js';
import { STOCK, type EntrySource } from './iterate-list.js';
import { ITERATE, newIteration, type IterateEntry, type IterateRecord, type Iteration, type TakenHandIn } from './iterate.js';

const T0 = Date.UTC(2026, 0, 5, 2, 0, 0);
const MIN = 60_000;
const DONE = { kind: 'done' } as const;
const job = (what: string, touches?: string[]) => ({ what, evidence: 'e', done: 'd', verify: 'v', ...(touches ? { touches } : {}) });

/** The list, the picking and the line, with a clock and without agents. */
class Loop {
  now = T0;
  records = new Map<string, IterateRecord>();
  it: Iteration = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/i', platform: 'web', direction: 'Better.' }, T0);
  constructor() {
    this.send({ type: 'opened', topics: { main: at('m') } }, { type: 'start' });
  }
  send(...events: IterateEvent[]): this {
    for (const ev of events) {
      const out = reduce(this.it, ev, this.now);
      this.it = JSON.parse(JSON.stringify(out.it)) as Iteration;
      for (const r of out.records) this.records.set(r.key, r);
    }
    return this;
  }
  after(ms: number): this {
    this.now += ms;
    return this;
  }
  steps(facts: Facts = {}): Steps {
    return stepsOf(this.it, facts, this.now);
  }
  /** One picking from its message to the end of its turn, in a topic of its own. */
  picks(...hands: TakenHandIn[]): this {
    if (!this.it.pick) this.send({ type: 'pick' });
    this.asked();
    for (const hand of hands) this.send({ type: 'handIn', hand });
    return this.send({ type: 'ended', role: 'pick', end: DONE });
  }
  asked(): this {
    const { n } = this.it.round;
    return this.send({ type: 'opened', topics: { pick: at(`p${n}`) }, n }, { type: 'sent', gen: this.it.pick!.gen });
  }
  /** Put on the list by somebody else than whoever picks, as the page does it. */
  add(source: EntrySource, what?: string, touches?: string[]): IterateEntry {
    const d = { it: structuredClone(this.it), records: [], dropped: [], now: this.now };
    const entry = addEntry(d, { source, ...(what ? { job: job(what, touches) } : { words: 'a sentence' }) });
    this.it = d.it;
    return entry;
  }
  begins(n: number): this {
    return this.send({ type: 'begin', n });
  }
  /** Its worker commits nothing, however often it is asked. */
  empty(): this {
    const gen = (): number => this.it.lines[0]!.gen;
    this.send({ type: 'prepared', gen: gen(), base: 'b' });
    for (let i = 0; i <= ITERATE.nudges.worker; i++) this.send({ type: 'sent', gen: gen() }, { type: 'ended', role: 'worker', end: DONE, head: 'b', reply: 'no' });
    return this;
  }
}
const at = (thread: string) => ({ channel: 'main', thread });
const next = (what: string, touches?: string[]): TakenHandIn => ({ kind: 'next', ...job(what, touches) });
const NONE: TakenHandIn = { kind: 'none', looked: 'everywhere' };
const FOUR = [next('a'), next('b'), next('c'), next('d')];

describe('when jobs are picked', () => {
  it('is when one is left or none, beside the one that is done, and never twice at a time', () => {
    const l = new Loop().picks(...FOUR.slice(0, 3));
    expect(l.steps()).toEqual({ main: { do: 'wait', why: 'turn' }, line: { do: 'begin', n: 1 }, pick: { do: 'wait', why: 'turn' } });
    l.begins(1);
    // Two are left: that is enough for now.
    expect(l.steps()).toMatchObject({ line: { do: 'prepare', n: 1 }, pick: { do: 'wait', why: 'turn' } });
    l.send({ type: 'skip' }).begins(2);
    expect(l.steps()).toMatchObject({ line: { do: 'prepare', n: 2 }, pick: { do: 'pick' } });
    l.send({ type: 'pick' });
    const { pick } = l.it;
    expect(l.send({ type: 'pick' }).it.pick).toEqual(pick);
    expect(l.it.round.n).toBe(2);
  });

  it('has the main agent woken once for every two jobs, and not for each', () => {
    const l = new Loop();
    let [woken, done, found] = [0, 0, 0];
    const looks = (): void => {
      while (l.steps().pick.do !== 'wait') {
        woken++;
        const room = STOCK - l.it.entries.filter((e) => e.state === 'queued').length;
        l.picks(...Array.from({ length: room }, () => next(`job ${++found}`)));
      }
    };
    for (; done < 12; done++) {
      looks();
      const { line } = l.steps();
      if (line.do !== 'begin') throw new Error(`nothing to do: ${JSON.stringify(line)}`);
      l.begins(line.n);
      looks();
      l.send({ type: 'skip' });
    }
    expect(woken).toBe(7);
  });

  it('is also when all that is queued waits for something of its own and the line is free, as long as there is room', () => {
    // Two that change what a job waiting for the person changed.
    const held = (...hands: TakenHandIn[]): Loop => {
      const l = new Loop().picks(...hands).begins(1);
      Object.assign(l.it.entries.find((e) => e.n === 1)!, { state: 'waiting', shelf: 'waiting', files: ['src/a.ts'] });
      l.it.lines = [];
      return l;
    };
    const [one, two, three] = ['b', 'c', 'd'].map((what) => next(what, ['src/a.ts'])) as [TakenHandIn, TakenHandIn, TakenHandIn];
    const l = held(next('a', ['src/a.ts']), one, two);
    expect(l.steps()).toMatchObject({ line: { do: 'wait', why: 'entry' }, pick: { do: 'pick' } });
    expect(held(next('a', ['src/a.ts']), one, two, three).steps().pick).toEqual({ do: 'wait', why: 'turn' });
    // One of the two can be done, or the line has a job, or gets one: it is not idle.
    expect(held(next('a', ['src/a.ts']), one, next('c', ['src/c.ts'])).steps().pick).toEqual({ do: 'wait', why: 'turn' });
    l.it.entries.find((e) => e.n === 1)!.shelf = 'rework';
    expect(l.steps()).toMatchObject({ line: { do: 'begin', n: 1 }, pick: { do: 'wait', why: 'turn' } });
    expect(l.begins(1).steps().pick).toEqual({ do: 'wait', why: 'turn' });
    // Not before their time, for the same reason.
    const timed = new Loop().picks(...FOUR.slice(0, 2));
    for (const e of timed.it.entries) e.notBefore = timed.now + 60 * MIN;
    expect(timed.steps().pick).toEqual({ do: 'pick' });
    delete timed.it.entries[0]!.notBefore;
    expect(timed.steps().pick).toEqual({ do: 'wait', why: 'turn' });
  });

  it('is not for a while when nothing was found, while what is queued is still done', () => {
    const l = new Loop().picks(FOUR[0]!, FOUR[1]!, NONE);
    const wait = { do: 'wait', why: 'none', until: l.now + ITERATE.noneMs[0]! };
    expect(l.steps()).toMatchObject({ line: { do: 'begin', n: 1 }, pick: { do: 'wait', why: 'turn' } });
    l.begins(1).send({ type: 'skip' });
    expect(l.steps()).toMatchObject({ line: { do: 'begin', n: 2 }, pick: wait });
    // Something was found that time: the next wait is the first one again.
    expect(l.it.nones).toBe(1);
    // Nothing but one ruled out is nothing found; but a question alone holds nothing up.
    const other = new Loop().picks({ kind: 'decline', title: 'Dark mode', why: 'nobody asks' });
    expect(other.steps().pick).toMatchObject({ do: 'wait', why: 'none' });
    expect(new Loop().picks({ kind: 'ask', question: 'q?', options: [] }).steps().pick).toEqual({ do: 'pick' });
  });

  it('is not for a while either when it only took off the list what it, or the one before, had queued: else that goes on without end', () => {
    const off = (n: number): TakenHandIn => ({ kind: 'decline', n, why: 'it is not worth it' });
    const own = new Loop().picks(FOUR[0]!, off(1));
    expect(own.steps().pick).toMatchObject({ do: 'wait', why: 'none', until: own.now + ITERATE.noneMs[0]! });
    own.after(ITERATE.noneMs[0]!).picks(FOUR[1]!, off(2));
    expect(own.steps().pick).toMatchObject({ do: 'wait', why: 'none', until: own.now + ITERATE.noneMs[1]! });
    // One in place of another, each time, while the line has a job.
    const swap = new Loop().picks(FOUR[0]!, FOUR[1]!).begins(1).picks(off(2), FOUR[2]!);
    expect(swap.steps().pick).toMatchObject({ do: 'wait', why: 'none' });
    // More than it took off is something found; so is what only the person did not want.
    expect(new Loop().picks(FOUR[0]!).picks(off(1), FOUR[1]!, FOUR[2]!).it.rest).toBeUndefined();
    const l = new Loop().picks(FOUR[0]!);
    l.add('check');
    expect(l.picks(off(2), FOUR[1]!).it.rest).toBeUndefined();
  });

  it('is at once when the person added something that has to be written out, but not over and over when that is left as it is', () => {
    const l = new Loop().picks(...FOUR.slice(0, 3)).after(MIN);
    l.add('person');
    expect(l.steps().pick).toEqual({ do: 'pick' });
    // In the wait after nothing was found, and in the one after jobs that came to nothing.
    const none = new Loop().picks(NONE).after(MIN);
    none.add('person');
    expect(none.steps().pick).toEqual({ do: 'pick' });
    none.it.slow = { until: none.now + MIN, at: none.now };
    expect(none.steps().pick).toEqual({ do: 'pick' });
    // Not while nobody can pick.
    none.it.rest = { until: none.now + MIN, why: 'trouble', at: none.now };
    expect(none.steps().pick).toEqual({ do: 'wait', why: 'trouble', until: none.now + MIN });

    l.send({ type: 'pick' }).after(MIN).picks({ kind: 'ask', question: 'which one?', options: [] });
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'turn' });
    // What they say in the main topic is the answer.
    l.after(MIN).send({ type: 'said', role: 'main', text: 'the left one' });
    expect(l.steps().pick).toEqual({ do: 'pick' });
  });

  it('is again when what a picking put on the list itself is still to be written out and others are picked, not before', () => {
    const l = new Loop().after(MIN).picks({ kind: 'add', text: 'the tab is lost' }, ...FOUR.slice(0, 3));
    expect(l.it.entries.map((e) => [e.n, e.state, e.source])).toEqual([[1, 'rough', 'main'], [2, 'queued', 'main'], [3, 'queued', 'main'], [4, 'queued', 'main']]);
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'turn' });
    expect(l.begins(2).steps().pick).toEqual({ do: 'wait', why: 'turn' });
    expect(l.send({ type: 'skip' }).begins(3).steps().pick).toEqual({ do: 'pick' });
  });

  it('is never while it is paused or its machine is away, and goes on when the person says so', () => {
    const l = new Loop().picks(NONE).send({ type: 'pause' });
    l.add('person');
    expect(l.steps()).toEqual({ main: { do: 'wait', why: 'paused' }, line: { do: 'wait', why: 'paused' }, pick: { do: 'wait', why: 'paused' } });
    expect(l.send({ type: 'pick' }).it.pick).toBeUndefined();
    l.send({ type: 'resume' });
    expect(l.steps({ offline: true }).pick).toEqual({ do: 'wait', why: 'machine' });
    expect(new Loop().picks(NONE).send({ type: 'go' }).it.pick).toMatchObject({ turn: { kind: 'opening', sent: false } });
  });
});

describe('which job is done next', () => {
  it('is the person\'s before an agent\'s, and one that changes the same place as one not taken yet waits', () => {
    const l = new Loop().picks(next('a', ['src/a.ts']), next('b', ['src/b.ts']), next('c', ['src/a.ts']));
    l.add('person', 'theirs');
    expect(l.steps().line).toEqual({ do: 'begin', n: 4 });
    l.begins(4).send({ type: 'skip' }).begins(1);
    Object.assign(l.it.entries.find((e) => e.n === 1)!, { state: 'waiting', shelf: 'waiting', files: ['src/a.ts'] });
    l.it.lines = [];
    expect(l.steps().line).toEqual({ do: 'begin', n: 2 });
    l.begins(2).send({ type: 'skip' });
    expect(l.steps().line).toEqual({ do: 'wait', why: 'entry' });
    expect(l.send({ type: 'refuse', n: 1, reason: 'no' }).steps().line).toEqual({ do: 'begin', n: 3 });
  });

  it('waits for the person alone, or also until others are looked for, which they can have at once', () => {
    const held = (...hands: TakenHandIn[]): Loop => {
      const l = new Loop().picks(next('a', ['src/a.ts']), next('b', ['src/a.ts']), ...hands).begins(1);
      Object.assign(l.it.entries.find((e) => e.n === 1)!, { state: 'waiting', shelf: 'waiting', files: ['src/a.ts'] });
      l.it.lines = [];
      return l;
    };
    const rests = held(NONE);
    const now = (l: Loop): unknown => stepOf(l.it, {}, l.now);
    expect(now(rests)).toEqual({ do: 'wait', why: 'entry', until: rests.now + ITERATE.noneMs[0]! });
    expect(now(rests.send({ type: 'go' }))).toMatchObject({ do: 'send', role: 'pick' });
    // As many are lined up as there should be: nobody looks for more, whatever the time.
    expect(now(held(next('c', ['src/a.ts']), next('d', ['src/a.ts']), NONE))).toEqual({ do: 'wait', why: 'entry' });
  });

  it('is none of an agent\'s for a while after jobs that came to nothing, and the person\'s all the same', () => {
    const l = new Loop().picks(...FOUR, NONE).begins(1).empty();
    expect(l.steps().line).toEqual({ do: 'begin', n: 2 });
    l.begins(2).empty();
    const until = l.now + ITERATE.fruitlessMs[1]!;
    expect(l.steps().line).toEqual({ do: 'wait', why: 'fruitless', until });
    const theirs = l.add('person', 'theirs');
    expect(l.steps().line).toEqual({ do: 'begin', n: theirs.n });
    l.begins(theirs.n).send({ type: 'skip' });
    expect(l.after(ITERATE.fruitlessMs[1]!).steps().line).toEqual({ do: 'begin', n: 3 });
  });

  it('waits for the worker\'s quota on the list, and for nobody else\'s', () => {
    const l = new Loop().picks(...FOUR.slice(0, 3));
    expect(l.steps({ quotaUntil: { worker: l.now + MIN } }).line).toEqual({ do: 'wait', why: 'quota', role: 'worker', until: l.now + MIN });
    expect(l.steps({ quotaUntil: { pick: l.now + MIN } }).line).toEqual({ do: 'begin', n: 1 });
    expect(l.begins(1).send({ type: 'pick' }).steps({ quotaUntil: { pick: l.now + MIN } })).toMatchObject({ line: { do: 'prepare' }, pick: { do: 'wait', why: 'quota', role: 'pick' } });
  });

  it('is one at a time, and only one that is there to be done', () => {
    const l = new Loop().picks(...FOUR.slice(0, 2)).begins(1);
    const { lines } = l.it;
    expect(l.begins(2).it.lines).toEqual(lines);
    expect(new Loop().picks(FOUR[0]!).send({ type: 'pause' }).begins(1).it.lines).toEqual([]);
    const rough = new Loop();
    expect(rough.begins(rough.add('person').n).it.lines).toEqual([]);
  });
});

describe('a job beside the picking of others', () => {
  it('and that fail, wait and are tried again each by itself', () => {
    const l = new Loop().asked().send({ type: 'handIn', hand: FOUR[0]! }).begins(1);
    const line = (): Iteration['lines'][number] => l.it.lines[0]!;
    l.send({ type: 'prepared', gen: line().gen, base: 'b' });
    l.send({ type: 'sent', gen: line().gen });
    const working = line();
    l.send({ type: 'ended', role: 'pick', end: { kind: 'failed', note: 'limit', limit: true } });
    // What it had handed in stands: that picking is over.
    expect([l.it.pick, line()]).toEqual([undefined, working]);
    l.send({ type: 'pick' }).asked().send({ type: 'ended', role: 'pick', end: { kind: 'failed', note: 'x' } });
    expect([l.it.pick, line()]).toMatchObject([{ fails: 1, notBefore: l.now + ITERATE.retryMs[0]!, turn: { kind: 'opening', sent: false } }, working]);
    const { pick } = l.it;
    l.send({ type: 'ended', role: 'worker', end: { kind: 'failed', note: 'y', limit: true } });
    expect([l.it.pick, line()]).toMatchObject([pick, { fails: 0, notBefore: l.now + ITERATE.limitMs, turn: { nudge: 'broke' } }]);
    expect(l.steps()).toMatchObject({ line: { why: 'retry', role: 'worker' }, pick: { why: 'retry', role: 'pick' } });
    // Given up, it takes nothing with it.
    for (let i = 0; i < 3; i++) l.asked().send({ type: 'ended', role: 'pick', end: { kind: 'failed', note: 'z' } });
    expect([l.it.pick, l.it.troubles, line().phase]).toEqual([undefined, 1, 'work']);
    expect(l.records.get('r2')).toMatchObject({ outcome: 'trouble', note: 'z', topics: { pick: 'p2' } });
  });

  it('goes on when the picking is stopped, which is a pause, and is begun again with what was picked still there', () => {
    const l = new Loop().asked().send({ type: 'handIn', hand: FOUR[0]! }).begins(1).send({ type: 'ended', role: 'pick', end: { kind: 'stopped' } });
    expect(l.it).toMatchObject({ status: 'paused', pause: { why: 'stopped' }, lines: [{ n: 1, fails: 0 }], pick: { jobs: [1], turn: { kind: 'opening', sent: false } } });
    expect(l.send({ type: 'resume' }).steps().pick).toMatchObject({ do: 'send', role: 'pick', kind: 'opening', fresh: true });
  });

  it('holds back the pause for too many that wait, which the picking does not', () => {
    const l = new Loop().asked().send({ type: 'handIn', hand: FOUR[0]! }).begins(1);
    l.it.entries = [...Array.from({ length: ITERATE.shelfMax }, (_, i) => ({ ...l.it.entries[0]!, n: i + 100, state: 'waiting' as const, shelf: 'waiting' as const })), ...l.it.entries];
    expect(l.send({ type: 'main', sha: 'x' }).it.status).toBe('running');
    expect(l.send({ type: 'skip' }).it).toMatchObject({ status: 'paused', pause: { why: 'shelf' }, pick: { jobs: [1] } });
  });
});

describe('what a picking hands in', () => {
  it('writes out what is on the list where it stands, with the words it came in, and is on it from then on', () => {
    const l = new Loop();
    const rough = l.add('person');
    l.asked().send({ type: 'handIn', hand: { ...next('Keep the tab', ['src/tab.ts']), n: rough.n } as TakenHandIn }, { type: 'handIn', hand: next('Another') });
    expect(l.it.entries).toMatchObject([{ n: 1, title: 'Keep the tab', state: 'queued', source: 'person', words: 'a sentence', touches: ['src/tab.ts'], pickedIn: 'p1' }, { n: 2, source: 'main', pickedIn: 'p1' }]);
    expect(l.it.pick!.jobs).toEqual([1, 2]);
  });

  it('puts on record what is not to be done, on the list or not, under a number of its own', () => {
    const l = new Loop().picks(...FOUR.slice(0, 1), { kind: 'decline', n: 1, why: 'it is so already' }, { kind: 'decline', title: 'Dark mode', why: 'nobody asks' }, { kind: 'add', text: 'x' });
    expect(l.records.get('1')).toMatchObject({ outcome: 'declined', title: 'a', note: 'it is so already', topics: { pick: 'p1' }, asked: { verify: 'v' } });
    expect(l.records.get('2')).toMatchObject({ outcome: 'declined', title: 'Dark mode', note: 'nobody asks', topics: { pick: 'p1' } });
    expect(l.it.entries.map((e) => e.n)).toEqual([3]);
    // It is no job that came to anything: neither its card nor the daily one has it.
    expect([l.it.over, l.it.recent.map((r) => r.key)]).toEqual([undefined, ['r1']]);
  });

  it('is known when it comes a second time, in the blocks that repeat the commands', () => {
    const l = new Loop().asked();
    const hands: TakenHandIn[] = [next('a'), { ...next('b'), n: l.add('person').n } as TakenHandIn, { kind: 'decline', title: 'Dark mode', why: 'x' }, { kind: 'decline', n: l.add('check').n, why: 'x' }, { kind: 'add', text: 'the tab' }, { kind: 'ask', question: 'q?', options: [] }, NONE];
    const known = (): boolean[] => hands.map((hand) => repeats(l.it, hand, [...l.records.values()]));
    expect(known()).toEqual(hands.map(() => false));
    for (const hand of hands) l.send({ type: 'handIn', hand });
    expect(known()).toEqual(hands.map(() => true));
    expect([next('another'), { kind: 'add', text: 'the tabs' }].map((hand) => repeats(l.it, hand as TakenHandIn, [...l.records.values()]))).toEqual([false, false]);
  });

  it('leaves word of its topic, whatever came of it: once that is off the list nothing else says whose it was', () => {
    const topicOf = (l: Loop): unknown => {
      expect(l.it.gone).toEqual([{ role: 'pick', at: at('p1'), n: 1 }]);
      return [...l.records.values()].map((r) => r.topics?.pick).concat(l.it.entries.map((e) => e.pickedIn));
    };
    for (const hands of [[NONE], [FOUR[0]!], [FOUR[0]!, FOUR[1]!], [{ kind: 'ask', question: 'q?', options: [] }], [{ kind: 'add', text: 'x' }]] as TakenHandIn[][]) {
      expect(topicOf(new Loop().picks(...hands)), JSON.stringify(hands)).toContain('p1');
    }
    expect(topicOf(new Loop().asked().send({ type: 'end' }))).toEqual(['p1']);
    // One that was opened too late to be used, and one the person deleted.
    const late = new Loop().asked().send({ type: 'end' }, { type: 'opened', topics: { pick: at('late') }, n: 1 });
    expect(late.it.gone?.map((g) => g.at.thread)).toEqual(['p1', 'late']);
    const again = new Loop().asked().send({ type: 'opened', topics: { pick: at('p1b') }, n: 1 });
    expect([again.it.pick!.topic, again.it.gone?.map((g) => g.at.thread)]).toEqual([at('p1b'), ['p1']]);
  });
});

describe('a job nothing has to be changed for', () => {
  const off = (source: EntrySource): Loop => {
    const l = new Loop();
    return l.begins(l.add(source, 'a').n).send({ type: 'handIn', hand: { kind: 'unneeded', why: 'line 3 says so' } });
  };

  it('is over at once with the reason, and one more that came to nothing only when an agent put it on the list', () => {
    const l = off('main');
    expect(l.records.get('1')).toMatchObject({ outcome: 'unneeded', note: 'line 3 says so', steps: [{ what: 'work', end: l.now }] });
    expect([l.it.lines, l.it.entries, l.it.over]).toMatchObject([[], [], [{ n: 1, outcome: 'unneeded', note: 'line 3 says so' }]]);
    expect((['main', 'check', 'person', 'routine', 'schedule'] as const).map((source) => off(source).it.fruitless)).toEqual([1, 1, undefined, undefined, undefined]);
    // It was no trouble with a machine or an agent.
    expect(l.it.troubles).toBe(0);
  });

  it('is named in the pause that comes of too many', () => {
    const l = new Loop().picks(...FOUR, next('e'), next('f'), NONE);
    for (let n = 1; n <= 6; n++) l.begins(n).send({ type: 'handIn', hand: { kind: 'unneeded', why: `so already ${n}` } });
    expect(l.it).toMatchObject({ status: 'paused', pause: { why: 'fruitless', note: expect.stringMatching(/#1 a: so already 1[^]*#6 f: so already 6/) } });
  });
});
