import assert from 'node:assert/strict';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  API_VERSION,
  ERROR_CODES,
  MAX_FRAME_BYTES,
  METHODS,
  ProtocolError,
  exitCodeForResult,
  type PluginEndReason,
  type PluginRunResult,
  type ShutdownHandler,
} from '../src/index.js';
import { createPluginWithHooks, type PluginClock } from '../src/plugin.js';
import { runStdioPluginWithHooks } from '../src/stdio.js';

class FakeClock implements PluginClock {
  private nowMs = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { dueMs: number; cb: () => void }>();

  get activeCount(): number {
    return this.timers.size;
  }

  now(): number {
    return this.nowMs;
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

function resolveSdkDistEntryUrl(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return pathToFileURL(path.join(dir, 'dist', 'index.js')).href;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error('Could not locate sdk/typescript package.json');
    }
    dir = parent;
  }
}

interface ChildHarness {
  readonly proc: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly waitForExit: () => Promise<{ code: number | null; signal: NodeJS.Signals | null; elapsedMs: number }>;
  readonly readNextFrame: () => Promise<Record<string, unknown>>;
  readonly sendLine: (obj: unknown) => void;
  readonly getAllFrames: () => Record<string, unknown>[];
  readonly getStderr: () => string;
}

function spawnInlineScript(script: string, extraEnv?: Record<string, string>): ChildHarness {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv },
  });

  const frames: Record<string, unknown>[] = [];
  const waiters: Array<(frame: Record<string, unknown>) => void> = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBuf = '';
  let exitMarkMs = 0;

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    while (true) {
      const idx = stdoutBuf.indexOf('\n');
      if (idx === -1) {
        break;
      }
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line.length === 0) {
        continue;
      }
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter !== undefined) {
        waiter(parsed);
      } else {
        frames.push(parsed);
      }
    }
  });

  proc.stderr.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk);
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; elapsedMs: number }>(
    (resolve, reject) => {
      proc.once('error', reject);
      proc.once('exit', (code, signal) => {
        resolve({ code, signal, elapsedMs: exitMarkMs > 0 ? Date.now() - exitMarkMs : 0 });
      });
    }
  );

  return {
    proc,
    waitForExit: () => {
      if (exitMarkMs === 0) {
        exitMarkMs = Date.now();
      }
      return exitPromise;
    },
    readNextFrame: () => {
      const queued = frames.shift();
      if (queued !== undefined) {
        return Promise.resolve(queued);
      }
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const onClose = (): void => {
          reject(new Error(`child exited before sending expected frame (stderr: ${Buffer.concat(stderrChunks).toString('utf8')})`));
        };
        proc.once('close', onClose);
        waiters.push((frame) => {
          proc.off('close', onClose);
          resolve(frame);
        });
      });
    },
    sendLine: (obj: unknown) => {
      proc.stdin.write(`${JSON.stringify(obj)}\n`);
    },
    getAllFrames: () => [...frames],
    getStderr: () => Buffer.concat(stderrChunks).toString('utf8'),
  };
}

async function handshakeChild(child: ChildHarness, pluginId = 'test-plugin'): Promise<void> {
  child.sendLine({
    jsonrpc: '2.0',
    id: 1,
    method: METHODS.initialize,
    params: {
      apiVersion: API_VERSION,
      pluginId,
      gatewayVersion: '4.2.0',
      capabilities: { available: [] },
      config: {},
    },
  });
  const initReply = await child.readNextFrame();
  assert.equal(initReply.id, 1);
  assert.ok('result' in initReply);
  child.sendLine({
    jsonrpc: '2.0',
    method: METHODS.initialized,
    params: { grantedCapabilities: [] },
  });
}

