import type { Browser, BrowserContextOptions, Page } from '@playwright/test';
import { expect, loginViaUi, openRightView, test } from './fixtures.js';
import { startIteratePage, type IteratePageHandle } from './harness.js';

let web: IteratePageHandle;

/** The operations the panel was asked for since the test began, without the ids. */
let before = 0;
const asked = (): string[] => web.told().calls.slice(before).map((c) => c.replace(/^(\S+) \S+ /, '$1 '));

const open = async (page: Page, topic: string, phone = false): Promise<void> => {
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  await loginViaUi(page, `${web.baseUrl}/?t=${topic}`, web.secret);
  await expect(page.locator('.wb-topic-iterate')).toBeVisible();
};

const withItsPage = (): void => {
  test.describe.configure({ timeout: 60_000 });
  test.beforeAll(async () => {
    web = await startIteratePage();
  });
  test.beforeEach(() => {
    before = web.told().calls.length;
  });
  test.afterAll(async () => {
    await web?.stop();
  });
};

test.describe('Iterations', () => {
  withItsPage();

  test('says where it stands in the topic list and over the composer, and folds its long opening', async ({ page }) => {
    await open(page, web.topics.main);
    await expect(page.locator(`.wb-sidebar [data-topic="${web.topics.main}"] .topic-iterate`)).toHaveText('Job 9 · Being checked · 2 to accept');
    // In a section of its own while at work. At rest or paused with no agent up it is stopped, and listed only for being open.
    const groups = page.locator('.wb-sidebar .wb-topics-grp');
    await expect(groups).toContainText(['Iterations 1']);
    web.change({ row: { phase: 'rest', wait: { why: 'none', until: Date.now() + 3_600_000 } } });
    await expect(page.locator(`.wb-sidebar [data-topic="${web.topics.main}"] .topic-iterate`)).toContainText('Found nothing worth doing');
    await expect(groups.filter({ hasText: 'Iterations' })).toHaveCount(0);
    web.change({ row: { status: 'paused', phase: 'check', wait: { why: 'paused' }, pause: { why: 'person', at: Date.now() } } });
    await expect(groups.filter({ hasText: 'Iterations' })).toHaveCount(0);
    web.change({ row: { status: 'running', wait: { why: 'turn', role: 'reviewer' } } });
    await expect(groups).toContainText(['Iterations 1']);

    const strip = page.locator('.wb-topic-iterate');
    await expect(strip.locator('.it-job')).toHaveText('Job 9 Say why a run was skipped');
    await expect(strip.locator('.it-state')).toHaveText(/^Being checked · 1\d min$/);

    const opening = page.locator('#log .m.dispatch').first();
    await expect(opening.locator('.b')).toHaveClass(/\bcut\b/);
    const folded = (await opening.boundingBox())!.height;
    await opening.locator('[data-tl-all]').click();
    await expect(opening.locator('.b')).not.toHaveClass(/\bcut\b/);
    expect((await opening.boundingBox())!.height).toBeGreaterThan(folded * 2);

    // The two other agents' topics are for watching: from there the strip leads back.
    await page.goto(`${web.baseUrl}/?t=${web.topics.reviewer}`);
    await strip.locator('[data-it="main"]').click();
    await expect(page).toHaveURL(new RegExp(`t=${web.topics.main}`));
  });

  test('shows the proof of a finished job, takes one with its tick and turns one down with a reason', async ({ page }) => {
    await open(page, web.topics.main);
    await page.locator('.wb-topic-iterate .it-wait').click();
    const item = (n: number) => page.locator(`.it-item[data-it-item="${n}"]`);
    await expect(item(7)).toBeVisible();

    await item(7).locator('.it-shot').click();
    const viewer = page.locator('.fh-lightbox, #lightbox, [class*="lightbox"]').first();
    await expect(viewer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(viewer).toBeHidden();
    await item(7).locator('.it-file.is-video').click();
    await expect(item(7).locator('video')).toHaveAttribute('src', /evidence\?id=abc123&file=7%2F1%2Frun\.webm$/);

    await expect(item(7).locator('.it-reason')).toHaveText('Ran it twice; both got to the end.');
    await item(7).locator('.it-item-title').click();
    await expect(item(7).locator('.it-details')).toContainText('The run gets past step 3.');

    await item(8).locator('[data-it-act="no"]').click();
    await expect(item(8).locator('[data-it-act="refuse"]')).toBeDisabled();
    await page.keyboard.type('Keep the old wording.');
    await item(8).locator('[data-it-act="refuse"]').click();
    await expect(item(8)).toHaveCount(0);

    await item(7).locator('input.it-check').check();
    await page.locator('[data-it-act="accept-picked"]').click();
    await expect(item(7)).toContainText('Going into main');
    await expect.poll(asked).toEqual(['refuse {"op":"refuse","item":8,"reason":"Keep the old wording."}', 'accept {"op":"accept","items":[7]}']);
    // It lands by itself, and the page hears of it.
    await expect(item(7)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator('.wb-topic-iterate .it-wait')).toHaveCount(0);
    await expect(page.locator('.it-rec')).toHaveCount(4);
    await expect(page.locator('[data-it-rec="8"]')).toContainText('Keep the old wording.');
  });

  test('answers a question with a tap, and changes the direction only on a yes to what is shown', async ({ page }) => {
    await open(page, web.topics.main);
    web.change({
      asks: [
        { id: 1, at: Date.now(), question: 'Use the paid API?', options: ['Yes, up to 5 a day', 'No'] },
        { id: 2, at: Date.now(), question: 'Payments have been left alone three times. Write that down?', options: [], direction: '# Direction\n\nLeave payments alone.' },
      ],
    });
    const asks = page.locator('.iterate-asks');
    await expect(asks.locator('.ask')).toHaveCount(2);
    await expect(page.locator('.wb-sidebar .wb-topics-grp').first()).toHaveText('Needs your decision 1');
    await asks.getByRole('button', { name: 'Yes, up to 5 a day' }).click();
    await expect.poll(() => web.told().heard.at(-1)).toEqual({ topic: web.topics.main, text: 'Yes, up to 5 a day' });
    await expect(asks.locator('.ask')).toHaveCount(1);

    await asks.locator('[data-ia-direction]').click();
    await expect(page.locator('.it-diff .d-del')).toHaveText('Keep the first run short.');
    await expect(page.locator('.it-diff .d-add')).toHaveText('Leave payments alone.');
    expect(asked()).toEqual([]);
    await page.locator('[data-it-act="agree"]').click();
    await expect(page.locator('textarea[name=direction]')).toHaveValue('# Direction\n\nLeave payments alone.');
    await expect.poll(asked).toEqual(['dismiss {"op":"dismiss","ask":2,"agree":true}']);
    web.change({ asks: [] });
  });

  test('opens the page from the list, on the tab and with the words left there, and the topic from its menu', async ({ page }) => {
    await open(page, web.topics.main);
    await openRightView(page, 'iterate');
    const row = page.locator('.it-view .it-row');
    const tab = page.locator('.it-editor .fh-tab-btn[aria-selected="true"]');
    await expect(row).toHaveClass(/\bon\b/);
    await row.click();
    await expect(tab).toHaveAttribute('data-tab-id', 'list');
    await expect(row).toHaveClass(/\bon\b/);
    await page.locator('.it-editor [data-tab-id="direction"]').click();
    await page.locator('textarea[name=direction]').fill('Half a sent');

    await row.locator('[data-it-menu]').click();
    await expect(page.locator('.fh-menu [data-menu-id="iterate.page"]:visible')).toHaveCount(0);
    await page.locator('.fh-menu [data-menu-id="iterate.topic"]').click();
    await expect(page.locator('.wb-topic-iterate')).toBeVisible();
    await expect(page.locator('.it-editor')).toBeHidden();
    // Another page over the topic: neither of the two is in front.
    await page.locator('.wb-secondary [data-action-id="iterate.new"]').click();
    await expect(row).not.toHaveClass(/\bon\b/);

    await row.focus();
    await page.keyboard.press('Enter');
    await expect(tab).toHaveAttribute('data-tab-id', 'direction');
    await expect(page.locator('textarea[name=direction]')).toHaveValue('Half a sent');
    await expect(row).toHaveClass(/\bon\b/);
  });

  test('makes one from a directory alone, and deletes it again', async ({ page }) => {
    await open(page, web.topics.main);
    await openRightView(page, 'iterate');
    await expect(page.locator('.it-view .it-row')).toHaveCount(1);
    await page.locator('.wb-secondary [data-action-id="iterate.new"]').click();
    const dir = page.locator('#it-new-dir');
    await dir.click();
    await page.locator('.fh-dd-opt', { hasText: 'not-a-repo' }).click();
    await page.locator('[data-it-act="create"]').click();
    await expect(page.locator('.it-noticebar')).toContainText('is not in a git repository');
    await dir.fill('/home/me/projects/other-app');
    await page.keyboard.press('Escape');
    await page.locator('[data-it-act="create"]').click();
    await expect(page.locator('.it-editor .fh-tab-btn[aria-selected="true"]')).toHaveText('Direction');
    await expect(page.locator('[data-it-act="start"]')).toBeDisabled();
    await page.locator('textarea[name=direction]').fill('Make search faster.');
    await page.locator('[data-it-act="start"]').click();
    await expect(page.locator('.it-view .it-row', { hasText: 'other-app' })).toContainText('Picking a job');

    await page.locator('.it-view .it-row', { hasText: 'other-app' }).locator('[data-it-menu]').click();
    await page.locator('.fh-menu [data-menu-id="iterate.delete"]').click();
    await page.locator('[data-dialog-action="confirm"]').click();
    await expect(page.locator('.it-view .it-row')).toHaveCount(1);
    expect(asked().map((c) => c.split(' ')[0])).toEqual(['new', 'new', 'direction', 'start', 'delete']);
  });

  test('does it all on a phone, in Chinese, with nothing wider than the screen and no key for a word', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('fh_lang', 'zh-CN'));
    // The browser may be on another machine than the gateway, and a zone that is not its own is named.
    const tz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    web.change({ row: { status: 'running', phase: 'rest', wait: { why: 'none', until: Date.now() + 1_800_000 }, tz } });
    await open(page, web.topics.main, true);
    const fits = async (what: string): Promise<void> => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), what).toBeLessThanOrEqual(0);
      expect(await page.evaluate(() => /\biter(ate)?\.[a-z]/.exec(document.body.innerText)?.[0] ?? null), what).toBeNull();
    };
    const strip = page.locator('.wb-topic-iterate');
    await expect(strip.locator('.it-state')).toHaveText(/^没找到值得做的，\d\d:\d\d 再看$/);
    await strip.locator('[data-it="go"]').click();
    await expect.poll(asked).toEqual(['go {"op":"go"}']);
    await expect(strip.locator('[data-it="go"]')).toHaveCount(0);
    await strip.locator('[data-it="pause"]').click();
    await expect(strip.locator('[data-it="resume"]')).toHaveText('继续');
    await fits('the topic');
    await strip.locator('.it-more').click();
    await expect(page.locator('.fh-menu [data-menu-id="iterate.end"]')).toBeVisible();
    await page.keyboard.press('Escape');
    // The list is in the right drawer: a tap on a row puts that away, as one on a topic does.
    await page.locator('.wb-topic-secondary-btn').click();
    await page.locator('.wb-secondary .wb-stack-tab[data-tab-id="iterate"]').click();
    await fits('the list');
    await page.locator('.it-view .it-row').click();
    await expect(page.locator('.wb-secondary')).toBeHidden();
    await expect(page.locator('.it-editor')).toBeVisible();
    for (const tab of ['list', 'direction', 'settings']) {
      await page.locator(`.it-editor [data-tab-id="${tab}"]`).click();
      await expect(page.locator('.it-editor .fh-tab-btn[aria-selected="true"]')).toHaveAttribute('data-tab-id', tab);
      await fits(tab);
      if (tab !== 'list') continue;
      await page.locator('[data-it-rec="6"] .it-rec-head').click();
      await expect(page.locator('[data-it-rec="6"] .it-course')).toContainText('退回');
      await fits('a record');
    }
    await page.locator('[data-group-item="worker"]').click();
    await page.locator('#it-abc123-worker').click();
    await expect(page.locator('[data-role="worker"] .agent-card')).toHaveCount(3);
    await fits('the cards');
  });
});

