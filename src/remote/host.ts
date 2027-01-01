import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { HostConnection, type RemoteArch, type RemoteBinary, type Transport, type Welcome } from './connection.js';
import type { FrameHeader } from './frame.js';
import type { LinkState } from './link.js';

/**
 * A remote host as the daemon sees it: start processes there, read and write its files, run
 * commands — the things the gateway does on its own disk for a local agent, over one reliable link
 * (connection.ts). See remote/README.md for the protocol underneath.
 *
 * Every call works the same whether the link is up or down at that moment: requests queue and are
 * delivered on reconnect, and a process keeps running on the host meanwhile. The one exception is a
 * host this gateway has never reached: the first request then waits for that first connection, and
 * fails with its reason if it cannot be made — a typo in an address should say so, not hang.
 */

/** Stdin and command output are framed in pieces of at most this, so one big write (a prompt with a
 *  picture in it) cannot hold up everything else sharing the link. */
const CHUNK = 1 << 20;
/** Files cross in pieces of this (a frame body is capped at 16 MiB). */
const FILE_CHUNK = 8 << 20;
/** The most one `editWrite` carries: it is a single frame, checked and renamed into place in one step. */
export const EDIT_WRITE_MAX = FILE_CHUNK;
/** What `readPieces` asks for at a time: small enough that a slow link answers each within its timeout. */
const PIECE = 1 << 20;
/** Only bare `fleetherd mcp` is a long-lived session that can cross a restart; every other command is one-shot. */
export function isMcpCli(argv: readonly string[]): boolean {
  return argv.length === 1 && argv[0] === 'mcp';
}
const CLI_RESTART_UNKNOWN = 'fleetherd: the gateway is restarting; the command outcome is unknown\n';

export interface SpawnOptions {
  cwd?: string;
  /** Set on top of the host's login environment (NOT the gateway's — see remote/shellenv.go). */
  env?: Record<string, string | undefined>;
  unset?: string[];
}

export interface RunOptions {
  argv?: string[];
  /** Run as `bash -lc <bash>` instead of argv — the shape of a hook or a scheduled `--bash` task. */
  bash?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  unset?: string[];
  timeoutMs?: number;
  /** Interleave stderr into the output, as a log file would have it. */
  merge?: boolean;
  /** Keep at most this much output — its end. */
  max?: number;
  /**
   * Written to the child's stdin, then closed. Absent leaves stdin at /dev/null, which is what
   * every other caller wants; a one-shot `agy -p` reads its prompt here instead of argv, where a
   * single argument is capped at 128 KB (MAX_ARG_STRLEN) — a long Chinese conversation plus the
   * skills it used is easily more.
   */
  stdin?: Uint8Array | string;
}

/** How long a request puts up with its host being away; without this, for as long as that lasts. */
export interface Patience {
  /** For a connection to go out on. */
  connectMs: number;
  /** For its answer, counted from when it went out, outages included. */
  answerMs: number;
}

/** A request ran out of `Patience`. Not `sent`, the host never hears of it; `sent`, it may have carried it out. */
export class HostAwayError extends Error {
  constructor(
    readonly host: string,
    readonly sent: boolean
  ) {
    super(sent ? `host "${host}" gave no answer in time` : `host "${host}" is offline`);
  }
}

export interface RunResult {
  code: number | null;
  signal?: string;
  timedOut?: boolean;
  cancelled?: boolean;
  truncated?: boolean;
  spawnError?: string;
  stderr?: string;
  output: Buffer;
}

export interface CliRequest {
  argv: string[];
  /** The directory the agent ran `fleetherd` in, on the host. */
  cwd: string;
  token: string;
  /** FLEETHERD_CWD / FLEETHERD_IPC_TIMEOUT_MS from the caller's environment, when set. */
  env: Record<string, string>;
  host: RemoteHost;
}

export interface CliIO {
  out(fd: 1 | 2, data: Buffer): void;
  exit(code: number): void;
}

export interface CliSession {
  write(data: Buffer): void;
  end(): void;
  kill(): void;
}

/**
 * Runs a reverse command an agent on the host invoked (its `fleetherd …`, or the native-tools server
 * `fleetherd mcp`). Supplied by the daemon, which owns the CLI it runs it with.
 */
export type CliBridge = (req: CliRequest, io: CliIO) => CliSession;

/**
 * What a relay does with a response it was asked to show the gateway (remote/relay.go): the body to
 * serve instead, or undefined to serve it as it came.
 */
export type RelayTransform = (path: string, body: Buffer) => Buffer | undefined | Promise<Buffer | undefined>;

/** Called when a tagged request through a relay receives any observed response header. */
export type RelayHeaderObserver = (tag: string, headers: Record<string, string>) => void;

export interface RemoteHostOptions {
  id: string;
  ns: string;
  epoch: string;
  transport: Transport;
  binary(arch: RemoteArch): RemoteBinary | undefined;
  cli?: CliBridge;
  /** What the previous gateway process left running here (handOver); its epoch replaces `epoch`. */
  handover?: HostHandover;
}

/** The fields of a `cli-open` a session is started from — and restarted from after a handover. */
export type CliOpen = Pick<CliRequest, 'argv' | 'cwd' | 'token' | 'env'>;

/**
 * What one gateway process leaves for the next on a host it is not stopping (handOver): the link to
 * resume, the process ids still in use, and the processes and reverse-command sessions to carry on.
 * `tail` is what came in after the last newline — half a line the next reader has to start with.
 * Plain JSON, base64 for bytes: it is written to a file between the two processes.
 */
