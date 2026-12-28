import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  API_VERSION,
  METHODS,
  ProtocolError,
  type PluginRunResult,
  type RequestId,
} from '../src/index.js';
import { createPluginWithHooks, type PluginClock } from '../src/plugin.js';

interface RepeatPayloadGenerator {
  readonly type: string;
  readonly id: RequestId;
  readonly method: string;
  readonly targetBytes: number;
}

interface FixtureStep {
  readonly action: string;
  readonly direction?: 'gateway->plugin' | 'plugin->gateway';
  readonly raw?: string;
  readonly generator?: RepeatPayloadGenerator;
  readonly id?: RequestId;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly reason?: string;
  readonly result?: unknown;
  readonly ms?: number;
}

interface ExpectedOutcome {
  readonly id: RequestId;
  readonly status: 'resolved' | 'rejected';
  readonly result?: unknown;
  readonly errorCode?: number;
}

interface FixtureCase {
  readonly id: string;
  readonly description: string;
  readonly role: 'gateway' | 'plugin';
  readonly initialized: boolean;
  readonly expectedPluginId: string;
  readonly pluginVersion?: string;
  readonly availableCapabilities?: readonly string[];
  readonly pluginCapabilities?: {
    readonly required: readonly string[];
    readonly optional: readonly string[];
  };
  readonly steps: readonly FixtureStep[];
  readonly expect: {
    readonly connection: 'open' | 'closed';
    readonly sentFrames: readonly Record<string, unknown>[];
    readonly outcomes?: readonly ExpectedOutcome[];
    readonly handshakeErrorCode?: number;
    readonly grantedCapabilities?: readonly string[];
  };
}

class FakeClock implements PluginClock {
  private nowMs = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { dueMs: number; cb: () => void }>();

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

const MIRRORED_GATEWAY_FIXTURE_IDS = new Set([
  '02-request-response-plugin-to-gateway',
  '03-same-id-both-directions',
  '04-out-of-order-responses',
  '05-oversized-frame',
  '06-malformed-json',
  '07-unknown-method',
  '08-unknown-notification',
  '11-timeout-late-response',
  '15-batch-request-rejected',
  '16-request-before-handshake',
  '17-half-frame-eof',
  '18-duplicate-response',
]);

const SKIPPED_GATEWAY_FIXTURES: Readonly<Record<string, string>> = {
  '12-identity-mismatch': 'gateway-only handshake check: gateway verifies pluginId mismatch (-32007)',
  '13-api-version-mismatch': 'gateway-only handshake check: gateway rejects unsupported plugin apiVersion (-32006)',
  '19-handshake-missing-required-capability': 'gateway-only handshake check: gateway enforces required capabilities (-32005)',
  '20-handshake-missing-optional-capability': 'gateway-only handshake check: gateway filters optional capabilities',
};

function findPackageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error('Could not locate sdk/typescript package.json');
    }
    dir = parent;
  }
}

async function flushTurn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function generateRepeatPayloadFrame(gen: RepeatPayloadGenerator): string {
  const base = JSON.stringify({
    jsonrpc: '2.0',
    id: gen.id,
    method: gen.method,
    params: { payload: '' },
  });
  const pad = Math.max(0, gen.targetBytes - Buffer.byteLength(base, 'utf8'));
  return JSON.stringify({
    jsonrpc: '2.0',
    id: gen.id,
    method: gen.method,
    params: { payload: 'a'.repeat(pad) },
  });
}

function flipDirection(
  direction: 'gateway->plugin' | 'plugin->gateway' | undefined
): 'gateway->plugin' | 'plugin->gateway' | undefined {
  if (direction === 'gateway->plugin') {
    return 'plugin->gateway';
  }
  if (direction === 'plugin->gateway') {
    return 'gateway->plugin';
  }
  return undefined;
}

function mirrorGatewayFixture(fc: FixtureCase): FixtureCase {
  return {
    ...fc,
    role: 'plugin',
    steps: fc.steps.map((step) => {
      const flipped = flipDirection(step.direction);
      return flipped === undefined ? step : { ...step, direction: flipped };
    }),
  };
}

function classifyFixture(fc: FixtureCase): { mode: 'run'; fixture: FixtureCase; label: string } | { mode: 'skip'; reason: string } {
  if (fc.role === 'plugin') {
    return { mode: 'run', fixture: fc, label: fc.id };
  }
  if (MIRRORED_GATEWAY_FIXTURE_IDS.has(fc.id)) {
    return { mode: 'run', fixture: mirrorGatewayFixture(fc), label: `${fc.id} (mirrored)` };
  }
  const skipReason = SKIPPED_GATEWAY_FIXTURES[fc.id];
  if (skipReason !== undefined) {
    return { mode: 'skip', reason: skipReason };
  }
  assert.fail(
    `Unclassified gateway fixture "${fc.id}": add it to MIRRORED_GATEWAY_FIXTURE_IDS or SKIPPED_GATEWAY_FIXTURES`
  );
}

