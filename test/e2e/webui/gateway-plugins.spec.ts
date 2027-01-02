import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';

const SECRET_ENV_NAME = 'E2E_GWP_DEMO_SECRET';
const SECRET_REAL_VALUE = 'e2e-real-secret-do-not-leak-999';
const XSS_IMG = '<img src=x onerror="window.__gwpXss=1">';
const XSS_SCRIPT = '<script>window.__gwpXss=2</script>';

function createLiveGatewayPlugin(opts: {
  root: string;
  dirName: string;
  id: string;
  recordFile: string;
}): string {
  const dir = path.join(opts.root, opts.dirName);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id: opts.id,
    name: `Demo Monitor ${XSS_IMG}`,
    version: '1.4.2',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: { required: [], optional: ['events.optional'] },
    contributes: {
      settings: [
        {
          key: 'label',
          title: 'Target label',
          description: `Label ${XSS_SCRIPT}`,
          type: 'string',
          default: 'alpha',
        },
        {
          key: 'interval.sec',
          title: 'Poll interval',
          type: 'integer',
          default: 30,
          min: 5,
          max: 300,
        },
        {
          key: 'verbose',
          title: 'Verbose logs',
          type: 'boolean',
          default: false,
        },
        {
          key: 'api.token',
          title: 'API Token',
          description: 'Provide via .env variable name',
          group: 'Auth',
          type: 'string',
          secret: true,
        },
      ],
    },
  };
  fs.writeFileSync(path.join(dir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(
    path.join(dir, 'index.mjs'),
    `
import fs from 'node:fs';
import readline from 'node:readline';
const ID = ${JSON.stringify(opts.id)};
const RECORD_FILE = ${JSON.stringify(opts.recordFile)};
process.stderr.write('boot ok ' + ${JSON.stringify(XSS_IMG)} + ' https://evil.example/link\\n');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        apiVersion: 1,
        pluginId: ID,
        pluginVersion: '1.4.2',
        capabilities: { required: [], optional: ['events.optional'] },
      },
    });
    return;
  }
  if (msg.method === 'protocol.ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'settings.changed') {
    fs.appendFileSync(RECORD_FILE, JSON.stringify(msg.params) + '\\n');
    process.stderr.write('applied settings revision\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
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

function createRejectedGatewayPlugin(root: string, dirName: string): string {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  // Intentionally invalid apiVersion so supervisor marks it rejected with needsAttention=true.
  fs.writeFileSync(
    path.join(dir, 'fleetherd-gateway-plugin.json'),
    JSON.stringify(
      {
        id: 'bad-rejected',
        name: 'Rejected Plugin',
        version: '0.1.0',
        apiVersion: 999,
        entry: { runtime: 'node', path: 'index.mjs' },
        capabilities: { required: [], optional: [] },
      },
      null,
      2
    )
  );
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'process.exit(0);\n');
  return dir;
}

test.describe('Gateway Plugins management page (none configured)', () => {
  let gateway: GatewayHandle;

  test.beforeAll(async () => {
    gateway = await startGateway();
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test('hides the left sidebar entry completely when no gateway plugins are configured', async ({ page }) => {
    const listPromise = page.waitForResponse((res) => res.url().endsWith('/api/gateway-plugins'));
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await expect(page.locator('.wb-activity-item[data-activity-id="topics"]').first()).toBeVisible({ timeout: 15_000 });
    const listRes = await listPromise;
    expect(listRes.status()).toBe(200);
    await page.waitForTimeout(300);
    await expect(page.locator('.wb-activity-item[data-activity-id="gateway-plugins"]')).toHaveCount(0);
  });
});

test.describe('Gateway Plugins management page (configured plugins)', () => {
  let tmpRoot = '';
  let recordFile = '';
  let gateway: GatewayHandle;

  test.beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-e2e-gwp-'));
    recordFile = path.join(tmpRoot, 'settings-events.jsonl');
    const liveDir = createLiveGatewayPlugin({
      root: tmpRoot,
      dirName: 'demo-monitor',
      id: 'demo-monitor',
      recordFile,
    });
    const rejectedDir = createRejectedGatewayPlugin(tmpRoot, 'bad-rejected');
    gateway = await startGateway({
      gatewayPlugins: [
        { path: liveDir, enabled: true },
        { path: rejectedDir, enabled: true },
      ],
      extraEnv: {
        [SECRET_ENV_NAME]: SECRET_REAL_VALUE,
      },
    });
  });

  test.afterAll(async () => {
    await gateway?.stop();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('badge, settings save/reload/secret safety, logs, XSS safety, theme/locale/mobile', async ({ page }) => {
    const pageErrors: string[] = [];
    const apiBodies: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', async (res) => {
      if (res.url().includes('/api/gateway-plugins')) {
        try {
          apiBodies.push(await res.text());
        } catch {
          // ignore
        }
      }
    });

    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    // 1. Attention badge is visible on the left activity bar BEFORE opening the page.
    const actBtn = page.locator('.wb-activity-item[data-activity-id="gateway-plugins"]').first();
    await expect(actBtn).toBeVisible({ timeout: 15_000 });
    await expect(actBtn.locator('svg.ic')).toHaveCount(1);
    await expect(actBtn.locator('.wb-badge')).toHaveText('1');

    // 2. Open Gateway Plugins view.
    await actBtn.click();
    const view = page.locator('.fh-gwp-view');
    await expect(view).toBeVisible();

    // Both plugins appear in the sidebar list.
    const liveRow = view.locator('[data-gwp-id="demo-monitor"]');
    const rejectedRow = view.locator('[data-gwp-id="bad-rejected"]');
    await expect(liveRow).toBeVisible();
    await expect(rejectedRow).toBeVisible();

    // 3. Select the live plugin and verify header, grouped settings, logs, and no forbidden controls.
    await liveRow.click();
    const editor = page.locator('.fh-gwp-editor').filter({ hasText: 'demo-monitor' });
    await expect(editor).toBeVisible();
    const devInfo = editor.locator('[data-gwp-section="dev-info"]');
    await devInfo.locator('> summary').click();
    await expect(devInfo).toContainText('Version 1.4.2');
    await expect(devInfo.locator('.fh-gwp-config-note')).toContainText('config.yaml');
    await expect(editor.locator('.fh-gwp-group')).toHaveCount(2);

    // XSS payloads in manifest and logs are escaped as literal text; no script execution or injected tags.
    await expect(editor).toContainText(XSS_IMG);
    await expect(editor).toContainText(XSS_SCRIPT);
    const logsSection = editor.locator('[data-gwp-section="logs"]');
    await logsSection.locator('> summary').click();
    await expect(logsSection).toContainText('boot ok');
    await expect(logsSection).toContainText('https://evil.example/link');
    expect(await editor.locator('img, script, a').count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __gwpXss?: unknown }).__gwpXss)).toBeUndefined();

    // No install / enable / disable / restart buttons: only config.yaml enables a plugin.
    const btnTexts = await editor.locator('button').allTextContents();
    for (const txt of btnTexts) {
      expect(txt.toLowerCase()).not.toMatch(/\b(install|enable|disable|restart)\b/);
    }

    // 4. Edit settings (string, integer, secret env var name) and save.
    await editor.locator('[data-gwp-row-toggle="label"]').click();
    await editor.locator('[data-gwp-row-toggle="api.token"]').click();
    const labelInput = editor.locator('[data-setting-key="label"] input');
    const intervalInput = editor.locator('[data-setting-key="interval.sec"] input');
    const secretInput = editor.locator('[data-setting-key="api.token"] input');

    await labelInput.fill('beta-live');
    await intervalInput.fill('45');
    await secretInput.fill(SECRET_ENV_NAME);

    const saveBtn = editor.locator('[data-gwp-save]');
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(editor.locator('[data-gwp-section="settings"] .fh-gwp-banner')).toBeVisible({ timeout: 10_000 });

    // Real plugin process received settings.changed.
    await expect
      .poll(() => (fs.existsSync(recordFile) ? fs.readFileSync(recordFile, 'utf8') : ''), { timeout: 10_000 })
      .toContain('"label":"beta-live"');

    // Secret real value NEVER appears in DOM or API responses.
    expect(await page.content()).not.toContain(SECRET_REAL_VALUE);
    for (const body of apiBodies) {
      expect(body).not.toContain(SECRET_REAL_VALUE);
    }

    // 5. Reload page and verify saved settings persisted.
    await page.reload();
    await expect(actBtn).toBeVisible({ timeout: 15_000 });
    if (!(await view.isVisible())) {
      await actBtn.click();
    }
    await expect(view.locator('[data-gwp-id="demo-monitor"]')).toBeVisible();
    await view.locator('[data-gwp-id="demo-monitor"]').click();
    await editor.locator('[data-gwp-row-toggle="label"]').click();
    await editor.locator('[data-gwp-row-toggle="api.token"]').click();
    await expect(editor.locator('[data-setting-key="label"] input')).toHaveValue('beta-live');
    await expect(editor.locator('[data-setting-key="interval.sec"] input')).toHaveValue('45');
    await expect(editor.locator('[data-setting-key="api.token"] input')).toHaveValue(SECRET_ENV_NAME);

    // 6. Inspect rejected plugin (shows reason + recovery hint).
    await view.locator('[data-gwp-id="bad-rejected"]').click();
    const activeEditor = page.locator('.fh-gwp-editor').filter({ hasText: 'bad-rejected' });
    await expect(activeEditor).toBeVisible();
    await expect(activeEditor.locator('[data-gwp-reason-banner]')).toBeVisible();

    // 7. Light & dark themes render cleanly without page errors.
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await expect(activeEditor).toBeVisible();
    }

    // 8. Mobile viewport: no horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(hasOverflow).toBe(false);

    expect(pageErrors).toEqual([]);
  });
});
