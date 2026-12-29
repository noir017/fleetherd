import crypto from 'node:crypto';
import type net from 'node:net';
import type { PluginDataChannelServer, IssuedDataChannel } from './data-channel.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { PluginViewManager } from './views.js';

export const VIEWS_STREAM_METHOD = 'views.stream';
export const VIEW_STREAM_ID_RE = /^[0-9a-f]{64}$/;
export const VIEW_STREAM_PURPOSE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
export const VIEW_STREAM_ATTACH_TTL_MS = 30_000;
export const DEFAULT_VIEW_STREAM_NEGOTIATE_TIMEOUT_MS = 10_000;
export const MAX_VIEW_STREAM_FRAME_BYTES = 16 * 1024 * 1024;
export const DEFAULT_VIEW_STREAM_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_VIEW_STREAM_TOTAL_BYTES_CEILING = 256 * 1024 * 1024;
export const MAX_VIEW_STREAM_BUFFER_BYTES = 4 * 1024 * 1024;
export const MAX_VIEW_STREAMS_PER_INSTANCE = 8;
export const MAX_VIEW_STREAMS_PER_PLUGIN = 32;
export const MAX_VIEW_STREAM_DROP_OLDEST_QUEUE = 4;

export type ViewStreamMode = 'duplex' | 'download';
export type ViewStreamDropPolicy = 'none' | 'drop-oldest';

export interface ViewStreamOpenInput {
  readonly instance: string;
  readonly sessionKey: string;
  readonly purpose: string;
  readonly mode?: ViewStreamMode;
  readonly params?: Record<string, unknown>;
  readonly maxBytes?: number;
  readonly dropPolicy?: ViewStreamDropPolicy;
  readonly signal?: AbortSignal;
}

export type ViewStreamOpenErrorCode =
  | 'not_found'
  | 'invalid_request'
  | 'plugin_not_running'
  | 'too_many_streams'
  | 'plugin_error'
  | 'timeout'
  | 'cancelled';

export type ViewStreamOpenResult =
  | {
      readonly ok: true;
      readonly streamId: string;
      readonly url: string;
      readonly mode: ViewStreamMode;
      readonly expiresAt: number;
      readonly maxBytes?: number;
      readonly maxFrameBytes: number;
      readonly dropPolicy: ViewStreamDropPolicy;
      readonly filename?: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: ViewStreamOpenErrorCode;
      readonly error: string;
      readonly rpcCode?: number;
      readonly data?: unknown;
    };

export interface ViewStreamStats {
  readonly bytesFromPlugin: number;
  readonly bytesToPlugin: number;
  readonly framesFromPlugin: number;
  readonly framesToPlugin: number;
  readonly droppedFrames: number;
}

export interface ViewStreamAttachment {
  readonly streamId: string;
  readonly pluginId: string;
  readonly viewId: string;
  readonly instance: string;
  readonly mode: ViewStreamMode;
  readonly purpose: string;
  readonly maxBytes: number | undefined;
  readonly maxFrameBytes: number;
  readonly dropPolicy: ViewStreamDropPolicy;
  readonly filename: string;
  readonly closed: boolean;
  waitReady(timeoutMs?: number): Promise<void>;
  onFrame(handler: (frame: Buffer) => void): void;
  onEnd(handler: () => void): void;
  onClose(handler: (reason: string, error?: boolean) => void): void;
  sendFrame(payload: Uint8Array): boolean;
  pausePlugin(): void;
  resumePlugin(): void;
  recordDroppedFrame(): void;
  close(reason: string, isError?: boolean): void;
  stats(): ViewStreamStats;
}

export interface PluginViewStreamManagerOptions {
  readonly views: PluginViewManager;
  readonly dataChannels: PluginDataChannelServer;
  readonly attachTtlMs?: number;
  readonly negotiateTimeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly maxStreamsPerInstance?: number;
  readonly maxStreamsPerPlugin?: number;
  readonly now?: () => number;
  readonly onLog?: (message: string) => void;
}

export class ViewStreamFrameError extends Error {
  readonly code: 'frame_too_large' | 'truncated_frame';

