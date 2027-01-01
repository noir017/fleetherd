// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Emitter } from '../../base/event.js';
import { setLocale } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import type { ApiClient } from '../../services/api.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import type { HistoryPluginDeps } from './helpers.js';
import { createHistoryPlugin } from './plugin.js';

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makePanelInitCtx(id: string) {
  const vis = new Emitter<boolean>();
  const dim = new Emitter<{ readonly width: number; readonly height: number }>();
  const setTitle = vi.fn();
  const close = vi.fn();
  return {
    setTitle,
    close,
    ctx: {
      id,
      api: {
        id,
        group: 'editor-1' as const,
        params: undefined,
        onDidVisibilityChange: vis.event,
        onDidDimensionsChange: dim.event,
        setTitle,
        setBadge: vi.fn(),
        focus: vi.fn(),
        close,
      },
    },
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function setupHistoryHarness(
  getRoutes: Record<string, unknown>,
  initialTopics: TopicInfo[] = [],
  extraDeps: Partial<HistoryPluginDeps> = {},
) {
  document.body.innerHTML = '<div id="mount"></div>';
  const doc = document;
  const win = window;

  let topics = initialTopics.slice();
  const openEditor = vi.fn();
  const registry = new ContributionRegistry({ openEditor });
  const events = new WebuiEventBus();
  const storage = new StorageService('', makeMemoryStorage());
  const getJson = vi.fn(async (path: string) => {
    if (path in getRoutes) {
      const val = getRoutes[path];
      if (val instanceof Error) throw val;
      return val;
    }
    throw new Error(`Unexpected GET ${path}`);
  });
  const api: ApiClient = {
    post: vi.fn(async () => new Response('{}')),
    get: vi.fn(async () => new Response('{}')),
    getJson: getJson as ApiClient['getJson'],
    postJson: vi.fn(async () => ({})) as ApiClient['postJson'],
  };
  const openTopic = vi.fn();
  const topicsBridge: PluginTopicsBridge = {
    list: () => topics,
    active: () => topics[0],
    open: openTopic,
    insertIntoComposer: vi.fn(),
  };

  const manager = new PluginManager({
    registry,
    events,
    storage,
    api,
    topics: topicsBridge,
  });

  const plugin = createHistoryPlugin({
    doc,
    win,
    ...extraDeps,
  });
  manager.register(plugin, { builtin: true });

  return {
    doc,
    win,
    registry,
    events,
    storage,
    api,
    getJson,
    openEditor,
    openTopic,
    manager,
    setTopics(next: TopicInfo[]) {
      topics = next;
      events.emit('topic.list', { topics: next });
    },
    cleanup() {
      manager.dispose();
      events.dispose();
      registry.dispose();
      document.body.innerHTML = '';
    },
  };
}

describe('history built-in plugin', () => {
  beforeEach(() => {
    setLocale('en');
  });

  afterEach(() => {
    // Test files share a process: the next one expects English.
    setLocale('en');
    vi.useRealTimers();
  });

  it('registers sidebar view, activity item, read-only editor, and cleans up on deactivate', async () => {
    const h = setupHistoryHarness({
      '/api/history': { enabled: true, sessions: [] },
    });

    await h.manager.activate('history');
    expect(h.manager.getStatus('history')).toBe('active');
    expect(h.registry.getView('history')?.part).toBe('sidebar');
    expect(h.registry.getActivity('history')?.view).toBe('history');
    expect(h.registry.getActivity('history')?.order).toBe(50);
    expect(h.registry.getEditor('history')).toBeDefined();
    expect(h.registry.getEditor('history')!.title({ id: '42', title: 'Design chat' })).toBe('Design chat');
    expect(h.registry.commands.has('history.open')).toBe(true);

    h.manager.deactivate('history');
    expect(h.registry.getView('history')).toBeUndefined();
    expect(h.registry.getActivity('history')).toBeUndefined();
    expect(h.registry.getEditor('history')).toBeUndefined();
    expect(h.registry.commands.has('history.open')).toBe(false);

    h.cleanup();
  });

  it('loads sessions, supports search & filtering, and opens read-only history editor on click', async () => {
    const h = setupHistoryHarness({
      '/api/history': {
        enabled: true,
        sessions: [
          {
            id: 10,
            key: 'web#main#t1',
            title: 'Build pipeline',
            agent: 'alpha',
            platform: 'web',
            lastAt: 1_700_000_000_000,
            messages: 4,
            topic: 't1',
          },
          {
            id: 11,
            key: 'slack#eng#t2',
            title: 'Incident review',
            agent: 'beta',
            platform: 'slack',
            lastAt: 1_700_000_010_000,
            messages: 2,
          },
        ],
        next: 'cursor-2',
      },
      '/api/history/search?q=pipeline': {
        enabled: true,
        hits: [
          {
            session: 10,
            message: 1,
            at: 1_700_000_000_000,
            title: 'Build pipeline',
            agent: 'alpha',
            platform: 'web',
            role: 'assistant',
            excerpt: 'The pipeline finished cleanly.',
          },
        ],
        more: false,
      },
    });

    await h.manager.activate('history');
    const view = h.registry.getView('history')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('history').ctx);
    await flushPromises();

    expect(view.element.querySelectorAll('[data-hist]').length).toBe(2);
    expect(view.element.querySelector<HTMLButtonElement>('.wb-history-more')!.hidden).toBe(false);

    // Search via /api/history/search
    const searchInput = view.element.querySelector<HTMLInputElement>('.wb-history-q')!;
    searchInput.value = 'pipeline';
    view.element.querySelector<HTMLButtonElement>('.wb-history-go')!.click();
    await flushPromises();

    const rows = view.element.querySelectorAll('[data-hist]');
    expect(rows.length).toBe(1);
    expect(view.element.querySelector('.hist-excerpt')?.textContent).toContain('pipeline finished');

    // Click search hit -> opens read-only editor with query preserved
    (rows[0] as HTMLElement).click();
    expect(h.openEditor).toHaveBeenCalledWith(
      'history',
      { id: '10', title: 'Build pipeline', query: 'pipeline', message: 1 },
      { id: 'history:10' },
    );

    view.dispose();
    h.cleanup();
  });

  it('renders read-only history editor with banner, copy/back/open-topic, search locate, and codeBlocks hook', async () => {
    const codeBlocks = vi.fn();
    const copied: string[] = [];
    const copyText = vi.fn((s: string, done: (ok: boolean) => void) => {
      copied.push(s);
      done(true);
    });

    const h = setupHistoryHarness(
      {
        '/api/history/read?id=10': {
          session: {
            id: 10,
            key: 'web#main#t1',
            title: 'Build pipeline',
            agent: 'alpha',
            platform: 'web',
            lastAt: 1_700_000_000_000,
            messages: 2,
            topic: 't1',
          },
          messages: [
            { id: 'm1', own: true, html: '<p>Check the pipeline status</p>', at: 1_700_000_000_000, buttons: [] },
            {
              id: 'm2',
              own: false,
              html: '<p>The pipeline passed</p><pre><code>echo ok</code></pre>',
              at: 1_700_000_005_000,
              buttons: [],
            },
          ],
          note: 'Showing latest 2 messages.',
        },
      },
      [{ id: 't1', title: 'Build pipeline', lastAt: 1_700_000_000_000 }],
      { codeBlocks, copyText },
    );

    await h.manager.activate('history');
    const editor = h.registry.getEditor('history')!.component();
    h.doc.getElementById('mount')!.appendChild(editor.element);
    const panel = makePanelInitCtx('history:10');
    editor.init({ id: '10', title: 'Build pipeline', query: 'pipeline' }, panel.ctx);
    await flushPromises();

    expect(panel.setTitle).toHaveBeenCalledWith('Build pipeline');
    expect(codeBlocks).toHaveBeenCalledTimes(1);
    expect(editor.element.querySelector('.wb-history-note')?.textContent).toContain('Showing latest 2 messages.');

    // Initial query highlighted both occurrences of "pipeline"
    const marks = editor.element.querySelectorAll('mark.fh-search-hit');
    expect(marks.length).toBe(2);
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('1 / 2');
    expect(marks[0]?.classList.contains('is-current')).toBe(true);

    // Navigate to next match and wrap back via prev
    editor.element.querySelector<HTMLButtonElement>('.wb-history-find-next')!.click();
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('2 / 2');
    expect(marks[1]?.classList.contains('is-current')).toBe(true);
    editor.element.querySelector<HTMLButtonElement>('.wb-history-find-prev')!.click();
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('1 / 2');

    // Copy reference button
    editor.element.querySelector<HTMLButtonElement>('[data-action-id="copy-ref"]')!.click();
    expect(copied).toEqual(['Build pipeline (#10)']);

    // Open topic button works while topic exists
    const openBtn = editor.element.querySelector<HTMLButtonElement>('[data-action-id="open-topic"]')!;
    expect(openBtn).not.toBeNull();
    openBtn.click();
    expect(h.openTopic).toHaveBeenCalledWith('t1');

    // When topic is removed via topic.list event, open-topic disappears and read-only message updates
    h.setTopics([]);
    expect(editor.element.querySelector('[data-action-id="open-topic"]')).toBeNull();
    expect(editor.element.querySelector('.wb-history-ro-bar')?.textContent).toContain('cleared from this page');

    // Back button closes panel
    editor.element.querySelector<HTMLButtonElement>('[data-action-id="back"]')!.click();
    expect(panel.close).toHaveBeenCalledTimes(1);

    // Locale change updates editor labels
    setLocale('zh-CN');
    h.events.emit('locale.change', { locale: 'zh-CN' });
    expect(editor.element.querySelector<HTMLInputElement>('.wb-history-find-input')!.placeholder).toBe('搜索');
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('第 1/2 处');

    editor.dispose();
    h.cleanup();
  });

  it('opens what was said in a topic by the topic, reads it once, and says so when nothing was', async () => {
    const session = { id: 31, key: 'web#main#a0000031', title: '', agent: 'alpha', platform: 'web', lastAt: 1_700_000_000_000, messages: 1, topic: 'a0000031' };
    const h = setupHistoryHarness({
      '/api/history/read?topic=a0000031': { session, messages: [{ id: 'h1', own: false, html: '<p>Done.</p>', at: 1, buttons: [] }] },
      '/api/history/read?topic=a0000032': Object.assign(new Error('404'), { status: 404 }),
    });
    await h.manager.activate('history');
    await h.registry.commands.execute('history.open', { topic: 'a0000031', title: 'Job 31' });
    expect(h.openEditor).toHaveBeenCalledWith(
      'history',
      { id: '', topic: 'a0000031', title: 'Job 31', query: undefined },
      { id: 'history:a0000031' },
    );

    const editor = h.registry.getEditor('history')!.component();
    h.doc.getElementById('mount')!.appendChild(editor.element);
    const panel = makePanelInitCtx('history:a0000031');
    editor.init({ topic: 'a0000031', title: 'Job 31' }, panel.ctx);
    await flushPromises();
    expect(editor.element.querySelector('.wb-history-log')?.textContent).toContain('Done.');
    expect(editor.element.querySelector('.wb-history-ro-bar')?.textContent).toContain('cleared from this page');
    // A conversation the library has no name for keeps the one it was opened by.
    expect(panel.setTitle).toHaveBeenLastCalledWith('Job 31');
    editor.update?.({ topic: 'a0000031' });
    editor.update?.({ id: '31' });
    expect(h.getJson).toHaveBeenCalledTimes(1);
    expect(panel.setTitle).toHaveBeenLastCalledWith('Job 31');

    editor.update?.({ topic: 'a0000032', title: 'Check of job 31' });
    await flushPromises();
    expect(editor.element.querySelector('.wb-history-log')?.textContent).toBe('This topic was taken off the list, and the gateway kept no record of what was said in it.');
    editor.dispose();
    h.cleanup();
  });

  it('highlights matches safely without XSS and scrolls active hit into view', async () => {
    const h = setupHistoryHarness({
      '/api/history/read?id=20': {
        session: {
          id: 20,
          key: 'web#main#t20',
          title: 'XSS check',
          agent: 'alpha',
          platform: 'web',
          lastAt: 1_700_000_000_000,
          messages: 1,
        },
        messages: [
          {
            id: 'm1',
            own: false,
            html: '<p>Literal &lt;img src=x onerror=alert(1)&gt; and &lt;img src=x onerror=alert(1)&gt;</p>',
            at: 1_700_000_000_000,
            buttons: [],
          },
        ],
      },
    });

    await h.manager.activate('history');
    setLocale('zh-CN');
    const editor = h.registry.getEditor('history')!.component();
    h.doc.getElementById('mount')!.appendChild(editor.element);
    const panel = makePanelInitCtx('history:20');
    editor.init({ id: '20', query: '<img src=x onerror=alert(1)>' }, panel.ctx);
    await flushPromises();

    const marks = editor.element.querySelectorAll<HTMLElement>('mark.fh-search-hit');
    expect(marks.length).toBe(2);
    expect(editor.element.querySelector('img')).toBeNull();
    expect(marks[0]?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('第 1/2 处');

    const scrollSpy = vi.fn();
    marks[1]!.scrollIntoView = scrollSpy;
    editor.element.querySelector<HTMLButtonElement>('.wb-history-find-next')!.click();
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'center' });
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('第 2/2 处');

    editor.dispose();
    h.cleanup();
  });

  it('supports unified keyboard navigation and batch open/export in history view', async () => {
    const onExportSessions = vi.fn();
    const h = setupHistoryHarness(
      {
        '/api/history': {
          enabled: true,
          sessions: [
            { id: 10, key: 'web#main#t1', title: 'Session A', agent: 'alpha', platform: 'web', lastAt: 1_700_000_000_000, messages: 2 },
            { id: 11, key: 'web#main#t2', title: 'Session B', agent: 'alpha', platform: 'web', lastAt: 1_700_000_010_000, messages: 3 },
            { id: 12, key: 'web#main#t3', title: 'Session C', agent: 'beta', platform: 'web', lastAt: 1_700_000_020_000, messages: 1 },
          ],
        },
      },
      [],
      { onExportSessions },
    );

    await h.manager.activate('history');
    const view = h.registry.getView('history')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('history').ctx);
    await flushPromises();

    const rows = Array.from(view.element.querySelectorAll<HTMLElement>('[data-hist]'));
    expect(rows.length).toBe(3);

    // ArrowDown moves focus
    rows[0]!.focus();
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(h.doc.activeElement).toBe(rows[1]);

    // Space selects row 1, Shift+Click row 2 selects range [11, 12]
    rows[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    rows[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    expect(view.element.querySelector('.fh-list-batch-count')?.textContent).toBe('2 selected');

    // Batch Export
    view.element.querySelector<HTMLButtonElement>('[data-batch-action="export"]')!.click();
    await flushPromises();
    expect(onExportSessions).toHaveBeenCalledWith([
      { id: '11', title: 'Session B', query: undefined },
      { id: '12', title: 'Session C', query: undefined },
    ]);
    expect(view.element.querySelector('.fh-list-batch')).toBeNull();

    // Mod+A selects all 3, Batch Open opens all 3
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
    expect(view.element.querySelector('.fh-list-batch-count')?.textContent).toBe('3 selected');
    view.element.querySelector<HTMLButtonElement>('[data-batch-action="open"]')!.click();
    expect(h.openEditor).toHaveBeenCalledTimes(3);

    view.dispose();
    h.cleanup();
  });

  it('displays exact total count, filtered ratio, and backward-compatible fallback when total is absent', async () => {
    const sessions = [
      {
        id: 10,
        key: 'web#main#t1',
        title: 'Build pipeline',
        agent: 'alpha',
        platform: 'web',
        lastAt: 1_700_000_000_000,
        messages: 4,
      },
      {
        id: 11,
        key: 'slack#eng#t2',
        title: 'Incident review',
        agent: 'beta',
        platform: 'slack',
        lastAt: 1_700_000_010_000,
        messages: 2,
      },
    ];

    // 1. Exact total with next cursor -> shows exact total without '+'
    const h1 = setupHistoryHarness({
      '/api/history': { enabled: true, sessions, total: 120, next: 'cursor-2' },
    });
    await h1.manager.activate('history');
    const view1 = h1.registry.getView('history')!.component();
    h1.doc.getElementById('mount')!.appendChild(view1.element);
    view1.init(undefined, makePanelInitCtx('history').ctx);
    await flushPromises();

    expect(view1.element.querySelector('.wb-history-count')?.textContent).toBe('120 conversations');

    // 2. Client filter active -> shows visible / total
    const webChip = view1.element.querySelector<HTMLButtonElement>('[data-fb-group="platform"][data-fb-value="web"]')!;
    webChip.click();
    expect(view1.element.querySelector('.wb-history-count')?.textContent).toBe('1 / 120 conversations');

    // Unfilter -> returns to exact total
    webChip.click();
    expect(view1.element.querySelector('.wb-history-count')?.textContent).toBe('120 conversations');
    view1.dispose();
    h1.cleanup();

    // 3. Singular exact total (1) and empty exact total (0)
    const h2 = setupHistoryHarness({
      '/api/history': { enabled: true, sessions: [sessions[0]!], total: 1 },
    });
    await h2.manager.activate('history');
    const view2 = h2.registry.getView('history')!.component();
    h2.doc.getElementById('mount')!.appendChild(view2.element);
    view2.init(undefined, makePanelInitCtx('history').ctx);
    await flushPromises();
    expect(view2.element.querySelector('.wb-history-count')?.textContent).toBe('1 conversation');
    view2.dispose();
    h2.cleanup();

    const h3 = setupHistoryHarness({
      '/api/history': { enabled: true, sessions: [], total: 0 },
    });
    await h3.manager.activate('history');
    const view3 = h3.registry.getView('history')!.component();
    h3.doc.getElementById('mount')!.appendChild(view3.element);
    view3.init(undefined, makePanelInitCtx('history').ctx);
    await flushPromises();
    expect(view3.element.querySelector('.wb-history-count')?.textContent).toBe('');
    view3.dispose();
    h3.cleanup();

    // 4. Legacy response without total -> falls back to loaded count with '+' when next is present
    const h4 = setupHistoryHarness({
      '/api/history': { enabled: true, sessions, next: 'cursor-2' },
    });
    await h4.manager.activate('history');
    const view4 = h4.registry.getView('history')!.component();
    h4.doc.getElementById('mount')!.appendChild(view4.element);
    view4.init(undefined, makePanelInitCtx('history').ctx);
    await flushPromises();
    expect(view4.element.querySelector('.wb-history-count')?.textContent).toBe('2+ conversations');
    view4.dispose();
    h4.cleanup();
  });

  it('passes hit message id from search rows on click and keyboard Enter across same-session hits', async () => {
    const h = setupHistoryHarness({
      '/api/history': { enabled: true, sessions: [] },
      '/api/history/search?q=hello%20First': {
        enabled: true,
        hits: [
          {
            session: 10,
            message: 3,
            at: 1_700_000_030_000,
            title: 'Multi-term chat',
            agent: 'alpha',
            platform: 'web',
            role: 'agent',
            excerpt: 'First later hello',
          },
          {
            session: 10,
            message: 2,
            at: 1_700_000_020_000,
            title: 'Multi-term chat',
            agent: 'alpha',
            platform: 'web',
            role: 'user',
            excerpt: 'hello middle First',
          },
        ],
        more: false,
      },
    });

    await h.manager.activate('history');
    const view = h.registry.getView('history')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('history').ctx);
    await flushPromises();

    const searchInput = view.element.querySelector<HTMLInputElement>('.wb-history-q')!;
    searchInput.value = 'hello First';
    view.element.querySelector<HTMLButtonElement>('.wb-history-go')!.click();
    await flushPromises();

    const rows = Array.from(view.element.querySelectorAll<HTMLElement>('[data-hist]'));
    expect(rows.length).toBe(2);
    expect(rows[0]?.getAttribute('data-hist-msg')).toBe('3');
    expect(rows[1]?.getAttribute('data-hist-msg')).toBe('2');

    // Mouse / touch click opens hit #3 with stable tab id for session 10
    rows[0]!.click();
    expect(h.openEditor).toHaveBeenLastCalledWith(
      'history',
      { id: '10', title: 'Multi-term chat', query: 'hello First', message: 3 },
      { id: 'history:10' },
    );

    // Keyboard ArrowDown moves between same-session hits and Enter opens hit #2
    const rowsAfterClick = Array.from(view.element.querySelectorAll<HTMLElement>('[data-hist]'));
    rowsAfterClick[0]!.focus();
    rowsAfterClick[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(h.doc.activeElement).toBe(rowsAfterClick[1]);
    rowsAfterClick[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(h.openEditor).toHaveBeenLastCalledWith(
      'history',
      { id: '10', title: 'Multi-term chat', query: 'hello First', message: 2 },
      { id: 'history:10' },
    );

    view.dispose();
    h.cleanup();
  });

  it('highlights multi-word search terms separately, lands on the clicked message, and switches on same-session update', async () => {
    const h = setupHistoryHarness({
      '/api/history/read?id=10': {
        session: {
          id: 10,
          key: 'web#main#t10',
          title: 'Multi-term chat',
          agent: 'alpha',
          platform: 'web',
          lastAt: 1_700_000_030_000,
          messages: 3,
        },
        messages: [
          { id: 'h1', own: true, html: '<p>hello alone</p>', at: 1_700_000_010_000, buttons: [] },
          { id: 'h2', own: false, html: '<p>hello middle First</p>', at: 1_700_000_020_000, buttons: [] },
          { id: 'h3', own: false, html: '<p>First later hello</p>', at: 1_700_000_030_000, buttons: [] },
        ],
      },
    });

    await h.manager.activate('history');
    const editor = h.registry.getEditor('history')!.component();
    h.doc.getElementById('mount')!.appendChild(editor.element);
    const panel = makePanelInitCtx('history:10');
    editor.init({ id: '10', title: 'Multi-term chat', query: 'hello First', message: 3 }, panel.ctx);
    await flushPromises();

    const msg1 = editor.element.querySelector<HTMLElement>('[data-k="h:h1"]')!;
    const msg2 = editor.element.querySelector<HTMLElement>('[data-k="h:h2"]')!;
    const msg3 = editor.element.querySelector<HTMLElement>('[data-k="h:h3"]')!;

    // Both terms highlighted separately in messages 2 and 3; distractor message 1 does not steal focus
    expect(Array.from(msg2.querySelectorAll('mark.fh-search-hit')).map((m) => m.textContent)).toEqual(['hello', 'First']);
    expect(Array.from(msg3.querySelectorAll('mark.fh-search-hit')).map((m) => m.textContent)).toEqual(['First', 'hello']);
    const current1 = editor.element.querySelector<HTMLElement>('mark.fh-search-hit.is-current');
    expect(current1).not.toBeNull();
    expect(msg3.contains(current1)).toBe(true);
    expect(msg1.contains(current1)).toBe(false);
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('4 / 5');

    // Reusing the open tab for another hit in the same session moves focus to message 2 without re-fetching
    editor.update?.({ id: '10', title: 'Multi-term chat', query: 'hello First', message: 2 });
    expect(h.getJson).toHaveBeenCalledTimes(1);
    const current2 = editor.element.querySelector<HTMLElement>('mark.fh-search-hit.is-current');
    expect(current2).not.toBeNull();
    expect(msg2.contains(current2)).toBe(true);
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('2 / 5');

    // Manual find, next/prev, and clear continue to work as before
    const findInput = editor.element.querySelector<HTMLInputElement>('.wb-history-find-input')!;
    findInput.value = 'middle';
    findInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('1 / 1');
    editor.element.querySelector<HTMLButtonElement>('.wb-history-find .fh-search-clear')!.click();
    expect(editor.element.querySelectorAll('mark.fh-search-hit').length).toBe(0);
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('');

    editor.dispose();
    h.cleanup();
  });

  it('keeps truncation notice without focusing another message when the hit is outside loaded messages', async () => {
    const h = setupHistoryHarness({
      '/api/history/read?id=10': {
        session: {
          id: 10,
          key: 'web#main#t10',
          title: 'Long chat',
          agent: 'alpha',
          platform: 'web',
          lastAt: 1_700_000_102_000,
          messages: 600,
        },
        messages: [
          { id: 'h101', own: true, html: '<p>hello alone</p>', at: 1_700_000_101_000, buttons: [] },
          { id: 'h102', own: false, html: '<p>hello middle First</p>', at: 1_700_000_102_000, buttons: [] },
        ],
        note: 'Showing latest 500 messages.',
      },
    });

    await h.manager.activate('history');
    const editor = h.registry.getEditor('history')!.component();
    h.doc.getElementById('mount')!.appendChild(editor.element);
    const panel = makePanelInitCtx('history:10');
    editor.init({ id: '10', title: 'Long chat', query: 'hello First', message: 3 }, panel.ctx);
    await flushPromises();

    expect(editor.element.querySelector('.wb-history-note')?.textContent).toContain('Showing latest 500 messages.');
    expect(editor.element.querySelectorAll('mark.fh-search-hit').length).toBe(3);
    expect(editor.element.querySelector('mark.fh-search-hit.is-current')).toBeNull();
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('0 / 3');

    // User can still step through loaded matches manually
    editor.element.querySelector<HTMLButtonElement>('.wb-history-find-next')!.click();
    expect(editor.element.querySelector('.wb-history-find-count')?.textContent).toBe('1 / 3');
    expect(editor.element.querySelector('mark.fh-search-hit.is-current')).not.toBeNull();

    editor.dispose();
    h.cleanup();
  });

  it('highlights only the active hit message for same-session search hits across clicks, keyboard, redraws, and regular list', async () => {
    const h = setupHistoryHarness({
      '/api/history': {
        enabled: true,
        sessions: [
          {
            id: 10,
            key: 'web#main#t10',
            title: 'Multi-term chat',
            agent: 'alpha',
            platform: 'web',
            lastAt: 1_700_000_030_000,
            messages: 3,
          },
          {
            id: 11,
            key: 'web#main#t11',
            title: 'Other chat',
            agent: 'beta',
            platform: 'web',
            lastAt: 1_700_000_010_000,
            messages: 2,
          },
        ],
      },
      '/api/history/search?q=hello%20First': {
        enabled: true,
        hits: [
          {
            session: 10,
            message: 3,
            at: 1_700_000_030_000,
            title: 'Multi-term chat',
            agent: 'alpha',
            platform: 'web',
            role: 'agent',
            excerpt: 'First later hello',
          },
          {
            session: 10,
            message: 2,
            at: 1_700_000_020_000,
            title: 'Multi-term chat',
            agent: 'alpha',
            platform: 'web',
            role: 'user',
            excerpt: 'hello middle First',
          },
          {
            session: 11,
            message: 3,
            at: 1_700_000_010_000,
            title: 'Other chat',
            agent: 'beta',
            platform: 'web',
            role: 'user',
            excerpt: 'hello First other',
          },
        ],
        more: false,
      },
    });

    await h.manager.activate('history');
    const view = h.registry.getView('history')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('history').ctx);
    await flushPromises();

    const activeHitKeys = () =>
      Array.from(view.element.querySelectorAll<HTMLElement>('.hist-item.on')).map(
        (el) => `${el.getAttribute('data-hist')}:${el.getAttribute('data-hist-msg') ?? ''}`,
      );

    const searchInput = view.element.querySelector<HTMLInputElement>('.wb-history-q')!;
    searchInput.value = 'hello First';
    view.element.querySelector<HTMLButtonElement>('.wb-history-go')!.click();
    await flushPromises();

    // Click hit #3 in session 10 -> only 10:3 is active
    const initialRows = Array.from(view.element.querySelectorAll<HTMLElement>('[data-hist]'));
    initialRows[0]!.click();
    expect(activeHitKeys()).toEqual(['10:3']);

    // Keyboard ArrowDown + Enter to hit #2 in session 10 -> only 10:2 is active
    const rowsAfterClick = Array.from(view.element.querySelectorAll<HTMLElement>('[data-hist]'));
    rowsAfterClick[0]!.focus();
    rowsAfterClick[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    rowsAfterClick[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(activeHitKeys()).toEqual(['10:2']);

    // List redraw (update + locale change + filter toggle) keeps only 10:2 active
    view.update?.(undefined);
    expect(activeHitKeys()).toEqual(['10:2']);
    h.events.emit('locale.change', { locale: 'zh-CN' });
    expect(activeHitKeys()).toEqual(['10:2']);
    h.events.emit('locale.change', { locale: 'en' });
    const alphaChip = view.element.querySelector<HTMLButtonElement>('[data-fb-group="agent"][data-fb-value="alpha"]')!;
    alphaChip.click();
    expect(activeHitKeys()).toEqual(['10:2']);
    alphaChip.click();
    expect(activeHitKeys()).toEqual(['10:2']);

    // Multi-select checkboxes remain independent per hit row
    const rowsForSelect = Array.from(view.element.querySelectorAll<HTMLElement>('[data-hist]'));
    rowsForSelect[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    expect(rowsForSelect[0]!.getAttribute('aria-selected')).toBe('true');
    expect(rowsForSelect[1]!.getAttribute('aria-selected')).not.toBe('true');
    expect(activeHitKeys()).toEqual(['10:2']);

    // Opening via command switches active hit; opening without message does not light up multiple hits
    await h.registry.commands.execute('history.open', { id: '10', message: 3 });
    expect(activeHitKeys()).toEqual(['10:3']);
    await h.registry.commands.execute('history.open', { id: '10' });
    expect(activeHitKeys()).toEqual([]);

    // Re-select hit 10:2, then clear search -> regular session list still highlights session 10
    await h.registry.commands.execute('history.open', { id: '10', message: 2 });
    expect(activeHitKeys()).toEqual(['10:2']);
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(activeHitKeys()).toEqual(['10:']);

    view.dispose();
    h.cleanup();
  });
});
