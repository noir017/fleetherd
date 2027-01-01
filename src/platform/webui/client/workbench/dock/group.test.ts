// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { openConfirmDialog } from '../../components/dialog/index.js';
import { setLocale } from '../../i18n/index.js';
import type { PanelComponent, PanelInitContext } from '../contracts.js';
import { GridView } from './gridview.js';
import { EditorGroup, type EditorGroupHeaderActions, pickAdjacentTabId, reorderList } from './group.js';

function createStubComponent(label: string) {
  const element = document.createElement('div');
  element.className = `stub-${label}`;
  const init = vi.fn((_params: unknown, _ctx: PanelInitContext) => {});
  const update = vi.fn((_params: unknown) => {});
  const focus = vi.fn();
  const dispose = vi.fn();
  const component: PanelComponent = { element, init, update, focus, dispose };
  return { component, element, init, update, focus, dispose };
}

describe('workbench/dock/group (EditorGroup)', () => {
  it('switches between single-tab v3 titlebar and multi-tab strip with inline SVG close icons', () => {
    const group = new EditorGroup({ id: 'g1', doc: document });
    const c1 = createStubComponent('chat');
    const c2 = createStubComponent('diff');

    expect(group.headerElement.classList.contains('wb-single-tab')).toBe(true);

    const p1 = group.addPanel({
      id: 'chat-1',
      componentName: 'chat',
      component: c1.component,
      title: 'Topic A',
      params: { topic: 'a' },
    });

    expect(c1.init).toHaveBeenCalledTimes(1);
    expect(group.headerElement.classList.contains('wb-single-tab')).toBe(true);
    expect(group.headerElement.classList.contains('wb-multi-tab')).toBe(false);
    expect(group.headerElement.querySelector('.wb-group-title')?.textContent).toBe('Topic A');

    const p2 = group.addPanel({
      id: 'diff-1',
      componentName: 'diff',
      component: c2.component,
      title: 'main.ts',
    });

    expect(group.headerElement.classList.contains('wb-multi-tab')).toBe(true);
    expect(group.headerElement.classList.contains('wb-single-tab')).toBe(false);
    const tabs = group.headerElement.querySelectorAll('.wb-tab');
    expect(tabs.length).toBe(2);
    expect(tabs[1]!.classList.contains('is-active')).toBe(true);
    expect(tabs[1]!.querySelector('.wb-tab-close svg')).not.toBeNull();
    expect(c1.element.hidden).toBe(true);
    expect(c2.element.hidden).toBe(false);

    p2.setTitle('src/main.ts');
    p2.setBadge(4);
    expect(group.headerElement.textContent).toContain('src/main.ts');
    expect(group.headerElement.querySelector('.wb-badge')?.textContent).toBe('4');

    p2.close();
    expect(c2.dispose).toHaveBeenCalledTimes(1);
    expect(group.activePanelId).toBe('chat-1');
    expect(group.headerElement.classList.contains('wb-single-tab')).toBe(true);
    expect(c1.element.hidden).toBe(false);

    expect(p1.group).toBe('g1');
    group.dispose();
    expect(c1.dispose).toHaveBeenCalledTimes(1);
  });

  it('draws the new title of the active panel opened again with other input', () => {
    const group = new EditorGroup({ id: 'g1', doc: document });
    const c1 = createStubComponent('chat');
    const ref = group.addPanel({ id: 'chat-1', componentName: 'chat', component: c1.component, title: 'Topic A' });
    // What the component does on update: its own title, the same one — which must not hide the change.
    c1.update.mockImplementation(() => ref.setTitle('Untitled'));
    group.addPanel({ id: 'chat-1', componentName: 'chat', component: c1.component, title: 'Untitled', params: { topic: '' } });
    expect(group.headerElement.textContent).toContain('Untitled');
    expect(group.headerElement.textContent).not.toContain('Topic A');

    group.addPanel({ id: 'diff-1', componentName: 'diff', component: createStubComponent('diff').component, title: 'main.ts' });
    group.addPanel({ id: 'diff-1', componentName: 'diff', component: createStubComponent('diff').component, title: 'other.ts' });
    expect(group.headerElement.querySelector('[data-panel-id="diff-1"]')?.textContent).toContain('other.ts');
    group.dispose();
  });

  it('tracks dirty dots, reorders tabs, and activates adjacent tab when closing active tab', () => {
    expect(reorderList(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(pickAdjacentTabId(['a', 'c'], 1)).toBe('c');
    expect(pickAdjacentTabId(['a', 'b'], 2)).toBe('b');
    expect(pickAdjacentTabId([], 0)).toBeUndefined();

    const dragStarts: Array<{ panelId: string; index: number }> = [];
    const group = new EditorGroup({
      id: 'g1',
      doc: document,
      onTabPointerDown: (info) => dragStarts.push({ panelId: info.panelId, index: info.index }),
    });

    const a = createStubComponent('a');
    const b = createStubComponent('b');
    const c = createStubComponent('c');
    group.addPanel({ id: 'pA', componentName: 'file', component: a.component, title: 'A.ts' });
    group.addPanel({ id: 'pB', componentName: 'file', component: b.component, title: 'B.ts' });
    group.addPanel({ id: 'pC', componentName: 'file', component: c.component, title: 'C.ts' });

    group.setDirty('pB', true);
    expect(group.isDirty('pB')).toBe(true);
    const bTab = group.headerElement.querySelector('[data-panel-id="pB"]')!;
    expect(bTab.classList.contains('is-dirty')).toBe(true);
    expect(bTab.querySelector('.wb-tab-dirty')).not.toBeNull();

    bTab.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true }));
    expect(dragStarts).toEqual([{ panelId: 'pB', index: 1 }]);

    const reorderEvents: Array<{ fromIndex: number; toIndex: number; panelId: string }> = [];
    group.onDidReorderTab((ev) => reorderEvents.push(ev));
    expect(group.reorderTab(2, 0)).toBe(true);
    expect(group.getPanelIds()).toEqual(['pC', 'pA', 'pB']);
    expect(reorderEvents).toEqual([{ fromIndex: 2, toIndex: 0, panelId: 'pC' }]);
    expect(group.reorderTab(-1, 0)).toBe(false);

    // Active is pC at index 0; closing it activates adjacent pA.
    group.setActivePanel('pC');
    const closeBtn = group.headerElement.querySelector('[data-panel-id="pC"] .wb-tab-close')!;
    closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(c.dispose).toHaveBeenCalledTimes(1);
    expect(group.activePanelId).toBe('pA');

    // Middle click closes pB.
    const bTabAfter = group.headerElement.querySelector('[data-panel-id="pB"]')!;
    bTabAfter.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }));
    expect(b.dispose).toHaveBeenCalledTimes(1);
    expect(group.getPanelIds()).toEqual(['pA']);
    expect(group.headerElement.classList.contains('wb-single-tab')).toBe(true);

    group.dispose();
    expect(a.dispose).toHaveBeenCalledTimes(1);
  });

  it('proxies PanelRef focus/visibility/dimensions, supports detach/attach, and cleans up on dispose', () => {
    const g1 = new EditorGroup({ id: 'g1', doc: document });
    const g2 = new EditorGroup({ id: 'g2', doc: document });
    const c1 = createStubComponent('one');
    const c2 = createStubComponent('two');

    const p1 = g1.addPanel({ id: 'p1', componentName: 'ed', component: c1.component, title: 'One' });
    const p2 = g1.addPanel({ id: 'p2', componentName: 'ed', component: c2.component, title: 'Two' });

    const visLog: boolean[] = [];
    const dimLog: Array<{ width: number; height: number }> = [];
    p1.onDidVisibilityChange((v) => visLog.push(v));
    p1.onDidDimensionsChange((d) => dimLog.push(d));

    g1.layout(640, 480);
    p1.focus();
    expect(c1.focus).toHaveBeenCalledTimes(1);
    expect(visLog).toEqual([true]);
    expect(dimLog).toEqual([{ width: 640, height: 480 }]);

    g1.setActive(true);
    expect(g1.isActive).toBe(true);
    expect(g1.element.classList.contains('is-active')).toBe(true);

    const detached = g1.detachPanel('p1')!;
    expect(c1.dispose).not.toHaveBeenCalled();
    expect(visLog).toEqual([true, false]);

    g2.layout(320, 480);
    g2.attachPanel(detached);
    expect(p1.group).toBe('g2');
    expect(visLog).toEqual([true, false, true]);
    expect(dimLog.at(-1)).toEqual({ width: 320, height: 480 });

    const emptyEvents: number[] = [];
    g1.onDidEmpty(() => emptyEvents.push(1));
    p2.close();
    expect(emptyEvents).toEqual([1]);

    g1.dispose();
    g2.dispose();
    expect(c1.dispose).toHaveBeenCalledTimes(1);
    expect(c2.dispose).toHaveBeenCalledTimes(1);
  });

  it('switches active tab and visible content on click and keyboard arrow navigation', () => {
    const group = new EditorGroup({ id: 'g1', doc: document, alwaysShowTabs: true });
    document.body.appendChild(group.element);
    const c1 = createStubComponent('topic');
    const c2 = createStubComponent('file');
    const c3 = createStubComponent('diff');

    group.addPanel({ id: 'topic:active', componentName: 'editor:topic', component: c1.component, title: 'Topic' });
    group.addPanel({ id: 'editor:file:1', componentName: 'editor:file', component: c2.component, title: 'app.ts' });
    group.addPanel({ id: 'editor:diff:2', componentName: 'editor:diff', component: c3.component, title: 'diff' });

    expect(group.activePanelId).toBe('editor:diff:2');
    expect(c1.element.hidden).toBe(true);
    expect(c2.element.hidden).toBe(true);
    expect(c3.element.hidden).toBe(false);

    // Clicking an earlier tab activates it and swaps visible content.
    const firstTab = group.headerElement.querySelector<HTMLButtonElement>('[data-panel-id="topic:active"]')!;
    firstTab.click();
    expect(group.activePanelId).toBe('topic:active');
    expect(c1.element.hidden).toBe(false);
    expect(c2.element.hidden).toBe(true);
    expect(c3.element.hidden).toBe(true);
    expect(
      group.headerElement.querySelector('[data-panel-id="topic:active"]')?.getAttribute('aria-selected'),
    ).toBe('true');

    // ArrowRight moves to the next tab and retains keyboard focus on the live tab button.
    const liveFirst = group.headerElement.querySelector<HTMLButtonElement>('[data-panel-id="topic:active"]')!;
    liveFirst.focus();
    liveFirst.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(group.activePanelId).toBe('editor:file:1');
    expect(c1.element.hidden).toBe(true);
    expect(c2.element.hidden).toBe(false);
    const liveSecond = group.headerElement.querySelector<HTMLButtonElement>('[data-panel-id="editor:file:1"]')!;
    expect(document.activeElement).toBe(liveSecond);

    // ArrowLeft moves back to the first tab.
    liveSecond.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(group.activePanelId).toBe('topic:active');
    expect(c1.element.hidden).toBe(false);
    expect(c2.element.hidden).toBe(true);

    group.dispose();
  });

  it('keeps the tab strip scrolled across header rebuilds and reveals a newly active tab once', () => {
    // jsdom lays nothing out: a 100px strip holding 80px tabs side by side, shifted by its scrollLeft.
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const strip = this.closest<HTMLElement>('.wb-tab-strip');
      if (this === strip) return { left: 0, right: 100 } as DOMRect;
      const index = Number((this as HTMLElement).dataset.tabIndex ?? 0);
      const left = index * 80 - (strip?.scrollLeft ?? 0);
      return { left, right: left + 80 } as DOMRect;
    });
    const group = new EditorGroup({ id: 'g1', doc: document });
    document.body.appendChild(group.element);
    const strip = () => group.headerElement.querySelector<HTMLElement>('.wb-tab-strip')!;
    try {
      for (const id of ['a', 'b', 'c']) {
        group.addPanel({ id, componentName: 'editor:file', component: createStubComponent(id).component, title: id });
      }
      // The tab just opened lies past the strip's right edge.
      expect(strip().scrollLeft).toBe(140);

      // A badge rebuilds the strip; where the person scrolled it stays, the active tab is not pulled back.
      strip().scrollLeft = 0;
      group.setBadge('c', 1);
      expect(strip().scrollLeft).toBe(0);
      strip().scrollLeft = 30;
      group.setBadge('c', 2);
      expect(strip().scrollLeft).toBe(30);

      // Switching to a tab cut off on the left brings its start into view.
      group.setActivePanel('a');
      expect(strip().scrollLeft).toBe(0);

      // A new width (a window narrowed, a phone turned) can cut the active tab off again; a new height cannot.
      group.setActivePanel('c');
      group.layout(400, 300);
      strip().scrollLeft = 0;
      group.layout(400, 200);
      expect(strip().scrollLeft).toBe(0);
      group.layout(300, 200);
      expect(strip().scrollLeft).toBe(140);

      // A phone's drawer lays the editor out at width 0 and back: the width never changed.
      strip().scrollLeft = 0;
      group.layout(0, 200);
      group.layout(300, 200);
      expect(strip().scrollLeft).toBe(0);
    } finally {
      group.dispose();
      group.element.remove();
      width.mockRestore();
      rect.mockRestore();
    }
  });

  it('does not measure the tab strip when there is only one tab', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(0);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 0 } as DOMRect);
    const group = new EditorGroup({ id: 'g1', doc: document, alwaysShowTabs: true });
    document.body.appendChild(group.element);
    try {
      group.addPanel({ id: 'topic:active', componentName: 'editor:topic', component: createStubComponent('t').component, title: 'Topic' });
      width.mockClear();
      rect.mockClear();
      group.layout(390, 844);
      group.refreshHeader();
      expect(width).not.toHaveBeenCalled();
      expect(rect).not.toHaveBeenCalled();
    } finally {
      group.dispose();
      group.element.remove();
      width.mockRestore();
      rect.mockRestore();
    }
  });

  it("shows the active panel's actions after the tabs, before what the workbench adds, and runs the newest one", () => {
    const group = new EditorGroup({
      id: 'g1',
      doc: document,
      alwaysShowTabs: true,
      renderHeaderEnd: (end) => {
        const toggle = document.createElement('button');
        toggle.className = 'wb-group-bar-toggle';
        end.appendChild(toggle);
      },
    });
    const chat = group.addPanel({ id: 'chat', componentName: 'topic', component: createStubComponent('chat').component, title: 'A' });
    const first = vi.fn();
    const second = vi.fn();
    chat.setActions?.([{ id: 'terminal', title: 'Terminal', icon: '<svg></svg>', active: false, run: first }]);

    const end = (): HTMLElement => group.headerElement.querySelector<HTMLElement>('.wb-group-end')!;
    const action = (): HTMLButtonElement | null => group.headerElement.querySelector('.wb-group-action[data-action-id="terminal"]');
    expect(end().previousElementSibling?.classList.contains('wb-tab-strip')).toBe(true);
    expect(Array.from(end().children).map((el) => el.className)).toEqual(['wb-group-actions', 'wb-group-bar-toggle']);
    expect(action()?.getAttribute('aria-label')).toBe('Terminal');
    expect(action()?.getAttribute('aria-pressed')).toBe('false');

    // The same buttons with a new closure (the editor moved to another topic): the click reaches the new one.
    chat.setActions?.([{ id: 'terminal', title: 'Terminal', icon: '<svg></svg>', active: false, run: second }]);
    action()!.click();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    chat.setActions?.([{ id: 'terminal', title: 'Terminal', icon: '<svg></svg>', active: true, run: second }]);
    expect(action()?.classList.contains('is-active')).toBe(true);
    expect(action()?.getAttribute('aria-pressed')).toBe('true');

    // Another tab in front: its own (none) show, not the topic's.
    group.addPanel({ id: 'file', componentName: 'file', component: createStubComponent('file').component, title: 'a.ts' });
    expect(action()).toBeNull();
    group.setActivePanel('chat');
    expect(action()).not.toBeNull();
    group.dispose();
  });

  it('keeps the tab bar, and the phone menu at its start, once the last tab is closed', () => {
    const group = new EditorGroup({ id: 'g1', doc: document, alwaysShowTabs: true });
    group.addPanel({ id: 'chat', componentName: 'topic', component: createStubComponent('chat').component, title: 'A' });
    group.removePanel('chat');
    expect(group.isEmpty).toBe(true);
    expect(group.headerElement.classList.contains('wb-tab-bar')).toBe(true);
    expect(group.headerElement.querySelector('.wb-group-mobile-menu')).not.toBeNull();
    group.dispose();
  });
});

