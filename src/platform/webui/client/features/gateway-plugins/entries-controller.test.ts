// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import type {
  GatewayPluginDetail,
  GatewayPluginListItem,
  GatewayPluginResolvedEntry,
} from '../../../../workbench.js';
import { createTopicHeaderController } from '../topic/editor/header.js';
import type { TopicEditorElements } from '../topic/editor/types.js';
import { ContributionRegistry, WebuiEventBus, createPluginContext } from '../../plugins/registry.js';
import type { WebuiEvents } from '../../plugins/api.js';
import { ApiError, type ApiClient } from '../../services/api.js';
import { StorageService, memoryStorageBackend } from '../../services/storage.js';
import { createGatewayPluginEditor } from './editor.js';
import { GatewayPluginEntriesController, truncateEntryText } from './entries-controller.js';
import { GatewayPluginsShellState } from './shell-state.js';
import { GatewayPluginsStore } from './store.js';
import { GATEWAY_PLUGIN_VIEW_EDITOR_KIND, type GatewayPluginsPluginDeps } from './types.js';
import { CMD_GATEWAY_PLUGINS_OPEN_VIEW } from './view-placement.js';

function makePlugin(overrides: Partial<GatewayPluginListItem> = {}): GatewayPluginListItem {
  return {
    id: 'demo',
    dirName: 'demo',
    name: 'Demo Plugin',
    state: 'running',
    failureCount: 0,
    capabilities: { declared: { required: ['ui.entries'], optional: [] }, granted: ['ui.entries', 'ui.views'] },
    hasSettings: false,
    needsAttention: false,
    updatedAt: 1,
    entries: [
      {
        id: 'board',
        where: 'activity',
        title: 'Board',
        icon: 'plug',
        resolvedIcon: 'plug',
        iconFallback: false,
        show: 'always',
        view: 'board',
      },
    ],
    ...overrides,
  };
}

