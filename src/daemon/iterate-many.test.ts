import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { jobOf, type Desk, type IterateSettings, type Iteration } from '../core/iterate.js';
import { gate, git, LONG, useWorlds, World, type Sent } from './iterate-world.test-helpers.js';

/** Several iterations of one project, and one that a person keeps to some of its directories. */

useWorlds();

/** Code in `src` goes in by itself. */
const LANDS: Partial<IterateSettings> = { merge: 'paths', paths: ['src'] };

const of = (w: World, id: string): Iteration => w.service.get(id)!;
const copy = (w: World, id: string, name: string): string => path.join(of(w, id).home, name);
const landed = (w: World, id: string): number => of(w, id).recent.filter((r) => r.outcome === 'landed').length;
const hand = (w: World, id: string, desk: Desk, words: string[], text: string, n?: number): Promise<unknown> =>
  w.service.handle(w.service.keyOf(of(w, id), desk, n), { kind: 'iterate-hand-in', words, text }, false);
const row = (w: World, id: string) => w.panel.list().rows.find((r) => r.id === id)!;
const everybody = (w: World, ids: readonly string[]): Record<string, string> => Object.fromEntries(ids.map((id) => [of(w, id).name, `${of(w, id).status} ${of(w, id).pause?.note ?? ''}`.trim()]));

async function make(w: World, name: string | undefined, settings: Partial<IterateSettings> = LANDS): Promise<string> {
  return (await w.create({ ...(name ? { name } : {}), settings })).row.id;
}

/** Agents that do what they are asked for whichever iteration it is, `jobs` for each. */
function team(w: World, jobs: number, files: (it: Iteration, n: number) => Record<string, string>): void {
  w.acts.pick = async ({ id = '' }: Sent) => {
    const { items, name } = of(w, id);
    if (items < jobs) await hand(w, id, 'pick', ['next'], `what: Job ${items + 1} of ${name}\nevidence: e\ndone: d\nverify: v`);
    await hand(w, id, 'pick', ['none'], 'nothing else');
  };
  w.acts.worker = ({ id = '' }: Sent) => {
    const it = of(w, id);
    const { n } = jobOf(it)!;
    w.commit(copy(w, id, 'work'), files(it, n), `${it.name} ${n}`);
  };
  w.acts.reviewer = async ({ id = '' }: Sent) => {
    const { n, checks } = jobOf(of(w, id))!;
    fs.writeFileSync(path.join(of(w, id).home, 'evidence', `${n}-${checks}`, 'seen.txt'), 'it works\n');
    await hand(w, id, 'reviewer', ['verdict', 'pass'], 'it works');
  };
}

const start = async (w: World, ...ids: string[]): Promise<void> => {
  for (const id of ids) expect(await w.panel.op(id, { op: 'start' })).toMatchObject({ ok: true });
};

