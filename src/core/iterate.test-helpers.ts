import { jobOf, phaseOf, shelfOf, type IterateEntry, type Iteration, type Owed } from './iterate.js';
import type { OlderIteration, OlderTurn } from './iterate-older.js';

/**
 * A state as version 2 had it (iterate-older.ts): the job under way as `item` beside the `shelf`, and one
 * phase and one turn for whoever is at work: of the job, or else of the picking, which was the main agent's own.
 * That is what most tests ask about, and how a file from before is made. What only this version has is not in it.
 */
export function asVersion2(it: Iteration): OlderIteration {
  const { v: _v, turn: _turn, fails: _fails, notBefore: _notBefore, limit: _limit, lines: _lines, entries: _entries, gen: _gen, gens: _gens, pick: _pick, rest, slow, pageSeen, oldPage: _old, mainSince: _since, chat: _chat, gone, fresh, round, pause, ...kept } = it;
  const job = jobOf(it);
  const jobsOnly = gone?.flatMap(({ role, ...g }) => (role === 'pick' ? [] : [{ role, ...g }]));
  const three = fresh?.flatMap((r) => (r === 'main' || r === 'worker' || r === 'reviewer' ? [r] : []));
  return {
    ...(kept as typeof kept & Pick<OlderIteration, 'project'>),
    ...(pause ? { pause: pause as OlderIteration['pause'] } : {}),
    v: 2,
    round: { n: round.n, at: round.at },
    phase: phaseOf(it),
    ...owedPart(it.lines[0] ?? it.pick ?? it),
    ...(slow ? { rest: { ...slow, why: 'fruitless' } } : rest ? { rest } : {}),
    ...(pageSeen?.main !== undefined ? { pageSeen: pageSeen.main } : {}),
    ...(jobsOnly?.length ? { gone: jobsOnly } : {}),
    ...(three?.length ? { fresh: three } : {}),
    ...(job ? { item: itemOf(job) } : {}),
    shelf: shelfOf(it).map(itemOf),
  };
}

function owedPart({ turn, fails, notBefore, gen }: Owed): Pick<OlderIteration, 'turn' | 'fails' | 'notBefore' | 'gen'> {
  return { gen, fails, ...(turn ? { turn: turnOf(turn) } : {}), ...(notBefore !== undefined ? { notBefore } : {}) };
}

function turnOf({ took: _took, wrong: _wrong, role, ...turn }: NonNullable<Owed['turn']>): OlderTurn {
  return { ...turn, role: role === 'pick' ? 'main' : role };
}

function itemOf({ state: _state, source: _source, at: _at, pickedIn: _pickedIn, touches: _touches, words: _words, ...item }: IterateEntry): OlderIteration['shelf'][number] {
  return item as OlderIteration['shelf'][number];
}
