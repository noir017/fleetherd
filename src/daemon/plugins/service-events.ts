import crypto from 'node:crypto';
import { z } from 'zod';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import type {
  PluginEventBus,
  PluginEventSession,
  PluginEventSubscriptionInfo,
  PluginServiceEventBridge,
  SnapshotEventsResult,
  SubscribeEventsParams,
  SubscribeEventsResult,
} from './events.js';
import { PROTOCOL_ERROR_CODES, PROTOCOL_TIMEOUTS_MS } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { ServiceCallContext } from './service-calls.js';
import type { PluginSession } from './session.js';
import {
  formatMissingProviderReason,
  formatProviderUnavailableReason,
  formatVersionMismatchReason,
  type PluginServiceCatalog,
  type ServiceEventPublishResolution,
  type ServiceEventSubscribeResolution,
} from './services.js';

export const SERVICES_PROVIDE_CAPABILITY = 'services.provide' as const;
export const SERVICES_PUBLISH_METHOD = 'services.publish' as const;
export const SERVICES_AUTHORIZE_METHOD = 'services.authorize' as const;
export const SERVICES_SNAPSHOT_METHOD = 'services.snapshot' as const;
export const SERVICES_REVOKE_METHOD = 'services.revoke' as const;
export const SERVICE_EVENT_SOURCE_PREFIX = 'service:' as const;

export const DEFAULT_SERVICE_EVENT_DEDUP_SIZE = 1000;
export const DEFAULT_SERVICE_EVENT_TIMEOUT_MS = PROTOCOL_TIMEOUTS_MS.defaultRequest;
export const UNIFORM_ACCESS_DENIED_MESSAGE = 'access denied or resource unavailable';

const MAX_EVENT_ID_BYTES = 128;

export interface ServicePublishParams {
  readonly service: string;
  readonly event: string;
  readonly object: string;
  readonly id: string;
  readonly data: unknown;
}

export interface ServicePublishResult {
  readonly id: string;
  readonly cursor: string;
  readonly deduplicated: boolean;
}

export interface ServiceRevokeParams {
  readonly service: string;
  readonly object?: string;
  readonly caller?: string;
}

export interface ServiceRevokeResult {
  readonly revoked: number;
}

export interface PluginServiceEventsOptions {
  readonly catalog: PluginServiceCatalog;
  readonly eventBus: PluginEventBus;
  readonly getSession: (pluginId: string) => PluginSession | undefined;
  readonly maxDedupIds?: number;
  readonly requestTimeoutMs?: number;
  readonly onLog?: (message: string) => void;
}

interface InFlightCheck {
  readonly service: string;
  readonly object: string;
  readonly caller: string;
  revoked: boolean;
}

export function serviceEventSource(serviceId: string): string {
  return `${SERVICE_EVENT_SOURCE_PREFIX}${serviceId}`;
}

export function parseServiceEventSource(source: string): string | undefined {
  if (!source.startsWith(SERVICE_EVENT_SOURCE_PREFIX)) return undefined;
  const serviceId = source.slice(SERVICE_EVENT_SOURCE_PREFIX.length);
  return serviceId.length > 0 ? serviceId : undefined;
}

export function createUniformDeniedError(): PluginRpcError {
  return new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, UNIFORM_ACCESS_DENIED_MESSAGE);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildGatewayContext(callerId: string, deadlineMs: number): ServiceCallContext {
  return {
    caller: callerId,
    chain: [callerId],
    deadlineMs,
    callToken: crypto.randomBytes(16).toString('hex'),
  };
}

function publishFailureToError(
  failure: Extract<ServiceEventPublishResolution, { readonly ok: false }>,
  service: string,
  event: string
): PluginRpcError {
  switch (failure.kind) {
    case 'provider_not_enabled':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'provider plugin is not enabled',
        { reason: 'provider_disabled', service, event }
      );
    case 'service_not_provided':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `service "${service}" is not provided by this plugin`,
        { reason: 'service_not_provided', service, event }
      );
    case 'event_not_declared':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `event "${event}" on service "${service}" is not declared in provider manifest`,
        { reason: 'event_not_declared', service, event }
      );
    default: {
      const _exhaustive: never = failure;
      return _exhaustive;
    }
  }
}

