import type { Iteration } from './iterate.js';

/**
 * The person's command for once work is in (`IterateSettings.after`): when it is owed, and which run can be done
 * again. `Iteration.after` is there from the landing to the end of the run, and `ran` in it from right before the
 * command starts: nobody can say of one that has it, and no result, how far it got. What came of a run is on the
 * record of each of its jobs. The page has this file too, so it takes nothing but types from the others.
 */

/** Nothing holds it back but whoever is at work in the copy: what goes in together has it once. */
export function afterOwed({ after, settings, entries }: Pick<Iteration, 'after' | 'settings' | 'entries'>): boolean {
  return after !== undefined && after.ran === undefined && settings.after !== undefined && !entries.some((e) => e.shelf === 'accepted');
}

/** The last run when it did not go through, by what is on record of it; nothing while one is owed. */
export function failedAfter({ after, recent }: Pick<Iteration, 'after' | 'recent'>): { sha: string; jobs: number[] } | undefined {
  if (after) return undefined;
  const last = Math.max(...recent.map((r) => r.after?.at ?? 0));
  const jobs = recent.filter((r) => r.after?.at === last).sort((a, b) => a.at - b.at);
  const newest = jobs.at(-1);
  return newest?.landed && newest.after?.ok === false ? { sha: newest.landed, jobs: jobs.map((r) => Number(r.key)) } : undefined;
}
