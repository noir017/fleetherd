// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RowMenus } from './row-menu.js';

function pointer(type: string, init: MouseEventInit & { pointerType?: string; pointerId?: number } = {}): MouseEvent {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  Object.defineProperty(ev, 'pointerId', { value: init.pointerId ?? 1 });
  Object.defineProperty(ev, 'pointerType', { value: init.pointerType ?? 'touch' });
  return ev;
}

function setup(phone: boolean) {
  document.body.innerHTML = '<div id="list"><div class="row" data-id="a" tabindex="0">a<button data-more>…</button></div><p>empty</p></div>';
  const container = document.getElementById('list')!;
  const row = container.querySelector<HTMLElement>('.row')!;
  const rowClick = vi.fn();
  row.addEventListener('click', rowClick);
  const picked = vi.fn();
  const menuFor = vi.fn((r: HTMLElement | null) => ({
    title: r?.dataset.id ?? 'here',
    entries: [{ id: 'open', label: 'Open', onSelect: () => picked(r?.dataset.id ?? 'here') }],
  }));
  const menus = new RowMenus({ container, rowSelector: '.row', moreSelector: '[data-more]', phone: () => phone, menuFor });
  const menu = (): HTMLElement | null => document.querySelector<HTMLElement>('.fh-menu:not([hidden])');
  const sheet = (): HTMLElement | null => document.querySelector<HTMLElement>('.fh-sheet');
  return { container, row, rowClick, picked, menuFor, menus, menu, sheet };
}

