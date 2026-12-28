import assert from 'node:assert/strict';
import test from 'node:test';
import {
  encodeFrame,
  isValidRequestId,
  MAX_FRAME_BYTES,
  parseProtocolMessage,
  type JsonRpcMessage,
} from '../src/index.js';

test('isValidRequestId enforces string byte length and safe non-negative integer bounds', () => {
  assert.equal(isValidRequestId(0), true);
  assert.equal(isValidRequestId(1), true);
  assert.equal(isValidRequestId(9_007_199_254_740_991), true);
  assert.equal(isValidRequestId('1'), true);
  assert.equal(isValidRequestId(`${'a'.repeat(126)}é`), true); // 126 + 2 = 128 UTF-8 bytes

  assert.equal(isValidRequestId(`${'a'.repeat(127)}é`), false); // 127 + 2 = 129 UTF-8 bytes
  assert.equal(isValidRequestId(''), false);
  assert.equal(isValidRequestId(-1), false);
  assert.equal(isValidRequestId(1.5), false);
  assert.equal(isValidRequestId(9_007_199_254_740_992), false);
  assert.equal(isValidRequestId(Number.NaN), false);
  assert.equal(isValidRequestId(Number.POSITIVE_INFINITY), false);
  assert.equal(isValidRequestId(null), false);
  assert.equal(isValidRequestId(true), false);
  assert.equal(isValidRequestId({}), false);
  assert.equal(isValidRequestId([]), false);
});

test('parseProtocolMessage classifies valid messages and distinguishes numeric vs string IDs', () => {
  const reqNum = parseProtocolMessage({ jsonrpc: '2.0', id: 1, method: 'protocol.ping', params: { extra: 1 } });
  assert.equal(reqNum.kind, 'request');
  assert.strictEqual(reqNum.message.id, 1);

  const reqStr = parseProtocolMessage({ jsonrpc: '2.0', id: '1', method: 'protocol.ping' });
  assert.equal(reqStr.kind, 'request');
  assert.strictEqual(reqStr.message.id, '1');

  const notif = parseProtocolMessage({ jsonrpc: '2.0', method: 'protocol.exit', params: { unknownField: true } });
  assert.equal(notif.kind, 'notification');

  const ok = parseProtocolMessage({ jsonrpc: '2.0', id: 2, result: { ok: true, futureField: 'v2' } });
  assert.equal(ok.kind, 'success');

  const errWithNullId = parseProtocolMessage({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32700, message: 'Parse error', extraErrorField: 42 },
  });
  assert.equal(errWithNullId.kind, 'error');
  assert.strictEqual(errWithNullId.message.id, null);
});

test('parseProtocolMessage rejects invalid envelopes matching gateway parseProtocolMessage rules', () => {
  const cases: Array<{ name: string; raw: unknown; expectedId: string | number | null }> = [
    { name: 'batch array', raw: [{ jsonrpc: '2.0', id: 1, method: 'protocol.ping' }], expectedId: null },
    { name: 'null', raw: null, expectedId: null },
    { name: 'number', raw: 42, expectedId: null },
    { name: 'string', raw: 'hello', expectedId: null },
    { name: 'single-segment method', raw: { jsonrpc: '2.0', id: 7, method: 'ping' }, expectedId: 7 },
    { name: 'params array', raw: { jsonrpc: '2.0', id: 'req-1', method: 'protocol.ping', params: [] }, expectedId: 'req-1' },
    { name: 'params null', raw: { jsonrpc: '2.0', id: 8, method: 'protocol.ping', params: null }, expectedId: 8 },
    { name: 'id null on request', raw: { jsonrpc: '2.0', id: null, method: 'protocol.ping' }, expectedId: null },
    { name: 'negative id', raw: { jsonrpc: '2.0', id: -1, method: 'protocol.ping' }, expectedId: null },
    { name: 'empty string id', raw: { jsonrpc: '2.0', id: '', method: 'protocol.ping' }, expectedId: null },
    { name: '129-byte string id', raw: { jsonrpc: '2.0', id: `${'a'.repeat(127)}é`, method: 'protocol.ping' }, expectedId: null },
    { name: 'unknown top-level key with valid id', raw: { jsonrpc: '2.0', id: 9, method: 'protocol.ping', extra: 1 }, expectedId: 9 },
    { name: 'unknown top-level key on notification', raw: { jsonrpc: '2.0', method: 'protocol.exit', extra: 1 }, expectedId: null },
    { name: 'wrong key casing', raw: { Jsonrpc: '2.0', id: 10, method: 'protocol.ping' }, expectedId: 10 },
    { name: 'method and result together', raw: { jsonrpc: '2.0', id: 11, method: 'protocol.ping', result: {} }, expectedId: 11 },
    { name: 'result and error together', raw: { jsonrpc: '2.0', id: 12, result: {}, error: { code: -1, message: 'x' } }, expectedId: 12 },
    { name: 'success response with id null', raw: { jsonrpc: '2.0', id: null, result: true }, expectedId: null },
    { name: 'missing method/result/error', raw: { jsonrpc: '2.0', id: 13 }, expectedId: 13 },
  ];

  for (const tc of cases) {
    const parsed = parseProtocolMessage(tc.raw);
    assert.equal(parsed.kind, 'invalid', `${tc.name}: expected invalid`);
    assert.strictEqual(parsed.id, tc.expectedId, `${tc.name}: expected echo id ${String(tc.expectedId)}`);
  }
});

