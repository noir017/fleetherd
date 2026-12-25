import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IterateItem } from '../core/iterate.js';
import { FileReach } from './file-reach.js';
import { IterateCopies } from './iterate-git.js';
import { commit, git, never, pushFrom, repository, rig, snapshot, useRigs, type Rig } from './iterate-git.test-helpers.js';
import { agentMark } from './iterate-strays.js';
import { copyDir, FOLLOW } from './iterate-tree.js';
import { localWorkspace } from './workspace.js';

/**
 * The one repository an iteration's copies are working trees of: what each leaves alone of the others, what
 * an agent can do to it, and the results that are kept in the person's. What a copy itself has to be is in
 * iterate-git.test.ts, and how the three clones of before become this in iterate-moved.test.ts.
 */

const tmp = useRigs('fleetherd-iterate-repo-');

const FOUR = ['main', 'merge', 'work', 'check'] as const;
const repo = (r: Rig): string => path.join(r.home, 'repo.git');
const waits = { lands: () => false };
/** Its own lines only: test files share a process, and a timer of another one may speak meanwhile. */
async function quietly<T>(fn: (said: () => string) => Promise<T>): Promise<T> {
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await fn(() => warned.mock.calls.flat().map(String).filter((l) => l.startsWith('[iterate]')).join('\n'));
  } finally {
    warned.mockRestore();
  }
}
const kept = (r: Rig): string[] => git(r.dir, 'for-each-ref', '--format=%(refname:lstrip=3) %(objectname)', 'refs/iterate/abc123/job').split('\n').filter(Boolean);
/** The working trees git knows of, by the repository's word. */
const trees = (r: Rig): string[] =>
  git(repo(r), 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length)).filter((d) => d !== repo(r)).sort();

