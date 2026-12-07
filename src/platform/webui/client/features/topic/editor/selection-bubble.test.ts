// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MenuEntry } from '../../../components/index.js';
import { createSelectionBubble, placeSelectionBubble, type SelectionBubbleController } from './selection-bubble.js';

const VIEW = { width: 1000, height: 800 };
const AREA = { left: 0, right: 1000, top: 50, bottom: 700 };
const SIZE = { width: 120, height: 30 };
const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

describe('placeSelectionBubble', () => {
  it('puts the bar above the selection with a mouse, centred on its first line', () => {
    const pos = placeSelectionBubble([box(200, 300, 400, 320), box(100, 320, 300, 340)], SIZE, AREA, VIEW, false);
    expect(pos).toEqual({ left: 240, top: 300 - 30 - 8 });
  });

  it('drops below the selection with a mouse when there is no room above', () => {
    const pos = placeSelectionBubble([box(200, 60, 400, 80)], SIZE, AREA, VIEW, false);
    expect(pos?.top).toBe(80 + 8);
  });

  it('goes below the last line on touch, clear of the native handles, and above when there is no room', () => {
    const below = placeSelectionBubble([box(200, 300, 400, 320), box(100, 320, 300, 340)], SIZE, AREA, VIEW, true);
    expect(below).toEqual({ left: 140, top: 340 + 30 });
    const above = placeSelectionBubble([box(200, 640, 400, 660)], SIZE, AREA, VIEW, true);
    expect(above!.top).toBeLessThan(640 - 30);
  });

  it('stays inside the viewport and hides once the selection scrolls out of the log', () => {
    expect(placeSelectionBubble([box(0, 300, 10, 320)], SIZE, AREA, VIEW, false)?.left).toBe(6);
    expect(placeSelectionBubble([box(990, 300, 1000, 320)], SIZE, AREA, VIEW, false)?.left).toBe(1000 - 120 - 6);
    expect(placeSelectionBubble([box(200, 10, 400, 30)], SIZE, AREA, VIEW, false)).toBeNull();
    expect(placeSelectionBubble([box(200, 720, 400, 740)], SIZE, AREA, VIEW, false)).toBeNull();
  });
});

