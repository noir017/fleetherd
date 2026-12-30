import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IterateItem } from '../core/iterate.js';
import { commit, git, never, pushFrom, rig, useRigs, type Rig } from './iterate-git.test-helpers.js';

useRigs('fleetherd-iterate-lines-');

const job = (n: number): IterateItem => ({ n, title: `job ${n}`, what: '', evidence: '', done: '', verify: '', startedAt: 0, checks: 1, sentBack: 0, conflicts: 0, rechecks: 0 });

/** A job taken up on a line, from the project's latest commit. */
async function begun(r: Rig, n: number, line: number): Promise<IterateItem> {
  const item = job(n);
  await r.sync();
  await r.c.prepare(item, r.main!, undefined, never, line);
  item.base = r.main;
  return item;
}

describe('a job on one line while others go in', () => {
  it('has only its own files, whatever its worker took in from the project', async () => {
    const r = rig({ remote: true });
    const [one, two] = [await begun(r, 1, 1), await begun(r, 2, 2)];
    one.commit = commit(r.c.dir('work'), { 'src/one.ts': '1\n' }, 'job 1');
    expect((await r.merge(one)).kind).toBe('landed');
    // The next on that line moves the branch of the project under the other.
    await begun(r, 3, 1);
    const dir = r.c.dir('work', 2);
    git(dir, 'merge', '-q', '--ff-only', 'main');
    expect(fs.existsSync(path.join(dir, 'src/one.ts'))).toBe(true);
    // Up to date, and nothing done yet.
    expect(await r.c.work(two, 2)).toEqual({ head: two.base, files: [], dirty: [] });
    two.commit = commit(dir, { 'src/two.ts': '2\n' }, 'job 2');
    expect(await r.c.work(two, 2)).toEqual({ head: two.commit, files: ['src/two.ts'], dirty: [] });
    const { change } = await r.c.check(two, r.main!, undefined, never, 2);
    expect(change).toContain('two.ts');
    expect(change).not.toContain('one.ts');
  });

  it('is never given an older commit of the project than another line had already', async () => {
    const r = rig({ remote: true });
    await r.sync();
    const older = r.main!;
    const newer = pushFrom(r, { 'src/b.ts': 'theirs\n' }, 'theirs');
    await r.sync();
    await r.c.prepare(job(1), newer, undefined, never, 1);
    // That line had asked before.
    await r.c.prepare(job(2), older, undefined, never, 2);
    expect(git(r.c.dir('work'), 'rev-parse', 'main')).toBe(newer);
    expect(git(r.c.dir('work', 2), 'rev-parse', 'HEAD')).toBe(older);
  });

  it('keeps what its check has to show when another check begins', async () => {
    const r = rig();
    const [one, two] = [await begun(r, 1, 1), await begun(r, 2, 2)];
    one.commit = commit(r.c.dir('work'), { 'src/one.ts': '1\n' }, 'job 1');
    two.commit = commit(r.c.dir('work', 2), { 'src/two.ts': '2\n' }, 'job 2');
    const under: Array<{ n: number; check?: number }> = [{ n: 1, check: 1 }, { n: 2, check: 1 }];
    r.jobs = under;
    await r.c.check(one, r.main!, undefined, never, 1);
    fs.writeFileSync(path.join(r.c.evidenceDir(1, 1), 'seen.txt'), 'it works\n');
    fs.mkdirSync(path.join(r.home, 'evidence', '7-1'));
    await r.c.check(two, r.main!, undefined, never, 2);
    expect(fs.readdirSync(path.join(r.home, 'evidence')).sort()).toEqual(['1-1', '2-1']);
    expect(fs.existsSync(path.join(r.c.evidenceDir(1, 1), 'seen.txt'))).toBe(true);
    // A link in its place is not looked into.
    const theirs = path.join(r.root, 'theirs');
    fs.mkdirSync(theirs);
    fs.writeFileSync(path.join(theirs, 'mine.txt'), 'x');
    fs.rmSync(path.join(r.home, 'evidence'), { recursive: true });
    fs.symlinkSync(theirs, path.join(r.home, 'evidence'));
    await r.c.check(two, r.main!, undefined, never, 2);
    expect(fs.readdirSync(theirs)).toEqual(['mine.txt']);
  });

  it('does not wipe another line’s evidence directory when two checks overlap', async () => {
    let delayed = false;
    let enteredClear!: () => void;
    let secondReady!: () => void;
    let secondDone!: () => void;
    const clearing = new Promise<void>((resolve) => {
      enteredClear = resolve;
    });
    const readyForRace = new Promise<void>((resolve) => {
      secondReady = resolve;
    });
    const doneSecond = new Promise<void>((resolve) => {
      secondDone = resolve;
    });
    const r = rig({
      ws: (ws) => ({
        ...ws,
        run: async (argv, opts) => {
          // Hold job 1's clearEvidence removal open until job 2 reaches clearEvidence (and finishes if unserialized).
          if (!delayed && argv.includes('sh') && argv.some((a) => a.endsWith('/evidence'))) {
            delayed = true;
            enteredClear();
            await readyForRace;
            await Promise.race([doneSecond, new Promise((resolve) => setTimeout(resolve, 150))]);
          }
          const res = await ws.run(argv, opts);
          if (delayed && argv.includes('rev-parse') && argv.includes('HEAD') && argv.some((a) => a.endsWith('/check-2'))) {
            secondReady();
          }
          return res;
        },
      }),
    });
    const [one, two] = [await begun(r, 1, 1), await begun(r, 2, 2)];
    one.commit = commit(r.c.dir('work'), { 'src/one.ts': '1\n' }, 'job 1');
    two.commit = commit(r.c.dir('work', 2), { 'src/two.ts': '2\n' }, 'job 2');
    // Job 1 enters check alone first (kept = []), then job 2 enters check while job 1 is clearing evidence/.
    r.jobs = [{ n: 1, check: 1 }];
    const first = r.c.check(one, r.main!, undefined, never, 1);
    await clearing;
    r.jobs = [{ n: 1, check: 1 }, { n: 2, check: 1 }];
    const second = r.c.check(two, r.main!, undefined, never, 2).then(() => {
      fs.writeFileSync(path.join(r.c.evidenceDir(2, 1), 'seen.txt'), 'it works\n');
      secondDone();
    });
    await Promise.all([first, second]);
    expect(fs.readdirSync(path.join(r.home, 'evidence')).sort()).toEqual(['1-1', '2-1']);
    expect(fs.existsSync(path.join(r.c.evidenceDir(2, 1), 'seen.txt'))).toBe(true);
  });
});

