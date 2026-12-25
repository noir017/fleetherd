import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { IterateItem } from '../core/iterate.js';
import type { MergeResult } from '../core/iterate-reduce.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { commandRunner, IterateCopies, type CopyName, type MergeOptions } from './iterate-git.js';
import { localWorkspace, type Workspace } from './workspace.js';

/** A project, somebody else who pushes to it, and an iteration's copies of it, all of it real, for the tests of those. */

let makeDir: () => string;

/** In each file that has a `rig`, outside its tests. */
export function useRigs(prefix: string): () => string {
  return (makeDir = useTempDirs(prefix));
}

const WHO = ['-c', 'user.name=Me', '-c', 'user.email=me@example.com', '-c', 'commit.gpgsign=false'];
export function git(dir: string, ...args: string[]): string {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
  return execFileSync('git', ['-C', dir, ...WHO, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

export function commit(dir: string, files: Record<string, string>, message: string): string {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** For a shell in a copy: `$G`, what git keeps of that one, and `$C`, what it keeps of all of them. Read, not asked of git, which may be wrecked. */
export const GIT_DIRS = 'G=$(sed "s/^gitdir: //" .git); C=$G/../..; ';

/** Everything of the person's that must not change by itself: branches, tags, remote refs, HEAD, the index and the files. */
export function snapshot(dir: string): string {
  return [
    git(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags', 'refs/remotes', 'refs/stash'),
    git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'),
    git(dir, 'status', '--porcelain', '-uall'),
    git(dir, 'diff'),
    git(dir, 'diff', '--cached'),
    fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8'),
    fs.existsSync(path.join(dir, '.git', 'FETCH_HEAD')),
  ].join('\n---\n');
}

export interface Rig {
  root: string;
  dir: string;
  home: string;
  bare: string;
  c: IterateCopies;
  setup?: string;
  /** Where the project was last seen, as the service keeps it. */
  main?: string;
  /** The jobs that are on the list, each that came to its check with the commit that did, and each under check with which one that is. */
  jobs: Array<{ n: number; commit?: string; check?: number }>;
  /** Some agent of the iteration has a turn under way. */
  atWork?: boolean;
  /** Whose agent sits in a directory that is gone. */
  replaced: CopyName[];
  /** The next gateway process's: nothing of this one's is known to it. */
  another(ws?: Workspace): IterateCopies;
  sync(program?: string[]): Promise<string[]>;
  prepare(item: IterateItem): Promise<void>;
  /** The worker commits `files`, and it is checked and ready to merge. */
  job(n: number, files: Record<string, string>, message?: string): Promise<IterateItem>;
  /** `cut`: the gateway goes away before it has written down what came of it. */
  merge(item: IterateItem, o?: Partial<MergeOptions> & { cut?: true }): Promise<MergeResult>;
}

export const never = new AbortController().signal;

export function rig(o: { remote?: boolean; setup?: string; ws?: (ws: Workspace) => Workspace } = {}): Rig {
  const root = makeDir();
  const dir = path.join(root, 'app');
  const bare = path.join(root, 'remote.git');
  const home = path.join(root, '.fleetherd', 'iterate', 'abc123');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, { 'README.md': 'app\n', 'src/a.ts': 'one\n', 'AGENTS.md': 'rules\n' }, 'first');
  if (o.remote) {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    git(dir, 'remote', 'add', 'origin', bare);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
  }
  const setup = o.setup?.replace('ROOT', root);
  const ws = o.ws ? o.ws(localWorkspace(dir)) : localWorkspace(dir);
  const made = (its = ws): IterateCopies => new IterateCopies({
    id: 'abc123',
    ws: its,
    project: { host: 'local', dir, branch: 'main', ...(o.remote ? { remote: 'origin' } : {}) },
    home,
    run: commandRunner(undefined, path.join(root, 'logs')),
    locale: () => 'en',
    jobs: () => r.jobs,
    atWork: () => r.atWork === true,
    replaced: (name) => void r.replaced.push(name),
  });
  const c = made();
  const r: Rig = {
    jobs: [],
    replaced: [],
    another: made,
    root,
    dir,
    home,
    bare,
    c,
    setup,
    sync: async (program = []) => {
      const s = await c.sync(r.main, program);
      r.main = s.sha;
      return s.foreign;
    },
    prepare: async (item) => {
      const first = r.main === undefined;
      await r.sync();
      // Jobs are picked in it before the first is done.
      if (first) await c.showMain(r.main!, undefined, never);
      await c.prepare(item, r.main!, setup, never);
      item.base = r.main;
    },
    job: async (n, files, message = `job ${n}`) => {
      const item: IterateItem = { n, title: message, what: '', evidence: '', done: '', verify: '', startedAt: 0, checks: 1, sentBack: 0, conflicts: 0, rechecks: 0 };
      await r.prepare(item);
      item.commit = commit(c.dir('work'), files, message);
      item.files = (await c.work(item)).files;
      r.jobs = [...r.jobs.filter((j) => j.n !== n), { n, commit: item.commit }];
      await c.check(item, r.main!, setup, never);
      return item;
    },
    merge: async (item, { cut, ...over } = {}) => {
      r.jobs = [...r.jobs.filter((j) => j.n !== item.n), { n: item.n, commit: item.commit }];
      const out = await c.merge(item, {
        lands: () => true,
        checks: [],
        onHand: true,
        wanted: () => true,
        sync: async () => {
          await r.sync(item.commit ? [item.commit] : []);
          return r.main!;
        },
        signal: never,
        ...(setup ? { setup } : {}),
        ...over,
      });
      if (out.kind !== 'landed' || cut) return out;
      // As the service does it: off the list, and shown to the main agent.
      r.jobs = r.jobs.filter((j) => j.n !== item.n);
      await c.keepResults();
      await c.showMain(out.sha, setup, never);
      return out;
    },
  };
  return r;
}

/** Somebody else pushes to the remote. */
export function pushFrom(r: Rig, files: Record<string, string>, message: string): string {
  const other = path.join(r.root, 'other');
  if (!fs.existsSync(other)) execFileSync('git', ['clone', '-q', r.bare, other], { stdio: 'ignore' });
  git(other, 'pull', '-q', '--ff-only');
  const sha = commit(other, files, message);
  git(other, 'push', '-q', 'origin', 'main');
  return sha;
}

/** Every file of the person's repository, byte for byte, but its objects and the refs that are ours. */
export function repository(dir: string): Record<string, string> {
  const at = path.join(dir, '.git');
  const files = fs.readdirSync(at, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory());
  const names = files.map((e) => path.relative(at, path.join(e.parentPath, e.name))).filter((f) => !/^objects\/|^(?:logs\/)?refs\/iterate\/abc123\//.test(f));
  return Object.fromEntries(names.sort().map((f) => [f, fs.readFileSync(path.join(at, f), path.basename(f) === 'index' ? 'hex' : 'utf8')]));
}

/** The three clones 3.117.0 and before worked in, as those made them. */
export function clonesOfBefore(r: Rig): Record<'main' | 'work' | 'check', string> {
  const sha = git(r.dir, 'rev-parse', r.main ?? 'main');
  fs.mkdirSync(r.home, { recursive: true, mode: 0o700 });
  const made = (name: string): string => {
    const at = path.join(r.home, name);
    git(r.root, 'clone', '-q', '-o', 'origin', '--no-tags', '--single-branch', '--no-checkout', r.dir, at);
    git(at, 'remote', 'remove', 'origin');
    git(at, 'fetch', '-q', '--no-write-fetch-head', r.dir, `+${sha}:refs/iterate/main`);
    git(at, 'config', 'user.name', 'Me');
    git(at, 'config', 'user.email', 'me@example.com');
    git(at, 'checkout', '-q', '-f', '-B', 'main', 'refs/iterate/main');
    git(at, 'reflog', 'expire', '--expire=now', '--all');
    fs.appendFileSync(path.join(at, '.git', 'info', 'exclude'), '\n/node_modules\n');
    fs.writeFileSync(path.join(at, '.git', 'fleetherd-copy'), '');
    return at;
  };
  return { main: made('main'), work: made('work'), check: made('check') };
}

/** A job as 3.117.0 left it on the shelf: committed in `work`, kept in `main`. */
export function shelvedBefore(r: Rig, n: number, files: Record<string, string>): IterateItem {
  const [main, work] = [path.join(r.home, 'main'), path.join(r.home, 'work')];
  git(work, 'checkout', '-q', '-f', '-B', `iterate-${n}`, 'refs/iterate/main');
  const sha = commit(work, files, `job ${n}`);
  git(main, 'fetch', '-q', '--no-write-fetch-head', work, `+${sha}:refs/iterate/brought`);
  git(main, 'update-ref', `refs/iterate/item/${n}`, sha);
  const item: IterateItem = { n, title: `job ${n}`, what: '', evidence: '', done: '', verify: '', startedAt: 0, checks: 1, sentBack: 0, conflicts: 0, rechecks: 0, base: git(work, 'rev-parse', 'refs/iterate/main'), commit: sha, files: Object.keys(files) };
  r.jobs.push({ n, commit: sha });
  return item;
}
