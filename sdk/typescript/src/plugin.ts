import type { Readable, Writable } from 'node:stream';
import {
  API_VERSION,
  CAPABILITY_RE,
  DEFAULT_MAX_WRITE_BUFFER_BYTES,
  ERROR_CODES,
  MAX_FRAME_BYTES,
  METHOD_NAME_RE,
  METHODS,
  PLUGIN_ID_RE,
  TIMEOUTS_MS,
} from './constants.js';
import { ProtocolError } from './error.js';
import { FrameTransport, type CloseEvent, type CloseReason, type WriteResult } from './frame.js';
import {
  encodeFrame,
  isValidMethodName,
  isValidRequestId,
  type ClassifiedMessage,
  type JsonRpcErrorObject,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type RequestId,
} from './message.js';
import {
  SERVICES_LIST_METHOD,
  parseServicesListResult,
  SERVICES_CALL_METHOD,
  SERVICES_INVOKE_METHOD,
  buildServiceCallRequestParams,
  parseServiceInvokeRequest,
  type ServiceActionHandler,
  type ServiceCallParams,
  type ServiceInvokeContext,
  type ServicesListParams,
  type ServicesListResult,
} from './services.js';
import {
  EVENTS_DELIVER_METHOD,
  EVENTS_SNAPSHOT_METHOD,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
  ManagedServiceEventSubscription,
  SERVICES_AUTHORIZE_METHOD,
  SERVICES_PUBLISH_METHOD,
  SERVICES_REVOKE_METHOD,
  SERVICES_SNAPSHOT_METHOD,
  UNIFORM_ACCESS_DENIED_MESSAGE,
  buildServicePublishRequestParams,
  buildServiceRevokeRequestParams,
  parseEventsDeliverRequest,
  parseServiceAuthorizeRequest,
  parseServicePublishResult,
  parseServiceRevokeResult,
  parseServiceSnapshotRequest,
  serviceEventSource,
  type EventsDeliverRequest,
  type ServiceAuthorizeHandler,
  type ServiceEventHandlerContext,
  type ServiceEventSubscribeParams,
  type ServiceEventSubscriber,
  type ServiceEventSubscription,
  type ServicePublishParams,
  type ServicePublishResult,
  type ServiceRevokeParams,
  type ServiceRevokeResult,
  type ServiceSnapshotHandler,
} from './service-events.js';
import {
  SESSIONS_CALL_METHOD,
  parseSessionCallRequest,
  type SessionActionHandler,
  type SessionActionHandlerContext,
} from './session-actions.js';

const MAX_TIMER_MS = 2_147_483_647;
const PROTOCOL_NAMESPACE_PREFIX = 'protocol.';
const SHUTDOWN_HOOK_TIMEOUT_MS = 1_500;
const INTERNAL_HOOKS_SETTER = Symbol('setInternalHooks');
const INTERNAL_TERMINATION_START_GETTER = Symbol('getTerminationStartMs');

/** Logging sink used by Plugin for diagnostic messages; defaults to console.error (stderr). */
export type PluginLogger = (message: string, error?: unknown) => void;

/** Required and optional capability lists declared by a plugin during protocol.initialize. */
export interface PluginCapabilities {
  /** Capabilities the gateway must provide for the plugin to start. */
  readonly required?: readonly string[];
  /** Capabilities the plugin can use when available without failing handshake if absent. */
  readonly optional?: readonly string[];
}

/** Per-request options for outgoing calls from the plugin to the gateway. */
export interface RequestOptions {
  /** Timeout in milliseconds; defaults to TIMEOUTS_MS.defaultRequest (30,000 ms) and clamps above 2,147,483,647 ms. */
  readonly timeoutMs?: number;
  /** Optional AbortSignal to cancel the outgoing request before a response arrives. */
  readonly signal?: AbortSignal;
}

/** Handshake state delivered once protocol.initialized has been accepted. */
/** One resolved object item inside a `type: "list"` plugin setting. */
export type PluginSettingListItem = Readonly<Record<string, unknown>>;

/** Resolved value of a gateway plugin setting delivered in `config` or `settings.changed`. */
export type PluginSettingValue = string | number | boolean | readonly PluginSettingListItem[];

/** Request params delivered by the gateway for `settings.changed`. */
export interface SettingsChangedParams {
  readonly revision: number;
  readonly values: Readonly<Record<string, unknown>>;
}

export interface HandshakeInfo {
  /** Gateway version string reported in protocol.initialize. */
  readonly gatewayVersion: string;
  /** Capabilities advertised as available by the gateway. */
  readonly availableCapabilities: readonly string[];
  /** Sorted capabilities granted by the gateway in protocol.initialized. */
  readonly grantedCapabilities: readonly string[];
  /** Configuration object supplied by the gateway in protocol.initialize, or an empty object when omitted. */
  readonly config: Readonly<Record<string, unknown>>;
  /** Per-plugin persistent data directory supplied by the gateway, or undefined when omitted by an older gateway. */
  readonly dataDir?: string;
  /** Per-plugin Unix domain socket path for out-of-band binary data channels, or undefined when omitted. */
  readonly dataSocket?: string;
}

/** Context passed to the onInitialized callback once handshake completes. */
export interface InitializedContext {
  /** Sends a JSON-RPC request from the plugin to the gateway and resolves with its result. */
  readonly request: (
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ) => Promise<unknown>;
}

/** Context passed to the optional onShutdown hook. */
export interface ShutdownContext {
  /** Signal aborted if the exit grace deadline expires before onShutdown completes. */
  readonly signal: AbortSignal;
  /** Sends a JSON-RPC request to the gateway; rejects with CONNECTION_CLOSED once exiting or disconnected. */
  readonly request: (
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ) => Promise<unknown>;
}

/** Optional cleanup hook invoked at most once on protocol.shutdown or connection termination. */
export type ShutdownHandler = (context: ShutdownContext) => void | Promise<void>;

/** Context passed to an incoming JSON-RPC request handler. */
export interface RequestContext {
  /** Signal aborted if the gateway cancels the request or the connection closes. */
  readonly signal: AbortSignal;
  /** Sends a JSON-RPC request from the plugin to the gateway and resolves with its result. */
  readonly request: (
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ) => Promise<unknown>;
  /** Sorted capabilities granted by the gateway during handshake. */
  readonly grantedCapabilities: readonly string[];
  /** Configuration object supplied by the gateway during handshake. */
  readonly config: Readonly<Record<string, unknown>>;
  /** Per-plugin persistent data directory supplied by the gateway, or undefined when omitted by an older gateway. */
  readonly dataDir?: string;
  /** Per-plugin Unix domain socket path for out-of-band binary data channels, or undefined when omitted. */
  readonly dataSocket?: string;
}

/** Handler function invoked for an incoming JSON-RPC request from the gateway. */
export type RequestHandler = (
  params: Record<string, unknown>,
  context: RequestContext
) => unknown | Promise<unknown>;

/** Terminal reason reported when Plugin.run() resolves. */
export type PluginEndReason =
  | CloseReason
  | 'exit'
  | 'unsupported_api_version';

/** Outcome returned by Plugin.run() once the connection has terminated. */
export interface PluginRunResult {
  /** Specific reason why the connection stopped. */
  readonly reason: PluginEndReason;
  /** Whether the plugin had already acknowledged protocol.shutdown before terminating. */
  readonly shutdownAcknowledged: boolean;
  /** Underlying error when termination was caused by an I/O or framing failure. */
  readonly error?: Error;
}

