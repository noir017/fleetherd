import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOARD_COLUMN_ORDER,
  DEFAULT_COLUMN_PAGE_SIZE,
  filterBoardColumns,
  formatResumeTime,
  nextColumnLimit,
  normalizePriority,
  orderBoardColumns,
  sliceColumnTasks,
  type BoardColumnView,
  type BoardTaskCard,
} from './board-state.js';

function makeCard(overrides: Partial<BoardTaskCard> = {}): BoardTaskCard {
  return {
    id: 'T1',
    title: 'Implement feature',
    status: 'queued',
    column: 'queued',
    priority: 10,
    seq: 1,
    version: 1,
    currentAttempt: 0,
    source: 'manual',
    kind: 'code',
    canAccept: false,
    canReject: false,
    canMarkHumanConfirm: true,
    canReorder: true,
    canSkip: true,
    canReopen: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('orderBoardColumns always places waiting_human first and fills missing columns', () => {
  const input: BoardColumnView[] = [
    { id: 'done', count: 1, tasks: [makeCard({ id: 'T9', column: 'done', status: 'accepted' })] },
    { id: 'waiting_human', count: 1, tasks: [makeCard({ id: 'T1', column: 'waiting_human', status: 'pending_accept' })] },
  ];
  const ordered = orderBoardColumns(input);
  assert.deepEqual(
    ordered.map((c) => c.id),
    [...BOARD_COLUMN_ORDER],
  );
  assert.equal(ordered[0]?.id, 'waiting_human');
  assert.equal(ordered[0]?.count, 1);
  assert.equal(ordered[5]?.id, 'done');
  assert.equal(ordered[5]?.count, 1);
  assert.equal(ordered[1]?.count, 0);
});

test('filterBoardColumns supports search, needs_recheck, human_marked, and column focus', () => {
  const columns: BoardColumnView[] = [
    {
      id: 'waiting_human',
      count: 2,
      tasks: [
        makeCard({
          id: 'T1',
          title: 'Auth middleware',
          column: 'waiting_human',
          humanConfirmMarked: true,
          activeAgentId: 'worker-alpha',
        }),
        makeCard({
          id: 'T2',
          title: 'Billing export',
          column: 'waiting_human',
          needsRecheck: true,
        }),
      ],
    },
    {
      id: 'queued',
      count: 1,
      tasks: [makeCard({ id: 'T3', title: 'Auth tests', column: 'queued' })],
    },
  ];

  const byQuery = filterBoardColumns(columns, 'auth', 'all');
  assert.equal(byQuery.find((c) => c.id === 'waiting_human')?.count, 1);
  assert.equal(byQuery.find((c) => c.id === 'queued')?.count, 1);

  const byRecheck = filterBoardColumns(columns, '', 'needs_recheck');
  assert.equal(byRecheck.find((c) => c.id === 'waiting_human')?.tasks[0]?.id, 'T2');
  assert.equal(byRecheck.find((c) => c.id === 'queued')?.count, 0);

  const byHuman = filterBoardColumns(columns, '', 'human_marked', 'waiting_human');
  assert.equal(byHuman.length, 1);
  assert.equal(byHuman[0]?.tasks.length, 1);
  assert.equal(byHuman[0]?.tasks[0]?.id, 'T1');
});

test('sliceColumnTasks windows 350 tasks cleanly and expands in pages', () => {
  const many = Array.from({ length: 350 }, (_, idx) =>
    makeCard({ id: `Q${idx + 1}`, title: `Queued item ${idx + 1}`, seq: idx + 1 }),
  );
  const first = sliceColumnTasks(many, DEFAULT_COLUMN_PAGE_SIZE);
  assert.equal(first.visible.length, DEFAULT_COLUMN_PAGE_SIZE);
  assert.equal(first.hiddenCount, 350 - DEFAULT_COLUMN_PAGE_SIZE);
  assert.equal(first.total, 350);

  const nextLimit = nextColumnLimit(DEFAULT_COLUMN_PAGE_SIZE, 50);
  const second = sliceColumnTasks(many, nextLimit);
  assert.equal(second.visible.length, DEFAULT_COLUMN_PAGE_SIZE + 50);
  assert.equal(second.hiddenCount, 350 - (DEFAULT_COLUMN_PAGE_SIZE + 50));

  const all = sliceColumnTasks(many, 500);
  assert.equal(all.visible.length, 350);
  assert.equal(all.hiddenCount, 0);
});

test('formatResumeTime formats relative zh-CN and en labels', () => {
  const now = Date.UTC(2026, 5, 1, 10, 0, 0);
  const in25m = now + 25 * 60_000;
  const in2h15m = now + 135 * 60_000;

  assert.match(formatResumeTime(in25m, now, 'zh-CN'), /25 分钟后/);
  assert.match(formatResumeTime(in25m, now, 'en'), /in 25m/);
  assert.match(formatResumeTime(in2h15m, now, 'zh-CN'), /2 小时 15 分钟后/);
  assert.match(formatResumeTime(in2h15m, now, 'en'), /in 2h 15m/);
  assert.equal(formatResumeTime(now - 1000, now, 'zh-CN'), '即将恢复');
  assert.equal(formatResumeTime(0, now, 'en'), '');
});

test('normalizePriority clamps invalid or out-of-range inputs', () => {
  assert.equal(normalizePriority('42', 0), 42);
  assert.equal(normalizePriority('  -15 ', 0), -15);
  assert.equal(normalizePriority('99999', 0), 999);
  assert.equal(normalizePriority('-99999', 0), -999);
  assert.equal(normalizePriority('abc', 12), 12);
});
