import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWebview } from 'fleetherd-webview-sdk/build';

const here = path.dirname(fileURLToPath(import.meta.url));
const result = await buildWebview({
  entry: path.join(here, 'src', 'main.ts'),
  html: path.join(here, 'index.html'),
  css: path.join(here, 'src', 'styles.css'),
  outDir: path.join(here, 'dist', 'board'),
  plugin: 'webview-demo-go',
});
console.log(
  `[webview-demo-go] built board: html=${result.htmlBytes}B js=${result.jsBytes}B css=${result.cssBytes}B`,
);
