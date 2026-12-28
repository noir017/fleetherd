import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FrameWriteError,
  MAX_LOG_LINE_BYTES,
  MAX_WRITE_BUFFER_BYTES,
  createPluginFrameTransport,
  type FrameCloseEvent,
  type InboundProtocolMessage,
  type PluginFrameTransport,
  type PluginLogLine,
} from './frames.js';
import {
  MAX_FRAME_BYTES,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_METHODS,
  PingParamsSchema,
  type JsonRpcMessage,
  type RequestId,
} from './protocol.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');
const CASES_DIR = path.join(REPO_ROOT, 'protocol/gateway-plugins/v1/cases');

const flushAsync = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Harness {
  readonly stdout: PassThrough;
  readonly stdin: PassThrough;
  readonly stderr: PassThrough;
  readonly transport: PluginFrameTransport;
  readonly messages: InboundProtocolMessage[];
  readonly logs: PluginLogLine[];
  readonly closes: FrameCloseEvent[];
  readonly sentRawChunks: Buffer[];
  sentFrames(): Record<string, unknown>[];
  sentText(): string;
}

function createHarness(
  overrides: {
    stdin?: Writable;
    maxFrameBytes?: number;
    maxWriteBufferBytes?: number;
    maxLogLineBytes?: number;
    onMessage?: (msg: InboundProtocolMessage, transport: PluginFrameTransport) => void;
  } = {}
): Harness {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const messages: InboundProtocolMessage[] = [];
  const logs: PluginLogLine[] = [];
  const closes: FrameCloseEvent[] = [];
  const sentRawChunks: Buffer[] = [];

  if (!overrides.stdin) {
    stdin.on('data', (chunk: Buffer) => {
      sentRawChunks.push(Buffer.from(chunk));
    });
  }

  const transport = createPluginFrameTransport({
    stdout,
    stdin: overrides.stdin ?? stdin,
    stderr,
    maxFrameBytes: overrides.maxFrameBytes,
    maxWriteBufferBytes: overrides.maxWriteBufferBytes,
    maxLogLineBytes: overrides.maxLogLineBytes,
    onMessage: (msg) => {
      messages.push(msg);
      overrides.onMessage?.(msg, transport);
    },
    onLog: (entry) => logs.push(entry),
    onClose: (event) => closes.push(event),
  });

  return {
    stdout,
    stdin,
    stderr,
    transport,
    messages,
    logs,
    closes,
    sentRawChunks,
    sentText: () => Buffer.concat(sentRawChunks).toString('utf8'),
    sentFrames: () => {
      const text = Buffer.concat(sentRawChunks).toString('utf8');
      if (!text) return [];
      return text
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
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
  const baseBytes = Buffer.byteLength(skeleton, 'utf8');
  if (targetBytes < baseBytes) {
    throw new Error(`targetBytes ${targetBytes} is smaller than base frame ${baseBytes}`);
  }
  const pad = 'a'.repeat(targetBytes - baseBytes);
  const frame = JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: PROTOCOL_METHODS.ping,
    params: { payload: pad },
  });
  expect(Buffer.byteLength(frame, 'utf8')).toBe(targetBytes);
  return frame;
}

