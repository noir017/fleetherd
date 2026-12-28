import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gate, LONG, useWorlds, World } from './iterate-world.test-helpers.js';

/** An iteration whose jobs are done in the directory itself (`inPlace`), from end to end: a directory that is no repository, and agents that write in it. */

useWorlds();

const book = (w: World, name = ''): string => path.join(w.root, 'book', name);
const DONE = (n: number): string => `chapter ${n} is there`;

async function writing(settings: Record<string, unknown> = {}, jobs = ['Chapter 1', 'Chapter 2']): Promise<World> {
  const w = new World();
  fs.mkdirSync(book(w));
  fs.writeFileSync(book(w, 'outline.md'), 'one, two\n');
  await w.create({ dir: `${book(w)}/`, direction: '', inPlace: true, settings });
  w.acts.worker = async (t) => {
    fs.writeFileSync(book(w, `${t.n}.txt`), 'once\n');
    expect((await w.handIn('worker', ['done'], DONE(t.n!))).text).toBe(`#${t.n} is handed in; end your turn`);
  };
  // Added before it is started, as on the page.
  await w.op({ op: 'add', text: jobs.join('\n'), each: true });
  expect((await w.panel.detail(w.id))!.row).toMatchObject({ status: 'draft', ready: true });
  await w.op({ op: 'start' });
  return w;
}
/** What was posted in the main topic, but for the card of each day. */
const posts = (w: World): string[] => w.posts.filter((p) => !p.startsWith('**Results'));
const over = (w: World) => w.service.deps.store.records(w.id).map((r) => `${r.key} ${r.outcome}`);