/** Configuration options for constructing a Plugin instance. */
export interface PluginOptions {
  /** Readable stream delivering incoming NDJSON frames from the gateway. */
  readonly input: Readable;
  /** Writable stream receiving outgoing NDJSON frames sent to the gateway. */
  readonly output: Writable;
  /** Plugin identifier matching PLUGIN_ID_RE. */
  readonly id: string;
  /** Non-empty plugin version string reported in protocol.initialize. */
  readonly version: string;
  /** Required and optional capabilities declared in protocol.initialize. */
  readonly capabilities?: PluginCapabilities;
  /** Initial request handlers keyed by method name (protocol.* names are reserved). */
  readonly handlers?: Readonly<Record<string, RequestHandler>>;
  /** Optional callback invoked once handshake completes after protocol.initialized. */
  readonly onInitialized?: (info: HandshakeInfo, context: InitializedContext) => void | Promise<void>;
  /** Optional cleanup hook invoked at most once on protocol.shutdown or connection termination. */
  readonly onShutdown?: ShutdownHandler;
  /** Diagnostic logger; defaults to console.error so a closed stderr pipe never crashes the process. */
  readonly logger?: PluginLogger;
  /** Maximum single frame size in UTF-8 bytes; defaults to MAX_FRAME_BYTES. */
  readonly maxFrameBytes?: number;
  /** Maximum buffered outgoing bytes before disconnecting; defaults to DEFAULT_MAX_WRITE_BUFFER_BYTES. */
  readonly maxWriteBufferBytes?: number;
}

/** Internal clock abstraction for deterministic timer control in tests (not exported from package entry). */
export interface PluginClock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now?(): number;
}

/** Internal test hooks for fixture execution (not exported from package entry). */
export interface PluginInternalHooks {
  readonly clock?: PluginClock;
  readonly nextRequestId?: () => RequestId;
  readonly pingHandlerOverride?: (
    id: RequestId,
    params: Record<string, unknown>,
    context: RequestContext
  ) => unknown | Promise<unknown>;
}

interface IncomingRequestEntry {
  readonly id: RequestId;
  readonly controller: AbortController;
  readonly isShutdown: boolean;
  settled: boolean;
}

interface OutgoingRequestEntry {
  readonly id: RequestId;
  settled: boolean;
  timerHandle: unknown;
  cleanupSignal: (() => void) | undefined;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface PendingHandshakeState {
  readonly gatewayVersion: string;
  readonly availableCapabilities: readonly string[];
  readonly config: Readonly<Record<string, unknown>>;
  readonly dataDir?: string;
  readonly dataSocket?: string;
}

const DEFAULT_CLOCK: PluginClock = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  now: () => Date.now(),
};

