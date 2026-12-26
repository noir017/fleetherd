import type { Page } from '@playwright/test';
import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

const TOPIC_TITLE = 'Topic to delete';
const WHITE = 'rgb(255, 255, 255)';
const NONE = 'rgba(0, 0, 0, 0)';
const THEMES = [
  { theme: 'dark', red: 'rgb(241, 76, 76)', grey: 'rgb(49, 49, 49)' },
  { theme: 'light', red: 'rgb(229, 20, 0)', grey: 'rgb(229, 229, 229)' },
];

const setTheme = (page: Page, theme: string) => page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);

test.describe('A dialog that asks before something is lost', () => {
  let gateway: GatewayHandle;
  let topicId = '';

  test.beforeAll(async () => {
    gateway = await startGateway();
    topicId = (await seedTopics(gateway, [{ title: TOPIC_TITLE, message: 'hello' }])).topics[TOPIC_TITLE]!;
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test('has a red button beside a grey Cancel, and red text on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    const row = page.locator(`.wb-sidebar .wb-topic-row[data-topic="${topicId}"]`);
    await row.hover();
    await row.locator('[data-rm]').click({ force: true });
    await page.locator('.wb-topic-row-menu:not([hidden]) [data-menu-id="topics.delete"]').click();

    const cancel = page.locator('.fh-dialog-foot [data-dialog-action="cancel"]');
    const danger = page.locator('.fh-dialog-foot [data-dialog-action="confirm"]');
    const looks = async (background: string, text: string): Promise<void> => {
      await expect(danger).toHaveCSS('background-color', background);
      await expect(danger).toHaveCSS('color', text);
    };

    for (const { theme, red, grey } of THEMES) {
      await setTheme(page, theme);
      await page.mouse.move(0, 0);
      await looks(red, WHITE);
      await expect(cancel).toHaveCSS('background-color', grey);
      await danger.hover();
      await looks(red, WHITE);
      await page.mouse.move(0, 0);
      await page.keyboard.press('Shift+Tab');
      await expect(cancel).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(danger).toBeFocused();
      await expect(danger).toHaveCSS('outline-style', 'solid');
      await looks(red, WHITE);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    for (const { theme, red } of THEMES) {
      await setTheme(page, theme);
      await page.mouse.move(0, 0);
      await looks(NONE, red);
      await danger.hover();
      await looks(NONE, red);
    }
  });
});
