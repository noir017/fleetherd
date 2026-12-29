import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentDef } from '../config/schema.js';
import { EDIT_WRITE_MAX, type RemoteHost } from '../remote/host.js';
import { remoteHosts } from './remote-hosts.js';

/**
 * A conversation's files, as the web UI's workspace windows reach them — its git status and diffs,
 * a file tree, an editor — on whichever machine the conversation's agent runs.
 *
 * ── Why one interface for two machines ─────────────────────────────────────
 * On the reference deployment every agent is on a remote host; on a default install every agent is
 * local. A window that asked which would be written twice and tested once. What the windows need —
 * run a command in a directory, stat, list, read — is a subset RemoteHost already offers over its
 * link (remote/ops.go), so the local half is that subset done with node:fs and child_process, made
 * to answer the way the host does, edge cases included: a listing follows symlinks and skips broken
 * ones (opListDir), a read over the limit is refused rather than cut, and command output past the
 * cap keeps its END (the host's ring buffer) and says it was truncated. Code above this line never
 * learns which machine it is talking to.
 *
 * Writes are here too, as of the file editor: `writeFile` is the one write an editor may use,
 * because replacing a file an agent may be editing at the same moment needs more than either side's
 * plain write — a version check, the file's mode and its symlink kept. Both halves implement the
 * same three rules, and `workspace.test.ts` holds them to it.
 */

/** Output kept from one command when the caller names no cap — the host's own default (ops.go). */
export const DEFAULT_RUN_MAX = 1 << 20;
/** A command that has not finished by then is killed: a window waiting on it would hang with it. */
export const DEFAULT_RUN_TIMEOUT_MS = 30_000;
/**
 * How long a remote call may wait for its ANSWER, beyond the command's own time. The host enforces a
 * command's timeout, but only once the request has reached it: with the link down a request queues
 * for the reconnect (remote/host.ts), and a window — or a turn's snapshot — would wait with it for as
 * long as the host stays away. This bounds the whole round trip on the gateway's side instead.
 */
export const LINK_GRACE_MS = 5_000;
/** The bound on a remote file operation's round trip, for the same reason. */
export const REMOTE_OP_TIMEOUT_MS = 30_000;
/** Bytes of a local file read at a time by `readPieces`. */
const LOCAL_PIECE = 1 << 20;
/** Stderr kept from a command, from its end — the host's own cap (ops.go). */
const STDERR_MAX = 64 << 10;

export interface WorkspaceRunOptions {
  /** Where the command runs; the workspace root when absent. */
  cwd?: string;
  timeoutMs?: number;
  /** Keep at most this much output — its END, as the host keeps it. */
  maxBytes?: number;
  /** Set on top of the environment the command would otherwise get on that machine. */
  env?: Record<string, string>;
  stdin?: Buffer | string;
  /** On this machine only: told the number of the process once there is one. */
  onSpawn?: (pid: number) => void;
}

export interface WorkspaceRunResult {
  code: number | null;
  output: Buffer;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  /** Why the command never ran at all — not found, a missing directory. */
  spawnError?: string;
  /** The machine itself did not answer, so nothing here is about the command. */
  noAnswer?: true;
}

export interface WorkspaceStat {
  exists: boolean;
  dir?: boolean;
  size?: number;
  mtimeMs?: number;
  /** Permission bits, when the machine reports them (both halves do). */
  mode?: number;
}

/**
 * What a write expects to find, from the last read. A mismatch is a conflict, not an error: the
 * page offers reload, overwrite or cancel, which needs an answer it can tell apart from a failure.
 *
 * `missing: true` is the create case — the file must not be there, or another tab (or the agent)
 * got there first.
 */
export interface WorkspaceWriteExpect {
  mtimeMs?: number;
  size?: number;
  /**
   * The hex SHA-256 of the bytes the caller read. The size and mtime alone cannot see a same-length
   * replacement inside one timestamp tick; this can. Checked before the temporary is written and
   * again immediately before the rename.
   */
  sha256?: string;
  missing?: boolean;
  /** Overwrite whatever is there — the person's answer to a conflict. Skips only the version check. */
  force?: boolean;
}

/** What a write answered: the file as it now is, so the editor's baseline moves with its save. */
export interface WorkspaceWriteResult {
  mtimeMs: number;
  size: number;
}

/**
 * A write refused because the file changed since it was read. Its own class so a caller does not
 * have to read a message: the page's conflict dialog hangs off exactly this.
 */
