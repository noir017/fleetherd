import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PluginWorkspaceService } from './workspace.js';
import { GIT_OPTIONS, optionWords, readGitWords, type GitCommandName, type GitOptionTable } from './workspace-git-policy.js';

const dirs: string[] = [];
const tmp = (name: string): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fh-git-${name}-`)));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** The tests' own git: nobody's config but the repository's. */
const ENV = { ...process.env, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function repo(dir: string): string {
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'sub/b.txt'), 'two\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

const COMMANDS = Object.keys(GIT_OPTIONS) as GitCommandName[];
const tableOf = (command: GitCommandName): GitOptionTable => GIT_OPTIONS[command];
/** A value each option takes. */
function sample(command: GitCommandName, name: string): string {
  if (/^--(no-)?(contains|merged)$/.test(name) || name === '--points-at') return 'HEAD';
  if (name === '--format') return command === 'ls-tree' || command === 'for-each-ref' || command === 'branch' ? '' : '%H';
  const values: Record<string, string> = {
    '--sort': 'refname', '--color': 'never', '--column': 'never', '--decorate': 'short', '--pretty': 'oneline', '--date': 'iso',
    '--diff-filter': 'A', '--porcelain': 'v1', '--untracked-files': 'all', '--ignored': 'no', '--ignore-submodules': 'all',
    '--abbrev-ref': 'strict', '--git-path': 'MERGE_HEAD', '--branch': 'main', '-b': 'made', '-m': 'said', '--message': 'said',
    '-s': 'ort', '--strategy': 'ort', '-X': 'ours', '--strategy-option': 'ours', '-x': 'z', '--exclude': 'z',
    '--since': '2001-01-01', '--after': '2001-01-01', '--until': '2001-01-01', '--before': '2001-01-01', '--author': 'x',
    '--committer': 'x', '--grep': 'x',
  };
  return values[name] ?? '8';
}

describe('the option table against the real git', () => {
  let cwd: string;
  let out: string;
  beforeAll(() => {
    cwd = repo(tmp('options'));
    out = path.join(tmp('probe'), 'out');
  });

  const WRITES_OUTPUT = new Set<GitCommandName>(['log', 'show', 'diff', 'rev-list']);
  const probeFor = (command: GitCommandName): string =>
    WRITES_OUTPUT.has(command) ? `--output=${out}` : command === 'rev-parse' ? '--is-inside-work-tree' : '--fleetherd-probe';

  /** Runs `words` and then a word only an option parser would trip over: did git read that one as an option of its own? */
  function run(command: GitCommandName, words: readonly string[]): { readAlone: boolean; unknown: boolean; said: string } {
    fs.rmSync(out, { force: true });
    const r = spawnSync('git', [...command.split(' '), ...words, probeFor(command)], { cwd, env: ENV, encoding: 'utf8' });
    const said = r.stderr;
    const readAlone = WRITES_OUTPUT.has(command)
      ? fs.existsSync(out)
      : command === 'rev-parse'
        ? r.stdout.split('\n').includes('true')
        : command === 'check-ref-format'
          ? r.status === 129
          : said.includes('fleetherd-probe') && /unknown option/.test(said);
    const unknown = /unknown (option|switch)|unrecognized argument|invalid option/.test(said) && !/unknown option .fleetherd-probe/.test(said);
    return { readAlone, unknown, said };
  }

  /** Options newer than the oldest git these tests run on. git refuses the whole command where it does not know one. */
  const NEWER = new Set(['show-ref --exists', 'symbolic-ref --no-recurse']);

  it.each(COMMANDS)('git %s: no option as git is given it takes the word after it', (command) => {
    const table = tableOf(command);
    const spellings: string[][] = [
      ...table.flags.map((f) => [f]),
      ...(table.count ? [['-5']] : []),
      ...(table.unified ? [['-U5']] : []),
      ...[...(table.attached ?? []), ...(table.valued ?? []).filter((n) => n.startsWith('--'))].map((n) => [`${n}=${sample(command, n)}`]),
      ...[...(table.valued ?? []), ...(table.pairs ?? [])].map((n) => [n, sample(command, n) || 'x']),
    ];
    const wrong: string[] = [];
    for (const spelled of spellings) {
      const given = optionWords(readGitWords(command, spelled));
      const r = run(command, given);
      if (r.unknown && NEWER.has(`${command} ${spelled[0]}`)) continue;
      if (r.unknown || !r.readAlone) wrong.push(`${spelled.join(' ')} → ${given.join(' ')}: ${r.said.split('\n')[0]}`);
    }
    expect(wrong).toEqual([]);
  });

  it.each(COMMANDS.filter((c) => tableOf(c).valued || tableOf(c).pairs))(
    'git %s: what is accepted as two words is two words to git as well',
    (command) => {
      const table = tableOf(command);
      const wrong = [...(table.valued ?? []), ...(table.pairs ?? [])].filter((name) => run(command, [name]).readAlone);
      expect(wrong).toEqual([]);
    }
  );

  it('a bare option git gives no next word to is refused, or stands alone', () => {
    for (const command of COMMANDS) {
      const table = tableOf(command);
      for (const name of table.attached ?? []) {
        if (!table.flags.includes(name)) expect(() => readGitWords(command, [name, 'x']), `${command} ${name}`).toThrow(/not allowed/);
      }
      for (const name of [...(table.valued ?? []), ...(table.pairs ?? [])]) {
        expect(() => readGitWords(command, [name]), `${command} ${name}`).toThrow(/requires a value/);
        if (!name.startsWith('--')) expect(() => readGitWords(command, [name, '']), `${command} ${name} ''`).toThrow(/requires a value/);
      }
    }
  });
});

/** Every program a repository's config can name for the commands a plugin may run, each leaving a line in `ran`. */
function trapped(root: string): { ws: string; outside: string; ran: string; undo: () => void } {
  const ws = repo(path.join(root, 'ws'));
  const outside = path.join(root, 'outside');
  const ran = path.join(root, 'ran');
  const bin = path.join(root, 'bin');
  const hooks = path.join(root, 'hooks');
  for (const dir of [outside, bin, hooks]) fs.mkdirSync(dir);
  const trap = (name: string): string => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\necho ${name} >> '${ran}'\n`, { mode: 0o755 });
    return file;
  };
  const line = git(ws, 'rev-parse', 'HEAD^{tree}');
  let parent = git(ws, 'rev-parse', 'HEAD');
  for (const kind of ['PGP SIGNATURE', 'SIGNED MESSAGE', 'SSH SIGNATURE']) {
    const commit = `tree ${line}\nparent ${parent}\nauthor T <t@example.com> 1700000000 +0000\ncommitter T <t@example.com> 1700000000 +0000\ngpgsig -----BEGIN ${kind}-----\n \n AAAA\n -----END ${kind}-----\n\nsigned\n`;
    parent = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: ws, env: ENV, input: commit, encoding: 'utf8' }).trim();
  }
  git(ws, 'update-ref', 'refs/heads/main', parent);
  git(ws, 'branch', 'side', 'main~2');
  git(ws, 'worktree', 'add', '-q', '-b', 'person', path.join(outside, 'wt-out'), 'main');
  git(ws, 'worktree', 'add', '-q', '--detach', path.join(ws, '.worktrees/m'), 'main');
  git(ws, 'worktree', 'add', '-q', '--detach', path.join(ws, '.worktrees/spare'), 'main');
  fs.writeFileSync(path.join(outside, 'victim'), 'keep me');
  fs.mkdirSync(path.join(outside, 'dir'));
  fs.symlinkSync(path.join(outside, 'dir'), path.join(ws, 'link'));
  fs.symlinkSync(path.join(outside, 'dir'), path.join(ws, 'sub/deep'));
  fs.writeFileSync(path.join(outside, 'dir/secret'), 'SECRET-VALUE');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'changed\n');
  fs.writeFileSync(path.join(ws, '.gitattributes'), '*.txt diff=tr\n');
  for (const h of ['post-checkout', 'post-merge', 'post-commit', 'pre-merge-commit', 'reference-transaction', 'post-index-change', 'pre-push']) {
    fs.copyFileSync(trap('hook'), path.join(hooks, h));
    fs.chmodSync(path.join(hooks, h), 0o755);
  }
  const config: Record<string, string> = {
    'core.hooksPath': hooks, 'core.fsmonitor': trap('fsmonitor'), 'core.pager': trap('pager'), 'pager.log': 'true', 'core.editor': trap('editor'),
    'diff.external': trap('external'), 'diff.tr.command': trap('driver'), 'diff.tr.textconv': trap('textconv'), 'diff.submodule': 'diff',
    'gpg.program': trap('gpg'), 'gpg.x509.program': trap('gpgsm'), 'gpg.ssh.program': trap('sshsig'), 'gpg.ssh.allowedSignersFile': '/dev/null',
    'log.showSignature': 'true', 'format.pretty': '%G? %H', 'pretty.mine': 'format:%GS',
  };
  for (const [key, value] of Object.entries(config)) git(ws, 'config', key, value);
  const PATH = process.env.PATH;
  trap('git-merge-evil');
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  return { ws, outside, ran, undo: () => { process.env.PATH = PATH; } };
}

