// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULT_ITERATE_SETTINGS, type IterateSettings } from '../../../../../core/iterate.js';
import { labelOf, TYPED, type TypedName, valueText } from '../../../../../core/iterate-typed.js';
import { tIterate } from '../../../../../core/i18n/iterate.js';
import type { IteratePanelDetail, IteratePanelEdit, IteratePanelForm, IteratePanelNew } from '../../../../workbench.js';
import { sampleIteration } from '../../../iterate.test-helpers.js';
import { setLocale } from '../../i18n/index.js';
import { OverlayManager } from '../../services/overlays.js';
import { openSetting as open, rig, type Rig, settle, type Sheet, sheets, text } from './rig.test-helpers.js';

type Page = Awaited<ReturnType<Rig['page']>>;

let r: Rig;
const FORM: Partial<IteratePanelForm> = {
  agents: [{ id: 'alpha' }, { id: 'beta', asks: true }, { id: 'gamma', host: 'myhost' }],
  defaults: { main: { agent: 'alpha' }, worker: { agent: 'alpha' }, reviewer: { agent: 'alpha' } },
};
const start = async (details: IteratePanelDetail[] = [sampleIteration()], opts?: Parameters<typeof rig>[0]): Promise<Page> => {
  r = await rig(opts);
  for (const d of details) r.panel.put(d);
  return r.page({ id: details[0]!.row.id, tab: 'settings' });
};
const withSettings = (over: Partial<IterateSettings>, form?: Partial<IteratePanelForm>): Promise<Page> => start([sampleIteration({ settings: { ...DEFAULT_ITERATE_SETTINGS, ...over } })], form ? { form } : undefined);

const row = (p: Page, id: string): HTMLElement => p.$(`[data-group-item="${id}"]`)!;
const value = (p: Page, id: string): string => text(row(p, id).querySelector('.fh-mgroup-val'));
const changed = (p: Page): string[] => p.all('.it-set-row.is-own').map((e) => e.dataset.groupItem!);

const isOpen = (): boolean => sheets().length > 0;

const sent = (): IteratePanelEdit[] => r.panel.calls.map((c) => JSON.parse(c.slice(c.indexOf('{'))) as IteratePanelEdit);
const there = (): IterateSettings => r.panel.all.get('abc123')!.settings;
/** Somebody else sets it, and this page is not told. */
const elsewhere = (over: Partial<IterateSettings>): void => r.panel.change('abc123', (d) => void (d.settings = { ...d.settings, ...over }));
const asked = (): HTMLElement | null => document.querySelector('.fh-dialog-foot');
const answer = async (what: 'confirm' | 'cancel'): Promise<void> => {
  document.querySelector<HTMLButtonElement>(`[data-dialog-action="${what}"]`)!.click();
  await settle();
};
const escape = async (): Promise<void> => {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await settle();
};
/** On a phone, where they come from the bottom. */
const onPhone = (): void => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: () => {}, removeEventListener: () => {} }));
  onTestFinished(() => void vi.unstubAllGlobals());
};

beforeEach(() => setLocale('en'));
afterEach(async () => {
  r.stop();
  document.body.innerHTML = '';
  setLocale('en');
  vi.useRealTimers();
  vi.restoreAllMocks();
  await settle();
});

