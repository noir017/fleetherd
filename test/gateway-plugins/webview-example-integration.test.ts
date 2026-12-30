import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebuiConfigSchema } from '../../src/config/platform-schemas.js';
import { parseConfig, type Config } from '../../src/config/schema.js';
import { buildGatewayPluginsPanel, buildGatewayPluginViewsPanel } from '../../src/daemon/plugins/panel.js';
import {
  GatewayPluginSupervisor,
  type GatewayPluginSupervisorConfig,
} from '../../src/daemon/plugins/supervisor.js';
import { loadAssets } from '../../src/platform/webui/assets.js';
import { WebAuth } from '../../src/platform/webui/auth.js';
import { WebRoom, type WebuiInstance } from '../../src/platform/webui/room.js';
import { createWebServer, type WebServer } from '../../src/platform/webui/server.js';
import { TerminalSessions } from '../../src/platform/webui/terminal-sessions.js';
import { TopicStore } from '../../src/platform/webui/topics.js';
import { ensureWebviewExample } from './ensure-artifacts.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const webviewExampleDir = path.join(root, 'examples', 'gateway-webview');

const runningServers: WebServer[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];
const tmpDirs: string[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('no port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

async function login(baseUrl: string, token: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  expect(res.status).toBe(200);
  const raw = res.headers.get('set-cookie');
  expect(raw).toBeTruthy();
  return raw!.split(';')[0]!;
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

describe('examples/gateway-webview integration (R03)', () => {
  beforeAll(() => {
    ensureWebviewExample();
  }, 120_000);

  it('serves embedded Go assets by content-hashed address, handles RPC mutations, and invalidates after close', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-webview-int-'));
    tmpDirs.push(configDir);

    const token = 'test-secret-token-for-webview-example';
    const cfg = parseConfig({
      agents: [{ id: 'main', harness: 'claude', cwd: path.join(configDir, 'agent-main') }],
      platforms: { web: { type: 'webui', port: 8787, token } },
      routing: { default: 'main' },
      plugins: [{ path: webviewExampleDir, enabled: true }],
    }) as Config;
    const supCfg: GatewayPluginSupervisorConfig = {
      agents: cfg.agents,
      platforms: cfg.platforms,
      plugins: cfg.plugins,
    };
    const supervisor = new GatewayPluginSupervisor({ gatewayVersion: '4.2.0' });
    activeSupervisors.push(supervisor);
    supervisor.configure(supCfg);

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (supervisor.list().find((p) => p.id === 'webview-demo-go')?.state === 'running') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(supervisor.list().find((p) => p.id === 'webview-demo-go')?.state).toBe('running');

    const port = await freePort();
    const webCfg = WebuiConfigSchema.parse({ type: 'webui', port, token });
    const instance: WebuiInstance = {
      ...webCfg,
      id: 'webui',
      host: '127.0.0.1',
      port,
    };
    const topics = new TopicStore(path.join(configDir, 'topics.json'));
    const room = new WebRoom(instance, topics);
    room.useGatewayPlugins(buildGatewayPluginsPanel(supervisor, { locale: () => room.currentLocale() }));
    room.useGatewayPluginViews(buildGatewayPluginViewsPanel(supervisor));
    const server = createWebServer(
      room,
      new WebAuth({ token: instance.token }),
      instance,
      { enabled: false, socket: '/nonexistent.sock', sessions: new TerminalSessions(undefined) },
      undefined,
      undefined,
      loadAssets(path.join(configDir, 'no-assets')),
    );
    await server.start();
    runningServers.push(server);

    const baseUrl = `http://127.0.0.1:${port}`;
    const cookie = await login(baseUrl, token);

    // Open board view
    const openRes = await fetch(`${baseUrl}/api/gateway-plugins/views/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ plugin: 'webview-demo-go', view: 'board' }),
    });
    expect(openRes.status).toBe(200);
    const opened = (await openRes.json()) as {
      ok: boolean;
      instance: string;
      assets: { html: string; js?: string; css?: string };
    };
    expect(opened.ok).toBe(true);

    // The view's code: its markup inline, its module and stylesheet by content-hashed address, kept for good
    expect(opened.assets.html).toContain('data-el="list-slot"');
    expect(opened.assets.js).toMatch(/^api\/gateway-plugins\/views\/assets\/webview-demo-go\/[A-Za-z0-9_-]{22}\/index\.js$/);
    const jsRes = await fetch(`${baseUrl}/${opened.assets.js}`, { headers: { Cookie: cookie } });
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    const js = await jsRes.text();
    expect(js).toContain('fleetherd.view/1');
    expect(js).not.toContain('bridge-init');
    const cssRes = await fetch(`${baseUrl}/${opened.assets.css}`, { headers: { Cookie: cookie } });
    const css = await cssRes.text();
    // Its rules for the whole document stay inside its views
    expect(css).toContain('[data-gwp-view-plugin="webview-demo-go"]');
    expect(css).not.toMatch(/(^|[},])\s*(html|body)\s*[,{]/);

    // RPC: board.state -> items.add -> items.toggle
    const stateRes = await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ instance: opened.instance, method: 'board.state' }),
    });
    expect(stateRes.status).toBe(200);
    const stateBody = (await stateRes.json()) as { ok: boolean; result: { items: Array<{ id: string; title: string; done: boolean }> } };
    expect(stateBody.ok).toBe(true);
    expect(stateBody.result.items).toHaveLength(3);

    const addRes = await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ instance: opened.instance, method: 'items.add', params: { title: 'Added via RPC' } }),
    });
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { ok: boolean; result: { item: { id: string; done: boolean }; items: unknown[] } };
    expect(addBody.ok).toBe(true);
    expect(addBody.result.items).toHaveLength(4);
    expect(addBody.result.item.done).toBe(false);

    const toggleRes = await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ instance: opened.instance, method: 'items.toggle', params: { id: addBody.result.item.id } }),
    });
    expect(toggleRes.status).toBe(200);
    const toggleBody = (await toggleRes.json()) as { ok: boolean; result: { item: { done: boolean } } };
    expect(toggleBody.result.item.done).toBe(true);

    // Rejection case: empty title fails with error
    const badAdd = await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ instance: opened.instance, method: 'items.add', params: { title: '   ' } }),
    });
    expect(badAdd.ok).toBe(false);

    // Close instance -> subsequent call immediately returns 404
    const closeRes = await fetch(`${baseUrl}/api/gateway-plugins/views/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ instance: opened.instance }),
    });
    expect(closeRes.status).toBe(200);

    const afterClose = await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ instance: opened.instance, method: 'board.state' }),
    });
    expect(afterClose.status).toBe(404);
  }, 30_000);
});
