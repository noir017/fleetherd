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
  it('keeps open view panels when a view is registered, re-registered or removed later', () => {
    document.body.innerHTML = '<div id="workbench-root"></div>';
    const registry = new ContributionRegistry();
    const shell = mountWorkbench(document, { storage: makeMemoryStorage(), registry, initialWidth: 1400, initialHeight: 900 })!;
    registry.registerView({ id: 'topics', title: 'Topics', part: 'sidebar', component: () => makePanel('topics-view') });
    shell.views.reveal('topics');
    expect(shell.dock.getPanel('topics')).toBeDefined();

    const side = { id: 'plugin-side', title: 'Side', part: 'secondary' as const, component: () => makePanel('side-view') };
    let sub = registry.registerView(side);
    shell.views.reveal('plugin-side');
    expect(shell.dock.getPanel('topics')).toBeDefined();
    expect(shell.sidebar.element.textContent).toContain('topics-view');

    sub.dispose();
    sub = registry.registerView({ ...side });
    expect(shell.dock.getPanel('topics')).toBeDefined();
    expect(shell.dock.getPanel('plugin-side')).toBeUndefined();

    shell.views.reveal('plugin-side');
    registry.registerView({ id: 'another', title: 'Another', part: 'secondary', component: () => makePanel('x') });
    expect(shell.dock.getPanel('plugin-side')).toBeDefined();
    sub.dispose();
    shell.dispose();
  });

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

  it('shows the right activity bar only with the right side bar, and counts it in the room only then', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const storage = makeMemoryStorage();
    const shell = new WorkbenchShell({ root, storage, initialWidth: 1280, initialHeight: 800 });
    shell.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    shell.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20 });
    const bar = shell.secondaryActivityBar.element;
    const hasBar = (): boolean | undefined => root.querySelector('.wb-shell')?.classList.contains('has-secondary-bar');
    expect(shell.isSecondaryActivityBarShown()).toBe(false);
    expect(bar.hidden).toBe(true);
    expect(hasBar()).toBe(false);

    // Open: 1280 − 2 × 52 − 264 − 640 leaves 272 beside the topic list, which stays.
    shell.toggleView('schedules');
    expect(shell.isSecondaryActivityBarShown()).toBe(true);
    expect(bar.hidden).toBe(false);
    expect(hasBar()).toBe(true);
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.secondary.element.style.width).toBe('272px');
    expect(shell.sidebar.element.style.width).toBe('264px');

    // 1200 − 104 − 264 − 640 = 192 is under the minimum: the sidebar folds instead.
    shell.layout(1200, 800);
    expect(shell.isPartVisible('sidebar')).toBe(false);

    // A phone never shows it.
    shell.layout(390, 844);
    expect(bar.hidden).toBe(true);

    // Closing the side bar by its own close button takes the bar with it.
    shell.layout(1280, 800);
    shell.toggleView('schedules');
    expect(bar.hidden).toBe(false);
    root.querySelector<HTMLButtonElement>('.wb-secondary .wb-part-close')!.click();
    expect(shell.isPartVisible('secondary')).toBe(false);
    expect(bar.hidden).toBe(true);
    expect(hasBar()).toBe(false);

    // It follows the saved layout, and resetting the layout closes both.
    shell.toggleView('schedules');
    shell.dispose();
    const again = new WorkbenchShell({ root, storage, initialWidth: 1280, initialHeight: 800 });
    again.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    again.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20 });
    again.restoreLayout();
    expect(again.isPartVisible('secondary')).toBe(true);
    expect(again.secondaryActivityBar.element.hidden).toBe(false);
    again.resetLayout();
    expect(again.isPartVisible('secondary')).toBe(false);
    expect(again.secondaryActivityBar.element.hidden).toBe(true);
    again.dispose();
    root.remove();
  });

  it('opens and closes the whole right side from one toggle: in the editor area corner while closed, atop its bar while open', () => {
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
    const bar = shell.secondaryActivityBar.element;
    const corners = (): HTMLButtonElement[] => Array.from(root.querySelectorAll<HTMLButtonElement>('.wb-group-head .wb-group-bar-toggle'));
    const corner = (): HTMLButtonElement => corners()[0]!;
    const inBar = bar.querySelector<HTMLButtonElement>('.wb-activity-bar-toggle')!;
    const item = (id: string): HTMLButtonElement => bar.querySelector<HTMLButtonElement>(`[data-activity-id="${id}"]`)!;
    const expectClosed = (): void => {
      expect(shell.isPartVisible('secondary')).toBe(false);
      expect(bar.hidden).toBe(true);
      expect(corners()).toHaveLength(1);
    };

    expectClosed();
    expect(corner().getAttribute('aria-pressed')).toBe('false');
    expect(corner().title).toBe('Open right side bar');
    // Hidden, the bar cannot show the clock's dot, so the toggle carries it.
    expect(corner().querySelector('.wb-badge-dot')).not.toBeNull();
    waiting = null;
    shell.activity.refreshBadges();
    expect(corner().querySelector('.wb-badge-dot')).toBeNull();
    waiting = 'dot';
    shell.activity.refreshBadges();

    // One click opens both, on the bar's first view, and the toggle moves to the bar's top, above its items.
    corner().click();
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(bar.hidden).toBe(false);
    expect(shell.views.active('secondary')).toBe('changes');
    expect(corners()).toHaveLength(0);
    expect(bar.firstElementChild).toBe(inBar);
    expect(inBar.nextElementSibling).toBe(item('changes'));
    expect(inBar.getAttribute('aria-pressed')).toBe('true');
    expect(inBar.title).toBe('Close right side bar');

    // One click there closes both, and the toggle is back in the corner.
    item('schedules').click();
    inBar.click();
    expectClosed();

    // Opening again comes back to the view last shown.
    corner().click();
    expect(shell.views.active('secondary')).toBe('schedules');
    // Its own button shut, the open view closes the whole side too: the bar is never left alone.
    item('schedules').click();
    expectClosed();

    // The command palette's Toggle Secondary Side Bar does what the toggle does.
    void commands.execute(LAYOUT_COMMAND_IDS.toggleSecondary);
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(bar.hidden).toBe(false);
    expect(shell.views.active('secondary')).toBe('schedules');
    void commands.execute(LAYOUT_COMMAND_IDS.toggleSecondary);
    expectClosed();

    // Split side by side, only the right-hand group's strip carries it.
    shell.editors.open('doc', { n: 2 }, { id: 'doc:2' });
    shell.dock.movePanel('doc:2', { group: shell.dock.getPanel('doc:2')!.group, direction: 'right' });
    expect(shell.dock.getGroups()).toHaveLength(2);
    expect(corners()).toHaveLength(1);
    expect(corner().closest<HTMLElement>('.wb-editor-group')?.dataset.groupId).toBe(shell.dock.getPanel('doc:2')!.group);

    shell.dispose();
    root.remove();
  });

  it('keeps a quiet badge on its own button: not on the corner toggle, not in the toggle state', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({ root, storage: makeMemoryStorage(), initialWidth: 1440, initialHeight: 900 });
    let waiting: 'dot' | null = null;
    shell.views.register({ id: 'notifications', title: 'Notifications', part: 'secondary', component: () => makePanel('n') });
    shell.activity.register({ id: 'notifications', title: 'Notifications', icon: 'bell', view: 'notifications', order: 25, quietBadge: true, badge: () => 4 });
    shell.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    shell.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20, badge: () => waiting });
    shell.editors.register({ kind: 'doc', title: () => 'Doc', component: () => makePanel('doc') });
    shell.editors.open('doc', {}, { id: 'doc:1' });
    const corner = (): HTMLButtonElement => root.querySelector<HTMLButtonElement>('.wb-group-head .wb-group-bar-toggle')!;
    const bell = shell.secondaryActivityBar.element.querySelector<HTMLElement>('[data-activity-id="notifications"]')!;

    expect(bell.querySelector('.wb-badge')?.textContent).toBe('4');
    expect(corner().querySelector('.wb-badge-dot')).toBeNull();
    expect(shell.secondaryToggleState()).toEqual({ open: false, badge: false });

    // A loud one beside it still lights the toggle.
    waiting = 'dot';
    shell.activity.refreshBadges();
    expect(corner().querySelector('.wb-badge-dot')).not.toBeNull();
    expect(shell.secondaryToggleState()).toEqual({ open: false, badge: true });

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
    const left = shell.activityBar.element;
    const right = shell.secondaryActivityBar.element;
    const ids = (bar: HTMLElement): (string | undefined)[] =>
      Array.from(bar.querySelectorAll<HTMLElement>('.wb-activity-item')).map((el) => el.dataset.activityId);
    const item = (bar: HTMLElement, id: string): HTMLElement => bar.querySelector<HTMLElement>(`[data-activity-id="${id}"]`)!;

    expect(shell.viewPart('schedules')).toBe('secondary');
    expect(ids(left)).toEqual(['topics', 'history']);
    expect(ids(right)).toEqual(['schedules']);
    expect(right.hidden).toBe(true);
    expect(right.classList.contains('wb-activity-bar--secondary')).toBe(true);
    expect(item(right, 'schedules').querySelector('.wb-badge-dot')).not.toBeNull();
    expect(shell.secondaryToggleState()).toEqual({ open: false, badge: true });
    expect(shell.panelActivities()).toEqual([]);

    shell.toggleSecondarySide();
    expect(right.hidden).toBe(false);
    expect(root.querySelector('.wb-shell')?.classList.contains('has-secondary-bar')).toBe(true);
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(shell.dock.getActivePartPanel('secondary')).toBe('schedules');
    expect(shell.isPartVisible('sidebar')).toBe(true);
    expect(shell.dock.getActivePartPanel('sidebar')).toBe('topics');
    expect(item(left, 'topics').classList.contains('is-active')).toBe(true);
    expect(item(right, 'schedules').classList.contains('is-active')).toBe(true);
    expect(shell.secondaryToggleState()).toEqual({ open: true, badge: true });
    // Only activities' views there: the part's header carries a title, not a tab strip.
    expect(root.querySelector<HTMLElement>('.wb-secondary .wb-part-tabs')!.hidden).toBe(true);
    expect(root.querySelector('.wb-secondary-head .wb-part-title')?.textContent).toBe('schedules');

    // A second click closes the secondary, with its bar, not the primary side bar.
    item(right, 'schedules').click();
    expect(shell.isPartVisible('secondary')).toBe(false);
    expect(right.hidden).toBe(true);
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

    // The editor's tab strip ends with the desktop's one toggle for the right side, kept in step with the drawer.
    expect(root.querySelector('.wb-group-head .wb-group-side')).toBeNull();
    const sideBtn = (): HTMLButtonElement | null => root.querySelector<HTMLButtonElement>('.wb-group-head .wb-group-bar-toggle');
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

  it('keeps a button of its own on a phone for a view moved into the panel, where no bar leads to it', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({ root, storage: makeMemoryStorage(), initialWidth: 390, initialHeight: 844 });
    shell.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    shell.views.register({ id: 'notes', title: 'Notes', part: 'panel', component: () => makePanel('n') });
    shell.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20 });
    shell.activity.register({ id: 'notes', title: 'Notes', icon: 'list', view: 'notes', order: 30 });
    shell.editors.register({ kind: 'task', title: () => 'Task', component: () => makePanel('task') });
    shell.editors.open('task', {});

    expect(shell.panelActivities().map((a) => [a.item.id, a.open])).toEqual([['notes', false]]);
    const sideBtns = Array.from(root.querySelectorAll<HTMLElement>('.wb-group-head .wb-group-side-btn'));
    expect(sideBtns.map((el) => el.dataset.sideView)).toEqual(['notes']);
    expect(root.querySelector('.wb-group-head .wb-group-bar-toggle')).not.toBeNull();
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

  it('opens a new tab beside the ones a stored layout brought back, never in the id of one of them', async () => {
    const storage = makeMemoryStorage();
    const start = (): WorkbenchShell => {
      const shell = new WorkbenchShell({
        root: document.createElement('div'),
        doc: document,
        storage,
        initialWidth: 1440,
        initialHeight: 900,
      });
      for (const kind of ['topic', 'file']) {
        shell.editors.register({
          kind,
          title: (input) => (input as { name: string }).name,
          component: () => makePanel(kind),
        });
      }
      return shell;
    };
    const tabs = (shell: WorkbenchShell): unknown[][] =>
      shell.dock.getGroups().map((g) => g.getPanelIds().map((id) => (shell.dock.getPanel(id)?.params as { name: string }).name));

    const before = start();
    before.editors.open('topic', { name: 'main' }, { id: 'topic:active' });
    before.editors.open('topic', { name: 'a' });
    before.editors.open('file', { name: 'f' });
    before.editors.open('topic', { name: 'b' }, { position: { group: before.dock.getActiveGroupId()!, direction: 'right' } });
    await Promise.resolve();
    expect(tabs(before)).toEqual([['main', 'a', 'f'], ['b']]);
    before.dispose();

    const after = start();
    expect(after.restoreLayout()).toBe(true);
    const restored = after.dock.getGroups().flatMap((g) => g.getPanelIds());
    const opened = [
      after.editors.open('topic', { name: 'c' }),
      after.editors.open('file', { name: 'g' }),
      after.editors.open('topic', { name: 'd' }),
      after.editors.open('topic', { name: 'e' }),
    ].map((ref) => ref!.id);
    expect(tabs(after)).toEqual([['main', 'a', 'f'], ['b', 'c', 'g', 'd', 'e']]);
    expect(new Set([...restored, ...opened]).size).toBe(8);

    // An id the caller gives is still that tab, before and after a reload.
    after.editors.open('topic', { name: 'other' }, { id: 'topic:active' });
    expect(tabs(after)).toEqual([['other', 'a', 'f'], ['b', 'c', 'g', 'd', 'e']]);
    after.dispose();
  });

  it("shows a topic's own window as the editor area alone, and never reads or writes the main window's layout", async () => {
    const storage = makeMemoryStorage();
    const register = (shell: WorkbenchShell): void => {
      shell.views.register({ id: 'topics', title: 'Topics', part: 'sidebar', component: () => makePanel('topics') });
      shell.activity.register({ id: 'topics', title: 'Topics', icon: 'chat', view: 'topics', order: 10 });
      shell.views.register({ id: 'notes', title: 'Notes', part: 'secondary', component: () => makePanel('notes') });
      shell.activity.register({ id: 'notes', title: 'Notes', icon: 'note', view: 'notes', order: 20 });
      shell.editors.register({ kind: 'topic', title: () => 'Topic', component: () => makePanel('topic-editor') });
      shell.tools.register({
        id: 'changes',
        title: 'Changes',
        icon: 'diff',
        defaultPart: 'secondary',
        available: () => true,
        component: () => makePanel('changes'),
      });
    };

    const main = new WorkbenchShell({ root: document.createElement('div'), storage, initialWidth: 1440, initialHeight: 900 });
    register(main);
    main.views.reveal('topics');
    main.editors.open('topic', { topicId: 't1' }, { id: 'topic:active' });
    main.editors.open('topic', { topicId: 't2' }, { id: 'ed:t2', position: { group: main.dock.getActiveGroupId()!, direction: 'right' } });
    expect(main.dock.getGroups().length).toBe(2);
    const saved = storage.getRaw(LAYOUT_STORAGE_KEY);
    expect(saved).not.toBeNull();
    main.dispose();

    const commands = new CommandRegistry();
    const root = document.createElement('div');
    const solo = new WorkbenchShell({ root, storage, commands, solo: true, initialWidth: 1440, initialHeight: 900 });
    register(solo);
    expect(solo.restoreLayout()).toBe(false);
    solo.views.reveal('topics');
    solo.editors.open('topic', { topicId: 't1' }, { id: 'topic:active' });

    expect(solo.isSolo()).toBe(true);
    expect(root.classList.contains('wb-solo')).toBe(true);
    expect(solo.dock.getGroups().length).toBe(1);
    expect(solo.isPartVisible('sidebar')).toBe(false);
    expect(solo.activityBar.element.hidden).toBe(true);
    expect(solo.secondaryActivityBar.element.hidden).toBe(true);
    expect(solo.secondaryToggleState()).toBeUndefined();
    expect(root.querySelector('.wb-group-bar-toggle')).toBeNull();
    expect(root.querySelector('.wb-shell')!.classList.contains('is-single-topic')).toBe(true);

    solo.setPartVisible('sidebar', true);
    await commands.execute(LAYOUT_COMMAND_IDS.toggleSidebar);
    expect(solo.isPartVisible('sidebar')).toBe(false);

    // The topic's own tools still open beside it.
    solo.tools.open('changes', { topicId: 't1' });
    expect(solo.isPartVisible('secondary')).toBe(true);
    expect(solo.secondaryActivityBar.element.hidden).toBe(true);

    solo.editors.open('topic', { topicId: 't1' }, { id: 'ed:t1b', position: { group: solo.dock.getActiveGroupId()!, direction: 'right' } });
    expect(solo.dock.getGroups().length).toBe(2);
    expect(root.querySelector('.wb-shell')!.classList.contains('is-single-topic')).toBe(false);
    solo.resetLayout();
    expect(solo.isPartVisible('sidebar')).toBe(false);
    expect(storage.getRaw(LAYOUT_STORAGE_KEY)).toBe(saved);

    solo.dispose();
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

  it('focuses an already-open topic tab across groups instead of opening a duplicate when no panel id is given', () => {
    const shell = new WorkbenchShell({
      root: document.createElement('div'),
      doc: document,
      storage: makeMemoryStorage(),
      initialWidth: 1440,
      initialHeight: 900,
    });
    shell.editors.register({
      kind: 'topic',
      title: (input) => `Topic ${(input as { topicId: string }).topicId}`,
      component: () => makePanel('topic'),
    });

    const mainRef = shell.editors.open('topic', { topicId: 't1' }, { id: 'topic:active' });
    const pinnedRef = shell.editors.open('topic', { topicId: 't2' }, { preview: false });
    expect(mainRef?.id).toBe('topic:active');
    expect(pinnedRef?.id).toBe('editor:topic:1');
    expect(shell.editors.active()?.id).toBe('editor:topic:1');

    // Re-opening t1 (currently in topic:active) focuses topic:active without creating a duplicate.
    const dupMain = shell.editors.open('topic', { topicId: 't1' }, { preview: false });
    expect(dupMain?.id).toBe('topic:active');
    expect(shell.editors.active()?.id).toBe('topic:active');
    expect(shell.dock.getGroups().flatMap((g) => g.getPanelIds())).toEqual(['topic:active', 'editor:topic:1']);

    // Split t2 into a second group, focus group 1 (t1), then re-open t2 without id: focuses group 2's t2 tab.
    shell.dock.movePanel('editor:topic:1', { group: shell.dock.getActiveGroupId()!, direction: 'right' });
    expect(shell.dock.getGroups()).toHaveLength(2);
    shell.editors.open('topic', { topicId: 't1' }, { preview: false });
    expect(shell.editors.active()?.id).toBe('topic:active');

    const dupPinned = shell.editors.open('topic', { topicId: 't2' }, { preview: false });
    expect(dupPinned?.id).toBe('editor:topic:1');
    expect(shell.editors.active()?.id).toBe('editor:topic:1');
    expect(shell.dock.getActiveTopicId()).toBe('t2');
    expect(shell.dock.getGroups().flatMap((g) => g.getPanelIds())).toEqual(['topic:active', 'editor:topic:1']);

    // Opening a brand-new topic t3 still creates a new independent tab.
    const freshRef = shell.editors.open('topic', { topicId: 't3' }, { preview: false });
    expect(freshRef?.id).toBe('editor:topic:2');
    expect(shell.editors.active()?.id).toBe('editor:topic:2');
    expect(shell.dock.getGroups().flatMap((g) => g.getPanelIds())).toEqual(['topic:active', 'editor:topic:1', 'editor:topic:2']);

    shell.dispose();
  });
});

