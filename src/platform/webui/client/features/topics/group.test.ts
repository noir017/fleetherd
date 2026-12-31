import { describe, expect, it } from 'vitest';
import { displayParents } from './group.js';
import { buildTopicForest, buildTopicRows, needsGroup, rowRunning, subtreeOf, topicTree, turnsBelow } from './tree.js';
import type { ListView, Topic } from './types.js';

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: overrides.id,
    lastAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeView(topics: readonly Topic[], activeTopicId = ''): ListView {
  return { topics, activeTopicId, onScreen: activeTopicId ? [activeTopicId] : [], now: 1_700_000_100_000 };
}

describe('topics/group — display grouping separate from delegation', () => {
  it('groups an iteration with a main agent under the manager once without duplicating or self-nesting', () => {
    const manager = makeTopic({
      id: 'mgr-1',
      title: 'Iter A · main agent',
      live: true,
      managed: {
        pluginId: 'iteration',
        key: 'iter:i1:manager',
        role: 'work',
        group: 'iteration:i1',
        groupRoot: true,
        createdAt: 1000,
        pluginActive: true,
      },
    });
    const work1 = makeTopic({
      id: 'work-1',
      title: 'Iter A · task 1',
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:i1:t1:work',
        role: 'work',
        group: 'iteration:i1',
        createdAt: 2000,
        pluginActive: true,
      },
    });
    const review1 = makeTopic({
      id: 'rev-1',
      title: 'Iter A · task 1 review',
      stage: 'failed',
      managed: {
        pluginId: 'iteration',
        key: 'iter:i1:t1:review:1',
        role: 'work',
        group: 'iteration:i1',
        createdAt: 3000,
        pluginActive: true,
      },
    });
    const work2 = makeTopic({
      id: 'work-2',
      title: 'Iter A · task 2',
      running: true,
      runningSince: 1_700_000_050_000,
      live: true,
      managed: {
        pluginId: 'iteration',
        key: 'iter:i1:t2:work',
        role: 'work',
        group: 'iteration:i1',
        createdAt: 4000,
        pluginActive: true,
      },
    });

    const topics = [work2, review1, work1, manager];
    const parents = displayParents(topics);
    expect(parents.get('mgr-1')).toBeUndefined();
    expect(parents.get('work-1')).toBe('mgr-1');
    expect(parents.get('rev-1')).toBe('mgr-1');
    expect(parents.get('work-2')).toBe('mgr-1');

    // Original delegation parent stays untouched
    for (const t of topics) expect(t.parent).toBeUndefined();

    const tree = topicTree(topics);
    expect(tree.roots.map((r) => r.id)).toEqual(['mgr-1']);
    expect(tree.kids['mgr-1']?.map((c) => c.id)).toEqual(['work-2', 'rev-1', 'work-1']);

    // Folded by default: only 1 top-level row for the iteration, with child count 3 and failed/running bubbling up
    const view = makeView(topics);
    const forest = buildTopicForest(view);
    const folded = buildTopicRows(forest, view, {}, null);
    expect(folded.rows.map((r) => [r.t.id, r.depth, r.kids, r.shut, r.under])).toEqual([
      ['mgr-1', 0, 3, true, 'failed'],
    ]);
    // Worker review/failed does not leak out of the collapsed group into Needs You
    expect(needsGroup(work1, view)).toBeNull();
    expect(needsGroup(review1, view)).toBeNull();
    // Running worker bubbles up to group entry for visual status, but turnsBelow & subtreeOf stay real-delegation-only
    expect(rowRunning(manager, topics)).toBe(true);
    expect(turnsBelow('mgr-1', topics)).toBe(false);
    expect(subtreeOf('mgr-1', topics).map((t) => t.id)).toEqual(['mgr-1']);

    // Unfolding shows all original sessions once
    const expanded = buildTopicRows(forest, view, { 'mgr-1': false }, null);
    expect(expanded.rows.map((r) => [r.t.id, r.depth])).toEqual([
      ['mgr-1', 0],
      ['work-2', 1],
      ['rev-1', 1],
      ['work-1', 1],
    ]);

    // Navigating directly to a nested session forces the group open
    const childActiveView = makeView(topics, 'work-1');
    const autoOpen = buildTopicRows(buildTopicForest(childActiveView), childActiveView, {}, null);
    expect(autoOpen.rows.map((r) => r.t.id)).toEqual(['mgr-1', 'work-2', 'rev-1', 'work-1']);
  });

  it('groups an iteration without a main agent under the earliest topic and keeps the anchor stable as new topics arrive', () => {
    const t1 = makeTopic({
      id: 'nomgr-1',
      title: 'Iter B · task 1',
      managed: { pluginId: 'iteration', key: 'iter:i2:t1:work', role: 'work', group: 'iteration:i2', createdAt: 100, pluginActive: true },
    });
    const t2 = makeTopic({
      id: 'nomgr-2',
      title: 'Iter B · task 2',
      managed: { pluginId: 'iteration', key: 'iter:i2:t2:work', role: 'work', group: 'iteration:i2', createdAt: 200, pluginActive: true },
    });
    const t3 = makeTopic({
      id: 'nomgr-3',
      title: 'Iter B · task 2 review',
      managed: { pluginId: 'iteration', key: 'iter:i2:t2:review:1', role: 'work', group: 'iteration:i2', createdAt: 300, pluginActive: true },
    });

    const initial = [t2, t1];
    const view1 = makeView(initial);
    const rows1 = buildTopicRows(buildTopicForest(view1), view1, {}, null);
    expect(rows1.rows.map((r) => [r.t.id, r.kids, r.shut])).toEqual([['nomgr-1', 1, true]]);

    // Adding a newly opened topic keeps the same anchor and increments count
    const afterNew = [t3, t2, t1];
    const view2 = makeView(afterNew);
    const rows2 = buildTopicRows(buildTopicForest(view2), view2, {}, null);
    expect(rows2.rows.map((r) => [r.t.id, r.kids, r.shut])).toEqual([['nomgr-1', 2, true]]);

    // Expanding reveals every original session
    const open = buildTopicRows(buildTopicForest(view2), view2, { 'nomgr-1': false }, null);
    expect(open.rows.map((r) => [r.t.id, r.depth])).toEqual([
      ['nomgr-1', 0],
      ['nomgr-3', 1],
      ['nomgr-2', 1],
    ]);
  });

  it('preserves real delegation hierarchy beneath grouped sessions and separates multiple iterations', () => {
    const mgrA = makeTopic({
      id: 'a-mgr',
      managed: { pluginId: 'iteration', key: 'iter:a:manager', role: 'work', group: 'iteration:a', groupRoot: true, createdAt: 10, pluginActive: true },
    });
    const workA = makeTopic({
      id: 'a-work',
      managed: { pluginId: 'iteration', key: 'iter:a:t1:work', role: 'work', group: 'iteration:a', createdAt: 20, pluginActive: true },
    });
    // Real sub-agent delegated from workA
    const subOfWorkA = makeTopic({
      id: 'a-sub',
      parent: 'a-work',
      running: true,
    });
    const b1 = makeTopic({
      id: 'b-1',
      managed: { pluginId: 'iteration', key: 'iter:b:t1:work', role: 'work', group: 'iteration:b', createdAt: 30, pluginActive: true },
    });
    const b2 = makeTopic({
      id: 'b-2',
      managed: { pluginId: 'iteration', key: 'iter:b:t2:work', role: 'work', group: 'iteration:b', createdAt: 40, pluginActive: true },
    });

    const topics = [mgrA, workA, subOfWorkA, b1, b2];
    const tree = topicTree(topics);
    expect(tree.roots.map((r) => r.id)).toEqual(['a-mgr', 'b-1']);
    expect(tree.kids['a-mgr']?.map((c) => c.id)).toEqual(['a-work']);
    expect(tree.kids['a-work']?.map((c) => c.id)).toEqual(['a-sub']);
    expect(tree.kids['b-1']?.map((c) => c.id)).toEqual(['b-2']);

    // Real delegation subtree & Stop-reachability stay strictly on workA -> a-sub
    expect(subtreeOf('a-work', topics).map((t) => t.id)).toEqual(['a-work', 'a-sub']);
    expect(turnsBelow('a-work', topics)).toBe(true);
    expect(turnsBelow('a-mgr', topics)).toBe(false);
    // Display running bubbles all the way up to a-mgr
    expect(rowRunning(mgrA, topics)).toBe(true);
  });

  it('anchors on the primary persistent topic over temporary management runs and earlier legacy manager topics', () => {
    const legacyMgr = makeTopic({
      id: 'legacy-mgr',
      managed: { pluginId: 'iteration', key: 'iter:i3:manager', role: 'work', group: 'iteration:i3', groupRoot: true, createdAt: 100, pluginActive: true },
    });
    const mainChat = makeTopic({
      id: 'main-chat',
      managed: { pluginId: 'iteration', key: 'iter:i3:main', role: 'primary', group: 'iteration:i3', groupRoot: true, createdAt: 200, pluginActive: true },
    });
    const tempMgr1 = makeTopic({
      id: 'temp-mgr-1',
      managed: { pluginId: 'iteration', key: 'iter:i3:manager:r1', role: 'work', group: 'iteration:i3', groupRoot: true, createdAt: 300, pluginActive: true },
    });
    const work1 = makeTopic({
      id: 'w-1',
      managed: { pluginId: 'iteration', key: 'iter:i3:t1:work', role: 'work', group: 'iteration:i3', createdAt: 400, pluginActive: true },
    });

    const parents = displayParents([work1, tempMgr1, legacyMgr, mainChat]);
    expect(parents.get('main-chat')).toBeUndefined();
    expect(parents.get('legacy-mgr')).toBe('main-chat');
    expect(parents.get('temp-mgr-1')).toBe('main-chat');
    expect(parents.get('w-1')).toBe('main-chat');
  });
});