  constructor(code: 'frame_too_large' | 'truncated_frame', message: string) {
    super(message);
    this.name = 'ViewStreamFrameError';
    this.code = code;
  }
}

export function encodeLengthPrefixedFrame(
  payload: Uint8Array,
  maxFrameBytes = MAX_VIEW_STREAM_FRAME_BYTES
): Buffer {
  if (payload.byteLength > maxFrameBytes) {
    throw new ViewStreamFrameError(
      'frame_too_large',
      `stream frame exceeds limit (${payload.byteLength} > ${maxFrameBytes} bytes)`
    );
  }
  const out = Buffer.allocUnsafe(4 + payload.byteLength);
  out.writeUInt32BE(payload.byteLength, 0);
  if (payload.byteLength > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 4);
  }
  return out;
}

/**
 * Incremental decoder for 4-byte big-endian uint32 length-prefixed binary frames.
 * Checks `maxFrameBytes` immediately on the 4-byte header before buffering payload bytes.
 */
export class LengthPrefixedFrameDecoder {
  private readonly maxFrameBytes: number;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(maxFrameBytes = MAX_VIEW_STREAM_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Buffer): Buffer[] {
    if (chunk.length > 0) {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    }
    const frames: Buffer[] = [];
    let offset = 0;
    while (this.buffer.length - offset >= 4) {
      const len = this.buffer.readUInt32BE(offset);
      if (len > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        throw new ViewStreamFrameError(
          'frame_too_large',
          `stream frame length ${len} exceeds cap ${this.maxFrameBytes}`
        );
      }
      if (this.buffer.length - offset - 4 < len) break;
      const frame = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + len));
      frames.push(frame);
      offset += 4 + len;
    }
    if (offset > 0) {
      this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    }
    return frames;
  }

  hasPartialFrame(): boolean {
    return this.buffer.length > 0;
  }
}

