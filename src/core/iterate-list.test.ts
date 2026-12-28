import { describe, expect, it } from 'vitest';
import { inOrder, mayDo, nextUp, overlaps, STOCK, waitOf, type EntryBase, type EntrySource, type EntryState } from './iterate-list.js';
import { docsOnly } from './iterate-merging.js';

const NOW = Date.UTC(2026, 0, 5, 10);
const HOUR = 3_600_000;
const isDoc = (f: string): boolean => docsOnly([f]);

type Entry = EntryBase & { files?: string[] };
const entry = (n: number, more: Partial<Entry> = {}): Entry => ({ n, title: `job ${n}`, state: 'queued', source: 'main', at: NOW - 100 * HOUR + n, ...more });
const person = (n: number, more: Partial<Entry> = {}): Entry => entry(n, { source: 'person', ...more });
const numbers = (entries: readonly EntryBase[]): number[] => entries.map((e) => e.n);

describe('two lists of what is changed', () => {
  const clash = (a: string[] | undefined, b: string[] | undefined): boolean => {
    const there = overlaps(a, b, isDoc);
    expect(overlaps(b, a, isDoc), 'the other way round').toBe(there);
    return there;
  };

  it('clash over the same file, and over a directory that holds it, however deep', () => {
    expect(clash(['src/a.ts'], ['src/b.ts', 'src/a.ts'])).toBe(true);
    expect(clash(['src/core/'], ['src/core/i18n/en.ts'])).toBe(true);
    expect(clash(['src/'], ['src/core/'])).toBe(true);
    expect(clash(['src/core/'], ['src/core/'])).toBe(true);
    // The slash forgotten.
    expect(clash(['src/core'], ['src/core/a.ts'])).toBe(true);
  });

  it('do not clash over names that only begin alike, or files beside each other', () => {
    expect(clash(['src/core/'], ['src/core-extra/a.ts'])).toBe(false);
    expect(clash(['src/a.ts'], ['src/a.tsx'])).toBe(false);
    expect(clash(['src/a.ts'], ['src/b.ts'])).toBe(false);
  });

  it('are the same file in another case, or written from `./`', () => {
    expect(clash(['src/App.ts'], ['src/app.ts'])).toBe(true);
    expect(clash(['SRC/'], ['src/app.ts'])).toBe(true);
    expect(clash(['./src/app.ts'], ['src//app.ts'])).toBe(true);
    expect(clash(['./src/'], ['src/app.ts'])).toBe(true);
  });

  it('do not clash over documentation, but do over what agents go by', () => {
    expect(clash(['README.md', 'CHANGELOG.md'], ['CHANGELOG.md', 'README.md'])).toBe(false);
    expect(clash(['docs/'], ['docs/usage.md'])).toBe(false);
    expect(clash(['docs/'], ['docs/'])).toBe(false);
    expect(clash(['docs/'], ['./Docs/zh/'])).toBe(false);
    // Only the project's own: elsewhere a directory of that name, or of a site, holds code as often as not.
    for (const [a, b] of [['src/', 'src/blog/'], ['src/blog/', 'src/blog/'], ['website/', 'website/'], ['site/', 'site/'], ['wiki/', 'wiki/'], ['src/', 'src/docs/'], ['site/docs/', 'site/']]) expect(clash([a!], [b!]), `${a} ${b}`).toBe(true);
    expect(clash(['website/'], ['website/intro.md'])).toBe(false);
    // What is in there and is none still counts, and so does a directory agents are run by.
    expect(clash(['docs/'], ['docs/build.js'])).toBe(true);
    expect(clash(['docs/prompts/'], ['docs/prompts/'])).toBe(true);
    expect(clash(['docs/Makefile'], ['docs/Makefile'])).toBe(true);
    expect(clash(['CHANGELOG.md', 'src/a.ts'], ['CHANGELOG.md', 'src/a.ts'])).toBe(true);
    expect(clash(['AGENTS.md'], ['AGENTS.md'])).toBe(true);
  });

  it('do not clash when one of them says nothing', () => {
    for (const none of [undefined, [], ['', ' ']]) expect(clash(none, ['src/a.ts'])).toBe(false);
    expect(clash(undefined, undefined)).toBe(false);
  });
});

