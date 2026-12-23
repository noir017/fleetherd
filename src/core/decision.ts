import { replyLine } from './topic-stage.js';

/**
 * Whether a finished reply ends by asking the person for a go-ahead: the one place that reads what a
 * reply says. Off unless the operator configured words (`platforms.<id>.decide`), literal, and only
 * at the reply's end.
 *
 * The pattern was measured on 1,422 real replies (2026-12-23; one false hit in a sample of 50):
 * naming the word is not enough, the reply has to tell the person to say it. Do not loosen it
 * without measuring again.
 */

/** How much of a reply's end is read. */
export const DECIDE_CHARS = 320;

const ASKS = '(?<!(?:没|别|不用|不必|不要|不需要|无需|无须|未)[你我他她它再也都跟给对向]{0,4})(?:说|回|(?<!回)复|say|reply)[^。！？!?\\n]{0,6}?';
const NOT_AN_ASK = '(?!后?再动|再做|才做|再说|了)';

/** The word itself; one that begins or ends in a Latin letter or digit does not match inside a longer word. */
function literal(word: string): string {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `${/^\w/.test(word) ? '(?<!\\w)' : ''}${escaped}${/\w$/.test(word) ? '(?!\\w)' : ''}`;
}

/** Where the reply asks for one of `words`, or -1. */
function askIndex(ending: string, words: readonly string[]): number {
  let first = -1;
  for (const word of words) {
    if (!word) continue;
    const at = ending.search(new RegExp(`${ASKS}${literal(word)}${NOT_AN_ASK}`, 'i'));
    if (at >= 0 && (first < 0 || at < first)) first = at;
  }
  return first;
}

/** The prose sentences of `text`, in order; code fences are left out. The text may begin inside one. */
function sentences(text: string, startsFenced: boolean): string[] {
  const out: string[] = [];
  let fenced = startsFenced;
  for (const raw of text.split('\n')) {
    if (raw.trim().startsWith('```')) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) out.push(...raw.split(/(?<=[。！？!?])|(?<=\.)\s+/));
  }
  return out;
}

/**
 * What a reply asks a go-ahead for, or undefined when it asks for none. `line` is the sentence
 * before the one that asks — what is being approved — or the asking sentence when nothing precedes it.
 */
export function decisionAsked(reply: string, words: readonly string[]): { line?: string } | undefined {
  const ending = reply.trimEnd().slice(-DECIDE_CHARS);
  const at = askIndex(ending, words);
  if (at < 0) return undefined;
  const startsFenced = (ending.match(/^\s*```/gm) ?? []).length % 2 === 1;
  const before = sentences(ending.slice(0, at), startsFenced);
  const asking = `${before.pop() ?? ''}${ending.slice(at).split(/(?<=[。！？!?\n])/)[0] ?? ''}`;
  for (const sentence of [...before.reverse(), asking]) {
    const line = replyLine(sentence);
    if (line) return { line };
  }
  return {};
}
