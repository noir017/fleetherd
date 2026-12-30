import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_UNIX_SOCKET_PATH_BYTES,
  PluginDataChannelServer,
} from './data-channel.js';

function connectAndHandshake(
  socketPath: string,
  payloadLine: string,
  trailing?: Buffer
): Promise<{ readonly response: Record<string, unknown>; readonly socket: net.Socket; readonly remainder: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buf = Buffer.alloc(0);
    const onError = (err: Error): void => reject(err);
    socket.once('error', onError);
    socket.once('connect', () => {
      const lineBuf = Buffer.from(`${payloadLine}\n`, 'utf8');
      socket.write(trailing ? Buffer.concat([lineBuf, trailing]) : lineBuf);
    });
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      socket.off('data', onData);
      socket.off('error', onError);
      const line = buf.subarray(0, nl).toString('utf8');
      const remainder = buf.subarray(nl + 1);
      resolve({ response: JSON.parse(line) as Record<string, unknown>, socket, remainder });
    };
    socket.on('data', onData);
  });
}

describe('PluginDataChannelServer (R10)', () => {
  const tempDirs: string[] = [];
  const servers: PluginDataChannelServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.closeAll();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix = 'fd-dc-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('creates 0700 dir and 0600 unix socket, accepts single-use token, preserves pipelined bytes, and cleans up', async () => {
    const baseDir = mkTemp();
    const srv = new PluginDataChannelServer({ dataBaseDir: baseDir });
    servers.push(srv);

    const sockPath = await srv.ensurePluginSocket('demo-plugin');
    expect(fs.existsSync(sockPath)).toBe(true);
    if (process.platform !== 'win32') {
      const dirMode = fs.statSync(path.dirname(sockPath)).mode & 0o777;
      const sockMode = fs.statSync(sockPath).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(sockMode).toBe(0o600);
    }

    let serverReceived = Buffer.alloc(0);
    let clientTask!: Promise<void>;
    const receivedDone = new Promise<void>((resolve) => {
      const issued = srv.issueChannel('demo-plugin', {
        purpose: 'test',
        onAccept: (sock, initialData) => {
          serverReceived = Buffer.concat([serverReceived, initialData]);
          sock.on('data', (chunk: Buffer) => {
            serverReceived = Buffer.concat([serverReceived, chunk]);
            if (serverReceived.length >= 10) {
              sock.write(Buffer.from('pong'));
              resolve();
            }
          });
        },
      });

      clientTask = (async () => {
        const { response, socket, remainder } = await connectAndHandshake(
          sockPath,
          JSON.stringify({ channel: issued.channel }),
          Buffer.from('hello')
        );
        expect(response).toEqual({ ok: true });
        socket.write(Buffer.from('world'));

        const reply = await new Promise<Buffer>((res) => {
          let acc = remainder;
          if (acc.length >= 4) return res(acc);
          socket.on('data', (c: Buffer) => {
            acc = Buffer.concat([acc, c]);
            if (acc.length >= 4) res(acc);
          });
        });
        expect(reply.toString('utf8')).toBe('pong');
        socket.destroy();

        // Single-use: second attempt with the same token must be rejected.
        const second = await connectAndHandshake(
          sockPath,
          JSON.stringify({ channel: issued.channel })
        );
        expect(second.response.ok).toBe(false);
        second.socket.destroy();
      })();
    });

    await receivedDone;
    await clientTask;
    expect(serverReceived.toString('utf8')).toBe('helloworld');

    await srv.closePlugin('demo-plugin');
    expect(fs.existsSync(sockPath)).toBe(false);
  });

  it('rejects expired tokens and cross-plugin token redemption', async () => {
    const baseDir = mkTemp();
    let now = 1_000_000;
    const srv = new PluginDataChannelServer({
      dataBaseDir: baseDir,
      tokenTtlMs: 30_000,
      clock: { now: () => now },
    });
    servers.push(srv);

    const sockA = await srv.ensurePluginSocket('plugin-a');
    const sockB = await srv.ensurePluginSocket('plugin-b');

    let acceptedA = 0;
    const tokA = srv.issueChannel('plugin-a', {
      purpose: 'test',
      onAccept: (s) => {
        acceptedA += 1;
        s.destroy();
      },
    });

    // Cross-plugin: plugin-b tries to redeem plugin-a's token -> rejected.
    const cross = await connectAndHandshake(sockB, JSON.stringify({ channel: tokA.channel }));
    expect(cross.response.ok).toBe(false);
    cross.socket.destroy();
    expect(acceptedA).toBe(0);

    // Advance past 30s TTL -> expired token must be rejected even on plugin-a's socket.
    now += 31_000;
    const expired = await connectAndHandshake(sockA, JSON.stringify({ channel: tokA.channel }));
    expect(expired.response.ok).toBe(false);
    expired.socket.destroy();
    expect(acceptedA).toBe(0);
  });

  it('falls back to a short socket path when dataBaseDir exceeds unix socket path limit', async () => {
    const root = mkTemp();
    const deepDir = path.join(root, 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40));
    fs.mkdirSync(deepDir, { recursive: true });
    const shortRoot = mkTemp('fd-s-');

    const srv = new PluginDataChannelServer({
      dataBaseDir: deepDir,
      shortSocketBaseDir: shortRoot,
    });
    servers.push(srv);

    const sockPath = await srv.ensurePluginSocket('long-path-plugin');
    expect(Buffer.byteLength(sockPath, 'utf8')).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
    expect(sockPath.startsWith(shortRoot)).toBe(true);
    expect(fs.existsSync(sockPath)).toBe(true);

    const issued = srv.issueChannel('long-path-plugin', {
      purpose: 'test',
      onAccept: (s) => s.end(),
    });
    const { response, socket } = await connectAndHandshake(
      sockPath,
      JSON.stringify({ channel: issued.channel })
    );
    expect(response).toEqual({ ok: true });
    socket.destroy();
  });

  it('rejects malformed or oversized handshake lines cleanly', async () => {
    const baseDir = mkTemp();
    const srv = new PluginDataChannelServer({ dataBaseDir: baseDir });
    servers.push(srv);
    const sockPath = await srv.ensurePluginSocket('bad-client');

    const badJson = await connectAndHandshake(sockPath, 'not-json');
    expect(badJson.response).toEqual({ ok: false, error: 'invalid_handshake' });
    badJson.socket.destroy();

    const oversized = await connectAndHandshake(sockPath, 'x'.repeat(5000));
    expect(oversized.response).toEqual({ ok: false, error: 'handshake_too_large' });
    oversized.socket.destroy();
  });

  it('restores process umask synchronously across concurrent binds while keeping sockets 0600', async () => {
    if (process.platform === 'win32') return;
    const baseDir = mkTemp();
    const srv = new PluginDataChannelServer({ dataBaseDir: baseDir });
    servers.push(srv);

    const savedUmask = process.umask(0o022);
    try {
      const sockA = srv.startPluginSocket('plugin-a');
      expect(process.umask()).toBe(0o022);
      expect(fs.statSync(sockA).mode & 0o077).toBe(0);

      const sockB = srv.startPluginSocket('plugin-b');
      expect(process.umask()).toBe(0o022);
      expect(fs.statSync(sockB).mode & 0o077).toBe(0);

      await Promise.all([
        srv.ensurePluginSocket('plugin-a'),
        srv.ensurePluginSocket('plugin-b'),
      ]);
      expect(process.umask()).toBe(0o022);
      expect(fs.statSync(sockA).mode & 0o777).toBe(0o600);
      expect(fs.statSync(sockB).mode & 0o777).toBe(0o600);

      const probe = path.join(baseDir, 'probe.txt');
      fs.writeFileSync(probe, 'ok\n', { mode: 0o444 });
      expect(fs.statSync(probe).mode & 0o777).toBe(0o444);
    } finally {
      process.umask(savedUmask);
    }
  });
});
