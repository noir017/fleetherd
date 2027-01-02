// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import type { ApiClient } from '../../services/api.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import { CHANGES_PLUGIN_ID, CHANGES_VIEW_ID, createChangesPlugin } from './plugin.js';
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

const TOPIC: TopicInfo = {
  id: 'topic-status',
  title: 'Status checks',
  lastAt: 1700000000000,
  dir: { name: 'demo', path: '/workspace/demo' },
};

async function mountChangesPanel(fetchFn: typeof fetch) {
  const registry = new ContributionRegistry({ openEditor: vi.fn() });
  const events = new WebuiEventBus();
  const storage = new StorageService('', makeMemoryStorage());
  const api: ApiClient = {
    post: vi.fn(async () => jsonResponse({ ok: true })),
    get: vi.fn(async () => jsonResponse({ ok: true })),
    getJson: vi.fn(async () => ({}) as never),
    postJson: vi.fn(async () => ({}) as never),
  };
  const topics: PluginTopicsBridge = {
    list: () => [TOPIC],
    active: () => TOPIC,
    open: vi.fn(),
    insertIntoComposer: vi.fn(),
  };
  const manager = new PluginManager({ registry, events, storage, api, topics });
  manager.register(createChangesPlugin({ fetchFn, codeView: async () => null }), { builtin: true });
  await manager.activate(CHANGES_PLUGIN_ID);

  const panel = registry.getView(CHANGES_VIEW_ID)!.component();
  document.body.appendChild(panel.element);
  panel.init(undefined, makePanelInitCtx(CHANGES_VIEW_ID));
  await flushMicrotasks();
  panel.element.querySelector<HTMLButtonElement>('[data-seg-value="repo"]')?.click();
  await flushMicrotasks();

  const dispose = (): void => {
    panel.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  };

  return { panel, dispose };
}

function noticeText(el: HTMLElement): string {
  return el.querySelector('.fh-changes-notice')?.textContent?.trim() ?? '';
}

function listText(el: HTMLElement): string {
  return el.querySelector('.fh-changes-list')?.textContent?.trim() ?? '';
}

function refreshPanel(el: HTMLElement): void {
  el.querySelector<HTMLButtonElement>('[data-action-id="refresh"]')!.click();
}

function switchMode(el: HTMLElement, mode: 'working' | 'branch' | 'committed' | 'commits'): void {
  el.querySelector<HTMLButtonElement>(`[data-seg-value="${mode}"]`)!.click();
}

