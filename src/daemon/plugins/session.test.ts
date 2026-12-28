import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { FrameCloseEvent, PluginLogLine } from './frames.js';
import {
  GATEWAY_PLUGIN_API_VERSION,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_METHODS,
  PROTOCOL_TIMEOUTS_MS,
  type RequestId,
} from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  createPluginSession,
  type PluginHandshakeInfo,
  type PluginSession,
  type PluginSessionMethodTable,
  type PluginSessionRequestContext,
} from './session.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');
const CASES_DIR = path.join(REPO_ROOT, 'protocol/gateway-plugins/v1/cases');

const flushAsync = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface SessionHarness {
  readonly stdout: PassThrough;
  readonly stdin: PassThrough;
  readonly stderr: PassThrough;
  readonly session: PluginSession;
  readonly logs: string[];
  readonly stderrLogs: PluginLogLine[];
  readonly closes: FrameCloseEvent[];
  sentFrames(): Record<string, unknown>[];
  feedFrame(frame: Record<string, unknown>): void;
  feedRaw(text: string): void;
}

function createSessionHarness(
  overrides: {
    stdin?: Writable;
    pluginId?: string;
    gatewayVersion?: string;
    config?: Record<string, unknown>;
    availableCapabilities?: readonly string[];
    methods?: PluginSessionMethodTable;
    maxFrameBytes?: number;
    maxWriteBufferBytes?: number;
    maxLogLineBytes?: number;
  } = {}
): SessionHarness {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const logs: string[] = [];
  const stderrLogs: PluginLogLine[] = [];
  const closes: FrameCloseEvent[] = [];
  const sentRawChunks: Buffer[] = [];

  if (!overrides.stdin) {
    stdin.on('data', (chunk: Buffer) => {
      sentRawChunks.push(Buffer.from(chunk));
    });
  }

  const session = createPluginSession({
    stdout,
    stdin: overrides.stdin ?? stdin,
    stderr,
    pluginId: overrides.pluginId ?? 'demo-plugin',
    gatewayVersion: overrides.gatewayVersion ?? '4.1.1',
    config: overrides.config,
    availableCapabilities: overrides.availableCapabilities ?? ['events.topics', 'storage.kv'],
    methods: overrides.methods,
    maxFrameBytes: overrides.maxFrameBytes,
    maxWriteBufferBytes: overrides.maxWriteBufferBytes,
    maxLogLineBytes: overrides.maxLogLineBytes,
    onLog: (msg) => {
      logs.push(msg);
    },
    onStderr: (entry) => {
      stderrLogs.push(entry);
    },
    onClose: (event) => {
      closes.push(event);
    },
  });

  return {
    stdout,
    stdin,
    stderr,
    session,
    logs,
    stderrLogs,
    closes,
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
    feedRaw: (text) => {
      stdout.write(text);
    },
  };
}

async function completeHandshake(
  h: SessionHarness,
  options: {
    pluginId?: string;
    pluginVersion?: string;
    required?: readonly string[];
    optional?: readonly string[];
  } = {}
): Promise<PluginHandshakeInfo> {
  const startPromise = h.session.start();
  await flushAsync();
  h.feedFrame({
    jsonrpc: '2.0',
    id: 1,
    result: {
      apiVersion: GATEWAY_PLUGIN_API_VERSION,
      pluginId: options.pluginId ?? h.session.pluginId,
      pluginVersion: options.pluginVersion ?? '0.1.0',
      capabilities: {
        required: [...(options.required ?? ['events.topics'])],
        optional: [...(options.optional ?? [])],
      },
    },
  });
  return startPromise;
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

interface FixtureStep {
  action: string;
  direction?: string;
  id?: RequestId;
  method?: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
  raw?: string;
  ms?: number;
}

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
  expectedPluginId?: string;
  availableCapabilities?: string[];
  steps: FixtureStep[];
  expect: {
    connection: 'open' | 'closed';
    sentFrames: Record<string, unknown>[];
    outcomes?: FixtureOutcome[];
    handshakeErrorCode?: number;
    grantedCapabilities?: string[];
  };
}

function loadAllFixtures(): SharedFixtureCase[] {
  return fs
    .readdirSync(CASES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => JSON.parse(fs.readFileSync(path.join(CASES_DIR, file), 'utf8')) as SharedFixtureCase);
}

