import type { Locale } from './i18n/index.js';
import { tIterate, type IterateMessageKey } from './i18n/iterate.js';
import { ITERATE, type HandIn, type Iteration, type Role, type VerdictWord } from './iterate.js';

/**
 * What an agent hands in, read from its command or from a block at the end of its reply, and who may
 * hand in what now. `HandIn` itself is in iterate.ts: the state and its events are made of it.
 */

export type ParsedHandIn = { ok: true; hand: HandIn } | { ok: false; error: string };

const FIELDS = {
  what: ['what', '做什么'],
  evidence: ['evidence', '证据'],
  done: ['done', '算对', '做成什么样算对'],
  verify: ['verify', '怎么验'],
  question: ['question', '问题'],
  options: ['options', '选项'],
  direction: ['direction', '方向页', '方向'],
} as const;
type Field = keyof typeof FIELDS;

const VERDICTS: Readonly<Record<string, VerdictWord>> = { pass: 'pass', redo: 'redo', drop: 'drop', 通过: 'pass', 退回: 'redo', 扔掉: 'drop' };

/**
 * What an agent handed in: `words` are the command's (`['next']`, `['verdict', 'pass']`), `body` the
 * text it came with. The same for the command and for a block at the end of a reply.
 */
export function parseHandIn(words: readonly string[], body: string, locale: Locale = 'en'): ParsedHandIn {
  const text = body.trim();
  const refuse = (key: IterateMessageKey, params?: Record<string, string | number>): ParsedHandIn => ({ ok: false, error: tIterate(locale, key, params) });
  const [word = '', second = ''] = words.map((w) => w.toLowerCase());
  if (word !== 'next' && word !== 'ask' && word !== 'none' && word !== 'verdict') return refuse('refuse.action', { word });
  const verdict = word === 'verdict' ? VERDICTS[second] : undefined;
  if (word === 'verdict' && !verdict) return refuse('refuse.verdictWord', { word: second });
  if (!text) return refuse('refuse.empty');
  const hand = verdict ? ({ kind: 'verdict', verdict, reason: text } as const) : read(word as 'next' | 'ask' | 'none', text);
  if ('missing' in hand) return refuse('refuse.missing', { fields: hand.missing.join(', '), example: hand.missing[0]! });
  const long = tooLong(hand);
  return long ? refuse('refuse.tooLong', long) : { ok: true, hand };
}

