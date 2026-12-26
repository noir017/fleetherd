import type { Page } from '@playwright/test';
import { test, expect, loginViaUi, openRightView } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

test.describe('side bar widths', () => {
  let gateway: GatewayHandle;

  test.beforeAll(async () => {
    gateway = await startGateway();
    await seedTopics(gateway, [{ title: 'Side bar topic', message: 'a row in the list' }]);
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  const DESK = { width: 1400, height: 900 };

  const widthsOf = (page: Page): Promise<number[]> =>
    page.evaluate(() => ['.wb-sidebar', '.wb-secondary'].map((s) => document.querySelector(s)!.getBoundingClientRect().width));
  const edgeOf = async (page: Page, index: number): Promise<{ x: number; y: number }> => {
    const box = (await page.locator('.wb-splitview > .wb-sash').nth(index).boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const dragEdge = async (page: Page, index: number, dx: number): Promise<number[]> => {
    const from = await edgeOf(page, index);
    const before = await widthsOf(page);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + dx, from.y, { steps: 8 });
    await page.mouse.up();
    const after = await widthsOf(page);
    expect(Math.abs(after[index]! - before[index]!)).toBeGreaterThan(50);
    return after;
  };
  const expectWidths = async (page: Page, want: readonly number[]): Promise<void> => {
    await expect
      .poll(async () => (await widthsOf(page)).every((w, i) => Math.abs(w - want[i]!) <= 1), { message: want.join(', ') })
      .toBe(true);
  };

  test('are the same after a reload as when the edge was let go', async ({ page }) => {
    await page.setViewportSize(DESK);
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    const alone = await dragEdge(page, 0, 110);
    await page.reload();
    await expect(page.locator('.wb-sidebar .topic-item').first()).toBeVisible();
    await expectWidths(page, alone);

    // With both open the editor is left less than the 640px the window would keep for it.
    await openRightView(page, 'schedules');
    const both = await dragEdge(page, 1, -120);
    await page.reload();
    await expect(page.locator('.wb-secondary')).toBeVisible();
    await expectWidths(page, both);
  });

  test('are the default after a double-click, from a narrower one too, and after a reload', async ({ page }) => {
    await page.setViewportSize(DESK);
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await dragEdge(page, 0, -70);
    const edge = await edgeOf(page, 0);
    await page.mouse.dblclick(edge.x, edge.y);
    await expect.poll(async () => (await widthsOf(page))[0]).toBe(264);
    await page.reload();
    await expect(page.locator('.wb-sidebar .topic-item').first()).toBeVisible();
    await expect.poll(async () => (await widthsOf(page))[0]).toBe(264);
  });

  test('survive the page opened at a phone width, its drawer and all', async ({ page }) => {
    await page.setViewportSize(DESK);
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    const [wanted] = await dragEdge(page, 0, 110);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.locator('#expand-sidebar').click();
    await expect(page.locator('.wb-sidebar')).toBeVisible();
    await page.setViewportSize(DESK);
    await page.reload();
    const topics = page.locator('.wb-activity-item[data-activity-id="topics"]');
    await expect(topics).toBeVisible();
    if (!(await page.locator('.wb-sidebar').isVisible())) await topics.click();
    await expect.poll(async () => Math.abs((await widthsOf(page))[0]! - wanted!)).toBeLessThanOrEqual(1);
  });
});
