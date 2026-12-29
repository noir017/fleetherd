import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  API_VERSION,
  CONVERSATIONS_EVENT_SOURCE,
  ERROR_CODES,
  Plugin,
  ProtocolError,
  SESSIONS_ACTIONS_CAPABILITY,
  SESSIONS_CALL_METHOD,
  parseSessionCallRequest,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const PAYLOAD_FIXTURE = path.join(
  REPO_ROOT,
  'protocol/gateway-plugins/v1/payloads/sessions-call.json'
);

function createHarness() {
  const toPlugin = new PassThrough();
  const fromPlugin = new PassThrough();
  const received: Array<Record<string, unknown>> = [];
  let buf = '';
  fromPlugin.setEncoding('utf8');
  fromPlugin.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.trim()) received.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  const plugin = new Plugin({
    id: 'demo-plugin',
    version: '1.0.0',
    capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY] },
    input: toPlugin,
    output: fromPlugin,
    logger: () => {},
  });
  return {
    plugin,
    received,
    send(msg: Record<string, unknown>): void {
      toPlugin.write(`${JSON.stringify(msg)}\n`);
    },
    close(): void {
      toPlugin.end();
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting for condition');
}

test('parseSessionCallRequest validates payload fixture and rejects invalid shapes', () => {
  const fixture = JSON.parse(fs.readFileSync(PAYLOAD_FIXTURE, 'utf8')) as {
    capability: string;
    eventSource: string;
    sessionsCallRequest: { params: unknown };
  };
  assert.equal(fixture.capability, SESSIONS_ACTIONS_CAPABILITY);
  assert.equal(fixture.eventSource, CONVERSATIONS_EVENT_SOURCE);

  const parsed = parseSessionCallRequest(fixture.sessionsCallRequest.params);
  assert.equal(parsed.action, 'open');
  assert.deepEqual(parsed.params, { url: 'https://example.com' });
  assert.deepEqual(parsed.context, {
    conversation: 'web:main/c962cd3f',
    platform: 'web',
    topic: 'c962cd3f',
    agent: 'demo-agent',
    host: 'worker-1',
    cwd: '/home/user/project',
  });

  assert.throws(() => parseSessionCallRequest({ action: 'open', context: {} }), ProtocolError);
  assert.throws(
    () =>
      parseSessionCallRequest({
        action: 'open',
        params: 'not-an-object',
        context: { conversation: 'c1', platform: 'web', agent: 'a1' },
      }),
    ProtocolError
  );
});

test('Plugin.handleSessionAction dispatches sessions.call, forwards cancellation, and rejects unknown action', async () => {
  const h = createHarness();
  let cancelled = false;

  h.plugin.handleSessionAction('open', (params, ctx) => ({
    url: params.url,
    conversation: ctx.conversation,
    topic: ctx.topic,
    agent: ctx.agent,
    host: ctx.host,
    cwd: ctx.cwd,
  }));

  h.plugin.handleSessionAction('slow', async (_params, ctx) => {
    await new Promise<void>((resolve) => {
      ctx.signal.addEventListener(
        'abort',
        () => {
          cancelled = true;
          resolve();
        },
        { once: true }
      );
    });
    throw new ProtocolError(ERROR_CODES.REQUEST_CANCELLED, 'cancelled');
  });

  const runPromise = h.plugin.run();
  h.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'protocol.initialize',
    params: {
      apiVersion: API_VERSION,
      pluginId: 'demo-plugin',
      gatewayVersion: '4.2.0',
      capabilities: { available: [SESSIONS_ACTIONS_CAPABILITY] },
    },
  });
  await waitFor(() => h.received.some((m) => m.id === 1));
  h.send({
    jsonrpc: '2.0',
    method: 'protocol.initialized',
    params: { grantedCapabilities: [SESSIONS_ACTIONS_CAPABILITY] },
  });

  h.send({
    jsonrpc: '2.0',
    id: 'sc-1',
    method: SESSIONS_CALL_METHOD,
    params: {
      action: 'open',
      params: { url: 'https://example.com' },
      context: {
        conversation: 'web:main/t1',
        platform: 'web',
        topic: 't1',
        agent: 'agent-1',
        host: 'pod-1',
        cwd: '/tmp/work',
      },
    },
  });
  await waitFor(() => h.received.some((m) => m.id === 'sc-1'));
  const okResp = h.received.find((m) => m.id === 'sc-1')!;
  assert.deepEqual(okResp.result, {
    url: 'https://example.com',
    conversation: 'web:main/t1',
    topic: 't1',
    agent: 'agent-1',
    host: 'pod-1',
    cwd: '/tmp/work',
  });

  h.send({
    jsonrpc: '2.0',
    id: 'sc-2',
    method: SESSIONS_CALL_METHOD,
    params: {
      action: 'missing',
      params: {},
      context: { conversation: 'web:main/t1', platform: 'web', agent: 'agent-1' },
    },
  });
  await waitFor(() => h.received.some((m) => m.id === 'sc-2'));
  const missingResp = h.received.find((m) => m.id === 'sc-2') as { error?: { code: number } };
  assert.equal(missingResp.error?.code, ERROR_CODES.METHOD_NOT_FOUND);

  h.send({
    jsonrpc: '2.0',
    id: 'sc-3',
    method: SESSIONS_CALL_METHOD,
    params: {
      action: 'slow',
      params: {},
      context: { conversation: 'web:main/t1', platform: 'web', agent: 'agent-1' },
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  h.send({
    jsonrpc: '2.0',
    method: 'protocol.cancel',
    params: { id: 'sc-3' },
  });
  await waitFor(() => cancelled);

  h.close();
  await runPromise;
});

test('parseSessionCallRequest parses session and turn fields from bound-tool fixture', () => {
  const fixture = JSON.parse(fs.readFileSync(PAYLOAD_FIXTURE, 'utf8')) as {
    sessionsCallBoundRequest: { params: unknown };
  };
  const parsed = parseSessionCallRequest(fixture.sessionsCallBoundRequest.params);
  assert.equal(parsed.action, 'submit_result');
  assert.deepEqual(parsed.params, { status: 'passed' });
  assert.deepEqual(parsed.context, {
    conversation: 'web:t:main:th-101',
    platform: 'web',
    topic: 'th-101',
    agent: 'worker-a',
    cwd: '/tmp/demo-repo',
    session: 'acp-sess-101',
    turn: 2,
  });

  assert.throws(
    () =>
      parseSessionCallRequest({
        action: 'submit_result',
        params: {},
        context: { conversation: 'web:t:main:th-101', platform: 'web', agent: 'worker-a', turn: 0 },
      }),
    (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.INVALID_PARAMS
  );
  assert.throws(
    () =>
      parseSessionCallRequest({
        action: 'submit_result',
        params: {},
        context: { conversation: 'web:t:main:th-101', platform: 'web', agent: 'worker-a', session: '' },
      }),
    (err: unknown) => err instanceof ProtocolError && err.code === ERROR_CODES.INVALID_PARAMS
  );
});
