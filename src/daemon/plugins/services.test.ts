import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginEventBus, type PluginEvent, type PluginEventSession } from './events.js';
import { parseGatewayPluginManifest, type GatewayPluginManifest } from './manifest.js';
import {
  PluginServiceCatalog,
  SERVICES_DISCOVER_CAPABILITY,
  SERVICES_EVENT_SOURCE,
  SERVICES_METHODS,
  analyzePluginServices,
  type ServicesListResult,
} from './services.js';
import {
  GatewayPluginSupervisor,
  type GatewayPluginSupervisorConfig,
} from './supervisor.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PAYLOAD_FIXTURE = path.join(
  REPO_ROOT,
  'protocol/gateway-plugins/v1/payloads/services-list.json'
);

const activeSupervisors: GatewayPluginSupervisor[] = [];
const tempDirs: string[] = [];

function trackSupervisor(sup: GatewayPluginSupervisor): GatewayPluginSupervisor {
  activeSupervisors.push(sup);
  return sup;
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeSupervisors.length > 0) {
    const sup = activeSupervisors.pop()!;
    await sup.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeManifest(
  id: string,
  extra: Partial<GatewayPluginManifest> = {}
): GatewayPluginManifest {
  const parsed = parseGatewayPluginManifest({
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    ...extra,
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.manifest;
}

function createFakeEventSession(pluginId: string): {
  session: PluginEventSession;
  delivered: PluginEvent[];
} {
  const delivered: PluginEvent[] = [];
  const session: PluginEventSession = {
    pluginId,
    closed: false,
    async request<TResult = unknown>(
      method: string,
      params?: Record<string, unknown>
    ): Promise<TResult> {
      if (method === 'events.deliver' && params && Array.isArray(params.events)) {
        delivered.push(...(params.events as PluginEvent[]));
      }
      return {} as TResult;
    },
  };
  return { session, delivered };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

function writeServicePlugin(
  root: string,
  dirName: string,
  manifest: Record<string, unknown>,
  options: { crashFlagFile?: string; probeFile?: string } = {}
): string {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fleetherd-gateway-plugin.json'),
    JSON.stringify(manifest, null, 2)
  );
  const script = `
import fs from 'node:fs';
import readline from 'node:readline';

const crashFlag = ${JSON.stringify(options.crashFlagFile ?? '')};
const probeFile = ${JSON.stringify(options.probeFile ?? '')};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextId = 1;
const pending = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

function callGateway(method, params) {
  const id = 'p-' + (nextId++);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function record(entry) {
  if (!probeFile) return;
  fs.appendFileSync(probeFile, JSON.stringify(entry) + '\\n');
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      if (msg.error) p.reject(msg.error);
      else p.resolve(msg.result);
    }
    return;
  }
  if (msg.method === 'protocol.initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        apiVersion: 1,
        pluginId: ${JSON.stringify(manifest.id)},
        pluginVersion: ${JSON.stringify(manifest.version ?? '1.0.0')},
        capabilities: {
          required: ${JSON.stringify((manifest.capabilities as { required?: string[] } | undefined)?.required ?? [])},
          optional: ${JSON.stringify((manifest.capabilities as { optional?: string[] } | undefined)?.optional ?? [])},
        },
      },
    });
    return;
  }
  if (msg.method === 'protocol.initialized') {
    if (crashFlag && fs.existsSync(crashFlag)) {
      fs.unlinkSync(crashFlag);
      process.exit(1);
    }
    const granted = msg.params?.grantedCapabilities ?? [];
    if (granted.includes('events.subscribe')) {
      await callGateway('events.subscribe', { source: 'gateway.services' });
    }
    if (granted.includes('services.discover')) {
      const list = await callGateway('services.list', {});
      record({ kind: 'init_list', list });
    }
    return;
  }
  if (msg.method === 'events.deliver') {
    record({ kind: 'deliver', events: msg.params?.events ?? [] });
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'probe.list') {
    try {
      const list = await callGateway('services.list', msg.params ?? {});
      send({ jsonrpc: '2.0', id: msg.id, result: list });
    } catch (err) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err?.message ?? err) } });
    }
    return;
  }
  if (msg.method === 'probe.crash') {
    send({ jsonrpc: '2.0', id: msg.id, result: { crashing: true } });
    setTimeout(() => process.exit(1), 10);
    return;
  }
  if (msg.method === 'protocol.ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'protocol.shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
});
`;
  fs.writeFileSync(path.join(dir, 'index.mjs'), script);
  return dir;
}

function makeConfig(
  plugins: Array<{ path: string; enabled: boolean }>
): GatewayPluginSupervisorConfig {
  return {
    agents: [],
    platforms: {},
    plugins,
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  stepMs = 20
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('timed out waiting for condition');
}

describe('PluginServiceCatalog & analyzePluginServices (A18)', () => {
  it('handles duplicate providers (first wins), version mismatch, and missing providers consistently', () => {
    const first = {
      id: 'provider-one',
      manifest: makeManifest('provider-one', {
        services: {
          provides: [
            {
              id: 'notes.store',
              version: '1.2.0',
              title: 'Notes Store',
              actions: [
                { id: 'get', title: 'Get', effect: false },
                { id: 'put', title: 'Put', effect: true },
              ],
              events: [{ id: 'changed', title: 'Changed' }],
            },
          ],
        },
      }),
    };
    const duplicate = {
      id: 'provider-two',
      manifest: makeManifest('provider-two', {
        services: {
          provides: [
            { id: 'notes.store', version: '2.0.0', title: 'Duplicate Notes' },
          ],
        },
      }),
    };
    const consumer = {
      id: 'consumer-a',
      manifest: makeManifest('consumer-a', {
        services: {
          uses: [
            { id: 'notes.store', version: '^1.0.0', actions: ['get', 'delete'], events: ['changed', 'missing'] },
            { id: 'notes.v2', version: '^2.0.0' },
          ],
        },
      }),
    };
    const wrongVersion = {
      id: 'consumer-b',
      manifest: makeManifest('consumer-b', {
        services: {
          uses: [{ id: 'notes.store', version: '^2.0.0', actions: ['get'] }],
        },
      }),
    };

    const analysis = analyzePluginServices([first, duplicate, consumer, wrongVersion]);
    expect(analysis.providers.get('notes.store')?.pluginId).toBe('provider-one');
    expect(analysis.diagnosticsByPlugin.get('provider-two')).toEqual([
      expect.objectContaining({
        kind: 'duplicate_service',
        serviceId: 'notes.store',
        providerId: 'provider-one',
      }),
    ]);
    expect(analysis.diagnosticsByPlugin.get('consumer-a')).toEqual([
      expect.objectContaining({
        kind: 'missing_provider',
        serviceId: 'notes.v2',
        optional: false,
      }),
    ]);
    expect(analysis.diagnosticsByPlugin.get('consumer-b')).toEqual([
      expect.objectContaining({
        kind: 'version_mismatch',
        serviceId: 'notes.store',
        providerId: 'provider-one',
        requiredVersion: '^2.0.0',
        providerVersion: '1.2.0',
      }),
    ]);

    const catalog = new PluginServiceCatalog();
    catalog.syncEnabledPlugins([first, duplicate, consumer, wrongVersion], () => ({ state: 'running' }));

    const listA = catalog.listForPlugin('consumer-a');
    expect(listA.services).toEqual([
      {
        id: 'notes.store',
        optional: false,
        requiredVersion: '^1.0.0',
        status: 'available',
        providerId: 'provider-one',
        version: '1.2.0',
        title: 'Notes Store',
        actions: [{ id: 'get', title: 'Get', effect: false }],
        events: [{ id: 'changed', title: 'Changed' }],
      },
      {
        id: 'notes.v2',
        optional: false,
        requiredVersion: '^2.0.0',
        status: 'missing',
        reason: 'no enabled plugin provides service "notes.v2"',
        actions: [],
        events: [],
      },
    ]);

    const listB = catalog.listForPlugin('consumer-b');
    expect(listB.services[0]).toMatchObject({
      id: 'notes.store',
      status: 'version_mismatch',
      providerId: 'provider-one',
      version: '1.2.0',
      requiredVersion: '^2.0.0',
      actions: [],
      events: [],
    });
    expect(listB.services[0]?.reason).toContain('^2.0.0');
    expect(listB.services[0]?.reason).toContain('1.2.0');
  });

  it('hides undeclared services from services.list, live events, cursor replay, and snapshot', async () => {
    const bus = new PluginEventBus({ generation: 'g1' });
    const catalog = new PluginServiceCatalog();
    catalog.attachEventBus(bus);

    const secretProvider = {
      id: 'secret-provider',
      manifest: makeManifest('secret-provider', {
        services: { provides: [{ id: 'secret.vault', version: '1.0.0', title: 'Vault' }] },
      }),
    };
    const publicProvider = {
      id: 'public-provider',
      manifest: makeManifest('public-provider', {
        services: { provides: [{ id: 'public.notes', version: '1.0.0', title: 'Notes' }] },
      }),
    };
    const consumer = {
      id: 'consumer-one',
      manifest: makeManifest('consumer-one', {
        services: { uses: [{ id: 'public.notes', version: '^1.0.0' }] },
      }),
    };

    catalog.syncEnabledPlugins([consumer], () => ({ state: 'running' }));
    const subSession = createFakeEventSession('consumer-one');
    const sub = bus.subscribe(subSession.session, { source: SERVICES_EVENT_SOURCE });

    // Enable both providers
    catalog.syncEnabledPlugins([consumer, secretProvider, publicProvider], () => ({
      state: 'running',
    }));
    await flushMicrotasks();

    // Consumer must NOT see secret.vault in services.list (with or without id filter)
    expect(catalog.listForPlugin('consumer-one').services.map((s) => s.id)).toEqual(['public.notes']);
    expect(catalog.listForPlugin('consumer-one', 'secret.vault').services).toEqual([]);

    // Live events only contain public.notes
    expect(subSession.delivered.map((e) => e.object)).toEqual(['public.notes']);

    // Snapshot for undeclared service reveals nothing
    const secretSnap = await bus.snapshot(SERVICES_EVENT_SOURCE, 'secret.vault', 'consumer-one');
    expect(secretSnap.data).toEqual({ services: [] });

    // Cursor catch-up replay from before providers were added must also filter out secret.vault
    const replaySession = createFakeEventSession('consumer-one');
    bus.subscribe(replaySession.session, { source: SERVICES_EVENT_SOURCE, after: sub.cursor });
    await flushMicrotasks();
    expect(replaySession.delivered.map((e) => e.object)).toEqual(['public.notes']);
  });

  it('matches the shared protocol/gateway-plugins/v1/payloads/services-list.json fixture', () => {
    const fixture = JSON.parse(fs.readFileSync(PAYLOAD_FIXTURE, 'utf8')) as ServicesListResult;
    const notes = {
      id: 'notes-plugin',
      manifest: makeManifest('notes-plugin', {
        services: {
          provides: [
            {
              id: 'notes.store',
              version: '1.2.0',
              title: 'Notes Store',
              actions: [
                { id: 'get', title: 'Read Note', effect: false },
                { id: 'put', title: 'Save Note', effect: true },
              ],
              events: [{ id: 'changed', title: 'Note Changed' }],
            },
          ],
        },
      }),
    };
    const search = {
      id: 'search-plugin',
      manifest: makeManifest('search-plugin', {
        services: {
          provides: [
            {
              id: 'search.index',
              version: '1.4.0',
              title: 'Search Index',
              actions: [{ id: 'query', title: 'Run Query', effect: false }],
            },
          ],
        },
      }),
    };
    const metrics = {
      id: 'metrics-plugin',
      manifest: makeManifest('metrics-plugin', {
        services: {
          provides: [{ id: 'metrics.sink', version: '1.5.0', title: 'Metrics Sink' }],
        },
      }),
    };
    const consumer = {
      id: 'consumer-plugin',
      manifest: makeManifest('consumer-plugin', {
        services: {
          uses: [
            { id: 'notes.store', version: '^1.0.0', actions: ['get', 'put'], events: ['changed'] },
            { id: 'search.index', version: '>=1.0.0 <2.0.0', actions: ['query'] },
            { id: 'metrics.sink', version: '^2.0.0', actions: ['push'] },
            { id: 'export.pdf', version: '^1.0.0', optional: true },
          ],
        },
      }),
    };

    const catalog = new PluginServiceCatalog();
    catalog.syncEnabledPlugins([notes, search, metrics, consumer], (id) =>
      id === 'search-plugin'
        ? { state: 'failed', reason: 'exited with code 1' }
        : { state: 'running' }
    );

    expect(catalog.listForPlugin('consumer-plugin')).toEqual(fixture);
  });

  it('tracks live provider enable, crash/recover, disable, mutual dependencies, and reload-only manifest upgrades', async () => {
    const tmp = makeTempDir('fh-svc-sup-');
    const configDir = path.join(tmp, 'cfg');
    const pluginsDir = path.join(tmp, 'plugins');
    const probeFile = path.join(tmp, 'probe.jsonl');

    const alphaDir = writeServicePlugin(
      pluginsDir,
      'alpha',
      {
        id: 'alpha-svc',
        name: 'Alpha',
        version: '1.0.0',
        apiVersion: 1,
        entry: { runtime: 'node', path: 'index.mjs' },
        capabilities: { required: [SERVICES_DISCOVER_CAPABILITY, 'events.subscribe'] },
        services: {
          provides: [
            {
              id: 'alpha.api',
              version: '1.0.0',
              title: 'Alpha API',
              actions: [{ id: 'ping', title: 'Ping', effect: false }],
            },
          ],
          uses: [
            { id: 'beta.api', version: '^1.0.0', actions: ['read'] },
          ],
        },
      },
      { probeFile }
    );

    const betaManifest = {
      id: 'beta-svc',
      name: 'Beta',
      version: '1.0.0',
      apiVersion: 1,
      entry: { runtime: 'node', path: 'index.mjs' },
      capabilities: { required: [SERVICES_DISCOVER_CAPABILITY] },
      services: {
        provides: [
          {
            id: 'beta.api',
            version: '1.0.0',
            title: 'Beta API',
            actions: [{ id: 'read', title: 'Read', effect: false }],
          },
        ],
        uses: [{ id: 'alpha.api', version: '^1.0.0', actions: ['ping'] }],
      },
    };
    const betaDir = writeServicePlugin(pluginsDir, 'beta', betaManifest);

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        configDir,
        restartPolicy: { baseBackoffMs: 60, maxBackoffMs: 120, stableRunMs: 1000, maxConsecutiveFailures: 5 },
      })
    );

    // 1. Start alpha alone: required service beta.api is missing, but alpha still starts normally
    sup.configure(makeConfig([{ path: alphaDir, enabled: true }]));
    await waitFor(() => sup.list().find((p) => p.id === 'alpha-svc')?.state === 'running');
    expect(sup.services().listForPlugin('alpha-svc').services[0]?.status).toBe('missing');

    // 2. Enable beta (mutual dependency!): both run and see each other as available
    sup.configure(
      makeConfig([
        { path: alphaDir, enabled: true },
        { path: betaDir, enabled: true },
      ])
    );
    await waitFor(() => sup.list().find((p) => p.id === 'beta-svc')?.state === 'running');
    expect(sup.services().listForPlugin('alpha-svc').services[0]?.status).toBe('available');
    expect(sup.services().listForPlugin('beta-svc').services[0]?.status).toBe('available');

    // Alpha received gateway.services event for beta.api becoming available
    await waitFor(() => {
      if (!fs.existsSync(probeFile)) return false;
      const lines = fs.readFileSync(probeFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      return lines.some(
        (e: { kind: string; events?: PluginEvent[] }) =>
          e.kind === 'deliver' &&
          e.events?.some((ev) => ev.object === 'beta.api' && (ev.data as { status?: string }).status === 'available')
      );
    });

    // 3. Edit beta manifest on disk WITHOUT reload -> catalog must still report loaded version 1.0.0
    const upgradedBeta = {
      ...betaManifest,
      version: '1.1.0',
      services: {
        ...betaManifest.services,
        provides: [{ ...betaManifest.services.provides[0], version: '1.1.0' }],
      },
    };
    fs.writeFileSync(
      path.join(betaDir, 'fleetherd-gateway-plugin.json'),
      JSON.stringify(upgradedBeta, null, 2)
    );
    expect(sup.services().listForPlugin('alpha-svc').services[0]?.version).toBe('1.0.0');

    // Reload -> now catalog sees 1.1.0 and emits service.version_changed
    sup.configure(
      makeConfig([
        { path: alphaDir, enabled: true },
        { path: betaDir, enabled: true },
      ])
    );
    await waitFor(
      () =>
        sup.list().find((p) => p.id === 'beta-svc')?.state === 'running' &&
        sup.services().listForPlugin('alpha-svc').services[0]?.version === '1.1.0'
    );

    // 4. Crash beta -> becomes unavailable, then recovers to available
    const betaSnap = sup.list().find((p) => p.id === 'beta-svc');
    expect(betaSnap?.pid).toBeDefined();
    process.kill(betaSnap!.pid!, 'SIGKILL');

    await waitFor(() => sup.services().listForPlugin('alpha-svc').services[0]?.status === 'unavailable');
    await waitFor(() => sup.services().listForPlugin('alpha-svc').services[0]?.status === 'available');

    // 5. Disable beta -> removed from catalog (alpha sees missing) and event emitted
    sup.configure(
      makeConfig([
        { path: alphaDir, enabled: true },
        { path: betaDir, enabled: false },
      ])
    );
    await sup.whenIdle();
    expect(sup.services().listForPlugin('alpha-svc').services[0]?.status).toBe('missing');

    await waitFor(() => {
      const lines = fs.readFileSync(probeFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      return lines.some(
        (e: { kind: string; events?: PluginEvent[] }) =>
          e.kind === 'deliver' &&
          e.events?.some((ev) => ev.object === 'beta.api' && ev.type === 'service.removed')
      );
    });

    expect(SERVICES_METHODS.list).toBe('services.list');
  });
});