function extractInitializeOptions(fixture: SharedFixtureCase): {
  gatewayVersion: string;
  config?: Record<string, unknown>;
} {
  for (const step of fixture.steps) {
    if (step.action === 'send_request' && step.method === PROTOCOL_METHODS.initialize) {
      const params = step.params as Record<string, unknown> | undefined;
      const gatewayVersion =
        typeof params?.gatewayVersion === 'string' ? params.gatewayVersion : '4.1.1';
      const config =
        typeof params?.config === 'object' && params.config !== null && !Array.isArray(params.config)
          ? (params.config as Record<string, unknown>)
          : undefined;
      return { gatewayVersion, config };
    }
  }
  return { gatewayVersion: '4.1.1' };
}

async function runPreHandshakeFixture(fixture: SharedFixtureCase): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const initOpts = extractInitializeOptions(fixture);
    const h = createSessionHarness({
      pluginId: fixture.expectedPluginId ?? 'demo-plugin',
      gatewayVersion: initOpts.gatewayVersion,
      config: initOpts.config,
      availableCapabilities: fixture.availableCapabilities ?? [],
    });

    const outcomes: FixtureOutcome[] = [];
    let handshakeErrorCode: number | undefined;
    let handshakeInfo: PluginHandshakeInfo | undefined;

    for (const step of fixture.steps) {
      switch (step.action) {
        case 'send_request': {
          const id = step.id!;
          const method = step.method!;
          if (method === PROTOCOL_METHODS.initialize) {
            void h.session.start().then(
              (info) => {
                handshakeInfo = info;
                outcomes.push({ id, status: 'resolved', result: info.result });
              },
              (err: unknown) => {
                const code = err instanceof PluginRpcError ? err.code : undefined;
                handshakeErrorCode = code;
                outcomes.push({ id, status: 'rejected', errorCode: code });
              }
            );
          } else {
            void h.session.request(method, step.params, { timeoutMs: step.timeoutMs }).then(
              (result) => {
                outcomes.push({ id, status: 'resolved', result });
              },
              (err: unknown) => {
                outcomes.push({
                  id,
                  status: 'rejected',
                  errorCode: err instanceof PluginRpcError ? err.code : undefined,
                });
              }
            );
          }
          await flushAsync();
          break;
        }
        case 'receive_line':
          h.feedRaw(`${step.raw ?? ''}\n`);
          await flushAsync();
          break;
        case 'receive_chunk':
          h.feedRaw(step.raw ?? '');
          await flushAsync();
          break;
        case 'advance_clock':
          vi.advanceTimersByTime(step.ms ?? 0);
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

    expect(h.session.closed).toBe(fixture.expect.connection === 'closed');
    const actualFrames = h.sentFrames();
    expect(actualFrames).toHaveLength(fixture.expect.sentFrames.length);
    for (let i = 0; i < fixture.expect.sentFrames.length; i++) {
      assertFrameMatches(actualFrames[i]!, fixture.expect.sentFrames[i]!);
    }
    if (fixture.expect.handshakeErrorCode !== undefined) {
      expect(handshakeErrorCode).toBe(fixture.expect.handshakeErrorCode);
    }
    if (fixture.expect.grantedCapabilities !== undefined) {
      expect(handshakeInfo?.grantedCapabilities).toEqual(fixture.expect.grantedCapabilities);
      expect(h.session.grantedCapabilities).toEqual(fixture.expect.grantedCapabilities);
    }
    if (fixture.expect.outcomes !== undefined) {
      expect(outcomes).toEqual(fixture.expect.outcomes);
    }
  } finally {
    vi.useRealTimers();
  }
}