export class WorkspaceConflictError extends Error {
  constructor(
    message: string,
    /** What the file is now; `false` when it is gone. */
    readonly exists: boolean,
    readonly size?: number,
    readonly mtimeMs?: number
  ) {
    super(message);
    this.name = 'WorkspaceConflictError';
  }
}

/** A write that would replace a file, of more bytes than can replace one on that machine. */
export class WorkspaceReplaceError extends Error {
  constructor(
    message: string,
    /** The most bytes that can. */
    readonly limit: number
  ) {
    super(message);
    this.name = 'WorkspaceReplaceError';
  }
}

export interface Workspace {
  /** `local`, or the id of the remote host the files are on. */
  readonly host: string;
  /** The conversation's working directory, absolute on that machine (a remote one may start `~`). */
  readonly root: string;
  /** Run argv — never a shell string — and collect its output. Never throws for a failed command. */
  run(argv: readonly string[], o?: WorkspaceRunOptions): Promise<WorkspaceRunResult>;
  stat(p: string): Promise<WorkspaceStat>;
  /** A directory's entries, each typed after following symlinks; broken links are left out. */
  listDir(p: string): Promise<Array<{ name: string; dir: boolean }>>;
  /** A whole file; throws for one larger than `maxBytes` rather than handing back part of it. */
  readFile(p: string, maxBytes: number): Promise<Buffer>;
  /**
   * Up to `max` bytes of a file starting at `offset` (default 0), a piece at a time: what a
   * download sends without holding the file whole. Opens nothing until it is iterated; ends early
   * where the file does.
   */
  readPieces(p: string, max: number, offset?: number): AsyncIterable<Uint8Array>;
  /**
   * Replace a file atomically, if it is still what `expect` says: a temporary beside it, fsynced,
   * then renamed over it. A symlink is followed and the file it points at is written — the link
   * stays a link. The file's permission bits are kept; a new file gets the umask's default.
   *
   * Throws `WorkspaceConflictError` for a stale expectation, and an ordinary error for anything
   * else (no such directory, permission denied). On a host, more than one frame holds
   * (`EDIT_WRITE_MAX`) can only make a new file: replacing one is a `WorkspaceReplaceError`.
   */
  writeFile(p: string, data: Uint8Array, expect: WorkspaceWriteExpect): Promise<WorkspaceWriteResult>;
  /** Make a directory and every parent it needs. */
  mkdirp(p: string): Promise<void>;
  /**
   * Move one entry; refuses to overwrite another. `owned` is the root the move must stay inside
   * (default: this workspace's root) — the editor can be pointed at extra roots.
   */
  rename(from: string, to: string, owned?: string): Promise<void>;
  /**
   * Delete one file or one empty directory — never a tree. Stays inside `owned`, as `rename` does.
   * `removed: false` when there was nothing there: deleting what is already gone is an answer, not
   * an error, and both machines say so. `notEmpty: true` when it was a directory that still holds
   * something — recognised by errno on both sides, never by the message — so the caller can show
   * the sentence it wrote instead of the machine's.
   */
  remove(p: string, owned?: string): Promise<{ removed: boolean; notEmpty?: boolean }>;
}

/** The workspace of an agent's conversation that works in `root`, on the agent's machine. */
export function workspaceFor(def: AgentDef, root: string): Workspace {
  const host = remoteHosts.hostFor(def);
  return host ? remoteWorkspace(host, root) : localWorkspace(root);
}

/**
 * A machine's files, by the machine rather than by an agent: `local` for this one, else a
 * configured host id. Undefined for a host that is not configured — never a guess at one.
 */
export function workspaceOn(host: string, root: string): Workspace | undefined {
  if (host === 'local') return localWorkspace(root);
  const remote = remoteHosts.get(host);
  return remote ? remoteWorkspace(remote, root) : undefined;
}

type HostOps = Pick<
  RemoteHost,
  'id' | 'run' | 'stat' | 'listDir' | 'readFile' | 'readPieces' | 'editWrite' | 'writeFile' | 'mkdirp' | 'renameEntry' | 'removeEntry'
>;

