import fs from 'node:fs';
import path from 'node:path';
import { test, expect, loginViaUi } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

const TOPIC_TITLE = 'Tidy the docs';

let gateway: GatewayHandle;
let topicId = '';

test.describe('file window menus', () => {
  test.beforeAll(async () => {
    gateway = await startGateway();
    fs.writeFileSync(path.join(gateway.workDir, 'README.md'), '# Sample workspace\n');
    const seeded = await seedTopics(gateway, [{ title: TOPIC_TITLE, message: 'Look at the README.' }]);
    topicId = seeded.topics[TOPIC_TITLE] ?? '';
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test('desktop: a file is bookmarked, uploaded beside its namesake, downloaded and deleted from the menus', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await page.locator(`#topics .topic-item[data-topic="${topicId}"]`).click();
    await expect(page.locator('#topic-title')).toContainText(TOPIC_TITLE);
    await page.locator('.wb-activity-item[data-activity-id="files"]').click();

    const row = (name: string) =>
      page.locator('.fh-files-tree-wrap .fh-tree-row').filter({ has: page.getByText(name, { exact: true }) });
    const choose = async (name: string, item: string): Promise<void> => {
      await row(name).click({ button: 'right' });
      await page.locator(`.fh-menu:visible [data-menu-id="${item}"]`).click();
    };
    const favs = page.locator('.fh-files-tool .fh-favs-row');
    await expect(row('README.md')).toBeVisible();
    await expect(favs).toHaveCount(0);
    await choose('README.md', 'bookmark');
    await expect(favs).toHaveText(/README\.md/);

    // The same name again: both are kept, the new one under a free name.
    const chooser = page.waitForEvent('filechooser');
    await row('README.md').hover();
    await page.locator('.fh-files-tree-wrap').click({ button: 'right', position: { x: 120, y: 500 } });
    await page.locator('.fh-menu:visible [data-menu-id="upload"]').click();
    await (await chooser).setFiles({ name: 'README.md', mimeType: 'text/markdown', buffer: Buffer.from('second\n') });
    await expect(page.locator('.fh-dialog')).toContainText('README (1).md');
    await page.locator('.fh-dialog [data-dialog-action="confirm"]').click();
    await expect(row('README (1).md')).toBeVisible();

    const saved = await page.evaluate(async (dir) => {
      const r = await fetch(`api/files/download?host=local&path=${encodeURIComponent(`${dir}/README (1).md`)}`);
      return { text: await r.text(), as: r.headers.get('content-disposition'), sniff: r.headers.get('x-content-type-options') };
    }, gateway.workDir);
    expect(saved.text).toBe('second\n');
    expect(saved.as).toMatch(/^attachment/);
    expect(saved.sniff).toBe('nosniff');

    await choose('README (1).md', 'delete');
    await page.locator('.fh-dialog [data-dialog-action="confirm"]').click();
    await expect(row('README (1).md')).toHaveCount(0);

    // Starred lists the bookmark, and a click on it opens the file.
    await page.locator('.wb-activity-item[data-activity-id="starred"]').click();
    await page.locator('.wb-starred-files .fh-favs-row', { hasText: 'README.md' }).click();
    await expect(page.locator('.fh-file-editor')).toBeVisible();
  });
});
