import { describe, expect, it, vi } from 'vitest';
import type { TopicInfo } from '../../plugins/api.js';
import type { FilesHttpClient } from './helpers.js';
import { completionParent, COMPLETION_TTL_MS, FilesLocationStore } from './location-store.js';
import { MEMORY_KEY, type MemoryStorage } from './memory.js';
import type { FilesHttpResult } from './types.js';

type Answer = Record<string, unknown> | ((params: Record<string, string | undefined>) => Record<string, unknown>);

interface Call {
  readonly route: string;
  readonly params: Record<string, string | undefined>;
}

/** The daemon, as a table of `route key → answer`; a key is `list host=myhost path=/x` and so on. */
function fakeDaemon(table: Record<string, Answer>) {
  const calls: Call[] = [];
  const posts: Array<{ route: string; body: Record<string, unknown> }> = [];
  const keyOf = (route: string, params: Record<string, string | undefined>): string =>
    [route, ...Object.entries(params).filter(([k]) => k !== 'q').map(([k, v]) => `${k}=${v ?? ''}`)].join(' ');
  const answer = (key: string, params: Record<string, string | undefined>): FilesHttpResult => {
    const hit = table[key];
    if (!hit) return { ok: false, status: 400, body: { ok: false, error: `nothing at ${key}` } };
    const body = typeof hit === 'function' ? hit(params) : hit;
    const ok = body.ok !== false;
    return { ok, status: ok ? 200 : 400, body };
  };
  const http: FilesHttpClient = {
    get: vi.fn(async (route: string, params: Record<string, string | undefined>) => {
      calls.push({ route, params });
      return answer(keyOf(route, params), params);
    }),
    post: vi.fn(async (route: string, body: Record<string, unknown>) => {
      posts.push({ route, body });
      return answer(`POST ${route}`, body as Record<string, string>);
    }),
  };
  return { http, calls, posts, lists: () => calls.filter((c) => c.route === 'list') };
}

function memoryStorage(): MemoryStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: <T>(k: string) => data.get(k) as T | undefined,
    set: (k: string, v: unknown) => {
      data.set(k, JSON.parse(JSON.stringify(v)));
    },
  };
}

function listing(path: string, extra: Record<string, unknown> = {}, entries: Array<[string, boolean]> = []) {
  return { ok: true, path, root: '/home/me/projects/app', entries: entries.map(([name, dir]) => ({ name, dir })), ...extra };
}

const APP: TopicInfo = { id: 'a1b2c3d4', title: 'App', lastAt: 1, dir: { name: 'app', path: '/home/me/projects/app' } };
const API: TopicInfo = {
  id: 'b2c3d4e5',
  title: 'Api',
  lastAt: 2,
  dir: { name: 'api', path: '/srv/api', host: 'myhost' },
};

function makeStore(table: Record<string, Answer>, storage = memoryStorage(), now = () => 0, projectOnly = false) {
  const daemon = fakeDaemon(table);
  const store = new FilesLocationStore({
    http: daemon.http,
    storage,
    errorText: (res) => String(res.body.error ?? `failed ${res.status}`),
    reachError: () => 'unreachable',
    now,
    projectOnly,
  });
  return { store, daemon, storage };
}

