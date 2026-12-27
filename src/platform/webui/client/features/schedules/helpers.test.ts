import { afterEach, describe, expect, it } from 'vitest';
import { buildTask } from '../../../../../core/schedule.js';
import type { SchedulePanelFormContext, SchedulePanelTask } from '../../../../workbench.js';
import { setLocale } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import {
  aboveFold,
  buildFilterGroups,
  buildTaskEditDiff,
  comesBackLate,
  createNewTaskDetail,
  filterAndSortTasks,
  groupSessionsByTask,
  groupTasks,
  initialFormValues,
  parseDurationInput,
  parsePriorityInput,
  taskAgentOf,
  taskFailStreak,
  taskRecentRuns,
  type TaskFormValues,
} from './helpers.js';
import type { TaskPageDetail } from './types.js';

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

  it('puts one-time background commands, running or ended, in a folded group of their own before Ended', () => {
    const bg = { kind: 'bash' as const, agent: undefined, at: 1700000000000, wakeOn: 'any' };
    const tasks = [
      makeTask({ id: 'a1', tags: ['ci'] }),
      makeTask({ id: 'g1', ...bg, running: true }),
      makeTask({ id: 'g2', ...bg, state: 'done', failStreak: 1, recent: ['failed'] }),
      // A waking task on a schedule is a task someone keeps; a one-time one that wakes nobody is too.
      makeTask({ id: 'w1', kind: 'bash', agent: undefined, cron: '*/5 * * * *', wakeOn: 'nonzero' }),
      makeTask({ id: 'o1', kind: 'bash', agent: undefined, at: 1700000000000, state: 'done' }),
    ];
    for (const by of ['tag', 'none'] as const) {
      const res = groupTasks(tasks, by);
      expect(res.background).toMatchObject({ key: 'background', label: 'Background commands', indexKey: '#', folded: true, ended: false, failing: 1 });
      expect(res.background?.items.map((x) => x.id)).toEqual(['g1', 'g2']);
      expect(res.ended?.items.map((x) => x.id)).toEqual(['o1']);
      expect([...res.flat, ...res.groups.flatMap((g) => g.items)].map((x) => x.id)).toEqual(['a1', 'w1']);
    }
    expect(groupTasks(tasks.slice(0, 1), 'tag').background).toBeNull();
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

  it('groups run topics by task, highest priority first, then the task that ran last', () => {
    const run = (id: string, title: string, lastAt: number, task?: string): TopicInfo => ({ id, title, lastAt, scheduled: true, ...(task ? { task } : {}) });
    const tasks = [
      makeTask({ id: 'hi', name: 'Holdings', priority: 2 }),
      makeTask({ id: 'mid', name: 'Patrol' }),
      makeTask({ id: 'log', name: 'Radar', priority: -1, kind: 'bash' }),
    ];
    const roots = [
      run('r1', '[coder] ⏰ Radar · 2026-12-17', 500, 'log'),
      run('r2', '[coder] ⏰ Patrol · 2026-12-17 10:00', 400, 'mid'),
      run('r3', '[coder] ⏰ Holdings · 2026-12-16', 100, 'hi'),
      run('r4', '[coder] ⏰ Holdings · 2026-12-17', 300, 'hi'),
      // From before the task id was recorded: found by the name in its title.
      run('r5', '[coder] ⏰ Patrol · 2026-12-15 10:00', 50),
      // A task that is gone, and one that never had a record here.
      run('r6', '[helper] ⏰ Old watch · 2026-12-17', 600, 'gone1'),
    ];
    const groups = groupSessionsByTask(roots, tasks);
    expect(groups.map((g) => [g.key, g.label, g.priority, g.items.map((t) => t.id)])).toEqual([
      ['task:hi', 'Holdings', 2, ['r4', 'r3']],
      ['task:gone1', 'Old watch', 0, ['r6']],
      ['task:mid', 'Patrol', 0, ['r2', 'r5']],
      ['task:log', 'Radar', -1, ['r1']],
    ]);
    expect(groups.find((g) => g.key === 'task:gone1')?.gone).toBe(true);
    expect(groups.find((g) => g.key === 'task:log')?.bash).toBe(true);
    // Before the list loads nothing is called deleted, and nothing has a priority yet.
    const loading = groupSessionsByTask(roots, null);
    expect(loading.some((g) => g.gone)).toBe(false);
    expect(loading.every((g) => g.priority === 0)).toBe(true);
  });

  it('orders the tasks by the last run somebody was told of, so a run nobody was told of moves no group', () => {
    const run = (id: string, title: string, lastAt: number, task: string): TopicInfo => ({ id, title, lastAt, scheduled: true, task });
    const quiet = (id: string, at: number, task: string): TopicInfo => ({ ...run(id, `[coder] ⏰ ${task} · 2026-12-17`, at, task), quiet: true }) as TopicInfo;
    const roots = [
      run('told-old', '[coder] ⏰ often · 2026-12-16', 100, 'often'),
      quiet('q1', 900, 'often'),
      run('told-new', '[coder] ⏰ daily · 2026-12-17', 500, 'daily'),
      quiet('q2', 950, 'zz'),
      quiet('q3', 990, 'aa'),
    ];
    const order = (list: readonly TopicInfo[]) => groupSessionsByTask(list, null).map((g) => g.key);
    expect(order(roots)).toEqual(['task:daily', 'task:often', 'task:aa', 'task:zz']);
    // Another quiet run of the last one changes nothing; the newest still heads its own group.
    expect(order([...roots, quiet('q4', 999, 'zz')])).toEqual(order(roots));
    expect(groupSessionsByTask(roots, null)[1]!.items.map((t) => t.id)).toEqual(['q1', 'told-old']);
  });

  it('folds below the threshold, and nothing when it is off', () => {
    expect(aboveFold(-1, 0)).toBe(false);
    expect(aboveFold(0, 0)).toBe(true);
    expect(aboveFold(-100, null)).toBe(true);
    expect(aboveFold(4, 5)).toBe(false);
  });

  it('sorts tasks by priority, highest first, keeping the list order among equals', () => {
    const tasks = [makeTask({ id: 'a' }), makeTask({ id: 'b', priority: 3 }), makeTask({ id: 'c', priority: -2 }), makeTask({ id: 'd' })];
    const ids = (dir: 'asc' | 'desc') => filterAndSortTasks(tasks, { q: '', sel: {}, sort: 'priority', dir }, []).map((t) => t.id);
    expect(ids('asc')).toEqual(['b', 'a', 'd', 'c']);
    expect(ids('desc')).toEqual(['c', 'a', 'd', 'b']);
  });

  describe('a fixed session that comes back to its conversation long after', () => {
    const NOW = Date.UTC(2026, 8, 30, 2, 0, 0); // 10:00 in Shanghai
    const HOUR = 3_600_000;
    const form = {
      agents: ['cc'],
      agentHosts: {},
      hosts: [],
      channels: [],
      shapes: { new: ['agent', 'at'], daily: ['agent'], fixed: ['agent', 'at'], bash: ['cwd', 'at'] },
      tz: 'Asia/Shanghai',
      agent: 'cc',
      keepContextMs: 50 * 60_000,
    } as unknown as SchedulePanelFormContext;
    const topics = [{ id: 't1', title: 'one', lastAt: NOW }, { id: 't2', title: 'two', lastAt: NOW }] as TopicInfo[];
    const late = (values: Partial<TaskFormValues>, detail = createNewTaskDetail(form), now = NOW): boolean =>
      comesBackLate(detail, { ...initialFormValues(detail, topics, 't1'), session: 'fixed', ...values }, topics, now);
    const at = (wall: string): Partial<TaskFormValues> => ({ whenMode: 'at', at: `2026-09-30T${wall}` });

    it('is what the gateway would ask an agent the reason for', () => {
      const target = { platform: 'web', address: { channel: 'main', thread: 't1' } };
      const from = { key: 'web#main#t1', platform: 'web', agent: 'cc' };
      const asked = (when: { at?: string; cron?: string }): boolean =>
        !buildTask(
          { prompt: 'x', ...when },
          { now: NOW, id: 'a1b2c3', defaultTz: form.tz, agents: ['cc'], from, target, canOpenTopic: true, targetConversation: { key: from.key }, longGap: { limitMs: form.keepContextMs, asker: 'agent' } },
        ).ok;
      const crons = ['*/30 * * * *', '* * * * *', '0 */3 * * *', '15 * * * *', '*/30 10-12 * * *', '30 10 * * *; 0 11 * * *; 30 11 * * *', '0 9 * * *'];
      expect(crons.map((cron) => [cron, late({ cron })])).toEqual(crons.map((cron) => [cron, asked({ cron })]));
      expect(crons.map((cron) => late({ cron }))).toEqual([false, false, true, true, true, false, true]);
      const times = ['10:10', '10:50', '10:51', '13:00'];
      expect(times.map((t) => late(at(t)))).toEqual(times.map((t) => asked({ at: `2026-09-30 ${t}` })));
      expect(times.map((t) => late(at(t)))).toEqual([false, false, true, true]);
    });

    it('is read in the zone the form names, and not at all where the time is not one yet', () => {
      expect(late({ ...at('11:10'), tz: 'Asia/Tokyo' })).toBe(false);
      expect(late({ ...at('11:10'), tz: 'Asia/Shanghai' })).toBe(true);
      for (const values of [{ cron: '' }, { cron: '0 */3 *' }, at(''), at('09:00'), { cron: '0 */3 * * *', tz: 'Nowhere' }]) {
        expect(late(values as Partial<TaskFormValues>), JSON.stringify(values)).toBe(false);
      }
    });

    it('is no other session, no command, and nothing under a longer limit or none', () => {
      const cron = '0 */3 * * *';
      expect(late({ cron, session: 'new' })).toBe(false);
      expect(late({ cron, session: 'daily' })).toBe(false);
      expect(late({ cron, kind: 'bash', bashSession: 'fixed', wake: true })).toBe(false);
      expect(late(at('13:00'), createNewTaskDetail({ ...form, keepContextMs: 4 * HOUR }))).toBe(false);
      expect(late(at('13:00'), createNewTaskDetail({ ...form, keepContextMs: 0 }))).toBe(false);
      const { keepContextMs: _none, ...older } = form;
      expect(late(at('13:00'), createNewTaskDetail(older as SchedulePanelFormContext))).toBe(false);
    });

    it('looks at the window the task has left, and at a new one once it is moved', () => {
      const task = makeTask({ id: 'f1', session: 'fixed', targetTopic: 't1', expiresAt: NOW + 2 * HOUR });
      const fields = { name: 'f', cron: '*/30 10-12 * * *', tz: form.tz, prompt: 'x', agent: 'cc', session: 'fixed', target: 'web:main/t1' };
      const detail = { ...createNewTaskDetail(form), task, fields } as TaskPageDetail;
      expect(late({}, detail)).toBe(false);
      expect(late({ targetKind: 'topic:t2' }, detail)).toBe(true);
    });
  });

  it('reads the form priority as a whole number, empty as 0, and sends it only when it changed', () => {
    expect(parsePriorityInput(' -3 ')).toBe(-3);
    expect(parsePriorityInput('')).toBe(0);
    expect(parsePriorityInput('1.5')).toBeNull();
    expect(parsePriorityInput('high')).toBeNull();
    const detail = {
      task: makeTask({ id: 'p1', priority: 2 }),
      agents: ['coder'],
      agentHosts: {},
      hosts: [],
      channels: [],
      shapes: { new: ['agent'], daily: ['agent'], fixed: ['agent'], bash: ['cwd'] },
      tz: 'UTC',
      agent: 'coder',
      fields: { name: 'daily-check', cron: '0 8 * * *', tz: 'UTC', prompt: 'x', agent: 'coder', session: 'new', target: 'web:main/top1' },
      runs: [],
    } as unknown as TaskPageDetail;
    const values = initialFormValues(detail, [], undefined);
    expect(values.priority).toBe('2');
    const same = buildTaskEditDiff(detail, values, false, []);
    expect('edit' in same && same.edit.priority).toBeUndefined();
    const lowered = buildTaskEditDiff(detail, { ...values, priority: '-1' }, false, []);
    expect('edit' in lowered && lowered.edit.priority).toBe(-1);
    expect(buildTaskEditDiff(detail, { ...values, priority: 'x' }, false, [])).toEqual({ error: 'Priority must be a whole number.' });
  });

  it('requires a unit on web UI command timeouts while keeping ms, decimals, blank defaults and unchanged edits', () => {
    expect(parseDurationInput('1500')).toBeNull();
    expect(parseDurationInput('  1500  ')).toBeNull();
    expect(parseDurationInput('1.5')).toBeNull();
    expect(parseDurationInput('1500ms')).toBe(1_500);
    expect(parseDurationInput(' 1500 ms ')).toBe(1_500);
    expect(parseDurationInput('1500s')).toBe(1_500_000);
    expect(parseDurationInput('90s')).toBe(90_000);
    expect(parseDurationInput('10m')).toBe(600_000);
    expect(parseDurationInput('1h')).toBe(3_600_000);
    expect(parseDurationInput('1.5m')).toBe(90_000);
    expect(parseDurationInput('0.5h')).toBe(1_800_000);

    const form = {
      agents: ['coder'],
      agentHosts: {},
      hosts: [],
      channels: [],
      shapes: { new: ['agent'], daily: ['agent'], fixed: ['agent'], bash: ['cwd', 'timeout'] },
      tz: 'UTC',
      agent: 'coder',
    } as unknown as SchedulePanelFormContext;
    const newDetail = createNewTaskDetail(form);
    const newBase: TaskFormValues = { ...initialFormValues(newDetail, [], undefined), kind: 'bash', text: 'true', cron: '0 8 * * *', targetKind: 'other', targetOther: 'web:main/top1' };

    setLocale('en');
    for (const bad of ['1500', ' 1500 ']) {
      const res = buildTaskEditDiff(newDetail, { ...newBase, timeout: bad }, true, []);
      expect('error' in res).toBe(true);
      if ('error' in res) {
        expect(res.error).toMatch(/unit/i);
        expect(res.error).toContain('90s');
      }
    }
    setLocale('zh-CN');
    const zhRes = buildTaskEditDiff(newDetail, { ...newBase, timeout: '1500' }, true, []);
    expect('error' in zhRes).toBe(true);
    if ('error' in zhRes) {
      expect(zhRes.error).toContain('单位');
      expect(zhRes.error).toContain('90s');
    }
    setLocale('en');

    expect(buildTaskEditDiff(newDetail, { ...newBase, timeout: '' }, true, [])).toMatchObject({ edit: { command: 'true' } });
    const blankDiff = buildTaskEditDiff(newDetail, { ...newBase, timeout: '' }, true, []);
    expect('edit' in blankDiff && blankDiff.edit.timeoutMs).toBeUndefined();
    expect(buildTaskEditDiff(newDetail, { ...newBase, timeout: '1500ms' }, true, [])).toMatchObject({ edit: { timeoutMs: 1_500 } });
    expect(buildTaskEditDiff(newDetail, { ...newBase, timeout: '1500s' }, true, [])).toMatchObject({ edit: { timeoutMs: 1_500_000 } });

    const existing = {
      ...newDetail,
      task: makeTask({ id: 'b1', kind: 'bash', timeoutMs: 1_500 }),
      fields: { name: 'disk-check', cron: '0 8 * * *', tz: 'UTC', command: 'df -h', timeoutMs: 1_500, target: 'web:main/top1' },
    } as unknown as TaskPageDetail;
    const editValues = initialFormValues(existing, [], undefined);
    expect(editValues.timeout).toBe('1500ms');
    const renameOnly = buildTaskEditDiff(existing, { ...editValues, name: 'disk-check-2' }, false, []);
    expect('edit' in renameOnly && renameOnly.edit).toEqual({ name: 'disk-check-2' });
    expect('error' in buildTaskEditDiff(existing, { ...editValues, timeout: '1500' }, false, [])).toBe(true);
  });
});
