/**
 * Links to files this page serves, as they stand in what a person wrote. The token alone decides: the page
 * does not know every address it is opened at, so none is looked for.
 */

const TOKEN = String.raw`(?<![\w-])(?:f|view)\/([0-9a-f]{32})(?![\w-])`;
const LINKED_FILE = new RegExp(TOKEN, 'g');

/** What of the address stands before the token, read backwards from it: a pattern that begins with it is slow on a long text. */
const BEFORE = /(?:https?:\/\/[\w.~%@:[\]/-]*|(?<![\w.~%@:/-])[\w.-]*(?::\d+)?)\/$/i;
/** A `?` that ends a question is no query. */
const AFTER = /^(?:\?[\w=&%.~+-]*[\w=&%~+-])?(?:#[\w=&%.~+-]*[\w=&%~+-])?/;
/** Longer than any address a page is opened at. */
const ADDRESS_CHARS = 500;

export function linkedTokens(text: string): string[] {
  return [...new Set([...text.matchAll(LINKED_FILE)].map((m) => m[1]!))];
}

interface Link {
  from: number;
  to: number;
  says: string;
  /** `says` is the person's own, of a Markdown link. */
  theirs?: true;
}

function linksIn(text: string, nameOf: (token: string) => string | undefined): Link[] {
  return [...text.matchAll(LINKED_FILE)].flatMap((m) => {
    const name = nameOf(m[1]!);
    if (name === undefined) return [];
    const ahead = text.slice(Math.max(0, m.index - ADDRESS_CHARS), m.index);
    const from = m.index - (BEFORE.exec(ahead)?.[0].length ?? 0);
    const end = m.index + m[0].length;
    const to = end + AFTER.exec(text.slice(end, end + ADDRESS_CHARS))![0].length;
    const label = text[to] === ')' ? /!?\[([^[\]\n]*)\]\($/.exec(text.slice(Math.max(0, from - ADDRESS_CHARS), from)) : null;
    if (label) return [{ from: from - label[0].length, to: to + 1, ...(label[1]!.trim() ? { says: label[1]!, theirs: true as const } : { says: name }) }];
    return [text[from - 1] === '<' && text[to] === '>' ? { from: from - 1, to: to + 1, says: name } : { from, to, says: name }];
  });
}

/** The text without its links to the files `nameOf` knows: a link with a line to itself goes with that line, one in a sentence leaves the name. */
export function withoutLinks(text: string, nameOf: (token: string) => string | undefined): string {
  const out: string[] = [];
  let took = false;
  for (const line of text.split('\n')) {
    const links = linksIn(line, nameOf);
    const parts = links.map((l, i) => line.slice(links[i - 1]?.to ?? 0, l.from));
    const rest = line.slice(links.at(-1)?.to ?? 0);
    const alone = links.length > 0 && !links.some((l) => l.theirs) && ![...parts, rest].join('').trim();
    // The blank line after one that went, where there is one before it already.
    const gap = took && !line.trim() && !out.at(-1)?.trim();
    if (alone) took = true;
    if (alone || gap) continue;
    took = false;
    out.push(links.map((l, i) => parts[i]! + l.says).join('') + rest);
  }
  const left = out.join('\n');
  return left === text ? text : left.trim();
}
