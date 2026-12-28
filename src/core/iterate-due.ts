import type { QuotaPool } from '../types.js';
import { byAgent, handedOut, lowStock, redoBeside, waitOf, type HandOutFacts, type WaitFacts } from './iterate-list.js';
import { docsOnly } from './iterate-merging.js';
import { budgetUntil, closedUntil, lookingOf, roomFor, type Looking } from './iterate-when.js';
import {
  DESKS,
  holdsAll,
  idle,
  inPlace,
  ITERATE,
  jobOf,
  lineNo,
  linesOf,
  owedOf,
  postOf,
  several,
  shelfOf,
  waitingItems,
  type Desk,
  type IterateEntry,
  type IterateLine,
  type IterateTurn,
  type Iteration,
  type LinePhase,
  type Picking,
  type Post,
  type TurnKind,
  type WaitWhy,
} from './iterate.js';

/** What is due in an iteration, from its state and the few facts that are not in it. */

export interface Facts {
  /** A turn is running or queued there, a question is open, or its background work is still going. */
  busy?: Partial<Record<Post, boolean>>;
  /** The agent of that desk (or specific line post) is held for quota until then (`quotaHold` or pool probe coordination). */
  quotaUntil?: Partial<Record<Post, number>>;
  /** Pool-level quota hold preventing starting new jobs on a free worker line while the worker's pool is exhausted or being probed. */
  quotaBeginUntil?: number;
  /** Pool-level quota hold preventing opening a new picking round while the main agent's pool is exhausted or being probed. */
  quotaPickUntil?: number;
  /** One of those that do jobs is nearly down to it (`quotaNear`). */
  quotaNear?: boolean;
  /** The project's machine cannot be reached. */
  offline?: boolean;
  /** The zone of the gateway's schedules, which hours and times are in; UTC without one. */
  tz?: string;
}

export type Wait = { do: 'wait'; why: WaitWhy; role?: Desk; until?: number };

/** One active reason the iteration is currently prevented from starting new work. */
export type HoldWhy = 'ended' | 'draft' | 'paused' | 'machine' | 'budget' | 'hours' | 'quota' | 'fruitless' | 'none' | 'trouble';

export interface IterateHold {
  why: HoldWhy;
  until?: number;
  role?: Desk;
}

/** All active blocking holds on the iteration right now, so coexisting holds remain visible together. */
export function holdsOf(it: Iteration, facts: Facts, now: number): IterateHold[] {
  const holds: IterateHold[] = [];
  if (it.status === 'ended') holds.push({ why: 'ended' });
  else if (it.status === 'draft') holds.push({ why: 'draft' });
  else if (it.status === 'paused') holds.push({ why: 'paused' });
  if (facts.offline) holds.push({ why: 'machine' });
  const tz = facts.tz ?? 'UTC';
  const budget = budgetUntil(it, tz, now);
  if (budget !== undefined) holds.push({ why: 'budget', until: budget });
  const closed = closedUntil(it.settings.hours, tz, now);
  if (closed !== undefined) holds.push({ why: 'hours', until: closed });
  for (const role of DESKS) {
    const quota = facts.quotaUntil?.[role];
    if (quota !== undefined && quota > now) holds.push({ why: 'quota', role, until: quota });
  }
  const slow = slowed(it, now);
  if (slow !== undefined) holds.push({ why: 'fruitless', until: slow });
  if (it.rest && it.rest.until > now) holds.push({ why: it.rest.why, until: it.rest.until });
  return holds;
}

export type Step =
  /** Nothing to do before `until`, or before something happens. */
  | Wait
  /** Hand the agent at `role` its message, in a cleared conversation when `fresh`. Answer: `sent` or `trouble`. */
  | { do: 'send'; gen: number; role: Desk; n?: number; kind: TurnKind; fresh: boolean }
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

/** The things that go on side by side, none of which waits for another's agent. */
export interface Steps {
  /** The main topic: the draft of the direction. After that nothing is asked there, only cleared when the person says so. */
  main: Step;
  /** Of the job taken up first, or while none is under way of the next to be. */
  line: Step;
  pick: Step;
  /** With several lines: of each of the others under way, and of the next to be taken up beside those there are. */
  beside?: { lines: Array<{ n: number; step: Step }>; next: Step };
}