export function sanitizeDownloadFilename(raw?: string): string {
  if (typeof raw !== 'string') return 'download';
  const stripped = raw.replace(/[\u0000-\u001f\u007f"\\]/g, '').trim();
  const base = stripped.split('/').pop()?.trim() ?? '';
  if (!base || base === '.' || base === '..') return 'download';
  return base.slice(0, 180);
}

function sameSessionKey(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function clampPositiveInt(value: unknown, ceiling: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(Math.floor(value), ceiling);
}

function mapStreamRpcError(err: unknown): Extract<ViewStreamOpenResult, { ok: false }> {
  if (err instanceof PluginRpcError) {
    const status =
      err.code === PROTOCOL_ERROR_CODES.PERMISSION_DENIED
        ? 403
        : err.code === PROTOCOL_ERROR_CODES.INVALID_PARAMS
          ? 400
          : err.code === PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND
            ? 501
            : err.code === PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT
              ? 504
              : err.code === PROTOCOL_ERROR_CODES.REQUEST_CANCELLED
                ? 499
                : 502;
    return {
      ok: false,
      status,
      code:
        err.code === PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT
          ? 'timeout'
          : err.code === PROTOCOL_ERROR_CODES.REQUEST_CANCELLED
            ? 'cancelled'
            : 'plugin_error',
      error: err.message,
      rpcCode: err.code,
      ...(err.data !== undefined ? { data: err.data } : {}),
    };
  }
  return {
    ok: false,
    status: 502,
    code: 'plugin_error',
    error: err instanceof Error ? err.message : String(err),
  };
}

interface ParsedStreamMeta {
  readonly filename: string;
  readonly maxBytes: number | undefined;
  readonly maxFrameBytes: number;
  readonly dropPolicy: ViewStreamDropPolicy;
}

function parsePluginStreamMeta(
  raw: unknown,
  mode: ViewStreamMode,
  requestedMaxBytes: number | undefined,
  requestedDropPolicy: ViewStreamDropPolicy
): ParsedStreamMeta {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const filename = sanitizeDownloadFilename(typeof obj.filename === 'string' ? obj.filename : undefined);
  const pluginFrameMax = clampPositiveInt(obj.maxFrameBytes, MAX_VIEW_STREAM_FRAME_BYTES);
  const maxFrameBytes = pluginFrameMax ?? MAX_VIEW_STREAM_FRAME_BYTES;

  const pluginMaxBytes = clampPositiveInt(obj.maxBytes, MAX_VIEW_STREAM_TOTAL_BYTES_CEILING);
  const reqMax = clampPositiveInt(requestedMaxBytes, MAX_VIEW_STREAM_TOTAL_BYTES_CEILING);
  let maxBytes: number | undefined;
  if (pluginMaxBytes !== undefined && reqMax !== undefined) {
    maxBytes = Math.min(pluginMaxBytes, reqMax);
  } else {
    maxBytes = pluginMaxBytes ?? reqMax;
  }
  if (mode === 'download' && maxBytes === undefined) {
    maxBytes = DEFAULT_VIEW_STREAM_MAX_DOWNLOAD_BYTES;
  }

  let dropPolicy: ViewStreamDropPolicy = requestedDropPolicy;
  if (mode === 'download') {
    dropPolicy = 'none';
  } else if (obj.dropPolicy === 'drop-oldest' || obj.dropPolicy === 'none') {
    dropPolicy = obj.dropPolicy;
  }

  return { filename, maxBytes, maxFrameBytes, dropPolicy };
}

class StreamSessionRecord implements ViewStreamAttachment {
  readonly streamId: string;
  readonly pluginId: string;
  readonly viewId: string;
  readonly instance: string;
  readonly sessionKey: string;
  readonly mode: ViewStreamMode;
  readonly purpose: string;
  readonly expiresAt: number;
  maxBytes: number | undefined;
  maxFrameBytes: number;
  dropPolicy: ViewStreamDropPolicy;
  filename: string;

  attached = false;
  private _closed = false;
  private pluginSocket: net.Socket | undefined;
  private pluginInitialData: Buffer | undefined;
  private pluginEnded = false;
  private issuedChannel: IssuedDataChannel | undefined;
  private attachTimer: ReturnType<typeof setTimeout> | undefined;
  private decoder: LengthPrefixedFrameDecoder;
  private readonly maxBufferBytes: number;
  private readonly onDispose: (record: StreamSessionRecord, reason: string) => void;

  private frameHandler: ((frame: Buffer) => void) | undefined;
  private endHandler: (() => void) | undefined;
  private closeHandler: ((reason: string, error?: boolean) => void) | undefined;
  private readyWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private pendingToPlugin: Buffer[] = [];
  private pendingToPluginBytes = 0;

  private bytesFromPlugin = 0;
  private bytesToPlugin = 0;
  private framesFromPlugin = 0;
  private framesToPlugin = 0;
  private droppedFrames = 0;

  constructor(init: {
    streamId: string;
    pluginId: string;
    viewId: string;
    instance: string;
    sessionKey: string;
    mode: ViewStreamMode;
    purpose: string;
    expiresAt: number;
    maxBytes: number | undefined;
    maxFrameBytes: number;
    dropPolicy: ViewStreamDropPolicy;
    filename: string;
    maxBufferBytes: number;
    onDispose: (record: StreamSessionRecord, reason: string) => void;
  }) {
    this.streamId = init.streamId;
    this.pluginId = init.pluginId;
    this.viewId = init.viewId;
    this.instance = init.instance;
    this.sessionKey = init.sessionKey;
    this.mode = init.mode;
    this.purpose = init.purpose;
    this.expiresAt = init.expiresAt;
    this.maxBytes = init.maxBytes;
    this.maxFrameBytes = init.maxFrameBytes;
    this.dropPolicy = init.dropPolicy;
    this.filename = init.filename;
    this.maxBufferBytes = init.maxBufferBytes;
    this.onDispose = init.onDispose;
    this.decoder = new LengthPrefixedFrameDecoder(init.maxFrameBytes);
  }

  get closed(): boolean {
    return this._closed;
  }

  applyMeta(meta: ParsedStreamMeta): void {
    this.filename = meta.filename;
    this.maxBytes = meta.maxBytes;
    this.maxFrameBytes = meta.maxFrameBytes;
    this.dropPolicy = meta.dropPolicy;
    this.decoder = new LengthPrefixedFrameDecoder(meta.maxFrameBytes);
  }

  setIssuedChannel(issued: IssuedDataChannel): void {
    this.issuedChannel = issued;
  }

  armAttachTimer(ttlMs: number): void {
    this.clearAttachTimer();
    this.attachTimer = setTimeout(() => {
      if (!this.attached && !this._closed) {
        this.close('attach_expired', true);
      }
    }, ttlMs);
    this.attachTimer.unref?.();
  }

  clearAttachTimer(): void {
    if (this.attachTimer) {
      clearTimeout(this.attachTimer);
      this.attachTimer = undefined;
    }
  }

  acceptPluginSocket(socket: net.Socket, initialData: Buffer): void {
    if (this._closed) {
      socket.destroy();
      return;
    }
    this.pluginSocket = socket;
    this.pluginInitialData = initialData;
    socket.on('error', () => this.close('plugin_socket_error', true));
    socket.on('close', () => {
      if (!this._closed && !this.pluginEnded) {
        this.close('plugin_disconnected', true);
      }
    });
    if (!this.attached) {
      // Pause until the browser attaches so we do not drop frames or grow unbounded memory.
      socket.pause();
    }
    if (this.pendingToPlugin.length > 0 && !this._closed && !socket.destroyed) {
      const queued = this.pendingToPlugin;
      this.pendingToPlugin = [];
      this.pendingToPluginBytes = 0;
      for (const framed of queued) {
        if (this._closed || socket.destroyed) break;
        socket.write(framed);
      }
    }
    this.flushReadyWaiters();
    if (this.attached && this.frameHandler) {
      this.startReadingPlugin();
    }
  }

  markAttached(): void {
    this.attached = true;
    this.clearAttachTimer();
  }

  waitReady(timeoutMs = VIEW_STREAM_ATTACH_TTL_MS): Promise<void> {
    if (this.pluginSocket) return Promise.resolve();
    if (this._closed) return Promise.reject(new Error('stream closed'));
    return new Promise<void>((resolve, reject) => {
      const waiter = { resolve: () => {}, reject: (_err: Error) => {} };
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(waiter);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        this.close('plugin_connect_timeout', true);
        reject(new Error('plugin data channel timeout'));
      }, timeoutMs);
      timer.unref?.();
      waiter.resolve = () => {
        clearTimeout(timer);
        resolve();
      };
      waiter.reject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.readyWaiters.push(waiter);
    });
  }

  onFrame(handler: (frame: Buffer) => void): void {
    this.frameHandler = handler;
    if (this.pluginSocket && this.attached) {
      this.startReadingPlugin();
    }
  }

  onEnd(handler: () => void): void {
    this.endHandler = handler;
    if (this.pluginEnded) {
      handler();
    }
  }

  onClose(handler: (reason: string, error?: boolean) => void): void {
    this.closeHandler = handler;
  }

  sendFrame(payload: Uint8Array): boolean {
    if (this._closed) return false;
    if (payload.byteLength > this.maxFrameBytes) {
      this.close('client_frame_too_large', true);
      return false;
    }
    if (this.maxBytes !== undefined && this.bytesToPlugin + payload.byteLength > this.maxBytes) {
      this.close('client_size_limit_exceeded', true);
      return false;
    }
    if (!this.pluginSocket) {
      const framed = encodeLengthPrefixedFrame(payload, this.maxFrameBytes);
      if (this.pendingToPluginBytes + framed.length > this.maxBufferBytes) {
        this.close('plugin_slow_consumer', true);
        return false;
      }
      this.pendingToPlugin.push(framed);
      this.pendingToPluginBytes += framed.length;
      this.bytesToPlugin += payload.byteLength;
      this.framesToPlugin += 1;
      return true;
    }
    if (this.pluginSocket.destroyed) return false;
    if (this.pluginSocket.writableLength + payload.byteLength + 4 > this.maxBufferBytes) {
      this.close('plugin_slow_consumer', true);
      return false;
    }
    const framed = encodeLengthPrefixedFrame(payload, this.maxFrameBytes);
    this.bytesToPlugin += payload.byteLength;
    this.framesToPlugin += 1;
    return this.pluginSocket.write(framed);
  }

  pausePlugin(): void {
    this.pluginSocket?.pause();
  }

  resumePlugin(): void {
    if (!this._closed) {
      this.pluginSocket?.resume();
    }
  }

  recordDroppedFrame(): void {
    this.droppedFrames += 1;
  }

  stats(): ViewStreamStats {
    return {
      bytesFromPlugin: this.bytesFromPlugin,
      bytesToPlugin: this.bytesToPlugin,
      framesFromPlugin: this.framesFromPlugin,
      framesToPlugin: this.framesToPlugin,
      droppedFrames: this.droppedFrames,
    };
  }

  close(reason: string, isError = false): void {
    if (this._closed) return;
    this._closed = true;
    this.clearAttachTimer();
    this.issuedChannel?.revoke();
    this.issuedChannel = undefined;
    this.pendingToPlugin = [];
    this.pendingToPluginBytes = 0;
    const sock = this.pluginSocket;
    this.pluginSocket = undefined;
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
    const err = new Error(`stream closed: ${reason}`);
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const w of waiters) w.reject(err);
    this.onDispose(this, reason);
    this.closeHandler?.(reason, isError);
  }

  private flushReadyWaiters(): void {
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const w of waiters) w.resolve();
  }

  private readingStarted = false;

  private startReadingPlugin(): void {
    if (this.readingStarted || !this.pluginSocket || this._closed) return;
    this.readingStarted = true;
    const sock = this.pluginSocket;
    const initial = this.pluginInitialData;
    this.pluginInitialData = undefined;

    sock.on('data', (chunk: Buffer) => this.handlePluginChunk(chunk));
    sock.on('end', () => {
      if (this._closed) return;
      if (this.decoder.hasPartialFrame()) {
        this.close('truncated_frame', true);
        return;
      }
      this.pluginEnded = true;
      this.endHandler?.();
      this.close('eof', false);
    });

    if (initial && initial.length > 0) {
      this.handlePluginChunk(initial);
    }
    if (!this._closed) {
      sock.resume();
    }
  }

  private handlePluginChunk(chunk: Buffer): void {
    if (this._closed) return;
    let frames: Buffer[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      const reason = err instanceof ViewStreamFrameError ? err.code : 'frame_decode_error';
      this.close(reason, true);
      return;
    }
    for (const frame of frames) {
      if (this._closed) return;
      if (this.maxBytes !== undefined && this.bytesFromPlugin + frame.length > this.maxBytes) {
        this.close('size_limit_exceeded', true);
        return;
      }
      this.bytesFromPlugin += frame.length;
      this.framesFromPlugin += 1;
      this.frameHandler?.(frame);
    }
  }
}

