import type { TokenCount } from '../types.js';
import { addTokens } from './token-count.js';

/**
 * What the work of an iteration comes to: tallies that add up, how long a job took, what is not known
 * of either, and all of it in words. The gateway's texts and the page both have it from here, each with
 * words of its own (`SayTook`). So no value may be imported from `i18n/`: every message of the loop
 * would be in the page's script (platform/webui/page.test.ts).
 */

export interface Tally {
  turns: number;
  /**
   * Conversations, each with the sub-agents it started. One counts once, where it was first at work, so
   * that parts add up to their whole: a rework in the same conversation has none of its own.
   */
  agents: number;
  /** Absent when no turn reported any. */
  tokens?: TokenCount;
  /** By currency, which do not add up to each other. */
  cost?: Record<string, number>;
  /** Nobody saw the end of some turn, nor which sub-agents it started. */
  agentsShort?: true;
  /** Some turn did not report them, or not all. */
  tokensShort?: true;
  costShort?: true;
}

/** One step of a job. Only an agent uses anything, so a merge and a wait have no `spent`. */
export interface SpentStep {
  what: 'work' | 'check' | 'merge' | 'wait';
  /** What its agent used in it so far. */
  spent?: Tally;
}

/** What one job took. Without `picked`, the main agent's turns that chose it, it is from before anything was counted. */
export interface JobSpent {
  picked?: Tally;
  steps?: SpentStep[];
}

/** What a whole iteration took: every turn is in `roles`, and in a job, in a round that found none, or in `other`. */
export interface TotalSpent {
  /** When counting began. */
  since: number;
  roles: Partial<Record<'main' | 'worker' | 'reviewer', Tally>>;
  /** Turns of no job's: telling the main agent of a result, the status page, a talk with the person. */
  other?: Tally;
  /** Per-day totals in the gateway's schedule zone (`YYYY-MM-DD`), newest last. */
  daily?: DailySpent[];
}

export interface DailySpent {
  /** `YYYY-MM-DD` in the gateway's schedule zone. */
  day: string;
  spent: Tally;
}

export interface DailyBudgetStatus {
  day: string;
  /** Configured daily token limit, absent when unlimited. */
  limit?: number;
  /** Reported total tokens for `day`. */
  used: number;
  /** At least one turn on `day` did not report tokens, or reported only partial tokens. */
  incomplete: boolean;
  /** True when a positive limit is configured and `used >= limit`. */
  reached: boolean;
  /** Tokens reported beyond `limit` once reached (0 otherwise). */
  over: number;
}

/** Today's token usage summary for a list row, preserving the distinction between no record, unreported turns, partial reporting, and exact zero. */
export interface DailyTokenUsage {
  /** Reported total tokens for the day. Absent when there is no record or no turn reported tokens. */
  used?: number;
  /** True when at least one turn was recorded for the day. */
  recorded: boolean;
  /** True when at least one turn on the day missed or partially reported tokens. */
  incomplete?: true;
  /** Configured positive daily token limit, absent when unlimited. */
  limit?: number;
}

/** How many recent days of per-day usage are kept in state. */
export const DAILY_KEPT = 30;

export const NO_TURNS: Tally = { turns: 0, agents: 0 };

/** Without the tail binary fractions leave. */
export const exact = (n: number): number => Math.round(n * 1e9) / 1e9;

export function addUp(tallies: readonly (Tally | undefined)[]): Tally {
  return tallies.reduce<Tally>((sum, t) => (t ? plus(sum, t) : sum), NO_TURNS);
}

function plus(a: Tally, b: Tally): Tally {
  const cost: Record<string, number> = { ...a.cost };
  for (const [currency, amount] of Object.entries(b.cost ?? {})) cost[currency] = exact((cost[currency] ?? 0) + amount);
  const tokens = b.tokens ? addTokens(a.tokens, b.tokens) : a.tokens;
  return {
    turns: a.turns + b.turns,
    agents: a.agents + b.agents,
    ...(tokens ? { tokens } : {}),
    ...(a.cost || b.cost ? { cost } : {}),
    ...(a.agentsShort || b.agentsShort ? { agentsShort: true } : {}),
    ...(a.tokensShort || b.tokensShort ? { tokensShort: true } : {}),
    ...(a.costShort || b.costShort ? { costShort: true } : {}),
  };
}

