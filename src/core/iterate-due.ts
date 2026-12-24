import type { QuotaPool } from '../types.js';
import {
  ITERATE,
  jobOf,
  owedOf,
  phaseOf,
  shelfOf,
  turnOf,
  type IterateEntry,
  type IterateTurn,
  type Iteration,
  type Role,
  type TurnKind,
  type WaitWhy,
} from './iterate.js';

/** What is due in an iteration, from its state and the few facts that are not in it. */

export interface Facts {
  /** A turn is running or queued there, a question is open, or its background work is still going. */
  busy?: Partial<Record<Role, boolean>>;
  /** The role's agent is under the quota floor until then (`quotaHold`). */
  quotaUntil?: Partial<Record<Role, number>>;
  /** The project's machine cannot be reached. */
  offline?: boolean;
}

export type Step =
  /** Nothing to do before `until`, or before something happens. */
  | { do: 'wait'; why: WaitWhy; role?: Role; until?: number }
  /** Hand `role` its message, in a cleared conversation when `fresh`. Answer: `sent` (with `clear` when it says so) or `trouble`. */
  | { do: 'send'; gen: number; role: Role; kind: MessageKind; fresh: boolean; clear?: true }
  /** Answer: `prepared` or `trouble`. */
  | { do: 'prepare'; gen: number; n: number }
  /** Answer: `merged` or `trouble`. */
  | { do: 'merge'; gen: number; n: number }
  /** Answer: `next`. */
  | { do: 'next'; gen: number };

/** What a message is: a turn's kind, or one of the two that clear the main agent out of order. */
export type MessageKind = TurnKind | 'busy' | 'beforeClear';

export function stepOf(it: Iteration, facts: Facts, now: number): Step {
  if (it.status === 'paused' || it.status === 'ended') return { do: 'wait', why: it.status };
  if (facts.offline) return { do: 'wait', why: 'machine' };
  if (it.status === 'draft') return it.turn ? turnStep(it, it.turn, facts, now) : { do: 'wait', why: 'draft' };
  if (it.clear && !it.clear.sent && !facts.busy?.main) {
    const kind = it.clear.state === 'page' ? 'beforeClear' : 'busy';
    return { do: 'send', gen: owedOf(it).gen, role: 'main', kind, fresh: kind === 'busy', clear: true };
  }
  const phase = phaseOf(it);
  if (phase === 'rest') return restStep(it, facts, now);
  if (phase === 'prepare' || phase === 'merge') return copyStep(it, phase, facts, now);
  const turn = turnOf(it);
  return turn ? turnStep(it, turn, facts, now) : { do: 'wait', why: 'turn' };
}

/**
 * The accepted job to land next, whatever the loop is doing: it needs only the gateway's own copy.
 * Answer: `merged` without a `gen`, or nothing, and it is tried again.
 */
export function landingOf(it: Iteration, facts: Facts): IterateEntry | undefined {
  if (it.status === 'draft' || facts.offline || facts.busy?.main) return undefined;
  return shelfOf(it).find((i) => i.shelf === 'accepted');
}

function turnStep(it: Iteration, turn: IterateTurn, facts: Facts, now: number): Step {
  const { role } = turn;
  if (turn.sent || (role === 'main' && it.clear)) return { do: 'wait', why: 'turn', role };
  if (facts.busy?.[role]) return { do: 'wait', why: 'busy', role };
  const wait = until(it, turn, facts, now);
  if (wait) return wait;
  const rework = jobOf(it)?.rework;
  const fresh = turn.kind === 'opening' || turn.kind === 'draft' || (rework !== undefined && turn.kind === rework);
  return { do: 'send', gen: owedOf(it).gen, role, kind: turn.kind, fresh };
}

function until(it: Iteration, turn: IterateTurn, facts: Facts, now: number): Step | undefined {
  const { notBefore } = owedOf(it);
  if (notBefore !== undefined && notBefore > now) return { do: 'wait', why: 'retry', role: turn.role, until: notBefore };
  const quota = facts.quotaUntil?.[turn.role];
  if (quota !== undefined && quota > now) return { do: 'wait', why: 'quota', role: turn.role, until: quota };
  const quiet = (it.lastSaidAt ?? -Infinity) + ITERATE.nudgeQuietMs;
  if (turn.role === 'main' && turn.kind === 'nudge' && quiet > now) return { do: 'wait', why: 'quiet', until: quiet };
  return undefined;
}

function copyStep(it: Iteration, phase: 'prepare' | 'merge', facts: Facts, now: number): Step {
  const { notBefore, gen } = owedOf(it);
  if (notBefore !== undefined && notBefore > now) return { do: 'wait', why: 'retry', until: notBefore };
  const job = jobOf(it);
  if (!job) return { do: 'wait', why: 'turn' };
  // Each works in a copy an agent may still be busy in: the worker's, or the one the main agent reads.
  const role = phase === 'prepare' ? 'worker' : 'main';
  if (facts.busy?.[role]) return { do: 'wait', why: 'busy', role };
  return { do: phase, gen, n: job.n };
}

function restStep(it: Iteration, facts: Facts, now: number): Step {
  if (facts.busy?.main || it.clear) return { do: 'wait', why: 'busy', role: 'main' };
  const rest = it.rest;
  const spoke = it.lastSaidAt ?? -Infinity;
  // Anything the person says ends a wait for something to turn up, or for things to go better: it may be just that.
  if (rest && rest.until > now && !((rest.why === 'none' || rest.why === 'fruitless') && spoke > rest.at)) return { do: 'wait', why: rest.why, until: rest.until };
  const quiet = spoke >= it.round.at ? spoke + ITERATE.quietMs : 0;
  if (quiet > now && !rest?.full) return { do: 'wait', why: 'quiet', until: quiet };
  return { do: 'next', gen: it.gen };
}

/** Until when a role waits for its agent's quota: undefined when every pool it spends from has more than `floor` percent left. */
export function quotaHold(pools: readonly QuotaPool[], floor: number, now: number): number | undefined {
  // Only a turn reads a quota again, so an old reading that names no reset must not hold the turn that would.
  const known = (p: QuotaPool): boolean => p.resetsAt !== undefined || p.readAt === undefined || now - p.readAt < ITERATE.quotaRecheckMs;
  const spent = pools.filter((p) => p.active !== false && p.remaining * 100 < floor && known(p));
  if (floor <= 0 || spent.length === 0) return undefined;
  return Math.max(...spent.map((p) => (p.resetsAt !== undefined && p.resetsAt > now ? p.resetsAt : now + ITERATE.quotaRecheckMs)));
}