function createHarness(apiOverrides: {
  get?: (path: string) => Promise<unknown>;
  post?: (path: string, body: unknown) => Promise<unknown>;
  sideView?: GatewayPluginsPluginDeps['sideView'];
} = {}) {
  const registry = new ContributionRegistry();
  const events = new WebuiEventBus();
  const openedEditors: Array<{ kind: string; input: unknown }> = [];
  registry.registerEditor({
    kind: GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
    title: () => 'View',
    component: () => ({ element: document.createElement('div'), init() {}, dispose() {} }),
  });
  registry.setEditorOpener((kind, input) => {
    openedEditors.push({ kind, input });
  });
  const emitEvent = <K extends keyof WebuiEvents>(k: K, payload: WebuiEvents[K]): void => {
    events.emit(k, payload);
  };
  const getSpy = vi.fn(apiOverrides.get ?? (async () => ({ ok: true, entries: [] })));
  const postSpy = vi.fn(apiOverrides.post ?? (async () => ({ ok: true })));
  const notifySpy = vi.fn();
  const badgeSpy = vi.fn();

  const apiClient: ApiClient = {
    get: async () => new Response('{}'),
    post: async () => new Response('{}'),
    getJson: <T,>(path: string) => getSpy(path) as Promise<T>,
    postJson: <T,>(path: string, body: unknown) => postSpy(path, body) as Promise<T>,
  };

  const ctx = createPluginContext('gateway-plugins', {
    registry,
    events,
    topics: {
      list: () => [],
      active: () => undefined,
      open: () => {},
      insertIntoComposer: () => {},
    },
    api: apiClient,
    storage: new StorageService('test', memoryStorageBackend()),
    builtin: true,
  });

  const shellState = new GatewayPluginsShellState();
  const controller = new GatewayPluginEntriesController(ctx, shellState, {
    notify: notifySpy,
    onBadgeChange: badgeSpy,
    ...(apiOverrides.sideView ? { sideView: apiOverrides.sideView } : {}),
  });

  return {
    registry,
    ctx,
    shellState,
    controller,
    openedEditors,
    emitEvent,
    getSpy,
    postSpy,
    notifySpy,
    badgeSpy,
  };
}

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('GatewayPluginEntriesController (R01-1)', () => {
  it('makes zero requests to /api/gateway-plugins/entries when no plugin declares entries', async () => {
    const h = createHarness();
    h.shellState.setPlugins([makePlugin({ entries: undefined })]);
    await flush();

    h.emitEvent('stream.state', { state: 'open' });
    h.emitEvent('gatewayPlugins.entriesChanged', undefined);
    await flush();

    expect(h.getSpy).not.toHaveBeenCalled();
    expect(h.registry.listActivities()).toHaveLength(0);
    expect(h.registry.listTopicTools()).toHaveLength(0);
    h.controller.dispose();
  });

  it('registers activity, topic-tool, topic-menu, and message-menu entries with badges and actions', async () => {
    const resolved: GatewayPluginResolvedEntry[] = [
      {
        pluginId: 'demo',
        id: 'board',
        where: 'activity',
        title: 'Kanban Board',
        icon: 'board',
        show: 'always',
        visible: true,
        badge: 120,
        view: 'board',
      },
      {
        pluginId: 'demo',
        id: 'inspect',
        where: 'topic-tool',
        title: 'Inspect',
        icon: 'search',
        show: 'set',
        visible: false,
        badge: null,
        action: 'inspect_topic',
        topics: {
          '11111111': { visible: true, title: 'Inspect A', badge: 'dot' },
          '22222222': { visible: false },
        },
      },
      {
        pluginId: 'demo',
        id: 'pin-topic',
        where: 'topic-menu',
        title: 'Sync Topic',
        icon: 'refresh',
        show: 'always',
        visible: true,
        badge: null,
        action: 'sync_topic',
      },
      {
        pluginId: 'demo',
        id: 'save-msg',
        where: 'message-menu',
        title: 'Save Snippet',
        icon: 'bookmark',
        show: 'always',
        visible: true,
        badge: null,
        action: 'save_msg',
      },
    ];

    const h = createHarness({
      get: async () => ({ ok: true, entries: resolved }),
      post: async (_path, body) => {
        const rec = body as Record<string, unknown>;
        if (rec.entry === 'inspect') {
          return {
            ok: true,
            openView: { plugin: 'demo', view: 'inspector', title: 'Inspector', topic: '11111111' },
          };
        }
        return { ok: true, message: 'Saved successfully' };
      },
    });

    h.shellState.setPlugins([makePlugin()]);
    await flush();

    expect(h.getSpy).toHaveBeenCalledWith('/api/gateway-plugins/entries');

    // 1. Activity bar
    const activities = h.registry.listActivities();
    expect(activities).toHaveLength(1);
    expect(activities[0]!.order).toBeGreaterThanOrEqual(100);
    expect(activities[0]!.badge?.()).toBe(120);
    activities[0]!.onClick?.();
    await flush();
    expect(h.openedEditors).toEqual([
      {
        kind: GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
        input: { plugin: 'demo', view: 'board', title: 'Kanban Board' },
      },
    ]);

    // 2. Topic toolbar (per-topic visibility, title, badge)
    const topicA = { id: '11111111', title: 'A', running: false, live: true, lastAt: 1 };
    const topicB = { id: '22222222', title: 'B', running: false, live: true, lastAt: 1 };
    const toolsA = h.registry.listAvailableTopicTools(topicA);
    const toolsB = h.registry.listAvailableTopicTools(topicB);
    expect(toolsA).toHaveLength(1);
    expect(toolsB).toHaveLength(0);
    expect(toolsA[0]!.titleForTopic?.(topicA)).toBe('Inspect A');
    expect(toolsA[0]!.badge?.(topicA)).toBe('dot');

    toolsA[0]!.onClick?.(topicA);
    await flush();
    expect(h.postSpy).toHaveBeenCalledWith('/api/gateway-plugins/entries/action', {
      plugin: 'demo',
      entry: 'inspect',
      topic: '11111111',
    });
    expect(h.openedEditors[1]).toEqual({
      kind: GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
      input: { plugin: 'demo', view: 'inspector', title: 'Inspector', topic: '11111111' },
    });

    // 3. Topic row menu
    const topicMenus = h.registry.listMenuGroups('topic.row', topicA).flat();
    expect(topicMenus).toHaveLength(1);
    await topicMenus[0]!.item.run(topicA);
    await flush();
    expect(h.postSpy).toHaveBeenCalledWith('/api/gateway-plugins/entries/action', {
      plugin: 'demo',
      entry: 'pin-topic',
      topic: '11111111',
    });
    expect(h.notifySpy).toHaveBeenCalledWith('Saved successfully');

    // 4. Message menu
    const msgTarget = { topicId: '11111111', messageKey: 'msg-42', text: 'hello' };
    const msgMenus = h.registry.listMenuGroups('message', msgTarget).flat();
    expect(msgMenus).toHaveLength(1);
    await msgMenus[0]!.item.run(msgTarget);
    await flush();
    expect(h.postSpy).toHaveBeenCalledWith('/api/gateway-plugins/entries/action', {
      plugin: 'demo',
      entry: 'save-msg',
      topic: '11111111',
      message: 'msg-42',
    });

    // Quietly clears all entries when config reload leaves no plugins with entries
    h.shellState.setPlugins([]);
    await flush();
    expect(h.registry.listActivities()).toHaveLength(0);
    expect(h.registry.listTopicTools()).toHaveLength(0);
    expect(h.registry.listMenuGroups('topic.row', topicA).flat()).toHaveLength(0);
    expect(h.registry.listMenuGroups('message', msgTarget).flat()).toHaveLength(0);

    h.controller.dispose();
  });

  it('notifies user cleanly on stale clicks when plugin crashed or stopped', async () => {
    const resolved: GatewayPluginResolvedEntry[] = [
      {
        pluginId: 'demo',
        id: 'board',
        where: 'activity',
        title: 'Board',
        icon: 'plug',
        show: 'always',
        visible: true,
        badge: null,
        view: 'board',
      },
      {
        pluginId: 'demo',
        id: 'run',
        where: 'topic-menu',
        title: 'Run Action',
        icon: 'bolt',
        show: 'always',
        visible: true,
        badge: null,
        action: 'run',
      },
    ];

    const h = createHarness({
      get: async () => ({ ok: true, entries: resolved }),
      post: async () => {
        throw new ApiError('HTTP 409', 409, { ok: false, code: 'plugin_not_running', error: 'stopped' });
      },
    });

    h.shellState.setPlugins([makePlugin()]);
    await flush();

    // Action returns 409 plugin_not_running
    const topic = { id: '11111111', title: 'A', running: false, live: true, lastAt: 1 };
    const menu = h.registry.listMenuGroups('topic.row', topic).flat()[0]!;
    await menu.item.run(topic);
    await flush();
    expect(h.notifySpy).toHaveBeenCalledTimes(1);
    expect(String(h.notifySpy.mock.calls[0]![0])).toMatch(/not running|no longer running|未运行/i);

    // View click when shellState already marks plugin failed
    h.shellState.setPlugins([makePlugin({ state: 'failed' })]);
    await flush();
    const act = h.registry.listActivities()[0]!;
    act.onClick?.();
    await flush();
    expect(h.openedEditors).toHaveLength(0);
    expect(h.notifySpy).toHaveBeenCalledTimes(2);

    h.controller.dispose();
  });

  it('truncates long titles as plain text and renders editor entries section with icon fallback warning without XSS', async () => {
    const xssTitle = '<img src=x onerror=alert(1)> ' + 'A'.repeat(60);
    const truncated = truncateEntryText(xssTitle, 32);
    expect(truncated.length).toBe(32);
    expect(truncated.endsWith('…')).toBe(true);

    const detail: GatewayPluginDetail = {
      plugin: makePlugin({
        entries: [
          {
            id: 'xss-entry',
            where: 'activity',
            title: xssTitle,
            icon: 'nonexistent-icon',
            resolvedIcon: 'plug',
            iconFallback: true,
            show: 'always',
            action: 'do_thing',
          },
        ],
      }),
      settings: { revision: 1, groups: [] },
      services: { provides: [], uses: [], diagnostics: [] },
    };

    const h = createHarness({
      get: async (path) => {
        if (path.includes('/logs')) return { ok: true, entries: [] };
        return { ok: true, ...detail };
      },
    });
    const store = new GatewayPluginsStore(h.ctx);
    const editor = createGatewayPluginEditor(store, { doc: document }, h.ctx);
    document.body.appendChild(editor.element);
    editor.init({ id: 'demo' }, {
      api: {
        setTitle: () => {},
        setDirty: () => {},
        setActions: () => {},
        close: () => {},
      },
    } as never);
    await flush();
    await flush();

    const devInfo = editor.element.querySelector('[data-gwp-section="dev-info"]');
    expect(devInfo).not.toBeNull();
    const section = devInfo!.querySelector('[data-gwp-section="ui"]');
    expect(section).not.toBeNull();
    // No HTML injection
    expect(section!.querySelector('img')).toBeNull();
    expect(section!.querySelector('script')).toBeNull();
    expect(section!.textContent).toContain('<img src=x onerror=alert(1)>');
    // Icon fallback warning shown
    expect(section!.textContent).toContain('nonexistent-icon');
    expect(section!.textContent).toContain('plug');

    editor.dispose();
    store.dispose();
    h.controller.dispose();
  });

  it('collapses >2 topic tools into an overflow menu on narrow mobile headers and renders dot/99+ badges', () => {
    const root = document.createElement('div');
    const els = {
      root,
      header: document.createElement('header'),
      menuBtn: document.createElement('button'),
      backBtn: document.createElement('button'),
      statusDotHost: document.createElement('span'),
      titleEl: document.createElement('span'),
      statePillEl: document.createElement('span'),
      connPillEl: document.createElement('span'),
      toolsHost: document.createElement('div'),
      sideHost: document.createElement('div'),
      moreBtn: document.createElement('button'),
      quickBtn: document.createElement('button'),
    } as unknown as TopicEditorElements;
    document.body.appendChild(els.toolsHost);

    const toggled: string[] = [];
    const header = createTopicHeaderController({
      els,
      doc: document,
      win: window,
      isNarrow: () => true,
      getTopicTools: () => [
        { id: 't1', title: 'Tool 1', icon: 'terminal', badge: 120 },
        { id: 't2', title: 'Tool 2', icon: 'plug', badge: 'dot' },
        { id: 't3', title: 'Tool 3', icon: 'search', badge: 0 },
      ],
      onToggleTopicTool: (toolId) => toggled.push(toolId),
    });

    header.refresh({ id: '11111111', title: 'Demo', running: false, live: true, lastAt: 1 }, 'open');

    const inlineBtns = els.toolsHost.querySelectorAll('[data-tool-id]');
    expect(inlineBtns).toHaveLength(1);
    expect(inlineBtns[0]!.textContent).toContain('99+');

    const overflowBtn = els.toolsHost.querySelector<HTMLButtonElement>('[data-tool-overflow]');
    expect(overflowBtn).not.toBeNull();
    expect(overflowBtn!.querySelector('.fh-badge--dot')).not.toBeNull();

    overflowBtn!.click();
    const menuItems = document.querySelectorAll<HTMLButtonElement>('.wb-topic-tools-overflow-menu .fh-menu-item');
    expect(menuItems).toHaveLength(2);
    menuItems[0]!.click();
    expect(toggled).toEqual(['t2']);

    header.dispose();
    els.toolsHost.remove();
  });

  it('routes entry view opens through CMD_GATEWAY_PLUGINS_OPEN_VIEW when registered (A2c placement)', async () => {
    const resolved: GatewayPluginResolvedEntry[] = [
      {
        pluginId: 'demo',
        id: 'board',
        where: 'activity',
        title: 'Board',
        icon: 'plug',
        show: 'always',
        visible: true,
        badge: null,
        view: 'board',
      },
      {
        pluginId: 'demo',
        id: 'inspect',
        where: 'topic-tool',
        title: 'Inspect',
        icon: 'search',
        show: 'always',
        visible: true,
        badge: null,
        action: 'inspect',
      },
    ];
    const h = createHarness({
      get: async () => ({ ok: true, entries: resolved }),
      post: async () => ({
        ok: true,
        openView: { plugin: 'demo', view: 'inspector', title: 'Inspector', topic: '11111111', params: { tab: 'log' } },
      }),
    });
    const placed: unknown[] = [];
    h.registry.registerCommand(CMD_GATEWAY_PLUGINS_OPEN_VIEW, (req: unknown) => {
      placed.push(req);
    });

    h.shellState.setPlugins([makePlugin()]);
    await flush();

    const activities = h.registry.listActivities();
    activities[0]!.onClick?.();
    await flush();

    const topicA = { id: '11111111', title: 'A', running: false, live: true, lastAt: 1 };
    const tools = h.registry.listAvailableTopicTools(topicA);
    tools[0]!.onClick?.(topicA);
    await flush();

    expect(placed).toEqual([
      { plugin: 'demo', view: 'board', title: 'Board' },
      { plugin: 'demo', view: 'inspector', title: 'Inspector', topic: '11111111', params: { tab: 'log' } },
    ]);
    expect(h.openedEditors).toHaveLength(0);

    h.controller.dispose();
  });
});

