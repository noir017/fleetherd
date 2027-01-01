import { describe, expect, it } from 'vitest';
import type { IteratePanelRow } from '../workbench.js';
import { open, sync, until } from './page.dom.test-helpers.js';

const MAIN = 'a0000000';
const PLAIN = 'b0000000';
const STARRED_NEW = 'a0000003';
const PAUSED_WORK = 'a0000004';

const BASE_ROW = {
  id: 'iter-fold',
  name: 'sample-app',
  project: { dir: '/home/me/projects/sample-app', branch: 'main' },
  status: 'running',
  topics: { main: MAIN },
  round: 2,
  phase: 'rest',
  waiting: 0,
  asks: [],
} as unknown as IteratePanelRow;

const foldBtn = (h: Awaited<ReturnType<typeof open>>, id: string): HTMLElement | null =>
  h.doc.querySelector(`#topics [data-topic="${id}"] .topic-fold`);
const foldCount = (h: Awaited<ReturnType<typeof open>>, id: string): string | undefined =>
  foldBtn(h, id)?.textContent?.trim();
const foldTitle = (h: Awaited<ReturnType<typeof open>>, id: string): string | null | undefined =>
  foldBtn(h, id)?.getAttribute('title');
const finishedRows = (h: Awaited<ReturnType<typeof open>>): HTMLElement[] =>
  [...h.doc.querySelectorAll<HTMLElement>('#topics [data-iter-subagent]')];
const rows = (h: Awaited<ReturnType<typeof open>>): string[] =>
  [...h.doc.querySelectorAll('#topics [data-topic]')].map((el) => el.getAttribute('data-topic')!);
const subagentCalls = (h: Awaited<ReturnType<typeof open>>): number =>
  h.calls.filter((c) => c.path.includes('iterate/subagents')).length;

