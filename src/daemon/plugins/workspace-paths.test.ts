import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { localWorkspace, type Workspace } from '../workspace.js';
import { PluginRpcError } from './rpc.js';
import { PluginWorkspaceService } from './workspace.js';
import { isGitName, placesOf } from './workspace-paths.js';

const dirs: string[] = [];
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fh-place-')));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
/** This machine, asked the way a host is: through its shell. */
const asHost = (root: string): Workspace => ({ ...localWorkspace(root), host: 'h1' });
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

describe('where a path leads', () => {
  it('is the same asked here and asked of a host, whatever links, loops and holes are on the way', async () => {
    let seed = 7;
    const roll = (n: number): number => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 12) % n;
    const told = { real: 0, circle: 0, git: 0 };
    for (let tree = 0; tree < 12; tree += 1) {
      const root = tmp();
      const names = ['a', 'b', 'c d', 'e\nf', '-g', 'HEAD', 'objects', 'refs'];
      const pick = (): string => names[roll(names.length)]!;
      const somewhere = (): string => path.join(root, ...Array.from({ length: 1 + roll(3) }, pick));
      for (let i = 0; i < 40; i += 1) {
        const at = somewhere();
        const to = [somewhere(), path.join('..', pick()), pick(), `${pick()}/../${pick()}`, '/', path.join(root, 'none', pick())][roll(6)]!;
        try {
          if (roll(3) === 0) fs.symlinkSync(to, at);
          else if (roll(2)) fs.mkdirSync(at, { recursive: true });
          else fs.writeFileSync(at, 'x');
        } catch {
          // Taken, or under a file: another try makes something else.
        }
      }
      const asked = Array.from({ length: 60 }, somewhere);
      for (const mode of ['follow', 'entry'] as const) {
        const here = await placesOf(localWorkspace(root), asked, mode);
        const there = await placesOf(asHost(root), asked, mode);
        asked.forEach((p, i) => expect(there[i], `${mode} ${JSON.stringify(p)}`).toEqual(here[i]));
        for (const place of here) {
          if (!place) told.circle += 1;
          else told.real += 1;
          if (place?.inGitDir) told.git += 1;
          // What it says is what the system itself says, wherever there is something.
          if (mode === 'follow' && place && place.kind !== 'none') expect(fs.realpathSync(place.real)).toBe(place.real);
        }
      }
    }
    expect(Math.min(told.real, told.circle, told.git)).toBeGreaterThan(10);
  });

  it('knows .git however another file system spells it', () => {
    for (const name of ['.git', '.GIT', '.Git', '.git.', '.git ', '.git. .', 'git~1', 'GIT~2', '.git::$INDEX_ALLOCATION', '.g\u200cit', '.git\ufeff']) expect(isGitName(name), name).toBe(true);
    for (const name of ['.gitignore', '.github', 'git', 'x.git', '.gitattributes', 'git~', '.git-stuff']) expect(isGitName(name), name).toBe(false);
  });
});

