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
  resolveAgentHost,
  resolveDraftHost,
  saveDraft,
  splitCommandLines,
  type CreateMetaAgent,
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

const TEST_AGENTS: readonly CreateMetaAgent[] = [
  { agentId: 'worker-remote', host: 'devbox', hostStatus: 'online', availability: 'available', quotaStatus: 'known' },
  { agentId: 'reviewer-remote', host: 'devbox', hostStatus: 'online', availability: 'available', quotaStatus: 'known' },
  { agentId: 'worker-other', host: 'box-b', hostStatus: 'online', availability: 'available', quotaStatus: 'known' },
  { agentId: 'worker-local', host: 'local', hostStatus: 'local', availability: 'available', quotaStatus: 'known' },
  { agentId: 'legacy-local', hostStatus: 'local', availability: 'available', quotaStatus: 'known' },
  { agentId: 'unhosted-remote', hostStatus: 'online', availability: 'available', quotaStatus: 'unknown' },
];

test('resolveAgentHost and resolveDraftHost handle remote, local, switching, conflict, and missing metadata', () => {
  assert.equal(resolveAgentHost('worker-remote', TEST_AGENTS), 'devbox');
  assert.equal(resolveAgentHost('worker-local', TEST_AGENTS), 'local');
  assert.equal(resolveAgentHost('legacy-local', TEST_AGENTS), 'local');
  assert.equal(resolveAgentHost('codex@buildbox', []), 'buildbox');
  assert.equal(resolveAgentHost('unhosted-remote', TEST_AGENTS), '');
  assert.equal(resolveAgentHost('ghost-agent', TEST_AGENTS), '');

  // Empty workers -> undetermined (not silently local)
  const d = defaultDraft();
  assert.equal(d.host, '');
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'none', host: '' });

  // Remote same-host workers + reviewer
  d.roles.worker = [{ agentId: 'worker-remote' }];
  d.roles.reviewer = [{ agentId: 'reviewer-remote' }];
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'resolved', host: 'devbox', isRemote: true });
  assert.equal(buildDraftPayload(d, TEST_AGENTS).host, 'devbox');

  // Mixing remote worker with local reviewer is detected
  d.roles.reviewer = [{ agentId: 'worker-local' }];
  assert.equal(resolveDraftHost(d, TEST_AGENTS).kind, 'conflict');
  d.roles.reviewer = [];

  // Mixing two workers on different hosts -> conflict
  d.roles.worker = [{ agentId: 'worker-remote' }, { agentId: 'worker-other' }];
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), {
    kind: 'conflict',
    host: 'devbox',
    hosts: ['devbox', 'box-b'],
  });

  // Removing conflicting worker restores single host; removing all clears host
  d.roles.worker = removeRoleCandidate(d.roles.worker, 1);
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'resolved', host: 'devbox', isRemote: true });
  d.roles.worker = removeRoleCandidate(d.roles.worker, 0);
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'none', host: '' });

  // Switching to local worker resolves to local
  d.roles.worker = [{ agentId: 'worker-local' }];
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'resolved', host: 'local', isRemote: false });
  assert.equal(buildDraftPayload(d, TEST_AGENTS).host, 'local');

  // Missing host metadata does not silently fall back to local
  d.roles.worker = [{ agentId: 'unhosted-remote' }];
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), {
    kind: 'missing',
    host: '',
    missingAgents: ['unhosted-remote'],
  });
  assert.equal(buildDraftPayload(d, TEST_AGENTS).host, '');
});