describe('GatewayPluginEntriesController side views', () => {
  it("puts a side view's activity on the right edge with its view in the right side bar, once per view", async () => {
    const made: unknown[] = [];
    const entry = (id: string, visible = true): GatewayPluginResolvedEntry => ({
      pluginId: 'demo',
      id,
      where: 'activity',
      title: 'Iterations',
      icon: 'iterate',
      show: 'always',
      visible,
      badge: 3,
      view: 'list',
      place: 'side',
    });
    const h = createHarness({
      get: async () => ({ ok: true, entries: [entry('nav'), entry('nav-2'), { ...entry('hidden', false), view: 'other' }] }),
      sideView: (input) => {
        made.push(input);
        return { element: document.createElement('div'), init() {}, dispose() {} };
      },
    });
    h.shellState.setPlugins([makePlugin()]);
    await new Promise((r) => setTimeout(r, 0));
    const views = h.registry.listViews('secondary');
    expect(views.map((v) => v.id)).toEqual(['gw-plugin-view:demo:list']);
    expect(h.registry.listActivities().map((a) => [a.id, a.view, a.badge?.()])).toEqual([
      ['gw-plugin-entry:demo:nav', 'gw-plugin-view:demo:list', 3],
      ['gw-plugin-entry:demo:nav-2', 'gw-plugin-view:demo:list', 3],
    ]);
    expect(h.registry.listActivities()[0]!.onClick).toBeUndefined();
    views[0]!.component();
    expect(made).toEqual([{ plugin: 'demo', view: 'list', title: 'Iterations' }]);
    h.controller.dispose();
    expect(h.registry.listViews('secondary')).toHaveLength(0);
  });
  it('keeps the side view registered while its entry changes, and drops it once the entry is gone', async () => {
    const side: GatewayPluginResolvedEntry = {
      pluginId: 'demo', id: 'nav', where: 'activity', title: 'Iterations', icon: 'iterate', show: 'always', visible: true, badge: 1, view: 'list', place: 'side',
    };
    let entries: GatewayPluginResolvedEntry[] = [side];
    const h = createHarness({
      get: async () => ({ ok: true, entries }),
      sideView: () => ({ element: document.createElement('div'), init() {}, dispose() {} }),
    });
    h.shellState.setPlugins([makePlugin()]);
    await new Promise((r) => setTimeout(r, 0));
    const first = h.registry.listViews('secondary')[0];
    expect(first?.id).toBe('gw-plugin-view:demo:list');

    entries = [{ ...side, badge: 4, title: '迭代' }];
    await h.controller.refresh();
    expect(h.registry.listViews('secondary')[0]).toBe(first);
    expect(h.registry.listActivities()[0]?.badge?.()).toBe(4);
    const title = first!.title;
    expect(typeof title === 'function' ? title() : title).toBe('迭代');

    entries = [];
    await h.controller.refresh();
    expect(h.registry.listViews('secondary')).toHaveLength(0);
    h.controller.dispose();
  });

  it('resolves localized entry titles for the active locale, falls back to default, and updates immediately on language switch', async () => {
    setLocale('en');
    const entries: GatewayPluginResolvedEntry[] = [
      {
        pluginId: 'iteration',
        id: 'iterations-nav',
        where: 'activity',
        title: { default: 'Iterations', 'zh-CN': '迭代' },
        icon: 'iterate',
        show: 'always',
        visible: true,
        badge: null,
        view: 'iterations-side',
        place: 'side',
      },
      {
        pluginId: 'fallback-demo',
        id: 'only-default',
        where: 'topic-tool',
        title: { default: 'Inspect', fr: 'Inspecter' },
        icon: 'plug',
        show: 'always',
        visible: true,
        badge: null,
        action: 'inspect',
      },
      {
        pluginId: 'menu-demo',
        id: 'topic-act',
        where: 'topic-menu',
        title: { default: 'Pin', 'zh-CN': '置顶' },
        icon: 'plug',
        show: 'always',
        visible: true,
        badge: null,
        action: 'pin',
      },
    ];
    const h = createHarness({
      get: async () => ({ ok: true, entries }),
      sideView: () => ({ element: document.createElement('div'), init() {}, dispose() {} }),
    });
    h.shellState.setPlugins([makePlugin({ id: 'iteration' })]);
    await new Promise((r) => setTimeout(r, 0));

    const readTitle = (t: string | (() => string) | undefined) => (typeof t === 'function' ? t() : t);
    const topic = { id: 't1', title: 'T1', running: false, live: true, lastAt: 1 };

    expect(readTitle(h.registry.listActivities()[0]?.title)).toBe('Iterations');
    expect(readTitle(h.registry.listViews('secondary')[0]?.title)).toBe('Iterations');
    expect(readTitle(h.registry.listAvailableTopicTools(topic)[0]?.title)).toBe('Inspect');
    expect(h.registry.listMenuGroups('topic.row', topic).flat()[0]?.item.label).toBe('Pin');

    setLocale('zh-CN');
    expect(readTitle(h.registry.listActivities()[0]?.title)).toBe('迭代');
    expect(readTitle(h.registry.listViews('secondary')[0]?.title)).toBe('迭代');
    // No zh-CN translation -> falls back to default
    expect(readTitle(h.registry.listAvailableTopicTools(topic)[0]?.title)).toBe('Inspect');
    expect(h.registry.listMenuGroups('topic.row', topic).flat()[0]?.item.label).toBe('置顶');

    setLocale('en');
    expect(readTitle(h.registry.listActivities()[0]?.title)).toBe('Iterations');
    expect(h.registry.listMenuGroups('topic.row', topic).flat()[0]?.item.label).toBe('Pin');

    h.controller.dispose();
  });
});
