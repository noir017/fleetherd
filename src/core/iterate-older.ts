import type { ConversationAddress } from '../types.js';
import { titleOf } from './iterate-text.js';
import { addUp, NO_TURNS, type Tally } from './iterate-usage.js';
import { ITERATE, STATE_VERSION, type HandIn, type IterateEntry, type IterateItem, type IterateTurn, type Iteration, type MergedProject, type Owed, type PauseWhy, type Phase, type Role } from './iterate.js';

/**
 * The state as the versions before have it, and what becomes of it.
 *
 * Versions 3 and 4 are this one without what came later: 3 has no reason to pause for a command that failed, and
 * neither has a project whose jobs are done in place. In versions 1 and 2 the loop did one thing
 * at a time: the main agent picked one job in its only topic, was told how it came out and wrote its page, and began
 * again. A job goes on from where it is. Nothing of the main agent's part does: what it had handed in is on the list,
 * and whatever else it was at is done over by the first picking, in a topic of its own. A clearing of its conversation
 * goes through without the page it was to write first, which has a copy as it is.
 */

export type LastIteration =
  | (Omit<Iteration, 'v'> & { v: 5 | 6 })
  | (Omit<Iteration, 'v' | 'project'> & { v: 3 | 4; project: MergedProject });
export const fromLast = (was: LastIteration): Iteration => ({ ...was, v: STATE_VERSION });

type OlderItem = IterateItem & Required<Pick<IterateItem, 'what' | 'evidence' | 'done' | 'verify' | 'startedAt'>>;
type OlderNext = Pick<Extract<HandIn, { kind: 'next' }>, 'kind' | 'what' | 'evidence' | 'done' | 'verify'>;

export interface OlderTurn extends Omit<IterateTurn, 'role' | 'kind' | 'took' | 'wrong'> {
  role: Role;
  kind: IterateTurn['kind'] | 'result';
}

export interface OlderIteration
  extends Omit<Iteration, 'v' | 'pause' | 'project' | 'topics' | 'pick' | 'gens' | 'lines' | 'entries' | 'turn' | 'round' | 'rest' | 'slow' | 'pageSeen' | 'oldPage' | 'mainSince' | 'chat' | 'gone' | 'fresh'> {
  v: 1 | 2;
  project: MergedProject;
  pause?: { why: Exclude<PauseWhy, 'after' | 'quota'>; note?: string; at: number };
  /** The main agent's conversation is being cleared: `page`, once it has brought its page up to date; `open` and sent, it was, and had been told how things stand. */
  clear?: { state: 'page' | 'open'; sent: boolean; note?: string };
  /** Before each job had topics of its own there were two for all of them, beside the main one. */
  topics: Partial<Record<Role, ConversationAddress>>;
  phase: Phase | 'wrap';
  turn?: OlderTurn;
  round: { n: number; at: number; result?: OlderNext | { kind: 'none'; looked: string } | { kind: 'ask' }; paged?: number; spent?: Tally };
  rest?: { until: number; why: 'none' | 'trouble' | 'fruitless' | 'quiet'; at: number; full?: true };
  told?: string;
  pageSeen?: string;
  gone?: Array<{ role: 'worker' | 'reviewer'; at: ConversationAddress; n?: number }>;
  fresh?: Role[];
  item?: OlderItem;
  shelf: OlderItem[];
}

