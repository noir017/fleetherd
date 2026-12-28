import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  EVENTS_DELIVER_METHOD,
  EVENTS_SNAPSHOT_METHOD,
  EVENTS_SUBSCRIBE_CAPABILITY,
  EVENTS_SUBSCRIBE_METHOD,
  Plugin,
  SERVICES_AUTHORIZE_METHOD,
  SERVICES_PROVIDE_CAPABILITY,
  SERVICES_PUBLISH_METHOD,
  SERVICES_REVOKE_METHOD,
  UNIFORM_ACCESS_DENIED_MESSAGE,
  parseEventsDeliverRequest,
  parseServiceAuthorizeRequest,
  parseServiceSnapshotRequest,
  permissionDeniedError,
} from '../src/index.js';

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  '../../protocol/gateway-plugins/v1/payloads/services-events.json'
);

interface WireMsg {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function createHarness(
  pluginId: string,
  caps: string[],
  setup: (p: Plugin) => void
) {
  const toPlugin = new PassThrough();
  const fromPlugin = new PassThrough();
  const plugin = new Plugin({
    input: toPlugin,
    output: fromPlugin,
    id: pluginId,
    version: '1.0.0',
    capabilities: { required: caps },
    logger: () => {},
  });
  setup(plugin);

  const inbox: WireMsg[] = [];
  const waiters: Array<(msg: WireMsg) => void> = [];
  let buf = '';
  fromPlugin.setEncoding('utf8');
  fromPlugin.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as WireMsg;
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else inbox.push(msg);
    }
  });

  function send(msg: WireMsg): void {
    toPlugin.write(`${JSON.stringify(msg)}\n`);
  }

  function nextMsg(): Promise<WireMsg> {
    const queued = inbox.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => waiters.push(resolve));
  }

  const runPromise = plugin.run();
  async function handshake(): Promise<void> {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'protocol.initialize',
      params: {
        apiVersion: 1,
        pluginId,
        gatewayVersion: '4.2.0',
        capabilities: { available: caps },
        config: {},
      },
    });
    const initResp = await nextMsg();
    assert.equal(initResp.id, 1);
    send({
      jsonrpc: '2.0',
      method: 'protocol.initialized',
      params: { grantedCapabilities: caps },
    });
  }

  return { plugin, send, nextMsg, handshake, close: () => { toPlugin.end(); return runPromise; } };
}

test('parses shared protocol/gateway-plugins/v1/payloads/services-events.json fixture', () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const auth = parseServiceAuthorizeRequest(fixture.authorizeRequest);
  assert.equal(auth.service, 'notes.store');
  assert.equal(auth.object, 'note-42');
  assert.equal(auth.context.caller, 'summary-plugin');

  const snap = parseServiceSnapshotRequest(fixture.snapshotRequest);
  assert.equal(snap.service, 'notes.store');
  assert.equal(snap.object, 'note-42');

  const ev = parseEventsDeliverRequest(fixture.deliverEvent);
  assert.equal(ev.events.length, 1);
  assert.equal(ev.events[0]?.id, 'evt-note-42-001');

  const gap = parseEventsDeliverRequest(fixture.deliverGap);
  assert.equal(gap.gap?.reason, 'provider_restarted');

  const ended = parseEventsDeliverRequest(fixture.deliverEnded);
  assert.equal(ended.ended?.reason, 'revoked');
});

