import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import { secretEnvNames } from '../../config/env-expand.js';
import { secrets } from '../../config/redact.js';
import {
  DEFAULT_PLUGIN_CAPABILITY_REGISTRY,
  type PluginCapabilityRegistry,
} from './capabilities.js';
import {
  MAX_LOG_LINE_BYTES,
  type FrameCloseEvent,
  type PluginLogLine,
} from './frames.js';
import type { ValidatedGatewayPlugin } from './manifest.js';
import { PROTOCOL_ERROR_CODES, PROTOCOL_METHODS, PROTOCOL_TIMEOUTS_MS } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  createPluginSession,
  type PluginHandshakeInfo,
  type PluginSession,
} from './session.js';
import { redactPluginLog, truncateUtf8 } from './plugin-logs.js';

// Allowlist instead of inheriting process.env and deleting known keys: any new secret or session
// token added to the gateway environment stays excluded by default (security invariants 2 & 4).
export const PLUGIN_ENV_ALLOWLIST_POSIX: readonly string[] = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
]);

export const PLUGIN_ENV_ALLOWLIST_WINDOWS: readonly string[] = Object.freeze([
  ...PLUGIN_ENV_ALLOWLIST_POSIX,
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
]);

const LC_ENV_RE = /^LC_[A-Za-z0-9_]+$/;
const LC_ENV_WIN_RE = /^LC_[A-Za-z0-9_]+$/i;
const MAX_STDERR_TAIL_BYTES = 2048;
const DEFAULT_EXIT_DRAIN_MS = 500;
const MAX_RAW_LOG_LINE_BYTES = MAX_LOG_LINE_BYTES * 4;
const LENIENT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

export type PluginExitKind =
  | 'stopped'
  | 'exited'
  | 'connection_closed'
  | 'spawn_failed'
  | 'handshake_failed';

export interface PluginExitInfo {
  readonly kind: PluginExitKind;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stoppedByGateway: boolean;
  readonly handshaked: boolean;
  readonly reason: string;
  readonly stderrTail?: string;
  readonly errorCode?: number;
  readonly spawnErrorCode?: string;
}

export class PluginLaunchError extends Error {
  readonly exitInfo: PluginExitInfo;

  constructor(exitInfo: PluginExitInfo) {
    super(exitInfo.reason);
    this.name = 'PluginLaunchError';
    this.exitInfo = exitInfo;
  }
}

export interface PluginLauncherClock {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  now(): number;
}

export interface PluginLauncherTimeouts {
  readonly handshake: number;
  readonly shutdown: number;
  readonly exitGrace: number;
  readonly exitDrain: number;
}

export interface LaunchGatewayPluginOptions {
  readonly registry?: PluginCapabilityRegistry;
  readonly gatewayVersion: string;
  readonly config?: Record<string, unknown>;
  readonly dataDir?: string;
  readonly dataSocket?: string;
  readonly clock?: PluginLauncherClock;
  readonly timeouts?: Partial<PluginLauncherTimeouts>;
  readonly onLog?: (message: string) => void;
  readonly onStderr?: (entry: PluginLogLine) => void;
  readonly redact?: (text: string) => string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly secretEnv?: ReadonlySet<string>;
}

export interface RunningGatewayPlugin {
  readonly id: string;
  readonly session: PluginSession | undefined;
  readonly pid: number | undefined;
  readonly ready: Promise<PluginHandshakeInfo>;
  readonly exited: Promise<PluginExitInfo>;
  stop(reason?: string): Promise<PluginExitInfo>;
  onClosed(cleanup: () => void): () => void;
}

const DEFAULT_CLOCK: PluginLauncherClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
  now: () => Date.now(),
};

