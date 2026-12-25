import type { Locale } from './i18n/index.js';
import { tIterate, type IterateMessageKey } from './i18n/iterate.js';
import { joined, section } from './iterate-text.js';
import type { JobText } from './iterate.js';

/** What the worker and the checker are told of a job. When they are sent it is iterate-messages.ts's to say. */

type Say = (key: IterateMessageKey, params?: Record<string, string | number>) => string;

/** What the person said since (`IterateItem.added`): for the checker, who would send it back as unasked for, and for a worker that has not seen the conversation. */
export function added(texts: readonly string[] | undefined, t: Say, level: number): string {
  return texts ? section(t('worker.added'), texts.map((text) => `- ${text.replace(/\n/g, '\n  ')}`).join('\n'), level) : '';
}

/** Where changes may be made (`settings.only`), in words. */
export const placesText = (only: readonly string[]): string => only.map((p) => `\`${p}\``).join(', ');

/**
 * The job as its worker gets it. `files` are the project's own rules, `rules` what the person wants of every job, `only`
 * all it may change. `alone`: nobody checks it.
 */
export function workMessage(o: {
  job: JobText;
  added?: readonly string[];
  files: readonly string[];
  rules?: string;
  only?: readonly string[];
  alone?: boolean;
  itemBranch: string;
  branch: string;
  locale: Locale;
}): string {
  const t: Say = (key, params) => tIterate(o.locale, key, { main: o.branch, ...params });
  return joined([
    section(t('worker.what'), o.job.what),
    section(t('worker.evidence'), o.job.evidence),
    section(t('worker.done'), o.job.done),
    added(o.added, t, 1),
    o.rules?.trim() ? section(t('work.rules'), o.rules) : '',
    o.only ? section(t('only.title'), t('work.only', { only: placesText(o.only) })) : '',
    o.alone ? aloneText(o.job.verify, o.locale) : '',
    t('work.how', { branch: o.itemBranch, rules: o.files.length ? t('worker.rules', { files: o.files.join(', ') }) : '' }),
  ]);
}

/** To the worker of a job nobody checks: how that would be done, for it to do itself, and to say what it saw. */
export const aloneText = (verify: string, locale: Locale): string => section(tIterate(locale, 'work.aloneTitle'), tIterate(locale, 'work.alone', { verify }));

/** To a worker whose turn ended without a commit. */
export const workNudge = (locale: Locale): string => tIterate(locale, 'work.commit');

/** The checker's task and, after it, what is not part of that: `reviewer.body` was tried out and stays as it is. */
export function checkMessage(task: string, { rules, only, locale }: { rules?: string; only?: readonly string[]; locale: Locale }): string {
  return joined([
    task,
    tIterate(locale, 'check.more'),
    rules?.trim() ? section(tIterate(locale, 'check.rules'), rules) : '',
    only ? section(tIterate(locale, 'only.title'), tIterate(locale, 'check.only', { only: placesText(only) })) : '',
  ]);
}
