import type { FilesPanelBookmark, FilesPanelHost, FilesPanelRootKind } from '../../../../workbench.js';
import { icon, type IconName } from '../../../icons.js';
import type { MenuEntry } from '../../components/index.js';
import { baseName, samePath } from './helpers.js';

export type PlaceTarget =
  | { readonly kind: 'topic' }
  | { readonly kind: 'dir' | 'file'; readonly host: string; readonly path: string };

export interface PlacesModel {
  readonly host: string;
  readonly hosts: readonly FilesPanelHost[];
  /** The active topic's working directory, when it has one. */
  readonly topic?: { readonly title: string; readonly host: string; readonly path: string };
  readonly bookmarks: readonly FilesPanelBookmark[];
  readonly recent: readonly string[];
}

const ROOT_ICONS: Record<FilesPanelRootKind, IconName> = {
  agent: 'terminal',
  topic: 'chat',
  repo: 'git',
  config: 'gear',
};

export function hostLabel(hosts: readonly FilesPanelHost[], id: string): string {
  return hosts.find((h) => h.id === id)?.label || id;
}

/**
 * The quick places menu: the active topic's working directory, bookmarks on every machine (one
 * elsewhere switches machine), this machine's recent directories, and this machine's roots.
 */
export function buildPlacesEntries(
  model: PlacesModel,
  t: (key: string, vars?: Record<string, unknown>) => string,
  pick: (target: PlaceTarget) => void,
): MenuEntry[] {
  const out: MenuEntry[] = [];
  const section = (label: string, items: MenuEntry[]): void => {
    if (items.length === 0) return;
    if (out.length > 0) out.push({ kind: 'separator' });
    out.push({ kind: 'header', label }, ...items);
  };
  const dir = (host: string, path: string): (() => void) => () => pick({ kind: 'dir', host, path });
  // Every entry names its machine when it is not the one on screen (the item's right-hand tag), and
  // carries its full path as its title.
  const where = (host: string, path: string): { shortcut?: string; title: string } => ({
    ...(host !== model.host ? { shortcut: hostLabel(model.hosts, host) } : {}),
    title: `${hostLabel(model.hosts, host)}:${path}`,
  });

  if (model.topic) {
    const tp = model.topic;
    section(t('files.placesTopic'), [
      {
        id: 'topic',
        label: baseName(tp.path) || tp.path,
        ...where(tp.host, tp.path),
        icon: icon('chat'),
        onSelect: () => pick({ kind: 'topic' }),
      },
    ]);
  }

  section(
    t('files.placesBookmarks'),
    model.bookmarks.map((b, i) => ({
      id: `bm:${i}`,
      label: b.name || baseName(b.path) || b.path,
      ...where(b.host, b.path),
      icon: icon(b.kind === 'file' ? 'note' : 'star'),
      onSelect: () => pick({ kind: b.kind ?? 'dir', host: b.host, path: b.path }),
    })),
  );

  section(
    t('files.placesRecent'),
    model.recent.map((p, i) => ({
      id: `recent:${i}`,
      label: baseName(p) || p,
      ...where(model.host, p),
      icon: icon('history'),
      onSelect: dir(model.host, p),
    })),
  );

  const roots = model.hosts.find((h) => h.id === model.host)?.roots ?? [];
  const seen: string[] = [];
  const rootItems: MenuEntry[] = [];
  for (const r of roots) {
    if (seen.some((p) => samePath(p, r.path))) continue;
    seen.push(r.path);
    rootItems.push({
      id: `root:${rootItems.length}`,
      label: r.label ? `${baseName(r.path) || r.path} · ${r.label}` : baseName(r.path) || r.path,
      ...where(model.host, r.path),
      icon: icon(ROOT_ICONS[r.kind] ?? 'folder'),
      onSelect: dir(model.host, r.path),
    });
  }
  section(t('files.placesRoots', { machine: hostLabel(model.hosts, model.host) }), rootItems);

  if (out.length === 0) out.push({ id: 'empty', label: t('files.placesEmpty'), disabled: true });
  return out;
}