describe('PluginFrameTransport reading & framing', () => {
  it('produces identical messages and replies whether fed whole, byte-by-byte, or in arbitrary slices (including split UTF-8 CJK)', async () => {
    const streamPayload = Buffer.concat([
      Buffer.from('\n   \t  \r\n', 'utf8'),
      Buffer.from(
        '{"jsonrpc":"2.0","id":1,"method":"protocol.ping","params":{"payload":"你好世界🚀"}}\r\n',
        'utf8'
      ),
      Buffer.from('[{"jsonrpc":"2.0","id":2,"method":"protocol.ping"}]\n', 'utf8'),
      Buffer.from(
        '{"jsonrpc":"2.0","method":"events.notify","params":{"text":"中文多字节切分测试"}}\n',
        'utf8'
      ),
      Buffer.from('{"jsonrpc":"2.0","id":"r-3","result":{"ok":true,"note":"完成"}}\n', 'utf8'),
    ]);

    const runWithChunks = async (chunkSizes: number[] | 'whole' | 'byte') => {
      const h = createHarness();
      if (chunkSizes === 'whole') {
        h.stdout.write(streamPayload);
      } else if (chunkSizes === 'byte') {
        for (let i = 0; i < streamPayload.length; i++) {
          h.stdout.write(streamPayload.subarray(i, i + 1));
        }
      } else {
        let pos = 0;
        let idx = 0;
        while (pos < streamPayload.length) {
          const size = chunkSizes[idx % chunkSizes.length]!;
          h.stdout.write(streamPayload.subarray(pos, Math.min(pos + size, streamPayload.length)));
          pos += size;
          idx++;
        }
      }
      h.stdout.end();
      await flushAsync();
      return {
        messages: h.messages,
        sentFrames: h.sentFrames(),
        closes: h.closes.map((c) => c.reason),
      };
    };

    const whole = await runWithChunks('whole');
    const byByte = await runWithChunks('byte');
    const arbitrary = await runWithChunks([1, 2, 5, 3, 7, 11]);

    expect(whole.messages).toHaveLength(3);
    expect(whole.sentFrames).toHaveLength(1);
    expect(whole.sentFrames[0]).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST },
    });
    expect(whole.closes).toEqual(['eof']);

    expect(byByte).toEqual(whole);
    expect(arbitrary).toEqual(whole);
  });

  it('delivers multiple frames in a single chunk in order, ignoring empty/whitespace lines and tolerating CRLF', () => {
    const h = createHarness();
    h.stdout.write(
      [
        '',
        '   \t  ',
        '{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}\r',
        '{"jsonrpc":"2.0","id":2,"method":"protocol.ping","params":{"payload":"two"}}',
        '  ',
        '{"jsonrpc":"2.0","method":"protocol.exit"}\r',
        '',
      ].join('\n')
    );

    expect(h.messages.map((m) => m.kind)).toEqual(['request', 'request', 'notification']);
    expect(h.messages[0]).toMatchObject({ kind: 'request', message: { id: 1 } });
    expect(h.messages[1]).toMatchObject({
      kind: 'request',
      message: { id: 2, params: { payload: 'two' } },
    });
    expect(h.messages[2]).toMatchObject({
      kind: 'notification',
      message: { method: 'protocol.exit' },
    });
    expect(h.transport.closed).toBe(false);
  });

  it('accepts an exact 1,048,576-byte frame with LF or split CRLF and disconnects immediately on 1,048,577 bytes with no reply', () => {
    const exactFrame = makeExactByteFrame(MAX_FRAME_BYTES, 10);

    const hLf = createHarness();
    hLf.stdout.write(`${exactFrame}\n`);
    expect(hLf.transport.closed).toBe(false);
    expect(hLf.messages).toHaveLength(1);
    expect(hLf.messages[0]).toMatchObject({ kind: 'request', message: { id: 10 } });

    const hCrlf = createHarness();
    hCrlf.stdout.write(Buffer.from(exactFrame, 'utf8'));
    hCrlf.stdout.write(Buffer.from('\r', 'utf8'));
    expect(hCrlf.transport.closed).toBe(false);
    hCrlf.stdout.write(Buffer.from('\n', 'utf8'));
    expect(hCrlf.transport.closed).toBe(false);
    expect(hCrlf.messages).toHaveLength(1);

    const hOver = createHarness();
    const overFrame = makeExactByteFrame(MAX_FRAME_BYTES + 1, 11);
    hOver.stdout.write(`${overFrame}\n{"jsonrpc":"2.0","id":12,"method":"protocol.ping"}\n`);
    expect(hOver.transport.closed).toBe(true);
    expect(hOver.messages).toEqual([]);
    expect(hOver.sentFrames()).toEqual([]);
    expect(hOver.closes).toHaveLength(1);
    expect(hOver.closes[0]?.reason).toBe('frame_too_large');
  });

  it('disconnects immediately without waiting for newline when unbounded input exceeds MAX_FRAME_BYTES and bounds read buffer', () => {
    const h = createHarness();
    const chunk = Buffer.alloc(64 * 1024, 0x61); // 'a' without newline
    let maxObservedReadBytes = 0;

    for (let i = 0; i < 32; i++) {
      h.stdout.write(chunk);
      maxObservedReadBytes = Math.max(maxObservedReadBytes, h.transport.bufferedReadBytes);
    }

    expect(h.transport.closed).toBe(true);
    expect(h.closes).toHaveLength(1);
    expect(h.closes[0]?.reason).toBe('frame_too_large');
    expect(h.sentFrames()).toEqual([]);
    expect(maxObservedReadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES + 1);
    expect(h.transport.bufferedReadBytes).toBe(0);
  });

  it('replies -32700 and closes on malformed JSON, invalid UTF-8, or UTF-8 BOM, dropping trailing frames in the same chunk', () => {
    const cases: { name: string; payload: Buffer }[] = [
      {
        name: 'malformed JSON',
        payload: Buffer.from(
          '{not valid json\n{"jsonrpc":"2.0","id":99,"method":"protocol.ping"}\n',
          'utf8'
        ),
      },
      {
        name: 'invalid UTF-8 bytes',
        payload: Buffer.concat([
          Buffer.from([0x22, 0xff, 0x22, 0x0a]),
          Buffer.from('{"jsonrpc":"2.0","id":99,"method":"protocol.ping"}\n', 'utf8'),
        ]),
      },
      {
        name: 'UTF-8 BOM before JSON',
        payload: Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from('{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}\n', 'utf8'),
          Buffer.from('{"jsonrpc":"2.0","id":99,"method":"protocol.ping"}\n', 'utf8'),
        ]),
      },
      {
        name: 'UTF-8 BOM alone on a line',
        payload: Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf, 0x0a]),
          Buffer.from('{"jsonrpc":"2.0","id":99,"method":"protocol.ping"}\n', 'utf8'),
        ]),
      },
    ];

    for (const c of cases) {
      const h = createHarness();
      h.stdout.write(c.payload);
      expect(h.transport.closed, c.name).toBe(true);
      expect(h.messages, c.name).toEqual([]);
      expect(h.closes, c.name).toHaveLength(1);
      expect(h.closes[0]?.reason, c.name).toBe('parse_error');
      expect(h.sentFrames(), c.name).toEqual([
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: PROTOCOL_ERROR_CODES.PARSE_ERROR,
            message: expect.any(String),
          },
        },
      ]);
    }
  });

  it('does not deliver remaining frames in the same chunk after caller closes in onMessage', () => {
    const h = createHarness({
      onMessage: (_msg, transport) => {
        transport.close('stop after first');
      },
    });
    h.stdout.write(
      '{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}\n' +
        '{"jsonrpc":"2.0","id":2,"method":"protocol.ping"}\n'
    );

    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toMatchObject({ kind: 'request', message: { id: 1 } });
    expect(h.closes).toHaveLength(1);
    expect(h.closes[0]?.reason).toBe('closed');
  });

  it('replies -32600 and stays open for batch arrays, unknown top-level fields, and invalid request IDs', () => {
    const h = createHarness();
    h.stdout.write(
      [
        '[{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}]',
        '{"jsonrpc":"2.0","id":7,"method":"protocol.ping","extraTop":true}',
        '{"jsonrpc":"2.0","id":-1,"method":"protocol.ping"}',
        '{"jsonrpc":"2.0","id":1.5,"method":"protocol.ping"}',
        '{"jsonrpc":"2.0","id":"","method":"protocol.ping"}',
        '{"jsonrpc":"2.0","id":null,"method":"protocol.ping"}',
        '{"jsonrpc":"2.0","id":42,"method":"protocol.ping"}',
        '',
      ].join('\n')
    );

    expect(h.transport.closed).toBe(false);
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toMatchObject({ kind: 'request', message: { id: 42 } });

    const sent = h.sentFrames();
    expect(sent).toHaveLength(6);
    expect(sent[0]).toMatchObject({ id: null, error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST } });
    expect(sent[1]).toMatchObject({ id: 7, error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST } });
    expect(sent[2]).toMatchObject({ id: null, error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST } });
    expect(sent[3]).toMatchObject({ id: null, error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST } });
    expect(sent[4]).toMatchObject({ id: null, error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST } });
    expect(sent[5]).toMatchObject({ id: null, error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST } });
  });

  it('distinguishes half-frame EOF from clean EOF and discards partial bytes without delivering or replying', async () => {
    const clean = createHarness();
    clean.stdout.write('{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}\n');
    clean.stdout.end();
    await flushAsync();
    expect(clean.messages).toHaveLength(1);
    expect(clean.closes).toHaveLength(1);
    expect(clean.closes[0]?.reason).toBe('eof');

    const truncated = createHarness();
    truncated.stdout.write('{"jsonrpc":"2.0","id":2,"method":"protocol.pi');
    truncated.stdout.end();
    await flushAsync();
    expect(truncated.messages).toEqual([]);
    expect(truncated.sentFrames()).toEqual([]);
    expect(truncated.closes).toHaveLength(1);
    expect(truncated.closes[0]?.reason).toBe('truncated_frame');
    expect(truncated.closes[0]?.reason).not.toBe(clean.closes[0]?.reason);
  });
});

