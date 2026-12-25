import { linesOf, type IterateHours, type IterateLook, type Iteration } from './iterate.js';
import { stockFor } from './iterate-list.js';
import { CATCH_UP_GRACE_MS, decide, formatDay, formatInZone, nextRunOf, zonedToEpoch, type ScheduleTask } from './schedule.js';

/**
 * The times an iteration goes by: the hours it works in, and when jobs are looked for. The clock and the zone
 * come in; what a cron means and what is still made up for is schedule.ts's to say.
 */

// ── The clock on the wall ──

/** When the clock in `tz` reads `clock`, so many days after the day of `now`. A time the change to summer leaves out comes later by as much. */
function clockAt(now: number, tz: string, days: number, clock = '00:00'): number {
  const [y = 0, m = 0, d = 0] = formatDay(now, tz).split('-').map(Number);
  const [h = 0, mi = 0] = clock.split(':').map(Number);
  const at = zonedToEpoch(y, m, d + days, h, mi, 0, tz);
  const early = Date.UTC(y, m - 1, d + days, h, mi) - Date.parse(`${formatInZone(at, tz).replace(' ', 'T')}Z`);
  return at + Math.max(0, early);
}

function weekday(now: number, tz: string, days: number): number {
  const [y = 0, m = 0, d = 0] = formatDay(now, tz).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).getUTCDay();
}

/** When the hours begin again, while it is not within them. */
export function closedUntil(hours: IterateHours | undefined, tz: string, now: number): number | undefined {
  if (!hours) return undefined;
  const { from, to, days } = hours;
  const overnight = to <= from ? 1 : 0;
  // From yesterday, whose night may still go on, to the same day of the next week.
  for (let day = -1; day <= 7; day++) {
    if (days && !days.includes(weekday(now, tz, day))) continue;
    const start = clockAt(now, tz, day, from);
    if (start > now) return start;
    if (now < clockAt(now, tz, day + overnight, to)) return undefined;
  }
  return undefined;
}

// ── Times that come again ──

/** A cron as schedule.ts has it: a task, of which only the times count here. */
const timer = (cron: string, tz: string, after: number): ScheduleTask => ({
  id: '',
  name: '',
  when: { cron, tz },
  run: { kind: 'bash', command: '', timeoutMs: 0 },
  target: { platform: '', channel: '' },
  state: 'active',
  createdAt: after,
  createdBy: { conversation: '', platform: '' },
  runs: 0,
});

/** When it comes next, or undefined when it never does. Throws for what is no cron. */
export const nextOf = (cron: string, tz: string, now: number): number | undefined => nextRunOf(timer(cron, tz, now), now);

export function cronProblem(cron: string, tz: string, now: number): 'bad' | 'never' | undefined {
  try {
    return nextOf(cron, tz, now) === undefined ? 'never' : undefined;
  } catch {
    return 'bad';
  }
}

/** `missed`: too long ago to be made up for. */
export interface Due {
  planned: number;
  missed?: true;
}

/** The last time that came after `after`, if one has: several are one, as with a scheduled task. */
export function comeDue(cron: string, tz: string, after: number, now: number): Due | undefined {
  // The last hour by itself first: from there it is a few steps, and from days ago as many as there were times.
  const late = now - CATCH_UP_GRACE_MS - 1;
  const lately = decide(timer(cron, tz, Math.max(after, late)), now);
  if (lately.kind === 'run') return { planned: lately.planned };
  if (after >= late) return undefined;
  const before = decide(timer(cron, tz, after), now);
  return before.kind === 'missed' ? { planned: before.planned, missed: true } : undefined;
}

// ── Looking for jobs ──

/** So many are queued after jobs were looked for. */
export const goalOf = (look: IterateLook | undefined, lines = 1): number => (look?.when === 'cron' ? (look.max ?? stockFor(lines)) : stockFor(lines));

/** What the main agent may look for now, beside writing out what is on the list. */
export interface Looking {
  /** So many at most; absent where nothing limits it. */
  room?: number;
  /** The time this is for. */
  at?: number;
  /** When there is something to look for again, where there is nothing now. */
  until?: number;
}

export function lookingOf(it: Iteration, tz: string, now: number): Looking {
  const { look } = it.settings;
  if (!look) return {};
  if (look.when === 'never') return { room: 0 };
  if (look.when === 'always') {
    if (look.perDay === undefined) return {};
    const today = clockAt(now, tz, 0);
    const room = look.perDay - (it.found ?? []).filter((at) => at >= today).length;
    return room > 0 ? { room } : { room: 0, until: clockAt(now, tz, 1) };
  }
  const due = lookDue(it, tz, now);
  const room = roomFor(it);
  if (due && !due.missed && room > 0) return { room, at: due.planned };
  const until = nextOf(look.cron, tz, now);
  return { room: 0, ...(until !== undefined ? { until } : {}) };
}

/** How many are missing to as many as there should be. */
export const roomFor = (it: Iteration): number => Math.max(0, goalOf(it.settings.look, linesOf(it)) - it.entries.filter((e) => e.state === 'queued').length);

/** The time jobs are to be looked for that nobody has dealt with yet; the picking that is at it does. */
export function lookDue(it: Iteration, tz: string, now: number): Due | undefined {
  const { look } = it.settings;
  if (look?.when !== 'cron') return undefined;
  const { since = it.createdAt, last } = it.looks ?? {};
  return comeDue(look.cron, tz, Math.max(since, last?.planned ?? 0, it.pick?.look ?? 0), now);
}
