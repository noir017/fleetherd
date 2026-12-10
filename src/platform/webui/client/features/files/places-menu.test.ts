import { describe, expect, it, vi } from 'vitest';
import type { MenuActionItem, MenuEntry } from '../../components/index.js';
import { buildPlacesEntries, type PlacesModel } from './places-menu.js';

const MODEL: PlacesModel = {
  host: 'local',
  hosts: [
    {
      id: 'local',
      label: 'gateway',
      up: true,
      roots: [
        { path: '/home/me/projects/app', kind: 'agent', label: 'claude' },
        { path: '/home/me/projects/app', kind: 'topic', label: 'App' },
        { path: '/home/me/notes', kind: 'config' },
      ],
    },
    { id: 'myhost', label: 'build box', up: false, roots: [{ path: '/srv', kind: 'repo' }] },
  ],
  topic: { title: 'App', host: 'local', path: '/home/me/projects/app' },
  bookmarks: [
    { host: 'local', path: '/home/me/notes', name: 'Notes' },
    { host: 'myhost', path: '/srv/api' },
  ],
  recent: ['/home/me/projects/app/src'],
};

const t = (key: string, vars?: Record<string, unknown>): string => (vars ? `${key}:${JSON.stringify(vars)}` : key);

function items(entries: MenuEntry[]): MenuActionItem[] {
  return entries.filter((e): e is MenuActionItem => e.kind === undefined || e.kind === 'item');
}

describe('files places menu', () => {
  it('lists the topic, bookmarks on every machine, recent and this machine\'s roots, in that order', () => {
    const pick = vi.fn();
    const entries = buildPlacesEntries(MODEL, t, pick);
    expect(entries.filter((e) => e.kind === 'header').map((e) => (e as { label: string }).label)).toEqual([
      'files.placesTopic',
      'files.placesBookmarks',
      'files.placesRecent',
      'files.placesRoots:{"machine":"gateway"}',
    ]);
    const labels = items(entries).map((i) => i.label);
    expect(labels).toEqual(['app', 'Notes', 'api', 'src', 'app · claude', 'notes']);
    // A bookmark is a star wherever it is; the tag, not the icon, names another machine.
    expect(items(entries).slice(1, 3).map((i) => String(i.icon).includes('ic-star'))).toEqual([true, true]);
    // The machine is tagged only where it is not the one on screen; the full path is the title.
    expect(items(entries).map((i) => i.shortcut)).toEqual([undefined, undefined, 'build box', undefined, undefined, undefined]);
    expect(items(entries).map((i) => i.title)).toEqual([
      'gateway:/home/me/projects/app',
      'gateway:/home/me/notes',
      'build box:/srv/api',
      'gateway:/home/me/projects/app/src',
      'gateway:/home/me/projects/app',
      'gateway:/home/me/notes',
    ]);

    items(entries)[0]!.onSelect!();
    expect(pick).toHaveBeenLastCalledWith({ kind: 'topic' });
    items(entries)[2]!.onSelect!();
    expect(pick).toHaveBeenLastCalledWith({ kind: 'dir', host: 'myhost', path: '/srv/api' });
    items(entries)[3]!.onSelect!();
    expect(pick).toHaveBeenLastCalledWith({ kind: 'dir', host: 'local', path: '/home/me/projects/app/src' });
  });

  it('tags the topic\'s working directory with its machine when the window is on another', () => {
    const entries = buildPlacesEntries({ ...MODEL, host: 'myhost', bookmarks: [], recent: [] }, t, vi.fn());
    const topic = items(entries)[0]!;
    expect([topic.label, topic.shortcut, topic.title]).toEqual(['app', 'gateway', 'gateway:/home/me/projects/app']);
  });

  it('says so when there is nowhere to offer', () => {
    const entries = buildPlacesEntries({ host: 'local', hosts: [], bookmarks: [], recent: [] }, t, vi.fn());
    expect(entries).toEqual([{ id: 'empty', label: 'files.placesEmpty', disabled: true }]);
  });
});
