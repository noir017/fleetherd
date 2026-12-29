import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';

function createManagedTopicsPlugin(opts: {
  root: string;
  id: string;
  readyFile: string;
}): string {
  const dir = path.join(opts.root, opts.id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id: opts.id,
    name: 'Managed Topics Demo',
    version: '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: { required: ['topics.manage'], optional: [] },
  };
  fs.writeFileSync(path.join(dir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(
    path.join(dir, 'index.mjs'),
    `
import fs from 'node:fs';
import readline from 'node:readline';

const ID = ${JSON.stringify(opts.id)};
const READY_FILE = ${JSON.stringify(opts.readyFile)};
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let nextId = 1;
const pending = new Map();

function call(method, params) {
  const id = 'req-' + (nextId++);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function bootstrap() {
  const ensured = await call('topics.ensure', {
    key: 'primary',
    agentId: 'alpha',
    title: 'Pinned Primary Topic',
    pinned: true,
    operationId: 'op-ensure-primary',
  });
  const primaryId = ensured.topic.topicId;
  await call('topics.send', {
    topicId: primaryId,
    text: 'Initial primary status check',
    operationId: 'op-send-primary',
  });
  fs.writeFileSync(READY_FILE, JSON.stringify({ primaryId }));
  // Launch work session in the background; human clicks Start in the primary topic UI.
  await call('topics.open', {
    key: 'work-1',
    agentId: 'alpha',
    parentTopicId: primaryId,
    title: 'Child Work Session',
    operationId: 'op-open-work-1',
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || 'rpc error'));
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === 'protocol.initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        apiVersion: 1,
        pluginId: ID,
        pluginVersion: '1.0.0',
        capabilities: { required: ['topics.manage'], optional: [] },
      },
    });
    setTimeout(() => {
      bootstrap().catch((err) => {
        fs.writeFileSync(READY_FILE, JSON.stringify({ error: err.stack || String(err) }));
        process.stderr.write('bootstrap failed: ' + err.stack + '\\n');
      });
    }, 100);
    return;
  }
  if (msg.method === 'protocol.ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'protocol.shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'protocol.exit') process.exit(0);
});
`
  );
  return dir;
}

test.describe('Gateway Plugin managed topics & pin contribution (B04)', () => {
  let tmpRoot = '';
  let readyFile = '';
  let gateway: GatewayHandle;

  test.beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-e2e-b04-'));
    readyFile = path.join(tmpRoot, 'ready.json');
    const pluginDir = createManagedTopicsPlugin({
      root: tmpRoot,
      id: 'b04-demo',
      readyFile,
    });
    gateway = await startGateway({
      gatewayPlugins: [{ path: pluginDir, enabled: true }],
    });
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!fs.existsSync(readyFile)) {
      throw new Error(`Managed topics plugin did not finish bootstrap.\nLogs:\n${gateway.readLogs()}`);
    }
    const ready = JSON.parse(fs.readFileSync(readyFile, 'utf8')) as { error?: string };
    if (ready.error) {
      throw new Error(`Managed topics plugin bootstrap error: ${ready.error}\nLogs:\n${gateway.readLogs()}`);
    }
  });

  test.afterAll(async () => {
    await gateway?.stop();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('pinned primary stays unique at top, child folds underneath, reloads/filters hold, and offline history stays readable', async ({ page }) => {
    const shotDir = process.env.B04_SCREENSHOT_DIR;
    if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    const pinnedRows = page.locator('.wb-topic-row.is-pinned');
    await expect(pinnedRows).toHaveCount(1, { timeout: 15_000 });
    await expect(pinnedRows.first()).toContainText('Pinned Primary Topic');
    await expect(pinnedRows.first().locator('.topic-pin-mark')).toHaveCount(1);

    // Pinned primary topic must be the very first topic row in the list.
    const firstRow = page.locator('.wb-topic-row').first();
    await expect(firstRow).toHaveClass(/is-pinned/);
    await expect(firstRow).toContainText('Pinned Primary Topic');

    // Open the primary topic in the ordinary chat panel, verify history, and approve the child work session.
    await firstRow.click();
    await expect(page.locator('#log')).toContainText('echo(alpha): Initial primary status check', { timeout: 10_000 });
    const startBtn = page.locator('#log button', { hasText: 'Start' }).first();
    await expect(startBtn).toBeVisible({ timeout: 10_000 });
    await startBtn.click();

    // Child work session folds under the primary topic (not flooding top-level).
    const foldBtn = firstRow.locator('.topic-fold');
    try {
      await expect(foldBtn).toBeVisible({ timeout: 8_000 });
    } catch (err) {
      const rows = await page.locator('.wb-topic-row').allTextContents();
      throw new Error(`${String(err)}\nRows: ${JSON.stringify(rows)}\nLogs:\n${gateway.readLogs()}`);
    }
    await expect(page.locator('.wb-topic-row', { hasText: 'Child Work Session' })).toHaveCount(0);
    await foldBtn.click();
    await expect(page.locator('.wb-topic-row.sub', { hasText: 'Child Work Session' })).toHaveCount(1);
    if (shotDir) {
      await page.screenshot({ path: path.join(shotDir, 'b04-desktop.png') });
    }
    await foldBtn.click();
    await expect(page.locator('.wb-topic-row', { hasText: 'Child Work Session' })).toHaveCount(0);

    // Reload twice and toggle search filter: pinned primary stays unique and at the top.
    for (let i = 0; i < 2; i++) {
      await page.reload();
      await expect(page.locator('.wb-topic-row').first()).toHaveClass(/is-pinned/, { timeout: 15_000 });
      await expect(page.locator('.wb-topic-row.is-pinned')).toHaveCount(1);
    }

    const searchInput = page.locator('input.topic-search, input[type="search"]').first();
    if (await searchInput.isVisible()) {
      await searchInput.fill('b04-demo');
      await expect(page.locator('.wb-topic-row.is-pinned')).toHaveCount(1);
      await searchInput.fill('');
      await expect(page.locator('.wb-topic-row').first()).toHaveClass(/is-pinned/);
      await expect(page.locator('.wb-topic-row.is-pinned')).toHaveCount(1);
    }

    // Mobile viewport check.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await expect(page.locator('#expand-sidebar')).toBeVisible();
    await page.locator('#expand-sidebar').click();
    await expect(page.locator('.wb-sidebar')).toBeVisible();
    await expect(page.locator('.wb-sidebar .wb-topic-row.is-pinned')).toHaveCount(1);
    if (shotDir) {
      await page.screenshot({ path: path.join(shotDir, 'b04-mobile.png') });
    }

    // Disable plugin in config.yaml and restart gateway: topic and its history remain readable.
    const cfg = fs
      .readFileSync(gateway.configPath, 'utf8')
      .replace(/(plugins:\n[\s\S]*?)enabled: true/, '$1enabled: false');
    fs.writeFileSync(gateway.configPath, cfg);
    await gateway.restart();

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    const offlineRow = page.locator('.wb-topic-row.is-plugin-offline');
    await expect(offlineRow).toHaveCount(1, { timeout: 15_000 });
    await expect(offlineRow.first()).toContainText('Pinned Primary Topic');
    await offlineRow.first().click();
    await expect(page.locator('#log')).toContainText('echo(alpha): Initial primary status check', { timeout: 10_000 });

    if (shotDir) {
      await page.screenshot({ path: path.join(shotDir, 'b04-offline.png') });
    }
  });
});
