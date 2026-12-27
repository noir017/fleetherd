import { describe, expect, it } from 'vitest';
import type { IteratePanelRow, IterateSubagentItem } from '../../../../workbench.js';
import {
  activeIterTopicIds,
  effectiveFinishedCount,
  type FinishedSubagentState,
  isTopicInFinishedHistory,
  renderFinishedSubagentRows,
} from './iterate-subagents.js';
import type { Topic, TopicIcons } from './types.js';

const ICONS: TopicIcons = {
  more: '<svg>more</svg>',
  star: '<svg>star</svg>',
  chevronRight: '<svg>cr</svg>',
  chevronDown: '<svg>cd</svg>',
  fork: '<svg>fork</svg>',
  offline: '<svg>off</svg>',
  search: '<svg>s</svg>',
  cross: '<svg>x</svg>',
  filter: '<svg>f</svg>',
  sort: '<svg>so</svg>',
  arrowUp: '<svg>u</svg>',
  arrowDown: '<svg>d</svg>',
  copy: '<svg>c</svg>',
  power: '<svg>p</svg>',
  trash: '<svg>t</svg>',
  pause: '<svg>pa</svg>',
  play: '<svg>pl</svg>',
  clock: '<svg>cl</svg>',
  pencil: '<svg>pe</svg>',
};

function makeState(over: Partial<FinishedSubagentState> = {}): FinishedSubagentState {
  return {
    open: false,
    items: [],
    total: 0,
    hasMore: false,
    loading: false,
    loaded: false,
    loadedFinishedCount: -1,
    error: false,
    ...over,
  };
}

function makeTopic(id: string, over: Partial<Topic> = {}): Topic {
  return {
    id,
    title: id,
    lastAt: 1_000,
    ...over,
  };
}

function makeRow(over: Record<string, unknown> = {}): IteratePanelRow {
  return {
    id: 'iter1',
    name: 'sample',
    project: { dir: '/tmp/sample', branch: 'main' },
    status: 'running',
    topics: { main: 'main1', worker: 'active-w' },
    round: 2,
    phase: 'work',
    waiting: 0,
    asks: [],
    lines: [],
    ...over,
  } as unknown as IteratePanelRow;
}

function makeItem(id: string, finishedAt = 1_000): IterateSubagentItem {
  return { id, role: 'worker', job: 1, title: `Job ${id}`, outcome: 'landed', finishedAt };
}

