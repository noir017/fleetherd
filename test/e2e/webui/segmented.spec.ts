import type { Locator, Page } from '@playwright/test';
import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, startIteratePage } from './harness.js';

const THEMES = [
  { theme: 'dark', accent: 'rgb(214, 214, 214)', onAccent: 'rgb(20, 20, 20)', grey: 'rgb(43, 43, 43)', dim: 'rgb(157, 157, 157)', bright: 'rgb(231, 231, 231)' },
  { theme: 'light', accent: 'rgb(58, 58, 58)', onAccent: 'rgb(255, 255, 255)', grey: 'rgb(230, 230, 227)', dim: 'rgb(113, 113, 113)', bright: 'rgb(31, 31, 31)' },
];

const setTheme = (page: Page, theme: string) => page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);

const looks = async (cell: Locator, background: string, text: string): Promise<void> => {
  await expect(cell).toHaveCSS('background-color', background);
  await expect(cell).toHaveCSS('color', text);
};

const isUnderPointer = (cell: Locator) => cell.evaluate((el) => el.matches(':hover'));

/** Colours read before the pointer has arrived are those at rest, and would pass whatever hovering does. */
const hover = (cell: Locator) =>
  expect(async () => {
    await cell.hover();
    expect(await isUnderPointer(cell)).toBe(true);
  }).toPass({ timeout: 10_000 });

test.describe('The chosen cell of a segmented control', () => {
  test.describe.configure({ timeout: 60_000 });

  test('keeps its colours under the pointer, and the others still light up', async ({ page }) => {
    const gateway = await startGateway();
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await loginViaUi(page, gateway.baseUrl, gateway.secret);
      const activity = (id: string) => page.locator(`.wb-activity-item[data-activity-id="${id}"]`);
      const section = page.locator('.wb-set-catalog [role="option"]');

      const holds = async (control: Locator, chosen: string, nav = false): Promise<void> => {
        const on = control.locator(`button[${chosen}="true"]`);
        const off = control.locator(`button[${chosen}="false"]`).first();
        for (const { theme, accent, onAccent, grey, dim, bright } of THEMES) {
          const own = nav ? ([grey, bright] as const) : ([accent, onAccent] as const);
          await setTheme(page, theme);
          await page.mouse.move(0, 0);
          await looks(on, ...own);
          await expect(off).toHaveCSS('color', dim);
          await hover(on);
          await looks(on, ...own);
          await hover(off);
          await expect(off).toHaveCSS('color', bright);
        }
      };

      await activity('settings').click();
      await section.last().click();
      await holds(page.locator('.fh-device-prefs .fh-seg--value').first(), 'aria-checked');
      await section.first().click();
      await holds(page.locator('.wb-set-gateway .set-seg').first(), 'aria-checked');
      await activity('skills').click();
      await holds(page.locator('.fh-skills-view .fh-seg--nav'), 'aria-selected', true);

      // No page draws this one at the moment; its rules are kept with the others'.
      await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div class="skill-seg" style="position:fixed;top:40%;left:40%;z-index:9999"><button aria-pressed="true">One</button><button aria-pressed="false">Two</button></div>'));
      await holds(page.locator('.skill-seg'), 'aria-pressed');
    } finally {
      await gateway.stop();
    }
  });

  test('keeps its contrast on a phone after the tap that chose it', async ({ browser }) => {
    const web = await startIteratePage();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      await loginViaUi(page, `${web.baseUrl}/?t=${web.topics.main}`, web.secret);
      await page.locator('.wb-topic-iterate .it-main').click();
      await page.locator('.it-editor [data-tab-id="settings"]').click();
      await page.locator('[data-group-item="worker"]').click();
      await page.locator('#it-abc123-worker').click();
      await page.locator('.it-set [data-agent="beta"]').click();
      for (const [i, { theme, accent, onAccent }] of THEMES.entries()) {
        await setTheme(page, theme);
        const cell = page.locator(`[data-it-effort] [data-seg-value="${['low', 'high'][i]}"]`);
        await expect(async () => {
          await cell.tap();
          await expect(cell).toHaveAttribute('aria-checked', 'true');
          // The pointer stays where the finger was; retry the tap if a layout shift dropped :hover.
          expect(await isUnderPointer(cell)).toBe(true);
        }).toPass({ timeout: 10_000 });
        await looks(cell, accent, onAccent);
      }
    } finally {
      await context.close();
      await web.stop();
    }
  });
});