export function buildPluginEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  secretNames: ReadonlySet<string> = secretEnvNames()
): Record<string, string> {
  const env: Record<string, string> = {};
  const isWin = platform === 'win32';
  const allowSet = isWin
    ? new Set(PLUGIN_ENV_ALLOWLIST_WINDOWS.map((k) => k.toUpperCase()))
    : new Set(PLUGIN_ENV_ALLOWLIST_POSIX);
  const blockedSecrets = isWin
    ? new Set([...secretNames].map((k) => k.toUpperCase()))
    : secretNames;

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const lookup = isWin ? key.toUpperCase() : key;
    if (blockedSecrets.has(lookup)) continue;
    const allowed = allowSet.has(lookup) || (isWin ? LC_ENV_WIN_RE.test(key) : LC_ENV_RE.test(key));
    if (allowed) {
      env[key] = value;
    }
  }
  return env;
}

interface SpawnSpec {
  readonly command: string;
  readonly args: string[];
  readonly detached: boolean;
  readonly windowsHide: boolean;
}

function buildSpawnSpec(plugin: ValidatedGatewayPlugin, platform: NodeJS.Platform): SpawnSpec {
  const { entry } = plugin.manifest;
  const manifestArgs = entry.args ? [...entry.args] : [];
  const isWin = platform === 'win32';
  if (entry.runtime === 'node') {
    return {
      command: process.execPath,
      args: [plugin.entryPath, ...manifestArgs],
      detached: !isWin,
      windowsHide: isWin,
    };
  }
  return {
    command: plugin.entryPath,
    args: manifestArgs,
    detached: !isWin,
    windowsHide: isWin,
  };
}

