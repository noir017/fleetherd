import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  API_VERSION,
  CAPABILITY_RE,
  DEFAULT_MAX_WRITE_BUFFER_BYTES,
  ERROR_CODES,
  ERROR_SPECS,
  FRAMING,
  MAX_FRAME_BYTES,
  METHOD_NAME_RE,
  METHODS,
  PATTERNS,
  PLUGIN_ID_RE,
  REQUEST_ID_BOUNDS,
  TIMEOUTS_MS,
} from '../src/index.js';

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

test('SDK constants match protocol/gateway-plugins/v1/constants.json exactly', () => {
  const constantsPath = path.resolve(
    findPackageRoot(),
    '..',
    '..',
    'protocol',
    'gateway-plugins',
    'v1',
    'constants.json'
  );
  const raw = fs.readFileSync(constantsPath, 'utf8');
  const spec = JSON.parse(raw) as Record<string, unknown>;

  // Exact top-level key parity so added or removed sections fail the test.
  assert.deepEqual(Object.keys(spec).sort(), [
    'apiVersion',
    'errorCodes',
    'framing',
    'methods',
    'patterns',
    'requestId',
    'timeoutsMs',
  ]);

  assert.equal(API_VERSION, spec.apiVersion);
  assert.deepEqual(FRAMING, spec.framing);
  assert.equal(MAX_FRAME_BYTES, FRAMING.maxFrameBytes);
  assert.deepEqual(REQUEST_ID_BOUNDS, spec.requestId);
  assert.deepEqual(TIMEOUTS_MS, spec.timeoutsMs);
  assert.deepEqual(PATTERNS, spec.patterns);
  assert.deepEqual(METHODS, spec.methods);
  assert.deepEqual(ERROR_SPECS, spec.errorCodes);

  // Verify ERROR_CODES mirrors ERROR_SPECS 1-to-1.
  const expectedCodes: Record<string, number> = {};
  for (const [name, entry] of Object.entries(ERROR_SPECS)) {
    expectedCodes[name] = entry.code;
  }
  assert.deepEqual(ERROR_CODES, expectedCodes);

  // Compiled regexes match source patterns.
  assert.equal(PLUGIN_ID_RE.source, PATTERNS.pluginId);
  assert.equal(CAPABILITY_RE.source, PATTERNS.capability);
  assert.equal(METHOD_NAME_RE.source, PATTERNS.method);

  // Default write buffer cap is 4 MiB and fits at least one max-size frame plus LF.
  assert.equal(DEFAULT_MAX_WRITE_BUFFER_BYTES, 4 * 1024 * 1024);
  assert.ok(DEFAULT_MAX_WRITE_BUFFER_BYTES >= MAX_FRAME_BYTES + 1);
});

test('compiled identifier regexes accept valid names and reject invalid ones', () => {
  assert.equal(PLUGIN_ID_RE.test('demo-plugin'), true);
  assert.equal(PLUGIN_ID_RE.test('a1'), true);
  assert.equal(PLUGIN_ID_RE.test('A'), false);
  assert.equal(PLUGIN_ID_RE.test('a'), false);
  assert.equal(PLUGIN_ID_RE.test('1abc'), false);

  assert.equal(CAPABILITY_RE.test('storage'), true);
  assert.equal(CAPABILITY_RE.test('storage.kv'), true);
  assert.equal(CAPABILITY_RE.test('Storage.kv'), false);
  assert.equal(CAPABILITY_RE.test('storage.'), false);

  assert.equal(METHOD_NAME_RE.test('protocol.ping'), true);
  assert.equal(METHOD_NAME_RE.test('storage.kv.get'), true);
  assert.equal(METHOD_NAME_RE.test('ping'), false);
  assert.equal(METHOD_NAME_RE.test('Protocol.ping'), false);
});
