import type { Locale } from './i18n/index.js';
import { tIterate, type IterateMessageKey } from './i18n/iterate.js';
import { badKey, lastedText, stepKey, whole, type SpentStep } from './iterate-tally.js';
import { formatInZone } from './schedule.js';

/**
 * What stays on record of a job: what was asked, word for word, and each step with its times and the
 * whole of what was said of it. That is long, so only the log has it. The state keeps the latest
 * records without (`briefOf`); one that is written again from there gets it back from the line
 * before (`refilled`).
 */

/** Past this a text on record is cut, which its `…More` tells of. Whatever is handed in or typed is shorter. */
const WHOLE_CHARS = 20_000;
/** The files of one change on record. */
const FILES_KEPT = 200;
/** How much of a note the state keeps, and the agents are sent. */
export const NOTE_CHARS = 4_000;

/** The four parts of a job as they were handed in, and what the person told the worker about it since. */
export interface AskedJob {
  what: string;
  evidence: string;
  done: string;
  verify: string;
  added?: string[];
  /** How many characters of those were too many to keep. */
  addedMore?: number;
}

/** One stage of a job, for its card (`iterate-cards.ts`) and its record. `wait` is for the person to take it. */
export interface JobStep extends SpentStep {
  /** When its agent was first asked, or it was begun. */
  at?: number;
  /** When it was over; absent while it goes on. */
  end?: number;
  /** What was wrong with it: absent for one that went well. `cut` is a job that ended in the middle of it. */
  bad?: 'redo' | 'drop' | 'moved' | 'conflict' | 'broken' | 'outside' | 'blocked' | 'cut';
  /** What was said of it: why it went wrong, or a passed check's words. The card has its beginning. */
  why?: string;
  /** How many characters of that were too many to keep. */
  whyMore?: number;
}

/** One run of the person's command for once work is in (iterate-after.ts). */
export interface AfterResult {
  ok: boolean;
  at: number;
  end: number;
  /** Why it did not go through: how it ended, and the last it printed. */
  note?: string;
}