export function remoteWorkspace(host: HostOps, root: string): Workspace {
  return {
    host: host.id,
    root,
    async run(argv, o = {}) {
      const timeoutMs = o.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
      // A timer of our own rather than AbortSignal.timeout, so a test can move the clock.
      const limit = new AbortController();
      const timer = setTimeout(() => limit.abort(), timeoutMs + LINK_GRACE_MS);
      let r: Awaited<ReturnType<HostOps['run']>>;
      try {
        r = await host.run(
          { argv: [...argv], cwd: o.cwd ?? root, env: o.env, stdin: o.stdin, timeoutMs, max: o.maxBytes ?? DEFAULT_RUN_MAX },
          limit.signal
        );
      } catch (e) {
        // `run` never throws for a failed command, and a host that did not answer is one: no answer
        // in time reads as a timeout (callers already treat that as "not answered"), anything else —
        // a host never reached — as a command that could not start, with the reason.
        const why = e instanceof Error ? e.message : String(e);
        return limit.signal.aborted
          ? { code: null, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: true, noAnswer: true }
          : { code: null, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false, spawnError: why, noAnswer: true };
      } finally {
        clearTimeout(timer);
      }
      return {
        code: r.code,
        output: r.output,
        stderr: r.stderr ?? '',
        truncated: r.truncated === true,
        timedOut: r.timedOut === true,
        ...(r.spawnError ? { spawnError: r.spawnError } : {}),
      };
    },
    stat: (p) => host.stat(p, REMOTE_OP_TIMEOUT_MS),
    listDir: (p) => host.listDir(p, REMOTE_OP_TIMEOUT_MS),
    readFile: (p, maxBytes) => host.readFile(p, maxBytes, REMOTE_OP_TIMEOUT_MS),
    readPieces: (p, max, offset) => host.readPieces(p, max, REMOTE_OP_TIMEOUT_MS, offset),
    async writeFile(p, data, expect) {
      if (data.length > EDIT_WRITE_MAX) return writeInPieces(host, p, data, expect);
      const r = await host.editWrite(p, data, expect, REMOTE_OP_TIMEOUT_MS);
      if (r.ok) return { mtimeMs: r.mtimeMs, size: r.size };
      throw new WorkspaceConflictError(
        `${p} changed since it was read`,
        r.exists,
        r.size,
        r.mtimeMs
      );
    },
    mkdirp: (p) => host.mkdirp(p, undefined, REMOTE_OP_TIMEOUT_MS),
    rename: (from, to, owned = root) => host.renameEntry(from, to, owned, REMOTE_OP_TIMEOUT_MS),
    remove: (p, owned = root) => host.removeEntry(p, owned, REMOTE_OP_TIMEOUT_MS),
  };
}

/** A piece of a write larger than one frame: small enough that a slow link answers each in time. */
const WRITE_PIECE = 1 << 20;
/** How long a write that was given up goes on waiting for the host, to delete what it left there. */
const TAKE_BACK_MS = 10 * 60_000;

/**
 * A new file larger than one frame: written in pieces beside its place under a hidden name, then
 * renamed into it, which the helper refuses where something is — so nobody sees half a file, and a
 * file that is there is never touched. It cannot replace one: these operations neither follow the
 * link nor keep the mode, and `editWrite`, which does, is a single frame.
 */
async function writeInPieces(
  host: HostOps,
  p: string,
  data: Uint8Array,
  expect: WorkspaceWriteExpect
): Promise<WorkspaceWriteResult> {
  const before = await host.stat(p, REMOTE_OP_TIMEOUT_MS);
  if (before.dir) throw new Error(`${p} is a directory`);
  if (before.exists) throw taken(host, p, before, expect);
  if (!expect.missing && !expect.force) throw new WorkspaceConflictError(`${p} is gone`, false);
  const dir = path.posix.dirname(p);
  // The helper's plain write would make the directory, and its rename has nothing to stay inside in `/`.
  if (!(await host.stat(dir, REMOTE_OP_TIMEOUT_MS)).dir) throw new Error(`${dir} is not a directory`);
  if (dir === '/') throw new Error(`a file over ${EDIT_WRITE_MAX >> 20} MiB cannot be written directly into / on ${host.id}`);

  const tmp = path.posix.join(dir, `.fleetherd-upload-${randomUUID()}`);
  let last: Promise<void> = Promise.resolve();
  let moving = false;
  const send = (request: Promise<void>): Promise<void> => {
    last = request;
    return answered(host, request);
  };
  try {
    for (let off = 0; off < data.length; off += WRITE_PIECE) {
      const piece = data.subarray(off, off + WRITE_PIECE);
      // 0666 is what the umask is applied to, as for any new file.
      await send(host.writeFile(tmp, piece, 0o666, { append: off > 0, timeoutMs: TAKE_BACK_MS }));
    }
    const { size = 0, mtimeMs = 0 } = await host.stat(tmp, REMOTE_OP_TIMEOUT_MS);
    if (size !== data.length) throw new Error(`${size} of ${data.length} bytes arrived on ${host.id}`);
    moving = true;
    await send(moveIntoPlace(host, tmp, p, dir, expect));
    return { mtimeMs, size };
  } catch (e) {
    void takeBack(host, tmp, dir, last).then((removed) => {
      if (moving && removed === false) console.warn(`[workspace] ${host.id}: ${p} arrived after its upload was given up`);
    });
    throw e;
  }
}

