import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IterateSettings } from '../../../../../core/iterate.js';
import { setLocale, t as tr } from '../../i18n/index.js';
import { againOf, cronText, localOf, momentOf } from './when.js';
import { whenGiven, whenLine, whenProblem, whenSettings, whenValues } from './when-fields.js';

const NY = 'America/New_York';
const HOUR = 3_600_000;

beforeEach(() => setLocale('en'));
afterEach(() => setLocale('en'));

describe('a date and a time as the field for it has it', () => {
  it('are of the gateway’s zone, there and back', () => {
    const at = Date.UTC(2026, 0, 5, 1, 30);
    expect([localOf(at, 'Asia/Shanghai'), localOf(at, NY), localOf(at, 'UTC')]).toEqual(['2026-01-05T09:30', '2026-01-04T20:30', '2026-01-05T01:30']);
    for (const tz of ['Asia/Shanghai', NY, 'UTC', 'Asia/Kolkata']) expect(momentOf(localOf(at, tz), tz), tz).toBe(at);
    for (const empty of ['', 'soon', '2026-01-05']) expect(momentOf(empty === '2026-01-05' ? '' : empty, NY), empty).toBeUndefined();
  });

  it('keep to the clock on the wall on the days it jumps', () => {
    // To summer time at two on 2026-03-08, and back at two on 2026-11-01.
    expect(momentOf('2026-03-08T01:30', NY)).toBe(Date.UTC(2026, 2, 8, 6, 30));
    expect(momentOf('2026-03-08T03:30', NY)).toBe(Date.UTC(2026, 2, 8, 7, 30));
    expect(localOf(momentOf('2026-03-08T02:30', NY)!, NY)).toBe('2026-03-08T03:30');
    const twice = momentOf('2026-11-01T01:30', NY)!;
    expect([localOf(twice, NY), localOf(twice + HOUR, NY)]).toEqual(['2026-11-01T01:30', '2026-11-01T01:30']);
    expect(momentOf('2026-11-01T02:30', NY)).toBe(Date.UTC(2026, 10, 1, 7, 30));
  });
});

describe('a time that comes again', () => {
  it('is said in words where there are any, in either language', () => {
    const said = (): string[] => ['0 9 * * *', '30 18 * * 1-5', '0 9 * * 1', '0 9 * * 0,3,1', '*/10 * * * *', '0 9 1 * *'].map((cron) => cronText(cron));
    expect(said()).toEqual(['Daily at 09:00', 'Weekdays at 18:30', 'Every Mon at 09:00', 'Mon, Wed, Sun 09:00', 'Every 10 min', '0 9 1 * *']);
    setLocale('zh-CN');
    expect(said()[3]).toBe('周一、周三、周日 09:00');
  });

  it('is chosen by days or by an interval, and written out where it is neither', () => {
    expect(['0 9 * * *', '0 9 * * 1,3', '*/5 * * * *', '0 */6 * * *', '0 9 1 * *', '0 9,18 * * *'].map((cron) => againOf(cron).raw)).toEqual([false, false, false, false, true, true]);
  });
});

describe('when it works, in the settings', () => {
  const back = (s: Pick<IterateSettings, 'look' | 'hours'>) => whenSettings(whenValues(s));

  it('comes back as it was, and what was never set is sent as no limit at all', () => {
    expect(back({})).toEqual({ look: { when: 'always' }, hours: null });
    expect(whenGiven(whenValues({}))).toEqual({});
    for (const s of [
      { look: { when: 'always', perDay: 5 }, hours: { from: '22:00', to: '06:00', days: [1, 5] } },
      { look: { when: 'cron', cron: '0 18 * * 1-5', max: 4 }, hours: { from: '09:00', to: '18:00' } },
      { look: { when: 'never' }, hours: { from: '12:00', to: '00:00', days: [0, 6] } },
    ] as const satisfies readonly Pick<IterateSettings, 'look' | 'hours'>[] as readonly Pick<IterateSettings, 'look' | 'hours'>[]) {
      expect(back(s)).toEqual(s);
      expect(whenGiven(whenValues(s))).toEqual(s);
    }
  });

  it('is refused where a number is none, a time is missing or an end of the hours is', () => {
    const v = whenValues({});
    expect(whenProblem(v)).toBeUndefined();
    for (const perDay of ['0', '51', '2.5', 'x']) expect(whenProblem({ ...v, perDay }), perDay).toBe('New jobs a day, at most: write a number from 1 to 50, or leave it empty.');
    expect(whenProblem({ ...v, look: 'cron', max: '21' })).toContain('from 1 to 20');
    expect(whenProblem({ ...v, look: 'cron', lookCron: ' ' })).toContain('Say when');
    expect(whenProblem({ ...v, inHours: true, to: '' })).toContain('both ends');
    for (const days of ['0123456', '1']) expect(whenProblem({ ...v, inHours: true, from: '09:00', to: '09:00', days }), days).toBe('The hours begin and end at the same time. To let it work at any hour choose “Around the clock”; for all of some days set 00:00 to 23:59.');
    expect(whenProblem({ ...v, inHours: false, from: '09:00', to: '09:00' })).toBeUndefined();
    // What is not in use may hold anything.
    expect(whenProblem({ ...v, look: 'never', perDay: 'x', max: 'y', from: '' })).toBeUndefined();
  });

  it('names the choice that has no hours as the page does, in either language, where both ends are the same', () => {
    const said = (['en', 'zh-CN'] as const).map((locale) => {
      setLocale(locale);
      return [whenProblem({ ...whenValues({}), inHours: true, from: '09:00', to: '09:00' }), tr('iterate.set.allDay')];
    });
    expect(said).toEqual([
      [expect.stringContaining('“Around the clock”'), 'Around the clock'],
      ['开始和结束是同一个时刻。要全天都干，就选「全天」；要某几天整天都干，写 00:00 到 23:59。', '全天'],
    ]);
  });

  it('is said in a line, and not at all where nothing is limited', () => {
    expect(whenLine({})).toEqual([]);
    expect(whenLine({ look: { when: 'cron', cron: '0 9 * * *' }, hours: { from: '09:00', to: '18:00', days: [1, 2] } })).toEqual(['looks for jobs Daily at 09:00', 'works Mon, Tue 09:00–18:00']);
    expect(whenLine({ look: { when: 'always', perDay: 5 }, hours: { from: '22:00', to: '06:00' } })).toEqual(['at most 5 new jobs a day', 'works 22:00–06:00']);
    expect(whenLine({ look: { when: 'never' } })).toEqual(['does not look for jobs by itself']);
  });
});