test('encodeFrame validates size, structure, and JSON serializability', () => {
  // Exact MAX_FRAME_BYTES frame succeeds.
  const base = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'protocol.ping', params: { p: '' } });
  const pad = MAX_FRAME_BYTES - Buffer.byteLength(base, 'utf8');
  const exact = encodeFrame({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.ping',
    params: { p: 'a'.repeat(pad) },
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.payloadBytes, MAX_FRAME_BYTES);
  assert.equal(exact.buffer.length, MAX_FRAME_BYTES + 1);
  assert.equal(exact.buffer[exact.buffer.length - 1], 0x0a);

  // MAX_FRAME_BYTES + 1 fails with frame_too_large.
  const tooLarge = encodeFrame({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.ping',
    params: { p: 'a'.repeat(pad + 1) },
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.reason, 'frame_too_large');

  // result: undefined is rejected instead of being stripped by JSON.stringify.
  const undefinedResult = encodeFrame({
    jsonrpc: '2.0',
    id: 1,
    result: undefined,
  });
  assert.equal(undefinedResult.ok, false);
  assert.equal(undefinedResult.reason, 'invalid_message');

  // BigInt fails cleanly with encode_error.
  const bigIntResult = encodeFrame({
    jsonrpc: '2.0',
    id: 1,
    result: { value: 1n },
  });
  assert.equal(bigIntResult.ok, false);
  assert.equal(bigIntResult.reason, 'encode_error');

  // Circular reference fails cleanly with encode_error.
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const circularResult = encodeFrame({
    jsonrpc: '2.0',
    id: 1,
    result: circular,
  } as JsonRpcMessage);
  assert.equal(circularResult.ok, false);
  assert.equal(circularResult.reason, 'encode_error');

  // Function, Symbol, and toJSON()->undefined on result must fail instead of emitting a frame missing result.
  for (const badResult of [() => {}, Symbol('x'), { toJSON: () => undefined }]) {
    const res = encodeFrame({ jsonrpc: '2.0', id: 1, result: badResult });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'encode_error');
  }

  // Date or custom toJSON() that turns params into a non-object or undefined must fail.
  const dateParams = encodeFrame({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.ping',
    params: new Date(0) as unknown as Record<string, unknown>,
  });
  assert.equal(dateParams.ok, false);
  assert.equal(dateParams.reason, 'encode_error');

  const arrayToJsonParams = encodeFrame({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.ping',
    params: { toJSON: () => [1, 2] },
  });
  assert.equal(arrayToJsonParams.ok, false);
  assert.equal(arrayToJsonParams.reason, 'encode_error');

  const undefinedToJsonParams = encodeFrame({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.ping',
    params: { toJSON: () => undefined },
  });
  assert.equal(undefinedToJsonParams.ok, false);
  assert.equal(undefinedToJsonParams.reason, 'encode_error');
});
