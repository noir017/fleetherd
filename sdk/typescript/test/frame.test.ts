import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ERROR_CODES,
  FrameTransport,
  FrameWriter,
  MAX_FRAME_BYTES,
  type ClassifiedMessage,
  type CloseEvent,
} from '../src/index.js';

function collectLines(raw: string): Record<string, unknown>[] {
  if (raw.length === 0) {
    return [];
  }
  assert.ok(raw.endsWith('\n'), 'written output must end with LF');
  return raw
    .slice(0, -1)
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function runWithChunks(
  chunks: readonly Buffer[],
  options?: { maxFrameBytes?: number; closeOnFirstMessage?: boolean }
): Promise<{ messages: ClassifiedMessage[]; closeEvents: CloseEvent[]; sentRaw: string }> {
  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => outChunks.push(chunk));

  const messages: ClassifiedMessage[] = [];
  const closeEvents: CloseEvent[] = [];

  const done = new Promise<void>((resolve) => {
    const transport = new FrameTransport(input, output, {
      maxFrameBytes: options?.maxFrameBytes,
      onMessage: (msg) => {
        messages.push(msg);
        if (options?.closeOnFirstMessage) {
          transport.close();
        }
      },
      onClose: (event) => {
        closeEvents.push(event);
        resolve();
      },
    });
  });

  for (const chunk of chunks) {
    input.write(chunk);
  }
  input.end();

  await done;
  return {
    messages,
    closeEvents,
    sentRaw: Buffer.concat(outChunks).toString('utf8'),
  };
}

test('chunking invariance: whole, byte-by-byte, and mid-UTF8 splits yield identical results', async () => {
  const payload = [
    '{"jsonrpc":"2.0","id":1,"method":"protocol.ping","params":{"text":"你好世界"}}',
    '[{"jsonrpc":"2.0","id":2,"method":"protocol.ping"}]',
    '{"jsonrpc":"2.0","id":"1","method":"protocol.ping","params":{"u":"a\u2028b\u2029c"}}\r',
    '{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"not init","extra":true}}',
    '',
  ].join('\n');
  const fullBuf = Buffer.from(payload, 'utf8');

  const whole = await runWithChunks([fullBuf]);
  const byteByByte = await runWithChunks([...fullBuf].map((b) => Buffer.from([b])));

  // Split right inside a 3-byte Chinese character and between CR and LF.
  const splitPoints = [fullBuf.indexOf(0xe4) + 1, fullBuf.indexOf(0x0d) + 1];
  const awkward: Buffer[] = [];
  let prev = 0;
  for (const idx of splitPoints) {
    awkward.push(fullBuf.subarray(prev, idx));
    prev = idx;
  }
  awkward.push(fullBuf.subarray(prev));
  const splitRun = await runWithChunks(awkward);

  for (const run of [whole, byteByByte, splitRun]) {
    assert.equal(run.closeEvents.length, 1);
    assert.equal(run.closeEvents[0]?.reason, 'eof');
    assert.equal(run.messages.length, 3);
    assert.equal(run.messages[0]?.kind, 'request');
    assert.strictEqual(run.messages[0]?.message.id, 1);
    assert.equal(run.messages[1]?.kind, 'request');
    assert.strictEqual(run.messages[1]?.message.id, '1');
    assert.deepEqual(run.messages[1]?.message.params, { u: 'a\u2028b\u2029c' });
    assert.equal(run.messages[2]?.kind, 'error');
    assert.strictEqual(run.messages[2]?.message.id, null);

    // Only the batch array triggers a -32600 reply; the valid error response (id: null) never triggers a reply.
    const sent = collectLines(run.sentRaw);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.id, null);
    assert.equal((sent[0]?.error as Record<string, unknown>).code, ERROR_CODES.INVALID_REQUEST);
  }
});

