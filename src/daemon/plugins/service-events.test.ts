import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PluginCapabilityRegistry } from './capabilities.js';
import {
  EVENTS_METHODS,
  PluginEventBus,
  registerEventsSubscribeCapability,
  type PluginEvent,
} from './events.js';
import type { GatewayPluginManifest } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  PluginServiceEvents,
  SERVICES_AUTHORIZE_METHOD,
  SERVICES_PROVIDE_CAPABILITY,
  SERVICES_PUBLISH_METHOD,
  SERVICES_REVOKE_METHOD,
  SERVICES_SNAPSHOT_METHOD,
  UNIFORM_ACCESS_DENIED_MESSAGE,
  registerServicesProvideCapability,
  serviceEventSource,
} from './service-events.js';
import type { PluginSession } from './session.js';
import { PluginServiceCatalog, type PluginServiceRuntimeStatus } from './services.js';

interface DeliverCall {
  readonly subscriptionId: string;
  readonly events: readonly PluginEvent[];
  readonly gap?: { readonly after: string; readonly reason: string };
  readonly ended?: { readonly reason: string };
}

class FakePluginSession {
  readonly pluginId: string;
  closed = false;
  readonly delivers: DeliverCall[] = [];
  private readonly closeListeners = new Set<() => void>();
  private readonly handlers = new Map<
    string,
    (params: Record<string, unknown>, timeoutMs?: number) => unknown | Promise<unknown>
  >();
  private deliverBlocker: (() => void) | undefined;
  private blockNextDeliver = false;

  constructor(pluginId: string) {
    this.pluginId = pluginId;
  }

  setHandler(
    method: string,
    fn: (params: Record<string, unknown>, timeoutMs?: number) => unknown | Promise<unknown>
  ): void {
    this.handlers.set(method, fn);
  }

  deleteHandler(method: string): void {
    this.handlers.delete(method);
  }

  pauseDeliveries(): void {
    this.blockNextDeliver = true;
  }

  releaseDeliveries(): void {
    this.blockNextDeliver = false;
    const fn = this.deliverBlocker;
    this.deliverBlocker = undefined;
    fn?.();
  }

  onClosed(cleanup: () => void): () => void {
    this.closeListeners.add(cleanup);
    return () => this.closeListeners.delete(cleanup);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of [...this.closeListeners]) {
      fn();
    }
    this.closeListeners.clear();
  }

  async request<TResult = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options?: { readonly timeoutMs?: number }
  ): Promise<TResult> {
    if (this.closed) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED, 'session is closed');
    }
    if (method === EVENTS_METHODS.deliver) {
      this.delivers.push(params as unknown as DeliverCall);
      if (this.blockNextDeliver) {
        await new Promise<void>((resolve) => {
          this.deliverBlocker = resolve;
        });
      }
      return {} as TResult;
    }
    const handler = this.handlers.get(method);
    if (!handler) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND, `method not found: ${method}`);
    }
    return (await handler(params, options?.timeoutMs)) as TResult;
  }
}

function makeManifest(
  id: string,
  services?: GatewayPluginManifest['services']
): GatewayPluginManifest {
  return {
    apiVersion: 1,
    id,
    name: id,
    version: '1.0.0',
    entry: { runtime: 'exec', path: 'bin' },
    capabilities: {
      required: ['events.subscribe', SERVICES_PROVIDE_CAPABILITY],
      optional: [],
    },
    ...(services ? { services } : {}),
  };
}