describe('the side bars\' widths', () => {
  /** A page over one browser's storage: opened again at another width, it is the same browser. */
  function openPage(store: Map<string, string>, width: number, writes: string[] = []) {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const storage = new StorageService('', {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        writes.push(k);
        store.set(k, v);
      },
      removeItem: (k) => void store.delete(k),
    });
    const shell = new WorkbenchShell({ root, storage, initialWidth: width, initialHeight: 900 });
    shell.views.register({ id: 'topics', title: 'Topics', part: 'sidebar', component: () => makePanel('t') });
    shell.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => makePanel('s') });
    shell.activity.register({ id: 'topics', title: 'Topics', icon: 'chat', view: 'topics', order: 10 });
    shell.activity.register({ id: 'schedules', title: 'Scheduled', icon: 'clock', view: 'schedules', order: 20 });
    const restored = shell.restoreLayout();
    shell.views.reveal('topics', { openPart: !restored && shell.getMode() === 'desktop' });

    const sashes = root.querySelectorAll<HTMLElement>('.wb-splitview > .wb-sash');
    const edge = { left: sashes[0]!, right: sashes[1]! };
    const at = (type: string, clientX: number): MouseEvent => new MouseEvent(type, { bubbles: true, clientX });
    return {
      shell,
      /** Primary side bar, editor, secondary side bar, as drawn; 0 for a closed one. */
      widths: (): number[] =>
        [shell.sidebar.element, root.querySelector<HTMLElement>('.wb-center')!, shell.secondary.element].map((el) =>
          el.hidden ? 0 : parseInt(el.style.width, 10),
        ),
      drag(side: 'left' | 'right', dx: number, beforeRelease?: () => void): void {
        edge[side].dispatchEvent(at('pointerdown', 700));
        for (let i = 1; i <= 10; i++) window.dispatchEvent(at('pointermove', 700 + (dx * i) / 10));
        beforeRelease?.();
        window.dispatchEvent(at('pointerup', 700 + dx));
      },
      doubleClick: (side: 'left' | 'right') => edge[side].dispatchEvent(at('dblclick', 700)),
      close(): void {
        shell.dispose();
        root.remove();
      },
    };
  }

  function reopened(store: Map<string, string>, page: { close(): void }, width: number) {
    page.close();
    return openPage(store, width);
  }

  it('are saved as the edge is let go, once and not on every move, and come back on a reload', () => {
    const store = new Map<string, string>();
    const writes: string[] = [];
    let page = openPage(store, 1400, writes);
    writes.length = 0;
    page.drag('left', 110, () => expect(writes).toEqual([]));
    expect(writes.filter((k) => k === LAYOUT_STORAGE_KEY)).toHaveLength(1);
    expect(page.widths()).toEqual([374, 974, 0]);
    page = reopened(store, page, 1400);
    expect(page.widths()).toEqual([374, 974, 0]);
    page.close();
  });

  // 1400 − 2 × 52 leaves 1296 for the three, so every one of these ends with the secondary narrowed or
  // the editor under 640px: what the window would arrange by itself is not what the person left.
  it.each([
    ['the primary wider', 'left', 110, [374, 530, 392]],
    ['the primary so wide that opening the page would fold it', 'left', 176, [440, 464, 392]],
    ['the primary narrower', 'left', -64, [200, 704, 392]],
    ['the secondary wider', 'right', -100, [264, 540, 492]],
    ['the secondary narrower', 'right', 90, [264, 730, 302]],
  ] as const)('come back as they were left with both open: %s', (_name, side, dx, left) => {
    const store = new Map<string, string>();
    let page = openPage(store, 1400);
    page.shell.toggleView('schedules');
    expect(page.widths()).toEqual([264, 640, 392]);
    page.drag(side, dx);
    expect(page.widths()).toEqual(left);
    page = reopened(store, page, 1400);
    expect(page.widths()).toEqual(left);
    page.shell.layout(1400, 700);
    expect(page.widths()).toEqual(left);
    page.close();
  });

  it('go back to the default on a double-click, whichever side of it they were, and stay there', () => {
    const store = new Map<string, string>();
    let page = openPage(store, 1700);
    page.shell.toggleView('schedules');
    for (const dx of [110, -64]) {
      page.drag('left', dx);
      page.doubleClick('left');
      expect(page.widths()).toEqual([264, 852, 480]);
      page = reopened(store, page, 1700);
      expect(page.widths()).toEqual([264, 852, 480]);
    }
    page.drag('right', 180);
    expect(page.widths()).toEqual([264, 1032, 300]);
    page.doubleClick('right');
    page = reopened(store, page, 1700);
    expect(page.widths()).toEqual([264, 852, 480]);
    page.close();
  });

  it('are not the narrower ones a small window shows, saved or not, and are back when it widens', () => {
    const store = new Map<string, string>();
    let page = openPage(store, 1700);
    page.shell.toggleView('schedules');
    page.drag('right', -120);
    expect(page.widths()).toEqual([264, 732, 600]);

    page.shell.layout(1400, 900);
    expect(page.widths()).toEqual([264, 640, 392]);
    // Neither saving there, nor a click on the edge, nor moving the other edge makes 392 the person's.
    page.shell.saveLayout();
    page.drag('right', 0);
    page.drag('left', 36);
    expect(page.widths()).toEqual([300, 604, 392]);
    page = reopened(store, page, 1400);
    expect(page.widths()).toEqual([300, 604, 392]);
    page.shell.layout(1700, 900);
    expect(page.widths()).toEqual([300, 696, 600]);

    // Narrower than the window they were set in: the editor's 640px again, then the primary folds.
    page.shell.layout(1360, 900);
    expect(page.widths()).toEqual([300, 640, 316]);
    page.shell.layout(1300, 900);
    expect(page.widths()).toEqual([0, 596, 600]);
    page.shell.layout(1700, 900);
    expect(page.widths()).toEqual([300, 696, 600]);
    page.close();
  });

  it('survive a window too small for them and the editor, where the primary folds or is opened anyway', () => {
    const store = new Map<string, string>();
    const page = openPage(store, 1100);
    page.shell.toggleView('schedules');
    expect(page.widths()).toEqual([0, 516, 480]);
    page.shell.toggleView('schedules');
    expect(page.widths()).toEqual([264, 784, 0]);

    page.shell.layout(1800, 900);
    page.shell.toggleView('schedules');
    page.drag('left', 200);
    page.drag('right', -200);
    expect(page.widths()).toEqual([464, 552, 680]);
    page.shell.layout(1024, 900);
    expect(page.widths()).toEqual([0, 320, 600]);
    page.shell.setPartVisible('sidebar', true);
    expect(page.widths()).toEqual([336, 320, 264]);
    page.shell.layout(1800, 900);
    expect(page.widths()).toEqual([464, 552, 680]);
    page.close();

    // A view moved across opens the other side without the shell being asked for the room.
    const other = openPage(new Map(), 1100);
    other.shell.dock.movePanel('topics', { part: 'secondary' });
    other.shell.layout(1700, 900);
    expect(other.widths()).toEqual([264, 852, 480]);
    other.close();
  });

  it('are left alone by the same browser at a phone\'s width, drawers opened and all', () => {
    const store = new Map<string, string>();
    let page = openPage(store, 1700);
    page.shell.toggleView('schedules');
    page.drag('left', 110);
    page.drag('right', -40);
    expect(page.widths()).toEqual([374, 702, 520]);

    page = reopened(store, page, 390);
    for (const part of ['sidebar', 'secondary'] as const) {
      page.shell.setPartVisible(part, true);
      page.shell.setPartVisible(part, false);
    }
    page = reopened(store, page, 1700);
    page.shell.setPartVisible('sidebar', true);
    page.shell.setPartVisible('secondary', true);
    expect(page.widths()).toEqual([374, 702, 520]);
    page.close();
  });
});

