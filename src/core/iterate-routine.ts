import type { Locale } from './i18n/index.js';
import { tIterate } from './i18n/iterate.js';
import { addEntry, type Draft } from './iterate-entries.js';
import { budgetUntil, comeDue, lookable, lookDue, nextOf, roomFor, type Due } from './iterate-when.js';
import { ITERATE, type IterateRoutine, type Iteration } from './iterate.js';
import { formatInZone } from './schedule.js';

/**
 * What an iteration does because it is time: its routines, and what is to be said of the times jobs are looked
 * for at that nothing came of. `dueNow` says what has come due, and `reduce` puts that and what comes of it down in
 * one step (`takeDue`), so that no restart has it done twice.
 */

/** `said` is what its job says beside what the person wrote; `skipped`, that none comes of it, and why. */
export type DueRoutine = { id: string; planned: number } & ({ said: { evidence: string; done: string } } | { skipped: 'missed' | 'paused' });

export interface DueNow {
  routines: DueRoutine[];
  /** Only a time jobs are not looked for at: for the others it is the picking that deals with it. */
  look?: { planned: number; skipped: 'missed' | 'paused' | 'full' | 'hours' };
}

const dealtWith = (r: IterateRoutine): number => Math.max(r.since, r.last?.planned ?? 0);

/** Undefined where nothing has. A draft and one that has ended let their times go by, a paused one says so. */
export function dueNow(it: Iteration, tz: string, now: number, locale: Locale): DueNow | undefined {
  const { status, routines = [] } = it;
  if (status !== 'running' && status !== 'paused') return undefined;
  const budget = budgetUntil(it, tz, now) !== undefined;
  const why = ({ missed }: Due): 'missed' | 'paused' | undefined => (status === 'paused' || budget ? 'paused' : missed && 'missed');
  const come = routines.flatMap((r): DueRoutine[] => {
    const due = r.off ? undefined : comeDue(r.cron, tz, dealtWith(r), now);
    if (!due) return [];
    const [{ planned }, skipped] = [due, why(due)];
    const said = { evidence: tIterate(locale, 'routine.evidence', { cron: r.cron, at: formatInZone(planned, tz), tz }), done: tIterate(locale, 'routine.done') };
    return [{ id: r.id, planned, ...(skipped ? { skipped } : { said }) }];
  });
  const due = lookDue(it, tz, now);
  const skipped = due && lookSkipped(it, due, tz, now);
  if (!come.length && !skipped) return undefined;
  return { routines: come, ...(due && skipped ? { look: { planned: due.planned, skipped } } : {}) };
}

/** Why a time to look for jobs goes by without that. Not that it is late where the hours had not let it in the first place. */
function lookSkipped(it: Iteration, { planned, missed }: Due, tz: string, now: number): NonNullable<DueNow['look']>['skipped'] | undefined {
  if (it.status === 'paused' || budgetUntil(it, tz, now) !== undefined) return 'paused';
  if (!lookable(it.settings.hours, tz, planned)) return 'hours';
  if (missed) return 'missed';
  return roomFor(it) === 0 ? 'full' : undefined;
}

/** A routine becomes a job that is ready to be done, unless its last one is not over: also not while that waits for the person. */
export function takeDue(d: Draft, { routines, look }: DueNow): void {
  for (const due of routines) {
    const { id, planned } = due;
    const r = d.it.routines?.find((x) => x.id === id);
    if (!r || r.off || planned <= dealtWith(r)) continue;
    const before = d.it.entries.find((e) => e.routine === id);
    if ('skipped' in due) r.last = { planned, skipped: due.skipped };
    else if (before) r.last = { planned, n: before.n, skipped: 'busy' };
    else {
      const { what, verify, done = due.said.done, touches, check } = r;
      const job = { what, evidence: due.said.evidence, done, verify, ...(touches ? { touches } : {}) };
      r.last = { planned, n: addEntry(d, { source: 'routine', job, routine: id, notBefore: planned, ...(check !== undefined ? { check } : {}) }).n };
    }
  }
  if (look && d.it.looks) d.it.looks.last = look;
}

/** What went by while nothing was to happen is not made up for: from now on. */
export function fromNow(it: Iteration, now: number): void {
  for (const r of it.routines ?? []) r.since = now;
  if (it.settings.look?.when === 'cron') it.looks = { ...it.looks, since: now };
}

/** Made, or changed. What is on the list of it already stays as it is. */
export function setRoutine(d: Draft, r: Omit<IterateRoutine, 'since' | 'last'>): void {
  const all = d.it.routines ?? [];
  const was = all.find((x) => x.id === r.id);
  if (!was && all.length >= ITERATE.routines) return;
  const anew = !was || was.cron !== r.cron || (was.off && !r.off);
  const next: IterateRoutine = { ...r, since: anew ? d.now : was.since, ...(was?.last ? { last: was.last } : {}) };
  d.it.routines = was ? all.map((x) => (x === was ? next : x)) : [...all, next];
}

export function dropRoutine(d: Draft, id: string): void {
  d.it.routines = d.it.routines?.filter((r) => r.id !== id);
  if (!d.it.routines?.length) delete d.it.routines;
}

/** With when each comes next, which one that is off, or of an iteration that is not on, does not. */
export function routinesOf(it: Iteration, tz: string, now: number): Array<IterateRoutine & { next?: number }> {
  return (it.routines ?? []).map((r) => {
    const next = r.off || it.status !== 'running' ? undefined : nextOf(r.cron, tz, Math.max(now, dealtWith(r)));
    return { ...r, ...(next !== undefined ? { next } : {}) };
  });
}