const BASE_TABLE: Record<string, Answer> = {
  'hosts': {
    ok: true,
    hosts: [
      { id: 'local', label: 'gateway', up: true, roots: [{ path: '/home/me/projects/app', kind: 'agent' }] },
      { id: 'myhost', label: 'myhost', up: true, roots: [{ path: '/srv/api', kind: 'topic', label: 'Api' }, { path: '/srv', kind: 'config' }] },
    ],
  },
  'bookmarks': { ok: true, bookmarks: [] },
  // A listing by topic reports the topic's own boundary: no parent at its cwd, its cwd as root.
  'list topic=a1b2c3d4 path=': listing('/home/me/projects/app', { host: 'local', root: '/home/me/projects/app' }, [['src', true]]),
  'list host=local path=/home/me/projects/app': listing('/home/me/projects/app', { host: 'local', parent: '/home/me/projects' }, [['src', true]]),
  'list host=local path=/home/me/projects/app/src': listing('/home/me/projects/app/src', { host: 'local', parent: '/home/me/projects/app' }, [['a.ts', false]]),
  'list host=local path=/home/me/projects': listing('/home/me/projects', { host: 'local', root: '/home/me/projects' }, [['app', true]]),
  'list topic=b2c3d4e5 path=': listing('/srv/api', { host: 'myhost', root: '/srv/api' }, [['main.go', false]]),
  'list host=myhost path=/srv/api': listing('/srv/api', { host: 'myhost', root: '/srv', parent: '/srv' }, [['main.go', false]]),
  'list host=myhost path=/srv': listing('/srv', { host: 'myhost', root: '/srv' }, [['api', true], ['web', true]]),
};

