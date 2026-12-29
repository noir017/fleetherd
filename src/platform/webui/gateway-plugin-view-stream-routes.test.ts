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
import {
  WS_OP_BINARY,
  WS_OP_CLOSE,
  WsFrameDecoder,
} from './ws-frame.js';

const tmpDirs: string[] = [];
const runningServers: WebServer[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];

function makeTempDir(prefix = 'webui-gw-vstream-'): string {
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

function createStreamPlugin(id: string): string {
  const dir = makeTempDir(`stream-plugin-${id}-`);
  const manifest: GatewayPluginManifest = {
    apiVersion: 1,
    id,
    name: 'Stream Demo',
    version: '1.0.0',
    entry: { runtime: 'node', path: 'plugin.mjs' },
    capabilities: { required: [UI_VIEWS_CAPABILITY], optional: [] },
    contributes: {
      views: [{ id: 'viewer', title: 'Viewer', place: 'page' }],
    },
  };
  fs.writeFileSync(path.join(dir, GATEWAY_PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));

  const script = `import net from 'node:net';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let dataSocket = '';
const encodeFrame = (buf) => {
  const out = Buffer.allocUnsafe(4 + buf.length);
  out.writeUInt32BE(buf.length, 0);
  buf.copy(out, 4);
  return out;
};
const dialChannel = (channel) => new Promise((resolve, reject) => {
  const sock = net.createConnection(dataSocket);
  let buf = Buffer.alloc(0);
  sock.once('error', reject);
  sock.once('connect', () => sock.write(JSON.stringify({ channel }) + '\\n'));
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const nl = buf.indexOf(10);
    if (nl === -1) return;
    sock.off('data', onData);
    sock.off('error', reject);
    sock.on('error', () => {});
    const ack = JSON.parse(buf.subarray(0, nl).toString('utf8'));
    if (!ack.ok) { sock.destroy(); reject(new Error(ack.error || 'rejected')); return; }
    resolve({ sock, rest: buf.subarray(nl + 1) });
  };
  sock.on('data', onData);
});
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    dataSocket = msg.params?.dataSocket || '';
    send({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1, pluginId: ${JSON.stringify(id)}, pluginVersion: '1.0.0', capabilities: { required: ['ui.views'], optional: [] } } });
    return;
  }
  if (msg.method === 'protocol.shutdown') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }
  if (msg.method === 'protocol.exit') process.exit(0);
  if (msg.method === 'views.asset') {
    const part = msg.params?.part;
    const text = part === 'html' ? '<div id="app">Stream</div>' : part === 'js' ? 'window.__ready = true;' : 'body{}';
    send({ jsonrpc: '2.0', id: msg.id, result: { text } });
    return;
  }
  if (msg.method === 'views.open') { send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }); return; }
  if (msg.method === 'views.call') { send({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.params?.method } }); return; }
  if (msg.method === 'views.stream') {
    const { channel, purpose, mode, params } = msg.params || {};
    if (purpose === 'download-ok') {
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, filename: '../../dir/report "v1".txt', maxBytes: 1024 } });
      void dialChannel(channel).then(({ sock }) => {
        sock.write(encodeFrame(Buffer.from('hello ')));
        sock.write(encodeFrame(Buffer.from('artifact!')));
        sock.end();
      });
      return;
    }
    if (purpose === 'download-oversize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, filename: 'big.bin', maxBytes: 32 } });
      void dialChannel(channel).then(({ sock }) => {
        sock.write(encodeFrame(Buffer.alloc(20, 0x41)));
        sock.write(encodeFrame(Buffer.alloc(20, 0x42)));
        sock.end();
      });
      return;
    }
    if (purpose === 'duplex-echo') {
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, dropPolicy: params?.dropPolicy || 'none' } });
      void dialChannel(channel).then(({ sock }) => {
        let acc = Buffer.alloc(0);
        sock.write(encodeFrame(Buffer.from('welcome-frame')));
        sock.on('data', (chunk) => {
          acc = Buffer.concat([acc, chunk]);
          while (acc.length >= 4) {
            const len = acc.readUInt32BE(0);
            if (acc.length < 4 + len) break;
            const body = acc.subarray(4, 4 + len);
            acc = acc.subarray(4 + len);
            sock.write(encodeFrame(Buffer.concat([Buffer.from('echo:'), body])));
          }
        });
      });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown purpose' } });
  }
});
`;
  fs.writeFileSync(path.join(dir, 'plugin.mjs'), script, 'utf8');
  return dir;
}

async function startRig(id = 'stream-demo') {
  const dir = createStreamPlugin(id);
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

  const sup = new GatewayPluginSupervisor({ gatewayVersion: '4.2.0' });
  activeSupervisors.push(sup);
  sup.configure(supCfg);
  await waitFor(() => sup.list().some((p) => p.id === id && p.state === 'running'));

  const port = await freePort();
  const webDir = makeTempDir('web-state-');
  const webCfg = WebuiConfigSchema.parse({ type: 'webui', port, token: 'test-token-1234567890' });
  const instance: WebuiInstance = { ...webCfg, id: 'webui', host: '127.0.0.1', port };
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
  return { port, baseUrl: `http://127.0.0.1:${port}`, token: webCfg.token, sup };
}

async function login(baseUrl: string, token: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  expect(res.status).toBe(200);
  return res.headers.get('set-cookie')?.split(';')[0] ?? '';
}

function maskClientBinaryFrame(payload: Buffer): Buffer {
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const out = Buffer.alloc(2 + 4 + payload.length);
  out[0] = 0x80 | WS_OP_BINARY;
  out[1] = 0x80 | payload.length;
  mask.copy(out, 2);
  for (let i = 0; i < payload.length; i += 1) {
    out[6 + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

function rawWsHandshake(opts: {
  port: number;
  path: string;
  origin?: string;
  cookie?: string;
  wsKey?: string;
}): Promise<{ statusLine: string; socket: net.Socket; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: opts.port });
    sock.once('error', reject);
    sock.once('connect', () => {
      const lines = [
        `GET ${opts.path} HTTP/1.1`,
        `Host: 127.0.0.1:${opts.port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${opts.wsKey ?? 'dGhlIHNhbXBsZSBub25jZQ=='}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (opts.origin !== undefined) lines.push(`Origin: ${opts.origin}`);
      if (opts.cookie !== undefined) lines.push(`Cookie: ${opts.cookie}`);
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      sock.off('data', onData);
      sock.off('error', reject);
      sock.on('error', () => {});
      const headerText = buf.subarray(0, idx).toString('utf8');
      const statusLine = headerText.split('\r\n')[0] ?? '';
      resolve({ statusLine, socket: sock, rest: buf.subarray(idx + 4) });
    };
    sock.on('data', onData);
  });
}

describe('gateway plugin view stream HTTP & WebSocket routes (R12)', () => {
  it('streams sanitized HTTP downloads, rejects foreign replay, aborts oversize, and allows retry', async () => {
    const rig = await startRig('stream-dl');
    const cookieA = await login(rig.baseUrl, rig.token);
    const cookieB = await login(rig.baseUrl, rig.token);

    const openRes = await fetch(`${rig.baseUrl}/api/gateway-plugins/views/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ plugin: 'stream-dl', view: 'viewer' }),
    });
    const opened = (await openRes.json()) as { ok: boolean; instance: string };
    expect(opened.ok).toBe(true);

    // Negotiate download stream
    const negRes = await fetch(`${rig.baseUrl}/api/gateway-plugins/views/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ instance: opened.instance, purpose: 'download-ok', mode: 'download' }),
    });
    expect(negRes.status).toBe(200);
    const neg = (await negRes.json()) as { ok: boolean; streamId: string; url: string; filename: string };
    expect(neg.ok).toBe(true);
    expect(neg.filename).toBe('report v1.txt');

    // Foreign session GET -> uniform 404
    const foreignRes = await fetch(`${rig.baseUrl}${neg.url}`, { headers: { Cookie: cookieB } });
    expect(foreignRes.status).toBe(404);

    // Owner GET -> 200 attachment with exact bytes
    const dlRes = await fetch(`${rig.baseUrl}${neg.url}`, { headers: { Cookie: cookieA } });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlRes.headers.get('content-disposition')).toContain('attachment; filename="report v1.txt"');
    expect(await dlRes.text()).toBe('hello artifact!');

    // Replay same streamId -> 404
    const replayRes = await fetch(`${rig.baseUrl}${neg.url}`, { headers: { Cookie: cookieA } });
    expect(replayRes.status).toBe(404);

    // Oversize download aborts mid-stream (cannot complete cleanly)
    const overNeg = (await (
      await fetch(`${rig.baseUrl}/api/gateway-plugins/views/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ instance: opened.instance, purpose: 'download-oversize', mode: 'download' }),
      })
    ).json()) as { ok: boolean; url: string };
    expect(overNeg.ok).toBe(true);
    await expect(
      fetch(`${rig.baseUrl}${overNeg.url}`, { headers: { Cookie: cookieA } }).then((r) => r.text())
    ).rejects.toThrow();

    // Retry with a fresh stream succeeds cleanly
    const retryNeg = (await (
      await fetch(`${rig.baseUrl}/api/gateway-plugins/views/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ instance: opened.instance, purpose: 'download-ok', mode: 'download' }),
      })
    ).json()) as { ok: boolean; url: string };
    const retryRes = await fetch(`${rig.baseUrl}${retryNeg.url}`, { headers: { Cookie: cookieA } });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.text()).toBe('hello artifact!');
  });

  it('upgrades WebSocket with strict Origin/auth/session gates, exchanges binary frames, and isolates control RPC', async () => {
    const rig = await startRig('stream-ws');
    const cookieA = await login(rig.baseUrl, rig.token);
    const cookieB = await login(rig.baseUrl, rig.token);

    const opened = (await (
      await fetch(`${rig.baseUrl}/api/gateway-plugins/views/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ plugin: 'stream-ws', view: 'viewer' }),
      })
    ).json()) as { ok: boolean; instance: string };

    const neg = (await (
      await fetch(`${rig.baseUrl}/api/gateway-plugins/views/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ instance: opened.instance, purpose: 'duplex-echo', mode: 'duplex' }),
      })
    ).json()) as { ok: boolean; url: string };
    expect(neg.ok).toBe(true);

    // 1. Cross-origin -> 403
    const badOrigin = await rawWsHandshake({
      port: rig.port,
      path: neg.url,
      origin: 'https://evil.example',
      cookie: cookieA,
    });
    expect(badOrigin.statusLine).toContain('403');
    badOrigin.socket.destroy();

    // 2. Unauthenticated -> 401
    const unauth = await rawWsHandshake({
      port: rig.port,
      path: neg.url,
      origin: rig.baseUrl,
    });
    expect(unauth.statusLine).toContain('401');
    unauth.socket.destroy();

    // 3. Foreign session -> 404
    const foreign = await rawWsHandshake({
      port: rig.port,
      path: neg.url,
      origin: rig.baseUrl,
      cookie: cookieB,
    });
    expect(foreign.statusLine).toContain('404');
    foreign.socket.destroy();

    // 4. Owner -> 101 Switching Protocols + bidirectional binary frames
    const ws = await rawWsHandshake({
      port: rig.port,
      path: neg.url,
      origin: rig.baseUrl,
      cookie: cookieA,
    });
    expect(ws.statusLine).toContain('101');

    const decoder = new WsFrameDecoder(1024 * 1024, false);
    const received: string[] = [];
    const pushBuf = (b: Buffer) => {
      for (const m of decoder.push(b)) {
        if (m.opcode === WS_OP_BINARY) received.push(m.payload.toString('utf8'));
      }
    };
    if (ws.rest.length > 0) pushBuf(ws.rest);
    ws.socket.on('data', pushBuf);

    // Send a binary frame from client to plugin
    ws.socket.write(maskClientBinaryFrame(Buffer.from('ping-binary')));

    // Concurrently send control RPC views.call while stream is open
    const rpcRes = await fetch(`${rig.baseUrl}/api/gateway-plugins/views/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ instance: opened.instance, method: 'control.ping' }),
    });
    expect(rpcRes.status).toBe(200);
    expect(await rpcRes.json()).toEqual({ ok: true, result: { echo: 'control.ping' } });

    await waitFor(() => received.includes('welcome-frame') && received.includes('echo:ping-binary'));
    expect(received).toContain('welcome-frame');
    expect(received).toContain('echo:ping-binary');

    // Replay same streamId while open -> 404
    const replay = await rawWsHandshake({
      port: rig.port,
      path: neg.url,
      origin: rig.baseUrl,
      cookie: cookieA,
    });
    expect(replay.statusLine).toContain('404');
    replay.socket.destroy();

    // Close cleanly
    ws.socket.write(Buffer.from([0x80 | WS_OP_CLOSE, 0x80, 0, 0, 0, 0]));
    ws.socket.destroy();
  });
});