describe('the page of the settings', () => {
  it('is a row for each, with what is set, and nothing to read besides', async () => {
    const p = await start();
    setLocale('zh-CN');
    expect(p.all('.fh-mgroup-section').map((g) => [text(g.querySelector('.fh-mgroup-head')), [...g.querySelectorAll('.it-set-row')].map((e) => [text(e.querySelector('.fh-mgroup-label')), text(e.querySelector('.fh-mgroup-val'))].join('：'))])).toEqual([
      ['谁来做', ['主 agent：默认 · alpha', '干活：默认 · alpha', '验收：默认 · beta']],
      ['节奏', ['找活：一直找', '干活时段：全天', '同时做：1 件']],
      ['把关', ['哪些要验收：每件都验', '自动合并：只有文档', '改动范围：整个项目', '固定要求：没有']],
      ['项目命令', ['安装依赖：用现成的', '合并前检查：没有', '合并后的命令：没有']],
      ['其他', ['名称：sample-app', expect.stringMatching(/^每日小结：09:00/), '额度剩多少就停：30%', '每日 token 上限：不限制']],
    ]);
    expect(p.all('.tp-hint, .it-savebar, .fh-mgroup-note, .fh-notice, textarea, input')).toEqual([]);
    expect(changed(p)).toEqual([]);
  });

  it.each<[string, string, Partial<IterateSettings>, string]>([
    ['look', 'up to so many a day', { look: { when: 'always', perDay: 3 } }, '每天最多 3 件'],
    ['look', 'at set times', { look: { when: 'cron', cron: '0 18 * * 1-5' } }, '按时间 · 工作日 18:00'],
    ['look', 'never', { look: { when: 'never' } }, '不找'],
    ['hours', 'on days in a row', { hours: { from: '09:00', to: '18:00', days: [1, 2, 3, 4, 5] } }, '周一到周五 09:00–18:00'],
    ['hours', 'on some days', { hours: { from: '22:00', to: '06:00', days: [0, 3] } }, '周三、周日 22:00–06:00'],
    ['hours', 'every day', { hours: { from: '09:00', to: '18:00' } }, '09:00–18:00'],
    ['lines', 'two', { lines: 2 }, '2 件'],
    ['check', 'not the simple ones', { verify: 'some' }, '简单的不验'],
    ['check', 'none', { verify: 'none' }, '都不验'],
    ['merge', 'what is listed', { merge: 'paths', paths: ['src/lab', 'web'] }, '文档和 2 处'],
    ['merge', 'nothing', { merge: 'ask' }, '都等我收'],
    ['only', 'one place', { only: ['src/lab'] }, '只改 src/lab'],
    ['only', 'several', { only: ['src/lab', 'web'] }, '只改 2 处'],
    ['rules', 'the worker’s', { rules: { work: 'Run the tests.' } }, '干活'],
    ['rules', 'both', { rules: { work: 'Run the tests.', check: 'Try 390 px.' } }, '干活、验收'],
    ['setup', 'a command', { setup: 'npm ci' }, 'npm ci'],
    ['checks', 'one', { checks: ['npm test'] }, 'npm test'],
    ['checks', 'several', { checks: ['npm test', 'npm run lint'] }, 'npm test 等 2 条'],
    ['after', 'the first line of it', { after: 'cd ~/app\n./deploy.sh' }, 'cd ~/app'],
    ['card', 'a time', { cardAt: '21:30' }, '21:30'],
    ['quota', 'never', { quotaFloor: 0 }, '不停'],
  ])('says of %s when it is %s, and shows that row alone as changed', async (id, _what, over, says) => {
    const p = await withSettings(over);
    setLocale('zh-CN');
    expect(value(p, id).replace(/（.*）$/, '')).toBe(says);
    expect(changed(p)).toEqual([id]);
    expect(row(p, id).classList.contains('is-code')).toBe(['setup', 'checks', 'after'].includes(id));
  });

  it('names the agent, the model and the effort of a role that has its own', async () => {
    const follow = { choice: { follow: true as const }, now: { agent: 'alpha' } };
    const p = await start([sampleIteration({ row: { name: 'nightly' }, roles: { main: follow, worker: { choice: { follow: false, agent: 'beta', model: 'opus', effort: 'high' } }, reviewer: follow } })]);
    expect([value(p, 'main'), value(p, 'worker'), changed(p)]).toEqual(['Default · alpha', 'beta · opus · high', ['worker', 'name']]);
  });

  it.each(['en', 'zh-CN'] as const)('has the names a card has when an agent asks for a change (%s)', async (locale) => {
    const p = await start();
    setLocale(locale);
    await settle();
    const name = (id: string): string => text(row(p, id).querySelector('.fh-mgroup-label'));
    const field = (s: Sheet, id: string): string => text(s.$(`label[for$="-${id}"]`));
    const rules = await open(p, 'rules');
    const [work, check] = [field(rules, 'workRule'), field(rules, 'checkRule')];
    await escape();
    const auto = text((await open(p, 'after')).$('.it-set-switch > span'));
    await escape();
    // Its limit is another field each way of looking, and one option for an agent: a card has both names.
    const look = await open(p, 'look');
    await look.take('capped');
    const perDay = field(look, 'per-day');
    await look.take('cron');
    const max = field(look, 'look-max');
    const page: Record<TypedName, string> = {
      name: name('name'), main: name('main'), worker: name('worker'), reviewer: name('reviewer'),
      look: name('look'), 'look-max': `${perDay} / ${max}`, hours: name('hours'), lines: name('lines'),
      verify: name('check'), merge: name('merge'), only: name('only'), 'work-rules': work, 'check-rules': check,
      setup: name('setup'), checks: name('checks'), after: name('after'), 'after-auto': auto,
      'card-at': name('card'), 'quota-floor': name('quota'), 'daily-tokens': name('budget'),
    };
    expect([work, check, auto, perDay, max]).not.toContain('');
    expect(Object.fromEntries(TYPED.map((option) => [option, labelOf(option, locale)]))).toEqual(page);
  });

  it.each<[TypedName, string, string, Partial<IterateSettings>]>([
    ['look', 'always', 'look', {}],
    ['look', 'never', 'look', { look: { when: 'never' } }],
    ['hours', 'always', 'hours', {}],
    ['verify', 'all', 'check', {}],
    ['verify', 'none', 'check', { verify: 'none' }],
    ['merge', 'docs', 'merge', {}],
    ['merge', 'ask', 'merge', { merge: 'ask' }],
    ['setup', '', 'setup', {}],
  ])('says what a card says of %s when it is %j, in both languages', async (option, typed, id, over) => {
    const p = await withSettings(over);
    const said = (['en', 'zh-CN'] as const).map((locale) => {
      setLocale(locale);
      // The page has the person speak, and a card speaks to them.
      return [valueText(option, typed, locale).replaceAll('**', ''), value(p, id).toLowerCase().replace(/\bme$/, 'you').replace('我', '你')];
    });
    expect(said.map(([card]) => card)).toEqual(said.map(([, page]) => page));
  });

  it.each(['en', 'zh-CN'] as const)('says of a role by default what a card says, and has the names of what limits the jobs that are found (%s)', async (locale) => {
    const p = await start();
    setLocale(locale);
    expect(tIterate(locale, 'value.now', { value: valueText('worker', 'default', locale), now: 'alpha' })).toBe(value(p, 'worker').toLowerCase());
    const beyond = tIterate(locale, 'say.beyond', { list: '' });
    for (const option of ['look', 'look-max'] as const) expect(beyond).toContain(labelOf(option, locale));
  });

  it('has a row of a name the gateway gave as unchanged', async () => {
    const p = await start([sampleIteration({ row: { name: 'sample-app 2' } })]);
    expect([value(p, 'name'), changed(p)]).toEqual(['sample-app 2', []]);
  });

  it('keeps to what is set elsewhere, which no row of a topic tells', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const p = await start();
    elsewhere({ lines: 3 });
    expect(value(p, 'lines')).toBe('1 job');
    vi.advanceTimersByTime(10_000);
    await settle();
    expect(value(p, 'lines')).toBe('3 jobs');
  });
});

describe('what a row warns of', () => {
  const notes = (p: Page): Array<[string, string]> => p.all('.fh-mgroup-note').map((e) => [e.closest<HTMLElement>('[data-group-item]')!.dataset.groupItem!, text(e)]);

  it('is an agent that cannot work, in the gateway’s own words, and one that asks before it acts', async () => {
    const follow = { choice: { follow: true as const }, now: { agent: 'alpha' } };
    const roles = { main: { choice: { follow: false as const, agent: 'gone' }, problem: 'gone is not in the config any more' }, worker: { choice: { follow: false as const, agent: 'beta' } }, reviewer: follow };
    const p = await start([sampleIteration({ roles })], { form: FORM });
    expect(notes(p)).toEqual([
      ['main', 'gone is not in the config any more'],
      ['worker', expect.stringContaining('beta is set to ask before it acts')],
    ]);
    expect(row(p, 'main').querySelector('.fh-mgroup-note')!.classList.contains('is-err')).toBe(true);
  });

  it('is that nobody else looks at what goes in by itself, only where both are so', async () => {
    const p = await withSettings({ verify: 'none' });
    expect(notes(p)).toEqual([['check', 'Goes in without anybody else having seen it']]);
    await (await open(p, 'merge')).take('ask');
    expect(notes(p)).toEqual([]);
    await (await open(p, 'merge')).take('docs');
    await (await open(p, 'check')).take('some');
    expect(notes(p)).toEqual([]);
  });

  it('is that others work on the project, as long as this one may change all of it', async () => {
    const others = [
      sampleIteration({ row: { id: 'abc123', name: 'speed' } }),
      sampleIteration({ row: { id: 'here02', name: 'docs', status: 'paused' } }),
      sampleIteration({ row: { id: 'over01', name: 'long over', status: 'ended' } }),
      sampleIteration({ row: { id: 'host01', name: 'far away', project: { host: 'myhost', dir: '/home/me/projects/sample-app', branch: 'main' } } }),
    ];
    const p = await start(others);
    expect(notes(p)).toEqual([['only', 'docs also at work on this project: best keep each to directories of its own']]);
    const far = await r.page({ id: 'host01', tab: 'settings' });
    expect(notes(far)).toEqual([]);
    const s = await open(p, 'only');
    await s.take('some');
    s.type('only', 'src/lab');
    await s.save();
    expect(notes(p)).toEqual([]);
  });

  it('is not that the reviewer is the worker: that is said where one is chosen', async () => {
    const p = await start([sampleIteration()], { form: FORM });
    expect(notes(p)).toEqual([]);
    expect(text((await open(p, 'reviewer')).$('[data-it-alike]'))).toContain('The same agent as the worker.');
  });
});

