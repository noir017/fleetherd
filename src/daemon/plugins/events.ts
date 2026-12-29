import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import { FrameWriteError } from './frames.js';
import { MAX_FRAME_BYTES, PROTOCOL_ERROR_CODES, PROTOCOL_TIMEOUTS_MS } from './protocol.js';
import { PluginRpcError, type PluginRpcRequestOptions } from './rpc.js';
import type { PluginSessionRequestContext } from './session.js';

export const EVENTS_SUBSCRIBE_CAPABILITY = 'events.subscribe' as const;

export const EVENTS_METHODS = {
  subscribe: 'events.subscribe',
  unsubscribe: 'events.unsubscribe',
  snapshot: 'events.snapshot',
  deliver: 'events.deliver',
} as const;

export const DEFAULT_EVENT_BUFFER_SIZE = 1000;
export const DEFAULT_EVENT_BATCH_SIZE = 50;
export const DEFAULT_PLUGIN_QUEUE_MAX_EVENTS = 256;
export const DEFAULT_PLUGIN_QUEUE_MAX_BYTES = 1 << 20; // 1 MiB
export const DEFAULT_EVENT_DELIVER_TIMEOUT_MS = PROTOCOL_TIMEOUTS_MS.defaultRequest; // 30s
export const DEFAULT_EVENT_DELIVER_MAX_RETRIES = 3;

const CURSOR_SEQ_RE = /^(0|[1-9]\d*)$/;
const SOURCE_NAME_RE = /^[^\s]{1,128}$/;
const FAST_FRAME_HEADROOM_BYTES = 512;

export type EventGapReason =
  | 'queue_overflow'
  | 'cursor_expired'
  | 'generation_mismatch'
  | 'invalid_cursor'
  | 'oversized_event'
  | 'delivery_failed'
  | 'provider_restarted';

export interface EventGap {
  readonly after: string;
  readonly reason: EventGapReason;
}

export interface EventSubscriptionEnded {
  readonly reason: 'revoked' | 'disabled';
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

export interface PublishPluginEventInput {
  readonly source: string;
  readonly object: string;
  readonly type: string;
  readonly data: unknown;
  readonly at?: string;
  readonly id?: string;
}

export interface PluginEventSnapshotContext {
  readonly pluginId: string;
}

export interface PluginEventSourceSpec {
  readonly name: string;
  readonly snapshot: (
    object: string,
    context?: PluginEventSnapshotContext
  ) => unknown | Promise<unknown>;
  readonly bufferSize?: number;
  /** Optional per-plugin visibility filter applied to live delivery and cursor catch-up replay. */
  readonly canReceive?: (pluginId: string, event: PluginEvent) => boolean;
  /** When true, each object gets an independent cursor sequence and ring buffer. */
  readonly perObjectCursor?: boolean;
  /** Optional hook notified asynchronously after a plugin registers a new subscription on this source. */
  readonly onSubscribed?: (pluginId: string) => void;
}

export interface PluginServiceEventBridge {
  handlesSource(source: string): boolean;
  subscribe(
    session: PluginEventSession,
    params: SubscribeEventsParams
  ): Promise<SubscribeEventsResult>;
  snapshot(
    source: string,
    object: string,
    pluginId: string
  ): Promise<SnapshotEventsResult>;
}

export interface PluginEventSubscriptionInfo {
  readonly subscriptionId: string;
  readonly pluginId: string;
  readonly source: string;
  readonly object: string | undefined;
  readonly event: string | undefined;
  readonly paused: boolean;
  readonly lastAckedCursor: string;
}

export interface PluginEventSession {
  readonly pluginId: string;
  readonly closed: boolean;
  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: PluginRpcRequestOptions
  ): Promise<TResult>;
  onClosed?(cleanup: () => void): () => void;
}

export interface PluginEventBusClock {
  now(): number;
}

export interface PluginEventBusOptions {
  readonly generation?: string;
  readonly clock?: PluginEventBusClock;
  readonly maxBufferSize?: number;
  readonly maxBatchSize?: number;
  readonly maxQueueEvents?: number;
  readonly maxQueueBytes?: number;
  readonly maxFrameBytes?: number;
  readonly deliverTimeoutMs?: number;
  readonly maxDeliverRetries?: number;
  readonly onLog?: (message: string) => void;
}

export interface SubscribeEventsParams {
  readonly source: string;
  readonly object?: string;
  readonly event?: string;
  readonly after?: string;
}

export interface SubscribeEventsResult {
  readonly subscriptionId: string;
  readonly cursor: string;
}

export interface UnsubscribeEventsResult {
  readonly removed: boolean;
}

export interface SnapshotEventsResult {
  readonly data: unknown;
  readonly cursor: string;
}