test('Plugin handles authorize, snapshot, publish, revoke, and auto gap-recovery subscribe', async () => {
  const h = createHarness('svc-events-ts', [SERVICES_PROVIDE_CAPABILITY, EVENTS_SUBSCRIBE_CAPABILITY], (p) => {
    p.handleServiceAuthorize('notes.store', (req) => req.context.caller === 'sub-ok' && req.object === 'n-1');
    p.handleServiceSnapshot('notes.store', (req) => {
      if (req.context.caller !== 'sub-ok') {
        throw permissionDeniedError(UNIFORM_ACCESS_DENIED_MESSAGE);
      }
      return { v: 2 };
    });
  });
  await h.handshake();

  // Authorize check
  h.send({
    jsonrpc: '2.0',
    id: 'a1',
    method: SERVICES_AUTHORIZE_METHOD,
    params: {
      service: 'notes.store',
      event: 'note.updated',
      object: 'n-1',
      context: { caller: 'sub-ok', chain: ['sub-ok'], deadlineMs: 30000, callToken: 'tok-1' },
    },
  });
  const a1 = await h.nextMsg();
  assert.deepEqual(a1.result, { allow: true });

  // Publish & revoke wrappers
  const pubPromise = h.plugin.publishServiceEvent({
    service: 'notes.store',
    event: 'note.updated',
    object: 'n-1',
    id: 'e1',
    data: { v: 1 },
  });
  const pubReq = await h.nextMsg();
  assert.equal(pubReq.method, SERVICES_PUBLISH_METHOD);
  h.send({ jsonrpc: '2.0', id: pubReq.id, result: { id: 'e1', cursor: 'g1:1', deduplicated: false } });
  const pubRes = await pubPromise;
  assert.equal(pubRes.cursor, 'g1:1');

  const revPromise = h.plugin.revokeServiceSubscriptions({ service: 'notes.store', object: 'n-1' });
  const revReq = await h.nextMsg();
  assert.equal(revReq.method, SERVICES_REVOKE_METHOD);
  h.send({ jsonrpc: '2.0', id: revReq.id, result: { revoked: 1 } });
  assert.deepEqual(await revPromise, { revoked: 1 });

  // Subscribe with automatic gap recovery & buffering during snapshot
  const events: string[] = [];
  const snapshots: string[] = [];
  let endedReason: string | undefined;

  const subPromise = h.plugin.subscribeServiceEvents(
    { service: 'notes.store', object: 'n-1', event: 'note.updated' },
    {
      onEvent: (ev) => { events.push(ev.id); },
      onSnapshot: (snap) => { snapshots.push(snap.cursor); },
      onEnded: (reason) => { endedReason = reason; },
    }
  );
  const subReq = await h.nextMsg();
  assert.equal(subReq.method, EVENTS_SUBSCRIBE_METHOD);
  h.send({ jsonrpc: '2.0', id: subReq.id, result: { subscriptionId: 'sub_7', cursor: 'g1:0' } });
  const sub = await subPromise;

  // Deliver gap -> triggers events.snapshot
  h.send({
    jsonrpc: '2.0',
    id: 'd-gap',
    method: EVENTS_DELIVER_METHOD,
    params: { subscriptionId: 'sub_7', events: [], gap: { after: 'g1:0', reason: 'provider_restarted' } },
  });
  let snapReqId: string | number | undefined;
  while (snapReqId === undefined) {
    const m = await h.nextMsg();
    if (m.method === EVENTS_SNAPSHOT_METHOD) snapReqId = m.id;
  }

  // Deliver older (g1:2) and newer (g1:3) while snapshot is in flight
  h.send({
    jsonrpc: '2.0',
    id: 'd-buf',
    method: EVENTS_DELIVER_METHOD,
    params: {
      subscriptionId: 'sub_7',
      events: [
        { id: 'ev-old', source: 'service:notes.store', object: 'n-1', type: 'note.updated', at: '2026-12-28T00:00:00Z', cursor: 'g1:2', data: { v: 2 } },
        { id: 'ev-new', source: 'service:notes.store', object: 'n-1', type: 'note.updated', at: '2026-12-28T00:00:01Z', cursor: 'g1:3', data: { v: 3 } },
      ],
    },
  });
  await h.nextMsg(); // ack d-buf

  // Resolve snapshot at g1:2 -> only ev-new emitted after snapshot
  h.send({ jsonrpc: '2.0', id: snapReqId, result: { data: { v: 2 }, cursor: 'g1:2' } });
  await new Promise((r) => setTimeout(r, 30));

  assert.deepEqual(snapshots, ['g1:2']);
  assert.deepEqual(events, ['ev-new']);
  assert.equal(sub.cursor(), 'g1:3');

  // Deliver ended
  h.send({
    jsonrpc: '2.0',
    id: 'd-end',
    method: EVENTS_DELIVER_METHOD,
    params: { subscriptionId: 'sub_7', events: [], ended: { reason: 'revoked' } },
  });
  await h.nextMsg();
  assert.equal(endedReason, 'revoked');

  await h.close();
});
