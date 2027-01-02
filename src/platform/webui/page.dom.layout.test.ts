import { describe, it, expect } from 'vitest';
import {
  renderPage,
  tick,
  until,
  sync,
  message,
  face,
  open,
  type Harness,
} from './page.dom.test-helpers.js';
import { STYLE_SOURCE } from './page.test-helpers.js';

describe('webui page: workbench responsive layout (desktop, tablet, mobile)', () => {
  it('mounts the three-part workbench shell by default on desktop (>= 1024px) without any dev flag', async () => {
    const h = await open({ width: 1280, height: 800 });
    await h.emit(sync('a1b2c3d4', [message('m1', '<p>hello</p>')], ['a1b2c3d4', 'b2c3d4e5']));

    const root = h.el('workbench-root');
    expect(root.hidden).toBe(false);
    expect(root.dataset.wbMode).toBe('desktop');
    expect(h.doc.documentElement.dataset.workbench).toBeUndefined();
    expect(h.doc.querySelector('.wb-shell')).not.toBeNull();
    expect((h.doc.querySelector('.wb-shell') as HTMLElement).hidden).toBe(false);
    expect(h.doc.querySelector('.wb-activity-bar')).not.toBeNull();
    expect(h.doc.querySelector('.wb-sidebar')).not.toBeNull();
    expect(h.doc.querySelector('.wb-editor-area')).not.toBeNull();
    expect(h.doc.querySelector('.wb-status-bar')).not.toBeNull();
    expect(h.el('log').textContent).toContain('hello');
    expect(h.rows()).toBe(2);
    expect(h.doc.activeElement).toBe(h.el('input'));
  });

  it('uses drawer mode with backdrop on tablet (640-1023px) and closes drawer on backdrop click', async () => {
    const h = await open({ width: 800, height: 900 });
    await h.emit(sync('a1b2c3d4', [message('m1', '<p>tablet</p>')], ['a1b2c3d4']));

    expect(h.el('workbench-root').dataset.wbMode).toBe('tablet');
    const backdrop = h.doc.querySelector('.wb-drawer-backdrop') as HTMLElement;
    expect(backdrop).not.toBeNull();
    expect(backdrop.hidden).toBe(true);
    expect((h.doc.querySelector('.wb-sidebar') as HTMLElement).hidden).toBe(true);

    await h.click('.wb-activity-item[data-activity-id="topics"]');
    expect(backdrop.hidden).toBe(false);

    backdrop.click();
    await tick();
    expect(backdrop.hidden).toBe(true);
    expect((h.doc.querySelector('.wb-sidebar') as HTMLElement).hidden).toBe(true);
  });

  it('uses slide-out sidebar drawer on mobile (< 640px) with topic view as main screen', async () => {
    const h = await open({ width: 390, height: 844 });
    await h.emit(sync('a1b2c3d4', [message('m1', '<p>mobile</p>')], ['a1b2c3d4', 'b2c3d4e5']));

    const root = h.el('workbench-root');
    expect(root.dataset.wbMode).toBe('mobile');
    const shellEl = h.doc.querySelector('.wb-shell') as HTMLElement;
    expect(shellEl.hidden).toBe(false);
    expect(h.doc.querySelector('.wb-stack')).toBeNull();
    expect(h.el('log').textContent).toContain('mobile');
    expect(h.doc.activeElement).not.toBe(h.el('input'));

    const backdrop = h.doc.querySelector('.wb-drawer-backdrop') as HTMLElement;
    expect(backdrop.hidden).toBe(true);
    expect(shellEl.classList.contains('is-sidebar-open')).toBe(false);

    await h.click('#expand-sidebar');
    expect(shellEl.classList.contains('is-sidebar-open')).toBe(true);
    expect(backdrop.hidden).toBe(false);
    const tabBar = h.doc.querySelector('.wb-stack-tabbar') as HTMLElement;
    expect(tabBar).not.toBeNull();
    expect(tabBar.hidden).toBe(false);
    const tabIds = Array.from(tabBar.querySelectorAll('.wb-stack-tab')).map((el) =>
      el.getAttribute('data-tab-id'),
    );
    // Changes and scheduled tasks open in the right-hand drawer, so their way in is the topic header.
    expect(tabIds).toEqual(['topics', 'starred', 'skills', 'history', 'more']);
    expect((h.doc.querySelector('.wb-activity-bar') as HTMLElement).inert).toBe(true);
    expect((h.doc.querySelector('.wb-activity-bar--secondary') as HTMLElement).inert).toBe(true);

    // Topics actions (+, mark all read, clear) live in the drawer title bar, not a separate row.
    const headActionIds = Array.from(
      h.doc.querySelectorAll('.wb-sidebar-head > .wb-part-actions button[data-action-id]'),
    ).map((el) => el.getAttribute('data-action-id'));
    expect(headActionIds).toEqual(['topics.new', 'topics.markAllRead', 'topics.clearUnstarred']);
    expect((h.doc.querySelector('.wb-topics-head') as HTMLElement).hidden).toBe(true);

    await h.click('.wb-stack-tab[data-tab-id="more"]');
    const moreNav = Array.from(
      h.doc.querySelectorAll<HTMLElement>('.wb-stack-more .fh-mgroup:first-of-type [data-group-item]'),
    ).map((el) => el.dataset.groupItem);
    // History is a tab of the bar, so More does not list it a second time.
    expect(moreNav).toEqual(['settings']);
    await h.click('.wb-stack-tab[data-tab-id="topics"]');

    await h.click('.wb-sidebar [data-topic="b2c3d4e5"]');
    expect(shellEl.classList.contains('is-sidebar-open')).toBe(false);
    expect(backdrop.hidden).toBe(true);
    expect(h.doc.activeElement).not.toBe(h.el('input'));

    await h.click('#expand-sidebar');
    expect(shellEl.classList.contains('is-sidebar-open')).toBe(true);
    // The drawer marks the topic on screen, and the phone's rules keep that row highlighted
    // (jsdom does not apply the stylesheet, so this reads its text).
    expect(h.doc.querySelector('.wb-sidebar [data-topic="b2c3d4e5"]')?.classList.contains('on')).toBe(true);
    expect(h.doc.querySelector('.wb-sidebar [data-topic="a1b2c3d4"]')?.classList.contains('on')).toBe(false);
    for (const row of [
      '.wb-root[data-wb-mode="mobile"] .wb-topics-list .wb-topic-row.on',
      '.wb-history-view .hist-item.on',
      '.fh-schedules-view .sched-row.on',
    ]) {
      const rules = STYLE_SOURCE.split(row + '{').slice(1).map((rest) => rest.slice(0, rest.indexOf('}')));
      expect(rules.length, row).toBeGreaterThan(0);
      for (const rule of rules) expect(rule, row).toContain('background:var(--fh-sel)');
    }
    backdrop.click();
    await tick();
    expect(shellEl.classList.contains('is-sidebar-open')).toBe(false);
    expect(backdrop.hidden).toBe(true);
  });

  it('keeps the way back to the topic list on a phone after the last tab is closed', async () => {
    const h = await open({ width: 390, height: 844 });
    await h.emit(sync('a1b2c3d4', [message('m1', '<p>mobile</p>')], ['a1b2c3d4', 'b2c3d4e5']));
    const shellEl = h.doc.querySelector('.wb-shell') as HTMLElement;
    expect(shellEl.classList.contains('is-single-topic')).toBe(true);

    await h.click('.wb-group-head .wb-tab-close');
    expect(h.doc.querySelector('.wb-topic-editor')).toBeNull();
    expect(shellEl.classList.contains('is-single-topic')).toBe(false);

    await h.click('.wb-group-head .wb-group-mobile-menu');
    expect(shellEl.classList.contains('is-sidebar-open')).toBe(true);
    await h.click('.wb-sidebar [data-topic="b2c3d4e5"]');
    expect(h.doc.querySelector('.wb-topic-editor')).not.toBeNull();
  });

  it('opens the right-hand drawer from the topic header on a phone, with the tools beside it and nothing else', async () => {
    const h = await open({ width: 390, height: 844, replies: { 'api/schedules': { enabled: true, tasks: [] } } });
    await h.emit(sync('a1b2c3d4', [message('m1', '<p>mobile</p>')], ['a1b2c3d4', 'b2c3d4e5']));
    const shellEl = h.doc.querySelector('.wb-shell') as HTMLElement;
    const backdrop = h.doc.querySelector('.wb-drawer-backdrop') as HTMLElement;

    const toggle = (): HTMLButtonElement => h.doc.querySelector<HTMLButtonElement>('.wb-topic-side .wb-topic-secondary-btn')!;
    expect(toggle()).not.toBeNull();
    expect((h.doc.querySelector('.wb-topic-side') as HTMLElement).hidden).toBe(false);
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    // One toggle for the whole right side, as the desktop's corner has, not a button per view.
    expect(h.doc.querySelectorAll('.wb-topic-side button')).toHaveLength(1);
    expect(h.doc.querySelector('.wb-topic-tools [data-tool-id="changes"]')).toBeNull();
    // The topic's actions are on its row in the drawer; the phone's header hides its ⋯ (jsdom does not
    // apply the stylesheet, so this reads its text).
    expect(STYLE_SOURCE).toMatch(/\.wb-root\[data-wb-mode="mobile"\] \.wb-topic-more\s*\{\s*display:\s*none;/);

    await h.click('.wb-topic-secondary-btn');
    await tick();
    expect(shellEl.classList.contains('is-secondary-open')).toBe(true);
    expect(shellEl.classList.contains('is-sidebar-open')).toBe(false);
    expect(backdrop.hidden).toBe(false);
    expect(toggle().getAttribute('aria-pressed')).toBe('true');

    // The drawer has the left one's layout: a title, and a bottom bar to move between its views.
    const rightBar = h.doc.querySelector('.wb-secondary .wb-stack-tabbar') as HTMLElement;
    expect(rightBar.hidden).toBe(false);
    expect(h.doc.querySelector<HTMLElement>('.wb-secondary .wb-part-tabs')!.hidden).toBe(true);
    expect(Array.from(rightBar.querySelectorAll<HTMLElement>('.wb-stack-tab')).map((el) => el.dataset.tabId)).toEqual([
      'changes',
      'schedules',
      'schedule-sessions',
      'notifications',
    ]);
    expect(rightBar.querySelector('.wb-stack-tab.is-active')?.getAttribute('data-tab-id')).toBe('changes');
    await h.click('.wb-secondary .wb-stack-tab[data-tab-id="schedules"]');
    expect(shellEl.classList.contains('is-secondary-open')).toBe(true);
    expect(rightBar.querySelector('.wb-stack-tab.is-active')?.getAttribute('data-tab-id')).toBe('schedules');

    // The left drawer and the right one never show together.
    await h.click('#expand-sidebar');
    expect(shellEl.classList.contains('is-sidebar-open')).toBe(true);
    expect(shellEl.classList.contains('is-secondary-open')).toBe(false);

    // Opened again, the right side comes back on the view it last showed.
    await h.click('.wb-topic-secondary-btn');
    await tick();
    expect(shellEl.classList.contains('is-secondary-open')).toBe(true);
    expect(rightBar.querySelector('.wb-stack-tab.is-active')?.getAttribute('data-tab-id')).toBe('schedules');
    await h.click('.wb-topic-secondary-btn');
    await tick();
    expect(shellEl.classList.contains('is-secondary-open')).toBe(false);
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    await h.click('.wb-topic-secondary-btn');
    await tick();
    backdrop.click();
    await tick();
    expect(shellEl.classList.contains('is-secondary-open')).toBe(false);
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
  });
});

describe('webui page: workbench activity bar and built-in views', () => {
  it('populates the activity bar from ContributionRegistry and switches sidebar views', async () => {
    const h = await open({
      width: 1280,
      height: 800,
      replies: {
        'api/history': { enabled: true, sessions: [], more: false },
        'api/schedules': { enabled: true, tasks: [] },
        'api/skills': { enabled: true, skills: [] },
      },
    });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));

    const items = (bar: string): (string | null)[] =>
      Array.from(h.doc.querySelectorAll(`${bar} .wb-activity-item`)).map((el) => el.getAttribute('data-activity-id'));
    // Each bar holds the activities of its own side bar: the left one's, and the right one's mirrored.
    expect(items('.wb-activity-bar:not(.wb-activity-bar--secondary)')).toEqual([
      'topics',
      'starred',
      'skills',
      'history',
      'settings',
    ]);
    expect(items('.wb-activity-bar--secondary')).toEqual(['changes', 'schedules', 'schedule-sessions', 'notifications']);

    const topicsBtn = h.doc.querySelector('.wb-activity-item[data-activity-id="topics"]') as HTMLElement;
    const historyBtn = h.doc.querySelector('.wb-activity-item[data-activity-id="history"]') as HTMLElement;
    expect(topicsBtn.classList.contains('is-active')).toBe(true);

    historyBtn.click();
    await tick();
    expect(historyBtn.classList.contains('is-active')).toBe(true);
    expect(topicsBtn.classList.contains('is-active')).toBe(false);

    // Clicking the active activity again collapses the sidebar.
    historyBtn.click();
    await tick();
    expect((h.doc.querySelector('.wb-sidebar') as HTMLElement).hidden).toBe(true);

    // Clicking Topics re-opens the sidebar on the Topics view.
    topicsBtn.click();
    await tick();
    expect((h.doc.querySelector('.wb-sidebar') as HTMLElement).hidden).toBe(false);
    expect(topicsBtn.classList.contains('is-active')).toBe(true);
  });

  it('opens scheduled tasks in the right-hand side bar beside the topic list, and closes it on a second click', async () => {
    const h = await open({ width: 1280, height: 800, replies: { 'api/schedules': { enabled: true, tasks: [] } } });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4', 'b2c3d4e5']));
    const sidebar = h.doc.querySelector('.wb-sidebar') as HTMLElement;
    const secondary = h.doc.querySelector('.wb-secondary') as HTMLElement;
    const topicsBtn = h.doc.querySelector('.wb-activity-item[data-activity-id="topics"]') as HTMLElement;
    const rightBar = h.doc.querySelector('.wb-activity-bar--secondary') as HTMLElement;
    const schedBtn = rightBar.querySelector('[data-activity-id="schedules"]') as HTMLElement;
    expect(secondary.hidden).toBe(true);
    expect(schedBtn.classList.contains('is-active')).toBe(false);

    // The right side is closed until the toggle at the top-right of the editor area opens it, bar and side
    // bar at once; open, the toggle sits atop the bar, above Changes, and closes both again.
    expect(rightBar.hidden).toBe(true);
    const cornerToggle = (): HTMLButtonElement | null => h.doc.querySelector('.wb-group-head .wb-group-bar-toggle');
    const barToggle = rightBar.querySelector('.wb-activity-bar-toggle') as HTMLButtonElement;
    expect(cornerToggle()?.getAttribute('aria-pressed')).toBe('false');
    cornerToggle()!.click();
    await tick();
    expect(rightBar.hidden).toBe(false);
    expect(secondary.hidden).toBe(false);
    expect(cornerToggle()).toBeNull();
    expect(barToggle.nextElementSibling?.getAttribute('data-activity-id')).toBe('changes');
    expect(barToggle.getAttribute('aria-pressed')).toBe('true');
    barToggle.click();
    await tick();
    expect(rightBar.hidden).toBe(true);
    expect(secondary.hidden).toBe(true);
    expect(cornerToggle()).not.toBeNull();
    cornerToggle()!.click();
    await tick();

    schedBtn.click();
    await tick();
    expect(secondary.hidden).toBe(false);
    expect(secondary.querySelector('.wb-secondary-head .wb-part-title')?.textContent).toBe('Scheduled');
    expect(secondary.querySelector<HTMLElement>('.wb-part-tabs')!.hidden).toBe(true);
    // 1280 − 2 × 52 − 264 − 640: the right side bar gives way so the topic list can stay.
    expect(secondary.style.width).toBe('272px');
    expect(sidebar.hidden).toBe(false);
    expect(sidebar.querySelector('[data-topic="b2c3d4e5"]')).not.toBeNull();
    expect(topicsBtn.classList.contains('is-active')).toBe(true);
    expect(schedBtn.classList.contains('is-active')).toBe(true);
    // The header button is the phone's way in; here the activity bar is, and the stylesheet hides it
    // everywhere but the phone (jsdom does not apply the stylesheet, so this reads its text).
    expect(STYLE_SOURCE).toMatch(/\.wb-group-side,\s*\.wb-topic-side\s*\{\s*display:\s*none;/);
    expect(STYLE_SOURCE).toMatch(/\.wb-root\[data-wb-mode="mobile"\] \.wb-topic-side:not\(\[hidden\]\)\s*\{\s*display:\s*inline-flex;/);

    // Switching topics leaves it open.
    await h.click('.wb-sidebar [data-topic="b2c3d4e5"]');
    expect(secondary.hidden).toBe(false);

    schedBtn.click();
    await tick();
    expect(secondary.hidden).toBe(true);
    expect(rightBar.hidden).toBe(true);
    expect(sidebar.hidden).toBe(false);
    expect(schedBtn.classList.contains('is-active')).toBe(false);
  });

  it('lists the skill searches under Notifications on the right, counting new ones on the bell alone', async () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const h = await open({
      width: 1280,
      height: 800,
      replies: {
        '/api/skills': { enabled: true, skills: [] },
        '/api/skills/searches': {
          enabled: true,
          searches: { misses: [{ at, query: 'payments-api', agent: 'ag', hits: [] }], unread: [] },
        },
      },
      // This browser has been here before and seen nothing yet, so the miss is new to it.
      storage: { 'plugin:notifications:notifications_seen_v1': '[]' },
    });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    const rightBar = h.doc.querySelector('.wb-activity-bar--secondary') as HTMLElement;
    const bell = (): HTMLElement => rightBar.querySelector('[data-activity-id="notifications"]') as HTMLElement;
    const cornerToggle = (): HTMLButtonElement | null => h.doc.querySelector('.wb-group-head .wb-group-bar-toggle');
    await until('the bell counts the miss', () => bell()?.querySelector('.wb-badge')?.textContent === '1');
    // A hint for a skill worth writing is not something waiting on the person: the corner stays dark.
    expect(cornerToggle()).not.toBeNull();
    expect(cornerToggle()!.querySelector('.wb-badge-dot')).toBeNull();

    cornerToggle()!.click();
    await tick();
    bell().click();
    await tick();
    const secondary = h.doc.querySelector('.wb-secondary') as HTMLElement;
    expect(secondary.querySelector('.wb-secondary-head .wb-part-title')?.textContent).toBe('Notifications');
    await until('the miss is listed', () => secondary.querySelector('.fh-notif-title')?.textContent === 'payments-api');
    expect(secondary.querySelector('.fh-notif-group-title')?.textContent).toBe('Searches that found nothing');
    expect(secondary.querySelector('.fh-notif-meta')?.textContent).toBe('5m · ag');
    expect(secondary.querySelector('.fh-notif-item')?.classList.contains('is-new')).toBe(true);
    await until('seen once shown', () => !bell().querySelector('.wb-badge'));
    expect(JSON.parse(h.window.localStorage.getItem('plugin:notifications:notifications_seen_v1') ?? 'null')).toHaveLength(1);
  });

  it('puts the file tree on the left bar when the file window is on, and nowhere when it is off', async () => {
    const off = await open({ width: 1280, height: 800 });
    await off.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    expect(off.doc.querySelector('.wb-activity-item[data-activity-id="files"]')).toBeNull();
    expect(off.doc.querySelector('.wb-topic-tools [data-tool-id="files"]')).toBeNull();

    const on = await open({ width: 1280, height: 800, files: true });
    await on.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    const items = Array.from(on.doc.querySelectorAll('.wb-activity-bar:not(.wb-activity-bar--secondary) .wb-activity-item')).map(
      (el) => el.getAttribute('data-activity-id'),
    );
    expect(items.slice(0, 3)).toEqual(['topics', 'starred', 'files']);
    expect(on.doc.querySelector('.wb-topic-tools [data-tool-id="files"]')).toBeNull();

    await on.click('.wb-activity-item[data-activity-id="files"]');
    const sidebar = on.doc.querySelector('.wb-sidebar') as HTMLElement;
    expect(sidebar.hidden).toBe(false);
    expect(on.doc.querySelector('.wb-sidebar-head .wb-part-title')?.textContent).toBe('Files');
    expect(on.doc.querySelector('.wb-activity-item[data-activity-id="files"]')?.classList.contains('is-active')).toBe(true);
    expect((on.doc.querySelector('.wb-secondary') as HTMLElement).hidden).toBe(true);

    // On a phone it is a tab of the left drawer's bottom bar, after the topic list.
    const phone = await open({ width: 390, height: 844, files: true });
    await phone.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    await phone.click('#expand-sidebar');
    expect(
      Array.from(phone.doc.querySelectorAll<HTMLElement>('.wb-sidebar .wb-stack-tab')).map((el) => el.dataset.tabId),
    ).toEqual(['topics', 'starred', 'files', 'skills', 'more']);
  });
});

