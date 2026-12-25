import path from 'node:path';
import { secretEnvNames } from '../config/env-expand.js';
import type { IterateProject } from '../core/iterate.js';
import type { Locale } from '../core/i18n/index.js';
import { tIterate } from '../core/i18n/iterate.js';
import { CalledOff, unlessCalledOff } from './iterate-gateway.js';
import {
  AROUND, begins, CLEAR, CLONES, COPY_DIRS, FINISH, FIT, FOLLOW, GUARD, HOLD, LEFT_OVER, MADE, MAIN, MOVE, NOTE, NOT_OWN, OLD_ONES, ONE_BY_ONE, SALVAGE, SETTLE, SOUND, SWAP, TAKE,
} from './iterate-tree.js';
import type { Workspace } from './workspace.js';

/**
 * The repository an iteration has for itself, and its working trees (iterate-tree.ts has where all of it is).
 *
 * Whatever reads or writes one goes through `guarded`, which names git's directories in full. Found by the
 * directory it runs in, a copy whose `.git` an agent deleted would resolve to whatever repository its parents
 * are in, and one whose `.git` leads elsewhere to that. The configuration is the gateway's own
 * (`repo.git/fleetherd`): what an agent sets in one copy is set in all of them.
 */

export const GIT_MS = 60_000;
export const NET_MS = 2 * 60_000;
export const COPY_MS = 10 * 60_000;
const MAX_OWN_COMMITS = 2_000;
const REPO = 'repo.git';

/** Set in the gateway's own environment (it was started from a git hook), these would aim every command at another repository. */
export const GIT_LOCATION = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_NAMESPACE'];