export interface PluginEventQueueStats {
  readonly subscriptions: number;
  readonly queuedEvents: number;
  readonly queuedBytes: number;
  readonly hasInFlight: boolean;
}

interface BufferedEvent {
  readonly seq: number;
  readonly event: PluginEvent;
  readonly bytes: number;
}

interface QueuedEvent {
  readonly event: PluginEvent;
  readonly bytes: number;
}

interface PendingEndedNotice {
  readonly subscriptionId: string;
  readonly ended: EventSubscriptionEnded;
}

type InFlightBatch =
  | {
      readonly kind: 'events';
      readonly sub: SubscriptionState;
      readonly events: readonly PluginEvent[];
      readonly gap: EventGap | undefined;
      retries: number;
    }
  | {
      readonly kind: 'ended';
      readonly subscriptionId: string;
      readonly ended: EventSubscriptionEnded;
    };

interface SubscriptionState {
  readonly id: string;
  readonly sourceName: string;
  readonly object: string | undefined;
  readonly eventFilter: string | undefined;
  readonly targetKey: string;
  readonly pluginState: PluginDeliveryState;
  lastAckedCursor: string;
  queue: QueuedEvent[];
  queueBytes: number;
  pendingGap: EventGap | undefined;
  paused: boolean;
  removed: boolean;
}

interface PluginDeliveryState {
  readonly session: PluginEventSession;
  readonly subscriptions: Map<string, SubscriptionState>;
  readonly byTarget: Map<string, SubscriptionState>;
  totalQueuedEvents: number;
  totalQueuedBytes: number;
  pendingEnded: PendingEndedNotice[];
  inFlight: InFlightBatch | undefined;
  flushScheduled: boolean;
  roundRobinIndex: number;
  closed: boolean;
  unsubscribeClose: (() => void) | undefined;
}

interface EventStreamState {
  seq: number;
  readonly buffer: EventRingBuffer;
}

interface RegisteredSource {
  readonly name: string;
  readonly snapshot: (
    object: string,
    context?: PluginEventSnapshotContext
  ) => unknown | Promise<unknown>;
  readonly canReceive: ((pluginId: string, event: PluginEvent) => boolean) | undefined;
  readonly perObjectCursor: boolean;
  readonly onSubscribed: ((pluginId: string) => void) | undefined;
  readonly bufferSize: number;
  readonly buffer: EventRingBuffer;
  readonly objectStreams: Map<string, EventStreamState>;
  readonly subscribers: Set<SubscriptionState>;
  seq: number;
}

const DEFAULT_CLOCK: PluginEventBusClock = {
  now: () => Date.now(),
};

class EventRingBuffer {
  private readonly capacity: number;
  private readonly items: (BufferedEvent | undefined)[];
  private head = 0;
  private count = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.items = new Array<BufferedEvent | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  oldestSeq(): number | undefined {
    if (this.count === 0) return undefined;
    return this.items[this.head]?.seq;
  }

  push(entry: BufferedEvent): void {
    if (this.capacity <= 0) return;
    if (this.count < this.capacity) {
      this.items[(this.head + this.count) % this.capacity] = entry;
      this.count += 1;
      return;
    }
    this.items[this.head] = entry;
    this.head = (this.head + 1) % this.capacity;
  }

  collectAfter(afterSeq: number, objectFilter: string | undefined): BufferedEvent[] {
    const out: BufferedEvent[] = [];
    for (let i = 0; i < this.count; i += 1) {
      const entry = this.items[(this.head + i) % this.capacity];
      if (!entry || entry.seq <= afterSeq) continue;
      if (objectFilter !== undefined && entry.event.object !== objectFilter) continue;
      out.push(entry);
    }
    return out;
  }
}

function formatCursor(generation: string, seq: number): string {
  return `${generation}:${seq}`;
}

function parseCursor(cursor: string): { readonly generation: string; readonly seq: number } | undefined {
  const colon = cursor.lastIndexOf(':');
  if (colon <= 0 || colon === cursor.length - 1) return undefined;
  const generation = cursor.slice(0, colon);
  const seqText = cursor.slice(colon + 1);
  if (!CURSOR_SEQ_RE.test(seqText)) return undefined;
  const seq = Number(seqText);
  if (!Number.isSafeInteger(seq) || seq < 0) return undefined;
  return { generation, seq };
}

function makeTargetKey(
  source: string,
  object: string | undefined,
  eventFilter?: string
): string {
  const base = object === undefined ? `${source}\0*` : `${source}\0=${object}`;
  return eventFilter === undefined ? base : `${base}\0e=${eventFilter}`;
}

