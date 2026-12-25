import { createHash } from 'node:crypto';
import path from 'node:path';
import { secretEnvNames } from '../config/env-expand.js';
import { secrets } from '../config/redact.js';
import type { IterateItem, IterateProject } from '../core/iterate.js';
import { agentFile, foreignCommits, judgeChecks, type AgentRules, type CheckRun, type Merged } from '../core/iterate-merging.js';
import type { MergeResult } from '../core/iterate-reduce.js';
import type { Locale } from '../core/i18n/index.js';
import { tIterate, type IterateMessageKey } from '../core/i18n/iterate.js';
import type { RemoteHost } from '../remote/host.js';
import { findStrays } from './iterate-strays.js';
import { CLEAR, COPY_DEPS, DELETE, EMPTY, FIT, GUARD, INSTALLED, NOT_OWN, OLD_ONES, SALVAGE, SETTLE, SWAP } from './iterate-tree.js';
import { commandEnv, endUnfinished, runBashCommand, runRemoteBashCommand, unfinishedOver, type BashRunResult } from './shell-run.js';
import { snapshotDirOf } from './turn-changes.js';
import type { Workspace, WorkspaceWriteExpect } from './workspace.js';

/**
 * The git of an iteration (iterate-service.ts), on whichever machine the project is.
 *
 * ── What it may touch ─────────────────────────────────────────────────────────────────────────
 * The person's repository is read, and written in three places only: refs of its own
 * (`refs/iterate/<id>/`), the branch on the remote, and — where there is no remote — that branch in
 * the repository, forward only and never over somebody's changes. Everything else happens in three
 * clones under `home`: `main` (the gateway's: read by the main agent, merged and checked in), `work`
 * and `check`. None has a remote.
 *
 * Whatever reads or writes a copy goes through `guarded`, and names its repository in full (`--git-dir`,
 * `--work-tree`). Found by the directory it runs in, a clone whose `.git` an agent deleted would resolve
 * to whatever repository its parents are in, a `core.worktree` it set to any directory at all, and one it
 * made a link of to the person's own.
 */

export type CopyName = 'main' | 'work' | 'check';
/** One that is being made, and takes the place of that name when it is whole. */
type AnyCopy = CopyName | `${CopyName}.part`;
const COPIES: readonly CopyName[] = ['main', 'work', 'check'];
/** Where the person's command for once work is in runs. */
const AFTER_IN: CopyName = 'main';

const GIT_MS = 60_000;
const NET_MS = 2 * 60_000;
const COPY_MS = 10 * 60_000;
export const COMMAND_MS = 30 * 60_000;
/** Times the project's branch may move between the merge and the push before the job goes to the shelf. */
const PUSH_TRIES = 3;
const MAX_NEW_COMMITS = 1_000;
const MAX_OWN_COMMITS = 2_000;
const CHECK_TAIL = 3_000;
/** Of what is left running, in the log: that many at a time, and that much of each command line. */
const LEFT_LINES = 10;
const COMMAND_CHARS = 120;
const STATUS_BYTES = 64 * 1024;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'CODEBUDDY.md', 'CONTRIBUTING.md'];

/** Set in the gateway's own environment (it was started from a git hook), these would aim every command at another repository. */
const GIT_LOCATION = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_NAMESPACE'];

const GIT_FLAGS = ['gc.auto=0', 'maintenance.auto=false', 'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'protocol.version=2'].flatMap((c) => ['-c', c]);
/** Without optional locks, looking at the person's tree never makes a command of theirs find the index locked. */
const GIT_ENV = { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
/** A copy has no remote to get large files from: their pointers stand in for them, and the checkout does not fail. */
const COPY_ENV = { ...GIT_ENV, GIT_LFS_SKIP_SMUDGE: '1' };

/** ssh as the person set it up, except that it may not ask anything: nobody is there to answer. */
const NET_GIT =
  'GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-$(git config core.sshCommand || echo ssh)} -oBatchMode=yes"; export GIT_SSH_COMMAND; exec git "$@"';

export interface CommandRun {
  command: string;
  cwd: string;
  stamp: string;
  signal: AbortSignal;
  env?: Record<string, string>;
  /** On the gateway's machine: where the command is on record while it runs (runBashCommand). */
  record?: string;
}
export type RunCommand = (o: CommandRun) => Promise<BashRunResult>;

/**
 * The project's own commands: on the gateway's machine without its secrets (AGENTS.md security
 * invariant 5), which is why they do not go through `Workspace.run`, and on a host through its helper.
 */
export function commandRunner(host: RemoteHost | undefined, logDir: string): RunCommand {
  return (o) => {
    const base = { command: o.command, cwd: o.cwd, timeoutMs: COMMAND_MS, logDir, stamp: o.stamp, signal: o.signal };
    if (host) return runRemoteBashCommand(host, { ...base, env: { ...o.env } });
    const env = { ...commandEnv(), ...o.env };
    for (const name of GIT_LOCATION) delete env[name];
    return runBashCommand({ ...base, env, record: o.record });
  };
}

/** No credential of a remote's address reaches a state file, a topic or a log (security invariant 4). */
export function scrub(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@');
}

const SECRET_OPTION = /((?:bearer|token|secret|passw(?:or)?d|api-?key)[\w-]*[\s:=]+)\S+/gi;
/** Masked before it is cut: nothing would know half of a secret for one. */
function commandOf(p: { name: string; command: string }): string {
  const text = scrub(secrets.redact(p.command || p.name)).replace(SECRET_OPTION, '$1***').replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return text.length > COMMAND_CHARS ? `${text.slice(0, COMMAND_CHARS - 1)}…` : text;
}

/** A command ran and failed in one of the copies, by its name: the copy itself may be what is wrong. */
class CopyError extends Error {
  constructor(text: string, readonly copy?: string) {
    super(text);
  }
}

export class GitError extends CopyError {
  constructor(what: string, readonly code: number | null, why: string, copy?: string) {
    super(`git ${what}: ${scrub(why).slice(0, 1_000)}`, code === null ? undefined : copy);
    this.name = 'GitError';
  }
}

/** The step was called off while it ran: the job is not wanted any more, or the gateway is stopping. */
export class CalledOff extends Error {
  constructor() {
    super('called off');
    this.name = 'CalledOff';
  }
}

interface Out {
  code: number;
  out: string;
  err: string;
}

interface GitOpts {
  timeoutMs?: number;
  net?: true;
  stdin?: string;
  /** Exit codes that are an answer; any other one throws. */
  codes?: readonly number[];
  copy?: string;
}

/**
 * One git command in the person's repository, with their configuration and environment. `dir` has to
 * be its root: with its `.git` gone, git would go on to the one a parent directory is in.
 */
async function gitIn(ws: Workspace, dir: string, args: readonly string[], o: GitOpts & { inside?: true } = {}): Promise<Out> {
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
    throw new GitError(what, r.code, r.stderr.trim() || out.trim() || `exit ${r.code}`, o.copy);
  }
  return { code: r.code, out, err: r.stderr };
}

const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);
const nulls = (text: string): string[] => text.split('\0').filter(Boolean);