test('exact MAX_FRAME_BYTES frame succeeds with LF, CRLF, and split CR/LF; +1 byte disconnects immediately', async () => {
  const prefix = '{"jsonrpc":"2.0","id":1,"method":"protocol.ping","params":{"payload":"';
  const suffix = '"}}';
  const exactLine = prefix + 'a'.repeat(MAX_FRAME_BYTES - prefix.length - suffix.length) + suffix;
  assert.equal(Buffer.byteLength(exactLine, 'utf8'), MAX_FRAME_BYTES);

  // LF
  const lfRun = await runWithChunks([Buffer.from(`${exactLine}\n`, 'utf8')]);
  assert.equal(lfRun.closeEvents[0]?.reason, 'eof');
  assert.equal(lfRun.messages.length, 1);

  // CRLF
  const crlfRun = await runWithChunks([Buffer.from(`${exactLine}\r\n`, 'utf8')]);
  assert.equal(crlfRun.closeEvents[0]?.reason, 'eof');
  assert.equal(crlfRun.messages.length, 1);

  // Split CR and LF across chunks
  const splitCrlfRun = await runWithChunks([
    Buffer.from(`${exactLine}\r`, 'utf8'),
    Buffer.from('\n', 'utf8'),
  ]);
  assert.equal(splitCrlfRun.closeEvents[0]?.reason, 'eof');
  assert.equal(splitCrlfRun.messages.length, 1);

  // MAX_FRAME_BYTES + 1 without any newline disconnects immediately with no response and stops buffering.
  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks: Buffer[] = [];
  output.on('data', (c: Buffer) => outChunks.push(c));
  const closeEvents: CloseEvent[] = [];
  const messages: ClassifiedMessage[] = [];

  new FrameTransport(input, output, {
    onMessage: (m) => messages.push(m),
    onClose: (e) => closeEvents.push(e),
  });

  // Feed 64 KiB chunks with no newline; must disconnect as soon as 1 MiB + 1 byte is reached.
  const chunk = Buffer.alloc(65_536, 0x61);
  for (let i = 0; i < 20; i += 1) {
    input.write(chunk);
  }
  assert.equal(closeEvents.length, 1);
  assert.equal(closeEvents[0]?.reason, 'frame_too_large');
  assert.equal(messages.length, 0);
  assert.equal(Buffer.concat(outChunks).length, 0);
});

test('malformed JSON, invalid UTF-8, and UTF-8 BOM reply -32700 then close and suppress trailing frames', async () => {
  const trailingValid = Buffer.from('{"jsonrpc":"2.0","id":99,"method":"protocol.ping"}\n', 'utf8');
  const badInputs: Array<{ name: string; buf: Buffer }> = [
    { name: 'malformed JSON', buf: Buffer.concat([Buffer.from('{bad\n', 'utf8'), trailingValid]) },
    {
      name: 'invalid UTF-8',
      buf: Buffer.concat([
        Buffer.from('{"jsonrpc":"2.0","id":1,"method":"protocol.ping","params":{"payload":"', 'utf8'),
        Buffer.from([0xff, 0xfe]),
        Buffer.from('"}}\n', 'utf8'),
        trailingValid,
      ]),
    },
    { name: 'UTF-8 BOM + JSON', buf: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}\n', 'utf8'), trailingValid]) },
    { name: 'UTF-8 BOM only', buf: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0x0a]), trailingValid]) },
  ];

  for (const tc of badInputs) {
    const run = await runWithChunks([tc.buf]);
    assert.equal(run.closeEvents.length, 1, tc.name);
    assert.equal(run.closeEvents[0]?.reason, 'parse_error', tc.name);
    assert.equal(run.messages.length, 0, `${tc.name}: trailing frame must not be delivered`);
    const sent = collectLines(run.sentRaw);
    assert.equal(sent.length, 1, tc.name);
    assert.strictEqual(sent[0]?.id, null, tc.name);
    assert.equal((sent[0]?.error as Record<string, unknown>).code, ERROR_CODES.PARSE_ERROR, tc.name);
  }
});

test('invalid envelopes reply -32600 with echoed valid id or null and keep connection open', async () => {
  const lines = [
    'null',
    '123',
    '"hello"',
    '{"jsonrpc":"2.0","id":5,"method":"protocol.ping","extra":true}',
    '{"jsonrpc":"2.0","id":"abc","method":"ping"}',
    '{"jsonrpc":"2.0","id":-1,"method":"protocol.ping"}',
    '{"jsonrpc":"2.0","id":6,"method":"protocol.ping","params":[1,2]}',
    '{"Jsonrpc":"2.0","id":7,"method":"protocol.ping"}',
    '{"jsonrpc":"2.0","id":8,"method":"protocol.ping"}',
  ];
  const run = await runWithChunks([Buffer.from(`${lines.join('\n')}\n`, 'utf8')]);
  assert.equal(run.closeEvents.length, 1);
  assert.equal(run.closeEvents[0]?.reason, 'eof');
  assert.equal(run.messages.length, 1);
  assert.equal(run.messages[0]?.kind, 'request');
  assert.strictEqual(run.messages[0]?.message.id, 8);

  const sent = collectLines(run.sentRaw);
  assert.equal(sent.length, 8);
  assert.deepEqual(
    sent.map((frame) => ({ id: frame.id, code: (frame.error as Record<string, unknown>).code })),
    [
      { id: null, code: ERROR_CODES.INVALID_REQUEST },
      { id: null, code: ERROR_CODES.INVALID_REQUEST },
      { id: null, code: ERROR_CODES.INVALID_REQUEST },
      { id: 5, code: ERROR_CODES.INVALID_REQUEST },
      { id: 'abc', code: ERROR_CODES.INVALID_REQUEST },
      { id: null, code: ERROR_CODES.INVALID_REQUEST },
      { id: 6, code: ERROR_CODES.INVALID_REQUEST },
      { id: 7, code: ERROR_CODES.INVALID_REQUEST },
    ]
  );
});

