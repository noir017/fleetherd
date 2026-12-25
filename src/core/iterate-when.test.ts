import { describe, expect, it } from 'vitest';
import { newIteration, settingsWith, DEFAULT_ITERATE_SETTINGS, type IterateHours, type Iteration } from './iterate.js';
import { closedUntil, comeDue, cronProblem, goalOf, lookingOf, nextLook, nextOf } from './iterate-when.js';
import { formatInZone, parseAt } from './schedule.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const SH = 'Asia/Shanghai';
const NY = 'America/New_York';
/** What the clock on the wall says, in either direction. */
const at = (wall: string, tz = SH): number => parseAt(wall, tz, 0)!;
const read = (epoch: number | undefined, tz = SH): string | undefined => (epoch === undefined ? undefined : formatInZone(epoch, tz));

describe('the hours it works in', () => {
  const opens = (hours: IterateHours, wall: string, tz = SH): string | undefined => read(closedUntil(hours, tz, at(wall, tz)), tz);

  it('begin at the minute they say and are over at the minute they say', () => {
    const day = { from: '09:00', to: '18:00' };
    expect(opens(day, '2026-01-05 08:59:59')).toBe('2026-01-05 09:00');
    expect(opens(day, '2026-01-05 09:00')).toBeUndefined();
    expect(opens(day, '2026-01-05 17:59:59')).toBeUndefined();
    expect(opens(day, '2026-01-05 18:00')).toBe('2026-01-06 09:00');
    expect(closedUntil(undefined, SH, at('2026-01-05 03:00'))).toBeUndefined();
  });

  it('go over midnight, and are those of the day they began', () => {
    const night = { from: '22:00', to: '06:00' };
    expect(opens(night, '2026-01-05 21:59')).toBe('2026-01-05 22:00');
    for (const wall of ['2026-01-05 22:00', '2026-01-05 23:59:59', '2026-01-06 00:00', '2026-01-06 05:59']) expect(opens(night, wall), wall).toBeUndefined();
    expect(opens(night, '2026-01-06 06:00')).toBe('2026-01-06 22:00');
    // 2026-01-09 is a Friday: its night goes on into Saturday, and Thursday's is none.
    const friday = { ...night, days: [5] };
    expect(opens(friday, '2026-01-09 03:00')).toBe('2026-01-09 22:00');
    expect(opens(friday, '2026-01-10 03:00')).toBeUndefined();
    expect(opens(friday, '2026-01-10 06:00')).toBe('2026-01-16 22:00');
  });

  it('are on the days they say, up to a week away, with Sunday as 0', () => {
    const work = { from: '09:00', to: '18:00', days: [1, 2, 3, 4, 5] };
    expect(opens(work, '2026-01-09 18:00')).toBe('2026-01-12 09:00');
    expect(opens(work, '2026-01-10 12:00')).toBe('2026-01-12 09:00');
    expect(opens({ ...work, days: [1] }, '2026-01-05 18:00')).toBe('2026-01-12 09:00');
    expect(opens({ ...work, days: [0] }, '2026-01-10 12:00')).toBe('2026-01-11 09:00');
    // Up to midnight, and no further.
    expect(opens({ from: '12:00', to: '00:00', days: [6, 0] }, '2026-01-10 11:59')).toBe('2026-01-10 12:00');
    expect(opens({ from: '12:00', to: '00:00', days: [6, 0] }, '2026-01-11 23:59')).toBeUndefined();
    expect(opens({ from: '12:00', to: '00:00', days: [6, 0] }, '2026-01-12 00:00')).toBe('2026-01-17 12:00');
  });

  it('are those of the zone, whatever the clock of the machine says', () => {
    const now = Date.UTC(2026, 0, 5, 2, 0);
    const day = { from: '09:00', to: '18:00' };
    // 10:00 in Shanghai, 21:00 of the day before in New York.
    expect(closedUntil(day, SH, now)).toBeUndefined();
    expect(read(closedUntil(day, NY, now), NY)).toBe('2026-01-05 09:00');
  });

  it('keep to the clock on the wall when that jumps an hour', () => {
    const day = { from: '09:00', to: '18:00' };
    // To summer time on 2026-03-08, and back on 2026-11-01.
    for (const [before, open] of [['2026-03-07 18:00', '2026-03-08 09:00'], ['2026-10-31 18:00', '2026-11-01 09:00']] as const) expect(opens(day, before, NY)).toBe(open);
    expect(closedUntil(day, NY, at('2026-03-07 18:00', NY))! - at('2026-03-07 18:00', NY)).toBe(14 * HOUR);
    expect(closedUntil(day, NY, at('2026-10-31 18:00', NY))! - at('2026-10-31 18:00', NY)).toBe(16 * HOUR);
    // There is no 02:30 on that day: they begin as much later, never before.
    expect(opens({ from: '02:30', to: '05:00' }, '2026-03-08 01:45', NY)).toBe('2026-03-08 03:30');
    // The hour that comes twice is within them both times.
    const twice = at('2026-11-01 01:30', NY);
    for (const now of [twice, twice + HOUR]) expect(closedUntil({ from: '01:00', to: '02:00' }, NY, now), String(now)).toBeUndefined();
    expect(read(closedUntil({ from: '01:00', to: '02:00' }, NY, twice + 90 * MIN), NY)).toBe('2026-11-02 01:00');
  });
});