/** The part of a record that is not everywhere. */
interface Told {
  words?: string;
  task?: string;
  asked?: AskedJob;
  note?: string;
  noteMore?: number;
  steps?: JobStep[];
  files?: string[];
  filesMore?: number;
  after?: AfterResult;
  at?: number;
  topics?: Partial<Record<'worker' | 'reviewer' | 'pick', string>>;
  priorTopics?: { id: string; role: 'pick' | 'worker' | 'reviewer'; at: number }[];
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A text for the record under its name there, and how much of it was too much; nothing for an empty one. */
export function kept<K extends 'why' | 'note'>(name: K, text: string | undefined): { [P in K]?: string } & { [P in `${K}More`]?: number } {
  const more = (text?.length ?? 0) - WHOLE_CHARS;
  return { ...(text ? { [name]: text.slice(0, WHOLE_CHARS) } : {}), ...(more > 0 ? { [`${name}More`]: more } : {}) } as ReturnType<typeof kept<K>>;
}

/** The words it came on the list in, and the scheduled task that sent them. */
export const cameIn = ({ words, task }: Pick<Told, 'words' | 'task'>): Pick<Told, 'words' | 'task'> => ({ ...(words ? { words } : {}), ...(task !== undefined ? { task } : {}) });

/** The files a job changed as they go on record. */
export function filesKept(files: readonly string[] | undefined): { files?: string[]; filesMore?: number } {
  const more = (files?.length ?? 0) - FILES_KEPT;
  return { ...(files?.length ? { files: files.slice(0, FILES_KEPT) } : {}), ...(more > 0 ? { filesMore: more } : {}) };
}

/** What was asked, with one more thing the person said. */
export function withAdded(asked: Pick<AskedJob, 'added' | 'addedMore'>, text: string): Pick<AskedJob, 'added' | 'addedMore'> {
  const more = (asked.addedMore ?? 0) + Math.max(0, text.length - WHOLE_CHARS);
  return { added: [...(asked.added ?? []), text.slice(0, WHOLE_CHARS)], ...(more ? { addedMore: more } : {}) };
}

/** A step without what was said of it. */
export type BriefStep = Omit<JobStep, 'why' | 'whyMore'>;

/** What a job collided with, from then until its worker has put it right. */
export function collidedWith(steps: readonly JobStep[] = []): string | undefined {
  const last = steps.filter((s) => s.end !== undefined).at(-1);
  return last?.what === 'merge' && last.bad === 'conflict' ? (last.why ?? '') : undefined;
}

export const briefSteps = (steps: readonly JobStep[]): BriefStep[] => steps.map(({ why: _why, whyMore: _whyMore, ...step }) => step);

/** A record without what makes it long. */
export function briefOf<T extends Told>(rec: T): T {
  const { words: _words, task: _task, asked: _asked, noteMore: _more, files: _files, filesMore: _filesMore, ...rest } = rec;
  return {
    ...rest,
    ...(rec.note !== undefined ? { note: clip(rec.note, NOTE_CHARS) } : {}),
    ...(rec.steps ? { steps: briefSteps(rec.steps) } : {}),
    ...(rec.after ? { after: { ok: rec.after.ok, at: rec.after.at, end: rec.after.end } } : {}),
  } as T;
}

function withPriorTopics<T extends Told>(rec: T, priorTopics: Told['priorTopics']): T {
  return priorTopics ? { ...rec, priorTopics } : rec;
}

/** A record as the log takes it: a short one with what the line before under its key has. Its steps are the same ones. */
export function refilled<T extends Told>(rec: T, was: T | undefined): T {
  if (!was) return rec;
  const mergedPrior = mergePriorTopics(rec, was);
  if (rec.asked) return withPriorTopics(rec, mergedPrior);
  // Of a picking there is only what it said.
  if (!was.asked) {
    const base = was.note !== undefined && rec.note === clip(was.note, NOTE_CHARS) ? { ...rec, note: was.note, ...(was.noteMore !== undefined ? { noteMore: was.noteMore } : {}) } : rec;
    return withPriorTopics(base, mergedPrior);
  }
  const { asked, note, noteMore, steps, files, filesMore, after } = was;
  return withPriorTopics({
    ...rec,
    ...cameIn(was),
    asked,
    ...(note !== undefined ? { note } : {}),
    ...(noteMore !== undefined ? { noteMore } : {}),
    ...(files ? { files } : {}),
    ...(filesMore !== undefined ? { filesMore } : {}),
    ...(rec.steps ? { steps: rec.steps.map((step, i) => ({ ...step, ...saidOf(steps?.[i]) })) } : {}),
    // Of another run it is not what that one said.
    ...(after && rec.after?.at === after.at && rec.after.ok === after.ok ? { after } : {}),
  }, mergedPrior);
}

function mergePriorTopics(rec: Told, was: Told): { id: string; role: 'pick' | 'worker' | 'reviewer'; at: number }[] | undefined {
  const currentIds = new Set(Object.values(rec.topics ?? {}).filter((x): x is string => Boolean(x)));
  const seen = new Set<string>();
  const out: { id: string; role: 'pick' | 'worker' | 'reviewer'; at: number }[] = [];
  const push = (id: string | undefined, role: 'pick' | 'worker' | 'reviewer', at: number): void => {
    if (!id || currentIds.has(id) || seen.has(id)) return;
    seen.add(id);
    out.push({ id, role, at });
  };
  for (const p of was.priorTopics ?? []) push(p.id, p.role, p.at);
  const wasAt = was.at ?? rec.at ?? 0;
  for (const role of ['pick', 'worker', 'reviewer'] as const) push(was.topics?.[role], role, wasAt);
  for (const p of rec.priorTopics ?? []) push(p.id, p.role, p.at);
  return out.length ? out : undefined;
}

/** Whether its title, the words it came in, what was asked or any reason has `text` in it, in whatever case. */
export function mentions(rec: Told & { title: string }, text: string): boolean {
  const { asked, steps = [] } = rec;
  const all = [rec.title, rec.words, rec.note, asked?.what, asked?.evidence, asked?.done, asked?.verify, ...(asked?.added ?? []), ...steps.map((s) => s.why), rec.after?.note];
  const find = text.trim().toLowerCase();
  return all.some((part) => part?.toLowerCase().includes(find));
}

const saidOf = ({ why, whyMore }: Pick<JobStep, 'why' | 'whyMore'> = {}): Pick<JobStep, 'why' | 'whyMore'> => ({
  ...(why !== undefined ? { why } : {}),
  ...(whyMore !== undefined ? { whyMore } : {}),
});

// ───────────────────────────── as text ─────────────────────────────

type Say = (key: IterateMessageKey, params?: Record<string, string | number>) => string;

export function spanText(s: Pick<JobStep, 'at' | 'end'>, tz: string, t: Say): string {
  const from = s.at === undefined ? undefined : formatInZone(s.at, tz);
  const to = s.end === undefined ? undefined : formatInZone(s.end, tz);
  if (from === undefined) return to === undefined ? '' : t('record.until', { at: to });
  if (to === undefined) return t('record.since', { at: from });
  const day = from.slice(0, 'YYYY-MM-DD '.length);
  return t('record.span', { from, to: to.startsWith(day) ? to.slice(day.length) : to, time: lastedText(s.end! - s.at!, t) });
}

/** A text and, where it was cut, how much is missing. */
export function withMore(text: string, more: number | undefined, t: Say): string {
  return more ? `${text}\n${t('record.cut', { n: whole(more) })}` : text;
}

function stepText(steps: readonly JobStep[], i: number, said: boolean, o: { branch: string | undefined; tz: string }, t: Say): string {
  const s = steps[i]!;
  const what = `${t(stepKey(steps, i))}${spanText(s, o.tz, t)}`;
  const why = said && s.why ? `\n${withMore(s.why, s.whyMore, t).replace(/^(?=.)/gm, '  ')}` : '';
  const wrong = badKey(s);
  if (wrong) {
    const bad = t(wrong, { main: o.branch ?? '', why: '' }).trim();
    return t('job.bad', { what, why: why ? bad : bad.replace(/[:：]$/, '') }) + why;
  }
  // Only the wait can still be going on in a record, and it neither goes well nor badly.
  return (s.what === 'wait' ? what : t('job.good', { what, time: '' }).trim()) + why;
}

/** The steps, one after another, each with why it went wrong; empty for a record that has no times. `but`: words that stand elsewhere. */
export function stepsText(steps: readonly JobStep[], o: { branch: string | undefined; tz: string; locale: Locale; but: JobStep | undefined }): string {
  if (!steps.some((s) => s.at !== undefined || s.end !== undefined)) return '';
  const t: Say = (key, params) => tIterate(o.locale, key, params);
  return [t('record.steps', { tz: o.tz }), ...steps.map((s, i) => `- ${stepText(steps, i, s !== o.but, o, t)}`)].join('\n');
}
