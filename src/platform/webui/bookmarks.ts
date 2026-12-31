/**
 * The file window's bookmarks: a machine and a directory or file, with an optional name, kept here rather
 * than in a browser so a phone and a desktop show the same ones. Changed by operation (add, remove),
 * never by replacing the list, so two devices editing at once do not undo each other.
 *
 * A bookmark is only a label. Opening one is an ordinary request to that machine and goes through
 * the daemon's reach check like a typed path (security invariant 9); nothing here grants anything.
 */
import { StateFile } from '../state-file.js';
import type { FilesPanelBookmark, FilesPanelBookmarksResult } from '../workbench.js';

export const MAX_BOOKMARKS = 200;
export const MAX_BOOKMARK_HOST = 64;
export const MAX_BOOKMARK_PATH = 4096;
export const MAX_BOOKMARK_NAME = 80;

/** A machine id as the window names one: `local` or a configured host id. */
export const BOOKMARK_HOST = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Absolute on a POSIX machine, or on this one if it is Windows. */
export const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/])/;

export interface BookmarkOp {
  op: 'add' | 'remove';
  host: string;
  path: string;
  name?: string;
  /** What is there. Absent: a directory when added, unchanged when the place is already kept. */
  kind?: 'dir' | 'file';
}

export class BookmarkStore {
  private bookmarks: FilesPanelBookmark[] = [];
  private readonly stateFile: StateFile | undefined;

  /** `file` absent: kept in memory only (a room nobody gave a directory, as in a test). */
  constructor(file?: string) {
    if (!file) return;
    this.stateFile = new StateFile(file, {
      tag: 'webui',
      unsaved: 'file bookmark changes will not be saved',
      lost: 'File bookmarks started empty.',
    });
    const res = this.stateFile.read();
    if ('missing' in res) return;
    if ('damage' in res) {
      this.stateFile.recover(res.damage, () => this.save());
      return;
    }
    if (res.data.v !== 1 || !Array.isArray(res.data.bookmarks)) {
      this.stateFile.recover('it is not a version-1 bookmark list', () => this.save());
      return;
    }
    for (const entry of res.data.bookmarks) {
      const b = toBookmark(entry);
      if (b && !this.find(b.host, b.path) && this.bookmarks.length < MAX_BOOKMARKS) this.bookmarks.push(b);
    }
  }

  list(): FilesPanelBookmarksResult {
    return { ok: true, bookmarks: this.bookmarks.map((b) => ({ ...b })) };
  }

  /** One change, answered with the whole list after it — what the page redraws from. */
  apply(op: BookmarkOp): FilesPanelBookmarksResult {
    const b = toBookmark(op);
    if (!b) return { ok: false, error: 'that is not a bookmark: a machine id and an absolute path' };
    const have = this.find(b.host, b.path);
    if (op.op === 'remove') {
      if (!have) return this.list();
      this.bookmarks = this.bookmarks.filter((x) => x !== have);
    } else if (have) {
      // The same place again renames it rather than adding a second row.
      const kind = op.kind === undefined ? have.kind : b.kind;
      if (b.name === have.name && kind === have.kind) return this.list();
      this.bookmarks = this.bookmarks.map((x) => (x === have ? { ...b, ...(kind ? { kind } : {}) } : x));
    } else {
      if (this.bookmarks.length >= MAX_BOOKMARKS) {
        return { ok: false, error: `there are already ${MAX_BOOKMARKS} bookmarks; remove one first` };
      }
      this.bookmarks.push(b);
    }
    this.save();
    return this.list();
  }

  /** The window renamed `from`: what is kept at it, or inside it, goes along. */
  moved(host: string, from: string, to: string): void {
    this.rewrite((b) => (b.host === host && within(b.path, from) ? { ...b, path: to + b.path.slice(from.length) } : b));
  }

  /** The window deleted `p` (a file, or an empty directory). */
  gone(host: string, p: string): void {
    this.rewrite((b) => (b.host === host && b.path === p ? undefined : b));
  }

  private rewrite(change: (b: FilesPanelBookmark) => FilesPanelBookmark | undefined): void {
    const next = this.bookmarks.map(change).filter((b): b is FilesPanelBookmark => b !== undefined);
    if (next.length === this.bookmarks.length && next.every((b, i) => b === this.bookmarks[i])) return;
    this.bookmarks = next;
    this.save();
  }

  private find(host: string, p: string): FilesPanelBookmark | undefined {
    return this.bookmarks.find((x) => x.host === host && x.path === p);
  }

  /** Whole-file replace through a temporary, so a daemon killed mid-write leaves the old list. */
  private save(): void {
    if (!this.stateFile) return;
    try {
      this.stateFile.write(JSON.stringify({ v: 1, bookmarks: this.bookmarks }, null, 2));
    } catch (e) {
      console.warn('[webui] could not save the file bookmarks:', e instanceof Error ? e.message : e);
    }
  }
}

/** One entry checked field by field; anything malformed is dropped rather than trusted. */
function toBookmark(value: unknown): FilesPanelBookmark | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { host, path: p, name, kind } = value as Record<string, unknown>;
  if (typeof host !== 'string' || !BOOKMARK_HOST.test(host)) return undefined;
  if (typeof p !== 'string' || p.length > MAX_BOOKMARK_PATH || !ABSOLUTE_PATH.test(p) || p.includes('\0')) return undefined;
  // `/a/b/` and `/a/b` are one place; a root (`/`, `C:\`) keeps its separator.
  const stripped = p.replace(/[\\/]+$/, '');
  const at = ABSOLUTE_PATH.test(stripped) ? stripped : p;
  if (name !== undefined && typeof name !== 'string') return undefined;
  // Absent is a directory: all there was before files could be kept (3.100.2 and older).
  if (![undefined, 'dir', 'file'].includes(kind as string | undefined)) return undefined;
  const label = typeof name === 'string' ? name.trim() : '';
  if (label.length > MAX_BOOKMARK_NAME) return undefined;
  return { host, path: at, ...(label ? { name: label } : {}), ...(kind === 'file' ? { kind } : {}) };
}

function within(p: string, dir: string): boolean {
  return p === dir || (p.startsWith(dir) && /[\\/]/.test(p[dir.length] ?? ''));
}
