// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IteratePanelAsk, IteratePanelRow } from '../../../../../workbench.js';
import { setLocale } from '../../../i18n/index.js';
import { ANSWERED_MS, createIterateAskCard, type IterateAskCard } from './iterate-ask-card.js';
import type { ScrollManager } from './scroll.js';

const ask = (id: number, over: Partial<IteratePanelAsk> = {}): IteratePanelAsk => ({ id, at: id, question: `Question ${id}?`, options: ['Yes', 'No <b>'], ...over });

let card: IterateAskCard | undefined;
function setup(asks: IteratePanelAsk[]) {
  document.body.innerHTML = '<div id="log"><div class="m">so far</div></div>';
  const log = document.getElementById('log')!;
  const page = { asks, topic: 't1', messages: true };
  const spies = { send: vi.fn(), insert: vi.fn(), openDirection: vi.fn(), toBottom: vi.fn() };
  card = createIterateAskCard({
    log,
    scroll: { atBottom: () => true, toBottom: spies.toBottom } as unknown as ScrollManager,
    getTopic: () => page.topic,
    rowOf: (id) => (id === 't1' ? ({ id: 'abc123', asks: page.asks } as unknown as IteratePanelRow) : undefined),
    hasMessages: () => page.messages,
    send: spies.send,
    insert: spies.insert,
    openDirection: spies.openDirection,
  });
  card.sync();
  const options = (): string[] => [...log.querySelectorAll('.ask-o')].map((b) => b.textContent ?? '');
  const tap = (label: string): void => [...log.querySelectorAll<HTMLElement>('.ask-o')].find((b) => b.textContent === label)!.click();
  return { log, page, spies, options, tap, card };
}

beforeEach(() => {
  setLocale('en');
  vi.useFakeTimers({ now: 1_000_000 });
});
afterEach(() => {
  card?.dispose();
  vi.useRealTimers();
});

describe('what an iteration asks', () => {
  it('stands at the end of its main topic, and nowhere else', () => {
    const h = setup([ask(1)]);
    expect(h.log.lastElementChild).toBe(h.card.element());
    expect(h.log.querySelector('.ia-q')?.textContent).toBe('Question 1?');
    expect(h.options()).toEqual(['Yes', 'No <b>']);
    expect(h.log.textContent).toContain('Or type your answer in the message box.');
    h.page.topic = 't2';
    h.card.sync();
    expect(h.card.element()).toBeNull();
  });

  it('sends an option as the person’s own words when there is one question', () => {
    const h = setup([ask(1)]);
    h.tap('No <b>');
    expect(h.spies.send).toHaveBeenCalledWith('No <b>');
    expect(h.spies.insert).not.toHaveBeenCalled();
  });

  it('writes it beside its question when several are open, because one message answers them all', () => {
    const h = setup([ask(1), ask(2, { question: 'Which colour?\nIt is for the button.' })]);
    expect(h.log.textContent).toContain('One message answers them all');
    [...h.log.querySelectorAll<HTMLElement>('[data-ia="2"]')][0]!.click();
    expect(h.spies.send).not.toHaveBeenCalled();
    expect(h.spies.insert).toHaveBeenCalledWith('Which colour: Yes');
  });

  it('has no yes for a suggested direction, only the way to what it changes', () => {
    const h = setup([ask(1, { direction: true, options: [] })]);
    expect(h.log.querySelector('.ask-t')?.textContent).toBe('A change to the direction is suggested');
    expect(h.options()).toEqual(['See the change']);
    expect(h.log.querySelector('.ia-hint')).toBeNull();
    h.tap('See the change');
    expect(h.spies.openDirection).toHaveBeenCalledWith('abc123');
    expect(h.spies.send).not.toHaveBeenCalled();
  });

  it('goes at once when the person has answered, but for a suggested direction, and comes back if the row still asks later', () => {
    const h = setup([ask(1), ask(2, { direction: true, options: [] })]);
    h.card.accepted('t1');
    expect(h.options()).toEqual(['See the change']);
    vi.advanceTimersByTime(ANSWERED_MS + 100);
    expect(h.options()).toEqual(['Yes', 'No <b>', 'See the change']);
    h.page.asks = [];
    h.card.sync();
    expect(h.card.element()).toBeNull();
  });
});
