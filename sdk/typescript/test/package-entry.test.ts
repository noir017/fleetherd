import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type * as SdkModule from '../src/index.js';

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

test('public package entry exports constants, reader, writer, transport, and helpers in one import', async () => {
  const pkgRoot = findPackageRoot();
  const dtsPath = path.join(pkgRoot, 'dist', 'index.d.ts');
  assert.ok(fs.existsSync(dtsPath), 'compiled dist/index.d.ts must exist');

  // Resolve via the package name in package.json "exports" to verify consumer import resolution.
  const entrySpecifier = 'fleetherd-gateway-plugin-sdk';
  const sdk = (await import(entrySpecifier)) as typeof SdkModule;

  assert.equal(sdk.API_VERSION, 1);
  assert.equal(sdk.MAX_FRAME_BYTES, 1_048_576);
  assert.equal(sdk.DEFAULT_MAX_WRITE_BUFFER_BYTES, 4 * 1024 * 1024);
  assert.equal(sdk.METHODS.ping, 'protocol.ping');
  assert.equal(sdk.ERROR_CODES.PARSE_ERROR, -32700);
  assert.equal(typeof sdk.encodeFrame, 'function');
  assert.equal(typeof sdk.parseProtocolMessage, 'function');
  assert.equal(typeof sdk.FrameReader, 'function');
  assert.equal(typeof sdk.FrameWriter, 'function');
  assert.equal(typeof sdk.FrameTransport, 'function');
  assert.equal(typeof sdk.Plugin, 'function');
  assert.equal(typeof sdk.ProtocolError, 'function');
  assert.equal(typeof sdk.exitCodeForResult, 'function');
  assert.equal(typeof sdk.runStdioPlugin, 'function');
  assert.equal('createPluginWithHooks' in sdk, false, 'internal test hook must not be exported from public entry');
  assert.equal('runStdioPluginWithHooks' in sdk, false, 'internal stdio hook must not be exported from public entry');
  assert.equal(
    'getPluginTerminationStartMs' in sdk,
    false,
    'internal termination getter must not be exported from public entry'
  );

  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new sdk.FrameTransport(input, output, {
    onMessage: () => {},
    onClose: () => {},
  });
  const writeRes = transport.write({ jsonrpc: '2.0', id: 1, method: sdk.METHODS.ping });
  assert.equal(writeRes.ok, true);
  transport.close();
});

test('SDK source and compiled dist have no imports from repo src/, zod, or root package', () => {
  const pkgRoot = findPackageRoot();
  const dirs = [path.join(pkgRoot, 'src'), path.join(pkgRoot, 'dist')];
  const forbidden = /(?:from\s+['"](?:zod|fleetherd|\.\.\/\.\.\/src\/)|require\(['"](?:zod|fleetherd))/;

  for (const dir of dirs) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.js')) {
        continue;
      }
      const content = fs.readFileSync(path.join(dir, entry.name), 'utf8');
      assert.equal(forbidden.test(content), false, `forbidden import found in ${path.join(dir, entry.name)}`);
    }
  }
});

test('SDK production source has no test-only defer handling', () => {
  const pkgRoot = findPackageRoot();
  const srcDir = path.join(pkgRoot, 'src');
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) {
      continue;
    }
    const content = fs.readFileSync(path.join(srcDir, entry.name), 'utf8');
    assert.equal(/\bdefer\b/.test(content), false, `unexpected "defer" reference in ${entry.name}`);
  }
});
