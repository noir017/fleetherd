// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { Emitter } from '../../base/event.js';
import { GATEWAY_PLUGIN_VIEW_EDITOR_KIND } from './types.js';
import {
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
    setMode: (m: PluginViewShellMode) => void;
    setWidth: (w: number) => void;
    drawerClosedCount: () => number;
    lastOpenPosition: PluginViewPanelPosition | undefined;
  } = {
    lastOpenPosition: undefined,
    addRawPanel,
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

  it('places right beside chat on desktop, reuses existing right group, and deduplicates existing view', () => {
    const dock = makeFakeDock({ mode: 'desktop', width: 1200 });
    dock.addRawPanel('main', 'topic:main', 'editor:topic');
    const ctrl = new PluginViewPlacementController(dock, document, window);

    // First view splits right of main chat group
    const ref1 = ctrl.openView({ plugin: 'demo', view: 'board', topic: 't1' });
    expect(ref1).toBeDefined();
    expect(dock.lastOpenPosition).toEqual({ referencePanel: 'topic:main', direction: 'right' });

    // Opening same (plugin, view, topic) focuses existing panel without creating a duplicate
    const ref1Again = ctrl.openView({ plugin: 'demo', view: 'board', topic: 't1' });
    expect(ref1Again?.id).toBe(ref1!.id);
    expect(dock.getGroups()).toHaveLength(2);

    // Second different view reuses the existing right group instead of creating a third split
    const ref2 = ctrl.openView({ plugin: 'demo', view: 'logs', topic: 't1' });
    expect(ref2).toBeDefined();
    expect(dock.getGroups()).toHaveLength(2);
    expect(ref2!.group).toBe(ref1!.group);

    // Narrow width falls back to within active group instead of splitting
    const narrowDock = makeFakeDock({ mode: 'desktop', width: 500 });
    narrowDock.addRawPanel('main', 'topic:main', 'editor:topic');
    expect(resolvePluginViewPosition(narrowDock)).toEqual({ group: 'main', direction: 'within' });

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
