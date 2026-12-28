// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Emitter } from '../base/event.js';
import { toDisposable } from '../base/lifecycle.js';
import { setLocale } from '../i18n/index.js';
import type { ApiClient } from '../services/api.js';
import { CommandRegistry } from '../services/commands.js';
import { KeybindingService } from '../services/keybindings.js';
import { StorageService, type StorageLike } from '../services/storage.js';
import type { PanelComponent, PanelInitContext } from '../workbench/contracts.js';
import { createIteratePlugin } from '../features/iterate/plugin.js';
import { SCHEDULE_SESSIONS_VIEW_ID } from '../features/schedules/types.js';
import { definePlugin, type PluginContext, type TopicInfo, type WebuiPlugin } from './api.js';
import { PluginManager } from './host.js';
import {
  createExtrasLoader,
  createLazyHistoryPlugin,
  createLazyIteratePlugin,
  createLazyPalettePlugin,
  createLazyPanel,
  createLazyReviewsPlugin,
  createLazySchedulesPlugin,
  createLazySettingsPlugin,
  createLazySkillsPlugin,
  type WorkbenchExtrasModule,
} from './lazy-extras.js';
import { ContributionRegistry, PluginI18nRegistry, type PluginTopicsBridge, WebuiEventBus } from './registry.js';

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

function makePanelInitCtx(): PanelInitContext {
  return {
    id: 'test-panel',
    api: {
      id: 'test-panel',
      group: 'sidebar',
      params: undefined,
      onDidVisibilityChange: () => ({ dispose() {} }),
      onDidDimensionsChange: () => ({ dispose() {} }),
      setTitle: vi.fn(),
      setBadge: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
    },
  };
}

function makeHarness(topicList: readonly TopicInfo[] = []) {
  const commands = new CommandRegistry();
  const keybindings = new KeybindingService({
    executeCommand: (id, ...a) => commands.execute(id, ...a),
  });
  const registry = new ContributionRegistry({ commands, keybindings, openEditor: vi.fn() });
  const events = new WebuiEventBus();
  const storage = new StorageService('', makeMemoryStorage());
  const api: ApiClient = {
    post: vi.fn(async () => new Response('{}')),
    get: vi.fn(async () => new Response('{}')),
    async getJson<T>(): Promise<T> {
      return {} as T;
    },
    async postJson<T>(): Promise<T> {
      return {} as T;
    },
  };
  const topics: PluginTopicsBridge = {
    list: () => topicList,
    active: () => undefined,
    open: vi.fn(),
    insertIntoComposer: vi.fn(),
  };
  const manager = new PluginManager({ registry, events, storage, api, topics });
  return { commands, keybindings, registry, events, storage, manager };
}

function dummyExtras(overrides: Partial<WorkbenchExtrasModule> = {}): WorkbenchExtrasModule {
  const noop = (id: string): WebuiPlugin => definePlugin({ id, activate() {} });
  return {
    createChangesPlugin: () => noop('changes'),
    createFilesPlugin: () => noop('files'),
    createGatewayPluginsPlugin: () => noop('gateway-plugins'),
    createHistoryPlugin: () => noop('history'),
    createIteratePlugin: () => noop('iterate'),
    createPalettePlugin: () => noop('palette'),
    createReaderPlugin: () => noop('reader'),
    createReviewsPlugin: () => noop('reviews'),
    createSchedulesPlugin: () => noop('schedules'),
    createSettingsPlugin: () => noop('settings'),
    createSkillsPlugin: () => noop('skills'),
    createTerminalPlugin: () => noop('terminal'),
    ...overrides,
  };
}

