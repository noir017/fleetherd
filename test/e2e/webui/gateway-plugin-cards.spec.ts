import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';

const DEMO_PLUGIN_BODY = `
import fs from 'node:fs';
import readline from 'node:readline';

const ID = __ID__;
const READY_FILE = __READY_FILE__;
const EVENTS_FILE = __EVENTS_FILE__;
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

function recordEvent(ev) {
  fs.appendFileSync(EVENTS_FILE, JSON.stringify(ev) + '\\n');
}

async function bootstrap() {
  await call('events.subscribe', { source: 'gateway.cards' });
  await call('events.subscribe', { source: 'gateway.topics' });
  const ensured = await call('topics.ensure', {
    key: 'cards-room',
    agentId: 'alpha',
    title: 'Plugin Cards Verification',
    pinned: true,
    operationId: 'op-ensure-cards-room',
  });
  const topicId = ensured.topic.topicId;
  const existing = await call('cards.list', { topicId });
  if (!existing.cards || existing.cards.length === 0) {
    const idle = await call('cards.post', {
      topicId,
      cardKey: 'idle-decision',
      operationId: 'op-post-idle',
      title: 'Pending Decision (Leave Untouched)',
      subtitle: 'Stays open without blocking chat or other cards',
      body: 'This card stays **open** while you chat or interact with other cards.',
      icon: 'bell',
      tone: 'warning',
      badge: 'Needs Input',
      persistent: true,
      closeOnAction: false,
      rows: [
        { label: 'Scope', value: 'Package A2b / R01' },
        { label: 'Priority', value: 'Normal' },
      ],
      actions: [
        { id: 'ack', label: 'Acknowledge', style: 'primary' },
        { id: 'later', label: 'Defer', style: 'secondary' },
      ],
    });
    const actionCard = await call('cards.post', {
      topicId,
      cardKey: 'deploy-action',
      operationId: 'op-post-action',
      title: 'Approve Canary Rollout',
      subtitle: 'Build v4.2.0-rc1 ready for staging',
      body: 'Confirm rollout to staging cluster.',
      icon: 'bolt',
      tone: 'info',
      badge: 'Action',
      persistent: true,
      closeOnAction: true,
      rows: [
        { label: 'Target', value: 'staging-west' },
        { label: 'Commit', value: '7df24ba1' },
      ],
      actions: [
        { id: 'approve', label: 'Approve Rollout', style: 'primary' },
        { id: 'reject', label: 'Reject', style: 'danger' },
      ],
    });
    const formCard = await call('cards.post', {
      topicId,
      cardKey: 'release-form',
      operationId: 'op-post-form',
      title: 'Release Parameters',
      subtitle: 'Provide release tag and rollout channel',
      icon: 'tag',
      tone: 'neutral',
      badge: 'Form',
      persistent: true,
      closeOnAction: true,
      form: {
        submitLabel: 'Confirm Release',
        cancelLabel: 'Dismiss',
        fields: [
          { key: 'tag', kind: 'text', label: 'Release Tag', required: true },
          {
            key: 'channel',
            kind: 'choice',
            label: 'Channel',
            required: true,
            options: [
              { value: 'canary', label: 'Canary' },
              { value: 'stable', label: 'Stable' },
            ],
          },
        ],
      },
    });
    const restartCard = await call('cards.post', {
      topicId,
      cardKey: 'after-restart',
      operationId: 'op-post-restart',
      title: 'Persistent Across Restart',
      subtitle: 'Click after gateway restarts',
      icon: 'play',
      tone: 'success',
      badge: 'Persistent',
      persistent: true,
      closeOnAction: false,
      actions: [{ id: 'resume', label: 'Resume After Restart', style: 'primary' }],
    });
    fs.writeFileSync(
      READY_FILE,
      JSON.stringify({
        topicId,
        cards: {
          idle: idle.card.cardId,
          action: actionCard.card.cardId,
          form: formCard.card.cardId,
          restart: restartCard.card.cardId,
        },
        bootCount: 1,
      })
    );
  } else {
    const prev = fs.existsSync(READY_FILE) ? JSON.parse(fs.readFileSync(READY_FILE, 'utf8')) : {};
    fs.writeFileSync(
      READY_FILE,
      JSON.stringify({
        ...prev,
        topicId,
        bootCount: (prev.bootCount || 1) + 1,
      })
    );
  }
}

async function handleEvent(ev) {
  recordEvent(ev);
  if (ev.type === 'topic.inbound' && ev.data && ev.data.topicId && ev.data.text) {
    await call('topics.send', {
      topicId: ev.data.topicId,
      text: ev.data.text,
      operationId: 'op-inbound-' + (ev.data.inboundId || Date.now()),
    });
    return;
  }
  if (ev.type === 'card.action' && ev.data && ev.data.cardKey === 'after-restart') {
    await call('cards.close', {
      cardId: ev.data.cardId,
      operationId: 'op-close-restart-' + Date.now(),
      state: 'resolved',
      statusText: 'Resumed after restart via ' + ev.data.actionId,
    });
  }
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
        capabilities: { required: ['topics.manage', 'ui.cards', 'events.subscribe'], optional: [] },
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
  if (msg.method === 'events.deliver') {
    const events = Array.isArray(msg.params?.events) ? msg.params.events : [];
    Promise.all(events.map((e) => handleEvent(e)))
      .then(() => {
        if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      })
      .catch((err) => {
        process.stderr.write('handleEvent error: ' + err.stack + '\\n');
        if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      });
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
`;

