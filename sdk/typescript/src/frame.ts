import type { Readable, Writable } from 'node:stream';
import { DEFAULT_MAX_WRITE_BUFFER_BYTES, ERROR_CODES, MAX_FRAME_BYTES } from './constants.js';
import {
  encodeFrame,
  parseProtocolMessage,
  type ClassifiedMessage,
  type EncodeFailureReason,
  type JsonRpcErrorResponse,
  type JsonRpcMessage,
  type RequestId,
} from './message.js';

/** Reason why a frame reader, writer, or transport stopped processing frames. */
export type CloseReason =
  | 'eof'
  | 'incomplete_frame'
  | 'frame_too_large'
  | 'parse_error'
  | 'read_error'
  | 'write_error'
  | 'write_buffer_overflow'
  | 'closed';

/** Terminal event emitted exactly once when a frame stream stops. */
export interface CloseEvent {
  readonly reason: CloseReason;
  readonly error?: Error;
}

/** Failure reason returned by FrameWriter.write without throwing. */
export type WriteFailureReason =
  | EncodeFailureReason
  | 'write_buffer_overflow'
  | 'write_error'
  | 'closed';

/** Result of attempting to write a single NDJSON frame. */
export type WriteResult =
  | { readonly ok: true; readonly bytes: number }
  | { readonly ok: false; readonly reason: WriteFailureReason; readonly message: string; readonly error?: Error };

/** Configuration options for FrameWriter. */
export interface FrameWriterOptions {
  /** Maximum UTF-8 byte length of a single outgoing frame excluding the trailing LF. */
  readonly maxFrameBytes?: number;
  /** Maximum buffered outgoing bytes allowed before closing with write_buffer_overflow. */
  readonly maxWriteBufferBytes?: number;
  /** Callback invoked at most once when the writer closes or fails fatally. */
  readonly onClose?: (event: CloseEvent) => void;
}

/** Configuration options for FrameReader; -32700 (disconnect) and -32600 (stay open) are auto-replied by this layer. */
export interface FrameReaderOptions {
  /** Maximum UTF-8 byte length of a single incoming frame excluding the line ending. */
  readonly maxFrameBytes?: number;
  /** Callback invoked in arrival order for each valid classified message; -32700 and -32600 are already handled. */
  readonly onMessage: (message: ClassifiedMessage) => void;
  /** Callback invoked exactly once when the reader stops for any reason. */
  readonly onClose: (event: CloseEvent) => void;
}

/** Configuration options for FrameTransport combining reader and writer settings. */
export interface FrameTransportOptions extends FrameReaderOptions {
  /** Maximum buffered outgoing bytes allowed before closing with write_buffer_overflow. */
  readonly maxWriteBufferBytes?: number;
}

const ASCII_WHITESPACE_RE = /^[ \t\r]*$/;

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function mapCloseToWriteFailure(reason: CloseReason): WriteFailureReason {
  if (reason === 'write_buffer_overflow' || reason === 'write_error') {
    return reason;
  }
  return 'closed';
}

function makeProtocolErrorResponse(id: RequestId | null, code: number, message: string): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  };
}

/** Writes validated single-line UTF-8 NDJSON frames to a Writable with bounded buffering and safe EPIPE handling. */
export class FrameWriter {
  private readonly output: Writable;
  private readonly maxFrameBytes: number;
  private readonly maxWriteBufferBytes: number;
  private readonly closeListeners = new Set<(event: CloseEvent) => void>();
  private pendingBytes = 0;
  private terminalEvent: CloseEvent | null = null;
  private readonly handleOutputError: (err: unknown) => void;
  private readonly handleOutputClose: () => void;
  private readonly handleOutputFinish: () => void;

  /** Creates a FrameWriter bound to output, keeping an error listener attached so late stream errors never crash the process. */
  constructor(output: Writable, options: FrameWriterOptions = {}) {
    const maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    const maxWriteBufferBytes = options.maxWriteBufferBytes ?? DEFAULT_MAX_WRITE_BUFFER_BYTES;
    if (maxFrameBytes <= 0 || !Number.isInteger(maxFrameBytes)) {
      throw new RangeError('maxFrameBytes must be a positive integer');
    }
    if (maxWriteBufferBytes < maxFrameBytes + 1 || !Number.isInteger(maxWriteBufferBytes)) {
      throw new RangeError('maxWriteBufferBytes must be an integer >= maxFrameBytes + 1');
    }

    this.output = output;
    this.maxFrameBytes = maxFrameBytes;
    this.maxWriteBufferBytes = maxWriteBufferBytes;
    if (options.onClose) {
      this.closeListeners.add(options.onClose);
    }

    this.handleOutputError = (err: unknown): void => {
      this.transitionClose('write_error', toError(err));
    };
    this.handleOutputClose = (): void => {
      if (this.terminalEvent === null) {
        if (this.output.errored) {
          this.transitionClose('write_error', toError(this.output.errored));
        } else {
          this.transitionClose('closed');
        }
      }
    };
    this.handleOutputFinish = (): void => {
      if (this.terminalEvent === null) {
        if (this.output.errored) {
          this.transitionClose('write_error', toError(this.output.errored));
        } else {
          this.transitionClose('closed');
        }
      }
    };

    // Keep the error listener attached even after close so late EPIPE events cannot become unhandled errors.
    this.output.on('error', this.handleOutputError);
    this.output.on('close', this.handleOutputClose);
    this.output.on('finish', this.handleOutputFinish);
  }