describe('the title over a view', () => {
  const SIZE = { initialWidth: 1600, initialHeight: 900 };
  let lang: 'en' | 'zh' = 'en';
  const say = (en: string, zh: string) => () => (lang === 'en' ? en : zh);

  /** A shell with a view, a topic tool, a plugin's view that names itself, and an editor. */
  function build(storage: StorageService): { shell: WorkbenchShell; root: HTMLElement } {
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    const shell = new WorkbenchShell({ root, storage, ...SIZE });
    shell.views.register({ id: 'topics', title: say('Topics', '话题'), part: 'sidebar', component: () => makePanel('topics') });
    shell.views.register({
      id: 'weather',
      title: 'Weather',
      part: 'secondary',
      component: () => ({ ...makePanel('weather'), init: (_params, ctx) => ctx.api.setTitle('Weather: rain') }),
    });
    shell.tools.register({
      id: 'terminal',
      title: say('Terminal', '终端'),
      icon: 'terminal',
      defaultPart: 'panel',
      available: () => true,
      component: () => makePanel('terminal'),
    });
    shell.editors.register({ kind: 'topic', title: () => 'Topics', component: () => makePanel('topic') });
    return { shell, root };
  }
  const shown = (root: HTMLElement) => ({
    topics: root.querySelector('.wb-sidebar .wb-part-title')?.textContent,
    weather: root.querySelector('.wb-secondary .wb-part-title')?.textContent,
    terminal: root.querySelector('.wb-panel .wb-part-tab')?.textContent,
    editor: root.querySelector('.wb-tab-label')?.textContent,
  });
  const ZH = { topics: '话题', weather: 'Weather: rain', terminal: '终端', editor: 'Topics' };

  it('is asked for again when the language changes and when a stored layout comes back; no other title is', () => {
    lang = 'en';
    const storage = makeMemoryStorage();
    const { shell, root } = build(storage);
    shell.views.reveal('topics');
    shell.views.reveal('weather');
    shell.tools.open('terminal');
    shell.editors.open('topic', { topicId: 't1' }, { id: 'ed:t1' });
    expect(shown(root)).toEqual({ ...ZH, topics: 'Topics', terminal: 'Terminal' });
    const stored = storage.getRaw(LAYOUT_STORAGE_KEY)!;

    lang = 'zh';
    shell.refreshViewTitles();
    expect(shown(root)).toEqual(ZH);
    expect(JSON.parse(storage.getRaw(LAYOUT_STORAGE_KEY)!)).toEqual(
      JSON.parse(stored.replace('"title":"Topics"', '"title":"话题"').replace('"title":"Terminal"', '"title":"终端"')),
    );
    shell.dispose();

    const again = build(makeMemoryStorage({ [LAYOUT_STORAGE_KEY]: stored }));
    expect(again.shell.restoreLayout()).toBe(true);
    expect(shown(again.root)).toEqual(ZH);
    again.shell.dispose();
  });
});

