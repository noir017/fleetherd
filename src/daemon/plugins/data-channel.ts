import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_ID_RE } from './protocol.js';
import { PluginStorageSymlinkError } from './storage.js';

export const DATA_CHANNEL_TOKEN_TTL_MS = 30_000;
export const DATA_CHANNEL_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DATA_CHANNEL_MAX_HANDSHAKE_BYTES = 4_096;
/** Conservative POSIX sockaddr_un.sun_path ceiling (macOS 104, Linux 108). */
export const MAX_UNIX_SOCKET_PATH_BYTES = 96;

export interface DataChannelClock {
  now(): number;
}

export interface PluginDataChannelServerOptions {
  readonly dataBaseDir: string;
  readonly shortSocketBaseDir?: string;
  readonly tokenTtlMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly clock?: DataChannelClock;
  readonly onLog?: (message: string) => void;
}

export interface IssueDataChannelOptions {
  readonly purpose: string;
  readonly ttlMs?: number;
  readonly onAccept: (socket: net.Socket, initialData: Buffer) => void;
  readonly onExpire?: () => void;
}

export interface IssuedDataChannel {
  readonly channel: string;
  readonly expiresAt: number;
  readonly revoke: () => boolean;
}

interface PendingChannel {
  readonly token: string;
  readonly tokenBuf: Buffer;
  readonly pluginId: string;
  readonly purpose: string;
  readonly expiresAt: number;
  readonly onAccept: (socket: net.Socket, initialData: Buffer) => void;
  readonly onExpire?: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface PluginSocketEntry {
  readonly pluginId: string;
  readonly socketPath: string;
  readonly server: net.Server;
  readonly pending: Map<string, PendingChannel>;
  readonly activeSockets: Set<net.Socket>;
}

function assertValidPluginId(pluginId: string): void {
  if (!PLUGIN_ID_RE.test(pluginId)) {
    throw new Error(`invalid pluginId: ${pluginId}`);
  }
}

function isNamedPipe(socketPath: string): boolean {
  return /^\\\\[.?]\\pipe\\/i.test(socketPath);
}

function safeUnlink(filePath: string): void {
  if (isNamedPipe(filePath)) return;
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}

function ensureOwnerOnlyDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new PluginStorageSymlinkError(dirPath);
  }
  if (process.platform !== 'win32') {
    fs.chmodSync(dirPath, 0o700);
  }
}

function resolvePluginSocketPath(
  dataBaseDir: string,
  pluginId: string,
  shortSocketBaseDir?: string
): { readonly dir: string; readonly socketPath: string } {
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(`${dataBaseDir}\0${pluginId}`).digest('hex').slice(0, 24);
    return { dir: '', socketPath: `\\\\.\\pipe\\fleetherd-pd-${hash}` };
  }
  const primaryDir = path.join(dataBaseDir, pluginId);
  const primaryPath = path.join(primaryDir, 'data.sock');
  if (Buffer.byteLength(primaryPath, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return { dir: primaryDir, socketPath: primaryPath };
  }
  const baseHash = createHash('sha256').update(dataBaseDir).digest('hex').slice(0, 12);
  const pluginHash = createHash('sha256').update(pluginId).digest('hex').slice(0, 16);
  const shortRoot = shortSocketBaseDir ?? path.join(os.tmpdir(), `fd-pd-${baseHash}`);
  return { dir: shortRoot, socketPath: path.join(shortRoot, `${pluginHash}.sock`) };
}

function parseHandshakeChannel(line: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const channel = record.channel;
  if (typeof channel !== 'string' || channel.length === 0 || channel.length > 256) {
    return undefined;
  }
  return channel;
}

function sendHandshakeResponse(socket: net.Socket, ok: boolean, error?: string): void {
  if (socket.destroyed) return;
  const payload = ok ? '{"ok":true}\n' : `${JSON.stringify({ ok: false, error: error ?? 'invalid_channel' })}\n`;
  if (ok) {
    socket.write(payload);
  } else {
    socket.end(payload);
    socket.destroySoon?.();
  }
}

function listenWithOwnerOnlyPermissions(server: net.Server, socketPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const pipe = isNamedPipe(socketPath);
    if (!pipe) safeUnlink(socketPath);
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      if (!pipe) {
        try {
          fs.chmodSync(socketPath, 0o600);
        } catch (err) {
          server.close();
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    // Security invariants 2 & 12: listen() binds synchronously under umask 0o077, then restores
    // umask immediately so concurrent listens or other writes never inherit 0o077.
    const prevUmask = pipe ? undefined : process.umask(0o077);
    try {
      server.listen(socketPath);
    } catch (err) {
      server.off('error', onError);
      server.off('listening', onListening);
      reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (prevUmask !== undefined) process.umask(prevUmask);
    }
  });
}

