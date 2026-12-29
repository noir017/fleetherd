import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DataChannelError,
  HOSTS_FORWARD_CAPABILITY,
  HOSTS_OPEN_METHOD,
  Plugin,
  dialDataChannel,
  openHostForward,
  type HostForwardClient,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const FIXTURE_PATH = path.join(REPO_ROOT, 'protocol/gateway-plugins/v1/payloads/hosts-forward.json');

async function withFakeDataSocket(
  handler: (socket: net.Socket, channel: string, remainder: Buffer) => void,
  fn: (socketPath: string) => Promise<void>
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-ts-ds-'));
  const socketPath = path.join(dir, 'd.sock');
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      socket.off('data', onData);
      const parsed = JSON.parse(buf.subarray(0, nl).toString('utf8')) as { channel?: string };
      handler(socket, parsed.channel ?? '', buf.subarray(nl + 1));
    };
    socket.on('data', onData);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });

  try {
    await fn(socketPath);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('dialDataChannel streams bidirectional raw bytes including pipelined bytes after ack', async () => {
  const expectedToken = 'tok-ts-123';
  await withFakeDataSocket(
    (socket, channel, remainder) => {
      if (channel !== expectedToken) {
        socket.end(`${JSON.stringify({ ok: false, error: 'invalid_channel' })}\n`);
        return;
      }
      // Send ack and initial raw payload in a single write.
      socket.write(`${JSON.stringify({ ok: true })}\nhello-from-host:`);
      if (remainder.length > 0) socket.write(remainder);
      socket.pipe(socket);
    },
    async (socketPath) => {
      const stream = await dialDataChannel(socketPath, expectedToken);
      const chunks: Buffer[] = [];
      const done = new Promise<Buffer>((resolve, reject) => {
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.once('end', () => resolve(Buffer.concat(chunks)));
        stream.once('error', reject);
      });
      stream.end(Buffer.from('ping-payload'));
      const got = await done;
      assert.equal(got.toString('utf8'), 'hello-from-host:ping-payload');
    }
  );
});

test('dialDataChannel rejects with DataChannelError on negative ack and respects AbortSignal', async () => {
  await withFakeDataSocket(
    (socket) => {
      socket.end(`${JSON.stringify({ ok: false, error: 'invalid_channel' })}\n`);
    },
    async (socketPath) => {
      await assert.rejects(
        () => dialDataChannel(socketPath, 'wrong-token'),
        (err: unknown) => err instanceof DataChannelError && err.code === 'invalid_channel'
      );

      const ac = new AbortController();
      ac.abort(new Error('cancelled-by-caller'));
      await assert.rejects(
        () => dialDataChannel(socketPath, 'wrong-token', { signal: ac.signal }),
        /cancelled-by-caller/
      );
    }
  );
});

test('openHostForward calls hosts.open and dials dataSocket; rejects when dataSocket missing', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as {
    openRequest: { setting: string; item: string };
    openResult: { channel: string };
  };

  assert.equal(HOSTS_FORWARD_CAPABILITY, 'hosts.forward');
  assert.equal(HOSTS_OPEN_METHOD, 'hosts.open');

  const noSockClient: HostForwardClient = {
    async request<TResult>(): Promise<TResult> {
      throw new Error('should not call request when dataSocket is absent');
    },
  };
  await assert.rejects(
    () => openHostForward(noSockClient, fixture.openRequest),
    (err: unknown) => err instanceof DataChannelError && err.code === 'data_socket_unavailable'
  );

  await withFakeDataSocket(
    (socket, channel) => {
      assert.equal(channel, fixture.openResult.channel);
      socket.write(`${JSON.stringify({ ok: true })}\n`);
      socket.pipe(socket);
    },
    async (socketPath) => {
      const seenCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const client: HostForwardClient = {
        dataSocket: socketPath,
        async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
          seenCalls.push({ method, ...(params ? { params } : {}) });
          return fixture.openResult as TResult;
        },
      };

      const stream = await openHostForward(client, fixture.openRequest);
      assert.equal(seenCalls.length, 1);
      assert.equal(seenCalls[0]?.method, HOSTS_OPEN_METHOD);
      assert.deepEqual(seenCalls[0]?.params, fixture.openRequest);

      const chunks: Buffer[] = [];
      const done = new Promise<Buffer>((resolve, reject) => {
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.once('end', () => resolve(Buffer.concat(chunks)));
        stream.once('error', reject);
      });
      stream.end(Buffer.from('echo-check'));
      assert.equal((await done).toString('utf8'), 'echo-check');
    }
  );
});

test('Plugin parses dataSocket from protocol.initialize fixture', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as {
    initializeParams: Record<string, unknown>;
  };

  const gwToPlugin = new PassThrough();
  const pluginToGw = new PassThrough();
  const plugin = new Plugin({
    input: gwToPlugin,
    output: pluginToGw,
    id: 'sample-plugin',
    version: '1.0.0',
    capabilities: { required: [HOSTS_FORWARD_CAPABILITY], optional: [] },
  });

  const runPromise = plugin.run();
  gwToPlugin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'protocol.initialize',
      params: fixture.initializeParams,
    })}\n`
  );
  gwToPlugin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      method: 'protocol.initialized',
      params: { grantedCapabilities: [HOSTS_FORWARD_CAPABILITY] },
    })}\n`
  );

  const info = await plugin.ready;
  assert.equal(info.dataSocket, '/var/lib/fleetherd/plugin-data/sample-plugin/data.sock');
  assert.equal(plugin.dataSocket, '/var/lib/fleetherd/plugin-data/sample-plugin/data.sock');

  gwToPlugin.end();
  await runPromise;
});
