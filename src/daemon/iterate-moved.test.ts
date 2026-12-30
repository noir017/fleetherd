import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IterateItem } from '../core/iterate.js';
import { clonesOfBefore, commit, git, never, pushFrom, repository, rig, shelvedBefore, useRigs, type Rig } from './iterate-git.test-helpers.js';

/** An iteration that worked in three clones, as 3.117.0 and before had it, and is gone on with in working trees of one. */

useRigs('fleetherd-iterate-moved-');

const waits = { lands: () => false };
const kept = (r: Rig): string[] => git(r.dir, 'for-each-ref', '--format=%(refname:lstrip=3) %(objectname)', 'refs/iterate/abc123/job').split('\n').filter(Boolean);
const isClone = (r: Rig, name: 'main' | 'work' | 'check'): boolean => fs.lstatSync(path.join(r.home, name, '.git')).isDirectory();
async function quietly(fn: (said: () => string) => Promise<void>): Promise<void> {
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await fn(() => warned.mock.calls.flat().map(String).filter((l) => l.startsWith('[iterate]')).join('\n'));
  } finally {
    warned.mockRestore();
  }
}

/** One job waits, another is with its worker, who has committed half of it. */
async function midway(remote = true): Promise<{ r: Rig; waiting: IterateItem; job: IterateItem; work: string }> {
  const r = rig({ remote });
  await r.sync();
  const { work } = clonesOfBefore(r);
  const waiting = shelvedBefore(r, 1, { 'src/b.ts': 'two\n' });
  git(work, 'checkout', '-q', '-f', '-B', 'iterate-2', 'refs/iterate/main');
  const job: IterateItem = { ...waiting, n: 2, title: 'job 2', commit: undefined, checks: 0 };
  commit(work, { 'src/c.ts': 'half\n' }, 'half');
  fs.writeFileSync(path.join(work, 'src/d.ts'), 'not committed\n');
  r.jobs.push({ n: 2 });
  return { r, waiting, job, work };
}