function taken(host: HostOps, p: string, there: WorkspaceStat, expect: WorkspaceWriteExpect): Error {
  if (expect.missing && !expect.force) {
    return new WorkspaceConflictError(`${p} already exists`, true, there.size, there.mtimeMs);
  }
  return new WorkspaceReplaceError(
    `${p} already exists, and a file over ${EDIT_WRITE_MAX >> 20} MiB cannot replace one on ${host.id}: delete it first, or use another name`,
    EDIT_WRITE_MAX
  );
}

async function moveIntoPlace(host: HostOps, tmp: string, p: string, dir: string, expect: WorkspaceWriteExpect): Promise<void> {
  try {
    await host.renameEntry(tmp, p, dir, TAKE_BACK_MS);
  } catch (e) {
    const there = await host.stat(p, REMOTE_OP_TIMEOUT_MS);
    if (!there.exists) throw e;
    if ((await host.stat(tmp, REMOTE_OP_TIMEOUT_MS)).exists) throw taken(host, p, there, expect);
    // It is in place, and only the answer was lost: what is there is ours, not a conflict.
  }
}

/** `request`'s answer, or an error once the person has waited long enough; the request itself goes on. */
async function answered(host: HostOps, request: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${host.id} did not answer within ${REMOTE_OP_TIMEOUT_MS / 1000} s`)),
      REMOTE_OP_TIMEOUT_MS
    );
  });
  try {
    await Promise.race([request, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Delete what a failed write left. Only once its last request has settled: the helper runs each
 * request on its own, so one still on its way after the deletion would make the file again. Answers
 * whether there was anything to delete; undefined when it could not be done, which is logged.
 */
async function takeBack(host: HostOps, tmp: string, dir: string, last: Promise<void>): Promise<boolean | undefined> {
  await last.catch(() => undefined);
  try {
    return (await host.removeEntry(tmp, dir, TAKE_BACK_MS)).removed;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    console.warn(`[workspace] ${host.id}: ${tmp}, left by an upload that failed, could not be deleted: ${why}`);
    return undefined;
  }
}

export function localWorkspace(root: string): Workspace {
  return {
    host: 'local',
    root,
    run: (argv, o = {}) => runLocal(argv, { ...o, cwd: o.cwd ?? root }),
    async stat(p) {
      try {
        const st = await fs.promises.stat(p);
        return {
          exists: true,
          dir: st.isDirectory(),
          size: st.size,
          mtimeMs: Math.trunc(st.mtimeMs),
          mode: st.mode & 0o777,
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
        throw e;
      }
    },
    async listDir(p) {
      const names = await fs.promises.readdir(p);
      const out: Array<{ name: string; dir: boolean }> = [];
      for (const name of names) {
        try {
          out.push({ name, dir: (await fs.promises.stat(path.join(p, name))).isDirectory() });
        } catch {
          // A broken link, or gone since the listing — the host skips it too.
        }
      }
      return out;
    },
    async readFile(p, maxBytes) {
      const st = await fs.promises.stat(p);
      if (st.isDirectory()) throw new Error(`${p} is a directory`);
      if (st.size > maxBytes) throw new Error(`${p} is ${st.size} bytes, over the ${maxBytes}-byte limit`);
      return fs.promises.readFile(p);
    },
    async *readPieces(p, max, startOffset = 0) {
      if (max <= 0) return;
      const fh = await fs.promises.open(p, 'r');
      try {
        const end = startOffset + max;
        for (let at = startOffset; at < end; ) {
          const { bytesRead, buffer } = await fh.read(Buffer.allocUnsafe(Math.min(LOCAL_PIECE, end - at)), 0, null, at);
          if (bytesRead === 0) return;
          at += bytesRead;
          yield buffer.subarray(0, bytesRead);
        }
      } finally {
        await fh.close();
      }
    },
    /**
     * The same three rules the host keeps (remote/ops.go opEditWrite), because the editor must not
     * behave differently on the two machines it can be pointed at: through the link, keep the mode,
     * refuse a stale version. A local write has one extra thing to be careful of — `fs.rename`
     * replaces whatever is at the destination, including a symlink — so the target is resolved
     * first, exactly as the host resolves it.
     */
    async writeFile(p, data, expect) {
      const target = await resolveThroughLink(p);
      const before = await statOrNull(target);
      if (before?.isDirectory()) throw new Error(`${p} is a directory`);
      await assertExpected(p, target, before, expect);
      const dir = path.dirname(target);
      const di = await statOrNull(dir);
      if (!di?.isDirectory()) throw new Error(`${dir} is not a directory`);
      const tmp = await writeBeside(target, data, before);
      try {
        // Last look before the rename, the same size, mtime and hash the check above accepted: the
        // window is then the gap between here and the rename, not the whole write and fsync. This is
        // an advisory check, not a CAS — nothing stops a writer landing in that gap.
        if (!expect.force) await assertStillExpected(p, target, before, expect);
        await fs.promises.rename(tmp, target);
      } catch (e) {
        await fs.promises.rm(tmp, { force: true });
        throw e;
      }
      const after = await fs.promises.stat(target);
      return { mtimeMs: Math.trunc(after.mtimeMs), size: after.size };
    },
    async mkdirp(p) {
      await fs.promises.mkdir(p, { recursive: true, mode: 0o755 });
    },
    async rename(from, to, owned = root) {
      if (!withinOwned(from, owned) || !withinOwned(to, owned)) {
        throw new Error(`refusing to rename ${from} to ${to}: not both under ${owned}`);
      }
      await fs.promises.lstat(from);
      try {
        await fs.promises.lstat(to);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        await fs.promises.rename(from, to);
        return;
      }
      throw new Error(`refusing to rename ${from} to ${to}: something is already there`);
    },
    async remove(p, owned = root) {
      if (!withinOwned(p, owned)) throw new Error(`refusing to remove ${p}: not under ${owned}`);
      let st;
      try {
        st = await fs.promises.lstat(p); // lstat: a link goes, its target stays
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { removed: false };
        throw e;
      }
      try {
        if (st.isDirectory()) await fs.promises.rmdir(p);
        else await fs.promises.unlink(p);
      } catch (e) {
        // The errno, not the words: a directory that still holds something is an answer, and the
        // host says the same thing by ENOTEMPTY (EEXIST on the BSDs).
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') return { removed: false, notEmpty: true };
        throw e;
      }
      return { removed: true };
    },
  };
}

/** `p` itself if it is not a symlink, and the file it points at if it is. */
async function resolveThroughLink(p: string): Promise<string> {
  let st;
  try {
    st = await fs.promises.lstat(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return p;
    throw e;
  }
  // A link whose target is gone fails here, as it does on the host: writing through it would
  // otherwise replace the link with a regular file, which is the one thing this write must not do.
  return st.isSymbolicLink() ? fs.promises.realpath(p) : p;
}

/** Refuse a write whose expectation the file no longer meets. Throws `WorkspaceConflictError`. */
async function assertExpected(
  p: string,
  target: string,
  before: Stats | null,
  expect: WorkspaceWriteExpect
): Promise<void> {
  if (expect.force) return;
  if (expect.missing) {
    if (before) throw new WorkspaceConflictError(`${p} already exists`, true, before.size, Math.trunc(before.mtimeMs));
    return;
  }
  if (!before) throw new WorkspaceConflictError(`${p} is gone`, false);
  if (before.size !== expect.size || Math.trunc(before.mtimeMs) !== expect.mtimeMs) {
    throw new WorkspaceConflictError(`${p} changed since it was read`, true, before.size, Math.trunc(before.mtimeMs));
  }
  if (expect.sha256 && (await sha256File(target)) !== expect.sha256) {
    throw new WorkspaceConflictError(`${p} changed since it was read`, true, before.size, Math.trunc(before.mtimeMs));
  }
}

/** The same check repeated immediately before the rename, to shrink the advisory window. */
async function assertStillExpected(
  p: string,
  target: string,
  before: Stats | null,
  expect: WorkspaceWriteExpect
): Promise<void> {
  const now = await statOrNull(target);
  let raced: boolean;
  if (!before) {
    raced = Boolean(now);
  } else {
    raced = !now || now.size !== before.size || Math.trunc(now.mtimeMs) !== Math.trunc(before.mtimeMs);
    // A hash that cannot be taken is the file being unreadable or gone since the check: treat it
    // exactly as the host does (raced, so a conflict), not as a failed write.
    if (!raced && expect.sha256) raced = !(await sameContent(target, expect.sha256));
  }
  if (!raced) return;
  throw new WorkspaceConflictError(
    `${p} changed since it was read`,
    Boolean(now),
    now?.size,
    now ? Math.trunc(now.mtimeMs) : undefined
  );
}

/**
 * Write `data` beside `target` under a random name and fsync it. Returns the temporary's path; the
 * caller renames or removes it. `wx` is O_CREATE|O_EXCL: a collision is an error rather than two
 * writers sharing a temp. 0o666 rather than 0o600, so the umask decides what a new file gets, as it
 * does for any file the person creates; an existing file's mode is put back.
 */
async function writeBeside(target: string, data: Uint8Array, before: Stats | null): Promise<string> {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.tmp-${randomUUID().slice(0, 12)}`);
  const fh = await fs.promises.open(tmp, 'wx', 0o666);
  try {
    await fh.writeFile(data);
    if (before) await fh.chmod(before.mode & 0o777);
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => {});
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
  await fh.close();
  return tmp;
}