describe('row menus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('opens on a right click, on a row or on the empty area', () => {
    const h = setup(false);
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 });
    h.row.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    h.menu()!.querySelector<HTMLButtonElement>('[data-menu-id="open"]')!.click();
    expect(h.picked).toHaveBeenLastCalledWith('a');
    expect(h.menu()).toBeNull();
    h.container.querySelector('p')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    h.menu()!.querySelector<HTMLButtonElement>('[data-menu-id="open"]')!.click();
    expect(h.picked).toHaveBeenLastCalledWith('here');
    h.menus.dispose();
  });

  it('opens beside the row for the menu key, whose event carries no pointer position', () => {
    const h = setup(false);
    h.row.getBoundingClientRect = () => ({ left: 40, right: 240, top: 100, bottom: 126 }) as DOMRect;
    h.row.focus();
    h.row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 0, clientY: 0 }));
    expect(h.menu()!.style.top).toBe('126px');
    h.menus.dispose();
  });

  it('opens from the more button without acting on the row, and closes from it again', () => {
    const h = setup(false);
    const more = h.row.querySelector<HTMLButtonElement>('[data-more]')!;
    const rowKey = vi.fn();
    h.row.addEventListener('keydown', rowKey);
    more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(rowKey).not.toHaveBeenCalled();
    more.click();
    expect(h.menu()).not.toBeNull();
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(h.rowClick).not.toHaveBeenCalled();
    more.click();
    expect(h.menu()).toBeNull();
    h.menus.dispose();
  });

  it('opens a sheet on a long press, whose end is not a tap on the row', () => {
    const h = setup(true);
    h.row.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 10 }));
    vi.advanceTimersByTime(499);
    expect(h.sheet()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(h.sheet()?.textContent).toContain('Open');
    // Android's own event for the same press: no second menu, and none of the browser's.
    const native = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    h.row.dispatchEvent(native);
    expect(native.defaultPrevented).toBe(true);
    expect(h.menuFor).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    h.row.dispatchEvent(pointer('pointerup'));
    h.row.click();
    expect(h.rowClick).not.toHaveBeenCalled();
    h.row.click();
    expect(h.rowClick).toHaveBeenCalledTimes(1);
    h.menus.dispose();
  });

  it('does not pick from the sheet that came up under the finger, until the next press', () => {
    const h = setup(true);
    h.row.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 10 }));
    vi.advanceTimersByTime(900);
    const option = h.sheet()!.querySelector<HTMLButtonElement>('.fh-sheet-option')!;
    // The browser aims the click of the lift at whatever is under the finger by then.
    h.row.dispatchEvent(pointer('pointerup'));
    option.click();
    expect(h.picked).not.toHaveBeenCalled();
    expect(h.sheet()).not.toBeNull();
    h.menus.dispose();

    const quick = setup(true);
    quick.row.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 10 }));
    vi.advanceTimersByTime(900);
    quick.row.dispatchEvent(pointer('pointerup'));
    const chosen = quick.sheet()!.querySelector<HTMLButtonElement>('.fh-sheet-option')!;
    chosen.dispatchEvent(pointer('pointerdown'));
    chosen.click();
    expect(quick.picked).toHaveBeenCalledWith('a');
    quick.menus.dispose();
  });

  it('opens on what a repaint put under the finger, and not outside its own list', () => {
    const h = setup(true);
    const under = vi.fn<() => Element | null>();
    Object.defineProperty(document, 'elementFromPoint', { value: under, configurable: true });
    const repaint = (id: string): Element => {
      h.container.querySelector('.row')!.outerHTML = `<div class="row" data-id="${id}">${id}</div>`;
      return h.container.querySelector('.row')!;
    };
    h.row.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 10 }));
    under.mockReturnValue(document.body);
    const next = repaint('b');
    vi.advanceTimersByTime(500);
    expect(h.menuFor).not.toHaveBeenCalled();
    next.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 10 }));
    under.mockReturnValue(repaint('c'));
    vi.advanceTimersByTime(500);
    expect(h.sheet()?.textContent).toContain('c');
    expect(under).toHaveBeenLastCalledWith(10, 10);
    Reflect.deleteProperty(document, 'elementFromPoint');
    h.menus.dispose();
  });

  it('leaves a mouse alone where only a finger opens the menus, and needs no more button', () => {
    document.body.innerHTML = '<div id="list"><p>see <a href="#x">x</a></p></div>';
    const container = document.getElementById('list')!;
    const link = container.querySelector('a')!;
    const menus = new RowMenus({
      container,
      rowSelector: 'a[href]',
      phone: () => true,
      fromTouch: (ev) => (ev as PointerEvent).pointerType === 'touch',
      menuFor: (row) => (row ? { title: 'x', entries: [{ id: 'copy', label: 'Copy', onSelect: () => {} }] } : null),
    });
    const sheet = (): Element | null => document.querySelector('.fh-sheet');
    link.dispatchEvent(pointer('pointerdown', { pointerType: 'mouse' }));
    vi.advanceTimersByTime(600);
    const right = pointer('contextmenu', { pointerType: 'mouse' });
    link.dispatchEvent(right);
    expect(right.defaultPrevented).toBe(false);
    // Plain text keeps the browser's own long press.
    const onText = pointer('contextmenu');
    container.querySelector('p')!.dispatchEvent(onText);
    expect(onText.defaultPrevented).toBe(false);
    expect(sheet()).toBeNull();
    link.dispatchEvent(pointer('pointerdown'));
    vi.advanceTimersByTime(500);
    expect(sheet()).not.toBeNull();
    menus.dispose();
  });

  it('is not a long press when the finger moves away or lifts, or the pointer is a mouse', () => {
    const h = setup(true);
    h.row.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 10 }));
    h.row.dispatchEvent(pointer('pointermove', { clientX: 10, clientY: 30 }));
    vi.advanceTimersByTime(600);
    h.row.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 10 }));
    h.row.dispatchEvent(pointer('pointerup'));
    vi.advanceTimersByTime(600);
    expect(h.sheet()).toBeNull();
    h.menus.dispose();
    const desk = setup(false);
    desk.row.dispatchEvent(pointer('pointerdown', { pointerType: 'mouse' }));
    vi.advanceTimersByTime(600);
    expect(desk.menu()).toBeNull();
    desk.menus.dispose();
  });
});
