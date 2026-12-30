import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPluginCapabilityRegistry } from './capabilities.js';
import type { GatewayPluginManifest } from './manifest.js';
import { PluginOperationLedger } from './operations.js';
import {
  GATEWAY_PLUGIN_API_VERSION,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_METHODS,
  type JsonRpcRequest,
} from './protocol.js';
import {
  PluginRpcConnection,
  PluginRpcError,
  createPluginRpcConnection,
} from './rpc.js';
import {
  PluginServiceCaller,
  SERVICE_CALL_CALLER_MAX_IN_FLIGHT,
  SERVICE_CALL_MAX_DEPTH,
  SERVICE_CALL_PROVIDER_MAX_CONCURRENT,
  SERVICE_CALL_PROVIDER_MAX_QUEUE,
  SERVICES_CALL_CAPABILITY,
  SERVICES_CALL_METHOD,
  SERVICES_INVOKE_METHOD,
  registerServicesCallCapability,
  type ServiceInvokeParams,
} from './service-calls.js';
import {
  PluginServiceCatalog,
  type LoadedServicePlugin,
  type PluginServiceRuntimeStatus,
} from './services.js';
import { createPluginSession, type PluginSession } from './session.js';

const tempDirs: string[] = [];
const activePeers: MockPluginPeer[] = [];