/** The hex SHA-256 of a file's bytes — the editor's content version. */
async function sha256File(p: string): Promise<string> {
  return createHash('sha256').update(await fs.promises.readFile(p)).digest('hex');
}

/**
 * Whether `p` still holds the bytes with this hash. Any failure to read it answers false, so the
 * last check before a rename treats an unreadable file as a conflict — the same answer the host
 * gives — rather than as a failed write.
 */
export async function sameContent(p: string, expected: string): Promise<boolean> {
  try {
    return (await sha256File(p)) === expected;
  } catch {
    return false;
  }
}

async function statOrNull(p: string): Promise<Stats | null> {
  try {
    return await fs.promises.stat(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** Strictly inside — the same rule the host's `within` applies, so both refuse alike. */
function withinOwned(p: string, owned: string): boolean {
  const clean = path.resolve(p);
  const base = path.resolve(owned);
  return clean.startsWith(base + path.sep);
}

/** Keeps the last `max` bytes written to it — the host's ring (ops.go), so both sides cut alike. */
class Tail {
  private parts: Buffer[] = [];
  private size = 0;
  truncated = false;
  constructor(private readonly max: number) {}
  push(b: Buffer): void {
    this.parts.push(b);
    this.size += b.length;
    while (this.size > this.max && this.parts.length > 0) {
      const head = this.parts[0] as Buffer;
      const over = this.size - this.max;
      this.truncated = true;
      if (head.length <= over) {
        this.parts.shift();
        this.size -= head.length;
      } else {
        this.parts[0] = head.subarray(over);
        this.size -= over;
      }
    }
  }
  get(): Buffer {
    return Buffer.concat(this.parts);
  }
}

function runLocal(argv: readonly string[], o: WorkspaceRunOptions): Promise<WorkspaceRunResult> {
  const [cmd, ...args] = argv;
  if (!cmd) return Promise.resolve({ code: null, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false, spawnError: 'empty argv' });
  return new Promise((resolve) => {
    const out = new Tail(o.maxBytes ?? DEFAULT_RUN_MAX);
    const err = new Tail(STDERR_MAX);
    let timedOut = false;
    let spawnError: string | undefined;
    const child = spawn(cmd, args, {
      cwd: o.cwd,
      env: { ...process.env, ...o.env },
      stdio: [o.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (child.pid !== undefined) o.onSpawn?.(child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, o.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
    child.stdout?.on('data', (b: Buffer) => out.push(b));
    child.stderr?.on('data', (b: Buffer) => err.push(b));
    // A child that exits before reading all of its stdin would otherwise fail the promise with EPIPE.
    child.stdin?.on('error', () => {});
    if (o.stdin !== undefined) child.stdin?.end(o.stdin);
    child.on('error', (e) => {
      spawnError = e.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: spawnError ? null : code,
        output: out.get(),
        stderr: err.get().toString('utf8'),
        truncated: out.truncated,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
      });
    });
  });
}
