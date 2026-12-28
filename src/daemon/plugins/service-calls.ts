import crypto from 'node:crypto';
import { z } from 'zod';
import { secrets } from '../../config/redact.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
  type PluginOperationRunner,
} from './capabilities.js';
import { FrameWriteError } from './frames.js';
import {
  OperationOutcomeUnknownError,
  validateOperationId,
  type OperationQueryResult,
} from './operations.js';
import { PROTOCOL_ERROR_CODES, PROTOCOL_TIMEOUTS_MS } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { PluginSession, PluginSessionRequestContext } from './session.js';
import {
  formatMissingProviderReason,
  formatProviderUnavailableReason,
  formatVersionMismatchReason,
  type PluginServiceCatalog,
  type ServiceActionInfo,
  type ServiceCallTargetResolution,
} from './services.js';

export const SERVICES_CALL_CAPABILITY = 'services.call' as const;
export const SERVICES_CALL_METHOD = 'services.call' as const;
export const SERVICES_INVOKE_METHOD = 'services.invoke' as const;

export const SERVICE_CALL_PROVIDER_MAX_CONCURRENT = 8;
export const SERVICE_CALL_PROVIDER_MAX_QUEUE = 64;
export const SERVICE_CALL_CALLER_MAX_IN_FLIGHT = 32;
export const SERVICE_CALL_MAX_DEPTH = 4;
export const SERVICE_CALL_DEFAULT_TIMEOUT_MS = PROTOCOL_TIMEOUTS_MS.defaultRequest;

const SPOOFABLE_PROVIDER_ERROR_CODES: ReadonlySet<number> = new Set([
  PROTOCOL_ERROR_CODES.PARSE_ERROR,
  PROTOCOL_ERROR_CODES.INVALID_REQUEST,
  PROTOCOL_ERROR_CODES.NOT_INITIALIZED,
  PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
  PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
]);

export interface ServiceCallClock {
  now(): number;
}

export interface ServiceCallOperationLedger extends PluginOperationRunner {
  get?(pluginId: string, operationId: string): Promise<OperationQueryResult>;
}

export interface ServiceCallContext {
  readonly caller: string;
  readonly chain: readonly string[];
  readonly deadlineMs: number;
  readonly callToken: string;
  readonly operationId?: string;
}

export interface ServiceInvokeParams {
  readonly service: string;
  readonly action: string;
  readonly params: Record<string, unknown>;
  readonly context: ServiceCallContext;
}

export interface PluginServiceCallerOptions {
  readonly catalog: PluginServiceCatalog;
  readonly getSession: (pluginId: string) => PluginSession | undefined;
  readonly operations?: ServiceCallOperationLedger;
  readonly clock?: ServiceCallClock;
  readonly redact?: (text: string) => string;
  readonly onAuditLog?: (message: string) => void;
  readonly providerMaxConcurrent?: number;
  readonly providerMaxQueue?: number;
  readonly callerMaxInFlight?: number;
  readonly maxDepth?: number;
  readonly defaultTimeoutMs?: number;
}

interface ActiveCallToken {
  readonly token: string;
  readonly pluginId: string;
  readonly session: PluginSession;
  readonly chain: readonly string[];
  readonly deadlineAtMs: number;
}

interface QueuedWaiter {
  settled: boolean;
  readonly grant: () => void;
  readonly fail: (err: PluginRpcError) => void;
  cleanup: () => void;
}

interface ProviderPool {
  active: number;
  readonly queue: QueuedWaiter[];
}

interface ResolvedDispatchTarget {
  readonly providerId: string;
  readonly action: ServiceActionInfo;
  readonly session: PluginSession;
}

interface ParsedServiceCallInput {
  readonly service: string;
  readonly action: string;
  readonly params: Record<string, unknown>;
  readonly operationId?: string;
  readonly timeoutMs?: number;
  readonly parent?: string;
}

const DEFAULT_CLOCK: ServiceCallClock = {
  now: () => Date.now(),
};

const ServiceCallParamsSchema = z
  .object({
    service: z.string().min(1),
    action: z.string().min(1),
    params: z.record(z.string(), z.unknown()).optional(),
    operationId: z.string().optional(),
    timeoutMs: z.number().int().positive().finite().optional(),
    parent: z.string().min(1).optional(),
  })
  .passthrough();

type FailedTargetResolution = Extract<ServiceCallTargetResolution, { readonly ok: false }>;

