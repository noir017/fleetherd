import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  FrameWriteError,
  type FrameCloseEvent,
  type FrameCloseReason,
  type PluginLogLine,
} from './frames.js';
import {
  MAX_FRAME_BYTES,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_METHODS,
  PROTOCOL_TIMEOUTS_MS,
  PingParamsSchema,
  parseProtocolMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type RequestId,
} from './protocol.js';
import {
  PluginRpcError,
  createPluginRpcConnection,
  type PluginNotificationHandler,
  type PluginRequestHandler,
  type PluginRpcConnection,
} from './rpc.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');
const CASES_DIR = path.join(REPO_ROOT, 'protocol/gateway-plugins/v1/cases');

const flushAsync = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Deferred<T = unknown> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RpcHarness {
  readonly stdout: PassThrough;
  readonly stdin: PassThrough;
  readonly stderr: PassThrough;
  readonly rpc: PluginRpcConnection;
  readonly requests: JsonRpcRequest[];
  readonly notifications: JsonRpcNotification[];
  readonly logs: string[];
  readonly stderrLogs: PluginLogLine[];
  readonly closes: FrameCloseEvent[];
  readonly sentRawChunks: Buffer[];
  sentFrames(): Record<string, unknown>[];
  feedFrame(frame: Record<string, unknown>): void;
}

function createRpcHarness(
  overrides: {
    stdin?: Writable;
    onRequest?: PluginRequestHandler;
    omitRequestHandler?: boolean;
    onNotification?: PluginNotificationHandler;
    onClose?: (event: FrameCloseEvent) => void;
    onLog?: (message: string) => void;
    onStderr?: (entry: PluginLogLine) => void;
    maxFrameBytes?: number;
    maxWriteBufferBytes?: number;
    maxLogLineBytes?: number;
    idGenerator?: () => RequestId;
  } = {}
): RpcHarness {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const requests: JsonRpcRequest[] = [];
  const notifications: JsonRpcNotification[] = [];
  const logs: string[] = [];
  const stderrLogs: PluginLogLine[] = [];
  const closes: FrameCloseEvent[] = [];
  const sentRawChunks: Buffer[] = [];

  if (!overrides.stdin) {
    stdin.on('data', (chunk: Buffer) => {
      sentRawChunks.push(Buffer.from(chunk));
    });
  }

  const onRequest: PluginRequestHandler | undefined = overrides.omitRequestHandler
    ? undefined
    : (req, ctx) => {
        requests.push(req);
        if (overrides.onRequest) return overrides.onRequest(req, ctx);
        throw new PluginRpcError(PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND, `unknown method: ${req.method}`);
      };

  const rpc = createPluginRpcConnection({
    stdout,
    stdin: overrides.stdin ?? stdin,
    stderr,
    maxFrameBytes: overrides.maxFrameBytes,
    maxWriteBufferBytes: overrides.maxWriteBufferBytes,
    maxLogLineBytes: overrides.maxLogLineBytes,
    idGenerator: overrides.idGenerator,
    onRequest,
    onNotification: (notif) => {
      notifications.push(notif);
      return overrides.onNotification?.(notif);
    },
    onClose: (event) => {
      closes.push(event);
      overrides.onClose?.(event);
    },
    onLog: (msg) => {
      logs.push(msg);
      overrides.onLog?.(msg);
    },
    onStderr: (entry) => {
      stderrLogs.push(entry);
      overrides.onStderr?.(entry);
    },
  });

  return {
    stdout,
    stdin,
    stderr,
    rpc,
    requests,
    notifications,
    logs,
    stderrLogs,
    closes,
    sentRawChunks,
    sentFrames: () => {
      const text = Buffer.concat(sentRawChunks).toString('utf8');
      if (!text) return [];
      return text
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    feedFrame: (frame) => {
      stdout.write(`${JSON.stringify(frame)}\n`);
    },
  };
}

function makeExactByteFrame(targetBytes: number, id: RequestId = 1): string {
  const skeleton = JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: PROTOCOL_METHODS.ping,
    params: { payload: '' },
  });
  const pad = 'a'.repeat(Math.max(0, targetBytes - Buffer.byteLength(skeleton, 'utf8')));
  const frame = JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: PROTOCOL_METHODS.ping,
    params: { payload: pad },
  });
  expect(Buffer.byteLength(frame, 'utf8')).toBe(targetBytes);
  return frame;
}

