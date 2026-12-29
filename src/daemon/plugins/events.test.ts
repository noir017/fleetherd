import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createPluginCapabilityRegistry } from './capabilities.js';
import {
  DEFAULT_PLUGIN_QUEUE_MAX_BYTES,
  DEFAULT_PLUGIN_QUEUE_MAX_EVENTS,
  EVENTS_METHODS,
  EVENTS_SUBSCRIBE_CAPABILITY,
  PluginEventBus,
  registerEventsSubscribeCapability,
  type EventGap,
  type PluginEvent,
} from './events.js';
import { PROTOCOL_ERROR_CODES, PROTOCOL_METHODS } from './protocol.js';
import { createPluginSession, type PluginSession } from './session.js';
import { GatewayPluginSupervisor } from './supervisor.js';

interface DeliverPayload {
  readonly subscriptionId: string;
  readonly events: readonly PluginEvent[];
  readonly gap?: EventGap;
}

interface FakePluginHarness {
  readonly pluginId: string;
  readonly session: PluginSession;
  readonly deliveries: DeliverPayload[];
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  callRaw(
    method: string,
    params?: Record<string, unknown>
  ): Promise<{ result?: unknown; error?: { code: number; message: string; data?: unknown } }>;
  setDeliverHandler(
    handler: (payload: DeliverPayload, id: number | string) => void | Promise<void>
  ): void;
  replyDeliverSuccess(id: number | string): void;
  replyDeliverError(id: number | string, code: number, message: string): void;
  close(): void;
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function createFakePlugin(
  bus: PluginEventBus,
  pluginId: string,
  options?: {
    readonly maxFrameBytes?: number;
    readonly autoAckDeliver?: boolean;
  }
): Promise<FakePluginHarness> {
  const registry = createPluginCapabilityRegistry();
  registerEventsSubscribeCapability(registry, bus);
  const { availableCapabilities, methods } = registry.resolveForManifest({
    capabilities: { required: [EVENTS_SUBSCRIBE_CAPABILITY], optional: [] },
  });

  const gatewayToPlugin = new PassThrough();
  const pluginToGateway = new PassThrough();
  const session = createPluginSession({
    stdout: pluginToGateway,
    stdin: gatewayToPlugin,
    pluginId,
    gatewayVersion: '4.1.1',
    availableCapabilities,
    methods,
    ...(options?.maxFrameBytes !== undefined ? { maxFrameBytes: options.maxFrameBytes } : {}),
  });

  const deliveries: DeliverPayload[] = [];
  const pendingCalls = new Map<
    number,
    (msg: { result?: unknown; error?: { code: number; message: string; data?: unknown } }) => void
  >();
  let nextReqId = 1;
  let buffer = '';
  let autoAck = options?.autoAckDeliver ?? true;
  let customDeliverHandler:
    | ((payload: DeliverPayload, id: number | string) => void | Promise<void>)
    | undefined;

  const sendToGateway = (frame: Record<string, unknown>): void => {
    pluginToGateway.write(`${JSON.stringify(frame)}\n`);
  };

  gatewayToPlugin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.method === 'string' && 'id' in msg) {
        const id = msg.id as number | string;
        if (msg.method === PROTOCOL_METHODS.initialize) {
          sendToGateway({
            jsonrpc: '2.0',
            id,
            result: {
              apiVersion: 1,
              pluginId,
              pluginVersion: '0.1.0',
              capabilities: { required: [EVENTS_SUBSCRIBE_CAPABILITY], optional: [] },
            },
          });
        } else if (msg.method === EVENTS_METHODS.deliver) {
          const payload = msg.params as DeliverPayload;
          deliveries.push(payload);
          if (customDeliverHandler) {
            void customDeliverHandler(payload, id);
          } else if (autoAck) {
            sendToGateway({ jsonrpc: '2.0', id, result: {} });
          }
        }
      } else if ('id' in msg && typeof msg.id === 'number') {
        const resolver = pendingCalls.get(msg.id);
        if (resolver) {
          pendingCalls.delete(msg.id);
          resolver({
            result: msg.result,
            error: msg.error as { code: number; message: string; data?: unknown } | undefined,
          });
        }
      }
    }
  });

  await session.start();

  const callRaw = (
    method: string,
    params?: Record<string, unknown>
  ): Promise<{ result?: unknown; error?: { code: number; message: string; data?: unknown } }> => {
    const id = nextReqId++;
    return new Promise((resolve) => {
      pendingCalls.set(id, resolve);
      sendToGateway({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
    });
  };

  const call = async (
    method: string,
    params?: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const res = await callRaw(method, params);
    if (res.error) {
      throw new Error(`RPC error ${res.error.code}: ${res.error.message}`);
    }
    return res.result as Record<string, unknown>;
  };

  return {
    pluginId,
    session,
    deliveries,
    call,
    callRaw,
    setDeliverHandler(handler) {
      autoAck = false;
      customDeliverHandler = handler;
    },
    replyDeliverSuccess(id) {
      sendToGateway({ jsonrpc: '2.0', id, result: {} });
    },
    replyDeliverError(id, code, message) {
      sendToGateway({ jsonrpc: '2.0', id, error: { code, message } });
    },
    close() {
      session.close('test closed');
      pluginToGateway.end();
      gatewayToPlugin.end();
    },
  };
}

describe('PluginEventBus & events.subscribe capability (A12)', () => {
  it('delivers events in order with complete fields and stops after unsubscribe or close', async () => {
    const bus = new PluginEventBus({ generation: 'gen1', clock: { now: () => 1_700_000_000_000 } });
    bus.registerSource({ name: 'demo', snapshot: (obj) => ({ obj, value: 0 }) });

    const plugin = await createFakePlugin(bus, 'plugin-a');
    const sub = await plugin.call(EVENTS_METHODS.subscribe, { source: 'demo', object: 'item-1' });
    expect(sub.subscriptionId).toEqual(expect.any(String));
    expect(sub.cursor).toBe('gen1:0');

    const e1 = bus.publish({ source: 'demo', object: 'item-1', type: 'updated', data: { n: 1 } });
    bus.publish({ source: 'demo', object: 'item-2', type: 'updated', data: { n: 99 } });
    const e3 = bus.publish({ source: 'demo', object: 'item-1', type: 'updated', data: { n: 2 } });

    await waitFor(() => plugin.deliveries.flatMap((d) => d.events).length === 2);
    const received = plugin.deliveries.flatMap((d) => d.events);
    expect(received).toEqual([e1, e3]);
    expect(e1).toMatchObject({
      id: expect.any(String),
      source: 'demo',
      object: 'item-1',
      type: 'updated',
      at: '2023-11-14T22:13:20.000Z',
      cursor: 'gen1:1',
      data: { n: 1 },
    });
    expect(e1.id).not.toBe(e3.id);

    const unsub = await plugin.call(EVENTS_METHODS.unsubscribe, {
      subscriptionId: sub.subscriptionId,
    });
    expect(unsub).toEqual({ removed: true });
    expect(
      await plugin.call(EVENTS_METHODS.unsubscribe, { subscriptionId: sub.subscriptionId })
    ).toEqual({ removed: false });

    bus.publish({ source: 'demo', object: 'item-1', type: 'updated', data: { n: 3 } });
    await flushMicrotasks();
    expect(plugin.deliveries.flatMap((d) => d.events)).toHaveLength(2);

    // Re-subscribe and then close session: queue & subscriptions must be cleaned up.
    await plugin.call(EVENTS_METHODS.subscribe, { source: 'demo' });
    expect(bus.getQueueStats(plugin.session).subscriptions).toBe(1);
    plugin.close();
    expect(bus.getQueueStats(plugin.session)).toEqual({
      subscriptions: 0,
      queuedEvents: 0,
      queuedBytes: 0,
      hasInFlight: false,
    });
  });

  it('deduplicates repeated subscribe on the same connection without duplicate delivery', async () => {
    const bus = new PluginEventBus({ generation: 'gen1' });
    bus.registerSource({ name: 'demo', snapshot: () => ({}) });

    const plugin = await createFakePlugin(bus, 'plugin-dup');
    const first = await plugin.call(EVENTS_METHODS.subscribe, { source: 'demo', object: 'o1' });
    const second = await plugin.call(EVENTS_METHODS.subscribe, { source: 'demo', object: 'o1' });
    expect(second).toEqual(first);
    expect(bus.getQueueStats(plugin.session).subscriptions).toBe(1);

    bus.publish({ source: 'demo', object: 'o1', type: 'tick', data: { v: 1 } });
    await waitFor(() => plugin.deliveries.flatMap((d) => d.events).length === 1);
    await flushMicrotasks();
    expect(plugin.deliveries.flatMap((d) => d.events)).toHaveLength(1);
    plugin.close();
  });

  it('ignores late ack for an in-flight batch after unsubscribe and sends no further batches', async () => {
    const bus = new PluginEventBus({ generation: 'gen1' });
    bus.registerSource({ name: 'demo', snapshot: () => ({}) });

    const plugin = await createFakePlugin(bus, 'plugin-unsub', { autoAckDeliver: false });
    const inFlightIds: Array<number | string> = [];
    plugin.setDeliverHandler((_payload, id) => {
      inFlightIds.push(id);
    });

    const sub = await plugin.call(EVENTS_METHODS.subscribe, { source: 'demo', object: 'o1' });
    bus.publish({ source: 'demo', object: 'o1', type: 'tick', data: { v: 1 } });
    await waitFor(() => inFlightIds.length === 1);

    // Queue a second event while batch 1 is in flight, then unsubscribe.
    bus.publish({ source: 'demo', object: 'o1', type: 'tick', data: { v: 2 } });
    expect(
      await plugin.call(EVENTS_METHODS.unsubscribe, { subscriptionId: sub.subscriptionId })
    ).toEqual({ removed: true });

    // Late ack arrives for batch 1: must be ignored, no batch 2 sent.
    plugin.replyDeliverSuccess(inFlightIds[0]!);
    await flushMicrotasks();
    expect(plugin.deliveries).toHaveLength(1);
    expect(bus.getQueueStats(plugin.session)).toEqual({
      subscriptions: 0,
      queuedEvents: 0,
      queuedBytes: 0,
      hasInFlight: false,
    });
    plugin.close();
  });

  it('batches up to 50 events with at most 1 batch in flight per plugin', async () => {
    const bus = new PluginEventBus({ generation: 'gen1' });
    bus.registerSource({ name: 'demo', snapshot: () => ({}) });

    const plugin = await createFakePlugin(bus, 'plugin-batch', { autoAckDeliver: false });
    const pendingAcks: Array<number | string> = [];
    plugin.setDeliverHandler((_payload, id) => {
      pendingAcks.push(id);
    });

    await plugin.call(EVENTS_METHODS.subscribe, { source: 'demo' });
    for (let i = 1; i <= 120; i += 1) {
      bus.publish({ source: 'demo', object: 'o1', type: 'inc', data: { i } });
    }

    await waitFor(() => pendingAcks.length === 1);
    expect(plugin.deliveries[0]!.events).toHaveLength(50);
    // Second batch must not be sent before first is acknowledged.
    await flushMicrotasks();
    expect(pendingAcks).toHaveLength(1);

    plugin.replyDeliverSuccess(pendingAcks.shift()!);
    await waitFor(() => pendingAcks.length === 1);
    expect(plugin.deliveries[1]!.events).toHaveLength(50);

    plugin.replyDeliverSuccess(pendingAcks.shift()!);
    await waitFor(() => pendingAcks.length === 1);
    expect(plugin.deliveries[2]!.events).toHaveLength(20);

    plugin.replyDeliverSuccess(pendingAcks.shift()!);
    await flushMicrotasks();
    expect(plugin.deliveries.flatMap((d) => d.events)).toHaveLength(120);
    plugin.close();
  });

  it('caps slow plugin queue at 256 events / 1 MiB, emits gap, and converges via snapshot + resume', async () => {
    let sourceCounter = 0;
    const bus = new PluginEventBus({ generation: 'gen1' });
    bus.registerSource({
      name: 'counter',
      snapshot: () => ({ count: sourceCounter }),
    });

    const plugin = await createFakePlugin(bus, 'plugin-slow', { autoAckDeliver: false });
    let holdAckId: number | string | undefined;
    let holding = true;

    plugin.setDeliverHandler((_payload, id) => {
      if (holding && holdAckId === undefined) {
        holdAckId = id;
        return;
      }
      plugin.replyDeliverSuccess(id);
    });

    const sub = await plugin.call(EVENTS_METHODS.subscribe, { source: 'counter', object: 'c1' });
    const emitInc = (): void => {
      sourceCounter += 1;
      bus.publish({ source: 'counter', object: 'c1', type: 'inc', data: { delta: 1, seq: sourceCounter } });
    };

    // Trigger batch 1 (held in flight).
    emitInc();
    await waitFor(() => holdAckId !== undefined);

    // Publish 300 more events while batch 1 is held: queue must stay <= 256 events and <= 1 MiB.
    for (let i = 0; i < 300; i += 1) {
      emitInc();
      const stats = bus.getQueueStats(plugin.session);
      expect(stats.queuedEvents).toBeLessThanOrEqual(DEFAULT_PLUGIN_QUEUE_MAX_EVENTS);
      expect(stats.queuedBytes).toBeLessThanOrEqual(DEFAULT_PLUGIN_QUEUE_MAX_BYTES);
    }

    // Release batch 1 -> next batch carries gap with after = batch 1's last cursor.
    holding = false;
    plugin.replyDeliverSuccess(holdAckId!);
    await waitFor(() => plugin.deliveries.some((d) => d.gap !== undefined));

    const gapBatch = plugin.deliveries.find((d) => d.gap !== undefined)!;
    expect(gapBatch.gap).toEqual({ after: 'gen1:1', reason: 'queue_overflow' });

    // Plugin unsubscribes, takes snapshot, and resumes from snapshot cursor while new events arrive.
    await plugin.call(EVENTS_METHODS.unsubscribe, { subscriptionId: sub.subscriptionId });
    const snap = await plugin.call(EVENTS_METHODS.snapshot, { source: 'counter', object: 'c1' });
    let pluginCount = (snap.data as { count: number }).count;
    const seenIds = new Set<string>();

    plugin.setDeliverHandler((payload, id) => {
      for (const evt of payload.events) {
        if (!seenIds.has(evt.id)) {
          seenIds.add(evt.id);
          pluginCount += (evt.data as { delta: number }).delta;
        }
      }
      plugin.replyDeliverSuccess(id);
    });

    emitInc();
    emitInc();
    await plugin.call(EVENTS_METHODS.subscribe, {
      source: 'counter',
      object: 'c1',
      after: snap.cursor as string,
    });
    emitInc();

    await waitFor(() => pluginCount === sourceCounter);
    expect(pluginCount).toBe(304);
    expect(seenIds.size).toBe(3);
    plugin.close();
  });

  it('caps slow plugin queue by 1 MiB byte budget even below 256 events', async () => {
    const bus = new PluginEventBus({ generation: 'gen1' });
    bus.registerSource({ name: 'big', snapshot: () => ({}) });

    const plugin = await createFakePlugin(bus, 'plugin-bytes', { autoAckDeliver: false });
    let firstId: number | string | undefined;
    plugin.setDeliverHandler((_payload, id) => {
      if (firstId === undefined) {
        firstId = id;
      } else {
        plugin.replyDeliverSuccess(id);
      }
    });

    await plugin.call(EVENTS_METHODS.subscribe, { source: 'big', object: 'b1' });
    bus.publish({ source: 'big', object: 'b1', type: 'chunk', data: { pad: 'a'.repeat(100) } });
    await waitFor(() => firstId !== undefined);

    // 10 events * 200 KiB = 2 MiB > 1 MiB cap, well below 256 events.
    const bigPad = 'x'.repeat(200_000);
    for (let i = 0; i < 10; i += 1) {
      bus.publish({ source: 'big', object: 'b1', type: 'chunk', data: { pad: bigPad, i } });
      expect(bus.getQueueStats(plugin.session).queuedBytes).toBeLessThanOrEqual(
        DEFAULT_PLUGIN_QUEUE_MAX_BYTES
      );
    }

    plugin.replyDeliverSuccess(firstId!);
    await waitFor(() => plugin.deliveries.some((d) => d.gap !== undefined));
    expect(plugin.deliveries.find((d) => d.gap !== undefined)?.gap?.reason).toBe('queue_overflow');
    plugin.close();
  });

  it('keeps state consistent when events are published concurrently during async snapshot', async () => {
    let sourceVersion = 10;
    let releaseSnapshot!: () => void;
    const snapshotStarted = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });

    const bus = new PluginEventBus({ generation: 'gen1' });
    bus.registerSource({
      name: 'docs',
      snapshot: async () => {
        const captured = sourceVersion;
        await snapshotStarted;
        return { version: captured };
      },
    });

    const plugin = await createFakePlugin(bus, 'plugin-snap');
    const snapPromise = plugin.call(EVENTS_METHODS.snapshot, { source: 'docs', object: 'doc-1' });

    // Publish events while snapshot is still in flight.
    for (let i = 0; i < 5; i += 1) {
      sourceVersion += 1;
      bus.publish({ source: 'docs', object: 'doc-1', type: 'set', data: { version: sourceVersion } });
    }
    releaseSnapshot();

    const snap = await snapPromise;
    let stateVersion = (snap.data as { version: number }).version;
    const seen = new Set<string>();
    plugin.setDeliverHandler((payload, id) => {
      for (const evt of payload.events) {
        if (!seen.has(evt.id)) {
          seen.add(evt.id);
          stateVersion = (evt.data as { version: number }).version;
        }
      }
      plugin.replyDeliverSuccess(id);
    });

    await plugin.call(EVENTS_METHODS.subscribe, {
      source: 'docs',
      object: 'doc-1',
      after: snap.cursor as string,
    });

    await waitFor(() => stateVersion === sourceVersion);
    expect(stateVersion).toBe(15);
    expect(seen.size).toBe(5);
    plugin.close();
  });

  it('resumes seamlessly from in-buffer cursor and emits gap (not error) for expired, old-gen, or garbage cursors', async () => {
    const bus1 = new PluginEventBus({ generation: 'run1', maxBufferSize: 5 });
    bus1.registerSource({ name: 'feed', snapshot: () => ({}) });

    const p1 = await createFakePlugin(bus1, 'plugin-r');
    await p1.call(EVENTS_METHODS.subscribe, { source: 'feed' });
    bus1.publish({ source: 'feed', object: 'o1', type: 'm', data: { n: 1 } });
    bus1.publish({ source: 'feed', object: 'o1', type: 'm', data: { n: 2 } });
    await waitFor(() => p1.deliveries.flatMap((d) => d.events).length === 2);
    const savedCursor = p1.deliveries.flatMap((d) => d.events).at(-1)!.cursor;
    p1.close();

    // Publish 2 more events while disconnected (still within ring buffer of 5).
    bus1.publish({ source: 'feed', object: 'o1', type: 'm', data: { n: 3 } });
    bus1.publish({ source: 'feed', object: 'o1', type: 'm', data: { n: 4 } });

    const p2 = await createFakePlugin(bus1, 'plugin-r');
    await p2.call(EVENTS_METHODS.subscribe, { source: 'feed', after: savedCursor });
    await waitFor(() => p2.deliveries.flatMap((d) => d.events).length === 2);
    expect(p2.deliveries.flatMap((d) => d.events).map((e) => (e.data as { n: number }).n)).toEqual([
      3, 4,
    ]);
    expect(p2.deliveries.every((d) => d.gap === undefined)).toBe(true);
    p2.close();

    // Evict savedCursor by publishing 10 more events (ring buffer capacity = 5).
    for (let i = 5; i <= 14; i += 1) {
      bus1.publish({ source: 'feed', object: 'o1', type: 'm', data: { n: i } });
    }
    const pExpired = await createFakePlugin(bus1, 'plugin-expired');
    await pExpired.call(EVENTS_METHODS.subscribe, { source: 'feed', after: savedCursor });
    await waitFor(() => pExpired.deliveries.length === 1);
    expect(pExpired.deliveries[0]!.gap).toEqual({ after: savedCursor, reason: 'cursor_expired' });
    pExpired.close();

    // Garbage cursor -> gap, not error.
    const pGarbage = await createFakePlugin(bus1, 'plugin-garbage');
    await pGarbage.call(EVENTS_METHODS.subscribe, { source: 'feed', after: 'not-a-cursor' });
    await waitFor(() => pGarbage.deliveries.length === 1);
    expect(pGarbage.deliveries[0]!.gap).toEqual({
      after: 'not-a-cursor',
      reason: 'invalid_cursor',
    });
    pGarbage.close();

    // Previous gateway generation -> gap, not error.
    const bus2 = new PluginEventBus({ generation: 'run2' });
    bus2.registerSource({ name: 'feed', snapshot: () => ({}) });
    const pRestarted = await createFakePlugin(bus2, 'plugin-restarted');
    await pRestarted.call(EVENTS_METHODS.subscribe, { source: 'feed', after: savedCursor });
    await waitFor(() => pRestarted.deliveries.length === 1);
    expect(pRestarted.deliveries[0]!.gap).toEqual({
      after: savedCursor,
      reason: 'generation_mismatch',
    });
    pRestarted.close();
  });

  it('retries failed or timed-out batches up to 3 times with identical event IDs, then records gap and continues', async () => {
    const bus = new PluginEventBus({
      generation: 'gen1',
      deliverTimeoutMs: 40,
      maxDeliverRetries: 3,
    });
    bus.registerSource({ name: 'jobs', snapshot: () => ({}) });

    const plugin = await createFakePlugin(bus, 'plugin-retry', { autoAckDeliver: false });
    const seenAttempts: Array<{ ids: string[]; gap?: EventGap }> = [];
    let attempt = 0;

    plugin.setDeliverHandler((payload, id) => {
      seenAttempts.push({ ids: payload.events.map((e) => e.id), gap: payload.gap });
      attempt += 1;
      // Fail first 2 attempts with RPC error, succeed on 3rd.
      if (attempt <= 2) {
        plugin.replyDeliverError(id, PROTOCOL_ERROR_CODES.INTERNAL_ERROR, 'transient error');
        return;
      }
      plugin.replyDeliverSuccess(id);
    });

    await plugin.call(EVENTS_METHODS.subscribe, { source: 'jobs' });
    const evt1 = bus.publish({ source: 'jobs', object: 'j1', type: 'done', data: { step: 1 } });

    await waitFor(() => seenAttempts.length === 3);
    expect(seenAttempts[0]!.ids).toEqual([evt1.id]);
    expect(seenAttempts[1]!.ids).toEqual([evt1.id]);
    expect(seenAttempts[2]!.ids).toEqual([evt1.id]);

    // Now test timeout exhaustion: ignore 4 attempts (1 initial + 3 retries), then ack next batch.
    seenAttempts.length = 0;
    let timeouts = 0;
    plugin.setDeliverHandler((payload, id) => {
      seenAttempts.push({ ids: payload.events.map((e) => e.id), gap: payload.gap });
      if (timeouts < 4) {
        timeouts += 1;
        return; // Let 40ms timeout expire.
      }
      plugin.replyDeliverSuccess(id);
    });

    const evt2 = bus.publish({ source: 'jobs', object: 'j2', type: 'done', data: { step: 2 } });
    // After 4 failed attempts, gateway emits a delivery_failed gap batch.
    await waitFor(() => seenAttempts.length === 5);
    for (let i = 0; i < 4; i += 1) {
      expect(seenAttempts[i]!.ids).toEqual([evt2.id]);
    }
    expect(seenAttempts[4]!.gap).toEqual({ after: evt1.cursor, reason: 'delivery_failed' });
    plugin.close();
  });

  it('drops a single event exceeding one frame with a gap without breaking the connection', async () => {
    const bus = new PluginEventBus({ generation: 'gen1', maxFrameBytes: 4096 });
    bus.registerSource({ name: 'frames', snapshot: () => ({}) });

    const plugin = await createFakePlugin(bus, 'plugin-frame', { maxFrameBytes: 4096 });
    await plugin.call(EVENTS_METHODS.subscribe, { source: 'frames' });

    const ok1 = bus.publish({ source: 'frames', object: 'f1', type: 'small', data: { ok: 1 } });
    await waitFor(() => plugin.deliveries.flatMap((d) => d.events).length === 1);

    // Oversized single event (> 4096 bytes) must be dropped with oversized_event gap.
    bus.publish({
      source: 'frames',
      object: 'f1',
      type: 'huge',
      data: { blob: 'z'.repeat(8192) },
    });
    const ok2 = bus.publish({ source: 'frames', object: 'f1', type: 'small', data: { ok: 2 } });

    await waitFor(() => plugin.deliveries.some((d) => d.events.some((e) => e.id === ok2.id)));
    expect(plugin.session.closed).toBe(false);
    const gapDelivery = plugin.deliveries.find((d) => d.gap !== undefined);
    expect(gapDelivery?.gap).toEqual({ after: ok1.cursor, reason: 'oversized_event' });
    expect(plugin.deliveries.flatMap((d) => d.events).map((e) => e.id)).toEqual([ok1.id, ok2.id]);
    plugin.close();
  });

  it('isolates a completely unresponsive plugin from healthy plugins with bounded memory', async () => {
    const bus = new PluginEventBus({ generation: 'gen1', deliverTimeoutMs: 5_000 });
    bus.registerSource({ name: 'stream', snapshot: () => ({}) });

    const hung = await createFakePlugin(bus, 'plugin-hung', { autoAckDeliver: false });
    const healthy = await createFakePlugin(bus, 'plugin-healthy');

    await hung.call(EVENTS_METHODS.subscribe, { source: 'stream' });
    await healthy.call(EVENTS_METHODS.subscribe, { source: 'stream' });

    for (let burst = 0; burst < 20; burst += 1) {
      for (let j = 1; j <= 20; j += 1) {
        bus.publish({ source: 'stream', object: 's1', type: 'tick', data: { i: burst * 20 + j } });
      }
      await waitFor(() => healthy.deliveries.flatMap((d) => d.events).length === (burst + 1) * 20);
    }

    expect(healthy.deliveries.flatMap((d) => d.events)).toHaveLength(400);
    expect(healthy.deliveries.every((d) => d.gap === undefined)).toBe(true);

    const hungStats = bus.getQueueStats(hung.session);
    expect(hungStats.queuedEvents).toBeLessThanOrEqual(DEFAULT_PLUGIN_QUEUE_MAX_EVENTS);
    expect(hungStats.queuedBytes).toBeLessThanOrEqual(DEFAULT_PLUGIN_QUEUE_MAX_BYTES);
    expect(hungStats.hasInFlight).toBe(true);

    hung.close();
    healthy.close();
  });

  it('registers only built-in event sources in the formal gateway supervisor and returns a clear unknown_source error', async () => {
    const supervisor = new GatewayPluginSupervisor();
    expect(supervisor.events().listSources()).toEqual([
      'gateway.conversations',
      'gateway.services',
      'gateway.triggers',
    ]);

    const plugin = await createFakePlugin(supervisor.events(), 'plugin-formal');
    const subRes = await plugin.callRaw(EVENTS_METHODS.subscribe, { source: 'topics' });
    expect(subRes.error).toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      message: expect.stringContaining('unknown event source: topics'),
      data: { reason: 'unknown_source', source: 'topics' },
    });

    const snapRes = await plugin.callRaw(EVENTS_METHODS.snapshot, {
      source: 'topics',
      object: 't1',
    });
    expect(snapRes.error).toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      message: expect.stringContaining('unknown event source: topics'),
      data: { reason: 'unknown_source', source: 'topics' },
    });

    plugin.close();
    await supervisor.stop();
  });
});
