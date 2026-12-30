import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ERROR_CODES,
  ProtocolError,
  parseViewCallRequest,
  parseViewAssetRequest,
  sliceUtf8AssetChunk,
} from '../src/index.js';

test('sliceUtf8AssetChunk splits multi-byte UTF-8 safely across boundaries', () => {
  const content = '你好世界'.repeat(20); // 240 bytes
  const buf = Buffer.from(content, 'utf8');
  let offset = 0;
  let assembled = '';
  let chunks = 0;

  for (;;) {
    const res = sliceUtf8AssetChunk(buf, offset, 50);
    assert.ok(Buffer.byteLength(res.text, 'utf8') <= 50);
    assembled += res.text;
    chunks += 1;
    if (res.next === undefined) break;
    assert.ok(res.next > offset);
    offset = res.next;
  }

  assert.equal(assembled, content);
  assert.ok(chunks >= 4);
});

test('parseViewAssetRequest rejects path traversal and bad parts', () => {
  assert.throws(
    () => parseViewAssetRequest({ view: '../secret', part: 'html', offset: 0 }),
    (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.INVALID_PARAMS,
  );
  assert.throws(
    () => parseViewAssetRequest({ view: 'demo', part: 'png', offset: 0 }),
    (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.INVALID_PARAMS,
  );
  assert.throws(
    () => parseViewAssetRequest({ view: 'demo', part: 'html', offset: -1 }),
    (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.INVALID_PARAMS,
  );
  for (const name of ['../index.js', 'sub/chunk.js', 'chunk.html', '', '.hidden.js', undefined]) {
    assert.throws(
      () => parseViewAssetRequest({ view: 'demo', part: 'file', offset: 0, name }),
      (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.INVALID_PARAMS,
    );
  }
  assert.deepEqual(parseViewAssetRequest({ view: 'demo', part: 'file', offset: 0, name: 'chunk-AB12.js' }), {
    view: 'demo',
    part: 'file',
    offset: 0,
    name: 'chunk-AB12.js',
  });
});

test('serveViewsDir fixture directory structure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-views-'));
  try {
    await mkdir(join(dir, 'demo'), { recursive: true });
    await writeFile(join(dir, 'demo', 'index.html'), '<main>Hello</main>', 'utf8');
    const req = parseViewAssetRequest({ view: 'demo', part: 'html', offset: 0 });
    assert.equal(req.view, 'demo');
    assert.equal(req.part, 'html');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseViewCallRequest validates required fields and preserves context', () => {
  const req = parseViewCallRequest({
    instance: '0'.repeat(64),
    view: 'dashboard',
    method: 'items.list',
    params: { limit: 10 },
    context: { operator: 'owner', actor: 'operator', pluginId: 'demo', view: 'dashboard' },
  });
  assert.equal(req.method, 'items.list');
  assert.equal(req.context.operator, 'owner');
  assert.throws(
    () => parseViewCallRequest({ instance: '0'.repeat(64), view: 'dashboard' }),
    (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.INVALID_PARAMS,
  );
});