test.describe('The topics of its jobs', () => {
  withItsPage();
  const listed = (page: Page, id: string) => page.locator(`.wb-sidebar [data-topic="${id}"]`);
  const strip = (page: Page) => page.locator('.wb-topic-iterate:visible');

  test('hang under the main one, say where each job stands, and are reached from the results and the records, a deleted one in the history', async ({ page }) => {
    const { main, worker, reviewer, six, eight } = web.topics;
    await open(page, main);
    await expect(listed(page, main).locator('.topic-fold')).toContainText('2');
    await listed(page, main).locator('.topic-fold').click();
    await expect(listed(page, worker).locator('.topic-iterate')).toHaveText('Being checked');
    await expect(listed(page, eight.worker).locator('.topic-iterate')).toHaveText('Waiting for you to accept');
    await expect(listed(page, six.worker)).toHaveCount(0);
    await listed(page, worker).locator('.topic-fold').click();
    await expect(listed(page, reviewer)).toHaveClass(/\bd2\b/);

    await listed(page, eight.worker).click();
    await expect(strip(page).locator('.it-job')).toHaveText('Job 8 Name the missing file in the error');
    await expect(strip(page).locator('.it-state')).toHaveText('Waiting for you to accept');
    await expect(page.locator('.wb-topic-input:visible')).toHaveAttribute('placeholder', 'Goes to the main agent');
    await strip(page).locator('[data-it="list"]').click();
    const item = page.locator('.it-item[data-it-item="8"]');
    await expect(item).toHaveClass(/is-open/);
    await expect(page.locator('.it-item[data-it-item="7"] .it-talk')).toHaveCount(0);
    await item.locator('[data-it-talk="reviewer"]').click();
    await expect(page).toHaveURL(new RegExp(`t=${eight.reviewer}`));
    await expect(page.locator('#log')).toContainText('it says which one');

    await strip(page).locator('[data-it="open"]').click();
    await page.locator('[data-it-rec="6"] [data-it-talk="worker"]').click();
    const read = page.locator('.wb-history-editor');
    await expect(read.locator('.wb-history-head-title')).toHaveText('Job 6 Shorten the first run');
    await expect(read.locator('.wb-history-log')).toContainText('Job 6 is done.');
    await expect(read.locator('.wb-history-ro-bar')).toContainText('cleared from this page');
  });

  test('leave the list the moment a job is over, and the one being read goes on in the history when it is deleted', async ({ page }) => {
    const { main, eight } = web.topics;
    await open(page, eight.worker);
    await expect(listed(page, eight.worker)).toBeVisible();
    web.change({ over: { n: 8, outcome: 'landed' } });
    await expect(strip(page).locator('.it-state')).toHaveText('Over · In main');
    await expect(strip(page).locator('[data-it="list"]')).toHaveCount(0);
    await expect(listed(page, eight.worker).locator('.topic-fold')).toHaveCount(0);
    await expect(page.locator('#log')).toContainText('The error names the file now.');
    await openRightView(page, 'iterate');
    await expect(page.locator('.it-view .it-row')).toHaveClass(/\bon\b/);

    web.change({ drop: [eight.reviewer, eight.worker] });
    const read = page.locator('.wb-history-editor');
    await expect(read.locator('.wb-history-head-title')).toHaveText('Job 8 Name the missing file in the error');
    await expect(read.locator('.wb-history-log')).toContainText('Job 8 is done.');
    await expect(listed(page, eight.worker)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`t=${main}`));
    await read.locator('[data-action-id="back"]').click();
    await expect(strip(page).locator('.it-job')).toHaveText('Job 9 Say why a run was skipped');
  });
});