describe('the order jobs are handed out in', () => {
  it('is what has come due, then the person\'s, then what agents added, each as they came', () => {
    const entries = [entry(1), person(2), entry(3, { source: 'check' }), person(4), entry(5, { source: 'schedule', notBefore: NOW - HOUR })];
    expect(numbers(inOrder(entries, NOW))).toEqual([5, 2, 4, 1, 3]);
    expect(numbers(entries), 'the list given is left alone').toEqual([1, 2, 3, 4, 5]);
  });

  it('has the one due longest first, and gives one that is not due yet no lead', () => {
    const entries = [entry(1), person(2), entry(3, { notBefore: NOW - HOUR }), entry(4, { notBefore: NOW - 2 * HOUR }), entry(5, { notBefore: NOW + HOUR })];
    expect(numbers(inOrder(entries, NOW))).toEqual([4, 3, 2, 1, 5]);
    expect(numbers(inOrder(entries, NOW + HOUR))).toEqual([4, 3, 5, 2, 1]);
  });

  it('is the person\'s own where they moved one', () => {
    // An agent's before theirs, and one of theirs last.
    expect(numbers(inOrder([entry(3, { placed: true }), person(1), person(2), entry(4)], NOW))).toEqual([3, 1, 2, 4]);
    expect(numbers(inOrder([person(1), entry(3), entry(4), person(2, { placed: true })], NOW))).toEqual([1, 3, 4, 2]);
    expect(numbers(inOrder([entry(5, { placed: true }), entry(4, { placed: true }), person(1)], NOW))).toEqual([5, 4, 1]);
  });

  it('puts what is added after that where it belongs, and keeps what they moved behind all it stood behind', () => {
    // #3 was moved to the front: a new one of the person's is ahead of the agent's others only.
    expect(numbers(inOrder([entry(3, { placed: true }), person(1), entry(2), person(9)], NOW))).toEqual([3, 1, 9, 2]);
    // #3 was moved to the end: neither the new one of the person's nor the agent's gets behind it that belongs before.
    expect(numbers(inOrder([person(1), entry(2), entry(3, { placed: true }), person(9)], NOW))).toEqual([1, 9, 2, 3]);
    expect(numbers(inOrder([person(1), entry(2), entry(3, { placed: true }), entry(9)], NOW))).toEqual([1, 2, 3, 9]);
  });

  it('lets one that comes due in ahead of what they moved, but not one they moved themselves', () => {
    const due = NOW - HOUR;
    expect(numbers(inOrder([entry(3, { placed: true }), person(1), entry(2, { notBefore: due })], NOW))).toEqual([2, 3, 1]);
    // What stood before #3 has come due: #3 does not come along.
    expect(numbers(inOrder([person(1), entry(2, { notBefore: due }), entry(3, { placed: true }), entry(4)], NOW))).toEqual([2, 1, 3, 4]);
    expect(numbers(inOrder([person(1), entry(2, { notBefore: due, placed: true })], NOW))).toEqual([1, 2]);
  });

  it('loses none and changes nothing the second time, whatever is moved, due or new', () => {
    const kinds: Array<Partial<Entry>> = [{}, { source: 'person' }, { placed: true }, { source: 'person', placed: true }, { notBefore: NOW - HOUR }, { notBefore: NOW + HOUR }];
    for (let seed = 0; seed < kinds.length ** 4; seed++) {
      const entries = [0, 1, 2, 3].map((i) => entry(i + 1, kinds[Math.floor(seed / kinds.length ** i) % kinds.length]));
      const once = inOrder(entries, NOW);
      expect(numbers(once).sort()).toEqual([1, 2, 3, 4]);
      expect(numbers(inOrder(once, NOW)), JSON.stringify(entries)).toEqual(numbers(once));
    }
  });
});

