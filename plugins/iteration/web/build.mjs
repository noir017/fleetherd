import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWebview } from 'fleetherd-webview-sdk/build';

const here = path.dirname(fileURLToPath(import.meta.url));
// One bundle for both views (the page and the side bar list): the gateway serves it under one address.
const result = await buildWebview({
  entry: path.join(here, 'src', 'main.ts'),
  html: path.join(here, 'index.html'),
  css: path.join(here, 'src', 'styles.css'),
  outDir: path.join(here, 'dist', 'app'),
});
console.log(`[iteration-web] built app: html=${result.htmlBytes}B js=${result.jsBytes}B css=${result.cssBytes}B`);
