import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newIteration, reduce, type IterateEvent, type Iteration } from '../core/iterate.js';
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
    { type: 'settings', settings: { merge: 'paths', paths: ['src/lab'], setup: 'npm ci', checks: ['npm test'] }, roles: { worker: { follow: false, agent: 'cc', model: 'm', effort: 'high' } } },
    { type: 'opened', topics: { main: { channel: 'main', thread: 't1' }, worker: { channel: 'main' } } },
    { type: 'start' },
    { type: 'sent', gen: 2 },
    { type: 'used', role: 'main', used: used('m1', { opened: true, sessionCost: { amount: 0.5, currency: 'USD' } }) },
    { type: 'page', text: 'theirs' },
    { type: 'said', role: 'main', text: 'faster' },
    { type: 'said', role: 'worker', text: 'small icon' },
    { type: 'handIn', hand: { kind: 'ask', question: 'q?', options: ['a'], direction: 'New.' } },
    { type: 'handIn', hand: { kind: 'next', what: 'w', evidence: 'e', done: 'd', verify: 'v' } },
    { type: 'ended', role: 'main', end: { kind: 'done' }, page: { text: 'page', changed: true } },
    { type: 'prepared', gen: 3, base: 'b1' },
    { type: 'opened', topics: { worker: { channel: 'main', thread: 't2' }, reviewer: { channel: 'main', thread: 't3' } }, n: 1 },
    { type: 'sent', gen: 4 },
    { type: 'used', role: 'worker', n: 1, used: { session: 'w1', subagents: 1 } },
    { type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'c1', files: ['a.ts'] },
    { type: 'sent', gen: 5 },
    { type: 'handIn', hand: { kind: 'verdict', verdict: 'pass', reason: 'seen' }, evidence: proof },
    { type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'c1' },
    { type: 'merged', n: 1, gen: 6, result: { kind: 'blocked', note: 'dirty' } },
    { type: 'used', role: 'main', used: used('m1') },
    { type: 'carded', day: '2026-01-05' },
    { type: 'dismiss', ask: 1, agree: true },
    { type: 'clear', atOnce: false },
    { type: 'sent', gen: 0, clear: true },
    { type: 'ended', role: 'main', end: { kind: 'done' }, unsaved: 'too long' },
    { type: 'wrote', text: 'mine' },
    { type: 'renewed', role: 'reviewer' },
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
    expect(state).toMatchObject({ phase: 'wrap', shelf: [{ shelf: 'blocked', verdict: { evidence: [{ size: 3 }] } }], words: [{}, {}, {}] });
    expect(state).toMatchObject({ pageSeen: 'mine', round: { paged: T0 }, clear: { note: 'too long' } });
    expect(state).toMatchObject({
      spent: { since: T0, roles: { main: { turns: 2, costShort: true }, worker: { agents: 2, tokensShort: true } }, other: { turns: 1 } },
      sessions: [{ id: 'w1', unsure: true }, { id: 'm1', cost: { amount: 0.5 } }],
      fresh: ['reviewer'],
      shelf: [{ picked: { cost: { USD: 0.5 } }, steps: [{ spent: { turns: 1 } }, { what: 'check' }, { what: 'merge', bad: 'blocked', why: 'dirty' }, { what: 'wait' }] }],
      recent: [{ picked: { turns: 1 }, steps: [{ what: 'work', spent: { agents: 2 } }, { what: 'check' }, { what: 'merge', bad: 'blocked' }, { what: 'wait' }] }],
    });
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
    expect(over).toMatchObject({ gone: [{ role: 'worker', at: { channel: 'main' } }, { role: 'reviewer', n: 1 }, { role: 'worker', n: 1 }], over: [{ n: 1, outcome: 'landed', topics: { worker: 't2', reviewer: 't3' } }] });
    store.save(over, over.recent);
    const last = new IterateStore(dir);
    expect([last.get('abc123'), last.records('abc123').at(-1)?.topics]).toEqual([over, { worker: 't2', reviewer: 't3' }]);
  });

  it('reads the files of a version that counted nothing, whole, and counts from there on', () => {
    const dir = tmp();
    const counted = lived().it;
    const strip = <T extends { picked?: unknown }>({ picked: _picked, ...r }: T): Omit<T, 'picked'> => r;
    const { spent: _spent, sessions: _sessions, fresh: _fresh, ...rest } = counted;
    const old = {
      ...rest,
      round: { n: 1, at: T0 },
      shelf: counted.shelf.map((i) => ({ ...strip(i), steps: i.steps!.map(({ spent: _s, ...step }) => step) })),
      recent: counted.recent.map((r) => { const { steps: _steps, ...was } = strip(r); return was; }),
    } as Iteration;
    fs.mkdirSync(path.join(dir, 'abc123'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'abc123.json'), JSON.stringify(old));
    fs.writeFileSync(path.join(dir, 'abc123/log.jsonl'), `${old.recent.map((r) => JSON.stringify(r)).join('\n')}\n`);
    const store = new IterateStore(dir);
    expect(store.problems).toEqual([]);
    expect(store.get('abc123')).toEqual(old);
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
    const asBefore = (events: IterateEvent[], over: Partial<Iteration> = {}): Iteration | undefined => {
      const it = structuredClone([{ type: 'opened', topics: { main: { channel: 'main', thread: 't1' } } } as IterateEvent, ...events].reduce((s, ev) => reduce(s, ev, T0).it, fresh()));
      for (const i of [...it.shelf, ...(it.item ? [it.item] : [])]) {
        delete i.topics;
        delete i.steps;
      }
      fs.writeFileSync(path.join(dir, 'abc123.json'), JSON.stringify({ ...it, topics: { ...it.topics, ...two }, ...over }));
      const store = new IterateStore(dir);
      expect(store.problems).toEqual([]);
      return store.get('abc123');
    };
    const work: IterateEvent[] = [
      { type: 'start' },
      { type: 'sent', gen: 2 },
      { type: 'handIn', hand: { kind: 'next', what: 'w', evidence: 'e', done: 'd', verify: 'v' } },
      { type: 'ended', role: 'main', end: { kind: 'done' } },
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
    expect(working).toMatchObject({ topics: main, phase: 'work', item: { topics: two, fixed: true, steps: [{ what: 'work' }] } });
    expect(working).not.toHaveProperty('gone');
    // It ends like any other, and takes them along though it waits.
    const ends = (it: Iteration, events: IterateEvent[]): Iteration => events.reduce((s, ev) => reduce(s, ev, T0).it, it);
    expect(ends(working, wait.slice(work.length))).toMatchObject({ gone, shelf: [{ n: 1 }], recent: [{ topics: { worker: 't2', reviewer: 't3' } }] });

    const checking = asBefore(check)!;
    expect(checking).toMatchObject({ topics: main, phase: 'check', item: { topics: two, fixed: true, steps: [{ what: 'work', end: T0 }, { what: 'check', at: T0 }] } });
    expect(ends(checking, wait.slice(check.length))).toMatchObject({ gone, shelf: [{ steps: [{ end: T0 }, { end: T0 }, { what: 'merge', end: T0 }, { what: 'wait', at: T0 }] }] });

    const waiting = asBefore(wait)!;
    expect(waiting).toMatchObject({ topics: main, gone, shelf: [{ n: 1, shelf: 'waiting' }] });
    expect(waiting.topics).toEqual(main);
    expect([waiting.shelf[0]!.topics, waiting.shelf[0]!.steps]).toEqual([undefined, undefined]);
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
    fs.writeFileSync(path.join(dir, 'bbbbbb.json'), JSON.stringify({ ...b, phase: 'dance' }));
    fs.renameSync(path.join(dir, 'cccccc.json'), path.join(dir, 'eeeeee.json'));
    const again = new IterateStore(dir, () => 42);
    expect(again.list().map((i) => i.id)).toEqual(['dddddd']);
    expect(again.problems).toHaveLength(3);
    expect(again.problems.join('\n')).toMatch(/aaaaaa\.json is damaged[\s\S]*bbbbbb\.json is damaged.*phase[\s\S]*eeeeee\.json is damaged.*cccccc/);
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
    expect(onDisk()).toMatchObject({ v: 2, shelf: [{ steps: [{}, {}, { bad: 'blocked' }, { what: 'wait' }] }] });
    fs.writeFileSync(file, JSON.stringify({ ...onDisk(), v: 1 }));
    const store = new IterateStore(dir);
    expect(store.get('abc123')).toEqual(state);
    store.save(store.get('abc123')!);
    expect(onDisk().v).toBe(2);
    expect(said).not.toHaveBeenCalled();
    // So is one of a version after this, whatever is in it.
    const text = JSON.stringify({ ...onDisk(), v: 3, phase: 'dance' });
    fs.writeFileSync(file, text);
    expect(new IterateStore(dir).problems[0]).toContain('newer version');
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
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
      { type: 'ended', role: 'main', end: { kind: 'done' } },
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
    const steps = [{ what: 'work', at: at(5), end: at(6) }, { what: 'check', at: at(7), end: at(9), bad: 'redo', why: reason }, { what: 'work', at: at(10), end: at(11), bad: 'cut' }];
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

  it('forgets an iteration with its log', () => {
    const dir = tmp();
    const store = new IterateStore(dir);
    store.save(fresh(), [{ key: '1', at: 1, outcome: 'empty', title: 'a' }]);
    store.remove('abc123');
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(store.free('abc123')).toBe(true);
    expect(store.free('nope')).toBe(false);
  });
});
