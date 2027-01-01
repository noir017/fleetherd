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
  CancelParamsSchema,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_METHODS,
  PROTOCOL_TIMEOUTS_MS,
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

export interface PluginRequestContext {
  readonly signal: AbortSignal;
}

export type PluginRequestHandler = (
  request: JsonRpcRequest,
  context: PluginRequestContext
) => unknown | Promise<unknown>;

export type PluginNotificationHandler = (notification: JsonRpcNotification) => void | Promise<void>;

export interface PluginRpcRequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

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
  readonly method: string;
  readonly promise: Promise<unknown>;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  cleanupSignal: (() => void) | undefined;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface PendingIncoming {
  readonly id: RequestId;
  readonly method: string;
  readonly controller: AbortController;
}

// Node's setTimeout clamps values > 2^31-1 (and Infinity) to 1ms; cap at the 32-bit signed max.
const MAX_TIMEOUT_MS = 0x7fffffff;

function defaultTimeoutMs(method: string): number {
  if (method === PROTOCOL_METHODS.initialize) return PROTOCOL_TIMEOUTS_MS.handshake;
  if (method === PROTOCOL_METHODS.shutdown) return PROTOCOL_TIMEOUTS_MS.shutdown;
  return PROTOCOL_TIMEOUTS_MS.defaultRequest;
}

function shouldSendTimeoutCancel(method: string): boolean {
  return method !== PROTOCOL_METHODS.initialize && method !== PROTOCOL_METHODS.shutdown;
}

function isTimeoutAbortSignal(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return typeof reason === 'object' && reason !== null && 'name' in reason && reason.name === 'TimeoutError';
}

