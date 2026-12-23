import { describe, expect, it, vi } from 'vitest';
import type { MenuActionItem, MenuEntry } from '../../components/index.js';
import { agentForDir, buildEntryMenu, type EntryMenuContext } from './entry-menu.js';

const t = (key: string): string => key;
const ALL: EntryMenuContext = { isRoot: false, bookmarked: false, canTerminal: true, canNewTopic: true, canInsert: true };

function ids(entries: readonly MenuEntry[]): string[] {
  return entries.filter((e): e is MenuActionItem => e.kind === undefined || e.kind === 'item').map((e) => e.id);
}

describe('file window entry menus', () => {
  it('offers a folder, a file and the empty area what each can do', () => {
    expect(ids(buildEntryMenu('dir', ALL, t, vi.fn()))).toEqual([
      'open', 'bookmark', 'new-topic', 'terminal', 'new-file', 'new-dir', 'upload', 'copy-path', 'rename', 'delete',
    ]);
    expect(ids(buildEntryMenu('file', ALL, t, vi.fn()))).toEqual([
      'open', 'download', 'bookmark', 'insert-path', 'copy-path', 'rename', 'delete',
    ]);
    expect(ids(buildEntryMenu('blank', ALL, t, vi.fn()))).toEqual(['new-file', 'new-dir', 'upload', 'bookmark', 'refresh']);
  });

  it('leaves out what cannot be used: no terminal, no topic open, no agent there, a root', () => {
    const without = (c: Partial<EntryMenuContext>, kind: 'dir' | 'file' = 'dir'): string[] =>
      ids(buildEntryMenu(kind, { ...ALL, ...c }, t, vi.fn()));
    expect(without({ canTerminal: false })).not.toContain('terminal');
    expect(without({ canNewTopic: false })).not.toContain('new-topic');
    expect(without({ canInsert: false }, 'file')).not.toContain('insert-path');
    const root = without({ isRoot: true });
    expect(root).not.toContain('rename');
    expect(root).not.toContain('delete');
    expect(root).toContain('bookmark');
  });

  it('says whether it bookmarks or takes a bookmark back, and runs what was picked', () => {
    const run = vi.fn();
    const label = (bookmarked: boolean, kind: 'dir' | 'blank'): string | undefined =>
      buildEntryMenu(kind, { ...ALL, bookmarked }, t, run)
        .filter((e): e is MenuActionItem => 'id' in e)
        .find((e) => e.id === 'bookmark')?.label;
    expect(label(false, 'dir')).toBe('files.menuBookmark');
    expect(label(false, 'blank')).toBe('files.menuBookmarkHere');
    expect(label(true, 'dir')).toBe('files.favRemove');
    const items = buildEntryMenu('file', ALL, t, run).filter((e): e is MenuActionItem => 'id' in e);
    expect(items.find((e) => e.id === 'delete')?.danger).toBe(true);
    items.find((e) => e.id === 'download')!.onSelect!();
    expect(run).toHaveBeenCalledWith('download');
  });
});

describe('the agent a new topic in a folder starts with', () => {
  const agents = [
    { id: 'main', host: 'local', root: '/home/me/work' },
    { id: 'box', host: 'myhost', root: '~/srv' },
    { id: 'wide', host: 'local', root: '/home/me' },
  ];

  it('is the first in order that runs there and holds the folder', () => {
    const local = ['/home/me/work', '/home/me'];
    expect(agentForDir(agents, 'local', '/home/me/work/app', local)).toEqual({ agent: 'main' });
    expect(agentForDir(agents, 'local', '/home/me/notes', local)).toEqual({ agent: 'wide' });
    // `~` is the machine's to expand: the daemon's own listing of that root says where it is.
    expect(agentForDir(agents, 'myhost', '/home/dev/srv/api', ['/home/dev/srv'])).toEqual({ agent: 'box' });
  });

  it('is nobody outside every agent folder, and goes unnamed when there is only one agent', () => {
    expect(agentForDir(agents, 'local', '/etc', ['/home/me'])).toBeNull();
    expect(agentForDir(agents, 'other', '/home/me/x', ['/home/me'])).toBeNull();
    expect(agentForDir(null, 'local', '/home/me/x', ['/home/me'])).toEqual({});
    expect(agentForDir(null, 'local', '/etc', ['/home/me'])).toBeNull();
  });
});
