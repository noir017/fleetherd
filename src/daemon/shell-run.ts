import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { secretEnvNames } from '../config/env-expand.js';
import { HostAwayError, type RemoteHost, type RunResult } from '../remote/host.js';
import type { BashLost, HostAway } from '../core/schedule.js';
import { deleteEnv } from '../legacy-name.js';

/**
 * The daemon running a scheduled `--bash` task: one `bash -lc`, its combined output captured twice —
 * a bounded tail in memory for the chat, and all of it in a log file beside the daemon's state.
 *
 * ── Why a process group ───────────────────────────────────────────────────────────────────────
 * `bash -lc 'a | b'` forks; killing bash alone on a timeout leaves `a` and `b` running, reparented to
 * init, holding whatever they held. So the child is started detached (its own group) and the whole
 * group is signalled — SIGTERM, then SIGKILL after KILL_GRACE_MS, the same escalation the agent
 * runtimes use for harness children.
 *
 * ── What the command gets ─────────────────────────────────────────────────────────────────────
 * The daemon's environment without the variables that hold the gateway's secrets (or the caller's,
 * when it passes one), minus the reverse-command token: a bash task is not inside any conversation,
 * and a token in the environment of something that cannot use it is a secret spent for nothing (the
 * same reasoning buildHarnessEnv records for agy's one-shot CLI runs).
 *
 * Also the runner behind an agent's pre-launch hook (agent-hooks.ts), which is why the environment
 * and the moment of settling are options rather than fixed.
 */

export interface BashRunResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** The last TAIL_BYTES of stdout+stderr, interleaved as written. */
  tail: string;
  /** The bytes `tail` was read from, where they are no UTF-8 or begin in the middle of a character. */
  raw?: Buffer;
  /** Total bytes the command wrote. */
  bytes: number;
  /** Where the full output is, when it could be written. */
  logFile?: string;
  /** Set when the command could not be started at all. */
  spawnError?: string;
  /** Set, with `aborted`, when a gateway restart lost the run: why. Unlike a stop, it still wakes. */
  lost?: BashLost;
  /** The host was away for longer than `hostWaitMs`: before the command was sent, or with its answer still out. */
  hostAway?: HostAway;
  /** The gateway process that ran it here went down first (`cutBashResult`). */
  cut?: true;
}

const TAIL_BYTES = 16 * 1024;
const KILL_GRACE_MS = 3_000;
/** Log files kept per task; older ones are deleted when a new run starts. */
const KEEP_LOGS = 20;
/** With settleOnExit: how long output already in the pipes gets to arrive after the shell exits. */
const EXIT_DRAIN_MS = 200;

/**
 * How to launch a shell command on this host: `bash -lc` in its own process group on POSIX,
 * or `%ComSpec% /d /s /c` (hidden, non-detached) on Windows.
 */
export function shellLaunch(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env
): { command: string; args: string[]; detached: boolean; windowsHide?: boolean } {
  if (platform === 'win32') {
    const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
    return { command: comspec, args: ['/d', '/s', '/c', command], detached: false, windowsHide: true };
  }
  return { command: 'bash', args: ['-lc', command], detached: true };
}

/** The daemon's environment for a command that is not the gateway's: its own secrets left out (AGENTS.md security invariant 5). */
export function commandEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  for (const name of secretEnvNames()) delete env[name];
  return env;
}

