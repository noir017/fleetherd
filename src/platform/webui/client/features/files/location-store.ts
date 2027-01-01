import type { FilesPanelBookmark, FilesPanelEntry, FilesPanelHost } from '../../../../workbench.js';
import { Emitter, type Event } from '../../base/event.js';
import type { Disposable } from '../../base/lifecycle.js';
import type { TopicInfo } from '../../plugins/api.js';
import {
  dirOf,
  isInsideDir,
  joinPath,
  LOCAL_HOST,
  normalizePathSlashes,
  samePath,
  selectorParams,
  sepOf,
  type FilesHttpClient,
} from './helpers.js';
import { MachineMemory, type MemoryStorage } from './memory.js';
import type { FilesDirListing, FilesHttpResult, FilesNotice, FilesSelector } from './types.js';

export type FilesMode = 'follow' | 'pinned';

export interface FilesStoreDeps {
  readonly http: FilesHttpClient;
  readonly storage: MemoryStorage;
  /** The daemon's sentence for a refusal, or a generic one. */
  readonly errorText: (res: FilesHttpResult) => string;
  readonly reachError: () => string;
  /** The daemon answered with the list of bookmarks. */
  readonly onBookmarks?: (list: readonly FilesPanelBookmark[]) => void;
  readonly now?: () => number;
  /** The window is the active topic's directory and nothing above or beside it: never pinned, empty without one. */
  readonly projectOnly?: boolean;
}

export interface NavigateOptions {
  /** This move IS following the topic: the window stays (or goes back to) following. */
  readonly follow?: boolean;
  /** The person picked another machine: the window pins. */
  readonly pin?: boolean;
  /** Going `..`: the directory left keeps its place as an expanded child. */
  readonly expand?: string;
}

export type NavigateOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly isFile?: boolean; readonly superseded?: boolean };

interface Snapshot {
  readonly host: string;
  readonly dir: string;
  readonly root: string;
  readonly parent: string | undefined;
  readonly mode: FilesMode;
}

interface TopicCwd {
  readonly host: string;
  readonly path: string;
  /** The topic's `dir.path` this was resolved from: a `/cd` makes it stale. */
  readonly from: string;
}

const CACHE_LIMIT = 300;
export const COMPLETION_TTL_MS = 5000;