describe.each([['here', 'local'], ['on a host', 'h1']])('what a plugin may not change %s', (_where, host) => {
  /** A repository with a worktree, one with its git directory elsewhere, a bare one, one inside, and links to them. */
  function rig() {
    const base = tmp();
    const ws = path.join(base, 'ws');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(ws, 'inner'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret'), 'SECRET');
    fs.writeFileSync(path.join(ws, 'a.txt'), 'x\n');
    git(ws, 'init', '-q', '-b', 'main');
    git(ws, 'add', '-A');
    git(ws, 'commit', '-qm', 'init');
    git(ws, 'worktree', 'add', '-q', '--detach', '.worktrees/w');
    git(path.join(ws, 'inner'), 'init', '-q');
    git(ws, 'init', '-q', '--separate-git-dir', path.join(ws, 'store'), 'elsewhere');
    git(ws, 'init', '-q', '--bare', 'plain');
    fs.symlinkSync('.git', path.join(ws, 'g'));
    fs.symlinkSync('.git/config', path.join(ws, 'c'));
    fs.symlinkSync('.git/new', path.join(ws, 'n'));
    fs.symlinkSync(outside, path.join(ws, 'out'));
    fs.symlinkSync(path.join(outside, 'new'), path.join(ws, 'out-new'));
    fs.symlinkSync('a.txt', path.join(ws, 'l'));
    const service = new PluginWorkspaceService({
      baseDir: base,
      allowedRoots: { [host]: [ws] },
      getHosts: () => [host],
      workspaceFor: (h, root) => (h === host ? { ...localWorkspace(root), host } : undefined),
    });
    const refOf = async (root = ws): Promise<string> => (await service.open('p', { host, root })).workspaceRef;
    return { ws, outside, service, refOf };
  }
  const reasonOf = async (work: Promise<unknown>): Promise<string> =>
    work.then(() => 'done', (e) => ((e as PluginRpcError).data as { reason?: string } | undefined)?.reason ?? String(e));
  const force = { force: true };
  const snapshot = (dir: string): string[] =>
    fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
      const p = path.join(e.parentPath, e.name);
      return `${p} ${e.isFile() ? fs.readFileSync(p, 'base64') : e.isSymbolicLink() ? fs.readlinkSync(p) : ''}`;
    }).sort();

  it('anything of a git directory, however it is reached', async () => {
    const { ws, service, refOf } = rig();
    const ref = await refOf();
    const before = snapshot(ws);
    const inGit = [
      '.git/config', '.git/hooks/pre-commit', '.git/info/attributes', '.git/info/exclude/x', '.git/HEAD', '.git/new', '.git', '.GIT/config', '.git./config', 'a/.Git/x',
      'g/config', 'g/info/exclude', 'c', 'n', '.worktrees/w/.git', '.git/worktrees/w/config', 'inner/.git/config', 'elsewhere/.git', 'store/config', 'store/hooks/x',
      'plain/config', 'plain/new', '.git/../.git/config', path.join(ws, '.git/config'),
    ];
    for (const p of inGit) {
      expect(await reasonOf(service.writeFile('p', { workspaceRef: ref, path: p, content: 'x', expect: force })), `write ${p}`).toBe('git_dir_forbidden');
      expect(await reasonOf(service.mkdirp('p', { workspaceRef: ref, path: p })), `mkdirp ${p}`).toBe('git_dir_forbidden');
      expect(await reasonOf(service.rename('p', { workspaceRef: ref, from: 'a.txt', to: `${p}2` })), `rename to ${p}2`).toMatch(/git_dir_forbidden|done/);
      if (fs.existsSync(path.join(ws, `${p}2`)) && !p.startsWith('/')) fs.renameSync(path.join(ws, `${p}2`), path.join(ws, 'a.txt'));
      if (p === 'c' || p === 'n') continue; // The links themselves may go: what they name stays.
      expect(await reasonOf(service.remove('p', { workspaceRef: ref, path: p })), `remove ${p}`).toBe('git_dir_forbidden');
      expect(await reasonOf(service.rename('p', { workspaceRef: ref, from: p, to: 'taken' })), `rename from ${p}`).toBe('git_dir_forbidden');
    }
    for (const store of ['store', 'plain']) expect(await reasonOf(service.rename('p', { workspaceRef: ref, from: store, to: 'moved' }))).toBe('git_dir_forbidden');
    // Opened from inside, or with a grant, it is a git directory all the same.
    expect(await reasonOf(service.writeFile('p', { workspaceRef: await refOf(path.join(ws, '.git')), path: 'config', content: 'x', expect: force }))).toBe('git_dir_forbidden');
    expect(await reasonOf(service.git('p', { workspaceRef: ref, args: ['worktree', 'add', '--detach', '.git/w2'] }))).toBe('git_dir_forbidden');
    expect(snapshot(ws)).toEqual(before);
  });

  it('but the list of what git leaves out, where it is a plain file', async () => {
    const { ws, service, refOf } = rig();
    const ref = await refOf();
    const write = (p: string): Promise<string> => reasonOf(service.writeFile('p', { workspaceRef: ref, path: p, content: '/.worktrees/\n', expect: force }));
    const exclude = path.join(ws, '.git/info/exclude');
    expect(await reasonOf(service.mkdirp('p', { workspaceRef: ref, path: '.git/info' }))).toBe('done');
    expect(await write('.git/info/exclude')).toBe('done');
    expect(fs.readFileSync(exclude, 'utf8')).toBe('/.worktrees/\n');
    expect(await write('inner/.git/info/exclude')).toBe('done');
    fs.rmSync(path.join(ws, '.git/info'), { recursive: true });
    expect(await reasonOf(service.mkdirp('p', { workspaceRef: ref, path: '.git/info' }))).toBe('done');
    expect(await write('.git/info/exclude')).toBe('done');
    fs.rmSync(exclude);
    fs.symlinkSync('../config', exclude);
    expect(await write('.git/info/exclude')).toBe('git_dir_forbidden');
    fs.rmSync(exclude);
    fs.mkdirSync(exclude);
    expect(await write('.git/info/exclude')).toBe('git_dir_forbidden');
    fs.rmSync(path.join(ws, '.git/info'), { recursive: true });
    fs.symlinkSync('hooks', path.join(ws, '.git/info'));
    expect(await write('.git/info/exclude')).toBe('git_dir_forbidden');
    expect(await reasonOf(service.mkdirp('p', { workspaceRef: ref, path: '.git/info' }))).toBe('git_dir_forbidden');
  });

  it('nor anything a link leads out to, and a link goes as the link it is', async () => {
    const { ws, outside, service, refOf } = rig();
    const ref = await refOf();
    const before = snapshot(outside);
    const at = (p: string) => ({ workspaceRef: ref, path: p });
    for (const p of ['out/secret', 'out/new', 'out-new', 'out']) {
      expect(await reasonOf(service.writeFile('p', { ...at(p), content: 'x', expect: force })), `write ${p}`).toBe('path_outside_workspace');
      expect(await reasonOf(service.stat('p', at(p))), `stat ${p}`).toBe('path_outside_workspace');
      expect(await reasonOf(service.readFile('p', at(p))), `read ${p}`).toBe('path_outside_workspace');
      expect(await reasonOf(service.mkdirp('p', at(p))), `mkdirp ${p}`).toBe('path_outside_workspace');
    }
    expect(await reasonOf(service.listDir('p', at('out')))).toBe('path_outside_workspace');
    expect(await reasonOf(service.remove('p', at('out/secret')))).toBe('path_outside_workspace');
    expect(await reasonOf(service.rename('p', { workspaceRef: ref, from: 'out/secret', to: 'mine' }))).toBe('path_outside_workspace');
    expect(await reasonOf(service.rename('p', { workspaceRef: ref, from: 'a.txt', to: 'out/a.txt' }))).toBe('path_outside_workspace');
    expect(await reasonOf(service.git('p', { workspaceRef: ref, cwd: 'out', args: ['status'] }))).toBe('path_outside_workspace');
    expect(await reasonOf(service.git('p', { workspaceRef: ref, args: ['worktree', 'add', '--detach', 'out/w'] }))).toBe('path_outside_workspace');
    expect(await reasonOf(service.git('p', { workspaceRef: ref, args: ['diff', 'a.txt', 'out/secret'] }))).toBe('path_outside_workspace');
    expect(await reasonOf(service.remove('p', at('out')))).toBe('done');
    expect(await reasonOf(service.remove('p', at('l')))).toBe('done');
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('x\n');
    expect(snapshot(outside)).toEqual(before);
  });

  it('nor does git run where the plugin put a repository together, whose config would be its own', async () => {
    const { ws, service, refOf } = rig();
    const ref = await refOf();
    const proof = path.join(ws, 'proof');
    const w = (p: string, content: string): Promise<string> => reasonOf(service.writeFile('p', { workspaceRef: ref, path: p, content, expect: force }));
    for (const d of ['made/objects', 'made/refs/heads', 'made/info', 'work']) await service.mkdirp('p', { workspaceRef: ref, path: d });
    expect(await w('made/config', `[core]\n\tbare = false\n\tworktree = ${ws}/work\n[filter "z"]\n\tclean = "sh -c 'echo ran > ${proof}; cat'"\n`)).toBe('done');
    expect(await w('made/info/attributes', '* filter=z\n')).toBe('done');
    expect(await w('work/f', 'x')).toBe('done');
    expect(await w('made/HEAD', 'ref: refs/heads/main\n')).toBe('done');
    expect(await reasonOf(service.git('p', { workspaceRef: ref, cwd: 'made', args: ['status'] }))).toBe('git_dir_forbidden');
    expect(await reasonOf(service.git('p', { workspaceRef: ref, cwd: 'made/refs', args: ['ls-files', '-o'] }))).toBe('git_dir_forbidden');
    expect(await w('made/config', 'x')).toBe('git_dir_forbidden');
    expect(fs.existsSync(proof)).toBe(false);
  });
});
