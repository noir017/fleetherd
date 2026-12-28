import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { SecretTable } from '../../config/redact.js';
import { parseConfig, type Config } from '../../config/schema.js';
import {
  GATEWAY_PLUGIN_MANIFEST_FILENAME,
  type GatewayPluginManifest,
} from '../../daemon/plugins/manifest.js';
import { buildGatewayPluginsPanel } from '../../daemon/plugins/panel.js';
import {
  GatewayPluginSupervisor,
  type GatewayPluginSupervisorConfig,
} from '../../daemon/plugins/supervisor.js';
import { loadAssets } from './assets.js';
import { WebAuth } from './auth.js';
import {
  gatewayPluginRoutes,
  MAX_GATEWAY_PLUGIN_SETTINGS_BODY_BYTES,
} from './gateway-plugin-routes.js';
import { WebRoom, type WebuiInstance } from './room.js';
import { createWebServer, type WebServer } from './server.js';
import { TerminalSessions } from './terminal-sessions.js';
import { TopicStore } from './topics.js';

const tmpDirs: string[] = [];
const runningServers: WebServer[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];

function makeTempDir(prefix = 'webui-gw-plugins-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map((s) => s.stop()));
  while (activeSupervisors.length > 0) {
    const sup = activeSupervisors.pop()!;
    await sup.stop();
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function makeSupervisorConfig(
  plugins: Array<{ path: string; enabled: boolean }>
): GatewayPluginSupervisorConfig {
  const cfg = parseConfig({
    agents: [{ id: 'main', harness: 'claude', cwd: '/tmp/agent-main' }],
    platforms: {
      web: { type: 'webui', port: 8787, token: 'test-token-1234567890' },
    },
    routing: { default: 'main' },
    plugins,
  }) as Config;
  return { agents: cfg.agents, platforms: cfg.platforms, plugins: cfg.plugins };
}

function createLivePlugin(opts: {
  id: string;
  recordFile: string;
  secretLog?: string;
}): string {
  const dir = makeTempDir(`gw-plugin-${opts.id}-`);
  const manifest: GatewayPluginManifest = {
    id: opts.id,
    name: 'Route Demo Plugin',
    version: '2.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: { required: [], optional: ['events.optional'] },
    contributes: {
      settings: [
        {
          key: 'poll.interval',
          title: 'Poll interval',
          type: 'integer',
          default: 30,
          min: 5,
          max: 600,
          group: '巡检',
        },
        {
          key: 'api.key',
          title: 'API Key',
          type: 'string',
          secret: true,
        },
      ],
    },
  };
  fs.writeFileSync(path.join(dir, GATEWAY_PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(
    path.join(dir, 'index.mjs'),
    `
import fs from 'node:fs';
import readline from 'node:readline';
const ID = ${JSON.stringify(opts.id)};
const RECORD_FILE = ${JSON.stringify(opts.recordFile)};
const SECRET_LOG = ${JSON.stringify(opts.secretLog ?? '')};
if (SECRET_LOG) process.stderr.write(SECRET_LOG + '\\n');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        apiVersion: 1,
        pluginId: ID,
        pluginVersion: '2.0.0',
        capabilities: { required: [], optional: ['events.optional'] },
      },
    });
    return;
  }
  if (msg.method === 'protocol.ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'settings.changed') {
    fs.appendFileSync(RECORD_FILE, JSON.stringify(msg.params) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'protocol.shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'protocol.exit') process.exit(0);
});
`
  );
  return dir;
}

async function startRig(opts: { attachPanel?: boolean; supervisor?: GatewayPluginSupervisor; redact?: (s: string) => string } = {}) {
  const dir = makeTempDir('webui-srv-');
  const port = await freePort();
  const instance: WebuiInstance = {
    ...WebuiConfigSchema.parse({ type: 'webui', token: 'open-sesame-token' }),
    id: 'webui',
    host: '127.0.0.1',
    port,
  };
  const store = new TopicStore(path.join(dir, 'topics.json'));
  const room = new WebRoom(instance, store);
  if (opts.attachPanel && opts.supervisor) {
    const panel = buildGatewayPluginsPanel(opts.supervisor, {
      locale: () => room.currentLocale(),
      ...(opts.redact ? { redact: opts.redact } : {}),
    });
    room.useGatewayPlugins(panel);
    opts.supervisor.subscribe(() => room.gatewayPluginsChanged());
  }
  const server = createWebServer(
    room,
    new WebAuth({ token: instance.token }),
    instance,
    { enabled: false, socket: '/nonexistent.sock', sessions: new TerminalSessions(undefined) },
    undefined,
    undefined,
    loadAssets(path.join(dir, 'no-assets'))
  );
  await server.start();
  runningServers.push(server);

  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'open-sesame-token' }),
  });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

  return {
    base,
    cookie,
    room,
    get: (p: string, headers: Record<string, string> = {}) =>
      fetch(`${base}${p}`, { headers: { cookie, ...headers } }),
    post: (p: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
  };
}

describe('gateway plugin HTTP routes', () => {
  it('returns 401 without session, 403 on cross-origin write, and 200 empty list when unconfigured', async () => {
    const rig = await startRig({ attachPanel: false });

    // Unauthenticated requests -> 401
    for (const p of [
      '/api/gateway-plugins',
      '/api/gateway-plugins/detail?id=demo',
      '/api/gateway-plugins/logs?id=demo',
    ]) {
      const r = await fetch(`${rig.base}${p}`);
      expect(r.status).toBe(401);
    }
    const unauthPost = await fetch(`${rig.base}/api/gateway-plugins/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'demo', revision: 0, set: { a: 1 } }),
    });
    expect(unauthPost.status).toBe(401);

    // Cross-origin POST -> 403
    const crossOrigin = await rig.post(
      '/api/gateway-plugins/settings',
      { id: 'demo', revision: 0, set: { a: 1 } },
      { origin: 'https://evil.example' }
    );
    expect(crossOrigin.status).toBe(403);

    // Empty/unconfigured panel -> 200 [] (never 404)
    const emptyList = await rig.get('/api/gateway-plugins');
    expect(emptyList.status).toBe(200);
    expect(await emptyList.json()).toEqual({ ok: true, plugins: [] });

    // Unknown plugin -> 404
    const missingDetail = await rig.get('/api/gateway-plugins/detail?id=demo');
    expect(missingDetail.status).toBe(404);
    const missingLogs = await rig.get('/api/gateway-plugins/logs?id=demo');
    expect(missingLogs.status).toBe(404);
    const missingPost = await rig.post('/api/gateway-plugins/settings', {
      id: 'demo',
      revision: 0,
      set: { a: 1 },
    });
    expect(missingPost.status).toBe(404);
  });

  it('serves live status/detail/logs, applies settings live, enforces 400/404/409/413/422, and pushes payload-free SSE', async () => {
    const configDir = makeTempDir('gw-http-cfg-');
    const recordFile = path.join(makeTempDir('gw-http-rec-'), 'changes.ndjson');
    const secretVal = 'sk-http-route-secret-555666777';
    const table = new SecretTable();
    table.add([secretVal]);

    const pluginDir = createLivePlugin({
      id: 'http-demo',
      recordFile,
      secretLog: `started with ${secretVal}`,
    });
    const sup = new GatewayPluginSupervisor({
      gatewayVersion: '4.2.0',
      configDir,
      env: { HTTP_DEMO_SECRET: secretVal },
      redact: table.redact,
      onLog: () => {},
      onError: () => {},
    });
    activeSupervisors.push(sup);
    sup.configure(makeSupervisorConfig([{ path: pluginDir, enabled: true }]));
    await waitFor(
      () =>
        sup.list().some((s) => s.id === 'http-demo' && s.state === 'running') &&
        sup.recentLogs('http-demo', 10).length > 0
    );

    const rig = await startRig({ attachPanel: true, supervisor: sup, redact: table.redact });

    // Connect to SSE stream and collect events
    const sseController = new AbortController();
    const sseRes = await fetch(`${rig.base}/api/events`, {
      headers: { cookie: rig.cookie },
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const sseEvents: Array<Record<string, unknown>> = [];
    const pump = (async () => {
      let buf = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (line.startsWith('data: ')) {
              sseEvents.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
            }
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    try {
      // GET /api/gateway-plugins
      const listRes = await rig.get('/api/gateway-plugins');
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        ok: boolean;
        plugins: Array<{ id: string; dirName: string; state: string }>;
      };
      expect(listBody.ok).toBe(true);
      expect(listBody.plugins).toHaveLength(1);
      expect(listBody.plugins[0]).toMatchObject({
        id: 'http-demo',
        dirName: path.basename(pluginDir),
        state: 'running',
      });
      expect(JSON.stringify(listBody)).not.toContain(pluginDir);
      expect(JSON.stringify(listBody)).not.toContain(secretVal);

      // GET /api/gateway-plugins/detail
      const detailRes = await rig.get('/api/gateway-plugins/detail?id=http-demo');
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        ok: boolean;
        plugin: { id: string };
        settings: { revision: number; groups: Array<{ name: string; items: Array<Record<string, unknown>> }> };
      };
      expect(detailBody.settings.revision).toBe(0);
      expect(JSON.stringify(detailBody)).not.toContain(secretVal);

      // GET /api/gateway-plugins/logs
      const logsRes = await rig.get('/api/gateway-plugins/logs?id=http-demo&limit=20');
      expect(logsRes.status).toBe(200);
      const logsBody = (await logsRes.json()) as {
        ok: boolean;
        pluginId: string;
        entries: Array<{ line: string }>;
      };
      expect(logsBody.pluginId).toBe('http-demo');
      expect(logsBody.entries.length).toBeGreaterThan(0);
      expect(JSON.stringify(logsBody)).not.toContain(secretVal);

      // POST /api/gateway-plugins/settings (valid live update)
      const saveRes = await rig.post(
        '/api/gateway-plugins/settings',
        {
          id: 'http-demo',
          revision: 0,
          set: { 'poll.interval': 90, 'api.key': { $env: 'HTTP_DEMO_SECRET' } },
        },
        { 'x-fleetherd-locale': 'zh-CN' }
      );
      expect(saveRes.status).toBe(200);
      const saveBody = (await saveRes.json()) as {
        ok: boolean;
        status: string;
        revision: number;
        message: string;
      };
      expect(saveBody.ok).toBe(true);
      expect(saveBody.status).toBe('applied');
      expect(saveBody.revision).toBe(1);
      expect(JSON.stringify(saveBody)).not.toContain(secretVal);

      // Plugin actually received live update
      const delivered = fs
        .readFileSync(recordFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        revision: 1,
        values: { 'poll.interval': 90, 'api.key': secretVal },
      });

      // SSE pushed payload-free { t: 'gateway-plugins-changed' }
      await waitFor(() => sseEvents.some((e) => e.t === 'gateway-plugins-changed'));
      const changedEvent = sseEvents.find((e) => e.t === 'gateway-plugins-changed')!;
      expect(Object.keys(changedEvent)).toEqual(['t']);

      // 409 revision mismatch
      const conflictRes = await rig.post('/api/gateway-plugins/settings', {
        id: 'http-demo',
        revision: 0,
        set: { 'poll.interval': 15 },
      });
      expect(conflictRes.status).toBe(409);
      expect(await conflictRes.json()).toMatchObject({
        ok: false,
        code: 'revision_mismatch',
        revision: 1,
      });

      // 422 invalid value + plaintext secret (secret never echoed, value unchanged)
      const leakedPlain = 'super-plain-secret-xyz';
      const invalidRes = await rig.post('/api/gateway-plugins/settings', {
        id: 'http-demo',
        revision: 1,
        set: { 'poll.interval': 1, 'api.key': leakedPlain },
      });
      expect(invalidRes.status).toBe(422);
      const invalidBody = (await invalidRes.json()) as {
        ok: boolean;
        code: string;
        errors: Array<{ key: string }>;
      };
      expect(invalidBody.code).toBe('validation_failed');
      expect(invalidBody.errors.map((e) => e.key).sort()).toEqual(['api.key', 'poll.interval']);
      expect(JSON.stringify(invalidBody)).not.toContain(leakedPlain);

      // 400 malformed body / query
      expect((await rig.get('/api/gateway-plugins/detail')).status).toBe(400);
      expect((await rig.get('/api/gateway-plugins/detail?id=../etc')).status).toBe(400);
      expect((await rig.get('/api/gateway-plugins/logs?id=http-demo&limit=0')).status).toBe(400);
      expect((await rig.get('/api/gateway-plugins/logs?id=http-demo&limit=abc')).status).toBe(400);
      expect((await rig.post('/api/gateway-plugins/settings', '{not-json')).status).toBe(400);
      expect(
        (
          await rig.post('/api/gateway-plugins/settings', {
            id: 'http-demo',
            revision: 1,
            extraForbiddenField: true,
          })
        ).status
      ).toBe(400);

      // 413 oversized body (> 64 KiB)
      const hugePayload = JSON.stringify({
        id: 'http-demo',
        revision: 1,
        set: { big: 'x'.repeat(MAX_GATEWAY_PLUGIN_SETTINGS_BODY_BYTES + 1024) },
      });
      const tooLargeRes = await rig.post('/api/gateway-plugins/settings', hugePayload);
      expect(tooLargeRes.status).toBe(413);

      // Confirm original saved value remained intact through all 409/422/400/413 rejections
      const verifyDetail = (await (await rig.get('/api/gateway-plugins/detail?id=http-demo')).json()) as {
        settings: { revision: number; groups: Array<{ items: Array<{ key: string; value?: unknown }> }> };
      };
      expect(verifyDetail.settings.revision).toBe(1);
      expect(
        verifyDetail.settings.groups.flatMap((g) => g.items).find((i) => i.key === 'poll.interval')?.value
      ).toBe(90);
    } finally {
      sseController.abort();
      await pump;
    }
  });
});

describe('A15 anti-regression contract', () => {
  it('exposes strictly four HTTP routes and keeps /api/plugins/ last in GUARDED', () => {
    const routes = gatewayPluginRoutes({
      send: () => {},
      readBody: async () => undefined,
    });
    expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/gateway-plugins',
      'GET /api/gateway-plugins/detail',
      'GET /api/gateway-plugins/logs',
      'POST /api/gateway-plugins/settings',
    ]);

    const serverSource = fs.readFileSync(
      path.resolve(import.meta.dirname, 'server.ts'),
      'utf8'
    );
    const guardedMatch = serverSource.match(/const GUARDED:[^=]*=\s*\[([\s\S]*?)\n\];/);
    expect(guardedMatch).toBeTruthy();
    const guardedBlock = guardedMatch![1]!;
    const gwSpreadIdx = guardedBlock.indexOf('...gatewayPluginRoutes(');
    const webuiGetIdx = guardedBlock.indexOf("path: '/api/plugins/'");
    const webuiPostIdx = guardedBlock.lastIndexOf("path: '/api/plugins/'");
    expect(gwSpreadIdx).toBeGreaterThan(-1);
    expect(webuiGetIdx).toBeGreaterThan(gwSpreadIdx);
    expect(webuiPostIdx).toBeGreaterThan(webuiGetIdx);

    // Ensure no extra ad-hoc /api/gateway-plugins* routes exist in server.ts
    expect(guardedBlock).not.toMatch(/\/api\/gateway-plugins/);
    // Ensure the last two route entries in GUARDED are GET /api/plugins/ and POST /api/plugins/
    const trailingPaths = [...guardedBlock.matchAll(/method:\s*'([A-Z]+)'\s*,\s*path:\s*'([^']+)'/g)].slice(-2);
    expect(trailingPaths.map((m) => `${m[1]} ${m[2]}`)).toEqual([
      'GET /api/plugins/',
      'POST /api/plugins/',
    ]);
  });

  it('keeps GatewayPluginsPanel strictly limited to four methods in workbench.ts', () => {
    const wbSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../workbench.ts'),
      'utf8'
    );
    const ifaceMatch = wbSource.match(/export interface GatewayPluginsPanel\s*\{([\s\S]*?)\n\}/);
    expect(ifaceMatch).toBeTruthy();
    const methodNames = [...ifaceMatch![1]!.matchAll(/^\s*([a-zA-Z0-9_]+)\s*\(/gm)].map((m) => m[1]);
    expect(methodNames.sort()).toEqual(['detail', 'list', 'logs', 'updateSettings']);
  });
});
