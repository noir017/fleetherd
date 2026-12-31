// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SchedulePanelFormContext, SchedulePanelRefusal, SchedulePanelTask, SchedulePanelTaskDetail } from '../../../../workbench.js';
import { Emitter } from '../../base/event.js';
import type { FhDropdownElement } from '../../components/index.js';
import { setLocale } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import { ApiError, type ApiClient } from '../../services/api.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import { browserTimeZone } from './describe.js';
import { createSchedulesPlugin } from './plugin.js';
import type { SchedulePanelInitContext } from './types.js';

function makeMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

function makePanelInitContext(id: string): {
  ctx: SchedulePanelInitContext;
  setTitle: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  visibility: Emitter<boolean>;
} {
  const visibility = new Emitter<boolean>();
  const dims = new Emitter<{ readonly width: number; readonly height: number }>();
  const setTitle = vi.fn();
  const close = vi.fn();
  return {
    ctx: {
      id,
      api: {
        id,
        group: 'sidebar',
        params: undefined,
        onDidVisibilityChange: visibility.event,
        onDidDimensionsChange: dims.event,
        setTitle,
        setBadge: vi.fn(),
        focus: vi.fn(),
        close,
      },
    },
    setTitle,
    close,
    visibility,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

const SAMPLE_SHAPES: SchedulePanelFormContext['shapes'] = {
  new: ['agent', 'model', 'cwd', 'timeout', 'at'],
  daily: ['agent', 'model', 'cwd', 'timeout'],
  fixed: ['agent', 'timeout', 'at'],
  bash: ['host', 'cwd', 'timeout', 'at'],
};

const SAMPLE_TASK: SchedulePanelTask = {
  id: 'task-1',
  name: 'nightly-ci-report',
  tags: ['ci'],
  createdAt: 1700000000000,
  state: 'active',
  when: '0 2 * * * (UTC)',
  nextAt: 1700003600000,
  next: 'tomorrow 02:00',
  run: 'agent coder · new session',
  target: 'web:topic-main',
  targetTopic: 'topic-main',
  last: { at: 1699999000000, atText: 'today 02:00', status: 'ok', durationMs: 4200 },
  runs: 3,
  running: false,
  detail: 'Summarize failing CI jobs.',
  kind: 'agent',
};

const SAMPLE_DETAIL: SchedulePanelTaskDetail = {
  task: SAMPLE_TASK,
  agents: ['coder', 'reviewer'],
  agentHosts: { coder: 'box-a' },
  hosts: ['box-a'],
  channels: [{ id: 'chat:ops', title: 'Ops Channel' }],
  shapes: SAMPLE_SHAPES,
  tz: 'UTC',
  keepContextMs: 0,
  agent: 'coder',
  fields: {
    name: 'nightly-ci-report',
    cron: '0 2 * * *',
    tz: 'UTC',
    prompt: 'Summarize failing CI jobs.',
    agent: 'coder',
    session: 'new',
    target: 'web:topic-main',
  },
  runs: [
    {
      at: 1699999000000,
      atText: 'today 02:00',
      status: 'ok',
      durationMs: 4200,
      topic: 'sess-1',
    },
  ],
};

function makeHarness(options?: {
  topicsList?: TopicInfo[];
  getJson?: (path: string) => Promise<unknown>;
  postJson?: (path: string, body: unknown) => Promise<unknown>;
}) {
  const openEditor = vi.fn();
  const openTopic = vi.fn();
  const registry = new ContributionRegistry({ openEditor });
  const events = new WebuiEventBus();
  const storage = new StorageService('', makeMemoryStorage());
  const topicsData: TopicInfo[] = options?.topicsList ?? [
    { id: 'topic-main', title: 'Main Workspace', lastAt: 1700000000000 },
    {
      id: 'sess-1',
      title: 'nightly-ci-report #3',
      lastAt: 1700000000000,
      scheduled: true,
      task: 'task-1',
      msgCount: 4,
    },
  ];
  const getJson = vi.fn(
    options?.getJson ??
      (async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks: [SAMPLE_TASK] };
        if (path.startsWith('/api/schedules/task?')) return { ok: true, detail: structuredClone(SAMPLE_DETAIL) };
        if (path === '/api/schedules/form') {
          return {
            ok: true,
            form: {
              agents: ['coder'],
              agentHosts: {},
              hosts: ['box-a'],
              channels: [{ id: 'chat:ops', title: 'Ops' }],
              shapes: SAMPLE_SHAPES,
              tz: 'UTC',
              agent: 'coder',
            },
          };
        }
        return {};
      }),
  );
  const postJson = vi.fn(
    options?.postJson ??
      (async (path: string, body: unknown) => {
        if (path === '/api/schedules/op') {
          const req = body as { id: string; action: string; tags?: string[] };
          if (req.action === 'remove') return { ok: true, tasks: [] };
          const updated: SchedulePanelTask = {
            ...SAMPLE_TASK,
            state: req.action === 'pause' ? 'paused' : req.action === 'resume' ? 'active' : SAMPLE_TASK.state,
            tags: req.tags ?? SAMPLE_TASK.tags,
          };
          return { ok: true, tasks: [updated] };
        }
        if (path === '/api/schedules/edit' || path === '/api/schedules/add') {
          const updatedTask: SchedulePanelTask = { ...SAMPLE_TASK, id: 'task-2', name: 'disk-check' };
          return {
            ok: true,
            detail: { ...structuredClone(SAMPLE_DETAIL), task: updatedTask },
            tasks: [SAMPLE_TASK, updatedTask],
          };
        }
        return { ok: true };
      }),
  );
  const api: ApiClient = {
    get: vi.fn(async () => new Response('{}')),
    post: vi.fn(async () => new Response('{}')),
    getJson: getJson as ApiClient['getJson'],
    postJson: postJson as ApiClient['postJson'],
  };
  const topics: PluginTopicsBridge = {
    list: () => topicsData,
    active: () => topicsData[0],
    open: openTopic,
    insertIntoComposer: vi.fn(),
  };
  const manager = new PluginManager({ registry, events, storage, api, topics });
  return { registry, events, storage, api, getJson, postJson, topics, topicsData, openEditor, openTopic, manager };
}

