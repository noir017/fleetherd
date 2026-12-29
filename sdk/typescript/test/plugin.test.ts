import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { getEventListeners } from 'node:events';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  API_VERSION,
  DEFAULT_MAX_WRITE_BUFFER_BYTES,
  ERROR_CODES,
  MAX_FRAME_BYTES,
  METHODS,
  Plugin,
  ProtocolError,
  TIMEOUTS_MS,
  type HandshakeInfo,
  type PluginOptions,
  type PluginSettingListItem,
  type RequestHandler,
  type SettingsChangedParams,
} from '../src/index.js';
import { createPluginWithHooks, type PluginClock } from '../src/plugin.js';

class FakeClock implements PluginClock {
  private nowMs = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { dueMs: number; cb: () => void }>();

  get activeCount(): number {
    return this.timers.size;
  }

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextHandle;
    this.nextHandle += 1;
    this.timers.set(id, { dueMs: this.nowMs + ms, cb: callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') {
      this.timers.delete(handle);
    }
  }

  advance(ms: number): void {
    this.nowMs += ms;
    while (true) {
      let due: [number, { dueMs: number; cb: () => void }] | undefined;
      for (const entry of this.timers.entries()) {
        if (entry[1].dueMs <= this.nowMs) {
          if (due === undefined || entry[1].dueMs < due[1].dueMs) {
            due = entry;
          }
        }
      }
      if (due === undefined) {
        break;
      }
      this.timers.delete(due[0]);
      due[1].cb();
    }
  }
}

async function flushTurn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function parseFrames(chunks: readonly Buffer[]): Record<string, unknown>[] {
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.length === 0) {
    return [];
  }
  assert.ok(raw.endsWith('\n'), 'output must end with LF');
  return raw
    .slice(0, -1)
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface TestHarness {
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly outChunks: Buffer[];
  readonly logs: Array<{ message: string; error?: unknown }>;
  readonly clock: FakeClock;
  readonly plugin: Plugin;
  readonly runPromise: Promise<Awaited<ReturnType<Plugin['run']>>>;
  sendLine: (obj: unknown) => Promise<void>;
  doHandshake: (opts?: {
    granted?: readonly string[];
    config?: Record<string, unknown>;
    pluginId?: string;
    omitConfig?: boolean;
  }) => Promise<HandshakeInfo>;
}

function createHarness(
  overrides?: Partial<Omit<PluginOptions, 'input' | 'output' | 'id' | 'version'>> & {
    id?: string;
    version?: string;
    output?: Writable;
  }
): TestHarness {
  const input = new PassThrough();
  const output = overrides?.output ?? new PassThrough();
  const outChunks: Buffer[] = [];
  if (output instanceof PassThrough) {
    output.on('data', (chunk: Buffer) => outChunks.push(chunk));
  }
  const logs: Array<{ message: string; error?: unknown }> = [];
  const clock = new FakeClock();

  const plugin = createPluginWithHooks(
    {
      input,
      output,
      id: overrides?.id ?? 'demo-plugin',
      version: overrides?.version ?? '1.0.0',
      capabilities: overrides?.capabilities,
      handlers: overrides?.handlers,
      onInitialized: overrides?.onInitialized,
      logger: overrides?.logger ?? ((message, error) => logs.push({ message, error })),
      maxFrameBytes: overrides?.maxFrameBytes,
      maxWriteBufferBytes: overrides?.maxWriteBufferBytes,
    },
    { clock }
  );

  const runPromise = plugin.run();

  const sendLine = async (obj: unknown): Promise<void> => {
    input.write(`${JSON.stringify(obj)}\n`);
    await flushTurn();
  };

  const doHandshake = async (opts?: {
    granted?: readonly string[];
    config?: Record<string, unknown>;
    pluginId?: string;
    omitConfig?: boolean;
  }): Promise<HandshakeInfo> => {
    const params: Record<string, unknown> = {
      apiVersion: API_VERSION,
      pluginId: opts?.pluginId ?? 'demo-plugin',
      gatewayVersion: '4.1.1',
      capabilities: { available: opts?.granted ?? ['events.topics'] },
    };
    if (!opts?.omitConfig) {
      params.config = opts?.config ?? { mode: 'fast' };
    }
    await sendLine({ jsonrpc: '2.0', id: 'init-1', method: METHODS.initialize, params });
    await sendLine({
      jsonrpc: '2.0',
      method: METHODS.initialized,
      params: { grantedCapabilities: opts?.granted ?? ['events.topics'] },
    });
    const info = await plugin.ready;
    outChunks.length = 0;
    return info;
  };

  return { input, output: output as PassThrough, outChunks, logs, clock, plugin, runPromise, sendLine, doHandshake };
}