describe('jobs done in the directory itself', () => {
  it('are done one after another there, whatever it is, with nothing of the gateway’s in it and nobody asked in between', async () => {
    const w = await writing({ rules: { work: 'By the outline.' } });
    expect(w.it).toMatchObject({ project: { host: 'local', dir: book(w) }, settings: { merge: 'all', verify: 'none', look: { when: 'never' } }, status: 'running' });
    await w.until(() => over(w).length === 2, 'both done');
    expect(over(w)).toEqual(['1 landed', '2 landed']);
    expect(w.to('worker').map((s) => [s.n, s.text.includes('By the outline.')])).toEqual([[1, true], [2, true]]);
    expect(w.renewed.map((r) => [r.role, r.cwd])).toEqual(expect.arrayContaining([['worker', book(w)], ['main', book(w)]]));
    expect([w.to('pick'), w.to('reviewer'), w.to('main')]).toEqual([[], [], []]);
    expect(fs.readdirSync(book(w)).sort()).toEqual(['1.txt', '2.txt', 'outline.md']);
    expect(fs.readdirSync(w.it.home)).toEqual(['direction.md']);
    await w.pass(3 * 60 * 60_000);
    expect([w.to('worker').length, w.it.status, posts(w)]).toEqual([2, 'running', []]);
    // One more is begun as it is added.
    await w.op({ op: 'add', text: 'Chapter 3' });
    await w.until(() => over(w).length === 3, 'the third');
  }, LONG);

  it('are done once each when the gateway goes away at any point of them', async () => {
    const w = await writing({ verify: 'all', merge: 'ask' }, ['Chapter 1']);
    const [writes, checks] = [gate(), gate()];
    const { worker } = w.acts;
    w.acts.worker = async (t, n) => {
      if (n === 1) await writes.wait;
      await worker(t, n);
    };
    w.acts.reviewer = async (_t, n) => {
      if (n === 1) await checks.wait;
      await w.handIn('reviewer', ['verdict', 'pass'], 'reads well');
    };
    await w.until(() => w.to('worker').length === 1, 'at work');
    w.boot();
    writes.open();
    await w.until(() => w.to('reviewer').length === 1, 'under check');
    expect(w.to('reviewer')[0]!.text).toContain(DONE(1));
    w.boot();
    checks.open();
    await w.until(() => w.it.entries[0]?.shelf === 'waiting', 'waiting for the person');
    w.boot();
    await w.pass(60 * 60_000);
    expect(w.it.entries[0]).toMatchObject({ n: 1, commit: 'hand-in 1', checks: 1, verdict: { verdict: 'pass' } });
    await w.op({ op: 'accept', items: [1] });
    expect(over(w)).toEqual(['1 landed']);
    expect(w.posts.filter((p) => p.includes('is done and waits for you'))).toHaveLength(1);
  }, LONG);

  it('wait for what their agent handed out, however long that takes, and remind it of nothing meanwhile', async () => {
    const w = await writing({}, ['Chapter 1']);
    const { worker } = w.acts;
    w.acts.worker = () => void w.subAgents.add(w.key('worker'));
    await w.until(() => w.to('worker').length === 1 && !w.running.size, 'handed out');
    await w.pass(5 * 60 * 60_000);
    expect([w.to('worker').length, w.it.lines[0]?.phase]).toEqual([1, 'work']);
    // The card on what became of it wakes the agent, which hands in.
    const key = w.key('worker');
    w.subAgents.delete(key);
    w.turn(key, () => worker(w.to('worker')[0]!, 1));
    await w.until(() => over(w).length === 1, 'handed in');
    expect([over(w), w.to('worker').length]).toEqual([['1 landed'], 1]);
  }, LONG);

  it('hold up the rest once one is stuck, say so, and go on as the person decides: with it as it is, sent back, or without it', async () => {
    const w = await writing({}, ['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4']);
    const { worker } = w.acts;
    const stuck = new Set([1, 2, 3]);
    w.acts.worker = (t, n) => (stuck.has(t.n!) ? 'The outline does not say how it goes on.' : worker(t, n));
    const held = async (n: number): Promise<void> => {
      await w.until(() => w.it.entries.some((e) => e.n === n && e.shelf === 'blocked'), `job ${n} stuck`);
      await w.pass(6 * 60 * 60_000);
      expect(posts(w).at(-1)).toMatch(new RegExp(`\\*\\*Job ${n} got no further\\*\\*: Chapter ${n}\\n\\nThe outline does not say`));
      expect(w.to('worker').every((s) => s.n! <= n)).toBe(true);
    };
    await held(1);
    expect(w.to('worker')).toHaveLength(3);
    const row = async () => (await w.panel.detail(w.id))!.row;
    expect(await row()).toMatchObject({ held: { n: 1, title: 'Chapter 1', note: 'The outline does not say how it goes on.' }, counts: { doneToday: 0 } });
    await w.op({ op: 'accept', items: [1] });
    await held(2);
    stuck.delete(2);
    const began = w.renewed.length;
    await w.op({ op: 'back', item: 2, text: 'They part at the river.' });
    await w.until(() => over(w).includes('2 landed'), 'the second done after all');
    const again = w.to('worker').filter((s) => s.n === 2).at(-1)!;
    expect(again.text).toMatch(/^The person has looked at it and wants it changed:\n\nThey part at the river\./);
    await held(3);
    // In the conversation it had: none but the third's began anew since.
    expect(w.renewed.slice(began).every((r) => r.title.includes('Chapter 3'))).toBe(true);
    await w.op({ op: 'refuse', item: 3, reason: 'we skip it' });
    await w.until(() => over(w).includes('4 landed'), 'the last');
    expect(over(w)).toEqual(expect.arrayContaining(['1 landed', '2 landed', '3 refused', '4 landed']));
    const recs = w.service.deps.store.records(w.id);
    expect(recs.find((r) => r.key === '1')).toMatchObject({ delivery: 'none', verification: 'none', decision: 'bypassed', note: 'The outline does not say how it goes on.' });
    expect(recs.find((r) => r.key === '2')).toMatchObject({ delivery: 'delivered', verification: 'waived' });
    expect(recs.find((r) => r.key === '4')).toMatchObject({ delivery: 'delivered', verification: 'waived' });
    // Job 1 was a manual bypass (undelivered) and job 3 was refused; job 2 succeeded once after send-back (yesterday), job 4 succeeded once today.
    expect((await row()).counts.doneToday).toBe(1);
    expect(w.it.status).toBe('running');
  }, LONG);

  it('preserves valid delivery across disconnect (CLI and fenced block) and never infers delivery from files on disk', async () => {
    const w = await writing({}, ['Chapter 1', 'Chapter 2', 'Chapter 3']);
    w.acts.worker = async (t) => {
      if (t.n === 1) {
        fs.writeFileSync(book(w, '1.txt'), 'cli hand-in\n');
        await w.handIn('worker', ['done'], DONE(1));
        throw new Error('stream disconnected after hand-in');
      }
      if (t.n === 2) {
        fs.writeFileSync(book(w, '2.txt'), 'block hand-in\n');
        return `Finished chapter 2.\n\n\`\`\`iterate done\n${DONE(2)}\n\`\`\``;
      }
      // Job 3 writes a file on disk without handing in and disconnects every time.
      fs.writeFileSync(book(w, '3.txt'), 'unhanded draft\n');
      throw new Error('disconnected before hand-in');
    };
    await w.until(() => w.it.entries.some((e) => e.n === 3 && e.shelf === 'blocked'), 'job 3 blocked after retries');
    const recs = w.service.deps.store.records(w.id);
    expect(recs.find((r) => r.key === '1')).toMatchObject({ outcome: 'landed', delivery: 'delivered', verification: 'waived' });
    expect(recs.find((r) => r.key === '2')).toMatchObject({ outcome: 'landed', delivery: 'delivered', verification: 'waived' });
    expect(recs.find((r) => r.key === '3')).toMatchObject({ outcome: 'waiting', delivery: 'none', verification: 'none', note: 'disconnected before hand-in' });
    expect(fs.existsSync(book(w, '3.txt'))).toBe(true);
    expect((await w.panel.detail(w.id))!.row.counts.doneToday).toBe(2);
  }, LONG);

  it('keeps legacy log records without delivery or verification evidence as needing check without reopening or counting them', async () => {
    const w = await writing({}, ['Chapter 1']);
    await w.until(() => over(w).length === 1, 'chapter 1 done');
    const legacyAt = w.now - 1000;
    w.service.deps.store.save(w.it, [
      { key: '99', at: legacyAt, outcome: 'waiting', title: 'Legacy chapter' },
    ]);
    w.boot();
    expect((await w.panel.detail(w.id))!.row.counts.doneToday).toBe(1);
    expect(w.it.entries).toEqual([]);
    const list = await w.run('main', { kind: 'iterate-records' });
    expect(list.text).toContain('Historical result needs check');
    const detail = await w.run('main', { kind: 'iterate-records', job: '99' });
    expect(detail.text).toContain('Historical result needs check');
  }, LONG);

  it('are looked for only with a direction to go by, by an agent that needs to say no more than what is to be done', async () => {
    const w = new World();
    fs.mkdirSync(book(w));
    w.acts.main = () => w.handIn('main', ['ask'], 'direction:\nWrite the book.').then(() => undefined);
    await w.create({ dir: book(w), direction: '', inPlace: true, settings: { look: { when: 'always' } } });
    await w.until(() => w.it.direction.text === 'Write the book.' && !w.it.turn, 'a draft');
    expect(w.to('main')[0]!.text).not.toMatch(/latest code|commits|\{\w+\}/);
    w.acts.pick = async (_t, n) => void (n === 1 ? await w.handIn('pick', ['next'], 'what: Chapter 1') : await w.handIn('pick', ['none'], 'all there'));
    w.acts.worker = async (t) => void (await w.handIn('worker', ['done'], DONE(t.n!)));
    await w.op({ op: 'start' });
    await w.until(() => over(w).includes('1 landed'), 'one found and done');
    expect(w.to('pick')[0]!.text).not.toMatch(/cleared away|third agent|touches|\{\w+\}/);
  }, LONG);

  it('are set up for a directory that is there, with the settings that say something for it, and deleting it leaves that directory alone', async () => {
    const w = await writing({}, ['Chapter 1']);
    await w.until(() => over(w).length === 1, 'done');
    const no = async (over: Record<string, unknown>): Promise<string> => {
      const r = await w.panel.create({ dir: book(w), inPlace: true, ...over } as never);
      return r.ok ? '' : r.error;
    };
    expect(await no({ dir: book(w, 'nowhere') })).toContain('nowhere');
    expect(await no({ settings: { lines: 2 } })).toContain('has no such setting');
    expect(await w.panel.edit(w.id, { settings: { setup: 'npm ci' } })).toMatchObject({ ok: false, error: expect.stringContaining('has no such setting') });
    expect(await w.panel.create({ dir: w.dir, settings: { merge: 'all' } })).toMatchObject({ ok: false, error: expect.stringContaining('done in the directory itself') });
    // Elsewhere it has to be a repository.
    expect(await w.panel.create({ dir: book(w) })).toMatchObject({ ok: false, error: expect.stringContaining('git repository') });
    const { home } = w.it;
    expect(await w.panel.op(w.id, { op: 'delete', waiting: [] })).toMatchObject({ ok: true, deleted: true });
    expect([fs.existsSync(home), fs.readdirSync(book(w)).sort()]).toEqual([false, ['1.txt', 'outline.md']]);
  }, LONG);
});
