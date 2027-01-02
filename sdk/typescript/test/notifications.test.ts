import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  UI_NOTIFICATIONS_CAPABILITY,
  UI_NOTIFY_METHOD,
  type NotifyParams,
  type NotifyResult,
} from '../src/notifications.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');

test('ui-notifications payload fixture matches SDK constants and shapes', async () => {
  const raw = await readFile(join(REPO_ROOT, 'protocol/gateway-plugins/v1/payloads/ui-notifications.json'), 'utf8');
  const fixture = JSON.parse(raw) as { notifyRequest: NotifyParams; notifyResponse: NotifyResult };
  assert.equal(UI_NOTIFICATIONS_CAPABILITY, 'ui.notifications');
  assert.equal(UI_NOTIFY_METHOD, 'ui.notify');
  assert.equal(fixture.notifyRequest.operationId, 'notify-demo-1');
  assert.equal(fixture.notifyRequest.openView?.view, 'dashboard');
  assert.equal(fixture.notifyResponse.ok, true);
  assert.equal(fixture.notifyResponse.pushed, true);
});
