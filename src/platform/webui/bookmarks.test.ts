import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BookmarkStore, MAX_BOOKMARKS } from './bookmarks.js';

describe('BookmarkStore', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookmarks-'));
    file = path.join(dir, 'webui-bookmarks-web.json');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('adds, renames in place and removes, and keeps every change across a restart', () => {
    const store = new BookmarkStore(file);
    store.apply({ op: 'add', host: 'local', path: '/home/me/projects/app' });
    store.apply({ op: 'add', host: 'myhost', path: '/srv/data', name: 'Data' });
    // The same place is one bookmark: adding it again with a name renames it, in its place.
    store.apply({ op: 'add', host: 'local', path: '/home/me/projects/app/', name: '  App  ' });
    expect(new BookmarkStore(file).list()).toEqual({
      ok: true,
      bookmarks: [
        { host: 'local', path: '/home/me/projects/app', name: 'App' },
        { host: 'myhost', path: '/srv/data', name: 'Data' },
      ],
    });
    // Without a name, the name goes.
    store.apply({ op: 'add', host: 'myhost', path: '/srv/data' });
    expect(store.apply({ op: 'remove', host: 'local', path: '/home/me/projects/app' })).toEqual({
      ok: true,
      bookmarks: [{ host: 'myhost', path: '/srv/data' }],
    });
    expect(new BookmarkStore(file).list()).toEqual({ ok: true, bookmarks: [{ host: 'myhost', path: '/srv/data' }] });
    // Written whole through a temporary, which is not left behind.
    expect(fs.readdirSync(dir)).toEqual(['webui-bookmarks-web.json']);
  });

  it(`holds at most ${MAX_BOOKMARKS}, and says so instead of dropping one`, () => {
    const store = new BookmarkStore(file);
    for (let i = 0; i < MAX_BOOKMARKS; i++) expect(store.apply({ op: 'add', host: 'local', path: `/d/${i}` }).ok).toBe(true);
    const over = store.apply({ op: 'add', host: 'local', path: '/d/over' });
    expect(over).toEqual({ ok: false, error: `there are already ${MAX_BOOKMARKS} bookmarks; remove one first` });
    // Renaming one that is there is not adding one.
    expect(store.apply({ op: 'add', host: 'local', path: '/d/0', name: 'first' }).ok).toBe(true);
    const list = store.list();
    expect(list.ok && list.bookmarks.length).toBe(MAX_BOOKMARKS);
  });

  it('refuses what is not a bookmark, and drops what a hand-edited file holds that is not one', () => {
    const store = new BookmarkStore(file);
    for (const bad of [
      { host: 'local', path: 'relative' },
      { host: 'local', path: '~/home' },
      { host: '../x', path: '/srv' },
      { host: 'local', path: '/srv', name: 'n'.repeat(81) },
      { host: 'local', path: '/srv\0x' },
    ]) {
      expect(store.apply({ op: 'add', ...bad }).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(fs.existsSync(file)).toBe(false);

    fs.writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        bookmarks: [
          { host: 'local', path: '/ok' },
          { host: 'local', path: '/ok' },
          { host: 'local', path: 'nope' },
          { host: 7, path: '/x' },
          'junk',
          { host: 'myhost', path: '/' },
        ],
      })
    );
    expect(new BookmarkStore(file).list()).toEqual({
      ok: true,
      bookmarks: [
        { host: 'local', path: '/ok' },
        { host: 'myhost', path: '/' },
      ],
    });
    fs.writeFileSync(file, '{ torn');
    expect(new BookmarkStore(file).list()).toEqual({ ok: true, bookmarks: [] });
  });

  it('keeps bookmarks in memory when it has no file', () => {
    const store = new BookmarkStore();
    store.apply({ op: 'add', host: 'local', path: '/srv' });
    expect(store.list()).toEqual({ ok: true, bookmarks: [{ host: 'local', path: '/srv' }] });
  });
});