export function runBashCommand(opts: {
  command: string;
  cwd?: string;
  timeoutMs: number;
  /** Directory for this task's logs; created 0700. */
  logDir: string;
  /** Used in the log file's name. */
  stamp: string;
  signal: AbortSignal;
  /** Base environment instead of commandEnv()'s; the reverse-command token is removed either way. */
  env?: Record<string, string | undefined>;
  /**
   * Settle when the shell exits rather than when its output pipes close. Those are the same moment
   * unless the command left something running in the background — `ssh -fN`, `foo &` — which
   * inherits the pipes and holds them open for as long as it lives. A scheduled task waits for that
   * (its output is the deliverable); a hook that started a tunnel must not, or it would sit out its
   * timeout and then kill the very tunnel it was asked to start.
   */
  settleOnExit?: boolean;
  /** A file that says which process this is until it is over: for `endUnfinished`, in a gateway process that comes after this one. */
  record?: string;
}): Promise<BashRunResult> {
  // Checked up front: spawn reports a missing cwd as `spawn bash ENOENT`, which names the wrong thing.
  if (opts.cwd && !isDirectory(opts.cwd)) {
    return Promise.resolve({
      exitCode: null,
      timedOut: false,
      aborted: false,
      tail: '',
      bytes: 0,
      spawnError: `working directory ${opts.cwd} does not exist`,
    });
  }
  const logFile = openLog(opts.logDir, opts.stamp);
  const log = logFile ? fs.createWriteStream(logFile, { mode: 0o600 }) : undefined;
  let logFailed = false;
  log?.on('error', () => {
    logFailed = true;
  });
  const env: Record<string, string | undefined> = { ...(opts.env ?? commandEnv()) };
  deleteEnv(env, 'TURN_TOKEN');

  return new Promise((resolve) => {
    let tail = Buffer.alloc(0);
    let bytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    // Filled as the timer and the abort listener come into being; finish() runs whatever exists, so
    // a spawn that throws synchronously (before either does) settles cleanly.
    const cleanups: Array<() => void> = [];
    const finish = (r: Omit<BashRunResult, 'tail' | 'bytes' | 'logFile' | 'timedOut' | 'aborted'>): void => {
      if (settled) return;
      settled = true;
      for (const undo of cleanups) undo();
      const done = (): void =>
        resolve({ ...r, ...textOf(tail), bytes, timedOut, aborted, ...(logFile && !logFailed ? { logFile } : {}) });
      // Whoever is told of the run reads the log next, so it is on disk first. A log that failed calls back too.
      if (log) log.end(done);
      else done();
    };

    let child: ReturnType<typeof spawn>;
    try {
      const launch = shellLaunch(opts.command, process.platform, env);
      child = spawn(launch.command, launch.args, {
        cwd: opts.cwd,
        env,
        detached: launch.detached,
        ...(launch.windowsHide ? { windowsHide: true } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ exitCode: null, spawnError: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (opts.record !== undefined && child.pid !== undefined) {
      const record = opts.record;
      try {
        fs.writeFileSync(record, `${child.pid} ${beganAt(child.pid) ?? ''}`, { mode: 0o600 });
        cleanups.push(() => fs.rmSync(record, { force: true }));
      } catch (e) {
        console.warn(`[schedule] cannot write ${record}: ${e instanceof Error ? e.message : e}`);
      }
    }

    const kill = (): void => {
      if (child.pid === undefined) return;
      if (process.platform === 'win32') {
        try {
          spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
        } catch {
          try {
            child.kill();
          } catch {
            // already exited
          }
        }
        return;
      }
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        return; // the group is already gone
      }
      const hard = setTimeout(() => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already exited
        }
      }, KILL_GRACE_MS);
      hard.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    cleanups.push(() => clearTimeout(timer));
    const onAbort = (): void => {
      aborted = true;
      kill();
    };
    if (opts.signal.aborted) onAbort();
    else {
      opts.signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => opts.signal.removeEventListener('abort', onAbort));
    }

    const take = (chunk: Buffer): void => {
      // Still read after settling (settleOnExit), so a background writer never blocks on a full
      // pipe — but not kept: the log is closed by then, and a write after end throws.
      if (settled) return;
      bytes += chunk.length;
      log?.write(chunk);
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > TAIL_BYTES) tail = tail.subarray(tail.length - TAIL_BYTES);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    child.on('error', (e) => finish({ exitCode: null, spawnError: e.message }));
    child.on('close', (code) => finish({ exitCode: code }));
    if (opts.settleOnExit) {
      child.on('exit', (code) => {
        // Not settled on the spot: what the shell wrote just before exiting can still be in transit,
        // and on a failure that last line is the reason. `close` wins when nothing holds the pipes.
        const drain = setTimeout(() => finish({ exitCode: code }), EXIT_DRAIN_MS);
        cleanups.push(() => clearTimeout(drain));
      });
    }
  });
}

/** When this process began, which with its number is it alone: in ticks since that boot. Undefined for one that is over, and without /proc. */
export function beganAt(pid: number): string | undefined {
  try {
    const [state = '', ...rest] = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^[^]*\) /, '').split(' ');
    return /[ZX]/.test(state) ? undefined : `${rest[18]}@${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}`;
  } catch {
    return undefined;
  }
}