  /** Indicates whether the writer has closed or failed fatally. */
  get closed(): boolean {
    return this.terminalEvent !== null;
  }

  /** Returns the terminal close event if closed, or null while open. */
  get closeEvent(): CloseEvent | null {
    return this.terminalEvent;
  }

  /** Returns the current number of unacknowledged or buffered outgoing bytes. */
  get bufferedBytes(): number {
    return Math.max(this.pendingBytes, this.output.writableLength);
  }

  /** Registers a listener invoked once when the writer closes or fails fatally. */
  onClose(listener: (event: CloseEvent) => void): void {
    if (this.terminalEvent !== null) {
      return;
    }
    this.closeListeners.add(listener);
  }

  /** Validates, encodes, and writes one LF-terminated NDJSON frame; invalid or oversized frames write zero bytes and keep the stream open. */
  write(message: JsonRpcMessage): WriteResult {
    const encoded = encodeFrame(message, this.maxFrameBytes);
    if (!encoded.ok) {
      return encoded.error
        ? { ok: false, reason: encoded.reason, message: encoded.message, error: encoded.error }
        : { ok: false, reason: encoded.reason, message: encoded.message };
    }

    if (this.terminalEvent !== null) {
      return this.closedWriteResult(this.terminalEvent);
    }

    if (this.output.destroyed || this.output.writableEnded || this.output.writableFinished) {
      const event = this.output.errored
        ? this.transitionClose('write_error', toError(this.output.errored))
        : this.transitionClose('closed', new Error('writable stream is already closed'));
      return this.closedWriteResult(event);
    }

    const byteLength = encoded.buffer.length;
    const projectedBytes = this.bufferedBytes + byteLength;
    if (projectedBytes > this.maxWriteBufferBytes) {
      const err = new Error(
        `write buffer limit exceeded (${projectedBytes} > ${this.maxWriteBufferBytes} bytes)`
      );
      this.transitionClose('write_buffer_overflow', err);
      return { ok: false, reason: 'write_buffer_overflow', message: err.message, error: err };
    }

    this.pendingBytes += byteLength;
    let settled = false;
    const releasePending = (): void => {
      if (!settled) {
        settled = true;
        this.pendingBytes = Math.max(0, this.pendingBytes - byteLength);
      }
    };

    try {
      this.output.write(encoded.buffer, (err?: Error | null) => {
        releasePending();
        if (err) {
          this.transitionClose('write_error', toError(err));
        }
      });
    } catch (err) {
      releasePending();
      const error = toError(err);
      this.transitionClose('write_error', error);
      return { ok: false, reason: 'write_error', message: error.message, error };
    }

    if (this.terminalEvent !== null) {
      return this.closedWriteResult(this.terminalEvent);
    }
    return { ok: true, bytes: byteLength };
  }

  /** Marks the writer closed without destroying the underlying Writable so already-queued bytes can still flush. */
  close(): void {
    this.transitionClose('closed');
  }

  private closedWriteResult(event: CloseEvent): WriteResult {
    const reason = mapCloseToWriteFailure(event.reason);
    const message = event.error?.message ?? `frame writer closed (${event.reason})`;
    return event.error ? { ok: false, reason, message, error: event.error } : { ok: false, reason, message };
  }

  private transitionClose(reason: CloseReason, error?: Error): CloseEvent {
    if (this.terminalEvent !== null) {
      return this.terminalEvent;
    }
    const event: CloseEvent = error ? { reason, error } : { reason };
    this.terminalEvent = event;
    this.output.off('close', this.handleOutputClose);
    this.output.off('finish', this.handleOutputFinish);
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) {
      listener(event);
    }
    return event;
  }
}

