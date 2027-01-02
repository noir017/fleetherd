// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Emitter } from '../../base/event.js';
import { setLocale } from '../../i18n/index.js';
import type { ViewContribution } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import type { ApiClient } from '../../services/api.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import { createNotificationsPlugin } from './plugin.js';
import { SEEN_STORAGE_KEY } from './store.js';
import type { NotificationGroup, NotificationSource } from './types.js';

type Panel = ReturnType<ViewContribution['component']>;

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

function makePanelContext(visible: boolean) {
  const visibility = new Emitter<boolean>();
  const dims = new Emitter<{ readonly width: number; readonly height: number }>();
  const ctx = {
    id: 'notifications',
    api: {
      id: 'notifications',
      group: 'secondary',
      params: undefined,
      isVisible: visible,
      onDidVisibilityChange: visibility.event,
      onDidDimensionsChange: dims.event,
      setTitle: vi.fn(),
      setBadge: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
    },
  };
  return { ctx, visibility };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function group(id: string, ...items: [string, number][]): NotificationGroup {
  return { id, title: `Group ${id}`, items: items.map(([itemId, at]) => ({ id: itemId, at, title: `query ${itemId}`, meta: 'cc' })) };
}

function makeHarness(storage = new StorageService('', makeMemoryStorage())) {
  const registry = new ContributionRegistry({ openEditor: vi.fn() });
  const events = new WebuiEventBus();
  const api: ApiClient = {
    get: vi.fn(async () => new Response('{}')),
    post: vi.fn(async () => new Response('{}')),
    getJson: vi.fn(async () => ({})) as ApiClient['getJson'],
    postJson: vi.fn(async () => ({})) as ApiClient['postJson'],
  };
  const topics: PluginTopicsBridge = { list: () => [], active: () => undefined, open: vi.fn(), insertIntoComposer: vi.fn() };
  const manager = new PluginManager({ registry, events, storage, api, topics });
  return { registry, events, storage, manager };
}

function scripted(answers: (readonly NotificationGroup[] | Error)[]): NotificationSource & { calls: number } {
  const source = {
    id: 'test',
    calls: 0,
    async load(): Promise<readonly NotificationGroup[]> {
      const answer = answers[Math.min(source.calls, answers.length - 1)]!;
      source.calls += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return source;
}

describe('features/notifications plugin', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('puts nothing on the page when no feature hands it a source', async () => {
    const { registry, manager } = makeHarness();
    manager.register(createNotificationsPlugin({ sources: [] }), { builtin: true });
    await manager.activateAll();
    expect(registry.getView('notifications')).toBeUndefined();
    expect(registry.getActivity('notifications')).toBeUndefined();
    manager.dispose();
  });

  it('counts only what arrived after the first load, on a quiet badge of the right side', async () => {
    const { registry, manager } = makeHarness();
    const onBadgeChange = vi.fn();
    const source = scripted([[group('a', ['old', 100])], [group('a', ['new', 200], ['old', 100])]]);
    manager.register(createNotificationsPlugin({ sources: [source], onBadgeChange, pollMs: 60_000 }), { builtin: true });
    await manager.activateAll();
    await flush();

    expect(registry.getView('notifications')?.part).toBe('secondary');
    const activity = registry.getActivity('notifications')!;
    expect(activity.icon).toBe('bell');
    expect(activity.quietBadge).toBe(true);
    // The backlog a device finds on its first load is not news.
    expect(registry.getActivityBadge('notifications')).toBeNull();

    await registry.executeCommand('notifications.refresh');
    expect(registry.getActivityBadge('notifications')).toBe(1);
    expect(onBadgeChange).toHaveBeenCalled();
    manager.dispose();
  });

  it('marks what it shows as seen, and keeps the new mark until it is closed', async () => {
    const storage = new StorageService('', makeMemoryStorage());
    storage.scope('plugin:notifications').setJson(SEEN_STORAGE_KEY, ['old']);
    const { registry, manager } = makeHarness(storage);
    const source = scripted([[group('a', ['new', 200], ['old', 100])]]);
    manager.register(createNotificationsPlugin({ sources: [source], pollMs: 60_000, formatAgo: () => '5m' }), {
      builtin: true,
    });
    await manager.activateAll();
    await flush();
    expect(registry.getActivityBadge('notifications')).toBe(1);

    const view: Panel = registry.getView('notifications')!.component();
    document.body.appendChild(view.element);
    const { ctx, visibility } = makePanelContext(true);
    view.init(undefined, ctx);
    await flush();

    expect(registry.getActivityBadge('notifications')).toBeNull();
    expect(storage.scope('plugin:notifications').getJson(SEEN_STORAGE_KEY)).toEqual(['new', 'old']);
    const row = (id: string): HTMLElement => view.element.querySelector<HTMLElement>(`[data-notification="${id}"]`)!;
    expect(view.element.querySelector('.fh-notif-group-title')?.textContent).toBe('Group a');
    expect(row('new').classList.contains('is-new')).toBe(true);
    expect(row('old').classList.contains('is-new')).toBe(false);
    expect(row('new').querySelector('.fh-notif-meta')?.textContent).toBe('5m · cc');

    visibility.fire(false);
    visibility.fire(true);
    await flush();
    expect(row('new').classList.contains('is-new')).toBe(false);
    view.dispose();
    manager.dispose();
  });

  it('does not mark anything seen while the browser tab is in the background', async () => {
    const storage = new StorageService('', makeMemoryStorage());
    storage.scope('plugin:notifications').setJson(SEEN_STORAGE_KEY, []);
    const { registry, manager } = makeHarness(storage);
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    manager.register(createNotificationsPlugin({ sources: [scripted([[group('a', ['x', 1])]])], pollMs: 60_000 }), {
      builtin: true,
    });
    await manager.activateAll();
    const view: Panel = registry.getView('notifications')!.component();
    view.init(undefined, makePanelContext(true).ctx);
    await flush();
    expect(registry.getActivityBadge('notifications')).toBe(1);

    hidden.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(registry.getActivityBadge('notifications')).toBeNull();
    view.dispose();
    manager.dispose();
  });

  it('keeps what a failing source showed last, says so, and shows an empty state when there is nothing', async () => {
    const { registry, manager } = makeHarness();
    let next: readonly NotificationGroup[] | Error = [group('a', ['x', 1])];
    const source: NotificationSource = {
      id: 'test',
      load: async () => {
        if (next instanceof Error) throw next;
        return next;
      },
    };
    manager.register(createNotificationsPlugin({ sources: [source], pollMs: 60_000 }), { builtin: true });
    await manager.activateAll();
    const view: Panel = registry.getView('notifications')!.component();
    view.init(undefined, makePanelContext(true).ctx);
    await flush();
    expect(view.element.querySelector('[data-notification="x"]')).not.toBeNull();

    next = new Error('gateway away');
    await registry.executeCommand('notifications.refresh');
    expect(view.element.querySelector('[data-notification="x"]')).not.toBeNull();
    expect(view.element.querySelector('.fh-notice')?.textContent).toContain('gateway away');

    next = [];
    await registry.executeCommand('notifications.refresh');
    expect(view.element.querySelector('.fh-notice')).toBeNull();
    expect(view.element.querySelector('.fh-empty-title')?.textContent).toBe('No notifications');
    view.dispose();
    manager.dispose();
  });

  it('reads the sources again on a timer while the page is in front, and when the stream comes back', async () => {
    vi.useFakeTimers();
    try {
      const { events, manager } = makeHarness();
      const source = scripted([[]]);
      manager.register(createNotificationsPlugin({ sources: [source], pollMs: 1000 }), { builtin: true });
      await manager.activateAll();
      await vi.advanceTimersByTimeAsync(0);
      expect(source.calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(source.calls).toBe(2);
      events.emit('stream.state', { state: 'open' });
      await vi.advanceTimersByTimeAsync(0);
      expect(source.calls).toBe(3);
      manager.dispose();
      await vi.advanceTimersByTimeAsync(5000);
      expect(source.calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders clickable items as buttons and refreshes immediately on gatewayPlugins.notificationsChanged', async () => {
    const storage = new StorageService('', makeMemoryStorage());
    storage.scope('plugin:notifications').setJson(SEEN_STORAGE_KEY, []);
    const { registry, events, manager } = makeHarness(storage);
    const clicked = vi.fn();
    let calls = 0;
    const source: NotificationSource = {
      id: 'gateway-plugins',
      async load() {
        calls += 1;
        if (calls === 1) return [];
        return [
          {
            id: 'iteration:iterations',
            title: 'Iterations',
            items: [{ id: 'plugin:iteration:r2', at: 1000, title: 'Iteration completed: Auth', meta: '3/3 tasks', onClick: clicked }],
          },
        ];
      },
    };
    manager.register(createNotificationsPlugin({ sources: [source], pollMs: 60_000, formatAgo: () => '1m' }), {
      builtin: true,
    });
    await manager.activateAll();
    await flush();
    expect(registry.getActivityBadge('notifications')).toBeNull();

    events.emit('gatewayPlugins.notificationsChanged', undefined);
    await flush();
    expect(registry.getActivityBadge('notifications')).toBe(1);

    const view: Panel = registry.getView('notifications')!.component();
    document.body.appendChild(view.element);
    view.init(undefined, makePanelContext(true).ctx);
    await flush();

    expect(registry.getActivityBadge('notifications')).toBeNull();
    const btn = view.element.querySelector<HTMLButtonElement>('button[data-notification="plugin:iteration:r2"]');
    expect(btn).not.toBeNull();
    btn!.click();
    expect(clicked).toHaveBeenCalledTimes(1);
    view.dispose();
    manager.dispose();
  });
});