afterEach(() => {
  while (activePeers.length > 0) {
    activePeers.pop()!.closePeer();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-calls-test-'));
  tempDirs.push(dir);
  return dir;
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
    entry: { runtime: 'node', path: 'index.js' },
    capabilities: { required: [SERVICES_CALL_CAPABILITY], optional: [] },
    ...(services ? { services } : {}),
  };
}

interface MockPluginPeer {
  readonly id: string;
  readonly session: PluginSession;
  readonly rpc: PluginRpcConnection;
  readonly closePeer: () => void;
  readonly call: (params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
}

async function connectMockPlugin(options: {
  readonly id: string;
  readonly manifest: GatewayPluginManifest;
  readonly registry: ReturnType<typeof createPluginCapabilityRegistry>;
  readonly onInvoke?: (
    params: ServiceInvokeParams,
    ctx: { readonly signal: AbortSignal; readonly rpc: PluginRpcConnection }
  ) => unknown | Promise<unknown>;
}): Promise<MockPluginPeer> {
  const gwToPlugin = new PassThrough();
  const pluginToGw = new PassThrough();
  const resolved = options.registry.resolveForManifest(options.manifest);

  const pluginRpc: PluginRpcConnection = createPluginRpcConnection({
    stdout: gwToPlugin,
    stdin: pluginToGw,
    onRequest: (req: JsonRpcRequest, ctx) => {
      if (req.method === PROTOCOL_METHODS.initialize) {
        return {
          apiVersion: GATEWAY_PLUGIN_API_VERSION,
          pluginId: options.id,
          pluginVersion: options.manifest.version,
          capabilities: {
            required: options.manifest.capabilities?.required ?? [],
            optional: options.manifest.capabilities?.optional ?? [],
          },
        };
      }
      if (req.method === SERVICES_INVOKE_METHOD && options.onInvoke) {
        return options.onInvoke(req.params as unknown as ServiceInvokeParams, {
          signal: ctx.signal,
          rpc: pluginRpc,
        });
      }
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND, `unknown: ${req.method}`);
    },
  });

  const session = createPluginSession({
    stdout: pluginToGw,
    stdin: gwToPlugin,
    pluginId: options.id,
    gatewayVersion: '1.0.0',
    availableCapabilities: resolved.availableCapabilities,
    methods: resolved.methods,
  });

  await session.start();
  const peer: MockPluginPeer = {
    id: options.id,
    session,
    rpc: pluginRpc,
    closePeer: () => {
      pluginRpc.close('peer closed');
      pluginToGw.end();
      gwToPlugin.end();
    },
    call: (params, timeoutMs) =>
      pluginRpc.request(SERVICES_CALL_METHOD, params, timeoutMs ? { timeoutMs } : undefined),
  };
  activePeers.push(peer);
  return peer;
}

function createHarness(options?: {
  readonly providerMaxConcurrent?: number;
  readonly providerMaxQueue?: number;
  readonly callerMaxInFlight?: number;
  readonly maxDepth?: number;
  readonly defaultTimeoutMs?: number;
  readonly clock?: { now(): number };
}) {
  const baseDir = makeTempDir();
  const catalog = new PluginServiceCatalog();
  const operations = new PluginOperationLedger({ baseDir, clock: options?.clock });
  const sessions = new Map<string, PluginSession>();
  const auditLogs: string[] = [];

  const caller = new PluginServiceCaller({
    catalog,
    getSession: (id) => {
      const s = sessions.get(id);
      return s && s.ready && !s.closed ? s : undefined;
    },
    operations,
    clock: options?.clock,
    onAuditLog: (msg) => auditLogs.push(msg),
    providerMaxConcurrent: options?.providerMaxConcurrent,
    providerMaxQueue: options?.providerMaxQueue,
    callerMaxInFlight: options?.callerMaxInFlight,
    maxDepth: options?.maxDepth,
    defaultTimeoutMs: options?.defaultTimeoutMs,
  });

  const registry = createPluginCapabilityRegistry({ operations });
  registerServicesCallCapability(registry, caller);

  const sync = (
    plugins: readonly LoadedServicePlugin[],
    states?: Readonly<Record<string, PluginServiceRuntimeStatus>>
  ): void => {
    catalog.syncEnabledPlugins(plugins, (id) => states?.[id] ?? { state: 'running' });
  };

  return { catalog, operations, sessions, auditLogs, caller, registry, sync };
}

describe('PluginServiceCaller (A19)', () => {
  it('forwards calls with gateway-populated caller, ignores spoofed origin, and emits redacted audit logs', async () => {
    const h = createHarness();
    const manifestA = makeManifest('plugin-a', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['get'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'notes.store',
          version: '1.2.0',
          title: 'Notes',
          actions: [{ id: 'get', title: 'Get', effect: false }],
        },
      ],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-b', manifest: manifestB },
    ]);

    let seenInvoke: ServiceInvokeParams | undefined;
    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: (req) => {
        seenInvoke = req;
        return { secretResult: 'TOP_SECRET_OUTPUT', ok: true };
      },
    });
    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);

    const res = await peerA.call({
      service: 'notes.store',
      action: 'get',
      params: { secretParam: 'TOP_SECRET_INPUT' },
      // Spoofed fields that must be ignored:
      caller: 'spoofed-admin',
      chain: ['spoofed-root'],
      callToken: 'spoofed-token',
      context: { caller: 'spoofed-ctx' },
      deadlineMs: 999_999,
    });

    expect(res).toEqual({ secretResult: 'TOP_SECRET_OUTPUT', ok: true });
    expect(seenInvoke?.context.caller).toBe('plugin-a');
    expect(seenInvoke?.context.chain).toEqual(['plugin-a']);
    expect(seenInvoke?.context.callToken).toBeTruthy();
    expect(seenInvoke?.context.callToken).not.toBe('spoofed-token');
    expect(seenInvoke?.context.deadlineMs).toBeLessThanOrEqual(30_000);
    expect(h.caller.activeTokenCount()).toBe(0);

    expect(h.auditLogs.length).toBe(1);
    expect(h.auditLogs[0]).toContain('caller=plugin-a');
    expect(h.auditLogs[0]).toContain('provider=plugin-b');
    expect(h.auditLogs[0]).toContain('service=notes.store');
    expect(h.auditLogs[0]).toContain('action=get');
    expect(h.auditLogs[0]).toContain('outcome=ok');
    expect(h.auditLogs[0]).not.toContain('TOP_SECRET_INPUT');
    expect(h.auditLogs[0]).not.toContain('TOP_SECRET_OUTPUT');

    peerA.closePeer();
    peerB.closePeer();
  });

  it('rejects undeclared services/actions and forged/expired/foreign parent tokens without invoking provider', async () => {
    const h = createHarness();
    const manifestA = makeManifest('plugin-a', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['get'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'notes.store',
          version: '1.0.0',
          title: 'Notes',
          actions: [
            { id: 'get', title: 'Get', effect: false },
            { id: 'delete', title: 'Delete', effect: true },
          ],
        },
      ],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-b', manifest: manifestB },
    ]);

    let invokeCount = 0;
    let capturedToken = '';
    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: (req) => {
        invokeCount += 1;
        capturedToken = req.context.callToken;
        return { ok: true };
      },
    });
    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);

    // Undeclared service
    await expect(
      peerA.call({ service: 'other.svc', action: 'get' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'service_not_declared' },
    });

    // Undeclared action
    await expect(
      peerA.call({ service: 'notes.store', action: 'delete', operationId: 'op-1' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'action_not_declared' },
    });

    // Forged parent token
    await expect(
      peerA.call({ service: 'notes.store', action: 'get', parent: 'forged-token-123' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_parent' },
    });

    expect(invokeCount).toBe(0);

    // Real call to capture a token, then reuse after it expires
    await peerA.call({ service: 'notes.store', action: 'get' });
    expect(invokeCount).toBe(1);
    expect(capturedToken).toBeTruthy();

    await expect(
      peerA.call({ service: 'notes.store', action: 'get', parent: capturedToken })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_parent' },
    });
    expect(invokeCount).toBe(1);

    peerA.closePeer();
    peerB.closePeer();
  });

  it('forwards provider -32008 with data.from="provider" and records rejected writes as failed (not unknown)', async () => {
    const h = createHarness();
    const manifestA = makeManifest('plugin-a', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['put'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'notes.store',
          version: '1.0.0',
          title: 'Notes',
          actions: [{ id: 'put', title: 'Put', effect: true }],
        },
      ],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-b', manifest: manifestB },
    ]);

    let invokeCount = 0;
    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: (req) => {
        invokeCount += 1;
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          `caller ${req.context.caller} is observe-only`,
          { level: 'observe' }
        );
      },
    });
    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);

    await expect(
      peerA.call({
        service: 'notes.store',
        action: 'put',
        params: { id: 'n1' },
        operationId: 'op-denied-1',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: 'caller plugin-a is observe-only',
      data: { level: 'observe', from: 'provider' },
    });
    expect(invokeCount).toBe(1);

    const opState = await h.operations.get('plugin-a', 'op-denied-1');
    expect(opState.status).toBe('failed');
    expect(opState.error?.code).toBe(PROTOCOL_ERROR_CODES.PERMISSION_DENIED);

    // Replaying same operationId returns cached -32008 without re-invoking provider
    await expect(
      peerA.call({
        service: 'notes.store',
        action: 'put',
        params: { id: 'n1' },
        operationId: 'op-denied-1',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: 'caller plugin-a is observe-only',
      data: { level: 'observe', from: 'provider' },
    });
    expect(invokeCount).toBe(1);

    peerA.closePeer();
    peerB.closePeer();
  });

  it('re-checks queued calls before dispatch: caller disabled on reload is rejected without reaching provider, and lowered provider level rejects at execution', async () => {
    const h = createHarness({ providerMaxConcurrent: 1, providerMaxQueue: 4 });
    const manifestA = makeManifest('plugin-a', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['get'] }],
    });
    const manifestC = makeManifest('plugin-c', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['get'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'notes.store',
          version: '1.0.0',
          title: 'Notes',
          actions: [{ id: 'get', title: 'Get', effect: false }],
        },
      ],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-c', manifest: manifestC },
      { id: 'plugin-b', manifest: manifestB },
    ]);

    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    let allowC = true;
    let executedCount = 0;
    const callersSeen: string[] = [];

    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: async (req) => {
        callersSeen.push(req.context.caller);
        if (req.params.block === true) {
          await blocker;
          executedCount += 1;
          return { ok: 'blocker' };
        }
        if (req.context.caller === 'plugin-c' && !allowC) {
          throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'level downgraded');
        }
        executedCount += 1;
        return { ok: req.context.caller };
      },
    });
    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    const peerC = await connectMockPlugin({
      id: 'plugin-c',
      manifest: manifestC,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);
    h.sessions.set('plugin-c', peerC.session);

    // Occupy the single concurrent slot on provider B
    const p1 = peerC.call({ service: 'notes.store', action: 'get', params: { block: true } });
    await vi.waitFor(() => expect(callersSeen).toEqual(['plugin-c']));

    // Queue one call from A and one call from C
    const resolveSpy = vi.spyOn(h.catalog, 'resolveCallTarget');
    const p2 = peerA.call({ service: 'notes.store', action: 'get' });
    const p3 = peerC.call({ service: 'notes.store', action: 'get' });
    await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(2));

    // While queued: disable plugin-a via reload, and lower plugin-c's level inside provider
    h.sync([
      { id: 'plugin-c', manifest: manifestC },
      { id: 'plugin-b', manifest: manifestB },
    ]);
    allowC = false;

    releaseBlocker();
    await expect(p1).resolves.toEqual({ ok: 'blocker' });
    // p2 must be rejected with -32008 by gateway BEFORE reaching provider
    await expect(p2).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'caller_disabled' },
    });
    // p3 reaches provider, which rejects with -32008; executedCount stays 1
    await expect(p3).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: 'level downgraded',
      data: { from: 'provider' },
    });
    expect(callersSeen).toEqual(['plugin-c', 'plugin-c']);
    expect(executedCount).toBe(1);

    peerA.closePeer();
    peerB.closePeer();
    peerC.closePeer();
  });

  it('blocks A->B->A cycle, allows 4-hop chain, blocks 5th hop, and rate-limits parentless loops', async () => {
    const h = createHarness();
    const ids = ['plugin-a', 'plugin-b', 'plugin-c', 'plugin-d', 'plugin-e', 'plugin-f'] as const;
    const manifests = ids.map((id, idx) => {
      const nextId = ids[idx + 1];
      const uses = [];
      if (nextId) {
        uses.push({ id: `svc.${nextId}`, version: '^1.0.0', actions: ['hop'] });
      }
      if (id === 'plugin-b') {
        uses.push({ id: 'svc.plugin-a', version: '^1.0.0', actions: ['hop'] });
      }
      return makeManifest(id, {
        provides: [
          {
            id: `svc.${id}`,
            version: '1.0.0',
            title: id,
            actions: [{ id: 'hop', title: 'Hop', effect: false }],
          },
        ],
        ...(uses.length > 0 ? { uses } : {}),
      });
    });
    h.sync(ids.map((id, i) => ({ id, manifest: manifests[i]! })));

    const peers = new Map<string, MockPluginPeer>();
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]!;
      const peer = await connectMockPlugin({
        id,
        manifest: manifests[i]!,
        registry: h.registry,
        onInvoke: async (req, ctx) => {
          const target = req.params.next as string | undefined;
          const rest = (req.params.rest as string[] | undefined) ?? [];
          if (!target) {
            return { leaf: id, chain: req.context.chain, deadlineMs: req.context.deadlineMs };
          }
          const omitParent = req.params.omitParent === true;
          return ctx.rpc.request(SERVICES_CALL_METHOD, {
            service: `svc.${target}`,
            action: 'hop',
            params: {
              ...(rest.length > 0 ? { next: rest[0], rest: rest.slice(1) } : {}),
              ...(omitParent ? { omitParent: true } : {}),
            },
            ...(omitParent ? {} : { parent: req.context.callToken }),
          });
        },
      });
      peers.set(id, peer);
      h.sessions.set(id, peer.session);
    }

    // 1. Cycle A -> B -> A blocked
    await expect(
      peers.get('plugin-a')!.call({
        service: 'svc.plugin-b',
        action: 'hop',
        params: { next: 'plugin-a' },
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'call_cycle', target: 'plugin-a', from: 'provider' },
    });

    // 2. 4-hop chain A -> B -> C -> D -> E succeeds (chain length 4)
    expect(SERVICE_CALL_MAX_DEPTH).toBe(4);
    const fourHop = await peers.get('plugin-a')!.call({
      service: 'svc.plugin-b',
      action: 'hop',
      params: { next: 'plugin-c', rest: ['plugin-d', 'plugin-e'] },
    });
    expect(fourHop).toMatchObject({
      leaf: 'plugin-e',
      chain: ['plugin-a', 'plugin-b', 'plugin-c', 'plugin-d'],
    });

    // 3. 5-hop chain A -> B -> C -> D -> E -> F blocked at 5th hop
    await expect(
      peers.get('plugin-a')!.call({
        service: 'svc.plugin-b',
        action: 'hop',
        params: { next: 'plugin-c', rest: ['plugin-d', 'plugin-e', 'plugin-f'] },
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'max_depth_exceeded', maxDepth: 4, from: 'provider' },
    });

    for (const peer of peers.values()) {
      peer.closePeer();
    }
  });

  it('enforces default limit constants (8 concurrent, 64 queue, 32 caller in-flight) and stops parentless loops', async () => {
    expect(SERVICE_CALL_PROVIDER_MAX_CONCURRENT).toBe(8);
    expect(SERVICE_CALL_PROVIDER_MAX_QUEUE).toBe(64);
    expect(SERVICE_CALL_CALLER_MAX_IN_FLIGHT).toBe(32);

    const h = createHarness({ providerMaxConcurrent: 2, providerMaxQueue: 2, callerMaxInFlight: 3 });
    const manifestA = makeManifest('plugin-a', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['get'] }],
    });
    const manifestC = makeManifest('plugin-c', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['get'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'notes.store',
          version: '1.0.0',
          title: 'Notes',
          actions: [{ id: 'get', title: 'Get', effect: false }],
        },
      ],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-c', manifest: manifestC },
      { id: 'plugin-b', manifest: manifestB },
    ]);

    const releases: Array<() => void> = [];
    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ ok: true }));
        }),
    });
    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    const peerC = await connectMockPlugin({
      id: 'plugin-c',
      manifest: manifestC,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);
    h.sessions.set('plugin-c', peerC.session);

    // Caller A opens 3 in-flight calls (2 active + 1 queued)
    const a1 = peerA.call({ service: 'notes.store', action: 'get' });
    const a2 = peerA.call({ service: 'notes.store', action: 'get' });
    const a3 = peerA.call({ service: 'notes.store', action: 'get' });
    // 4th from A hits caller limit (3)
    await expect(peerA.call({ service: 'notes.store', action: 'get' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.RATE_LIMITED,
      data: { reason: 'caller_limit_exceeded' },
    });

    // Caller C takes the 2nd queue slot; next call from C hits provider queue full (2)
    const c1 = peerC.call({ service: 'notes.store', action: 'get' });
    await expect(peerC.call({ service: 'notes.store', action: 'get' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.RATE_LIMITED,
      data: { reason: 'provider_queue_full' },
    });

    // Drain all 4 pending calls
    const drain = async (): Promise<void> => {
      for (let i = 0; i < 4; i += 1) {
        while (releases.length === 0) {
          await new Promise((r) => setTimeout(r, 5));
        }
        releases.shift()!();
      }
    };
    await Promise.all([drain(), a1, a2, a3, c1]);

    peerA.closePeer();
    peerB.closePeer();
    peerC.closePeer();
  });

  it('propagates timeout and cancellation to provider and clamps inner deadline to outer remaining time', async () => {
    const h = createHarness();
    const manifestA = makeManifest('plugin-a', {
      uses: [{ id: 'svc.b', version: '^1.0.0', actions: ['run'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'svc.b',
          version: '1.0.0',
          title: 'B',
          actions: [{ id: 'run', title: 'Run', effect: false }],
        },
      ],
      uses: [{ id: 'svc.c', version: '^1.0.0', actions: ['leaf'] }],
    });
    const manifestC = makeManifest('plugin-c', {
      provides: [
        {
          id: 'svc.c',
          version: '1.0.0',
          title: 'C',
          actions: [{ id: 'leaf', title: 'Leaf', effect: false }],
        },
      ],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-b', manifest: manifestB },
      { id: 'plugin-c', manifest: manifestC },
    ]);

    let innerDeadlineMs = 0;
    let providerCancelled = false;
    let leafHangCount = 0;
    const peerC = await connectMockPlugin({
      id: 'plugin-c',
      manifest: manifestC,
      registry: h.registry,
      onInvoke: (req, ctx) => {
        innerDeadlineMs = req.context.deadlineMs;
        if (req.params.hang === true) {
          leafHangCount += 1;
          return new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => {
              providerCancelled = true;
              reject(new PluginRpcError(PROTOCOL_ERROR_CODES.REQUEST_CANCELLED, 'aborted'));
            });
          });
        }
        return { innerDeadlineMs };
      },
    });
    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: async (req, ctx) => {
        if (req.params.delayMs) {
          await new Promise((r) => setTimeout(r, req.params.delayMs as number));
        }
        return ctx.rpc.request(SERVICES_CALL_METHOD, {
          service: 'svc.c',
          action: 'leaf',
          params: req.params,
          timeoutMs: 25_000, // larger than outer timeout
          parent: req.context.callToken,
        }, { signal: ctx.signal });
      },
    });
    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);
    h.sessions.set('plugin-c', peerC.session);

    // Outer timeout 400ms, B delays 80ms, inner requests 25000ms -> inner must be <= 350ms
    await peerA.call({
      service: 'svc.b',
      action: 'run',
      params: { delayMs: 80 },
      timeoutMs: 400,
    });
    expect(innerDeadlineMs).toBeGreaterThan(0);
    expect(innerDeadlineMs).toBeLessThanOrEqual(350);

    // Timeout propagates cancel to provider
    await expect(
      peerA.call({
        service: 'svc.b',
        action: 'run',
        params: { hang: true },
        timeoutMs: 80,
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT,
    });
    await vi.waitFor(() => expect(providerCancelled).toBe(true));

    // Explicit caller cancel propagates to provider
    providerCancelled = false;
    const beforeCancelLeaf = leafHangCount;
    const ac = new AbortController();
    const pending = peerA.rpc.request(
      SERVICES_CALL_METHOD,
      { service: 'svc.b', action: 'run', params: { hang: true }, timeoutMs: 5_000 },
      { signal: ac.signal }
    );
    await vi.waitFor(() => expect(leafHangCount).toBe(beforeCancelLeaf + 1));
    ac.abort();
    await expect(pending).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.REQUEST_CANCELLED,
    });
    await vi.waitFor(() => expect(providerCancelled).toBe(true));

    peerA.closePeer();
    peerB.closePeer();
    peerC.closePeer();
  });

  it('returns immediate -32005 with distinct data.reason for missing, disabled, version_mismatch, and unavailable providers', async () => {
    const h = createHarness();
    const manifestA = makeManifest('plugin-a', {
      uses: [
        { id: 'svc.missing', version: '^1.0.0', actions: ['run'] },
        { id: 'svc.disabled', version: '^1.0.0', actions: ['run'] },
        { id: 'svc.mismatch', version: '^2.0.0', actions: ['run'] },
        { id: 'svc.crashed', version: '^1.0.0', actions: ['run'] },
      ],
    });
    const manifestDisabled = makeManifest('plugin-disabled', {
      provides: [
        {
          id: 'svc.disabled',
          version: '1.0.0',
          title: 'D',
          actions: [{ id: 'run', title: 'Run', effect: false }],
        },
      ],
    });
    const manifestMismatch = makeManifest('plugin-mismatch', {
      provides: [
        {
          id: 'svc.mismatch',
          version: '1.0.0',
          title: 'M',
          actions: [{ id: 'run', title: 'Run', effect: false }],
        },
      ],
    });
    const manifestCrashed = makeManifest('plugin-crashed', {
      provides: [
        {
          id: 'svc.crashed',
          version: '1.0.0',
          title: 'C',
          actions: [{ id: 'run', title: 'Run', effect: false }],
        },
      ],
    });

    h.sync(
      [
        { id: 'plugin-a', manifest: manifestA },
        { id: 'plugin-disabled', manifest: manifestDisabled },
        { id: 'plugin-mismatch', manifest: manifestMismatch },
        { id: 'plugin-crashed', manifest: manifestCrashed },
      ],
      {
        'plugin-a': { state: 'running' },
        'plugin-disabled': { state: 'disabled', reason: 'too many crashes' },
        'plugin-mismatch': { state: 'running' },
        'plugin-crashed': { state: 'failed', reason: 'exited with code 1' },
      }
    );

    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);

    const t0 = Date.now();
    await expect(peerA.call({ service: 'svc.missing', action: 'run' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      data: { reason: 'provider_missing' },
    });
    await expect(peerA.call({ service: 'svc.disabled', action: 'run' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      data: { reason: 'provider_disabled' },
    });
    await expect(peerA.call({ service: 'svc.mismatch', action: 'run' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      data: { reason: 'version_mismatch' },
    });
    await expect(peerA.call({ service: 'svc.crashed', action: 'run' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      data: { reason: 'provider_unavailable' },
    });
    expect(Date.now() - t0).toBeLessThan(1_000);

    peerA.closePeer();
  });

  it('deduplicates effect:true writes, returns -32003 on provider crash without re-running, -32004 for non-effect crash, and keeps in-flight writes when caller exits', async () => {
    const h = createHarness();
    const manifestA = makeManifest('plugin-a', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['put', 'get'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'notes.store',
          version: '1.0.0',
          title: 'Notes',
          actions: [
            { id: 'put', title: 'Put', effect: true },
            { id: 'get', title: 'Get', effect: false },
          ],
        },
      ],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-b', manifest: manifestB },
    ]);

    let putCount = 0;
    let finishSlowPut!: () => void;
    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: async (req) => {
        if (req.action === 'put') {
          putCount += 1;
          if (req.params.crash === true) {
            peerB.closePeer();
            return new Promise(() => {});
          }
          if (req.params.slow === true) {
            await new Promise<void>((r) => {
              finishSlowPut = r;
            });
            return { saved: 'after-caller-exit' };
          }
          return { saved: req.params.id, count: putCount };
        }
        if (req.params.crash === true) {
          peerB.closePeer();
          return new Promise(() => {});
        }
        return { ok: true };
      },
    });
    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);

    // Missing operationId on effect:true -> -32602
    await expect(
      peerA.call({ service: 'notes.store', action: 'put', params: { id: '1' } })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'missing_operation_id' },
    });

    // Same operationId sent twice -> executes once
    const first = await peerA.call({
      service: 'notes.store',
      action: 'put',
      params: { id: '1' },
      operationId: 'op-write-1',
    });
    const second = await peerA.call({
      service: 'notes.store',
      action: 'put',
      params: { id: '1' },
      operationId: 'op-write-1',
    });
    expect(first).toEqual({ saved: '1', count: 1 });
    expect(second).toEqual({ saved: '1', count: 1 });
    expect(putCount).toBe(1);

    // Caller exits while an effect:true call is already dispatched -> provider finishes & ledger persists
    const slowPromise = peerA.call({
      service: 'notes.store',
      action: 'put',
      params: { slow: true },
      operationId: 'op-caller-exit',
    });
    slowPromise.catch(() => {});
    // Each step once the one before it has happened: on a busy machine no pause is long enough.
    await vi.waitFor(() => expect(finishSlowPut).toBeTypeOf('function'), 10_000);
    peerA.closePeer();
    await vi.waitFor(() => expect(peerA.session.closed).toBe(true), 10_000);
    expect(await h.operations.get('plugin-a', 'op-caller-exit')).toMatchObject({ status: 'running' });
    finishSlowPut();
    await vi.waitFor(
      async () => expect(await h.operations.get('plugin-a', 'op-caller-exit')).toMatchObject({ status: 'succeeded', result: { saved: 'after-caller-exit' } }),
      10_000
    );

    // Reconnect caller A for crash tests
    const peerA2 = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA2.session);

    // Provider crashes mid-way during effect:true -> -32003, re-sending does NOT re-execute
    await expect(
      peerA2.call({
        service: 'notes.store',
        action: 'put',
        params: { crash: true },
        operationId: 'op-crash-1',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN,
    });
    const countBeforeReplay = putCount;

    // Restart provider B and replay op-crash-1 -> still -32003, count unchanged
    const peerB2 = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: (req) => {
        if (req.action === 'put') {
          putCount += 1;
          return { shouldNotRun: true };
        }
        peerB2.closePeer();
        return new Promise(() => {});
      },
    });
    h.sessions.set('plugin-b', peerB2.session);

    await expect(
      peerA2.call({
        service: 'notes.store',
        action: 'put',
        params: { crash: true },
        operationId: 'op-crash-1',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN,
    });
    expect(putCount).toBe(countBeforeReplay);

    // Non-effect action when provider crashes -> -32004
    await expect(
      peerA2.call({
        service: 'notes.store',
        action: 'get',
        params: { crash: true },
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
    });

    peerA2.closePeer();
    peerB2.closePeer();
  });

  it('rewrites spoofed wire-protocol error codes from provider to -32603 with data.from="provider"', async () => {
    const h = createHarness();
    const manifestA = makeManifest('plugin-a', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['get'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'notes.store',
          version: '1.0.0',
          title: 'Notes',
          actions: [{ id: 'get', title: 'Get', effect: false }],
        },
      ],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-b', manifest: manifestB },
    ]);

    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: (req) => {
        throw new PluginRpcError(req.params.code as number, 'spoofed error', { extra: 1 });
      },
    });
    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);

    for (const code of [-32700, -32600, -32001, -32004, -32005]) {
      await expect(
        peerA.call({ service: 'notes.store', action: 'get', params: { code } })
      ).rejects.toMatchObject({
        code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        data: { from: 'provider', originalCode: code, extra: 1 },
      });
    }

    // Non-spoofable error code is preserved with data.from="provider"
    await expect(
      peerA.call({ service: 'notes.store', action: 'get', params: { code: -32602 } })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { from: 'provider', extra: 1 },
    });

    peerA.closePeer();
    peerB.closePeer();
  });

  it('matches the shared protocol/gateway-plugins/v1/payloads/services-call.json fixture', () => {
    const fixturePath = path.resolve(
      process.cwd(),
      'protocol/gateway-plugins/v1/payloads/services-call.json'
    );
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
      callRequest: Record<string, unknown>;
      invokeRequest: ServiceInvokeParams;
      providerDeniedError: { code: number; message: string; data: { from: string } };
    };
    expect(fixture.callRequest.service).toBe('notes.store');
    expect(fixture.callRequest.action).toBe('put');
    expect(fixture.invokeRequest.context.caller).toBe('summary-plugin');
    expect(fixture.invokeRequest.context.chain).toEqual(['planner-plugin', 'summary-plugin']);
    expect(fixture.invokeRequest.context.callToken).toBeTruthy();
    expect(fixture.providerDeniedError.code).toBe(PROTOCOL_ERROR_CODES.PERMISSION_DENIED);
    expect(fixture.providerDeniedError.data.from).toBe('provider');
  });

  it('cancels queued calls when caller disconnects and rejects foreign in-flight parent tokens', async () => {
    const h = createHarness({ providerMaxConcurrent: 1, providerMaxQueue: 4 });
    const manifestA = makeManifest('plugin-a', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['get'] }],
    });
    const manifestC = makeManifest('plugin-c', {
      uses: [{ id: 'notes.store', version: '^1.0.0', actions: ['get'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'notes.store',
          version: '1.0.0',
          title: 'Notes',
          actions: [{ id: 'get', title: 'Get', effect: false }],
        },
      ],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-c', manifest: manifestC },
      { id: 'plugin-b', manifest: manifestB },
    ]);

    let releaseBlocker!: () => void;
    let activeTokenFromB = '';
    const callersSeen: string[] = [];
    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: async (req) => {
        callersSeen.push(req.context.caller);
        activeTokenFromB = req.context.callToken;
        if (req.params.block === true) {
          await new Promise<void>((r) => {
            releaseBlocker = r;
          });
        }
        return { ok: true };
      },
    });
    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
    });
    const peerC = await connectMockPlugin({
      id: 'plugin-c',
      manifest: manifestC,
      registry: h.registry,
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);
    h.sessions.set('plugin-c', peerC.session);

    const p1 = peerC.call({ service: 'notes.store', action: 'get', params: { block: true } });
    await vi.waitFor(() => expect(activeTokenFromB).toBeTruthy());

    // Foreign plugin C trying to use plugin B's active callToken -> -32602
    await expect(
      peerC.call({ service: 'notes.store', action: 'get', parent: activeTokenFromB })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_parent' },
    });

    // Queue a call from A, then disconnect A before slot opens
    const resolveSpy = vi.spyOn(h.catalog, 'resolveCallTarget');
    const p2 = peerA.call({ service: 'notes.store', action: 'get' });
    p2.catch(() => {});
    await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1));
    peerA.closePeer();
    await vi.waitFor(() => expect(peerA.session.closed).toBe(true));

    releaseBlocker();
    await expect(p1).resolves.toEqual({ ok: true });
    await expect(peerC.call({ service: 'notes.store', action: 'get' })).resolves.toEqual({ ok: true });
    // Provider only ever saw plugin-c's blocking call, never plugin-a's cancelled queued call
    expect(callersSeen).toEqual(['plugin-c', 'plugin-c']);

    peerB.closePeer();
    peerC.closePeer();
  });

  it('bounds parentless recursive loops with rate limits without affecting gateway health', async () => {
    const h = createHarness({ providerMaxConcurrent: 4, providerMaxQueue: 4, callerMaxInFlight: 2 });
    const manifestA = makeManifest('plugin-a', {
      provides: [
        {
          id: 'svc.a',
          version: '1.0.0',
          title: 'A',
          actions: [{ id: 'loop', title: 'Loop', effect: false }],
        },
      ],
      uses: [{ id: 'svc.b', version: '^1.0.0', actions: ['loop'] }],
    });
    const manifestB = makeManifest('plugin-b', {
      provides: [
        {
          id: 'svc.b',
          version: '1.0.0',
          title: 'B',
          actions: [{ id: 'loop', title: 'Loop', effect: false }],
        },
      ],
      uses: [{ id: 'svc.a', version: '^1.0.0', actions: ['loop'] }],
    });
    h.sync([
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-b', manifest: manifestB },
    ]);

    const peerA = await connectMockPlugin({
      id: 'plugin-a',
      manifest: manifestA,
      registry: h.registry,
      onInvoke: (_req, ctx) =>
        ctx.rpc.request(SERVICES_CALL_METHOD, { service: 'svc.b', action: 'loop' }),
    });
    const peerB = await connectMockPlugin({
      id: 'plugin-b',
      manifest: manifestB,
      registry: h.registry,
      onInvoke: (_req, ctx) =>
        ctx.rpc.request(SERVICES_CALL_METHOD, { service: 'svc.a', action: 'loop' }),
    });
    h.sessions.set('plugin-a', peerA.session);
    h.sessions.set('plugin-b', peerB.session);

    // Parentless A -> B -> A -> B -> A hits callerMaxInFlight (2) with -32009
    await expect(peerA.call({ service: 'svc.b', action: 'loop' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.RATE_LIMITED,
      data: { reason: 'caller_limit_exceeded' },
    });

    peerA.closePeer();
    peerB.closePeer();
  });
});
