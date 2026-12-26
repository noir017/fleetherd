import fs from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

/** An agent taking back what it asked (`$/cancel_request`), or gone before it was answered, through a real gateway to the page the person is typing in. */
test.describe('A request its agent takes back', () => {
  test.describe.configure({ timeout: 60_000 });
  let gateway: GatewayHandle;
  test.beforeEach(async () => {
    gateway = await startGateway({ permissions: 'ask' });
  });
  test.afterEach(async () => {
    await gateway?.stop();
  });

  const card = (page: Page) => page.locator('#log .ask');
  const dot = (page: Page, id: string) => page.locator(`.wb-sidebar [data-topic="${id}"] .topic-dot`);
  async function opened(page: Page, mode: 'form' | 'permission'): Promise<{ main: string; other: string }> {
    const { topics } = await seedTopics(gateway, [
      { title: 'Another topic', message: 'hello', mode: 'ok' },
      { title: 'Asks', message: 'go', mode },
    ]);
    await loginViaUi(page, `${gateway.baseUrl}/?t=${topics.Asks}`, gateway.secret);
    await expect(card(page)).toHaveAttribute('data-st', 'open');
    return { main: topics.Asks!, other: topics['Another topic']! };
  }

  test('closes the form under the person typing, and leaves them their words but not the password', async ({ page }) => {
    const sent: string[] = [];
    page.on('request', (r) => sent.push(`${r.url()} ${r.postData() ?? ''}`));
    const { main, other } = await opened(page, 'form');
    await expect(dot(page, main)).toHaveClass(/asking/);
    const inputs = card(page).locator('input[type="text"]');
    // Not key by key: a page over CDP drops what is typed into it in its first moments.
    for (const [i, words] of [[0, 'ada-lovelace'], [1, 'hunter2-secret'], [3, 'half a sent']] as const) {
      await inputs.nth(i).fill(words);
      await expect(inputs.nth(i)).toHaveValue(words);
    }

    gateway.setMode('withdraw');
    await expect(card(page)).toHaveAttribute('data-st', 'withdrawn');
    await expect(card(page)).toContainText('The agent no longer needs an answer');
    await expect(card(page).locator('input, button')).toHaveCount(0);
    const left = card(page).locator('.ask-v');
    await expect(left).toHaveText(['Account: ada-lovelace', 'Note: half a sent']);
    await expect(page.locator('#log')).toContainText('form: cancel');
    await expect(dot(page, main)).not.toHaveClass(/asking/);

    const selected = async (): Promise<string> => {
      await left.nth(1).locator('.ask-vv').click({ clickCount: 3 });
      return page.evaluate(() => String(getSelection()));
    };
    await expect.poll(selected).toContain('half a sent');

    await page.locator(`.wb-sidebar [data-topic="${other}"]`).click();
    await expect(card(page)).toHaveCount(0);
    await page.locator(`.wb-sidebar [data-topic="${main}"]`).click();
    await expect(left).toHaveText(['Account: ada-lovelace', 'Note: half a sent']);

    // What is typed now is a message.
    gateway.setMode('ok');
    await page.locator('#input').fill('never mind then');
    await page.keyboard.press('Enter');
    await expect(page.locator('#log')).toContainText('echo(alpha): never mind then');
    expect(fs.readFileSync(gateway.promptLogFile, 'utf8')).toContain('never mind then');

    const typed = /ada-lovelace|hunter2-secret|half a sent/;
    expect(sent.join('\n')).not.toMatch(typed);
    expect(gateway.readLogs()).not.toMatch(typed);
    await page.waitForTimeout(1_000);
    await page.reload();
    await expect(card(page)).toHaveAttribute('data-st', 'withdrawn');
    await expect(left).toHaveCount(0);
    await expect(card(page).locator('.ask-o')).toHaveText(['Account', 'Password', 'Port', 'Note']);
  });

  test('closes a permission request, and the agent does not get a yes', async ({ page }) => {
    await opened(page, 'permission');
    await expect(card(page).locator('button.ask-o')).toHaveText(['Allow', 'Always allow', 'Reject']);
    gateway.setMode('withdraw');
    await expect(card(page)).toHaveAttribute('data-st', 'withdrawn');
    await expect(card(page).locator('button.ask-o')).toHaveCount(0);
    await expect(page.locator('#log')).toContainText('permission: none');
  });

  test('closes the form of an agent whose process ended, leaves the words, and Retry has it asked again', async ({ page }) => {
    const { main } = await opened(page, 'form');
    await expect(dot(page, main)).toHaveClass(/asking/);
    const account = card(page).locator('input[type="text"]').first();
    await account.fill('ada-lovelace');
    await expect(account).toHaveValue('ada-lovelace');

    gateway.setMode('exit');
    const old = page.locator('#log .ask[data-st="withdrawn"]');
    await expect(old).toContainText('The agent no longer needs an answer');
    await expect(old.locator('input, button')).toHaveCount(0);
    await expect(old.locator('.ask-v')).toHaveText(['Account: ada-lovelace']);
    await expect(dot(page, main)).not.toHaveClass(/asking/);

    gateway.setMode('form');
    await page.locator('#log').getByRole('button', { name: 'Retry', exact: true }).click();
    const again = page.locator('#log .ask[data-st="open"]');
    await again.locator('input[type="text"]').first().fill('grace-hopper');
    await again.locator('button', { hasText: 'Submit' }).click();
    await expect(page.locator('#log')).toContainText('form: accept');
    await expect(old.locator('.ask-v')).toHaveText(['Account: ada-lovelace']);

    gateway.setMode('ok');
    await page.locator('#input').fill('and then');
    await page.keyboard.press('Enter');
    await expect(page.locator('#log')).toContainText('echo(alpha): and then');
  });
});