describe('iteration main fold count after folding with stale finished cache', () => {
  it('updates count and en/zh tooltips immediately when a third sub-agent finishes while folded without fetching', async () => {
    const subagentsPath = '/api/iterate/subagents?id=iter-fold&limit=20';
    const twoItems = [
      { id: 'f0000002', role: 'worker', job: 2, title: 'Second job', outcome: 'landed', finishedAt: 2_000 },
      { id: 'f0000001', role: 'worker', job: 1, title: 'First job', outcome: 'landed', finishedAt: 1_000 },
    ];
    const threeItems = [
      { id: 'f0000003', role: 'worker', job: 3, title: 'Third job', outcome: 'landed', finishedAt: 3_000 },
      ...twoItems,
    ];
    const replies: Record<string, unknown> = {
      [subagentsPath]: { ok: true, items: twoItems, total: 2, hasMore: false },
    };
    const h = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 1280,
      history: true,
      replies,
    });

    const rowTwo = { ...BASE_ROW, subagents: { total: 2, running: 0, finished: 2 } };
    await h.emit(sync(PLAIN, [], [], {
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 2_000, unread: 0, live: true, iterate: { id: 'iter-fold', role: 'main', row: rowTwo } },
      ],
      tv: 1,
    }));

    expect(foldCount(h, MAIN)).toBe('2');
    expect(foldTitle(h, MAIN)).toBe('Show the 2 topics its agent opened');
    expect(subagentCalls(h)).toBe(0);

    // Expand to load 2 finished history items into the store cache.
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('initial 2 finished rows loaded', () => finishedRows(h).length === 2);
    expect(subagentCalls(h)).toBe(1);
    expect(foldCount(h, MAIN)).toBe('2');
    expect(foldTitle(h, MAIN)).toBe('Hide the 2 topics its agent opened');

    // Fold the main row.
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    expect(finishedRows(h)).toHaveLength(0);
    expect(foldCount(h, MAIN)).toBe('2');
    expect(foldTitle(h, MAIN)).toBe('Show the 2 topics its agent opened');

    // A third sub-agent finishes while the main row is folded.
    const rowThree = { ...BASE_ROW, subagents: { total: 3, running: 0, finished: 3 } };
    await h.emit({
      t: 'topics',
      tv: 2,
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 3_000, unread: 0, live: true, iterate: { id: 'iter-fold', role: 'main', row: rowThree } },
      ],
    });

    // Fold button and EN/ZH tooltips update immediately with no fetch while folded.
    expect(subagentCalls(h)).toBe(1);
    expect(foldCount(h, MAIN)).toBe('3');
    expect(foldTitle(h, MAIN)).toBe('Show the 3 topics its agent opened');

    await h.click('[data-status-id="status.locale"]');
    expect(h.doc.documentElement.lang).toBe('zh-CN');
    expect(foldCount(h, MAIN)).toBe('3');
    expect(foldTitle(h, MAIN)).toBe('展开其 Agent 打开的 3 个子话题');

    await h.click('[data-status-id="status.locale"]');
    expect(h.doc.documentElement.lang).toBe('en');
    expect(foldCount(h, MAIN)).toBe('3');
    expect(foldTitle(h, MAIN)).toBe('Show the 3 topics its agent opened');
    expect(subagentCalls(h)).toBe(1);

    // Expanding reloads finished history and matches the 3 distinct visible topics.
    replies[subagentsPath] = { ok: true, items: threeItems, total: 3, hasMore: false };
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('3 finished rows loaded after re-expand', () => finishedRows(h).length === 3);
    expect(subagentCalls(h)).toBe(2);
    expect(foldCount(h, MAIN)).toBe('3');
    expect(foldTitle(h, MAIN)).toBe('Hide the 3 topics its agent opened');
    expect(finishedRows(h).map((el) => el.getAttribute('data-iter-subagent'))).toEqual([
      'f0000003', 'f0000002', 'f0000001',
    ]);
  });

  it('deduplicates a newly finished starred child against stale cache while folded and after expanding', async () => {
    const subagentsPath = '/api/iterate/subagents?id=iter-fold&limit=20';
    const twoItems = [
      { id: 'f0000002', role: 'worker', job: 2, title: 'Second job', outcome: 'landed', finishedAt: 2_000 },
      { id: 'f0000001', role: 'worker', job: 1, title: 'First job', outcome: 'landed', finishedAt: 1_000 },
    ];
    const threeItems = [
      { id: STARRED_NEW, role: 'worker', job: 3, title: 'Starred job', outcome: 'landed', finishedAt: 3_000 },
      ...twoItems,
    ];
    const replies: Record<string, unknown> = {
      [subagentsPath]: { ok: true, items: twoItems, total: 2, hasMore: false },
    };
    const h = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 1280,
      history: true,
      replies,
    });

    const rowRunning = {
      ...BASE_ROW,
      topics: { main: MAIN, worker: STARRED_NEW },
      phase: 'work',
      subagents: { total: 3, running: 1, finished: 2 },
    };
    await h.emit(sync(PLAIN, [], [], {
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 2_500, unread: 0, live: true, iterate: { id: 'iter-fold', role: 'main', row: rowRunning } },
        { id: STARRED_NEW, title: 'Job 3: Starred job', parent: MAIN, lastAt: 2_400, unread: 0, starred: true, running: true, iterate: { id: 'iter-fold', role: 'worker', job: 3 } },
      ],
      tv: 1,
    }));

    // Expand to load the 2 finished items into the cache, then fold.
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('initial 2 finished rows loaded with starred live child', () => finishedRows(h).length === 2);
    expect(foldCount(h, MAIN)).toBe('3');
    expect(subagentCalls(h)).toBe(1);

    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    expect(foldCount(h, MAIN)).toBe('3');

    // The starred worker finishes while folded; stale cache (items=[f2,f1], hasMore=false) must not deny overlap.
    const rowFinished = {
      ...BASE_ROW,
      topics: { main: MAIN },
      phase: 'rest',
      subagents: { total: 3, running: 0, finished: 3 },
    };
    await h.emit({
      t: 'topics',
      tv: 2,
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 3_000, unread: 0, live: true, iterate: { id: 'iter-fold', role: 'main', row: rowFinished } },
        { id: STARRED_NEW, title: 'Job 3: Starred job', parent: MAIN, lastAt: 3_000, unread: 0, starred: true, iterate: { id: 'iter-fold', role: 'worker', job: 3, state: 'over' } },
      ],
    });

    expect(subagentCalls(h)).toBe(1);
    expect(foldCount(h, MAIN)).toBe('3');
    expect(foldTitle(h, MAIN)).toBe('Show the 3 topics its agent opened');

    // Expand and verify 3 distinct topics are visible (1 starred tree child + 2 non-overlapping finished rows).
    replies[subagentsPath] = { ok: true, items: threeItems, total: 3, hasMore: false };
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('reloaded finished rows exclude starred child', () => subagentCalls(h) === 2 && finishedRows(h).length === 2);
    expect(rows(h)).toContain(STARRED_NEW);
    expect(finishedRows(h).map((el) => el.getAttribute('data-iter-subagent'))).toEqual(['f0000002', 'f0000001']);
    expect(foldCount(h, MAIN)).toBe('3');
    expect(foldTitle(h, MAIN)).toBe('Hide the 3 topics its agent opened');
  });

  it('keeps paused in-progress topics undeducted with stale cache and limits search count to tree items', async () => {
    const subagentsPath = '/api/iterate/subagents?id=iter-fold&limit=20';
    const twoItems = [
      { id: 'f0000002', role: 'worker', job: 2, title: 'Second job', outcome: 'landed', finishedAt: 2_000 },
      { id: 'f0000001', role: 'worker', job: 1, title: 'First job', outcome: 'landed', finishedAt: 1_000 },
    ];
    const replies: Record<string, unknown> = {
      [subagentsPath]: { ok: true, items: twoItems, total: 2, hasMore: false },
    };
    const h = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 1280,
      history: true,
      replies,
    });

    const rowTwo = { ...BASE_ROW, subagents: { total: 2, running: 0, finished: 2 } };
    await h.emit(sync(PLAIN, [], [], {
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 2_000, unread: 0, live: true, iterate: { id: 'iter-fold', role: 'main', row: rowTwo } },
      ],
      tv: 1,
    }));

    // Load 2 finished items, then fold.
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('2 finished rows loaded before pause', () => finishedRows(h).length === 2);
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);

    // A third item finishes and a 4th in-progress worker is paused (marked over but still in row.topics.worker).
    const rowPaused = {
      ...BASE_ROW,
      status: 'paused',
      topics: { main: MAIN, worker: PAUSED_WORK },
      subagents: { total: 4, running: 0, finished: 3 },
    };
    await h.emit({
      t: 'topics',
      tv: 2,
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 4_000, unread: 0, live: true, iterate: { id: 'iter-fold', role: 'main', row: rowPaused } },
        { id: PAUSED_WORK, title: 'Job 4: Paused job', parent: MAIN, lastAt: 3_500, unread: 0, starred: true, iterate: { id: 'iter-fold', role: 'worker', job: 4, state: 'over' } },
      ],
    });

    expect(subagentCalls(h)).toBe(1);
    expect(foldCount(h, MAIN)).toBe('4');
    expect(foldTitle(h, MAIN)).toBe('Show the 4 topics its agent opened');

    // Search counts only expandable in-tree children (1: PAUSED_WORK), excluding finished history.
    const search = h.doc.querySelector<HTMLInputElement>('.wb-topics-view input[type="search"], .wb-topics-view .fh-fb-q')!;
    search.value = 'app';
    search.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    await until('search filters out plain topic', () => !rows(h).includes(PLAIN));
    expect(foldCount(h, MAIN)).toBe('1');
    expect(foldTitle(h, MAIN)).toBe('Show the 1 topic its agent opened');
  });
});
