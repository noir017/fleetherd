import { describe, expect, it } from 'vitest';
import { archiveOverflow, ARCHIVE_AFTER_MS, closedWhilePaused, dueForArchive, endedAt } from './schedule-archive.js';
import type { ScheduleTask } from './schedule.js';

const T = Date.UTC(2026, 10, 1);
const HOUR = 3_600_000;

function task(over: Partial<ScheduleTask>): ScheduleTask {
  return {
    id: 'a1b2c3',
    name: 'build',
    when: { at: T, tz: 'UTC' },
    run: { kind: 'bash', command: 'true', timeoutMs: 1000 },
    target: { platform: 'web', channel: 'main' },
    state: 'done',
    createdAt: T,
    createdBy: { conversation: 'c', platform: 'web' },
    runs: 1,
    ...over,
  };
}

describe('what is over, and since when', () => {
  it('counts from the end of the last run, a run made by hand afterwards included', () => {
    expect(endedAt(task({ lastRun: { at: T + HOUR, status: 'ok', durationMs: 2 * HOUR } }))).toBe(T + 3 * HOUR);
    expect(endedAt(task({}))).toBe(T);
  });

  it('counts an expired task from the end of its window, not its last run', () => {
    expect(endedAt(task({ state: 'expired', expiresAt: T + 24 * HOUR, lastRun: { at: T + HOUR, status: 'ok' } }))).toBe(T + 24 * HOUR);
    // A finished one-shot's window says nothing: it was over when it ran.
    expect(endedAt(task({ state: 'done', expiresAt: T + 24 * HOUR, lastRun: { at: T + HOUR, status: 'ok' } }))).toBe(T + HOUR);
  });

  it('never calls an active or a paused task over, however old', () => {
    for (const state of ['active', 'paused'] as const) {
      expect(endedAt(task({ state }))).toBeUndefined();
      expect(dueForArchive(task({ state }), T + 1000 * ARCHIVE_AFTER_MS)).toBe(false);
    }
  });

  it('is due a day after it ended', () => {
    expect(dueForArchive(task({}), T + ARCHIVE_AFTER_MS - 1)).toBe(false);
    expect(dueForArchive(task({}), T + ARCHIVE_AFTER_MS)).toBe(true);
  });

  it('sees a paused task whose window closed, and leaves one that has none', () => {
    expect(closedWhilePaused(task({ state: 'paused', expiresAt: T + HOUR }), T + HOUR)).toBe(true);
    expect(closedWhilePaused(task({ state: 'paused', expiresAt: T + HOUR }), T)).toBe(false);
    expect(closedWhilePaused(task({ state: 'paused' }), T + 9999 * HOUR)).toBe(false);
  });
});

describe('what the archive gives up', () => {
  const e = (id: string, endedAt: number, bytes = 10) => ({ id, endedAt, bytes });

  it('drops what is past its time and keeps the rest', () => {
    expect(archiveOverflow([e('old', 0), e('new', 60)], 100, { keepMs: 100, maxBytes: 1000 })).toEqual(['old']);
  });

  it('drops the oldest first when it is too big, whatever order they are given in', () => {
    const entries = [e('b', 2), e('d', 4), e('a', 1), e('c', 3)];
    expect(archiveOverflow(entries, 5, { keepMs: 100, maxBytes: 20 }).sort()).toEqual(['a', 'b']);
    expect(archiveOverflow(entries, 5, { keepMs: 100, maxBytes: 40 })).toEqual([]);
  });
});
