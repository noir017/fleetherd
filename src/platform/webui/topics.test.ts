import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { MAX_TOPICS, TopicStore } from './topics.js';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';

let dir = '';
let file = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-topics-'));
  file = path.join(dir, 'topics.json');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('TopicStore', () => {
  it('mints ids that carry no character the address form gives meaning to', () => {
    // A topic id travels as the lane half of `main/<id>`, which `parseAddress` splits on `/`
    // and refuses to see twice — so an id containing one would break `--channel` and the
    // listen allowlist, far from here.
    const id = new TopicStore(file).create().id;
    expect(id).toMatch(/^[0-9a-f]{8}$/);
  });

  it('survives a restart, which is the whole reason it is a file', () => {
    // Losing it does not just empty the page: conversations.json still holds the agent binding
    // and session id under `<instance>#main#<id>`, so every context would still be alive and
    // no longer reachable.
    const first = new TopicStore(file);
    const a = first.create('alpha');
    first.touch(a.id, 12_345);
    // What shutdown does (WebRoom.dispose): a touch is gathered, not written at once.
    first.save();

    const reopened = new TopicStore(file);
    expect(reopened.get(a.id)).toEqual({ id: a.id, title: 'alpha', lastAt: 12_345 });
  });

  it('gathers the touches of a streaming reply into one write a second, rather than one each', () => {
    // A touch is every message posted into any topic, and each write is the whole file: with 200
    // topics that was most of what a post cost. It only records the switcher's order.
    vi.useFakeTimers();
    const store = new TopicStore(file);
    const a = store.create('streaming');
    const writes = vi.spyOn(fs, 'writeFileSync');
    for (let i = 1; i <= 50; i++) store.touch(a.id, 1_000 + i);
    expect(writes).not.toHaveBeenCalled();
    expect(new TopicStore(file).get(a.id)?.lastAt).not.toBe(1_050);

    vi.advanceTimersByTime(1_000);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(new TopicStore(file).get(a.id)?.lastAt).toBe(1_050);
    // And nothing is left waiting for the way out.
    store.save();
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it('writes a deletion, a sweep or a star at once, and a waiting touch with it', () => {
    vi.useFakeTimers();
    const store = new TopicStore(file);
    const a = store.create('a');
    const b = store.create('b');
    const c = store.create('c');
    store.touch(a.id, 777);
    // A × is a decision a restart would undo if it were gathered with the touches.
    store.delete(b.id);
    const disk = new TopicStore(file);
    expect(disk.has(b.id)).toBe(false);
    expect(disk.get(a.id)?.lastAt).toBe(777);

    store.touch(a.id, 888);
    store.star(c.id, true);
    expect(new TopicStore(file).get(a.id)?.lastAt).toBe(888);
    expect(new TopicStore(file).get(c.id)?.starred).toBe(true);

    store.touch(a.id, 999);
    store.clear();
    expect(new TopicStore(file).list().map((t) => t.id)).toEqual([c.id]);
  });

  it('orders most recently active first', () => {
    const store = new TopicStore(file);
    const a = store.create('a');
    const b = store.create('b');
    store.touch(a.id, 100);
    store.touch(b.id, 200);
    expect(store.list().map((t) => t.title)).toEqual(['b', 'a']);
  });

  it('always has a topic to be in, including on a fresh install', () => {
    const store = new TopicStore(file);
    expect(store.list()).toHaveLength(0);
    const current = store.current();
    expect(store.has(current.id)).toBe(true);
    // And it does not keep minting them once one exists.
    expect(store.current().id).toBe(current.id);
  });

  it('seeds a blank name from the first thing said, and never overwrites a real one', () => {
    const store = new TopicStore(file);
    const t = store.create();
    expect(store.seed(t.id, '  fix the   login timeout  ')).toBe(true);
    expect(store.get(t.id)?.title).toBe('fix the login timeout');
    expect(store.seed(t.id, 'something else')).toBe(false);
    expect(store.get(t.id)?.title).toBe('fix the login timeout');
  });

  it('is not seeded by a command, which says how the topic is set up rather than what it is about', () => {
    const store = new TopicStore(file);
    const t = store.create();
    expect(store.seed(t.id, '/agent oc2')).toBe(false);
    expect(store.get(t.id)?.title).toBe('');
    expect(store.seed(t.id, 'fix the login timeout')).toBe(true);
    expect(store.get(t.id)?.title).toBe('fix the login timeout');
  });

  it('truncates a long seed rather than putting a paragraph in the switcher', () => {
    const store = new TopicStore(file);
    const t = store.create();
    store.seed(t.id, 'x'.repeat(200));
    expect(store.get(t.id)?.title.length).toBeLessThanOrEqual(33);
    expect(store.get(t.id)?.title.endsWith('…')).toBe(true);
  });

  it('renames, which is what the harness-generated title lands on', () => {
    const store = new TopicStore(file);
    const t = store.create();
    expect(store.rename(t.id, '  [cc] 修复登录超时  ')).toBe(true);
    expect(store.get(t.id)?.title).toBe('[cc] 修复登录超时');
    expect(store.rename(t.id, '   ')).toBe(false);
    expect(store.rename('nope', 'x')).toBe(false);
  });

  it('deletes a topic and persists the removal across restarts', () => {
    const store = new TopicStore(file);
    const a = store.create('first');
    const b = store.create('second');
    expect(store.has(a.id)).toBe(true);
    expect(store.delete(a.id)).toBe(true);
    expect(store.has(a.id)).toBe(false);
    expect(store.delete(a.id)).toBe(false);
    expect(store.delete('nonexistent')).toBe(false);

    // Reopened store no longer has the deleted topic
    const reopened = new TopicStore(file);
    expect(reopened.has(a.id)).toBe(false);
    expect(reopened.has(b.id)).toBe(true);
  });

  it('forgets every topic in one write, leaving current() to mint the replacement', () => {
    const store = new TopicStore(file);
    store.create('first');
    store.create('second');

    expect(store.clear()).toBe(2);
    expect(store.list()).toEqual([]);
    // Empty rather than pre-seeded: `current()` is the one place that decides the page is never
    // without a room to be in, and two places deciding it is how they come to disagree.
    expect(new TopicStore(file).list()).toEqual([]);
    expect(store.clear()).toBe(0);

    const fresh = store.current();
    expect(new TopicStore(file).list().map((t) => t.id)).toEqual([fresh.id]);
  });

  it('still refuses past its cap on its own — making room is the caller' + "'s decision", () => {
    // The store cannot see whether a topic is mid-turn, asking, or a scheduled task's target, so it
    // never evicts by itself; `WebRoom.createTopic` asks `evictable` and deletes first.
    const store = new TopicStore(file);
    for (let i = 0; i < MAX_TOPICS; i += 1) store.create();
    expect(store.full()).toBe(true);
    expect(() => store.create()).toThrow(/already has 200 topics/);
  });

  it('honours a custom maxTopics ceiling and validates config bounds', () => {
    const store = new TopicStore(file, 12);
    for (let i = 0; i < 12; i += 1) store.create(`t${i}`);
    expect(store.full()).toBe(true);
    expect(() => store.create()).toThrow(/already has 12 topics/);

    expect(WebuiConfigSchema.parse({ type: 'webui', token: 'secret' }).maxTopics).toBe(200);
    expect(WebuiConfigSchema.parse({ type: 'webui', token: 'secret', maxTopics: 1000 }).maxTopics).toBe(1000);
    expect(() => WebuiConfigSchema.parse({ type: 'webui', token: 'secret', maxTopics: 9 })).toThrow();
    expect(() => WebuiConfigSchema.parse({ type: 'webui', token: 'secret', maxTopics: 2001 })).toThrow();
  });

  it('remembers a star across a restart, and writes nothing for a topic without one', () => {
    const store = new TopicStore(file);
    const a = store.create('keep me');
    const b = store.create('plain');
    expect(store.star(a.id, true)).toBe(true);
    expect(store.star('ffffffff', true)).toBe(false);

    const reopened = new TopicStore(file);
    expect(reopened.get(a.id)?.starred).toBe(true);
    // Absent rather than false, on disk and in memory: a file from someone who never stars
    // anything is exactly what it was before stars existed.
    expect(reopened.get(b.id)).not.toHaveProperty('starred');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(raw[b.id]).not.toHaveProperty('starred');

    expect(reopened.star(a.id, false)).toBe(true);
    expect(new TopicStore(file).get(a.id)).not.toHaveProperty('starred');
  });

  it('trusts only a literal true as a star, since a star exempts a topic from every sweep', () => {
    fs.writeFileSync(file, JSON.stringify({ aaaaaaaa: { title: 'x', lastAt: 1, starred: 'yes' }, bbbbbbbb: { title: 'y', lastAt: 1, starred: true } }));
    const store = new TopicStore(file);
    expect(store.get('aaaaaaaa')).not.toHaveProperty('starred');
    expect(store.get('bbbbbbbb')?.starred).toBe(true);
  });

  it('remembers across a restart that nobody was told of a run, until something in it is news', () => {
    const store = new TopicStore(file);
    const run = () => store.create('[cc] ⏰ check', undefined, { scheduled: true, task: 'a1b2c3', quiet: true }).id;
    const [kept, heard] = [run(), run()];
    expect(store.heard(heard)).toBe(true);
    expect(store.heard(heard)).toBe(false);
    const again = new TopicStore(file);
    expect(again.get(kept)?.quiet).toBe(true);
    expect(again.get(heard)).not.toHaveProperty('quiet');
    // Only a run is one: a person's topic is never the first to go.
    expect(store.create('x', undefined, { quiet: true })).not.toHaveProperty('quiet');
  });

  it('never lands a page in a run nobody was told of', () => {
    const store = new TopicStore(file);
    const mine = store.create('mine');
    store.touch(mine.id, 1);
    store.create('[cc] ⏰ check', undefined, { scheduled: true, task: 'a1b2c3', quiet: true });
    expect(store.current().id).toBe(mine.id);
  });

  it('offers the least recently active topic for eviction, never a starred one, never one in use', () => {
    const store = new TopicStore(file);
    const oldest = store.create('oldest');
    const older = store.create('older');
    const old = store.create('old');
    const recent = store.create('recent');
    store.touch(oldest.id, 1);
    store.touch(older.id, 2);
    store.touch(old.id, 3);
    store.touch(recent.id, 4);

    expect(store.evictable(() => false)?.id).toBe(oldest.id);
    store.star(oldest.id, true);
    expect(store.evictable(() => false)?.id).toBe(older.id);
    // `inUse` is the caller's: a topic it claims is skipped, and the next oldest is offered.
    expect(store.evictable((t) => t.id === older.id)?.id).toBe(old.id);
    // Nothing is offered when every topic is starred or claimed — the caller refuses then.
    expect(store.evictable(() => true)).toBeUndefined();
    // And choosing deletes nothing; that is the caller's too.
    expect(store.list()).toHaveLength(4);
  });

  it('leaves starred topics behind when the rest are cleared', () => {
    const store = new TopicStore(file);
    const kept = store.create('kept');
    store.create('gone');
    store.create('gone too');
    store.star(kept.id, true);

    expect(store.clear()).toBe(2);
    expect(new TopicStore(file).list().map((t) => t.id)).toEqual([kept.id]);
    // A list that is all stars has nothing to clear, and writes nothing.
    const before = fs.statSync(file).mtimeMs;
    expect(store.clear()).toBe(0);
    expect(fs.statSync(file).mtimeMs).toBe(before);
  });

  it('keeps a scheduled run marked as one across a restart', () => {
    // The page needs this on every later load: it is what keeps the run out of the switcher and
    // in the panel's Sessions tab. The title cannot stand in for it — a run can be renamed.
    const store = new TopicStore(file);
    const run = store.create('[cc] ⏰ Morning CI · 2026-11-04 08:00', undefined, { scheduled: true });
    const normal = store.create('[cc] an ordinary topic');

    const reopened = new TopicStore(file);
    expect(reopened.get(run.id)?.scheduled).toBe(true);
    expect(reopened.get(normal.id)).not.toHaveProperty('scheduled');
  });

  it("keeps the task a run belongs to across a restart, and drops one that is not a task id", () => {
    // The task's page lists its sessions from this, so it has to outlive the restart an update is.
    const store = new TopicStore(file);
    const run = store.create('[cc] ⏰ Morning CI · 2026-11-04', undefined, { scheduled: true, task: 'a1b2c3' });
    // Only a scheduled run belongs to a task: a person's topic carries no task whatever is passed.
    const normal = store.create('[cc] mine', undefined, { task: 'a1b2c3' });
    expect(new TopicStore(file).get(run.id)).toMatchObject({ scheduled: true, task: 'a1b2c3' });
    expect(new TopicStore(file).get(normal.id)).not.toHaveProperty('task');

    // The page puts the id into a selector: a hand-edited value outside the store's alphabet goes.
    fs.writeFileSync(
      file,
      JSON.stringify({
        aaaaaaaa: { title: '[cc] ⏰ a', lastAt: 5, scheduled: true, task: '"><img>' },
        bbbbbbbb: { title: '[cc] ⏰ b', lastAt: 4, scheduled: true, task: 'b2c3d4' },
        cccccccc: { title: 'c', lastAt: 3, task: 'b2c3d4' },
      })
    );
    const read = new TopicStore(file);
    expect(read.get('aaaaaaaa')).not.toHaveProperty('task');
    expect(read.get('bbbbbbbb')?.task).toBe('b2c3d4');
    expect(read.get('cccccccc')).not.toHaveProperty('task');
  });

  describe('the failures of one task (`laterFailed`)', () => {
    const failed = (at: number) => ({ kind: 'failed' as const, at, line: 'exit 1' });
    const runOf = (store: TopicStore, task: string | undefined) => store.create('[cc] ⏰ CI · 2026-11-04', undefined, { scheduled: true, ...(task ? { task } : {}) }).id;
    const passed = (store: TopicStore, ...ids: string[]) => ids.map((id) => Boolean(store.get(id)?.laterFailed));

    it('marks all but the last, and keeps the mark whatever becomes of that one, across a restart too', () => {
      const store = new TopicStore(file);
      const [a, b, c, other] = [runOf(store, 'a1b2c3'), runOf(store, 'a1b2c3'), runOf(store, 'a1b2c3'), runOf(store, 'dddddd')];
      store.setActivity(other, failed(5), undefined);
      store.setActivity(a, failed(10), undefined);
      store.setActivity(b, failed(20), undefined);
      expect(passed(store, a, b, other)).toEqual([true, false, false]);
      store.setActivity(c, failed(30), undefined);
      expect(passed(store, a, b, c)).toEqual([true, true, false]);

      // The person goes on in the last one, then deletes it.
      store.markSeen(c, 40);
      store.setActivity(c, undefined, undefined);
      store.setActivity(c, { kind: 'done', at: 50 }, undefined);
      expect(passed(new TopicStore(file), a, b, c)).toEqual([true, true, false]);
      store.delete(c);
      expect(passed(new TopicStore(file), a, b)).toEqual([true, true]);
      // The same outcome told again changes nothing.
      store.setActivity(a, failed(10), undefined);
      expect(passed(store, a, b)).toEqual([true, true]);
    });

    it('takes the mark off one that fails again, and off one that goes on', () => {
      const store = new TopicStore(file);
      const [a, b] = [runOf(store, 'a1b2c3'), runOf(store, 'a1b2c3')];
      store.setActivity(a, failed(10), undefined);
      store.setActivity(b, failed(20), undefined);
      store.setActivity(a, undefined, undefined);
      expect(passed(store, a, b)).toEqual([false, false]);
      store.setActivity(a, failed(30), undefined);
      expect(passed(store, a, b)).toEqual([false, true]);
    });

    it('waits for a failure that is still being retried, and leaves runs of no known task alone', () => {
      const store = new TopicStore(file);
      const [a, b, x, y] = [runOf(store, 'a1b2c3'), runOf(store, 'a1b2c3'), runOf(store, undefined), runOf(store, undefined)];
      store.setActivity(a, failed(10), undefined);
      store.setActivity(b, failed(20), { attempt: 1, max: 3, at: 25 });
      expect(passed(store, a, b)).toEqual([false, false]);
      store.setActivity(b, failed(20), undefined);
      expect(passed(store, a, b)).toEqual([true, false]);
      store.setActivity(x, failed(10), undefined);
      store.setActivity(y, failed(20), undefined);
      expect(passed(store, x, y)).toEqual([false, false]);
    });

    it('tells them apart in a file written before the mark existed', () => {
      const row = (at: number) => ({ title: '[cc] ⏰ CI', lastAt: at, scheduled: true, task: 'a1b2c3', outcome: failed(at) });
      fs.writeFileSync(file, JSON.stringify({ aaaaaaaa: row(10), bbbbbbbb: row(30), cccccccc: row(20) }));
      expect(passed(new TopicStore(file), 'aaaaaaaa', 'bbbbbbbb', 'cccccccc')).toEqual([true, false, true]);
    });
  });

  it('recognises the scheduled runs a file written before the flag existed', () => {
    // `openScheduledConversation` names a run `[agent] ⏰ <task> · <time>` and the automatic
    // namer never replaces that title, so it is the one trace an older file has left.
    fs.writeFileSync(
      file,
      JSON.stringify({
        aaaaaaaa: { title: '[cc] ⏰ Morning CI · 2026-11-04 08:00', lastAt: 5 },
        bbbbbbbb: { title: '[cc] a clock in the middle ⏰ is not a run', lastAt: 4 },
        cccccccc: { title: '⏰ no agent tag, so not one of ours', lastAt: 3 },
      })
    );

    const store = new TopicStore(file);
    expect(store.get('aaaaaaaa')?.scheduled).toBe(true);
    expect(store.get('bbbbbbbb')).not.toHaveProperty('scheduled');
    expect(store.get('cccccccc')).not.toHaveProperty('scheduled');
    // Adopted once, into the file: the next start does not have to guess again.
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).aaaaaaaa.scheduled).toBe(true);
  });

  it('starts empty on a corrupt file rather than taking the daemon down, and keeps the file', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.writeFileSync(file, 'not json at all');
    const store = new TopicStore(file);
    expect(store.list()).toEqual([]);
    expect(store.complete).toBe(false);
    store.create();
    const [copy, ...more] = fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.damaged-'));
    expect(more).toEqual([]);
    expect(fs.readFileSync(path.join(path.dirname(file), copy!), 'utf8')).toBe('not json at all');
  });

  it('keeps the list it had when a write is cut short by a full disk', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new TopicStore(file);
    const kept = store.create('kept');
    const write = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((to, data) => {
      write(to, String(data).slice(0, 20));
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    store.create('lost');
    expect(warn).toHaveBeenCalledWith('[webui] could not save the topic list:', expect.stringContaining('ENOSPC'));
    expect(new TopicStore(file).list().map((t) => t.id)).toEqual([kept.id]);
    // Nothing half-written is left beside it, and only the operator reads it.
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('gives up no topic at the usual ceiling while a damaged list waits to be repaired', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A first start is not a damaged one.
    const first = new TopicStore(file, 10);
    for (let i = 0; i < 10; i++) first.create();
    expect(first.full()).toBe(true);

    fs.writeFileSync(file, '{');
    const store = new TopicStore(file, 10);
    for (let i = 0; i < 19; i++) store.create();
    expect(store.full()).toBe(false);
    store.create();
    expect(store.full()).toBe(true);
    // Still so after a restart, until the copy is gone.
    expect(new TopicStore(file, 11).full()).toBe(false);
    for (const n of fs.readdirSync(path.dirname(file))) {
      if (n.includes('.damaged-')) fs.rmSync(path.join(path.dirname(file), n));
    }
    expect(new TopicStore(file, 11).full()).toBe(true);
  });

  it('drops malformed entries rather than trusting them', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        'aaaaaaaa': { title: 'good', lastAt: 5 },
        'not-an-id': { title: 'bad', lastAt: 5 },
        'bbbbbbbb': 'not an object',
        'cccccccc': { title: 42, lastAt: 'soon' },
      })
    );
    const store = new TopicStore(file);
    expect(store.list().map((t) => t.id).sort()).toEqual(['aaaaaaaa', 'cccccccc']);
    // The salvageable one keeps what was readable and defaults the rest.
    expect(store.get('cccccccc')).toEqual({ id: 'cccccccc', title: '', lastAt: 0 });
  });

  it('promotes a sub-agent topic to a main topic, persists it, keeps its own children, and is idempotent', () => {
    const store = new TopicStore(file);
    const parent = store.create('parent');
    const child = store.create('child', parent.id);
    const grandchild = store.create('grandchild', child.id);

    expect(store.promote('deadbeef')).toBe(false);
    expect(store.promote(parent.id)).toBe(true);
    expect(store.get(parent.id)?.parent).toBeUndefined();

    expect(store.promote(child.id)).toBe(true);
    expect(store.get(child.id)?.parent).toBeUndefined();
    expect(store.get(grandchild.id)?.parent).toBe(child.id);

    // Persisted across reload, and idempotent on an already top-level topic.
    const reloaded = new TopicStore(file);
    expect(reloaded.get(child.id)?.parent).toBeUndefined();
    expect(reloaded.get(grandchild.id)?.parent).toBe(child.id);
    expect(reloaded.promote(child.id)).toBe(true);
  });
});
