import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractVersionConflictLatest,
  filterDecisions,
  formatActorLabel,
  summarizeScopeCommands,
  type PendingDecisionItem,
  type ScopeGrantView,
} from './d2c-state.js';

test('extractVersionConflictLatest extracts latest note on version_conflict', () => {
  const latest = {
    space: 'iter:a',
    key: 'rule-1',
    content: 'new content',
    pinned: false,
    priority: 0,
    archived: false,
    version: 3,
    createdBy: 'human',
    updatedBy: 'human',
    humanProtected: true,
    source: { kind: 'human' },
    createdAt: 1,
    updatedAt: 2,
  };
  assert.equal(extractVersionConflictLatest({ data: { code: 'version_conflict', latest } })?.version, 3);
  assert.equal(extractVersionConflictLatest({ data: { code: 'other' } }), null);
  assert.equal(extractVersionConflictLatest(new Error('boom')), null);
});

test('formatActorLabel formats human and agent prefixes cleanly', () => {
  assert.equal(formatActorLabel('human:alice', 'zh-CN'), '人工 (alice)');
  assert.equal(formatActorLabel('human:alice', 'en'), 'Human (alice)');
  assert.equal(formatActorLabel('worker:codex', 'zh-CN'), 'codex');
  assert.equal(formatActorLabel('', 'zh-CN'), '系统');
});

test('summarizeScopeCommands flattens prepare/check/post commands', () => {
  const grant: ScopeGrantView = {
    grantId: 'g1',
    host: 'local',
    roots: ['/repo'],
    agents: ['codex'],
    purposes: ['worker'],
    commands: { prepare: ['npm ci'], check: ['npm test'], post: ['npm run build'] },
    approvedBy: 'human',
    createdAt: 1,
    updatedAt: 1,
    active: true,
  };
  assert.deepEqual(summarizeScopeCommands(grant), ['npm ci', 'npm test', 'npm run build']);
});

test('filterDecisions filters by kind and iterationId', () => {
  const items: PendingDecisionItem[] = [
    {
      id: '1',
      kind: 'plan_review',
      iterationId: 'iter-1',
      iterationTitle: 'Alpha',
      summary: 'v2',
      canInline: true,
      createdAt: 10,
    },
    {
      id: '2',
      kind: 'permission',
      iterationId: 'iter-2',
      iterationTitle: 'Beta',
      summary: 'Run rm',
      canInline: false,
      createdAt: 20,
    },
  ];
  assert.equal(filterDecisions(items, 'all', '').length, 2);
  assert.equal(filterDecisions(items, 'permission', '').length, 1);
  assert.equal(filterDecisions(items, 'all', 'iter-1').length, 1);
  assert.equal(filterDecisions(items, 'permission', 'iter-1').length, 0);
});
