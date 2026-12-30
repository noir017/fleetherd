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
        plugin?: string;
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

      // With the plugin's id, rules for the whole page are confined to its views
      fs.writeFileSync(css, 'html, body { margin: 0 } * { box-sizing: border-box } .demo-root { color: red }', 'utf8');
      await buildWebview({ entry, css, outDir: path.join(tmpDir, 'scoped'), plugin: 'demo' });
      const scoped = fs.readFileSync(path.join(tmpDir, 'scoped', 'index.css'), 'utf8');
      assert.ok(!/(^|[},])\s*(html|body|\*)/.test(scoped), scoped);
      assert.ok(scoped.includes('[data-gwp-view-plugin="demo"] *'), scoped);
      assert.ok(scoped.includes('.demo-root'), scoped);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('confineGlobalSelectors', () => {
  it('confines document and every-element rules to the view, inside @media too, and leaves the rest', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sdkRoot = path.resolve(here, '..', '..', '..');
    const { confineGlobalSelectors, viewScope } = (await import(path.join(sdkRoot, 'build.mjs'))) as {
      confineGlobalSelectors: (css: string, scope: string) => string;
      viewScope: (id: string) => string;
    };
    const s = viewScope('it');
    assert.equal(s, '[data-gwp-view-plugin="it"]');
    const css =
      '*,*::before{box-sizing:border-box}html,body{margin:0}:root{--x:1}button{all:unset}' +
      '.it-a button,.it-b{x:1}button.it-c{y:1}@media (max-width:640px){body{font-size:13px}.it-d{y:2}}' +
      '@keyframes spin{from{opacity:0}to{opacity:1}}@import "x.css";.q[data-x="{a,b}"]{c:"}"}';
    assert.equal(
      confineGlobalSelectors(css, s),
      `${s} *,${s} *::before{box-sizing:border-box}${s},${s}{margin:0}${s}{--x:1}${s} button{all:unset}` +
        '.it-a button,.it-b{x:1}button.it-c{y:1}' +
        `@media (max-width:640px){${s}{font-size:13px}.it-d{y:2}}` +
        '@keyframes spin{from{opacity:0}to{opacity:1}}@import "x.css";.q[data-x="{a,b}"]{c:"}"}',
    );
  });
});