describe('a setting', () => {
  type Change = (s: Sheet) => Promise<void> | void;
  const typed = (name: string, to: string): Change => (s) => s.type(name, to);
  it.each<[string, Change, IteratePanelEdit, string]>([
    ['name', typed('name', ' nightly '), { name: 'nightly' }, 'nightly'],
    ['setup', typed('setup', ' npm ci '), { settings: { setup: 'npm ci' } }, 'npm ci'],
    ['checks', typed('checks', 'npm test\n\n npm run lint '), { settings: { checks: ['npm test', 'npm run lint'] } }, 'npm test · 2 in all'],
    ['card', typed('card', '21:30'), { settings: { cardAt: '21:30' } }, '21:30'],
    ['quota', typed('quota', '0'), { settings: { quotaFloor: 0 } }, 'Never'],
    ['rules', typed('checkRule', 'Try 390 px.\n'), { settings: { rules: { check: 'Try 390 px.' } } }, 'Reviewer'],
    ['after', async (s) => { s.type('after', ' ./deploy.sh '); await s.press('[role="switch"]'); }, { settings: { after: './deploy.sh', afterAuto: true } }, './deploy.sh'],
    ['look', async (s) => { await s.take('capped'); s.type('per-day', '5'); }, { settings: { look: { when: 'always', perDay: 5 } } }, 'Up to 5 a day'],
    [
      'look',
      async (s) => {
        await s.take('cron');
        s.type('look-at-time', '18:00');
        await s.press('[data-day="5"]');
        s.type('look-max', '4');
      },
      { settings: { look: { when: 'cron', cron: '0 18 * * 1,2,3,4', max: 4 } } },
      'At set times · Mon, Tue, Wed, Thu 18:00',
    ],
    [
      'look',
      async (s) => {
        await s.take('cron');
        await s.press('[data-seg-value="cron"]');
        s.type('look-at-cron', '15 7 1 * *');
      },
      { settings: { look: { when: 'cron', cron: '15 7 1 * *' } } },
      'At set times · 15 7 1 * *',
    ],
    [
      'hours',
      async (s) => {
        await s.take('some');
        s.type('from', '22:00');
        s.type('to', '06:00');
        for (const d of [0, 6]) await s.press(`[data-day="${d}"]`);
        expect(text(s.$('[data-it-overnight]'))).toBe('of the next day; a night counts for the day it begins on');
        expect(text(s.$('.it-set-fields'))).toContain('Times are in UTC');
      },
      { settings: { hours: { from: '22:00', to: '06:00', days: [1, 2, 3, 4, 5] } } },
      'Mon–Fri 22:00–06:00',
    ],
    ['merge', async (s) => { await s.take('paths'); s.type('paths', ' src/lab/ \n\nsrc/list.ts'); }, { settings: { merge: 'paths', paths: ['src/lab/', 'src/list.ts'] } }, 'Documents and 2 listed'],
    ['only', async (s) => { await s.take('some'); s.type('only', ' src/lab/ \n'); }, { settings: { only: ['src/lab/'] } }, 'Only src/lab'],
    [
      'worker',
      async (s) => {
        await s.press('[id$="-worker"]');
        await s.press('[data-agent="beta"]');
        s.type('worker-model', 'large');
        await s.press('[data-seg-value="high"]');
      },
      { roles: { worker: { follow: false, agent: 'beta', model: 'large', effort: 'high' } } },
      'beta · large · high',
    ],
    [
      'reviewer',
      async (s) => {
        await s.press('[id$="-reviewer"]');
        await s.press('[data-agent="alpha"]');
        await s.press('[data-seg-value="own"]');
        s.type('reviewer-effort', 'minimal');
      },
      { roles: { reviewer: { follow: false, agent: 'alpha', effort: 'minimal' } } },
      'alpha · minimal',
    ],
  ])('that is filled in (%s) is saved by its button, and nothing else with it', async (id, change, edit, says) => {
    const p = await start();
    const s = await open(p, id);
    await change(s);
    await settle();
    expect(sent()).toEqual([]);
    await s.save();
    expect(sent()).toEqual([edit]);
    expect([s.there(), value(p, id).replace(/ \(.*\)$/, ''), document.activeElement === row(p, id)]).toEqual([false, says, true]);
    expect(p.component.unsaved!()).toBeNull();
  });

  it.each<[string, string, Partial<IterateSettings>, IteratePanelEdit, string]>([
    ['look', 'always', { look: { when: 'always', perDay: 3 } }, { settings: { look: { when: 'always' } } }, 'All the time'],
    ['look', 'never', {}, { settings: { look: { when: 'never' } } }, 'Never'],
    ['hours', 'all', { hours: { from: '09:00', to: '18:00' } }, { settings: { hours: null } }, 'Around the clock'],
    ['lines', '3', {}, { settings: { lines: 3 } }, '3 jobs'],
    ['lines', '1', { lines: 2 }, { settings: { lines: 1 } }, '1 job'],
    ['check', 'none', {}, { settings: { verify: 'none' } }, 'None'],
    ['check', 'all', { verify: 'some' }, { settings: { verify: 'all' } }, 'Every job'],
    ['merge', 'ask', { merge: 'paths', paths: ['src/lab'] }, { settings: { merge: 'ask' } }, 'Nothing, all waits for me'],
    ['only', 'all', { only: ['src/lab'] }, { settings: { only: [] } }, 'Whole project'],
  ])('that is a choice (%s: %s) is saved as it is taken', async (id, choice, over, edit, says) => {
    const p = await withSettings(over);
    const s = await open(p, id);
    expect(s.taken()).not.toBe(choice);
    await s.take(choice);
    expect(sent()).toEqual([edit]);
    expect([s.there(), value(p, id), document.activeElement === row(p, id)]).toEqual([false, says, true]);
  });

  it('keeps the listed places for when they are wanted again', async () => {
    const p = await withSettings({ merge: 'paths', paths: ['src/lab'] });
    await (await open(p, 'merge')).take('docs');
    expect(there()).toMatchObject({ merge: 'docs', paths: ['src/lab'] });
    const s = await open(p, 'merge');
    expect(text(s.el)).toContain('Accepted work goes into main.');
    await s.take('paths');
    expect(s.field('paths')).toBe('src/lab');
  });

  it('is let go when what is there is taken once more, or saved as it was', async () => {
    const p = await withSettings({ checks: ['npm test'] });
    await (await open(p, 'check')).take('all');
    await (await open(p, 'checks')).save();
    expect([sent(), isOpen()]).toEqual([[], false]);
  });

  it('forgets a rule and a command that are emptied, and what was on for that command', async () => {
    const p = await withSettings({ rules: { work: 'Run the tests.', check: 'Try 390 px.' }, after: './deploy.sh', afterAuto: true });
    const rules = await open(p, 'rules');
    expect(rules.field('workRule')).toBe('Run the tests.');
    rules.type('workRule', ' ');
    await rules.save();
    const after = await open(p, 'after');
    const auto = (): Array<string | boolean | null> => [after.$('[role="switch"]')!.getAttribute('aria-checked'), after.$<HTMLButtonElement>('[role="switch"]')!.disabled];
    expect(auto()).toEqual(['true', false]);
    after.type('after', '');
    await settle();
    expect(auto()).toEqual(['false', true]);
    await after.save();
    expect(sent()).toEqual([{ settings: { rules: { check: 'Try 390 px.' } } }, { settings: { after: '', afterAuto: false } }]);
    expect(there()).not.toHaveProperty('after');
    expect(there()).not.toHaveProperty('afterAuto');
  });

  it('says of the command for once work is in what matters, and where the rest is', async () => {
    const p = await start();
    const s = await open(p, 'after');
    expect(text(s.$('.it-set-say'))).toBe('If it fails the iteration pauses; it has 30 minutes. Where it runs, and as whom');
    expect(s.$<HTMLAnchorElement>('.it-set-say a')?.href).toMatch(/\/docs\/iterations\.md#a-command-once-work-is-in$/);
    expect(s.$('.it-set-say a')?.getAttribute('rel')).toBe('noopener');
  });

  it('leaves the model alone when the same agent is chosen again, and follows the default once told to', async () => {
    const follow = { choice: { follow: true as const }, now: { agent: 'alpha' } };
    const own = { choice: { follow: false as const, agent: 'beta', model: 'small', effort: 'high' }, now: { agent: 'beta' } };
    const p = await start([sampleIteration({ roles: { main: follow, worker: own, reviewer: follow } })]);
    const s = await open(p, 'worker');
    expect(text(s.el)).toContain('A changed agent starts with the next job.');
    await s.press('[id$="-worker"]');
    await s.press('[data-agent="beta"]');
    expect([s.field('worker-model'), p.component.unsaved!()]).toEqual(['small', null]);
    await s.press('[id$="-worker"]');
    await s.press('[data-agent=""]');
    expect(s.$('[id$="-worker-model"]')).toBeNull();
    await s.save();
    expect(sent()).toEqual([{ roles: { worker: { follow: true } } }]);
  });

  it('marks the agents of a machine that cannot be reached, and lets them be chosen', async () => {
    const p = await start([sampleIteration({ row: { project: { host: 'myhost', dir: '/srv/app', branch: 'main' } } })], {
      form: { agents: [{ id: 'alpha' }, { id: 'gamma', host: 'myhost' }] },
      offline: [{ name: 'myhost', since: 1 }],
    });
    const s = await open(p, 'main');
    await s.save();
    expect([s.bad(), sent()]).toEqual(['Main agent: choose one on the project’s machine.', []]);
    await s.press('[id$="-main"]');
    expect(text(s.$('.launch-group.off .launch-host'))).toContain('offline since');
    await s.press('[data-agent="gamma"]');
    expect([text(s.$('.ap-chosen')), s.bad()]).toEqual(['gamma', '']);
  });

  it('is not needed of the reviewer where no job is checked, and can be chosen for when there is one', async () => {
    const p = await withSettings({ verify: 'none' }, FORM);
    expect([value(p, 'reviewer'), row(p, 'reviewer').classList.contains('is-idle'), row(p, 'worker').classList.contains('is-idle')]).toEqual(['Not needed', true, false]);
    const s = await open(p, 'reviewer');
    expect(text(s.el)).toContain('No job is checked now');
    await s.press('[id$="-reviewer"]');
    await s.press('[data-agent="beta"]');
    await s.save();
    expect([sent(), value(p, 'reviewer')]).toEqual([[{ roles: { reviewer: { follow: false, agent: 'beta' } } }], 'Not needed']);
    await (await open(p, 'check')).take('all');
    expect(value(p, 'reviewer')).toBe('beta');
  });
});

describe('a setting that is not filled in right', () => {
  it.each<[string, (s: Sheet) => Promise<void> | void, string]>([
    ['look', async (s) => { await s.take('capped'); }, 'Write a number from 1 to 50.'],
    ['look', async (s) => { await s.take('capped'); s.type('per-day', '51'); }, 'Write a number from 1 to 50.'],
    ['look', async (s) => { await s.take('cron'); s.type('look-max', '40'); }, 'Lined up after that, at most: write a number from 1 to 20'],
    ['look', async (s) => { await s.take('cron'); await s.press('[data-seg-value="cron"]'); s.type('look-at-cron', ' '); }, 'Say when: minute, hour'],
    ['hours', async (s) => { await s.take('some'); s.type('to', ''); }, 'Fill in both ends of the hours.'],
    ['hours', async (s) => { await s.take('some'); s.type('to', '09:00'); }, 'The hours begin and end at the same time.'],
    ['merge', async (s) => { await s.take('paths'); }, 'List at least one file or directory'],
    ['merge', async (s) => { await s.take('paths'); s.type('paths', 'src/lab\n../other'); }, '../other: write a file or a directory inside the project'],
    ['only', async (s) => { await s.take('some'); }, 'Write at least one file or directory'],
    ['only', async (s) => { await s.take('some'); s.type('only', 'src/lab\n/etc'); }, '/etc: write a file or a directory inside the project'],
    ['checks', (s) => s.type('checks', Array.from({ length: 21 }, (_, i) => `check ${i}`).join('\n')), '20 lines at most.'],
    ['name', (s) => s.type('name', ' '), 'It needs a name.'],
    ['card', (s) => s.type('card', ''), 'Say at what time.'],
    ['quota', (s) => s.type('quota', '95'), 'Write a number from 0 to 90.'],
  ])('(%s) says so beside it and is not saved', async (id, change, says) => {
    const p = await start();
    const s = await open(p, id);
    await change(s);
    await s.save();
    expect(s.bad()).toContain(says);
    expect([sent(), s.there(), s.$('.it-set-bad')!.getAttribute('role')]).toEqual([[], true, 'alert']);
    expect(s.el.contains(document.activeElement)).toBe(true);
  });

  it('says so of half a time too, which the page is told nothing of', async () => {
    const p = await start();
    const s = await open(p, 'quota');
    Object.defineProperty(s.$('[id$="-quota"]')!, 'validity', { value: { badInput: true } });
    await s.save();
    expect([s.bad(), sent()]).toEqual(['This is not filled in completely.', []]);
    await escape();
    // Another choice has no use for what is half typed beside this one.
    const look = await open(p, 'look');
    await look.take('capped');
    Object.defineProperty(look.$('[id$="-per-day"]')!, 'validity', { value: { badInput: true } });
    await look.take('never');
    expect(sent()).toEqual([{ settings: { look: { when: 'never' } } }]);
  });
});

describe('a setting that could not be saved', () => {
  const refuses = (error: string): void => void (r.panel.edit = async () => ({ ok: false, error }));

  it('stays open with the reason and with what was typed', async () => {
    const p = await start();
    refuses('the disk is full');
    const s = await open(p, 'checks');
    s.type('checks', 'npm test');
    await s.save();
    expect([s.there(), s.notice(), s.field('checks'), value(p, 'checks')]).toEqual([true, 'the disk is full', 'npm test', 'None']);
    expect(p.component.unsaved!()).not.toBeNull();
  });

  it('has the choice back where it was, with the reason on the one that was taken', async () => {
    const p = await start();
    refuses('the reviewer is on another machine');
    const s = await open(p, 'check');
    await s.take('some');
    expect([s.there(), s.taken(), s.hint('some'), value(p, 'check'), p.component.unsaved!()]).toEqual([true, 'all', 'the reviewer is on another machine', 'Every job', null]);
    expect(text(s.$('[role="alert"]'))).toBe('the reviewer is on another machine');
  });

  it('is not sent while it cannot be told whether it was changed elsewhere', async () => {
    const p = await start();
    const s = await open(p, 'rules');
    s.type('workRule', 'mine');
    elsewhere({ rules: { work: 'theirs' } });
    r.breaks('/api/iterate/one');
    await s.save();
    expect([sent(), s.notice(), s.field('workRule')]).toEqual([[], expect.stringContaining('HTTP 500'), 'mine']);
    r.breaks();
    await s.save();
    expect([sent(), s.notice()]).toEqual([[], expect.stringContaining('It was just changed elsewhere')]);
  });

  it('stays open for what was typed while it was on its way, which is saved after it', async () => {
    const p = await start();
    const s = await open(p, 'checks');
    s.type('checks', 'npm test');
    s.$('[data-it-act="save"]')!.click();
    s.type('checks', 'npm test\nnpm run lint');
    await settle();
    expect([sent(), s.there(), s.field('checks'), s.notice()]).toEqual([[{ settings: { checks: ['npm test'] } }], true, 'npm test\nnpm run lint', '']);
    await s.save();
    expect([there().checks, isOpen()]).toEqual([['npm test', 'npm run lint'], false]);
  });

  it('is one save however often the button is pressed', async () => {
    const p = await start();
    const s = await open(p, 'checks');
    s.type('checks', 'npm test');
    const button = s.$('[data-it-act="save"]')!;
    button.click();
    button.click();
    await escape();
    await settle();
    expect([sent().length, isOpen(), asked()]).toEqual([1, false, null]);
  });
});

describe('the settings two windows have open', () => {
  it('are not written over by the one that saves last: it is told what is set now, and then changes only what was changed there', async () => {
    const a = await start();
    const b = await r.page({ id: 'abc123', tab: 'settings' });
    const [mine, theirs] = [await open(b, 'rules'), await open(a, 'rules')];
    mine.type('checkRule', 'Try 390 px.');
    theirs.type('workRule', 'Run the tests.');
    await theirs.save();
    await mine.save();
    expect(sent()).toHaveLength(1);
    expect(mine.notice()).toContain('It was just changed elsewhere, and is now:');
    expect(mine.notice()).toContain('For every job: Run the tests.');
    // What was not touched here is theirs already; what was typed is as it was.
    expect([mine.field('workRule'), mine.field('checkRule')]).toEqual(['Run the tests.', 'Try 390 px.']);
    await mine.save();
    expect(there().rules).toEqual({ work: 'Run the tests.', check: 'Try 390 px.' });
    expect([mine.there(), value(b, 'rules')]).toEqual([false, 'Worker, Reviewer']);
  });

  it('tell of a choice on the choice that was taken, which is then taken by pressing it again', async () => {
    const p = await start();
    const s = await open(p, 'check');
    elsewhere({ verify: 'none' });
    await s.take('some');
    expect([sent(), s.there(), s.taken(), s.hint('some')]).toEqual([[], true, 'none', 'Just changed elsewhere to “None”. Tap again to have this instead.']);
    // The row behind is as it is by now.
    expect(value(p, 'check')).toBe('None');
    await s.take('some');
    expect([sent(), isOpen()]).toEqual([[{ settings: { verify: 'some' } }], false]);
  });

  it('ask once more when it was changed once more', async () => {
    const p = await start();
    const s = await open(p, 'quota');
    s.type('quota', '50');
    elsewhere({ quotaFloor: 10 });
    await s.save();
    expect(s.notice()).toContain('10%');
    elsewhere({ quotaFloor: 20 });
    await s.save();
    expect([sent(), s.notice(), s.field('quota')]).toEqual([[], expect.stringContaining('20%'), '50']);
    await s.save();
    expect(there().quotaFloor).toBe(50);
  });

  it('say nothing of what was changed beside it, and leave it alone', async () => {
    const p = await start();
    const s = await open(p, 'checks');
    s.type('checks', 'npm test');
    elsewhere({ quotaFloor: 77, rules: { work: 'theirs' } });
    await s.save();
    expect(sent()).toEqual([{ settings: { checks: ['npm test'] } }]);
    expect(there()).toMatchObject({ quotaFloor: 77, rules: { work: 'theirs' }, checks: ['npm test'] });
    expect([isOpen(), value(p, 'quota')]).toEqual([false, '77%']);
  });

  it('have nothing to ask about when both set the same', async () => {
    const p = await start();
    const s = await open(p, 'lines');
    elsewhere({ lines: 2 });
    await s.take('2');
    expect([sent(), isOpen(), value(p, 'lines')]).toEqual([[], false, '2 jobs']);
  });

  it('can be taken as they are now', async () => {
    const p = await start();
    const s = await open(p, 'rules');
    s.type('workRule', 'mine');
    elsewhere({ rules: { work: 'theirs' } });
    await s.save();
    await s.press('[data-it-act="reload"]');
    expect([s.field('workRule'), s.notice(), p.component.unsaved!(), sent()]).toEqual(['theirs', '', null, []]);
    s.type('workRule', 'theirs, and more');
    await s.save();
    expect(there().rules).toEqual({ work: 'theirs, and more' });
  });

  it('show in an open sheet what is set by now where nobody typed, and keep what was typed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const p = await start();
    const hear = async (over: Partial<IterateSettings>): Promise<void> => {
      elsewhere(over);
      vi.advanceTimersByTime(10_000);
      await settle();
    };
    const s = await open(p, 'checks');
    await hear({ checks: ['theirs'] });
    expect([s.field('checks'), p.component.unsaved!()]).toEqual(['theirs', null]);
    s.type('checks', 'mine');
    await hear({ checks: ['theirs, later'] });
    expect([s.field('checks'), value(p, 'checks')]).toEqual(['mine', 'theirs, later']);
    await s.save();
    expect([sent(), s.notice()]).toEqual([[], expect.stringContaining('theirs, later')]);
    await s.save();
    expect(there().checks).toEqual(['mine']);
  });
});