async function runPostHandshakeFixture(fixture: SharedFixtureCase): Promise<void> {
  const h = createSessionHarness({
    pluginId: fixture.expectedPluginId ?? 'demo-plugin',
    availableCapabilities: fixture.availableCapabilities ?? ['events.topics'],
  });
  await completeHandshake(h);
  const handshakeFrameCount = h.sentFrames().length;
  expect(handshakeFrameCount).toBe(2);

  for (const step of fixture.steps) {
    switch (step.action) {
      case 'receive_line':
        h.feedRaw(`${step.raw ?? ''}\n`);
        await flushAsync();
        break;
      case 'receive_chunk':
        h.feedRaw(step.raw ?? '');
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

  expect(h.session.closed).toBe(fixture.expect.connection === 'closed');
  const postFrames = h.sentFrames().slice(handshakeFrameCount);
  expect(postFrames).toHaveLength(fixture.expect.sentFrames.length);
  for (let i = 0; i < fixture.expect.sentFrames.length; i++) {
    assertFrameMatches(postFrames[i]!, fixture.expect.sentFrames[i]!);
  }
}

describe('protocol/gateway-plugins/v1 shared fixtures via PluginSession', () => {
  const allFixtures = loadAllFixtures();
  const gatewayPreHandshakeFixtures = allFixtures.filter(
    (f) => f.role === 'gateway' && f.initialized === false
  );

  it('discovers all gateway pre-handshake fixtures (12, 13, 16, 19, 20) and rejects unknown steps', async () => {
    const prefixes = gatewayPreHandshakeFixtures.map((f) => f.id.slice(0, 2));
    expect(prefixes).toEqual(expect.arrayContaining(['12', '13', '16', '19', '20']));

    await expect(
      runPreHandshakeFixture({
        id: '99-unknown-step',
        description: 'unknown step must throw',
        role: 'gateway',
        initialized: false,
        expectedPluginId: 'demo-plugin',
        steps: [{ action: 'teleport_frame', direction: 'plugin->gateway' }],
        expect: { connection: 'open', sentFrames: [] },
      })
    ).rejects.toThrow(/Unknown fixture step action: teleport_frame/);
  });

  for (const fixture of gatewayPreHandshakeFixtures) {
    it(`${fixture.id}: ${fixture.description}`, async () => {
      await runPreHandshakeFixture(fixture);
    });
  }

  const postHandshakePrefixes = ['02', '07', '08', '09'];
  for (const prefix of postHandshakePrefixes) {
    const fixture = allFixtures.find((f) => f.id.startsWith(`${prefix}-`));
    it(`${fixture?.id ?? prefix} (after real handshake): ${fixture?.description ?? ''}`, async () => {
      expect(fixture).toBeDefined();
      await runPostHandshakeFixture(fixture!);
    });
  }
});

describe('PluginSession handshake lifecycle', () => {
  it('does not send protocol.initialize on construction, omits config when absent, and deduplicates start()', async () => {
    const h = createSessionHarness({
      pluginId: 'demo-plugin',
      gatewayVersion: '4.2.0',
      availableCapabilities: ['storage.kv', 'events.topics'],
    });
    await flushAsync();
    expect(h.session.state).toBe('idle');
    expect(h.sentFrames()).toHaveLength(0);

    const p1 = h.session.start();
    const p2 = h.session.start();
    expect(p2).toBe(p1);
    expect(h.session.state).toBe('handshaking');
    await flushAsync();

    const frames = h.sentFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: PROTOCOL_METHODS.initialize,
      params: {
        apiVersion: 1,
        pluginId: 'demo-plugin',
        gatewayVersion: '4.2.0',
        capabilities: { available: ['storage.kv', 'events.topics'] },
      },
    });
    expect('config' in (frames[0]!.params as Record<string, unknown>)).toBe(false);

    h.feedFrame({
      jsonrpc: '2.0',
      id: 1,
      result: {
        apiVersion: 1,
        pluginId: 'demo-plugin',
        pluginVersion: '1.2.3',
        capabilities: {
          required: ['storage.kv', 'events.topics', 'storage.kv'],
          optional: ['events.topics', 'ui.webview'],
        },
      },
    });

    const info = await p1;
    expect(info.pluginVersion).toBe('1.2.3');
    expect(info.grantedCapabilities).toEqual(['events.topics', 'storage.kv']);
    expect(h.session.state).toBe('ready');
    expect(h.session.ready).toBe(true);
    expect(h.session.pluginVersion).toBe('1.2.3');
    expect(h.session.grantedCapabilities).toEqual(['events.topics', 'storage.kv']);

    const p3 = h.session.start();
    expect(p3).toBe(p1);
    expect(h.sentFrames()).toHaveLength(2);
    expect(h.sentFrames()[1]).toEqual({
      jsonrpc: '2.0',
      method: PROTOCOL_METHODS.initialized,
      params: { grantedCapabilities: ['events.topics', 'storage.kv'] },
    });
  });

  it('includes config in protocol.initialize when provided', async () => {
    const h = createSessionHarness({
      config: { pollIntervalSec: 30 },
    });
    void h.session.start();
    await flushAsync();
    expect(h.sentFrames()[0]).toMatchObject({
      method: PROTOCOL_METHODS.initialize,
      params: { config: { pollIntervalSec: 30 } },
    });
    h.session.close();
  });

  it('times out handshake at 10000ms with -32002, closes connection, and sends neither initialized nor cancel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = createSessionHarness();
      const settled = h.session.start().then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err })
      );

      vi.advanceTimersByTime(PROTOCOL_TIMEOUTS_MS.handshake - 1);
      await flushAsync();
      expect(h.session.closed).toBe(false);
      expect(h.session.state).toBe('handshaking');

      vi.advanceTimersByTime(1);
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.err).toBeInstanceOf(PluginRpcError);
        expect((outcome.err as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT);
      }
      expect(h.session.closed).toBe(true);
      expect(h.session.state).toBe('closed');

      const methods = h.sentFrames().map((f) => f.method);
      expect(methods).toEqual([PROTOCOL_METHODS.initialize]);
      expect(methods).not.toContain(PROTOCOL_METHODS.initialized);
      expect(methods).not.toContain(PROTOCOL_METHODS.cancel);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks apiVersion before full schema when v2 response changes field shapes', async () => {
    const h = createSessionHarness();
    const promise = h.session.start();
    await flushAsync();
    h.feedFrame({
      jsonrpc: '2.0',
      id: 1,
      result: {
        apiVersion: 2,
        newField: 'v2-shape',
      },
    });
    await expect(promise).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION,
    });
    expect(h.session.closed).toBe(true);
    expect(h.sentFrames()).toHaveLength(1);
  });

  it('rejects missing apiVersion with -32006 and disconnects', async () => {
    const h = createSessionHarness();
    const promise = h.session.start();
    await flushAsync();
    h.feedFrame({
      jsonrpc: '2.0',
      id: 1,
      result: {
        pluginId: 'demo-plugin',
        pluginVersion: '0.1.0',
        capabilities: { required: [], optional: [] },
      },
    });
    await expect(promise).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION,
    });
    expect(h.session.closed).toBe(true);
  });

  it('rejects identity mismatch with -32007, disconnects, and truncates/escapes long untrusted pluginId', async () => {
    const h = createSessionHarness({ pluginId: 'demo-plugin' });
    const promise = h.session.start();
    await flushAsync();
    const evilId = `evil\n\x1b[31m-${'x'.repeat(200)}`;
    h.feedFrame({
      jsonrpc: '2.0',
      id: 1,
      result: {
        apiVersion: 1,
        pluginId: evilId,
        pluginVersion: '0.1.0',
        capabilities: { required: [], optional: [] },
      },
    });

    const err = await promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginRpcError);
    const rpcErr = err as PluginRpcError;
    expect(rpcErr.code).toBe(PROTOCOL_ERROR_CODES.IDENTITY_MISMATCH);
    expect(rpcErr.message).not.toContain('\n');
    expect(rpcErr.message).not.toContain('\x1b');
    expect(rpcErr.message.length).toBeLessThan(160);
    expect(h.session.closed).toBe(true);
    expect(h.sentFrames()).toHaveLength(1);
  });

  it('rejects non-object and schema-invalid initialize results with -32602 and disconnects', async () => {
    for (const badResult of [null, 'not-an-object', [1, 2], { apiVersion: 1, pluginId: 'demo-plugin', pluginVersion: '' }]) {
      const h = createSessionHarness();
      const promise = h.session.start();
      await flushAsync();
      h.feedFrame({ jsonrpc: '2.0', id: 1, result: badResult });
      await expect(promise).rejects.toMatchObject({
        code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      });
      expect(h.session.closed).toBe(true);
      expect(h.sentFrames()).toHaveLength(1);
    }
  });

  it('lists all missing required capabilities in both message and data.missing with -32005', async () => {
    const h = createSessionHarness({
      availableCapabilities: ['events.topics'],
    });
    const promise = h.session.start();
    await flushAsync();
    h.feedFrame({
      jsonrpc: '2.0',
      id: 1,
      result: {
        apiVersion: 1,
        pluginId: 'demo-plugin',
        pluginVersion: '0.1.0',
        capabilities: {
          required: ['storage.kv', 'events.topics', 'schedules.manage', 'storage.kv'],
          optional: ['ui.webview'],
        },
      },
    });

    const err = await promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginRpcError);
    const rpcErr = err as PluginRpcError;
    expect(rpcErr.code).toBe(PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE);
    expect(rpcErr.data).toEqual({ missing: ['schedules.manage', 'storage.kv'] });
    expect(rpcErr.message).toContain('schedules.manage');
    expect(rpcErr.message).toContain('storage.kv');
    expect(h.session.closed).toBe(true);
    expect(h.sentFrames()).toHaveLength(1);
  });

  it('preserves plugin JSON-RPC error code during handshake and disconnects', async () => {
    const h = createSessionHarness();
    const promise = h.session.start();
    await flushAsync();
    h.feedFrame({
      jsonrpc: '2.0',
      id: 1,
      error: { code: PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION, message: 'v1 not supported' },
    });
    await expect(promise).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION,
      message: 'v1 not supported',
    });
    expect(h.session.closed).toBe(true);
    expect(h.sentFrames()).toHaveLength(1);
  });

  it('fails handshake with -32004 on mid-handshake EOF', async () => {
    const h = createSessionHarness();
    const promise = h.session.start();
    await flushAsync();
    h.stdout.end();
    await expect(promise).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
    });
    expect(h.session.closed).toBe(true);
  });

  it('converts FrameWriteError to -32603 when initialize frame exceeds maxFrameBytes and disconnects', async () => {
    const h = createSessionHarness({
      maxFrameBytes: 32,
    });
    const promise = h.session.start();
    await expect(promise).rejects.toBeInstanceOf(PluginRpcError);
    await expect(promise).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    });
    expect(h.session.closed).toBe(true);
    expect(h.sentFrames()).toHaveLength(0);
  });

  it('fails handshake and never becomes ready if protocol.initialized cannot be sent', async () => {
    // First write (protocol.initialize) stays buffered; second write (protocol.initialized) overflows maxWriteBufferBytes.
    const blockedStdin = new Writable({
      highWaterMark: 1,
      write(_chunk, _enc, _cb) {
        // Never drain so writableLength stays > maxWriteBufferBytes.
      },
    });
    const h = createSessionHarness({
      stdin: blockedStdin,
      availableCapabilities: ['events.topics', 'storage.kv'],
      maxWriteBufferBytes: 160,
    });
    const promise = h.session.start();
    await flushAsync();
    h.feedFrame({
      jsonrpc: '2.0',
      id: 1,
      result: {
        apiVersion: 1,
        pluginId: 'demo-plugin',
        pluginVersion: '0.1.0',
        capabilities: { required: ['events.topics', 'storage.kv'], optional: [] },
      },
    });
    await expect(promise).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
    });
    expect(h.session.ready).toBe(false);
    expect(h.session.closed).toBe(true);
  });

  it('returns -32001 when a follow-up request is coalesced in the same chunk as the initialize response', async () => {
    const h = createSessionHarness();
    const startPromise = h.session.start();
    await flushAsync();
    const initResponse = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        apiVersion: 1,
        pluginId: 'demo-plugin',
        pluginVersion: '0.1.0',
        capabilities: { required: ['events.topics'], optional: [] },
      },
    });
    const coalescedPing = JSON.stringify({
      jsonrpc: '2.0',
      id: 'early-1',
      method: PROTOCOL_METHODS.ping,
      params: {},
    });
    h.feedRaw(`${initResponse}\n${coalescedPing}\n`);
    await startPromise;
    await flushAsync();

    expect(h.session.ready).toBe(true);
    const frames = h.sentFrames();
    expect(frames).toHaveLength(3);
    assertFrameMatches(frames[1]!, {
      jsonrpc: '2.0',
      id: 'early-1',
      error: { code: PROTOCOL_ERROR_CODES.NOT_INITIALIZED },
    });
    expect(frames[2]).toEqual({
      jsonrpc: '2.0',
      method: PROTOCOL_METHODS.initialized,
      params: { grantedCapabilities: ['events.topics'] },
    });
  });

  it('does not emit unhandledRejection when start() fails without a caller catch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const h1 = createSessionHarness();
      void h1.session.start();
      vi.advanceTimersByTime(PROTOCOL_TIMEOUTS_MS.handshake);
      await flushAsync();

      const h2 = createSessionHarness();
      void h2.session.start();
      await flushAsync();
      h2.feedFrame({
        jsonrpc: '2.0',
        id: 1,
        result: {
          apiVersion: 1,
          pluginId: 'wrong-plugin',
          pluginVersion: '0.1.0',
          capabilities: { required: [], optional: [] },
        },
      });
      await flushAsync();
      await flushAsync();

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });
});