// ───────────────────────────── the project ─────────────────────────────

export type Inspected =
  | { ok: true; dir: string; branch: string; remote?: string }
  | { ok: false; why: Extract<IterateMessageKey, `err.${string}`>; params?: Record<string, string> };

/** The repository `ws.root` is in, the branch work lands on, and its remote by name: an address may carry a credential. */
export async function inspectProject(ws: Workspace): Promise<Inspected> {
  const st = await ws.stat(ws.root);
  if (!st.exists || !st.dir) return { ok: false, why: 'err.noDir', params: { dir: ws.root } };
  const top = await gitIn(ws, ws.root, ['rev-parse', '--show-toplevel'], { codes: [0, 128], inside: true });
  const dir = top.out.trim();
  if (top.code !== 0 || !dir) return { ok: false, why: 'err.noRepo', params: { dir: ws.root } };
  const remotes = lines((await gitIn(ws, dir, ['remote'])).out);
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined;
  if (!remote && remotes.length > 1) return { ok: false, why: 'err.remotes' };
  const branch = remote ? await remoteBranch(ws, dir, remote) : await localBranch(ws, dir);
  if (!branch) return remote ? { ok: false, why: 'err.noBranch', params: { remote } } : { ok: false, why: 'err.noCommits' };
  return { ok: true, dir, branch, ...(remote ? { remote } : {}) };
}