test('closing inside onMessage suppresses remaining frames in the same chunk', async () => {
  const twoFrames = Buffer.from(
    '{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}\n{"jsonrpc":"2.0","id":2,"method":"protocol.ping"}\n',
    'utf8'
  );
  const run = await runWithChunks([twoFrames], { closeOnFirstMessage: true });
  assert.equal(run.messages.length, 1);
  assert.equal(run.messages[0]?.kind, 'request');
  assert.strictEqual(run.messages[0]?.message.id, 1);
  assert.equal(run.closeEvents.length, 1);
  assert.equal(run.closeEvents[0]?.reason, 'closed');
});

test('half-frame EOF discards trailing bytes without replying and reports incomplete_frame', async () => {
  const run = await runWithChunks([Buffer.from('{"jsonrpc":"2.0","id":1', 'utf8')]);
  assert.equal(run.messages.length, 0);
  assert.equal(run.sentRaw, '');
  assert.equal(run.closeEvents.length, 1);
  assert.equal(run.closeEvents[0]?.reason, 'incomplete_frame');
});

test('read_error closes once and late input errors do not crash', () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const closeEvents: CloseEvent[] = [];

  new FrameTransport(input, output, {
    onMessage: () => {},
    onClose: (event) => closeEvents.push(event),
  });

  input.emit('error', new Error('boom-1'));
  input.emit('error', new Error('boom-2'));

  assert.equal(closeEvents.length, 1);
  assert.equal(closeEvents[0]?.reason, 'read_error');
  assert.equal(closeEvents[0]?.error?.message, 'boom-1');
});

test('failed outgoing encode writes zero bytes and keeps writer usable for subsequent frames', () => {
  const chunks: Buffer[] = [];
  const output = new PassThrough();
  output.on('data', (c: Buffer) => chunks.push(c));

  const writer = new FrameWriter(output, { maxFrameBytes: 128, maxWriteBufferBytes: 1024 });

  const bad1 = writer.write({ jsonrpc: '2.0', id: 1, result: undefined });
  assert.equal(bad1.ok, false);
  assert.equal(bad1.reason, 'invalid_message');

  const bad2 = writer.write({ jsonrpc: '2.0', id: 1, result: { n: 1n } });
  assert.equal(bad2.ok, false);
  assert.equal(bad2.reason, 'encode_error');

  const bad3 = writer.write({ jsonrpc: '2.0', id: 1, method: 'protocol.ping', params: { p: 'x'.repeat(200) } });
  assert.equal(bad3.ok, false);
  assert.equal(bad3.reason, 'frame_too_large');

  assert.equal(Buffer.concat(chunks).length, 0);
  assert.equal(writer.closed, false);

  const good = writer.write({ jsonrpc: '2.0', id: 2, method: 'protocol.ping' });
  assert.equal(good.ok, true);
  const sent = collectLines(Buffer.concat(chunks).toString('utf8'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.id, 2);
});

test('write buffer cap bounds memory when peer stalls, delivers in order when peer resumes, and closes on overflow', () => {
  const received: Buffer[] = [];
  const pendingCallbacks: Array<() => void> = [];
  const stalled = new Writable({
    write(chunk: Buffer, _enc, cb) {
      received.push(Buffer.from(chunk));
      pendingCallbacks.push(() => cb());
    },
  });

  const input = new PassThrough();
  const closeEvents: CloseEvent[] = [];
  const transport = new FrameTransport(input, stalled, {
    maxFrameBytes: 100,
    maxWriteBufferBytes: 150,
    onMessage: () => {},
    onClose: (event) => closeEvents.push(event),
  });

  // Two small frames (~49 bytes each = 98 bytes) fit under 150 bytes.
  const r1 = transport.write({ jsonrpc: '2.0', id: 1, method: 'protocol.ping' });
  const r2 = transport.write({ jsonrpc: '2.0', id: 2, method: 'protocol.ping' });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.ok(transport.bufferedBytes <= 150);

  // Peer resumes reading: queued frames arrive in order and bufferedBytes drops to 0.
  while (pendingCallbacks.length > 0) {
    pendingCallbacks.shift()?.();
  }
  assert.equal(transport.bufferedBytes, 0);
  assert.deepEqual(
    collectLines(Buffer.concat(received).toString('utf8')).map((f) => f.id),
    [1, 2]
  );

  // Now stall again and push past the 150-byte cap.
  assert.equal(transport.write({ jsonrpc: '2.0', id: 3, method: 'protocol.ping' }).ok, true);
  assert.equal(transport.write({ jsonrpc: '2.0', id: 4, method: 'protocol.ping' }).ok, true);
  assert.equal(transport.write({ jsonrpc: '2.0', id: 5, method: 'protocol.ping' }).ok, true);
  const overflow = transport.write({ jsonrpc: '2.0', id: 6, method: 'protocol.ping' });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, 'write_buffer_overflow');
  assert.equal(closeEvents.length, 1);
  assert.equal(closeEvents[0]?.reason, 'write_buffer_overflow');
});