describe('what a queued job waits for', () => {
  const free = { now: NOW, free: true, paused: false, isDoc };

  it('is nothing for the one that is next, and its turn for the others', () => {
    const all = [entry(1), person(2)];
    expect(waitOf(all[1]!, all, free)).toBeUndefined();
    expect(waitOf(all[0]!, all, free)).toEqual({ why: 'line' });
    expect(waitOf(all[1]!, all, { ...free, free: false })).toEqual({ why: 'line' });
  });

  it('is its hour, until that has come', () => {
    const one = entry(1, { notBefore: NOW + HOUR });
    expect(waitOf(one, [one], free)).toEqual({ why: 'time', until: NOW + HOUR });
    expect(waitOf(one, [one], { ...free, now: NOW + HOUR })).toBeUndefined();
  });

  it('is the job that changes the same place: what that has changed once it waits, and what it set out to change too while it is done', () => {
    const one = entry(1, { touches: ['src/a.ts'] });
    const other = entry(2, { touches: ['src/b.ts'] });
    const waiting = entry(10, { state: 'waiting', touches: ['src/b.ts'], files: ['src/a.ts', 'CHANGELOG.md'] });
    expect(waitOf(one, [one, other, waiting], free)).toEqual({ why: 'entry', n: 10, paths: ['src/a.ts'], basis: 'actual' });
    expect(waitOf(other, [one, other, waiting], free)).toBeUndefined();
    const doing = entry(11, { state: 'doing', touches: ['src/b.ts'], files: ['src/a.ts'] });
    expect(waitOf(one, [one, doing], { ...free, free: false })).toEqual({ why: 'entry', n: 11, paths: ['src/a.ts'], basis: 'actual' });
    expect(waitOf(other, [other, doing], { ...free, free: false })).toEqual({ why: 'entry', n: 11, paths: ['src/b.ts'], basis: 'planned' });
  });

  it('is no job that is only queued too, or that says nothing of where it is', () => {
    const one = entry(1, { touches: ['src/a.ts'] });
    for (const state of ['candidate', 'rough', 'queued'] as const) expect(waitOf(one, [one, entry(2, { state, touches: ['src/a.ts'] })], free)).toBeUndefined();
    expect(waitOf(one, [one, entry(2, { state: 'waiting' })], free)).toBeUndefined();
    const silent = entry(3);
    expect(waitOf(silent, [silent, entry(2, { state: 'waiting', files: ['src/a.ts'] })], free)).toBeUndefined();
  });

  it('is the quota, or the person, where nothing of its own holds it', () => {
    const one = entry(1);
    expect(waitOf(one, [one], { ...free, quotaUntil: NOW + HOUR })).toEqual({ why: 'quota', until: NOW + HOUR });
    expect(waitOf(one, [one], { ...free, quotaUntil: NOW })).toBeUndefined();
    expect(waitOf(one, [one], { ...free, paused: true, quotaUntil: NOW + HOUR })).toEqual({ why: 'paused' });
    const timed = entry(2, { notBefore: NOW + HOUR });
    expect(waitOf(timed, [timed], { ...free, paused: true })).toEqual({ why: 'time', until: NOW + HOUR });
  });

  it('is a rest for what an agent added, after jobs that came to nothing, and nothing for the person\'s', () => {
    const slow = { ...free, slowUntil: NOW + HOUR };
    const all = [entry(1), entry(2, { source: 'check' }), person(3), entry(4, { source: 'routine' })];
    for (const e of [all[0]!, all[1]!]) expect(waitOf(e, all, { ...slow, quotaUntil: NOW + 2 * HOUR })).toEqual({ why: 'rest', until: NOW + HOUR });
    expect(waitOf(all[2]!, all, slow)).toBeUndefined();
    expect(waitOf(all[3]!, all, slow)).toEqual({ why: 'line' });
    // Put ahead of all, one that rests is in nobody's way.
    expect(waitOf(all[2]!, [entry(5, { placed: true }), ...all], slow)).toBeUndefined();
    expect(waitOf(all[0]!, [all[0]!], { ...slow, now: NOW + HOUR })).toBeUndefined();
    const held = entry(6, { touches: ['src/a.ts'] });
    expect(waitOf(held, [held, entry(10, { state: 'waiting', files: ['src/a.ts'] })], slow)).toEqual({ why: 'entry', n: 10, paths: ['src/a.ts'], basis: 'actual' });
    expect(waitOf(all[0]!, all, { ...slow, paused: true })).toEqual({ why: 'paused' });
  });

  it('is the start while the direction is drafted, and nothing is said of it once all is over', () => {
    const one = entry(1);
    const draft = { ...free, free: false, draft: true };
    expect(waitOf(one, [one], draft)).toEqual({ why: 'draft' });
    const timed = entry(2, { notBefore: NOW + HOUR });
    expect(waitOf(timed, [timed], draft)).toEqual({ why: 'time', until: NOW + HOUR });
    for (const e of [one, timed]) expect(waitOf(e, [e], { ...free, free: false, over: true })).toBeUndefined();
  });

  it('is asked of queued jobs only', () => {
    for (const state of ['candidate', 'rough', 'doing', 'waiting'] as const) expect(waitOf(entry(1, { state }), [entry(1, { state })], { ...free, paused: true })).toBeUndefined();
  });
});

