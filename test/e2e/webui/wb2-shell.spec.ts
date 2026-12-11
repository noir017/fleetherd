import { test, expect, loginViaUi, openRightView } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

let gateway: GatewayHandle;

test.describe('Web UI wb2-shell desktop and tablet alignment', () => {
  test.beforeAll(async () => {
    gateway = await startGateway({ title: 'fleetherd' });
    await seedTopics(gateway, [
      { title: 'Refactor webui panels', message: 'Check shell alignment' },
      { title: 'Deploy notes for 3.38', message: 'Draft release checklist', starred: true },
    ]);
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test('desktop shell dimensions, permanent 38px tab bar, sidebar decoupling, and status bar items', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    await expect(page.locator('#workbench-root')).toHaveAttribute('data-wb-mode', 'desktop');
    await expect(page.locator('.wb-activity-item[data-activity-id="topics"]')).toHaveClass(/\bis-active\b/);

    // The right side starts closed; its toggle ends the tab strip at the window's top-right corner, and
    // one click opens the bar and the side bar together, the toggle moving atop the bar, above Changes.
    await expect(page.locator('.wb-activity-bar--secondary')).toBeHidden();
    const boxOf = async (selector: string): Promise<Record<string, number>> =>
      page.evaluate((sel) => {
        const r = document.querySelector(sel)!.getBoundingClientRect();
        // `|| 0` folds a sub-pixel -0 into 0, which toEqual tells apart.
        return { gap: Math.round(window.innerWidth - r.right) || 0, top: Math.round(r.top) || 0, w: Math.round(r.width), h: Math.round(r.height) };
      }, selector);
    const cornerToggle = page.locator('.wb-group-head .wb-group-bar-toggle');
    const railToggle = page.locator('.wb-activity-bar--secondary .wb-activity-bar-toggle');
    await expect(cornerToggle).toHaveAttribute('aria-pressed', 'false');
    expect(await boxOf('.wb-group-head .wb-group-bar-toggle')).toEqual({ gap: 0, top: 0, w: 38, h: 38 });
    await cornerToggle.click();
    await expect(page.locator('.wb-activity-bar--secondary')).toBeVisible();
    await expect(page.locator('.wb-secondary')).toBeVisible();
    await expect(cornerToggle).toHaveCount(0);
    await expect(railToggle).toHaveAttribute('aria-pressed', 'true');
    expect(await boxOf('.wb-activity-bar--secondary .wb-activity-bar-toggle')).toEqual({ gap: 11, top: 8, w: 30, h: 30 });
    await expect(page.locator('.wb-activity-bar--secondary > :nth-child(2)')).toHaveAttribute('data-activity-id', 'changes');

    const metrics = await page.evaluate(() => ({
      railW: Math.round(document.querySelector('.wb-activity-bar')!.getBoundingClientRect().width),
      rightRailW: Math.round(document.querySelector('.wb-activity-bar--secondary')!.getBoundingClientRect().width),
      // The right bar mirrors the left: flush with the window's edge, its first item level with the left's.
      rightRailGap: Math.round(
        window.innerWidth - document.querySelector('.wb-activity-bar--secondary')!.getBoundingClientRect().right,
      ),
      firstItemTopDelta: Math.round(
        document.querySelector('.wb-activity-bar--secondary .wb-activity-item')!.getBoundingClientRect().top -
          document.querySelector('.wb-activity-bar .wb-activity-item')!.getBoundingClientRect().top,
      ),
      sidebarHeadH: Math.round(document.querySelector('.wb-sidebar-head')!.getBoundingClientRect().height),
      tabBarH: Math.round(document.querySelector('.wb-group-head.wb-tab-bar')!.getBoundingClientRect().height),
      statusBarH: Math.round(document.querySelector('.wb-status-bar')!.getBoundingClientRect().height),
    }));
    expect(metrics).toEqual({
      railW: 52,
      rightRailW: 52,
      rightRailGap: 0,
      firstItemTopDelta: 0,
      sidebarHeadH: 48,
      tabBarH: 38,
      statusBarH: 26,
    });
    // The tab strip names the topic; the editor's own title row would repeat it.
    await expect(page.locator('.wb-topic-header')).toBeHidden();

    // A second click closes both, and the toggle is back in the corner.
    await railToggle.click();
    await expect(page.locator('.wb-activity-bar--secondary')).toBeHidden();
    await expect(page.locator('.wb-secondary')).toBeHidden();
    await expect(cornerToggle).toHaveAttribute('aria-pressed', 'false');
    expect(await boxOf('.wb-group-head .wb-group-bar-toggle')).toEqual({ gap: 0, top: 0, w: 38, h: 38 });

    // Status bar brand, connection check icon, and idle dialog flow.
    await expect(page.locator('[data-status-id="status.brand"]')).toHaveClass(/\bis-prominent\b/);
    await expect(page.locator('[data-status-id="status.connection"] .ic-check')).toBeVisible();
    await page.locator('[data-status-id="status.idle"]').click();
    await expect(page.locator('.fh-idle-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.fh-idle-dialog')).toBeHidden();

    // Switching sidebar to History keeps topic tab open without redundant sidebar tabs.
    await page.locator('.wb-activity-item[data-activity-id="history"]').click();
    await expect(page.locator('.wb-activity-item[data-activity-id="history"]')).toHaveClass(/\bis-active\b/);
    await expect(page.locator('.wb-sidebar .wb-part-tabs')).toBeHidden();
    await expect(page.locator('.wb-editor-group .wb-tab')).toHaveCount(1);

    // Desktop 1200px auto-collapses primary sidebar when opening secondary pane, and restores on close.
    await page.locator('.wb-activity-item[data-activity-id="topics"]').click();
    await page.setViewportSize({ width: 1200, height: 800 });
    await cornerToggle.click();
    await expect(page.locator('.wb-secondary')).toBeVisible();
    await expect(page.locator('.wb-sidebar')).toBeHidden();
    // Closed by its own ×, the side bar takes its activity bar with it.
    await page.locator('.wb-secondary .wb-part-close').click();
    await expect(page.locator('.wb-secondary')).toBeHidden();
    await expect(page.locator('.wb-activity-bar--secondary')).toBeHidden();
    await expect(page.locator('.wb-sidebar')).toBeVisible();
  });

  test('tablet 820px collapsed, list drawer, secondary pane drawer, and Escape dismiss', async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1100 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    await expect(page.locator('#workbench-root')).toHaveAttribute('data-wb-mode', 'tablet');
    await expect(page.locator('.wb-sidebar')).toBeHidden();
    await expect(page.locator('.wb-drawer-backdrop')).toBeHidden();

    // Open list drawer (300px)
    await page.locator('.wb-activity-item[data-activity-id="topics"]').click();
    await expect(page.locator('.wb-sidebar')).toBeVisible();
    await expect(page.locator('.wb-drawer-backdrop')).toBeVisible();
    const listW = await page.evaluate(() => Math.round(document.querySelector('.wb-sidebar')!.getBoundingClientRect().width));
    expect(listW).toBe(300);

    // Escape closes list drawer
    await page.keyboard.press('Escape');
    await expect(page.locator('.wb-sidebar')).toBeHidden();
    await expect(page.locator('.wb-drawer-backdrop')).toBeHidden();

    // Open secondary pane drawer (520px)
    await openRightView(page, 'changes');
    await expect(page.locator('.wb-secondary')).toBeVisible();
    await expect(page.locator('.wb-drawer-backdrop')).toBeVisible();
    const paneW = await page.evaluate(() => Math.round(document.querySelector('.wb-secondary')!.getBoundingClientRect().width));
    expect(paneW).toBe(520);
  });
});
