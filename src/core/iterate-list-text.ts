import { fenced } from './code-fence.js';
import type { Locale } from './i18n/index.js';
import { tIterate, tIterateOn, type IterateMessageKey } from './i18n/iterate.js';
import { needsCheck, unchecked } from './iterate-check.js';
import type { IterateItem, IterateRoutine, IterateSettings } from './iterate.js';
import { inOrder, waitOf, type EntryBase, type EntryState, type EntryWait, type WaitFacts } from './iterate-list.js';
import { askedText, sentPart, sentWhole } from './iterate-messages.js';
import { joined, oneLine, section, titleOf } from './iterate-text.js';
import { clip } from './iterate-record.js';
import { formatInZone } from './schedule.js';

/** The list of jobs in words: what `fleetherd iterate jobs` prints, and the same list in the messages (iterate-pick.ts). */

/** An entry with as much of its job as there is. */
export type ListedEntry = EntryBase & Partial<Pick<IterateItem, 'what' | 'evidence' | 'done' | 'verify' | 'added' | 'addedMore' | 'files' | 'commit' | 'shelf' | 'note' | 'landHold' | 'sentBack' | 'verdict' | 'steps'>>;

export interface ListOptions {
  /** What `waitOf` goes by. */
  facts: WaitFacts;
  /** Where its work lands; none where jobs are done in place. */
  branch: string | undefined;
  locale: Locale;
  tz: string;
  /** Which jobs are checked. */
  verify?: IterateSettings['verify'];
  /** The iteration, where the command named it. */
  id?: string;
  /** Each with when it comes next. */
  routines?: ReadonlyArray<IterateRoutine & { next?: number }>;
}

const STATES: readonly EntryState[] = ['doing', 'waiting', 'queued', 'rough', 'candidate'];
const FILES = 8;
const QUOTED_CHARS = 200;
/** As much as a scheduled task may bring. */
export const WORDS_CHARS = 4_000;
/** All of what was written together, in a message; of what does not fit there is the beginning. */
const ALL_WORDS_CHARS = 12_000;
const BEGINNING_CHARS = 120;

type Say = (key: IterateMessageKey, params?: Record<string, string | number>) => string;
const sayer = (o: ListOptions): Say => (key, params) => tIterateOn(o.locale, o.branch, key, params);

/**
 * One section for each state there is something in. `toWrite` is for whoever writes them out: with the whole of
 * what was written, for as many as fit, and of the reasons to wait only those the job has itself.
 */
export function listSections(entries: readonly ListedEntry[], o: ListOptions, level: number, toWrite = false): string {
  const t = sayer(o);
  const ordered: readonly ListedEntry[] = inOrder(entries, o.facts.now);
  const whole = toWrite ? fitting(ordered) : undefined;
  return joined(
    STATES.map((state) => {
      const lines = ordered.filter((e) => e.state === state).map((e) => `- ${entryLine(e, entries, o, t, whole)}`);
      return lines.length ? section(t(`jobs.${state}`), lines.join('\n'), level) : '';
    })
  );
}

/** The entries whose words go in whole, in the order they are listed. */
function fitting(ordered: readonly ListedEntry[]): ReadonlySet<number> {
  let room = ALL_WORDS_CHARS;
  const out = new Set<number>();
  for (const state of STATES) {
    for (const e of ordered.filter((x) => x.state === state)) {
      const length = Math.min(wordsOf(e).length, WORDS_CHARS);
      if (length > room) continue;
      room -= length;
      out.add(e.n);
    }
  }
  return out;
}

/** What was written of one that is not written out, without a first line that is the title. */
function wordsOf(e: ListedEntry): string {
  const words = e.state === 'rough' || e.state === 'candidate' ? (e.words?.trim() ?? '') : '';
  return words === e.title ? '' : words.startsWith(`${e.title}\n`) ? words.slice(e.title.length).trim() : words;
}

/**
 * `whole`: for whoever writes them out, those whose words go in whole. What a scheduled task sent is nobody's word, but a
 * log or a page that was fetched: it is said to be that, and nothing in it ends the block it is in.
 */
