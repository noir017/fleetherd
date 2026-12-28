import type { Readable, Writable } from 'node:stream';
import {
  MAX_FRAME_BYTES,
  PROTOCOL_ERROR_CODES,
  parseProtocolMessage,
  type JsonRpcErrorResponse,
  type JsonRpcMessage,
  type ParsedProtocolMessage,
  type RequestId,
} from './protocol.js';

/** Maximum buffered outbound bytes waiting on stdin before closing the connection. */
export const MAX_WRITE_BUFFER_BYTES = 4 << 20; // 4 MiB

/** Maximum UTF-8 bytes retained per stderr log line (also bounds the unread log buffer). */
export const MAX_LOG_LINE_BYTES = 16 << 10; // 16 KiB

// Node's default TextDecoder strips BOM and Buffer.toString('utf8') replaces invalid bytes with U+FFFD.
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const LENIENT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });
const ASCII_WHITESPACE_RE = /^[ \t\r]*$/;

export type InboundProtocolMessage = Exclude<ParsedProtocolMessage, { kind: 'invalid' }>;

export type FrameCloseReason =
  | 'closed'
  | 'eof'
  | 'truncated_frame'
  | 'frame_too_large'
  | 'parse_error'
  | 'write_buffer_overflow'
  | 'read_error'
  | 'write_error';

export interface FrameCloseEvent {
  readonly reason: FrameCloseReason;
  readonly detail: string;
  readonly error?: unknown;
}

export interface PluginLogLine {
  readonly line: string;
  readonly truncated: boolean;
}

export type FrameWriteErrorCode =
  | 'connection_closed'
  | 'frame_too_large'
  | 'write_buffer_overflow'
  | 'serialization_error';

export class FrameWriteError extends Error {
  readonly code: FrameWriteErrorCode;

  constructor(code: FrameWriteErrorCode, message: string) {
    super(message);
    this.name = 'FrameWriteError';
    this.code = code;
  }
}

export type FrameSendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: FrameWriteError };

export interface PluginFrameTransportOptions {
  readonly stdout: Readable;
  readonly stdin: Writable;
  readonly stderr?: Readable | null;
  readonly onMessage: (message: InboundProtocolMessage) => void;
  readonly onLog?: (entry: PluginLogLine) => void;
  readonly onClose?: (event: FrameCloseEvent) => void;
  readonly maxFrameBytes?: number;
  readonly maxWriteBufferBytes?: number;
  readonly maxLogLineBytes?: number;
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return Buffer.from(String(chunk), 'utf8');
}

function concatAndStripTrailingCr(chunks: Buffer[], totalBytes: number): Buffer {
  if (totalBytes === 0) return Buffer.alloc(0);
  const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
  return combined[combined.length - 1] === 0x0d
    ? combined.subarray(0, combined.length - 1)
    : combined;
}

class BoundedLogReader {
  private readonly stream: Readable;
  private readonly maxLineBytes: number;
  private readonly onLog: ((entry: PluginLogLine) => void) | undefined;
  private chunks: Buffer[] = [];
  private bytes = 0;
  private truncated = false;
  private active = true;

  private readonly onData = (raw: unknown): void => {
    if (!this.active) return;
    this.consumeChunk(toBuffer(raw));
  };

  private readonly onEnd = (): void => {
    if (!this.active) return;
    if (this.bytes > 0 || this.truncated) {
      this.flushLine();
    }
    this.active = false;
  };

  private readonly onError = (): void => {
    // Stderr errors must never tear down the protocol transport or crash the gateway.
    this.chunks = [];
    this.bytes = 0;
    this.truncated = false;
    this.active = false;
  };

  constructor(
    stream: Readable,
    maxLineBytes: number,
    onLog: ((entry: PluginLogLine) => void) | undefined
  ) {
    this.stream = stream;
    this.maxLineBytes = maxLineBytes;
    this.onLog = onLog;
    this.stream.on('data', this.onData);
    this.stream.on('end', this.onEnd);
    this.stream.on('error', this.onError);
  }

  get bufferedBytes(): number {
    return this.bytes;
  }

