import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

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
    }
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.entry || !opts.outDir) {
    console.error('Usage: node build.mjs --entry <main.ts> [--html <index.html>] [--css <styles.css>] --out <outDir> [--no-minify]');
    process.exit(1);
  }
  const result = await buildWebview(opts);
  console.log(
    `[webview-build] ${result.outDir}: index.html (${result.htmlBytes} B), index.js (${result.jsBytes} B), index.css (${result.cssBytes} B), ${result.chunks.length} chunks`,
  );
}