/** The whole iteration, whoever's turns they were. */
export function wholeOf({ roles }: TotalSpent): Tally {
  return addUp([roles.main, roles.worker, roles.reviewer]);
}

/** Add one turn's tally into the bucket for `day`, keeping the latest `DAILY_KEPT` days. */
export function addDailySpent(daily: readonly DailySpent[] | undefined, day: string, one: Tally): DailySpent[] {
  const rest = daily ?? [];
  const idx = rest.findIndex((d) => d.day === day);
  const next = idx >= 0
    ? rest.map((d, i) => (i === idx ? { day, spent: addUp([d.spent, one]) } : d))
    : [...rest, { day, spent: one }].sort((a, b) => a.day.localeCompare(b.day));
  return next.slice(-DAILY_KEPT);
}

/** Usage tally recorded for a single calendar day (`YYYY-MM-DD`), if any. */
export function daySpentOf(spent: TotalSpent | undefined, day: string): Tally | undefined {
  return spent?.daily?.find((d) => d.day === day)?.spent;
}

/** Budget evaluation for `day` against an optional positive token `limit`. */
export function dailyBudgetStatus(spent: TotalSpent | undefined, limit: number | undefined, day: string): DailyBudgetStatus {
  const tally = daySpentOf(spent, day);
  const used = tally?.tokens?.total ?? 0;
  const incomplete = tally?.tokensShort === true;
  const cap = limit !== undefined && limit > 0 ? limit : undefined;
  const reached = cap !== undefined && used >= cap;
  const over = reached && cap !== undefined ? Math.max(0, used - cap) : 0;
  return { day, ...(cap !== undefined ? { limit: cap } : {}), used, incomplete, reached, over };
}

/** Token usage summary for `day` with optional positive `limit`, distinguishing no record from unreported or exact zero. */
export function dailyTokenUsage(spent: TotalSpent | undefined, limit: number | undefined, day: string): DailyTokenUsage {
  const tally = daySpentOf(spent, day);
  const cap = limit !== undefined && limit > 0 ? limit : undefined;
  if (!tally || tally.turns <= 0) {
    return { recorded: false, ...(cap !== undefined ? { limit: cap } : {}) };
  }
  return {
    recorded: true,
    ...(tally.tokens !== undefined ? { used: tally.tokens.total } : {}),
    ...(tally.tokensShort === true ? { incomplete: true as const } : {}),
    ...(cap !== undefined ? { limit: cap } : {}),
  };
}

/**
 * What a job used, or a round that found none. `missed`: there were turns before the ones counted, and
 * `from` is the last step that something is missing from, the one that was under way then (-1 for none).
 * Undefined for one nobody counted.
 */
export function usageOf({ picked, steps = [] }: JobSpent, ofRound: boolean): { all: Tally; missed: boolean; from: number } | undefined {
  if (!picked && !steps.some((s) => s.spent)) return undefined;
  const missed = !ofRound && !picked;
  return { all: addUp([picked, ...steps.map((s) => s.spent)]), missed, from: missed ? steps.findIndex((s) => s.spent) : -1 };
}

/** A step as far as its times go. */
export type TimedStep = Pick<SpentStep, 'what'> & { at?: number; end?: number };

/** In milliseconds, each absent when it is not known. */
export interface JobTimes {
  /** From the start of the work to the end of the last check. A wait for the person is not in it, nor what came between that and a rework. */
  took?: number;
  /** When it began is not on record: it was longer. */
  tookShort?: true;
  /** How long it waited for the person. */
  waited?: number;
}

/** `now` is for a wait that goes on; without it, one that has no end on record is not counted. */
export function timesOf(steps: readonly TimedStep[], now: number | undefined): JobTimes {
  let took: number | undefined;
  let short = false;
  let waited: number | undefined;
  let run: { from?: number; to?: number } | undefined;
  const close = (): void => {
    if (run?.from !== undefined && run.to !== undefined) took = (took ?? 0) + Math.max(0, run.to - run.from);
    run = undefined;
  };
  for (const s of steps) {
    if (s.what === 'merge') continue;
    if (s.what === 'wait') {
      close();
      const end = s.end ?? now;
      if (s.at !== undefined && end !== undefined) waited = (waited ?? 0) + Math.max(0, end - s.at);
      continue;
    }
    if (!run) {
      run = {};
      short ||= s.at === undefined;
    }
    run.from ??= s.at ?? s.end;
    run.to = s.end ?? run.to;
  }
  close();
  return { ...(took !== undefined ? { took, ...(short ? { tookShort: true } : {}) } : {}), ...(waited !== undefined ? { waited } : {}) };
}

