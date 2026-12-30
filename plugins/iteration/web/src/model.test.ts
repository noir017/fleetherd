import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskRow } from './api.js';
import { translator } from './i18n.js';
import { actionsOf, blockers, grouped, reviewChip, standing, who } from './model.js';

const row = (over: Partial<TaskRow>): TaskRow => ({ id: 't1', title: 'x', phase: 'work', approved: true, revision: 1, ...over });
const index = (rows: TaskRow[]) => new Map(rows.map((r) => [r.id, r]));

test('each task lands in exactly one group, and what waits on a person goes first', () => {
  const rows = [
    row({ id: 'q' }),
    row({ id: 'w', runState: 'working' }),
    row({ id: 'r', phase: 'review' }),
    row({ id: 'a', phase: 'accept', waitReason: 'human_accept' }),
    row({ id: 'p', approved: false }),
    row({ id: 'f', waitReason: 'run_failed' }),
    row({ id: 'd', phase: 'done' }),
    row({ id: 's', phase: 'skipped', approved: false }),
  ];
  const g = grouped(rows);
  assert.deepEqual(g.needs.map((r) => r.id), ['a', 'p', 'f']);
  assert.deepEqual(g.working.map((r) => r.id), ['w', 'r']);
  assert.deepEqual(g.queued.map((r) => r.id), ['q']);
  assert.deepEqual(g.done.map((r) => r.id), ['d', 's']);
  assert.equal(Object.values(g).flat().length, rows.length);
});

test('a queued task names the unfinished tasks it waits for', () => {
  const t = translator('en');
  const a = row({ id: 'S01', runState: 'working' });
  const b = row({ id: 'S02', phase: 'done' });
  const c = row({ id: 'S03', needs: ['S01', 'S02'] });
  const byId = index([a, b, c]);
  assert.deepEqual(blockers(c, byId), ['S01']);
  assert.equal(standing(c, t, byId), 'Waits for S01');
  assert.equal(standing(row({ id: 'S04' }), t, byId), 'Queued');
});

test('an unknown code from a newer plugin is shown as itself rather than a missing key', () => {
  const t = translator('zh-CN');
  assert.equal(standing(row({ waitReason: 'brand_new_reason' }), t, new Map()), 'brand new reason');
});

test('who checked it: a person, the worker itself, or another agent', () => {
  const t = translator('zh-CN');
  assert.equal(who({ kind: 'human', id: 'owner' }, false, t), '人');
  assert.equal(who({ kind: 'agent', id: 'c1', agent: 'cx' }, true, t), '自验');
  assert.equal(who({ kind: 'agent', id: 'c2', agent: 'cc' }, false, t), '其他 agent cc');
  const chip = reviewChip(row({ phase: 'accept', review: { decision: 'reject', by: { kind: 'agent', id: 'c', agent: 'cc' }, self: true, at: 1 } }), translator('en'));
  assert.deepEqual(chip, { label: 'Rejected · self-checked', tone: 'err' });
  assert.equal(reviewChip(row({}), t), undefined);
});

test('the plugin decides which actions a row has, and none means none', () => {
  assert.deepEqual(actionsOf(row({ actions: ['accept', 'reject'] })), ['accept', 'reject']);
  assert.deepEqual(actionsOf(row({ phase: 'review', outputRev: 2 })), []);
});