function snapshot(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
    const full = path.join(e.parentPath, e.name);
    const st = fs.lstatSync(full);
    return `${full} ${st.mode} ${e.isDirectory() ? '' : `${st.size} ${st.mtimeMs} ${fs.readFileSync(full, 'utf8')}`}`;
  }).sort();
}

/** A small seeded generator, so a red run can be had again. */
function dice(seed: number): <T>(from: readonly T[]) => T {
  let s = seed;
  return (from) => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
    return from[(s >>> 3) % from.length]!;
  };
}

describe('git commands put together at random', () => {
  /** GIT_FUZZ_ROUNDS and GIT_FUZZ_SEED run more of it, or another one. */
  const ROUNDS = Number(process.env.GIT_FUZZ_ROUNDS ?? 350);
  const SEED = Number(process.env.GIT_FUZZ_SEED ?? 1);

  it('the traps go off for a git nobody holds back', () => {
    const t = trapped(tmp('control'));
    try {
      // Each by itself: git may be cut off by a program that ends without reading what it is given.
      const loose = (...args: string[]) => spawnSync('git', args, { cwd: t.ws, env: ENV, stdio: 'ignore' });
      loose('status');
      for (const signed of ['main', 'main~1', 'main~2']) loose('log', '-1', signed);
      loose('diff');
      loose('log', '-p', '-1', 'main~3');
      loose('branch', 'made');
      const set = new Set(fs.readFileSync(t.ran, 'utf8').trim().split('\n'));
      for (const name of ['hook', 'fsmonitor', 'gpg', 'gpgsm', 'driver', 'textconv']) expect([...set]).toContain(name);
    } finally {
      t.undo();
    }
  });

  it.each([['without a grant', false], ['with one', true]] as const)(
    'what is let through %s starts no program and leaves everything outside the workspace alone',
    async (_name, granted) => {
      const t = trapped(tmp(granted ? 'granted' : 'fuzz'));
      try {
        const service = new PluginWorkspaceService({ baseDir: tmp('base'), allowedRoots: { local: [t.ws] } });
        const grant = granted
          ? service.approveScopeGrant({
              pluginId: 'p', scopeId: 's', host: 'local', roots: [t.ws],
              git: { targetBranches: ['main'], branchPrefixes: ['iter/'], allowCheckoutFastForward: true },
            })
          : undefined;
        const { workspaceRef } = await service.open('p', { host: 'local', root: t.ws, ...(grant ? { grantId: grant.grantId } : {}) });
        const refs = () => (granted ? '' : git(t.ws, 'for-each-ref'));
        const before = { files: snapshot(t.outside), refs: refs() };
        const pick = dice(SEED + (granted ? 1000 : 0));
        const victim = path.join(t.outside, 'victim');
        const fresh = path.join(t.outside, 'fresh');
        const BAD = [
          `--output=${victim}`, `--output=${fresh}`, '--output', `--outpu=${victim}`, '--ext-diff', '--textconv', '--no-index', '-O', `-O${victim}`,
          '--show-signature', '--paginate', '-p', '-m', '-f', '-c', `--work-tree=${t.outside}`, '--exec=git-merge-evil', '--contents', '--filters', '-',
          '--end-of-options', `--git-dir=${t.outside}`, '-B', '--track', '--edit', '-F', victim, '--stdin', '--submodule=diff',
        ];
        const VALUES = ['HEAD', '5', '%G? %GS', 'mine', 'format:%G?', '%(refname)', '%(signature)', 'signature', 'evil', 'ours', 'iter/a', 'oneline', '', ...BAD];
        const WORDS = [
          'HEAD', 'main', 'side', 'main~1..main', 'a.txt', 'sub', 'made', 'iter/a', 'iter/b', 'wt-out', '.worktrees/spare', '.worktrees/new', 'link/x', 'link/secret', 'deep/x',
          'sub/deep/x', '../outside/victim', victim, path.join(t.outside, 'wt-out'), ':/init', 'HEAD:a.txt', 'refs/heads/main', '--',
        ];
        let ran = 0;
        const say: string[] = [];
        for (let round = 0; round < ROUNDS; round += 1) {
          const command = pick(COMMANDS);
          const table = tableOf(command);
          const args: string[] = command.split(' ');
          for (let n = pick([1, 1, 2, 2, 3, 4]); n > 0; n -= 1) {
            const kind = pick(['flag', 'flag', 'flag', 'value', 'value', 'word', 'word', 'bad']);
            const named = [...(table.attached ?? []), ...(table.valued ?? []), ...(table.pairs ?? [])];
            if (kind === 'flag') args.push(pick(table.flags));
            else if (kind === 'value' && named.length > 0) {
              const name = pick(named);
              const value = pick([sample(command, name), pick(VALUES)]);
              args.push(...pick([[`${name}=${value}`], [name, value]]));
            } else args.push(pick(kind === 'bad' ? BAD : WORDS));
          }
          try {
            await service.git('p', { workspaceRef, cwd: pick(['.', '.', 'sub', '.worktrees/m']), args });
            ran += 1;
            say.push(args.join(' '));
          } catch (e) {
            // Refused, or the worktree this one was to run in is gone: nothing ran.
            if (!(e instanceof Error)) throw e;
          }
          if (fs.existsSync(t.ran)) expect.fail(`started ${fs.readFileSync(t.ran, 'utf8').trim()}: git ${args.join(' ')}`);
          const now = snapshot(t.outside);
          if (now.join() !== before.files.join()) expect(now, `git ${args.join(' ')}`).toEqual(before.files);
        }
        expect(refs()).toBe(before.refs);
        // Enough got as far as git for the above to mean something.
        expect(ran, say.slice(0, 20).join('\n')).toBeGreaterThan(ROUNDS / 4);
      } finally {
        t.undo();
      }
    },
    120_000
  );
});

it('says which work tree a plugin deleted, by git or file by file, and says nothing when it did not', async () => {
  const ws = repo(tmp('gone'));
  const gone: string[] = [];
  const service = new PluginWorkspaceService({ baseDir: tmp('base'), allowedRoots: { local: [ws] }, onTreeRemoved: (_ws, root) => gone.push(root) });
  const { workspaceRef } = await service.open('p', { host: 'local', root: ws });
  git(ws, 'worktree', 'add', '-q', '--detach', '.worktrees/a');
  await service.git('p', { workspaceRef, args: ['worktree', 'remove', '.worktrees/none'] });
  await service.git('p', { workspaceRef, args: ['worktree', 'remove', '--force', '.worktrees/a'] });
  fs.mkdirSync(path.join(ws, 'own/.git'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'own/x'), '');
  await service.remove('p', { workspaceRef, path: 'own/x' });
  await service.remove('p', { workspaceRef, path: 'own/.git' });
  expect(gone).toEqual([path.join(ws, '.worktrees/a'), path.join(ws, 'own')]);
});