function cacheKey(host: string, dir: string): string {
  return `${host}\0${normalizePathSlashes(dir)}`;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function toListing(host: string, body: Record<string, unknown>, asked: string): FilesDirListing {
  const path = str(body.path) || asked;
  const parent = str(body.parent);
  return {
    host,
    path,
    root: str(body.root) || path,
    ...(parent ? { parent } : {}),
    entries: Array.isArray(body.entries) ? (body.entries as FilesPanelEntry[]) : [],
  };
}

/** For a typed path, the directory whose listing completes it, or '' when it cannot be listed. */
export function completionParent(typed: string): string {
  const t = typed.trim();
  if (!t) return '';
  if (t === '~') return '~';
  if (/[\\/]$/.test(t)) return t;
  if (!/[\\/]/.test(t)) return '';
  return dirOf(t);
}

/**
 * Where the file window is: a machine and a directory, decoupled from the topic. It follows the
 * active topic's working directory until the person goes somewhere that is not inside it, or picks
 * another machine; then it is pinned until they unpin. Listings are cached by machine + directory
 * and outlive topic and machine switches. Reach is the daemon's: what it refuses becomes a notice
 * and the window stays where it was.
 */
export class FilesLocationStore implements Disposable {
  private readonly _onDidChange = new Emitter<void>();
  readonly onDidChange: Event<void> = this._onDidChange.event;

  private readonly _memory: MachineMemory;
  private readonly _cache = new Map<string, FilesDirListing>();
  private readonly _topicCwds = new Map<string, TopicCwd>();
  private readonly _completions = new Map<string, { at: number; dirs: string[] }>();
  private _hosts: FilesPanelHost[] = [];
  private _maxUpload: number | undefined;
  private _bookmarks: FilesPanelBookmark[] = [];
  private _host = '';
  private _dir = '';
  private _root = '';
  private _parent: string | undefined;
  private _mode: FilesMode = 'follow';
  private _topic: TopicInfo | undefined;
  private _loading = false;
  private _topicLoadFailed = false;
  private _notice: FilesNotice | null = null;
  private _seq = 0;
  private _disposed = false;

  constructor(private readonly deps: FilesStoreDeps) {
    this._memory = new MachineMemory(deps.storage);
  }

  get host(): string {
    return this._host;
  }
  get dir(): string {
    return this._dir;
  }
  get root(): string {
    return this._root;
  }
  get parent(): string | undefined {
    return this._parent;
  }
  get mode(): FilesMode {
    return this._mode;
  }
  get loading(): boolean {
    return this._loading;
  }
  get topicLoadFailed(): boolean {
    return this._topicLoadFailed && this._mode === 'follow' && !this._dir && Boolean(this.topicCwd());
  }
  get notice(): FilesNotice | null {
    return this._notice;
  }
  get hosts(): readonly FilesPanelHost[] {
    return this._hosts;
  }
  get maxUpload(): number | undefined {
    return this._maxUpload;
  }
  get bookmarks(): readonly FilesPanelBookmark[] {
    return this._bookmarks;
  }
  get topic(): TopicInfo | undefined {
    return this._topic;
  }

  /** The active topic's machine and working directory, once known. */
  topicCwd(): { host: string; path: string } | undefined {
    const topic = this._topic;
    if (!topic?.dir?.path) return undefined;
    const known = this._topicCwds.get(topic.id);
    if (known && known.from === topic.dir.path) return { host: known.host, path: known.path };
    return { host: topic.dir.host || LOCAL_HOST, path: topic.dir.path };
  }

  listing(host: string, dir: string): FilesDirListing | undefined {
    return this._cache.get(cacheKey(host, dir));
  }

  expanded(host = this._host): ReadonlySet<string> {
    return new Set(this._memory.get(host).expanded ?? []);
  }

  recent(host = this._host): readonly string[] {
    return this._memory.get(host).recent ?? [];
  }

  hostInfo(host = this._host): FilesPanelHost | undefined {
    return this._hosts.find((h) => h.id === host);
  }

  isBookmarked(host: string, dir: string): boolean {
    return this._bookmarks.some((b) => b.host === host && samePath(b.path, dir));
  }

  setNotice(notice: FilesNotice | null): void {
    this._notice = notice;
    this._fire();
  }

  setExpanded(dir: string, on: boolean): void {
    if (!this._host) return;
    this._memory.setExpanded(this._host, dir, on);
  }

  async init(topic: TopicInfo | undefined): Promise<void> {
    this._topic = topic;
    const pin = this._memory.pin();
    const loads = Promise.all([this.loadHosts(), this.loadBookmarks()]);
    if (pin) {
      this._mode = 'pinned';
      const out = await this.navigate(pin.host, pin.dir, { pin: true });
      if (!out.ok && !out.superseded) {
        this._mode = 'follow';
        this._memory.setPin(undefined);
        await this.goToTopic();
      }
    } else {
      await this.goToTopic();
    }
    await loads;
  }

  async loadHosts(): Promise<void> {
    try {
      const res = await this.deps.http.get('hosts', {});
      if (this._disposed || !res.ok) return;
      this._hosts = Array.isArray(res.body.hosts) ? (res.body.hosts as FilesPanelHost[]) : [];
      this._maxUpload = typeof res.body.maxUpload === 'number' ? res.body.maxUpload : undefined;
      this._fire();
    } catch {
      // The machine list is a convenience; the window still works on the topic's machine.
    }
  }

  async loadBookmarks(): Promise<void> {
    try {
      const res = await this.deps.http.get('bookmarks', {});
      if (this._disposed || !res.ok) return;
      this._setBookmarks(res.body.bookmarks);
    } catch {
      // Same: bookmarks are optional.
    }
  }

  /** The active topic changed. Following, the window goes to its working directory. */
  setActiveTopic(topic: TopicInfo | undefined): void {
    const before = this.topicCwd();
    this._topic = topic;
    const after = this.topicCwd();
    if (this.deps.projectOnly && !(before && after && before.host === after.host && samePath(before.path, after.path))) {
      this._clearLocation();
    }
    if (this._mode !== 'follow' || !after) {
      if (!after) this._topicLoadFailed = false;
      this._fire();
      return;
    }
    if (before && after.host === before.host && samePath(after.path, before.path) && this._dir) {
      this._fire();
      return;
    }
    void this.goToTopic();
  }

  /** Follow the active topic: its machine and working directory. */
  async goToTopic(): Promise<NavigateOutcome> {
    const topic = this._topic;
    if (!topic?.dir?.path) return { ok: false };
    const known = this._topicCwds.get(topic.id);
    if (known && known.from === topic.dir.path) return this.navigate(known.host, known.path, { follow: true });
    const seq = ++this._seq;
    this._loading = true;
    this._topicLoadFailed = false;
    this._fire();
    const res = await this._list({ topic: topic.id }, '');
    if (this._disposed || seq !== this._seq) return { ok: false, superseded: true };
    if (!res || !res.ok) {
      this._loading = false;
      if (!this._dir) this._topicLoadFailed = true;
      return this._fail(res ? this.deps.errorText(res) : this.deps.reachError());
    }
    const host = str(res.body.host) || topic.dir.host || LOCAL_HOST;
    const cwd = str(res.body.path) || topic.dir.path;
    this._topicCwds.set(topic.id, { host, path: cwd, from: topic.dir.path });
    const listing = await this._byMachine(host, cwd, toListing(host, res.body, topic.dir.path));
    if (this._disposed || seq !== this._seq) return { ok: false, superseded: true };
    this._loading = false;
    this._apply(listing, { follow: true });
    this._notice = null;
    this._fire();
    return { ok: true };
  }

  /**
   * A listing by topic stops at that topic's own reach (no `parent` at its cwd); the window shows
   * the machine's, so the directory is listed again by machine for `parent` and `root`.
   */
  private async _byMachine(host: string, cwd: string, byTopic: FilesDirListing): Promise<FilesDirListing> {
    const res = await this._list({ host }, cwd);
    return res?.ok ? toListing(str(res.body.host) || host, res.body, cwd) : byTopic;
  }

  /** Go to a directory on a machine (absolute, or `~/…` for the machine to expand). */
  async navigate(host: string, path: string, opts: NavigateOptions = {}): Promise<NavigateOutcome> {
    const seq = ++this._seq;
    const before = this._snapshot();
    // A directory seen before shows at once; the answer below confirms it or puts the old one back.
    const cached = this._cache.get(cacheKey(host, path));
    if (cached) this._setLocation(cached, opts);
    else this._loading = true;
    this._fire();
    const res = await this._list({ host }, path);
    if (this._disposed || seq !== this._seq) return { ok: false, superseded: true };
    this._loading = false;
    if (!res || !res.ok) {
      this._restore(before);
      if (this.deps.projectOnly && !before.dir) this._topicLoadFailed = true;
      if (res?.body.isFile === true) {
        this._fire();
        return { ok: false, isFile: true };
      }
      return this._fail(res ? this.deps.errorText(res) : this.deps.reachError());
    }
    this._apply(toListing(str(res.body.host) || host, res.body, path), opts);
    this._notice = null;
    this._fire();
    return { ok: true };
  }

  /** `..`: the parent, while it is still in reach. */
  async up(): Promise<NavigateOutcome> {
    if (!this._parent || !this._host) return { ok: false };
    return this.navigate(this._host, this._parent, { expand: this._dir });
  }

  /** Another machine: where the window last was there, else its first root. Pins. */
  async switchHost(host: string): Promise<NavigateOutcome> {
    if (!host || host === this._host) return { ok: false };
    const last = this._memory.get(host).last;
    const first = this.hostInfo(host)?.roots[0]?.path;
    const target = last ?? first;
    if (!target) return this._fail(this.deps.reachError());
    const out = await this.navigate(host, target, { pin: true });
    if (!out.ok && !out.superseded && !out.isFile && last && first && !samePath(first, last)) {
      return this.navigate(host, first, { pin: true });
    }
    return out;
  }

  pin(): void {
    if (!this._host || !this._dir) return;
    this._mode = 'pinned';
    this._memory.setPin({ host: this._host, dir: this._dir });
    this._fire();
  }

  /** Back to following: the active topic's working directory. */
  async unpin(): Promise<NavigateOutcome> {
    this._mode = 'follow';
    this._memory.setPin(undefined);
    this._fire();
    return this.goToTopic();
  }

  /** A directory under the location, for the tree: listed and cached, the location unchanged. */
  async loadDir(dir: string, host = this._host): Promise<boolean> {
    if (!host) return false;
    const res = await this._list({ host }, dir);
    if (this._disposed) return false;
    if (!res || !res.ok) {
      this._notice = { text: res ? this.deps.errorText(res) : this.deps.reachError(), tone: 'err' };
      this._fire();
      return false;
    }
    this._put(toListing(str(res.body.host) || host, res.body, dir));
    this._fire();
    return true;
  }

  async refresh(): Promise<void> {
    const host = this._host;
    const dir = this._dir;
    void this.loadHosts();
    void this.loadBookmarks();
    if (!host || !dir) {
      await this.goToTopic();
      return;
    }
    const open = [...this.expanded(host)].filter((d) => isInsideDir(dir, d) && !samePath(d, dir));
    await this.navigate(host, dir, { follow: this._mode === 'follow' });
    await Promise.all(open.filter((d) => this.listing(host, d)).map((d) => this.loadDir(d, host)));
  }

  async toggleBookmark(host: string, path: string, kind?: 'file'): Promise<boolean> {
    const op = this.isBookmarked(host, path) ? 'remove' : 'add';
    try {
      await this.changeBookmark(op, { host, path, ...(kind ? { kind } : {}) });
      return true;
    } catch (err) {
      if (!this._disposed) this.setNotice({ text: err instanceof Error ? err.message : '', tone: 'err' });
      return false;
    }
  }

  /** One change to the list (`add` on a kept place gives it the name). Throws the reason it was refused. */
  async changeBookmark(op: 'add' | 'remove', b: FilesPanelBookmark): Promise<void> {
    const res = await this.deps.http.post('bookmarks', { op, ...b }).catch(() => {
      throw new Error(this.deps.reachError());
    });
    if (this._disposed) return;
    if (!res.ok) throw new Error(this.deps.errorText(res));
    this._setBookmarks(res.body.bookmarks);
  }

  /** The list as another view of it just learned it. */
  takeBookmarks(list: readonly FilesPanelBookmark[]): void {
    this._bookmarks = [...list];
    this._fire();
  }

  /** Something the window renamed: open folders stay open under their new path. */
  moved(host: string, from: string, to: string): void {
    for (const dir of this.expanded(host)) {
      if (!isInsideDir(from, dir)) continue;
      this._memory.setExpanded(host, dir, false);
      this._memory.setExpanded(host, to + dir.slice(from.length), true);
    }
    this._forget(host, from);
  }

  gone(host: string, path: string): void {
    this._memory.setExpanded(host, path, false);
    this._forget(host, path);
  }

  private _forget(host: string, path: string): void {
    const prefix = `${host}\0`;
    for (const key of [...this._cache.keys()]) {
      if (key.startsWith(prefix) && isInsideDir(path, key.slice(prefix.length))) this._cache.delete(key);
    }
  }

  /** Directories completing a typed path on a machine; a listing is reused for a few seconds. */
  async completions(host: string, typed: string): Promise<string[]> {
    const parent = completionParent(typed);
    if (!host || !parent) return [];
    const key = cacheKey(host, parent);
    const now = (this.deps.now ?? Date.now)();
    const hit = this._completions.get(key);
    if (hit && now - hit.at < COMPLETION_TTL_MS) return hit.dirs;
    const res = await this._list({ host }, parent);
    if (!res || !res.ok) return [];
    const sep = sepOf(parent === '~' ? '/' : parent);
    const entries = Array.isArray(res.body.entries) ? (res.body.entries as FilesPanelEntry[]) : [];
    const dirs = entries.filter((e) => e.dir).map((e) => `${joinPath(parent, e.name, sep)}${sep}`);
    this._completions.set(key, { at: now, dirs });
    return dirs;
  }

  dispose(): void {
    this._disposed = true;
    this._seq += 1;
    this._onDidChange.dispose();
  }

  private _insideTopicCwd(host: string, dir: string): boolean {
    const cwd = this.topicCwd();
    return Boolean(cwd && cwd.host === host && isInsideDir(cwd.path, dir));
  }

  private _clearLocation(): void {
    this._seq += 1;
    this._loading = false;
    this._host = '';
    this._dir = '';
    this._root = '';
    this._parent = undefined;
  }

  private _snapshot(): Snapshot {
    return { host: this._host, dir: this._dir, root: this._root, parent: this._parent, mode: this._mode };
  }

  private _restore(s: Snapshot): void {
    this._host = s.host;
    this._dir = s.dir;
    this._root = s.root;
    this._parent = s.parent;
    this._mode = s.mode;
  }

  /** Following holds only inside the active topic's working directory; anywhere else pins. */
  private _setLocation(listing: FilesDirListing, opts: NavigateOptions): void {
    this._host = listing.host;
    this._dir = listing.path;
    this._root = listing.root;
    this._parent = listing.parent;
    if (this.deps.projectOnly) {
      if (!listing.parent || !this._insideTopicCwd(listing.host, listing.parent)) this._parent = undefined;
      return;
    }
    if (opts.follow) this._mode = 'follow';
    else if (opts.pin || !this._insideTopicCwd(listing.host, listing.path)) this._mode = 'pinned';
  }

  /** A listing the daemon just answered becomes the location, and the machine remembers it. */
  private _apply(listing: FilesDirListing, opts: NavigateOptions): void {
    this._put(listing);
    this._setLocation(listing, opts);
    this._topicLoadFailed = false;
    if (opts.expand) this._memory.setExpanded(listing.host, opts.expand, true);
    this._memory.visit(listing.host, listing.path, !opts.follow);
    if (this._mode === 'pinned') this._memory.setPin({ host: listing.host, dir: listing.path });
  }

  private _put(listing: FilesDirListing): void {
    const key = cacheKey(listing.host, listing.path);
    this._cache.delete(key);
    this._cache.set(key, listing);
    if (this._cache.size > CACHE_LIMIT) {
      const oldest = this._cache.keys().next().value;
      if (oldest !== undefined) this._cache.delete(oldest);
    }
  }

  private async _list(sel: FilesSelector, path: string): Promise<FilesHttpResult | null> {
    try {
      return await this.deps.http.get('list', { ...selectorParams(sel), path });
    } catch {
      return null;
    }
  }

  private _fail(text: string): NavigateOutcome {
    this._loading = false;
    this._notice = { text, tone: 'err' };
    this._fire();
    return { ok: false };
  }

  private _setBookmarks(raw: unknown): void {
    this._bookmarks = Array.isArray(raw)
      ? (raw as FilesPanelBookmark[]).filter((b) => b && typeof b.host === 'string' && typeof b.path === 'string')
      : [];
    this.deps.onBookmarks?.(this._bookmarks);
    this._fire();
  }

  private _fire(): void {
    if (!this._disposed) this._onDidChange.fire();
  }
}