/**
 * Per-plugin bounded Unix domain socket server for out-of-band bulk/binary streams (R10 hosts.forward,
 * R12 views.stream). Tokens are random, single-use, TTL-bounded, and strictly bound to one pluginId.
 */
export class PluginDataChannelServer {
  private readonly dataBaseDir: string;
  private readonly shortSocketBaseDir: string | undefined;
  private readonly defaultTtlMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly clock: DataChannelClock;
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly entries = new Map<string, PluginSocketEntry>();
  private readonly starting = new Map<string, Promise<PluginSocketEntry>>();

  constructor(options: PluginDataChannelServerOptions) {
    this.dataBaseDir = options.dataBaseDir;
    this.shortSocketBaseDir = options.shortSocketBaseDir;
    this.defaultTtlMs = options.tokenTtlMs ?? DATA_CHANNEL_TOKEN_TTL_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DATA_CHANNEL_HANDSHAKE_TIMEOUT_MS;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.onLog = options.onLog;
  }

  getSocketPath(pluginId: string): string | undefined {
    return this.entries.get(pluginId)?.socketPath;
  }

  /**
   * Synchronously starts binding the per-plugin Unix socket (atomic 0600 under umask 0o077) and
   * returns its path immediately so synchronous plugin launch flows can pass `dataSocket` in
   * `protocol.initialize` without waiting on an extra I/O tick.
   */
  startPluginSocket(pluginId: string): string {
    assertValidPluginId(pluginId);
    const existing = this.entries.get(pluginId);
    if (existing) return existing.socketPath;
    const { dir, socketPath } = resolvePluginSocketPath(
      this.dataBaseDir,
      pluginId,
      this.shortSocketBaseDir
    );
    if (dir) {
      ensureOwnerOnlyDir(dir);
    }
    if (!this.starting.has(pluginId)) {
      const task = this.bindPluginServer(pluginId, socketPath);
      task.catch((err: unknown) => {
        this.log(
          `failed to start data socket (${pluginId}): ${err instanceof Error ? err.message : String(err)}`
        );
      });
      this.starting.set(pluginId, task);
      void task.finally(() => {
        if (this.starting.get(pluginId) === task) {
          this.starting.delete(pluginId);
        }
      });
    }
    return socketPath;
  }

  async ensurePluginSocket(pluginId: string): Promise<string> {
    assertValidPluginId(pluginId);
    const existing = this.entries.get(pluginId);
    if (existing) return existing.socketPath;
    const inflight = this.starting.get(pluginId);
    if (inflight) return (await inflight).socketPath;

    const task = this.startPluginServer(pluginId);
    this.starting.set(pluginId, task);
    try {
      const entry = await task;
      return entry.socketPath;
    } finally {
      if (this.starting.get(pluginId) === task) {
        this.starting.delete(pluginId);
      }
    }
  }

  issueChannel(pluginId: string, options: IssueDataChannelOptions): IssuedDataChannel {
    assertValidPluginId(pluginId);
    const entry = this.entries.get(pluginId);
    if (!entry) {
      throw new Error(`data socket is not running for plugin "${pluginId}"`);
    }
    const token = randomBytes(32).toString('base64url');
    const ttlMs = Math.max(1, options.ttlMs ?? this.defaultTtlMs);
    const expiresAt = this.clock.now() + ttlMs;
    const pending: PendingChannel = {
      token,
      tokenBuf: Buffer.from(token, 'utf8'),
      pluginId,
      purpose: options.purpose,
      expiresAt,
      onAccept: options.onAccept,
      ...(options.onExpire ? { onExpire: options.onExpire } : {}),
      timer: undefined,
    };
    pending.timer = setTimeout(() => {
      if (entry.pending.delete(token)) {
        pending.onExpire?.();
      }
    }, ttlMs);
    pending.timer.unref?.();
    entry.pending.set(token, pending);

    return {
      channel: token,
      expiresAt,
      revoke: (): boolean => {
        const current = entry.pending.get(token);
        if (!current) return false;
        if (current.timer) clearTimeout(current.timer);
        entry.pending.delete(token);
        return true;
      },
    };
  }

