// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Emitter } from '../../base/event.js';
import { setLocale } from '../../i18n/index.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import type { ApiClient } from '../../services/api.js';
import { OverlayManager } from '../../services/overlays.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import { createTopicsPlugin, type TopicsPluginDeps } from './plugin.js';
import type { Topic } from './types.js';

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: 'Sample topic',
    lastAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makePanelInitCtx(id: string) {
  const vis = new Emitter<boolean>();
  const dim = new Emitter<{ readonly width: number; readonly height: number }>();
  return {
    id,
    api: {
      id,
      group: 'sidebar' as const,
      params: undefined,
      onDidVisibilityChange: vis.event,
      onDidDimensionsChange: dim.event,
      setTitle: vi.fn(),
      setBadge: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
    },
  };
}

function setupWorkbenchTopics(
  initialTopics: Topic[],
  activeId = '',
  opts: { mobile?: boolean; extraDeps?: Partial<TopicsPluginDeps> } = {},
) {
  document.body.innerHTML = `<div class="wb-root" data-wb-mode="${opts.mobile ? 'mobile' : 'desktop'}"><div id="mount"></div></div>`;
  const openEditor = vi.fn();
  const registry = new ContributionRegistry({ openEditor });
  registry.registerEditor({
    kind: 'topic',
    title: () => 'Topic',
    component: () => ({ element: document.createElement('div'), init: () => {}, dispose: () => {} }),
  });
  const events = new WebuiEventBus();
  const overlays = new OverlayManager();
  overlays.attach(document);
  const storage = new StorageService('', makeMemoryStorage());
  const api: ApiClient = {
    post: vi.fn(async () => new Response('{}')),
    get: vi.fn(async () => new Response('{}')),
    getJson: vi.fn(async () => ({})) as ApiClient['getJson'],
    postJson: vi.fn(async () => ({})) as ApiClient['postJson'],
  };
  let currentTopics = initialTopics;
  const openTopic = vi.fn();
  const topicsBridge: PluginTopicsBridge = {
    list: () => currentTopics,
    active: () => currentTopics.find((t) => t.id === activeId),
    open: openTopic,
    insertIntoComposer: vi.fn(),
  };

  const manager = new PluginManager({ registry, events, storage, api, topics: topicsBridge });
  const plugin = createTopicsPlugin({
    doc: document,
    win: window,
    registry,
    overlays,
    now: () => 1_700_000_060_000,
    ...opts.extraDeps,
  });
  manager.register(plugin, { builtin: true });

  return {
    registry,
    overlays,
    openEditor,
    openTopic,
    manager,
    setTopics: (next: Topic[]) => {
      currentTopics = next;
      events.emit('topic.list', { topics: next });
    },
    mountView: async () => {
      await manager.activate('topics');
      const view = registry.getView('topics')!.component();
      document.getElementById('mount')!.appendChild(view.element);
      view.init(undefined, makePanelInitCtx('topics'));
      return view;
    },
    cleanup() {
      overlays.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
      document.body.innerHTML = '';
    },
  };
}