// ───────────────────────────── in words ─────────────────────────────

type Bad = 'redo' | 'drop' | 'moved' | 'conflict' | 'broken' | 'outside' | 'blocked' | 'cut';
export type StepKey = 'job.work' | 'job.workAgain' | 'job.check' | 'job.checkAgain' | 'job.merge' | 'job.wait';
/** What is said the same way in the gateway's texts and on the page. */
export type TookKey =
  | 'used.atLeast'
  | 'used.agents'
  | 'used.noNewAgent'
  | 'used.turns'
  | 'used.tokens'
  | 'used.cost'
  | 'record.seconds'
  | 'job.minutes'
  | 'job.hours';
export type SayTook = (key: TookKey, params?: Record<string, string | number>) => string;

export const whole = (n: number): string => n.toLocaleString('en-US');

/**
 * `agents 3`, `turns 5`, `tokens at least 45,123`, `cost 1.2300 USD`, with `-` for what nobody reported.
 * `missed`: there were turns before the ones counted. `made`: what the tokens are made of.
 */
export function tallyParts(tally: Tally, t: SayTook, o: { missed?: boolean; made?: (tokens: TokenCount) => string } = {}): string[] {
  const { tokens, cost, agents, turns } = tally;
  const some = (n: string, short: boolean | undefined): string => (short || o.missed ? t('used.atLeast', { n }) : n);
  const money = Object.entries(cost ?? {}).map(([currency, amount]) => `${amount.toFixed(4)} ${currency}`).join(' + ');
  return [
    agents ? t('used.agents', { n: some(whole(agents), tally.agentsShort) }) : t('used.noNewAgent'),
    t('used.turns', { n: some(whole(turns), false) }),
    t('used.tokens', { n: tokens ? some(whole(tokens.total), tally.tokensShort) : '-' }) + (tokens ? (o.made?.(tokens) ?? '') : ''),
    t('used.cost', { n: money ? some(money, tally.costShort) : '-' }),
  ];
}

/** The same of a part of the whole; undefined for one that no turn is known of. */
export function spentParts(tally: Tally | undefined, t: SayTook, missed = false): string[] | undefined {
  return tally?.turns ? tallyParts(tally, t, { missed }) : undefined;
}

/** What a step is called, going by whether there was one like it before. */
export function stepKey(steps: readonly SpentStep[], i: number): StepKey {
  const { what } = steps[i]!;
  if (what === 'merge' || what === 'wait') return `job.${what}`;
  return steps.findIndex((s) => s.what === what) < i ? `job.${what}Again` : `job.${what}`;
}

/** What went wrong with a step; undefined for one that went well. */
export function badKey(s: { what: SpentStep['what']; bad?: Bad }): `job.bad.${Bad}` | 'record.mergeMoved' | undefined {
  if (!s.bad) return undefined;
  return s.what === 'merge' && s.bad === 'moved' ? 'record.mergeMoved' : `job.bad.${s.bad}`;
}

/** Why it ended as it did, but for a record whose last step to say anything went wrong for just that. */
export function noteOf(r: { note?: string; steps?: ReadonlyArray<{ bad?: Bad; why?: string }> }): string {
  const last = r.steps?.filter((s) => s.why).at(-1);
  return last?.bad && last.why === r.note ? '' : (r.note ?? '');
}

const MINUTE = 60_000;

/** `12 min`, `1 h 12 min`. */
export function minutesText(min: number, t: SayTook): string {
  return min < 60 ? t('job.minutes', { m: min }) : t('job.hours', { h: Math.floor(min / 60), m: min % 60 });
}

/** `40 s`, `12 min`, `1 h 12 min`. */
export function lastedText(ms: number, t: SayTook): string {
  return ms < MINUTE ? t('record.seconds', { s: Math.max(0, Math.min(59, Math.round(ms / 1_000))) }) : minutesText(Math.round(ms / MINUTE), t);
}
