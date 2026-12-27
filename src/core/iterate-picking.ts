import type { ConversationAddress } from '../types.js';
import { addEntry, crossEntry, fillEntry, log, onlyLatest, ruleOut, type Draft } from './iterate-entries.js';
import { kept } from './iterate-record.js';
import { titleOf } from './iterate-text.js';
import { addUp, NO_TURNS, type Tally } from './iterate-usage.js';
import { ITERATE, lineOf, turnFor, type HandIn, type IterateEntry, type IterateRecord, type Iteration, type Outcome, type Picking, type TakenHandIn } from './iterate.js';

/** What `reduce` does about the picking of jobs: how it begins, what it hands in, and what becomes of it. */

/** A new one, in a topic of its own that is opened with its message. `may`: what it may find by itself. */
export function openPicking(d: Draft, may: Pick<Picking, 'room' | 'look'> = {}): void {
  const { it } = d;
  it.round = { n: it.round.n + 1, at: d.now, items: it.items };
  delete it.rest;
  it.pick = { turn: turnFor('pick', 'opening'), jobs: [], fails: 0, gen: ++it.gens, ...may };
}

/**
 * Whether it adds a job nobody asked for: a new one, or a small thing from a check that is written out. What was put
 * on the list as a sentence is none, and neither is what the page of before says is still to be done.
 */
const findsOne = (it: Iteration, hand: HandIn | TakenHandIn): boolean =>
  hand.kind === 'add' ? hand.job !== undefined || !it.oldPage : hand.kind === 'next' && (hand.n === undefined || it.entries.some((e) => e.n === hand.n && e.state === 'candidate'));

/** It is one more than this picking may find. */
export const beyondRoom = (it: Iteration, hand: HandIn): boolean => it.pick?.room === 0 && findsOne(it, hand);

type PickedHandIn = Extract<HandIn, { kind: 'next' | 'none' | 'decline' | 'add' }>;