export class PluginViewStreamManager {
  private readonly views: PluginViewManager;
  private readonly dataChannels: PluginDataChannelServer;
  private readonly attachTtlMs: number;
  private readonly negotiateTimeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly maxStreamsPerInstance: number;
  private readonly maxStreamsPerPlugin: number;
  private readonly now: () => number;
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly streams = new Map<string, StreamSessionRecord>();
  private readonly unsubViews: () => void;

  constructor(options: PluginViewStreamManagerOptions) {
    this.views = options.views;
    this.dataChannels = options.dataChannels;
    this.attachTtlMs = options.attachTtlMs ?? VIEW_STREAM_ATTACH_TTL_MS;
    this.negotiateTimeoutMs = options.negotiateTimeoutMs ?? DEFAULT_VIEW_STREAM_NEGOTIATE_TIMEOUT_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? MAX_VIEW_STREAM_BUFFER_BYTES;
    this.maxStreamsPerInstance = options.maxStreamsPerInstance ?? MAX_VIEW_STREAMS_PER_INSTANCE;
    this.maxStreamsPerPlugin = options.maxStreamsPerPlugin ?? MAX_VIEW_STREAMS_PER_PLUGIN;
    this.now = options.now ?? Date.now;
    this.onLog = options.onLog;

    this.unsubViews = this.views.onInstanceRemoved((info) => {
      this.closeForInstance(info.instance, info.reason);
    });
  }