function assertJsonSubset(actual: unknown, expected: unknown, label: string): void {
  if (typeof expected === 'object' && expected !== null && !Array.isArray(expected)) {
    assert.ok(
      typeof actual === 'object' && actual !== null && !Array.isArray(actual),
      `${label}: expected object, got ${String(actual)}`
    );
    const actRecord = actual as Record<string, unknown>;
    for (const [key, expVal] of Object.entries(expected as Record<string, unknown>)) {
      assert.ok(Object.hasOwn(actRecord, key), `${label}.${key}: missing in actual`);
      assertJsonSubset(actRecord[key], expVal, `${label}.${key}`);
    }
    return;
  }
  assert.deepEqual(actual, expected, label);
}

function assertSentFrames(rawOut: string, expected: readonly Record<string, unknown>[]): void {
  const lines = rawOut.length === 0 ? [] : rawOut.slice(0, -1).split('\n');
  if (rawOut.length > 0) {
    assert.ok(rawOut.endsWith('\n'), 'emitted frame output must end with LF');
  }
  assert.equal(lines.length, expected.length, `sent ${lines.length} frames, want ${expected.length}; raw=${rawOut}`);
  for (let i = 0; i < expected.length; i += 1) {
    const actualObj = JSON.parse(lines[i] ?? '') as unknown;
    assertJsonSubset(actualObj, expected[i], `sentFrames[${i}]`);
  }
}

