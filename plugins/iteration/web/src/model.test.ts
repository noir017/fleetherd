import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskRow } from './api.js';
import { translator } from './i18n.js';
import { actionsOf, blockers, grouped, moveTarget, needsPerson, reviewChip, standing, who } from './model.js';

const row = (over: Partial<TaskRow>): TaskRow => ({ id: 't1', title: 'x', phase: 'work', approved: true, revision: 1, ...over });
const index = (rows: TaskRow[]) => new Map(rows.map((r) => [r.id, r]));

test('each task lands in exactly one group, and what waits on a person goes first', () => {
  const rows = [
    row({ id: 'q' }),
    row({ id: 'w', runState: 'working' }),
    row({ id: 'r', phase: 'review' }),
    row({ id: 'a', phase: 'accept', waitReason: 'human_accept' }),
    row({ id: 'p', approved: false }),
    row({ id: 'quota', waitReason: 'quota' }),
    row({ id: 'down', waitReason: 'agents_unavailable' }),
    row({ id: 'd', phase: 'done' }),
    row({ id: 's', phase: 'skipped', approved: false }),
  ];
  const g = grouped(rows);
  assert.deepEqual(g.needs.map((r) => r.id), ['a', 'p']);
  assert.deepEqual(g.working.map((r) => r.id), ['w', 'r']);
  assert.deepEqual(g.queued.map((r) => r.id), ['q', 'quota', 'down']);
  assert.deepEqual(g.done.map((r) => r.id), ['d', 's']);
  assert.equal(Object.values(g).flat().length, rows.length);
});

test('a wait that clears by itself is not the person’s, and says what it waits for', () => {
  const t = translator('zh-CN');
  const r = row({ waitReason: 'quota' });
  assert.equal(needsPerson(r), false);
  assert.equal(standing(r, t, index([r]), 'zh-CN'), '等额度 · 恢复时间未知');
  const later = row({ waitReason: 'window', waitUntil: Date.now() + 3_600_000 });
  assert.match(standing(later, translator('en'), index([later]), 'en'), /^Waiting for working hours · back around /);
});

test('a queued task names the unfinished tasks it waits for', () => {
  const t = translator('en');
  const a = row({ id: 'S01', runState: 'working' });
  const b = row({ id: 'S02', phase: 'done' });
  const c = row({ id: 'S03', needs: ['S01', 'S02'] });
  const byId = index([a, b, c]);
  assert.deepEqual(blockers(c, byId), ['S01']);
  assert.equal(standing(c, t, byId, 'en'), 'Waits for S01');
  assert.equal(standing(row({ id: 'S04' }), t, byId, 'en'), 'Queued');
});