export function stepsOf(it: Iteration, facts: Facts, now: number): Steps {
  const all = (step: Step): Steps => ({ main: step, line: step, pick: step, ...(several(it) ? { beside: { lines: it.lines.slice(1).map(({ n }) => ({ n, step })), next: step } } : {}) });
  if (it.status === 'ended') return all({ do: 'wait', why: 'ended' });
  if (it.status === 'paused') return { ...all({ do: 'wait', why: 'paused' }), ...(it.chat === 'clear' && !facts.offline ? { main: clearStep(it, facts) } : {}) };
  if (facts.offline) return all({ do: 'wait', why: 'machine' });
  if (it.status === 'draft') return all(it.turn ? turnStep(it, it.turn, facts, now) : { do: 'wait', why: 'draft' });
  const [next, pick] = [nextJob(it, facts, now), pickStep(it, facts, now)];
  const [line = next, ...others] = it.lines.map((l) => lineStep(it, l, facts, now));
  const beside = several(it) ? { beside: { lines: others.map((step, i) => ({ n: it.lines[i + 1]!.n, step })), next } } : {};
  return { main: unseated(it) && line.do === 'wait' && pick.do === 'wait' ? seatStep(facts) : clearStep(it, facts), line, pick, ...beside };
}

/** In the order they are looked at. A job goes before the picking of others, which takes long and needs nothing of it. */
export const stepsIn = ({ main, line, pick, beside }: Steps): Step[] => [main, line, ...(beside ? [...beside.lines.map((l) => l.step), beside.next] : []), pick];

/** What to do next of them. */
export const firstOf = (steps: Steps): Step => stepsIn(steps).find((s) => s.do !== 'wait') ?? waitNow(steps);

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

/**
 * The accepted job to land next, whatever the loop is doing and whoever is at work: it needs only the copy that is the
 * gateway's own. Answer: `merged` without a `gen`, or nothing, and it is tried again.
 */
export function landingOf(it: Iteration, facts: Pick<Facts, 'offline'>): IterateEntry | undefined {
  return it.status === 'draft' || facts.offline ? undefined : shelfOf(it).find((i) => i.shelf === 'accepted');
}

/** Not before the topic was put in the project: that begins it anew by itself. */
function clearStep(it: Iteration, facts: Facts): Step {
  if (it.chat !== 'clear' || it.mainSince === undefined) return { do: 'wait', why: 'turn' };
  return facts.busy?.main ? { do: 'wait', why: 'busy', role: 'main' } : { do: 'clear' };
}

/** Jobs are not picked at once with these, and the first picking is what puts the main topic in the project. */
const unseated = (it: Iteration): boolean => it.mainSince === undefined && !it.pick && (it.settings.look ?? it.settings.hours ?? it.settings.dailyTokenBudget) !== undefined;

const seatStep = (facts: Facts): Step => (facts.busy?.main ? { do: 'wait', why: 'busy', role: 'main' } : { do: 'seat' });

function turnStep(it: Iteration, turn: IterateTurn, facts: Facts, now: number, job?: IterateEntry): Step {
  const { role } = turn;
  const owed = owedOf(it, role, job?.n)!;
  if (turn.sent) return { do: 'wait', why: 'turn', role };
  if (facts.busy?.[postOf(role, lineNo(job))]) return { do: 'wait', why: 'busy', role };
  const over = turn.kind === job?.rework && role === 'worker';
  // In place nobody worked where it did since: it goes on in the conversation it had.
  const fresh = turn.kind === 'opening' || turn.kind === 'draft' || (over && !inPlace(it));
  // The main topic is put in the project with it, the first time, which would cut off whoever is at something there.
  if (role === 'pick' && it.mainSince === undefined && facts.busy?.main) return { do: 'wait', why: 'busy', role: 'main' };
  return until(it, turn, owed, facts, now, job) ?? { do: 'send', gen: owed.gen, role, ...(job ? { n: job.n } : {}), kind: turn.kind, fresh };
}

function until(it: Iteration, turn: IterateTurn, owed: Pick<IterateLine, 'notBefore' | 'limit'>, facts: Facts, now: number, job?: IterateEntry): Step | undefined {
  const { notBefore, limit } = owed;
  if (notBefore !== undefined && notBefore > now) return { do: 'wait', why: limit?.why === 'quota' ? 'quota' : 'retry', role: turn.role, until: notBefore };
  const quota = facts.quotaUntil?.[postOf(turn.role, lineNo(job))] ?? facts.quotaUntil?.[turn.role];
  if (quota !== undefined && quota > now) return { do: 'wait', why: 'quota', role: turn.role, until: quota };
  const quiet = (it.lastSaidAt ?? -Infinity) + ITERATE.nudgeQuietMs;
  if (turn.role === 'main' && turn.kind === 'nudge' && quiet > now) return { do: 'wait', why: 'quiet', until: quiet };
  return undefined;
}

