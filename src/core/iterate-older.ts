import type { ConversationAddress } from '../types.js';
import { STATE_VERSION, type IterateEntry, type IterateItem, type Iteration, type Phase, type Role } from './iterate.js';

/**
 * The state as versions 1 and 2 have it, and what becomes of it: the one job under way stands beside those
 * that wait, and the loop has one phase for it and the main agent together. Whatever is due in it is due in
 * the state it is made into.
 */

type OlderItem = IterateItem & Required<Pick<IterateItem, 'what' | 'evidence' | 'done' | 'verify' | 'startedAt'>>;

export interface OlderIteration extends Omit<Iteration, 'v' | 'topics' | 'phase' | 'pick' | 'gens' | 'lines' | 'entries'> {
  v: 1 | 2;
  /** Before each job had topics of its own there were two for all of them, beside the main one. */
  topics: Partial<Record<Role, ConversationAddress>>;
  phase: Phase;
  item?: OlderItem;
  shelf: OlderItem[];
}

export function fromOlder(was: OlderIteration): Iteration {
  const { v: _v, topics, phase, item, shelf, turn, fails, notBefore, gen, ...rest } = withOwnTopics(was);
  const owed = { gen, fails, ...(turn ? { turn } : {}), ...(notBefore !== undefined ? { notBefore } : {}) };
  // No gateway wrote a job without a phase of its own, or the reverse. Read all the same, either goes on from its start.
  const onLine = phase !== 'choose' && phase !== 'wrap' && phase !== 'rest';
  const none = { gen: 0, fails: 0 };
  const picks = !onLine && phase === 'choose' && (was.status === 'running' || was.status === 'paused');
  const main = { phase: onLine ? ('rest' as const) : phase, lines: [], ...(picks ? { ...none, pick: owed } : owed) };
  return {
    ...rest,
    v: STATE_VERSION,
    gens: gen,
    topics: topics.main ? { main: topics.main } : {},
    ...(item ? { ...none, lines: [{ n: item.n, phase: onLine ? phase : 'prepare', ...owed }] } : main),
    entries: [...shelf.map((i) => entryOf(i, 'waiting')), ...(item ? [entryOf(item, 'doing')] : [])],
  };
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

function stepsSoFar(it: OlderIteration, phase: Phase, item: OlderItem): NonNullable<IterateItem['steps']> {
  if (phase !== 'check' && phase !== 'merge') return [{ what: 'work', at: item.startedAt }];
  const asked = it.turn?.at !== undefined ? { at: it.turn.at } : {};
  return [{ what: 'work', end: it.updatedAt }, { what: 'check', ...asked, ...(phase === 'merge' ? { end: it.updatedAt } : {}) }];
}
