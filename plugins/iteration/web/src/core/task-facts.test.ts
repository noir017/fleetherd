import assert from 'node:assert/strict';
import test from 'node:test';
import '../i18n/iter.js';
import '../i18n/wait.js';
import type { BoardTaskCard } from './board-state.js';
import type { PendingDecisionItem } from './d2c-state.js';
import { translate } from './i18n.js';
import { formatResumeTime } from './lifecycle.js';
import { matchesTaskFilter, normalizePriority } from './board-state.js';
import { needsLines, rowState, sectionOf, stageFacts, titleTarget } from './task-facts.js';
import { todoWhy } from './todo.js';

const zh = (k: string, v?: Record<string, string | number>) => translate('zh-CN', k, v);
const en = (k: string, v?: Record<string, string | number>) => translate('en', k, v);

function card(over: Partial<BoardTaskCard> = {}): BoardTaskCard {
  return {
    id: 'S01',
    title: 'Unify dependency parsing',
    status: 'queued',
    column: 'queued',
    priority: 0,
    seq: 1,
    version: 3,
    currentAttempt: 0,
    source: 'manual',
    kind: 'code',
    canAccept: false,
    canReject: false,
    canMarkHumanConfirm: false,
    canReorder: true,
    canSkip: true,
    canReopen: false,
    updatedAt: 1,
    ...over,
  };
}

// S01: the agent said in its conversation that it committed and the tests passed, then could not call the
// delivery tool. The plugin knows only that it asked for the result and none came, and where git stands.
const s01 = card({
  status: 'blocked',
  column: 'waiting_human',
  currentAttempt: 1,
  canReopen: true,
  canSkip: true,
  headCommit: '7c6c01c6aa',
  changedFileCount: 4,
  lastRun: { attemptNo: 1, agentId: 'gwt', topicId: 'c40885d3', state: 'failed', outcomeReason: 'missing_receipt_exhausted', delivered: false },
});

test('a run whose result never came is not delivered, checked or merged, whatever git shows', () => {
  const facts = stageFacts(s01, zh).map((f) => f.text);
  assert.deepEqual(facts, ['第 1 次执行：插件没有收到交付', '催过交付，仍然没有收到', '工作区停在 7c6c01c6 · 改动 4 个文件']);
  assert.ok(!facts.some((f) => f.includes('验收') || f.includes('合并')));
  assert.equal(rowState(s01, zh).text, '交付受阻');
  assert.deepEqual(titleTarget(s01), { topicId: 'c40885d3' });
});

test('a row that needs the person leads with the specific reason, not the generic one, and says it once', () => {
  const stuck = card({ ...s01, lastRun: { ...s01.lastRun!, attemptNo: 4 }, waitingSummary: 'waiting_human_failed' });
  const lines = needsLines(stuck, zh);
  assert.equal(lines.headline, '插件没有收到交付 · 催过交付，仍然没有收到');
  assert.deepEqual(lines.facts.map((f) => f.text), ['第 4 次执行', '工作区停在 7c6c01c6 · 改动 4 个文件']);
  assert.ok(!lines.facts.some((f) => f.text.includes('没有收到')));
  assert.equal(lines.note, '试了几次都没做成，重开或者跳过。');
  // Only a generic reason known: no headline, the known facts only.
  const vague = needsLines(card({ status: 'blocked', column: 'waiting_human', waitingSummary: 'waiting_human_failed' }), zh);
  assert.equal(vague.headline, '');
  assert.equal(vague.note, '试了几次都没做成，重开或者跳过。');
  // A reason that does say why stays first.
  const noManager = needsLines(card({ status: 'blocked', column: 'waiting_human', waitingSummary: 'waiting_human_no_manager' }), zh);
  assert.match(noManager.headline, /返工次数用完了/);
  assert.equal(noManager.note, '');
});