test.describe('What its jobs took', () => {
  withItsPage();
  const record = (page: Page, n: number) => page.locator(`[data-it-rec="${n}"]`);
  const records = async (page: Page, phone: boolean): Promise<void> => {
    await open(page, web.topics.main, phone);
    await page.locator('.wb-topic-iterate .it-wait').click();
    await expect(page.locator('.it-item[data-it-item="8"] .it-took')).toHaveText(/^took 30 min · agents 3 · turns 3 · tokens 15,000 · cost 1\.0000 USD\s+waited for you 3\d min$/);
    await expect(page.locator('[data-it-total]')).toContainText('agents 2 · turns 2 · tokens 304,000 · cost 4.0000 USD');
  };

  for (const phone of [false, true]) {
    test(`stays open where it is being read while more are done${phone ? ', on a phone too' : ''}`, async ({ page }) => {
      const [from, to] = phone ? [101, 145] : [20, 64];
      web.change({ records: { from, to }, row: { round: from } });
      await records(page, phone);
      await expect(record(page, to)).toBeVisible();
      await page.locator('.it-older').click();
      await expect(record(page, from)).toHaveCount(1);
      const read = record(page, from + 3);
      await read.locator('.it-rec-head').click();
      const why = read.locator('.it-why').first();
      await expect(why).toContainText('That is all.');
      await expect(read.locator('.it-took').first()).toHaveText(/^took 30 min · agents 5 · turns 5 · tokens 271,000 · cost 3\.3500 USD\s*$/);
      await why.scrollIntoViewIfNeeded();
      await why.evaluate((el) => (el.scrollTop = 200));
      const seen = () => read.evaluate((el) => ({ top: Math.round(el.getBoundingClientRect().top), inner: el.querySelector('.it-why')!.scrollTop, count: document.querySelectorAll('[data-it-rec]').length }));
      const was = await seen();
      expect(was.inner).toBe(200);

      web.change({ records: { from: to + 1, to: to + 3 }, row: { round: to } });
      await expect(record(page, to + 3)).toHaveCount(1);
      const now = await seen();
      expect(now).toEqual({ top: expect.any(Number), inner: 200, count: was.count + 3 });
      expect(Math.abs(now.top - was.top)).toBeLessThanOrEqual(1);
      // Nothing in it is wider than what it scrolls in.
      expect(await page.locator('.it-editor .fh-schedule-editor-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    });
  }
});

const next = (page: Page) => page.locator('[data-it-sort] > [data-it-next]');
const row = (page: Page, n: number) => page.locator(`[data-it-next="${n}"]`);
const order = (page: Page) => next(page).evaluateAll((rows) => rows.map((r) => Number((r as HTMLElement).dataset.itNext)));
const list = async (page: Page, phone = false): Promise<void> => {
  await open(page, web.topics.main, phone);
  await page.locator('.wb-topic-iterate .it-main').click();
  await expect(next(page).first()).toBeVisible();
};

/** A window of its own: another of the same person's, or their phone's. */
const inWindow = async (browser: Browser, options: BrowserContextOptions, run: (page: Page) => Promise<void>): Promise<void> => {
  const context = await browser.newContext(options);
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
};
/** With a finger and not a mouse, which some buttons are larger for and others smaller. */
const onPhone = (browser: Browser, run: (page: Page) => Promise<void>) => inWindow(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, run);

test.describe('The list of an iteration', () => {
  withItsPage();

  test('is added to, and sorted by dragging and by the keys', async ({ page }) => {
    await list(page);
    await expect(row(page, 11).locator('[data-it-waits]')).toHaveText('waits for you to accept job 7, which changes the same place');
    expect(await order(page)).toEqual([10, 11, 12]);
    await page.locator('#it-abc123-add').fill('Dark mode for the charts');
    await page.keyboard.press('Enter');
    await expect(row(page, 14)).toContainText('added by you');
    await expect(page.locator('#it-abc123-add')).toHaveValue('');
    expect(await order(page)).toEqual([14, 10, 11, 12]);

    // From the bottom to above the first; dropped below the last it goes to the end.
    const grip = (n: number) => page.locator(`[data-it-grip="${n}"]`);
    const drag = async (n: number, to: { x: number; y: number }): Promise<void> => {
      const from = (await grip(n).boundingBox())!;
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 8 });
    };
    await row(page, 12).scrollIntoViewIfNeeded();
    const first = (await row(page, 14).boundingBox())!;
    await drag(12, { x: first.x + 40, y: first.y + 6 });
    await expect(row(page, 14)).toHaveClass(/is-before/);
    await page.mouse.up();
    await expect.poll(() => order(page)).toEqual([12, 14, 10, 11]);
    const last = (await row(page, 11).boundingBox())!;
    await drag(14, { x: last.x + 40, y: last.y + last.height - 4 });
    await page.mouse.up();
    await expect.poll(() => order(page)).toEqual([12, 10, 11, 14]);

    await grip(14).focus();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await expect.poll(() => order(page)).toEqual([12, 14, 10, 11]);
    await expect(grip(14)).toBeFocused();
    await expect.poll(asked).toEqual([
      'add {"op":"add","text":"Dark mode for the charts"}',
      'move {"op":"move","item":12,"before":14}',
      'move {"op":"move","item":14,"before":null}',
      'move {"op":"move","item":14,"before":11}',
      'move {"op":"move","item":14,"before":10}',
    ]);
  });

  test('has what was crossed off among what is done, which is searched in every word on record', async ({ page }) => {
    await list(page);
    await row(page, 12).locator('[data-it-act="cross"]').click();
    await page.keyboard.type('The charts are going away.');
    await row(page, 12).locator('[data-it-act="cross-off"]').click();
    await expect(row(page, 12)).toHaveCount(0);
    const done = page.locator('[data-it-rec="12"]');
    await expect(done).toContainText('Ruled out');
    await expect(done).toContainText('The charts are going away.');
    await page.locator('[data-it-search]').fill('going AWAY');
    await expect(page.locator('[data-it-rec]')).toHaveCount(1);
    await page.locator('[data-it-search]').fill('three people');
    await expect(page.locator('[data-it-rec="6"]')).toBeVisible();
    await expect(page.locator('[data-it-rec]')).toHaveCount(1);
    await page.locator('[data-it-search]').fill('');
    await expect(page.locator('[data-it-rec]')).toHaveCount(3);
  });

  test('stays where it is read while the iteration goes on, and says so when a job was begun meanwhile', async ({ page }) => {
    await list(page);
    const add = page.locator('#it-abc123-add');
    await add.fill('Half a sent');
    await page.evaluate(() => document.querySelector('[data-it-key="next"]')!.scrollIntoView({ block: 'start' }));
    const top = () => page.evaluate(() => Math.round(document.querySelector('[data-it-key="next"]')!.getBoundingClientRect().top));
    const was = await top();
    // A job above is taken off the list, and a question comes in at the very top.
    web.change({ over: { n: 8, outcome: 'landed' }, asks: [{ id: 1, at: Date.now(), question: 'Which one?', options: [] }], row: { round: 50 } });
    await expect(page.locator('.it-item[data-it-item="8"]')).toHaveCount(0);
    await expect(page.locator('[data-it-asks]')).toHaveCount(1);
    expect(Math.abs((await top()) - was)).toBeLessThanOrEqual(1);
    await expect(add).toHaveValue('Half a sent');
    await expect(add).toBeFocused();

    const [a] = await order(page);
    web.change({ begin: a });
    await expect(page.locator(`[data-it-line="${a}"]`)).toContainText('Being done');
    await expect(row(page, a!)).toHaveCount(0);
  });

  test('leaves the box that is typed in where it is, however little is found and whatever comes in above', async ({ browser }) => {
    await onPhone(browser, async (page) => {
      await list(page, true);
      const box = page.locator('[data-it-search]');
      await box.scrollIntoViewIfNeeded();
      await box.fill('nowhere at all');
      await expect(page.locator('[data-it-part="done"]')).toContainText('Nothing that is done mentions');
      const top = () => box.evaluate((el) => Math.round(el.getBoundingClientRect().top));
      const was = await top();
      await expect(box).toBeFocused();
      web.change({ asks: [{ id: 5, at: Date.now(), question: 'Which one of the two?', options: [] }], records: { from: 30, to: 30 }, row: { round: 90 } });
      await expect(page.locator('[data-it-asks]')).toHaveCount(1);
      expect(Math.abs((await top()) - was)).toBeLessThanOrEqual(1);

      // However long it is, where it stands begins beside its dot.
      web.change({ asks: [], row: { phase: 'rest', wait: { why: 'fruitless', until: Date.now() + 3_600_000 } } });
      const state = page.locator('[data-it-over] .it-state');
      await expect(state).toContainText('The last jobs came to nothing');
      const { dot, text } = await page.locator('.it-over-state').evaluate((el) => ({ dot: el.firstElementChild!.getBoundingClientRect(), text: el.lastElementChild!.getBoundingClientRect() }));
      expect(text.left).toBeGreaterThan(dot.right);
      expect(dot.top).toBeLessThan(text.top + 20);
      web.change({ row: { phase: 'check', wait: { why: 'turn', role: 'reviewer' } } });
    });
  });

  test('is sorted and crossed off with buttons on a phone, in one column, with nothing too small for a finger', async ({ browser }) => {
    await onPhone(browser, async (page) => {
      await page.addInitScript(() => localStorage.setItem('fh_lang', 'zh-CN'));
      web.change({ asks: [{ id: 1, at: Date.now(), question: '用哪个？', options: [] }] });
      await list(page, true);
      const [a, b, ...rest] = await order(page);
      await expect(page.locator(`[data-it-grip="${b}"]`)).toBeHidden();
      await row(page, b!).getByRole('button', { name: '提前' }).click();
      await expect.poll(() => order(page)).toEqual([b, a, ...rest]);
      await row(page, b!).getByRole('button', { name: '移后' }).click();
      await expect.poll(() => order(page)).toEqual([a, b, ...rest]);
      await row(page, b!).getByRole('button', { name: '划掉' }).click();
      await expect(page.locator(`#it-abc123-cross-${b}`)).toBeFocused();
      await page.locator('[data-it-act="candidates"]').click();
      await page.locator('.it-item .it-item-title').first().click();
      web.change({ entry: { n: 60, title: '夜间检查', state: 'rough', source: 'schedule', at: Date.now(), words: '2 个错', task: { id: 'a1b2c3', name: '夜间检查' } }, row: { round: 91 } });
      await expect(row(page, 60).locator('[data-it-task="a1b2c3"]')).toBeVisible();
      const parts = await page.locator('[data-it-over], [data-it-part]').evaluateAll((els) => els.map((el) => ({ part: (el as HTMLElement).dataset.itPart ?? 'over', x: Math.round(el.getBoundingClientRect().x), top: el.getBoundingClientRect().top })));
      expect(parts.map((p) => p.part)).toEqual(['over', 'needs', 'doing', 'next', 'done']);
      expect(new Set(parts.map((p) => p.x)).size).toBe(1);
      expect(parts.map((p) => p.top)).toEqual(parts.map((p) => p.top).sort((x, y) => x - y));
      for (const tab of ['list', 'direction', 'settings']) {
        await page.locator(`.it-editor [data-tab-id="${tab}"]`).click();
        await expect(page.locator('.it-editor .fh-tab-btn[aria-selected="true"]')).toHaveAttribute('data-tab-id', tab);
        await expect(page.locator('.it-editor .it-none', { hasText: '加载中' })).toHaveCount(0);
        await showTimes(page, tab);
        const small = await page.locator('.it-editor').evaluate((editor) =>
          [...editor.querySelectorAll<HTMLElement>('button, a[href], input:not([type="checkbox"]), textarea, label.it-tick, fh-dropdown')]
            .filter((el) => el.checkVisibility() && !el.closest('fh-dropdown > *'))
            // A tap anywhere on the label of a box is one on the box.
            .map((el) => ({ what: `${el.dataset.itAct ?? el.id ?? ''} ${el.className} ${el.textContent?.trim().slice(0, 12)}`, h: Math.round((el.closest('label') ?? el).getBoundingClientRect().height) }))
            .filter((r) => r.h < 44),
        );
        expect(small, tab).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), tab).toBeLessThanOrEqual(0);
      }
    });
    web.change({ asks: [], routines: [] });
  });
});

