// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import type { ApiClient } from '../../services/api.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import { ChangedCounts, COUNT_DELAY_MS } from './changed-count.js';
import { CHANGES_PLUGIN_ID, CHANGES_VIEW_ID, createChangesPlugin } from './plugin.js';
import type { ChangesPluginDeps, FeaturePanelInitContext, FeaturePanelRef } from './types.js';

function makeMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makePanelInitCtx(id: string): FeaturePanelInitContext {
  const api = {
    id,
    group: 'secondary',
    params: undefined,
    onDidVisibilityChange: () => ({ dispose: () => undefined }),
    onDidDimensionsChange: () => ({ dispose: () => undefined }),
    setTitle: vi.fn(),
    setBadge: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(),
  } as unknown as FeaturePanelRef;
  return { id, api };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

const BASE_TOPIC: TopicInfo = {
  id: 'topic-turns',
  title: 'Turns test',
  lastAt: 1700000000000,
  dir: { name: 'app', path: '/workspace/app' },
};

async function mountPanel(opts: {
  fetchFn: typeof fetch;
  topic?: TopicInfo;
  storage?: StorageService;
  extraDeps?: Partial<ChangesPluginDeps>;
}) {
  let activeTopic: TopicInfo | undefined = opts.topic ?? BASE_TOPIC;
  const openEditor = vi.fn();
  const registry = new ContributionRegistry({ openEditor });
  const events = new WebuiEventBus();
  const storage = opts.storage ?? new StorageService('', makeMemoryStorage());
  const api: ApiClient = {
    post: vi.fn(async () => jsonResponse({ ok: true })),
    get: vi.fn(async () => jsonResponse({ ok: true })),
    getJson: vi.fn(async () => ({}) as never),
    postJson: vi.fn(async () => ({}) as never),
  };
  const topics: PluginTopicsBridge = {
    list: () => (activeTopic ? [activeTopic] : []),
    active: () => activeTopic,
    open: vi.fn(),
    insertIntoComposer: vi.fn(),
  };
  const manager = new PluginManager({ registry, events, storage, api, topics });
  manager.register(
    createChangesPlugin({ fetchFn: opts.fetchFn, codeView: async () => null, ...opts.extraDeps }),
    { builtin: true },
  );
  await manager.activate(CHANGES_PLUGIN_ID);

  const panel = registry.getView(CHANGES_VIEW_ID)!.component();
  document.body.appendChild(panel.element);
  panel.init(undefined, makePanelInitCtx(CHANGES_VIEW_ID));
  await flushMicrotasks();

  return {
    panel,
    events,
    storage,
    openEditor,
    topics,
    setTopic(next: TopicInfo | undefined) {
      activeTopic = next;
    },
    dispose() {
      panel.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    },
  };
}

describe('changes panel topic-turns view', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    setLocale('en');
  });

  it('defaults to "This topic" scope and remembers the last selected scope across mounts', async () => {
    const storage = new StorageService('', makeMemoryStorage());
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/turn-changes/turns')) return jsonResponse({ ok: true, turns: [] });
      if (url.startsWith('/api/git/branches')) return jsonResponse({ ok: true, branches: ['main'], base: 'main' });
      if (url.startsWith('/api/git/status')) return jsonResponse({ ok: true, repo: { root: '/workspace/app', branch: 'main' }, files: [] });
      return jsonResponse({ ok: false }, 404);
    });

    const first = await mountPanel({ fetchFn, storage });
    // Default top scope is 'topic' ("This topic"), not 'repo'.
    const topicTab = first.panel.element.querySelector<HTMLButtonElement>('[data-seg-value="topic"]');
    const repoTab = first.panel.element.querySelector<HTMLButtonElement>('[data-seg-value="repo"]');
    expect(topicTab).not.toBeNull();
    expect(repoTab).not.toBeNull();
    expect(topicTab!.getAttribute('aria-selected')).toBe('true');
    // Should fetch turns list, not git status.
    expect(fetchFn.mock.calls.some(([u]) => String(u).startsWith('/api/turn-changes/turns'))).toBe(true);
    expect(fetchFn.mock.calls.some(([u]) => String(u).startsWith('/api/git/status'))).toBe(false);

    // Switch to repo -> remembers choice.
    repoTab!.click();
    await flushMicrotasks();
    expect(fetchFn.mock.calls.some(([u]) => String(u).startsWith('/api/git/status'))).toBe(true);
    first.dispose();

    // Re-mounting restores 'repo'.
    fetchFn.mockClear();
    const second = await mountPanel({ fetchFn, storage });
    expect(second.panel.element.querySelector('[data-seg-value="repo"]')?.getAttribute('aria-selected')).toBe('true');
    expect(fetchFn.mock.calls.some(([u]) => String(u).startsWith('/api/git/status'))).toBe(true);
    second.dispose();
  });

  it('groups multi-root turns with committed/deleted tags, expands newest only, and lazy-loads older turns on click', async () => {
    setLocale('zh-CN');
    const jumpToMessage = vi.fn();
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/turn-changes/turns')) {
        return jsonResponse({
          ok: true,
          turns: [
            {
              turn: 3,
              at: Date.now() - 120_000,
              files: 3,
              additions: 20,
              deletions: 5,
              roots: [
                { index: 0, name: 'frontend-app', root: '/workspace/frontend-app', branch: 'feat/ui', files: 2, additions: 15, deletions: 3, committed: true },
                { index: 1, name: 'shared-lib', root: '/workspace/shared-lib', branch: 'main', files: 1, additions: 5, deletions: 2, deleted: true },
              ],
            },
            {
              turn: 2,
              at: Date.now() - 300_000,
              files: 0,
              additions: 0,
              deletions: 0,
              roots: [],
            },
            {
              turn: 1,
              at: Date.now() - 600_000,
              files: 1,
              additions: 4,
              deletions: 1,
              roots: [
                { index: 0, name: 'frontend-app', root: '/workspace/frontend-app', branch: 'main', files: 1, additions: 4, deletions: 1 },
              ],
            },
          ],
        });
      }
      if (url === '/api/turn-changes/status?t=topic-turns&turn=3&root=0') {
        return jsonResponse({
          ok: true,
          repo: { root: '/workspace/frontend-app', branch: 'feat/ui' },
          files: [
            { path: 'src/button.ts', status: 'modified', additions: 10, deletions: 3 },
            { path: 'src/theme.css', status: 'added', additions: 5, deletions: 0 },
          ],
        });
      }
      if (url === '/api/turn-changes/status?t=topic-turns&turn=3&root=1') {
        return jsonResponse({
          ok: true,
          repo: { root: '/workspace/shared-lib', branch: 'main' },
          files: [{ path: 'lib/util.ts', status: 'modified', additions: 5, deletions: 2 }],
        });
      }
      if (url === '/api/turn-changes/status?t=topic-turns&turn=1&root=0') {
        return jsonResponse({
          ok: true,
          repo: { root: '/workspace/frontend-app', branch: 'main' },
          files: [{ path: 'src/init.ts', status: 'added', additions: 4, deletions: 1 }],
        });
      }
      if (url.startsWith('/api/turn-changes/file')) {
        return jsonResponse({ ok: true, path: 'src/button.ts', original: 'a', modified: 'b', patch: '@@ -1 +1 @@\n-a\n+b' });
      }
      return jsonResponse({ ok: false }, 404);
    });

    const h = await mountPanel({
      fetchFn,
      extraDeps: {
        lookupTurnMessage: (_topicId, turn) =>
          turn === 3
            ? { text: '把按钮样式改浅一点', msgId: 'msg-3' }
            : turn === 1
              ? { text: '初始化项目结构', msgId: 'msg-1' }
              : null,
        jumpToMessage,
      },
    });

    const el = h.panel.element;
    // Turn 2 (0 files) is omitted; turns 3 and 1 are shown in descending order.
    const turnEls = [...el.querySelectorAll<HTMLElement>('[data-turn]')];
    expect(turnEls.map((n) => n.dataset.turn)).toEqual(['3', '1']);

    // Turn 3 is expanded, Turn 1 is collapsed.
    expect(turnEls[0]!.dataset.expanded).toBe('true');
    expect(turnEls[1]!.dataset.expanded).toBe('false');

    // Prompt text and stats appear on Turn 3.
    expect(turnEls[0]!.textContent).toContain('把按钮样式改浅一点');
    expect(turnEls[0]!.textContent).toContain('+20');
    expect(turnEls[0]!.textContent).toContain('frontend-app');
    expect(turnEls[0]!.textContent).toContain('feat/ui');
    expect(turnEls[0]!.textContent).toContain('已提交');
    expect(turnEls[0]!.textContent).toContain('shared-lib');
    expect(turnEls[0]!.textContent).toContain('目录已删除');

    // Only turn 3 status was fetched; turn 1 was NOT fetched yet.
    const statusUrls = () => fetchFn.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/turn-changes/status'));
    expect(statusUrls()).toEqual([
      '/api/turn-changes/status?t=topic-turns&turn=3&root=0',
      '/api/turn-changes/status?t=topic-turns&turn=3&root=1',
    ]);

    // Locate button jumps to message without collapsing the turn.
    el.querySelector<HTMLButtonElement>('[data-turn-locate="3"]')!.click();
    expect(jumpToMessage).toHaveBeenCalledWith('topic-turns', 'msg-3');
    expect(turnEls[0]!.dataset.expanded).toBe('true');

    // Clicking turn 1 expands it and triggers lazy status fetch.
    el.querySelector<HTMLButtonElement>('[data-turn-toggle="1"]')!.click();
    await flushMicrotasks();
    expect(statusUrls()).toContain('/api/turn-changes/status?t=topic-turns&turn=1&root=0');
    expect(el.querySelector('[data-changes-path="src/init.ts"]')).not.toBeNull();

    // Clicking a file opens its turn diff and restores scroll position on mobile back.
    const listHost = el.querySelector<HTMLElement>('.fh-changes-list')!;
    listHost.scrollTop = 140;
    el.querySelector<HTMLButtonElement>('[data-changes-path="src/button.ts"] .fh-changes-file-main')!.click();
    await flushMicrotasks();
    expect(el.classList.contains('is-mobile-diff')).toBe(true);
    expect(
      fetchFn.mock.calls.some(
        ([u]) => String(u) === '/api/turn-changes/file?t=topic-turns&turn=3&root=0&path=src%2Fbutton.ts',
      ),
    ).toBe(true);

    listHost.scrollTop = 0; // Simulate browser resetting scrollTop while hidden.
    el.querySelector<HTMLButtonElement>('[data-changes-mobile-back]')!.click();
    expect(el.classList.contains('is-mobile-diff')).toBe(false);
    expect(listHost.scrollTop).toBe(140);

    h.dispose();
  });

  it('shows the topic empty state with a button to switch to repository', async () => {
    setLocale('zh-CN');
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/turn-changes/turns')) return jsonResponse({ ok: true, turns: [] });
      if (url.startsWith('/api/git/branches')) return jsonResponse({ ok: true, branches: ['main'], base: 'main' });
      if (url.startsWith('/api/git/status')) return jsonResponse({ ok: true, repo: { root: '/workspace/app', branch: 'main' }, files: [] });
      return jsonResponse({ ok: false }, 404);
    });

    const h = await mountPanel({ fetchFn });
    const list = h.panel.element.querySelector('.fh-changes-list')!;
    expect(list.textContent).toContain('这个话题还没有改动文件');
    const btn = list.querySelector<HTMLButtonElement>('.fh-empty button');
    expect(btn).not.toBeNull();
    btn!.click();
    await flushMicrotasks();
    expect(h.panel.element.querySelector('[data-seg-value="repo"]')?.getAttribute('aria-selected')).toBe('true');
    expect(fetchFn.mock.calls.some(([u]) => String(u).startsWith('/api/git/status'))).toBe(true);
    h.dispose();
  });

  it('shows the running-turn notice and automatically loads the new turn when it finishes', async () => {
    setLocale('zh-CN');
    let turns: unknown[] = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/turn-changes/turns')) return jsonResponse({ ok: true, turns });
      if (url.startsWith('/api/turn-changes/status')) {
        return jsonResponse({
          ok: true,
          repo: { root: '/workspace/app', branch: 'main' },
          files: [{ path: 'src/new.ts', status: 'added', additions: 12, deletions: 0 }],
        });
      }
      return jsonResponse({ ok: false }, 404);
    });

    const runningTopic: TopicInfo = { ...BASE_TOPIC, running: true };
    const h = await mountPanel({ fetchFn, topic: runningTopic });
    expect(h.panel.element.querySelector('[data-changes-running]')?.textContent).toContain('这一轮还在进行，结束后显示');

    // Turn finishes and new turn appears automatically.
    turns = [
      {
        turn: 1,
        at: Date.now(),
        files: 1,
        additions: 12,
        deletions: 0,
        roots: [{ index: 0, name: 'app', root: '/workspace/app', branch: 'main', files: 1, additions: 12, deletions: 0 }],
      },
    ];
    h.setTopic({ ...BASE_TOPIC, running: false });
    h.events.emit('topic.list', { topics: [{ ...BASE_TOPIC, running: false }] });
    h.events.emit('topic.turnEnd', { topicId: BASE_TOPIC.id });
    await flushMicrotasks();

    expect(h.panel.element.querySelector('[data-changes-running]')).toBeNull();
    expect(h.panel.element.querySelector('[data-turn="1"]')).not.toBeNull();
    expect(h.panel.element.querySelector('[data-changes-path="src/new.ts"]')).not.toBeNull();
    h.dispose();
  });

  it('repaints turn prompt and locate button when topic.active re-emits after sync', async () => {
    let synced = false;
    const jumpToMessage = vi.fn();
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/turn-changes/turns')) {
        return jsonResponse({
          ok: true,
          turns: [
            {
              turn: 1,
              at: Date.now(),
              files: 1,
              additions: 3,
              deletions: 0,
              roots: [{ index: 0, name: 'app', root: '/workspace/app', branch: 'main', files: 1, additions: 3, deletions: 0 }],
            },
          ],
        });
      }
      if (url.startsWith('/api/turn-changes/status')) {
        return jsonResponse({
          ok: true,
          files: [{ path: 'src/a.ts', status: 'modified', additions: 3, deletions: 0 }],
        });
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    const h = await mountPanel({
      fetchFn,
      extraDeps: {
        lookupTurnMessage: (_topicId, turn) => (synced && turn === 1 ? { msgId: 'm-sync', text: 'Refactor router' } : null),
        jumpToMessage,
      },
    });
    await flushMicrotasks();

    // Before sync populates messages, turn falls back to generic label without locate button.
    expect(h.panel.element.querySelector('[data-turn-locate]')).toBeNull();
    expect(h.panel.element.querySelector('.fh-changes-turn-prompt')?.textContent).not.toContain('Refactor router');

    // After SSE sync completes and re-emits topic.active for the same topic, list repaints.
    synced = true;
    h.events.emit('topic.active', { id: BASE_TOPIC.id, topic: BASE_TOPIC });
    await flushMicrotasks();

    expect(h.panel.element.querySelector('.fh-changes-turn-prompt')?.textContent).toContain('Refactor router');
    const locateBtn = h.panel.element.querySelector<HTMLButtonElement>('[data-turn-locate="1"]');
    expect(locateBtn).not.toBeNull();
    locateBtn?.click();
    expect(jumpToMessage).toHaveBeenCalledWith(BASE_TOPIC.id, 'm-sync');
    h.dispose();
  });

  it('renders sub-agent turn sections with clickable and deleted titles, avoids turn-number collisions, and paginates with More', async () => {
    setLocale('zh-CN');
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url === `/api/turn-changes/turns?t=${BASE_TOPIC.id}`) {
        return jsonResponse({
          ok: true,
          more: true,
          turns: [
            {
              turn: 1,
              at: 3000,
              files: 1,
              additions: 6,
              deletions: 1,
              topicId: 'child001',
              topicTitle: '子代理 A',
              topicOpenable: true,
              roots: [{ index: 0, name: 'wt-a', root: '/workspace/wt-a', branch: 'feat/a', files: 1, additions: 6, deletions: 1, committed: true }],
            },
            {
              turn: 1,
              at: 2000,
              files: 1,
              additions: 4,
              deletions: 0,
              roots: [{ index: 0, name: 'app', root: '/workspace/app', branch: 'main', files: 1, additions: 4, deletions: 0 }],
            },
            {
              turn: 2,
              at: 1000,
              files: 1,
              additions: 2,
              deletions: 1,
              topicId: 'child002',
              topicTitle: '已清理子代理',
              topicOpenable: false,
              roots: [{ index: 0, name: 'wt-b', root: '/workspace/wt-b', branch: 'feat/b', files: 1, additions: 2, deletions: 1, deleted: true }],
            },
          ],
        });
      }
      if (url === `/api/turn-changes/turns?t=${BASE_TOPIC.id}&skip=3`) {
        return jsonResponse({
          ok: true,
          turns: [
            {
              turn: 1,
              at: 500,
              files: 1,
              additions: 1,
              deletions: 0,
              topicId: 'child002',
              topicTitle: '已清理子代理',
              topicOpenable: false,
              roots: [{ index: 0, name: 'wt-b', root: '/workspace/wt-b', branch: 'feat/b', files: 1, additions: 1, deletions: 0 }],
            },
          ],
        });
      }
      if (url === `/api/turn-changes/status?t=${BASE_TOPIC.id}&source=child001&turn=1&root=0`) {
        return jsonResponse({
          ok: true,
          repo: { root: '/workspace/wt-a', branch: 'feat/a' },
          files: [{ path: 'src/a.ts', status: 'modified', additions: 6, deletions: 1 }],
        });
      }
      if (url === `/api/turn-changes/status?t=${BASE_TOPIC.id}&turn=1&root=0`) {
        return jsonResponse({
          ok: true,
          repo: { root: '/workspace/app', branch: 'main' },
          files: [{ path: 'src/main.ts', status: 'added', additions: 4, deletions: 0 }],
        });
      }
      if (url.startsWith('/api/turn-changes/file')) {
        return jsonResponse({ ok: true, path: 'src/a.ts', original: 'old', modified: 'new', patch: '@@ -1 +1 @@\n-old\n+new' });
      }
      return jsonResponse({ ok: false }, 404);
    });

    const h = await mountPanel({ fetchFn });
    const el = h.panel.element;

    // Clickable sub-agent title opens that topic; deleted sub-agent renders non-clickable label.
    const openBtn = el.querySelector<HTMLButtonElement>('[data-turn-open-topic="child001"]');
    expect(openBtn).not.toBeNull();
    expect(openBtn!.textContent).toContain('子代理 A');
    openBtn!.click();
    expect(h.topics.open).toHaveBeenCalledWith('child001');

    const deletedLabel = el.querySelector<HTMLElement>('[data-turn-deleted-topic="child002"]');
    expect(deletedLabel).not.toBeNull();
    expect(deletedLabel!.tagName).toBe('SPAN');
    expect(deletedLabel!.textContent).toContain('已清理子代理');
    expect(el.querySelector('[data-turn-open-topic="child002"]')).toBeNull();

    // Newest section (child001 turn 1) is expanded and fetched with &source=child001.
    expect(fetchFn.mock.calls.some(([u]) => String(u) === `/api/turn-changes/status?t=${BASE_TOPIC.id}&source=child001&turn=1&root=0`)).toBe(true);
    expect(el.querySelector('[data-changes-path="src/a.ts"]')).not.toBeNull();

    // Clicking file in child001 turn 1 requests file with &source=child001.
    el.querySelector<HTMLButtonElement>('[data-changes-path="src/a.ts"] .fh-changes-file-main')!.click();
    await flushMicrotasks();
    expect(
      fetchFn.mock.calls.some(
        ([u]) => String(u) === `/api/turn-changes/file?t=${BASE_TOPIC.id}&source=child001&turn=1&root=0&path=src%2Fa.ts`,
      ),
    ).toBe(true);

    // Parent's own turn 1 (same turn number!) stays folded until clicked, and fetches without &source.
    const ownTurnEl = el.querySelector<HTMLElement>('[data-turn="1"]:not([data-turn-topic])');
    expect(ownTurnEl).not.toBeNull();
    expect(ownTurnEl!.dataset.expanded).toBe('false');
    ownTurnEl!.querySelector<HTMLButtonElement>('[data-turn-toggle]')!.click();
    await flushMicrotasks();
    expect(fetchFn.mock.calls.some(([u]) => String(u) === `/api/turn-changes/status?t=${BASE_TOPIC.id}&turn=1&root=0`)).toBe(true);
    expect(el.querySelector('[data-changes-path="src/main.ts"]')).not.toBeNull();

    // Pagination button loads older turns with skip=3 and disappears when more is false.
    const moreBtn = el.querySelector<HTMLButtonElement>('[data-turns-more]');
    expect(moreBtn).not.toBeNull();
    expect(moreBtn!.textContent).toContain('更多');
    moreBtn!.click();
    await flushMicrotasks();
    expect(fetchFn.mock.calls.some(([u]) => String(u) === `/api/turn-changes/turns?t=${BASE_TOPIC.id}&skip=3`)).toBe(true);
    expect(el.querySelectorAll('[data-turn]').length).toBe(4);
    expect(el.querySelector('[data-turns-more]')).toBeNull();

    h.dispose();
  });
});