describe('the copies of an iteration', () => {
  it('are working trees of one repository that has no remote, each job on a branch of its own, the project\'s on none', async () => {
    const r = rig({ remote: true });
    expect(await r.merge(await r.job(1, { 'src/b.ts': 'two\n' }), waits)).toEqual({ kind: 'ready' });
    await r.prepare({ n: 2, checks: 0 } as IterateItem);
    expect(trees(r)).toEqual(FOUR.map((n) => path.join(r.home, n)).sort());
    for (const name of FOUR) {
      const dir = r.c.dir(name);
      expect(fs.lstatSync(path.join(dir, '.git')).isFile()).toBe(true);
      expect(fs.realpathSync(path.resolve(dir, git(dir, 'rev-parse', '--git-common-dir')))).toBe(fs.realpathSync(repo(r)));
    }
    expect(git(repo(r), 'remote')).toBe('');
    expect(FOUR.map((n) => git(r.c.dir(n), 'rev-parse', '--abbrev-ref', 'HEAD'))).toEqual(['HEAD', 'HEAD', 'iterate-2', 'HEAD']);
    expect(git(r.c.dir('work'), 'rev-parse', 'main')).toBe(r.main);
  });

  it('have their directories from one function, and a second line works beside the first in its own', async () => {
    expect([copyDir('main', 2), copyDir('merge', 3), copyDir('work'), copyDir('check'), copyDir('work', 2), copyDir('check', 3)]).toEqual(['main', 'merge', 'work', 'check', 'work-2', 'check-3']);
    expect(agentMark('/home/me/.fleetherd/iterate/abc123/work-2')).toEqual({ ITERATION_COPY: '/home/me/.fleetherd/iterate/abc123/work-2' });
    for (const no of ['work-9x', 'work-0', 'merge-2', 'repo.git']) expect(agentMark(`/home/me/.fleetherd/iterate/abc123/${no}`)).toEqual({});
    const r = rig({ remote: true });
    const one = await r.job(1, { 'src/b.ts': 'two\n' });
    const two = { ...one, n: 2, title: 'job 2', commit: undefined } as IterateItem;
    await r.c.prepare(two, r.main!, undefined, never, 2);
    expect(r.c.dir('work', 2)).toBe(path.join(r.home, 'work-2'));
    two.commit = commit(r.c.dir('work', 2), { 'src/c.ts': 'three\n' }, 'job 2');
    expect(await r.c.work(two, 2)).toEqual({ head: two.commit, files: ['src/c.ts'], dirty: [] });
    await r.c.check(two, r.main!, undefined, never, 2);
    expect(git(r.c.dir('check', 2), 'rev-parse', 'HEAD')).toBe(two.commit);
    expect((await r.c.work(one)).head).toBe(one.commit);
    expect(await r.merge(two, { line: 2 })).toMatchObject({ kind: 'landed' });
    expect(await r.merge(one)).toMatchObject({ kind: 'landed' });
    expect(git(r.bare, 'log', '--format=%s', 'main').split('\n')).toEqual(expect.arrayContaining(['Merge: job 1', 'Merge: job 2']));
    await r.c.remove();
    expect(fs.existsSync(r.home)).toBe(false);
  });

  it('are merged in without a hand on the one that is read, whatever is going on there', async () => {
    const r = rig({ remote: true });
    const main = r.c.dir('main');
    const job = await r.job(1, { 'src/a.ts': 'mine\n' });
    fs.writeFileSync(path.join(main, 'src/a.ts'), 'being looked at\n');
    fs.writeFileSync(path.join(main, 'note.txt'), 'x');
    const before = (): unknown => [git(main, 'rev-parse', 'HEAD'), git(main, 'status', '--porcelain'), git(main, 'diff'), fs.statSync(path.join(main, 'README.md')).mtimeMs];
    const was = before();
    expect(await r.merge(job, { ...waits, checks: ['test "$(cat src/a.ts)" = mine'] })).toEqual({ kind: 'ready' });
    const theirs = pushFrom(r, { 'src/a.ts': 'theirs\n' }, 'theirs');
    expect(await r.merge(job)).toEqual({ kind: 'conflict', main: theirs, files: ['src/a.ts'] });
    expect(before()).toEqual(was);
    // The worker has the new commit beside its own, and nobody else's branch was moved for it.
    expect(git(r.c.dir('work'), 'rev-parse', 'main')).toBe(theirs);
    expect(git(r.c.dir('work'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('iterate-1');
  });

  it('give a job its branch, though somebody has that checked out elsewhere', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    expect(await r.merge(job, waits)).toEqual({ kind: 'ready' });
    await r.prepare({ n: 2, checks: 0 } as IterateItem);
    const main = r.c.dir('main');
    // The main agent has a look at what waits, and at the project's branch.
    git(main, 'checkout', '-q', 'iterate-1');
    git(r.c.dir('check'), 'checkout', '-q', 'main');
    const theirs = pushFrom(r, { 'src/b.ts': 'theirs\n' }, 'theirs');
    job.rework = 'conflict';
    await r.prepare(job);
    commit(r.c.dir('work'), { 'src/d.ts': 'x\n' }, 'more');
    expect(git(r.c.dir('work'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('iterate-1');
    expect(git(r.c.dir('work'), 'rev-parse', 'main')).toBe(theirs);
    // They see what they had checked out, not somebody else's commits as changes of theirs.
    for (const name of ['main', 'check'] as const) expect(git(r.c.dir(name), 'status', '--porcelain')).toBe('');
    expect(git(main, 'rev-parse', 'HEAD')).toBe(job.commit);
  });

  it('keep what each one\'s setup left from being taken for somebody\'s work, beside what the others\' did', async () => {
    const r = rig({ setup: 'mkdir -p "gen $(basename "$PWD")" && touch "gen $(basename "$PWD")/x"' });
    await r.job(1, { 'src/b.ts': 'two\n' });
    fs.appendFileSync(path.join(repo(r), 'info', 'exclude'), '/theirs\n');
    for (const name of ['work', 'check'] as const) fs.writeFileSync(path.join(r.c.dir(name), 'theirs'), 'x');
    expect(await r.merge(await r.job(2, { 'src/c.ts': 'x\n' }), waits)).toEqual({ kind: 'ready' });
    await r.c.showMain(r.main!, r.setup, never);
    fs.writeFileSync(path.join(r.c.dir('work'), 'theirs'), 'x');
    expect(git(r.c.dir('work'), 'status', '--porcelain')).toBe('');
    expect(git(r.c.dir('check'), 'status', '--porcelain')).toBe('');
    expect(fs.readFileSync(path.join(repo(r), 'info', 'exclude'), 'utf8').split('\n').filter((l) => l.includes('gen')).length).toBeLessThanOrEqual(4);
  });

  it('have their dependencies for as long as they are used', async () => {
    const r = rig({ setup: 'mkdir -p node_modules/lib && touch node_modules/lib/x' });
    const has = (): string[] => FOUR.filter((n) => fs.existsSync(path.join(r.c.dir(n), 'node_modules')));
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    await r.c.showMain(r.main!, r.setup, never);
    const seen = path.join(r.root, 'seen');
    expect(await r.merge(job, { ...waits, checks: [`test -e node_modules/lib/x && touch '${seen}'`] })).toEqual({ kind: 'ready' });
    expect(fs.existsSync(seen)).toBe(true);
    expect(has()).toEqual(['main', 'work', 'check']);
    expect(fs.readdirSync(r.c.dir('merge'))).toEqual(['.git']);
    fs.writeFileSync(path.join(r.c.dir('work'), 'left.txt'), 'not committed');
    for (const name of ['work', 'check'] as const) await r.c.leave(name);
    expect(has()).toEqual(['main']);
    // The code stays to be looked at, and what nobody committed.
    expect(fs.existsSync(path.join(r.c.dir('work'), 'src/b.ts'))).toBe(true);
    expect(fs.existsSync(path.join(r.c.dir('work'), 'left.txt'))).toBe(true);
  });

  it('are all a topic\'s file window reaches of it: each its own directory, not the repository nor the others', async () => {
    const r = rig();
    await r.job(1, { 'src/b.ts': 'two\n' });
    const reach = new FileReach({ roots: [], machines: () => [], machine: () => undefined, workspaceForRef: () => localWorkspace(r.c.dir('work')) });
    const { roots } = await reach.of({ kind: 'topic', ref: { platform: 'web', channel: 'main', thread: 't1' } as never });
    expect([...new Set(roots.map((x) => x.path))]).toEqual([r.c.dir('work')]);
  });
});

describe('what passed its check', () => {
  it('is in the person\'s repository under a name of its own, and nothing else there is another byte', async () => {
    const r = rig({ remote: true });
    git(r.dir, 'worktree', 'add', '-q', '-b', 'mine', path.join(r.root, 'tree'));
    fs.writeFileSync(path.join(r.dir, 'src/a.ts'), 'staged\n');
    git(r.dir, 'add', '-A');
    git(r.dir, 'config', 'core.logAllRefUpdates', 'always');
    const before = [repository(r.dir), snapshot(r.dir)];
    const item = { n: 1, checks: 0 } as IterateItem;
    await r.prepare(item);
    expect(kept(r)).toEqual([]);
    // From when it is handed to its check: whoever does that has its hands on the only other copy.
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    expect(kept(r)).toEqual([`job/1 ${job.commit}`]);
    expect(await r.merge(job, waits)).toEqual({ kind: 'ready' });
    // Checked once more at another commit: that is the one.
    await r.prepare(job);
    job.commit = commit(r.c.dir('work'), { 'src/c.ts': 'x\n' }, 'more');
    expect(await r.merge(job, waits)).toEqual({ kind: 'ready' });
    expect(kept(r)).toEqual([`job/1 ${job.commit}`]);
    r.jobs = [];
    await r.sync();
    expect(kept(r)).toEqual([]);
    expect([repository(r.dir), snapshot(r.dir)]).toEqual(before);
  });

  it.each<[string, (r: Rig) => void]>([
    ['its repository', (r) => fs.rmSync(repo(r), { recursive: true })],
    ['all of its directory', (r) => fs.rmSync(r.home, { recursive: true })],
    ['the objects in its repository', (r) => fs.rmSync(path.join(repo(r), 'objects'), { recursive: true })],
  ])('goes in, or back to its worker, after %s is gone', async (_what, wreck) => {
    const r = rig({ remote: true });
    const [good, clash] = [await r.job(1, { 'src/b.ts': 'two\n' }), await r.job(2, { 'src/a.ts': 'mine\n' })];
    for (const job of [good, clash]) expect(await r.merge(job, { ...waits, onHand: false })).toEqual({ kind: 'ready' });
    const theirs = pushFrom(r, { 'src/a.ts': 'theirs\n' }, 'theirs');
    await quietly(async () => {
      wreck(r);
      expect(await r.merge(good, { onHand: false, checks: ['test -e src/b.ts'] })).toMatchObject({ kind: 'landed' });
      wreck(r);
      expect(await r.merge(clash, { onHand: false })).toMatchObject({ kind: 'conflict', files: ['src/a.ts'] });
      wreck(r);
      clash.rework = 'conflict';
      await r.prepare(clash);
    });
    const work = r.c.dir('work');
    expect([git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', '--abbrev-ref', 'HEAD')]).toEqual([clash.commit, 'iterate-2']);
    expect(git(work, 'merge-base', '--is-ancestor', theirs, 'main')).toBe('');
    expect(git(r.bare, 'show', 'main:src/b.ts')).toBe('two');
  }, 60_000);

  it('goes in from the worker\'s hands too, when its copy went with the repository after the check', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/a.ts': 'mine\n' });
    expect(await r.merge(job, waits)).toEqual({ kind: 'ready' });
    const theirs = pushFrom(r, { 'src/a.ts': 'theirs\n' }, 'theirs');
    await quietly(async () => {
      fs.rmSync(repo(r), { recursive: true });
      expect(await r.merge(job)).toMatchObject({ kind: 'conflict', main: theirs });
    });
    const work = r.c.dir('work');
    expect([git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'main'), git(work, 'status', '--porcelain')]).toEqual([job.commit, theirs, '']);
    expect(git(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('iterate-1');
  });

  it('is waited for by nobody when it cannot be kept: it goes in at once if it may, and else says so and is not lost', async () => {
    const r = rig({ remote: true });
    // As with a full disk, or a directory of another user's: git can write no ref of ours there.
    const locked = [1, 2].map((n) => path.join(r.dir, '.git/refs/iterate/abc123/job', `${n}.lock`));
    fs.mkdirSync(path.dirname(locked[0]!), { recursive: true });
    for (const f of locked) fs.writeFileSync(f, '');
    const one = await quietly(async (said) => {
      const job = await r.job(1, { 'src/b.ts': 'two\n' });
      expect(await r.merge(job, waits)).toEqual({ kind: 'blocked', note: expect.stringMatching(/could not be kept in .*\/app: git fetch: /) });
      expect(said()).toContain('job 1');
      expect(await r.merge(await r.job(2, { 'src/c.ts': 'x\n' }))).toMatchObject({ kind: 'landed' });
      // Nothing that is done after that has it forgotten.
      await r.sync();
      return job;
    });
    for (const f of locked) fs.rmSync(f);
    await r.sync();
    expect(kept(r)).toEqual([`job/1 ${one.commit}`]);
    expect(await r.merge(one, { onHand: false })).toMatchObject({ kind: 'landed' });
  });

  it('is let go with its job, now or by the next look when a gateway went away before it could', async () => {
    const r = rig({ remote: true });
    const [one, two] = [await r.job(1, { 'src/b.ts': 'two\n' }), await r.job(2, { 'src/c.ts': 'x\n' })];
    for (const job of [one, two]) await r.merge(job, { ...waits, onHand: false });
    expect(kept(r)).toHaveLength(2);
    r.jobs = [{ n: 2, commit: two.commit }];
    await r.c.keepResults();
    expect(kept(r)).toEqual([`job/2 ${two.commit}`]);
    // Under way again, its result of before is still the way back to it.
    r.jobs = [{ n: 2 }];
    await r.sync();
    expect(kept(r)).toEqual([`job/2 ${two.commit}`]);
    r.jobs = [];
    await r.sync();
    expect(kept(r)).toEqual([]);
  });
});

/** What an agent can do to the repository all copies share, from any of them; `$C` is that, `$P` the person's project. */
const WRECKS: Array<[string, string]> = [
  ['deleted', 'rm -rf "$C"'],
  ['with its objects from the person\'s', 'mkdir -p $C/objects/info; echo "$P/.git/objects" > $C/objects/info/alternates'],
  ['leading on to the person\'s', 'echo "$P/.git" > $C/commondir'],
  ['with a link to the person\'s among its references', 'ln -s "$P/.git/refs/heads/main" $C/refs/heads/theirs'],
  ['with the person\'s references for its own', 'rm -rf $C/refs; ln -s "$P/.git/refs" $C/refs'],
  ['without its objects', 'rm -rf $C/objects'],
];
const wreck = (r: Rig, copy: 'main' | 'work' | 'check', by: string): Buffer => execFileSync('bash', ['-c', `C=$(cd "$(git rev-parse --git-common-dir)" && pwd); ${by}`], { cwd: r.c.dir(copy), env: { ...process.env, P: r.dir } });

describe('a job under way, when somebody wrecks the repository', () => {
  it.each(WRECKS)('is not lost by its checker, who finds it %s and good: it waits, or goes in', async (_how, by) => {
    const r = rig({ remote: true });
    const before = repository(r.dir);
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    wreck(r, 'check', by);
    await quietly(async () => {
      expect((await r.c.work(job)).head).toBe(job.commit);
      expect(await r.merge(job, waits)).toEqual({ kind: 'ready' });
      expect(repository(r.dir)).toEqual(before);
      expect(await r.merge(job)).toMatchObject({ kind: 'landed' });
    });
    expect(git(r.bare, 'show', 'main:src/b.ts')).toBe('two');
  }, 40_000);

  it.each(WRECKS)('is gone on with by its worker, whose files are all there (%s)', async (how, by) => {
    const r = rig({ remote: true });
    const item: IterateItem = { n: 1, title: 'job 1', startedAt: 0, checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 };
    await r.prepare(item);
    const work = r.c.dir('work');
    const half = commit(work, { 'src/b.ts': 'half\n' }, 'half');
    fs.writeFileSync(path.join(work, 'src/c.ts'), 'not committed\n');
    const ino = fs.statSync(work).ino;
    wreck(r, 'main', by);
    await quietly(async () => {
      const at = await r.c.work(item);
      // Its commit is known where anything of that is left; where nothing is, what it had committed is there to be committed.
      if (/deleted|without its objects/.test(how)) expect(at).toEqual({ head: item.base, files: [], dirty: ['src/b.ts', 'src/c.ts'] });
      else expect(at).toEqual({ head: half, files: ['src/b.ts'], dirty: ['src/c.ts'] });
      expect(git(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('iterate-1');
      item.commit = commit(work, {}, 'all of it');
      item.checks = 1;
      r.jobs = [{ n: 1, commit: item.commit }];
      await r.c.check(item, r.main!, undefined, never);
      expect(await r.merge(item)).toMatchObject({ kind: 'landed' });
    });
    expect(fs.statSync(work).ino).toBe(ino);
    expect([git(r.bare, 'show', 'main:src/b.ts'), git(r.bare, 'show', 'main:src/c.ts')]).toEqual(['half', 'not committed']);
  }, 40_000);

  it('is not held up by one object of another job that is damaged', async () => {
    const r = rig({ remote: true });
    const one = await r.job(1, { 'src/b.ts': 'two\n' });
    expect(await r.merge(one, waits)).toEqual({ kind: 'ready' });
    const two = await r.job(2, { 'src/c.ts': 'x\n' });
    const damaged = path.join(repo(r), 'objects', one.commit!.slice(0, 2), one.commit!.slice(2));
    fs.rmSync(damaged);
    fs.writeFileSync(damaged, '');
    fs.rmSync(path.join(r.dir, '.git/refs/iterate/abc123/job/2'));
    await quietly(async () => {
      expect(await r.merge(two, waits)).toEqual({ kind: 'ready' });
      expect(kept(r)).toEqual([`job/1 ${one.commit}`, `job/2 ${two.commit}`]);
      for (const job of [two, one]) expect(await r.merge(job, { onHand: false })).toMatchObject({ kind: 'landed' });
    });
  }, 40_000);

  it('goes on where it was after a gateway went away between the new repository and the copies\' places in it', async () => {
    let cut = false;
    const r = rig({
      remote: true,
      ws: (ws) => ({
        ...ws,
        run: async (argv, o) => {
          if (cut && argv.includes(FOLLOW)) throw new Error('killed');
          return ws.run(argv, o);
        },
      }),
    });
    const item: IterateItem = { n: 1, title: 'job 1', startedAt: 0, checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 };
    await r.prepare(item);
    const half = commit(r.c.dir('work'), { 'src/b.ts': 'half\n' }, 'half');
    wreck(r, 'main', 'echo x > $C/commondir');
    await quietly(async () => {
      cut = true;
      await expect(r.c.work(item)).rejects.toThrow('killed');
      expect(fs.readdirSync(r.home)).toContain('repo.git.old-1');
      cut = false;
      fs.mkdirSync(path.join(r.home, 'repo.git.part'));
      const next = r.another();
      await next.sync(r.main, []);
      await next.showMain(r.main!, undefined, never);
      expect(await next.work(item)).toEqual({ head: half, files: ['src/b.ts'], dirty: [] });
    });
    expect(fs.readdirSync(r.home).filter((f) => /\.(?:part|old-)/.test(f))).toEqual([]);
  }, 40_000);
});

describe('the person\'s own commits', () => {
  const again: Array<[string, (r: Rig, x: string) => void]> = [
    ['taken back and put there again', (r, x) => void git(r.dir, 'reset', '-q', '--hard', x)],
    ['undone and committed anew', (r) => void git(r.dir, 'commit', '-q', '-m', 'x, better said')],
    ['said better twice', (r) => void git(r.dir, 'commit', '-q', '--amend', '-m', 'x, better still')],
  ];
  it.each(again)('are never taken for an agent\'s, though one looked at them: %s', async (how, by) => {
    const r = rig();
    await r.sync();
    await r.c.showMain(r.main!, undefined, never);
    const x = commit(r.dir, { 'z.txt': '1\n' }, 'x');
    await r.sync();
    await r.c.showMain(r.main!, undefined, never);
    if (how.includes('twice')) git(r.dir, 'commit', '-q', '--amend', '-m', 'x, better said');
    else git(r.dir, 'reset', '-q', how.includes('anew') ? '--soft' : '--hard', 'HEAD~1');
    await r.prepare({ n: 1, checks: 0 } as IterateItem);
    by(r, x);
    expect(await r.sync()).toEqual([]);
  });

  it('are told from one of an agent\'s that is put there again after the person took it out', async () => {
    const r = rig({ remote: true });
    await r.prepare({ n: 1, checks: 0 } as IterateItem);
    const base = r.main!;
    const sneaked = commit(r.c.dir('work'), { 'src/s.ts': 's\n' }, 'sneaked in');
    const push = (sha: string): string => git(repo(r), 'push', '-q', '-f', r.bare, `${sha}:refs/heads/main`);
    push(sneaked);
    expect(await r.sync()).toHaveLength(1);
    await r.c.showMain(r.main!, undefined, never);
    push(base);
    await r.sync();
    await r.c.showMain(r.main!, undefined, never);
    push(sneaked);
    expect(await r.sync()).toEqual([expect.stringContaining('sneaked in')]);
  });
});

describe('commits that went around it, now that every copy has them all', () => {
  async function around(r: Rig, sha: string): Promise<string[]> {
    git(repo(r), 'push', '-q', '-f', r.bare, `${sha}:refs/heads/main`);
    return r.sync();
  }

  it('are the ones an agent made: in any copy, amended since, on no branch, or in a tree that is cleared away', async () => {
    const r = rig({ remote: true });
    await r.job(1, { 'src/b.ts': 'two\n' });
    const base = r.main!;
    const made: Record<string, string> = {};
    for (const name of ['main', 'check'] as const) made[name] = commit(r.c.dir(name), { [`${name}.txt`]: 'x\n' }, `made in ${name}`);
    const work = r.c.dir('work');
    git(work, 'checkout', '-q', '--detach', base);
    made.amended = commit(work, { 'amended.txt': 'x\n' }, 'amended');
    git(work, 'commit', '-q', '--amend', '-m', 'another');
    const loose = path.join(r.root, 'loose');
    git(work, 'worktree', 'add', '-q', '--detach', loose, base);
    made.loose = commit(loose, { 'loose.txt': 'x\n' }, 'in a tree');
    await r.prepare({ n: 2, checks: 0 } as IterateItem);
    expect(trees(r)).not.toContain(loose);
    for (const [name, sha] of Object.entries(made)) {
      r.main = base;
      expect(await around(r, sha), name).toContainEqual(expect.stringContaining(sha.slice(0, 7)));
    }
  }, 60_000);

  it('are not the merges it made itself, tried or done, nor what the project had already', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    const before = r.main!;
    expect(await r.merge(job, waits)).toEqual({ kind: 'ready' });
    const theirs = pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    const out = await r.merge(job, { onHand: false });
    expect(out).toMatchObject({ kind: 'landed' });
    await r.prepare({ n: 2, checks: 0 } as IterateItem);
    // Not written down, as after a crash: the merge is there, the job's commit and somebody else's.
    r.main = before;
    expect(await r.sync([job.commit!])).toEqual([]);
    r.main = theirs;
    expect(await r.sync([job.commit!])).toEqual([]);
  });
});

describe('what an agent does to the repository it shares', () => {
  it('does not reach the gateway\'s own git: no filter, hook, name or way to merge of theirs', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n', '.gitattributes': '*.txt filter=odd merge=odd\n', 'x.txt': 'x\n' });
    const ran = path.join(r.root, 'ran');
    const work = r.c.dir('work');
    for (const [key, value] of [['filter.odd.smudge', `echo smudge >> '${ran}'; cat`], ['filter.odd.clean', `echo clean >> '${ran}'; cat`], ['filter.odd.required', 'true'], ['user.name', 'Somebody'], ['core.autocrlf', 'true'], ['commit.gpgsign', 'true'], ['gpg.program', 'false'], ['core.hooksPath', `${r.root}/hooks`]]) git(work, 'config', key!, value!);
    fs.mkdirSync(path.join(r.root, 'hooks'));
    for (const at of [path.join(r.root, 'hooks'), path.join(repo(r), 'hooks')]) for (const hook of ['post-checkout', 'pre-merge-commit', 'commit-msg', 'reference-transaction']) fs.writeFileSync(path.join(at, hook), `#!/bin/sh\necho ${hook} >> '${ran}'\nexit 1\n`, { mode: 0o755 });
    fs.rmSync(ran, { force: true });
    const out = await r.merge(job, { checks: ['printf "x\\n" | cmp - x.txt'] });
    expect(out).toMatchObject({ kind: 'landed' });
    expect(git(r.bare, 'log', '-1', '--format=%cn', 'main')).not.toBe('Somebody');
    expect(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '').toBe('');
    // What they set for their own git is theirs, and stays.
    expect(execFileSync('git', ['-C', work, 'config', 'core.autocrlf']).toString().trim()).toBe('true');
  });

  it('has no setting that leaves the other copies without a working tree, nor one that the next job has to live with', async () => {
    const r = rig({ remote: true, setup: 'git config setup.ran yes' });
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    await r.c.showMain(r.main!, r.setup, never);
    const work = r.c.dir('work');
    git(work, 'config', 'extensions.worktreeConfig', 'true');
    git(work, 'config', '--worktree', 'user.email', 'a@example.com');
    for (const name of ['main', 'work', 'check'] as const) expect(git(r.c.dir(name), 'status', '--porcelain'), name).toBe('');
    git(work, 'config', 'commit.gpgsign', 'true');
    git(work, 'config', 'gpg.program', 'false');
    fs.writeFileSync(path.join(repo(r), 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const set = (key: string): string => execFileSync('bash', ['-c', `git config ${key} || true`], { cwd: work }).toString().trim();
    // Not under whoever is at work: a job that lands meanwhile leaves them alone.
    expect(await r.merge(job, waits)).toEqual({ kind: 'ready' });
    expect(set('gpg.program')).toBe('false');
    await r.prepare({ n: 2, checks: 0 } as IterateItem);
    expect([set('gpg.program'), set('extensions.worktreeConfig'), set('setup.ran')]).toEqual(['', '', 'yes']);
    fs.writeFileSync(path.join(work, 'src/c.ts'), 'x\n');
    execFileSync('bash', ['-c', 'git add -A && git commit -q -m plain'], { cwd: work });
    expect(git(work, 'log', '-1', '--format=%s')).toBe('plain');
  });

  it('is put right for the others where that is a configuration nobody can read', async () => {
    const r = rig();
    await r.job(1, { 'src/b.ts': 'two\n' });
    fs.appendFileSync(path.join(repo(r), 'config'), '[\n');
    fs.writeFileSync(path.join(repo(r), 'HEAD'), '');
    const at = fs.statSync(repo(r)).ino;
    await r.job(2, { 'src/c.ts': 'x\n' });
    expect(git(r.c.dir('main'), 'status', '--porcelain')).toBe('');
    expect(trees(r).length).toBeGreaterThanOrEqual(3);
    expect(fs.statSync(repo(r)).ino).toBe(at);
  });

  it('costs none of its own working trees a thing when theirs are cleared away, and none of theirs while one is at work', async () => {
    const r = rig();
    await r.job(1, { 'src/b.ts': 'two\n' });
    const own = trees(r);
    const [theirs, inside, called] = [path.join(r.root, 'tree'), path.join(r.c.dir('work'), 'x'), path.join(r.root, 'merge')];
    for (const at of [theirs, inside, called]) git(r.c.dir('check'), 'worktree', 'add', '-q', '--detach', at, 'main');
    r.atWork = true;
    await r.prepare({ n: 2, checks: 0 } as IterateItem);
    // Somebody may be in the middle of comparing there; the one in the copy went with that.
    expect(trees(r)).toEqual([...own, theirs, called].sort());
    expect(git(theirs, 'status', '--porcelain')).toBe('');
    r.atWork = false;
    const job = await r.job(3, { 'src/c.ts': 'x\n' });
    expect(trees(r)).toEqual(own);
    expect(await r.merge(job, waits)).toEqual({ kind: 'ready' });
    expect(trees(r)).toEqual([...own, r.c.dir('merge')].sort());
    for (const at of [theirs, called]) expect(fs.existsSync(path.join(at, 'src/a.ts'))).toBe(true);
  });

  it('leaves no lock behind that nobody holds, and one that somebody does is waited for', async () => {
    const r = rig();
    await r.job(1, { 'src/b.ts': 'two\n' });
    const stale = ['refs/heads/main.lock', 'refs/heads/iterate-2.lock', 'packed-refs.lock', 'config.lock'].map((f) => path.join(repo(r), f));
    for (const f of stale) fs.writeFileSync(f, '');
    const held = path.join(repo(r), 'refs/heads/theirs.lock');
    fs.writeFileSync(held, '');
    // Another one under the same name each time, as with somebody at work.
    let n = 0;
    const turn = setInterval(() => {
      fs.writeFileSync(`${held}.${++n}`, '');
      fs.renameSync(`${held}.${n}`, held);
    }, 300);
    try {
      await r.job(2, { 'src/c.ts': 'x\n' });
    } finally {
      clearInterval(turn);
    }
    expect(stale.filter((f) => fs.existsSync(f))).toEqual([]);
    expect(fs.existsSync(held)).toBe(true);
  }, 30_000);

  it('has no lock of theirs deleted that is taken again and again, though the next one looks just like it', async () => {
    const r = rig();
    await r.job(1, { 'src/b.ts': 'two\n' });
    const held = path.join(repo(r), 'refs/heads/theirs.lock');
    fs.writeFileSync(held, '');
    let lost = 0;
    // The next one gets the number of the one that is gone, as file systems have it.
    const turn = setInterval(() => {
      if (!fs.existsSync(held)) {
        lost += 1;
        return fs.writeFileSync(held, '');
      }
      fs.renameSync(held, `${held}.gone`);
      fs.renameSync(`${held}.gone`, held);
      fs.utimesSync(held, new Date(), new Date());
    }, 300);
    try {
      await r.job(2, { 'src/c.ts': 'x\n' });
    } finally {
      clearInterval(turn);
    }
    expect(lost).toBe(0);
  }, 30_000);

  it('keeps what the project\'s setup made there for whoever is at work while another line begins', async () => {
    const r = rig({ remote: true });
    const wait = path.join(r.root, 'wait');
    const setup = `git config setup.ran yes; printf '#!/bin/sh\\n' > "$(git rev-parse --git-path hooks)/pre-commit"; while [ -e '${wait}' ]; do sleep 0.05; done; [ ! -e '${wait}.fail' ]`;
    await r.sync();
    await r.c.prepare({ n: 1, checks: 0 } as IterateItem, r.main!, setup, never);
    const work = r.c.dir('work');
    const seen = (): string[] => [
      execFileSync('bash', ['-c', 'git config setup.ran || true; git config gpg.program || true'], { cwd: work }).toString().trim(),
      ...fs.readdirSync(path.join(repo(r), 'hooks')),
    ];
    expect(seen()).toEqual(['yes', 'pre-commit']);
    r.atWork = true;
    git(work, 'config', 'gpg.program', 'false');
    for (const f of [wait, `${wait}.fail`]) fs.writeFileSync(f, '');
    // Its install takes a while, and comes to nothing in the end.
    const second = r.c.prepare({ n: 2, checks: 0 } as IterateItem, r.main!, setup.replace('git config setup.ran yes', ':').replace(/printf [^;]*;/, ''), never, 2).catch((e: Error) => e.message);
    while (!fs.existsSync(path.join(r.c.dir('work', 2), 'README.md'))) await new Promise((done) => setTimeout(done, 5));
    await new Promise((done) => setTimeout(done, 300));
    expect(seen()).toEqual(['yes', 'pre-commit']);
    fs.rmSync(wait);
    expect(await second).toMatch(/the setup command failed/);
    expect(seen()).toEqual(['yes', 'pre-commit']);
    // With nobody at work it is all begun from the start again.
    r.atWork = false;
    await r.c.prepare({ n: 3, checks: 0 } as IterateItem, r.main!, 'true', never);
    expect(seen()).toEqual(['']);
  }, 30_000);

  it('has no HEAD written over while its agent goes to another branch', async () => {
    const shim = path.join(tmp(), 'bin');
    const real = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
    const r = rig({ remote: true, ws: (ws) => ({ ...ws, run: (argv, o) => ws.run(argv, { ...o, env: { ...o?.env, PATH: `${shim}:${process.env.PATH}` } }) }) });
    await r.job(1, { 'src/b.ts': 'two\n' });
    const [check, mark] = [r.c.dir('check'), path.join(r.root, 'left')];
    git(check, 'branch', 'theirs');
    git(check, 'checkout', '-q', 'main');
    const head = fs.readFileSync(path.join(check, '.git'), 'utf8').replace(/^gitdir: (.*)\n$/, '$1/HEAD');
    fs.mkdirSync(shim);
    // As soon as the gateway looked where that branch is, the agent leaves it.
    fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh
case "$*" in *"--verify refs/heads/main^{commit}"*) if [ ! -e '${mark}' ]; then : > '${mark}'
  env -u GIT_DIR -u GIT_COMMON_DIR -u GIT_WORK_TREE '${real}' -C '${check}' -c core.filesRefLockTimeout=9000 checkout -q theirs >/dev/null 2>&1 &
  n=0; while [ $n -lt 20 ] && [ "$(cat '${head}')" = 'ref: refs/heads/main' ]; do sleep 0.05; n=$((n+1)); done
fi ;; esac
exec '${real}' "$@"
`, { mode: 0o755 });
    pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    await r.prepare({ n: 2, checks: 0 } as IterateItem);
    expect(fs.existsSync(mark)).toBe(true);
    for (let i = 0; i < 100 && git(check, 'rev-parse', '--abbrev-ref', 'HEAD') !== 'theirs'; i++) await new Promise((done) => setTimeout(done, 20));
    expect(git(check, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('theirs');
    // One that nobody holds any more is no reason to give up.
    git(check, 'checkout', '-q', '--ignore-other-worktrees', 'main');
    fs.writeFileSync(`${head}.lock`, '');
    pushFrom(r, { 'other.txt': 'y' }, 'theirs again');
    const at = fs.statSync(repo(r)).ino;
    await r.prepare({ n: 3, checks: 0 } as IterateItem);
    expect(git(check, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    expect(git(check, 'log', '-1', '--format=%s')).toBe('theirs');
    expect(fs.statSync(repo(r)).ino).toBe(at);
  }, 40_000);

  it('has it made anew when nothing works in it any more, with every other copy as its agent left it', async () => {
    const r = rig({ remote: true });
    const waiting = await r.job(1, { 'src/b.ts': 'two\n' });
    expect(await r.merge(waiting, waits)).toEqual({ kind: 'ready' });
    const item = { n: 2, checks: 0 } as IterateItem;
    await r.prepare(item);
    const work = r.c.dir('work');
    const head = commit(work, { 'src/c.ts': 'x\n' }, 'half of it');
    fs.writeFileSync(path.join(work, 'src/d.ts'), 'not committed\n');
    git(r.c.dir('main'), 'checkout', '-q', 'iterate-1');
    // Not to be put right one by one: a reference in the way of one of the gateway's, and packed.
    git(work, 'update-ref', '-d', 'refs/iterate/landing');
    git(work, 'update-ref', 'refs/iterate/landing/x', head);
    git(work, 'pack-refs', '--all');
    const [ino, was] = [fs.statSync(work).ino, fs.statSync(repo(r)).ino];
    pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    await quietly(async (said) => {
      expect(await r.merge(waiting, { onHand: false, checks: ['test -e src/b.ts'] })).toMatchObject({ kind: 'landed' });
      expect(said()).toMatch(/repo\.git cannot be used and is made anew: git update-ref: /);
    });
    expect(fs.statSync(repo(r)).ino).not.toBe(was);
    expect(fs.readdirSync(r.home).filter((f) => f.startsWith('repo.git'))).toEqual(['repo.git']);
    expect(await r.c.work(item)).toEqual({ head, files: ['src/c.ts'], dirty: ['src/d.ts'] });
    // The one it had looked at on a branch, and what is committed from here on, are known like before.
    expect(git(r.c.dir('main'), 'status', '--porcelain')).toBe('');
    git(work, 'push', '-q', '-f', r.bare, `${head}:refs/heads/main`);
    r.main = item.base;
    expect(await r.sync()).toHaveLength(1);
    expect(fs.statSync(work).ino).toBe(ino);
    expect(git(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('iterate-2');
    expect(fs.readFileSync(path.join(work, 'src/d.ts'), 'utf8')).toBe('not committed\n');
  }, 60_000);
});

describe('a repository that is not its own any more', () => {
  /** What the person has, and an agent that leads the iteration's repository there. */
  async function led(by: string): Promise<{ r: Rig; job: IterateItem; unchanged: () => void }> {
    const r = rig({ remote: true });
    git(r.dir, 'config', 'user.name', 'The Person');
    fs.writeFileSync(path.join(r.dir, 'src/a.ts'), 'staged\n');
    git(r.dir, 'add', '-A');
    const job = await r.job(1, { 'src/b.ts': 'x\n' });
    expect(await r.merge(job, waits)).toEqual({ kind: 'ready' });
    const before = [repository(r.dir), fs.readdirSync(r.dir).sort()];
    execFileSync('bash', ['-c', by], { cwd: r.home, env: { ...process.env, P: r.dir } });
    return { r, job, unchanged: () => expect([repository(r.dir), fs.readdirSync(r.dir).sort()]).toEqual(before) };
  }

  it.each<[string, string]>([
    ['it is a link to', 'rm -rf repo.git && ln -s "$P/.git" repo.git'],
    ['it leads on to', 'echo "$P/.git" > repo.git/commondir'],
    ['its objects come from', 'echo "$P/.git/objects" > repo.git/objects/info/alternates'],
    ['its objects are', 'rm -rf repo.git/objects && ln -s "$P/.git/objects" repo.git/objects'],
    ['its refs are', 'rm -rf repo.git/refs && ln -s "$P/.git/refs" repo.git/refs'],
    ['what the gateway goes by in it leads to', 'rm repo.git/fleetherd/refs && ln -s "$P/.git/refs" repo.git/fleetherd/refs'],
    ['a copy\'s place in it is', 'rm -rf repo.git/worktrees/fleetherd-work && ln -s "$P/.git" repo.git/worktrees/fleetherd-work'],
  ])('is made anew, and nothing is read or written through it, where %s the person\'s', async (_how, by) => {
    const { r, job, unchanged } = await led(by);
    await quietly(async () => {
      expect(await r.c.work(job)).toEqual({ head: job.commit, files: ['src/b.ts'], dirty: [] });
      unchanged();
      expect(await r.merge(await r.job(2, { 'src/c.ts': 'x\n' }), { ...waits, checks: ['test -e src/c.ts'] })).toEqual({ kind: 'ready' });
      unchanged();
      expect(await r.merge(job, { ...waits, onHand: false })).toEqual({ kind: 'ready' });
      unchanged();
    });
    expect(fs.lstatSync(repo(r)).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(repo(r), 'objects/info/alternates'))).toBe(false);
  }, 60_000);

  it.each<[string, string]>([
    ['.git file leads to the person\'s', 'echo "gitdir: $P/.git" > work/.git'],
    ['.git is a link to the person\'s', 'rm work/.git && ln -s "$P/.git" work/.git'],
    ['.git is a repository of the agent\'s own', 'rm work/.git && git init -q work'],
    ['place in the repository leads on to the person\'s', 'echo "$P/.git" > repo.git/worktrees/fleetherd-work/commondir'],
  ])('goes by none of it in a copy whose %s: that gets its own place again, and the next job a sound one', async (_how, by) => {
    const { r, job, unchanged } = await led(by);
    await quietly(async () => {
      const ino = fs.statSync(repo(r)).ino;
      // Not read through: what it was last known at, and its files.
      expect(await r.c.work(job)).toEqual({ head: job.commit, files: ['src/b.ts'], dirty: [] });
      unchanged();
      await r.prepare({ n: 2, checks: 0 } as IterateItem);
      expect(await r.c.work({ n: 2 } as IterateItem)).toMatchObject({ head: r.main, dirty: [] });
      // One copy's trouble is not the others'.
      expect(fs.statSync(repo(r)).ino).toBe(ino);
    });
    unchanged();
  });

  it('has the objects its project has from elsewhere, when that is how the person\'s is', async () => {
    const r = rig();
    const shared = path.join(r.root, 'shared');
    execFileSync('git', ['clone', '-q', '--shared', r.dir, shared], { stdio: 'ignore' });
    const c = new IterateCopies({ id: 'abc123', ws: localWorkspace(shared), project: { host: 'local', dir: shared, branch: 'main' }, home: r.home, run: async () => ({ exitCode: 0 }) as never, locale: () => 'en', jobs: () => [] });
    const { sha } = await c.sync(undefined, []);
    await c.showMain(sha, undefined, never);
    await c.showMain(sha, undefined, never);
    await quietly(async (said) => {
      await c.prepare({ n: 1, checks: 0 } as IterateItem, sha, undefined, never);
      expect(said()).toBe('');
    });
    expect(git(c.dir('work'), 'status', '--porcelain')).toBe('');
  });
});