/** All there is to choose about times, on the tabs that have some. */
async function showTimes(page: Page, tab: string): Promise<void> {
  if (tab === 'list') {
    await page.locator('[data-it-add-when] [data-seg-value="again"]').click();
    const routine = { id: 'weekly', cron: '0 9 * * 1', what: 'Weed the README', verify: 'read it', since: 0 };
    web.change({ routines: [routine], row: { round: 40 } });
    await page.locator('[data-it-act="routine-edit"]').click();
    await page.locator('#it-abc123-routine-weekly-what').fill('Weed all of it');
    // Another window has it otherwise, which this one is not told.
    web.change({ routines: [{ ...routine, cron: '0 18 * * 5' }] });
    await page.locator('[data-it-act="routine-save"]').click();
    await expect(page.locator('[data-it-act="routine-force"]')).toBeVisible();
  }
}

const setting = (page: Page, id: string) => page.locator(`[data-group-item="${id}"]`);
const saveSetting = async (page: Page): Promise<void> => {
  await page.locator('.it-set [data-it-act="save"]').click();
  await expect(page.locator('.it-set')).toHaveCount(0);
};

const settings = async (page: Page, phone = false): Promise<void> => {
  await open(page, web.topics.main, phone);
  await page.locator('.wb-topic-iterate .it-main').click();
  await page.locator('.it-editor [data-tab-id="settings"]').click();
  await expect(page.locator('.it-set-row')).toHaveCount(17);
};

