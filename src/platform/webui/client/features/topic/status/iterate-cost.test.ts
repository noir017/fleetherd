// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IteratePanelRow } from '../../../../../workbench.js';
import { setLocale } from '../../../i18n/index.js';
import type { IterateHere } from '../../iterate/words.js';
import { createIterateCost, type IterateCost } from './iterate-cost.js';
import type { AgentStatus } from './types.js';

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const ROW = { id: 'abc123', name: 'sample-app', status: 'running', topics: { main: 't1', worker: 't2' } } as unknown as IteratePanelRow;
/** What an agent that tells when its cache runs out shows after a long talk, an hour later. */
const LONG: AgentStatus = { agent: 'alpha', context: { used: 123_400, size: 200_000 }, cacheExpiresAt: NOW - MIN };

let cost: IterateCost | undefined;
function setup(status: Partial<AgentStatus> | null = {}, o: { row?: Partial<IteratePanelRow>; topic?: string; done?: IterateHere['done'] } = {}) {
  document.body.innerHTML = '<div id="cost" hidden></div>';
  const el = document.getElementById('cost')!;
  const page = { status: status && { ...LONG, ...status }, here: { row: { ...ROW, ...o.row }, ...(o.done ? { done: o.done } : {}) } as IterateHere | undefined, now: NOW };
  const clear = vi.fn();
  cost = createIterateCost({ el, now: () => page.now, getTopic: () => o.topic ?? 't1', hereOf: () => page.here, status: () => page.status, clear });
  cost.sync();
  return { el, page, clear, cost };
}

beforeEach(() => setLocale('en'));
afterEach(() => {
  setLocale('en');
  cost?.dispose();
});

describe('the hint that going on in the main topic costs more', () => {
  it('is there past 80k tokens once the cache has run out, with how long it is and a button that asks to clear it', () => {
    const h = setup();
    expect(h.el.hidden).toBe(false);
    expect(h.el.textContent).toBe('Going on here costs more now 123k tokens in context, and the cache has expired Clear…');
    h.el.querySelector('button')!.click();
    expect(h.clear).toHaveBeenCalledWith('abc123');
    setLocale('zh-CN');
    h.cost.repaint();
    expect(h.el.textContent).toBe('接着聊会比较贵 上下文 123k，缓存已过期 清空…');
  });

  it.each([
    ['80k or less', { context: { used: 80_000, size: 200_000 } }, {}],
    ['a cache that is still there', { cacheExpiresAt: NOW + 1 }, {}],
    ['an agent that does not tell when its cache runs out', { cacheExpiresAt: undefined }, {}],
    ['a turn that is running, which has it read again', { live: { startedAt: NOW, steps: 0 } }, {}],
    ['no context told of yet', { context: undefined }, {}],
    ['a draft', {}, { row: { status: 'draft' as const } }],
    ['the topic of a job', {}, { topic: 't2' }],
    ['the topic of a finished job', {}, { done: { n: 1, name: 'Job 1', state: 'waiting' as const } }],
  ])('is not there with %s', (_what, status, o) => {
    expect(setup(status, o).el.hidden).toBe(true);
  });

  it('is in no other topic, and not before the agent has said anything', () => {
    const h = setup();
    h.page.here = undefined;
    h.cost.sync();
    expect([h.el.hidden, h.el.innerHTML]).toEqual([true, '']);
    expect(setup(null).el.hidden).toBe(true);
  });

  it('comes as the cache runs out and goes once the topic is cleared, while it is paused or over too', () => {
    const h = setup({ cacheExpiresAt: NOW + MIN }, { row: { status: 'paused' } });
    expect(h.el.hidden).toBe(true);
    h.page.now += MIN;
    h.cost.sync();
    expect(h.el.hidden).toBe(false);
    h.page.status = { agent: 'alpha' };
    h.cost.sync();
    expect(h.el.hidden).toBe(true);
    expect(setup({}, { row: { status: 'ended' } }).el.hidden).toBe(false);
  });

  it('keeps the focus on its button while it is drawn again', () => {
    const h = setup();
    h.el.querySelector('button')!.focus();
    h.page.status = { ...LONG, context: { used: 150_000, size: 200_000 } };
    h.cost.sync();
    expect(h.el.textContent).toContain('150k');
    expect(document.activeElement).toBe(h.el.querySelector('button'));
  });
});