describe('PluginFrameTransport writing, backpressure & close safety', () => {
  it('writes single complete LF-terminated frames and rejects oversized outbound frames without sending any bytes or closing', () => {
    const h = createHarness();

    const oversized: JsonRpcMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: PROTOCOL_METHODS.ping,
      params: { payload: 'x'.repeat(MAX_FRAME_BYTES) },
    };
    const rejected = h.transport.send(oversized);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error).toBeInstanceOf(FrameWriteError);
      expect(rejected.error.code).toBe('frame_too_large');
    }
    expect(h.sentRawChunks).toEqual([]);
    expect(h.transport.closed).toBe(false);

    const valid: JsonRpcMessage = {
      jsonrpc: '2.0',
      id: 2,
      method: PROTOCOL_METHODS.ping,
      params: { payload: 'ok' },
    };
    const okRes = h.transport.send(valid);
    expect(okRes).toEqual({ ok: true });
    const raw = h.sentText();
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.endsWith('\r\n')).toBe(false);
    expect(h.sentFrames()).toEqual([valid]);
  });

  it('bounds the write buffer when peer stops reading, disconnects with write_buffer_overflow, and never silently drops frames', () => {
    const blockedChunks: Buffer[] = [];
    const blockedStdin = new Writable({
      highWaterMark: 1024,
      write(chunk: Buffer, _enc, _cb) {
        blockedChunks.push(Buffer.from(chunk));
        // Intentionally never call _cb to simulate a stalled peer that never reads stdin.
      },
    });

    const maxWriteBufferBytes = 4096;
    const h = createHarness({ stdin: blockedStdin, maxWriteBufferBytes });
    const msg: JsonRpcMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: PROTOCOL_METHODS.ping,
      params: { payload: 'p'.repeat(900) },
    };

    let peakWriteBytes = 0;
    let failure: FrameWriteError | undefined;
    let acceptedCount = 0;

    for (let i = 0; i < 20; i++) {
      const res = h.transport.send(msg);
      peakWriteBytes = Math.max(peakWriteBytes, h.transport.bufferedWriteBytes);
      if (res.ok) {
        acceptedCount++;
      } else {
        failure = res.error;
        break;
      }
    }

    expect(MAX_WRITE_BUFFER_BYTES).toBeGreaterThan(0);
    expect(acceptedCount).toBeGreaterThan(0);
    expect(peakWriteBytes).toBeLessThanOrEqual(maxWriteBufferBytes);
    expect(failure?.code).toBe('write_buffer_overflow');
    expect(h.transport.closed).toBe(true);
    expect(h.closes).toHaveLength(1);
    expect(h.closes[0]?.reason).toBe('write_buffer_overflow');
    expect(h.transport.bufferedWriteBytes).toBeLessThanOrEqual(maxWriteBufferBytes);
  });

  it('flushes queued frames in order once stdin drains', () => {
    const callbacks: Array<() => void> = [];
    const written: string[] = [];
    const slowStdin = new Writable({
      highWaterMark: 64,
      write(chunk: Buffer, _enc, cb) {
        written.push(chunk.toString('utf8'));
        callbacks.push(cb);
      },
    });

    const h = createHarness({ stdin: slowStdin, maxWriteBufferBytes: 4096 });
    const f1: JsonRpcMessage = { jsonrpc: '2.0', id: 1, method: PROTOCOL_METHODS.ping, params: { payload: 'a'.repeat(80) } };
    const f2: JsonRpcMessage = { jsonrpc: '2.0', id: 2, method: PROTOCOL_METHODS.ping, params: { payload: 'b'.repeat(80) } };
    const f3: JsonRpcMessage = { jsonrpc: '2.0', id: 3, method: PROTOCOL_METHODS.ping, params: { payload: 'c'.repeat(80) } };

    expect(h.transport.send(f1)).toEqual({ ok: true });
    expect(h.transport.send(f2)).toEqual({ ok: true });
    expect(h.transport.send(f3)).toEqual({ ok: true });
    expect(h.transport.bufferedWriteBytes).toBeGreaterThan(0);

    while (callbacks.length > 0) {
      const cb = callbacks.shift()!;
      cb();
    }

    expect(h.transport.closed).toBe(false);
    expect(h.transport.bufferedWriteBytes).toBe(0);
    expect(written.map((s) => JSON.parse(s.trim()))).toEqual([f1, f2, f3]);
  });

  it('fires onClose only once, returns deterministic errors after close, and survives peer EPIPE without throwing', async () => {
    const h = createHarness();
    h.transport.close('first close');
    h.transport.close('second close');
    h.stdout.end();
    await flushAsync();

    expect(h.closes).toHaveLength(1);
    expect(h.closes[0]?.reason).toBe('closed');

    const afterClose = h.transport.send({ jsonrpc: '2.0', id: 1, method: PROTOCOL_METHODS.ping });
    expect(afterClose.ok).toBe(false);
    if (!afterClose.ok) {
      expect(afterClose.error.code).toBe('connection_closed');
    }

    // Simulate peer closing stdin and triggering EPIPE.
    const epipeStdin = new Writable({
      write(_chunk, _enc, cb) {
        const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        cb(err);
      },
    });
    const hPipe = createHarness({ stdin: epipeStdin });
    expect(() =>
      hPipe.transport.send({ jsonrpc: '2.0', id: 1, method: PROTOCOL_METHODS.ping })
    ).not.toThrow();
    await flushAsync();

    expect(hPipe.transport.closed).toBe(true);
    expect(hPipe.closes).toHaveLength(1);
    expect(hPipe.closes[0]?.reason).toBe('write_error');

    // Late error emitted on already-closed stdin must not escape as uncaught exception.
    expect(() =>
      epipeStdin.emit('error', Object.assign(new Error('late EPIPE'), { code: 'EPIPE' }))
    ).not.toThrow();

    const postPipe = hPipe.transport.send({ jsonrpc: '2.0', id: 2, method: PROTOCOL_METHODS.ping });
    expect(postPipe.ok).toBe(false);
    if (!postPipe.ok) {
      expect(postPipe.error.code).toBe('connection_closed');
    }
  });
});

