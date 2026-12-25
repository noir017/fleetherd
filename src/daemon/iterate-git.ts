import { createHash } from 'node:crypto';
import path from 'node:path';
import { secrets } from '../config/redact.js';
import type { IterateItem, IterateProject } from '../core/iterate.js';
import { agentFile, foreignCommits, judgeChecks, type AgentRules, type CheckRun, type Merged } from '../core/iterate-merging.js';
import type { MergeResult } from '../core/iterate-reduce.js';
import type { Locale } from '../core/i18n/index.js';
import { tIterate, type IterateMessageKey } from '../core/i18n/iterate.js';
import type { RemoteHost } from '../remote/host.js';
import { CalledOff, unlessCalledOff } from './iterate-gateway.js';
import { COPY_MS, CopyError, FETCH, GIT_LOCATION, GitError, gitIn, inTurn, IterateRepo, lines, NET_MS, scrub, type GitOpts, type Out } from './iterate-repo.js';
import { findStrays } from './iterate-strays.js';
import { begins, COPY_DEPS, copyDir, COPY_DIRS, DELETE, DROP, EMPTY, INSTALLED, LEAVE, STILL, type CopyName } from './iterate-tree.js';
import { commandEnv, endUnfinished, runBashCommand, runRemoteBashCommand, unfinishedOver, type BashRunResult } from './shell-run.js';
import { snapshotDirOf } from './turn-changes.js';
import type { Workspace, WorkspaceWriteExpect } from './workspace.js';

export { CalledOff } from './iterate-gateway.js';
export { GitError, scrub } from './iterate-repo.js';
export type { CopyName } from './iterate-tree.js';

/**
 * The git of an iteration (iterate-service.ts), on whichever machine the project is.
 *
 * ── What it may touch ─────────────────────────────────────────────────────────────────────────
 * The person's repository is read, and written in three places only: refs of its own
 * (`refs/iterate/<id>/`, where also is what passed its check and waits), the branch on the remote, and —
 * where there is no remote — that branch in the repository, forward only and never over somebody's changes.
 * Everything else happens in one repository without a remote under `home`, and in working trees of it
 * (iterate-repo.ts): `main` for the main agent to read, `merge` for the gateway alone to merge and check in, and
 * for each line of jobs `work` and `check`.
 */

/** Where the person's command for once work is in runs. */
const AFTER_IN: CopyName = 'merge';
export const COMMAND_MS = 30 * 60_000;
/** Times the project's branch may move between the merge and the push before the job goes to the shelf. */
const PUSH_TRIES = 3;
const MAX_NEW_COMMITS = 1_000;
const CHECK_TAIL = 3_000;
/** Of what is left running, in the log: that many at a time, and that much of each command line. */
const LEFT_LINES = 10;
const COMMAND_CHARS = 120;
/** Of a commit that got in the way of a job. */
const SUBJECT_CHARS = 100;
const STATUS_BYTES = 64 * 1024;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'CODEBUDDY.md', 'CONTRIBUTING.md'];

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

const SECRET_OPTION = /((?:bearer|token|secret|passw(?:or)?d|api-?key)[\w-]*[\s:=]+)\S+/gi;
/** Masked before it is cut: nothing would know half of a secret for one. */
function commandOf(p: { name: string; command: string }): string {
  const text = scrub(secrets.redact(p.command || p.name)).replace(SECRET_OPTION, '$1***').replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return text.length > COMMAND_CHARS ? `${text.slice(0, COMMAND_CHARS - 1)}…` : text;
}

/** Why a result is not in the person's repository; `lost`: nobody has it. */
class Unkept extends CopyError {
  constructor(text: string, own?: true, readonly lost?: true) {
    super(text, own);
  }
}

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
  /** Rooted at the project's directory, and of this gateway process alone (`oneGateway`). */
  ws: Workspace;
  project: IterateProject;
  /** Its latest commit as it is on record: what an earlier gateway process saw last. */
  main?: string;
  home: string;
  run: RunCommand;
  locale: () => Locale;
  /** The jobs on the list, for each that has come to its check its commit, and for one that is there now which check that is. */
  jobs?: () => ReadonlyArray<{ n: number; commit?: string; check?: number }>;
  /** A turn is under way in one of the copies, or something else of an agent's. */
  atWork?: () => boolean;
  /** A copy was put aside and another is in its place: whatever works in it is in a directory that is gone. */
  replaced?: (name: CopyName, line: number) => void;
  /** The main agent's copy is none until it is shown the project again. */
  adrift?: () => void;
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

/** Of the project's other iterations: the merges the gateway made for them, and the commits of the jobs it is merging now. */
export interface Beside {
  merges: readonly string[];
  jobs: readonly string[];
}

export interface MergeOptions {
  /** Whether it goes in once it merges and passes; asked with the files the merge really changes, and once more with what the project's agents go by. */
  lands(files: string[], merged: Merged): boolean;
  setup?: string;
  checks: readonly string[];
  /** The job on hand, whose worker's copy must still be at the checked commit and is given a new main to work on. */
  onHand: boolean;
  /** Of the job on hand: whose copy that is. */
  line?: number;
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
  /** The project's latest commit: what the repository is made anew on, should it have to be. */
  main: string;
  signal: AbortSignal;
}

