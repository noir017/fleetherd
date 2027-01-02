import type {
  FilesPanel,
  FilesPanelBookmarksResult,
  FilesPanelCreateResult,
  FilesPanelDownloadResult,
  FilesPanelHostsResult,
  FilesPanelListResult,
  FilesPanelReadResult,
  FilesPanelRemoveResult,
  FilesPanelRenameResult,
  FilesPanelSearchResult,
  FilesPanelUploadResult,
  FilesPanelWriteResult,
  FilesTarget,
} from '../../workbench.js';
import { BookmarkStore, type BookmarkOp } from '../bookmarks.js';
import type { PanelHost } from './host.js';

/** Where a file-window request is aimed: one of the room's topics, or a machine by id. */
export type FilesSelector = { topic: string } | { host: string };

export class RoomFilesPanel {
  /** The files of each topic's machine, for the file window — see `useFilesPanel`. */
  private filesPanel: FilesPanel | null = null;
  /** The file window's bookmarks; in memory until `useBookmarks` hands over the one on disk. */
  private bookmarks = new BookmarkStore();

  constructor(private readonly host: PanelHost) {}

  /**
   * Accept the daemon's file window: the machines and their roots, and list, read, write, create,
   * rename, delete and search on one of them (`daemon/file-panel.ts`).
   *
   * A facade, and the one panel here that writes: every request is aimed at a topic or a machine,
   * and every path is resolved and fenced by the daemon against what that target may reach, so the
   * page cannot name a file outside it however it spells the path. A machine target carries every
   * topic this room has: their working directories are part of that machine's reach.
   */
  useFilesPanel(panel: FilesPanel): void {
    this.filesPanel = panel;
  }

  /** The file window's bookmarks, kept beside the topic list (index.ts). */
  useBookmarks(store: BookmarkStore): void {
    this.bookmarks = store;
  }

  /**
   * The panel and the target a selector names, or the sentence for why there is none: the files
   * off, or no such topic — the same shape for both, because the page can do nothing about either.
   */
  private filesAim(sel: FilesSelector): { panel: FilesPanel; target: FilesTarget } | { ok: false; error: string } {
    const panel = this.filesPanel;
    if (!panel) return { ok: false, error: 'the file window is turned off in this daemon' };
    if ('host' in sel) {
      return { panel, target: { kind: 'host', host: sel.host, topics: this.host.topics.list().map((t) => this.host.conversation(t.id)) } };
    }
    if (!this.host.topics.has(sel.topic)) return { ok: false, error: `no such topic: ${sel.topic}` };
    return { panel, target: { kind: 'topic', ref: this.host.conversation(sel.topic) } };
  }

  /** Every machine with something reachable, its topic roots labelled with those topics' titles. */
  async filesHosts(): Promise<FilesPanelHostsResult> {
    if (!this.filesPanel) return { ok: false, error: 'the file window is turned off in this daemon' };
    return this.filesPanel.hosts(this.host.topics.list().map((t) => ({ ref: this.host.conversation(t.id), title: t.title })));
  }

  async filesList(sel: FilesSelector, path: string): Promise<FilesPanelListResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.list(aim.target, path) : aim;
  }

  async filesRead(sel: FilesSelector, path: string, preview = false): Promise<FilesPanelReadResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.read(aim.target, path, { preview }) : aim;
  }

  async filesWrite(
    sel: FilesSelector,
    path: string,
    text: string,
    expect: { mtimeMs?: number; size?: number; sha256?: string; missing?: boolean; force?: boolean }
  ): Promise<FilesPanelWriteResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.write(aim.target, path, text, expect) : aim;
  }

  async filesCreate(sel: FilesSelector, path: string, dir: boolean): Promise<FilesPanelCreateResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.create(aim.target, path, dir) : aim;
  }

  async filesRename(sel: FilesSelector, from: string, to: string): Promise<FilesPanelRenameResult> {
    const aim = this.filesAim(sel);
    if (!('target' in aim)) return aim;
    const r = await aim.panel.rename(aim.target, from, to);
    if (r.ok && 'host' in sel) this.bookmarks.moved(sel.host, from, r.path);
    return r;
  }

  async filesRemove(sel: FilesSelector, path: string): Promise<FilesPanelRemoveResult> {
    const aim = this.filesAim(sel);
    if (!('target' in aim)) return aim;
    const r = await aim.panel.remove(aim.target, path);
    if (r.ok && 'host' in sel) this.bookmarks.gone(sel.host, path);
    return r;
  }

  /** The most an upload's body may be, for the server to stop reading at. 0 with no panel. */
  filesMaxTransfer(): number {
    return this.filesPanel?.maxTransferBytes ?? 0;
  }

  async filesUpload(sel: FilesSelector, path: string, data: Uint8Array, overwrite: boolean): Promise<FilesPanelUploadResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.upload(aim.target, path, data, overwrite ? { overwrite } : {}) : aim;
  }

  async filesDownload(sel: FilesSelector, path: string): Promise<FilesPanelDownloadResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.download(aim.target, path) : aim;
  }

  async filesSearch(
    sel: FilesSelector,
    query: string,
    under?: string
  ): Promise<FilesPanelSearchResult | { ok: false; error: string }> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.search(aim.target, query, under) : aim;
  }

  filesBookmarks(): FilesPanelBookmarksResult {
    return this.bookmarks.list();
  }

  filesBookmark(op: BookmarkOp): FilesPanelBookmarksResult {
    return this.bookmarks.apply(op);
  }
}
