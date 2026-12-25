import { describe, expect, it, vi } from 'vitest';
import type { TopicInfo } from '../../plugins/api.js';
import { ancestorDirs, fileTabKey, keyOfInput, pathCrumbs, relativePath, resolveTopicInput, topicTabKey } from './helpers.js';
import { FileTabStore, type FileTabRecord } from './tab-store.js';
import type { FileEditorInput } from './types.js';

function makeTab(key: string, input: FileEditorInput, overrides: Partial<FileTabRecord> = {}): FileTabRecord {
  return {
    key,
    panelId: `panel:${key}`,
    input,
    title: 'a.ts',
    dirty: false,
    panelApi: null,
    focus: vi.fn(),
    requestClose: vi.fn(async () => true),
    ...overrides,
  };
}

const TOPICS: TopicInfo[] = [
  { id: 't1', title: 'One', lastAt: 1, dir: { name: 'app', path: '/home/me/projects/app' } },
  { id: 't2', title: 'Two', lastAt: 2, dir: { name: 'app', path: '/home/me/projects/app/src' } },
  { id: 't3', title: 'Three', lastAt: 3, dir: { name: 'api', path: '/srv/api', host: 'myhost' } },
  { id: 't4', title: 'Four', lastAt: 4 },
];

describe('features/files helpers', () => {
  it('keys a tab by machine and absolute path, whatever the slashes', () => {
    expect(fileTabKey('local', '/repo/src/a.ts')).toBe(fileTabKey('local', '/repo//src/a.ts'));
    expect(fileTabKey('local', 'C:\\repo\\a.ts')).toBe(fileTabKey('local', 'C:/repo/a.ts'));
    expect(fileTabKey('local', '/repo/a.ts')).not.toBe(fileTabKey('myhost', '/repo/a.ts'));
    expect(keyOfInput({ host: 'local', path: '/repo/a.ts', topicId: 't1' })).toBe(fileTabKey('local', '/repo/a.ts'));
    expect(keyOfInput({ topicId: 't1', path: 'a.ts' })).toBe(topicTabKey('t1', 'a.ts'));
  });

  it('turns a topic-only input into a machine and absolute path from the topic list', () => {
    expect(resolveTopicInput({ topicId: 't1', path: 'src/a.ts' }, TOPICS)).toEqual({
      host: 'local',
      path: '/home/me/projects/app/src/a.ts',
      topicId: 't1',
      name: 'a.ts',
    });
    expect(resolveTopicInput({ topicId: 't3', path: '/srv/api/main.go' }, TOPICS)).toMatchObject({
      host: 'myhost',
      path: '/srv/api/main.go',
    });
    // Gone, and not knowable here.
    expect(resolveTopicInput({ topicId: 'gone', path: 'a.ts' }, TOPICS)).toBeNull();
    expect(resolveTopicInput({ topicId: 't4', path: 'a.ts' }, TOPICS)).toBeUndefined();
    const withHost = { host: 'local', path: '/x' };
    expect(resolveTopicInput(withHost, TOPICS)).toBe(withHost);
  });

  it('splits a path into crumbs on every kind of root', () => {
    expect(pathCrumbs('/home/me/app').map((c) => c.path)).toEqual(['/', '/home', '/home/me', '/home/me/app']);
    expect(pathCrumbs('/').map((c) => c.name)).toEqual(['/']);
    expect(pathCrumbs('C:\\Users\\me').map((c) => c.path)).toEqual(['C:\\', 'C:\\Users', 'C:\\Users\\me']);
    expect(pathCrumbs('~/x/y').map((c) => c.path)).toEqual(['~', '~/x', '~/x/y']);
  });

  it('computes relativePath and top-down ancestorDirs cleanly', () => {
    expect(relativePath('/repo', '/repo/src/nested/deep/app.ts')).toBe('src/nested/deep/app.ts');
    expect(relativePath('/repo', '/other/file.ts')).toBe('');
    expect(ancestorDirs('/repo', '/repo/src/nested/deep/app.ts', '/')).toEqual([
      '/repo/src',
      '/repo/src/nested',
      '/repo/src/nested/deep',
    ]);
    expect(ancestorDirs('/repo', '/repo/README.md', '/')).toEqual([]);
  });
});

describe('FileTabStore', () => {
  it('is one tab for one file on one machine, opened from any topic', () => {
    const store = new FileTabStore();
    const openNew = vi.fn();
    const fromT1 = resolveTopicInput({ topicId: 't1', path: 'src/a.ts' }, TOPICS)!;
    const fromT2 = resolveTopicInput({ topicId: 't2', path: 'a.ts' }, TOPICS)!;
    expect(store.openOrFocus(fromT1, openNew).reused).toBe(false);
    const focus = vi.fn();
    store.register(makeTab(keyOfInput(fromT1), fromT1, { focus }));
    expect(store.openOrFocus(fromT2, openNew)).toMatchObject({ reused: true });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(openNew).toHaveBeenCalledTimes(1);
    // The same path on another machine is another file.
    store.openOrFocus({ host: 'myhost', path: '/home/me/projects/app/src/a.ts' }, openNew);
    expect(openNew).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it('moves a provisional tab to its resolved key, keeps the old one as an alias, and names a tab already there', () => {
    const store = new FileTabStore();
    const provisional = topicTabKey('t9', 'README.md');
    const rec = makeTab(provisional, { topicId: 't9', path: 'README.md' });
    const sub = store.register(rec);
    const resolved = fileTabKey('myhost', '/srv/x/README.md');
    expect(store.rekey(provisional, resolved)).toBeUndefined();
    expect(rec.key).toBe(resolved);
    expect(store.get(resolved)).toBe(rec);
    expect(store.getByInput({ topicId: 't9', path: 'README.md' })).toBe(rec);
    expect(store.getActive()).toBe(rec);

    // A second tab resolving to the same file is told which tab already has it.
    const other = makeTab(topicTabKey('t8', '../x/README.md'), { topicId: 't8', path: '../x/README.md' });
    store.register(other);
    expect(store.rekey(other.key, resolved)).toBe(rec);

    sub.dispose();
    expect(store.get(resolved)).toBeUndefined();
    expect(store.getByInput({ topicId: 't9', path: 'README.md' })).toBeUndefined();
    store.dispose();
  });

  it('tracks dirty flags and a pending reveal by machine', () => {
    const store = new FileTabStore();
    const input = { host: 'local', path: '/repo/a.ts' };
    store.register(makeTab(keyOfInput(input), input));
    store.setDirty(keyOfInput(input), true);
    expect(store.list().some((tab) => tab.dirty)).toBe(true);
    store.setDirty(keyOfInput(input), false);
    expect(store.list().some((tab) => tab.dirty)).toBe(false);

    store.requestReveal({ host: 'local', path: '/repo/a.ts' });
    store.clearPendingReveal({ host: 'myhost', path: '/repo/a.ts' });
    expect(store.consumePendingReveal()).toEqual({ host: 'local', path: '/repo/a.ts' });
    expect(store.consumePendingReveal()).toBeNull();
    store.dispose();
  });
});