describe('PluginFrameTransport stderr log separation', () => {
  it('treats valid JSON-RPC on stderr strictly as logs and never as protocol messages', () => {
    const h = createHarness();
    h.stderr.write('{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}\n');
    h.stderr.write('plain diagnostic line\r\n');

    expect(h.messages).toEqual([]);
    expect(h.sentFrames()).toEqual([]);
    expect(h.transport.closed).toBe(false);
    expect(h.logs).toEqual([
      { line: '{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}', truncated: false },
      { line: 'plain diagnostic line', truncated: false },
    ]);
  });

  it('truncates oversized stderr lines, bounds unterminated stderr buffer, and keeps protocol traffic unaffected', () => {
    const maxLogLineBytes = 64;
    const h = createHarness({ maxLogLineBytes });

    let maxObservedLogBytes = 0;
    const chunk = Buffer.alloc(1024, 0x7a); // 'z' without newline
    for (let i = 0; i < 16; i++) {
      h.stderr.write(chunk);
      maxObservedLogBytes = Math.max(maxObservedLogBytes, h.transport.bufferedLogBytes);
    }

    expect(MAX_LOG_LINE_BYTES).toBeGreaterThan(0);
    expect(maxObservedLogBytes).toBeLessThanOrEqual(maxLogLineBytes);

    // Protocol traffic on stdout/stdin continues normally while stderr has an unterminated flood.
    h.stdout.write('{"jsonrpc":"2.0","id":5,"method":"protocol.ping"}\n');
    expect(h.messages).toHaveLength(1);
    expect(h.transport.send({ jsonrpc: '2.0', id: 5, result: { ok: true } })).toEqual({ ok: true });

    // Terminating the oversized stderr line delivers it marked as truncated, followed by a normal line.
    h.stderr.write('\nafter-flood\n');
    expect(h.logs).toEqual([
      { line: 'z'.repeat(maxLogLineBytes), truncated: true },
      { line: 'after-flood', truncated: false },
    ]);
    expect(h.transport.bufferedLogBytes).toBe(0);
    expect(h.transport.closed).toBe(false);
  });
});

