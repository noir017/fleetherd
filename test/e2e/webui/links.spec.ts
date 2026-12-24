import type { Locator, Page } from '@playwright/test';
import { test, expect, loginViaUi } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

const TOPIC = 'Read the guide';
const URL_SENT = 'https://example.com/guide?a=1&b=2';

let gateway: GatewayHandle;
let topicId = '';

/** A finger held on `target`: Chromium makes the long press, its contextmenu and the lift of it itself. */
async function hold(page: Page, target: Locator, meanwhile?: () => Promise<void>): Promise<void> {
  // Its first line: the box around a link that wraps takes in the text before it.
  const box = await target.evaluate((el) => {
    const r = el.getClientRects()[0]!;
    return { x: r.x, y: r.y, width: r.width };
  });
  const cdp = await page.context().newCDPSession(page);
  const at = { x: Math.round(box.x + Math.min(40, box.width / 2)), y: Math.round(box.y + 8) };
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
  await meanwhile?.();
  await page.waitForTimeout(900);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test.describe('links in a conversation', () => {
  test.beforeAll(async () => {
    gateway = await startGateway();
    const seeded = await seedTopics(gateway, [{ title: TOPIC, message: `看 ${URL_SENT}，然后总结` }]);
    topicId = seeded.topics[TOPIC] ?? '';
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test.beforeEach(async ({ page }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  });

  test('phone: a long press on one offers to copy its address, and leaves the text beside it alone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await page.goto(`${gateway.baseUrl}/?t=${topicId}`);
    const sheet = page.locator('.fh-sheet');
    // One the person sent, and one in the reply; neither takes in the words after it.
    for (const link of [page.locator('.m.own .raw a'), page.locator('.m:not(.own) .b a')]) {
      await expect(link).toHaveText(URL_SENT);
      // A streamed edit repaints the message while the finger is down.
      await hold(page, link, () =>
        page.evaluate(() => {
          for (const m of document.querySelectorAll('.wb-topic-editor .m')) m.innerHTML = String(m.innerHTML);
        }),
      );
      await expect(sheet).toBeVisible();
      await sheet.locator('.fh-sheet-option').first().click();
      await expect(sheet).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(URL_SENT);
      await page.evaluate(() => navigator.clipboard.writeText(''));
    }
    expect(page.context().pages()).toHaveLength(1);
    await hold(page, page.locator('.m:not(.own) .t'));
    await expect(sheet).toHaveCount(0);
  });

  test('desktop: a right click on one puts Copy link at the top of the message menu', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await page.goto(`${gateway.baseUrl}/?t=${topicId}`);
    await page.locator('.m:not(.own) .b a').click({ button: 'right' });
    const first = page.locator('.wb-topic-message-menu [data-menu-id]').first();
    await expect(first).toHaveAttribute('data-menu-id', 'topic.message.copyLink');
    await first.click();
    await expect(page.locator('.wb-toast')).toBeVisible();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(URL_SENT);
  });
});
