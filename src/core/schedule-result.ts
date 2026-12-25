import type { Locale } from './i18n/index.js';
import { tWorkflows, type WorkflowMessageKey } from './i18n/workflows.js';
import { WORDS_CHARS } from './iterate-list-text.js';
import { bashStatus, oneLine, type BashOutcome } from './schedule.js';

/** What a run of a scheduled task puts on an iteration's list (daemon/schedule-service.ts `bring`), or undefined where it said nothing. */

/** All of it, with what is said about it. */
export const RESULT_CHARS = WORDS_CHARS;

/** Half a character is refused by more than one model's API. */
const endOf = (text: string, max: number): string => text.slice(-max).replace(/^[\uDC00-\uDFFF]/, '');
const beginningOf = (text: string, max: number): string => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

type Said = (key: WorkflowMessageKey, params?: Record<string, string | number>) => string;
const sayer = (locale: Locale): Said => (key, params) => tWorkflows(locale, key, params);

/** The end of a command's output: that is where it says what came of it. */
export function commandResult(r: BashOutcome, timeoutMs: number, locale: Locale): string | undefined {
  const t = sayer(locale);
  const out = r.tail.trimEnd().replace(/^(?:[^\S\n]*\n)+/, '');
  if (!out) return undefined;
  const { error } = bashStatus(r, timeoutMs, locale);
  const head = error === undefined ? '' : `${t('schedule.iterate.failed', { why: oneLine(error) })}\n`;
  // Counted as the run counts it: of a long output only the end is here.
  const total = r.bytes - Buffer.byteLength(r.tail) + Buffer.byteLength(out);
  const note = (bytes: number): string => `${t('schedule.iterate.cutBefore', { bytes })}\n`;
  if (head.length + out.length <= RESULT_CHARS && total === Buffer.byteLength(out)) return `${head}${out}`;
  const kept = endOf(out, RESULT_CHARS - head.length - note(total).length);
  return `${head}${note(total - Buffer.byteLength(kept))}${kept}`;
}

/** The beginning of an agent's answer. `failure`: why its turn counts as failed. */
export function replyResult(reply: string | undefined, failure: string | undefined, locale: Locale): string | undefined {
  const t = sayer(locale);
  const text = reply?.trim() ?? '';
  if (!text) return undefined;
  const head = failure === undefined ? '' : `${t('schedule.iterate.failed', { why: oneLine(failure) })}\n`;
  if (head.length + text.length <= RESULT_CHARS) return `${head}${text}`;
  const note = (chars: number): string => `\n${t('schedule.iterate.cutAfter', { chars })}`;
  const kept = beginningOf(text, RESULT_CHARS - head.length - note(text.length).length);
  return `${head}${kept}${note(text.length - kept.length)}`;
}
