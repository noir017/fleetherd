import type { Page } from '@playwright/test';
import crypto from 'node:crypto';
import { test, expect, loginViaUi } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

let gateway: GatewayHandle;

async function seedLongMobileTopics(gw: GatewayHandle): Promise<{ longId: string; otherId: string }> {
  const loginRes = await fetch(`${gw.baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: gw.secret }),
  });
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  const postJson = async (route: string, body: unknown) => {
    const r = await fetch(`${gw.baseUrl}/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    return r.json();
  };
  const longId = ((await postJson('api/topics', { title: 'Long scroll topic' })) as { topic: { id: string } }).topic.id;
  const otherId = ((await postJson('api/topics', { title: 'Other mobile topic' })) as { topic: { id: string } }).topic.id;
  gw.setMode('ok');
  for (let i = 1; i <= 4; i++) {
    await postJson('api/send', {
      topic: longId,
      text: `Turn ${i}\n${Array.from({ length: 14 }, (_, k) => `Line ${k + 2} of turn ${i}`).join('\n')}`,
      nonce: crypto.randomUUID(),
    });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const snap = (await (await fetch(`${gw.baseUrl}/api/topic?t=${longId}`, { headers: { cookie } })).json()) as {
        messages?: Array<{ own?: boolean }>;
      };
      if ((snap.messages ?? []).filter((m) => !m.own).length >= i) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  await postJson('api/send', { topic: otherId, text: 'Short topic', nonce: crypto.randomUUID() });
  return { longId, otherId };
}

async function measureCachedMobileOpen(
  page: Page,
  topicId: string,
): Promise<{ domMs: number; count: number; distFromBottom: number }> {
  return page.evaluate((id) => {
    return new Promise<{ domMs: number; count: number; distFromBottom: number }>((resolve) => {
      const row = document.querySelector<HTMLElement>(`.wb-sidebar .topic-item[data-topic="${id}"]`)!;
      const t0 = performance.now();
      const check = () => {
        const log = document.querySelector<HTMLElement>('.wb-topic-editor #log');
        const count = log ? log.querySelectorAll('.m').length : 0;
        if (count > 0 && log && log.clientHeight > 0) {
          resolve({
            domMs: performance.now() - t0,
            count,
            distFromBottom: log.scrollHeight - log.scrollTop - log.clientHeight,
          });
          return;
        }
        requestAnimationFrame(check);
      };
      row.click();
      check();
    });
  }, topicId);
}

test.beforeAll(async () => {
  gateway = await startGateway({ title: 'fleetherd' });
  await seedTopics(gateway, [
    { title: 'Refactor webui panels', message: 'Check mobile shell and tokens.', starred: true },
    { title: 'Slow cart API', message: 'Inspect latency logs.' },
  ]);
});

test.afterAll(async () => {
  await gateway?.stop();
});

test.describe('Web UI mobile shell, palette, and login alignment', () => {

  test('login card shows logo, title, subtitle, error feedback, and admits valid secret', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(gateway.baseUrl);
    await expect(page.locator('#login.fh-login-card .fh-login-logo')).toBeVisible();
    await expect(page.locator('#login.fh-login-card .fh-login-title')).toHaveText('fleetherd');

    await page.locator('#secret').fill('invalid-token');
    await page.locator('#login button[type="submit"]').click();
    await expect(page.locator('#err')).not.toBeEmpty();

    await page.locator('#secret').fill(gateway.secret);
    await page.locator('#login button[type="submit"]').click();
    await expect(page.locator('#workbench-root')).toBeVisible();
  });

  test('command palette switches from Ctrl+K to commands via > and opens Ctrl+/ shortcuts', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    await page.keyboard.press('Control+k');
    await expect(page.locator('.fh-palette-topics')).toBeVisible();
    await expect(page.locator('.fh-palette-topics .fh-qp-foot')).toBeVisible();

    await page.locator('.fh-palette-topics .fh-qp-input').fill('>');
    await expect(page.locator('.fh-palette-commands')).toBeVisible();
    await expect(page.locator('.fh-palette-commands .fh-qp-kbd').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.fh-palette-commands')).toHaveCount(0);

    await page.keyboard.press('Control+/');
    await expect(page.locator('.fh-palette-kb-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('mobile (<640px) renders topic view as main screen with slide-out sidebar drawer, gestures, and back button', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 360, height: 780 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const darkBg = await page.locator('#workbench-root').evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(darkBg).toBe('rgb(20, 20, 20)');
    await expect(page.locator('#workbench-root')).toHaveAttribute('data-wb-mode', 'mobile');
    await expect(page.locator('.wb-shell')).toBeVisible();
    await expect(page.locator('.wb-stack')).toHaveCount(0);
    await expect(page.locator('.wb-topic-editor .wb-topic-header')).toBeVisible();
    await expect(page.locator('#expand-sidebar')).toBeVisible();
    await expect(page.locator('.wb-topic-editor #input')).toBeVisible();
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();
    await expect(page.locator('.wb-drawer-backdrop')).toBeHidden();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);


    // Hamburger button opens the slide-out sidebar drawer with bottom tab bar and title-bar actions
    await page.locator('#expand-sidebar').click();
    await expect(page.locator('.wb-shell')).toHaveClass(/is-sidebar-open/);
    await expect(page.locator('.wb-sidebar')).toBeInViewport();
    await expect(page.locator('.wb-activity-bar').first()).toBeHidden();
    await expect(page.locator('.wb-activity-bar--secondary')).toBeHidden();
    await expect(page.locator('.wb-sidebar .wb-stack-tabbar')).toBeVisible();
    await expect(page.locator('.wb-drawer-backdrop')).toBeVisible();

    for (const id of ['topics', 'starred', 'skills', 'more']) {
      await expect(page.locator(`.wb-stack-tab[data-tab-id="${id}"]`)).toBeVisible();
    }
    await expect(page.locator('.wb-sidebar .wb-stack-tab[data-tab-id="schedules"]')).toHaveCount(0);
    // Topic actions (+, mark all read, clear) live in the drawer title bar, not a separate row
    for (const actId of ['topics.new', 'topics.markAllRead', 'topics.clearUnstarred']) {
      await expect(page.locator(`.wb-sidebar-head > .wb-part-actions button[data-action-id="${actId}"]`)).toBeVisible();
    }
    await expect(page.locator('.wb-topics-head')).toBeHidden();

    // Status chips live inside the collapsible Filter panel; pins stay hidden and panel fits without overflow
    await expect(page.locator('.fh-sidebar-filter .fh-fb-pins')).toBeHidden();
    await page.locator('.fh-sidebar-filter .fh-fb-filter').click();
    const filterPanel = page.locator('.fh-sidebar-filter .fh-fb-panel');
    await expect(filterPanel).toBeVisible();
    const panelOverflow = await filterPanel.evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(panelOverflow).toBe(false);
    await page.locator('.fh-sidebar-filter .fh-fb-filter').click();
    await expect(filterPanel).toBeHidden();

    const leakedMargin = await page.locator('.wb-sidebar .wb-topic-row').evaluateAll((rows) =>
      rows.some((r) => parseFloat(getComputedStyle(r).marginTop) > 0),
    );
    expect(leakedMargin).toBe(false);

    // Picking a topic switches to it and closes the drawer
    await page.locator('.wb-sidebar .topic-item').filter({ hasText: 'Slow cart API' }).first().click();
    await expect(page.locator('.wb-shell')).not.toHaveClass(/is-sidebar-open/);
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();
    await expect(page.locator('.wb-topic-title')).toContainText('Slow cart API');

    // Swipe from left edge opens the drawer; tapping backdrop closes it
    await page.mouse.move(8, 320);
    await page.mouse.down();
    await page.mouse.move(220, 320, { steps: 10 });
    await page.mouse.up();
    await expect(page.locator('.wb-shell')).toHaveClass(/is-sidebar-open/);
    await expect(page.locator('.wb-sidebar')).toBeInViewport();

    // Swipe left on sidebar header closes the drawer
    const headBox = await page.locator('.wb-sidebar .wb-sidebar-head').boundingBox();
    expect(headBox).not.toBeNull();
    if (headBox) {
      const cy = headBox.y + headBox.height / 2;
      await page.mouse.move(headBox.x + headBox.width - 20, cy);
      await page.mouse.down();
      await page.mouse.move(headBox.x + 10, cy, { steps: 10 });
      await page.mouse.up();
    }
    await expect(page.locator('.wb-shell')).not.toHaveClass(/is-sidebar-open/);
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();

    // Tapping outside (backdrop) closes the drawer
    await page.locator('#expand-sidebar').click();
    await expect(page.locator('.wb-sidebar')).toBeInViewport();
    await page.mouse.click(345, 420);
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();

    // Phone back gesture (browser back / popstate) closes the drawer first
    await page.locator('#expand-sidebar').click();
    await expect(page.locator('.wb-sidebar')).toBeInViewport();
    await page.goBack();
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();
    await expect(page.locator('.wb-topic-editor')).toBeVisible();

    // Light theme topic screenshot
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    const lightBg = await page.locator('#workbench-root').evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(lightBg).toBe('rgb(255, 255, 255)');
  });
});

test.describe('Web UI mobile drawer navigation and cached topic open', () => {

  test('mobile drawer switches across Skills, History, Settings, and reaches topic tools and Scheduled', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page.locator('#expand-sidebar').click();
    await expect(page.locator('.wb-sidebar')).toBeInViewport();

    for (const id of ['starred', 'skills']) {
      await page.locator(`.wb-stack-tab[data-tab-id="${id}"]`).click();
      await expect(page.locator(`.wb-stack-tab[data-tab-id="${id}"]`)).toHaveClass(/is-active/);
      await expect(page.locator('.wb-sidebar')).toBeInViewport();
    }

    // More tab reveals History and Settings inside the drawer; Skills is a tab, so not listed again
    await page.locator('.wb-stack-tab[data-tab-id="more"]').click();
    await expect(page.locator('.wb-stack-more [data-group-item="skills"]')).toHaveCount(0);
    for (const itemId of ['history', 'settings']) {
      await page.locator('.wb-stack-tab[data-tab-id="more"]').click();
      await expect(page.locator('.wb-stack-tab[data-tab-id="more"]')).toHaveClass(/is-active/);
      const item = page.locator(`.wb-stack-more [data-group-item="${itemId}"]`);
      await expect(item).toBeVisible();
      await item.click();
      await expect(page.locator('.wb-stack-tab[data-tab-id="more"]')).toHaveClass(/is-active/);
      await expect(page.locator('.wb-sidebar')).toBeInViewport();
      if (itemId === 'history') {
        await expect(page.locator('.wb-sidebar-head > .wb-part-actions [data-action-id]')).toHaveCount(1);
        await expect(page.locator(`.wb-sidebar-head > .wb-part-actions [data-action-id="${itemId}.refresh"]`)).toBeVisible();
      } else if (itemId === 'settings') {
        await expect(page.locator('.wb-sidebar-head > .wb-part-actions [data-action-id]')).toHaveCount(0);
      }
    }

    await expect(page.locator('.wb-sidebar .wb-set-catalog')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // Device theme preference still works at 390x844 via Settings -> Device preferences
    const devItem = page.locator('.wb-sidebar .wb-set-catalog').getByRole('option', { name: 'Device preferences' });
    await expect(devItem).toBeVisible();
    await devItem.click();
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();
    const lightBtn = page.locator('.fh-device-prefs .fh-seg-item').filter({ hasText: 'Light' }).first();
    await expect(lightBtn).toBeVisible();
    await lightBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    expect(await page.evaluate(() => localStorage.getItem('fh_theme'))).toBe('light');
    const darkBtn = page.locator('.fh-device-prefs .fh-seg-item').filter({ hasText: 'Dark' }).first();
    await darkBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await page.evaluate(() => localStorage.getItem('fh_theme'))).toBe('dark');
    await expect
      .poll(() => page.locator('#workbench-root').evaluate((el) => getComputedStyle(el).backgroundColor))
      .toBe('rgb(20, 20, 20)');
    await page.locator('.wb-tab.is-active .wb-tab-close').click();

    // Close drawer via backdrop and open the right side from its one toggle at the end of the topic header
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();

    await expect(page.locator('.wb-topic-tools [data-tool-id="changes"]')).toHaveCount(0);
    // The header keeps the tools and that toggle, as the desktop does: no button per view, no ⋯.
    await expect(page.locator('.wb-topic-side button')).toHaveCount(1);
    await expect(page.locator('.wb-topic-more')).toBeHidden();
    const sideToggle = page.locator('.wb-topic-secondary-btn');
    await expect(sideToggle).toBeVisible();
    await sideToggle.click();
    await expect(page.locator('.wb-secondary')).toBeInViewport();
    await expect(page.locator('.wb-shell')).toHaveClass(/is-secondary-open/);
    // The right drawer has the left one's bottom bar, to move between its views.
    const rightTabs = page.locator('.wb-secondary .wb-stack-tabbar');
    await expect(rightTabs).toBeVisible();
    await expect(rightTabs.locator('.wb-stack-tab')).toHaveCount(4);
    await expect(rightTabs.locator('.wb-stack-tab[data-tab-id="notifications"]')).toBeVisible();
    await expect(rightTabs.locator('.wb-stack-tab[data-tab-id="changes"]')).toHaveClass(/\bis-active\b/);
    await rightTabs.locator('.wb-stack-tab[data-tab-id="schedules"]').click();
    await expect(page.locator('.wb-secondary .fh-schedules-view')).toBeVisible();
    await expect(rightTabs.locator('.wb-stack-tab[data-tab-id="schedules"]')).toHaveClass(/\bis-active\b/);
    await page.locator('.wb-secondary .wb-part-close').click();
    await expect(page.locator('.wb-secondary')).not.toBeInViewport();

    // Opened again, the right side slides in on the view it last showed.
    await expect(sideToggle).toHaveAttribute('aria-pressed', 'false');
    await sideToggle.click();
    await expect(page.locator('.wb-shell')).toHaveClass(/is-secondary-open/);
    await expect(page.locator('.wb-secondary')).toBeInViewport();
    await expect(page.locator('.wb-secondary .fh-schedules-view')).toBeVisible();
    await expect(sideToggle).toHaveAttribute('aria-pressed', 'true');
    await page.locator('.wb-secondary .wb-part-close').click();
    await expect(page.locator('.wb-secondary')).not.toBeInViewport();
    await expect(sideToggle).toHaveAttribute('aria-pressed', 'false');
  });

  test('mobile long topic opens at the bottom and second open paints immediately from cache, never synced whole again', async ({
    page,
    context,
  }) => {
    test.setTimeout(60_000);
    const { longId, otherId } = await seedLongMobileTopics(gateway);

    await page.setViewportSize({ width: 390, height: 844 });
    const eventUrls: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('api/events')) eventUrls.push(req.url().replace(gateway.baseUrl, ''));
    });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    const longRow = page.locator(`.wb-sidebar .topic-item[data-topic="${longId}"]`);
    const otherRow = page.locator(`.wb-sidebar .topic-item[data-topic="${otherId}"]`);
    await page.locator('#expand-sidebar').click();
    await expect(longRow).toBeVisible();

    // 1st open of long topic: must land at the bottom, not the first message.
    await longRow.click();
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();
    await expect(page.locator('.wb-topic-editor #log .m').first()).toBeVisible();
    const firstScroll = await page.evaluate(() => {
      const log = document.querySelector<HTMLElement>('.wb-topic-editor #log')!;
      return {
        scrollHeight: log.scrollHeight,
        clientHeight: log.clientHeight,
        distFromBottom: log.scrollHeight - log.scrollTop - log.clientHeight,
      };
    });
    expect(firstScroll.scrollHeight).toBeGreaterThan(firstScroll.clientHeight + 500);
    expect(firstScroll.distFromBottom).toBeLessThan(80);

    // Switch away to other topic and reopen the drawer.
    await page.locator('#expand-sidebar').click();
    await expect(otherRow).toBeVisible();
    await otherRow.click();
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();
    await expect(page.locator('.wb-topic-editor #log .m').first()).toBeVisible();
    await page.locator('#expand-sidebar').click();
    await expect(longRow).toBeVisible();

    // Throttle network (800ms RTT) and re-open long topic: must paint from cache immediately (< 500ms) and resume with ?last=.
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 800,
      downloadThroughput: (400 * 1024) / 8,
      uploadThroughput: (200 * 1024) / 8,
    });
    eventUrls.length = 0;
    const secondOpen = await measureCachedMobileOpen(page, longId);
    expect(secondOpen.count).toBeGreaterThanOrEqual(8);
    expect(secondOpen.domMs).toBeLessThan(500);
    expect(secondOpen.distFromBottom).toBeLessThan(80);
    // Never asked for whole again: either the stream already follows it (it was active a moment
    // ago) and nothing is reopened, or it resumes with ?last=.
    expect(eventUrls.every((u) => !u.includes(`t=${longId}`) || u.includes('last='))).toBe(true);
  });
});

