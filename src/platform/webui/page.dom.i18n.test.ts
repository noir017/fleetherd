import { describe, expect, it } from 'vitest';

import { en } from './client/i18n/en.js';
import { STORAGE_KEY } from './client/i18n/index.js';
import { zhCN } from './client/i18n/zh-CN.js';
import { type Harness, message, open, sync, tick } from './page.dom.test-helpers.js';

describe('webui page: i18n switching', () => {
  const T = 'a1b2c3d4';

  it('defaults to en, switches to zh-CN via status bar without reload, and persists fh_lang', async () => {
    const h = await open({
      replies: {
        'api/schedules': { enabled: true, tasks: [] },
        'api/reviews': { enabled: true, reviews: [], pending: [] },
        'api/skills': { enabled: true, skills: [], misses: { empty: [], unread: [] } },
      },
    });
    await h.emit(sync(T, [message('m1', '<p>hello</p>')], [T]));
    await h.emit({ t: 'topics', topics: [{ id: T, title: 'Demo', running: false, live: true }] });
    await tick();

    const localeBtn = () => h.doc.querySelector<HTMLButtonElement>('[data-status-id="status.locale"]');
    expect(h.doc.documentElement.lang).toBe('en');
    expect(localeBtn()?.textContent).toContain('English');
    expect((h.el('input') as HTMLTextAreaElement).placeholder).toBe(en['composer.placeholder']);
    expect(h.doc.querySelector('#composer button[type="submit"]')?.textContent).toBe(en['composer.send']);

    localeBtn()!.click();
    await tick();

    expect(h.doc.documentElement.lang).toBe('zh-CN');
    expect(h.doc.defaultView?.localStorage.getItem(STORAGE_KEY)).toBe('zh-CN');
    expect(localeBtn()?.textContent).toContain('中文');

    const topicSearch = h.doc.querySelector<HTMLInputElement>('#topics-filter .fh-fb-q')!;
    expect(topicSearch.placeholder).toBe(zhCN['sidebar.searchTopics']);

    localeBtn()!.click();
    await tick();
    expect(h.doc.documentElement.lang).toBe('en');
    expect(h.doc.defaultView?.localStorage.getItem(STORAGE_KEY)).toBe('en');
    expect(localeBtn()?.textContent).toContain('English');
    expect(topicSearch.placeholder).toBe(en['sidebar.searchTopics']);
  });

  it('boots directly in zh-CN when localStorage fh_lang is pre-populated', async () => {
    const h = await open({
      storage: { [STORAGE_KEY]: 'zh-CN' },
    });
    await h.emit(sync(T, [message('m1', '<p>hi</p>')], [T]));
    await tick();

    expect(h.doc.documentElement.lang).toBe('zh-CN');
    expect(h.doc.querySelector('[data-status-id="status.locale"]')?.textContent).toContain('中文');
    expect(h.doc.querySelector('#composer button[type="submit"]')?.textContent).toBe(zhCN['composer.send']);
    expect((h.el('input') as HTMLTextAreaElement).placeholder).toBe(zhCN['composer.placeholder']);
  });

  it('sends the active X-Fleetherd-Locale header on api/send before and after toggling language', async () => {
    const h = await open({
      storage: { [STORAGE_KEY]: 'zh-CN' },
    });
    await h.emit(sync(T, [message('m1', '<p>hello</p>')], [T]));

    const sendText = async (msg: string) => {
      const input = h.el('input') as HTMLTextAreaElement;
      input.value = msg;
      h.el('composer').dispatchEvent(new h.doc.defaultView!.Event('submit', { bubbles: true, cancelable: true }));
      await tick();
    };
    await sendText('你好');
    const firstSend = h.calls.filter((c) => c.path === 'api/send').at(-1);
    expect(firstSend?.headers?.['X-Fleetherd-Locale']).toBe('zh-CN');

    h.doc.querySelector<HTMLButtonElement>('[data-status-id="status.locale"]')!.click();
    await tick();
    expect(h.doc.documentElement.lang).toBe('en');

    await sendText('hello');
    const lastSend = h.calls.filter((c) => c.path === 'api/send').at(-1);
    expect(lastSend?.headers?.['X-Fleetherd-Locale']).toBe('en');
  });
});