describe('an iteration of before', () => {
  it('keeps what waits for the person first, and goes on with the job on hand in the clone it is in', async () => {
    const { r, waiting, job, work } = await midway();
    const before = repository(r.dir);
    const head = git(work, 'rev-parse', 'HEAD');
    expect(await r.c.work(job)).toEqual({ head, files: ['src/c.ts'], dirty: ['src/d.ts'] });
    await quietly(async (said) => {
      // The waiting one is taken while the other is worked on.
      expect(await r.merge(waiting, { ...waits, onHand: false, checks: ['test -e src/b.ts'] })).toEqual({ kind: 'ready' });
      expect(said()).toBe('');
    });
    expect(kept(r)).toEqual([`job/1 ${waiting.commit}`]);
    expect([isClone(r, 'main'), isClone(r, 'work'), isClone(r, 'check')]).toEqual([true, true, true]);
    expect(fs.readFileSync(path.join(work, 'src/d.ts'), 'utf8')).toBe('not committed\n');
    // Its check and its merge are of what is in there; only the copy that is put at a commit changes.
    job.commit = commit(work, {}, 'job 2');
    job.checks = 1;
    await r.c.check(job, r.main!, undefined, never);
    expect([isClone(r, 'work'), isClone(r, 'check')]).toEqual([true, false]);
    const theirs = pushFrom(r, { 'src/c.ts': 'theirs\n' }, 'theirs');
    expect(await r.merge(job)).toEqual({ kind: 'conflict', main: theirs, files: ['src/c.ts'] });
    expect([isClone(r, 'work'), git(work, 'rev-parse', '--abbrev-ref', 'HEAD'), git(work, 'rev-parse', 'main')]).toEqual([true, 'iterate-2', theirs]);
    git(work, 'merge', '-q', '-X', 'ours', '--no-edit', 'main');
    job.base = theirs;
    job.commit = git(work, 'rev-parse', 'HEAD');
    await r.c.check(job, r.main!, undefined, never);
    expect(await r.merge(job)).toMatchObject({ kind: 'landed' });
    await r.prepare({ n: 3, checks: 0 } as IterateItem);
    expect([isClone(r, 'main'), isClone(r, 'work'), isClone(r, 'check')]).toEqual([false, false, false]);
    expect(await r.merge(waiting, { onHand: false })).toMatchObject({ kind: 'landed' });
    expect(kept(r)).toEqual([]);
    // The one thing that moves is what the remote is known to be at, as after any push.
    const still = (files: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(files).filter(([f]) => !/^(?:logs\/)?refs\/remotes\//.test(f)));
    expect(still(repository(r.dir))).toEqual(still(before));
  }, 60_000);

  it('still knows what was committed in the clones, on a branch or on none, when it turns up in the project', async () => {
    const { r, work } = await midway();
    const base = r.main!;
    const half = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', '-q', '-f', '--detach', base);
    const loose = commit(work, { 'loose.txt': 'x\n' }, 'on none');
    git(work, 'checkout', '-q', 'main');
    const found = async (sha: string, from: string): Promise<number> => {
      r.main = base;
      git(from, 'push', '-q', '-f', r.bare, `${sha}:refs/heads/main`);
      return (await r.sync()).length;
    };
    for (const sha of [half, loose]) expect(await found(sha, work)).toBe(1);
    r.main = base;
    git(r.dir, 'push', '-q', '-f', 'origin', `${base}:refs/heads/main`);
    await r.prepare({ n: 3, checks: 0 } as IterateItem);
    expect(isClone(r, 'work')).toBe(false);
    for (const sha of [half, loose]) expect(await found(sha, path.join(r.home, 'repo.git'))).toBe(1);
  }, 60_000);

  it('touches none of them before what waits is kept, and does it all the next time', async () => {
    const { r, waiting } = await midway();
    const all = (): string => execFileSync('bash', ['-c', 'find main work check -type f -exec sha256sum {} + | sort'], { cwd: r.home }).toString();
    const before = all();
    const lock = path.join(r.dir, '.git/refs/iterate/abc123/job/1.lock');
    fs.mkdirSync(path.dirname(lock));
    fs.writeFileSync(lock, '');
    await quietly(async () => {
      await expect(r.prepare({ n: 3, checks: 0 } as IterateItem)).rejects.toThrow(/job 1/);
      expect(all()).toBe(before);
      expect(fs.existsSync(path.join(r.home, 'repo.git'))).toBe(false);
    });
    fs.rmSync(lock);
    await r.prepare({ n: 3, checks: 0 } as IterateItem);
    expect(kept(r)).toEqual([`job/1 ${waiting.commit}`]);
  });

  it.each<[string, (r: Rig, waiting: IterateItem) => void | Promise<void>]>([
    ['its results kept, and half a repository', (r) => fs.cpSync(path.join(r.dir, '.git', 'objects'), path.join(r.home, 'repo.git.part', 'objects'), { recursive: true })],
    // By the older version, in the middle of putting another clone in the place of one: only that has the result.
    ['the clone that has them put aside', (r) => ['main', 'work', 'check'].forEach((n) => fs.renameSync(path.join(r.home, n), path.join(r.home, `${n}.old-1`)))],
    ['a repository, and one clone half deleted', async (r, waiting) => {
      await r.merge(waiting, { ...waits, onHand: false });
      fs.rmSync(path.join(r.home, 'work', '.git', 'refs'), { recursive: true });
    }],
  ])('comes to the same after it was cut off with %s', async (_how, cut) => {
    const { r, waiting } = await midway();
    await cut(r, waiting);
    await quietly(async () => {
      expect(await r.merge(await r.job(3, { 'src/e.ts': 'x\n' }))).toMatchObject({ kind: 'landed' });
      expect(await r.merge(waiting, { onHand: false })).toMatchObject({ kind: 'landed' });
    });
    expect(fs.readdirSync(r.home).filter((f) => /\.(?:part|old-)/.test(f))).toEqual([]);
  }, 60_000);

  it('goes on where some of the clones are broken, and has what waits from whichever still has it', async () => {
    const { r, waiting } = await midway();
    const lost = shelvedBefore(r, 4, { 'src/f.ts': 'x\n' });
    fs.appendFileSync(path.join(r.home, 'main', '.git', 'config'), '[\n');
    git(path.join(r.home, 'work'), 'branch', '-q', '-f', 'keep', waiting.commit!);
    // Nowhere any more: said, and no reason to keep the others.
    fs.rmSync(path.join(r.home, 'work', '.git', 'objects', lost.commit!.slice(0, 2), lost.commit!.slice(2)));
    await quietly(async (said) => {
      expect(await r.merge(await r.job(3, { 'src/e.ts': 'x\n' }))).toMatchObject({ kind: 'landed' });
      expect(said()).toMatch(/job 4 .*in none of the copies/);
      expect(await r.merge(waiting, { onHand: false })).toMatchObject({ kind: 'landed' });
      await expect(r.merge(lost, { onHand: false })).rejects.toThrow(/in none of the copies any more/);
    });
  }, 60_000);

  it('reads nothing from a clone that was made to lead to the person\'s, and touches nothing there', async () => {
    const { r } = await midway();
    const before = repository(r.dir);
    for (const name of ['main', 'work', 'check']) execFileSync('bash', ['-c', 'rm -rf .git && ln -s "$P/.git" .git'], { cwd: path.join(r.home, name), env: { ...process.env, P: r.dir } });
    await quietly(async () => {
      r.jobs = [];
      expect(await r.merge(await r.job(3, { 'src/e.ts': 'x\n' }), waits)).toEqual({ kind: 'ready' });
    });
    expect(repository(r.dir)).toEqual(before);
    expect(isClone(r, 'work')).toBe(false);
  });

  it('is deleted, clones and all', async () => {
    const { r } = await midway(false);
    expect(await r.c.remove()).toBeUndefined();
    expect(fs.existsSync(r.home)).toBe(false);
    expect(git(r.dir, 'for-each-ref', 'refs/iterate')).toBe('');
  });
});