function createHarness(options?: {
  readonly maxBufferSize?: number;
  readonly maxQueueEvents?: number;
  readonly requestTimeoutMs?: number;
  readonly maxDedupIds?: number;
}) {
  const catalog = new PluginServiceCatalog();
  const bus = new PluginEventBus({
    generation: 'gen1',
    ...(options?.maxBufferSize !== undefined ? { maxBufferSize: options.maxBufferSize } : {}),
    ...(options?.maxQueueEvents !== undefined ? { maxQueueEvents: options.maxQueueEvents } : {}),
  });
  const sessions = new Map<string, FakePluginSession>();
  const serviceEvents = new PluginServiceEvents({
    catalog,
    eventBus: bus,
    getSession: (id) => sessions.get(id) as unknown as PluginSession | undefined,
    ...(options?.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    ...(options?.maxDedupIds !== undefined ? { maxDedupIds: options.maxDedupIds } : {}),
  });
  const registry = new PluginCapabilityRegistry();
  registerEventsSubscribeCapability(registry, bus);
  registerServicesProvideCapability(registry, serviceEvents);

  const states = new Map<string, PluginServiceRuntimeStatus>();
  const manifests = new Map<string, GatewayPluginManifest>();

  function sync(): void {
    catalog.syncEnabledPlugins(
      [...manifests.entries()].map(([id, manifest]) => ({ id, manifest })),
      (id) => states.get(id) ?? { state: 'running' }
    );
    serviceEvents.handleCatalogSync();
  }

  function addPlugin(manifest: GatewayPluginManifest, state: PluginServiceRuntimeStatus = { state: 'running' }) {
    manifests.set(manifest.id, manifest);
    states.set(manifest.id, state);
    const sess = new FakePluginSession(manifest.id);
    sessions.set(manifest.id, sess);
    sync();
    return sess;
  }

  function removePlugin(id: string): void {
    manifests.delete(id);
    states.delete(id);
    sync();
  }

  function setPluginState(id: string, state: PluginServiceRuntimeStatus): void {
    states.set(id, state);
    catalog.updatePluginState(id, state);
    if (state.state !== 'running') {
      serviceEvents.handleProviderUnavailable(id);
    }
  }

  async function invokeRpc(
    session: FakePluginSession,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const manifest = manifests.get(session.pluginId)!;
    const resolved = registry.resolveForManifest(manifest);
    const entry = resolved.methods[method];
    if (!entry) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND, `method not found: ${method}`);
    }
    return await entry.handler(params, {
      pluginId: session.pluginId,
      grantedCapabilities: new Set([
        ...(manifest.capabilities?.required ?? []),
        ...(manifest.capabilities?.optional ?? []),
      ]),
      signal: new AbortController().signal,
      session: session as unknown as PluginSession,
    });
  }

  return {
    catalog,
    bus,
    serviceEvents,
    sessions,
    addPlugin,
    removePlugin,
    setPluginState,
    invokeRpc,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('PluginServiceEvents (A20)', () => {
  it('matches the shared protocol/gateway-plugins/v1/payloads/services-events.json fixture', () => {
    const fixturePath = path.join(
      process.cwd(),
      'protocol/gateway-plugins/v1/payloads/services-events.json'
    );
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as Record<string, unknown>;
    expect(fixture.publishRequest).toBeTruthy();
    expect(fixture.authorizeRequest).toBeTruthy();
    expect(fixture.snapshotRequest).toBeTruthy();
    expect(fixture.revokeRequest).toBeTruthy();
    expect(fixture.uniformDeniedError).toEqual({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });
  });

  it('authorizes per subscriber & resource with non-leaking uniform denial and per-object cursors', async () => {
    const h = createHarness();
    const provider = h.addPlugin(
      makeManifest('provider-a', {
        provides: [
          {
            id: 'notes.store',
            version: '1.0.0',
            title: 'Notes',
            events: [
              { id: 'note.updated', title: 'Updated' },
              { id: 'note.deleted', title: 'Deleted' },
            ],
          },
        ],
      })
    );
    const subAllowed = h.addPlugin(
      makeManifest('sub-allowed', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );
    const subDenied = h.addPlugin(
      makeManifest('sub-denied', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );

    const existingResources = new Set(['res-a', 'res-b']);
    provider.setHandler(SERVICES_AUTHORIZE_METHOD, (params) => {
      const ctx = params.context as { caller: string };
      const obj = params.object as string;
      if (!existingResources.has(obj)) return { allow: false };
      return { allow: ctx.caller === 'sub-allowed' && obj === 'res-a' };
    });
    provider.setHandler(SERVICES_SNAPSHOT_METHOD, (params) => {
      const ctx = params.context as { caller: string };
      const obj = params.object as string;
      if (ctx.caller === 'sub-allowed' && obj === 'res-a') {
        return { data: { id: 'res-a', v: 1 } };
      }
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'secret internal reason');
    });

    const okSub = (await h.invokeRpc(subAllowed, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-a',
      event: 'note.updated',
    })) as { subscriptionId: string; cursor: string };
    expect(okSub.cursor).toBe('gen1:0');

    // Denied subscriber on existing resource vs missing resource: identical error code & message.
    const errExisting = await h
      .invokeRpc(subDenied, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
        object: 'res-a',
        event: 'note.updated',
      })
      .catch((e: unknown) => e);
    const errMissing = await h
      .invokeRpc(subDenied, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
        object: 'res-nonexistent',
        event: 'note.updated',
      })
      .catch((e: unknown) => e);
    expect(errExisting).toBeInstanceOf(PluginRpcError);
    expect(errMissing).toBeInstanceOf(PluginRpcError);
    expect((errExisting as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.PERMISSION_DENIED);
    expect((errExisting as PluginRpcError).message).toBe(UNIFORM_ACCESS_DENIED_MESSAGE);
    expect((errMissing as PluginRpcError).code).toBe((errExisting as PluginRpcError).code);
    expect((errMissing as PluginRpcError).message).toBe((errExisting as PluginRpcError).message);

    // Allowed subscriber cannot subscribe to res-b.
    await expect(
      h.invokeRpc(subAllowed, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
        object: 'res-b',
        event: 'note.updated',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });

    // Publish 5 events to res-b, then 2 to res-a: res-a cursors must be gen1:1, gen1:2 (no jump).
    for (let i = 1; i <= 5; i += 1) {
      await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
        service: 'notes.store',
        event: 'note.updated',
        object: 'res-b',
        id: `b-${i}`,
        data: { i },
      });
    }
    await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-a',
      id: 'a-1',
      data: { step: 1 },
    });
    await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-a',
      id: 'a-2',
      data: { step: 2 },
    });
    await flushMicrotasks();

    const received = subAllowed.delivers.flatMap((d) => d.events);
    expect(received.map((e) => [e.id, e.cursor])).toEqual([
      ['a-1', 'gen1:1'],
      ['a-2', 'gen1:2'],
    ]);
    expect(subDenied.delivers).toHaveLength(0);

    // Snapshot succeeds for allowed subscriber and returns uniform denial for denied subscriber.
    const snap = (await h.invokeRpc(subAllowed, EVENTS_METHODS.snapshot, {
      source: serviceEventSource('notes.store'),
      object: 'res-a',
    })) as { data: unknown; cursor: string };
    expect(snap).toEqual({ data: { id: 'res-a', v: 1 }, cursor: 'gen1:2' });

    await expect(
      h.invokeRpc(subDenied, EVENTS_METHODS.snapshot, {
        source: serviceEventSource('notes.store'),
        object: 'res-a',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });
  });

  it('deduplicates repeated publish IDs and rejects undeclared events or missing uses/object', async () => {
    const h = createHarness({ maxDedupIds: 3 });
    const provider = h.addPlugin(
      makeManifest('provider-a', {
        provides: [
          {
            id: 'notes.store',
            version: '1.0.0',
            title: 'Notes',
            events: [{ id: 'note.updated', title: 'Updated' }],
          },
        ],
      })
    );
    const subscriber = h.addPlugin(
      makeManifest('sub-a', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );
    provider.setHandler(SERVICES_AUTHORIZE_METHOD, () => ({ allow: true }));

    // Undeclared event on publish rejected.
    await expect(
      h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
        service: 'notes.store',
        event: 'note.undeclared',
        object: 'res-1',
        id: 'e-bad',
        data: {},
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Missing object on subscribe rejected.
    await expect(
      h.invokeRpc(subscriber, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Event not declared in subscriber uses rejected.
    await expect(
      h.invokeRpc(subscriber, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
        object: 'res-1',
        event: 'note.other',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    await h.invokeRpc(subscriber, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-1',
      event: 'note.updated',
    });

    const first = (await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-1',
      id: 'dup-1',
      data: { n: 1 },
    })) as { id: string; cursor: string; deduplicated: boolean };
    const second = (await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-1',
      id: 'dup-1',
      data: { n: 1 },
    })) as { id: string; cursor: string; deduplicated: boolean };

    expect(first).toEqual({ id: 'dup-1', cursor: 'gen1:1', deduplicated: false });
    expect(second).toEqual({ id: 'dup-1', cursor: 'gen1:1', deduplicated: true });

    await flushMicrotasks();
    expect(subscriber.delivers.flatMap((d) => d.events).map((e) => e.id)).toEqual(['dup-1']);
  });

  it('revokes immediately, drops queued events, sends ended notice, and defeats authorize/revoke races', async () => {
    const h = createHarness();
    const provider = h.addPlugin(
      makeManifest('provider-a', {
        provides: [
          {
            id: 'notes.store',
            version: '1.0.0',
            title: 'Notes',
            events: [{ id: 'note.updated', title: 'Updated' }],
          },
        ],
      })
    );
    const subA = h.addPlugin(
      makeManifest('sub-a', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );
    const subB = h.addPlugin(
      makeManifest('sub-b', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );

    let allowed = true;
    provider.setHandler(SERVICES_AUTHORIZE_METHOD, () => ({ allow: allowed }));
    provider.setHandler(SERVICES_SNAPSHOT_METHOD, () => {
      if (!allowed) {
        throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'denied');
      }
      return { data: { ok: true } };
    });

    const s1 = (await h.invokeRpc(subA, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-1',
    })) as { subscriptionId: string };

    // Pause subA delivery so event 1 stays in flight and event 2 stays queued.
    subA.pauseDeliveries();
    await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-1',
      id: 'e1',
      data: { n: 1 },
    });
    await flushMicrotasks(2);
    await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-1',
      id: 'e2',
      data: { n: 2 },
    });

    allowed = false;
    const revRes = (await h.invokeRpc(provider, SERVICES_REVOKE_METHOD, {
      service: 'notes.store',
      object: 'res-1',
      caller: 'sub-a',
    })) as { revoked: number };
    expect(revRes.revoked).toBe(1);

    subA.releaseDeliveries();
    await flushMicrotasks();

    // e2 must NOT have been delivered; ended notice must have been delivered once.
    const deliveredIds = subA.delivers.flatMap((d) => d.events).map((e) => e.id);
    expect(deliveredIds).toEqual(['e1']);
    const endedNotices = subA.delivers.filter((d) => d.ended !== undefined);
    expect(endedNotices).toEqual([
      { subscriptionId: s1.subscriptionId, events: [], ended: { reason: 'revoked' } },
    ]);

    // Re-subscribe and snapshot are denied.
    await expect(
      h.invokeRpc(subA, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
        object: 'res-1',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
    await expect(
      h.invokeRpc(subA, EVENTS_METHODS.snapshot, {
        source: serviceEventSource('notes.store'),
        object: 'res-1',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Authorize/revoke race: revoke arrives while authorize is still in flight.
    let resolveAuth!: (v: { allow: boolean }) => void;
    provider.setHandler(
      SERVICES_AUTHORIZE_METHOD,
      () =>
        new Promise<{ allow: boolean }>((resolve) => {
          resolveAuth = resolve;
        })
    );
    const pendingSub = h.invokeRpc(subB, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-1',
    });
    await flushMicrotasks(2);
    await h.invokeRpc(provider, SERVICES_REVOKE_METHOD, {
      service: 'notes.store',
      object: 'res-1',
      caller: 'sub-b',
    });
    resolveAuth({ allow: true });

    await expect(pendingSub).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });
    expect(h.bus.listSubscriptions((s) => s.pluginId === 'sub-b')).toHaveLength(0);
  });

  it('catches up missed events on reconnect and denies if provider changed its mind', async () => {
    const h = createHarness();
    const provider = h.addPlugin(
      makeManifest('provider-a', {
        provides: [
          {
            id: 'notes.store',
            version: '1.0.0',
            title: 'Notes',
            events: [{ id: 'note.updated', title: 'Updated' }],
          },
        ],
      })
    );
    let subSession = h.addPlugin(
      makeManifest('sub-a', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );
    let allowSub = true;
    provider.setHandler(SERVICES_AUTHORIZE_METHOD, () => ({ allow: allowSub }));

    await h.invokeRpc(subSession, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-1',
    });
    await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-1',
      id: 'e1',
      data: { n: 1 },
    });
    await flushMicrotasks();
    const lastCursor = subSession.delivers.flatMap((d) => d.events)[0]!.cursor;

    // Disconnect subscriber and publish e2, e3 while offline.
    subSession.close();
    await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-1',
      id: 'e2',
      data: { n: 2 },
    });
    await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-1',
      id: 'e3',
      data: { n: 3 },
    });

    // Reconnect with new session and catch up from lastCursor.
    subSession = new FakePluginSession('sub-a');
    h.sessions.set('sub-a', subSession);
    await h.invokeRpc(subSession, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-1',
      after: lastCursor,
    });
    await flushMicrotasks();
    expect(subSession.delivers.flatMap((d) => d.events).map((e) => e.id)).toEqual(['e2', 'e3']);

    // Disconnect again; provider revokes permission before reconnect.
    subSession.close();
    allowSub = false;
    subSession = new FakePluginSession('sub-a');
    h.sessions.set('sub-a', subSession);
    await expect(
      h.invokeRpc(subSession, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
        object: 'res-1',
        after: lastCursor,
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });
    expect(subSession.delivers).toHaveLength(0);
  });

  it('treats provider errors, unimplemented authorize, and timeout as denied', async () => {
    const h = createHarness({ requestTimeoutMs: 50 });
    const provider = h.addPlugin(
      makeManifest('provider-a', {
        provides: [
          {
            id: 'notes.store',
            version: '1.0.0',
            title: 'Notes',
            events: [{ id: 'note.updated', title: 'Updated' }],
          },
        ],
      })
    );
    const sub = h.addPlugin(
      makeManifest('sub-a', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );

    // 1. Unimplemented (no handler registered -> METHOD_NOT_FOUND)
    await expect(
      h.invokeRpc(sub, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
        object: 'res-1',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });

    // 2. Provider throws internal error
    provider.setHandler(SERVICES_AUTHORIZE_METHOD, () => {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, 'boom');
    });
    await expect(
      h.invokeRpc(sub, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
        object: 'res-1',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });

    // 3. Provider never responds (timeout)
    provider.setHandler(
      SERVICES_AUTHORIZE_METHOD,
      (_params, timeoutMs) =>
        new Promise((_resolve, reject) => {
          setTimeout(
            () => reject(new PluginRpcError(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT, 'timeout')),
            timeoutMs ?? 50
          );
        })
    );
    await expect(
      h.invokeRpc(sub, EVENTS_METHODS.subscribe, {
        source: serviceEventSource('notes.store'),
        object: 'res-1',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });
  });

  it('retains subscription across provider restart, emits gap on re-allow, and clears on caller disable', async () => {
    const h = createHarness();
    let provider = h.addPlugin(
      makeManifest('provider-a', {
        provides: [
          {
            id: 'notes.store',
            version: '1.0.0',
            title: 'Notes',
            events: [{ id: 'note.updated', title: 'Updated' }],
          },
        ],
      })
    );
    const subA = h.addPlugin(
      makeManifest('sub-a', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );
    const subB = h.addPlugin(
      makeManifest('sub-b', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );
    provider.setHandler(SERVICES_AUTHORIZE_METHOD, () => ({ allow: true }));

    await h.invokeRpc(subA, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-1',
    });
    await h.invokeRpc(subB, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-1',
    });

    // Provider crashes/stops: subscriptions remain but paused.
    provider.close();
    h.setPluginState('provider-a', { state: 'stopped' });
    const pausedSubs = h.bus.listSubscriptions();
    expect(pausedSubs).toHaveLength(2);
    expect(pausedSubs.every((s) => s.paused)).toBe(true);

    // Provider restarts: re-allows sub-a, denies sub-b.
    provider = new FakePluginSession('provider-a');
    provider.setHandler(SERVICES_AUTHORIZE_METHOD, (params) => {
      const ctx = params.context as { caller: string };
      return { allow: ctx.caller === 'sub-a' };
    });
    h.sessions.set('provider-a', provider);
    h.setPluginState('provider-a', { state: 'running' });
    await h.serviceEvents.handleProviderAvailable('provider-a');
    await flushMicrotasks();

    expect(subA.delivers.some((d) => d.gap?.reason === 'provider_restarted')).toBe(true);
    expect(subB.delivers.some((d) => d.ended?.reason === 'revoked')).toBe(true);

    // Disabling subscriber removes its subscriptions immediately.
    h.removePlugin('sub-a');
    expect(h.bus.listSubscriptions((s) => s.pluginId === 'sub-a')).toHaveLength(0);
  });

  it('isolates a slow subscriber from provider publish and other fast subscribers', async () => {
    const h = createHarness({ maxQueueEvents: 2 });
    const provider = h.addPlugin(
      makeManifest('provider-a', {
        provides: [
          {
            id: 'notes.store',
            version: '1.0.0',
            title: 'Notes',
            events: [{ id: 'note.updated', title: 'Updated' }],
          },
        ],
      })
    );
    const slowSub = h.addPlugin(
      makeManifest('slow-sub', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );
    const fastSub = h.addPlugin(
      makeManifest('fast-sub', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );
    provider.setHandler(SERVICES_AUTHORIZE_METHOD, () => ({ allow: true }));

    await h.invokeRpc(slowSub, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-1',
    });
    await h.invokeRpc(fastSub, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-1',
    });

    slowSub.pauseDeliveries();
    for (let i = 1; i <= 5; i += 1) {
      await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
        service: 'notes.store',
        event: 'note.updated',
        object: 'res-1',
        id: `ev-${i}`,
        data: { i },
      });
    }
    await flushMicrotasks();

    // Fast subscriber received all 5 events with no gap.
    expect(fastSub.delivers.flatMap((d) => d.events).map((e) => e.id)).toEqual([
      'ev-1',
      'ev-2',
      'ev-3',
      'ev-4',
      'ev-5',
    ]);
    expect(fastSub.delivers.some((d) => d.gap !== undefined)).toBe(false);

    // Slow subscriber overflows only its own queue.
    slowSub.releaseDeliveries();
    await flushMicrotasks();
    expect(slowSub.delivers.some((d) => d.gap?.reason === 'queue_overflow')).toBe(true);
  });

  it('captures pre-snapshot cursor so events published during snapshot are caught up, and isolates ring buffers per object', async () => {
    const h = createHarness({ maxBufferSize: 3 });
    const provider = h.addPlugin(
      makeManifest('provider-a', {
        provides: [
          {
            id: 'notes.store',
            version: '1.0.0',
            title: 'Notes',
            events: [{ id: 'note.updated', title: 'Updated' }],
          },
        ],
      })
    );
    const sub = h.addPlugin(
      makeManifest('sub-a', {
        uses: [{ id: 'notes.store', version: '^1.0.0', events: ['note.updated'] }],
      })
    );
    provider.setHandler(SERVICES_AUTHORIZE_METHOD, () => ({ allow: true }));

    // Publish 1 event on res-a, then overflow maxBufferSize (3) on res-b (10 events).
    const firstA = (await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-a',
      id: 'a-1',
      data: { v: 1 },
    })) as { cursor: string };
    for (let i = 1; i <= 10; i += 1) {
      await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
        service: 'notes.store',
        event: 'note.updated',
        object: 'res-b',
        id: `b-${i}`,
        data: { i },
      });
    }

    // Hold snapshot in flight while a-2 is published.
    let releaseSnap!: (v: { data: unknown }) => void;
    provider.setHandler(
      SERVICES_SNAPSHOT_METHOD,
      () =>
        new Promise((resolve) => {
          releaseSnap = resolve;
        })
    );
    const snapPromise = h.invokeRpc(sub, EVENTS_METHODS.snapshot, {
      source: serviceEventSource('notes.store'),
      object: 'res-a',
    });
    await flushMicrotasks(2);
    await h.invokeRpc(provider, SERVICES_PUBLISH_METHOD, {
      service: 'notes.store',
      event: 'note.updated',
      object: 'res-a',
      id: 'a-2',
      data: { v: 2 },
    });
    releaseSnap({ data: { v: 1 } });
    const snap = (await snapPromise) as { data: unknown; cursor: string };
    expect(snap).toEqual({ data: { v: 1 }, cursor: firstA.cursor });

    // Subscribing after snap.cursor must catch up a-2 with NO gap (res-b's 10 events did not evict res-a).
    await h.invokeRpc(sub, EVENTS_METHODS.subscribe, {
      source: serviceEventSource('notes.store'),
      object: 'res-a',
      after: snap.cursor,
    });
    await flushMicrotasks();
    expect(sub.delivers.some((d) => d.gap !== undefined)).toBe(false);
    expect(sub.delivers.flatMap((d) => d.events).map((e) => e.id)).toEqual(['a-2']);
  });
});
