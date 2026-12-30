import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

/** Split at top-level commas, outside brackets, parentheses and quotes. */
function splitTopLevel(text, sep) {
  const out = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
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

const DOCUMENT_SELECTOR_RE = /^(?:html|body|:root)(?![\w-])/i;

function confineSelector(selector, scope) {
  const sel = selector.trim();
  if (!sel) return sel;
  if (DOCUMENT_SELECTOR_RE.test(sel)) return sel.replace(DOCUMENT_SELECTOR_RE, scope);
  const first = sel.split(/[\s>+~]/, 1)[0] ?? '';
  // A class or id names the plugin's own elements (dialogs and menus included, which are outside the view).
  if (/[.#]/.test(first.replace(/\([^)]*\)|\[[^\]]*\]/g, ''))) return sel;
  return `${scope} ${sel}`;
}

/** Index of the brace closing the block that opens at `open`, skipping quoted text. */
function blockEnd(css, open) {
  let depth = 0;
  let quote = '';
  for (let i = open; i < css.length; i += 1) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return css.length - 1;
}

/** The first `{` or `;` at `from` or after, outside quotes and brackets; -1 when there is none. */
function nextDelimiter(css, from) {
  let quote = '';
  let depth = 0;
  for (let i = from; i < css.length; i += 1) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (depth === 0 && (ch === '{' || ch === ';')) return i;
  }
  return -1;
}

const NESTING_AT_RULES = /^@(?:media|supports|container|layer|document)\b/i;

/**
 * The view's stylesheet is the page's too: a rule for the whole document (`html`, `body`, `:root`) or for
 * every element (`*`, a bare tag) is confined to `scope`, the element the page mounts the view in.
 * Rules that start from a class or id are left alone.
 */
export function confineGlobalSelectors(css, scope) {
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
    const open = at;
    const head = css.slice(i, open);
    const close = blockEnd(css, open);
    const body = css.slice(open + 1, close);
    const prelude = head.trim();
    if (prelude.startsWith('@')) {
      out += `${head}{${NESTING_AT_RULES.test(prelude) ? confineGlobalSelectors(body, scope) : body}}`;
    } else {
      const lead = head.slice(0, head.length - head.trimStart().length);
      out += `${lead}${splitTopLevel(prelude, ',').map((sel) => confineSelector(sel, scope)).join(',')}{${body}}`;
    }
    i = close + 1;
  }
  return out;
}

/** What the page sets on the element it mounts a plugin's view in. */
export function viewScope(pluginId) {
  return `[data-gwp-view-plugin="${pluginId}"]`;
}

function extractHtmlBody(raw) {
  const match = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(raw);
  return (match ? match[1] : raw).trim();
}

/**
 * Build a plugin view for the fleetherd web UI: `index.js`, an ES module whose default export is a
 * `defineView(...)`, the chunks its `import()`s load (`chunk-<hash>.js`, served beside it), `index.css`
 * and `index.html`, the markup put in the view's element before it is mounted.
 */
export async function buildWebview(options) {
  const entry = path.resolve(options.entry);
  const outDir = path.resolve(options.outDir);
  const htmlPath = options.html ? path.resolve(options.html) : null;
  const cssPath = options.css ? path.resolve(options.css) : null;
  const minify = options.minify ?? true;
  const scope = options.plugin ? viewScope(options.plugin) : null;

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const jsResult = await esbuild.build({
    entryPoints: { index: entry },
    bundle: true,
    format: 'esm',
    splitting: true,
    platform: 'browser',
    target: ['es2022'],
    minify,
    write: false,
    outdir: outDir,
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    ...(options.define ? { define: options.define } : {}),
  });

  let jsText = '';
  let extractedCss = '';
  const chunks = [];
  for (const file of jsResult.outputFiles) {
    const name = path.relative(outDir, file.path);
    if (name === 'index.js') jsText = file.text;
    else if (name === 'index.css') extractedCss = file.text;
    else if (name.endsWith('.js')) chunks.push({ name, text: file.text });
  }

  let cssText = extractedCss;
  if (cssPath) {
    const cssResult = await esbuild.build({
      entryPoints: [cssPath],
      bundle: true,
      minify,
      write: false,
      outfile: path.join(outDir, 'index.css'),
    });
    const parts = cssResult.outputFiles.filter((f) => f.path.endsWith('.css')).map((f) => f.text);
    cssText = [parts.join('\n'), extractedCss].filter(Boolean).join('\n');
  }
  if (scope) cssText = confineGlobalSelectors(cssText, scope);

  const bodyHtml = htmlPath ? extractHtmlBody(fs.readFileSync(htmlPath, 'utf8')) : '';

  fs.writeFileSync(path.join(outDir, 'index.html'), bodyHtml ? `${bodyHtml}\n` : '', 'utf8');
  fs.writeFileSync(path.join(outDir, 'index.js'), jsText, 'utf8');
  fs.writeFileSync(path.join(outDir, 'index.css'), cssText, 'utf8');
  for (const chunk of chunks) fs.writeFileSync(path.join(outDir, chunk.name), chunk.text, 'utf8');

  return {
    outDir,
    htmlBytes: Buffer.byteLength(bodyHtml, 'utf8'),
    jsBytes: Buffer.byteLength(jsText, 'utf8'),
    cssBytes: Buffer.byteLength(cssText, 'utf8'),
    chunks: chunks.map((c) => ({ name: c.name, bytes: Buffer.byteLength(c.text, 'utf8') })),
  };
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--no-minify') {
      args.minify = false;
      continue;
    }
    const next = argv[i + 1];
    if (flag === '--entry' && next) {
      args.entry = next;
      i += 1;
    } else if (flag === '--out' && next) {
      args.outDir = next;
      i += 1;
    } else if (flag === '--html' && next) {
      args.html = next;
      i += 1;
    } else if (flag === '--css' && next) {
      args.css = next;
      i += 1;
    } else if (flag === '--plugin' && next) {
      args.plugin = next;
      i += 1;
    }
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.entry || !opts.outDir) {
    console.error('Usage: node build.mjs --entry <main.ts> [--html <index.html>] [--css <styles.css>] [--plugin <id>] --out <outDir> [--no-minify]');
    process.exit(1);
  }
  const result = await buildWebview(opts);
  console.log(
    `[webview-build] ${result.outDir}: index.html (${result.htmlBytes} B), index.js (${result.jsBytes} B), index.css (${result.cssBytes} B), ${result.chunks.length} chunks`,
  );
}