async function remoteBranch(ws: Workspace, dir: string, remote: string): Promise<string | undefined> {
  const head = await gitIn(ws, dir, ['ls-remote', '--symref', remote, 'HEAD'], { net: true });
  const named = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(head.out)?.[1];
  const heads = lines((await gitIn(ws, dir, ['ls-remote', '--heads', remote], { net: true })).out).map((l) => l.replace(/^.*\srefs\/heads\//, ''));
  return [named, 'main', 'master'].find((b) => b !== undefined && heads.includes(b));
}

async function localBranch(ws: Workspace, dir: string): Promise<string | undefined> {
  const current = (await gitIn(ws, dir, ['symbolic-ref', '--short', '-q', 'HEAD'], { codes: [0, 1] })).out.trim();
  for (const b of ['main', 'master', current]) {
    if (b && (await gitIn(ws, dir, ['rev-parse', '-q', '--verify', `refs/heads/${b}^{commit}`], { codes: [0, 1, 128] })).code === 0) return b;
  }
  return undefined;
}

// ───────────────────────────── the copies ─────────────────────────────

export interface CopiesOptions {
  id: string;
  /** Rooted at the project's directory. */
  ws: Workspace;
  project: IterateProject;
  home: string;
  run: RunCommand;
  locale: () => Locale;
  /** A copy was put aside and another is in its place: whatever works in it is in a directory that is gone. */
  replaced?: (name: CopyName) => void;
}

/** The status page as it was read. */
export interface StatusPage {
  text: string;
  /** What a write that replaces exactly this expects (Workspace.writeFile). */
  version: { missing: true } | { mtimeMs?: number; size?: number; sha256?: string };
  /** The file is longer than what was read of it. */
  cut?: true;
}

/** Where the worker's copy stands. */
export interface WorkState {
  head: string;
  /** Changed since the job's base. */
  files: string[];
  /** Not committed. */
  dirty: string[];
}

export interface Synced {
  sha: string;
  /** Commits that came from the copies and that nobody but the program should have put there, one a line. */
  foreign: string[];
}

export interface MergeOptions {
  /** Whether it goes in once it merges and passes; asked with the files the merge really changes, and once more with what the project's agents go by. */
  lands(files: string[], merged: Merged): boolean;
  setup?: string;
  checks: readonly string[];
  /** The job on hand, whose worker's copy must still be at the checked commit and is given a new main to work on. */
  onHand: boolean;
  /** Asked right before anything leaves the copies. */
  wanted(): boolean;
  /** The project's latest commit, looked at again before every try. */
  sync(): Promise<string>;
  signal: AbortSignal;
}

export interface AfterOptions {
  /** Told right before the command starts, for the command to run: from there on nobody can say that it did not. Throws to call it off. */
  begins(): string;
  env: Record<string, string>;
  setup?: string;
  /** The project's latest commit, which the copy goes back to. */
  main: string;
  signal: AbortSignal;
}

export class IterateCopies {
  /** What was left running and is in the log already, by its number and when it began. */
  private readonly toldLeft = new Set<string>();
  /** The project's latest commit as it was last given: what a copy is made anew on. */
  private latest = '';
  /** The commit and the setup command `main` was last put at and got through; none while it is anything else. */
  private shown?: string;
  private seq = 0;

  constructor(private readonly o: CopiesOptions) {}

  dir(name: AnyCopy): string {
    return path.posix.join(this.o.home, name);
  }

  file(name: string): string {
    return path.posix.join(this.o.home, name);
  }

  evidenceDir(n: number, check: number): string {
    return path.posix.join(this.o.home, 'evidence', `${n}-${check}`);
  }

  private get base(): string {
    return `refs/iterate/${this.o.id}`;
  }

  private blocked(why: 'moving' | 'dirty' | 'gone' | 'forward' | 'refused', params: Record<string, string> = {}): { kind: 'blocked'; note: string } {
    return { kind: 'blocked', note: scrub(tIterate(this.o.locale(), `blocked.${why}`, { main: this.o.project.branch, ...params })) };
  }

  // ── running things ──

  /** The one way into a copy for git and our own scripts, which are not run when it is none (GUARD). */
  private guarded(name: AnyCopy, argv: readonly string[]): string[] {
    return ['sh', '-c', GUARD, 'sh', this.dir(name), ...argv];
  }

  /** git in one of the copies: never with the gateway's secrets, since an agent may have configured filters there. */
  private async git(name: AnyCopy, args: readonly string[], o: GitOpts = {}): Promise<Out> {
    const dir = this.dir(name);
    const argv = [...this.clean(), ...this.guarded(name, ['git', '-C', dir, `--git-dir=${dir}/.git`, `--work-tree=${dir}`, ...GIT_FLAGS, ...args])];
    return finish(args, await this.o.ws.run(argv, { cwd: '/', env: COPY_ENV, timeoutMs: o.timeoutMs ?? GIT_MS, stdin: o.stdin }), { ...o, copy: name });
  }

  private project(args: readonly string[], o: GitOpts = {}): Promise<Out> {
    return gitIn(this.o.ws, this.o.project.dir, args, o);
  }

  private clean(): string[] {
    return withoutLocation(this.o.ws.host === 'local' ? [...secretEnvNames()] : []);
  }

  private async sh(script: string, args: readonly string[], o: { timeoutMs?: number; stdin?: string; what: string; copy?: CopyName }): Promise<string> {
    const argv = ['sh', '-c', script, 'sh', ...args];
    const r = await this.o.ws.run([...this.clean(), ...(o.copy ? this.guarded(o.copy, argv) : argv)], {
      cwd: '/',
      env: GIT_ENV,
      timeoutMs: o.timeoutMs ?? GIT_MS,
      stdin: o.stdin,
    });
    if (r.code === 0 && !r.timedOut) return r.output.toString('utf8');
    throw new CopyError(`${o.what}: ${scrub(r.spawnError ?? (r.timedOut ? 'it did not finish in time' : r.stderr.trim() || `exit ${r.code}`)).slice(0, 1_000)}`, r.code === null || r.timedOut ? undefined : o.copy);
  }

  private async bash(command: string, name: CopyName, signal: AbortSignal, env: Record<string, string> = {}): Promise<BashRunResult> {
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}-${++this.seq}`;
    const r = await this.o.run({ command, cwd: this.dir(name), stamp, signal, env, record: this.recordOf(name) });
    if (signal.aborted) throw new CalledOff();
    // Cut off by the machine, not by us: that says nothing about the project.
    if (r.aborted) throw new Error('a command was cut off before it finished');
    if (r.spawnError) throw new Error(`a command could not be started: ${r.spawnError}`);
    return r;
  }

  /** On the gateway's machine only: a host's helper ends what it ran for a gateway that is gone (remote/daemon.go resetAll). */
  private recordOf(name: CopyName): string | undefined {
    return this.o.ws.host === 'local' ? `${this.file(name)}.run` : undefined;
  }

  /** A command that an earlier gateway process did not see the end of. */
  private async endCommand(name: CopyName): Promise<void> {
    const record = this.recordOf(name);
    if (record) await endUnfinished(record);
  }

  /** That is ended, and git's locks and half-done operations are gone. */
  private async settle(name: CopyName): Promise<void> {
    await this.endCommand(name);
    await this.sh(SETTLE, [this.dir(name), `${this.dir(name)}/.git`], { what: `${this.dir(name)} could not be cleared of what was left half done`, timeoutMs: COPY_MS, copy: name });
  }

  /** Say in the log what an agent left running in its copy. None of it is ended (iterate-strays.ts), and a look that fails stops nothing. */
  async tellStrays(name: CopyName): Promise<void> {
    const dir = this.dir(name);
    try {
      const news = (await findStrays(this.o.ws, dir, this.clean())).filter((p) => !this.toldLeft.has(`${p.pid}:${p.start}`));
      for (const p of news) this.toldLeft.add(`${p.pid}:${p.start}`);
      for (const p of news.slice(0, LEFT_LINES)) console.log(`[iterate] ${this.o.id}: ${p.name} (${p.pid}) was left running in ${dir}: ${commandOf(p)}`);
      if (news.length > LEFT_LINES) console.log(`[iterate] ${this.o.id}: ${news.length - LEFT_LINES} more were left running in ${dir}`);
    } catch (e) {
      console.warn(`[iterate] ${this.o.id}: what was left running in ${dir} could not be looked for: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── making them ──

  async makeHome(): Promise<void> {
    await this.sh('umask 077; mkdir -p "$1" && chmod 700 "$1"', [this.o.home], { what: `${this.o.home} could not be made` });
  }

  /** The copy, made on `main` if it is not there or no longer a repository of its own. */
  private async ensure(name: CopyName, main: string): Promise<void> {
    this.latest = main;
    // The mark is written last: a copy that was cut off while being made is made again.
    const wrong = (await this.sh(FIT, [this.dir(name)], { what: this.dir(name) })).trim();
    if (!wrong) return;
    if (wrong !== 'none') this.anew(name, wrong);
    await this.make(name, main);
  }

  private anew(name: CopyName, why: string): void {
    console.warn(`[iterate] ${this.o.id}: ${this.dir(name)} cannot be used and is made anew: ${why.slice(0, 1_000)}`);
  }

  /** The copy, there and fit to be worked in, with `main` in it. */
  private async open(name: CopyName, main: string): Promise<void> {
    await this.ensure(name, main);
    await this.mended(name, async () => {
      await this.settle(name);
      await this.takeMain(name, main);
    });
  }

  /**
   * `step`, a thing done in a copy that can be done again from its start. Where git or a deletion fails there,
   * another copy is made and it is done in that: an agent can leave one in more ways than could be put right
   * one by one, and what cannot be used today cannot be used tomorrow either.
   */
  private async mended<T>(name: CopyName, step: () => Promise<T>): Promise<T> {
    const broken = (e: unknown): e is CopyError => e instanceof CopyError && e.copy === name;
    try {
      return await step();
    } catch (e) {
      if (!broken(e)) throw e;
      this.anew(name, e.message);
      const stuck = (why: Error): Error => new Error(tIterate(this.o.locale(), 'copy.stuck', { dir: this.dir(name), why: why.message, first: e.message }));
      await this.make(name, this.latest).catch((why: Error) => Promise.reject(stuck(why)));
      return step().catch((why: unknown) => Promise.reject(broken(why) ? stuck(why) : why));
    }
  }

  /**
   * A new copy on `main`, whole before it takes the place of the one there is. What only that one had comes
   * along: the jobs that wait on the shelf, and what was committed there, to be known if it turns up elsewhere.
   */
  private async make(name: CopyName, main: string): Promise<void> {
    if (name === 'main') this.shown = undefined;
    await this.makeHome();
    const [dir, part] = [this.dir(name), `${name}.part` as const];
    const old = lines(await this.sh(OLD_ONES, [dir], { what: dir }));
    await this.clear([this.dir(part)]);
    await this.project(['clone', '-q', '-o', 'origin', '--no-tags', '--single-branch', '--no-checkout', this.o.project.dir, this.dir(part)], { timeoutMs: COPY_MS });
    await this.git(part, ['remote', 'remove', 'origin']);
    for (const [i, from] of old.entries()) {
      await this.sh(SALVAGE, [`${from}/.git`, `${this.dir(part)}/.git`, main], { what: from, timeoutMs: COPY_MS });
      for (const refs of ['+refs/iterate/*:refs/iterate/*', `+refs/heads/*:refs/iterate/was/${i}/*`]) {
        await this.git(part, ['fetch', '-q', ...FETCH, from, refs], { timeoutMs: NET_MS }).catch((e: Error) => console.warn(`[iterate] ${this.o.id}: not everything in ${from} could be kept: ${e.message}`));
      }
    }
    await this.takeMain(part, main);
    await this.identify(part);
    await this.git(part, ['checkout', '-q', '-f', '--detach', 'refs/iterate/main'], { timeoutMs: COPY_MS });
    // Branches and reflog of the person's own repository: seen here later, they would read as the agents' work (foreignIn).
    const heads = lines((await this.git(part, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])).out);
    if (heads.length) await this.git(part, ['update-ref', '--stdin'], { stdin: heads.map((h) => `delete ${h}\n`).join('') });
    await this.git(part, ['checkout', '-q', '-f', '-B', this.o.project.branch, 'refs/iterate/main'], { timeoutMs: COPY_MS });
    await this.git(part, ['reflog', 'expire', '--expire=now', '--all']);
    await this.sh('mkdir -p "$1/info" && printf "\\n/node_modules\\n" >> "$1/info/exclude" && : > "$1/fleetherd-copy"', [`${this.dir(part)}/.git`], { what: dir });
    const aside = lines(await this.sh(SWAP, [dir, this.dir(part)], { what: `${dir} could not be put in place` }));
    if (!aside.length) return;
    this.o.replaced?.(name);
    await this.clear(aside);
  }

  /** Delete these, and put aside what cannot be deleted of them, a container's files for one. */
  private async clear(paths: readonly string[]): Promise<void> {
    const left = lines(await this.sh(CLEAR, paths, { what: `${paths.join(', ')} could not be cleared`, timeoutMs: COPY_MS }));
    if (left.length) console.warn(`[iterate] ${this.o.id}: not everything could be deleted; the rest is in ${left.join(', ')}`);
  }

  /** Who the person's repository commits as; a name of our own where git knows none, or no agent could commit. */
  private async identify(name: AnyCopy): Promise<void> {
    for (const [key, own] of [['user.name', 'fleetherd'], ['user.email', 'fleetherd@localhost']] as const) {
      const theirs = (await this.project(['config', '--get', key], { codes: [0, 1] })).out.trim();
      await this.git(name, ['config', key, theirs || own]);
    }
  }

  /** `main`, a commit of the project's, into a copy. Named, never "the latest": only one already on record is no surprise there (foreignIn). */
  private async takeMain(name: AnyCopy, main: string): Promise<void> {
    if (await this.has(name, main)) await this.git(name, ['update-ref', 'refs/iterate/main', main]);
    else await this.git(name, ['fetch', '-q', ...FETCH, this.o.project.dir, `+${main}:refs/iterate/main`], { timeoutMs: NET_MS });
  }

  private async has(name: AnyCopy, commit: string): Promise<boolean> {
    return (await this.inCopy(name, ['cat-file', '-e', `${commit}^{commit}`])) !== undefined;
  }

  /**
   * The copy at a commit, and nothing else in it: what is checked, by a command or an agent, must not depend
   * on what the copy was used for before. Everything goes, what was installed too: whether that is still what
   * this commit's would be, nothing but installing it says. With `branch`, that branch is moved there and checked out.
   */
  private place(name: CopyName, at: string, branch?: string): Promise<void> {
    return this.mended(name, async () => {
      if (name === 'main') this.shown = undefined;
      await this.settle(name);
      // One made anew has only what the last one still gave.
      await this.bring(name, at);
      await this.sh(EMPTY, [this.dir(name)], { what: `${this.dir(name)} could not be cleared`, timeoutMs: COPY_MS, copy: name });
      await this.checkOut(name, at, branch);
    });
  }

  private async checkOut(name: CopyName, at: string, branch?: string): Promise<void> {
    await this.git(name, ['checkout', '-q', '-f', ...(branch ? ['--no-track', '-B', branch] : ['--detach']), at], { timeoutMs: COPY_MS });
  }

  /**
   * Whether `main` was last put at this commit, with what this setup installs. Then the commit's files are put right
   * and the rest stays, for its agent only reads there. What is judged there is put there by `place`, always.
   */
  private async stands(at: string, setup: string | undefined): Promise<boolean> {
    if (this.shown !== shownAs(at, setup)) return false;
    await this.mended('main', async () => {
      await this.settle('main');
      await this.bring('main', at);
      await this.checkOut('main', at, this.o.project.branch);
      await this.git('main', ['clean', '-q', '-ffd'], { timeoutMs: COPY_MS });
    });
    // Not when it had to be made anew for that.
    return this.shown !== undefined;
  }

  /**
   * A copy at a commit, with its dependencies. The setup command when it fails for that commit, which it only
   * does when it works on the project's latest one now, and then fails here once more: a network or a registry
   * that is away is the machine's trouble, whatever that commit had installed an hour ago.
   */
  private async equip(name: CopyName, at: string, main: string, setup: string | undefined, signal: AbortSignal, branch?: string): Promise<CheckRun | undefined> {
    const failed = await this.dependencies(name, at, setup, signal, branch);
    if (!failed) return undefined;
    const without = at === main ? failed : await this.dependencies(name, main, setup, signal);
    if (without) throw new Error(`the setup command failed on the project's latest commit: ${without.output}`);
    return this.dependencies(name, at, setup, signal, branch);
  }

  /** The same, done once: by the setup command when there is one, else a copy of the project's own `node_modules`. The command when it failed. */
  private async dependencies(name: CopyName, at: string, setup: string | undefined, signal: AbortSignal, branch?: string): Promise<CheckRun | undefined> {
    await this.place(name, at, branch);
    if (setup) {
      const r = await this.bash(setup, name, signal);
      if (r.exitCode !== 0 || r.timedOut) return { command: setup, ok: false, output: outputOf(r) };
    } else {
      const theirs = path.posix.join(this.o.project.dir, 'node_modules');
      if ((await this.o.ws.stat(theirs)).dir) {
        const r = await this.bash(COPY_DEPS, name, signal, { FROM: theirs, TO: `${this.dir(name)}/node_modules` });
        if (r.exitCode !== 0 || r.timedOut) throw new Error(`node_modules could not be copied: ${outputOf(r)}`);
      }
    }
    await this.sh(INSTALLED, [this.dir(name)], { what: `what was installed in ${this.dir(name)} could not be told from the commit`, timeoutMs: COPY_MS, copy: name });
    if (name === 'main') this.shown = shownAs(at, setup);
    return undefined;
  }

  // ── the project's latest commit ──

  /**
   * Look at the project's branch: into a ref of our own, touching neither its working tree nor any
   * branch of theirs. `from` is where it was last time, `program` the commits that are ours to land.
   */
  async sync(from: string | undefined, program: readonly string[]): Promise<Synced> {
    const { remote, branch } = this.o.project;
    if (remote) await this.project(['fetch', '-q', ...FETCH, '--refmap=', remote, `+refs/heads/${branch}:${this.base}/main`], { net: true });
    else await this.project(['update-ref', `${this.base}/main`, `refs/heads/${branch}^{commit}`]);
    const sha = (await this.project(['rev-parse', `${this.base}/main`])).out.trim();
    if (!SHA.test(sha)) throw new Error(`git named no commit for ${branch}`);
    return { sha, foreign: from && from !== sha ? await this.foreignIn(from, sha, program) : [] };
  }

  private async foreignIn(from: string, to: string, program: readonly string[]): Promise<string[]> {
    const had = await this.project(['cat-file', '-e', `${from}^{commit}`], { codes: [0, 1, 128] });
    if (had.code !== 0) return [];
    const added = lines((await this.project(['rev-list', `--max-count=${MAX_NEW_COMMITS}`, `${from}..${to}`])).out);
    if (!added.length) return [];
    const landed = new Set<string>();
    const own = new Set<string>();
    const ownPatches = new Set<string>();
    for (const name of ['work', 'check'] as const) {
      try {
        const made = await this.madeIn(name, program);
        const patches = await this.patches(name, made.all);
        made.program.forEach((c) => landed.add(c));
        made.all.forEach((c) => own.add(c));
        for (const p of patches.values()) ownPatches.add(p);
      } catch (e) {
        // It is made anew before it is used again, and the project's latest commit cannot wait for that.
        if (!(e instanceof CopyError) || e.copy !== name) throw e;
        console.warn(`[iterate] ${this.o.id}: what was committed in ${this.dir(name)} cannot be read: ${e.message}`);
      }
    }
    if (!own.size) return [];
    const patches = await this.patches(undefined, added);
    const found = foreignCommits(added.map((sha) => ({ sha, patch: patches.get(sha) })), { landed, own, ownPatches });
    if (!found.length) return [];
    const shown = await this.project(['log', '--no-walk=unsorted', '--format=%h %s', ...found.slice(0, 10)]);
    return [...lines(shown.out), ...(found.length > 10 ? [`and ${found.length - 10} more`] : [])];
  }

  /** What was committed in a copy and did not come with the project, and which of it is on its way in. */
  private async madeIn(name: CopyName, program: readonly string[]): Promise<{ all: string[]; program: string[] }> {
    const ref = await this.inCopy(name, ['rev-parse', '-q', '--verify', 'refs/iterate/main']);
    if (!ref) return { all: [], program: [] };
    const all = lines(
      (await this.git(name, ['rev-list', `--max-count=${MAX_OWN_COMMITS}`, '--all', '--reflog', '--not', 'refs/iterate/main'])).out
    );
    const ours: string[] = [];
    for (const commit of program) {
      const some = await this.inCopy(name, ['rev-list', commit, '--not', 'refs/iterate/main']);
      ours.push(...lines(some ?? ''));
    }
    return { all, program: ours };
  }

  /** git in a copy that may not be there: undefined for no answer. */
  private async inCopy(name: AnyCopy, args: readonly string[]): Promise<string | undefined> {
    const r = await this.git(name, args, { codes: [0, 1, 128, NOT_OWN] });
    return r.code === 0 ? r.out : undefined;
  }

  /** Commit → patch-id, in a copy or (undefined) in the project. */
  private async patches(name: CopyName | undefined, commits: readonly string[]): Promise<Map<string, string>> {
    if (!commits.length) return new Map();
    const gitDir = name ? `${this.dir(name)}/.git` : (await this.project(['rev-parse', '--absolute-git-dir'])).out.trim();
    const out = await this.sh(
      'git --git-dir="$1" -c core.hooksPath=/dev/null diff-tree --stdin --root -r -p -U3 --no-renames --no-ext-diff --no-textconv | git patch-id --stable',
      [gitDir],
      { stdin: `${commits.join('\n')}\n`, timeoutMs: NET_MS, what: 'the new commits could not be compared', ...(name ? { copy: name } : {}) }
    );
    return new Map(lines(out).map((l) => l.split(/\s+/)).flatMap(([patch, sha]) => (patch && sha ? [[sha, patch] as const] : [])));
  }

  // ── the main agent's copy ──

  /** The gateway's copy on the project's latest commit, for the main agent to read. */
  async showMain(main: string, setup: string | undefined, signal: AbortSignal): Promise<void> {
    await this.open('main', main);
    if (await this.stands(main, setup)) return;
    this.warn(await this.dependencies('main', main, setup, signal, this.o.project.branch), 'main');
  }

  private warn(failed: CheckRun | undefined, name: CopyName): void {
    if (failed) console.warn(`[iterate] ${this.o.id}: ${failed.command} failed in ${this.dir(name)}: ${failed.output.slice(-500)}`);
  }

  /** The pages beside the copies: what an agent changed in them is written over. */
  async writePage(name: string, text: string): Promise<void> {
    await this.o.ws.writeFile(this.file(name), Buffer.from(text, 'utf8'), { force: true });
  }

  /** The main agent's page, which the person edits too. */
  async statusPage(max = STATUS_BYTES): Promise<StatusPage> {
    const file = this.file('status.md');
    const { exists, mtimeMs, size } = await this.o.ws.stat(file);
    if (!exists) return { text: '', version: { missing: true } };
    const parts: Uint8Array[] = [];
    for await (const piece of this.o.ws.readPieces(file, max)) parts.push(piece);
    const bytes = Buffer.concat(parts);
    const cut = size !== undefined && size > bytes.length;
    return {
      text: bytes.toString('utf8'),
      version: { mtimeMs, size, ...(cut ? {} : { sha256: createHash('sha256').update(bytes).digest('hex') }) },
      ...(cut ? { cut } : {}),
    };
  }

  /** The one way the status page is written, by either of them: over the version they read, and no other (security invariant 9). */
  async writeStatusPage(text: string, expect: WorkspaceWriteExpect): Promise<void> {
    await this.makeHome();
    await this.o.ws.writeFile(this.file('status.md'), Buffer.from(text, 'utf8'), expect);
  }

  // ── a job ──

  branchOf(n: number): string {
    return `iterate-${n}`;
  }

  /** `work` on a branch for this job: from the latest commit, or for one taken back from the shelf at its own. */
  async prepare(item: IterateItem, main: string, setup: string | undefined, signal: AbortSignal): Promise<void> {
    await this.tellStrays('work');
    await this.open('work', main);
    await this.mended('work', () => this.git('work', ['update-ref', `refs/heads/${this.o.project.branch}`, main]));
    const start = item.rework && item.commit ? item.commit : main;
    // One that is taken back may have broken it: that is for the worker to see to.
    this.warn(await this.equip('work', start, main, setup, signal, this.branchOf(item.n)), 'work');
  }

  /** The latest commit into `work`, as the project's branch, without moving what is checked out. */
  private async newMainInWork(main: string): Promise<void> {
    await this.takeMain('work', main);
    const { branch } = this.o.project;
    const on = (await this.git('work', ['symbolic-ref', '-q', '--short', 'HEAD'], { codes: [0, 1] })).out.trim();
    if (on === branch) await this.git('work', ['checkout', '-q', '--detach']);
    await this.git('work', ['branch', '-q', '-f', '--no-track', branch, 'refs/iterate/main']);
  }

  async work(item: IterateItem): Promise<WorkState> {
    // On a branch without a commit it has committed nothing.
    const head = (await this.git('work', ['rev-parse', '-q', '--verify', 'HEAD'], { codes: [0, 1] })).out.trim() || (item.base ?? '');
    const status = await this.git('work', ['status', '--porcelain', '-z', '--untracked-files=normal']);
    const dirty = nulls(status.out).filter((e) => /^.. /.test(e)).map((e) => e.slice(3));
    return { head, dirty, files: item.base ? await this.changed('work', item.base, head) : [] };
  }

  /** Both names of a file that was moved: one that left the code for the documentation is not documentation. */
  private async changed(name: CopyName, base: string, commit: string): Promise<string[]> {
    const from = await this.fork(name, base, commit);
    return nulls((await this.git(name, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', from, commit])).out);
  }

  /** Where `commit` left `base`; `base` itself when they share nothing. */
  private async fork(name: CopyName, base: string, commit: string): Promise<string> {
    return (await this.git(name, ['merge-base', base, commit], { codes: [0, 1] })).out.trim() || base;
  }

  /** `check` at exactly the commit under check, and its evidence directory empty. What changed, and the project's rule files. */
  async check(item: IterateItem, main: string, setup: string | undefined, signal: AbortSignal): Promise<{ change: string; rules: string[] }> {
    const commit = item.commit ?? '';
    await this.tellStrays('check');
    await this.open('check', main);
    // Kept there too: a job can wait on the shelf for weeks, and `work` is the worker's to do as it likes with.
    // Nothing else is touched there, the main agent may be reading it.
    await this.ensure('main', main);
    await this.mended('main', async () => {
      await this.bring('main', commit);
      await this.git('main', ['update-ref', `refs/iterate/item/${item.n}`, commit]);
    });
    this.warn(await this.equip('check', commit, main, setup, signal), 'check');
    const at = (await this.git('check', ['rev-parse', 'HEAD'])).out.trim();
    if (at !== commit) throw new Error(`${this.dir('check')} is at ${at}, not at ${commit}`);
    await this.clear([this.file('evidence')]);
    await this.sh('mkdir -p "$1"', [this.evidenceDir(item.n, item.checks)], { what: 'the evidence directory could not be made' });
    const from = await this.fork('check', item.base ?? 'refs/iterate/main', commit);
    const log = (await this.git('check', ['log', '--oneline', '--max-count=50', `${from}..${commit}`])).out.trim();
    const stat = (await this.git('check', ['diff', '--stat=120', '--no-ext-diff', from, commit])).out.trimEnd();
    return { change: `${log}\n\n${stat}`.slice(0, 8_000), rules: await this.rules('check') };
  }

  /** Files at the project's root that hold its rules; one that is a link to another is named once. */
  async rules(name: CopyName): Promise<string[]> {
    const tree = lines((await this.git(name, ['ls-tree', 'HEAD', '--', ...RULE_FILES])).out);
    return tree.flatMap((l) => (/^100/.test(l) ? [l.replace(/^.*?\t/, '')] : []));
  }

  /** What the project's agents go by as of `commit`: which files, and every line of theirs that may name a document, with the one before it. A link counts for what it leads to. */
  private async agentRules(commit: string): Promise<AgentRules> {
    const gitDir = `${this.dir('main')}/.git`;
    const like = '(/|\t)(\\.[^/]+/.*|(AGENTS|CLAUDE|GEMINI|QWEN|CODEBUDDY|CONTRIBUTING|SKILL)[^/]*)\\.mdc?$';
    const list = 'all=$(git --git-dir="$1" -c core.quotePath=false ls-tree -r "$2") || exit 1; printf "%s\\n" "$all" | grep -iE "$3"; true';
    const entries = lines(await this.sh(list, [gitDir, commit, like], { what: 'the rules of the project\'s agents could not be listed', timeoutMs: NET_MS, copy: 'main' }))
      .map((l) => ({ blob: l.split(/\s/)[2] ?? '', file: l.slice(l.indexOf('\t') + 1) }))
      .filter((e) => agentFile(e.file));
    if (!entries.length) return { files: [], text: '' };
    const read = 'all=$(git --git-dir="$1" cat-file --batch) || exit 1; printf "%s\\n" "$all" | grep -aiE -B1 "\\.(md|markdown|rst|adoc)|[/{*]"; true';
    const text = await this.sh(read, [gitDir], { stdin: `${entries.map((e) => e.blob).join('\n')}\n`, what: 'the rules of the project\'s agents could not be read', timeoutMs: NET_MS, copy: 'main' });
    return { files: entries.map((e) => e.file), text };
  }

  /** `commit` into a copy, from whichever other one has it. */
  private async bring(name: CopyName, commit: string): Promise<void> {
    if (await this.has(name, commit)) return;
    for (const from of COPIES) {
      if (from === name || !(await this.has(from, commit))) continue;
      await this.git(name, ['fetch', '-q', ...FETCH, this.dir(from), `+${commit}:refs/iterate/brought`], { timeoutMs: NET_MS });
      return;
    }
    throw new Error(`commit ${commit.slice(0, 9)} is in none of the copies any more`);
  }

  // ── merging ──

  /**
   * A checked job onto the project's latest commit, through its checks, and in when it may be. Safe
   * to do again from the start: a commit that is already in is found there and left alone.
   */
  async merge(item: IterateItem, o: MergeOptions): Promise<MergeResult> {
    if (o.onHand) {
      const work = await this.work(item);
      if (work.head !== item.commit) return { kind: 'moved', head: work.head, files: work.files };
    }
    for (let i = 0; i < PUSH_TRIES; i++) {
      const main = await o.sync();
      await this.open('main', main);
      let r: MergeResult | undefined;
      try {
        r = await this.mergeOnce(item, main, o);
      } finally {
        // The main agent reads this copy: not half a merge, and not a job that is not in.
        const show = r?.kind === 'landed' ? r.sha : main;
        const put = async (): Promise<void> => {
          if (!(await this.stands(show, o.setup))) await this.place('main', show, this.o.project.branch);
        };
        if (!o.signal.aborted) await put().catch((e: Error) => console.warn(`[iterate] ${this.o.id}: ${e.message}`));
      }
      if (r) return r;
    }
    return this.blocked('moving');
  }

  /** One try against `main`; undefined when the project's branch moved on before it was in. */
  private async mergeOnce(item: IterateItem, main: string, o: MergeOptions): Promise<MergeResult | undefined> {
    const commit = item.commit ?? '';
    await this.place('main', main);
    await this.mended('main', () => this.bring('main', commit));
    if ((await this.git('main', ['merge-base', '--is-ancestor', commit, main], { codes: [0, 1] })).code === 0) {
      return { kind: 'landed', sha: await this.mergeOf(commit, main) };
    }
    const conflict = await this.mergeHere(commit);
    if (conflict) {
      if (o.onHand) await this.newMainInWork(main);
      return { kind: 'conflict', main, files: conflict };
    }
    const sha = (await this.git('main', ['rev-parse', 'HEAD'])).out.trim();
    await this.git('main', ['update-ref', 'refs/iterate/landing', sha]);
    const files = await this.changed('main', main, sha);
    const { broken, old } = await this.judge(main, sha, o);
    if (broken.length) {
      if (o.onHand) await this.newMainInWork(main);
      return { kind: 'broken', main, output: broken.map((c) => `$ ${c.command}\n${c.output}`).join('\n\n') };
    }
    const extra = old.length ? { old } : {};
    const failing = old.length > 0;
    if (!o.lands(files, { failing }) || !o.lands(files, { failing, rules: await this.agentRules(sha) })) return { kind: 'ready', ...extra };
    if (!o.wanted() || o.signal.aborted) throw new CalledOff();
    const out = await this.land(sha);
    if (out.kind === 'moved') return undefined;
    return out.kind === 'landed' ? { kind: 'landed', sha, ...extra } : { kind: 'blocked', note: out.note };
  }

  /** Merge `commit` onto what is there, with no branch checked out; the files that collide, when they do. */
  private async mergeHere(commit: string): Promise<string[] | undefined> {
    const title = (await this.git('main', ['log', '-1', '--format=%s', commit])).out.trim();
    const flags = ['commit.gpgsign=false', 'rerere.enabled=false', 'merge.verifySignatures=false'].flatMap((c) => ['-c', c]);
    const args = ['merge', '--no-ff', '--no-edit', '--no-verify', '--no-stat', '--no-autostash', '-q', '-m', `Merge: ${title}`, commit];
    const r = await this.git('main', [...flags, ...args], { codes: [0, 1, 128], timeoutMs: COPY_MS });
    if (r.code === 0) return undefined;
    const files = nulls((await this.git('main', ['diff', '--name-only', '--diff-filter=U', '-z'])).out);
    if (!files.length) throw new GitError('merge', r.code, r.err.trim() || r.out.trim());
    await this.git('main', ['merge', '--abort']);
    return files;
  }

  /** The merge that brought `commit` in. */
  private async mergeOf(commit: string, main: string): Promise<string> {
    const way = await this.git('main', ['rev-list', '--first-parent', '--ancestry-path', `${commit}..${main}`]);
    return lines(way.out).at(-1) ?? main;
  }

  /**
   * The project's checks on the merged result, and the ones that failed there once more without it: now, never
   * by what they said some time ago. They say something about the machine too, and that is not the same for ever.
   */
  private async judge(main: string, merged: string, o: MergeOptions): Promise<{ broken: CheckRun[]; old: string[] }> {
    const after = await this.checkAt(merged, main, o.checks, o);
    if ('setup' in after) return { broken: [after.setup], old: [] };
    const failed = after.runs.filter((c) => !c.ok).map((c) => c.command);
    if (!failed.length) return { broken: [], old: [] };
    const before = await this.checksWithout(main, failed, o);
    // Once more: a check that only fails now and then is no excuse for the job.
    const old = before.filter((c) => !c.ok && failed.includes(c.command)).map((c) => c.command);
    return judgeChecks(after.runs, old.length ? await this.checksWithout(main, old, o) : before);
  }

  /** These, and all that stand before them: what one leaves behind, the next may need, and would fail without. */
  private async checksWithout(main: string, commands: readonly string[], o: MergeOptions): Promise<CheckRun[]> {
    const last = Math.max(...commands.map((c) => o.checks.lastIndexOf(c)));
    const before = await this.checkAt(main, main, o.checks.slice(0, last + 1), o);
    return 'setup' in before ? [] : before.runs;
  }

  private async checkAt(at: string, main: string, commands: readonly string[], o: MergeOptions): Promise<{ runs: CheckRun[] } | { setup: CheckRun }> {
    if (!commands.length) return { runs: [] };
    const setup = await this.equip('main', at, main, o.setup, o.signal);
    if (setup) return { setup };
    const runs: CheckRun[] = [];
    for (const command of commands) {
      const r = await this.bash(command, 'main', o.signal);
      const ok = r.exitCode === 0 && !r.timedOut;
      runs.push({ command, ok, output: ok ? '' : outputOf(r) });
    }
    return { runs };
  }

  /**
   * The person's command for once work is in: in the copy that is merged in, at the commit they took, with its
   * dependencies. Whatever is thrown before `begins` was asked, the command did not run.
   */
  async after(sha: string, o: AfterOptions): Promise<CheckRun> {
    const { branch } = this.o.project;
    await this.open(AFTER_IN, o.main);
    const failed = await this.dependencies(AFTER_IN, sha, o.setup, o.signal, branch);
    if (failed) throw new Error(`${failed.command}\n${failed.output}`);
    try {
      const command = o.begins();
      const r = await this.bash(command, AFTER_IN, o.signal, o.env);
      const ok = r.exitCode === 0 && !r.timedOut;
      const how = r.timedOut || !r.tail.trim() ? '' : `${endOf(r)}\n`;
      return { command, ok, output: ok ? '' : `${how}${outputOf(r)}` };
    } finally {
      // As after a merge: the main agent reads there, and what the command left lying about is not the project.
      const back = async (): Promise<void> => {
        if (!(await this.stands(o.main, o.setup))) await this.place(AFTER_IN, o.main, branch);
      };
      if (!o.signal.aborted) await back().catch((e: Error) => console.warn(`[iterate] ${this.o.id}: ${e.message}`));
    }
  }

  /** The run of it that an earlier gateway process began, until that is over, for `ms` at most. Whatever is done in the copy before that would end it in the middle. */
  async afterLeft(ms: number, signal: AbortSignal): Promise<void> {
    const record = this.recordOf(AFTER_IN);
    if (record) await unfinishedOver(record, ms, signal);
    if (signal.aborted) throw new CalledOff();
    await this.endCommand(AFTER_IN);
  }

  // ── landing ──

  private async land(sha: string): Promise<{ kind: 'landed' } | { kind: 'moved' } | { kind: 'blocked'; note: string }> {
    const { remote, branch } = this.o.project;
    if (remote) return this.push(sha, remote, branch);
    const at = await this.checkedOutAt(branch);
    if (at) return this.forwardTree(at, sha, branch);
    // Refused by git itself when the branch is checked out after all, or is not behind; with -q it would not say which.
    const r = await this.project(['fetch', '--no-progress', ...FETCH, this.dir('main'), `refs/iterate/landing:refs/heads/${branch}`], { codes: [0, 1, 128] });
    if (r.code === 0) return { kind: 'landed' };
    return /non-fast-forward/.test(r.err) ? { kind: 'moved' } : this.blocked('forward', { why: r.err.trim() });
  }

  /** By the person's own remote and credentials, and never by force: what the remote does not take, it does not get. */
  private async push(sha: string, remote: string, branch: string): Promise<{ kind: 'landed' } | { kind: 'moved' } | { kind: 'blocked'; note: string }> {
    await this.project(['fetch', '-q', ...FETCH, this.dir('main'), `+refs/iterate/landing:${this.base}/landing`]);
    const there = (await this.project(['rev-parse', `${this.base}/landing`])).out.trim();
    if (there !== sha) throw new Error(`the merge to push is ${there}, not ${sha}`);
    const args = ['push', '--porcelain', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', remote, `${this.base}/landing:refs/heads/${branch}`];
    const r = await this.project(args, { net: true, codes: [0, 1, 128] });
    if (r.code === 0) return { kind: 'landed' };
    const refused = /^!\t.*?\t(.*)$/m.exec(r.out)?.[1];
    // No answer about the branch: the remote was not reached, and this is tried again.
    if (refused === undefined) throw new GitError('push', r.code, r.err.trim());
    if (/^\[rejected\]|cannot lock ref|failed to update ref|stale info/.test(refused)) return { kind: 'moved' };
    const said = lines(r.err).filter((l) => l.startsWith('remote:')).join('\n');
    return this.blocked('refused', { remote, why: [refused, said].filter(Boolean).join('\n') });
  }

  /** The working tree that has the branch checked out, if one has. */
  private async checkedOutAt(branch: string): Promise<string | undefined> {
    const trees = (await this.project(['worktree', 'list', '--porcelain'])).out.split('\n\n');
    const tree = trees.find((t) => lines(t).includes(`branch refs/heads/${branch}`));
    return tree ? /^worktree (.+)$/m.exec(tree)?.[1] : undefined;
  }

  /**
   * Forward the branch where the person has it checked out: only over a tree without changes, and only
   * forward. git takes ignored files for worthless and writes over them (a `.env`) unless told not to.
   */
  private async forwardTree(dir: string, sha: string, branch: string): Promise<{ kind: 'landed' } | { kind: 'moved' } | { kind: 'blocked'; note: string }> {
    const { ws } = this.o;
    if (!(await ws.stat(dir)).dir) return this.blocked('gone', { dir });
    const status = await gitIn(ws, dir, ['status', '--porcelain', '--untracked-files=no']);
    if (status.out.trim()) return this.blocked('dirty', { dir });
    await this.project(['fetch', '-q', ...FETCH, this.dir('main'), `+refs/iterate/landing:${this.base}/landing`]);
    const r = await gitIn(ws, dir, ['merge', '-q', '--ff-only', '--no-overwrite-ignore', '--no-verify', '--no-stat', '--no-autostash', `${this.base}/landing`], { codes: [0, 1, 128], timeoutMs: COPY_MS });
    const at = (await this.project(['rev-parse', `refs/heads/${branch}`])).out.trim();
    if (r.code === 0 && at === sha) return { kind: 'landed' };
    if (/fast-forward/i.test(r.err)) return { kind: 'moved' };
    return this.blocked('forward', { why: r.err.trim() });
  }

  // ── the end ──

  /**
   * The copies and pages on the project's machine, and the refs in the project. What could not be deleted is
   * the answer, not a reason to keep the rest: a project that is gone, or a file that is another user's, stays so.
   */
  async remove(): Promise<string | undefined> {
    const { home, project } = this.o;
    if (!/\/\.fleetherd\/iterate\/[a-z0-9]{6}$/.test(home)) throw new Error(`refusing to delete ${home}`);
    const tried = (e: Error): void => console.warn(`[iterate] ${this.o.id}: while it was deleted: ${e.message}`);
    for (const name of COPIES) {
      const there = (await this.o.ws.stat(this.dir(name))).exists;
      await (there ? this.settle(name) : this.endCommand(name)).catch(tried);
      await this.tellStrays(name);
    }
    const left = lines(await this.sh(DELETE, [home, ...(await this.snapshots())], { what: `${home} could not be deleted`, timeoutMs: COPY_MS }));
    if ((await this.o.ws.stat(project.dir)).dir) await this.removeRefs().catch(tried);
    return left.length ? left.join('\n') : undefined;
  }

  /** What the page's turn changes keep of each copy, by where git says it is; one that leads out of `home` is somebody else's. */
  private async snapshots(): Promise<string[]> {
    const { home } = this.o;
    const at = lines(
      await this.sh('for d; do (cd "$d" 2>/dev/null && pwd -P) || :; done', [home, ...COPIES.map((n) => this.dir(n))], { what: 'the copies could not be looked at' })
    );
    const base = home.replace(/\/\.fleetherd\/iterate\/[a-z0-9]{6}$/, '');
    return at.slice(1).filter((top) => top.startsWith(`${at[0]}/`)).map((top) => snapshotDirOf(base, top));
  }

  private async removeRefs(): Promise<void> {
    const refs = lines((await this.project(['for-each-ref', '--format=%(refname)', `${this.base}/`], { codes: [0, 128] })).out);
    if (refs.length) await this.project(['update-ref', '--stdin'], { stdin: refs.map((r) => `delete ${r}\n`).join('') });
  }
}

/** Only the refs named: no tags, no pruning, no FETCH_HEAD, whatever the person's configuration adds. */
const FETCH = ['--no-tags', '--no-write-fetch-head', '--no-prune', '--no-prune-tags', '--no-recurse-submodules'];

const shownAs = (at: string, setup: string | undefined): string => `${at}\0${setup ?? ''}`;

function outputOf(r: BashRunResult): string {
  const tail = scrub(r.tail.trim()).slice(-CHECK_TAIL);
  return r.timedOut ? `(stopped after ${COMMAND_MS / 60_000} minutes)\n${tail}` : tail || endOf(r);
}

const endOf = (r: BashRunResult): string => (r.exitCode === null ? 'ended by a signal' : `exit ${r.exitCode}`);