describe('several iterations of one project', () => {
  it('can be made, each with a name to tell it by, and one that ended can be taken up again beside another', async () => {
    const w = new World();
    const [a, b, c] = [await make(w, undefined), await make(w, undefined), await make(w, 'app')];
    expect([a, b, c].map((id) => of(w, id).name)).toEqual(['app', 'app 2', 'app']);
    expect(new Set([a, b, c].map((id) => of(w, id).project.dir))).toEqual(new Set([w.dir]));
    team(w, 0, () => ({}));
    await start(w, a);
    expect(await w.panel.op(a, { op: 'end' })).toMatchObject({ ok: true });
    expect(await w.panel.op(a, { op: 'resume' })).toMatchObject({ ok: true });
    expect(of(w, a).status).toBe('running');
  });

  it.each([
    ['a remote', { remote: true }],
    ['no remote', { remote: false }],
  ])('merge one at a time, so that nothing is lost and no check is run again: with %s', async (_what, o) => {
    const w = new World(o);
    const ids = [await make(w, 'one', { ...LANDS, checks: ['check'] }), await make(w, 'two', { ...LANDS, checks: ['check'] })];
    let [now, most, runs] = [0, 0, 0];
    w.command = async () => {
      runs++;
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 40));
      now--;
      return 0;
    };
    team(w, 3, ({ name }, n) => ({ [`src/${name}-${n}.ts`]: 'x\n' }));
    await start(w, ...ids);
    await w.until(() => ids.every((id) => landed(w, id) === 3), 'all six in');
    expect([most, runs]).toEqual([1, 6]);
    expect(everybody(w, ids)).toEqual({ one: 'running', two: 'running' });
    const jobs = ['one 1', 'one 2', 'one 3', 'two 1', 'two 2', 'two 3'];
    expect(w.log().filter((s) => /^(?:one|two) \d$/.test(s)).sort()).toEqual(jobs);
    expect(w.log().filter((s) => s.startsWith('Merge: ')).map((s) => s.slice('Merge: '.length)).sort()).toEqual(jobs);
  }, LONG);

  it('wait for each other\'s merges, say so, and are not held up by a job that is called off meanwhile', async () => {
    const w = new World();
    const held = gate();
    const [a, b] = [await make(w, 'one', { ...LANDS, checks: ['check'] }), await make(w, 'two', { merge: 'ask' })] as const;
    let checks = 0;
    w.command = async () => {
      checks++;
      await held.wait;
      return 0;
    };
    team(w, 1, ({ name }, n) => ({ [`src/${name}-${n}.ts`]: 'x\n' }));
    await start(w, a);
    await w.until(() => checks === 1, 'the first in its checks');
    await start(w, b);
    await w.until(() => row(w, b).lines[0]?.phase === 'merge', 'the second passed its check');
    await vi.waitFor(() => expect(row(w, b)).toMatchObject({ phase: 'merge', wait: { why: 'queue' }, lines: [{ n: 1, wait: { why: 'queue' } }] }));
    expect(row(w, a).lines[0]).not.toHaveProperty('wait');
    // Nothing is said of a merge before it begins.
    expect(jobOf(of(w, b))!.steps!.map((s) => s.what)).toEqual(['work', 'check']);
    expect(await w.panel.op(b, { op: 'skip' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(w.service['locks'].has(`${b}/merge`)).toBe(false));
    expect([row(w, b).lines, row(w, b).wait?.why, landed(w, a)]).toEqual([[], expect.not.stringMatching('queue'), 0]);
    held.open();
    await w.until(() => landed(w, a) === 1, 'the first in');
  }, LONG);

  it.each([1, 2] as const)('do what else there is to do while one waits to merge: %i at a time', async (lines) => {
    const w = new World();
    const held = gate();
    const [a, b] = [await make(w, 'one', { ...LANDS, checks: ['check'] }), await make(w, 'two', { merge: 'ask', lines })] as const;
    let checks = 0;
    w.command = async () => {
      checks++;
      await held.wait;
      return 0;
    };
    team(w, 1, ({ name }, n) => ({ [`src/${name}-${n}.ts`]: 'x\n' }));
    await start(w, a);
    await w.until(() => checks === 1, 'the first in its checks');
    const pick = w.acts.pick;
    w.acts.pick = async (turn, n) => {
      if (of(w, b).items < 2) for (const i of [1, 2]) await hand(w, b, 'pick', ['next'], `what: Job ${i}\nevidence: e\ndone: d\nverify: v\ntouches: src/two-${i}.ts`);
      return pick(turn, n);
    };
    w.acts.worker = (turn) => {
      const { home, name } = of(w, b);
      w.commit(path.join(home, turn.n === 1 || lines === 1 ? 'work' : 'work-2'), { [`src/${name}-${turn.n}.ts`]: 'x\n' }, `${name} ${turn.n}`);
    };
    w.acts.reviewer = async ({ n }) => {
      fs.writeFileSync(path.join(of(w, b).home, 'evidence', `${n}-1`, 'seen.txt'), 'it works\n');
      await hand(w, b, 'reviewer', ['verdict', 'pass'], 'it works', n);
    };
    await start(w, b);
    const merging = (): number => of(w, b).lines.filter((l) => l.phase === 'merge').length;
    await w.until(() => merging() === lines, 'all there is room for passed its check');
    await vi.waitFor(() => expect(row(w, b).lines.map((l) => l.wait?.why)).toEqual(Array(lines).fill('queue')));

    const picked = w.sent.filter((s) => s.id === b && s.role === 'pick').length;
    expect(await w.panel.op(b, { op: 'add', text: 'theirs' })).toMatchObject({ ok: true });
    await w.until(() => w.sent.filter((s) => s.id === b && s.role === 'pick').length > picked && !of(w, b).pick, 'that written out');
    const main = w.service.keyOf(of(w, b), 'main')!;
    w.turn(main, async () => {
      await hand(w, b, 'main', ['add'], 'more of it');
    });
    w.service.personWrote(main, { text: 'more', attachments: [] });
    await w.until(() => of(w, b).talk === undefined, 'what was said taken');
    expect(of(w, b).entries.some((e) => (e.words ?? e.title).includes('more of it'))).toBe(true);
    expect([merging(), of(w, b).status, landed(w, a)]).toEqual([lines, 'running', 0]);

    held.open();
    await w.until(() => landed(w, a) === 1 && [1, 2].every((n) => of(w, b).entries.find((e) => e.n === n)?.shelf === 'waiting'), 'all of them through');
    // Nothing was done twice for it.
    expect(w.sent.filter((s) => s.id === b && s.role === 'worker' && s.n! < 3)).toHaveLength(2);
  }, LONG);

  it('say of one the person took that it waits for another iteration too, and it goes in after a restart', async () => {
    const w = new World();
    const held = gate();
    const [a, b] = [await make(w, 'one', { merge: 'ask' }), await make(w, 'two', { ...LANDS, checks: ['check'] })] as const;
    let checks = 0;
    w.command = async () => {
      checks++;
      await held.wait;
      return 0;
    };
    team(w, 1, ({ name }, n) => ({ [`src/${name}-${n}.ts`]: 'x\n' }));
    await start(w, a);
    await w.until(() => of(w, a).entries[0]?.shelf === 'waiting', 'one that waits for the person');
    await start(w, b);
    await w.until(() => checks === 1, 'the other in its checks');
    await w.panel.op(a, { op: 'accept', items: [1] });
    await w.until(() => w.service.waitsToMerge(a), 'it waits for the other');
    expect((await w.panel.detail(a))!.entries[0]).toMatchObject({ state: 'waiting', item: { state: 'accepted' }, wait: { why: 'queue' } });
    w.cut();
    held.open();
    w.boot();
    await w.until(() => landed(w, a) === 1 && landed(w, b) === 1, 'both in');
    expect(everybody(w, [a, b])).toEqual({ one: 'running', two: 'running' });
  }, LONG);

  it('have the one that comes second at the same file do it over, and both changes are in', async () => {
    const w = new World();
    const ids = [await make(w, 'one'), await make(w, 'two')];
    team(w, 1, () => ({}));
    w.acts.worker = ({ id = '', text }: Sent) => {
      const dir = copy(w, id, 'work');
      const { name } = of(w, id);
      if (text.includes('collides')) {
        expect(() => git(dir, 'merge', '-q', 'main')).toThrow();
        w.commit(dir, { 'src/a.ts': 'one\nboth\n' }, `${name} again`);
      } else w.commit(dir, { 'src/a.ts': `one\n${name}\n` }, `${name} first`);
    };
    // Neither begins its check before the other has committed.
    const both = gate();
    const pass = w.acts.reviewer;
    w.acts.reviewer = async (turn, n) => {
      if (n === 2) both.open();
      await both.wait;
      return pass(turn, n);
    };
    await start(w, ...ids);
    await w.until(() => ids.every((id) => landed(w, id) === 1), 'both in');
    expect(git(w.bare, 'show', 'main:src/a.ts')).toBe('one\nboth');
    expect(w.log().filter((s) => /^\w+ again$/.test(s))).toHaveLength(1);
    expect(everybody(w, ids)).toEqual({ one: 'running', two: 'running' });
  }, LONG);

  it('goes on when another is deleted, of which nothing is left in the project', async () => {
    const w = new World();
    const [a, b] = [await make(w, 'one'), await make(w, 'two', { merge: 'ask' })] as const;
    team(w, 2, ({ name }, n) => ({ [`src/${name}-${n}.ts`]: 'x\n' }));
    await start(w, a, b);
    await w.until(() => landed(w, a) === 2 && of(w, b).entries.filter((e) => e.shelf === 'waiting').length === 2, 'both at rest');
    const { home } = of(w, a);
    expect(await w.panel.op(a, { op: 'delete', waiting: [] })).toEqual({ ok: true, deleted: true });
    expect(fs.existsSync(home)).toBe(false);
    const refs = git(w.dir, 'for-each-ref', '--format=%(refname)', 'refs/iterate').split('\n');
    expect(refs.filter((r) => !r.startsWith(`refs/iterate/${b}/`))).toEqual([]);
    expect(refs).toContain(`refs/iterate/${b}/job/2`);
    await w.panel.op(b, { op: 'accept', items: [1, 2] });
    await w.until(() => landed(w, b) === 2, 'the other one\'s in');
    expect(of(w, b).status).toBe('running');
  }, LONG);
});

