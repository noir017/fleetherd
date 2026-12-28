import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobOf, lineOf, newIteration, phaseOf, shelfOf, turnOf, waitingItems, type IterateEntry, type Iteration } from '../core/iterate.js';
import { reduce, type IterateEvent } from '../core/iterate-reduce.js';
import { jobCards } from '../core/iterate-cards.js';
import { firstOf, stepsOf } from '../core/iterate-due.js';
import { pickContext, pickMessage } from '../core/iterate-pick.js';
import type { LastIteration, OlderIteration } from '../core/iterate-older.js';
import { asVersion2 } from '../core/iterate.test-helpers.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { TurnUsage } from '../types.js';
import { IterateStore } from './iterate-store.js';

const tmp = useTempDirs('fleetherd-iterate-store-');
afterEach(() => vi.restoreAllMocks());

const T0 = 1_000;
const fresh = (id = 'abc123'): Iteration =>
  newIteration({ id, name: 'app', project: { host: 'local', dir: '/home/me/projects/app', branch: 'main' }, home: `/home/me/.fleetherd/iterate/${id}`, platform: 'web', direction: 'Better.' }, T0);

const used = (session: string, more: Partial<TurnUsage> = {}): TurnUsage => ({ session, tokens: { total: 15, input: 1, cacheRead: 2, cacheWrite: 4, output: 8 }, subagents: 0, ...more });

/** One of every field a state can have. */
function lived(): { it: Iteration; events: IterateEvent[] } {
  const proof = [{ file: '1/1/out.txt', name: 'out.txt', size: 3 }];
  const events: IterateEvent[] = [
    { type: 'settings', settings: { merge: 'paths', paths: ['src/lab'], only: ['src', 'a.ts'], setup: 'npm ci', checks: ['npm test'] }, roles: { worker: { follow: false, agent: 'cc', model: 'm', effort: 'high' } } },
    { type: 'opened', topics: { main: { channel: 'main', thread: 't1' }, worker: { channel: 'main' } } },
    { type: 'start' },
    { type: 'opened', topics: { pick: { channel: 'main', thread: 'p1' } }, n: 1 },
    { type: 'sent', gen: 2 },
    { type: 'used', role: 'pick', n: 1, used: used('m1', { opened: true, sessionCost: { amount: 0.5, currency: 'USD' } }) },
    { type: 'page', text: 'theirs' },
    { type: 'said', role: 'main', text: 'faster' },
    { type: 'said', role: 'worker', text: 'small icon' },
    { type: 'handIn', hand: { kind: 'ask', question: 'q?', options: ['a'], direction: 'New.' } },
    { type: 'handIn', hand: { kind: 'next', what: 'w', evidence: 'e', done: 'd', verify: 'v', touches: ['a.ts'] } },
    { type: 'ended', role: 'pick', end: { kind: 'done' }, page: { text: 'page', changed: true } },
    { type: 'begin', n: 1 },
    { type: 'prepared', gen: 3, base: 'b1' },
    { type: 'opened', topics: { worker: { channel: 'main', thread: 't2' }, reviewer: { channel: 'main', thread: 't3' } }, n: 1 },
    { type: 'sent', gen: 4 },
    { type: 'used', role: 'worker', n: 1, used: { session: 'w1', subagents: 1 } },
    { type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'c1', files: ['a.ts'] },
    { type: 'sent', gen: 5 },
    { type: 'handIn', hand: { kind: 'verdict', verdict: 'pass', reason: 'seen' }, evidence: proof },
    { type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'c1' },
    { type: 'merged', n: 1, gen: 6, result: { kind: 'blocked', note: 'dirty' } },
    { type: 'used', role: 'main', used: used('t1') },
    { type: 'carded', day: '2026-01-05' },
    { type: 'dismiss', ask: 1, agree: true },
    { type: 'clear' },
    { type: 'renewed', role: 'main' },
    { type: 'wrote', text: 'mine', by: 'main' },
    { type: 'renewed', role: 'reviewer' },
    // Jobs are being picked again, and one thing was not taken.
    { type: 'pick' },
    { type: 'opened', topics: { pick: { channel: 'main', thread: 'p2' } }, n: 2 },
    { type: 'sent', gen: 7 },
    { type: 'handIn', hand: { kind: 'ask', question: 'which?', options: [] } },
    { type: 'handIn', hand: { kind: 'next', what: 'another', evidence: 'e', done: 'd', verify: 'v' } },
    { type: 'handIn', hand: { kind: 'next', what: 'no good', evidence: 'e', done: 'd', verify: 'v' } },
    { type: 'handIn', hand: { kind: 'decline', n: 3, why: 'it is so already' } },
    { type: 'handIn', hand: { kind: 'none', looked: 'the footer' } },
    { type: 'used', role: 'pick', n: 2, used: used('m2', { opened: true }) },
    { type: 'ended', role: 'pick', end: { kind: 'done' }, wrong: ['missing: done'], took: ['#2 is queued'] },
  ];
  let it = fresh();
  for (const ev of events) it = reduce(it, ev, T0).it;
  return { it, events };
}

