import type { Money, TurnUsage, TokenCount } from '../types.js';
import type { Locale } from './i18n/index.js';
import { tIterate, type IterateMessageKey } from './i18n/iterate.js';
import { formatInZone } from './schedule.js';
import { addTokens } from './token-count.js';

/**
 * What the agents of an iteration used, added up: turns as the runtime reports them (`TurnUsage`),
 * into tallies that can be added to each other. `core/iterate.ts` says which one a turn goes to.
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

/** A conversation that was counted before: what its next turn is measured against. */
export interface MeteredSession {
  id: string;
  /** When a turn of it last came in. */
  at: number;
  /** What it had cost by then. */
  cost?: Money;
  /** It was under way when it was first seen: what it had cost by then nobody knows. */
  unsure?: true;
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
}

/** Conversations remembered. One that comes back after this many others starts from what it has cost by then. */
const SESSIONS = 30;

export const NO_TURNS: Tally = { turns: 0, agents: 0 };

/** One turn as a tally, and the conversations with it counted. Undefined for one that is counted already. */
export function meterTurn(sessions: readonly MeteredSession[], used: TurnUsage, now: number): { turn: Tally; sessions: MeteredSession[] } | undefined {
  const known = sessions.find((s) => s.id === used.session);
  if (used.unseen !== undefined && known && known.at >= used.unseen) return undefined;
  // Under way when it was first seen: what it cost before this turn is not to be told from what this turn did.
  const unsure = known ? known.unsure === true : !used.opened;
  const turn: Tally = {
    turns: 1,
    agents: (known ? 0 : 1) + used.subagents,
    ...(used.unseen !== undefined ? { agentsShort: true } : {}),
    ...(used.tokens ? { tokens: used.tokens } : {}),
    ...(!used.tokens || used.tokensShort ? { tokensShort: true } : {}),
    ...costOf(known?.cost, used.sessionCost, unsure),
  };
  return { turn, sessions: [...sessions.filter((s) => s !== known), readNow(known?.cost, used, now, unsure)].slice(-SESSIONS) };
}

/** The conversation as the next turn will find it. */
function readNow(before: Money | undefined, used: TurnUsage, now: number, unsure: boolean): MeteredSession {
  const cost = used.sessionCost && !zeroed(before, used.sessionCost) ? used.sessionCost : before;
  return { id: used.session, at: now, ...(cost ? { cost } : unsure ? { unsure: true } : {}) };
}

function costOf(before: Money | undefined, now: Money | undefined, unsure: boolean): Pick<Tally, 'cost' | 'costShort'> {
  const spent = now && spentSince(before, now, unsure);
  return now && spent !== undefined ? { cost: { [now.currency]: spent } } : { costShort: true };
}

/** What was spent between two readings of a conversation's cost; undefined when that cannot be told. */
function spentSince(before: Money | undefined, now: Money, unsure: boolean): number | undefined {
  if (!before) return unsure ? undefined : exact(now.amount);
  if (before.currency !== now.currency || zeroed(before, now)) return undefined;
  // Less than before: it began to count anew.
  return exact(now.amount >= before.amount ? now.amount - before.amount : now.amount);
}

/** A reading of nothing after there was something is a crashed result's, and says nothing. */
const zeroed = (before: Money | undefined, now: Money): boolean => now.amount === 0 && (before?.amount ?? 0) > 0;

/** Without the tail binary fractions leave. */
const exact = (n: number): number => Math.round(n * 1e9) / 1e9;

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

// ───────────────────────────── as text ─────────────────────────────

const whole = (n: number): string => n.toLocaleString('en-US');

type Say = (key: IterateMessageKey, params?: Record<string, string | number>) => string;

const sayer = (locale: Locale): Say => (key, params) => tIterate(locale, key, params);

/**
 * `agents 3 · turns 5 · tokens at least 45,123 · cost 1.2300 USD`, with `-` for what nobody reported.
 * `missed`: there were turns before the ones counted. `parts`: what the tokens are made of, too.
 */
