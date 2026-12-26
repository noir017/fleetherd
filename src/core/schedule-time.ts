import { Cron } from 'croner';

/**
 * When a task runs, from its cron or its one time alone. Apart from schedule.ts because the web UI's page
 * bundles it, to ask the gateway's own rule on long gaps (longGapOf) as the form is filled in: nothing
 * here may import what a browser has not got.
 */

/** How long a fixed-session task stays live after it is registered (operator's rule, 2026-09-30). */
export const FIXED_SESSION_WINDOW_MS = 24 * 3_600_000;

export type ScheduleWhen = { cron: string; tz: string } | { at: number; tz: string };

/** Throws RangeError for a name Intl does not know. */
function assertTimeZone(tz: string): void {
  new Intl.DateTimeFormat('en-US', { timeZone: tz });
}

function zonedParts(epoch: number, tz: string): Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second', number> {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(epoch));
  const get = (t: string): number => Number(parts.find((p) => p.type === t)?.value ?? NaN);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

/** `tz`'s offset from UTC at `epoch`, in ms. */
function offsetAt(epoch: number, tz: string): number {
  const p = zonedParts(epoch, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(epoch / 1000) * 1000;
}

/**
 * The instant a wall-clock time in `tz` names. Two passes, because the offset to subtract is the
 * one in force AT the answer, which on a DST boundary differs from the one at the first guess.
 */
export function zonedToEpoch(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const first = guess - offsetAt(guess, tz);
  const second = guess - offsetAt(first, tz);
  return second;
}

const two = (n: number): string => String(n).padStart(2, '0');

/**
 * `2026-10-01 08:00` in `tz` — the form every surface shows a time in — with `:ss` added when the
 * time is not on a minute. That matters for `--at +2m`, which lands wherever the clock was: shown as
 * `11:28` a run due at 11:28:28 read as minute-precision to the agent that registered it, and it
 * told the user the task would fire "a few seconds early" (observed 2026-09-30).
 */
export function formatInZone(epoch: number, tz: string): string {
  const p = zonedParts(epoch, tz);
  const base = `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
  return p.second !== 0 ? `${base}:${two(p.second)}` : base;
}

/**
 * The calendar day `epoch` falls on in `tz`, as `YYYY-MM-DD` — a daily-session task's key for
 * "which day is this run part of". The task's own zone decides, never the gateway host's; and the
 * caller passes the PLANNED time, so a run caught up after midnight still belongs to the day it
 * was meant for.
 */
export function formatDay(epoch: number, tz: string): string {
  const p = zonedParts(epoch, tz);
  return `${p.year}-${two(p.month)}-${two(p.day)}`;
}

const RELATIVE_RE = /^\+(\d+)\s*(s|m|h|d)$/i;
const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;
const CLOCK_RE = /^(\d{1,2}):(\d{2})$/;
const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * `--at`, in the forms an agent is likely to have in hand:
 *  - `+30m`, `+2h`, `+1d`            — relative to now (what "in half an hour" is);
 *  - `08:00`                         — the next time the clock in `tz` reads that;
 *  - `2026-10-01 08:00[:ss]`         — a wall-clock time in `tz`;
 *  - `2026-10-01T00:00:00Z` / `+08:00` — an absolute instant, zone and all.
 * Returns undefined for anything else, so the caller can name the forms it accepts.
 */
export function parseAt(raw: string, tz: string, now: number): number | undefined {
  const s = raw.trim();
  const rel = RELATIVE_RE.exec(s);
  if (rel) return now + Number(rel[1]) * UNIT_MS[rel[2]!.toLowerCase()]!;
  const clock = CLOCK_RE.exec(s);
  if (clock) {
    const [h, mi] = [Number(clock[1]), Number(clock[2])];
    if (h > 23 || mi > 59) return undefined;
    const today = zonedParts(now, tz);
    const at = zonedToEpoch(today.year, today.month, today.day, h, mi, 0, tz);
    return at > now ? at : zonedToEpoch(today.year, today.month, today.day + 1, h, mi, 0, tz);
  }
  const wall = WALL_RE.exec(s);
  if (wall) {
    const [y, mo, d, h, mi, sec] = wall.slice(1).map((v) => Number(v ?? 0)) as [number, number, number, number, number, number];
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) return undefined;
    return zonedToEpoch(y, mo, d, h, mi, sec, tz);
  }
  // Only an ISO string that carries its own zone; a bare date would be read as UTC, silently.
  if (/^\d{4}-\d{2}-\d{2}T.+(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

/** Five fields or a croner nickname (`@daily`). Six-field (seconds) patterns are refused. */
function singleCronFor(expr: string, tz: string): Cron {
  const trimmed = expr.trim();
  if (!trimmed.startsWith('@') && trimmed.split(/\s+/).length !== 5) {
    throw new Error(`"${expr}" is not a 5-field cron expression (minute hour day month weekday)`);
  }
  // No callback: croner arms no timer, it only computes. The daemon owns every timer there is.
  return new Cron(trimmed, { timezone: tz, paused: true });
}

/** Parses one or more 5-field cron expressions separated by semicolons. */
function cronsFor(expr: string, tz: string): Cron[] {
  const parts = expr.split(';').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error('cron expression is empty');
  }
  return parts.map((p) => singleCronFor(p, tz));
}

/** The first planned time strictly after `after`, ignoring state and window. */
export function plannedAfter(when: ScheduleWhen, after: number): number | undefined {
  if ('at' in when) return when.at > after ? when.at : undefined;
  return cronsAfter(cronsFor(when.cron, when.tz), after);
}

function cronsAfter(crons: readonly Cron[], after: number): number | undefined {
  const afterDate = new Date(after);
  let earliest: number | undefined;
  for (const c of crons) {
    const next = c.nextRun(afterDate)?.getTime();
    if (next !== undefined && (earliest === undefined || next < earliest)) {
      earliest = next;
    }
  }
  return earliest;
}

/** What a task's times are worked out from. */
export interface Timed {
  when: ScheduleWhen;
  /** The end of a fixed session's window. */
  expiresAt?: number;
  lastPlannedAt?: number;
}

/** The next planned time that is still to be handled and inside the task's window. */
export function nextTimeOf(task: Timed, now: number): number | undefined {
  const next = plannedAfter(task.when, Math.max(now, task.lastPlannedAt ?? -Infinity));
  if (next === undefined) return undefined;
  if (task.expiresAt !== undefined && next > task.expiresAt) return undefined;
  return next;
}

/** When a task is to run, or what is wrong with how that was said. */
export function parseWhen(input: { cron?: string; at?: string; tz?: string }, ctx: { now: number; defaultTz: string }): ScheduleWhen | { error: string } {
  const tz = input.tz ?? ctx.defaultTz;
  try {
    assertTimeZone(tz);
  } catch {
    return { error: `unknown time zone "${tz}" (use an IANA name such as Asia/Shanghai)` };
  }
  if (input.cron !== undefined) {
    try {
      cronsFor(input.cron, tz);
    } catch (e) {
      return { error: `--cron: ${e instanceof Error ? e.message : String(e)}` };
    }
    return { cron: input.cron.trim(), tz };
  }
  const at = parseAt(input.at!, tz, ctx.now);
  if (at === undefined) {
    return {
      error: `--at "${input.at}" is not a time I can read; use +30m / +2h, 08:00, "2026-10-01 08:00" (in --tz), or an ISO time with a zone`,
    };
  }
  if (at <= ctx.now) return { error: `--at ${formatInZone(at, tz)} (${tz}) is already in the past` };
  return { at, tz };
}

export interface LongGap {
  ms: number;
  /** Up to the first run, rather than between two. */
  first: boolean;
}

/** The first stretch over `limitMs` in which a fixed-session task leaves its conversation alone: from `now` to a run, or between two in its window. */
export function longGapOf(task: Timed, now: number, limitMs: number): LongGap | undefined {
  const until = task.expiresAt ?? Infinity;
  const first = nextTimeOf(task, now);
  if (first === undefined) return undefined;
  if (first - now > limitMs) return { ms: first - now, first: true };
  if ('at' in task.when) return undefined;
  const crons = cronsFor(task.when.cron, task.when.tz);
  // Leaps from a run to the last one within the limit of it: a cron costs about 1 ms a run, and going through all
  // 1440 of `* * * * *` held the gateway for 1.8 s (2026-12-26). croner reads whole seconds, hence the one more.
  for (let from = first; from < until; ) {
    const within = crons.map((c) => c.previousRuns(1, new Date(from + limitMs + 1_000))[0]?.getTime() ?? from);
    const last = Math.max(...within);
    if (last > from) {
      from = last;
      continue;
    }
    const next = cronsAfter(crons, from);
    if (next === undefined || next > until) return undefined;
    if (next - from > limitMs) return { ms: next - from, first: false };
    from = next;
  }
  return undefined;
}