test('an unknown code from a newer plugin is shown as itself rather than a missing key', () => {
  const t = translator('zh-CN');
  assert.equal(standing(row({ waitReason: 'brand_new_reason' }), t, new Map(), 'zh-CN'), 'brand new reason');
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

test('the plugin decides which actions a row has; without its word only a verdict on the current output', () => {
  assert.deepEqual(actionsOf(row({ actions: ['accept', 'reject'] })), ['accept', 'reject']);
  assert.deepEqual(actionsOf(row({ phase: 'review', outputRev: 2 })), ['verify']);
  assert.deepEqual(actionsOf(row({ phase: 'work' })), []);
  assert.deepEqual(actionsOf(row({ phase: 'accept', outputRev: 1, review: { decision: 'pass', by: { kind: 'human', id: 'o' }, at: 1 } })), []);
});

test('a move is sent as the task it goes before, or none for the end', () => {
  const order = ['a', 'b', 'c', 'd'];
  assert.deepEqual(moveTarget(order, 'c', 'top'), { before: 'a' });
  assert.deepEqual(moveTarget(order, 'c', 'up'), { before: 'b' });
  assert.deepEqual(moveTarget(order, 'b', 'down'), { before: 'd' });
  assert.deepEqual(moveTarget(order, 'c', 'down'), {});
  assert.deepEqual(moveTarget(order, 'b', 'bottom'), {});
  assert.equal(moveTarget(order, 'a', 'up'), undefined);
  assert.equal(moveTarget(order, 'd', 'bottom'), undefined);
  assert.equal(moveTarget(order, 'zz', 'top'), undefined);
});

test('a task returned for a merge conflict is not Needs you and shows conflict resolution standing', () => {
  const active = row({ id: 'c1', phase: 'work', runState: 'working', delivery: { kind: 'conflict', target: 'main', conflict: { target: 'main', files: ['shared.txt'] } } });
  const queued = row({ id: 'c2', phase: 'work', delivery: { kind: 'conflict', target: 'main', conflict: { target: 'main', files: ['shared.txt'] } } });
  assert.equal(needsPerson(active), false);
  assert.equal(needsPerson(queued), false);
  const g = grouped([active, queued]);
  assert.deepEqual(g.needs, []);
  assert.deepEqual(g.working.map((r) => r.id), ['c1']);
  assert.deepEqual(g.queued.map((r) => r.id), ['c2']);
  assert.equal(standing(active, translator('zh-CN'), new Map(), 'zh-CN'), '解决合入冲突中');
  assert.equal(standing(queued, translator('zh-CN'), new Map(), 'zh-CN'), '待解决合入冲突');
  assert.equal(standing(active, translator('en'), new Map(), 'en'), 'Resolving merge conflict');
  assert.equal(standing(queued, translator('en'), new Map(), 'en'), 'Queued to resolve conflict');
});

test('a task returned for pre-merge check failure stays out of Needs you, while check_env and check_denied enter Needs you', () => {
  const active = row({ id: 'ck1', phase: 'work', runState: 'working', delivery: { kind: 'check_failed', target: 'main', checkFailure: { target: 'main', command: 'npm test', exitCode: 1 } } });
  const queued = row({ id: 'ck2', phase: 'work', delivery: { kind: 'check_failed', target: 'main', checkFailure: { target: 'main', command: 'npm test', exitCode: 1 } } });
  const envErr = row({ id: 'ck3', phase: 'deliver', waitReason: 'check_env' });
  const denied = row({ id: 'ck4', phase: 'deliver', waitReason: 'check_denied' });
  assert.equal(needsPerson(active), false);
  assert.equal(needsPerson(queued), false);
  assert.equal(needsPerson(envErr), true);
  assert.equal(needsPerson(denied), true);
  const g = grouped([active, queued, envErr, denied]);
  assert.deepEqual(g.needs.map((r) => r.id), ['ck3', 'ck4']);
  assert.deepEqual(g.working.map((r) => r.id), ['ck1']);
  assert.deepEqual(g.queued.map((r) => r.id), ['ck2']);
  assert.equal(standing(active, translator('zh-CN'), new Map(), 'zh-CN'), '修复合入前检查失败中');
  assert.equal(standing(queued, translator('zh-CN'), new Map(), 'zh-CN'), '待修复合入前检查');
  assert.equal(standing(active, translator('en'), new Map(), 'en'), 'Fixing pre-merge check failure');
  assert.equal(standing(queued, translator('en'), new Map(), 'en'), 'Queued to fix pre-merge check');
  assert.equal(standing(envErr, translator('en'), new Map(), 'en'), 'Pre-merge check environment error');
  assert.equal(standing(denied, translator('en'), new Map(), 'en'), 'Check command not authorized');
});

test('quota and agent unavailability waits stay out of Needs you and show recovery time or unknown in zh and en', () => {
  const ts = Date.UTC(2026, 5, 1, 14, 30);
  const withTime = row({ id: 'q1', phase: 'work', waitReason: 'quota', waitUntil: ts });
  const noTime = row({ id: 'q2', phase: 'review', waitReason: 'quota' });
  const unavail = row({ id: 'q3', phase: 'work', waitReason: 'agents_unavailable' });
  assert.equal(needsPerson(withTime), false);
  assert.equal(needsPerson(noTime), false);
  assert.equal(needsPerson(unavail), false);
  const g = grouped([withTime, noTime, unavail]);
  assert.equal(g.needs.length, 0);

  assert.match(standing(withTime, translator('zh-CN'), new Map(), 'zh-CN'), /^等额度 · 约 /);
  assert.equal(standing(noTime, translator('zh-CN'), new Map(), 'zh-CN'), '等额度 · 恢复时间未知');
  assert.equal(standing(unavail, translator('zh-CN'), new Map(), 'zh-CN'), '候选都不可用，等恢复 · 恢复时间未知');

  assert.match(standing(withTime, translator('en'), new Map(), 'en'), /^Waiting for quota · back around /);
  assert.equal(standing(noTime, translator('en'), new Map(), 'en'), 'Waiting for quota · recovery time unknown');
  assert.equal(standing(unavail, translator('en'), new Map(), 'en'), 'No candidate is available; waiting · recovery time unknown');
});

test('finished tasks ignore stale waitReason while unfinished tasks still show it', () => {
  const done = row({ id: 'd1', phase: 'done', waitReason: 'run_failed' });
  const cancelled = row({ id: 'd2', phase: 'cancelled', waitReason: 'run_failed' });
  const skipped = row({ id: 'd3', phase: 'skipped', waitReason: 'run_failed' });
  const active = row({ id: 'w1', phase: 'work', waitReason: 'run_failed' });

  assert.equal(needsPerson(done), false);
  assert.equal(needsPerson(cancelled), false);
  assert.equal(needsPerson(skipped), false);
  assert.equal(needsPerson(active), true);

  assert.equal(standing(done, translator('zh-CN'), new Map(), 'zh-CN'), '已完成');
  assert.equal(standing(cancelled, translator('zh-CN'), new Map(), 'zh-CN'), '已取消');
  assert.equal(standing(skipped, translator('zh-CN'), new Map(), 'zh-CN'), '已跳过');
  assert.equal(standing(active, translator('zh-CN'), new Map(), 'zh-CN'), '执行没成功');

  assert.equal(standing(done, translator('en'), new Map(), 'en'), 'Done');
  assert.equal(standing(cancelled, translator('en'), new Map(), 'en'), 'Cancelled');
  assert.equal(standing(skipped, translator('en'), new Map(), 'en'), 'Skipped');
  assert.equal(standing(active, translator('en'), new Map(), 'en'), 'The run did not succeed');
});

test('stuck task handled by main agent stays out of Needs you and shows main agent handling in zh and en', () => {
  const handling = row({ id: 'mh1', phase: 'work', waitReason: 'run_failed', managerHandling: true });
  const settled = row({ id: 'mh2', phase: 'work', waitReason: 'run_failed', managerHandling: false });
  assert.equal(needsPerson(handling), false);
  assert.equal(needsPerson(settled), true);
  const g = grouped([handling, settled]);
  assert.deepEqual(g.needs.map((r) => r.id), ['mh2']);
  assert.deepEqual(g.working.map((r) => r.id), ['mh1']);
  assert.equal(standing(handling, translator('zh-CN'), new Map(), 'zh-CN'), '主 Agent 处理中');
  assert.equal(standing(handling, translator('en'), new Map(), 'en'), 'Main agent handling');
  assert.equal(standing(settled, translator('zh-CN'), new Map(), 'zh-CN'), '执行没成功');
  assert.equal(standing(settled, translator('en'), new Map(), 'en'), 'The run did not succeed');
});
