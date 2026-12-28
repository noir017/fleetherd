import { ERROR_CODES } from './constants.js';
import { ProtocolError } from './error.js';
import type { ServiceCallContext } from './services.js';

/** Capability name required to publish service events and revoke subscriptions. */
export const SERVICES_PROVIDE_CAPABILITY = 'services.provide' as const;

/** Capability name required to subscribe to events and fetch snapshots. */
export const EVENTS_SUBSCRIBE_CAPABILITY = 'events.subscribe' as const;

/** JSON-RPC method name for publishing a service event. */
export const SERVICES_PUBLISH_METHOD = 'services.publish' as const;

/** JSON-RPC method name sent by the gateway to authorize a subscription. */
export const SERVICES_AUTHORIZE_METHOD = 'services.authorize' as const;

/** JSON-RPC method name sent by the gateway to fetch a resource snapshot. */
export const SERVICES_SNAPSHOT_METHOD = 'services.snapshot' as const;

/** JSON-RPC method name for revoking matching service subscriptions. */
export const SERVICES_REVOKE_METHOD = 'services.revoke' as const;

/** A12 event subscription methods. */
export const EVENTS_SUBSCRIBE_METHOD = 'events.subscribe' as const;
export const EVENTS_UNSUBSCRIBE_METHOD = 'events.unsubscribe' as const;
export const EVENTS_SNAPSHOT_METHOD = 'events.snapshot' as const;
export const EVENTS_DELIVER_METHOD = 'events.deliver' as const;

/** Event source prefix for inter-plugin service events. */
export const SERVICE_EVENT_SOURCE_PREFIX = 'service:' as const;

/** Uniform non-leaking message for denied or missing resources. */
export const UNIFORM_ACCESS_DENIED_MESSAGE = 'access denied or resource unavailable' as const;

const DEFAULT_SEEN_EVENT_ID_LIMIT = 1000;

/** Formats the A12 event source name for a service ID. */
export function serviceEventSource(service: string): string {
  return `${SERVICE_EVENT_SOURCE_PREFIX}${service}`;
}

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

export interface ServiceAuthorizeRequest {
  readonly service: string;
  readonly event: string;
  readonly object: string;
  readonly context: ServiceCallContext;
}

export interface ServiceSnapshotRequest {
  readonly service: string;
  readonly object: string;
  readonly context: ServiceCallContext;
}

export interface ServiceEventHandlerContext extends ServiceCallContext {
  readonly signal: AbortSignal;
  readonly grantedCapabilities: readonly string[];
  readonly config: Readonly<Record<string, unknown>>;
  readonly dataDir?: string;
}

export type ServiceAuthorizeHandler = (
  req: ServiceAuthorizeRequest,
  context: ServiceEventHandlerContext
) => boolean | Promise<boolean>;

export type ServiceSnapshotHandler = (
  req: ServiceSnapshotRequest,
  context: ServiceEventHandlerContext
) => unknown | Promise<unknown>;

export interface EventGap {
  readonly after: string;
  readonly reason: string;
}

export interface EventSubscriptionEnded {
  readonly reason: string;
}

export interface PluginEvent {
  readonly id: string;
  readonly source: string;
  readonly object: string;
  readonly type: string;
  readonly at: string;
  readonly cursor: string;
  readonly data: unknown;
}

export interface EventsDeliverRequest {
  readonly subscriptionId: string;
  readonly events: readonly PluginEvent[];
  readonly gap?: EventGap;
  readonly ended?: EventSubscriptionEnded;
}

export interface ServiceEventSubscribeParams {
  readonly service: string;
  readonly object: string;
  readonly event?: string;
  readonly after?: string;
}

export interface ServiceEventSnapshot {
  readonly service: string;
  readonly object: string;
  readonly data: unknown;
  readonly cursor: string;
}

export interface ServiceEventSubscriber {
  readonly onEvent?: (event: PluginEvent) => void | Promise<void>;
  readonly onSnapshot?: (snapshot: ServiceEventSnapshot) => void | Promise<void>;
  readonly onEnded?: (reason: string) => void;
  readonly onError?: (err: unknown) => void;
}

export interface ServiceEventSubscription {
  readonly subscriptionId: string;
  cursor(): string;
  unsubscribe(): Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCallContext(raw: unknown, method: string): ServiceCallContext {
  if (!isPlainObject(raw)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, `invalid ${method} context`);
  }
  if (
    typeof raw.caller !== 'string' ||
    raw.caller.length === 0 ||
    !Array.isArray(raw.chain) ||
    !raw.chain.every((item): item is string => typeof item === 'string' && item.length > 0) ||
    typeof raw.deadlineMs !== 'number' ||
    !Number.isFinite(raw.deadlineMs) ||
    raw.deadlineMs <= 0 ||
    typeof raw.callToken !== 'string' ||
    raw.callToken.length === 0
  ) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, `invalid ${method} context`);
  }
  const operationId =
    typeof raw.operationId === 'string' && raw.operationId.length > 0 ? raw.operationId : undefined;
  return {
    caller: raw.caller,
    chain: [...raw.chain],
    deadlineMs: raw.deadlineMs,
    callToken: raw.callToken,
    ...(operationId !== undefined ? { operationId } : {}),
  };
}

