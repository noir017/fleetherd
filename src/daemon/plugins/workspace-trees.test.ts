import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { removeTree } from '../remove-tree.js';
import { localWorkspace, type Workspace } from '../workspace.js';
import type { PluginRpcError } from './rpc.js';
import { PluginWorkspaceService } from './workspace.js';

const dirs: string[] = [];
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fh-tree-')));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) {
    execFileSync('chmod', ['-R', 'u+rwx', dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const put = (file: string, body: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};
/** Everything in a directory, byte for byte, with its mode, and links as the links they are. */
const bytes = (dir: string): string[] =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
    const p = path.join(e.parentPath, e.name);
    return `${p} ${fs.lstatSync(p).mode} ${e.isFile() ? fs.readFileSync(p, 'base64') : e.isSymbolicLink() ? fs.readlinkSync(p) : ''}`;
  }).sort();
const reasonOf = async (work: Promise<unknown>): Promise<string> =>
  work.then(() => 'done', (e) => ((e as PluginRpcError).data as { reason?: string } | undefined)?.reason ?? String(e));

describe.each([['here', 'local'], ['on a host', 'h1']])('a tree a plugin deletes %s', (_where, host) => {
  function rig() {
    const base = tmp();
    const ws = path.join(base, 'ws');
    const inside = path.join(ws, 'data');
    const outside = path.join(base, 'outside');
    for (const theirs of [inside, outside]) {
      put(path.join(theirs, 'a.txt'), 'the person\'s');
      put(path.join(theirs, 'deep/b.txt'), 'the person\'s too');
    }
    git(ws, 'init', '-q', '-b', 'main');
    git(ws, 'add', '-A');
    git(ws, 'commit', '-qm', 'init');
    const at = (root: string): Workspace => ({ ...localWorkspace(root), host });
    const make = () => new PluginWorkspaceService({ baseDir: base, allowedRoots: { [host]: [ws] }, getHosts: () => [host], workspaceFor: (h, root) => (h === host ? at(root) : undefined) });
    const service = make();
    const open = async (s = service, plugin = 'p') => (await s.open(plugin, { host, root: ws })).workspaceRef;
    const theirs = () => [...bytes(inside), ...bytes(outside)];
    return { base, ws, inside, outside, service, make, open, theirs };
  }

  it('follows no link in it, nor one in its place, nor one on the way there', async () => {
    const { ws, inside, outside, service, open, theirs } = rig();
    const ref = await open();
    const before = theirs();
    put(path.join(ws, 'job/sub/x'), 'x');
    put(path.join(ws, 'job/-rf'), 'x');
    [['in', inside], ['out', outside], ['file', path.join(inside, 'a.txt')], ['none', '/nowhere'], ['loop', '.'], ['sub/up', '../..']].forEach(([name, to]) => fs.symlinkSync(to!, path.join(ws, 'job', name!)));
    expect(await service.removeTree('p', { workspaceRef: ref, path: 'job' })).toMatchObject({ removed: true, files: 8, dirs: 2 });
    expect(fs.existsSync(path.join(ws, 'job'))).toBe(false);
    for (const to of [inside, outside, '/nowhere']) {
      fs.symlinkSync(to, path.join(ws, 'job'));
      expect(await service.removeTree('p', { workspaceRef: ref, path: 'job' })).toMatchObject({ removed: true, files: 1, dirs: 0 });
      expect(fs.lstatSync(path.join(ws, 'job'), { throwIfNoEntry: false })).toBeUndefined();
    }
    fs.symlinkSync('data', path.join(ws, 'way'));
    expect(await reasonOf(service.removeTree('p', { workspaceRef: ref, path: 'way/deep' }))).toBe('link_forbidden');
    fs.rmSync(path.join(ws, 'way'));
    fs.symlinkSync(outside, path.join(ws, 'way'));
    expect(await reasonOf(service.removeTree('p', { workspaceRef: ref, path: 'way/deep' }))).toBe('path_outside_workspace');
    expect(await reasonOf(service.removeTree('p', { workspaceRef: ref, path: '.' }))).toBe('root_target_forbidden');
    expect(await service.removeTree('p', { workspaceRef: ref, path: 'not/there' })).toEqual({ removed: false, files: 0, dirs: 0 });
    // What a run that was cut off had left of it, under the name it deletes it by.
    put(path.join(ws, '.fleetherd-gone-job/sub/x'), 'x');
    fs.symlinkSync(inside, path.join(ws, '.fleetherd-gone-job/in'));
    await service.removeTree('p', { workspaceRef: ref, path: 'job' });
    expect(fs.readdirSync(ws).filter((name) => /job/.test(name))).toEqual([]);
    expect(theirs()).toEqual(before);
  });

  it('goes with the git repositories in it when the plugin had it made, and in no other case', async () => {
    const { ws, service, make, open } = rig();
    const ref = await open();
    const rm = (p: string, s = service, r = ref, plugin = 'p') => reasonOf(s.removeTree(plugin, { workspaceRef: r, path: p }));
    const repoIn = (p: string): void => {
      put(path.join(ws, p, 'own/f'), 'x');
      git(path.join(ws, p, 'own'), 'init', '-q');
      git(ws, 'init', '-q', '--bare', path.join(p, 'plain'));
    };
    await service.mkdirp('p', { workspaceRef: ref, path: 'jobs/1', own: true });
    await service.mkdirp('p', { workspaceRef: ref, path: 'jobs/2' });
    fs.mkdirSync(path.join(ws, 'jobs/3'));
    await service.mkdirp('p', { workspaceRef: ref, path: 'jobs/3', own: true }); // It was there: it is not the plugin's.
    for (const p of ['jobs/1', 'jobs/2', 'jobs/3', 'theirs']) repoIn(p);
    for (const p of ['jobs/2', 'jobs/3', 'theirs', 'jobs', '.git', 'theirs/own/.git', 'theirs/plain']) expect(await rm(p), p).toBe('git_dir_forbidden');
    fs.rmSync(path.join(ws, 'theirs/own/.git'), { recursive: true });
    expect(await rm('theirs'), 'a bare one').toBe('git_dir_forbidden');
    // Another plugin's word is not this one's; and it is remembered over a restart.
    const later = make();
    expect(await rm('jobs/1', later, await open(later, 'q'), 'q')).toBe('git_dir_forbidden');
    expect(fs.existsSync(path.join(ws, 'jobs/1/own/.git'))).toBe(true);
    expect(await rm('jobs/1', later, await open(later))).toBe('done');
    expect(fs.existsSync(path.join(ws, 'jobs/1'))).toBe(false);
    // What is in its place afterwards is somebody else's.
    repoIn('jobs/1');
    expect(await rm('jobs/1', later, await open(later))).toBe('git_dir_forbidden');
  });

  it('is not one the person\'s directory was put into, nor one that was put in its place', async () => {
    const { ws, service, open } = rig();
    const ref = await open();
    await service.mkdirp('p', { workspaceRef: ref, path: 'job', own: true });
    put(path.join(ws, 'theirs/f'), 'x');
    git(path.join(ws, 'theirs'), 'init', '-q');
    expect(await reasonOf(service.rename('p', { workspaceRef: ref, from: 'theirs', to: 'job/theirs' }))).toBe('own_dir_forbidden');
    expect(await reasonOf(service.rename('p', { workspaceRef: ref, from: 'data/a.txt', to: 'job/a.txt' }))).toBe('done');
    expect(await reasonOf(service.rename('p', { workspaceRef: ref, from: 'job', to: 'aside' }))).toBe('done');
    expect(await reasonOf(service.rename('p', { workspaceRef: ref, from: 'theirs', to: 'job' }))).toBe('own_dir_forbidden');
    fs.renameSync(path.join(ws, 'theirs'), path.join(ws, 'job'));
    expect(await reasonOf(service.removeTree('p', { workspaceRef: ref, path: 'job' }))).toBe('git_dir_forbidden');
  });

  it('goes with directories nobody may write in', async () => {
    const { ws, service, open } = rig();
    put(path.join(ws, 'job/mod/x@v1/f'), 'x');
    fs.chmodSync(path.join(ws, 'job/mod/x@v1'), 0o555);
    fs.chmodSync(path.join(ws, 'job/mod'), 0o500);
    expect(await service.removeTree('p', { workspaceRef: await open(), path: 'job' })).toMatchObject({ removed: true });
    expect(fs.existsSync(path.join(ws, 'job'))).toBe(false);
  });

  it('is a worktree only where git has one, and the link in its place, not the other one it leads to', async () => {
    const { ws, inside, outside, service, open, theirs } = rig();
    const ref = await open();
    const before = theirs();
    const run = (...args: string[]) => reasonOf(service.git('p', { workspaceRef: ref, args }).then((r) => r.exitCode === 0 || Promise.reject(new Error(r.stderr))));
    const add = (n: string) => run('worktree', 'add', '--detach', `.worktrees/${n}`);
    const remove = (n: string, ...force: string[]) => run('worktree', 'remove', ...force, `.worktrees/${n}`);
    const trees = (): string => git(ws, 'worktree', 'list');
    for (const n of ['a', 'b', 'c', 'd']) expect(await add(n)).toBe('done');
    put(path.join(ws, '.worktrees/b/work'), 'not committed');
    fs.symlinkSync(inside, path.join(ws, '.worktrees/a/in'));
    fs.symlinkSync(outside, path.join(ws, '.worktrees/a/out'));
    expect(await remove('a')).toMatch(/modified or untracked/); // There is something in it that is not committed.
    expect(await remove('a', '--force')).toBe('done');
    expect(await remove('d')).toBe('done');
    for (const to of [path.join(ws, '.worktrees/b'), inside, outside, ws]) {
      if (!trees().includes('.worktrees/c')) await add('c');
      fs.rmSync(path.join(ws, '.worktrees/c'), { recursive: true });
      fs.symlinkSync(to, path.join(ws, '.worktrees/c'));
      expect(await reasonOf(service.git('p', { workspaceRef: ref, cwd: '.worktrees/c', args: ['merge', '--ff-only', 'main'] })), to).toMatch(/link_forbidden|path_outside_workspace/);
      expect(await remove('c', '--force', '--force'), to).toBe('done');
      expect(fs.lstatSync(path.join(ws, '.worktrees/c'), { throwIfNoEntry: false })).toBeUndefined();
      expect(trees()).not.toContain('.worktrees/c');
    }
    expect(fs.readFileSync(path.join(ws, '.worktrees/b/work'), 'utf8')).toBe('not committed');
    expect(await run('worktree', 'remove', '--force', 'data')).toMatch(/not a working tree/);
    git(ws, 'worktree', 'lock', '.worktrees/b');
    expect(await remove('b', '--force')).toMatch(/is locked/);
    expect(await remove('b', '--force', '--force')).toBe('done');
    expect(theirs()).toEqual(before);
  });

  it('takes nothing of the person\'s with it while a directory in it is swapped for a link to them', async () => {
    const { ws, inside, outside, service, open, theirs } = rig();
    const ref = await open();
    for (let i = 0; i < 40; i += 1) for (const d of [inside, outside]) put(path.join(d, `f${i}`), 'x');
    const before = theirs();
    for (let round = 0; round < 6; round += 1) {
      const wt = round % 2 === 1;
      const job = path.join(ws, wt ? '.worktrees/w' : 'job');
      if (wt) await service.git('p', { workspaceRef: ref, args: ['worktree', 'add', '--detach', '.worktrees/w'] });
      for (let d = 0; d < 40; d += 1) for (let i = 0; i < 4; i += 1) put(path.join(job, `d${d}/f${i}`), 'y');
      // Without a pause, as fast as a shell can: the directory away, a link in its place, and back.
      const flip = spawn('sh', ['-c', 'cd "$1" || exit; while [ -d "$1" ]; do for d in d9 d20 d33; do mv "$d" "$d.x" && ln -s "$2" "$d" && rm "$d" && mv "$d.x" "$d"; done; done', 'sh', job, round % 4 < 2 ? inside : outside], { stdio: 'ignore' });
      await new Promise((r) => setTimeout(r, 5));
      try {
        if (wt) await service.git('p', { workspaceRef: ref, args: ['worktree', 'remove', '--force', '--force', '.worktrees/w'] }).catch(() => {});
        else await service.removeTree('p', { workspaceRef: ref, path: 'job' });
      } finally {
        flip.kill('SIGKILL');
      }
      expect(theirs()).toEqual(before);
      await removeTree(localWorkspace(ws), job, 'any');
      if (wt) git(ws, 'worktree', 'prune');
    }
  }, 60_000);

  it('and what it copies goes through no link either', async () => {
    const { ws, inside, outside, service, open, theirs } = rig();
    const ref = await open();
    put(path.join(ws, 'job/big'), 'B'.repeat(700_000));
    fs.mkdirSync(path.join(ws, 'kept'));
    fs.symlinkSync(inside, path.join(ws, 'kept/in'));
    fs.symlinkSync(outside, path.join(ws, 'kept/out'));
    fs.symlinkSync(path.join(inside, 'a.txt'), path.join(ws, 'kept/a.txt'));
    fs.symlinkSync(inside, path.join(ws, 'job/theirs'));
    fs.symlinkSync(path.join(inside, 'a.txt'), path.join(ws, 'job/a.txt'));
    const before = theirs();
    const refused = /^(link_forbidden|path_outside_workspace|not_a_file)$/;
    const force = { force: true };
    for (const to of ['kept/in/a.txt', 'kept/in/new', 'kept/out/a.txt', 'kept/a.txt']) {
      expect(await reasonOf(service.writeFile('p', { workspaceRef: ref, path: to, content: 'x', expect: force, noLinks: true })), to).toMatch(refused);
      if (to !== 'kept/a.txt') expect(await reasonOf(service.linkFile('p', { workspaceRef: ref, from: 'job/big', to })), to).toMatch(refused);
    }
    for (const p of ['kept/in/new', 'kept/out/new']) {
      expect(await reasonOf(service.mkdirp('p', { workspaceRef: ref, path: p, noLinks: true }))).toMatch(refused);
      expect(await reasonOf(service.mkdirp('p', { workspaceRef: ref, path: p, own: true }))).toMatch(refused);
    }
    for (const from of ['job/theirs/a.txt', 'job/a.txt', 'job']) expect(await reasonOf(service.linkFile('p', { workspaceRef: ref, from, to: 'kept/x' })), from).toMatch(refused);
    for (const to of ['kept/big', 'kept/big', 'kept/a.txt']) expect(await reasonOf(service.linkFile('p', { workspaceRef: ref, from: 'job/big', to })), to).toBe('done');
    await service.removeTree('p', { workspaceRef: ref, path: 'job' });
    for (const f of ['kept/big', 'kept/a.txt']) expect(fs.readFileSync(path.join(ws, f), 'utf8'), f).toHaveLength(700_000);
    expect(fs.readdirSync(path.join(ws, 'kept')).sort()).toEqual(['a.txt', 'big', 'in', 'out']);
    expect(theirs()).toEqual(before);
    // And a plugin is told which are links, and where they lead.
    const { entries } = await service.listDir('p', { workspaceRef: ref, path: 'kept' });
    expect(entries.sort((a, b) => a.name.localeCompare(b.name))).toEqual([{ name: 'a.txt', dir: false }, { name: 'big', dir: false }, { name: 'in', dir: true, link: true }, { name: 'out', dir: true, link: true }]);
    expect(await service.stat('p', { workspaceRef: ref, path: 'kept/in/deep' })).toMatchObject({ dir: true, leadsTo: 'data/deep' });
    expect(await service.stat('p', { workspaceRef: ref, path: 'data/deep' })).not.toHaveProperty('leadsTo');
  });
});
