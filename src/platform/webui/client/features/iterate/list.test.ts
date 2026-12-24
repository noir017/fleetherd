// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keepPlace } from './list.js';

/** jsdom lays nothing out: every part is where `at` says, in a page 600 px high. */
let at: Record<string, number>;
let page: HTMLElement;
let body: HTMLElement;
beforeEach(() => {
  at = {};
  page = document.createElement('div');
  page.innerHTML = '<div class="fh-schedule-editor-body"><h3 data-it-key="a"></h3><h3 data-it-key="b"></h3><h3 data-it-key="c"></h3><label><input type="search"></label><input type="checkbox"></div>';
  document.body.append(page);
  body = page.querySelector<HTMLElement>('.fh-schedule-editor-body')!;
  body.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect;
  for (const el of body.querySelectorAll<HTMLElement>('*')) {
    const name = el.dataset.itKey ?? el.getAttribute('type') ?? '';
    el.getBoundingClientRect = () => ({ top: at[name] ?? 9_999, bottom: (at[name] ?? 9_999) + 40 }) as DOMRect;
  }
});
afterEach(() => page.remove());

/** How far the page is scrolled for it when everything goes from one place to another. */
function scrolled(from: Record<string, number>, to: Record<string, number>, start = 100): number {
  at = from;
  body.scrollTop = start;
  const stay = keepPlace(page);
  at = to;
  stay?.();
  return body.scrollTop - start;
}

describe('the place of the reader, when the page is drawn again', () => {
  it('is that of the row at the top', () => {
    expect(scrolled({ a: 0, b: 50, c: 100 }, { a: 30, b: 80, c: 130 })).toBe(30);
    // Something further down grew.
    expect(scrolled({ a: 0, b: 50, c: 100 }, { a: 0, b: 90, c: 140 })).toBe(0);
    // The row at the top alone was put elsewhere.
    expect(scrolled({ a: 0, b: 50, c: 100 }, { a: 400, b: 10, c: 60 })).toBe(-40);
  });

  it('is the box that is typed in, wherever it is on screen, at the very top of the page too', () => {
    body.querySelector<HTMLElement>('input[type="search"]')!.focus();
    const [from, to] = [{ a: 0, b: 50, search: 572 }, { a: 0, b: 169, search: 691 }];
    expect(scrolled(from, to)).toBe(119);
    expect(scrolled(from, to, 0)).toBe(119);
  });

  it('is not a box that is off the screen, nor one that is only ticked', () => {
    body.querySelector<HTMLElement>('input[type="search"]')!.focus();
    expect(scrolled({ a: 0, b: 50, search: 900 }, { a: 30, b: 80, search: 990 })).toBe(30);
    body.querySelector<HTMLElement>('input[type="checkbox"]')!.focus();
    expect(scrolled({ a: 0, b: 50, checkbox: 300 }, { a: 0, b: 50, checkbox: 340 })).toBe(0);
  });
});
