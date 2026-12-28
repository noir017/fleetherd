import { describe, expect, it } from 'vitest';
import type { IterateTyped } from '../types.js';
import { changesOf, labelOf, needsTap, readTyped, settingLines, settledWith, TYPED, typedOf, valueText, type Settled } from './iterate-typed.js';
import { DEFAULT_ITERATE_SETTINGS, type IterateSettings } from './iterate.js';

const settled = (settings: Partial<IterateSettings> = {}): Settled => ({
  name: 'app',
  roles: { main: { follow: true }, worker: { follow: true }, reviewer: { follow: true } },
  settings: { ...DEFAULT_ITERATE_SETTINGS, ...settings },
});

const after = (typed: IterateTyped, now = settled()): Settled => {
  const r = readTyped(typed, now);
  if (!r.ok) throw new Error(r.error);
  return settledWith(now, r.edit);
};
const why = (typed: IterateTyped, now = settled()): string => {
  const r = readTyped(typed, now);
  return r.ok ? 'TAKEN' : r.error;
};

describe('settings as they are typed', () => {
  it('has each of the page\'s, and nothing but what was typed is another afterwards', () => {
    const cases: Array<[IterateTyped, Partial<IterateSettings>]> = [
      [{ lines: '2' }, { lines: 2 }],
      [{ 'quota-floor': '0' }, { quotaFloor: 0 }],
      [{ 'quota-floor': '25%' }, { quotaFloor: 25 }],
      [{ merge: 'src, test/' }, { merge: 'paths', paths: ['src', 'test'] }],
      [{ merge: 'ASK' }, { merge: 'ask' }],
      [{ merge: 'docs/' }, { merge: 'paths', paths: ['docs'] }],
      [{ only: 'src/lab/\npackage.json' }, { only: ['src/lab', 'package.json'] }],
      [{ verify: 'none' }, { verify: 'none' }],
      [{ look: 'never' }, { look: { when: 'never' } }],
      [{ look: '0 9 * * *', 'look-max': '3' }, { look: { when: 'cron', cron: '0 9 * * *', max: 3 } }],
      [{ 'look-max': '5' }, { look: { when: 'always', perDay: 5 } }],
      [{ hours: '22:00-7:00' }, { hours: { from: '22:00', to: '07:00' } }],
      [{ hours: '09:00-18:00 mon-fri' }, { hours: { from: '09:00', to: '18:00', days: [1, 2, 3, 4, 5] } }],
      [{ hours: '09:00 - 18:00 sat, sun' }, { hours: { from: '09:00', to: '18:00', days: [0, 6] } }],
      [{ 'work-rules': ' Run the tests.\r\n' }, { rules: { work: 'Run the tests.' } }],
      [{ checks: 'npm test\n\nnpm run lint\n' }, { checks: ['npm test', 'npm run lint'] }],
      [{ setup: 'npm ci', after: './deploy', 'after-auto': 'on' }, { setup: 'npm ci', after: './deploy', afterAuto: true }],
      [{ 'card-at': '8:30' }, { cardAt: '08:30' }],
    ];
    for (const [typed, settings] of cases) expect(after(typed), JSON.stringify(typed)).toEqual(settled(settings));
    expect(after({ name: ' my\n app ', worker: 'beta', reviewer: 'alpha, big, high', main: 'default' })).toEqual({
      ...settled(),
      name: 'my app',
      roles: { main: { follow: true }, worker: { follow: false, agent: 'beta' }, reviewer: { follow: false, agent: 'alpha', model: 'big', effort: 'high' } },
    });
    expect(after({ worker: 'beta,,high' }).roles.worker).toEqual({ follow: false, agent: 'beta', effort: 'high' });
  });

  it('leaves the other half of a setting as it is, and takes away what is emptied', () => {
    const now = settled({ rules: { work: 'w', check: 'c' }, look: { when: 'cron', cron: '0 9 * * *', max: 4 }, hours: { from: '01:00', to: '02:00' }, only: ['src'], checks: ['x'], setup: 's', after: 'a', afterAuto: true });
    expect(after({ 'check-rules': 'd' }, now).settings.rules).toEqual({ work: 'w', check: 'd' });
    expect(after({ look: '0 7 * * *' }, now).settings.look).toEqual({ when: 'cron', cron: '0 7 * * *', max: 4 });
    // Of another kind it would count something else.
    expect(after({ look: 'always' }, now).settings).not.toHaveProperty('look');
    expect(after({ 'look-max': 'none' }, now).settings.look).toEqual({ when: 'cron', cron: '0 9 * * *' });
    const none = after({ 'work-rules': '', hours: 'always', only: '', checks: '', setup: '', after: '' }, now).settings;
    expect(none).toMatchObject({ rules: { work: '', check: 'c' }, checks: [] });
    for (const gone of ['hours', 'only', 'setup', 'after', 'afterAuto']) expect(none, gone).not.toHaveProperty(gone);
  });

  it('says of what will not do which option it is, and takes none of the rest', () => {
    const bad: IterateTyped[] = [
      { lines: '4' }, { lines: 'two' }, { 'quota-floor': '95' }, { verify: 'maybe' }, { merge: '' }, { merge: 'paths' }, { merge: '../other' }, { only: '/etc' },
      { look: 'every day' }, { 'look-max': '99' }, { hours: 'at night' }, { hours: '25:00-07:00' }, { hours: '01:00-02:00 someday' }, { worker: '' }, { worker: 'a,b,c,d' },
      { 'after-auto': 'maybe' }, { 'card-at': 'noon' }, { name: ' ' }, { 'work-rules': 'x'.repeat(4001) }, { after: 'x'.repeat(4001) }, { checks: 'x\n'.repeat(21) },
    ];
    for (const typed of bad) {
      const [option] = Object.keys(typed);
      expect(why({ name: 'other', ...typed }), JSON.stringify(typed).slice(0, 60)).toMatch(new RegExp(`^\`--${option}\\b.*will not do.*help iterate set.*Nothing was changed`));
    }
    expect(why({ 'after-auto': 'on' })).toContain('give --after too');
    expect(why({ 'look-max': '3' }, settled({ look: { when: 'never' } }))).toContain('give --look too');
  });

  it('takes no command with something in it that the person would not see', () => {
    for (const hidden of ['\u202e', '\u200b', '\u0000', '\u001b[2K', '\u2066']) {
      for (const option of ['setup', 'checks', 'after'] as const) expect(why({ [option]: `echo a${hidden}b` }), JSON.stringify([option, hidden])).toMatch(/cannot be seen/);
    }
    expect(why({ after: 'cd /srv &&\n\t./deploy "修好了"' })).toBe('TAKEN');
  });

  it('is printed as it is taken: what `iterate show` says of any of them is the same again', () => {
    const now: Settled = {
      name: 'app',
      roles: { main: { follow: true }, worker: { follow: false, agent: 'beta', effort: 'high' }, reviewer: { follow: false, agent: 'alpha', model: 'big' } },
      settings: {
        merge: 'paths', paths: ['src', 'docs'], only: ['src', 'ask'], quotaFloor: 0, cardAt: '08:30', checks: ['a b', 'c'], setup: 's', rules: { work: 'one\ntwo', check: 'c' },
        look: { when: 'cron', cron: '0 9 * * *', max: 3 }, hours: { from: '22:00', to: '07:00', days: [1, 5] }, after: 'x\ny', afterAuto: true, lines: 3, verify: 'some',
      },
    };
    for (const from of [now, settled(), settled({ look: { when: 'never' } }), settled({ look: { when: 'always', perDay: 2 } })]) {
      const { 'look-max': max, ...typed } = typedOf(from);
      // Where none are looked for there is nothing to limit.
      const again = after({ ...typed, ...(typed.look === 'never' ? {} : { 'look-max': max }) }, settled({ lines: 2, verify: 'none' }));
      expect([typedOf(again), again.roles]).toEqual([typedOf(from), from.roles]);
      expect(changesOf(from, from)).toEqual([]);
    }
    expect(settingLines(now, { main: 'alpha', worker: 'beta,,high', reviewer: 'no agent' })).toEqual([
      'main: default (alpha)', 'worker: beta,,high', 'reviewer: alpha,big (no agent)', 'look: 0 9 * * *', 'look-max: 3', 'hours: 22:00-07:00 mon,fri', 'lines: 3', 'verify: some',
      'merge: src, docs/', 'only: src, ask/', 'work-rules: |\n    one\n    two', 'check-rules: c', 'setup: s', 'checks: |\n    a b\n    c', 'after: |\n    x\n    y', 'after-auto: on', 'card-at: 08:30', 'quota-floor: 0', 'daily-tokens: none',
    ]);
  });

  it('reads, clears, and formats daily-tokens and rejects invalid values', () => {
    const base = settled();
    const setRes = readTyped({ 'daily-tokens': '250000' } as IterateTyped, base, 'en');
    expect(setRes).toEqual({ ok: true, edit: { settings: { dailyTokenBudget: 250_000 } } });
    const withBudget = settled({ dailyTokenBudget: 250_000 });
    expect(typedOf(withBudget)['daily-tokens' as keyof IterateTyped]).toBe('250000');
    expect(changesOf(base, withBudget)).toEqual([{ option: 'daily-tokens', from: 'none', to: '250000' }]);
    for (const clear of ['none', 'NONE', '']) {
      const cleared = readTyped({ 'daily-tokens': clear } as IterateTyped, withBudget, 'en');
      expect(cleared, clear).toEqual({ ok: true, edit: { settings: { dailyTokenBudget: null } } });
      if (cleared.ok) expect(settledWith(withBudget, cleared.edit).settings.dailyTokenBudget).toBeUndefined();
    }
    for (const bad of ['0', '-5', '12.5', 'abc', '1000000000001']) {
      expect(readTyped({ 'daily-tokens': bad } as IterateTyped, base, 'en').ok, bad).toBe(false);
    }
    for (const locale of ['en', 'zh-CN'] as const) {
      expect(labelOf('daily-tokens' as keyof IterateTyped, locale)).not.toContain('setting.');
      expect(valueText('daily-tokens' as keyof IterateTyped, 'none', locale)).not.toContain('value.');
    }
  });

  it('waits for the person\'s tap with a command, whether it comes or goes, and with checking nothing', () => {
    const now = settled({ setup: 's', checks: ['c'], after: 'a', verify: 'some' });
    const taps = (typed: IterateTyped, from = now): boolean => needsTap(changesOf(from, after(typed, from)));
    for (const typed of [{ setup: 't' }, { setup: '' }, { checks: 'd' }, { checks: '' }, { after: 'b' }, { after: '' }, { 'after-auto': 'on' }, { verify: 'none' }, { lines: '2', after: 'b' }] satisfies IterateTyped[]) {
      expect(taps(typed), JSON.stringify(typed)).toBe(true);
    }
    expect(taps({ 'after-auto': 'off' }, settled({ after: 'a', afterAuto: true }))).toBe(true);
    // As it was is no change; and to have more checked is none that needs a yes.
    for (const typed of [{ setup: 's', lines: '2' }, { verify: 'all' }, { merge: 'src' }, { worker: 'beta' }, { 'quota-floor': '0' }] satisfies IterateTyped[]) expect(taps(typed), JSON.stringify(typed)).toBe(false);
    expect(taps({ verify: 'all' }, settled({ verify: 'none' }))).toBe(false);
  });

  it('has a name for a person for every one, in both languages', () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const names = TYPED.map((option) => labelOf(option, locale));
      expect(new Set(names).size).toBe(TYPED.length);
      expect([valueText('only', 'src/__tests__', locale), valueText('name', 'a `b`', locale)]).toEqual(['`src/__tests__`', '`` a `b` ``']);
      expect([valueText('verify', 'none', locale), valueText('merge', 'src, test', locale), valueText('after', '', locale)].join()).not.toMatch(/value\.|\{/);
    }
  });
});
