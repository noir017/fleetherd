/**
 * A gateway plugin's view stylesheet is the page's too. A rule for the whole document (`html`, `body`,
 * `:root`) or for every element (`*`, a bare tag, a bare pseudo-class) is confined to the element the
 * page mounts that plugin's views in (`[data-gwp-view-plugin="<id>"]`). Rules that start from a class or
 * an id are left alone: they name the plugin's own elements, its dialogs and menus included, which the
 * page draws outside the view.
 */

const DOCUMENT_SELECTOR_RE = /^(?:html|body|:root)(?![\w-])/i;
const NESTING_AT_RULES_RE = /^@(?:media|supports|container|layer|document)\b/i;

export function viewScope(pluginId: string): string {
  return `[data-gwp-view-plugin="${pluginId}"]`;
}

/** Where the quoted text that opens at `i` ends. */
function skipQuoted(text: string, i: number): number {
  const quote = text[i];
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === '\\') j += 1;
    else if (text[j] === quote) return j;
  }
  return text.length - 1;
}

/** Split at top-level `sep`, outside brackets, parentheses and quotes. */
function splitTopLevel(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") i = skipQuoted(text, i);
    else if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === sep && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

/** The first `{` or `;` at `from` or after, outside quotes and brackets; -1 when there is none. */
function nextDelimiter(css: string, from: number): number {
  let depth = 0;
  for (let i = from; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === '"' || ch === "'") i = skipQuoted(css, i);
    else if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (depth === 0 && (ch === '{' || ch === ';')) return i;
  }
  return -1;
}

/** Index of the brace closing the block that opens at `open`. */
function blockEnd(css: string, open: number): number {
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === '"' || ch === "'") i = skipQuoted(css, i);
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return css.length - 1;
}

function confineSelector(selector: string, scope: string): string {
  const sel = selector.trim();
  if (!sel) return sel;
  if (DOCUMENT_SELECTOR_RE.test(sel)) return sel.replace(DOCUMENT_SELECTOR_RE, scope);
  const first = sel.split(/[\s>+~]/, 1)[0] ?? '';
  if (/[.#]/.test(first.replace(/\([^)]*\)|\[[^\]]*\]/g, ''))) return sel;
  return `${scope} ${sel}`;
}

export function confineGlobalSelectors(css: string, scope: string): string {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const at = nextDelimiter(css, i);
    if (at < 0) {
      out += css.slice(i);
      break;
    }
    if (css[at] === ';') {
      out += css.slice(i, at + 1);
      i = at + 1;
      continue;
    }
    const head = css.slice(i, at);
    const close = blockEnd(css, at);
    const body = css.slice(at + 1, close);
    const prelude = head.trim();
    if (prelude.startsWith('@')) {
      out += `${head}{${NESTING_AT_RULES_RE.test(prelude) ? confineGlobalSelectors(body, scope) : body}}`;
    } else {
      const lead = head.slice(0, head.length - head.trimStart().length);
      const trail = head.slice(head.trimEnd().length);
      out += `${lead}${splitTopLevel(prelude, ',').map((sel) => confineSelector(sel, scope)).join(',')}${trail}{${body}}`;
    }
    i = close + 1;
  }
  return out;
}
