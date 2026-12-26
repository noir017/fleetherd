import { Cron } from 'croner';
import { fenced } from './code-fence.js';
import type { ConversationAddress } from './conversation.js';
import { formatTarget } from './conversation.js';
import type { Locale } from './i18n/index.js';
import { tWorkflows, type WorkflowMessageKey } from './i18n/workflows.js';

/**
 * Scheduled tasks as data: what a task is, when it runs next, whether a late run is still worth
 * making, and every sentence the gateway says about one. The timers, the process spawning and the
 * turns live in daemon/scheduler.ts; nothing here reads a clock — `now` is always passed in.
 *
 * ── Why the gateway schedules at all ──────────────────────────────────────────────────────────
 * The harnesses have schedulers of their own (Claude Code's CronCreate, for one), and they are
 * scoped to the harness PROCESS: the job lives in memory and fires only while that process is up.
 * This gateway reclaims an idle conversation's process after an hour and restarts every process on
 * an upgrade, so a "every morning at 8" set up that way silently stops existing by lunchtime. A
 * task kept here survives both, because it is a file and a timer in the one process that is always
 * running. (Those harness tools are deliberately left enabled — the gateway does not edit an agent's
 * toolbox. The agent-facing help says which one survives.)
 *
 * ── Two kinds, three session modes ───────────────────────────────────────────────────────────
 * - `bash`: a command, run by the daemon itself, its output posted to the target. No agent.
 * - `agent` + `fixed`: the prompt is a turn in ONE conversation — by default the topic it was
 *   registered from — so context accumulates and the user can follow up in place. Limited to a
 *   24-hour window (FIXED_SESSION_WINDOW_MS), after which the task is marked expired: a topic that a
 *   schedule keeps talking into indefinitely grows a context nobody is reading.
 * - `agent` + `new`: every run is a fresh session, in a new topic where the platform can open one.
 *   No window; this is the shape for "every morning".
 * - `agent` + `daily`: the first run of each local day opens a new topic and the rest of that
 *   day's runs join it — one conversation a day, then a fresh one tomorrow. The day is the
 *   task's own `tz` (a run belongs to the day of its PLANNED time, so a catch-up after midnight
 *   still joins the day it was meant for). Needs a cron and a platform that can open a topic:
 *   unlike `new`, there is no throwaway fallback, because a session nobody can reply into is not
 *   a conversation — it is a place output goes to die. No window; this is the shape for a
 *   briefing that should build on itself through the day.
 */

/** How long a fixed-session task stays live after it is registered (operator's rule, 2026-09-30). */
export const FIXED_SESSION_WINDOW_MS = 24 * 3_600_000;

/** The longest `--keep-context` reason, in characters. */
export const KEEP_CONTEXT_MAX = 200;

/**
 * How late a run may still be made. A run missed by less than this — the daemon was down across
 * the moment, typically for an image update — is made once as soon as it can be; later than this it
 * is recorded as missed and skipped, because an 08:00 briefing delivered at 15:00 is noise.
 */
export const CATCH_UP_GRACE_MS = 3_600_000;

/**
 * How long a run puts up with its host being away: that long before it starts, and that long past its
 * time limit once its command was sent. A closed lid or a lost network is mostly over by then, and a
 * run made later than this is one nobody expects any more.
 */
export const HOST_WAIT_MS = 10 * 60_000;

export const DEFAULT_BASH_TIMEOUT_MS = 10 * 60_000;
export const MAX_BASH_TIMEOUT_MS = 6 * 3_600_000;

/** Default and maximum times a waking bash task may wake its conversation's agent before ending. */
export const DEFAULT_WAKE_MAX = 3;
export const MAX_WAKE_MAX = 100;
export const MAX_NOTIFY_CHANNELS = 10;

export type BashCondition = 'any' | 'zero' | 'nonzero' | 'nonempty' | number[];
export type BashWakeOn = BashCondition;
export type BashNotify = 'always' | 'never' | BashCondition;

export interface BashWake {
  on: BashCondition;
  /** Optional on `new` / `daily` waking bash tasks (unlimited when absent); defaulted on `fixed`. */
  max?: number;
  /** Agent to wake when session is `new` or `daily`. */
  agent?: string;
  /** Optional model override when session is `new` or `daily`. */
  model?: string;
  /** Optional instruction appended after the bash output when waking the agent. */
  prompt?: string;
}

export function parseBashCondition(raw: string, flag = '--wake-on'): { ok: true; rule: BashCondition } | { ok: false; error: string } {
  const s = raw.trim().toLowerCase();
  if (s === 'any' || s === 'zero' || s === 'nonzero' || s === 'nonempty') return { ok: true, rule: s };
  if (!s) return { ok: false, error: `${flag} is empty; use any, zero, nonzero, nonempty, or exit codes such as 1,2` };
  const codes: number[] = [];
  for (const part of s.split(',')) {
    const p = part.trim();
    if (!/^\d+$/.test(p)) {
      return { ok: false, error: `${flag} "${raw}" is invalid; use any, zero, nonzero, nonempty, or comma-separated exit codes 0-255 (e.g. 1,2)` };
    }
    const n = Number(p);
    if (n < 0 || n > 255) {
      return { ok: false, error: `${flag} exit code ${n} is out of range (0-255)` };
    }
    if (!codes.includes(n)) codes.push(n);
  }
  codes.sort((a, b) => a - b);
  return { ok: true, rule: codes };
}

export function parseWakeOn(raw: string): { ok: true; rule: BashWakeOn } | { ok: false; error: string } {
  return parseBashCondition(raw, '--wake-on');
}

export function parseBashNotify(raw: string): { ok: true; notify: BashNotify } | { ok: false; error: string } {
  const s = raw.trim().toLowerCase();
  if (s === 'always' || s === 'any') return { ok: true, notify: 'always' };
  if (s === 'never' || s === 'off' || s === 'silent') return { ok: true, notify: 'never' };
  if (!s) return { ok: false, error: '--notify is empty; use always, never, nonempty, zero, nonzero, or exit codes such as 1,2' };
  const parsed = parseBashCondition(raw, '--notify');
  return parsed.ok ? { ok: true, notify: parsed.rule } : parsed;
}

export function formatWakeOn(rule: BashCondition): string {
  return Array.isArray(rule) ? rule.join(',') : rule;
}

export function formatBashNotify(notify: BashNotify): string {
  return Array.isArray(notify) ? notify.join(',') : notify;
}

/** It came to no exit code, for a reason that is news even without any output. */
const endedUnseen = ({ spawnError, lost, hostAway, cut }: BashOutcome): boolean => Boolean(spawnError ?? lost ?? hostAway ?? cut);

export function matchesBashCondition(rule: BashCondition, outcome: BashOutcome): boolean {
  if (outcome.aborted && !outcome.lost) return false;
  if (rule === 'any') return true;
  if (rule === 'zero') return outcome.exitCode === 0 && !outcome.timedOut && !outcome.spawnError;
  if (rule === 'nonzero') return outcome.exitCode !== 0 || outcome.timedOut || Boolean(outcome.spawnError);
  if (rule === 'nonempty') return outcome.tail.trim().length > 0 || outcome.timedOut || endedUnseen(outcome);
  return outcome.exitCode !== null && !outcome.timedOut && !outcome.spawnError && rule.includes(outcome.exitCode);
}

export function shouldWake(rule: BashWakeOn, outcome: BashOutcome): boolean {
  return matchesBashCondition(rule, outcome);
}

export function shouldNotifyBash(notify: BashNotify | undefined, outcome: BashOutcome, woke: boolean, hasWake: boolean): boolean {
  if (notify === undefined) return hasWake ? woke : true;
  if (notify === 'always') return true;
  if (notify === 'never') return false;
  return matchesBashCondition(notify, outcome);
}

/** How a run ended, for `countsAsFailure`: a command that was run, or a run the chat gets one line about. */
export type RunEnd =
  | { kind: 'command'; outcome: BashOutcome; stopped: boolean; woke: boolean }
  | { kind: 'notice'; status: ScheduleRunStatus };

/**
 * Whether a run that said something failed in a way a person has to look at, which marks its topic.
 * A `--notify` condition is its writer's word on what an exit code means, so none is a failure then;
 * a command that never got to one still is. `stopped`: by a person. `woke`: an agent's turn ran on it,
 * and how that ends is that turn's to say.
 */
export function countsAsFailure(run: ScheduleRun, end: RunEnd): boolean {
  const notify = run.kind === 'bash' ? run.notify : undefined;
  if (notify === 'never') return false;
  if (end.kind === 'notice') return end.status === 'failed' || end.status === 'missed';
  if (end.stopped || end.woke) return false;
  const { exitCode, timedOut, aborted, spawnError } = end.outcome;
  if (exitCode === null || timedOut || aborted || spawnError) return true;
  return exitCode !== 0 && (notify === undefined || notify === 'always' || notify === 'any');
}

/**
 * A task's labels: at most five, each at most this long, lowercase, and made of Unicode letters
 * and digits plus `- _ . /`. Chinese tags are letters, so they work; whitespace, commas and the
 * punctuation the chat card wraps tags in are not, which is why a tag is safe to print in a
 * backtick.
 */
export const MAX_TASK_TAGS = 5;
export const MAX_TAG_LENGTH = 24;
const TAG_CHAR = /^[\p{L}\p{N}._/-]+$/u;

/**
 * The one rule for a task's tags, wherever they come from — `schedule add/edit --tag`, a native
 * tool call, the web UI's tag editor, and the store's cleanup of a hand-edited file. Trim and
 * lowercase first, then drop duplicates, then check the length and the character set: `--tag
 * "CI, ci"` is one tag, not a refusal.
 *
 * A tag is a filter chip, so it has to be one word: whitespace would be split by the search box's
 * own word matching, and a comma is the CLI's separator. Lowercase keeps `CI` and `ci` from being
 * two chips in the panel. The character set is what makes a tag renderable anywhere the gateway
 * prints it — a task card, a TOON row, a chip — without quoting surprises.
 */
export function normalizeTags(input: readonly string[]): { ok: true; tags: string[] } | { ok: false; error: string } {
  const tags: string[] = [];
  for (const raw of input) {
    const tag = raw.trim().toLowerCase();
    if (!tag) continue;
    if ([...tag].length > MAX_TAG_LENGTH) {
      return { ok: false, error: `tag "${tag}" is longer than ${MAX_TAG_LENGTH} characters` };
    }
    if (!TAG_CHAR.test(tag)) {
      return { ok: false, error: `tag "${tag}" may contain only letters, digits and - _ . /` };
    }
    if (!tags.includes(tag)) tags.push(tag);
  }
  if (tags.length > MAX_TASK_TAGS) {
    return { ok: false, error: `a task takes at most ${MAX_TASK_TAGS} tags, got ${tags.length}` };
  }
  return { ok: true, tags };
}

