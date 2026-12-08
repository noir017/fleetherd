// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

import { ContributionRegistry } from '../plugins/registry.js';
import { CommandRegistry } from '../services/commands.js';
import { KeybindingService } from '../services/keybindings.js';
import { StorageService } from '../services/storage.js';
import type { PanelComponent } from './contracts.js';
import { LAYOUT_COMMAND_IDS } from './dock/layout-commands.js';
import {
  LAYOUT_STORAGE_KEY,
  mountWorkbench,
  resolveShellMode,
  SECONDARY_BAR_STORAGE_KEY,
  WorkbenchShell,
} from './shell.js';

function makeMemoryStorage(initial: Record<string, string> = {}): StorageService {
  const map = new Map<string, string>(Object.entries(initial));
  return new StorageService('', {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  });
}

function makePanel(tag: string): PanelComponent {
  const element = document.createElement('div');
  element.textContent = tag;
  return {
    element,
    init: vi.fn(),
    dispose: vi.fn(),
  };
}

describe('workbench/shell', () => {
  it('resolves three width breakpoints accurately', () => {
    expect(resolveShellMode(1440)).toBe('desktop');
    expect(resolveShellMode(1024)).toBe('desktop');
    expect(resolveShellMode(1023)).toBe('tablet');
    expect(resolveShellMode(640)).toBe('tablet');
    expect(resolveShellMode(639)).toBe('mobile');
    expect(resolveShellMode(390)).toBe('mobile');
  });

  it('mounts workbench directly into #workbench-root without any dev flag and binds ContributionRegistry', () => {
    document.body.innerHTML = '<div id="workbench-root"></div>';
    const registry = new ContributionRegistry();
    const shell = mountWorkbench(document, {
      storage: makeMemoryStorage(),
      registry,
      initialWidth: 1400,
      initialHeight: 900,
    });
    expect(shell).not.toBeNull();

    registry.registerView({
      id: 'topics',
      title: 'Topics',
      part: 'sidebar',
      component: () => makePanel('topics-view'),
    });
    registry.registerActivity({
      id: 'topics',
      title: 'Topics',
      icon: 'chat',
      view: 'topics',
      order: 10,
      badge: () => 3,
    });
    registry.registerEditor({
      kind: 'topic',
      title: (input) => `Chat ${(input as { id: string }).id}`,
      component: () => makePanel('topic-editor'),
    });
    registry.registerStatusBar({
      id: 'conn',
      align: 'left',
      order: 1,
      render: (el) => {
        el.textContent = 'Connected';
      },
    });

    expect(document.querySelector('.wb-activity-item .wb-badge')?.textContent).toBe('3');
    expect(document.querySelector('[data-status-id="conn"]')?.textContent).toBe('Connected');
    registry.openEditor('topic', { id: 't1' });
    expect(shell?.editors.active()?.id).toContain('editor:topic:');

    shell?.dispose();
    registry.dispose();
  });

  it('auto-collapses primary sidebar on desktop when opening secondary would leave editor < 640px and restores on close', () => {
    const root = document.createElement('div');
    const storage = makeMemoryStorage();
    const shell = new WorkbenchShell({
      root,
      doc: document,
      storage,
      initialWidth: 1200,
      initialHeight: 800,
    });

    expect(shell.getMode()).toBe('desktop');
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.isPartVisible('secondary')).toBe(false);

    shell.setPartVisible('secondary', true);
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(shell.isPartVisible('sidebar')).toBe(false);

    shell.setPartVisible('secondary', false);
    expect(shell.isPartVisible('secondary')).toBe(false);
    expect(shell.isPartVisible('sidebar')).toBe(true);

    shell.layout(1500, 800);
    shell.setPartVisible('secondary', true);
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.isPartVisible('secondary')).toBe(true);

    shell.dispose();
  });

  it('narrows the secondary before collapsing the sidebar, and gives the width back when room returns or it closes', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({ root, storage: makeMemoryStorage(), initialWidth: 1280, initialHeight: 800 });

    // 1280 − 52 activity bar − 264 sidebar − 640 editor leaves 324 for the secondary (default 480).
    shell.setPartVisible('secondary', true);
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.secondary.element.style.width).toBe('324px');
    expect(shell.sidebar.element.style.width).toBe('264px');

    // Wider window: the secondary grows back to the width it had, never past it.
    shell.layout(1600, 800);
    expect(shell.secondary.element.style.width).toBe('480px');
    shell.layout(1366, 800);
    expect(shell.secondary.element.style.width).toBe('410px');

    // Closing it gives back the full width for next time, so the saved layout never keeps the narrow one.
    shell.setPartVisible('secondary', false);
    expect(shell.dock.getPartSize('secondary')).toBe(480);
    shell.layout(1600, 800);
    shell.setPartVisible('secondary', true);
    expect(shell.secondary.element.style.width).toBe('480px');

    // Below 52 + 264 + 264 + 640 = 1220 even the narrowest secondary leaves too little: the sidebar folds,
    // and comes back with a narrowed secondary when the window widens again.
    shell.layout(1200, 800);
    expect(shell.isPartVisible('sidebar')).toBe(false);
    expect(shell.secondary.element.style.width).toBe('480px');
    shell.layout(1300, 800);
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.secondary.element.style.width).toBe('344px');

    // A sidebar the person opens on a narrow window stays open; the secondary gives way down to its minimum.
    shell.layout(1200, 800);
    expect(shell.isPartVisible('sidebar')).toBe(false);
    shell.setPartVisible('sidebar', true);
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.secondary.element.style.width).toBe('264px');

    shell.dispose();
    root.remove();
  });

  it('keeps the right activity bar hidden until it is turned on, and counts it in the room only while shown', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const storage = makeMemoryStorage();
    const shell = new WorkbenchShell({ root, storage, initialWidth: 1280, initialHeight: 800 });
    shell.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    shell.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20 });
    expect(shell.isSecondaryActivityBarShown()).toBe(false);
    expect(shell.secondaryActivityBar.element.hidden).toBe(true);
    expect(root.querySelector('.wb-shell')?.classList.contains('has-secondary-bar')).toBe(false);

    // Hidden: 1280 − 52 − 264 − 640 leaves 324 beside the topic list.
    shell.toggleView('schedules');
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.secondary.element.style.width).toBe('324px');

    // Shown: 1280 − 2 × 52 − 264 − 640 leaves 272, and the topic list still stays.
    shell.setSecondaryActivityBarShown(true);
    expect(shell.secondaryActivityBar.element.hidden).toBe(false);
    expect(root.querySelector('.wb-shell')?.classList.contains('has-secondary-bar')).toBe(true);
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.secondary.element.style.width).toBe('272px');
    expect(shell.sidebar.element.style.width).toBe('264px');

    // 1200 − 104 − 264 − 640 = 192 is under the minimum: the sidebar folds instead.
    shell.layout(1200, 800);
    expect(shell.isPartVisible('sidebar')).toBe(false);

    // A phone never shows it, whatever was chosen on a wider screen.
    shell.layout(390, 844);
    expect(shell.secondaryActivityBar.element.hidden).toBe(true);

    // The choice is kept in the browser, and resetting the layout hides the bar again.
    expect(storage.getRaw(SECONDARY_BAR_STORAGE_KEY)).toBe('1');
    shell.dispose();
    const again = new WorkbenchShell({ root, storage, initialWidth: 1280, initialHeight: 800 });
    again.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    again.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20 });
    expect(again.isSecondaryActivityBarShown()).toBe(true);
    expect(again.secondaryActivityBar.element.hidden).toBe(false);
    again.resetLayout();
    expect(again.isSecondaryActivityBarShown()).toBe(false);
    expect(again.secondaryActivityBar.element.hidden).toBe(true);
    expect(storage.getRaw(SECONDARY_BAR_STORAGE_KEY)).toBeNull();
    again.dispose();
    root.remove();
  });

  it('opens and closes the whole right side — bar and side bar — from one toggle at the top-right of the editor area', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const commands = new CommandRegistry();
    const shell = new WorkbenchShell({ root, storage: makeMemoryStorage(), commands, initialWidth: 1440, initialHeight: 900 });
    let waiting: 'dot' | null = 'dot';
    shell.views.register({ id: 'changes', title: 'Changes', part: 'secondary', component: () => makePanel('c') });
    shell.activity.register({ id: 'changes', title: 'Changes', icon: 'git', view: 'changes', order: 10 });
    shell.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    shell.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20, badge: () => waiting });
    shell.editors.register({ kind: 'doc', title: (input) => `Doc ${(input as { n: number }).n}`, component: () => makePanel('doc') });
    shell.editors.open('doc', { n: 1 }, { id: 'doc:1' });
    const toggles = (): HTMLButtonElement[] => Array.from(root.querySelectorAll<HTMLButtonElement>('.wb-group-head .wb-group-bar-toggle'));
    const toggle = (): HTMLButtonElement => toggles()[0]!;

    expect(toggles()).toHaveLength(1);
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(toggle().title).toBe('Open right side bar');
    // Hidden, the bar cannot show the clock's dot, so the toggle carries it.
    expect(toggle().querySelector('.wb-badge-dot')).not.toBeNull();
    waiting = null;
    shell.activity.refreshBadges();
    expect(toggle().querySelector('.wb-badge-dot')).toBeNull();
    waiting = 'dot';
    shell.activity.refreshBadges();

    // One click opens both, on the bar's first view.
    toggle().click();
    expect(shell.isSecondaryActivityBarShown()).toBe(true);
    expect(shell.secondaryActivityBar.element.hidden).toBe(false);
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(shell.views.active('secondary')).toBe('changes');
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(toggle().classList.contains('is-active')).toBe(true);
    expect(toggle().title).toBe('Close right side bar');
    expect(toggle().querySelector('.wb-badge-dot')).toBeNull();

    // One click closes both.
    shell.toggleView('schedules');
    toggle().click();
    expect(shell.isPartVisible('secondary')).toBe(false);
    expect(shell.isSecondaryActivityBarShown()).toBe(false);
    expect(shell.secondaryActivityBar.element.hidden).toBe(true);
    expect(toggle().getAttribute('aria-pressed')).toBe('false');

    // Opening again comes back to the view last shown.
    toggle().click();
    expect(shell.views.active('secondary')).toBe('schedules');
    // With only the bar left (its active view clicked shut), the toggle reads closed and one click reopens the view.
    shell.toggleView('schedules');
    expect(shell.isSecondaryActivityBarShown()).toBe(true);
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    toggle().click();
    expect(shell.isPartVisible('secondary')).toBe(true);
    toggle().click();

    // The command palette still shows or hides the bar alone.
    void commands.execute(LAYOUT_COMMAND_IDS.toggleSecondaryActivityBar);
    expect(shell.isSecondaryActivityBarShown()).toBe(true);
    expect(shell.isPartVisible('secondary')).toBe(false);
    void commands.execute(LAYOUT_COMMAND_IDS.toggleSecondaryActivityBar);
    expect(shell.isSecondaryActivityBarShown()).toBe(false);

    // Split side by side, only the right-hand group's strip carries it.
    shell.editors.open('doc', { n: 2 }, { id: 'doc:2' });
    shell.dock.movePanel('doc:2', { group: shell.dock.getPanel('doc:2')!.group, direction: 'right' });
    expect(shell.dock.getGroups()).toHaveLength(2);
    expect(toggles()).toHaveLength(1);
    expect(toggle().closest<HTMLElement>('.wb-editor-group')?.dataset.groupId).toBe(shell.dock.getPanel('doc:2')!.group);

    shell.dispose();
    root.remove();
  });

  it('takes a narrower window out of the editor, not the side bars', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({ root, storage: makeMemoryStorage(), initialWidth: 1440, initialHeight: 900 });
    expect(shell.sidebar.element.style.width).toBe('264px');
    shell.layout(1200, 800);
    expect(shell.sidebar.element.style.width).toBe('264px');
    // So the room left for the secondary is judged against the sidebar's own width: 1200 − 52 − 264 − 640
    // is under 264, and the sidebar folds rather than sitting squeezed beside it.
    shell.setPartVisible('secondary', true);
    expect(shell.isPartVisible('sidebar')).toBe(false);
    shell.setPartVisible('secondary', false);
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.sidebar.element.style.width).toBe('264px');
    shell.dispose();
    root.remove();
  });

  it('puts an activity whose view lives in the secondary on the right bar, toggling that part alone', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({ root, storage: makeMemoryStorage(), initialWidth: 1440, initialHeight: 900 });
    for (const [id, part] of [['topics', 'sidebar'], ['history', 'sidebar'], ['schedules', 'secondary']] as const) {
      shell.views.register({ id, title: id, part, component: () => makePanel(`${id}-view`) });
    }
    shell.activity.register({ id: 'topics', title: 'Topics', icon: 'chat', view: 'topics', order: 10 });
    shell.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20, badge: () => 'dot' });
    shell.activity.register({ id: 'history', title: 'History', icon: 'history', view: 'history', order: 50 });
    shell.views.reveal('topics');
    shell.setSecondaryActivityBarShown(true);
    const left = shell.activityBar.element;
    const right = shell.secondaryActivityBar.element;
    const ids = (bar: HTMLElement): (string | undefined)[] =>
      Array.from(bar.querySelectorAll<HTMLElement>('.wb-activity-item')).map((el) => el.dataset.activityId);
    const item = (bar: HTMLElement, id: string): HTMLElement => bar.querySelector<HTMLElement>(`[data-activity-id="${id}"]`)!;

    expect(shell.viewPart('schedules')).toBe('secondary');
    expect(ids(left)).toEqual(['topics', 'history']);
    expect(ids(right)).toEqual(['schedules']);
    expect(right.hidden).toBe(false);
    expect(right.classList.contains('wb-activity-bar--secondary')).toBe(true);
    expect(root.querySelector('.wb-shell')?.classList.contains('has-secondary-bar')).toBe(true);
    expect(item(right, 'schedules').querySelector('.wb-badge-dot')).not.toBeNull();
    expect(shell.sideActivities().map((a) => [a.item.id, a.open])).toEqual([['schedules', false]]);

    item(right, 'schedules').click();
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(shell.dock.getActivePartPanel('secondary')).toBe('schedules');
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.dock.getActivePartPanel('sidebar')).toBe('topics');
    expect(item(left, 'topics').classList.contains('is-active')).toBe(true);
    expect(item(right, 'schedules').classList.contains('is-active')).toBe(true);
    expect(shell.sideActivities().map((a) => [a.item.id, a.open])).toEqual([['schedules', true]]);
    // Only activities' views there: the part's header carries a title, not a tab strip.
    expect(root.querySelector<HTMLElement>('.wb-secondary .wb-part-tabs')!.hidden).toBe(true);
    expect(root.querySelector('.wb-secondary-head .wb-part-title')?.textContent).toBe('schedules');

    // A second click closes the secondary, not the primary side bar.
    item(right, 'schedules').click();
    expect(shell.isPartVisible('secondary')).toBe(false);
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(item(right, 'schedules').classList.contains('is-active')).toBe(false);

    // The phone's bottom bar and More list only what opens in the primary drawer.
    expect(shell.mobileNavActivities().primary.map((a) => a.id)).toEqual(['topics', 'history']);
    const navChanged = vi.fn();
    shell.onDidChangeMobileNav(navChanged);
    shell.layout(390, 844);
    expect(Array.from(root.querySelectorAll('.wb-sidebar .wb-stack-tab')).map((el) => el.getAttribute('data-tab-id'))).toEqual([
      'topics',
      'history',
      'more',
    ]);
    expect(right.inert).toBe(true);
    // One activity on the right: its drawer needs no bottom bar.
    expect(root.querySelector<HTMLElement>('.wb-secondary .wb-stack-tabbar')!.hidden).toBe(true);

    // Moved to the primary side bar, its button moves to the left bar and the right one goes.
    shell.layout(1440, 900);
    shell.toggleView('schedules');
    root.querySelector<HTMLButtonElement>('.wb-secondary .wb-part-more')!.click();
    const toSidebar = Array.from(document.querySelectorAll<HTMLElement>('.wb-view-move-menu [role="menuitem"]')).find((el) =>
      el.textContent?.includes('Primary'),
    );
    toSidebar!.click();
    expect(shell.viewPart('schedules')).toBe('sidebar');
    expect(navChanged).toHaveBeenCalled();
    expect(shell.mobileNavActivities().primary.map((a) => a.id)).toEqual(['topics', 'schedules', 'history']);
    expect(ids(left)).toEqual(['topics', 'schedules', 'history']);
    expect(ids(right)).toEqual([]);
    expect(right.hidden).toBe(true);
    expect(root.querySelector('.wb-shell')?.classList.contains('has-secondary-bar')).toBe(false);

    shell.dispose();
    root.remove();
  });

  it('gives the right drawer a bottom bar of its activities on a phone, as the left drawer has', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({ root, storage: makeMemoryStorage(), initialWidth: 390, initialHeight: 844 });
    shell.views.register({ id: 'changes', title: 'Changes', part: 'secondary', component: () => makePanel('c') });
    shell.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    shell.activity.register({ id: 'changes', title: 'Changes', icon: 'git', view: 'changes', order: 18 });
    shell.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20 });
    const bar = root.querySelector<HTMLElement>('.wb-secondary .wb-stack-tabbar')!;
    const tab = (id: string): HTMLButtonElement => bar.querySelector<HTMLButtonElement>(`[data-tab-id="${id}"]`)!;

    expect(bar.hidden).toBe(false);
    expect(Array.from(bar.querySelectorAll<HTMLElement>('.wb-stack-tab')).map((el) => el.dataset.tabId)).toEqual([
      'changes',
      'schedules',
    ]);
    shell.toggleView('changes');
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(tab('changes').classList.contains('is-active')).toBe(true);

    tab('schedules').click();
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(shell.dock.getActivePartPanel('secondary')).toBe('schedules');
    expect(tab('schedules').classList.contains('is-active')).toBe(true);
    expect(tab('changes').classList.contains('is-active')).toBe(false);

    // Wider than a phone the right side bar is no drawer, so it has no bottom bar.
    shell.layout(1440, 900);
    expect(bar.hidden).toBe(true);
    shell.dispose();
    root.remove();
  });

  it('closes whichever drawer is open on a phone when an editor opens', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({ root, storage: makeMemoryStorage(), initialWidth: 390, initialHeight: 844 });
    shell.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    shell.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20 });
    shell.editors.register({ kind: 'task', title: () => 'Task', component: () => makePanel('task') });
    shell.toggleView('schedules');
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(root.querySelector('.wb-shell')?.classList.contains('is-secondary-open')).toBe(true);
    shell.editors.open('task', {});
    expect(shell.isPartVisible('secondary')).toBe(false);
    expect(root.querySelector('.wb-shell')?.classList.contains('is-secondary-open')).toBe(false);

    // The editor's tab strip ends with the same way back in, kept in step with the drawer.
    const sideBtn = (): HTMLButtonElement | null =>
      root.querySelector<HTMLButtonElement>('.wb-group-head .wb-group-side > .wb-group-side-btn[data-side-view="schedules"]');
    expect(sideBtn()).not.toBeNull();
    expect(sideBtn()!.getAttribute('aria-pressed')).toBe('false');
    sideBtn()!.click();
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(sideBtn()!.getAttribute('aria-pressed')).toBe('true');
    sideBtn()!.click();
    expect(shell.isPartVisible('secondary')).toBe(false);
    shell.dispose();
    root.remove();
  });

  it('switches cleanly between desktop, tablet drawers, and mobile slide-out drawer', () => {
    const root = document.createElement('div');
    const storage = makeMemoryStorage();
    const shell = new WorkbenchShell({
      root,
      doc: document,
      storage,
      initialWidth: 1400,
      initialHeight: 900,
    });

    const modes: string[] = [];
    shell.onDidModeChange((m) => modes.push(m));

    shell.layout(800, 900);
    expect(shell.getMode()).toBe('tablet');
    expect(root.dataset.wbMode).toBe('tablet');
    const backdrop = root.querySelector('.wb-drawer-backdrop') as HTMLElement;
    expect(shell.isPartVisible('sidebar')).toBe(false);
    expect(backdrop.hidden).toBe(true);

    shell.setPartVisible('sidebar', true);
    expect(backdrop.hidden).toBe(false);

    backdrop.click();
    expect(shell.isPartVisible('sidebar')).toBe(false);
    expect(backdrop.hidden).toBe(true);

    shell.layout(390, 844);
    expect(shell.getMode()).toBe('mobile');
    expect(root.dataset.wbMode).toBe('mobile');
    const desktopShell = root.querySelector('.wb-shell') as HTMLElement;
    expect(desktopShell.hidden).toBe(false);
    expect(root.querySelector('.wb-stack')).toBeNull();
    expect(shell.isPartVisible('sidebar')).toBe(false);
    expect(backdrop.hidden).toBe(true);

    shell.setPartVisible('sidebar', true);
    expect(desktopShell.classList.contains('is-sidebar-open')).toBe(true);
    expect(backdrop.hidden).toBe(false);
    expect(shell.mobileTabBar.element.hidden).toBe(false);
    expect(shell.activityBar.element.inert).toBe(true);

    const moreTab = root.querySelector<HTMLButtonElement>('.wb-stack-tab[data-tab-id="more"]');
    moreTab?.click();
    expect(shell.views.active('sidebar')).toBe('more');

    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(shell.isPartVisible('sidebar')).toBe(false);
    expect(desktopShell.classList.contains('is-sidebar-open')).toBe(false);
    expect(backdrop.hidden).toBe(true);

    shell.layout(1400, 900);
    expect(desktopShell.hidden).toBe(false);
    expect(shell.mobileTabBar.element.hidden).toBe(true);
    expect(shell.activityBar.element.inert).toBe(false);
    expect(modes).toEqual(['tablet', 'mobile', 'desktop']);

    shell.dispose();
  });

  it('exposes high-level views, editors, tools, activity bar, and status bar APIs', () => {
    const root = document.createElement('div');
    const shell = new WorkbenchShell({
      root,
      doc: document,
      storage: makeMemoryStorage(),
      initialWidth: 1500,
      initialHeight: 900,
    });

    shell.views.register({
      id: 'topics',
      title: 'Topics',
      part: 'sidebar',
      component: () => makePanel('topics-list'),
    });
    shell.activity.register({
      id: 'act-topics',
      title: 'Topics',
      icon: 'chat',
      view: 'topics',
      badge: () => 2,
    });
    shell.editors.register({
      kind: 'topic',
      title: (input) => `Topic ${(input as { name: string }).name}`,
      component: () => makePanel('topic-editor'),
    });
    shell.tools.register({
      id: 'changes',
      title: 'Changes',
      icon: 'git',
      defaultPart: 'secondary',
      available: () => true,
      component: () => makePanel('changes-tool'),
    });
    const statusClick = vi.fn();
    shell.statusBarApi.register({
      id: 'conn',
      align: 'left',
      order: 1,
      render: (el) => {
        el.textContent = 'Connected';
      },
      onClick: statusClick,
    });

    const viewRef = shell.views.reveal('topics');
    expect(viewRef?.id).toBe('topics');
    expect(root.querySelector('.wb-activity-item .wb-badge')?.textContent).toBe('2');

    const edRef = shell.editors.open('topic', { name: 'Alpha' }, { id: 'topic:alpha' });
    expect(edRef?.id).toBe('topic:alpha');
    expect(shell.editors.active()?.id).toBe('topic:alpha');

    expect(shell.tools.toggle('changes')).toBe(true);
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(shell.tools.toggle('changes')).toBe(false);
    expect(shell.isPartVisible('secondary')).toBe(false);

    const statusBtn = root.querySelector('[data-status-id="conn"]') as HTMLButtonElement;
    expect(statusBtn.textContent).toBe('Connected');
    statusBtn.click();
    expect(statusClick).toHaveBeenCalledTimes(1);

    shell.dispose();
  });

  it('uses DynamicDockEngine, forwards onDidActiveTopicChange, and persists/restores aa_layout with corrupt fallback', async () => {
    const storage = makeMemoryStorage({ [LAYOUT_STORAGE_KEY]: '{not-valid-json' });
    const root = document.createElement('div');
    const commands = new CommandRegistry();
    const keybindings = new KeybindingService({
      executeCommand: (id, ...args) => commands.execute(id, ...args),
      isMac: false,
    });
    const shell = new WorkbenchShell({
      root,
      doc: document,
      storage,
      commands,
      keybindings,
      initialWidth: 1440,
      initialHeight: 900,
    });

    // Corrupt aa_layout was cleaned up on init and default layout kept.
    expect(storage.getRaw(LAYOUT_STORAGE_KEY)).toBeNull();
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.dock.getAllowSplit()).toBe(true);

    const activeTopics: Array<string | undefined> = [];
    shell.onDidActiveTopicChange((id) => activeTopics.push(id));

    shell.views.register({
      id: 'topics',
      title: 'Topics',
      part: 'sidebar',
      component: () => makePanel('topics-view'),
    });
    shell.editors.register({
      kind: 'topic',
      title: (input) => `Topic ${(input as { topicId: string }).topicId}`,
      component: () => makePanel('topic-editor'),
    });

    shell.views.reveal('topics');
    shell.editors.open('topic', { topicId: 't1' }, { id: 'ed:t1' });
    shell.editors.open('topic', { topicId: 't2' }, { id: 'ed:t2' });
    expect(activeTopics).toEqual(['t1', 't2']);
    expect(shell.getActiveTopicId()).toBe('t2');

    // Split editor right via Ctrl+\ shortcut.
    expect(keybindings.handleKeydown({ key: '\\', ctrlKey: true })).toBe(true);
    await Promise.resolve();
    expect(shell.dock.getGroups().length).toBe(2);
    expect(storage.getRaw(LAYOUT_STORAGE_KEY)).not.toBeNull();

    // Focus group 1 via Ctrl+1 -> active topic switches back to t1.
    expect(keybindings.handleKeydown({ key: '1', ctrlKey: true })).toBe(true);
    await Promise.resolve();
    expect(shell.getActiveTopicId()).toBe('t1');

    shell.dispose();

    // New shell instance with same storage auto-restores split groups and panels.
    const root2 = document.createElement('div');
    const shell2 = new WorkbenchShell({
      root: root2,
      doc: document,
      storage,
      initialWidth: 1440,
      initialHeight: 900,
    });
    shell2.views.register({
      id: 'topics',
      title: 'Topics',
      part: 'sidebar',
      component: () => makePanel('topics-view-2'),
    });
    shell2.editors.register({
      kind: 'topic',
      title: (input) => `Topic ${(input as { topicId: string }).topicId}`,
      component: () => makePanel('topic-editor-2'),
    });
    shell2.views.reveal('topics');

    expect(shell2.dock.getGroups().length).toBe(2);
    expect(shell2.dock.getPanel('ed:t1')).toBeDefined();
    expect(shell2.dock.getPanel('ed:t2')).toBeDefined();

    shell2.dispose();
    commands.dispose();
  });

  it('enforces tablet mode (<1024px) by disabling splits, collapsing split groups, and keeping tab ordering', async () => {
    const notices: string[] = [];
    const commands = new CommandRegistry();
    const keybindings = new KeybindingService({
      executeCommand: (id, ...args) => commands.execute(id, ...args),
      isMac: false,
    });
    const registry = new ContributionRegistry({ commands, keybindings });
    const root = document.createElement('div');
    const shell = new WorkbenchShell({
      root,
      doc: document,
      storage: makeMemoryStorage(),
      registry,
      notify: (msg) => notices.push(msg),
      initialWidth: 1440,
      initialHeight: 900,
    });

    shell.editors.register({
      kind: 'topic',
      title: (input) => `Topic ${(input as { topicId: string }).topicId}`,
      component: () => makePanel('topic-editor'),
    });
    shell.editors.open('topic', { topicId: 'a' }, { id: 'ed:a' });
    shell.editors.open('topic', { topicId: 'b' }, { id: 'ed:b' });

    expect(await commands.execute(LAYOUT_COMMAND_IDS.splitEditor)).toBe(true);
    expect(shell.dock.getGroups().length).toBe(2);

    // Resize to tablet (<1024px): splits disabled and groups collapsed into one.
    shell.layout(800, 900);
    expect(shell.getMode()).toBe('tablet');
    expect(shell.dock.getAllowSplit()).toBe(false);
    expect(shell.dock.getGroups().length).toBe(1);

    // Split command is blocked with a notice in tablet mode.
    expect(await commands.execute(LAYOUT_COMMAND_IDS.splitEditor)).toBe(false);
    expect(shell.dock.getGroups().length).toBe(1);
    expect(notices.length).toBe(1);

    // Tab reordering still works in tablet mode.
    const group = shell.dock.getGroups()[0]!;
    const before = [...group.getPanelIds()];
    shell.dock.movePanel(before[0]!, { group: group.id, direction: 'within', index: 2 });
    expect([...group.getPanelIds()]).toEqual([before[1], before[0]]);

    shell.dispose();
    registry.dispose();
    commands.dispose();
  });

  it('wires Move to... view menu on part headers and resets moved views and splits via resetLayout', async () => {
    document.body.innerHTML = '';
    const commands = new CommandRegistry();
    const keybindings = new KeybindingService({
      executeCommand: (id, ...args) => commands.execute(id, ...args),
      isMac: false,
    });
    const registry = new ContributionRegistry({ commands, keybindings });
    const storage = makeMemoryStorage();
    const root = document.createElement('div');
    document.body.appendChild(root);

    const shell = new WorkbenchShell({
      root,
      doc: document,
      storage,
      registry,
      initialWidth: 1440,
      initialHeight: 900,
    });

    shell.views.register({
      id: 'topics',
      title: 'Topics',
      part: 'sidebar',
      component: () => makePanel('topics-view'),
    });
    shell.views.reveal('topics');

    const moreBtn = root.querySelector<HTMLButtonElement>('.wb-sidebar .wb-part-more');
    expect(moreBtn).not.toBeNull();
    expect(moreBtn!.hidden).toBe(false);

    moreBtn!.click();
    const menu = document.querySelector<HTMLElement>('.wb-view-move-menu');
    expect(menu).not.toBeNull();
    expect(menu!.hidden).toBe(false);

    const movePanelBtn = menu!.querySelector<HTMLButtonElement>(
      `[data-menu-id="${LAYOUT_COMMAND_IDS.moveViewToPanel}"]`,
    );
    expect(movePanelBtn).not.toBeNull();
    movePanelBtn!.click();
    await Promise.resolve();

    expect(shell.dock.getPanel('topics')?.group).toBe('panel');
    expect(shell.isPartVisible('panel')).toBe(true);

    // Reset layout command clears aa_layout and restores view back to sidebar.
    expect(await commands.execute(LAYOUT_COMMAND_IDS.resetLayout)).toBe(true);
    expect(storage.getRaw(LAYOUT_STORAGE_KEY)).toBeNull();
    expect(shell.dock.getPanel('topics')?.group).toBe('sidebar');
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.isPartVisible('panel')).toBe(false);

    shell.dispose();
    registry.dispose();
    commands.dispose();
  });

  it('opens secondary pane at 480px default width', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const storage = makeMemoryStorage();
    const shell = new WorkbenchShell({ root, storage, initialWidth: 1440, initialHeight: 900 });

    shell.setPartVisible('secondary', true);
    expect(shell.secondary.element.style.width).toBe('480px');

    shell.dispose();
  });

  it('remembers sidebar, secondary, and bottom panel sizes across hide/show toggles and reload', () => {
    const storage = makeMemoryStorage();
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({ root, storage, initialWidth: 1600, initialHeight: 900 });
    shell.views.register({
      id: 'topics',
      title: 'Topics',
      part: 'sidebar',
      component: () => makePanel('topics-view'),
    });
    shell.views.reveal('topics');

    shell.dock.setPartSize('sidebar', 380);
    expect(shell.sidebar.element.style.width).toBe('380px');

    // Hide then re-show sidebar -> must restore 380px rather than shrinking to minSize (180px).
    shell.setPartVisible('sidebar', false);
    expect(shell.isPartVisible('sidebar')).toBe(false);
    shell.setPartVisible('sidebar', true);
    expect(shell.sidebar.element.style.width).toBe('380px');
    expect(shell.dock.getPartSize('sidebar')).toBe(380);

    // Same for secondary sidebar.
    shell.setPartVisible('secondary', true);
    shell.dock.setPartSize('secondary', 410);
    expect(shell.secondary.element.style.width).toBe('410px');
    shell.setPartVisible('secondary', false);
    shell.setPartVisible('secondary', true);
    expect(shell.secondary.element.style.width).toBe('410px');
    expect(shell.dock.getPartSize('secondary')).toBe(410);

    // Same for bottom panel height.
    shell.setPartVisible('panel', true);
    shell.panel.setHeight(310);
    shell.setPartVisible('panel', false);
    shell.setPartVisible('panel', true);
    expect(shell.panel.element.style.height).toBe('310px');
    expect(shell.dock.getPartSize('panel')).toBe(310);

    // Collapse sidebar, reload into a fresh shell, then re-expand -> still 380px.
    shell.setPartVisible('sidebar', false);
    shell.dispose();
    root.remove();

    const root2 = document.createElement('div');
    document.body.appendChild(root2);
    const shell2 = new WorkbenchShell({ root: root2, storage, initialWidth: 1600, initialHeight: 900 });
    shell2.views.register({
      id: 'topics',
      title: 'Topics',
      part: 'sidebar',
      component: () => makePanel('topics-view-2'),
    });
    const restored = shell2.restoreLayout();
    expect(restored).toBe(true);
    shell2.views.reveal('topics', { openPart: !restored && shell2.getMode() !== 'tablet' });
    expect(shell2.isPartVisible('sidebar')).toBe(false);
    expect(shell2.panel.element.style.height).toBe('310px');
    shell2.setPartVisible('sidebar', true);
    expect(shell2.sidebar.element.style.width).toBe('380px');

    shell2.dispose();
    root2.remove();
  });
});