function targetFailureToError(
  failure: FailedTargetResolution,
  service: string,
  action: string
): PluginRpcError {
  switch (failure.kind) {
    case 'caller_not_enabled':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'caller plugin is not enabled',
        { reason: 'caller_disabled', service, action }
      );
    case 'service_not_declared':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `service "${service}" is not declared in caller manifest services.uses`,
        { reason: 'service_not_declared', service, action }
      );
    case 'action_not_declared':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `action "${action}" on service "${service}" is not declared in caller manifest services.uses`,
        { reason: 'action_not_declared', service, action }
      );
    case 'provider_missing':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        formatMissingProviderReason(service),
        { reason: 'provider_missing', service }
      );
    case 'version_mismatch':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        formatVersionMismatchReason(
          service,
          failure.requiredVersion,
          failure.providerId,
          failure.providerVersion
        ),
        {
          reason: 'version_mismatch',
          service,
          providerId: failure.providerId,
          requiredVersion: failure.requiredVersion,
          providerVersion: failure.providerVersion,
        }
      );
    case 'action_unavailable':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `provider "${failure.providerId}" does not declare action "${action}" on service "${service}"`,
        { reason: 'action_unavailable', service, action, providerId: failure.providerId }
      );
    case 'provider_disabled':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        formatProviderUnavailableReason(failure.providerId, failure.runtime),
        {
          reason: 'provider_disabled',
          service,
          providerId: failure.providerId,
          state: failure.runtime.state,
        }
      );
    case 'provider_unavailable':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        formatProviderUnavailableReason(failure.providerId, failure.runtime),
        {
          reason: 'provider_unavailable',
          service,
          providerId: failure.providerId,
          state: failure.runtime.state,
        }
      );
    default: {
      const _exhaustive: never = failure;
      return _exhaustive;
    }
  }
}

function isDisconnectAbort(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return (
    reason instanceof PluginRpcError &&
    reason.code === PROTOCOL_ERROR_CODES.CONNECTION_CLOSED
  );
}

function abortSignalToError(signal: AbortSignal): PluginRpcError {
  if (isDisconnectAbort(signal)) {
    return new PluginRpcError(
      PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
      'caller connection closed while waiting'
    );
  }
  return new PluginRpcError(
    PROTOCOL_ERROR_CODES.REQUEST_CANCELLED,
    'service call cancelled',
    { reason: 'caller_cancelled' }
  );
}

function attachFromProvider(
  data: unknown,
  extra?: Record<string, unknown>
): Record<string, unknown> {
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    return { ...(data as Record<string, unknown>), ...extra, from: 'provider' };
  }
  if (data === undefined) {
    return { ...extra, from: 'provider' };
  }
  return { detail: data, ...extra, from: 'provider' };
}

function mapProviderInvokeError(
  err: unknown,
  opts: {
    readonly isEffect: boolean;
    readonly providerSession: PluginSession;
    readonly providerAbort: AbortController;
    readonly timedOut: boolean;
    readonly service: string;
    readonly action: string;
    readonly providerId: string;
    readonly redact: (text: string) => string;
  }
): PluginRpcError {
  const isClosed =
    opts.providerSession.closed ||
    (err instanceof FrameWriteError && err.code === 'connection_closed');
  if (isClosed) {
    if (opts.isEffect) {
      return new OperationOutcomeUnknownError(
        `provider "${opts.providerId}" disconnected during side-effecting action "${opts.service}.${opts.action}"`,
        {
          reason: 'provider_disconnected',
          service: opts.service,
          action: opts.action,
          providerId: opts.providerId,
        }
      );
    }
    return new PluginRpcError(
      PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
      `provider "${opts.providerId}" disconnected during "${opts.service}.${opts.action}"`,
      {
        reason: 'provider_disconnected',
        service: opts.service,
        action: opts.action,
        providerId: opts.providerId,
      }
    );
  }

  if (opts.providerAbort.signal.aborted) {
    return new PluginRpcError(
      PROTOCOL_ERROR_CODES.REQUEST_CANCELLED,
      `service call "${opts.service}.${opts.action}" cancelled`,
      { reason: 'caller_cancelled' }
    );
  }

  if (opts.timedOut) {
    return new PluginRpcError(
      PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT,
      `service call "${opts.service}.${opts.action}" timed out`,
      { reason: 'timeout' }
    );
  }

  if (err instanceof PluginRpcError) {
    const message = opts.redact(err.message);
    if (SPOOFABLE_PROVIDER_ERROR_CODES.has(err.code)) {
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        message,
        attachFromProvider(err.data, { originalCode: err.code })
      );
    }
    return new PluginRpcError(err.code, message, attachFromProvider(err.data));
  }

  const detail = opts.redact(err instanceof Error ? err.message : String(err));
  return new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, detail);
}