/**
 * What a stored list of tags becomes after loading a file: the tags an edit would have accepted,
 * and the raw pieces that had to go. `normalizeTags` stays the judge of one tag; this only decides
 * what to do with a whole list whose count can exceed the limit. Used by `ScheduleStore`, which
 * warns about each drop and keeps the task.
 */
export function cleanTags(input: readonly string[]): { tags: string[]; dropped: Array<{ tag: string; reason: string }> } {
  const tags: string[] = [];
  const dropped: Array<{ tag: string; reason: string }> = [];
  for (const raw of input) {
    const one = normalizeTags([raw]);
    if (!one.ok) {
      dropped.push({ tag: raw, reason: one.error });
      continue;
    }
    const tag = one.tags[0];
    // An empty piece normalizes away with nothing to say; it is not a tag that was refused.
    if (tag === undefined) continue;
    if (tags.includes(tag)) {
      dropped.push({ tag: raw, reason: 'duplicate' });
      continue;
    }
    if (tags.length >= MAX_TASK_TAGS) {
      dropped.push({ tag: raw, reason: `more than ${MAX_TASK_TAGS} tags` });
      continue;
    }
    tags.push(tag);
  }
  return { tags, dropped };
}

export type ScheduleWhen = { cron: string; tz: string } | { at: number; tz: string };

export type ScheduleRun =
  | {
      kind: 'agent';
      agent: string;
      prompt: string;
      session: 'fixed' | 'new' | 'daily';
      cwd?: string;
      /**
       * The model this task's own conversations use. Only `new` and `daily` may name one: a
       * fixed-session task runs in a person's topic, whose model is that topic's `/model` choice,
       * and a bash run has no model at all.
       */
      model?: string;
    }
  /**
   * `host`: the `hosts:` entry the registering agent ran on. A command an agent wrote names that
   * agent's machine — its paths, its tools — so it runs there, not on the gateway.
   */
  | {
      kind: 'bash';
      command: string;
      cwd?: string;
      timeoutMs: number;
      host?: string;
      session?: 'fixed' | 'new' | 'daily';
      notify?: BashNotify;
      wake?: BashWake;
    };

/** Where a task's output goes: a platform instance and an address on it. */
export interface ScheduleTarget {
  platform: string;
  channel: string;
  thread?: string;
}

/**
 * `refused`: an agent run whose turn ended on the model declining the request (ACP `stopReason:
 * "refusal"` after its explanation). The run did not do its job, but nothing broke — run it again
 * or reword the prompt.
 */
export type ScheduleRunStatus = 'ok' | 'failed' | 'refused' | 'interrupted' | 'skipped' | 'missed';

/**
 * - `active`  — will run.
 * - `paused`  — kept, not run; `resume` brings it back.
 * - `expired` — a fixed-session task past its window. Kept so the list still says what it was.
 * - `done`    — a one-shot task that has had its run (or missed it).
 */
export type ScheduleState = 'active' | 'paused' | 'expired' | 'done';

/**
 * The topic a daily-session task is using today, and which day that is.
 *
 * Persisted with the task rather than held in memory, because the whole promise is that a
 * restart in the middle of the day still lands in the same conversation. `day` is the task's
 * local calendar date (`YYYY-MM-DD` in its own `tz`); when a run's planned day differs, the
 * entry is stale and a new topic is opened.
 */
export interface ScheduleDaySession {
  day: string;
  conversation: string;
  address: ConversationAddress;
  /**
   * A person typed `/model` in this topic during the day.
   *
   * Persisted with the day's topic because the conversation's override is in memory only: after a
   * restart it is gone, and a task that re-applied its own model would undo a choice the person
   * made. The task cannot put the person's model back (that choice is lost with the process, like
   * any `/model`), but it can leave the topic alone for the rest of the day.
   */
  personModel?: boolean;
}

/**
 * One finished run, kept on the task.
 *
 * `lastRun` answers "how did it go"; this answers "how have the last N gone" — the question a
 * person asks after a schedule has been quietly missing runs, and the one that used to need a
 * sub-agent reading the conversation library for each day (2026-11-13). Missed and skipped runs
 * are here too: they are exactly the ones nobody sees in the chat.
 */
export interface ScheduleRunRecord {
  /** When it ran (its start), or when a missed/skipped run was recorded. */
  at: number;
  status: ScheduleRunStatus;
  durationMs?: number;
  exitCode?: number;
  error?: string;
  /** The conversation its output went to, when it ran in one — a new/daily run opens its own. */
  conversation?: string;
  /** Bash runs only: stamp of the log file written under `<runsDir>/<task.id>/<stamp>.log`. */
  log?: string;
  /** Bash runs only: end of combined stdout+stderr, UTF-8 capped at RUN_TAIL_BYTES. */
  tail?: string;
}

/**
 * How many runs a task keeps. Bounded because the whole task is rewritten to disk on every run:
 * an every-minute task would otherwise grow `schedules.json` without limit. Twenty covers the
 * "what happened over the last few days" audit a daily task is asked about.
 */
export const MAX_RUN_HISTORY = 20;

/** Max UTF-8 bytes of bash output kept per run inside schedules.json. */
export const RUN_TAIL_BYTES = 2048;

/** Strict format of a bash run log stamp (ISO timestamp with `:` and `.` replaced by `-`). */
export const LOG_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

/** Keep at most `maxBytes` UTF-8 bytes from the end of `text` without splitting a codepoint. */
export function truncateTailUtf8(text: string, maxBytes = RUN_TAIL_BYTES): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

/**
 * A command going now on the gateway's own machine, where no later gateway can take it back: one that is still here when
 * the gateway starts was cut off, and is recorded and told then (daemon/schedule-service.ts `recordCutRuns`).
 */
export interface ScheduleGoing {
  at: number;
  planned: number;
  /** `run now`: a one-time task still has its run to come. */
  manual?: true;
  /** What the command came to, once it is over: all that is owed then is this record, whoever else was still to hear of it. */
  ended?: ScheduleRunRecord;
  /** With `ended`: it wakes the agent, which counts against `--wake-max`. */
  woke?: true;
}

export interface ScheduleTask {
  id: string;
  name: string;
  /** Free labels for the task list's filter; absent on tasks written before tags existed. */
  tags?: string[];
  /**
   * Where the web UI puts this task's sessions: higher first, and below the page's fold threshold
   * folded away. Any integer; absent means 0, which is what every task written before it is.
   */
  priority?: number;
  when: ScheduleWhen;
  run: ScheduleRun;
  target: ScheduleTarget;
  /**
   * The iteration its results go to as well (daemon/iterate-service.ts `bring`). Only a person says which, on the web
   * UI's page (security invariant 6): no input of `add` or `edit` has it.
   */
  iterate?: string;
  /**
   * With `iterate`: when the run began that has not come to that yet. One that is still here when the gateway starts was
   * cut off, and its record has to say that nothing was sent.
   */
  bringing?: number;
  going?: ScheduleGoing;
  /** Additional channels that also receive notifications when a run posts output (deduped against `target`). */
  notifyChannels?: ScheduleTarget[];
  /** The conversation a fixed-session task runs in. */
  conversation?: string;
  /** Why a fixed-session prompt that leaves its conversation alone for long runs there all the same (withReason). */
  keepContext?: string;
  /** The topic the current day's runs share: a daily session's, or the copy of what a command posts into a topic somebody named. */
  daySession?: ScheduleDaySession;
  /**
   * The topic this task's failures and notices go to when its target cannot take them; opened the
   * first time one has nowhere to go (daemon/schedule-outbox.ts).
   */
  alertTopic?: ScheduleTarget;
  state: ScheduleState;
  createdAt: number;
  /** Who registered it: the conversation and the platform it was on. */
  createdBy: { conversation: string; platform: string };
  /** Fixed-session tasks only: the end of the window. */
  expiresAt?: number;
  /**
   * The PLANNED time of the last run handled — made, skipped or missed. The next run is the first
   * planned time after it, which is what makes a restart neither repeat a run nor lose track.
   */
  lastPlannedAt?: number;
  lastRun?: { at: number; status: ScheduleRunStatus; durationMs?: number; exitCode?: number; error?: string };
  /** The last MAX_RUN_HISTORY runs, newest first. Absent on tasks written before it existed. */
  history?: ScheduleRunRecord[];
  runs: number;
  /** How many times a waking bash task has woken its conversation's agent. */
  wakes?: number;
}

/** `history` with `record` at the front, cut to MAX_RUN_HISTORY. */
export function withRun(history: readonly ScheduleRunRecord[] | undefined, record: ScheduleRunRecord): ScheduleRunRecord[] {
  return [record, ...(history ?? [])].slice(0, MAX_RUN_HISTORY);
}

// ─────────────────────────────── time ───────────────────────────────

