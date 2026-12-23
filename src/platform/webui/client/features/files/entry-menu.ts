import { icon, type IconName } from '../../../icons.js';
import type { MenuActionItem, MenuEntry } from '../../components/index.js';
import { isInsideDir, samePath } from './helpers.js';
import type { TopicAgentPlace } from './types.js';

/** What a menu is about: an entry, or (`blank`) the folder on screen itself. */
export type EntryTargetKind = 'dir' | 'file' | 'blank';

export type EntryAction =
  | 'open'
  | 'download'
  | 'bookmark'
  | 'new-topic'
  | 'terminal'
  | 'new-file'
  | 'new-dir'
  | 'upload'
  | 'insert-path'
  | 'copy-path'
  | 'rename'
  | 'delete'
  | 'refresh';

export interface EntryMenuContext {
  /** Something the daemon lists as a root: it is never renamed or deleted. */
  readonly isRoot: boolean;
  readonly bookmarked: boolean;
  /** The terminal is on, and there is a topic for it to belong to. */
  readonly canTerminal: boolean;
  /** An agent on this machine has this folder within its own. */
  readonly canNewTopic: boolean;
  /** A topic is open to write in. */
  readonly canInsert: boolean;
}

type T = (key: string, vars?: Record<string, unknown>) => string;

const GROUPS: Record<EntryTargetKind, readonly (readonly EntryAction[])[]> = {
  dir: [
    ['open', 'bookmark', 'new-topic', 'terminal'],
    ['new-file', 'new-dir', 'upload'],
    ['copy-path', 'rename', 'delete'],
  ],
  file: [
    ['open', 'download', 'bookmark'],
    ['insert-path', 'copy-path'],
    ['rename', 'delete'],
  ],
  blank: [
    ['new-file', 'new-dir', 'upload'],
    ['bookmark', 'refresh'],
  ],
};

const LOOKS: Record<Exclude<EntryAction, 'open' | 'bookmark'>, readonly [label: string, icon: IconName]> = {
  download: ['common.download', 'download'],
  'new-topic': ['files.menuNewTopic', 'chat'],
  terminal: ['files.openInTerminal', 'terminal'],
  'new-file': ['files.newFile', 'note'],
  'new-dir': ['files.newFolder', 'folderPlus'],
  upload: ['files.menuUpload', 'upload'],
  'insert-path': ['files.menuInsertPath', 'pencil'],
  'copy-path': ['files.copyPath', 'copy'],
  rename: ['common.rename', 'pencil'],
  delete: ['common.delete', 'trash'],
  refresh: ['common.refresh', 'refresh'],
};

function shown(action: EntryAction, c: EntryMenuContext): boolean {
  if (action === 'rename' || action === 'delete') return !c.isRoot;
  if (action === 'terminal') return c.canTerminal;
  if (action === 'new-topic') return c.canNewTopic;
  if (action === 'insert-path') return c.canInsert;
  return true;
}

function look(action: EntryAction, kind: EntryTargetKind, c: EntryMenuContext, t: T): Pick<MenuActionItem, 'label' | 'icon'> {
  if (action === 'open') return { label: t('common.open'), icon: icon(kind === 'file' ? 'note' : 'folder') };
  if (action === 'bookmark') {
    const key = c.bookmarked ? 'files.favRemove' : kind === 'blank' ? 'files.menuBookmarkHere' : 'files.menuBookmark';
    return { label: t(key), icon: icon('star') };
  }
  const [label, name] = LOOKS[action];
  return { label: t(label), icon: icon(name) };
}

/** The menu of a folder, a file or the empty area. What cannot be used here is left out, not greyed. */
export function buildEntryMenu(
  kind: EntryTargetKind,
  c: EntryMenuContext,
  t: T,
  run: (action: EntryAction) => void,
): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const group of GROUPS[kind]) {
    const items = group.filter((a) => shown(a, c));
    if (items.length === 0) continue;
    if (out.length > 0) out.push({ kind: 'separator' });
    for (const action of items) {
      out.push({
        id: action,
        ...look(action, kind, c, t),
        ...(action === 'delete' ? { danger: true } : {}),
        onSelect: () => run(action),
      });
    }
  }
  return out;
}

/** `~/x` as an agent's folder is written, and `/home/me/x` as the daemon lists it. */
function isAgentRoot(root: string, listed: string): boolean {
  if (root === '~') return true;
  return root.startsWith('~/') ? listed.endsWith(root.slice(1)) : samePath(root, listed);
}

/**
 * Which agent a new topic in `dir` starts with: the first of `agents` (the page's order of
 * preference) that runs on `host` and has `dir` within its own folder. `agents` null: there is
 * only one, and it needs no naming. `roots` are the agents' folders as the daemon lists that machine.
 */
export function agentForDir(
  agents: readonly TopicAgentPlace[] | null,
  host: string,
  dir: string,
  roots: readonly string[],
): { readonly agent?: string } | null {
  const holding = roots.filter((r) => isInsideDir(r, dir));
  if (holding.length === 0) return null;
  if (!agents) return {};
  const hit = agents.find((a) => a.host === host && holding.some((r) => isAgentRoot(a.root, r)));
  return hit ? { agent: hit.id } : null;
}