  async closePlugin(pluginId: string): Promise<void> {
    const inflight = this.starting.get(pluginId);
    if (inflight) {
      await inflight.catch(() => undefined);
    }
    const entry = this.entries.get(pluginId);
    if (!entry) return;
    this.entries.delete(pluginId);

    for (const pending of entry.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    entry.pending.clear();

    for (const sock of [...entry.activeSockets]) {
      sock.destroy();
    }
    entry.activeSockets.clear();

    await new Promise<void>((resolve) => {
      entry.server.close(() => resolve());
    });
    try {
      safeUnlink(entry.socketPath);
    } catch (err) {
      this.log(`failed to remove data socket for ${pluginId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async closeAll(): Promise<void> {
    const ids = [...new Set([...this.entries.keys(), ...this.starting.keys()])];
    await Promise.all(ids.map((id) => this.closePlugin(id)));
  }

  private async startPluginServer(pluginId: string): Promise<PluginSocketEntry> {
    const { dir, socketPath } = resolvePluginSocketPath(this.dataBaseDir, pluginId, this.shortSocketBaseDir);
    if (dir) {
      ensureOwnerOnlyDir(dir);
    }
    return this.bindPluginServer(pluginId, socketPath);
  }

  private async bindPluginServer(pluginId: string, socketPath: string): Promise<PluginSocketEntry> {
    const pending = new Map<string, PendingChannel>();
    const activeSockets = new Set<net.Socket>();
    const entry: PluginSocketEntry = {
      pluginId,
      socketPath,
      server: net.createServer((socket) => this.handleConnection(entry, socket)),
      pending,
      activeSockets,
    };
    entry.server.on('error', (err) => {
      this.log(`data socket server error (${pluginId}): ${err.message}`);
    });
    await listenWithOwnerOnlyPermissions(entry.server, socketPath);
    this.entries.set(pluginId, entry);
    return entry;
  }

  private handleConnection(entry: PluginSocketEntry, socket: net.Socket): void {
    entry.activeSockets.add(socket);
    const cleanupSocket = (): void => {
      entry.activeSockets.delete(socket);
    };
    socket.once('close', cleanupSocket);
    socket.on('error', () => {
      // Handled per-connection so malformed peers cannot crash the daemon.
    });

    let settled = false;
    let buffered: Buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sendHandshakeResponse(socket, false, 'handshake_timeout');
    }, this.handshakeTimeoutMs);
    timer.unref?.();

    const finishHandshake = (): void => {
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('end', onEarlyClose);
      socket.off('close', onEarlyClose);
    };

    const onEarlyClose = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
      }
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      const nlIdx = buffered.indexOf(0x0a);
      if (nlIdx < 0) {
        if (buffered.length > DATA_CHANNEL_MAX_HANDSHAKE_BYTES) {
          finishHandshake();
          sendHandshakeResponse(socket, false, 'handshake_too_large');
        }
        return;
      }
      if (nlIdx > DATA_CHANNEL_MAX_HANDSHAKE_BYTES) {
        finishHandshake();
        sendHandshakeResponse(socket, false, 'handshake_too_large');
        return;
      }
      const line = buffered.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '');
      const remainder = buffered.subarray(nlIdx + 1);
      finishHandshake();

      const token = parseHandshakeChannel(line);
      if (!token) {
        sendHandshakeResponse(socket, false, 'invalid_handshake');
        return;
      }
      const matched = this.consumePendingToken(entry, token);
      if (!matched) {
        sendHandshakeResponse(socket, false, 'invalid_or_expired_channel');
        return;
      }
      sendHandshakeResponse(socket, true);
      try {
        matched.onAccept(socket, remainder);
      } catch (err) {
        this.log(
          `data channel accept handler failed (${entry.pluginId}/${matched.purpose}): ${err instanceof Error ? err.message : String(err)}`
        );
        socket.destroy();
      }
    };

    socket.on('data', onData);
    socket.once('end', onEarlyClose);
    socket.once('close', onEarlyClose);
  }

  private consumePendingToken(entry: PluginSocketEntry, candidate: string): PendingChannel | undefined {
    const candidateBuf = Buffer.from(candidate, 'utf8');
    const now = this.clock.now();
    let matched: PendingChannel | undefined;
    for (const pending of entry.pending.values()) {
      if (
        pending.tokenBuf.length === candidateBuf.length &&
        timingSafeEqual(pending.tokenBuf, candidateBuf)
      ) {
        matched = pending;
      }
    }
    if (!matched) return undefined;
    if (matched.timer) clearTimeout(matched.timer);
    entry.pending.delete(matched.token);
    if (now > matched.expiresAt) {
      matched.onExpire?.();
      return undefined;
    }
    return matched;
  }

  private log(message: string): void {
    this.onLog?.(`[plugin-data-channel] ${message}`);
  }
}