test('exitCodeForResult maps every PluginEndReason and shutdownAcknowledged combination', () => {
  const cases: Array<[PluginRunResult, 0 | 1]> = [
    [{ reason: 'exit', shutdownAcknowledged: true }, 0],
    [{ reason: 'exit', shutdownAcknowledged: false }, 0],
    [{ reason: 'eof', shutdownAcknowledged: true }, 0],
    [{ reason: 'eof', shutdownAcknowledged: false }, 1],
    [{ reason: 'incomplete_frame', shutdownAcknowledged: true }, 1],
    [{ reason: 'incomplete_frame', shutdownAcknowledged: false }, 1],
    [{ reason: 'frame_too_large', shutdownAcknowledged: true }, 1],
    [{ reason: 'parse_error', shutdownAcknowledged: true }, 1],
    [{ reason: 'read_error', shutdownAcknowledged: true }, 1],
    [{ reason: 'write_error', shutdownAcknowledged: true }, 1],
    [{ reason: 'write_buffer_overflow', shutdownAcknowledged: true }, 1],
    [{ reason: 'unsupported_api_version', shutdownAcknowledged: false }, 1],
    [{ reason: 'closed', shutdownAcknowledged: true }, 1],
  ];

  for (const [result, expected] of cases) {
    assert.equal(
      exitCodeForResult(result),
      expected,
      `reason=${result.reason} ack=${result.shutdownAcknowledged}`
    );
  }
});

test('onShutdown runs before {} ack, handles gateway ping and outgoing request during shutdown', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks: Buffer[] = [];
  output.on('data', (c: Buffer) => outChunks.push(c));
  const clock = new FakeClock();

  let releaseShutdown!: () => void;
  let outgoingReply: unknown;
  let shutdownFinished = false;
  let shutdownCalls = 0;

  const plugin = createPluginWithHooks(
    {
      input,
      output,
      id: 'demo-plugin',
      version: '1.0.0',
      onShutdown: async ({ request }) => {
        shutdownCalls += 1;
        outgoingReply = await request(METHODS.ping, { payload: 'bye' });
        await new Promise<void>((r) => {
          releaseShutdown = r;
        });
        shutdownFinished = true;
      },
    },
    { clock }
  );

  const runPromise = plugin.run();
  input.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.initialize,
      params: { apiVersion: 1, pluginId: 'demo-plugin', gatewayVersion: '4.2.0', capabilities: { available: [] } },
    })}\n${JSON.stringify({
      jsonrpc: '2.0',
      method: METHODS.initialized,
      params: { grantedCapabilities: [] },
    })}\n`
  );
  await flushTurn();
  outChunks.length = 0;

  // Send protocol.shutdown
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: METHODS.shutdown, params: { reason: 'stop' } })}\n`);
  await flushTurn();

  // Plugin should have sent its outgoing ping, NOT yet sent {} for shutdown.
  let frames = parseFrames(outChunks);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.method, METHODS.ping);
  const pluginReqId = frames[0]?.id;
  outChunks.length = 0;

  // Gateway sends ping during shutdown -> plugin still replies.
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: METHODS.ping, params: { payload: 'alive' } })}\n`);
  await flushTurn();
  frames = parseFrames(outChunks);
  assert.deepEqual(frames, [{ jsonrpc: '2.0', id: 11, result: { ok: true, echo: 'alive' } }]);
  outChunks.length = 0;

  // Gateway replies to plugin's outgoing ping.
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: pluginReqId, result: { ok: true, echo: 'bye' } })}\n`);
  await flushTurn();
  assert.deepEqual(outgoingReply, { ok: true, echo: 'bye' });
  assert.equal(shutdownFinished, false);
  assert.equal(parseFrames(outChunks).length, 0);

  // Now complete shutdown hook -> {} arrives only after hook finishes.
  releaseShutdown();
  await flushTurn();
  assert.equal(shutdownFinished, true);
  assert.deepEqual(parseFrames(outChunks), [{ jsonrpc: '2.0', id: 10, result: {} }]);

  // EOF after acknowledged shutdown -> exit code 0.
  input.end();
  const result = await runPromise;
  assert.equal(result.reason, 'eof');
  assert.equal(result.shutdownAcknowledged, true);
  assert.equal(exitCodeForResult(result), 0);
  assert.equal(shutdownCalls, 1);
});

