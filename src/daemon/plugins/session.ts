import type { Readable, Writable } from 'node:stream';
import {
  FrameWriteError,
  type FrameCloseEvent,
  type FrameSendResult,
  type PluginLogLine,
} from './frames.js';
import {
  CAPABILITY_RE,
  GATEWAY_PLUGIN_API_VERSION,
  InitializeResultSchema,
  METHOD_NAME_RE,
  PLUGIN_ID_RE,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_METHODS,
  PingParamsSchema,
  type InitializeResult,
  type JsonRpcRequest,
} from './protocol.js';
import {
  PluginRpcError,
  createPluginRpcConnection,
  type PluginRequestContext,
  type PluginRpcConnection,
  type PluginRpcRequestOptions,
} from './rpc.js';

export type PluginSessionState = 'idle' | 'handshaking' | 'ready' | 'closed';

export interface PluginSessionRequestContext {
  readonly pluginId: string;
  readonly grantedCapabilities: ReadonlySet<string>;
  readonly signal: AbortSignal;
  readonly session?: PluginSession;
}

export type PluginSessionMethodHandler = (
  params: Record<string, unknown>,
  context: PluginSessionRequestContext
) => unknown | Promise<unknown>;

export interface PluginSessionMethodSpec {
  readonly capability: string;
  readonly handler: PluginSessionMethodHandler;
}

export type PluginSessionMethodTable = Readonly<Record<string, PluginSessionMethodSpec>>;

export interface PluginHandshakeInfo {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly grantedCapabilities: readonly string[];
  readonly result: InitializeResult;
}

export interface PluginSessionOptions {
  readonly stdout: Readable;
  readonly stdin: Writable;
  readonly stderr?: Readable | null;
  readonly pluginId: string;
  readonly gatewayVersion: string;
  readonly config?: Record<string, unknown>;
  readonly dataDir?: string;
  readonly dataSocket?: string;
  readonly availableCapabilities?: readonly string[];
  readonly methods?: PluginSessionMethodTable;
  readonly onClose?: (event: FrameCloseEvent) => void;
  readonly onLog?: (message: string) => void;
  readonly onStderr?: (entry: PluginLogLine) => void;
  readonly maxFrameBytes?: number;
  readonly maxWriteBufferBytes?: number;
  readonly maxLogLineBytes?: number;
}

const MAX_UNTRUSTED_TEXT_CHARS = 64;
const MAX_LOG_DETAIL_CHARS = 200;

