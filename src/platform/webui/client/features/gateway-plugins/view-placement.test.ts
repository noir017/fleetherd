// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { Emitter } from '../../base/event.js';
import { GATEWAY_PLUGIN_VIEW_EDITOR_KIND } from './types.js';
import {
  MAX_KEPT_PLUGIN_VIEWS,
  PluginViewPlacementController,
  pluginViewPanelId,
  resolvePluginViewPosition,
  type DockGroupLike,
  type LivePluginViewHostHandle,
  type PluginViewDockAdapter,
  type PluginViewPanelPosition,
  type PluginViewPanelRef,
  type PluginViewShellMode,
} from './view-placement.js';

interface FakePanel {
  id: string;
  group: string;
  componentName: string;
  focused: number;
  ref: PluginViewPanelRef;
}

function makeFakeDock(opts?: { mode?: PluginViewShellMode; solo?: boolean; width?: number }) {
  let mode: PluginViewShellMode = opts?.mode ?? 'desktop';
  const solo = opts?.solo ?? false;
  let width = opts?.width ?? 1200;
  let activeGroupId: string | undefined = 'main';
  let maximizedGroup: string | undefined;
  const groups = new Map<string, FakePanel[]>([['main', []]]);
  const panels = new Map<string, FakePanel>();
  const layoutEmitter = new Emitter<void>();
  let drawerClosed = 0;

  const makeRef = (panel: FakePanel): PluginViewPanelRef =>
    ({
      id: panel.id,
      get group() {
        return panel.group;
      },
      focus: () => {
        panel.focused += 1;
        activeGroupId = panel.group;
      },
      setTitle: vi.fn(),
      setDirty: vi.fn(),
      close: () => dock.removePanel(panel.id),
    }) as unknown as PluginViewPanelRef;

  const addRawPanel = (groupId: string, id: string, componentName: string): PluginViewPanelRef => {
    if (!groups.has(groupId)) groups.set(groupId, []);
    const panel: FakePanel = { id, group: groupId, componentName, focused: 0, ref: null as unknown as PluginViewPanelRef };
    panel.ref = makeRef(panel);
    groups.get(groupId)!.push(panel);
    panels.set(id, panel);
    activeGroupId = groupId;
    return panel.ref;
  };

  const dock: PluginViewDockAdapter & {
    addRawPanel: typeof addRawPanel;
    movePanelToGroup: (id: string, groupId: string) => void;
    setMode: (m: PluginViewShellMode) => void;
    setWidth: (w: number) => void;
    drawerClosedCount: () => number;
    lastOpenPosition: PluginViewPanelPosition | undefined;
  } = {
    lastOpenPosition: undefined,
    addRawPanel,
    movePanelToGroup: (id, groupId) => {
      const p = panels.get(id);
      if (!p) return;
      const oldList = groups.get(p.group);
      if (oldList) {
        const idx = oldList.indexOf(p);
        if (idx >= 0) oldList.splice(idx, 1);
      }
      if (!groups.has(groupId)) groups.set(groupId, []);
      p.group = groupId;
      groups.get(groupId)!.push(p);
    },
    setMode: (m) => {
      mode = m;
    },
    setWidth: (w) => {
      width = w;
    },
    drawerClosedCount: () => drawerClosed,
    getMode: () => mode,
    isSolo: () => solo,
    getEditorWidth: () => width,
    getActiveGroupId: () => activeGroupId,
    getActiveGroupPanel: () => {
      const list = activeGroupId ? groups.get(activeGroupId) : undefined;
      return list?.[list.length - 1]?.id;
    },
    getGroups: (): readonly DockGroupLike[] =>
      [...groups.entries()].map(([id, list]) => ({
        id,
        getPanels: () => list.map((p) => ({ id: p.id, componentName: p.componentName })),
        getPanel: (pid) => list.find((p) => p.id === pid)?.ref,
      })),
    getPanel: (id) => panels.get(id)?.ref,
    setActiveGroup: (g) => {
      activeGroupId = g;
    },
    removePanel: (id) => {
      const p = panels.get(id);
      if (!p) return;
      panels.delete(id);
      const list = groups.get(p.group);
      if (list) {
        const idx = list.indexOf(p);
        if (idx >= 0) list.splice(idx, 1);
      }
      if (maximizedGroup === p.group && (list?.length ?? 0) === 0) maximizedGroup = undefined;
      layoutEmitter.fire();
    },
    maximizeGroup: (g) => {
      maximizedGroup = g;
      layoutEmitter.fire();
    },
    exitMaximized: () => {
      maximizedGroup = undefined;
      layoutEmitter.fire();
    },
    getMaximizedGroup: () => maximizedGroup,
    closeMobileDrawers: () => {
      drawerClosed += 1;
    },
    openEditor: (kind, _input, o) => {
      dock.lastOpenPosition = o?.position;
      const id = o?.id ?? `auto:${panels.size}`;
      const open = panels.get(id);
      if (open) return open.ref;
      let targetGroup = activeGroupId ?? 'main';
      if (o?.position && 'direction' in o.position) {
        if (o.position.direction === 'within') {
          if ('referencePanel' in o.position && o.position.referencePanel) {
            const refPanel = panels.get(o.position.referencePanel);
            if (refPanel) targetGroup = refPanel.group;
          } else if ('group' in o.position && o.position.group) {
            targetGroup = o.position.group;
          }
        } else {
          targetGroup = `right-${groups.size}`;
        }
      }
      return addRawPanel(targetGroup, id, `editor:${kind}`);
    },
    onDidLayoutChange: layoutEmitter.event,
  };
  return dock;
}

