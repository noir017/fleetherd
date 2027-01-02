import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import type { ManagedTopicControlActionName } from '../workbench.js';
import { loadAssets } from './assets.js';
import { WebAuth } from './auth.js';
import { WebRoom, type WebuiInstance } from './room.js';
import { createWebServer, type WebServer } from './server.js';
import { TerminalSessions } from './terminal-sessions.js';
import { TopicStore } from './topics.js';

const tmpDirs: string[] = [];
const runningServers: WebServer[] = [];

function makeTempDir(prefix = 'webui-gw-entries-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map((s) => s.stop()));
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function startTestServer() {
  const dir = makeTempDir();
  const port = await freePort();
  const cfg = WebuiConfigSchema.parse({
    type: 'webui',
    host: '127.0.0.1',
    port,
    token: 'secret-token',
  });
  const instance: WebuiInstance = {
    ...cfg,
    id: 'web',
    host: '127.0.0.1',
    port,
  };
  const store = new TopicStore(path.join(dir, 'topics.json'));
  const room = new WebRoom(instance, store);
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
  const baseUrl = `http://127.0.0.1:${port}`;
  const loginRes = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'secret-token' }),
  });
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  return {
    room,
    baseUrl,
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json',
    },
  };
}

describe('gateway-plugin-entry-routes', () => {
  it('serves GET /api/gateway-plugins/entries and POST /api/gateway-plugins/entries/action', async () => {
    const { room, baseUrl, headers } = await startTestServer();
    const topic = room.createTopic('Demo');
    const convKey = room.conversationKeyForTopic(topic.id);

    const triggerAction = vi.fn(async (req) => ({
      ok: true as const,
      message: `triggered:${req.entry}:${req.conversation ?? 'global'}`,
    }));

    room.useGatewayPluginEntries({
      hasDeclaredEntries: () => true,
      list: (resolveTopicId) => [
        {
          pluginId: 'demo',
          id: 'tool-1',
          where: 'topic-tool',
          title: 'Tool One',
          icon: 'browser',
          show: 'set',
          visible: false,
          action: 'run',
          badge: 2,
          topics: {
            [resolveTopicId?.(convKey) ?? convKey]: { visible: true, badge: 2 },
          },
        },
      ],
      invokeAction: triggerAction,
    });

    const listRes = await fetch(`${baseUrl}/api/gateway-plugins/entries`, { headers });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      entries: {
        pluginId: string;
        id: string;
        topics?: Record<string, { visible: boolean; badge?: number }>;
        badge?: number;
      }[];
    };
    expect(listBody.entries).toHaveLength(1);
    expect(listBody.entries[0]).toMatchObject({
      pluginId: 'demo',
      id: 'tool-1',
      badge: 2,
      topics: { [topic.id]: { visible: true, badge: 2 } },
    });

    const actRes = await fetch(`${baseUrl}/api/gateway-plugins/entries/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        plugin: 'demo',
        entry: 'tool-1',
        topic: topic.id,
        message: 'm-9',
      }),
    });
    expect(actRes.status).toBe(200);
    const actBody = (await actRes.json()) as { ok: boolean; message: string };
    expect(actBody).toEqual({
      ok: true,
      message: `triggered:tool-1:${convKey}`,
    });
    expect(triggerAction).toHaveBeenCalledWith(
      expect.objectContaining({
        plugin: 'demo',
        entry: 'tool-1',
        topic: topic.id,
        conversation: convKey,
        message: 'm-9',
      })
    );
  });

  it('serves POST /api/topics/managed-control and enforces valid actions', async () => {
    const { room, baseUrl, headers } = await startTestServer();
    const topic = room.createTopic('Managed');
    const calls: { thread?: string; action: ManagedTopicControlActionName }[] = [];

    room.useManagedTopicControl((ref, action) => {
      calls.push({ thread: ref.thread, action });
      if (action === 'pause-all') {
        return { ok: true, controlStatus: 'paused', pausedAll: true };
      }
      return { ok: true, controlStatus: action === 'pause' ? 'paused' : 'active', pausedAll: false };
    });

    const okRes = await fetch(`${baseUrl}/api/topics/managed-control`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ topic: topic.id, action: 'pause' }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, controlStatus: 'paused', pausedAll: false });
    expect(calls).toEqual([{ thread: topic.id, action: 'pause' }]);

    const badRes = await fetch(`${baseUrl}/api/topics/managed-control`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ topic: topic.id, action: 'invalid-op' }),
    });
    expect(badRes.status).toBe(400);
  });

  it('POST /api/topics/managed-visibility reveals a collapsed managed work topic and validates payload (G2)', async () => {
    const { room, baseUrl, headers } = await startTestServer();
    const topic = room.createTopic('Work session');
    const calls: string[] = [];
    room.useManagedTopicReveal((ref) => {
      if (ref.thread) calls.push(ref.thread);
      return { ok: true, visibility: 'visible', changed: true };
    });

    const okRes = await fetch(`${baseUrl}/api/topics/managed-visibility`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ topic: topic.id, visibility: 'visible' }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, visibility: 'visible', changed: true });
    expect(calls).toEqual([topic.id]);

    const badRes = await fetch(`${baseUrl}/api/topics/managed-visibility`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ topic: topic.id, visibility: 'collapsed' }),
    });
    expect(badRes.status).toBe(400);
  });

  it('GET /api/gateway-plugins/notifications lists persisted notifications and resolves topic ids', async () => {
    const { room, baseUrl, headers } = await startTestServer();
    const topic = room.createTopic('Iter Main');
    const convKey = room.conversationKeyForTopic(topic.id);
    room.useGatewayPluginNotifications({
      list: () => [
        {
          pluginId: 'iteration',
          id: 'complete:it-1:r2',
          groupId: 'iterations',
          groupTitle: { default: 'Iterations', en: 'Iterations', 'zh-CN': '迭代' },
          title: { default: 'Iteration completed: Auth', en: 'Iteration completed: Auth', 'zh-CN': '迭代已完成：Auth' },
          body: { default: '2/2 tasks completed', en: '2/2 tasks completed', 'zh-CN': '已完成 2/2 项任务' },
          at: 1700000000000,
          topic: convKey,
          openView: {
            view: 'iterations',
            topic: convKey,
            params: { iteration: 'it-1' },
          },
        },
      ],
    });

    const res = await fetch(`${baseUrl}/api/gateway-plugins/notifications`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      notifications: Array<{ id: string; topic?: string; openView?: { topic?: string; view: string } }>;
    };
    expect(body.ok).toBe(true);
    expect(body.notifications).toHaveLength(1);
    expect(body.notifications[0]?.topic).toBe(topic.id);
    expect(body.notifications[0]?.openView?.topic).toBe(topic.id);
  });
});