const flags = (settings: readonly string[]): string[] => settings.flatMap((c) => ['-c', c]);
const GIT_FLAGS = flags(['gc.auto=0', 'maintenance.auto=false', 'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'protocol.version=2']);
/** Agents have the same repository in use: a reference one of them is just writing is waited for. */
const OWN_FLAGS = [...GIT_FLAGS, ...flags(['core.filesRefLockTimeout=5000', 'core.packedRefsTimeout=5000'])];
/** Without optional locks, looking at the person's tree never makes a command of theirs find the index locked. */
const GIT_ENV = { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
/** A copy has no remote to get large files from: their pointers stand in for them, and the checkout does not fail. */
const COPY_ENV = { ...GIT_ENV, GIT_LFS_SKIP_SMUDGE: '1' };

/** Only the refs named: no tags, no pruning, no FETCH_HEAD, whatever the person's configuration adds. */
export const FETCH = ['--no-tags', '--no-write-fetch-head', '--no-prune', '--no-prune-tags', '--no-recurse-submodules'];

/** ssh as the person set it up, except that it may not ask anything: nobody is there to answer. */
const NET_GIT =
  'GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-$(git config core.sshCommand || echo ssh)} -oBatchMode=yes"; export GIT_SSH_COMMAND; exec git "$@"';

/** No credential of a remote's address reaches a state file, a topic or a log (security invariant 4). */
export function scrub(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@');
}

/** A command ran and failed in what is the iteration's own: that itself may be what is wrong. */
export class CopyError extends Error {
  constructor(text: string, readonly own?: true) {
    super(text);
  }
}

export class GitError extends CopyError {
  constructor(what: string, readonly code: number | null, why: string, own?: true) {
    super(`git ${what}: ${scrub(why).slice(0, 1_000)}`, code === null ? undefined : own);
    this.name = 'GitError';
  }
}

export interface Out {
  code: number;
  out: string;
  err: string;
}

export interface GitOpts {
  timeoutMs?: number;
  net?: true;
  stdin?: string;
  /** Exit codes that are an answer; any other one throws. */
  codes?: readonly number[];
  own?: true;
}

/**
 * One git command in the person's repository, with their configuration and environment. `dir` has to
 * be its root: with its `.git` gone, git would go on to the one a parent directory is in.
 */
export async function gitIn(ws: Workspace, dir: string, args: readonly string[], o: GitOpts & { inside?: true } = {}): Promise<Out> {
  const git = ['-C', dir, ...GIT_FLAGS, ...args];
  const argv = [...withoutLocation(), ...(o.net ? ['sh', '-c', NET_GIT, 'git', ...git] : ['git', ...git])];
  const env = { ...GIT_ENV, ...(o.inside ? {} : { GIT_CEILING_DIRECTORIES: path.posix.dirname(dir) }) };
  return finish(args, await ws.run(argv, { cwd: dir, env, timeoutMs: o.timeoutMs ?? (o.net ? NET_MS : GIT_MS), stdin: o.stdin }), o);
}

function withoutLocation(more: readonly string[] = []): string[] {
  return ['env', ...[...GIT_LOCATION, ...more].flatMap((n) => ['-u', n])];
}

function finish(args: readonly string[], r: Awaited<ReturnType<Workspace['run']>>, o: GitOpts): Out {
  const what = args.find((a) => !a.startsWith('-')) ?? '';
  if (r.spawnError) throw new GitError(what, null, r.spawnError);
  if (r.timedOut) throw new GitError(what, null, 'it did not finish in time');
  const out = r.output.toString('utf8');
  if (r.code === null || !(o.codes ?? [0]).includes(r.code)) {
    throw new GitError(what, r.code, r.stderr.trim() || out.trim() || `exit ${r.code}`, o.own);
  }
  return { code: r.code, out, err: r.stderr };
}

export const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);

/** One after another, whatever became of the one before. */
export function inTurn(): <T>(fn: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (fn) => {
    const run = last.then(fn);
    last = run.catch(() => undefined);
    return run;
  };
}

export interface RepoOptions {
  id: string;
  /** Rooted at the project's directory. */
  ws: Workspace;
  project: IterateProject;
  home: string;
  locale: () => Locale;
  /** A turn is under way in one of the copies, or something else of an agent's. */
  atWork?: () => boolean;
  /** A copy was put aside and another is in its place: whatever works in it is in a directory that is gone. */
  replaced?: (copy: string) => void;
  /** The main agent's copy lost its place in the repository: it is no copy until it is shown the project again. */
  adrift?: () => void;
}

export class IterateRepo {
  /** What two steps would get in each other's way with: making the repository, and what all copies share in it. */
  private readonly alone = inTurn();
  /** Counts the times it was made anew. */
  private made = 0;
  /** The copies are in the repository there is, and nothing is left of one before. Not known of what another process did. */
  private settled = false;

  constructor(
    private readonly o: RepoOptions,
    /** Comes before the first change to what an older version left: throws when what waits there could not be kept. */
    private readonly beforeMoving: () => Promise<void>
  ) {}

  file(name: string): string {
    return path.posix.join(this.o.home, name);
  }

  /** The repository as the gateway goes by it, for the person's to fetch from. */
  get view(): string {
    return this.file(`${REPO}/fleetherd`);
  }

  // ── running things ──

  /** The one way in for git and our own scripts, which are not run when it is not the iteration's own (GUARD). Without a copy: in the repository. */
  private guarded(copy: string, argv: readonly string[]): string[] {
    return ['sh', '-c', GUARD, 'sh', this.o.home, copy, ...argv];
  }

  /** git in one of the copies, or with no name in the repository: never with the gateway's secrets, since a project may have filters. */
  async git(copy: string, args: readonly string[], o: GitOpts = {}): Promise<Out> {
    const argv = [...this.clean(), ...this.guarded(copy, ['git', ...(copy ? ['-C', this.file(copy)] : []), ...OWN_FLAGS, ...args])];
    return finish(args, await this.o.ws.run(argv, { cwd: '/', env: COPY_ENV, timeoutMs: o.timeoutMs ?? GIT_MS, stdin: o.stdin }), { ...o, own: true });
  }

  /** The same where there may be none: undefined for no answer. */
  async ask(copy: string, args: readonly string[]): Promise<string | undefined> {
    const r = await this.git(copy, args, { codes: [0, 1, 128, NOT_OWN] });
    return r.code === 0 ? r.out : undefined;
  }

  project(args: readonly string[], o: GitOpts = {}): Promise<Out> {
    return gitIn(this.o.ws, this.o.project.dir, args, o);
  }

  clean(): string[] {
    return withoutLocation(this.o.ws.host === 'local' ? [...secretEnvNames()] : []);
  }

  /** `copy`: behind the guard, in that copy or, when empty, in the repository. */
  async sh(script: string, args: readonly string[], o: { timeoutMs?: number; stdin?: string; what: string; copy?: string }): Promise<string> {
    const argv = ['sh', '-c', script, 'sh', ...args];
    const r = await this.o.ws.run([...this.clean(), ...(o.copy !== undefined ? this.guarded(o.copy, argv) : argv)], {
      cwd: '/',
      env: GIT_ENV,
      timeoutMs: o.timeoutMs ?? GIT_MS,
      stdin: o.stdin,
    });
    if (r.code === 0 && !r.timedOut) return r.output.toString('utf8');
    const why = r.spawnError ?? (r.timedOut ? 'it did not finish in time' : r.stderr.trim() || `exit ${r.code}`);
    throw new CopyError(`${o.what}: ${scrub(why).slice(0, 1_000)}`, r.code === null || r.timedOut || o.copy === undefined ? undefined : true);
  }

  /** For what is written that all copies go by. */
  shared<T>(fn: () => Promise<T>): Promise<T> {
    return this.alone(fn);
  }

  warn(what: string): void {
    console.warn(`[iterate] ${this.o.id}: ${what}`);
  }

  // ── making it ──

  async makeHome(): Promise<void> {
    await this.sh('umask 077; mkdir -p "$1" && chmod 700 "$1"', [this.o.home], { what: `${this.o.home} could not be made` });
  }

  private async unfit(copy = ''): Promise<string> {
    return (await this.sh(FIT, [this.o.home, copy], { what: this.file(copy || REPO) })).trim();
  }

  /** Whether that copy is one, in the repository there is. */
  async stands(copy: string): Promise<boolean> {
    return !(await this.unfit(copy));
  }

  /** The repository, made if it is not there or no longer one of its own, with `main` in it. */
  private ready(main: string): Promise<void> {
    return this.alone(async () => {
      // git would take none for the person's HEAD, and the failure for the repository's.
      if (!main) throw new Error('the project was not looked at yet');
      const wrong = await this.unfit();
      if (wrong) await this.make(main, wrong === 'none' ? undefined : wrong);
      else if (!this.settled) await this.settleIn();
      await this.takeMain('', main);
    });
  }

  /**
   * `step`, a thing done with the repository that can be done again from its start, and `main` for a new one. Where
   * git or a deletion fails in there it is tried once more, for an agent's git may have been at the same thing. Then
   * another repository is made and it is done in that: an agent can leave one in more ways than could be put right
   * one by one, and what cannot be used today cannot be used tomorrow either.
   */
  async mended<T>(main: string, step: () => Promise<T>): Promise<T> {
    const broken = (e: unknown): e is CopyError => e instanceof CopyError && e.own === true;
    const { made } = this;
    const tried = async (): Promise<{ done: T } | CopyError> => {
      try {
        await this.ready(main);
        return { done: await step() };
      } catch (e) {
        if (broken(e)) return e;
        throw e;
      }
    };
    let r = await tried();
    if (r instanceof CopyError) r = await tried();
    if (!(r instanceof CopyError)) return r.done;
    const first = r.message;
    const stuck = (why: Error): Error => new Error(tIterate(this.o.locale(), 'copy.stuck', { dir: this.file(REPO), why: why.message, first }));
    if (this.made === made) await this.alone(() => this.make(main, first)).catch(unlessCalledOff((why) => Promise.reject(stuck(why))));
    r = await tried();
    if (r instanceof CopyError) throw stuck(r);
    return r.done;
  }

  /**
   * A new repository, whole before it takes the place of the one there is. Hard links to the person's objects: it
   * takes no room to speak of. The other copies follow into it as they are, and of what was committed in the old one
   * all is brought along, to be known if it turns up elsewhere.
   */
  private async make(main: string, wrong?: string): Promise<void> {
    if (wrong) this.warn(`${this.file(REPO)} cannot be used and is made anew: ${wrong.slice(0, 1_000)}`);
    await this.makeHome();
    if ((await this.clones()).length) await this.beforeMoving();
    const [repo, part] = [this.file(REPO), this.file(`${REPO}.part`)];
    await this.clear([part]);
    const { dir } = this.o.project;
    await this.project(['clone', '-q', '--bare', '-o', 'origin', '--no-tags', '--single-branch', dir, part], { timeoutMs: COPY_MS });
    const inPart = async (args: readonly string[], stdin?: string): Promise<string> => {
      const argv = [...this.clean(), 'git', `--git-dir=${part}`, ...GIT_FLAGS, ...args];
      return finish(args, await this.o.ws.run(argv, { cwd: '/', env: COPY_ENV, timeoutMs: COPY_MS, stdin }), {}).out;
    };
    await inPart(['remote', 'remove', 'origin']);
    // A branch of the person's: seen here later, it would read as the agents' work (`madeIn`).
    const refs = lines(await inPart(['for-each-ref', '--format=%(refname)']));
    await inPart(['fetch', '-q', ...FETCH, dir, `+${main}:refs/iterate/main`]);
    if (refs.length) await inPart(['update-ref', '--stdin'], refs.map((r) => `delete ${r}\n`).join(''));
    for (const [key, own] of [['user.name', 'fleetherd'], ['user.email', 'fleetherd@localhost']] as const) {
      // Who the person's repository commits as; a name of our own where git knows none, or no agent could commit.
      const theirs = (await this.project(['config', '--get', key], { codes: [0, 1] })).out.trim();
      await inPart(['config', key, theirs || own]);
    }
    await this.sh(FINISH, [part], { what: part });
    for (const from of lines(await this.sh(OLD_ONES, [repo], { what: repo }))) await this.carry(from, part, main, inPart);
    this.settled = false;
    await this.sh(SWAP, [repo, part], { what: `${repo} could not be put in place`, timeoutMs: COPY_MS });
    this.made += 1;
    await this.settleIn();
  }

  /** The copies into a new repository, from the one that was put aside for it, and what is left over deleted: also after a gateway that went away before it did. */
  private async settleIn(): Promise<void> {
    const repo = this.file(REPO);
    const [from] = lines(await this.sh(OLD_ONES, [repo], { what: repo })).filter((old) => old !== repo);
    if (from) await this.sh(FOLLOW, [this.o.home, from, ...COPY_DIRS.filter((c) => c !== 'merge')], { what: `the copies in ${this.o.home}`, timeoutMs: COPY_MS });
    for (const clone of await this.clones()) if (clone.includes('.old-')) await this.leaveClone(clone);
    const over = lines(await this.sh(LEFT_OVER, [this.o.home], { what: this.o.home }));
    if (over.length) await this.clear(over);
    this.settled = true;
    if (!['', 'none'].includes(await this.unfit('main'))) this.o.adrift?.();
  }

  /** What was committed in a repository that is given up, into the new one. */
  private async carry(from: string, part: string, main: string, inPart: (args: readonly string[], stdin?: string) => Promise<string>): Promise<void> {
    try {
      await this.sh(SALVAGE, [from, part], { what: from, timeoutMs: COPY_MS });
      const seen = await this.sh(`GIT_DIR=$1; export GIT_DIR\n${MADE}`, [from], { what: from });
      const list = 'git --git-dir="$1" rev-list --ignore-missing --max-count="$2" --stdin "^$3"';
      const all = async (): Promise<string[]> => {
        const commits = lines(await this.sh(list, [from, String(MAX_OWN_COMMITS), main], { what: from, stdin: seen }));
        if (commits.length) await inPart(['fetch', '-q', ...FETCH, from, ...commits]);
        return commits;
      };
      const got = await all().catch(async () => lines(await this.sh(ONE_BY_ONE, [part, from, ...GIT_FLAGS, 'fetch', '-q', ...FETCH], { what: from, stdin: seen, timeoutMs: COPY_MS })));
      if (got.length) await this.sh(`GIT_DIR=$1; export GIT_DIR\n${NOTE}`, [part], { what: part, stdin: `${got.join('\n')}\n` });
    } catch (e) {
      if (e instanceof CalledOff) throw e;
      this.warn(`not everything in ${from} could be kept: ${(e as Error).message}`);
    }
  }

  /** Delete these, and put aside what cannot be deleted of them, a container's files for one. */
  async clear(paths: readonly string[]): Promise<void> {
    const left = lines(await this.sh(CLEAR, paths, { what: `${paths.join(', ')} could not be cleared`, timeoutMs: COPY_MS }));
    if (left.length) this.warn(`not everything could be deleted; the rest is in ${left.join(', ')}`);
  }

  // ── the copies ──

  /** Those that are clones of their own still, as an older version made them: each until it is next put at a commit. */
  async clones(): Promise<string[]> {
    return lines(await this.sh(CLONES, [this.o.home, ...COPY_DIRS], { what: this.o.home }));
  }

  /** Whether there is such a copy, or a repository, that has the commit. */
  async has(copy: string, commit: string): Promise<boolean> {
    return (await this.ask(copy, ['cat-file', '-e', `${commit}^{commit}`])) !== undefined;
  }

  /** `main`, a commit of the project's, into the repository a copy has. Named, never "the latest": only one already on record is no surprise there (`foreignIn`). */
  async takeMain(copy: string, main: string): Promise<void> {
    if (!(await this.has(copy, main))) await this.git(copy, ['fetch', '-q', ...FETCH, this.o.project.dir, `+${main}:refs/iterate/main`], { timeoutMs: NET_MS });
    await this.sh(MAIN, [main], { what: 'the project\'s latest commit', copy });
  }

  /**
   * A commit into the person's repository, under a name there. Where it is this repository that cannot give it, another
   * object in it damaged perhaps, that is what the error says: then it is made anew (`mended`).
   */
  async give(what: string, to: string, o: GitOpts & { flags?: readonly string[] } = {}): Promise<Out> {
    const r = await this.project(['fetch', ...(o.flags ?? ['-q']), ...FETCH, this.view, `${what}:${to}`], { codes: [0, 1, 128], timeoutMs: NET_MS });
    if (r.code === 0) return r;
    const sound = await this.sh(SOUND, [what.replace(/^\+/, '')], { what: 'it', copy: '', timeoutMs: NET_MS }).then(() => true, unlessCalledOff(() => false));
    if (sound && o.codes?.includes(r.code)) return r;
    throw new GitError('fetch', r.code, r.err.trim(), sound ? undefined : true);
  }

  /** What an agent left in the way of the next use of this copy, in what it shares. */
  settle(copy: string): Promise<void> {
    const what = `${this.file(REPO)} could not be cleared of what was left half done`;
    const [alone, fresh] = [!this.o.atWork?.(), begins(copy)].map((yes) => (yes ? '1' : '0')) as [string, string];
    return this.alone(async () => void (await this.sh(SETTLE, [this.o.home, copy, alone, fresh], { what, timeoutMs: COPY_MS, copy: '' })));
  }

  /** A copy that lost its place in the repository gets it again, at that commit and on that branch, with its files as they are. */
  async hold(copy: string, at: string, branch: string): Promise<void> {
    const said = await this.alone(() => this.sh(HOLD, [this.o.home, copy, at, branch], { what: `${this.file(copy)} could not be given its place again`, timeoutMs: COPY_MS, copy: '' }));
    if (said.trim()) throw new Error(`${this.file(copy)} is a clone that cannot be read`);
  }

  /**
   * A copy at a commit, and nothing else in it: every file, and all git kept of it, is made anew. With `branch`, that
   * branch is moved there and checked out. The commit has to be in the repository.
   */
  async take(copy: string, at: string, branch?: string): Promise<void> {
    if ((await this.clones()).includes(copy)) await this.leaveClone(copy);
    const aside = await this.alone(() => this.sh(TAKE, [this.o.home, copy, at], { what: `${this.file(copy)} could not be cleared`, timeoutMs: COPY_MS, copy: '' }));
    const put = lines(aside);
    if (put.length) {
      this.o.replaced?.(copy);
      await this.clear(put);
    }
    await this.git(copy, ['checkout', '-q', '-f', '--detach', at], { timeoutMs: COPY_MS });
    if (!branch) return;
    await this.move(copy, branch, at);
    await this.git(copy, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  }

  /** Set a branch to a commit, whoever has it checked out (MOVE). */
  move(copy: string, branch: string, at: string): Promise<void> {
    return this.alone(async () => void (await this.sh(MOVE, [branch, at], { what: `the branch ${branch}`, copy })));
  }

  /** What was committed in a clone, before that is deleted. */
  private async leaveClone(copy: string): Promise<void> {
    // The gateway merged in that one, and was the only one to commit there.
    if (/^main(?:\.|$)/.test(copy)) return;
    try {
      const commits = await this.madeIn(copy);
      if (!commits.length) return;
      await this.git('', ['fetch', '-q', ...FETCH, this.file(`${copy}/.git`), ...commits], { timeoutMs: NET_MS });
      await this.sh(NOTE, [], { what: 'what was committed', stdin: `${commits.join('\n')}\n`, copy: '' });
    } catch (e) {
      if (e instanceof CalledOff) throw e;
      this.warn(`not everything in ${this.file(copy)} could be kept: ${(e as Error).message}`);
    }
  }

  /** What was committed in the copies, or in a clone, and is neither the project's nor a merge of the gateway's own (MADE); and what was found in the project of it before. */
  async madeIn(copy: string): Promise<string[]> {
    if (!(await this.ask(copy, ['rev-parse', '-q', '--verify', 'refs/iterate/main']))) return [];
    const seen = await this.sh(MADE, [], { what: `what was committed in ${this.file(copy || REPO)}`, copy });
    const made = lines((await this.git(copy, ['rev-list', '--ignore-missing', `--max-count=${MAX_OWN_COMMITS}`, '--stdin', '^refs/iterate/main'], { stdin: seen })).out);
    return copy ? made : [...new Set([...made, ...lines(await this.sh(AROUND, [], { what: 'what went around', copy }))])];
  }

  /** Commits of an agent's that got into the project: still its own when the person takes them out and they are there again. */
  async wentAround(commits: readonly string[]): Promise<void> {
    await this.sh(AROUND, ['add'], { what: 'what went around', stdin: `${commits.join('\n')}\n`, copy: '' });
  }
}
