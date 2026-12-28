import type { Readable, Writable } from 'node:stream';
import {
  createPluginFrameTransport,
  type FrameCloseEvent,
  type FrameCloseReason,
  type FrameSendResult,
  type InboundProtocolMessage,
  type PluginFrameTransport,
  type PluginLogLine,
} from './frames.js';
import {
  PROTOCOL_ERROR_CODES,
  type JsonRpcErrorObject,
  type JsonRpcErrorResponse,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type JsonRpcSuccessResponse,
  type RequestId,
} from './protocol.js';

export class PluginRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'PluginRpcError';
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

export type PluginRequestHandler = (request: JsonRpcRequest) => unknown | Promise<unknown>;

export type PluginNotificationHandler = (notification: JsonRpcNotification) => void | Promise<void>;

export interface PluginRpcConnectionOptions {
  readonly stdout: Readable;
  readonly stdin: Writable;
  readonly stderr?: Readable | null;
  readonly onRequest?: PluginRequestHandler;
  readonly onNotification?: PluginNotificationHandler;
  readonly onClose?: (event: FrameCloseEvent) => void;
  readonly onLog?: (message: string) => void;
  readonly onStderr?: (entry: PluginLogLine) => void;
  readonly maxFrameBytes?: number;
  readonly maxWriteBufferBytes?: number;
  readonly maxLogLineBytes?: number;
  /** Test-only hook to override outgoing request ID generation. */
  readonly idGenerator?: () => RequestId;
}