test('second shutdown shares one onShutdown call; cancelled shutdown gets -32800 and does not acknowledge', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks: Buffer[] = [];
  output.on('data', (c: Buffer) => outChunks.push(c));
  const clock = new FakeClock();

  let releaseShutdown!: () => void;
  let shutdownCalls = 0;

  const plugin = createPluginWithHooks(
    {
      input,
      output,
      id: 'demo-plugin',
      version: '1.0.0',
      onShutdown: async () => {
        shutdownCalls += 1;
        await new Promise<void>((r) => {
          releaseShutdown = r;
        });
      },
    },
    { clock }
  );

  const runPromise = plugin.run();
  input.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.initialize,
      params: { apiVersion: 1, pluginId: 'demo-plugin', gatewayVersion: '4.2.0', capabilities: { available: [] } },
    })}\n${JSON.stringify({
      jsonrpc: '2.0',
      method: METHODS.initialized,
      params: { grantedCapabilities: [] },
    })}\n`
  );
  await flushTurn();
  outChunks.length = 0;

  // Send two shutdown requests with different IDs, then cancel the first one.
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 20, method: METHODS.shutdown })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 21, method: METHODS.shutdown })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: METHODS.cancel, params: { id: 20 } })}\n`);
  await flushTurn();

  assert.equal(shutdownCalls, 1);
  assert.deepEqual(parseFrames(outChunks), [
    { jsonrpc: '2.0', id: 20, error: { code: ERROR_CODES.REQUEST_CANCELLED, message: 'Request cancelled' } },
  ]);
  outChunks.length = 0;

  // Finish onShutdown -> only id 21 gets {}.
  releaseShutdown();
  await flushTurn();
  assert.deepEqual(parseFrames(outChunks), [{ jsonrpc: '2.0', id: 21, result: {} }]);

  input.end();
  const res = await runPromise;
  assert.equal(res.reason, 'eof');
  assert.equal(res.shutdownAcknowledged, true);
  assert.equal(shutdownCalls, 1);

  // Separate plugin: single shutdown cancelled -> EOF gives exit code 1.
  const input2 = new PassThrough();
  const output2 = new PassThrough();
  const outChunks2: Buffer[] = [];
  output2.on('data', (c: Buffer) => outChunks2.push(c));
  let release2!: () => void;
  let calls2 = 0;
  const plugin2 = createPluginWithHooks(
    {
      input: input2,
      output: output2,
      id: 'demo-plugin',
      version: '1.0.0',
      onShutdown: async () => {
        calls2 += 1;
        await new Promise<void>((r) => {
          release2 = r;
        });
      },
    },
    { clock: new FakeClock() }
  );
  const run2 = plugin2.run();
  input2.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.initialize,
      params: { apiVersion: 1, pluginId: 'demo-plugin', gatewayVersion: '4.2.0', capabilities: { available: [] } },
    })}\n${JSON.stringify({
      jsonrpc: '2.0',
      method: METHODS.initialized,
      params: { grantedCapabilities: [] },
    })}\n`
  );
  await flushTurn();
  outChunks2.length = 0;

  input2.write(`${JSON.stringify({ jsonrpc: '2.0', id: 30, method: METHODS.shutdown })}\n`);
  input2.write(`${JSON.stringify({ jsonrpc: '2.0', method: METHODS.cancel, params: { id: 30 } })}\n`);
  await flushTurn();
  release2();
  await flushTurn();

  // Only -32800 was sent; no {} reply.
  assert.deepEqual(parseFrames(outChunks2), [
    { jsonrpc: '2.0', id: 30, error: { code: ERROR_CODES.REQUEST_CANCELLED, message: 'Request cancelled' } },
  ]);
  input2.end();
  const res2 = await run2;
  assert.equal(res2.reason, 'eof');
  assert.equal(res2.shutdownAcknowledged, false);
  assert.equal(exitCodeForResult(res2), 1);
  assert.equal(calls2, 1);
});

test('exit + immediate EOF while onShutdown is running rejects outgoing request with -32004, still sends {}, exits 0', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks: Buffer[] = [];
  output.on('data', (c: Buffer) => outChunks.push(c));
  const clock = new FakeClock();

  let caughtErr: unknown;
  let releaseAfterErr!: () => void;

  const plugin = createPluginWithHooks(
    {
      input,
      output,
      id: 'demo-plugin',
      version: '1.0.0',
      onShutdown: async ({ request }) => {
        try {
          await request(METHODS.ping, { payload: 'late' });
        } catch (err) {
          caughtErr = err;
        }
        await new Promise<void>((r) => {
          releaseAfterErr = r;
        });
      },
    },
    { clock }
  );

  const runPromise = plugin.run();
  input.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.initialize,
      params: { apiVersion: 1, pluginId: 'demo-plugin', gatewayVersion: '4.2.0', capabilities: { available: [] } },
    })}\n${JSON.stringify({
      jsonrpc: '2.0',
      method: METHODS.initialized,
      params: { grantedCapabilities: [] },
    })}\n`
  );
  await flushTurn();
  outChunks.length = 0;

  // Send ping + shutdown + exit in one chunk and immediately close stdin.
  input.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: METHODS.ping, params: { payload: 'hi' } })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: METHODS.shutdown })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: METHODS.exit, params: {} })}\n`
  );
  input.end();
  await flushTurn();

  assert.ok(caughtErr instanceof ProtocolError);
  assert.equal(caughtErr.code, ERROR_CODES.CONNECTION_CLOSED);

  releaseAfterErr();
  const res = await runPromise;
  assert.equal(res.reason, 'exit');
  assert.equal(res.shutdownAcknowledged, true);
  assert.equal(exitCodeForResult(res), 0);

  const frames = parseFrames(outChunks);
  assert.ok(frames.some((f) => f.id === 2 && (f.result as { echo?: string })?.echo === 'hi'));
  assert.ok(frames.some((f) => f.id === 3 && JSON.stringify(f.result) === '{}'));
});

test('onShutdown throw/reject replies -32603, logs reason, keeps process alive for exit 0', async () => {
  for (const mode of ['sync', 'async'] as const) {
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: Buffer[] = [];
    output.on('data', (c: Buffer) => outChunks.push(c));
    const logs: Array<{ message: string; error?: unknown }> = [];

    const onShutdown: ShutdownHandler =
      mode === 'sync'
        ? () => {
            throw new Error('sync boom');
          }
        : async () => {
            throw new Error('async boom');
          };

    const plugin = createPluginWithHooks(
      {
        input,
        output,
        id: 'demo-plugin',
        version: '1.0.0',
        onShutdown,
        logger: (message, error) => logs.push({ message, error }),
      },
      { clock: new FakeClock() }
    );

    const runPromise = plugin.run();
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: METHODS.initialize,
        params: { apiVersion: 1, pluginId: 'demo-plugin', gatewayVersion: '4.2.0', capabilities: { available: [] } },
      })}\n${JSON.stringify({
        jsonrpc: '2.0',
        method: METHODS.initialized,
        params: { grantedCapabilities: [] },
      })}\n`
    );
    await flushTurn();
    outChunks.length = 0;

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: METHODS.shutdown })}\n`);
    await flushTurn();

    assert.deepEqual(parseFrames(outChunks), [
      { jsonrpc: '2.0', id: 5, error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'Internal error' } },
    ]);
    assert.ok(logs.some((l) => String(l.error).includes(`${mode} boom`)));

    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: METHODS.exit, params: {} })}\n`);
    const res = await runPromise;
    assert.equal(res.reason, 'exit');
    assert.equal(res.shutdownAcknowledged, false);
    assert.equal(exitCodeForResult(res), 0);
  }
});

