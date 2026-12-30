import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

describe('sdk/webview build helper', () => {
  it('builds an ES module entry, its import() chunks, the stylesheet and the markup', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sdkRoot = path.resolve(here, '..', '..', '..');
    const { buildWebview } = (await import(path.join(sdkRoot, 'build.mjs'))) as {
      buildWebview: (opts: {
        entry: string;
        html?: string;
        css?: string;
        outDir: string;
        minify?: boolean;
      }) => Promise<{ htmlBytes: number; jsBytes: number; cssBytes: number; chunks: { name: string; bytes: number }[] }>;
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-webview-build-'));
    try {
      const entry = path.join(tmpDir, 'main.ts');
      const later = path.join(tmpDir, 'later.ts');
      const html = path.join(tmpDir, 'index.html');
      const css = path.join(tmpDir, 'styles.css');
      const outDir = path.join(tmpDir, 'out');
      const sdkEntry = path.join(sdkRoot, 'dist', 'index.js').replace(/\\/g, '/');

      fs.writeFileSync(later, 'export const heavy = "loaded on demand";\n', 'utf8');
      fs.writeFileSync(
        entry,
        `import { defineView } from ${JSON.stringify(sdkEntry)};
export default defineView((client, root) => {
  void import('./later.js').then((m) => { root.textContent = m.heavy; });
});
`,
        'utf8',
      );
      fs.writeFileSync(html, '<!doctype html><html><body><div class="root">hi</div></body></html>', 'utf8');
      fs.writeFileSync(css, '.demo-root { background: var(--fh-bg); color: var(--fh-fg); }', 'utf8');

      const res = await buildWebview({ entry, html, css, outDir });
      assert.ok(res.jsBytes > 0);
      assert.ok(res.cssBytes > 0);
      assert.equal(fs.readFileSync(path.join(outDir, 'index.html'), 'utf8').trim(), '<div class="root">hi</div>');
      const js = fs.readFileSync(path.join(outDir, 'index.js'), 'utf8');
      assert.match(js, /export\s*\{[^}]*as default/);
      assert.equal(res.chunks.length, 1);
      const chunk = res.chunks[0]!;
      assert.match(chunk.name, /^chunk-[A-Z0-9]+\.js$/);
      assert.ok(js.includes(`./${chunk.name}`), 'the entry imports the chunk beside it');
      assert.match(fs.readFileSync(path.join(outDir, chunk.name), 'utf8'), /loaded on demand/);

      // Without markup the view starts from an empty element
      const bare = await buildWebview({ entry, outDir: path.join(tmpDir, 'bare') });
      assert.equal(bare.htmlBytes, 0);

    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