/** The rows that do not have their name, all of it, what is set and the arrow side by side in the row, at any width a phone has. */
const crooked = async (page: Page): Promise<string[]> => {
  const wrong: string[] = [];
  for (const width of [360, 390, 412]) {
    await page.setViewportSize({ width, height: 844 });
    const at = await page.locator('.it-set-row').evaluateAll((rows) =>
      rows.flatMap((row) => {
        const [name, value, arrow] = ['.fh-mgroup-label', '.fh-mgroup-val', '.fh-mgroup-chev'].map((sel) => row.querySelector(sel)!) as [Element, Element, Element];
        const note = row.querySelector('.fh-mgroup-note')?.getBoundingClientRect();
        const all = [name, value, arrow].map((x) => x.getBoundingClientRect());
        const middle = (r: DOMRect): number => (r.top + r.bottom) / 2;
        const id = (row as HTMLElement).dataset.groupItem!;
        const said: string[] = [];
        if (all.some((r) => Math.abs(middle(r) - middle(all[0]!)) > 3) || (note && all.some((r) => r.bottom > note.top + 1))) said.push(`${id}: not on one line`);
        if (all.some((r, i) => i > 0 && r.left < all[i - 1]!.right) || all[2]!.right > row.getBoundingClientRect().right) said.push(`${id}: not side by side`);
        if (all[1]!.width < 24 || all[2]!.width < 12) said.push(`${id}: no room for what is set or for the arrow`);
        if (name.scrollWidth > name.clientWidth) said.push(`${id}: its name is cut`);
        return said;
      }),
    );
    wrong.push(...at.map((w) => `${width}: ${w}`));
  }
  return wrong;
};

const LANGUAGES = [['zh-CN', 390], ['en', 360]] as const;

