import { describe, expect, it } from 'vitest';
import { tIterate } from './i18n/iterate.js';
import { badKey, lastedText, spentParts, tallyParts, timesOf, usageOf, wholeOf, type SayTook, type Tally, type TimedStep } from './iterate-tally.js';

const MIN = 60_000;
const t: SayTook = (key, params) => tIterate('en', key, params);
/** `work 0-12`, `wait 34-`: a step and its times in minutes. */
const steps = (...lines: string[]): TimedStep[] =>
  lines.map((line) => {
    const [what, from = '', to = ''] = line.split(/[ -]/) as [TimedStep['what'], string?, string?];
    return { what, ...(from ? { at: Number(from) * MIN } : {}), ...(to ? { end: Number(to) * MIN } : {}) };
  });
const times = (now: number | undefined, ...lines: string[]) => {
  const { took, waited, ...rest } = timesOf(steps(...lines), now === undefined ? undefined : now * MIN);
  return { ...(took !== undefined ? { took: took / MIN } : {}), ...(waited !== undefined ? { waited: waited / MIN } : {}), ...rest };
};

describe('how long a job took', () => {
  it('is from the start of the work to the end of the last check, with the rework in it and the merge not', () => {
    expect(times(99, 'work 1-13', 'check 14-18', 'work 18-21', 'check 22-30', 'merge 30-35')).toEqual({ took: 29 });
    // Sent back by the merge, which is then in the middle of it.
    expect(times(99, 'work 0-10', 'check 10-15', 'merge 15-20', 'work 20-25', 'check 25-30', 'merge 30-31')).toEqual({ took: 30 });
    // It never came to a check.
    expect(times(99, 'work 3-9')).toEqual({ took: 6 });
  });

  it('has the wait for the person beside it, up to now while it goes on', () => {
    expect(times(200, 'work 0-10', 'check 10-15', 'merge 15-16', 'wait 16-136', 'merge 140-141')).toEqual({ took: 15, waited: 120 });
    expect(times(76, 'work 0-10', 'check 10-15', 'merge 15-16', 'wait 16-')).toEqual({ took: 15, waited: 60 });
    // Nobody waits any more, and when that ended is not on record.
    expect(times(undefined, 'work 0-10', 'check 10-15', 'wait 16-')).toEqual({ took: 15 });
  });

  it('leaves out what lies between the wait and the rework after it, and adds up what was done before and after', () => {
    expect(times(999, 'work 0-10', 'check 10-15', 'wait 16-100', 'merge 101-102', 'work 300-320', 'check 320-330', 'merge 330-331')).toEqual({ took: 45, waited: 84 });
    expect(times(999, 'work 0-10', 'check 10-15', 'wait 16-100', 'merge 101-102', 'wait 102-110')).toEqual({ took: 15, waited: 92 });
  });

  it('says that it was longer where the beginning is not on record, and nothing where no time is', () => {
    expect(times(99, 'work -12', 'check 13-18')).toEqual({ took: 6, tookShort: true });
    expect(times(99, 'work', 'check 13-18')).toEqual({ took: 5, tookShort: true });
    expect(times(99, 'work', 'check')).toEqual({});
    expect(times(99)).toEqual({});
  });

  it('is said in seconds, minutes or hours', () => {
    expect([0, 59_700, MIN, 59.4 * MIN, 134 * MIN, 50 * 60 * MIN].map((ms) => lastedText(ms, t))).toEqual(['0 s', '59 s', '1 min', '59 min', '2 h 14 min', '50 h 0 min']);
  });
});

describe('what a job used', () => {
  const one = (n: number, more: Partial<Tally> = {}): Tally => ({ turns: 1, agents: 1, tokens: { total: n, input: n, cacheRead: 0, cacheWrite: 0, output: 0 }, cost: { USD: n / 100 }, ...more });

  it('is its picking and its steps together', () => {
    const used = usageOf({ picked: one(1), steps: [{ what: 'work', spent: one(20) }, { what: 'check', spent: one(300) }, { what: 'merge' }] }, false)!;
    expect(used).toMatchObject({ missed: false, from: -1 });
    expect(tallyParts(used.all, t)).toEqual(['agents 3', 'turns 3', 'tokens 321', 'cost 3.2100 USD']);
  });

  it('is more than that where counting began in the middle of it, and unknown where it never did', () => {
    const used = usageOf({ steps: [{ what: 'work' }, { what: 'check', spent: one(300) }, { what: 'merge' }, { what: 'work', spent: one(1) }] }, false)!;
    expect(used).toMatchObject({ missed: true, from: 1 });
    expect(tallyParts(used.all, t, { missed: used.missed })[0]).toBe('agents at least 2');
    expect(usageOf({ steps: [{ what: 'work' }, { what: 'check' }] }, false)).toBeUndefined();
    // A round that found nothing has its picking and no more.
    expect(usageOf({ picked: one(1) }, true)).toMatchObject({ missed: false });
  });

  it('is not made up for a step nobody told of, and the whole of an iteration is its three agents', () => {
    expect([spentParts(undefined, t), spentParts({ turns: 0, agents: 0 }, t)]).toEqual([undefined, undefined]);
    expect(spentParts(one(7, { cost: undefined, costShort: true }), t, true)).toEqual(['agents at least 1', 'turns at least 1', 'tokens at least 7', 'cost -']);
    expect(wholeOf({ since: 0, roles: { main: one(1), reviewer: one(2) }, other: one(1) })).toMatchObject({ turns: 2, tokens: { total: 3 } });
  });
});

it('tells a commit that changed before it was merged from one that changed under its check', () => {
  expect([badKey({ what: 'merge', bad: 'moved' }), badKey({ what: 'check', bad: 'moved' }), badKey({ what: 'work', bad: 'cut' }), badKey({ what: 'work' })]).toEqual(['record.mergeMoved', 'job.bad.moved', 'job.bad.cut', undefined]);
});