test('fake clock: single shared deadline covers hung onShutdown (1500ms) + stalled flush (350ms -> 1850ms total)', async () => {
  const input = new PassThrough();
  // Stalled writable whose write callback never fires (simulating peer not reading stdout).
  const stalledOutput = new Writable({
    write() {
      // intentionally never invoke callback
    },
  });
  const stalledStderr = new Writable({
    write() {
      // intentionally never invoke callback
    },
  });
  const clock = new FakeClock();
  let shutdownSignal: AbortSignal | undefined;
  let exitCode: number | undefined;

  const runnerPromise = runStdioPluginWithHooks(
    {
      id: 'demo-plugin',
      version: '1.0.0',
      onShutdown: ({ signal }) => {
        shutdownSignal = signal;
        return new Promise<void>(() => {
          // never resolves
        });
      },
      logger: () => {},
    },
    {
      input,
      output: stalledOutput,
      stderr: stalledStderr,
      clock,
      exit: (code) => {
        exitCode = code;
      },
    }
  );

  // Handshake, then shutdown + exit + immediate EOF.
  input.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.initialize,
      params: { apiVersion: 1, pluginId: 'demo-plugin', gatewayVersion: '4.2.0', capabilities: { available: [] } },
    })}\n${JSON.stringify({
      jsonrpc: '2.0',
      method: METHODS.initialized,
      params: { grantedCapabilities: [] },
    })}\n${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: METHODS.shutdown,
    })}\n${JSON.stringify({
      jsonrpc: '2.0',
      method: METHODS.exit,
      params: {},
    })}\n`
  );
  input.end();
  await flushTurn();

  assert.ok(shutdownSignal !== undefined);
  assert.equal(shutdownSignal.aborted, false);
  assert.equal(exitCode, undefined);

  // At 1499ms: shutdown hook still running, not aborted.
  clock.advance(1499);
  await flushTurn();
  assert.equal(shutdownSignal.aborted, false);
  assert.equal(exitCode, undefined);

  // At 1500ms: shutdown hook aborted; now waiting for stalled flush with remaining 350ms.
  clock.advance(1);
  await flushTurn();
  assert.equal(shutdownSignal.aborted, true);
  assert.equal(exitCode, undefined);

  // At 1849ms: flush still waiting.
  clock.advance(349);
  await flushTurn();
  assert.equal(exitCode, undefined);

  // At 1850ms: flush deadline expires and process exits with 0 (never stacking to 3000ms).
  clock.advance(1);
  const returnedCode = await runnerPromise;
  assert.equal(returnedCode, 0);
  assert.equal(exitCode, 0);
  assert.equal(clock.now(), 1850);
});

test('fake clock: runStdioPluginWithHooks exits 1 on invalid options after flushing stderr', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const stderrChunks: Buffer[] = [];
  stderr.on('data', (c: Buffer) => stderrChunks.push(c));
  const clock = new FakeClock();
  let exitCode: number | undefined;

  const code = await runStdioPluginWithHooks(
    { id: 'INVALID_ID', version: '1.0.0' },
    {
      input,
      output,
      stderr,
      clock,
      exit: (c) => {
        exitCode = c;
      },
    }
  );

  assert.equal(code, 1);
  assert.equal(exitCode, 1);
  assert.ok(Buffer.concat(stderrChunks).toString('utf8').includes('invalid plugin id'));
});

test('onShutdown runs exactly once across pre-handshake disconnect and all protocol termination reasons', async () => {
  const reasons: Array<{
    name: string;
    expectedReason: PluginEndReason;
    trigger: (input: PassThrough, output: PassThrough) => void;
  }> = [
    {
      name: 'pre-handshake eof',
      expectedReason: 'eof',
      trigger: (input) => input.end(),
    },
    {
      name: 'incomplete_frame',
      expectedReason: 'incomplete_frame',
      trigger: (input) => {
        input.write('{"jsonrpc":"2.0"');
        input.end();
      },
    },
    {
      name: 'parse_error',
      expectedReason: 'parse_error',
      trigger: (input) => input.write('{bad json\n'),
    },
    {
      name: 'frame_too_large',
      expectedReason: 'frame_too_large',
      trigger: (input) => input.write(`${'a'.repeat(MAX_FRAME_BYTES + 2)}\n`),
    },
    {
      name: 'unsupported_api_version',
      expectedReason: 'unsupported_api_version',
      trigger: (input) =>
        input.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: METHODS.initialize,
            params: { apiVersion: 2, pluginId: 'demo-plugin', gatewayVersion: '4.2.0', capabilities: { available: [] } },
          })}\n`
        ),
    },
    {
      name: 'write_error',
      expectedReason: 'write_error',
      trigger: (_input, output) => output.emit('error', new Error('EPIPE')),
    },
  ];

  for (const tc of reasons) {
    const input = new PassThrough();
    const output = new PassThrough();
    let calls = 0;
    const plugin = createPluginWithHooks(
      {
        input,
        output,
        id: 'demo-plugin',
        version: '1.0.0',
        onShutdown: () => {
          calls += 1;
        },
        logger: () => {},
      },
      { clock: new FakeClock() }
    );
    const runPromise = plugin.run();
    tc.trigger(input, output);
    const res = await runPromise;
    assert.equal(res.reason, tc.expectedReason, tc.name);
    assert.equal(calls, 1, `${tc.name} must call onShutdown exactly once`);
  }
});