test('registration validates plugin id, version, capabilities, method names, protocol.* reservation, and double run', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const base = { input, output, id: 'demo-plugin', version: '1.0.0', logger: () => {} };

  assert.throws(() => new Plugin({ ...base, id: 'Bad_Id' }), /invalid plugin id/);
  assert.throws(() => new Plugin({ ...base, id: 'a' }), /invalid plugin id/);
  assert.throws(() => new Plugin({ ...base, version: '' }), /non-empty string/);
  assert.throws(() => new Plugin({ ...base, capabilities: { required: ['Bad.Cap'] } }), /invalid required capability/);
  assert.throws(() => new Plugin({ ...base, capabilities: { optional: ['1bad'] } }), /invalid optional capability/);
  assert.throws(() => new Plugin({ ...base, handlers: { single: () => null } }), /invalid method name/);
  assert.throws(() => new Plugin({ ...base, handlers: { 'protocol.custom': () => null } }), /reserved/);
  assert.throws(() => new Plugin({ ...base, handlers: { 'protocol.ping': () => null } }), /reserved/);

  for (const invalidFrame of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => new Plugin({ ...base, maxFrameBytes: invalidFrame }),
      (err: unknown) => err instanceof RangeError && /maxFrameBytes/.test(err.message)
    );
  }
  for (const invalidBuf of [0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1024]) {
    assert.throws(
      () => new Plugin({ ...base, maxFrameBytes: 1024, maxWriteBufferBytes: invalidBuf }),
      (err: unknown) => err instanceof RangeError && /maxWriteBufferBytes/.test(err.message)
    );
  }
  assert.throws(
    () => new Plugin({ ...base, maxFrameBytes: DEFAULT_MAX_WRITE_BUFFER_BYTES }),
    (err: unknown) => err instanceof RangeError && /maxWriteBufferBytes/.test(err.message)
  );
  assert.doesNotThrow(() => new Plugin({ ...base, maxFrameBytes: 1024, maxWriteBufferBytes: 1025 }));

  const plugin = new Plugin(base);
  assert.throws(() => plugin.handle('badMethod', () => null), /invalid method name/);
  assert.throws(() => plugin.handle('protocol.shutdown', () => null), /reserved/);

  const p = plugin.run();
  assert.throws(() => plugin.run(), /only be called once/);
  input.end();
  await p;
});