export function tallyText(tally: Tally, locale: Locale, o: { missed?: boolean; parts?: boolean } = {}): string {
  const t = sayer(locale);
  const { tokens, cost, agents, turns } = tally;
  const some = (n: string, short: boolean | undefined): string => (short || o.missed ? t('used.atLeast', { n }) : n);
  const money = Object.entries(cost ?? {}).map(([currency, amount]) => `${amount.toFixed(4)} ${currency}`).join(' + ');
  const parts = tokens && o.parts ? t('used.parts', { input: whole(tokens.input), read: whole(tokens.cacheRead), write: whole(tokens.cacheWrite), output: whole(tokens.output) }) : '';
  return [
    agents ? t('used.agents', { n: some(whole(agents), tally.agentsShort) }) : t('used.noNewAgent'),
    t('used.turns', { n: some(whole(turns), false) }),
    t('used.tokens', { n: tokens ? some(whole(tokens.total), tally.tokensShort) : '-' }) + parts,
    t('used.cost', { n: money ? some(money, tally.costShort) : '-' }),
  ].join(' · ');
}

const ROLE_OF = { work: 'worker', check: 'reviewer' } as const;

type AgentStep = SpentStep & { what: keyof typeof ROLE_OF };
const byAgent = (s: SpentStep): s is AgentStep => s.what === 'work' || s.what === 'check';

/** What a step is called, going by whether there was one like it before. */
export function stepKey(steps: readonly SpentStep[], i: number): IterateMessageKey {
  const { what } = steps[i]!;
  if (what === 'merge' || what === 'wait') return `job.${what}`;
  return steps.findIndex((s) => s.what === what) < i ? `job.${what}Again` : `job.${what}`;
}

/** What a job took, whole, by role and by step; one line for a round that found none, and `-` for one nobody counted. */
export function jobUsageText(job: JobSpent, locale: Locale, ofRound: boolean): string {
  const t = sayer(locale);
  const { picked } = job;
  const steps = (job.steps ?? []).filter(byAgent);
  const spent = steps.map((s) => s.spent);
  if (!picked && !spent.some(Boolean)) return t('used.job', { used: '-' });
  const missed = !ofRound && !picked;
  // The step that was under way when counting began: of that one, too, something is missing.
  const from = missed ? steps.findIndex((s) => s.spent) : -1;
  const all = t('used.job', { used: tallyText(addUp([picked, ...spent]), locale, { missed, parts: true }) });
  if (ofRound) return all;
  const line = (name: string, tally: Tally | undefined, before = false): string => `- ${name}: ${tally?.turns ? tallyText(tally, locale, { missed: before }) : '-'}`;
  const role = (what: AgentStep['what']): string =>
    line(t(`role.${ROLE_OF[what]}`), addUp(steps.map((s) => (s.what === what ? s.spent : undefined))), steps.some((s, i) => s.what === what && i <= from));
  return [
    all,
    t('used.byRole'),
    line(t('role.main'), picked),
    role('work'),
    role('check'),
    t('used.byStep'),
    line(t('used.pick'), picked),
    ...steps.map((s, i) => line(t(stepKey(steps, i)), s.spent, i <= from)),
  ].join('\n');
}

/** What the whole iteration took since counting began, by role, and what of it was for no job. */
export function totalUsageLines(spent: TotalSpent | undefined, locale: Locale, tz: string): string[] {
  const t = sayer(locale);
  if (!spent) return ['-'];
  const { main, worker, reviewer } = spent.roles;
  const lines: Array<[IterateMessageKey, Tally | undefined]> = [
    ['role.main', main],
    ['role.worker', worker],
    ['role.reviewer', reviewer],
    ['used.other', spent.other],
  ];
  return [
    t('used.since', { at: `${formatInZone(spent.since, tz)} (${tz})`, used: tallyText(addUp([main, worker, reviewer]), locale, { parts: true }) }),
    ...lines.map(([key, tally]) => `${t(key)}: ${tally ? tallyText(tally, locale) : '-'}`),
  ];
}
