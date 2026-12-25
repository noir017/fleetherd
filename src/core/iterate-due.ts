import type { QuotaPool } from '../types.js';
import { byAgent, LOW_STOCK, nextUp, waitOf, type HandOutFacts, type WaitFacts } from './iterate-list.js';
import { docsOnly } from './iterate-merging.js';
import { closedUntil, lookingOf, roomFor, type Looking } from './iterate-when.js';
import {
  ITERATE,
  jobOf,
  lineFree,
  owedOf,
  shelfOf,
  type Desk,
  type IterateEntry,
  type IterateTurn,
  type Iteration,
  type LinePhase,
  type Picking,
  type TurnKind,
  type WaitWhy,
} from './iterate.js';

/** What is due in an iteration, from its state and the few facts that are not in it. */

export interface Facts {
  /** A turn is running or queued there, a question is open, or its background work is still going. */
  busy?: Partial<Record<Desk, boolean>>;
  /** The agent of that desk is under the quota floor until then (`quotaHold`). */
  quotaUntil?: Partial<Record<Desk, number>>;
  /** The project's machine cannot be reached. */
  offline?: boolean;
  /** The zone of the gateway's schedules, which hours and times are in; UTC without one. */
  tz?: string;
}

export type Wait = { do: 'wait'; why: WaitWhy; role?: Desk; until?: number };

export type Step =
  /** Nothing to do before `until`, or before something happens. */
  | Wait
  /** Hand the agent at `role` its message, in a cleared conversation when `fresh`. Answer: `sent` or `trouble`. */
  | { do: 'send'; gen: number; role: Desk; kind: TurnKind; fresh: boolean }
  /** Clear the main agent's talk with the person, which the gateway did not get to when they asked for it. */
  | { do: 'clear' }
  /** Put the main agent in the project, for the person to talk with: where none is picked yet nothing else does. Answer: `renewed`, or it is tried again. */
  | { do: 'seat' }
  /** Have jobs picked; `may`: what may be found, where that is limited. */
  | { do: 'pick'; may?: Pick<Picking, 'room' | 'look'> }
  /** Take job `n` up, on a line that is free. */
  | { do: 'begin'; n: number }
  /** Answer: `prepared` or `trouble`. */
  | { do: 'prepare'; gen: number; n: number }
  /** Answer: `merged` or `trouble`. */
  | { do: 'merge'; gen: number; n: number };

/** The three things that go on side by side, none of which waits for another's agent. */
export interface Steps {
  /** The main topic: the draft of the direction. After that nothing is asked there, only cleared when the person says so. */
  main: Step;
  line: Step;
  pick: Step;
}

export function stepsOf(it: Iteration, facts: Facts, now: number): Steps {
  const all = (step: Step): Steps => ({ main: step, line: step, pick: step });
  if (it.status === 'ended') return all({ do: 'wait', why: 'ended' });
  if (it.status === 'paused') return { ...all({ do: 'wait', why: 'paused' }), ...(it.chat === 'clear' && !facts.offline ? { main: clearStep(it, facts) } : {}) };
  if (facts.offline) return all({ do: 'wait', why: 'machine' });
  if (it.status === 'draft') return all(it.turn ? turnStep(it, it.turn, facts, now) : { do: 'wait', why: 'draft' });
  const [line, pick] = [lineStep(it, facts, now), pickStep(it, facts, now)];
  return { main: unseated(it) && line.do === 'wait' && pick.do === 'wait' ? seatStep(facts) : clearStep(it, facts), line, pick };
}

/** What to do next of them. A job goes before the picking of others: they share a copy, and the picking has it for long. */
export function firstOf(steps: Steps): Step {
  return [steps.main, steps.line, steps.pick].find((s) => s.do !== 'wait') ?? waitNow(steps);
}

export const stepOf = (it: Iteration, facts: Facts, now: number): Step => firstOf(stepsOf(it, facts, now));

