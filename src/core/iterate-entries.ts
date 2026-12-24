import type { EntrySource } from './iterate-list.js';
import { briefOf, kept } from './iterate-record.js';
import { titleOf } from './iterate-text.js';
import { askedOf, ITERATE, type IterateEntry, type IterateRecord, type Iteration, type JobText } from './iterate.js';

/** What `reduce` does to the list of jobs, whoever it is for: `mayDo` (iterate-list.ts) is asked before. */

/** A state on its way to the next one, and what goes with it (iterate-reduce.ts `Reduced`). */
export interface Draft {
  it: Iteration;
  records: IterateRecord[];
  readonly now: number;
}

const isBegun = (e: IterateEntry): boolean => e.state === 'doing' || e.state === 'waiting';

/** The one with this number, as long as nobody has begun it. */
const openOne = (it: Iteration, n: number): IterateEntry | undefined => it.entries.find((e) => e.n === n && !isBegun(e));

export function log(d: Pick<Draft, 'it' | 'records'>, rec: IterateRecord): void {
  d.records = [...d.records.filter((r) => r.key !== rec.key), rec];
  const others = d.it.recent.filter((r) => r.key !== rec.key);
  // One that was never begun has no turns that could still tell of themselves, and dozens may be crossed off at once.
  d.it.recent = rec.outcome === 'declined' ? others : [...others, briefOf(rec)].slice(-ITERATE.recent);
}

const partsOf = ({ what, evidence, done, verify, touches }: JobText): JobText => ({ what, evidence, done, verify, ...(touches?.length ? { touches } : {}) });

/** One more, at the end. With a `job` it is queued; without, it has to be written out first, or is a candidate. It has no `steps` until it is begun, and with them its card. */
export function addEntry(d: Draft, e: { source: EntrySource; words?: string; job?: JobText; pickedIn?: string; state?: 'candidate' }): IterateEntry {
  const entry: IterateEntry = {
    n: ++d.it.items,
    title: titleOf(e.job?.what ?? e.words ?? ''),
    state: e.job ? 'queued' : (e.state ?? 'rough'),
    source: e.source,
    at: d.now,
    ...(e.words ? { words: e.words } : {}),
    ...(e.job ? partsOf(e.job) : {}),
    ...(e.pickedIn ? { pickedIn: e.pickedIn } : {}),
    checks: 0,
    sentBack: 0,
    conflicts: 0,
    rechecks: 0,
  };
  d.it.entries = [...d.it.entries, entry];
  return entry;
}

/** A rough one or a candidate written out: it is queued where it stands, and keeps the words it came in. */
export function fillEntry(d: Draft, n: number, job: JobText, pickedIn?: string): boolean {
  const entry = openOne(d.it, n);
  if (!entry || entry.state === 'queued') return false;
  Object.assign(entry, { state: 'queued', title: titleOf(job.what), ...partsOf(job), ...(pickedIn ? { pickedIn } : {}) });
  return true;
}

/** Off the list before anybody began it, and on record as not to be done. */
export function crossEntry(d: Draft, n: number, why: string | undefined): boolean {
  const entry = openOne(d.it, n);
  if (!entry) return false;
  d.it.entries = d.it.entries.filter((e) => e !== entry);
  log(d, {
    key: String(n),
    at: d.now,
    outcome: 'declined',
    title: entry.title,
    ...kept('note', why),
    // Never written out, it was asked for in the words it came in.
    asked: askedOf(entry.what === undefined ? { ...entry, what: entry.words ?? entry.title } : entry),
    ...(entry.pickedIn ? { topics: { pick: entry.pickedIn } } : {}),
    ...(entry.picked ? { picked: entry.picked } : {}),
  });
  return true;
}
