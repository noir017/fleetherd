// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { tWorkflows } from '../../../../../core/i18n/workflows.js';
import type { SchedulePanelTask, SchedulePanelTaskDetail } from '../../../../workbench.js';
import { html, render } from '../../base/html.js';
import { setLocale } from '../../i18n/index.js';
import type { PluginContext, TopicInfo } from '../../plugins/api.js';
import { browserTimeZone } from './describe.js';
import { measurePromptFold, renderTaskView, type TaskViewOptions } from './task-view.js';

const NOW = 1_765_267_200_000; // 2025-12-09T08:00:00Z
const HOUR = 3_600_000;
const ctx = { i18n: { t: (key: string) => key } } as unknown as PluginContext;

function task(overrides: Partial<SchedulePanelTask> = {}): SchedulePanelTask {
  return {
    id: 'd1a2b3',
    name: 'CI summary',
    tags: ['ci'],
    createdAt: NOW - 72 * HOUR,
    state: 'active',
    when: '0 8 * * * (UTC)',
    run: 'cc · new session each run',
    target: 'web:main/topic-main',
    targetTopic: 'topic-main',
    runs: 0,
    running: false,
    detail: 'Summarise **the** failures.',
    kind: 'agent',
    agent: 'cc',
    cron: '0 8 * * *',
    tz: browserTimeZone(),
    session: 'new',
    nextAt: NOW + 15 * HOUR,
    ...overrides,
  };
}

function detail(t: SchedulePanelTask, extra: Partial<SchedulePanelTaskDetail> = {}): SchedulePanelTaskDetail {
  return {
    task: t,
    agents: ['cc'],
    agentHosts: {},
    hosts: [],
    channels: [],
    shapes: { new: [], daily: [], fixed: [], bash: [] },
    tz: t.tz ?? 'UTC',
    keepContextMs: 0,
    agent: 'cc',
    fields: { name: t.name, cron: t.cron, tz: t.tz ?? 'UTC', target: t.target, ...(t.kind === 'bash' ? { command: t.detail } : { prompt: t.detail }) },
    runs: [],
    ...extra,
  };
}

const TOPICS: TopicInfo[] = [
  { id: 'topic-main', title: '[cc] ops chat', lastAt: NOW - 50 * HOUR },
  { id: 'run-old', title: '[cc] ⏰ Watch · 2025-12-08', lastAt: NOW - 24 * HOUR, scheduled: true, task: 'd1a2b3' },
  { id: 'run-new', title: '[cc] ⏰ Watch · 2025-12-09', lastAt: NOW - HOUR, scheduled: true, task: 'd1a2b3' },
];

function paint(d: SchedulePanelTaskDetail, overrides: Partial<TaskViewOptions> = {}): { root: HTMLElement; opts: TaskViewOptions } {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const opts: TaskViewOptions = {
    ctx,
    detail: d,
    topics: TOPICS,
    nowMs: NOW,
    actions: html``,
    runFilter: 'all',
    expandedRuns: new Set(),
    promptOpen: false,
    onRunFilterChange: vi.fn(),
    onToggleRunOutput: vi.fn(),
    onRemoveTag: vi.fn(),
    onAddTags: vi.fn(),
    onOpenTopic: vi.fn(),
    onOpenIterate: vi.fn(),
    onTogglePrompt: vi.fn(),
    ...overrides,
  };
  render(renderTaskView(opts), root);
  return { root, opts };
}

const kv = (root: HTMLElement, key: string): string | undefined =>
  root.querySelector(`.tp-kv [data-kv="${key}"] dd`)?.textContent?.replace(/\s+/g, ' ').trim();