function entryLine(e: ListedEntry, all: readonly ListedEntry[], o: ListOptions, t: Say, whole: ReadonlySet<number> | undefined): string {
  const by = (e.source === 'main' || e.source === 'check') && !e.origin ? '' : t('jobs.by', { who: whoText(e, o, t) });
  const wait = whole && e.state === 'queued' && !waitsItself(e, all, o) ? '' : waitText(e, all, o, t);
  const facts = [by, placesText(e, t), wait, shelfText(e, t), checkText(e, o, t)].filter(Boolean).join(t('jobs.sep'));
  const named = facts ? t('jobs.line', { n: e.n, title: e.title, facts }) : `#${e.n} ${e.title}`;
  const words = wordsOf(e);
  if (!words) return named;
  const sent = e.source === 'schedule';
  const line = sent ? t('jobs.sentLine', { line: named }) : named;
  if (whole?.has(e.n)) return `${line}\n  ${(sent ? fenced(clip(words, WORDS_CHARS)) : clip(words, WORDS_CHARS)).replace(/\n/g, '\n  ')}`;
  const max = whole ? BEGINNING_CHARS : QUOTED_CHARS;
  const quote = sent ? sentPart(words, max, t) : t('jobs.quote', { text: oneLine(words, max) });
  return `${line}\n  ${whole ? t('jobs.beginning', { quote, n: e.n }) : quote}`;
}

/** Of what a scheduled task brought, which one it was and when: the title is another once it is written out. */
const whoText = (e: ListedEntry, o: ListOptions, t: Say): string =>
  e.origin
    ? t('jobs.who.agent', { agent: e.origin.agent, topic: e.origin.title ?? e.origin.topic })
    : e.task === undefined
      ? t(`jobs.who.${e.source}`)
      : t('jobs.who.task', { id: e.task, at: formatInZone(e.at, o.tz) });

const waitsItself = (e: ListedEntry, all: readonly ListedEntry[], o: ListOptions): boolean => ['time', 'entry', 'alone'].includes(waitOf(e, all, o.facts)?.why ?? '');

function waitText(e: ListedEntry, all: readonly ListedEntry[], o: ListOptions, t: Say): string {
  const at = (epoch: number): string => formatInZone(epoch, o.tz);
  if (o.facts.over) return '';
  if (e.state === 'rough' && e.notBefore !== undefined && e.notBefore > o.facts.now) return t('jobs.wait.time', { at: at(e.notBefore) });
  return e.state === 'queued' ? waitWords(waitOf(e, all, o.facts), at, t) : '';
}

