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

/** Cancel under the form of a new iteration, on a phone right beside Create, is one more way to close its tab. */
async function cancelsOnlyWithAYes(page: Page): Promise<void> {
  const tabs = page.locator('.wb-tab');
  const before = await tabs.count();
  const direction = page.locator('#it-new-direction:visible');
  const cancel = page.locator('.it-savebar:visible').getByRole('button', { name: 'Cancel', exact: true });
  const open = async () => {
    await page.locator('.wb-secondary-head [data-action-id="iterate.new"]').click();
    await expect(direction).toBeVisible();
    await expect(tabs).toHaveCount(before + 1);
  };
  await open();
  await cancel.click();
  await expect(tabs).toHaveCount(before);
  await expect(dialog(page)).toHaveCount(0);

  await open();
  await direction.fill(TYPED);
  await cancel.click();
  await expect(dialog(page)).toHaveText(/Discard this new iteration\?/);
  await answer(page, 'cancel');
  await expect(dialog(page)).toHaveCount(0);
  await expect(direction).toHaveValue(TYPED);
  await cancel.click();
  await answer(page, 'confirm');
  await expect(tabs).toHaveCount(before);
  await expect(dialog(page)).toHaveCount(0);
}

interface EditorSteps {
  /** Brings the list it is opened from on screen. */
  show(): Promise<void>;
  open(): Promise<void>;
  type(): Promise<void>;
  typed(): Promise<string>;
  readonly names: RegExp;
}

/** A file, a skill, an instruction file, a new and an edited task: to be gone through in this order. */
function gatewayEditors(page: Page): readonly EditorSteps[] {
  const code = (editor: string) => page.locator(`${editor}:visible .cm-content`);
  const inCode = (editor: string) => ({
    type: async () => {
      await code(editor).click();
      // A skill's text opens with its front matter, which would not be saved with this in it.
      await page.keyboard.press('ControlOrMeta+End');
      await page.keyboard.type(TYPED);
    },
    typed: () => code(editor).innerText(),
  });
  const field = (sel: string) => page.locator(`${sel}:visible`);
  const inField = (sel: string) => ({ type: () => field(sel).fill(TYPED), typed: () => field(sel).inputValue() });
  const activity = (id: string) => () => page.locator(`.wb-activity-item[data-activity-id="${id}"]`).click();
  const readme = page.locator('.fh-files-tree-wrap .fh-tree-row').filter({ has: page.getByText('README.md', { exact: true }) });
  return [
    {
      show: activity('files'),
      open: async () => {
        await readme.click();
        await expect(code('.fh-file-editor')).toBeVisible();
      },
      ...inCode('.fh-file-editor'),
      names: /README\.md/,
    },
    {
      show: activity('skills'),
      open: async () => {
        await page.locator('[data-list-id="sample-skill"]').click();
        await expect(code('.fh-skill-editor')).toBeVisible();
      },
      ...inCode('.fh-skill-editor'),
      names: /sample-skill/,
    },
    {
      show: activity('settings'),
      open: async () => {
        await page.locator('.wb-set-catalog [role="option"]', { hasText: 'Instruction files' }).click();
        await expect(field('.wb-instr-text')).toBeVisible();
      },
      ...inField('.wb-instr-text'),
      names: /\.md/,
    },
    {
      show: () => openRightView(page, 'schedules'),
      open: async () => {
        await page.locator('.wb-secondary-head [data-action-id="schedules.new"]').click();
        await expect(field('#tp-text')).toBeVisible();
      },
      ...inField('#tp-text'),
      names: /Discard this new task\?/,
    },
    {
      show: () => openRightView(page, 'schedules'),
      open: async () => {
        await page.locator('.fh-schedules-view .sched-row').first().click();
        await page.locator('.fh-schedule-editor:visible .tp-acts--head [data-tp-act="edit"]').click();
        await expect(field('#tp-text')).toBeVisible();
      },
      ...inField('#tp-text'),
      names: /nightly-report/,
    },
  ];
}

/** Answers the browser's own question about leaving with "stay", and counts how often it was put. */
function stayWhenAsked(page: Page): () => number {
  let asked = 0;
  page.on('dialog', (d) => {
    expect(d.type()).toBe('beforeunload');
    asked++;
    void d.dismiss();
  });
  return () => asked;
}

