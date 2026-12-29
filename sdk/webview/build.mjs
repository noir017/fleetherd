import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const FORBIDDEN_SCRIPT_CLOSE_RE = /<\/script/i;
const FORBIDDEN_STYLE_CLOSE_RE = /<\/style/i;

export function assertSafeWebviewAssets(jsText, cssText) {
  if (FORBIDDEN_SCRIPT_CLOSE_RE.test(jsText)) {
    throw new Error('buildWebview: bundled index.js contains forbidden "</script" sequence');
  }
  if (FORBIDDEN_STYLE_CLOSE_RE.test(cssText)) {
    throw new Error('buildWebview: bundled index.css contains forbidden "</style" sequence');
  }
}

function extractHtmlBody(raw) {
  const match = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(raw);
  return (match ? match[1] : raw).trim();
}

export async function buildWebview(options) {
  const entry = path.resolve(options.entry);
  const outDir = path.resolve(options.outDir);
  const htmlPath = path.resolve(options.html);
  const cssPath = options.css ? path.resolve(options.css) : null;
  const minify = options.minify ?? true;

  fs.mkdirSync(outDir, { recursive: true });

  const jsOut = path.join(outDir, 'index.js');
  const cssOut = path.join(outDir, 'index.css');
  const htmlOut = path.join(outDir, 'index.html');

  const jsResult = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify,
    write: false,
    outfile: jsOut,
    ...(options.define ? { define: options.define } : {}),
  });

  let jsText = '';
  let extractedCss = '';
  for (const file of jsResult.outputFiles) {
    if (file.path.endsWith('.js')) jsText = file.text;
    if (file.path.endsWith('.css')) extractedCss += file.text;
  }

  let cssText = extractedCss;
  if (cssPath) {
    const cssResult = await esbuild.build({
      entryPoints: [cssPath],
      bundle: true,
      minify,
      write: false,
      outfile: cssOut,
    });
    const parts = cssResult.outputFiles.filter((f) => f.path.endsWith('.css')).map((f) => f.text);
    cssText = [parts.join('\n'), extractedCss].filter(Boolean).join('\n');
  }

  assertSafeWebviewAssets(jsText, cssText);

  const rawHtml = fs.readFileSync(htmlPath, 'utf8');
  const bodyHtml = extractHtmlBody(rawHtml);

  fs.writeFileSync(htmlOut, `${bodyHtml}\n`, 'utf8');
  fs.writeFileSync(jsOut, jsText, 'utf8');
  fs.writeFileSync(cssOut, cssText, 'utf8');

  return {
    outDir,
    htmlBytes: Buffer.byteLength(bodyHtml, 'utf8'),
    jsBytes: Buffer.byteLength(jsText, 'utf8'),
    cssBytes: Buffer.byteLength(cssText, 'utf8'),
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
  if (!opts.entry || !opts.outDir || !opts.html) {
    console.error('Usage: node build.mjs --entry <main.ts> --html <index.html> [--css <styles.css>] --out <outDir> [--no-minify]');
    process.exit(1);
  }
  const result = await buildWebview(opts);
  console.log(
    `[webview-build] ${result.outDir}: index.html (${result.htmlBytes} B), index.js (${result.jsBytes} B), index.css (${result.cssBytes} B)`,
  );
}