describe('IterateStore', () => {
  it('reads back what it wrote, for its owner only', () => {
    const dir = tmp();
    const store = new IterateStore(dir);
    const { it: state } = lived();
    expect(asVersion2(state)).toMatchObject({ phase: 'choose', shelf: [{ shelf: 'blocked', verdict: { evidence: [{ size: 3 }] } }], words: [{}, {}, {}] });
    expect(state).toMatchObject({ pageSeen: { main: 'mine', pick: 'page' }, chat: 'brief', mainSince: T0, gone: [{ role: 'worker' }, { role: 'pick', at: { thread: 'p1' }, n: 1 }] });
    expect(state.pick).toMatchObject({ topic: { thread: 'p2' }, jobs: [2, 3], crossed: 1, took: 'before', asked: true, looked: 'the footer', spent: { turns: 1 }, turn: { role: 'pick', kind: 'nudge', wrong: ['missing: done'], took: ['#2 is queued'] } });
    expect(asVersion2(state)).toMatchObject({
      spent: { since: T0, roles: { main: { turns: 3, costShort: true }, worker: { agents: 2, tokensShort: true } }, other: { turns: 1 } },
      sessions: [{ id: 'm1', cost: { amount: 0.5 } }, { id: 'w1', unsure: true }, { id: 't1' }, { id: 'm2' }],
      fresh: ['main', 'reviewer'],
      shelf: [{ picked: { cost: { USD: 0.5 } }, steps: [{ spent: { turns: 1 } }, { what: 'check' }, { what: 'merge', bad: 'blocked', why: 'dirty' }, { what: 'wait' }] }],
      recent: [{ picked: { turns: 1 }, topics: { pick: 'p1' }, steps: [{ what: 'work', spent: { agents: 2 } }, { what: 'check' }, { what: 'merge', bad: 'blocked' }, { what: 'wait' }] }],
    });
    // What an iteration does not have all at once.
    const rests: Iteration = { ...state, rest: { until: T0 + 9, why: 'none', at: T0 }, slow: { until: T0 + 5, at: T0 }, oldPage: 'here' };
    store.save(rests);
    expect(new IterateStore(dir).get('abc123')).toEqual(rests);
    store.save(state, state.recent);
    const again = new IterateStore(dir);
    expect(again.get('abc123')).toEqual(state);
    expect(again.records('abc123')).toEqual(state.recent);
    expect(again.problems).toEqual([]);
    for (const f of ['abc123.json', 'abc123/log.jsonl']) expect(fs.statSync(path.join(dir, f)).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).sort()).toEqual(['abc123', 'abc123.json']);
    // … and with that job over, its topics on their way off the list and its card still to be told.
    const taken: IterateEvent[] = [{ type: 'accept', n: 1 }, { type: 'merged', n: 1, result: { kind: 'landed', sha: 'm1' } }];
    const over = taken.reduce((it, ev) => reduce(it, ev, T0).it, state);
    expect(over).toMatchObject({ gone: [{ role: 'worker', at: { channel: 'main' } }, { role: 'pick', n: 1 }, { role: 'reviewer', n: 1 }, { role: 'worker', n: 1 }], over: [{ n: 1, outcome: 'landed', topics: { worker: 't2', reviewer: 't3', pick: 'p1' } }] });
    store.save(over, over.recent);
    const last = new IterateStore(dir);
    expect([last.get('abc123'), last.records('abc123').at(-1)?.topics]).toEqual([over, { worker: 't2', reviewer: 't3', pick: 'p1' }]);
  });

  it('reads the files of a version that counted nothing, whole, and counts from there on', () => {
    const dir = tmp();
    const counted = lived().it;
    const strip = <T extends { picked?: unknown }>({ picked: _picked, ...r }: T): Omit<T, 'picked'> => r;
    const { spent: _spent, sessions: _sessions, fresh: _fresh, turn: _turn, phase: _phase, ...rest } = asVersion2(counted);
    const old = {
      ...rest,
      v: 1,
      phase: 'rest',
      gen: counted.gens,
      fails: 0,
      round: { n: 1, at: T0 },
      shelf: rest.shelf.map((i) => ({ ...strip(i), steps: i.steps!.map(({ spent: _s, ...step }) => step) })),
      recent: counted.recent.map((r) => { const { steps: _steps, ...was } = strip(r); return was; }),
    } as OlderIteration;
    fs.mkdirSync(path.join(dir, 'abc123'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'abc123.json'), JSON.stringify(old));
    fs.writeFileSync(path.join(dir, 'abc123/log.jsonl'), `${old.recent.map((r) => JSON.stringify(r)).join('\n')}\n`);
    const store = new IterateStore(dir);
    expect(store.problems).toEqual([]);
    expect(asVersion2(store.get('abc123')!)).toEqual({ ...old, v: 2, gen: 0 });
    expect(store.records('abc123')).toEqual(old.recent);
    const out = reduce(store.get('abc123')!, { type: 'used', role: 'main', used: used('m9') }, T0 + 5);
    expect(out.it.spent).toMatchObject({ since: T0 + 5, roles: { main: { turns: 1, costShort: true } } });
    store.save(out.it, out.records);
    expect(new IterateStore(dir).get('abc123')).toEqual(out.it);
  });

  it('reads the file of a version that had two topics for every job: the one under way keeps them, and with none they go', () => {
    const dir = tmp();
    const two = { worker: { channel: 'main', thread: 't2' }, reviewer: { channel: 'main', thread: 't3' } };
    /** As that version wrote it. */
    const asBefore = (events: IterateEvent[]): Iteration | undefined => {
      fs.rmSync(path.join(dir, 'abc123.json.v1'), { force: true });
      const it = structuredClone(asVersion2([{ type: 'opened', topics: { main: { channel: 'main', thread: 't1' } } } as IterateEvent, ...events].reduce((s, ev) => reduce(s, ev, T0).it, fresh())));
      for (const i of [...it.shelf, ...(it.item ? [it.item] : [])]) {
        delete i.topics;
        delete i.steps;
      }
      fs.writeFileSync(path.join(dir, 'abc123.json'), JSON.stringify({ ...it, v: 1, topics: { ...it.topics, ...two } }));
      const store = new IterateStore(dir);
      expect(store.problems).toEqual([]);
      return store.get('abc123');
    };
    const work: IterateEvent[] = [
      { type: 'start' },
      { type: 'sent', gen: 2 },
      { type: 'handIn', hand: { kind: 'next', what: 'w', evidence: 'e', done: 'd', verify: 'v' } },
      { type: 'ended', role: 'pick', end: { kind: 'done' } },
      { type: 'begin', n: 1 },
      { type: 'prepared', gen: 3, base: 'b1' },
      { type: 'sent', gen: 4 },
    ];
    const check: IterateEvent[] = [...work, { type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'c1', files: ['a.ts'] }, { type: 'sent', gen: 5 }];
    const wait: IterateEvent[] = [
      ...check,
      { type: 'handIn', hand: { kind: 'verdict', verdict: 'pass', reason: 'seen' }, evidence: [{ file: '1/1/a', name: 'a', size: 1 }] },
      { type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'c1' },
      { type: 'merged', n: 1, gen: 6, result: { kind: 'ready' } },
    ];
    const main = { main: { channel: 'main', thread: 't1' } };
    const gone = [{ role: 'reviewer', at: two.reviewer }, { role: 'worker', at: two.worker }];

    const working = asBefore(work)!;
    expect(asVersion2(working)).toMatchObject({ topics: main, phase: 'work', item: { topics: two, fixed: true, steps: [{ what: 'work' }] } });
    expect(working).not.toHaveProperty('gone');
    // It ends like any other, and takes them along though it waits.
    const ends = (it: Iteration, events: IterateEvent[]): Iteration => events.reduce((s, ev) => reduce(s, ev, T0).it, it);
    expect(asVersion2(ends(working, wait.slice(work.length)))).toMatchObject({ gone, shelf: [{ n: 1 }], recent: [{ topics: { worker: 't2', reviewer: 't3' } }] });

    const checking = asBefore(check)!;
    expect(asVersion2(checking)).toMatchObject({ topics: main, phase: 'check', item: { topics: two, fixed: true, steps: [{ what: 'work', end: T0 }, { what: 'check', at: T0 }] } });
    expect(asVersion2(ends(checking, wait.slice(check.length)))).toMatchObject({ gone, shelf: [{ steps: [{ end: T0 }, { end: T0 }, { what: 'merge', end: T0 }, { what: 'wait', at: T0 }] }] });

    const waiting = asBefore(wait)!;
    expect(asVersion2(waiting)).toMatchObject({ topics: main, gone, shelf: [{ n: 1, shelf: 'waiting' }] });
    expect(waiting.topics).toEqual(main);
    expect([shelfOf(waiting)[0]!.topics, shelfOf(waiting)[0]!.steps]).toEqual([undefined, undefined]);
    // A second reading changes nothing more.
    new IterateStore(dir).save(waiting);
    expect(new IterateStore(dir).get('abc123')).toEqual(waiting);
  });

  it('sets a damaged file aside, says why, and loads the others', () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = tmp();
    const store = new IterateStore(dir);
    for (const id of ['aaaaaa', 'bbbbbb', 'cccccc', 'dddddd']) store.save(fresh(id));
    fs.writeFileSync(path.join(dir, 'aaaaaa.json'), '{"v": 1, "id"');
    const b = JSON.parse(fs.readFileSync(path.join(dir, 'bbbbbb.json'), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(dir, 'bbbbbb.json'), JSON.stringify({ ...b, status: 'dance' }));
    fs.renameSync(path.join(dir, 'cccccc.json'), path.join(dir, 'eeeeee.json'));
    const again = new IterateStore(dir, () => 42);
    expect(again.list().map((i) => i.id)).toEqual(['dddddd']);
    expect(again.problems).toHaveLength(3);
    expect(again.problems.join('\n')).toMatch(/aaaaaa\.json is damaged[\s\S]*bbbbbb\.json is damaged.*status[\s\S]*eeeeee\.json is damaged.*cccccc/);
    expect(said).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(path.join(dir, 'aaaaaa.json.damaged-42'))).toBe(true);
    expect(again.free('aaaaaa'), 'its log is still there').toBe(false);
  });

  it('writes a version that the ones before this take for newer, and reads theirs', () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = tmp();
    const { it: state } = lived();
    const file = path.join(dir, 'abc123.json');
    const onDisk = (): Record<string, unknown> => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    new IterateStore(dir).save(state);
    // Up to 3.113.0 a file is left where it is when `v` is over 1, and set aside as damaged for a value like `wait`.
    expect(onDisk()).toMatchObject({ v: 7, entries: [{ state: 'waiting', steps: [{}, {}, { bad: 'blocked' }, { what: 'wait' }] }, { state: 'queued' }] });
    for (const v of [1, 2]) {
      fs.writeFileSync(file, JSON.stringify({ ...asVersion2(state), v, turn: undefined }));
      expect(new IterateStore(dir).get('abc123')!.entries).toEqual([expect.objectContaining({ n: 1, state: 'waiting', shelf: 'blocked', steps: shelfOf(state)[0]!.steps })]);
      expect(onDisk().v).toBe(7);
    }
    // Version 5 and 6 files load cleanly and upgrade to version 7.
    for (const v of [5, 6]) {
      fs.writeFileSync(file, JSON.stringify({ ...state, v }));
      expect(new IterateStore(dir).get('abc123')).toEqual({ ...state, v: 7 });
      expect(onDisk().v).toBe(7);
    }
    expect(said).not.toHaveBeenCalled();
    // So is one of a version after this, whatever is in it.
    const text = JSON.stringify({ ...onDisk(), v: 8, phase: 'dance' });
    fs.writeFileSync(file, text);
    expect(new IterateStore(dir).problems[0]).toContain('newer version');
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });

  it('reads back a pause for the command that runs once work is in, which no version before this knows', () => {
    const dir = tmp();
    const it = { ...reduce(fresh(), { type: 'start' }, T0).it, status: 'paused' as const, pause: { why: 'after' as const, note: 'exit 1', at: T0 } };
    new IterateStore(dir).save(it);
    expect(new IterateStore(dir).get('abc123')).toEqual(it);
    const over = { ...it, pause: { ...it.pause, over: { why: 'foreign' as const, note: 'abc1234 sneaked in', at: T0 } } };
    new IterateStore(dir).save(over);
    expect(new IterateStore(dir).get('abc123')).toEqual(over);
  });

  it('round-trips quota-limit wait metadata and quota pause reason', () => {
    const dir = tmp();
    let it = reduce(fresh(), { type: 'start' }, T0).it;
    it = reduce(it, { type: 'add', job: { what: 'First', evidence: 'e', done: 'd', verify: 'v' } }, T0).it;
    it = reduce(it, { type: 'begin', n: 1 }, T0).it;
    it = reduce(it, { type: 'prepared', gen: it.lines[0]!.gen, base: 'aaa111' }, T0).it;
    it = reduce(it, { type: 'sent', gen: it.lines[0]!.gen, at: T0 }, T0).it;
    it = reduce(it, { type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'quota', limit: true } }, T0).it;
    new IterateStore(dir).save(it);
    expect(new IterateStore(dir).get('abc123')).toEqual(it);
    const paused = { ...it, status: 'paused' as const, pause: { why: 'quota' as const, note: 'out of credits', at: T0 } };
    new IterateStore(dir).save(paused);
    expect(new IterateStore(dir).get('abc123')).toEqual(paused);
  });

  it('says whether a state is on the disk, for what may never be done twice', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = tmp();
    const store = new IterateStore(dir);
    store.save(fresh());
    const synced = vi.spyOn(fs, 'fsyncSync');
    expect([store.holds('abc123'), synced.mock.calls.length]).toEqual([true, 2]);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('no space left');
    });
    store.save({ ...fresh(), name: 'later' });
    expect(store.holds('abc123')).toBe(false);
    store.save({ ...fresh(), name: 'later' });
    expect(store.holds('abc123')).toBe(true);
    synced.mockImplementationOnce(() => {
      throw new Error('input/output error');
    });
    expect(store.holds('abc123')).toBe(false);
  });

  it('leaves the file of a newer version where it is', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = tmp();
    new IterateStore(dir).save(fresh());
    const file = path.join(dir, 'abc123.json');
    const text = JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), later: true });
    fs.writeFileSync(file, text);
    const again = new IterateStore(dir);
    expect(again.list()).toEqual([]);
    expect(again.problems[0]).toContain('newer version');
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });

  it('keeps one record a key, the last one written, and skips a line cut off by a crash', () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = tmp();
    const store = new IterateStore(dir);
    const it1 = fresh();
    store.save(it1, [{ key: '1', at: 1, outcome: 'waiting', title: 'a' }, { key: 'r2', at: 2, outcome: 'none', title: 'b' }]);
    store.save(it1, [{ key: '1', at: 3, outcome: 'landed', title: 'a', landed: 'm1' }]);
    fs.appendFileSync(path.join(dir, 'abc123', 'log.jsonl'), '{"key":"9","at":');
    const again = new IterateStore(dir);
    again.save(it1, [{ key: '4', at: 4, outcome: 'empty', title: 'c' }]);
    const keys = (s: IterateStore): string[] => s.records('abc123').map((r) => `${r.key} ${r.outcome}`);
    expect(keys(again)).toEqual(['r2 none', '1 landed', '4 empty']);
    expect(keys(new IterateStore(dir))).toEqual(['r2 none', '1 landed', '4 empty']);
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('skipped 1 line'));
  });

  it('has the whole of a job in the log alone, also when its record is written again from the short one in the state', () => {
    const dir = tmp();
    const store = new IterateStore(dir);
    const reason = `cut off ${'and more '.repeat(900)}end of it`;
    const at = (n: number): number => T0 + n * 60_000;
    const events: IterateEvent[] = [
      { type: 'start' },
      { type: 'sent', gen: 2 },
      { type: 'handIn', hand: { kind: 'next', what: 'w', evidence: 'e', done: 'd', verify: 'only the check knows' } },
      { type: 'ended', role: 'pick', end: { kind: 'done' } },
      { type: 'begin', n: 1 },
      { type: 'prepared', gen: 3, base: 'b1' },
      { type: 'sent', gen: 4 },
      { type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'c1', files: ['a.ts'] },
      { type: 'sent', gen: 5 },
      { type: 'handIn', hand: { kind: 'verdict', verdict: 'redo', reason } },
      { type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'c1' },
      { type: 'sent', gen: 6 },
      { type: 'skip', reason },
    ];
    let it = fresh();
    events.forEach((ev, i) => {
      const out = reduce(it, ev, at(i));
      store.save((it = out.it), out.records);
    });
    const asked = { what: 'w', evidence: 'e', done: 'd', verify: 'only the check knows' };
    const steps = [{ what: 'work', at: at(6), end: at(7) }, { what: 'check', at: at(8), end: at(10), bad: 'redo', why: reason }, { what: 'work', at: at(11), end: at(12), bad: 'cut' }];
    const whole = { key: '1', outcome: 'skipped', asked, note: reason, steps };
    expect(new IterateStore(dir).records('abc123')).toMatchObject([whole]);
    const file = path.join(dir, 'abc123.json');
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/end of it"[^]*"over"|only the check knows/);
    // The turn that was stopped tells of what it used, in the next process.
    const next = new IterateStore(dir);
    const out = reduce(next.get('abc123')!, { type: 'used', role: 'worker', n: 1, used: used('w1', { opened: true }) }, at(20));
    next.save(out.it, out.records);
    whole.steps[2] = { ...whole.steps[2]!, spent: { turns: 1 } } as never;
    for (const s of [next, new IterateStore(dir)]) {
      expect(s.records('abc123')).toMatchObject([whole]);
      expect(s.record('abc123', '1')).toMatchObject(whole);
      expect(s.record('abc123', '2')).toBeUndefined();
    }
    expect(JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')).recent)).not.toContain('end of it');
  });

  it('keeps the standing rules, and the records of a job nobody had to change anything for and of one that was ruled out', () => {
    const dir = tmp();
    const store = new IterateStore(dir);
    const it = reduce(fresh(), { type: 'settings', settings: { rules: { work: 'Run the tests.', check: 'Try 390 px.' } } }, T0).it;
    const records = (['unneeded', 'declined'] as const).map((outcome, i) => ({ key: String(i + 1), at: T0, outcome, title: 't', note: 'It is so already.' }));
    store.save(it, records);
    const again = new IterateStore(dir);
    expect(again.problems).toEqual([]);
    expect(again.get('abc123')!.settings.rules).toEqual({ work: 'Run the tests.', check: 'Try 390 px.' });
    expect(again.records('abc123')).toEqual(records);
  });

  it('reads the records of a version that did not keep the whole of a job, beside those of this one', () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = tmp();
    const spent = { turns: 1, agents: 1 };
    const old = [
      { key: '1', at: 1, outcome: 'landed', title: 'a', note: 'n', commit: 'c', landed: 'm', sentBack: 1, evidence: [{ file: '1/1/a', name: 'a', size: 1 }], topics: { worker: 't' } },
      { key: '2', at: 2, outcome: 'waiting', title: 'b', picked: spent, steps: [{ what: 'work', spent }, { what: 'check' }] },
    ];
    const now = { key: '3', at: 3, outcome: 'refused', title: 'c', note: 'n', noteMore: 5, asked: { what: 'w', evidence: 'e', done: 'd', verify: 'v', added: ['x'] }, steps: [{ what: 'check', at: 1, end: 2, bad: 'redo', why: 'y', whyMore: 7 }, { what: 'merge', at: 2, end: 3, bad: 'blocked', why: 'z' }, { what: 'wait', at: 3, end: 4 }] };
    fs.mkdirSync(path.join(dir, 'abc123'));
    fs.writeFileSync(path.join(dir, 'abc123/log.jsonl'), [...old, now].map((r) => `${JSON.stringify(r)}\n`).join(''));
    const store = new IterateStore(dir);
    expect(store.records('abc123')).toEqual([...old, now]);
    // One of those written again has no more than it had.
    store.save(fresh(), [{ ...old[1]!, outcome: 'landed' } as never]);
    expect(new IterateStore(dir).record('abc123', '2')).toEqual({ ...old[1], outcome: 'landed' });
    expect(warned).not.toHaveBeenCalled();
  });

  it('keeps in the log what a job changed, up to 200 files, also when its record is written again from the short one', () => {
    const dir = tmp();
    const store = new IterateStore(dir);
    const files = Array.from({ length: 203 }, (_, i) => `src/${i}.ts`);
    const events: IterateEvent[] = [
      { type: 'start' },
      { type: 'sent', gen: 2 },
      { type: 'handIn', hand: { kind: 'next', what: 'w', evidence: 'e', done: 'd', verify: 'v' } },
      { type: 'ended', role: 'pick', end: { kind: 'done' } },
      { type: 'begin', n: 1 },
      { type: 'prepared', gen: 3, base: 'b1' },
      { type: 'sent', gen: 4 },
      { type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'c1', files },
      { type: 'skip' },
      { type: 'used', role: 'worker', n: 1, used: used('w1', { opened: true }) },
    ];
    let it = fresh();
    for (const ev of events) {
      const out = reduce(it, ev, T0);
      store.save((it = out.it), out.records);
    }
    const record = new IterateStore(dir).record('abc123', '1')!;
    expect(record).toMatchObject({ files: files.slice(0, 200), filesMore: 3, steps: [{ spent: { turns: 1 } }, {}] });
    expect(it.recent[0]).not.toHaveProperty('files');
    expect(it.recent[0]).not.toHaveProperty('filesMore');
  });

  it('reads back the record of a picking that brought several jobs, and theirs, which name its conversation', () => {
    const dir = tmp();
    const records = [
      { key: 'r3', at: 1, outcome: 'picked' as const, title: '#4, #5', picked: { turns: 1, agents: 1 }, topics: { pick: 't9' } },
      { key: '4', at: 2, outcome: 'landed' as const, title: 'a', files: ['a.ts'], topics: { pick: 't9', worker: 't1', reviewer: 't2' } },
    ];
    new IterateStore(dir).save({ ...fresh(), recent: records }, records);
    const again = new IterateStore(dir);
    expect([again.problems, again.get('abc123')!.recent, again.records('abc123')]).toEqual([[], records, records]);
  });

  it('forgets an iteration with its log, and what is kept of its older file', () => {
    const dir = tmp();
    for (const v of [1, 2, 3]) fs.writeFileSync(path.join(dir, `abc123.json.v${v}`), '{}');
    const store = new IterateStore(dir);
    store.keepPage('abc123', 'before');
    store.save(fresh(), [{ key: '1', at: 1, outcome: 'empty', title: 'a' }]);
    store.remove('abc123');
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(store.free('abc123')).toBe(true);
    expect(store.free('nope')).toBe(false);
  });
});

