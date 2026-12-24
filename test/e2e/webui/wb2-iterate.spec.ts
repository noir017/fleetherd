import type { Page } from '@playwright/test';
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
    // A section of its own while it is on, at rest until the next round too; not while it is paused.
    const groups = page.locator('.wb-sidebar .wb-topics-grp');
    await expect(groups).toContainText(['Iterations 1']);
    web.change({ row: { phase: 'rest', wait: { why: 'none', until: Date.now() + 3_600_000 } } });
    await expect(page.locator(`.wb-sidebar [data-topic="${web.topics.main}"] .topic-iterate`)).toContainText('Found nothing worth doing');
    await expect(groups).toContainText(['Iterations 1']);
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
    await expect(item(7)).toHaveCount(0);
    await expect(page.locator('.wb-topic-iterate .it-wait')).toHaveCount(0);

    await page.locator('.it-editor [data-tab-id="records"]').click();
    await expect(page.locator('.it-rec')).toHaveCount(2);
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
    await expect(tab).toHaveAttribute('data-tab-id', 'results');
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
    web.change({ row: { status: 'running', phase: 'rest', wait: { why: 'none', until: Date.now() + 1_800_000 } } });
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
    for (const tab of ['results', 'direction', 'status', 'records', 'settings']) {
      await page.locator(`.it-editor [data-tab-id="${tab}"]`).click();
      await expect(page.locator('.it-editor .fh-tab-btn[aria-selected="true"]')).toHaveAttribute('data-tab-id', tab);
      await fits(tab);
      if (tab !== 'records') continue;
      await page.locator('[data-it-rec="6"] .it-rec-head').click();
      await expect(page.locator('[data-it-rec="6"] .it-course')).toContainText('退回');
      await fits('a record');
    }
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
    await strip(page).locator('[data-it="results"]').click();
    const item = page.locator('.it-item[data-it-item="8"]');
    await expect(item).toHaveClass(/is-open/);
    await expect(page.locator('.it-item[data-it-item="7"] .it-talk')).toHaveCount(0);
    await item.locator('[data-it-talk="reviewer"]').click();
    await expect(page).toHaveURL(new RegExp(`t=${eight.reviewer}`));
    await expect(page.locator('#log')).toContainText('it says which one');

    await strip(page).locator('[data-it="open"]').click();
    await page.locator('.it-editor [data-tab-id="records"]').click();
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
    await expect(strip(page).locator('[data-it="results"]')).toHaveCount(0);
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
    await page.locator('.it-editor [data-tab-id="records"]').click();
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

    const worker = form.locator('[data-role="worker"]');
    await expect(worker.locator('.ap-chosen')).toHaveText('Follow the default (alpha)');
    await page.locator('#it-new-worker').focus();
    await page.keyboard.press('Enter');
    await expect(worker.locator('.agent-card.def')).toHaveText(/Follow the default \(alpha\)/);
    // A redraw of the form in between (the name below) leaves it open.
    await form.locator('.it-rest summary').click();
    await page.locator('#it-new-name').fill('first');
    await expect(worker.locator('[data-agent="beta"]')).toBeVisible();
    await worker.locator('[data-agent="beta"]').focus();
    await page.keyboard.press('Space');
    await expect(worker.locator('.ap-chosen')).toHaveText('beta');
    await expect(page.locator('#it-new-worker')).toBeFocused();
    await expect(worker.locator('.agent-card')).toHaveCount(0);

    await page.locator('[data-it-act="create"]').click();
    await expect(page.locator('.it-noticebar')).toContainText('is not in a git repository');
    expect(asked()).toHaveLength(1);
    expect(JSON.parse(asked()[0]!.slice('new '.length))).toMatchObject({
      dir: '/home/me/projects/not-a-repo',
      name: 'first',
      roles: { main: { follow: true }, worker: { follow: false, agent: 'beta' }, reviewer: { follow: true } },
    });
  });
});
