import type { IterateSettings, IterateSettingsChange, Role } from '../../../../../core/iterate.js';
import { whole } from '../../../../../core/iterate-tally.js';
import { projectPath } from '../../../../../core/project-path.js';
import type { IteratePanelEdit } from '../../../../workbench.js';
import { html, type TemplateResult } from '../../base/html.js';
import { type GroupedListItem, renderGroupedList } from '../../components/index.js';
import { getLocale, type Locale, t as tr, type MessageKey } from '../../i18n/index.js';
import type { CheckRule } from './check.js';
import { agentOf, defaultName, type IterateFormValues, kindValues, LINES, linesOf, roleChoice, settingsOf, settingValues } from './form.js';
import {
  afterFields,
  agentFields,
  cappedField,
  dailyBudgetField,
  type FieldProblem,
  type FieldView,
  hoursField,
  lineField,
  linesField,
  parseBudget,
  quotaField,
  ruleField,
  ruleFields,
  type SettingsNow,
  timeField,
  timesField,
  todayBudgetStatus,
} from './setting-fields.js';
import { hoursText, isCount, lookText, PER_DAY, whenProblem } from './when-fields.js';
import { inZone, stamp } from './when.js';

/**
 * What an iteration can be told, a row each: what the row says, what the sheet it opens has, and what a change
 * of it sends. One that is there and one that is being made have the same; where a change goes is not known here
 * (`SettingsHost` in `setting-sheet.ts`).
 */

/** One of a few answers. Without `fields` it is saved as it is taken. */
export interface SettingChoice {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly warn?: true;
  readonly set: Partial<IterateFormValues>;
  readonly fields?: (view: FieldView) => TemplateResult;
}

export interface Setting {
  readonly id: string;
  readonly name: MessageKey;
  /** Over its sheet, where the row's name says too little by itself. */
  readonly title?: MessageKey;
  readonly text: (now: SettingsNow) => string;
  /** All of what is set, where the row has the beginning or a count. */
  readonly whole?: (now: SettingsNow) => string;
  /** What is set is something to be run. */
  readonly code?: (values: IterateFormValues) => boolean;
  /** Whether it is as it is for everybody who changed nothing; by what the row says, unless told here. */
  readonly untouched?: (now: SettingsNow) => boolean;
  readonly idle?: (values: IterateFormValues) => boolean;
  readonly note?: (now: SettingsNow) => GroupedListItem['note'];
  readonly choices?: (now: SettingsNow) => readonly SettingChoice[];
  readonly chosen?: (values: IterateFormValues) => string;
  readonly fields?: (view: FieldView) => TemplateResult;
  /** One sentence under it all. */
  readonly foot?: (now: SettingsNow) => string | TemplateResult;
  /** `choice`: the one that is taken, where there are some. */
  readonly problem?: (values: IterateFormValues, now: SettingsNow, choice?: string) => FieldProblem | undefined;
  /** Optional confirmation prompt shown before saving a high-impact change. */
  readonly confirm?: (values: IterateFormValues, now: SettingsNow) => { readonly title: string; readonly body: string; readonly confirmLabel: string } | undefined;
  readonly edit: (values: IterateFormValues) => IteratePanelEdit;
  /** What is sent together and still is several things: whoever changes one of them leaves the others as they are by then. */
  readonly apart?: ReadonlyArray<keyof IterateFormValues>;
}

const isNew = ({ id }: SettingsNow): boolean => id === '';

const send =
  (...keys: ReadonlyArray<keyof IterateSettingsChange>) =>
  (values: IterateFormValues): IteratePanelEdit => {
    const all = settingsOf(values);
    return { settings: Object.fromEntries(keys.map((k) => [k, all[k]])) };
  };

const PLACES = 50;
const CHECKS = 20;

function placesProblem(at: string, text: string, none: MessageKey): FieldProblem | undefined {
  const places = linesOf(text);
  const bad = places.find((p) => projectPath(p) === undefined);
  if (bad !== undefined) return { at, text: tr('iterate.badPath', { path: bad }) };
  if (!places.length) return { at, text: tr(none) };
  if (places.length > PLACES) return { at, text: tr('iterate.set.tooMany', { max: PLACES }) };
  return places.some((p) => p.length > 500) ? { at, text: tr('iterate.set.tooLong', { max: 500 }) } : undefined;
}

// ── Who does it ──

const usedBy = ({ form, values }: SettingsNow, role: Role): string | undefined => agentOf(form, values, role);
const isIdle = (role: Role, { verify }: IterateFormValues): boolean => role === 'reviewer' && verify === 'none';