describe('the next job', () => {
  it('is the first in order that is queued, due and in nobody\'s way', () => {
    const facts = { now: NOW, isDoc };
    const waiting = entry(10, { state: 'waiting', files: ['src/a.ts'] });
    const entries = [waiting, person(1, { state: 'rough' }), person(2, { notBefore: NOW + HOUR }), person(3, { touches: ['src/'] }), entry(4, { touches: ['lib/b.ts'] }), entry(5)];
    expect(nextUp(entries, facts)?.n).toBe(4);
    expect(nextUp(entries.filter((e) => e !== waiting), facts)?.n).toBe(3);
    expect(nextUp(entries, { ...facts, now: NOW + HOUR })?.n).toBe(2);
    expect(nextUp([waiting, entry(6, { state: 'candidate' })], facts)).toBeUndefined();
  });

  it('is none of an agent\'s while the loop rests from them, and the person\'s all the same', () => {
    const facts = { now: NOW, isDoc, slowUntil: NOW + HOUR };
    expect(nextUp([entry(1), person(2)], facts)?.n).toBe(2);
    expect(nextUp([entry(1), entry(2, { source: 'check' })], facts)).toBeUndefined();
    expect(nextUp([entry(1)], { ...facts, now: NOW + HOUR })?.n).toBe(1);
  });

  it('is the one that waits for nothing, always', () => {
    const entries = [entry(10, { state: 'doing', touches: ['src/a.ts'] }), entry(1, { touches: ['src/a.ts'] }), person(2, { notBefore: NOW + HOUR }), entry(3), entry(4)];
    const idle = entries.filter((e) => e.state === 'queued' && waitOf(e, entries, { now: NOW, free: true, paused: false, isDoc }) === undefined);
    expect(numbers(idle)).toEqual([nextUp(entries, { now: NOW, isDoc })!.n]);
  });
});

describe('who may do what', () => {
  const SOURCES: EntrySource[] = ['person', 'main', 'routine', 'schedule', 'check'];
  const STATES: EntryState[] = ['candidate', 'rough', 'queued', 'doing', 'waiting'];

  it('lets everyone add, only the person and the chat order and pause', () => {
    expect((['person', 'chat', 'pick'] as const).map((who) => mayDo(who, 'add'))).toEqual([true, true, true]);
    expect((['person', 'chat', 'pick'] as const).map((who) => mayDo(who, 'move', { source: 'main', state: 'queued' }))).toEqual([true, true, false]);
    expect((['person', 'chat', 'pick'] as const).map((who) => mayDo(who, 'pause'))).toEqual([true, true, false]);
  });

  // Security invariant 6: what a person wrote down is theirs to take back.
  it('lets an agent cross off only what an agent added or a scheduled task brought, and the person all of it', () => {
    for (const state of ['candidate', 'rough', 'queued'] as const) {
      expect(SOURCES.filter((source) => mayDo('person', 'cross', { source, state }))).toEqual(SOURCES);
      for (const who of ['chat', 'pick'] as const) expect(SOURCES.filter((source) => mayDo(who, 'cross', { source, state })), `${who} ${state}`).toEqual(['main', 'schedule', 'check']);
    }
    for (const who of ['person', 'chat', 'pick'] as const) expect(mayDo(who, 'cross')).toBe(false);
  });

  it('lets chat cross off person and routine entries when delegation.confirm is false, while pick and begun stay refused', () => {
    for (const state of ['candidate', 'rough', 'queued'] as const) {
      expect(SOURCES.filter((source) => mayDo('chat', 'cross', { source, state }, false)), `chat false ${state}`).toEqual(SOURCES);
      for (const tier of [true, 'first'] as const) {
        expect(SOURCES.filter((source) => mayDo('chat', 'cross', { source, state }, tier)), `chat ${String(tier)} ${state}`).toEqual(['main', 'schedule', 'check']);
      }
      expect(SOURCES.filter((source) => mayDo('pick', 'cross', { source, state }, false)), `pick false ${state}`).toEqual(['main', 'schedule', 'check']);
    }
    expect(mayDo('chat', 'cross', { source: 'person', state: 'doing' }, false)).toBe(false);
    expect(mayDo('chat', 'cross', { source: 'routine', state: 'waiting' }, false)).toBe(false);
  });

  it('lets nobody cross off or move what has begun', () => {
    for (const who of ['person', 'chat', 'pick'] as const) {
      expect(STATES.filter((state) => mayDo(who, 'cross', { source: 'main', state })), who).toEqual(['candidate', 'rough', 'queued']);
      expect(STATES.filter((state) => mayDo(who, 'move', { source: 'main', state })), who).toEqual(who === 'pick' ? [] : ['candidate', 'rough', 'queued']);
    }
  });

  it('keeps three jobs in stock', () => expect(STOCK).toBe(3));
});
