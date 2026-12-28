import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SecretTable } from '../../config/redact.js';
import { useTempDirs } from '../../test-utils/temp-dir.test-helpers.js';
import {
  createPluginCapabilityRegistry,
  defineCapabilityMethod,
} from './capabilities.js';
import { GATEWAY_PLUGIN_MANIFEST_FILENAME } from './manifest.js';
import {
  MAX_OPERATION_ID_BYTES,
  MAX_OPERATION_RESULT_BYTES,
  OPERATIONS_QUERY_CAPABILITY,
  OPERATION_RESULT_TTL_MS,
  OPERATION_UNKNOWN_TTL_MS,
  OperationNotStartedError,
  OperationOutcomeUnknownError,
  PluginOperationLedger,
  registerOperationsQueryCapability,
} from './operations.js';
import { PROTOCOL_ERROR_CODES, PROTOCOL_METHODS } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import { createPluginSession, type PluginSession } from './session.js';
import {
  PluginKvStore,
  STORAGE_KV_CAPABILITY,
  registerStorageKvCapability,
  sha256Hex,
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

interface FakePeer {
  readonly session: PluginSession;
  readonly pluginStdin: PassThrough;
  readonly pluginStdout: PassThrough;
  send(msg: Record<string, unknown>): void;
  nextFrame(): Promise<Record<string, unknown>>;
  call(
    id: number,
    method: string,
    params?: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  close(): void;
}

interface FakePeerOptions {
  readonly pluginId: string;
  readonly ledger: PluginOperationLedger;
  readonly kvStore?: PluginKvStore;
  readonly capabilities?: readonly string[];
  readonly onSideEffect?: (params: {
    readonly value: string;
    readonly extra?: number;
  }) => unknown | Promise<unknown>;
  readonly onNormal?: (params: { readonly ping?: string }) => unknown | Promise<unknown>;
}

function createFakePeer(opts: FakePeerOptions): FakePeer {
  const registry = createPluginCapabilityRegistry({ operations: opts.ledger });
  registerOperationsQueryCapability(registry, opts.ledger);
  if (opts.kvStore) {
    registerStorageKvCapability(registry, opts.kvStore);
  }
  registry.register({
    name: 'fake.actions',
    methods: {
      'fake.act': defineCapabilityMethod({
        sideEffect: true,
        paramsSchema: z
          .object({
            value: z.string(),
            extra: z.number().optional(),
          })
          .passthrough(),
        handler: (params) => (opts.onSideEffect ? opts.onSideEffect(params) : { ok: true }),
      }),
      'fake.read': defineCapabilityMethod({
        paramsSchema: z.object({ ping: z.string().optional() }).passthrough(),
        handler: (params) => (opts.onNormal ? opts.onNormal(params) : { pong: params.ping ?? 'ok' }),
      }),
    },
  });

  const caps = opts.capabilities ?? [OPERATIONS_QUERY_CAPABILITY, 'fake.actions'];
  const resolved = registry.resolveForManifest({
    capabilities: { required: [...caps] },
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
    gatewayVersion: '4.1.1',
    availableCapabilities: resolved.availableCapabilities,
    methods: resolved.methods,
  });

  const nextFrame = (): Promise<Record<string, unknown>> => {
    const queued = queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => waiters.push(resolve));
  };

  const send = (msg: Record<string, unknown>): void => {
    pluginStdout.write(`${JSON.stringify(msg)}\n`);
  };

  const pendingResponses = new Map<number, (frame: Record<string, unknown>) => void>();
  const bufferedResponses = new Map<number, Record<string, unknown>>();

  const call = async (
    id: number,
    method: string,
    params?: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    const existing = bufferedResponses.get(id);
    if (existing) {
      bufferedResponses.delete(id);
      return existing;
    }
    return new Promise((resolve) => {
      pendingResponses.set(id, resolve);
      const pump = async (): Promise<void> => {
        while (pendingResponses.size > 0) {
          const frame = await nextFrame();
          const frameId = frame.id;
          if (typeof frameId === 'number') {
            const waiter = pendingResponses.get(frameId);
            if (waiter) {
              pendingResponses.delete(frameId);
              waiter(frame);
            } else {
              bufferedResponses.set(frameId, frame);
            }
          }
        }
      };
      if (pendingResponses.size === 1) {
        void pump();
      }
    });
  };

  return {
    session,
    pluginStdin,
    pluginStdout,
    send,
    nextFrame,
    call,
    close: () => {
      session.close();
      pluginStdout.end();
      pluginStdin.end();
    },
  };
}

async function handshakePeer(peer: FakePeer, required: readonly string[]): Promise<void> {
  const startPromise = peer.session.start();
  const initReq = await peer.nextFrame();
  expect(initReq.method).toBe(PROTOCOL_METHODS.initialize);
  peer.send({
    jsonrpc: '2.0',
    id: initReq.id,
    result: {
      apiVersion: 1,
      pluginId: peer.session.pluginId,
      pluginVersion: '1.0.0',
      capabilities: { required: [...required], optional: [] },
    },
  });
  const initialized = await peer.nextFrame();
  expect(initialized.method).toBe(PROTOCOL_METHODS.initialized);
  await startPromise;
}

describe('PluginOperationLedger', () => {
  it('deduplicates 20 concurrent calls with the same operationId and returns identical responses', async () => {
    const baseDir = makeTempDir('ops-concurrent-');
    const ledger = new PluginOperationLedger({ baseDir });

    let count = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const peer = createFakePeer({
      pluginId: 'alpha-plugin',
      ledger,
      onSideEffect: async ({ value }) => {
        count += 1;
        await gate;
        return { count, echoed: value };
      },
    });
    await handshakePeer(peer, [OPERATIONS_QUERY_CAPABILITY, 'fake.actions']);

    const calls = Array.from({ length: 20 }, (_, i) =>
      peer.call(100 + i, 'fake.act', { operationId: 'op-burst-1', value: 'hello', extra: 7 })
    );

    await waitFor(async () => (await ledger.get('alpha-plugin', 'op-burst-1')).status === 'running');
    const midStatus = await ledger.get('alpha-plugin', 'op-burst-1');
    expect(midStatus.status).toBe('running');
    expect(midStatus.method).toBe('fake.act');

    release();
    const responses = await Promise.all(calls);
    expect(count).toBe(1);
    for (const res of responses) {
      expect(res.result).toEqual({ count: 1, echoed: 'hello' });
    }

    const finalStatus = await peer.call(200, 'operations.get', { operationId: 'op-burst-1' });
    expect(finalStatus.result).toMatchObject({
      status: 'succeeded',
      method: 'fake.act',
      result: { count: 1, echoed: 'hello' },
    });
    peer.close();
  });

  it('persists result when connection drops before reply is delivered, and replays on reconnect without re-executing', async () => {
    const baseDir = makeTempDir('ops-disconnect-');
    const ledger = new PluginOperationLedger({ baseDir });

    let count = 0;
    let finishAction!: (val: { done: number }) => void;
    const actionDone = new Promise<{ done: number }>((resolve) => {
      finishAction = resolve;
    });

    const peer1 = createFakePeer({
      pluginId: 'alpha-plugin',
      ledger,
      onSideEffect: async () => {
        count += 1;
        return actionDone;
      },
    });
    await handshakePeer(peer1, [OPERATIONS_QUERY_CAPABILITY, 'fake.actions']);

    peer1.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'fake.act',
      params: { operationId: 'op-drop-1', value: 'x' },
    });

    await waitFor(() => count === 1);
    expect(count).toBe(1);

    // Disconnect before the reply can be delivered.
    peer1.close();
    // Action completes after disconnect.
    finishAction({ done: 42 });
    await waitFor(async () => (await ledger.get('alpha-plugin', 'op-drop-1')).status === 'succeeded');

    // Reconnect with a new session using the same ledger/disk.
    const peer2 = createFakePeer({
      pluginId: 'alpha-plugin',
      ledger,
      onSideEffect: async () => {
        count += 1;
        return { done: 999 };
      },
    });
    await handshakePeer(peer2, [OPERATIONS_QUERY_CAPABILITY, 'fake.actions']);

    const queried = await peer2.call(2, 'operations.get', { operationId: 'op-drop-1' });
    expect(queried.result).toMatchObject({
      status: 'succeeded',
      method: 'fake.act',
      result: { done: 42 },
    });

    const replayed = await peer2.call(3, 'fake.act', { operationId: 'op-drop-1', value: 'x' });
    expect(replayed.result).toEqual({ done: 42 });
    expect(count).toBe(1);
    peer2.close();
  });

  it('reports unknown and returns -32003 after gateway SIGKILL mid-flight without re-executing', async () => {
    const baseDir = makeTempDir('ops-sigkill-');
    const workerScript = path.join(baseDir, 'sigkill-worker.mjs');
    const opsDir = path.join(baseDir, 'plugin-data', 'alpha-plugin', 'operations');
    fs.mkdirSync(opsDir, { recursive: true, mode: 0o700 });

    // Spawn a real Node child that writes + fsyncs a running record, signals stdout, then hangs until SIGKILL.
    const opId = 'op-sigkill-1';
    const hash = sha256Hex(opId);
    const paramsHash = sha256Hex(JSON.stringify({ value: 'charge' }));
    fs.writeFileSync(
      workerScript,
      `import fs from 'node:fs';
import path from 'node:path';
const target = path.join(${JSON.stringify(opsDir)}, ${JSON.stringify(hash)});
const tmp = path.join(${JSON.stringify(opsDir)}, '.tmp-worker');
const rec = {
  version: 1,
  operationId: ${JSON.stringify(opId)},
  method: 'fake.act',
  paramsHash: ${JSON.stringify(paramsHash)},
  status: 'running',
  startedAt: new Date().toISOString(),
};
const fd = fs.openSync(tmp, 'wx', 0o600);
fs.writeSync(fd, JSON.stringify(rec));
fs.fsyncSync(fd);
fs.closeSync(fd);
fs.renameSync(tmp, target);
process.stdout.write('READY\\n');
setInterval(() => {}, 10_000);
`,
      'utf8'
    );

    const child = spawn(process.execPath, [workerScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('READY')) resolve();
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`worker exited early: ${code}`)));
    });

    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));

    // Fresh ledger after gateway restart.
    const restartedLedger = new PluginOperationLedger({ baseDir });
    const status = await restartedLedger.get('alpha-plugin', opId);
    expect(status.status).toBe('unknown');
    expect(status.method).toBe('fake.act');

    let count = 0;
    await expect(
      restartedLedger.run(
        {
          pluginId: 'alpha-plugin',
          operationId: opId,
          method: 'fake.act',
          params: { value: 'charge' },
        },
        () => {
          count += 1;
          return { ok: true };
        }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN,
    });
    expect(count).toBe(0);
  });

  it('rejects same operationId with different method or params (-32602 operation_conflict), matches key-order equivalent params, and never stores raw params', async () => {
    const baseDir = makeTempDir('ops-conflict-');
    const ledger = new PluginOperationLedger({ baseDir });

    let count = 0;
    const res1 = await ledger.run(
      {
        pluginId: 'alpha-plugin',
        operationId: 'op-conflict-1',
        method: 'fake.act',
        params: { b: 2, a: { y: 'secret-param-value', x: 1 } },
      },
      () => {
        count += 1;
        return { ok: true };
      }
    );
    expect(res1).toEqual({ ok: true });
    expect(count).toBe(1);

    // Same logical params with different key ordering -> replays without conflict.
    const res2 = await ledger.run(
      {
        pluginId: 'alpha-plugin',
        operationId: 'op-conflict-1',
        method: 'fake.act',
        params: { a: { x: 1, y: 'secret-param-value' }, b: 2 },
      },
      () => {
        count += 1;
        return { ok: false };
      }
    );
    expect(res2).toEqual({ ok: true });
    expect(count).toBe(1);

    // Different method -> -32602 operation_conflict.
    await expect(
      ledger.run(
        {
          pluginId: 'alpha-plugin',
          operationId: 'op-conflict-1',
          method: 'fake.other',
          params: { a: { x: 1, y: 'secret-param-value' }, b: 2 },
        },
        () => {
          count += 1;
          return {};
        }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'operation_conflict' },
    });

    // Different params -> -32602 operation_conflict.
    await expect(
      ledger.run(
        {
          pluginId: 'alpha-plugin',
          operationId: 'op-conflict-1',
          method: 'fake.act',
          params: { a: { x: 1, y: 'different' }, b: 2 },
        },
        () => {
          count += 1;
          return {};
        }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'operation_conflict' },
    });
    expect(count).toBe(1);

    // Original record is unchanged and raw params are NOT stored on disk.
    const recordPath = path.join(
      baseDir,
      'plugin-data',
      'alpha-plugin',
      'operations',
      sha256Hex('op-conflict-1')
    );
    const rawDisk = fs.readFileSync(recordPath, 'utf8');
    expect(rawDisk).not.toContain('secret-param-value');
    expect(await ledger.get('alpha-plugin', 'op-conflict-1')).toMatchObject({
      status: 'succeeded',
      result: { ok: true },
    });
  });

  it('isolates operations between plugins and ignores spoofed pluginId in params', async () => {
    const baseDir = makeTempDir('ops-isolation-');
    const ledger = new PluginOperationLedger({ baseDir });

    const peerA = createFakePeer({
      pluginId: 'plugin-a',
      ledger,
      onSideEffect: ({ value }) => ({ owner: 'a', value }),
    });
    const peerB = createFakePeer({
      pluginId: 'plugin-b',
      ledger,
      onSideEffect: ({ value }) => ({ owner: 'b', value }),
    });
    await handshakePeer(peerA, [OPERATIONS_QUERY_CAPABILITY, 'fake.actions']);
    await handshakePeer(peerB, [OPERATIONS_QUERY_CAPABILITY, 'fake.actions']);

    const resA = await peerA.call(1, 'fake.act', { operationId: 'shared-op', value: 'from-a' });
    expect(resA.result).toEqual({ owner: 'a', value: 'from-a' });

    // Plugin B cannot see plugin A's operation even if it spoofs pluginId in params.
    const lookupFromB = await peerB.call(2, 'operations.get', {
      operationId: 'shared-op',
      pluginId: 'plugin-a',
    });
    expect(lookupFromB.result).toEqual({ status: 'not_found' });

    // Plugin B can independently run the same operationId.
    const resB = await peerB.call(3, 'fake.act', { operationId: 'shared-op', value: 'from-b' });
    expect(resB.result).toEqual({ owner: 'b', value: 'from-b' });

    expect((await peerA.call(4, 'operations.get', { operationId: 'shared-op' })).result).toMatchObject({
      status: 'succeeded',
      result: { owner: 'a', value: 'from-a' },
    });
    expect((await peerB.call(5, 'operations.get', { operationId: 'shared-op' })).result).toMatchObject({
      status: 'succeeded',
      result: { owner: 'b', value: 'from-b' },
    });

    peerA.close();
    peerB.close();
  });

  it('refuses to execute when the start record cannot be persisted (count stays 0)', async () => {
    const baseDir = makeTempDir('ops-write-fail-');
    const pluginDir = path.join(baseDir, 'plugin-data', 'alpha-plugin');
    const outsideDir = makeTempDir('ops-outside-');
    fs.mkdirSync(pluginDir, { recursive: true, mode: 0o700 });
    // Symlink trap at operations/ causes atomic start-record write to fail before execute().
    fs.symlinkSync(outsideDir, path.join(pluginDir, 'operations'));

    const ledger = new PluginOperationLedger({ baseDir, onLog: () => {} });
    let count = 0;

    await expect(
      ledger.run(
        {
          pluginId: 'alpha-plugin',
          operationId: 'op-fail-start',
          method: 'fake.act',
          params: { value: 'nope' },
        },
        () => {
          count += 1;
          return { ok: true };
        }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    });
    expect(count).toBe(0);
  });

  it('requires valid operationId (1..128 bytes) for side-effecting methods while leaving normal methods unaffected', async () => {
    const baseDir = makeTempDir('ops-dispatch-');
    const ledger = new PluginOperationLedger({ baseDir });

    let sideEffectCount = 0;
    const peer = createFakePeer({
      pluginId: 'alpha-plugin',
      ledger,
      onSideEffect: () => {
        sideEffectCount += 1;
        return { ok: true };
      },
    });
    await handshakePeer(peer, [OPERATIONS_QUERY_CAPABILITY, 'fake.actions']);

    // Missing operationId
    const missing = await peer.call(1, 'fake.act', { value: 'x' });
    expect(missing.error).toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_operation_id' },
    });

    // Empty operationId
    const empty = await peer.call(2, 'fake.act', { operationId: '', value: 'x' });
    expect(empty.error).toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_operation_id' },
    });

    // Over 128 UTF-8 bytes
    const tooLong = await peer.call(3, 'fake.act', {
      operationId: 'a'.repeat(MAX_OPERATION_ID_BYTES + 1),
      value: 'x',
    });
    expect(tooLong.error).toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_operation_id' },
    });

    expect(sideEffectCount).toBe(0);

    // Normal (non-side-effecting) method works without operationId.
    const normal = await peer.call(4, 'fake.read', { ping: 'hi' });
    expect(normal.result).toEqual({ pong: 'hi' });
    peer.close();
  });

  it('continues waiting for an in-flight action after protocol.cancel and records its real result', async () => {
    const baseDir = makeTempDir('ops-cancel-');
    const ledger = new PluginOperationLedger({ baseDir });

    let finishAction!: (val: { real: string }) => void;
    const actionPromise = new Promise<{ real: string }>((resolve) => {
      finishAction = resolve;
    });

    const peer = createFakePeer({
      pluginId: 'alpha-plugin',
      ledger,
      onSideEffect: () => actionPromise,
    });
    await handshakePeer(peer, [OPERATIONS_QUERY_CAPABILITY, 'fake.actions']);

    const callPromise = peer.call(10, 'fake.act', { operationId: 'op-cancel-1', value: 'go' });
    await waitFor(async () => (await ledger.get('alpha-plugin', 'op-cancel-1')).status === 'running');

    // Plugin cancels request 10 while the action is still running.
    peer.send({
      jsonrpc: '2.0',
      method: PROTOCOL_METHODS.cancel,
      params: { id: 10, reason: 'caller_cancelled' },
    });

    const cancelledReply = await callPromise;
    expect(cancelledReply.error).toMatchObject({
      code: PROTOCOL_ERROR_CODES.REQUEST_CANCELLED,
    });

    // Action completes after cancellation.
    finishAction({ real: 'completed-anyway' });
    await waitFor(
      async () => (await ledger.get('alpha-plugin', 'op-cancel-1')).status === 'succeeded'
    );

    // operations.get sees the real succeeded result, not cancelled.
    const queried = await peer.call(11, 'operations.get', { operationId: 'op-cancel-1' });
    expect(queried.result).toMatchObject({
      status: 'succeeded',
      method: 'fake.act',
      result: { real: 'completed-anyway' },
    });
    peer.close();
  });

  it('redacts secrets in persisted errors, distinguishes failed vs unknown errors, and treats corrupted files as unknown', async () => {
    const baseDir = makeTempDir('ops-errors-');
    const table = new SecretTable();
    table.add(['super-secret-token-999']);
    const ledger = new PluginOperationLedger({
      baseDir,
      redact: table.redact,
      onLog: () => {},
    });

    // Explicit OperationNotStartedError -> failed + redacted
    await expect(
      ledger.run(
        {
          pluginId: 'alpha-plugin',
          operationId: 'op-not-started',
          method: 'fake.act',
          params: {},
        },
        () => {
          throw new OperationNotStartedError(
            'auth failed for super-secret-token-999',
            PROTOCOL_ERROR_CODES.PERMISSION_DENIED
          );
        }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
    });

    const notStartedRec = await ledger.get('alpha-plugin', 'op-not-started');
    expect(notStartedRec.status).toBe('failed');
    expect(notStartedRec.error?.message).not.toContain('super-secret-token-999');
    expect(notStartedRec.error?.message).toContain('***');

    // Connection closed / outcome unknown -> persisted as unknown
    await expect(
      ledger.run(
        {
          pluginId: 'alpha-plugin',
          operationId: 'op-conn-lost',
          method: 'fake.act',
          params: {},
        },
        () => {
          throw new OperationOutcomeUnknownError('upstream closed with super-secret-token-999');
        }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN,
    });

    const connLostRec = await ledger.get('alpha-plugin', 'op-conn-lost');
    expect(connLostRec.status).toBe('unknown');
    expect(connLostRec.error?.message).not.toContain('super-secret-token-999');

    // Corrupted file on disk -> treated as unknown, never re-executed or deleted.
    const corruptId = 'op-corrupt';
    const corruptPath = path.join(
      baseDir,
      'plugin-data',
      'alpha-plugin',
      'operations',
      sha256Hex(corruptId)
    );
    fs.writeFileSync(corruptPath, '{not valid json', 'utf8');

    expect(await ledger.get('alpha-plugin', corruptId)).toEqual({ status: 'unknown' });
    let count = 0;
    await expect(
      ledger.run(
        { pluginId: 'alpha-plugin', operationId: corruptId, method: 'fake.act', params: {} },
        () => {
          count += 1;
          return {};
        }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN,
      data: { reason: 'corrupted_record' },
    });
    expect(count).toBe(0);
    expect(fs.existsSync(corruptPath)).toBe(true);
  });

  it('omits results larger than 256 KiB from disk while returning full result live and reporting honestly on query', async () => {
    const baseDir = makeTempDir('ops-large-');
    const ledger = new PluginOperationLedger({ baseDir });

    const bigPayload = { data: 'x'.repeat(MAX_OPERATION_RESULT_BYTES + 1024) };
    let count = 0;
    const liveResult = await ledger.run(
      { pluginId: 'alpha-plugin', operationId: 'op-big', method: 'fake.act', params: {} },
      () => {
        count += 1;
        return bigPayload;
      }
    );
    expect(liveResult).toEqual(bigPayload);
    expect(count).toBe(1);

    const queried = await ledger.get('alpha-plugin', 'op-big');
    expect(queried).toMatchObject({
      status: 'succeeded',
      method: 'fake.act',
      resultOmitted: true,
    });
    expect(queried.result).toBeUndefined();
    expect(queried.resultOmittedReason).toBeTruthy();

    // Replay does not re-execute.
    const replayed = await ledger.run(
      { pluginId: 'alpha-plugin', operationId: 'op-big', method: 'fake.act', params: {} },
      () => {
        count += 1;
        return { shouldNotRun: true };
      }
    );
    expect(count).toBe(1);
    expect(replayed).toMatchObject({ resultOmitted: true });
  });

  it('enforces 7d/30d TTL expiration, evicts oldest finished records over cap, never evicts running/unknown, and refuses when full of running/unknown', async () => {
    const baseDir = makeTempDir('ops-cleanup-');
    let now = Date.UTC(2026, 0, 1, 0, 0, 0);
    const ledger = new PluginOperationLedger({
      baseDir,
      clock: { now: () => now },
      maxOperations: 3,
      onLog: () => {},
    });

    // 1. Add an unknown record at t=0.
    await expect(
      ledger.run(
        { pluginId: 'alpha-plugin', operationId: 'op-unk', method: 'fake.act', params: {} },
        () => {
          throw new PluginRpcError(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED, 'lost');
        }
      )
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN });

    // 2. Add two succeeded records at t=1s and t=2s.
    now += 1000;
    await ledger.run(
      { pluginId: 'alpha-plugin', operationId: 'op-old', method: 'fake.act', params: {} },
      () => ({ n: 1 })
    );
    now += 1000;
    await ledger.run(
      { pluginId: 'alpha-plugin', operationId: 'op-new', method: 'fake.act', params: {} },
      () => ({ n: 2 })
    );

    // 3. Adding a 4th record (cap=3) evicts op-old (oldest finished), keeps op-unk and op-new.
    now += 1000;
    await ledger.run(
      { pluginId: 'alpha-plugin', operationId: 'op-fourth', method: 'fake.act', params: {} },
      () => ({ n: 4 })
    );

    expect((await ledger.get('alpha-plugin', 'op-old')).status).toBe('not_found');
    expect((await ledger.get('alpha-plugin', 'op-unk')).status).toBe('unknown');
    expect((await ledger.get('alpha-plugin', 'op-new')).status).toBe('succeeded');
    expect((await ledger.get('alpha-plugin', 'op-fourth')).status).toBe('succeeded');

    // 4. Advance 7 days: succeeded records expire, unknown record stays until 30 days.
    now += OPERATION_RESULT_TTL_MS;
    expect(ledger.prune('alpha-plugin')).toBe(2);
    expect((await ledger.get('alpha-plugin', 'op-new')).status).toBe('not_found');
    expect((await ledger.get('alpha-plugin', 'op-fourth')).status).toBe('not_found');
    expect((await ledger.get('alpha-plugin', 'op-unk')).status).toBe('unknown');

    // 5. Fill remaining 2 slots with 1 running and 1 unknown -> ledger full of running/unknown.
    let releaseRunning!: () => void;
    const runningPromise = ledger.run(
      { pluginId: 'alpha-plugin', operationId: 'op-run', method: 'fake.act', params: {} },
      () =>
        new Promise((resolve) => {
          releaseRunning = () => resolve({ done: true });
        })
    );
    await waitFor(async () => (await ledger.get('alpha-plugin', 'op-run')).status === 'running');

    await expect(
      ledger.run(
        { pluginId: 'alpha-plugin', operationId: 'op-unk-2', method: 'fake.act', params: {} },
        () => {
          throw new OperationOutcomeUnknownError('unknown');
        }
      )
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN });

    // Now all 3 slots are occupied by op-unk (unknown), op-run (running), op-unk-2 (unknown).
    let refusedCount = 0;
    await expect(
      ledger.run(
        { pluginId: 'alpha-plugin', operationId: 'op-refused', method: 'fake.act', params: {} },
        () => {
          refusedCount += 1;
          return {};
        }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
      data: { reason: 'operation_ledger_full' },
    });
    expect(refusedCount).toBe(0);

    releaseRunning();
    await runningPromise;

    // 6. Advance past 30 days from op-unk -> unknown records expire.
    now += OPERATION_UNKNOWN_TTL_MS;
    expect((await ledger.get('alpha-plugin', 'op-unk')).status).toBe('not_found');
    expect((await ledger.get('alpha-plugin', 'op-unk-2')).status).toBe('not_found');
  });

  it('keeps operations/ inaccessible from storage.* and wires operations.query in GatewayPluginSupervisor', async () => {
    const baseDir = makeTempDir('ops-supervisor-');
    const ledger = new PluginOperationLedger({ baseDir });
    const kvStore = new PluginKvStore({ baseDir });

    await ledger.run(
      { pluginId: 'alpha-plugin', operationId: 'op-isolated', method: 'fake.act', params: {} },
      () => ({ ok: true })
    );

    // storage.list only sees kv/, never operations/.
    expect(await kvStore.list('alpha-plugin')).toEqual({ keys: [] });

    // Verify supervisor registers operations.query and cleans stale temp files on start.
    const opsDir = path.join(baseDir, 'plugin-data', 'alpha-plugin', 'operations');
    const staleTmp = path.join(opsDir, '.tmp-stale-123');
    fs.writeFileSync(staleTmp, 'partial', 'utf8');

    const pluginDir = path.join(baseDir, 'plugins', 'alpha-plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    const entryPath = path.join(pluginDir, 'plugin.mjs');
    fs.writeFileSync(
      entryPath,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        apiVersion: 1,
        pluginId: 'alpha-plugin',
        pluginVersion: '1.0.0',
        capabilities: { required: ['${OPERATIONS_QUERY_CAPABILITY}', '${STORAGE_KV_CAPABILITY}'], optional: [] },
      },
    }) + '\\n');
  } else if (msg.method === 'protocol.shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
});
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginDir, GATEWAY_PLUGIN_MANIFEST_FILENAME),
      JSON.stringify({
        id: 'alpha-plugin',
        name: 'Alpha Plugin',
        version: '1.0.0',
        apiVersion: 1,
        entry: { runtime: 'node', path: 'plugin.mjs' },
        capabilities: {
          required: [OPERATIONS_QUERY_CAPABILITY, STORAGE_KV_CAPABILITY],
          optional: [],
        },
      }),
      'utf8'
    );

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        configDir: baseDir,
        operationLedger: ledger,
        kvStore,
        onLog: () => {},
        onError: () => {},
      })
    );

    const cfg: GatewayPluginSupervisorConfig = {
      agents: [],
      platforms: {},
      plugins: [{ path: pluginDir, enabled: true }],
    };

    sup.configure(cfg);
    await sup.whenIdle();
    await waitFor(() => sup.list().some((s) => s.id === 'alpha-plugin' && s.state === 'running'));

    const snap = sup.list().find((s) => s.id === 'alpha-plugin');
    expect(snap?.state).toBe('running');
    expect(snap?.capabilities).toContain(OPERATIONS_QUERY_CAPABILITY);
    expect(fs.existsSync(staleTmp)).toBe(false);
    expect(sup.operations()).toBe(ledger);
  });
});
