import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { Config } from '../../config/schema.js';
import { useTempDirs } from '../../test-utils/temp-dir.test-helpers.js';
import { createPluginCapabilityRegistry } from './capabilities.js';
import { GATEWAY_PLUGIN_MANIFEST_FILENAME } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import { createPluginSession, type PluginSession } from './session.js';
import {
  MAX_KV_KEYS_PER_PLUGIN,
  MAX_KV_KEY_BYTES,
  MAX_KV_LIST_LIMIT,
  MAX_KV_PLUGIN_BYTES,
  MAX_KV_VALUE_BYTES,
  PluginKvStore,
  PluginStorageSymlinkError,
  STORAGE_KV_CAPABILITY,
  ensurePluginFilesDir,
  registerStorageKvCapability,
} from './storage.js';
import { GatewayPluginSupervisor, type GatewayPluginSupervisorConfig } from './supervisor.js';

const makeTempDir = useTempDirs();
const activeSupervisors: GatewayPluginSupervisor[] = [];

function trackSupervisor(sup: GatewayPluginSupervisor): GatewayPluginSupervisor {
  activeSupervisors.push(sup);
  return sup;
}

afterEach(async () => {
  while (activeSupervisors.length > 0) {
    const sup = activeSupervisors.pop()!;
    await sup.stop();
  }
});

interface FakePeer {
  readonly session: PluginSession;
  send(msg: Record<string, unknown>): void;
  nextFrame(): Promise<Record<string, unknown>>;
  call(id: number, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
}

function createFakePeer(opts: {
  pluginId: string;
  store: PluginKvStore;
  declareStorageKv: boolean;
}): FakePeer {
  const registry = createPluginCapabilityRegistry();
  registerStorageKvCapability(registry, opts.store);
  const resolved = registry.resolveForManifest({
    capabilities: opts.declareStorageKv ? { required: [STORAGE_KV_CAPABILITY] } : {},
  });

  const pluginStdout = new PassThrough();
  const pluginStdin = new PassThrough();
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  let buf = '';

  pluginStdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const w = waiters.shift();
        if (w) w(parsed);
        else queue.push(parsed);
      }
      nl = buf.indexOf('\n');
    }
  });

  const session = createPluginSession({
    stdout: pluginStdout,
    stdin: pluginStdin,
    pluginId: opts.pluginId,
    gatewayVersion: '4.5.0',
    availableCapabilities: resolved.availableCapabilities,
    methods: resolved.methods,
  });

  const nextFrame = (): Promise<Record<string, unknown>> => {
    const item = queue.shift();
    if (item) return Promise.resolve(item);
    return new Promise((resolve) => waiters.push(resolve));
  };

  const send = (msg: Record<string, unknown>): void => {
    pluginStdout.write(`${JSON.stringify(msg)}\n`);
  };

  return {
    session,
    send,
    nextFrame,
    async call(id: number, method: string, params?: Record<string, unknown>) {
      send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      while (true) {
        const frame = await nextFrame();
        if (frame.id === id) return frame;
      }
    },
    close() {
      session.close('test cleanup');
      pluginStdout.end();
      pluginStdin.end();
    },
  };
}

async function handshakePeer(peer: FakePeer, pluginId: string, requestKv: boolean): Promise<void> {
  const startPromise = peer.session.start();
  const initReq = await peer.nextFrame();
  expect(initReq.method).toBe('protocol.initialize');
  peer.send({
    jsonrpc: '2.0',
    id: initReq.id,
    result: {
      apiVersion: 1,
      pluginId,
      pluginVersion: '0.1.0',
      capabilities: {
        required: requestKv ? [STORAGE_KV_CAPABILITY] : [],
        optional: [],
      },
    },
  });
  const initializedNote = await peer.nextFrame();
  expect(initializedNote.method).toBe('protocol.initialized');
  await startPromise;
}