interface InputBox {
  offsetH: number;
  clientH: number;
  scrollH: number;
  gutter: number;
}

function measureInput(page: Page): Promise<InputBox> {
  return page.locator('.wb-topic-editor #input').evaluate((el) => {
    const cs = getComputedStyle(el);
    const bx = parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
    return {
      offsetH: (el as HTMLElement).offsetHeight,
      clientH: el.clientHeight,
      scrollH: el.scrollHeight,
      gutter: (el as HTMLElement).offsetWidth - el.clientWidth - bx,
    };
  });
}

function expectFits(box: InputBox): void {
  expect(box.scrollH).toBeLessThanOrEqual(box.clientH);
  expect(box.gutter).toBe(0);
}

const textLines = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');

test.describe('Web UI composer auto-grow', () => {
  // The phone input has a 1px border and the desktop one none; a height of scrollHeight alone left
  // the bordered box 2px short, so it scrolled and showed a scrollbar from the first keystroke on.
  for (const vp of [
    { name: 'phone', width: 390, height: 844 },
    { name: 'desktop', width: 1280, height: 800 },
  ]) {
    test(`${vp.name}: the input shows no scrollbar until it reaches its max height`, async ({ page }) => {
      const title = `Composer grow ${vp.name}`;
      const { topics } = await seedTopics(gateway, [{ title }]);
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await loginViaUi(page, gateway.baseUrl, gateway.secret);
      await page.goto(`${gateway.baseUrl}/?t=${topics[title]}`);
      const input = page.locator('.wb-topic-editor #input');
      await expect(input).toBeVisible();
      expectFits(await measureInput(page));

      await input.fill('hello from the composer');
      const oneLine = await measureInput(page);
      expectFits(oneLine);

      await page.locator('.wb-topic-editor .wb-topic-send').click();
      await expect(page.locator('.wb-topic-editor #log .m').filter({ hasText: 'hello from the composer' }).first()).toBeVisible();
      await expect(input).toHaveValue('');
      const afterSend = await measureInput(page);
      expectFits(afterSend);
      expect(afterSend.offsetH).toBe(oneLine.offsetH);

      await input.fill(textLines(4));
      const fourLines = await measureInput(page);
      expectFits(fourLines);
      expect(fourLines.offsetH).toBeGreaterThan(oneLine.offsetH);

      await input.fill(textLines(40));
      const capped = await measureInput(page);
      expect(capped.scrollH).toBeGreaterThan(capped.clientH);
      expect(capped.offsetH).toBeLessThan(vp.height / 2);
      expect(await input.evaluate((el) => ((el.scrollTop = el.scrollHeight), el.scrollTop))).toBeGreaterThan(0);

      await input.fill('');
      const cleared = await measureInput(page);
      expectFits(cleared);
      expect(cleared.offsetH).toBe(oneLine.offsetH);
    });
  }
});