test('handshake: pre-init errors/ignored notifications, apiVersion 2 disconnect, invalid params retry, duplicate init, invalid initialized', async () => {
  // 1) apiVersion: 2 closes immediately with -32006 even if other fields are missing/changed.
  {
    const h = createHarness();
    await h.sendLine({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.initialize,
      params: { apiVersion: 2, completelyDifferentField: true },
    });
    const res = await h.runPromise;
    assert.equal(res.reason, 'unsupported_api_version');
    assert.equal(res.shutdownAcknowledged, false);
    const frames = parseFrames(h.outChunks);
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.id, 1);
    assert.equal((frames[0]?.error as Record<string, unknown>).code, ERROR_CODES.UNSUPPORTED_API_VERSION);
  }

  // 2) Pre-init behavior, invalid params retry, mismatched pluginId, missing config, invalid initialized, duplicate init.
  {
    let callbackInfo: HandshakeInfo | null = null;
    const seenContexts: Array<{ granted: readonly string[]; config: Readonly<Record<string, unknown>> }> = [];
    const h = createHarness({
      id: 'real-plugin',
      version: '2.3.4',
      capabilities: { required: ['events.topics'], optional: ['storage.kv'] },
      onInitialized: (info) => {
        callbackInfo = info;
      },
      handlers: {
        'app.check': (_params, ctx) => {
          seenContexts.push({ granted: ctx.grantedCapabilities, config: ctx.config });
          return { ok: true };
        },
      },
    });

    // Outgoing request before handshake fails locally with -32001 and writes zero bytes.
    await assert.rejects(
      h.plugin.request('app.call'),
      (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.NOT_INITIALIZED
    );
    assert.equal(h.outChunks.length, 0);

    // protocol.exit before handshake is ignored; connection stays open.
    await h.sendLine({ jsonrpc: '2.0', method: METHODS.exit, params: {} });

    // Non-initialize request before handshake returns -32001.
    await h.sendLine({ jsonrpc: '2.0', id: 1, method: METHODS.ping });

    // Invalid initialize params returns -32602 and keeps connection open for retry.
    await h.sendLine({
      jsonrpc: '2.0',
      id: 2,
      method: METHODS.initialize,
      params: { apiVersion: 1, pluginId: 'BAD_ID', gatewayVersion: '4.1.1', capabilities: { available: [] } },
    });

    // Valid initialize with different pluginId and omitted config: plugin reports its own id and defaults config to {}.
    await h.sendLine({
      jsonrpc: '2.0',
      id: 3,
      method: METHODS.initialize,
      params: {
        apiVersion: 1,
        pluginId: 'other-plugin',
        gatewayVersion: '4.2.0',
        capabilities: { available: ['events.topics'] },
      },
    });

    // Duplicate initialize after answering returns -32600.
    await h.sendLine({
      jsonrpc: '2.0',
      id: 4,
      method: METHODS.initialize,
      params: {
        apiVersion: 1,
        pluginId: 'real-plugin',
        gatewayVersion: '4.2.0',
        capabilities: { available: ['events.topics'] },
      },
    });

    // Invalid protocol.initialized is ignored and logged; plugin remains uninitialized.
    await h.sendLine({
      jsonrpc: '2.0',
      method: METHODS.initialized,
      params: { grantedCapabilities: ['INVALID_CAP'] },
    });
    assert.equal(h.plugin.initialized, false);
    assert.ok(h.logs.length >= 1);

    // Valid protocol.initialized completes handshake.
    await h.sendLine({
      jsonrpc: '2.0',
      method: METHODS.initialized,
      params: { grantedCapabilities: ['storage.kv', 'events.topics'] },
    });
    const readyInfo = await h.plugin.ready;
    assert.equal(h.plugin.initialized, true);
    assert.deepEqual(readyInfo.grantedCapabilities, ['events.topics', 'storage.kv']);
    assert.deepEqual(readyInfo.config, {});
    assert.deepEqual(callbackInfo, readyInfo);

    await h.sendLine({ jsonrpc: '2.0', id: 5, method: 'app.check' });
    assert.equal(seenContexts.length, 1);
    assert.deepEqual(seenContexts[0]?.granted, ['events.topics', 'storage.kv']);
    assert.deepEqual(seenContexts[0]?.config, {});

    const frames = parseFrames(h.outChunks);
    assert.equal(frames.length, 5);
    assert.equal((frames[0]?.error as Record<string, unknown>).code, ERROR_CODES.NOT_INITIALIZED);
    assert.equal((frames[1]?.error as Record<string, unknown>).code, ERROR_CODES.INVALID_PARAMS);
    assert.equal((frames[2]?.result as Record<string, unknown>).pluginId, 'real-plugin');
    assert.equal((frames[3]?.error as Record<string, unknown>).code, ERROR_CODES.INVALID_REQUEST);
    assert.deepEqual(frames[4]?.result, { ok: true });

    h.input.end();
    const endRes = await h.runPromise;
    assert.equal(endRes.reason, 'eof');
  }
});

test('concurrency, nested outgoing request from handler, ID namespaces, numeric vs string IDs, and duplicate in-flight ID', async () => {
  let resolveSlow!: (v: unknown) => void;
  let slowCalls = 0;

  const h = createHarness({
    handlers: {
      'app.slow': () => {
        slowCalls += 1;
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      },
      'app.fast': (params) => ({ fast: params.tag }),
      'app.nested': async (_params, ctx) => {
        const gwRes = await ctx.request('gw.echo', { from: 'handler' });
        return { fromGateway: gwRes };
      },
    },
  });
  await h.doHandshake();

  // Start slow request id=1 (number), then duplicate id=1 (number), then distinct string id="1", then fast id=2.
  await h.sendLine({ jsonrpc: '2.0', id: 1, method: 'app.slow' });
  await h.sendLine({ jsonrpc: '2.0', id: 1, method: 'app.slow' });
  await h.sendLine({ jsonrpc: '2.0', id: '1', method: 'app.fast', params: { tag: 'str-1' } });
  await h.sendLine({ jsonrpc: '2.0', id: 2, method: 'app.fast', params: { tag: 'num-2' } });

  assert.equal(slowCalls, 1, 'duplicate in-flight id must not invoke handler twice');

  // Start nested handler that calls gateway while slow request is still pending.
  await h.sendLine({ jsonrpc: '2.0', id: 3, method: 'app.nested' });
  let frames = parseFrames(h.outChunks);
  const outgoingReq = frames.find((f) => f.method === 'gw.echo');
  assert.ok(outgoingReq !== undefined, 'nested handler must emit outgoing request');
  const outId = outgoingReq.id;

  // Reply to gateway request and resolve slow request.
  await h.sendLine({ jsonrpc: '2.0', id: outId, result: { ok: 42 } });
  resolveSlow({ done: true });
  await flushTurn();

  frames = parseFrames(h.outChunks);
  // Expect: duplicate -32600 (id:1), fast (id:'1'), fast (id:2), outgoing gw.echo (id:1), nested result (id:3), slow result (id:1).
  const dupErr = frames.find((f) => f.id === 1 && 'error' in f);
  assert.equal((dupErr?.error as Record<string, unknown>).code, ERROR_CODES.INVALID_REQUEST);

  const strReply = frames.find((f) => f.id === '1');
  assert.strictEqual(strReply?.id, '1');
  assert.deepEqual(strReply?.result, { fast: 'str-1' });

  const num2Reply = frames.find((f) => f.id === 2);
  assert.strictEqual(num2Reply?.id, 2);

  const nestedReply = frames.find((f) => f.id === 3);
  assert.deepEqual(nestedReply?.result, { fromGateway: { ok: 42 } });

  const slowReply = frames.find((f) => f.id === 1 && 'result' in f);
  assert.strictEqual(slowReply?.id, 1);
  assert.deepEqual(slowReply?.result, { done: true });

  h.input.end();
  await h.runPromise;
});