function createCardsDemoPlugin(opts: {
  root: string;
  id: string;
  readyFile: string;
  eventsFile: string;
}): string {
  const dir = path.join(opts.root, opts.id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id: opts.id,
    name: 'Cards Demo Plugin',
    version: '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: { required: ['topics.manage', 'ui.cards', 'events.subscribe'], optional: [] },
  };
  fs.writeFileSync(path.join(dir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest, null, 2));
  const script = DEMO_PLUGIN_BODY.replace('__ID__', JSON.stringify(opts.id))
    .replace('__READY_FILE__', JSON.stringify(opts.readyFile))
    .replace('__EVENTS_FILE__', JSON.stringify(opts.eventsFile));
  fs.writeFileSync(path.join(dir, 'index.mjs'), script);
  return dir;
}

async function waitForBoot(readyFile: string, expectedBoot: number, gateway: GatewayHandle): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(readyFile)) {
      const parsed = JSON.parse(fs.readFileSync(readyFile, 'utf8')) as { error?: string; bootCount?: number };
      if (parsed.error) throw new Error(`Plugin bootstrap error: ${parsed.error}\nLogs:\n${gateway.readLogs()}`);
      if ((parsed.bootCount ?? 0) >= expectedBoot) return parsed;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Plugin did not reach bootCount=${expectedBoot}.\nLogs:\n${gateway.readLogs()}`);
}

function readEvents(eventsFile: string): Array<{ type: string; data: Record<string, unknown> }> {
  if (!fs.existsSync(eventsFile)) return [];
  return fs
    .readFileSync(eventsFile, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
}

test.describe('Gateway Plugin Declarative Topic Cards (R01)', () => {
  test.describe.configure({ timeout: 120_000 });
  let tmpRoot = '';
  let readyFile = '';
  let eventsFile = '';
  let gateway: GatewayHandle;
  let cardIds: { idle: string; action: string; form: string; restart: string };

  test.beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-e2e-r01-'));
    readyFile = path.join(tmpRoot, 'ready.json');
    eventsFile = path.join(tmpRoot, 'events.jsonl');
    const pluginDir = createCardsDemoPlugin({
      root: tmpRoot,
      id: 'r01-cards-demo',
      readyFile,
      eventsFile,
    });
    gateway = await startGateway({
      gatewayPlugins: [{ path: pluginDir, enabled: true }],
    });
    const info = (await waitForBoot(readyFile, 1, gateway)) as {
      cards: { idle: string; action: string; form: string; restart: string };
    };
    cardIds = info.cards;
  });

  test.afterAll(async () => {
    await gateway?.stop();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('buttons, forms, non-blocking chat, restart persistence, disable explanation, and responsive en/zh-CN views', async ({ page }) => {
    const shotDir = process.env.R01_SCREENSHOT_DIR;
    if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await page.evaluate(() => localStorage.setItem('fh_lang', 'en'));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en', { timeout: 10_000 });

    const pinnedRow = page.locator('.wb-topic-row.is-pinned').first();
    await expect(pinnedRow).toBeVisible({ timeout: 15_000 });
    await pinnedRow.click();

    // All 4 cards render in the transcript with inline SVG icons and attribution.
    const idleCard = page.locator(`.pcard[data-card-id="${cardIds.idle}"]`);
    const actionCard = page.locator(`.pcard[data-card-id="${cardIds.action}"]`);
    const formCard = page.locator(`.pcard[data-card-id="${cardIds.form}"]`);
    const restartCard = page.locator(`.pcard[data-card-id="${cardIds.restart}"]`);

    await expect(idleCard).toBeVisible({ timeout: 10_000 });
    await expect(actionCard).toBeVisible();
    await expect(formCard).toBeVisible();
    await expect(restartCard).toBeVisible();
    await expect(actionCard.locator('.pcard-ic svg')).toHaveCount(1);
    await expect(actionCard.locator('.pcard-src')).toHaveText('Cards Demo Plugin');

    if (shotDir) await page.screenshot({ path: path.join(shotDir, '01-desktop-en-open.png') });

    // Responsive check across 360, 390, 412 in EN and ZH-CN while cards are open.
    for (const lang of ['en', 'zh-CN'] as const) {
      await page.evaluate((l) => localStorage.setItem('fh_lang', l), lang);
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('lang', lang, { timeout: 10_000 });
      await expect(page.locator(`.pcard[data-card-id="${cardIds.action}"]`)).toBeVisible({ timeout: 10_000 });
      for (const width of [360, 390, 412] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.waitForTimeout(250);
        const overflow = await page.evaluate(() => {
          const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
          const cards = [...document.querySelectorAll('.pcard')];
          const cardOverflow = cards.some((el) => el.getBoundingClientRect().right > window.innerWidth + 1);
          return { docOverflow, cardOverflow, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
        });
        expect(overflow.docOverflow, `doc overflow at ${lang} ${width}px: ${JSON.stringify(overflow)}`).toBe(false);
        expect(overflow.cardOverflow, `card overflow at ${lang} ${width}px: ${JSON.stringify(overflow)}`).toBe(false);
        if (shotDir) {
          await page.screenshot({ path: path.join(shotDir, `02-mobile-${lang}-${width}.png`) });
        }
      }
    }

    // Back to desktop EN for interactive checks.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => localStorage.setItem('fh_lang', 'en'));
    await page.reload();
    await expect(actionCard).toBeVisible({ timeout: 10_000 });

    // 1. Button card submit (while idle-decision stays untouched).
    await actionCard.locator('button', { hasText: 'Approve Rollout' }).click();
    await expect(actionCard).toHaveAttribute('data-st', 'resolved', { timeout: 10_000 });
    await expect(actionCard.locator('.pcard-st')).toHaveText('Completed');
    await expect(idleCard).toHaveAttribute('data-st', 'open');

    // 2. Form card: empty submit shows validation error, valid submit settles with values.
    await formCard.locator('button[type="submit"]').click();
    await expect(formCard.locator('.ask-fe:not([hidden])').first()).toBeVisible({ timeout: 10_000 });
    await formCard.locator('input.ask-in[type="text"]').fill('v4.2.0');
    await formCard.locator('label.ask-o', { hasText: 'Canary' }).click();
    await formCard.locator('button[type="submit"]').click();
    await expect(formCard).toHaveAttribute('data-st', 'resolved', { timeout: 10_000 });
    await expect(formCard).toContainText('v4.2.0');
    await expect(formCard).toContainText('Canary');

    // 3. Untouched idle-decision card does NOT block normal chat in the same topic.
    await page.locator('#input').fill('Normal chat still works');
    await page.locator('#composer button[type="submit"]').click();
    await expect(page.locator('#log')).toContainText('echo(alpha): Normal chat still works', { timeout: 10_000 });
    await expect(idleCard).toHaveAttribute('data-st', 'open');

    if (shotDir) await page.screenshot({ path: path.join(shotDir, '03-desktop-en-settled-and-chat.png') });

    // Verify plugin received card.action and card.submitted.
    await expect
      .poll(() => readEvents(eventsFile).map((e) => e.type), { timeout: 10_000 })
      .toEqual(expect.arrayContaining(['card.action', 'card.submitted']));

    // 4. Gateway restart: persistent open card posted BEFORE restart is still clickable AFTER restart.
    await gateway.restart();
    await waitForBoot(readyFile, 2, gateway);
    await page.reload();
    await expect(restartCard).toBeVisible({ timeout: 15_000 });
    await expect(restartCard).toHaveAttribute('data-st', 'open');
    const resumeBtn = restartCard.locator('button', { hasText: 'Resume After Restart' });
    await expect(resumeBtn).toBeVisible({ timeout: 10_000 });
    await expect(resumeBtn).toBeEnabled();
    await resumeBtn.click();
    await expect(restartCard).toHaveAttribute('data-st', 'resolved', { timeout: 10_000 });
    await expect(restartCard.locator('.pcard-foot')).toContainText('Resumed after restart via resume');

    if (shotDir) await page.screenshot({ path: path.join(shotDir, '04-desktop-en-after-restart-click.png') });

    // 5. Disable plugin in config.yaml and restart: open card becomes unavailable with explanation in EN and ZH-CN.
    const cfg = fs
      .readFileSync(gateway.configPath, 'utf8')
      .replace(/(plugins:\n[\s\S]*?)enabled: true/, '$1enabled: false');
    fs.writeFileSync(gateway.configPath, cfg);
    await gateway.restart();

    await page.reload();
    await expect(idleCard).toBeVisible({ timeout: 15_000 });
    await idleCard.scrollIntoViewIfNeeded();
    await expect(idleCard).toHaveAttribute('data-st', 'unavailable');
    await expect(idleCard.locator('.pcard-st')).toHaveText('Unavailable');
    await expect(idleCard.locator('.pcard-foot')).toHaveText('This plugin is currently disabled.');
    await expect(idleCard.locator('button')).toHaveCount(0);
    if (shotDir) await page.screenshot({ path: path.join(shotDir, '05-desktop-en-disabled.png') });

    await page.evaluate(() => localStorage.setItem('fh_lang', 'zh-CN'));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN', { timeout: 10_000 });
    await expect(idleCard).toBeVisible({ timeout: 10_000 });
    await idleCard.scrollIntoViewIfNeeded();
    await expect(idleCard.locator('.pcard-st')).toHaveText('不可用');
    await expect(idleCard.locator('.pcard-foot')).toHaveText('该插件当前已停用。');
    if (shotDir) await page.screenshot({ path: path.join(shotDir, '06-desktop-zh-disabled.png') });
  });
});