function subscribeFailureToError(
  failure: Extract<ServiceEventSubscribeResolution, { readonly ok: false }>,
  service: string,
  event?: string
): PluginRpcError {
  switch (failure.kind) {
    case 'caller_not_enabled':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'subscriber plugin is not enabled',
        { reason: 'caller_disabled', service }
      );
    case 'service_not_declared':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `service "${service}" is not declared in subscriber manifest services.uses`,
        { reason: 'service_not_declared', service }
      );
    case 'event_not_declared':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        event !== undefined
          ? `event "${event}" on service "${service}" is not declared in subscriber manifest services.uses`
          : `service "${service}" has no events declared in subscriber manifest services.uses`,
        { reason: 'event_not_declared', service, ...(event !== undefined ? { event } : {}) }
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
    case 'event_unavailable':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `provider "${failure.providerId}" does not declare requested event on service "${service}"`,
        { reason: 'event_unavailable', service, providerId: failure.providerId }
      );
    case 'provider_disabled':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        formatProviderUnavailableReason(failure.providerId, failure.runtime),
        { reason: 'provider_disabled', service, providerId: failure.providerId }
      );
    case 'provider_unavailable':
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        formatProviderUnavailableReason(failure.providerId, failure.runtime),
        { reason: 'provider_unavailable', service, providerId: failure.providerId }
      );
    default: {
      const _exhaustive: never = failure;
      return _exhaustive;
    }
  }
}

function isCallerIneligibleFailure(
  res: ServiceEventSubscribeResolution
): boolean {
  return (
    !res.ok &&
    (res.kind === 'caller_not_enabled' ||
      res.kind === 'service_not_declared' ||
      res.kind === 'event_not_declared')
  );
}

function dedupKey(service: string, object: string): string {
  return `${service}\0${object}`;
}

export class PluginServiceEvents implements PluginServiceEventBridge {
  private readonly catalog: PluginServiceCatalog;
  private readonly eventBus: PluginEventBus;
  private readonly getSession: (pluginId: string) => PluginSession | undefined;
  private readonly maxDedupIds: number;
  private readonly requestTimeoutMs: number;
  private readonly onLog: ((message: string) => void) | undefined;

  private readonly dedupByObject = new Map<string, Map<string, string>>();
  private readonly inFlightChecks = new Set<InFlightCheck>();

  constructor(options: PluginServiceEventsOptions) {
    this.catalog = options.catalog;
    this.eventBus = options.eventBus;
    this.getSession = options.getSession;
    this.maxDedupIds = options.maxDedupIds ?? DEFAULT_SERVICE_EVENT_DEDUP_SIZE;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_SERVICE_EVENT_TIMEOUT_MS;
    this.onLog = options.onLog;
    this.eventBus.attachServiceEventBridge(this);
  }

  handlesSource(source: string): boolean {
    return source.startsWith(SERVICE_EVENT_SOURCE_PREFIX);
  }

  publish(providerId: string, params: ServicePublishParams): ServicePublishResult {
    const resolved = this.catalog.resolveEventPublishTarget(providerId, params.service, params.event);
    if (!resolved.ok) {
      throw publishFailureToError(resolved, params.service, params.event);
    }

    const key = dedupKey(params.service, params.object);
    let seen = this.dedupByObject.get(key);
    const existingCursor = seen?.get(params.id);
    if (existingCursor !== undefined) {
      return { id: params.id, cursor: existingCursor, deduplicated: true };
    }

    const source = this.ensureServiceBusSource(params.service);
    const published = this.eventBus.publish({
      source,
      object: params.object,
      type: params.event,
      id: params.id,
      data: params.data,
    });

    if (!seen) {
      seen = new Map<string, string>();
      this.dedupByObject.set(key, seen);
    }
    if (seen.size >= this.maxDedupIds) {
      const oldestKey = seen.keys().next().value;
      if (oldestKey !== undefined) {
        seen.delete(oldestKey);
      }
    }
    seen.set(params.id, published.cursor);
    return { id: params.id, cursor: published.cursor, deduplicated: false };
  }

  revoke(providerId: string, params: ServiceRevokeParams): ServiceRevokeResult {
    if (!this.catalog.isServiceOwner(providerId, params.service)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `service "${params.service}" is not provided by this plugin`,
        { reason: 'service_not_provided', service: params.service }
      );
    }

    for (const check of this.inFlightChecks) {
      if (check.service !== params.service) continue;
      if (params.object !== undefined && check.object !== params.object) continue;
      if (params.caller !== undefined && check.caller !== params.caller) continue;
      check.revoked = true;
    }

    const source = serviceEventSource(params.service);
    const revoked = this.eventBus.terminateSubscriptions((sub) => {
      if (sub.source !== source) return false;
      if (params.object !== undefined && sub.object !== params.object) return false;
      if (params.caller !== undefined && sub.pluginId !== params.caller) return false;
      return true;
    }, 'revoked');