test('cancellation: immediate -32800 before abort, ID reuse safety, independent directions, and unknown cancel ignored', async () => {
  const resolvers = new Map<number, (v: unknown) => void>();
  let callIndex = 0;
  let sawCancelFrameBeforeAbort = false;

  const h = createHarness({
    handlers: {
      'app.work': (_params, ctx) => {
        const idx = ++callIndex;
        ctx.signal.addEventListener('abort', () => {
          const frames = parseFrames(h.outChunks);
          sawCancelFrameBeforeAbort = frames.some(
            (f) => f.id === 1 && 'error' in f && (f.error as Record<string, unknown>).code === ERROR_CODES.REQUEST_CANCELLED
          );
        });
        return new Promise((resolve) => {
          resolvers.set(idx, resolve);
        });
      },
    },
  });
  await h.doHandshake();

  // Plugin also sends outgoing request id=1; gateway cancelling id=1 must NOT affect plugin's outgoing id=1.
  const outgoingPromise = h.plugin.request('gw.op');
  await flushTurn();

  // Gateway sends incoming request id=1, then cancels it.
  await h.sendLine({ jsonrpc: '2.0', id: 1, method: 'app.work' });
  await h.sendLine({ jsonrpc: '2.0', method: METHODS.cancel, params: { id: 1, reason: 'caller_cancelled' } });
  assert.equal(sawCancelFrameBeforeAbort, true, '-32800 must be written before AbortSignal fires');

  // Gateway immediately reuses id=1 for a second request while the first handler is still running.
  await h.sendLine({ jsonrpc: '2.0', id: 1, method: 'app.work' });

  // First (cancelled) handler resolves late — must NOT settle the second request!
  resolvers.get(1)?.({ stale: true });
  await flushTurn();
  let frames = parseFrames(h.outChunks);
  assert.equal(
    frames.some((f) => 'result' in f && (f.result as Record<string, unknown>).stale === true),
    false,
    'stale result from cancelled handler must be ignored'
  );

  // Second handler resolves normally with its own result.
  resolvers.get(2)?.({ fresh: true });
  await flushTurn();

  // Cancelling nonexistent or already-completed id writes nothing.
  const countBefore = parseFrames(h.outChunks).length;
  await h.sendLine({ jsonrpc: '2.0', method: METHODS.cancel, params: { id: 1 } });
  await h.sendLine({ jsonrpc: '2.0', method: METHODS.cancel, params: { id: 999 } });
  assert.equal(parseFrames(h.outChunks).length, countBefore);

  // Plugin's own outgoing request id=1 is still alive and resolves normally.
  await h.sendLine({ jsonrpc: '2.0', id: 1, result: { gwDone: true } });
  assert.deepEqual(await outgoingPromise, { gwDone: true });

  frames = parseFrames(h.outChunks);
  const freshReply = frames.find((f) => f.id === 1 && 'result' in f);
  assert.deepEqual(freshReply?.result, { fresh: true });

  h.input.end();
  await h.runPromise;
});

