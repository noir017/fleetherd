import { describe, expect, it } from 'vitest';
import type { ScheduleTask } from '../core/schedule.js';
import type { BackgroundTasksView } from '../types.js';
import { ScheduledRunBoard } from './scheduled-runs.js';

function bash(id: string, over: Partial<Extract<ScheduleTask['run'], { kind: 'bash' }>> = {}, thread: string | null = 't1'): ScheduleTask {
  return {
    id,
    name: `task ${id}`,
    when: { at: 0, tz: 'UTC' },
    run: { kind: 'bash', command: 'make release', timeoutMs: 3_600_000, host: 'box', ...over },
    target: { platform: 'web', channel: 'main', ...(thread ? { thread } : {}) },
    state: 'active',
    runs: 0,
    createdAt: 0,
    createdBy: { conversation: 'web#main#t1', agent: 'cc' },
  } as unknown as ScheduleTask;
}

function board() {
  const pushed: Array<{ platform: string; thread: string | undefined; view: BackgroundTasksView }> = [];
  const b = new ScheduledRunBoard((platform, address, view) => pushed.push({ platform, thread: address.thread, view }));
  return { b, pushed };
}

describe('ScheduledRunBoard', () => {
  it('shows a run in the topic it posts to while it runs, then as ended', () => {
    const { b, pushed } = board();
    b.start(bash('a1'), 1_000);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ platform: 'web', thread: 't1' });
    expect(pushed[0]!.view.tasks).toEqual([
      {
        id: 'schedule:a1',
        kind: 'scheduled',
        name: 'task a1',
        state: 'running',
        startedAt: 1_000,
        lastAt: 1_000,
        limitMs: 3_600_000,
        summary: '#a1 · box · make release',
        stoppable: true,
        hasOutput: false,
        holds: false,
      },
    ]);

    b.end('a1', 'completed', 5_000);
    expect(pushed.at(-1)!.view.tasks).toEqual([]);
    expect(pushed.at(-1)!.view.settled).toEqual([
      expect.objectContaining({ id: 'schedule:a1', state: 'completed', endedAt: 5_000, stoppable: false }),
    ]);
  });

  it('shows nothing for a run whose topic is not known before it starts, or is no topic', () => {
    const { b, pushed } = board();
    b.start(bash('n1', { session: 'new' }), 0);
    b.start(bash('d1', { session: 'daily' }), 0);
    b.start(bash('c1', {}, null), 0);
    expect(pushed).toEqual([]);
    b.end('n1', 'completed', 1);
    expect(pushed).toEqual([]);
  });

  it('keeps the latest few ended runs per topic, newest first', () => {
    const { b } = board();
    for (let i = 0; i < 7; i++) {
      b.start(bash(`r${i}`), i);
      b.end(`r${i}`, 'failed', i + 1);
    }
    const settled = b.view('web', { channel: 'main', thread: 't1' }).settled;
    expect(settled.map((t) => t.id)).toEqual(['schedule:r6', 'schedule:r5', 'schedule:r4', 'schedule:r3', 'schedule:r2']);
    expect(b.view('web', { channel: 'main', thread: 't2' })).toEqual({ tasks: [], settled: [] });
  });

  it('names a live run only from the topic it shows in', () => {
    const { b } = board();
    b.start(bash('a1'), 0);
    expect(b.liveIn({ platform: 'web', channel: 'main', thread: 't1' }, 'schedule:a1')).toBe('a1');
    expect(b.liveIn({ platform: 'web', channel: 'main', thread: 't2' }, 'schedule:a1')).toBeUndefined();
    expect(b.liveIn({ platform: 'tg', channel: 'main', thread: 't1' }, 'schedule:a1')).toBeUndefined();
    expect(b.liveIn({ platform: 'web', channel: 'main', thread: 't1' }, 'a1')).toBeUndefined();
    b.end('a1', 'completed', 1);
    expect(b.liveIn({ platform: 'web', channel: 'main', thread: 't1' }, 'schedule:a1')).toBeUndefined();
  });

  it('cuts a long command in the row', () => {
    const { b, pushed } = board();
    b.start(bash('a1', { command: 'x'.repeat(500) }), 0);
    expect(pushed[0]!.view.tasks[0]!.summary!.length).toBeLessThan(230);
  });
});
