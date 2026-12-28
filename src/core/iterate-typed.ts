import type { IterateTyped } from '../types.js';
import type { Locale } from './i18n/index.js';
import { inlineCode } from './code-fence.js';
import { tIterate, type IterateMessageKey } from './i18n/iterate.js';
import { IterateDailyTokenBudget, IterateName, IterateRoles, IterateSettingsFields } from './iterate-request.js';
import { clip } from './iterate-record.js';
import { inPlace, settingsWith, type IterateHours, type IterateLook, type IterateRules, type IterateSettings, type IterateSettingsChange, type Iteration, type Role, type RoleChoice } from './iterate.js';

/**
 * An iteration's settings as they are typed (`fleetherd iterate set` and `new`), as `iterate show` prints them, and
 * what a change of them comes to, for the person who is asked. The names are the command's options; what each may be
 * is iterate-request.ts's to say, the same for the page.
 */

export const TYPED = [
  'name', 'main', 'worker', 'reviewer', 'look', 'look-max', 'hours', 'lines', 'verify', 'merge', 'only',
  'work-rules', 'check-rules', 'setup', 'checks', 'after', 'after-auto', 'card-at', 'quota-floor', 'daily-tokens',
] as const satisfies ReadonlyArray<keyof IterateTyped>;
export type TypedName = keyof IterateTyped;

export interface SettingsEdit {
  name?: string;
  roles?: Partial<Record<Role, RoleChoice>>;
  settings?: IterateSettingsChange;
}

/** What has them: an iteration, or one that is about to be. */
export type Settled = Pick<Iteration, 'name' | 'roles' | 'settings'>;

/** What these say, over what is there: a limit or a rule is one half of a setting, and the other half stays. */
export function readTyped(typed: IterateTyped, now: Settled, locale: Locale = 'en'): { ok: true; edit: SettingsEdit } | { ok: false; error: string } {
  const settings: Record<string, unknown> = {};
  const roles: Partial<Record<Role, unknown>> = {};
  let name: string | undefined;
  try {
    for (const key of TYPED) {
      const text = typed[key]?.replace(/\r/g, '').trim();
      if (text === undefined) continue;
      if (key === 'name') name = text.replace(/\s+/g, ' ');
      else if (key === 'main' || key === 'worker' || key === 'reviewer') roles[key] = roleOf(key, text);
      else Object.assign(settings, READ[key](text, { ...now.settings, ...settings }));
    }
    const { dailyTokenBudget, ...restSettings } = settings;
    const parsedSettings: IterateSettingsChange = {
      ...(Object.keys(restSettings).length ? (parsed(IterateSettingsFields, restSettings, 'settings', '') as IterateSettingsChange) : {}),
      ...(dailyTokenBudget !== undefined ? { dailyTokenBudget: parsed(IterateDailyTokenBudget, dailyTokenBudget, 'daily-tokens', String(dailyTokenBudget)) } : {}),
    };
    return {
      ok: true,
      edit: {
        ...(name !== undefined ? { name: parsed(IterateName, name, 'name', name) } : {}),
        ...(Object.keys(roles).length ? { roles: parsed(IterateRoles, roles, 'agents', '') } : {}),
        ...(Object.keys(parsedSettings).length ? { settings: parsedSettings } : {}),
      },
    };
  } catch (e) {
    if (e instanceof Mistyped) return { ok: false, error: tIterate(locale, e.why, { option: `--${e.option}`, text: clip(e.text, 80) }) };
    throw e;
  }
}

class Mistyped extends Error {
  constructor(readonly option: string, readonly text: string, readonly why: IterateMessageKey = 'typed.bad') {
    super(option);
  }
}

/** Every field of the shapes by the option it is typed as. */
const OPTION_OF: Readonly<Record<string, TypedName>> = {
  merge: 'merge', paths: 'merge', only: 'only', quotaFloor: 'quota-floor', cardAt: 'card-at', checks: 'checks', setup: 'setup', look: 'look', hours: 'hours',
  after: 'after', afterAuto: 'after-auto', lines: 'lines', verify: 'verify', main: 'main', worker: 'worker', reviewer: 'reviewer', dailyTokenBudget: 'daily-tokens',
};

interface Shape<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }> } };
}