/** Throws RangeError for a name Intl does not know. */
export function assertTimeZone(tz: string): void {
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
function plannedAfter(when: ScheduleWhen, after: number): number | undefined {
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

/** When an active task next runs, or undefined when it never will again. For display and for timers. */
export function nextRunOf(task: ScheduleTask, now: number): number | undefined {
  if (task.state !== 'active') return undefined;
  const next = plannedAfter(task.when, Math.max(now, task.lastPlannedAt ?? -Infinity));
  if (next === undefined) return undefined;
  if (task.expiresAt !== undefined && next > task.expiresAt) return undefined;
  return next;
}

/**
 * What the scheduler should do with one active task at `now`.
 *
 * - `wait`   — nothing is due; look again at `at`.
 * - `run`    — a run is due. `planned` is the LATEST planned time at or before now: a daemon that
 *              was down across several runs of an every-minute task makes one, not a burst.
 * - `missed` — the latest due run is older than the grace; record it and move on.
 * - `expire` — a fixed-session task whose window has closed.
 * - `done`   — a one-shot task with nothing left to do.
 */
export type ScheduleDecision =
  | { kind: 'wait'; at: number }
  | { kind: 'run'; planned: number }
  | { kind: 'missed'; planned: number }
  | { kind: 'expire' }
  | { kind: 'done' };

/** Guard against a pathological catch-up walk (an every-minute cron after a very long outage). */
const MAX_CATCH_UP_STEPS = 100_000;

export function decide(task: ScheduleTask, now: number, graceMs = CATCH_UP_GRACE_MS): ScheduleDecision {
  if (task.run.kind === 'bash' && task.run.wake?.max !== undefined && (task.wakes ?? 0) >= task.run.wake.max) {
    return { kind: 'done' };
  }
  // Strictly after registration: a task added at 10:00:00.000 sharp for `*/10` first runs at 10:10,
  // not the instant it is saved (which would read as the act of registering having run it).
  const from = task.lastPlannedAt ?? task.createdAt;
  const first = plannedAfter(task.when, from);
  const pastWindow = (t: number): boolean => task.expiresAt !== undefined && t > task.expiresAt;

  if (first === undefined || pastWindow(first)) {
    if (task.expiresAt === undefined) return { kind: 'done' };
    return now >= task.expiresAt ? { kind: 'expire' } : { kind: 'wait', at: task.expiresAt };
  }
  if (first > now) return { kind: 'wait', at: first };

  // Due. Walk forward to the latest planned time at or before now (still inside the window).
  let latest = first;
  for (let i = 0; i < MAX_CATCH_UP_STEPS; i++) {
    const after = plannedAfter(task.when, latest);
    if (after === undefined || after > now || pastWindow(after)) break;
    latest = after;
  }
  return now - latest <= graceMs ? { kind: 'run', planned: latest } : { kind: 'missed', planned: latest };
}

// ─────────────────────────────── registering ───────────────────────────────

/** What `schedule add` carries, already structurally validated at the IPC boundary. */
export interface NewTaskInput {
  name?: string;
  tags?: string[];
  priority?: number;
  cron?: string;
  at?: string;
  tz?: string;
  prompt?: string;
  bash?: string;
  agent?: string;
  session?: 'fixed' | 'new' | 'daily';
  cwd?: string;
  /**
   * The machine `--cwd` belongs to, named by the caller. Without it a `--cwd` is read as a path on
   * the machine the command ran on, which is what a task on another machine may not use. With it,
   * the directory is that machine's — and with no `--cwd` at all, the task starts in that machine's
   * own default directory rather than the caller's.
   *
   * For a `--bash` task it is also where the command runs: the gateway runs it, so nothing else
   * decides the machine, and its directory has to be on the machine it runs on. Without it a bash
   * task runs where the registering agent does.
   *
   * `null` names the gateway's own machine (`--host gateway`, or the web UI's machine picker):
   * there is no `hosts:` id for it, and "not given" already means "the caller's machine".
   */
  host?: string | null;
  model?: string;
  timeoutMs?: number;
  notify?: string;
  notifyChannels?: string[];
  wake?: boolean;
  wakeOn?: string;
  wakeMax?: number;
  wakePrompt?: string;
  /** Why a fixed-session prompt has to run in its conversation although it comes long after (withReason). */
  keepContext?: string;
}

/**
 * `schedule add`'s default for where a --bash task's output goes, which depends on how it was asked
 * rather than on the task: one that wakes nobody and was given neither --session nor --channel
 * opens a topic per run (`new`). Posting into the conversation it happened to be registered in, for
 * as long as the task lives, was the old default — five of one week's sixteen active tasks were
 * bound to a topic that way, and the person moved each by hand (2026-12). A task added with
 * --channel still posts straight there; tasks already registered keep what they have. (Where the
 * target takes no messages itself, a run opens a topic all the same: ScheduleService.sessionNow.)
 */
export function withAddDefaults(input: NewTaskInput, asked: { channel: boolean }): NewTaskInput {
  if (input.bash === undefined || input.session !== undefined || asked.channel || hasWakeFlags(input)) return input;
  return { ...input, session: 'new' };
}

/** What the daemon knows that the input does not. */
export interface NewTaskContext {
  now: number;
  id: string;
  defaultTz: string;
  /** Configured agent ids. */
  agents: readonly string[];
  /** The registering conversation: its key, the agent answering it, and the directory it works in. */
  from: { key: string; platform: string; agent: string; cwd?: string; host?: string };
  /** Where output goes (`--channel`, else the registering conversation's own lane). */
  target: { platform: string; address: ConversationAddress };
  /** Additional resolved targets from `notifyChannels`, when given. */
  notifyTargets?: ReadonlyArray<{ platform: string; address: ConversationAddress }>;
  /**
   * Whether the target platform can open a topic. A daily-session task is refused without it:
   * its whole point is one conversation per day that the person can reply into, and the
   * fallback `new` uses — a throwaway conversation — would be invisible to them.
   */
  canOpenTopic: boolean;
  /**
   * The conversation a fixed-session run would happen in — the target's — with the agent bound
   * there (if any). Undefined when the scope cannot name one conversation for an address.
   */
  targetConversation?: { key: string; agent?: string };
  /**
   * The rule on prompts that come back to a conversation long after (withReason): how long is too long
   * (0 = no rule), and who asks. A person is never refused; a caller from outside has no command line,
   * so it is not told of the way around. `given`: the `--channel` as it was typed, for the refusal to repeat, and
   * the conversation that typed it. Absent: no rule.
   */
  longGap?: { limitMs: number; asker: 'agent' | 'external' | 'person'; given?: { channel: string; caller: string } };
}

const NAME_LIMIT = 48;

function defaultName(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= NAME_LIMIT ? flat : `${flat.slice(0, NAME_LIMIT - 1)}…`;
}

type Built = { ok: true; task: ScheduleTask } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** The fields every kind of task shares, once `when` is known. */
type TaskBase = Omit<ScheduleTask, 'name' | 'run'>;

/**
 * Turn `schedule add` into a task, or say exactly what is wrong with it. Every refusal names the
 * flag and the fix, because the reader is an agent that will retry with whatever it is told.
 */
export function buildTask(input: NewTaskInput, ctx: NewTaskContext): Built {
  if ((input.cron === undefined) === (input.at === undefined)) return fail('give exactly one of --cron <expr> or --at <time>');
  if ((input.prompt === undefined) === (input.bash === undefined)) {
    return fail('give exactly one of --prompt <text> (an agent runs it) or --bash <command> (the daemon runs it)');
  }
  if (input.model !== undefined && !input.model.trim()) return fail('--model is empty');
  // A daily session means "the rest of today joins the first run" — a one-shot has no rest of
  // the day to join, and the run after it would be a different task.
  if (input.session === 'daily' && input.at !== undefined) {
    return fail('--session daily needs --cron: a one-shot --at has no rest of the day to join; use --session new for a one-off topic');
  }
  const baseRes = buildTaskBase(input, ctx);
  if (!baseRes.ok) return baseRes;
  const base = baseRes.base;
  if (input.bash !== undefined) return buildBashTask(input, input.bash, ctx, base);
  if (input.timeoutMs !== undefined) return fail('--timeout is for --bash tasks; an agent turn is bounded by the gateway itself');
  if (input.notify !== undefined) return fail('--notify is for --bash tasks; an agent turn posts its own reply');
  if (hasWakeFlags(input)) {
    return fail('--wake, --wake-on, --wake-max and --wake-prompt are for --bash tasks; a --prompt task already runs an agent');
  }
  const prompt = input.prompt!;
  if (!prompt.trim()) return fail('--prompt is empty');
  switch (input.session ?? 'fixed') {
    case 'fixed':
      return buildFixedTask(input, prompt, ctx, base);
    case 'new':
      return buildFreshTask(input, prompt, ctx, base);
    case 'daily':
      return buildDailyTask(input, prompt, ctx, base);
  }
}

function buildTaskBase(input: NewTaskInput, ctx: NewTaskContext): { ok: true; base: TaskBase } | { ok: false; error: string } {
  const when = parseWhen(input, ctx);
  if ('error' in when) return fail(when.error);
  const tags = taskTags(input);
  if ('error' in tags) return fail(tags.error);
  const priority = taskPriority(input.priority);
  if ('error' in priority) return fail(priority.error);
  const notifyChannels = taskNotifyChannels(ctx.target, ctx.notifyTargets);
  if ('error' in notifyChannels) return fail(notifyChannels.error);
  if (input.keepContext !== undefined && !isFixedPrompt(input)) return fail(KEEP_CONTEXT_MISPLACED);
  return {
    ok: true,
    base: {
      id: ctx.id,
      ...tags,
      ...priority,
      when,
      target: toScheduleTarget(ctx.target),
      ...notifyChannels,
      state: 'active',
      createdAt: ctx.now,
      createdBy: { conversation: ctx.from.key, platform: ctx.from.platform },
      runs: 0,
    },
  };
}

/** The tags to store, or the refusal — `{}` when none were given, so the field stays absent. */
function taskTags(input: NewTaskInput): { tags?: string[] } | { error: string } {
  if (input.tags === undefined) return {};
  const normalized = normalizeTags(input.tags);
  if (!normalized.ok) return { error: normalized.error };
  return normalized.tags.length ? { tags: normalized.tags } : {};
}

/** `{}` for the default 0, so the field stays absent on the tasks that never set one. */
function taskPriority(value: number | undefined): { priority?: number } | { error: string } {
  if (value === undefined || value === 0) return {};
  if (!Number.isSafeInteger(value)) return { error: `--priority must be an integer, got ${value}` };
  return { priority: value };
}

function toScheduleTarget(d: { platform: string; address: ConversationAddress }): ScheduleTarget {
  return {
    platform: d.platform,
    channel: d.address.channel,
    ...(d.address.thread ? { thread: d.address.thread } : {}),
  };
}

function taskNotifyChannels(
  primary: { platform: string; address: ConversationAddress },
  extras: ReadonlyArray<{ platform: string; address: ConversationAddress }> | undefined
): { notifyChannels?: ScheduleTarget[] } | { error: string } {
  if (!extras?.length) return {};
  const primaryTarget = toScheduleTarget(primary);
  const out: ScheduleTarget[] = [];
  for (const item of extras) {
    const target = toScheduleTarget(item);
    if (sameTarget(primaryTarget, target) || out.some((existing) => sameTarget(existing, target))) continue;
    out.push(target);
  }
  if (out.length > MAX_NOTIFY_CHANNELS) {
    return { error: `a task takes at most ${MAX_NOTIFY_CHANNELS} extra notify channels, got ${out.length}` };
  }
  return out.length ? { notifyChannels: out } : {};
}

function parseWhen(input: NewTaskInput, ctx: NewTaskContext): ScheduleWhen | { error: string } {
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

function hasWakeFlags(input: NewTaskInput): boolean {
  return input.wake !== undefined || input.wakeOn !== undefined || input.wakeMax !== undefined || input.wakePrompt !== undefined;
}

function buildFixedWakingBashTask(
  name: string,
  run: Extract<ScheduleRun, { kind: 'bash' }>,
  ctx: NewTaskContext,
  base: TaskBase
): Built {
  const conv = ctx.targetConversation;
  if (!conv) {
    return fail('a waking --bash task needs one conversation to wake, and this target does not name one under the current session scope');
  }
  const expiresAt = ctx.now + FIXED_SESSION_WINDOW_MS;
  const task: ScheduleTask = { ...base, name, run, conversation: conv.key, expiresAt };
  if (nextRunOf(task, ctx.now) === undefined) {
    const tz = task.when.tz;
    return fail(`a waking --bash task only lives ${FIXED_SESSION_WINDOW_MS / 3_600_000}h (until ${formatInZone(expiresAt, tz)} ${tz}) and this schedule has no run before then`);
  }
  return { ok: true, task };
}

function validateBashTimeout(timeoutMs: number): string | undefined {
  return timeoutMs < 1_000 || timeoutMs > MAX_BASH_TIMEOUT_MS
    ? `--timeout must be between 1s and ${MAX_BASH_TIMEOUT_MS / 3_600_000}h`
    : undefined;
}

function buildBashTask(input: NewTaskInput, command: string, ctx: NewTaskContext, base: TaskBase): Built {
  if (!command.trim()) return fail('--bash is empty');
  const timeoutMs = input.timeoutMs ?? DEFAULT_BASH_TIMEOUT_MS;
  const timeoutErr = validateBashTimeout(timeoutMs);
  if (timeoutErr) return fail(timeoutErr);
  const notifyRes = resolveBashNotify(input.notify);
  if (!notifyRes.ok) return notifyRes;
  const wakeRes = resolveBashWake(input, ctx);
  if (!wakeRes.ok) return wakeRes;
  const sessionRes = resolveBashSession(input, wakeRes.wake !== undefined, ctx);
  if (!sessionRes.ok) return sessionRes;
  const nonWakeErr = nonWakingBashError(input, wakeRes.wake !== undefined);
  if (nonWakeErr) return fail(nonWakeErr);
  // The machine it runs on: the one named, else the registering agent's. Its directory follows the
  // same rule a `new` task's does (taskCwd): named machine, nothing inferred from the caller.
  const host = input.host !== undefined ? (input.host ?? undefined) : ctx.from.host;
  const cwd = taskCwd(input, ctx);
  const run = makeBashRun({ command, timeoutMs, cwd, host, session: sessionRes.session, notify: notifyRes.notify, wake: wakeRes.wake });
  const name = input.name?.trim() || defaultName(command);
  if (wakeRes.wake && (run.session ?? 'fixed') === 'fixed') return buildFixedWakingBashTask(name, run, ctx, base);
  return firstRunCheck({ ...base, name, run }, ctx.now);
}

function makeBashRun(p: {
  command: string;
  timeoutMs: number;
  cwd?: string;
  host?: string;
  session?: 'fixed' | 'new' | 'daily';
  notify?: BashNotify;
  wake?: BashWake;
}): Extract<ScheduleRun, { kind: 'bash' }> {
  return {
    kind: 'bash',
    command: p.command,
    timeoutMs: p.timeoutMs,
    ...(p.cwd ? { cwd: p.cwd } : {}),
    ...(p.host ? { host: p.host } : {}),
    ...(p.session ? { session: p.session } : {}),
    ...(p.notify ? { notify: p.notify } : {}),
    ...(p.wake ? { wake: p.wake } : {}),
  };
}

function nonWakingBashError(input: NewTaskInput, waking: boolean): string | undefined {
  if (waking) return undefined;
  if (input.model !== undefined) return '--model is for --prompt tasks or waking --bash tasks (--session new/daily)';
  if (input.agent !== undefined) return '--agent is for --prompt tasks or waking --bash tasks (--session new/daily)';
  return undefined;
}

function resolveBashNotify(raw: string | undefined): { ok: true; notify?: BashNotify } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  const parsed = parseBashNotify(raw);
  if (!parsed.ok) return parsed;
  return { ok: true, notify: parsed.notify };
}

function resolveBashSession(
  input: NewTaskInput,
  waking: boolean,
  ctx: NewTaskContext
): { ok: true; session?: 'fixed' | 'new' | 'daily' } | { ok: false; error: string } {
  if (input.session === undefined) return { ok: true };
  if (input.session === 'fixed' && !waking) {
    return fail(
      '--session fixed on --bash is only for waking tasks; to post every run into one conversation, name it with --channel (`fleetherd channels` lists them, current: true is this one), or use --session new / --session daily to open a topic'
    );
  }
  if (input.session === 'daily' && !ctx.canOpenTopic) {
    return fail(
      '--session daily needs a target that can open a topic with no message to reply to (the web UI, a Telegram forum group): ' +
        'use --session new to open a fresh topic or post into the chat instead'
    );
  }
  return { ok: true, session: input.session };
}

function resolveBashWake(input: NewTaskInput, ctx: NewTaskContext): { ok: true; wake?: BashWake } | { ok: false; error: string } {
  const rawOn = input.wakeOn?.trim().toLowerCase();
  const isOff = rawOn === 'off';
  if (input.wake === true && isOff) return fail('--wake and --wake-on off contradict each other');
  if (input.wake === false && rawOn !== undefined && !isOff) return fail('--wake off and --wake-on contradict each other');
  const enabled = input.wake === true || (rawOn !== undefined && !isOff) || input.wakePrompt !== undefined;
  if (!enabled) {
    return input.wakeMax !== undefined
      ? fail('--wake-max is for a waking --bash task (pass --wake or --wake-on)')
      : { ok: true };
  }
  const parsedOn = input.wakeOn !== undefined ? parseWakeOn(input.wakeOn) : ({ ok: true, rule: 'any' } as const);
  if (!parsedOn.ok) return parsedOn;
  const prompt = input.wakePrompt?.trim();
  if (input.wakePrompt !== undefined && !prompt) return fail('--wake-prompt is empty');
  return buildBashWakeConfig(input, parsedOn.rule, prompt, ctx);
}

function buildBashWakeConfig(
  input: NewTaskInput,
  rule: BashCondition,
  prompt: string | undefined,
  ctx: NewTaskContext
): { ok: true; wake: BashWake } | { ok: false; error: string } {
  const session = input.session ?? 'fixed';
  const max = session === 'fixed' ? (input.wakeMax ?? DEFAULT_WAKE_MAX) : input.wakeMax;
  if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > MAX_WAKE_MAX)) {
    return fail(`--wake-max must be an integer between 1 and ${MAX_WAKE_MAX}`);
  }
  if (session === 'fixed') {
    if (input.model !== undefined) {
      return fail('a fixed-session waking --bash task uses its topic model; use --session new or --session daily to set --model');
    }
    if (input.agent !== undefined) {
      return fail('a fixed-session waking --bash task wakes its topic agent; use --session new or --session daily to set --agent');
    }
    return { ok: true, wake: { on: rule, max: max!, ...(prompt ? { prompt } : {}) } };
  }
  const agent = input.agent ?? ctx.from.agent;
  const unknown = checkAgent(agent, ctx);
  if (unknown) return fail(unknown);
  const model = input.model?.trim();
  return {
    ok: true,
    wake: {
      on: rule,
      ...(max !== undefined ? { max } : {}),
      agent,
      ...(model ? { model } : {}),
      ...(prompt ? { prompt } : {}),
    },
  };
}