describe('PluginRpcConnection request/response correlation', () => {
  it('isolates request IDs across directions and distinguishes numeric 1 from string "1"', async () => {
    const dNum = createDeferred<unknown>();
    const dStr = createDeferred<unknown>();

    const h = createRpcHarness({
      onRequest: (req) => {
        if (req.id === 1) return dNum.promise;
        if (req.id === '1') return dStr.promise;
        return { unexpected: req.id };
      },
    });

    const outReq = h.rpc.request('plugin.work', { tag: 'gw' });
    h.feedFrame({ jsonrpc: '2.0', id: 1, method: 'gateway.echo', params: { kind: 'num' } });
    h.feedFrame({ jsonrpc: '2.0', id: '1', method: 'gateway.echo', params: { kind: 'str' } });

    expect(h.rpc.pendingOutgoingCount).toBe(1);
    expect(h.rpc.pendingIncomingCount).toBe(2);

    h.feedFrame({ jsonrpc: '2.0', id: 1, result: { from: 'plugin' } });
    await expect(outReq).resolves.toEqual({ from: 'plugin' });

    dStr.resolve({ kind: 'str' });
    dNum.resolve({ kind: 'num' });
    await flushAsync();

    expect(h.rpc.pendingOutgoingCount).toBe(0);
    expect(h.rpc.pendingIncomingCount).toBe(0);
    expect(h.sentFrames()).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'plugin.work', params: { tag: 'gw' } },
      { jsonrpc: '2.0', id: '1', result: { kind: 'str' } },
      { jsonrpc: '2.0', id: 1, result: { kind: 'num' } },
    ]);
  });

  it('correlates out-of-order responses and handles synchronous peer replies inside send()', async () => {
    const h = createRpcHarness();
    const p1 = h.rpc.request('demo.first');
    const p2 = h.rpc.request('demo.second');
    const p3 = h.rpc.request('demo.third');

    h.feedFrame({ jsonrpc: '2.0', id: 3, result: 'third' });
    h.feedFrame({ jsonrpc: '2.0', id: 1, result: 'first' });
    h.feedFrame({ jsonrpc: '2.0', id: 2, result: 'second' });

    await expect(Promise.all([p1, p2, p3])).resolves.toEqual(['first', 'second', 'third']);
    expect(h.rpc.pendingOutgoingCount).toBe(0);

    // Fake peer responds synchronously before stdin.write returns.
    const syncStdout = new PassThrough();
    const syncStdin = new Writable({
      write(chunk: Buffer, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8').trim()) as JsonRpcRequest;
        syncStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.method } })}\n`);
        cb();
      },
    });
    const syncRpc = createPluginRpcConnection({ stdout: syncStdout, stdin: syncStdin });
    await expect(syncRpc.request('sync.call')).resolves.toEqual({ echo: 'sync.call' });
    expect(syncRpc.pendingOutgoingCount).toBe(0);
  });

  it('completes fast incoming requests ahead of slow ones and supports re-entrant outgoing requests', async () => {
    const slowGate = createDeferred<unknown>();

    const h = createRpcHarness({
      onRequest: async (req) => {
        if (req.method === 'gateway.slow') return slowGate.promise;
        if (req.method === 'gateway.fast') return { fast: true };
        if (req.method === 'gateway.reentrant') {
          const sub = await h.rpc.request<{ v: number }>('plugin.sub', { x: 2 });
          return { doubled: sub.v * 2 };
        }
        return null;
      },
    });

    h.feedFrame({ jsonrpc: '2.0', id: 10, method: 'gateway.slow' });
    h.feedFrame({ jsonrpc: '2.0', id: 11, method: 'gateway.fast' });
    h.feedFrame({ jsonrpc: '2.0', id: 12, method: 'gateway.reentrant' });
    await flushAsync();

    // Fast reply arrived while slow is still pending, and reentrant sent outgoing id=1.
    expect(h.sentFrames()).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'plugin.sub', params: { x: 2 } },
      { jsonrpc: '2.0', id: 11, result: { fast: true } },
    ]);

    h.feedFrame({ jsonrpc: '2.0', id: 1, result: { v: 21 } });
    await flushAsync();
    expect(h.sentFrames()[2]).toEqual({ jsonrpc: '2.0', id: 12, result: { doubled: 42 } });

    slowGate.resolve({ slow: true });
    await flushAsync();
    expect(h.sentFrames()[3]).toEqual({ jsonrpc: '2.0', id: 10, result: { slow: true } });
    expect(h.rpc.pendingIncomingCount).toBe(0);
  });

  it('rejects duplicate in-flight incoming request IDs with -32600 and allows reuse after completion', async () => {
    const first = createDeferred<unknown>();
    let calls = 0;
    const h = createRpcHarness({
      onRequest: () => {
        calls += 1;
        return calls === 1 ? first.promise : { run: calls };
      },
    });

    h.feedFrame({ jsonrpc: '2.0', id: 7, method: 'gateway.op' });
    h.feedFrame({ jsonrpc: '2.0', id: 7, method: 'gateway.op' });
    await flushAsync();

    expect(calls).toBe(1);
    expect(h.sentFrames()).toEqual([
      {
        jsonrpc: '2.0',
        id: 7,
        error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST, message: expect.any(String) },
      },
    ]);

    first.resolve({ run: 1 });
    await flushAsync();
    expect(h.sentFrames()[1]).toEqual({ jsonrpc: '2.0', id: 7, result: { run: 1 } });

    // Reuse id 7 after completion.
    h.feedFrame({ jsonrpc: '2.0', id: 7, method: 'gateway.op' });
    await flushAsync();
    expect(calls).toBe(2);
    expect(h.sentFrames()[2]).toEqual({ jsonrpc: '2.0', id: 7, result: { run: 2 } });
  });

  it('ignores duplicate, unmatched, and id:null responses without replying or leaking payload in logs', async () => {
    const h = createRpcHarness();
    const p = h.rpc.request('plugin.ping');
    h.feedFrame({ jsonrpc: '2.0', id: 1, result: { secret: 'FIRST_RESULT' } });
    await expect(p).resolves.toEqual({ secret: 'FIRST_RESULT' });

    const beforeCount = h.sentFrames().length;
    h.feedFrame({ jsonrpc: '2.0', id: 1, result: { secret: 'DUPLICATE_SECRET' } });
    h.feedFrame({ jsonrpc: '2.0', id: '1', result: { secret: 'STRING_ID_SECRET' } });
    h.feedFrame({
      jsonrpc: '2.0',
      id: 99,
      error: { code: -32005, message: 'UNMATCHED_ERR_MSG', data: { secret: 'ERR_DATA_SECRET' } },
    });
    h.feedFrame({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'NULL_ID_ERR_MSG', data: { secret: 'NULL_DATA_SECRET' } },
    });
    await flushAsync();

    expect(h.rpc.closed).toBe(false);
    expect(h.sentFrames()).toHaveLength(beforeCount);
    expect(h.logs).toHaveLength(4);
    expect(h.logs[0]).toContain('id=1');
    expect(h.logs[1]).toContain('id="1"');
    expect(h.logs[2]).toContain('id=99');
    expect(h.logs[3]).toContain('id=null');

    const joinedLogs = h.logs.join('\n');
    expect(joinedLogs).not.toContain('DUPLICATE_SECRET');
    expect(joinedLogs).not.toContain('STRING_ID_SECRET');
    expect(joinedLogs).not.toContain('ERR_DATA_SECRET');
    expect(joinedLogs).not.toContain('NULL_DATA_SECRET');
  });

  it('delivers non-cancel notifications without replying, intercepts protocol.cancel, and supports notify()', async () => {
    const h = createRpcHarness();
    const sendRes = h.rpc.notify(PROTOCOL_METHODS.initialized, { grantedCapabilities: [] });
    expect(sendRes).toEqual({ ok: true });
    expect(h.sentFrames()).toEqual([
      {
        jsonrpc: '2.0',
        method: PROTOCOL_METHODS.initialized,
        params: { grantedCapabilities: [] },
      },
    ]);

    h.feedFrame({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 1, reason: 'test' } });
    h.feedFrame({ jsonrpc: '2.0', method: 'events.custom', params: { n: 1 } });
    await flushAsync();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]?.method).toBe('events.custom');
    expect(h.sentFrames()).toHaveLength(1);
  });
});

describe('PluginRpcConnection error handling & response safety', () => {
  it('maps sync throw, async rejection, and non-Error throw to generic -32603 while preserving PluginRpcError', async () => {
    const h = createRpcHarness({
      onRequest: (req) => {
        if (req.method === 'fail.sync') throw new Error('SECRET_SYNC_CRASH');
        if (req.method === 'fail.async') return Promise.reject(new Error('SECRET_ASYNC_CRASH'));
        if (req.method === 'fail.nonerror') throw 'SECRET_STRING_THROW';
        if (req.method === 'fail.rpc') {
          throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'not allowed', { scope: 'x' });
        }
        return { ok: true };
      },
    });

    h.stdout.write(
      [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'fail.sync' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'fail.async' }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'fail.nonerror' }),
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'fail.rpc' }),
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ok.after' }),
        '',
      ].join('\n')
    );
    await flushAsync();

    expect(h.rpc.closed).toBe(false);
    const byId = new Map(h.sentFrames().map((f) => [f.id, f]));
    expect(byId.size).toBe(5);

    for (const id of [1, 2, 3]) {
      const frame = byId.get(id)!;
      expect(frame.error).toEqual({
        code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        message: 'Internal error',
      });
      expect(JSON.stringify(frame)).not.toContain('SECRET_');
    }

    expect(byId.get(4)).toEqual({
      jsonrpc: '2.0',
      id: 4,
      error: {
        code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        message: 'not allowed',
        data: { scope: 'x' },
      },
    });
    expect(byId.get(5)).toEqual({ jsonrpc: '2.0', id: 5, result: { ok: true } });

    const allLogs = h.logs.join('\n');
    expect(allLogs).toContain('SECRET_SYNC_CRASH');
    expect(allLogs).toContain('SECRET_ASYNC_CRASH');
    expect(allLogs).toContain('SECRET_STRING_THROW');
  });

  it('replies -32601 when no request handler is provided', async () => {
    const h = createRpcHarness({ omitRequestHandler: true });
    h.feedFrame({ jsonrpc: '2.0', id: 1, method: 'demo.missing' });
    await flushAsync();

    expect(h.sentFrames()).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        error: { code: PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND, message: expect.any(String) },
      },
    ]);
  });

  it('converts undefined result to null and falls back to -32603 on oversized or unserializable responses', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const h = createRpcHarness({
      onRequest: (req) => {
        if (req.method === 'res.undef') return undefined;
        if (req.method === 'res.big') return { blob: 'x'.repeat(MAX_FRAME_BYTES) };
        if (req.method === 'res.bigint') return { n: 1n };
        if (req.method === 'res.circular') return circular;
        if (req.method === 'err.bigdata') {
          throw new PluginRpcError(-32005, 'too big', { blob: 'y'.repeat(MAX_FRAME_BYTES) });
        }
        return { alive: true };
      },
    });

    h.feedFrame({ jsonrpc: '2.0', id: 1, method: 'res.undef' });
    h.feedFrame({ jsonrpc: '2.0', id: 2, method: 'res.big' });
    h.feedFrame({ jsonrpc: '2.0', id: 3, method: 'res.bigint' });
    h.feedFrame({ jsonrpc: '2.0', id: 4, method: 'res.circular' });
    h.feedFrame({ jsonrpc: '2.0', id: 5, method: 'err.bigdata' });
    h.feedFrame({ jsonrpc: '2.0', id: 6, method: 'res.alive' });
    await flushAsync();

    expect(h.rpc.closed).toBe(false);
    const frames = h.sentFrames();
    expect(frames).toHaveLength(6);

    expect(frames[0]).toEqual({ jsonrpc: '2.0', id: 1, result: null });
    expect(parseProtocolMessage(frames[0]).kind).toBe('success');

    expect(frames[1]).toEqual({
      jsonrpc: '2.0',
      id: 2,
      error: {
        code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        message: 'Response for res.big exceeded maximum frame size',
        data: { reason: 'frame_too_large', method: 'res.big' },
      },
    });
    expect(frames[2]).toEqual({
      jsonrpc: '2.0',
      id: 3,
      error: { code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR, message: 'Internal error' },
    });
    expect(frames[3]).toEqual({
      jsonrpc: '2.0',
      id: 4,
      error: { code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR, message: 'Internal error' },
    });
    expect(frames[4]).toEqual({
      jsonrpc: '2.0',
      id: 5,
      error: {
        code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        message: 'Response for err.bigdata exceeded maximum frame size',
        data: { reason: 'frame_too_large', method: 'err.bigdata' },
      },
    });
    expect(frames[5]).toEqual({ jsonrpc: '2.0', id: 6, result: { alive: true } });
  });

  it('rejects caller with PluginRpcError when peer returns an error response', async () => {
    const h = createRpcHarness();
    const p = h.rpc.request('plugin.fail');
    h.feedFrame({
      jsonrpc: '2.0',
      id: 1,
      error: { code: PROTOCOL_ERROR_CODES.RATE_LIMITED, message: 'slow down', data: { retryMs: 500 } },
    });

    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginRpcError);
    expect((err as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.RATE_LIMITED);
    expect((err as PluginRpcError).message).toBe('slow down');
    expect((err as PluginRpcError).data).toEqual({ retryMs: 500 });
  });

  it('fails outgoing oversized or unserializable requests immediately with FrameWriteError without writing or closing', async () => {
    const h = createRpcHarness();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const bigErr = await h.rpc
      .request('plugin.big', { data: 'a'.repeat(MAX_FRAME_BYTES) })
      .catch((e: unknown) => e);
    expect(bigErr).toBeInstanceOf(FrameWriteError);
    expect((bigErr as FrameWriteError).code).toBe('frame_too_large');

    const bigIntErr = await h.rpc
      .request('plugin.bigint', { n: 1n })
      .catch((e: unknown) => e);
    expect(bigIntErr).toBeInstanceOf(FrameWriteError);
    expect((bigIntErr as FrameWriteError).code).toBe('serialization_error');

    const circErr = await h.rpc
      .request('plugin.circ', circular)
      .catch((e: unknown) => e);
    expect(circErr).toBeInstanceOf(FrameWriteError);
    expect((circErr as FrameWriteError).code).toBe('serialization_error');

    expect(h.sentRawChunks).toEqual([]);
    expect(h.rpc.pendingOutgoingCount).toBe(0);
    expect(h.rpc.closed).toBe(false);

    const okPromise = h.rpc.request('plugin.ok');
    h.feedFrame({ jsonrpc: '2.0', id: 4, result: { ok: true } });
    await expect(okPromise).resolves.toEqual({ ok: true });
  });
});

describe('PluginRpcConnection disconnect semantics & callback isolation', () => {
  const disconnectScenarios: Array<{
    name: string;
    expectedReason: FrameCloseReason;
    trigger: (h: RpcHarness) => void;
    makeStdin?: () => Writable;
    maxWriteBufferBytes?: number;
  }> = [
    {
      name: 'clean EOF',
      expectedReason: 'eof',
      trigger: (h) => h.stdout.end(),
    },
    {
      name: 'half-frame EOF',
      expectedReason: 'truncated_frame',
      trigger: (h) => {
        h.stdout.write('{"jsonrpc":"2.0","id":1');
        h.stdout.end();
      },
    },
    {
      name: 'oversized inbound frame',
      expectedReason: 'frame_too_large',
      trigger: (h) => h.stdout.write(`${makeExactByteFrame(MAX_FRAME_BYTES + 1, 99)}\n`),
    },
    {
      name: 'malformed JSON',
      expectedReason: 'parse_error',
      trigger: (h) => h.stdout.write('{broken json\n'),
    },
    {
      name: 'write buffer overflow',
      expectedReason: 'write_buffer_overflow',
      maxWriteBufferBytes: 1024,
      makeStdin: () =>
        new Writable({
          highWaterMark: 128,
          write(_chunk, _enc, _cb) {
            // Stalled peer.
          },
        }),
      trigger: (h) => {
        for (let i = 0; i < 10; i++) {
          if (h.rpc.closed) break;
          void h.rpc.request('plugin.flood', { pad: 'x'.repeat(300) });
        }
      },
    },
    {
      name: 'write error',
      expectedReason: 'write_error',
      makeStdin: () =>
        new Writable({
          write(_chunk, _enc, cb) {
            cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
          },
        }),
      trigger: (h) => {
        void h.rpc.request('plugin.trigger_epipe');
      },
    },
    {
      name: 'caller close()',
      expectedReason: 'closed',
      trigger: (h) => h.rpc.close('manual shutdown'),
    },
  ];

  for (const scenario of disconnectScenarios) {
    it(`settles pending requests and aborts handlers with -32004 before onClose on ${scenario.name}`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const order: string[] = [];
        const lateIncoming = createDeferred<unknown>();
        let incomingSignal: AbortSignal | undefined;
        let incomingAbortedAtClose = false;
        let pendingOutgoingAtClose = -1;
        let pendingIncomingAtClose = -1;
        let settlements = 0;

        const h = createRpcHarness({
          stdin: scenario.makeStdin?.(),
          maxWriteBufferBytes: scenario.maxWriteBufferBytes,
          onRequest: (_req, ctx) => {
            incomingSignal = ctx.signal;
            ctx.signal.addEventListener('abort', () => {
              order.push('incomingAborted');
            });
            return lateIncoming.promise;
          },
          onClose: () => {
            pendingOutgoingAtClose = h.rpc.pendingOutgoingCount;
            pendingIncomingAtClose = h.rpc.pendingIncomingCount;
            incomingAbortedAtClose = incomingSignal?.aborted ?? false;
            order.push('onClose');
          },
        });

        h.feedFrame({ jsonrpc: '2.0', id: 'in-1', method: 'gateway.slow' });
        const pending = h.rpc.request('plugin.wait');
        const caught = pending.catch((err: unknown) => {
          settlements += 1;
          order.push('rejected');
          return err;
        });

        scenario.trigger(h);
        const err = await caught;
        await flushAsync();

        expect(h.rpc.closed).toBe(true);
        expect(settlements).toBe(1);
        expect(err).toBeInstanceOf(PluginRpcError);
        expect((err as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED);
        expect((err as PluginRpcError).message).toContain(scenario.expectedReason);
        expect(h.closes).toHaveLength(1);
        expect(h.closes[0]?.reason).toBe(scenario.expectedReason);
        expect(h.rpc.pendingOutgoingCount).toBe(0);
        expect(h.rpc.pendingIncomingCount).toBe(0);
        expect(pendingOutgoingAtClose).toBe(0);
        expect(pendingIncomingAtClose).toBe(0);
        expect(incomingAbortedAtClose).toBe(true);
        expect(incomingSignal?.aborted).toBe(true);
        expect(incomingSignal?.reason).toBeInstanceOf(PluginRpcError);
        expect((incomingSignal?.reason as PluginRpcError).code).toBe(
          PROTOCOL_ERROR_CODES.CONNECTION_CLOSED
        );
        expect(order.indexOf('incomingAborted')).toBeLessThan(order.indexOf('onClose'));
        expect(vi.getTimerCount()).toBe(0);

        // Advancing the clock by 1 hour after close must emit no frames and no second settlement.
        const sentBeforeClock = h.sentRawChunks.length;
        vi.advanceTimersByTime(3_600_000);
        await flushAsync();
        expect(h.sentRawChunks.length).toBe(sentBeforeClock);
        expect(settlements).toBe(1);

        // Late incoming result after close must be silently dropped.
        const sentBeforeLate = h.sentRawChunks.length;
        lateIncoming.resolve({ late: true });
        await flushAsync();
        expect(h.sentRawChunks.length).toBe(sentBeforeLate);

        // Request after close fails immediately with -32004.
        const afterErr = await h.rpc.request('plugin.after').catch((e: unknown) => e);
        expect(afterErr).toBeInstanceOf(PluginRpcError);
        expect((afterErr as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED);

        expect(order).toContain('onClose');
        expect(order).toContain('rejected');
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it('settles pending requests before invoking onClose and emits no unhandledRejection for unawaited requests', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      let pendingAtClose = -1;
      const h = createRpcHarness({
        onClose: () => {
          pendingAtClose = h.rpc.pendingOutgoingCount;
        },
      });

      // Unawaited request (nobody attaches .catch).
      void h.rpc.request('plugin.fire_and_forget');
      // Awaited request on the same connection must still receive -32004.
      const awaited = h.rpc.request('plugin.awaited');

      h.stdout.end();
      const err = await awaited.catch((e: unknown) => e);
      await flushAsync();

      expect(pendingAtClose).toBe(0);
      expect(err).toBeInstanceOf(PluginRpcError);
      expect((err as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('swallows exceptions from onNotification, onClose, onLog, and onStderr without dropping frames', async () => {
    const h = createRpcHarness({
      onRequest: (req) => ({ id: req.id }),
      onNotification: (n) => {
        if (n.method === 'notif.sync') throw new Error('sync notif boom');
        return Promise.reject(new Error('async notif boom'));
      },
      onClose: () => {
        throw new Error('close boom');
      },
      onLog: () => {
        throw new Error('log boom');
      },
      onStderr: () => {
        throw new Error('stderr boom');
      },
    });

    h.stderr.write('some stderr line\n');
    h.stdout.write(
      [
        JSON.stringify({ jsonrpc: '2.0', method: 'notif.sync' }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notif.async' }),
        JSON.stringify({ jsonrpc: '2.0', id: 99, result: 'unmatched' }),
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'gateway.ok' }),
        '',
      ].join('\n')
    );
    await flushAsync();

    expect(h.sentFrames()).toEqual([{ jsonrpc: '2.0', id: 1, result: { id: 1 } }]);
    expect(() => h.rpc.close('done')).not.toThrow();
    expect(h.closes).toHaveLength(1);
  });
});

describe('PluginRpcConnection cancellation, timeouts, and cleanup', () => {
  it('cancels an in-flight incoming request with -32800, aborts handler signal, and drops late resolve or reject silently', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const d1 = createDeferred<unknown>();
      const d2 = createDeferred<unknown>();
      const signals = new Map<RequestId, AbortSignal>();

      const h = createRpcHarness({
        onRequest: (req, ctx) => {
          signals.set(req.id, ctx.signal);
          return req.id === 10 ? d1.promise : d2.promise;
        },
      });

      h.feedFrame({ jsonrpc: '2.0', id: 10, method: 'gateway.slow' });
      h.feedFrame({ jsonrpc: '2.0', id: 11, method: 'gateway.slow-fail' });
      expect(h.rpc.pendingIncomingCount).toBe(2);

      h.feedFrame({
        jsonrpc: '2.0',
        method: PROTOCOL_METHODS.cancel,
        params: { id: 10, reason: 'caller_cancelled' },
      });
      h.feedFrame({
        jsonrpc: '2.0',
        method: PROTOCOL_METHODS.cancel,
        params: { id: 11, reason: 'caller_cancelled' },
      });

      expect(h.rpc.pendingIncomingCount).toBe(0);
      expect(h.notifications).toEqual([]);
      expect(h.sentFrames()).toEqual([
        {
          jsonrpc: '2.0',
          id: 10,
          error: { code: PROTOCOL_ERROR_CODES.REQUEST_CANCELLED, message: 'Request cancelled' },
        },
        {
          jsonrpc: '2.0',
          id: 11,
          error: { code: PROTOCOL_ERROR_CODES.REQUEST_CANCELLED, message: 'Request cancelled' },
        },
      ]);

      for (const id of [10, 11]) {
        const sig = signals.get(id)!;
        expect(sig.aborted).toBe(true);
        expect(sig.reason).toBeInstanceOf(PluginRpcError);
        expect((sig.reason as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_CANCELLED);
      }

      // Late resolve and late reject after cancellation must emit nothing and log no handler failure.
      d1.resolve({ late: true });
      d2.reject(new Error('late cleanup failure'));
      await flushAsync();

      expect(h.sentFrames()).toHaveLength(2);
      expect(h.logs).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('prevents a stale cancelled handler from hijacking a reused incoming request ID', async () => {
    const first = createDeferred<unknown>();
    const second = createDeferred<unknown>();
    let calls = 0;

    const h = createRpcHarness({
      onRequest: () => {
        calls += 1;
        return calls === 1 ? first.promise : second.promise;
      },
    });

    h.feedFrame({ jsonrpc: '2.0', id: 1, method: 'gateway.work' });
    h.feedFrame({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 1 } });
    // Immediately reuse id 1 while the first handler is still running.
    h.feedFrame({ jsonrpc: '2.0', id: 1, method: 'gateway.work' });

    first.resolve('OLD');
    await flushAsync();
    second.resolve('NEW');
    await flushAsync();

    expect(h.rpc.pendingIncomingCount).toBe(0);
    expect(h.sentFrames()).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        error: { code: PROTOCOL_ERROR_CODES.REQUEST_CANCELLED, message: 'Request cancelled' },
      },
      { jsonrpc: '2.0', id: 1, result: 'NEW' },
    ]);
  });

  it('ignores unknown, finished, type-mismatched, and invalid protocol.cancel without leaking payload', async () => {
    const inflight = createDeferred<unknown>();
    const h = createRpcHarness({
      onRequest: (req) => {
        if (req.method === 'gateway.hold') return inflight.promise;
        return { done: req.id };
      },
    });

    // Unknown id.
    h.feedFrame({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 99, reason: 'caller_cancelled' } });
    // Completed id.
    h.feedFrame({ jsonrpc: '2.0', id: 1, method: 'gateway.fast' });
    await flushAsync();
    h.feedFrame({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 1, reason: 'caller_cancelled' } });

    // In-flight numeric id 2: cancelling string "2" must not touch numeric 2.
    h.feedFrame({ jsonrpc: '2.0', id: 2, method: 'gateway.hold' });
    h.feedFrame({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: '2' } });

    // Invalid cancel params (missing id, negative id, non-string reason).
    h.feedFrame({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel });
    h.feedFrame({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: -1, secret: 'LEAK_NEG' } });
    h.feedFrame({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 2, reason: 123, secret: 'LEAK_REASON' } });
    await flushAsync();

    expect(h.rpc.closed).toBe(false);
    expect(h.rpc.pendingIncomingCount).toBe(1);
    expect(h.notifications).toEqual([]);
    expect(h.logs).toHaveLength(3);
    expect(h.logs.join('\n')).not.toContain('LEAK_');

    inflight.resolve({ held: true });
    await flushAsync();
    expect(h.sentFrames()).toEqual([
      { jsonrpc: '2.0', id: 1, result: { done: 1 } },
      { jsonrpc: '2.0', id: 2, result: { held: true } },
    ]);
  });

  it('isolates incoming protocol.cancel from outgoing requests sharing the same ID', async () => {
    const h = createRpcHarness();
    const outReq = h.rpc.request('plugin.work');

    // Peer tries to cancel id 1 (only refers to peer->gateway requests, not gateway->plugin id 1).
    h.feedFrame({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 1 } });
    await flushAsync();
    expect(h.rpc.pendingOutgoingCount).toBe(1);

    h.feedFrame({ jsonrpc: '2.0', id: 1, result: { intact: true } });
    await expect(outReq).resolves.toEqual({ intact: true });
    expect(h.rpc.pendingOutgoingCount).toBe(0);
  });

  it('enforces default timeouts (30s normal, 10s initialize, 5s shutdown) and custom timeoutMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = createRpcHarness();

      const normal = h.rpc.request('plugin.normal');
      const custom = h.rpc.request('plugin.custom', undefined, { timeoutMs: 500 });
      const init = h.rpc.request(PROTOCOL_METHODS.initialize);
      const shutdown = h.rpc.request(PROTOCOL_METHODS.shutdown);

      const settled = new Map<string, unknown>();
      void normal.catch((e: unknown) => settled.set('normal', e));
      void custom.catch((e: unknown) => settled.set('custom', e));
      void init.catch((e: unknown) => settled.set('init', e));
      void shutdown.catch((e: unknown) => settled.set('shutdown', e));

      vi.advanceTimersByTime(499);
      await flushAsync();
      expect(settled.size).toBe(0);

      vi.advanceTimersByTime(1); // 500ms -> custom times out
      await flushAsync();
      expect(settled.get('custom')).toBeInstanceOf(PluginRpcError);
      expect((settled.get('custom') as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT);

      vi.advanceTimersByTime(PROTOCOL_TIMEOUTS_MS.shutdown - 501); // 4999ms
      await flushAsync();
      expect(settled.has('shutdown')).toBe(false);

      vi.advanceTimersByTime(1); // 5000ms -> shutdown times out without sending cancel
      await flushAsync();
      expect((settled.get('shutdown') as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT);

      vi.advanceTimersByTime(PROTOCOL_TIMEOUTS_MS.handshake - PROTOCOL_TIMEOUTS_MS.shutdown - 1); // 9999ms
      await flushAsync();
      expect(settled.has('init')).toBe(false);

      vi.advanceTimersByTime(1); // 10000ms -> initialize times out without sending cancel
      await flushAsync();
      expect((settled.get('init') as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT);

      vi.advanceTimersByTime(PROTOCOL_TIMEOUTS_MS.defaultRequest - PROTOCOL_TIMEOUTS_MS.handshake - 1); // 29999ms
      await flushAsync();
      expect(settled.has('normal')).toBe(false);

      vi.advanceTimersByTime(1); // 30000ms -> normal times out and sends cancel
      await flushAsync();
      expect((settled.get('normal') as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT);
      expect(h.rpc.pendingOutgoingCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      // Only normal (id 1) and custom (id 2) send protocol.cancel; initialize (id 3) and shutdown (id 4) do not.
      const cancelFrames = h.sentFrames().filter((f) => f.method === PROTOCOL_METHODS.cancel);
      expect(cancelFrames).toEqual([
        { jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 2, reason: 'timeout' } },
        { jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 1, reason: 'timeout' } },
      ]);

      // Late result & error after timeout are ignored silently and connection stays open.
      const sentCount = h.sentFrames().length;
      h.feedFrame({ jsonrpc: '2.0', id: 1, result: { late: 'SECRET_LATE_RES' } });
      h.feedFrame({ jsonrpc: '2.0', id: 2, error: { code: -32005, message: 'SECRET_LATE_ERR' } });
      await flushAsync();
      expect(h.sentFrames()).toHaveLength(sentCount);
      expect(h.rpc.closed).toBe(false);
      expect(h.logs.join('\n')).not.toContain('SECRET_LATE_');

      const after = h.rpc.request('plugin.after');
      h.feedFrame({ jsonrpc: '2.0', id: 5, result: { ok: true } });
      await expect(after).resolves.toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles caller AbortSignal, TimeoutError signal, pre-aborted signals, invalid timeouts, and huge timeouts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = createRpcHarness();

      // Caller cancellation settles immediately with -32800, sends cancel, ignores late reply, leaves sibling intact.
      const ac1 = new AbortController();
      const p1 = h.rpc.request('plugin.first', { payload: 'first' }, { signal: ac1.signal });
      const p2 = h.rpc.request('plugin.second', { payload: 'second' });
      ac1.abort();

      const err1 = await p1.catch((e: unknown) => e);
      expect(err1).toBeInstanceOf(PluginRpcError);
      expect((err1 as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_CANCELLED);

      h.feedFrame({ jsonrpc: '2.0', id: 1, result: { late: true } });
      h.feedFrame({ jsonrpc: '2.0', id: 2, result: { ok: 'second' } });
      await expect(p2).resolves.toEqual({ ok: 'second' });

      // AbortSignal.timeout()-style TimeoutError settles with -32002 and reason: 'timeout'.
      const acTimeout = new AbortController();
      const pTimeout = h.rpc.request('plugin.sig-timeout', undefined, { signal: acTimeout.signal });
      acTimeout.abort(new DOMException('timed out', 'TimeoutError'));
      const errTimeout = await pTimeout.catch((e: unknown) => e);
      expect(errTimeout).toBeInstanceOf(PluginRpcError);
      expect((errTimeout as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT);

      const cancelFrames = h.sentFrames().filter((f) => f.method === PROTOCOL_METHODS.cancel);
      expect(cancelFrames).toEqual([
        { jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 1, reason: 'caller_cancelled' } },
        { jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params: { id: 3, reason: 'timeout' } },
      ]);

      // Pre-aborted signals and invalid timeoutMs reject locally without writing a single byte.
      const chunksBefore = h.sentRawChunks.length;
      const preAborted = new AbortController();
      preAborted.abort();
      const preTimeout = new AbortController();
      preTimeout.abort(new DOMException('already timed out', 'TimeoutError'));

      const preErr = await h.rpc.request('plugin.nope', undefined, { signal: preAborted.signal }).catch((e: unknown) => e);
      expect((preErr as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_CANCELLED);

      const preTimeoutErr = await h.rpc.request('plugin.nope', undefined, { signal: preTimeout.signal }).catch((e: unknown) => e);
      expect((preTimeoutErr as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT);

      for (const bad of [Number.NaN, 0, -1, -100]) {
        const badErr = await h.rpc.request('plugin.bad-timeout', undefined, { timeoutMs: bad }).catch((e: unknown) => e);
        expect(badErr).toBeInstanceOf(PluginRpcError);
        expect((badErr as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.INVALID_REQUEST);
      }
      expect(h.sentRawChunks.length).toBe(chunksBefore);

      // Infinity and > 2^31-1 do not fire prematurely (clamped to 2^31-1).
      const infReq = h.rpc.request('plugin.inf', undefined, { timeoutMs: Number.POSITIVE_INFINITY });
      const overReq = h.rpc.request('plugin.over', undefined, { timeoutMs: 2_147_483_648 });
      vi.advanceTimersByTime(3_600_000);
      await flushAsync();
      expect(h.rpc.pendingOutgoingCount).toBe(2);

      h.feedFrame({ jsonrpc: '2.0', id: 4, result: 'inf-ok' });
      h.feedFrame({ jsonrpc: '2.0', id: 5, result: 'over-ok' });
      await expect(infReq).resolves.toBe('inf-ok');
      await expect(overReq).resolves.toBe('over-ok');
      expect(h.rpc.pendingOutgoingCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates incoming handler AbortSignal to a re-entrant outgoing request', async () => {
    const h = createRpcHarness({
      onRequest: async (_req, ctx) => {
        return h.rpc.request('plugin.nested', { x: 1 }, { signal: ctx.signal });
      },
    });

    h.feedFrame({ jsonrpc: '2.0', id: 10, method: 'gateway.outer' });
    await flushAsync();
    expect(h.rpc.pendingIncomingCount).toBe(1);
    expect(h.rpc.pendingOutgoingCount).toBe(1);

    h.feedFrame({
      jsonrpc: '2.0',
      method: PROTOCOL_METHODS.cancel,
      params: { id: 10, reason: 'caller_cancelled' },
    });
    await flushAsync();

    expect(h.rpc.pendingIncomingCount).toBe(0);
    expect(h.rpc.pendingOutgoingCount).toBe(0);
    expect(h.sentFrames()).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'plugin.nested', params: { x: 1 } },
      {
        jsonrpc: '2.0',
        id: 10,
        error: { code: PROTOCOL_ERROR_CODES.REQUEST_CANCELLED, message: 'Request cancelled' },
      },
      {
        jsonrpc: '2.0',
        method: PROTOCOL_METHODS.cancel,
        params: { id: 1, reason: 'caller_cancelled' },
      },
    ]);
  });

  it('cleans up all timers and signal listeners across shared signals and send failures', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = createRpcHarness();
      const shared = new AbortController();
      const promises: Promise<unknown>[] = [];

      for (let i = 1; i <= 20; i++) {
        promises.push(h.rpc.request('plugin.batch', { i }, { signal: shared.signal }));
      }

      expect(h.rpc.pendingOutgoingCount).toBe(20);
      expect(vi.getTimerCount()).toBe(20);
      expect(getEventListeners(shared.signal, 'abort')).toHaveLength(20);

      for (let i = 1; i <= 20; i++) {
        h.feedFrame({ jsonrpc: '2.0', id: i, result: i });
      }
      await expect(Promise.all(promises)).resolves.toHaveLength(20);

      expect(h.rpc.pendingOutgoingCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(shared.signal, 'abort')).toHaveLength(0);

      // Send failure (frame_too_large) must also clean up timer and signal listener.
      const failErr = await h.rpc
        .request('plugin.too-big', { blob: 'x'.repeat(MAX_FRAME_BYTES) }, { signal: shared.signal })
        .catch((e: unknown) => e);
      expect(failErr).toBeInstanceOf(FrameWriteError);
      expect(h.rpc.pendingOutgoingCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(shared.signal, 'abort')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('emits no unhandledRejection when unawaited requests time out or are cancelled while awaited callers still receive errors', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const h = createRpcHarness();
      const ac = new AbortController();

      // Unawaited requests: one times out, one is cancelled.
      void h.rpc.request('plugin.unawaited-timeout', undefined, { timeoutMs: 100 });
      void h.rpc.request('plugin.unawaited-cancel', undefined, { signal: ac.signal });

      // Awaited counterparts on the same connection.
      const awaitedTimeout = h.rpc.request('plugin.awaited-timeout', undefined, { timeoutMs: 100 });
      const awaitedCancel = h.rpc.request('plugin.awaited-cancel', undefined, { signal: ac.signal });

      ac.abort();
      vi.advanceTimersByTime(100);

      const [errT, errC] = await Promise.all([
        awaitedTimeout.catch((e: unknown) => e),
        awaitedCancel.catch((e: unknown) => e),
      ]);
      await flushAsync();

      expect((errT as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT);
      expect((errC as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_CANCELLED);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });
});

// --- Shared protocol/gateway-plugins/v1 conformance fixtures ---

type FixtureStep =
  | { action: 'receive_line'; direction: string; raw: string }
  | { action: 'receive_chunk'; direction: string; raw: string }
  | {
      action: 'receive_generated_frame';
      direction: string;
      generator: { type: 'repeat_payload'; id: RequestId; method: string; targetBytes: number };
    }
  | {
      action: 'send_request';
      direction: string;
      id: RequestId;
      method: string;
      params?: Record<string, unknown>;
      timeoutMs?: number;
    }
  | { action: 'send_cancel'; direction: string; id: RequestId; reason?: string }
  | { action: 'complete_handler'; id: RequestId; result: unknown }
  | { action: 'advance_clock'; ms: number }
  | { action: 'eof'; direction: string }
  | { action: string; [key: string]: unknown };

interface FixtureOutcome {
  id: RequestId;
  status: 'resolved' | 'rejected';
  result?: unknown;
  errorCode?: number;
}

interface SharedFixtureCase {
  id: string;
  description: string;
  role: 'gateway' | 'plugin';
  initialized: boolean;
  steps: FixtureStep[];
  expect: {
    connection: 'open' | 'closed';
    sentFrames: Record<string, unknown>[];
    outcomes?: FixtureOutcome[];
  };
}

type FixtureClassification = { mode: 'run' } | { mode: 'skip'; reason: string };

const FIXTURE_CLASSIFICATION: Record<string, FixtureClassification> = {
  '01': { mode: 'run' },
  '02': { mode: 'run' },
  '03': { mode: 'run' },
  '04': { mode: 'run' },
  '05': { mode: 'run' },
  '06': { mode: 'run' },
  '07': { mode: 'run' },
  '08': { mode: 'run' },
  '09': { mode: 'run' },
  '10': { mode: 'run' },
  '11': { mode: 'run' },
  '12': { mode: 'skip', reason: 'A06: handshake identity check' },
  '13': { mode: 'skip', reason: 'A06: handshake apiVersion check' },
  '14': { mode: 'run' },
  '15': { mode: 'run' },
  '16': { mode: 'skip', reason: 'A06: pre-handshake request gating' },
  '17': { mode: 'run' },
  '18': { mode: 'run' },
  '19': { mode: 'skip', reason: 'A06: handshake required capabilities' },
  '20': { mode: 'skip', reason: 'A06: handshake optional capabilities' },
  '21': { mode: 'skip', reason: 'plugin-side only: graceful shutdown' },
  '22': { mode: 'skip', reason: 'plugin-side only: plugin handshake' },
  '23': { mode: 'skip', reason: 'plugin-side only: plugin unsupported apiVersion' },
  '24': { mode: 'run' },
  '25': { mode: 'run' },
  '26': { mode: 'run' },
  '27': { mode: 'run' },
  '28': { mode: 'run' },
  '29': { mode: 'run' },
  '30': { mode: 'run' },
  '31': { mode: 'run' },
  '32': { mode: 'run' },
  '33': { mode: 'run' },
};

function classifyFixture(fixtureId: string): FixtureClassification {
  const prefix = fixtureId.slice(0, 2);
  const entry = FIXTURE_CLASSIFICATION[prefix];
  if (!entry) {
    throw new Error(`Unclassified fixture case: ${fixtureId}`);
  }
  return entry;
}

function assertFrameMatches(actual: Record<string, unknown>, expected: Record<string, unknown>): void {
  for (const [key, expVal] of Object.entries(expected)) {
    if (key === 'error' && typeof expVal === 'object' && expVal !== null) {
      expect(actual.error).toBeTypeOf('object');
      const actualErr = actual.error as Record<string, unknown>;
      for (const [ek, ev] of Object.entries(expVal as Record<string, unknown>)) {
        expect(actualErr[ek]).toEqual(ev);
      }
    } else {
      expect(actual[key]).toEqual(expVal);
    }
  }
}

async function runFixtureCase(fixture: SharedFixtureCase): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const deferredHandlers = new Map<RequestId, Deferred<unknown>>();
    const outgoingControllers = new Map<RequestId, AbortController>();
    const outcomes: FixtureOutcome[] = [];
    let nextOverrideId: RequestId | undefined;

    const h = createRpcHarness({
      idGenerator: () => {
        if (nextOverrideId === undefined) {
          throw new Error('send_request did not set an explicit id');
        }
        const id = nextOverrideId;
        nextOverrideId = undefined;
        return id;
      },
      onRequest: (req) => {
        if (req.method === PROTOCOL_METHODS.ping) {
          const parsed = PingParamsSchema.safeParse(req.params ?? {});
          if (!parsed.success) {
            throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, 'invalid ping params');
          }
          if (parsed.data.defer === true) {
            const deferred = createDeferred<unknown>();
            deferredHandlers.set(req.id, deferred);
            return deferred.promise;
          }
          return parsed.data.payload !== undefined ? { ok: true, echo: parsed.data.payload } : { ok: true };
        }
        throw new PluginRpcError(PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND, `unknown method: ${req.method}`);
      },
    });

    for (const step of fixture.steps) {
      switch (step.action) {
        case 'receive_line':
          h.stdout.write(`${(step as { raw: string }).raw}\n`);
          await flushAsync();
          break;
        case 'receive_chunk':
          h.stdout.write((step as { raw: string }).raw);
          await flushAsync();
          break;
        case 'receive_generated_frame': {
          const gen = (
            step as {
              generator: { type: 'repeat_payload'; id: RequestId; method: string; targetBytes: number };
            }
          ).generator;
          h.stdout.write(`${makeExactByteFrame(gen.targetBytes, gen.id)}\n`);
          await flushAsync();
          break;
        }
        case 'send_request': {
          const s = step as {
            id: RequestId;
            method: string;
            params?: Record<string, unknown>;
            timeoutMs?: number;
          };
          const controller = new AbortController();
          outgoingControllers.set(s.id, controller);
          nextOverrideId = s.id;
          void h.rpc.request(s.method, s.params, { timeoutMs: s.timeoutMs, signal: controller.signal }).then(
            (result) => {
              outgoingControllers.delete(s.id);
              outcomes.push({ id: s.id, status: 'resolved', result });
            },
            (err: unknown) => {
              outgoingControllers.delete(s.id);
              outcomes.push({
                id: s.id,
                status: 'rejected',
                errorCode: err instanceof PluginRpcError ? err.code : undefined,
              });
            }
          );
          await flushAsync();
          break;
        }
        case 'send_cancel': {
          const s = step as { id: RequestId; reason?: string };
          const controller = outgoingControllers.get(s.id);
          if (controller) {
            outgoingControllers.delete(s.id);
            if (s.reason === 'timeout') {
              controller.abort(new DOMException('timeout', 'TimeoutError'));
            } else {
              controller.abort();
            }
          }
          await flushAsync();
          break;
        }
        case 'complete_handler': {
          const s = step as { id: RequestId; result: unknown };
          const deferred = deferredHandlers.get(s.id);
          expect(deferred, `missing deferred handler for id=${JSON.stringify(s.id)}`).toBeDefined();
          deferredHandlers.delete(s.id);
          deferred!.resolve(s.result);
          await flushAsync();
          break;
        }
        case 'advance_clock':
          vi.advanceTimersByTime((step as { ms: number }).ms);
          await flushAsync();
          break;
        case 'eof':
          h.stdout.end();
          await flushAsync();
          break;
        default:
          throw new Error(`Unknown fixture step action: ${step.action}`);
      }
    }

    expect(h.rpc.closed).toBe(fixture.expect.connection === 'closed');
    const actualFrames = h.sentFrames();
    expect(actualFrames).toHaveLength(fixture.expect.sentFrames.length);
    for (let i = 0; i < fixture.expect.sentFrames.length; i++) {
      assertFrameMatches(actualFrames[i]!, fixture.expect.sentFrames[i]!);
    }
    if (fixture.expect.outcomes !== undefined) {
      expect(outcomes).toEqual(fixture.expect.outcomes);
    }
  } finally {
    vi.useRealTimers();
  }
}

describe('protocol/gateway-plugins/v1 shared fixtures via PluginRpcConnection', () => {
  const caseFiles = fs
    .readdirSync(CASES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  it('classifies every fixture file in protocol/gateway-plugins/v1/cases/', () => {
    expect(caseFiles.length).toBeGreaterThanOrEqual(24);
    for (const file of caseFiles) {
      const fixture = JSON.parse(
        fs.readFileSync(path.join(CASES_DIR, file), 'utf8')
      ) as SharedFixtureCase;
      expect(() => classifyFixture(fixture.id)).not.toThrow();
    }
  });

  it('fails loudly on unclassified fixtures or unknown step actions', async () => {
    expect(() => classifyFixture('99-unclassified-case')).toThrow(/Unclassified fixture case/);
    await expect(
      runFixtureCase({
        id: '99-bad-action',
        description: 'unknown action check',
        role: 'gateway',
        initialized: true,
        steps: [{ action: 'teleport_frame', direction: 'plugin->gateway' }],
        expect: { connection: 'open', sentFrames: [] },
      })
    ).rejects.toThrow(/Unknown fixture step action: teleport_frame/);
  });

  for (const file of caseFiles) {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(CASES_DIR, file), 'utf8')
    ) as SharedFixtureCase;
    const classification = classifyFixture(fixture.id);

    if (classification.mode === 'skip') {
      it.skip(`${fixture.id} [skipped: ${classification.reason}]`, () => {});
    } else {
      const roleNote = fixture.role === 'plugin' ? ' (direction swapped)' : '';
      it(`${fixture.id}${roleNote}: ${fixture.description}`, async () => {
        await runFixtureCase(fixture);
      });
    }
  }
});