test.describe('The settings of an iteration', () => {
  withItsPage();

  for (const [lang, width] of LANGUAGES) test(`are little more than one screen of a phone, each opens from the bottom, and nothing in it is too small or out of sight (${lang}, ${width}px)`, async ({ browser }) => {
    await onPhone(browser, async (page) => {
      await page.addInitScript((to) => localStorage.setItem('fh_lang', to), lang);
      await settings(page, true);
      expect.soft(await crooked(page)).toEqual([]);
      await page.setViewportSize({ width, height: 844 });
      const screens = await page.locator('.it-editor .fh-schedule-editor-body').evaluate((el) => el.scrollHeight / el.clientHeight);
      expect(screens).toBeLessThanOrEqual(1.5);
      await expect(page.locator('.it-editor .tp-hint, .it-editor .it-savebar, .it-set-row .fh-mgroup-note')).toHaveCount(0);
      // In the page and in one go: sixteen of them, each pressed from here, are a minute of waiting for a browser elsewhere.
      const seen = await page.evaluate(async () => {
        const unfold: Record<string, string[]> = { look: ['[data-radio-value="cron"]'], hours: ['[data-radio-value="some"]'], merge: ['[data-radio-value="paths"]'], only: ['[data-radio-value="some"]'], worker: ['#it-abc123-worker', '.it-set [data-agent="beta"]', '[data-seg-value="own"]'] };
        const drawn = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0)));
        const press = async (sel: string) => {
          document.querySelector<HTMLElement>(sel)!.click();
          await drawn();
        };
        const wrong: string[] = [];
        const ids = [...document.querySelectorAll<HTMLElement>('.it-set-row')].map((r) => r.dataset.groupItem!);
        for (const id of ids) {
          await press(`[data-group-item="${id}"]`);
          for (const at of unfold[id] ?? []) await press(at);
          const sheet = document.querySelector<HTMLElement>('.fh-sheet')!;
          const at = sheet.getBoundingClientRect();
          for (const x of sheet.querySelectorAll<HTMLElement>('button, a[href], input, textarea')) {
            const { height, left, right } = x.getBoundingClientRect();
            if (!x.checkVisibility()) continue;
            const what = `${id}: ${x.id || x.dataset.segValue || x.className}`;
            if (height < 43.5) wrong.push(`${what} is ${Math.round(height)} high`);
            if (left < at.left || right > at.right) wrong.push(`${what} is from ${Math.round(left)} to ${Math.round(right)}`);
          }
          if (at.top < 0 || Math.abs(at.bottom - innerHeight) > 1) wrong.push(`${id}: from ${at.top} to ${at.bottom}`);
          if (sheet.scrollWidth > sheet.clientWidth || document.documentElement.scrollWidth > innerWidth) wrong.push(`${id}: wider than the page`);
          document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await drawn();
          if (document.querySelector('[data-dialog-action="confirm"]')) await press('[data-dialog-action="confirm"]');
          if (document.querySelector('.fh-sheet')) wrong.push(`${id}: is still there`);
          if ((document.activeElement as HTMLElement).dataset.groupItem !== id) wrong.push(`${id}: the focus did not come back`);
        }
        return { ids: ids.length, wrong };
      });
      expect(seen).toEqual({ ids: 17, wrong: [] });
      expect(asked()).toEqual([]);
    });
  });

  test('are chosen with a tap, and going back asks before it throws away what was typed', async ({ browser }) => {
    await onPhone(browser, async (page) => {
      await settings(page, true);
      await setting(page, 'merge').click();
      await page.locator('[data-radio-value="ask"]').click();
      await expect(page.locator('.fh-sheet')).toHaveCount(0);
      await expect(setting(page, 'merge')).toContainText('Nothing, all waits for me');
      expect(asked()).toEqual(['edit {"settings":{"merge":"ask"}}']);
      const at = page.url();
      await setting(page, 'checks').click();
      await page.locator('#it-abc123-checks').fill('npm test');
      await page.goBack();
      const question = page.locator('.fh-dialog', { hasText: 'Discard the unsaved changes' });
      // On top of the sheet, where it can be answered.
      await question.locator('[data-dialog-action="cancel"]').click();
      await expect(page.locator('#it-abc123-checks')).toHaveValue('npm test');
      await page.goBack();
      await question.locator('[data-dialog-action="confirm"]').click();
      await expect(page.locator('.fh-sheet')).toHaveCount(0);
      expect(page.url()).toBe(at);
      await setting(page, 'checks').click();
      await page.goBack();
      await expect(page.locator('.fh-sheet')).toHaveCount(0);
      await expect(page.locator('.it-set-row')).toHaveCount(17);
    });
  });

  test('go or ask the first time one goes back, also after the page was read again with one of them open', async ({ browser }) => {
    await onPhone(browser, async (page) => {
      await settings(page, true);
      for (const id of ['checks', 'name']) {
        await setting(page, id).click();
        await expect(page.locator('.fh-sheet')).toBeVisible();
        await page.reload();
        await page.locator('.it-editor [data-tab-id="settings"]').click();
        await expect(page.locator('.it-set-row')).toHaveCount(17);
      }
      await setting(page, 'checks').click();
      await expect(page.locator('.fh-sheet')).toBeVisible();
      await page.goBack();
      await expect(page.locator('.fh-sheet')).toHaveCount(0);
      await setting(page, 'checks').click();
      await page.locator('#it-abc123-checks').fill('npm test');
      await page.goBack();
      await page.locator('.fh-dialog', { hasText: 'Discard the unsaved changes' }).locator('[data-dialog-action="confirm"]').click();
      await expect(page.locator('.fh-sheet')).toHaveCount(0);
      await expect(page.locator('.it-set-row')).toHaveCount(17);
    });
  });

  test('are reached and set by keyboard, and a page left with something typed is asked about', async ({ page }) => {
    await settings(page);
    await setting(page, 'main').focus();
    for (const id of ['worker', 'reviewer', 'look', 'hours', 'lines']) {
      await page.keyboard.press('Tab');
      await expect(setting(page, id)).toBeFocused();
    }
    await page.keyboard.press('Enter');
    const window = page.getByRole('dialog', { name: 'At a time' });
    await expect(window.getByRole('radio', { name: '1 job' })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(window).toHaveCount(0);
    await expect(setting(page, 'lines')).toBeFocused();
    await expect(page.getByRole('button', { name: 'At a time 2 jobs' })).toBeVisible();
    await setting(page, 'name').click();
    await page.locator('#it-abc123-name').fill('nightly');
    let asks = 0;
    page.on('dialog', (d) => {
      expect(d.type()).toBe('beforeunload');
      asks++;
      void d.dismiss();
    });
    await page.evaluate(() => void setTimeout(() => location.reload()));
    await expect.poll(() => asks).toBe(1);
    await expect(page.locator('#it-abc123-name')).toHaveValue('nightly');
    await page.keyboard.press('Enter');
    await expect(page.locator('.it-editor .fh-schedule-editor-title')).toHaveText('nightly');
  });
});