describe('whether what waits still goes onto the project', () => {
  async function waiting(r: Rig, files: Record<string, string>): Promise<IterateItem> {
    const item = await r.job(1, files);
    expect((await r.merge(item, { lands: () => false })).kind).toBe('ready');
    return item;
  }

  it('is told by a gateway that has only just started, in the repository there is', async () => {
    const r = rig({ remote: true });
    const item = await waiting(r, { 'src/b.ts': 'mine\n' });
    // Where they are is no business of the iteration's.
    git(r.dir, 'checkout', '-q', '-b', 'private');
    commit(r.dir, { 'private.txt': 'x\n' }, 'private');
    const repo = path.join(r.home, 'repo.git');
    const at = fs.statSync(repo).ino;
    expect([await r.another().goesOnto(item, r.main!), await r.another().collides(item, r.main!)]).toEqual([true, undefined]);
    expect(fs.statSync(repo).ino).toBe(at);
    expect(git(r.c.dir('work'), 'rev-parse', 'refs/iterate/main')).toBe(r.main);
  });

  it('does not take a job\'s commit for the project\'s when the repository has to be made anew after a restart', async () => {
    const r = rig({ remote: true });
    const item = await r.job(1, { 'src/b.ts': 'mine\n' });
    const repo = path.join(r.home, 'repo.git');
    fs.rmSync(path.join(repo, 'fleetherd'), { recursive: true });
    expect(await r.another().work(item)).toEqual({ head: item.commit, files: ['src/b.ts'], dirty: [] });
    expect(git(r.c.dir('work'), 'rev-parse', 'refs/iterate/main')).toBe(r.main);
    expect(fs.readFileSync(path.join(repo, 'fleetherd', 'mains'), 'utf8')).toBe(`${r.main}\n`);
  });

  it('is told without touching anything of the person\'s, with what brought it about', async () => {
    const r = rig({ remote: true });
    const item = await waiting(r, { 'src/a.ts': 'mine\n', 'src/b.ts': 'mine\n' });
    pushFrom(r, { 'docs/x.md': 'x\n' }, 'Beside it');
    await r.sync();
    expect([await r.c.goesOnto(item, r.main!), await r.c.collides(item, r.main!)]).toEqual([true, undefined]);
    pushFrom(r, { 'src/a.ts': 'theirs\n' }, 'Over it');
    await r.sync();
    const head = git(r.dir, 'rev-parse', 'HEAD');
    expect(await r.c.goesOnto(item, r.main!)).toBe(false);
    expect(await r.c.collides(item, r.main!)).toEqual({ files: ['src/a.ts'], because: [expect.stringMatching(/^[0-9a-f]+ Over it$/)] });
    expect([git(r.dir, 'rev-parse', 'HEAD'), git(r.dir, 'status', '--porcelain')]).toEqual([head, '']);
    // The copy it was tried in is as empty as after a merge, and the job can still be taken from the person's own repository.
    expect(fs.readdirSync(path.join(r.home, 'merge'))).toEqual(['.git']);
    expect(git(r.dir, 'rev-parse', 'refs/iterate/abc123/job/1')).toBe(item.commit);
  });

  it('goes by what the project says of merging, which only a working tree knows', async () => {
    const r = rig();
    commit(r.dir, { '.gitattributes': 'CHANGELOG.md merge=union\n', 'CHANGELOG.md': 'old\n' }, 'list');
    const item = await waiting(r, { 'CHANGELOG.md': 'mine\nold\n' });
    commit(r.dir, { 'CHANGELOG.md': 'theirs\nold\n' }, 'theirs');
    await r.sync();
    expect(await r.c.collides(item, r.main!)).toBeUndefined();
  });
});

