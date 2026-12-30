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
let nextReqId = 1;
const pendingSlow = new Map();
let cancelledCount = 0;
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
  if (msg.method === 'protocol.cancel') {
    const id = msg.params?.id;
    const timer = pendingSlow.get(id);
    if (timer) {
      clearTimeout(timer);
      pendingSlow.delete(id);
      cancelledCount += 1;
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'cancelled' } });
    }
    return;
  }
  if (msg.method === 'views.asset') {
    const part = msg.params?.part;
    const text = part === 'file' ? (msg.params?.name === 'chunk-a1.js' ? 'export const chunk = 1;' : '') : (assets[part] ?? '');
    send({ jsonrpc: '2.0', id: msg.id, result: { text } });
    return;
  }
  if (msg.method === 'views.open') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'views.call') {
    const m = msg.params?.method;
    if (m === 'echo') {
      send({ jsonrpc: '2.0', id: msg.id, result: { echoed: msg.params?.params ?? null, ctx: msg.params?.context } });
      return;
    }
    if (m === 'emit') {
      const targetInstance = msg.params?.params?.targetInstance ?? msg.params?.instance;
      send({
        jsonrpc: '2.0',
        id: 'emit-' + (nextReqId++),
        method: 'ui.emit',
        params: { instance: targetInstance, event: 'tick', data: { from: 'plugin' } },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { emitted: true } });
      return;
    }
    if (m === 'slow') {
      const timer = setTimeout(() => {
        pendingSlow.delete(msg.id);
        send({ jsonrpc: '2.0', id: msg.id, result: { slow: true } });
      }, 5000);
      pendingSlow.set(msg.id, timer);
      return;
    }
    if (m === 'stats') {
      send({ jsonrpc: '2.0', id: msg.id, result: { cancelledCount } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method' } });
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
  it('serves view code by content-hashed address behind the sign-in, kept privately for good, and closes views on logout', async () => {
    const js = `export default { mount() {} }; ${'/* filler */ '.repeat(200)}`;
    const { baseUrl, token } = await startServerWithViewPlugin({ id: 'view-demo', js });
    const cookieA = await login(baseUrl, token);
    const cookieB = await login(baseUrl, token);

    const openRes = await fetch(`${baseUrl}/api/gateway-plugins/views/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ plugin: 'view-demo', view: 'board' }),
    });
    expect(openRes.status).toBe(200);
    const opened = (await openRes.json()) as {
      ok: boolean;
      instance: string;
      assets: { html: string; js?: string; css?: string };
    };
    expect(opened.ok).toBe(true);
    expect(opened.instance).toMatch(/^[0-9a-f]{64}$/);
    expect(opened.assets.html).toContain('Hello Board');
    expect(opened.assets.js).toMatch(/^api\/gateway-plugins\/views\/assets\/view-demo\/[A-Za-z0-9_-]{22}\/index\.js$/);

    const jsRes = await fetch(`${baseUrl}/${opened.assets.js}`, { headers: { Cookie: cookieA, 'Accept-Encoding': 'gzip' } });
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(jsRes.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(jsRes.headers.get('content-encoding')).toBe('gzip');
    expect(jsRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await jsRes.text()).toBe(js);
    const cssRes = await fetch(`${baseUrl}/${opened.assets.css}`, { headers: { Cookie: cookieB } });
    expect(cssRes.headers.get('content-type')).toBe('text/css; charset=utf-8');

    // A chunk beside the entry, by the name the plugin's build gave it
    const chunkUrl = opened.assets.js!.replace(/index\.js$/, 'chunk-a1.js');
    const chunk = await fetch(`${baseUrl}/${chunkUrl}`, { headers: { Cookie: cookieA } });
    expect(chunk.status).toBe(200);
    expect(await chunk.text()).toBe('export const chunk = 1;');

    // Not signed in, unknown files and paths that are not one file: no code
    expect((await fetch(`${baseUrl}/${opened.assets.js}`)).status).toBe(401);
    for (const bad of [
      opened.assets.js!.replace(/index\.js$/, 'missing.js'),
      opened.assets.js!.replace(/index\.js$/, '..%2Findex.js'),
      opened.assets.js!.replace('view-demo', 'nope'),
      `api/gateway-plugins/views/assets/view-demo/${'a'.repeat(22)}/index.js`,
    ]) {
      expect((await fetch(`${baseUrl}/${bad}`, { headers: { Cookie: cookieA } })).status).toBe(404);
    }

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

    // The old iframe document route is gone
    expect((await fetch(`${baseUrl}/plugin-view/${opened.instance}`, { headers: { Cookie: cookieA } })).status).not.toBe(200);

    // Logout closes session A's open view
    await fetch(`${baseUrl}/api/logout`, { method: 'POST', headers: { Cookie: cookieA } });
    const hbAfter = await fetch(`${baseUrl}/api/gateway-plugins/views/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({ instance: opened.instance }),
    });
    expect(hbAfter.status).toBe(404);
  });

  it('handles views.call, cross-session isolation, protocol.cancel on abort, and session-scoped SSE ui.emit (D02)', async () => {
    const { baseUrl, token } = await startServerWithViewPlugin({ id: 'view-d02' });
    const cookieA = await login(baseUrl, token);
    const cookieB = await login(baseUrl, token);

    const openA = (await (
      await fetch(`${baseUrl}/api/gateway-plugins/views/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ plugin: 'view-d02', view: 'board' }),
      })
    ).json()) as { ok: boolean; instance: string };
    expect(openA.ok).toBe(true);

    // Session A calls echo -> receives result + gateway-minted context
    const echoRes = await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ instance: openA.instance, method: 'echo', params: { x: 42 } }),
    });
    expect(echoRes.status).toBe(200);
    const echoBody = (await echoRes.json()) as {
      ok: boolean;
      result: { echoed: { x: number }; ctx: { operator: string; view: string } };
    };
    expect(echoBody.ok).toBe(true);
    expect(echoBody.result.echoed).toEqual({ x: 42 });
    expect(echoBody.result.ctx.operator).toBe('owner');
    expect(echoBody.result.ctx.view).toBe('board');

    // Session B cannot call Session A's instance -> 404
    const hijackRes = await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({ instance: openA.instance, method: 'echo' }),
    });
    expect(hijackRes.status).toBe(404);

    // Open SSE streams for both Session A and Session B
    const sseACtrl = new AbortController();
    const sseBCtrl = new AbortController();
    const sseARes = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: cookieA }, signal: sseACtrl.signal });
    const sseBRes = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: cookieB }, signal: sseBCtrl.signal });
    expect(sseARes.status).toBe(200);
    expect(sseBRes.status).toBe(200);

    const eventsA: string[] = [];
    const eventsB: string[] = [];
    const readStream = async (res: Response, out: string[]) => {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          out.push(dec.decode(value, { stream: true }));
        }
      } catch {
        // aborted on cleanup
      }
    };
    void readStream(sseARes, eventsA);
    void readStream(sseBRes, eventsB);
    await waitFor(() => eventsA.join('').includes('"sync"') && eventsB.join('').includes('"sync"'));

    // Trigger ui.emit targeting Session A's instance
    const emitRes = await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ instance: openA.instance, method: 'emit' }),
    });
    expect(emitRes.status).toBe(200);

    await waitFor(() => eventsA.join('').includes('gateway-plugin-view-event'));
    expect(eventsA.join('')).toContain('"event":"tick"');
    expect(eventsB.join('')).not.toContain('gateway-plugin-view-event');

    sseACtrl.abort();
    sseBCtrl.abort();

    // Aborting an HTTP call sends protocol.cancel to plugin
    const slowCtrl = new AbortController();
    const slowPromise = fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ instance: openA.instance, method: 'slow' }),
      signal: slowCtrl.signal,
    }).catch(() => null);
    await new Promise((r) => setTimeout(r, 80));
    slowCtrl.abort();
    await slowPromise;

    let cancelled = 0;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && cancelled < 1) {
      const st = (await (
        await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ instance: openA.instance, method: 'stats' }),
        })
      ).json()) as { result?: { cancelledCount?: number } };
      cancelled = st.result?.cancelledCount ?? 0;
      if (cancelled < 1) await new Promise((r) => setTimeout(r, 25));
    }
    expect(cancelled).toBeGreaterThanOrEqual(1);
  });

});