describe('webui page: topic row menu via ContributionRegistry', () => {
  it('opens the row menu on ⋯ click, stars a topic, and deletes a topic after confirmation', async () => {
    const h = await open({ width: 1280, height: 800 });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4', 'b2c3d4e5']));

    await h.click('[data-rm="topic:a1b2c3d4"]');
    const menu = h.doc.querySelector('.wb-topic-row-menu');
    expect(menu).not.toBeNull();
    const labels = Array.from(menu!.querySelectorAll('[role="menuitem"]')).map((n) => n.textContent?.trim());
    expect(labels.some((l) => l?.includes('Star'))).toBe(true);
    expect(labels.some((l) => l?.includes('Delete'))).toBe(true);

    const starBtn = Array.from(menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((b) =>
      b.textContent?.includes('Star'),
    );
    expect(starBtn).toBeTruthy();
    starBtn!.click();
    await tick();
    expect(h.calls.some((c) => c.path === 'api/topics/star')).toBe(true);

    await h.click('[data-rm="topic:b2c3d4e5"]');
    const delBtn = Array.from(h.doc.querySelectorAll<HTMLButtonElement>('.wb-topic-row-menu [role="menuitem"]')).find(
      (b) => b.textContent?.includes('Delete'),
    );
    expect(delBtn).toBeTruthy();
    delBtn!.click();
    await tick();
    const confirmBtn = h.doc.querySelector<HTMLButtonElement>('.fh-dialog .fh-btn--danger');
    expect(confirmBtn).not.toBeNull();
    confirmBtn!.click();
    await tick();
    expect(h.calls.some((c) => c.path === 'api/topics/delete')).toBe(true);
  });
});

describe('webui page: the project\'s tools beside the transcript', () => {
  const T = 'a1b2c3d4';
  const topics = [{ id: T, title: 'App', lastAt: 1000, msgCount: 0, dir: { name: 'app', path: '/home/me/app' } }];
  const ids = (h: Harness) => Array.from(h.doc.querySelectorAll('.wb-topic-quick .wb-quick-btn'), (b) => b.getAttribute('data-tool-id'));
  const button = (id: string) => `.wb-topic-quick .wb-quick-btn[data-tool-id="${id}"]`;

  it('lists what belongs to the topic, and leaves the pages about every topic in the side bars', async () => {
    const h = await open({ width: 1280, height: 800, files: true, terminal: true });
    await h.emit(sync(T, [], [T], { topics }));
    expect(ids(h)).toEqual(['project-files', 'changes', 'terminal']);
    expect(h.doc.querySelector('.wb-quick-head')?.textContent).toBe('app');
    const right = Array.from(h.doc.querySelectorAll('.wb-activity-bar--secondary .wb-activity-item'), (el) => el.getAttribute('data-activity-id'));
    expect(right).toEqual(expect.arrayContaining(['changes', 'schedules', 'notifications']));
    expect(right).not.toContain('project-files');
    expect(h.doc.querySelector('.wb-activity-bar:not(.wb-activity-bar--secondary) [data-activity-id="files"]')).not.toBeNull();
  });

  it('has no files with the file window off, and nothing but the terminal for a topic without a directory', async () => {
    const off = await open({ width: 1280, height: 800 });
    await off.emit(sync(T, [], [T], { topics }));
    expect(ids(off)).toEqual(['changes']);
    const bare = await open({ width: 1280, height: 800, files: true, terminal: true });
    await bare.emit(sync(T, [], [T]));
    expect(ids(bare)).toEqual(['terminal']);
  });

  it('does not put the sign-in over the page for the number on Changes', async () => {
    const count = `/api/turn-changes/turns?t=${T}&own=1`;
    const h = await open({ width: 1280, height: 800 });
    Object.assign(h.status, { [count]: 401, 'api/push': 401 });
    await h.emit(sync(T, [], [T], { topics }));
    const asked = () => h.calls.filter((c) => c.path === count).length;
    for (let i = 0; i < 40 && asked() === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(asked()).toBe(1);
    await tick();
    await tick();
    expect(h.el('gate').hidden).toBe(true);
    expect(h.doc.querySelector(`${button('changes')} .fh-badge`)).toBeNull();
  });

  it('opens and closes its view at the right, without a tab strip for the one no bar has', async () => {
    const h = await open({ width: 1280, height: 800, files: true });
    await h.emit(sync(T, [], [T], { topics }));
    const side = h.doc.querySelector('.wb-secondary') as HTMLElement;
    const title = () => side.querySelector('.wb-part-title')?.textContent;
    await h.click(button('changes'));
    expect([side.hidden, title()]).toEqual([false, 'Changes']);
    await h.click(button('project-files'));
    expect([side.hidden, title()]).toEqual([false, 'Project files']);
    expect((side.querySelector('.wb-part-tabs') as HTMLElement).hidden).toBe(true);
    expect(h.doc.querySelector(button('project-files'))?.getAttribute('aria-pressed')).toBe('true');
    expect(h.doc.querySelector(button('changes'))?.getAttribute('aria-pressed')).toBe('false');
    await h.click(button('project-files'));
    expect(side.hidden).toBe(true);
    expect(h.doc.querySelector(button('project-files'))?.getAttribute('aria-pressed')).toBe('false');
  });

  it('uses a header menu button on a phone and switches cleanly with the desktop strip on resize', async () => {
    const h = await open({ width: 390, height: 844, files: true, terminal: true });
    await h.emit(sync(T, [], [T], { topics }));
    const quickNav = h.doc.querySelector('.wb-topic-quick') as HTMLElement;
    const quickBtn = h.doc.querySelector('.wb-topic-header .wb-topic-quick-btn') as HTMLButtonElement;
    expect(quickNav.hidden).toBe(true);
    expect(quickBtn.hidden).toBe(false);
    expect(quickBtn.getAttribute('aria-label')).toBe('Project tools');

    quickBtn.click();
    await tick();
    const menu = h.doc.querySelector('.wb-topic-quick-menu') as HTMLElement;
    expect(menu.hidden).toBe(false);
    const itemIds = Array.from(menu.querySelectorAll('[role="menuitem"]'), (el) => el.getAttribute('data-menu-id'));
    expect(itemIds).toEqual(['project-files', 'changes', 'terminal']);

    menu.querySelector<HTMLButtonElement>('[data-menu-id="changes"]')!.click();
    await tick();
    const side = h.doc.querySelector('.wb-secondary') as HTMLElement;
    expect(side.hidden).toBe(false);
    expect(side.querySelector('.wb-part-title')?.textContent).toBe('Changes');

    quickBtn.click();
    await tick();
    expect(menu.querySelector('[data-menu-id="changes"]')?.getAttribute('aria-checked')).toBe('true');

    // Resizing to desktop hides the header button, closes its menu, and restores the side strip.
    const setWidth = (w: number): void => {
      Object.defineProperty(h.window, 'innerWidth', { value: w, configurable: true });
      h.window.dispatchEvent(new h.window.Event('resize'));
    };
    setWidth(1280);
    await tick();
    expect(quickBtn.hidden).toBe(true);
    expect(menu.hidden).toBe(true);
    expect(quickNav.hidden).toBe(false);
    expect(ids(h)).toEqual(['project-files', 'changes', 'terminal']);

    // Resizing back to phone swaps them again.
    setWidth(390);
    await tick();
    expect(quickNav.hidden).toBe(true);
    expect(quickBtn.hidden).toBe(false);
  });
});

describe('webui page: terminal topic tool in bottom panel', () => {
  it('lists the terminal with the project\'s tools beside the transcript, not on the tab strip, and toggles the bottom panel from there', async () => {
    const termBtn = (doc: Document): HTMLButtonElement | null =>
      doc.querySelector<HTMLButtonElement>('.wb-topic-quick .wb-quick-btn[data-tool-id="terminal"]');
    const off = await open({ width: 1280, height: 800, terminal: false });
    await off.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    expect(termBtn(off.doc)).toBeNull();
    expect(off.doc.querySelector('.wb-topic-tools [data-tool-id="terminal"]')).toBeNull();

    const on = await open({ width: 1280, height: 800, terminal: true });
    await on.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    expect(termBtn(on.doc)).not.toBeNull();
    expect(on.doc.querySelector('.wb-group-head [data-action-id="terminal"]')).toBeNull();
    expect(on.doc.querySelector('.wb-topic-tools [data-tool-id="terminal"]')).toBeNull();
    expect(termBtn(on.doc)?.getAttribute('aria-pressed')).toBe('false');
    expect((on.doc.querySelector('.wb-panel') as HTMLElement).hidden).toBe(true);
    // The strip names the topic, so the editor's own title row is hidden wherever the strip shows (jsdom
    // does not apply the stylesheet, so this reads its text).
    expect(STYLE_SOURCE).toMatch(/\.wb-editor-group \.wb-topic-header\s*\{\s*display:\s*none;/);
    expect(STYLE_SOURCE).toMatch(/\.wb-shell\.is-single-topic \.wb-editor-group \.wb-topic-header\s*\{\s*display:\s*flex;/);

    termBtn(on.doc)!.click();
    await tick();
    expect((on.doc.querySelector('.wb-panel') as HTMLElement).hidden).toBe(false);
    expect(on.doc.querySelector('.wb-terminal-panel, .wb-panel .wb-lazy-host')).not.toBeNull();
    expect(termBtn(on.doc)?.getAttribute('aria-pressed')).toBe('true');

    termBtn(on.doc)!.click();
    await tick();
    expect((on.doc.querySelector('.wb-panel') as HTMLElement).hidden).toBe(true);
  });
});

describe('webui page: the narrow-screen stylesheet', () => {
  const blockAt = (start: string): string => {
    const html = renderPage('Chat', false);
    const at = html.indexOf(start);
    if (at < 0) throw new Error(`there is no ${start} block in the stylesheet`);
    let depth = 0;
    for (let i = html.indexOf('{', at); i < html.length; i++) {
      if (html[i] === '{') depth++;
      else if (html[i] === '}' && --depth === 0) return html.slice(at, i + 1);
    }
    throw new Error(`the ${start} block is never closed`);
  };
  const narrowBlock = (): string => blockAt('@media(max-width:640px){');

  it('gives a code block\'s Wrap and Copy a finger-sized target on a phone, and only there', () => {
    expect(narrowBlock()).toContain('.cb-b{width:36px;height:32px;font-size:16px}');
    const outside = renderPage('Chat', false).replace(narrowBlock(), '');
    expect(outside).not.toContain('.cb-b{width:36px');
    expect(outside).toContain('width:26px;height:24px');
  });

  it('gives Retry in a panel that did not load a finger-sized target', () => {
    expect(narrowBlock()).toMatch(/\.wb-lazy-host > \.fh-empty-host \.fh-btn \{[^}]*min-height: 44px;/);
  });

  it('includes mobile slide-out drawer and safe-area rules in the served stylesheet', () => {
    const html = renderPage('Chat', false);
    expect(html).toContain('.wb-root[data-wb-mode="mobile"] .wb-sidebar');
    expect(html).toContain('.wb-root[data-wb-mode="mobile"] .wb-topic-menu');
    expect(html).toContain('.wb-stack-tabbar');
    expect(html).toContain('@supports not selector(::-webkit-scrollbar)');
    expect(html).toContain('env(safe-area-inset-bottom');
    expect(html).toContain('100dvh');
    expect(narrowBlock()).toContain('#input,#secret{font-size:16px}');
  });
});

describe('webui page: recording a voice message', () => {
  const recording = async (mic: { types: string[]; deny?: boolean }): Promise<Harness> => {
    const h = await open({ mic });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    return h;
  };
  const sends = (h: Harness) => h.calls.filter((c) => c.path === 'api/send');

  it('is hidden where the browser cannot record', async () => {
    const h = await open();
    expect(h.el('mic').hidden).toBe(true);
  });

  it('records, and sends the recording on its own the moment it stops', async () => {
    const h = await recording({ types: ['audio/webm;codecs=opus'] });
    expect(h.el('mic').hidden).toBe(false);
    expect(face(h.el('mic'))).toBe('[mic]');
    await h.click('#mic');
    await tick();
    expect(h.recorders).toHaveLength(1);
    expect(h.recorders[0]!.mimeType).toBe('audio/webm;codecs=opus');
    expect(h.el('mic').classList.contains('rec')).toBe(true);
    expect(face(h.el('mic'))).toBe('[stop] 0:00');

    h.recorders[0]!.feed('pretend-opus');
    await h.click('#mic');
    await until('the recording is sent', () => sends(h).length === 1);

    const body = sends(h)[0]!.body as { text: string; files: Array<{ name: string; mime: string; data: string }> };
    expect(body.text).toBe('');
    expect(body.files).toHaveLength(1);
    // The container, without the codec parameter: that is what the daemon sniffs and types.
    expect(body.files[0]).toMatchObject({ name: 'voice-1.webm', mime: 'audio/webm' });
    expect(atob(body.files[0]!.data)).toBe('pretend-opus');
    expect(h.recorders[0]!.tracksStopped()).toBe(true); // the microphone is let go
    expect(h.el('mic').classList.contains('rec')).toBe(false);
    expect(face(h.el('mic'))).toBe('[mic]');
  });

  it('leaves a half-typed draft in the composer, unsent', async () => {
    const h = await recording({ types: ['audio/webm;codecs=opus'] });
    const input = h.el('input') as HTMLTextAreaElement;
    input.value = 'draft I have not sent';
    await h.click('#mic');
    await tick();
    h.recorders[0]!.feed('x');
    await h.click('#mic');
    await until('the recording is sent', () => sends(h).length === 1);
    expect((sends(h)[0]!.body as { text: string }).text).toBe('');
    expect(input.value).toBe('draft I have not sent');
  });

  it('prefers Ogg where the browser offers it, and names Safari’s MP4 as m4a', async () => {
    const ogg = await recording({ types: ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus'] });
    await ogg.click('#mic');
    await tick();
    expect(ogg.recorders[0]!.mimeType).toBe('audio/ogg;codecs=opus');

    const safari = await recording({ types: ['audio/mp4'] });
    await safari.click('#mic');
    await tick();
    safari.recorders[0]!.feed('aac');
    await safari.click('#mic');
    await until('the recording is sent', () => sends(safari).length === 1);
    expect((sends(safari)[0]!.body as { files: Array<{ name: string }> }).files[0]!.name).toBe('voice-1.m4a');
  });

  it('Esc throws the recording away and sends nothing', async () => {
    const h = await recording({ types: ['audio/webm;codecs=opus'] });
    await h.click('#mic');
    await tick();
    h.recorders[0]!.feed('never mind');
    const win = h.doc.defaultView as Window & typeof globalThis;
    h.doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick();
    await tick();
    expect(sends(h)).toHaveLength(0);
    expect(h.recorders[0]!.tracksStopped()).toBe(true);
    expect(h.el('mic').classList.contains('rec')).toBe(false);
  });

  it('says why when the microphone is refused, instead of doing nothing', async () => {
    const h = await recording({ types: ['audio/webm;codecs=opus'], deny: true });
    await h.click('#mic');
    await tick();
    expect(h.el('note').textContent).toContain('Could not record: Permission denied');
    expect(h.recorders).toHaveLength(0);
  });

  it('fills the composer input with cleaned dictation when /api/voice/transcribe is configured', async () => {
    const h = await open({
      mic: { types: ['audio/webm;codecs=opus'] },
      replies: {
        'api/voice/transcribe': {
          ok: true,
          text: '那个帮我重启一下服务',
          cleaned: '帮我重启一下服务。',
          model: 'groq-whisper-large-v3-turbo',
          latencyMs: 1200,
        },
      },
    });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    const input = h.el('input') as HTMLTextAreaElement;
    input.value = '前缀';
    await h.click('#mic');
    await tick();
    h.recorders[0]!.feed('opus-bytes');
    await h.click('#mic');
    await until('dictation fills composer', () => input.value.includes('帮我重启一下服务。'));

    expect(input.value).toBe('前缀 帮我重启一下服务。');
    expect(sends(h)).toHaveLength(0);
    expect(h.el('note').textContent).toContain('1.2s');
    expect(h.el('note').textContent).toContain('那个帮我重启一下服务');
  });

  it('shows a no-speech notice without sending when dictation hears nothing', async () => {
    const h = await open({
      mic: { types: ['audio/webm;codecs=opus'] },
      replies: {
        'api/voice/transcribe': { ok: false, reason: 'no speech recognized', noSpeech: true },
      },
    });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    await h.click('#mic');
    await tick();
    h.recorders[0]!.feed('silence');
    await h.click('#mic');
    await until('no-speech note shown', () => (h.el('note').textContent ?? '').includes('No speech'));
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('');
    expect(sends(h)).toHaveLength(0);
  });

  it('uploads WebM recordings directly without transcoding to WAV', async () => {
    const h = await open({
      mic: { types: ['audio/webm;codecs=opus'] },
      replies: {
        'api/voice/transcribe': { ok: true, text: '测试', model: 'whisper', latencyMs: 500 },
      },
    });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4']));
    await h.click('#mic');
    await tick();
    h.recorders[0]!.feed('fake-webm');
    await h.click('#mic');
    await until('transcribe called', () => h.calls.some((c) => c.path === 'api/voice/transcribe'));
    const call = h.calls.find((c) => c.path === 'api/voice/transcribe')!;
    const body = call.body as { mime: string; data: string };
    expect(body.mime).toBe('audio/webm');
    const raw = Buffer.from(body.data, 'base64');
    expect(raw.toString('utf8')).toBe('fake-webm');
  });
});