interface SharedFixtureCase {
  id: string;
  description: string;
  steps: Array<
    | { action: 'receive_line'; raw: string }
    | {
        action: 'receive_generated_frame';
        generator: { type: 'repeat_payload'; id: RequestId; method: string; targetBytes: number };
      }
  >;
  expect: {
    connection: 'open' | 'closed';
    sentFrames: Record<string, unknown>[];
  };
}

describe('protocol/gateway-plugins/v1 shared fixtures via PluginFrameTransport', () => {
  const fixtureFiles = [
    '05-oversized-frame.json',
    '06-malformed-json.json',
    '14-empty-lines-and-crlf.json',
    '15-batch-request-rejected.json',
  ];

  for (const file of fixtureFiles) {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(CASES_DIR, file), 'utf8')
    ) as SharedFixtureCase;

    it(`${fixture.id}: ${fixture.description}`, () => {
      const h = createHarness({
        onMessage: (msg, transport) => {
          if (msg.kind === 'request' && msg.message.method === PROTOCOL_METHODS.ping) {
            const parsed = PingParamsSchema.safeParse(msg.message.params ?? {});
            const result =
              parsed.success && parsed.data.payload !== undefined
                ? { ok: true, echo: parsed.data.payload }
                : { ok: true };
            transport.send({ jsonrpc: '2.0', id: msg.message.id, result });
          }
        },
      });

      for (const step of fixture.steps) {
        if (step.action === 'receive_line') {
          h.stdout.write(`${step.raw}\n`);
        } else if (step.action === 'receive_generated_frame') {
          const frame = makeExactByteFrame(step.generator.targetBytes, step.generator.id);
          h.stdout.write(`${frame}\n`);
        }
      }

      const expectedClosed = fixture.expect.connection === 'closed';
      expect(h.transport.closed).toBe(expectedClosed);

      const actualFrames = h.sentFrames();
      expect(actualFrames).toHaveLength(fixture.expect.sentFrames.length);
      for (let i = 0; i < fixture.expect.sentFrames.length; i++) {
        const expected = fixture.expect.sentFrames[i]!;
        const actual = actualFrames[i]!;
        for (const [key, val] of Object.entries(expected)) {
          if (key === 'error' && typeof val === 'object' && val !== null) {
            expect(actual.error).toMatchObject(val as Record<string, unknown>);
          } else {
            expect(actual[key]).toEqual(val);
          }
        }
      }
    });
  }
});