/** Reads LF/CRLF-delimited UTF-8 NDJSON frames from a Readable, auto-replying -32700 (disconnect) and -32600 (stay open) so upper layers do not duplicate them. */
export class FrameReader {
  private readonly input: Readable;
  private readonly writer: FrameWriter | null;
  private readonly maxFrameBytes: number;
  private readonly onMessage: (message: ClassifiedMessage) => void;
  private readonly onCloseCallback: (event: CloseEvent) => void;
  private readonly utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  private pendingChunks: Buffer[] = [];
  private pendingLength = 0;
  private terminalEvent: CloseEvent | null = null;
  private readonly handleData: (chunk: unknown) => void;
  private readonly handleEnd: () => void;
  private readonly handleError: (err: unknown) => void;
  private readonly handleClose: () => void;

  /** Creates and starts a FrameReader on input; when writer is provided, -32700 and -32600 responses are sent automatically and fatal writer errors close the reader. */
  constructor(input: Readable, writer: FrameWriter | null, options: FrameReaderOptions) {
    const maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    if (maxFrameBytes <= 0 || !Number.isInteger(maxFrameBytes)) {
      throw new RangeError('maxFrameBytes must be a positive integer');
    }

    this.input = input;
    this.writer = writer;
    this.maxFrameBytes = maxFrameBytes;
    this.onMessage = options.onMessage;
    this.onCloseCallback = options.onClose;

    this.handleData = (chunk: unknown): void => {
      if (this.terminalEvent !== null) {
        return;
      }
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.from(String(chunk), 'utf8');
      this.consumeBuffer(buf);
    };

    this.handleEnd = (): void => {
      this.finish(this.pendingLength > 0 ? 'incomplete_frame' : 'eof');
    };

    this.handleError = (err: unknown): void => {
      this.finish('read_error', toError(err));
    };

    this.handleClose = (): void => {
      this.finish(this.pendingLength > 0 ? 'incomplete_frame' : 'eof');
    };

    if (this.writer !== null) {
      this.writer.onClose((event) => {
        this.finish(event.reason, event.error);
      });
    }

    // Keep the error listener attached even after close so late stream errors cannot crash the process.
    this.input.on('error', this.handleError);
    this.input.on('data', this.handleData);
    this.input.on('end', this.handleEnd);
    this.input.on('close', this.handleClose);
  }

  /** Indicates whether the reader has stopped delivering frames. */
  get closed(): boolean {
    return this.terminalEvent !== null;
  }

  /** Returns the terminal close event if stopped, or null while open. */
  get closeEvent(): CloseEvent | null {
    return this.terminalEvent;
  }

  /** Stops reading immediately, discarding any buffered partial frame and suppressing remaining frames in the current chunk. */
  close(): void {
    this.finish('closed');
  }

  private consumeBuffer(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length && this.terminalEvent === null) {
      const nlIndex = chunk.indexOf(0x0a, offset);
      if (nlIndex === -1) {
        const part = offset === 0 ? chunk : chunk.subarray(offset);
        this.appendPartial(part);
        return;
      }

      const part = chunk.subarray(offset, nlIndex);
      offset = nlIndex + 1;
      const line = this.extractLine(part);
      if (line === null) {
        return;
      }
      this.processLine(line);
    }
  }

  private appendPartial(part: Buffer): void {
    const nextLength = this.pendingLength + part.length;
    if (nextLength > this.maxFrameBytes + 1) {
      this.finish('frame_too_large', new Error(`incoming frame exceeded ${this.maxFrameBytes} bytes`));
      return;
    }
    if (nextLength === this.maxFrameBytes + 1 && part[part.length - 1] !== 0x0d) {
      this.finish('frame_too_large', new Error(`incoming frame exceeded ${this.maxFrameBytes} bytes`));
      return;
    }
    this.pendingChunks.push(part);
    this.pendingLength = nextLength;
  }

  private extractLine(part: Buffer): Buffer | null {
    const totalLength = this.pendingLength + part.length;
    const endsWithCR = this.endsWithCarriageReturn(part);
    const effectiveLength = endsWithCR ? totalLength - 1 : totalLength;

    if (effectiveLength > this.maxFrameBytes) {
      this.finish('frame_too_large', new Error(`incoming frame exceeded ${this.maxFrameBytes} bytes`));
      return null;
    }

    let line: Buffer;
    if (this.pendingChunks.length === 0) {
      line = endsWithCR ? part.subarray(0, part.length - 1) : part;
    } else {
      if (part.length > 0) {
        this.pendingChunks.push(part);
      }
      const combined = Buffer.concat(this.pendingChunks, totalLength);
      line = endsWithCR ? combined.subarray(0, totalLength - 1) : combined;
    }

    this.pendingChunks = [];
    this.pendingLength = 0;
    return line;
  }

  private endsWithCarriageReturn(part: Buffer): boolean {
    if (part.length > 0) {
      return part[part.length - 1] === 0x0d;
    }
    const lastChunk = this.pendingChunks[this.pendingChunks.length - 1];
    return lastChunk !== undefined && lastChunk.length > 0 && lastChunk[lastChunk.length - 1] === 0x0d;
  }

  private processLine(line: Buffer): void {
    if (line.length === 0) {
      return;
    }

    let text: string;
    try {
      text = this.utf8Decoder.decode(line);
    } catch (err) {
      this.handleParseFailure('invalid UTF-8', toError(err));
      return;
    }

    if (text.charCodeAt(0) === 0xfeff) {
      this.handleParseFailure('UTF-8 BOM is not allowed', new Error('UTF-8 BOM is not allowed'));
      return;
    }

    if (ASCII_WHITESPACE_RE.test(text)) {
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch (err) {
      this.handleParseFailure('malformed JSON', toError(err));
      return;
    }

    const classified = parseProtocolMessage(parsedJson);
    if (classified.kind === 'invalid') {
      this.writer?.write(
        makeProtocolErrorResponse(classified.id, ERROR_CODES.INVALID_REQUEST, classified.reason)
      );
      return;
    }

    this.onMessage(classified);
  }

  private handleParseFailure(message: string, error: Error): void {
    this.writer?.write(makeProtocolErrorResponse(null, ERROR_CODES.PARSE_ERROR, message));
    this.finish('parse_error', error);
  }

  private finish(reason: CloseReason, error?: Error): void {
    if (this.terminalEvent !== null) {
      return;
    }
    const event: CloseEvent = error ? { reason, error } : { reason };
    this.terminalEvent = event;
    this.pendingChunks = [];
    this.pendingLength = 0;
    this.input.off('data', this.handleData);
    this.input.off('end', this.handleEnd);
    this.input.off('close', this.handleClose);
    this.input.pause();
    this.onCloseCallback(event);
  }
}