describe('what the settings make of them', () => {
  const made = (change: Parameters<typeof settingsWith>[1]) => settingsWith(DEFAULT_ITERATE_SETTINGS, change);

  it('is no limit where nothing is limited', () => {
    expect(made({ look: { when: 'always' }, hours: null })).toEqual(DEFAULT_ITERATE_SETTINGS);
    expect(made({ hours: { from: '09:00', to: '18:00', days: [5, 1, 1] } }).hours).toEqual({ from: '09:00', to: '18:00', days: [1, 5] });
    for (const days of [[], [0, 1, 2, 3, 4, 5, 6]]) expect(made({ hours: { from: '09:00', to: '18:00', days } }).hours).toEqual({ from: '09:00', to: '18:00' });
  });

  it('stays as it is with a change of something else, and goes with one that takes it away', () => {
    const set = made({ look: { when: 'never' }, hours: { from: '09:00', to: '18:00' } });
    expect(settingsWith(set, { quotaFloor: 10 })).toEqual({ ...set, quotaFloor: 10 });
    expect(settingsWith(set, { look: { when: 'always' }, hours: null })).toEqual(DEFAULT_ITERATE_SETTINGS);
  });
});

describe('a time that comes again', () => {
  const DAILY = '0 9 * * *';
  const nine = at('2026-01-05 09:00');
  /** The gateway was down from a minute before nine until then. */
  const back = (ms: number, cron = DAILY) => comeDue(cron, SH, nine - MIN, nine + ms);

  it('is due from that very moment on, for an hour, and then missed', () => {
    expect(comeDue(DAILY, SH, nine - MIN, nine - 1)).toBeUndefined();
    expect(back(0)).toEqual({ planned: nine });
    expect(back(10 * MIN)).toEqual({ planned: nine });
    expect(back(59 * MIN)).toEqual({ planned: nine });
    expect(back(61 * MIN)).toEqual({ planned: nine, missed: true });
  });

  it('is one, however many went by: the last, which after three days can be lately or long ago', () => {
    expect(back(3 * 24 * HOUR)).toEqual({ planned: nine + 3 * 24 * HOUR });
    expect(back(3 * 24 * HOUR - MIN)).toEqual({ planned: nine + 2 * 24 * HOUR, missed: true });
    expect(back(3 * 24 * HOUR, '* * * * *')).toEqual({ planned: nine + 3 * 24 * HOUR });
    expect(back(59 * MIN + 30_000, '*/10 * * * *')).toEqual({ planned: nine + 50 * MIN });
  });

  it('is not due again once it was dealt with, nor for the moment it was made in', () => {
    expect(comeDue(DAILY, SH, nine, nine)).toBeUndefined();
    expect(comeDue(DAILY, SH, nine, nine + 30 * MIN)).toBeUndefined();
  });

  it('keeps to the clock on the wall of the zone when that jumps an hour', () => {
    const next = (cron: string, wall: string): string | undefined => read(nextOf(cron, NY, at(wall, NY)), NY);
    expect(next(DAILY, '2026-03-07 09:00')).toBe('2026-03-08 09:00');
    expect(nextOf(DAILY, NY, at('2026-03-07 09:00', NY))! - at('2026-03-07 09:00', NY)).toBe(23 * HOUR);
    expect(nextOf(DAILY, NY, at('2026-10-31 09:00', NY))! - at('2026-10-31 09:00', NY)).toBe(25 * HOUR);
    // The hour that is left out has no day without it.
    expect(next('30 2 * * *', '2026-03-08 00:00')).toMatch(/^2026-03-08 0[13]:/);
    expect(nextOf(DAILY, SH, nine)).not.toBe(nextOf(DAILY, NY, nine));
  });

  it('is told from what is none, and from one that never comes', () => {
    for (const cron of ['0 9 * * 1-5', '*/5 * * * *', '@daily', '0 9 * * *; 0 18 * * *']) expect(cronProblem(cron, SH, nine), cron).toBeUndefined();
    for (const cron of ['', 'nine', '61 * * * *', '0 0 9 * * *']) expect(cronProblem(cron, SH, nine), cron).toBe('bad');
    expect(cronProblem('0 0 30 2 *', SH, nine)).toBe('never');
  });
});