describe('changes tool panel status states', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    setLocale('en');
  });

  it('shows only the connection error when initial status load fails with a network error', async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/git/branches')) return jsonResponse({ ok: true, branches: ['main'], base: 'main' });
      if (url.startsWith('/api/git/status')) throw new TypeError('Failed to fetch');
      return jsonResponse({ ok: false }, 404);
    });

    const { panel, dispose } = await mountChangesPanel(fetchFn);
    expect(noticeText(panel.element)).toContain('Could not reach the server.');
    expect(panel.element.querySelector('.fh-changes-list .fh-empty')).toBeNull();
    expect(listText(panel.element)).not.toContain('No changes.');
    expect(listText(panel.element)).not.toContain('See commits');
    dispose();
  });

  it('shows only the server reason or fallback error on HTTP 500 and ok:false without claiming no changes', async () => {
    const responses: Array<() => Response> = [
      () => jsonResponse({ ok: false, error: 'git status failed on host' }, 500),
      () => new Response('upstream error', { status: 500 }),
      () => jsonResponse({ ok: false, text: 'Could not find a merge base.' }, 200),
    ];
    let idx = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/git/branches')) return jsonResponse({ ok: true, branches: ['main'], base: 'main' });
      if (url.startsWith('/api/git/status')) return responses[idx++]!();
      return jsonResponse({ ok: false }, 404);
    });

    const { panel, dispose } = await mountChangesPanel(fetchFn);

    // HTTP 500 with JSON error
    expect(noticeText(panel.element)).toContain('git status failed on host');
    expect(panel.element.querySelector('.fh-changes-list .fh-empty')).toBeNull();
    expect(listText(panel.element)).not.toContain('No changes.');
    expect(listText(panel.element)).not.toContain('See commits');

    // HTTP 500 with non-JSON body -> fallback generic error
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toContain('Could not read the changes.');
    expect(panel.element.querySelector('.fh-changes-list .fh-empty')).toBeNull();
    expect(listText(panel.element)).not.toContain('No changes.');

    // ok: false in branch mode -> server text, no branch empty state
    switchMode(panel.element, 'branch');
    await flushMicrotasks();
    expect(noticeText(panel.element)).toContain('Could not find a merge base.');
    expect(panel.element.querySelector('.fh-changes-list .fh-empty')).toBeNull();
    expect(listText(panel.element)).not.toContain('No changes against');
    expect(listText(panel.element)).not.toContain('See commits');

    dispose();
  });

  it('shows only the truncation warning when truncated with no files, and keeps partial files when truncated with files', async () => {
    let statusBody: unknown = { ok: true, truncated: true, repo: { root: '/workspace/demo', branch: 'main' }, files: [] };
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/git/branches')) return jsonResponse({ ok: true, branches: ['main'], base: 'main' });
      if (url.startsWith('/api/git/status')) return jsonResponse(statusBody);
      if (url.startsWith('/api/git/file')) return jsonResponse({ ok: true, path: 'src/a.ts', original: 'a', modified: 'b', patch: '' });
      return jsonResponse({ ok: false }, 404);
    });

    const { panel, dispose } = await mountChangesPanel(fetchFn);

    // Truncated with empty files in working mode
    expect(noticeText(panel.element)).toContain('There are too many changes to list.');
    expect(panel.element.querySelector('.fh-changes-list .fh-empty')).toBeNull();
    expect(listText(panel.element)).not.toContain('No changes.');
    expect(listText(panel.element)).not.toContain('HEAD');
    expect(listText(panel.element)).not.toContain('See commits');

    // Truncated with empty files in branch mode
    switchMode(panel.element, 'branch');
    await flushMicrotasks();
    expect(noticeText(panel.element)).toContain('There are too many changes to list.');
    expect(panel.element.querySelector('.fh-changes-list .fh-empty')).toBeNull();
    expect(listText(panel.element)).not.toContain('No changes against');
    expect(listText(panel.element)).not.toContain('See commits');

    // Truncated with partial files -> keeps both files and warning
    statusBody = {
      ok: true,
      truncated: true,
      repo: { root: '/workspace/demo', branch: 'feat' },
      files: [{ path: 'src/a.ts', status: 'modified', additions: 4, deletions: 1 }],
    };
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toContain('There are too many changes to list.');
    expect(panel.element.querySelector('[data-changes-path="src/a.ts"]')).not.toBeNull();
    expect(panel.element.querySelector('.fh-changes-list .fh-empty')).toBeNull();

    dispose();
  });

  it('keeps mode-specific empty copy for complete empty results and dedicated messages for not-git and missing directories', async () => {
    let statusBody: unknown = { ok: true, repo: { root: '/workspace/demo', branch: 'feat' }, files: [] };
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/git/branches')) return jsonResponse({ ok: true, branches: ['main'], base: 'main' });
      if (url.startsWith('/api/git/status')) return jsonResponse(statusBody);
      return jsonResponse({ ok: false }, 404);
    });

    const { panel, dispose } = await mountChangesPanel(fetchFn);

    // Working mode empty
    expect(noticeText(panel.element)).toBe('');
    expect(listText(panel.element)).toContain('No changes.');
    expect(listText(panel.element)).toContain('The working tree has nothing that differs from HEAD');
    expect(listText(panel.element)).toContain('See commits');

    // Branch mode empty
    switchMode(panel.element, 'branch');
    await flushMicrotasks();
    expect(noticeText(panel.element)).toBe('');
    expect(listText(panel.element)).toContain('No changes against main.');
    expect(listText(panel.element)).toContain('Neither the committed nor the uncommitted work differs from main.');
    expect(listText(panel.element)).toContain('See commits');

    // Committed mode empty
    switchMode(panel.element, 'committed');
    await flushMicrotasks();
    expect(noticeText(panel.element)).toBe('');
    expect(listText(panel.element)).toContain('Nothing committed on top of main.');
    expect(listText(panel.element)).toContain('HEAD is where main is');
    expect(listText(panel.element)).toContain('See commits');

    // not-git
    statusBody = { ok: false, reason: 'not-git', text: 'Not inside a git repository.' };
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toBe('');
    expect(listText(panel.element)).toContain('Not a git repository.');
    expect(listText(panel.element)).toContain('Not inside a git repository.');
    expect(listText(panel.element)).not.toContain('See commits');

    // missing directory
    statusBody = { ok: false, reason: 'missing', text: 'Directory was removed.' };
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toBe('');
    expect(listText(panel.element)).toContain('Directory not found.');
    expect(listText(panel.element)).toContain('Directory was removed.');
    expect(listText(panel.element)).not.toContain('See commits');

    dispose();
  });

  it('clears the error on refresh recovery and drops the empty-state verdict when refreshing from an empty result fails', async () => {
    const steps: Array<() => Promise<Response>> = [
      // 1. Initial load fails with network error
      async () => {
        throw new TypeError('offline');
      },
      // 2. Refresh recovers with real files
      async () =>
        jsonResponse({
          ok: true,
          repo: { root: '/workspace/demo', branch: 'main' },
          files: [{ path: 'src/index.ts', status: 'modified', additions: 2, deletions: 1 }],
        }),
      // 3. Refresh gets HTTP 500
      async () => jsonResponse({ ok: false, error: 'daemon busy' }, 500),
      // 4. Refresh recovers with a complete empty result
      async () => jsonResponse({ ok: true, repo: { root: '/workspace/demo', branch: 'main' }, files: [] }),
      // 5. Refresh from empty result fails with a network error
      async () => {
        throw new TypeError('connection dropped');
      },
      // 6. Refresh from failed state gets complete empty result again
      async () => jsonResponse({ ok: true, repo: { root: '/workspace/demo', branch: 'main' }, files: [] }),
      // 7. Refresh from empty result gets truncated empty list
      async () => jsonResponse({ ok: true, truncated: true, repo: { root: '/workspace/demo', branch: 'main' }, files: [] }),
    ];
    let step = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/git/branches')) return jsonResponse({ ok: true, branches: ['main'], base: 'main' });
      if (url.startsWith('/api/git/status')) return steps[step++]!();
      if (url.startsWith('/api/git/file')) return jsonResponse({ ok: true, path: 'src/index.ts', original: 'a', modified: 'b', patch: '' });
      return jsonResponse({ ok: false }, 404);
    });

    const { panel, dispose } = await mountChangesPanel(fetchFn);

    // Step 1: initial network error
    expect(noticeText(panel.element)).toContain('Could not reach the server.');
    expect(listText(panel.element)).not.toContain('No changes.');

    // Step 2: refresh recovers with real files
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toBe('');
    expect(panel.element.querySelector('[data-changes-path="src/index.ts"]')).not.toBeNull();

    // Step 3: refresh fails with HTTP 500
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toContain('daemon busy');
    expect(panel.element.querySelector('[data-changes-path="src/index.ts"]')).toBeNull();
    expect(listText(panel.element)).not.toContain('No changes.');

    // Step 4: refresh recovers with complete empty result
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toBe('');
    expect(listText(panel.element)).toContain('No changes.');
    expect(listText(panel.element)).toContain('See commits');

    // Step 5: refresh from empty result fails with network error -> no stale "No changes."
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toContain('Could not reach the server.');
    expect(panel.element.querySelector('.fh-changes-list .fh-empty')).toBeNull();
    expect(listText(panel.element)).not.toContain('No changes.');
    expect(listText(panel.element)).not.toContain('See commits');

    // Step 6: recover to empty result
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toBe('');
    expect(listText(panel.element)).toContain('No changes.');

    // Step 7: refresh from empty result gets truncated empty list -> only warning, no "No changes."
    refreshPanel(panel.element);
    await flushMicrotasks();
    expect(noticeText(panel.element)).toContain('There are too many changes to list.');
    expect(panel.element.querySelector('.fh-changes-list .fh-empty')).toBeNull();
    expect(listText(panel.element)).not.toContain('No changes.');
    expect(listText(panel.element)).not.toContain('See commits');

    dispose();
  });
});
