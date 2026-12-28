// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IteratePanelRow } from '../../../../../workbench.js';
import type { OutcomeSubject } from '../../../../../../core/iterate-outcome.js';
import { setLocale } from '../../../i18n/index.js';
import { type IterateHere, iterateHere } from '../../iterate/words.js';
import { createIterateStrip, ITERATE_TICK_MS, type IterateStrip } from './iterate-strip.js';

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const ROW: IteratePanelRow = {
  id: 'abc123',
  name: 'sample-app',
  project: { dir: '/home/me/projects/sample-app', branch: 'main' },
  status: 'running',
  topics: { main: 't1', worker: 't2', reviewer: 't3' },
  round: 3,
  phase: 'check',
  wait: { why: 'turn', role: 'reviewer' },
  item: { n: 9, title: 'Say <why> it was skipped', sentBack: 0, since: NOW - 26 * MIN },
  waiting: 3,
  asks: [],
  lines: [],
  counts: { candidate: 0, rough: 0, queued: 0, doing: 1, waiting: 3, doneToday: 0 },
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
};

let strip: IterateStrip | undefined;
function setup(row: IteratePanelRow | null = ROW, topic = 't1') {
  document.body.innerHTML = '<div id="strip" hidden></div><textarea></textarea>';
  const el = document.getElementById('strip')!;
  const input = document.querySelector('textarea')!;
  const page: { row: IteratePanelRow | null; topic: string; done?: IterateHere['done'] } = { row, topic };
  const outcomeOf = vi.fn(async (): Promise<OutcomeSubject | undefined> => undefined);
  const actions = { open: vi.fn(), op: vi.fn(), menu: vi.fn(), goTopic: vi.fn() };
  strip = createIterateStrip({ el, doc: document, now: () => Date.now(), getTopic: () => page.topic, hereOf: () => (page.row ? { row: page.row, ...(page.done ? { done: page.done } : {}) } : undefined), input, outcomeOf, actions });
  strip.sync();
  const buttons = (): string[] => [...el.querySelectorAll('.it-btn')].map((b) => b.getAttribute('data-it')!);
  const tap = (what: string): void => el.querySelector<HTMLElement>(`[data-it="${what}"].it-btn, [data-it="${what}"]`)!.click();
  return { el, input, page, outcomeOf, actions, buttons, tap, strip };
}

beforeEach(() => {
  setLocale('en');
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  // Test files share a process: the next one expects English.
  setLocale('en');
  strip?.dispose();
  vi.useRealTimers();
});