/** How long a killed command gets to be gone. */
const GONE_MS = 3_000;
const LOOK_MS = 250;

/** The command an earlier gateway process left on `record`, while its shell is still the process that is on it. */
async function leftOn(record: string): Promise<{ pid: number; runs: () => boolean } | undefined> {
  const [, digits, began] = /^(\d+) (\S+)$/.exec(await fs.promises.readFile(record, 'utf8').catch(() => '')) ?? [];
  const pid = Number(digits);
  const runs = (): boolean => pid > 1 && beganAt(pid) === began;
  return runs() ? { pid, runs } : undefined;
}

/** Until the command an earlier gateway process left on `record` is over by itself, for `ms` at most, or this is called off. */
export async function unfinishedOver(record: string, ms: number, signal: AbortSignal): Promise<void> {
  const left = await leftOn(record);
  if (!left) return;
  console.log(`[iterate] ${record}: a command the last gateway process started is still running (${left.pid}), and is waited for`);
  for (const until = Date.now() + ms; left.runs() && Date.now() < until && !signal.aborted; ) await new Promise((r) => setTimeout(r, LOOK_MS));
}

/**
 * Ends the command whose `record` an earlier gateway process left: that one's process group, and only while its
 * shell is still the process on record. At once, not politely first: with the shell gone, nothing would tell
 * the rest of its group from a later one of the same number.
 */
