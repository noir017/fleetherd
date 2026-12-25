import fs from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

// The browser drops the cookie a week after the page was loaded; the event stream it opened before
// that stays up, so the first the page hears of it is a request answered 401.
const TOPIC = 'Sign-in topic';
const OTHER = 'Other topic';

let gateway: GatewayHandle;
let topicId = '';
let otherId = '';

const gate = (page: Page) => page.locator('#gate');
const workbench = (page: Page) => page.locator('#workbench-root');
const input = (page: Page) => page.locator('.wb-topic-editor:visible #input');
const activity = (page: Page, id: string) => page.locator(`.wb-activity-item[data-activity-id="${id}"]`);
const row = (page: Page, id: string) => page.locator(`#topics .topic-item[data-topic="${id}"]`);
const expire = (page: Page) => page.context().clearCookies();

async function gateIsUp(page: Page): Promise<void> {
  await expect(gate(page)).toBeVisible();
  await expect(workbench(page)).toBeHidden();
}

async function signIn(page: Page): Promise<void> {
  await page.locator('#secret').fill(gateway.secret);
  await page.locator('#gate button[type="submit"]').click();
  await expect(workbench(page)).toBeVisible();
  await expect(gate(page)).toBeHidden();
}

/** How often the gate came up, whoever put it there. */
async function countGates(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const w = window as unknown as { __gates: number };
    const el = document.getElementById('gate')!;
    w.__gates = 0;
    let up = !el.hidden;
    new MutationObserver(() => {
      if (!el.hidden && !up) w.__gates += 1;
      up = !el.hidden;
    }).observe(el, { attributes: true });
  });
  return () => page.evaluate(() => (window as unknown as { __gates: number }).__gates);
}

async function starFromMenu(page: Page, id: string): Promise<void> {
  await row(page, id).hover();
  await row(page, id).locator('.topic-more').click();
  await page.locator('[role="menuitem"]', { hasText: /^\s*Star\s*$/ }).click();
}

test.describe('a sign-in that ran out under an open page', () => {
  test.describe.configure({ timeout: 90_000 });
  test.beforeAll(async () => {
    gateway = await startGateway();
    const seeded = await seedTopics(gateway, [
      { title: OTHER, message: 'Look at the sample.' },
      { title: TOPIC, message: 'Look at the README.' },
    ]);
    topicId = seeded.topics[TOPIC] ?? '';
    otherId = seeded.topics[OTHER] ?? '';
    await fetch(`${gateway.baseUrl}/api/skills/op`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: seeded.cookie },
      body: JSON.stringify({ action: 'create', name: 'sample-skill', description: 'A sample', body: '# Sample\n' }),
    });
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    // A second or so in, the page opens its stream again to follow the other topics too. Without the
    // cookie that alone brings the gate up, so it has to be over before a test takes the cookie away.
    const settled = page.waitForResponse((r) => /\/api\/events\?.*\bt=.*&t=/.test(r.url()) && r.ok());
    await loginViaUi(page, `${gateway.baseUrl}/?t=${topicId}`, gateway.secret);
    await settled;
    await expect(row(page, topicId)).toBeVisible();
  });

  test('a message: the gate, a wrong token said there, then Retry delivers it once', async ({ page }) => {
    const gates = await countGates(page);
    await expire(page);
    await input(page).fill('sent after the week was over');
    await input(page).press('Enter');
    await gateIsUp(page);

    await page.locator('#secret').fill('not the token');
    await page.locator('#gate button[type="submit"]').click();
    await expect(page.locator('#err')).not.toBeEmpty();
    await expect(gate(page)).toBeVisible();

    await signIn(page);
    expect(new URL(page.url()).searchParams.get('t')).toBe(topicId);
    const failed = page.locator('.m.failed', { hasText: 'sent after the week was over' });
    await expect(failed).toBeVisible();
    await failed.locator('[data-retry]').click();
    await expect(failed).toHaveCount(0);
    const asked = (): number =>
      fs.readFileSync(gateway.promptLogFile, 'utf8').split('\n').filter((l) => l.includes('sent after the week was over')).length;
    await expect.poll(asked).toBe(1);
    expect(await gates()).toBe(1);
  });

  test('a star, with a dialog opened over the page before the answer came', async ({ page }) => {
    const palette = page.locator('.fh-qp-backdrop');
    await page.keyboard.press('ControlOrMeta+Shift+P');
    await expect(palette).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    await page.route('**/api/topics/star', async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });

    await expire(page);
    await starFromMenu(page, otherId);
    await page.keyboard.press('ControlOrMeta+Shift+P');
    await page.keyboard.type('close');
    await gateIsUp(page);
    await expect(palette).toBeHidden();
    await signIn(page);
    // Hidden, not closed: what was typed in it is there.
    await expect(palette.locator('input')).toHaveValue(/close/);
    await palette.locator('input').press('Escape');
    await expect(palette).toHaveCount(0);
    await starFromMenu(page, otherId);
    await expect(row(page, otherId)).toHaveClass(/\bstarred\b/);
  });

  test('saving a skill: what is typed there, in a file and in the message box is still there', async ({ page }) => {
    const code = (editor: string) => page.locator(`${editor}:visible .cm-content`);
    await input(page).fill('half a message');
    await activity(page, 'files').click();
    await page.locator('.fh-files-tree-wrap .fh-tree-row').filter({ has: page.getByText('README.md', { exact: true }) }).click();
    await code('.fh-file-editor').click();
    await page.keyboard.type('unsaved in the file ');
    await activity(page, 'skills').click();
    await page.locator('[data-list-id="sample-skill"]').click();
    await code('.fh-skill-editor').click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('unsaved in the skill');

    await expire(page);
    await page.locator('.fh-skill-save-btn:visible').click();
    await gateIsUp(page);
    await signIn(page);

    await expect(code('.fh-skill-editor')).toContainText('unsaved in the skill');
    await page.locator('.fh-skill-save-btn:visible').click();
    await expect(page.locator('.wb-tab.is-active')).toHaveText(/sample-skill\s*$/);
    await page.locator('.wb-tab', { hasText: 'README.md' }).click();
    await expect(code('.fh-file-editor')).toContainText('unsaved in the file');
    await page.locator('.wb-tab', { hasText: TOPIC }).click();
    await expect(input(page)).toHaveValue('half a message');
  });

  test('a file uploaded, and an instruction file opened', async ({ page }) => {
    // Gone between the listing before an upload and the upload itself, so the upload is what is refused.
    await page.route('**/api/files/upload?*', async (route) => {
      await expire(page);
      await route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"not signed in"}' });
    });
    await activity(page, 'files').click();
    const chooser = page.waitForEvent('filechooser');
    await page.locator('.fh-files-tree-wrap .fh-tree-row', { hasText: 'src' }).click({ button: 'right' });
    await page.locator('.fh-menu:visible [data-menu-id="upload"]').click();
    await (await chooser).setFiles({ name: 'sent.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
    await gateIsUp(page);
    await signIn(page);

    await activity(page, 'settings').click();
    await expect(page.locator('.wb-set-catalog [role="option"]').first()).toBeVisible();
    await expire(page);
    await page.locator('.wb-set-catalog [role="option"]', { hasText: 'Instruction files' }).click();
    await gateIsUp(page);
    await signIn(page);
  });

  test('settings opened for the first time, when their code is still to be downloaded', async ({ page }) => {
    await expire(page);
    await activity(page, 'settings').click();
    await gateIsUp(page);
    await signIn(page);
    await expect(page.locator('.wb-set-catalog [role="option"]').first()).toBeVisible();
  });
});