/** Bidirectional NDJSON frame transport pairing a Readable and Writable with automatic -32700/-32600 replies and a single unified close lifecycle. */
export class FrameTransport {
  private readonly writer: FrameWriter;
  private readonly reader: FrameReader;
  private readonly onCloseCallback: (event: CloseEvent) => void;
  private terminalEvent: CloseEvent | null = null;
  private readingStopped = false;

  /** Creates a FrameTransport over input and output; -32700 (disconnect) and -32600 (stay open) responses are handled automatically by this layer. */
  constructor(input: Readable, output: Writable, options: FrameTransportOptions) {
    this.onCloseCallback = options.onClose;
    this.writer = new FrameWriter(output, {
      maxFrameBytes: options.maxFrameBytes,
      maxWriteBufferBytes: options.maxWriteBufferBytes,
      onClose: (event) => {
        this.handleTerminal(event);
      },
    });
    this.reader = new FrameReader(input, this.writer, {
      maxFrameBytes: options.maxFrameBytes,
      onMessage: (message) => {
        if (this.terminalEvent === null) {
          options.onMessage(message);
        }
      },
      onClose: (event) => {
        if (this.readingStopped) {
          return;
        }
        this.handleTerminal(event);
      },
    });
    if (output.destroyed || output.writableEnded || output.writableFinished) {
      const err = output.errored ? toError(output.errored) : undefined;
      this.handleTerminal(err ? { reason: 'write_error', error: err } : { reason: 'closed' });
    }
  }

  /** Indicates whether the transport has closed for any reason. */
  get closed(): boolean {
    return this.terminalEvent !== null;
  }

  /** Returns the terminal close event if closed, or null while open. */
  get closeEvent(): CloseEvent | null {
    return this.terminalEvent;
  }

  /** Returns the current number of buffered outgoing bytes waiting to flush. */
  get bufferedBytes(): number {
    return this.writer.bufferedBytes;
  }

  /** Writes one validated JSON-RPC 2.0 frame; invalid or oversized frames return a failure without writing any bytes or closing the transport. */
  write(message: JsonRpcMessage): WriteResult {
    return this.writer.write(message);
  }

  /** Closes the transport immediately, stopping further frame delivery and writes while letting already-queued frames flush. */
  close(): void {
    this.handleTerminal({ reason: 'closed' });
  }

  /** Stops reading incoming frames while keeping the writer open so in-flight shutdown replies can still be sent. */
  stopReading(): void {
    if (this.terminalEvent !== null || this.readingStopped) {
      return;
    }
    this.readingStopped = true;
    this.reader.close();
  }

  private handleTerminal(event: CloseEvent): void {
    if (this.terminalEvent !== null) {
      return;
    }
    this.terminalEvent = event;
    this.reader.close();
    this.writer.close();
    this.onCloseCallback(event);
  }
}