describe('FilesLocationStore: following and pinning', () => {
  it('first loads a topic through its id, then addresses the machine; follows topic switches with caches kept', async () => {
    const { store, daemon } = makeStore(BASE_TABLE);
    await store.init(APP);
    expect(daemon.lists()[0]!.params).toEqual({ topic: 'a1b2c3d4', path: '' });
    // The machine's reach, not the topic's: `..` and the crumbs go above the cwd where it allows.
    expect(daemon.lists()[1]!.params).toEqual({ host: 'local', path: '/home/me/projects/app' });
    expect([store.host, store.dir, store.mode, store.parent, store.root]).toEqual([
      'local',
      '/home/me/projects/app',
      'follow',
      '/home/me/projects',
      '/home/me/projects/app',
    ]);

    store.setActiveTopic(API);
    await vi.waitFor(() => expect(store.dir).toBe('/srv/api'));
    expect([store.host, store.mode, store.parent, store.root]).toEqual(['myhost', 'follow', '/srv', '/srv']);

    // Back to the first topic: its machine is known now, so the machine is addressed, and the
    // cached listing is on screen before the answer comes.
    store.setActiveTopic(APP);
    expect(store.dir).toBe('/home/me/projects/app');
    expect(store.loading).toBe(false);
    await vi.waitFor(() => expect(daemon.lists().at(-1)!.params).toEqual({ host: 'local', path: '/home/me/projects/app' }));
    expect(store.listing('myhost', '/srv/api')?.entries).toHaveLength(1);
  });

  it('follows the topic to a new working directory after a /cd', async () => {
    let cwd = '/home/me/projects';
    const { store, daemon } = makeStore({
      ...BASE_TABLE,
      'list topic=a1b2c3d4 path=': () => listing(cwd, { host: 'local' }, [['app', true]]),
    });
    await store.init({ ...APP, dir: { name: 'projects', path: cwd } });
    expect(store.dir).toBe('/home/me/projects');
    cwd = '/home/me/projects/app';
    store.setActiveTopic(APP);
    await vi.waitFor(() => expect(daemon.lists().filter((c) => c.params.topic).length).toBe(2));
    await vi.waitFor(() => expect(store.dir).toBe('/home/me/projects/app'));
    expect(store.mode).toBe('follow');
  });

  it('keeps following inside the working directory and pins anywhere else', async () => {
    const { store } = makeStore(BASE_TABLE);
    await store.init(APP);
    await store.navigate('local', '/home/me/projects/app/src');
    expect(store.mode).toBe('follow');

    await store.navigate('local', '/home/me/projects/app');
    const out = await store.up();
    expect(out.ok).toBe(true);
    expect(store.dir).toBe('/home/me/projects');
    expect(store.mode).toBe('pinned');
    // Going up re-roots and keeps the old root as an expanded child.
    expect([...store.expanded()]).toContain('/home/me/projects/app');

    // Pinned, a topic switch does not move the window.
    store.setActiveTopic(API);
    expect(store.dir).toBe('/home/me/projects');

    // Unpin: back to the active topic's working directory, following again.
    await store.unpin();
    expect([store.host, store.dir, store.mode]).toEqual(['myhost', '/srv/api', 'follow']);
  });

  it('does not go above the edge of reach', async () => {
    const { store, daemon } = makeStore(BASE_TABLE);
    await store.init(API);
    await store.up();
    expect(store.dir).toBe('/srv');
    expect(store.parent).toBeUndefined();
    const before = daemon.calls.length;
    expect((await store.up()).ok).toBe(false);
    expect(daemon.calls.length).toBe(before);
  });

  it('switching machine pins and lands where that machine was last left, else its first root', async () => {
    const storage = memoryStorage();
    const { store } = makeStore(BASE_TABLE, storage);
    await store.init(APP);
    await store.switchHost('myhost');
    expect([store.host, store.dir, store.mode]).toEqual(['myhost', '/srv/api', 'pinned']);
    await store.navigate('myhost', '/srv');
    await store.switchHost('local');
    expect([store.host, store.dir]).toEqual(['local', '/home/me/projects/app']);
    await store.switchHost('myhost');
    expect(store.dir).toBe('/srv');

    // Each machine's last place, recent directories and the pin survive a reload.
    const saved = storage.data.get(MEMORY_KEY) as { hosts: Record<string, { last: string; recent: string[] }>; pin: unknown };
    expect(saved.hosts.myhost!.last).toBe('/srv');
    expect(saved.hosts.myhost!.recent.slice(0, 2)).toEqual(['/srv', '/srv/api']);
    expect(saved.pin).toEqual({ host: 'myhost', dir: '/srv' });

    const again = makeStore(BASE_TABLE, storage);
    await again.store.init(APP);
    expect([again.store.host, again.store.dir, again.store.mode]).toEqual(['myhost', '/srv', 'pinned']);
    expect(again.store.recent('myhost')[0]).toBe('/srv');
  });

  it('keeps the previous location and shows the daemon sentence when a move is refused', async () => {
    let offline = false;
    const table: Record<string, Answer> = {
      ...BASE_TABLE,
      'list host=myhost path=/srv/api': () =>
        offline
          ? { ok: false, error: 'myhost is offline.' }
          : listing('/srv/api', { host: 'myhost', root: '/srv', parent: '/srv' }, [['main.go', false]]),
      'list host=local path=/etc': { ok: false, error: 'That path is outside what the file window can reach.' },
    };
    const { store } = makeStore(table);
    await store.init(APP);
    await store.navigate('local', '/etc');
    expect(store.dir).toBe('/home/me/projects/app');
    expect(store.mode).toBe('follow');
    expect(store.notice).toEqual({ text: 'That path is outside what the file window can reach.', tone: 'err' });

    // A directory listed before is shown at once — and taken back if the machine now refuses it.
    await store.switchHost('myhost');
    await store.unpin();
    expect([store.host, store.mode]).toEqual(['local', 'follow']);
    offline = true;
    const moving = store.switchHost('myhost');
    expect(store.host).toBe('myhost');
    await moving;
    expect([store.host, store.dir, store.mode]).toEqual(['local', '/home/me/projects/app', 'follow']);
    expect(store.notice?.text).toBe('myhost is offline.');
  });

  it('reports a path that is a file instead of failing the jump', async () => {
    const table = { ...BASE_TABLE, 'list host=local path=/home/me/projects/app/README.md': { ok: false, error: 'a file', isFile: true } };
    const { store } = makeStore(table);
    await store.init(APP);
    expect(await store.navigate('local', '/home/me/projects/app/README.md')).toEqual({ ok: false, isFile: true });
    expect(store.dir).toBe('/home/me/projects/app');
    expect(store.notice).toBeNull();
  });
});

