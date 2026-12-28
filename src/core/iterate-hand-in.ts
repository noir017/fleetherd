import type { ConfirmTier } from './confirm.js';
import type { Locale } from './i18n/index.js';
import { tIterate, tIterateOn, type IterateMessageKey } from './i18n/iterate.js';
import { checkGiven } from './iterate-check.js';
import { clip } from './iterate-record.js';
import { inPlace, ITERATE, jobOf, lineOf, type Desk, type HandIn, type Iteration, type JobText, type VerdictWord } from './iterate.js';
import { mayDo, type EntryBase } from './iterate-list.js';
import { short, titleOf } from './iterate-text.js';
import { projectPath } from './project-path.js';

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
  touches: ['touches', '会改哪里'],
  reason: ['reason', '理由', '原因'],
  did: ['done', '做过'],
  notes: ['notes', '小毛病'],
  check: ['check', '验收'],
  tried: ['tried', '试过'],
} as const;
type Field = keyof typeof FIELDS;

const PARTS = ['what', 'evidence', 'done', 'verify'] as const;

const VERDICTS: ReadonlyMap<string, VerdictWord> = new Map([['pass', 'pass'], ['redo', 'redo'], ['drop', 'drop'], ['通过', 'pass'], ['退回', 'redo'], ['扔掉', 'drop']]);

/**
 * What an agent handed in: `words` are the command's (`['next']`, `['verdict', 'pass']`), `body` the
 * text it came with. The same for the command and for a block at the end of a reply. `bare`: a job needs
 * no more than what is to be done, as where jobs are done in place.
 */
export function parseHandIn(words: readonly string[], body: string, locale: Locale = 'en', bare = false): ParsedHandIn {
  const [word = '', ...args] = commandOf(words);
  const reader = READERS.get(word.toLowerCase());
  const hand = reader ? reader(args, body.trim(), bare) : wrong(COMMANDS.test(word) ? 'refuse.command' : PERSONS.test(word) ? 'refuse.persons' : 'refuse.action', { word: clip(word.toLowerCase(), 40) });
  if ('refused' in hand) return { ok: false, error: tIterate(locale, hand.refused, hand.params) };
  const long = tooLong(hand);
  return long ? { ok: false, error: tIterate(locale, 'refuse.tooLong', long) } : { ok: true, hand };
}

/**
 * What an agent does for the person by command alone (daemon/iterate-asked.ts): a block at the end of a reply is read when
 * the turn is over, and who asked for it can be told only while that runs (security invariant 6).
 */
const COMMANDS = /^(?:new|start|resume|set|accept|refuse|back|skip|go|after|when|routine|verify)$/i;

/** What an agent may take for a command, and only the person can do, on the page (security invariant 6). As ipc/commands.ts has them, which no import reaches from here. */
const PERSONS = /^(?:restart|continue|unpause|take|merge|reject|settings?|edit|rules|delete|remove|rm|end|stop|clear|create|direction|routines|at|time|hours|look|schedule|cron|check|uncheck)$/i;

interface Wrong {
  refused: IterateMessageKey;
  params?: Record<string, string | number>;
}
const wrong = (refused: IterateMessageKey, params?: Wrong['params']): Wrong => ({ refused, params });

/** The words before what a shell reads the text from, where a command is written out whole in a block. */
function commandOf(words: readonly string[]): readonly string[] {
  const from = words.findIndex((w, i) => w.startsWith('<<') || (w.startsWith('<') && words[i - 1] === '-'));
  const own = from < 0 ? words : words.slice(0, from);
  return own.at(-1) === '-' ? own.slice(0, -1) : own;
}

