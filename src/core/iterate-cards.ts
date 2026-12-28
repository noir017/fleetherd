import type { Locale } from './i18n/index.js';
import { tIterateOn, type IterateMessageKey } from './i18n/iterate.js';
import { unchecked } from './iterate-check.js';
import { interpretRecord, type RecordKind } from './iterate-outcome.js';
import { clip } from './iterate-record.js';
import { minutesText, stepKey } from './iterate-tally.js';
import { ITERATE, lineOf, topicIds, type IterateItem, type Iteration, type JobStep, type JobTopics, type OverJob } from './iterate.js';
import { failureLine, replyLine } from './topic-stage.js';

/**
 * The card each job has in the main topic: what happened to it so far, and how it stands. For the
 * person alone; no agent is sent it. Made from the state each time, so it is never behind it for long.
 */

export interface JobCard {
  n: number;
  text: string;
}

/** The cards of the jobs that can still change, oldest first. */
export function jobCards(it: Iteration, locale: Locale): JobCard[] {
  const items = it.entries.flatMap((i) => (i.steps ? [cardOf(it, { ...i, unchecked: unchecked(i) && standing(it, i) !== undefined }, topicIds(i), i.steps, standing(it, i), locale)] : []));
  return [...(it.over ?? []).map((o) => cardOf(it, o, o.topics, o.steps, ending(o), locale)), ...items].sort((a, b) => a.n - b.n);
}

type Line = readonly [key: IterateMessageKey, why?: string] | undefined;

function cardOf(it: Iteration, job: { n: number; title: string; unchecked?: boolean }, topics: JobTopics, steps: readonly JobStep[], stands: Line, locale: Locale): JobCard {
  const t = (key: IterateMessageKey, params: Record<string, string | number> = {}): string => tIterateOn(locale, it.project.branch, key, params);
  const lines = steps.filter(shown).map((s, i, all) => stepLine(s, t(stepKey(all, i), {}), topics, t));
  if (job.unchecked) lines.push(t('job.unchecked'));
  if (stands) lines.push(t(stands[0], { why: gist(stands[1] ?? '') }));
  const title = job.title.replace(/[[\]]/g, (c) => (c === '[' ? '(' : ')'));
  return { n: job.n, text: `${t('job.head', { n: job.n, title: linked(title, topics.worker) })}\n${lines.map((l) => `- ${l}`).join('\n')}` };
}

const linked = (text: string, topic: string | undefined): string => (topic ? `[${text}](?t=${topic})` : text);

/** How a job stands tells of the wait, and of a merge unless the job had to go back for it. */
const shown = (s: JobStep): boolean => s.what === 'work' || s.what === 'check' || s.bad === 'conflict' || s.bad === 'broken';

function stepLine(s: JobStep, name: string, topics: JobTopics, t: (key: IterateMessageKey, params?: Record<string, string | number>) => string): string {
  const said = clip(s.why ?? '', ITERATE.stepChars);
  const what = s.what === 'check' ? linked(name, topics.reviewer) : name;
  if (s.bad) return t('job.bad', { what, why: t(`job.bad.${s.bad}`, { why: s.bad === 'broken' ? failureLine(said) : gist(said) }) });
  if (s.end === undefined) return t('job.on', { what });
  if (s.at === undefined) return t('job.good', { what, time: '' }).trim();
  const min = Math.round((s.end - s.at) / 60_000);
  return t('job.good', { what, time: min < 1 ? t('job.moment') : minutesText(min, t) });
}

/** Where a job stands that is not over; undefined while its last step says it. */
function standing(it: Iteration, item: IterateItem): Line {
  if (item.shelf) return [item.shelf === 'rework' && !item.accepted ? 'job.is.redo' : `job.is.${item.shelf}`, item.note];
  const line = lineOf(it, item.n);
  if (line?.stopped) return ['job.is.stopped'];
  return line?.phase === 'merge' ? ['job.is.merging'] : undefined;
}

const ENDING_KEY: Readonly<Record<RecordKind, IterateMessageKey | undefined>> = {
  bypassed_undelivered: 'job.was.bypassedUndelivered',
  bypassed_unverified: 'job.was.bypassedUnverified',
  legacy_unverified: 'job.was.legacyUnverified',
  rejected_unchecked: 'job.was.rejectedAlone',
  rejected: 'job.was.rejected',
  verified_landed: 'job.was.landed',
  delivered_landed: 'job.was.landed',
  refused: 'job.was.refused',
  empty: 'job.was.empty',
  conflict: 'job.was.conflict',
  trouble: 'job.was.trouble',
  unneeded: 'job.was.unneeded',
  declined: 'job.was.declined',
  skipped: 'job.was.skipped',
  undelivered_blocked: undefined,
  unverified_blocked: undefined,
  delivered_waiting: undefined,
  verified_waiting: undefined,
  picked: undefined,
  none: undefined,
};

function ending(o: OverJob): Line {
  const { kind } = interpretRecord(o);
  if (kind === 'skipped') return o.note ? ['job.was.skippedWhy', o.note] : ['job.was.skipped'];
  if (kind === 'legacy_unverified') return ['job.was.legacyUnverified'];
  const key = ENDING_KEY[kind];
  return key ? [key, o.note] : undefined;
}

/** What a reason comes to in one sentence, without the word it is headed by. */
function gist(text: string): string {
  const line = replyLine(text.replace(/^\s*(?:\*\*)?(?:reason|原因|理由)(?:\*\*)?\s*[:：]\s*(?:\*\*)?/i, '')) ?? '';
  return (/^.{6,}?(?:[。！？]|[.!?](?= ))/.exec(line)?.[0] ?? line).replace(/[。.]$/, '');
}
