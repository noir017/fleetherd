import { describe, expect, it } from 'vitest';
import { PRE_RECENT, PRE_RECENT_MS } from './prefetch.js';
import { MAX_STREAM_TOPICS, planStreamTopics, STREAM_BACKLOG_REACH, withinBacklog } from './stream-set.js';
import type { Topic } from './types.js';

const NOW = 1_800_000_000_000;

function topic(id: string, over: Partial<Topic> = {}): Topic {
  return { id, title: id, lastAt: NOW - 60_000, ...over };
}

describe('planStreamTopics', () => {
  it('puts the panes first, then running, needing a person, and recent topics it can follow', () => {
    const topics = [
      topic('old', { lastAt: NOW - PRE_RECENT_MS - 1 }),
      topic('recent', { lastAt: NOW - 1000 }),
      topic('needs', { stage: 'answer', lastAt: NOW - PRE_RECENT_MS * 2 }),
      topic('failed', { stage: 'failed', lastAt: NOW - 10 }),
      topic('run2', { running: true, lastAt: NOW - 20 }),
      topic('run1', { running: true, lastAt: NOW - 5 }),
      topic('sched', { running: true, scheduled: true }),
      topic('cold', { running: true, lastAt: NOW - 1 }),
      topic('pane'),
    ];
    const plan = planStreamTopics({
      open: ['pane', 'pane', 'gone'],
      topics,
      canFollow: (t) => t.id !== 'cold',
      now: NOW,
    });
    expect(plan.ids).toEqual(['pane', 'gone', 'run1', 'run2', 'needs', 'failed', 'recent']);
    expect(plan.waiting).toEqual(['cold']);
  });

  it('never carries more than the daemon takes, and never drops a pane for a background topic', () => {
    const open = Array.from({ length: 3 }, (_, i) => `p${i}`);
    const running = Array.from({ length: MAX_STREAM_TOPICS + 4 }, (_, i) =>
      topic(`r${i}`, { running: true, lastAt: NOW - i }),
    );
    const plan = planStreamTopics({ open, topics: running, canFollow: () => true, now: NOW });
    expect(plan.ids).toHaveLength(MAX_STREAM_TOPICS);
    expect(plan.ids.slice(0, 3)).toEqual(open);
    expect(plan.ids.at(-1)).toBe(`r${MAX_STREAM_TOPICS - 4}`);
  });

  it('follows only the most recent few of the idle topics', () => {
    const recent = Array.from({ length: PRE_RECENT + 3 }, (_, i) => topic(`r${i}`, { lastAt: NOW - 1000 - i }));
    const plan = planStreamTopics({ open: [], topics: recent, canFollow: () => true, now: NOW });
    expect(plan.ids).toEqual(recent.slice(0, PRE_RECENT).map((t) => t.id));
  });
});

describe('withinBacklog', () => {
  it('follows a copy the daemon backlog still reaches, of the same run', () => {
    expect(withinBacklog('a.r1.10', 'a.r1.10')).toBe(true);
    expect(withinBacklog('a.r1.10', `a.r1.${10 + STREAM_BACKLOG_REACH}`)).toBe(true);
    expect(withinBacklog('a.r1.10', `a.r1.${11 + STREAM_BACKLOG_REACH}`)).toBe(false);
    expect(withinBacklog('a.r1.10', undefined)).toBe(true);
    expect(withinBacklog('', 'a.r1.10')).toBe(false);
  });
});