/** States as gateways of those versions left them in a round with scripted agents, whole: only the paths are other ones. */
interface Sample<S = OlderIteration> {
  by: string;
  when: string;
  state: S;
}
const samplesOf = <S>(v: number): Array<Sample<S>> =>
  fs
    .readFileSync(new URL(`fixtures/iterate-states-v${v}.jsonl`, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Sample<S>);
const samples = [1, 2].flatMap((v) => samplesOf<OlderIteration>(v));
const sampled = (when: string, v = 2): OlderIteration => samples.find((s) => s.when === when && s.state.v === v)!.state;

/** What is due in it: the step, whose job it is, how often it went wrong. */
const due = (it: Iteration, facts = {}): string => {
  const steps = stepsOf(it, facts, it.updatedAt + 24 * 60 * 60_000);
  const job = jobOf(it);
  // Beside a job others are picked, in every one of them.
  const step = job && steps.main.do === 'wait' ? steps.line : firstOf(steps);
  const nudge = (['main', 'pick', 'worker', 'reviewer'] as const).flatMap((desk) => turnOf(it, desk)?.nudge ?? []);
  const what = step.do === 'send' ? `send ${step.role} ${step.kind}${step.fresh ? ' fresh' : ''}` : step.do === 'wait' ? `wait for ${step.why}${step.role ? ` ${step.role}` : ''}` : step.do;
  return `${phaseOf(it)}${job ? ` #${job.n}` : ''}: ${what}${nudge.length ? ` ${nudge.join()}` : ''}`;
};

describe('a state of an older version', () => {
  const file = (dir: string, id: string): string => path.join(dir, `${id}.json`);
  const text = (state: unknown): string => `${JSON.stringify(state, null, 2)}\n`;
  const put = (dir: string, state: OlderIteration | LastIteration): string => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file(dir, state.id), text(state), { mode: 0o600 });
    return file(dir, state.id);
  };
  const quiet = (): void => void vi.spyOn(console, 'log').mockImplementation(() => {});

  /** What was going on, what is due once it is read, and what is on the list. */
  const found: Array<[by: string, when: string, due: string, list: string]> = [
    ['3.109.0', 'picking', 'rest: pick', ''],
    ['3.109.0', 'preparing', 'prepare #1: prepare', '1 doing'],
    ['3.109.0', 'at work', 'work #1: wait for turn worker', '1 doing'],
    ['3.109.0', 'under check', 'check #1: wait for turn reviewer', '1 doing'],
    ['3.109.0', 'merging', 'merge #1: merge', '1 doing'],
    ['3.109.0', 'one waits', 'rest: pick', '1 waiting'],
    ['3.109.0', 'back at one that collided', 'work #2: wait for turn worker', '3 blocked, 4 waiting, 2 doing'],
    ['3.109.0', 'ended', 'rest: wait for ended', '3 blocked, 4 waiting'],
    ['3.113.0', 'at work', 'work #1: wait for turn worker', '1 doing'],
    ['3.113.0', 'under check', 'check #1: wait for turn reviewer', '1 doing'],
    ['3.113.0', 'one waits', 'rest: pick', '1 waiting'],
    ['3.115.0', 'drafting', 'choose: wait for turn main', ''],
    ['3.115.0', 'drafted', 'choose: wait for draft', ''],
    ['3.115.0', 'picking, not asked yet', 'rest: pick', ''],
    ['3.115.0', 'picked, its turn not over', 'rest: pick', ''],
    ['3.115.0', 'preparing', 'prepare #1: prepare', '1 doing'],
    ['3.115.0', 'at work', 'work #1: wait for turn worker', '1 doing'],
    ['3.115.0', 'judged, its turn not over', 'check #1: wait for turn reviewer', '1 doing'],
    ['3.115.0', 'sent back', 'work #1: wait for turn worker', '1 doing'],
    ['3.115.0', 'merging', 'merge #1: merge', '1 doing'],
    ['3.115.0', 'paused while it is told', 'rest: wait for paused', '1 waiting, 2 waiting'],
    ['3.115.0', 'one taken', 'rest: pick', '2 waiting, 3 accepted'],
    ['3.115.0', 'broke off, with one to be cleared', 'work #4: clear broke', '2 rework, 3 blocked, 4 doing'],
    ['3.115.0', 'back at one that collided', 'work #2: wait for turn worker', '3 blocked, 4 waiting, 2 doing'],
    ['3.115.0', 'at rest, asked something', 'rest: pick', '3 blocked, 4 waiting'],
    ['3.115.0', 'ended', 'rest: wait for ended', '3 blocked, 4 waiting'],
  ];

  it('is among the ones tried here for every sample there is', () => {
    expect(found.map(([by, when]) => `${by} ${when}`)).toEqual(samples.map((s) => `${s.by} ${s.when}`));
  });

  it.each(found)('of %s, %s: is read whole, with its job where it was, and kept as it was', (by, when, next, list) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = tmp();
    const was = samples.find((s) => s.by === by && s.when === when)!.state;
    const at = put(dir, was);
    const store = new IterateStore(dir);
    expect(store.problems).toEqual([]);
    const it = store.get(was.id)!;
    expect(due(it)).toBe(next);
    expect(it.entries.map((e) => `${e.n} ${e.shelf ?? e.state}`).join(', ')).toBe(list);

    // Nothing of it is lost. The two topics every job had once are with the one under way, or on their way out.
    const { topics, gone, item, round, ...rest } = asVersion2(it);
    const { v: _v, topics: before, gone: _gone, item: held, round: { n, at: began }, told: _told, clear, ...all } = was;
    const job = jobOf(it);
    // What the main agent was at is done over by whoever picks next: nothing of that is asked of it any more.
    const mains = job || was.status === 'draft' ? {} : { phase: 'rest', turn: undefined, gen: 0, fails: 0, notBefore: undefined };
    expect({ ...rest, ...mains }).toEqual({ ...all, v: 2, ...mains, ...(rest.pageSeen !== undefined ? { pageSeen: was.pageSeen } : {}) });
    expect(round).toEqual({ n, at: began });
    expect([it.pick, it.oldPage, it.round.items]).toEqual([undefined, 'here', was.items]);
    expect(it.chat).toBe(was.status === 'draft' ? undefined : clear ? 'clear' : 'brief');
    const { worker, reviewer } = before;
    expect(topics).toEqual({ main: before.main });
    if (!worker) expect([item, gone]).toEqual([held, was.gone]);
    else if (held) {
      expect(item).toEqual({ ...held, topics: { worker, reviewer }, fixed: true, steps: item!.steps });
      expect([item!.steps!.map((s) => s.what).join(), gone]).toEqual([['prepare', 'work'].includes(was.phase) ? 'work' : 'work,check', undefined]);
    } else expect(gone).toEqual([{ role: 'reviewer', at: reviewer }, { role: 'worker', at: worker }]);

    // One line at most, with what its job is owed, and nothing of that beside it.
    expect(it.lines).toEqual(job ? [lineOf(it, job.n)] : []);
    const drafts = was.status === 'draft';
    expect([it.turn, it.fails, it.notBefore, it.gen]).toEqual([drafts ? was.turn : undefined, 0, undefined, drafts ? was.gen : 0]);
    // The number that was the whole iteration's is the one's that something is asked of, and the next is above it.
    expect([it.gens, it.lines[0]?.gen]).toEqual([was.gen, job ? was.gen : undefined]);
    for (const e of it.entries) expect([e.source, e.at <= was.updatedAt && e.at >= was.createdAt]).toEqual(['main', true]);

    // On disk: this version's, and beside it the other as it was, byte for byte.
    expect(JSON.parse(fs.readFileSync(at, 'utf8'))).toEqual(it);
    expect(fs.readFileSync(`${at}.v${was.v}`, 'utf8')).toBe(text(was));
    for (const f of [at, `${at}.v${was.v}`]) expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(log.mock.calls.flat()).toEqual([expect.stringMatching(`is of version ${was.v} and is written as version 7 .* kept as ${was.id}.json.v${was.v}$`)]);
    // Read again it is this version's like any other.
    const files = fs.readdirSync(dir).sort();
    expect(new IterateStore(dir).get(was.id)).toEqual(it);
    expect([fs.readdirSync(dir).sort(), log.mock.calls.length]).toEqual([files, 1]);
  });

  /** … the same of versions 3 and 4, which are as this one but for what came later: nothing of them may change. Both were sampled in the same round. */
  const last: Array<[when: string, due: string, list: string]> = [
    ['drafting', 'choose: wait for turn main', ''],
    ['drafted', 'choose: wait for draft', ''],
    ['picking', 'choose: wait for turn pick', ''],
    ['one picked, others still being picked', 'choose: begin', '1 queued'],
    ['preparing', 'prepare #1: prepare', '1 doing'],
    ['at work', 'work #1: wait for turn worker', '1 doing'],
    ['under check, whoever picks reminded', 'check #1: wait for turn reviewer result', '1 doing'],
    ['sent back', 'work #1: wait for turn worker', '1 doing, 2 queued'],
    ['judged, its turn not over', 'check #1: wait for turn reviewer', '1 doing, 2 queued, 3 queued'],
    ['merging', 'merge #1: merge', '1 doing, 2 queued, 3 queued'],
    ['paused, with a sentence on the list', 'prepare #3: wait for paused', '1 waiting, 4 queued, 2 waiting, 3 doing, 5 rough'],
    ['one taken', 'work #4: wait for turn worker', '1 accepted, 2 waiting, 5 rough, 6 candidate, 3 waiting, 4 doing'],
    ['blocked, one hangs', 'work #4: wait for turn worker', '2 waiting, 5 rough, 6 candidate, 3 blocked, 4 doing'],
    ['collided, to be cleared', 'work #4: clear', '2 rework, 5 rough, 6 candidate, 3 blocked, 4 doing'],
    ['broke off', 'work #4: send worker nudge broke', '2 rework, 5 rough, 6 candidate, 3 blocked, 4 doing'],
    ['back at one that collided', 'work #2: wait for turn worker', '5 rough, 6 candidate, 3 blocked, 4 waiting, 2 doing'],
    ['at rest, spoken to', 'rest: pick', '5 rough, 6 candidate, 3 blocked, 4 waiting'],
    ['ended', 'rest: wait for ended', '5 rough, 6 candidate, 3 blocked, 4 waiting'],
    ['taken over from version 2, its page not boiled down yet', 'rest: pick', '2 waiting, 3 accepted'],
  ];
  const lasts = samplesOf<LastIteration>(3);
  const fourths = samplesOf<LastIteration>(4);

  it('is among the ones tried here for every sample of versions 3 and 4', () => {
    expect(last.map(([when]) => when)).toEqual(lasts.map((s) => s.when));
    expect(last.map(([when]) => when).slice(0, -1)).toEqual(fourths.map((s) => s.when));
  });

  it.each([...last.map((l) => [3, ...l] as const), ...last.slice(0, -1).map(([when, next, list]) => [4, when, next, when === 'one taken' ? '2 waiting, 5 rough, 6 candidate, 3 accepted, 4 doing' : list] as const)])('of version %i, %s: is the same one, and kept as it was', (v, when, next, list) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = tmp();
    const was = (v === 3 ? lasts : fourths).find((s) => s.when === when)!.state;
    const at = put(dir, was);
    const store = new IterateStore(dir);
    expect(store.problems).toEqual([]);
    const it = store.get(was.id)!;
    expect(it).toEqual({ ...was, v: 7 });
    expect([due(it), it.entries.map((e) => `${e.n} ${e.shelf ?? e.state}`).join(', ')]).toEqual([next, list]);
    expect(JSON.parse(fs.readFileSync(at, 'utf8'))).toEqual(it);
    expect(fs.readFileSync(`${at}.v${v}`, 'utf8')).toBe(text(was));
    for (const f of [at, `${at}.v${v}`]) expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    // The page it has is not the status page of before there was a list, which was kept when that was taken over.
    expect(fs.existsSync(path.join(dir, was.id, 'page-before-list.md'))).toBe(false);
    expect(log.mock.calls.flat()).toEqual([expect.stringMatching(`is of version ${v} and is written as version 7 .* kept as ${was.id}.json.v${v}$`)]);
    expect(new IterateStore(dir).get(was.id)).toEqual(it);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('is kept once: what is there from the first time is not written over', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = tmp();
    const at = put(dir, sampled('at work'));
    new IterateStore(dir);
    const first = fs.readFileSync(`${at}.v2`, 'utf8');
    // Somebody went back with it, and that version went on.
    const later = { ...sampled('at work'), name: 'later' };
    put(dir, later);
    expect(new IterateStore(dir).get(later.id)!.name).toBe('later');
    expect(fs.readFileSync(`${at}.v2`, 'utf8')).toBe(first);
    expect(log.mock.lastCall![0]).toContain(`the file as it was is not kept, ${later.id}.json.v2 is from the first time`);
    // A file of the version before that has a copy of its own.
    put(dir, { ...later, v: 1 });
    new IterateStore(dir);
    // … and so does one that was taken over twice.
    const third = lasts.find((s) => s.when === 'at work')!.state;
    put(dir, { ...third, id: later.id });
    new IterateStore(dir);
    expect(fs.readdirSync(dir).filter((f) => f.includes('.json')).sort()).toEqual([`${later.id}.json`, ...[1, 2, 3].map((v) => `${later.id}.json.v${v}`)]);
    expect(fs.readFileSync(`${at}.v2`, 'utf8')).toBe(first);
  });

  it('is read again from the start when the gateway went away in the middle, wherever that was', () => {
    quiet();
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const was = sampled('broke off, with one to be cleared');
    const whole = ((): Iteration => {
      const dir = tmp();
      put(dir, was);
      return new IterateStore(dir).get(was.id)!;
    })();
    /** Nothing gets on the disk any more from the `n`th file on that is put in its place. */
    const cutAt = (n: number): string => {
      const dir = tmp();
      const at = put(dir, was);
      const rename = fs.renameSync;
      let seen = 0;
      const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (++seen >= n) throw new Error('the power is gone');
        rename(from, to);
      });
      new IterateStore(dir);
      spy.mockRestore();
      // Whatever it left, the file is one version or the other, whole.
      expect(fs.readFileSync(at, 'utf8')).toBe(text(was));
      return at;
    };
    // The state as it was, its page, and the state as it is.
    for (const [n, kept] of [[1, false], [2, true], [3, true]] as const) {
      const at = cutAt(n);
      expect(fs.existsSync(`${at}.v2`), `cut at ${n}`).toBe(kept);
      const again = new IterateStore(path.dirname(at));
      expect([again.problems, again.get(was.id)]).toEqual([[], whole]);
      expect(fs.readFileSync(`${at}.v2`, 'utf8')).toBe(text(was));
      expect(JSON.parse(fs.readFileSync(at, 'utf8'))).toEqual(whole);
      expect(fs.readdirSync(path.dirname(at)).sort()).toEqual([was.id, `${was.id}.json`, `${was.id}.json.v2`]);
      expect(fs.readFileSync(path.join(path.dirname(at), was.id, 'page-before-list.md'), 'utf8')).toBe(was.page!.text);
    }
    expect(said).toHaveBeenCalled();
  });

  it('is left as it is, and said so, when no copy of it can be kept', () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = tmp();
    const was = sampled('at work');
    const at = put(dir, was);
    const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      throw new Error('no space left');
    });
    const store = new IterateStore(dir);
    spy.mockRestore();
    expect([store.list(), store.free(was.id)]).toEqual([[], false]);
    expect(store.problems).toEqual([expect.stringMatching(/is of version 2 and is left as it is.*no space left/)]);
    expect(fs.readFileSync(at, 'utf8')).toBe(text(was));
    expect(said).toHaveBeenCalledTimes(1);
    expect(new IterateStore(dir).get(was.id)).toMatchObject({ v: 7 });
    // Nor is one of version 3 written over without a copy.
    const third = put(dir, { ...lasts[0]!.state, id: 'aaaaaa' });
    const full = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      throw new Error('no space left');
    });
    const without = new IterateStore(dir);
    full.mockRestore();
    expect([without.get('aaaaaa'), without.problems]).toEqual([undefined, [expect.stringMatching(/aaaaaa\.json is of version 3 and is left as it is/)]]);
    expect(JSON.parse(fs.readFileSync(third, 'utf8'))).toMatchObject({ v: 3 });
  });

  it('is set aside when it is damaged, like one of this version, and never made into anything', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = tmp();
    const at = put(dir, { ...sampled('at work'), phase: 'dance' as never });
    expect(new IterateStore(dir, () => 42).problems[0]).toMatch(/is damaged.*phase/);
    expect(fs.readdirSync(dir)).toEqual([`${path.basename(at)}.damaged-42`]);
    // Version 3 has no such reason to pause: a file that says so was never written by it.
    const third = put(dir, { ...lasts[0]!.state, status: 'paused', pause: { why: 'after' as never, at: 1 } });
    expect(new IterateStore(dir, () => 43).problems[0]).toMatch(/is damaged.*pause/);
    // Nor a project without a branch before version 5.
    const fourth = put(dir, { ...fourths[0]!.state, id: 'bbbbbb', project: { host: 'local', dir: '/srv/app' } as never });
    expect(new IterateStore(dir, () => 44).problems[0]).toMatch(/is damaged.*branch/);
    expect(fs.readdirSync(dir).sort()).toEqual([at, third, fourth].map((f, i) => `${path.basename(f)}.damaged-${42 + i}`).sort());
  });
});