describe('webui page: the title over a view', () => {
  const T = 'a1b2c3d4';
  const DICT = { en, 'zh-CN': zhCN };
  /** The built-in views: where each is kept here, and whether it was moved there from the left. */
  const VIEWS = [
    { view: 'starred', key: 'sidebar.starred', part: 'sidebar' },
    { view: 'skills', key: 'skills.title', part: 'sidebar' },
    { view: 'settings', key: 'settings.title', part: 'sidebar' },
    { view: 'topics', key: 'sidebar.topics', part: 'sidebar' },
    { view: 'schedules', key: 'sideTasks.tabScheduled', part: 'secondary' },
    { view: 'schedule-sessions', key: 'sideTasks.sessionsTitle', part: 'secondary' },
    { view: 'iterate', key: 'iter.title', part: 'secondary' },
    { view: 'notifications', key: 'notifications.title', part: 'secondary' },
    { view: 'changes', key: 'git.title', part: 'secondary' },
    { view: 'reviews', key: 'sideTasks.tabReviews', part: 'secondary', moved: 'Secondary' },
    { view: 'history', key: 'sidebar.history', part: 'panel', moved: 'Panel' },
    { view: 'files', key: 'files.title', part: 'panel', moved: 'Panel' },
  ] as const;

  const start = async (storage: Record<string, string>): Promise<Harness> => {
    const h = await open({
      storage,
      files: true,
      terminal: true,
      width: 1600,
      replies: {
        'api/schedules': { enabled: true, tasks: [] },
        'api/reviews': { enabled: true, reviews: [], pending: [] },
        'api/skills': { enabled: true, skills: [], misses: { empty: [], unread: [] } },
      },
    });
    await h.emit(sync(T, [message('m1', '<p>hello</p>')], [T]));
    await h.emit({ t: 'topics', topics: [{ id: T, title: 'Demo', running: false, live: true }] });
    return h;
  };
  const show = async (h: Harness, view: string): Promise<void> => {
    const button = `.wb-activity-item[data-view-id="${view}"]`;
    // Pressing the button of a view that is showing closes it.
    if (!h.doc.querySelector(`${button}.is-active, ${button}.is-open`)) await h.click(button);
  };
  const title = (h: Harness, part: string): string | null | undefined =>
    h.doc.querySelector(part === 'panel' ? '.wb-panel .wb-part-tab.is-active' : `.wb-${part} .wb-part-title`)?.textContent;
  const titles = async (h: Harness): Promise<Record<string, unknown>> => {
    const out: Record<string, unknown> = {};
    for (const { view, part } of VIEWS) {
      await show(h, view);
      out[view] = title(h, part);
    }
    return out;
  };
  const wanted = (lang: keyof typeof DICT) => Object.fromEntries(VIEWS.map(({ view, key }) => [view, DICT[lang][key]]));
  /** The stored layout less the views' titles: parts, widths, tabs and the tabs' own titles. */
  const rest = (h: Harness) => {
    const layout = JSON.parse(h.window.localStorage.getItem('aa_layout')!);
    for (const id of VIEWS.map((v) => v.view)) delete layout.panels[id].title;
    return layout;
  };

  const stored = (h: Harness): Record<string, string> => Object.fromEntries(Object.entries(h.window.localStorage));
  /** Every view opened once in this language, some of them moved with the header's menu. */
  const arranged = async (lang: keyof typeof DICT): Promise<Harness> => {
    const h = await start({ [STORAGE_KEY]: lang });
    for (const v of VIEWS) {
      await show(h, v.view);
      if (!('moved' in v)) continue;
      await h.click('.wb-sidebar .wb-part-more');
      await h.click(`[data-menu-id="workbench.action.moveViewTo${v.moved}"]`);
    }
    expect(await titles(h)).toEqual(wanted(lang));
    expect(rest(h).panels['topic:active'].title).toBe('Demo');
    return h;
  };
  const WAYS = [
    ['en', 'zh-CN'],
    ['zh-CN', 'en'],
  ] as const;

  it.each(WAYS)('changes with the language at once, from %s to %s, and is the same after a reload', async (from, to) => {
    const h = await arranged(from);
    const before = rest(h);

    await h.click('[data-status-id="status.locale"]');
    expect(h.doc.documentElement.lang).toBe(to);
    // What is on screen changes by itself, before any view is opened again.
    expect(['sidebar', 'secondary', 'panel'].map((part) => title(h, part))).toEqual([
      DICT[to]['sidebar.topics'],
      DICT[to]['sideTasks.tabReviews'],
      DICT[to]['files.title'],
    ]);
    expect(rest(h)).toEqual(before);
    expect(await titles(h)).toEqual(wanted(to));

    const reloaded = await start(stored(h));
    expect(await titles(reloaded)).toEqual(wanted(to));
    expect(rest(reloaded)).toEqual(before);
  });

  it.each(WAYS)('is right over a layout that was stored with the titles in %s and opens in %s', async (from, to) => {
    const h = await arranged(from);
    const opened = await start({ ...stored(h), [STORAGE_KEY]: to });
    expect(await titles(opened)).toEqual(wanted(to));
    expect(rest(opened)).toEqual(rest(h));
  });

  it("is the terminal's as well, over its panel and on its button", async () => {
    const button = '.wb-topic-tool-btn[data-tool-id="terminal"]';
    const names = (h: Harness) => [title(h, 'panel'), h.doc.querySelector(button)?.getAttribute('title')];
    const h = await start({ [STORAGE_KEY]: 'en' });
    await h.click(button);
    expect(names(h)).toEqual([en['term.title'], en['term.title']]);
    const old = stored(h);
    await h.click('[data-status-id="status.locale"]');
    expect(names(h)).toEqual([zhCN['term.title'], zhCN['term.title']]);
    expect(names(await start({ ...old, [STORAGE_KEY]: 'zh-CN' }))).toEqual([zhCN['term.title'], zhCN['term.title']]);
  });
});
