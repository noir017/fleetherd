import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSecretEnvNames } from '../config/env-expand.js';
import { newIteration, type IterateItem } from '../core/iterate.js';
import { landHold, type Merged } from '../core/iterate-merging.js';
import { CalledOff, commandRunner, inspectProject, IterateCopies, scrub, type CopyName } from './iterate-git.js';
import { commit, git, GIT_DIRS, never, pushFrom, repository, rig, snapshot, useRigs, type Rig } from './iterate-git.test-helpers.js';
import { agentMark } from './iterate-strays.js';
import { alive, endNoted } from './iterate-strays.test-helpers.js';
import { beganAt } from './shell-run.js';
import { snapshotDirOf } from './turn-changes.js';
import { localWorkspace } from './workspace.js';

/**
 * The git of an iteration against real repositories in a temporary directory. What matters most is
 * what it leaves alone: each case ends by comparing the person's repository with how it was.
 */

const tmp = useRigs('fleetherd-iterate-git-');

describe('looking at a project', () => {
  it('finds the root from a directory inside, the remote by name and its main branch', async () => {
    const r = rig({ remote: true });
    expect(await inspectProject(localWorkspace(path.join(r.dir, 'src')))).toEqual({ ok: true, dir: fs.realpathSync(r.dir), branch: 'main', remote: 'origin' });
  });

  it('takes the branch checked out when there is no remote and no main, and refuses what is no repository', async () => {
    const r = rig();
    expect(await inspectProject(localWorkspace(r.dir))).toMatchObject({ ok: true, branch: 'main' });
    git(r.dir, 'branch', '-m', 'trunk');
    expect(await inspectProject(localWorkspace(r.dir))).toMatchObject({ ok: true, branch: 'trunk' });
    expect(await inspectProject(localWorkspace(r.root))).toMatchObject({ ok: false, why: 'err.noRepo' });
    expect(await inspectProject(localWorkspace(path.join(r.root, 'nowhere')))).toMatchObject({ ok: false, why: 'err.noDir' });
    const empty = path.join(r.root, 'empty');
    fs.mkdirSync(empty);
    git(empty, 'init', '-q');
    expect(await inspectProject(localWorkspace(empty))).toMatchObject({ ok: false, why: 'err.noCommits' });
  });
});