  stop(): void {
    this.active = false;
    this.chunks = [];
    this.bytes = 0;
    this.truncated = false;
    this.stream.off('data', this.onData);
    this.stream.off('end', this.onEnd);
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
    const room = this.maxLineBytes - this.bytes;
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
    const buf = this.truncated
      ? Buffer.concat(this.chunks, this.bytes)
      : concatAndStripTrailingCr(this.chunks, this.bytes);
    const truncated = this.truncated;
    this.chunks = [];
    this.bytes = 0;
    this.truncated = false;
    this.onLog?.({
      line: LENIENT_UTF8_DECODER.decode(buf),
      truncated,
    });
  }
}

/**
 * Bounded NDJSON frame transport over a plugin's stdio streams with separated stderr logging.
 * Pure framing & envelope validation layer: does not track in-flight request IDs or spawn processes.
 */
export class PluginFrameTransport {
  readonly maxFrameBytes: number;
  readonly maxWriteBufferBytes: number;
  readonly maxLogLineBytes: number;

  private readonly stdout: Readable;
  private readonly stdin: Writable;
  private readonly onMessage: (message: InboundProtocolMessage) => void;
  private readonly onClose: ((event: FrameCloseEvent) => void) | undefined;
  private readonly logReader: BoundedLogReader | undefined;

  private isClosed = false;
  private readChunks: Buffer[] = [];
  private readBytes = 0;

  private writeQueue: Buffer[] = [];
  private writeQueueHead = 0;
  private queuedWriteBytes = 0;
  private inFlightWriteBytes = 0;
  private waitingDrain = false;

  private readonly handleStdoutData = (raw: unknown): void => {
    if (this.isClosed) return;
    this.consumeStdoutChunk(toBuffer(raw));
  };

  private readonly handleStdoutEnd = (): void => {
    if (this.isClosed) return;
    if (this.readBytes > 0) {
      this.shutdown('truncated_frame', 'stdout closed with an incomplete frame', undefined, false);
    } else {
      this.shutdown('eof', 'stdout closed cleanly', undefined, true);
    }
  };

  private readonly handleStdoutError = (err: unknown): void => {
    if (this.isClosed) return;
    this.shutdown('read_error', 'stdout stream error', err, false);
  };

  private readonly handleStdinDrain = (): void => {
    if (this.isClosed) return;
    this.waitingDrain = false;
    this.flushWriteQueue();
  };

  private readonly handleStdinError = (err: unknown): void => {
    if (this.isClosed) return;
    this.shutdown('write_error', 'stdin stream error', err, false);
  };

  private readonly handleStdinClose = (): void => {
    if (this.isClosed) return;
    this.shutdown('write_error', 'stdin closed unexpectedly', undefined, false);
  };

  constructor(options: PluginFrameTransportOptions) {
    this.stdout = options.stdout;
    this.stdin = options.stdin;
    this.onMessage = options.onMessage;
    this.onClose = options.onClose;
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.maxWriteBufferBytes = options.maxWriteBufferBytes ?? MAX_WRITE_BUFFER_BYTES;
    this.maxLogLineBytes = options.maxLogLineBytes ?? MAX_LOG_LINE_BYTES;

    this.stdout.on('data', this.handleStdoutData);
    this.stdout.on('end', this.handleStdoutEnd);
    this.stdout.on('close', this.handleStdoutEnd);
    this.stdout.on('error', this.handleStdoutError);

    this.stdin.on('drain', this.handleStdinDrain);
    this.stdin.on('error', this.handleStdinError);
    this.stdin.on('close', this.handleStdinClose);

    if (options.stderr) {
      this.logReader = new BoundedLogReader(options.stderr, this.maxLogLineBytes, options.onLog);
    }
  }

  get closed(): boolean {
    return this.isClosed;
  }

  get bufferedReadBytes(): number {
    return this.readBytes;
  }

  get bufferedWriteBytes(): number {
    return Math.max(this.inFlightWriteBytes, this.stdin.writableLength) + this.queuedWriteBytes;
  }

  get bufferedLogBytes(): number {
    return this.logReader?.bufferedBytes ?? 0;
  }

