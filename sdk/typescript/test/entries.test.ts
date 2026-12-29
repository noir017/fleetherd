import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  UI_ACTION_METHOD,
  UI_ENTRIES_CAPABILITY,
  UI_SET_ENTRIES_METHOD,
  parseUIActionRequest,
} from '../src/entries.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');

test('entries payload fixture parses cleanly', async () => {
  const raw = await readFile(join(REPO_ROOT, 'protocol/gateway-plugins/v1/payloads/entries.json'), 'utf8');
  const fixture = JSON.parse(raw) as Record<string, unknown>;
  const req = parseUIActionRequest(fixture.uiActionRequest);
  assert.equal(req.entry, 'msg-inspect');
  assert.equal(req.action, 'inspect');
  assert.equal(req.context.message, 'm-42');
  assert.equal(UI_ENTRIES_CAPABILITY, 'ui.entries');
  assert.equal(UI_SET_ENTRIES_METHOD, 'ui.set-entries');
  assert.equal(UI_ACTION_METHOD, 'ui.action');
});

test('parseUIActionRequest rejects missing entry or context', () => {
  assert.throws(() => parseUIActionRequest({}), /entry/);
  assert.throws(() => parseUIActionRequest({ entry: 'a' }), /context/);
});