/** The default cannot work where the project of a new one is. Of one that is there the gateway says what is wrong (`problem`). */
const lacksAgent = (now: SettingsNow, role: Role): boolean => isNew(now) && !isIdle(role, now.values) && !usedBy(now, role);

/** `cc · opus · high`, the default told as one. */
function agentText(now: SettingsNow, role: Role): string {
  const { form, values } = now;
  const { agent, model, effort } = values.roles[role];
  if (lacksAgent(now, role)) return tr('iterate.set.chooseOne');
  return agent ? [agent, model, effort].filter(Boolean).join(' · ') : tr('iterate.set.default', { agent: defaultName(form, role) });
}

const roleSetting = (role: Role, name: MessageKey, title: MessageKey): Setting => ({
  id: role,
  name,
  title,
  text: (now) => (isIdle(role, now.values) ? tr('iterate.set.idle') : agentText(now, role)),
  whole: (now) => agentText(now, role),
  untouched: (now) => !now.values.roles[role].agent && !lacksAgent(now, role),
  idle: (values) => isIdle(role, values),
  note: (now) => {
    const problem = now.roles?.[role].problem;
    if (problem) return { tone: 'err', text: problem };
    if (lacksAgent(now, role)) return { tone: 'err', text: tr('iterate.followElsewhere', { agent: defaultName(now.form, role) }) };
    const used = usedBy(now, role);
    const asks = !isIdle(role, now.values) && now.form.agents.find((a) => a.id === used)?.asks === true;
    return asks ? { tone: 'warn', text: tr('iterate.agentAsks', { agent: used ?? '' }) } : undefined;
  },
  fields: (view) => agentFields(view, role),
  foot: (now) => (isIdle(role, now.values) ? tr('iterate.set.idleHint') : isNew(now) ? '' : tr('iterate.settingsWhen')),
  problem: (values, now) => (usedBy({ ...now, values }, role) ? undefined : { at: role, text: tr('iterate.needAgent', { role: tr(title) }) }),
  edit: ({ roles }) => ({ roles: { [role]: roleChoice(roles[role]) } }),
});

// ── When, and how much of it ──

const LOOK: Setting = {
  id: 'look',
  name: 'iterate.when.look',
  text: ({ values, form }) => lookText(values, form.tz),
  whole: ({ values, form }) => [lookText(values, form.tz), ...(values.look === 'cron' && values.max ? [`${tr('iterate.when.max')}: ${values.max}`] : [])].join(' · '),
  choices: () => [
    { id: 'always', label: tr('iterate.set.always'), hint: tr('iterate.set.alwaysHint'), set: { look: 'always', perDay: '' } },
    { id: 'capped', label: tr('iterate.set.capped'), hint: tr('iterate.set.cappedHint'), set: { look: 'always' }, fields: cappedField },
    { id: 'cron', label: tr('iterate.when.atTimes'), hint: tr('iterate.set.atTimesHint'), set: { look: 'cron' }, fields: timesField },
    { id: 'never', label: tr('iterate.set.never'), hint: tr('iterate.set.neverHint'), set: { look: 'never' } },
  ],
  chosen: ({ look, perDay }) => (look === 'always' && perDay ? 'capped' : look),
  problem: (values, _now, choice) => {
    if (choice === 'capped') return isCount(values.perDay, PER_DAY) ? undefined : { at: 'per-day', text: tr('iterate.set.needCount', { min: 1, max: PER_DAY }) };
    const text = whenProblem({ ...values, inHours: false });
    return text === undefined ? undefined : { at: values.lookCron.trim() ? 'look-max' : 'look-at', text };
  },
  edit: send('look'),
};

const HOURS: Setting = {
  id: 'hours',
  name: 'iterate.set.hours',
  text: ({ values, form }) => hoursText(values, form.tz),
  choices: () => [
    { id: 'all', label: tr('iterate.set.allDay'), set: { inHours: false } },
    { id: 'some', label: tr('iterate.set.someHours'), hint: tr('iterate.set.someHoursHint'), set: { inHours: true }, fields: hoursField },
  ],
  chosen: ({ inHours }) => (inHours ? 'some' : 'all'),
  problem: (values) => {
    const text = whenProblem({ ...values, look: 'never' });
    return text === undefined ? undefined : { at: values.from ? 'to' : 'from', text };
  },
  edit: send('hours'),
};