describe('commits that went around the program, with several iterations of one project', () => {
  /** Two that wait for the person with a job each, `two` with the very change `one` has. */
  async function alike(): Promise<{ w: World; a: string; b: string }> {
    const w = new World();
    const [a, b] = [await make(w, 'one', { merge: 'ask' }), await make(w, 'two', { merge: 'ask' })];
    team(w, 1, () => ({ 'src/a.ts': 'one\nthe same\n' }));
    await start(w, a, b);
    await w.until(() => [a, b].every((id) => of(w, id).entries[0]?.shelf === 'waiting'), 'a job of each');
    return { w, a, b };
  }

  it('are none when another iteration\'s gateway merged what an agent here had made as well', async () => {
    const { w, a, b } = await alike();
    await w.panel.op(a, { op: 'accept', items: [1] });
    await w.until(() => landed(w, a) === 1, 'the first in');
    await w.service['sync'](b);
    await w.panel.op(b, { op: 'accept', items: [1] });
    await w.until(() => landed(w, b) === 1, 'the second in');
    await w.service['sync'](a);
    expect(everybody(w, [a, b])).toEqual({ one: 'running', two: 'running' });
  }, LONG);

  it('are none either when the gateway went away before it had that on record', async () => {
    const { w, a, b } = await alike();
    const { commit } = of(w, a).entries[0]!;
    await w.panel.op(a, { op: 'accept', items: [1] });
    const other = path.join(w.root, 'other');
    await w.until(() => git(w.bare, 'log', '--format=%H', 'main').includes(commit!) || landed(w, a) === 1, 'the push');
    // As if nobody had written it down.
    const was = of(w, a);
    w.service.deps.store.save({ ...was, recent: [], entries: [{ ...was.entries[0]!, n: 1, title: 't', state: 'waiting', source: 'main', at: 0, commit, shelf: 'accepted', checks: 1, sentBack: 0, conflicts: 0, rechecks: 0 }] });
    vi.spyOn(w.service.deps.store, 'records').mockReturnValue([]);
    await w.service['sync'](b);
    expect(of(w, b).status).toBe('running');
    expect(fs.existsSync(other)).toBe(false);
  }, LONG);

  it('are found when it was an agent that pushed them, and by the iteration whose agent it was', async () => {
    const { w, a, b } = await alike();
    git(copy(w, a, 'work'), 'push', '-q', w.bare, `${of(w, a).entries[0]!.commit}:refs/heads/main`);
    await expect(w.service['sync'](a)).rejects.toThrow();
    expect(of(w, a).pause).toMatchObject({ why: 'foreign', note: expect.stringContaining('one'.concat(' ')) as string });
    // The same change by somebody who was not this gateway: as with one iteration, nobody can tell whose it is.
    await expect(w.service['sync'](b)).rejects.toThrow();
    expect(of(w, b).pause?.why).toBe('foreign');
  }, LONG);

  it('are found although a job of another iteration went in on top of them', async () => {
    const w = new World();
    const [a, b] = [await make(w, 'one'), await make(w, 'two', { merge: 'ask' })] as const;
    team(w, 1, ({ name }, n) => ({ [`src/${name}-${n}.ts`]: 'x\n' }));
    await start(w, b);
    await w.until(() => of(w, b).entries[0]?.shelf === 'waiting', 'a job of the second');
    const dir = copy(w, b, 'work');
    const sha = w.commit(dir, { 'src/sly.ts': 'x\n' }, 'pushed by hand');
    git(dir, 'push', '-q', '-f', w.bare, `${sha}:refs/heads/main`);
    // The first begins from that, and its gateway merges what it did.
    await start(w, a);
    await w.until(() => landed(w, a) === 1, 'the job of the first');
    expect(of(w, a).status).toBe('running');
    await expect(w.service['sync'](b)).rejects.toThrow();
    expect(of(w, b).pause).toMatchObject({ why: 'foreign', note: expect.stringContaining('pushed by hand') as string });
    expect(of(w, b).pause!.note).not.toContain('one 1');
  }, LONG);

  it('are not what the person committed, for either of them', async () => {
    const { w, a, b } = await alike();
    w.push({ 'src/theirs.ts': 'x\n' }, 'by the person');
    for (const id of [a, b]) await w.service['sync'](id);
    expect(everybody(w, [a, b])).toEqual({ one: 'running', two: 'running' });
  }, LONG);
});