describe('request ID numeric representations from raw JSON frames', () => {
  const cases: ReadonlyArray<{ rawId: string; accept: boolean; wantWireId: string }> = [
    { rawId: '1', accept: true, wantWireId: '1' },
    { rawId: '0', accept: true, wantWireId: '0' },
    { rawId: '"1"', accept: true, wantWireId: '"1"' },
    { rawId: '9007199254740991', accept: true, wantWireId: '9007199254740991' },
    { rawId: '1.0', accept: true, wantWireId: '1' },
    { rawId: '1e0', accept: true, wantWireId: '1' },
    { rawId: '1E0', accept: true, wantWireId: '1' },
    { rawId: '10e-1', accept: true, wantWireId: '1' },
    { rawId: '0.0', accept: true, wantWireId: '0' },
    { rawId: '-0', accept: true, wantWireId: '0' },
    { rawId: '1e15', accept: true, wantWireId: '1000000000000000' },
    { rawId: '9007199254740991.0', accept: true, wantWireId: '9007199254740991' },
    { rawId: '9007199254740991.4', accept: true, wantWireId: '9007199254740991' },
    { rawId: '1.5', accept: false, wantWireId: 'null' },
    { rawId: '-1', accept: false, wantWireId: 'null' },
    { rawId: '9007199254740992', accept: false, wantWireId: 'null' },
    { rawId: '9007199254740993', accept: false, wantWireId: 'null' },
    { rawId: '1e400', accept: false, wantWireId: 'null' },
  ];

  for (const tc of cases) {
    it(`${tc.accept ? 'accepts' : 'rejects'} raw id ${tc.rawId} -> wire id ${tc.wantWireId}`, () => {
      const h = createHarness({
        onMessage: (msg, transport) => {
          if (msg.kind === 'request') {
            transport.send({ jsonrpc: '2.0', id: msg.message.id, result: { ok: true } });
          }
        },
      });

      if (tc.accept) {
        h.stdout.write(`{"jsonrpc":"2.0","id":${tc.rawId},"method":"protocol.ping"}\n`);
        h.stdout.write(`{"jsonrpc":"2.0","id":${tc.rawId},"method":"bad"}\n`);
        expect(h.transport.closed).toBe(false);
        expect(h.messages).toHaveLength(1);
        expect(h.messages[0]?.kind).toBe('request');
        const lines = h.sentText().trimEnd().split('\n');
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain(`"id":${tc.wantWireId},`);
        expect(lines[1]).toContain(`"id":${tc.wantWireId},`);
        expect(lines[1]).toContain(`"code":${PROTOCOL_ERROR_CODES.INVALID_REQUEST}`);
      } else {
        h.stdout.write(`{"jsonrpc":"2.0","id":${tc.rawId},"method":"protocol.ping"}\n`);
        h.stdout.write('{"jsonrpc":"2.0","id":42,"method":"protocol.ping"}\n');
        expect(h.transport.closed).toBe(false);
        expect(h.messages).toHaveLength(1);
        expect(h.messages[0]?.kind).toBe('request');
        const lines = h.sentText().trimEnd().split('\n');
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain('"id":null,');
        expect(lines[0]).toContain(`"code":${PROTOCOL_ERROR_CODES.INVALID_REQUEST}`);
        expect(lines[1]).toContain('"id":42,');
      }
    });
  }
});
