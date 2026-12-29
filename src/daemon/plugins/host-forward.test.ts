import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { remoteBinary, sshArgs } from '../../remote/binaries.js';
import { FakeHost } from '../../remote/fake-host.test-helpers.js';
import { RemoteHost } from '../../remote/host.js';
import { hasGo, localHosts, nativeArch, type LocalHosts } from '../../remote/local-host.test-helpers.js';
import { createPluginCapabilityRegistry } from './capabilities.js';
import { PluginDataChannelServer } from './data-channel.js';
import {
  HOST_FORWARD_CAPABILITY,
  HOST_FORWARD_OPEN_METHOD,
  PluginHostForwardManager,
  parseForwardTargetAddress,
  type HostForwardAuditEntry,
} from './host-forward.js';
import type { GatewayPluginManifest } from './manifest.js';
import { InitializeParamsSchema, PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import { PluginSettingsStore } from './settings.js';

function makeManifest(id: string): GatewayPluginManifest {
  return {
    apiVersion: 1,
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    entry: { runtime: 'node', path: './plugin.js' },
    capabilities: { required: [HOST_FORWARD_CAPABILITY], optional: [] },
    contributes: {
      settings: [
        {
          key: 'connections',
          title: 'Connections',
          type: 'list',
          itemTitle: 'Connection',
          keyField: 'name',
          fields: [
            { key: 'name', title: 'Name', type: 'string', required: true },
            { key: 'url', title: 'URL', type: 'string', required: true },
            { key: 'host', title: 'Host', type: 'host' },
          ],
        },
      ],
    },
  };
}

function dialChannel(
  socketPath: string,
  channel: string
): Promise<{ readonly socket: net.Socket; readonly remainder: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buf = Buffer.alloc(0);
    const onError = (err: Error): void => reject(err);
    socket.once('error', onError);
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ channel })}\n`);
    });
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      socket.off('data', onData);
      socket.off('error', onError);
      const parsed = JSON.parse(buf.subarray(0, nl).toString('utf8')) as { ok?: boolean; error?: string };
      if (!parsed.ok) {
        socket.destroy();
        reject(new Error(`channel handshake failed: ${parsed.error ?? 'unknown'}`));
        return;
      }
      resolve({ socket, remainder: buf.subarray(nl + 1) });
    };
    socket.on('data', onData);
  });
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function waitForClose(socket: net.Socket, timeoutMs = 4_000): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for socket close')), timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe('parseForwardTargetAddress (R10)', () => {
  it('parses http/https/ws/wss/tcp URLs, default ports, {browser} paths, and strips credentials', () => {
    expect(parseForwardTargetAddress('http://127.0.0.1:9222/devtools/{browser}')).toEqual({
      host: '127.0.0.1',
      port: 9222,
      address: '127.0.0.1:9222',
    });
    expect(parseForwardTargetAddress('http://example.internal/path')).toEqual({
      host: 'example.internal',
      port: 80,
      address: 'example.internal:80',
    });
    expect(parseForwardTargetAddress('https://user:supersecret@example.internal/devtools/{browser}')).toEqual({
      host: 'example.internal',
      port: 443,
      address: 'example.internal:443',
    });
    expect(parseForwardTargetAddress('ws://127.0.0.1/ws')).toEqual({
      host: '127.0.0.1',
      port: 80,
      address: '127.0.0.1:80',
    });
    expect(parseForwardTargetAddress('wss://[::1]/ws')).toEqual({
      host: '::1',
      port: 443,
      address: '[::1]:443',
    });
    expect(parseForwardTargetAddress('tcp://127.0.0.1:9333')).toEqual({
      host: '127.0.0.1',
      port: 9333,
      address: '127.0.0.1:9333',
    });
    expect(parseForwardTargetAddress('127.0.0.1:9444')).toEqual({
      host: '127.0.0.1',
      port: 9444,
      address: '127.0.0.1:9444',
    });
  });

  it('rejects missing tcp port, unsupported schemes, and malformed addresses', () => {
    expect(parseForwardTargetAddress('tcp://127.0.0.1')).toBeUndefined();
    expect(parseForwardTargetAddress('file:///etc/passwd')).toBeUndefined();
    expect(parseForwardTargetAddress('javascript:alert(1)')).toBeUndefined();
    expect(parseForwardTargetAddress('127.0.0.1')).toBeUndefined();
    expect(parseForwardTargetAddress('127.0.0.1:99999')).toBeUndefined();
    expect(parseForwardTargetAddress('')).toBeUndefined();
  });
});

describe('PluginHostForwardManager with FakeHost (R10)', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setupEnv(opts: { maxBufferBytes?: number; hostCheckTimeoutMs?: number } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-hf-'));
    tempDirs.push(dir);
    const fakeHost = new FakeHost();
    const remoteHost = new RemoteHost({
      id: 'worker-a',
      ns: 'gtest00000001',
      epoch: 'epoch-1',
      transport: fakeHost.transport,
      binary: () => undefined,
      cli: () => ({ write() {}, end() {}, kill() {} }),
    });
    await remoteHost.ready();
    cleanups.push(() => remoteHost.close());

    const hosts = new Map<string, RemoteHost>([['worker-a', remoteHost]]);
    const dataChannels = new PluginDataChannelServer({ dataBaseDir: path.join(dir, 'plugin-data') });
    cleanups.push(() => dataChannels.closeAll());

    const logs: string[] = [];
    const audits: HostForwardAuditEntry[] = [];
    const hooks: { onValuesChanged?: (pluginId: string) => void } = {};

    const settings = new PluginSettingsStore({
      baseDir: dir,
      getHosts: () => [...hosts.keys()],
      onValuesChanged: (pluginId) => hooks.onValuesChanged?.(pluginId),
    });
    settings.registerManifest('plugin-a', makeManifest('plugin-a'));
    settings.registerManifest('plugin-b', makeManifest('plugin-b'));

    const manager = new PluginHostForwardManager({
      settings,
      dataChannels,
      getRemoteHost: (id) => hosts.get(id),
      hostCheckTimeoutMs: opts.hostCheckTimeoutMs ?? 500,
      ...(opts.maxBufferBytes !== undefined ? { maxBufferBytes: opts.maxBufferBytes } : {}),
      onLog: (m) => logs.push(m),
      onAudit: (a) => audits.push(a),
    });
    hooks.onValuesChanged = (pluginId) => manager.handleSettingsChanged(pluginId);
    cleanups.push(() => manager.closeAll('test_teardown'));

    const registry = createPluginCapabilityRegistry();
    manager.registerOn(registry);

    const sockA = await dataChannels.ensurePluginSocket('plugin-a');
    const resolvedA = registry.resolveForManifest(makeManifest('plugin-a'));
    const callOpen = async (
      params: Record<string, unknown>,
      pluginId = 'plugin-a'
    ): Promise<{ channel: string }> => {
      const spec = resolvedA.methods[HOST_FORWARD_OPEN_METHOD]!;
      return (await spec.handler(params, {
        pluginId,
        grantedCapabilities: new Set([HOST_FORWARD_CAPABILITY]),
        signal: new AbortController().signal,
      })) as { channel: string };
    };

    return { dir, fakeHost, remoteHost, hosts, dataChannels, settings, manager, sockA, callOpen, logs, audits };
  }

  it('transfers 10 MB bidirectionally byte-for-byte with SHA-256 match and logs audit without secrets', async () => {
    const env = await setupEnv();
    const upd = await env.settings.update('plugin-a', {
      revision: 0,
      set: {
        connections: [
          {
            name: 'browser-1',
            url: 'https://alice:topsecretpass@127.0.0.1:9222/devtools/{browser}',
            host: 'worker-a',
          },
        ],
      },
    });
    expect(upd.ok).toBe(true);

    const payloadToHost = randomBytes(10 * 1024 * 1024);
    const payloadFromHost = randomBytes(10 * 1024 * 1024);
    const receivedAtHost: Buffer[] = [];

    env.fakeHost.onConnect = (address) => {
      expect(address).toBe('127.0.0.1:9222');
      const pt = new PassThrough();
      let got = 0;
      const side = new PassThrough();
      side.on('data', (chunk: Buffer) => {
        receivedAtHost.push(chunk);
        got += chunk.length;
        if (got === payloadToHost.length) {
          // Stream 10 MB back across I/O turns so the Unix socket reader can drain.
          let off = 0;
          const pump = (): void => {
            if (off >= payloadFromHost.length) {
              pt.end();
              return;
            }
            pt.write(payloadFromHost.subarray(off, Math.min(off + 65536, payloadFromHost.length)));
            off += 65536;
            setTimeout(pump, 0);
          };
          setTimeout(pump, 0);
        }
      });
      // Build a duplex where writes go into `side` and reads come from `pt`.
      const duplex = new PassThrough();
      duplex.write = ((chunk: Buffer, enc?: unknown, cb?: unknown) =>
        side.write(chunk, enc as BufferEncoding, cb as (e?: Error | null) => void)) as typeof duplex.write;
      duplex.end = ((...args: unknown[]) => {
        side.end(...(args as []));
        return duplex;
      }) as typeof duplex.end;
      pt.on('data', (c: Buffer) => duplex.emit('data', c));
      pt.on('end', () => duplex.emit('end'));
      return duplex;
    };

    const { channel } = await env.callOpen({ setting: 'connections', item: 'browser-1' });
    const { socket, remainder } = await dialChannel(env.sockA, channel);

    const receivedFromHost: Buffer[] = remainder.length > 0 ? [remainder] : [];
    const done = new Promise<void>((resolve, reject) => {
      socket.on('data', (chunk: Buffer) => receivedFromHost.push(chunk));
      socket.once('end', () => resolve());
      socket.once('error', reject);
    });

    for (let off = 0; off < payloadToHost.length; off += 65536) {
      if (!socket.write(payloadToHost.subarray(off, off + 65536))) {
        await new Promise<void>((r) => socket.once('drain', r));
      }
    }
    await done;
    socket.destroy();
    await waitForClose(socket);

    const hostBuf = Buffer.concat(receivedAtHost);
    const clientBuf = Buffer.concat(receivedFromHost);
    expect(hostBuf.length).toBe(payloadToHost.length);
    expect(sha256Hex(hostBuf)).toBe(sha256Hex(payloadToHost));
    expect(clientBuf.length).toBe(payloadFromHost.length);
    expect(sha256Hex(clientBuf)).toBe(sha256Hex(payloadFromHost));

    expect(env.audits).toHaveLength(1);
    const audit = env.audits[0]!;
    expect(audit.pluginId).toBe('plugin-a');
    expect(audit.setting).toBe('connections');
    expect(audit.item).toBe('browser-1');
    expect(audit.host).toBe('worker-a');
    expect(audit.bytesToHost).toBe(payloadToHost.length);
    expect(audit.bytesFromHost).toBe(payloadFromHost.length);
    expect(env.logs.join('\n')).not.toContain('topsecretpass');
    expect(env.logs.join('\n')).not.toContain('alice');
  }, 30_000);

  it('rejects plugin-supplied host/port/url, unknown items, cross-plugin settings, and direct items with 0 connections', async () => {
    const env = await setupEnv();
    expect(
      (
        await env.settings.update('plugin-a', {
          revision: 0,
          set: {
            connections: [
              { name: 'direct-only', url: 'http://127.0.0.1:9222' },
              { name: 'remote-ok', url: 'http://127.0.0.1:9223', host: 'worker-a' },
            ],
          },
        })
      ).ok
    ).toBe(true);
    expect(
      (
        await env.settings.update('plugin-b', {
          revision: 0,
          set: {
            connections: [{ name: 'b-secret-item', url: 'http://127.0.0.1:9224', host: 'worker-a' }],
          },
        })
      ).ok
    ).toBe(true);

    // Security invariant: extra host/port/url/address fields MUST be rejected.
    await expect(
      env.callOpen({ setting: 'connections', item: 'remote-ok', host: 'worker-a', port: 22 })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    await expect(
      env.callOpen({ setting: 'connections', item: 'remote-ok', url: 'http://169.254.169.254/latest' })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Unknown setting or item.
    await expect(
      env.callOpen({ setting: 'nonexistent', item: 'remote-ok' })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    await expect(
      env.callOpen({ setting: 'connections', item: 'missing-item' })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Cross-plugin: plugin-a cannot open plugin-b's configured item.
    await expect(
      env.callOpen({ setting: 'connections', item: 'b-secret-item' }, 'plugin-a')
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Item without host configured -> rejected so plugin connects directly.
    await expect(
      env.callOpen({ setting: 'connections', item: 'direct-only' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'host_not_configured' },
    });

    // Offline host -> rejected, no fallback.
    const wentDown = new Promise<void>((resolve) => env.remoteHost.once('down', resolve));
    env.fakeHost.goOffline();
    await wentDown;
    await expect(
      env.callOpen({ setting: 'connections', item: 'remote-ok' })
    ).rejects.toBeInstanceOf(PluginRpcError);

    expect(env.fakeHost.connectedAddresses).toEqual([]);
  });

  it('closes forward on host drop without auto-reconnecting broken stream, then allows automatic re-open on recovery', async () => {
    const env = await setupEnv({ hostCheckTimeoutMs: 3_000 });
    expect(
      (
        await env.settings.update('plugin-a', {
          revision: 0,
          set: {
            connections: [{ name: 'c1', url: 'http://127.0.0.1:9222', host: 'worker-a' }],
          },
        })
      ).ok
    ).toBe(true);
    env.fakeHost.onConnect = () => new PassThrough();

    const { channel } = await env.callOpen({ setting: 'connections', item: 'c1' });
    const { socket } = await dialChannel(env.sockA, channel);
    expect(env.manager.activeCount('plugin-a')).toBe(1);

    // Host drops -> forward closes promptly.
    env.fakeHost.goOffline();
    await waitForClose(socket);
    expect(env.manager.activeCount('plugin-a')).toBe(0);
    expect(env.audits[0]?.reason).toBe('host_disconnected');

    // Host comes back -> RemoteHost reconnects automatically, plugin re-opens without human interaction.
    env.fakeHost.comeBack();
    const reopened = await env.callOpen({ setting: 'connections', item: 'c1' });
    const { socket: socket2 } = await dialChannel(env.sockA, reopened.channel);
    expect(env.manager.activeCount('plugin-a')).toBe(1);
    socket2.destroy();
    await waitForClose(socket2);
  });

  it('closes affected forward when operator edits or deletes its setting item while keeping unaffected forwards open', async () => {
    const env = await setupEnv();
    expect(
      (
        await env.settings.update('plugin-a', {
          revision: 0,
          set: {
            connections: [
              { name: 'keep-me', url: 'http://127.0.0.1:9222', host: 'worker-a' },
              { name: 'change-me', url: 'http://127.0.0.1:9223', host: 'worker-a' },
            ],
          },
        })
      ).ok
    ).toBe(true);
    env.fakeHost.onConnect = () => new PassThrough();

    const chKeep = await env.callOpen({ setting: 'connections', item: 'keep-me' });
    const chChange = await env.callOpen({ setting: 'connections', item: 'change-me' });
    const { socket: sockKeep } = await dialChannel(env.sockA, chKeep.channel);
    const { socket: sockChange } = await dialChannel(env.sockA, chChange.channel);
    expect(env.manager.activeCount('plugin-a')).toBe(2);

    // Operator changes change-me's port -> sockChange closes immediately, sockKeep stays alive.
    expect(
      (
        await env.settings.update('plugin-a', {
          revision: 1,
          set: {
            connections: [
              { name: 'keep-me', url: 'http://127.0.0.1:9222', host: 'worker-a' },
              { name: 'change-me', url: 'http://127.0.0.1:9999', host: 'worker-a' },
            ],
          },
        })
      ).ok
    ).toBe(true);
    await waitForClose(sockChange);
    expect(sockKeep.destroyed).toBe(false);
    expect(env.manager.activeCount('plugin-a')).toBe(1);

    // Operator deletes keep-me -> sockKeep closes immediately.
    expect(
      (
        await env.settings.update('plugin-a', {
          revision: 2,
          set: {
            connections: [{ name: 'change-me', url: 'http://127.0.0.1:9999', host: 'worker-a' }],
          },
        })
      ).ok
    ).toBe(true);
    await waitForClose(sockKeep);
    expect(env.manager.activeCount('plugin-a')).toBe(0);
  });

  it('isolates 20 concurrent forwards when half drop mid-transfer', async () => {
    const env = await setupEnv();
    expect(
      (
        await env.settings.update('plugin-a', {
          revision: 0,
          set: {
            connections: [{ name: 'mux', url: 'http://127.0.0.1:9222', host: 'worker-a' }],
          },
        })
      ).ok
    ).toBe(true);
    // Echo server per connection.
    env.fakeHost.onConnect = () => new PassThrough();

    const total = 20;
    const tasks = Array.from({ length: total }, async (_, i) => {
      const { channel } = await env.callOpen({ setting: 'connections', item: 'mux' });
      const { socket, remainder } = await dialChannel(env.sockA, channel);
      const data = randomBytes(64 * 1024);
      if (i % 2 === 0) {
        socket.write(data.subarray(0, 4096));
        socket.destroy();
        await waitForClose(socket);
        return;
      }
      const chunks: Buffer[] = remainder.length > 0 ? [remainder] : [];
      const gotAll = new Promise<void>((resolve, reject) => {
        let len = remainder.length;
        socket.on('data', (c: Buffer) => {
          chunks.push(c);
          len += c.length;
          if (len >= data.length) resolve();
        });
        socket.once('error', reject);
      });
      socket.write(data);
      await gotAll;
      expect(sha256Hex(Buffer.concat(chunks))).toBe(sha256Hex(data));
      socket.destroy();
      await waitForClose(socket);
    });

    await Promise.all(tasks);
    const deadline = Date.now() + 2_000;
    while (env.manager.activeCount('plugin-a') > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(env.manager.activeCount('plugin-a')).toBe(0);
  });

  it('drops slow consumer forward when buffer cap is exceeded without affecting other RPCs on the same host', async () => {
    const env = await setupEnv({ maxBufferBytes: 128 * 1024 });
    expect(
      (
        await env.settings.update('plugin-a', {
          revision: 0,
          set: {
            connections: [{ name: 'flood', url: 'http://127.0.0.1:9222', host: 'worker-a' }],
          },
        })
      ).ok
    ).toBe(true);

    let floodStream: PassThrough | undefined;
    env.fakeHost.onConnect = () => {
      floodStream = new PassThrough();
      return floodStream;
    };

    const { channel } = await env.callOpen({ setting: 'connections', item: 'flood' });
    const { socket } = await dialChannel(env.sockA, channel);
    // Plugin stops reading so socket write buffer fills up.
    socket.pause();

    const bigChunk = Buffer.alloc(64 * 1024, 0x41);
    const floodTimer = setInterval(() => {
      if (floodStream && !floodStream.destroyed) floodStream.write(bigChunk);
    }, 5);
    try {
      const deadline = Date.now() + 5_000;
      while (env.audits.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
    } finally {
      clearInterval(floodTimer);
      socket.destroy();
    }

    expect(env.audits[0]?.reason).toBe('slow_consumer_buffer_exceeded');
    expect(env.manager.activeCount('plugin-a')).toBe(0);

    // Concurrent RPC (representing an agent on the same host link) still works normally.
    const rpcRes = await env.remoteHost.rpc('run', { bash: 'echo ok' });
    expect(rpcRes.body.toString('utf8')).toBe('done\n');
  });

  it('matches the shared protocol/gateway-plugins/v1/payloads/hosts-forward.json fixture', () => {
    const fixturePath = path.resolve(
      process.cwd(),
      'protocol/gateway-plugins/v1/payloads/hosts-forward.json'
    );
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as Record<string, unknown>;
    const parsedInit = InitializeParamsSchema.safeParse(fixture.initializeParams);
    expect(parsedInit.success).toBe(true);
    expect(parsedInit.success && parsedInit.data.dataSocket).toBe(
      '/var/lib/fleetherd/plugin-data/sample-plugin/data.sock'
    );
  });

  it('keeps pinned ssh identity enforcement intact (security invariant 5)', () => {
    const args = sshArgs(
      {
        destination: 'ops@example.invalid',
        identityFile: '/tmp/id_ed25519',
        knownHostsFile: '/tmp/known_hosts',
      },
      'true'
    );
    expect(args).toContain('-F');
    expect(args).toContain('none');
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('UserKnownHostsFile=/tmp/known_hosts');
    expect(args).toContain('HostKeyAlgorithms=-*-cert-v01@openssh.com');
  });
});

describe.skipIf(!hasGo)('PluginHostForwardManager with real fleetherd-remote (R10)', () => {
  let hostsHarness: LocalHosts;
  const tempDirs: string[] = [];

  beforeAll(() => {
    hostsHarness = localHosts();
  }, 60_000);

  afterAll(() => {
    hostsHarness?.cleanUp();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards bytes end-to-end through real fleetherd-remote to a local TCP server', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-hfr-'));
    tempDirs.push(dir);

    const tcpServer = net.createServer((conn) => {
      conn.pipe(conn);
    });
    await new Promise<void>((r) => tcpServer.listen(0, '127.0.0.1', r));
    const tcpPort = (tcpServer.address() as AddressInfo).port;

    const hostHome = fs.mkdtempSync(path.join('/tmp', 'fd-rh-'));
    tempDirs.push(hostHome);
    const remoteHost = new RemoteHost({
      id: 'local-box',
      ns: 't1',
      epoch: 'epoch-real-1',
      transport: hostsHarness.transport(hostHome),
      binary: (arch) => remoteBinary(arch, hostsHarness.binDir),
      cli: () => ({ write() {}, end() {}, kill() {} }),
    });
    const dataChannels = new PluginDataChannelServer({ dataBaseDir: path.join(dir, 'plugin-data') });

    try {
      await remoteHost.ready();
      const settings = new PluginSettingsStore({
        baseDir: dir,
        getHosts: () => ['local-box'],
      });
      settings.registerManifest('real-plugin', makeManifest('real-plugin'));
      expect(
        (
          await settings.update('real-plugin', {
            revision: 0,
            set: {
              connections: [{ name: 'echo', url: `http://127.0.0.1:${tcpPort}`, host: 'local-box' }],
            },
          })
        ).ok
      ).toBe(true);

      const manager = new PluginHostForwardManager({
        settings,
        dataChannels,
        getRemoteHost: (id) => (id === 'local-box' ? remoteHost : undefined),
      });
      const registry = createPluginCapabilityRegistry();
      manager.registerOn(registry);
      const sockPath = await dataChannels.ensurePluginSocket('real-plugin');
      const methods = registry.resolveForManifest(makeManifest('real-plugin')).methods;

      const { channel } = (await methods[HOST_FORWARD_OPEN_METHOD]!.handler(
        { setting: 'connections', item: 'echo' },
        {
          pluginId: 'real-plugin',
          grantedCapabilities: new Set([HOST_FORWARD_CAPABILITY]),
          signal: new AbortController().signal,
        }
      )) as { channel: string };

      const { socket, remainder } = await dialChannel(sockPath, channel);
      const payload = randomBytes(512 * 1024);
      const received: Buffer[] = remainder.length > 0 ? [remainder] : [];
      const done = new Promise<void>((resolve, reject) => {
        let len = remainder.length;
        socket.on('data', (c: Buffer) => {
          received.push(c);
          len += c.length;
          if (len >= payload.length) resolve();
        });
        socket.once('error', reject);
      });
      socket.write(payload);
      await done;
      expect(sha256Hex(Buffer.concat(received))).toBe(sha256Hex(payload));

      socket.destroy();
      await waitForClose(socket);
      manager.closeAll('test_done');
      expect(nativeArch === 'amd64' || nativeArch === 'arm64').toBe(true);
    } finally {
      await dataChannels.closeAll();
      remoteHost.close();
      hostsHarness.killTransports();
      try {
        const pidPath = path.join(hostHome, '.fleetherd', 'remote', 'run', 't1', 'daemon.pid');
        process.kill(Number(fs.readFileSync(pidPath, 'utf8').trim()), 'SIGTERM');
      } catch {
        // daemon already exited
      }
      await new Promise<void>((r) => tcpServer.close(() => r()));
    }
  }, 60_000);
});