function pathExists(target: string): boolean {
  try {
    fs.accessSync(target, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

interface SpawnErrorInfo {
  readonly reason: string;
  readonly spawnErrorCode?: string;
}

function checkPreSpawn(
  plugin: ValidatedGatewayPlugin,
  platform: NodeJS.Platform
): SpawnErrorInfo | undefined {
  if (!isDirectory(plugin.dir)) {
    return {
      reason: `plugin ${plugin.id}: working directory does not exist: ${plugin.dir}`,
      spawnErrorCode: 'ENOENT',
    };
  }
  if (!pathExists(plugin.entryPath)) {
    return {
      reason: `plugin ${plugin.id}: entry file does not exist: ${plugin.entryPath}`,
      spawnErrorCode: 'ENOENT',
    };
  }
  if (plugin.manifest.entry.runtime === 'exec' && platform !== 'win32') {
    try {
      fs.accessSync(plugin.entryPath, fs.constants.X_OK);
    } catch {
      return {
        reason: `plugin ${plugin.id}: 入口没有执行权限 (entry is not executable): ${plugin.entryPath}`,
        spawnErrorCode: 'EACCES',
      };
    }
  }
  return undefined;
}

function classifySpawnError(plugin: ValidatedGatewayPlugin, err: unknown): SpawnErrorInfo {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'ENOENT') {
    if (!isDirectory(plugin.dir)) {
      return {
        reason: `plugin ${plugin.id}: working directory does not exist: ${plugin.dir}`,
        spawnErrorCode: 'ENOENT',
      };
    }
    if (!pathExists(plugin.entryPath)) {
      return {
        reason: `plugin ${plugin.id}: entry file does not exist: ${plugin.entryPath}`,
        spawnErrorCode: 'ENOENT',
      };
    }
    return {
      reason: `plugin ${plugin.id}: failed to spawn entry (interpreter or working directory missing, ENOENT): ${message}`,
      spawnErrorCode: 'ENOENT',
    };
  }
  if (code === 'EACCES') {
    return {
      reason: `plugin ${plugin.id}: 入口没有执行权限 (permission denied, EACCES): ${message}`,
      spawnErrorCode: 'EACCES',
    };
  }
  return {
    reason: `plugin ${plugin.id}: failed to spawn: ${message}`,
    ...(code ? { spawnErrorCode: code } : {}),
  };
}

function killProcessGroup(
  pid: number | undefined,
  signal: 'SIGTERM' | 'SIGKILL',
  platform: NodeJS.Platform
): void {
  if (pid === undefined || pid <= 0) return;
  if (platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // Best-effort process tree termination on Windows.
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH / EPERM: process group already exited.
  }
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return Buffer.from(String(chunk), 'utf8');
}

function sliceTailUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  return LENIENT_UTF8_DECODER.decode(buf.subarray(buf.length - maxBytes));
}

class StderrCollector {
  private readonly stream: Readable;
  private readonly pluginId: string;
  private readonly redact: (text: string) => string;
  private readonly onStderr: ((entry: PluginLogLine) => void) | undefined;
  private readonly onLog: (message: string) => void;
  private readonly tailLines: string[] = [];
  private tailBytes = 0;

  private chunks: Buffer[] = [];
  private bytes = 0;
  private truncated = false;
  private active = true;
  private ended = false;
  private resolveEnded: (() => void) | undefined;
  private readonly endedPromise: Promise<void>;

  private readonly handleData = (raw: unknown): void => {
    if (!this.active) return;
    this.consumeChunk(toBuffer(raw));
  };

  private readonly handleEnd = (): void => {
    if (this.active && (this.bytes > 0 || this.truncated)) {
      this.flushLine();
    }
    this.finish();
  };

  private readonly handleError = (): void => {
    this.finish();
  };

  constructor(
    stream: Readable,
    pluginId: string,
    redact: (text: string) => string,
    onStderr: ((entry: PluginLogLine) => void) | undefined,
    onLog: (message: string) => void
  ) {
    this.stream = stream;
    this.pluginId = pluginId;
    this.redact = redact;
    this.onStderr = onStderr;
    this.onLog = onLog;
    this.endedPromise = new Promise<void>((resolve) => {
      this.resolveEnded = resolve;
    });
    this.stream.on('data', this.handleData);
    this.stream.on('end', this.handleEnd);
    this.stream.on('close', this.handleEnd);
    this.stream.on('error', this.handleError);
  }

  get tail(): string | undefined {
    return this.tailLines.length > 0 ? this.tailLines.join('\n') : undefined;
  }

  async waitDrain(maxMs: number, clock: PluginLauncherClock): Promise<void> {
    if (this.ended) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.endedPromise,
        new Promise<void>((resolve) => {
          timer = clock.setTimeout(resolve, maxMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clock.clearTimeout(timer);
      this.stop();
    }
  }

  stop(): void {
    this.active = false;
    this.chunks = [];
    this.bytes = 0;
    this.truncated = false;
    this.stream.off('data', this.handleData);
    this.stream.off('end', this.handleEnd);
    this.stream.off('close', this.handleEnd);
    this.finish();
  }

  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.active = false;
    this.resolveEnded?.();
  }

  private consumeChunk(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length && this.active) {
      const nl = chunk.indexOf(0x0a, offset);
      const end = nl === -1 ? chunk.length : nl;
      this.appendSegment(chunk, offset, end);
      if (nl === -1) break;
      this.flushLine();
      offset = nl + 1;
    }
  }

  private appendSegment(chunk: Buffer, start: number, end: number): void {
    const segLen = end - start;
    if (segLen <= 0 || this.truncated) return;
    const room = MAX_RAW_LOG_LINE_BYTES - this.bytes;
    if (segLen <= room) {
      this.chunks.push(Buffer.from(chunk.subarray(start, end)));
      this.bytes += segLen;
      return;
    }
    if (room > 0) {
      this.chunks.push(Buffer.from(chunk.subarray(start, start + room)));
      this.bytes += room;
    }
    this.truncated = true;
  }

  private flushLine(): void {
    const combined = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.bytes);
    const buf =
      !this.truncated && combined.length > 0 && combined[combined.length - 1] === 0x0d
        ? combined.subarray(0, combined.length - 1)
        : combined;
    const rawTruncated = this.truncated;
    this.chunks = [];
    this.bytes = 0;
    this.truncated = false;

    // Redact before truncating so a secret straddling MAX_LOG_LINE_BYTES is never cut in half.
    const redacted = redactPluginLog(LENIENT_UTF8_DECODER.decode(buf), this.redact);
    const clipped = truncateUtf8(redacted, MAX_LOG_LINE_BYTES);
    const truncated = rawTruncated || clipped.truncated;
    this.recordTailLine(clipped.text);
    try {
      if (this.onStderr) {
        this.onStderr({ line: clipped.text, truncated });
      } else {
        this.onLog(`[plugin:${this.pluginId}] ${clipped.text}${truncated ? ' [truncated]' : ''}`);
      }
    } catch {
      // Log callback errors must never tear down the plugin lifecycle.
    }
  }

  private recordTailLine(line: string): void {
    const capped = sliceTailUtf8(line, MAX_STDERR_TAIL_BYTES);
    const lineBytes = Buffer.byteLength(capped, 'utf8');
    const sepBytes = this.tailLines.length > 0 ? 1 : 0;
    this.tailLines.push(capped);
    this.tailBytes += lineBytes + sepBytes;
    while (this.tailLines.length > 1 && this.tailBytes > MAX_STDERR_TAIL_BYTES) {
      const removed = this.tailLines.shift()!;
      this.tailBytes -= Buffer.byteLength(removed, 'utf8') + 1;
    }
  }
}

