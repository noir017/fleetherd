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

  it('opens page views in the active group on desktop without splitting, and keeps user-dragged splits on reopen', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const ctrl = new PluginViewPlacementController(dock, document, window, {
      placeOf: (_plugin, view) => (view === 'inspector' ? 'topic' : 'page'),
    });

    // Page view opens as a tab in the active group beside the topic tab, without creating a split column
    const ref1 = ctrl.openView({ plugin: 'demo', view: 'board', key: 'iter:1' });
    expect(ref1).toBeDefined();
    expect(dock.lastOpenPosition).toEqual({ group: 'main', direction: 'within' });
    expect(dock.getGroups()).toHaveLength(1);
    expect(ref1!.group).toBe('main');

    // Opening the same key focuses the existing panel without creating a duplicate
    const ref1Again = ctrl.openView({ plugin: 'demo', view: 'board', key: 'iter:1' });
    expect(ref1Again?.id).toBe(ref1!.id);
    expect(dock.getGroups()).toHaveLength(1);

    // Second page view also opens in the active group without splitting
    const ref2 = ctrl.openView({ plugin: 'demo', view: 'logs', key: 'iter:2' });
    expect(ref2).toBeDefined();
    expect(dock.getGroups()).toHaveLength(1);
    expect(ref2!.group).toBe('main');

    // If the user drags a page view into a split group, reopening brings it forward in that group
    dock.movePanelToGroup(ref1!.id, 'user-right');
    dock.setActiveGroup('main');
    const ref1Reopened = ctrl.openView({ plugin: 'demo', view: 'board', key: 'iter:1' });
    expect(ref1Reopened?.id).toBe(ref1!.id);
    expect(ref1Reopened?.group).toBe('user-right');
    expect(dock.getActiveGroupId()).toBe('user-right');

    // Topic-attached views still split right beside chat on wide desktop, and fall back when narrow
    const topicDock = makeFakeDock({ mode: 'desktop', width: 1200 });
    topicDock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(topicDock)).toEqual({ group: 'main', direction: 'within' });
    expect(resolvePluginViewPosition(topicDock, { place: 'topic' })).toEqual({
      referencePanel: 'topic:main',
      direction: 'right',
    });
    const topicCtrl = new PluginViewPlacementController(topicDock, document, window, {
      placeOf: (_plugin, view) => (view === 'inspector' ? 'topic' : 'page'),
    });
    const insp = topicCtrl.openView({ plugin: 'demo', view: 'inspector', topic: 't1' });
    expect(insp).toBeDefined();
    expect(topicDock.getGroups()).toHaveLength(2);
    topicCtrl.dispose();

    const narrowDock = makeFakeDock({ mode: 'desktop', width: 500 });
    narrowDock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(narrowDock, { place: 'topic' })).toEqual({
      group: 'main',
      direction: 'within',
    });

    ctrl.dispose();
  });

  it('supports explicit fullscreen and new-tab modes without splitting', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    const ctrl = new PluginViewPlacementController(dock, document, window);

    // new-tab delegates to window.open without creating an editor panel
    expect(ctrl.openView({ plugin: 'demo', view: 'board', mode: 'new-tab' })).toBeUndefined();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(dock.getGroups()).toHaveLength(1);
    expect(dock.getGroups()[0]?.getPanels()).toHaveLength(1);

    // fullscreen opens in active group and maximizes it
    const ref = ctrl.openView({ plugin: 'demo', view: 'board', mode: 'fullscreen' })!;
    expect(dock.getGroups()).toHaveLength(1);
    expect(ref.group).toBe('main');
    expect(ctrl.isFullscreen(ref.id)).toBe(true);
    expect(ctrl.exitFullscreen()).toBe(true);
    expect(ctrl.isFullscreen(ref.id)).toBe(false);

    openSpy.mockRestore();
    ctrl.dispose();
  });

  it('preserves existing group count for explicit right mode on desktop and falls back on tablet/solo', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(dock, { mode: 'right' })).toEqual({
      referencePanel: 'topic:main',
      direction: 'right',
    });
    const tabletDock = makeFakeDock({ mode: 'tablet', width: 900 });
    tabletDock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(tabletDock, { mode: 'right' })).toEqual({
      group: 'main',
      direction: 'within',
    });
    const soloDock = makeFakeDock({ mode: 'desktop', solo: true, width: 1200 });
    soloDock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(soloDock, { mode: 'right' })).toEqual({
      group: 'main',
      direction: 'within',
    });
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
