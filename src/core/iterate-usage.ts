import type { Money, TurnUsage } from '../types.js';
import type { Locale } from './i18n/index.js';
import { tIterate, type IterateMessageKey } from './i18n/iterate.js';
import { addUp, exact, spentParts, stepKey, tallyParts, usageOf, whole, wholeOf, type JobSpent, type SpentStep, type Tally, type TotalSpent } from './iterate-tally.js';
import { formatInZone } from './schedule.js';

export { addUp, NO_TURNS, type JobSpent, type Tally, type TotalSpent } from './iterate-tally.js';

/**
 * What the agents of an iteration used: turns as the runtime reports them (`TurnUsage`), into tallies
 * (`iterate-tally.ts`), and those as the gateway's text. `iterate-reduce.ts` says which one a turn goes to.
 */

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

/** Conversations remembered. One that comes back after this many others starts from what it has cost by then. */
const SESSIONS = 30;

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

// ───────────────────────────── as text ─────────────────────────────

type Say = (key: IterateMessageKey, params?: Record<string, string | number>) => string;

const sayer = (locale: Locale): Say => (key, params) => tIterate(locale, key, params);

/** With what the tokens are made of. */
function madeOf(tally: Tally, t: Say, missed = false): string {
  const made = (n: { input: number; cacheRead: number; cacheWrite: number; output: number }): string =>
    t('used.parts', { input: whole(n.input), read: whole(n.cacheRead), write: whole(n.cacheWrite), output: whole(n.output) });
  return tallyParts(tally, t, { missed, made }).join(' · ');
}

const partText = (tally: Tally | undefined, t: Say, missed = false): string => spentParts(tally, t, missed)?.join(' · ') ?? '-';

const ROLE_OF = { work: 'worker', check: 'reviewer' } as const;

const byAgent = (s: SpentStep): boolean => s.what === 'work' || s.what === 'check';

/** What a job took, whole, by role and by step; one line for a round that found none, and `-` for one nobody counted. */
export function jobUsageText(job: JobSpent, locale: Locale, ofRound: boolean): string {
  const t = sayer(locale);
  const used = usageOf(job, ofRound);
  if (!used) return t('used.job', { used: '-' });
  const all = t('used.job', { used: madeOf(used.all, t, used.missed) });
  if (ofRound) return all;
  const { picked, steps = [] } = job;
  const line = (name: string, tally: Tally | undefined, missed = false): string => `- ${name}: ${partText(tally, t, missed)}`;
  const role = (what: keyof typeof ROLE_OF): string =>
    line(t(`role.${ROLE_OF[what]}`), addUp(steps.map((s) => (s.what === what ? s.spent : undefined))), steps.some((s, i) => s.what === what && i <= used.from));
  return [
    all,
    t('used.byRole'),
    line(t('role.main'), picked),
    role('work'),
    role('check'),
    t('used.byStep'),
    line(t('used.pick'), picked),
    ...steps.flatMap((s, i) => (byAgent(s) ? [line(t(stepKey(steps, i)), s.spent, i <= used.from)] : [])),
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
    t('used.since', { at: `${formatInZone(spent.since, tz)} (${tz})`, used: madeOf(wholeOf(spent), t) }),
    ...lines.map(([key, tally]) => `${t(key)}: ${partText(tally, t)}`),
  ];
}
