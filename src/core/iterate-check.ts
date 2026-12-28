import type { EntryBase } from './iterate-list.js';
import { clip } from './iterate-record.js';
import type { IterateEntry, IterateItem, IterateSettings, Iteration, JobText } from './iterate.js';

/**
 * Whether a job gets a check of its own. The person says so of one job or of all, and only they can let the
 * main agent say it of a simple one (security invariant 6). Everything that hangs on it asks here.
 */

type Rule = Pick<IterateSettings, 'verify'>;

/** What the main agent said counts only as long as the person lets it say so. */
export function needsCheck({ verify }: Rule, { check }: Pick<EntryBase, 'check'>): boolean {
  if (check?.by === 'person') return check.need;
  if (verify === 'none') return false;
  return verify !== 'some' || check === undefined || check.need;
}

/** `person`: they want it checked. `all`: nothing is checked anyway. `setting`: only the person may say so. `why`: there is no reason with it. */
export type NotWaived = 'person' | 'all' | 'setting' | 'why';

const WHY_CHARS = 600;

/** What an entry has of it after the main agent handed it in with `asked`, and why that did not count. */
export function checkGiven({ verify }: Rule, was: EntryBase['check'], asked: JobText['noCheck']): { check?: NonNullable<EntryBase['check']>; not?: NotWaived } {
  const kept = was ? { check: was } : {};
  if (!asked) return kept;
  if (was?.by === 'person') return was.need ? { ...kept, not: 'person' } : kept;
  if (verify !== 'some') return { ...kept, not: verify === 'none' ? 'all' : 'setting' };
  const why = asked.why?.trim();
  return why ? { check: { need: false, by: 'main', why: clip(why, WHY_CHARS) } } : { ...kept, not: 'why' };
}

/** There is a verdict on what is at hand, though its checker's turn may not be over. */
export function judged(it: Pick<Iteration, 'lines'>, { n, verdict, commit }: Pick<IterateEntry, 'n' | 'verdict' | 'commit'>): boolean {
  const phase = it.lines.find((l) => l.n === n)?.phase;
  return (phase === 'check' || phase === 'merge') && verdict !== undefined && verdict.commit === commit;
}

/** Whether the person can still say whether it is checked. */
export const canSay = (it: Pick<Iteration, 'lines'>, e: IterateEntry): boolean => e.state !== 'waiting' && !judged(it, e);

/** It got as far as its merge, and nobody but its worker looked at it. One that went back for what it was not to change did not get there. */
export function unchecked({ commit, verdict, steps = [] }: Pick<IterateItem, 'commit' | 'verdict' | 'steps'>): boolean {
  const last = steps.at(-1);
  if (commit === undefined || verdict || last?.what === 'check') return false;
  let i = steps.length - 1;
  while (i >= 0 && (steps[i]!.what === 'wait' || (steps[i]!.what === 'work' && (steps[i]!.end === undefined || steps[i]!.bad === 'cut')))) i -= 1;
  const before = i >= 0 ? steps[i] : undefined;
  return before?.bad !== 'outside' && before?.what !== 'check';
}