describe('leaving a setting', () => {
  const ways: Array<[string, (s: Sheet) => Promise<void>]> = [
    ['a press beside it', async () => { document.querySelector<HTMLElement>('.it-set-over')!.click(); await settle(); }],
    ['Escape', escape],
    ['its ×', async () => { document.querySelector<HTMLElement>('.it-set-over .fh-dialog-close')!.click(); await settle(); }],
    ['going back', async () => { history.back(); await new Promise((done) => setTimeout(done, 20)); }],
  ];

  it.each(ways)('by %s asks first when something typed is not saved, and goes on with it', async (_way, leave) => {
    const p = await start();
    const s = await open(p, 'checks');
    s.type('checks', 'npm test');
    expect(p.component.unsaved!()).toBe('Discard the unsaved changes to sample-app?');
    await leave(s);
    expect([s.there(), text(document.querySelector('.fh-dialog-foot')?.parentElement)]).toEqual([true, expect.stringContaining('Discard the unsaved changes to Checks before the merge?')]);
    await answer('cancel');
    expect([s.there(), s.field('checks'), s.el.contains(document.activeElement)]).toEqual([true, 'npm test', true]);
    await leave(s);
    await answer('confirm');
    expect([isOpen(), p.component.unsaved!(), sent(), document.activeElement === row(p, 'checks')]).toEqual([false, null, [], true]);
    expect(value(p, 'checks')).toBe('None');
  });

  it.each(ways)('by %s asks nothing when nothing is typed, or it was put back', async (_way, leave) => {
    const p = await start();
    const s = await open(p, 'checks');
    s.type('checks', 'npm test');
    s.type('checks', '');
    await leave(s);
    expect([isOpen(), asked(), document.activeElement === row(p, 'checks')]).toEqual([false, null, true]);
  });

  it('asks from a phone’s sheet too, and once however often one goes back', async () => {
    onPhone();
    const overlays = new OverlayManager();
    onTestFinished(() => overlays.dispose());
    const p = await start([sampleIteration()], { overlays });
    const s = await open(p, 'name');
    expect(s.el.closest('.fh-sheet')?.querySelector('.fh-sheet-title')?.textContent).toBe('Name');
    s.type('name', 'nightly');
    const back = async (): Promise<void> => {
      history.back();
      await new Promise((done) => setTimeout(done, 20));
    };
    await back();
    await back();
    expect(document.querySelectorAll('.fh-dialog')).toHaveLength(1);
    // Escape answers what was asked last, and only that.
    overlays.handleEscape();
    await settle();
    expect([asked(), s.there(), s.field('name')]).toEqual([null, true, 'nightly']);
    overlays.handleEscape();
    await answer('confirm');
    expect([isOpen(), overlays.size, document.activeElement === row(p, 'name')]).toEqual([false, 0, true]);
  });

  it('leaves nothing behind when the iteration is deleted or its page is closed meanwhile', async () => {
    const p = await start();
    await open(p, 'checks');
    p.component.dispose();
    expect([isOpen(), document.querySelector('.fh-dialog-backdrop')]).toEqual([false, null]);
  });

  it('has the page’s tab say that something is not saved', async () => {
    const p = await start();
    const s = await open(p, 'checks');
    const dot = (): boolean => p.$('[data-tab-id="settings"]')!.outerHTML.includes('dirty');
    expect(dot()).toBe(false);
    s.type('checks', 'npm test');
    expect(dot()).toBe(true);
    s.type('checks', '');
    expect(dot()).toBe(false);
    await escape();
    // A choice that was taken and not saved is none: it is back where it was.
    const choice = await open(p, 'check');
    elsewhere({ verify: 'none' });
    await choice.take('some');
    expect([choice.there(), dot(), p.component.unsaved!()]).toEqual([true, false, null]);
  });
});