/** The wait to tell the person of, when all there is to do is that. */
export function waitNow({ main, line, pick }: Steps): Step {
  // The person can have others looked for at once, whatever the list waits for.
  if (line.do === 'wait' && line.why === 'entry' && pick.do === 'wait' && pick.until !== undefined) return { ...line, until: pick.until };
  const nothing = (s: Step): boolean => s.do === 'wait' && s.why === 'turn' && s.role === undefined && s.until === undefined;
  // Of a job that has its time and the next look for others, what comes first.
  if (line.do === 'wait' && line.why === 'turn' && line.until !== undefined && pick.do === 'wait' && (pick.until ?? Infinity) < line.until) return pick;
  return [line, pick, main].find((s) => !nothing(s)) ?? line;
}

/** The copy the gateway merges in is the one the main agent reads, at either of its desks. */
const readsMain = (facts: Facts): boolean => facts.busy?.main === true || facts.busy?.pick === true;

/**
 * The accepted job to land next, whatever the loop is doing: it needs only the gateway's own copy.
 * Answer: `merged` without a `gen`, or nothing, and it is tried again.
 */
export function landingOf(it: Iteration, facts: Facts): IterateEntry | undefined {
  if (it.status === 'draft' || facts.offline || readsMain(facts)) return undefined;
  return shelfOf(it).find((i) => i.shelf === 'accepted');
}

/** Not before the topic was put in the project: that begins it anew by itself. */
function clearStep(it: Iteration, facts: Facts): Step {
  if (it.chat !== 'clear' || it.mainSince === undefined) return { do: 'wait', why: 'turn' };
  return facts.busy?.main ? { do: 'wait', why: 'busy', role: 'main' } : { do: 'clear' };
}

/** Jobs are not picked at once with these, and the first picking is what puts the main topic in the project. */
const unseated = (it: Iteration): boolean => it.mainSince === undefined && !it.pick && (it.settings.look ?? it.settings.hours) !== undefined;

const seatStep = (facts: Facts): Step => (facts.busy?.main ? { do: 'wait', why: 'busy', role: 'main' } : { do: 'seat' });

function turnStep(it: Iteration, turn: IterateTurn, facts: Facts, now: number): Step {
  const { role } = turn;
  const owed = owedOf(it, role)!;
  if (turn.sent) return { do: 'wait', why: 'turn', role };
  if (facts.busy?.[role]) return { do: 'wait', why: 'busy', role };
  const fresh = turn.kind === 'opening' || turn.kind === 'draft' || (turn.kind === jobOf(it)?.rework && role === 'worker');
  // The main topic is put in the project with it, the first time, which would cut off whoever is at something there.
  if (role === 'pick' && it.mainSince === undefined && facts.busy?.main) return { do: 'wait', why: 'busy', role: 'main' };
  return until(it, turn, owed.notBefore, facts, now) ?? { do: 'send', gen: owed.gen, role, kind: turn.kind, fresh };
}

function until(it: Iteration, turn: IterateTurn, notBefore: number | undefined, facts: Facts, now: number): Step | undefined {
  if (notBefore !== undefined && notBefore > now) return { do: 'wait', why: 'retry', role: turn.role, until: notBefore };
  const quota = facts.quotaUntil?.[turn.role];
  if (quota !== undefined && quota > now) return { do: 'wait', why: 'quota', role: turn.role, until: quota };
  const quiet = (it.lastSaidAt ?? -Infinity) + ITERATE.nudgeQuietMs;
  if (turn.role === 'main' && turn.kind === 'nudge' && quiet > now) return { do: 'wait', why: 'quiet', until: quiet };
  return undefined;
}

// ── The line ──

function lineStep(it: Iteration, facts: Facts, now: number): Step {
  const line = it.lines[0];
  if (!line) return nextJob(it, facts, now);
  if (line.phase === 'prepare' || line.phase === 'merge') return copyStep(it, line.phase, facts, now);
  return line.turn ? turnStep(it, line.turn, facts, now) : { do: 'wait', why: 'turn' };
}

function copyStep(it: Iteration, phase: LinePhase & ('prepare' | 'merge'), facts: Facts, now: number): Step {
  const { notBefore, gen, n } = it.lines[0]!;
  if (notBefore !== undefined && notBefore > now) return { do: 'wait', why: 'retry', until: notBefore };
  if (!jobOf(it)) return { do: 'wait', why: 'turn' };
  // Each works in a copy an agent may still be busy in: the worker's, or the one the main agent reads.
  if (phase === 'prepare' ? facts.busy?.worker : readsMain(facts)) return { do: 'wait', why: 'busy', role: phase === 'prepare' ? 'worker' : 'main' };
  return { do: phase, gen, n };
}

