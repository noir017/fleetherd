import { describe, expect, it } from 'vitest';
import { memoryStorageBackend, StorageService, type StorageLike } from '../../services/storage.js';
import { LAUNCH_CACHE_STORAGE_KEY, LaunchCache } from './launch-cache.js';
import type { LaunchChoice, WorkdirScreen } from './transcript/types.js';

const groups = [{ name: 'box', agents: [{ id: 'cc', harness: 'claude', kind: 'Claude Code' }, { id: 'oc', harness: 'opencode', kind: 'OpenCode' }] }];
const screen = (agentId: string, browsing: string, root = browsing): WorkdirScreen => ({
  agentId,
  root,
  current: root,
  browsing,
  selectCurrent: { path: browsing, buttonId: 'wdr:launch:0' },
  entries: [],
  truncated: 0,
});

describe('LaunchCache', () => {
  it('takes the default agent only from a topic that has not chosen one', () => {
    const cache = new LaunchCache(null);
    cache.takeAgents({ current: 'cc', groups });
    cache.takeAgents({ current: 'oc', agentChosen: true, cwdChosen: true, groups });
    expect(cache.agents()).toEqual({ current: 'cc', groups });
    // The refresh asks for a new topic's catalog, whose current is the default by definition.
    cache.takeAgents({ current: 'oc', agentChosen: true, groups }, true);
    expect(cache.agents()?.current).toBe('oc');
  });

  it('follows the server when the list itself changes, and forgets it when there is no choice', () => {
    const cache = new LaunchCache(null);
    cache.takeAgents({ current: 'cc', groups });
    const more: LaunchChoice['groups'] = [...groups, { name: 'laptop', agents: [{ id: 'cx@laptop', harness: 'codex', kind: 'Codex' }] }];
    cache.takeAgents({ current: 'oc', agentChosen: true, groups: more });
    expect(cache.agents()).toEqual({ current: 'cc', groups: more });
    cache.clearAgents();
    expect(cache.agents()).toBeNull();
  });

  it('keeps the agents and each root listing across a reload, and subfolders only in memory', () => {
    const backend = memoryStorageBackend();
    const cache = new LaunchCache(new StorageService('', backend));
    cache.takeAgents({ current: 'cc', groups });
    cache.putScreen(screen('cc', '/work'), true);
    cache.putScreen(screen('cc', '/work/sub', '/work'));
    expect(cache.screen('cc', '/work/sub')?.browsing).toBe('/work/sub');

    const reloaded = new LaunchCache(new StorageService('', backend));
    expect(reloaded.agents()).toEqual({ current: 'cc', groups });
    expect(reloaded.screen('cc')?.browsing).toBe('/work');
    expect(reloaded.screen('cc', '/work/sub')).toBeUndefined();
  });

  it('files a listing of the root under the agent even when it was asked for by path', () => {
    const cache = new LaunchCache(null);
    cache.putScreen(screen('oc', '/srv'));
    expect(cache.screen('oc')?.browsing).toBe('/srv');
    // A listing that failed is not kept, so the next look asks again.
    cache.putScreen({ ...screen('cx', '/x'), error: 'host is offline' }, true);
    expect(cache.screen('cx')).toBeUndefined();
  });

  it('forgets a folder that changed, and everything on a refresh', () => {
    const backend = memoryStorageBackend();
    const cache = new LaunchCache(new StorageService('', backend));
    cache.putScreen(screen('cc', '/work'), true);
    cache.putScreen(screen('oc', '/srv'), true);
    cache.dropScreen('cc', '/work');
    expect(cache.screen('cc')).toBeUndefined();
    expect(cache.screen('cc', '/work')).toBeUndefined();
    expect(new LaunchCache(new StorageService('', backend)).screen('cc')).toBeUndefined();
    cache.clearScreens();
    expect(cache.screen('oc')).toBeUndefined();
  });

  it('ignores what it cannot read back, and keeps the agents when the folders do not fit', () => {
    const backend = memoryStorageBackend();
    backend.setItem(LAUNCH_CACHE_STORAGE_KEY, JSON.stringify({ agents: { current: 7 }, roots: { cc: { agentId: 'oc', browsing: '/x', selectCurrent: {} } } }));
    const odd = new LaunchCache(new StorageService('', backend));
    expect(odd.agents()).toBeNull();
    expect(odd.screen('cc')).toBeUndefined();

    const tight: StorageLike = {
      ...memoryStorageBackend(),
      setItem(key: string, value: string) {
        if (value.includes('roots')) throw new Error('QuotaExceededError');
        written.set(key, value);
      },
      getItem: (key: string) => written.get(key) ?? null,
    };
    const written = new Map<string, string>();
    const cache = new LaunchCache(new StorageService('', tight));
    cache.takeAgents({ current: 'cc', groups });
    cache.putScreen(screen('cc', '/work'), true);
    expect(JSON.parse(written.get(LAUNCH_CACHE_STORAGE_KEY) ?? 'null')).toEqual({ agents: { current: 'cc', groups } });
  });
});
