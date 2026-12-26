import type { Locale } from './i18n/index.js';
import { tIterate, tIterateOn, type IterateMessageKey } from './i18n/iterate.js';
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
  /** Where its work lands; none where it is done in place. */
  branch: string | undefined;
  locale: Locale;
}): string {
  const t: Say = (key, params) => tIterateOn(o.locale, o.branch, key, params);
  return joined([
    section(t('worker.what'), o.job.what),
    section(t('worker.evidence'), o.job.evidence),
    section(t('worker.done'), o.job.done),
    added(o.added, t, 1),
    o.rules?.trim() ? section(t('work.rules'), o.rules) : '',
    o.only ? section(t('only.title'), t('work.only', { only: placesText(o.only) })) : '',
    o.alone && (o.branch !== undefined || o.job.verify.trim()) ? section(t('work.aloneTitle'), t('work.alone', { verify: o.job.verify })) : '',
    t('work.how', { branch: o.itemBranch, rules: o.files.length ? t('worker.rules', { files: o.files.join(', ') }) : '' }),
  ]);
}

/** To the worker of a job nobody checks: how that would be done, for it to do itself, and to say what it saw. */
export const aloneText = (verify: string, locale: Locale): string => section(tIterate(locale, 'work.aloneTitle'), tIterate(locale, 'work.alone', { verify }));

/** The checker's task and, after it, what is not part of that: `reviewer.body` was tried out and stays as it is. */
export function checkMessage(task: string, { rules, only, locale }: { rules?: string; only?: readonly string[]; locale: Locale }): string {
  return joined([
    task,
    tIterate(locale, 'check.more'),
    rules?.trim() ? section(tIterate(locale, 'check.rules'), rules) : '',
    only ? section(tIterate(locale, 'only.title'), tIterate(locale, 'check.only', { only: placesText(only) })) : '',
  ]);
}

/** The checker's message where jobs are done in place: what was asked, what the person says of how to check it, and what its worker says, for want of a commit to look at. `t` speaks of that iteration. */
export function checkHere(o: { job: JobText; added?: readonly string[]; direction: string; rules?: string; said?: string; previous?: string; handIn: string }, t: Say): string {
  return joined([
    t('here.check.intro'),
    section(t('worker.what'), o.job.what),
    section(t('worker.evidence'), o.job.evidence),
    section(t('worker.done'), o.job.done),
    added(o.added, t, 1),
    section(t('here.check.how'), joined([o.rules ?? '', o.job.verify])),
    section(t('main.direction'), o.direction),
    section(t('here.check.said'), o.said ?? ''),
    o.previous ? t('reviewer.previous', { note: o.previous }) : '',
    o.handIn,
  ]);
}