/** The quotes a shell takes off. */
const unquoted = (text: string): string => /^(["'])((?:(?!\1)[\s\S])*)\1$/.exec(text)?.[2]?.trim() ?? text;

/** A text that begins on the command's line, as the command line takes it, and goes on below. */
function textOf(line: string, body: string): string {
  const inline = line.replace(/^-(?:\s+|$)/, '');
  return inline ? unquoted([unquoted(inline), body].filter(Boolean).join('\n')) : body;
}

type Reader = (args: readonly string[], body: string, bare: boolean) => HandIn | Wrong;

/** One that needs its text. */
const texted = (read: (text: string, bare: boolean) => HandIn | Wrong): Reader => (args, body, bare) => {
  const text = textOf(args.join(' '), body);
  return text ? read(text, bare) : wrong('refuse.empty');
};

/** An entry at the beginning of a line, however it is written: `12`, `#12:`, `第 12 条`, `job 12`. The command line finds it by the same (ipc/commands.ts `ENTRY`). */
const ENTRY = /^[(（[【]?(?:(?:第|no\.?|job)\s*)?#?(\d{1,5})\s?(?:号|条|件)?[)）\]】]?(?:[:：,，、。.]+(?!\d)\s*|\s+|$)([\s\S]*)$/i;
/** Alone on the line of a command that has its text below, this was meant for one. */
const MEANT = /^(?:[#\w.+-]{1,40}|第\S{1,8}[号条件])[:：,，。、]?$/;

/** One that may name an entry before its text; `jobs` have their text in parts, so that nothing else may stand beside it. */
const aimed = (jobs: boolean, read: (n: number | undefined, text: string, bare: boolean) => HandIn | Wrong): Reader => (args, body, bare) => {
  const line = args.join(' ');
  const found = ENTRY.exec(line);
  const n = found ? Number(found[1]) : undefined;
  const rest = found ? found[2]! : line;
  const beside = jobs && body !== '' && textOf(rest, '') !== '' && !fieldStart(rest, [...PARTS, 'touches'], {});
  if (n === 0 || (!found && (beside || (body !== '' && MEANT.test(line))))) return wrong('refuse.number', { word: clip(n === 0 ? '0' : line, 40) });
  if (beside) return wrong('refuse.beside', { n: n!, text: clip(rest, 60) });
  const text = textOf(rest, body);
  return text ? read(n, text, bare) : wrong('refuse.empty');
};

const READERS: ReadonlyMap<string, Reader> = new Map(Object.entries<Reader>({
  next: aimed(true, (n, text, bare) => {
    const job = readJob(text, bare);
    if ('missing' in job) return wrong('refuse.missing', { fields: job.missing.join(', '), example: job.missing[0]! });
    return 'refused' in job ? job : { kind: 'next', ...(n !== undefined ? { n } : {}), ...job };
  }),
  ask: texted(askOf),
  none: texted((text) => ({ kind: 'none', looked: text })),
  verdict: ([word = '', ...more], body) => {
    const verdict = VERDICTS.get(word.toLowerCase());
    if (!verdict) return wrong('refuse.verdictWord', { word: word.toLowerCase() });
    const text = textOf(more.join(' '), body);
    return text ? { kind: 'verdict', verdict, reason: text, notes: notesOf(text) } : wrong('refuse.empty');
  },
  decline: aimed(false, (n, text) => (n === undefined ? declinedOf(text) : { kind: 'decline', n, why: text })),
  add: texted((text, bare) => {
    const job = readJob(text, bare);
    if ('refused' in job) return job;
    return 'missing' in job ? { kind: 'add', text } : { kind: 'add', job };
  }),
  move: (args) => moveOf(args) ?? wrong('refuse.move'),
  pause: (args, body) => {
    const why = textOf(args.join(' '), body);
    return { kind: 'pause', ...(why ? { why } : {}) };
  },
  unneeded: texted((text) => ({ kind: 'unneeded', why: text })),
  done: texted((text) => ({ kind: 'done', text })),
}));

/** `12` or `#12`. */
function numberOf(word: string | undefined): number | undefined {
  const digits = /^#?(\d{1,5})$/.exec(word ?? '')?.[1];
  return Number(digits) || undefined;
}

function moveOf([at, to, mark, ...more]: readonly string[]): HandIn | undefined {
  const n = numberOf(at);
  const where = to?.toLowerCase();
  if (n === undefined || more.length) return undefined;
  if (where === 'first' || where === 'last') return mark === undefined ? { kind: 'move', n, to: where } : undefined;
  const before = numberOf(mark);
  return where !== 'before' || before === undefined || before === n ? undefined : { kind: 'move', n, to: { before } };
}

/** Something that was looked at: its first line is what, and why not stands below. */
function declinedOf(text: string): HandIn | Wrong {
  const [first = '', ...rest] = text.split('\n');
  const below = rest.join('\n').trim();
  const title = titleOf(first);
  if (!title || !below) return wrong('refuse.declineWhy');
  // What of a long line did not become the title belongs to the reason.
  const line = first.replace(/\*\*|`/g, '').trim();
  const whole = line.indexOf(title) + title.length === line.length;
  return { kind: 'decline', title, why: whole ? below : `${first.trim()}\n${below}` };
}

/** The four parts and where it changes something; `missing` when it is not all of a job. */
function readJob(whole: string, bare = false): JobText | { missing: string[] } | Wrong {
  const { text, noCheck } = checkPart(whole);
  const f = fieldsOf(text, [...PARTS, 'touches']);
  // With none of its parts named the text is what is to be done.
  if (bare && !PARTS.some((k) => f[k])) f.what = text.trim();
  const missing = PARTS.filter((k) => !f[k] && (k === 'what' || !bare));
  if (missing.length) return { missing };
  const touches = touchesOf(f.touches ?? '');
  if ('refused' in touches) return touches;
  return { what: f.what!, evidence: f.evidence ?? '', done: f.done ?? '', verify: f.verify ?? '', ...(touches.length ? { touches } : {}), ...(noCheck ? { noCheck } : {}) };
}

/** That a job needs no check, in so many words and with a stop after them: `check: no errors in the console` is a line of how to check it. */
const NO_CHECK = /^(?:not (?:needed|required|necessary)|no need|unneeded|none|no|skip|(?:不用|不需要|无需|不必|不|免)验收?|不用|不需要|无需|不必)\s*(?:$|[,，:：;；.。、!！—–(（]|-+\s)\s*/i;

/** The part of a job that says so, and the text without it. Its reason goes on up to the next part. */
function checkPart(whole: string): { text: string; noCheck?: NonNullable<JobText['noCheck']> } {
  const lines = whole.split('\n');
  const said = (line: string): string | undefined => fieldStart(line, ['check'], {})?.rest;
  const at = lines.findIndex((line) => NO_CHECK.test(said(line) ?? ''));
  if (at < 0) return { text: whole };
  const next = lines.findIndex((line, i) => i > at && fieldStart(line, [...PARTS, 'touches'], {}));
  const end = next < 0 ? lines.length : next;
  const why = [said(lines[at]!)!.replace(NO_CHECK, ''), ...lines.slice(at + 1, end)].join('\n').trim();
  return { text: [...lines.slice(0, at), ...lines.slice(end)].join('\n'), noCheck: why ? { why } : {} };
}

/** The ways a check says that it came across nothing. Closed at its end: `没有错误提示` is a thing that is missing. */
const NO_NOTES =
  /^(?:(?:none|nothing|no)(?: else)?(?: (?:(?:obvious|other|further|more) )?(?:small )?(?:issues?|problems?|notes?|things?))?(?: (?:found|noticed|seen|to (?:note|report|add)))?|n\/a|-|(?:暂时?|都|均)?(?:无|没有?|未(?=[发见]))(?:发现|看到|见)?(?:什么|任何|明显|其他|别的)?的?(?:小毛病|毛病|问题|异常)?了?)$/i;
const NOTHING = /^(?:none|nothing|no|n\/a|无|没有|-)$/i;
const UNSURE = /^(?:unknown|unsure|not sure|\?|不确定|不知道|说不准)$/i;
const bare = (text: string): string => text.trim().replace(/^[“”"'「（(]+|[“”"'」）).。]+$/g, '');
const BULLET = /^\s*(?:[-*+•]|\d+[.)、])\s+/;

const PATH_END = /(?:\/|\.\w{1,10})$/;
const AND = /^(?:和|与|及|以及|and|or|&|\+)$/i;
/** Files that go without an ending. */
const NAMED = /^(?:[A-Z][a-z]+file|LICEN[SC]E|README|CHANGELOG|NOTICE|AUTHORS|CODEOWNERS)$/;

/** Every name a pattern with braces stands for. More than a few of them are left as they are. */
function spelledOut(word: string): string[] {
  const m = /^([^{}]*)\{([^{}]*)\}(.*)$/.exec(word);
  if (!m || word.split('{').length > 4) return [word];
  return m[2]!.split(',').flatMap((x) => spelledOut(`${m[1]}${x.trim()}${m[3]}`));
}

function touchesOf(value: string): string[] | Wrong {
  const out = new Set<string>();
  for (const line of value.split('\n')) {
    // `src/{a,b}.ts` is two files, and its comma is none between places.
    const spelt = line.replace(/(?:[^\s,，、;；`{}]|\{[^{}]*\})+/g, (word) => spelledOut(word).join(', '));
    const quoted = [...spelt.matchAll(/`([^`]+)`/g)].flatMap((m) => m[1]!.split(','));
    // What is said of a file beside it is not a part of its name; `(group)` inside a path is.
    const plain = spelt.replace(BULLET, '').replace(/\s+\([^)]*\)|（[^）]*）/g, '');
    for (const word of quoted.length ? quoted : plain.split(/[,，、;；]/).flatMap(placesIn)) {
      const text = word.trim();
      if (!text || NOTHING.test(bare(text)) || UNSURE.test(bare(text))) continue;
      const at = pathOf(text);
      if (!at) return wrong('refuse.touches', { path: text });
      out.add(at);
    }
  }
  return [...out];
}

const isPlace = (word: string): boolean => PATH_END.test(word) || NAMED.test(word);

/** The places in a piece without commas: several beside each other, or one and what is said of it. A name with spaces in it stays one. */
function placesIn(piece: string): string[] {
  const words = piece
    .replace(/(\.\w{1,10})(?:以及|[和与及])(?=\S*[/.])/g, '$1 ')
    .replace(/(\/|\.\w{1,10})\s*[:：].*$/, '$1')
    .split(/\s+/)
    .filter((w) => w && !AND.test(w));
  const other = words.findIndex((w) => !isPlace(w));
  const rest = other < 0 ? [] : words.slice(other);
  const said = /^[-–—]+$/.test(rest[0] ?? '') || !rest.some((w) => w.includes('/') || isPlace(w));
  if (other !== 0 && said) return words.slice(0, words.length - rest.length);
  return words.every((w) => w.includes('/')) ? words : [piece];
}

/** A file or directory as the list has it; a pattern stands for the directory it is in. */
function pathOf(text: string): string | undefined {
  const parts = text.split('/');
  const wild = parts.findIndex((p) => /[*?]/.test(p));
  const from = wild < 0 ? text : `${parts.slice(0, wild).join('/')}/`;
  const at = projectPath(from);
  return at && (from.endsWith('/') ? `${at}/` : at);
}

const VERDICT_PARTS = ['reason', 'did', 'notes'] as const satisfies readonly Field[];

/**
 * The lines under "Notes" in a verdict, and the rest of it. A paragraph below them that is no bullet belongs to the
 * rest: it may be what has to change.
 */
function apart(verdict: string): { under: string[]; rest: string[] } {
  const seen: Partial<Record<Field, string>> = {};
  const under: string[] = [];
  const rest: string[] = [];
  let into = rest;
  for (const line of verdict.split('\n')) {
    const part = fieldStart(line, VERDICT_PARTS, seen);
    if (part) seen[part.name] = part.rest;
    if (part?.name === 'notes') {
      into = under;
      under.push(part.rest);
      continue;
    }
    const ends = under.some((l) => l.trim()) && under.at(-1)!.trim() === '' && /^\S/.test(line) && !BULLET.test(line);
    if (into === under && ends) rest.push('');
    if (part || ends) into = rest;
    into.push(line);
  }
  return { under, rest };
}

/** What stands under "Notes" in a verdict, one a line; a line under a bullet that has none of its own belongs to it. */
function notesOf(text: string): string[] {
  const lines = unfolded(apart(text).under.join('\n')).split('\n').filter((l) => l.trim());
  const bullets = lines.some((l) => BULLET.test(l));
  const out: string[] = [];
  for (const line of lines) {
    const note = line.replace(BULLET, '').trim();
    if (bullets && out.length && !BULLET.test(line)) out[out.length - 1] += ` ${note}`;
    else out.push(note);
  }
  return out.filter((note) => !NO_NOTES.test(bare(note)));
}

/**
 * A verdict for whoever goes by what is wrong: its notes are on the list, where it is decided whether they get
 * done. One that has nothing else stays whole.
 */
export const withoutNotes = (text: string): string => apart(text).rest.join('\n').trim() || text;

/** What a worker says it tried, of a job nobody else checks: from the last line that is headed so, or else all of its reply. */
export function triedOf(reply = ''): string {
  const lines = linesOf(reply.trim());
  const at = lastWhere(lines, (i) => fieldStart(lines[i]!, ['tried'], {}) !== undefined);
  if (at < 0) return reply.trim();
  const { rest } = fieldStart(lines[at]!, ['tried'], {})!;
  const head = lines[at]!.includes(FIELDS.tried[1]) ? `${FIELDS.tried[1]}：${rest}` : `Tried:${rest && ` ${rest}`}`;
  return [head, ...lines.slice(at + 1)].join('\n');
}

function askOf(text: string): HandIn | Wrong {
  // The page is last and may hold any heading, so nothing after it is read as a part.
  const f = fieldsOf(text, ['question', 'options', 'direction'], 'direction');
  const question = f.question ?? (f.options === undefined && f.direction === undefined ? text : '');
  if (!question && !f.direction) return wrong('refuse.missing', { fields: 'question', example: 'question' });
  const options = (f.options ?? '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 6);
  return { kind: 'ask', question, options, ...(f.direction ? { direction: f.direction } : {}) };
}

function tooLong(hand: HandIn): { field: string; length: number; max: number } | undefined {
  const parts = 'job' in hand && hand.job ? hand.job : hand;
  for (const [field, given] of Object.entries(parts)) {
    const value: unknown = field === 'touches' ? (given as string[]).join('\n') : given;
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
const COMMAND = /^\s*(?:fleetherd\s+)?iterate\s+((?:next|ask|none|verdict|page|decline|add|move|pause|unneeded|done)\b.*)$/i;

interface Opening {
  /** The command's words. */
  words: string[];
  /** The line its text begins on. */
  from: number;
}

/** A block of `iterate`'s: the lines of its fences, and where what comes after it begins. */
interface Block extends Opening {
  start: number;
  end?: number;
  until: number;
}

const wordsOf = (line: string): string[] => line.trim().split(/\s+/).filter(Boolean);

/** … or one that only the person has: whoever ends a reply with it has to hear that nothing came of it. */
const NO_COMMAND = /^\s*(?:fleetherd\s+)?iterate\s+((\S+).*)$/i;

/** The block of `iterate`'s that line `i` opens, by the command's words: beside the fence, or first inside it. */
function named(lines: readonly string[], i: number): Opening | undefined {
  const info = OPENS.exec(lines[i]!)?.[2];
  if (info === undefined && !OPENS_PLAIN.test(lines[i]!)) return undefined;
  if (info?.trim()) return { words: wordsOf(info), from: i + 1 };
  const at = lines.findIndex((l, j) => j > i && l.trim());
  const words = info === undefined ? (COMMAND.exec(lines[at] ?? '')?.[1] ?? personsWord(lines[at])) : (lines[at] ?? '');
  return words === undefined ? undefined : { words: wordsOf(words), from: at < 0 ? lines.length : at + 1 };
}

function personsWord(line = ''): string | undefined {
  const [, words, word = ''] = NO_COMMAND.exec(line) ?? [];
  return PERSONS.test(word) || COMMANDS.test(word) ? words : undefined;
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
function namedBlocks(lines: readonly string[]): Block[] {
  const out: Block[] = [];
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

/** The blocks of a reply, each as long as it goes. One that has no closing fence ends where the next begins: only then is the number of fences up to there even. */
function handInsIn(lines: readonly string[]): Block[] {
  const out: Block[] = [];
  for (let start = 0; start < lines.length; start++) {
    const found = openingAt(lines, start);
    if (!found) continue;
    let until = start + 1;
    let inside: number | undefined;
    let fences = 0;
    for (; until < lines.length; until++) {
      const opens = openingAt(lines, until) !== undefined;
      if (opens && fences % 2 === 1) break;
      if (opens) inside ??= until;
      if (FENCE.test(lines[until]!)) fences++;
    }
    const open = fences % 2 === 0 && inside !== undefined;
    if (open) until = inside!;
    const end = open ? undefined : closing(lines, start, until);
    out.push({ ...found, start, until, ...(end !== undefined ? { end } : {}) });
    start = until - 1;
  }
  return out;
}

interface Fenced extends Pick<Block, 'start' | 'end' | 'until'> {
  /** It has fences in its text. */
  holds: boolean;
}

/** Every fenced block of a text. A fence with a word beside it opens one, inside another too, and a bare one closes the last that is open. */
function fencedIn(lines: readonly string[]): Fenced[] {
  const out: Fenced[] = [];
  for (let start = 0; start < lines.length; start++) {
    const fence = /^\s*(`{3,}(?=[^`]*$)|~{3,})/.exec(lines[start]!)?.[1];
    if (!fence) continue;
    // One that is shorter, or of the other kind, neither closes it nor counts in it.
    const inside = new RegExp(`^\\s*${fence}${fence[0]!}*([^${fence[0]!}]*)$`);
    let [open, fences, until] = [1, 0, start + 1];
    for (; until < lines.length && open > 0; until++) {
      const beside = inside.exec(lines[until]!)?.[1];
      if (beside === undefined) continue;
      open += beside.trim() ? 1 : -1;
      fences++;
    }
    out.push({ start, until, holds: fences > 1, ...(open === 0 ? { end: until - 1 } : {}) });
    start = until - 1;
  }
  return out;
}

const blank = (lines: readonly string[]): boolean => !lines.some((l) => l.trim());

/**
 * The blocks of `iterate`'s in a reply to the person: `ending`, those it ends with, which are handed in, and `shown`.
 * Any with something after it may only show them the command, and so may one that is never closed and has fences in it.
 * `shown` is empty where the reply ends in words: whoever wrote it went on to say so.
 */
function talkBlocks(lines: readonly string[]): { ending: Block[]; shown: Block[] } {
  const all = fencedIn(lines);
  const ending: Block[] = [];
  let after = lines.length;
  for (const b of [...all].reverse()) {
    const opening = named(lines, b.start);
    if (!opening || (b.end === undefined && b.holds) || !blank(lines.slice(b.until, after))) break;
    ending.unshift({ ...opening, ...b });
    after = b.start;
  }
  if (!all.length || !blank(lines.slice(all.at(-1)!.until))) return { ending, shown: [] };
  return { ending, shown: all.slice(0, all.length - ending.length).flatMap((b) => {
    const opening = named(lines, b.start) ?? inShell(lines, b);
    return opening ? { ...opening, ...b } : [];
  }) };
}

/** A command in a block that says it is of some language. */
function inShell(lines: readonly string[], { start, until }: Fenced): Opening | undefined {
  const at = lines.findIndex((l, i) => i > start && l.trim());
  const words = at < until ? commandAt(lines[at])?.words : undefined;
  return words && { words: [...words], from: at + 1 };
}

/** What a reply hands in with the blocks at its end. */
export interface HandInBlocks {
  hands: HandIn[];
  /** For each that was not taken: which block it is in, and why. */
  wrong: string[];
  /** Nothing is said after them. A reply that goes on may only show somebody the command. */
  last: boolean;
  /** The commands of a talk's reply that it only shows, where that is to be said: `why`, unless the turn did the same by command. */
  shown?: Array<{ hand?: HandIn; page?: true; why: string }>;
}

interface Command {
  words: readonly string[];
  /** Written the way a shell wants it. */
  full: boolean;
}

/** What a line of a block commands. */
function commandAt(line: string | undefined): Command | undefined {
  const words = COMMAND.exec(line ?? '')?.[1];
  return words === undefined ? undefined : { words: wordsOf(words), full: /^\s*fleetherd\b/i.test(line!) };
}

const kindOf = ({ words }: Command): string => words[0]?.toLowerCase() ?? '';
const markOf = (command: Command | undefined): string | undefined => /<<-?\s*['"]?(\w+)/.exec(command?.words.join(' ') ?? '')?.[1];

/** What stands on a command's line beyond its own words. */
function besideOf(command: Command): string {
  const line = commandOf(command.words).slice(1).join(' ');
  return kindOf(command) === 'decline' || kindOf(command) === 'next' ? (ENTRY.exec(line)?.[2] ?? line) : line;
}

/** A line that is a command and nothing else: in a text, one that only speaks of a command goes on. */
const BARE = /^(?:(?:next|decline)(?: #?\d{1,5})?|add|none|ask|unneeded|done|pause|page|verdict \w+|move #?\d{1,5} (?:first|last|before #?\d{1,5}))$/i;
const isBare = (command: Command): boolean => BARE.test(commandOf(command.words).join(' '));

/** The lines of a text, from `at` on, that command something and are written like `now`; what stands in a block inside is quoted. */
function commandsUnder(now: Command, lines: readonly string[], at: number): Array<Command & { i: number }> {
  const out: ReturnType<typeof commandsUnder> = [];
  let fences = 0;
  for (let i = at; i < lines.length; i++) {
    const command = fences % 2 === 0 ? commandAt(lines[i]) : undefined;
    if (command?.full === now.full) out.push({ ...command, i });
    if (FENCE.test(lines[i]!)) fences++;
  }
  return out;
}

/** Whether a job is whole by the line of `next`, and that is all command with a job under it. */
function endsJob(now: Command, next: Command & { i: number }, lines: readonly string[], at: number): boolean {
  if (kindOf(next) !== 'next' || !isBare(next)) return false;
  const below = lines.slice(next.i + 1).find((l) => l.trim()) ?? '';
  return fieldStart(below, ['what'], {}) !== undefined && !('missing' in readJob(textOf(besideOf(now), lines.slice(at, next.i).join('\n'))));
}

/** Whether `next`, right under `now`, is one more: both are said on their line, or neither has a text. */
function oneMore(now: Command, next: Command): boolean {
  const kind = kindOf(now);
  const said = besideOf(now);
  if (kind === 'pause') return said === '' && isBare(next);
  if (kindOf(next) !== kind || (kind !== 'decline' && kind !== 'add')) return false;
  return said === '' || (besideOf(next) !== '' && !/[:：]$/.test(said));
}

/**
 * Where the text of a command ends that begins on line `at`. With a mark: there, or where another command with
 * that mark begins, which a text cannot quote. Without one a text may well speak of a command, and what it
 * names must not be done: only a job that is whole ends where the next begins, and what is said on its own
 * line where another like it is right under it.
 */
function endOfText(now: Command, lines: readonly string[], at: number): number {
  const mark = markOf(now);
  if (mark !== undefined) {
    const end = lines.findIndex((l, i) => i >= at && (l.trim() === mark || markOf(commandAt(l)) === mark));
    return end < 0 ? lines.length : end;
  }
  const under = commandsUnder(now, lines, at);
  const [next] = under;
  if (kindOf(now) === 'next') return under.find((c) => endsJob(now, c, lines, at))?.i ?? lines.length;
  if (!next || kindOf(now) === 'move') return next?.i ?? lines.length;
  return !lines.slice(at, next.i).some((l) => l.trim()) && oneMore(now, next) ? next.i : lines.length;
}

interface Written {
  command: Command;
  body: string;
  /** Lines of it that may have been meant for commands of their own. */
  maybe: string[];
}

function maybeIn(command: Command, lines: readonly string[]): string[] {
  const kind = kindOf(command);
  if (markOf(command) !== undefined || kind === 'verdict' || kind === 'ask' || kind === 'page') return [];
  return commandsUnder(command, lines, 0)
    .filter((c, i) => isBare(c) || (kind === 'decline' && kindOf(c) === kind && besideOf(c) !== '') || (kind === 'pause' && i === 0 && besideOf(command) === ''))
    .map(({ i }) => lines[i]!.trim());
}

/** The commands of one block, each with its text, and what is not a part of any: it stands after a text that is over, or under a command that takes none. */
function commandsIn(opening: Opening, full: boolean, lines: readonly string[]): { written: Written[]; left: string[] } {
  const written: Written[] = [];
  const left: string[] = [];
  let at = 0;
  for (let now: Command | undefined = { words: opening.words, full }; now; ) {
    const command: Command = now;
    const end = endOfText(command, lines, at);
    const text = lines.slice(at, end);
    const takesNone = kindOf(command) === 'move';
    written.push({ command, body: takesNone ? '' : text.join('\n').trim(), maybe: takesNone ? [] : maybeIn(command, text) });
    at = end + (lines[end]?.trim() === markOf(command) ? 1 : 0);
    const next = lines.findIndex((l, i) => i >= at && commandAt(l) !== undefined);
    left.push(takesNone ? text.join('\n').trim() : '', lines.slice(at, next < 0 ? lines.length : next).join('\n').trim());
    now = commandAt(lines[next]);
    at = next + 1;
  }
  return { written, left: left.filter(Boolean) };
}

/**
 * Every hand-in of a reply, in order; its page is `pageBlock`'s to take. `broke`: the turn broke off, so the last
 * command of a last block that is not closed is half of one. `chat`: from a talk with the person, where only what the
 * reply ends with counts, and a block that does not say what it is may well be something they asked to see.
 */
export function handInBlocks(reply: string, locale: Locale = 'en', broke = false, chat = false, bare = false): HandInBlocks {
  const lines = linesOf(reply);
  const { ending: found, shown } = chat ? talkBlocks(lines) : { ending: handInsIn(lines), shown: [] };
  const tail = found.at(-1);
  const read = (b: Block): ReturnType<typeof commandsIn> =>
    commandsIn(b, /(?:^|[\s`~])fleetherd\s+iterate\b/i.test(lines[b.from - 1] ?? ''), lines.slice(b.from, b.end ?? b.until));
  const blocks = found.map(read);
  if (broke && tail && tail.end === undefined) blocks.at(-1)!.written.pop();
  const count = shown.length + blocks.length;
  const only = !shown.length && blocks.flatMap((b) => b.written).length === 1;
  const refused = (i: number, words: readonly string[], text: string, why: string): string => {
    const which = { i, count, command: clip(commandOf(words).join(' '), 60), text: clip(text.split('\n')[0]!.trim(), 60), why };
    return tIterate(locale, which.text ? 'refuse.block' : 'refuse.blockEmpty', which);
  };
  const out: HandInBlocks = { hands: [], wrong: [], last: !tail || blank(lines.slice((tail.end ?? tail.until) + 1)) };
  if (shown.length) {
    out.shown = shown.flatMap((b, i) =>
      read(b).written.map(({ command, body }) => {
        const parsed = parseHandIn(command.words, body, locale, bare);
        const why = refused(i + 1, command.words, '', tIterate(locale, 'refuse.shown'));
        return { ...(parsed.ok ? { hand: parsed.hand } : {}), ...(kindOf(command) === 'page' ? { page: true as const } : {}), why };
      })
    );
  }
  blocks.forEach(({ written, left }, b) => {
    const i = shown.length + b + 1;
    written.forEach(({ command, body, maybe }, k) => {
      const { words } = command;
      if (kindOf(command) === 'page') {
        if (k > 0) out.wrong.push(refused(i, words, body, tIterate(locale, 'refuse.pageApart')));
        return;
      }
      const parsed = parseHandIn(words, body, locale, bare);
      if (parsed.ok) out.hands.push(parsed.hand);
      else out.wrong.push(only ? parsed.error : refused(i, words, body, parsed.error));
      for (const text of maybe) out.wrong.push(tIterate(locale, 'refuse.inText', { i, count, text: clip(text, 60) }));
    });
    for (const text of left) out.wrong.push(tIterate(locale, 'refuse.left', { i, count, text: clip(text.replace(/\s+/g, ' '), 120) }));
  });
  return out;
}

/**
 * A reply without what scheduled tasks sent, where it shows that as it stands: a command in there is nobody's. What
 * commands nothing stays, or a job that quotes a short one would lose half its words.
 */
export function withoutSent(reply: string, sent: readonly string[]): string {
  return sent
    .filter((text) => /\biterate\b/i.test(text) && handInsIn(linesOf(text)).length > 0)
    .reduce((left, text) => [text, text.replace(/^/gm, '  ')].reduce((l, shown) => l.split(shown).join(''), left), reply);
}

/**
 * The status page at the end of a reply, for an agent that cannot run `iterate page`, and the reply
 * without it: a hand-in has a block of its own, before or after. One with other text after it is not
 * taken, or a reply that shows somebody the command would overwrite the page with the example. `chat`: as in `handInBlocks`.
 */
export function pageBlock(reply: string, chat = false): { page?: { body: string; closed: boolean }; rest: string } {
  const lines = linesOf(reply);
  const blocks = chat ? talkBlocks(lines).ending : namedBlocks(lines);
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

/** Whether two hand-ins of one turn do the same, however they are spaced and whatever reason is given. */
export const sameDeed = (a: HandIn, b: HandIn): boolean => deedOf(a) === deedOf(b);

function deedOf(hand: HandIn): string {
  const { why: _why, ...deed } = hand as HandIn & { why?: string };
  return JSON.stringify(deed).replace(/(?:\\[nrt]|\s)+/g, ' ');
}

/** Why the agent at `desk` may not hand this in now, or undefined. Checked for the command and the block alike, and before `listRefusal`. */
export function refusalOf(
  it: Iteration,
  desk: Desk,
  hand: HandIn,
  ctx: { evidence: number; evidenceDir: string; locale?: Locale; commits?: boolean; n?: number }
): string | undefined {
  const locale = ctx.locale ?? 'en';
  if (hand.kind === 'unneeded') return unneededRefusal(it, desk, ctx, locale);
  if (hand.kind === 'done' || desk === 'worker') return doneRefusal(it, desk, hand, ctx.n, locale);
  if (hand.kind === 'verdict') return verdictRefusal(it, desk, hand, ctx);
  if (desk === 'reviewer') return tIterate(locale, isOfList(hand) ? 'refuse.role.list' : 'refuse.role.next');
  if (it.status === 'ended') return tIterate(locale, 'refuse.ended');
  if (it.status === 'draft') return draftRefusal(it, hand, locale);
  if (desk === 'pick' && !it.pick) return tIterate(locale, 'refuse.notAsked');
  if (hand.kind === 'pause' && it.status === 'paused') return tIterate(locale, 'refuse.paused');
  if (hand.kind !== 'ask') return undefined;
  if (!hand.question) return noQuestion(locale);
  return it.asks.length >= ITERATE.openAsks ? tIterate(locale, 'refuse.asksFull', { count: it.asks.length }) : undefined;
}

/** Only a page of the main agent's own needs no question with it: any other is the person's to say yes to. */
function draftRefusal(it: Iteration, hand: HandIn, locale: Locale): string | undefined {
  if (hand.kind !== 'ask' || hand.direction === undefined) return tIterate(locale, 'refuse.draft');
  return !hand.question && it.direction.text && it.direction.by === 'person' ? noQuestion(locale) : undefined;
}

const noQuestion = (locale: Locale): string => tIterate(locale, 'refuse.missing', { fields: 'question', example: 'question' });

function verdictRefusal(
  it: Iteration,
  role: Desk,
  hand: Extract<HandIn, { kind: 'verdict' }>,
  ctx: { evidence: number; evidenceDir: string; locale?: Locale; n?: number }
): string | undefined {
  if (role !== 'reviewer') return tIterate(ctx.locale, 'refuse.role.verdict');
  const job = jobOf(it, ctx.n);
  if (!job?.commit || lineOf(it, job.n)?.phase !== 'check') return tIterate(ctx.locale, 'refuse.noVerdictDue');
  if (hand.verdict === 'pass' && ctx.evidence === 0 && !inPlace(it)) return tIterate(ctx.locale, 'refuse.noEvidence', { evidenceDir: ctx.evidenceDir });
  return undefined;
}

/** `commits`: its copy is past where the job `n` began. */
function unneededRefusal(it: Iteration, role: Desk, { n, commits }: { n?: number; commits?: boolean }, locale: Locale): string | undefined {
  if (role !== 'worker') return tIterate(locale, 'refuse.role.unneeded');
  if (!atWork(it, n)) return tIterate(locale, 'refuse.noJobDue');
  return commits ? tIterateOn(locale, it.project.branch, 'refuse.unneededCommit') : undefined;
}

/** Its worker says that it is done, which is for a job in place alone; it hands in nothing else but `unneeded`. */
function doneRefusal(it: Iteration, desk: Desk, hand: HandIn, n: number | undefined, locale: Locale): string | undefined {
  if (desk !== 'worker') return tIterate(locale, 'refuse.role.done');
  if (hand.kind !== 'done' || !inPlace(it)) return tIterateOn(locale, it.project.branch, 'refuse.role.worker');
  return atWork(it, n) ? undefined : tIterate(locale, 'refuse.noJobDue');
}

/** Job `n` is with its worker. */
function atWork(it: Iteration, n: number | undefined): boolean {
  const job = jobOf(it, n);
  return job !== undefined && lineOf(it, job.n)?.phase === 'work';
}

/** What each of these does to the list, as `mayDo` calls it. */
const ACTS = { add: 'add', move: 'move', decline: 'cross', pause: 'pause' } as const;
type OfList = Extract<HandIn, { kind: keyof typeof ACTS }>;
const isOfList = (hand: HandIn): hand is OfList => hand.kind in ACTS;

/** Which of the main agent's two conversations hands in: the one a person talks to, or the one that picks. */
export type MainSeat = 'chat' | 'pick';

/** Why the list as it is does not take this from there, or undefined. `refusalOf` has said yes before. */
export function listRefusal(hand: HandIn, entries: readonly EntryBase[], who: MainSeat, locale: Locale = 'en', confirm: ConfirmTier = true): string | undefined {
  if (who === 'chat' && (hand.kind === 'next' || hand.kind === 'none')) return tIterate(locale, 'refuse.seat.pick', { word: hand.kind });
  // To none at all, before what is wrong with the one that is named.
  if (isOfList(hand) && !mayDo(who, ACTS[hand.kind], { source: 'main', state: 'queued' }, confirm)) return tIterate(locale, 'refuse.seat.chat', { word: hand.kind });
  for (const n of namedBy(hand)) {
    const key = entryRefusal(hand, entries.find((e) => e.n === n), who, confirm);
    if (key) return tIterate(locale, key, { n });
  }
  return undefined;
}

/** The entries it is about. */
function namedBy(hand: HandIn): number[] {
  if (hand.kind === 'move') return typeof hand.to === 'object' ? [hand.n, hand.to.before] : [hand.n];
  return (hand.kind === 'next' || hand.kind === 'decline') && hand.n !== undefined ? [hand.n] : [];
}

function entryRefusal(hand: HandIn, entry: EntryBase | undefined, who: MainSeat, confirm: ConfirmTier): IterateMessageKey | undefined {
  if (!entry) return 'refuse.entry.gone';
  if (entry.state === 'doing' || entry.state === 'waiting') return `refuse.entry.${entry.state}`;
  if (hand.kind === 'next' && entry.state === 'queued') return 'refuse.entry.queued';
  if (hand.kind !== 'decline' || mayDo(who, 'cross', entry, confirm)) return undefined;
  return entry.source === 'person' ? 'refuse.entry.person' : 'refuse.entry.timed';
}

/** Why `text` is no page, or undefined. */
export function pageRefusal(text: string, locale: Locale = 'en'): string | undefined {
  if (!text) return tIterate(locale, 'refuse.page.empty');
  return text.length > ITERATE.pageChars ? tIterate(locale, 'refuse.page.long', { length: text.length, max: ITERATE.pageChars }) : undefined;
}

/** What came of `noCheck` in a job that is handed in with `it` as it is; `not`: it does not count. */
export function noCheckText(it: Iteration, hand: HandIn, locale: Locale = 'en'): { text: string; not: boolean } | undefined {
  const job = hand.kind === 'next' ? hand : hand.kind === 'add' ? hand.job : undefined;
  if (!job?.noCheck) return undefined;
  const was = hand.kind === 'next' ? it.entries.find((e) => e.n === hand.n)?.check : undefined;
  const { not } = checkGiven(it.settings, was, job.noCheck);
  return { text: tIterate(locale, `took.noCheck.${not ?? 'yes'}`, { why: clip(job.noCheck.why ?? '', 200) }).replace(/[:：]\s*$/, ''), not: not !== undefined };
}

/** What the command prints for a hand-in that was taken: `n` is the entry it made or changed, `was` the state before. */
export function tookText(it: Iteration, hand: HandIn, n: number, locale: Locale = 'en', was?: Iteration): string {
  const more = was && noCheckText(was, hand, locale);
  return [tookOne(it, hand, n, locale), ...(more ? [more.text] : [])].join('\n');
}

function tookOne(it: Iteration, hand: HandIn, n: number, locale: Locale): string {
  if (hand.kind === 'verdict') return tIterateOn(locale, it.project.branch, 'took.verdict', { commit: short(jobOf(it, n)?.commit) });
  if (hand.kind === 'none') return tIterate(locale, 'took.none');
  if (hand.kind !== 'ask') return tookListText(hand, n, locale);
  if (it.status === 'draft') return tIterate(locale, 'took.draft');
  return tIterate(locale, hand.direction !== undefined ? 'took.direction' : 'took.ask');
}

/** The same for one that is about the list: `n` is the entry it made or changed. */
export function tookListText(hand: HandIn, n: number, locale: Locale = 'en'): string {
  switch (hand.kind) {
    case 'next':
      return tIterate(locale, 'took.queued', { n });
    case 'add':
      return tIterate(locale, hand.job ? 'took.queued' : 'took.rough', { n });
    case 'decline':
      return tIterate(locale, hand.n === undefined ? 'took.declined' : 'took.crossed', { n });
    case 'move':
    case 'pause':
    case 'unneeded':
    case 'done':
      return tIterate(locale, `took.${hand.kind}`, { n });
    case 'ask':
    case 'none':
    case 'verdict':
      throw new Error(`${hand.kind} is not about the list`);
    default: {
      const _exhaustive: never = hand;
      throw new Error(`unknown hand-in: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
