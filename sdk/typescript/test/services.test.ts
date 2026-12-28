import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  API_VERSION,
  ERROR_CODES,
  Plugin,
  SERVICES_DISCOVER_CAPABILITY,
  SERVICES_LIST_METHOD,
  parseServicesListResult,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const PAYLOAD_FIXTURE = path.join(
  REPO_ROOT,
  'protocol/gateway-plugins/v1/payloads/services-list.json'
);

interface WireHarness {
  readonly plugin: Plugin;
  readonly received: Array<Record<string, unknown>>;
  send(msg: Record<string, unknown>): void;
  close(): void;
}

function createHarness(
  capabilities: { required?: string[]; optional?: string[] } = {}
): WireHarness {
  const toPlugin = new PassThrough();
  const fromPlugin = new PassThrough();
  const received: Array<Record<string, unknown>> = [];
  let buf = '';
  fromPlugin.setEncoding('utf8');
  fromPlugin.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.length > 0) received.push(JSON.parse(line) as Record<string, unknown>);
    }
  });

  const plugin = new Plugin({
    id: 'svc-ts-test',
    version: '1.0.0',
    capabilities,
    input: toPlugin,
    output: fromPlugin,
  });

  return {
    plugin,
    received,
    send(msg) {
      toPlugin.write(`${JSON.stringify(msg)}\n`);
    },
    close() {
      toPlugin.end();
    },
  };
}

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timed out');
}

test('parses protocol/gateway-plugins/v1/payloads/services-list.json identically to contract', () => {
  const raw = JSON.parse(fs.readFileSync(PAYLOAD_FIXTURE, 'utf8')) as unknown;
  const parsed = parseServicesListResult(raw);
  assert.equal(parsed.services.length, 4);

  const [notes, search, metrics, pdf] = parsed.services;
  assert.equal(notes?.id, 'notes.store');
  assert.equal(notes?.status, 'available');
  assert.equal(notes?.providerId, 'notes-plugin');
  assert.equal(notes?.version, '1.2.0');
  assert.equal(notes?.actions.length, 2);
  assert.equal(notes?.actions[0]?.effect, false);
  assert.equal(notes?.actions[1]?.effect, true);
  assert.equal(notes?.events[0]?.id, 'changed');

  assert.equal(search?.id, 'search.index');
  assert.equal(search?.status, 'unavailable');
  assert.match(search?.reason ?? '', /failed/);

  assert.equal(metrics?.id, 'metrics.sink');
  assert.equal(metrics?.status, 'version_mismatch');
  assert.equal(metrics?.requiredVersion, '^2.0.0');
  assert.equal(metrics?.version, '1.5.0');
  assert.equal(metrics?.actions.length, 0);

  assert.equal(pdf?.id, 'export.pdf');
  assert.equal(pdf?.optional, true);
  assert.equal(pdf?.status, 'missing');
  assert.equal(pdf?.providerId, undefined);
});

test('exposes dataDir when provided in protocol.initialize and returns undefined for older gateways', async () => {
  // With dataDir
  const h1 = createHarness();
  const run1 = h1.plugin.run();
  h1.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.initialize',
    params: {
      apiVersion: API_VERSION,
      pluginId: 'svc-ts-test',
      gatewayVersion: '4.1.0',
      capabilities: { available: [] },
      dataDir: '/tmp/plugin-data/svc-ts-test/files',
    },
  });
  await waitFor(() => h1.received.length >= 1);
  h1.send({
    jsonrpc: '2.0',
    method: 'protocol.initialized',
    params: { grantedCapabilities: [] },
  });
  const info1 = await h1.plugin.ready;
  assert.equal(info1.dataDir, '/tmp/plugin-data/svc-ts-test/files');
  assert.equal(h1.plugin.dataDir, '/tmp/plugin-data/svc-ts-test/files');
  h1.close();
  await run1;

  // Without dataDir (older gateway)
  const h2 = createHarness();
  const run2 = h2.plugin.run();
  h2.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.initialize',
    params: {
      apiVersion: API_VERSION,
      pluginId: 'svc-ts-test',
      gatewayVersion: '4.0.0',
      capabilities: { available: [] },
    },
  });
  await waitFor(() => h2.received.length >= 1);
  h2.send({
    jsonrpc: '2.0',
    method: 'protocol.initialized',
    params: { grantedCapabilities: [] },
  });
  const info2 = await h2.plugin.ready;
  assert.equal(info2.dataDir, undefined);
  assert.equal(h2.plugin.dataDir, undefined);
  h2.close();
  await run2;

  // Invalid empty dataDir rejected with INVALID_PARAMS
  const h3 = createHarness();
  const run3 = h3.plugin.run();
  h3.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.initialize',
    params: {
      apiVersion: API_VERSION,
      pluginId: 'svc-ts-test',
      gatewayVersion: '4.1.0',
      capabilities: { available: [] },
      dataDir: '',
    },
  });
  await waitFor(() => h3.received.length >= 1);
  assert.equal((h3.received[0]?.error as { code?: number })?.code, ERROR_CODES.INVALID_PARAMS);
  h3.close();
  await run3;
});

test('Plugin.listServices calls services.list and decodes fixture payload', async () => {
  const fixture = JSON.parse(fs.readFileSync(PAYLOAD_FIXTURE, 'utf8')) as Record<string, unknown>;
  const h = createHarness({ required: [SERVICES_DISCOVER_CAPABILITY] });
  const run = h.plugin.run();

  h.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.initialize',
    params: {
      apiVersion: API_VERSION,
      pluginId: 'svc-ts-test',
      gatewayVersion: '4.1.0',
      capabilities: { available: [SERVICES_DISCOVER_CAPABILITY] },
    },
  });
  await waitFor(() => h.received.length >= 1);
  h.send({
    jsonrpc: '2.0',
    method: 'protocol.initialized',
    params: { grantedCapabilities: [SERVICES_DISCOVER_CAPABILITY] },
  });
  await h.plugin.ready;

  const listPromise = h.plugin.listServices({ id: 'notes.store' });
  await waitFor(() => h.received.some((m) => m.method === SERVICES_LIST_METHOD));
  const req = h.received.find((m) => m.method === SERVICES_LIST_METHOD)!;
  assert.deepEqual(req.params, { id: 'notes.store' });

  h.send({ jsonrpc: '2.0', id: req.id, result: fixture });
  const result = await listPromise;
  assert.equal(result.services.length, 4);
  assert.equal(result.services[0]?.id, 'notes.store');

  h.close();
  await run;
});
