import { jobOf, owedOf, phaseOf, shelfOf, type IterateEntry, type Iteration } from './iterate.js';
import type { OlderIteration } from './iterate-older.js';

/**
 * A state as version 2 had it (iterate-older.ts): the job under way as `item` beside the `shelf`, and one
 * phase and one turn for whoever is at work. That is what most tests ask about, and how a file from
 * before is made.
 */
export function asVersion2(it: Iteration): OlderIteration {
  const { v: _v, phase: _phase, turn: _turn, fails: _fails, notBefore: _notBefore, lines: _lines, entries: _entries, gen: _gen, gens: _gens, pick: _pick, ...rest } = it;
  const job = jobOf(it);
  return {
    ...rest,
    v: 2,
    phase: phaseOf(it),
    ...owedPart(it),
    ...(job ? { item: itemOf(job) } : {}),
    shelf: shelfOf(it).map(itemOf),
  };
}

function owedPart(it: Iteration): Pick<OlderIteration, 'turn' | 'fails' | 'notBefore' | 'gen'> {
  const { turn, fails, notBefore, gen } = owedOf(it);
  return { gen, fails, ...(turn ? { turn } : {}), ...(notBefore !== undefined ? { notBefore } : {}) };
}

function itemOf({ state: _state, source: _source, at: _at, ...item }: IterateEntry): OlderIteration['shelf'][number] {
  return item as OlderIteration['shelf'][number];
}
