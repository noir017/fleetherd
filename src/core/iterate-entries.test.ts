import { describe, expect, it } from 'vitest';
import { addEntry, addNotes, asSeen, bringEntry, CANDIDATES, crossEntry, fillEntry, moveEntry, tellList, type Draft } from './iterate-entries.js';
import { inOrder, nextUp } from './iterate-list.js';
import { endPicking, openPicking } from './iterate-picking.js';
import { newIteration, turnFor, type IterateEntry } from './iterate.js';

const NOW = Date.UTC(2026, 0, 5, 10);
const JOB = { what: 'Say why a run was skipped\nin the list', evidence: 'e', done: 'd', verify: 'v' };

function draft(): Draft {
  const it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/i', platform: 'web', direction: 'd' }, NOW);
  return { it, records: [], dropped: [], now: NOW };
}
const lined = <T extends { state: string }>(entries: readonly T[]): T[] => entries.filter((e) => e.state === 'queued' || e.state === 'rough');
/** The jobs lined up, as the page shows them. */
const seen = (d: Draft): number[] => lined(asSeen(d.it.entries, d.now)).map((e) => e.n);
const person = (d: Draft, words: string): IterateEntry => addEntry(d, { source: 'person', words });
const main = (d: Draft): IterateEntry => addEntry(d, { source: 'main', job: JOB, pickedIn: 't9' });
/** As `reduce` has it for one that a line takes up. */
const begin = (d: Draft, n: number, state: 'doing' | 'waiting' = 'doing'): void => {
  const entry = d.it.entries.find((e) => e.n === n)!;
  entry.state = state;
  d.it.entries = [...d.it.entries.filter((e) => e !== entry), entry];
};

describe('one more on the list', () => {
  it('is rough with the words it came in, and queued once it is written out, under one number', () => {
    const d = draft();
    const e = person(d, 'The list jumps\nwhen a job is done');
    expect(e).toEqual({ n: 1, title: 'The list jumps', state: 'rough', source: 'person', at: NOW, words: 'The list jumps\nwhen a job is done', checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 });
    expect(fillEntry(d, 1, { ...JOB, touches: ['src/a.ts'] }, 't5')).toBe(true);
    expect(d.it.entries).toMatchObject([{ n: 1, title: 'Say why a run was skipped', state: 'queued', source: 'person', words: 'The list jumps\nwhen a job is done', ...JOB, touches: ['src/a.ts'], pickedIn: 't5' }]);
    // Written out already, or not there.
    expect([fillEntry(d, 1, JOB), fillEntry(d, 7, JOB)]).toEqual([false, false]);
  });

  it('is queued at once when it is whole, and nobody has begun it: it has no card yet', () => {
    const d = draft();
    expect(main(d)).toMatchObject({ n: 1, title: 'Say why a run was skipped', state: 'queued', source: 'main', ...JOB, pickedIn: 't9' });
    expect(d.it.entries[0]!.steps).toBeUndefined();
    expect(d.it.items).toBe(1);
  });
});