describe('lazy-extras', () => {
  it('returns null gracefully when bundleUrl is null (jsdom without asset server)', async () => {
    const loader = createExtrasLoader({ bundleUrl: null });
    expect(await loader()).toBeNull();
  });

  it('deduplicates concurrent imports and syncs locale on load', async () => {
    const initLocale = vi.fn();
    const setLocale = vi.fn();
    const importModule = vi.fn(async () => dummyExtras({ initLocale, setLocale }));
    const loader = createExtrasLoader({
      bundleUrl: 'assets/workbench-extras-test.js',
      importModule,
      doc: document,
    });

    const [a, b] = await Promise.all([loader(), loader()]);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
    expect(importModule).toHaveBeenCalledTimes(1);
    expect(initLocale).toHaveBeenCalledTimes(1);
    expect(setLocale).toHaveBeenCalledTimes(1);
  });

  it('says that a download failed, each time one does', async () => {
    const onFailed = vi.fn();
    let arrives = false;
    const loader = createExtrasLoader({
      bundleUrl: 'assets/workbench-extras-test.js',
      importModule: async () => (arrives ? dummyExtras() : Promise.reject(new TypeError('Failed to fetch dynamically imported module'))),
      doc: document,
      warn: () => {},
      onFailed,
    });
    await Promise.all([loader(), loader()]);
    expect(onFailed).toHaveBeenCalledTimes(1);
    await loader();
    expect(onFailed).toHaveBeenCalledTimes(2);
    arrives = true;
    expect(await loader()).not.toBeNull();
    expect(onFailed).toHaveBeenCalledTimes(2);
  });

  it("hands the chunk's strings to the page's i18n, which plugins reach through ctx.i18n", async () => {
    const key = 'lazyExtrasTest.only';
    const ctxI18n = new PluginI18nRegistry(() => 'en');
    expect(ctxI18n.t(key)).toBe(key);
    const loader = createExtrasLoader({
      bundleUrl: 'assets/workbench-extras-test.js',
      importModule: async () => dummyExtras({ extrasMessages: { en: { [key]: 'From the chunk' } } }),
      doc: document,
    });
    await loader();
    expect(ctxI18n.t(key)).toBe('From the chunk');
  });

  it('has every command of the iterations before their code is there: what the strip and the line over the composer run', async () => {
    const real = makeHarness();
    const register = vi.spyOn(real.commands, 'register');
    real.manager.register(createIteratePlugin(), { builtin: true });
    await real.manager.activateAll();
    const ids = register.mock.calls.map(([id]) => id).filter((id) => id.startsWith('iterate.'));
    expect(ids).toContain('iterate.clear');
    const lazy = makeHarness();
    lazy.manager.register(createLazyIteratePlugin(createExtrasLoader({ bundleUrl: null })), { builtin: true });
    await lazy.manager.activateAll();
    expect(ids.filter((id) => !lazy.commands.has(id))).toEqual([]);
  });

  it('registers palette commands & allowInInput keybindings eagerly and loads real plugin on first trigger', async () => {
    const { commands, keybindings, registry, events, manager } = makeHarness();
    const quickOpenSpy = vi.fn();
    const importModule = vi.fn(async () =>
      dummyExtras({
        createPalettePlugin: (deps) =>
          definePlugin({
            id: 'palette',
            activate(ctx) {
              // Keybindings must be stripped so allowInInput shortcuts are not double-registered.
              expect(deps?.keybindings).toBeUndefined();
              ctx.commands.register('palette.quickOpenTopic', quickOpenSpy);
            },
          }),
      }),
    );
    const loader = createExtrasLoader({
      bundleUrl: 'assets/workbench-extras-test.js',
      importModule,
      doc: document,
    });

    manager.register(createLazyPalettePlugin(loader, { commands, keybindings }), { builtin: true });
    await manager.activateAll();

    // Commands & shortcuts are visible immediately before extras chunk is loaded.
    expect(commands.has('palette.quickOpenTopic')).toBe(true);
    expect(commands.has('palette.commands')).toBe(true);
    expect(commands.has('palette.keybindings')).toBe(true);
    expect(importModule).not.toHaveBeenCalled();

    // First command execution loads the chunk and delegates to the real handler.
    await commands.execute('palette.quickOpenTopic');
    expect(importModule).toHaveBeenCalledTimes(1);
    expect(quickOpenSpy).toHaveBeenCalledTimes(1);

    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('hydrates lazy view component on first init without re-registering view/activity', async () => {
    const { registry, events, manager } = makeHarness();
    const realInit = vi.fn();
    const importModule = vi.fn(async () =>
      dummyExtras({
        createHistoryPlugin: () =>
          definePlugin({
            id: 'history',
            activate(ctx) {
              ctx.activity.register({ id: 'history', title: 'History', icon: 'history', view: 'history', order: 20 });
              ctx.views.register({
                id: 'history',
                title: 'History',
                icon: 'history',
                part: 'sidebar',
                component: (): PanelComponent => {
                  const el = document.createElement('div');
                  el.className = 'real-history-view';
                  return { element: el, init: realInit, dispose() {} };
                },
              });
            },
          }),
      }),
    );
    const loader = createExtrasLoader({
      bundleUrl: 'assets/workbench-extras-test.js',
      importModule,
      doc: document,
    });

    manager.register(createLazyHistoryPlugin(loader), { builtin: true });
    await manager.activateAll();

    expect(registry.getActivity('history')).toBeDefined();
    expect(importModule).not.toHaveBeenCalled();

    const view = registry.getView('history');
    expect(view).toBeDefined();
    const panel = view!.component();
    panel.init({ from: 'test' }, makePanelInitCtx());

    await vi.waitFor(() => {
      expect(panel.element.querySelector('.real-history-view')).not.toBeNull();
    });
    expect(realInit).toHaveBeenCalledTimes(1);

    panel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('puts the scheduled-sessions settings section up before the chunk loads, and drops the loaded plugin\'s repeat', async () => {
    const { registry, events, manager } = makeHarness();
    const activated = vi.fn();
    const importModule = vi.fn(async () =>
      dummyExtras({
        createSchedulesPlugin: () =>
          definePlugin({
            id: 'schedules',
            activate(ctx) {
              ctx.settings.registerSection({
                id: 'schedule-sessions',
                title: 'again',
                scope: 'device',
                component: () => ({ element: document.createElement('div'), init() {}, dispose() {} }),
              });
              activated();
            },
          }),
      }),
    );
    const loader = createExtrasLoader({ bundleUrl: 'assets/workbench-extras-test.js', importModule, doc: document });
    manager.register(createLazySchedulesPlugin(loader), { builtin: true });
    await manager.activateAll();

    expect(importModule).not.toHaveBeenCalled();
    const section = registry.getSettingsSection('schedule-sessions');
    expect(section?.scope).toBe('device');
    const panel = section!.component();
    panel.init(undefined, makePanelInitCtx());
    expect(panel.element.querySelector('#fh-pref-sched-fold')).not.toBeNull();

    const view = registry.getView('schedules')!.component();
    view.init(undefined, makePanelInitCtx());
    await vi.waitFor(() => expect(activated).toHaveBeenCalledTimes(1));
    expect(registry.getSettingsSection('schedule-sessions')).toBe(section);

    view.dispose();
    panel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('says that a scheduled run waits for the person before the chunk loads', async () => {
    const run = (o: Partial<TopicInfo>): TopicInfo => ({ id: 'r', title: 'r', scheduled: true, lastAt: Date.now(), ...o });
    const list: TopicInfo[] = [];
    const { registry, events, manager } = makeHarness(list);
    const importModule = vi.fn(async () => dummyExtras());
    const loader = createExtrasLoader({ bundleUrl: 'assets/workbench-extras-test.js', importModule, doc: document });
    manager.register(createLazySchedulesPlugin(loader), { builtin: true });
    await manager.activateAll();
    const badge = () => registry.listActivities().find((a) => a.id === SCHEDULE_SESSIONS_VIEW_ID)!.badge!();

    const badges = [
      run({ stage: 'review' }),
      run({ stage: 'decide', scheduled: undefined }),
      run({ stage: 'decide', lastAt: Date.now() - 4 * 86_400_000 }),
      run({ stage: 'decide' }),
      run({ asking: true }),
    ].map((t) => {
      list.splice(0, 1, t);
      return badge();
    });
    expect(badges).toEqual([null, null, null, 'dot', 'dot']);
    expect(importModule).not.toHaveBeenCalled();

    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('buffers incoming settings messages until the lazy settings plugin activates', async () => {
    const { registry, events, manager } = makeHarness();
    const received: unknown[] = [];
    const importModule = vi.fn(async () =>
      dummyExtras({
        createSettingsPlugin: (deps) =>
          definePlugin({
            id: 'settings',
            activate() {
              deps.onReady?.({
                handleMessage(msg) {
                  received.push(msg);
                  return true;
                },
                refresh() {},
                getMessage: () => null,
              });
            },
          }),
      }),
    );
    const loader = createExtrasLoader({
      bundleUrl: 'assets/workbench-extras-test.js',
      importModule,
      doc: document,
    });

    let bridge: { handleMessage(m: unknown): boolean } | null = null;
    manager.register(
      createLazySettingsPlugin(loader, {
        instrOk: false,
        listDeviceSections: () => [],
        onReady: (b) => {
          bridge = b;
        },
      }),
      { builtin: true },
    );
    await manager.activateAll();

    expect(bridge).not.toBeNull();
    const fakeSettingsMsg = { id: 'm1', settings: { level: 'list', rows: [] } };
    expect(bridge!.handleMessage(fakeSettingsMsg)).toBe(true);

    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    });
    expect(received[0]).toBe(fakeSettingsMsg);

    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('registers lazy sidebar activities in order: schedules(20), schedule-sessions(21), skills(30), reviews(40), history(50), settings(100)', async () => {
    const { registry, events, manager } = makeHarness();
    const loader = createExtrasLoader({ bundleUrl: null });
    manager.register(createLazyHistoryPlugin(loader), { builtin: true });
    manager.register(createLazySchedulesPlugin(loader), { builtin: true });
    manager.register(createLazyReviewsPlugin(loader), { builtin: true });
    manager.register(createLazySkillsPlugin(loader), { builtin: true });
    manager.register(
      createLazySettingsPlugin(loader, { instrOk: false, listDeviceSections: () => [] }),
      { builtin: true },
    );
    await manager.activateAll();

    expect(registry.listActivities().map((a) => [a.id, a.order])).toEqual([
      ['schedules', 20],
      ['schedule-sessions', 21],
      ['skills', 30],
      ['reviews', 40],
      ['history', 50],
      ['settings', 100],
    ]);

    manager.dispose();
    events.dispose();
    registry.dispose();
  });
});

const CHUNK = 'assets/workbench-extras-test.js';

/** A chunk whose history and skills views show `real-<id>`, and count what was done to them. */
function chunkWithViews() {
  const inits: unknown[] = [];
  const focused = vi.fn();
  const view = (id: string, part: 'sidebar' | 'secondary'): WebuiPlugin =>
    definePlugin({
      id,
      activate(ctx) {
        ctx.views.register({
          id,
          title: id,
          part,
          component: (): PanelComponent => {
            const el = document.createElement('div');
            el.className = `real-${id}`;
            return { element: el, init: (params) => void inits.push([id, params]), focus: focused, dispose() {} };
          },
        });
      },
    });
  const mod = dummyExtras({
    createHistoryPlugin: () => view('history', 'sidebar'),
    createSkillsPlugin: () => view('skills', 'sidebar'),
  });
  return { mod, inits, focused };
}

/** A page with History and Skills, whose every download of the chunk waits for the test to settle it. */
async function openPage() {
  const h = makeHarness();
  const chunk = chunkWithViews();
  const downloads: { url: string; arrive: (mod?: unknown) => Promise<void>; fail: () => Promise<void> }[] = [];
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const importModule = vi.fn(
    (url: string) =>
      new Promise<unknown>((resolve, reject) => {
        downloads.push({
          url,
          arrive: (mod = chunk.mod) => (resolve(mod), settled()),
          fail: () => (reject(new TypeError('Failed to fetch dynamically imported module')), settled()),
        });
      }),
  );
  const loader = createExtrasLoader({ bundleUrl: CHUNK, importModule, doc: document, warn: vi.fn() });
  h.manager.register(createLazyHistoryPlugin(loader), { builtin: true });
  h.manager.register(createLazySkillsPlugin(loader), { builtin: true });
  await h.manager.activateAll();
  const panels: PanelComponent[] = [];
  const open = (id: string, params?: unknown): PanelComponent => {
    const panel = h.registry.getView(id)!.component();
    document.body.append(panel.element);
    panel.init(params, makePanelInitCtx());
    panels.push(panel);
    return panel;
  };
  const close = (): void => {
    for (const panel of panels) {
      panel.element.remove();
      panel.dispose();
    }
    h.manager.dispose();
    h.events.dispose();
    h.registry.dispose();
  };
  return { ...h, ...chunk, loader, importModule, downloads, open, close };
}

const retryButton = (panel: PanelComponent) => panel.element.querySelector<HTMLButtonElement>('button');

describe('a panel whose code did not download', () => {
  let page: Awaited<ReturnType<typeof openPage>>;
  afterEach(() => {
    page.close();
    setLocale('en');
  });

  it('asks for another address after a failure, which a browser would otherwise answer from memory', async () => {
    page = await openPage();
    void page.loader();
    await page.downloads[0]!.fail();
    void page.loader();
    await page.downloads[1]!.fail();
    void page.loader();
    await page.downloads[2]!.arrive();
    await page.loader();

    const urls = page.downloads.map((d) => new URL(d.url));
    expect(urls).toHaveLength(3);
    // The first is the plain address; the others differ from it, and from each other, in the fragment alone.
    expect(urls[0]!.href).toBe(new URL(CHUNK, document.baseURI).href);
    expect(new Set(urls.map((u) => u.href)).size).toBe(3);
    expect(new Set(urls.map((u) => u.href.replace(/#.*/, ''))).size).toBe(1);
  });

  it('says so with a Retry button, and pressing it brings the panel up in place', async () => {
    page = await openPage();
    const panel = page.open('history', { from: 'open' });
    expect(panel.element.textContent).toBe('');
    await page.downloads[0]!.fail();
    expect(panel.element.textContent).toContain('This panel did not load.');
    expect(retryButton(panel)?.textContent).toBe('Retry');

    panel.update?.({ from: 'update' });
    retryButton(panel)!.click();
    expect(page.downloads).toHaveLength(2);
    await page.downloads[1]!.arrive();
    expect([...panel.element.children].map((el) => el.className)).toEqual(['real-history']);
    expect(page.inits).toEqual([['history', { from: 'update' }]]);
  });

  it('keeps saying so while it fails, one request a press and none for presses during a download', async () => {
    page = await openPage();
    const panel = page.open('history');
    await page.downloads[0]!.fail();
    for (let n = 1; n <= 2; n++) {
      const button = retryButton(panel)!;
      button.click();
      button.click();
      retryButton(panel)!.click();
      expect(page.downloads).toHaveLength(n + 1);
      expect(panel.element.textContent).toContain('This panel did not load.');
      expect(button.textContent).toBe('Loading…');
      await page.downloads[n]!.fail();
      expect(page.downloads).toHaveLength(n + 1);
      expect(button.isConnected).toBe(true);
      expect(button.textContent).toBe('Retry');
    }
  });

  it('is written in the language of the page, and follows it', async () => {
    page = await openPage();
    setLocale('zh-CN');
    const panel = page.open('history');
    await page.downloads[0]!.fail();
    expect(panel.element.textContent).toContain('这个面板没加载出来');
    expect(retryButton(panel)?.textContent).toBe('重试');
    setLocale('en');
    expect(panel.element.textContent).toContain('This panel did not load.');
    expect(retryButton(panel)?.textContent).toBe('Retry');
  });

  it('tries again by itself when the page is connected again, and only then', async () => {
    page = await openPage();
    const panel = page.open('history');
    await page.downloads[0]!.fail();
    for (const state of ['reconnecting', 'connecting', 'parked', 'closed'] as const) page.events.emit('stream.state', { state });
    expect(page.downloads).toHaveLength(1);

    page.events.emit('stream.state', { state: 'open' });
    expect(page.downloads).toHaveLength(2);
    await page.downloads[1]!.arrive();
    const real = panel.element.querySelector('.real-history');
    expect(real).not.toBeNull();

    // Loaded: the next reconnection is nothing to it.
    page.events.emit('stream.state', { state: 'open' });
    await Promise.resolve();
    expect(page.downloads).toHaveLength(2);
    expect(panel.element.querySelector('.real-history')).toBe(real);
    expect(page.inits).toHaveLength(1);
  });

  it('tries once more when the connection came back during a try that then failed', async () => {
    page = await openPage();
    const panel = page.open('history');
    await page.downloads[0]!.fail();
    retryButton(panel)!.click();
    page.events.emit('stream.state', { state: 'open' });
    expect(page.downloads).toHaveLength(2);
    await page.downloads[1]!.fail();
    expect(page.downloads).toHaveLength(3);
    await page.downloads[2]!.fail();
    expect(page.downloads).toHaveLength(3);
    expect(retryButton(panel)?.textContent).toBe('Retry');
  });

  it('sends one request for every panel that waits, and a success in one brings up the others', async () => {
    page = await openPage();
    const history = page.open('history');
    const skills = page.open('skills');
    expect(page.downloads).toHaveLength(1);
    await page.downloads[0]!.fail();
    expect(retryButton(history)).not.toBeNull();
    expect(retryButton(skills)).not.toBeNull();

    page.events.emit('stream.state', { state: 'open' });
    expect(page.downloads).toHaveLength(2);
    await page.downloads[1]!.fail();

    retryButton(skills)!.click();
    expect(page.downloads).toHaveLength(3);
    await page.downloads[2]!.arrive();
    expect(skills.element.querySelector('.real-skills')).not.toBeNull();
    expect(history.element.querySelector('.real-history')).not.toBeNull();
    expect(page.importModule).toHaveBeenCalledTimes(3);
  });

  it('stops trying once it is closed, and leaves nothing listening', async () => {
    page = await openPage();
    const live = new Set<object>();
    const events: PluginContext['events'] = {
      on(key, cb) {
        const sub = page.events.on(key, cb);
        live.add(sub);
        return toDisposable(() => (sub.dispose(), live.delete(sub)));
      },
    };
    const loaded = new Emitter<void>();
    const ensure = vi.fn(async () => null);
    const waiting = createLazyPanel(ensure, () => null, { failed: () => true, onLoaded: loaded.event }, events);
    waiting.init(undefined, makePanelInitCtx());
    await vi.waitFor(() => expect(retryButton(waiting)).not.toBeNull());
    expect([live.size, loaded.hasListeners()]).toEqual([1, true]);
    const button = retryButton(waiting)!;
    waiting.dispose();
    expect([live.size, loaded.hasListeners(), waiting.element.childElementCount]).toEqual([0, false, 0]);
    page.events.emit('stream.state', { state: 'open' });
    button.click();
    expect(ensure).toHaveBeenCalledTimes(1);

    // Closed before the answer came: neither the words nor a listener come after it.
    const closing = createLazyPanel(ensure, () => null, { failed: () => true, onLoaded: loaded.event }, events);
    closing.init(undefined, makePanelInitCtx());
    closing.dispose();
    await Promise.resolve();
    await Promise.resolve();
    expect([live.size, loaded.hasListeners(), closing.element.childElementCount]).toEqual([0, false, 0]);
  });

  it('does not say so of a chunk that arrived without the panel', async () => {
    page = await openPage();
    const first = page.open('history');
    await page.downloads[0]!.fail();
    retryButton(first)!.click();
    await page.downloads[1]!.arrive(dummyExtras());
    expect(first.element.textContent).toBe('');
    const second = page.open('history');
    await Promise.resolve();
    page.events.emit('stream.state', { state: 'open' });
    await vi.waitFor(() => expect(second.element.textContent).toBe(''));
    expect(page.downloads).toHaveLength(2);
  });

  it('takes the focus only when it already had it', async () => {
    page = await openPage();
    const typing = document.createElement('input');
    document.body.append(typing);
    const history = page.open('history');
    history.focus?.();
    await page.downloads[0]!.fail();
    typing.focus();
    page.events.emit('stream.state', { state: 'open' });
    await page.downloads[1]!.fail();
    expect(document.activeElement).toBe(typing);

    const skills = page.open('skills');
    await page.downloads[2]!.fail();
    skills.focus?.();
    expect(document.activeElement).toBe(retryButton(skills));
    retryButton(skills)!.click();
    await page.downloads[3]!.arrive();
    // Skills had it on its button; History, which came up with it, did not.
    expect(page.inits).toHaveLength(2);
    expect(page.focused).toHaveBeenCalledTimes(1);
    typing.remove();
  });
});

describe('a lazily loaded editor with something unsaved', () => {
  it('passes on its question before a close, and has none before the code is there or after the end', async () => {
    const h = makeHarness();
    let typed = false;
    const mod = dummyExtras({
      createSkillsPlugin: () =>
        definePlugin({
          id: 'skills',
          activate(ctx) {
            ctx.editors.register({
              kind: 'skill',
              title: () => 'skill',
              component: () => ({
                element: document.createElement('div'),
                init() {},
                unsaved: () => (typed ? 'Discard it?' : null),
                dispose() {},
              }),
            });
            // A panel that says nothing about it has nothing to ask.
            ctx.views.register({
              id: 'skills',
              title: 'Skills',
              part: 'sidebar',
              component: () => ({ element: document.createElement('div'), init() {}, dispose() {} }),
            });
          },
        }),
    });
    const loader = createExtrasLoader({ bundleUrl: '/assets/extras.js', importModule: async () => mod, doc: document, warn: vi.fn() });
    h.manager.register(createLazySkillsPlugin(loader), { builtin: true });
    await h.manager.activateAll();

    const editor = h.registry.getEditor('skill')!.component();
    editor.init({ name: 'demo' }, makePanelInitCtx());
    typed = true;
    expect(editor.unsaved!()).toBeNull();
    await vi.waitFor(() => expect(editor.unsaved!()).toBe('Discard it?'));
    typed = false;
    expect(editor.unsaved!()).toBeNull();

    const view = h.registry.getView('skills')!.component();
    view.init(undefined, makePanelInitCtx());
    expect(view.unsaved!()).toBeNull();

    typed = true;
    editor.dispose();
    expect(editor.unsaved!()).toBeNull();
    view.dispose();
    h.manager.dispose();
    h.events.dispose();
    h.registry.dispose();
  });
});