function makeAbortError(signal: AbortSignal, method: string): PluginRpcError {
  if (isTimeoutAbortSignal(signal)) {
    return new PluginRpcError(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT, `request timed out: ${method}`);
  }
  return new PluginRpcError(PROTOCOL_ERROR_CODES.REQUEST_CANCELLED, `request cancelled: ${method}`);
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
 * Bidirectional JSON-RPC 2.0 request/response correlation over a plugin's frame transport,
 * with request timeouts and cancellation. Does not enforce handshake state or method dispatch.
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

  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: PluginRpcRequestOptions
  ): Promise<TResult> {
    if (this.isClosed) {
      return Promise.reject(this.makeClosedError());
    }

    const rawTimeoutMs = options?.timeoutMs ?? defaultTimeoutMs(method);
    if (Number.isNaN(rawTimeoutMs) || rawTimeoutMs <= 0) {
      return Promise.reject(
        new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_REQUEST,
          `invalid timeoutMs: ${rawTimeoutMs}`
        )
      );
    }

    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(makeAbortError(signal, method));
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
      method,
      promise,
      settled: false,
      timer: undefined,
      cleanupSignal: undefined,
      resolve: (value) => {
        if (entry.settled) return;
        entry.settled = true;
        this.cleanupOutgoing(entry);
        resolveFn(value as TResult);
      },
      reject: (reason) => {
        if (entry.settled) return;
        entry.settled = true;
        this.cleanupOutgoing(entry);
        rejectFn(reason);
      },
    };

    // Register, start timer, and attach signal before send(): a peer may reply synchronously
    // or send() may trigger onClose().
    this.pendingOutgoing.set(id, entry);
    entry.timer = setTimeout(() => {
      this.handleOutgoingTimeout(entry);
    }, Math.min(rawTimeoutMs, MAX_TIMEOUT_MS));
    if (signal) {
      const onAbort = (): void => {
        this.handleOutgoingAbort(entry, signal);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.cleanupSignal = () => {
        signal.removeEventListener('abort', onAbort);
      };
    }

    const frame: JsonRpcRequest =
      params !== undefined
        ? { jsonrpc: '2.0', id, method, params }
        : { jsonrpc: '2.0', id, method };

    const sendResult = this.transport.send(frame);
    if (!sendResult.ok) {
      if (this.pendingOutgoing.get(id) === entry) {
        this.pendingOutgoing.delete(id);
      }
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

  private cleanupOutgoing(entry: PendingOutgoing): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.cleanupSignal !== undefined) {
      entry.cleanupSignal();
      entry.cleanupSignal = undefined;
    }
  }

  private handleOutgoingTimeout(entry: PendingOutgoing): void {
    if (entry.settled || this.isClosed || this.pendingOutgoing.get(entry.id) !== entry) return;
    this.pendingOutgoing.delete(entry.id);
    // Prevent unhandledRejection when a caller did not attach a handler to an in-flight request.
    entry.promise.catch(() => {});
    entry.reject(
      new PluginRpcError(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT, `request timed out: ${entry.method}`)
    );
    if (shouldSendTimeoutCancel(entry.method)) {
      this.notify(PROTOCOL_METHODS.cancel, { id: entry.id, reason: 'timeout' });
    }
  }

  private handleOutgoingAbort(entry: PendingOutgoing, signal: AbortSignal): void {
    if (entry.settled || this.isClosed || this.pendingOutgoing.get(entry.id) !== entry) return;
    this.pendingOutgoing.delete(entry.id);
    const isTimeout = isTimeoutAbortSignal(signal);
    // Prevent unhandledRejection when a caller did not attach a handler to an in-flight request.
    entry.promise.catch(() => {});
    entry.reject(makeAbortError(signal, entry.method));
    if (!isTimeout || shouldSendTimeoutCancel(entry.method)) {
      this.notify(PROTOCOL_METHODS.cancel, {
        id: entry.id,
        reason: isTimeout ? 'timeout' : 'caller_cancelled',
      });
    }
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

    const entry: PendingIncoming = { id, method, controller: new AbortController() };
    this.pendingIncoming.set(id, entry);

    let outcome: unknown;
    try {
      outcome = this.onRequest(request, { signal: entry.controller.signal });
    } catch (err) {
      this.finishIncomingError(entry, err);
      return;
    }

    if (isPromiseLike(outcome)) {
      void Promise.resolve(outcome).then(
        (value) => this.finishIncomingSuccess(entry, value),
        (err) => this.finishIncomingError(entry, err)
      );
      return;
    }

    this.finishIncomingSuccess(entry, outcome);
  }

  private claimIncoming(entry: PendingIncoming): boolean {
    if (this.isClosed || this.pendingIncoming.get(entry.id) !== entry) return false;
    this.pendingIncoming.delete(entry.id);
    return true;
  }

  private finishIncomingSuccess(entry: PendingIncoming, value: unknown): void {
    if (!this.claimIncoming(entry)) return;
    const { id, method } = entry;
    // JSON.stringify omits keys with undefined values, which would produce an invalid response frame.
    const result = value === undefined ? null : value;
    this.sendResponseWithFallback(id, method, { jsonrpc: '2.0', id, result });
  }

  private finishIncomingError(entry: PendingIncoming, err: unknown): void {
    if (!this.claimIncoming(entry)) return;
    const { id, method } = entry;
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
      const errorObj: JsonRpcErrorObject =
        res.error.code === 'frame_too_large'
          ? {
              code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
              message: `Response for ${method} exceeded maximum frame size`,
              data: { reason: 'frame_too_large', method },
            }
          : {
              code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
              message: 'Internal error',
            };
      this.transport.send({
        jsonrpc: '2.0',
        id,
        error: errorObj,
      });
    }
  }

  private handleIncomingNotification(notification: JsonRpcNotification): void {
    if (notification.method === PROTOCOL_METHODS.cancel) {
      this.handleIncomingCancel(notification);
      return;
    }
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

  private handleIncomingCancel(notification: JsonRpcNotification): void {
    const parsed = CancelParamsSchema.safeParse(notification.params ?? {});
    if (!parsed.success) {
      this.emitLog('ignoring invalid protocol.cancel notification');
      return;
    }
    const { id } = parsed.data;
    const entry = this.pendingIncoming.get(id);
    if (!entry) return;
    this.pendingIncoming.delete(id);
    const cancelError = new PluginRpcError(
      PROTOCOL_ERROR_CODES.REQUEST_CANCELLED,
      'Request cancelled'
    );
    this.transport.send({
      jsonrpc: '2.0',
      id,
      error: {
        code: cancelError.code,
        message: cancelError.message,
      },
    });
    entry.controller.abort(cancelError);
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
    const outgoing = [...this.pendingOutgoing.values()];
    const incoming = [...this.pendingIncoming.values()];
    this.pendingOutgoing.clear();
    this.pendingIncoming.clear();

    for (const entry of outgoing) {
      // Prevent unhandledRejection when a caller did not attach a handler to an in-flight request.
      entry.promise.catch(() => {});
      entry.reject(closeError);
    }

    for (const entry of incoming) {
      entry.controller.abort(closeError);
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