const count = (n: string | number): string => tr(Number(n) === 1 ? 'iterate.set.oneJob' : 'iterate.set.jobs', { count: n });

const AT_ONCE: Setting = {
  id: 'lines',
  name: 'iterate.set.lines',
  text: ({ values }) => count(values.lines),
  choices: () => LINES.map((n) => ({ id: String(n), label: count(n), set: { lines: String(n) } })),
  chosen: ({ lines }) => lines,
  foot: () => tr('iterate.set.linesHint'),
  edit: send('lines'),
};

// ── What gets in ──

const CHECK_HINT = (inPlace: boolean): string => tr(inPlace ? 'iterate.here.check.allHint' : 'iterate.set.check.allHint');
const CHECK_TEXT = { all: 'iterate.set.check.all', some: 'iterate.set.check.some', none: 'iterate.set.check.none' } as const satisfies Record<CheckRule, MessageKey>;

const CHECK: Setting = {
  id: 'check',
  name: 'iterate.set.check',
  text: ({ values }) => tr(CHECK_TEXT[values.verify]),
  // Nobody but its worker has seen what goes in then.
  note: ({ values: { verify, merge, inPlace } }) => (verify === 'none' && merge !== 'ask' && !inPlace ? { tone: 'warn', text: tr('iterate.set.unseen') } : undefined),
  choices: ({ values: { inPlace } }) => [
    { id: 'all', label: tr(CHECK_TEXT.all), hint: CHECK_HINT(inPlace), set: { verify: 'all' } },
    { id: 'some', label: tr(CHECK_TEXT.some), hint: tr('iterate.set.check.someHint'), set: { verify: 'some' } },
    { id: 'none', label: tr(CHECK_TEXT.none), hint: tr('iterate.set.check.noneHint'), ...(inPlace ? {} : { warn: true as const }), set: { verify: 'none' } },
  ],
  chosen: ({ verify }) => verify,
  edit: send('verify'),
};

const MERGE_TEXT = { ask: 'iterate.set.merge.ask', docs: 'iterate.set.merge.docs', paths: 'iterate.set.merge.paths', all: 'iterate.here.merge.all' } as const satisfies Record<IterateSettings['merge'], MessageKey>;

const MERGE: Setting = {
  id: 'merge',
  name: 'iterate.set.merge',
  text: ({ values: { merge, paths } }) => (merge === 'paths' ? tr('iterate.set.merge.places', { count: linesOf(paths).length }) : tr(MERGE_TEXT[merge])),
  whole: ({ values: { merge, paths } }) => [tr(MERGE_TEXT[merge]), ...(merge === 'paths' ? linesOf(paths) : [])].join('\n'),
  choices: () => [
    { id: 'ask', label: tr(MERGE_TEXT.ask), set: { merge: 'ask' } },
    { id: 'docs', label: tr(MERGE_TEXT.docs), set: { merge: 'docs' } },
    { id: 'paths', label: tr(MERGE_TEXT.paths), hint: tr('iterate.set.merge.pathsHint'), set: { merge: 'paths' }, fields: (view) => linesField(view, 'paths', { placeholder: 'src/strategies/lab' }) },
  ],
  chosen: ({ merge }) => merge,
  foot: ({ branch }) => (branch ? tr('iterate.mergesInto', { branch }) : ''),
  problem: (values) => (values.merge === 'paths' ? placesProblem('paths', values.paths, 'iterate.needPaths') : undefined),
  // The places stay for when they are wanted again.
  edit: (values) => send('merge', ...(values.merge === 'paths' ? (['paths'] as const) : []))(values),
};

/** In place there is nothing to merge: whether the person looks at each job before the next is begun. */
const AFTER_EACH: Setting = {
  id: 'merge',
  name: 'iterate.here.merge',
  text: ({ values: { merge } }) => tr(merge === 'ask' ? 'iterate.here.merge.ask' : 'iterate.here.merge.all'),
  untouched: ({ values: { merge } }) => merge !== 'ask',
  choices: () => [
    { id: 'all', label: tr('iterate.here.merge.all'), hint: tr('iterate.here.merge.allHint'), set: { merge: 'all' } },
    { id: 'ask', label: tr('iterate.here.merge.ask'), hint: tr('iterate.here.merge.askHint'), set: { merge: 'ask' } },
  ],
  chosen: ({ merge }) => (merge === 'ask' ? 'ask' : 'all'),
  edit: send('merge'),
};

const firstLine = (text: string): string => linesOf(text)[0] ?? tr('iterate.set.none');