    return { revoked };
  }

  async subscribe(
    session: PluginEventSession,
    params: SubscribeEventsParams
  ): Promise<SubscribeEventsResult> {
    const serviceId = parseServiceEventSource(params.source);
    if (!serviceId) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `invalid service event source: ${params.source}`,
        { reason: 'invalid_source' }
      );
    }
    if (!params.object) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'object is required when subscribing to a service event source',
        { reason: 'object_required' }
      );
    }

    const callerId = session.pluginId;
    const target = this.catalog.resolveEventSubscribeTarget(callerId, serviceId, params.event);
    if (!target.ok) {
      throw subscribeFailureToError(target, serviceId, params.event);
    }

    const providerSession = this.requireProviderSession(target.providerId, serviceId);
    const allowed = await this.authorizeWithProvider(providerSession, {
      service: serviceId,
      event: params.event ?? '*',
      object: params.object,
      callerId,
    });
    if (!allowed) {
      throw createUniformDeniedError();
    }
    if (session.closed) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED, 'session is closed');
    }

    const recheck = this.catalog.resolveEventSubscribeTarget(callerId, serviceId, params.event);
    if (!recheck.ok) {
      throw subscribeFailureToError(recheck, serviceId, params.event);
    }

    this.ensureServiceBusSource(serviceId);
    return this.eventBus.subscribe(session, params);
  }

  async snapshot(
    source: string,
    object: string,
    pluginId: string
  ): Promise<SnapshotEventsResult> {
    const serviceId = parseServiceEventSource(source);
    if (!serviceId) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `invalid service event source: ${source}`,
        { reason: 'invalid_source' }
      );
    }

    const target = this.catalog.resolveEventSubscribeTarget(pluginId, serviceId);
    if (!target.ok) {
      throw subscribeFailureToError(target, serviceId);
    }

    const providerSession = this.requireProviderSession(target.providerId, serviceId);
    // Capture cursor before awaiting provider snapshot so concurrent publishes are never missed.
    const cursor = this.eventBus.getCursor(source, object);
    const check: InFlightCheck = { service: serviceId, object, caller: pluginId, revoked: false };
    this.inFlightChecks.add(check);

    try {
      const result = await providerSession.request(
        SERVICES_SNAPSHOT_METHOD,
        {
          service: serviceId,
          object,
          context: buildGatewayContext(pluginId, this.requestTimeoutMs),
        },
        { timeoutMs: this.requestTimeoutMs }
      );
      if (check.revoked || !isPlainObject(result) || !Object.hasOwn(result, 'data') || result.data === undefined) {
        throw createUniformDeniedError();
      }
      return { data: result.data, cursor };
    } catch (err) {
      if (err instanceof PluginRpcError && err.message === UNIFORM_ACCESS_DENIED_MESSAGE) {
        throw err;
      }
      throw createUniformDeniedError();
    } finally {
      this.inFlightChecks.delete(check);
    }
  }

  handleProviderUnavailable(providerId: string): number {
    const sources = new Set(
      this.catalog.servicesProvidedBy(providerId).map((id) => serviceEventSource(id))
    );
    if (sources.size === 0) return 0;
    return this.eventBus.pauseSubscriptions((sub) => sources.has(sub.source));
  }

  async handleProviderAvailable(providerId: string): Promise<void> {
    const providerSession = this.getSession(providerId);
    if (!providerSession || providerSession.closed) return;

    const services = new Set(this.catalog.servicesProvidedBy(providerId));
    if (services.size === 0) return;

    const paused = this.eventBus.listSubscriptions((sub) => {
      if (!sub.paused) return false;
      const svc = parseServiceEventSource(sub.source);
      return svc !== undefined && services.has(svc);
    });

    await Promise.all(
      paused.map((sub) => this.reauthorizePausedSubscription(providerSession, sub))
    );
  }

  handleCatalogSync(): void {
    this.eventBus.terminateSubscriptions((sub) => {
      const serviceId = parseServiceEventSource(sub.source);
      if (!serviceId) return false;
      const res = this.catalog.resolveEventSubscribeTarget(sub.pluginId, serviceId, sub.event);
      return isCallerIneligibleFailure(res);
    }, 'disabled');

    this.eventBus.pauseSubscriptions((sub) => {
      const serviceId = parseServiceEventSource(sub.source);
      if (!serviceId) return false;
      const res = this.catalog.resolveEventSubscribeTarget(sub.pluginId, serviceId, sub.event);
      return !res.ok && !isCallerIneligibleFailure(res);
    });
  }

  private async reauthorizePausedSubscription(
    providerSession: PluginSession,
    sub: PluginEventSubscriptionInfo
  ): Promise<void> {
    const serviceId = parseServiceEventSource(sub.source);
    if (!serviceId || !sub.object) return;

    const target = this.catalog.resolveEventSubscribeTarget(sub.pluginId, serviceId, sub.event);
    if (!target.ok) {
      if (isCallerIneligibleFailure(target)) {
        this.eventBus.terminateSubscriptions(
          (entry) => entry.subscriptionId === sub.subscriptionId,
          'disabled'
        );
      }
      return;
    }

    const allowed = await this.authorizeWithProvider(providerSession, {
      service: serviceId,
      event: sub.event ?? '*',
      object: sub.object,
      callerId: sub.pluginId,
    });
    if (allowed) {
      this.eventBus.resumeSubscriptionWithGap(sub.subscriptionId, 'provider_restarted');
      return;
    }
    this.eventBus.terminateSubscriptions(
      (entry) => entry.subscriptionId === sub.subscriptionId,
      'revoked'
    );
  }

  private async authorizeWithProvider(
    providerSession: PluginSession,
    req: {
      readonly service: string;
      readonly event: string;
      readonly object: string;
      readonly callerId: string;
    }
  ): Promise<boolean> {
    if (providerSession.closed) return false;
    const check: InFlightCheck = {
      service: req.service,
      object: req.object,
      caller: req.callerId,
      revoked: false,
    };
    this.inFlightChecks.add(check);
    try {
      const result = await providerSession.request(
        SERVICES_AUTHORIZE_METHOD,
        {
          service: req.service,
          event: req.event,
          object: req.object,
          context: buildGatewayContext(req.callerId, this.requestTimeoutMs),
        },
        { timeoutMs: this.requestTimeoutMs }
      );
      if (check.revoked) return false;
      return isPlainObject(result) && result.allow === true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.safeLog(`[plugin:service-events] authorize rejected for ${req.service}: ${detail}`);
      return false;
    } finally {
      this.inFlightChecks.delete(check);
    }
  }

  private requireProviderSession(providerId: string, serviceId: string): PluginSession {
    const session = this.getSession(providerId);
    if (!session || session.closed) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `provider "${providerId}" is not ready`,
        { reason: 'provider_unavailable', service: serviceId, providerId }
      );
    }
    return session;
  }

  private ensureServiceBusSource(serviceId: string): string {
    const source = serviceEventSource(serviceId);
    this.eventBus.ensureSource({
      name: source,
      perObjectCursor: true,
      canReceive: (pluginId, event) =>
        this.catalog.canReceiveServiceEvent(pluginId, serviceId, event.type),
      snapshot: () => {
        throw createUniformDeniedError();
      },
    });
    return source;
  }

  private safeLog(message: string): void {
    if (!this.onLog) return;
    try {
      this.onLog(message);
    } catch {
      // Log callback errors must never break service event operations.
    }
  }
}

