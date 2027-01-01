// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeViewApi, EditorOptions } from '../../../codeview/app.js';
import type { TopicInfo } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import type { ApiClient } from '../../services/api.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import {
  FILE_EDITOR_KIND,
  FILES_PLUGIN_ID,
  FILES_VIEW_ID,
  createFilesPlugin,
} from './plugin.js';
import type { FeaturePanelInitContext, FeaturePanelRef } from './types.js';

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

function makePanelInitCtx(id: string): {
  ctx: FeaturePanelInitContext;
  setTitle: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  const setTitle = vi.fn();
  const focus = vi.fn();
  const close = vi.fn();
  const api = {
    id,
    group: 'editor',
    params: undefined,
    onDidVisibilityChange: () => ({ dispose: () => undefined }),
    onDidDimensionsChange: () => ({ dispose: () => undefined }),
    setTitle,
    setBadge: vi.fn(),
    focus,
    close,
  } as unknown as FeaturePanelRef;
  return { ctx: { id, api }, setTitle, focus, close };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

/** Several requests in a row each take a few turns of the loop to answer. */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await flushMicrotasks();
}

function makeHarness(activeTopic: TopicInfo | undefined, others: readonly TopicInfo[] = []) {
  let currentTopic = activeTopic;
  const openEditor = vi.fn();
  const registry = new ContributionRegistry({ openEditor });
  const events = new WebuiEventBus();
  const storage = new StorageService('', makeMemoryStorage());
  const api: ApiClient = {
    post: vi.fn(async () => jsonResponse({ ok: true })),
    get: vi.fn(async () => jsonResponse({ ok: true })),
    getJson: vi.fn(async () => ({}) as never),
    postJson: vi.fn(async () => ({}) as never),
  };
  const list = (): TopicInfo[] => [...(currentTopic ? [currentTopic] : []), ...others.filter((t) => t.id !== currentTopic?.id)];
  const topics: PluginTopicsBridge = {
    list,
    active: () => currentTopic,
    open: vi.fn(),
    insertIntoComposer: vi.fn(),
  };
  const manager = new PluginManager({ registry, events, storage, api, topics });
  const activate = (topic: TopicInfo | undefined): void => {
    currentTopic = topic;
    events.emit('topic.active', { id: topic?.id, topic });
  };
  return { registry, events, manager, openEditor, activate };
}

type Route = Record<string, unknown> | ((body: Record<string, unknown>) => Record<string, unknown>);

/**
 * The daemon's files routes as a table: `GET list host=local path=/x` (query in the order sent) or
 * `POST write`. Anything else answers 404, like a route that does not exist.
 */
function fakeDaemon(table: Record<string, Route>) {
  const seen: string[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), 'http://gw.test/');
    const route = url.pathname.replace(/^\/api\/files\//, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const key =
      method === 'POST'
        ? `POST ${route}`
        : [`GET ${route}`, ...[...url.searchParams].map(([k, v]) => `${k}=${v}`)].join(' ');
    seen.push(key);
    const hit = table[key];
    if (!hit) return jsonResponse({ ok: false, error: `no route ${key}` }, 404);
    const answer = typeof hit === 'function' ? hit(body) : hit;
    return jsonResponse(answer, answer.ok === false ? Number(answer.status ?? 400) : 200);
  });
  return { fetchFn, seen };
}

const HOSTS = {
  'GET hosts': {
    ok: true,
    hosts: [
      { id: 'local', label: 'gateway', up: true, roots: [{ path: '/workspace/demo-repo', kind: 'topic', label: 'Edit docs' }] },
      { id: 'myhost', label: 'myhost', up: true, roots: [{ path: '/srv', kind: 'config' }] },
      { id: 'idle', label: 'idle', up: false, roots: [] },
    ],
  },
  'GET bookmarks': { ok: true, bookmarks: [] },
};

const REPO_LIST = {
  ok: true,
  host: 'local',
  path: '/workspace/demo-repo',
  root: '/workspace/demo-repo',
  parent: '/workspace',
  entries: [
    { name: 'src', dir: true },
    { name: 'README.md', dir: false },
  ],
};

const TOPIC_WITH_DIR: TopicInfo = {
  id: 'topic-beta',
  title: 'Edit docs',
  lastAt: 1700000000000,
  dir: { name: 'demo-repo', path: '/workspace/demo-repo' },
};