describe('PluginViewPlacementController (R02)', () => {
  it('builds deterministic canonical panel IDs regardless of param key order', () => {
    const a = pluginViewPanelId({ plugin: 'demo', view: 'board', topic: 't1', params: { b: 2, a: 1 } });
    const b = pluginViewPanelId({ plugin: 'demo', view: 'board', topic: 't1', params: { a: 1, b: 2 } });
    expect(a).toBe(b);
    expect(pluginViewPanelId({ plugin: 'demo', view: 'board', topic: 't2', params: { a: 1, b: 2 } })).not.toBe(a);
  });

  it('splits right beside topic by default on wide desktop, reuses right group, and falls back when narrow/tablet/solo', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const ctrl = new PluginViewPlacementController(dock, document, window);

    // First regular view splits right beside the topic
    const ref1 = ctrl.openView({ plugin: 'demo', view: 'board' });
    expect(ref1).toBeDefined();
    expect(dock.lastOpenPosition).toEqual({ referencePanel: 'topic:main', direction: 'right' });
    expect(dock.getGroups()).toHaveLength(2);
    expect(ref1!.group).not.toBe('main');
    expect(ctrl.isFullscreen(ref1!.id)).toBe(false);

    // Opening the same view again focuses the existing panel without creating a duplicate
    const ref1Again = ctrl.openView({ plugin: 'demo', view: 'board' });
    expect(ref1Again?.id).toBe(ref1!.id);
    expect(dock.getGroups()).toHaveLength(2);

    // Second regular view reuses the existing right group instead of creating a third split
    const ref2 = ctrl.openView({ plugin: 'demo', view: 'logs' });
    expect(ref2).toBeDefined();
    expect(dock.lastOpenPosition).toEqual({ group: ref1!.group, direction: 'within' });
    expect(dock.getGroups()).toHaveLength(2);
    expect(ref2!.group).toBe(ref1!.group);

    // Explicit mode: 'right' follows the same split-right behavior
    const explicitRightDock = makeFakeDock({ mode: 'desktop', width: 1200 });
    explicitRightDock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(explicitRightDock, 'right')).toEqual({
      referencePanel: 'topic:main',
      direction: 'right',
    });

    // Narrow desktop, tablet, and solo fall back to opening within the active group
    const narrowDock = makeFakeDock({ mode: 'desktop', width: 500 });
    narrowDock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(narrowDock)).toEqual({ group: 'main', direction: 'within' });

    const tabletDock = makeFakeDock({ mode: 'tablet', width: 900 });
    tabletDock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(tabletDock)).toEqual({ group: 'main', direction: 'within' });

    const soloDock = makeFakeDock({ mode: 'desktop', solo: true, width: 1200 });
    soloDock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(soloDock)).toEqual({ group: 'main', direction: 'within' });

    ctrl.dispose();
  });

  it('opens mode: fullscreen in active group without splitting (with or without existing splits), reuses on reopen, and restores layout on exit/close', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const ctrl = new PluginViewPlacementController(dock, document, window);

    // 1. First open without existing split: stays in active group and maximizes it
    const detail = ctrl.openView({ plugin: 'iteration', view: 'iterations', key: 'detail:1', mode: 'fullscreen' })!;
    expect(dock.lastOpenPosition).toEqual({ group: 'main', direction: 'within' });
    expect(dock.getGroups()).toHaveLength(1);
    expect(detail.group).toBe('main');
    expect(ctrl.isFullscreen(detail.id)).toBe(true);
    expect(dock.getMaximizedGroup()).toBe('main');

    // Exiting fullscreen restores normal layout while keeping the tab
    expect(ctrl.exitFullscreen()).toBe(true);
    expect(ctrl.isFullscreen(detail.id)).toBe(false);
    expect(dock.getMaximizedGroup()).toBeUndefined();

    // Reopening the same already-open view reuses it (no duplicate) and maximizes again
    const reopened = ctrl.openView({ plugin: 'iteration', view: 'iterations', key: 'detail:1', mode: 'fullscreen' })!;
    expect(reopened.id).toBe(detail.id);
    expect(dock.getGroups()[0]!.getPanels().filter((p) => p.id === detail.id)).toHaveLength(1);
    expect(ctrl.isFullscreen(detail.id)).toBe(true);

    // Closing the fullscreen view exits maximized mode and restores the topic
    ctrl.closeView(detail.id);
    expect(dock.getPanel(detail.id)).toBeUndefined();
    expect(dock.getMaximizedGroup()).toBeUndefined();
    expect(dock.getPanel('topic:main')).toBeDefined();

    // 2. With an existing split layout: does not create a 3rd group, maximizes active group, restores split on close
    dock.addRawPanel('right-1', 'topic:side', 'editor:topic');
    dock.setActiveGroup('main');
    expect(dock.getGroups()).toHaveLength(2);

    const create = ctrl.openView({ plugin: 'iteration', view: 'iterations', key: 'create', mode: 'fullscreen' })!;
    expect(dock.getGroups()).toHaveLength(2);
    expect(create.group).toBe('main');
    expect(dock.getMaximizedGroup()).toBe('main');
    expect(ctrl.isFullscreen(create.id)).toBe(true);

    // Tab close via release() also exits maximized mode and preserves both split groups
    const host: LivePluginViewHostHandle = { setVisible() {}, detachToPark() {}, dispose() {} };
    ctrl.registerLiveHost(create.id, { plugin: 'iteration', view: 'iterations', key: 'create' }, host);
    dock.removePanel(create.id);
    ctrl.release(create.id, { plugin: 'iteration', view: 'iterations', key: 'create' }, host);
    expect(dock.getMaximizedGroup()).toBeUndefined();
    expect(dock.getGroups()).toHaveLength(2);
    expect(dock.getPanel('topic:main')).toBeDefined();
    expect(dock.getPanel('topic:side')).toBeDefined();

    ctrl.dispose();
  });

  it('opens mode: tab in active group without splitting or maximizing (with or without existing splits) and reuses open tabs', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const ctrl = new PluginViewPlacementController(dock, document, window);

    // 1. No split: adds a tab in the active group, no split, not maximized
    const detail = ctrl.openView({ plugin: 'iteration', view: 'iterations', key: 'iteration:1', mode: 'tab' })!;
    expect(dock.lastOpenPosition).toEqual({ group: 'main', direction: 'within' });
    expect(dock.getGroups()).toHaveLength(1);
    expect(detail.group).toBe('main');
    expect(dock.getMaximizedGroup()).toBeUndefined();
    expect(ctrl.isFullscreen(detail.id)).toBe(false);

    // Reopening the same key focuses the existing tab without duplicating or maximizing
    const reopened = ctrl.openView({ plugin: 'iteration', view: 'iterations', key: 'iteration:1', mode: 'tab' })!;
    expect(reopened.id).toBe(detail.id);
    expect(dock.getGroups()[0]!.getPanels().filter((p) => p.id === detail.id)).toHaveLength(1);
    expect(dock.getMaximizedGroup()).toBeUndefined();

    // 2. Existing split: opens in whichever group is active without adding a 3rd group or maximizing
    dock.addRawPanel('right-1', 'topic:side', 'editor:topic');
    dock.setActiveGroup('right-1');
    expect(dock.getGroups()).toHaveLength(2);

    const create = ctrl.openView({ plugin: 'iteration', view: 'iterations', key: 'create', mode: 'tab' })!;
    expect(dock.getGroups()).toHaveLength(2);
    expect(create.group).toBe('right-1');
    expect(dock.getMaximizedGroup()).toBeUndefined();

    dock.setActiveGroup('main');
    const decisions = ctrl.openView({ plugin: 'iteration', view: 'iterations', key: 'decisions', mode: 'tab' })!;
    expect(dock.getGroups()).toHaveLength(2);
    expect(decisions.group).toBe('main');
    expect(dock.getMaximizedGroup()).toBeUndefined();

    // Clicking an already-open tab in another split switches to it without duplicating
    const createAgain = ctrl.openView({ plugin: 'iteration', view: 'iterations', key: 'create', mode: 'tab' })!;
    expect(createAgain.id).toBe(create.id);
    expect(createAgain.group).toBe('right-1');
    expect(dock.getActiveGroupId()).toBe('right-1');
    expect(dock.getGroups()).toHaveLength(2);
    expect(dock.getMaximizedGroup()).toBeUndefined();

    ctrl.dispose();
  });

  it('supports explicit new-tab mode without creating an editor panel', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    const ctrl = new PluginViewPlacementController(dock, document, window);

    expect(ctrl.openView({ plugin: 'demo', view: 'board', mode: 'new-tab' })).toBeUndefined();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(dock.getGroups()).toHaveLength(1);
    expect(dock.getGroups()[0]?.getPanels()).toHaveLength(1);

    openSpy.mockRestore();
    ctrl.dispose();
  });

  it('toggles fullscreen and exits via exitFullscreen', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const ctrl = new PluginViewPlacementController(dock, document, window);

    const ref = ctrl.openView({ plugin: 'demo', view: 'board' })!;
    expect(ctrl.isFullscreen(ref.id)).toBe(false);
    expect(ctrl.toggleFullscreen(ref.id)).toBe(true);
    expect(ctrl.isFullscreen(ref.id)).toBe(true);
    expect(ctrl.exitFullscreen()).toBe(true);
    expect(ctrl.isFullscreen(ref.id)).toBe(false);

    ctrl.dispose();
  });

  it('parks topic-scoped live views on topic switch and restores them without disposing the host', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const ctrl = new PluginViewPlacementController(dock, document, window);

    const refA = ctrl.openView({ plugin: 'demo', view: 'board', topic: 'tA' })!;
    const visEvents: boolean[] = [];
    let parkedCount = 0;
    let disposedCount = 0;
    const hostA: LivePluginViewHostHandle = {
      setVisible: (v) => visEvents.push(v),
      detachToPark: () => {
        parkedCount += 1;
      },
      dispose: () => {
        disposedCount += 1;
      },
    };
    ctrl.registerLiveHost(refA.id, { plugin: 'demo', view: 'board', topic: 'tA' }, hostA);

    // Switch to topic B -> panel A is parked (not disposed), host receives visibility: false
    ctrl.syncActiveTopic('tB');
    expect(parkedCount).toBe(1);
    expect(disposedCount).toBe(0);
    expect(visEvents).toEqual([false]);
    expect(dock.getPanel(refA.id)).toBeUndefined();

    // Switch back to topic A -> panel A reopens and takeParkedHost hands back the exact same live host
    ctrl.syncActiveTopic('tA');
    expect(dock.getPanel(refA.id)).toBeDefined();
    expect(ctrl.adoptParkedHost(refA.id)).toBe(hostA);
    expect(disposedCount).toBe(0);

    ctrl.dispose();
  });

  it('keeps a closed page view mounted and gives it back when it is opened again; the oldest past the cap is ended', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    const ctrl = new PluginViewPlacementController(dock, document, window);
    const made: Array<{ id: string; disposed: number; parked: number }> = [];
    const hostFor = (id: string): LivePluginViewHostHandle => {
      const rec = { id, disposed: 0, parked: 0 };
      made.push(rec);
      return { setVisible: () => {}, detachToPark: () => (rec.parked += 1), dispose: () => (rec.disposed += 1) };
    };
    const first = ctrl.openView({ plugin: 'demo', view: 'board', params: { iterationId: 'a' } })!;
    const firstHost = hostFor('a');
    ctrl.registerLiveHost(first.id, { plugin: 'demo', view: 'board', params: { iterationId: 'a' } }, firstHost);
    ctrl.release(first.id, { plugin: 'demo', view: 'board', params: { iterationId: 'a' } }, firstHost);
    expect(made[0]).toMatchObject({ parked: 1, disposed: 0 });
    expect(ctrl.keptCount()).toBe(1);
    expect(ctrl.adoptParkedHost(first.id)).toBe(firstHost);
    expect(ctrl.keptCount()).toBe(0);

    for (let i = 0; i <= MAX_KEPT_PLUGIN_VIEWS; i += 1) {
      const input = { plugin: 'demo', view: 'board', params: { iterationId: `x${i}` } };
      ctrl.release(pluginViewPanelId(input), input, hostFor(`x${i}`));
    }
    expect(ctrl.keptCount()).toBe(MAX_KEPT_PLUGIN_VIEWS);
    expect(made.find((m) => m.id === 'x0')?.disposed).toBe(1);
    expect(made.find((m) => m.id === `x${MAX_KEPT_PLUGIN_VIEWS}`)?.disposed).toBe(0);
    ctrl.dispose();
    expect(made.every((m) => m.id === 'a' || m.disposed === 1)).toBe(true);
  });

  it('names a panel by its key, and opening that key again with other params hands them to the open one', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    const opened = vi.spyOn(dock, 'openEditor');
    const ctrl = new PluginViewPlacementController(dock, document, window);
    const ref = ctrl.openView({ plugin: 'demo', view: 'board', key: 'detail:a', params: { iterationId: 'a' } })!;
    expect(ref.id).toBe('gateway-plugin-view:demo:board:k=detail:a');
    ctrl.registerLiveHost(ref.id, { plugin: 'demo', view: 'board', key: 'detail:a', params: { iterationId: 'a' } }, {
      setVisible() {},
      detachToPark() {},
      dispose() {},
    });
    ctrl.openView({ plugin: 'demo', view: 'board', key: 'detail:a', params: { iterationId: 'a' } });
    expect(opened).toHaveBeenCalledTimes(1);
    ctrl.openView({ plugin: 'demo', view: 'board', key: 'detail:a', params: { iterationId: 'a', tab: 'plan' } });
    expect(opened).toHaveBeenCalledTimes(2);
    expect(opened.mock.calls[1]?.[1]).toMatchObject({ params: { iterationId: 'a', tab: 'plan' } });
    expect(opened.mock.calls[1]?.[2]).toMatchObject({ id: ref.id });
    expect(dock.getGroups()[0]?.getPanels().filter((p) => p.componentName === 'editor:gateway-plugin-view')).toHaveLength(1);
    ctrl.dispose();
  });

  it('shows a side view in its side bar, and on a phone going back from a page opened there shows the side view again', () => {
    const dock = makeFakeDock({ mode: 'mobile', width: 390 });
    const revealed: string[] = [];
    dock.revealView = (id: string) => {
      revealed.push(id);
      return true;
    };
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const ctrl = new PluginViewPlacementController(dock, document, window, {
      placeOf: (plugin, view) => (plugin === 'demo' && view === 'list' ? 'side' : 'page'),
    });
    expect(ctrl.openView({ plugin: 'demo', view: 'list' })).toBeUndefined();
    expect(revealed).toEqual(['gw-plugin-view:demo:list']);
    const ref = ctrl.openView({ plugin: 'demo', view: 'board', params: { iterationId: 'a' }, fromSide: 'list' })!;
    ctrl.closeView(ref.id);
    expect(revealed).toEqual(['gw-plugin-view:demo:list', 'gw-plugin-view:demo:list']);
    const tabRef = ctrl.openView({
      plugin: 'demo',
      view: 'board',
      params: { iterationId: 'b' },
      mode: 'tab',
      fromSide: 'list',
    })!;
    ctrl.closeView(tabRef.id);
    expect(revealed).toEqual(['gw-plugin-view:demo:list', 'gw-plugin-view:demo:list', 'gw-plugin-view:demo:list']);
    ctrl.dispose();
  });

  it('closes view on mobile Back and restores previous panel focus', () => {
    const dock = makeFakeDock({ mode: 'mobile', width: 390 });
    const topicRef = dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const focusSpy = vi.spyOn(topicRef, 'focus');
    const ctrl = new PluginViewPlacementController(dock, document, window);

    const ref = ctrl.openView({ plugin: 'demo', view: 'board' })!;
    expect(dock.getPanel(ref.id)).toBeDefined();
    expect(GATEWAY_PLUGIN_VIEW_EDITOR_KIND).toBe('gateway-plugin-view');

    ctrl.closeView(ref.id);
    expect(dock.getPanel(ref.id)).toBeUndefined();
    expect(focusSpy).toHaveBeenCalled();

    ctrl.dispose();
  });
});