describe('the names of the activities', () => {
  it("follow the language where they are given as functions; a plugin's own name stays, and so do the badges", () => {
    let lang: 'en' | 'zh' = 'en';
    const say = (en: string, zh: string) => () => (lang === 'en' ? en : zh);
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    const registry = new ContributionRegistry();
    const shell = new WorkbenchShell({ root, storage: makeMemoryStorage(), registry, initialWidth: 1600, initialHeight: 900 });
    const add = (id: string, part: 'sidebar' | 'secondary' | 'panel', title: string | (() => string), badge?: () => number | 'dot') => {
      registry.registerView({ id, title, part, component: () => makePanel(id) });
      registry.registerActivity({ id, title, icon: 'chat', view: id, ...(badge ? { badge } : {}) });
    };
    add('topics', 'sidebar', say('Topics', '话题'), () => 3);
    add('weather', 'sidebar', 'Weather');
    add('changes', 'secondary', say('Changes', '改动'), () => 'dot');
    add('notes', 'panel', say('Notes', '笔记'));
    shell.setPartVisible('secondary', true);
    shell.views.reveal('topics');

    const bar = (side: string) => [...root.querySelectorAll<HTMLButtonElement>(`${side} .wb-activity-item`)];
    const LEFT = '.wb-activity-bar:not(.wb-activity-bar--secondary)';
    const RIGHT = '.wb-activity-bar--secondary';
    const said = (b: HTMLButtonElement) => [b.querySelector('.wb-activity-label')?.textContent, b.title, b.getAttribute('aria-label')];
    const thrice = (...names: string[]) => names.map((n) => [n, n, n]);
    const badges = () => [...bar(LEFT), ...bar(RIGHT)].map((b) => b.querySelector('.wb-badge')?.className);
    expect(bar(LEFT).map(said)).toEqual(thrice('Topics', 'Weather', 'Notes'));
    expect(bar(RIGHT).map(said)).toEqual(thrice('Changes'));
    const drawn = [...bar(LEFT), ...bar(RIGHT)];
    const marked = badges();
    drawn[1]!.focus();

    lang = 'zh';
    shell.refreshViewTitles();
    expect(bar(LEFT).map(said)).toEqual(thrice('话题', 'Weather', '笔记'));
    expect(bar(RIGHT).map(said)).toEqual(thrice('改动'));
    // The same buttons, so the one the keyboard is on keeps it.
    expect([...bar(LEFT), ...bar(RIGHT)]).toEqual(drawn);
    expect(document.activeElement).toBe(drawn[1]);
    expect(badges()).toEqual(marked);
    expect(bar(LEFT)[0]!.getAttribute('aria-current')).toBe('page');

    // A phone: the bottom bar, and the button for a view kept in the panel, which no bar leads to there.
    shell.layout(390, 844);
    const tabs = () => [...root.querySelectorAll('.wb-sidebar .wb-stack-tab-label')].map((t) => t.textContent);
    const side = () => root.querySelector<HTMLButtonElement>('.wb-group-side-btn')?.title;
    shell.refreshMobileTabs();
    expect([tabs().slice(0, 2), side()]).toEqual([['话题', 'Weather'], '笔记']);
    lang = 'en';
    shell.refreshViewTitles();
    shell.refreshMobileTabs();
    expect(tabs().slice(0, 2)).toEqual(['Topics', 'Weather']);
    shell.dispose();
    registry.dispose();
  });

  it('keeps the active drawer panel un-hidden and both sidebars non-inert on mobile, while desktop still hides closed sidebars', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({
      root,
      storage: makeMemoryStorage(),
      initialWidth: 390,
      initialHeight: 844,
    });
    const topicsPanel = makePanel('topics');
    const starredPanel = makePanel('starred');
    const schedPanel = makePanel('schedules');
    shell.views.register({ id: 'topics', title: 'Topics', part: 'sidebar', component: () => topicsPanel });
    shell.views.register({ id: 'starred', title: 'Starred', part: 'sidebar', component: () => starredPanel });
    shell.views.register({ id: 'schedules', title: 'Scheduled', part: 'secondary', component: () => schedPanel });

    // Activate both drawers once so panels are mounted, then close them.
    shell.toggleView('topics');
    shell.toggleView('schedules');
    shell.closeMobileDrawers();

    // Closed on mobile: active panel stays un-hidden (no display:none toggle), inactive stays hidden, sidebars stay non-inert.
    expect(shell.isPartVisible('sidebar')).toBe(false);
    expect(shell.isPartVisible('secondary')).toBe(false);
    expect(topicsPanel.element.hidden).toBe(false);
    expect(schedPanel.element.hidden).toBe(false);
    expect(Boolean(shell.sidebar.element.inert)).toBe(false);
    expect(Boolean(shell.secondary.element.inert)).toBe(false);

    // Opening and closing the mobile drawers never toggles active panel.hidden or sidebar.inert.
    shell.setPartVisible('sidebar', true);
    expect(topicsPanel.element.hidden).toBe(false);
    expect(Boolean(shell.sidebar.element.inert)).toBe(false);
    shell.setPartVisible('sidebar', false);
    expect(topicsPanel.element.hidden).toBe(false);
    expect(Boolean(shell.sidebar.element.inert)).toBe(false);

    // Switching tabs in the drawer hides the inactive tab and keeps the new active tab un-hidden when closed.
    shell.toggleView('starred');
    shell.closeMobileDrawers();
    expect(topicsPanel.element.hidden).toBe(true);
    expect(starredPanel.element.hidden).toBe(false);

    // Desktop behavior is unchanged: closing a sidebar hides its active panel.
    shell.layout(1440, 900);
    shell.setPartVisible('sidebar', true);
    expect(starredPanel.element.hidden).toBe(false);
    shell.setPartVisible('sidebar', false);
    expect(starredPanel.element.hidden).toBe(true);
    shell.setPartVisible('secondary', false);
    expect(schedPanel.element.hidden).toBe(true);

    shell.dispose();
    root.remove();
  });
});