const ServicePublishParamsSchema = z
  .object({
    service: z.string().min(1),
    event: z.string().min(1),
    object: z.string().min(1),
    id: z
      .string()
      .min(1)
      .refine(
        (s) => Buffer.byteLength(s, 'utf8') <= MAX_EVENT_ID_BYTES,
        `id must be at most ${MAX_EVENT_ID_BYTES} UTF-8 bytes`
      ),
    data: z.unknown(),
  })
  .passthrough();

const ServiceRevokeParamsSchema = z
  .object({
    service: z.string().min(1),
    object: z.string().min(1).optional(),
    caller: z.string().min(1).optional(),
  })
  .passthrough();

export function createServicesProvideCapability(
  serviceEvents: PluginServiceEvents
): PluginCapabilitySpec {
  return {
    name: SERVICES_PROVIDE_CAPABILITY,
    methods: {
      [SERVICES_PUBLISH_METHOD]: defineCapabilityMethod({
        paramsSchema: ServicePublishParamsSchema,
        handler: ({ service, event, object, id, data }, context) =>
          serviceEvents.publish(context.pluginId, { service, event, object, id, data }),
      }),
      [SERVICES_REVOKE_METHOD]: defineCapabilityMethod({
        paramsSchema: ServiceRevokeParamsSchema,
        handler: ({ service, object, caller }, context) =>
          serviceEvents.revoke(context.pluginId, {
            service,
            ...(object !== undefined ? { object } : {}),
            ...(caller !== undefined ? { caller } : {}),
          }),
      }),
    },
  };
}

export function registerServicesProvideCapability(
  registry: PluginCapabilityRegistry,
  serviceEvents: PluginServiceEvents
): void {
  registry.register(createServicesProvideCapability(serviceEvents));
}