function formatAuditLine(info: {
  readonly callerId: string;
  readonly providerId?: string;
  readonly service: string;
  readonly action: string;
  readonly outcome: string;
  readonly durationMs: number;
  readonly operationId?: string;
}): string {
  const parts = [
    `caller=${info.callerId}`,
    `provider=${info.providerId ?? '-'}`,
    `service=${info.service}`,
    `action=${info.action}`,
    `outcome=${info.outcome}`,
    `durationMs=${info.durationMs}`,
  ];
  if (info.operationId !== undefined) {
    parts.push(`operationId=${info.operationId}`);
  }
  return `[plugin:service-call] ${parts.join(' ')}`;
}

export class PluginServiceCaller {
  private readonly catalog: PluginServiceCatalog;
  private readonly getSession: (pluginId: string) => PluginSession | undefined;
  private readonly operations: ServiceCallOperationLedger | undefined;
  private readonly clock: ServiceCallClock;
  private readonly redact: (text: string) => string;
  private readonly onAuditLog: ((message: string) => void) | undefined;
  private readonly providerMaxConcurrent: number;
  private readonly providerMaxQueue: number;
  private readonly callerMaxInFlight: number;
  private readonly maxDepth: number;
  private readonly defaultTimeoutMs: number;

  private readonly activeTokens = new Map<string, ActiveCallToken>();
  private readonly providerPools = new Map<string, ProviderPool>();
  private readonly callerCounts = new Map<string, number>();

  constructor(options: PluginServiceCallerOptions) {
    this.catalog = options.catalog;
    this.getSession = options.getSession;
    this.operations = options.operations;
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.redact = options.redact ?? secrets.redact;
    this.onAuditLog = options.onAuditLog;
    this.providerMaxConcurrent =
      options.providerMaxConcurrent ?? SERVICE_CALL_PROVIDER_MAX_CONCURRENT;
    this.providerMaxQueue = options.providerMaxQueue ?? SERVICE_CALL_PROVIDER_MAX_QUEUE;
    this.callerMaxInFlight = options.callerMaxInFlight ?? SERVICE_CALL_CALLER_MAX_IN_FLIGHT;
    this.maxDepth = options.maxDepth ?? SERVICE_CALL_MAX_DEPTH;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? SERVICE_CALL_DEFAULT_TIMEOUT_MS;
  }

  activeTokenCount(): number {
    return this.activeTokens.size;
  }

  async call(
    input: ParsedServiceCallInput,
    context: PluginSessionRequestContext
  ): Promise<unknown> {
    const startMs = this.clock.now();
    const callerId = context.pluginId;
    let resolvedProviderId: string | undefined;
    try {
      const outcome = await this.executeCall(input, context, (providerId) => {
        resolvedProviderId = providerId;
      });
      this.emitAudit({
        callerId,
        providerId: resolvedProviderId,
        service: input.service,
        action: input.action,
        outcome: 'ok',
        durationMs: Math.max(0, this.clock.now() - startMs),
        operationId: input.operationId,
      });
      return outcome;
    } catch (err) {
      const code =
        err instanceof PluginRpcError ? err.code : PROTOCOL_ERROR_CODES.INTERNAL_ERROR;
      this.emitAudit({
        callerId,
        providerId: resolvedProviderId,
        service: input.service,
        action: input.action,
        outcome: `error:${code}`,
        durationMs: Math.max(0, this.clock.now() - startMs),
        operationId: input.operationId,
      });
      throw err;
    }
  }