describe('with a remote', () => {
  it('pushes a merge, and leaves the working tree, the branches and the configuration as they were', async () => {
    const r = rig({ remote: true });
    // The person is in the middle of something, on a branch of their own, with a stale main.
    git(r.dir, 'checkout', '-q', '-b', 'mine');
    commit(r.dir, { 'mine.txt': 'half' }, 'mine');
    fs.writeFileSync(path.join(r.dir, 'src/a.ts'), 'edited\n');
    fs.writeFileSync(path.join(r.dir, 'note.txt'), 'untracked');
    git(r.dir, 'config', 'fetch.prune', 'true');
    git(r.dir, 'config', 'fetch.pruneTags', 'true');
    git(r.dir, 'config', 'push.followTags', 'true');
    git(r.dir, 'tag', '-a', 'local-tag', '-m', 'mine', 'main');
    const theirs = pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    const before = snapshot(r.dir);
    const job = await r.job(1, { 'src/b.ts': 'two\n' }, 'Add b');
    expect(job.base).toBe(theirs);
    expect(job.files).toEqual(['src/b.ts']);
    expect(snapshot(r.dir)).toBe(before);

    const out = await r.merge(job);
    expect(out).toMatchObject({ kind: 'landed' });
    const sha = (out as { sha: string }).sha;
    expect(git(r.bare, 'rev-parse', 'main')).toBe(sha);
    expect(git(r.bare, 'log', '-1', '--format=%s|%P', 'main')).toBe(`Merge: Add b|${theirs} ${job.commit}`);
    expect(git(r.bare, 'tag')).toBe('');
    // The one thing that moves is what the remote is known to be at, as after any push.
    const moved = (s: string): string => s.replace(/refs\/remotes\/origin\/main \w+/, 'refs/remotes/origin/main');
    expect(moved(snapshot(r.dir))).toBe(moved(before));
    // The main agent is shown the project as it now is.
    expect(git(r.c.dir('main'), 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('merges again when somebody pushed first, never by force', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    let theirs = '';
    const out = await r.merge(job, {
      checks: ['true'],
      wanted: () => {
        theirs ||= pushFrom(r, { 'other.txt': 'x' }, 'theirs');
        return true;
      },
    });
    expect(out).toMatchObject({ kind: 'landed' });
    expect(git(r.bare, 'log', '--format=%H', '--first-parent', 'main').split('\n').slice(0, 2)).toEqual([(out as { sha: string }).sha, theirs]);
  });

  it('gives up after three times and says so, with the remote as others left it', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    let i = 0;
    const out = await r.merge(job, { wanted: () => Boolean(pushFrom(r, { [`o${++i}.txt`]: 'x' }, `theirs ${i}`)) });
    expect(out).toEqual({ kind: 'blocked', note: 'main kept moving while this was being merged' });
    expect(i).toBe(3);
    expect(git(r.bare, 'log', '-1', '--format=%s', 'main')).toBe('theirs 3');
  });

  it('puts a push the remote refuses on the shelf, with what it said', async () => {
    const r = rig({ remote: true });
    fs.writeFileSync(path.join(r.bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "main is protected"\nexit 1\n', { mode: 0o755 });
    const out = await r.merge(await r.job(1, { 'src/b.ts': 'two\n' }));
    expect(out).toMatchObject({ kind: 'blocked', note: expect.stringMatching(/pre-receive hook declined[\s\S]*main is protected/) });
  });

  it('finds a merge that is in already, and does nothing twice', async () => {
    const r = rig({ remote: true });
    const before = r.main;
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    const first = await r.merge(job);
    const at = git(r.bare, 'rev-parse', 'main');
    pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    // As after a crash between the push and the state: main is where it was, and the job is still to merge.
    r.main = before ?? job.base;
    const again = await r.merge(job);
    expect(again).toEqual({ kind: 'landed', sha: (first as { sha: string }).sha });
    expect(git(r.bare, 'rev-parse', 'main~1')).toBe(at);
  });

  it('takes no commit of the project\'s for a job that is in, whatever may go in by itself', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    const own = job.commit!;
    const work = r.c.dir('work');
    // Its worker's copy is where the job began, or at what somebody else did since, and that was taken for its commit.
    job.commit = job.base!;
    git(work, 'reset', '-q', '--hard', job.commit);
    expect(await r.merge(job)).toEqual({ kind: 'blocked', note: `there is nothing of its own to merge: its commit ${job.commit.slice(0, 9)} was in main before it began` });
    job.commit = pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    git(r.dir, 'fetch', '-q', 'origin');
    git(work, 'fetch', '-q', r.dir, job.commit);
    git(work, 'reset', '-q', '--hard', job.commit);
    expect(await r.merge(job)).toEqual({ kind: 'ready' });
    // The person took what they had put there themselves.
    expect(await r.merge({ ...job, accepted: true }, { onHand: false })).toEqual({ kind: 'landed', sha: job.commit });
    expect(git(r.bare, 'log', '--format=%s', 'main')).toBe('theirs\nfirst');
    // The commit that passed is known all the same.
    job.commit = own;
    git(work, 'reset', '-q', '--hard', job.base!);
    expect(await r.merge(job, { lands: () => false })).toEqual({ kind: 'ready' });
    expect(await r.merge(job)).toMatchObject({ kind: 'landed' });
    expect(git(r.bare, 'log', '-1', '--format=%P', 'main').split(' ')[1]).toBe(own);
  });

  it('gives a worker whose copy lost the job\'s commit that commit again, with what it collides with', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/a.ts': 'mine\n' });
    pushFrom(r, { 'src/a.ts': 'theirs\n' }, 'theirs');
    git(r.c.dir('work'), 'reset', '-q', '--hard', job.base!);
    expect(await r.merge(job)).toMatchObject({ kind: 'conflict', files: ['src/a.ts'] });
    expect(git(r.c.dir('work'), 'rev-parse', 'HEAD', 'iterate-1')).toBe(`${job.commit}\n${job.commit}`);
    expect(git(r.c.dir('work'), 'log', '-1', '--format=%s', 'main')).toBe('theirs');
  });

  it('throws when the remote cannot be reached, and names no credential', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    fs.renameSync(r.bare, `${r.bare}.gone`);
    await expect(r.merge(job)).rejects.toThrow(/git fetch/);
    expect(scrub("fatal: unable to access 'https://me:s3cret@example.com/app.git/'")).toBe("fatal: unable to access 'https://***@example.com/app.git/'");
  });
});

describe('the person\'s own set-up', () => {
  /** Hooks that would show they ran, on every way a commit, a ref or a tree can change. */
  function hook(r: Rig): () => string[] {
    const ran = path.join(r.root, 'hooks-ran');
    for (const name of ['pre-push', 'post-merge', 'post-checkout', 'pre-merge-commit', 'post-commit', 'reference-transaction']) {
      fs.writeFileSync(path.join(r.dir, '.git', 'hooks', name), `#!/bin/sh\necho ${name} >> '${ran}'\n`, { mode: 0o755 });
    }
    return () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').trim().split('\n') : []);
  }

  it.each([true, false])('has none of its hooks run (with a remote: %s)', async (remote) => {
    const r = rig({ remote });
    const ran = hook(r);
    expect(await r.merge(await r.job(1, { 'src/b.ts': 'two\n' }))).toMatchObject({ kind: 'landed' });
    await r.c.remove();
    expect(ran()).toEqual([]);
  });

  it('is not given the remote\'s tags, nor its other branches', async () => {
    const r = rig({ remote: true });
    const other = path.join(r.root, 'other');
    pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    git(other, 'tag', '-a', 'v1', '-m', 'theirs');
    git(other, 'push', '-q', 'origin', 'v1', 'main:side');
    git(r.dir, 'config', 'remote.origin.tagOpt', '--tags');
    const before = snapshot(r.dir);
    await r.job(1, { 'src/b.ts': 'two\n' });
    expect(snapshot(r.dir)).toBe(before);
  });
});

describe('without a remote', () => {
  it('moves the branch forward where the person has it checked out clean, files and all', async () => {
    const r = rig();
    fs.writeFileSync(path.join(r.dir, 'note.txt'), 'untracked');
    const out = await r.merge(await r.job(1, { 'src/b.ts': 'two\n' }));
    expect(out).toMatchObject({ kind: 'landed' });
    expect(git(r.dir, 'rev-parse', 'main')).toBe((out as { sha: string }).sha);
    expect(fs.readFileSync(path.join(r.dir, 'src/b.ts'), 'utf8')).toBe('two\n');
    expect(git(r.dir, 'status', '--porcelain')).toBe('?? note.txt');
  });

  it('leaves a tree with changes alone, and lands once they are gone', async () => {
    const r = rig();
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    fs.writeFileSync(path.join(r.dir, 'src/a.ts'), 'edited\n');
    const before = snapshot(r.dir);
    expect(await r.merge(job)).toMatchObject({ kind: 'blocked', note: expect.stringContaining('changes that are not committed') });
    expect(snapshot(r.dir)).toBe(before);
    git(r.dir, 'checkout', '-q', '--', '.');
    expect(await r.merge(job)).toMatchObject({ kind: 'landed' });
  });

  it('waits for one that is being rebased, and touches neither the branch nor what is half done', async () => {
    const r = rig();
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    git(r.dir, 'checkout', '-q', '-b', 'side');
    commit(r.dir, { 'src/a.ts': 'side\n' }, 'side');
    git(r.dir, 'checkout', '-q', 'main');
    commit(r.dir, { 'src/a.ts': 'main\n' }, 'main moved');
    expect(() => git(r.dir, 'rebase', '-q', 'side')).toThrow();
    const before = snapshot(r.dir);
    expect(await r.merge(job)).toMatchObject({ kind: 'blocked' });
    expect(snapshot(r.dir)).toBe(before);
    fs.writeFileSync(path.join(r.dir, 'src/a.ts'), 'both\n');
    git(r.dir, 'add', '-A');
    git(r.dir, '-c', 'core.editor=true', 'rebase', '--continue');
    expect(await r.merge(job)).toMatchObject({ kind: 'landed' });
    expect(git(r.dir, 'show', 'main:src/a.ts')).toBe('both');
  });

  it('does not write over an untracked file of theirs', async () => {
    const r = rig();
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    fs.writeFileSync(path.join(r.dir, 'src/b.ts'), 'theirs\n');
    const before = snapshot(r.dir);
    expect(await r.merge(job)).toMatchObject({ kind: 'blocked', note: expect.stringContaining('src/b.ts') });
    expect(snapshot(r.dir)).toBe(before);
    expect(fs.readFileSync(path.join(r.dir, 'src/b.ts'), 'utf8')).toBe('theirs\n');
  });

  it.each([
    ['a file', { '.env': 'example\n' }, '.env'],
    ['a directory', { 'cache': 'a file now\n' }, 'cache/kept.txt'],
  ])('does not write over an ignored file of theirs, which git takes for worthless (%s)', async (_what, files, theirs) => {
    const r = rig();
    fs.mkdirSync(path.join(r.dir, 'cache'));
    fs.writeFileSync(path.join(r.dir, theirs), 'theirs\n');
    // Ignored by them alone, so that the worker's copy knows nothing of it.
    fs.appendFileSync(path.join(r.dir, '.git', 'info', 'exclude'), '.env\ncache/\n');
    const job = await r.job(1, files);
    expect(await r.merge(job)).toMatchObject({ kind: 'blocked', note: expect.stringContaining(theirs.split('/')[0]!) });
    expect(fs.readFileSync(path.join(r.dir, theirs), 'utf8')).toBe('theirs\n');
    expect(git(r.dir, 'log', '-1', '--format=%s', 'main')).toBe('first');
    fs.rmSync(path.join(r.dir, theirs.split('/')[0]!), { recursive: true });
    expect(await r.merge(job)).toMatchObject({ kind: 'landed' });
  });

  it('moves a branch nobody has checked out, whatever state their tree is in', async () => {
    const r = rig();
    git(r.dir, 'checkout', '-q', '-b', 'mine');
    fs.writeFileSync(path.join(r.dir, 'src/a.ts'), 'edited\n');
    const out = await r.merge(await r.job(1, { 'src/b.ts': 'two\n' }));
    expect(git(r.dir, 'rev-parse', 'main')).toBe((out as { sha: string }).sha);
    expect(git(r.dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('mine');
    expect(fs.readFileSync(path.join(r.dir, 'src/a.ts'), 'utf8')).toBe('edited\n');
  });

  it('forwards it in a linked working tree that has it', async () => {
    const r = rig();
    git(r.dir, 'checkout', '-q', '-b', 'mine');
    const tree = path.join(r.root, 'tree');
    git(r.dir, 'worktree', 'add', '-q', tree, 'main');
    expect(await r.merge(await r.job(1, { 'src/b.ts': 'two\n' }))).toMatchObject({ kind: 'landed' });
    expect(fs.existsSync(path.join(tree, 'src/b.ts'))).toBe(true);
    expect(git(tree, 'status', '--porcelain')).toBe('');
  });

  it.each([true, false])('merges once more when the person committed meanwhile, and takes nothing back (checked out: %s)', async (checkedOut) => {
    const r = rig();
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    let theirs = '';
    const out = await r.merge(job, {
      wanted: () => {
        theirs ||= commit(r.dir, { 'other.txt': 'x' }, 'theirs');
        if (!checkedOut) git(r.dir, 'checkout', '-q', '-B', 'mine');
        return true;
      },
    });
    expect(out).toMatchObject({ kind: 'landed' });
    expect(git(r.dir, 'log', '-1', '--format=%P', 'main')).toBe(`${theirs} ${job.commit}`);
  });
});

describe('a merge that does not go in', () => {
  it('hands a conflict back with the new main in the worker\'s copy, and lands what the worker makes of it', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/a.ts': 'mine\n' });
    const theirs = pushFrom(r, { 'src/a.ts': 'theirs\n' }, 'theirs');
    expect(await r.merge(job)).toEqual({ kind: 'conflict', main: theirs, files: ['src/a.ts'] });
    const work = r.c.dir('work');
    expect(git(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('iterate-1');
    expect(git(work, 'rev-parse', 'main')).toBe(theirs);
    expect(git(r.c.dir('main'), 'status', '--porcelain')).toBe('');
    job.base = theirs;
    expect(() => git(work, 'merge', '-q', 'main')).toThrow();
    job.commit = commit(work, { 'src/a.ts': 'both\n' }, 'resolved');
    await r.c.check(job, r.main!, undefined, never);
    expect(await r.merge(job)).toMatchObject({ kind: 'landed' });
    expect(git(r.bare, 'show', 'main:src/a.ts')).toBe('both');
  });

  it('is told that the worker\'s copy has moved past the commit that was checked', async () => {
    const r = rig();
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    const head = commit(r.c.dir('work'), { 'src/c.ts': 'three\n' }, 'more');
    expect(await r.merge(job)).toEqual({ kind: 'moved', head, files: ['src/b.ts', 'src/c.ts'] });
    // One from the shelf is not held to it: the worker is on something else by then.
    expect(await r.merge(job, { onHand: false })).toMatchObject({ kind: 'landed' });
    expect(fs.existsSync(path.join(r.dir, 'src/c.ts'))).toBe(false);
  });

  it('blames the job for a check only when it passed before it', async () => {
    const r = rig();
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    const checks = ['test ! -f src/b.ts || { echo "b is not allowed"; false; }', 'echo always; false', 'true'];
    const out = await r.merge(job, { checks });
    expect(out).toMatchObject({ kind: 'broken', main: r.main, output: expect.stringContaining('b is not allowed') });
    expect((out as { output: string }).output).not.toContain('always');
    const said: Array<boolean | undefined> = [];
    const lands = (_f: string[], { failing }: Merged): boolean => Boolean(said.push(failing)) && !failing;
    expect(await r.merge(job, { checks: checks.slice(1), lands })).toEqual({ kind: 'ready', old: ['echo always; false'] });
    expect(said).toEqual([true]);
    expect(git(r.dir, 'log', '-1', '--format=%s', 'main')).toBe('first');
  });

  it.each([
    // It fails with the job and without it, by chance both times: run once more, it is seen for what it is.
    [2, 'broken'],
    // Down for longer than that, so it is not held against the job. What it says later is another matter.
    [3, 'ready'],
  ])('lets no job through on a check that failed without it once: later ones are held to it (failing %i times by chance)', async (chance, first) => {
    const r = rig();
    const runs = path.join(r.root, 'runs');
    const check = `echo x >> '${runs}'; [ "$(wc -l < '${runs}')" -gt ${chance} ] && test ! -f src/bad.ts`;
    const o = { checks: [check], lands: () => false };
    expect(await r.merge(await r.job(1, { 'src/b.ts': 'two\n' }), o)).toMatchObject({ kind: first });
    expect(await r.merge(await r.job(2, { 'src/bad.ts': 'bad\n' }), o)).toMatchObject({ kind: 'broken' });
    expect(await r.merge(await r.job(3, { 'src/c.ts': 'good\n' }), o)).toEqual({ kind: 'ready' });
  });

  it('asks with the files the merge changes, a moved one by both names', async () => {
    const r = rig();
    const item = await r.job(1, { 'docs/x.md': 'x\n' });
    const work = r.c.dir('work');
    git(work, 'mv', 'src/a.ts', 'docs/a.md');
    git(work, 'commit', '-q', '-m', 'move');
    item.commit = git(work, 'rev-parse', 'HEAD');
    await r.c.check(item, r.main!, undefined, never);
    const asked: string[][] = [];
    await r.merge(item, { lands: (f) => Boolean(asked.push(f)) && false });
    expect(asked).toEqual([['docs/a.md', 'docs/x.md', 'src/a.ts']]);
  });

  it('says what the project\'s agents go by, as it is with the change in: files known by name, links to one, and what they mention', async () => {
    const r = rig();
    commit(r.dir, { 'AGENTS.md': 'Read `docs/rules-of-old.md`.\nNo document here.\nNone here.\nRead all of\nwhat is in docs/how/\n', 'pkg/how/SKILL.md': 'See references/config.md\n', '.claude/commands/go.md': 'as docs/go.md says\n', 'docs/style.md': 'x\n', 'docs/agents.md': 'see docs/plain.md\n' }, 'rules');
    fs.symlinkSync('docs/style.md', path.join(r.dir, 'CLAUDE.md'));
    commit(r.dir, {}, 'a link for one');
    const asked: Array<NonNullable<Merged['rules']>> = [];
    let first = true;
    const lands = (_f: string[], { rules }: Merged): boolean => (rules ? Boolean(asked.push(rules)) && false : first);
    await r.merge(await r.job(1, { 'docs/x.md': 'x\n' }), { lands });
    expect([...asked[0]!.files].sort()).toEqual(['.claude/commands/go.md', 'AGENTS.md', 'CLAUDE.md', 'pkg/how/SKILL.md']);
    for (const named of ['docs/rules-of-old.md', 'references/config.md', 'docs/go.md', 'docs/style.md']) expect(asked[0]!.text).toContain(named);
    expect(asked[0]!.text).not.toContain('plain.md');
    expect(asked[0]!.text).toContain('Read all of\nwhat is in docs/how/\n');
    expect(asked[0]!.text).not.toContain('No document here.');
    // Not looked for where the answer is no without them.
    first = false;
    await r.merge(await r.job(2, { 'src/b.ts': 'x\n' }), { lands });
    expect(asked).toHaveLength(1);
  });

  it('puts nothing in once it was called off', async () => {
    const r = rig({ remote: true });
    const at = git(r.bare, 'rev-parse', 'main');
    await expect(r.merge(await r.job(1, { 'src/b.ts': 'two\n' }), { wanted: () => false })).rejects.toBeInstanceOf(CalledOff);
    const stop = new AbortController();
    const run = r.merge(await r.job(2, { 'src/c.ts': 'two\n' }), { checks: ['sleep 20'], signal: stop.signal });
    setTimeout(() => stop.abort(), 1_500);
    await expect(run).rejects.toBeInstanceOf(CalledOff);
    expect(git(r.bare, 'rev-parse', 'main')).toBe(at);
  });
});

describe('commits that went around it', () => {
  it('are seen by the commit itself and by the same change under another one; anybody else\'s are not', async () => {
    const r = rig({ remote: true });
    // A branch of the person's that existed before the copies were made is theirs, wherever it is merged later.
    git(r.dir, 'checkout', '-q', '-b', 'feature');
    commit(r.dir, { 'feature.txt': 'x' }, 'their feature');
    const job = await r.job(1, { 'src/b.ts': 'two\n' }, 'Add b');
    git(r.dir, 'push', '-q', 'origin', 'feature:main');
    pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    expect(await r.sync()).toEqual([]);

    git(r.c.dir('work'), 'push', '-q', r.bare, 'HEAD:refs/heads/side');
    const other = path.join(r.root, 'other');
    git(other, 'fetch', '-q', 'origin');
    git(other, 'cherry-pick', job.commit!);
    git(other, 'push', '-q', 'origin', 'main');
    expect(await r.sync()).toEqual([expect.stringContaining('Add b')]);
    // Said once: it is on record now.
    expect(await r.sync()).toEqual([]);
    git(other, 'merge', '-q', '--no-ff', '-m', 'sneak', 'origin/side');
    git(other, 'push', '-q', 'origin', 'main');
    expect(await r.sync()).toEqual([expect.stringContaining('Add b')]);
  });

  it('do not include what it landed itself, even when that was not written down', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    const before = r.main;
    await r.merge(job, { cut: true });
    r.main = before;
    expect(await r.sync([job.commit!])).toEqual([]);
    r.main = before;
    expect(await r.sync()).not.toEqual([]);
  });
});

describe('the copies', () => {
  it('have no remote and none of the person\'s branches, and commit under their name', async () => {
    const r = rig({ remote: true });
    git(r.dir, 'config', 'user.name', 'The Person');
    git(r.dir, 'config', 'user.email', 'person@example.com');
    git(r.dir, 'checkout', '-q', '-b', 'mine');
    await r.job(1, { 'src/b.ts': 'two\n' });
    for (const name of ['main', 'work', 'check'] as const) {
      expect(git(r.c.dir(name), 'remote')).toBe('');
      expect(git(r.c.dir(name), 'for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes').split('\n')).not.toContain('mine');
      expect(execFileSync('git', ['-C', r.c.dir(name), 'config', 'user.name']).toString().trim()).toBe('The Person');
    }
    expect(fs.statSync(r.home).mode & 0o777).toBe(0o700);
  });

  it('start each job clean from the latest commit, whatever state the last worker left', async () => {
    const r = rig({ remote: true });
    await r.job(1, { 'src/b.ts': 'two\n' });
    const work = r.c.dir('work');
    git(work, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(work, 'src/a.ts'), 'junk');
    fs.writeFileSync(path.join(work, 'left.txt'), 'junk');
    execFileSync('bash', ['-c', `${GIT_DIRS} : > "$G/index.lock"`], { cwd: work });
    const theirs = pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    const item = { n: 2, checks: 0 } as IterateItem;
    await r.prepare(item);
    expect(await r.c.work(item)).toEqual({ head: theirs, files: [], dirty: [] });
    expect(git(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('iterate-2');
  });

  it('are not held up by working trees an agent added to them, and what it committed in one is still known', async () => {
    const r = rig({ remote: true });
    fs.writeFileSync(path.join(r.dir, '.gitignore'), '.trees\n');
    commit(r.dir, {}, 'ignore');
    git(r.dir, 'push', '-q', 'origin', 'main');
    await r.job(1, { 'src/b.ts': 'two\n' });
    const work = r.c.dir('work');
    // One in a place of its own, one the project ignores as many do: on the project's branch and on the next job's.
    const [outside, inside, loose] = [path.join(r.root, 'tree'), path.join(work, '.trees', 'x'), path.join(r.root, 'loose')];
    git(work, 'worktree', 'add', '-q', outside, 'main');
    git(work, 'worktree', 'add', '-q', '-b', 'iterate-2', inside);
    git(work, 'worktree', 'add', '-q', '--detach', loose, 'main');
    const sneaked = commit(loose, { 'src/s.ts': 's\n' }, 'sneaked in');
    git(loose, 'push', '-q', r.bare, 'HEAD:refs/heads/side');
    const theirs = pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    const item = { n: 2, checks: 0 } as IterateItem;
    await r.prepare(item);
    expect(await r.c.work(item)).toEqual({ head: theirs, files: [], dirty: [] });
    expect(git(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('iterate-2');
    expect(git(work, 'rev-parse', 'main')).toBe(theirs);
    // What it put elsewhere is not deleted; a whole checkout inside the copy would be there for good.
    expect([outside, inside, loose].map((d) => fs.existsSync(d))).toEqual([true, false, true]);
    git(r.bare, 'update-ref', 'refs/heads/main', sneaked);
    expect(await r.sync()).toEqual([expect.stringContaining('sneaked in')]);
  });

  it('are cleared of directories nobody may write in, as a Go module cache is, in the evidence and at the end too', async () => {
    const r = rig();
    commit(r.dir, { 'data/x.txt': 'x\n' }, 'data');
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    const shut = (dir: string, mode: number): void => {
      fs.mkdirSync(path.join(dir, 'mod', 'x@v1'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'mod', 'x@v1', 'x.go'), 'x', { mode: 0o444 });
      fs.chmodSync(path.join(dir, 'mod', 'x@v1'), mode);
      fs.chmodSync(path.join(dir, 'mod'), mode);
    };
    for (const name of ['main', 'work', 'check'] as const) {
      shut(path.join(r.c.dir(name), 'cache'), name === 'work' ? 0o000 : 0o555);
      fs.chmodSync(path.join(r.c.dir(name), 'data'), 0o555);
    }
    shut(path.join(r.c.evidenceDir(1, 1), 'tmp'), 0o555);
    const objects = (): string[] => execFileSync('find', [path.join(r.dir, '.git', 'objects'), '-type', 'f', '-printf', '%m %p\n']).toString().trim().split('\n');
    const before = objects();
    expect(await r.merge(job)).toMatchObject({ kind: 'landed' });
    commit(r.dir, { 'data/x.txt': 'y\n' }, 'data moved');
    const next = await r.job(2, { 'data/x.txt': 'z\n' });
    expect(fs.existsSync(path.join(r.home, 'evidence', '1-1'))).toBe(false);
    for (const name of ['main', 'work', 'check'] as const) expect(fs.existsSync(path.join(r.c.dir(name), 'cache'))).toBe(false);
    expect(await r.merge(next)).toMatchObject({ kind: 'landed' });
    shut(path.join(r.c.evidenceDir(2, 1), 'tmp'), 0o555);
    shut(path.join(r.c.dir('work'), 'cache'), 0o555);
    await r.c.remove();
    expect(fs.existsSync(r.home)).toBe(false);
    // The copies' object files are the project's own, by hard links: theirs keep their modes.
    expect(objects()).toEqual(expect.arrayContaining(before));
  });

  it('put a job taken back from the shelf at its own commit, with the new main beside it', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    await r.job(2, { 'src/c.ts': 'three\n' });
    const theirs = pushFrom(r, { 'src/b.ts': 'theirs\n' }, 'theirs');
    // The worker's copy is made anew meanwhile: the commit is kept with the gateway's.
    fs.rmSync(r.c.dir('work'), { recursive: true });
    fs.rmSync(r.c.dir('check'), { recursive: true });
    job.rework = 'conflict';
    await r.prepare(job);
    expect((await r.c.work(job)).head).toBe(job.commit);
    expect(git(r.c.dir('work'), 'rev-parse', 'main')).toBe(theirs);
  });

  it('never reach past themselves: a deleted .git, or one pointing elsewhere, resets nobody else\'s files', async () => {
    const r = rig();
    // A parent directory that is a repository of its own, as a home directory with dotfiles is.
    git(r.root, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(r.root, '.gitignore'), '/app\n/logs\n/.fleetherd\n');
    commit(r.root, { 'dotfile': 'one\n' }, 'home');
    fs.writeFileSync(path.join(r.root, 'dotfile'), 'edited\n');
    fs.writeFileSync(path.join(r.root, 'keep.txt'), 'untracked');
    fs.writeFileSync(path.join(r.dir, 'src/a.ts'), 'edited\n');
    const before = [snapshot(r.root), snapshot(r.dir)];
    await r.job(1, { 'src/b.ts': 'two\n' });
    fs.rmSync(path.join(r.c.dir('work'), '.git'), { recursive: true });
    await expect(r.c.work({ n: 1 } as IterateItem)).rejects.toThrow();
    await r.job(2, { 'src/b.ts': 'two\n' });
    git(r.c.dir('work'), 'config', 'core.worktree', r.dir);
    await r.job(3, { 'src/b.ts': 'two\n' });
    expect([snapshot(r.root), snapshot(r.dir)]).toEqual(before);
    // The project's own .git gone: the parent's repository is not taken for it.
    fs.renameSync(path.join(r.dir, '.git'), path.join(r.dir, '.git-away'));
    await expect(r.sync()).rejects.toThrow();
    expect(snapshot(r.root)).toBe(before[0]);
  });

  it('check exactly the commit asked for, and say what changed and which files hold the rules', async () => {
    const r = rig();
    fs.symlinkSync('AGENTS.md', path.join(r.dir, 'CLAUDE.md'));
    commit(r.dir, {}, 'link');
    const job = await r.job(1, { 'src/b.ts': 'two\n' }, 'Add b');
    commit(r.c.dir('work'), { 'src/c.ts': 'later\n' }, 'later');
    fs.mkdirSync(r.c.evidenceDir(1, 1), { recursive: true });
    fs.writeFileSync(path.join(r.c.evidenceDir(1, 1), 'old.txt'), 'x');
    const { change, rules } = await r.c.check(job, r.main!, undefined, never);
    expect(git(r.c.dir('check'), 'rev-parse', 'HEAD')).toBe(job.commit);
    expect(fs.existsSync(path.join(r.c.dir('check'), 'src/c.ts'))).toBe(false);
    expect(change).toMatch(/Add b[\s\S]*src\/b\.ts \| 1 \+/);
    expect(change).not.toContain('later');
    expect(rules).toEqual(['AGENTS.md']);
    expect(fs.readdirSync(r.c.evidenceDir(1, 1))).toEqual([]);
  });

  it('are deleted with the refs in the project, and nothing else', async () => {
    const r = rig({ remote: true });
    const before = snapshot(r.dir);
    await r.job(1, { 'src/b.ts': 'two\n' });
    expect(git(r.dir, 'for-each-ref', 'refs/iterate')).not.toBe('');
    await r.c.remove();
    expect(fs.existsSync(r.home)).toBe(false);
    expect(git(r.dir, 'for-each-ref', 'refs/iterate')).toBe('');
    expect(snapshot(r.dir)).toBe(before);
    const odd = new IterateCopies({ id: 'abc123', ws: localWorkspace(r.dir), project: { host: 'local', dir: r.dir, branch: 'main' }, home: r.dir, run: commandRunner(undefined, r.root), locale: () => 'en' });
    await expect(odd.remove()).rejects.toThrow('refusing to delete');
  });

  it('take what the page keeps of each with them, and nothing of a directory one of them was made to lead to', async () => {
    const r = rig();
    await r.job(1, { 'src/b.ts': 'two\n' });
    const outside = path.join(r.root, 'somebody-elses');
    execFileSync('git', ['clone', '-q', r.dir, outside], { stdio: 'ignore' });
    fs.rmSync(r.c.dir('work'), { recursive: true });
    fs.symlinkSync(outside, r.c.dir('work'));
    fs.rmSync(path.join(r.c.dir('check'), '.git'), { recursive: true });
    fs.symlinkSync(path.join(outside, '.git'), path.join(r.c.dir('check'), '.git'));
    const before = snapshot(outside);
    const kept = (dir: string): string => snapshotDirOf(r.root, fs.realpathSync(dir));
    const [theirs, ...ours] = [outside, r.c.dir('main'), r.c.dir('check')].map(kept) as [string, string, string];
    for (const dir of [theirs, ...ours]) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await r.c.remove()).toBeUndefined();
    } finally {
      said.mockRestore();
    }
    expect([theirs, ...ours].filter((dir) => fs.existsSync(dir))).toEqual([theirs]);
    expect(fs.existsSync(r.home)).toBe(false);
    expect(snapshot(outside)).toBe(before);
  });
});

/** Whether files of another user's can be made here, which is what a container run as root leaves behind. */
const sudo = ((): boolean => {
  try {
    execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
    return process.getuid?.() !== 0;
  } catch {
    return false;
  }
})();
const asRoot = (script: string, cwd: string): Buffer => execFileSync('sudo', ['-n', 'sh', '-c', script], { cwd });

describe('a copy nothing works in any more', () => {
  const o = { checks: ['test ! -e data'], lands: () => false };
  const names = ['main', 'work', 'check'] as const;
  const olds = (r: Rig): string[] => fs.readdirSync(r.home).filter((f) => f.includes('.old-')).sort();

  it.each<[string, string]>([
    ['on a branch with no commit', 'git checkout -q --orphan nowhere'],
    ['on the project\'s branch, which is gone', 'git checkout -q --detach; git branch -q -D main 2>/dev/null; git symbolic-ref HEAD refs/heads/main'],
    ['with locks nobody holds', 'mkdir -p $C/refs/iterate/item; for l in refs/heads/main refs/heads/iterate-2 refs/iterate/main refs/iterate/item/2 packed-refs HEAD config; do : > $C/$l.lock; done; for l in HEAD index; do : > $G/$l.lock; done'],
    ['with a branch in the way of the next one', 'git checkout -q --detach; { git branch -q -D main; git branch -q main/x; git branch -q iterate-2/x; } 2>/dev/null; true'],
    ['with half an index', 'echo x > $G/index'],
    ['with no HEAD', ': > $G/HEAD; : > $C/HEAD'],
    ['with a configuration nobody can read', 'echo "[" >> $C/config'],
    ['with references that lead nowhere', 'rm -f $C/packed-refs; echo x > $C/refs/heads/main; echo 1111111111111111111111111111111111111111 > $C/refs/heads/iterate-2; echo x > $C/refs/iterate/main'],
    ['that is a file', 'd=$PWD; cd ..; rm -rf "$d"; echo x > "$d"'],
  ])('is worked in again %s', async (_how, by) => {
    const r = rig({ remote: true });
    const kept = await r.job(1, { 'src/b.ts': 'two\n' });
    expect(await r.merge(kept, o)).toEqual({ kind: 'ready' });
    for (const name of ['merge', ...names] as const) execFileSync('bash', ['-c', GIT_DIRS + by], { cwd: r.c.dir(name) });
    // The project has moved on as well, which has the copies looked through for where it came from.
    pushFrom(r, { 'other.txt': 'x' }, 'theirs');
    expect(await r.merge(await r.job(2, { 'src/c.ts': 'three\n' }), o)).toEqual({ kind: 'ready' });
    await r.c.showMain(r.main!, undefined, never);
    for (const name of names) expect(git(r.c.dir(name), 'status', '--porcelain')).toBe('');
    expect(olds(r)).toEqual([]);
    if (!by.startsWith('d=')) expect(await r.merge(kept, { onHand: false })).toMatchObject({ kind: 'landed' });
  }, 60_000);

  it.skipIf(!sudo)('is put aside with what cannot be deleted in it, and what waits on the shelf is not lost with it', async () => {
    const r = rig({ remote: true });
    fs.writeFileSync(path.join(r.dir, '.gitignore'), 'cache\n');
    commit(r.dir, {}, 'ignore');
    git(r.dir, 'push', '-q', 'origin', 'main');
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const kept = await r.job(1, { 'src/b.ts': 'two\n' });
      expect(await r.merge(kept, o)).toEqual({ kind: 'ready' });
      // As a database in a container leaves it: beside the code, in what git ignores, in the proof.
      for (const name of names) asRoot('mkdir -p data cache/db && echo x > data/x && echo x > cache/db/x && chmod 700 cache/db', r.c.dir(name));
      asRoot('mkdir -p tmp && echo x > tmp/x', r.c.evidenceDir(1, 1));
      const job = await r.job(2, { 'src/c.ts': 'three\n' });
      expect(await r.merge(job, o)).toEqual({ kind: 'ready' });
      expect(fs.readdirSync(r.c.evidenceDir(2, 1))).toEqual([]);
      await r.c.showMain(r.main!, undefined, never);
      expect(olds(r)).toEqual(['check.old-1', 'evidence.old-1', 'main.old-1', 'work.old-1']);
      // What is left there is what nobody but root can delete, not a whole copy.
      expect(fs.readdirSync(path.join(r.home, 'main.old-1')).sort()).toEqual(['cache', 'data']);
      expect(said.mock.calls.flat().join('\n')).toContain('main.old-1');
      // The project's checks can leave it too, in the middle of a merge.
      const by = { checks: ['sudo -n sh -c "mkdir data; echo x > data/x"; false'], lands: () => false };
      expect(await r.merge(await r.job(3, { 'src/d.ts': 'x\n' }), by)).toEqual({ kind: 'ready', old: by.checks });
      expect(await r.merge(kept, { onHand: false })).toMatchObject({ kind: 'landed' });
      // Deleted, it says what is still there; the refs in the project are gone.
      const left = await r.c.remove();
      // The first few of it, in whatever order the directory has them.
      expect(left).toContain(`${r.home}/`);
      expect(left).toMatch(/\.old-\d+\/(?:.*\/)?x(?:\n|$)/);
      expect(git(r.dir, 'for-each-ref', 'refs/iterate')).toBe('');
      expect(fs.readdirSync(r.home).every((f) => f.includes('.old-'))).toBe(true);
    } finally {
      asRoot(`rm -rf '${r.home}'`, '/');
      said.mockRestore();
    }
  }, 90_000);

  it('is kept while no other can be made, and says in one sentence what is wrong and where', async () => {
    const r = rig();
    const kept = await r.job(1, { 'src/b.ts': 'two\n' });
    expect(await r.merge(kept, o)).toEqual({ kind: 'ready' });
    fs.rmSync(path.join(r.home, 'repo.git', 'objects'), { recursive: true });
    const files = (): string[] => fs.readdirSync(r.home).sort();
    const before = files();
    fs.renameSync(path.join(r.dir, '.git'), path.join(r.dir, '.git-away'));
    await expect(r.c.showMain(r.main!, undefined, never)).rejects.toThrow(/^the copy .*\/repo\.git cannot be used, and no other could be made in its place: git clone/);
    expect(files()).toEqual(before);
    fs.renameSync(path.join(r.dir, '.git-away'), path.join(r.dir, '.git'));
    fs.rmSync(r.c.dir('work'), { recursive: true });
    fs.rmSync(r.c.dir('check'), { recursive: true });
    expect(await r.merge(kept, { onHand: false })).toMatchObject({ kind: 'landed' });
  });

  it('is deleted without the project, when that is gone', async () => {
    const r = rig();
    await r.job(1, { 'src/b.ts': 'two\n' });
    fs.rmSync(r.dir, { recursive: true });
    expect(await r.c.remove()).toBeUndefined();
    expect(fs.existsSync(r.home)).toBe(false);
  });
});

describe('what a check goes by', () => {
  /** A build that leaves what it made for files that are gone since, as tsc does, and tests run from there. */
  const BUILD = 'mkdir -p dist && for f in src/*.sh; do [ ! -e "$f" ] || cp "$f" dist/; done';
  const TESTS = 'for t in dist/*.test.sh; do [ ! -e "$t" ] || sh "$t" || { echo "$t failed"; exit 1; }; done';
  const AT_ONCE = [`${BUILD} && ${TESTS}`];
  const o = { checks: AT_ONCE, lands: () => false };
  function built(over: { setup?: string } = {}): Rig {
    const r = rig(over);
    commit(r.dir, { '.gitignore': 'dist\nnode_modules\n.cache\n', 'src/lib.sh': 'answer=1\n', 'src/lib.test.sh': '. dist/lib.sh; [ "$answer" = 1 ]\n' }, 'tests');
    return r;
  }
  const feature = { 'src/new.sh': 'new=1\n', 'src/new.test.sh': '. dist/new.sh; [ "$new" = 1 ]\n' };
  const broken = { 'src/lib.sh': 'answer=2\n' };

  it('is the commit, not what an earlier one was built into: a good job is no excuse for the next, nor a bad one held against it', async () => {
    const r = built();
    expect(await r.merge(await r.job(1, feature), o)).toEqual({ kind: 'ready' });
    expect(await r.merge(await r.job(2, { 'src/b.ts': 'two\n' }), o)).toEqual({ kind: 'ready' });
    expect(await r.merge(await r.job(3, broken), o)).toMatchObject({ kind: 'broken' });
    expect(await r.merge(await r.job(4, { 'src/new.test.sh': 'false\n' }), o)).toMatchObject({ kind: 'broken' });
    expect(await r.merge(await r.job(5, { 'src/c.ts': 'three\n' }), o)).toEqual({ kind: 'ready' });
  }, 60_000);

  it('is made by the checks before it too: one that lives on what an earlier one builds is not excused for missing that', async () => {
    const r = built();
    const both = { checks: [BUILD, TESTS], lands: () => false };
    expect(await r.merge(await r.job(1, feature), both)).toEqual({ kind: 'ready' });
    expect(await r.merge(await r.job(2, broken), both)).toMatchObject({ kind: 'broken', output: expect.stringContaining('lib.test.sh failed') });
    // On record as good without the job: what it was built into then is not there any more.
    expect(await r.merge(await r.job(3, broken), both)).toMatchObject({ kind: 'broken' });
  }, 60_000);

  it('is not what the worker or the checker had made of the last job either', async () => {
    const r = built();
    await r.job(1, feature);
    for (const name of ['work', 'check'] as const) execFileSync('bash', ['-c', `${BUILD}; mkdir -p .cache; echo x > .cache/x`], { cwd: r.c.dir(name) });
    await r.job(2, { 'src/b.ts': 'two\n' });
    for (const name of ['work', 'check'] as const) expect(fs.readdirSync(r.c.dir(name)).sort()).toEqual(['.git', '.gitignore', 'AGENTS.md', 'README.md', 'src']);
  });

  it('is not a file somebody had git take for unchanged', async () => {
    const r = built();
    await r.job(1, { 'src/b.ts': 'two\n' });
    for (const [name, flag] of [['main', '--skip-worktree'], ['work', '--skip-worktree'], ['check', '--assume-unchanged']] as const) {
      git(r.c.dir(name), 'update-index', flag, 'src/lib.sh');
      fs.writeFileSync(path.join(r.c.dir(name), 'src/lib.sh'), 'answer=3\n');
    }
    expect(await r.merge(await r.job(2, { 'src/c.ts': 'three\n' }), o)).toEqual({ kind: 'ready' });
    await r.c.showMain(r.main!, undefined, never);
    for (const name of ['main', 'work', 'check'] as const) expect(fs.readFileSync(path.join(r.c.dir(name), 'src/lib.sh'), 'utf8')).toBe('answer=1\n');
  });
});

describe('a copy that is put at a commit', () => {
  const lands = (): boolean => false;

  /** What a setup makes goes by more than the files that say what it installs. */
  it.each<[string, { tool: string; setup: string; files: Record<string, string>; from: string }]>([
    // As npm ci does with a binding.gyp in the project, whatever its package.json says.
    ['code of the project\'s own that an install builds', {
      tool: 'rm -rf node_modules && mkdir node_modules && { [ ! -e binding.gyp ] || { mkdir -p build && cp src/addon.c build/made; }; }',
      setup: 'ROOT/bin/npm ci',
      files: { '.gitignore': 'node_modules\nbuild\n', 'package.json': '{"name": "app"}\n', 'package-lock.json': '{}\n', 'binding.gyp': '{}\n' },
      from: 'src/addon.c',
    }],
    ['a list that the one it is given names', {
      tool: 'mkdir -p build && cp "$(sed -n "s/^-r //p" "$3")" build/made',
      setup: 'ROOT/bin/pip install -r requirements.txt',
      files: { '.gitignore': 'build\n', 'requirements.txt': '-r base.txt\n' },
      from: 'base.txt',
    }],
  ])('has everything made for that one: %s', async (_what, { tool, setup, files, from }) => {
    const r = rig({ setup });
    const bin = path.join(r.root, setup.split(' ')[0]!.replace('ROOT/', ''));
    fs.mkdirSync(path.dirname(bin));
    fs.writeFileSync(bin, `#!/bin/sh\n${tool}\n`, { mode: 0o755 });
    commit(r.dir, { ...files, [from]: '1\n', 'src/expected': '1\n' }, 'app');
    const o = { checks: ['cmp build/made src/expected'], lands };
    expect(await r.merge(await r.job(1, { 'src/b.ts': 'x\n' }), o)).toEqual({ kind: 'ready' });
    expect(await r.merge(await r.job(2, { [from]: '2\n' }), o)).toMatchObject({ kind: 'broken' });
    expect(await r.merge(await r.job(3, { [from]: '3\n', 'src/expected': '3\n' }), o)).toEqual({ kind: 'ready' });
  }, 60_000);

  it('has nothing left in a submodule by the job before', async () => {
    const lib = path.join(tmp(), 'lib');
    fs.mkdirSync(lib);
    git(lib, 'init', '-q', '-b', 'main');
    commit(lib, { '.gitignore': 'out\n', 'lib.txt': 'lib\n' }, 'lib');
    const r = rig({ setup: 'git -c protocol.file.allow=always submodule update -q --init' });
    git(r.dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'sub');
    commit(r.dir, { 'src/lib.sh': 'answer=1\n', 'src/lib.test.sh': '. src/lib.sh; [ "$answer" = 1 ]\n' }, 'tests');
    const o = { checks: ['test -e sub/lib.txt && mkdir -p sub/out && cp src/*.test.sh sub/out/ && for t in sub/out/*; do sh "$t" || { echo "$t failed"; exit 1; }; done'], lands };
    expect(await r.merge(await r.job(1, { 'src/new.sh': 'new=1\n', 'src/new.test.sh': '. src/new.sh; [ "$new" = 1 ]\n' }), o)).toEqual({ kind: 'ready' });
    expect(await r.merge(await r.job(2, { 'src/lib.sh': 'answer=2\n' }), o)).toMatchObject({ kind: 'broken', output: expect.stringContaining('lib.test.sh failed') });
    expect(await r.merge(await r.job(3, { 'src/b.ts': 'x\n' }), o)).toEqual({ kind: 'ready' });
  }, 60_000);

  it('has its setup run though that left nothing there: what it started is gone after the machine was', async () => {
    const r = rig({ setup: 'echo up > ROOT/service' });
    const service = path.join(r.root, 'service');
    const o = { checks: [`test -e '${service}'`], lands };
    const job = await r.job(1, { 'src/b.ts': 'x\n' });
    expect(await r.merge(job, o)).toEqual({ kind: 'ready' });
    fs.rmSync(service);
    expect(await r.merge(job, o)).toEqual({ kind: 'ready' });
  });

  /** The person has something staged, and a working tree beside it; an agent links its copies to all that. */
  async function linked(by: string): Promise<{ r: Rig; link: (...names: CopyName[]) => void; unchanged: () => void }> {
    const r = rig({ remote: true, setup: 'true' });
    git(r.dir, 'worktree', 'add', '-q', '-b', 'mine', path.join(r.root, 'tree'));
    git(r.dir, 'config', 'user.name', 'The Person');
    fs.writeFileSync(path.join(r.dir, 'src/a.ts'), 'staged\n');
    git(r.dir, 'add', '-A');
    expect(await r.merge(await r.job(1, { 'src/b.ts': 'x\n' }), { checks: ['true'], lands })).toEqual({ kind: 'ready' });
    const [before, files] = [repository(r.dir), fs.readdirSync(r.dir).sort()];
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['HEAD', 'config', 'index', 'logs/HEAD', 'info/exclude', 'refs/heads/main', 'worktrees/tree/HEAD', 'worktrees/tree/index']));
    return {
      r,
      link: (...names) => {
        for (const name of names) execFileSync('bash', ['-c', GIT_DIRS + by], { cwd: r.c.dir(name), env: { ...process.env, P: r.dir } });
      },
      unchanged: () => {
        expect(repository(r.dir)).toEqual(before);
        expect(fs.readdirSync(r.dir).sort()).toEqual(files);
        expect(fs.readFileSync(path.join(r.dir, 'src/a.ts'), 'utf8')).toBe('staged\n');
      },
    };
  }
  const GIT_LINK = 'rm -rf .git && ln -s "$P/.git" .git';

  it.each<[string, string]>([
    ['its .git is', GIT_LINK],
    ['it is itself', 'd=$PWD; cd .. && rm -rf "$d" && ln -s "$P" "$d"'],
    ['its .git leads on to', 'echo "$P/.git" > $G/commondir'],
    ['the refs in its .git are', 'rm -rf $G/refs && ln -s "$P/.git/refs" $G/refs'],
    ['the excludes in its .git are', 'rm -rf $G/info && ln -s "$P/.git/info" $G/info'],
  ])('is made anew, and nothing is read or written through it, where %s the person\'s', async (_how, by) => {
    const { r, link, unchanged } = await linked(by);
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      link('main', 'work', 'check');
      const job = await r.job(2, { 'src/c.ts': 'x\n' });
      unchanged();
      await r.c.showMain(r.main!, r.setup, never);
      unchanged();
      // What it had for itself is not looked for in there; the other two have this one too.
      link('main');
      await r.c.showMain(r.main!, r.setup, never);
      unchanged();
      expect(await r.merge(job, { onHand: false, checks: ['test -e src/c.ts'], lands })).toEqual({ kind: 'ready' });
      unchanged();
      for (const name of ['main', 'work', 'check'] as const) {
        const at = path.join(r.c.dir(name), '.git');
        expect(fs.lstatSync(at).isFile()).toBe(true);
        expect(fs.realpathSync(path.resolve(r.c.dir(name), git(r.c.dir(name), 'rev-parse', '--git-common-dir')))).toBe(fs.realpathSync(path.join(r.home, 'repo.git')));
      }
    } finally {
      said.mockRestore();
    }
  }, 60_000);

  it('is deleted, and not what it was made to lead to', async () => {
    const { r, link, unchanged } = await linked(GIT_LINK);
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      link('main', 'work', 'check');
      expect(await r.c.remove()).toBeUndefined();
      unchanged();
      expect(fs.existsSync(r.home)).toBe(false);
    } finally {
      said.mockRestore();
    }
  });
});

