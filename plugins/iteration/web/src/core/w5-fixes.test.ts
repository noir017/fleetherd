import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeScopeCommands, type ScopeGrantView } from './d2c-state.js';

test('summarizeScopeCommands flattens resolved commands and falls back to commandHashes', () => {
  const base: ScopeGrantView = {
    grantId: 'g-1',
    host: 'local',
    roots: ['/repo'],
    agents: ['codex'],
    purposes: ['worker'],
    commands: { prepare: ['npm ci'], check: ['go test ./...'], post: [] },
    commandHashes: { prepare: ['aaaa11112222'], check: ['bbbb11112222'], post: [] },
    approvedBy: 'human',
    createdAt: 1,
    updatedAt: 1,
    active: true,
  };
  assert.deepEqual(summarizeScopeCommands(base), ['npm ci', 'go test ./...']);

  const hashOnly: ScopeGrantView = {
    ...base,
    commands: { prepare: [], check: [], post: [] },
  };
  assert.deepEqual(summarizeScopeCommands(hashOnly), ['hash:aaaa1111', 'hash:bbbb1111']);
});
