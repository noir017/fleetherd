import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { loadAssets } from './assets.js';
import { WebAuth } from './auth.js';
import { WebRoom, type WebuiInstance } from './room.js';
import { createWebServer, type WebServer } from './server.js';
import { TerminalSessions } from './terminal-sessions.js';
import { TopicStore } from './topics.js';

const running: WebServer[] = [];
let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-activity-'));
});

afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.stop()));
  fs.rmSync(dir, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function signIn(base: string, token = 'open-sesame'): Promise<string> {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

describe('WebUI POST /api/activity real-human activity endpoint', () => {
  it('records valid real-human interaction kinds and rejects invalid or passive kinds', async () => {
    const port = await freePort();
    const instance: WebuiInstance = {
      ...WebuiConfigSchema.parse({ type: 'webui', token: 'open-sesame' }),
      id: 'web',
      host: '127.0.0.1',
      port,
    };
    const auth = new WebAuth({ token: instance.token });
    const topics = new TopicStore(path.join(dir, 'topics.json'));
    const room = new WebRoom(instance, topics);
    const sessions = new TerminalSessions();
    room.useTerminalSessions(sessions);
    const signals: Array<{ source: string; platform: string }> = [];
    room.onHumanActivity((sig) => signals.push(sig));

    const server = createWebServer(
      room,
      auth,
      instance,
      { enabled: false, socket: '/nonexistent.sock', sessions },
      undefined,
      undefined,
      loadAssets(path.join(dir, 'no-assets'))
    );
    running.push(server);
    await server.start();

    const base = `http://127.0.0.1:${port}`;
    const cookie = await signIn(base);

    const okRes = await fetch(`${base}/api/activity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ kind: 'pointer' }),
    });
    expect(okRes.status).toBe(200);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ source: 'webui:pointer', platform: 'web' });

    const invalidRes = await fetch(`${base}/api/activity`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ kind: 'visibilitychange' }),
    });
    expect(invalidRes.status).toBe(400);
    expect(signals).toHaveLength(1);
  });
});
