// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IteratePanelRow } from '../../../../../workbench.js';
import { setLocale } from '../../../i18n/index.js';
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
};

let strip: IterateStrip | undefined;
function setup(row: IteratePanelRow | null = ROW, topic = 't1') {
  document.body.innerHTML = '<div id="strip" hidden></div>';
  const el = document.getElementById('strip')!;
  const page = { row, topic };
  const actions = { open: vi.fn(), op: vi.fn(), menu: vi.fn(), goTopic: vi.fn() };
  strip = createIterateStrip({ el, doc: document, now: () => Date.now(), getTopic: () => page.topic, rowOf: () => page.row ?? undefined, actions });
  strip.sync();
  const buttons = (): string[] => [...el.querySelectorAll('.it-btn')].map((b) => b.getAttribute('data-it')!);
  const tap = (what: string): void => el.querySelector<HTMLElement>(`[data-it="${what}"].it-btn, [data-it="${what}"]`)!.click();
  return { el, page, actions, buttons, tap, strip };
}

beforeEach(() => {
  setLocale('en');
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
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
    ['running', {}, ['results', 'pause', 'menu']],
    ['short of quota, which no press brings back', { wait: { why: 'quota', role: 'worker', until: NOW + MIN }, phase: 'work', waiting: 0 }, ['pause', 'menu']],
    ['waiting for a time', { item: undefined, phase: 'rest', wait: { why: 'none', until: NOW + 30 * MIN }, waiting: 0 }, ['go', 'menu']],
    ['paused', { status: 'paused', pause: { why: 'person', at: 1 }, waiting: 0 }, ['resume', 'menu']],
    ['ended', { status: 'ended', item: undefined, waiting: 0 }, ['resume', 'menu']],
    ['a draft', { status: 'draft', item: undefined, waiting: 0, wait: { why: 'draft' } }, ['direction', 'menu']],
  ])('has the buttons for what it is: %s', (_name, change, want) => {
    expect(setup({ ...ROW, ...change } as IteratePanelRow).buttons()).toEqual(want);
  });

  it('asks the page to do what was pressed', () => {
    const h = setup();
    h.tap('results');
    expect(h.actions.open).toHaveBeenLastCalledWith('abc123', 'results');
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
});