describe('an iteration that is kept to some directories', () => {
  /** One job; `does` is what its worker does each time, before it commits all there is. */
  async function bound(only: string[], does: (dir: string, n: number) => void, settings: Partial<IterateSettings> = {}): Promise<{ w: World; id: string }> {
    const w = new World();
    w.commit(w.dir, { 'src/lab/a.ts': 'a\n', 'src/lab/b.ts': 'b\n', 'src/core.ts': 'core\n', 'docs/x.md': 'x\n' }, 'more');
    git(w.dir, 'push', '-q', 'origin', 'main');
    const id = await make(w, 'one', { ...LANDS, only, ...settings });
    team(w, 1, () => ({}));
    w.acts.worker = (_turn, n) => {
      const dir = copy(w, id, 'work');
      does(dir, n);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', `try ${n}`);
    };
    await start(w, id);
    return { w, id };
  }
  const put = (dir: string, file: string, text = 'new\n'): void => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };

  it.each<[string, (dir: string) => void, string]>([
    ['another file beside', (d) => (put(d, 'src/lab/a.ts'), put(d, 'src/core.ts')), 'src/core.ts'],
    ['a document', (d) => (put(d, 'src/lab/a.ts'), put(d, 'docs/x.md')), 'docs/x.md'],
    ['one moved out', (d) => void git(d, 'mv', 'src/lab/a.ts', 'src/a2.ts'), 'src/a2.ts'],
    ['one moved in', (d) => void git(d, 'mv', 'src/core.ts', 'src/lab/core.ts'), 'src/core.ts'],
    ['one deleted', (d) => (put(d, 'src/lab/a.ts'), fs.rmSync(path.join(d, 'src/core.ts'))), 'src/core.ts'],
    ['a name in other letters', (d) => put(d, 'src/Lab/a.ts'), 'src/Lab/a.ts'],
    ['a name that only begins the same, with a space in it', (d) => put(d, 'src/lab 2/ü.ts'), 'src/lab 2/ü.ts'],
    ['a way round through a link', (d) => (fs.symlinkSync('../..', path.join(d, 'src/lab/up')), fs.writeFileSync(path.join(d, 'src/lab/up/src/core.ts'), 'by the link\n')), 'src/core.ts'],
  ])('sends a job back that changed %s, and takes it once that is put right', async (_what, does, wrong) => {
    const { w, id } = await bound(['src/lab'], (dir, n) => {
      if (n === 1) return does(dir);
      git(dir, 'reset', '-q', '--hard', of(w0.w, w0.id).entries[0]!.base!);
      put(dir, 'src/lab/a.ts', 'right\n');
    });
    const w0 = { w, id };
    await w.until(() => landed(w, id) === 1, 'the job in');
    const texts = w.sent.filter((s) => s.role === 'worker').map((s) => s.text);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain(`: ${wrong}\n`);
    expect(w.sent.filter((s) => s.role === 'reviewer')).toHaveLength(1);
    const changed = git(w.bare, 'diff', '--name-only', '--no-renames', git(w.dir, 'rev-parse', 'main'), 'main').split('\n');
    expect(changed).toEqual(['src/lab/a.ts']);
  }, LONG);

  it('lets a job through that stays in them, a link and a deletion among it', async () => {
    const { w, id } = await bound(['src/lab', 'docs/x.md'], (d) => {
      fs.rmSync(path.join(d, 'src/lab/b.ts'));
      fs.symlinkSync('a.ts', path.join(d, 'src/lab/link'));
      put(d, 'docs/x.md');
    });
    await w.until(() => landed(w, id) === 1, 'the job in');
    expect(w.sent.filter((s) => s.role === 'worker')).toHaveLength(1);
  }, LONG);

  it('never has a merge go in by itself that changes something else after all, but the person may take it', async () => {
    const { w, id } = await bound(['src/lab'], (d) => put(d, 'src/lab/a.ts', 'a\nmore\n'));
    // Moved meanwhile by somebody else: git takes the change along to where the file is now.
    await w.until(() => row(w, id).lines[0]?.phase === 'check', 'the check');
    const other = path.join(w.root, 'other');
    w.push({ 'src/z.ts': 'z\n' }, 'by the person');
    git(other, 'mv', 'src/lab/a.ts', 'src/moved.ts');
    git(other, 'commit', '-q', '-m', 'moved');
    git(other, 'push', '-q', 'origin', 'main');
    await w.until(() => of(w, id).entries[0]?.shelf !== undefined || landed(w, id) === 1, 'the merge tried');
    expect(of(w, id).entries[0]).toMatchObject({ shelf: 'waiting' });
    await w.panel.op(id, { op: 'accept', items: [1] });
    await w.until(() => landed(w, id) === 1, 'the job in');
    expect(git(w.bare, 'show', 'main:src/moved.ts')).toBe('a\nmore');
  }, LONG);
});
