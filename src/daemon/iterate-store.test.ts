import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newIteration, reduce, type IterateEvent, type Iteration } from '../core/iterate.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { IterateStore } from './iterate-store.js';

const tmp = useTempDirs('fleetherd-iterate-store-');
afterEach(() => vi.restoreAllMocks());

const T0 = 1_000;
const fresh = (id = 'abc123'): Iteration =>
  newIteration({ id, name: 'app', project: { host: 'local', dir: '/home/me/projects/app', branch: 'main' }, home: `/home/me/.fleetherd/iterate/${id}`, platform: 'web', direction: 'Better.' }, T0);

/** One of every field a state can have. */
function lived(): { it: Iteration; events: IterateEvent[] } {
  const proof = [{ file: '1/1/out.txt', name: 'out.txt', size: 3 }];
  const events: IterateEvent[] = [
    { type: 'settings', settings: { setup: 'npm ci', checks: ['npm test'] }, roles: { worker: { follow: false, agent: 'cc', model: 'm', effort: 'high' } } },
    { type: 'opened', topics: { main: { channel: 'main', thread: 't1' }, worker: { channel: 'main' } } },
    { type: 'start' },
    { type: 'sent', gen: 2 },
    { type: 'page', text: 'theirs' },
    { type: 'said', role: 'main', text: 'faster' },
    { type: 'said', role: 'worker', text: 'small icon' },
    { type: 'handIn', hand: { kind: 'ask', question: 'q?', options: ['a'], direction: 'New.' } },
    { type: 'handIn', hand: { kind: 'next', what: 'w', evidence: 'e', done: 'd', verify: 'v' } },
    { type: 'ended', role: 'main', end: { kind: 'done' }, page: { text: 'page', changed: true } },
    { type: 'prepared', gen: 3, base: 'b1' },
    { type: 'sent', gen: 4 },
    { type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'c1', files: ['a.ts'] },
    { type: 'sent', gen: 5 },
    { type: 'handIn', hand: { kind: 'verdict', verdict: 'pass', reason: 'seen' }, evidence: proof },
    { type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'c1' },
    { type: 'merged', n: 1, gen: 6, result: { kind: 'blocked', note: 'dirty' } },
    { type: 'carded', day: '2026-01-05' },
    { type: 'dismiss', ask: 1, agree: true },
    { type: 'clear', atOnce: false },
    { type: 'sent', gen: 0, clear: true },
    { type: 'ended', role: 'main', end: { kind: 'done' }, unsaved: 'too long' },
    { type: 'wrote', text: 'mine' },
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
    store.save(state, state.recent);
    const again = new IterateStore(dir);
    expect(again.get('abc123')).toEqual(state);
    expect(again.records('abc123')).toEqual(state.recent);
    expect(again.problems).toEqual([]);
    for (const f of ['abc123.json', 'abc123/log.jsonl']) expect(fs.statSync(path.join(dir, f)).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).sort()).toEqual(['abc123', 'abc123.json']);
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