export interface HostHandover {
  epoch: string;
  link: LinkState;
  seq: number;
  children: Array<{ id: string; pid?: number; tail?: string }>;
  clis: Array<CliOpen & { cid: string; tail?: string }>;
  /** `run` requests still under way, whose answer the next process claims (takeBackRun). Absent from an older gateway. */
  runs?: string[];
}

/** What a restart keeps running on a host: processes, native-tools sessions, `run` requests. */
export interface HostKeep {
  child(id: string): boolean;
  cli(token: string, argv: readonly string[]): boolean;
  run?(rid: string): boolean;
}

interface OpenCli {
  session: CliSession;
  open: CliOpen;
  /** Bytes after the last newline written to the session (see HostHandover). */
  tail: Buffer;
  /** Stop answering for it: it is being handed over, and its next process answers instead. */
  hush(): void;
}

interface PendingRpc {
  resolve(v: { res: Record<string, unknown>; body: Buffer }): void;
  reject(e: Error): void;
  /** On the link yet — until then it is in `unsent`, and no daemon has heard of it. */
  sent: boolean;
}

export class RemoteHost extends EventEmitter {
  readonly conn: HostConnection;
  private readonly children = new Map<string, RemoteChild>();
  private readonly rpcs = new Map<string, PendingRpc>();
  private readonly clis = new Map<string, OpenCli>();
  /** Processes the previous gateway process handed over, until the session that ran them takes one. */
  private readonly handedOver = new Map<string, RemoteChild>();
  /** `run` requests the previous gateway process handed over, until the run they belong to claims one. */
  private readonly handedOverRuns = new Map<string, Promise<{ res: Record<string, unknown>; body: Buffer }>>();
  /** The transform each relay id answers its `relay-req` frames with (see relay()). */
  private readonly relayTransforms = new Map<string, RelayTransform>();
  /** Header observers per relay id for `relay-hdr` notifications. */
  private readonly relayHeaderObservers = new Map<string, RelayHeaderObserver>();
  /** New processes and requests waiting for a connection to go out on (see whenUp). */
  private readonly unsent: Array<() => void> = [];
  private seq = 0;

  constructor(private readonly opts: RemoteHostOptions) {
    super();
    const handover = opts.handover;
    this.conn = new HostConnection(
      { hostId: opts.id, ns: opts.ns, transport: opts.transport, binary: (a) => opts.binary(a) },
      handover?.epoch ?? opts.epoch,
      handover?.link
    );
    this.conn.on('frame', (h: FrameHeader, body: Buffer) => this.onFrame(h, body));
    this.conn.on('reset', () => this.onReset());
    this.conn.on('down', (reason: string) => this.emit('down', reason));
    this.conn.on('up', (resumed: boolean) => {
      for (const send of this.unsent.splice(0)) send();
      this.emit('up', resumed);
    });
    if (handover) this.takeOver(handover);
  }

  /** The epoch this host's daemon knows this gateway by — the previous process's, after a handover. */
  get epoch(): string {
    return this.conn.epoch;
  }

  /**
   * Put a new process or request on the link: now if a connection is up, else once one is.
   *
   * Not queued in the link meanwhile, the way the frames of something already running are. A
   * connection that comes back to a daemon that restarted (`reset`) has to fail everything the old
   * one was given, and the link cannot tell what that was from what nobody has seen yet — so the
   * request that set off the reconnect was failed as "restarted" too. That is every request after a
   * quiet spell: the gateway closes an idle connection, the host's daemon exits ten minutes later,
   * and the next one finds a new daemon. Its first casualty was the directory listing behind a bare
   * `/cc`, which then answered without its menu (2026-10-30).
   */
  private whenUp(send: () => void): void {
    if (this.conn.isUp) send();
    else this.unsent.push(send);
  }

  get id(): string {
    return this.opts.id;
  }

  get isUp(): boolean {
    return this.conn.isUp;
  }

  ready(): Promise<Welcome> {
    return this.conn.ready();
  }

  /** Where things are on the host; needs its welcome (ready()). */
  paths(w: Welcome): { binDir: string; shim: string; socket: string; home: string } {
    const root = `${w.home}/.fleetherd/remote`;
    const binDir = `${root}/${w.version}/bin`;
    return { binDir, shim: `${binDir}/fleetherd`, socket: `${root}/run/${this.opts.ns}/daemon.sock`, home: w.home };
  }

  close(): void {
    this.conn.close();
  }

  // ── processes ───────────────────────────────────────────────────────────────────────────────

  /**
   * Start `command` on the host. Returns at once with a child_process-shaped handle; a failure to
   * start (no such command, an unreachable host on first contact) arrives as its `error` + `exit`,
   * the way a local spawn reports ENOENT.
   */
  spawn(command: string, args: string[], opts: SpawnOptions = {}): RemoteChild {
    this.seq += 1;
    const id = `p${this.seq}`;
    const child = new RemoteChild(this, id);
    this.children.set(id, child);
    this.conn.hold();
    const open = (): void =>
      this.whenUp(() =>
        child.open({ t: 'spawn', id, cmd: command, args, cwd: opts.cwd, env: definedOnly(opts.env), unset: opts.unset })
      );
    if (this.conn.welcome) open();
    else this.conn.ready().then(open, (e: Error) => this.finishChild(id, null, null, e.message));
    return child;
  }