const long = 'a-word-that-goes-on-and-on/'.repeat(6);
const TOLD = {
  short: { name: 'a', settings: { quotaFloor: 5, setup: 'x', checks: ['x'], after: 'x', only: ['a'] } },
  long: {
    name: long.slice(0, 100),
    settings: {
      look: { when: 'cron', cron: '0 9 * * 1,3,5; 30 14 * * 2,4' }, hours: { from: '22:00', to: '06:30', days: [1, 2, 4, 5] }, verify: 'none', merge: 'paths', paths: Array.from({ length: 50 }, (_, i) => `src/${i}`),
      only: [long], rules: { work: long, check: long }, setup: long, checks: [long, long], after: long,
    },
  },
};

test.describe('The rows of its settings', () => {
  withItsPage();

  for (const [lang] of LANGUAGES) test(`have a line each on a phone, however short or long what is set, and what is said about it under that (${lang})`, async ({ browser }) => {
    for (const [which, told] of Object.entries(TOLD))
      await onPhone(browser, async (page) => {
        await page.addInitScript((to) => localStorage.setItem('fh_lang', to), lang);
        await page.route(/\/api\/iterate\/one\?/, async (route) => {
          const response = await route.fetch();
          const json = await response.json();
          json.detail.row.name = told.name;
          Object.assign(json.detail.settings, told.settings);
          json.detail.roles.main = { ...json.detail.roles.main, problem: long };
          json.detail.roles.worker = { choice: { follow: false, agent: 'beta', model: long, effort: 'xhigh' }, now: { agent: 'beta' } };
          await route.fulfill({ response, json });
        });
        await settings(page, true);
        await expect(setting(page, 'setup')).toContainText(told.settings.setup);
        await expect(setting(page, 'main').locator('.fh-mgroup-note')).toContainText(long);
        expect([which, ...(await crooked(page))]).toEqual([which]);
      });
  });
});

test.describe('Two windows on an iteration', () => {
  withItsPage();
  const besides = (browser: Browser, run: (other: Page) => Promise<void>) => inWindow(browser, { viewport: { width: 1440, height: 900 } }, run);

  test('have the list at once: neither loses what it is at, and what both do to the order counts', async ({ page, browser }) => {
    await besides(browser, async (other) => {
      await Promise.all([list(page), list(other)]);
      const before = await order(page);
      const [a, b, c] = before as [number, number, number];

      // One is writing why, has another open and drags a third, while the other window adds and sorts.
      await row(page, a).locator('[data-it-act="cross"]').click();
      await page.keyboard.type('Half a reas');
      await row(page, b).locator('.it-item-title').click();
      await expect(row(page, b).locator('[data-it-whole]')).toContainText('src/');
      const grip = page.locator(`[data-it-grip="${c}"]`);
      await grip.scrollIntoViewIfNeeded();
      const at = (await grip.boundingBox())!;
      await page.mouse.move(at.x + 8, at.y + 8);
      await page.mouse.down();
      const top = (await row(page, a).boundingBox())!;
      await page.mouse.move(top.x + 40, top.y + 4, { steps: 6 });

      await other.locator('#it-abc123-add').fill('From the other window');
      await other.locator('[data-it-act="add"]').click();
      await expect(other.locator('[data-it-next]', { hasText: 'From the other window' })).toHaveCount(1);
      await expect(page.locator('[data-it-part="next"] .it-count')).toHaveText('3');
      expect(await order(page)).toEqual(before);
      await page.mouse.up();
      await expect(page.locator('[data-it-next]', { hasText: 'From the other window' })).toHaveCount(1);
      const added = Number(await page.locator('[data-it-next]', { hasText: 'From the other window' }).getAttribute('data-it-next'));
      // Both went through: what the other added is there, and mine is before the one it was dropped on.
      expect(await order(page)).toEqual([added, c, a, b]);
      await expect(page.locator(`#it-abc123-cross-${a}`)).toHaveValue('Half a reas');
      await expect(row(page, b).locator('[data-it-whole]')).toBeVisible();
    });
  });

  test('hear of an order that was changed in the other, which no row tells', async ({ page, browser }) => {
    await besides(browser, async (other) => {
      await Promise.all([list(page), list(other)]);
      const [a, b, ...rest] = await order(page);
      await page.locator(`[data-it-grip="${b}"]`).focus();
      await page.keyboard.press('ArrowUp');
      await expect.poll(() => order(other), { timeout: 15_000 }).toEqual([b, a, ...rest]);
    });
  });

  test('tell whoever comes second that a job was crossed off, and give back what they wrote about it', async ({ page, browser }) => {
    await besides(browser, async (other) => {
      await Promise.all([list(page), list(other)]);
      const [a] = await order(page);
      await row(page, a!).locator('[data-it-act="cross"]').click();
      await page.keyboard.type('Half a reas');
      await other.locator(`[data-it-next="${a}"] [data-it-act="cross"]`).click();
      await other.locator('[data-it-act="cross-off"]').click();
      await expect(page.locator('.it-noticebar')).toContainText('Half a reas');
      await expect(row(page, a!)).toHaveCount(0);
    });
  });

  test('do not write over the direction of each other: whoever saves last is asked', async ({ page, browser }) => {
    await besides(browser, async (other) => {
      await Promise.all([list(page), list(other)]);
      for (const p of [page, other]) await p.locator('.it-editor [data-tab-id="direction"]').click();
      await page.locator('textarea[name=direction]').fill('Mine');
      await other.locator('textarea[name=direction]').fill('Theirs');
      await other.locator('[data-it-page="direction"] [data-it-act="save"]').click();
      await expect(other.locator('[data-it-page="direction"] .it-savenote')).toContainText('You changed it');
      await page.locator('[data-it-page="direction"] [data-it-act="save"]').click();
      await expect(page.locator('[data-it-page="direction"]')).toContainText('It was changed while you were writing.');
      await expect(page.locator('textarea[name=direction]')).toHaveValue('Mine');
      await page.locator('[data-it-page="direction"] [data-it-act="reload"]').click();
      await expect(page.locator('textarea[name=direction]')).toHaveValue('Theirs');
    });
  });

  test('do not write over the settings of each other: whoever saves last changes only what they changed', async ({ page, browser }) => {
    await besides(browser, async (other) => {
      await Promise.all([list(page), list(other)]);
      for (const p of [page, other]) await p.locator('.it-editor [data-tab-id="settings"]').click();
      for (const p of [page, other]) await setting(p, 'rules').click();
      await page.locator('#it-abc123-workRule').fill('Run the tests.');
      await other.locator('#it-abc123-checkRule').fill('Try it at 390 px.');
      await saveSetting(other);
      await expect(setting(other, 'rules')).toContainText('Reviewer');
      await page.locator('.it-set [data-it-act="save"]').click();
      await expect(page.locator('.it-set')).toContainText('It was just changed elsewhere');
      await expect(page.locator('.it-set')).toContainText('For every check: Try it at 390 px.');
      await expect(page.locator('#it-abc123-checkRule')).toHaveValue('Try it at 390 px.');
      await expect(page.locator('#it-abc123-workRule')).toHaveValue('Run the tests.');
      await saveSetting(page);
      await expect(setting(page, 'rules')).toContainText('Worker, Reviewer');
      expect(asked().at(-1)).toContain('"rules":{"work":"Run the tests.","check":"Try it at 390 px."}');

      // The same of a choice, which is saved as it is taken.
      for (const p of [page, other]) await setting(p, 'check').click();
      await other.locator('[data-radio-value="none"]').click();
      await expect(setting(other, 'check')).toContainText('None');
      await page.locator('[data-radio-value="some"]').click();
      await expect(page.locator('[data-radio-value="some"]')).toContainText('Just changed elsewhere to “None”');
      await page.locator('[data-radio-value="some"]').click();
      await expect(page.locator('.it-set')).toHaveCount(0);
      await expect(setting(page, 'check')).toContainText('Not the simple ones');
    });
  });
});

