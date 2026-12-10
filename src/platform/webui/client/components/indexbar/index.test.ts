// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import { compareIndexLabels, createIndexBar, indexKeyOf } from './index.js';

function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, height, left: 0, right: 18, width: 18, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

function overflowing(el: HTMLElement, overflow: boolean): void {
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: 300 });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: overflow ? 900 : 300 });
}

function pointer(type: string, clientY: number, pointerType = 'mouse'): MouseEvent {
  // jsdom has no PointerEvent constructor; MouseEvent carries clientY/button.
  const ev = new MouseEvent(type, { clientY, button: 0, bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'pointerId', { value: 7 });
  Object.defineProperty(ev, 'pointerType', { value: pointerType });
  return ev;
}

describe('components/indexbar', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    setLocale('en');
  });

  it('keys a label by its first letter, folding case, accents and full-width forms, and a Han label by its pinyin initial', () => {
    expect(['ops', 'Quantlab', 'éclair', 'Ｚeta', '  trade'].map(indexKeyOf)).toEqual(['O', 'Q', 'E', 'Z', 'T']);
    expect(['交易', '运维', '他们', '周报', '阿里'].map(indexKeyOf)).toEqual(['J', 'Y', 'T', 'Z', 'A']);
    expect(['2026', '#ops', '', '   ', 'кот'].map(indexKeyOf)).toEqual(['#', '#', '#', '#', '#']);
  });

  it('orders labels by their key, so mixed case and Han labels land under the letter the bar shows', () => {
    const labels = ['zeta', '交易', 'Alpha', '2026', 'beta', 'jobs', 'Ops'];
    expect([...labels].sort(compareIndexLabels)).toEqual(['Alpha', 'beta', '交易', 'jobs', 'Ops', 'zeta', '2026']);
  });

  it('shows one button per distinct key, and only when there are two keys and a list that scrolls', () => {
    const scroller = document.createElement('div');
    document.body.appendChild(scroller);
    const bar = createIndexBar({ scroller, resolveTarget: () => null });
    document.body.appendChild(bar.el);

    overflowing(scroller, true);
    bar.setKeys(['O', 'O', 'Q', 'T', '#']);
    expect(Array.from(bar.el.querySelectorAll<HTMLElement>('.fh-indexbar-key')).map((b) => b.dataset.key)).toEqual([
      'O',
      'Q',
      'T',
      '#',
    ]);
    expect(bar.el.hidden).toBe(false);
    expect(bar.el.getAttribute('aria-label')).toBe('Jump by initial');
    expect(bar.el.querySelector('[data-key="Q"]')?.getAttribute('aria-label')).toBe('Jump to Q');

    bar.setKeys(['O']);
    expect(bar.el.hidden).toBe(true);

    bar.setKeys(['O', 'Q']);
    overflowing(scroller, false);
    bar.refresh();
    expect(bar.el.hidden).toBe(true);

    setLocale('zh-CN');
    overflowing(scroller, true);
    bar.refresh();
    expect(bar.el.hidden).toBe(false);
    expect(bar.el.getAttribute('aria-label')).toBe('按首字母定位');

    bar.dispose();
    expect(bar.el.isConnected).toBe(false);
  });

  it('brings the key’s section to the top of the list from the keyboard, and moves focus with the arrows', () => {
    const scroller = document.createElement('div');
    const sections = { O: document.createElement('div'), T: document.createElement('div') };
    scroller.append(sections.O, sections.T);
    document.body.appendChild(scroller);
    overflowing(scroller, true);
    scroller.getBoundingClientRect = () => rect(100, 300);
    sections.T.getBoundingClientRect = () => rect(520, 200);
    const onPick = vi.fn();
    const bar = createIndexBar({
      scroller,
      resolveTarget: (key) => sections[key as keyof typeof sections] ?? null,
      onPick,
    });
    document.body.appendChild(bar.el);
    bar.setKeys(['O', 'T']);

    const keyO = bar.el.querySelector<HTMLButtonElement>('[data-key="O"]')!;
    const keyT = bar.el.querySelector<HTMLButtonElement>('[data-key="T"]')!;
    expect([keyO.tabIndex, keyT.tabIndex]).toEqual([0, -1]);

    keyO.focus();
    keyO.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(keyT);
    expect([keyO.tabIndex, keyT.tabIndex]).toEqual([-1, 0]);

    keyT.click();
    expect(onPick).toHaveBeenCalledWith('T');
    expect(scroller.scrollTop).toBe(420);

    // A pointer's own click (detail 1) was already handled on pointerdown.
    keyT.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('follows a finger dragged along the bar, jumping once per key and showing the key in a bubble until release', () => {
    const scroller = document.createElement('div');
    document.body.appendChild(scroller);
    overflowing(scroller, true);
    const onPick = vi.fn();
    const bar = createIndexBar({ scroller, resolveTarget: () => null, onPick });
    document.body.appendChild(bar.el);
    bar.setKeys(['A', 'B', 'C']);
    const keys = Array.from(bar.el.querySelectorAll<HTMLElement>('.fh-indexbar-key'));
    keys.forEach((k, i) => {
      k.getBoundingClientRect = () => rect(200 + i * 16, 16);
    });

    keys[0]!.dispatchEvent(pointer('pointerdown', 205, 'touch'));
    expect(onPick).toHaveBeenLastCalledWith('A');
    expect(bar.el.querySelector('.fh-indexbar-bubble')?.textContent).toBe('A');
    expect(bar.el.querySelector('[data-key="A"]')?.classList.contains('is-active')).toBe(true);

    bar.el.dispatchEvent(pointer('pointermove', 210, 'touch'));
    expect(onPick).toHaveBeenCalledTimes(1);
    bar.el.dispatchEvent(pointer('pointermove', 236, 'touch'));
    expect(onPick).toHaveBeenLastCalledWith('C');
    bar.el.dispatchEvent(pointer('pointermove', 400, 'touch'));
    expect(onPick).toHaveBeenCalledTimes(2);
    expect(bar.el.querySelector('.fh-indexbar-bubble')?.textContent).toBe('C');

    bar.el.dispatchEvent(pointer('pointerup', 400, 'touch'));
    expect(bar.el.querySelector('.fh-indexbar-bubble')).toBeNull();
    expect(bar.el.querySelector('.is-active')).toBeNull();

    // A mouse sees the key under the cursor, so it gets no bubble.
    keys[1]!.dispatchEvent(pointer('pointerdown', 220));
    expect(onPick).toHaveBeenLastCalledWith('B');
    expect(bar.el.querySelector('.fh-indexbar-bubble')).toBeNull();
    bar.el.dispatchEvent(pointer('pointerup', 220));
  });
});