describe('wb2 topics alignment', () => {
  beforeEach(() => {
    setLocale('en');
  });

  afterEach(() => {
    // Test files share a process: the next one expects English.
    setLocale('en');
    vi.useRealTimers();
  });

  it('renders group headers (Needs your decision, New, Running, Idle, Stopped) and inline harness pills', async () => {
    const tNeeds = makeTopic({
      id: 'n1',
      title: 'Deploy notes',
      stage: 'answer',
      asking: true,
      line: 'Confirm 2 sub-tasks',
      agent: { id: 'claude', harness: 'claude' },
    });
    const tNew = makeTopic({ id: 'u1', title: '' });
    const tRun = makeTopic({
      id: 'r1',
      title: 'Refactor panels',
      running: true,
      live: true,
      agent: { id: 'codex', harness: 'codex' },
    });
    const tStar = makeTopic({ id: 's1', title: 'Pinned work', live: true, starred: true });
    const tIdle = makeTopic({ id: 'i1', title: 'Old PR', live: false });

    const h = setupWorkbenchTopics([tNeeds, tNew, tRun, tStar, tIdle], '');
    const view = await h.mountView();

    const groups = Array.from(view.element.querySelectorAll('.wb-topics-grp')).map((el) => el.textContent);
    expect(groups).toEqual(['Needs your decision 1', 'New', 'Running 1', 'Idle', 'Stopped']);

    const needsRow = view.element.querySelector('[data-topic="n1"]')!;
    expect(needsRow.querySelector('.topic-hc.h-claude')?.textContent).toBe('claude');
    expect(needsRow.textContent).toContain('Confirm 2 sub-tasks');

    const newRow = view.element.querySelector('[data-topic="u1"]')!;
    expect(newRow.classList.contains('is-untitled')).toBe(true);
    expect(newRow.textContent).toContain('New topic');
    expect(newRow.textContent).toContain('Choose an agent');

    const runRow = view.element.querySelector('[data-topic="r1"]')!;
    expect(runRow.querySelector('.topic-hc.h-codex')?.textContent).toBe('codex');

    view.dispose();
    h.cleanup();
  });

  it('puts a topic whose agent left background tasks running under Running, not Idle', async () => {
    const tBg = makeTopic({ id: 'b1', title: 'Waiting on a test run', stage: 'monitoring', bg: 1, live: true });
    const tIdle = makeTopic({ id: 'i1', title: 'Old PR', live: true });
    const h = setupWorkbenchTopics([tIdle, tBg], '');
    const view = await h.mountView();
    const groupOf = (id: string): string | null | undefined => {
      let current: string | null = null;
      for (const el of view.element.querySelectorAll<HTMLElement>('.wb-topics-grp, [data-topic]')) {
        if (el.classList.contains('wb-topics-grp')) current = el.textContent;
        else if (el.dataset.topic === id) return current;
      }
      return undefined;
    };

    expect(groupOf('b1')).toBe('Running 1');
    expect(groupOf('i1')).toBe('Idle');
    // Its dot still says what kind of work it is: background tasks, and how many.
    expect(view.element.querySelector('[data-topic="b1"] .topic-dot')?.classList.contains('monitoring')).toBe(true);

    view.dispose();
    h.cleanup();
  });

  it('gives the iterations that are not stopped a counted section of their own under Idle', async () => {
    const iteration = (id: string, over: Partial<Topic> = {}): Topic =>
      makeTopic({ id, title: id, live: true, managed: { pluginId: 'iteration', key: `iter:${id}:main`, role: 'primary', group: `iteration:${id}`, groupRoot: true, section: 'iterate', createdAt: 1000, pluginActive: true }, ...over });
    const topics = [
      makeTopic({ id: 'i1', title: 'Old PR', live: true }),
      iteration('paused'),
      iteration('rests', { live: false }),
      iteration('works'),
      makeTopic({ id: 'job', title: 'Job 3', parent: 'works', live: true, running: true, managed: { pluginId: 'iteration', key: 'iter:works:t3', role: 'work', group: 'iteration:works', section: 'iterate', createdAt: 1100, pluginActive: true } }),
      makeTopic({ id: 'r1', title: 'Refactor panels', running: true, live: true }),
      makeTopic({ id: 's1', title: 'Pinned work', live: true, starred: true }),
      makeTopic({ id: 'x1', title: 'Ended work' }),
    ];
    const heads = (el: HTMLElement): (string | null)[] => Array.from(el.querySelectorAll('.wb-topics-grp'), (g) => g.textContent);
    const h = setupWorkbenchTopics(topics, 'job');
    const view = await h.mountView();
    expect(heads(view.element)).toEqual(['Running 1', 'Idle', 'Iterations 2', 'Stopped']);
    const order = Array.from(view.element.querySelectorAll<HTMLElement>('[data-topic]'), (r) => r.dataset.topic);
    expect(order).toEqual(['r1', 's1', 'i1', 'paused', 'works', 'job', 'x1']);
    expect(view.element.querySelector('[data-topic="job"]')?.classList.contains('sub')).toBe(true);
    view.dispose();

    setLocale('zh-CN');
    const zh = h.registry.getView('topics')!.component();
    document.getElementById('mount')!.appendChild(zh.element);
    zh.init(undefined, makePanelInitCtx('topics'));
    expect(heads(zh.element)).toEqual(['进行中 1', '空闲', '迭代 2', '已停止']);
    zh.dispose();
    h.cleanup();
  });

  it('renders row menu in 3 separated groups with Open in new tab shortcut and dynamic sub-agent end label', async () => {
    const parent = makeTopic({ id: 'p1', title: 'Parent', live: true });
    const child = makeTopic({ id: 'c1', title: 'Child', parent: 'p1', live: true });
    const h = setupWorkbenchTopics([parent, child], '');
    const view = await h.mountView();

    view.element.querySelector<HTMLButtonElement>('[data-rm="topic:p1"]')!.click();
    const menuEl = document.querySelector<HTMLElement>('.wb-topic-row-menu')!;
    expect(menuEl.hidden).toBe(false);

    const seps = menuEl.querySelectorAll('.fh-menu-sep');
    expect(seps.length).toBe(2);

    const openTab = menuEl.querySelector<HTMLButtonElement>('[data-menu-id="topics.openInNewTab"]')!;
    expect(openTab).not.toBeNull();
    expect(openTab.querySelector('.fh-menu-kbd')?.textContent).toBe('Ctrl');

    const endBtn = menuEl.querySelector<HTMLButtonElement>('[data-menu-id="topics.endAgent"]')!;
    expect(endBtn.textContent).toContain('1 sub-agent');

    openTab.click();
    expect(h.openEditor).toHaveBeenCalledWith('topic', { topicId: 'p1' }, { preview: false });

    view.dispose();
    h.cleanup();
  });

  it('uses openConfirmDialog for delete with mockup copy and respects Cancel vs Confirm', async () => {
    const onDeleteTopic = vi.fn();
    const t = makeTopic({ id: 't1', title: 'Slow cart API', starred: false });
    const h = setupWorkbenchTopics([t], '', { extraDeps: { onDeleteTopic } });
    const view = await h.mountView();

    view.element.querySelector<HTMLButtonElement>('[data-rm="topic:t1"]')!.click();
    document.querySelector<HTMLButtonElement>('.wb-topic-row-menu [data-menu-id="topics.delete"]')!.click();

    const dlg = document.querySelector<HTMLElement>('.fh-dialog-backdrop .fh-dialog')!;
    expect(dlg).not.toBeNull();
    expect(dlg.querySelector('.fh-dialog-title')?.textContent).toBe('Delete topic "Slow cart API"?');
    expect(dlg.querySelector('.fh-dialog-body')?.textContent).toContain('History');

    dlg.querySelector<HTMLButtonElement>('[data-dialog-action="cancel"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(onDeleteTopic).not.toHaveBeenCalled();

    view.element.querySelector<HTMLButtonElement>('[data-rm="topic:t1"]')!.click();
    document.querySelector<HTMLButtonElement>('.wb-topic-row-menu [data-menu-id="topics.delete"]')!.click();
    document
      .querySelector<HTMLButtonElement>('.fh-dialog-backdrop [data-dialog-action="confirm"]')!
      .click();
    await new Promise((r) => setTimeout(r, 0));
    expect(onDeleteTopic).toHaveBeenCalledWith('t1');

    view.dispose();
    h.cleanup();
  });

  it('supports mobile left-swipe actions and long-press bottom sheet (?m#sheet-row)', async () => {
    vi.useFakeTimers();
    const onStarTopic = vi.fn();
    const onEndTopic = vi.fn();
    const t = makeTopic({
      id: 'm1',
      title: 'Mobile topic',
      agent: { id: 'claude', harness: 'claude' },
      dir: { name: 'shop-api', path: '/work/shop-api' },
      running: true,
      live: true,
    });
    const idle = makeTopic({
      id: 'm2',
      title: 'Idle topic',
      running: false,
      live: false,
    });
    const h = setupWorkbenchTopics([t, idle], '', { mobile: true, extraDeps: { onStarTopic, onEndTopic } });
    const view = await h.mountView();

    const row = view.element.querySelector<HTMLElement>('[data-topic="m1"]')!;
    const wrap = row.closest<HTMLElement>('.wb-topic-swipe-wrap')!;

    // Left-swipe reveals Star | Stop | More (without Delete)
    const PointerEv = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
    row.dispatchEvent(new PointerEv('pointerdown', { bubbles: true, clientX: 300, clientY: 100 }));
    document.dispatchEvent(new PointerEv('pointermove', { bubbles: true, clientX: 140, clientY: 102 }));
    document.dispatchEvent(new PointerEv('pointerup', { bubbles: true, clientX: 140, clientY: 102 }));
    expect(wrap.classList.contains('is-swiped')).toBe(true);
    const swipeActs = Array.from(wrap.querySelectorAll<HTMLButtonElement>('[data-swipe-act]')).map((b) => b.getAttribute('data-swipe-act'));
    expect(swipeActs).toEqual(['star', 'stop', 'more']);

    // Clicking Star swipe action stars the topic and closes swipe
    wrap.querySelector<HTMLButtonElement>('[data-swipe-act="star"]')!.click();
    expect(onStarTopic).toHaveBeenCalledWith('m1', true);
    expect(wrap.classList.contains('is-swiped')).toBe(false);

    // Clicking Stop swipe action on a live topic ends the agent and closes swipe
    row.dispatchEvent(new PointerEv('pointerdown', { bubbles: true, clientX: 300, clientY: 100 }));
    document.dispatchEvent(new PointerEv('pointermove', { bubbles: true, clientX: 140, clientY: 102 }));
    document.dispatchEvent(new PointerEv('pointerup', { bubbles: true, clientX: 140, clientY: 102 }));
    const stopBtn = wrap.querySelector<HTMLButtonElement>('[data-swipe-act="stop"]')!;
    expect(stopBtn.disabled).toBe(false);
    stopBtn.click();
    expect(onEndTopic).toHaveBeenCalledWith('m1');
    expect(wrap.classList.contains('is-swiped')).toBe(false);

    // Idle topic without live process disables Stop and ignores clicks
    const idleRow = view.element.querySelector<HTMLElement>('[data-topic="m2"]')!;
    const idleWrap = idleRow.closest<HTMLElement>('.wb-topic-swipe-wrap')!;
    idleRow.dispatchEvent(new PointerEv('pointerdown', { bubbles: true, clientX: 300, clientY: 100 }));
    document.dispatchEvent(new PointerEv('pointermove', { bubbles: true, clientX: 140, clientY: 102 }));
    document.dispatchEvent(new PointerEv('pointerup', { bubbles: true, clientX: 140, clientY: 102 }));
    const idleStopBtn = idleWrap.querySelector<HTMLButtonElement>('[data-swipe-act="stop"]')!;
    expect(idleStopBtn.disabled).toBe(true);
    idleStopBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onEndTopic).toHaveBeenCalledTimes(1);
    expect(idleWrap.classList.contains('is-swiped')).toBe(true);

    // Long-press opens bottom action sheet without Open in new tab
    row.dispatchEvent(new PointerEv('pointerdown', { bubbles: true, clientX: 120, clientY: 100 }));
    vi.advanceTimersByTime(520);
    document.dispatchEvent(new PointerEv('pointerup', { bubbles: true, clientX: 120, clientY: 100 }));

    const sheet = document.querySelector<HTMLElement>('.wb-topic-sheet-backdrop .fh-sheet')!;
    expect(sheet).not.toBeNull();
    expect(sheet.querySelector('.fh-sheet-title')?.textContent).toBe('Mobile topic');
    expect(sheet.querySelector('.fh-sheet-subtitle')?.textContent).toContain('claude');
    expect(sheet.querySelector('[data-sheet-action="topics.openInNewTab"]')).toBeNull();
    expect(sheet.querySelector('[data-sheet-action="topics.delete"]')).not.toBeNull();

    // The browser aims the click of the lift at whatever is under the finger by then: the sheet.
    sheet.querySelector<HTMLButtonElement>('[data-sheet-action="topics.star"]')!.click();
    expect(onStarTopic).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.wb-topic-sheet-backdrop')).not.toBeNull();

    const cancel = sheet.querySelector<HTMLButtonElement>('[data-sheet-cancel]')!;
    cancel.dispatchEvent(new PointerEv('pointerdown', { bubbles: true }));
    cancel.click();
    expect(document.querySelector('.wb-topic-sheet-backdrop')).toBeNull();

    // Android may send its own contextmenu for the press before our timer is due.
    row.dispatchEvent(new PointerEv('pointerdown', { bubbles: true, clientX: 100, clientY: 20 }));
    vi.advanceTimersByTime(450);
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const opened = document.querySelector('.wb-topic-sheet-backdrop .fh-sheet')!;
    vi.advanceTimersByTime(100);
    expect(document.querySelector('.wb-topic-sheet-backdrop .fh-sheet')).toBe(opened);
    document.dispatchEvent(new PointerEv('pointerup', { bubbles: true }));
    opened.querySelector<HTMLButtonElement>('[data-sheet-action="topics.star"]')!.click();
    expect(onStarTopic).toHaveBeenCalledTimes(1);

    view.dispose();
    h.cleanup();
  });

  it('collapses grouped plugin topics under one entry per iteration and expands to open each original session', async () => {
    const topics: Topic[] = [
      makeTopic({
        id: 'iter-mgr',
        title: 'Alpha · main agent',
        live: true,
        managed: {
          pluginId: 'iteration',
          key: 'iter:alpha:manager',
          role: 'work',
          group: 'iteration:alpha',
          groupRoot: true,
          createdAt: 1000,
          pluginActive: true,
        },
      }),
      makeTopic({
        id: 'iter-w1',
        title: 'Alpha · task 1',
        managed: {
          pluginId: 'iteration',
          key: 'iter:alpha:t1:work',
          role: 'work',
          group: 'iteration:alpha',
          createdAt: 2000,
          pluginActive: true,
        },
      }),
      makeTopic({
        id: 'iter-r1',
        title: 'Alpha · task 1 review',
        managed: {
          pluginId: 'iteration',
          key: 'iter:alpha:t1:review:1',
          role: 'work',
          group: 'iteration:alpha',
          createdAt: 3000,
          pluginActive: true,
        },
      }),
      makeTopic({
        id: 'nomgr-w1',
        title: 'Beta · task 1',
        managed: {
          pluginId: 'iteration',
          key: 'iter:beta:t1:work',
          role: 'work',
          group: 'iteration:beta',
          createdAt: 4000,
          pluginActive: true,
        },
      }),
      makeTopic({
        id: 'nomgr-w2',
        title: 'Beta · task 2',
        managed: {
          pluginId: 'iteration',
          key: 'iter:beta:t2:work',
          role: 'work',
          group: 'iteration:beta',
          createdAt: 5000,
          pluginActive: true,
        },
      }),
    ];
    const h = setupWorkbenchTopics(topics, '');
    const view = await h.mountView();
    const mount = view.element;

    // Collapsed by default: 1 top-level row per iteration
    const initialIds = Array.from(mount.querySelectorAll<HTMLElement>('.wb-topic-row')).map((el) =>
      el.getAttribute('data-topic'),
    );
    expect(initialIds).toEqual(['iter-mgr', 'nomgr-w1']);
    expect(mount.querySelector<HTMLElement>('[data-fold="iter-mgr"]')?.textContent?.trim()).toContain('2');
    expect(mount.querySelector<HTMLElement>('[data-fold="nomgr-w1"]')?.textContent?.trim()).toContain('1');

    // Expand both groups and open a child session by its original topic ID
    mount.querySelector<HTMLButtonElement>('[data-fold="iter-mgr"]')!.click();
    mount.querySelector<HTMLButtonElement>('[data-fold="nomgr-w1"]')!.click();
    const expandedIds = Array.from(mount.querySelectorAll<HTMLElement>('.wb-topic-row')).map((el) =>
      el.getAttribute('data-topic'),
    );
    expect(expandedIds).toEqual(['iter-mgr', 'iter-w1', 'iter-r1', 'nomgr-w1', 'nomgr-w2']);
    expect(mount.querySelector<HTMLElement>('[data-topic="iter-w1"]')?.classList.contains('sub')).toBe(true);
    expect(mount.querySelector<HTMLElement>('[data-topic="nomgr-w2"]')?.classList.contains('sub')).toBe(true);

    mount.querySelector<HTMLElement>('[data-topic="nomgr-w2"]')!.click();
    expect(h.openTopic).toHaveBeenCalledWith('nomgr-w2');

    view.dispose();
    h.cleanup();
  });

  it('lists plugin iterations in the Iterations section, and not those that are stopped', async () => {
    const pluginWithMain = makeTopic({
      id: 'plug-main',
      title: 'Plugin iter · main',
      live: true,
      managed: { pluginId: 'iteration', key: 'iter:p1:main', role: 'primary', group: 'iteration:p1', groupRoot: true, section: 'iterate', createdAt: 1000, pluginActive: true },
    });
    const pluginWithMainChild = makeTopic({
      id: 'plug-main-w1',
      title: 'Plugin iter · task 1',
      live: true,
      running: true,
      managed: { pluginId: 'iteration', key: 'iter:p1:t1', role: 'work', group: 'iteration:p1', section: 'iterate', createdAt: 1100, pluginActive: true },
    });
    const pluginNoMainPaused = makeTopic({
      id: 'plug-nomain',
      title: 'Checklist iter · task 1',
      live: false,
      stage: 'review',
      managed: { pluginId: 'iteration', key: 'iter:p2:t1', role: 'work', group: 'iteration:p2', section: 'iterate', createdAt: 2000, pluginActive: true, controlStatus: 'paused' },
    });
    const pluginNeedsAttention = makeTopic({
      id: 'plug-ask',
      title: 'Needs user · task 1',
      live: true,
      asking: true,
      stage: 'answer',
      managed: { pluginId: 'iteration', key: 'iter:p3:t1', role: 'work', group: 'iteration:p3', section: 'iterate', createdAt: 3000, pluginActive: true },
    });
    const otherPlugin = makeTopic({
      id: 'other-plug',
      title: 'Other plugin',
      live: true,
      running: true,
      managed: { pluginId: 'monitor', key: 'm:1', role: 'work', createdAt: 4000, pluginActive: true },
    });
    const ordinary = makeTopic({ id: 'ord-1', title: 'Regular chat', live: true });

    const topics = [
      pluginWithMain,
      pluginWithMainChild,
      pluginNoMainPaused,
      pluginNeedsAttention,
      otherPlugin,
      ordinary,
    ];
    const heads = (el: HTMLElement): (string | null)[] => Array.from(el.querySelectorAll('.wb-topics-grp'), (g) => g.textContent);
    const h = setupWorkbenchTopics(topics, '');
    const view = await h.mountView();
    expect(heads(view.element)).toEqual(['Needs your decision 1', 'Running 1', 'Idle', 'Iterations 1']);
    const ids = Array.from(view.element.querySelectorAll<HTMLElement>('.wb-topic-row'), (r) => r.dataset.topic);
    expect(ids).toEqual(['plug-ask', 'other-plug', 'ord-1', 'plug-main']);
    // Fold badge preserved on plugin iteration with main agent
    expect(view.element.querySelector<HTMLElement>('[data-fold="plug-main"]')?.textContent?.trim()).toContain('1');
    view.dispose();

    setLocale('zh-CN');
    const zh = h.registry.getView('topics')!.component();
    document.getElementById('mount')!.appendChild(zh.element);
    zh.init(undefined, makePanelInitCtx('topics'));
    expect(heads(zh.element)).toEqual(['等你拍板 1', '进行中 1', '空闲', '迭代 1']);
    zh.dispose();
    h.cleanup();
  });

  it('folds finished plugin iteration sessions into Finished (N) with role badges, pagination, and click-to-open without yanking out', async () => {
    setLocale('zh-CN');
    const now = Date.now();
    const primary = makeTopic({
      id: 'iter-main',
      title: 'Plugin Iter',
      lastAt: now - 10_000,
      live: true,
      managed: {
        pluginId: 'iteration',
        key: 'iter:i1:main',
        role: 'primary',
        group: 'iteration:i1',
        groupRoot: true,
        section: 'iterate',
        pluginActive: true,
        createdAt: 100,
      },
    });
    const activeWork = makeTopic({
      id: 'iter-active',
      title: 't26 Active work',
      lastAt: now - 5_000,
      live: true,
      running: true,
      managed: {
        pluginId: 'iteration',
        key: 'iter:i1:t26:work',
        role: 'work',
        group: 'iteration:i1',
        section: 'iterate',
        visibility: 'visible',
        pluginActive: true,
        createdAt: 200,
      },
    });
    const badges = ['work', 'review', 'manager', 'landing'] as const;
    const finishedTopics: Topic[] = Array.from({ length: 25 }, (_, idx) => {
      const n = idx + 1;
      const badge = badges[idx % badges.length]!;
      return makeTopic({
        id: `iter-fin-${n}`,
        title: `t${n} Session ${n}`,
        lastAt: now - (30 - n) * 60_000,
        live: false,
        managed: {
          pluginId: 'iteration',
          key: `iter:i1:t${n}:${badge}`,
          role: 'work',
          group: 'iteration:i1',
          section: 'iterate',
          visibility: 'collapsed',
          finished: {
            badge,
            title: `t${n} Task ${n}`,
            finishedAt: now - (30 - n) * 60_000,
          },
          pluginActive: true,
          createdAt: 200 + n,
        },
      });
    });

    // No-main-agent iteration where all sessions are finished
    const noMainFinished: Topic[] = [1, 2, 3].map((n) =>
      makeTopic({
        id: `nomain-fin-${n}`,
        title: `NoMain t${n}`,
        lastAt: now - n * 60_000,
        live: false,
        managed: {
          pluginId: 'iteration',
          key: `iter:i2:t${n}:work`,
          role: 'work',
          group: 'iteration:i2',
          section: 'iterate',
          visibility: 'collapsed',
          finished: { badge: 'work', title: `t${n} NoMain`, finishedAt: now - n * 60_000 },
          pluginActive: true,
          createdAt: 500 + n,
        },
      }),
    );

    const topics = [primary, activeWork, ...finishedTopics, ...noMainFinished];
    const h = setupWorkbenchTopics(topics, '');
    const view = await h.mountView();

    // Expand primary iteration
    view.element.querySelector<HTMLElement>('[data-fold="iter-main"]')?.click();
    // Active work session is shown as a normal topic row, finished toggle shows 已结束（25）
    expect(view.element.querySelector('[data-topic="iter-active"]')).not.toBeNull();
    const toggle = view.element.querySelector<HTMLButtonElement>('[data-managed-collapsed-toggle="iter-main"]');
    expect(toggle?.textContent?.trim()).toBe('已结束（25）');

    // Expand Finished (25) -> first page renders 20 rows + load more button
    toggle!.click();
    expect(view.element.querySelectorAll('[data-managed-finished-topic]').length).toBe(20);
    const moreBtn = view.element.querySelector<HTMLButtonElement>('[data-managed-collapsed-more="iter-main"]');
    expect(moreBtn).not.toBeNull();
    moreBtn!.click();
    const allFinishedRows = Array.from(view.element.querySelectorAll<HTMLButtonElement>('[data-managed-finished-topic]'));
    expect(allFinishedRows.length).toBe(25);
    // Verify role badges appear (干活 / 验收 / 主 Agent / 合入)
    const roleTexts = new Set(Array.from(view.element.querySelectorAll('.wb-finished-role'), (r) => r.textContent?.trim()));
    expect(roleTexts.has('干活')).toBe(true);
    expect(roleTexts.has('验收')).toBe(true);
    expect(roleTexts.has('主 Agent')).toBe(true);
    expect(roleTexts.has('合入')).toBe(true);

    // Clicking a finished row opens the original topic and keeps it inside Finished (does not jump out to active)
    const firstFinBtn = allFinishedRows[0]!;
    const firstFinId = firstFinBtn.getAttribute('data-managed-finished-topic')!;
    firstFinBtn.click();
    expect(h.openTopic).toHaveBeenCalledWith(firstFinId);
    expect(view.element.querySelector(`[data-topic="${firstFinId}"]`)).toBeNull();

    // An iteration without a main agent, all of it finished: on its page, no longer here.
    expect(view.element.querySelector('[data-topic^="nomain-fin-"]')).toBeNull();

    view.dispose();
    h.cleanup();
  });

  it('keeps an unread completed managerless iteration under Done to review with Finished (N) intact, and withdraws it after reading', async () => {
    setLocale('zh-CN');
    const now = Date.now();
    const nm1 = makeTopic({
      id: 'nm-done-1',
      title: '无主迭代 · t1',
      lastAt: now - 120_000,
      live: false,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:nm1:t1:work',
        role: 'work',
        group: 'iteration:nm1',
        section: 'iterate',
        visibility: 'collapsed',
        finished: { badge: 'work', title: 't1 第一步', finishedAt: now - 120_000 },
        status: { text: { default: 'Completed · 2/2', 'zh-CN': '已完成 · 2/2' } },
        pluginActive: true,
        createdAt: 100,
      },
    });
    const nm2 = makeTopic({
      id: 'nm-done-2',
      title: '无主迭代 · t2',
      lastAt: now - 60_000,
      live: false,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:nm1:t2:work',
        role: 'work',
        group: 'iteration:nm1',
        section: 'iterate',
        visibility: 'collapsed',
        finished: { badge: 'work', title: 't2 最后一步', finishedAt: now - 60_000 },
        pluginActive: true,
        createdAt: 200,
      },
    });
    const ordinary = makeTopic({ id: 'ord-idle', title: '普通对话', live: true, lastAt: now - 30_000 });

    const h = setupWorkbenchTopics([nm1, nm2, ordinary], '');
    const view = await h.mountView();

    const heads = Array.from(view.element.querySelectorAll('.wb-topics-grp'), (g) => g.textContent);
    expect(heads).toEqual(['做完待看 1', '空闲']);
    const rowIds = Array.from(view.element.querySelectorAll<HTMLElement>('.wb-topic-row'), (r) => r.dataset.topic);
    expect(rowIds).toEqual(['nm-done-1', 'ord-idle']);
    const anchorRow = view.element.querySelector<HTMLElement>('[data-topic="nm-done-1"]')!;
    expect(anchorRow.querySelector('.topic-dot')?.classList.contains('review')).toBe(true);
    expect(anchorRow.querySelector('.topic-managed-status')?.textContent?.trim()).toBe('已完成 · 2/2');

    // Unfolding reveals Finished (1) without flattening completed work rows into the top level
    view.element.querySelector<HTMLElement>('[data-fold="nm-done-1"]')?.click();
    expect(view.element.querySelector<HTMLButtonElement>('[data-managed-collapsed-toggle="nm-done-1"]')?.textContent?.trim()).toBe('已结束（1）');

    // Once marked read, the completed managerless iteration withdraws to the Iterations page
    h.setTopics([
      { ...nm1, stage: 'idle' },
      { ...nm2, stage: 'idle' },
      ordinary,
    ]);
    expect(Array.from(view.element.querySelectorAll<HTMLElement>('.wb-topic-row'), (r) => r.dataset.topic)).toEqual(['ord-idle']);
    expect(Array.from(view.element.querySelectorAll('.wb-topics-grp'), (g) => g.textContent)).toEqual(['空闲']);

    view.dispose();
    h.cleanup();
  });
});
