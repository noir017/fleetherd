import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';

function createVisibilityPlugin(opts: {
  root: string;
  id: string;
  readyFile: string;
  doneFile: string;
}): string {
  const dir = path.join(opts.root, opts.id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id: opts.id,
    name: 'Topic Visibility Demo',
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
const DONE_FILE = ${JSON.stringify(opts.doneFile)};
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
    title: 'Visibility Primary Topic',
    pinned: true,
    operationId: 'op-ensure-primary',
  });
  const primaryId = ensured.topic.topicId;
  fs.writeFileSync(READY_FILE, JSON.stringify({ primaryId }));
  const visibleWork = await call('topics.open', {
    key: 'work-visible',
    agentId: 'alpha',
    parentTopicId: primaryId,
    title: 'Active Work Session',
    operationId: 'op-open-visible',
  });
  const collapsedWork = await call('topics.open', {
    key: 'work-collapsed',
    agentId: 'alpha',
    parentTopicId: primaryId,
    title: 'Completed Collapsed Work',
    operationId: 'op-open-collapsed',
  });
  await call('topics.set-visibility', {
    topicId: collapsedWork.topic.topicId,
    visibility: 'collapsed',
    reason: 'work_completed',
    operationId: 'op-collapse-work',
  });
  fs.writeFileSync(DONE_FILE, JSON.stringify({
    primaryId,
    visibleId: visibleWork.topic.topicId,
    collapsedId: collapsedWork.topic.topicId,
  }));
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