export class IterateCopies {
  /** What was left running and is in the log already, by its number and when it began. */
  private readonly toldLeft = new Set<string>();
  /** The results that could not be kept and are in the log already. */
  private readonly toldUnkept = new Set<string>();
  /** The project's latest commit as it was last given: what a repository is made anew on. */
  private latest: string;
  /** The commit and the setup command `main` was last put at and got through; none while it is anything else. */
  private shown?: string;
  private seq = 0;
  private readonly repo: IterateRepo;
  private readonly saving = inTurn();

  constructor(private readonly o: CopiesOptions) {
    this.latest = o.main ?? '';
    const replaced = (copy: string): void => {
      const [, name, line] = /^([a-z]+)(?:-(\d))?$/.exec(copy) ?? [];
      o.replaced?.(name as CopyName, Number(line ?? 1));
    };
    this.repo = new IterateRepo({ ...o, replaced }, () => this.beforeMoving());
  }

  dir(name: CopyName, line = 1): string {
    return this.file(copyDir(name, line));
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

  private blocked(why: 'moving' | 'dirty' | 'gone' | 'forward' | 'refused' | 'unkept' | 'empty', params: Record<string, string> = {}): { kind: 'blocked'; note: string } {
    return { kind: 'blocked', note: scrub(tIterate(this.o.locale(), `blocked.${why}`, { main: this.o.project.branch, ...params })) };
  }

  // ── running things ──

  private project(args: readonly string[], o: GitOpts = {}): Promise<Out> {
    return this.repo.project(args, o);
  }

  private git(copy: string, args: readonly string[], o: GitOpts = {}): Promise<Out> {
    return this.repo.git(copy, args, o);
  }

  private async bash(command: string, name: string, signal: AbortSignal, env: Record<string, string> = {}): Promise<BashRunResult> {
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}-${++this.seq}`;
    const r = await this.o.run({ command, cwd: this.file(name), stamp, signal, env, record: this.recordOf(name) });
    if (signal.aborted) throw new CalledOff();
    // Cut off by the machine, not by us: that says nothing about the project.
    if (r.aborted) throw new Error('a command was cut off before it finished');
    if (r.spawnError) throw new Error(`a command could not be started: ${r.spawnError}`);
    return r;
  }

  /** On the gateway's machine only: a host's helper ends what it ran for a gateway that is gone (remote/daemon.go resetAll). */
  private recordOf(name: string): string | undefined {
    return this.o.ws.host === 'local' ? `${this.file(name)}.run` : undefined;
  }

  /** A command that an earlier gateway process did not see the end of. */
  private async endCommand(name: string): Promise<void> {
    const record = this.recordOf(name);
    if (record) await endUnfinished(record);
  }

  /** Say in the log what an agent left running in its copy. None of it is ended (iterate-strays.ts), and a look that fails stops nothing. */
  async tellStrays(name: CopyName, line = 1): Promise<void> {
    await this.tellStraysIn(this.dir(name, line));
  }

  private async tellStraysIn(dir: string): Promise<void> {
    try {
      const news = (await findStrays(this.o.ws, dir, this.repo.clean())).filter((p) => !this.toldLeft.has(`${p.pid}:${p.start}`));
      for (const p of news) this.toldLeft.add(`${p.pid}:${p.start}`);
      for (const p of news.slice(0, LEFT_LINES)) console.log(`[iterate] ${this.o.id}: ${p.name} (${p.pid}) was left running in ${dir}: ${commandOf(p)}`);
      if (news.length > LEFT_LINES) console.log(`[iterate] ${this.o.id}: ${news.length - LEFT_LINES} more were left running in ${dir}`);
    } catch (e) {
      if (e instanceof CalledOff) throw e;
      console.warn(`[iterate] ${this.o.id}: what was left running in ${dir} could not be looked for: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * The project's latest commit as far as is known, given one that was the latest when it was asked for. With several lines
   * another may have been told of a later one meanwhile, and what all of them share is not to go back.
   */
  private async newest(main: string): Promise<string> {
    if (this.latest && this.latest !== main && (await this.project(['merge-base', '--is-ancestor', main, this.latest], { codes: [0, 1, 128] })).code === 0) return this.latest;
    this.latest = main;
    return main;
  }

  // ── putting them at a commit ──

  /**
   * The copy at a commit, and nothing else in it: what is checked, by a command or an agent, must not depend
   * on what the copy was used for before. Everything goes, what was installed too: whether that is still what
   * this commit's would be, nothing but installing it says. With `branch`, that branch is moved there and checked out.
   */
  private place(name: string, at: string, branch?: string): Promise<void> {
    return this.repo.mended(this.latest, async () => {
      if (name === 'main') this.shown = undefined;
      await this.endCommand(name);
      await this.repo.settle(name);
      await this.bring(at);
      await this.repo.take(name, at, branch);
    });
  }

  /**
   * Whether `main` was last put at this commit, with what this setup installs. Then the commit's files are put right
   * and the rest stays, for its agent only reads there. What is judged is put there by `place`, always.
   */
  private async stands(at: string, setup: string | undefined): Promise<boolean> {
    if (this.shown !== shownAs(at, setup)) return false;
    try {
      await this.repo.settle('main');
      await this.repo.sh(STILL, [], { what: `${this.dir('main')} could not be put right`, timeoutMs: COPY_MS, copy: 'main' });
      await this.git('main', ['checkout', '-q', '-f', '--detach', at], { timeoutMs: COPY_MS });
      await this.git('main', ['clean', '-q', '-ffd'], { timeoutMs: COPY_MS });
      return true;
    } catch (e) {
      if (!(e instanceof CopyError) || !e.own) throw e;
      return false;
    }
  }

  /**
   * A copy at a commit, with its dependencies. The setup command when it fails for that commit, which it only
   * does when it works on the project's latest one now, and then fails here once more: a network or a registry
   * that is away is the machine's trouble, whatever that commit had installed an hour ago.
   */
  private async equip(name: string, at: string, main: string, setup: string | undefined, signal: AbortSignal, branch?: string): Promise<CheckRun | undefined> {
    const failed = await this.dependencies(name, at, setup, signal, branch);
    if (!failed) return undefined;
    const without = at === main ? failed : await this.dependencies(name, main, setup, signal);
    if (without) throw new Error(`the setup command failed on the project's latest commit: ${without.output}`);
    return this.dependencies(name, at, setup, signal, branch);
  }

  /** The same, done once: by the setup command when there is one, else a copy of the project's own `node_modules`. The command when it failed. */
  private async dependencies(name: string, at: string, setup: string | undefined, signal: AbortSignal, branch?: string): Promise<CheckRun | undefined> {
    await this.place(name, at, branch);
    if (setup) {
      const r = await this.bash(setup, name, signal);
      if (r.exitCode !== 0 || r.timedOut) return { command: setup, ok: false, output: outputOf(r) };
    } else {
      const theirs = path.posix.join(this.o.project.dir, 'node_modules');
      if ((await this.o.ws.stat(theirs)).dir) {
        const r = await this.bash(COPY_DEPS, name, signal, { FROM: theirs, TO: `${this.file(name)}/node_modules` });
        if (r.exitCode !== 0 || r.timedOut) throw new Error(`node_modules could not be copied: ${outputOf(r)}`);
      }
    }
    const what = `what was installed in ${this.file(name)} could not be told from the commit`;
    await this.repo.shared(() => this.repo.sh(INSTALLED, [name, begins(name) ? '1' : '0'], { what, timeoutMs: COPY_MS, copy: name }));
    if (name === 'main') this.shown = shownAs(at, setup);
    return undefined;
  }

  /** The job a copy was used for is over, and the next may be long in coming: what was installed in it takes most of its room. */
  async leave(name: CopyName, line = 1): Promise<void> {
    const copy = copyDir(name, line);
    if (await this.repo.stands(copy)) await this.trim(LEAVE, copy);
  }

  private async trim(script: string, copy: string): Promise<void> {
    const what = `${this.file(copy)} could not be cleared`;
    await this.repo.sh(script, [], { what, timeoutMs: COPY_MS, copy }).catch(unlessCalledOff((e) => this.repo.warn(e.message)));
  }

  // ── what passed its check ──

  /** The clones of an older version are about to be replaced: nothing goes on in them, and what they alone have for the person is safe. */
  private async beforeMoving(): Promise<void> {
    for (const copy of COPY_DIRS) await this.endCommand(copy);
    for (const [n, { message, lost }] of await this.saveResults()) if (!lost) throw new Error(`job ${n} could not be kept in ${this.o.project.dir}: ${message}`);
  }

  /**
   * Has the commit of every job from its check on in a ref of its own in the person's repository, and none of one
   * that is off the list. It is what is left when all of this directory is gone, and whoever checks a job has their hands
   * on it. Asked at each look at the project, so that a gateway that went away before it got to that is made up for. The
   * answer is what could not be kept, by job.
   */
  async keepResults(): Promise<Map<number, string>> {
    let kept = await this.saveResults();
    const own = (): Unkept | undefined => [...kept.values()].find((e) => e.own);
    if (own() && this.latest) {
      const again = async (): Promise<void> => {
        kept = await this.saveResults();
        const e = own();
        if (e) throw e;
      };
      await this.repo.mended(this.latest, again).catch(unlessCalledOff((e) => this.repo.warn(e.message)));
    }
    for (const [n, { message, lost }] of kept) this.tellUnkept(n, `job ${n} ${lost ? message : `could not be kept in ${this.o.project.dir}: ${message}`}`);
    return new Map([...kept].map(([n, e]) => [n, e.message]));
  }

  private saveResults(): Promise<Map<number, Unkept>> {
    return this.saving(async () => {
      const failed = new Map<number, Unkept>();
      const jobs = this.o.jobs?.() ?? [];
      const at = `${this.base}/job/`;
      const there = new Map(lines((await this.project(['for-each-ref', '--format=%(refname) %(objectname)', at])).out).map((l) => [l.slice(at.length).split(' ')[0]!, l.split(' ')[1]!]));
      for (const { n, commit } of jobs) {
        if (commit === undefined || there.get(String(n)) === commit) continue;
        const e = await this.saveResult(commit, `${at}${n}`);
        if (e) failed.set(n, e);
      }
      const over = [...there.keys()].filter((n) => !jobs.some((j) => String(j.n) === n));
      if (over.length) await this.project(['update-ref', '--stdin'], { stdin: over.map((n) => `delete ${at}${n}\n`).join('') });
      return failed;
    });
  }

  private async saveResult(commit: string, ref: string): Promise<Unkept | undefined> {
    const from = await this.sourceOf(commit);
    if (from === undefined) return new Unkept(`has its commit ${commit.slice(0, 9)} in none of the copies any more`, undefined, true);
    try {
      if (from === this.repo.view) await this.repo.give(`+${commit}`, ref);
      else await this.project(['fetch', '-q', ...FETCH, from, `+${commit}:${ref}`], { timeoutMs: NET_MS });
      return undefined;
    } catch (e) {
      if (e instanceof CalledOff) throw e;
      return new Unkept((e as Error).message, e instanceof CopyError ? e.own : undefined);
    }
  }

  private tellUnkept(n: number, what: string): void {
    if (this.toldUnkept.has(`${n} ${what}`)) return;
    this.toldUnkept.add(`${n} ${what}`);
    this.repo.warn(what);
  }

  /** The repository a commit can be fetched from: the iteration's, or a clone an older version made. */
  private async sourceOf(commit: string): Promise<string | undefined> {
    if (await this.repo.has('', commit)) return this.repo.view;
    for (const clone of await this.repo.clones()) if (await this.repo.has(clone, commit)) return this.file(`${clone}/.git`);
    return undefined;
  }

  /** `commit` into the repository: from where it is kept for the person, or from a clone of before. */
  private async bring(commit: string): Promise<void> {
    if (await this.repo.has('', commit)) return;
    const theirs = (await this.project(['cat-file', '-e', `${commit}^{commit}`], { codes: [0, 1, 128] })).code === 0;
    const from = theirs ? this.o.project.dir : await this.sourceOf(commit);
    if (from === undefined) throw new Error(`commit ${commit.slice(0, 9)} is in none of the copies any more`);
    await this.git('', ['fetch', '-q', ...FETCH, from, `+${commit}:refs/iterate/brought`], { timeoutMs: NET_MS });
  }

  /** A job's commit, in the repository and named there: that keeps it, and has it known for the agents' own for good. */
  private async pin(item: IterateItem): Promise<void> {
    const commit = item.commit ?? '';
    await this.repo.mended(this.latest, async () => {
      await this.bring(commit);
      await this.git('', ['update-ref', `refs/iterate/item/${item.n}`, commit]);
    });
  }

  // ── the project's latest commit ──

  /**
   * Look at the project's branch: into a ref of our own, touching neither its working tree nor any
   * branch of theirs. `from` is where it was last time, `program` the commits that are ours to land, and `beside`
   * says what the gateway did here for other iterations.
   */
  async sync(from: string | undefined, program: readonly string[], beside: Beside = { merges: [], jobs: [] }): Promise<Synced> {
    const { remote, branch } = this.o.project;
    // Before anything that needs a network.
    await this.keepResults();
    if (remote) await this.project(['fetch', '-q', ...FETCH, '--refmap=', remote, `+refs/heads/${branch}:${this.base}/main`], { net: true });
    else await this.project(['update-ref', `${this.base}/main`, `refs/heads/${branch}^{commit}`]);
    const sha = (await this.project(['rev-parse', `${this.base}/main`])).out.trim();
    if (!SHA.test(sha)) throw new Error(`git named no commit for ${branch}`);
    this.latest = sha;
    return { sha, foreign: from && from !== sha ? await this.foreignIn(from, sha, program, beside) : [] };
  }

  private async foreignIn(from: string, to: string, program: readonly string[], beside: Beside): Promise<string[]> {
    const had = await this.project(['cat-file', '-e', `${from}^{commit}`], { codes: [0, 1, 128] });
    if (had.code !== 0) return [];
    const added = lines((await this.project(['rev-list', `--max-count=${MAX_NEW_COMMITS}`, `${from}..${to}`])).out);
    if (!added.length) return [];
    const landed = new Set<string>();
    const own = new Set<string>();
    const ownPatches = new Set<string>();
    // The repository all copies are of, and what is left of an older version: of its three clones one was the gateway's own.
    for (const name of ['', ...(await this.repo.clones()).filter((c) => !/^main(?:\.|$)/.test(c))]) {
      try {
        const made = await this.repo.madeIn(name);
        const patches = await this.patches(name, made);
        for (const commit of program) lines((await this.repo.ask(name, ['rev-list', commit, '--not', 'refs/iterate/main'])) ?? '').forEach((c) => landed.add(c));
        made.forEach((c) => own.add(c));
        for (const p of patches.values()) ownPatches.add(p);
      } catch (e) {
        // It is made anew before it is used again, and the project's latest commit cannot wait for that.
        if (!(e instanceof CopyError) || !e.own) throw e;
        this.repo.warn(`what was committed in ${this.file(name || 'repo.git')} cannot be read: ${e.message}`);
      }
    }
    if (!own.size) return [];
    const patches = await this.patches(undefined, added);
    const like = foreignCommits(added.map((sha) => ({ sha, patch: patches.get(sha) })), { landed, own, ownPatches });
    const theirs = like.length ? await this.broughtBeside(from, to, beside) : new Set<string>();
    const found = like.filter((sha) => !theirs.has(sha));
    if (!found.length) return [];
    await this.repo.wentAround(found).catch(unlessCalledOff((e) => this.repo.warn(e.message)));
    const shown = await this.project(['log', '--no-walk=unsorted', '--format=%h %s', ...found.slice(0, 10)]);
    return [...lines(shown.out), ...(found.length > 10 ? [`and ${found.length - 10} more`] : [])];
  }

  /**
   * What came in with the gateway's merges for other iterations: the same change may have been made in both. Only
   * what a merge itself brought, never all that is behind it: a job may have begun from a commit that an agent pushed.
   */
  private async broughtBeside(from: string, to: string, { merges, jobs }: Beside): Promise<Set<string>> {
    const out = new Set<string>();
    if (!merges.length && !jobs.length) return out;
    const all = lines((await this.project(['rev-list', '--merges', '--parents', `--max-count=${MAX_NEW_COMMITS}`, `${from}..${to}`])).out);
    for (const [merge, before, job] of all.map((l) => l.split(' ') as [string, string, string])) {
      // One of a job that is going in may be there before it is on record: the gateway was cut off in between.
      if (!merges.includes(merge) && !jobs.includes(job)) continue;
      for (const c of lines((await this.project(['rev-list', `--max-count=${MAX_NEW_COMMITS}`, job, `^${before}`])).out)) out.add(c);
    }
    return out;
  }

  /** Commit → patch-id, in the iteration's repository or a clone (`copy`), or in the project (undefined). */
  private async patches(copy: string | undefined, commits: readonly string[]): Promise<Map<string, string>> {
    if (!commits.length) return new Map();
    const gitDir = copy === undefined ? (await this.project(['rev-parse', '--absolute-git-dir'])).out.trim() : '';
    const out = await this.repo.sh(
      '[ -z "$1" ] || { GIT_DIR=$1; export GIT_DIR; }; git -c core.hooksPath=/dev/null diff-tree --stdin --root -r -p -U3 --no-renames --no-ext-diff --no-textconv | git patch-id --stable',
      [gitDir],
      { stdin: `${commits.join('\n')}\n`, timeoutMs: NET_MS, what: 'the new commits could not be compared', ...(copy !== undefined ? { copy } : {}) }
    );
    return new Map(lines(out).map((l) => l.split(/\s+/)).flatMap(([patch, sha]) => (patch && sha ? [[sha, patch] as const] : [])));
  }

  // ── the main agent's copy ──

  /** The project's latest commit, for the main agent to read. Nothing else is ever put there, so it can be read while others are merged. */
  async showMain(main: string, setup: string | undefined, signal: AbortSignal): Promise<void> {
    await this.newest(main);
    if (await this.stands(main, setup)) return;
    this.warn(await this.dependencies('main', main, setup, signal), 'main');
  }

  private warn(failed: CheckRun | undefined, name: string): void {
    if (failed) this.repo.warn(`${failed.command} failed in ${this.file(name)}: ${failed.output.slice(-500)}`);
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
    await this.repo.makeHome();
    await this.o.ws.writeFile(this.file('status.md'), Buffer.from(text, 'utf8'), expect);
  }

  // ── a job ──

  branchOf(n: number): string {
    return `iterate-${n}`;
  }

  /** `work` on a branch for this job: from the latest commit, or for one taken back from the shelf at its own. */
  async prepare(item: IterateItem, main: string, setup: string | undefined, signal: AbortSignal, line = 1): Promise<void> {
    const copy = copyDir('work', line);
    const newest = await this.newest(main);
    await this.tellStrays('work', line);
    await this.repo.mended(newest, () => this.repo.move('', this.o.project.branch, newest));
    const start = item.rework && item.commit ? item.commit : main;
    // One that is taken back may have broken it: that is for the worker to see to.
    this.warn(await this.equip(copy, start, main, setup, signal, this.branchOf(item.n)), copy);
  }

  /** The latest commit for the worker, as the project's branch, without moving what is checked out; its copy anew if that is gone, or the job's commit is not in it. */
  private async handBack(item: IterateItem, main: string, o: MergeOptions): Promise<void> {
    const copy = copyDir('work', o.line);
    const there = (await this.repo.stands(copy)) && (item.commit === undefined || (await this.git(copy, ['merge-base', '--is-ancestor', item.commit, 'HEAD'], { codes: [0, 1, 128] })).code === 0);
    if (!there) this.warn(await this.equip(copy, item.commit ?? main, main, o.setup, o.signal, this.branchOf(item.n)), copy);
    const newest = await this.newest(main);
    await this.repo.takeMain(copy, newest);
    await this.repo.move(copy, this.o.project.branch, newest);
  }

  /**
   * Where the worker's copy stands. An agent in any of them can have wrecked what git keeps of all: this one is given its
   * place again then, with its files as they are, on the last commit that is known.
   */
  async work(item: IterateItem, line = 1): Promise<WorkState> {
    const copy = copyDir('work', line);
    const at = item.commit ?? item.base;
    return this.workIn(copy, item).catch((e: Error) => {
      if (!(e instanceof CopyError && e.own) || at === undefined) throw e;
      return this.repo.mended(this.latest || (item.base ?? at), async () => {
        if (!(await this.repo.stands(copy))) {
          if (!(await this.o.ws.stat(this.file(copy))).dir) throw new Error(`${this.file(copy)} is gone`);
          await this.bring(at);
          await this.repo.hold(copy, at, this.branchOf(item.n));
        }
        return this.workIn(copy, item);
      });
    });
  }

  private async workIn(copy: string, item: IterateItem): Promise<WorkState> {
    // On a branch without a commit it has committed nothing.
    const head = (await this.git(copy, ['rev-parse', '-q', '--verify', 'HEAD'], { codes: [0, 1] })).out.trim() || (item.base ?? '');
    const status = await this.git(copy, ['status', '--porcelain', '-z', '--untracked-files=normal']);
    const dirty = nulls(status.out).filter((e) => /^.. /.test(e)).map((e) => e.slice(3));
    if (!item.base) return { head, dirty, files: [] };
    const from = await this.leftAt(copy, item.base, head);
    // Brought up to what others put in the project, with nothing of its own on top.
    return { head: from === head && head !== item.commit ? item.base : head, dirty, files: await this.between(copy, from, head) };
  }

  /** Both names of a file that was moved: one that left the code for the documentation is not documentation. */
  private async changed(name: string, base: string, commit: string): Promise<string[]> {
    return this.between(name, await this.fork(name, base, commit), commit);
  }

  private async between(name: string, from: string, commit: string): Promise<string[]> {
    return nulls((await this.git(name, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', from, commit])).out);
  }

  /** The last of the project's commits that a job's has in it: `base`, unless its worker took in what others put there since. */
  private async leftAt(name: string, base: string, commit: string): Promise<string> {
    return (await this.git(name, ['merge-base', commit, base, 'refs/iterate/main'], { codes: [0, 1] })).out.trim() || base;
  }

  /** Where `commit` left `base`; `base` itself when they share nothing. */
  private async fork(name: string, base: string, commit: string): Promise<string> {
    return (await this.git(name, ['merge-base', base, commit], { codes: [0, 1] })).out.trim() || base;
  }

  /** `check` at exactly the commit under check, and its evidence directory empty. What changed, and the project's rule files. */
  async check(item: IterateItem, main: string, setup: string | undefined, signal: AbortSignal, line = 1): Promise<{ change: string; rules: string[] }> {
    const commit = item.commit ?? '';
    const copy = copyDir('check', line);
    await this.newest(main);
    await this.tellStrays('check', line);
    await this.pin(item);
    await this.keepResults();
    this.warn(await this.equip(copy, commit, main, setup, signal), copy);
    const at = (await this.git(copy, ['rev-parse', 'HEAD'])).out.trim();
    if (at !== commit) throw new Error(`${this.file(copy)} is at ${at}, not at ${commit}`);
    await this.clearEvidence(item.n);
    await this.repo.sh('mkdir -p "$1"', [this.evidenceDir(item.n, item.checks)], { what: 'the evidence directory could not be made' });
    const from = await this.leftAt(copy, item.base ?? 'refs/iterate/main', commit);
    const log = (await this.git(copy, ['log', '--oneline', '--max-count=50', `${from}..${commit}`])).out.trim();
    const stat = (await this.git(copy, ['diff', '--stat=120', '--no-ext-diff', from, commit])).out.trimEnd();
    return { change: `${log}\n\n${stat}`.slice(0, 8_000), rules: await this.rules('check', line) };
  }

  /** All of it but what other jobs under check have there. */
  private async clearEvidence(n: number): Promise<void> {
    const dir = this.file('evidence');
    const kept = (this.o.jobs?.() ?? []).flatMap((j) => (j.check === undefined || j.n === n ? [] : [`${j.n}-${j.check}`]));
    const list = 'if [ -d "$1" ] && [ ! -L "$1" ]; then ls -A "$1"; else echo /; fi';
    const there = kept.length ? lines(await this.repo.sh(list, [dir], { what: dir })) : ['/'];
    await this.repo.clear(there.includes('/') ? [dir] : there.filter((name) => !kept.includes(name)).map((name) => `${dir}/${name}`));
  }

  /** Files at the project's root that hold its rules; one that is a link to another is named once. */
  async rules(name: CopyName, line = 1): Promise<string[]> {
    const tree = lines((await this.git(copyDir(name, line), ['ls-tree', 'HEAD', '--', ...RULE_FILES])).out);
    return tree.flatMap((l) => (/^100/.test(l) ? [l.replace(/^.*?\t/, '')] : []));
  }

  /** Those for a worker, who goes on in its copy whatever became of the repository meanwhile. */
  async workRules(item: IterateItem, line = 1): Promise<string[]> {
    return this.rules('work', line).catch(async (e: Error) => {
      if (!(e instanceof CopyError && e.own)) throw e;
      await this.work(item, line);
      return this.rules('work', line);
    });
  }

  /** What the project's agents go by as of `commit`: which files, and every line of theirs that may name a document, with the one before it. A link counts for what it leads to. */
  private async agentRules(commit: string): Promise<AgentRules> {
    const like = '(/|\t)(\\.[^/]+/.*|(AGENTS|CLAUDE|GEMINI|QWEN|CODEBUDDY|CONTRIBUTING|SKILL)[^/]*)\\.mdc?$';
    const list = 'all=$(git -c core.quotePath=false ls-tree -r "$1") || exit 1; printf "%s\\n" "$all" | grep -iE "$2"; true';
    const entries = lines(await this.repo.sh(list, [commit, like], { what: 'the rules of the project\'s agents could not be listed', timeoutMs: NET_MS, copy: '' }))
      .map((l) => ({ blob: l.split(/\s/)[2] ?? '', file: l.slice(l.indexOf('\t') + 1) }))
      .filter((e) => agentFile(e.file));
    if (!entries.length) return { files: [], text: '' };
    const read = 'all=$(git cat-file --batch) || exit 1; printf "%s\\n" "$all" | grep -aiE -B1 "\\.(md|markdown|rst|adoc)|[/{*]"; true';
    const text = await this.repo.sh(read, [], { stdin: `${entries.map((e) => e.blob).join('\n')}\n`, what: 'the rules of the project\'s agents could not be read', timeoutMs: NET_MS, copy: '' });
    return { files: entries.map((e) => e.file), text };
  }

  // ── merging ──

  /**
   * A checked job onto the project's latest commit, through its checks, and in when it may be. Safe
   * to do again from the start: a commit that is already in is found there and left alone (`foundIn`).
   */
  async merge(item: IterateItem, o: MergeOptions): Promise<MergeResult> {
    if (o.onHand) {
      // Of one whose copy is gone the commit that passed is known all the same.
      const work = await this.work(item, o.line).catch((e: Error) => (e instanceof CopyError && e.own ? undefined : Promise.reject(e)));
      // … and so it is of one that somebody put back to where the job began: that is no commit in its place.
      if (work && work.head !== item.commit && work.head !== item.base) return { kind: 'moved', head: work.head, files: work.files };
    }
    for (let i = 0; i < PUSH_TRIES; i++) {
      const main = await o.sync();
      await this.pin(item);
      try {
        const r = await this.repo.mended(await this.newest(main), () => this.mergeOnce(item, main, o));
        if (r) return r.kind === 'ready' ? await this.waits(item, r) : r;
      } finally {
        // Used for as long as this takes, and with all a check left in it.
        if (!o.signal.aborted) await this.trim(EMPTY, 'merge');
      }
    }
    return this.blocked('moving');
  }

  /** It is for the person to take now, for as long as they like: not on a repository alone that an agent has its hands on. */
  private async waits(item: IterateItem, ready: MergeResult): Promise<MergeResult> {
    const why = (await this.keepResults()).get(item.n);
    return why === undefined ? ready : this.blocked('unkept', { dir: this.o.project.dir, why });
  }

  /** One try against `main`; undefined when the project's branch moved on before it was in. */
  private async mergeOnce(item: IterateItem, main: string, o: MergeOptions): Promise<MergeResult | undefined> {
    const commit = item.commit ?? '';
    await this.place('merge', main);
    const found = await this.foundIn(item, main);
    if (found) return found;
    const conflict = await this.mergeHere(commit);
    if (conflict) {
      if (o.onHand) await this.handBack(item, main, o);
      return { kind: 'conflict', main, files: conflict };
    }
    const sha = (await this.git('merge', ['rev-parse', 'HEAD'])).out.trim();
    await this.git('merge', ['update-ref', 'refs/iterate/landing', sha]);
    const files = await this.changed('merge', main, sha);
    const { broken, old } = await this.judge(main, sha, o);
    if (broken.length) {
      if (o.onHand) await this.handBack(item, main, o);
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

  /**
   * What there is to say of a job whose commit the project has already. The gateway was cut off after it had put it in, or the
   * person put it there and took it. Anything else is no merge: an agent can leave its copy at a commit of the project's, and
   * that is then the job's as far as anybody knows. One from before the job began has nothing of the job's in it.
   */
  private async foundIn(item: IterateItem, main: string): Promise<MergeResult | undefined> {
    const commit = item.commit ?? '';
    const within = async (of: string, codes: readonly number[]): Promise<boolean> => (await this.git('merge', ['merge-base', '--is-ancestor', commit, of], { codes })).code === 0;
    if (!(await within(main, [0, 1]))) return undefined;
    if (item.base !== undefined && (await within(item.base, [0, 1, 128]))) return this.blocked('empty', { commit: commit.slice(0, 9) });
    const sha = await this.mergeOf(commit, main);
    const second = (await this.git('merge', ['rev-parse', '-q', '--verify', `${sha}^2`], { codes: [0, 1, 128] })).out.trim();
    return item.accepted || second === commit ? { kind: 'landed', sha } : { kind: 'ready' };
  }

  /** Merge `commit` onto what is there, with no branch checked out; the files that collide, when they do. */
  private async mergeHere(commit: string): Promise<string[] | undefined> {
    const title = (await this.git('merge', ['log', '-1', '--format=%s', commit])).out.trim();
    const flags = ['commit.gpgsign=false', 'rerere.enabled=false', 'merge.verifySignatures=false'].flatMap((c) => ['-c', c]);
    const args = ['merge', '--no-ff', '--no-edit', '--no-verify', '--no-stat', '--no-autostash', '-q', '-m', `Merge: ${title}`, commit];
    const r = await this.git('merge', [...flags, ...args], { codes: [0, 1, 128], timeoutMs: COPY_MS });
    if (r.code === 0) return undefined;
    const files = nulls((await this.git('merge', ['diff', '--name-only', '--diff-filter=U', '-z'])).out);
    if (!files.length) throw new GitError('merge', r.code, r.err.trim() || r.out.trim(), true);
    await this.git('merge', ['merge', '--abort']);
    return files;
  }

  /** The merge that brought `commit` in. */
  private async mergeOf(commit: string, main: string): Promise<string> {
    const way = await this.git('merge', ['rev-list', '--first-parent', '--ancestry-path', `${commit}..${main}`]);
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
    const setup = await this.equip('merge', at, main, o.setup, o.signal);
    if (setup) return { setup };
    const runs: CheckRun[] = [];
    for (const command of commands) {
      const r = await this.bash(command, 'merge', o.signal);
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
    await this.newest(o.main);
    try {
      const failed = await this.dependencies(AFTER_IN, sha, o.setup, o.signal);
      if (failed) throw new Error(`${failed.command}\n${failed.output}`);
      const command = o.begins();
      const r = await this.bash(command, AFTER_IN, o.signal, o.env);
      const ok = r.exitCode === 0 && !r.timedOut;
      const how = r.timedOut || !r.tail.trim() ? '' : `${endOf(r)}\n`;
      return { command, ok, output: ok ? '' : `${how}${outputOf(r)}` };
    } finally {
      if (!o.signal.aborted) await this.trim(EMPTY, AFTER_IN);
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
    const r = await this.repo.give('refs/iterate/landing', `refs/heads/${branch}`, { flags: ['--no-progress'], codes: [1, 128] });
    if (r.code === 0) return { kind: 'landed' };
    return /non-fast-forward/.test(r.err) ? { kind: 'moved' } : this.blocked('forward', { why: r.err.trim() });
  }

  /** By the person's own remote and credentials, and never by force: what the remote does not take, it does not get. */
  private async push(sha: string, remote: string, branch: string): Promise<{ kind: 'landed' } | { kind: 'moved' } | { kind: 'blocked'; note: string }> {
    await this.repo.give('+refs/iterate/landing', `${this.base}/landing`);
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
    await this.repo.give('+refs/iterate/landing', `${this.base}/landing`);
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
    for (const copy of COPY_DIRS) {
      await this.endCommand(copy).catch(tried);
      if ((await this.o.ws.stat(this.file(copy))).exists) await this.tellStraysIn(this.file(copy));
    }
    const left = lines(await this.repo.sh(DELETE, [home, ...(await this.snapshots())], { what: `${home} could not be deleted`, timeoutMs: COPY_MS }));
    if ((await this.o.ws.stat(project.dir)).dir) await this.removeRefs().catch(tried);
    return left.length ? left.join('\n') : undefined;
  }

  /** What the page's turn changes keep of each copy, by where git says it is; one that leads out of `home` is somebody else's. */
  private async snapshots(): Promise<string[]> {
    const { home } = this.o;
    const at = lines(
      await this.repo.sh('for d; do (cd "$d" 2>/dev/null && pwd -P) || :; done', [home, ...COPY_DIRS.map((c) => this.file(c))], { what: 'the copies could not be looked at' })
    );
    const base = home.replace(/\/\.fleetherd\/iterate\/[a-z0-9]{6}$/, '');
    return at.slice(1).filter((top) => top.startsWith(`${at[0]}/`)).map((top) => snapshotDirOf(base, top));
  }

  private async removeRefs(): Promise<void> {
    const refs = lines((await this.project(['for-each-ref', '--format=%(refname)', `${this.base}/`], { codes: [0, 128] })).out);
    if (refs.length) await this.project(['update-ref', '--stdin'], { stdin: refs.map((r) => `delete ${r}\n`).join('') });
  }

  // ── several lines, and what waits meanwhile ──

  /** A copy of a line there is no more of. */
  async drop(copy: string): Promise<void> {
    if (!(await this.o.ws.stat(this.file(copy))).exists) return;
    await this.endCommand(copy);
    await this.tellStraysIn(this.file(copy));
    await this.repo.shared(() => this.repo.sh(DROP, [this.o.home, copy], { what: `${this.file(copy)} could not be taken out of the repository`, timeoutMs: COPY_MS }));
    await this.repo.clear([this.file(copy)]);
  }

  /**
   * Whether a job's commit goes onto that of the project without a collision. No for certain only from `collides`: a git
   * before 2.38 cannot tell without a working tree, and what `.gitattributes` says of merging is not looked at here.
   */
  async goesOnto(item: IterateItem, main: string): Promise<boolean> {
    await this.newest(main);
    await this.pin(item);
    await this.repo.mended(this.latest, () => this.bring(main));
    return (await this.git('', ['merge-tree', '--write-tree', '--name-only', '--no-messages', main, item.commit ?? ''], { codes: [0, 1, 128, 129], timeoutMs: COPY_MS })).code === 0;
  }

  /** The files of a job that collide with that commit of the project's, and which of its commits brought that there since; found by merging it, in the copy for that. No check is run. */
  async collides(item: IterateItem, main: string): Promise<{ files: string[]; because: string[] } | undefined> {
    const commit = item.commit ?? '';
    await this.newest(main);
    await this.pin(item);
    try {
      return await this.repo.mended(this.latest, async () => {
        await this.place('merge', main);
        if ((await this.git('merge', ['merge-base', '--is-ancestor', commit, main], { codes: [0, 1] })).code === 0) return undefined;
        const files = await this.mergeHere(commit);
        if (!files) return undefined;
        const from = await this.fork('merge', main, commit);
        const since = await this.git('merge', ['--literal-pathspecs', 'log', '--no-merges', '--max-count=3', '--format=%h %s', `${from}..${main}`, '--', ...files]);
        return { files, because: lines(since.out).map((l) => (l.length > SUBJECT_CHARS ? `${l.slice(0, SUBJECT_CHARS - 1)}…` : l)) };
      });
    } finally {
      await this.trim(EMPTY, 'merge');
    }
  }
}

const shownAs = (at: string, setup: string | undefined): string => `${at}\0${setup ?? ''}`;

function outputOf(r: BashRunResult): string {
  const tail = scrub(r.tail.trim()).slice(-CHECK_TAIL);
  return r.timedOut ? `(stopped after ${COMMAND_MS / 60_000} minutes)\n${tail}` : tail || endOf(r);
}

const endOf = (r: BashRunResult): string => (r.exitCode === null ? 'ended by a signal' : `exit ${r.exitCode}`);
