import assert from 'node:assert/strict';
import test from 'node:test';

import { getPage, listListActions } from '../core/registry.js';
import {
  DRAFT_STORAGE_KEY,
  addRoleCandidate,
  buildDraftPayload,
  clearDraft,
  defaultDraft,
  loadDraft,
  moveRoleCandidate,
  removeRoleCandidate,
  saveDraft,
  splitCommandLines,
  type StorageLike,
} from './create.js';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

test('create module self-registers page and list action', () => {
  assert.ok(getPage('create'), 'expected create page registered');
  const actions = listListActions();
  assert.ok(
    actions.some((a) => a.id === 'new-iteration'),
    'expected new-iteration list action registered',
  );
});

test('draft persistence saves, restores, and clears cleanly', () => {
  const storage = createMemoryStorage();
  const initial = loadDraft(storage);
  assert.equal(initial.restored, false);
  assert.equal(initial.draft.template, 'checklist');

  const d = defaultDraft();
  d.title = 'Payments cleanup';
  d.directory = '/tmp/repo';
  d.checklistText = 'T1: First\nT2: Second -> T1';
  d.roles.worker = [{ agentId: 'codex' }];
  saveDraft(d, storage);

  assert.ok(storage.getItem(DRAFT_STORAGE_KEY), 'expected draft stored');
  const restored = loadDraft(storage);
  assert.equal(restored.restored, true);
  assert.equal(restored.draft.title, 'Payments cleanup');
  assert.equal(restored.draft.directory, '/tmp/repo');
  assert.equal(restored.draft.roles.worker[0]?.agentId, 'codex');

  clearDraft(storage);
  const afterClear = loadDraft(storage);
  assert.equal(afterClear.restored, false);
  assert.equal(afterClear.draft.title, '');
});

test('role candidate helpers deduplicate, reorder, and remove', () => {
  let list = addRoleCandidate([], 'agent-a');
  list = addRoleCandidate(list, 'agent-b');
  list = addRoleCandidate(list, 'agent-a'); // duplicate ignored
  assert.deepEqual(
    list.map((x) => x.agentId),
    ['agent-a', 'agent-b'],
  );

  list = moveRoleCandidate(list, 1, -1);
  assert.deepEqual(
    list.map((x) => x.agentId),
    ['agent-b', 'agent-a'],
  );

  list = removeRoleCandidate(list, 0);
  assert.deepEqual(
    list.map((x) => x.agentId),
    ['agent-a'],
  );
});

test('buildDraftPayload normalizes command lines and omits empty lines', () => {
  const d = defaultDraft();
  d.title = 'Demo';
  d.directory = '/repo';
  d.prepareCommandsText = '  npm ci \n\n  npm run build  ';
  d.checkCommandsText = 'npm test\r\n';
  d.roles.worker = [{ agentId: 'w1' }];
  d.roles.reviewer = [{ agentId: 'r1' }];

  const payload = buildDraftPayload(d);
  assert.deepEqual(payload.commands.prepare, ['npm ci', 'npm run build']);
  assert.deepEqual(payload.commands.check, ['npm test']);
  assert.deepEqual(payload.commands.post, []);
  assert.deepEqual(splitCommandLines('\n  a \n\n b \n'), ['a', 'b']);
  assert.deepEqual(payload.roles.worker, [{ agentId: 'w1' }]);
  assert.deepEqual(payload.roles.manager, []);
});
