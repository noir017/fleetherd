import { describe, expect, it } from 'vitest';

import { en } from './client/i18n/en.js';
import { STORAGE_KEY } from './client/i18n/index.js';
import { zhCN } from './client/i18n/zh-CN.js';
import { chipNames, type Harness, layout, lines, message, open, sync, tick, until } from './page.dom.test-helpers.js';

describe('webui page: i18n switching', () => {
  const T = 'a1b2c3d4';

  it('defaults to en, switches to zh-CN via status bar without reload, and persists fh_lang', async () => {
    const h = await open({
      replies: {
        'api/schedules': { enabled: true, tasks: [] },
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
    { view: 'settings', key: 'settings.title', part: 'sidebar' },
    { view: 'topics', key: 'sidebar.topics', part: 'sidebar' },
    { view: 'schedules', key: 'sideTasks.tabScheduled', part: 'secondary' },
    { view: 'schedule-sessions', key: 'sideTasks.sessionsTitle', part: 'secondary' },
    { view: 'notifications', key: 'notifications.title', part: 'secondary' },
    { view: 'changes', key: 'git.title', part: 'secondary' },
    { view: 'skills', key: 'skills.title', part: 'secondary', moved: 'Secondary' },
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
      DICT[to]['skills.title'],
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
    const button = '.wb-quick-btn[data-tool-id="terminal"]';
    const names = (h: Harness) => [title(h, 'panel'), h.doc.querySelector(button)?.getAttribute('title')];
    const h = await start({ [STORAGE_KEY]: 'en' });
    await h.click(button);
    expect(names(h)).toEqual([en['term.title'], en['term.title']]);
    const old = stored(h);
    await h.click('[data-status-id="status.locale"]');
    expect(names(h)).toEqual([zhCN['term.title'], zhCN['term.title']]);
    expect(names(await start({ ...old, [STORAGE_KEY]: 'zh-CN' }))).toEqual([zhCN['term.title'], zhCN['term.title']]);
  });

  it('translates the phone header project tools button on language change', async () => {
    const h = await start({ [STORAGE_KEY]: 'en' });
    const btn = h.doc.querySelector<HTMLButtonElement>('.wb-topic-header .wb-topic-quick-btn')!;
    expect([btn.title, btn.getAttribute('aria-label')]).toEqual([en['quick.aria'], en['quick.aria']]);
    await h.click('[data-status-id="status.locale"]');
    expect([btn.title, btn.getAttribute('aria-label')]).toEqual([zhCN['quick.aria'], zhCN['quick.aria']]);
  });
});

describe('webui page: the names on the icons and buttons', () => {
  const A = 'a1b2c3d4';
  const B = 'b2c3d4e5';
  const C = 'c3d4e5f6';
  const DICT = { en, 'zh-CN': zhCN };
  const WAYS = [
    ['en', 'zh-CN'],
    ['zh-CN', 'en'],
  ] as const;
  const LEFT = {
    topics: 'sidebar.topics',
    starred: 'sidebar.starred',
    files: 'files.title',
    skills: 'skills.title',
    history: 'sidebar.history',
    settings: 'settings.title',
  } as const;
  const RIGHT = {
    changes: 'git.title',
    schedules: 'sideTasks.tabScheduled',
    'schedule-sessions': 'sideTasks.sessions',
    notifications: 'notifications.title',
  } as const;
  /** Two topics that wait for the person, for the count on Topics. */
  const TOPICS = [
    { id: A, title: 'Demo', running: true, live: true },
    { id: B, title: 'Other', asking: true, stage: 'answer', live: true },
    { id: C, title: 'Third', asking: true, stage: 'answer', live: true },
  ];

  const start = async (storage: Record<string, string>, width: number): Promise<Harness> => {
    const h = await open({
      storage,
      width,
      files: true,
      terminal: true,
      mic: { types: ['audio/webm'] },
      replies: {
        'api/schedules': { enabled: true, tasks: [] },
        'api/skills': { enabled: true, skills: [], misses: { empty: [], unread: [] } },
      },
    });
    await h.emit(sync(A, lines(12), [A, B, C]));
    await h.emit({ t: 'topics', topics: TOPICS });
    return h;
  };
  const stored = (h: Harness): Record<string, string> => Object.fromEntries(Object.entries(h.window.localStorage));
  /** What is written on a button, what it says when pointed at, and what a screen reader calls it. */
  const face = (btn: Element, label: string) => [btn.querySelector(label)?.textContent, btn.getAttribute('title'), btn.getAttribute('aria-label')];
  const icons = (h: Harness, bar: string) =>
    Object.fromEntries(
      [...h.doc.querySelectorAll<HTMLElement>(`${bar} .wb-activity-item`)].map((b) => [b.dataset.viewId, face(b, '.wb-activity-label')]),
    );
  const tabs = (h: Harness, part: string) =>
    Object.fromEntries(
      [...h.doc.querySelectorAll<HTMLElement>(`${part} .wb-stack-tab`)].map((b) => [b.dataset.tabId, [face(b, '.wb-stack-tab-label')[0], b.getAttribute('aria-label')]]),
    );
  const wanted = (lang: keyof typeof DICT, keys: Readonly<Record<string, keyof typeof en>>, times: number) =>
    Object.fromEntries(Object.entries(keys).map(([id, key]) => [id, Array(times).fill(DICT[lang][key])]));
  const buttons = (editor: ParentNode) => ({
    stop: face(editor.querySelector('.wb-topic-stop')!, '.wb-send-label'),
    send: face(editor.querySelector('.wb-topic-send')!, '.wb-send-label'),
  });
  const say = (lang: keyof typeof DICT, stop: 'composer.stopTitle' | 'composer.stopSubTitle' = 'composer.stopTitle') => ({
    stop: [DICT[lang]['composer.stop'], DICT[lang][stop], DICT[lang]['composer.stopTitle']],
    send: [DICT[lang]['composer.send'], DICT[lang]['composer.sendTitle'], DICT[lang]['composer.sendTitle']],
  });
  /** Every name in the two bars, the phone's two and the topic's own window, its messages aside. */
  const everyName = (h: Harness): string[] => {
    const out: string[] = [];
    for (const el of h.doc.querySelectorAll('.wb-activity-bar, .wb-stack-tabbar, .wb-topic-header, .wb-topic-bar')) {
      for (const n of [el, ...el.querySelectorAll('*')]) {
        for (const attr of ['title', 'aria-label', 'placeholder']) {
          if (n.hasAttribute(attr)) out.push(`${n.className} ${attr}: ${n.getAttribute(attr)}`);
        }
        if (n.childElementCount === 0 && n.textContent?.trim()) out.push(`${n.className}: ${n.textContent.trim()}`);
      }
    }
    return out;
  };
  const badges = (h: Harness, at: string) => [...h.doc.querySelectorAll(`${at} .wb-badge`)].map((b) => b.textContent);
  const attach = async (h: Harness, name: string): Promise<void> => {
    const picker = h.el('picker');
    Object.defineProperty(picker, 'files', { value: [new h.window.File(['x'], name)], configurable: true, writable: true });
    picker.dispatchEvent(new h.window.Event('change', { bubbles: true }));
    await until('the chip is there', () => h.el('chips').children.length === 1);
  };

  it.each(WAYS)('change with the language on a desktop, from %s to %s and back, and are the same after a reload', async (from, to) => {
    const h = await start({ [STORAGE_KEY]: from }, 1600);
    await h.click('.wb-group-bar-toggle');
    const all = (page: Harness) => [icons(page, '.wb-activity-bar:not(.wb-activity-bar--secondary)'), icons(page, '.wb-activity-bar--secondary'), buttons(page.doc)];
    const allIn = (lang: keyof typeof DICT) => [wanted(lang, LEFT, 3), wanted(lang, RIGHT, 3), say(lang)];
    expect(all(h)).toEqual(allIn(from));
    const first = everyName(h);

    await h.click('[data-status-id="status.locale"]');
    expect(h.doc.documentElement.lang).toBe(to);
    expect(all(h)).toEqual(allIn(to));
    const reloaded = await start(stored(h), 1600);
    expect(everyName(h)).toEqual(everyName(reloaded));

    await h.click('[data-status-id="status.locale"]');
    expect(all(h)).toEqual(allIn(from));
    expect(everyName(h)).toEqual(first);
  });

  it.each(WAYS)("change with the language on a phone, in both drawers' bottom bars, from %s to %s and back", async (from, to) => {
    const h = await start({ [STORAGE_KEY]: from }, 390);
    const { topics, starred, files, skills } = LEFT;
    const all = (page: Harness) => [tabs(page, '.wb-sidebar'), tabs(page, '.wb-secondary'), buttons(page.doc)];
    const allIn = (lang: keyof typeof DICT) => [wanted(lang, { topics, starred, files, skills, more: 'mobile.more' }, 2), wanted(lang, RIGHT, 2), say(lang)];
    /** Appearance & Language under More, as a phone switches it. */
    const pick = async (lang: string): Promise<void> => {
      await h.click('#expand-sidebar');
      await h.click('.wb-stack-tab[data-tab-id="more"]');
      await h.click('[data-group-item="appearance"]');
      await h.click(`.wb-stack-appearance [data-radio-value="${lang}"]`);
      await tick();
    };
    expect(all(h)).toEqual(allIn(from));
    expect(badges(h, '.wb-sidebar .wb-stack-tab')).toEqual(['2']);

    await pick(to);
    expect(h.doc.documentElement.lang).toBe(to);
    expect(all(h)).toEqual(allIn(to));
    expect(badges(h, '.wb-sidebar .wb-stack-tab')).toEqual(['2']);
    expect(h.doc.querySelector('.wb-sidebar .wb-stack-tab.is-active')?.getAttribute('data-tab-id')).toBe('more');
    await h.click('.wb-stack-subback');
    const extra = [...h.doc.querySelectorAll('.wb-stack-more [data-group-item]')].map((el) => el.textContent?.trim());
    for (const key of ['mobile.history', 'mobile.settings'] as const) expect(extra).toContain(DICT[to][key]);
    const reloaded = await start(stored(h), 390);
    expect(everyName(h).filter((n) => !n.includes('wb-topic-secondary-btn'))).toEqual(everyName(reloaded).filter((n) => !n.includes('wb-topic-secondary-btn')));

    await pick(from);
    expect(all(h)).toEqual(allIn(from));
  });

  it('leaves what is being typed, the attachments, the place in the messages, the tabs and the badges as they are', async () => {
    const h = await start({ [STORAGE_KEY]: 'en' }, 1600);
    await h.click('.wb-group-bar-toggle');
    const log = layout(h);
    log.scrollTop = 200;
    const input = h.el('input') as HTMLTextAreaElement;
    input.value = 'half a sen';
    input.focus();
    input.setSelectionRange(4, 4);
    await attach(h, 'notes.txt');
    const state = () => ({
      typed: [input.value, input.selectionStart, h.doc.activeElement === input],
      chips: chipNames(h),
      top: log.scrollTop,
      tabs: [...h.doc.querySelectorAll('.wb-tab-label')].map((t) => t.textContent),
      sides: ['.wb-sidebar', '.wb-secondary'].map((s) => h.doc.querySelector<HTMLElement>(s)!.hidden),
      on: [...h.doc.querySelectorAll<HTMLElement>('.wb-activity-item.is-active')].map((b) => b.dataset.viewId),
      badges: badges(h, '.wb-activity-item'),
    });
    const before = state();
    expect(before).toMatchObject({ chips: ['notes.txt'], top: 200, sides: [false, false], on: ['topics', 'changes'], badges: ['2'] });

    for (const lang of ['zh-CN', 'en'] as const) {
      h.doc.querySelector<HTMLElement>('[data-status-id="status.locale"]')!.click();
      await tick();
      expect(buttons(h.doc)).toEqual(say(lang));
      expect(state()).toEqual(before);
    }
  });

  it('change in both topics of a split, and Stop still says which topics it ends', async () => {
    const h = await start({ [STORAGE_KEY]: 'en' }, 1600);
    h.doc
      .querySelector(`[data-topic="${B}"]`)!
      .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    await tick();
    await h.emit(sync(B, [message('w1', '<p>other</p>')], [A, B, C]));
    h.doc.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: '\\', ctrlKey: true, bubbles: true, cancelable: true }));
    // The second one is idle itself, over a sub-agent at work.
    await h.emit({ t: 'topics', topics: [TOPICS[0], { id: B, title: 'Other', live: true }, { id: C, title: 'Third', parent: B, running: true, live: true }] });
    expect(h.doc.querySelectorAll('.wb-editor-group')).toHaveLength(2);
    const both = () => [A, B].map((id) => buttons(h.doc.querySelector(`.wb-topic-editor[data-topic-id="${id}"]`)!));
    expect(both()).toEqual([say('en'), say('en', 'composer.stopSubTitle')]);

    await h.click('[data-status-id="status.locale"]');
    expect(both()).toEqual([say('zh-CN'), say('zh-CN', 'composer.stopSubTitle')]);
    await h.click('[data-status-id="status.locale"]');
    expect(both()).toEqual([say('en'), say('en', 'composer.stopSubTitle')]);
  });

  it('leaves the microphone saying what it does while it records', async () => {
    const h = await start({ [STORAGE_KEY]: 'en' }, 1600);
    const mic = h.el('mic');
    await h.click('#mic');
    await until('it records', () => mic.classList.contains('rec'));
    await h.click('[data-status-id="status.locale"]');
    expect([mic.title, mic.getAttribute('aria-label')]).toEqual([zhCN['composer.micStopTitle'], zhCN['composer.micTitle']]);
  });
});