test.describe('Gateway Plugin work session visibility collapse (G2)', () => {
  let tmpRoot = '';
  let readyFile = '';
  let doneFile = '';
  let gateway: GatewayHandle;

  test.beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-e2e-g2-'));
    readyFile = path.join(tmpRoot, 'ready.json');
    doneFile = path.join(tmpRoot, 'done.json');
    const pluginDir = createVisibilityPlugin({
      root: tmpRoot,
      id: 'g2-demo',
      readyFile,
      doneFile,
    });
    gateway = await startGateway({
      gatewayPlugins: [{ path: pluginDir, enabled: true }],
    });
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!fs.existsSync(readyFile)) {
      throw new Error(`Visibility plugin did not finish bootstrap.\nLogs:\n${gateway.readLogs()}`);
    }
    const ready = JSON.parse(fs.readFileSync(readyFile, 'utf8')) as { error?: string };
    if (ready.error) {
      throw new Error(`Visibility plugin bootstrap error: ${ready.error}\nLogs:\n${gateway.readLogs()}`);
    }
  });

  test.afterAll(async () => {
    await gateway?.stop();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('hides collapsed work session under primary, expands in en and zh-CN on desktop and mobile 390, stays searchable, and reveals on open', async ({ browser }) => {
    const shotDir = process.env.G2_SCREENSHOT_DIR;
    if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

    // 1. English (en) desktop + mobile 390
    const enCtx = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 } });
    const enPage = await enCtx.newPage();
    await loginViaUi(enPage, gateway.baseUrl, gateway.secret);

    const primaryRow = enPage.locator('.wb-topic-row.is-pinned').first();
    await expect(primaryRow).toBeVisible({ timeout: 15_000 });
    await primaryRow.click();

    // Approve the two work sessions requested by the plugin (Security Invariant #6).
    for (let i = 0; i < 2; i++) {
      const startBtn = enPage.locator('#log button', { hasText: 'Start' }).first();
      await expect(startBtn).toBeVisible({ timeout: 10_000 });
      const btnId = await startBtn.getAttribute('data-btn');
      await startBtn.click();
      await expect(enPage.locator(`#log button[data-btn="${btnId}"]`)).toBeHidden({ timeout: 10_000 });
    }
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(doneFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!fs.existsSync(doneFile)) {
      throw new Error(
        `doneFile not written.\nreadyFile: ${fs.existsSync(readyFile) ? fs.readFileSync(readyFile, 'utf8') : 'missing'}\nLogs:\n${gateway.readLogs()}`
      );
    }

    await expect(primaryRow.locator('.topic-fold')).toBeVisible({ timeout: 10_000 });
    await primaryRow.locator('.topic-fold').click();

    await expect(enPage.locator('.wb-topic-row', { hasText: 'Active Work Session' })).toHaveCount(1);
    await expect(enPage.locator('.wb-topic-row', { hasText: 'Completed Collapsed Work' })).toHaveCount(0);

    const enToggle = enPage.locator('[data-managed-collapsed-toggle]').first();
    await expect(enToggle).toBeVisible();
    await expect(enToggle).toContainText('Collapsed (1)');
    await enToggle.click();
    await expect(enPage.locator('.wb-topic-row.is-managed-collapsed', { hasText: 'Completed Collapsed Work' })).toHaveCount(1);
    if (shotDir) await enPage.screenshot({ path: path.join(shotDir, 'g2-desktop-en.png') });

    // Search finds collapsed session even when toggle is closed
    await enToggle.click();
    await expect(enPage.locator('.wb-topic-row', { hasText: 'Completed Collapsed Work' })).toHaveCount(0);
    const searchInput = enPage.locator('input.fh-fb-q').first();
    await searchInput.fill('Completed Collapsed Work');
    await expect(enPage.locator('.wb-topic-row', { hasText: 'Completed Collapsed Work' })).toHaveCount(1);
    await searchInput.fill('');

    // Mobile 390 in en
    await enPage.setViewportSize({ width: 390, height: 844 });
    await enPage.waitForTimeout(300);
    await enPage.locator('#expand-sidebar').click();
    await expect(enPage.locator('[data-managed-collapsed-toggle]').first()).toBeVisible();
    await enPage.locator('[data-managed-collapsed-toggle]').first().click();
    await expect(enPage.locator('.wb-topic-row.is-managed-collapsed', { hasText: 'Completed Collapsed Work' })).toHaveCount(1);
    if (shotDir) await enPage.screenshot({ path: path.join(shotDir, 'g2-mobile-en.png') });
    await enCtx.close();

    // 2. Chinese (zh-CN) desktop + mobile 390 + click to reveal
    const zhCtx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } });
    const zhPage = await zhCtx.newPage();
    await loginViaUi(zhPage, gateway.baseUrl, gateway.secret);

    const zhPrimary = zhPage.locator('.wb-topic-row.is-pinned').first();
    await expect(zhPrimary).toBeVisible({ timeout: 15_000 });
    await zhPrimary.locator('.topic-fold').click();

    const zhToggle = zhPage.locator('[data-managed-collapsed-toggle]').first();
    await expect(zhToggle).toBeVisible();
    await expect(zhToggle).toContainText('已收起 (1)');
    await zhToggle.click();
    const collapsedRow = zhPage.locator('.wb-topic-row.is-managed-collapsed', { hasText: 'Completed Collapsed Work' });
    await expect(collapsedRow).toHaveCount(1);
    if (shotDir) await zhPage.screenshot({ path: path.join(shotDir, 'g2-desktop-zh.png') });

    // Mobile 390 in zh-CN
    await zhPage.setViewportSize({ width: 390, height: 844 });
    await zhPage.waitForTimeout(300);
    await zhPage.locator('#expand-sidebar').click();
    await expect(zhPage.locator('[data-managed-collapsed-toggle]').first()).toContainText('已收起 (1)');
    if (shotDir) await zhPage.screenshot({ path: path.join(shotDir, 'g2-mobile-zh.png') });

    // Click collapsed row -> opens and reveals it to visible; re-open mobile drawer to verify toggle disappears
    await zhPage.locator('.wb-topic-row.is-managed-collapsed', { hasText: 'Completed Collapsed Work' }).click();
    await zhPage.waitForTimeout(300);
    await zhPage.locator('#expand-sidebar').click();
    await expect(zhPage.locator('[data-managed-collapsed-toggle]')).toHaveCount(0, { timeout: 10_000 });
    await expect(zhPage.locator('.wb-topic-row', { hasText: 'Completed Collapsed Work' })).toHaveCount(1);
    await expect(zhPage.locator('.wb-topic-row.is-managed-collapsed')).toHaveCount(0);
    await zhCtx.close();
  });
});