function defaultLogger(message: string, error?: unknown): void {
  if (error !== undefined) {
    console.error(message, error);
  } else {
    console.error(message);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function isTimeoutAbort(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return (
    typeof reason === 'object' &&
    reason !== null &&
    'name' in reason &&
    (reason as { name?: unknown }).name === 'TimeoutError'
  );
}

function makeRejectedPromise<T = never>(err: Error): Promise<T> {
  const promise = Promise.reject<T>(err);
  // Suppress unhandledRejection when callers fire-and-forget; awaiting callers still receive err.
  promise.catch(() => {});
  return promise;
}

function validateCapabilities(list: readonly string[] | undefined, label: string): readonly string[] {
  if (list === undefined) {
    return [];
  }
  const validated: string[] = [];
  for (const cap of list) {
    if (typeof cap !== 'string' || !CAPABILITY_RE.test(cap)) {
      throw new Error(`invalid ${label} capability name: "${String(cap)}"`);
    }
    validated.push(cap);
  }
  return validated;
}

function validateHandlerMethod(method: string): void {
  if (typeof method !== 'string' || !METHOD_NAME_RE.test(method)) {
    throw new Error(`invalid method name: "${String(method)}"`);
  }
  if (method.startsWith(PROTOCOL_NAMESPACE_PREFIX)) {
    throw new Error(`method name "${method}" is reserved under the protocol. namespace`);
  }
}

/** Plugin-side v1 JSON-RPC 2.0 session managing handshake, bidirectional requests, cancellation, timeouts, and shutdown. */
export class Plugin {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly id: string;
  private readonly version: string;
  private readonly requiredCapabilities: readonly string[];
  private readonly optionalCapabilities: readonly string[];
  private readonly handlers = new Map<string, RequestHandler>();
  private readonly serviceActions = new Map<string, ServiceActionHandler>();
  private readonly sessionActions = new Map<string, SessionActionHandler>();
  private readonly serviceAuthorizers = new Map<string, ServiceAuthorizeHandler>();
  private readonly serviceSnapshots = new Map<string, ServiceSnapshotHandler>();
  private readonly eventSubs = new Map<string, ManagedServiceEventSubscription>();
  private pendingSubCount = 0;
  private readonly earlyDelivers = new Map<string, EventsDeliverRequest[]>();
  private readonly onInitializedCallback:
    | ((info: HandshakeInfo, context: InitializedContext) => void | Promise<void>)
    | undefined;
  private readonly onShutdownCallback: ShutdownHandler | undefined;
  private readonly logger: PluginLogger;
  private readonly maxFrameBytes: number;
  private readonly maxWriteBufferBytes: number;

  private clock: PluginClock = DEFAULT_CLOCK;
  private nextRequestIdHook: (() => RequestId) | undefined;
  private pingHandlerOverride: PluginInternalHooks['pingHandlerOverride'];

  private transport: FrameTransport | null = null;
  private started = false;
  private terminating = false;
  private ended = false;
  private initializeAnswered = false;
  private shutdownAcknowledged = false;
  private pendingHandshake: PendingHandshakeState | null = null;
  private handshakeInfo: HandshakeInfo | null = null;
  private terminalResult: PluginRunResult | null = null;
  private terminationReason: PluginEndReason | null = null;
  private terminationError: Error | undefined;
  private terminationStartedAtMs: number | null = null;
  private shutdownStarted = false;
  private shutdownFinished = false;
  private shutdownOutcome: 'ok' | 'error' | null = null;
  private shutdownController: AbortController | null = null;
  private shutdownDeadlineTimer: unknown = undefined;
  private readonly pendingShutdownEntries: IncomingRequestEntry[] = [];
  private nextNumericId = 1;

  private readonly incomingInFlight = new Map<RequestId, IncomingRequestEntry>();
  private readonly outgoingInFlight = new Map<RequestId, OutgoingRequestEntry>();

  private runResolve: ((result: PluginRunResult) => void) | null = null;
  private readyResolve!: (info: HandshakeInfo) => void;
  private readyReject!: (err: Error) => void;
  private readySettled = false;
  private readonly readyPromise: Promise<HandshakeInfo>;

  /** Creates a Plugin and validates identity, version, capabilities, and initial handler names immediately. */
  constructor(options: PluginOptions) {
    if (typeof options.id !== 'string' || !PLUGIN_ID_RE.test(options.id)) {
      throw new Error(`invalid plugin id: "${String(options.id)}"`);
    }
    if (typeof options.version !== 'string' || options.version.length === 0) {
      throw new Error('plugin version must be a non-empty string');
    }
    if (options.onInitialized !== undefined && typeof options.onInitialized !== 'function') {
      throw new TypeError('onInitialized must be a function');
    }
    if (options.onShutdown !== undefined && typeof options.onShutdown !== 'function') {
      throw new TypeError('onShutdown must be a function');
    }

    this.requiredCapabilities = validateCapabilities(options.capabilities?.required, 'required');
    this.optionalCapabilities = validateCapabilities(options.capabilities?.optional, 'optional');
    this.input = options.input;
    this.output = options.output;
    this.id = options.id;
    this.version = options.version;
    this.onInitializedCallback = options.onInitialized;
    this.onShutdownCallback = options.onShutdown;
    this.logger = options.logger ?? defaultLogger;

    const maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    if (typeof maxFrameBytes !== 'number' || maxFrameBytes <= 0 || !Number.isInteger(maxFrameBytes)) {
      throw new RangeError('maxFrameBytes must be a positive integer');
    }
    const maxWriteBufferBytes = options.maxWriteBufferBytes ?? DEFAULT_MAX_WRITE_BUFFER_BYTES;
    if (
      typeof maxWriteBufferBytes !== 'number' ||
      maxWriteBufferBytes < maxFrameBytes + 1 ||
      !Number.isInteger(maxWriteBufferBytes)
    ) {
      throw new RangeError('maxWriteBufferBytes must be an integer >= maxFrameBytes + 1');
    }
    this.maxFrameBytes = maxFrameBytes;
    this.maxWriteBufferBytes = maxWriteBufferBytes;

    if (options.handlers !== undefined) {
      for (const [method, handler] of Object.entries(options.handlers)) {
        this.handle(method, handler);
      }
    }

    this.readyPromise = new Promise<HandshakeInfo>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // Suppress unhandledRejection if connection closes before handshake and nobody awaits plugin.ready.
    this.readyPromise.catch(() => {});
  }

  /** Indicates whether the plugin has completed the protocol.initialize / protocol.initialized handshake. */
  get initialized(): boolean {
    return this.handshakeInfo !== null;
  }

  /** Returns the sorted capabilities granted by the gateway, or an empty array before handshake completes. */
  get grantedCapabilities(): readonly string[] {
    return this.handshakeInfo?.grantedCapabilities ?? [];
  }

  /** Returns the configuration object supplied by the gateway, or an empty object before handshake completes. */
  get config(): Readonly<Record<string, unknown>> {
    return this.handshakeInfo?.config ?? {};
  }

  /** Returns full handshake metadata once initialized, or null before handshake completes. */
  get handshake(): HandshakeInfo | null {
    return this.handshakeInfo;
  }

  /** Per-plugin data directory supplied in protocol.initialize, or undefined when not provided. */
  get dataDir(): string | undefined {
    return this.handshakeInfo?.dataDir;
  }

  /** Per-plugin Unix domain socket path supplied in protocol.initialize, or undefined when not provided. */
  get dataSocket(): string | undefined {
    return this.handshakeInfo?.dataSocket;
  }

  /** Promise that resolves with HandshakeInfo when protocol.initialized arrives, or rejects if closed earlier. */
  get ready(): Promise<HandshakeInfo> {
    return this.readyPromise;
  }

  /** Registers an incoming request handler for method, throwing immediately if the name is invalid or reserved. */
  handle(method: string, handler: RequestHandler): this {
    validateHandlerMethod(method);
    if (typeof handler !== 'function') {
      throw new TypeError(`handler for "${method}" must be a function`);
    }
    this.handlers.set(method, handler);
    return this;
  }

  /** Registers a handler for a declared session action on `sessions.call`. */
  handleSessionAction(action: string, handler: SessionActionHandler): this {
    if (typeof action !== 'string' || action.length === 0) {
      throw new TypeError('action must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`handler for session action "${action}" must be a function`);
    }
    this.sessionActions.set(action, handler);
    if (!this.handlers.has(SESSIONS_CALL_METHOD)) {
      this.handlers.set(SESSIONS_CALL_METHOD, (rawParams, reqCtx) =>
        this.dispatchSessionCall(rawParams, reqCtx)
      );
    }
    return this;
  }

  /** Registers a provider handler for `(service, action)` on `services.invoke`. */
  handleServiceAction(service: string, action: string, handler: ServiceActionHandler): this {
    if (typeof service !== 'string' || service.length === 0) {
      throw new TypeError('service must be a non-empty string');
    }
    if (typeof action !== 'string' || action.length === 0) {
      throw new TypeError('action must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`handler for "${service}.${action}" must be a function`);
    }
    const key = `${service}\0${action}`;
    this.serviceActions.set(key, handler);
    if (!this.handlers.has(SERVICES_INVOKE_METHOD)) {
      this.handlers.set(SERVICES_INVOKE_METHOD, (rawParams, reqCtx) =>
        this.dispatchServiceInvoke(rawParams, reqCtx)
      );
    }
    return this;
  }

  /** Registers a provider authorization handler for `services.authorize`. */
  handleServiceAuthorize(service: string, handler: ServiceAuthorizeHandler): this {
    if (typeof service !== 'string' || service.length === 0) {
      throw new TypeError('service must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`authorize handler for "${service}" must be a function`);
    }
    this.serviceAuthorizers.set(service, handler);
    if (!this.handlers.has(SERVICES_AUTHORIZE_METHOD)) {
      this.handlers.set(SERVICES_AUTHORIZE_METHOD, (rawParams, reqCtx) =>
        this.dispatchServiceAuthorize(rawParams, reqCtx)
      );
    }
    return this;
  }

  /** Registers a provider snapshot handler for `services.snapshot`. */
  handleServiceSnapshot(service: string, handler: ServiceSnapshotHandler): this {
    if (typeof service !== 'string' || service.length === 0) {
      throw new TypeError('service must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`snapshot handler for "${service}" must be a function`);
    }
    this.serviceSnapshots.set(service, handler);
    if (!this.handlers.has(SERVICES_SNAPSHOT_METHOD)) {
      this.handlers.set(SERVICES_SNAPSHOT_METHOD, (rawParams, reqCtx) =>
        this.dispatchServiceSnapshot(rawParams, reqCtx)
      );
    }
    return this;
  }

  /** Starts processing frames on input/output and resolves when the connection terminates; calling twice throws. */
  run(): Promise<PluginRunResult> {
    if (this.started) {
      throw new Error('Plugin.run() can only be called once');
    }
    this.started = true;

    if (this.terminalResult !== null) {
      return Promise.resolve(this.terminalResult);
    }

    return new Promise<PluginRunResult>((resolve) => {
      this.runResolve = resolve;
      if (this.terminating) {
        return;
      }
      this.transport = new FrameTransport(this.input, this.output, {
        maxFrameBytes: this.maxFrameBytes,
        maxWriteBufferBytes: this.maxWriteBufferBytes,
        onMessage: (message) => {
          try {
            this.handleMessage(message);
          } catch (err) {
            this.safeLog('unexpected error while handling incoming message', err);
          }
        },
        onClose: (event: CloseEvent) => {
          try {
            this.terminate(event.reason, event.error);
          } catch (err) {
            this.safeLog('unexpected error while handling transport close', err);
          }
        },
      });
    });
  }

  /** Sends a JSON-RPC request to the gateway and resolves with its result, or rejects with ProtocolError. */
  /** Queries `services.list` for services declared in this plugin's manifest `services.uses`. */
  async listServices(
    params?: ServicesListParams,
    options?: RequestOptions
  ): Promise<ServicesListResult> {
    const reqParams: Record<string, unknown> =
      params?.id !== undefined ? { id: params.id } : {};
    const raw = await this.request(SERVICES_LIST_METHOD, reqParams, options);
    return parseServicesListResult(raw);
  }

  /** Calls another plugin's service action through `services.call`. */
  callService(params: ServiceCallParams, options?: RequestOptions): Promise<unknown> {
    return this.request(SERVICES_CALL_METHOD, buildServiceCallRequestParams(params), options);
  }

  /** Publishes a service event through `services.publish`. */
  async publishServiceEvent(
    params: ServicePublishParams,
    options?: RequestOptions
  ): Promise<ServicePublishResult> {
    const raw = await this.request(
      SERVICES_PUBLISH_METHOD,
      buildServicePublishRequestParams(params),
      options
    );
    return parseServicePublishResult(raw);
  }

  /** Revokes matching service subscriptions through `services.revoke`. */
  async revokeServiceSubscriptions(
    params: ServiceRevokeParams,
    options?: RequestOptions
  ): Promise<ServiceRevokeResult> {
    const raw = await this.request(
      SERVICES_REVOKE_METHOD,
      buildServiceRevokeRequestParams(params),
      options
    );
    return parseServiceRevokeResult(raw);
  }

  /** Subscribes to a service's resource events and automatically handles gap recovery via `events.snapshot`. */
  async subscribeServiceEvents(
    params: ServiceEventSubscribeParams,
    callbacks: ServiceEventSubscriber,
    options?: RequestOptions
  ): Promise<ServiceEventSubscription> {
    if (!params.service || !params.object) {
      throw new TypeError('service and object must be non-empty strings');
    }
    const source = serviceEventSource(params.service);
    if (!this.handlers.has(EVENTS_DELIVER_METHOD)) {
      this.handlers.set(EVENTS_DELIVER_METHOD, (rawParams) =>
        this.dispatchEventsDeliver(rawParams)
      );
    }

    const reqParams: Record<string, unknown> = {
      source,
      object: params.object,
    };
    if (params.event !== undefined) reqParams.event = params.event;
    if (params.after !== undefined) reqParams.after = params.after;

    this.pendingSubCount += 1;
    let raw: unknown;
    try {
      raw = await this.request(EVENTS_SUBSCRIBE_METHOD, reqParams, options);
    } catch (err) {
      this.finishPendingSub();
      throw err;
    }
    if (
      typeof raw !== 'object' ||
      raw === null ||
      typeof (raw as Record<string, unknown>).subscriptionId !== 'string' ||
      typeof (raw as Record<string, unknown>).cursor !== 'string'
    ) {
      this.finishPendingSub();
      throw new TypeError('invalid events.subscribe result');
    }
    const subscriptionId = (raw as { subscriptionId: string }).subscriptionId;
    const initialCursor = (raw as { cursor: string }).cursor;
    const managed = new ManagedServiceEventSubscription({
      subscriptionId,
      service: params.service,
      source,
      object: params.object,
      initialCursor,
      callbacks,
      fetchSnapshot: async (snapSource, snapObject) => {
        const snapRaw = await this.request(EVENTS_SNAPSHOT_METHOD, {
          source: snapSource,
          object: snapObject,
        });
        if (
          typeof snapRaw !== 'object' ||
          snapRaw === null ||
          typeof (snapRaw as Record<string, unknown>).cursor !== 'string'
        ) {
          throw new TypeError('invalid events.snapshot result');
        }
        return {
          data: (snapRaw as Record<string, unknown>).data,
          cursor: (snapRaw as { cursor: string }).cursor,
        };
      },
      doUnsubscribe: async (id) => {
        this.eventSubs.delete(id);
        await this.request(EVENTS_UNSUBSCRIBE_METHOD, { subscriptionId: id });
      },
    });

    this.eventSubs.set(subscriptionId, managed);
    const early = this.earlyDelivers.get(subscriptionId);
    this.earlyDelivers.delete(subscriptionId);
    this.finishPendingSub();
    if (early) {
      for (const req of early) {
        await managed.handleDeliver(req);
      }
    }
    return managed;
  }

  private finishPendingSub(): void {
    this.pendingSubCount = Math.max(0, this.pendingSubCount - 1);
    if (this.pendingSubCount === 0 && this.earlyDelivers.size > 0) {
      this.earlyDelivers.clear();
    }
  }

  private buildEventHandlerContext(
    callCtx: ServiceEventHandlerContext extends infer T ? Omit<T, 'signal' | 'grantedCapabilities' | 'config' | 'dataDir'> : never,
    reqCtx: RequestContext
  ): ServiceEventHandlerContext {
    return {
      ...callCtx,
      signal: reqCtx.signal,
      grantedCapabilities: reqCtx.grantedCapabilities,
      config: reqCtx.config,
      ...(reqCtx.dataDir !== undefined ? { dataDir: reqCtx.dataDir } : {}),
    };
  }

  private async dispatchServiceAuthorize(
    rawParams: Record<string, unknown>,
    reqCtx: RequestContext
  ): Promise<{ readonly allow: boolean }> {
    const parsed = parseServiceAuthorizeRequest(rawParams);
    const handler = this.serviceAuthorizers.get(parsed.service);
    if (!handler) {
      return { allow: false };
    }
    const allow = await handler(parsed, this.buildEventHandlerContext(parsed.context, reqCtx));
    return { allow: allow === true };
  }

  private async dispatchServiceSnapshot(
    rawParams: Record<string, unknown>,
    reqCtx: RequestContext
  ): Promise<{ readonly data: unknown }> {
    const parsed = parseServiceSnapshotRequest(rawParams);
    const handler = this.serviceSnapshots.get(parsed.service);
    if (!handler) {
      throw new ProtocolError(ERROR_CODES.PERMISSION_DENIED, UNIFORM_ACCESS_DENIED_MESSAGE);
    }
    const data = await handler(parsed, this.buildEventHandlerContext(parsed.context, reqCtx));
    return { data };
  }

  private async dispatchEventsDeliver(
    rawParams: Record<string, unknown>
  ): Promise<Record<string, never>> {
    const parsed = parseEventsDeliverRequest(rawParams);
    const sub = this.eventSubs.get(parsed.subscriptionId);
    if (!sub) {
      if (this.pendingSubCount > 0) {
        const list = this.earlyDelivers.get(parsed.subscriptionId) ?? [];
        list.push(parsed);
        this.earlyDelivers.set(parsed.subscriptionId, list);
      }
      return {};
    }
    if (parsed.ended !== undefined) {
      this.eventSubs.delete(parsed.subscriptionId);
    }
    await sub.handleDeliver(parsed);
    return {};
  }

  private dispatchSessionCall(
    rawParams: Record<string, unknown>,
    reqCtx: RequestContext
  ): unknown | Promise<unknown> {
    const parsed = parseSessionCallRequest(rawParams);
    const handler = this.sessionActions.get(parsed.action);
    if (!handler) {
      throw new ProtocolError(
        ERROR_CODES.METHOD_NOT_FOUND,
        `session action not found: ${parsed.action}`
      );
    }
    const actionCtx: SessionActionHandlerContext = {
      ...parsed.context,
      action: parsed.action,
      signal: reqCtx.signal,
    };
    return handler(parsed.params, actionCtx);
  }

  private dispatchServiceInvoke(
    rawParams: Record<string, unknown>,
    reqCtx: RequestContext
  ): unknown | Promise<unknown> {
    const parsed = parseServiceInvokeRequest(rawParams);
    const handler = this.serviceActions.get(`${parsed.service}\0${parsed.action}`);
    if (!handler) {
      throw new ProtocolError(
        ERROR_CODES.METHOD_NOT_FOUND,
        `service action not found: ${parsed.service}.${parsed.action}`
      );
    }
    const invokeCtx: ServiceInvokeContext = {
      ...parsed.context,
      service: parsed.service,
      action: parsed.action,
      signal: reqCtx.signal,
      callService: (childParams, childOpts) =>
        this.callService(
          {
            ...childParams,
            parent: childParams.parent ?? parsed.context.callToken,
          },
          {
            ...childOpts,
            signal: childOpts?.signal ?? reqCtx.signal,
          }
        ),
      grantedCapabilities: reqCtx.grantedCapabilities,
      config: reqCtx.config,
      ...(reqCtx.dataDir !== undefined ? { dataDir: reqCtx.dataDir } : {}),
    };
    return handler(parsed.params, invokeCtx);
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<unknown> {
    if (this.ended || this.terminating) {
      return makeRejectedPromise(new ProtocolError(ERROR_CODES.CONNECTION_CLOSED, 'connection is closed'));
    }
    if (!this.initialized) {
      return makeRejectedPromise(new ProtocolError(ERROR_CODES.NOT_INITIALIZED, 'handshake not complete'));
    }
    if (!isValidMethodName(method)) {
      return makeRejectedPromise(
        new ProtocolError(ERROR_CODES.INVALID_REQUEST, `invalid method name: "${String(method)}"`)
      );
    }

    const rawTimeout = options?.timeoutMs ?? TIMEOUTS_MS.defaultRequest;
    if (typeof rawTimeout !== 'number' || Number.isNaN(rawTimeout) || rawTimeout <= 0) {
      return makeRejectedPromise(new RangeError('timeoutMs must be a positive number'));
    }
    const effectiveTimeoutMs = Math.min(rawTimeout, MAX_TIMER_MS);

    const signal = options?.signal;
    if (signal?.aborted) {
      return makeRejectedPromise(
        isTimeoutAbort(signal)
          ? new ProtocolError(ERROR_CODES.REQUEST_TIMEOUT, 'Request timed out')
          : new ProtocolError(ERROR_CODES.REQUEST_CANCELLED, 'Request cancelled')
      );
    }

    const id = this.allocateRequestId();
    if (!isValidRequestId(id)) {
      return makeRejectedPromise(new ProtocolError(ERROR_CODES.INVALID_REQUEST, 'invalid outgoing request id'));
    }
    if (this.outgoingInFlight.has(id)) {
      return makeRejectedPromise(
        new ProtocolError(ERROR_CODES.INVALID_REQUEST, 'duplicate outgoing in-flight request id')
      );
    }

    const frame: JsonRpcRequest =
      params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params };

    const encoded = encodeFrame(frame, this.maxFrameBytes);
    if (!encoded.ok) {
      return makeRejectedPromise(
        new ProtocolError(
          ERROR_CODES.INVALID_REQUEST,
          `failed to encode request (${encoded.reason}): ${encoded.message}`,
          { reason: encoded.reason }
        )
      );
    }

    let resolveFn!: (value: unknown) => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<unknown>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    promise.catch(() => {});

    const pending: OutgoingRequestEntry = {
      id,
      settled: false,
      timerHandle: undefined,
      cleanupSignal: undefined,
      resolve: resolveFn,
      reject: rejectFn,
    };

    // Register before writing so synchronous peer replies or write_buffer_overflow close events settle cleanly.
    this.outgoingInFlight.set(id, pending);
    pending.timerHandle = this.clock.setTimeout(() => {
      this.onOutgoingTimeout(pending);
    }, effectiveTimeoutMs);

    if (signal !== undefined) {
      const onAbort = (): void => {
        this.onOutgoingSignalAbort(pending, signal);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      pending.cleanupSignal = (): void => {
        signal.removeEventListener('abort', onAbort);
      };
    }

    const writeRes = this.writeFrame(frame);
    if (!writeRes.ok && !pending.settled) {
      if (
        writeRes.reason === 'write_error' ||
        writeRes.reason === 'write_buffer_overflow' ||
        writeRes.reason === 'closed'
      ) {
        this.settleOutgoingReject(pending, new ProtocolError(ERROR_CODES.CONNECTION_CLOSED, writeRes.message));
      } else {
        this.settleOutgoingReject(
          pending,
          new ProtocolError(
            ERROR_CODES.INVALID_REQUEST,
            `failed to write request (${writeRes.reason}): ${writeRes.message}`,
            { reason: writeRes.reason }
          )
        );
      }
    }

    return promise;
  }

  /** Closes the plugin connection locally and settles all pending work. */
  close(): void {
    this.terminate('closed');
  }

  /** @internal */
  [INTERNAL_HOOKS_SETTER](hooks: PluginInternalHooks): void {
    if (hooks.clock !== undefined) {
      this.clock = hooks.clock;
    }
    if (hooks.nextRequestId !== undefined) {
      this.nextRequestIdHook = hooks.nextRequestId;
    }
    if (hooks.pingHandlerOverride !== undefined) {
      this.pingHandlerOverride = hooks.pingHandlerOverride;
    }
  }

  /** @internal */
  [INTERNAL_TERMINATION_START_GETTER](): number | null {
    return this.terminationStartedAtMs;
  }

  private nowMs(): number {
    return this.clock.now ? this.clock.now() : Date.now();
  }

  private allocateRequestId(): RequestId {
    if (this.nextRequestIdHook !== undefined) {
      return this.nextRequestIdHook();
    }
    const id = this.nextNumericId;
    this.nextNumericId += 1;
    return id;
  }

  private safeLog(message: string, error?: unknown): void {
    try {
      this.logger(message, error);
    } catch {
      // Never let a throwing logger disrupt protocol handling or crash the process.
    }
  }

  private writeFrame(message: JsonRpcMessage): WriteResult {
    if (this.ended || this.transport === null) {
      return { ok: false, reason: 'closed', message: 'connection is closed' };
    }
    return this.transport.write(message);
  }

  private handleMessage(classified: ClassifiedMessage): void {
    if (this.ended || this.terminating) {
      return;
    }
    switch (classified.kind) {
      case 'request':
        this.handleIncomingRequest(classified.message);
        break;
      case 'notification':
        this.handleIncomingNotification(classified.message);
        break;
      case 'success':
        this.handleIncomingSuccess(classified.message.id, classified.message.result);
        break;
      case 'error':
        this.handleIncomingError(classified.message.id, classified.message.error);
        break;
      default: {
        const _exhaustive: never = classified;
        return _exhaustive;
      }
    }
  }

  private handleIncomingRequest(req: JsonRpcRequest): void {
    const { id, method, params } = req;

    if (this.incomingInFlight.has(id)) {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: ERROR_CODES.INVALID_REQUEST, message: 'duplicate in-flight request id' },
      });
      return;
    }

    if (method === METHODS.initialize) {
      this.handleInitializeRequest(id, params);
      return;
    }

    if (!this.initialized) {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: ERROR_CODES.NOT_INITIALIZED, message: 'handshake not complete' },
      });
      return;
    }

    if (method === METHODS.ping) {
      this.handlePingRequest(id, params);
      return;
    }

    if (method === METHODS.shutdown) {
      this.handleShutdownRequest(id, params);
      return;
    }

    const handler = this.handlers.get(method);
    if (handler === undefined) {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: ERROR_CODES.METHOD_NOT_FOUND, message: `unknown method: ${method}` },
      });
      return;
    }

    this.dispatchHandler(id, method, params ?? {}, handler);
  }

  private handleInitializeRequest(id: RequestId, params: Record<string, unknown> | undefined): void {
    if (this.initializeAnswered || this.initialized) {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: ERROR_CODES.INVALID_REQUEST, message: 'protocol.initialize already answered' },
      });
      return;
    }

    const record = params ?? {};
    // Check apiVersion first so a v2 handshake gets -32006 and closes even if other fields changed.
    if (
      typeof record.apiVersion === 'number' &&
      Number.isInteger(record.apiVersion) &&
      record.apiVersion > 0 &&
      record.apiVersion !== API_VERSION
    ) {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: {
          code: ERROR_CODES.UNSUPPORTED_API_VERSION,
          message: `unsupported apiVersion: ${record.apiVersion}`,
        },
      });
      this.terminate('unsupported_api_version');
      return;
    }

    const parsed = this.parseInitializeParams(record);
    if (parsed === null) {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: ERROR_CODES.INVALID_PARAMS, message: 'invalid protocol.initialize params' },
      });
      return;
    }

    this.pendingHandshake = parsed;
    this.initializeAnswered = true;
    this.writeFrame({
      jsonrpc: '2.0',
      id,
      result: {
        apiVersion: API_VERSION,
        pluginId: this.id,
        pluginVersion: this.version,
        capabilities: {
          required: [...this.requiredCapabilities],
          optional: [...this.optionalCapabilities],
        },
      },
    });
  }

  private parseInitializeParams(record: Record<string, unknown>): PendingHandshakeState | null {
    if (record.apiVersion !== API_VERSION) {
      return null;
    }
    if (typeof record.pluginId !== 'string' || !PLUGIN_ID_RE.test(record.pluginId)) {
      return null;
    }
    if (typeof record.gatewayVersion !== 'string' || record.gatewayVersion.length === 0) {
      return null;
    }
    if (!isPlainRecord(record.capabilities)) {
      return null;
    }
    const availableRaw = record.capabilities.available;
    if (!Array.isArray(availableRaw)) {
      return null;
    }
    const availableCapabilities: string[] = [];
    for (const item of availableRaw) {
      if (typeof item !== 'string' || !CAPABILITY_RE.test(item)) {
        return null;
      }
      availableCapabilities.push(item);
    }

    let config: Record<string, unknown> = {};
    if (Object.hasOwn(record, 'config') && record.config !== undefined) {
      if (!isPlainRecord(record.config)) {
        return null;
      }
      config = { ...record.config };
    }

    let dataDir: string | undefined;
    if (Object.hasOwn(record, 'dataDir') && record.dataDir !== undefined) {
      if (typeof record.dataDir !== 'string' || record.dataDir.length === 0) {
        return null;
      }
      dataDir = record.dataDir;
    }

    let dataSocket: string | undefined;
    if (Object.hasOwn(record, 'dataSocket') && record.dataSocket !== undefined) {
      if (typeof record.dataSocket !== 'string' || record.dataSocket.length === 0) {
        return null;
      }
      dataSocket = record.dataSocket;
    }

    return {
      gatewayVersion: record.gatewayVersion,
      availableCapabilities,
      config,
      ...(dataDir !== undefined ? { dataDir } : {}),
      ...(dataSocket !== undefined ? { dataSocket } : {}),
    };
  }

  private handlePingRequest(id: RequestId, params: Record<string, unknown> | undefined): void {
    const record = params ?? {};
    if (Object.hasOwn(record, 'payload') && record.payload !== undefined && typeof record.payload !== 'string') {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: ERROR_CODES.INVALID_PARAMS, message: 'protocol.ping payload must be a string' },
      });
      return;
    }

    if (this.pingHandlerOverride !== undefined) {
      const override = this.pingHandlerOverride;
      this.dispatchHandler(id, METHODS.ping, record, (p, ctx) => override(id, p, ctx));
      return;
    }

    const result: Record<string, unknown> = { ok: true };
    if (typeof record.payload === 'string') {
      result.echo = record.payload;
    }
    this.writeFrame({ jsonrpc: '2.0', id, result });
  }

  private handleShutdownRequest(id: RequestId, params: Record<string, unknown> | undefined): void {
    const record = params ?? {};
    if (Object.hasOwn(record, 'reason') && record.reason !== undefined && typeof record.reason !== 'string') {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: ERROR_CODES.INVALID_PARAMS, message: 'protocol.shutdown reason must be a string' },
      });
      return;
    }

    if (this.onShutdownCallback === undefined) {
      // Synchronous ack keeps ping + shutdown + exit in the same chunk ordered before exit terminates the transport.
      const writeRes = this.writeFrame({ jsonrpc: '2.0', id, result: {} });
      if (writeRes.ok) {
        this.shutdownAcknowledged = true;
      }
      return;
    }

    if (this.shutdownFinished) {
      if (this.shutdownOutcome === 'ok') {
        const writeRes = this.writeFrame({ jsonrpc: '2.0', id, result: {} });
        if (writeRes.ok) {
          this.shutdownAcknowledged = true;
        }
      } else {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'Internal error' },
        });
      }
      return;
    }

    const entry: IncomingRequestEntry = {
      id,
      controller: new AbortController(),
      isShutdown: true,
      settled: false,
    };
    this.incomingInFlight.set(id, entry);
    this.pendingShutdownEntries.push(entry);
    this.startShutdownHook();
  }

  private startShutdownHook(): void {
    if (this.shutdownStarted || this.onShutdownCallback === undefined) {
      return;
    }
    this.shutdownStarted = true;
    const controller = new AbortController();
    this.shutdownController = controller;
    const context: ShutdownContext = {
      signal: controller.signal,
      request: (reqMethod, reqParams, reqOptions) => this.request(reqMethod, reqParams, reqOptions),
    };

    let returned: unknown;
    try {
      returned = this.onShutdownCallback(context);
    } catch (err) {
      this.onShutdownSettled('error', err);
      return;
    }

    if (isPromiseLike(returned)) {
      void Promise.resolve(returned).then(
        () => {
          this.onShutdownSettled('ok');
        },
        (err) => {
          this.onShutdownSettled('error', err);
        }
      );
    } else {
      this.onShutdownSettled('ok');
    }
  }

  private onShutdownSettled(outcome: 'ok' | 'error', err?: unknown): void {
    if (this.shutdownFinished) {
      return;
    }
    this.shutdownFinished = true;
    this.shutdownOutcome = outcome;
    if (outcome === 'error') {
      this.safeLog('onShutdown hook failed', err);
    }
    if (this.shutdownDeadlineTimer !== undefined) {
      this.clock.clearTimeout(this.shutdownDeadlineTimer);
      this.shutdownDeadlineTimer = undefined;
    }

    if (this.ended) {
      return;
    }

    const pending = this.pendingShutdownEntries.splice(0, this.pendingShutdownEntries.length);
    for (const entry of pending) {
      if (entry.settled) {
        continue;
      }
      entry.settled = true;
      if (this.incomingInFlight.get(entry.id) === entry) {
        this.incomingInFlight.delete(entry.id);
      }
      if (outcome === 'ok') {
        const writeRes = this.writeFrame({ jsonrpc: '2.0', id: entry.id, result: {} });
        if (writeRes.ok) {
          this.shutdownAcknowledged = true;
        }
      } else {
        this.writeFrame({
          jsonrpc: '2.0',
          id: entry.id,
          error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'Internal error' },
        });
      }
    }

    if (this.terminating) {
      this.finalizeTermination();
    }
  }

  private dispatchHandler(
    id: RequestId,
    method: string,
    params: Record<string, unknown>,
    handler: RequestHandler
  ): void {
    const entry: IncomingRequestEntry = {
      id,
      controller: new AbortController(),
      isShutdown: false,
      settled: false,
    };
    this.incomingInFlight.set(id, entry);

    const context: RequestContext = {
      signal: entry.controller.signal,
      request: (reqMethod, reqParams, reqOptions) => this.request(reqMethod, reqParams, reqOptions),
      grantedCapabilities: this.grantedCapabilities,
      config: this.config,
      ...(this.dataDir !== undefined ? { dataDir: this.dataDir } : {}),
      ...(this.dataSocket !== undefined ? { dataSocket: this.dataSocket } : {}),
    };

    let returned: unknown;
    try {
      returned = handler(params, context);
    } catch (err) {
      this.settleIncomingError(entry, method, err);
      return;
    }

    if (isPromiseLike(returned)) {
      void Promise.resolve(returned).then(
        (value) => {
          this.settleIncomingSuccess(entry, method, value);
        },
        (err) => {
          this.settleIncomingError(entry, method, err);
        }
      );
    } else {
      this.settleIncomingSuccess(entry, method, returned);
    }
  }

  private settleIncomingSuccess(entry: IncomingRequestEntry, method: string, value: unknown): void {
    if (entry.settled || this.ended || this.terminating) {
      return;
    }
    entry.settled = true;
    if (this.incomingInFlight.get(entry.id) === entry) {
      this.incomingInFlight.delete(entry.id);
    }

    const result = value === undefined ? null : value;
    const writeRes = this.writeFrame({ jsonrpc: '2.0', id: entry.id, result });
    if (!writeRes.ok && isEncodeOrSizeFailure(writeRes)) {
      this.safeLog(`failed to encode response for "${method}": ${writeRes.message}`, writeRes.error);
      this.writeFrame({
        jsonrpc: '2.0',
        id: entry.id,
        error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'Internal error' },
      });
    }
  }

  private settleIncomingError(entry: IncomingRequestEntry, method: string, err: unknown): void {
    if (entry.settled || this.ended || this.terminating) {
      return;
    }
    entry.settled = true;
    if (this.incomingInFlight.get(entry.id) === entry) {
      this.incomingInFlight.delete(entry.id);
    }

    if (err instanceof ProtocolError) {
      const errorObj: JsonRpcErrorObject =
        err.data !== undefined
          ? { code: err.code, message: err.message, data: err.data }
          : { code: err.code, message: err.message };
      const writeRes = this.writeFrame({ jsonrpc: '2.0', id: entry.id, error: errorObj });
      if (!writeRes.ok && isEncodeOrSizeFailure(writeRes)) {
        this.safeLog(`failed to encode ProtocolError for "${method}": ${writeRes.message}`, writeRes.error);
        this.writeFrame({
          jsonrpc: '2.0',
          id: entry.id,
          error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'Internal error' },
        });
      }
      return;
    }

    this.safeLog(`request handler for "${method}" failed`, err);
    this.writeFrame({
      jsonrpc: '2.0',
      id: entry.id,
      error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'Internal error' },
    });
  }

  private handleIncomingNotification(notif: JsonRpcNotification): void {
    const { method, params } = notif;

    if (method === METHODS.cancel) {
      this.handleCancelNotification(params);
      return;
    }

    if (method === METHODS.initialized) {
      this.handleInitializedNotification(params);
      return;
    }

    if (!this.initialized) {
      return;
    }

    if (method === METHODS.exit) {
      this.terminate('exit');
    }
  }

  private handleCancelNotification(params: Record<string, unknown> | undefined): void {
    if (!isPlainRecord(params) || !isValidRequestId(params.id)) {
      this.safeLog('ignoring invalid protocol.cancel notification');
      return;
    }
    if (Object.hasOwn(params, 'reason') && params.reason !== undefined && typeof params.reason !== 'string') {
      this.safeLog('ignoring protocol.cancel notification with non-string reason');
      return;
    }

    const entry = this.incomingInFlight.get(params.id);
    if (entry === undefined || entry.settled) {
      return;
    }

    // Mark settled and emit -32800 before aborting the handler signal so the id can be reused immediately.
    entry.settled = true;
    this.incomingInFlight.delete(params.id);
    this.writeFrame({
      jsonrpc: '2.0',
      id: entry.id,
      error: { code: ERROR_CODES.REQUEST_CANCELLED, message: 'Request cancelled' },
    });
    try {
      entry.controller.abort(new ProtocolError(ERROR_CODES.REQUEST_CANCELLED, 'Request cancelled'));
    } catch (err) {
      this.safeLog('abort listener threw while cancelling incoming request', err);
    }
  }

  private handleInitializedNotification(params: Record<string, unknown> | undefined): void {
    if (this.initialized || !this.initializeAnswered || this.pendingHandshake === null) {
      return;
    }

    if (!isPlainRecord(params) || !Array.isArray(params.grantedCapabilities)) {
      this.safeLog('ignoring invalid protocol.initialized params');
      return;
    }

    const granted: string[] = [];
    for (const cap of params.grantedCapabilities) {
      if (typeof cap !== 'string' || !CAPABILITY_RE.test(cap)) {
        this.safeLog('ignoring protocol.initialized with invalid capability name');
        return;
      }
      granted.push(cap);
    }
    granted.sort();

    const info: HandshakeInfo = Object.freeze({
      gatewayVersion: this.pendingHandshake.gatewayVersion,
      availableCapabilities: Object.freeze([...this.pendingHandshake.availableCapabilities]),
      grantedCapabilities: Object.freeze(granted),
      config: Object.freeze({ ...this.pendingHandshake.config }),
      ...(this.pendingHandshake.dataDir !== undefined
        ? { dataDir: this.pendingHandshake.dataDir }
        : {}),
      ...(this.pendingHandshake.dataSocket !== undefined
        ? { dataSocket: this.pendingHandshake.dataSocket }
        : {}),
    });
    this.handshakeInfo = info;

    if (!this.readySettled) {
      this.readySettled = true;
      this.readyResolve(info);
    }

    if (this.onInitializedCallback !== undefined) {
      try {
        const context: InitializedContext = {
          request: (reqMethod, reqParams, reqOptions) => this.request(reqMethod, reqParams, reqOptions),
        };
        const res = this.onInitializedCallback(info, context);
        if (isPromiseLike(res)) {
          void Promise.resolve(res).catch((err) => {
            this.safeLog('onInitialized callback rejected', err);
          });
        }
      } catch (err) {
        this.safeLog('onInitialized callback threw', err);
      }
    }
  }

  private handleIncomingSuccess(id: RequestId, result: unknown): void {
    const pending = this.outgoingInFlight.get(id);
    if (pending === undefined) {
      return;
    }
    this.settleOutgoingResolve(pending, result);
  }

  private handleIncomingError(id: RequestId | null, error: JsonRpcErrorObject): void {
    if (id === null) {
      return;
    }
    const pending = this.outgoingInFlight.get(id);
    if (pending === undefined) {
      return;
    }
    this.settleOutgoingReject(pending, new ProtocolError(error.code, error.message, error.data));
  }

  private onOutgoingTimeout(pending: OutgoingRequestEntry): void {
    if (pending.settled || this.ended || this.terminating) {
      return;
    }
    this.settleOutgoingReject(pending, new ProtocolError(ERROR_CODES.REQUEST_TIMEOUT, 'Request timed out'));
    this.writeFrame({
      jsonrpc: '2.0',
      method: METHODS.cancel,
      params: { id: pending.id, reason: 'timeout' },
    });
  }

  private onOutgoingSignalAbort(pending: OutgoingRequestEntry, signal: AbortSignal): void {
    if (pending.settled || this.ended || this.terminating) {
      return;
    }
    const timedOut = isTimeoutAbort(signal);
    const err = timedOut
      ? new ProtocolError(ERROR_CODES.REQUEST_TIMEOUT, 'Request timed out')
      : new ProtocolError(ERROR_CODES.REQUEST_CANCELLED, 'Request cancelled');
    const reason = timedOut ? 'timeout' : 'caller_cancelled';
    this.settleOutgoingReject(pending, err);
    this.writeFrame({
      jsonrpc: '2.0',
      method: METHODS.cancel,
      params: { id: pending.id, reason },
    });
  }

  private clearOutgoingResources(pending: OutgoingRequestEntry): void {
    if (pending.timerHandle !== undefined) {
      this.clock.clearTimeout(pending.timerHandle);
      pending.timerHandle = undefined;
    }
    if (pending.cleanupSignal !== undefined) {
      pending.cleanupSignal();
      pending.cleanupSignal = undefined;
    }
  }

  private settleOutgoingResolve(pending: OutgoingRequestEntry, value: unknown): void {
    if (pending.settled) {
      return;
    }
    pending.settled = true;
    if (this.outgoingInFlight.get(pending.id) === pending) {
      this.outgoingInFlight.delete(pending.id);
    }
    this.clearOutgoingResources(pending);
    pending.resolve(value);
  }

  private settleOutgoingReject(pending: OutgoingRequestEntry, err: Error): void {
    if (pending.settled) {
      return;
    }
    pending.settled = true;
    if (this.outgoingInFlight.get(pending.id) === pending) {
      this.outgoingInFlight.delete(pending.id);
    }
    this.clearOutgoingResources(pending);
    pending.reject(err);
  }

  private terminate(reason: PluginEndReason, error?: Error): void {
    if (this.terminating || this.ended) {
      return;
    }
    this.terminating = true;
    this.terminationReason = reason;
    this.terminationError = error;
    this.terminationStartedAtMs = this.nowMs();

    const keepWriterForShutdownReply =
      reason === 'exit' &&
      this.onShutdownCallback !== undefined &&
      !this.shutdownFinished &&
      this.pendingShutdownEntries.length > 0;

    if (keepWriterForShutdownReply) {
      // Gateway closes stdin right after protocol.exit; stop reading so EOF does not close stdout before {} is sent.
      this.transport?.stopReading();
    } else {
      this.transport?.close();
    }

    const closeErr = new ProtocolError(ERROR_CODES.CONNECTION_CLOSED, `connection closed (${reason})`);
    for (const pending of [...this.outgoingInFlight.values()]) {
      this.settleOutgoingReject(pending, closeErr);
    }
    this.outgoingInFlight.clear();

    for (const entry of [...this.incomingInFlight.values()]) {
      if (entry.isShutdown && keepWriterForShutdownReply) {
        continue;
      }
      entry.settled = true;
      this.incomingInFlight.delete(entry.id);
      try {
        entry.controller.abort(closeErr);
      } catch (err) {
        this.safeLog('abort listener threw during connection teardown', err);
      }
    }
    if (!keepWriterForShutdownReply) {
      this.pendingShutdownEntries.length = 0;
    }

    if (!this.readySettled) {
      this.readySettled = true;
      const readyErr =
        reason === 'unsupported_api_version'
          ? new ProtocolError(ERROR_CODES.UNSUPPORTED_API_VERSION, 'handshake failed: unsupported apiVersion')
          : new ProtocolError(ERROR_CODES.CONNECTION_CLOSED, `connection closed before handshake completed (${reason})`);
      this.readyReject(readyErr);
    }

    if (this.onShutdownCallback !== undefined && !this.shutdownFinished) {
      this.startShutdownHook();
    }

    if (this.onShutdownCallback === undefined || this.shutdownFinished) {
      this.finalizeTermination();
      return;
    }

    // Single non-unref'd deadline shared from exit/disconnect so the process always exits before the 2s SIGTERM.
    this.shutdownDeadlineTimer = this.clock.setTimeout(() => {
      this.shutdownDeadlineTimer = undefined;
      if (this.ended) {
        return;
      }
      this.safeLog('onShutdown hook timed out; aborting and continuing exit');
      try {
        this.shutdownController?.abort(new ProtocolError(ERROR_CODES.REQUEST_TIMEOUT, 'Shutdown timed out'));
      } catch (err) {
        this.safeLog('abort listener threw during shutdown timeout', err);
      }
      this.finalizeTermination();
    }, SHUTDOWN_HOOK_TIMEOUT_MS);
  }

  private finalizeTermination(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    if (this.shutdownDeadlineTimer !== undefined) {
      this.clock.clearTimeout(this.shutdownDeadlineTimer);
      this.shutdownDeadlineTimer = undefined;
    }
    this.pendingShutdownEntries.length = 0;
    this.incomingInFlight.clear();
    this.transport?.close();

    const reason = this.terminationReason ?? 'closed';
    const result: PluginRunResult = this.terminationError
      ? { reason, shutdownAcknowledged: this.shutdownAcknowledged, error: this.terminationError }
      : { reason, shutdownAcknowledged: this.shutdownAcknowledged };
    this.terminalResult = result;

    const resolve = this.runResolve;
    this.runResolve = null;
    resolve?.(result);
  }
}

function isEncodeOrSizeFailure(result: WriteResult): boolean {
  return (
    !result.ok &&
    (result.reason === 'encode_error' || result.reason === 'invalid_message' || result.reason === 'frame_too_large')
  );
}

/** Internal factory for tests to inject fake clocks, request IDs, or ping overrides without exposing them publicly. */
export function createPluginWithHooks(options: PluginOptions, hooks: PluginInternalHooks): Plugin {
  const plugin = new Plugin(options);
  plugin[INTERNAL_HOOKS_SETTER](hooks);
  return plugin;
}

/** Internal helper for stdio entrypoint to read when termination began on the plugin clock. */
export function getPluginTerminationStartMs(plugin: Plugin): number | null {
  return plugin[INTERNAL_TERMINATION_START_GETTER]();
}