/** How each job is done, in the person's words, and how one is checked: two things, each in a row of its own. */
const howSetting = (id: string, key: 'workRule' | 'checkRule', name: MessageKey, hint: MessageKey): Setting => ({
  id,
  name,
  text: ({ values }) => firstLine(values[key]),
  whole: ({ values }) => values[key].trim() || tr('iterate.set.none'),
  untouched: ({ values }) => !values[key].trim(),
  idle: ({ verify }) => key === 'checkRule' && verify === 'none',
  fields: (view) => ruleField(view, key),
  foot: ({ values }) => tr(key === 'checkRule' && values.verify === 'none' ? 'iterate.here.checkIdle' : hint),
  edit: send('rules'),
  apart: ['workRule', 'checkRule'],
});
const HOW = howSetting('how', 'workRule', 'iterate.here.how', 'iterate.here.howHint');
const HOW_CHECK = howSetting('how-check', 'checkRule', 'iterate.here.check', 'iterate.here.checkHint');

const ONLY: Setting = {
  id: 'only',
  name: 'iterate.set.only',
  text: ({ values }) => {
    const places = linesOf(values.only);
    if (!places.length) return tr('iterate.set.only.all');
    return places.length === 1 ? tr('iterate.set.only.one', { path: places[0]! }) : tr('iterate.set.only.places', { count: places.length });
  },
  whole: ({ values }) => linesOf(values.only).join('\n') || tr('iterate.set.only.all'),
  note: ({ values, beside }) => (beside.length && !linesOf(values.only).length ? { tone: 'warn', text: tr('iterate.set.beside', { names: beside.join(', ') }) } : undefined),
  choices: () => [
    { id: 'all', label: tr('iterate.set.only.all'), set: { only: '' } },
    { id: 'some', label: tr('iterate.set.only.some'), hint: tr('iterate.set.only.someHint'), set: {}, fields: (view) => linesField(view, 'only', { placeholder: 'src/strategies/lab' }) },
  ],
  chosen: ({ only }) => (linesOf(only).length ? 'some' : 'all'),
  problem: (values, _now, choice) => (choice === 'some' ? placesProblem('only', values.only, 'iterate.set.needPlace') : undefined),
  edit: send('only'),
};

const RULES: Setting = {
  id: 'rules',
  name: 'iterate.set.rules',
  text: ({ values: { workRule, checkRule } }) =>
    [workRule.trim() && tr('iterate.set.worker'), checkRule.trim() && tr('iterate.set.reviewer')].filter(Boolean).join(tr('iterate.when.comma')) || tr('iterate.set.none'),
  whole: ({ values: { workRule, checkRule } }) =>
    [workRule.trim() && `${tr('iterate.set.ruleWork')}: ${workRule.trim()}`, checkRule.trim() && `${tr('iterate.set.ruleCheck')}: ${checkRule.trim()}`].filter(Boolean).join('\n') || tr('iterate.set.none'),
  fields: ruleFields,
  foot: () => tr('iterate.set.rulesHint'),
  edit: send('rules'),
  apart: ['workRule', 'checkRule'],
};

// ── The project's commands ──

const SETUP: Setting = {
  id: 'setup',
  name: 'iterate.set.setup',
  text: ({ values }) => values.setup.trim() || tr('iterate.set.asIs'),
  code: ({ setup }) => setup.trim() !== '',
  fields: (view) => lineField(view, 'setup', { placeholder: 'npm ci', code: true, max: 2000 }),
  foot: () => tr('iterate.set.setupHint'),
  edit: send('setup'),
};

const CHECKS_ROW: Setting = {
  id: 'checks',
  name: 'iterate.set.checks',
  text: ({ values }) => {
    const [first, ...more] = linesOf(values.checks);
    if (first === undefined) return tr('iterate.set.none');
    return more.length ? tr('iterate.set.first', { first, count: more.length + 1 }) : first;
  },
  whole: ({ values }) => linesOf(values.checks).join('\n') || tr('iterate.set.none'),
  code: ({ checks }) => checks.trim() !== '',
  fields: (view) => linesField(view, 'checks', { placeholder: 'npm test' }),
  foot: () => tr('iterate.set.checksHint'),
  problem: ({ checks }) => {
    const lines = linesOf(checks);
    if (lines.length > CHECKS) return { at: 'checks', text: tr('iterate.set.tooMany', { max: CHECKS }) };
    return lines.some((l) => l.length > 2000) ? { at: 'checks', text: tr('iterate.set.tooLong', { max: 2000 }) } : undefined;
  },
  edit: send('checks'),
};