  /**
   * Reach an agent that is already running at `address` (`host:port`) from the host, over TCP:
   * the connection stands in for a process (remote/proc.go connect) — its bytes are stdout, stdin
   * is written to it, SIGTERM half-closes it after what was queued, and its closing is the exit.
   */
  connect(address: string): RemoteChild {
    this.seq += 1;
    const id = `p${this.seq}`;
    const child = new RemoteChild(this, id);
    this.children.set(id, child);
    this.conn.hold();
    const open = (): void => this.whenUp(() => child.open({ t: 'spawn', id, connect: address }));
    if (this.conn.welcome) open();
    else this.conn.ready().then(open, (e: Error) => this.finishChild(id, null, null, e.message));
    return child;
  }

  /** @internal — RemoteChild's way onto the link. */
  sendFrame(h: FrameHeader, body?: Uint8Array): void {
    this.conn.send(h, body);
  }

  private finishChild(id: string, code: number | null, signal: string | null, error?: string): void {
    const child = this.children.get(id);
    if (!child) return;
    this.children.delete(id);
    this.handedOver.delete(id);
    this.conn.release();
    child.exited(code, signal, error);
  }

  // ── operations ──────────────────────────────────────────────────────────────────────────────

  /**
   * One operation on the host. `timeoutMs` bounds the whole wait — including an outage — for
   * callers with a person waiting on a menu; the operation is cancelled on the host if it ran out.
   * `patience` bounds the wait before it goes out and the one after apart, and rejects with HostAwayError.
   */
  async rpc(
    op: string,
    fields: Omit<FrameHeader, 't' | 'op' | 'rid'> = {},
    body?: Uint8Array,
    opts: { timeoutMs?: number; signal?: AbortSignal; onSent?: (rid: string) => void; patience?: Patience } = {}
  ): Promise<{ res: Record<string, unknown>; body: Buffer }> {
    if (!this.conn.welcome) await this.conn.ready();
    this.seq += 1;
    const rid = `r${this.seq}`;
    this.conn.hold();
    const settled = new Promise<{ res: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
      this.rpcs.set(rid, { resolve, reject, sent: false });
    });
    const { patience } = opts;
    let away = patience && setTimeout(() => this.cancelRpc(rid, new HostAwayError(this.id, false)), patience.connectMs);
    this.whenUp(() => {
      const p = this.rpcs.get(rid);
      if (!p) return; // timed out or cancelled while it waited
      p.sent = true;
      clearTimeout(away);
      away = patience && setTimeout(() => this.cancelRpc(rid, new HostAwayError(this.id, true)), patience.answerMs);
      this.conn.send({ ...fields, t: 'rpc', op, rid }, body);
      opts.onSent?.(rid);
    });
    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => this.cancelRpc(rid, new Error(`${op} on host "${this.id}" took longer than ${opts.timeoutMs}ms`)), opts.timeoutMs)
        : undefined;
    return this.awaitRpc(rid, settled, opts.signal, `${op} on host "${this.id}" was cancelled`).finally(() => {
      clearTimeout(timer);
      clearTimeout(away);
    });
  }

  /**
   * Whether the host answers within `ms` (without one: in the end), the wait for a lost connection
   * included. A round trip, because a connection whose host has just gone still reads as up. A host
   * never reached rejects at once with its reason, like any first request.
   */
  async answers(ms: number | undefined, signal?: AbortSignal): Promise<boolean> {
    if (!this.conn.welcome) await this.conn.ready();
    return this.rpc('stat', { path: '/' }, undefined, { ...(ms !== undefined ? { timeoutMs: ms } : {}), ...(signal ? { signal } : {}) }).then(
      () => true,
      () => this.isUp // refused by the host, or lost with a daemon that restarted: it is there
    );
  }

  private async awaitRpc<T>(rid: string, settled: Promise<T>, signal: AbortSignal | undefined, why: string): Promise<T> {
    const onAbort = (): void => this.cancelRpc(rid, new Error(why));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await settled;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private cancelRpc(rid: string, why: Error): void {
    const p = this.rpcs.get(rid);
    if (!p) return;
    this.rpcs.delete(rid);
    this.conn.release();
    if (p.sent) this.conn.send({ t: 'rpc-cancel', rid });
    p.reject(why);
  }

  async stat(path: string, timeoutMs?: number): Promise<{ exists: boolean; dir?: boolean; size?: number; mtimeMs?: number; mode?: number }> {
    const { res } = await this.rpc('stat', { path }, undefined, { timeoutMs });
    return res as { exists: boolean; dir?: boolean; size?: number; mtimeMs?: number; mode?: number };
  }

  async listDir(path: string, timeoutMs?: number): Promise<Array<{ name: string; dir: boolean }>> {
    const { res } = await this.rpc('listDir', { path }, undefined, { timeoutMs });
    return (res.entries as Array<{ name: string; dir: boolean }> | undefined) ?? [];
  }

  /**
   * Every file under `path`, relative and slash-separated (remote/ops.go opListFiles). Symlinks are
   * listed as entries, not followed — what the managed-skill prune needs to see the whole copy.
   */
  async listFiles(path: string, timeoutMs?: number): Promise<string[]> {
    const { res } = await this.rpc('listFiles', { path }, undefined, { timeoutMs });
    return (res.files as string[] | undefined) ?? [];
  }

  /**
   * Remove one file or directory tree, only if it is strictly inside `owned` (remote/ops.go
   * opRemovePath). Used for a managed skill's copy and for the files a new version no longer has;
   * the guard is what keeps a path in the copy from becoming a delete in the operator's home.
   */
  async removePath(path: string, owned: string): Promise<{ removed: boolean; path: string }> {
    const { res } = await this.rpc('removePath', { path, owned });
    return res as { removed: boolean; path: string };
  }

  async mkdirp(path: string, mode?: number, timeoutMs?: number): Promise<void> {
    await this.rpc('mkdirp', { path, mode }, undefined, { timeoutMs });
  }

  /** Read a whole file, refusing one larger than `maxBytes`. `timeoutMs` bounds each piece. */
  async readFile(path: string, maxBytes: number, timeoutMs?: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const { res, body } = await this.rpc('readFile', { path, offset, max: FILE_CHUNK }, undefined, { timeoutMs });
      const size = Number(res.size ?? 0);
      if (size > maxBytes) throw new Error(`${path} is ${size} bytes, over the ${maxBytes}-byte limit`);
      parts.push(body);
      offset += body.length;
      if (offset >= size || body.length === 0) break;
    }
    return Buffer.concat(parts);
  }

  /** Up to `max` bytes of a file from `startOffset`, a piece at a time, so nobody holds it whole. `timeoutMs` bounds each piece. */
  async *readPieces(path: string, max: number, timeoutMs?: number, startOffset = 0): AsyncGenerator<Buffer> {
    const end = startOffset + max;
    for (let offset = startOffset; offset < end; ) {
      const { body } = await this.rpc('readFile', { path, offset, max: Math.min(PIECE, end - offset) }, undefined, { timeoutMs });
      if (body.length === 0) return;
      offset += body.length;
      yield body;
    }
  }

  /**
   * The last `max` bytes of a file as whole lines — only those containing one of `grep`, and each
   * JSON line cut down to `fields` (dotted paths), when given. Both filters run on the host, so only
   * what is kept crosses the link.
   */
  async readTail(path: string, max: number, opts: { grep?: string[]; fields?: string[]; timeoutMs?: number } = {}): Promise<string> {
    const { body } = await this.rpc('readTail', { path, max, grep: opts.grep, fields: opts.fields }, undefined, {
      timeoutMs: opts.timeoutMs,
    });
    return body.toString('utf8');
  }

  /**
   * With `atomic`, the file is replaced in one step (remote/ops.go opWriteFileAtomic): for a file
   * an agent may be reading as it changes. That takes a single frame, so it is for small files only.
   * With `append`, `data` goes at its end. `timeoutMs` bounds each frame.
   */
  async writeFile(
    path: string,
    data: Uint8Array,
    mode?: number,
    opts: { atomic?: boolean; append?: boolean; timeoutMs?: number } = {}
  ): Promise<void> {
    const { append = false, timeoutMs } = opts;
    if (opts.atomic) {
      if (data.length > FILE_CHUNK) throw new Error(`an atomic write takes one frame: ${data.length} bytes is over ${FILE_CHUNK}`);
      await this.rpc('writeFile', { path, mode, atomic: true }, data, { timeoutMs });
      return;
    }
    if (data.length === 0) {
      await this.rpc('writeFile', { path, mode, append }, data, { timeoutMs });
      return;
    }
    for (let off = 0; off < data.length; off += FILE_CHUNK) {
      await this.rpc('writeFile', { path, mode, append: append || off > 0 }, data.subarray(off, off + FILE_CHUNK), { timeoutMs });
    }
  }

  /**
   * The editor's write (remote/ops.go opEditWrite), and the three ways it differs from
   * `writeFile(…, {atomic: true})`: it writes through a symlink to the file it points at, keeps the
   * file's mode (a new file gets the umask default), and refuses to replace a file whose size or
   * mtime is not the one the caller last saw. A refusal is a conflict the caller can offer the
   * person — reload, overwrite, cancel — not an error, so it comes back as an answer, not a throw.
   */
  async editWrite(
    path: string,
    data: Uint8Array,
    expect: { mtimeMs?: number; size?: number; sha256?: string; missing?: boolean; force?: boolean },
    timeoutMs?: number
  ): Promise<
    | { ok: true; mtimeMs: number; size: number }
    | { ok: false; conflict: true; exists: boolean; size?: number; mtimeMs?: number }
  > {
    if (data.length > EDIT_WRITE_MAX) throw new Error(`one edit takes one frame: ${data.length} bytes is over ${EDIT_WRITE_MAX}`);
    const { res } = await this.rpc(
      'editWrite',
      {
        path,
        mtimeMs: expect.mtimeMs,
        size: expect.size,
        sha256: expect.sha256,
        expectMissing: expect.missing === true,
        force: expect.force === true,
      },
      data,
      { timeoutMs }
    );
    return res as
      | { ok: true; mtimeMs: number; size: number }
      | { ok: false; conflict: true; exists: boolean; size?: number; mtimeMs?: number };
  }

  /** Write one piece of a daemon-tracked staged upload beside the resolved target (remote/ops.go opStageWrite). */
  async stageWrite(
    id: string,
    path: string,
    offset: number,
    data: Uint8Array,
    timeoutMs?: number
  ): Promise<{ size: number }> {
    if (data.length > FILE_CHUNK) throw new Error(`one staged piece takes one frame: ${data.length} bytes is over ${FILE_CHUNK}`);
    const { res } = await this.rpc('stageWrite', { id, path, offset }, data, { timeoutMs });
    return { size: typeof res.size === 'number' ? res.size : 0 };
  }

  /** Finalize a staged upload with the same symlink, mode, and version checks as `editWrite` (remote/ops.go opStageCommit). */
  async stageCommit(
    id: string,
    path: string,
    totalBytes: number,
    expect: { mtimeMs?: number; size?: number; sha256?: string; missing?: boolean; force?: boolean },
    timeoutMs?: number
  ): Promise<
    | { ok: true; mtimeMs: number; size: number }
    | { ok: false; conflict: true; exists: boolean; size?: number; mtimeMs?: number }
  > {
    const { res } = await this.rpc(
      'stageCommit',
      {
        id,
        path,
        offset: totalBytes,
        mtimeMs: expect.mtimeMs,
        size: expect.size,
        sha256: expect.sha256,
        expectMissing: expect.missing === true,
        force: expect.force === true,
      },
      undefined,
      { timeoutMs }
    );
    return res as
      | { ok: true; mtimeMs: number; size: number }
      | { ok: false; conflict: true; exists: boolean; size?: number; mtimeMs?: number };
  }

  /** Discard a staged upload and remove its temp file (remote/ops.go opStageAbort). */
  async stageAbort(id: string, timeoutMs?: number): Promise<{ removed: boolean }> {
    const { res } = await this.rpc('stageAbort', { id }, undefined, { timeoutMs });
    return { removed: res.removed === true };
  }

  /** Move one entry within `owned` (remote/ops.go opRename). Refuses to overwrite. */
  async renameEntry(from: string, to: string, owned: string, timeoutMs?: number): Promise<void> {
    await this.rpc('rename', { path: from, target: to, owned }, undefined, { timeoutMs });
  }

  /**
   * Delete one file or one empty directory within `owned` (remote/ops.go opRemoveEntry). Answers
   * whether anything was there: deleting what is already gone is an answer, not an error, so the
   * page and the local half agree on it.
   */
  async removeEntry(path: string, owned: string, timeoutMs?: number): Promise<{ removed: boolean; notEmpty?: boolean }> {
    const { res } = await this.rpc('removeEntry', { path, owned }, undefined, { timeoutMs });
    return { removed: res.removed === true, ...(res.notEmpty === true ? { notEmpty: true } : {}) };
  }

  /**
   * Make `link` a symlink to `target` where `requires` exists. With `owned`, an existing symlink is
   * repointed only if it points inside that directory; one pointing elsewhere is the operator's and
   * comes back `occupied`, like a real file (remote/ops.go opEnsureLink).
   */
  async ensureLink(
    target: string,
    link: string,
    requires: string,
    owned?: string
  ): Promise<{ outcome: string; detail?: string; link: string }> {
    const { res } = await this.rpc('ensureLink', { target, path: link, requires, owned });
    return res as { outcome: string; detail?: string; link: string };
  }

  /**
   * Remove `link` if, and only if, it is a symlink pointing inside `owned` (remote/ops.go
   * opRemoveLink): `removed`, or `absent` / `kept` with nothing done.
   */
  async removeLink(link: string, owned: string): Promise<{ outcome: string; detail?: string; link: string }> {
    const { res } = await this.rpc('removeLink', { path: link, owned });
    return res as { outcome: string; detail?: string; link: string };
  }

  /**
   * Remove skill links of ours under `dir` that point into a version directory this host no longer
   * has (remote/ops.go sweepSkillLinks). Only symlinks into `~/.fleetherd/remote` are touched; a
   * real directory or a link pointing anywhere else is the operator's and stays. Answers with what
   * it removed, so the gateway can say so.
   */
  async sweepSkillLinks(dir: string): Promise<string[]> {
    const { res } = await this.rpc('sweepSkillLinks', { path: dir });
    return (res as { removed?: string[] }).removed ?? [];
  }

  /** Synchronize per-gateway plugin CLI shims in `run/<ns>/bin` on this host. */
  async syncPluginCli(
    names: readonly string[]
  ): Promise<{ active: string[]; skipped: Array<{ name: string; path: string }> }> {
    const { res } = await this.rpc('syncPluginCli', { argv: [...names] });
    const r = res as { active?: string[]; skipped?: Array<{ name: string; path: string }> } | undefined;
    return { active: r?.active ?? [], skipped: r?.skipped ?? [] };
  }

  /**
   * `onSent` is told the request's id once it is on the link: from then on a restart can leave it
   * running for the next process (handOver `keep.run`), which claims its answer with takeBackRun.
   */
  async run(o: RunOptions, signal?: AbortSignal, onSent?: (rid: string) => void, patience?: Patience): Promise<RunResult> {
    // A non-empty body IS the child's stdin (remote/ops.go opRun); no header field says so, so an
    // empty stdin and no stdin are the same thing — which is what every caller but the reviewer
    // means anyway.
    const stdin = o.stdin === undefined ? undefined : typeof o.stdin === 'string' ? Buffer.from(o.stdin, 'utf8') : o.stdin;
    return runResultOf(
      await this.rpc(
        'run',
        { argv: o.argv, bash: o.bash, cwd: o.cwd, env: definedOnly(o.env), unset: o.unset, timeoutMs: o.timeoutMs, merge: o.merge, max: o.max },
        stdin,
        { signal, ...(onSent ? { onSent } : {}), ...(patience ? { patience } : {}) }
      )
    );
  }

  /**
   * The answer to a `run` the previous gateway process handed over (HostHandover.runs); once. It
   * rejects if the host's daemon was replaced meanwhile, which took the command down with it, and
   * with HostAwayError once `answerMs` is over.
   */
  takeBackRun(rid: string, signal?: AbortSignal, answerMs?: number): Promise<RunResult> | undefined {
    const settled = this.handedOverRuns.get(rid);
    if (!settled) return undefined;
    this.handedOverRuns.delete(rid);
    const away = answerMs === undefined ? undefined : setTimeout(() => this.cancelRpc(rid, new HostAwayError(this.id, true)), answerMs);
    return this.awaitRpc(rid, settled, signal, `run on host "${this.id}" was cancelled`)
      .finally(() => clearTimeout(away))
      .then(runResultOf);
  }

  /**
   * A loopback relay on the host to `upstream` (remote/relay.go), for an agent whose endpoint an
   * environment variable can point at it; answers with the URL to put there. Responses on `paths`
   * come here first and are served as `transform` says; everything else is forwarded on the host and
   * never crosses the link. Asking again with the same id and spec returns the same relay, so this is
   * called at every spawn rather than remembered — a restarted daemon has none until asked.
   */
  async relay(
    id: string,
    upstream: string,
    paths: readonly string[],
    transform: RelayTransform,
    opts?: { observeHeaders?: readonly string[]; onHeaders?: RelayHeaderObserver }
  ): Promise<string> {
    this.relayTransforms.set(id, transform);
    if (opts?.onHeaders) this.relayHeaderObservers.set(id, opts.onHeaders);
    else this.relayHeaderObservers.delete(id);
    const { res } = await this.rpc('relay', {
      id,
      upstream,
      paths: [...paths],
      ...(opts?.observeHeaders?.length ? { observeHeaders: [...opts.observeHeaders] } : {}),
    });
    const url = res.url;
    if (typeof url !== 'string' || !url) throw new Error(`relay on host "${this.id}" answered without a URL`);
    return url;
  }

  /**
   * A response a relay was asked to show us. Always answered, so the agent waiting on it is never
   * held for the relay's whole wait: a body to serve instead, an empty one to serve the original, or
   * the error that stopped the transform (served as the original too, and logged on the host).
   */
  private async answerRelay(h: FrameHeader, body: Buffer): Promise<void> {
    const xid = h.xid ?? '';
    const transform = this.relayTransforms.get(h.id ?? '');
    try {
      const out = transform ? await transform(h.path ?? '', body) : undefined;
      this.conn.send({ t: 'relay-res', xid }, out);
    } catch (e) {
      this.conn.send({ t: 'relay-res', xid, error: (e as Error).message || String(e) });
    }
  }

  private handleRelayHeaders(h: FrameHeader): void {
    const observer = this.relayHeaderObservers.get(h.id ?? '');
    if (!observer || !h.tag || !h.headers) return;
    observer(h.tag, h.headers);
  }

  // ── frames from the host ────────────────────────────────────────────────────────────────────

  /** Every frame type the host sends, and what becomes of it. */
  private readonly handlers: Record<string, (h: FrameHeader, body: Buffer) => void> = {
    spawned: (h) => this.children.get(h.id ?? '')?.spawned(h.pid ?? 0),
    out: (h, body) => this.children.get(h.id ?? '')?.output(h.fd ?? 1, body),
    exit: (h) => this.finishChild(h.id ?? '', h.code ?? null, h.signal ?? null, h.error),
    'rpc-ok': (h, body) => this.settleRpc(h, body),
    'rpc-err': (h, body) => this.settleRpc(h, body),
    'cli-open': (h) =>
      this.serveCli(h.cid ?? '', { argv: h.argv ?? [], cwd: h.cwd ?? '', token: h.token ?? '', env: h.env ?? {} }),
    'cli-in': (h, body) => this.cliIn(h.cid ?? '', body),
    'cli-in-end': (h) => this.clis.get(h.cid ?? '')?.session.end(),
    'cli-gone': (h) => {
      const c = this.clis.get(h.cid ?? '');
      if (!c) return;
      this.clis.delete(h.cid ?? '');
      this.conn.release();
      c.session.kill();
    },
    'relay-req': (h, body) => void this.answerRelay(h, body),
    'relay-hdr': (h) => this.handleRelayHeaders(h),
  };

  private onFrame(h: FrameHeader, body: Buffer): void {
    const handle = this.handlers[h.t];
    if (handle) handle(h, body);
    else console.debug(`[remote] ${this.id}: ignoring frame ${h.t}`);
  }

  private settleRpc(h: FrameHeader, body: Buffer): void {
    const p = this.rpcs.get(h.rid ?? '');
    if (!p) return;
    this.rpcs.delete(h.rid ?? '');
    this.conn.release();
    if (h.t === 'rpc-ok') p.resolve({ res: (h.res as Record<string, unknown> | undefined) ?? {}, body });
    else p.reject(new Error(h.error ?? 'operation failed'));
  }

  private cliIn(cid: string, body: Buffer): void {
    const c = this.clis.get(cid);
    if (!c) return;
    c.tail = tailAfterNewline(c.tail, body);
    c.session.write(body);
  }

  private serveCli(cid: string, req: CliOpen, tail?: Buffer): void {
    let open = true;
    const io: CliIO = {
      out: (fd, data) => {
        if (!open) return;
        for (let off = 0; off < data.length; off += CHUNK) {
          this.conn.send({ t: 'cli-out', cid, fd }, data.subarray(off, off + CHUNK));
        }
      },
      exit: (code) => {
        if (!open) return;
        open = false;
        this.conn.send({ t: 'cli-exit', cid, code });
        if (this.clis.delete(cid)) this.conn.release();
      },
    };
    if (!this.opts.cli) {
      this.conn.send({ t: 'cli-out', cid, fd: 2 }, Buffer.from('fleetherd: reverse commands are not available on this gateway\n'));
      this.conn.send({ t: 'cli-exit', cid, code: 1 });
      return;
    }
    this.conn.hold();
    const session = this.opts.cli({ ...req, host: this }, io);
    if (!open) return;
    this.clis.set(cid, { session, open: req, tail: Buffer.alloc(0), hush: () => (open = false) });
    if (tail && tail.length > 0) this.cliIn(cid, tail);
  }

  /**
   * The host's daemon came back without our state: everything started through it is gone. What is
   * still waiting in `unsent` was never given to it, and goes to the new one instead (whenUp).
   */
  private onReset(): void {
    const gone = [...this.children].filter(([, c]) => c.isOpen).map(([id]) => id);
    const lost = [...this.rpcs].filter(([, p]) => p.sent);
    if (gone.length > 0 || lost.length > 0) {
      console.warn(`[remote] ${this.id}: fleetherd-remote restarted; ${gone.length} process(es) on it are gone`);
    }
    for (const id of gone) this.finishChild(id, null, 'SIGKILL');
    for (const [rid, p] of lost) {
      this.rpcs.delete(rid);
      this.conn.release();
      p.reject(new Error(`fleetherd-remote on host "${this.id}" restarted`));
    }
    for (const [cid, c] of [...this.clis]) {
      this.clis.delete(cid);
      this.conn.release();
      c.session.kill();
    }
  }

  // ── a gateway restart ───────────────────────────────────────────────────────────────────────

  /**
   * Leave this host to the next gateway process instead of stopping what runs on it: the processes
   * `keep` names go on running, and so do the reverse-command sessions whose token it names (an
   * agent's native-tools server) and the `run` requests it names (a scheduled bash command, whose
   * answer the host sends to whoever resumes the link); everything else this process had going here is ended. Nothing is
   * taken in from the host any more (holdIncoming), the host's daemon is told to wait `waitMs` for
   * the next process to resume the link (remote/README.md, `handover`), and the connection is closed
   * once all of that is out — so what is returned is exactly where the next process picks up. Undefined when nothing is kept, or the
   * host was never reached: there is then nothing to resume, and the connection is just closed.
   */
  async handOver(keep: HostKeep, waitMs: number, closeMs = 2_000): Promise<HostHandover | undefined> {
    await this.holdIncoming();
    const kept = [...this.children].filter(([id, c]) => c.isOpen && keep.child(id));
    // Only an answer not yet taken in can be the next process's (holdIncoming): one already settled is this one's.
    const runs = [...this.rpcs].filter(([rid, p]) => p.sent && keep.run?.(rid) === true).map(([rid]) => rid);
    if ((kept.length === 0 && runs.length === 0) || !this.conn.welcome) {
      // What was stopped here still has to reach the host, as at any other shutdown.
      await this.conn.closeAfterSending(closeMs);
      return undefined;
    }
    // Unsequenced: about this connection only (remote/daemon.go expectGateway). A host that cannot be
    // reached now is not told, and keeps what it runs for the usual day instead.
    this.conn.link.control({ t: 'handover', timeoutMs: waitMs });
    for (const [rid, p] of [...this.rpcs]) {
      this.rpcs.delete(rid);
      this.conn.release();
      // Left unsettled here: its answer goes to the next process, and nothing in this one acts on it.
      if (runs.includes(rid)) continue;
      if (p.sent) this.conn.send({ t: 'rpc-cancel', rid });
      p.reject(new Error(`the gateway is restarting; host "${this.id}" was handed over`));
    }
    this.unsent.length = 0;
    const clis: HostHandover['clis'] = [];
    for (const [cid, c] of [...this.clis]) {
      if (isMcpCli(c.open.argv) && keep.cli(c.open.token, c.open.argv)) {
        c.hush();
        clis.push({ cid, ...c.open, ...(c.tail.length > 0 ? { tail: c.tail.toString('base64') } : {}) });
      } else {
        this.conn.send({ t: 'cli-out', cid, fd: 2 }, Buffer.from(CLI_RESTART_UNKNOWN));
        this.conn.send({ t: 'cli-exit', cid, code: 1 });
        c.hush();
      }
      c.session.kill();
      this.clis.delete(cid);
    }
    for (const [id, child] of this.children) if (!kept.some(([k]) => k === id)) child.kill('SIGTERM');
    // Ending the transport's input is what makes sure all of the above, and the handover, arrive.
    await this.conn.closeAfterSending(closeMs);
    // One that exited before the connection closed told this process so; the next must not wait on it.
    const children = kept.filter(([id]) => this.children.has(id)).map(([id, child]) => child.handOff(id));
    return { epoch: this.conn.epoch, link: this.conn.link.snapshot(), seq: this.seq, children, clis, ...(runs.length > 0 ? { runs } : {}) };
  }

  /**
   * Take in nothing more from the host (HostConnection.holdIncoming), and let what was taken in be
   * read: the lines in a process's output are its reader's to finish — a restart's stopping process
   * puts them on screen — and what is not taken in is the next process's. First in handOver, and
   * earlier still in a restart (RemoteHosts.holdIncoming), before the sessions are let go.
   */
  async holdIncoming(): Promise<void> {
    this.conn.holdIncoming();
    for (let i = 0; i < 20 && [...this.children.values()].some((c) => c.stdout.readableLength > 0); i++) await sleep(25);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
  }

  /** A process the previous gateway process handed over, for the session that ran it; once. */
  takeBack(id: string): RemoteChild | undefined {
    const child = this.handedOver.get(id);
    this.handedOver.delete(id);
    return child;
  }

  /** Stop the handed-over processes no session took back: nothing here knows what they are for. */
  endUntaken(): { processes: number; runs: number } {
    const left = [...this.handedOver.values()];
    this.handedOver.clear();
    for (const child of left) child.kill('SIGTERM');
    const runs = [...this.handedOverRuns.keys()];
    this.handedOverRuns.clear();
    for (const rid of runs) this.cancelRpc(rid, new Error(`run on host "${this.id}" was not taken back`));
    return { processes: left.length, runs: runs.length };
  }

  private takeOver(h: HostHandover): void {
    this.seq = Math.max(this.seq, h.seq);
    for (const c of h.children) {
      const child = new RemoteChild(this, c.id);
      this.children.set(c.id, child);
      this.handedOver.set(c.id, child);
      this.conn.hold();
      child.resumeAt(c.pid, c.tail ? Buffer.from(c.tail, 'base64') : undefined);
    }
    for (const c of h.clis) {
      const { cid, tail, ...open } = c;
      if (!isMcpCli(open.argv)) {
        this.conn.send({ t: 'cli-out', cid, fd: 2 }, Buffer.from(CLI_RESTART_UNKNOWN));
        this.conn.send({ t: 'cli-exit', cid, code: 1 });
        continue;
      }
      this.serveCli(cid, open, tail ? Buffer.from(tail, 'base64') : undefined);
    }
    for (const rid of h.runs ?? []) {
      this.conn.hold();
      const settled = new Promise<{ res: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
        this.rpcs.set(rid, { resolve, reject, sent: true });
      });
      // A reset can fail it before anyone claims it; that must not be an unhandled rejection.
      settled.catch(() => undefined);
      this.handedOverRuns.set(rid, settled);
    }
  }
}

