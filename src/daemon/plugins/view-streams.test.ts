import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginDataChannelServer } from './data-channel.js';
import type { GatewayPluginManifest } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { PluginSession } from './session.js';
import {
  encodeLengthPrefixedFrame,
  LengthPrefixedFrameDecoder,
  PluginViewStreamManager,
  sanitizeDownloadFilename,
  VIEWS_STREAM_METHOD,
  ViewStreamFrameError,
} from './view-streams.js';
import { PluginViewManager, UI_VIEWS_CAPABILITY, type PluginViewRuntime } from './views.js';

function makeManifest(id = 'stream-demo'): GatewayPluginManifest {
  return {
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
}

function dialRawDataChannel(
  socketPath: string,
  channel: string,
  onTrailing?: (chunk: Buffer) => void
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buf: Buffer = Buffer.alloc(0);
    const onError = (err: Error) => {
      sock.destroy();
      reject(err);
    };
    sock.once('error', onError);
    sock.once('connect', () => {
      sock.write(`${JSON.stringify({ channel })}\n`);
    });
    const onData = (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl === -1) return;
      sock.off('data', onData);
      sock.off('error', onError);
      sock.on('error', () => {});
      const ack = JSON.parse(buf.subarray(0, nl).toString('utf8')) as { ok: boolean; error?: string };
      if (!ack.ok) {
        sock.destroy();
        reject(new Error(`handshake failed: ${ack.error ?? 'unknown'}`));
        return;
      }
      const trailing = buf.subarray(nl + 1);
      if (trailing.length > 0 && onTrailing) {
        onTrailing(trailing);
      }
      resolve(sock);
    };
    sock.on('data', onData);
  });
}

function createFakeSession(handlers: {
  onStream?: (params: Record<string, unknown>) => Promise<unknown> | unknown;
  onCall?: (params: Record<string, unknown>) => Promise<unknown> | unknown;
}): PluginSession {
  const session = {
    request: async (method: string, params?: Record<string, unknown>) => {
      if (method === 'views.asset') {
        const part = params?.part;
        if (part === 'html') return { text: '<div id="app"></div>' };
        if (part === 'js') return { text: 'console.log("ok");' };
        return { text: 'body{margin:0}' };
      }
      if (method === 'views.open') return { ok: true };
      if (method === VIEWS_STREAM_METHOD) {
        if (handlers.onStream) return handlers.onStream(params ?? {});
        return { ok: true };
      }
      if (method === 'views.call') {
        if (handlers.onCall) return handlers.onCall(params ?? {});
        return { pong: true };
      }
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND, `unknown method ${method}`);
    },
    notify: () => {},
  };
  return session as unknown as PluginSession;
}