describe('what the main agent was at in a state of before', () => {
  const load = (change: (was: OlderIteration) => OlderIteration): { it: Iteration; page: string | undefined } => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = tmp();
    const was = change(structuredClone(sampled('picking, not asked yet')));
    fs.writeFileSync(path.join(dir, `${was.id}.json`), JSON.stringify(was));
    const kept = path.join(dir, was.id, 'page-before-list.md');
    const store = new IterateStore(dir);
    expect(store.problems).toEqual([]);
    return { it: store.get(was.id)!, page: fs.existsSync(kept) ? fs.readFileSync(kept, 'utf8') : undefined };
  };
  const spent = { turns: 1, agents: 1, tokensShort: true as const, costShort: true as const };
  const counted = (was: OlderIteration): OlderIteration => ({ ...was, spent: { since: 1, roles: { main: spent } } });
  const NEXT = { kind: 'next' as const, what: 'Keep the tab\nand its place', evidence: 'e', done: 'd', verify: 'v' };

  it('is on the list when it had handed a job in, with what picking it took', () => {
    const { it } = load((was) => counted({ ...was, items: 4, round: { ...was.round, result: NEXT, spent } }));
    expect(it).toMatchObject({ items: 5, entries: [{ n: 5, title: 'Keep the tab', state: 'queued', source: 'main', verify: 'v', picked: spent }], spent: { roles: { main: spent } } });
    expect(it.spent).not.toHaveProperty('other');
    expect(due(it)).toBe('rest: begin');
  });

  it('is waited out when it had found nothing or the last jobs came to nothing, and what it had taken stays counted', () => {
    const { it } = load((was) => counted({ ...was, nones: 1, round: { ...was.round, result: { kind: 'none', looked: 'x' }, spent } }));
    expect(it).toMatchObject({ nones: 2, rest: { why: 'none', until: it.round.at + 2 * 60 * 60_000 }, spent: { other: spent } });
    const rests = (why: 'none' | 'trouble' | 'fruitless' | 'quiet'): Iteration => load((was) => ({ ...was, phase: 'rest', turn: undefined, rest: { until: 9, why, at: 5, full: true } })).it;
    expect(rests('none').rest).toEqual({ until: 9, why: 'none', at: 5 });
    expect([rests('fruitless').rest, rests('fruitless').slow]).toEqual([undefined, { until: 9, at: 5 }]);
    expect([rests('quiet').rest, rests('quiet').slow]).toEqual([undefined, undefined]);
  });

  it('is dropped when it was being told of a result or asked for its page: the page is kept, whole, for the next picking', () => {
    for (const kind of ['result', 'page'] as const) {
      const { it, page } = load((was) => ({ ...was, phase: 'wrap', told: '3', fails: 2, turn: { role: 'main', kind, sent: true, at: 5, nudges: 1 }, page: { text: '# Next\n1. the search', at: 5 }, pageSeen: 'older' }));
      expect([due(it), it.turn, it.fails]).toEqual(['rest: pick', undefined, 0]);
      expect([page, it.oldPage, it.pageSeen]).toEqual(['# Next\n1. the search', 'here', { main: 'older' }]);
    }
    expect(load((was) => ({ ...was, page: undefined })).page).toBeUndefined();
  });
});