function waitWords(wait: EntryWait | undefined, at: (epoch: number) => string, t: Say): string {
  switch (wait?.why) {
    case undefined:
      return t('jobs.wait.none');
    case 'time':
      return t('jobs.wait.time', { at: at(wait.until) });
    case 'entry':
      return entryWaitWords(wait, t);
    case 'alone':
      return t(wait.n === undefined ? 'jobs.wait.alone' : 'jobs.wait.beside', { n: wait.n ?? '' });
    case 'quota':
    case 'rest':
      return wait.until === undefined ? t(`jobs.wait.${wait.why}Open`) : t(`jobs.wait.${wait.why}`, { at: at(wait.until) });
    case 'budget':
      return t('jobs.wait.budget', { at: at(wait.until) });
    case 'hours':
      return t('jobs.wait.hours', { at: at(wait.until) });
    case 'line':
    case 'paused':
    case 'draft':
      return t(`jobs.wait.${wait.why}`);
    default: {
      const _exhaustive: never = wait;
      throw new Error(`unknown wait: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

function entryWaitWords(wait: Extract<EntryWait, { why: 'entry' }>, t: Say): string {
  if (!wait.paths?.length) return t('jobs.wait.entry', { n: wait.n });
  return t(wait.basis === 'planned' ? 'jobs.wait.entryPlanned' : 'jobs.wait.entryActual', { n: wait.n, files: filesText(wait.paths, t) });
}

function filesText(files: readonly string[], t: Say): string {
  const shown = files.slice(0, FILES).join(t('jobs.comma'));
  return files.length > FILES ? t('jobs.more', { files: shown, n: files.length - FILES }) : shown;
}

/** What it changed once it is finished, and what it is to change before. */
function placesText(e: ListedEntry, t: Say): string {
  const files = (e.state === 'waiting' ? e.files : e.touches) ?? [];
  return files.length ? t(e.state === 'waiting' ? 'jobs.changed' : 'jobs.touches', { files: filesText(files, t) }) : '';
}

function shelfText(e: ListedEntry, t: Say): string {
  if (e.state !== 'waiting' || !e.shelf) return '';
  if (e.shelf === 'waiting') return e.landHold ? landHoldText(e.landHold, t) : '';
  return t(`jobs.shelf.${e.shelf}`, { why: oneLine(e.note ?? '', QUOTED_CHARS) });
}

function landHoldText(hold: NonNullable<ListedEntry['landHold']>, t: Say): string {
  switch (hold.why) {
    case 'ask':
    case 'empty':
      return t(`jobs.hold.${hold.why}`);
    case 'only':
    case 'docs':
    case 'paths':
    case 'protected':
      return t(`jobs.hold.${hold.why}`, { files: filesText(hold.files, t) });
    case 'checks':
      return hold.checks.length ? t('jobs.hold.checks', { checks: filesText(hold.checks, t) }) : t('jobs.hold.checksNone');
    default: {
      const _exhaustive: never = hold;
      throw new Error(`unknown landHold: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** That one is not checked, or was not. */
function checkText(e: ListedEntry, { verify }: ListOptions, t: Say): string {
  if (e.state === 'waiting') return unchecked(e) ? t('jobs.unchecked') : '';
  return needsCheck({ verify }, e) ? '' : t('jobs.noCheck');
}

/** The same in full: who said so, and why. */
function checkLine(e: ListedEntry, { verify }: ListOptions, t: Say): string {
  const alone = e.state === 'waiting' ? unchecked(e) : !needsCheck({ verify }, e);
  if (!alone) return e.state !== 'waiting' && e.check?.by === 'person' ? t('jobs.check.wanted') : '';
  const how = t(e.state === 'waiting' ? 'jobs.check.was' : 'jobs.check.none');
  if (!e.check || e.check.need) return how;
  return `${how}${e.check.by === 'person' ? t('jobs.check.person') : t('jobs.check.main', { why: e.check.why ?? '' })}`;
}

/** A small thing that the check of a job came across, as the words of its entry: they have to do without that check. */
export const foundIn = (note: string, { n, title }: Pick<EntryBase, 'n' | 'title'>, locale: Locale): string => `${note}\n${tIterate(locale, 'jobs.foundIn', { n, title })}`;

/** The routines, a line each: when each comes next, and what came of it last. */
export function routineLines({ routines = [], ...o }: ListOptions): string {
  const t = sayer(o);
  const at = (epoch: number): string => formatInZone(epoch, o.tz);
  return routines
    .map(({ what, cron, off, next, last }) => {
      const came = last && t(`jobs.routine.${last.skipped ?? 'last'}`, { at: at(last.planned), n: last.n ?? '' });
      const facts = [off ? t('jobs.routine.off') : next === undefined ? '' : t('jobs.routine.next', { at: at(next) }), came ?? ''];
      return `- ${t('jobs.routine', { title: titleOf(what), cron, facts: facts.filter(Boolean).join(t('jobs.sep')) || '-' })}`;
    })
    .join('\n');
}

/** `iterate jobs`. */
export function jobsText(entries: readonly ListedEntry[], o: ListOptions): string {
  const t = sayer(o);
  const [first] = STATES.flatMap((state) => entries.filter((e) => e.state === state));
  return joined([
    first ? listSections(entries, o, 1) : t('jobs.empty'),
    o.routines?.length ? section(t('jobs.routines'), routineLines(o)) : '',
    first ? t('jobs.hint', { tz: o.tz, id: o.id ? ` ${o.id}` : '', n: first.n }) : '',
  ]);
}

/** `iterate jobs 12`: everything there is about one. */
export function jobText(e: ListedEntry, all: readonly ListedEntry[], o: ListOptions): string {
  const t = sayer(o);
  const at = (key: 'jobs.at' | 'jobs.notBefore', epoch: number): string => t(key, { at: formatInZone(epoch, o.tz), tz: o.tz });
  const { what, evidence = '', done = '', verify = '' } = e;
  const state = [t(`jobs.state.${e.state}`), waitText(e, all, o, t), shelfText(e, t)].filter(Boolean).join(t('jobs.sep'));
  const facts = [
    t('jobs.state', { state }),
    t('jobs.from', { who: whoText(e, o, t) }),
    at('jobs.at', e.at),
    e.notBefore === undefined ? '' : at('jobs.notBefore', e.notBefore),
    e.touches?.length ? t('jobs.willChange', { files: e.touches.join(t('jobs.comma')) }) : '',
    e.files?.length ? t('jobs.didChange', { files: e.files.join(t('jobs.comma')) }) : '',
    e.commit && o.branch !== undefined ? t('record.commit', { commit: e.commit }) : '',
    e.sentBack ? t('record.sentBack', { count: e.sentBack }) : '',
    checkLine(e, o, t),
  ];
  return joined([
    `#${e.n} ${e.title}`,
    facts.filter(Boolean).join('\n'),
    e.words ? section(t('jobs.words'), e.source === 'schedule' ? sentWhole(e.words, t) : e.words) : '',
    what === undefined ? '' : askedText({ what, evidence, done, verify, ...(e.added ? { added: e.added } : {}), ...(e.addedMore ? { addedMore: e.addedMore } : {}) }, t),
  ]);
}