describe('ChangedCounts uses latest turn changed file count', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('reads /api/turn-changes/turns and reports the latest turn file count (0 when none)', async () => {
    const state = { topic: { id: 'aaaa0001', running: false } as { id: string; running: boolean } | undefined, visible: true };
    const get = vi.fn(async (_path: string) =>
      jsonResponse({
        ok: true,
        turns: [
          { turn: 4, at: 200, files: 5, additions: 10, deletions: 2, roots: [] },
          { turn: 3, at: 100, files: 2, additions: 3, deletions: 1, roots: [] },
        ],
      }),
    );
    const counts = new ChangedCounts({ api: { get }, activeTopic: () => state.topic, visible: () => state.visible });
    counts.sync();
    await vi.advanceTimersByTimeAsync(COUNT_DELAY_MS);
    expect(get).toHaveBeenCalledWith('/api/turn-changes/turns?t=aaaa0001&own=1');
    expect(counts.get('aaaa0001')).toBe(5);

    // Empty turns -> 0 (not shown as a badge).
    state.topic = { id: 'bbbb0002', running: false };
    get.mockResolvedValueOnce(jsonResponse({ ok: true, turns: [] }));
    counts.sync();
    await vi.advanceTimersByTimeAsync(COUNT_DELAY_MS);
    expect(counts.get('bbbb0002')).toBe(0);
    counts.dispose();
  });
});