function formatExitStatus(exitCode: number | null, signal: NodeJS.Signals | null): string {
  if (exitCode !== null) return `exit code ${exitCode}`;
  if (signal !== null) return `signal ${signal}`;
  return 'exit code none';
}

function appendStderrTail(reason: string, stderrTail: string | undefined): string {
  return stderrTail ? `${reason}; stderr:\n${stderrTail}` : reason;
}

class PluginProcessController {
  readonly id: string;
  session: PluginSession | undefined;
  pid: number | undefined;
  readonly ready: Promise<PluginHandshakeInfo>;
  readonly exited: Promise<PluginExitInfo>;

  private readonly plugin: ValidatedGatewayPlugin;
  private readonly options: LaunchGatewayPluginOptions;
  private readonly clock: PluginLauncherClock;
  private readonly timeouts: PluginLauncherTimeouts;
  private readonly platform: NodeJS.Platform;
  private readonly redact: (text: string) => string;
  private readonly onLog: (message: string) => void;

  private child: ChildProcess | undefined;
  private stderrCollector: StderrCollector | undefined;

  private readonly closeCleanups = new Set<() => void>();
  private closedFired = false;
  private handshaked = false;
  private stopRequested = false;
  private stopReason = 'stopped by gateway';
  private stopPromise: Promise<PluginExitInfo> | undefined;
  private processExited = false;
  private exitSettled = false;
  private killedAfterClose = false;
  private firstCloseEvent: FrameCloseEvent | undefined;
  private handshakeErrorDetail: string | undefined;
  private handshakeErrorCode: number | undefined;

  private resolveProcessExited!: () => void;
  private readonly processExitedPromise: Promise<void>;
  private resolveExited!: (info: PluginExitInfo) => void;

  constructor(plugin: ValidatedGatewayPlugin, options: LaunchGatewayPluginOptions) {
    this.plugin = plugin;
    this.id = plugin.id;
    this.options = options;
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.platform = options.platform ?? process.platform;
    this.redact = options.redact ?? secrets.redact;
    this.onLog = options.onLog ?? ((msg) => console.log(msg));
    this.timeouts = {
      handshake: options.timeouts?.handshake ?? PROTOCOL_TIMEOUTS_MS.handshake,
      shutdown: options.timeouts?.shutdown ?? PROTOCOL_TIMEOUTS_MS.shutdown,
      exitGrace: options.timeouts?.exitGrace ?? PROTOCOL_TIMEOUTS_MS.exitGrace,
      exitDrain: options.timeouts?.exitDrain ?? DEFAULT_EXIT_DRAIN_MS,
    };

    this.processExitedPromise = new Promise<void>((resolve) => {
      this.resolveProcessExited = resolve;
    });
    this.exited = new Promise<PluginExitInfo>((resolve) => {
      this.resolveExited = resolve;
    });

    this.ready = this.start();
    // Prevent unhandledRejection when callers only await `exited` or call `stop()`.
    this.ready.catch(() => {});
  }

  onClosed(cleanup: () => void): () => void {
    if (this.closedFired) {
      this.runCleanupSafely(cleanup);
      return () => {};
    }
    this.closeCleanups.add(cleanup);
    return () => {
      this.closeCleanups.delete(cleanup);
    };
  }