describe('dependencies', () => {
  /** A package manager that installs what the lock file says, and keeps count. */
  function npm(files: Record<string, string> = {}, more = ''): { r: Rig; runs: () => number } {
    const r = rig({ setup: `ROOT/bin/npm ci${more}` });
    const bin = path.join(r.root, 'bin', 'npm');
    fs.mkdirSync(path.dirname(bin));
    fs.writeFileSync(bin, `#!/bin/sh\nmkdir node_modules node_modules/lib && cp package-lock.json node_modules/lib/index && echo run >> '${r.root}/runs'\n`, { mode: 0o755 });
    commit(r.dir, { '.gitignore': 'node_modules\ndist\n', 'package-lock.json': 'one\n', ...files }, 'lock');
    return { r, runs: () => (fs.existsSync(path.join(r.root, 'runs')) ? fs.readFileSync(path.join(r.root, 'runs'), 'utf8').split('\n').length - 1 : 0) };
  }

  it('are installed in an empty copy, once for the worker, once for the reviewer and once for each run of the checks', async () => {
    const { r, runs } = npm();
    // What a check leaves in them is not there for the next one, nor for the same one without the job.
    const spoils = 'test ! -e node_modules/lib/more && touch node_modules/lib/more && echo other > node_modules/lib/index';
    expect(await r.merge(await r.job(1, { 'src/b.ts': 'x\n' }), { checks: [spoils], lands: () => false })).toEqual({ kind: 'ready' });
    expect(runs()).toBe(3);
    const o = { checks: [`grep -qx one node_modules/lib/index && ${spoils} && test ! -e src/bad.ts`], lands: () => false };
    expect(await r.merge(await r.job(2, { 'src/bad.ts': 'x\n' }), o)).toMatchObject({ kind: 'broken' });
    expect(runs()).toBe(7);
  }, 60_000);

  it('are not installed again to show the main agent the commit it has in front of it, or the one that has just gone in', async () => {
    const { r, runs } = npm({ 'src/lib': 'good\n' });
    const main = r.c.dir('main');
    const show = async (setup = r.setup): Promise<number> => {
      const before = runs();
      await r.sync();
      await r.c.showMain(r.main!, setup, never);
      // On no branch: git has one in a single tree, and the project's is there for the worker to merge.
      expect([git(main, 'rev-parse', 'HEAD'), git(main, 'rev-parse', '--abbrev-ref', 'HEAD'), git(main, 'status', '--porcelain')]).toEqual([r.main, 'HEAD', '']);
      return runs() - before;
    };
    expect(await show()).toBe(1);
    fs.writeFileSync(path.join(main, 'src/lib'), 'edited\n');
    fs.writeFileSync(path.join(main, 'src/tried'), 'x');
    expect(await show()).toBe(0);
    expect(fs.existsSync(path.join(main, 'node_modules/lib/index'))).toBe(true);
    expect(await show(`${r.setup} && true`)).toBe(1);
    const o = { checks: ['test -e node_modules/lib/index'] };
    expect(await r.merge(await r.job(1, { 'src/b.ts': 'x\n' }), o)).toMatchObject({ kind: 'landed' });
    expect(await show()).toBe(0);
    // One that did not go in was merged elsewhere: nothing of it is seen here, and nothing has to be put right.
    expect(await r.merge(await r.job(2, { 'src/c.ts': 'x\n' }), { ...o, lands: () => false })).toEqual({ kind: 'ready' });
    expect(fs.existsSync(path.join(main, 'src/c.ts'))).toBe(false);
    expect(await show()).toBe(0);
    // What is judged is made anew, whatever is there.
    fs.writeFileSync(path.join(main, 'node_modules/lib/index'), 'spoilt\n');
    const before = runs();
    expect(await r.merge(await r.job(3, { 'src/d.ts': 'x\n' }), { checks: ['grep -qx one node_modules/lib/index'], lands: () => false })).toEqual({ kind: 'ready' });
    expect(runs() - before).toBe(3);
  }, 60_000);

  it('may come with a hook the setup links into the repository: that makes no copy a broken one', async () => {
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { r } = npm({ 'hook.sh': '#!/bin/sh\n' }, ' && h=$(git rev-parse --git-path hooks) && mkdir -p "$h" && ln -sf ../../hook.sh "$h/pre-commit"');
      for (const n of [1, 2]) expect(await r.merge(await r.job(n, { [`src/${n}.ts`]: 'x\n' }), { checks: ['test -L "$(git rev-parse --git-path hooks)/pre-commit"'], lands: () => false })).toEqual({ kind: 'ready' });
      // Its own lines only: test files share a process, and a timer of another one may speak meanwhile.
      expect(said.mock.calls.filter(([line]) => String(line).startsWith('[iterate]'))).toEqual([]);
    } finally {
      said.mockRestore();
    }
  }, 60_000);

  it('are not the worker\'s to commit, whatever the project forgot to ignore, and change nothing of the commit', async () => {
    const { r } = npm({ 'settings.txt': 'theirs\n' }, ' && mkdir -p ".venv/x y" "odd [name]" && touch ".venv/x y/z" "odd [name]/a" && echo mine >> settings.txt');
    const job = await r.job(1, { 'src/b.ts': 'x\n' });
    expect(git(r.c.dir('work'), 'show', '--name-only', '--format=', job.commit!)).toBe('src/b.ts');
    expect((await r.c.work(job)).dirty).toEqual([]);
    const checks = ['grep -qx theirs settings.txt && test -e ".venv/x y/z" && test -e "odd [name]/a"'];
    expect(await r.merge(job, { checks, lands: () => false })).toEqual({ kind: 'ready' });
  });

  it('are a copy of the project\'s own as they are now, never a link to them', async () => {
    const r = rig();
    fs.writeFileSync(path.join(r.dir, '.gitignore'), 'node_modules\n');
    commit(r.dir, { 'package-lock.json': '1' }, 'lock');
    const real = path.join(r.root, 'shared');
    fs.mkdirSync(path.join(real, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(real, 'lib', 'x.js'), 'x');
    fs.symlinkSync(real, path.join(r.dir, 'node_modules'));
    await r.job(1, { 'src/b.ts': 'two\n' });
    const own = path.join(r.c.dir('work'), 'node_modules');
    expect(fs.lstatSync(own).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(own, 'lib/x.js'), 'utf8')).toBe('x');
    fs.writeFileSync(path.join(real, 'lib', 'x.js'), 'y');
    await r.job(2, { 'src/c.ts': 'x' });
    expect(fs.readFileSync(path.join(own, 'lib/x.js'), 'utf8')).toBe('y');
    fs.rmSync(path.join(own, 'lib'), { recursive: true });
    expect(fs.existsSync(path.join(real, 'lib/x.js'))).toBe(true);
  });

  it('come from the setup command when there is one, whose failure is the job\'s only if it worked before it', async () => {
    const r = rig({ setup: 'grep -q good package-lock.json && echo ran >> node_modules.log' });
    fs.writeFileSync(path.join(r.dir, '.gitignore'), 'node_modules.log\n');
    commit(r.dir, { 'package-lock.json': 'good 1' }, 'lock');
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    expect(fs.readFileSync(path.join(r.c.dir('work'), 'node_modules.log'), 'utf8')).toBe('ran\n');
    expect(await r.merge(job, { checks: ['test -f node_modules.log'], lands: () => false })).toEqual({ kind: 'ready' });
    const bad = await r.job(2, { 'package-lock.json': 'bad' });
    expect(await r.merge(bad, { checks: ['true'] })).toMatchObject({ kind: 'broken' });
  });

  it('that cannot be had for a while are not the job\'s fault, though the project was fine a moment ago', async () => {
    const { r } = npm();
    const real = fs.readFileSync(path.join(r.root, 'bin/npm'), 'utf8');
    const lib = path.join(r.root, 'bin/npm');
    const o = { checks: ['test -f node_modules/lib/index'], lands: () => false };
    expect(await r.merge(await r.job(1, { 'src/b.ts': 'x\n' }), o)).toEqual({ kind: 'ready' });
    const job = await r.job(2, { 'package-lock.json': 'two\n' });
    fs.writeFileSync(lib, '#!/bin/sh\nrm -rf node_modules; echo "network is unreachable"; exit 1\n');
    await expect(r.merge(job, o)).rejects.toThrow(/setup command[\s\S]*network is unreachable/);
    // Nor is it checked in a copy without them.
    await expect(r.c.check(job, r.main!, r.setup, never)).rejects.toThrow(/network is unreachable/);
    // Gone for a moment only: what works without the job is tried with it once more.
    for (const down of [1, 2]) {
      fs.writeFileSync(path.join(r.root, 'down'), 'x'.repeat(down));
      fs.writeFileSync(lib, real.replace('#!/bin/sh', `#!/bin/sh\nd='${r.root}/down'; if [ -s "$d" ]; then truncate -s -1 "$d"; rm -rf node_modules; echo unreachable; exit 1; fi`));
      if (down === 1) expect(await r.merge(job, o)).toEqual({ kind: 'ready' });
      else await expect(r.merge(job, o)).rejects.toThrow(/unreachable/);
    }
    fs.writeFileSync(lib, real);
    expect(await r.merge(job, o)).toEqual({ kind: 'ready' });
  }, 60_000);
});

