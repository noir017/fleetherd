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
    expect(labels).toEqual(['app', 'Notes', 'api · build box', 'src', 'app · claude', 'notes']);

    items(entries)[0]!.onSelect!();
    expect(pick).toHaveBeenLastCalledWith({ kind: 'topic' });
    items(entries)[2]!.onSelect!();
    expect(pick).toHaveBeenLastCalledWith({ kind: 'dir', host: 'myhost', path: '/srv/api' });
    items(entries)[3]!.onSelect!();
    expect(pick).toHaveBeenLastCalledWith({ kind: 'dir', host: 'local', path: '/home/me/projects/app/src' });
  });

  it('says so when there is nowhere to offer', () => {
    const entries = buildPlacesEntries({ host: 'local', hosts: [], bookmarks: [], recent: [] }, t, vi.fn());
    expect(entries).toEqual([{ id: 'empty', label: 'files.placesEmpty', disabled: true }]);
  });
});