describe('the settings without a mouse', () => {
  it('are buttons that say what they are and what is set, each opening its own', async () => {
    const p = await start();
    const rows = p.all('.it-set-row');
    expect(rows).toHaveLength(17);
    for (const el of rows) expect([el.tagName, el.getAttribute('aria-haspopup'), (el as HTMLButtonElement).disabled, el.getAttribute('tabindex')]).toEqual(['BUTTON', 'dialog', false, null]);
    expect(text(row(p, 'check'))).toBe('What is checked Every job');
    for (const el of rows) {
      el.click();
      await settle();
      const dialog = document.querySelector('[role="dialog"]')!;
      const title = document.getElementById(dialog.getAttribute('aria-labelledby')!)!;
      expect([text(title).length > 0, dialog.contains(document.activeElement)]).toEqual([true, true]);
      await escape();
      expect(document.activeElement).toBe(el);
    }
  });

  it('begin at what is chosen, and at the field where there is one to fill in', async () => {
    const p = await withSettings({ verify: 'some' });
    await open(p, 'check');
    expect((document.activeElement as HTMLElement).dataset.radioValue).toBe('some');
    await escape();
    const s = await open(p, 'name');
    expect(document.activeElement).toBe(s.$('[id$="-name"]'));
  });
});

describe('the settings of a new one', () => {
  const DIR = '/home/me/projects/app';
  const fresh = async (details: IteratePanelDetail[] = [], form: Partial<IteratePanelForm> = FORM): Promise<Page> => {
    r = await rig({ form });
    for (const d of details) r.panel.put(d);
    return r.page({});
  };
  const create = (p: Page): Promise<void> => p.tap('[data-it-act="create"]');
  /** What the gateway was sent, each time. */
  const made = (): IteratePanelNew[] => r.panel.calls.map((c) => JSON.parse(c.slice('new - '.length)) as IteratePanelNew);
  const rows = (p: Page): Record<string, string> => Object.fromEntries(p.all('.it-set-row').map((e) => [e.dataset.groupItem!, value(p, e.dataset.groupItem!)]));
  const fill = async (p: Page, id: string, change: (s: Sheet) => Promise<void> | void): Promise<void> => {
    const s = await open(p, id);
    await change(s);
    await s.save();
  };

  it('are the same rows, under the directory and the direction, with nothing folded and nothing else to read', async () => {
    const p = await fresh([sampleIteration()], {});
    const there = await r.page({ id: 'abc123', tab: 'settings' });
    const groups = (of: Page) => of.all('.fh-mgroup-section').map((g) => [text(g.querySelector('.fh-mgroup-head')), [...g.querySelectorAll('.it-set-row')].map((e) => text(e.querySelector('.fh-mgroup-label')))]);
    expect(groups(p)).toHaveLength(5);
    expect(groups(p)).toEqual(groups(there));
    expect({ ...rows(p), name: '' }).toEqual({ ...rows(there), name: '' });
    expect(p.all('.fh-fld-label, .fh-mgroup-head').map(text)).toEqual(['How jobs are done', 'Project directory', 'Direction', 'Who does it', 'Pace', 'What gets in', 'Project commands', 'Other']);
    expect(p.$<HTMLTextAreaElement>('#it-new-direction')!.placeholder).toBe('Leave it empty and the main agent drafts it');
    expect(p.all('details, .fh-mgroup-note')).toEqual([]);
    expect(p.all('.tp-hint').map(text)).toEqual(['Each job in a copy of its own, then checked and merged. Needs a git repository.', 'A directory in a git repository.']);
    expect(changed(p)).toEqual([]);
  });

  it('can all be set, go nowhere before it is made, and are what it is then made with', async () => {
    const p = await fresh();
    p.type('#it-new-dir', DIR);
    p.type('#it-new-direction', 'Start with the tests.');
    const read = r.asked('/api/iterate/').length;
    await fill(p, 'main', (s) => s.chooseAgent('main', 'beta'));
    await fill(p, 'worker', async (s) => { await s.chooseAgent('worker', 'beta'); s.type('worker-model', 'large'); await s.press('[data-seg-value="high"]'); });
    await fill(p, 'reviewer', (s) => s.chooseAgent('reviewer', 'alpha'));
    await fill(p, 'look', async (s) => { await s.take('cron'); s.type('look-at-time', '18:00'); s.type('look-max', '4'); });
    await fill(p, 'hours', async (s) => { await s.take('some'); s.type('from', '22:00'); s.type('to', '06:00'); });
    await (await open(p, 'lines')).take('2');
    await (await open(p, 'check')).take('some');
    await fill(p, 'merge', async (s) => { await s.take('paths'); s.type('paths', ' src/lab \n\nweb'); });
    await fill(p, 'only', async (s) => { await s.take('some'); s.type('only', 'src/lab'); });
    await fill(p, 'rules', (s) => { s.type('workRule', 'Run the tests.'); s.type('checkRule', 'Try 390 px.'); });
    await fill(p, 'setup', (s) => s.type('setup', ' npm ci '));
    await fill(p, 'checks', (s) => s.type('checks', 'npm test\nnpm run lint'));
    await fill(p, 'after', async (s) => { s.type('after', './deploy.sh'); await s.press('[role="switch"]'); });
    await fill(p, 'name', (s) => s.type('name', ' nightly '));
    await fill(p, 'card', (s) => s.type('card', '21:30'));
    await fill(p, 'quota', (s) => s.type('quota', '0'));
    expect([r.panel.calls, r.asked('/api/iterate/').length]).toEqual([[], read]);
    expect(changed(p)).toHaveLength(16);
    const shown = rows(p);
    await create(p);
    expect(made()).toEqual([
      {
        dir: DIR,
        name: 'nightly',
        direction: 'Start with the tests.',
        roles: { main: { follow: false, agent: 'beta' }, worker: { follow: false, agent: 'beta', model: 'large', effort: 'high' }, reviewer: { follow: false, agent: 'alpha' } },
        settings: {
          look: { when: 'cron', cron: '0 18 * * 1-5', max: 4 }, hours: { from: '22:00', to: '06:00' }, lines: 2, verify: 'some', merge: 'paths', paths: ['src/lab', 'web'], only: ['src/lab'],
          rules: { work: 'Run the tests.', check: 'Try 390 px.' }, setup: 'npm ci', checks: ['npm test', 'npm run lint'], after: './deploy.sh', afterAuto: true, cardAt: '21:30', quotaFloor: 0,
        },
      },
    ]);
    expect(rows(await r.page({ id: 'new000', tab: 'settings' }))).toEqual(shown);
  });

  it('are what was chosen last, without what was tried on the way there', async () => {
    const p = await fresh();
    p.type('#it-new-dir', DIR);
    const tries: Array<[string, (s: Sheet) => Promise<void>, string]> = [
      ['merge', async (s) => { await s.take('paths'); s.type('paths', '../other'); }, 'docs'],
      ['only', async (s) => { await s.take('some'); s.type('only', '/etc'); }, 'all'],
      ['hours', async (s) => { await s.take('some'); s.type('to', ''); }, 'all'],
      ['look', async (s) => { await s.take('capped'); s.type('per-day', '99'); }, 'never'],
    ];
    for (const [id, half, then] of tries) {
      const s = await open(p, id);
      await half(s);
      await s.save();
      expect([id, s.there(), s.bad() !== '']).toEqual([id, true, true]);
      await s.take(then);
      expect([id, isOpen()]).toEqual([id, false]);
    }
    expect(changed(p)).toEqual(['look']);
    await create(p);
    expect(made()[0]!.settings).toEqual({ merge: 'docs', quotaFloor: 30, cardAt: '09:00', checks: [], look: { when: 'never' } });
  });

  it('have the directory for a name until there is one, as if nobody had chosen it', async () => {
    const p = await fresh();
    const name = (): Array<string | boolean> => [value(p, 'name'), changed(p).includes('name')];
    expect(name()).toEqual(['As the project', false]);
    for (const [dir, says] of [[DIR, 'app'], ['~/projects/other/', 'other']] as const) {
      p.type('#it-new-dir', dir);
      expect(name()).toEqual([says, false]);
    }
    const s = await open(p, 'name');
    expect([s.field('name'), s.$<HTMLInputElement>('#it-new-name')!.placeholder]).toEqual(['', 'The project’s name if left empty']);
    s.type('name', 'nightly');
    await s.save();
    expect(name()).toEqual(['nightly', true]);
    await fill(p, 'name', (again) => again.type('name', ' '));
    expect(name()).toEqual(['other', false]);
    await create(p);
    expect(made()[0]).not.toHaveProperty('name');
  });

  it('are all there still when it could not be made, with the reason, and go with the next try', async () => {
    const p = await fresh();
    p.type('#it-new-dir', '/home/me/not-a-repo');
    p.type('#it-new-direction', 'Start with the tests.');
    await (await open(p, 'lines')).take('3');
    await fill(p, 'worker', (s) => s.chooseAgent('worker', 'beta'));
    const shown = rows(p);
    await create(p);
    expect(text(p.$('.it-noticebar'))).toContain('/home/me/not-a-repo is not in a git repository');
    expect([rows(p), p.$<HTMLTextAreaElement>('#it-new-direction')!.value]).toEqual([shown, 'Start with the tests.']);
    expect([p.close.mock.calls.length, p.component.unsaved!()]).toEqual([0, 'Discard this new iteration?']);
    p.type('#it-new-dir', DIR);
    await create(p);
    expect(made()[1]).toMatchObject({ dir: DIR, direction: 'Start with the tests.', roles: { worker: { follow: false, agent: 'beta' } }, settings: { lines: 3 } });
  });

  it('are something to lose once one is not as it was, in the open sheet too', async () => {
    const p = await fresh();
    await (await open(p, 'check')).take('some');
    expect(p.component.unsaved!()).toBe('Discard this new iteration?');
    await (await open(p, 'check')).take('all');
    expect(p.component.unsaved!()).toBeNull();
    const s = await open(p, 'checks');
    s.type('checks', 'npm test');
    expect(p.component.unsaved!()).toBe('Discard this new iteration?');
    await escape();
    await answer('confirm');
    expect([isOpen(), value(p, 'checks'), p.component.unsaved!(), document.activeElement === row(p, 'checks')]).toEqual([false, 'None', null, true]);
  });

  it('say of an agent only what holds for one that has not begun', async () => {
    const p = await fresh();
    expect(text((await open(p, 'worker')).el)).not.toContain('starts with the next job');
    await escape();
    await (await open(p, 'check')).take('none');
    expect(value(p, 'reviewer')).toBe('Not needed');
    expect(text((await open(p, 'reviewer')).el)).toContain('No job is checked now');
  });
});