function parsed<T>(shape: Shape<T>, value: unknown, option: string, text: string): T {
  const r = shape.safeParse(value);
  if (r.success) return r.data;
  const [field = '', part] = r.error.issues[0]?.path.map(String) ?? [];
  if (field === 'rules') throw new Mistyped(part === 'check' ? 'check-rules' : 'work-rules', '…');
  if (field === 'look' && (part === 'perDay' || part === 'max')) throw new Mistyped('look-max', String((value as { look: Record<string, unknown> }).look[part]));
  const at = (value as Record<string, unknown>)[field];
  throw new Mistyped(OPTION_OF[field] ?? option, typeof at === 'string' ? at : Array.isArray(at) ? at.join(', ') : typeof at === 'number' ? String(at) : text);
}

/** `default`, or an agent with its model and its effort after commas. */
function roleOf(role: Role, text: string): RoleChoice {
  if (/^default$/i.test(text)) return { follow: true };
  const [agent = '', model = '', effort = '', ...more] = text.split(',').map((part) => part.trim());
  if (!agent || more.length) throw new Mistyped(role, text);
  return { follow: false, agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

type Read = (text: string, now: IterateSettings) => IterateSettingsChange;

const number = (option: TypedName, text: string): number => {
  if (!/^\d{1,3}%?$/.test(text)) throw new Mistyped(option, text);
  return Number(text.replace('%', ''));
};
const listOf = (text: string, between: RegExp): string[] => text.split(between).map((part) => part.trim()).filter(Boolean);

const READ: Record<Exclude<TypedName, 'name' | Role>, Read> = {
  // A time that takes the place of another keeps the number that goes with it; of another kind it counts something else.
  look: (text, { look = { when: 'always' } }) => {
    const when = text.toLowerCase();
    if (when === 'never') return { look: { when } };
    if (when === 'always') return { look: look.when === 'always' ? look : { when } };
    if (text.split(/\s+/).length !== 5 && !text.includes(';')) throw new Mistyped('look', text);
    return { look: { when: 'cron', cron: text, ...(look.when === 'cron' && look.max !== undefined ? { max: look.max } : {}) } };
  },
  'look-max': (text, { look = { when: 'always' } }) => {
    if (look.when === 'never') throw new Mistyped('look-max', text, 'typed.noLook');
    const n = text === '' || /^none$/i.test(text) ? undefined : number('look-max', text);
    if (look.when === 'always') return { look: { when: 'always', ...(n !== undefined ? { perDay: n } : {}) } };
    return { look: { when: 'cron', cron: look.cron, ...(n !== undefined ? { max: n } : {}) } };
  },
  hours: (text) => ({ hours: hoursOf(text) }),
  lines: (text) => ({ lines: number('lines', text) as 1 | 2 | 3 }),
  verify: (text) => ({ verify: text.toLowerCase() as 'all' }),
  merge: (text) => {
    if (/^(?:ask|docs|all)$/i.test(text)) return { merge: text.toLowerCase() as 'ask' };
    const paths = listOf(text, /[,\n]/);
    // The word for it on the wire: whoever writes it has not said which.
    if (!paths.length || /^paths$/i.test(text)) throw new Mistyped('merge', text);
    return { merge: 'paths', paths };
  },
  only: (text) => ({ only: listOf(text, /[,\n]/) }),
  'work-rules': (text, { rules }) => ({ rules: { ...rules, work: text } }),
  'check-rules': (text, { rules }) => ({ rules: { ...rules, check: text } }),
  setup: (text) => ({ setup: shown('setup', text) }),
  checks: (text) => ({ checks: listOf(shown('checks', text), /\n/) }),
  after: (text) => ({ after: shown('after', text) }),
  'after-auto': (text, { after }) => {
    if (!/^(?:on|off)$/i.test(text)) throw new Mistyped('after-auto', text);
    if (/^on$/i.test(text) && !after?.trim()) throw new Mistyped('after-auto', text, 'typed.noAfter');
    return { afterAuto: /^on$/i.test(text) };
  },
  'card-at': (text) => ({ cardAt: text.replace(/^\d:/, '0$&') }),
  'quota-floor': (text) => ({ quotaFloor: number('quota-floor', text) }),
  'daily-tokens': (text) => {
    if (text === '' || /^none$/i.test(text)) return { dailyTokenBudget: null };
    if (!/^\d{1,13}$/.test(text)) throw new Mistyped('daily-tokens', text);
    return { dailyTokenBudget: Number(text) };
  },
};

/** A person says yes to a command by what they see of it: none may hold what is not seen, or turns round what is. */
function shown(option: TypedName, command: string): string {
  if (/[^\P{C}\n\t]/u.test(command)) throw new Mistyped(option, command.replace(/[^\P{C}\n\t]/gu, '\uFFFD'), 'typed.unseen');
  return command;
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

function hoursOf(text: string): IterateHours | null {
  if (text === '' || /^always$/i.test(text)) return null;
  const m = /^(\d{1,2}:\d\d)\s*-\s*(\d{1,2}:\d\d)(?:[\s,]+(.+))?$/.exec(text);
  if (!m) throw new Mistyped('hours', text);
  const [from, to] = [m[1]!, m[2]!].map((t) => t.padStart(5, '0')) as [string, string];
  const days = listOf(m[3]?.toLowerCase() ?? '', /[\s,]+/).flatMap((word) => {
    const [first, last, ...more] = word.split('-').map((d) => DAYS.findIndex((name) => d.startsWith(name)));
    if (first === undefined || first < 0 || more.length || (last !== undefined && last < 0)) throw new Mistyped('hours', text);
    return last === undefined ? [first] : Array.from({ length: ((last - first + 7) % 7) + 1 }, (_, i) => (first + i) % 7);
  });
  return { from, to, ...(days.length ? { days: [...new Set(days)] } : {}) };
}

// ───────────────────────────── as they are ─────────────────────────────

export const typedRole = (r: RoleChoice): string => (r.follow ? 'default' : [r.agent, ...(r.model || r.effort ? [r.model ?? ''] : []), ...(r.effort ? [r.effort] : [])].join(','));

/** Each as `iterate set` takes it, by its option. */
export function typedOf({ name, roles, settings: s }: Settled): Record<TypedName, string> {
  return {
    name,
    main: typedRole(roles.main),
    worker: typedRole(roles.worker),
    reviewer: typedRole(roles.reviewer),
    ...typedLook(s.look),
    hours: s.hours ? typedHours(s.hours) : 'always',
    lines: String(s.lines ?? 1),
    verify: s.verify ?? 'all',
    merge: s.merge === 'paths' ? placesOf(s.paths) || 'docs' : s.merge,
    only: placesOf(s.only),
    ...typedRules(s.rules),
    setup: s.setup ?? '',
    checks: s.checks.join('\n'),
    after: s.after ?? '',
    'after-auto': s.afterAuto ? 'on' : 'off',
    'card-at': s.cardAt,
    'quota-floor': String(s.quotaFloor),
    'daily-tokens': s.dailyTokenBudget !== undefined ? String(s.dailyTokenBudget) : 'none',
  };
}

function typedLook(look: IterateLook = { when: 'always' }): Record<'look' | 'look-max', string> {
  const limit = look.when === 'always' ? look.perDay : look.when === 'cron' ? look.max : undefined;
  return { look: look.when === 'cron' ? look.cron : look.when, 'look-max': limit === undefined ? 'none' : String(limit) };
}

const typedHours = ({ from, to, days }: IterateHours): string => [`${from}-${to}`, ...(days ? [days.map((d) => DAYS[d]).join(',')] : [])].join(' ');

/** A directory that is called what stands for something else is told from it by its slash. */
const asPlace = (path: string): string => (/^(?:ask|docs|paths|all)$/i.test(path) ? `${path}/` : path);
const placesOf = (paths: readonly string[] = []): string => paths.map(asPlace).join(', ');
const typedRules = ({ work = '', check = '' }: IterateRules = {}): Record<'work-rules' | 'check-rules', string> => ({ 'work-rules': work, 'check-rules': check });

/** One thing that changes, both ends as typed. */
export interface Changed {
  option: TypedName;
  from: string;
  to: string;
}

/** What it is once it is changed so. */
export const settledWith = (now: Settled, { name, roles, settings }: SettingsEdit): Settled => ({
  name: name ?? now.name,
  roles: { ...now.roles, ...roles },
  settings: settingsWith(now.settings, settings),
});

/** What is another than it was, in the order of the options. */
export function changesOf(now: Settled, then: Settled): Changed[] {
  const [from, to] = [typedOf(now), typedOf(then)];
  return TYPED.flatMap((option) => (from[option] === to[option] ? [] : [{ option, from: from[option], to: to[option] }]));
}

/** What the person taps for whoever asks (security invariant 6): what is run on their machine, and that nobody checks anything. */
export const needsTap = (changes: readonly Changed[]): boolean =>
  changes.some(({ option, to }) => option === 'setup' || option === 'checks' || option === 'after' || option === 'after-auto' || (option === 'verify' && to === 'none'));

/** Their values are shown in a block of their own, which nothing in them closes. */
const BLOCKS: ReadonlySet<TypedName> = new Set(['work-rules', 'check-rules', 'setup', 'checks', 'after']);

export const isBlock = (option: TypedName): boolean => BLOCKS.has(option);

/** A value for a person, who does not know the options. */
export function valueText(option: TypedName, value: string, locale: Locale = 'en'): string {
  const said = VALUE_TEXTS[`${option}=${value}`];
  if (said) return tIterate(locale, said);
  if (option === 'merge') return tIterate(locale, 'value.merge.paths', { paths: inlineCode(value) });
  if (option === 'quota-floor') return `${value}%`;
  return NAMES.has(option) ? inlineCode(value) : value;
}

/** Written by whoever set them: a path such as `src/__tests__` is not to lose anything to markdown. */
const NAMES: ReadonlySet<TypedName> = new Set(['name', 'main', 'worker', 'reviewer', 'look', 'only']);

const VALUE_TEXTS: Readonly<Record<string, IterateMessageKey>> = {
  'main=default': 'value.default', 'worker=default': 'value.default', 'reviewer=default': 'value.default',
  'look=always': 'value.look.always', 'look=never': 'value.look.never', 'look-max=none': 'value.noLimit', 'hours=always': 'value.hours.always',
  'verify=all': 'value.verify.all', 'verify=some': 'value.verify.some', 'verify=none': 'value.verify.none',
  'merge=ask': 'value.merge.ask', 'merge=docs': 'value.merge.docs', 'merge=all': 'value.merge.all', 'only=': 'value.only.all',
  'work-rules=': 'value.none', 'check-rules=': 'value.none', 'setup=': 'value.setup.asIs', 'checks=': 'value.none', 'after=': 'value.none',
  'after-auto=on': 'value.on', 'after-auto=off': 'value.off', 'quota-floor=0': 'value.quota.never', 'daily-tokens=none': 'value.noLimit',
};

export const labelOf = (option: TypedName, locale: Locale = 'en'): string => tIterate(locale, `setting.${option}`);

/** Say nothing where jobs are done in place: there is one directory, and nothing goes into it but by the agents. */
export const OF_COPIES: ReadonlySet<TypedName> = new Set(['lines', 'only', 'setup', 'checks', 'after', 'after-auto']);

/** The first setting of a change that an iteration in place, or one with copies, does not have. */
export function notThere(here: boolean, { merge, paths, only, setup, checks, after, afterAuto, lines }: IterateSettingsChange = {}): TypedName | undefined {
  if (!here) return merge === 'all' ? 'merge' : undefined;
  if (merge === 'docs' || merge === 'paths' || paths?.length) return 'merge';
  const given: Partial<Record<TypedName, boolean>> = { only: !!only?.length, setup: !!setup?.trim(), checks: !!checks?.length, after: !!after?.trim(), 'after-auto': afterAuto === true, lines: (lines ?? 1) > 1 };
  return TYPED.find((option) => given[option]);
}

/** For `iterate show`: every setting there is, by its option. `now`: who that is at the moment, or why nobody. */
export function settingLines(it: Settled & Partial<Pick<Iteration, 'project'>>, now: Readonly<Record<Role, string>>): string[] {
  const typed = typedOf(it);
  const here = it.project !== undefined && inPlace({ project: it.project });
  return TYPED.flatMap((option) => {
    if (option === 'name' || (here && OF_COPIES.has(option))) return [];
    const value = typed[option];
    if (option === 'main' || option === 'worker' || option === 'reviewer') return [`${option}: ${value}${value === now[option] ? '' : ` (${now[option]})`}`];
    return [value.includes('\n') ? `${option}: |\n${value.replace(/^/gm, '    ')}` : `${option}: ${value || '""'}`];
  });
}