describe('leaving the page', () => {
  /** What the browser is told as it is about to reload or close: true when it is to ask first. */
  const wouldAsk = (): boolean => {
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };

  function openNotes(solo = false) {
    const shell = new WorkbenchShell({ root: document.createElement('div'), storage: makeMemoryStorage(), solo, initialWidth: 1440, initialHeight: 900 });
    const typed = new Set<string>();
    shell.editors.register({
      kind: 'note',
      title: () => 'Note',
      component: () => {
        let id = '';
        return { ...makePanel('note'), init: (_params, ctx) => void (id = ctx.id), unsaved: () => (typed.has(id) ? `Discard ${id}?` : null) };
      },
    });
    shell.editors.register({ kind: 'reader', title: () => 'Reader', component: () => makePanel('reader') });
    for (const id of ['one', 'two']) shell.editors.open('note', {}, { id });
    shell.editors.open('reader', {}, { id: 'three' });
    return { shell, typed };
  }

  it.each([false, true])('has the browser ask while any tab, in front or behind, holds something unsaved (a window of its own: %s)', (solo) => {
    const { shell, typed } = openNotes(solo);
    expect(wouldAsk()).toBe(false);

    typed.add('one');
    expect(shell.editors.active()?.id).toBe('three');
    expect(wouldAsk()).toBe(true);
    shell.dock.getPanel('one')!.focus();
    expect(wouldAsk()).toBe(true);

    typed.clear();
    expect(wouldAsk()).toBe(false);
    shell.dispose();
  });

  it('counts a tab in another group, one under a maximized group too, and none that is closed', () => {
    const { shell, typed } = openNotes();
    shell.dock.movePanel('one', { group: shell.dock.getActiveGroupId()!, direction: 'right' });
    shell.dock.getPanel('two')!.focus();
    typed.add('one');
    expect(shell.dock.getGroups()).toHaveLength(2);
    expect(wouldAsk()).toBe(true);
    shell.dock.maximizeGroup(shell.dock.getPanel('two')!.group);
    expect(wouldAsk()).toBe(true);

    shell.dock.removePanel('one');
    expect(wouldAsk()).toBe(false);

    typed.add('two');
    expect(wouldAsk()).toBe(true);
    shell.dispose();
    expect(wouldAsk()).toBe(false);
  });
});