function escapeAndTruncate(text: string, maxChars = MAX_UNTRUSTED_TEXT_CHARS): string {
  const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}...` : text;
  return JSON.stringify(clipped).replace(/[\u007f-\u009f\u2028\u2029]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

function formatUntrustedValue(value: unknown): string {
  if (typeof value === 'string') return escapeAndTruncate(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return Array.isArray(value) ? 'array' : typeof value;
}

function normalizeAvailableCapabilities(capabilities: readonly string[] | undefined): {
  readonly list: readonly string[];
  readonly set: ReadonlySet<string>;
} {
  const list = capabilities ? [...capabilities] : [];
  for (const cap of list) {
    if (!CAPABILITY_RE.test(cap)) {
      throw new Error(`invalid capability name: ${escapeAndTruncate(cap)}`);
    }
  }
  return { list: Object.freeze(list), set: new Set(list) };
}

function normalizeMethodTable(
  methods: PluginSessionMethodTable | undefined,
  availableSet: ReadonlySet<string>
): ReadonlyMap<string, PluginSessionMethodSpec> {
  const table = new Map<string, PluginSessionMethodSpec>();
  if (!methods) return table;
  for (const [method, spec] of Object.entries(methods)) {
    if (!METHOD_NAME_RE.test(method)) {
      throw new Error(`invalid method name: ${escapeAndTruncate(method)}`);
    }
    if (method.startsWith('protocol.')) {
      throw new Error(`method cannot use reserved protocol namespace: ${escapeAndTruncate(method)}`);
    }
    if (!availableSet.has(spec.capability)) {
      throw new Error(
        `method ${method} requires unavailable capability: ${escapeAndTruncate(spec.capability)}`
      );
    }
    table.set(method, spec);
  }
  return table;
}

interface ValidatedHandshake {
  readonly parsed: InitializeResult;
  readonly grantedCapabilities: string[];
  readonly grantedSet: Set<string>;
}

function validateInitializeResult(
  rawResult: unknown,
  expectedPluginId: string,
  availableSet: ReadonlySet<string>
): ValidatedHandshake {
  if (typeof rawResult !== 'object' || rawResult === null || Array.isArray(rawResult)) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      'invalid protocol.initialize result: expected object'
    );
  }

  const record = rawResult as Record<string, unknown>;
  // Check apiVersion before full schema validation because another major version may change fields.
  if (record.apiVersion !== GATEWAY_PLUGIN_API_VERSION) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION,
      `unsupported plugin apiVersion: expected ${GATEWAY_PLUGIN_API_VERSION}, got ${formatUntrustedValue(record.apiVersion)}`
    );
  }

  if (record.pluginId !== expectedPluginId) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.IDENTITY_MISMATCH,
      `plugin identity mismatch: expected ${expectedPluginId}, got ${formatUntrustedValue(record.pluginId)}`
    );
  }

  const parsed = InitializeResultSchema.safeParse(record);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]?.message ?? 'invalid initialize result';
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      `invalid protocol.initialize result: ${escapeAndTruncate(issue)}`
    );
  }

  const missingSet = new Set<string>();
  for (const cap of parsed.data.capabilities.required) {
    if (!availableSet.has(cap)) {
      missingSet.add(cap);
    }
  }
  if (missingSet.size > 0) {
    const missing = [...missingSet].sort();
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      `missing required capabilities: ${missing.join(', ')}`,
      { missing }
    );
  }

  const grantedSet = new Set<string>();
  for (const cap of parsed.data.capabilities.required) {
    if (availableSet.has(cap)) grantedSet.add(cap);
  }
  for (const cap of parsed.data.capabilities.optional) {
    if (availableSet.has(cap)) grantedSet.add(cap);
  }
  const grantedCapabilities = [...grantedSet].sort();

  return { parsed: parsed.data, grantedCapabilities, grantedSet };
}

function normalizeHandshakeError(err: unknown): PluginRpcError {
  if (err instanceof PluginRpcError) return err;
  if (err instanceof FrameWriteError) {
    const code =
      err.code === 'connection_closed' || err.code === 'write_buffer_overflow'
        ? PROTOCOL_ERROR_CODES.CONNECTION_CLOSED
        : PROTOCOL_ERROR_CODES.INTERNAL_ERROR;
    return new PluginRpcError(code, err.message);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, message);
}

export class PluginSession {
  private readonly rpc: PluginRpcConnection;
  private readonly expectedPluginId: string;
  private readonly gatewayVersion: string;
  private readonly config: Record<string, unknown> | undefined;
  private readonly dataDir: string | undefined;
  private readonly dataSocket: string | undefined;
  private readonly availableCapabilities: readonly string[];
  private readonly availableSet: ReadonlySet<string>;
  private readonly methods: ReadonlyMap<string, PluginSessionMethodSpec>;
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly onClose: ((event: FrameCloseEvent) => void) | undefined;

  private sessionState: PluginSessionState = 'idle';
  private startPromise: Promise<PluginHandshakeInfo> | undefined;
  private reportedPluginVersion: string | undefined;
  private grantedSet: ReadonlySet<string> = new Set();
  private grantedList: readonly string[] = Object.freeze([]);
  private readonly closeCleanups = new Set<() => void>();
  private closedFired = false;

  constructor(options: PluginSessionOptions) {
    if (!PLUGIN_ID_RE.test(options.pluginId)) {
      throw new Error(`invalid pluginId: ${escapeAndTruncate(options.pluginId)}`);
    }
    if (!options.gatewayVersion) {
      throw new Error('gatewayVersion must be a non-empty string');
    }

    const available = normalizeAvailableCapabilities(options.availableCapabilities);
    this.expectedPluginId = options.pluginId;
    this.gatewayVersion = options.gatewayVersion;
    this.config = options.config;
    this.dataDir = options.dataDir;
    this.dataSocket = options.dataSocket;
    this.availableCapabilities = available.list;
    this.availableSet = available.set;
    this.methods = normalizeMethodTable(options.methods, available.set);
    this.onLog = options.onLog;
    this.onClose = options.onClose;

    this.rpc = createPluginRpcConnection({
      stdout: options.stdout,
      stdin: options.stdin,
      stderr: options.stderr,
      maxFrameBytes: options.maxFrameBytes,
      maxWriteBufferBytes: options.maxWriteBufferBytes,
      maxLogLineBytes: options.maxLogLineBytes,
      onLog: options.onLog,
      onStderr: options.onStderr,
      onRequest: (request, ctx) => this.handleIncomingRequest(request, ctx),
      onClose: (event) => this.handleClose(event),
    });
  }

  get pluginId(): string {
    return this.expectedPluginId;
  }

  get state(): PluginSessionState {
    return this.sessionState;
  }

  get ready(): boolean {
    return this.sessionState === 'ready';
  }

  get closed(): boolean {
    return this.sessionState === 'closed';
  }

  get pluginVersion(): string | undefined {
    return this.reportedPluginVersion;
  }

  get grantedCapabilities(): readonly string[] {
    return this.grantedList;
  }

  start(): Promise<PluginHandshakeInfo> {
    if (this.startPromise) return this.startPromise;
    if (this.sessionState === 'closed') {
      const closedPromise = Promise.reject(
        new PluginRpcError(
          PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
          'connection closed before handshake'
        )
      );
      closedPromise.catch(() => {});
      this.startPromise = closedPromise;
      return closedPromise;
    }

    this.sessionState = 'handshaking';
    const promise = this.performHandshake();
    // Prevent unhandledRejection if a caller invokes start() without attaching a rejection handler.
    promise.catch(() => {});
    this.startPromise = promise;
    return promise;
  }

  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: PluginRpcRequestOptions
  ): Promise<TResult> {
    if (this.sessionState === 'closed') {
      return this.rpc.request<TResult>(method, params, options);
    }
    if (this.sessionState !== 'ready') {
      return Promise.reject(
        new PluginRpcError(PROTOCOL_ERROR_CODES.NOT_INITIALIZED, 'session is not initialized')
      );
    }
    return this.rpc.request<TResult>(method, params, options);
  }

  notify(method: string, params?: Record<string, unknown>): FrameSendResult {
    if (this.sessionState === 'closed') {
      return this.rpc.notify(method, params);
    }
    if (this.sessionState !== 'ready') {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.NOT_INITIALIZED, 'session is not initialized');
    }
    return this.rpc.notify(method, params);
  }

  close(detail = 'closed by caller'): void {
    this.rpc.close(detail);
  }

  onClosed(cleanup: () => void): () => void {
    if (this.closedFired || this.sessionState === 'closed') {
      this.runCleanupSafely(cleanup);
      return () => {};
    }
    this.closeCleanups.add(cleanup);
    return () => {
      this.closeCleanups.delete(cleanup);
    };
  }

  private async performHandshake(): Promise<PluginHandshakeInfo> {
    const initParams: Record<string, unknown> = {
      apiVersion: GATEWAY_PLUGIN_API_VERSION,
      pluginId: this.expectedPluginId,
      gatewayVersion: this.gatewayVersion,
      capabilities: { available: [...this.availableCapabilities] },
    };
    if (this.config !== undefined) {
      initParams.config = this.config;
    }
    if (this.dataDir !== undefined) {
      initParams.dataDir = this.dataDir;
    }
    if (this.dataSocket !== undefined) {
      initParams.dataSocket = this.dataSocket;
    }

    try {
      const rawResult = await this.rpc.request(PROTOCOL_METHODS.initialize, initParams);
      if (this.sessionState === 'closed') {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
          'connection closed during handshake'
        );
      }

      const { parsed, grantedCapabilities, grantedSet } = validateInitializeResult(
        rawResult,
        this.expectedPluginId,
        this.availableSet
      );

      const sendResult = this.rpc.notify(PROTOCOL_METHODS.initialized, {
        grantedCapabilities,
      });
      if (!sendResult.ok) {
        throw normalizeHandshakeError(sendResult.error);
      }

      this.grantedSet = grantedSet;
      this.grantedList = Object.freeze(grantedCapabilities);
      this.reportedPluginVersion = parsed.pluginVersion;
      this.sessionState = 'ready';

      return {
        pluginId: this.expectedPluginId,
        pluginVersion: parsed.pluginVersion,
        grantedCapabilities: this.grantedList,
        result: parsed,
      };
    } catch (err) {
      const rpcErr = normalizeHandshakeError(err);
      this.emitLog(
        `handshake failed for ${this.expectedPluginId} (code=${rpcErr.code}): ${escapeAndTruncate(rpcErr.message, MAX_LOG_DETAIL_CHARS)}`
      );
      this.rpc.close(`handshake failed (${rpcErr.code})`);
      throw rpcErr;
    }
  }

  private handleIncomingRequest(request: JsonRpcRequest, context: PluginRequestContext): unknown {
    if (this.sessionState !== 'ready') {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.NOT_INITIALIZED, 'session is not initialized');
    }

    if (request.method === PROTOCOL_METHODS.ping) {
      const parsed = PingParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          'invalid protocol.ping params'
        );
      }
      return parsed.data.payload !== undefined
        ? { ok: true, echo: parsed.data.payload }
        : { ok: true };
    }

    const spec = this.methods.get(request.method);
    if (!spec) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND,
        `unknown method: ${escapeAndTruncate(request.method)}`
      );
    }

    if (!this.grantedSet.has(spec.capability)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `capability not granted: ${spec.capability}`
      );
    }

    return spec.handler(request.params ?? {}, {
      pluginId: this.expectedPluginId,
      grantedCapabilities: this.grantedSet,
      signal: context.signal,
      session: this,
    });
  }

  private handleClose(event: FrameCloseEvent): void {
    this.sessionState = 'closed';
    this.fireClosedCleanups();
    if (this.onClose) {
      this.onClose(event);
    }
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
      this.emitLog(`session onClosed cleanup threw: ${detail}`);
    }
  }

  private emitLog(message: string): void {
    if (!this.onLog) return;
    try {
      this.onLog(message);
    } catch {
      // Log callback errors must never mask handshake failures or prevent closing.
    }
  }
}

export function createPluginSession(options: PluginSessionOptions): PluginSession {
  return new PluginSession(options);
}
