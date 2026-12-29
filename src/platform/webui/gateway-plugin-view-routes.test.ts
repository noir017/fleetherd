import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { parseConfig, type Config } from '../../config/schema.js';
import {
  GATEWAY_PLUGIN_MANIFEST_FILENAME,
  type GatewayPluginManifest,
} from '../../daemon/plugins/manifest.js';
import { buildGatewayPluginsPanel, buildGatewayPluginViewsPanel } from '../../daemon/plugins/panel.js';
import {
  GatewayPluginSupervisor,
  type GatewayPluginSupervisorConfig,
} from '../../daemon/plugins/supervisor.js';
import { UI_VIEWS_CAPABILITY } from '../../daemon/plugins/views.js';
import { loadAssets } from './assets.js';
import { WebAuth } from './auth.js';
import { WebRoom, type WebuiInstance } from './room.js';
import { createWebServer, type WebServer } from './server.js';
import { TerminalSessions } from './terminal-sessions.js';
import { TopicStore } from './topics.js';

const tmpDirs: string[] = [];
const runningServers: WebServer[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];

function makeTempDir(prefix = 'webui-gw-views-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map((s) => s.stop()));
  while (activeSupervisors.length > 0) {
    await activeSupervisors.pop()!.stop();
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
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

function createViewPlugin(opts: { id: string; html?: string; js?: string; css?: string }): string {
  const dir = makeTempDir(`view-plugin-${opts.id}-`);
  const manifest: GatewayPluginManifest = {
    apiVersion: 1,
    id: opts.id,
    name: 'View Demo',
    version: '1.0.0',
    entry: { runtime: 'node', path: 'plugin.mjs' },
    capabilities: { required: [UI_VIEWS_CAPABILITY], optional: [] },
    contributes: {
      views: [{ id: 'board', title: 'Board', place: 'page' }],
    },
  };
  fs.writeFileSync(path.join(dir, GATEWAY_PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));

  const html = JSON.stringify(opts.html ?? '<main id="app">Hello Board</main>');
  const js = JSON.stringify(opts.js ?? 'document.body.dataset.loaded = "yes";');
  const css = JSON.stringify(opts.css ?? 'body { background: #111; }');
  const script = `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const assets = { html: ${html}, js: ${js}, css: ${css} };
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1, pluginId: ${JSON.stringify(opts.id)}, pluginVersion: '1.0.0', capabilities: { required: ['ui.views'], optional: [] } } });
    return;
  }
  if (msg.method === 'protocol.shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'protocol.exit') process.exit(0);
  if (msg.method === 'views.asset') {
    const text = assets[msg.params?.part] ?? '';
    send({ jsonrpc: '2.0', id: msg.id, result: { text } });
    return;
  }
  if (msg.method === 'views.open') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
});
`;
  fs.writeFileSync(path.join(dir, 'plugin.mjs'), script, 'utf8');
  return dir;
}

async function startServerWithViewPlugin(pluginOpts: { id: string; html?: string; js?: string; css?: string }) {
  const dir = createViewPlugin(pluginOpts);
  const cfg = parseConfig({
    agents: [{ id: 'main', harness: 'claude', cwd: '/tmp/agent-main' }],
    platforms: { web: { type: 'webui', port: 8787, token: 'test-token-1234567890' } },
    routing: { default: 'main' },
    plugins: [{ path: dir, enabled: true }],
  }) as Config;
  const supCfg: GatewayPluginSupervisorConfig = {
    agents: cfg.agents,
    platforms: cfg.platforms,
    plugins: cfg.plugins,
  };

  const sup = new GatewayPluginSupervisor({
    gatewayVersion: '4.2.0',
  });
  activeSupervisors.push(sup);
  sup.configure(supCfg);
  await waitFor(() => sup.list().some((p) => p.id === pluginOpts.id && p.state === 'running'));

  const port = await freePort();
  const webDir = makeTempDir('web-state-');
  const webCfg = WebuiConfigSchema.parse({ type: 'webui', port, token: 'test-token-1234567890' });
  const instance: WebuiInstance = {
    ...webCfg,
    id: 'webui',
    host: '127.0.0.1',
    port,
  };
  const topics = new TopicStore(path.join(webDir, 'topics.json'));
  const room = new WebRoom(instance, topics);
  room.useGatewayPlugins(buildGatewayPluginsPanel(sup, { locale: () => room.currentLocale() }));
  room.useGatewayPluginViews(buildGatewayPluginViewsPanel(sup));
  const server = createWebServer(
    room,
    new WebAuth({ token: instance.token }),
    instance,
    { enabled: false, socket: '/nonexistent.sock', sessions: new TerminalSessions(undefined) },
    undefined,
    undefined,
    loadAssets(path.join(webDir, 'no-assets'))
  );
  await server.start();
  runningServers.push(server);
  return { baseUrl: `http://127.0.0.1:${port}`, token: webCfg.token, sup };
}

async function login(baseUrl: string, token: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(cookie).toContain('aa_webui=');
  return cookie;
}

describe('gateway plugin view routes (D01)', () => {
  it('enforces session binding, strict CSP headers, and logout invalidation', async () => {
    const { baseUrl, token } = await startServerWithViewPlugin({ id: 'view-demo' });
    const cookieA = await login(baseUrl, token);
    const cookieB = await login(baseUrl, token);

    // Open view under session A
    const openRes = await fetch(`${baseUrl}/api/gateway-plugins/views/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ plugin: 'view-demo', view: 'board' }),
    });
    expect(openRes.status).toBe(200);
    const opened = (await openRes.json()) as { ok: boolean; instance: string; url: string };
    expect(opened.ok).toBe(true);
    expect(opened.instance).toMatch(/^[0-9a-f]{64}$/);
    expect(opened.url).toBe(`plugin-view/${opened.instance}`);

    // Session A fetches document with strict headers
    const docRes = await fetch(`${baseUrl}/${opened.url}`, { headers: { Cookie: cookieA } });
    expect(docRes.status).toBe(200);
    expect(docRes.headers.get('cache-control')).toBe('no-store');
    expect(docRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(docRes.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = docRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'sha256-");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain('sandbox allow-scripts allow-forms');
    expect(await docRes.text()).toContain('Hello Board');

    // Unauthenticated and session B both get identical 404
    const noAuth = await fetch(`${baseUrl}/${opened.url}`);
    const otherSession = await fetch(`${baseUrl}/${opened.url}`, { headers: { Cookie: cookieB } });
    const missingInst = await fetch(`${baseUrl}/plugin-view/${'a'.repeat(64)}`, { headers: { Cookie: cookieA } });
    expect(noAuth.status).toBe(404);
    expect(otherSession.status).toBe(404);
    expect(missingInst.status).toBe(404);
    const missingBody = await missingInst.text();
    expect(await noAuth.text()).toBe(missingBody);
    expect(await otherSession.text()).toBe(missingBody);

    // Heartbeat works for session A, fails 404 for session B
    const hbA = await fetch(`${baseUrl}/api/gateway-plugins/views/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ instance: opened.instance }),
    });
    expect(hbA.status).toBe(200);
    const hbB = await fetch(`${baseUrl}/api/gateway-plugins/views/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({ instance: opened.instance }),
    });
    expect(hbB.status).toBe(404);

    // Logout invalidates session A's open view immediately
    await fetch(`${baseUrl}/api/logout`, { method: 'POST', headers: { Cookie: cookieA } });
    const afterLogout = await fetch(`${baseUrl}/${opened.url}`, { headers: { Cookie: cookieA } });
    expect(afterLogout.status).toBe(404);
  });

  it('rejects </script injection in view JS with 422', async () => {
    const { baseUrl, token } = await startServerWithViewPlugin({
      id: 'bad-js-view',
      js: 'alert(1);</script><script>evil()',
    });
    const cookie = await login(baseUrl, token);
    const res = await fetch(`${baseUrl}/api/gateway-plugins/views/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ plugin: 'bad-js-view', view: 'board' }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe('asset_unsafe');
  });
});
