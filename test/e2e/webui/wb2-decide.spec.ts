import fs from 'node:fs';
import { test, expect, loginViaUi } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

const PLAN = 'Split the loader';
const PLAN_B = 'Move the login page';
const FAILED = 'Nightly build';
const DONE = 'Tidy the changelog';
const ASIDE = 'Rename the flags';
const PERMISSION = 'Ship the image';
const COMMAND = `docker build --platform linux/arm64 --tag registry.example.test/app:latest ${'--build-arg FLAG=value '.repeat(12)}.`;

let gateway: GatewayHandle;
let ids: Record<string, string> = {};

// The fake agent echoes what it was sent, so a message that asks for the word makes a reply that does.
test.describe('Topics waiting for a go-ahead (platforms.<id>.decide)', () => {
  test.beforeAll(async () => {
    gateway = await startGateway({ title: 'fleetherd-decide-e2e', decide: ['ship it', 'as recommended'], permissions: 'ask' });
    const seeded = await seedTopics(gateway, [
      { title: DONE, message: 'done' },
      { title: FAILED, message: 'fail', mode: 'prompt-error' },
      { title: PLAN_B, message: 'Two pages move. Say "ship it" and I start.' },
      { title: PLAN, message: 'Three files change, nothing else. Say "ship it" and I start.' },
    ]);
    ids = seeded.topics;
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test('sorts them first, goes ahead on one tap, and moves on to the next', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, `${gateway.baseUrl}/?t=${ids[PLAN]}`, gateway.secret);
    const groups = page.locator('.wb-sidebar .wb-topics-grp');
    await expect(groups.nth(0)).toHaveText('Needs your decision 2');
    await expect(groups.nth(1)).toHaveText('Failed 1');
    await expect(groups.nth(2)).toHaveText('Finished, to read 1');
    const row = page.locator(`.wb-sidebar .wb-topic-row[data-topic="${ids[PLAN]}"]`);
    await expect(row.locator('.topic-sub')).toContainText('Three files change, nothing else.');
    await expect(page.locator('[data-activity-id="topics"] .wb-badge')).toHaveText('3');
    await expect(page).toHaveTitle(/^\(3\) /);

    // Reading it changes nothing: only an answer does.
    const card = page.locator('#log .decide-card .ask');
    await expect(card).toBeVisible();
    await page.waitForTimeout(2500);
    await expect(groups.first()).toHaveText('Needs your decision 2');
    await expect(card.locator('.ask-o')).toHaveText(['ship it', 'as recommended', 'Not now']);

    await card.locator('[data-decide="0"]').dblclick();
    await expect(card).toHaveCount(0);
    await expect(page.locator('#log .m.own').last()).toContainText('ship it');
    await expect(page.locator('#log .m:not(.own)').last()).toContainText('echo(alpha): ship it');
    const prompts = fs.readFileSync(gateway.promptLogFile, 'utf8').trim().split('\n');
    expect(prompts.filter((line) => (JSON.parse(line) as { prompt: string }).prompt === 'ship it')).toHaveLength(1);
    await expect(groups.first()).toHaveText('Needs your decision 1');

    const next = page.locator('#log .decide-card .ask-next');
    await next.click();
    await expect(page).toHaveURL(new RegExp(`t=${ids[PLAN_B]}`));
    await expect(card).toBeVisible();
    await next.click();
    await expect(page).toHaveURL(new RegExp(`t=${ids[FAILED]}`));
  });

  test('puts one aside without a turn, on a phone, and says so in the menu button', async ({ page }) => {
    const seeded = await seedTopics(gateway, [{ title: ASIDE, message: 'One more idea. Say "ship it" and I start.' }]);
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, `${gateway.baseUrl}/?t=${seeded.topics[ASIDE]}`, gateway.secret);
    const card = page.locator('#log .decide-card .ask');
    await expect(card).toBeVisible();
    const badge = page.locator('.wb-topic-menu .wb-badge');
    const waiting = Number(await badge.textContent());
    expect(waiting).toBeGreaterThan(1);
    const own = await page.locator('#log .m.own').count();
    await card.locator('[data-decide-not-now]').click();
    await expect(card).toHaveCount(0);
    await expect(badge).toHaveText(String(waiting - 1));
    await page.reload();
    await expect(page.locator('#log .m').first()).toBeVisible();
    await expect(card).toHaveCount(0);
    expect(await page.locator('#log .m.own').count()).toBe(own);
  });

  test('shows a permission request whole, and never as something one tap from elsewhere allows', async ({ page }) => {
    const seeded = await seedTopics(gateway, [{ title: PERMISSION, message: COMMAND, mode: 'permission' }]);
    const id = seeded.topics[PERMISSION]!;
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, `${gateway.baseUrl}/?t=${id}`, gateway.secret);
    const card = page.locator('#log .ask.perm');
    await expect(card).toBeVisible();
    await expect(page.locator('#log .decide-card .ask')).toHaveCount(0);
    const pre = card.locator('.ask-q pre');
    expect(await pre.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(card.locator('.ask-o.allow')).toHaveText(['Allow']);
    await card.locator('.ask-o', { hasText: 'Reject' }).click();
    await expect(page.locator('#log .m').last()).toContainText('permission: no');
  });
});