/**
 * A process on a remote host, shaped like the parts of node's ChildProcess the runtime uses:
 * stdin/stdout/stderr, `exit`/`error` events, exitCode/signalCode, kill().
 */
export class RemoteChild extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private opened = false;
  private done = false;
  /** Frames written before the spawn itself was sent (first contact, or a connection, still to come). */
  private early: Array<{ h: FrameHeader; body?: Buffer }> = [];
  /** Stdout after its last newline: half a line, which a handover passes to the next reader. */
  private lineTail: Buffer = Buffer.alloc(0);

  constructor(private readonly host: RemoteHost, readonly id: string) {
    super();
    this.stdin = new Writable({
      write: (chunk: Buffer, _enc, cb) => {
        for (let off = 0; off < chunk.length; off += CHUNK) this.send({ t: 'stdin', id }, chunk.subarray(off, off + CHUNK));
        cb();
      },
      final: (cb) => {
        this.send({ t: 'stdin-end', id });
        cb();
      },
    });
  }

  /** @internal — its `spawn` is on the link, so a daemon that restarted took it down. */
  get isOpen(): boolean {
    return this.opened;
  }

  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    if (this.done) return false;
    const sig = typeof signal === 'number' ? 'SIGTERM' : signal;
    this.send({ t: 'signal', id: this.id, sig });
    return true;
  }

  private send(h: FrameHeader, body?: Buffer): void {
    if (this.done) return;
    if (!this.opened) {
      this.early.push({ h, body });
      return;
    }
    this.host.sendFrame(h, body);
  }

  /** @internal */
  open(spawn: FrameHeader): void {
    if (this.done || this.opened) return;
    this.opened = true;
    this.host.sendFrame(spawn);
    for (const f of this.early.splice(0)) this.host.sendFrame(f.h, f.body);
  }

  /** @internal */
  spawned(pid: number): void {
    this.pid = pid;
    this.emit('spawn');
  }

  /** @internal */
  output(fd: number, body: Buffer): void {
    if (this.done) return;
    if (fd !== 2) this.lineTail = tailAfterNewline(this.lineTail, body);
    const stream = fd === 2 ? this.stderr : this.stdout;
    (stream as PassThrough | null)?.write(body);
  }

  /**
   * @internal — this process is the next gateway process's now (RemoteHost.handOver): stop
   * delivering or sending anything for it, and say where its output stands.
   */
  handOff(id: string): { id: string; pid?: number; tail?: string } {
    this.done = true;
    this.early = [];
    return { id, ...(this.pid !== undefined ? { pid: this.pid } : {}), ...(this.lineTail.length > 0 ? { tail: this.lineTail.toString('base64') } : {}) };
  }

  /** @internal — the process a previous gateway process handed over: already running, mid-stream. */
  resumeAt(pid: number | undefined, tail: Buffer | undefined): void {
    this.opened = true;
    this.pid = pid;
    if (tail && tail.length > 0) this.output(1, tail);
  }

  /** @internal */
  exited(code: number | null, signal: string | null, error?: string): void {
    if (this.done) return;
    this.done = true;
    this.early = [];
    if (error) {
      const err = Object.assign(new Error(error), { code: /not found/i.test(error) ? 'ENOENT' : 'EREMOTE' });
      this.emit('error', err);
    }
    this.exitCode = error ? (code ?? -2) : code;
    this.signalCode = (signal as NodeJS.Signals | null) ?? null;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', this.exitCode, this.signalCode);
    this.emit('close', this.exitCode, this.signalCode);
  }
}

/** What follows the last newline once `body` is appended to `tail`. */
function tailAfterNewline(tail: Buffer, body: Buffer): Buffer {
  const nl = body.lastIndexOf(0x0a);
  return nl < 0 ? Buffer.concat([tail, body]) : Buffer.from(body.subarray(nl + 1));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function runResultOf({ res, body }: { res: Record<string, unknown>; body: Buffer }): RunResult {
  return { ...(res as Omit<RunResult, 'output'>), code: (res.code as number | null | undefined) ?? null, output: body };
}

function definedOnly(env?: Record<string, string | undefined>): Record<string, string> | undefined {
  if (!env) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}
