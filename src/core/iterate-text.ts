import { clip } from './iterate-record.js';

/** Small pieces of text the loop's messages, reasons and names are made of. */

/** Nothing where there is nothing to say under it. */
export function section(title: string, body: string, level = 1): string {
  return body.trim() && `${'#'.repeat(level)} ${title}\n${body.trim()}`;
}

export function joined(parts: readonly string[]): string {
  return parts.filter((p) => p.trim()).join('\n\n');
}

export function oneLine(text: string, max: number): string {
  return clip(text.replace(/\s+/g, ' ').trim(), max);
}

const TITLE_CHARS = 60;

const FENCE = /^\s*(?:`{3,}[^`]*|~{3,}.*)$/;

/** What a text says, and then what stands in its blocks of code. */
function outsideFirst(text: string): string[] {
  const said: string[] = [];
  const code: string[] = [];
  let into = said;
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) into = into === said ? code : said;
    else into.push(line);
  }
  return [...said, ...code];
}

/** A job's name: the first line of what is to be done, or the first sentence of a line that is too long for one. */
export function titleOf(what: string): string {
  const line = outsideFirst(what).map((l) => l.replace(/^\s*(?:#{1,6}|[-*+]|\d+[.)])\s+/, '').replace(/\*\*|`/g, '').trim()).find(Boolean) ?? '';
  const sentence = line.length > TITLE_CHARS ? /^.{4,}?(?:[。！？]|[.!?](?= ))/.exec(line)?.[0].replace(/[。.]$/, '') : undefined;
  return sentence && sentence.length <= TITLE_CHARS ? sentence : clip(line, TITLE_CHARS);
}

export function short(sha: string | undefined): string {
  return sha?.slice(0, 9) ?? '';
}