describe('closing a tab that holds something unsaved', () => {
  let group: EditorGroup;
  afterEach(() => {
    group.dispose();
    setLocale('en');
    document.body.innerHTML = '';
  });

  /** Three tabs, the last in front; `dirty` ones hold a text and ask about it. */
  function openTabs(...dirty: string[]) {
    group = new EditorGroup({ id: 'g1', doc: document, alwaysShowTabs: true });
    document.body.append(group.element);
    const panels = new Map(
      ['a', 'b', 'c'].map((id) => {
        const stub = createStubComponent(id);
        const text = document.createElement('textarea');
        text.value = `typed in ${id}`;
        stub.element.append(text);
        const unsaved = vi.fn(() => (dirty.includes(id) ? `Discard ${id}?` : null));
        group.addPanel({ id, componentName: 'file', component: { ...stub.component, unsaved }, title: id });
        return [id, { ...stub, text, unsaved }] as const;
      }),
    );
    return (id: string) => panels.get(id)!;
  }
  const tab = (id: string) => group.headerElement.querySelector<HTMLElement>(`[data-panel-id="${id}"]`)!;
  const WAYS = [
    ['the ×', (id: string) => tab(id).querySelector('.wb-tab-close')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))],
    ['the middle button', (id: string) => tab(id).dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))],
    ['requestClose', (id: string) => group.getPanel(id)!.requestClose!()],
  ] as const;
  const [, press] = WAYS[0];
  const dialogs = () => [...document.querySelectorAll<HTMLElement>('.fh-dialog')];
  const answer = async (action: 'confirm' | 'cancel') => {
    document.querySelector<HTMLElement>(`[data-dialog-action="${action}"]`)!.click();
    await Promise.resolve();
    await Promise.resolve();
  };

  it.each(WAYS)('asks first on %s: Cancel leaves it as it was, Discard closes that one alone', async (_way, close) => {
    const panel = openTabs('a');
    close('a');
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]!.textContent).toContain('Discard a?');
    expect(group.getPanelIds()).toEqual(['a', 'b', 'c']);
    await answer('cancel');
    expect(dialogs()).toHaveLength(0);
    expect(group.getPanelIds()).toEqual(['a', 'b', 'c']);
    expect(panel('a').dispose).not.toHaveBeenCalled();
    expect(panel('a').text.value).toBe('typed in a');

    close('a');
    await answer('confirm');
    expect(group.getPanelIds()).toEqual(['b', 'c']);
    expect(panel('a').dispose).toHaveBeenCalledTimes(1);
    // It was a tab behind: the one in front neither moved nor was asked.
    expect(group.activePanelId).toBe('c');
    expect(panel('c').unsaved).not.toHaveBeenCalled();
  });

  it.each(WAYS)('closes at once on %s when nothing is unsaved, and a panel that never says', (_way, close) => {
    openTabs('a');
    group.addPanel({ id: 'chat', componentName: 'topic', component: createStubComponent('chat').component, title: 'chat' });
    close('b');
    close('chat');
    expect(group.getPanelIds()).toEqual(['a', 'c']);
    expect(dialogs()).toHaveLength(0);
  });

  it('asks on Escape as on Cancel, and in the language of the page', async () => {
    openTabs('a');
    setLocale('zh-CN');
    press('a');
    expect(dialogs()[0]!.querySelector('.fh-dialog-title')!.textContent).toBe('关闭标签');
    expect(dialogs()[0]!.querySelector('[data-dialog-action="confirm"]')!.textContent).toBe('放弃并关闭');
    dialogs()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await Promise.resolve();
    expect(dialogs()).toHaveLength(0);
    expect(group.getPanelIds()).toEqual(['a', 'b', 'c']);
  });

  it('puts up no second dialog over one that waits, its own or a panel’s', async () => {
    openTabs('a', 'b');
    press('a');
    press('a');
    press('b');
    expect(dialogs()).toHaveLength(1);
    await answer('confirm');
    expect(group.getPanelIds()).toEqual(['b', 'c']);

    void openConfirmDialog({ title: 'Close file', body: 'asked by the panel itself' });
    press('b');
    expect(dialogs().map((d) => d.querySelector('.fh-dialog-title')!.textContent)).toEqual(['Close file']);
    // Nothing to ask about, nothing to wait for.
    press('c');
    expect(group.getPanelIds()).toEqual(['b']);
  });

  it('asks nothing when the program closes it', () => {
    openTabs('a', 'b', 'c');
    group.getPanel('a')!.close();
    group.removePanel('b');
    expect(group.getPanelIds()).toEqual(['c']);
    expect(dialogs()).toHaveLength(0);
  });

  it('does nothing on a late Discard when the tab is gone, even with a new one under its id', async () => {
    openTabs('a');
    press('a');
    group.removePanel('a');
    const next = createStubComponent('next');
    group.addPanel({ id: 'a', componentName: 'file', component: next.component, title: 'a' });
    await answer('confirm');
    expect(group.getPanelIds()).toEqual(['b', 'c', 'a']);
    expect(next.dispose).not.toHaveBeenCalled();
  });

  it('asks from a header the workbench draws for a single tab, too', () => {
    let actions!: EditorGroupHeaderActions;
    group = new EditorGroup({ id: 'g1', doc: document, renderSingleHeader: (_head, _tab, given) => (actions = given) });
    group.addPanel({ id: 'a', componentName: 'file', component: { ...createStubComponent('a').component, unsaved: () => 'Discard a?' }, title: 'a' });
    actions.close('a');
    expect(dialogs()).toHaveLength(1);
    expect(group.getPanelIds()).toEqual(['a']);
  });
});

