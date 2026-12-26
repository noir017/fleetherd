// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRelayFolds, lastLineBottom, relayAsked, RELAY_LINES } from './relay-card.js';
import type { AskCard, TranscriptMessage } from './types.js';

/** `n` lines 20 apart, each 16 high. */
const lines = (n: number, from = 0): Array<{ top: number; bottom: number }> => Array.from({ length: n }, (_, i) => ({ top: from + i * 20, bottom: from + i * 20 + 16 }));

describe('where a message for another topic is cut', () => {
  it('is after the sixth line, and nowhere when there is no seventh', () => {
    expect(lastLineBottom(lines(6), 6)).toBeUndefined();
    expect(lastLineBottom(lines(7), 6)).toBe(116);
  });

  it('counts what stands side by side as one line: a word in code, the cells of a row', () => {
    const inCode = lines(6).flatMap((l) => [l, { top: l.top + 2, bottom: l.bottom + 2 }]);
    expect(lastLineBottom(inCode, 6)).toBeUndefined();
    // Two cells of six lines, one after the other in the document.
    expect(lastLineBottom([...lines(6), ...lines(6)], 6)).toBeUndefined();
    expect(lastLineBottom([...lines(6), ...lines(7)], 6)).toBe(116);
  });
});

describe('the fold of a message for another topic', () => {
  let shown = 0;
  let watched: { target: Element; tell: () => void } | undefined;
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly cb: (entries: Array<{ target: Element }>) => void) {}
      observe(target: Element): void {
        watched = { target, tell: () => this.cb([{ target }]) };
      }
      unobserve(): void {}
      disconnect(): void {}
    });
    Range.prototype.getClientRects = () => lines(shown).map((l) => ({ ...l, width: 10, height: 16 })) as unknown as DOMRectList;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (Range.prototype as Partial<Range>).getClientRects;
    document.body.innerHTML = '';
  });

  const ask: AskCard = { variant: 'relay', prompt: ' 图标👍换好了 ', options: [], multi: false, acceptsText: false, state: 'open', target: { title: 'T', agent: 'cc' } };
  const m = { id: 'm1', html: '', at: 0, ask } as TranscriptMessage;
  function drawn(open = false): { el: HTMLElement; toggle: HTMLElement; box: HTMLElement } {
    const el = document.createElement('div');
    el.innerHTML = `<div class="ask">${relayAsked('1:m1', ask, '<div class="b ask-q">text</div>', open)}</div>`;
    return { el, toggle: el.querySelector<HTMLElement>('.ask-all')!, box: el.querySelector<HTMLElement>('.ask-fold')! };
  }

  it('offers the whole text, by its length, when it is over the limit, and follows the width', () => {
    const { el, toggle, box } = drawn();
    document.body.append(el);
    shown = RELAY_LINES;
    const folds = createRelayFolds();
    folds.painted(el, m);
    expect([toggle.hidden, box.classList.contains('cut')]).toEqual([true, false]);

    shown = RELAY_LINES + 1;
    watched!.tell();
    expect([toggle.hidden, box.classList.contains('cut'), box.style.maxHeight]).toEqual([false, true, '116px']);
    expect(toggle.textContent).toBe('Show full text (6 characters)');

    shown = 2;
    watched!.tell();
    expect([toggle.hidden, box.classList.contains('cut'), box.style.maxHeight]).toEqual([true, false, '']);
  });

  it('opened, is whole and can be shut again', () => {
    const { el, toggle, box } = drawn(true);
    document.body.append(el);
    shown = 20;
    createRelayFolds().painted(el, m);
    expect([toggle.hidden, toggle.textContent, toggle.dataset.tlAll, box.classList.contains('cut')]).toEqual([false, 'Collapse', '1:m1', false]);
  });

  it('drawn apart from the page, is measured once it is in it', () => {
    const { el, toggle, box } = drawn();
    shown = 20;
    const folds = createRelayFolds();
    folds.painted(el, m);
    expect(toggle.hidden).toBe(true);
    document.body.append(el);
    folds.attached();
    expect([toggle.hidden, box.classList.contains('cut')]).toEqual([false, true]);
  });
});
