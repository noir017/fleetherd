import { afterEach, describe, expect, it } from 'vitest';
import type { SchedulePanelTask } from '../../../../workbench.js';
import { setLocale } from '../../i18n/index.js';
import {
  buildFilterGroups,
  filterAndSortTasks,
  groupTasks,
  taskAgentOf,
  taskFailStreak,
  taskRecentRuns,
} from './helpers.js';

function makeTask(overrides: Partial<SchedulePanelTask> = {}): SchedulePanelTask {
  return {
    id: 't1',
    name: 'daily-check',
    tags: [],
    createdAt: 1700000000000,
    state: 'active',
    when: '0 8 * * * (UTC)',
    run: 'coder · new session',
    target: 'web:main/top1',
    runs: 1,
    running: false,
    detail: 'Check build status',
    kind: 'agent',
    agent: 'coder',
    recent: [],
    failStreak: 0,
    ...overrides,
  };
}

describe('features/schedules helpers', () => {
  afterEach(() => {
    setLocale('en');
  });

  it('groups by first tag alphabetically with uncategorized at the end and ended separated at the bottom', () => {
    const tasks = [
      makeTask({ id: 't1', name: 'untagged-job', tags: [] }),
      makeTask({ id: 't2', name: 'ops-backup', tags: ['ops', 'ci'], failStreak: 2, recent: ['failed', 'failed'] }),
      makeTask({ id: 't3', name: 'ci-lint', tags: ['ci', 'ops'] }),
      makeTask({ id: 't4', name: 'ci-done', tags: ['ci'], state: 'done' }),
      makeTask({ id: 't5', name: 'old-expired', tags: ['ops'], state: 'expired', failStreak: 1, recent: ['failed'] }),
    ];

    const res = groupTasks(tasks, 'tag');
    expect(res.flat).toEqual([]);
    expect(res.groups.map((g) => ({ key: g.key, label: g.label, ids: g.items.map((x) => x.id), failing: g.failing }))).toEqual([
      { key: 'tag:ci', label: 'ci', ids: ['t3'], failing: 0 },
      { key: 'tag:ops', label: 'ops', ids: ['t2'], failing: 1 },
      { key: 'tag:__untagged__', label: 'Uncategorized', ids: ['t1'], failing: 0 },
    ]);
    expect(res.ended?.key).toBe('ended');
    expect(res.ended?.items.map((x) => x.id)).toEqual(['t4', 't5']);
    expect(res.ended?.failing).toBe(1);
  });

  it('groups by kind, by agent (with bash at the end), and supports flat none mode while still folding ended', () => {
    const tasks = [
      makeTask({ id: 'a1', name: 'review', kind: 'agent', agent: 'reviewer' }),
      makeTask({ id: 'b1', name: 'disk-free', kind: 'bash', agent: undefined, run: 'bash · 1m · myhost' }),
      makeTask({ id: 'a2', name: 'build', kind: 'agent', agent: 'alpha' }),
      makeTask({ id: 'e1', name: 'finished', kind: 'agent', agent: 'alpha', state: 'done' }),
    ];

    const byKind = groupTasks(tasks, 'kind');
    expect(byKind.groups.map((g) => ({ key: g.key, ids: g.items.map((x) => x.id) }))).toEqual([
      { key: 'kind:agent', ids: ['a1', 'a2'] },
      { key: 'kind:bash', ids: ['b1'] },
    ]);
    expect(byKind.ended?.items.map((x) => x.id)).toEqual(['e1']);

    const byAgent = groupTasks(tasks, 'agent');
    expect(byAgent.groups.map((g) => ({ key: g.key, ids: g.items.map((x) => x.id) }))).toEqual([
      { key: 'agent:alpha', ids: ['a2'] },
      { key: 'agent:reviewer', ids: ['a1'] },
      { key: 'agent:__bash__', ids: ['b1'] },
    ]);
    expect(byAgent.ended?.items.map((x) => x.id)).toEqual(['e1']);

    const flat = groupTasks(tasks, 'none');
    expect(flat.groups).toEqual([]);
    expect(flat.flat.map((x) => x.id)).toEqual(['a1', 'b1', 'a2']);
    expect(flat.ended?.items.map((x) => x.id)).toEqual(['e1']);
  });

  it('orders tag groups the way the index bar reads them, Han tags under their pinyin initial and tail groups under #', () => {
    const tasks = [
      makeTask({ id: 'z', tags: ['zeta'] }),
      makeTask({ id: 'j', tags: ['交易'] }),
      makeTask({ id: 'o', tags: ['Ops'] }),
      makeTask({ id: 'a', tags: ['alpha'] }),
      makeTask({ id: 'n', tags: ['2026'] }),
      makeTask({ id: 'u', tags: [] }),
      makeTask({ id: 'e', tags: ['alpha'], state: 'done' }),
    ];
    const res = groupTasks(tasks, 'tag');
    expect(res.groups.map((g) => [g.label, g.indexKey])).toEqual([
      ['alpha', 'A'],
      ['交易', 'J'],
      ['Ops', 'O'],
      ['zeta', 'Z'],
      ['2026', '#'],
      ['Uncategorized', '#'],
    ]);
    expect(res.ended?.indexKey).toBe('#');
  });

  it('preserves intra-group sort order from filterAndSortTasks', () => {
    const tasks = [
      makeTask({ id: 'later', name: 'later', tags: ['ci'], nextAt: 2000 }),
      makeTask({ id: 'sooner', name: 'sooner', tags: ['ci'], nextAt: 1000 }),
    ];
    const sorted = filterAndSortTasks(tasks, { q: '', sel: {}, sort: 'next', dir: 'asc' }, []);
    const grouped = groupTasks(sorted, 'tag');
    expect(grouped.groups[0]?.items.map((x) => x.id)).toEqual(['sooner', 'later']);
  });

  it('includes failing status count in buildFilterGroups and filters by failing', () => {
    const tasks = [
      makeTask({ id: 'ok', state: 'active', failStreak: 0, recent: ['ok'] }),
      makeTask({ id: 'bad', state: 'active', failStreak: 3, recent: ['failed', 'failed', 'failed'] }),
      makeTask({ id: 'interrupted', state: 'active', failStreak: 0, recent: ['interrupted', 'failed'] }),
      makeTask({ id: 'paused-bad', state: 'paused', failStreak: 1, recent: ['failed'] }),
    ];

    const groups = buildFilterGroups(tasks);
    const statusOpts = groups.find((g) => g.id === 'status')?.options ?? [];
    expect(statusOpts.find((o) => o.value === 'failing')?.count).toBe(2);

    const onlyFailing = filterAndSortTasks(tasks, { q: '', sel: { status: ['failing'] }, sort: 'status', dir: 'asc' }, []);
    expect(onlyFailing.map((t) => t.id)).toEqual(['bad', 'paused-bad']);
  });

  it('falls back cleanly when optional recent, failStreak, or agent fields are omitted', () => {
    const legacy = makeTask({
      agent: undefined,
      run: 'planner · daily session',
      recent: undefined,
      failStreak: undefined,
      last: { at: 1700000000000, atText: 'today', status: 'failed' },
    });
    expect(taskAgentOf(legacy)).toBe('planner');
    expect(taskRecentRuns(legacy)).toEqual(['failed']);
    expect(taskFailStreak(legacy)).toBe(1);
  });
});