describe('WorkbenchShell turn-diff side-by-side placement', () => {
  function createDiffShell(initialWidth: number) {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const shell = new WorkbenchShell({
      root,
      doc: document,
      storage: makeMemoryStorage(),
      initialWidth,
      initialHeight: 900,
    });
    shell.editors.register({
      kind: 'topic',
      title: (input) => `Topic ${(input as { topicId: string }).topicId}`,
      component: () => makePanel('topic'),
    });
    shell.editors.register({
      kind: 'diff',
      title: (input) => {
        const d = input as { path: string; ref?: string };
        return d.ref ? `${d.path} (${d.ref})` : `${d.path} (diff)`;
      },
      component: () => makePanel('diff'),
    });
    shell.editors.register({
      kind: 'file',
      title: (input) => (input as { path: string }).path,
      component: () => makePanel('file'),
    });
    return { shell, root };
  }

  function turnDiffInput(topicId: string, turn: number, path: string) {
    return {
      topicId,
      path,
      ref: `turn ${turn}`,
      source: {
        title: `Turn ${turn} changes`,
        fileUrl: `/api/turn-changes/file?t=${encodeURIComponent(topicId)}&turn=${turn}`,
      },
    };
  }

  it('reuses the topic’s existing turn-diff group across turns, re-splits once emptied, and ignores unrelated columns', () => {
    const { shell, root } = createDiffShell(1440);
    shell.editors.open('topic', { topicId: 't1' }, { id: 'topic:t1' });

    // Turn 1: splits right beside topic t1.
    shell.editors.open('diff', turnDiffInput('t1', 1, 'a.ts'), {
      position: { referencePanel: 'topic:t1', direction: 'right' },
      preview: false,
    });
    shell.editors.open('diff', turnDiffInput('t1', 1, 'b.ts'), { preview: false });
    expect(shell.dock.getGroups()).toHaveLength(2);
    const diffGroupId = shell.dock.getGroups()[1]!.id;
    expect(shell.dock.getGroupPanels(diffGroupId)).toHaveLength(2);

    // Focus back to topic t1, then open Turn 2 (multiple files) and Turn 3 (same path as Turn 1).
    shell.dock.getPanel('topic:t1')!.focus();
    shell.editors.open('diff', turnDiffInput('t1', 2, 'c.ts'), {
      position: { referencePanel: 'topic:t1', direction: 'right' },
      preview: false,
    });
    shell.editors.open('diff', turnDiffInput('t1', 2, 'd.ts'), { preview: false });
    shell.dock.getPanel('topic:t1')!.focus();
    shell.editors.open('diff', turnDiffInput('t1', 3, 'a.ts'), {
      position: { referencePanel: 'topic:t1', direction: 'right' },
      preview: false,
    });

    expect(shell.dock.getGroups()).toHaveLength(2);
    const diffPanels = shell.dock.getGroupPanels(diffGroupId).map((id) => shell.dock.getPanel(id)!.params as { path: string; ref: string });
    expect(diffPanels.map((p) => `${p.path}@${p.ref}`)).toEqual([
      'a.ts@turn 1',
      'b.ts@turn 1',
      'c.ts@turn 2',
      'd.ts@turn 2',
      'a.ts@turn 3',
    ]);

    // Close every tab in the turn-diff group; opening an unrelated column next must not be hijacked.
    for (const id of [...shell.dock.getGroupPanels(diffGroupId)]) shell.dock.removePanel(id);
    expect(shell.dock.getGroups()).toHaveLength(1);

    shell.editors.open('file', { path: 'notes.md' }, {
      id: 'file:notes',
      position: { referencePanel: 'topic:t1', direction: 'right' },
    });
    shell.editors.open('diff', { topicId: 't1', path: 'work.ts', ref: 'working' }, {
      id: 'diff:working',
      position: { referencePanel: 'file:notes', direction: 'within' },
    });
    expect(shell.dock.getGroups()).toHaveLength(2);
    const unrelatedGroupId = shell.dock.getGroups()[1]!.id;

    // Opening Turn 4 splits a fresh turn-diff column beside t1 without touching the unrelated column.
    shell.dock.getPanel('topic:t1')!.focus();
    shell.editors.open('diff', turnDiffInput('t1', 4, 'e.ts'), {
      position: { referencePanel: 'topic:t1', direction: 'right' },
      preview: false,
    });
    expect(shell.dock.getGroups()).toHaveLength(3);
    expect(shell.dock.getGroupPanels(unrelatedGroupId)).toEqual(['file:notes', 'diff:working']);

    // Manual split on the diff tab still creates a new column.
    const turn4PanelId = shell.dock.getGroups()[1]!.getPanelIds()[0]!;
    shell.editors.open('diff', turnDiffInput('t1', 4, 'f.ts'), { preview: false });
    shell.dock.movePanel(turn4PanelId, { group: shell.dock.getGroups()[1]!.id, direction: 'right' });
    expect(shell.dock.getGroups()).toHaveLength(4);

    shell.dispose();
    root.remove();
  });

  it('opens turn diffs as tabs in the current group on phone layout and keeps the topic reachable', () => {
    const { shell, root } = createDiffShell(390);
    expect(shell.getMode()).toBe('mobile');
    expect(shell.dock.getAllowSplit()).toBe(false);

    shell.editors.open('topic', { topicId: 't1' }, { id: 'topic:t1' });
    shell.editors.open('diff', turnDiffInput('t1', 1, 'a.ts'), {
      position: { referencePanel: 'topic:t1', direction: 'right' },
      preview: false,
    });
    shell.editors.open('diff', turnDiffInput('t1', 2, 'b.ts'), {
      position: { referencePanel: 'topic:t1', direction: 'right' },
      preview: false,
    });

    expect(shell.dock.getGroups()).toHaveLength(1);
    const mainPanels = shell.dock.getGroups()[0]!.getPanelIds();
    expect(mainPanels).toHaveLength(3);
    expect(mainPanels[0]).toBe('topic:t1');

    shell.dock.getPanel('topic:t1')!.focus();
    expect(shell.editors.active()?.id).toBe('topic:t1');

    shell.dispose();
    root.remove();
  });
});