  dispose(): void {
    this.unsubViews();
    for (const rec of [...this.streams.values()]) {
      rec.close('manager_disposed', false);
    }
    this.streams.clear();
  }

  async openStream(input: ViewStreamOpenInput): Promise<ViewStreamOpenResult> {
    const checked = this.validateOpenStream(input);
    if (!checked.ok) return checked.error;
    const { mode, dropPolicy, resolved, session } = checked;

    await this.dataChannels.ensurePluginSocket(resolved.pluginId);
    const streamId = crypto.randomBytes(32).toString('hex');
    const expiresAt = this.now() + this.attachTtlMs;
    const record = new StreamSessionRecord({
      streamId,
      pluginId: resolved.pluginId,
      viewId: resolved.viewId,
      instance: resolved.instance,
      sessionKey: resolved.sessionKey,
      mode,
      purpose: input.purpose,
      expiresAt,
      maxBytes: mode === 'download' ? DEFAULT_VIEW_STREAM_MAX_DOWNLOAD_BYTES : input.maxBytes,
      maxFrameBytes: MAX_VIEW_STREAM_FRAME_BYTES,
      dropPolicy,
      filename: 'download',
      maxBufferBytes: this.maxBufferBytes,
      onDispose: (rec, reason) => this.handleStreamDisposed(rec, reason),
    });

    const issued = this.dataChannels.issueChannel(resolved.pluginId, {
      purpose: VIEWS_STREAM_METHOD,
      ttlMs: this.attachTtlMs,
      onAccept: (socket, initialData) => record.acceptPluginSocket(socket, initialData),
      onExpire: () => {
        if (!record.closed) record.close('channel_expired', true);
      },
    });
    record.setIssuedChannel(issued);
    this.streams.set(streamId, record);

    const context: Record<string, unknown> = {
      operator: 'owner',
      actor: 'operator',
      pluginId: resolved.pluginId,
      view: resolved.viewId,
      ...(resolved.topic !== undefined ? { topic: resolved.topic } : {}),
    };

    try {
      const rpcResult = await session.request(
        VIEWS_STREAM_METHOD,
        {
          instance: resolved.instance,
          view: resolved.viewId,
          streamId,
          purpose: input.purpose,
          mode,
          channel: issued.channel,
          ...(input.params !== undefined ? { params: input.params } : {}),
          context,
        },
        { timeoutMs: this.negotiateTimeoutMs, ...(input.signal ? { signal: input.signal } : {}) }
      );
      if (record.closed) {
        return { ok: false, status: 409, code: 'cancelled', error: 'Stream closed during negotiation.' };
      }
      const meta = parsePluginStreamMeta(rpcResult, mode, input.maxBytes, dropPolicy);
      record.applyMeta(meta);
      record.armAttachTimer(this.attachTtlMs);
      return {
        ok: true,
        streamId,
        url: `/api/gateway-plugins/views/stream/${streamId}`,
        mode,
        expiresAt,
        ...(meta.maxBytes !== undefined ? { maxBytes: meta.maxBytes } : {}),
        maxFrameBytes: meta.maxFrameBytes,
        dropPolicy: meta.dropPolicy,
        ...(mode === 'download' ? { filename: meta.filename } : {}),
      };
    } catch (err) {
      record.close('negotiate_failed', true);
      return mapStreamRpcError(err);
    }
  }