describe('features/schedules task page view', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
  });

  it('says why a fixed session was kept on, as the agent wrote it, and has no such row without a reason', () => {
    const why = `needs <b>the table</b>\n  <img src=x onerror=alert(1)> ${'x'.repeat(120)}`;
    const { root } = paint(detail(task({ session: 'fixed', keepContext: why })));
    const dd = root.querySelector('.tp-kv [data-kv="keepContext"] dd')!;
    expect(dd.textContent).toBe(why);
    expect(dd.querySelector('b, img')).toBeNull();
    const row = root.querySelector('.tp-kv [data-kv="keepContext"]')!;
    expect(row.classList.contains('is-wide')).toBe(true);
    expect(row.querySelector('dt')!.textContent).toBe('Why in this conversation');
    expect(row.querySelector('dt')!.textContent).toBe(tWorkflows('en', 'schedule.field.keepContext'));
    setLocale('zh-CN');
    const zhLabel = paint(detail(task({ session: 'fixed', keepContext: why }))).root.querySelector('[data-kv="keepContext"] dt')!.textContent;
    expect(zhLabel).toBe('为什么在这个对话里跑');
    expect(zhLabel).toBe(tWorkflows('zh-CN', 'schedule.field.keepContext'));
    expect(kv(paint(detail(task({ session: 'fixed' }))).root, 'keepContext')).toBeUndefined();
  });

  it('sums a task up as label and value pairs, the id line last', () => {
    setLocale('zh-CN');
    const { root } = paint(detail(task({ model: 'm1', runs: 6 }), { fields: { name: 'CI summary', cron: '0 8 * * *', tz: 'UTC', prompt: 'p', target: 'x', cwd: '/srv/app' } }));
    const keys = [...root.querySelectorAll('.tp-kv-row')].map((r) => r.getAttribute('data-kv'));
    expect(keys).toEqual(['when', 'next', 'agent', 'session', 'target', 'cwd', 'priority', 'tags', 'id']);
    expect(kv(root, 'when')).toBe('每天 08:00');
    expect(kv(root, 'next')).toMatch(/（15小时后）$/);
    expect(kv(root, 'agent')).toBe('cc · m1');
    expect(kv(root, 'session')).toBe('每次新建会话');
    expect(kv(root, 'cwd')).toBe('/srv/app');
    expect(kv(root, 'id')).toMatch(/^#d1a2b3 · 已运行 6 次 · 创建于 /);
    expect(root.querySelector('[data-kv="id"]')?.classList.contains('is-quiet')).toBe(true);
    // The tag editor lives in the summary now.
    expect(root.querySelector('[data-kv="tags"] [data-tag-del="ci"]')).not.toBeNull();
  });

  it('links to the topic it posts to, and names the default directory when it has none', () => {
    const { root, opts } = paint(detail(task()));
    const link = root.querySelector<HTMLButtonElement>('[data-kv="target"] .tp-kv-link')!;
    expect(link.textContent?.trim()).toBe('ops chat');
    link.click();
    expect(opts.onOpenTopic).toHaveBeenCalledWith('topic-main');
    expect(kv(root, 'cwd')).toBe('the default directory');
  });

  it('names the iteration its results go to, and says when that is over', () => {
    const { root, opts } = paint(detail(task({ iterate: { id: 'abc123', name: 'sample-app', project: '/srv/app', state: 'on' } })));
    expect(kv(root, 'iterate')).toBe('sample-app');
    const link = root.querySelector<HTMLButtonElement>('[data-kv="iterate"] .tp-kv-link')!;
    expect(link.title).toBe('/srv/app');
    link.click();
    expect(opts.onOpenIterate).toHaveBeenCalledWith('abc123');
    setLocale('zh-CN');
    const ended = paint(detail(task({ iterate: { id: 'abc123', name: 'sample-app', project: '/srv/app', state: 'ended' } }))).root;
    expect(kv(ended, 'iterate')).toMatch(/^sample-app（已结束） 结果不再送过去$/);
    // Its page is still there; a deleted one has none.
    expect(ended.querySelector('[data-kv="iterate"] .tp-kv-link')).not.toBeNull();
    const gone = paint(detail(task({ iterate: { id: 'abc123', state: 'gone' } }))).root;
    expect(kv(gone, 'iterate')).toMatch(/^abc123（已删除） 结果不再送过去$/);
    expect(gone.querySelector('[data-kv="iterate"] .tp-kv-link')).toBeNull();
    expect(paint(detail(task())).root.querySelector('[data-kv="iterate"]')).toBeNull();
  });

  it('keeps a daily task’s current session one tap away in the summary', () => {
    setLocale('zh-CN');
    const { root, opts } = paint(detail(task({ session: 'daily' })));
    expect(kv(root, 'session')).toMatch(/^每天一个会话 ?· 今天的会话$/);
    root.querySelector<HTMLButtonElement>('[data-kv="session"] .tp-kv-link')!.click();
    expect(opts.onOpenTopic).toHaveBeenCalledWith('run-new');
  });

  it('says once that a task has not run yet, with its first run, instead of two empty boxes', () => {
    setLocale('zh-CN');
    const { root } = paint(detail(task()));
    expect(root.querySelector('.tp-topics')).toBeNull();
    const empty = root.querySelectorAll('.tp-empty');
    expect(empty.length).toBe(1);
    expect(empty[0]?.textContent?.trim()).toMatch(/^还没运行过 · 首次 \S+ \d\d:\d\d$/);
    expect(root.querySelector('.fh-runs-head .tp-label')?.textContent).toContain('运行记录');
  });

  it('drops the next-run row for a one-shot task, whose time already is its next run', () => {
    const { root } = paint(detail(task({ cron: undefined, at: NOW + 15 * HOUR })));
    expect(root.querySelector('[data-kv="next"]')).toBeNull();
    expect(kv(root, 'when')).toMatch(/^Once, /);
  });

  it('shows a prompt as the transcript renders it, inside the transcript’s .b, folded behind a toggle', () => {
    setLocale('zh-CN');
    const d = detail(task(), { promptHtml: '<p>Summarise <strong>the</strong> failures.</p>' });
    const { root, opts } = paint(d);
    const body = root.querySelector('.tp-prompt-card .tp-body')!;
    expect(body.classList.contains('b')).toBe(true);
    expect(body.querySelector('strong')?.textContent).toBe('the');
    const btn = root.querySelector<HTMLButtonElement>('[data-prompt-fold]')!;
    expect(btn.textContent?.trim()).toBe('展开全文');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    btn.click();
    expect(opts.onTogglePrompt).toHaveBeenCalled();
    const open = paint(d, { promptOpen: true }).root;
    expect(open.querySelector('.tp-prompt-card')?.classList.contains('is-open')).toBe(true);
    expect(open.querySelector('[data-prompt-fold]')?.textContent?.trim()).toBe('收起');
  });

  it('marks a folded prompt as cut only when its text overflows', () => {
    const { root } = paint(detail(task()));
    const card = root.querySelector<HTMLElement>('[data-prompt-card]')!;
    const body = card.querySelector<HTMLElement>('.tp-body')!;
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 600 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 300 });
    measurePromptFold(root);
    expect(card.hasAttribute('data-overflow')).toBe(true);
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 120 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 120 });
    measurePromptFold(root);
    expect(card.hasAttribute('data-overflow')).toBe(false);
  });

  it('shows a command as typed, in monospace, with its machine, timeout and wake rule', () => {
    setLocale('zh-CN');
    const t = task({ kind: 'bash', detail: 'curl -sf https://example.com/**x**', session: undefined, timeoutMs: 120_000, wakeOn: 'nonzero', wakeMax: 3, wakes: 1 });
    const d = detail(t, {
      promptHtml: '<p>never used for a command</p>',
      runs: [{ at: NOW - HOUR, atText: 'x', status: 'failed', exitCode: 22, error: 'exit 22' }],
    });
    const { root } = paint(d);
    const body = root.querySelector('.tp-prompt-card .tp-body')!;
    expect(body.classList.contains('is-code')).toBe(true);
    expect(body.textContent).toBe('curl -sf https://example.com/**x**');
    expect(kv(root, 'host')).toBe('网关所在机器');
    expect(kv(root, 'timeout')).toBe('2分钟');
    expect(kv(root, 'wake')).toBe('nonzero 时唤醒 Agent（1/3）');
    expect(kv(root, 'session')).toBe('输出直接发到目标');
    // No run of a direct bash task has a conversation: no column of dashes.
    expect(root.querySelectorAll('.fh-runs-table th').length).toBe(4);
    expect(root.querySelector('.fh-run-session')).toBeNull();
  });
});