interface PendingOutgoing {
  readonly id: RequestId;
  readonly promise: Promise<unknown>;
  settled: boolean;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface PendingIncoming {
  readonly id: RequestId;
  readonly method: string;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function formatErrorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Bidirectional JSON-RPC 2.0 request/response correlation over a plugin's frame transport.
 * Does not enforce handshake state, method dispatch, timeouts, or cancellation.
 */
export class PluginRpcConnection {
  private readonly transport: PluginFrameTransport;
  private readonly onRequest: PluginRequestHandler | undefined;
  private readonly onNotification: PluginNotificationHandler | undefined;
  private readonly onClose: ((event: FrameCloseEvent) => void) | undefined;
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly onStderr: ((entry: PluginLogLine) => void) | undefined;
  private readonly idGenerator: (() => RequestId) | undefined;

  private readonly pendingOutgoing = new Map<RequestId, PendingOutgoing>();
  private readonly pendingIncoming = new Map<RequestId, PendingIncoming>();
  private nextAutoId = 1;
  private isClosed = false;
  private closeReason: FrameCloseReason | undefined;
  private closeDetail = 'connection closed';

  constructor(options: PluginRpcConnectionOptions) {
    this.onRequest = options.onRequest;
    this.onNotification = options.onNotification;
    this.onClose = options.onClose;
    this.onLog = options.onLog;
    this.onStderr = options.onStderr;
    this.idGenerator = options.idGenerator;

    this.transport = createPluginFrameTransport({
      stdout: options.stdout,
      stdin: options.stdin,
      stderr: options.stderr,
      maxFrameBytes: options.maxFrameBytes,
      maxWriteBufferBytes: options.maxWriteBufferBytes,
      maxLogLineBytes: options.maxLogLineBytes,
      onMessage: (message) => this.handleMessage(message),
      onClose: (event) => this.handleClose(event),
      onLog: options.onStderr ? (entry) => this.handleStderrLog(entry) : undefined,
    });
  }

  get closed(): boolean {
    return this.isClosed;
  }

  get pendingOutgoingCount(): number {
    return this.pendingOutgoing.size;
  }

  get pendingIncomingCount(): number {
    return this.pendingIncoming.size;
  }

  request<TResult = unknown>(method: string, params?: Record<string, unknown>): Promise<TResult> {
    if (this.isClosed) {
      return Promise.reject(this.makeClosedError());
    }

    const id = this.allocateId();
    if (this.pendingOutgoing.has(id)) {
      return Promise.reject(
        new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_REQUEST,
          `duplicate outgoing request id: ${JSON.stringify(id)}`
        )
      );
    }

    let resolveFn!: (value: TResult) => void;
    let rejectFn!: (reason: unknown) => void;
    const promise = new Promise<TResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const entry: PendingOutgoing = {
      id,
      promise,
      settled: false,
      resolve: (value) => {
        if (entry.settled) return;
        entry.settled = true;
        resolveFn(value as TResult);
      },
      reject: (reason) => {
        if (entry.settled) return;
        entry.settled = true;
        rejectFn(reason);
      },
    };

    // Register before send(): a peer may reply synchronously or send() may trigger onClose().
    this.pendingOutgoing.set(id, entry);

    const frame: JsonRpcRequest =
      params !== undefined
        ? { jsonrpc: '2.0', id, method, params }
        : { jsonrpc: '2.0', id, method };

    const sendResult = this.transport.send(frame);
    if (!sendResult.ok) {
      this.pendingOutgoing.delete(id);
      if (!entry.settled) {
        if (
          sendResult.error.code === 'frame_too_large' ||
          sendResult.error.code === 'serialization_error'
        ) {
          entry.reject(sendResult.error);
        } else {
          entry.reject(this.makeClosedError(sendResult.error.message));
        }
      }
    }

    return promise;
  }

  notify(method: string, params?: Record<string, unknown>): FrameSendResult {
    const frame: JsonRpcNotification =
      params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
    return this.transport.send(frame);
  }

  close(detail = 'closed by caller'): void {
    this.transport.close(detail);
  }

  private allocateId(): RequestId {
    if (this.idGenerator) return this.idGenerator();
    const id = this.nextAutoId;
    this.nextAutoId += 1;
    return id;
  }

  private makeClosedError(fallbackDetail?: string): PluginRpcError {
    const reasonPrefix = this.closeReason ? ` (${this.closeReason})` : '';
    const detail = fallbackDetail ?? this.closeDetail;
    return new PluginRpcError(
      PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
      `connection closed${reasonPrefix}: ${detail}`
    );
  }

  private handleMessage(message: InboundProtocolMessage): void {
    switch (message.kind) {
      case 'request':
        this.handleIncomingRequest(message.message);
        return;
      case 'notification':
        this.handleIncomingNotification(message.message);
        return;
      case 'success':
        this.handleSuccessResponse(message.message);
        return;
      case 'error':
        this.handleErrorResponse(message.message);
        return;
      default: {
        const _exhaustive: never = message;
        return _exhaustive;
      }
    }
  }

  private handleIncomingRequest(request: JsonRpcRequest): void {
    const { id, method } = request;
    if (this.pendingIncoming.has(id)) {
      this.transport.send({
        jsonrpc: '2.0',
        id,
        error: {
          code: PROTOCOL_ERROR_CODES.INVALID_REQUEST,
          message: 'duplicate in-flight request id',
        },
      });
      return;
    }

    if (!this.onRequest) {
      this.transport.send({
        jsonrpc: '2.0',
        id,
        error: {
          code: PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND,
          message: `unknown method: ${method}`,
        },
      });
      return;
    }

    this.pendingIncoming.set(id, { id, method });

    let outcome: unknown;
    try {
      outcome = this.onRequest(request);
    } catch (err) {
      this.finishIncomingError(id, method, err);
      return;
    }

    if (isPromiseLike(outcome)) {
      void Promise.resolve(outcome).then(
        (value) => this.finishIncomingSuccess(id, method, value),
        (err) => this.finishIncomingError(id, method, err)
      );
      return;
    }

    this.finishIncomingSuccess(id, method, outcome);
  }

  private finishIncomingSuccess(id: RequestId, method: string, value: unknown): void {
    if (this.isClosed || !this.pendingIncoming.delete(id)) return;
    // JSON.stringify omits keys with undefined values, which would produce an invalid response frame.
    const result = value === undefined ? null : value;
    this.sendResponseWithFallback(id, method, { jsonrpc: '2.0', id, result });
  }

  private finishIncomingError(id: RequestId, method: string, err: unknown): void {
    if (this.isClosed || !this.pendingIncoming.delete(id)) return;
    if (err instanceof PluginRpcError) {
      const errorObj: JsonRpcErrorObject =
        err.data !== undefined
          ? { code: err.code, message: err.message, data: err.data }
          : { code: err.code, message: err.message };
      this.sendResponseWithFallback(id, method, { jsonrpc: '2.0', id, error: errorObj });
      return;
    }

    this.emitLog(
      `request handler failed for ${method} (id=${JSON.stringify(id)}): ${formatErrorDetail(err)}`
    );
    this.transport.send({
      jsonrpc: '2.0',
      id,
      error: {
        code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
      },
    });
  }

  private sendResponseWithFallback(id: RequestId, method: string, frame: JsonRpcResponse): void {
    const res = this.transport.send(frame);
    if (res.ok) return;
    if (res.error.code === 'frame_too_large' || res.error.code === 'serialization_error') {
      this.emitLog(
        `failed to send response for ${method} (id=${JSON.stringify(id)}): ${res.error.code}`
      );
      this.transport.send({
        jsonrpc: '2.0',
        id,
        error: {
          code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
          message: 'Internal error',
        },
      });
    }
  }

  private handleIncomingNotification(notification: JsonRpcNotification): void {
    if (!this.onNotification) return;
    try {
      const outcome = this.onNotification(notification);
      if (isPromiseLike(outcome)) {
        void Promise.resolve(outcome).catch((err) => {
          this.emitLog(
            `notification handler failed for ${notification.method}: ${formatErrorDetail(err)}`
          );
        });
      }
    } catch (err) {
      this.emitLog(
        `notification handler failed for ${notification.method}: ${formatErrorDetail(err)}`
      );
    }
  }

  private handleSuccessResponse(message: JsonRpcSuccessResponse): void {
    const pending = this.pendingOutgoing.get(message.id);
    if (!pending) {
      this.emitLog(`ignoring unmatched success response for id=${JSON.stringify(message.id)}`);
      return;
    }
    this.pendingOutgoing.delete(message.id);
    pending.resolve(message.result);
  }

  private handleErrorResponse(message: JsonRpcErrorResponse): void {
    if (message.id === null) {
      this.emitLog(
        `ignoring error response for id=${JSON.stringify(message.id)} (code=${message.error.code})`
      );
      return;
    }
    const pending = this.pendingOutgoing.get(message.id);
    if (!pending) {
      this.emitLog(
        `ignoring unmatched error response for id=${JSON.stringify(message.id)} (code=${message.error.code})`
      );
      return;
    }
    this.pendingOutgoing.delete(message.id);
    pending.reject(
      new PluginRpcError(message.error.code, message.error.message, message.error.data)
    );
  }

  private handleClose(event: FrameCloseEvent): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.closeReason = event.reason;
    this.closeDetail = event.detail;

    const closeError = this.makeClosedError();
    const pending = [...this.pendingOutgoing.values()];
    this.pendingOutgoing.clear();
    this.pendingIncoming.clear();

    for (const entry of pending) {
      // Prevent unhandledRejection when a caller did not attach a handler to an in-flight request.
      entry.promise.catch(() => {});
      entry.reject(closeError);
    }

    if (this.onClose) {
      try {
        this.onClose(event);
      } catch (err) {
        this.emitLog(`onClose callback threw: ${formatErrorDetail(err)}`);
      }
    }
  }

  private emitLog(message: string): void {
    if (!this.onLog) return;
    try {
      this.onLog(message);
    } catch {
      // Log callback errors must never crash the transport or drop frames.
    }
  }

  private handleStderrLog(entry: PluginLogLine): void {
    if (!this.onStderr) return;
    try {
      this.onStderr(entry);
    } catch {
      // Stderr log callback errors must never crash the transport.
    }
  }
}

export function createPluginRpcConnection(
  options: PluginRpcConnectionOptions
): PluginRpcConnection {
  return new PluginRpcConnection(options);
}