test('a reason the plugin does not know is not turned into a stage', () => {
  const vague = card({ ...s01, lastRun: { ...s01.lastRun!, outcomeReason: 'something_new' } });
  const facts = stageFacts(vague, en).map((f) => f.text);
  assert.deepEqual(facts, ['Run 1: no result reached the plugin', 'worktree at 7c6c01c6 · 4 file(s) changed']);
  assert.equal(rowState(vague, en).text, 'Stuck');
});

test('delivery, check and merge are said apart, each from its own record', () => {
  const done = card({
    status: 'accepted',
    column: 'done',
    lastRun: { attemptNo: 2, state: 'succeeded', delivered: true, summary: 'Wrote it' },
    verificationOutcome: 'passed',
    acceptStatus: 'accepted',
    landingStatus: 'succeeded',
  });
  assert.deepEqual(
    stageFacts(done, en).map((f) => f.text),
    ['Run 2: result received', 'Check passed', 'Merged'],
  );
  const notLanded = card({ ...done, landingStatus: 'skipped' });
  assert.equal(stageFacts(notLanded, en).at(-1)?.text, 'Accepted');
});

test('every task is listed once, and what waits for the person goes first', () => {
  assert.equal(sectionOf(s01, new Set()), 'needs');
  assert.equal(sectionOf(card({ status: 'running', column: 'running' }), new Set(['S01'])), 'needs');
  assert.equal(sectionOf(card({ status: 'running', column: 'running' }), new Set()), 'doing');
  assert.equal(sectionOf(card({ status: 'accepted', column: 'done' }), new Set()), 'done');
  assert.equal(sectionOf(card({ status: 'queued', column: 'blocked', dependsOn: ['S02'] }), new Set()), 'queue');
  assert.equal(rowState(card({ dependsOn: ['S02'] }), zh).text, '等待 S02');
  assert.equal(sectionOf(card({ status: 'pending_approval', column: 'waiting_human' }), new Set()), 'queue');
});

test('a task never run opens in place; one run without a conversation says so', () => {
  assert.deepEqual(titleTarget(card()), { none: 'never_run' });
  assert.deepEqual(titleTarget(card({ currentAttempt: 1 })), { none: 'no_topic' });
});

test('search and filters, order clamping', () => {
  const c = card({ title: 'Auth middleware', needsRecheck: true, activeAgentId: 'worker-alpha' });
  assert.equal(matchesTaskFilter(c, 'auth', 'all'), true);
  assert.equal(matchesTaskFilter(c, 'alpha', 'needs_recheck'), true);
  assert.equal(matchesTaskFilter(c, '', 'human_marked'), false);
  assert.equal(normalizePriority('99999', 0), 999);
  assert.equal(normalizePriority('abc', 12), 12);
});

test('resume times read in both languages', () => {
  const now = Date.UTC(2026, 5, 1, 10, 0, 0);
  assert.match(formatResumeTime(now + 25 * 60_000, now, zh), /25 分钟后/);
  assert.match(formatResumeTime(now + 135 * 60_000, now, en), /in 2 h 15 min/);
  assert.equal(formatResumeTime(now - 1000, now, zh), '马上');
  assert.equal(formatResumeTime(0, now, en), '');
});

test('a blocked to-do keeps its detail when it has a wait code', () => {
  const item: PendingDecisionItem = {
    id: 'blocked:it1:t1',
    kind: 'blocked',
    iterationId: 'it1',
    iterationTitle: 'Iter 1',
    taskId: 't1',
    taskTitle: 'Write FAQ',
    summary: 'Choose tone',
    waitCode: 'waiting_human_no_manager',
    detail: 'Pick formal or casual tone',
    canInline: true,
    createdAt: 1,
  };
  const lines = todoWhy(item, zh);
  assert.ok(lines.some((l) => l.includes('Pick formal or casual tone')), JSON.stringify(lines));
  assert.ok(lines.some((l) => l.includes('Choose tone')), JSON.stringify(lines));
});