describe('mobile/touch soft-keyboard focus suppression', () => {
    function makeInputPanel(kind: 'input' | 'textarea' | 'contenteditable'): {
      component: PanelComponent;
      field: HTMLElement;
    } {
      const element = document.createElement('div');
      let field: HTMLElement;
      if (kind === 'input') {
        const input = document.createElement('input');
        input.type = 'search';
        field = input;
      } else if (kind === 'textarea') {
        field = document.createElement('textarea');
      } else {
        const div = document.createElement('div');
        div.setAttribute('contenteditable', 'true');
        div.tabIndex = 0;
        field = div;
      }
      element.appendChild(field);
      return {
        field,
        component: {
          element,
          init: vi.fn(),
          focus: () => field.focus(),
          dispose: vi.fn(),
        },
      };
    }

    function isSoftKeyboardTarget(el: Element | null): boolean {
      if (!el) return false;
      const tag = el.tagName.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
      return (el as HTMLElement).isContentEditable || el.getAttribute('contenteditable') === 'true';
    }

    it('keeps focus on panel containers instead of inputs when revealing and re-tapping views in mobile mode', () => {
      document.body.innerHTML = '<div id="workbench-root"></div>';
      const registry = new ContributionRegistry();
      const shell = mountWorkbench(document, {
        storage: makeMemoryStorage(),
        registry,
        initialWidth: 390,
        initialHeight: 844,
      })!;
      expect(shell.getMode()).toBe('mobile');

      const topics = makeInputPanel('input');
      const history = makeInputPanel('input');
      const pluginView = makeInputPanel('contenteditable');
      const noteEditor = makeInputPanel('textarea');

      registry.registerView({ id: 'topics', title: 'Topics', part: 'sidebar', component: () => topics.component });
      registry.registerView({ id: 'history', title: 'History', part: 'sidebar', component: () => history.component });
      registry.registerView({ id: 'gwp:demo', title: 'Demo Plugin', part: 'secondary', component: () => pluginView.component });
      registry.registerEditor({ kind: 'note', title: () => 'Note', component: () => noteEditor.component });

      for (const [id, panel] of [
        ['topics', topics],
        ['history', history],
        ['gwp:demo', pluginView],
      ] as const) {
        shell.views.reveal(id);
        expect(isSoftKeyboardTarget(document.activeElement)).toBe(false);
        // Second reveal hits existing.focus() -> dock focus path.
        shell.views.reveal(id);
        expect(isSoftKeyboardTarget(document.activeElement)).toBe(false);
        expect(document.activeElement).toBe(panel.component.element);
        expect(panel.component.element.getAttribute('tabindex')).toBe('-1');
      }

      // Switching back to an already-created view also focuses container, never the input.
      shell.views.reveal('topics');
      expect(document.activeElement).toBe(topics.component.element);
      expect(isSoftKeyboardTarget(document.activeElement)).toBe(false);

      // Editor panel focus in mobile mode focuses container, never textarea.
      const editorRef = shell.editors.open('note', {}, { id: 'note:1' })!;
      editorRef.focus();
      expect(document.activeElement).toBe(noteEditor.component.element);
      expect(isSoftKeyboardTarget(document.activeElement)).toBe(false);

      // Direct user tap/focus on the search box still works.
      shell.views.reveal('topics');
      topics.field.focus();
      expect(document.activeElement).toBe(topics.field);

      shell.dispose();
    });

    it('suppresses auto input focus when primary pointer is coarse even at desktop width', () => {
      const origMatchMedia = window.matchMedia;
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: vi.fn((q: string) => ({ matches: q === '(pointer: coarse)' })),
      });
      try {
        document.body.innerHTML = '<div id="workbench-root"></div>';
        const registry = new ContributionRegistry();
        const shell = mountWorkbench(document, {
          storage: makeMemoryStorage(),
          registry,
          initialWidth: 1400,
          initialHeight: 900,
        })!;
        expect(shell.getMode()).toBe('desktop');

        const topics = makeInputPanel('input');
        registry.registerView({ id: 'topics', title: 'Topics', part: 'sidebar', component: () => topics.component });

        shell.views.reveal('topics');
        shell.views.reveal('topics');
        expect(document.activeElement).toBe(topics.component.element);
        expect(isSoftKeyboardTarget(document.activeElement)).toBe(false);

        shell.dispose();
      } finally {
        Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia });
      }
    });

    it('keeps desktop behavior: revealing views and focusing editors focuses their inputs directly', () => {
      document.body.innerHTML = '<div id="workbench-root"></div>';
      const registry = new ContributionRegistry();
      const shell = mountWorkbench(document, {
        storage: makeMemoryStorage(),
        registry,
        initialWidth: 1400,
        initialHeight: 900,
      })!;
      expect(shell.getMode()).toBe('desktop');

      const topics = makeInputPanel('input');
      const history = makeInputPanel('input');
      const pluginView = makeInputPanel('contenteditable');
      const noteEditor = makeInputPanel('textarea');

      registry.registerView({ id: 'topics', title: 'Topics', part: 'sidebar', component: () => topics.component });
      registry.registerView({ id: 'history', title: 'History', part: 'sidebar', component: () => history.component });
      registry.registerView({ id: 'gwp:demo', title: 'Demo Plugin', part: 'secondary', component: () => pluginView.component });
      registry.registerEditor({ kind: 'note', title: () => 'Note', component: () => noteEditor.component });

      for (const [id, panel] of [
        ['topics', topics],
        ['history', history],
        ['gwp:demo', pluginView],
      ] as const) {
        shell.views.reveal(id);
        shell.views.reveal(id);
        expect(document.activeElement).toBe(panel.field);
      }

      const editorRef = shell.editors.open('note', {}, { id: 'note:1' })!;
      editorRef.focus();
      expect(document.activeElement).toBe(noteEditor.field);

      shell.dispose();
    });
  });