test('writing to stdout after peer closes read end reports write_error once without crashing process', async () => {
  const distEntryUrl = pathToFileURL(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'index.js')
  ).href;

  const childScript = `
    import { FrameTransport } from ${JSON.stringify(distEntryUrl)};
    const events = [];
    const transport = new FrameTransport(process.stdin, process.stdout, {
      onMessage: () => {},
      onClose: (event) => {
        events.push(event.reason);
      },
    });
    // Signal readiness on stderr so the parent can close stdout.
    process.stderr.write('READY\\n');
    setTimeout(() => {
      for (let i = 0; i < 20; i += 1) {
        transport.write({ jsonrpc: '2.0', id: i, method: 'protocol.ping', params: { payload: 'x'.repeat(4096) } });
      }
      setTimeout(() => {
        const afterClose = transport.write({ jsonrpc: '2.0', id: 999, method: 'protocol.ping' });
        process.stderr.write(JSON.stringify({ events, afterCloseOk: afterClose.ok }) + '\\n');
        process.exit(0);
      }, 150);
    }, 50);
  `;

  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  let closedStdout = false;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    if (!closedStdout && stderr.includes('READY\n')) {
      closedStdout = true;
      child.stdout.destroy();
    }
  });

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });

  assert.equal(exitCode, 0, `child process crashed (stderr=${stderr})`);
  const lines = stderr.trim().split('\n');
  const summary = JSON.parse(lines[lines.length - 1] ?? '{}') as {
    events: string[];
    afterCloseOk: boolean;
  };
  assert.deepEqual(summary.events, ['write_error']);
  assert.equal(summary.afterCloseOk, false);
});

test('request ID numeric representations from raw JSON frames', async () => {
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
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => outChunks.push(chunk));

    const messages: ClassifiedMessage[] = [];
    const closeEvents: CloseEvent[] = [];
    const done = new Promise<void>((resolve) => {
      const transport = new FrameTransport(input, output, {
        onMessage: (msg) => {
          messages.push(msg);
          if (msg.kind === 'request') {
            transport.write({ jsonrpc: '2.0', id: msg.message.id, result: { ok: true } });
          }
        },
        onClose: (event) => {
          closeEvents.push(event);
          resolve();
        },
      });
    });

    if (tc.accept) {
      input.write(`{"jsonrpc":"2.0","id":${tc.rawId},"method":"protocol.ping"}\n`);
      input.write(`{"jsonrpc":"2.0","id":${tc.rawId},"method":"bad"}\n`);
    } else {
      input.write(`{"jsonrpc":"2.0","id":${tc.rawId},"method":"protocol.ping"}\n`);
      input.write('{"jsonrpc":"2.0","id":42,"method":"protocol.ping"}\n');
    }
    input.end();
    await done;

    assert.equal(closeEvents.length, 1);
    assert.equal(closeEvents[0]?.reason, 'eof', `rawId=${tc.rawId}`);
    const lines = Buffer.concat(outChunks).toString('utf8').trimEnd().split('\n');
    assert.equal(messages.length, 1, `rawId=${tc.rawId}`);
    assert.equal(messages[0]?.kind, 'request', `rawId=${tc.rawId}`);
    assert.equal(lines.length, 2, `rawId=${tc.rawId}`);

    if (tc.accept) {
      assert.ok(lines[0]?.includes(`"id":${tc.wantWireId},`), `rawId=${tc.rawId} success=${lines[0]}`);
      assert.ok(lines[1]?.includes(`"id":${tc.wantWireId},`), `rawId=${tc.rawId} error=${lines[1]}`);
      assert.ok(lines[1]?.includes(`"code":${ERROR_CODES.INVALID_REQUEST}`), `rawId=${tc.rawId} error=${lines[1]}`);
    } else {
      assert.ok(lines[0]?.includes('"id":null,'), `rawId=${tc.rawId} error=${lines[0]}`);
      assert.ok(lines[0]?.includes(`"code":${ERROR_CODES.INVALID_REQUEST}`), `rawId=${tc.rawId} error=${lines[0]}`);
      assert.ok(lines[1]?.includes('"id":42,'), `rawId=${tc.rawId} trailing=${lines[1]}`);
    }
  }
});