// ── The lines ──

function lineStep(it: Iteration, line: IterateLine, facts: Facts, now: number): Step {
  const job = jobOf(it, line.n);
  if (line.stopped) return { do: 'wait', why: 'stopped' };
  if (line.phase === 'prepare' || line.phase === 'merge') return copyStep(line, job, line.phase, facts, now);
  return line.turn ? turnStep(it, line.turn, facts, now, job) : { do: 'wait', why: 'turn' };
}

function copyStep({ notBefore, gen, n }: IterateLine, job: IterateEntry | undefined, phase: LinePhase & ('prepare' | 'merge'), facts: Facts, now: number): Step {
  if (notBefore !== undefined && notBefore > now) return { do: 'wait', why: 'retry', until: notBefore };
  if (!job) return { do: 'wait', why: 'turn' };
  // Only that is done in a copy an agent may still be busy in. The gateway has one of its own to merge in.
  if (phase === 'prepare' && facts.busy?.[postOf('worker', lineNo(job))]) return { do: 'wait', why: 'busy', role: 'worker' };
  return { do: phase, gen, n };
}

/** The loop takes its time after jobs that came to nothing, until then or until the person says something. */
const slowed = (it: Iteration, now: number): number | undefined => (it.slow && it.slow.until > now && (it.lastSaidAt ?? -Infinity) <= it.slow.at ? it.slow.until : undefined);

const isDoc = (f: string): boolean => docsOnly([f]);

function handOut(it: Iteration, now: number, tz: string): HandOutFacts {
  const slowUntil = slowed(it, now);
  const closed = closedUntil(it.settings.hours, tz, now);
  const budget = budgetUntil(it, tz, now);
  const behind = holdsAll(it)?.n;
  return {
    now,
    isDoc,
    ...(behind !== undefined ? { behind } : {}),
    ...(slowUntil !== undefined ? { slowUntil } : {}),
    ...(closed !== undefined ? { closedUntil: closed } : {}),
    ...(budget !== undefined ? { budgetUntil: budget } : {}),
    ...(several(it) ? { several: true } : {}),
  };
}

/** A line has nothing to do, and may: with little quota left there is one job at a time, and with too many that wait for the person none beside those there are. */
const lineFree = (it: Iteration, near: boolean): boolean => it.lines.length < (near ? 1 : linesOf(it)) && (idle(it) || waitingItems(it).length < ITERATE.shelfMax);

/** What each job on the list waits for goes by this, for the person and for the agents: the same that hands them out. `quotaUntil`: the worker's; `near`: as `Facts.quotaNear`. */
export function waitFacts(it: Iteration, now: number, quotaUntil: number | undefined, tz: string, near = false): WaitFacts {
  const { status } = it;
  return {
    ...handOut(it, now, tz),
    free: status === 'running' && lineFree(it, near),
    ...(near && !idle(it) && it.lines.length < linesOf(it) ? { near } : {}),
    paused: status === 'paused',
    draft: status === 'draft',
    over: status === 'ended',
    ...(quotaUntil !== undefined ? { quotaUntil } : {}),
  };
}

/** What a line that is free takes up: one that has to be done over before anything on the list. `alone`: nothing at all beside what is under way. */
function takenUp(it: Iteration, out: HandOutFacts): { next?: Pick<IterateEntry, 'n'>; alone?: true } {
  for (const e of it.entries) {
    // It only has to get through: it is not a new one, whatever the hours.
    if (e.shelf !== 'rework') continue;
    // A person-triggered send-back waits for daily budget rather than starting immediately.
    if (e.rework === 'back' && out.budgetUntil !== undefined && out.budgetUntil > out.now) continue;
    const can = redoBeside(e, it.entries, isDoc);
    if (can === 'yes') return { next: e };
    if (can === 'alone') return { alone: true };
  }
  return handedOut(it.entries, out);
}

/** For a line that is free. */
function nextJob(it: Iteration, facts: Facts, now: number): Step {
  if (!lineFree(it, facts.quotaNear === true)) return { do: 'wait', why: 'turn' };
  const out = handOut(it, now, facts.tz ?? 'UTC');
  const queued = it.entries.filter((e) => e.state === 'queued');
  const { next } = takenUp(it, out);
  const quota = facts.quotaBeginUntil ?? facts.quotaUntil?.worker;
  if (next && quota !== undefined && quota > now) return { do: 'wait', why: 'quota', role: 'worker', until: quota };
  if (next) return { do: 'begin', n: next.n };
  if (out.budgetUntil !== undefined && out.budgetUntil > now) return { do: 'wait', why: 'budget', until: out.budgetUntil };
  return queued.length ? heldUp(it, queued, out) : { do: 'wait', why: 'turn' };
}

