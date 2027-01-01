import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';

import { expect, loginViaUi, test } from './fixtures.js';
import { buildIsolatedEnv, startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

interface Kept {
  kind: string;
  op?: string;
  name?: string;
  area?: string;
  topic?: string;
  device: string;
  ok?: boolean;
  ms?: number;
  first?: number;
  n?: number;
}

/** In everything typed, searched, opened and answered below, and so never to be found in the records. */
const SECRET = 'zebra';
let gateway: GatewayHandle;
let ids: Record<string, string> = {};

const usageDir = (): string => path.join(path.dirname(gateway.configPath), 'usage');
const raw = (): string =>
  fs.existsSync(usageDir()) ? fs.readdirSync(usageDir()).map((n) => fs.readFileSync(path.join(usageDir(), n), 'utf8')).join('') : '';
const kept = (device: string): Kept[] =>
  raw().split('\n').filter((l) => l.startsWith('{"t"') || l.includes('"device"')).map((l) => JSON.parse(l) as Kept).filter((e) => e.device === device);

/** Leaving the page is what sends the last batch. */
async function leave(page: Page, device: string): Promise<Kept[]> {
  const loads = (): number => kept(device).filter((e) => e.op === 'hide').length;
  const before = loads();
  await page.goto('about:blank');
  await expect.poll(loads).toBeGreaterThan(before);
  return kept(device);
}

// The second reads what the first left.
test.describe.configure({ mode: 'serial', timeout: 60_000 });

test.describe('Web UI usage records', () => {
  test.beforeAll(async () => {
    gateway = await startGateway({ usage: true });
    fs.writeFileSync(path.join(gateway.workDir, `${SECRET}.txt`), SECRET);
    ids = (await seedTopics(gateway, [{ title: `${SECRET} one`, message: SECRET }, { title: 'Plain two', message: SECRET }])).topics;
  });
  test.afterAll(async () => gateway?.stop());

  test('keeps what was done on a desktop, once each, and none of its content', async ({ page }) => {
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    // Signing in is not a load worth timing; coming back signed in is.
    await page.goto(`${gateway.baseUrl}/?t=${ids[`${SECRET} one`]}`);
    await expect(page.locator('#input')).toBeVisible();
    const row = (title: string) => page.locator(`#topics [data-topic="${ids[title]}"]`).first();
    await row('Plain two').click();
    await expect(page.locator('#log')).toContainText(SECRET);
    await row(`${SECRET} one`).click();
    await page.locator('#input').fill(`${SECRET} typed`);
    await page.locator('#composer button[type="submit"]').click();
    await expect(page.locator('#log')).toContainText(`echo(alpha): ${SECRET} typed`);
    await page.locator('.wb-sidebar input.fh-fb-q').first().fill(SECRET);
    await page.waitForTimeout(1200);
    await row(`${SECRET} one`).click();
    await page.locator('.wb-activity-item[data-activity-id="files"]').click();
    await page.locator('.fh-files-search-input').first().fill(SECRET);
    await page.keyboard.press('Enter');
    await page.locator('.fh-files-hit-row').first().click();
    const history = page.locator('.wb-activity-bar [data-activity-id="history"]').first();
    const at = (await history.boundingBox())!;
    await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2, { clickCount: 4 });
    await page.keyboard.press('Escape');

    const all = await leave(page, 'desktop');
    const of = (kind: string, name?: string): Kept[] => all.filter((e) => e.kind === kind && (!name || e.name?.includes(name)));
    expect(of('click', 'send').filter((e) => e.area === 'editor')).toHaveLength(1);
    expect(of('click', 'activity-id:history')).toHaveLength(4);
    expect(of('click', 'files-hit')).toHaveLength(1);
    expect(of('send')).toMatchObject([{ ok: true, topic: ids[`${SECRET} one`] }]);
    expect(of('switch').filter((e) => e.ok).map((e) => e.topic)).toEqual(expect.arrayContaining([ids['Plain two'], ids[`${SECRET} one`]]));
    for (const e of of('switch').filter((s) => s.ok)) expect(e.first!).toBeLessThanOrEqual(e.ms!);
    expect(of('search', 'topics')).toMatchObject([{ n: 1 }]);
    expect(of('pick', 'topics')).toMatchObject([{ n: 1 }]);
    expect(of('search', 'files')).toMatchObject([{ n: 1 }]);
    expect(of('pick', 'files')).toMatchObject([{ n: 1 }]);
    expect(all.filter((e) => e.op === 'load')).toHaveLength(1);
    expect(of('view', 'files').map((e) => e.op)).toContain('open');
    expect(raw()).not.toContain(SECRET);
  });

  test('keeps what was done on a phone, and the command tells both apart', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await page.goto(`${gateway.baseUrl}/?t=${ids['Plain two']}`);
    await expect(page.locator('#log')).toContainText(SECRET);
    await page.locator('#expand-sidebar').click();
    await page.locator(`#topics [data-topic="${ids[`${SECRET} one`]}"]`).first().click();
    await expect(page.locator('#log')).toContainText(`${SECRET} typed`);
    // The text may be this browser's own copy; a switch left before the gateway answered is not timed.
    await page.waitForTimeout(3000);
    const all = await leave(page, 'phone');
    expect(all.filter((e) => e.kind === 'click' && e.name?.endsWith(':topic'))).toHaveLength(1);
    expect(all.filter((e) => e.kind === 'switch')).toMatchObject([{ ok: true, topic: ids[`${SECRET} one`] }]);
    expect(raw()).not.toContain(SECRET);

    const report = execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'usage', '--days', '1'], {
      cwd: path.resolve(import.meta.dirname, '../../..'),
      env: buildIsolatedEnv(gateway.homeDir, gateway.configPath),
      encoding: 'utf8',
    });
    expect(report).toMatch(/Pressed again and again\n {2}1× activity-bar › wb-activity-item:activity-id:history/);
    expect(report).toMatch(/Switch topic: up to date, desktop/);
    expect(report).toMatch(/, phone$/m);
  });
});
