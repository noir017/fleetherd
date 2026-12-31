import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';

const PLUGIN_ID = 'demo-card-view';

const VIEW_JS = `export default {
  kind: 'fleetherd.view/1',
  mount(bridge, root) {
    const el = root.querySelector('.cv-app');
    const show = (params) => { el.textContent = params.page + ' ' + params.mode + ' in ' + (bridge.context.topic ? 'topic' : 'nothing'); };
    show(bridge.context.params);
    return bridge.listen((ev) => { if (ev.type === 'params') show(ev.params); });
  },
};
`;

const PLUGIN_JS = `
import readline from 'node:readline';
const files = { html: '<div class="cv-app"></div>', js: ${JSON.stringify(VIEW_JS)}, css: '' };
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const calls = new Map();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  const reply = (result) => send({ id: msg.id, result });
  if (msg.method === 'protocol.initialize') {
    reply({ apiVersion: 1, pluginId: ${JSON.stringify(PLUGIN_ID)}, pluginVersion: '1.0.0', capabilities: { required: msg.params.capabilities.available, optional: [] } });
  } else if (msg.method === 'sessions.call') {
    const { page } = msg.params.params;
    const open = (mode) => ({ view: 'viewer', params: { page, mode }, key: page });
    calls.set('post-' + msg.id, msg.id);
    send({ id: 'post-' + msg.id, method: 'cards.post', params: {
      operationId: 'op-' + msg.id, topicId: msg.params.context.conversation, cardKey: page, title: 'Sign in to ' + page,
      actions: [{ id: 'watch', label: 'Watch', openView: open('watch') }, { id: 'control', label: 'Control', style: 'primary', openView: open('control') }],
    } });
  } else if (calls.has(msg.id)) {
    const id = calls.get(msg.id);
    if (msg.error) send({ id, error: msg.error });
    else send({ id, result: { created: msg.result.card.version === 1 } });
  } else if (msg.method === 'views.asset') {
    reply({ text: files[msg.params.part] ?? '' });
  } else if (msg.method === 'views.open') {
    reply({ ok: true });
  } else if (msg.method === 'protocol.exit') {
    process.exit(0);
  } else if (msg.method && msg.id !== undefined) {
    reply({});
  }
});
`;

function createPlugin(root: string): string {
  const dir = path.join(root, PLUGIN_ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fleetherd-gateway-plugin.json'),
    JSON.stringify({
      id: PLUGIN_ID,
      name: 'Demo Card View',
      version: '1.0.0',
      apiVersion: 1,
      entry: { runtime: 'node', path: 'index.mjs' },
      capabilities: { required: ['sessions.actions', 'ui.cards', 'ui.views'] },
      contributes: {
        sessionActions: [{ id: 'show', title: 'Show a page' }],
        views: [{ id: 'viewer', title: 'Viewer', place: 'topic', ui: 1 }],
      },
    })
  );
  fs.writeFileSync(path.join(dir, 'index.mjs'), PLUGIN_JS);
  return dir;
}

test.describe('A plugin card an agent asked for in an ordinary topic', () => {
  test.describe.configure({ timeout: 90_000 });
  let tmpRoot = '';
  let gateway: GatewayHandle;

  test.beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-e2e-card-view-'));
    gateway = await startGateway({ gatewayPlugins: [{ path: createPlugin(tmpRoot), enabled: true }] });
  });

  test.afterAll(async () => {
    await gateway?.stop();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('opens the plugin view beside the topic, reuses it, and still does after a restart', async ({ page }) => {
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    const clicks: string[] = [];
    page.on('request', (req) => {
      if (req.url().endsWith('/api/click')) clicks.push(req.url());
    });
    gateway.setMode('plugin-call');
    await page.locator('[data-action-id="topics.new"]').click();
    const ask = async () => {
      await page.locator('#input').fill(`${PLUGIN_ID} show\n{"page":"shop"}`);
      await page.locator('#composer button[type="submit"]').click();
    };
    await ask();

    const card = page.locator('#log .pcard');
    const view = page.locator('.cv-app');
    await expect(page.locator('#log')).toContainText('plugin-call (0)', { timeout: 30_000 });
    await expect(card).toHaveCount(1);
    await expect(card).toContainText('Sign in to shop');
    await expect(view).toHaveCount(0);

    await card.getByRole('button', { name: 'Watch' }).click();
    await expect(view).toHaveText('shop watch in topic');
    await expect(card).toBeVisible();
    const [cardBox, viewBox] = [await card.boundingBox(), await view.boundingBox()];
    expect(viewBox!.x).toBeGreaterThanOrEqual(cardBox!.x + cardBox!.width);

    await card.getByRole('button', { name: 'Control' }).click();
    await expect(view).toHaveText('shop control in topic');
    await expect(view).toHaveCount(1);
    if (process.env.CARD_VIEW_SHOT) await page.screenshot({ path: process.env.CARD_VIEW_SHOT });

    await gateway.restart();
    await page.reload();
    await expect(card.getByRole('button', { name: 'Watch' })).toBeVisible({ timeout: 20_000 });
    await card.getByRole('button', { name: 'Watch' }).click();
    await expect(view).toHaveText('shop watch in topic');
    expect(clicks).toEqual([]);
  });

  test('takes the whole page on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    gateway.setMode('plugin-call');
    await page.goto(`${gateway.baseUrl}/`);
    await page.locator('#input').fill(`${PLUGIN_ID} show\n{"page":"mail"}`);
    await page.locator('#composer button[type="submit"]').click();
    const card = page.locator('#log .pcard', { hasText: 'Sign in to mail' });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.getByRole('button', { name: 'Control' }).click();
    await expect(page.locator('.cv-app')).toHaveText('mail control in topic');
    await expect(card).toBeHidden();
  });
});