export async function endUnfinished(record: string, kill: (pid: number, signal: NodeJS.Signals) => void = process.kill): Promise<void> {
  const left = await leftOn(record);
  if (left) {
    console.log(`[iterate] ${record}: a command the last gateway process started was still running (${left.pid}), and is ended`);
    try {
      kill(-left.pid, 'SIGKILL');
    } catch {
      // over in the meantime
    }
    for (const until = Date.now() + GONE_MS; left.runs() && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
  }
  await fs.promises.rm(record, { force: true });
}

/**
 * What is left of a run here whose gateway process went down before it was over: the output that had reached its log. Its
 * shell may have gone on alone, so nothing is said of how it ended.
 */
export function cutBashResult(logDir: string, stamp: string): BashRunResult {
  const unseen = { exitCode: null, timedOut: false, aborted: false, cut: true as const };
  const logFile = path.join(logDir, `${stamp}.log`);
  try {
    if (!fs.lstatSync(logFile).isFile()) throw new Error('not a file');
    const fd = fs.openSync(logFile, 'r');
    try {
      const bytes = fs.fstatSync(fd).size;
      const end = Buffer.alloc(Math.min(bytes, TAIL_BYTES));
      fs.readSync(fd, end, 0, end.length, bytes - end.length);
      return { ...unseen, ...textOf(end), bytes, logFile };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { ...unseen, tail: '', bytes: 0 };
  }
}

/** How much output a remote run brings back: the log file keeps it, so more than the tail. */
const REMOTE_OUTPUT_MAX = 4 << 20;

/**
 * The same run on a remote host (a task or hook belonging to an agent that runs there): `bash -lc`
 * in its own process group on the host, killed whole on timeout or abort, by fleetherd-remote
 * (remote/ops.go opRun) rather than here. The output comes back when the command ends — up to
 * REMOTE_OUTPUT_MAX of its end — and is written to the same local log a local run would write.
 *
 * `env` is an OVERLAY on the host's login environment, not a whole environment: this daemon's own
 * would describe the wrong machine. A remote command that leaves something running in the
 * background never holds its answer — the host bounds the wait for its output after it exits — so
 * `settleOnExit` has nothing to change here.
 *
 * With `hostWaitMs`, a host that is away is waited for that long before the command is sent, and that
 * long past `timeoutMs` once it was; without, for as long as it is away.
 */
export async function runRemoteBashCommand(
  host: RemoteHost,
  opts: Omit<Parameters<typeof runBashCommand>[0], 'env' | 'settleOnExit'> & {
    env?: Record<string, string>;
    /** Told the request's id once it is on the host: what a restart can hand over (resumeRemoteBashCommand). */
    onSent?: (rid: string) => void;
    hostWaitMs?: number;
  }
): Promise<BashRunResult> {
  const env = { ...opts.env };
  deleteEnv(env, 'TURN_TOKEN');
  const patience = opts.hostWaitMs === undefined ? undefined : { connectMs: opts.hostWaitMs, answerMs: opts.timeoutMs + opts.hostWaitMs };
  let r: RunResult;
  try {
    r = await host.run({ bash: opts.command, cwd: opts.cwd, env, timeoutMs: opts.timeoutMs, merge: true, max: REMOTE_OUTPUT_MAX }, opts.signal, opts.onSent, patience);
  } catch (e) {
    if (e instanceof HostAwayError) return hostAwayOutcome(e);
    const aborted = opts.signal.aborted;
    return { exitCode: null, timedOut: false, aborted, tail: '', bytes: 0, ...(aborted ? {} : { spawnError: e instanceof Error ? e.message : String(e) }) };
  }
  return remoteOutcome(r, opts);
}

/**
 * The end of a remote run the previous gateway process started and handed over (RemoteHost
 * takeBackRun): the same result runRemoteBashCommand gives, written to the same log. A run that
 * cannot be had any more — not handed over, or gone with a host daemon replaced meanwhile — is
 * `lost`, with the reason.
 */
export async function resumeRemoteBashCommand(
  answer: Promise<RunResult> | undefined,
  opts: { logDir: string; stamp: string; signal: AbortSignal; lostWhy: BashLost }
): Promise<BashRunResult> {
  const lost = (why: BashLost): BashRunResult => ({ exitCode: null, timedOut: false, aborted: true, tail: '', bytes: 0, lost: why });
  if (!answer) return lost(opts.lostWhy);
  let r: RunResult;
  try {
    r = await answer;
  } catch (e) {
    if (opts.signal.aborted) return { exitCode: null, timedOut: false, aborted: true, tail: '', bytes: 0 };
    if (e instanceof HostAwayError) return hostAwayOutcome(e);
    return lost(e instanceof Error ? e.message : String(e));
  }
  return remoteOutcome(r, opts);
}

function hostAwayOutcome({ host, sent }: HostAwayError): BashRunResult {
  return { exitCode: null, timedOut: false, aborted: false, tail: '', bytes: 0, hostAway: { host, sent } };
}

function remoteOutcome(r: RunResult, opts: { logDir: string; stamp: string }): BashRunResult {
  const logFile = openLog(opts.logDir, opts.stamp);
  let wroteLog = false;
  if (logFile) {
    try {
      fs.writeFileSync(logFile, r.output, { mode: 0o600 });
      wroteLog = true;
    } catch (e) {
      console.warn(`[schedule] cannot write ${logFile}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return {
    exitCode: r.code,
    timedOut: r.timedOut === true,
    aborted: r.cancelled === true,
    ...textOf(r.output.subarray(Math.max(0, r.output.length - TAIL_BYTES))),
    bytes: r.output.length,
    ...(logFile && wroteLog ? { logFile } : {}),
    ...(r.spawnError ? { spawnError: r.spawnError } : {}),
  };
}

function textOf(raw: Buffer): Pick<BashRunResult, 'tail' | 'raw'> {
  const tail = raw.toString('utf8');
  return Buffer.byteLength(tail) === raw.length ? { tail } : { tail, raw };
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A fresh log file for this run, after pruning the task's oldest ones. Undefined if the disk says no. */
function openLog(dir: string, stamp: string): string | undefined {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.log'))
      .sort();
    for (const f of old.slice(0, Math.max(0, old.length - (KEEP_LOGS - 1)))) fs.rmSync(path.join(dir, f), { force: true });
    return path.join(dir, `${stamp}.log`);
  } catch (e) {
    console.warn(`[schedule] cannot write run logs to ${dir}: ${e instanceof Error ? e.message : e}`);
    return undefined;
  }
}