describe('what a scheduled task brings', () => {
  const MIN = 60_000;
  const bring = (d: Draft, text: string, minutes = 0, task = 'a1b2c3'): void => bringEntry(d, { task, name: 'Nightly check', at: NOW + minutes * MIN, text });
  const listed = (d: Draft): Array<[number, string | undefined, number]> => d.it.entries.map((e) => [e.n, e.words, (e.at - NOW) / MIN]);
  /** A picking whose message has the list as it is now. */
  const told = (d: Draft): void => {
    openPicking(d);
    tellList(d);
  };

  it('is to be written out, under the name of the task, with its words, its time and which task it was', () => {
    const d = draft();
    bring(d, 'ERROR in the parser\n3 times', 2);
    expect(d.it.entries).toEqual([{ n: 1, title: 'Nightly check', state: 'rough', source: 'schedule', task: 'a1b2c3', at: NOW + 2 * MIN, words: 'ERROR in the parser\n3 times', checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 }]);
  });

  it('takes the place of what the same task brought before, as long as nobody has done anything about that', () => {
    const d = draft();
    bring(d, 'one');
    bring(d, 'other', 0, 'ffffff');
    bring(d, 'two', 5);
    expect(listed(d)).toEqual([[1, 'two', 5], [2, 'other', 0]]);
  });

  it('comes under a new number once jobs were picked that left the one before as it was: that is what has it looked at', () => {
    const d = draft();
    bring(d, 'one');
    d.it.round = { n: 1, at: NOW, items: 1 };
    bring(d, 'one', 5);
    // The same again is no news to anybody.
    expect(listed(d)).toEqual([[1, 'one', 5]]);
    bring(d, 'two', 10);
    expect(listed(d)).toEqual([[2, 'two', 10]]);
  });

  it('leaves alone what is written out, begun, or put in its place by the person', () => {
    for (const touch of [(d: Draft) => void fillEntry(d, 1, JOB), (d: Draft) => begin(d, 1), (d: Draft) => begin(d, 1, 'waiting'), (d: Draft) => void moveEntry(d, 1, 'first')]) {
      const d = draft();
      bring(d, 'one');
      touch(d);
      bring(d, 'two', 5);
      expect(d.it.entries.map((e) => [e.n, e.words]).sort()).toEqual([[1, 'one'], [2, 'two']]);
      bring(d, 'three', 10);
      expect(d.it.entries.map((e) => [e.n, e.words]).sort()).toEqual([[1, 'one'], [2, 'three']]);
    }
  });

  it('leaves alone what whoever picks has before them, from the moment their message is put together', () => {
    const d = draft();
    bring(d, 'one');
    told(d);
    // It is on its way to them.
    expect(d.it.pick!.turn!.sent).toBe(false);
    bring(d, 'two', 5);
    expect(listed(d)).toEqual([[1, 'one', 0], [2, 'two', 5]]);
    // Nobody was told of that one.
    bring(d, 'three', 10);
    expect(listed(d)).toEqual([[1, 'one', 0], [2, 'three', 10]]);
    // Reminded, they still have the first before them.
    d.it.pick!.turn = turnFor('pick', 'nudge');
    bring(d, 'four', 15);
    expect(listed(d)).toEqual([[1, 'one', 0], [2, 'four', 15]]);
  });

  it('is not one more when it says the same again, whoever has it before them', () => {
    const d = draft();
    bring(d, 'one');
    told(d);
    for (const minutes of [5, 10]) bring(d, 'one', minutes);
    expect(listed(d)).toEqual([[1, 'one', 10]]);
    // What came in between is over with that.
    bring(d, 'two', 15);
    bring(d, 'one', 20);
    expect(listed(d)).toEqual([[1, 'one', 20]]);
    // Nor when the person has put it in its place, which it keeps.
    moveEntry(d, 1, 'first');
    bring(d, 'one', 25);
    expect(d.it.entries).toMatchObject([{ n: 1, words: 'one', placed: true, at: NOW + 25 * MIN }]);
  });

  it('is only the latest again as soon as nobody reads the one before: the picking is over, or a new message is put together', () => {
    const d = draft();
    bring(d, 'one');
    told(d);
    bring(d, 'two', 5);
    bring(d, 'other', 5, 'ffffff');
    endPicking(d, 'done');
    expect(listed(d)).toEqual([[2, 'two', 5], [3, 'other', 5]]);
    // The next one was called for, and it takes a while until its copy is ready.
    openPicking(d);
    bring(d, 'three', 10);
    expect(listed(d)).toEqual([[3, 'other', 5], [4, 'three', 10]]);
    tellList(d);
    bring(d, 'four', 15);
    expect(listed(d)).toEqual([[3, 'other', 5], [4, 'three', 10], [5, 'four', 15]]);
    // That message did not get through, and is put together anew.
    tellList(d);
    expect(listed(d)).toEqual([[3, 'other', 5], [5, 'four', 15]]);
  });

  it('is the latest even when the clock was put back meanwhile', () => {
    const d = draft();
    bring(d, 'one', 10);
    told(d);
    bring(d, 'two', 5);
    endPicking(d, 'done');
    expect(d.it.entries.map((e) => e.words)).toEqual(['two']);
  });
});

describe('crossing one off', () => {
  it('says of a result what it was, not only which task it came from: the next one is not ruled out with it', () => {
    const crossed = (words: string): string | undefined => {
      const d = draft();
      bringEntry(d, { task: 'a1b2c3', name: 'Nightly check', at: NOW, text: words });
      crossEntry(d, 1, undefined);
      return d.records[0]?.title;
    };
    expect(crossed('[this run did not succeed: exit 1]\n[12 bytes before this were left out]\n\n2 errors in a.ts\nmore')).toBe('Nightly check: 2 errors in a.ts');
    expect(crossed('[all fine]')).toBe('Nightly check: [all fine]');
  });

  it('leaves it on record as not to be done, with why and what it was, and only while nobody has begun it', () => {
    const d = draft();
    person(d, 'Dark mode\nfor the night');
    main(d);
    main(d);
    begin(d, 3);
    expect([crossEntry(d, 1, 'the system does it'), crossEntry(d, 2, undefined), crossEntry(d, 3, 'x'), crossEntry(d, 9, 'x')]).toEqual([true, true, false, false]);
    expect(d.it.entries.map((e) => e.n)).toEqual([3]);
    expect(d.records).toEqual([
      { key: '1', at: NOW, outcome: 'declined', title: 'Dark mode', note: 'the system does it', words: 'Dark mode\nfor the night' },
      { key: '2', at: NOW, outcome: 'declined', title: 'Say why a run was skipped', asked: JOB, topics: { pick: 't9' } },
    ]);
    // Only the log has them: whoever picks is told their titles from there, and what was done is not pushed out by them.
    expect(d.it.recent).toEqual([]);
  });
});