function read(word: 'next' | 'ask' | 'none', text: string): HandIn | { missing: string[] } {
  if (word === 'none') return { kind: 'none', looked: text };
  if (word === 'next') {
    const f = fieldsOf(text, ['what', 'evidence', 'done', 'verify']);
    const missing = (['what', 'evidence', 'done', 'verify'] as const).filter((k) => !f[k]);
    return missing.length ? { missing } : { kind: 'next', what: f.what!, evidence: f.evidence!, done: f.done!, verify: f.verify! };
  }
  // The page is last and may hold any heading, so nothing after it is read as a part.
  const f = fieldsOf(text, ['question', 'options', 'direction'], 'direction');
  const question = f.question ?? (f.options === undefined && f.direction === undefined ? text : '');
  if (!question && !f.direction) return { missing: ['question'] };
  const options = (f.options ?? '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 6);
  return { kind: 'ask', question, options, ...(f.direction ? { direction: f.direction } : {}) };
}

function tooLong(hand: HandIn): { field: string; length: number; max: number } | undefined {
  for (const [field, value] of Object.entries(hand)) {
    if (field === 'kind' || typeof value !== 'string') continue;
    const max = field === 'direction' ? ITERATE.directionChars : ITERATE.fieldChars;
    if (value.length > max) return { field, length: value.length, max };
  }
  return undefined;
}

/**
 * `name: …` parts, each starting on a line of its own and running to the next. A name counts once:
 * a later line that happens to begin with it is text. `last` ends the reading of names.
 */
function fieldsOf(text: string, names: readonly Field[], last?: Field): Partial<Record<Field, string>> {
  const out: Partial<Record<Field, string>> = {};
  let current: Field | undefined;
  for (const line of text.split('\n')) {
    const found = current !== undefined && current === last ? undefined : fieldStart(line, names, out);
    if (found) {
      current = found.name;
      out[current] = found.rest;
    } else if (current) {
      out[current] = `${out[current] ?? ''}\n${line}`;
    }
  }
  for (const name of names) if (out[name] !== undefined) out[name] = unfolded(out[name]);
  return out;
}

/** Written as YAML would have it, a value begins with `|` and stands indented. */
function unfolded(value: string): string {
  const lines = value.trim().split('\n');
  if (!/^[|>][+-]?$/.test(lines[0]!)) return value.trim();
  const rest = lines.slice(1);
  const indent = Math.min(...rest.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
  return rest.map((l) => l.slice(indent)).join('\n').trim();
}

function fieldStart(line: string, names: readonly Field[], seen: Partial<Record<Field, string>>): { name: Field; rest: string } | undefined {
  const m = /^\s*(#{1,6}\s*)?(?:\*\*)?\s*([^\s:：*#]+)\s*(?:\*\*)?\s*([:：]?)\s*(?:\*\*)?\s*(.*)$/.exec(line);
  // A name stands with a colon, or alone as a heading.
  if (!m || !(m[3] || (m[1] && !m[4]))) return undefined;
  const word = m[2]!.toLowerCase();
  const name = names.find((n) => (FIELDS[n] as readonly string[]).includes(word));
  return name && seen[name] === undefined ? { name, rest: m[4]! } : undefined;
}

const OPENS = /^\s*(`{3,}|~{3,})\s*(?:fleetherd\s+)?iterate\b[ \t]*(.*)$/i;
/** A web page an agent answers through may drop what stands beside the fence (Gemini's does, 2026-12-23). */
const OPENS_PLAIN = /^\s*(`{3,}|~{3,})\s*(?:text|txt|plain|plaintext|ya?ml|md|markdown)?\s*$/i;
const COMMAND = /^\s*(?:fleetherd\s+)?iterate\s+((?:next|ask|none|verdict|page)\b.*)$/i;

interface Opening {
  /** The command's words. */
  words: string[];
  /** The line its text begins on. */
  from: number;
}

const wordsOf = (line: string): string[] => line.trim().split(/\s+/).filter(Boolean);

/** The block of `iterate`'s that line `i` opens, by the command's words: beside the fence, or first inside it. */
function named(lines: readonly string[], i: number): Opening | undefined {
  const info = OPENS.exec(lines[i]!)?.[2];
  if (info === undefined && !OPENS_PLAIN.test(lines[i]!)) return undefined;
  if (info?.trim()) return { words: wordsOf(info), from: i + 1 };
  const at = lines.findIndex((l, j) => j > i && l.trim());
  const words = info === undefined ? COMMAND.exec(lines[at] ?? '')?.[1] : (lines[at] ?? '');
  return words === undefined ? undefined : { words: wordsOf(words), from: at < 0 ? lines.length : at + 1 };
}

/** … or, where they are missing, by the part it begins with. */
function openingAt(lines: readonly string[], i: number): Opening | undefined {
  const byName = named(lines, i);
  if (byName || !OPENS_PLAIN.test(lines[i]!)) return byName;
  const at = lines.findIndex((l, j) => j > i && l.trim());
  const part = fieldStart(lines[at] ?? '', ['what', 'question'], {})?.name;
  return part && { words: [part === 'what' ? 'next' : 'ask'], from: at };
}

const FENCE = /^\s*(`{3,}|~{3,})/;

/** The last bare fence before `until` that can close the one on line `start`: a value may hold blocks itself. */
function closing(lines: readonly string[], start: number, until: number): number | undefined {
  const fence = FENCE.exec(lines[start]!)![1]!;
  for (let i = until - 1; i > start; i--) {
    const l = lines[i]!.trim();
    if (l.length >= fence.length && l === fence[0]!.repeat(l.length)) return i;
  }
  return undefined;
}

/** The text of a command written out whole, without the line its here-document ends on. */
function hereText(words: readonly string[], body: readonly string[]): string {
  const mark = /<<-?\s*['"]?(\w+)/.exec(words.join(' '))?.[1];
  const end = mark === undefined ? -1 : body.findIndex((l) => l.trim() === mark);
  return (end < 0 ? body : body.slice(0, end)).join('\n').trim();
}

const linesOf = (reply: string): string[] => reply.replace(/\r/g, '').split('\n');

function lastWhere(lines: readonly string[], fits: (i: number) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i--) if (fits(i)) return i;
  return -1;
}

/**
 * The hand-in at the end of a reply, for an agent that cannot run commands: the last block opened
 * with `iterate`, closed by the last bare fence at least as long.
 */
export function handInBlock(reply: string): { words: string[]; body: string; closed: boolean } | undefined {
  const lines = linesOf(reply);
  let start = lastWhere(lines, (i) => OPENS.test(lines[i]!));
  if (start < 0) start = lastWhere(lines, (i) => openingAt(lines, i) !== undefined);
  if (start < 0) return undefined;
  const { words, from } = openingAt(lines, start)!;
  const end = closing(lines, start, lines.length);
  return { words, body: hereText(words, lines.slice(from, end)), closed: end !== undefined };
}

/** Every block of `iterate`'s in a reply. One quoted in the text of another is part of that: an even number of fences lies between the two. */
function namedBlocks(lines: readonly string[]): Array<Opening & { start: number; end?: number; until: number }> {
  const out: ReturnType<typeof namedBlocks> = [];
  for (let start = 0; start < lines.length; start++) {
    const found = named(lines, start);
    if (!found) continue;
    let until = start + 1;
    for (let fences = 0; until < lines.length; until++) {
      if (fences % 2 === 1 && named(lines, until)) break;
      if (FENCE.test(lines[until]!)) fences++;
    }
    const end = closing(lines, start, until);
    out.push({ ...found, start, until, ...(end !== undefined ? { end } : {}) });
    start = until - 1;
  }
  return out;
}

/**
 * The status page at the end of a reply, for an agent that cannot run `iterate page`, and the reply
 * without it: a hand-in has a block of its own, before or after. One with other text after it is not
 * taken, or a reply that shows somebody the command would overwrite the page with the example.
 */
export function pageBlock(reply: string): { page?: { body: string; closed: boolean }; rest: string } {
  const lines = linesOf(reply);
  const blocks = namedBlocks(lines);
  const pages = blocks.filter((b) => b.words[0]?.toLowerCase() === 'page');
  const last = pages.at(-1);
  if (!last) return { rest: reply };
  const cut = new Set(pages.flatMap((p) => Array.from({ length: (p.end ?? p.until - 1) - p.start + 1 }, (_, i) => p.start + i)));
  const rest = lines.filter((_, i) => !cut.has(i)).join('\n');
  const after = lines.slice((last.end ?? last.until) + 1, last.until);
  if (last === blocks.at(-1) && after.some((l) => l.replace(FENCE, '').trim())) return { rest };
  return { page: { body: hereText(last.words, lines.slice(last.from, last.end ?? last.until)), closed: last.end !== undefined }, rest };
}

/** Whether a reply ends with a block that says nothing of what it is: most likely a hand-in whose first line got lost. */
export const endsUnnamed = (reply: string): boolean => /(?:^|\n)\s*(?:`{3,}|~{3,})\s*$/.test(reply) && handInBlock(reply) === undefined;

/** Why `role` may not hand this in now, or undefined. Checked for the command and the block alike. */
export function refusalOf(
  it: Iteration,
  role: Role,
  hand: HandIn,
  ctx: { evidence: number; evidenceDir: string; locale?: Locale }
): string | undefined {
  const locale = ctx.locale ?? 'en';
  if (role === 'worker') return tIterate(locale, 'refuse.role.worker');
  if (hand.kind === 'verdict') return verdictRefusal(it, role, hand, ctx);
  if (role !== 'main') return tIterate(locale, 'refuse.role.next');
  if (it.status === 'ended') return tIterate(locale, 'refuse.ended');
  if (it.status === 'draft') return draftRefusal(it, hand, locale);
  switch (hand.kind) {
    case 'next':
      return it.item ? tIterate(locale, 'refuse.itemOpen', { n: it.item.n }) : undefined;
    case 'none':
      return it.phase === 'choose' ? undefined : tIterate(locale, 'refuse.notAsked');
    case 'ask':
      if (!hand.question) return noQuestion(locale);
      return it.asks.length >= ITERATE.openAsks ? tIterate(locale, 'refuse.asksFull', { count: it.asks.length }) : undefined;
    default: {
      const _exhaustive: never = hand;
      throw new Error(`unknown hand-in: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** Only a page of the main agent's own needs no question with it: any other is the person's to say yes to. */
function draftRefusal(it: Iteration, hand: HandIn, locale: Locale): string | undefined {
  if (hand.kind !== 'ask' || hand.direction === undefined) return tIterate(locale, 'refuse.draft');
  return !hand.question && it.direction.text && it.direction.by === 'person' ? noQuestion(locale) : undefined;
}

const noQuestion = (locale: Locale): string => tIterate(locale, 'refuse.missing', { fields: 'question', example: 'question' });

function verdictRefusal(
  it: Iteration,
  role: Role,
  hand: Extract<HandIn, { kind: 'verdict' }>,
  ctx: { evidence: number; evidenceDir: string; locale?: Locale }
): string | undefined {
  if (role !== 'reviewer') return tIterate(ctx.locale, 'refuse.role.verdict');
  if (it.phase !== 'check' || !it.item?.commit) return tIterate(ctx.locale, 'refuse.noVerdictDue');
  if (hand.verdict === 'pass' && ctx.evidence === 0) return tIterate(ctx.locale, 'refuse.noEvidence', { evidenceDir: ctx.evidenceDir });
  return undefined;
}

/** Why `text` is no status page, or undefined. */
export function pageRefusal(text: string, locale: Locale = 'en'): string | undefined {
  if (!text) return tIterate(locale, 'refuse.page.empty');
  return text.length > ITERATE.pageChars ? tIterate(locale, 'refuse.page.long', { length: text.length, max: ITERATE.pageChars }) : undefined;
}

/** What the command prints for a hand-in that was taken. */
export function tookText(it: Iteration, hand: HandIn, locale: Locale = 'en'): string {
  if (hand.kind === 'verdict') return tIterate(locale, 'took.verdict', { commit: short(it.item?.commit) });
  if (hand.kind !== 'ask') return tIterate(locale, `took.${hand.kind}`);
  if (it.status === 'draft') return tIterate(locale, 'took.draft');
  return tIterate(locale, hand.direction !== undefined ? 'took.direction' : 'took.ask');
}

function short(sha: string | undefined): string {
  return sha?.slice(0, 9) ?? '';
}