describe('the copies of a line there is no more of', () => {
  it('go, with what git kept of them, and what was committed there is still known for an agent\'s', async () => {
    const r = rig({ remote: true });
    const item = await begun(r, 2, 2);
    const sha = commit(r.c.dir('work', 2), { 'src/two.ts': '2\n' }, 'job 2');
    item.commit = sha;
    await r.c.check(item, r.main!, undefined, never, 2);
    // By the end of a line: the temporary directory's random name can hold a "-2" of its own.
    const kept = (): string => git(path.join(r.home, 'repo.git'), 'worktree', 'list', '--porcelain');
    expect(kept()).toMatch(/-2$/m);
    await r.c.drop('work-2');
    await r.c.drop('check-2');
    await r.c.drop('work-3');
    expect(fs.readdirSync(r.home).filter((d) => /-\d$/.test(d))).toEqual([]);
    expect(kept()).not.toMatch(/-\d$/m);
    expect(fs.readFileSync(path.join(r.home, 'repo.git', 'info', 'exclude'), 'utf8')).not.toContain('-2');
    // Put in the project by hand, it came around the program.
    git(r.dir, 'fetch', '-q', path.join(r.home, 'repo.git'), sha);
    git(r.dir, 'push', '-q', 'origin', `${sha}:refs/heads/main`);
    expect(await r.sync()).toHaveLength(1);
    // And the line can come back.
    await r.c.prepare(job(4), r.main!, undefined, never, 2);
    expect(git(r.c.dir('work', 2), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('iterate-4');
  });

  it('are only the link where one was put in their place', async () => {
    const r = rig();
    await begun(r, 2, 2);
    const theirs = path.join(r.root, 'theirs');
    fs.mkdirSync(theirs);
    fs.writeFileSync(path.join(theirs, 'mine.txt'), 'x');
    fs.rmSync(path.join(r.home, 'work-2'), { recursive: true });
    fs.symlinkSync(theirs, path.join(r.home, 'work-2'));
    await r.c.drop('work-2');
    expect([fs.existsSync(path.join(r.home, 'work-2')), fs.readdirSync(theirs)]).toEqual([false, ['mine.txt']]);
  });
});