  private async executeCall(
    input: ParsedServiceCallInput,
    context: PluginSessionRequestContext,
    setProviderId: (providerId: string) => void
  ): Promise<unknown> {
    const callerId = context.pluginId;
    if (input.operationId !== undefined) {
      validateOperationId(input.operationId);
    }

    const { chain, parentDeadlineAtMs } = this.resolveChain(
      input.parent,
      callerId,
      context.session
    );

    const initial = this.catalog.resolveCallTarget(callerId, input.service, input.action);
    if (!initial.ok) {
      if (
        (initial.kind === 'provider_unavailable' || initial.kind === 'provider_disabled') &&
        initial.action.effect &&
        input.operationId !== undefined
      ) {
        setProviderId(initial.providerId);
        const replayed = await this.tryReplayExistingOperation(
          callerId,
          input.operationId,
          input.service,
          input.action,
          input.params
        );
        if (replayed.matched) return replayed.value;
      }
      throw targetFailureToError(initial, input.service, input.action);
    }

    setProviderId(initial.providerId);
    this.assertChainAllowed(chain, initial.providerId, input.service);
    this.assertEffectOperationReady(initial.action, input.service, input.action, input.operationId);

    const initialSession = this.getSession(initial.providerId);
    if (!initialSession || !initialSession.ready || initialSession.closed) {
      if (initial.action.effect && input.operationId !== undefined) {
        const replayed = await this.tryReplayExistingOperation(
          callerId,
          input.operationId,
          input.service,
          input.action,
          input.params
        );
        if (replayed.matched) return replayed.value;
      }
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `provider "${initial.providerId}" session is not available`,
        { reason: 'provider_unavailable', service: input.service, providerId: initial.providerId }
      );
    }

    const deadlineAtMs = this.computeDeadlineAtMs(input.timeoutMs, parentDeadlineAtMs);
    const release = await this.acquireSlot(
      initial.providerId,
      callerId,
      deadlineAtMs,
      context.signal
    );

