import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, loginViaUi, openRightView, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';

const PLUGIN_ID = 'demo-views';

/** The view module, as `sdk/webview`'s `defineView` would build it: one module for the side list and the page. */
const VIEW_JS = `
const later = () => import('./chunk-late.js');
export default {
  kind: 'fleetherd.view/1',
  mount(bridge, root) {
    const host = root.querySelector('.dv-app');
    const off = bridge.listen((ev) => {
      if (ev.type === 'event' && ev.event === 'tick') host.querySelector('.dv-tick').textContent = 'tick ' + ev.data.n;
      if (ev.type === 'params') host.querySelector('.dv-params').textContent = JSON.stringify(ev.params);
    });
    if (bridge.context.view === 'board-side') {
      host.innerHTML = '<ul class="dv-list"></ul><span class="dv-tick"></span>';
      bridge.call('items', {}, {}).then((res) => {
        for (const item of res.items) {
          const li = document.createElement('li');
          const b = document.createElement('button');
          b.className = 'dv-item';
          b.textContent = item;
          b.onclick = () => bridge.openView('board', { params: { id: item }, key: 'item:' + item });
          li.append(b);
          host.querySelector('.dv-list').append(li);
        }
      });
    } else {
      host.innerHTML = '<h2 class="dv-title"></h2><input class="dv-draft"><span class="dv-params"></span><span class="dv-tick"></span><span class="dv-late"></span>';
      host.querySelector('.dv-title').textContent = 'Item ' + bridge.context.params.id;
      bridge.setTitle('Item ' + bridge.context.params.id);
      later().then((m) => { host.querySelector('.dv-late').textContent = m.late; });
    }
    return () => off();
  },
};
`;
const CHUNK_JS = "export const late = 'loaded later';\n";
const VIEW_CSS = 'html, body { outline: 3px solid red } .dv-app { padding: 8px } .dv-draft { width: 120px }';