const DOCS = 'https://github.com/noir017/fleetherd/blob/main/docs';
const AFTER_DOCS: Readonly<Record<Locale, string>> = { en: `${DOCS}/iterations.md#a-command-once-work-is-in`, 'zh-CN': `${DOCS}/zh-CN/iterations.md#${encodeURIComponent('合并后的命令')}` };

const AFTER: Setting = {
  id: 'after',
  name: 'iterate.after.label',
  text: ({ values }) => linesOf(values.after)[0] ?? tr('iterate.set.none'),
  whole: ({ values }) => (values.after.trim() ? [values.after.trim(), ...(values.afterAuto ? [`(${tr('iterate.set.afterAuto')})`] : [])].join('\n') : tr('iterate.set.none')),
  code: ({ after }) => after.trim() !== '',
  fields: afterFields,
  foot: () => html`${tr('iterate.set.afterHint')} <a href=${AFTER_DOCS[getLocale()]} target="_blank" rel="noopener">${tr('iterate.set.afterDocs')}</a>`,
  edit: send('after', 'afterAuto'),
  apart: ['after', 'afterAuto'],
};

// ── The rest ──

const lastOf = (dir: string): string => dir.trim().replace(/\/+$/, '').split('/').at(-1) ?? '';

/** What the gateway calls one that is given no name, with a number where another has that already. */
function isGivenName({ name, dir }: IterateFormValues): boolean {
  const base = lastOf(dir);
  return !name || name === base || (name.startsWith(`${base} `) && /^\d+$/.test(name.slice(base.length + 1)));
}

const NAME: Setting = {
  id: 'name',
  name: 'taskPage.name',
  text: ({ values: { name, dir } }) => name || lastOf(dir) || tr('iterate.set.asProject'),
  untouched: ({ values }) => isGivenName(values),
  fields: (view) => lineField(view, 'name', { max: 100, ...(isNew(view.now) ? { placeholder: tr('iterate.nameHint') } : {}) }),
  problem: ({ name }, now) => (name.trim() || isNew(now) ? undefined : { at: 'name', text: tr('iterate.set.needName') }),
  edit: ({ name }) => ({ name: name.trim() }),
};

const CARD: Setting = {
  id: 'card',
  name: 'iterate.set.card',
  text: ({ values, form }) => inZone(values.cardAt, form.tz),
  fields: timeField,
  foot: ({ form }) => tr('iterate.when.zone', { tz: form.tz }),
  problem: ({ cardAt }) => (cardAt ? undefined : { at: 'card', text: tr('iterate.set.needTime') }),
  edit: send('cardAt'),
};

const QUOTA: Setting = {
  id: 'quota',
  name: 'iterate.set.quota',
  text: ({ values }) => (Number(values.quotaFloor) > 0 ? `${values.quotaFloor}%` : tr('iterate.set.noStop')),
  fields: quotaField,
  foot: () => tr('iterate.set.quotaHint'),
  problem: ({ quotaFloor }) => (isCount(quotaFloor, 90, 0) ? undefined : { at: 'quota', text: tr('iterate.set.needCount', { min: 0, max: 90 }) }),
  edit: send('quotaFloor'),
};

function budgetRowText(now: SettingsNow): string {
  const parsed = parseBudget(now.values.dailyTokenBudget);
  const limit = typeof parsed === 'number' ? parsed : undefined;
  const status = todayBudgetStatus(now, limit ?? null);
  if (!status) return limit !== undefined ? whole(limit) : tr('iterate.set.budgetUnlimited');
  if (limit !== undefined) {
    return tr(status.incomplete ? 'iterate.set.budgetSummaryShort' : 'iterate.set.budgetSummary', { used: whole(status.used), limit: whole(limit) });
  }
  if (status.used > 0 || status.incomplete) {
    return tr(status.incomplete ? 'iterate.set.budgetSummaryNoCapShort' : 'iterate.set.budgetSummaryNoCap', { used: whole(status.used) });
  }
  return tr('iterate.set.budgetUnlimited');
}

