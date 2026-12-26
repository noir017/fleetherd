// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SchedulePanelRun, SchedulePanelTask, SchedulePanelTaskDetail } from '../../../../workbench.js';
import { Emitter } from '../../base/event.js';
import { setLocale } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import type { ApiClient } from '../../services/api.js';
import { StorageService } from '../../services/storage.js';
import { createSchedulesPlugin } from './plugin.js';
import { countRunsByStatus, filterRunsByStatus, formatRunSummary, runBadgeTone } from './runs-table.js';
import type { SchedulePanelInitContext } from './types.js';

const SAMPLE_RUNS: readonly SchedulePanelRun[] = [
  {
    at: 1700000000000,
    atText: '2026-11-24 08:00',
    status: 'ok',
    durationMs: 4200,
    topic: 'sess-1',
  },
  {
    at: 1699990000000,
    atText: '2026-11-23 08:00',
    status: 'failed',
    durationMs: 1200,
    exitCode: 1,
    error: 'Timeout waiting for runner',
    topic: 'sess-gone',
  },
  {
    at: 1699980000000,
    atText: '2026-11-22 08:00',
    status: 'skipped',
    where: 'discord:ops',
  },
];

const SAMPLE_TASK: SchedulePanelTask = {
  id: 'task-1',
  name: 'nightly-ci',
  kind: 'agent',
  when: '0 8 * * *',
  next: 'tomorrow 08:00',
  nextAt: 1700086400000,
  run: 'claude',
  target: 'Alpha',
  targetTopic: 'topic-1',
  detail: 'Check CI.',
  runs: 3,
  state: 'active',
  createdAt: 1699900000000,
  running: false,
  tags: ['ci'],
};

function makeDetail(runs: SchedulePanelRun[]): SchedulePanelTaskDetail {
  return {
    task: SAMPLE_TASK,
    fields: {
      name: 'nightly-ci',
      cron: '0 8 * * *',
      tz: 'UTC',
      prompt: 'Check CI.',
      agent: 'claude',
      session: 'new',
      target: 'Alpha',
    },
    runs,
    agents: ['claude'],
    agent: 'claude',
    agentHosts: {},
    hosts: [],
    channels: [],
    keepContextMs: 0,
    tz: 'UTC',
    shapes: { new: ['agent', 'model', 'cwd', 'timeout', 'at'], daily: ['agent'], fixed: ['agent'], bash: ['host'] },
  };
}