export function buildServicePublishRequestParams(
  params: ServicePublishParams
): Record<string, unknown> {
  if (!params.service || !params.event || !params.object || !params.id) {
    throw new TypeError('service, event, object, and id must be non-empty strings');
  }
  return {
    service: params.service,
    event: params.event,
    object: params.object,
    id: params.id,
    data: params.data,
  };
}

export function parseServicePublishResult(raw: unknown): ServicePublishResult {
  if (
    !isPlainObject(raw) ||
    typeof raw.id !== 'string' ||
    typeof raw.cursor !== 'string' ||
    typeof raw.deduplicated !== 'boolean'
  ) {
    throw new TypeError('invalid services.publish result');
  }
  return { id: raw.id, cursor: raw.cursor, deduplicated: raw.deduplicated };
}

export function buildServiceRevokeRequestParams(
  params: ServiceRevokeParams
): Record<string, unknown> {
  if (!params.service) {
    throw new TypeError('service must be a non-empty string');
  }
  const out: Record<string, unknown> = { service: params.service };
  if (params.object !== undefined) out.object = params.object;
  if (params.caller !== undefined) out.caller = params.caller;
  return out;
}

export function parseServiceRevokeResult(raw: unknown): ServiceRevokeResult {
  if (!isPlainObject(raw) || typeof raw.revoked !== 'number' || !Number.isInteger(raw.revoked)) {
    throw new TypeError('invalid services.revoke result');
  }
  return { revoked: raw.revoked };
}

export function parseServiceAuthorizeRequest(raw: unknown): ServiceAuthorizeRequest {
  if (
    !isPlainObject(raw) ||
    typeof raw.service !== 'string' ||
    raw.service.length === 0 ||
    typeof raw.event !== 'string' ||
    raw.event.length === 0 ||
    typeof raw.object !== 'string' ||
    raw.object.length === 0
  ) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid services.authorize params');
  }
  return {
    service: raw.service,
    event: raw.event,
    object: raw.object,
    context: parseCallContext(raw.context, SERVICES_AUTHORIZE_METHOD),
  };
}

export function parseServiceSnapshotRequest(raw: unknown): ServiceSnapshotRequest {
  if (
    !isPlainObject(raw) ||
    typeof raw.service !== 'string' ||
    raw.service.length === 0 ||
    typeof raw.object !== 'string' ||
    raw.object.length === 0
  ) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid services.snapshot params');
  }
  return {
    service: raw.service,
    object: raw.object,
    context: parseCallContext(raw.context, SERVICES_SNAPSHOT_METHOD),
  };
}

function parsePluginEvent(raw: unknown): PluginEvent {
  if (
    !isPlainObject(raw) ||
    typeof raw.id !== 'string' ||
    typeof raw.source !== 'string' ||
    typeof raw.object !== 'string' ||
    typeof raw.type !== 'string' ||
    typeof raw.at !== 'string' ||
    typeof raw.cursor !== 'string'
  ) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid plugin event in events.deliver');
  }
  return {
    id: raw.id,
    source: raw.source,
    object: raw.object,
    type: raw.type,
    at: raw.at,
    cursor: raw.cursor,
    data: raw.data,
  };
}

export function parseEventsDeliverRequest(raw: unknown): EventsDeliverRequest {
  if (
    !isPlainObject(raw) ||
    typeof raw.subscriptionId !== 'string' ||
    raw.subscriptionId.length === 0 ||
    !Array.isArray(raw.events)
  ) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid events.deliver params');
  }
  let gap: EventGap | undefined;
  if (raw.gap !== undefined) {
    if (!isPlainObject(raw.gap) || typeof raw.gap.after !== 'string' || typeof raw.gap.reason !== 'string') {
      throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid gap in events.deliver');
    }
    gap = { after: raw.gap.after, reason: raw.gap.reason };
  }
  let ended: EventSubscriptionEnded | undefined;
  if (raw.ended !== undefined) {
    if (!isPlainObject(raw.ended) || typeof raw.ended.reason !== 'string') {
      throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid ended in events.deliver');
    }
    ended = { reason: raw.ended.reason };
  }
  return {
    subscriptionId: raw.subscriptionId,
    events: raw.events.map(parsePluginEvent),
    ...(gap !== undefined ? { gap } : {}),
    ...(ended !== undefined ? { ended } : {}),
  };
}