describe('features/schedules plugin', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('registers activity, sidebar view, schedule editor, task.row menus, and commands, and disposes cleanly', async () => {
    const { registry, events, manager, openEditor } = makeHarness();
    const plugin = createSchedulesPlugin({ now: () => 1700000100000 });

    manager.register(plugin, { builtin: true });
    const active = await manager.activateAll();
    expect(active).toEqual(['schedules']);

    expect(registry.getActivity('schedules')?.icon).toBe('clock');
    expect(registry.getActivity('schedules')?.order).toBe(20);
    expect(registry.getView('schedules')?.part).toBe('secondary');
    // The sessions scheduled runs opened: a view and a button of their own, below Scheduled.
    expect(registry.getActivity('schedule-sessions')).toMatchObject({ view: 'schedule-sessions', icon: 'chats', order: 21 });
    expect(registry.getView('schedule-sessions')?.part).toBe('secondary');
    expect(registry.getEditor('schedule')).toBeDefined();
    expect(registry.commands.has('schedules.new')).toBe(true);
    expect(registry.commands.has('schedules.refresh')).toBe(true);

    const activeMenus = registry.listMenuItems('task.row', SAMPLE_TASK).map((m) => m.id);
    expect(activeMenus).toEqual(['schedules.run', 'schedules.pause', 'schedules.edit', 'schedules.delete']);

    const pausedTask: SchedulePanelTask = { ...SAMPLE_TASK, state: 'paused' };
    const pausedMenus = registry.listMenuItems('task.row', pausedTask).map((m) => m.id);
    expect(pausedMenus).toEqual(['schedules.run', 'schedules.resume', 'schedules.edit', 'schedules.delete']);

    await registry.executeCommand('schedules.new');
    expect(openEditor).toHaveBeenCalledWith('schedule', { id: null, mode: 'new' }, undefined);

    manager.deactivate('schedules');
    expect(registry.getActivity('schedules')).toBeUndefined();
    expect(registry.getView('schedules')).toBeUndefined();
    expect(registry.getView('schedule-sessions')).toBeUndefined();
    expect(registry.getEditor('schedule')).toBeUndefined();
    expect(registry.listMenuItems('task.row', SAMPLE_TASK)).toEqual([]);
    expect(registry.commands.has('schedules.new')).toBe(false);

    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('renders tasks and sessions in views of their own, opens editor on row click, and supports task.row context menu + delete confirm', async () => {
    const { registry, events, manager, openEditor, openTopic, postJson } = makeHarness();
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const viewContrib = registry.getView('schedules')!;
    const view = viewContrib.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedules').ctx);
    await flushMicrotasks();

    // No tasks/sessions switch: just the shared FilterBar header container.
    const filterHost = view.element.querySelector<HTMLElement>('.fh-sidebar-filter');
    expect(view.element.querySelector('.fh-seg')).toBeNull();
    expect(filterHost?.querySelector('.fh-filterbar')).not.toBeNull();
    expect(filterHost?.hidden).toBe(false);
    expect(view.element.querySelector<HTMLElement>('.fh-schedules-sess-search')?.hidden).toBe(true);

    // Renders loaded task row and clicking it opens the schedule editor.
    const row = view.element.querySelector<HTMLElement>('.sched-row');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('nightly-ci-report');
    row?.click();
    expect(openEditor).toHaveBeenCalledWith(
      'schedule',
      { id: 'task-1', mode: 'view', title: 'nightly-ci-report' },
      { id: 'schedule:task-1' },
    );

    // Opens context menu via ⋯ button and confirms delete via components/dialog.
    const moreBtn = view.element.querySelector<HTMLButtonElement>('[data-task-menu="task-1"]')!;
    moreBtn.click();
    const deleteMenuBtn = document.body.querySelector<HTMLButtonElement>('[data-menu-id="schedules.delete"]')!;
    expect(deleteMenuBtn).not.toBeNull();
    deleteMenuBtn.click();
    await flushMicrotasks();

    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!;
    expect(confirmBtn).not.toBeNull();
    confirmBtn.click();
    await flushMicrotasks();
    expect(postJson).toHaveBeenCalledWith('/api/schedules/op', { id: 'task-1', action: 'remove' });

    // The sessions view lists the scheduled session topic and opens it.
    const sessions = registry.getView('schedule-sessions')!.component();
    document.body.appendChild(sessions.element);
    sessions.init(undefined, makePanelInitContext('schedule-sessions').ctx);
    await flushMicrotasks();
    expect(sessions.element.querySelector<HTMLElement>('.fh-sidebar-filter')?.hidden).toBe(true);
    expect(sessions.element.querySelector<HTMLElement>('.fh-schedules-sess-search')?.hidden).toBe(false);
    expect(view.element.querySelector('[data-swipe-wrap="sess-1"]')).toBeNull();
    // Grouped by task, each group folded until it is opened.
    const head = sessions.element.querySelector<HTMLButtonElement>('[data-sgroup="task:task-1"]')!;
    expect(sessions.element.querySelector('[data-swipe-wrap="sess-1"]')).toBeNull();
    head.click();
    const sessWrap = sessions.element.querySelector<HTMLElement>('.wb-topic-swipe-wrap[data-swipe-wrap="sess-1"]')!;
    expect(sessWrap).not.toBeNull();
    const sessRow = sessWrap.querySelector<HTMLElement>('.wb-topic-row[data-topic="sess-1"]')!;
    expect(sessRow).not.toBeNull();
    sessRow.click();
    expect(openTopic).toHaveBeenCalledWith('sess-1');

    sessions.dispose();
    view.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('leaves Enter and Space on the row menu button to that button while keeping row keyboard activation', async () => {
    const { registry, events, manager, openEditor } = makeHarness();
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const view = registry.getView('schedules')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedules').ctx);
    await flushMicrotasks();

    const row = view.element.querySelector<HTMLElement>('.sched-row')!;
    const moreBtn = view.element.querySelector<HTMLButtonElement>('[data-task-menu="task-1"]')!;

    for (const key of ['Enter', ' ']) {
      const press = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      moreBtn.dispatchEvent(press);
      expect(press.defaultPrevented).toBe(false);
    }
    expect(openEditor).not.toHaveBeenCalled();

    for (const key of ['Enter', ' ']) {
      const press = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      row.dispatchEvent(press);
      expect(press.defaultPrevented).toBe(true);
    }
    expect(openEditor).toHaveBeenCalledTimes(2);
    expect(openEditor).toHaveBeenLastCalledWith(
      'schedule',
      { id: 'task-1', mode: 'view', title: 'nightly-ci-report' },
      { id: 'schedule:task-1' },
    );

    view.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('renders schedule editor in view, edit, and new modes and supports session jump & form save', async () => {
    const { registry, events, manager, openTopic, postJson } = makeHarness();
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const editorContrib = registry.getEditor('schedule')!;
    expect(editorContrib.title({ id: null, mode: 'new' })).toBe('New task');
    expect(editorContrib.title({ id: 'task-1', mode: 'view', title: 'nightly-ci-report' })).toBe('nightly-ci-report');

    const editor = editorContrib.component();
    document.body.appendChild(editor.element);
    const panel = makePanelInitContext('schedule:task-1');
    editor.init({ id: 'task-1', mode: 'view' }, panel.ctx);
    await flushMicrotasks();

    expect(panel.setTitle).toHaveBeenCalledWith('nightly-ci-report');
    expect(editor.element.textContent).toContain('Summarize failing CI jobs.');

    // Clicking a run's Open button jumps to the session topic.
    const runOpenBtn = editor.element.querySelector<HTMLButtonElement>('.tp-run-open')!;
    runOpenBtn.click();
    expect(openTopic).toHaveBeenCalledWith('sess-1');

    // Switch to new task form and submit.
    editor.update?.({ id: null, mode: 'new' });
    await flushMicrotasks();
    const nameInput = editor.element.querySelector<HTMLInputElement>('#tp-name')!;
    const cronInput = editor.element.querySelector<HTMLInputElement>('#tp-cron')!;
    const promptInput = editor.element.querySelector<HTMLTextAreaElement>('#tp-text')!;
    nameInput.value = 'disk-check';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    cronInput.value = '*/30 * * * *';
    cronInput.dispatchEvent(new Event('input', { bubbles: true }));
    promptInput.value = 'Check disk usage.';
    promptInput.dispatchEvent(new Event('input', { bubbles: true }));

    const form = editor.element.querySelector<HTMLFormElement>('#tp-form')!;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();

    expect(postJson).toHaveBeenCalledWith(
      '/api/schedules/add',
      expect.objectContaining({
        task: expect.objectContaining({
          name: 'disk-check',
          cron: '*/30 * * * *',
          prompt: 'Check disk usage.',
        }),
      }),
    );

    // Locale change re-renders editor labels cleanly.
    setLocale('zh-CN');
    events.emit('locale.change', { locale: 'zh-CN' });
    expect(editor.element.querySelector('[data-tp-act="edit"]')?.textContent).toContain('编辑');

    editor.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  describe('the iteration a task sends its results to', () => {
    const ON = [
      { id: 'abc123', name: 'sample-app', project: '/srv/app' },
      { id: 'def456', name: 'docs', project: 'box:/srv/docs' },
    ];
    /** The form of a task, or of a new one, with these iterations to choose from. */
    async function form(o: { iterates?: typeof ON; own?: SchedulePanelTask['iterate']; mode?: 'edit' | 'new' | 'view'; since?: typeof ON }) {
      const task: SchedulePanelTask = { ...SAMPLE_TASK, ...(o.own ? { iterate: o.own } : {}) };
      const offered = o.iterates ? { iterates: o.iterates } : {};
      const h = makeHarness({
        getJson: async (path: string) => {
          if (path === '/api/schedules') return { enabled: true, tasks: [task] };
          if (path.startsWith('/api/schedules/task?')) {
            const detail = structuredClone(SAMPLE_DETAIL);
            return { ok: true, detail: { ...detail, ...offered, task, fields: { ...detail.fields, ...(o.own ? { iterate: o.own.id } : {}) } } };
          }
          if (path === '/api/schedules/form') return { ok: true, form: { agents: ['coder'], agentHosts: {}, hosts: [], channels: [], shapes: SAMPLE_SHAPES, tz: 'UTC', agent: 'coder', ...offered, ...(o.since ? { iterates: o.since } : {}) } };
          return {};
        },
      });
      h.manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
      await h.manager.activateAll();
      const editor = h.registry.getEditor('schedule')!.component();
      document.body.appendChild(editor.element);
      editor.init(o.mode === 'new' ? { id: null, mode: 'new' } : { id: 'task-1', mode: o.mode ?? 'edit' }, makePanelInitContext('schedule:task-1').ctx);
      await flushMicrotasks();
      const field = (): FhDropdownElement | null => editor.element.querySelector<FhDropdownElement>('#tp-iterate');
      return {
        ...h,
        editor,
        field,
        options: () => [...field()!.querySelectorAll('option')].map((el) => [el.value, el.textContent!.replace(/\s+/g, ' ').trim()]),
        choose: (value: string) => {
          field()!.value = value;
          field()!.dispatchEvent(new Event('change', { bubbles: true }));
        },
        save: async () => {
          editor.element.querySelector<HTMLFormElement>('#tp-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          await flushMicrotasks();
          return h.postJson.mock.calls.at(-1);
        },
        stop: () => {
          editor.dispose();
          h.manager.dispose();
          h.events.dispose();
          h.registry.dispose();
        },
      };
    }

    it('is chosen in the form by name and project, for a task there is and for a new one', async () => {
      const f = await form({ iterates: ON });
      expect(f.options()).toEqual([['', 'None'], ['abc123', 'sample-app · /srv/app'], ['def456', 'docs · box:/srv/docs']]);
      expect(f.field()!.value).toBe('');
      f.choose('def456');
      expect(await f.save()).toEqual(['/api/schedules/edit', { id: 'task-1', edit: { iterate: 'def456' } }]);
      f.stop();

      const fresh = await form({ iterates: ON, mode: 'new' });
      fresh.choose('abc123');
      const type = (id: string, value: string): void => {
        const el = fresh.editor.element.querySelector<HTMLInputElement>(id)!;
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      type('#tp-text', 'Look at the logs.');
      type('#tp-cron', '0 8 * * *');
      expect(await fresh.save()).toEqual(['/api/schedules/add', { task: expect.objectContaining({ prompt: 'Look at the logs.', iterate: 'abc123' }) }]);
      fresh.stop();
    });

    it('can be taken away, and one that is over stays named until it is', async () => {
      const f = await form({ iterates: ON, own: { id: 'zzz999', name: 'old', project: '/srv/old', state: 'ended' } });
      expect(f.options()).toEqual([['', 'None'], ['zzz999', 'old (ended)'], ['abc123', 'sample-app · /srv/app'], ['def456', 'docs · box:/srv/docs']]);
      expect(f.field()!.value).toBe('zzz999');
      f.choose('');
      expect(await f.save()).toEqual(['/api/schedules/edit', { id: 'task-1', edit: { iterate: null } }]);
      f.stop();
      const last = await form({ own: { id: 'zzz999', state: 'gone' } });
      expect(last.options()).toEqual([['', 'None'], ['zzz999', 'zzz999 (deleted)']]);
      last.stop();
    });

    it('is offered too where it was made while the task’s page was open, and nothing typed meanwhile is lost', async () => {
      const f = await form({ mode: 'view', since: ON });
      f.editor.element.querySelector<HTMLButtonElement>('[data-tp-act="edit"]')!.click();
      const name = f.editor.element.querySelector<HTMLInputElement>('#tp-name')!;
      name.value = 'renamed';
      name.dispatchEvent(new Event('input', { bubbles: true }));
      await flushMicrotasks();
      expect(f.options().map(([id]) => id)).toEqual(['', 'abc123', 'def456']);
      f.choose('abc123');
      expect(await f.save()).toEqual(['/api/schedules/edit', { id: 'task-1', edit: { name: 'renamed', iterate: 'abc123' } }]);
      f.stop();
    });

    it('is not asked for where there is none', async () => {
      for (const mode of ['edit', 'new'] as const) {
        const f = await form({ mode });
        expect(f.field()).toBeNull();
        f.stop();
      }
    });

    it('is on the task’s row, and marked once it is over', async () => {
      const { registry, events, manager } = makeHarness({
        getJson: async () => ({
          enabled: true,
          tasks: [
            { ...SAMPLE_TASK, iterate: { id: 'abc123', name: 'sample-app', project: '/srv/app', state: 'on' } },
            { ...SAMPLE_TASK, id: 'task-2', iterate: { id: 'abc123', name: 'sample-app', project: '/srv/app', state: 'ended' } },
            { ...SAMPLE_TASK, id: 'task-3' },
          ],
        }),
      });
      manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
      await manager.activateAll();
      const view = registry.getView('schedules')!.component();
      document.body.appendChild(view.element);
      view.init(undefined, makePanelInitContext('schedules').ctx);
      await flushMicrotasks();
      const of = (id: string): HTMLElement | null => view.element.querySelector<HTMLElement>(`[data-id="${id}"] .sched-iterate`);
      expect(of('task-1')?.textContent).toBe('sample-app');
      expect(of('task-1')?.title).toBe('results go to iteration sample-app');
      // Not in the part of the line that is cut where the row is narrow.
      expect(of('task-1')?.closest('.sched-line')).toBeNull();
      expect(of('task-1')?.classList.contains('bad')).toBe(false);
      expect(of('task-2')?.textContent).toBe('ended · sample-app');
      expect(of('task-2')?.classList.contains('bad')).toBe(true);
      expect(of('task-3')).toBeNull();
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    });

    it('has the page of a task opened from elsewhere, by its id', async () => {
      const { registry, manager, openEditor } = makeHarness();
      manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
      await manager.activateAll();
      await registry.executeCommand('schedules.open', 'task-1', 'nightly-ci-report');
      expect(openEditor).toHaveBeenCalledWith('schedule', { id: 'task-1', mode: 'view', title: 'nightly-ci-report' }, { id: 'schedule:task-1' });
      manager.dispose();
    });
  });

  describe('a prompt that comes back to its topic long after the last turn', () => {
    const NOW = Date.UTC(2026, 8, 30, 2, 0, 0);
    const LATE = /expired.*full price.*use a new session/;

    /** A form opened at 02:00 UTC; `limit` is the gateway's, and may change while the form is open. */
    async function form(o: { mode: 'new' | 'view'; limitMs?: number }) {
      const limit = { ms: o.limitMs ?? 50 * 60_000 };
      const h = makeHarness({
        getJson: async (path: string) => {
          if (path === '/api/schedules') return { enabled: true, tasks: [SAMPLE_TASK] };
          if (path.startsWith('/api/schedules/task?')) return { ok: true, detail: { ...structuredClone(SAMPLE_DETAIL), keepContextMs: limit.ms } };
          if (path === '/api/schedules/form') {
            return { ok: true, form: { agents: ['coder'], agentHosts: {}, hosts: [], channels: [], shapes: SAMPLE_SHAPES, tz: 'UTC', agent: 'coder', keepContextMs: limit.ms } };
          }
          return {};
        },
      });
      h.manager.register(createSchedulesPlugin({ now: () => NOW }), { builtin: true });
      await h.manager.activateAll();
      const editor = h.registry.getEditor('schedule')!.component();
      document.body.appendChild(editor.element);
      const init = makePanelInitContext('schedule:task-1');
      editor.init({ id: o.mode === 'new' ? null : 'task-1', mode: o.mode }, init.ctx);
      await flushMicrotasks();
      const press = (label: string): void =>
        [...editor.element.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)!.click();
      return {
        ...h,
        editor,
        limit,
        visibility: init.visibility,
        press,
        edit: () => editor.element.querySelector<HTMLButtonElement>('[data-tp-act="edit"]')!.click(),
        type: (id: string, value: string): void => {
          const el = editor.element.querySelector<HTMLInputElement>(id)!;
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        },
        said: (): string | undefined => editor.element.querySelector('.tp-late')?.textContent ?? undefined,
        save: async () => {
          editor.element.querySelector<HTMLFormElement>('#tp-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          await flushMicrotasks();
          return h.postJson.mock.calls.at(-1);
        },
        stop: () => {
          editor.dispose();
          h.manager.dispose();
          h.events.dispose();
          h.registry.dispose();
        },
      };
    }

    it('is told what it costs under the fixed session’s own words, until the time or the session says otherwise', async () => {
      const f = await form({ mode: 'new' });
      f.type('#tp-text', 'Look again.');
      f.press('Once');
      f.type('#tp-at', '2026-09-30T05:00');
      expect(f.said()).toBeUndefined();
      f.press('In its topic');
      expect(f.said()).toMatch(LATE);
      expect(f.editor.element.querySelector('.tp-late')!.previousElementSibling!.textContent).toContain('for 24 hours');
      f.type('#tp-at', '2026-09-30T02:10');
      expect(f.said()).toBeUndefined();
      f.type('#tp-at', '2026-09-30T05:00');
      expect(f.said()).toMatch(LATE);
      setLocale('zh-CN');
      f.type('#tp-name', 'x');
      expect(f.said()).toMatch(/缓存多半已经过期，整段对话要按全价重读。没有特别的理由，就用新会话/);
      setLocale('en');
      f.press('New each run');
      expect(f.said()).toBeUndefined();
      f.stop();
    });

    it('is saved all the same, and nobody is asked', async () => {
      const f = await form({ mode: 'new' });
      f.type('#tp-text', 'Look again.');
      f.press('In its topic');
      f.type('#tp-cron', '*/30 * * * *');
      expect(f.said()).toBeUndefined();
      f.type('#tp-cron', '0 */3 * * *');
      expect(f.said()).toMatch(LATE);
      expect(await f.save()).toEqual(['/api/schedules/add', { task: expect.objectContaining({ prompt: 'Look again.', session: 'fixed', cron: '0 */3 * * *' }) }]);
      expect(document.querySelector('[role="alertdialog"], [role="dialog"]')).toBeNull();
      expect(f.editor.element.querySelector('#tp-form')).toBeNull();
      f.stop();
    });

    it('follows the gateway’s setting: when the form is opened again, and when it is looked at again', async () => {
      const f = await form({ mode: 'view' });
      f.edit();
      await flushMicrotasks();
      f.press('In its topic');
      f.type('#tp-cron', '0 */3 * * *');
      expect(f.said()).toMatch(LATE);

      f.limit.ms = 4 * 3_600_000;
      f.visibility.fire(false);
      f.visibility.fire(true);
      await flushMicrotasks();
      expect(f.said()).toBeUndefined();
      expect(f.editor.element.querySelector<HTMLInputElement>('#tp-cron')!.value).toBe('0 */3 * * *');
      f.stop();

      const page = await form({ mode: 'view', limitMs: 4 * 3_600_000 });
      page.limit.ms = 50 * 60_000;
      page.edit();
      await flushMicrotasks();
      page.press('In its topic');
      page.type('#tp-cron', '0 */3 * * *');
      expect(page.said()).toMatch(LATE);
      page.stop();

      const off = await form({ mode: 'new', limitMs: 0 });
      off.press('In its topic');
      off.type('#tp-cron', '0 */3 * * *');
      expect(off.said()).toBeUndefined();
      off.stop();
    });
  });

  it('offers the agent’s models in the model field once it is in use, and saves the id picked', async () => {
    let answer: (v: unknown) => void = () => {};
    const { manager, registry, getJson, postJson } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks: [SAMPLE_TASK] };
        if (path.startsWith('/api/schedules/task?')) return { ok: true, detail: structuredClone(SAMPLE_DETAIL) };
        if (path.startsWith('/api/models?')) return new Promise((r) => (answer = r));
        return {};
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    editor.init({ id: 'task-1', mode: 'edit' }, makePanelInitContext('schedule:task-1').ctx);
    await flushMicrotasks();

    // Opening the form asks nothing: the list costs a session of the agent.
    const models = (): string[] => getJson.mock.calls.map(([p]) => p).filter((p) => p.startsWith('/api/models'));
    expect(models()).toEqual([]);
    const field = (): HTMLInputElement => editor.element.querySelector<HTMLInputElement>('#tp-model')!;
    field().focus();
    expect(models()).toEqual(['/api/models?agent=coder']);
    expect(editor.element.textContent).toContain('Asking the agent for its models…');

    answer({
      ok: true,
      agent: 'coder',
      options: [
        { value: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash' },
        { value: 'kimi-k3', name: 'Kimi-K3' },
      ],
    });
    await flushMicrotasks();
    const listed = Array.from(field().closest('fh-combobox')!.querySelectorAll('datalist option')).map((o) => [
      (o as HTMLOptionElement).value,
      o.textContent,
    ]);
    expect(listed).toEqual([
      ['deepseek-v4.1-flash', 'Deepseek-V4.1-Flash'],
      ['kimi-k3', 'Kimi-K3'],
    ]);
    // Still in the field: the list opens without a second click, each id with its name.
    const rows = Array.from(document.querySelectorAll('[role="listbox"] [role="option"]'));
    expect(rows.map((r) => r.textContent)).toEqual(['deepseek-v4.1-flashDeepseek-V4.1-Flash', 'kimi-k3Kimi-K3']);

    (rows[0] as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(field().value).toBe('deepseek-v4.1-flash');
    field().blur();
    field().focus();
    expect(models()).toHaveLength(1);

    editor.element.querySelector<HTMLFormElement>('#tp-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();
    expect(postJson).toHaveBeenCalledWith('/api/schedules/edit', { id: 'task-1', edit: { model: 'deepseek-v4.1-flash' } });
    editor.dispose();
    manager.dispose();
  });

  it('shows a refused save in the daemon’s own words, not as a daemon it could not reach', async () => {
    const refusal = 'model "hy4 flash" fits more than one model of agent "coder": hy4flash, hy4flash-free; give its id';
    const { manager, registry } = makeHarness({
      postJson: async (path: string) => {
        throw new ApiError(`POST ${path} failed (400)`, 400, { ok: false, error: refusal });
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    editor.init({ id: 'task-1', mode: 'edit' }, makePanelInitContext('schedule:task-1').ctx);
    await flushMicrotasks();
    const field = editor.element.querySelector<HTMLInputElement>('#tp-model')!;
    field.value = 'hy4 flash';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    editor.element.querySelector<HTMLFormElement>('#tp-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();
    expect(editor.element.textContent).toContain(refusal);
    expect(editor.element.textContent).not.toContain('reach the daemon');
    editor.dispose();
    manager.dispose();
  });

  it('localizes fixed-window save refusals without CLI flags in zh-CN and en', async () => {
    const cliError =
      'a fixed-session task only lives 24h (until 2026-12-27 20:00 UTC) and this schedule has no run before then; use --session new for a longer-lived one';
    const fixedRefusal: SchedulePanelRefusal = {
      code: 'fixed-window',
      kind: 'agent',
      edited: false,
      expiresAt: 1700000100000 + 24 * 3_600_000,
      tz: 'UTC',
    };
    const runSave = async (locale: 'zh-CN' | 'en', refusal: SchedulePanelRefusal = fixedRefusal): Promise<string> => {
      setLocale(locale);
      const { manager, registry } = makeHarness({
        postJson: async (path: string) => {
          throw new ApiError(`POST ${path} failed (400)`, 400, { ok: false, error: cliError, refusal });
        },
      });
      manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
      await manager.activateAll();
      const editor = registry.getEditor('schedule')!.component();
      document.body.appendChild(editor.element);
      editor.init({ id: 'task-1', mode: 'edit' }, makePanelInitContext('schedule:task-1').ctx);
      await flushMicrotasks();
      const field = editor.element.querySelector<HTMLInputElement>('#tp-model')!;
      field.value = 'deepseek-v4.1-flash';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      editor.element.querySelector<HTMLFormElement>('#tp-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushMicrotasks();
      const text = editor.element.querySelector('.fh-notice')?.textContent ?? '';
      editor.dispose();
      manager.dispose();
      return text;
    };

    try {
      const zh = await runSave('zh-CN');
      expect(zh).toContain('固定话题');
      expect(zh).toContain('每次新建');
      expect(zh).not.toContain('--session new');
      expect(zh).not.toContain('fleetherd schedule');

      const en = await runSave('en');
      expect(en).toContain('In its topic');
      expect(en).toContain('New each run');
      expect(en).not.toContain('--session new');
      expect(en).not.toContain('fleetherd schedule');

      const zhEdit = await runSave('zh-CN', { ...fixedRefusal, edited: true });
      expect(zhEdit).toContain('固定话题');
      expect(zhEdit).toContain('每次新建');
      expect(zhEdit).not.toContain('fleetherd schedule rm');

      const enBash = await runSave('en', { ...fixedRefusal, kind: 'bash', edited: false });
      expect(enBash).toContain('In its topic');
      expect(enBash).toContain('Topic mode');
      expect(enBash).not.toContain('--bash');
    } finally {
      setLocale('en');
    }
  });

  it('says why the model field has no list, and asks again next time it is used', async () => {
    let calls = 0;
    const { manager, registry } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks: [SAMPLE_TASK] };
        if (path.startsWith('/api/schedules/task?')) return { ok: true, detail: structuredClone(SAMPLE_DETAIL) };
        if (path.startsWith('/api/models?')) {
          calls++;
          return { ok: false, agent: 'coder', reason: 'error', text: 'Could not start the agent: no answer in 45s' };
        }
        return {};
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    editor.init({ id: 'task-1', mode: 'edit' }, makePanelInitContext('schedule:task-1').ctx);
    await flushMicrotasks();
    const field = editor.element.querySelector<HTMLInputElement>('#tp-model')!;
    field.focus();
    await flushMicrotasks();
    expect(editor.element.textContent).toContain('Could not start the agent: no answer in 45s');
    expect(field.closest('fh-combobox')!.querySelectorAll('datalist option')).toHaveLength(0);
    field.blur();
    editor.element.querySelector<HTMLInputElement>('#tp-model')!.focus();
    await flushMicrotasks();
    expect(calls).toBe(2);
    editor.dispose();
    manager.dispose();
  });

  it('says a task in the page’s language: a plain schedule, a state word, a countdown, and the next run in the head', async () => {
    const tz = browserTimeZone();
    const active: SchedulePanelTask = { ...SAMPLE_TASK, cron: '0 2 * * *', tz, session: 'new', agent: 'coder' };
    const paused: SchedulePanelTask = { ...SAMPLE_TASK, id: 'task-2', name: 'mirror-sync', state: 'paused', cron: '*/30 * * * *', tz };
    const { registry, events, manager } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks: [active, paused] };
        if (path.startsWith('/api/schedules/task?')) return { ok: true, detail: { ...structuredClone(SAMPLE_DETAIL), task: active } };
        return {};
      },
    });
    setLocale('zh-CN');
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const view = registry.getView('schedules')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedules').ctx);
    await flushMicrotasks();
    const rowOf = (id: string) => view.element.querySelector<HTMLElement>(`.sched-item[data-id="${id}"]`)!;
    expect(rowOf('task-1').querySelector('.sched-when')?.textContent).toBe('每天 02:00');
    // nextAt is 58m20s away: a countdown in minutes, in Chinese.
    expect(rowOf('task-1').querySelector('.sched-row-age')?.textContent).toBe('58分钟后');
    expect(rowOf('task-2').querySelector('.sched-when')?.textContent).toBe('每 30 分钟');
    expect(rowOf('task-2').querySelector('.sched-row-age')?.textContent).toBe('已暂停');
    expect(view.element.textContent).not.toMatch(/\bpaused\b|0 2 \* \* \*/);

    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    editor.init({ id: 'task-1', mode: 'view' }, makePanelInitContext('schedule:task-1').ctx);
    await flushMicrotasks();
    expect(editor.element.querySelector('.fh-schedule-editor-head .fh-pill')?.textContent).toBe('启用');
    const sub = editor.element.querySelector<HTMLElement>('.fh-schedule-editor-sub')!;
    expect(sub.textContent).toMatch(/^下次 \S+ \d\d:\d\d（58分钟后） · 上次 成功 18分钟前$/);
    const kv = (key: string) => editor.element.querySelector(`.tp-kv [data-kv="${key}"] dd`)?.textContent?.replace(/\s+/g, ' ').trim();
    expect(kv('when')).toBe('每天 02:00');
    expect(kv('agent')).toBe('coder');
    expect(kv('session')).toBe('每次新建会话');
    expect(editor.element.querySelector('.tp-body')?.classList.contains('is-code')).toBe(false);

    editor.dispose();
    view.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('lists a scheduled run by its task name and time, without the clock glyph and the date its day group already says', async () => {
    const { registry, events, manager } = makeHarness({
      topicsList: [
        { id: 'topic-main', title: 'Main Workspace', lastAt: 1700000000000 },
        { id: 'sess-1', title: '[coder] ⏰ nightly-ci-report · 2023-11-14 22:13', lastAt: 1700000000000, scheduled: true, task: 'task-1', msgCount: 2 },
        { id: 'sess-2', title: '[coder] ⏰ market-watch · 2023-11-14', lastAt: 1700000000000, scheduled: true, task: 'task-9', msgCount: 2 },
      ],
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const sessions = registry.getView('schedule-sessions')!.component();
    document.body.appendChild(sessions.element);
    sessions.init(undefined, makePanelInitContext('schedule-sessions').ctx);
    await flushMicrotasks();
    sessions.element.querySelector<HTMLButtonElement>('.fh-schedules-sess-mode [data-seg-value="day"]')!.click();
    const row = (id: string) => sessions.element.querySelector<HTMLElement>(`.wb-topic-row[data-topic="${id}"]`)!;
    expect(row('sess-1').querySelector('.topic-title')?.textContent).toBe('nightly-ci-report');
    expect(row('sess-1').querySelector('.topic-clock')?.textContent).toBe('22:13');
    expect(row('sess-1').querySelector('.topic-run-name')?.getAttribute('title')).toBe('⏰ nightly-ci-report · 2023-11-14 22:13');
    // A daily session's title has only the day: its time is when it was last active.
    expect(row('sess-2').querySelector('.topic-title')?.textContent).toBe('market-watch');
    expect(row('sess-2').querySelector('.topic-clock')?.textContent).toMatch(/^\d\d:\d\d$/);
    expect(sessions.element.querySelector('.fh-schedules-session-list')?.textContent).not.toContain('⏰');

    sessions.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('folds the runs nobody was told of under the ones somebody was, by task and by day', async () => {
    const at = 1700000000000;
    const run = (id: string, ago: number, over: object = {}) => ({ id, title: `[coder] ⏰ patrol · 2023-11-14 2${ago}:00`, lastAt: at - ago, scheduled: true, task: 'mid', ...over });
    const topicsList = [
      { id: 'topic-main', title: 'Main Workspace', lastAt: at },
      run('q1', 0, { quiet: true }),
      run('told', 1),
      run('q2', 2, { quiet: true }),
      { ...run('only', 3, { quiet: true, task: 'all' }), title: '[coder] ⏰ silent · 2023-11-14 22:00' },
    ] as unknown as TopicInfo[];
    const tasks = [
      { ...SAMPLE_TASK, id: 'mid', name: 'patrol', kind: 'bash' },
      { ...SAMPLE_TASK, id: 'all', name: 'silent', kind: 'bash' },
    ] as SchedulePanelTask[];
    const { registry, events, manager } = makeHarness({
      topicsList,
      getJson: async (path: string) => (path === '/api/schedules' ? { enabled: true, tasks } : {}),
    });
    manager.register(createSchedulesPlugin({ now: () => at + 100_000 }), { builtin: true });
    await manager.activateAll();
    const view = registry.getView('schedule-sessions')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedule-sessions').ctx);
    await flushMicrotasks();
    const head = (key: string) => view.element.querySelector<HTMLElement>(`[data-sgroup="${key}"]`);
    const rows = (within = '') => Array.from(view.element.querySelectorAll<HTMLElement>(`${within} .wb-topic-row`)).map((r) => r.getAttribute('data-topic'));
    try {
      expect(head('task:mid')!.querySelector('.sess-group-count')?.textContent).toBe('3');
      head('task:mid')!.click();
      expect(rows('[data-sess-task="task:mid"]')).toEqual(['told']);
      const fold = head('quiet:task:mid')!;
      expect(fold.textContent).toContain('Quiet runs');
      expect(fold.querySelector('.sess-group-count')?.textContent).toBe('2');
      fold.click();
      expect(rows('[data-sess-task="task:mid"]')).toEqual(['told', 'q1', 'q2']);
      // With nothing else in the group there is nothing to fold them under.
      head('task:all')!.click();
      expect(head('quiet:task:all')).toBeNull();
      expect(rows('[data-sess-task="task:all"]')).toEqual(['only']);

      view.element.querySelector<HTMLButtonElement>('.fh-schedules-sess-mode [data-seg-value="day"]')!.click();
      expect(rows()).toEqual(['told']);
      const day = Array.from(view.element.querySelectorAll<HTMLElement>('[data-sgroup^="quiet:d:"]'));
      expect(day).toHaveLength(1);
      day[0]!.click();
      expect(rows()).toEqual(['told', 'q1', 'q2', 'only']);
    } finally {
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('groups sessions by task, highest priority first, folds the low ones, and refolds when the settings page moves the threshold', async () => {
    const tasks: SchedulePanelTask[] = [
      { ...SAMPLE_TASK, id: 'hi', name: 'holdings', priority: 2 },
      { ...SAMPLE_TASK, id: 'mid', name: 'patrol' },
      { ...SAMPLE_TASK, id: 'log', name: 'radar', priority: -1, kind: 'bash', agent: undefined },
    ];
    const at = 1700000000000;
    const topicsList = [
      { id: 'topic-main', title: 'Main Workspace', lastAt: at },
      { id: 'r-log', title: '[coder] ⏰ radar · 2023-11-14', lastAt: at + 50, scheduled: true, task: 'log' },
      {
        id: 'r-mid',
        title: '[coder] ⏰ patrol · 2023-11-14 22:00',
        lastAt: at + 40,
        scheduled: true,
        task: 'mid',
        line: 'the agent refused this request',
        outcome: { kind: 'failed', at: at + 40, line: 'the agent refused this request' },
      },
      {
        id: 'r-hi-2',
        title: '[coder] ⏰ holdings · 2023-11-14',
        lastAt: at + 10,
        scheduled: true,
        task: 'hi',
        line: 'Behind plan by 12k: buy today',
        outcome: { kind: 'done', at: at + 10, line: 'Behind plan by 12k: buy today' },
      },
      { id: 'r-hi-alerts', title: '⏰ holdings · alerts', lastAt: at - 10, scheduled: true, task: 'hi' },
      { id: 'r-hi-1', title: '[coder] ⏰ holdings · 2023-11-13', lastAt: at - 86_400_000, scheduled: true, task: 'hi' },
    ] as unknown as TopicInfo[];
    const { registry, events, manager } = makeHarness({
      topicsList,
      getJson: async (path: string) => (path === '/api/schedules' ? { enabled: true, tasks } : {}),
    });
    manager.register(createSchedulesPlugin({ now: () => at + 100_000 }), { builtin: true });
    await manager.activateAll();
    const view = registry.getView('schedule-sessions')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedule-sessions').ctx);
    await flushMicrotasks();
    const heads = () => Array.from(view.element.querySelectorAll<HTMLElement>('[data-sgroup]')).map((el) => el.getAttribute('data-sgroup'));
    try {
      expect(view.element.querySelector('.fh-schedules-sess-mode [data-seg-value="task"]')?.classList.contains('is-active')).toBe(true);
      // Highest priority first; the bash task below 0 waits in the folded group at the bottom.
      expect(heads()).toEqual(['task:hi', 'task:mid', 'low']);
      const hi = view.element.querySelector<HTMLElement>('[data-sgroup="task:hi"]')!;
      expect(hi.querySelector('.sess-group-count')?.textContent).toBe('3');
      expect(hi.querySelector('.sched-prio.up')?.textContent).toBe('2');
      // Folded, a task's head says what its latest run came to.
      expect(hi.querySelector('.sess-task-line')?.textContent).toBe('Behind plan by 12k: buy today');
      const mid = view.element.querySelector<HTMLElement>('[data-sgroup="task:mid"]')!;
      expect(mid.querySelector('.sess-task-line.is-failed')).not.toBeNull();
      const low = view.element.querySelector<HTMLElement>('[data-sgroup="low"]')!;
      expect(low.textContent).toContain('Low priority (below 0)');
      expect(low.textContent).toContain('1 task');
      expect(view.element.querySelector('[data-sgroup="task:log"]')).toBeNull();

      // Opened, each run is headed by its day, with what it came to under it; the task's alerts say what they are.
      hi.click();
      const rows = Array.from(view.element.querySelectorAll<HTMLElement>('[data-sess-task="task:hi"] .wb-topic-row'));
      expect(rows.map((r) => r.getAttribute('data-topic'))).toEqual(['r-hi-2', 'r-hi-alerts', 'r-hi-1']);
      expect(rows.map((r) => r.querySelector('.topic-title')?.textContent)).toEqual(['Today', 'alerts', 'Yesterday']);
      expect(rows[0]!.querySelector('.topic-outcome')?.textContent).toBe('Behind plan by 12k: buy today');
      low.click();
      expect(heads()).toEqual(['task:hi', 'task:mid', 'low', 'task:log']);
      view.element.querySelector<HTMLElement>('[data-sgroup="task:log"]')!.click();
      expect(view.element.querySelector('[data-sess-task="task:log"] .topic-outcome.is-empty')?.textContent).toBe('Command output only, no agent reply');

      // The settings page turns folding off: the list refolds at once.
      const section = registry.getSettingsSection('schedule-sessions')!;
      const prefs = section.component();
      document.body.appendChild(prefs.element);
      prefs.init(undefined, makePanelInitContext('settings').ctx);
      prefs.element.querySelector<HTMLButtonElement>('#fh-pref-sched-fold')!.click();
      expect(heads()).toEqual(['task:hi', 'task:mid', 'task:log']);
      prefs.dispose();

      // By day, the same order inside each day.
      view.element.querySelector<HTMLButtonElement>('.fh-schedules-sess-mode [data-seg-value="day"]')!.click();
      const today = Array.from(view.element.querySelectorAll<HTMLElement>('.sess-group')[0]!.querySelectorAll('.wb-topic-row[data-topic]'));
      expect(today.map((r) => r.getAttribute('data-topic'))).toEqual(['r-hi-2', 'r-hi-alerts', 'r-mid', 'r-log']);
      // There the task is not the heading, so the row keeps both parts of the title.
      expect(today[1]!.querySelector('.topic-title')?.textContent).toContain('holdings · alerts');
    } finally {
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('lifts the runs that need the person and the ones still going above the rest, as the topic list does', async () => {
    const tasks: SchedulePanelTask[] = [
      { ...SAMPLE_TASK, id: 'hi', name: 'holdings', priority: 2 },
      { ...SAMPLE_TASK, id: 'mid', name: 'patrol' },
      { ...SAMPLE_TASK, id: 'log', name: 'radar', priority: -1 },
    ];
    const at = 1700000000000;
    const run = (id: string, task: string, extra: Record<string, unknown> = {}) => ({
      id,
      title: `[coder] ⏰ ${tasks.find((t) => t.id === task)!.name} · 2023-11-14 22:00`,
      lastAt: at,
      scheduled: true,
      task,
      ...extra,
    });
    const topicsList = [
      { id: 'topic-main', title: 'Main Workspace', lastAt: at },
      run('r-ask', 'mid', { asking: true, running: true, stage: 'answer' }),
      run('r-done', 'hi', { stage: 'review', outcome: { kind: 'done', at, line: 'report ready' } }),
      run('r-run', 'hi', { running: true, runningSince: at }),
      run('r-parent', 'mid'),
      { id: 'r-kid', title: '[coder] training', lastAt: at, parent: 'r-parent', stage: 'monitoring', bg: 1 },
      run('r-low-review', 'log', { stage: 'review' }),
      run('r-low-failed', 'log', { stage: 'failed', outcome: { kind: 'failed', at, line: 'exit 1' } }),
      run('r-low-plan', 'log', { stage: 'decide', decide: ['Go'], line: 'Rebalance to 40/60.' }),
      run('r-old-plan', 'mid', { stage: 'decide', decide: ['Go'], lastAt: at - 4 * 86_400_000 }),
      run('r-quiet', 'mid', { lastAt: at - 10 }),
    ] as unknown as TopicInfo[];
    const { registry, events, manager } = makeHarness({
      topicsList,
      getJson: async (path: string) => (path === '/api/schedules' ? { enabled: true, tasks } : {}),
    });
    manager.register(createSchedulesPlugin({ now: () => at + 100_000 }), { builtin: true });
    await manager.activateAll();
    const view = registry.getView('schedule-sessions')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedule-sessions').ctx);
    await flushMicrotasks();
    const section = (key: string) =>
      Array.from(view.element.querySelectorAll<HTMLElement>(`[data-sess-state="${key}"] > .wb-topic-swipe-wrap .wb-topic-row, [data-sess-state="${key}"] > .wb-topic-row`))
        .map((r) => r.getAttribute('data-topic'))
        .filter((id) => id !== 'r-kid');
    try {
      const heads = Array.from(view.element.querySelectorAll('.fh-schedules-session-list > .sess-state > .wb-topics-grp, .fh-schedules-session-list > .wb-topics-grp')).map((h) => h.textContent);
      expect(heads).toEqual(['Needs you', 'Running', 'Idle']);
      // A question, a proposal, a failure and an unseen result; a low-priority task's routine result
      // stays folded, and a proposal nobody took up in days lifts nothing.
      expect(section('topics.groupNeeds').sort()).toEqual(['r-ask', 'r-done', 'r-low-failed', 'r-low-plan']);
      // A turn running, and a run whose sub-agent waits on its own background command.
      expect(section('topics.groupRunning').sort()).toEqual(['r-parent', 'r-run']);
      const done = view.element.querySelector<HTMLElement>('[data-sess-state="topics.groupNeeds"] .wb-topic-row[data-topic="r-done"]')!;
      expect(done.querySelector('.topic-title')?.textContent).toBe('holdings');
      expect(done.querySelector('.topic-clock')?.textContent).toMatch(/22:00$/);
      // The rest keep their task groups below.
      const groups = Array.from(view.element.querySelectorAll<HTMLElement>('[data-sgroup]')).map((el) => el.getAttribute('data-sgroup'));
      expect(groups).toEqual(['task:mid', 'low']);
      expect(view.element.querySelector('[data-sgroup="task:mid"] .sess-group-count')?.textContent).toBe('2');
    } finally {
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('puts a dot on Sessions for a run that proposed something, until the proposal is old', async () => {
    const { registry, events, manager, topicsData } = makeHarness({
      getJson: async (path) => (path === '/api/schedules' ? { enabled: true, tasks: [SAMPLE_TASK] } : {}),
    });
    manager.register(createSchedulesPlugin(), { builtin: true });
    await manager.activateAll();
    const plan = { id: 'sess-plan', title: 'Plan', scheduled: true, stage: 'decide', decide: ['Go'] };
    topicsData.push({ ...plan, lastAt: Date.now() - 4 * 86_400_000 });
    expect(registry.getActivityBadge('schedule-sessions')).toBeNull();
    topicsData.push({ ...plan, id: 'sess-new', lastAt: Date.now() });
    expect(registry.getActivityBadge('schedule-sessions')).toBe('dot');
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('puts a dot on Sessions for a session awaiting the user, and none on Scheduled for a running task', async () => {
    let tasks: SchedulePanelTask[] = [SAMPLE_TASK];
    const { registry, events, manager, topicsData } = makeHarness({
      getJson: async (path) => (path === '/api/schedules' ? { enabled: true, tasks } : {}),
    });
    manager.register(createSchedulesPlugin(), { builtin: true });
    await manager.activateAll();
    await registry.executeCommand('schedules.refresh');

    expect(registry.getActivityBadge('schedules')).toBeNull();
    expect(registry.getActivityBadge('schedule-sessions')).toBeNull();
    topicsData.push({ id: 'sess-ask', title: 'Needs reply', lastAt: 1700000000000, scheduled: true, asking: true });
    expect(registry.getActivityBadge('schedule-sessions')).toBe('dot');
    expect(registry.getActivityBadge('schedules')).toBeNull();

    topicsData.pop();
    tasks = [{ ...SAMPLE_TASK, running: true }];
    await registry.executeCommand('schedules.refresh');
    await flushMicrotasks();
    expect(registry.getActivityBadge('schedules')).toBeNull();
    expect(registry.getActivityBadge('schedule-sessions')).toBeNull();

    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('generates cron expressions from daily, weekly, and interval quick presets', async () => {
    const { registry, events, manager } = makeHarness();
    manager.register(createSchedulesPlugin(), { builtin: true });
    await manager.activateAll();

    const editorEntry = registry.getEditor('schedule')!;
    const editor = editorEntry.component();
    document.body.appendChild(editor.element);
    editor.init({ id: null, mode: 'new' }, makePanelInitContext('schedule:new').ctx);
    await flushMicrotasks();

    const pickSeg = (val: string): void => {
      const group = editor.element.querySelector<HTMLElement>('[aria-label="Repeats or once"]')!;
      const btn = group.querySelector<HTMLButtonElement>(`[data-seg-value="${val}"]`)!;
      btn.click();
    };
    const cronVal = (): string => editor.element.querySelector<HTMLInputElement>('#tp-cron')!.value;

    pickSeg('daily');
    const timeEl = editor.element.querySelector<HTMLInputElement>('#tp-quick-time')!;
    timeEl.value = '02:30';
    timeEl.dispatchEvent(new Event('input', { bubbles: true }));
    expect(cronVal()).toBe('30 2 * * *');

    pickSeg('weekly');
    const dowEl = editor.element.querySelector<FhDropdownElement>('#tp-quick-dow')!;
    dowEl.click();
    document.querySelector<HTMLElement>('#fh-dd-pop [data-value="5"]')!.click();
    expect(cronVal()).toBe('30 2 * * 5');

    pickSeg('interval');
    const everyEl = editor.element.querySelector<HTMLInputElement>('#tp-quick-every')!;
    everyEl.value = '15';
    everyEl.dispatchEvent(new Event('input', { bubbles: true }));
    expect(cronVal()).toBe('*/15 * * * *');

    const unitEl = editor.element.querySelector<FhDropdownElement>('#tp-quick-unit')!;
    unitEl.value = 'h';
    unitEl.dispatchEvent(new Event('change', { bubbles: true }));
    expect(cronVal()).toBe('0 */15 * * *');

    editor.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('keeps an open task row menu anchored across list repaints and closes if the task is removed', async () => {
    let tasks: SchedulePanelTask[] = [
      SAMPLE_TASK,
      { ...SAMPLE_TASK, id: 'task-2', name: 'second-task', state: 'paused' },
    ];
    const { registry, events, manager } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks };
        return {};
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const view = registry.getView('schedules')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedules').ctx);
    await flushMicrotasks();

    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('data-task-menu') === 'task-1' && this.isConnected) {
        return { left: 210, right: 234, top: 110, bottom: 134, width: 24, height: 24, x: 210, y: 110, toJSON: () => ({}) } as DOMRect;
      }
      return origGetRect.call(this);
    });

    try {
      const moreBtn = view.element.querySelector<HTMLButtonElement>('[data-task-menu="task-1"]')!;
      moreBtn.click();

      const menuEl = document.querySelector<HTMLElement>('.fh-menu:not([hidden])')!;
      expect(menuEl).not.toBeNull();
      const leftBefore = menuEl.style.left;
      const topBefore = menuEl.style.top;
      expect(topBefore).toBe('138px');

      // Repaint via refresh keeps menu open, anchored, and aria-expanded="true"
      tasks = [
        { ...SAMPLE_TASK, id: 'task-2', name: 'second-task', state: 'active', running: true },
        SAMPLE_TASK,
      ];
      await registry.executeCommand('schedules.refresh');
      await flushMicrotasks();

      expect(menuEl.hidden).toBe(false);
      expect(menuEl.style.left).toBe(leftBefore);
      expect(menuEl.style.top).toBe(topBefore);
      expect(view.element.querySelector('[data-task-menu="task-1"]')?.getAttribute('aria-expanded')).toBe('true');

      // Removing the task closes the open menu
      tasks = [{ ...SAMPLE_TASK, id: 'task-2', name: 'second-task', state: 'active' }];
      await registry.executeCommand('schedules.refresh');
      await flushMicrotasks();
      expect(menuEl.hidden).toBe(true);
    } finally {
      rectSpy.mockRestore();
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('keeps status chips in the filter panel and exposes sort options via popup menu', async () => {
    const tasks: SchedulePanelTask[] = [
      SAMPLE_TASK,
      { ...SAMPLE_TASK, id: 'task-2', name: 'beta-paused', state: 'paused', nextAt: 1700000200000 },
    ];
    const { registry, events, manager } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks };
        return {};
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const view = registry.getView('schedules')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedules').ctx);
    await flushMicrotasks();

    try {
      const pinsEl = view.element.querySelector<HTMLElement>('.fh-fb-pins')!;
      expect(pinsEl.hidden).toBe(true);
      expect(pinsEl.querySelectorAll('.fh-fb-chip').length).toBe(0);

      const pausedChip = view.element.querySelector<HTMLButtonElement>(
        '.fh-fb-panel [data-fb-group="status"][data-fb-value="paused"]',
      )!;
      expect(pausedChip).not.toBeNull();
      pausedChip.click();
      expect(view.element.querySelector<HTMLElement>('.fh-fb-dot')!.hidden).toBe(false);
      expect(Array.from(view.element.querySelectorAll('.sched-item')).map((el) => el.getAttribute('data-id'))).toEqual([
        'task-2',
      ]);
      pausedChip.click();

      const sortBtn = view.element.querySelector<HTMLButtonElement>('.fh-fb-sort-btn')!;
      expect(sortBtn).not.toBeNull();
      sortBtn.click();
      const sortMenu = document.querySelector<HTMLElement>('.fh-fb-sort-menu:not([hidden])')!;
      expect(sortMenu).not.toBeNull();
      expect(
        Array.from(sortMenu.querySelectorAll<HTMLElement>('[data-menu-id^="sort:"]')).map((el) =>
          el.getAttribute('data-menu-id'),
        ),
      ).toEqual(['sort:status', 'sort:next', 'sort:last', 'sort:created', 'sort:priority']);
      expect(sortMenu.querySelector('[data-menu-id="sort:status"]')?.classList.contains('is-checked')).toBe(true);
      expect(sortMenu.querySelector('[data-menu-id="dir:asc"]')?.classList.contains('is-checked')).toBe(true);
      sortMenu.querySelector<HTMLButtonElement>('[data-menu-id="dir:desc"]')!.click();
      expect(Array.from(view.element.querySelectorAll('.sched-item')).map((el) => el.getAttribute('data-id'))).toEqual([
        'task-2',
        'task-1',
      ]);
    } finally {
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('renders scheduled sessions with the shared wb-topic-swipe-wrap component, menus, swipe actions and sub-agent folding, and a task page reaches them from its runs', async () => {
    const onStarTopic = vi.fn();
    const onEndTopic = vi.fn();
    const menuAction = vi.fn();
    const { registry, events, manager, openTopic } = makeHarness({
      topicsList: [
        { id: 'topic-main', title: 'Main Workspace', lastAt: 1700000000000 },
        {
          id: 'sess-1',
          title: 'nightly-ci-report #3',
          lastAt: 1700000000000,
          scheduled: true,
          task: 'task-1',
          live: true,
          msgCount: 4,
        },
        {
          id: 'sess-1-sub',
          title: 'Sub-agent worker',
          parent: 'sess-1',
          lastAt: 1700000000500,
          live: true,
        },
      ],
    });
    registry.registerMenu('topic.row', {
      id: 'topics.testAction',
      label: 'Custom Action',
      group: '1_primary',
      order: 10,
      run: (target: unknown) => {
        menuAction(target);
      },
    });
    manager.register(
      createSchedulesPlugin({
        now: () => 1700000100000,
        registry,
        onStarTopic,
        onEndTopic,
      }),
      { builtin: true },
    );
    await manager.activateAll();

    const view = registry.getView('schedule-sessions')!.component();
    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(view.element);
    document.body.appendChild(editor.element);
    view.init(undefined, makePanelInitContext('schedule-sessions').ctx);
    editor.init({ id: 'task-1', mode: 'view' }, makePanelInitContext('schedule:task-1').ctx);
    await flushMicrotasks();

    try {
      // The sessions view uses shared wb-topic-swipe-wrap + sub-agent folding + swipe + context menu.
      view.element.querySelector<HTMLButtonElement>('[data-sgroup="task:task-1"]')!.click();
      const listEl = view.element.querySelector<HTMLElement>('.fh-schedules-session-list.wb-topics-list')!;
      expect(listEl).not.toBeNull();
      expect(listEl.querySelector('.wb-topic-swipe-wrap[data-swipe-wrap="sess-1"]')).not.toBeNull();
      // Sub-agent is folded by default until [data-fold] is clicked.
      expect(listEl.querySelector('[data-topic="sess-1-sub"]')).toBeNull();
      listEl.querySelector<HTMLButtonElement>('[data-fold="sess-1"]')!.click();
      expect(listEl.querySelector('.wb-topic-swipe-wrap[data-swipe-wrap="sess-1-sub"]')).not.toBeNull();

      // Swipe star & stop buttons invoke callbacks.
      listEl.querySelector<HTMLButtonElement>('[data-swipe-act="star"][data-swipe-id="sess-1"]')!.click();
      expect(onStarTopic).toHaveBeenCalledWith('sess-1', true);
      listEl.querySelector<HTMLButtonElement>('[data-swipe-act="stop"][data-swipe-id="sess-1"]')!.click();
      expect(onEndTopic).toHaveBeenCalledWith('sess-1');

      // Row ⋯ button opens shared topic.row menu.
      listEl.querySelector<HTMLButtonElement>('[data-rm="sess:sess-1"]')!.click();
      const menuBtn = document.body.querySelector<HTMLButtonElement>('.wb-topic-row-menu [data-menu-id="topics.testAction"]')!;
      expect(menuBtn).not.toBeNull();
      menuBtn.click();
      expect(menuAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-1' }));

      // The task page has no Sessions box of its own any more: each run row opens the run's topic.
      expect(editor.element.querySelector('.tp-topics')).toBeNull();
      expect(editor.element.querySelector('.wb-topic-swipe-wrap')).toBeNull();
      editor.element.querySelector<HTMLButtonElement>('.fh-runs-table .tp-run-open[data-tp-topic="sess-1"]')!.click();
      expect(openTopic).toHaveBeenCalledWith('sess-1');
    } finally {
      editor.dispose();
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('keeps archived tasks in a folded group of their own, loaded a page at a time once it is opened', async () => {
    localStorage.removeItem('aa_sched_filter');
    const old = (n: number): SchedulePanelTask => ({ ...SAMPLE_TASK, id: `old-${n}`, name: `old build ${n}`, state: 'done' });
    const pages: Record<string, SchedulePanelTask[]> = { 0: [old(1), old(2)], 2: [old(2), old(3)] };
    let count = 3;
    const { registry, events, manager, getJson } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks: [SAMPLE_TASK], archived: { count, names: [] } };
        const offset = /^\/api\/schedules\/archive\?offset=(\d+)$/.exec(path)?.[1];
        return offset === undefined ? {} : { count, tasks: pages[offset] ?? [] };
      },
      postJson: async () => {
        count = 2;
        return { ok: true, tasks: [SAMPLE_TASK] };
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const view = registry.getView('schedules')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedules').ctx);
    await flushMicrotasks();
    const group = () => view.element.querySelector<HTMLElement>('[data-task-group="archived"]')!;
    const ids = () => Array.from(group().querySelectorAll<HTMLElement>('.sched-item')).map((el) => el.dataset.id);
    const asked = () => getJson.mock.calls.filter(([p]) => String(p).includes('/archive')).length;
    try {
      expect(group().querySelector('.sess-group-count')?.textContent).toBe('3');
      expect(group().querySelector<HTMLElement>('.task-group-rows')!.hidden).toBe(true);
      expect(asked()).toBe(0);

      group().querySelector<HTMLButtonElement>('[data-tgroup]')!.click();
      await flushMicrotasks();
      expect(ids()).toEqual(['old-1', 'old-2']);
      expect(asked()).toBe(1);

      const more = group().querySelector<HTMLButtonElement>('[data-archive-more]')!;
      expect(more.textContent?.trim()).toBe('Show more (2 of 3)');
      more.click();
      await flushMicrotasks();
      expect(ids()).toEqual(['old-1', 'old-2', 'old-3']);
      expect(group().querySelector('[data-archive-more]')).toBeNull();

      // Found by a search, it is a match like any other.
      const search = view.element.querySelector<HTMLInputElement>('input[placeholder="Search tasks"]')!;
      const find = (q: string) => {
        search.value = q;
        search.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const none = () => view.element.querySelector('.sched-none');
      const summary = () => view.element.querySelector('.fh-fb-sumtext')?.textContent;
      find('old build 3');
      expect([ids(), summary(), none()]).toEqual([['old-3'], 'Showing 1 of 4', null]);
      find('nothing like it');
      expect([summary(), none() !== null]).toEqual(['Showing 0 of 4', true]);
      find('');

      // Deleted from its row, it goes from the group and from the count.
      group().querySelector<HTMLButtonElement>('[data-task-menu="old-2"]')!.click();
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) => el.textContent?.includes('Delete'))!.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!.click();
      await flushMicrotasks();
      expect(ids()).toEqual(['old-1', 'old-3']);
      expect(group().querySelector('.sess-group-count')?.textContent).toBe('2');
    } finally {
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('keeps an archived task\u2019s sessions under its name and priority, and calls only a deleted one deleted', async () => {
    const at = 1700000000000;
    const run = (id: string, task: string) => ({ id, title: `[coder] ⏰ ${task} · 2023-11-14`, lastAt: at, scheduled: true, task });
    const { registry, events, manager } = makeHarness({
      topicsList: [{ id: 'topic-main', title: 'Main', lastAt: at }, run('r-1', 'quiet'), run('r-2', 'kept'), run('r-3', 'gone')] as unknown as TopicInfo[],
      getJson: async (path: string) =>
        path === '/api/schedules'
          ? {
              enabled: true,
              tasks: [],
              archived: { count: 2, names: [{ id: 'quiet', name: 'radar', kind: 'bash', priority: -1 }, { id: 'kept', name: 'Kept task', kind: 'agent' }] },
            }
          : {},
    });
    manager.register(createSchedulesPlugin({ now: () => at + 100_000 }), { builtin: true });
    await manager.activateAll();
    const view = registry.getView('schedule-sessions')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedule-sessions').ctx);
    await flushMicrotasks();
    const head = (key: string) => view.element.querySelector<HTMLElement>(`[data-sgroup="${key}"]`);
    try {
      expect(head('task:kept')?.textContent).toContain('Kept task');
      expect(head('task:kept')?.querySelector('.sess-task-gone')).toBeNull();
      expect(head('task:gone')?.querySelector('.sess-task-gone')?.textContent).toBe('Deleted');
      expect(head('task:quiet')).toBeNull();
      expect(head('low')).not.toBeNull();
    } finally {
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it.each([
    ['archived', false],
    ['deleted', true],
    ['out of reach', false],
  ])('a task page whose task left the list because it was %s: closes = %s', async (why, closes) => {
    let gone = false;
    const { registry, events, manager } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks: gone ? [] : [SAMPLE_TASK] };
        if (!path.startsWith('/api/schedules/task?')) return {};
        const detail = structuredClone(SAMPLE_DETAIL);
        if (!gone) return { ok: true, detail };
        if (why === 'archived') return { ok: true, detail: { ...detail, task: { ...SAMPLE_TASK, state: 'done' }, locked: 'over', archived: true } };
        if (why === 'deleted') return { ok: false, error: 'no scheduled task #task-1' };
        throw new TypeError('Failed to fetch');
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    const panel = makePanelInitContext('schedule:task-1');
    editor.init({ id: 'task-1', mode: 'view' }, panel.ctx);
    await registry.executeCommand('schedules.refresh');
    await flushMicrotasks();
    const has = (sel: string): boolean => editor.element.querySelector(sel) !== null;
    try {
      expect(has('[data-tag-input]')).toBe(true);
      gone = true;
      await registry.executeCommand('schedules.refresh');
      await flushMicrotasks();
      expect(panel.close).toHaveBeenCalledTimes(closes ? 1 : 0);
      if (why === 'archived') {
        expect(editor.element.querySelector('[data-kv="id"]')?.textContent).toContain('archived');
        expect(has('[data-tag-input]') || has('[data-tag-del]') || has('[data-tp-act="run"]')).toBe(false);
        expect(has('[data-tp-act="remove"]')).toBe(true);
      }
    } finally {
      editor.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('groups tasks by tag by default, collapses ended tasks, shows health sparkbar/badge, and auto-expands on search without overwriting persisted fold state', async () => {
    localStorage.removeItem('aa_sched_filter');
    const tasks: SchedulePanelTask[] = [
      {
        ...SAMPLE_TASK,
        id: 't-fail',
        name: 'deploy-check',
        tags: ['ops', 'ci'],
        agent: 'coder',
        recent: ['failed', 'failed', 'ok', 'interrupted'],
        failStreak: 2,
        last: { at: 1699999000000, atText: 'today', status: 'failed' },
      },
      {
        ...SAMPLE_TASK,
        id: 't-untagged',
        name: 'cleanup-tmp',
        tags: [],
        kind: 'bash',
        agent: undefined,
        run: 'bash · 2m · myhost',
        recent: Array.from({ length: 12 }, (_, i) => (i === 0 ? 'ok' : 'skipped')),
        failStreak: 0,
      },
      {
        ...SAMPLE_TASK,
        id: 't-ended',
        name: 'one-shot-migration',
        tags: ['ops'],
        state: 'done',
        recent: ['ok'],
        failStreak: 0,
      },
    ];

    const { registry, events, manager, storage } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks };
        return {};
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const view = registry.getView('schedules')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedules').ctx);
    await flushMicrotasks();

    try {
      // Default grouping: tag (ops, Uncategorized) + collapsed Ended at the bottom.
      const groupHeads = Array.from(view.element.querySelectorAll<HTMLButtonElement>('[data-tgroup]'));
      expect(groupHeads.map((b) => b.dataset.tgroup)).toEqual(['tag:ops', 'tag:__untagged__', 'ended']);
      expect(groupHeads[0]?.getAttribute('aria-expanded')).toBe('true');
      expect(groupHeads[0]?.querySelector('.sess-group-flag.failing')?.textContent).toContain('1');
      expect(groupHeads[2]?.getAttribute('aria-expanded')).toBe('false');
      expect(view.element.querySelector<HTMLElement>('[data-task-group="ended"] .task-group-rows')?.hidden).toBe(true);

      // Health indicators: failStreak badge, error dot, and sparkbar (oldest -> newest, capped at 10).
      const failRow = view.element.querySelector<HTMLElement>('.sched-item[data-id="t-fail"]')!;
      expect(failRow.querySelector('.topic-title')?.textContent).toBe('deploy-check');
      const failSubChildren = Array.from(failRow.querySelector('.topic-sub')!.children).map((el) => el.className);
      expect(failSubChildren).toEqual(['sched-fail-badge', 'sched-spark', 'topic-dir sched-line']);
      expect(failRow.querySelector('.topic-sub .sched-fail-badge')?.textContent).toBe('Failed 2×');
      expect(failRow.querySelector('.fh-dot--err')).not.toBeNull();
      const failBars = Array.from(failRow.querySelectorAll('.sched-spark-bar')).map((el) => el.className);
      expect(failBars).toEqual([
        'sched-spark-bar is-interrupted',
        'sched-spark-bar is-ok',
        'sched-spark-bar is-failed',
        'sched-spark-bar is-failed',
      ]);
      expect(view.element.querySelectorAll('.sched-item[data-id="t-untagged"] .sched-spark-bar')).toHaveLength(10);

      // Index bar: one key per group initial (tail groups under #), shown only once the list scrolls.
      const bar = view.element.querySelector<HTMLElement>('.fh-schedules-main > .fh-indexbar')!;
      expect(Array.from(bar.querySelectorAll<HTMLElement>('.fh-indexbar-key')).map((b) => b.dataset.key)).toEqual(['O', '#']);
      expect(bar.hidden).toBe(true);
      const body = view.element.querySelector<HTMLElement>('.fh-schedules-body')!;
      Object.defineProperty(body, 'clientHeight', { configurable: true, value: 200 });
      Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 800 });
      body.getBoundingClientRect = () => ({ top: 50 }) as DOMRect;
      view.element.querySelector<HTMLElement>('[data-task-group="tag:__untagged__"]')!.getBoundingClientRect = () =>
        ({ top: 330 }) as DOMRect;
      view.element.querySelector<HTMLButtonElement>('[data-tgroup="tag:ops"]')!.click();
      view.element.querySelector<HTMLButtonElement>('[data-tgroup="tag:ops"]')!.click();
      expect(bar.hidden).toBe(false);
      bar.querySelector<HTMLButtonElement>('[data-key="#"]')!.click();
      expect(body.scrollTop).toBe(280);

      // Collapsing ops persists to storage.
      groupHeads[0]!.click();
      expect(view.element.querySelector<HTMLButtonElement>('[data-tgroup="tag:ops"]')?.getAttribute('aria-expanded')).toBe('false');
      const savedGroups = () => storage.scope('plugin:schedules').getJson<Record<string, boolean>>('task_groups');
      expect(savedGroups()?.['tag:ops']).toBe(false);

      // Searching temporarily expands matching groups (including collapsed ops & ended) without overwriting stored state.
      const searchInput = view.element.querySelector<HTMLInputElement>('.fh-fb-q')!;
      searchInput.value = 'migration';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      expect(view.element.querySelector<HTMLButtonElement>('[data-tgroup="ended"]')?.getAttribute('aria-expanded')).toBe('true');
      expect(savedGroups()?.ended).toBeUndefined();

      // Clearing search restores previous collapsed states.
      searchInput.value = '';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      expect(view.element.querySelector<HTMLButtonElement>('[data-tgroup="tag:ops"]')?.getAttribute('aria-expanded')).toBe('false');
      expect(view.element.querySelector<HTMLButtonElement>('[data-tgroup="ended"]')?.getAttribute('aria-expanded')).toBe('false');

      // Filtering Status = Ended only temporarily expands Ended without mutating persisted state.
      view.element.querySelector<HTMLButtonElement>('.fh-fb-filter')!.click();
      view.element.querySelector<HTMLButtonElement>('[data-fb-group="status"][data-fb-value="ended"]')!.click();
      expect(view.element.querySelector<HTMLButtonElement>('[data-tgroup="ended"]')?.getAttribute('aria-expanded')).toBe('true');
      expect(savedGroups()?.ended).toBeUndefined();

      // Switching Status to Failing shows only failing tasks.
      view.element.querySelector<HTMLButtonElement>('[data-fb-group="status"][data-fb-value="ended"]')!.click();
      view.element.querySelector<HTMLButtonElement>('[data-fb-group="status"][data-fb-value="failing"]')!.click();
      expect(Array.from(view.element.querySelectorAll<HTMLElement>('.sched-item')).map((el) => el.dataset.id)).toEqual(['t-fail']);

      // Switching groupBy to kind regroups non-ended tasks by type.
      view.element.querySelector<HTMLButtonElement>('[data-fb-group="status"][data-fb-value="failing"]')!.click();
      view.element.querySelector<HTMLButtonElement>('[data-fb-groupby="kind"]')!.click();
      expect(
        Array.from(view.element.querySelectorAll<HTMLButtonElement>('[data-tgroup]')).map((b) => b.dataset.tgroup),
      ).toEqual(['kind:agent', 'kind:bash', 'ended']);
    } finally {
      localStorage.removeItem('aa_sched_filter');
      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('has something unsaved in a new or edited task as Cancel has it, and nothing in a form nobody touched', async () => {
    const { registry, events, manager, topicsData } = makeHarness();
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const mount = async (params: unknown) => {
      const editor = registry.getEditor('schedule')!.component();
      document.body.appendChild(editor.element);
      editor.init(params, makePanelInitContext('schedule:x').ctx);
      expect(editor.unsaved!()).toBeNull();
      await flushMicrotasks();
      const type = (sel: string, value: string): void => {
        const field = editor.element.querySelector<HTMLInputElement>(sel)!;
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      };
      return { editor, type, press: (sel: string) => editor.element.querySelector<HTMLElement>(sel)!.click() };
    };

    const made = await mount({ id: null, mode: 'new' });
    expect(made.editor.unsaved!()).toBeNull();
    made.type('#tp-text', 'Check the disks.');
    expect(made.editor.unsaved!()).toBe('Discard this new task?');
    made.type('#tp-text', '');
    expect(made.editor.unsaved!()).toBeNull();
    made.editor.dispose();

    const edited = await mount({ id: 'task-1', mode: 'edit' });
    expect(edited.editor.unsaved!()).toBeNull();
    // The topic it posts to is gone: the form no longer matches the task, and nobody typed a thing.
    const [main] = topicsData.splice(0, 1);
    expect(edited.editor.unsaved!()).toBeNull();
    topicsData.unshift(main!);
    edited.type('#tp-name', 'renamed');
    expect(edited.editor.unsaved!()).toBe('Discard the unsaved changes to nightly-ci-report?');
    edited.type('#tp-name', 'nightly-ci-report');
    expect(edited.editor.unsaved!()).toBeNull();
    edited.type('#tp-name', 'renamed');
    edited.press('[data-tp-act="save"]');
    await flushMicrotasks();
    expect(edited.editor.unsaved!()).toBeNull();
    edited.editor.dispose();

    const viewed = await mount({ id: 'task-1', mode: 'view' });
    expect(viewed.editor.unsaved!()).toBeNull();
    viewed.editor.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it.each([
    ['a new task', 'en', { id: null, mode: 'new' }, ['Discard new task', 'Discard this new task?', 'Cancel', 'Discard new task']],
    ['a new task', 'zh-CN', { id: null, mode: 'new' }, ['放弃新建', '放弃新建此任务吗？', '取消', '放弃新建']],
    ['an edited task', 'en', { id: 'task-1', mode: 'edit' }, ['Discard changes', 'Discard your changes to this task?', 'Cancel', 'Discard changes']],
    ['an edited task', 'zh-CN', { id: 'task-1', mode: 'edit' }, ['放弃修改', '放弃对此任务的修改吗？', '取消', '放弃修改']],
  ] as const)('says what is thrown away when the form of %s is cancelled (%s)', async (_what, locale, params, says) => {
    setLocale(locale);
    const { registry, events, manager, postJson } = makeHarness();
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    const panel = makePanelInitContext('schedule:x');
    editor.init(params, panel.ctx);
    await flushMicrotasks();
    const name = () => editor.element.querySelector<HTMLInputElement>('#tp-name');
    const dialog = () => document.querySelector<HTMLElement>('.fh-dialog');
    const press = async (el: HTMLElement): Promise<void> => {
      el.click();
      await flushMicrotasks();
    };
    const cancelForm = () => press(editor.element.querySelector<HTMLElement>('[data-tp-act="cancel"]')!);
    const answer = (action: string) => press(dialog()!.querySelector<HTMLElement>(`[data-dialog-action="${action}"]`)!);
    name()!.value = 'half typed';
    name()!.dispatchEvent(new Event('input', { bubbles: true }));

    await cancelForm();
    const parts = ['.fh-dialog-title', '.fh-dialog-body', '[data-dialog-action="cancel"]', '[data-dialog-action="confirm"]'];
    expect(parts.map((sel) => dialog()!.querySelector(sel)!.textContent!.trim())).toEqual(says);
    await answer('cancel');
    expect([dialog(), name()!.value, panel.close.mock.calls.length]).toEqual([null, 'half typed', 0]);
    expect(editor.unsaved!()).not.toBeNull();

    // A new task's tab is closed; an edited one shows the task again, as it was.
    await cancelForm();
    await answer('confirm');
    const isNew = params.mode === 'new';
    expect([dialog(), panel.close.mock.calls.length, name() === null]).toEqual([null, isNew ? 1 : 0, !isNew]);
    if (!isNew) expect(editor.unsaved!()).toBeNull();
    expect(postJson).not.toHaveBeenCalled();
    editor.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('refuses a unitless bash timeout on submit and keeps the form open for correction', async () => {
    const postJson = vi.fn(async () => ({ ok: true }));
    const bashDetail = {
      ...structuredClone(SAMPLE_DETAIL),
      task: { ...SAMPLE_TASK, id: 'b1', kind: 'bash' as const, timeoutMs: 1_500 },
      fields: { name: 'disk-check', cron: '0 8 * * *', tz: 'UTC', command: 'df -h', timeoutMs: 1_500, target: 'web:main/t1' },
    };
    const { manager, registry, events } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks: [bashDetail.task] };
        if (path.startsWith('/api/schedules/task?')) return { ok: true, detail: structuredClone(bashDetail) };
        return {};
      },
      postJson,
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    editor.init({ id: 'b1', mode: 'edit' }, makePanelInitContext('schedule:b1').ctx);
    await flushMicrotasks();
    const input = editor.element.querySelector<HTMLInputElement>('#tp-timeout')!;
    expect(input.value).toBe('1500ms');
    input.value = ' 1500 ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    editor.element.querySelector<HTMLFormElement>('#tp-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();
    expect(postJson).not.toHaveBeenCalled();
    expect(editor.element.querySelector('#tp-form')).not.toBeNull();
    expect(editor.element.querySelector<HTMLInputElement>('#tp-timeout')!.value).toBe(' 1500 ');
    expect(editor.element.querySelector('.fh-notice')?.textContent).toMatch(/unit/i);
    editor.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it.each([
    ['zh-CN', '加载中…', '刷新失败：HTTP 500', '重试', '暂无定时任务'],
    ['en', 'Loading…', 'Could not refresh: HTTP 500', 'Retry', 'No scheduled tasks yet'],
  ] as const)(
    'stops showing loading after initial load failure, keeps retry after dismissing notice, and recovers on retry (%s)',
    async (locale, loadingText, errText, retryText, emptyText) => {
      setLocale(locale);
      const pending: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
      const { manager, registry, events } = makeHarness({
        getJson: (path: string) => {
          if (path === '/api/schedules') {
            return new Promise((resolve, reject) => {
              pending.push({ resolve, reject });
            });
          }
          return Promise.resolve({});
        },
      });
      manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
      await manager.activateAll();
      const view = registry.getView('schedules')!.component();
      document.body.appendChild(view.element);
      view.init(undefined, makePanelInitContext('schedules').ctx);

      const body = () => view.element.querySelector('.fh-schedules-body')!;
      const notice = () => view.element.querySelector<HTMLElement>('.fh-schedules-notice')!;
      const retryBtn = () => view.element.querySelector<HTMLButtonElement>('[data-sched-retry="1"]');

      // While initial request is in flight: loading is shown, no error notice or retry button.
      expect(body().textContent).toContain(loadingText);
      expect(notice().hidden).toBe(true);
      expect(retryBtn()).toBeNull();

      // First request fails with HTTP 500: show error and in-place retry, not loading or empty-list copy.
      pending.shift()!.reject(new ApiError('HTTP 500', 500, undefined));
      await flushMicrotasks();
      expect(notice().hidden).toBe(false);
      expect(notice().textContent).toContain(errText);
      expect(body().textContent).not.toContain(loadingText);
      expect(body().textContent).not.toContain(emptyText);
      expect(retryBtn()?.textContent?.trim()).toBe(retryText);

      // Dismissing the error notice does not make the view pretend it is still loading.
      notice().querySelector<HTMLButtonElement>('.fh-notice-dismiss')!.click();
      expect(notice().hidden).toBe(true);
      expect(body().textContent).not.toContain(loadingText);
      expect(body().textContent).not.toContain(emptyText);
      expect(retryBtn()?.textContent?.trim()).toBe(retryText);

      // In-place retry shows loading while pending, then renders the empty state on success.
      retryBtn()!.click();
      expect(body().textContent).toContain(loadingText);
      expect(retryBtn()).toBeNull();
      pending.shift()!.resolve({ enabled: true, tasks: [] });
      await flushMicrotasks();
      expect(notice().hidden).toBe(true);
      expect(body().textContent).not.toContain(loadingText);
      expect(body().textContent).toContain(emptyText);

      view.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    },
  );

  it('recovers from initial failure to task rows on reconnect, respects latest request, and keeps rows on later refresh failure', async () => {
    setLocale('en');
    const pending: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    const { manager, registry, events } = makeHarness({
      getJson: (path: string) => {
        if (path === '/api/schedules') {
          return new Promise((resolve, reject) => {
            pending.push({ resolve, reject });
          });
        }
        return Promise.resolve({});
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const view = registry.getView('schedules')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedules').ctx);

    const body = () => view.element.querySelector('.fh-schedules-body')!;
    const notice = () => view.element.querySelector<HTMLElement>('.fh-schedules-notice')!;

    // Initial request fails; switching locale re-renders both error notice and retry button.
    pending.shift()!.reject(new ApiError('HTTP 500', 500, undefined));
    await flushMicrotasks();
    expect(notice().textContent).toContain('Could not refresh: HTTP 500');
    setLocale('zh-CN');
    expect(notice().textContent).toContain('刷新失败：HTTP 500');
    expect(view.element.querySelector('[data-sched-retry="1"]')?.textContent?.trim()).toBe('重试');
    setLocale('en');

    // Two overlapping retries: older request resolves after newer one fails -> latest failure wins, not loading.
    events.emit('stream.state', { state: 'open' });
    const req2 = pending.shift()!;
    void registry.commands.execute('schedules.refresh');
    const req3 = pending.shift()!;
    expect(body().textContent).toContain('Loading…');
    req3.reject(new ApiError('HTTP 503', 503, undefined));
    await flushMicrotasks();
    req2.resolve({ enabled: true, tasks: [SAMPLE_TASK] });
    await flushMicrotasks();
    expect(notice().textContent).toContain('Could not refresh: HTTP 503');
    expect(body().textContent).not.toContain('Loading…');
    expect(body().textContent).not.toContain('nightly-ci-report');
    expect(view.element.querySelector('[data-sched-retry="1"]')).not.toBeNull();

    // Auto-retry on reconnect succeeds with tasks: clears old error and renders rows.
    events.emit('stream.state', { state: 'open' });
    pending.shift()!.resolve({ enabled: true, tasks: [SAMPLE_TASK] });
    await flushMicrotasks();
    expect(notice().hidden).toBe(true);
    expect(body().textContent).toContain('nightly-ci-report');
    expect(view.element.querySelector('[data-sched-retry="1"]')).toBeNull();

    // Refresh failure when tasks already exist keeps existing rows and shows warning notice.
    void registry.commands.execute('schedules.refresh');
    expect(body().textContent).toContain('nightly-ci-report');
    pending.shift()!.reject(new ApiError('HTTP 500', 500, undefined));
    await flushMicrotasks();
    expect(notice().hidden).toBe(false);
    expect(notice().textContent).toContain('Could not refresh: HTTP 500');
    expect(body().textContent).toContain('nightly-ci-report');
    expect(body().textContent).not.toContain('Loading…');
    expect(view.element.querySelector('[data-sched-retry="1"]')).toBeNull();

    view.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it.each([
    ['new', 'zh-CN', '加载中…', '无法连接到守护进程：HTTP 500', '无法连接到守护进程：HTTP 503', '重试'],
    ['new', 'en', 'Loading…', 'Could not reach the daemon: HTTP 500', 'Could not reach the daemon: HTTP 503', 'Retry'],
    ['view', 'zh-CN', '加载中…', '无法连接到守护进程：HTTP 500', '无法连接到守护进程：HTTP 503', '重试'],
    ['view', 'en', 'Loading…', 'Could not reach the daemon: HTTP 500', 'Could not reach the daemon: HTTP 503', 'Retry'],
    ['edit', 'zh-CN', '加载中…', '无法连接到守护进程：HTTP 500', '无法连接到守护进程：HTTP 503', '重试'],
    ['edit', 'en', 'Loading…', 'Could not reach the daemon: HTTP 500', 'Could not reach the daemon: HTTP 503', 'Retry'],
  ] as const)(
    'stops showing loading after initial editor load fails in %s mode (%s), keeps retry after dismissing notice, and recovers on retry',
    async (mode, locale, loadingText, err500, err503, retryText) => {
      setLocale(locale);
      const expectedPath = mode === 'new' ? '/api/schedules/form' : '/api/schedules/task?id=task-1';
      const pending: Array<{ path: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
      const { manager, registry, events } = makeHarness({
        getJson: (path: string) => {
          if (path === '/api/schedules/form' || path.startsWith('/api/schedules/task?')) {
            return new Promise((resolve, reject) => {
              pending.push({ path, resolve, reject });
            });
          }
          return Promise.resolve({});
        },
      });
      manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
      await manager.activateAll();
      const editor = registry.getEditor('schedule')!.component();
      document.body.appendChild(editor.element);
      const initParams = mode === 'new' ? { mode: 'new' } : { id: 'task-1', mode };
      editor.init(initParams, makePanelInitContext(mode === 'new' ? 'schedule:new' : 'schedule:task-1').ctx);

      const body = () => editor.element.querySelector('.fh-schedule-editor-body')!;
      const notice = () => editor.element.querySelector<HTMLElement>('.fh-notice');
      const retryBtn = () => editor.element.querySelector<HTMLButtonElement>('[data-tp-act="retry"]');

      // While initial request is in flight: loading is shown, no error notice or retry button.
      expect(pending.map((p) => p.path)).toEqual([expectedPath]);
      expect(body().textContent).toContain(loadingText);
      expect(notice()).toBeNull();
      expect(retryBtn()).toBeNull();

      // First request fails with HTTP 500: show error and in-place retry, stop showing loading.
      pending.shift()!.reject(new ApiError('HTTP 500', 500, undefined));
      await flushMicrotasks();
      expect(notice()?.textContent).toContain(err500);
      expect(body().textContent).not.toContain(loadingText);
      expect(retryBtn()?.textContent?.trim()).toBe(retryText);

      // Dismissing the error notice keeps retry available without returning to loading.
      editor.element.querySelector<HTMLButtonElement>('.fh-notice-dismiss')!.click();
      expect(notice()).toBeNull();
      expect(body().textContent).not.toContain(loadingText);
      expect(retryBtn()?.textContent?.trim()).toBe(retryText);

      // Retry issues one request for the current form/task, shows loading, and cannot duplicate while pending.
      const btn = retryBtn()!;
      btn.click();
      btn.click();
      expect(pending.map((p) => p.path)).toEqual([expectedPath]);
      expect(body().textContent).toContain(loadingText);
      expect(retryBtn()).toBeNull();

      // Second attempt fails: error reappears, loading clears, and retry is still available.
      pending.shift()!.reject(new ApiError('HTTP 503', 503, undefined));
      await flushMicrotasks();
      expect(notice()?.textContent).toContain(err503);
      expect(body().textContent).not.toContain(loadingText);
      expect(retryBtn()?.textContent?.trim()).toBe(retryText);

      // Third attempt succeeds: error clears and original mode/task content renders.
      retryBtn()!.click();
      expect(pending.map((p) => p.path)).toEqual([expectedPath]);
      expect(body().textContent).toContain(loadingText);
      if (mode === 'new') {
        pending.shift()!.resolve({
          ok: true,
          form: {
            agents: ['coder', 'reviewer'],
            agentHosts: { coder: 'box-a' },
            hosts: ['box-a'],
            channels: [{ id: 'chat:ops', title: 'Ops Channel' }],
            shapes: SAMPLE_SHAPES,
            tz: 'UTC',
            agent: 'coder',
          },
        });
      } else {
        pending.shift()!.resolve({ ok: true, detail: structuredClone(SAMPLE_DETAIL) });
      }
      await flushMicrotasks();
      expect(notice()).toBeNull();
      expect(body().textContent).not.toContain(loadingText);
      expect(retryBtn()).toBeNull();
      if (mode === 'new') {
        expect(editor.element.querySelector('#tp-form')).not.toBeNull();
        expect(editor.element.querySelector<HTMLInputElement>('#tp-name')?.value).toBe('');
      } else if (mode === 'view') {
        expect(editor.element.querySelector('#tp-form')).toBeNull();
        expect(editor.element.textContent).toContain('Summarize failing CI jobs.');
        expect(editor.element.querySelector('[data-tp-act="edit"]')).not.toBeNull();
      } else {
        expect(editor.element.querySelector('#tp-form')).not.toBeNull();
        expect(editor.element.querySelector<HTMLInputElement>('#tp-name')?.value).toBe('nightly-ci-report');
      }

      editor.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    },
  );

  it('ignores late editor load responses after switching tasks or disposing, and preserves existing-content refresh and save failure behavior', async () => {
    setLocale('en');
    const task2: SchedulePanelTask = { ...SAMPLE_TASK, id: 'task-2', name: 'weekly-audit', detail: 'Audit deps.' };
    const detail2: SchedulePanelTaskDetail = {
      ...structuredClone(SAMPLE_DETAIL),
      task: task2,
      fields: { ...SAMPLE_DETAIL.fields, name: 'weekly-audit', prompt: 'Audit deps.' },
    };
    const pending: Array<{ path: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    let failSave = false;
    let taskList: SchedulePanelTask[] = [SAMPLE_TASK, task2];
    const { manager, registry, events } = makeHarness({
      getJson: (path: string) => {
        if (path === '/api/schedules') return Promise.resolve({ enabled: true, tasks: taskList });
        if (path === '/api/schedules/form' || path.startsWith('/api/schedules/task?')) {
          return new Promise((resolve, reject) => {
            pending.push({ path, resolve, reject });
          });
        }
        return Promise.resolve({});
      },
      postJson: async (path: string) => {
        if (path === '/api/schedules/edit' && failSave) throw new ApiError('HTTP 500', 500, undefined);
        return { ok: true, detail: structuredClone(SAMPLE_DETAIL), tasks: taskList };
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();
    const editor = registry.getEditor('schedule')!.component();
    document.body.appendChild(editor.element);
    editor.init({ id: 'task-1', mode: 'view' }, makePanelInitContext('schedule:task-1').ctx);

    const body = () => editor.element.querySelector('.fh-schedule-editor-body')!;
    const notice = () => editor.element.querySelector<HTMLElement>('.fh-notice');
    const retryBtn = () => editor.element.querySelector<HTMLButtonElement>('[data-tp-act="retry"]');

    // Switch from task-1 to task-2 while task-1's request is still pending.
    const reqTask1 = pending.shift()!;
    expect(reqTask1.path).toBe('/api/schedules/task?id=task-1');
    editor.update!({ id: 'task-2', mode: 'view' });
    const reqTask2 = pending.shift()!;
    expect(reqTask2.path).toBe('/api/schedules/task?id=task-2');
    expect(body().textContent).toContain('Loading…');

    // Late failure for task-1 must not stop task-2's loading or show task-1's error.
    reqTask1.reject(new ApiError('HTTP 500', 500, undefined));
    await flushMicrotasks();
    expect(notice()).toBeNull();
    expect(body().textContent).toContain('Loading…');
    expect(retryBtn()).toBeNull();

    // task-2 resolves cleanly.
    reqTask2.resolve({ ok: true, detail: detail2 });
    await flushMicrotasks();
    expect(body().textContent).toContain('Audit deps.');
    expect(retryBtn()).toBeNull();

    // Refresh failure on an already-loaded task keeps existing content and shows error without retry placeholder.
    taskList = [SAMPLE_TASK, { ...task2, runs: task2.runs + 1 }];
    void registry.commands.execute('schedules.refresh');
    await flushMicrotasks();
    const reqTask2Refresh = pending.shift()!;
    expect(reqTask2Refresh.path).toBe('/api/schedules/task?id=task-2');
    reqTask2Refresh.reject(new ApiError('HTTP 502', 502, undefined));
    await flushMicrotasks();
    expect(notice()?.textContent).toContain('Could not reach the daemon: HTTP 502');
    expect(body().textContent).toContain('Audit deps.');
    expect(body().textContent).not.toContain('Loading…');
    expect(retryBtn()).toBeNull();

    // Switching to edit preserves unsaved input and save failure notice as before.
    editor.element.querySelector<HTMLButtonElement>('[data-tp-act="edit"]')!.click();
    // _readChoices calls /api/schedules/form in the background; resolve it later or ignore.
    const choicesReq = pending.shift()!;
    expect(choicesReq.path).toBe('/api/schedules/form');
    const nameInput = editor.element.querySelector<HTMLInputElement>('#tp-name')!;
    nameInput.value = 'weekly-audit-draft';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    failSave = true;
    editor.element.querySelector<HTMLButtonElement>('[data-tp-act="save"]')!.click();
    await flushMicrotasks();
    expect(notice()?.textContent).toContain('Could not reach the daemon: HTTP 500');
    expect(editor.element.querySelector<HTMLInputElement>('#tp-name')?.value).toBe('weekly-audit-draft');
    expect(retryBtn()).toBeNull();
    choicesReq.reject(new ApiError('HTTP 500', 500, undefined));
    await flushMicrotasks();

    // Disposing while a load is in flight ignores the late response.
    editor.update!({ mode: 'new' });
    const reqNew = pending.shift()!;
    expect(reqNew.path).toBe('/api/schedules/form');
    editor.dispose();
    reqNew.resolve({
      ok: true,
      form: {
        agents: ['coder'],
        agentHosts: {},
        hosts: [],
        channels: [],
        shapes: SAMPLE_SHAPES,
        tz: 'UTC',
        agent: 'coder',
      },
    });
    await flushMicrotasks();
    expect(editor.element.textContent).toBe('');

    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  function resolveScheduleLoad(
    req: { resolve: (v: unknown) => void },
    mode: 'new' | 'edit',
  ): void {
    if (mode === 'new') {
      req.resolve({
        ok: true,
        form: {
          agents: ['coder', 'reviewer'],
          agentHosts: { coder: 'box-a' },
          hosts: ['box-a'],
          channels: [{ id: 'chat:ops', title: 'Ops Channel' }],
          shapes: SAMPLE_SHAPES,
          tz: 'UTC',
          agent: 'coder',
        },
      });
      return;
    }
    req.resolve({ ok: true, detail: structuredClone(SAMPLE_DETAIL) });
  }

  function fillScheduleForm(root: HTMLElement, mode: 'new' | 'edit'): void {
    const nameInput = root.querySelector<HTMLInputElement>('#tp-name')!;
    nameInput.value = mode === 'new' ? 'disk-check' : 'nightly-ci-report-v2';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    if (mode === 'new') {
      const promptInput = root.querySelector<HTMLTextAreaElement>('#tp-text')!;
      promptInput.value = 'Check disk usage.';
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  it.each([
    ['new', 'zh-CN', '添加', '添加中…', '取消'],
    ['new', 'en', 'Add', 'Adding…', 'Cancel'],
    ['edit', 'zh-CN', '保存', '保存中…', '取消'],
    ['edit', 'en', 'Save', 'Saving…', 'Cancel'],
  ] as const)(
    'disables the header submit button until the form loads in %s mode (%s), then allows filling and deduplicated submit',
    async (mode, locale, submitText, savingText, cancelText) => {
      setLocale(locale);
      const pendingGet: Array<{ path: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
      const pendingPost: Array<{ path: string; resolve: (v: unknown) => void }> = [];
      const { manager, registry, events, postJson } = makeHarness({
        getJson: (path: string) => {
          if (path === '/api/schedules/form' || path.startsWith('/api/schedules/task?')) {
            return new Promise((resolve, reject) => {
              pendingGet.push({ path, resolve, reject });
            });
          }
          return Promise.resolve({});
        },
        postJson: (path: string) =>
          new Promise((resolve) => {
            pendingPost.push({ path, resolve });
          }),
      });
      manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
      await manager.activateAll();
      const editor = registry.getEditor('schedule')!.component();
      document.body.appendChild(editor.element);
      const initParams = mode === 'new' ? { mode: 'new' } : { id: 'task-1', mode: 'edit' };
      editor.init(initParams, makePanelInitContext(mode === 'new' ? 'schedule:new' : 'schedule:task-1').ctx);

      const headSubmit = () =>
        editor.element.querySelector<HTMLButtonElement>('.fh-schedule-editor-head .tp-acts--head .fh-btn--primary')!;
      const headCancel = () =>
        editor.element.querySelector<HTMLButtonElement>('.fh-schedule-editor-head .tp-acts--head .fh-btn--secondary')!;
      const formSubmit = () => editor.element.querySelector<HTMLButtonElement>('[data-tp-act="save"]');
      const retryBtn = () => editor.element.querySelector<HTMLButtonElement>('[data-tp-act="retry"]')!;

      // 1. Initial load in flight: submit is disabled, cancel stays enabled.
      expect(headSubmit().textContent.trim()).toBe(submitText);
      expect(headSubmit().disabled).toBe(true);
      expect(headSubmit().hasAttribute('disabled')).toBe(true);
      expect(headCancel().textContent.trim()).toBe(cancelText);
      expect(headCancel().disabled).toBe(false);
      headSubmit().click();
      expect(postJson).not.toHaveBeenCalled();

      // 2. Initial load fails: submit stays disabled, cancel and retry stay enabled.
      pendingGet.shift()!.reject(new ApiError('HTTP 500', 500, undefined));
      await flushMicrotasks();
      expect(headSubmit().disabled).toBe(true);
      expect(headCancel().disabled).toBe(false);
      expect(retryBtn().disabled).toBe(false);
      headSubmit().click();
      expect(postJson).not.toHaveBeenCalled();

      // 3. Dismissing the error notice keeps submit disabled and cancel/retry enabled.
      editor.element.querySelector<HTMLButtonElement>('.fh-notice-dismiss')!.click();
      expect(headSubmit().disabled).toBe(true);
      expect(headCancel().disabled).toBe(false);
      expect(retryBtn().disabled).toBe(false);

      // 4. Retry in flight: submit stays disabled, cancel stays enabled.
      retryBtn().click();
      expect(headSubmit().disabled).toBe(true);
      expect(headCancel().disabled).toBe(false);
      headSubmit().click();
      expect(postJson).not.toHaveBeenCalled();

      // 5. Retry succeeds: submit enables with original label and form can be filled and submitted.
      resolveScheduleLoad(pendingGet.shift()!, mode);
      await flushMicrotasks();
      expect(headSubmit().textContent.trim()).toBe(submitText);
      expect(headSubmit().disabled).toBe(false);
      expect(formSubmit()!.disabled).toBe(false);

      fillScheduleForm(editor.element, mode);

      // Submitting disables both submit buttons and prevents duplicate requests while saving.
      headSubmit().click();
      expect(postJson).toHaveBeenCalledTimes(1);
      expect(postJson.mock.calls[0]?.[0]).toBe(mode === 'new' ? '/api/schedules/add' : '/api/schedules/edit');
      expect(headSubmit().textContent.trim()).toBe(savingText);
      expect(headSubmit().disabled).toBe(true);
      expect(formSubmit()!.disabled).toBe(true);
      headSubmit().click();
      formSubmit()!.click();
      expect(postJson).toHaveBeenCalledTimes(1);

      const savedTask: SchedulePanelTask = {
        ...SAMPLE_TASK,
        id: mode === 'new' ? 'task-2' : SAMPLE_TASK.id,
        name: mode === 'new' ? 'disk-check' : 'nightly-ci-report-v2',
      };
      pendingPost.shift()!.resolve({
        ok: true,
        detail: { ...structuredClone(SAMPLE_DETAIL), task: savedTask },
        tasks: [savedTask],
      });
      await flushMicrotasks();
      expect(editor.element.querySelector('#tp-form')).toBeNull();
      expect(formSubmit()).toBeNull();

      editor.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    },
  );

  it('keeps cancel working before load, and adds no submit button for view mode or locked tasks', async () => {
    setLocale('en');
    const pending: Array<{ path: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    const { manager, registry, events } = makeHarness({
      getJson: (path: string) => {
        if (path === '/api/schedules/form' || path.startsWith('/api/schedules/task?')) {
          return new Promise((resolve, reject) => {
            pending.push({ path, resolve, reject });
          });
        }
        return Promise.resolve({});
      },
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    // Cancel in new mode closes the panel even while initial load failed.
    const newEditor = registry.getEditor('schedule')!.component();
    const newPanel = makePanelInitContext('schedule:new');
    document.body.appendChild(newEditor.element);
    newEditor.init({ mode: 'new' }, newPanel.ctx);
    pending.shift()!.reject(new ApiError('HTTP 500', 500, undefined));
    await flushMicrotasks();
    newEditor.element.querySelector<HTMLButtonElement>('.fh-schedule-editor-head .tp-acts--head .fh-btn--secondary')!.click();
    expect(newPanel.close).toHaveBeenCalledTimes(1);
    newEditor.dispose();

    // View mode never shows a header submit button while loading or after failure.
    const viewEditor = registry.getEditor('schedule')!.component();
    document.body.appendChild(viewEditor.element);
    viewEditor.init({ id: 'task-1', mode: 'view' }, makePanelInitContext('schedule:task-1').ctx);
    expect(viewEditor.element.querySelector('.fh-schedule-editor-head .fh-btn--primary')).toBeNull();
    pending.shift()!.reject(new ApiError('HTTP 500', 500, undefined));
    await flushMicrotasks();
    expect(viewEditor.element.querySelector('.fh-schedule-editor-head .fh-btn--primary')).toBeNull();
    viewEditor.dispose();

    // Edit mode on a locked task disables Save while loading, then renders view mode with no submit/edit buttons.
    const lockedEditor = registry.getEditor('schedule')!.component();
    document.body.appendChild(lockedEditor.element);
    lockedEditor.init({ id: 'task-1', mode: 'edit' }, makePanelInitContext('schedule:task-1-locked').ctx);
    const saveBtn = lockedEditor.element.querySelector<HTMLButtonElement>('.fh-schedule-editor-head .tp-acts--head .fh-btn--primary');
    expect(saveBtn?.disabled).toBe(true);
    pending.shift()!.resolve({ ok: true, detail: { ...structuredClone(SAMPLE_DETAIL), locked: true } });
    await flushMicrotasks();
    expect(lockedEditor.element.querySelector('#tp-form')).toBeNull();
    expect(lockedEditor.element.querySelector('[data-tp-act="save"]')).toBeNull();
    expect(lockedEditor.element.querySelector('[data-tp-act="edit"]')).toBeNull();
    expect(lockedEditor.element.querySelector('.fh-schedule-editor-head .fh-btn--primary')).toBeNull();
    lockedEditor.dispose();

    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('updates task.row menu labels, tooltips, and disabled reasons on locale switches without duplicating items', async () => {
    setLocale('en');
    const activeTask: SchedulePanelTask = {
      ...SAMPLE_TASK,
      id: 'task-active',
      name: 'active-job',
      state: 'active',
      running: false,
    };
    const pausedTask: SchedulePanelTask = {
      ...SAMPLE_TASK,
      id: 'task-paused',
      name: 'paused-job',
      state: 'paused',
      running: false,
    };
    const runningTask: SchedulePanelTask = {
      ...SAMPLE_TASK,
      id: 'task-running',
      name: 'running-job',
      state: 'active',
      running: true,
    };
    const allTasks = [activeTask, pausedTask, runningTask];
    const { registry, events, manager, openEditor, postJson } = makeHarness({
      getJson: async (path: string) => {
        if (path === '/api/schedules') return { enabled: true, tasks: allTasks };
        return {};
      },
      postJson: async () => ({ ok: true, tasks: allTasks }),
    });
    manager.register(createSchedulesPlugin({ now: () => 1700000100000 }), { builtin: true });
    await manager.activateAll();

    const view = registry.getView('schedules')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelInitContext('schedules').ctx);
    await flushMicrotasks();

    const readOpenMenu = () => {
      const menuEl = document.body.querySelector<HTMLElement>('.fh-menu:not([hidden])');
      expect(menuEl).not.toBeNull();
      return [...menuEl!.querySelectorAll<HTMLButtonElement>('[data-menu-id]')].map((btn) => ({
        id: btn.dataset.menuId ?? '',
        label: btn.querySelector('.fh-menu-label')?.textContent?.trim() ?? '',
        title: btn.getAttribute('title'),
        disabled: btn.disabled,
      }));
    };
    const closeOpenMenu = () => {
      const openMenu = document.body.querySelector<HTMLElement>('.fh-menu:not([hidden])');
      if (openMenu) {
        openMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }
      expect(document.body.querySelector('.fh-menu:not([hidden])')).toBeNull();
    };
    const openMenuFor = (taskId: string) => {
      closeOpenMenu();
      const btn = view.element.querySelector<HTMLButtonElement>(`[data-task-menu="${taskId}"]`)!;
      expect(btn).not.toBeNull();
      btn.click();
      return readOpenMenu();
    };
    const switchLocale = (loc: 'en' | 'zh-CN') => {
      closeOpenMenu();
      setLocale(loc);
      events.emit('locale.change', { locale: loc });
    };

    expect(openMenuFor('task-active')).toEqual([
      {
        id: 'schedules.run',
        label: 'Run now',
        title: 'Run this task now, without waiting for its next scheduled time',
        disabled: false,
      },
      {
        id: 'schedules.pause',
        label: 'Pause',
        title: 'Stop running this task on its schedule',
        disabled: false,
      },
      {
        id: 'schedules.edit',
        label: 'Edit',
        title: 'Change its schedule, prompt or command, agent, model or directory',
        disabled: false,
      },
      { id: 'schedules.delete', label: 'Delete', title: null, disabled: false },
    ]);

    switchLocale('zh-CN');

    expect(openMenuFor('task-active')).toEqual([
      {
        id: 'schedules.run',
        label: '立即运行',
        title: '立即运行此任务，无需等待下次调度时间',
        disabled: false,
      },
      {
        id: 'schedules.pause',
        label: '暂停',
        title: '暂停此任务的定时调度',
        disabled: false,
      },
      {
        id: 'schedules.edit',
        label: '编辑',
        title: '修改调度时间、提示词或命令、Agent、模型或目录',
        disabled: false,
      },
      { id: 'schedules.delete', label: '删除', title: null, disabled: false },
    ]);
    expect(registry.listMenuItems('task.row', activeTask).map((m) => [m.id, m.label])).toEqual([
      ['schedules.run', '立即运行'],
      ['schedules.pause', '暂停'],
      ['schedules.edit', '编辑'],
      ['schedules.delete', '删除'],
    ]);

    expect(openMenuFor('task-paused')).toEqual([
      {
        id: 'schedules.run',
        label: '立即运行',
        title: '立即运行此任务，无需等待下次调度时间',
        disabled: false,
      },
      {
        id: 'schedules.resume',
        label: '恢复',
        title: '恢复此任务的定时调度',
        disabled: false,
      },
      {
        id: 'schedules.edit',
        label: '编辑',
        title: '修改调度时间、提示词或命令、Agent、模型或目录',
        disabled: false,
      },
      { id: 'schedules.delete', label: '删除', title: null, disabled: false },
    ]);

    expect(openMenuFor('task-running')).toEqual([
      {
        id: 'schedules.run',
        label: '立即运行',
        title: '正在运行中 — 请等待本次运行完成',
        disabled: true,
      },
      {
        id: 'schedules.pause',
        label: '暂停',
        title: '暂停此任务的定时调度',
        disabled: false,
      },
      {
        id: 'schedules.edit',
        label: '编辑',
        title: '正在运行中 — 请等待本次运行完成后再编辑',
        disabled: true,
      },
      { id: 'schedules.delete', label: '删除', title: null, disabled: false },
    ]);

    switchLocale('en');
    switchLocale('zh-CN');
    switchLocale('en');

    expect(openMenuFor('task-running')).toEqual([
      {
        id: 'schedules.run',
        label: 'Run now',
        title: 'A run is in progress — wait for it to finish',
        disabled: true,
      },
      {
        id: 'schedules.pause',
        label: 'Pause',
        title: 'Stop running this task on its schedule',
        disabled: false,
      },
      {
        id: 'schedules.edit',
        label: 'Edit',
        title: 'A run is in progress — edit it once that run finishes',
        disabled: true,
      },
      { id: 'schedules.delete', label: 'Delete', title: null, disabled: false },
    ]);

    expect(openMenuFor('task-paused')).toEqual([
      {
        id: 'schedules.run',
        label: 'Run now',
        title: 'Run this task now, without waiting for its next scheduled time',
        disabled: false,
      },
      {
        id: 'schedules.resume',
        label: 'Resume',
        title: 'Put this task back on its schedule',
        disabled: false,
      },
      {
        id: 'schedules.edit',
        label: 'Edit',
        title: 'Change its schedule, prompt or command, agent, model or directory',
        disabled: false,
      },
      { id: 'schedules.delete', label: 'Delete', title: null, disabled: false },
    ]);
    document.body.querySelector<HTMLButtonElement>('[data-menu-id="schedules.resume"]')!.click();
    await flushMicrotasks();
    expect(postJson).toHaveBeenCalledWith('/api/schedules/op', { id: 'task-paused', action: 'resume' });

    openMenuFor('task-active');
    document.body.querySelector<HTMLButtonElement>('[data-menu-id="schedules.edit"]')!.click();
    expect(openEditor).toHaveBeenCalledWith(
      'schedule',
      { id: 'task-active', mode: 'edit', title: 'active-job' },
      { id: 'schedule:task-active' },
    );

    view.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });
});