async function runPluginFixture(fc: FixtureCase): Promise<void> {
  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => outChunks.push(chunk));

  const clock = new FakeClock();
  const queuedIds: RequestId[] = [];
  const deferredHandlers = new Map<RequestId, (value: unknown) => void>();
  const outgoingControllers = new Map<RequestId, AbortController>();
  const outcomes: ExpectedOutcome[] = [];

  const plugin = createPluginWithHooks(
    {
      input,
      output,
      id: fc.expectedPluginId,
      version: fc.pluginVersion ?? '0.1.0',
      capabilities: fc.pluginCapabilities,
      logger: () => {},
    },
    {
      clock,
      nextRequestId: () => {
        const next = queuedIds.shift();
        assert.ok(next !== undefined, `${fc.id}: no queued request id for outgoing request`);
        return next;
      },
      pingHandlerOverride: (id, params) => {
        if (params.defer === true) {
          return new Promise<unknown>((resolve) => {
            deferredHandlers.set(id, resolve);
          });
        }
        const res: Record<string, unknown> = { ok: true };
        if (typeof params.payload === 'string') {
          res.echo = params.payload;
        }
        return res;
      },
    }
  );

  let runSettled = false;
  let runResult: PluginRunResult | null = null;
  const runPromise = plugin.run().then((res) => {
    runSettled = true;
    runResult = res;
    return res;
  });

  if (fc.initialized) {
    const initReq = JSON.stringify({
      jsonrpc: '2.0',
      id: '__fixture_init__',
      method: METHODS.initialize,
      params: {
        apiVersion: API_VERSION,
        pluginId: fc.expectedPluginId,
        gatewayVersion: '4.1.1',
        capabilities: { available: fc.availableCapabilities ?? [] },
        config: {},
      },
    });
    input.write(`${initReq}\n`);
    await flushTurn();
    const initNotif = JSON.stringify({
      jsonrpc: '2.0',
      method: METHODS.initialized,
      params: { grantedCapabilities: [] },
    });
    input.write(`${initNotif}\n`);
    await plugin.ready;
    await flushTurn();
    outChunks.length = 0;
  }

  for (const step of fc.steps) {
    switch (step.action) {
      case 'receive_line':
        input.write(`${step.raw ?? ''}\n`);
        await flushTurn();
        break;
      case 'receive_chunk':
        input.write(step.raw ?? '');
        await flushTurn();
        break;
      case 'receive_generated_frame': {
        assert.ok(step.generator && step.generator.type === 'repeat_payload', `unsupported generator in ${fc.id}`);
        const line = generateRepeatPayloadFrame(step.generator);
        assert.equal(Buffer.byteLength(line, 'utf8'), step.generator.targetBytes);
        input.write(`${line}\n`);
        await flushTurn();
        break;
      }
      case 'send_request': {
        assert.ok(step.id !== undefined && step.method !== undefined, `${fc.id}: send_request requires id and method`);
        queuedIds.push(step.id);
        const controller = new AbortController();
        outgoingControllers.set(step.id, controller);
        const reqId = step.id;
        void plugin
          .request(step.method, step.params, {
            timeoutMs: step.timeoutMs,
            signal: controller.signal,
          })
          .then(
            (result) => {
              outcomes.push({ id: reqId, status: 'resolved', result });
            },
            (err: unknown) => {
              const code = err instanceof ProtocolError ? err.code : undefined;
              outcomes.push({ id: reqId, status: 'rejected', errorCode: code });
            }
          );
        await flushTurn();
        break;
      }
      case 'send_cancel': {
        assert.ok(step.id !== undefined, `${fc.id}: send_cancel requires id`);
        const controller = outgoingControllers.get(step.id);
        assert.ok(controller !== undefined, `${fc.id}: no outgoing request controller for id ${String(step.id)}`);
        if (step.reason === 'timeout') {
          controller.abort(new DOMException('Request timed out', 'TimeoutError'));
        } else {
          controller.abort(new Error(step.reason ?? 'caller_cancelled'));
        }
        await flushTurn();
        break;
      }
      case 'complete_handler': {
        assert.ok(step.id !== undefined, `${fc.id}: complete_handler requires id`);
        const resolver = deferredHandlers.get(step.id);
        assert.ok(resolver !== undefined, `${fc.id}: no deferred handler for id ${String(step.id)}`);
        deferredHandlers.delete(step.id);
        resolver(step.result);
        await flushTurn();
        break;
      }
      case 'advance_clock': {
        assert.ok(typeof step.ms === 'number', `${fc.id}: advance_clock requires numeric ms`);
        clock.advance(step.ms);
        await flushTurn();
        break;
      }
      case 'eof':
        input.end();
        await flushTurn();
        break;
      default:
        assert.fail(`unrecognized fixture step action "${step.action}" in ${fc.id}`);
    }
  }

  if (fc.expect.connection === 'closed') {
    await runPromise;
    assert.equal(runSettled, true, `${fc.id}: expected closed connection`);
    assert.ok(runResult !== null);
  } else {
    assert.equal(runSettled, false, `${fc.id}: expected connection to remain open`);
  }

  const sentRaw = Buffer.concat(outChunks).toString('utf8');
  assertSentFrames(sentRaw, fc.expect.sentFrames);

  if (fc.expect.outcomes !== undefined) {
    assert.deepEqual(outcomes, fc.expect.outcomes, `${fc.id}: outgoing request outcomes mismatch`);
  }
  if (fc.expect.grantedCapabilities !== undefined) {
    assert.deepEqual(
      [...plugin.grantedCapabilities],
      [...fc.expect.grantedCapabilities],
      `${fc.id}: grantedCapabilities mismatch`
    );
  }

  if (!runSettled) {
    input.end();
    await runPromise;
  }
}

test('shared protocol fixtures (v1 full suite)', async (t) => {
  const casesDir = path.resolve(findPackageRoot(), '..', '..', 'protocol', 'gateway-plugins', 'v1', 'cases');
  assert.ok(fs.existsSync(casesDir), `shared fixtures directory not found: ${casesDir}`);
  const entries = fs.readdirSync(casesDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();

  assert.ok(files.length > 0, `no fixture files found in ${casesDir}`);

  for (const file of files) {
    const fullPath = path.join(casesDir, file);
    const fc = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as FixtureCase;
    const plan = classifyFixture(fc);
    if (plan.mode === 'skip') {
      await t.test(fc.id, { skip: plan.reason }, () => {});
    } else {
      await t.test(plan.label, async () => {
        await runPluginFixture(plan.fixture);
      });
    }
  }
});

test('fixture runner guardrails fail on unknown step actions and unclassified gateway fixtures', async () => {
  assert.throws(
    () =>
      classifyFixture({
        id: '99-unclassified-gateway',
        description: 'test guardrail',
        role: 'gateway',
        initialized: true,
        expectedPluginId: 'demo-plugin',
        steps: [],
        expect: { connection: 'open', sentFrames: [] },
      }),
    /Unclassified gateway fixture/
  );

  await assert.rejects(
    runPluginFixture({
      id: '99-unknown-action',
      description: 'test unknown action guardrail',
      role: 'plugin',
      initialized: true,
      expectedPluginId: 'demo-plugin',
      steps: [{ action: 'future_unknown_action' }],
      expect: { connection: 'open', sentFrames: [] },
    }),
    /unrecognized fixture step action/
  );
});