const DAILY_BUDGET: Setting = {
  id: 'budget',
  name: 'iterate.set.budget',
  text: budgetRowText,
  untouched: ({ values }) => values.dailyTokenBudget.trim() === '',
  note: (now) => {
    const budgetHold = now.detail?.holds?.find((h) => h.why === 'budget');
    if (!budgetHold?.until) return undefined;
    const tz = now.detail?.row.tz || now.form.tz;
    return { tone: 'warn', text: tr('iterate.set.budgetReached', { time: inZone(stamp(budgetHold.until, Date.now(), tz), tz) }) };
  },
  fields: dailyBudgetField,
  foot: ({ form, detail }) => tr('iterate.set.budgetHint', { tz: detail?.row.tz || form.tz }),
  problem: ({ dailyTokenBudget }) => (parseBudget(dailyTokenBudget) === 'bad' ? { at: 'budget', text: tr('iterate.set.budgetPositive') } : undefined),
  confirm: (values, now) => {
    const parsed = parseBudget(values.dailyTokenBudget);
    const status = todayBudgetStatus(now);
    if (typeof parsed !== 'number' || !status || status.used <= 0 || parsed > status.used) return undefined;
    const prev = now.detail?.settings.dailyTokenBudget;
    if (prev !== undefined && prev <= status.used && parsed >= prev) return undefined;
    return {
      title: tr('iterate.set.budgetLowerTitle'),
      body: tr('iterate.set.budgetLowerWarn', { limit: whole(parsed), used: whole(status.used) }),
      confirmLabel: tr('iterate.set.budgetLowerConfirm'),
    };
  },
  edit: send('dailyTokenBudget'),
};

type Settings = ReadonlyArray<{ readonly name: MessageKey; readonly settings: readonly Setting[] }>;

const WHO: Settings[number] = {
  name: 'iterate.set.who',
  settings: [
    roleSetting('main', 'iterate.role.main', 'iterate.role.main'),
    roleSetting('worker', 'iterate.set.worker', 'iterate.role.worker'),
    roleSetting('reviewer', 'iterate.set.reviewer', 'iterate.role.reviewer'),
  ],
};
const OTHER: Settings[number] = { name: 'iterate.set.other', settings: [NAME, CARD, QUOTA, DAILY_BUDGET] };

/** Those of an iteration whose jobs are done in the directory itself. */
export const IN_PLACE_SETTINGS: Settings = [{ name: 'iterate.kind', settings: [HOW, AFTER_EACH, CHECK, HOW_CHECK] }, WHO, { name: 'iterate.set.pace', settings: [LOOK, HOURS] }, OTHER];

export const SETTINGS: Settings = [
  WHO,
  { name: 'iterate.set.pace', settings: [LOOK, HOURS, AT_ONCE] },
  { name: 'iterate.set.guard', settings: [CHECK, MERGE, ONLY, RULES] },
  { name: 'iterate.set.commands', settings: [SETUP, CHECKS_ROW, AFTER] },
  OTHER,
];

/** As it is where nobody changed anything. */
const asGiven = (now: SettingsNow): SettingsNow => ({ ...now, values: { ...now.values, ...settingValues(now.form.settings), ...kindValues(now.values.inPlace, now.form) } });

/** A row for each, with what is set and nothing else, but for what there is to be told of it. `open` has its sheet up. */
export function settingRows(now: SettingsNow, open: (setting: Setting) => void): TemplateResult[] {
  const given = asGiven(now);
  return (now.values.inPlace ? IN_PLACE_SETTINGS : SETTINGS).map(({ name, settings }) =>
    renderGroupedList({
      header: tr(name),
      items: settings.map((s): GroupedListItem => {
        const text = s.text(now);
        const own = !(s.untouched ? s.untouched(now) : text === s.text(given));
        const idle = s.idle?.(now.values) === true;
        return {
          id: s.id,
          label: tr(s.name),
          value: text,
          note: s.note?.(now),
          chevron: true,
          dialog: true,
          className: `it-set-row${idle ? ' is-idle' : own ? ' is-own' : ''}${s.code?.(now.values) ? ' is-code' : ''}`,
          onClick: () => open(s),
        };
      }),
    }),
  );
}

/** Whether two have the same set, however it was typed. */
export const sameSetting = ({ edit }: Setting, a: IterateFormValues, b: IterateFormValues): boolean => JSON.stringify(edit(a)) === JSON.stringify(edit(b));

/** `mine` over what it is by now: all of it, or of what is several things what is not as it was `read`. */
export function overTheirs({ apart = [] }: Setting, theirs: IterateFormValues, mine: IterateFormValues, read: IterateFormValues): IterateFormValues {
  return { ...mine, ...Object.fromEntries(apart.filter((k) => mine[k] === read[k]).map((k) => [k, theirs[k]])) };
}
