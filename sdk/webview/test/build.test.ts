import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

describe('sdk/webview build helper', () => {
  it('bundles entry, html, and css into D01 index.{html,js,css} and rejects </style', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sdkRoot = path.resolve(here, '..', '..', '..');
    const { buildWebview, assertSafeWebviewAssets } = (await import(path.join(sdkRoot, 'build.mjs'))) as {
      assertSafeWebviewAssets: (js: string, css: string) => void;
      buildWebview: (opts: {
        entry: string;
        html: string;
        css?: string;
        outDir: string;
        minify?: boolean;
      }) => Promise<{ htmlBytes: number; jsBytes: number; cssBytes: number }>;
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-webview-build-'));
    try {
      const entry = path.join(tmpDir, 'main.ts');
      const html = path.join(tmpDir, 'index.html');
      const css = path.join(tmpDir, 'styles.css');
      const outDir = path.join(tmpDir, 'out');
      const sdkEntry = path.join(sdkRoot, 'dist', 'index.js').replace(/\\/g, '/');

      fs.writeFileSync(
        entry,
        `import { connect } from ${JSON.stringify(sdkEntry)};\nvoid connect().catch(() => {});\n`,
        'utf8',
      );
      fs.writeFileSync(html, '<!doctype html><html><body><div id="root">hi</div></body></html>', 'utf8');
      fs.writeFileSync(css, 'body { background: var(--fh-bg); color: var(--fh-fg); }', 'utf8');

      const res = await buildWebview({ entry, html, css, outDir });
      assert.ok(res.jsBytes > 0);
      assert.ok(res.cssBytes > 0);
      assert.equal(fs.readFileSync(path.join(outDir, 'index.html'), 'utf8').trim(), '<div id="root">hi</div>');
      const js = fs.readFileSync(path.join(outDir, 'index.js'), 'utf8');
      assert.equal(/<\/script/i.test(js), false);
      assert.equal(/<script/i.test(js), false);

      // Guard rejects raw </script and </style sequences
      assert.throws(
        () => assertSafeWebviewAssets('const x = "</script>";', ''),
        /forbidden "<\/script"/i,
      );
      assert.throws(
        () => assertSafeWebviewAssets('', 'body { content: "</style>"; }'),
        /forbidden "<\/style"/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