/** The loop takes its time after jobs that came to nothing, until then or until the person says something. */
const slowed = (it: Iteration, now: number): number | undefined => (it.slow && it.slow.until > now && (it.lastSaidAt ?? -Infinity) <= it.slow.at ? it.slow.until : undefined);

const isDoc = (f: string): boolean => docsOnly([f]);

function handOut(it: Iteration, now: number, tz: string): HandOutFacts {
  const slowUntil = slowed(it, now);
  const closed = closedUntil(it.settings.hours, tz, now);
  return { now, isDoc, ...(slowUntil !== undefined ? { slowUntil } : {}), ...(closed !== undefined ? { closedUntil: closed } : {}) };
}

/** What each job on the list waits for goes by this, for the person and for the agents: the same that hands them out. `quotaUntil`: the worker's. */
export function waitFacts(it: Iteration, now: number, quotaUntil: number | undefined, tz: string): WaitFacts {
  const { status } = it;
  return {
    ...handOut(it, now, tz),
    free: status === 'running' && lineFree(it),
    paused: status === 'paused',
    draft: status === 'draft',
    over: status === 'ended',
    ...(quotaUntil !== undefined ? { quotaUntil } : {}),
  };
}

/** One the person took that has to be done over: before anything on the list. */
const reworked = (it: Iteration): IterateEntry | undefined => it.entries.find((e) => e.shelf === 'rework');

/** For a line that is free: one the person took and that has to be done over, or the next on the list. */
function nextJob(it: Iteration, facts: Facts, now: number): Step {
  const out = handOut(it, now, facts.tz ?? 'UTC');
  const queued = it.entries.filter((e) => e.state === 'queued');
  // Taken already, that one only has to get through: it is not a new one, whatever the hours.
  const next = reworked(it) ?? nextUp(it.entries, out);
  const quota = facts.quotaUntil?.worker;
  if (next && quota !== undefined && quota > now) return { do: 'wait', why: 'quota', role: 'worker', until: quota };
  if (next) return { do: 'begin', n: next.n };
  return queued.length ? heldUp(it, queued, out) : { do: 'wait', why: 'turn' };
}

/** What all that is queued waits for, in one: what the loop has them wait for, before what they have of their own. */
function heldUp(it: Iteration, queued: readonly IterateEntry[], out: HandOutFacts): Step {
  const waits = queued.map((e) => waitOf(e, it.entries, { ...out, free: true, paused: false }));
  if (waits.some((w) => w?.why === 'hours')) return { do: 'wait', why: 'hours', until: out.closedUntil! };
  if (out.slowUntil !== undefined && queued.some(byAgent)) return { do: 'wait', why: 'fruitless', until: out.slowUntil };
  const times = waits.flatMap((w) => (w?.why === 'time' ? [w.until] : []));
  return times.length === waits.length ? { do: 'wait', why: 'turn', until: Math.min(...times) } : { do: 'wait', why: 'entry' };
}

// ── Picking ──

const count = (it: Iteration, state: IterateEntry['state']): number => it.entries.filter((e) => e.state === state).length;

const hasRoom = (it: Iteration): boolean => roomFor(it) > 0;

/**
 * Others are to be picked: hardly any is queued, or a line would be idle until something happens to what is. Not as
 * soon as one is missing: the one who picks would be woken for each job, and has it all to read again every time.
 */
const isShort = (it: Iteration, now: number): boolean =>
  count(it, 'queued') <= LOW_STOCK || (hasRoom(it) && lineFree(it) && !reworked(it) && !nextUp(it.entries, { now, isDoc }));

/** There is something to pick, or to write out, whatever else there is to wait for. */
export const toPick = (it: Iteration): boolean => hasRoom(it) || count(it, 'rough') > 0;

/**
 * From when on what the person said since `at` has jobs picked; undefined where they said nothing. The answer to a
 * question does at once. Anything else may be what is wanted too, but not with every sentence of a talk: what is
 * decided in one the main agent puts on the list, and that is picked up at once.
 */