  stop(reason?: string): Promise<PluginExitInfo> {
    if (this.stopPromise) return this.stopPromise;
    if (this.exitSettled) return this.exited;
    this.stopRequested = true;
    this.stopReason = reason ?? 'stopped by gateway';
    this.stopPromise = this.performStop(reason);
    return this.stopPromise;
  }

  private start(): Promise<PluginHandshakeInfo> {
    const preSpawnError = checkPreSpawn(this.plugin, this.platform);
    if (preSpawnError) {
      return this.failBeforeSpawn(preSpawnError.reason, preSpawnError.spawnErrorCode);
    }

    const env = buildPluginEnv(this.options.env, this.platform, this.options.secretEnv);
    const spec = buildSpawnSpec(this.plugin, this.platform);
    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.args, {
        cwd: this.plugin.dir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: spec.detached,
        ...(spec.windowsHide ? { windowsHide: true } : {}),
      });
    } catch (err) {
      const info = classifySpawnError(this.plugin, err);
      return this.failBeforeSpawn(info.reason, info.spawnErrorCode);
    }

    this.child = child;
    this.pid = child.pid;
    if (!child.stdout || !child.stdin || !child.stderr) {
      return this.failBeforeSpawn(`plugin ${this.id}: spawned process is missing stdio pipes`);
    }

    this.stderrCollector = new StderrCollector(
      child.stderr,
      this.id,
      this.redact,
      this.options.onStderr,
      this.onLog
    );

    const registry = this.options.registry ?? DEFAULT_PLUGIN_CAPABILITY_REGISTRY;
    const { availableCapabilities, methods } = registry.resolveForManifest(this.plugin.manifest);

    this.session = createPluginSession({
      stdout: child.stdout,
      stdin: child.stdin,
      stderr: null,
      pluginId: this.id,
      gatewayVersion: this.options.gatewayVersion,
      config: this.options.config,
      ...(this.options.dataDir !== undefined ? { dataDir: this.options.dataDir } : {}),
      ...(this.options.dataSocket !== undefined ? { dataSocket: this.options.dataSocket } : {}),
      availableCapabilities,
      methods,
      onLog: (message) => this.emitSafeLog(message),
      onClose: (event) => this.handleSessionClose(event),
    });

    child.once('error', (err) => this.handleSpawnError(err));
    child.once('exit', (code, signal) => {
      void this.handleProcessExit(code, signal);
    });

    return this.runHandshake();
  }

  private failBeforeSpawn(reason: string, spawnErrorCode?: string): Promise<PluginHandshakeInfo> {
    const info: PluginExitInfo = {
      kind: 'spawn_failed',
      exitCode: null,
      signal: null,
      stoppedByGateway: false,
      handshaked: false,
      reason: this.redact(reason),
      ...(spawnErrorCode ? { spawnErrorCode } : {}),
    };
    this.markProcessExited();
    this.settleExit(info);
    return Promise.reject(new PluginLaunchError(info));
  }

  private async runHandshake(): Promise<PluginHandshakeInfo> {
    const session = this.session!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOutLocally = false;
    if (this.timeouts.handshake < PROTOCOL_TIMEOUTS_MS.handshake) {
      timer = this.clock.setTimeout(() => {
        timedOutLocally = true;
        session.close('handshake timed out');
      }, this.timeouts.handshake);
    }

    try {
      const info = await session.start();
      if (this.stopRequested) {
        const exitInfo = await this.exited;
        throw new PluginLaunchError(exitInfo);
      }
      this.handshaked = true;
      return info;
    } catch (err) {
      if (err instanceof PluginLaunchError) throw err;
      if (timedOutLocally) {
        this.handshakeErrorCode = PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT;
      } else if (err instanceof PluginRpcError) {
        this.handshakeErrorCode = err.code;
      }
      this.handshakeErrorDetail = timedOutLocally
        ? 'handshake timed out'
        : this.formatHandshakeFailure(err);
      session.close('handshake failed');
      if (!this.stopRequested && !this.processExited) {
        void this.terminateProcessGroup();
      }
      const exitInfo = await this.exited;
      throw new PluginLaunchError(exitInfo);
    } finally {
      if (timer !== undefined) this.clock.clearTimeout(timer);
    }
  }

  private formatHandshakeFailure(err: unknown): string {
    if (err instanceof PluginRpcError) {
      return `${err.message} (code=${err.code})`;
    }
    return err instanceof Error ? err.message : String(err);
  }

  private async performStop(reason: string | undefined): Promise<PluginExitInfo> {
    const session = this.session;
    if (this.handshaked && session && !session.closed && !this.processExited) {
      const shutdownParams = reason !== undefined ? { reason } : {};
      await this.raceWithExit(
        session
          .request(PROTOCOL_METHODS.shutdown, shutdownParams, {
            timeoutMs: this.timeouts.shutdown,
          })
          .catch(() => {})
      );
      if (!this.processExited) {
        if (!session.closed) {
          session.notify(PROTOCOL_METHODS.exit, {});
          await this.waitStdinDrain();
          session.close(this.stopReason);
        }
        await this.waitForExitOrTimeout(this.timeouts.exitGrace);
      }
    } else if (session && !session.closed) {
      session.close(this.stopReason);
    }

    if (!this.processExited) {
      await this.terminateProcessGroup();
    }
    return this.exited;
  }

  private async waitStdinDrain(): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writableNeedDrain) return;
    await this.raceWithExit(
      new Promise<void>((resolve) => {
        const onDone = (): void => {
          this.clock.clearTimeout(timer);
          stdin.off('drain', onDone);
          stdin.off('close', onDone);
          stdin.off('error', onDone);
          resolve();
        };
        const timer = this.clock.setTimeout(onDone, Math.min(200, this.timeouts.exitGrace));
        stdin.once('drain', onDone);
        stdin.once('close', onDone);
        stdin.once('error', onDone);
      })
    );
  }

  private async terminateProcessGroup(): Promise<void> {
    if (this.processExited || this.pid === undefined) return;
    killProcessGroup(this.pid, 'SIGTERM', this.platform);
    await this.waitForExitOrTimeout(this.timeouts.exitGrace);
    if (!this.processExited) {
      killProcessGroup(this.pid, 'SIGKILL', this.platform);
    }
  }

  private handleSessionClose(event: FrameCloseEvent): void {
    if (!this.processExited) {
      this.firstCloseEvent ??= event;
    }
    this.fireClosedCleanups();
    if (!this.handshaked || this.stopRequested || this.processExited) return;

    if (
      event.reason !== 'eof' &&
      event.reason !== 'closed' &&
      !(event.reason === 'write_error' && event.detail === 'stdin closed unexpectedly')
    ) {
      void this.terminateProcessGroup();
      return;
    }

    // Unexpected EOF / stdin close: give the process a grace window to exit on its own, then terminate.
    void this.waitForExitOrTimeout(this.timeouts.exitGrace).then(() => {
      if (!this.processExited && !this.stopRequested) {
        this.killedAfterClose = true;
        return this.terminateProcessGroup();
      }
      return undefined;
    });
  }

  private handleSpawnError(err: unknown): void {
    this.markProcessExited();
    this.stderrCollector?.stop();
    this.session?.close('spawn failed');
    this.destroyStreams();
    const classified = classifySpawnError(this.plugin, err);
    const reason = this.redact(classified.reason);
    this.settleExit({
      kind: 'spawn_failed',
      exitCode: null,
      signal: null,
      stoppedByGateway: false,
      handshaked: false,
      reason,
      ...(classified.spawnErrorCode ? { spawnErrorCode: classified.spawnErrorCode } : {}),
    });
  }

  private async handleProcessExit(
    exitCode: number | null,
    signal: NodeJS.Signals | null
  ): Promise<void> {
    if (this.processExited) return;
    killProcessGroup(this.pid, 'SIGKILL', this.platform);
    this.markProcessExited();

    await this.stderrCollector?.waitDrain(this.timeouts.exitDrain, this.clock);
    this.session?.close('process exited');
    this.destroyStreams();

    const stderrTail = this.stderrCollector?.tail;
    this.settleExit(this.buildExitInfo(exitCode, signal, stderrTail));
  }

  private buildExitInfo(
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string | undefined
  ): PluginExitInfo {
    const status = formatExitStatus(exitCode, signal);
    const base = stderrTail ? { exitCode, signal, stderrTail } : { exitCode, signal };

    if (this.stopRequested) {
      return {
        ...base,
        kind: 'stopped',
        stoppedByGateway: true,
        handshaked: this.handshaked,
        reason: `plugin ${this.id} stopped (${this.stopReason}, ${status})`,
      };
    }

    if (!this.handshaked) {
      const detail = this.handshakeErrorDetail ?? 'exited before handshake completed';
      return {
        ...base,
        kind: 'handshake_failed',
        stoppedByGateway: false,
        handshaked: false,
        ...(this.handshakeErrorCode !== undefined ? { errorCode: this.handshakeErrorCode } : {}),
        reason: appendStderrTail(
          this.redact(`plugin ${this.id} handshake failed (${status}): ${detail}`),
          stderrTail
        ),
      };
    }

    const closeEvent = this.firstCloseEvent;
    const isStdinClosedOnExit =
      closeEvent?.reason === 'write_error' && closeEvent.detail === 'stdin closed unexpectedly';
    const transportBroken =
      this.killedAfterClose ||
      (closeEvent !== undefined &&
        closeEvent.reason !== 'eof' &&
        closeEvent.reason !== 'closed' &&
        !isStdinClosedOnExit);
    if (transportBroken) {
      const closeDetail = closeEvent
        ? `${closeEvent.reason}: ${closeEvent.detail}`
        : 'connection closed';
      return {
        ...base,
        kind: 'connection_closed',
        stoppedByGateway: false,
        handshaked: true,
        reason: this.redact(`plugin ${this.id} connection closed (${closeDetail}, ${status})`),
      };
    }

    return {
      ...base,
      kind: 'exited',
      stoppedByGateway: false,
      handshaked: true,
      reason: `plugin ${this.id} exited unexpectedly (${status})`,
    };
  }

  private markProcessExited(): void {
    if (this.processExited) return;
    this.processExited = true;
    this.resolveProcessExited();
  }

  private settleExit(info: PluginExitInfo): void {
    this.fireClosedCleanups();
    if (this.exitSettled) return;
    this.exitSettled = true;
    this.resolveExited(info);
  }

  private fireClosedCleanups(): void {
    if (this.closedFired) return;
    this.closedFired = true;
    const snapshot = [...this.closeCleanups];
    this.closeCleanups.clear();
    for (const fn of snapshot) {
      this.runCleanupSafely(fn);
    }
  }

  private runCleanupSafely(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.emitSafeLog(`onClosed cleanup threw: ${detail}`);
    }
  }

  private emitSafeLog(message: string): void {
    try {
      this.onLog(`[plugin:${this.id}] ${this.redact(message)}`);
    } catch {
      // Log callback errors must never crash the launcher.
    }
  }

  private destroyStreams(): void {
    try {
      this.child?.stdin?.destroy();
      this.child?.stdout?.destroy();
      this.child?.stderr?.destroy();
    } catch {
      // Best-effort stream cleanup.
    }
  }

  private async raceWithExit<T>(promise: Promise<T>): Promise<T | undefined> {
    if (this.processExited) return undefined;
    return Promise.race([
      promise,
      this.processExitedPromise.then(() => undefined),
    ]);
  }

  private async waitForExitOrTimeout(ms: number): Promise<void> {
    if (this.processExited) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.processExitedPromise,
        new Promise<void>((resolve) => {
          timer = this.clock.setTimeout(resolve, ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) this.clock.clearTimeout(timer);
    }
  }
}

export function launchGatewayPlugin(
  plugin: ValidatedGatewayPlugin,
  options: LaunchGatewayPluginOptions
): RunningGatewayPlugin {
  const controller = new PluginProcessController(plugin, options);
  return {
    id: controller.id,
    get session() {
      return controller.session;
    },
    get pid() {
      return controller.pid;
    },
    ready: controller.ready,
    exited: controller.exited,
    stop: (reason?: string) => controller.stop(reason),
    onClosed: (cleanup: () => void) => controller.onClosed(cleanup),
  };
}