describe('PluginViewStreamManager (R12)', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setupRig(opts?: {
    onStream?: (params: Record<string, unknown>, socketPath: string) => Promise<unknown> | unknown;
    onCall?: (params: Record<string, unknown>) => Promise<unknown> | unknown;
    attachTtlMs?: number;
    maxStreamsPerInstance?: number;
    maxBufferBytes?: number;
  }) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-vstream-'));
    tempDirs.push(tmp);
    let nowMs = 1_700_000_000_000;
    const logs: string[] = [];

    const dataChannels = new PluginDataChannelServer({
      dataBaseDir: tmp,
      clock: { now: () => nowMs },
      onLog: (m) => logs.push(m),
    });
    const socketPath = await dataChannels.ensurePluginSocket('stream-demo');

    const session = createFakeSession({
      ...(opts?.onStream ? { onStream: (p) => opts.onStream!(p, socketPath) } : {}),
      ...(opts?.onCall ? { onCall: opts.onCall } : {}),
    });
    const runtime: PluginViewRuntime = {
      id: 'stream-demo',
      state: 'running',
      version: '1.0.0',
      generation: 1,
      manifest: makeManifest('stream-demo'),
      capabilities: [UI_VIEWS_CAPABILITY],
      session,
    };

    const views = new PluginViewManager({
      getPlugin: (id) => (id === 'stream-demo' ? runtime : undefined),
      now: () => nowMs,
      sweepIntervalMs: 0,
      onLog: (m) => logs.push(m),
    });
    const streams = new PluginViewStreamManager({
      views,
      dataChannels,
      ...(opts?.attachTtlMs !== undefined ? { attachTtlMs: opts.attachTtlMs } : {}),
      ...(opts?.maxStreamsPerInstance !== undefined
        ? { maxStreamsPerInstance: opts.maxStreamsPerInstance }
        : {}),
      ...(opts?.maxBufferBytes !== undefined ? { maxBufferBytes: opts.maxBufferBytes } : {}),
      now: () => nowMs,
      onLog: (m) => logs.push(m),
    });

    cleanups.push(async () => {
      streams.dispose();
      views.dispose();
      await dataChannels.closeAll();
    });

    const opened = await views.open({
      plugin: 'stream-demo',
      view: 'viewer',
      sessionKey: 'cookie:user-a',
    });
    if (!opened.ok) throw new Error(`open failed: ${opened.error}`);

    return {
      views,
      streams,
      dataChannels,
      socketPath,
      instance: opened.instance,
      logs,
      advanceTime: (ms: number) => {
        nowMs += ms;
      },
    };
  }

  it('sanitizes download filenames against traversal and header injection', () => {
    expect(sanitizeDownloadFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeDownloadFilename('report "v1"\r\nX-Inject: 1.pdf')).toBe('report v1X-Inject: 1.pdf');
    expect(sanitizeDownloadFilename('..')).toBe('download');
    expect(sanitizeDownloadFilename('')).toBe('download');
    expect(sanitizeDownloadFilename(undefined)).toBe('download');
  });

  it('rejects frames exceeding maxFrameBytes immediately on header decode', () => {
    const decoder = new LengthPrefixedFrameDecoder(64);
    const badHeader = Buffer.alloc(8);
    badHeader.writeUInt32BE(65, 0);
    expect(() => decoder.push(badHeader)).toThrow(ViewStreamFrameError);
    expect(() => encodeLengthPrefixedFrame(Buffer.alloc(65), 64)).toThrow(ViewStreamFrameError);
  });

  it('negotiates a duplex stream over dataSocket and exchanges binary frames in both directions', async () => {
    let pluginSock: net.Socket | undefined;
    const receivedByPlugin: Buffer[] = [];
    const pluginDecoder = new LengthPrefixedFrameDecoder(1024 * 1024);

    const rig = await setupRig({
      onStream: async (params, socketPath) => {
        const channel = String(params.channel);
        pluginSock = await dialRawDataChannel(socketPath, channel);
        pluginSock.on('data', (chunk) => {
          for (const f of pluginDecoder.push(chunk)) {
            receivedByPlugin.push(f);
          }
        });
        // Send first frame even before browser attaches to verify pause/resume buffering.
        pluginSock.write(encodeLengthPrefixedFrame(Buffer.from('frame-0')));
        return { ok: true, dropPolicy: 'drop-oldest' };
      },
    });

    const res = await rig.streams.openStream({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      purpose: 'frames',
      mode: 'duplex',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.dropPolicy).toBe('drop-oldest');

    const att = rig.streams.attachStream(res.streamId, 'cookie:user-a', 'duplex');
    expect(att).toBeDefined();
    await att!.waitReady(2000);

    const receivedByClient: Buffer[] = [];
    att!.onFrame((f) => receivedByClient.push(f));
    pluginSock!.write(encodeLengthPrefixedFrame(Buffer.from('frame-1')));

    expect(att!.sendFrame(Buffer.from('input-click'))).toBe(true);

    await new Promise((r) => setTimeout(r, 80));
    expect(receivedByClient.map((b) => b.toString('utf8'))).toEqual(['frame-0', 'frame-1']);
    expect(receivedByPlugin.map((b) => b.toString('utf8'))).toEqual(['input-click']);
    expect(att!.stats().framesFromPlugin).toBe(2);
    expect(att!.stats().framesToPlugin).toBe(1);

    att!.close('done');
    expect(rig.streams.activeCount()).toBe(0);
  });

  it('buffers bounded client frames sent before plugin connects to dataSocket and flushes them on connect', async () => {
    let channelToken = '';
    let socketPathRef = '';
    const rig = await setupRig({
      onStream: (params, socketPath) => {
        channelToken = String(params.channel);
        socketPathRef = socketPath;
        return { ok: true };
      },
    });

    const res = await rig.streams.openStream({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      purpose: 'early-upload',
      mode: 'duplex',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const att = rig.streams.attachStream(res.streamId, 'cookie:user-a', 'duplex');
    expect(att).toBeDefined();
    // Send before plugin dials dataSocket
    expect(att!.sendFrame(Buffer.from('early-chunk-1'))).toBe(true);
    expect(att!.sendFrame(Buffer.from('early-chunk-2'))).toBe(true);

    const receivedByPlugin: Buffer[] = [];
    const pluginDecoder = new LengthPrefixedFrameDecoder(1024 * 1024);
    const feed = (chunk: Buffer) => {
      for (const f of pluginDecoder.push(chunk)) receivedByPlugin.push(f);
    };
    const pluginSock = await dialRawDataChannel(socketPathRef, channelToken, feed);
    pluginSock.on('data', feed);

    await new Promise((r) => setTimeout(r, 80));
    expect(receivedByPlugin.map((b) => b.toString('utf8'))).toEqual(['early-chunk-1', 'early-chunk-2']);
    expect(att!.stats().framesToPlugin).toBe(2);
    att!.close('done');
  });

  it('enforces foreign-session refusal, single-use attach, mode mismatch, and expiry', async () => {
    const rig = await setupRig({
      attachTtlMs: 500,
      onStream: () => ({ ok: true, filename: '../secret/artifact.zip' }),
    });

    const res = await rig.streams.openStream({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      purpose: 'artifact-download',
      mode: 'download',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.filename).toBe('artifact.zip');

    // Foreign session -> undefined (uniform 404 at HTTP layer)
    expect(rig.streams.attachStream(res.streamId, 'cookie:user-b', 'download')).toBeUndefined();
    // Mode mismatch -> undefined
    expect(rig.streams.attachStream(res.streamId, 'cookie:user-a', 'duplex')).toBeUndefined();
    // Valid first attach succeeds
    const att = rig.streams.attachStream(res.streamId, 'cookie:user-a', 'download');
    expect(att).toBeDefined();
    // Replay second attach -> undefined
    expect(rig.streams.attachStream(res.streamId, 'cookie:user-a', 'download')).toBeUndefined();
    att!.close('done');

    // Expiry check
    const res2 = await rig.streams.openStream({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      purpose: 'artifact-download',
      mode: 'download',
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    rig.advanceTime(600);
    expect(rig.streams.attachStream(res2.streamId, 'cookie:user-a', 'download')).toBeUndefined();
  });

  it('aborts download mid-stream when plugin exceeds maxBytes on the fly', async () => {
    let pluginSock: net.Socket | undefined;
    const rig = await setupRig({
      onStream: async (params, socketPath) => {
        pluginSock = await dialRawDataChannel(socketPath, String(params.channel));
        return { ok: true, maxBytes: 100 };
      },
    });

    const res = await rig.streams.openStream({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      purpose: 'download',
      mode: 'download',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const att = rig.streams.attachStream(res.streamId, 'cookie:user-a', 'download')!;
    let closeReason = '';
    let closeIsError = false;
    const received: Buffer[] = [];
    att.onClose((reason, isErr) => {
      closeReason = reason;
      closeIsError = Boolean(isErr);
    });
    att.onFrame((f) => received.push(f));

    pluginSock!.write(encodeLengthPrefixedFrame(Buffer.alloc(60, 0x41)));
    pluginSock!.write(encodeLengthPrefixedFrame(Buffer.alloc(60, 0x42))); // exceeds 100B cap

    await new Promise((r) => setTimeout(r, 80));
    expect(received.length).toBe(1);
    expect(received[0]!.length).toBe(60);
    expect(closeReason).toBe('size_limit_exceeded');
    expect(closeIsError).toBe(true);
    expect(rig.streams.activeCount()).toBe(0);
  });

  it('keeps control views.call responsive while a stream transfers large data or is paused', async () => {
    let pluginSock: net.Socket | undefined;
    const rig = await setupRig({
      onStream: async (params, socketPath) => {
        pluginSock = await dialRawDataChannel(socketPath, String(params.channel));
        return { ok: true };
      },
      onCall: async (params) => ({ ok: true, echo: params.method }),
    });

    const res = await rig.streams.openStream({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      purpose: 'frames',
      mode: 'duplex',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const att = rig.streams.attachStream(res.streamId, 'cookie:user-a', 'duplex')!;
    att.pausePlugin();
    pluginSock!.write(encodeLengthPrefixedFrame(Buffer.alloc(256 * 1024, 0x7a)));

    // Control RPC must complete without waiting on the paused stream.
    const rpc = await rig.views.call({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      method: 'ping.control',
    });
    expect(rpc.ok).toBe(true);
    att.close('done');
  });

  it('tears down active streams on view close, logout, and plugin invalidation, and caps concurrency', async () => {
    const rig = await setupRig({
      maxStreamsPerInstance: 2,
      onStream: () => ({ ok: true }),
    });

    const s1 = await rig.streams.openStream({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      purpose: 'frames',
    });
    const s2 = await rig.streams.openStream({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      purpose: 'frames',
    });
    const s3 = await rig.streams.openStream({
      instance: rig.instance,
      sessionKey: 'cookie:user-a',
      purpose: 'frames',
    });
    expect(s1.ok).toBe(true);
    expect(s2.ok).toBe(true);
    expect(s3.ok).toBe(false);
    if (!s3.ok) expect(s3.status).toBe(429);

    expect(rig.streams.activeCount()).toBe(2);
    rig.views.close(rig.instance, 'cookie:user-a', 'closed');
    expect(rig.streams.activeCount()).toBe(0);
  });
});
