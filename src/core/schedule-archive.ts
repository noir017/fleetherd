import type { ScheduleTask } from './schedule.js';

/** How long an ended task stays in the list before it is archived. */
export const ARCHIVE_AFTER_MS = 24 * 3_600_000;
/** How long the archive keeps a task, counted from when it ended. */
export const ARCHIVE_KEEP_MS = 180 * 24 * 3_600_000;
/** What the archive may hold, tasks and run logs together; the oldest go first. */
export const ARCHIVE_MAX_BYTES = 200 * 1024 * 1024;

/** When a task ended, or undefined while it can still run (paused included). */
export function endedAt(task: ScheduleTask): number | undefined {
  if (task.state !== 'done' && task.state !== 'expired') return undefined;
  const ran = task.lastRun ? task.lastRun.at + (task.lastRun.durationMs ?? 0) : 0;
  const closed = task.state === 'expired' ? (task.expiresAt ?? 0) : 0;
  return Math.max(task.createdAt, ran, closed);
}

export function dueForArchive(task: ScheduleTask, now: number): boolean {
  const ended = endedAt(task);
  return ended !== undefined && now - ended >= ARCHIVE_AFTER_MS;
}

/** A paused fixed-session task whose window closed: it can never run again, so it is over. */
export function closedWhilePaused(task: ScheduleTask, now: number): boolean {
  return task.state === 'paused' && task.expiresAt !== undefined && now >= task.expiresAt;
}

export interface ArchivedSize {
  id: string;
  endedAt: number;
  bytes: number;
}

/** The archived tasks to delete at `now`: those past their time, then the oldest until the rest fit. */
export function archiveOverflow(entries: readonly ArchivedSize[], now: number, limits = { keepMs: ARCHIVE_KEEP_MS, maxBytes: ARCHIVE_MAX_BYTES }): string[] {
  const out: string[] = [];
  let bytes = 0;
  for (const e of [...entries].sort((a, b) => b.endedAt - a.endedAt)) {
    bytes += e.bytes;
    if (now - e.endedAt >= limits.keepMs || bytes > limits.maxBytes) out.push(e.id);
  }
  return out;
}
