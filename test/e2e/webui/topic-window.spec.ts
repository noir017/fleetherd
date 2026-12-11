import { test, expect, loginViaUi } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

let gateway: GatewayHandle;
let seededIds: Record<string, string> = {};

const TOPIC_A = 'Window topic alpha';
const TOPIC_B = 'Window topic beta';

test.describe('Web UI topic in a window of its own E2E', () => {
  test.beforeAll(async () => {
    gateway = await startGateway();
    const seeded = await seedTopics(gateway, [
      { title: TOPIC_A, message: 'seed alpha message' },
      { title: TOPIC_B, message: 'seed beta message' },
    ]);
    seededIds = seeded.topics;
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test("pops a topic out into a window showing it alone, live, without touching the main window's layout", async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    const idA = seededIds[TOPIC_A]!;
    const idB = seededIds[TOPIC_B]!;

    await page.goto(`${gateway.baseUrl}/?t=${idA}`);
    await expect(page.locator(`.wb-topic-editor[data-topic-id="${idA}"] .log`)).toContainText('seed alpha message');
    const layoutBefore = await page.evaluate(() => localStorage.getItem('aa_layout'));

    await page.locator(`.wb-sidebar [data-topic="${idB}"]`).click({ button: 'right' });
    const popupPromise = context.waitForEvent('page');
    await page.locator('[data-menu-id="topics.openInNewWindow"]').click();
    const popup = await popupPromise;
    await popup.waitForURL((url) => url.searchParams.get('t') === idB && url.searchParams.get('solo') === '1');

    const edB = popup.locator(`.wb-topic-editor[data-topic-id="${idB}"]`);
    await expect(edB.locator('.log')).toContainText('seed beta message', { timeout: 10_000 });
    await expect(popup.locator('#workbench-root')).toHaveClass(/\bwb-solo\b/);
    await expect(popup.locator('.wb-sidebar')).toBeHidden();
    await expect(popup.locator('.wb-activity-bar')).toHaveCount(2);
    for (const bar of await popup.locator('.wb-activity-bar').all()) await expect(bar).toBeHidden();
    await expect(popup.locator('.wb-status-bar')).toBeHidden();
    await expect(popup.locator('.wb-group-head')).toBeHidden();
    await expect(popup.locator('.wb-topic-editor')).toHaveCount(1);
    await expect(popup).toHaveTitle(`${TOPIC_B} · fleetherd-e2e`);

    // The editor fills the window: nothing beside it or under it.
    const box = await edB.boundingBox();
    const view = popup.viewportSize();
    expect(box && view).toBeTruthy();
    expect(Math.round(box!.x)).toBe(0);
    expect(Math.round(box!.width)).toBe(view!.width);

    // At a phone's width there is no drawer either, and the topic's actions stay on its own ⋯.
    await popup.setViewportSize({ width: 430, height: 860 });
    await expect(popup.locator('#workbench-root')).toHaveAttribute('data-wb-mode', 'mobile');
    await expect(popup.locator('.wb-sidebar')).toBeHidden();
    await expect(popup.locator('.wb-topic-menu')).toBeHidden();
    await popup.locator('.wb-topic-more').click();
    await expect(popup.locator('[data-menu-id="topic.title.delete"]')).toBeVisible();
    await popup.keyboard.press('Escape');
    await popup.setViewportSize({ width: 760, height: 900 });

    const msg = 'ping from the popped-out window';
    await edB.locator('textarea.composer-input, textarea').first().fill(msg);
    await edB.locator('.wb-topic-send').click();
    await expect(edB.locator('.log')).toContainText(`echo(alpha): ${msg}`, { timeout: 15_000 });

    // Asking again brings that window forward instead of opening another or reloading it.
    await popup.evaluate(() => {
      (window as unknown as { __kept: boolean }).__kept = true;
    });
    await page.locator(`.wb-sidebar [data-topic="${idB}"]`).click({ button: 'right' });
    await page.locator('[data-menu-id="topics.openInNewWindow"]').click();
    await page.waitForTimeout(500);
    expect(context.pages()).toHaveLength(2);
    expect(await popup.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBe(true);

    await popup.close();
    expect(await page.evaluate(() => localStorage.getItem('aa_layout'))).toBe(layoutBefore);
    await page.reload();
    await expect(page.locator('.wb-sidebar')).toBeVisible();
    await expect(page.locator(`.wb-topic-editor[data-topic-id="${idA}"] .log`)).toContainText('seed alpha message');
  });
});
