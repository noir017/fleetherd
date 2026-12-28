import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FrameTransport,
  METHODS,
  type ClassifiedMessage,
  type CloseEvent,
} from '../src/index.js';

interface RepeatPayloadGenerator {
  readonly type: string;
  readonly id: string | number;
  readonly method: string;
  readonly targetBytes: number;
}

interface FixtureStep {
  readonly action: string;
  readonly direction?: string;
  readonly raw?: string;
  readonly generator?: RepeatPayloadGenerator;
}

interface FixtureCase {
  readonly id: string;
  readonly description: string;
  readonly role: 'gateway' | 'plugin';
  readonly steps: readonly FixtureStep[];
  readonly expect: {
    readonly connection: 'open' | 'closed';
    readonly sentFrames: readonly Record<string, unknown>[];
  };
}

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
  assert.equal(lines.length, expected.length, `sent ${lines.length} frames, want ${expected.length}`);
  for (let i = 0; i < expected.length; i += 1) {
    const actualObj = JSON.parse(lines[i] ?? '') as unknown;
    assertJsonSubset(actualObj, expected[i], `sentFrames[${i}]`);
  }
}

const ACTIVE_FIXTURE_IDS = new Set([
  '05-oversized-frame',
  '06-malformed-json',
  '14-empty-lines-and-crlf',
  '15-batch-request-rejected',
  '17-half-frame-eof',
]);

async function runFramingFixture(fc: FixtureCase): Promise<void> {
  const inputChunks: Buffer[] = [];
  for (const step of fc.steps) {
    switch (step.action) {
      case 'receive_line':
        inputChunks.push(Buffer.from(`${step.raw ?? ''}\n`, 'utf8'));
        break;
      case 'receive_chunk':
        inputChunks.push(Buffer.from(step.raw ?? '', 'utf8'));
        break;
      case 'receive_generated_frame': {
        assert.ok(step.generator && step.generator.type === 'repeat_payload', `unsupported generator in ${fc.id}`);
        const line = generateRepeatPayloadFrame(step.generator);
        inputChunks.push(Buffer.from(`${line}\n`, 'utf8'));
        break;
      }
      case 'send_request':
      case 'eof':
        // Handled by session layer in A08-2; case 17 verifies half-frame discard and close here.
        break;
      default:
        assert.fail(`unexpected step action "${step.action}" in ${fc.id}`);
    }
  }

  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => outChunks.push(chunk));

  const messages: ClassifiedMessage[] = [];
  let closeEvent: CloseEvent | null = null;

  const done = new Promise<void>((resolve) => {
    const transport = new FrameTransport(input, output, {
      onMessage: (msg) => {
        messages.push(msg);
        if (fc.id === '14-empty-lines-and-crlf' && msg.kind === 'request' && msg.message.method === METHODS.ping) {
          const payload = msg.message.params?.payload;
          const result = typeof payload === 'string' ? { ok: true, echo: payload } : { ok: true };
          const writeRes = transport.write({ jsonrpc: '2.0', id: msg.message.id, result });
          assert.equal(writeRes.ok, true);
        }
      },
      onClose: (event) => {
        closeEvent = event;
        resolve();
      },
    });
  });

  for (const chunk of inputChunks) {
    input.write(chunk);
  }
  input.end();
  await done;

  const sentRaw = Buffer.concat(outChunks).toString('utf8');
  assert.ok(closeEvent !== null, `${fc.id}: expected close event`);
  const terminal: CloseEvent = closeEvent;

  switch (fc.id) {
    case '05-oversized-frame':
      assert.equal(terminal.reason, 'frame_too_large');
      assertSentFrames(sentRaw, fc.expect.sentFrames);
      break;
    case '06-malformed-json':
      assert.equal(terminal.reason, 'parse_error');
      assertSentFrames(sentRaw, fc.expect.sentFrames);
      break;
    case '14-empty-lines-and-crlf':
      assert.equal(terminal.reason, 'eof');
      assert.equal(messages.length, 1);
      assertSentFrames(sentRaw, fc.expect.sentFrames);
      break;
    case '15-batch-request-rejected':
      assert.equal(terminal.reason, 'eof');
      assert.equal(messages.length, 0);
      assertSentFrames(sentRaw, fc.expect.sentFrames);
      break;
    case '17-half-frame-eof':
      assert.equal(terminal.reason, 'incomplete_frame');
      assert.equal(messages.length, 0);
      assert.equal(sentRaw, '');
      break;
    default:
      assert.fail(`unhandled active fixture ${fc.id}`);
  }
}

test('shared protocol fixtures (A08-1 framing subset)', async (t) => {
  const casesDir = path.resolve(findPackageRoot(), '..', '..', 'protocol', 'gateway-plugins', 'v1', 'cases');
  const entries = fs.readdirSync(casesDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();

  assert.ok(files.length > 0, `no fixture files found in ${casesDir}`);

  const seenActive = new Set<string>();
  for (const file of files) {
    const fullPath = path.join(casesDir, file);
    const fc = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as FixtureCase;

    if (!ACTIVE_FIXTURE_IDS.has(fc.id)) {
      t.diagnostic(`deferred to A08-2: ${fc.id} (${fc.description})`);
      continue;
    }

    seenActive.add(fc.id);
    await t.test(fc.id, async () => {
      await runFramingFixture(fc);
    });
  }

  for (const id of ACTIVE_FIXTURE_IDS) {
    assert.ok(seenActive.has(id), `required A08-1 fixture "${id}" was not found in ${casesDir}`);
  }
});