describe('selection bubble', () => {
  let log: HTMLElement;
  let outside: HTMLElement;
  let bubble: SelectionBubbleController;
  let ran: string[];
  let entries: readonly MenuEntry[] | null;

  const pointer = (type: string, target: EventTarget, pointerType: string): void => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'pointerType', { value: pointerType });
    Object.defineProperty(ev, 'button', { value: 0 });
    target.dispatchEvent(ev);
  };

  const select = (node: Node, start: number, end: number, endNode: Node = node): void => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(endNode, end);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  };

  const textOf = (sel: string): Node => log.querySelector(sel)!.firstChild!;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    log = document.createElement('div');
    log.innerHTML =
      '<div class="m" data-k="1:a"><div class="b"><p id="pa">Alpha beta gamma</p></div>' +
      '<div class="msg-actions"><button type="button">Copy</button></div></div>' +
      '<div class="m" data-k="1:b"><div class="b"><p id="pb">Second message</p></div></div>';
    outside = document.createElement('p');
    outside.textContent = 'Outside the log';
    document.body.append(log, outside);
    ran = [];
    entries = null;
    bubble = createSelectionBubble({
      log,
      doc: document,
      win: window,
      ariaLabel: 'Selected text actions',
      doneIcon: '<svg class="ic ic-check"></svg>',
      getEntries: (msgEl, text) =>
        entries ?? [
          {
            id: 'quote',
            label: 'Quote',
            icon: '<svg class="ic ic-undo"></svg>',
            onSelect: () => ran.push(`quote:${msgEl.dataset.k}:${text}`),
          },
          { id: 'copy', label: 'Copy', icon: '<svg class="ic ic-copy"></svg>', onSelect: () => ran.push(`copy:${text}`) },
        ],
    });
  });

  afterEach(() => {
    bubble.dispose();
    window.getSelection()?.removeAllRanges();
    vi.useRealTimers();
  });

  it('shows once a selection inside one message settles, and runs an action on the selected text', () => {
    select(textOf('#pa'), 6, 10);
    expect(bubble.isVisible()).toBe(false);
    vi.advanceTimersByTime(200);
    expect(bubble.isVisible()).toBe(true);
    const labels = Array.from(bubble.el.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(labels).toEqual(['Quote', 'Copy']);
    expect(bubble.el.getAttribute('role')).toBe('toolbar');

    const mousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    bubble.el.querySelector('[data-sel-id="copy"]')!.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
    bubble.el.querySelector<HTMLButtonElement>('[data-sel-id="copy"]')!.click();
    expect(ran).toEqual(['copy:beta']);
    expect(bubble.el.querySelector('[data-sel-id="copy"]')!.classList.contains('is-done')).toBe(true);
    expect(bubble.el.querySelector('[data-sel-id="copy"] .ic-check')).not.toBeNull();

    vi.advanceTimersByTime(800);
    expect(bubble.isVisible()).toBe(false);
    expect(window.getSelection()!.isCollapsed).toBe(true);

    select(textOf('#pa'), 0, 5);
    vi.advanceTimersByTime(200);
    const again = bubble.el.querySelector('[data-sel-id="copy"]')!;
    expect(again.classList.contains('is-done')).toBe(false);
    expect(again.querySelector('.ic-copy')).not.toBeNull();
  });

  it('shows nothing for a selection across messages, outside the log, or with no actions', () => {
    select(textOf('#pa'), 0, 6, textOf('#pb'));
    vi.advanceTimersByTime(200);
    expect(bubble.isVisible()).toBe(false);

    const range = document.createRange();
    range.selectNodeContents(outside);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    vi.advanceTimersByTime(200);
    expect(bubble.isVisible()).toBe(false);

    entries = [];
    select(textOf('#pa'), 6, 10);
    vi.advanceTimersByTime(200);
    expect(bubble.isVisible()).toBe(false);
  });

  it('waits for a mouse drag to end, and hides on Escape or when the selection collapses', () => {
    pointer('pointerdown', textOf('#pa').parentNode!, 'mouse');
    select(textOf('#pa'), 0, 5);
    vi.advanceTimersByTime(500);
    expect(bubble.isVisible()).toBe(false);
    pointer('pointerup', textOf('#pa').parentNode!, 'mouse');
    vi.advanceTimersByTime(200);
    expect(bubble.isVisible()).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(bubble.isVisible()).toBe(false);

    select(textOf('#pa'), 0, 5);
    vi.advanceTimersByTime(200);
    expect(bubble.isVisible()).toBe(true);
    window.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    expect(bubble.isVisible()).toBe(false);
  });

  it('keeps the bar under a touch press even when the tap clears the selection first', () => {
    pointer('pointerdown', textOf('#pa').parentNode!, 'touch');
    select(textOf('#pa'), 11, 16);
    vi.advanceTimersByTime(200);
    expect(bubble.isVisible()).toBe(false);
    vi.advanceTimersByTime(200);
    expect(bubble.isVisible()).toBe(true);

    const btn = bubble.el.querySelector<HTMLButtonElement>('[data-sel-id="quote"]')!;
    pointer('pointerdown', btn, 'touch');
    window.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    pointer('pointerup', btn, 'touch');
    expect(bubble.isVisible()).toBe(true);
    btn.click();
    expect(ran).toEqual(['quote:1:a:gamma']);
  });

  it('is removed from the page on dispose', () => {
    expect(document.body.contains(bubble.el)).toBe(true);
    bubble.dispose();
    expect(document.body.contains(bubble.el)).toBe(false);
  });
});