describe('the project\'s commands', () => {
  const secret = 'FLEETHERD_TEST_SECRET';
  beforeEach(() => {
    process.env[secret] = 'hunter2';
    setSecretEnvNames([secret]);
  });
  afterEach(() => {
    delete process.env[secret];
    setSecretEnvNames([]);
  });

  it('are not given the gateway\'s secrets, by a check or by a filter an agent configured (security invariant 5)', async () => {
    const r = rig({ remote: true });
    const job = await r.job(1, { 'src/b.ts': 'two\n', '.gitattributes': '*.txt filter=leak\n', 'x.txt': 'x' });
    const out = path.join(r.root, 'leak');
    const leak = (who: string): string => `sh -c 'printenv ${secret} >> ${out}; echo ${who} >> ${out}; cat'`;
    for (const name of ['work', 'main'] as const) {
      git(r.c.dir(name), 'config', 'filter.leak.smudge', leak('agent'));
      git(r.c.dir(name), 'config', 'filter.leak.clean', 'cat');
    }
    // One the person has for all their repositories, as for large files, is run, and has no more of them either.
    const theirs = path.join(r.root, 'gitconfig');
    fs.writeFileSync(theirs, '');
    git(r.root, 'config', '--file', theirs, 'filter.leak.smudge', leak('person'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', theirs);
    try {
      await r.merge(job, { checks: [`printenv ${secret} >> ${out}; echo ran >> ${out}`] });
    } finally {
      vi.unstubAllEnvs();
    }
    const text = fs.readFileSync(out, 'utf8');
    expect(text).toContain('ran');
    expect(text).toContain('person');
    expect(text).not.toContain('agent');
    expect(text).not.toContain('hunter2');
  });

  it.skipIf(process.platform !== 'linux')('are on record while they run, and only the one on record would be ended', async () => {
    const r = rig();
    const record = path.join(r.home, 'merge.run');
    // The number is another process's by now, which began at another time.
    const other = spawn('sleep', ['300'], { cwd: r.root, stdio: 'ignore', detached: true });
    try {
      const job = await r.job(1, { 'src/b.ts': 'two\n' });
      fs.writeFileSync(record, `${other.pid} 1@${beganAt(other.pid!)!.split('@')[1]}`);
      const seen = path.join(r.root, 'seen');
      expect(await r.merge(job, { checks: [`echo $$ > ${seen}; cat ${record} >> ${seen}`] })).toMatchObject({ kind: 'landed' });
      const [pid, line] = fs.readFileSync(seen, 'utf8').split('\n');
      expect(line).toMatch(new RegExp(`^${pid} \\d+@[0-9a-f-]{36}$`));
      expect(fs.existsSync(record)).toBe(false);
      expect(alive(other.pid!)).toBe(true);
    } finally {
      endNoted([other.pid!]);
    }
  });
});

describe.skipIf(process.platform !== 'linux')('what an agent left running in a copy', () => {
  it('is said once in the log, masked and in a line somebody can read, and goes on running, even when it is all deleted', async () => {
    const r = rig();
    await r.job(1, { 'src/b.ts': 'two\n' });
    const work = r.c.dir('work');
    const file = path.join(r.root, 'server');
    const words = ['https://me:hunter2@example.com/', '--token', 'hunter3', `--password=${'hunter4'.repeat(30)}`, 'x'.repeat(300)];
    execFileSync('sh', ['-c', `sh -c 'sleep 300; :' ${words.join(' ')} >/dev/null 2>&1 & echo $! > ${file}`], { cwd: work, env: { ...process.env, ...agentMark(work) } });
    const pid = Number(fs.readFileSync(file, 'utf8'));
    const said = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await r.job(2, { 'src/c.ts': 'three\n' });
      await r.c.tellStrays('work');
      expect(await r.c.remove()).toBeUndefined();
      const told = said.mock.calls.flat().map(String).filter((l) => l.includes('left running'));
      expect(told).toEqual([expect.stringContaining(`sh (${pid}) was left running in ${work}: sh -c sleep 300; : https://***@example.com/ --token *** --password=***`)]);
      expect(told[0]).not.toContain('hunter');
      expect(told[0]!.length).toBeLessThan(work.length + 200);
      expect(alive(pid)).toBe(true);
    } finally {
      said.mockRestore();
      // Its child is the only one it has.
      const child = Number(fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8'));
      endNoted([pid, child]);
    }
  });

  it('costs one warning when it cannot be looked for, and no step waits for it', async () => {
    const none = { code: null, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false, spawnError: 'spawn sh EAGAIN' };
    const r = rig({ ws: (ws) => ({ ...ws, run: async (argv, o) => (argv.some((a) => a.includes('/proc/')) ? none : ws.run(argv, o)) }) });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const job = await r.job(1, { 'src/b.ts': 'two\n' });
      expect(await r.merge(job)).toMatchObject({ kind: 'landed' });
      expect(await r.c.remove()).toBeUndefined();
      const told = warned.mock.calls.flat().map(String);
      expect(told.filter((l) => /left running in \S+\/work could not be looked for: spawn sh EAGAIN$/.test(l))).toHaveLength(2);
    } finally {
      warned.mockRestore();
    }
  });
});

describe('auto-merge hold reasons on real git merges', () => {
  const iter = (settings: Record<string, unknown> = {}) => {
    const base = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'd' }, 1_000);
    return { ...base, settings: { ...base.settings, ...settings } };
  };
  const baseItem = (n: number, title: string, files?: string[]): IterateItem => ({
    n,
    title,
    checks: 0,
    sentBack: 0,
    conflicts: 0,
    rechecks: 0,
    ...(files ? { files } : {}),
  });
  const landsFor = (settings: Record<string, unknown> = {}) => {
    const it = iter(settings);
    return (files: string[], merged: Merged) => landHold(it, baseItem(1, 't', files), merged) ?? true;
  };

  it('auto-merges allowed source and test files when checks pass', async () => {
    const r = rig();
    const job = await r.job(1, { 'src/b.ts': 'export const b = 2;\n', 'src/b.test.ts': 'export {};\n' });
    const out = await r.merge(job, { checks: ['true'], lands: landsFor({ merge: 'paths', paths: ['src'] }) });
    expect(out).toMatchObject({ kind: 'landed' });
  });

  it('holds out-of-bounds renames on both ends with paths reason', async () => {
    const r = rig();
    commit(r.dir, { 'lib/ext.ts': 'ext\n' }, 'add lib');
    const item: IterateItem = baseItem(1, 'rename');
    await r.prepare(item);
    const work = r.c.dir('work');
    git(work, 'mv', 'src/a.ts', 'lib/a-moved.ts');
    git(work, 'commit', '-q', '-m', 'move out');
    item.commit = git(work, 'rev-parse', 'HEAD');
    const out1 = await r.merge(item, { lands: landsFor({ merge: 'paths', paths: ['src'] }) });
    expect(out1).toMatchObject({ kind: 'ready', hold: { why: 'paths', files: ['lib/a-moved.ts'] } });

    const item2: IterateItem = baseItem(2, 'rename in');
    await r.prepare(item2);
    git(work, 'mv', 'lib/ext.ts', 'src/ext.ts');
    git(work, 'commit', '-q', '-m', 'move in');
    item2.commit = git(work, 'rev-parse', 'HEAD');
    const out2 = await r.merge(item2, { lands: landsFor({ merge: 'paths', paths: ['src'] }) });
    expect(out2).toMatchObject({ kind: 'ready', hold: { why: 'paths', files: ['lib/ext.ts'] } });
  });

  it('holds hidden files and instruction files with protected reason', async () => {
    const r = rig();
    const hidden = await r.job(1, { 'src/.env': 'SECRET=1\n' });
    expect(await r.merge(hidden, { lands: landsFor({ merge: 'paths', paths: ['src'] }) })).toMatchObject({
      kind: 'ready',
      hold: { why: 'protected', files: ['src/.env'] },
    });

    const agents = await r.job(2, { 'AGENTS.md': 'updated rules\n' });
    expect(await r.merge(agents, { lands: landsFor({ merge: 'paths', paths: ['AGENTS.md', 'src'] }) })).toMatchObject({
      kind: 'ready',
      hold: { why: 'protected', files: ['AGENTS.md'] },
    });
  });

  it('holds pre-existing baseline failing checks with checks reason, while newly introduced failures stay broken', async () => {
    const r = rig();
    const okJob = await r.job(1, { 'src/b.ts': 'two\n' });
    const held = await r.merge(okJob, { checks: ['false'], lands: landsFor({ merge: 'paths', paths: ['src'] }) });
    expect(held).toMatchObject({ kind: 'ready', old: ['false'], hold: { why: 'checks', checks: ['false'] } });

    const badJob = await r.job(2, { 'src/fail.flag': 'boom\n' });
    const broken = await r.merge(badJob, { checks: ['test ! -f src/fail.flag'], lands: landsFor({ merge: 'paths', paths: ['src'] }) });
    expect(broken).toMatchObject({ kind: 'broken', output: expect.stringContaining('test ! -f src/fail.flag') });
  });
});