function createViewsPlugin(root: string): string {
  const dir = path.join(root, PLUGIN_ID);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id: PLUGIN_ID,
    name: 'Demo Views',
    version: '0.1.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: { required: ['ui.views', 'ui.entries'], optional: [] },
    contributes: {
      views: [
        { id: 'board', title: 'Board', place: 'page', ui: 1 },
        { id: 'board-side', title: 'Board', place: 'side', ui: 1 },
      ],
      entries: [{ id: 'nav', where: 'activity', title: 'Demo board', icon: 'plug', show: 'always', view: 'board-side' }],
    },
  };
  fs.writeFileSync(path.join(dir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(
    path.join(dir, 'index.mjs'),
    `
import readline from 'node:readline';
const files = { html: '<div class="dv-app"></div>', js: ${JSON.stringify(VIEW_JS)}, css: ${JSON.stringify(VIEW_CSS)} };
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let ticks = 0;
let next = 1;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'protocol.initialize':
      return reply({ apiVersion: 1, pluginId: ${JSON.stringify(PLUGIN_ID)}, pluginVersion: '0.1.0', capabilities: { required: ['ui.views', 'ui.entries'], optional: [] } });
    case 'protocol.ping':
      return reply({ ok: true });
    case 'protocol.shutdown':
      return reply({});
    case 'protocol.exit':
      return process.exit(0);
    case 'views.asset': {
      const p = msg.params;
      const text = p.part === 'file' ? (p.name === 'chunk-late.js' ? ${JSON.stringify(CHUNK_JS)} : '') : files[p.part] ?? '';
      return reply({ text });
    }
    case 'views.open':
      return reply({ ok: true });
    case 'views.call':
      if (msg.params.method === 'items') return reply({ items: ['a', 'b'] });
      if (msg.params.method === 'tick') {
        ticks += 1;
        send({ jsonrpc: '2.0', id: 'emit-' + next++, method: 'ui.emit', params: { view: 'board-side', event: 'tick', data: { n: ticks } } });
        return reply({ ok: true });
      }
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown' } });
    default:
      if (msg.id !== undefined && msg.method) send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
  );
  return dir;
}

test.describe('Gateway plugin views run on the page', () => {
  let tmpRoot = '';
  let gateway: GatewayHandle;

  test.beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-e2e-gwp-views-'));
    gateway = await startGateway({ gatewayPlugins: [{ path: createViewsPlugin(tmpRoot), enabled: true }] });
  });

  test.afterAll(async () => {
    await gateway?.stop();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('side list on the right, page in the editor area, kept as it was when closed and opened again', async ({ page }) => {
    const opens: string[] = [];
    const assets: Array<{ url: string; cache: string }> = [];
    page.on('request', (req) => {
      if (req.url().endsWith('/api/gateway-plugins/views/open')) opens.push(String(req.postDataJSON()?.view));
    });
    page.on('response', (res) => {
      if (res.url().includes('/api/gateway-plugins/views/assets/')) assets.push({ url: res.url(), cache: res.headers()['cache-control'] ?? '' });
    });
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    // Not on the left bar any more: a side view's button is on the right edge.
    await expect(page.locator(`.wb-activity-bar:not(.wb-activity-bar--secondary) [data-activity-id="gw-plugin-entry:${PLUGIN_ID}:nav"]`)).toHaveCount(0);
    await openRightView(page, `gw-plugin-entry:${PLUGIN_ID}:nav`);

    const side = page.locator('.wb-secondary .fh-gwp-side-view');
    await expect(side.locator('.dv-item')).toHaveCount(2);
    await expect(page.locator('iframe.fh-gwp-view-iframe, iframe[sandbox]')).toHaveCount(0);
    // The plugin's rules for the whole page stay inside its view.
    expect(await page.evaluate(() => getComputedStyle(document.body).outlineStyle)).not.toBe('solid');
    expect(assets.length).toBeGreaterThan(0);
    for (const a of assets) expect(a.cache).toBe('private, max-age=31536000, immutable');

    // A push for the side view reaches it.
    await page.evaluate(async () => {
      const instance = document.querySelector<HTMLElement>('.fh-gwp-side-view .fh-gwp-view-root')?.dataset.gwpViewInstance;
      await fetch('/api/gateway-plugins/views/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance, method: 'tick' }),
      });
    });
    await expect(side.locator('.dv-tick')).toHaveText('tick 1');

    // The side list opens the page in the editor area, and a chunk it imports comes beside its entry.
    await side.locator('.dv-item', { hasText: 'a' }).click();
    const pageView = page.locator('.wb-editor-area .fh-gwp-view-editor .dv-app');
    await expect(pageView.locator('.dv-title')).toHaveText('Item a');
    await expect(pageView.locator('.dv-late')).toHaveText('loaded later');
    await expect(page.locator('.wb-tab', { hasText: 'Item a' })).toHaveCount(1);
    await pageView.locator('.dv-draft').fill('half-written');

    // Clicking the same item brings it forward rather than opening a second one.
    await side.locator('.dv-item', { hasText: 'a' }).click();
    await expect(page.locator('.wb-editor-area .fh-gwp-view-editor')).toHaveCount(1);

    // Closed and opened again: the same view, with what was typed, and nothing loaded again.
    const assetsBefore = assets.length;
    await page.locator('.wb-tab', { hasText: 'Item a' }).hover();
    await page.locator('.wb-tab', { hasText: 'Item a' }).locator('.wb-tab-close').click();
    await expect(page.locator('.wb-editor-area .fh-gwp-view-editor')).toHaveCount(0);
    await side.locator('.dv-item', { hasText: 'a' }).click();
    await expect(page.locator('.wb-editor-area .fh-gwp-view-editor .dv-draft')).toHaveValue('half-written');
    expect(assets.length).toBe(assetsBefore);
    expect(opens).toEqual(['board-side', 'board']);

    // Switched away and back on the right: the side list is the same mounted view.
    await side.locator('.dv-item').first().evaluate((el) => el.setAttribute('data-marked', '1'));
    await openRightView(page, 'notifications');
    await openRightView(page, `gw-plugin-entry:${PLUGIN_ID}:nav`);
    await expect(side.locator('.dv-item[data-marked="1"]')).toHaveCount(1);
    expect(opens).toEqual(['board-side', 'board']);
    expect(errors).toEqual([]);
  });
});