function checkAgent(agent: string, ctx: NewTaskContext): string | undefined {
  return ctx.agents.includes(agent) ? undefined : `unknown agent "${agent}"; configured: ${ctx.agents.join(', ')}`;
}

/** One conversation, one agent, 24 hours. */
function buildFixedTask(input: NewTaskInput, prompt: string, ctx: NewTaskContext, base: TaskBase): Built {
  if (input.model !== undefined) {
    return fail(
      'a fixed-session task runs in this conversation, whose model is set with /model there and belongs to whoever is talking; use --session new or --session daily to give a task its own model'
    );
  }
  const conv = ctx.targetConversation;
  if (!conv) {
    return fail('a fixed-session task needs one conversation to run in, and this target does not name one under the current session scope; use --session new');
  }
  if (input.cwd !== undefined) {
    return fail('a fixed-session task runs where its topic already works; /cd there to move it, or use --session new --cwd <dir>');
  }
  if (input.host !== undefined) {
    return fail('--host names the machine a --cwd belongs to, and a fixed-session task has no --cwd: it runs where its topic already works');
  }
  const agent = input.agent ?? conv.agent ?? ctx.from.agent;
  const unknown = checkAgent(agent, ctx);
  if (unknown) return fail(unknown);
  if (conv.agent !== undefined && conv.agent !== agent) {
    return fail(`that topic is answered by ${conv.agent} and a topic keeps its agent, so a fixed-session task there runs with ${conv.agent}; use --session new to run ${agent}`);
  }
  const expiresAt = ctx.now + FIXED_SESSION_WINDOW_MS;
  const task: ScheduleTask = {
    ...base,
    name: input.name?.trim() || defaultName(prompt),
    run: { kind: 'agent', agent, prompt, session: 'fixed' },
    conversation: conv.key,
    expiresAt,
  };
  if (nextRunOf(task, ctx.now) === undefined) {
    const tz = task.when.tz;
    return fail(`a fixed-session task only lives ${FIXED_SESSION_WINDOW_MS / 3_600_000}h (until ${formatInZone(expiresAt, tz)} ${tz}) and this schedule has no run before then; use --session new for a longer-lived one`);
  }
  return withReason(task, input, ctx);
}

const KEEP_CONTEXT_MISPLACED =
  '--keep-context is for a --prompt task with --session fixed (the default), and says why it has to run in its conversation; a --bash task and --session new or daily take none';

const isFixedPrompt = (input: NewTaskInput): boolean => input.bash === undefined && (input.session ?? 'fixed') === 'fixed';

interface LongGap {
  ms: number;
  /** Up to the first run, rather than between two. */
  first: boolean;
}

