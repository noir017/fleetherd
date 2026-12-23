/**
 * Which documents a project's agents are sent to by what they are told (its AGENTS.md and the like): by
 * path, by bare name, as one of a list in braces, by a pattern, or by the directory they are in. Read from
 * prose, so in doubt a document is named, with one exception: a mention of all there is (`docs/`, a
 * translation's directory, `docs/*.md`) counts only where it is to be read or followed. Most projects say
 * somewhere that `docs/` is for users, and that would name every page there is.
 */

const EXTENSION = /\.(?:md|markdown|rst|adoc)$/i;
/** Ends a path in prose; a comma does not inside braces. */
const STOPS = '\\s`\'"()<>[\\]|,;，。；：、（）';
/** A path with braces, or a pattern in it, or a slash. */
const TOKEN = new RegExp(`(?:[^${STOPS}{}]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})+`, 'g');
const MAX_ALTERNATIVES = 200;

/** All there is, by the last part of the directory: the documentation as a whole, or a translation of it. */
const WHOLE = /^(?:docs?|documentation|website|site|blog|wiki|[a-z]{2}(?:[-_][A-Za-z]{2,4})?)$/i;
const TOLD = /\b(?:read|follow|obey|observe|adhere|comply|consult|study)\b|[读守循照]/i;

/** The names `text` gives, ready to be asked about one file after another. */
export function namedIn(text: string): (file: string) => boolean {
  const lists: string[] = [];
  const patterns = clauses(text).flatMap((clause) => {
    const told = TOLD.test(clause);
    return (clause.match(TOKEN) ?? []).flatMap((token) => {
      const all = expand(token);
      if (token.includes('{')) lists.push(...all);
      return all.flatMap(alone).flatMap((t) => patternOf(t, told) ?? []);
    });
  });
  const said = [text, ...lists].join('\n');
  return (file) => spelled(said, file) || patterns.some((p) => p.test(file));
}

/** Chinese takes no space: what stands right before a path or after its last slash may be part of it or not. */
function alone(token: string): string[] {
  const front = token.replace(/^\p{Script=Han}+(?=[\w.@*-])/u, '');
  return [...new Set([token, front, front.replace(/(?<=[\w/*])\p{Script=Han}+$/u, '')])];
}

/** One line of prose may run over several of the file; a list item, a table row and a heading are each their own. */
function clauses(text: string): string[] {
  return text
    .replace(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, (m) => (m.length < 2_000 ? m.replace(/\s+/g, '') : m))
    .split(/\n(?=\s*(?:[-*+]\s|\d+[.)]\s|[#|]|--|$))/)
    .flatMap((block) => block.replace(/\n/g, ' ').split(/[.;!?](?=\s)|[。；！？]/));
}

/** `{a,b}` spelled out, one in the other too. */
function expand(token: string): string[] {
  const m = /^([^{}]*)\{((?:[^{}]|\{[^{}]*\})*)\}(.*)$/s.exec(token);
  if (!m) return [token];
  const rest = expand(m[3]!);
  const all = m[2]!.split(/,(?![^{}]*\})/).flatMap(expand).flatMap((alt) => rest.map((r) => m[1]! + alt + r));
  return all.slice(0, MAX_ALTERNATIVES);
}

/** What a mention with a pattern or of a directory stands for; undefined for one that is neither, or names nothing. */
function patternOf(token: string, told: boolean): RegExp | undefined {
  const bare = token.replace(/^(\*{1,3}|_{1,2})(?=[^*_])(.*[^*_])\1$/, '$2').replace(/[.:]+$/, '').replace(/#.*$/, '').replace(/^@?(?:\.{0,2}\/)*/, '');
  const parts = bare.split('/');
  const last = parts.at(-1)!;
  // `docs/x/`, `docs/x/**`, `docs/x/*.md`: whatever is in there.
  while (parts.length && /^(?:\**|\*+\.(?:\*|md|markdown|rst|adoc))$/i.test(parts.at(-1)!)) parts.pop();
  if (parts.length < bare.split('/').length) {
    if (!bare.includes('/') && !EXTENSION.test(bare)) return undefined;
    if (!parts.length || WHOLE.test(parts.at(-1)!)) return told ? inside(parts, true) : undefined;
    return inside(parts, parts.length > 1);
  }
  if (EXTENSION.test(last)) return new RegExp(`(?:^|/)${glob(bare)}$`);
  if (!/[\p{L}\p{N}]/u.test(last)) return undefined;
  if (last.includes('*')) return bare.includes('/') || /^[A-Z][A-Z_-]+\*$/.test(bare) ? new RegExp(`(?:^|/)${glob(bare)}$`) : undefined;
  // A directory, or a page without its ending.
  if (parts.length < 2 || (WHOLE.test(last) && !told)) return undefined;
  return new RegExp(`(?:^|/)${glob(bare)}(?:/.+|\\.(?:md|markdown|rst|adoc))$`);
}

/** A directory of one part is one of the project's own root: any other is named with where it is. */
const inside = (dir: readonly string[], anywhere: boolean): RegExp => new RegExp(`^${anywhere ? '(?:.*/)?' : ''}${dir.length ? `${glob(dir.join('/'))}/` : ''}.+$`);

const glob = (pattern: string): string =>
  pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/|\*+|\?/g, (m) => (m === '**/' ? '(?:.*/)?' : m === '?' ? '[^/]' : '[^/]*'));

/** Whether `text` names `file` in so many letters: by its path, by the end of that, or by its bare name. */
function spelled(text: string, file: string): boolean {
  const cut = file.lastIndexOf('/') + 1;
  const [dir, name] = [file.slice(0, cut), file.slice(cut)];
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    if (/^\w/.test(text.slice(at + name.length))) continue;
    const lead = /[^\s`'"()<>[\]|,;，。；：（）]*$/.exec(text.slice(Math.max(0, at - 300), at))![0];
    const path = lead.replace(/^@?(?:\.{0,2}\/)*/, '');
    // The end of another file's name, unless what stands before it is no part of one (`**`, or Chinese, which takes no space).
    if (path && !path.endsWith('/') && /[\w.-]$/.test(path)) continue;
    if (!path.endsWith('/') || (dir && (dir.endsWith(path) || path.endsWith(dir)))) return true;
  }
  return false;
}