/** What was typed into the tab in front keeps the page, from behind another tab too, until it is given up. */
async function leavesOnlyWithAYes(page: Page, asked: () => number, typed: () => Promise<string>): Promise<void> {
  const tabs = page.locator('.wb-tab');
  const reload = () => page.evaluate(() => void setTimeout(() => location.reload()));
  const before = asked();
  await reload();
  await expect.poll(asked).toBe(before + 1);
  expect(await typed()).toContain(TYPED);

  const last = (await tabs.count()) - 1;
  await tabs.first().click();
  await expect(tabs.first()).toHaveClass(/\bis-active\b/);
  await page.close({ runBeforeUnload: true });
  await expect.poll(asked).toBe(before + 2);
  await tabs.nth(last).click();
  expect(await typed()).toContain(TYPED);

  await activeTab(page).locator('.wb-tab-close').click();
  await answer(page, 'confirm');
  await expect(tabs).toHaveCount(last);
  await page.reload();
  await expect(tabs).toHaveCount(last);
  expect(asked()).toBe(before + 2);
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
    for (const editor of gatewayEditors(page)) {
      await editor.show();
      await closesOnlyWithAYes(page, editor.open, editor.type, editor.typed, editor.names);
    }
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
    await cancelsOnlyWithAYes(page);
    for (const [tab, box] of [
      ['direction', 'textarea[name=direction]'],
      ['direction', 'textarea[name=status]'],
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
    // A setting lies over the tabs until it is saved or given up, so it is asked about there.
    await page.locator('.wb-topic-iterate .it-wait').click();
    await field('[data-tab-id="settings"]').click();
    await field('[data-group-item="checks"]').click();
    const box = page.locator('#it-abc123-checks');
    await box.fill(TYPED);
    for (const what of ['cancel', 'confirm'] as const) {
      await page.mouse.click(5, 5);
      await expect(page.locator('.fh-dialog', { hasText: 'Discard the unsaved changes to Checks before the merge?' })).toBeVisible();
      await answer(page, what);
      if (what === 'cancel') await expect(box).toHaveValue(TYPED);
    }
    await expect(box).toHaveCount(0);
    await field('[data-group-item="checks"]').click();
    await expect(box).toHaveValue('');
  });

  test('keeps the page from a reload or a closed browser tab: a file, a skill, an instruction file, a new and an edited task', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, `${gateway.baseUrl}/?t=${topicId}`, gateway.secret);
    const asked = stayWhenAsked(page);
    for (const editor of gatewayEditors(page)) {
      await editor.show();
      await editor.open();
      await editor.type();
      await leavesOnlyWithAYes(page, asked, editor.typed);
    }
  });

  test('keeps the page from its own reload to a newer version, until it is saved', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
      const Real = window.EventSource;
      window.EventSource = class extends Real {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init);
          window.addEventListener('test:restarted', () => {
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ t: 'resumed', epoch: 1 }) }));
          });
        }
      };
    });
    await page.route(`${gateway.baseUrl}/`, (route) =>
      route.request().method() === 'HEAD' ? route.fulfill({ status: 200, headers: { etag: '"a-newer-build"' } }) : route.fallback(),
    );
    await loginViaUi(page, `${gateway.baseUrl}/?t=${topicId}`, gateway.secret);
    const asked = stayWhenAsked(page);
    const skill = gatewayEditors(page)[1]!;
    await skill.show();
    await skill.open();
    await skill.type();
    // Another run of the gateway answers, and its page is another build.
    await page.evaluate(() => void window.dispatchEvent(new Event('test:restarted')));
    const version = page.locator('[data-status-id="status.version"].is-prominent');
    await version.click();
    await expect.poll(asked).toBe(1);
    expect(await skill.typed()).toContain(TYPED);

    await expect(activeTab(page)).toContainText('*');
    await page.locator('.fh-skill-save-btn:visible').click();
    await expect(activeTab(page)).not.toContainText('*');
    const reloaded = page.waitForEvent('load');
    await version.click();
    await reloaded;
    expect(asked()).toBe(1);
  });

  test('keeps the page from a reload: a new iteration, and the pages of one', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, `${iterate.baseUrl}/?t=${iterate.topics.main}`, iterate.secret);
    const asked = stayWhenAsked(page);
    const field = (sel: string) => page.locator(`.it-editor:visible ${sel}`);
    await openRightView(page, 'iterate');
    await page.locator('.wb-secondary-head [data-action-id="iterate.new"]').click();
    await field('#it-new-dir').fill(TYPED);
    await leavesOnlyWithAYes(page, asked, () => field('#it-new-dir').inputValue());

    await page.locator('.wb-topic-iterate .it-wait').click();
    await field('[data-tab-id="direction"]').click();
    await field('textarea[name=direction]').fill(TYPED);
    await leavesOnlyWithAYes(page, asked, () => field('textarea[name=direction]').inputValue());
  });
});