/** The first stretch over `limitMs` in which a fixed-session task leaves its conversation alone: from `now` to a run, or between two in its window. */
function longGapOf(task: ScheduleTask, now: number, limitMs: number): LongGap | undefined {
  const until = task.expiresAt ?? Infinity;
  const first = nextRunOf({ ...task, state: 'active' }, now);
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

/**
 * A prompt that comes back to a conversation long after its last turn most likely finds the model's cache of it
 * expired, and the whole conversation is paid for again. So an agent is refused once, with the way around it,
 * and a reason lets it through. Only the times are looked at: which agent it is, and how long its cache lasts, is
 * not asked. The reason is kept while there is such a gap. `edited`: the task's id, on an edit.
 */
function withReason(task: ScheduleTask, input: Pick<EditTaskInput, TimeOrShape>, ctx: NewTaskContext, edited?: string): Built {
  const { keepContext: own, ...rest } = task;
  const limitMs = ctx.longGap?.limitMs ?? 0;
  const gap = limitMs > 0 && shapeOf(task.run) === 'fixed' ? longGapOf(task, ctx.now, limitMs) : undefined;
  if (!gap) return { ok: true, task: rest };
  const reason = reasonGiven(input) ?? own;
  if (reason === undefined) {
    if (ctx.longGap?.asker === 'person') return { ok: true, task: rest };
    const daily = 'cron' in task.when && ctx.canOpenTopic;
    if (ctx.longGap?.asker === 'external') return fail(longGapRefusal(gap, limitMs, daily, undefined, edited));
    const given = ctx.longGap?.given;
    const there = given === undefined || task.conversation === given.caller ? undefined : targetId(task.target);
    return fail(longGapRefusal(gap, limitMs, daily, { line: reasonCommand(input, edited, given?.channel), there }, edited));
  }
  const length = [...reason].length;
  if (length > KEEP_CONTEXT_MAX) return fail(`--keep-context takes at most ${KEEP_CONTEXT_MAX} characters, got ${length}`);
  return { ok: true, task: { ...rest, keepContext: reason } };
}

/** On one line, as the card prints it; a blank one is none. */
const reasonGiven = ({ keepContext }: Pick<EditTaskInput, 'keepContext'>): string | undefined => keepContext?.replace(/\s+/g, ' ').trim() || undefined;

/** What the refusal's command line repeats of what was asked for. */
type TimeOrShape = 'cron' | 'at' | 'tz' | 'session' | 'prompt' | 'keepContext';

/** `there`: the conversation the task was to run in, when `--channel` named another than the one that asks. */
function longGapRefusal(gap: LongGap, limitMs: number, daily: boolean, command: { line: string; there?: string } | undefined, edited: string | undefined): string {
  const there = command?.there;
  const when = gap.first ? `its first run is ${toTheMinute(gap.ms)} away` : `two of its runs are ${toTheMinute(gap.ms)} apart`;
  return (
    `${edited === undefined ? 'not registered' : 'nothing was changed'}: ${when}, over the ${toTheMinute(limitMs)} set here for a prompt that runs in an existing conversation. ` +
    `By then the model's cache of that conversation has most likely expired, and the whole conversation is read again at full price. ` +
    `Use --session new${daily ? ' (or daily)' : ''} instead, and write the background it needs into the prompt: a new session cannot see ${there === undefined ? 'this conversation' : `${there}, the conversation it was to run in`}.` +
    (command === undefined ? '' : ` If it really has to run in ${there ?? 'this conversation'}, do it on the command line, with the same options and the reason: ${command.line}`)
  );
}

/** `2h36m`, rounded up: formatDuration would print a gap just over the limit as the limit itself. */
function toTheMinute(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  const [h, m] = [Math.floor(minutes / 60), minutes % 60];
  return `${h > 0 ? `${h}h` : ''}${m > 0 || h === 0 ? `${m}m` : ''}`;
}

function reasonCommand(input: Pick<EditTaskInput, TimeOrShape>, edited: string | undefined, channel: string | undefined): string {
  return [
    'fleetherd schedule',
    edited === undefined ? 'add' : `edit ${edited}`,
    ...(channel === undefined ? [] : [`--channel ${shellWord(channel)}`]),
    ...(['cron', 'at', 'tz', 'session'] as const).flatMap((k) => (input[k] === undefined ? [] : [`--${k} ${shellWord(input[k])}`])),
    ...(input.prompt === undefined ? [] : ['--prompt "<the prompt>"']),
    '--keep-context "<why>"',
  ].join(' ');
}

const shellWord = (word: string): string => (/^[\w+:.,/@-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/**
 * Where a `new` or `daily` task starts.
 *
 * Without `--host` it is the caller's directory when none was given: a task registered here runs
 * here, and "here" is where the registering conversation works. With `--host` the caller is naming
 * a machine whose directories it cannot see, so nothing is inferred — the task starts in exactly
 * the `--cwd` it was given, or in that machine's own default directory.
 */
function taskCwd(input: NewTaskInput, ctx: NewTaskContext): string | undefined {
  if (input.host !== undefined) return input.cwd;
  return input.cwd ?? ctx.from.cwd;
}

/** A fresh session every run, with no window. */
function buildFreshTask(input: NewTaskInput, prompt: string, ctx: NewTaskContext, base: TaskBase): Built {
  const agent = input.agent ?? ctx.from.agent;
  const unknown = checkAgent(agent, ctx);
  if (unknown) return fail(unknown);
  const cwd = taskCwd(input, ctx);
  const model = input.model?.trim();
  return firstRunCheck(
    {
      ...base,
      name: input.name?.trim() || defaultName(prompt),
      run: { kind: 'agent', agent, prompt, session: 'new', ...(cwd ? { cwd } : {}), ...(model ? { model } : {}) },
    },
    ctx.now
  );
}

/** One session a day: the first run opens the topic, the rest of that day's runs join it. */
function buildDailyTask(input: NewTaskInput, prompt: string, ctx: NewTaskContext, base: TaskBase): Built {
  if (!ctx.canOpenTopic) {
    return fail(
      '--session daily needs a target that can open a topic with no message to reply to (the web UI, a Telegram forum group): ' +
        'each day gets its own conversation, and without one the runs would have nowhere the user can reply; ' +
        'use --session new to post into the chat instead'
    );
  }
  const agent = input.agent ?? ctx.from.agent;
  const unknown = checkAgent(agent, ctx);
  if (unknown) return fail(unknown);
  const cwd = taskCwd(input, ctx);
  const model = input.model?.trim();
  return firstRunCheck(
    {
      ...base,
      name: input.name?.trim() || defaultName(prompt),
      run: { kind: 'agent', agent, prompt, session: 'daily', ...(cwd ? { cwd } : {}), ...(model ? { model } : {}) },
    },
    ctx.now
  );
}

function firstRunCheck(task: ScheduleTask, now: number): Built {
  return nextRunOf(task, now) === undefined ? fail('that schedule never runs') : { ok: true, task };
}

// ─────────────────────────────── changing one ───────────────────────────────

/** What a task is: a bash command, or a prompt in one of the three session modes. */
export type TaskShape = 'bash' | 'fixed' | 'new' | 'daily';

/** The settings a task keeps beyond its name, time, text, target and tags. */
export type TaskSetting = 'agent' | 'model' | 'cwd' | 'host' | 'timeout' | 'wake' | 'notify' | 'at';

/**
 * Which settings each shape keeps — `at` meaning it may be a one-shot rather than a cron.
 *
 * buildTask is the judge: it refuses a setting a shape has no place for, in its own words, and
 * schedule.test.ts checks this table against it shape by shape. The table is what the refusals
 * look like read the other way, for the two places that need the whole picture at once: an edit
 * that changes a task's shape carries over only the settings the new shape keeps (mergedInput),
 * and the web UI's form shows a field only where the shape it is set to keeps one.
 *
 * `host` is a bash task's machine. A prompt task runs on its agent's machine and stores none —
 * `--host` there only says which machine a `--cwd` is on.
 */
export const SHAPE_SETTINGS: Readonly<Record<TaskShape, readonly TaskSetting[]>> = {
  bash: ['cwd', 'host', 'timeout', 'wake', 'notify', 'at'],
  fixed: ['agent', 'at'],
  new: ['agent', 'model', 'cwd', 'at'],
  daily: ['agent', 'model', 'cwd'],
};

export function shapeOf(run: ScheduleRun): TaskShape {
  return run.kind === 'bash' ? 'bash' : run.session;
}

/**
 * What `schedule edit` may change: everything a task has, including what it is and where it posts.
 *
 * A field left out keeps the task's own value, as long as the task's shape after the edit still
 * has a place for it (SHAPE_SETTINGS) — turning a new-session task into a fixed one leaves its
 * directory and model behind, because a fixed session runs in its topic's. A field that IS given
 * goes to buildTask as it is, so one the new shape has no place for is refused in add's words.
 * Where it posts is not here: the target is the context's (NewTaskContext.target), as for add.
 */
export interface EditTaskInput {
  name?: string;
  /** The whole group: `[]` clears every tag, undefined keeps the task's own. */
  tags?: string[];
  /** `0` puts the task back to the default; undefined keeps the task's own. */
  priority?: number;
  cron?: string;
  at?: string;
  tz?: string;
  /** Given to a bash task, it becomes a prompt task; see mergedInput for what it keeps. */
  prompt?: string;
  /** Given to a prompt task, it becomes a bash task. */
  bash?: string;
  agent?: string;
  /** A prompt task's session mode. With `prompt` it is the session of a bash task turned into one. */
  session?: 'fixed' | 'new' | 'daily';
  /**
   * `null` drops the task's directory, so it starts in its agent's own default (or, for a bash
   * task, the gateway's). Only the web UI's form sends it: a field a person empties has to mean
   * something, and "keep the old value" would be a form that half works. The CLI has no way to
   * say it — `--cwd ""` is resolved to the shell's directory before it gets here.
   */
  cwd?: string | null;
  /** The machine the `--cwd` this edit gives belongs to, and a bash task's machine; see NewTaskInput.host. */
  host?: string | null;
  /** `null` drops the task's model, so its conversations start on the agent's own; see `cwd`. */
  model?: string | null;
  timeoutMs?: number;
  /** `null` resets bash notification rule back to default. */
  notify?: string | null;
  /** Full replacement list (`[]` clears extra notify channels; undefined keeps existing). */
  notifyChannels?: string[];
  wake?: boolean;
  /** `'off'` or `null` disables waking on an existing bash task. */
  wakeOn?: string | null;
  /** `null` clears the wake cap on a `new` / `daily` waking bash task. */
  wakeMax?: number | null;
  /** `null` clears the wake prompt on a waking bash task. */
  wakePrompt?: string | null;
  /** See NewTaskInput.keepContext. */
  keepContext?: string;
}

/**
 * Change a task in place, or say exactly what is wrong with the change.
 *
 * The merged task goes through `buildTask` unchanged, so every rule is the one `schedule add`
 * enforces — the same refusals, word for word. What edit adds is what the id means, and that holds
 * whatever the edit changes, its kind, session and target included:
 *
 * - kept: id, createdAt, createdBy, state, tags and priority (unless given), runs, lastRun and history. They are
 *   the record of what this id has done, and each run in the history names its own conversation,
 *   so a task that now does something else still shows truthfully what it did before — clearing
 *   them would erase the audit trail at the one moment someone changed what the task does. The
 *   change itself is announced by the card the service posts.
 * - lastPlannedAt: kept while the time rule is the same, else now (see the comment below). A change
 *   of kind or target is not a change of time: the run planned at 08:00 was handled, whatever ran.
 * - a fixed session's conversation and window (expiresAt): kept only while the task stays a fixed
 *   session in the same conversation. An edit is not a new registration and must not extend how long
 *   a schedule may talk into someone's own conversation. A task that BECOMES a fixed session — from
 *   another mode, or pointed at another conversation — starts talking into that conversation now,
 *   and gets the 24 hours `add` would give it there; one that stops being fixed has no window at all.
 * - a daily task's topic for today (daySession): see withoutStaleDayTopic.
 * - the reason a fixed session gave for a long gap (keepContext): see editedReason.
 *
 * A refusal is a value, not a throw, and nothing is written: the caller still holds the old task.
 */
export function editTask(task: ScheduleTask, input: EditTaskInput, ctx: NewTaskContext): Built {
  const blocked = editRefusal(task, input);
  if (blocked) return fail(blocked);

  // The rule on long gaps is for the task as it is after the edit, its own window and all (editedReason).
  const { longGap: _later, ...plain } = ctx;
  const built = buildTask(mergedInput(task, input), plain);
  if (!built.ok) return built;

  const edited = preserveTask(task, built.task);
  // A new time rule starts now. Carrying the old lastPlannedAt over would let a schedule that
  // never existed catch up a run it "missed" — an edit at 10:00 to "0 9 * * *" would fire at once
  // (inside the catch-up grace) while the card says tomorrow 09:00. Keeping it when the rule did
  // not change is the other half: renaming a task must not swallow a run that is already due.
  const next = sameWhen(task.when, edited.when) ? edited : { ...edited, lastPlannedAt: ctx.now };

  const windowProblem = fixedWindowProblem(next, ctx.now);
  if (windowProblem) return fail(windowProblem);
  if (next.run.kind === 'bash' && next.run.wake?.max !== undefined && (next.wakes ?? 0) >= next.run.wake.max) {
    return fail(`#${task.id} has already woken ${next.wakes} time(s); raise --wake-max above ${next.wakes}`);
  }
  return editedReason(task, withoutStaleDayTopic(task, next), input, ctx);
}

/**
 * The rule on long gaps (withReason) for an edit. It is asked again only when the edit changes when the task runs,
 * its session, its kind or where it goes, or gives a reason: renaming a task registered long ago must not fail
 * over it. A reason given before stands while the task stays a fixed session in the same conversation.
 */
function editedReason(task: ScheduleTask, next: ScheduleTask, input: EditTaskInput, ctx: NewTaskContext): Built {
  const same = shapeOf(task.run) === shapeOf(next.run) && task.conversation === next.conversation;
  const kept = same && task.keepContext !== undefined ? { ...next, keepContext: task.keepContext } : next;
  const untouched = same && sameWhen(task.when, next.when) && sameTarget(task.target, next.target);
  return untouched && reasonGiven(input) === undefined ? { ok: true, task: kept } : withReason(kept, input, ctx, task.id);
}

/**
 * Rebase an edit onto the task's latest runtime state (runs, history, lastRun, lastPlannedAt,
 * state, daySession, alertTopic, the run going now, the iteration its results go to) so edits while a run is in flight or finishing never clobber run records.
 */
export function rebaseEdit(before: ScheduleTask, edited: ScheduleTask, current: ScheduleTask): Built {
  const locked = editLockOf(current);
  if (locked) return fail(locked);
  const lastPlannedAt = sameWhen(before.when, edited.when)
    ? current.lastPlannedAt
    : current.lastPlannedAt !== undefined && edited.lastPlannedAt !== undefined
      ? Math.max(edited.lastPlannedAt, current.lastPlannedAt)
      : (edited.lastPlannedAt ?? current.lastPlannedAt);
  const { lastRun: _lr, history: _h, lastPlannedAt: _lp, daySession: _ds, iterate: _i, bringing: _b, going: _g, ...config } = edited;
  const merged: ScheduleTask = {
    ...config,
    state: current.state,
    runs: current.runs,
    ...(config.run.kind === 'bash' && config.run.wake && current.wakes !== undefined ? { wakes: current.wakes } : {}),
    ...(current.lastRun !== undefined ? { lastRun: current.lastRun } : {}),
    ...(current.history !== undefined ? { history: current.history } : {}),
    ...(lastPlannedAt !== undefined ? { lastPlannedAt } : {}),
    ...(current.daySession !== undefined ? { daySession: current.daySession } : {}),
    ...(current.alertTopic !== undefined ? { alertTopic: current.alertTopic } : {}),
    ...notTheEdits(current),
  };
  return { ok: true, task: withoutStaleDayTopic(current, merged) };
}

/**
 * Why no edit of this task can succeed, whatever it changes: the task is over. Exported for the web
 * UI's task page, which says so instead of offering a form every save of which would be refused.
 */
export function editLockOf(task: ScheduleTask): string | undefined {
  if (task.state === 'expired') {
    return `#${task.id} has expired (a fixed-session task lives ${FIXED_SESSION_WINDOW_MS / 3_600_000}h); add a new task instead`;
  }
  if (task.state === 'done') {
    if (task.run.kind === 'bash' && task.run.wake?.max !== undefined && (task.wakes ?? 0) >= task.run.wake.max) {
      return `#${task.id} reached its wake limit (${task.run.wake.max}) and has ended; add a new task instead`;
    }
    return `#${task.id} was a one-time task and has already had its run; add a new task instead`;
  }
  return undefined;
}

/** What an edit refuses before `buildTask` is even asked: a task that is over, or two kinds at once. */
function editRefusal(task: ScheduleTask, input: EditTaskInput): string | undefined {
  const locked = editLockOf(task);
  if (locked) return locked;
  if (input.prompt !== undefined && input.bash !== undefined) {
    return 'give at most one of --prompt <text> or --bash <command>';
  }
  return undefined;
}

/**
 * `buildTask` builds a NEW task: it stamps createdAt, starts at zero runs and has no history. All of
 * that belongs to the task being edited, not to the edit. What the built task says about where and
 * how it runs — its target, its run, a fixed session's conversation — is the edit's, except a fixed
 * session's window, which stays the one it was registered with while it runs in the same conversation.
 */
function isBoundFixedTask(task: ScheduleTask): boolean {
  if (task.conversation === undefined) return false;
  if (task.run.kind === 'agent') return task.run.session === 'fixed';
  return task.run.wake !== undefined && (task.run.session ?? 'fixed') === 'fixed';
}

function preserveTask(task: ScheduleTask, built: ScheduleTask): ScheduleTask {
  const { expiresAt: newWindow, conversation, daySession: _none, ...fresh } = built;
  const sameSession = conversation !== undefined && isBoundFixedTask(task) && task.conversation === conversation;
  const window = sameSession ? task.expiresAt : newWindow;
  const keepWakes =
    built.run.kind === 'bash' &&
    built.run.wake !== undefined &&
    task.wakes !== undefined &&
    ((built.run.session ?? 'fixed') !== 'fixed' || sameSession);
  return {
    ...fresh,
    id: task.id,
    createdAt: task.createdAt,
    createdBy: task.createdBy,
    state: task.state,
    runs: task.runs,
    ...(keepWakes ? { wakes: task.wakes } : {}),
    ...(task.lastRun !== undefined ? { lastRun: task.lastRun } : {}),
    ...(task.history !== undefined ? { history: task.history } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    ...(window !== undefined ? { expiresAt: window } : {}),
    ...(task.lastPlannedAt !== undefined ? { lastPlannedAt: task.lastPlannedAt } : {}),
    ...(task.daySession !== undefined ? { daySession: task.daySession } : {}),
    ...(task.alertTopic !== undefined ? { alertTopic: task.alertTopic } : {}),
    ...notTheEdits(task),
  };
}

/** The iteration a task's results go to, and its run going now: as they are, whatever an edit began from. */
const notTheEdits = ({ iterate, bringing, going }: ScheduleTask): Pick<ScheduleTask, 'iterate' | 'bringing' | 'going'> => ({
  ...(iterate !== undefined ? { iterate } : {}),
  ...(bringing !== undefined ? { bringing } : {}),
  ...(going !== undefined ? { going } : {}),
});

/** Whether two tasks do the same: what runs, who does it and where, and not when, for how long or who hears of it. A turn answers out of the conversation it is in. */
export function sameWork(a: ScheduleTask, b: ScheduleTask): boolean {
  const [x, y] = [a.run, b.run];
  if (x.kind === 'bash' || y.kind === 'bash') return x.kind === 'bash' && y.kind === 'bash' && x.command === y.command && x.cwd === y.cwd && x.host === y.host;
  return x.prompt === y.prompt && x.agent === y.agent && x.model === y.model && x.cwd === y.cwd && x.session === y.session && a.conversation === b.conversation;
}

/**
 * buildTask checked the window it would have given a NEW task (24h from now); a task that keeps the
 * one it was registered with may have less left. Returns the refusal, or undefined.
 */
function fixedWindowProblem(task: ScheduleTask, now: number): string | undefined {
  if (task.expiresAt === undefined) return undefined;
  const first = nextRunOf({ ...task, state: 'active' }, now);
  if (first !== undefined && first <= task.expiresAt) return undefined;
  if (task.run.kind === 'bash') {
    return (
      `a waking --bash task lives until ${formatInZone(task.expiresAt, task.when.tz)} ${task.when.tz} (24h from registration) and the new schedule has no run before then; ` +
      `\`fleetherd schedule rm ${task.id}\` and add a new task instead`
    );
  }
  return (
    `a fixed-session task lives until ${formatInZone(task.expiresAt, task.when.tz)} ${task.when.tz} (24h from registration) and the new schedule has no run before then; ` +
    `\`fleetherd schedule rm ${task.id}\` and add it again with --session new for a longer-lived one`
  );
}

/**
 * Whether a command's runs share a topic a day: a daily session's, or the copy of what is posted into a
 * topic somebody named (ScheduleService.keepCopy). Not one its own conversation waits for.
 */
function keepsDayTopic(run: Extract<ScheduleRun, { kind: 'bash' }>): boolean {
  const session = run.session ?? 'fixed';
  return session === 'daily' || (session === 'fixed' && run.wake === undefined);
}

/**
 * A daily task's topic for today is one conversation, opened under one target, with one agent and
 * one working directory — and a topic keeps its agent. An edit that changes any of those cannot go
 * on in it: the remaining runs today would each be skipped ("this topic is now answered by …"), or
 * go on posting under a target the task no longer has. So the day's topic is left as it is, like
 * yesterday's, and the next run opens a new one for the rest of the day. A task that stops being a
 * daily one has no use for it at all. Changing only the prompt, name, time or model keeps the
 * topic: the day's context survives, and a model is applied per run anyway (unless a person set it
 * by hand — see personModel).
 */
export function sameDailyTopicScope(a: ScheduleTask, b: ScheduleTask): boolean {
  if (!sameTarget(a.target, b.target) || a.run.cwd !== b.run.cwd) return false;
  if (a.run.kind === 'agent' && b.run.kind === 'agent') {
    return a.run.session === 'daily' && b.run.session === 'daily' && a.run.agent === b.run.agent;
  }
  if (a.run.kind === 'bash' && b.run.kind === 'bash') {
    return keepsDayTopic(a.run) && keepsDayTopic(b.run) && a.run.wake?.agent === b.run.wake?.agent;
  }
  return false;
}

function withoutStaleDayTopic(task: ScheduleTask, next: ScheduleTask): ScheduleTask {
  if (next.daySession === undefined) return next;
  if (sameDailyTopicScope(task, next)) return next;
  const { daySession: _oldDay, ...rest } = next;
  return rest;
}

function sameTarget(a: ScheduleTarget, b: ScheduleTarget): boolean {
  return a.platform === b.platform && a.channel === b.channel && a.thread === b.thread;
}

/**
 * The task's own fields, with what was given laid over them — the input `buildTask` validates.
 *
 * `from` in the context deliberately carries no cwd of the caller's, and its agent and host are the
 * task's own (the service's editContext): every default here is the task's current value, so an
 * edit that does not name a field cannot quietly adopt the caller's directory or agent.
 *
 * The shape after the edit decides what is carried over (SHAPE_SETTINGS): a setting the task has
 * is kept only if the new shape keeps one. What the edit gives is passed through either way, so
 * buildTask refuses it in its own words when the new shape has no place for it. A bash task turned
 * into a prompt task takes add's defaults for what it never had — the fixed session unless one is
 * named, the target conversation's agent; a prompt task turned into a bash task runs on the machine
 * its agent did (the context's `from.host`) with add's default timeout.
 */
function mergedInput(task: ScheduleTask, input: EditTaskInput): NewTaskInput {
  const run = task.run;
  const toBash = input.bash !== undefined || (run.kind === 'bash' && input.prompt === undefined);
  const session = input.session ?? (run.kind === 'agent' && !toBash ? run.session : undefined);
  const keeps = SHAPE_SETTINGS[toBash ? 'bash' : (session ?? 'fixed')];
  /** The task's own value of a setting, if the shape after the edit keeps one. */
  const carry = <V>(setting: TaskSetting, own: V | undefined): V | undefined => (keeps.includes(setting) ? own : undefined);
  const common: NewTaskInput = {
    ...givenInput(input),
    name: input.name ?? task.name,
    ...(input.tags !== undefined ? { tags: input.tags } : task.tags !== undefined ? { tags: task.tags } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : task.priority !== undefined ? { priority: task.priority } : {}),
    ...mergedTime(task, input),
    tz: input.tz ?? task.when.tz,
    ...kept('cwd', input.cwd, carry('cwd', run.cwd)),
  };
  return toBash ? mergedBash(common, run, input, carry) : mergedPrompt(common, run, input, session, carry);
}

type Carry = <V>(setting: TaskSetting, own: V | undefined) => V | undefined;

/** The bash half of mergedInput: a command, and a timeout it had or was given. */
function mergedBash(common: NewTaskInput, run: ScheduleRun, input: EditTaskInput, carry: Carry): NewTaskInput {
  const own = run.kind === 'bash' ? run : undefined;
  const timeoutMs = input.timeoutMs ?? carry('timeout', own?.timeoutMs);
  const ownNotify = carry('notify', own?.notify);
  const notify = input.notify === null ? undefined : (input.notify ?? (ownNotify ? formatBashNotify(ownNotify) : undefined));
  const session = input.session ?? own?.session;
  return {
    ...common,
    ...mergedBashWake(carry('wake', own?.wake), session, input),
    bash: input.bash ?? own?.command ?? '',
    ...(session !== undefined ? { session } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(notify !== undefined ? { notify } : {}),
  };
}

function mergedBashWake(
  ownWake: BashWake | undefined,
  session: NewTaskInput['session'],
  input: EditTaskInput
): Partial<NewTaskInput> {
  const turningOff = input.wake === false || input.wakeOn === null || input.wakeOn?.trim().toLowerCase() === 'off';
  if (turningOff || !ownWake) return {};
  const wakeMax = input.wakeMax === null ? undefined : (input.wakeMax ?? ownWake.max);
  const wakePrompt = input.wakePrompt === null ? undefined : (input.wakePrompt ?? ownWake.prompt);
  const longLived = session !== undefined && session !== 'fixed';
  return {
    wake: true,
    wakeOn: input.wakeOn ?? formatWakeOn(ownWake.on),
    ...(wakeMax !== undefined ? { wakeMax } : {}),
    ...(longLived ? { agent: input.agent ?? ownWake.agent, ...kept('model', input.model, ownWake.model) } : {}),
    ...(wakePrompt !== undefined ? { wakePrompt } : {}),
  };
}

/** The prompt half of mergedInput: a prompt, its session, and the agent and model it keeps. */
function mergedPrompt(
  common: NewTaskInput,
  run: ScheduleRun,
  input: EditTaskInput,
  session: NewTaskInput['session'],
  carry: Carry
): NewTaskInput {
  const own = run.kind === 'agent' ? run : undefined;
  const agent = input.agent ?? carry('agent', own?.agent);
  return {
    ...common,
    prompt: input.prompt ?? own?.prompt ?? '',
    ...(session !== undefined ? { session } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...kept('model', input.model, carry('model', own?.model)),
  };
}

/**
 * What an edit gives that buildTask must see as given, whatever the task had: the builder of the
 * new shape is what refuses one it has no place for, in its own words.
 *
 * `host` only as the caller named it: the task's machine is its agent's, and a --host that agreed
 * with it yesterday must not be assumed to agree with a --agent this edit moves the task to. A bash
 * task's own machine reaches buildTask through the context instead (`from.host`).
 */
function givenInput(input: EditTaskInput): NewTaskInput {
  return {
    ...(input.host !== undefined ? { host: input.host } : {}),
    ...(input.session !== undefined ? { session: input.session } : {}),
    ...(input.agent !== undefined ? { agent: input.agent } : {}),
    ...(typeof input.model === 'string' ? { model: input.model } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(typeof input.notify === 'string' ? { notify: input.notify } : {}),
    ...(input.notifyChannels !== undefined ? { notifyChannels: input.notifyChannels } : {}),
    ...(input.wake !== undefined ? { wake: input.wake } : {}),
    ...(typeof input.wakeOn === 'string' ? { wakeOn: input.wakeOn } : {}),
    ...(typeof input.wakeMax === 'number' ? { wakeMax: input.wakeMax } : {}),
    ...(typeof input.wakePrompt === 'string' ? { wakePrompt: input.wakePrompt } : {}),
    ...(input.keepContext !== undefined ? { keepContext: input.keepContext } : {}),
  };
}

/** A field an edit can set, empty (`null`) or leave alone: what it gave, else the task's own. */
function kept<K extends 'cwd' | 'model'>(key: K, given: string | null | undefined, own: string | undefined): Partial<Record<K, string>> {
  const value = given === null ? undefined : (given ?? own);
  return value !== undefined ? ({ [key]: value } as Partial<Record<K, string>>) : {};
}

function sameWhen(a: ScheduleWhen, b: ScheduleWhen): boolean {
  if (a.tz !== b.tz) return false;
  if ('cron' in a) return 'cron' in b && a.cron === b.cron;
  return 'at' in b && a.at === b.at;
}

/**
 * The time rule an edit leaves behind: what was given, else the task's own.
 *
 * Both given are passed through together, so buildTask refuses with add's "exactly one of" rather
 * than this function silently choosing cron.
 */
function mergedTime(task: ScheduleTask, input: EditTaskInput): Pick<NewTaskInput, 'cron' | 'at'> {
  if (input.cron !== undefined && input.at !== undefined) return { cron: input.cron, at: input.at };
  if (input.cron !== undefined) return { cron: input.cron };
  if (input.at !== undefined) return { at: input.at };
  if ('cron' in task.when) return { cron: task.when.cron };
  // The one form that keeps the exact instant: a wall-clock string would be read in the task's
  // zone and could land a second off across a DST change.
  return { at: new Date(task.when.at).toISOString() };
}

// ─────────────────────────────── saying things ───────────────────────────────

/** `\`0 8 * * *\` (Asia/Shanghai)` / `once at …` — plus the zone, which is what makes the time mean something. */
export function describeWhen(when: ScheduleWhen, plain = false, locale: Locale = 'en'): string {
  const tick = plain ? '' : '`';
  return 'cron' in when
    ? `${tick}${when.cron}${tick} (${when.tz})`
    : tWorkflows(locale, 'schedule.when.once', { time: formatInZone(when.at, when.tz), tz: when.tz });
}

export function describeRun(run: ScheduleRun, locale: Locale = 'en'): string {
  if (run.kind === 'bash') {
    const parts: string[] = [];
    if (!run.wake) {
      parts.push('bash');
    } else if (run.wake.max !== undefined) {
      parts.push(tWorkflows(locale, 'schedule.run.bashWake', { rule: formatWakeOn(run.wake.on), max: run.wake.max }));
    } else {
      parts.push(tWorkflows(locale, 'schedule.run.bashWakeUnlimited', { rule: formatWakeOn(run.wake.on) }));
    }
    if (run.wake?.agent) parts.push(`${run.wake.agent}${run.wake.model ? ` · ${run.wake.model}` : ''}`);
    if (run.session && run.session !== 'fixed') {
      parts.push(tWorkflows(locale, run.session === 'daily' ? 'schedule.run.daily' : 'schedule.run.new'));
    }
    return parts.join(' · ');
  }
  const sessionKey: WorkflowMessageKey =
    run.session === 'fixed'
      ? 'schedule.run.fixed'
      : run.session === 'daily'
      ? 'schedule.run.daily'
      : 'schedule.run.new';
  const session = tWorkflows(locale, sessionKey);
  return `${run.agent}${run.model ? ` · ${run.model}` : ''} · ${session}`;
}

/**
 * ` · next <time>` for a recurring task that will run again, else nothing — a one-shot's `when`
 * already IS its next run, and saying the same time twice reads as two different things.
 */
export function nextSuffix(task: ScheduleTask, now: number, locale: Locale = 'en'): string {
  if (!('cron' in task.when)) return '';
  const next = nextRunOf(task, now);
  return next !== undefined
    ? tWorkflows(locale, 'schedule.nextSuffix', { time: formatInZone(next, task.when.tz) })
    : '';
}

export function targetId(t: ScheduleTarget): string {
  return formatTarget(t.platform, t.thread ? { channel: t.channel, thread: t.thread } : { channel: t.channel });
}

/** The mark a chat line puts before a state's word; a page draws the state its own way. */
const STATE_GLYPH: Readonly<Record<ScheduleState, string>> = { active: '', paused: '⏸', expired: '⌛', done: '✔' };

/** `⏸ paused`; `glyph: false` gives the word alone. */
export function stateLabel(state: ScheduleState, locale: Locale = 'en', glyph = true): string {
  const key: WorkflowMessageKey =
    state === 'active'
      ? 'schedule.state.active'
      : state === 'paused'
      ? 'schedule.state.paused'
      : state === 'expired'
      ? 'schedule.state.expired'
      : 'schedule.state.done';
  const word = tWorkflows(locale, key);
  return glyph && STATE_GLYPH[state] ? `${STATE_GLYPH[state]} ${word}` : word;
}

export function statusLabel(status: ScheduleRunStatus, locale: Locale = 'en'): string {
  const key: WorkflowMessageKey =
    status === 'ok'
      ? 'schedule.status.ok'
      : status === 'failed'
      ? 'schedule.status.failed'
      : status === 'refused'
      ? 'schedule.status.refused'
      : status === 'interrupted'
      ? 'schedule.status.interrupted'
      : status === 'skipped'
      ? 'schedule.status.skipped'
      : 'schedule.status.missed';
  return tWorkflows(locale, key);
}

export function describeLastRun(task: ScheduleTask, locale: Locale = 'en'): string {
  const last = task.lastRun;
  if (!last) return tWorkflows(locale, 'schedule.lastRun.none');
  const tz = task.when.tz;
  return `${statusLabel(last.status, locale)} ${formatInZone(last.at, tz)}${last.error ? ` — ${last.error}` : ''}`;
}

/** What the task does, in one quoted line. */
function body(task: ScheduleTask): string {
  return oneLine(task.run.kind === 'bash' ? task.run.command : task.run.prompt);
}

/** A task's text flattened to one line and cut at 200 characters, for a notice or a chat card's command. */
export function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= 200 ? flat : `${flat.slice(0, 199)}…`;
}

/** One line per task, for `/setting schedule` where there are no buttons. */
export function taskListText(tasks: readonly ScheduleTask[], now: number, locale: Locale = 'en'): string {
  if (tasks.length === 0) {
    return tWorkflows(locale, 'schedule.list.empty');
  }
  return [tWorkflows(locale, 'schedule.list.title'), ...tasks.map((t) => taskLine(t, now, locale))].join('\n');
}

export function taskLine(task: ScheduleTask, now: number, locale: Locale = 'en'): string {
  const next = nextSuffix(task, now, locale);
  const state = next ? next.replace(/^ · /, '') : stateLabel(task.state, locale);
  const lastSuffix = tWorkflows(locale, 'schedule.line.last', { lastRun: describeLastRun(task, locale) });
  return `\`#${task.id}\` **${task.name}** — ${describeWhen(task.when, false, locale)} · ${describeRun(task.run, locale)} · ${state}${lastSuffix}`;
}

/** The notice that opens a run in the chat, so output that arrives unasked says where it came from. */
export function runNoticeText(task: ScheduleTask, planned: number, locale: Locale = 'en'): string {
  return tWorkflows(locale, 'schedule.runNotice', {
    id: task.id,
    name: task.name,
    planned: formatInZone(planned, task.when.tz),
    body: body(task),
  });
}

/** Posted where a fixed-session task ran, when its window closes. */
export function taskExpiredText(task: ScheduleTask, locale: Locale = 'en'): string {
  return tWorkflows(locale, 'schedule.expired', {
    id: task.id,
    name: task.name,
    hours: FIXED_SESSION_WINDOW_MS / 3_600_000,
    runs: task.runs,
  });
}

/** Posted where a waking bash task ran, when it hits its wake cap and ends. */
export function taskWakeCapText(task: ScheduleTask, locale: Locale = 'en'): string {
  const max = task.run.kind === 'bash' ? (task.run.wake?.max ?? 0) : 0;
  return tWorkflows(locale, 'schedule.wakeCap', {
    id: task.id,
    name: task.name,
    wakes: task.wakes ?? max,
    max,
  });
}

/**
 * A task flattened for the CLI's TOON table: every value a string, number or boolean, the same keys
 * on every row. `detail` adds what it does and where, for `schedule show`; `here` marks the tasks
 * the asking conversation registered or runs in.
 */
export function taskView(task: ScheduleTask, now: number, opts: { detail?: boolean; here?: string; runningSince?: number; iterate?: string } = {}) {
  const tz = task.when.tz;
  const next = nextRunOf(task, now);
  const view = {
    id: task.id,
    name: task.name,
    tags: task.tags?.join(', ') ?? '',
    priority: task.priority ?? 0,
    state: task.state,
    running: opts.runningSince !== undefined ? runningText(task, opts.runningSince, now) : '',
    when: describeWhen(task.when, true),
    next: next !== undefined ? formatInZone(next, tz) : '',
    runs: describeRun(task.run),
    target: targetId(task.target),
    iterate: iterateCell(task, opts.iterate),
    last: task.lastRun ? `${task.lastRun.status} ${formatInZone(task.lastRun.at, tz)}${task.lastRun.error ? ` (${task.lastRun.error})` : ''}` : '',
    count: task.runs,
    expires: task.expiresAt !== undefined ? formatInZone(task.expiresAt, tz) : '',
    here: opts.here !== undefined && (task.createdBy.conversation === opts.here || task.conversation === opts.here),
  };
  if (!opts.detail) return view;
  return {
    ...view,
    ...(task.notifyChannels?.length ? { notifyChannels: task.notifyChannels.map(targetId).join(', ') } : {}),
    ...taskDetailFields(task),
    cwd: task.run.cwd ?? '',
    // `schedule show` is where the audit happens: the last MAX_RUN_HISTORY runs, newest first,
    // each with the conversation its output went to. Kept off `list`, which stays one row a task.
    ...(task.history?.length ? { history: task.history.map((r) => runView(r, tz)) } : {}),
  };
}

const iterateCell = ({ iterate = '' }: ScheduleTask, named = iterate): string => named;

/** A run going now, as `list`, `show` and `log` say it: since when, how long so far, and a bash run's limit. */
export function runningText(task: ScheduleTask, since: number, now: number): string {
  const limit = task.run.kind === 'bash' ? `, times out at ${formatDuration(task.run.timeoutMs)}` : '';
  return `since ${formatInZone(since, task.when.tz)}, ${formatDuration(Math.max(0, now - since))} so far${limit}`;
}

function taskDetailFields(task: ScheduleTask) {
  if (task.run.kind !== 'bash') {
    return {
      prompt: task.run.prompt,
      ...(task.run.model ? { model: task.run.model } : {}),
      ...(task.keepContext !== undefined ? { keepContext: task.keepContext } : {}),
    };
  }
  const wake = task.run.wake;
  return {
    command: task.run.command,
    timeout: formatDuration(task.run.timeoutMs),
    ...(task.run.session ? { session: task.run.session } : {}),
    ...(task.run.notify ? { notify: formatBashNotify(task.run.notify) } : {}),
    ...(wake ? bashWakeDetailFields(wake, task.wakes ?? 0) : {}),
  };
}

function bashWakeDetailFields(wake: BashWake, wakes: number) {
  return {
    wakeOn: formatWakeOn(wake.on),
    ...(wake.max !== undefined ? { wakeMax: wake.max } : {}),
    ...(wake.agent ? { wakeAgent: wake.agent } : {}),
    ...(wake.model ? { model: wake.model } : {}),
    ...(wake.prompt ? { wakePrompt: wake.prompt } : {}),
    wakes,
  };
}

/** One run as the CLI prints it: flat strings, one row of a table. */
export function runView(record: ScheduleRunRecord, tz: string): {
  at: string;
  status: string;
  took: string;
  conversation: string;
  error: string;
} {
  return {
    at: formatInZone(record.at, tz),
    status: record.status,
    took: record.durationMs !== undefined ? formatDuration(record.durationMs) : '',
    conversation: record.conversation ?? '',
    error: record.error ?? '',
  };
}

/** How much of a bash task's output is shown inline; the rest is in the attached log. */
export const BASH_INLINE_LIMIT = 3_000;

/** A host that stayed away for HOST_WAIT_MS. `sent`: its command was on it by then, and may have run to its end. */
export interface HostAway {
  host: string;
  sent: boolean;
}

export function hostAwayText({ host, sent }: HostAway, locale: Locale = 'en'): string {
  return tWorkflows(locale, sent ? 'schedule.host.lost' : 'schedule.host.offline', { host, wait: formatDuration(HOST_WAIT_MS) });
}

export interface BashOutcome {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  tail: string;
  /** The bytes `tail` was read from, where they are no UTF-8. */
  raw?: Buffer;
  bytes: number;
  spawnError?: string;
  /** With `aborted`: a gateway restart lost the run, and why. A stop wakes nobody; this still does. */
  lost?: string;
  hostAway?: HostAway;
  /** The gateway went down while it ran on this machine: nobody saw its end. */
  cut?: true;
  /** A person stopped it on the web page: said before whatever else it came to. */
  stoppedHere?: true;
  /** Absent where nobody saw its end. */
  durationMs?: number;
}

/** Map a bash outcome onto a run status, with the reason worth keeping in the task's record. */
export function bashStatus(r: BashOutcome, timeoutMs: number, locale: Locale = 'en'): { status: 'ok' | 'failed' | 'interrupted'; error?: string } {
  if (r.stoppedHere) return { status: 'interrupted', error: tWorkflows(locale, 'schedule.bash.stoppedHere') };
  if (r.spawnError) return { status: 'failed', error: r.spawnError };
  if (r.hostAway) return { status: 'failed', error: hostAwayText(r.hostAway, locale) };
  if (r.cut) return { status: 'interrupted', error: tWorkflows(locale, 'schedule.bash.cut') };
  if (r.lost) return { status: 'interrupted', error: tWorkflows(locale, 'schedule.bash.lost', { why: r.lost }) };
  if (r.aborted) return { status: 'interrupted', error: tWorkflows(locale, 'schedule.bash.stopped') };
  if (r.timedOut) return { status: 'failed', error: tWorkflows(locale, 'schedule.bash.timedOut', { duration: formatDuration(timeoutMs) }) };
  if (r.exitCode !== 0) return { status: 'failed', error: `exit ${r.exitCode ?? 'signal'}` };
  return { status: 'ok' };
}

const took = ({ durationMs }: BashOutcome): string => (durationMs === undefined ? '' : ` · ${formatDuration(durationMs)}`);

export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

/**
 * The message a bash run posts: status line, then the end of the output in a code fence. The fence
 * is one backtick longer than any run of backticks in the output, so output that itself contains a
 * fence cannot close it early. `attach` says the full log should follow as a file.
 */
export function bashResultText(task: ScheduleTask, r: BashOutcome, timeoutMs: number, locale: Locale = 'en'): { text: string; attach: boolean } {
  const { status, error } = bashStatus(r, timeoutMs, locale);
  const mark = status === 'ok' ? '✅' : status === 'interrupted' ? '⏹' : '❌';
  const head = `⏰ \`#${task.id}\` **${task.name}** · ${mark} ${error ?? `exit ${r.exitCode}`}${took(r)}`;
  const out = r.tail.replace(/\s+$/, '');
  if (!out) return { text: `${head}\n${tWorkflows(locale, 'schedule.bash.noOutput')}`, attach: false };
  const cut = out.length > BASH_INLINE_LIMIT || r.bytes > Buffer.byteLength(r.tail);
  const shown = out.length > BASH_INLINE_LIMIT ? out.slice(out.length - BASH_INLINE_LIMIT) : out;
  const note = cut ? tWorkflows(locale, 'schedule.bash.attachedNote', { shown: shown.length, bytes: r.bytes }) : '';
  return { text: `${head}\n${fenced(shown)}${note}`, attach: cut };
}

/**
 * The turn text sent to a conversation's agent when a waking bash task matches its rule: one
 * source-label line and the same output tail the chat card shows — nothing else from the gateway.
 */
export function bashWakeText(task: ScheduleTask, r: BashOutcome, timeoutMs: number): string {
  const noEnd = r.spawnError ?? (r.hostAway && hostAwayText(r.hostAway)) ?? (r.cut && `interrupted: ${tWorkflows('en', 'schedule.bash.cut')}`);
  const status = noEnd
    ? noEnd
    : r.aborted
      ? 'interrupted'
      : r.timedOut
        ? `timed out (${formatDuration(timeoutMs)})`
        : r.exitCode === null
          ? 'signal'
          : `exit ${r.exitCode}`;
  const head = `↳ Scheduled task "${task.name}" · ${status}${took(r)}`;
  const out = r.tail.replace(/\s+$/, '');
  const shown = out.length > BASH_INLINE_LIMIT ? out.slice(out.length - BASH_INLINE_LIMIT) : out;
  const base = shown ? `${head}\n\n${shown}` : head;
  const prompt = task.run.kind === 'bash' ? task.run.wake?.prompt?.trim() : undefined;
  return prompt ? `${base}\n\n${prompt}` : base;
}
