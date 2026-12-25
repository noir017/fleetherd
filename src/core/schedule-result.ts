import type { Locale } from './i18n/index.js';
import { tWorkflows, type WorkflowMessageKey } from './i18n/workflows.js';
import { WORDS_CHARS } from './iterate-list-text.js';
import { bashStatus, oneLine, type BashOutcome, type ScheduleRunStatus } from './schedule.js';

/** What a run of a scheduled task puts on an iteration's list (daemon/schedule-service.ts `bring`), or undefined where it said nothing. */

/** All of it, with what is said about it. */
export const RESULT_CHARS = WORDS_CHARS;

/** Half a character is refused by more than one model's API. */
const beginningOf = (text: string, max: number): string => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

type Said = (key: WorkflowMessageKey, params?: Record<string, string | number>) => string;
const sayer = (locale: Locale): Said => (key, params) => tWorkflows(locale, key, params);

/** What a terminal takes for colours, links and the like and shows nobody, and any other character that is none. */
const CODES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
/** As long as such a code gets. */
const CODE_BYTES = 512;

/** Where the next character begins that is not a part of such a code: at `at`, or a little later. */
function startAt(raw: Buffer, at: number): number {
  const from = Math.max(0, at - CODE_BYTES);
  const code = [...raw.toString('latin1', from, at + CODE_BYTES).matchAll(CODES)].find((m) => from + m.index < at && from + m.index + m[0].length > at);
  if (code) return from + code.index + code[0].length;
  const next = [0, 1, 2, 3].find((i) => ((raw[at + i] ?? 0) & 0xc0) !== 0x80);
  return at + (next ?? 0);
}

/**
 * The end of a command's output: that is where it says what came of it. It is cut as the bytes it was written in, which
 * may be no UTF-8: how many of them went before cannot be told from the text.
 */
export function commandResult(r: BashOutcome, timeoutMs: number, locale: Locale): string | undefined {
  const t = sayer(locale);
  const raw = r.raw ?? Buffer.from(r.tail);
  const gone = Math.max(0, r.bytes - raw.length);
  const from = (at: number): string => raw.toString('utf8', at).replace(CODES, '').trimEnd();
  const all = from(0).replace(/^(?:[^\S\n]*\n)+/, '');
  if (!all) return undefined;
  const { error } = bashStatus(r, timeoutMs, locale);
  const head = error === undefined ? '' : `${t('schedule.iterate.failed', { why: oneLine(error) })}\n`;
  if (!gone && head.length + all.length <= RESULT_CHARS) return `${head}${all}`;
  const note = (bytes: number): string => `${t('schedule.iterate.cutBefore', { bytes })}\n`;
  const room = RESULT_CHARS - head.length - note(r.bytes).length;
  let [low, at] = [0, raw.length];
  while (low < at) {
    const middle = (low + at) >> 1;
    if (from(startAt(raw, middle)).length <= room) at = middle;
    else low = middle + 1;
  }
  at = startAt(raw, at);
  return `${head}${note(gone + at)}${from(at)}`;
}

/** How a turn ended: `reported` is what its agent said was wrong (`schedule fail`). */
export interface TurnEnd {
  status: ScheduleRunStatus;
  reported?: string;
}

/** Said of a turn that has a reply all the same, so not as its record has it. */
function turnFailed({ status, reported }: TurnEnd, t: Said): string {
  if (status === 'ok') return '';
  const why = reported !== undefined ? t('schedule.iterate.reported', { why: oneLine(reported) }) : status === 'refused' ? t('schedule.iterate.refused') : undefined;
  return `${why === undefined ? t('schedule.iterate.failedOnly') : t('schedule.iterate.failed', { why })}\n`;
}

/** The beginning of an agent's answer. */
export function replyResult(reply: string | undefined, end: TurnEnd, locale: Locale): string | undefined {
  const t = sayer(locale);
  const text = reply?.trim() ?? '';
  if (!text) return undefined;
  const head = turnFailed(end, t);
  if (head.length + text.length <= RESULT_CHARS) return `${head}${text}`;
  const note = (chars: number): string => `\n${t('schedule.iterate.cutAfter', { chars })}`;
  const kept = beginningOf(text, RESULT_CHARS - head.length - note(text.length).length);
  return `${head}${kept}${note(text.length - kept.length)}`;
}