describe('daily token budget setting', () => {
  it('shows today usage with incomplete marker in collapsed row, rejects 0, and confirms when lowering to or below today usage', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 5, 10, 12, 0, 0), shouldAdvanceTime: true });
    const p = await start([
      sampleIteration({
        settings: { ...DEFAULT_ITERATE_SETTINGS, dailyTokenBudget: 100_000 },
        spent: {
          since: Date.UTC(2026, 5, 10, 8, 0, 0),
          roles: {},
          daily: [{ day: '2026-06-10', spent: { turns: 2, agents: 1, tokens: { total: 60_000, input: 40_000, output: 20_000, cacheRead: 0, cacheWrite: 0 }, tokensShort: true } }],
        },
      }),
    ]);
    expect(value(p, 'budget')).toBe('Today at least 60,000 / 100,000');
    setLocale('zh-CN');
    expect(value(p, 'budget')).toBe('今天至少用 60,000 / 100,000');
    setLocale('en');

    const s = await open(p, 'budget');
    s.type('budget', '0');
    await s.save();
    expect(sent()).toEqual([]);
    expect(isOpen()).toBe(true);

    s.type('budget', '50000');
    await settle();
    expect(s.$('[data-it-budget-lower]')).not.toBeNull();
    await s.save();
    expect(asked()).not.toBeNull();
    expect(sent()).toEqual([]);
    await answer('cancel');
    expect(sent()).toEqual([]);

    await s.save();
    await answer('confirm');
    expect(sent()).toEqual([{ settings: { dailyTokenBudget: 50_000 } }]);
    expect(there().dailyTokenBudget).toBe(50_000);

    const clear = await open(p, 'budget');
    clear.type('budget', '');
    await clear.save();
    expect(sent().at(-1)).toEqual({ settings: { dailyTokenBudget: null } });
  });

  it.each<
    [
      string,
      Partial<IterateSettings>,
      IteratePanelDetail['spent'],
      string,
      string,
    ]
  >([
    [
      'uncapped with all tokens unreported today',
      {},
      { since: Date.UTC(2026, 5, 10, 8, 0, 0), roles: {}, daily: [{ day: '2026-06-10', spent: { turns: 1, agents: 1, tokensShort: true } }] },
      'Today at least 0 · Unlimited',
      '今天至少用 0 · 不限制',
    ],
    [
      'uncapped with no daily record today',
      {},
      { since: Date.UTC(2026, 5, 10, 8, 0, 0), roles: {}, daily: [] },
      'Unlimited',
      '不限制',
    ],
    [
      'uncapped with complete zero reported today',
      {},
      {
        since: Date.UTC(2026, 5, 10, 8, 0, 0),
        roles: {},
        daily: [{ day: '2026-06-10', spent: { turns: 1, agents: 1, tokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }],
      },
      'Unlimited',
      '不限制',
    ],
    [
      'uncapped with complete positive usage today',
      {},
      {
        since: Date.UTC(2026, 5, 10, 8, 0, 0),
        roles: {},
        daily: [{ day: '2026-06-10', spent: { turns: 1, agents: 1, tokens: { total: 4, input: 3, output: 1, cacheRead: 0, cacheWrite: 0 } } }],
      },
      'Today 4 · Unlimited',
      '今天已用 4 · 不限制',
    ],
    [
      'uncapped with partial positive usage today',
      {},
      {
        since: Date.UTC(2026, 5, 10, 8, 0, 0),
        roles: {},
        daily: [{ day: '2026-06-10', spent: { turns: 2, agents: 1, tokens: { total: 4, input: 3, output: 1, cacheRead: 0, cacheWrite: 0 }, tokensShort: true } }],
      },
      'Today at least 4 · Unlimited',
      '今天至少用 4 · 不限制',
    ],
    [
      'capped with all tokens unreported today',
      { dailyTokenBudget: 100 },
      { since: Date.UTC(2026, 5, 10, 8, 0, 0), roles: {}, daily: [{ day: '2026-06-10', spent: { turns: 1, agents: 1, tokensShort: true } }] },
      'Today at least 0 / 100',
      '今天至少用 0 / 100',
    ],
  ])('formats collapsed budget row for %s in both locales', async (_case, over, spent, enText, zhText) => {
    vi.useFakeTimers({ now: Date.UTC(2026, 5, 10, 12, 0, 0), shouldAdvanceTime: true });
    const p = await start([sampleIteration({ settings: { ...DEFAULT_ITERATE_SETTINGS, ...over }, spent })]);
    expect(value(p, 'budget')).toBe(enText);
    expect(changed(p).includes('budget')).toBe(over.dailyTokenBudget !== undefined);
    setLocale('zh-CN');
    expect(value(p, 'budget')).toBe(zhText);
  });
});
