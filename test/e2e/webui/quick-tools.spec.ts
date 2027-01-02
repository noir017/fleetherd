import fs from 'node:fs';
import path from 'node:path';
import { test, expect, loginViaUi } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

const TOPIC_TITLE = 'Project tools';
let gateway: GatewayHandle;
let topicId = '';

type Page = import('@playwright/test').Page;
const tool = (page: Page, id: string) => page.locator(`.wb-topic-editor .wb-quick-btn[data-tool-id="${id}"]`);

/** Where the tools stand against the messages and the composer: what jsdom, which lays nothing out, cannot say. */
async function boxes(page: Page) {
  return page.evaluate(() => {
    const box = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
    return { tools: box('.wb-quick-box').left, message: box('#log .m').right, composer: box('#row').right };
  });
}

test.describe("the project's tools beside the transcript", () => {
  test.beforeAll(async () => {
    gateway = await startGateway();
    fs.writeFileSync(path.join(gateway.workDir, 'README.md'), '# Sample\n');
    const seeded = await seedTopics(gateway, [{ title: TOPIC_TITLE, message: `Read on.\n${'line\n'.repeat(80)}` }]);
    topicId = seeded.topics[TOPIC_TITLE] ?? '';
  });
  test.afterAll(async () => {
    await gateway?.stop();
  });

  test('never cover the text or the composer on a desktop, with the right side closed or open', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await page.goto(`${gateway.baseUrl}/?t=${topicId}`);
    await expect(tool(page, 'changes')).toBeVisible();
    await expect(page.locator('.wb-topic-editor')).toHaveAttribute('data-quick', 'list');
    for (const width of [1600, 1440, 1280, 1100, 820, 700]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(async () => { const b = await boxes(page); return b.tools - Math.max(b.message, b.composer); }, { message: `at ${width}px` }).toBeGreaterThanOrEqual(0);
    }

    // Both side bars docked leave the editor no wider than a phone's: the tools still stand beside the text.
    await page.setViewportSize({ width: 1440, height: 900 });
    await tool(page, 'changes').click();
    await expect(page.locator('.wb-secondary .fh-changes-tool')).toBeVisible();
    await expect(page.locator('.wb-topic-editor')).toHaveAttribute('data-quick', 'inset');
    await expect.poll(async () => { const b = await boxes(page); return b.tools - Math.max(b.message, b.composer); }).toBeGreaterThanOrEqual(0);
    await tool(page, 'changes').click();
    await expect(page.locator('.wb-secondary')).toBeHidden();
  });

  test('move into a topic header menu on a phone and swap cleanly with the desktop strip', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await page.goto(`${gateway.baseUrl}/?t=${topicId}`);
    await expect(page.locator('.wb-topic-quick')).toBeHidden();
    const headerBtn = page.locator('.wb-topic-header .wb-topic-quick-btn');
    await expect(headerBtn).toBeVisible();
    await expect(page.locator('.wb-topic-header .wb-topic-secondary-btn')).toBeVisible();
    expect(await page.evaluate(() => [...document.querySelectorAll('.wb-topic-editor, :has(> .wb-topic-editor), .wb-group-body, .wb-root')]
      .filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.className))).toEqual([]);

    await headerBtn.click();
    const menu = page.locator('.wb-topic-quick-menu');
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(menuBox!.x).toBeGreaterThanOrEqual(0);
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(390);

    await menu.locator('[data-menu-id="project-files"]').click();
    const files = page.locator('.wb-secondary .fh-files-tool');
    await expect(files.locator('.fh-tree-row', { hasText: 'README.md' })).toBeVisible();
    await expect(files.locator('.fh-files-up')).toHaveCount(0);
    await expect(files.locator('.fh-files-machine')).toHaveCount(0);
    await expect(page.locator('.wb-secondary .wb-stack-tab.is-active')).toHaveCount(0);

    // Switching to desktop restores the side strip and hides the header menu button.
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(headerBtn).toBeHidden();
    await expect(tool(page, 'changes')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.wb-topic-quick')).toBeHidden();
    await expect(headerBtn).toBeVisible();
  });
});