/** What all that is queued waits for, in one: what the loop has them wait for, before what they have of their own. */
function heldUp(it: Iteration, queued: readonly IterateEntry[], out: HandOutFacts): Step {
  const waits = queued.map((e) => waitOf(e, it.entries, { ...out, free: true, paused: false }));
  if (waits.some((w) => w?.why === 'budget')) return { do: 'wait', why: 'budget', until: out.budgetUntil! };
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
function isShort(it: Iteration, facts: Facts, now: number): boolean {
  if (count(it, 'queued') <= lowStock(linesOf(it))) return true;
  if (!hasRoom(it) || !lineFree(it, facts.quotaNear === true)) return false;
  // Others would only wait for the person as well.
  if (holdsAll(it)) return false;
  const { next, alone } = takenUp(it, { now, isDoc, several: several(it) });
  return !next && !alone;
}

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
  const budget = budgetUntil(it, tz, now);
  if (budget !== undefined) return { do: 'wait', why: 'budget', until: budget };
  if (facts.quotaPickUntil !== undefined && facts.quotaPickUntil > now) return { do: 'wait', why: 'quota', role: 'pick', until: facts.quotaPickUntil };
  const looking = lookingOf(it, tz, now);
  const rough = it.entries.filter((e) => e.state === 'rough');
  // What was put on the list since jobs were last picked. One that was left as it was then waits until more are wanted, or the person says something.
  const atOnce = looking.at !== undefined || rough.some((e) => e.n > it.round.items && e.pickedIn === undefined);
  // It is written out whether or not more may be looked for.
  const from = pickFrom(it, facts, looking, rough, atOnce, now);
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

function pickFrom(it: Iteration, facts: Facts, looking: Looking, rough: readonly IterateEntry[], atOnce: boolean, now: number): number | undefined {
  if (atOnce || (isShort(it, facts, now) && (looking.room !== 0 || rough.length > 0))) return now;
  return rough.length > 0 ? heard(it, it.round.at) : undefined;
}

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

/** Whether an agent's quota is so near the floor that two would soon be there together. */
export const quotaNear = (pools: readonly QuotaPool[], floor: number): boolean => floor > 0 && pools.some((p) => p.active !== false && p.remaining * 100 <= floor + ITERATE.quotaNear);

/** Until when a role waits for its agent's quota: undefined when every pool it spends from has more than `floor` percent left. */
export function quotaHold(pools: readonly QuotaPool[], floor: number, now: number): number | undefined {
  // Only a turn reads a quota again, so an old reading that names no reset must not hold the turn that would.
  const known = (p: QuotaPool): boolean => p.resetsAt !== undefined || p.readAt === undefined || now - p.readAt < ITERATE.quotaRecheckMs;
  const spent = pools.filter((p) => p.active !== false && p.remaining * 100 < floor && known(p));
  if (floor <= 0 || spent.length === 0) return undefined;
  return Math.max(...spent.map((p) => (p.resetsAt !== undefined && p.resetsAt > now ? p.resetsAt : now + ITERATE.quotaRecheckMs)));
}

/** Known future reset time for an exhausted active pool when the reading is fresh and unambiguous. */
export function quotaResetAt(pools: readonly QuotaPool[], now: number): number | undefined {
  const accounts = new Set(pools.map((p) => p.accountKey ?? p.account).filter((a): a is string => Boolean(a)));
  if (accounts.size > 1) return undefined;
  const resets = pools
    .filter((p) => p.active !== false && p.remaining <= 0 && (p.readAt === undefined || now - p.readAt < ITERATE.quotaRecheckMs))
    .map((p) => p.resetsAt)
    .filter((t): t is number => t !== undefined && t > now);
  return resets.length > 0 ? Math.max(...resets) : undefined;
}

/** Coordination pool key for an agent: scoped to `agentId`, plus account when readings identify a single account. */
export function quotaPoolKey(agentId: string, pools: readonly QuotaPool[]): string {
  const accounts = new Set(pools.map((p) => p.accountKey ?? p.account).filter((a): a is string => Boolean(a)));
  if (accounts.size === 1) return `${agentId}\0${[...accounts][0]!}`;
  return agentId;
}
