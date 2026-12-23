import fs from 'node:fs';
import path from 'node:path';
import { test, expect, loginViaUi, openRightView } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

const SHOTS_DIR = '/tmp/wb2-tools/shots';
const TOPIC_TITLE = 'Refactor webui tools';

let gateway: GatewayHandle;
let topicId = '';

async function ensureShotsDir(): Promise<void> {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
}

async function setTheme(page: import('@playwright/test').Page, target: 'dark' | 'light'): Promise<void> {
  await page.emulateMedia({ colorScheme: target });
  const current = await page.evaluate(() => document.documentElement.dataset.theme);
  if (current === target) return;
  const themeBtn = page.locator('[data-status-id="status.theme"]');
  for (let i = 0; i < 4; i++) {
    await themeBtn.click();
    const next = await page.evaluate(() => document.documentElement.dataset.theme);
    if (next === target) return;
  }
}

test.describe('wb2-tools: changes, files, terminal, reader', () => {
  test.beforeAll(async () => {
    await ensureShotsDir();
    gateway = await startGateway();
    fs.writeFileSync(
      path.join(gateway.workDir, 'README.md'),
      '# Sample workspace\n\n## Install\n\nRun `npm ci` and `npm run build`.\n',
    );
    fs.writeFileSync(
      path.join(gateway.workDir, 'src', 'extra.ts'),
      'export function greet(name: string): string {\n  return `hello ${name}`;\n}\n',
    );
    const seeded = await seedTopics(gateway, [
      { title: TOPIC_TITLE, message: 'Inspect changes and files in this workspace.' },
    ]);
    topicId = seeded.topics[TOPIC_TITLE] ?? '';
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test('desktop 1440x900 dark & light: changes pane and diff editor', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    await page.locator(`#topics .topic-item[data-topic="${topicId}"]`).click();
    await expect(page.locator('#topic-title')).toContainText(TOPIC_TITLE);

    // Open Changes from the right-hand activity bar
    await openRightView(page, 'changes');
    await expect(page.locator('.fh-changes-tool')).toBeVisible();
    await expect(page.locator('.fh-changes-summary')).toBeVisible();
    await expect(page.locator('.fh-changes-file').first()).toBeVisible();
    // Auto-selected first file renders inline diff without switching away from chat
    await expect(page.locator('.fh-changes-preview .fh-diff-viewer')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, 'desktop-dark-changes.png') });

    // Light theme changes pane
    await setTheme(page, 'light');
    await page.screenshot({ path: path.join(SHOTS_DIR, 'desktop-light-changes.png') });
    await setTheme(page, 'dark');

    // Open single-file diff editor tab
    await page.locator('[data-open-diff-editor]').first().click();
    await expect(page.locator('.fh-diff-editor')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, 'desktop-dark-diff-editor.png') });
  });

  test('desktop 1440x900 dark & light: files pane and file editor', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    await page.locator(`#topics .topic-item[data-topic="${topicId}"]`).click();
    await expect(page.locator('#topic-title')).toContainText(TOPIC_TITLE);

    // The file tree is a view of the left side bar, beside the topic list on the left bar.
    const filesBtn = page.locator('.wb-activity-item[data-activity-id="files"]');
    await filesBtn.click();
    await expect(filesBtn).toHaveClass(/\bis-active\b/);
    await expect(page.locator('.wb-sidebar .fh-files-tool')).toBeVisible();
    await expect(page.locator('.fh-files-search-icon')).toBeVisible();
    const readmeRow = page.locator('.fh-tree-row', { hasText: 'README.md' }).first();
    await expect(readmeRow).toBeVisible();
    // One click on a file opens it in the editor area; verify segmented Source/Preview & footer
    await readmeRow.click();
    await expect(page.locator('.fh-file-editor')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, 'desktop-dark-files.png') });

    await setTheme(page, 'light');
    await page.screenshot({ path: path.join(SHOTS_DIR, 'desktop-light-files.png') });
    await setTheme(page, 'dark');

    await expect(page.locator('.fh-file-mode-seg')).toBeVisible();
    await expect(page.locator('.fh-file-editor-foot')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, 'desktop-dark-file-editor.png') });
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

  test('tablet 820x1100 dark & light: changes drawer', async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1100 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    await expect(page.locator('#workbench-root')).toHaveAttribute('data-wb-mode', 'tablet');
    const backdrop = page.locator('.wb-drawer-backdrop');
    if (await backdrop.isVisible()) await backdrop.click();

    await openRightView(page, 'changes');
    // Record tablet screenshot (secondary drawer visibility is owned by workbench shell)
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS_DIR, 'tablet-dark-changes.png') });

    await setTheme(page, 'light');
    await page.screenshot({ path: path.join(SHOTS_DIR, 'tablet-light-changes.png') });
  });

  test('mobile 390x844 dark & light: changes list, mobile diff drill-in, files list', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    await expect(page.locator('#workbench-root')).toHaveAttribute('data-wb-mode', 'mobile');
    await page.locator('#expand-sidebar').click();
    await expect(page.locator('.wb-sidebar')).toBeVisible();
    await page.locator(`.wb-sidebar .topic-item[data-topic="${topicId}"]`).click();
    await expect(page.locator('.wb-sidebar')).toBeHidden();

    // Open the right drawer from its toggle at the end of the topic header: it starts on Changes
    await page.locator('.wb-topic-secondary-btn').click();
    await expect(page.locator('.wb-secondary')).toBeVisible();
    await expect(page.locator('.fh-changes-tool')).toBeVisible();
    await expect(page.locator('.fh-changes-summary')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, 'mobile-dark-changes.png') });

    // Drill into diff view on mobile
    await page.locator('.fh-changes-file-main').first().click();
    await expect(page.locator('.fh-changes-tool.is-mobile-diff')).toBeVisible();
    await expect(page.locator('.fh-changes-mobile-back')).toBeVisible();
    await expect(page.locator('.fh-changes-mobile-foot')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, 'mobile-dark-diff.png') });

    // Back to list
    await page.locator('[data-changes-mobile-back]').click();
    await expect(page.locator('.fh-changes-tool.is-mobile-diff')).toHaveCount(0);

    // Files is a tab of the left drawer's bottom bar
    await page.locator('.wb-secondary .wb-part-close').click();
    await expect(page.locator('.wb-secondary')).toBeHidden();
    await page.locator('#expand-sidebar').click();
    await page.locator('.wb-sidebar .wb-stack-tab[data-tab-id="files"]').click();
    await expect(page.locator('.wb-sidebar')).toBeVisible();
    await expect(page.locator('.wb-sidebar .fh-files-tool')).toBeVisible();
    await expect(page.locator('.fh-files-mpath')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, 'mobile-dark-files.png') });

    // Light theme mobile check
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
    await page.screenshot({ path: path.join(SHOTS_DIR, 'mobile-light-files.png') });
    await page.keyboard.press('Escape');
    await expect(page.locator('.wb-sidebar')).toBeHidden();
    await page.locator('.wb-topic-secondary-btn').click();
    await expect(page.locator('.fh-changes-tool')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, 'mobile-light-changes.png') });
  });
});
