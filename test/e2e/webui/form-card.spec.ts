import type { Page } from '@playwright/test';
import { expect, loginViaUi, test } from './fixtures.js';
import { startFormPage, type FormPageHandle } from './harness.js';

/** What only a browser can say about a form being filled in: the focus, the caret, an IME, the size of things. */
test.describe('A form card', () => {
  test.describe.configure({ timeout: 60_000 });
  let web: FormPageHandle;
  test.beforeEach(async () => {
    web = await startFormPage();
  });
  test.afterEach(async () => {
    await web?.stop();
  });

  const inputs = (page: Page) => page.locator('#log .ask-form input[type="text"]');
  const open = async (page: Page): Promise<void> => {
    await loginViaUi(page, `${web.baseUrl}/?t=${web.topics.main}`, web.secret);
    await expect(inputs(page).first()).toBeVisible();
    // A page over CDP drops what is typed into it in its first moments.
    await page.waitForTimeout(1_000);
  };
  const caret = (page: Page) => inputs(page).nth(1).evaluate((el: HTMLInputElement) => [el === document.activeElement, el.value, el.selectionStart]);

  test('keeps text, focus and caret through redraws, and an IME its words, until Enter sends it', async ({ page }) => {
    await open(page);
    await inputs(page).nth(1).click();
    await page.keyboard.type('hunter2');
    await page.keyboard.press('ArrowLeft');
    web.next({ problem: 'Not known.' });
    await expect(page.locator('#log .ask-bad')).toHaveText('Not known.');
    web.next({ say: 'More of it.' });
    await expect(page.locator('#log')).toContainText('More of it.');
    expect(await caret(page)).toEqual([true, 'hunter2', 6]);

    await page.locator(`.wb-sidebar [data-topic="${web.topics.other}"]`).click();
    await expect(page.locator('#log')).toContainText('Nothing to fill in here.');
    await page.locator(`.wb-sidebar [data-topic="${web.topics.main}"]`).click();
    await expect.poll(() => caret(page)).toEqual([true, 'hunter2', 6]);

    const cdp = await page.context().newCDPSession(page);
    await inputs(page).nth(0).click();
    await cdp.send('Input.imeSetComposition', { text: 'zhang', selectionStart: 5, selectionEnd: 5 });
    web.next({ problem: 'Still not known.' });
    await expect(page.locator('#log .ask-bad')).toHaveText('Still not known.');
    await cdp.send('Input.imeSetComposition', { text: 'zhangsan', selectionStart: 8, selectionEnd: 8 });
    await expect(inputs(page).nth(0)).toHaveValue('zhangsan');
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 });
    await cdp.send('Input.insertText', { text: '张三' });
    await expect(inputs(page).nth(0)).toHaveValue('张三');
    expect(web.clicks()).toEqual([]);

    await page.keyboard.press('Enter');
    await expect(page.locator('#log .ask[data-st="answered"] .ask-v').first()).toHaveText('Account: 张三');
    expect(web.clicks()).toEqual([{ buttonId: 'ask:r1:0', form: { account: '张三', password: 'hunter2', port: 443, keep: false, by: 'z1' } }]);
  });

  test('fits a phone, and its field stays above the keyboard', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    const sizes = await page.locator('#log .ask-form').evaluate((form) => ({
      over: form.ownerDocument.querySelector('#log')!.scrollWidth - form.ownerDocument.querySelector('#log')!.clientWidth,
      fonts: Array.from(form.querySelectorAll('input[type="text"], fh-dropdown'), (el) => getComputedStyle(el).fontSize),
      heights: Array.from(form.querySelectorAll('input[type="text"], fh-dropdown'), (el) => el.getBoundingClientRect().height),
    }));
    expect(sizes.over).toBe(0);
    expect(new Set(sizes.fonts)).toEqual(new Set(['16px']));
    expect(Math.min(...sizes.heights)).toBeGreaterThanOrEqual(44);

    await inputs(page).nth(1).click();
    await page.setViewportSize({ width: 390, height: 430 });
    await expect(inputs(page).nth(1)).toBeInViewport({ ratio: 1 });
  });
});