/** Each counts at once. What `refusalOf` and `listRefusal` do not let through does not get here. */
export function takePicked(d: Draft, hand: PickedHandIn): void {
  const { pick } = d.it;
  if (!pick) return;
  const pickedIn = pick.topic?.thread;
  pick.took = 'now';
  if (findsOne(d.it, hand)) {
    d.it.found = [...(d.it.found ?? []), d.now].slice(-ITERATE.found);
    if (pick.room) pick.room -= 1;
  }
  switch (hand.kind) {
    case 'next': {
      const { n, kind: _kind, ...job } = hand;
      if (n === undefined) return queued(d, addEntry(d, { source: 'main', job, ...(pickedIn ? { pickedIn } : {}) }));
      return fillEntry(d, n, job, pickedIn) ? queued(d, d.it.entries.find((e) => e.n === n)) : undefined;
    }
    case 'add': {
      const entry = addEntry(d, { source: 'main', ...(hand.job ? { job: hand.job } : { words: hand.text ?? '' }), ...(pickedIn ? { pickedIn } : {}) });
      return hand.job ? queued(d, entry) : undefined;
    }
    case 'decline':
      return hand.n === undefined ? ruleOut(d, hand, pickedIn) : crossed(d, hand.n, hand.why);
    case 'none':
      pick.looked = hand.looked;
      return;
    default: {
      const _exhaustive: never = hand;
      throw new Error(`unknown hand-in: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

function crossed(d: Draft, n: number, why: string): void {
  const wasQueued = d.it.entries.some((e) => e.n === n && e.state === 'queued');
  if (crossEntry(d, n, why) && wasQueued) d.it.pick!.crossed = (d.it.pick!.crossed ?? 0) + 1;
}

function queued(d: Draft, entry: IterateEntry | undefined): void {
  if (!entry) return;
  d.it.pick!.jobs.push(entry.n);
  // Until it is known how many there are: only the picking of one job is that job's alone (`endPicking`).
  entry.picked ??= NO_TURNS;
}

/** What was asked of it is there, or the list is as long as it should be. An agent that left something running may still have more. */
export const pickedAll = (it: Iteration, stock: number): boolean => it.pick?.looked !== undefined || it.entries.filter((e) => e.state === 'queued').length >= stock;

/**
 * It has been handed in before: the blocks at the end of a reply often repeat what was said by command, and
 * the answer to a reminder all of the reply before. `records` are all there are. Without a picking, where the main
 * agent talks with the person, a whole job is the same as any on the list.
 */
export function repeats(it: Iteration, hand: HandIn | TakenHandIn, records: readonly IterateRecord[], picks = it.pick !== undefined): boolean {
  const jobs = it.pick?.jobs ?? [];
  const mine = [...it.entries.filter((e) => !picks || jobs.includes(e.n)).map((e) => e.what), ...records.filter((r) => jobs.includes(Number(r.key))).map((r) => r.asked?.what)];
  const declined = records.filter((r) => r.outcome === 'declined');
  switch (hand.kind) {
    case 'next':
      return hand.n === undefined ? mine.includes(hand.what) : jobs.includes(hand.n);
    case 'add':
      return hand.job ? mine.includes(hand.job.what) : it.entries.some((e) => e.words !== undefined && e.words === hand.text);
    case 'decline':
      return declined.some((r) => (hand.n === undefined ? r.title === hand.title : r.key === String(hand.n)));
    case 'none':
      return it.pick?.looked !== undefined;
    case 'ask':
      return it.asks.some((a) => a.question === hand.question);
    case 'pause':
      return it.status === 'paused';
    default:
      return false;
  }
}

/**
 * It is over: `done`, called off with the iteration, or in trouble. With one job queued, what it took is that
 * job's. Otherwise it has a record of its own, which is also what tells whose its topic was once that is off
 * the list and the gateway began anew (security invariant 6).
 */
function shouldSkipPickRecord(pick: Picking, how: 'done' | 'skipped' | 'trouble', alone: boolean): boolean {
  if (pick.priorTopics?.length) return false;
  if (alone) return pick.looked === undefined;
  return how === 'skipped' && !pick.topic && !(pick.spent?.turns);
}

export function endPicking(d: Draft, how: 'done' | 'skipped' | 'trouble', said = ''): void {
  const { it } = d;
  const { pick } = it;
  if (!pick) return;
  delete it.pick;
  onlyLatest(d);
  const { jobs, topic, looked, asked, spent = NO_TURNS } = pick;
  if (topic) leavePicking(d, topic, it.round.n);
  const alone = jobs.length === 1 && credit(d, jobs[0]!, spent);
  // One that takes off the list as many as it puts there could be followed by the like of it without end.
  const found = jobs.length > (pick.crossed ?? 0);
  if (how === 'done') nextAfter(d, pick, found, looked !== undefined || (!found && !asked));
  // Nothing more to say than its one job does; or nobody was asked anything yet.
  if (shouldSkipPickRecord(pick, how, alone)) return;
  log(d, {
    key: keyOf(it.round.n),
    at: d.now,
    ...wordOf(pick, how, said),
    ...(topic?.thread ? { topics: { pick: topic.thread } } : {}),
    ...(pick.priorTopics?.length ? { priorTopics: pick.priorTopics } : {}),
    ...(alone ? {} : { picked: spent }),
  });
}

/** Jobs are looked for whenever hardly any is left, and not at times or never. */
const byItself = ({ settings: { look } }: Iteration): boolean => !look || look.when === 'always';

/** What its own record says of it. */
function wordOf({ jobs, looked }: Picking, how: 'done' | 'skipped' | 'trouble', said: string): Pick<IterateRecord, 'outcome' | 'title' | 'note' | 'noteMore'> {
  const note = looked ?? (jobs.length ? '' : said);
  return { outcome: outcomeOf(how, jobs), title: jobs.length > 1 ? jobs.map((n) => `#${n}`).join(', ') : titleOf(note) || '-', ...kept('note', note) };
}

function outcomeOf(how: 'done' | 'skipped' | 'trouble', jobs: readonly number[]): Outcome {
  if (jobs.length > 1) return 'picked';
  return how === 'done' ? 'none' : how;
}

const keyOf = (n: number): string => `r${n}`;

/**
 * The next one is not before the next time that is set for it. Where more may be looked for, or a sentence is left as
 * it was, it is not at once either for want of having got anywhere.
 */
function nextAfter(d: Draft, { look, room }: Picking, found: boolean, enough: boolean): void {
  const { it } = d;
  if (look !== undefined) it.looks = { since: it.looks?.since ?? it.createdAt, last: { planned: look } };
  const looks = byItself(it) && room !== 0;
  if (looks || it.entries.some((e) => e.state === 'rough')) restAfter(d, found, enough || (!looks && !found));
}

/** `enough`: nothing queued, or nothing more to be found. It is not looked for again at once then. */
function restAfter({ it, now }: Draft, found: boolean, enough: boolean): void {
  if (found) it.nones = 0;
  if (!enough) return;
  const wait = ITERATE.noneMs[Math.min(it.nones, ITERATE.noneMs.length - 1)]!;
  it.nones += 1;
  it.rest = { until: now + wait, why: 'none', at: now };
}

/** Its topic goes off the list as soon as nobody has it open. */
export function leavePicking(d: Draft, at: ConversationAddress, n: number): void {
  if (!d.it.gone?.some((g) => g.at.channel === at.channel && g.at.thread === at.thread)) d.it.gone = [...(d.it.gone ?? []), { role: 'pick', at, n }];
}

/** What the picking of job `n` took, in its entry and in its record: it may be over already. False when it has neither. */
function credit(d: Draft, n: number, one: Tally): boolean {
  const { it } = d;
  const entry = it.entries.find((e) => e.n === n);
  if (entry) entry.picked = addUp([entry.picked, one]);
  const rec = lineOf(it, n) ? undefined : it.recent.find((r) => r.key === String(n));
  if (rec) {
    rec.picked = addUp([rec.picked, one]);
    d.records = [...d.records.filter((r) => r.key !== rec.key), rec];
  }
  return entry !== undefined || rec !== undefined;
}

/** One more turn of the nth picking, which may be over: one that was stopped for that tells of itself later. False when nothing is known of it. */
export function spentPicking(d: Draft, n: number | undefined, one: Tally): boolean {
  const { it } = d;
  if (it.pick && (n === undefined || n === it.round.n)) {
    it.pick.spent = addUp([it.pick.spent, one]);
    return true;
  }
  const rec = n === undefined ? undefined : it.recent.find((r) => r.key === keyOf(n));
  if (rec?.picked) {
    rec.picked = addUp([rec.picked, one]);
    d.records = [...d.records.filter((r) => r.key !== rec.key), rec];
    return true;
  }
  const topic = it.gone?.find((g) => g.role === 'pick' && g.n === n)?.at.thread;
  const job = topic === undefined ? undefined : [...it.entries.filter((e) => e.pickedIn === topic).map((e) => e.n), ...it.recent.filter((r) => r.topics?.pick === topic).map((r) => Number(r.key))].find(Number.isInteger);
  return job !== undefined && credit(d, job, one);
}