  attachStream(
    streamId: string,
    sessionKey: string,
    expectedMode: ViewStreamMode
  ): ViewStreamAttachment | undefined {
    if (!VIEW_STREAM_ID_RE.test(streamId)) return undefined;
    const record = this.streams.get(streamId);
    if (!record || record.closed || record.attached) return undefined;
    if (record.mode !== expectedMode) return undefined;
    if (!sameSessionKey(record.sessionKey, sessionKey)) return undefined;
    if (this.now() > record.expiresAt) {
      record.close('attach_expired', true);
      return undefined;
    }
    if (!this.views.resolveValidInstance(record.instance, sessionKey)) {
      record.close('view_invalid', true);
      return undefined;
    }
    record.markAttached();
    return record;
  }

  closeForInstance(instance: string, reason = 'view_closed'): number {
    let closed = 0;
    for (const rec of [...this.streams.values()]) {
      if (rec.instance !== instance) continue;
      rec.close(reason, false);
      closed += 1;
    }
    return closed;
  }

  closeForSession(sessionKey: string, reason = 'logout'): number {
    let closed = 0;
    for (const rec of [...this.streams.values()]) {
      if (!sameSessionKey(rec.sessionKey, sessionKey)) continue;
      rec.close(reason, false);
      closed += 1;
    }
    return closed;
  }