export function fromOlder(was: OlderIteration): Iteration {
  const { v: _v, topics, phase, item, shelf, turn, fails, notBefore, gen, round, rest, told: _told, clear, pageSeen, ...kept } = withOwnTopics(was);
  // No gateway wrote a job without a phase of its own, or the reverse. Read all the same, either goes on from its start.
  const onLine = phase !== 'choose' && phase !== 'wrap' && phase !== 'rest';
  const owed: Owed = { gen, fails, ...(turn && turn.kind !== 'result' ? { turn: { ...turn, kind: turn.kind } } : {}), ...(notBefore !== undefined ? { notBefore } : {}) };
  const it: Iteration = {
    ...kept,
    v: STATE_VERSION,
    gens: gen,
    topics: topics.main ? { main: topics.main } : {},
    // Each round began with clearing the main agent's conversation, and told it to do what it no longer does there.
    ...(was.status === 'draft' ? owed : { gen: 0, fails: 0, mainSince: round.at, chat: clear && !(clear.state === 'open' && clear.sent) ? 'clear' : 'brief' }),
    round: { n: round.n, at: round.at, items: kept.items },
    lines: item ? [{ n: item.n, phase: onLine ? phase : 'prepare', ...owed }] : [],
    entries: [...shelf.map((i) => entryOf(i, 'waiting')), ...(item ? [entryOf(item, 'doing')] : [])],
    ...restOf(rest),
    ...(pageSeen !== undefined ? { pageSeen: { main: pageSeen } } : {}),
    // Whatever is on it is still for the main agent of then, the jobs it had copied out by hand among it.
    oldPage: 'here',
  };
  picked(it, round);
  return it;
}

function restOf(rest: OlderIteration['rest']): Pick<Iteration, 'rest' | 'slow'> {
  if (!rest || rest.why === 'quiet') return {};
  const { until, why, at } = rest;
  return why === 'fruitless' ? { slow: { until, at } } : { rest: { until, why, at } };
}

/** What the main agent had handed in when its turn was not over yet, and what that had taken so far. */
function picked(it: Iteration, { result, spent, at }: OlderIteration['round']): void {
  if (result?.kind === 'next') {
    const { kind: _kind, ...job } = result;
    it.entries.push({ n: ++it.items, title: titleOf(job.what), state: 'queued', source: 'main', at, ...job, picked: spent ?? NO_TURNS, checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 });
    return;
  }
  if (result?.kind === 'none') {
    it.rest = { until: at + ITERATE.noneMs[Math.min(it.nones, ITERATE.noneMs.length - 1)]!, why: 'none', at };
    it.nones += 1;
  }
  if (spent && it.spent) it.spent = { ...it.spent, other: addUp([it.spent.other, spent]) };
}

/** All of them were picked by the main agent. One that was taken up again has only its first step to tell when that was. */
function entryOf(item: OlderItem, state: IterateEntry['state']): IterateEntry {
  return { ...item, state, source: 'main', at: Math.min(item.startedAt, item.steps?.[0]?.at ?? item.startedAt) };
}

/**
 * One from before each job had topics of its own: the job under way goes on in the two there were, which
 * go with it. With none under way they go now.
 */
function withOwnTopics(was: OlderIteration): OlderIteration {
  const { main, worker, reviewer } = was.topics;
  if (!worker && !reviewer && (!was.item || was.item.topics)) return was;
  const it = structuredClone(was);
  it.topics = main ? { main } : {};
  const { item } = it;
  if (!item || item.topics) {
    // What hangs under the other goes first.
    it.gone = [...(it.gone ?? []), ...(reviewer ? [{ role: 'reviewer' as const, at: reviewer }] : []), ...(worker ? [{ role: 'worker' as const, at: worker }] : [])];
    return it;
  }
  item.topics = { ...(worker ? { worker } : {}), ...(reviewer ? { reviewer } : {}) };
  if (worker || reviewer) item.fixed = true;
  item.steps = stepsSoFar(it, it.phase, item);
  return it;
}

function stepsSoFar(it: OlderIteration, phase: OlderIteration['phase'], item: OlderItem): NonNullable<IterateItem['steps']> {
  if (phase !== 'check' && phase !== 'merge') return [{ what: 'work', at: item.startedAt }];
  const asked = it.turn?.at !== undefined ? { at: it.turn.at } : {};
  return [{ what: 'work', end: it.updatedAt }, { what: 'check', ...asked, ...(phase === 'merge' ? { end: it.updatedAt } : {}) }];
}
