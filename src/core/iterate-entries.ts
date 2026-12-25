import { checkGiven } from './iterate-check.js';
import { inOrder, type EntrySource } from './iterate-list.js';
import { briefOf, kept } from './iterate-record.js';
import { titleOf } from './iterate-text.js';
import { askedOf, ITERATE, type IterateEntry, type IterateRecord, type Iteration, type JobText } from './iterate.js';

/** What `reduce` does to the list of jobs, whoever it is for: `mayDo` (iterate-list.ts) is asked before. */

/** A state on its way to the next one, and what goes with it (iterate-reduce.ts `Reduced`). */
export interface Draft {
  it: Iteration;
  records: IterateRecord[];
  /** Entries there was no room for, of which nothing else is left. */
  dropped: IterateEntry[];
  readonly now: number;
}

/** So many of the small things that checks came across are kept: nobody has decided about them, and each check brings more. */
export const CANDIDATES = 50;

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
export function addEntry(d: Draft, e: { source: EntrySource; words?: string; job?: JobText; pickedIn?: string; state?: 'candidate'; notBefore?: number; routine?: string; check?: boolean }): IterateEntry {
  const { check } = e.check === undefined ? checkGiven(d.it.settings, undefined, e.job?.noCheck) : { check: { need: e.check, by: 'person' as const } };
  const entry: IterateEntry = {
    n: ++d.it.items,
    title: titleOf(e.job?.what ?? e.words ?? ''),
    state: e.job ? 'queued' : (e.state ?? 'rough'),
    source: e.source,
    at: d.now,
    ...(e.words ? { words: e.words } : {}),
    ...(e.job ? partsOf(e.job) : {}),
    ...(e.pickedIn ? { pickedIn: e.pickedIn } : {}),
    ...(e.notBefore !== undefined ? { notBefore: e.notBefore } : {}),
    ...(e.routine ? { routine: e.routine } : {}),
    ...(check ? { check } : {}),
    checks: 0,
    sentBack: 0,
    conflicts: 0,
    rechecks: 0,
  };
  d.it.entries = [...d.it.entries, entry];
  return entry;
}

/** The result of a run of a scheduled task: `name` is the task's, `at` when the result was there. */
export interface Brought {
  task: string;
  name: string;
  at: number;
  text: string;
}

/**
 * What a scheduled task brings, to be written out. What it brought before goes, as long as nobody has done anything
 * about that, or said anything of it. It has a new number where whoever picks may know the old one: by that they are told of it as new, and
 * nothing they write out of the old text is taken for this one.
 */
export function bringEntry(d: Draft, { task, name, at, text }: Brought): void {
  const { pick, round } = d.it;
  const told = !pick || (pick.turn?.kind === 'opening' && !pick.turn.sent) ? undefined : (pick.turn?.at ?? Infinity);
  const old = d.it.entries.filter((e) => e.task === task && e.state === 'rough' && !e.placed && !e.check && !(told !== undefined && e.at <= told));
  const same = old.find((e) => e.words === text) ?? (told === undefined ? old.filter((e) => pick || e.n > round.items).at(-1) : undefined);
  d.it.entries = d.it.entries.filter((e) => e === same || !old.includes(e));
  const entry = same ?? addEntry(d, { source: 'schedule', words: text });
  Object.assign(entry, { task, at, words: text, title: titleOf(name) || titleOf(text) });
}

/** A rough one or a candidate written out: it is queued where it stands, and keeps the words it came in. */
export function fillEntry(d: Draft, n: number, job: JobText, pickedIn?: string): boolean {
  const entry = openOne(d.it, n);
  if (!entry || entry.state === 'queued') return false;
  const { check } = checkGiven(d.it.settings, entry.check, job.noCheck);
  Object.assign(entry, { state: 'queued', title: titleOf(job.what), ...partsOf(job), ...(pickedIn ? { pickedIn } : {}), ...(check ? { check } : {}) });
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
    ...(entry.words ? { words: entry.words } : {}),
    ...(entry.what === undefined ? {} : { asked: askedOf(entry) }),
    ...(entry.pickedIn ? { topics: { pick: entry.pickedIn } } : {}),
    ...(entry.picked ? { picked: entry.picked } : {}),
  });
  return true;
}

/** Something that was looked at and is not to be done: on record, and never on the list. */
export function ruleOut(d: Draft, { title, why }: { title?: string; why: string }, pickedIn?: string): void {
  log(d, { key: String(++d.it.items), at: d.now, outcome: 'declined', title: title ?? titleOf(why), ...kept('note', why), ...(pickedIn ? { topics: { pick: pickedIn } } : {}) });
}

/**
 * The entries as the person is shown them: what nobody has begun in the order it is handed out in, and then
 * the rest in the order it was begun or finished. A move is counted from here, and leaves the list like this:
 * `inOrder` keeps one that was moved behind everything it stands behind, so nothing may stand before it that
 * is not before it on the page.
 */
export function asSeen(entries: readonly IterateEntry[], now: number): IterateEntry[] {
  return [...(inOrder(entries.filter((e) => !isBegun(e)), now) as IterateEntry[]), ...entries.filter(isBegun)];
}

/** Not to be begun before that, or with `null` as soon as it is its turn. False: it is not on the list any more, or is begun. */
export function timeEntry(d: Draft, n: number, at: number | null): boolean {
  const entry = openOne(d.it, n);
  if (!entry || entry.state === 'candidate') return false;
  if (at === null) delete entry.notBefore;
  else entry.notBefore = at;
  return true;
}

/** False: it or its place is not on the list any more, or is begun. */
export function moveEntry(d: Draft, n: number, to: 'first' | 'last' | { before: number }): boolean {
  const entry = openOne(d.it, n);
  const all = asSeen(d.it.entries, d.now);
  const rest = all.filter((e) => e !== entry && !isBegun(e));
  const at = to === 'first' ? 0 : to === 'last' ? rest.length : rest.findIndex((e) => e.n === to.before);
  if (!entry || at < 0) return false;
  entry.placed = true;
  d.it.entries = [...rest.slice(0, at), entry, ...rest.slice(at), ...all.filter(isBegun)];
  return true;
}

/** The first line of a text, for comparing it with another. */
const firstLine = (text: string | undefined): string => (text?.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ').replace(/[\s.。]+$/, '').toLowerCase();

/** The small things of one check, each its line and below it where it was found. One that is on the list already is not added again. */
export function addNotes(d: Draft, notes: readonly string[]): void {
  for (const words of notes) {
    const line = firstLine(words);
    if (line && !d.it.entries.some((e) => firstLine(e.words) === line || firstLine(e.title) === line)) addEntry(d, { source: 'check', words, state: 'candidate' });
  }
  const candidates = d.it.entries.filter((e) => e.state === 'candidate').sort((a, b) => a.n - b.n);
  const old = candidates.slice(0, Math.max(0, candidates.length - CANDIDATES));
  d.dropped = [...d.dropped, ...old];
  d.it.entries = d.it.entries.filter((e) => !old.includes(e));
}