test('importing SDK or creating Plugin does not mutate global process.stdout or console', async () => {
  const sdkUrl = resolveSdkDistEntryUrl();
  const origStdout = process.stdout;
  const origLog = console.log;
  const sdk = (await import(sdkUrl)) as typeof import('../src/index.js');
  const p = new sdk.Plugin({
    input: new PassThrough(),
    output: new PassThrough(),
    id: 'demo-plugin',
    version: '1.0.0',
  });
  assert.equal(process.stdout, origStdout);
  assert.equal(console.log, origLog);
  p.close();
});

test('real process: exit codes, -32006 / -32700 replies, and onShutdown once across scenarios', async () => {
  const sdkUrl = resolveSdkDistEntryUrl();
  const baseScript = `
    import fs from 'node:fs';
    import { runStdioPlugin } from ${JSON.stringify(sdkUrl)};
    const marker = process.env.SHUTDOWN_MARKER;
    let count = 0;
    void runStdioPlugin({
      id: process.env.PLUGIN_ID ?? 'test-plugin',
      version: '1.0.0',
      onShutdown: async () => {
        count += 1;
        if (marker) {
          fs.appendFileSync(marker, String(count) + '\\n');
        }
        if (process.env.ASYNC_SHUTDOWN === '1') {
          await new Promise((r) => setTimeout(r, 20));
        }
        if (process.env.THROW_SHUTDOWN === '1') {
          throw new Error('shutdown exploded');
        }
      },
    });
  `;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-ts-exit-'));
  try {
    // 1. protocol.exit -> 0
    {
      const marker = path.join(tmpDir, 'm1.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker });
      await handshakeChild(child);
      child.sendLine({ jsonrpc: '2.0', method: METHODS.exit, params: {} });
      const res = await child.waitForExit();
      assert.equal(res.code, 0);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }

    // 2. acknowledged shutdown + clean EOF -> 0
    {
      const marker = path.join(tmpDir, 'm2.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker, ASYNC_SHUTDOWN: '1' });
      await handshakeChild(child);
      child.sendLine({ jsonrpc: '2.0', id: 2, method: METHODS.shutdown });
      const ack = await child.readNextFrame();
      assert.deepEqual(ack, { jsonrpc: '2.0', id: 2, result: {} });
      child.proc.stdin.end();
      const res = await child.waitForExit();
      assert.equal(res.code, 0);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }

    // 3. ping + shutdown + exit in one chunk + immediate EOF (with async onShutdown) -> both replies + exit 0
    {
      const marker = path.join(tmpDir, 'm3.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker, ASYNC_SHUTDOWN: '1' });
      await handshakeChild(child);
      child.proc.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 10, method: METHODS.ping, params: { payload: 'p' } })}\n` +
          `${JSON.stringify({ jsonrpc: '2.0', id: 11, method: METHODS.shutdown })}\n` +
          `${JSON.stringify({ jsonrpc: '2.0', method: METHODS.exit, params: {} })}\n`
      );
      child.proc.stdin.end();
      const f1 = await child.readNextFrame();
      const f2 = await child.readNextFrame();
      const res = await child.waitForExit();
      assert.deepEqual(f1, { jsonrpc: '2.0', id: 10, result: { ok: true, echo: 'p' } });
      assert.deepEqual(f2, { jsonrpc: '2.0', id: 11, result: {} });
      assert.equal(res.code, 0);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }

    // 4. unacknowledged EOF (pre-handshake) -> 1, onShutdown ran once
    {
      const marker = path.join(tmpDir, 'm4.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker });
      child.proc.stdin.end();
      const res = await child.waitForExit();
      assert.equal(res.code, 1);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }

    // 5. half-frame EOF -> 1
    {
      const marker = path.join(tmpDir, 'm5.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker });
      child.proc.stdin.write('{"jsonrpc":"2.0"');
      child.proc.stdin.end();
      const res = await child.waitForExit();
      assert.equal(res.code, 1);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }

    // 6. malformed JSON -> -32700 then exit 1
    {
      const marker = path.join(tmpDir, 'm6.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker });
      child.proc.stdin.write('{not json\n');
      const errFrame = await child.readNextFrame();
      assert.equal(errFrame.id, null);
      assert.equal((errFrame.error as { code: number }).code, ERROR_CODES.PARSE_ERROR);
      const res = await child.waitForExit();
      assert.equal(res.code, 1);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }

    // 7. oversized frame -> exit 1
    {
      const marker = path.join(tmpDir, 'm7.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker });
      child.proc.stdin.write(`${'x'.repeat(MAX_FRAME_BYTES + 2)}\n`);
      const res = await child.waitForExit();
      assert.equal(res.code, 1);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }

    // 8. unsupported apiVersion -> -32006 then exit 1
    {
      const marker = path.join(tmpDir, 'm8.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker });
      child.sendLine({
        jsonrpc: '2.0',
        id: 1,
        method: METHODS.initialize,
        params: { apiVersion: 2, pluginId: 'test-plugin', gatewayVersion: '4.2.0', capabilities: { available: [] } },
      });
      const errFrame = await child.readNextFrame();
      assert.equal(errFrame.id, 1);
      assert.equal((errFrame.error as { code: number }).code, ERROR_CODES.UNSUPPORTED_API_VERSION);
      const res = await child.waitForExit();
      assert.equal(res.code, 1);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }

    // 9. invalid options -> exit 1
    {
      const child = spawnInlineScript(baseScript, { PLUGIN_ID: 'BAD_ID' });
      const res = await child.waitForExit();
      assert.equal(res.code, 1);
      assert.ok(child.getStderr().includes('invalid plugin id'));
    }

    // 10. onShutdown throws -> -32603, logged to stderr, process survives and exits 0 on protocol.exit
    {
      const child = spawnInlineScript(baseScript, { THROW_SHUTDOWN: '1' });
      await handshakeChild(child);
      child.sendLine({ jsonrpc: '2.0', id: 9, method: METHODS.shutdown });
      const errFrame = await child.readNextFrame();
      assert.equal(errFrame.id, 9);
      assert.equal((errFrame.error as { code: number }).code, ERROR_CODES.INTERNAL_ERROR);
      child.sendLine({ jsonrpc: '2.0', method: METHODS.exit, params: {} });
      const res = await child.waitForExit();
      assert.equal(res.code, 0);
      assert.ok(child.getStderr().includes('shutdown exploded'));
    }

    // 11. stdout closed (EPIPE) -> onShutdown runs once, exit 1
    {
      const marker = path.join(tmpDir, 'm11.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker });
      await handshakeChild(child);
      child.proc.stdout.destroy();
      child.sendLine({ jsonrpc: '2.0', id: 50, method: METHODS.ping, params: { payload: 'trigger-epipe' } });
      const res = await child.waitForExit();
      assert.equal(res.code, 1);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }

    // 12. stderr closed (EPIPE) -> process does not crash, onShutdown runs once, exit 0 on protocol.exit
    {
      const marker = path.join(tmpDir, 'm12.txt');
      const child = spawnInlineScript(baseScript, { SHUTDOWN_MARKER: marker });
      await handshakeChild(child);
      child.proc.stderr.destroy();
      child.sendLine({ jsonrpc: '2.0', id: 60, method: METHODS.shutdown });
      const ack = await child.readNextFrame();
      assert.deepEqual(ack, { jsonrpc: '2.0', id: 60, result: {} });
      child.sendLine({ jsonrpc: '2.0', method: METHODS.exit, params: {} });
      const res = await child.waitForExit();
      assert.equal(res.code, 0);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('real process: large (~500KB) reply is fully flushed before exit 0', async () => {
  const sdkUrl = resolveSdkDistEntryUrl();
  const payload = 'A'.repeat(500_000);
  const script = `
    import { runStdioPlugin } from ${JSON.stringify(sdkUrl)};
    void runStdioPlugin({
      id: 'big-plugin',
      version: '1.0.0',
      handlers: {
        'demo.big': () => ({ data: 'A'.repeat(500_000) }),
      },
    });
  `;

  const child = spawnInlineScript(script);
  await handshakeChild(child, 'big-plugin');
  child.proc.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'demo.big' })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: METHODS.shutdown })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: METHODS.exit, params: {} })}\n`
  );
  child.proc.stdin.end();

  const bigReply = await child.readNextFrame();
  const ackReply = await child.readNextFrame();
  const exit = await child.waitForExit();

  assert.equal(bigReply.id, 2);
  assert.equal((bigReply.result as { data: string }).data.length, payload.length);
  assert.deepEqual(ackReply, { jsonrpc: '2.0', id: 3, result: {} });
  assert.equal(exit.code, 0);
});

test('real process: exits within 2s when handler ignores cancel, onShutdown hangs, and peer stops reading stdout/stderr', async () => {
  const sdkUrl = resolveSdkDistEntryUrl();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-ts-deadline-'));
  const abortedMarker = path.join(tmpDir, 'aborted.txt');

  const script = `
    import fs from 'node:fs';
    import { runStdioPlugin } from ${JSON.stringify(sdkUrl)};
    void runStdioPlugin({
      id: 'hung-plugin',
      version: '1.0.0',
      handlers: {
        'demo.hang': () => new Promise(() => {}),
        'demo.big': () => ({ data: 'B'.repeat(400_000) }),
      },
      onShutdown: ({ signal }) => {
        signal.addEventListener('abort', () => {
          fs.writeFileSync(${JSON.stringify(abortedMarker)}, 'aborted');
        });
        console.error('E'.repeat(400_000));
        return new Promise(() => {});
      },
    });
  `;

  try {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Wait for initialize reply, then pause stdout and stderr so neither pipe is drained.
    const initDone = new Promise<void>((resolve, reject) => {
      let buf = '';
      const onData = (chunk: Buffer): void => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) {
          proc.stdout.off('data', onData);
          resolve();
        }
      };
      proc.stdout.on('data', onData);
      proc.once('error', reject);
    });

    proc.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: METHODS.initialize,
        params: { apiVersion: 1, pluginId: 'hung-plugin', gatewayVersion: '4.2.0', capabilities: { available: [] } },
      })}\n`
    );
    await initDone;

    // Stop reading stdout and stderr completely.
    proc.stdout.pause();
    proc.stderr.pause();

    const startMs = Date.now();
    proc.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: METHODS.initialized, params: { grantedCapabilities: [] } })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'demo.hang' })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'demo.big' })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 4, method: METHODS.shutdown })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', method: METHODS.exit, params: {} })}\n`
    );
    proc.stdin.end();

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      proc.once('error', reject);
      proc.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const elapsedMs = Date.now() - startMs;

    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
    assert.ok(elapsedMs < 2_500, `expected exit within ~2s, took ${elapsedMs}ms`);
    assert.equal(fs.readFileSync(abortedMarker, 'utf8'), 'aborted');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('real process: console.* (including destructured log and prior console use) and process.stdout.write all redirect to stderr', async () => {
  const sdkUrl = resolveSdkDistEntryUrl();
  for (const preCall of ['none', 'error', 'log'] as const) {
    const preLine =
      preCall === 'error'
        ? "console.error('pre-err');"
        : preCall === 'log'
          ? "/* simulate pre-call after saving marker */ console.log('{\"jsonrpc\":\"2.0\",\"method\":\"demo.pre\"}');"
          : '';

    const script = `
      import nodeConsole from 'node:console';
      import { runStdioPlugin } from ${JSON.stringify(sdkUrl)};
      const { log } = console;
      ${preLine}
      void runStdioPlugin({
        id: 'log-plugin',
        version: '1.0.0',
        handlers: {
          'demo.noisy': () => {
            console.log('msg-console-log');
            log('msg-destructured-log');
            nodeConsole.log('msg-node-console-log');
            console.info('msg-info');
            console.dir({ dirKey: 'msg-dir' });
            console.table([{ t: 'msg-table' }]);
            console.group('msg-group');
            console.groupEnd();
            console.count('msg-count');
            console.time('msg-time');
            console.timeEnd('msg-time');
            process.stdout.write('msg-stdout-write\\n');
            return { noisy: true };
          },
        },
      });
    `;

    const child = spawnInlineScript(script);
    if (preCall === 'log') {
      const preFrame = await child.readNextFrame();
      assert.equal(preFrame.method, 'demo.pre');
    }
    await handshakeChild(child, 'log-plugin');
    child.sendLine({ jsonrpc: '2.0', id: 2, method: 'demo.noisy' });
    const noisyReply = await child.readNextFrame();
    assert.deepEqual(noisyReply, { jsonrpc: '2.0', id: 2, result: { noisy: true } });

    child.sendLine({ jsonrpc: '2.0', method: METHODS.exit, params: {} });
    const exit = await child.waitForExit();
    assert.equal(exit.code, 0);
    // No stray frames on stdout.
    assert.equal(child.getAllFrames().length, 0);

    const stderr = child.getStderr();
    for (const expected of [
      'msg-console-log',
      'msg-destructured-log',
      'msg-node-console-log',
      'msg-info',
      'msg-dir',
      'msg-table',
      'msg-group',
      'msg-count',
      'msg-time',
      'msg-stdout-write',
    ]) {
      assert.ok(stderr.includes(expected), `preCall=${preCall}: missing "${expected}" in stderr`);
    }
  }
});