test.describe('The form of an iteration', () => {
  withItsPage();

  test('finds the project by clicking through its folders and each agent on its card, by keyboard too', async ({ page }) => {
    await open(page, web.topics.main);
    await openRightView(page, 'iterate');
    await page.locator('.wb-secondary [data-action-id="iterate.new"]').click();
    const form = page.locator('.it-form');
    await form.locator('.wd-open', { hasText: 'not-a-repo' }).click();
    await expect(form.locator('.wd-crumb.cur')).toHaveText('not-a-repo');
    // The rows it was on are gone; the first of the new ones has the focus.
    await expect(form.locator('.wd-open').first()).toBeFocused();
    await form.locator('.wd-crumb', { hasText: '/' }).first().click();
    await expect(form.locator('.wd-err')).toContainText('no such directory');
    await expect(form.locator('.wd-crumb.cur')).toHaveText('not-a-repo');
    await form.locator('.wd-up').click();
    await expect(form.locator('.wd-err')).toHaveCount(0);
    await form.locator('.wd-row', { hasText: 'not-a-repo' }).locator('.wd-choose').click();
    await expect(form.locator('.wd-path')).toHaveText('/home/me/projects/not-a-repo');
    await expect(form.locator('.wd-row')).toHaveCount(0);

    // The directory is all it takes: the button is in sight, and the name is the directory's.
    await expect(page.locator('[data-it-act="create"]')).toBeInViewport({ ratio: 1 });
    await expect(setting(page, 'name')).toContainText('not-a-repo');
    await expect(setting(page, 'worker')).toContainText('Default · alpha');
    await setting(page, 'worker').focus();
    await page.keyboard.press('Enter');
    const worker = page.getByRole('dialog', { name: 'Worker' });
    await page.locator('#it-new-worker').focus();
    await page.keyboard.press('Enter');
    await expect(worker.locator('.agent-card.def')).toHaveText(/Follow the default \(alpha\)/);
    await worker.locator('[data-agent="beta"]').focus();
    await page.keyboard.press('Space');
    await expect(worker.locator('.ap-chosen')).toHaveText('beta');
    await expect(page.locator('#it-new-worker')).toBeFocused();
    await expect(worker.locator('.agent-card')).toHaveCount(0);
    await saveSetting(page);
    await expect(setting(page, 'worker')).toBeFocused();
    await expect(setting(page, 'worker')).toContainText('beta');
    await setting(page, 'name').click();
    await page.locator('#it-new-name').fill('first');
    await page.keyboard.press('Enter');
    await expect(setting(page, 'name')).toContainText('first');
    expect(asked()).toEqual([]);

    await page.locator('[data-it-act="create"]').click();
    await expect(page.locator('.it-noticebar')).toContainText('is not in a git repository');
    expect(asked()).toHaveLength(1);
    expect(JSON.parse(asked()[0]!.slice('new '.length))).toMatchObject({
      dir: '/home/me/projects/not-a-repo',
      name: 'first',
      roles: { main: { follow: true }, worker: { follow: false, agent: 'beta' }, reviewer: { follow: true } },
    });
  });

  for (const [lang] of LANGUAGES) test(`is the directory, the direction and a line for each setting on a phone, with the button in sight (${lang})`, async ({ browser }) => {
    await onPhone(browser, async (page) => {
      await page.addInitScript((to) => localStorage.setItem('fh_lang', to), lang);
      await open(page, web.topics.main, true);
      await page.locator('.wb-topic-secondary-btn').click();
      await page.locator('.wb-secondary .wb-stack-tab[data-tab-id="iterate"]').click();
      await page.locator('.wb-secondary [data-action-id="iterate.new"]').click();
      await expect(page.locator('.it-form .it-set-row')).toHaveCount(17);
      expect.soft(await crooked(page)).toEqual([]);
      for (const width of [360, 390, 412]) {
        await page.setViewportSize({ width, height: 844 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), String(width)).toBeLessThanOrEqual(0);
        await expect(page.locator('[data-it-act="create"]')).toBeInViewport({ ratio: 1 });
      }
      await setting(page, 'check').click();
      await page.locator('.fh-sheet [data-radio-value="some"]').click();
      await expect(page.locator('.fh-sheet')).toHaveCount(0);
      await setting(page, 'checks').click();
      await page.locator('#it-new-checks').fill('npm test');
      await page.goBack();
      await page.locator('.fh-dialog-foot [data-dialog-action="confirm"]').click();
      await expect(page.locator('.fh-sheet')).toHaveCount(0);
      await expect(setting(page, 'check')).toHaveClass(/\bis-own\b/);
      await expect(setting(page, 'checks')).not.toHaveClass(/\bis-own\b/);
      expect(asked()).toEqual([]);
    });
  });
});