  invalidatePlugin(pluginId: string, reason = 'plugin_stopped'): number {
    let closed = 0;
    for (const rec of [...this.streams.values()]) {
      if (rec.pluginId !== pluginId) continue;
      rec.close(reason, false);
      closed += 1;
    }
    return closed;
  }

  activeCount(): number {
    return this.streams.size;
  }

  private countForInstance(instance: string): number {
    let n = 0;
    for (const rec of this.streams.values()) {
      if (rec.instance === instance) n += 1;
    }
    return n;
  }

  private validateOpenStream(
    input: ViewStreamOpenInput
  ):
    | {
        ok: true;
        mode: ViewStreamMode;
        dropPolicy: ViewStreamDropPolicy;
        resolved: NonNullable<ReturnType<PluginViewManager['resolveValidInstance']>>;
        session: NonNullable<
          NonNullable<ReturnType<PluginViewManager['resolveValidInstance']>>['runtime']['session']
        >;
      }
    | { ok: false; error: Extract<ViewStreamOpenResult, { ok: false }> } {
    if (!VIEW_STREAM_PURPOSE_RE.test(input.purpose)) {
      return { ok: false, error: { ok: false, status: 400, code: 'invalid_request', error: 'Invalid stream purpose.' } };
    }
    const mode: ViewStreamMode = input.mode ?? 'duplex';
    if (mode !== 'duplex' && mode !== 'download') {
      return { ok: false, error: { ok: false, status: 400, code: 'invalid_request', error: 'Invalid stream mode.' } };
    }
    const resolved = this.views.resolveValidInstance(input.instance, input.sessionKey);
    if (!resolved) {
      return { ok: false, error: { ok: false, status: 404, code: 'not_found', error: 'View instance not found.' } };
    }
    if (!resolved.runtime.session) {
      return { ok: false, error: { ok: false, status: 503, code: 'plugin_not_running', error: 'Plugin is not running.' } };
    }
    if (this.countForInstance(resolved.instance) >= this.maxStreamsPerInstance) {
      return {
        ok: false,
        error: {
          ok: false,
          status: 429,
          code: 'too_many_streams',
          error: `Too many active streams for view instance (max ${this.maxStreamsPerInstance}).`,
        },
      };
    }
    if (this.countForPlugin(resolved.pluginId) >= this.maxStreamsPerPlugin) {
      return {
        ok: false,
        error: {
          ok: false,
          status: 429,
          code: 'too_many_streams',
          error: `Too many active streams for plugin (max ${this.maxStreamsPerPlugin}).`,
        },
      };
    }
    const dropPolicy: ViewStreamDropPolicy = mode === 'download' ? 'none' : (input.dropPolicy ?? 'none');
    return { ok: true, mode, dropPolicy, resolved, session: resolved.runtime.session };
  }

  private countForPlugin(pluginId: string): number {
    let n = 0;
    for (const rec of this.streams.values()) {
      if (rec.pluginId === pluginId) n += 1;
    }
    return n;
  }

  private handleStreamDisposed(record: StreamSessionRecord, reason: string): void {
    this.streams.delete(record.streamId);
    const s = record.stats();
    this.onLog?.(
      `[plugins] view stream closed plugin=${record.pluginId} view=${record.viewId} ` +
        `stream=${record.streamId.slice(0, 12)} purpose=${record.purpose} mode=${record.mode} ` +
        `in=${s.bytesFromPlugin}B/${s.framesFromPlugin}f out=${s.bytesToPlugin}B/${s.framesToPlugin}f ` +
        `dropped=${s.droppedFrames} reason=${reason}`
    );
  }
}
