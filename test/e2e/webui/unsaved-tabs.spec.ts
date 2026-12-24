import type { Page } from '@playwright/test';
import { expect, loginViaUi, openRightView, test } from './fixtures.js';
import { startGateway, startIteratePage, type GatewayHandle, type IteratePageHandle } from './harness.js';
import { seedTopics } from './seed.js';

// Every editor that can be written in sits in the page inside a lazily loaded host (plugins/lazy-extras.ts):
// one whose question does not get through it passes its unit tests and still loses what was typed.
const TOPIC_TITLE = 'Unsaved tabs topic';
const TYPED = 'typed and not saved';

const activeTab = (page: Page) => page.locator('.wb-tab.is-active');
const dialog = (page: Page) => page.locator('.fh-dialog');
const answer = (page: Page, action: 'confirm' | 'cancel') => dialog(page).locator(`[data-dialog-action="${action}"]`).click();

/** In front is a tab just opened: it closes at once, and once `type` has typed in it only after a yes. */
async function closesOnlyWithAYes(page: Page, open: () => Promise<void>, type: () => Promise<void>, typed: () => Promise<string>, names: RegExp): Promise<void> {
  const tabs = page.locator('.wb-tab');
  const before = await tabs.count();
  await open();
  await expect(tabs).toHaveCount(before + 1);
  await activeTab(page).locator('.wb-tab-close').click();
  await expect(tabs).toHaveCount(before);
  await expect(dialog(page)).toHaveCount(0);

  await open();
  await type();
  await activeTab(page).locator('.wb-tab-close').click();
  await expect(dialog(page)).toHaveText(names);
  await answer(page, 'cancel');
  await expect(dialog(page)).toHaveCount(0);
  expect(await typed()).toContain(TYPED);

  await activeTab(page).click({ button: 'middle' });
  await expect(dialog(page)).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  expect(await typed()).toContain(TYPED);

  await page.keyboard.press('ControlOrMeta+Shift+P');
  await page.keyboard.type('Close Active Editor');
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toHaveCount(1);
  expect(await typed()).toContain(TYPED);
  await answer(page, 'confirm');
  await expect(tabs).toHaveCount(before);
}

test.describe('a tab with something unsaved', () => {
  test.describe.configure({ timeout: 90_000 });
  let gateway: GatewayHandle;
  let iterate: IteratePageHandle;
  let topicId = '';

  test.beforeAll(async () => {
    [gateway, iterate] = await Promise.all([startGateway(), startIteratePage()]);
    const seeded = await seedTopics(gateway, [{ title: TOPIC_TITLE, message: 'Look at the README.' }]);
    topicId = seeded.topics[TOPIC_TITLE] ?? '';
    const post = (route: string, body: unknown): Promise<Response> =>
      fetch(`${gateway.baseUrl}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: seeded.cookie }, body: JSON.stringify(body) });
    await post('api/skills/op', { action: 'create', name: 'sample-skill', description: 'A sample', body: '# Sample\n' });
    await post('api/schedules/add', {
      task: { name: 'nightly-report', prompt: 'Summarize.', agent: 'alpha', session: 'new', cron: '0 2 * * *', tz: 'UTC', target: { topic: topicId } },
    });
  });

  test.afterAll(async () => {
    await Promise.all([gateway?.stop(), iterate?.stop()]);
  });

  test('is closed only with a yes: a file, a skill, an instruction file, a new and an edited task', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, `${gateway.baseUrl}/?t=${topicId}`, gateway.secret);
    const code = (editor: string) => page.locator(`${editor}:visible .cm-content`);
    const inCode = (editor: string) => async () => {
      await code(editor).click();
      await page.keyboard.type(TYPED);
    };
    const field = (sel: string) => page.locator(`${sel}:visible`);
    const activity = (id: string) => page.locator(`.wb-activity-item[data-activity-id="${id}"]`);

    await activity('files').click();
    const readme = page.locator('.fh-files-tree-wrap .fh-tree-row').filter({ has: page.getByText('README.md', { exact: true }) });
    await closesOnlyWithAYes(
      page,
      async () => {
        await readme.click();
        await expect(code('.fh-file-editor')).toBeVisible();
      },
      inCode('.fh-file-editor'),
      () => code('.fh-file-editor').innerText(),
      /README\.md/,
    );

    await activity('skills').click();
    await closesOnlyWithAYes(
      page,
      async () => {
        await page.locator('[data-list-id="sample-skill"]').click();
        await expect(code('.fh-skill-editor')).toBeVisible();
      },
      inCode('.fh-skill-editor'),
      () => code('.fh-skill-editor').innerText(),
      /sample-skill/,
    );

    await activity('settings').click();
    await closesOnlyWithAYes(
      page,
      async () => {
        await page.locator('.wb-set-catalog [role="option"]', { hasText: 'Instruction files' }).click();
        await expect(field('.wb-instr-text')).toBeVisible();
      },
      () => field('.wb-instr-text').fill(TYPED),
      () => field('.wb-instr-text').inputValue(),
      /\.md/,
    );

    await openRightView(page, 'schedules');
    await closesOnlyWithAYes(
      page,
      async () => {
        await page.locator('.wb-secondary-head [data-action-id="schedules.new"]').click();
        await expect(field('#tp-text')).toBeVisible();
      },
      () => field('#tp-text').fill(TYPED),
      () => field('#tp-text').inputValue(),
      /Discard this new task\?/,
    );
    await closesOnlyWithAYes(
      page,
      async () => {
        await page.locator('.fh-schedules-view .sched-row').first().click();
        await page.locator('.fh-schedule-editor:visible .tp-acts--head [data-tp-act="edit"]').click();
        await expect(field('#tp-text')).toBeVisible();
      },
      () => field('#tp-text').fill(TYPED),
      () => field('#tp-text').inputValue(),
      /nightly-report/,
    );
  });

  test('is closed only with a yes: a new iteration, and the pages of one', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, `${iterate.baseUrl}/?t=${iterate.topics.main}`, iterate.secret);
    const field = (sel: string) => page.locator(`.it-editor:visible ${sel}`);
    await openRightView(page, 'iterate');
    await closesOnlyWithAYes(
      page,
      async () => {
        await page.locator('.wb-secondary-head [data-action-id="iterate.new"]').click();
        await expect(field('#it-new-dir')).toBeVisible();
      },
      () => field('#it-new-dir').fill(TYPED),
      () => field('#it-new-dir').inputValue(),
      /Discard this new iteration\?/,
    );
    for (const [tab, box] of [
      ['direction', 'textarea[name=direction]'],
      ['direction', 'textarea[name=status]'],
      ['settings', '#it-abc123-checks'],
    ] as const) {
      await closesOnlyWithAYes(
        page,
        async () => {
          await page.locator('.wb-topic-iterate .it-wait').click();
          await field(`[data-tab-id="${tab}"]`).click();
          await expect(field(box)).toBeVisible();
        },
        () => field(box).fill(TYPED),
        () => field(box).inputValue(),
        /sample-app/,
      );
    }
  });
});