describe('FilesLocationStore: bookmarks and completion', () => {
  it('adds and removes a bookmark by op, taking the list the server answers', async () => {
    let list: Array<Record<string, string>> = [];
    const table: Record<string, Answer> = {
      ...BASE_TABLE,
      'POST bookmarks': (body) => {
        if (body.op === 'add') list = [...list, { host: String(body.host), path: String(body.path) }];
        else list = list.filter((b) => b.path !== body.path);
        return { ok: true, bookmarks: list };
      },
    };
    const { store, daemon } = makeStore(table);
    await store.init(APP);
    await store.toggleBookmark('local', '/home/me/projects/app');
    expect(daemon.posts[0]).toEqual({ route: 'bookmarks', body: { op: 'add', host: 'local', path: '/home/me/projects/app' } });
    expect(store.isBookmarked('local', '/home/me/projects/app/')).toBe(true);
    await store.toggleBookmark('local', '/home/me/projects/app');
    expect(daemon.posts[1]!.body.op).toBe('remove');
    expect(store.bookmarks).toEqual([]);
  });

  it('completes directories only, from the parent listing, reused for a few seconds', async () => {
    let now = 1000;
    const { store, daemon } = makeStore(
      {
        ...BASE_TABLE,
        'list host=local path=/home/me/projects/app': listing('/home/me/projects/app', { host: 'local' }, [
          ['src', true],
          ['README.md', false],
          ['scripts', true],
        ]),
        'list host=local path=~': listing('/home/me', { host: 'local' }, [['projects', true]]),
      },
      memoryStorage(),
      () => now,
    );
    expect(await store.completions('local', '/home/me/projects/app/s')).toEqual([
      '/home/me/projects/app/src/',
      '/home/me/projects/app/scripts/',
    ]);
    const asked = daemon.calls.length;
    expect(await store.completions('local', '/home/me/projects/app/sc')).toHaveLength(2);
    expect(daemon.calls.length).toBe(asked);
    now += COMPLETION_TTL_MS + 1;
    await store.completions('local', '/home/me/projects/app/');
    expect(daemon.calls.length).toBe(asked + 1);
    expect(await store.completions('local', '~')).toEqual(['~/projects/']);
    expect(await store.completions('local', 'relative')).toEqual([]);
  });

  it('names the directory a typed path completes from', () => {
    expect(completionParent('/home/me/pro')).toBe('/home/me');
    expect(completionParent('/home/me/')).toBe('/home/me/');
    expect(completionParent('/ho')).toBe('/');
    expect(completionParent('~/pro')).toBe('~');
    expect(completionParent('~')).toBe('~');
    expect(completionParent('C:\\Users\\me\\Doc')).toBe('C:\\Users\\me');
    expect(completionParent('relative')).toBe('');
    expect(completionParent('  ')).toBe('');
  });
});

describe('FilesLocationStore: the project view', () => {
  const project = (table = BASE_TABLE) => makeStore(table, memoryStorage(), () => 0, true);

  it('stops at the topic’s own directory, though the machine reaches above it', async () => {
    const { store } = project();
    await store.init(APP);
    expect([store.dir, store.parent]).toEqual(['/home/me/projects/app', undefined]);
    await store.navigate('local', '/home/me/projects/app/src');
    expect([store.dir, store.parent, store.mode]).toEqual(['/home/me/projects/app/src', '/home/me/projects/app', 'follow']);
  });

  it('goes with the topic and is empty for one without a directory, never showing another project', async () => {
    const { store } = project();
    await store.init(APP);
    store.setActiveTopic(API);
    expect(store.dir).toBe('');
    await vi.waitFor(() => expect([store.host, store.dir]).toEqual(['myhost', '/srv/api']));
    store.setActiveTopic({ id: 'c3d4e5f6', title: 'Talk', lastAt: 3 });
    expect([store.host, store.dir]).toEqual(['', '']);
  });

  it('keeps nothing of the last project on screen when the next one cannot be read', async () => {
    const { store } = project();
    await store.init(APP);
    store.setActiveTopic({ ...API, id: 'd4e5f6a7' });
    await vi.waitFor(() => expect(store.topicLoadFailed).toBe(true));
    expect(store.dir).toBe('');
    expect(store.notice?.tone).toBe('err');
  });
});
