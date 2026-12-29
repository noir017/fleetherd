import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractVersionConflictLatest,
  filterDecisions,
  formatActorLabel,
  formatHistoryResult,
  groupHistoryEventsByTask,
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
  assert.equal(formatActorLabel('scheduler:8f3a1234-5678-90ab-cdef', 'zh-CN'), '调度器');
  assert.equal(formatActorLabel('scheduler:8f3a1234-5678-90ab-cdef', 'en'), 'Scheduler');
  assert.equal(formatActorLabel('system:session_collapse', 'zh-CN'), '系统');
});

test('formatHistoryResult translates internal tokens and hides raw codes', () => {
  assert.equal(
    formatHistoryResult(
      {
        seq: 1,
        eventId: 'e1',
        iterationId: 'i1',
        kind: 'attempt.receipt_recorded',
        payloadJson: JSON.stringify({ reason: 'receipt_submitted' }),
        createdAt: 1,
      },
      'zh-CN',
    ),
    '已交完工回执',
  );
  assert.equal(
    formatHistoryResult(
      {
        seq: 2,
        eventId: 'e2',
        iterationId: 'i1',
        kind: 'plan.version_approved',
        payloadJson: JSON.stringify({ reason: 'approved via startup preview' }),
        createdAt: 2,
      },
      'zh-CN',
    ),
    '启动预览时直接批准',
  );
});

test('groupHistoryEventsByTask collapses multi-step task events while keeping iteration events separate', () => {
  const groups = groupHistoryEventsByTask([
    { seq: 3, eventId: 'e3', iterationId: 'i1', taskId: 'T1', taskTitle: 'Task 1', kind: 'execution.completed', payloadJson: '{}', createdAt: 3 },
    { seq: 2, eventId: 'e2', iterationId: 'i1', kind: 'iteration.created', payloadJson: '{}', createdAt: 2 },
    { seq: 1, eventId: 'e1', iterationId: 'i1', taskId: 'T1', taskTitle: 'Task 1', kind: 'execution.started', payloadJson: '{}', createdAt: 1 },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]?.taskId, 'T1');
  assert.equal(groups[0]?.events.length, 2);
  assert.equal(groups[1]?.taskId, undefined);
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
