import { type Mock, vi } from 'vitest';
import type { TopicInfo } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import type { ApiClient } from '../../services/api.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import { createFilesPlugin, FILES_PLUGIN_ID, FILES_VIEW_ID } from './plugin.js';
import type { FeaturePanelInitContext, FeaturePanelRef, FilesPluginDeps } from './types.js';

function memory(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export function panelCtx(id: string): { ctx: FeaturePanelInitContext; close: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> } {
  const close = vi.fn();
  const focus = vi.fn();
  const api = {
    id,
    group: 'editor',
    params: undefined,
    onDidVisibilityChange: () => ({ dispose: () => undefined }),
    onDidDimensionsChange: () => ({ dispose: () => undefined }),
    setTitle: vi.fn(),
    setBadge: vi.fn(),
    focus,
    close,
  } as unknown as FeaturePanelRef;
  return { ctx: { id, api }, close, focus };
}

export async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

export type Route = Record<string, unknown> | ((body: Record<string, unknown>) => Record<string, unknown>);

function fakeDaemon(table: Record<string, Route>) {
  const seen: string[] = [];
  const posts: Array<{ route: string; body: Record<string, unknown> }> = [];
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), 'http://gw.test/');
    const route = url.pathname.replace(/^\/api\/files\//, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const key =
      method === 'POST' ? `POST ${route}` : [`GET ${route}`, ...[...url.searchParams].map(([k, v]) => `${k}=${v}`)].join(' ');
    seen.push(key);
    if (method === 'POST') posts.push({ route, body });
    const hit = table[key];
    if (!hit) return json({ ok: false, error: `no route ${key}` }, 404);
    const answer = typeof hit === 'function' ? hit(body) : hit;
    return json(answer, answer.ok === false ? 400 : 200);
  };
  return { fetchFn, seen, posts };
}

export const BETA: TopicInfo = { id: 'topic-beta', title: 'Edit docs', lastAt: 1, dir: { name: 'demo-repo', path: '/workspace/demo-repo' } };
export const REMOTE: TopicInfo = { id: 'topic-remote', title: 'Api', lastAt: 2, dir: { name: 'api', path: '/srv/api', host: 'myhost' } };
const NODIR: TopicInfo = { id: 'topic-nodir', title: 'Loose', lastAt: 3 };

export const dir = (host: string, path: string, entries: Array<[string, boolean]>, extra: Record<string, unknown> = {}) => ({
  ok: true,
  host,
  path,
  root: extra.root ?? path,
  ...(path.lastIndexOf('/') > 0 ? { parent: path.slice(0, path.lastIndexOf('/')) } : {}),
  entries: entries.map(([name, d]) => ({ name, dir: d })),
  ...extra,
});

export const TABLE: Record<string, Route> = {
  'GET hosts': {
    ok: true,
    hosts: [
      { id: 'local', label: 'gateway', up: true, roots: [{ path: '/workspace/demo-repo', kind: 'topic', label: 'Edit docs' }] },
      { id: 'myhost', label: 'build box', up: true, roots: [{ path: '/srv', kind: 'config' }] },
      { id: 'idle', label: 'idle', up: false, roots: [] },
    ],
  },
  'GET bookmarks': { ok: true, bookmarks: [] },
  // By topic, a listing stops at the topic's own reach; by machine it says what is above.
  'GET list topic=topic-beta path=': dir('local', '/workspace/demo-repo', [['src', true], ['README.md', false]], {
    root: '/workspace/demo-repo',
    parent: undefined,
  }),
  'GET list host=local path=/workspace/demo-repo': dir('local', '/workspace/demo-repo', [['src', true], ['README.md', false]], { root: '/workspace' }),
  'GET list host=local path=/workspace/demo-repo/src': dir('local', '/workspace/demo-repo/src', [['a.ts', false]], { root: '/workspace' }),
  'GET list host=local path=/workspace': dir('local', '/workspace', [['demo-repo', true]], { root: '/workspace', parent: undefined }),
  'GET list topic=topic-remote path=': dir('myhost', '/srv/api', [['main.go', false]], { root: '/srv/api', parent: undefined }),
  'GET list host=myhost path=/srv': { ok: true, host: 'myhost', path: '/srv', root: '/srv', entries: [{ name: 'api', dir: true }] },
  'GET list host=myhost path=/srv/api': dir('myhost', '/srv/api', [['main.go', false]], { root: '/srv' }),
};

export function setup(deps: Partial<FilesPluginDeps> = {}, table: Record<string, Route> = TABLE, active: TopicInfo | null = BETA) {
  let current = active ?? undefined;
  const all = [BETA, REMOTE, NODIR];
  const openEditor: Mock = vi.fn();
  const registry = new ContributionRegistry({ openEditor });
  const events = new WebuiEventBus();
  const api: ApiClient = {
    post: vi.fn(async () => json({ ok: true })),
    get: vi.fn(async () => json({ ok: true })),
    getJson: vi.fn(async () => ({}) as never),
    postJson: vi.fn(async () => ({}) as never),
  };
  const topics: PluginTopicsBridge = { list: () => all, active: () => current, open: vi.fn(), insertIntoComposer: vi.fn() };
  const manager = new PluginManager({ registry, events, storage: new StorageService('', memory()), api, topics });
  const daemon = fakeDaemon(table);
  manager.register(createFilesPlugin({ filesEnabled: true, fetchFn: daemon.fetchFn, ...deps }), { builtin: true });
  const activate = (topic: TopicInfo | undefined): void => {
    current = topic;
    events.emit('topic.active', { id: topic?.id, topic });
  };
  const openView = async (container: HTMLElement = document.body) => {
    await manager.activate(FILES_PLUGIN_ID);
    const panel = registry.getView(FILES_VIEW_ID)!.component();
    container.appendChild(panel.element);
    panel.init(undefined, panelCtx('files').ctx);
    await settle();
    return panel;
  };
  const q = <T extends Element = HTMLElement>(root: Element, sel: string): T => root.querySelector<T>(sel)!;
  const crumb = (root: Element): string | null | undefined => root.querySelector('.fh-files-crumb.is-current')?.textContent;
  const pinned = (root: Element): string | null => q(root, '[data-action-id="pin"]').getAttribute('aria-pressed');
  const dispose = (): void => {
    manager.dispose();
    events.dispose();
    registry.dispose();
  };
  return { registry, events, manager, openEditor, daemon, topics, activate, openView, q, crumb, pinned, dispose };
}