describe('a job that nobody works on yet', () => {
  const entry = (n: number, more: Partial<IterateEntry> & Pick<IterateEntry, 'state' | 'source'>): IterateEntry => ({ n, title: `Job ${n}`, at: T0 + n, checks: 0, sentBack: 0, conflicts: 0, rechecks: 0, ...more });
  const list: IterateEntry[] = [
    entry(7, { state: 'candidate', source: 'check', words: 'the footer is a pixel off' }),
    entry(8, { state: 'rough', source: 'person', words: 'faster, please\nthe list' }),
    entry(9, { state: 'queued', source: 'routine', what: 'w', evidence: 'e', done: 'd', verify: 'v', touches: ['src/a.ts', 'docs/'], notBefore: T0 + 5, placed: true }),
  ];

  it('is kept as it stands, whatever else is on the list', () => {
    const dir = tmp();
    const { it: state } = lived();
    const it = { ...state, entries: [...state.entries, ...list] };
    new IterateStore(dir).save(it);
    const again = new IterateStore(dir);
    expect(again.problems).toEqual([]);
    expect(again.get('abc123')).toEqual(it);
    expect(again.get('abc123')!.entries.slice(-3)).toEqual(list);
  });

  it('has no card, and is on the list of whoever picks', () => {
    for (const when of ['at work', 'at rest, asked something']) {
      const dir = tmp();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      put(dir, sampled(when));
      const it = new IterateStore(dir).list()[0]!;
      const more = { ...it, entries: [...it.entries, ...list] };
      const seen = (s: Iteration): unknown => [jobCards(s, 'en'), waitingItems(s).length, shelfOf(s).length];
      expect(seen(more), when).toEqual(seen(it));
      const text = pickMessage(pickContext(more, { locale: 'en', tz: 'UTC', facts: { now: T0, free: false, paused: false, isDoc: () => false }, records: [] }));
      for (const part of ['- #7 Job 7\n  the footer is a pixel off', '- #8 Job 8 (from the person)', '- #9 Job 9 (from a routine; changes src/a.ts, docs/']) expect(text).toContain(part);
    }
  });
  const put = (dir: string, state: OlderIteration): void => fs.writeFileSync(path.join(dir, `${state.id}.json`), JSON.stringify(state));
});

