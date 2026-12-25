// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { html } from '../../base/html.js';
import { OverlayManager } from '../../services/overlays.js';
import { openBottomSheet } from './index.js';

describe('components/sheet', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete (window as { visualViewport?: unknown }).visualViewport;
  });

  it('asks before the person puts it away, by every way there is, and not when it is closed by the page', () => {
    const overlays = new OverlayManager();
    let may = false;
    const mayClose = vi.fn(() => may);
    const sheet = openBottomSheet({ title: 'Checks', showCancel: true, overlays, mayClose });
    sheet.el.click();
    sheet.el.querySelector<HTMLButtonElement>('[data-sheet-cancel]')!.click();
    expect(overlays.handleEscape()).toBe(true);
    expect([mayClose.mock.calls.length, sheet.isOpen(), overlays.size]).toEqual([3, true, 1]);
    may = true;
    sheet.el.click();
    expect([sheet.isOpen(), overlays.size]).toEqual([false, 0]);
    may = false;
    const other = openBottomSheet({ title: 'Checks', mayClose });
    other.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(other.isOpen()).toBe(true);
    other.close();
    expect(other.isOpen()).toBe(false);
    overlays.dispose();
  });

  it('keeps Tab inside', () => {
    const sheet = openBottomSheet({ title: 'Two', body: html`<button id="a">a</button><button id="b">b</button>` });
    const tab = (shiftKey: boolean): boolean => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }));
    expect(document.activeElement?.id).toBe('a');
    tab(true);
    expect(document.activeElement?.id).toBe('b');
    tab(false);
    expect(document.activeElement?.id).toBe('a');
    sheet.close();
  });

  it('stands on the keyboard of a phone while that is up, and does not mind a page that is zoomed', () => {
    const view = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: view, configurable: true });
    vi.stubGlobal('innerHeight', 800);
    const sheet = openBottomSheet({ title: 'Name' });
    const { style } = sheet.el.querySelector<HTMLElement>('.fh-sheet')!;
    const resize = (to: Partial<typeof view>): string[] => {
      Object.assign(view, to).dispatchEvent(new Event('resize'));
      return [style.bottom, style.maxHeight];
    };
    expect(resize({ height: 500 })).toEqual(['300px', '470px']);
    expect(resize({ height: 400, scale: 2 })).toEqual(['', '']);
    expect(resize({ height: 800, scale: 1 })).toEqual(['', '']);
    sheet.close();
    vi.unstubAllGlobals();
  });
});