describe('putting one elsewhere', () => {
  it('counts from the order the person sees, in which theirs come before what was picked', () => {
    const d = draft();
    main(d);
    main(d);
    person(d, 'a');
    person(d, 'b');
    expect(seen(d)).toEqual([3, 4, 1, 2]);
    expect(moveEntry(d, 4, { before: 3 })).toBe(true);
    expect(seen(d)).toEqual([4, 3, 1, 2]);
    expect(moveEntry(d, 2, 'first')).toBe(true);
    expect(seen(d)).toEqual([2, 4, 3, 1]);
    expect(moveEntry(d, 4, 'last')).toBe(true);
    expect(seen(d)).toEqual([2, 3, 1, 4]);
    expect(d.it.entries.filter((e) => e.placed).map((e) => e.n).sort()).toEqual([2, 4]);
  });

  it('is not done when it or its place is not there, or is begun', () => {
    const d = draft();
    for (let i = 0; i < 3; i++) main(d);
    begin(d, 3);
    const was = structuredClone(d.it.entries);
    expect([moveEntry(d, 9, 'first'), moveEntry(d, 1, { before: 9 }), moveEntry(d, 3, 'first'), moveEntry(d, 1, { before: 3 }), moveEntry(d, 1, { before: 1 })]).toEqual([false, false, false, false, false]);
    expect(d.it.entries).toEqual(was);
  });

  it('leaves those that are begun in the order they were, which is that of what waits for the person', () => {
    const d = draft();
    main(d);
    person(d, 'a');
    main(d);
    main(d);
    for (const n of [1, 2]) begin(d, n, 'waiting');
    moveEntry(d, 4, { before: 3 });
    expect(d.it.entries.map((e) => e.n)).toEqual([4, 3, 1, 2]);
    expect(asSeen(d.it.entries, NOW).map((e) => e.n)).toEqual([4, 3, 1, 2]);
    // Moved to the front, it is the next one, whoever's the finished ones are.
    person(d, 'b');
    expect(seen(d)).toEqual([4, 5, 3]);
    moveEntry(d, 3, 'first');
    expect(nextUp(d.it.entries, { now: NOW, isDoc: () => false })?.n).toBe(3);
  });

  it('puts it where it was let go, whatever was added, begun and moved before', () => {
    let seed = 7;
    const random = (below: number): number => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % below;
    const d = draft();
    for (let i = 0; i < 600; i++) {
      const before = seen(d);
      const what = random(6);
      if (what === 0 || before.length < 3) (random(2) ? main : (x: Draft) => person(x, `w${i}`))(d);
      else if (what === 1) begin(d, before[0]!, random(2) ? 'doing' : 'waiting');
      else if (what === 2 && random(2)) addNotes(d, [`note ${i}`]);
      else {
        const item = before[random(before.length)]!;
        const rest = before.filter((n) => n !== item);
        const at = random(rest.length + 1);
        expect(moveEntry(d, item, rest[at] === undefined ? 'last' : { before: rest[at]! })).toBe(true);
        expect(seen(d), `step ${i}`).toEqual([...rest.slice(0, at), item, ...rest.slice(at)]);
      }
      // What hands them out goes by the whole list.
      expect(lined(inOrder(d.it.entries, NOW)).map((e) => e.n), `step ${i}`).toEqual(seen(d));
    }
  });
});

describe('the small things a check came across', () => {
  it('are candidates, each once: not again in another case or with a full stop, nor what is on the list in other words', () => {
    const d = draft();
    person(d, 'The footer is cut off.');
    addNotes(d, ['A label is grey\nfound with job 4', 'a  label is GREY.\nfound with job 5', 'the footer is cut off\nfound with job 5', 'Another one\nfound with job 5']);
    expect(d.it.entries.map((e) => [e.n, e.state, e.source, e.title, e.words])).toEqual([
      [1, 'rough', 'person', 'The footer is cut off.', 'The footer is cut off.'],
      [2, 'candidate', 'check', 'A label is grey', 'A label is grey\nfound with job 4'],
      [3, 'candidate', 'check', 'Another one', 'Another one\nfound with job 5'],
    ]);
  });

  it('are told apart by all of a long line, and not by the beginning that is its title', () => {
    const d = draft();
    const long = 'On the settings page of an iteration, at the width of a phone, the label of the second box';
    addNotes(d, [`${long} is cut off\nfrom 4`, `${long} is grey\nfrom 4`, `${long} is cut off\nfrom 5`]);
    expect(d.it.entries.map((e) => e.words)).toEqual([`${long} is cut off\nfrom 4`, `${long} is grey\nfrom 4`]);
  });

  it('are the latest only: the oldest go, nothing else does, and which ones is told', () => {
    const d = draft();
    person(d, 'mine');
    addNotes(d, Array.from({ length: CANDIDATES }, (_, i) => `note ${i}`));
    expect(d.dropped).toEqual([]);
    fillEntry(d, 2, JOB);
    addNotes(d, ['one more', 'and another', 'and the last']);
    expect(d.it.entries.filter((e) => e.state === 'candidate')).toHaveLength(CANDIDATES);
    expect(d.it.entries.slice(0, 3).map((e) => e.n)).toEqual([1, 2, 5]);
    expect(d.dropped.map((e) => e.n)).toEqual([3, 4]);
  });
});