describe('features/files plugin', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('has no view, no button, and blocks editor requests when files.enabled is false (Security invariant 9)', async () => {
    const { registry, events, manager, openEditor } = makeHarness(TOPIC_WITH_DIR);
    const fetchFn = vi.fn(async () => jsonResponse({ ok: true }));

    manager.register(createFilesPlugin({ filesEnabled: false, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    expect(registry.getView(FILES_VIEW_ID)?.part).toBe('sidebar');
    expect(registry.listViews().map((v) => v.id)).not.toContain(FILES_VIEW_ID);
    expect(registry.listActivities().map((a) => a.id)).not.toContain(FILES_VIEW_ID);
    expect(registry.listAvailableTopicTools(TOPIC_WITH_DIR)).toEqual([]);

    await registry.executeCommand('files.openFile', { topicId: 'topic-beta', path: '/workspace/demo-repo/a.ts' });
    expect(openEditor).not.toHaveBeenCalled();

    const editorPanel = registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editorPanel.element);
    editorPanel.init({ topicId: 'topic-beta', path: '/workspace/demo-repo/a.ts' }, makePanelInitCtx('file:a').ctx);
    await flushMicrotasks();

    expect(fetchFn).not.toHaveBeenCalled();
    expect(editorPanel.element.textContent).toContain('not enabled');

    editorPanel.dispose();
    manager.deactivate(FILES_PLUGIN_ID);
    expect(registry.getView(FILES_VIEW_ID)).toBeUndefined();
    expect(registry.getEditor(FILE_EDITOR_KIND)).toBeUndefined();

    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('lists the topic\'s working directory with a .. row, lazy-loads folders by machine, and opens files by machine + path', async () => {
    const { registry, events, manager, openEditor } = makeHarness(TOPIC_WITH_DIR);
    const { fetchFn, seen } = fakeDaemon({
      ...HOSTS,
      'GET list topic=topic-beta path=': REPO_LIST,
      'GET list host=local path=/workspace/demo-repo/src': {
        ok: true,
        host: 'local',
        path: '/workspace/demo-repo/src',
        root: '/workspace/demo-repo',
        parent: '/workspace/demo-repo',
        entries: [{ name: 'index.ts', dir: false }],
      },
    });

    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    // The file tree is a view of the primary side bar, with its own activity bar button.
    const view = registry.getView(FILES_VIEW_ID)!;
    expect(view.part).toBe('sidebar');
    expect(registry.listViews().map((v) => v.id)).toContain(FILES_VIEW_ID);
    expect(registry.listActivities().find((a) => a.id === FILES_VIEW_ID)).toMatchObject({
      view: FILES_VIEW_ID,
      icon: 'folder',
    });
    expect(registry.listAvailableTopicTools(TOPIC_WITH_DIR)).toEqual([]);

    const panel = view.component();
    document.body.appendChild(panel.element);
    panel.init(undefined, makePanelInitCtx('files').ctx);
    await settle();

    // The first load names the topic; after that the machine is addressed.
    expect(seen).toContain('GET list topic=topic-beta path=');
    expect(panel.element.querySelector('[role="tree"]')).not.toBeNull();
    const rows = [...panel.element.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(rows.map((r) => r.querySelector('.fh-tree-label')?.textContent?.trim())).toEqual(['..', 'src', 'README.md']);
    expect(panel.element.querySelector('.fh-files-crumb.is-current')?.textContent).toBe('demo-repo');

    const srcRow = panel.element.querySelector<HTMLElement>('[data-tree-id="/workspace/demo-repo/src"]')!;
    srcRow.click();
    await settle();
    expect(seen).toContain('GET list host=local path=/workspace/demo-repo/src');
    expect(panel.element.querySelector('[data-tree-id="/workspace/demo-repo/src/index.ts"]')).not.toBeNull();
    expect(openEditor).not.toHaveBeenCalled();

    // Clicking a file opens it in the editor area at once, keyed by machine and absolute path.
    panel.element.querySelector<HTMLElement>('[data-tree-id="/workspace/demo-repo/README.md"]')!.click();
    expect(openEditor).toHaveBeenCalledTimes(1);
    expect(openEditor).toHaveBeenCalledWith(
      'file',
      { host: 'local', path: '/workspace/demo-repo/README.md', name: 'README.md' },
      undefined,
    );

    panel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });
  it('saves via version check (mtimeMs/size/sha256) and requires explicit force confirmation on 409 conflict', async () => {
    const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
    let editorDoc = '';
    const captured: { opts: EditorOptions | null } = { opts: null };
    const destroyEditor = vi.fn();
    const mockCodeView: CodeViewApi = {
      diff: vi.fn(),
      highlighter: vi.fn(async () => null),
      editor: vi.fn((_parent, opts) => {
        captured.opts = opts;
        editorDoc = opts.doc;
        return {
          getDoc: () => editorDoc,
          setDoc: (v: string) => {
            editorDoc = v;
          },
          focus: vi.fn(),
          destroy: destroyEditor,
        };
      }),
    };

    const writeBodies: Array<Record<string, unknown>> = [];
    let writeCalls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes('/api/files/read')) {
        return jsonResponse({
          ok: true,
          path: '/workspace/demo-repo/notes.txt',
          rel: 'notes.txt',
          name: 'notes.txt',
          kind: 'text',
          text: 'hello\r\nworld',
          mtimeMs: 5000,
          size: 12,
          sha256: 'deadbeef',
          eol: 'crlf',
        });
      }
      if (url.includes('/api/files/write')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        writeBodies.push(body);
        writeCalls += 1;
        if (writeCalls === 1) {
          return jsonResponse({ ok: false, conflict: true, exists: true }, 409);
        }
        return jsonResponse({ ok: true, mtimeMs: 6000, size: 14, sha256: 'cafebabe' }, 200);
      }
      return jsonResponse({ ok: false }, 404);
    });

    manager.register(
      createFilesPlugin({ filesEnabled: true, fetchFn, codeView: async () => mockCodeView }),
      { builtin: true },
    );
    await manager.activate(FILES_PLUGIN_ID);

    const editorPanel = registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editorPanel.element);
    const { ctx: initCtx, setTitle } = makePanelInitCtx('file:notes.txt');
    editorPanel.init({ topicId: 'topic-beta', path: '/workspace/demo-repo/notes.txt' }, initCtx);
    await flushMicrotasks();

    expect(captured.opts?.doc).toBe('hello\nworld');
    expect(setTitle).toHaveBeenCalledWith('notes.txt');

    // Edit document -> marks dirty
    editorDoc = 'hello\nupdated';
    captured.opts?.onChange?.(editorDoc);
    expect(setTitle).toHaveBeenCalledWith('● notes.txt');
    expect(editorPanel.element.querySelector('[data-file-dirty-dot]')).not.toBeNull();

    // First save sends version check fields (mtimeMs, size, sha256) and restores CRLF, no force
    editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.click();
    await flushMicrotasks();

    expect(writeBodies).toHaveLength(1);
    // A tab opened by topic is addressed by its machine once the topic list says which.
    expect(writeBodies[0]).toEqual({
      host: 'local',
      path: '/workspace/demo-repo/notes.txt',
      text: 'hello\r\nupdated',
      mtimeMs: 5000,
      size: 12,
      sha256: 'deadbeef',
    });
    expect(writeBodies[0]?.force).toBeUndefined();

    // 409 conflict displays banner with Overwrite button; clicking opens confirm dialog
    const overwriteBtn = editorPanel.element.querySelector<HTMLButtonElement>('[data-conflict-overwrite]')!;
    expect(overwriteBtn).not.toBeNull();
    overwriteBtn.click();
    await flushMicrotasks();

    // Confirm overwrite in dialog -> sends explicit force: true
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!;
    expect(confirmBtn).not.toBeNull();
    confirmBtn.click();
    await flushMicrotasks();

    expect(writeBodies).toHaveLength(2);
    expect(writeBodies[1]).toEqual({
      host: 'local',
      path: '/workspace/demo-repo/notes.txt',
      text: 'hello\r\nupdated',
      force: true,
    });
    expect(editorPanel.element.querySelector('[data-conflict-overwrite]')).toBeNull();
    expect(setTitle).toHaveBeenLastCalledWith('notes.txt');
    expect(editorPanel.element.querySelector('[data-file-dirty-dot]')).toBeNull();

    editorPanel.dispose();
    expect(destroyEditor).toHaveBeenCalledTimes(1);

    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('manages independent multi-file tabs with deduplication, dirty dot marks, and close confirmation', async () => {
    const { registry, events, manager, openEditor } = makeHarness(TOPIC_WITH_DIR);
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes('/api/files/read') && url.includes('a.ts')) {
        return jsonResponse({
          ok: true,
          path: '/workspace/demo-repo/src/a.ts',
          rel: 'src/a.ts',
          name: 'a.ts',
          kind: 'text',
          text: 'export const a = 1;',
          mtimeMs: 100,
          size: 19,
          sha256: 'hash-a',
          eol: 'lf',
        });
      }
      if (url.includes('/api/files/read') && url.includes('b.ts')) {
        return jsonResponse({
          ok: true,
          path: '/workspace/demo-repo/src/b.ts',
          rel: 'src/b.ts',
          name: 'b.ts',
          kind: 'text',
          text: 'export const b = 2;',
          mtimeMs: 200,
          size: 19,
          sha256: 'hash-b',
          eol: 'lf',
        });
      }
      if (url.includes('/api/files/write')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonResponse({ ok: true, mtimeMs: 300, size: String(body.text ?? '').length, sha256: 'hash-saved' });
      }
      return jsonResponse({ ok: false }, 404);
    });

    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    // Open two distinct files
    await registry.executeCommand('files.openFile', {
      topicId: 'topic-beta',
      root: '/workspace/demo-repo',
      rel: 'src/a.ts',
      path: '/workspace/demo-repo/src/a.ts',
    });
    await registry.executeCommand('files.openFile', {
      topicId: 'topic-beta',
      root: '/workspace/demo-repo',
      rel: 'src/b.ts',
      path: '/workspace/demo-repo/src/b.ts',
    });
    expect(openEditor).toHaveBeenCalledTimes(2);

    // Mount both independent editor tabs
    const editorDef = registry.getEditor(FILE_EDITOR_KIND)!;
    const panelA = editorDef.component();
    const panelB = editorDef.component();
    document.body.append(panelA.element, panelB.element);
    const initA = makePanelInitCtx('editor:file:1');
    const initB = makePanelInitCtx('editor:file:2');
    panelA.init(
      { topicId: 'topic-beta', root: '/workspace/demo-repo', rel: 'src/a.ts', path: '/workspace/demo-repo/src/a.ts' },
      initA.ctx,
    );
    panelB.init(
      { topicId: 'topic-beta', root: '/workspace/demo-repo', rel: 'src/b.ts', path: '/workspace/demo-repo/src/b.ts' },
      initB.ctx,
    );
    await flushMicrotasks();

    // Re-opening file A with abs path reuses and focuses existing tab instead of opening a 3rd tab
    await registry.executeCommand('files.openFile', {
      topicId: 'topic-beta',
      path: '/workspace/demo-repo/src/a.ts',
    });
    expect(openEditor).toHaveBeenCalledTimes(2);
    expect(initA.focus).toHaveBeenCalledTimes(1);

    // Edit file A -> only A becomes dirty with dot marker
    const taA = panelA.element.querySelector<HTMLTextAreaElement>('textarea')!;
    taA.value = 'export const a = 42;';
    taA.dispatchEvent(new Event('input'));
    expect(initA.setTitle).toHaveBeenLastCalledWith('● a.ts');
    expect(panelA.element.querySelector('[data-file-dirty-dot]')).not.toBeNull();
    expect(panelB.element.querySelector('[data-file-dirty-dot]')).toBeNull();

    // Closing clean tab B closes immediately without dialog
    panelB.element.querySelector<HTMLButtonElement>('[data-action-id="close"]')!.click();
    await flushMicrotasks();
    expect(initB.close).toHaveBeenCalledTimes(1);

    // Closing dirty tab A prompts confirmation; Cancel keeps it open
    panelA.element.querySelector<HTMLButtonElement>('[data-action-id="close"]')!.click();
    await flushMicrotasks();
    const cancelBtn = document.body.querySelector<HTMLButtonElement>('[data-dialog-action="cancel"]')!;
    expect(cancelBtn).not.toBeNull();
    cancelBtn.click();
    await flushMicrotasks();
    expect(initA.close).not.toHaveBeenCalled();

    // Closing dirty tab A and confirming closes it
    panelA.element.querySelector<HTMLButtonElement>('[data-action-id="close"]')!.click();
    await flushMicrotasks();
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!;
    expect(confirmBtn).not.toBeNull();
    confirmBtn.click();
    await flushMicrotasks();
    expect(initA.close).toHaveBeenCalledTimes(1);

    panelA.dispose();
    panelB.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('shows 409 conflict banner, keeps local edits when overwrite is cancelled, and reloads disk version cleanly', async () => {
    const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
    let diskText = 'v1';
    let writeAttempts = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.includes('/api/files/read')) {
        return jsonResponse({
          ok: true,
          path: '/workspace/demo-repo/doc.md',
          rel: 'doc.md',
          name: 'doc.md',
          kind: 'text',
          text: diskText,
          mtimeMs: diskText === 'v1' ? 100 : 200,
          size: diskText.length,
          sha256: diskText === 'v1' ? 'h1' : 'h2',
          eol: 'lf',
        });
      }
      if (url.includes('/api/files/write')) {
        writeAttempts += 1;
        return jsonResponse({ ok: false, conflict: true, exists: true, mtimeMs: 200, size: 12 }, 409);
      }
      return jsonResponse({ ok: false }, 404);
    });

    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    const editorPanel = registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editorPanel.element);
    const init = makePanelInitCtx('editor:file:conflict');
    editorPanel.init({ topicId: 'topic-beta', path: '/workspace/demo-repo/doc.md' }, init.ctx);
    await flushMicrotasks();

    const ta = editorPanel.element.querySelector<HTMLTextAreaElement>('textarea')!;
    ta.value = 'local edit';
    ta.dispatchEvent(new Event('input'));

    // Save hits 409 -> conflict banner appears
    editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.click();
    await flushMicrotasks();
    expect(writeAttempts).toBe(1);
    const banner = editorPanel.element.querySelector('[data-file-conflict]');
    expect(banner).not.toBeNull();
    expect(banner?.querySelector('[role="alert"]')).not.toBeNull();

    // Clicking overwrite then cancelling dialog does NOT send a force write
    editorPanel.element.querySelector<HTMLButtonElement>('[data-conflict-overwrite]')!.click();
    await flushMicrotasks();
    document.body.querySelector<HTMLButtonElement>('[data-dialog-action="cancel"]')!.click();
    await flushMicrotasks();
    expect(writeAttempts).toBe(1);
    expect(editorPanel.element.querySelector('[data-file-conflict]')).not.toBeNull();
    expect(ta.value).toBe('local edit');

    // Disk changed to v2 -> clicking Reload from disk loads v2 and clears conflict & dirty
    diskText = 'v2 from disk';
    editorPanel.element.querySelector<HTMLButtonElement>('[data-conflict-reload]')!.click();
    await flushMicrotasks();

    expect(editorPanel.element.querySelector('[data-file-conflict]')).toBeNull();
    expect(editorPanel.element.querySelector('[data-file-dirty-dot]')).toBeNull();
    expect(editorPanel.element.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('v2 from disk');
    expect(init.setTitle).toHaveBeenLastCalledWith('doc.md');

    editorPanel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('reveals current file in tree by expanding ancestors, highlighting, and scrolling to the node', async () => {
    const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
    const dirList = (path: string, entries: Array<{ name: string; dir: boolean }>) => ({
      ok: true,
      host: 'local',
      path,
      root: '/workspace/demo-repo',
      parent: path.slice(0, path.lastIndexOf('/')),
      entries,
    });
    const { fetchFn } = fakeDaemon({
      ...HOSTS,
      'GET list topic=topic-beta path=': { ...REPO_LIST, entries: [{ name: 'src', dir: true }] },
      'GET list host=local path=/workspace/demo-repo/src': dirList('/workspace/demo-repo/src', [{ name: 'nested', dir: true }]),
      'GET list host=local path=/workspace/demo-repo/src/nested': dirList('/workspace/demo-repo/src/nested', [
        { name: 'deep.ts', dir: false },
      ]),
      'GET read host=local path=/workspace/demo-repo/src/nested/deep.ts': {
        ok: true,
        host: 'local',
        path: '/workspace/demo-repo/src/nested/deep.ts',
        rel: 'src/nested/deep.ts',
        name: 'deep.ts',
        kind: 'text',
        text: 'export const deep = true;',
        mtimeMs: 100,
        size: 25,
        sha256: 'deephash',
        eol: 'lf',
      },
    });

    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    const toolPanel = registry.getView(FILES_VIEW_ID)!.component();
    const editorPanel = registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.append(toolPanel.element, editorPanel.element);
    toolPanel.init(undefined, makePanelInitCtx(FILES_VIEW_ID).ctx);
    editorPanel.init(
      {
        topicId: 'topic-beta',
        root: '/workspace/demo-repo',
        rel: 'src/nested/deep.ts',
        path: '/workspace/demo-repo/src/nested/deep.ts',
      },
      makePanelInitCtx('editor:file:deep').ctx,
    );
    await flushMicrotasks();

    // Before reveal, nested file is not yet loaded/visible in tree
    expect(toolPanel.element.querySelector('[data-tree-id="/workspace/demo-repo/src/nested/deep.ts"]')).toBeNull();

    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    const revealBtn = editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="reveal-in-tree"]')!;
    expect(revealBtn.disabled).toBe(false);
    revealBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();

    const srcNode = toolPanel.element.querySelector('[data-tree-id="/workspace/demo-repo/src"]');
    const nestedNode = toolPanel.element.querySelector('[data-tree-id="/workspace/demo-repo/src/nested"]');
    const deepNode = toolPanel.element.querySelector('[data-tree-id="/workspace/demo-repo/src/nested/deep.ts"]');

    expect(srcNode?.getAttribute('aria-expanded')).toBe('true');
    expect(nestedNode?.getAttribute('aria-expanded')).toBe('true');
    expect(deepNode).not.toBeNull();
    expect(deepNode?.getAttribute('aria-selected')).toBe('true');
    expect(deepNode?.classList.contains('is-revealed')).toBe(true);
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    toolPanel.dispose();
    editorPanel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });
  it('preserves UTF-8 BOM + CRLF on save and displays mixed-EOL notice banner', async () => {
    const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
    const writeBodies: Array<Record<string, unknown>> = [];
    let editorDoc = '';
    let onChange: ((d: string) => void) | undefined;
    const mockCodeView: CodeViewApi = {
      diff: vi.fn(),
      highlighter: vi.fn(async () => null),
      editor: vi.fn((_parent, opts) => {
        editorDoc = opts.doc;
        onChange = opts.onChange;
        return {
          getDoc: () => editorDoc,
          setDoc: (next: string) => {
            editorDoc = next;
          },
          focus: vi.fn(),
          destroy: vi.fn(),
        };
      }),
    };
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes('/api/files/read')) {
        return jsonResponse({
          ok: true,
          path: '/workspace/demo-repo/bom.txt',
          rel: 'bom.txt',
          name: 'bom.txt',
          kind: 'text',
          text: '\uFEFFalpha\r\nbeta\ngamma',
          mtimeMs: 7000,
          size: 20,
          sha256: 'abc123',
          eol: 'crlf',
          eolWarning: 'mixed',
        });
      }
      if (url.includes('/api/files/write')) {
        writeBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ ok: true, mtimeMs: 7001, size: 22, sha256: 'def456' }, 200);
      }
      return jsonResponse({ ok: false }, 404);
    });

    manager.register(
      createFilesPlugin({ filesEnabled: true, fetchFn, codeView: async () => mockCodeView }),
      { builtin: true },
    );
    await manager.activate(FILES_PLUGIN_ID);

    const editorPanel = registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editorPanel.element);
    editorPanel.init({ topicId: 'topic-beta', path: '/workspace/demo-repo/bom.txt' }, makePanelInitCtx('file:bom.txt').ctx);
    await flushMicrotasks();

    expect(editorDoc).toBe('\uFEFFalpha\nbeta\ngamma');
    expect(editorPanel.element.textContent).toContain('CRLF');

    editorDoc = '\uFEFFalpha\nbeta\ngamma2';
    onChange?.(editorDoc);
    editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.click();
    await flushMicrotasks();

    expect(writeBodies).toHaveLength(1);
    expect(writeBodies[0]?.text).toBe('\uFEFFalpha\r\nbeta\r\ngamma2');

    editorPanel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('has something unsaved only while the text differs from the file, and asks about it once', async () => {
    const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
    const path = '/workspace/demo-repo/notes.txt';
    const daemon = fakeDaemon({
      [`GET read host=local path=${path}`]: { ok: true, host: 'local', path, rel: 'notes.txt', name: 'notes.txt', kind: 'text', text: 'one', mtimeMs: 1, size: 3, eol: 'lf' },
      'POST write': { ok: true, mtimeMs: 2, size: 7, sha256: 'hash-2' },
    });
    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn: daemon.fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);
    const editor = registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editor.element);
    const init = makePanelInitCtx('file:notes');
    editor.init({ topicId: 'topic-beta', path }, init.ctx);
    expect(editor.unsaved!()).toBeNull();
    await settle();
    expect(editor.unsaved!()).toBeNull();

    const box = editor.element.querySelector<HTMLTextAreaElement>('textarea')!;
    const type = (text: string): void => {
      box.value = text;
      box.dispatchEvent(new Event('input'));
    };
    type('one two');
    expect(editor.unsaved!()).toBe('Discard the unsaved changes to notes.txt?');
    type('one');
    expect(editor.unsaved!()).toBeNull();

    // Its own × waits for a dialog that is up, as the tab's does.
    type('one two');
    const cross = editor.element.querySelector<HTMLButtonElement>('[data-action-id="close"]')!;
    cross.click();
    cross.click();
    await settle();
    expect(document.querySelectorAll('.fh-dialog')).toHaveLength(1);
    document.querySelector<HTMLButtonElement>('[data-dialog-action="cancel"]')!.click();
    await settle();
    expect(init.close).not.toHaveBeenCalled();
    expect(box.value).toBe('one two');

    editor.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.click();
    await settle();
    expect(daemon.seen).toContain('POST write');
    expect(editor.unsaved!()).toBeNull();
    editor.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('shows load failure with in-place refresh when initial topic listing returns 500, survives notice dismissal, and recovers on refresh', async () => {
    const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
    let listPhase: 'pending' | 'ok' = 'pending';
    let resolvePending: ((res: Response) => void) | undefined;
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input), 'http://gw.test/');
      const route = url.pathname.replace(/^\/api\/files\//, '');
      if (route === 'hosts') return jsonResponse(HOSTS['GET hosts']);
      if (route === 'bookmarks') return jsonResponse(HOSTS['GET bookmarks']);
      if (route === 'list' && url.searchParams.get('topic') === 'topic-beta') {
        if (listPhase === 'pending') {
          return new Promise<Response>((resolve) => {
            resolvePending = resolve;
          });
        }
        return jsonResponse(REPO_LIST);
      }
      if (route === 'list' && url.searchParams.get('host') === 'local') {
        return jsonResponse(REPO_LIST);
      }
      return jsonResponse({ ok: false, error: 'unexpected' }, 404);
    });

    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    const panel = registry.getView(FILES_VIEW_ID)!.component();
    document.body.appendChild(panel.element);
    panel.init(undefined, makePanelInitCtx('files').ctx);
    await flushMicrotasks();

    // Waiting for the initial topic directory listing shows loading, not missing-location or empty.
    const emptyHost = panel.element.querySelector<HTMLElement>('.fh-files-tree-empty')!;
    expect(emptyHost.hidden).toBe(false);
    expect(emptyHost.textContent).toContain('Loading');
    expect(emptyHost.textContent).not.toContain('Pick a machine');

    // Initial topic listing fails with HTTP 500.
    resolvePending!(jsonResponse({ ok: false, error: 'HTTP 500' }, 500));
    await settle();

    expect(panel.element.querySelector('[role="alert"]')?.textContent).toContain('HTTP 500');
    expect(emptyHost.hidden).toBe(false);
    expect(emptyHost.textContent).toContain('Could not load this directory.');
    expect(emptyHost.textContent).not.toContain('Pick a machine');
    expect(emptyHost.textContent).not.toContain('Empty directory');
    expect(emptyHost.textContent).not.toContain('Loading');
    const retryBtn = emptyHost.querySelector<HTMLButtonElement>('.fh-empty-actions button');
    expect(retryBtn?.textContent?.trim()).toBe('Refresh');

    // Dismissing the error banner does not turn the failure into a missing-location prompt.
    panel.element.querySelector<HTMLButtonElement>('.fh-notice-dismiss')!.click();
    await flushMicrotasks();
    expect(panel.element.querySelector('[role="alert"]')).toBeNull();
    expect(emptyHost.hidden).toBe(false);
    expect(emptyHost.textContent).toContain('Could not load this directory.');
    expect(emptyHost.textContent).not.toContain('Pick a machine');
    expect(emptyHost.querySelector<HTMLButtonElement>('.fh-empty-actions button')).not.toBeNull();

    // Recover by clicking the in-place Refresh button once the backend returns the listing.
    listPhase = 'ok';
    emptyHost.querySelector<HTMLButtonElement>('.fh-empty-actions button')!.click();
    await settle();

    expect(panel.element.querySelector('[role="alert"]')).toBeNull();
    expect(emptyHost.hidden).toBe(true);
    const rows = [...panel.element.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(rows.map((r) => r.querySelector('.fh-tree-label')?.textContent?.trim())).toEqual(['..', 'src', 'README.md']);

    panel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('shows load failure on network error and recovers when switching to another readable topic', async () => {
    const otherTopic: TopicInfo = {
      id: 'topic-gamma',
      title: 'Other repo',
      lastAt: 1700000001000,
      dir: { name: 'other-repo', path: '/workspace/other-repo' },
    };
    const { registry, events, manager, activate } = makeHarness(TOPIC_WITH_DIR, [otherTopic]);
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input), 'http://gw.test/');
      const route = url.pathname.replace(/^\/api\/files\//, '');
      if (route === 'hosts') return jsonResponse(HOSTS['GET hosts']);
      if (route === 'bookmarks') return jsonResponse(HOSTS['GET bookmarks']);
      if (route === 'list' && url.searchParams.get('topic') === 'topic-beta') {
        throw new TypeError('Failed to fetch');
      }
      if (route === 'list' && (url.searchParams.get('topic') === 'topic-gamma' || url.searchParams.get('path') === '/workspace/other-repo')) {
        return jsonResponse({
          ok: true,
          host: 'local',
          path: '/workspace/other-repo',
          root: '/workspace/other-repo',
          parent: '/workspace',
          entries: [{ name: 'index.ts', dir: false }],
        });
      }
      return jsonResponse({ ok: false, error: 'unexpected' }, 404);
    });

    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    const panel = registry.getView(FILES_VIEW_ID)!.component();
    document.body.appendChild(panel.element);
    panel.init(undefined, makePanelInitCtx('files').ctx);
    await settle();

    const emptyHost = panel.element.querySelector<HTMLElement>('.fh-files-tree-empty')!;
    expect(panel.element.querySelector('[role="alert"]')).not.toBeNull();
    expect(emptyHost.hidden).toBe(false);
    expect(emptyHost.textContent).toContain('Could not load this directory.');
    expect(emptyHost.textContent).not.toContain('Pick a machine');
    expect(emptyHost.textContent).not.toContain('Empty directory');
    expect(emptyHost.textContent).not.toContain('Loading');
    expect(emptyHost.querySelector<HTMLButtonElement>('.fh-empty-actions button')?.textContent?.trim()).toBe('Refresh');

    // Switching to another readable topic clears the error and shows its directory.
    activate(otherTopic);
    await settle();

    expect(panel.element.querySelector('[role="alert"]')).toBeNull();
    expect(emptyHost.hidden).toBe(true);
    const rows = [...panel.element.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(rows.map((r) => r.querySelector('.fh-tree-label')?.textContent?.trim())).toEqual(['..', 'index.ts']);

    panel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('preserves no-location prompt, true empty directory state, disabled guard, and existing list on refresh failure', async () => {
    const topicWithoutDir: TopicInfo = { id: 'topic-empty', title: 'No dir', lastAt: 1700000002000 };

    // 1. No location: topic without working directory shows noLocation prompt without retry button.
    {
      const { registry, events, manager } = makeHarness(topicWithoutDir);
      const { fetchFn } = fakeDaemon({ ...HOSTS });
      manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
      await manager.activate(FILES_PLUGIN_ID);

      const panel = registry.getView(FILES_VIEW_ID)!.component();
      document.body.appendChild(panel.element);
      panel.init(undefined, makePanelInitCtx('files-noloc').ctx);
      await settle();

      const emptyHost = panel.element.querySelector<HTMLElement>('.fh-files-tree-empty')!;
      expect(emptyHost.hidden).toBe(false);
      expect(emptyHost.textContent).toContain('Pick a machine, or select a topic with a working directory.');
      expect(emptyHost.querySelector('.fh-empty-actions button')).toBeNull();

      panel.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }

    // 2. Switching from a failed topic load to a topic without a directory restores the noLocation prompt.
    {
      const { registry, events, manager, activate } = makeHarness(TOPIC_WITH_DIR, [topicWithoutDir]);
      const { fetchFn } = fakeDaemon({
        ...HOSTS,
        'GET list topic=topic-beta path=': { ok: false, error: 'HTTP 500', status: 500 },
      });
      manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
      await manager.activate(FILES_PLUGIN_ID);

      const panel = registry.getView(FILES_VIEW_ID)!.component();
      document.body.appendChild(panel.element);
      panel.init(undefined, makePanelInitCtx('files-fail-to-noloc').ctx);
      await settle();

      const emptyHost = panel.element.querySelector<HTMLElement>('.fh-files-tree-empty')!;
      expect(emptyHost.textContent).toContain('Could not load this directory.');

      activate(topicWithoutDir);
      await settle();
      expect(emptyHost.textContent).toContain('Pick a machine, or select a topic with a working directory.');
      expect(emptyHost.querySelector('.fh-empty-actions button')).toBeNull();

      panel.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }

    // 3. True empty directory still shows Empty directory.
    {
      const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
      const { fetchFn } = fakeDaemon({
        ...HOSTS,
        'GET list topic=topic-beta path=': { ...REPO_LIST, entries: [] },
        'GET list host=local path=/workspace/demo-repo': { ...REPO_LIST, entries: [] },
      });
      manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
      await manager.activate(FILES_PLUGIN_ID);

      const panel = registry.getView(FILES_VIEW_ID)!.component();
      document.body.appendChild(panel.element);
      panel.init(undefined, makePanelInitCtx('files-empty-dir').ctx);
      await settle();

      const emptyHost = panel.element.querySelector<HTMLElement>('.fh-files-tree-empty')!;
      expect(emptyHost.hidden).toBe(false);
      expect(emptyHost.textContent).toContain('Empty directory.');
      expect(emptyHost.textContent).not.toContain('Pick a machine');
      expect(emptyHost.textContent).not.toContain('Could not load');

      panel.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }

    // 4. Refresh failure when a listing is already loaded keeps the existing list intact.
    {
      const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
      let failRefresh = false;
      const { fetchFn } = fakeDaemon({
        ...HOSTS,
        'GET list topic=topic-beta path=': REPO_LIST,
        'GET list host=local path=/workspace/demo-repo': () =>
          failRefresh ? { ok: false, error: 'HTTP 500', status: 500 } : REPO_LIST,
      });
      manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
      await manager.activate(FILES_PLUGIN_ID);

      const panel = registry.getView(FILES_VIEW_ID)!.component();
      document.body.appendChild(panel.element);
      panel.init(undefined, makePanelInitCtx('files-keep-list').ctx);
      await settle();

      failRefresh = true;
      panel.element.querySelector<HTMLButtonElement>('[data-action-id="refresh"]')!.click();
      await settle();

      expect(panel.element.querySelector('[role="alert"]')?.textContent).toContain('HTTP 500');
      const rows = [...panel.element.querySelectorAll<HTMLElement>('[role="treeitem"]')];
      expect(rows.map((r) => r.querySelector('.fh-tree-label')?.textContent?.trim())).toEqual(['..', 'src', 'README.md']);
      expect(panel.element.querySelector<HTMLElement>('.fh-files-tree-empty')!.hidden).toBe(true);

      panel.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }

    // 5. Disabled file window sends no directory requests even when the view is mounted directly.
    {
      const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
      const fetchFn = vi.fn(async () => jsonResponse({ ok: true }));
      manager.register(createFilesPlugin({ filesEnabled: false, fetchFn }), { builtin: true });
      await manager.activate(FILES_PLUGIN_ID);

      const panel = registry.getView(FILES_VIEW_ID)!.component();
      document.body.appendChild(panel.element);
      panel.init(undefined, makePanelInitCtx('files-disabled').ctx);
      await settle();

      expect(fetchFn).not.toHaveBeenCalled();
      expect(panel.element.querySelector<HTMLElement>('.fh-files-tree-empty')!.textContent).toContain('not enabled');

      panel.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    }
  });

  it('keeps unsaved edits, dirty state, close guard, and original version when /api/files/write returns 200 without a valid write receipt, then saves cleanly on retry', async () => {
    const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
    const writeBodies: Array<Record<string, unknown>> = [];
    const writeResponses: Array<() => Response> = [
      () => new Response('<!doctype html><html><body>Sign in</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      () => new Response('', { status: 200 }),
      () => jsonResponse({}, 200),
      () => jsonResponse({ ok: true }, 200),
      () => jsonResponse({ ok: true, mtimeMs: 6000, size: 16 }, 200),
      () => jsonResponse({ ok: true, mtimeMs: 'bad', size: 16, sha256: 'hash-2' }, 200),
      () => jsonResponse({ ok: true, mtimeMs: 6000, size: -1, sha256: 'hash-2' }, 200),
      () => jsonResponse({ ok: true, mtimeMs: 6000, size: 16, sha256: 'hash-2' }, 200),
      () => jsonResponse({ ok: true, mtimeMs: 7000, size: 22, sha256: 'hash-3' }, 200),
    ];
    let writeIdx = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes('/api/files/read')) {
        return jsonResponse({
          ok: true,
          host: 'local',
          path: '/workspace/demo-repo/README.md',
          rel: 'README.md',
          name: 'README.md',
          kind: 'text',
          text: '# demo',
          mtimeMs: 5000,
          size: 6,
          sha256: 'hash-1',
          eol: 'lf',
        });
      }
      if (url.includes('/api/files/write')) {
        writeBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return writeResponses[writeIdx++]!();
      }
      return jsonResponse({ ok: false }, 404);
    });

    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    const editorPanel = registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editorPanel.element);
    const init = makePanelInitCtx('file:readme');
    editorPanel.init({ topicId: 'topic-beta', path: '/workspace/demo-repo/README.md' }, init.ctx);
    await settle();

    const ta = editorPanel.element.querySelector<HTMLTextAreaElement>('textarea')!;
    ta.value = '# demo\ntest-save';
    ta.dispatchEvent(new Event('input'));

    for (let i = 0; i < 7; i++) {
      const saveBtn = editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!;
      expect(saveBtn.disabled).toBe(false);
      saveBtn.click();
      await settle();

      expect(writeBodies[i]).toEqual({
        host: 'local',
        path: '/workspace/demo-repo/README.md',
        text: '# demo\ntest-save',
        mtimeMs: 5000,
        size: 6,
        sha256: 'hash-1',
      });
      const alertText = editorPanel.element.querySelector('[role="alert"]')?.textContent ?? '';
      expect(alertText).toMatch(/could not confirm/i);
      expect(editorPanel.element.textContent).not.toContain('Saved README.md.');
      expect(ta.value).toBe('# demo\ntest-save');
      expect(editorPanel.element.querySelector('[data-file-dirty-dot]')).not.toBeNull();
      expect(editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.disabled).toBe(false);
      expect(editorPanel.unsaved!()).toBe('Discard the unsaved changes to README.md?');
      expect(init.setTitle).toHaveBeenLastCalledWith('● README.md');
    }

    // Closing still prompts for confirmation and cancelling keeps the tab open.
    editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="close"]')!.click();
    await settle();
    const cancelBtn = document.body.querySelector<HTMLButtonElement>('[data-dialog-action="cancel"]')!;
    expect(cancelBtn).not.toBeNull();
    cancelBtn.click();
    await settle();
    expect(init.close).not.toHaveBeenCalled();

    // Retry after auth recovers: sends original version, then clears dirty and updates version.
    editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.click();
    await settle();
    expect(writeBodies[7]).toEqual({
      host: 'local',
      path: '/workspace/demo-repo/README.md',
      text: '# demo\ntest-save',
      mtimeMs: 5000,
      size: 6,
      sha256: 'hash-1',
    });
    expect(editorPanel.element.textContent).toContain('Saved README.md.');
    expect(editorPanel.element.querySelector('[data-file-dirty-dot]')).toBeNull();
    expect(editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.disabled).toBe(true);
    expect(editorPanel.unsaved!()).toBeNull();
    expect(init.setTitle).toHaveBeenLastCalledWith('README.md');

    // A follow-up save uses the updated version from the confirmed receipt.
    ta.value = '# demo\ntest-save\nagain';
    ta.dispatchEvent(new Event('input'));
    editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.click();
    await settle();
    expect(writeBodies[8]).toEqual({
      host: 'local',
      path: '/workspace/demo-repo/README.md',
      text: '# demo\ntest-save\nagain',
      mtimeMs: 6000,
      size: 16,
      sha256: 'hash-2',
    });
    expect(editorPanel.unsaved!()).toBeNull();

    editorPanel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('keeps edits typed during an in-flight save dirty after receipt confirmation and preserves 409 conflict handling without auto-force', async () => {
    const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
    const writeBodies: Array<Record<string, unknown>> = [];
    let resolveFirstWrite!: (res: Response) => void;
    let writeCalls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes('/api/files/read')) {
        return jsonResponse({
          ok: true,
          host: 'local',
          path: '/workspace/demo-repo/README.md',
          rel: 'README.md',
          name: 'README.md',
          kind: 'text',
          text: '# demo',
          mtimeMs: 5000,
          size: 6,
          sha256: 'hash-1',
          eol: 'lf',
        });
      }
      if (url.includes('/api/files/write')) {
        writeBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        writeCalls += 1;
        if (writeCalls === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirstWrite = resolve;
          });
        }
        return jsonResponse({ ok: false, conflict: true, exists: true, mtimeMs: 7000, size: 20 }, 409);
      }
      return jsonResponse({ ok: false }, 404);
    });

    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    const editorPanel = registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editorPanel.element);
    const init = makePanelInitCtx('file:readme-inflight');
    editorPanel.init({ topicId: 'topic-beta', path: '/workspace/demo-repo/README.md' }, init.ctx);
    await settle();

    const ta = editorPanel.element.querySelector<HTMLTextAreaElement>('textarea')!;
    ta.value = '# demo\ntest-save';
    ta.dispatchEvent(new Event('input'));

    editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.click();
    await Promise.resolve();

    // User keeps typing while the first save is in flight.
    ta.value = '# demo\ntest-save\nmore';
    ta.dispatchEvent(new Event('input'));

    resolveFirstWrite(jsonResponse({ ok: true, mtimeMs: 6000, size: 16, sha256: 'hash-2' }, 200));
    await settle();

    // The additional text typed during save stays unsaved, while the saved portion is recorded.
    expect(ta.value).toBe('# demo\ntest-save\nmore');
    expect(editorPanel.element.querySelector('[data-file-dirty-dot]')).not.toBeNull();
    expect(editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.disabled).toBe(false);
    expect(editorPanel.unsaved!()).toBe('Discard the unsaved changes to README.md?');

    // Undoing back to the saved portion clears dirty; re-adding the extra text marks dirty again.
    ta.value = '# demo\ntest-save';
    ta.dispatchEvent(new Event('input'));
    expect(editorPanel.unsaved!()).toBeNull();
    ta.value = '# demo\ntest-save\nmore';
    ta.dispatchEvent(new Event('input'));
    expect(editorPanel.unsaved!()).toBe('Discard the unsaved changes to README.md?');

    // Second save uses updated version and hits 409 conflict without auto-force.
    editorPanel.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.click();
    await settle();
    expect(writeBodies).toHaveLength(2);
    expect(writeBodies[1]).toEqual({
      host: 'local',
      path: '/workspace/demo-repo/README.md',
      text: '# demo\ntest-save\nmore',
      mtimeMs: 6000,
      size: 16,
      sha256: 'hash-2',
    });
    expect(writeBodies[1]?.force).toBeUndefined();
    expect(editorPanel.element.querySelector('[data-file-conflict]')).not.toBeNull();
    expect(ta.value).toBe('# demo\ntest-save\nmore');

    editorPanel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('opens image files in the shared lightbox when clicked', async () => {
    const { registry, events, manager } = makeHarness(TOPIC_WITH_DIR);
    const opened: unknown[] = [];
    registry.commands.register('reader.openImage', (input: unknown) => {
      opened.push(input);
      return true;
    });
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/files/read')) {
        return jsonResponse({
          ok: true,
          host: 'local',
          path: '/workspace/demo-repo/shot.png',
          rel: 'shot.png',
          name: 'shot.png',
          kind: 'image',
          dataUrl,
          mtimeMs: 5000,
          size: 68,
        });
      }
      return jsonResponse({ ok: false }, 404);
    });

    manager.register(createFilesPlugin({ filesEnabled: true, fetchFn }), { builtin: true });
    await manager.activate(FILES_PLUGIN_ID);

    const editorPanel = registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editorPanel.element);
    const init = makePanelInitCtx('file:shot');
    editorPanel.init({ topicId: 'topic-beta', path: '/workspace/demo-repo/shot.png' }, init.ctx);
    await settle();

    const img = editorPanel.element.querySelector<HTMLImageElement>('img.fh-file-image')!;
    expect(img).not.toBeNull();
    img.click();
    expect(opened).toEqual([{ src: dataUrl, alt: 'shot.png', restoreFocus: img }]);

    editorPanel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });
});