describe('iterate-subagents deduplicated count and rendering', () => {
  it('deduplicates starred and open finished children before loading without deducting active paused-entry over topics', () => {
    const iterRow = makeRow({
      status: 'paused',
      topics: { main: 'main1', worker: 'paused-w', reviewer: 'paused-r' },
      lines: [{ n: 9, title: 'Line 9', phase: 'work', since: 100, sentBack: 0, topics: { worker: 'line-w', reviewer: 'line-r' } }],
      pick: { since: 100, topic: 'active-p' },
    });
    const activeIds = activeIterTopicIds(iterRow);
    expect([...activeIds].sort()).toEqual(['active-p', 'line-r', 'line-w', 'paused-r', 'paused-w']);

    const starredOver = makeTopic('w1', { starred: true, iterate: { id: 'iter1', role: 'worker', job: 1, state: 'over' } });
    const openOver = makeTopic('w2', { iterate: { id: 'iter1', role: 'reviewer', job: 1, state: 'over' } });
    const pausedOver = makeTopic('paused-w', { iterate: { id: 'iter1', role: 'worker', job: 2, state: 'over' } });
    const linePausedOver = makeTopic('line-r', { iterate: { id: 'iter1', role: 'reviewer', job: 9, state: 'over' } });
    const waitingChild = makeTopic('w3', { iterate: { id: 'iter1', role: 'worker', job: 3, state: 'waiting' } });
    const otherIter = makeTopic('w4', { iterate: { id: 'iter2', role: 'worker', job: 1, state: 'over' } });

    const unloaded = makeState();
    expect(isTopicInFinishedHistory(starredOver, 'iter1', activeIds, unloaded)).toBe(true);
    expect(isTopicInFinishedHistory(openOver, 'iter1', activeIds, unloaded)).toBe(true);
    expect(isTopicInFinishedHistory(pausedOver, 'iter1', activeIds, unloaded)).toBe(false);
    expect(isTopicInFinishedHistory(linePausedOver, 'iter1', activeIds, unloaded)).toBe(false);
    expect(isTopicInFinishedHistory(waitingChild, 'iter1', activeIds, unloaded)).toBe(false);
    expect(isTopicInFinishedHistory(otherIter, 'iter1', activeIds, unloaded)).toBe(false);

    // 6 finished - 1 starred = 5 (inline threshold); paused-w is NOT deducted.
    expect(
      effectiveFinishedCount({
        iterId: 'iter1',
        iterRow,
        expectedFinished: 6,
        shownChildren: [starredOver, pausedOver, linePausedOver, waitingChild, otherIter],
        state: unloaded,
      }),
    ).toBe(5);

    // 7 finished - 1 starred = 6 (collapsed); paused-w is NOT deducted.
    expect(
      effectiveFinishedCount({
        iterId: 'iter1',
        iterRow,
        expectedFinished: 7,
        shownChildren: [starredOver, pausedOver],
        state: unloaded,
      }),
    ).toBe(6);
  });

  it('keeps count stable across paginated loads when a shown finished topic is on a later page', () => {
    const iterRow = makeRow();
    const starredOnPage2 = makeTopic('w-page2', { starred: true, iterate: { id: 'iter1', role: 'worker', job: 1, state: 'over' } });
    const page1 = [makeItem('f6'), makeItem('f5'), makeItem('f4'), makeItem('f3'), makeItem('f2')];
    const allPages = [...page1, makeItem('f1'), makeItem('w-page2')];

    // Before load: 7 - 1 = 6.
    expect(
      effectiveFinishedCount({
        iterId: 'iter1',
        iterRow,
        expectedFinished: 7,
        shownChildren: [starredOnPage2],
        state: makeState(),
      }),
    ).toBe(6);

    // Page 1 loaded (hasMore: true, w-page2 not yet in state.items): still 6.
    expect(
      effectiveFinishedCount({
        iterId: 'iter1',
        iterRow,
        expectedFinished: 7,
        shownChildren: [starredOnPage2],
        state: makeState({ open: true, loaded: true, total: 7, hasMore: true, nextCursor: '1000:f2', items: page1 }),
      }),
    ).toBe(6);

    // Page 2 loaded (hasMore: false, w-page2 now in state.items): still 6.
    expect(
      effectiveFinishedCount({
        iterId: 'iter1',
        iterRow,
        expectedFinished: 7,
        shownChildren: [starredOnPage2],
        state: makeState({ open: true, loaded: true, total: 7, hasMore: false, items: allPages }),
      }),
    ).toBe(6);
  });

  it('does not deduct a topic absent from fully loaded history even if marked over outside activeIds', () => {
    const iterRow = makeRow({ topics: { main: 'main1' } });
    const orphanOver = makeTopic('not-in-history', { iterate: { id: 'iter1', role: 'worker', job: 99, state: 'over' } });
    const fullState = makeState({
      open: true,
      loaded: true,
      total: 6,
      hasMore: false,
      items: [makeItem('f6'), makeItem('f5'), makeItem('f4'), makeItem('f3'), makeItem('f2'), makeItem('f1')],
    });
    expect(
      effectiveFinishedCount({
        iterId: 'iter1',
        iterRow,
        expectedFinished: 6,
        shownChildren: [orphanOver],
        state: fullState,
      }),
    ).toBe(6);
  });

  it('renders inline without a toggle button when 6 finished items have 1 already shown in the tree, and renders Finished (6) for 7', () => {
    const iterRow = makeRow();
    const starred = makeTopic('w1', { starred: true, iterate: { id: 'iter1', role: 'worker', job: 1, state: 'over' } });
    const shownLiveIds = new Set(['w1']);

    // 6 total, 1 starred -> effectiveCount 5 -> loading note inline (no toggle button).
    const loadingInline = renderFinishedSubagentRows({
      iterId: 'iter1',
      iterRow,
      depth: 1,
      expectedFinished: 6,
      shownChildren: [starred],
      shownLiveIds,
      liveTopicIds: shownLiveIds,
      state: makeState({ loading: true }),
      icons: ICONS,
      now: 10_000,
    });
    expect(loadingInline).toHaveLength(1);
    expect(loadingInline[0]?.html).not.toContain('data-iter-finished-toggle');
    expect(loadingInline[0]?.html).toContain('wb-iter-finished-note');

    // 7 total, 1 starred -> effectiveCount 6 -> collapsed Finished (6) button before loading.
    const collapsed = renderFinishedSubagentRows({
      iterId: 'iter1',
      iterRow,
      depth: 1,
      expectedFinished: 7,
      shownChildren: [starred],
      shownLiveIds,
      liveTopicIds: shownLiveIds,
      state: makeState(),
      icons: ICONS,
      now: 10_000,
    });
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.html).toContain('data-iter-finished-toggle');
    expect(collapsed[0]?.html).toContain('6');
  });
});