function makeSupervisorConfig(
  plugins: NonNullable<Config['plugins']>
): GatewayPluginSupervisorConfig {
  return { agents: [], platforms: {}, plugins };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

function writeDataDirPlugin(root: string, name: string, id: string, recordFile: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, GATEWAY_PLUGIN_MANIFEST_FILENAME),
    JSON.stringify({
      id,
      name: `Plugin ${id}`,
      version: '0.1.0',
      apiVersion: 1,
      entry: { runtime: 'node', path: 'index.mjs' },
      capabilities: { required: [STORAGE_KV_CAPABILITY], optional: [] },
    })
  );
  const script = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const recordFile = ${JSON.stringify(recordFile)};
let reqSeq = 100;
const pending = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

function call(method, params) {
  const id = ++reqSeq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

const rl = readline.createInterface({ input: process.stdin });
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
    const dataDir = msg.params.dataDir;
    const markerFile = path.join(dataDir, 'state.txt');
    const existedBefore = fs.existsSync(markerFile);
    const prev = existedBefore ? fs.readFileSync(markerFile, 'utf8') : null;
    fs.writeFileSync(markerFile, 'persisted-by-' + msg.params.pluginId);
    fs.appendFileSync(recordFile, JSON.stringify({ event: 'init', pluginId: msg.params.pluginId, dataDir, existedBefore, prev }) + '\\n');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        apiVersion: 1,
        pluginId: msg.params.pluginId,
        pluginVersion: '0.1.0',
        capabilities: { required: ['storage.kv'], optional: [] },
      },
    });
    return;
  }
  if (msg.method === 'protocol.initialized') {
    const before = await call('storage.get', { key: 'boot-count' });
    const nextCount = before.found ? before.value + 1 : 1;
    await call('storage.set', { key: 'boot-count', value: nextCount });
    fs.appendFileSync(recordFile, JSON.stringify({ event: 'kv', pluginId: ${JSON.stringify(id)}, bootCount: nextCount }) + '\\n');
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

describe('PluginKvStore & storage.kv capability', () => {
  it('isolates data by session pluginId and ignores spoofed pluginId in params', async () => {
    const baseDir = makeTempDir('kv-iso-');
    const store = new PluginKvStore({ baseDir });

    const alpha = createFakePeer({ pluginId: 'plugin-alpha', store, declareStorageKv: true });
    const beta = createFakePeer({ pluginId: 'plugin-beta', store, declareStorageKv: true });
    try {
      await handshakePeer(alpha, 'plugin-alpha', true);
      await handshakePeer(beta, 'plugin-beta', true);

      expect(
        await alpha.call(1, 'storage.set', { key: 'shared-name', value: { owner: 'alpha' } })
      ).toMatchObject({ result: {} });
      expect(
        await beta.call(1, 'storage.set', { key: 'shared-name', value: { owner: 'beta' } })
      ).toMatchObject({ result: {} });

      // Alpha tries to spoof beta's pluginId in params — still reads/lists/deletes only alpha's own data.
      expect(
        await alpha.call(2, 'storage.get', { key: 'shared-name', pluginId: 'plugin-beta' })
      ).toMatchObject({ result: { found: true, value: { owner: 'alpha' } } });

      expect(
        await alpha.call(3, 'storage.set', {
          key: 'only-alpha',
          value: 42,
          pluginId: 'plugin-beta',
        })
      ).toMatchObject({ result: {} });

      expect(
        await beta.call(2, 'storage.get', { key: 'only-alpha', pluginId: 'plugin-alpha' })
      ).toMatchObject({ result: { found: false } });
      expect(await beta.call(3, 'storage.list', { pluginId: 'plugin-alpha' })).toMatchObject({
        result: { keys: ['shared-name'] },
      });
      expect(
        await beta.call(4, 'storage.delete', { key: 'only-alpha', pluginId: 'plugin-alpha' })
      ).toMatchObject({ result: { deleted: false } });

      // Alpha's key is still untouched.
      expect(await alpha.call(4, 'storage.get', { key: 'only-alpha' })).toMatchObject({
        result: { found: true, value: 42 },
      });
    } finally {
      alpha.close();
      beta.close();
    }
  });

  it('rejects storage.* calls when manifest did not declare storage.kv', async () => {
    const baseDir = makeTempDir('kv-nocap-');
    const store = new PluginKvStore({ baseDir });
    const peer = createFakePeer({ pluginId: 'no-storage', store, declareStorageKv: false });
    try {
      await handshakePeer(peer, 'no-storage', false);
      for (const [idx, method] of [
        'storage.get',
        'storage.set',
        'storage.delete',
        'storage.list',
      ].entries()) {
        const res = await peer.call(idx + 1, method, { key: 'a', value: 1 });
        expect(res.error).toBeDefined();
        expect((res.error as { code: number }).code).toBe(PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND);
      }
    } finally {
      peer.close();
    }
  });

  it('stores pathological keys safely inside kv/ with 0700/0600 permissions and rejects symlinks', async () => {
    const baseDir = makeTempDir('kv-safe-');
    const store = new PluginKvStore({ baseDir });
    const weirdKeys = ['../../x', '/etc/passwd', 'with\0null', 'line1\nline2', '中文键🔑'];

    for (const key of weirdKeys) {
      await store.set('demo-plugin', key, { ok: key });
    }
    for (const key of weirdKeys) {
      expect(await store.get('demo-plugin', key)).toEqual({ found: true, value: { ok: key } });
    }

    const kvDir = path.join(baseDir, 'plugin-data', 'demo-plugin', 'kv');
    expect(fs.statSync(path.join(baseDir, 'plugin-data')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(baseDir, 'plugin-data', 'demo-plugin')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(kvDir).mode & 0o777).toBe(0o700);

    const files = fs.readdirSync(kvDir);
    expect(files.length).toBe(weirdKeys.length);
    for (const file of files) {
      expect(file).toMatch(/^[0-9a-f]{64}$/);
      expect(fs.statSync(path.join(kvDir, file)).mode & 0o777).toBe(0o600);
    }
    expect(fs.existsSync(path.join(baseDir, 'plugin-data', 'x'))).toBe(false);

    // Rejects key length outside 1..256 UTF-8 bytes.
    await expect(store.set('demo-plugin', '', 1)).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_key' },
    });
    await expect(store.set('demo-plugin', 'a'.repeat(MAX_KV_KEY_BYTES + 1), 1)).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_key' },
    });

    // Symlink at kv/ is refused.
    const outside = makeTempDir('kv-outside-');
    const symPluginDir = path.join(baseDir, 'plugin-data', 'sym-plugin');
    fs.mkdirSync(symPluginDir, { recursive: true });
    fs.symlinkSync(outside, path.join(symPluginDir, 'kv'));
    await expect(store.set('sym-plugin', 'k', 1)).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    });
    await expect(store.get('sym-plugin', 'k')).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    });

    // Symlink at plugin-data/<id> is refused.
    fs.symlinkSync(outside, path.join(baseDir, 'plugin-data', 'sym-root'));
    await expect(store.set('sym-root', 'k', 1)).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    });

    // Symlink at individual key file is refused on read and write.
    const victimFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(victimFile, JSON.stringify({ key: 'link-key', value: 'leaked' }));
    const linkHash = createHash('sha256').update('link-key', 'utf8').digest('hex');
    fs.symlinkSync(victimFile, path.join(kvDir, linkHash));
    await expect(store.get('demo-plugin', 'link-key')).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    });
    await expect(store.set('demo-plugin', 'link-key', 'overwrite')).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    });
    expect(fs.readFileSync(victimFile, 'utf8')).toContain('leaked');

    // Symlink at plugin-data itself is refused.
    const baseDir2 = makeTempDir('kv-symbase-');
    fs.symlinkSync(outside, path.join(baseDir2, 'plugin-data'));
    expect(() => ensurePluginFilesDir(baseDir2, 'demo-plugin')).toThrow(PluginStorageSymlinkError);
  });

  it('enforces value size, plugin total quota, and max keys limits without altering old values', async () => {
    expect(MAX_KV_VALUE_BYTES).toBe(256 * 1024);
    expect(MAX_KV_PLUGIN_BYTES).toBe(64 * 1024 * 1024);
    expect(MAX_KV_KEYS_PER_PLUGIN).toBe(10_000);
    expect(MAX_KV_LIST_LIMIT).toBe(200);

    const baseDir = makeTempDir('kv-limits-');
    const store = new PluginKvStore({
      baseDir,
      maxValueBytes: 128,
      maxPluginBytes: 150,
      maxKeys: 3,
    });

    await store.set('lim', 'k1', 'old-v1');

    // 1. Value too large -> -32602, old value intact.
    await expect(store.set('lim', 'k1', 'x'.repeat(200))).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'value_too_large' },
    });
    expect(await store.get('lim', 'k1')).toEqual({ found: true, value: 'old-v1' });

    // 2. Max keys -> 3 keys succeed, 4th fails, updating existing key still succeeds.
    await store.set('lim', 'k2', 'v2');
    await store.set('lim', 'k3', 'v3');
    await expect(store.set('lim', 'k4', 'v4')).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'max_keys_exceeded' },
    });
    await store.set('lim', 'k2', 'v2-updated');
    expect(await store.get('lim', 'k2')).toEqual({ found: true, value: 'v2-updated' });

    // 3. Plugin total quota -> fails with plugin_quota_exceeded, old value intact.
    await expect(store.set('lim', 'k1', 'y'.repeat(110))).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'plugin_quota_exceeded' },
    });
    expect(await store.get('lim', 'k1')).toEqual({ found: true, value: 'old-v1' });
  });

  it('paginates storage.list sorted by key with prefix, after, and limit <= 200', async () => {
    const baseDir = makeTempDir('kv-list-');
    const store = new PluginKvStore({ baseDir });
    for (const k of ['b/2', 'a/3', 'a/1', 'a/2', 'b/1']) {
      await store.set('p1', k, k);
    }

    const page1 = await store.list('p1', { prefix: 'a/', limit: 2 });
    expect(page1).toEqual({ keys: ['a/1', 'a/2'], next: 'a/2' });
    const page2 = await store.list('p1', { prefix: 'a/', after: page1.next, limit: 2 });
    expect(page2).toEqual({ keys: ['a/3'] });

    await expect(store.list('p1', { limit: 201 })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_limit' },
    });
  });

  it('serializes concurrent writes to the same key, cleans up temp files, and isolates corrupted entries', async () => {
    const baseDir = makeTempDir('kv-conc-');
    const logs: string[] = [];
    const store = new PluginKvStore({ baseDir, onLog: (m) => logs.push(m) });

    // Concurrent writes to same key settle in arrival order (last wins).
    await Promise.all([
      store.set('p1', 'hot', 1),
      store.set('p1', 'hot', 2),
      store.set('p1', 'hot', 3),
      store.set('p1', 'other', 'ok'),
    ]);
    expect(await store.get('p1', 'hot')).toEqual({ found: true, value: 3 });
    expect(await store.get('p1', 'other')).toEqual({ found: true, value: 'ok' });

    // Stale temp file is cleaned up on startup and not counted.
    const kvDir = path.join(baseDir, 'plugin-data', 'p1', 'kv');
    const staleTmp = path.join(kvDir, '.tmp-99999-1-abcd');
    fs.writeFileSync(staleTmp, 'partial garbage');

    // Corrupt one entry file; reading it returns -32603, logs, keeps file on disk, other keys work.
    const badHash = createHash('sha256').update('hot', 'utf8').digest('hex');
    const badPath = path.join(kvDir, badHash);
    fs.writeFileSync(badPath, '{not valid json');

    const restarted = new PluginKvStore({ baseDir, onLog: (m) => logs.push(m) });
    expect(await restarted.get('p1', 'other')).toEqual({ found: true, value: 'ok' });
    expect(await restarted.list('p1')).toEqual({ keys: ['other'] });
    expect(fs.existsSync(staleTmp)).toBe(false);

    await expect(restarted.get('p1', 'hot')).rejects.toBeInstanceOf(PluginRpcError);
    await expect(restarted.get('p1', 'hot')).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    });
    expect(fs.existsSync(badPath)).toBe(true);
    expect(logs.some((l) => l.includes('corrupted storage entry'))).toBe(true);
  });

  it('keeps old value intact when disk write fails (e.g. read-only kv dir)', async () => {
    if (process.getuid?.() === 0) return; // root bypasses chmod 0500
    const baseDir = makeTempDir('kv-eacces-');
    const store = new PluginKvStore({ baseDir, onLog: () => {} });
    await store.set('p1', 'k', 'original');

    const kvDir = path.join(baseDir, 'plugin-data', 'p1', 'kv');
    fs.chmodSync(kvDir, 0o500);
    try {
      await expect(store.set('p1', 'k', 'updated')).rejects.toMatchObject({
        code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
      });
    } finally {
      fs.chmodSync(kvDir, 0o700);
    }
    expect(await store.get('p1', 'k')).toEqual({ found: true, value: 'original' });
  });

  it('provides per-plugin 0700 dataDir in protocol.initialize and persists dataDir + KV across restarts', async () => {
    const root = makeTempDir('kv-e2e-');
    const configRoot = path.join(root, 'cfg');
    const recordA = path.join(root, 'rec-a.jsonl');
    const recordB = path.join(root, 'rec-b.jsonl');
    const dirA = writeDataDirPlugin(root, 'pa', 'plugin-a', recordA);
    const dirB = writeDataDirPlugin(root, 'pb', 'plugin-b', recordB);

    const cfg = makeSupervisorConfig([
      { path: dirA, enabled: true },
      { path: dirB, enabled: true },
    ]);

    const sup1 = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        configDir: configRoot,
        onLog: () => {},
      })
    );
    sup1.configure(cfg);
    await waitFor(
      () =>
        fs.existsSync(recordA) &&
        fs.readFileSync(recordA, 'utf8').includes('"event":"kv"') &&
        fs.existsSync(recordB) &&
        fs.readFileSync(recordB, 'utf8').includes('"event":"kv"')
    );
    await sup1.stop();

    // Restart gateway with a brand new supervisor pointing at the same configDir.
    const sup2 = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        configDir: configRoot,
        onLog: () => {},
      })
    );
    sup2.configure(cfg);
    await waitFor(
      () => fs.readFileSync(recordA, 'utf8').trim().split('\n').length >= 4
    );
    await sup2.stop();

    const eventsA = fs
      .readFileSync(recordA, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const eventsB = fs
      .readFileSync(recordB, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    const initA1 = eventsA.find((e) => e.event === 'init')!;
    const initA2 = eventsA.filter((e) => e.event === 'init')[1]!;
    const initB1 = eventsB.find((e) => e.event === 'init')!;

    expect(initA1.dataDir).toBe(path.join(configRoot, 'plugin-data', 'plugin-a', 'files'));
    expect(initA2.dataDir).toBe(initA1.dataDir);
    expect(initA1.existedBefore).toBe(false);
    expect(initA2.existedBefore).toBe(true);
    expect(initA2.prev).toBe('persisted-by-plugin-a');
    expect(initB1.dataDir).toBe(path.join(configRoot, 'plugin-data', 'plugin-b', 'files'));
    expect(initB1.dataDir).not.toBe(initA1.dataDir);
    expect(fs.statSync(initA1.dataDir as string).mode & 0o777).toBe(0o700);

    const kvCountsA = eventsA.filter((e) => e.event === 'kv').map((e) => e.bootCount);
    expect(kvCountsA).toEqual([1, 2]);
  });
});