function makePanelInitCtx(id: string): SchedulePanelInitContext {
  const onVis = new Emitter<boolean>();
  const onDim = new Emitter<{ readonly width: number; readonly height: number }>();
  return {
    id,
    api: {
      id,
      group: 'main',
      params: undefined,
      onDidVisibilityChange: onVis.event,
      onDidDimensionsChange: onDim.event,
      setTitle: vi.fn(),
      setBadge: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('features/schedules run history table', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('counts and filters runs by status and maps badge tones', () => {
    expect(countRunsByStatus(SAMPLE_RUNS)).toEqual({
      all: 3,
      ok: 1,
      failed: 1,
      interrupted: 0,
      skipped: 1,
      missed: 0,
    });
    expect(filterRunsByStatus(SAMPLE_RUNS, 'all').length).toBe(3);
    expect(filterRunsByStatus(SAMPLE_RUNS, 'failed').length).toBe(1);
    expect(filterRunsByStatus(SAMPLE_RUNS, 'interrupted').length).toBe(0);
    expect(runBadgeTone('ok')).toBe('ok');
    expect(runBadgeTone('failed')).toBe('err');
    expect(runBadgeTone('interrupted')).toBe('warn');
    expect(runBadgeTone('skipped')).toBe('idle');
  });

  it('counts a refused run with the failures and badges it as an error, under its own word', () => {
    const runs = [...SAMPLE_RUNS, { at: 4, atText: 'x', status: 'refused' as const, error: 'the model refused this request' }];
    expect(countRunsByStatus(runs)).toMatchObject({ all: 4, failed: 2 });
    expect(filterRunsByStatus(runs, 'failed').map((r) => r.status)).toEqual(expect.arrayContaining(['failed', 'refused']));
    expect(runBadgeTone('refused')).toBe('err');
  });

  it('does not duplicate exit code in formatRunSummary when error already states it', () => {
    const fakeCtx = { i18n: { t: (k: string) => k } } as never;
    expect(
      formatRunSummary({ at: 1, atText: '2026-11-24 08:00', status: 'failed', exitCode: 1, error: 'exit 1' }, fakeCtx),
    ).toEqual({ text: 'exit 1', isError: true });
    expect(
      formatRunSummary(
        { at: 1, atText: '2026-11-24 08:00', status: 'failed', exitCode: 2, error: 'command failed (exit code 2)' },
        fakeCtx,
      ),
    ).toEqual({ text: 'command failed (exit code 2)', isError: true });
    expect(
      formatRunSummary(
        { at: 1, atText: '2026-11-24 08:00', status: 'failed', exitCode: 1, error: 'Timeout waiting for runner' },
        fakeCtx,
      ),
    ).toEqual({ text: 'Timeout waiting for runner (exit 1)', isError: true });

    setLocale('zh-CN');
    expect(
      formatRunSummary({ at: 1, atText: '2026-11-24 08:00', status: 'failed', exitCode: 1, error: 'exit 1' }, fakeCtx),
    ).toEqual({ text: 'exit 1', isError: true });
    expect(
      formatRunSummary(
        { at: 1, atText: '2026-11-24 08:00', status: 'failed', exitCode: 1, error: 'Timeout waiting for runner' },
        fakeCtx,
      ),
    ).toEqual({ text: 'Timeout waiting for runner (退出码 1)', isError: true });
  });

  it('says what is noted of a run that went well as no error', () => {
    const run = { at: 1, atText: '2026-11-24 08:00', status: 'ok' as const, exitCode: 0, error: 'not under Sessions: the topic list is full' };
    expect(formatRunSummary(run, { i18n: { t: (k: string) => k } } as never)).toEqual({ text: run.error, isError: false });
  });

  it('renders structured table with status filter, summary, session jump, and empty state', async () => {
    const registry = new ContributionRegistry();
    const events = new WebuiEventBus();
    const storage = new StorageService();
    const openTopic = vi.fn();
    let activeRuns: SchedulePanelRun[] = [...SAMPLE_RUNS];

    const topicsData: TopicInfo[] = [
      { id: 'topic-1', title: 'Alpha', lastAt: 1700000000000 },
      { id: 'sess-1', title: 'Nightly run #1', lastAt: 1700000000000, scheduled: true, task: 'task-1' },
    ];
    const topics: PluginTopicsBridge = {
      list: () => topicsData,
      active: () => topicsData[0],
      open: openTopic,
      insertIntoComposer: vi.fn(),
    };
    const api: ApiClient = {
      get: vi.fn(async () => new Response('{}')),
      post: vi.fn(async () => new Response('{}')),
      getJson: async <T>(path: string): Promise<T> => {
        if (path === '/api/schedules') return { enabled: true, tasks: [SAMPLE_TASK] } as T;
        if (path.startsWith('/api/schedules/task')) return { ok: true, detail: makeDetail(activeRuns) } as T;
        throw new Error(`Unexpected GET ${path}`);
      },
      postJson: async <T>(): Promise<T> => ({ ok: true }) as T,
    };

    const manager = new PluginManager({ registry, events, storage, api, topics });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    editor.init({ id: 'task-1', mode: 'view' }, makePanelInitCtx('schedule:task-1'));
    await flushMicrotasks();

    // Renders structured table with all 3 runs.
    const table = editor.element.querySelector<HTMLTableElement>('table.fh-runs-table')!;
    expect(table).not.toBeNull();
    expect(table.querySelectorAll('tbody tr.fh-run-row').length).toBe(3);

    // Filter to failed runs only.
    const failedBtn = editor.element.querySelector<HTMLButtonElement>('[data-run-filter="failed"]')!;
    failedBtn.click();
    const failedRows = editor.element.querySelectorAll<HTMLTableRowElement>('tbody tr.fh-run-row');
    expect(failedRows.length).toBe(1);
    expect(failedRows[0]?.textContent).toContain('Timeout waiting for runner');
    expect(failedRows[0]?.querySelector('.fh-run-summary.is-error')).not.toBeNull();

    // Filter back to ok and click session jump button.
    editor.element.querySelector<HTMLButtonElement>('[data-run-filter="ok"]')!.click();
    const jumpBtn = editor.element.querySelector<HTMLButtonElement>('.fh-run-jump')!;
    jumpBtn.click();
    expect(openTopic).toHaveBeenCalledWith('sess-1');

    // Empty runs list renders empty state without table.
    activeRuns = [];
    editor.update?.({ id: 'task-2', mode: 'view' });
    await flushMicrotasks();
    expect(editor.element.querySelector('table.fh-runs-table')).toBeNull();
    expect(editor.element.querySelector('.fh-runs-empty')).not.toBeNull();

    editor.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('expands bash run tail output inline and links to the full log route', async () => {
    const registry = new ContributionRegistry();
    const events = new WebuiEventBus();
    const storage = new StorageService();
    const stamp1 = '2026-11-24T08-00-00-000Z';
    const stamp2 = '2026-11-23T08-00-00-000Z';
    const bashRuns: SchedulePanelRun[] = [
      {
        at: 1700000000000,
        atText: '2026-11-24 08:00',
        status: 'failed',
        durationMs: 250,
        exitCode: 1,
        error: 'exit 1',
        log: stamp1,
        tail: 'line 1\n<script>alert(1)</script>\nprobe failed on myhost',
      },
      {
        at: 1699990000000,
        atText: '2026-11-23 08:00',
        status: 'ok',
        durationMs: 120,
        exitCode: 0,
        log: stamp2,
      },
      {
        at: 1699980000000,
        atText: '2026-11-22 08:00',
        status: 'missed',
        error: 'the gateway was down',
      },
    ];
    const topics: PluginTopicsBridge = {
      list: () => [],
      active: () => undefined,
      open: vi.fn(),
      insertIntoComposer: vi.fn(),
    };
    const api: ApiClient = {
      get: vi.fn(async () => new Response('{}')),
      post: vi.fn(async () => new Response('{}')),
      getJson: async <T>(path: string): Promise<T> => {
        if (path === '/api/schedules') return { enabled: true, tasks: [SAMPLE_TASK] } as T;
        if (path.startsWith('/api/schedules/task')) return { ok: true, detail: makeDetail(bashRuns) } as T;
        throw new Error(`Unexpected GET ${path}`);
      },
      postJson: async <T>(): Promise<T> => ({ ok: true }) as T,
    };

    const manager = new PluginManager({ registry, events, storage, api, topics });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    editor.init({ id: 'task-1', mode: 'view' }, makePanelInitCtx('schedule:task-1'));
    await flushMicrotasks();

    const rows = editor.element.querySelectorAll<HTMLTableRowElement>('tbody tr.fh-run-row');
    expect(rows.length).toBe(3);

    // Row 0 (has tail + log): shows expand button with SVG icon and full-log link; tail starts collapsed.
    const toggle0 = rows[0]!.querySelector<HTMLButtonElement>('[data-run-output-toggle]')!;
    expect(toggle0).not.toBeNull();
    expect(toggle0.getAttribute('aria-expanded')).toBe('false');
    expect(toggle0.querySelector('svg')).not.toBeNull();
    const link0 = rows[0]!.querySelector<HTMLAnchorElement>('[data-run-log-link]')!;
    expect(link0.getAttribute('href')).toBe(`/api/schedules/log?id=task-1&log=${encodeURIComponent(stamp1)}`);
    expect(editor.element.querySelector('.fh-run-output-row')).toBeNull();

    // Clicking toggle expands the tail row and safely escapes HTML.
    toggle0.click();
    const expandedPre = editor.element.querySelector<HTMLPreElement>('.fh-run-output-row .fh-run-tail')!;
    expect(expandedPre).not.toBeNull();
    expect(expandedPre.textContent).toBe('line 1\n<script>alert(1)</script>\nprobe failed on myhost');
    expect(expandedPre.querySelector('script')).toBeNull();
    expect(editor.element.querySelector('[data-run-output-toggle]')!.getAttribute('aria-expanded')).toBe('true');

    // Clicking again collapses it.
    editor.element.querySelector<HTMLButtonElement>('[data-run-output-toggle]')!.click();
    expect(editor.element.querySelector('.fh-run-output-row')).toBeNull();

    // Row 1 (log only, empty output): shows full-log link, no expand toggle.
    expect(rows[1]!.querySelector('[data-run-output-toggle]')).toBeNull();
    expect(rows[1]!.querySelector<HTMLAnchorElement>('[data-run-log-link]')!.getAttribute('href')).toBe(
      `/api/schedules/log?id=task-1&log=${encodeURIComponent(stamp2)}`,
    );

    // Row 2 (missed run): neither toggle nor log link.
    expect(rows[2]!.querySelector('[data-run-output-toggle]')).toBeNull();
    expect(rows[2]!.querySelector('[data-run-log-link]')).toBeNull();

    // A plain click opens the log in the page's reader, not a new window; the link is its download.
    const readerOpen = vi.fn(() => true);
    const sub = registry.registerCommand('reader.open', readerOpen);
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    const link1 = editor.element.querySelector<HTMLAnchorElement>(`[data-run-log-link="${stamp2}"]`)!;
    const plain = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link1.dispatchEvent(plain);
    await flushMicrotasks();
    expect(plain.defaultPrevented).toBe(true);
    const href = `/api/schedules/log?id=task-1&log=${encodeURIComponent(stamp2)}`;
    expect(readerOpen).toHaveBeenCalledWith({
      viewUrl: `${href}&view=1`,
      title: expect.stringMatching(/^nightly-ci · /),
      downloadUrl: href,
    });
    expect(windowOpen).not.toHaveBeenCalled();
    // Asking for a new tab is left to the browser.
    const withCtrl = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
    link1.dispatchEvent(withCtrl);
    expect(withCtrl.defaultPrevented).toBe(false);
    expect(readerOpen).toHaveBeenCalledTimes(1);
    sub.dispose();

    editor.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });
});