describe('PluginSession pre-handshake gating and dispatch', () => {
  it('rejects plugin requests before ready with -32001, keeps connection open, and allows subsequent handshake', async () => {
    const handler = vi.fn(() => ({ ok: true }));
    const h = createSessionHarness({
      availableCapabilities: ['events.topics'],
      methods: {
        'events.list': { capability: 'events.topics', handler },
      },
    });

    h.feedFrame({ jsonrpc: '2.0', id: 'pre-1', method: PROTOCOL_METHODS.ping, params: {} });
    h.feedFrame({ jsonrpc: '2.0', id: 'pre-2', method: 'events.list', params: {} });
    await flushAsync();

    expect(handler).not.toHaveBeenCalled();
    expect(h.session.closed).toBe(false);
    expect(h.sentFrames()).toEqual([
      {
        jsonrpc: '2.0',
        id: 'pre-1',
        error: { code: PROTOCOL_ERROR_CODES.NOT_INITIALIZED, message: 'session is not initialized' },
      },
      {
        jsonrpc: '2.0',
        id: 'pre-2',
        error: { code: PROTOCOL_ERROR_CODES.NOT_INITIALIZED, message: 'session is not initialized' },
      },
    ]);

    const info = await completeHandshake(h, { required: ['events.topics'] });
    expect(info.grantedCapabilities).toEqual(['events.topics']);
    expect(h.session.ready).toBe(true);

    h.feedFrame({ jsonrpc: '2.0', id: 'post-1', method: 'events.list', params: { limit: 5 } });
    await flushAsync();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(h.sentFrames().at(-1)).toEqual({
      jsonrpc: '2.0',
      id: 'post-1',
      result: { ok: true },
    });
  });

  it('rejects gateway request() and notify() before ready with -32001 without sending any frames', async () => {
    const h = createSessionHarness();
    await expect(h.session.request(PROTOCOL_METHODS.ping)).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.NOT_INITIALIZED,
    });
    expect(() => h.session.notify('events.push', { n: 1 })).toThrowError(PluginRpcError);
    try {
      h.session.notify('events.push', { n: 1 });
    } catch (err) {
      expect((err as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.NOT_INITIALIZED);
    }
    expect(h.sentFrames()).toHaveLength(0);

    // Also during handshaking before response arrives.
    const handshakePromise = h.session.start();
    await flushAsync();
    expect(h.sentFrames()).toHaveLength(1);
    await expect(h.session.request(PROTOCOL_METHODS.ping)).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.NOT_INITIALIZED,
    });
    expect(() => h.session.notify('events.push', { n: 1 })).toThrowError(PluginRpcError);
    expect(h.sentFrames()).toHaveLength(1);

    h.session.close();
    await expect(handshakePromise).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
    });
  });

  it('binds pluginId per connection even when two sessions share a method table and plugins spoof params.pluginId', async () => {
    const seen: { pluginId: string; spoofed: unknown; granted: string[]; aborted: boolean }[] = [];
    const sharedMethods: PluginSessionMethodTable = {
      'storage.get': {
        capability: 'storage.kv',
        handler: (params: Record<string, unknown>, ctx: PluginSessionRequestContext) => {
          seen.push({
            pluginId: ctx.pluginId,
            spoofed: params.pluginId,
            granted: [...ctx.grantedCapabilities].sort(),
            aborted: ctx.signal.aborted,
          });
          return { owner: ctx.pluginId };
        },
      },
    };

    const alpha = createSessionHarness({
      pluginId: 'plugin-alpha',
      availableCapabilities: ['storage.kv'],
      methods: sharedMethods,
    });
    const beta = createSessionHarness({
      pluginId: 'plugin-beta',
      availableCapabilities: ['storage.kv'],
      methods: sharedMethods,
    });

    await Promise.all([
      completeHandshake(alpha, { required: ['storage.kv'] }),
      completeHandshake(beta, { required: ['storage.kv'] }),
    ]);

    alpha.feedFrame({
      jsonrpc: '2.0',
      id: 10,
      method: 'storage.get',
      params: { pluginId: 'plugin-beta', key: 'secret' },
    });
    beta.feedFrame({
      jsonrpc: '2.0',
      id: 11,
      method: 'storage.get',
      params: { pluginId: 'plugin-alpha', key: 'secret' },
    });
    await flushAsync();

    expect(seen).toEqual([
      { pluginId: 'plugin-alpha', spoofed: 'plugin-beta', granted: ['storage.kv'], aborted: false },
      { pluginId: 'plugin-beta', spoofed: 'plugin-alpha', granted: ['storage.kv'], aborted: false },
    ]);
    expect(alpha.sentFrames().at(-1)).toEqual({
      jsonrpc: '2.0',
      id: 10,
      result: { owner: 'plugin-alpha' },
    });
    expect(beta.sentFrames().at(-1)).toEqual({
      jsonrpc: '2.0',
      id: 11,
      result: { owner: 'plugin-beta' },
    });
  });

  it('rejects ungranted capability calls with -32005 without running handler, unknown methods with -32601, and bad ping params with -32602', async () => {
    const kvHandler = vi.fn(() => ({ value: 1 }));
    const h = createSessionHarness({
      availableCapabilities: ['events.topics', 'storage.kv'],
      methods: {
        'storage.get': { capability: 'storage.kv', handler: kvHandler },
      },
    });
    // Plugin only requests events.topics, not storage.kv.
    await completeHandshake(h, { required: ['events.topics'], optional: [] });
    const baseFrames = h.sentFrames().length;

    h.feedFrame({ jsonrpc: '2.0', id: 20, method: 'storage.get', params: { key: 'k' } });
    h.feedFrame({ jsonrpc: '2.0', id: 21, method: 'other.unknown', params: {} });
    h.feedFrame({ jsonrpc: '2.0', id: 22, method: PROTOCOL_METHODS.ping, params: { payload: 123 } });
    h.feedFrame({ jsonrpc: '2.0', id: 23, method: PROTOCOL_METHODS.ping });
    await flushAsync();

    expect(kvHandler).not.toHaveBeenCalled();
    const frames = h.sentFrames().slice(baseFrames);
    expect(frames).toHaveLength(4);
    assertFrameMatches(frames[0]!, { jsonrpc: '2.0', id: 20, error: { code: PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE } });
    assertFrameMatches(frames[1]!, { jsonrpc: '2.0', id: 21, error: { code: PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND } });
    assertFrameMatches(frames[2]!, { jsonrpc: '2.0', id: 22, error: { code: PROTOCOL_ERROR_CODES.INVALID_PARAMS } });
    expect(frames[3]).toEqual({ jsonrpc: '2.0', id: 23, result: { ok: true } });
    expect(h.session.closed).toBe(false);
  });

  it('rejects invalid method table registrations at construction time', () => {
    const noop = (): null => null;

    // 1. Method name does not match METHOD_NAME_RE
    expect(() =>
      createSessionHarness({
        availableCapabilities: ['storage.kv'],
        methods: { invalid: { capability: 'storage.kv', handler: noop } },
      })
    ).toThrow(/invalid method name/i);

    // 2. Method name uses reserved protocol.* namespace
    expect(() =>
      createSessionHarness({
        availableCapabilities: ['storage.kv'],
        methods: { 'protocol.custom': { capability: 'storage.kv', handler: noop } },
      })
    ).toThrow(/reserved protocol namespace/i);

    // 3. Method requires capability not in availableCapabilities (e.g. an unavailable optional capability)
    expect(() =>
      createSessionHarness({
        availableCapabilities: ['events.topics'],
        methods: { 'ui.open': { capability: 'ui.webview', handler: noop } },
      })
    ).toThrow(/unavailable capability/i);
  });

  it('allows gateway request() and notify() after handshake and forwards stderr/close callbacks', async () => {
    const h = createSessionHarness();
    await completeHandshake(h);

    h.stderr.write('plugin boot ok\n');
    await flushAsync();
    expect(h.stderrLogs).toEqual([{ line: 'plugin boot ok', truncated: false }]);

    const pingPromise = h.session.request<{ ok: true; echo: string }>(PROTOCOL_METHODS.ping, {
      payload: 'hello',
    });
    const notifyRes = h.session.notify('events.delivered', { seq: 1 });
    expect(notifyRes.ok).toBe(true);
    await flushAsync();

    // id 1 was protocol.initialize, so first post-handshake request gets id 2.
    h.feedFrame({ jsonrpc: '2.0', id: 2, result: { ok: true, echo: 'hello' } });
    await expect(pingPromise).resolves.toEqual({ ok: true, echo: 'hello' });

    h.session.close('done');
    expect(h.closes).toHaveLength(1);
    expect(h.session.closed).toBe(true);
  });
});
