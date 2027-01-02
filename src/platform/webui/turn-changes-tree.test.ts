import { describe, expect, it } from 'vitest';
import type { ManagedTopicMeta, TurnChangeTurnSummary } from '../workbench.js';
import type { Topic } from './topics.js';
import { collectDescendantTopics, sortAndPaginateTurns } from './turn-changes-tree.js';

function topic(id: string, title: string, parent?: string): Topic {
  return { id, title, lastAt: 1, ...(parent ? { parent } : {}) };
}

describe('collectDescendantTopics', () => {
  it('includes plugin managed.group child topics and their sub-agents while excluding other groups', () => {
    const live: Topic[] = [
      topic('aaaa0001', 'Iteration main'),
      topic('aaaa0002', 'Task t1'),
      topic('aaaa0003', 'Task t1 helper', 'aaaa0002'),
      topic('bbbb0001', 'Other iteration'),
      topic('bbbb0002', 'Other task'),
    ];
    const managed = new Map<string, ManagedTopicMeta>([
      ['aaaa0001', { pluginId: 'iter', key: 'a-main', pluginActive: true, role: 'primary', group: 'iter:scope-a', createdAt: 10 }],
      ['aaaa0002', { pluginId: 'iter', key: 'a-t1', pluginActive: true, role: 'work', group: 'iter:scope-a', createdAt: 20 }],
      ['bbbb0001', { pluginId: 'iter', key: 'b-main', pluginActive: true, role: 'primary', group: 'iter:scope-b', createdAt: 10 }],
      ['bbbb0002', { pluginId: 'iter', key: 'b-t1', pluginActive: true, role: 'work', group: 'iter:scope-b', createdAt: 20 }],
    ]);

    const result = collectDescendantTopics('aaaa0001', live, (id) => managed.get(id));
    expect([...result.values()]).toEqual([
      { id: 'aaaa0002', title: 'Task t1', openable: true },
      { id: 'aaaa0003', title: 'Task t1 helper', openable: true },
    ]);
  });

  it('keeps deleted stored descendants as non-openable and still reaches their live grandchildren', () => {
    const live: Topic[] = [
      topic('aaaa0001', 'Main'),
      topic('aaaa0003', 'Live grandchild', 'aaaa0002'),
    ];
    const result = collectDescendantTopics('aaaa0001', live, () => undefined, [
      { topicId: 'aaaa0002', title: 'Cleaned sub-agent' },
    ]);
    expect([...result.values()]).toEqual([
      { id: 'aaaa0002', title: 'Cleaned sub-agent', openable: false },
      { id: 'aaaa0003', title: 'Live grandchild', openable: true },
    ]);
  });

  it('guards against circular parent links and self-loops', () => {
    const live: Topic[] = [
      topic('aaaa0001', 'A', 'aaaa0002'),
      topic('aaaa0002', 'B', 'aaaa0001'),
      topic('aaaa0003', 'Self', 'aaaa0003'),
    ];
    const result = collectDescendantTopics('aaaa0001', live, () => undefined);
    expect([...result.keys()]).toEqual(['aaaa0002']);
  });
});

describe('sortAndPaginateTurns', () => {
  it('sorts newest first and sets more only when additional turns remain', () => {
    const items: TurnChangeTurnSummary[] = [
      { turn: 1, at: 100, files: 1, additions: 1, deletions: 0, roots: [] },
      { turn: 1, at: 300, files: 1, additions: 1, deletions: 0, roots: [], topicId: 'cccc0001' },
      { turn: 2, at: 200, files: 1, additions: 1, deletions: 0, roots: [] },
    ];
    const page1 = sortAndPaginateTurns([...items], 0, 2);
    expect(page1.turns.map((t) => t.at)).toEqual([300, 200]);
    expect(page1.more).toBe(true);

    const page2 = sortAndPaginateTurns([...items], 2, 2);
    expect(page2.turns.map((t) => t.at)).toEqual([100]);
    expect(page2.more).toBeUndefined();
  });
});
