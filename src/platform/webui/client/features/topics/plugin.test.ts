// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Emitter } from '../../base/event.js';
import { setLocale } from '../../i18n/index.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import type { ApiClient } from '../../services/api.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import { createTopicsPlugin, type TopicsPluginDeps } from './plugin.js';
import type { Topic } from './types.js';

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: 'Sample topic',
    lastAt: 1_700_000_000_000,
    ...overrides,
  };
}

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
  return {
    id,
    api: {
      id,
      group: 'sidebar' as const,
      params: undefined,
      onDidVisibilityChange: vis.event,
      onDidDimensionsChange: dim.event,
      setTitle: vi.fn(),
      setBadge: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
    },
  };
}

function setupHarness(initialTopics: Topic[], activeId = '', extraDeps: Partial<TopicsPluginDeps> = {}) {
  document.body.innerHTML = '<div id="mount"></div>';
  const doc = document;
  const win = window;

  let topics = initialTopics.slice();
  let currentActiveId = activeId;

  const registry = new ContributionRegistry({ openEditor: vi.fn() });
  const events = new WebuiEventBus();
  const storage = new StorageService('', makeMemoryStorage());
  const postJson = vi.fn(async () => ({}));
  const getJson = vi.fn(async () => ({}));
  const api: ApiClient = {
    post: vi.fn(async () => new Response('{}')),
    get: vi.fn(async () => new Response('{}')),
    getJson: getJson as ApiClient['getJson'],
    postJson: postJson as ApiClient['postJson'],
  };
  const openTopic = vi.fn((id: string) => {
    currentActiveId = id;
  });
  const topicsBridge: PluginTopicsBridge = {
    list: () => topics,
    active: () => topics.find((t) => t.id === currentActiveId),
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

  const plugin = createTopicsPlugin({
    doc,
    win,
    registry,
    now: () => 1_700_000_060_000,
    confirmFn: () => true,
    alertFn: vi.fn(),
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
    postJson,
    openTopic,
    manager,
    setTopics(next: Topic[]) {
      topics = next;
      events.emit('topic.list', { topics: next });
    },
    setActive(id: string | undefined) {
      currentActiveId = id ?? '';
      events.emit('topic.active', { id, topic: topics.find((t) => t.id === id) });
    },
    cleanup() {
      manager.dispose();
      events.dispose();
      registry.dispose();
      document.body.innerHTML = '';
    },
  };
}

describe('topics built-in plugin', () => {
  beforeEach(() => {
    setLocale('en');
  });

  afterEach(() => {
    // Test files share a process: the next one expects English.
    setLocale('en');
    vi.useRealTimers();
  });

  it('activates, registers view/activity/commands/menus, and cleans up on deactivate', async () => {
    const t1 = makeTopic({ id: 't1', title: 'Alpha', stage: 'answer', asking: true });
    const t2 = makeTopic({ id: 't2', title: 'Beta', live: true });
    const h = setupHarness([t1, t2], 't2');

    await h.manager.activate('topics');
    expect(h.manager.getStatus('topics')).toBe('active');

    const view = h.registry.getView('topics');
    expect(view?.part).toBe('sidebar');

    const activity = h.registry.getActivity('topics');
    expect(activity?.view).toBe('topics');
    expect(h.registry.getActivityBadge('topics')).toBe(1);

    expect(h.registry.commands.has('topics.new')).toBe(true);
    expect(h.registry.commands.has('topics.markAllRead')).toBe(true);
    expect(h.registry.commands.has('topics.clearUnstarred')).toBe(true);

    const rowMenus = h.registry.listMenuItems('topic.row', t1);
    expect(rowMenus.map((m) => m.id)).toEqual([
      'topics.star',
      'topics.copyRef',
      'topics.fork',
      'topics.openInNewTab',
      'topics.endAgent',
      'topics.delete',
    ]);

    h.manager.deactivate('topics');
    expect(h.registry.getView('topics')).toBeUndefined();
    expect(h.registry.getActivity('topics')).toBeUndefined();
    expect(h.registry.commands.has('topics.new')).toBe(false);
    expect(h.registry.listMenuItems('topic.row', t1)).toEqual([]);

    h.cleanup();
  });

  it('lists the bookmarked files and folders under the starred topics, and opens one where it is', async () => {
    let list: Array<Record<string, unknown>> = [
      { host: 'local', path: '/workspace/demo-repo' },
      { host: 'myhost', path: '/srv/api/main.go', name: 'Entry point', kind: 'file' },
    ];
    const answer = (): Response => new Response(JSON.stringify({ ok: true, bookmarks: list }));
    const post = vi.fn(async (_path: string, body: unknown) => {
      const { op, ...b } = body as { op: string; path: string; name?: string };
      const at = list.findIndex((x) => x.path === b.path);
      list = op === 'remove' ? list.filter((_, i) => i !== at) : list.map((x, i) => (i === at ? { ...x, name: b.name } : x));
      return answer();
    });
    const open = vi.fn();
    const files = { api: { get: vi.fn(async () => answer()), post }, open };
    const h = setupHarness([makeTopic({ id: 's1', title: 'Starred note', starred: true })], '', { files });
    await h.manager.activate('topics');
    const all = h.registry.getView('topics')!.component();
    const stars = h.registry.getView('starred')!.component();
    h.doc.getElementById('mount')!.append(all.element, stars.element);
    all.init(undefined, makePanelInitCtx('topics'));
    stars.init(undefined, makePanelInitCtx('starred'));
    const heard = vi.fn();
    document.addEventListener('fh:files-bookmarks', heard);
    const rows = (): HTMLElement[] => [...stars.element.querySelectorAll<HTMLElement>('.fh-favs-row')];
    const names = (): Array<string | null | undefined> => rows().map((r) => r.querySelector('.fh-favs-name')?.textContent);
    await vi.waitFor(() => expect(names()).toEqual(['demo-repo', 'Entry point']));

    expect(all.element.querySelector('.fh-favs')).toBeNull();
    expect(stars.element.querySelector('[data-topic="s1"]')).not.toBeNull();
    expect(rows().map((r) => r.querySelector('.fh-favs-machine')?.textContent)).toEqual([undefined, 'myhost']);
    rows()[1]!.click();
    expect(open).toHaveBeenCalledWith({ host: 'myhost', path: '/srv/api/main.go', name: 'Entry point', kind: 'file' });

    rows()[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    h.doc.querySelector<HTMLElement>('.fh-menu:not([hidden]) [data-menu-id="remove"]')!.click();
    await vi.waitFor(() => expect(names()).toEqual(['Entry point']));
    expect(post).toHaveBeenCalledWith('/api/files/bookmarks', { op: 'remove', host: 'local', path: '/workspace/demo-repo' }, 1);
    // The file window shows the same list, from another bundle.
    expect((heard.mock.calls[0]![0] as CustomEvent<{ list: unknown[] }>).detail.list).toHaveLength(1);

    document.removeEventListener('fh:files-bookmarks', heard);
    all.dispose();
    stars.dispose();
    h.cleanup();
  });

  it('has no files group in Starred while the file window is off', async () => {
    const h = setupHarness([makeTopic({ id: 's1', title: 'Starred note', starred: true })]);
    await h.manager.activate('topics');
    const stars = h.registry.getView('starred')!.component();
    stars.init(undefined, makePanelInitCtx('starred'));
    expect(stars.element.querySelector('.fh-favs')).toBeNull();
    stars.dispose();
    h.cleanup();
  });

  it('shows starred topics in a view and button of their own, beside all topics', async () => {
    const plain = makeTopic({ id: 'p1', title: 'Parent task', live: true });
    const starred = makeTopic({ id: 's1', title: 'Starred note', starred: true });
    const h = setupHarness([plain, starred], 'p1');

    await h.manager.activate('topics');
    expect(h.registry.getView('starred')?.part).toBe('sidebar');
    expect(h.registry.getActivity('starred')).toMatchObject({ view: 'starred', icon: 'star', order: 11 });

    const all = h.registry.getView('topics')!.component();
    const stars = h.registry.getView('starred')!.component();
    h.doc.getElementById('mount')!.append(all.element, stars.element);
    all.init(undefined, makePanelInitCtx('topics'));
    stars.init(undefined, makePanelInitCtx('starred'));

    expect(all.element.querySelector('.fh-seg')).toBeNull();
    expect(all.element.querySelector('[data-topic="p1"]')).not.toBeNull();
    expect(all.element.querySelector('[data-action-id="topics.clearUnstarred"]')).not.toBeNull();
    expect(stars.element.querySelector('[data-topic="s1"]')).not.toBeNull();
    expect(stars.element.querySelector('[data-topic="p1"]')).toBeNull();
    expect(stars.element.querySelector('[data-action-id="topics.clearUnstarred"]')).toBeNull();
    // The list ids the page and its tests look up belong to all topics, whichever view is built first.
    expect(all.element.querySelector('#topics')).not.toBeNull();
    expect(stars.element.querySelector('#topics')).toBeNull();

    // Each keeps its own search.
    const q = stars.element.querySelector<HTMLInputElement>('.fh-fb-q')!;
    q.value = 'no-such-topic';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    expect(stars.element.querySelector('.topics-empty')).not.toBeNull();
    expect(all.element.querySelector('[data-topic="p1"]')).not.toBeNull();

    // A topic starred from the list moves into the starred view.
    h.setTopics([{ ...plain, starred: true }, starred]);
    q.value = '';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    expect(stars.element.querySelector('[data-topic="p1"]')).not.toBeNull();

    all.dispose();
    stars.dispose();
    h.cleanup();
  });

  it('heads the starred view by state, as the list does, and only there lists the starred that are stopped', async () => {
    const topics = [
      makeTopic({ id: 'plain', title: 'Plain', live: true }),
      makeTopic({ id: 's-run', title: 'Runs', starred: true, live: true, running: true }),
      makeTopic({ id: 's-idle', title: 'Idles', starred: true, live: true }),
      makeTopic({ id: 's-off', title: 'Ended', starred: true }),
      makeTopic({ id: 'off', title: 'Ended too' }),
    ];
    const h = setupHarness(topics);
    await h.manager.activate('topics');
    const drawn = (id: 'topics' | 'starred'): (string | null | undefined)[] => {
      const view = h.registry.getView(id)!.component();
      h.doc.getElementById('mount')!.append(view.element);
      view.init(undefined, makePanelInitCtx(id));
      const out = [...view.element.querySelectorAll<HTMLElement>('.wb-topics-grp, [data-topic]')].map((el) => el.dataset.topic ?? el.textContent);
      expect(view.element.querySelector('[data-topic="s-idle"] .topic-star-mark')).not.toBeNull();
      view.dispose();
      return out;
    };
    expect(drawn('topics')).toEqual(['Running 1', 's-run', 'Idle', 's-idle', 'plain', 'Stopped', 'off']);
    expect(drawn('starred')).toEqual(['Running 1', 's-run', 'Idle', 's-idle', 'Stopped', 's-off']);
    h.cleanup();
  });

  it('keeps a stored choice of the state filter that was called "No agent"', async () => {
    const h = setupHarness([makeTopic({ id: 'i1', live: true }), makeTopic({ id: 'x1' }), makeTopic({ id: 'x2', starred: true })]);
    h.storage.scope('plugin:topics').setJson('aa_topic_filter', JSON.stringify({ q: '', sel: { state: ['none'] } }));
    await h.manager.activate('topics');
    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.append(view.element);
    view.init(undefined, makePanelInitCtx('topics'));
    expect([...view.element.querySelectorAll<HTMLElement>('[data-topic]')].map((el) => el.dataset.topic)).toEqual(['x2', 'x1']);
    view.dispose();
    h.cleanup();
  });

  it('folds subtopics, filters, and opens topics', async () => {
    const parent = makeTopic({ id: 'p1', title: 'Parent task', live: true });
    const child = makeTopic({ id: 'c1', title: 'Subtask', parent: 'p1', live: true });
    const starred = makeTopic({ id: 's1', title: 'Starred note', starred: true });
    const h = setupHarness([parent, child, starred], 'p1');

    await h.manager.activate('topics');
    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('topics'));

    // Parent is expanded because active topic is p1? Wait: child is under p1, default folded unless child is active.
    expect(view.element.querySelector('[data-topic="p1"]')).not.toBeNull();
    expect(view.element.querySelector('[data-topic="c1"]')).toBeNull();
    // Unfold p1
    const foldBtn = view.element.querySelector<HTMLButtonElement>('[data-fold="p1"]')!;
    foldBtn.click();
    expect(view.element.querySelector('[data-topic="c1"]')).not.toBeNull();

    // A starred topic whose agent is not running is on the starred page only.
    expect(view.element.querySelector('[data-topic="s1"]')).toBeNull();

    // Click row to open topic
    view.element.querySelector<HTMLElement>('[data-topic="c1"]')!.click();
    expect(h.openTopic).toHaveBeenCalledWith('c1');

    // Filter via filterbar
    const searchInput = view.element.querySelector<HTMLInputElement>('.fh-fb-q')!;
    searchInput.value = 'no-such-topic';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(view.element.querySelector('.topics-empty')).not.toBeNull();
    view.element.querySelector<HTMLButtonElement>('[data-filter-clear]')!.click();
    expect(view.element.querySelector('[data-topic="p1"]')).not.toBeNull();

    view.dispose();
    h.cleanup();
  });

  it('builds topic.row menu dynamically via ContributionRegistry when/disabled and executes actions', async () => {
    const onStarTopic = vi.fn();
    const onForkTopic = vi.fn();
    const onEndTopic = vi.fn();
    const onDeleteTopic = vi.fn();

    const busyStarred = makeTopic({
      id: 't-busy',
      title: 'Busy starred',
      starred: true,
      running: true,
      live: true,
    });
    const noForkIdle = makeTopic({
      id: 't-nofork',
      title: 'No fork',
      live: false,
      agent: { id: 'worker', harness: 'codex', canFork: false },
    });

    const h = setupHarness([busyStarred, noForkIdle], '', {
      onStarTopic,
      onForkTopic,
      onEndTopic,
      onDeleteTopic,
    });

    await h.manager.activate('topics');
    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('topics'));

    // Open menu on busyStarred
    const moreBtn = view.element.querySelector<HTMLButtonElement>('[data-rm="topic:t-busy"]')!;
    moreBtn.click();

    const menuEl = h.doc.querySelector<HTMLElement>('.wb-topic-row-menu')!;
    expect(menuEl.hidden).toBe(false);
    expect(menuEl.querySelector('[data-menu-id="topics.unstar"]')).not.toBeNull();
    expect(menuEl.querySelector('[data-menu-id="topics.star"]')).toBeNull();
    const forkBtn = menuEl.querySelector<HTMLButtonElement>('[data-menu-id="topics.fork"]')!;
    expect(forkBtn.disabled).toBe(true);

    // Click Unstar
    menuEl.querySelector<HTMLButtonElement>('[data-menu-id="topics.unstar"]')!.click();
    expect(onStarTopic).toHaveBeenCalledWith('t-busy', false);

    // Verify menu groups for noForkIdle (hides fork, disables endAgent)
    const groups = h.registry.listMenuGroups('topic.row', noForkIdle);
    const flat = groups.flat();
    expect(flat.some((r) => r.item.id === 'topics.fork')).toBe(false);
    const endEntry = flat.find((r) => r.item.id === 'topics.endAgent');
    expect(endEntry?.disabled).toBe(true);
    expect(endEntry?.disabledReason).toBeTruthy();

    // Execute delete directly via menu contribution
    const delEntry = flat.find((r) => r.item.id === 'topics.delete')!;
    await delEntry.item.run(noForkIdle);
    expect(onDeleteTopic).toHaveBeenCalledWith('t-nofork');
    expect(flat.some((r) => r.item.id === 'topics.promote')).toBe(false);

    // Verify promote menu item appears only for sub-agent topics (with parent)
    const onPromoteTopic = vi.fn();
    const subTopic = makeTopic({ id: 't-sub', title: 'Sub task', parent: 't-busy' });
    const hSub = setupHarness([busyStarred, subTopic], '', { onPromoteTopic });
    await hSub.manager.activate('topics');
    const subGroups = hSub.registry.listMenuGroups('topic.row', subTopic).flat();
    const promoteEntry = subGroups.find((r) => r.item.id === 'topics.promote');
    expect(promoteEntry).toBeDefined();
    expect(promoteEntry!.item.icon).toBe('arrowUp');
    await promoteEntry!.item.run(subTopic);
    expect(onPromoteTopic).toHaveBeenCalledWith('t-sub');
    hSub.cleanup();

    view.dispose();
    h.cleanup();
  });

  it('responds to topic.list, topic.active, locale.change events and executes commands', async () => {
    const onCreateTopic = vi.fn();
    const onMarkAllRead = vi.fn();
    const onClearUnstarred = vi.fn();
    const t1 = makeTopic({ id: 't1', title: 'First', stage: 'answer', asking: true });
    const h = setupHarness([t1], '', { onCreateTopic, onMarkAllRead, onClearUnstarred });

    const badgeListener = vi.fn();
    h.registry.onDidChangeActivityBadges(badgeListener);

    await h.manager.activate('topics');
    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('topics'));

    expect(h.registry.getActivityBadge('topics')).toBe(1);

    // A question waits for its answer with the topic in front too
    h.setActive('t1');
    expect(h.registry.getActivityBadge('topics')).toBe(1);
    h.setTopics([makeTopic({ id: 't1', title: 'First', running: true })]);
    expect(h.registry.getActivityBadge('topics')).toBeNull();
    expect(badgeListener).toHaveBeenCalled();

    // Adding a new topic via topic.list event re-renders the view
    const t2 = makeTopic({ id: 't2', title: 'Second', stage: 'failed' });
    h.setTopics([t1, t2]);
    expect(view.element.querySelector('[data-topic="t2"]')).not.toBeNull();
    expect(h.registry.getActivityBadge('topics')).toBe(2);

    // Locale change updates placeholders and menu labels
    setLocale('zh-CN');
    h.events.emit('locale.change', { locale: 'zh-CN' });
    const searchInput = view.element.querySelector<HTMLInputElement>('.fh-fb-q')!;
    expect(searchInput.placeholder).toBe('搜索话题');
    setLocale('en');

    // Commands
    await h.registry.executeCommand('topics.new');
    await h.registry.executeCommand('topics.markAllRead');
    await h.registry.executeCommand('topics.clearUnstarred');
    expect(onCreateTopic).toHaveBeenCalledTimes(1);
    expect(onMarkAllRead).toHaveBeenCalledTimes(1);
    expect(onClearUnstarred).toHaveBeenCalledTimes(1);

    view.dispose();
    h.cleanup();
  });

  it('supports unified keyboard navigation, range multi-select, and batch star/end/delete', async () => {
    const onStarTopic = vi.fn();
    const onEndTopic = vi.fn();
    const onDeleteTopic = vi.fn();
    const t1 = makeTopic({ id: 't1', title: 'Alpha', live: true, starred: false });
    const t2 = makeTopic({ id: 't2', title: 'Beta', live: false, starred: false });
    const t3 = makeTopic({ id: 't3', title: 'Gamma', live: true, starred: false });
    const h = setupHarness([t1, t2, t3], '', { onStarTopic, onEndTopic, onDeleteTopic });

    await h.manager.activate('topics');
    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('topics'));

    const rows = Array.from(view.element.querySelectorAll<HTMLElement>('[data-topic]'));
    expect(rows.length).toBe(3);

    // Keyboard navigation: ArrowDown / End / Home
    rows[0]!.focus();
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(h.doc.activeElement).toBe(rows[1]);
    rows[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(h.doc.activeElement).toBe(rows[2]);
    rows[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(h.doc.activeElement).toBe(rows[0]);

    // Space selects first row, Shift+Click third row selects all 3
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    rows[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    expect(view.element.querySelector('.fh-list-batch-count')?.textContent).toBe('3 selected');

    // Batch Star stars all 3 unstarred topics
    view.element.querySelector<HTMLButtonElement>('[data-batch-action="star"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(onStarTopic).toHaveBeenCalledTimes(3);
    expect(onStarTopic).toHaveBeenCalledWith('t1', true);
    expect(onStarTopic).toHaveBeenCalledWith('t2', true);
    expect(onStarTopic).toHaveBeenCalledWith('t3', true);

    // Mod+A selects all again; Batch End ends only live topics (t1, t3)
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
    view.element.querySelector<HTMLButtonElement>('[data-batch-action="end"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(onEndTopic).toHaveBeenCalledTimes(2);
    expect(onEndTopic).toHaveBeenCalledWith('t1');
    expect(onEndTopic).toHaveBeenCalledWith('t3');

    // Select all and Batch Delete
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
    view.element.querySelector<HTMLButtonElement>('[data-batch-action="delete"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(onDeleteTopic).toHaveBeenCalledTimes(3);

    // Select then Escape clears selection
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    expect(view.element.querySelector('.fh-list-batch')).not.toBeNull();
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(view.element.querySelector('.fh-list-batch')).toBeNull();

    view.dispose();
    h.cleanup();
  });

  it('patches only changed topic rows in place and defers paints while hidden', async () => {
    const topics: Topic[] = [
      makeTopic({ id: 't1', title: 'Alpha', lastAt: 300, msgCount: 2, live: true }),
      makeTopic({ id: 't2', title: 'Beta', lastAt: 200, msgCount: 1 }),
      makeTopic({ id: 't3', title: 'Gamma', lastAt: 100, msgCount: 1 }),
    ];
    const h = setupHarness(topics, 't1');
    await h.manager.activate('topics');

    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    const visListeners: Array<(visible: boolean) => void> = [];
    const baseCtx = makePanelInitCtx('topics');
    const panelCtx = {
      ...baseCtx,
      api: {
        ...baseCtx.api,
        isVisible: true,
        onDidVisibilityChange: (cb: (visible: boolean) => void) => {
          visListeners.push(cb);
          return { dispose() {} };
        },
      },
    };
    view.init(undefined, panelCtx);

    const row1Before = view.element.querySelector('[data-topic="t1"]')!;
    const row2Before = view.element.querySelector('[data-topic="t2"]')!;
    const row3Before = view.element.querySelector('[data-topic="t3"]')!;

    h.setTopics([topics[0]!, { ...topics[1]!, title: 'Beta updated' }, topics[2]!]);

    expect(view.element.querySelector('[data-topic="t1"]')).toBe(row1Before);
    expect(view.element.querySelector('[data-topic="t3"]')).toBe(row3Before);
    expect(view.element.querySelector('[data-topic="t2"]')).not.toBe(row2Before);
    expect(view.element.querySelector('[data-topic="t2"]')?.textContent).toContain('Beta updated');

    for (const cb of visListeners) cb(false);
    h.setTopics([topics[0]!, { ...topics[1]!, title: 'Beta updated' }, { ...topics[2]!, title: 'Gamma deferred' }]);
    expect(view.element.querySelector('[data-topic="t3"]')?.textContent).not.toContain('Gamma deferred');

    for (const cb of visListeners) cb(true);
    expect(view.element.querySelector('[data-topic="t3"]')?.textContent).toContain('Gamma deferred');

    view.dispose();
    h.cleanup();
  });

  it('draws a long list and its badges without going through every topic for every row', async () => {
    const SIZE = 400;
    let reads = 0;
    const counted = (i: number): Topic =>
      Object.defineProperty(makeTopic({ id: `t${i}`, title: `Topic ${i}`, lastAt: 1000 + i, live: true }), 'parent', {
        get: () => void reads++,
        enumerable: true,
      });
    const h = setupHarness([], 't0');
    await h.manager.activate('topics');
    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('topics'));

    h.setTopics(Array.from({ length: SIZE }, (_, i) => counted(i)));

    expect(view.element.querySelectorAll('[data-topic]')).toHaveLength(SIZE);
    expect(reads).toBeLessThan(SIZE * 40);

    view.dispose();
    h.cleanup();
  });

  it('counts a topic changed in place again, in the same turn of the event loop', async () => {
    const topic = makeTopic({ id: 't1', title: 'Alpha', msgCount: 1 });
    const h = setupHarness([topic], 'other');
    await h.manager.activate('topics');
    const badge = (): unknown => h.registry.listActivities().find((a) => a.id === 'topics')!.badge!();

    expect(badge()).toBeNull();
    topic.stage = 'decide';
    topic.lastAt = 1_700_000_050_000;
    h.events.emit('topic.list', { topics: [topic] });
    expect(badge()).toBe(1);
    h.cleanup();
  });

  it('keeps an open row menu anchored at the same spot across list repaints and age ticks, and closes if the row disappears', async () => {
    let nowMs = 1_700_000_060_000;
    const t1 = makeTopic({ id: 't1', title: 'Alpha', lastAt: 1_700_000_000_000, msgCount: 2, live: true });
    const t2 = makeTopic({ id: 't2', title: 'Beta', lastAt: 1_699_999_900_000, msgCount: 1, live: false });
    const h = setupHarness([t1, t2], 't1', { now: () => nowMs });
    await h.manager.activate('topics');

    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('topics'));

    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('data-rm') === 'topic:t1' && this.isConnected) {
        return { left: 220, right: 244, top: 140, bottom: 162, width: 24, height: 22, x: 220, y: 140, toJSON: () => ({}) } as DOMRect;
      }
      if (this.getAttribute('data-rm') === 'topic:t1' && !this.isConnected) {
        return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return origGetRect.call(this);
    });

    try {
      const moreBtn = view.element.querySelector<HTMLButtonElement>('[data-rm="topic:t1"]')!;
      moreBtn.click();

      const menuEl = h.doc.querySelector<HTMLElement>('.wb-topic-row-menu')!;
      expect(menuEl.hidden).toBe(false);
      const leftBefore = menuEl.style.left;
      const topBefore = menuEl.style.top;
      expect(topBefore).toBe('166px');

      // Advance time by 2 minutes and trigger a list repaint that replaces the row
      nowMs += 120_000;
      h.setTopics([{ ...t1, msgCount: 3 }, t2]);

      expect(menuEl.hidden).toBe(false);
      expect(menuEl.style.left).toBe(leftBefore);
      expect(menuEl.style.top).toBe(topBefore);
      expect(view.element.querySelector('[data-rm="topic:t1"]')?.getAttribute('aria-expanded')).toBe('true');

      // Full innerHTML rebuild when another topic is added still keeps the menu open and anchored
      const t3 = makeTopic({ id: 't3', title: 'Gamma', lastAt: 1_700_000_050_000, msgCount: 1 });
      h.setTopics([{ ...t1, msgCount: 3 }, t2, t3]);
      expect(menuEl.hidden).toBe(false);
      expect(menuEl.style.left).toBe(leftBefore);
      expect(menuEl.style.top).toBe(topBefore);

      // Removing the topic closes the open row menu
      h.setTopics([t2, t3]);
      expect(menuEl.hidden).toBe(true);
    } finally {
      rectSpy.mockRestore();
      view.dispose();
      h.cleanup();
    }
  });

  it('wakes prefetch when stream.state returns to open or the tab becomes visible again', async () => {
    vi.useFakeTimers({ now: 1_700_000_060_000 });
    let streamOpen = false;
    const fetched: string[] = [];
    const t1 = makeTopic({ id: 't1', title: 'Active', lastAt: 1_700_000_050_000, last: 't1.1.1' });
    const t2 = makeTopic({ id: 't2', title: 'Recent', lastAt: 1_700_000_040_000, last: 't2.1.5' });
    const t3 = makeTopic({ id: 't3', title: 'HiddenRecent', lastAt: 1_700_000_030_000, last: 't3.1.2' });
    const putCache = vi.fn(async () => true);
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetched.push(url);
      const id = new URL(url, 'http://localhost/').searchParams.get('t') ?? '';
      return {
        ok: true,
        json: async () => ({ topic: id, epoch: 1, last: id === 't2' ? 't2.1.5' : 't3.1.2', messages: [] }),
      } as unknown as Response;
    });

    const h = setupHarness([t1, t2], 't1', {
      prefetchDeps: {
        isDbAvailable: () => true,
        isStreamParked: () => false,
        isStreamOpen: () => streamOpen,
        getEpoch: () => 1,
        getVersion: () => undefined,
        isNewer: (a, b) => a !== b,
        peekCache: async () => null,
        putCache,
        snapshotMsgs: () => [],
        fetchFn: fetchFn as unknown as typeof fetch,
      },
    });

    const visDesc = Object.getOwnPropertyDescriptor(h.doc, 'visibilityState');
    try {
      await h.manager.activate('topics');

      // List arrives while the stream is still down: prefetch bails out.
      h.setTopics([t1, t2]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetched).toEqual([]);

      // Stream reopens quietly (no new topic.list event): prefetch wakes and fetches t2.
      streamOpen = true;
      h.events.emit('stream.state', { state: 'open' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetched).toEqual(['api/topic?t=t2']);

      // Tab hides briefly (< parkMs, stream stays open) while t3 updates.
      Object.defineProperty(h.doc, 'visibilityState', { value: 'hidden', configurable: true });
      h.setTopics([t1, t2, t3]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetched).toEqual(['api/topic?t=t2']);

      // Tab becomes visible again without reconnecting: visibilitychange wakes prefetch for t3.
      Object.defineProperty(h.doc, 'visibilityState', { value: 'visible', configurable: true });
      h.doc.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetched).toEqual(['api/topic?t=t2', 'api/topic?t=t3']);
    } finally {
      if (visDesc) Object.defineProperty(h.doc, 'visibilityState', visDesc);
      else delete (h.doc as unknown as Record<string, unknown>).visibilityState;
      vi.useRealTimers();
      h.cleanup();
    }
  });

  it('lists a scheduled run while it asks or failed, counts it, and marks only the failure read', async () => {
    const onMarkAllRead = vi.fn();
    const run = (id: string, over: Partial<Topic>): Topic =>
      makeTopic({ id, title: `[cc] ⏰ ${id} · 2026-12-09 08:00`, scheduled: true, msgCount: 3, ...over });
    const plain = makeTopic({ id: 'p1', title: 'Plain', stage: 'failed' });
    const rows = [
      plain,
      run('r-ask', { stage: 'answer', asking: true, live: true, line: 'Which one?' }),
      run('r-failed', { stage: 'failed', line: 'exit 1' }),
      run('r-done', { stage: 'review', line: 'All green.' }),
      makeTopic({ id: 'k-ask', title: 'Check the backups', parent: 'r-done', stage: 'answer', asking: true }),
    ];
    const h = setupHarness(rows, '', { onMarkAllRead, needsRead: (t) => t.stage !== 'idle' });
    await h.manager.activate('topics');
    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('topics'));
    const row = (id: string): HTMLElement | null => view.element.querySelector(`[data-topic="${id}"]`);
    const clocks = (id: string): number => row(id)!.querySelectorAll('.topic-title svg').length;

    expect(h.registry.getActivityBadge('topics')).toBe(4);
    expect(row('r-done')).toBeNull();
    expect(row('r-ask')!.textContent).toContain('Which one?');
    expect(row('r-failed')!.textContent).toContain('exit 1');
    expect([clocks('r-ask'), clocks('k-ask'), clocks('p1')]).toEqual([1, 1, 0]);
    // The menu is the one the Sessions list opens.
    expect(h.registry.listMenuItems('topic.row', rows[1]).map((m) => m.id)).toEqual([
      'topics.star', 'topics.copyRef', 'topics.fork', 'topics.openInNewTab', 'topics.endAgent', 'topics.delete',
    ]);

    expect(h.doc.querySelector('[data-action-id="topics.markAllRead"]')?.getAttribute('title')).toBe('Mark all read (2 topics)');
    await h.registry.executeCommand('topics.markAllRead');
    expect(onMarkAllRead.mock.calls[0]![0].map((t: Topic) => t.id)).toEqual(['p1', 'r-failed']);

    h.setTopics([plain, run('r-ask', { stage: 'working', running: true }), run('r-failed', { stage: 'idle' })]);
    expect(row('r-ask')).toBeNull();
    expect(row('r-failed')).toBeNull();
    expect(h.registry.getActivityBadge('topics')).toBe(1);

    view.dispose();
    h.cleanup();
  });

  it('posts /api/topics/kill with live subtree ids on swipe stop and ignores disabled stop', async () => {
    const parent = makeTopic({ id: 'p1', title: 'Parent', live: false });
    const liveChild = makeTopic({ id: 'c1', title: 'Live child', parent: 'p1', live: true });
    const deadChild = makeTopic({ id: 'c2', title: 'Dead child', parent: 'p1', live: false });
    const idle = makeTopic({ id: 'i1', title: 'Idle', live: false });
    const h = setupHarness([parent, liveChild, deadChild, idle], '');

    await h.manager.activate('topics');
    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('topics'));

    const parentStop = view.element.querySelector<HTMLButtonElement>('[data-swipe-wrap="p1"] [data-swipe-act="stop"]')!;
    expect(parentStop.disabled).toBe(false);
    parentStop.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.postJson).toHaveBeenCalledWith('/api/topics/kill', { topic: 'p1', topics: ['c1'] });

    const idleStop = view.element.querySelector<HTMLButtonElement>('[data-swipe-wrap="i1"] [data-swipe-act="stop"]')!;
    expect(idleStop.disabled).toBe(true);
    idleStop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(h.postJson).toHaveBeenCalledTimes(1);

    view.dispose();
    h.cleanup();
  });

  it('renders an expandable collapsed work sessions section under the primary topic and lets users open them (G2)', async () => {
    const primary = makeTopic({
      id: 'm1',
      title: 'Primary',
      lastAt: 500,
      live: true,
      managed: { pluginId: 'demo', key: 'main', role: 'primary', pinned: true, pluginActive: true },
    });
    const visibleWork = makeTopic({
      id: 'w-vis',
      parent: 'm1',
      title: 'Visible Work',
      lastAt: 400,
      managed: { pluginId: 'demo', key: 'w1', role: 'work', visibility: 'visible', pluginActive: true },
    });
    const collapsedWork = makeTopic({
      id: 'w-col',
      parent: 'm1',
      title: 'Finished Collapsed Job',
      lastAt: 300,
      managed: { pluginId: 'demo', key: 'w2', role: 'work', visibility: 'collapsed', pluginActive: true },
    });

    const h = setupHarness([primary, visibleWork, collapsedWork], 'm1');

    await h.manager.activate('topics');
    const view = h.registry.getView('topics')!.component();
    h.doc.getElementById('mount')!.appendChild(view.element);
    view.init(undefined, makePanelInitCtx('topics'));

    // Expand primary tree fold via UI chevron
    const foldBtn = view.element.querySelector<HTMLElement>('[data-fold="m1"]');
    expect(foldBtn).not.toBeNull();
    foldBtn!.click();

    // Visible work is shown, collapsed work is hidden behind the toggle button
    expect(view.element.querySelector('[data-topic="w-vis"]')).not.toBeNull();
    expect(view.element.querySelector('[data-topic="w-col"]')).toBeNull();
    const toggle = view.element.querySelector<HTMLButtonElement>('[data-managed-collapsed-toggle="m1"]');
    expect(toggle).not.toBeNull();
    expect(toggle!.textContent).toContain('Collapsed (1)');
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');

    // Expand collapsed section
    toggle!.click();
    const expandedToggle = view.element.querySelector<HTMLButtonElement>('[data-managed-collapsed-toggle="m1"]');
    expect(expandedToggle!.getAttribute('aria-expanded')).toBe('true');
    const collapsedRow = view.element.querySelector<HTMLElement>('[data-topic="w-col"]');
    expect(collapsedRow).not.toBeNull();
    expect(collapsedRow!.classList.contains('is-managed-collapsed')).toBe(true);

    // Clicking the collapsed row opens it
    collapsedRow!.click();
    expect(h.openTopic).toHaveBeenCalledWith('w-col');

    view.dispose();
    h.cleanup();
  });

  it('pre-renders and coalesces background updates while closed when un-hidden, and skips when hidden', async () => {
    vi.useFakeTimers();
    try {
      const t1 = makeTopic({ id: 't1', title: 'Alpha', lastAt: 100 });
      const t2 = makeTopic({ id: 't2', title: 'Beta', lastAt: 200 });
      const h = setupHarness([t1], 't1');

      await h.manager.activate('topics');
      const view = h.registry.getView('topics')!.component();
      h.doc.getElementById('mount')!.appendChild(view.element);
      const vis = new Emitter<boolean>();
      view.init(undefined, {
        id: 'topics',
        api: {
          ...makePanelInitCtx('topics').api,
          isVisible: false,
          onDidVisibilityChange: vis.event,
        },
      });

      // Not painted synchronously while closed.
      expect(view.element.querySelectorAll('[data-topic]').length).toBe(0);

      // Idle pre-render populates the list when element is un-hidden (mobile drawer).
      vi.advanceTimersByTime(400);
      expect(view.element.querySelectorAll('[data-topic]').length).toBe(1);

      // Rapid updates while closed coalesce and wait for the cooldown before repainting.
      h.setTopics([t1, t2]);
      h.setTopics([t1, makeTopic({ id: 't2', title: 'Beta v2', lastAt: 300 })]);
      expect(view.element.querySelectorAll('[data-topic]').length).toBe(1);
      vi.advanceTimersByTime(4000);
      expect(view.element.querySelectorAll('[data-topic]').length).toBe(1);
      vi.advanceTimersByTime(1100);
      expect(view.element.querySelectorAll('[data-topic]').length).toBe(2);
      expect(view.element.querySelector('[data-topic="t2"]')?.textContent).toContain('Beta v2');

      // When hidden (desktop closed / inactive tab), idle paint is skipped.
      view.element.hidden = true;
      h.setTopics([t1, makeTopic({ id: 't2', title: 'Beta v3', lastAt: 400 })]);
      vi.advanceTimersByTime(6000);
      expect(view.element.querySelector('[data-topic="t2"]')?.textContent).toContain('Beta v2');

      view.dispose();
      vis.dispose();
      h.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });
});