function parseCursorParts(cursor: string): { readonly gen: string; readonly seq: number } | undefined {
  const idx = cursor.lastIndexOf(':');
  if (idx <= 0 || idx === cursor.length - 1) return undefined;
  const seq = Number(cursor.slice(idx + 1));
  if (!Number.isSafeInteger(seq) || seq < 0) return undefined;
  return { gen: cursor.slice(0, idx), seq };
}

function isCursorNewer(eventCursor: string, snapshotCursor: string): boolean {
  const ev = parseCursorParts(eventCursor);
  const snap = parseCursorParts(snapshotCursor);
  if (ev && snap && ev.gen === snap.gen) {
    return ev.seq > snap.seq;
  }
  return true;
}

export class ManagedServiceEventSubscription implements ServiceEventSubscription {
  readonly subscriptionId: string;
  private readonly service: string;
  private readonly source: string;
  private readonly object: string;
  private readonly callbacks: ServiceEventSubscriber;
  private readonly fetchSnapshot: (source: string, object: string) => Promise<{ data: unknown; cursor: string }>;
  private readonly doUnsubscribe: (subscriptionId: string) => Promise<void>;

  private currentCursor: string;
  private closed = false;
  private recovering = false;
  private buffered: PluginEvent[] = [];
  private readonly seenIds = new Set<string>();
  private readonly seenOrder: string[] = [];

  constructor(opts: {
    readonly subscriptionId: string;
    readonly service: string;
    readonly source: string;
    readonly object: string;
    readonly initialCursor: string;
    readonly callbacks: ServiceEventSubscriber;
    readonly fetchSnapshot: (source: string, object: string) => Promise<{ data: unknown; cursor: string }>;
    readonly doUnsubscribe: (subscriptionId: string) => Promise<void>;
  }) {
    this.subscriptionId = opts.subscriptionId;
    this.service = opts.service;
    this.source = opts.source;
    this.object = opts.object;
    this.currentCursor = opts.initialCursor;
    this.callbacks = opts.callbacks;
    this.fetchSnapshot = opts.fetchSnapshot;
    this.doUnsubscribe = opts.doUnsubscribe;
  }

  cursor(): string {
    return this.currentCursor;
  }

  async unsubscribe(): Promise<void> {
    this.closed = true;
    this.buffered = [];
    await this.doUnsubscribe(this.subscriptionId);
  }

  async handleDeliver(req: EventsDeliverRequest): Promise<void> {
    if (req.ended !== undefined) {
      const wasClosed = this.closed;
      this.closed = true;
      this.buffered = [];
      if (!wasClosed) {
        this.callbacks.onEnded?.(req.ended.reason);
      }
      return;
    }
    if (this.closed) return;

    if (req.gap !== undefined) {
      if (req.events.length > 0) {
        this.buffered.push(...req.events);
      }
      if (!this.recovering) {
        this.recovering = true;
        void this.runGapRecovery();
      }
      return;
    }

    if (this.recovering) {
      if (req.events.length > 0) {
        this.buffered.push(...req.events);
      }
      return;
    }

    await this.emitEvents(req.events);
  }

  private markSeen(id: string): boolean {
    if (this.seenIds.has(id)) return false;
    if (this.seenOrder.length >= DEFAULT_SEEN_EVENT_ID_LIMIT) {
      const oldest = this.seenOrder.shift();
      if (oldest !== undefined) {
        this.seenIds.delete(oldest);
      }
    }
    this.seenOrder.push(id);
    this.seenIds.add(id);
    return true;
  }

  private async emitEvents(events: readonly PluginEvent[]): Promise<void> {
    for (const ev of events) {
      if (this.closed) return;
      if (!this.markSeen(ev.id)) continue;
      if (this.callbacks.onEvent) {
        await this.callbacks.onEvent(ev);
      }
      this.currentCursor = ev.cursor;
    }
  }

  private async runGapRecovery(): Promise<void> {
    let snap: { data: unknown; cursor: string };
    try {
      snap = await this.fetchSnapshot(this.source, this.object);
    } catch (err) {
      this.recovering = false;
      this.buffered = [];
      if (!this.closed) {
        this.callbacks.onError?.(err);
      }
      return;
    }

    if (this.closed) {
      this.recovering = false;
      this.buffered = [];
      return;
    }

    this.currentCursor = snap.cursor;
    if (this.callbacks.onSnapshot) {
      try {
        await this.callbacks.onSnapshot({
          service: this.service,
          object: this.object,
          data: snap.data,
          cursor: snap.cursor,
        });
      } catch (err) {
        this.callbacks.onError?.(err);
      }
    }

    while (!this.closed && this.buffered.length > 0) {
      const batch = this.buffered;
      this.buffered = [];
      const newer = batch.filter((ev) => isCursorNewer(ev.cursor, snap.cursor));
      try {
        await this.emitEvents(newer);
      } catch (err) {
        this.callbacks.onError?.(err);
      }
    }
    this.recovering = false;
  }
}