describe('the times to look for jobs, beside the hours it works in', () => {
  const next = (cron: string, hours: IterateHours | undefined, wall = '2026-01-05 08:00', tz = SH): string | undefined => read(nextLook(cron, hours, tz, at(wall, tz)), tz);
  const work = { from: '09:00', to: '18:00', days: [1, 2, 3, 4, 5] };

  it('are the next that is within them, or their beginning where it is no more than an hour before that', () => {
    expect(next('0 9 * * *', undefined)).toBe('2026-01-05 09:00');
    expect(next('0 9 * * *', work, '2026-01-09 10:00')).toBe('2026-01-12 09:00');
    expect(next('0 8 * * *', work)).toBe('2026-01-06 09:00');
    expect(next('0 8 * * *', { ...work, from: '09:01' })).toBeUndefined();
    // The minute they end in is theirs no more.
    expect(next('0 18 * * *', work)).toBeUndefined();
    expect(next('59 17 * * *', work)).toBe('2026-01-05 17:59');
    expect(next('0 3 * * *', { from: '22:00', to: '06:00', days: [5] })).toBe('2026-01-10 03:00');
  });

  it('are found however often they come outside them, and however seldom within', () => {
    expect(next('* * * * *', { from: '09:00', to: '18:00', days: [0] })).toBe('2026-01-11 09:00');
    // The first of a month is a Monday in June.
    expect(next('0 9 1 * *', { ...work, days: [1] })).toBe('2026-06-01 09:00');
    // However seldom the two meet.
    expect(next('0 9 1,15 * *', { ...work, days: [0] })).toBe('2026-02-01 09:00');
    expect(next('0 9 31 * *', { ...work, days: [2] })).toBe('2026-03-31 09:00');
    expect(next('0 9 29 2 *', { ...work, days: [4] })).toBe('2052-02-29 09:00');
    expect(next('0 9 * * 6', work)).toBeUndefined();
    expect(next('0 0 30 2 *', work)).toBeUndefined();
  });

  it('keep to the clock on the wall when that jumps an hour', () => {
    expect(next('0 9 * * *', { from: '09:00', to: '10:00' }, '2026-03-07 12:00', NY)).toBe('2026-03-08 09:00');
  });
});

describe('what the main agent may look for by itself', () => {
  const one = (look: Iteration['settings']['look'], more: Partial<Iteration> = {}): Iteration => ({
    ...newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/i', platform: 'web', direction: 'd', settings: look ? { look } : {} }, at('2026-01-05 08:00')),
    ...more,
  });
  const queued = (n: number): Iteration['entries'] => Array.from({ length: n }, (_, i) => ({ n: i + 1, title: 't', state: 'queued' as const, source: 'main' as const, at: 0, checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 }));
  const now = at('2026-01-05 10:00');

  it('is anything where nothing limits it, and nothing where it is not to look', () => {
    expect(lookingOf(one(undefined), SH, now)).toEqual({});
    expect(lookingOf(one({ when: 'never' }), SH, now)).toEqual({ room: 0 });
  });

  it('is what is left of the day, which begins at midnight in the zone', () => {
    const day = one({ when: 'always', perDay: 3 }, { found: [at('2026-01-04 23:59:59'), at('2026-01-05 00:00'), now - MIN] });
    expect(lookingOf(day, SH, now)).toEqual({ room: 1 });
    day.found!.push(now);
    expect(lookingOf(day, SH, now)).toEqual({ room: 0, until: at('2026-01-06 00:00') });
    expect(lookingOf(day, SH, at('2026-01-05 23:59:59'))).toEqual({ room: 0, until: at('2026-01-06 00:00') });
    expect(lookingOf(day, SH, at('2026-01-06 00:00'))).toEqual({ room: 3 });
    // The day of New York has begun thirteen hours later, and has all four of them.
    expect(lookingOf(day, NY, now).room).toBe(0);
  });

  it('is at its times as many as are missing, once, and until the next nothing', () => {
    const cron = { when: 'cron', cron: '0 9 * * *', max: 5 } as const;
    const nine = at('2026-01-05 09:00');
    const morning = one(cron, { entries: queued(2) });
    expect([goalOf(cron), goalOf({ when: 'cron', cron: '0 9 * * *' }), goalOf(undefined)]).toEqual([5, 3, 3]);
    expect(lookingOf(morning, SH, nine - 1)).toEqual({ room: 0, until: nine });
    expect(lookingOf(morning, SH, nine)).toEqual({ room: 3, at: nine });
    expect(lookingOf(morning, SH, nine + 60 * MIN)).toEqual({ room: 3, at: nine });
    expect(lookingOf(morning, SH, nine + 61 * MIN)).toEqual({ room: 0, until: nine + 24 * HOUR });
    expect(lookingOf({ ...morning, looks: { since: 0, last: { planned: nine } } }, SH, nine + MIN)).toEqual({ room: 0, until: nine + 24 * HOUR });
    expect(lookingOf({ ...morning, looks: { since: nine + 1 } }, SH, nine + MIN)).toEqual({ room: 0, until: nine + 24 * HOUR });
    expect(lookingOf({ ...morning, entries: queued(5) }, SH, nine + MIN)).toEqual({ room: 0, until: nine + 24 * HOUR });
    // Until the next that is within the hours: Friday's is, and then Monday's.
    const week = { ...morning, settings: { ...morning.settings, hours: { from: '09:00', to: '18:00', days: [1, 2, 3, 4, 5] } } };
    expect(lookingOf(week, SH, at('2026-01-09 12:00'))).toEqual({ room: 0, until: at('2026-01-12 09:00') });
  });
});
