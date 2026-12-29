import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  TRIGGERS_EVENT_SOURCE,
  TRIGGERS_MANAGE_CAPABILITY,
  TRIGGERS_METHODS,
  TRIGGER_EVENT_TYPES,
  deleteTrigger,
  getTrigger,
  listTriggers,
  pauseTrigger,
  resumeTrigger,
  upsertTrigger,
  type TriggerFiredEventData,
  type TriggerRpcCaller,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const FIXTURE_PATH = path.join(
  REPO_ROOT,
  'protocol/gateway-plugins/v1/payloads/triggers-manage.json'
);

test('triggers-manage fixture matches TypeScript SDK RPC wrappers', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const trigger = (fixture.upsertResult as { trigger: unknown }).trigger;
  const responses: Record<string, unknown> = {
    [TRIGGERS_METHODS.upsert]: fixture.upsertResult,
    [TRIGGERS_METHODS.get]: { trigger },
    [TRIGGERS_METHODS.list]: { triggers: [trigger] },
    [TRIGGERS_METHODS.pause]: { trigger },
    [TRIGGERS_METHODS.resume]: { trigger },
    [TRIGGERS_METHODS.delete]: fixture.deleteResult,
  };

  const caller: TriggerRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      return responses[method] as TResult;
    },
  };

  assert.equal(TRIGGERS_MANAGE_CAPABILITY, 'triggers.manage');
  assert.equal(TRIGGERS_EVENT_SOURCE, 'gateway.triggers');
  assert.equal(TRIGGER_EVENT_TYPES.fired, 'trigger.fired');

  const upserted = await upsertTrigger(caller, fixture.upsertRequest as Parameters<typeof upsertTrigger>[1]);
  assert.equal(upserted.created, true);
  assert.equal(upserted.trigger.key, 'nightly-sweep');

  const got = await getTrigger(caller, { triggerId: upserted.trigger.triggerId });
  assert.equal(got.trigger.triggerId, upserted.trigger.triggerId);

  const listed = await listTriggers(caller, { state: 'active' });
  assert.equal(listed.triggers.length, 1);

  await pauseTrigger(caller, fixture.pauseRequest as Parameters<typeof pauseTrigger>[1]);
  await resumeTrigger(caller, fixture.resumeRequest as Parameters<typeof resumeTrigger>[1]);

  const deleted = await deleteTrigger(caller, fixture.deleteRequest as Parameters<typeof deleteTrigger>[1]);
  assert.equal(deleted.deleted, true);

  const fired = fixture.firedEvent as TriggerFiredEventData;
  assert.equal(fired.key, 'nightly-sweep');
  assert.equal(fired.oneShot, false);
  assert.equal(calls.length, 6);
});