    try {
      const target = this.recheckBeforeDispatch(
        callerId,
        input.service,
        input.action,
        chain,
        deadlineAtMs,
        context.signal
      );
      setProviderId(target.providerId);

      const runInvoke = (): Promise<unknown> =>
        this.dispatchInvoke(target, input, callerId, chain, deadlineAtMs, context.signal);

      if (target.action.effect) {
        if (!this.operations) {
          throw new PluginRpcError(
            PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
            'operation ledger is not configured for side-effecting service calls'
          );
        }
        return await this.operations.run(
          {
            pluginId: callerId,
            operationId: input.operationId!,
            method: SERVICES_CALL_METHOD,
            params: { service: input.service, action: input.action, params: input.params },
          },
          runInvoke
        );
      }

      return await runInvoke();
    } finally {
      release();
    }
  }

  private resolveChain(
    parent: string | undefined,
    callerId: string,
    callerSession: PluginSession | undefined
  ): { readonly chain: readonly string[]; readonly parentDeadlineAtMs?: number } {
    if (parent === undefined) {
      return { chain: [callerId] };
    }
    const entry = this.activeTokens.get(parent);
    if (
      !entry ||
      entry.pluginId !== callerId ||
      !callerSession ||
      entry.session !== callerSession ||
      entry.session.closed
    ) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'invalid, expired, or unauthorized parent callToken',
        { reason: 'invalid_parent' }
      );
    }
    return {
      chain: [...entry.chain, callerId],
      parentDeadlineAtMs: entry.deadlineAtMs,
    };
  }

  private assertChainAllowed(
    chain: readonly string[],
    providerId: string,
    service: string
  ): void {
    if (chain.includes(providerId)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `service call cycle detected: "${providerId}" is already in call chain`,
        { reason: 'call_cycle', service, target: providerId, chain }
      );
    }
    if (chain.length > this.maxDepth) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `service call depth exceeds maximum of ${this.maxDepth}`,
        { reason: 'max_depth_exceeded', maxDepth: this.maxDepth, chain }
      );
    }
  }

  private assertEffectOperationReady(
    actionInfo: ServiceActionInfo,
    service: string,
    action: string,
    operationId: string | undefined
  ): void {
    if (!actionInfo.effect) return;
    if (operationId === undefined) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `operationId is required for side-effecting action "${service}.${action}"`,
        { reason: 'missing_operation_id', service, action }
      );
    }
    if (!this.operations) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        'operation ledger is not configured for side-effecting service calls'
      );
    }
  }

  private computeDeadlineAtMs(
    requestedTimeoutMs: number | undefined,
    parentDeadlineAtMs: number | undefined
  ): number {
    const nowMs = this.clock.now();
    const requested = requestedTimeoutMs ?? this.defaultTimeoutMs;
    const capped = Math.min(requested, this.defaultTimeoutMs);
    if (parentDeadlineAtMs !== undefined) {
      const parentRemaining = parentDeadlineAtMs - nowMs;
      if (parentRemaining <= 0) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT,
          'parent service call deadline already exceeded',
          { reason: 'deadline_exceeded' }
        );
      }
      return nowMs + Math.min(capped, parentRemaining);
    }
    return nowMs + capped;
  }

  private async tryReplayExistingOperation(
    callerId: string,
    operationId: string,
    service: string,
    action: string,
    params: Record<string, unknown>
  ): Promise<{ readonly matched: true; readonly value: unknown } | { readonly matched: false }> {
    if (!this.operations?.get) return { matched: false };
    const existing = await this.operations.get(callerId, operationId);
    if (existing.status === 'not_found') return { matched: false };
    const value = await this.operations.run(
      {
        pluginId: callerId,
        operationId,
        method: SERVICES_CALL_METHOD,
        params: { service, action, params },
      },
      () => {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
          `provider for "${service}" is unavailable`,
          { reason: 'provider_unavailable', service }
        );
      }
    );
    return { matched: true, value };
  }

  private getOrCreatePool(providerId: string): ProviderPool {
    let pool = this.providerPools.get(providerId);
    if (!pool) {
      pool = { active: 0, queue: [] };
      this.providerPools.set(providerId, pool);
    }
    return pool;
  }

  private acquireSlot(
    providerId: string,
    callerId: string,
    deadlineAtMs: number,
    signal: AbortSignal
  ): Promise<() => void> {
    if (signal.aborted) {
      return Promise.reject(abortSignalToError(signal));
    }
    const callerCount = this.callerCounts.get(callerId) ?? 0;
    if (callerCount >= this.callerMaxInFlight) {
      return Promise.reject(
        new PluginRpcError(
          PROTOCOL_ERROR_CODES.RATE_LIMITED,
          `caller "${callerId}" exceeded max in-flight service calls (${this.callerMaxInFlight})`,
          { reason: 'caller_limit_exceeded', limit: this.callerMaxInFlight }
        )
      );
    }

    const pool = this.getOrCreatePool(providerId);
    if (pool.active < this.providerMaxConcurrent) {
      pool.active += 1;
      this.callerCounts.set(callerId, callerCount + 1);
      return Promise.resolve(this.makeRelease(providerId, callerId));
    }

    if (pool.queue.length >= this.providerMaxQueue) {
      return Promise.reject(
        new PluginRpcError(
          PROTOCOL_ERROR_CODES.RATE_LIMITED,
          `provider "${providerId}" service call queue is full (${this.providerMaxQueue})`,
          { reason: 'provider_queue_full', limit: this.providerMaxQueue, providerId }
        )
      );
    }

    this.callerCounts.set(callerId, callerCount + 1);
    return this.waitInQueue(pool, providerId, callerId, deadlineAtMs, signal);
  }

  private waitInQueue(
    pool: ProviderPool,
    providerId: string,
    callerId: string,
    deadlineAtMs: number,
    signal: AbortSignal
  ): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const removeWaiter = (w: QueuedWaiter): void => {
        const idx = pool.queue.indexOf(w);
        if (idx >= 0) pool.queue.splice(idx, 1);
      };
      const onAbort = (): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        removeWaiter(waiter);
        waiter.cleanup();
        this.decrementCallerCount(callerId);
        reject(abortSignalToError(signal));
      };
      const waiter: QueuedWaiter = {
        settled: false,
        grant: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanup();
          resolve(this.makeRelease(providerId, callerId));
        },
        fail: (err) => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanup();
          this.decrementCallerCount(callerId);
          reject(err);
        },
        cleanup: () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          signal.removeEventListener('abort', onAbort);
        },
      };

      const remainingMs = Math.max(0, deadlineAtMs - this.clock.now());
      timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        removeWaiter(waiter);
        waiter.cleanup();
        this.decrementCallerCount(callerId);
        reject(
          new PluginRpcError(
            PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT,
            'service call timed out while queued',
            { reason: 'timeout' }
          )
        );
      }, remainingMs);

      signal.addEventListener('abort', onAbort, { once: true });
      pool.queue.push(waiter);
    });
  }

  private makeRelease(providerId: string, callerId: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.decrementCallerCount(callerId);
      const pool = this.providerPools.get(providerId);
      if (!pool) return;
      const next = pool.queue.shift();
      if (next) {
        next.grant();
        return;
      }
      pool.active = Math.max(0, pool.active - 1);
      if (pool.active === 0 && pool.queue.length === 0) {
        this.providerPools.delete(providerId);
      }
    };
  }

  private decrementCallerCount(callerId: string): void {
    const next = (this.callerCounts.get(callerId) ?? 1) - 1;
    if (next <= 0) {
      this.callerCounts.delete(callerId);
    } else {
      this.callerCounts.set(callerId, next);
    }
  }

  private recheckBeforeDispatch(
    callerId: string,
    service: string,
    action: string,
    chain: readonly string[],
    deadlineAtMs: number,
    signal: AbortSignal
  ): ResolvedDispatchTarget {
    if (signal.aborted) {
      throw abortSignalToError(signal);
    }
    const remainingMs = Math.floor(deadlineAtMs - this.clock.now());
    if (remainingMs <= 0) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT,
        'service call deadline exceeded before dispatch',
        { reason: 'timeout' }
      );
    }
    const resolved = this.catalog.resolveCallTarget(callerId, service, action);
    if (!resolved.ok) {
      throw targetFailureToError(resolved, service, action);
    }
    this.assertChainAllowed(chain, resolved.providerId, service);
    const session = this.getSession(resolved.providerId);
    if (!session || !session.ready || session.closed) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `provider "${resolved.providerId}" session is not available`,
        { reason: 'provider_unavailable', service, providerId: resolved.providerId }
      );
    }
    return { providerId: resolved.providerId, action: resolved.action, session };
  }

  private async dispatchInvoke(
    target: ResolvedDispatchTarget,
    input: ParsedServiceCallInput,
    callerId: string,
    chain: readonly string[],
    deadlineAtMs: number,
    callerSignal: AbortSignal
  ): Promise<unknown> {
    const remainingMs = Math.floor(deadlineAtMs - this.clock.now());
    if (remainingMs <= 0) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT,
        'service call deadline exceeded before dispatch',
        { reason: 'timeout' }
      );
    }

    const callToken = crypto.randomBytes(24).toString('base64url');
    this.activeTokens.set(callToken, {
      token: callToken,
      pluginId: target.providerId,
      session: target.session,
      chain,
      deadlineAtMs,
    });

    const providerAbort = new AbortController();
    const onCallerAbort = (): void => {
      if (target.action.effect && isDisconnectAbort(callerSignal)) {
        // Side-effecting calls already dispatched continue so the ledger records the real outcome.
        return;
      }
      providerAbort.abort(callerSignal.reason);
    };
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let timedOut = false;
    const timeoutMarker = setTimeout(() => {
      timedOut = true;
    }, remainingMs);

    const invokeContext: ServiceCallContext = {
      caller: callerId,
      chain: [...chain],
      deadlineMs: remainingMs,
      callToken,
      ...(input.operationId !== undefined ? { operationId: input.operationId } : {}),
    };

    try {
      return await target.session.request(
        SERVICES_INVOKE_METHOD,
        {
          service: input.service,
          action: input.action,
          params: input.params,
          context: invokeContext,
        },
        {
          timeoutMs: remainingMs,
          signal: providerAbort.signal,
        }
      );
    } catch (err) {
      throw mapProviderInvokeError(err, {
        isEffect: target.action.effect,
        providerSession: target.session,
        providerAbort,
        timedOut,
        service: input.service,
        action: input.action,
        providerId: target.providerId,
        redact: this.redact,
      });
    } finally {
      clearTimeout(timeoutMarker);
      callerSignal.removeEventListener('abort', onCallerAbort);
      this.activeTokens.delete(callToken);
    }
  }

  private emitAudit(info: {
    readonly callerId: string;
    readonly providerId?: string;
    readonly service: string;
    readonly action: string;
    readonly outcome: string;
    readonly durationMs: number;
    readonly operationId?: string;
  }): void {
    if (!this.onAuditLog) return;
    try {
      this.onAuditLog(formatAuditLine(info));
    } catch {
      // Audit log failures must never disrupt service calls.
    }
  }
}

export function createServicesCallCapability(caller: PluginServiceCaller): PluginCapabilitySpec {
  return {
    name: SERVICES_CALL_CAPABILITY,
    methods: {
      [SERVICES_CALL_METHOD]: defineCapabilityMethod({
        paramsSchema: ServiceCallParamsSchema,
        handler: (parsed, context) =>
          caller.call(
            {
              service: parsed.service,
              action: parsed.action,
              params: parsed.params ?? {},
              ...(parsed.operationId !== undefined ? { operationId: parsed.operationId } : {}),
              ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
              ...(parsed.parent !== undefined ? { parent: parsed.parent } : {}),
            },
            context
          ),
      }),
    },
  };
}

export function registerServicesCallCapability(
  registry: PluginCapabilityRegistry,
  caller: PluginServiceCaller
): void {
  registry.register(createServicesCallCapability(caller));
}
