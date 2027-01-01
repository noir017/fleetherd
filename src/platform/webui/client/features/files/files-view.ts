import type { FileGitStatus, FilesPanelEntry } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { createTree, type TreeController, type TreeNode } from '../../components/index.js';
import { renderIcon } from '../../components/shared.js';
import { joinPath, normalizePathSlashes, samePath, sepOf } from './helpers.js';
import type { FilesDirListing, FileTreeItemData } from './types.js';

/** The `..` row's id: every entry's id is an absolute path, so it never collides with one. */
export const UP_NODE_ID = '..';

export interface FilesViewModel {
  readonly host: string;
  readonly dir: string;
  readonly parent?: string;
  /** No `..` at the top: the view has one, and it is not an edge of reach. */
  readonly topIsTop?: boolean;
  readonly phone: boolean;
  readonly expanded: ReadonlySet<string>;
  readonly revealed?: string;
  readonly listing: (host: string, dir: string) => FilesDirListing | undefined;
}

function gitBadgeClass(status: FileGitStatus): string {
  if (status === 'A') return 'add';
  if (status === '?') return 'new';
  if (status === 'D' || status === 'U') return 'del';
  return 'mod';
}

function entryNode(
  m: FilesViewModel,
  base: string,
  item: FilesPanelEntry,
  children: TreeNode<FileTreeItemData>[] | undefined,
): TreeNode<FileTreeItemData> {
  const abs = joinPath(base, item.name, sepOf(base));
  const revealed = Boolean(m.revealed && samePath(abs, m.revealed));
  return {
    id: abs,
    label: item.name,
    icon: item.dir ? icon('folder') : icon('note'),
    hasChildren: item.dir && !m.phone,
    children,
    className: revealed ? 'is-revealed' : undefined,
    data: { path: abs, name: item.name, dir: item.dir, ...(item.gitStatus ? { gitStatus: item.gitStatus } : {}) },
  };
}

function isExpanded(m: FilesViewModel, path: string): boolean {
  const norm = normalizePathSlashes(path);
  for (const d of m.expanded) if (normalizePathSlashes(d) === norm) return true;
  return false;
}

function childNodes(m: FilesViewModel, dir: string, depth: number): TreeNode<FileTreeItemData>[] {
  const listing = m.listing(m.host, dir);
  if (!listing) return [];
  return listing.entries.map((item) => {
    const abs = joinPath(listing.path, item.name, sepOf(listing.path));
    const open = item.dir && !m.phone && depth < 64 && isExpanded(m, abs) && Boolean(m.listing(m.host, abs));
    return entryNode(m, listing.path, item, open ? childNodes(m, abs, depth + 1) : undefined);
  });
}

/**
 * What the window lists at its location. A desktop gets the tree rooted there, expanded folders
 * with their children; a phone one level at a time, a folder being somewhere to go. Both start with
 * `..`, disabled at the edge of reach.
 */
export function buildLocationNodes(m: FilesViewModel): TreeNode<FileTreeItemData>[] {
  if (!m.dir || !m.listing(m.host, m.dir)) return [];
  if (m.topIsTop && !m.parent) return childNodes(m, m.dir, 0);
  const up: TreeNode<FileTreeItemData> = {
    id: UP_NODE_ID,
    label: '..',
    icon: icon('folderUp'),
    disabled: !m.parent,
    className: 'fh-files-up',
    data: { path: m.parent ?? '', name: '..', dir: true, up: true },
  };
  return [up, ...childNodes(m, m.dir, 0)];
}

/** The row's own data: what its menu is about. */
export function findEntry(nodes: readonly TreeNode<FileTreeItemData>[], id: string): FileTreeItemData | undefined {
  for (const n of nodes) {
    if (n.id === id) return n.data;
    const inside = n.children ? findEntry(n.children, id) : undefined;
    if (inside) return inside;
  }
  return undefined;
}

/** Ids of the expanded folders that are on screen but not listed yet: the tree asks for them. */
export function unlistedExpanded(m: FilesViewModel, nodes: readonly TreeNode<FileTreeItemData>[]): string[] {
  const out: string[] = [];
  const walk = (list: readonly TreeNode<FileTreeItemData>[]): void => {
    for (const n of list) {
      if (!n.data?.dir || n.data.up) continue;
      if (isExpanded(m, n.id) && !m.listing(m.host, n.id)) out.push(n.id);
      if (n.children) walk(n.children);
    }
  };
  if (!m.phone) walk(nodes);
  return out;
}

export interface FilesTreeHandlers {
  readonly t: (key: string, vars?: Record<string, unknown>) => string;
  readonly phone: () => boolean;
  onUp(): void;
  onToggleDir(path: string, open: boolean): void;
  onActivateDir(path: string): void;
  onOpenFile(path: string): void;
}

function renderRow(node: TreeNode<FileTreeItemData>, h: FilesTreeHandlers): TemplateResult {
  const d = node.data;
  if (d?.up) {
    const title = node.disabled ? h.t('files.upBoundary') : h.t('files.up');
    return html`${renderIcon(node.icon, 'fh-tree-icon')}<span class="fh-tree-label fh-files-up-label" title=${title} aria-label=${title}
      >..</span
    >`;
  }
  return html`
    ${renderIcon(node.icon, 'fh-tree-icon')}
    <span class="fh-tree-label">${node.label}</span>
    ${d?.gitStatus
      ? html`<span
          class=${`fh-files-git fh-files-git--${gitBadgeClass(d.gitStatus)}`}
          data-git-status=${d.gitStatus}
          aria-label=${d.gitStatus}
        >${d.gitStatus}</span>`
      : nothing}
    ${h.phone()
      ? d?.dir
        ? renderIcon(icon('chevronRight'), 'fh-files-enter')
        : nothing
      : html`<button
          type="button"
          class="fh-row-more"
          data-files-more
          tabindex="-1"
          title=${h.t('files.rowMenu')}
          aria-label=${h.t('files.rowMenu')}
          aria-haspopup="menu"
          aria-expanded="false"
        >${renderIcon(icon('more'), 'fh-icon')}</button>`}
  `;
}

/** The tree controller, plus a way to set which folders are open without it reporting back. */
export interface FilesTree {
  readonly tree: TreeController<FileTreeItemData>;
  syncExpanded(want: ReadonlySet<string>): void;
}

export function createFilesTree(doc: Document, h: FilesTreeHandlers): FilesTree {
  let syncing = false;
  const tree = createTree<FileTreeItemData>(
    {
      nodes: [],
      ariaLabel: h.t('files.title'),
      chevronRightIcon: icon('chevronRight'),
      chevronDownIcon: icon('chevronDown'),
      renderNode: (node) => renderRow(node, h),
      onToggle: (node, open) => {
        if (syncing || !node.data?.dir || node.data.up) return;
        h.onToggleDir(node.data.path, open);
      },
      onActivate: (node) => {
        const d = node.data;
        if (!d) return;
        if (d.up) h.onUp();
        else if (d.dir) h.onActivateDir(d.path);
        else h.onOpenFile(d.path);
      },
    },
    doc,
  );
  return {
    tree,
    syncExpanded(want): void {
      syncing = true;
      try {
        const have = tree.getExpandedIds();
        for (const id of [...have]) if (!want.has(id)) tree.setExpanded(id, false);
        for (const id of want) if (!have.has(id)) tree.setExpanded(id, true);
      } finally {
        syncing = false;
      }
    },
  };
}