describe('daily token budget persistence', () => {
  it('round-trips dailyTokenBudget and spent.daily across store reload', () => {
    const dir = tmp();
    const { it: state } = lived();
    const it: Iteration = {
      ...state,
      settings: { ...state.settings, dailyTokenBudget: 250_000 },
      spent: {
        since: T0,
        roles: {},
        daily: [
          { day: '2026-06-09', spent: { turns: 3, agents: 1, tokens: { total: 120_000, input: 80_000, output: 40_000, cacheRead: 0, cacheWrite: 0 } } },
          { day: '2026-06-10', spent: { turns: 4, agents: 2, tokens: { total: 260_000, input: 180_000, output: 80_000, cacheRead: 0, cacheWrite: 0 }, tokensShort: true } },
        ],
      },
    };
    new IterateStore(dir).save(it);
    const reloaded = new IterateStore(dir);
    expect(reloaded.problems).toEqual([]);
    const got = reloaded.get('abc123')!;
    expect(got.settings.dailyTokenBudget).toBe(250_000);
    expect(got.spent?.daily).toEqual(it.spent?.daily);
  });
});

describe('landHold persistence and backward compatibility', () => {
  it('round-trips landHold variants, reads legacy items without landHold, and stays rollback-readable when stripped', () => {
    const dir = tmp();
    const { it: state } = lived();
    const baseEntry: IterateEntry = {
      n: 20,
      title: 'Waiting job',
      state: 'waiting',
      source: 'main',
      at: T0,
      checks: 1,
      sentBack: 0,
      conflicts: 0,
      rechecks: 0,
      shelf: 'waiting',
      files: ['src/a.ts'],
      commit: 'c'.repeat(40),
    };
    const holds: NonNullable<IterateEntry['landHold']>[] = [
      { why: 'ask' },
      { why: 'empty' },
      { why: 'docs', files: ['src/a.ts'] },
      { why: 'paths', files: ['lib/b.ts'] },
      { why: 'only', files: ['other/c.ts'] },
      { why: 'protected', files: ['AGENTS.md'] },
      { why: 'checks', checks: ['npm test'] },
    ];
    const entries: IterateEntry[] = [
      ...holds.map((landHold, i) => ({ ...baseEntry, n: 20 + i, landHold })),
      { ...baseEntry, n: 99 },
    ];
    const it: Iteration = { ...state, items: 99, entries };
    new IterateStore(dir).save(it);

    const reloaded = new IterateStore(dir);
    expect(reloaded.problems).toEqual([]);
    const got = reloaded.get('abc123')!;
    expect(got.entries.slice(0, holds.length).map((e) => e.landHold)).toEqual(holds);
    expect(got.entries.at(-1)!.landHold).toBeUndefined();

    // Stripping landHold simulates rollback to an older state schema without the field.
    const file = path.join(dir, 'abc123.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Array<Record<string, unknown>> };
    for (const e of raw.entries) delete e.landHold;
    fs.writeFileSync(file, JSON.stringify(raw));
    const stripped = new IterateStore(dir);
    expect(stripped.problems).toEqual([]);
    expect(stripped.get('abc123')!.entries.every((e) => e.landHold === undefined)).toBe(true);
  });
});
