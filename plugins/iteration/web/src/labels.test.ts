import assert from 'node:assert/strict';
import { test } from 'node:test';
import { standing, translator, verdict, type TaskRow } from './labels.js';

const row = (over: Partial<TaskRow>): TaskRow => ({ id: 't1', title: 'x', phase: 'work', approved: true, ...over });

test('a task says what it waits for before what phase it is in', () => {
  const t = translator('en');
  assert.equal(standing(row({}), t), 'Queued');
  assert.equal(standing(row({ runState: 'working' }), t), 'Working');
  assert.equal(standing(row({ phase: 'accept', waitReason: 'needs_decision', waitDetail: 'uncommitted_changes' }), t),
    'Needs someone: needs_decision (uncommitted_changes)');
  assert.equal(standing(row({ approved: false }), t), 'Not approved');
  assert.equal(standing(row({ phase: 'done' }), translator('zh-CN')), '已完成');
});

test('a verdict an executor gave its own output is marked as such', () => {
  const t = translator('zh-CN');
  assert.equal(verdict(row({ review: { decision: 'pass', self: true, by: { kind: 'agent', id: 'c1' } } }), t), '通过 · 自验');
  assert.equal(verdict(row({ review: { decision: 'reject', by: { kind: 'human', id: 'owner' } } }), t), '退回 · human:owner');
  assert.equal(verdict(row({}), t), '');
});
