// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Emitter } from '../../base/event.js';
import { createActionBar, createSidebarActionBarHost } from './index.js';

describe('components/actionbar', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders variants, tooltips, disabled/active states, and dispatches click callbacks', () => {
    const onSave = vi.fn();
    const onAction = vi.fn();
    const bar = createActionBar({
      ariaLabel: 'Editor actions',
      items: [
        { id: 'save', label: 'Save', variant: 'primary', title: 'Save file', onClick: onSave },
        { id: 'cancel', label: 'Cancel', variant: 'secondary' },
        { id: 'more', icon: '<svg class="ic"></svg>', title: 'More' },
      ],
      onAction,
    });
    document.body.appendChild(bar.el);

    const saveBtn = bar.el.querySelector<HTMLButtonElement>('[data-action-id="save"]')!;
    const moreBtn = bar.el.querySelector<HTMLButtonElement>('[data-action-id="more"]')!;
    expect(saveBtn.classList.contains('fh-btn--primary')).toBe(true);
    expect(moreBtn.classList.contains('fh-btn--icon')).toBe(true);
    expect(moreBtn.getAttribute('aria-label')).toBe('More');

    saveBtn.click();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith('save', expect.objectContaining({ type: 'click' }));

    bar.setDisabled('save', true);
    expect(saveBtn.disabled).toBe(true);

    bar.setActive('more', true);
    expect(moreBtn.classList.contains('is-active')).toBe(true);
    expect(moreBtn.getAttribute('aria-pressed')).toBe('true');

    bar.dispose();
  });

  it('hosts a view ActionBar in .wb-sidebar-head > .wb-part-actions while visible and cleans up on hide/switch/dispose', () => {
    const sidebar = document.createElement('aside');
    sidebar.className = 'wb-sidebar';
    const head = document.createElement('div');
    head.className = 'wb-part-head wb-sidebar-head';
    const actions = document.createElement('div');
    actions.className = 'wb-part-actions';
    const body = document.createElement('div');
    body.className = 'wb-sidebar-body';
    head.appendChild(actions);
    sidebar.append(head, body);
    document.body.appendChild(sidebar);

    const viewA = document.createElement('div');
    const viewB = document.createElement('div');
    const fallbackB = document.createElement('div');
    viewB.appendChild(fallbackB);
    body.append(viewA, viewB);

    const barA = createActionBar({ items: [{ id: 'a.refresh', title: 'Refresh A' }] });
    const barB = createActionBar({ items: [{ id: 'b.refresh', title: 'Refresh B' }] });
    const visA = new Emitter<boolean>();
    const visB = new Emitter<boolean>();

    const hostA = createSidebarActionBarHost({
      viewEl: viewA,
      actionBarEl: barA.el,
      api: { isVisible: true, onDidVisibilityChange: visA.event },
    });
    const hostB = createSidebarActionBarHost({
      viewEl: viewB,
      actionBarEl: barB.el,
      fallbackHost: fallbackB,
      api: { isVisible: false, onDidVisibilityChange: visB.event },
    });

    expect(hostA.isHostedInTitleBar()).toBe(true);
    expect(actions.querySelectorAll('[data-action-id]').length).toBe(1);
    expect(actions.querySelector('[data-action-id="a.refresh"]')).not.toBeNull();
    expect(fallbackB.contains(barB.el)).toBe(true);
    expect(fallbackB.hidden).toBe(false);

    // Switch from A to B
    visA.fire(false);
    visB.fire(true);
    expect(hostA.isHostedInTitleBar()).toBe(false);
    expect(hostB.isHostedInTitleBar()).toBe(true);
    expect(actions.querySelector('[data-action-id="a.refresh"]')).toBeNull();
    expect(actions.querySelector('[data-action-id="b.refresh"]')).not.toBeNull();
    expect(fallbackB.hidden).toBe(true);

    // Dispose B removes its bar from the title bar
    hostB.dispose();
    expect(actions.querySelector('[data-action-id="b.refresh"]')).toBeNull();
    expect(actions.children.length).toBe(0);

    hostA.dispose();
    barA.dispose();
    barB.dispose();
    visA.dispose();
    visB.dispose();
  });

  it('drops inactive lazy-wrapped views in mobile left and right drawers while keeping the active view actions when closed', () => {
    const root = document.createElement('div');
    root.className = 'wb-root';
    root.dataset.wbMode = 'mobile';
    document.body.appendChild(root);

    for (const partClass of ['wb-sidebar', 'wb-secondary'] as const) {
      const part = document.createElement('aside');
      part.className = partClass;
      const head = document.createElement('div');
      head.className = `wb-part-head ${partClass}-head`;
      const actions = document.createElement('div');
      actions.className = 'wb-part-actions';
      const body = document.createElement('div');
      body.className = `wb-part-body ${partClass}-body`;
      head.appendChild(actions);
      part.append(head, body);
      root.appendChild(part);

      const lazyA = document.createElement('div');
      lazyA.className = 'wb-lazy-host';
      const viewA = document.createElement('div');
      lazyA.appendChild(viewA);

      const lazyB = document.createElement('div');
      lazyB.className = 'wb-lazy-host';
      lazyB.hidden = true;
      const viewB = document.createElement('div');
      lazyB.appendChild(viewB);

      body.append(lazyA, lazyB);

      const barA = createActionBar({ items: [{ id: 'a.refresh', title: 'Refresh A' }, { id: 'a.new', title: 'New A' }] });
      const barB = createActionBar({ items: [{ id: 'b.refresh', title: 'Refresh B' }] });
      const visA = new Emitter<boolean>();
      const visB = new Emitter<boolean>();

      const hostA = createSidebarActionBarHost({
        viewEl: viewA,
        actionBarEl: barA.el,
        api: { isVisible: true, onDidVisibilityChange: visA.event },
      });
      const hostB = createSidebarActionBarHost({
        viewEl: viewB,
        actionBarEl: barB.el,
        api: { isVisible: false, onDidVisibilityChange: visB.event },
      });

      const actionIds = () =>
        Array.from(actions.querySelectorAll<HTMLElement>('[data-action-id]')).map((el) => el.dataset.actionId);

      expect(actionIds()).toEqual(['a.refresh', 'a.new']);

      // Switch to B: engine hides lazyA wrapper, not viewA itself.
      lazyA.hidden = true;
      lazyB.hidden = false;
      visA.fire(false);
      visB.fire(true);
      expect(hostA.isHostedInTitleBar()).toBe(false);
      expect(hostB.isHostedInTitleBar()).toBe(true);
      expect(actionIds()).toEqual(['b.refresh']);

      // Close drawer: part is hidden, active lazyB stays un-hidden, B's actions stay without A's.
      part.hidden = true;
      visB.fire(false);
      expect(hostB.isHostedInTitleBar()).toBe(true);
      expect(actionIds()).toEqual(['b.refresh']);

      // Switch to a view with no action bar (e.g. More): lazyB is hidden, title bar becomes empty.
      part.hidden = false;
      lazyB.hidden = true;
      visB.fire(false);
      expect(hostB.isHostedInTitleBar()).toBe(false);
      expect(actionIds()).toEqual([]);

      hostA.dispose();
      hostB.dispose();
      barA.dispose();
      barB.dispose();
      visA.dispose();
      visB.dispose();
      part.remove();
    }
  });
});
