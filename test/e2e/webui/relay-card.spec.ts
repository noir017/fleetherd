import type { Page } from '@playwright/test';
import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

/** An agent's message to another topic (`fleetherd sessions send`), through a real gateway to the card that waits for the person's tap. */
test.describe('A message to another topic', () => {
  test.describe.configure({ timeout: 60_000 });
  let gateway: GatewayHandle;
  test.beforeEach(async () => {
    gateway = await startGateway({ locale: 'zh-CN' });
  });
  test.afterEach(async () => {
    await gateway?.stop();
  });

  // One paragraph: about five lines in the card on a desktop, ten on a phone.
  const LONG = '这一段没有换行，要折几行只看屏幕有多宽。'.repeat(10);
  const card = (page: Page) => page.locator('#log .ask');
  const toggle = (page: Page) => card(page).locator('.ask-all');
  const button = (page: Page, label: string) => card(page).locator('button.ask-o', { hasText: label });

  async function asked(page: Page, message: string): Promise<{ from: string; to: string }> {
    const { topics } = await seedTopics(gateway, [{ title: '收消息的话题', message: 'hello' }, { title: 'Sender' }]);
    const [from, to] = [topics.Sender!, topics['收消息的话题']!];
    await page.addInitScript(() => localStorage.setItem('fh_lang', 'zh-CN'));
    await loginViaUi(page, `${gateway.baseUrl}/?t=${from}`, gateway.secret);
    gateway.setMode('relay');
    await page.locator('#input').fill(`web:main/${to}\n${message}`);
    await page.locator('#row button[type="submit"]').click();
    await expect(card(page)).toHaveAttribute('data-st', 'open');
    gateway.setMode('ok');
    return { from, to };
  }

  test('is folded by the lines it has on this screen, leads to its topic and back, and is sent by a tap alone', async ({ page }) => {
    const { from, to } = await asked(page, LONG);
    await expect(card(page).locator('.ask-t')).toHaveText('转告另一个话题');
    await expect(card(page).locator('.ask-to')).toHaveText('发给 收消息的话题 · alpha');
    await expect(card(page).locator('.ask-n')).toHaveText('60 分钟内没人点就不发');
    await expect(card(page).locator('button.ask-o')).toHaveText(['发送', '取消']);
    await expect(toggle(page)).toBeHidden();

    await card(page).locator('.ask-to a').click();
    await expect(page).toHaveURL(new RegExp(`t=${to}`));
    await expect(card(page)).toHaveCount(0);
    await page.locator(`.wb-sidebar [data-topic="${from}"]`).click();
    await expect(button(page, '发送')).toBeEnabled();

    // What is typed meanwhile is a message to the agent, and no yes.
    await page.locator('#input').fill('发送');
    await page.locator('#row button[type="submit"]').click();
    await expect(page.locator('[aria-label="排队中的消息"]')).toContainText('发送');
    await expect(card(page)).toHaveAttribute('data-st', 'open');

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(toggle(page)).toHaveText(`展开全文（共 ${LONG.length} 字）`);
    const text = card(page).locator('.ask-fold');
    const height = async (): Promise<number> => (await text.boundingBox())!.height;
    const shut = await height();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await toggle(page).click();
    await expect(toggle(page)).toHaveText('收起');
    expect(await height()).toBeGreaterThan(shut * 1.4);
    await toggle(page).click();
    await expect.poll(height).toBe(shut);

    await button(page, '发送').click();
    await expect(card(page).locator('.ask-st')).toHaveText('已发送');
    await expect(card(page).locator('button.ask-o')).toHaveCount(0);
    await expect(toggle(page)).toBeVisible();
    await expect(page.locator('#log')).toContainText('relay (0)');
    await expect(page.locator('#log')).toContainText('echo(alpha): 发送');
    await card(page).locator('.ask-to a').click();
    await expect(page.locator('#log')).toContainText(LONG);
  });

  test('says it was not sent, and why, when it fails after the tap, and never that it was', async ({ page }) => {
    const { from, to } = await asked(page, '短消息');
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      new MutationObserver(() => seen.push(document.querySelector('#log .ask-st')?.textContent ?? '')).observe(document.querySelector('#log')!, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
    // From another window: the page beside the card would ask first.
    await page.evaluate((id) => fetch('api/topics/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic: id }) }), to);
    await expect(page.locator(`.wb-sidebar [data-topic="${to}"]`)).toHaveCount(0);
    await button(page, '发送').click();
    await expect(card(page).locator('.ask-st')).toHaveText('没发出去');
    await expect(card(page).locator('.ask-n')).toHaveText('那个话题已经不在了');
    expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).not.toContain('已发送');
    const settled = await card(page).innerText();
    await gateway.restart();
    await page.goto(`${gateway.baseUrl}/?t=${from}`);
    await expect.poll(() => card(page).innerText()).toBe(settled);
  });

  test('left open by a gateway that restarts, says it was not sent; one turned down says so after a restart too', async ({ page }) => {
    await asked(page, '第一条');
    await button(page, '取消').click();
    await expect(card(page).locator('.ask-st')).toHaveText('已取消');
    await expect(page.locator('#log')).toContainText('cancelled by the user');
    gateway.setMode('relay');
    const to = (await card(page).locator('.ask-to a').getAttribute('data-goto'))!;
    await page.locator('#input').fill(`web:main/${to}\n第二条`);
    await page.locator('#row button[type="submit"]').click();
    await expect(card(page)).toHaveCount(2);
    await expect(button(page, '发送')).toBeVisible();
    gateway.setMode('ok');
    await gateway.restart();
    await page.reload();
    await expect(card(page).locator('.ask-st')).toHaveText(['已取消', '没有发送']);
    await expect(card(page).locator('button.ask-o')).toHaveCount(0);
  });
});