describe('workbench/dock/gridview (GridView DOM controller)', () => {
  it('mounts SplitView branches, tracks active group, maximizes/restores, and layouts dimensions', () => {
    const container = document.createElement('div');
    const grid = new GridView({ container, doc: document });
    const activeLog: Array<string | undefined> = [];
    let layoutChanges = 0;
    grid.onDidActiveGroupChange((g) => activeLog.push(g?.id));
    grid.onDidLayoutChange(() => {
      layoutChanges += 1;
    });

    const main = grid.getGroup('main')!;
    const c1 = createStubComponent('main-chat');
    const c2 = createStubComponent('side-diff');
    const p1 = main.addPanel({ id: 'p1', componentName: 'chat', component: c1.component, title: 'Chat' });

    const g2 = grid.splitGroup('main', 'right', 'g2')!;
    const p2 = g2.addPanel({ id: 'p2', componentName: 'diff', component: c2.component, title: 'Diff' });

    expect(grid.getActiveGroupId()).toBe('g2');
    expect(g2.isActive).toBe(true);
    expect(main.isActive).toBe(false);
    expect(container.querySelectorAll('.wb-sash').length).toBe(1);

    const dims1: Array<{ width: number; height: number }> = [];
    const dims2: Array<{ width: number; height: number }> = [];
    p1.onDidDimensionsChange((d) => dims1.push(d));
    p2.onDidDimensionsChange((d) => dims2.push(d));

    grid.layout(1000, 600);
    expect(dims1.at(-1)).toEqual({ width: 500, height: 600 });
    expect(dims2.at(-1)).toEqual({ width: 500, height: 600 });

    grid.maximizeGroup('g2');
    expect(grid.isMaximized()).toBe(true);
    expect(grid.getMaximizedGroup()).toBe('g2');
    expect(container.dataset.maximized).toBe('true');
    expect(dims2.at(-1)).toEqual({ width: 1000, height: 600 });
    expect(main.element.hidden).toBe(true);

    grid.exitMaximized();
    expect(grid.isMaximized()).toBe(false);
    expect(main.element.hidden).toBe(false);
    expect(dims1.at(-1)).toEqual({ width: 500, height: 600 });
    expect(dims2.at(-1)).toEqual({ width: 500, height: 600 });

    main.element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(grid.getActiveGroupId()).toBe('main');
    expect(activeLog.at(-1)).toBe('main');

    expect(grid.removeGroup('g2')).toBe(true);
    expect(c2.dispose).toHaveBeenCalledTimes(1);
    expect(grid.getGroups().map((g) => g.id)).toEqual(['main']);
    expect(grid.removeGroup('main')).toBe(false);
    expect(layoutChanges).toBeGreaterThan(0);

    grid.dispose();
    expect(c1.dispose).toHaveBeenCalledTimes(1);
  });

  it('preserves split proportions across container growth and shrinkage', () => {
    const container = document.createElement('div');
    const grid = new GridView({ container, doc: document });
    const main = grid.getGroup('main')!;
    const c1 = createStubComponent('left');
    const c2 = createStubComponent('right');
    main.addPanel({ id: 'p1', componentName: 'chat', component: c1.component, title: 'Left' });
    const g2 = grid.splitGroup('main', 'right', 'g2')!;
    g2.addPanel({ id: 'p2', componentName: 'diff', component: c2.component, title: 'Right' });

    grid.layout(1000, 600);
    expect(main.element.style.width).toBe('500px');
    expect(g2.element.style.width).toBe('500px');

    // Growing parent container (e.g., collapsing sidebar) keeps 50/50 split instead of skewing.
    grid.layout(1400, 600);
    expect(main.element.style.width).toBe('700px');
    expect(g2.element.style.width).toBe('700px');

    // Shrinking parent container keeps 50/50 split.
    grid.layout(800, 600);
    expect(main.element.style.width).toBe('400px');
    expect(g2.element.style.width).toBe('400px');

    grid.dispose();
  });
});
