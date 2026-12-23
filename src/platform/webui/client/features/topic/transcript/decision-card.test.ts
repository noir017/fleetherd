// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../../i18n/index.js';
import { createDecisionCard, type DecisionCardDeps } from './decision-card.js';
import type { ScrollManager } from './scroll.js';
import type { TranscriptIcons, TranscriptTopicLike } from './types.js';

const PROPOSED: TranscriptTopicLike = {
  id: 't1',
  stage: 'decide',
  decide: ['Go', 'As recommended, <go>'],
  outcome: { kind: 'finished', at: 500 },
} as TranscriptTopicLike;

function setup(over: Partial<DecisionCardDeps> = {}) {
  document.body.innerHTML = '<div id="log"><div class="m">the plan</div></div>';
  const log = document.getElementById('log')!;
  const page = { row: PROPOSED as TranscriptTopicLike | undefined, answering: false, others: 0, atBottom: true, topic: 't1' };
  const spies = {
    send: vi.fn(() => {
      page.answering = true;
    }),
    notNow: vi.fn(async () => true),
    goNext: vi.fn(),
    toBottom: vi.fn(),
  };
  const card = createDecisionCard({
    log,
    scroll: { atBottom: () => page.atBottom, toBottom: spies.toBottom } as unknown as ScrollManager,
    getTopic: () => page.topic,
    topicById: () => page.row,
    getIcons: () => ({ icon: {} }) as unknown as TranscriptIcons,
    hasMessages: () => true,
    isAnswering: () => page.answering,
    othersWaiting: () => page.others,
    ...spies,
    ...over,
  });
  card.sync();
  const buttons = (): string[] => Array.from(log.querySelectorAll('.ask-o')).map((b) => b.textContent ?? '');
  const tap = (selector: string): void => log.querySelector<HTMLButtonElement>(selector)!.click();
  return { log, card, page, spies, buttons, tap };
}

describe('transcript/decision-card', () => {
  beforeEach(() => setLocale('en'));

  it('offers each configured word and "Not now" at the end of the log, the first word the main one', () => {
    const h = setup();
    expect(h.log.lastElementChild).toBe(h.card.element());
    expect(h.log.querySelector('.ask-t')?.textContent).toBe('Needs your decision');
    expect(h.buttons()).toEqual(['Go', 'As recommended, <go>', 'Not now']);
    expect(h.log.querySelectorAll('.ask-o.allow')).toHaveLength(1);
    expect(h.log.querySelector('.ask-next')).toBeNull();
  });

  it.each([
    ['a stage that is not a proposal', { ...PROPOSED, stage: 'review' }],
    ['no words configured', { ...PROPOSED, decide: undefined }],
    ['a turn running', { ...PROPOSED, running: true }],
    ['no row', undefined],
  ])('draws nothing for %s', (_what, row) => {
    const h = setup();
    h.page.row = row as TranscriptTopicLike | undefined;
    h.card.sync();
    expect(h.card.element()).toBeNull();
  });

  it('sends the word exactly, once however often it is tapped', () => {
    const h = setup();
    const second = h.log.querySelector<HTMLButtonElement>('[data-decide="1"]')!;
    second.click();
    second.click();
    expect(h.spies.send).toHaveBeenCalledTimes(1);
    expect(h.spies.send).toHaveBeenCalledWith('As recommended, <go>');
    expect(h.card.element()).toBeNull();
  });

  it('comes back when the message did not go out, and stays away once the server has it', () => {
    const h = setup();
    h.tap('[data-decide="0"]');
    h.page.answering = false;
    h.card.sync();
    expect(h.card.element()).not.toBeNull();

    h.tap('[data-decide="0"]');
    h.page.answering = false;
    h.card.accepted('t1');
    expect(h.card.element()).toBeNull();
    // A later proposal of the same topic is a new question.
    h.page.row = { ...PROPOSED, outcome: { kind: 'finished', at: 900 } } as TranscriptTopicLike;
    h.card.sync();
    expect(h.card.element()).not.toBeNull();
  });

  it('puts the proposal aside by the turn that made it, and returns when the server was not told', async () => {
    const told = setup();
    told.tap('[data-decide-not-now]');
    expect(told.spies.notNow).toHaveBeenCalledWith('t1', 500);
    expect(told.spies.send).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(told.card.element()).toBeNull();

    const lost = setup({ notNow: async () => false });
    lost.tap('[data-decide-not-now]');
    expect(lost.card.element()).toBeNull();
    await vi.waitFor(() => expect(lost.card.element()).not.toBeNull());
  });

  it('says how many others wait and goes to the next', () => {
    const h = setup();
    h.page.others = 2;
    h.card.sync();
    expect(h.log.querySelector('.ask-next')?.textContent).toBe('2 more waiting · Next');
    h.tap('.ask-next');
    expect(h.spies.goNext).toHaveBeenCalledWith('t1');
    expect(h.card.element()).not.toBeNull();
  });

  it('leaves the way to the next under an answer, for this topic only and while others wait; "Not now" leaves nothing', () => {
    const h = setup();
    h.page.others = 1;
    h.tap('[data-decide="0"]');
    expect(h.log.querySelector('.ask')).toBeNull();
    expect(h.card.element()?.textContent).toBe('1 more waiting · Next');
    h.page.answering = false;
    h.card.accepted('t1');
    h.page.row = { ...PROPOSED, stage: 'working', running: true } as TranscriptTopicLike;
    h.card.sync();
    h.tap('.ask-next');
    expect(h.spies.goNext).toHaveBeenCalledWith('t1');
    h.page.topic = 't2';
    h.card.sync();
    expect(h.card.element()).toBeNull();
    h.page.topic = 't1';
    h.card.sync();
    expect(h.card.element()).toBeNull();

    const aside = setup();
    aside.page.others = 1;
    aside.tap('[data-decide-not-now]');
    expect(aside.card.element()).toBeNull();
  });

  it('keeps the last line in view only for someone who was at it, and leaves its nodes alone when nothing changed', () => {
    const h = setup();
    expect(h.spies.toBottom).toHaveBeenCalledTimes(1);
    const button = h.log.querySelector('.ask-o');
    h.card.sync();
    expect(h.log.querySelector('.ask-o')).toBe(button);
    h.page.atBottom = false;
    h.page.others = 1;
    h.card.sync();
    expect(h.spies.toBottom).toHaveBeenCalledTimes(1);
  });
});