function getStreamForRead(src: RegisteredSource, object: string | undefined): EventStreamState | undefined {
  if (!src.perObjectCursor) {
    return src;
  }
  if (object === undefined) return undefined;
  return src.objectStreams.get(object);
}

function getOrCreateStream(src: RegisteredSource, object: string): EventStreamState {
  if (!src.perObjectCursor) {
    return src;
  }
  let stream = src.objectStreams.get(object);
  if (!stream) {
    stream = { seq: 0, buffer: new EventRingBuffer(src.bufferSize) };
    src.objectStreams.set(object, stream);
  }
  return stream;
}

function isRuntimeGapReason(reason: EventGapReason): boolean {
  return reason === 'queue_overflow' || reason === 'oversized_event' || reason === 'delivery_failed';
}

function estimateDeliverFrameBytes(
  subscriptionId: string,
  events: readonly PluginEvent[],
  gap: EventGap | undefined
): number {
  const params: Record<string, unknown> = { subscriptionId, events };
  if (gap !== undefined) {
    params.gap = gap;
  }
  const frame = {
    jsonrpc: '2.0',
    id: Number.MAX_SAFE_INTEGER,
    method: EVENTS_METHODS.deliver,
    params,
  };
  return Buffer.byteLength(JSON.stringify(frame), 'utf8');
}

function assertPositiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export class PluginEventBus {
  readonly generation: string;

  private readonly clock: PluginEventBusClock;
  private readonly defaultBufferSize: number;
  private readonly maxBatchSize: number;
  private readonly maxQueueEvents: number;
  private readonly maxQueueBytes: number;
  private readonly maxFrameBytes: number;
  private readonly deliverTimeoutMs: number;
  private readonly maxDeliverRetries: number;
  private readonly onLog: ((message: string) => void) | undefined;

  private readonly sources = new Map<string, RegisteredSource>();
  private readonly sessions = new Map<PluginEventSession, PluginDeliveryState>();
  private serviceBridge: PluginServiceEventBridge | undefined;
  private nextEventSeq = 1;
  private nextSubscriptionSeq = 1;

  constructor(options: PluginEventBusOptions = {}) {
    const gen = options.generation ?? randomBytes(6).toString('hex');
    if (gen.length === 0 || gen.includes(':')) {
      throw new Error('event bus generation must be a non-empty string without ":"');
    }
    this.generation = gen;
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.defaultBufferSize = assertPositiveInt(
      'maxBufferSize',
      options.maxBufferSize ?? DEFAULT_EVENT_BUFFER_SIZE
    );
    this.maxBatchSize = assertPositiveInt(
      'maxBatchSize',
      options.maxBatchSize ?? DEFAULT_EVENT_BATCH_SIZE
    );
    this.maxQueueEvents = assertPositiveInt(
      'maxQueueEvents',
      options.maxQueueEvents ?? DEFAULT_PLUGIN_QUEUE_MAX_EVENTS
    );
    this.maxQueueBytes = assertPositiveInt(
      'maxQueueBytes',
      options.maxQueueBytes ?? DEFAULT_PLUGIN_QUEUE_MAX_BYTES
    );
    this.maxFrameBytes = assertPositiveInt(
      'maxFrameBytes',
      options.maxFrameBytes ?? MAX_FRAME_BYTES
    );
    this.deliverTimeoutMs = assertPositiveInt(
      'deliverTimeoutMs',
      options.deliverTimeoutMs ?? DEFAULT_EVENT_DELIVER_TIMEOUT_MS
    );
    const retries = options.maxDeliverRetries ?? DEFAULT_EVENT_DELIVER_MAX_RETRIES;
    if (!Number.isInteger(retries) || retries < 0) {
      throw new Error('maxDeliverRetries must be a non-negative integer');
    }
    this.maxDeliverRetries = retries;
    this.onLog = options.onLog;
  }

  registerSource(spec: PluginEventSourceSpec): void {
    if (!SOURCE_NAME_RE.test(spec.name)) {
      throw new Error(`invalid event source name: ${spec.name}`);
    }
    if (this.sources.has(spec.name)) {
      throw new Error(`duplicate event source registration: ${spec.name}`);
    }
    const bufferSize = assertPositiveInt('bufferSize', spec.bufferSize ?? this.defaultBufferSize);
    this.sources.set(spec.name, {
      name: spec.name,
      snapshot: spec.snapshot,
      canReceive: spec.canReceive,
      perObjectCursor: spec.perObjectCursor === true,
      onSubscribed: spec.onSubscribed,
      bufferSize,
      buffer: new EventRingBuffer(bufferSize),
      objectStreams: new Map(),
      subscribers: new Set(),
      seq: 0,
    });
  }

  ensureSource(spec: PluginEventSourceSpec): void {
    if (!this.sources.has(spec.name)) {
      this.registerSource(spec);
    }
  }

  attachServiceEventBridge(bridge: PluginServiceEventBridge): void {
    this.serviceBridge = bridge;
  }

  getCursor(source: string, object?: string): string {
    const src = this.sources.get(source);
    if (!src) {
      return formatCursor(this.generation, 0);
    }
    const stream = getStreamForRead(src, object);
    return formatCursor(this.generation, stream?.seq ?? 0);
  }

  hasSource(name: string): boolean {
    return this.sources.has(name);
  }

  hasSubscriber(sourceName: string, pluginId: string): boolean {
    const src = this.sources.get(sourceName);
    if (!src) return false;
    for (const sub of src.subscribers) {
      if (!sub.removed && !sub.pluginState.closed && sub.pluginState.session.pluginId === pluginId) {
        return true;
      }
    }
    return false;
  }

  listSources(): readonly string[] {
    return Object.freeze([...this.sources.keys()].sort());
  }

  publish(input: PublishPluginEventInput): PluginEvent {
    const src = this.sources.get(input.source);
    if (!src) {
      throw new Error(`unknown event source: ${input.source}`);
    }
    if (!input.object) {
      throw new Error('event object must be a non-empty string');
    }
    if (!input.type) {
      throw new Error('event type must be a non-empty string');
    }

    const stream = getOrCreateStream(src, input.object);
    const seq = stream.seq + 1;
    const id = input.id ?? `evt_${this.generation}_${this.nextEventSeq}`;
    const event: PluginEvent = {
      id,
      source: input.source,
      object: input.object,
      type: input.type,
      at: input.at ?? new Date(this.clock.now()).toISOString(),
      cursor: formatCursor(this.generation, seq),
      data: input.data,
    };

    let serialized: string;
    try {
      serialized = JSON.stringify(event);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`event data is not JSON-serializable: ${detail}`);
    }
    const eventBytes = Buffer.byteLength(serialized, 'utf8');

    if (input.id === undefined) {
      this.nextEventSeq += 1;
    }
    stream.seq = seq;
    stream.buffer.push({ seq, event, bytes: eventBytes });

    for (const sub of src.subscribers) {
      if (sub.removed || sub.paused) continue;
      if (sub.object !== undefined && sub.object !== event.object) continue;
      if (sub.eventFilter !== undefined && sub.eventFilter !== event.type) continue;
      if (src.canReceive && !src.canReceive(sub.pluginState.session.pluginId, event)) continue;
      this.enqueueForSubscription(sub, event, eventBytes);
    }

    return event;
  }

  async subscribeRequest(
    session: PluginEventSession,
    params: SubscribeEventsParams
  ): Promise<SubscribeEventsResult> {
    if (this.serviceBridge?.handlesSource(params.source)) {
      return this.serviceBridge.subscribe(session, params);
    }
    return this.subscribe(session, params);
  }

  subscribe(session: PluginEventSession, params: SubscribeEventsParams): SubscribeEventsResult {
    const src = this.requireSource(params.source);
    if (session.closed) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED, 'session is closed');
    }

    const state = this.ensurePluginState(session);
    const targetKey = makeTargetKey(params.source, params.object, params.event);
    const existing = state.byTarget.get(targetKey);
    if (existing) {
      return {
        subscriptionId: existing.id,
        cursor: existing.lastAckedCursor,
      };
    }

    const stream = getStreamForRead(src, params.object);
    const currentCursor = formatCursor(this.generation, stream?.seq ?? 0);
    const sub: SubscriptionState = {
      id: `sub_${this.nextSubscriptionSeq++}`,
      sourceName: src.name,
      object: params.object,
      eventFilter: params.event,
      targetKey,
      pluginState: state,
      lastAckedCursor: currentCursor,
      queue: [],
      queueBytes: 0,
      pendingGap: undefined,
      paused: false,
      removed: false,
    };

    state.subscriptions.set(sub.id, sub);
    state.byTarget.set(targetKey, sub);
    src.subscribers.add(sub);

    if (params.after !== undefined) {
      this.applyResumeCursor(src, sub, params.after);
    }

    if (src.onSubscribed) {
      const notify = src.onSubscribed;
      const pluginId = session.pluginId;
      queueMicrotask(() => {
        try {
          notify(pluginId);
        } catch (err) {
          this.safeLog(
            `[events] onSubscribed hook failed for ${src.name}/${pluginId}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      });
    }

    return {
      subscriptionId: sub.id,
      cursor: sub.lastAckedCursor,
    };
  }

  unsubscribe(session: PluginEventSession, subscriptionId: string): UnsubscribeEventsResult {
    const state = this.sessions.get(session);
    if (!state) return { removed: false };
    const sub = state.subscriptions.get(subscriptionId);
    if (!sub) return { removed: false };

    sub.removed = true;
    state.subscriptions.delete(sub.id);
    state.byTarget.delete(sub.targetKey);
    this.sources.get(sub.sourceName)?.subscribers.delete(sub);
    this.clearSubscriptionQueue(sub);
    sub.pendingGap = undefined;
    return { removed: true };
  }

  async snapshot(
    source: string,
    object: string,
    pluginId?: string
  ): Promise<SnapshotEventsResult> {
    if (this.serviceBridge?.handlesSource(source)) {
      return this.serviceBridge.snapshot(source, object, pluginId ?? '');
    }
    const src = this.requireSource(source);
    // Capture cursor before snapshot() so events published concurrently are never lost on catch-up.
    const stream = getStreamForRead(src, object);
    const cursor = formatCursor(this.generation, stream?.seq ?? 0);
    let data: unknown;
    try {
      data = await src.snapshot(object, pluginId !== undefined ? { pluginId } : undefined);
    } catch (err) {
      if (err instanceof PluginRpcError) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      this.safeLog(`[events] snapshot failed for ${source}/${object}: ${detail}`);
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        `snapshot failed for source: ${source}`
      );
    }
    return { data, cursor };
  }

  detachSession(session: PluginEventSession): void {
    const state = this.sessions.get(session);
    if (!state) return;
    this.sessions.delete(session);
    state.closed = true;
    state.inFlight = undefined;
    state.unsubscribeClose?.();
    state.unsubscribeClose = undefined;

    for (const sub of state.subscriptions.values()) {
      sub.removed = true;
      this.sources.get(sub.sourceName)?.subscribers.delete(sub);
      sub.queue = [];
      sub.queueBytes = 0;
      sub.pendingGap = undefined;
    }
    state.subscriptions.clear();
    state.byTarget.clear();
    state.pendingEnded = [];
    state.totalQueuedEvents = 0;
    state.totalQueuedBytes = 0;
  }

  listSubscriptions(
    predicate?: (info: PluginEventSubscriptionInfo) => boolean
  ): PluginEventSubscriptionInfo[] {
    const out: PluginEventSubscriptionInfo[] = [];
    for (const state of this.sessions.values()) {
      if (state.closed) continue;
      for (const sub of state.subscriptions.values()) {
        if (sub.removed) continue;
        const info: PluginEventSubscriptionInfo = {
          subscriptionId: sub.id,
          pluginId: state.session.pluginId,
          source: sub.sourceName,
          object: sub.object,
          event: sub.eventFilter,
          paused: sub.paused,
          lastAckedCursor: sub.lastAckedCursor,
        };
        if (!predicate || predicate(info)) {
          out.push(info);
        }
      }
    }
    return out;
  }

  pauseSubscriptions(predicate: (info: PluginEventSubscriptionInfo) => boolean): number {
    let count = 0;
    for (const state of this.sessions.values()) {
      if (state.closed) continue;
      for (const sub of state.subscriptions.values()) {
        if (sub.removed || sub.paused) continue;
        const info: PluginEventSubscriptionInfo = {
          subscriptionId: sub.id,
          pluginId: state.session.pluginId,
          source: sub.sourceName,
          object: sub.object,
          event: sub.eventFilter,
          paused: sub.paused,
          lastAckedCursor: sub.lastAckedCursor,
        };
        if (!predicate(info)) continue;
        sub.paused = true;
        this.clearSubscriptionQueue(sub);
        sub.pendingGap = undefined;
        count += 1;
      }
    }
    return count;
  }

  resumeSubscriptionWithGap(subscriptionId: string, reason: EventGapReason): boolean {
    for (const state of this.sessions.values()) {
      if (state.closed) continue;
      const sub = state.subscriptions.get(subscriptionId);
      if (!sub || sub.removed) continue;
      sub.paused = false;
      sub.pendingGap = { after: sub.lastAckedCursor, reason };
      this.scheduleFlush(state);
      return true;
    }
    return false;
  }

  terminateSubscriptions(
    predicate: (info: PluginEventSubscriptionInfo) => boolean,
    endedReason?: EventSubscriptionEnded['reason']
  ): number {
    let count = 0;
    for (const state of this.sessions.values()) {
      for (const sub of [...state.subscriptions.values()]) {
        if (sub.removed) continue;
        const info: PluginEventSubscriptionInfo = {
          subscriptionId: sub.id,
          pluginId: state.session.pluginId,
          source: sub.sourceName,
          object: sub.object,
          event: sub.eventFilter,
          paused: sub.paused,
          lastAckedCursor: sub.lastAckedCursor,
        };
        if (!predicate(info)) continue;
        sub.removed = true;
        state.subscriptions.delete(sub.id);
        state.byTarget.delete(sub.targetKey);
        this.sources.get(sub.sourceName)?.subscribers.delete(sub);
        this.clearSubscriptionQueue(sub);
        sub.pendingGap = undefined;
        count += 1;
        if (endedReason !== undefined && !state.closed && !state.session.closed) {
          state.pendingEnded.push({
            subscriptionId: sub.id,
            ended: { reason: endedReason },
          });
          this.scheduleFlush(state);
        }
      }
    }
    return count;
  }

  getQueueStats(session: PluginEventSession): PluginEventQueueStats {
    const state = this.sessions.get(session);
    if (!state) {
      return { subscriptions: 0, queuedEvents: 0, queuedBytes: 0, hasInFlight: false };
    }
    return {
      subscriptions: state.subscriptions.size,
      queuedEvents: state.totalQueuedEvents,
      queuedBytes: state.totalQueuedBytes,
      hasInFlight: state.inFlight !== undefined,
    };
  }

  private requireSource(source: string): RegisteredSource {
    const src = this.sources.get(source);
    if (!src) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `unknown event source: ${source}`,
        { reason: 'unknown_source', source }
      );
    }
    return src;
  }

  private ensurePluginState(session: PluginEventSession): PluginDeliveryState {
    const existing = this.sessions.get(session);
    if (existing) return existing;
    const state: PluginDeliveryState = {
      session,
      subscriptions: new Map(),
      byTarget: new Map(),
      totalQueuedEvents: 0,
      totalQueuedBytes: 0,
      pendingEnded: [],
      inFlight: undefined,
      flushScheduled: false,
      roundRobinIndex: 0,
      closed: false,
      unsubscribeClose: undefined,
    };
    this.sessions.set(session, state);
    state.unsubscribeClose = session.onClosed?.(() => this.detachSession(session));
    return state;
  }

  private applyResumeCursor(src: RegisteredSource, sub: SubscriptionState, after: string): void {
    const parsed = parseCursor(after);
    if (!parsed) {
      sub.pendingGap = { after, reason: 'invalid_cursor' };
      this.scheduleFlush(sub.pluginState);
      return;
    }
    if (parsed.generation !== this.generation) {
      sub.pendingGap = { after, reason: 'generation_mismatch' };
      this.scheduleFlush(sub.pluginState);
      return;
    }
    const stream = getStreamForRead(src, sub.object);
    const currentSeq = stream?.seq ?? 0;
    if (parsed.seq > currentSeq) {
      sub.pendingGap = { after, reason: 'invalid_cursor' };
      this.scheduleFlush(sub.pluginState);
      return;
    }
    if (parsed.seq === currentSeq) {
      sub.lastAckedCursor = after;
      return;
    }

    const oldest = stream?.buffer.oldestSeq();
    if (oldest === undefined || parsed.seq + 1 < oldest) {
      sub.pendingGap = { after, reason: 'cursor_expired' };
      this.scheduleFlush(sub.pluginState);
      return;
    }

    sub.lastAckedCursor = after;
    const catchUp = stream!.buffer.collectAfter(parsed.seq, sub.object);
    const pluginId = sub.pluginState.session.pluginId;
    for (const entry of catchUp) {
      if (sub.eventFilter !== undefined && entry.event.type !== sub.eventFilter) continue;
      if (src.canReceive && !src.canReceive(pluginId, entry.event)) continue;
      this.enqueueForSubscription(sub, entry.event, entry.bytes);
    }
  }

  private enqueueForSubscription(
    sub: SubscriptionState,
    event: PluginEvent,
    eventBytes: number
  ): void {
    const state = sub.pluginState;
    if (sub.removed || sub.paused || state.closed) return;

    if (this.exceedsSingleFrame(sub.id, event, eventBytes)) {
      this.recordRuntimeGap(sub, 'oversized_event');
      this.scheduleFlush(state);
      return;
    }

    if (
      state.totalQueuedEvents + 1 > this.maxQueueEvents ||
      state.totalQueuedBytes + eventBytes > this.maxQueueBytes
    ) {
      this.clearSubscriptionQueue(sub);
      this.recordRuntimeGap(sub, 'queue_overflow');
      this.scheduleFlush(state);
      return;
    }

    sub.queue.push({ event, bytes: eventBytes });
    sub.queueBytes += eventBytes;
    state.totalQueuedEvents += 1;
    state.totalQueuedBytes += eventBytes;
    this.scheduleFlush(state);
  }

  private exceedsSingleFrame(
    subscriptionId: string,
    event: PluginEvent,
    eventBytes: number
  ): boolean {
    if (eventBytes < this.maxFrameBytes - FAST_FRAME_HEADROOM_BYTES) {
      return false;
    }
    return estimateDeliverFrameBytes(subscriptionId, [event], undefined) > this.maxFrameBytes;
  }

  private clearSubscriptionQueue(sub: SubscriptionState): void {
    if (sub.queue.length === 0) return;
    sub.pluginState.totalQueuedEvents -= sub.queue.length;
    sub.pluginState.totalQueuedBytes -= sub.queueBytes;
    sub.queue = [];
    sub.queueBytes = 0;
  }

  private recordRuntimeGap(
    sub: SubscriptionState,
    reason: 'queue_overflow' | 'oversized_event' | 'delivery_failed'
  ): void {
    if (sub.pendingGap !== undefined) return;
    sub.pendingGap = { after: sub.lastAckedCursor, reason };
  }

  private scheduleFlush(state: PluginDeliveryState): void {
    if (state.closed || state.flushScheduled || state.inFlight !== undefined) return;
    state.flushScheduled = true;
    queueMicrotask(() => {
      state.flushScheduled = false;
      this.flushPlugin(state);
    });
  }

  private flushPlugin(state: PluginDeliveryState): void {
    if (state.closed || state.inFlight !== undefined) return;
    if (state.pendingEnded.length > 0) {
      const notice = state.pendingEnded.shift()!;
      const batch: InFlightBatch = {
        kind: 'ended',
        subscriptionId: notice.subscriptionId,
        ended: notice.ended,
      };
      state.inFlight = batch;
      this.sendInFlightBatch(state, batch);
      return;
    }
    const sub = this.pickNextReadySubscription(state);
    if (!sub) return;
    const batch = this.buildNextBatch(sub);
    state.inFlight = batch;
    this.sendInFlightBatch(state, batch);
  }

  private pickNextReadySubscription(state: PluginDeliveryState): SubscriptionState | undefined {
    const subs = [...state.subscriptions.values()];
    if (subs.length === 0) return undefined;
    const start = state.roundRobinIndex % subs.length;
    for (let offset = 0; offset < subs.length; offset += 1) {
      const idx = (start + offset) % subs.length;
      const sub = subs[idx]!;
      if (!sub.removed && !sub.paused && (sub.queue.length > 0 || sub.pendingGap !== undefined)) {
        state.roundRobinIndex = (idx + 1) % subs.length;
        return sub;
      }
    }
    return undefined;
  }

  private buildNextBatch(sub: SubscriptionState): InFlightBatch {
    let gap = sub.pendingGap;
    if (gap !== undefined && isRuntimeGapReason(gap.reason)) {
      gap = { after: sub.lastAckedCursor, reason: gap.reason };
    }
    sub.pendingGap = undefined;

    const events: PluginEvent[] = [];
    let frameBytes = estimateDeliverFrameBytes(sub.id, [], gap);
    let consumed = 0;
    let consumedBytes = 0;
    const limit = Math.min(sub.queue.length, this.maxBatchSize);

    for (let i = 0; i < limit; i += 1) {
      const item = sub.queue[i]!;
      const addedBytes = item.bytes + (events.length > 0 ? 1 : 0);
      if (frameBytes + addedBytes > this.maxFrameBytes) {
        if (events.length === 0 && gap === undefined) {
          consumed = 1;
          consumedBytes = item.bytes;
          gap = { after: sub.lastAckedCursor, reason: 'oversized_event' };
        }
        break;
      }
      events.push(item.event);
      frameBytes += addedBytes;
      consumed += 1;
      consumedBytes += item.bytes;
    }

    if (consumed > 0) {
      sub.queue.splice(0, consumed);
      sub.queueBytes -= consumedBytes;
      sub.pluginState.totalQueuedEvents -= consumed;
      sub.pluginState.totalQueuedBytes -= consumedBytes;
    }

    return { kind: 'events', sub, events, gap, retries: 0 };
  }

  private sendInFlightBatch(state: PluginDeliveryState, batch: InFlightBatch): void {
    if (batch.kind === 'ended') {
      const params: Record<string, unknown> = {
        subscriptionId: batch.subscriptionId,
        events: [],
        ended: batch.ended,
      };
      void state.session
        .request(EVENTS_METHODS.deliver, params, { timeoutMs: this.deliverTimeoutMs })
        .then(
          () => this.handleEndedSettled(state, batch),
          () => this.handleEndedSettled(state, batch)
        );
      return;
    }
    if (batch.sub.removed || batch.sub.paused) {
      if (state.inFlight === batch) {
        state.inFlight = undefined;
      }
      this.scheduleFlush(state);
      return;
    }
    const params: Record<string, unknown> = {
      subscriptionId: batch.sub.id,
      events: batch.events,
      ...(batch.gap !== undefined ? { gap: batch.gap } : {}),
    };
    void state.session
      .request(EVENTS_METHODS.deliver, params, { timeoutMs: this.deliverTimeoutMs })
      .then(
        () => this.handleDeliveryAck(state, batch),
        (err) => this.handleDeliveryError(state, batch, err)
      );
  }

  private handleEndedSettled(state: PluginDeliveryState, batch: InFlightBatch): void {
    if (state.closed || state.inFlight !== batch) return;
    state.inFlight = undefined;
    this.scheduleFlush(state);
  }

  private handleDeliveryAck(
    state: PluginDeliveryState,
    batch: Extract<InFlightBatch, { readonly kind: 'events' }>
  ): void {
    if (state.closed || state.inFlight !== batch) return;
    state.inFlight = undefined;
    if (!batch.sub.removed && batch.events.length > 0) {
      batch.sub.lastAckedCursor = batch.events[batch.events.length - 1]!.cursor;
    }
    this.scheduleFlush(state);
  }

  private handleDeliveryError(
    state: PluginDeliveryState,
    batch: Extract<InFlightBatch, { readonly kind: 'events' }>,
    err: unknown
  ): void {
    if (state.closed || state.inFlight !== batch) return;
    if (batch.sub.removed || batch.sub.paused) {
      state.inFlight = undefined;
      this.scheduleFlush(state);
      return;
    }
    if (
      state.session.closed ||
      (err instanceof PluginRpcError && err.code === PROTOCOL_ERROR_CODES.CONNECTION_CLOSED)
    ) {
      state.inFlight = undefined;
      return;
    }
    if (err instanceof FrameWriteError && err.code === 'frame_too_large') {
      state.inFlight = undefined;
      this.recordRuntimeGap(batch.sub, 'oversized_event');
      this.scheduleFlush(state);
      return;
    }
    if (batch.retries < this.maxDeliverRetries) {
      batch.retries += 1;
      this.sendInFlightBatch(state, batch);
      return;
    }

    state.inFlight = undefined;
    const detail = err instanceof Error ? err.message : String(err);
    this.safeLog(
      `[plugin:${state.session.pluginId}] events.deliver failed after ${batch.retries + 1} attempts for ${batch.sub.id}: ${detail}`
    );
    this.recordRuntimeGap(batch.sub, 'delivery_failed');
    this.scheduleFlush(state);
  }

  private safeLog(message: string): void {
    if (!this.onLog) return;
    try {
      this.onLog(message);
    } catch {
      // Log callback errors must never break event delivery.
    }
  }
}

const SubscribeParamsSchema = z
  .object({
    source: z.string().min(1),
    object: z.string().min(1).optional(),
    event: z.string().min(1).optional(),
    after: z.string().optional(),
  })
  .passthrough();

const UnsubscribeParamsSchema = z
  .object({
    subscriptionId: z.string().min(1),
  })
  .passthrough();

const SnapshotParamsSchema = z
  .object({
    source: z.string().min(1),
    object: z.string().min(1),
  })
  .passthrough();

function requireSession(context: PluginSessionRequestContext): PluginEventSession {
  if (!context.session) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
      'events capability requires an active plugin session'
    );
  }
  return context.session;
}

export function createEventsSubscribeCapability(bus: PluginEventBus): PluginCapabilitySpec {
  return {
    name: EVENTS_SUBSCRIBE_CAPABILITY,
    methods: {
      [EVENTS_METHODS.subscribe]: defineCapabilityMethod({
        paramsSchema: SubscribeParamsSchema,
        handler: ({ source, object, event, after }, context) =>
          bus.subscribeRequest(requireSession(context), {
            source,
            ...(object !== undefined ? { object } : {}),
            ...(event !== undefined ? { event } : {}),
            ...(after !== undefined ? { after } : {}),
          }),
      }),
      [EVENTS_METHODS.unsubscribe]: defineCapabilityMethod({
        paramsSchema: UnsubscribeParamsSchema,
        handler: ({ subscriptionId }, context) =>
          bus.unsubscribe(requireSession(context), subscriptionId),
      }),
      [EVENTS_METHODS.snapshot]: defineCapabilityMethod({
        paramsSchema: SnapshotParamsSchema,
        handler: ({ source, object }, context) => bus.snapshot(source, object, context.pluginId),
      }),
    },
  };
}

export function registerEventsSubscribeCapability(
  registry: PluginCapabilityRegistry,
  bus: PluginEventBus
): void {
  registry.register(createEventsSubscribeCapability(bus));
}