test('handler errors, ProtocolError passthrough, undefined->null, and unencodable/oversized results', async () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;

  const h = createHarness({
    handlers: {
      'app.sync-throw': () => {
        throw new Error('secret sync stack');
      },
      'app.async-reject': async () => {
        throw new Error('secret async stack');
      },
      'app.throw-string': () => {
        throw 'secret raw string';
      },
      'app.proto-err': () => {
        throw new ProtocolError(ERROR_CODES.PERMISSION_DENIED, 'no access', { resource: 'x' });
      },
      'app.proto-err-bad-data': () => {
        throw new ProtocolError(ERROR_CODES.PERMISSION_DENIED, 'bad data', { n: 1n });
      },
      'app.undef': () => undefined,
      'app.bigint': () => ({ n: 1n }),
      'app.circular': () => circular,
      'app.fn': () => () => {},
      'app.oversized': () => ({ big: 'x'.repeat(MAX_FRAME_BYTES) }),
      'app.ok': () => ({ ok: true }),
    },
  });
  await h.doHandshake();

  // Send syncThrow + ok in the exact same chunk to verify subsequent frames still run.
  h.input.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'app.sync-throw' })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'app.ok' })}\n`
  );
  await flushTurn();

  await h.sendLine({ jsonrpc: '2.0', id: 3, method: 'app.async-reject' });
  await h.sendLine({ jsonrpc: '2.0', id: 4, method: 'app.throw-string' });
  await h.sendLine({ jsonrpc: '2.0', id: 5, method: 'app.proto-err' });
  await h.sendLine({ jsonrpc: '2.0', id: 6, method: 'app.proto-err-bad-data' });
  await h.sendLine({ jsonrpc: '2.0', id: 7, method: 'app.undef' });
  await h.sendLine({ jsonrpc: '2.0', id: 8, method: 'app.bigint' });
  await h.sendLine({ jsonrpc: '2.0', id: 9, method: 'app.circular' });
  await h.sendLine({ jsonrpc: '2.0', id: 10, method: 'app.fn' });
  await h.sendLine({ jsonrpc: '2.0', id: 11, method: 'app.oversized' });
  await h.sendLine({ jsonrpc: '2.0', id: 12, method: 'app.ok' });

  const frames = parseFrames(h.outChunks);
  const byId = new Map(frames.map((f) => [f.id, f]));

  for (const id of [1, 3, 4, 6, 8, 9, 10, 11]) {
    const err = byId.get(id)?.error as Record<string, unknown>;
    assert.equal(err?.code, ERROR_CODES.INTERNAL_ERROR, `id ${id} must return -32603`);
    assert.equal(String(err?.message).includes('secret'), false, `id ${id} must not leak raw error text`);
  }
  assert.ok(h.logs.some((l) => String(l.error).includes('secret sync stack')));
  assert.ok(h.logs.some((l) => String(l.error).includes('secret async stack')));
  assert.ok(h.logs.some((l) => String(l.error).includes('secret raw string')));

  const proto = byId.get(5)?.error as Record<string, unknown>;
  assert.equal(proto?.code, ERROR_CODES.PERMISSION_DENIED);
  assert.equal(proto?.message, 'no access');
  assert.deepEqual(proto?.data, { resource: 'x' });

  assert.strictEqual(byId.get(7)?.result, null);
  assert.deepEqual(byId.get(2)?.result, { ok: true });
  assert.deepEqual(byId.get(12)?.result, { ok: true });

  h.input.end();
  await h.runPromise;
});

test('outgoing requests: default/custom timeouts, Infinity clamp, invalid timeout, AbortSignal cancel/TimeoutError, local errors, and resource cleanup', async () => {
  const h = createHarness();
  await h.doHandshake();

  // 1) Default 30s timeout via fake clock + late response ignored.
  const pDefault = h.plugin.request('gw.slow');
  h.clock.advance(TIMEOUTS_MS.defaultRequest - 1);
  assert.equal(h.clock.activeCount, 1);
  h.clock.advance(1);
  await assert.rejects(pDefault, (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.REQUEST_TIMEOUT);
  assert.equal(h.clock.activeCount, 0);
  await h.sendLine({ jsonrpc: '2.0', id: 1, result: { late: true } });

  // 2) Infinity timeout clamps to 2147483647ms and does not fire immediately.
  const pInf = h.plugin.request('gw.inf', undefined, { timeoutMs: Number.POSITIVE_INFINITY });
  h.clock.advance(1_000_000);
  assert.equal(h.clock.activeCount, 1);
  await h.sendLine({ jsonrpc: '2.0', id: 2, result: { ok: 'inf' } });
  assert.deepEqual(await pInf, { ok: 'inf' });
  assert.equal(h.clock.activeCount, 0);

  // 3) Invalid timeout values reject locally with zero bytes written.
  const beforeInvalid = h.outChunks.length;
  for (const badTimeout of [Number.NaN, 0, -5]) {
    await assert.rejects(h.plugin.request('gw.bad', undefined, { timeoutMs: badTimeout }), RangeError);
  }
  assert.equal(h.outChunks.length, beforeInvalid);

  // 4) Gateway error response preserves code, message, and data.
  const pErr = h.plugin.request('gw.fail');
  await h.sendLine({
    jsonrpc: '2.0',
    id: 3,
    error: { code: ERROR_CODES.RATE_LIMITED, message: 'slow down', data: { retryAfterMs: 500 } },
  });
  await assert.rejects(
    pErr,
    (err: unknown) =>
      err instanceof ProtocolError &&
      err.code === ERROR_CODES.RATE_LIMITED &&
      err.message === 'slow down' &&
      (err.data as Record<string, unknown>)?.retryAfterMs === 500
  );

  // 5) Caller AbortController cancel sends caller_cancelled and cleans up listener & timer.
  const ac1 = new AbortController();
  const pCancel = h.plugin.request('gw.c1', undefined, { signal: ac1.signal });
  assert.equal(getEventListeners(ac1.signal, 'abort').length, 1);
  ac1.abort();
  await assert.rejects(pCancel, (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.REQUEST_CANCELLED);
  assert.equal(getEventListeners(ac1.signal, 'abort').length, 0);
  assert.equal(h.clock.activeCount, 0);

  // 6) AbortSignal with TimeoutError reason settles as -32002 with reason "timeout".
  const ac2 = new AbortController();
  const pSigTimeout = h.plugin.request('gw.c2', undefined, { signal: ac2.signal });
  ac2.abort(new DOMException('timed out', 'TimeoutError'));
  await assert.rejects(pSigTimeout, (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.REQUEST_TIMEOUT);

  // 7) Pre-aborted signal writes zero bytes.
  const beforePreAbort = h.outChunks.length;
  const preCancel = new AbortController();
  preCancel.abort();
  await assert.rejects(
    h.plugin.request('gw.never', undefined, { signal: preCancel.signal }),
    (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.REQUEST_CANCELLED
  );
  const preTimeout = new AbortController();
  preTimeout.abort(new DOMException('timed out', 'TimeoutError'));
  await assert.rejects(
    h.plugin.request('gw.never2', undefined, { signal: preTimeout.signal }),
    (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.REQUEST_TIMEOUT
  );
  assert.equal(h.outChunks.length, beforePreAbort);

  // 8) Oversized and unencodable outgoing requests fail locally with distinguishable reasons and zero bytes.
  const beforeLocalFail = h.outChunks.length;
  await assert.rejects(
    h.plugin.request('gw.big', { data: 'a'.repeat(MAX_FRAME_BYTES) }),
    (err: unknown) =>
      err instanceof ProtocolError &&
      (err.data as Record<string, unknown>)?.reason === 'frame_too_large'
  );
  await assert.rejects(
    h.plugin.request('gw.bigint', { n: 1n }),
    (err: unknown) =>
      err instanceof ProtocolError &&
      (err.data as Record<string, unknown>)?.reason === 'encode_error'
  );
  await assert.rejects(
    h.plugin.request('gw.date', new Date(0) as unknown as Record<string, unknown>),
    (err: unknown) =>
      err instanceof ProtocolError &&
      (err.data as Record<string, unknown>)?.reason === 'encode_error'
  );
  assert.equal(h.outChunks.length, beforeLocalFail);
  assert.equal(h.clock.activeCount, 0);

  // Verify cancel notifications emitted for ids 1 (timeout), 4 (caller_cancelled), 5 (timeout).
  const cancels = parseFrames(h.outChunks).filter((f) => f.method === METHODS.cancel);
  assert.deepEqual(
    cancels.map((c) => c.params),
    [
      { id: 1, reason: 'timeout' },
      { id: 4, reason: 'caller_cancelled' },
      { id: 5, reason: 'timeout' },
    ]
  );

  // Verify signal listener is removed on normal resolution too.
  const ac3 = new AbortController();
  const pOk = h.plugin.request('gw.ok', undefined, { signal: ac3.signal });
  assert.equal(getEventListeners(ac3.signal, 'abort').length, 1);
  const sent = parseFrames(h.outChunks);
  const okReq = sent[sent.length - 1];
  await h.sendLine({ jsonrpc: '2.0', id: okReq?.id, result: 'done' });
  assert.equal(await pOk, 'done');
  assert.equal(getEventListeners(ac3.signal, 'abort').length, 0);
  assert.equal(h.clock.activeCount, 0);

  h.input.end();
  await h.runPromise;
});

test('same-chunk ping + shutdown + exit writes both replies before ending with exit and shutdownAcknowledged=true', async () => {
  const h = createHarness();
  await h.doHandshake();

  const batch =
    `${JSON.stringify({ jsonrpc: '2.0', id: 10, method: METHODS.ping, params: { payload: 'hi' } })}\n` +
    `${JSON.stringify({ jsonrpc: '2.0', id: 11, method: METHODS.shutdown, params: { reason: 'stop' } })}\n` +
    `${JSON.stringify({ jsonrpc: '2.0', method: METHODS.exit, params: {} })}\n`;
  h.input.write(batch);

  const res = await h.runPromise;
  assert.equal(res.reason, 'exit');
  assert.equal(res.shutdownAcknowledged, true);

  const frames = parseFrames(h.outChunks);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], { jsonrpc: '2.0', id: 10, result: { ok: true, echo: 'hi' } });
  assert.deepEqual(frames[1], { jsonrpc: '2.0', id: 11, result: {} });
});

test('connection termination reasons, cleanup of in-flight calls/handlers/timers/listeners, and output closed without error', async () => {
  // 1) Unexpected EOF fails outgoing with -32004, aborts incoming, resolves run() even if handler ignores abort.
  {
    let incomingAborted = false;
    const ignoringHandler: RequestHandler = (_p, ctx) => {
      ctx.signal.addEventListener('abort', () => {
        incomingAborted = true;
      });
      return new Promise(() => {
        // Intentionally never settles.
      });
    };
    const h = createHarness({ handlers: { 'app.hang': ignoringHandler } });
    await h.doHandshake();

    const ac = new AbortController();
    const outP = h.plugin.request('gw.pending', undefined, { signal: ac.signal });
    await h.sendLine({ jsonrpc: '2.0', id: 1, method: 'app.hang' });

    h.input.end();
    const res = await h.runPromise;
    assert.equal(res.reason, 'eof');
    assert.equal(res.shutdownAcknowledged, false);
    assert.equal(incomingAborted, true);
    await assert.rejects(outP, (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.CONNECTION_CLOSED);
    assert.equal(h.clock.activeCount, 0);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  }

  // 2) EOF after shutdown has shutdownAcknowledged: true.
  {
    const h = createHarness();
    await h.doHandshake();
    await h.sendLine({ jsonrpc: '2.0', id: 1, method: METHODS.shutdown });
    h.input.end();
    const res = await h.runPromise;
    assert.equal(res.reason, 'eof');
    assert.equal(res.shutdownAcknowledged, true);
  }

  // 3) incomplete_frame, frame_too_large, parse_error, read_error, write_error.
  {
    const h = createHarness();
    await h.doHandshake();
    h.input.write('{"jsonrpc":"2.0"');
    h.input.end();
    assert.equal((await h.runPromise).reason, 'incomplete_frame');
  }
  {
    const h = createHarness({ maxFrameBytes: 64 });
    h.input.write(`${'a'.repeat(80)}\n`);
    assert.equal((await h.runPromise).reason, 'frame_too_large');
  }
  {
    const h = createHarness();
    h.input.write('{bad json\n');
    assert.equal((await h.runPromise).reason, 'parse_error');
  }
  {
    const h = createHarness();
    h.input.emit('error', new Error('io fail'));
    const res = await h.runPromise;
    assert.equal(res.reason, 'read_error');
    assert.equal(res.error?.message, 'io fail');
  }
  {
    const h = createHarness();
    h.output.emit('error', new Error('epipe'));
    const res = await h.runPromise;
    assert.equal(res.reason, 'write_error');
    assert.equal(res.error?.message, 'epipe');
  }

  // 4) write_buffer_overflow settles outgoing request with -32004 (no double settlement) and resolves run().
  {
    let stallWrites = false;
    const stalled = new Writable({
      write(_chunk, _enc, cb) {
        if (!stallWrites) {
          cb();
        }
      },
    });
    const h = createHarness({ output: stalled, maxFrameBytes: 512, maxWriteBufferBytes: 600 });
    await h.doHandshake();
    stallWrites = true;
    const pad = 'x'.repeat(220);
    const p1 = h.plugin.request('gw.p1', { a: pad });
    const p2 = h.plugin.request('gw.p2', { a: pad });
    const p3 = h.plugin.request('gw.p3', { a: pad });
    const res = await h.runPromise;
    assert.equal(res.reason, 'write_buffer_overflow');
    for (const p of [p1, p2, p3]) {
      await assert.rejects(p, (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.CONNECTION_CLOSED);
    }
  }

  // 5) output.destroy() and output.end() without error terminate the plugin and fail in-flight requests with -32004.
  for (const mode of ['destroy', 'end'] as const) {
    const h = createHarness();
    await h.doHandshake();
    const outP = h.plugin.request('gw.wait');
    if (mode === 'destroy') {
      h.output.destroy();
    } else {
      h.output.end();
    }
    const res = await h.runPromise;
    assert.equal(res.reason, 'closed', `output.${mode}() must end connection with closed`);
    await assert.rejects(outP, (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.CONNECTION_CLOSED);
  }
});

test('no unhandledRejection or uncaughtException on unawaited failures, throwing logger/callbacks, late handler rejections, or closed stderr', async () => {
  const distEntryUrl = pathToFileURL(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'index.js')
  ).href;

  const childScript = `
    import { PassThrough } from 'node:stream';
    import { Plugin, METHODS, API_VERSION } from ${JSON.stringify(distEntryUrl)};

    let failures = 0;
    process.on('unhandledRejection', (err) => {
      failures += 1;
      process.stdout.write('UNHANDLED_REJECTION:' + String(err) + '\\n');
    });
    process.on('uncaughtException', (err) => {
      failures += 1;
      process.stdout.write('UNCAUGHT_EXCEPTION:' + String(err) + '\\n');
    });

    // 1) Unawaited ready promise when connection closes before handshake + default logger with closed stderr.
    const in1 = new PassThrough();
    const out1 = new PassThrough();
    const p1 = new Plugin({
      input: in1,
      output: out1,
      id: 'test-one',
      version: '1.0.0',
      handlers: {
        'app.boom': () => { throw new Error('logged to closed stderr'); },
      },
    });
    const run1 = p1.run();
    // Fire-and-forget request before handshake (must not trigger unhandledRejection).
    void p1.request('gw.early');
    in1.end();
    await run1;

    // 2) Throwing logger, throwing onInitialized, unawaited failing request, late handler rejection after cancel.
    const in2 = new PassThrough();
    const out2 = new PassThrough();
    out2.resume();
    let rejectLate;
    const p2 = new Plugin({
      input: in2,
      output: out2,
      id: 'test-two',
      version: '1.0.0',
      logger: () => { throw new Error('logger exploded'); },
      onInitialized: () => { throw new Error('onInitialized exploded'); },
      handlers: {
        'app.late-reject': () => new Promise((_res, rej) => { rejectLate = rej; }),
        'app.sync-fail': () => { throw new Error('sync fail'); },
      },
    });
    const run2 = p2.run();
    in2.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: METHODS.initialize,
      params: { apiVersion: API_VERSION, pluginId: 'test-two', gatewayVersion: '4.1.1', capabilities: { available: [] } }
    }) + '\\n');
    in2.write(JSON.stringify({
      jsonrpc: '2.0', method: METHODS.initialized, params: { grantedCapabilities: [] }
    }) + '\\n');
    await p2.ready;

    // Fire-and-forget request that will fail with -32004 on disconnect.
    void p2.request('gw.unawaited');

    // Trigger sync fail (invokes throwing logger) and late rejection after cancel.
    in2.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'app.sync-fail' }) + '\\n');
    in2.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'app.late-reject' }) + '\\n');
    await new Promise((r) => setImmediate(r));
    in2.write(JSON.stringify({ jsonrpc: '2.0', method: METHODS.cancel, params: { id: 3 } }) + '\\n');
    await new Promise((r) => setImmediate(r));
    rejectLate(new Error('late rejection after cancel'));

    in2.end();
    await run2;

    await new Promise((r) => setImmediate(r));
    process.stdout.write(JSON.stringify({ ok: failures === 0, failures }) + '\\n');
    process.exit(failures === 0 ? 0 : 1);
  `;

  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // Close child's stderr read end immediately to verify default console.error logger never crashes the child.
  child.stderr.destroy();

  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });

  assert.equal(exitCode, 0, `child exited with ${String(exitCode)}, stdout=${stdout}`);
  const summary = JSON.parse(stdout.trim()) as { ok: boolean; failures: number };
  assert.equal(summary.ok, true);
  assert.equal(summary.failures, 0);
});

test('list setting payload is received in initialize config and settings.changed', async () => {
  const fixturePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../../../protocol/gateway-plugins/v1/payloads/settings-list.json'
  );
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
    initializeConfig: Record<string, unknown>;
    settingsChangedParams: SettingsChangedParams;
  };

  let updatedList: readonly PluginSettingListItem[] | undefined;
  let updatedRevision = -1;

  const h = createHarness({
    handlers: {
      'settings.changed': (params) => {
        const typed = params as unknown as SettingsChangedParams;
        updatedRevision = typed.revision;
        updatedList = typed.values.connections as readonly PluginSettingListItem[];
        return {};
      },
    },
  });

  await h.doHandshake({ config: fixture.initializeConfig });

  const initial = h.plugin.config.connections as readonly PluginSettingListItem[];
  assert.equal(Array.isArray(initial), true);
  assert.equal(initial.length, 2);
  assert.equal(initial[0]?.name, 'local-chrome');
  assert.equal(initial[0]?.authHeader, 'Bearer demo-local-token');
  assert.equal(initial[1]?.host, 'worker-a');
  assert.equal('authHeader' in (initial[1] ?? {}), false);

  await h.sendLine({
    jsonrpc: '2.0',
    id: 42,
    method: 'settings.changed',
    params: fixture.settingsChangedParams,
  });
  const frames = parseFrames(h.outChunks);
  const reply = frames.find((f) => f.id === 42);
  assert.ok(reply);
  assert.deepEqual(reply.result, {});
  assert.equal(updatedRevision, 2);
  assert.equal(updatedList?.length, 1);
  assert.equal(updatedList?.[0]?.url, 'http://127.0.0.1:9333');
  assert.equal(updatedList?.[0]?.headless, false);

  h.input.end();
  await h.runPromise;
});