  send(message: JsonRpcMessage): FrameSendResult {
    if (this.isClosed) {
      return {
        ok: false,
        error: new FrameWriteError('connection_closed', 'cannot write to a closed frame transport'),
      };
    }
    if (this.stdin.destroyed || this.stdin.writableEnded) {
      this.shutdown('write_error', 'stdin is not writable', undefined, false);
      return {
        ok: false,
        error: new FrameWriteError('connection_closed', 'stdin is no longer writable'),
      };
    }

    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(message);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: new FrameWriteError('serialization_error', `failed to serialize frame: ${detail}`),
      };
    }
    if (typeof serialized !== 'string') {
      return {
        ok: false,
        error: new FrameWriteError('serialization_error', 'frame serialized to undefined'),
      };
    }

    const payloadBytes = Buffer.byteLength(serialized, 'utf8');
    if (payloadBytes > this.maxFrameBytes) {
      return {
        ok: false,
        error: new FrameWriteError(
          'frame_too_large',
          `outbound frame size ${payloadBytes} exceeds max ${this.maxFrameBytes} bytes`
        ),
      };
    }

    const frameBuf = Buffer.allocUnsafe(payloadBytes + 1);
    frameBuf.write(serialized, 0, payloadBytes, 'utf8');
    frameBuf[payloadBytes] = 0x0a;

    return this.enqueueWrite(frameBuf);
  }

  close(detail = 'closed by caller'): void {
    this.shutdown('closed', detail, undefined, true);
  }

  private enqueueWrite(frameBuf: Buffer): FrameSendResult {
    const projected = this.bufferedWriteBytes + frameBuf.length;
    if (projected > this.maxWriteBufferBytes) {
      const message = `write buffer would reach ${projected} bytes, exceeding max ${this.maxWriteBufferBytes} bytes`;
      this.shutdown('write_buffer_overflow', message, undefined, false);
      return {
        ok: false,
        error: new FrameWriteError('write_buffer_overflow', message),
      };
    }

    if (this.waitingDrain) {
      this.writeQueue.push(frameBuf);
      this.queuedWriteBytes += frameBuf.length;
      return { ok: true };
    }

    return this.writeToStdin(frameBuf);
  }

  private writeToStdin(frameBuf: Buffer): FrameSendResult {
    const len = frameBuf.length;
    this.inFlightWriteBytes += len;
    try {
      const ok = this.stdin.write(frameBuf, (err) => {
        this.inFlightWriteBytes = Math.max(0, this.inFlightWriteBytes - len);
        if (err && !this.isClosed) {
          this.shutdown('write_error', 'stdin write callback failed', err, false);
        }
      });
      if (!ok) {
        this.waitingDrain = true;
      }
      return { ok: true };
    } catch (err) {
      this.inFlightWriteBytes = Math.max(0, this.inFlightWriteBytes - len);
      this.shutdown('write_error', 'stdin write threw synchronously', err, false);
      return {
        ok: false,
        error: new FrameWriteError('connection_closed', 'stdin write failed'),
      };
    }
  }

  private flushWriteQueue(): void {
    while (!this.isClosed && !this.waitingDrain && this.writeQueueHead < this.writeQueue.length) {
      const next = this.writeQueue[this.writeQueueHead]!;
      this.writeQueueHead += 1;
      this.queuedWriteBytes -= next.length;
      const res = this.writeToStdin(next);
      if (!res.ok) return;
    }
    if (this.writeQueueHead >= this.writeQueue.length) {
      this.writeQueue = [];
      this.writeQueueHead = 0;
    }
  }

  private consumeStdoutChunk(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length && !this.isClosed) {
      const nl = chunk.indexOf(0x0a, offset);
      if (nl === -1) {
        this.appendPartialLine(chunk, offset);
        return;
      }
      this.completeLine(chunk, offset, nl);
      offset = nl + 1;
    }
  }

  private appendPartialLine(chunk: Buffer, offset: number): void {
    const segLen = chunk.length - offset;
    const nextLen = this.readBytes + segLen;
    // Allow maxFrameBytes + 1 only when the trailing byte is CR that may precede LF.
    const exceeds =
      nextLen > this.maxFrameBytes + 1 ||
      (nextLen === this.maxFrameBytes + 1 && chunk[chunk.length - 1] !== 0x0d);
    if (exceeds) {
      this.shutdown(
        'frame_too_large',
        `inbound frame exceeded max ${this.maxFrameBytes} bytes`,
        undefined,
        false
      );
      return;
    }
    this.readChunks.push(Buffer.from(chunk.subarray(offset)));
    this.readBytes = nextLen;
  }

  private completeLine(chunk: Buffer, offset: number, nl: number): void {
    const segLen = nl - offset;
    const rawLen = this.readBytes + segLen;
    const lastByte = this.getTrailingByte(chunk, nl, segLen);
    const effectiveLen = rawLen > 0 && lastByte === 0x0d ? rawLen - 1 : rawLen;

    if (effectiveLen > this.maxFrameBytes) {
      this.shutdown(
        'frame_too_large',
        `inbound frame size ${effectiveLen} exceeded max ${this.maxFrameBytes} bytes`,
        undefined,
        false
      );
      return;
    }

    if (segLen > 0) {
      this.readChunks.push(chunk.subarray(offset, nl));
    }
    const lineBuf = concatAndStripTrailingCr(this.readChunks, rawLen);
    this.readChunks = [];
    this.readBytes = 0;

    this.processLine(lineBuf);
  }

  private getTrailingByte(chunk: Buffer, nl: number, segLen: number): number | undefined {
    if (segLen > 0) return chunk[nl - 1];
    const lastChunk = this.readChunks[this.readChunks.length - 1];
    return lastChunk ? lastChunk[lastChunk.length - 1] : undefined;
  }

  private processLine(lineBuf: Buffer): void {
    if (lineBuf.length === 0) return;

    let text: string;
    try {
      text = STRICT_UTF8_DECODER.decode(lineBuf);
    } catch (err) {
      this.sendParseErrorAndClose('Invalid UTF-8', err);
      return;
    }

    if (ASCII_WHITESPACE_RE.test(text)) return;

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(text);
    } catch (err) {
      this.sendParseErrorAndClose('Parse error', err);
      return;
    }

    const parsed = parseProtocolMessage(rawJson);
    if (parsed.kind === 'invalid') {
      this.sendInvalidRequest(parsed.id, parsed.reason);
      return;
    }

    this.onMessage(parsed);
  }

  private sendParseErrorAndClose(detail: string, err: unknown): void {
    const frame: JsonRpcErrorResponse = {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: PROTOCOL_ERROR_CODES.PARSE_ERROR,
        message: detail,
      },
    };
    this.send(frame);
    this.shutdown('parse_error', detail, err, true);
  }

  private sendInvalidRequest(id: RequestId | null, reason: string): void {
    const frame: JsonRpcErrorResponse = {
      jsonrpc: '2.0',
      id,
      error: {
        code: PROTOCOL_ERROR_CODES.INVALID_REQUEST,
        message: reason,
      },
    };
    this.send(frame);
  }

  private shutdown(
    reason: FrameCloseReason,
    detail: string,
    error: unknown,
    gracefulStdinEnd: boolean
  ): void {
    if (this.isClosed) return;
    this.isClosed = true;

    this.readChunks = [];
    this.readBytes = 0;
    this.writeQueue = [];
    this.writeQueueHead = 0;
    this.queuedWriteBytes = 0;
    this.waitingDrain = false;

    // Keep error listeners attached so late EPIPE/stream errors cannot turn into uncaught exceptions.
    this.stdout.off('data', this.handleStdoutData);
    this.stdout.off('end', this.handleStdoutEnd);
    this.stdout.off('close', this.handleStdoutEnd);
    this.stdout.pause();
    this.stdin.off('drain', this.handleStdinDrain);
    this.stdin.off('close', this.handleStdinClose);
    this.logReader?.stop();

    if (!this.stdin.destroyed) {
      if (gracefulStdinEnd && !this.stdin.writableEnded) {
        try {
          this.stdin.end();
        } catch {
          // Best-effort close on already-broken pipes.
        }
      } else if (!gracefulStdinEnd) {
        this.stdin.destroy();
      }
    }

    const event: FrameCloseEvent =
      error === undefined ? { reason, detail } : { reason, detail, error };
    this.onClose?.(event);
  }
}

export function createPluginFrameTransport(
  options: PluginFrameTransportOptions
): PluginFrameTransport {
  return new PluginFrameTransport(options);
}