describe('the strip over the composer', () => {
  it('is away in a topic of no iteration', () => {
    const h = setup(null);
    expect([h.el.hidden, h.el.innerHTML]).toEqual([true, '']);
  });

  it('says which job, how far it is, for how long, and how many wait; the time goes on by itself', () => {
    const h = setup();
    expect(h.el.hidden).toBe(false);
    expect(h.el.dataset.tone).toBe('run');
    expect(h.el.querySelector('.it-job')?.textContent).toBe('Job 9 Say <why> it was skipped');
    expect(h.el.querySelector('.it-state')?.textContent).toBe('Being checked · 26 min');
    expect(h.el.querySelector('.it-wait')?.textContent).toBe('3 to accept');
    vi.setSystemTime(NOW + 2 * MIN);
    vi.advanceTimersByTime(ITERATE_TICK_MS);
    expect(h.el.querySelector('.it-state')?.textContent).toBe('Being checked · 28 min');
  });

  it.each([
    ['running', {}, ['list', 'pause', 'menu']],
    ['short of quota, which no press brings back', { wait: { why: 'quota', role: 'worker', until: NOW + MIN }, phase: 'work', waiting: 0 }, ['pause', 'menu']],
    ['waiting for a time', { item: undefined, phase: 'rest', wait: { why: 'none', until: NOW + 30 * MIN }, waiting: 0 }, ['go', 'menu']],
    ['waiting for the person, and for a time to look for others', { item: undefined, phase: 'rest', wait: { why: 'entry', until: NOW + 30 * MIN } }, ['list', 'go', 'menu']],
    ['waiting for the person alone', { item: undefined, phase: 'rest', wait: { why: 'entry' } }, ['list', 'pause', 'menu']],
    ['paused', { status: 'paused', pause: { why: 'person', at: 1 }, waiting: 0 }, ['resume', 'menu']],
    ['ended', { status: 'ended', item: undefined, waiting: 0 }, ['resume', 'menu']],
    ['a draft', { status: 'draft', item: undefined, waiting: 0, wait: { why: 'draft' } }, ['direction', 'menu']],
  ])('has the buttons for what it is: %s', (_name, change, want) => {
    expect(setup({ ...ROW, ...change } as IteratePanelRow).buttons()).toEqual(want);
  });

  // 17:13 in New York, where hardly any machine that runs this is.
  it.each([
    ['look', 'Looks for jobs again at 18:13 (America/New_York)'],
    ['hours', 'Outside its hours, goes on at 18:13 (America/New_York)'],
    ['none', 'Found nothing worth doing, looks again at 18:13 (America/New_York)'],
    ['rough', 'Works out the rest of the list at 18:13 (America/New_York)'],
  ] as const)('says until when by the clock of the gateway’s schedules, and whose that is: %s', (why, text) => {
    const h = setup({ ...ROW, item: undefined, phase: 'rest', wait: { why, until: NOW + 60 * MIN }, tz: 'America/New_York' } as IteratePanelRow);
    expect(h.el.querySelector('.it-state')?.textContent).toBe(text);
    h.page.row = { ...h.page.row!, tz: ROW.tz };
    h.strip.sync();
    expect(h.el.querySelector('.it-state')?.textContent).toMatch(/ at \d\d:\d\d$|^[^(]* at [A-Z][a-z]+ \d+ \d\d:\d\d$/);
  });

  it.each(['look', 'hours', 'rough', 'turn'] as const)('offers to look for jobs at once where there is something to look for: %s', (why) => {
    const row = { ...ROW, item: undefined, phase: 'rest', wait: { why, until: NOW + 30 * MIN }, waiting: 0 } as IteratePanelRow;
    expect(setup({ ...row, canPick: true }).buttons()).toEqual(['go', 'menu']);
    expect(setup(row).buttons()).toEqual(['pause', 'menu']);
  });

  it('asks the page to do what was pressed', () => {
    const h = setup();
    h.tap('list');
    expect(h.actions.open).toHaveBeenLastCalledWith('abc123', 'list', undefined);
    h.tap('open');
    h.tap('pause');
    h.tap('menu');
    expect(h.actions.open).toHaveBeenLastCalledWith('abc123');
    expect(h.actions.op).toHaveBeenCalledWith('abc123', 'pause');
    expect(h.actions.menu).toHaveBeenCalledWith('abc123', h.el.querySelector('.it-more'));
    h.page.row = { ...ROW, phase: 'rest', wait: { why: 'quiet', until: NOW + MIN } };
    h.strip.sync();
    h.tap('go');
    expect(h.actions.op).toHaveBeenLastCalledWith('abc123', 'go');
  });

  it('only leads back from the topics of the other two agents', () => {
    const h = setup(ROW, 't3');
    expect(h.buttons()).toEqual(['main', 'menu']);
    h.tap('main');
    expect(h.actions.goTopic).toHaveBeenCalledWith('t1');
  });

  const done = (state: NonNullable<IterateHere['done']>['state']): IterateHere['done'] => ({ n: 7, name: 'Job 7: Name <the> file', state });

  it('is about the finished job in its topic, not the one under way, and leads to what came of it', () => {
    const h = setup(ROW, 't7');
    h.page.done = done('waiting');
    h.strip.sync();
    expect(h.el.querySelector('.it-job')?.textContent).toBe('Job 7: Name <the> file');
    expect(h.el.querySelector('.it-state')?.textContent).toBe('Waiting for you to accept');
    expect(h.el.dataset.tone).toBe('wait');
    expect(h.buttons()).toEqual(['list', 'main', 'menu']);
    h.tap('list');
    expect(h.actions.open).toHaveBeenLastCalledWith('abc123', 'list', 7);
    h.tap('main');
    expect(h.actions.goTopic).toHaveBeenCalledWith('t1');
    expect(h.outcomeOf).not.toHaveBeenCalled();
  });

  it.each([
    ['accepted', 'Going into main', 'run', ['list', 'main', 'menu']],
    ['blocked', 'Did not get into main', 'attn', ['list', 'main', 'menu']],
    ['rework', 'Being redone, newer code got in its way', 'wait', ['list', 'main', 'menu']],
    ['over', 'Over', 'idle', ['main', 'menu']],
  ] as const)('says where a finished job stands: %s', (state, text, tone, buttons) => {
    const h = setup(ROW, 't7');
    h.page.done = done(state);
    h.strip.sync();
    expect([h.el.querySelector('.it-state')?.textContent, h.el.dataset.tone, h.buttons()]).toEqual([text, tone, buttons]);
  });

  it('says what came of one that is over, asked of the records until they know', async () => {
    const h = setup(ROW, 't7');
    h.page.done = done('over');
    h.outcomeOf
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue({ outcome: 'landed', delivery: 'delivered', verification: 'passed' });
    const state = (): string | null | undefined => h.el.querySelector('.it-state')?.textContent;
    for (const calls of [1, 1, 2, 3]) {
      if (calls > 1) await vi.advanceTimersByTimeAsync(ITERATE_TICK_MS);
      h.strip.sync();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.outcomeOf).toHaveBeenCalledTimes(calls);
    }
    expect(h.outcomeOf).toHaveBeenLastCalledWith('abc123', 7);
    expect(state()).toBe('Over · In main');
    await vi.advanceTimersByTimeAsync(4 * ITERATE_TICK_MS);
    expect(h.outcomeOf).toHaveBeenCalledTimes(3);
  });

  it('is about the picking in a topic jobs are picked in, whatever job is in hand, and about that topic once it is over', () => {
    const topics = (state?: 'over') => [
      { id: 't1', title: 'Iteration', iterate: { id: 'abc123', role: 'main' as const, row: { ...ROW, pick: { since: NOW - 3 * MIN, topic: 'p5' } } } },
      { id: 'p5', title: 'Picking no. 5', iterate: { id: 'abc123', role: 'pick' as const, ...(state ? { state } : {}) } },
    ];
    const here = (state?: 'over') => iterateHere(topics(state)[1], topics(state))!;
    const h = setup(here().row, 'p5');
    const says = (): Array<string | null | undefined> => ['.it-job', '.it-state'].map((sel) => h.el.querySelector(sel)?.textContent);
    expect(says()).toEqual(['Picking no. 5', 'Picking a job · 3 min']);
    expect(h.buttons()).toEqual(['main', 'menu']);
    Object.assign(h.page, here('over'));
    h.strip.sync();
    expect(says()).toEqual(['Picking no. 5', 'Over']);
  });

  it('says in the message box who reads what is typed there, and takes that back', () => {
    const h = setup();
    expect(h.input.placeholder).toBe('Message');
    h.page.done = done('waiting');
    h.strip.sync();
    expect(h.input.placeholder).toBe('Goes to the main agent');
    setLocale('zh-CN');
    h.strip.repaint();
    expect(h.input.placeholder).toBe('说的话会转给主 agent');
    h.page.row = null;
    h.strip.sync();
    expect(h.input.placeholder).toBe('输入消息');
  });

  it('keeps the button its menu hangs from, and the focus, through a repaint', () => {
    const h = setup();
    const more = h.el.querySelector<HTMLElement>('.it-more')!;
    h.el.querySelector<HTMLElement>('[data-it="pause"]')!.focus();
    h.page.row = { ...ROW, phase: 'merge' };
    h.strip.sync();
    expect(h.el.querySelector('.it-state')?.textContent).toContain('Merging');
    expect(h.el.querySelector('.it-more')).toBe(more);
    expect(document.activeElement?.getAttribute('data-it')).toBe('pause');
  });

  it('goes over to the other language whole', () => {
    const h = setup();
    setLocale('zh-CN');
    h.strip.repaint();
    expect(h.el.textContent).toContain('第 9 件');
    expect(h.el.textContent).toContain('正在验收 · 26 分钟');
    expect(h.el.textContent).toContain('3 件待收');
  });

  it('uses record-level outcome wording for manual bypass, legacy unverified, and normal completion', async () => {
    const inPlaceRow: IteratePanelRow = { ...ROW, project: { dir: '/srv/book' } };
    const cases: Array<[string, IteratePanelRow, OutcomeSubject, string, string]> = [
      ['bypassed undelivered (in-place)', inPlaceRow, { outcome: 'landed', delivery: 'none', verification: 'none', decision: 'bypassed' }, 'Over · Manually bypassed (not delivered)', '已经结束 · 人工放行（未交付）'],
      ['bypassed unverified (branched)', ROW, { outcome: 'landed', delivery: 'delivered', verification: 'none', decision: 'bypassed' }, 'Over · Manually bypassed (not verified)', '已经结束 · 人工放行（未通过验收）'],
      ['legacy unverified', inPlaceRow, { outcome: 'landed' }, 'Over · Historical result needs check', '已经结束 · 历史结果待核对'],
      ['normal landed (branched)', ROW, { outcome: 'landed', delivery: 'delivered', verification: 'passed' }, 'Over · In main', '已经结束 · 已进 main'],
      ['normal done (in-place)', inPlaceRow, { outcome: 'landed', delivery: 'delivered', verification: 'waived', unchecked: true }, 'Over · Done', '已经结束 · 做完了'],
      ['refused', ROW, { outcome: 'refused' }, 'Over · You declined it', '已经结束 · 你没收'],
      ['rejected', ROW, { outcome: 'rejected' }, 'Over · Failed the check', '已经结束 · 检查没过'],
      ['rejected unchecked', ROW, { outcome: 'rejected', unchecked: true }, "Over · Failed the project's checks", '已经结束 · 项目自己的检查没过'],
      ['empty', ROW, { outcome: 'empty' }, 'Over · Nothing changed', '已经结束 · 没改出东西'],
    ];
    for (const [_name, row, record, enWant, zhWant] of cases) {
      setLocale('en');
      const h = setup(row, 't7');
      h.page.done = done('over');
      h.outcomeOf.mockResolvedValueOnce(record);
      h.strip.sync();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.el.querySelector('.it-state')?.textContent).toBe(enWant);
      setLocale('zh-CN');
      h.strip.repaint();
      expect(h.el.querySelector('.it-state')?.textContent).toBe(zhWant);
      h.strip.dispose();
    }
  });
});