function heard(it: Iteration, at: number): number | undefined {
  if (it.words.some((w) => w.about?.kind === 'ask' && w.at > at)) return at;
  return it.lastSaidAt !== undefined && it.lastSaidAt > at ? at + ITERATE.noneMs[0] : undefined;
}

function pickStep(it: Iteration, facts: Facts, now: number): Step {
  if (it.pick) return it.pick.turn ? turnStep(it, it.pick.turn, facts, now) : { do: 'wait', why: 'turn' };
  const tz = facts.tz ?? 'UTC';
  const looking = lookingOf(it, tz, now);
  const rough = it.entries.filter((e) => e.state === 'rough');
  // What was put on the list since jobs were last picked. One that was left as it was then waits until more are wanted, or the person says something.
  const atOnce = looking.at !== undefined || rough.some((e) => e.n > it.round.items && e.pickedIn === undefined);
  // It is written out whether or not more may be looked for.
  const from = atOnce || (isShort(it, now) && (looking.room !== 0 || rough.length > 0)) ? now : rough.length > 0 ? heard(it, it.round.at) : undefined;
  if (from === undefined) return laterStep(it, looking);
  const closed = closedUntil(it.settings.hours, tz, now);
  // One that has its time is written out before that, whatever the hours: nothing is looked for then.
  if (closed !== undefined && !rough.some((e) => e.notBefore !== undefined)) return { do: 'wait', why: 'hours', until: closed };
  const may = closed === undefined ? looking : { room: 0 };
  const held = heldPick(it, atOnce, from, now);
  if (!held) return pickNow(may);
  return held.why === 'none' && may.room === 0 ? { ...held, why: 'rough' } : held;
}

const pickNow = ({ room, at }: Looking): Step => ({ do: 'pick', ...(room !== undefined ? { may: { room, ...(at !== undefined ? { look: at } : {}) } } : {}) });

/** None are wanted now, or none may be looked for: then until when. */
function laterStep(it: Iteration, { until }: Looking): Step {
  if (!it.settings.look || !hasRoom(it)) return { do: 'wait', why: 'turn' };
  return { do: 'wait', why: 'look', ...(until !== undefined ? { until } : {}) };
}

/** What a picking that is wanted waits for all the same. `atOnce`: there is something new to be written out, or it is a time that was set. */
function heldPick(it: Iteration, atOnce: boolean, from: number, now: number): Wait | undefined {
  const rest = restNow(it, atOnce, now);
  if (rest) return { do: 'wait', ...rest };
  if (atOnce) return undefined;
  const slow = slowed(it, now);
  if (slow !== undefined) return { do: 'wait', why: 'fruitless', until: slow };
  return from > now ? { do: 'wait', why: 'none', until: from } : undefined;
}

/** The wait after nothing was found, or after nobody could pick, as far as it holds: `atOnce` ends the first. */
function restNow(it: Iteration, atOnce: boolean, now: number): Pick<Wait, 'why' | 'until'> | undefined {
  const { rest } = it;
  if (!rest || (rest.why === 'none' && atOnce)) return undefined;
  const until = Math.min(rest.until, (rest.why === 'none' ? heard(it, rest.at) : undefined) ?? Infinity);
  return until > now ? { why: rest.why, until } : undefined;
}

/** Until when a role waits for its agent's quota: undefined when every pool it spends from has more than `floor` percent left. */
export function quotaHold(pools: readonly QuotaPool[], floor: number, now: number): number | undefined {
  // Only a turn reads a quota again, so an old reading that names no reset must not hold the turn that would.
  const known = (p: QuotaPool): boolean => p.resetsAt !== undefined || p.readAt === undefined || now - p.readAt < ITERATE.quotaRecheckMs;
  const spent = pools.filter((p) => p.active !== false && p.remaining * 100 < floor && known(p));
  if (floor <= 0 || spent.length === 0) return undefined;
  return Math.max(...spent.map((p) => (p.resetsAt !== undefined && p.resetsAt > now ? p.resetsAt : now + ITERATE.quotaRecheckMs)));
}
