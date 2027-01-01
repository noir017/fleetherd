import type { FilesPanelHit } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { addDisposableListener, focusSafely, isEditableTarget } from '../../base/dom.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore } from '../../base/lifecycle.js';
import {
  createActionBar,
  createMenu,
  createSidebarActionBarHost,
  type ActionBarController,
  type SidebarActionBarHost,
  type SidebarActionBarVisibilityApi,
  openConfirmDialog,
  type EmptyStateOptions,
  renderEmptyState,
  renderNotice,
  type MenuController,
  type TreeNode,
} from '../../components/index.js';
import { escapeAttrValue, renderIcon } from '../../components/shared.js';
import type { PluginContext } from '../../plugins/api.js';
import { EntryActions, type EntryRef } from './entry-actions.js';
import { agentForDir, buildEntryMenu, type EntryAction, type EntryTargetKind } from './entry-menu.js';
import { announceBookmarks, FavoritesSection, onBookmarksAnnounced } from './favorites.js';
import {
  buildFilesHeadActions,
  buildFilesNewEntries,
  renderFilesMachine,
  type FilesHeadCallbacks,
  type FilesHeadModel,
} from './files-header.js';
import {
  buildLocationNodes,
  createFilesTree,
  findEntry,
  UP_NODE_ID,
  unlistedExpanded,
  type FilesTree,
  type FilesViewModel,
} from './files-view.js';
import {
  ancestorDirs,
  baseName,
  createFilesHttpClient,
  dirOf,
  fileErrorMessage,
  isAbsolutePath,
  isFilesFeatureEnabled,
  isInsideDir,
  isTerminalEnabled,
  isValidSegment,
  joinPath,
  LOCAL_HOST,
  resolveFilesApi,
  samePath,
  sepOf,
  type FilesHttpClient,
} from './helpers.js';
import { FilesLocationStore } from './location-store.js';
import { PathBar } from './path-bar.js';
import { buildPlacesEntries, hostLabel, type PlaceTarget } from './places-menu.js';
import { RowMenus, type RowMenu } from './row-menu.js';
import { noteUsage } from '../../services/usage-event.js';
import type { FileTabStore } from './tab-store.js';
import type {
  FeaturePanelComponent,
  FeaturePanelInitContext,
  FileEditorInput,
  FileTreeItemData,
  FilesPluginDeps,
  RevealInTreeRequest,
} from './types.js';
import { askSameName, pickFiles, Uploader, xhrUpload, type UploadSummary } from './upload.js';

export const TERMINAL_NEW_TAB_COMMAND = 'terminal.newTab';
const FAVORITES_FOLDED_KEY = 'favorites.folded';

interface SearchState {
  query: string;
  hits: readonly FilesPanelHit[] | null;
  truncated: boolean;
}

interface Creating {
  readonly dir: boolean;
  name: string;
  /** Where it goes, when a folder's menu asked for it; else the selected folder, else the location. */
  readonly parent?: string;
}

interface FilesToolDom {
  readonly element: HTMLElement;
  readonly headTop: HTMLElement;
  readonly machineHost: HTMLElement;
  /** Where the actions sit when the part has no title bar to take them. */
  readonly actsFallback: HTMLElement;
  readonly searchHost: HTMLElement;
  readonly noticeHost: HTMLElement;
  readonly uploadHost: HTMLElement;
  /** The rows and the empty area below them: where the menus are. */
  readonly body: HTMLElement;
  readonly hitsHost: HTMLElement;
  readonly emptyHost: HTMLElement;
  readonly treeWrap: HTMLElement;
}

function createDom(doc: Document): FilesToolDom {
  const el = (cls: string): HTMLDivElement => {
    const d = doc.createElement('div');
    d.className = cls;
    return d;
  };
  const element = el('fh-files-tool');
  const header = el('fh-files-header');
  const headTop = el('fh-files-head-top');
  const machineHost = el('fh-files-machine-host');
  const actsFallback = el('fh-files-head-fallback');
  headTop.append(machineHost, actsFallback);
  const searchHost = el('fh-files-search-host');
  const noticeHost = el('fh-files-notice');
  const uploadHost = el('fh-files-upload');
  const body = el('fh-files-body');
  const hitsHost = el('fh-files-hits');
  hitsHost.hidden = true;
  const emptyHost = el('fh-files-tree-empty');
  const treeWrap = el('fh-files-tree-wrap');
  header.append(headTop, searchHost);
  body.append(hitsHost, treeWrap, emptyHost);
  element.append(header, noticeHost, uploadHost, body);
  return { element, headTop, machineHost, actsFallback, searchHost, noticeHost, uploadHost, body, hitsHost, emptyHost, treeWrap };
}

/** The file window's side view: a location (machine + directory) and what is there. */
class FilesTool {
  readonly dom: FilesToolDom;
  readonly store: FilesLocationStore;
  private readonly _subs = new DisposableStore();
  private readonly _http: FilesHttpClient;
  private readonly _doc: Document;
  private readonly _pathBar: PathBar;
  private readonly _tree: FilesTree;
  private readonly _menu: MenuController;
  private readonly _entries: EntryActions;
  private readonly _favorites: FavoritesSection;
  private readonly _uploader: Uploader;
  private readonly _actions: ActionBarController;
  private _actionsHost: SidebarActionBarHost | null = null;
  private readonly _loadingDirs = new Set<string>();
  private _search: SearchState = { query: '', hits: null, truncated: false };
  private _searchedAt = '';
  private _creating: Creating | null = null;
  private _selectedDir = '';
  private _nodes: readonly TreeNode<FileTreeItemData>[] = [];
  private _revealed = '';
  private _phone = false;
  private _disposed = false;

  constructor(
    private readonly ctx: PluginContext,
    private readonly deps: FilesPluginDeps,
    private readonly tabStore?: FileTabStore,
    /** The topic's own project: its directory only, no machine, path, pin or favorites. */
    private readonly project = false,
  ) {
    this._doc = deps.doc ?? document;
    this._http = createFilesHttpClient(resolveFilesApi(deps));
    this.dom = createDom(this._doc);
    const t = (key: string, vars?: Record<string, unknown>): string => ctx.i18n.t(key, vars);
    this.store = this._subs.add(
      new FilesLocationStore({
        http: this._http,
        storage: project ? projectStorage(ctx.storage) : ctx.storage,
        projectOnly: project,
        errorText: (res) => fileErrorMessage(ctx, res, res.body),
        reachError: () => t('common.reachDaemonError'),
        onBookmarks: (list) => announceBookmarks(this._doc, list, this),
        now: deps.now,
      }),
    );
    this._subs.add(onBookmarksAnnounced(this._doc, this, (list) => this.store.takeBookmarks(list)));
    this._pathBar = this._subs.add(
      new PathBar(this._doc, {
        t,
        go: (path) => void this.store.navigate(this.store.host, path),
        submit: (typed) => this.jump(typed),
        complete: (typed) => this.store.completions(this.store.host, this._absolute(typed)),
        copy: () => void this._copyPath(),
        toggleBookmark: () => void this.store.toggleBookmark(this.store.host, this.store.dir),
      }),
    );
    this.dom.headTop.after(this._pathBar.el);
    this._tree = createFilesTree(this._doc, {
      t,
      phone: () => this._phone,
      onUp: () => void this.up(),
      onToggleDir: (path, open) => this._toggleDir(path, open),
      onActivateDir: (path) => this._activateDir(path),
      onOpenFile: (path) => this.openInEditor(path),
    });
    this._subs.add(this._tree.tree);
    this.dom.treeWrap.appendChild(this._tree.tree.el);
    this._menu = this._subs.add(
      createMenu({ doc: this._doc, win: this._doc.defaultView ?? undefined, overlays: deps.overlays, className: 'fh-files-menu' }),
    );
    this._actions = this._subs.add(
      createActionBar({ items: [], compact: true, ariaLabel: t('files.title'), className: 'fh-files-head-acts' }, this._doc),
    );
    this._entries = new EntryActions({
      ctx,
      deps,
      doc: this._doc,
      http: this._http,
      store: this.store,
      tabs: tabStore,
      openInEditor: (path, host) => this.openInEditor(path, host),
      reload: (host, dir) => this._reload(host, dir),
    });
    this._favorites = this._subs.add(this._createFavorites(t));
    this.dom.body.before(this._favorites.el);
    this._uploader = this._subs.add(this._createUploader(t));
    this._subs.add(
      new RowMenus({
        container: this.dom.body,
        rowSelector: '[data-tree-id],[data-files-hit]',
        moreSelector: '[data-files-more]',
        phone: () => this._phone,
        menuFor: (row) => this._menuFor(row),
        className: 'fh-files-menu',
        overlays: deps.overlays,
        doc: this._doc,
      }),
    );
    this._subs.add(this.store.onDidChange(() => this.paint()));
    this._bindKeys();
  }

  private _createFavorites(t: (key: string, vars?: Record<string, unknown>) => string): FavoritesSection {
    const { store, ctx } = this;
    return new FavoritesSection({
      t,
      titleKey: 'files.favTitle',
      emptyKey: () => (this._phone ? 'files.favEmptyTouch' : 'files.favEmpty'),
      fold: {
        get: () => ctx.storage.get<boolean>(FAVORITES_FOLDED_KEY) === true,
        set: (folded) => ctx.storage.set(FAVORITES_FOLDED_KEY, folded),
      },
      phone: () => this._phone,
      machineOf: (b) => (b.host === store.host ? undefined : hostLabel(store.hosts, b.host)),
      open: (b) => this._goPlace({ kind: b.kind ?? 'dir', host: b.host, path: b.path }),
      remove: (b) => void store.toggleBookmark(b.host, b.path),
      rename: ({ host, path }, name) => store.changeBookmark('add', { host, path, ...(name ? { name } : {}) }),
      overlays: this.deps.overlays,
      doc: this._doc,
    });
  }

  private _createUploader(t: (key: string, vars?: Record<string, unknown>) => string): Uploader {
    return new Uploader({
      http: this._http,
      send: this.deps.upload ?? xhrUpload,
      t,
      errorText: (res) => fileErrorMessage(this.ctx, res, res.body),
      limit: () => this.store.maxUpload,
      ask: (q) => askSameName(q, { t, overlays: this.deps.overlays, doc: this._doc }),
      onChange: () => this._paintUpload(),
      onEnd: (summary) => this._uploadEnded(summary),
    });
  }

  get enabled(): boolean {
    return isFilesFeatureEnabled(this.deps);
  }

  /** Another device may have changed them since the view was last looked at. */
  refreshBookmarks(): void {
    if (this.enabled && this.store.host) void this.store.loadBookmarks();
  }

  start(): void {
    this._subs.add(this.ctx.events.on('topic.active', ({ topic }) => this.store.setActiveTopic(topic)));
    // A `/cd` changes the active topic's directory without changing the active topic.
    this._subs.add(
      this.ctx.events.on('topic.list', ({ topics }) => {
        const id = this.store.topic?.id;
        const fresh = id ? topics.find((t) => t.id === id) : undefined;
        if (fresh && fresh.dir?.path !== this.store.topic?.dir?.path) this.store.setActiveTopic(fresh);
      }),
    );
    const win = this._doc.defaultView;
    if (win) {
      this._subs.add(
        addDisposableListener(win, 'resize', () => {
          if (this._isPhone() !== this._phone) this.paint();
        }),
      );
    }
    this.paint();
    if (!this.enabled) return;
    void this.store.init(this.ctx.topics.active()).then(() => {
      const pending = this.project ? undefined : this.tabStore?.consumePendingReveal();
      if (pending && !this._disposed) void this.reveal(pending);
    });
  }

  /** Like the other side views, the actions go to the part's title bar while the view is shown there. */
  hostActions(api: SidebarActionBarVisibilityApi): void {
    this._actionsHost?.dispose();
    this._actionsHost = this._subs.add(
      createSidebarActionBarHost({
        viewEl: this.dom.element,
        actionBarEl: this._actions.el,
        fallbackHost: this.dom.actsFallback,
        api,
      }),
    );
  }

  private _isPhone(): boolean {
    if (this.deps.narrow) return this.deps.narrow();
    return Boolean(this.dom.element.closest('[data-wb-mode="mobile"]'));
  }

  private _absolute(typed: string): string {
    if (!typed || isAbsolutePath(typed) || typed.startsWith('~') || !this.store.dir) return typed;
    return joinPath(this.store.dir, typed, sepOf(this.store.dir));
  }

  /** The path bar's Enter: a directory becomes the location, a file opens and its folder does. */
  async jump(typed: string): Promise<boolean> {
    const host = this.store.host;
    if (!host) return false;
    const target = this._absolute(typed);
    const out = await this.store.navigate(host, target);
    if (out.ok) return true;
    if (!out.isFile) return false;
    const dir = dirOf(target);
    if (dir) await this.store.navigate(host, dir);
    this.openInEditor(target, host);
    return true;
  }

  async up(): Promise<void> {
    if (!this.store.parent) return;
    await this.store.up();
  }

  openInEditor(path: string, host = this.store.host): void {
    if (!host || !this.enabled) return;
    const input: FileEditorInput = { host, path, name: baseName(path) };
    if (this.tabStore) this.tabStore.openOrFocus(input, (next) => this.ctx.editors.open('file', next));
    else this.ctx.editors.open('file', input);
  }

  private _toggleDir(path: string, open: boolean): void {
    this.store.setExpanded(path, open);
    if (open) {
      this._selectedDir = path;
      if (!this.store.listing(this.store.host, path)) this._loadOnce(path);
    }
  }

  private _activateDir(path: string): void {
    if (this._phone) {
      void this.store.navigate(this.store.host, path);
      return;
    }
    this._selectedDir = path;
  }

  private _loadOnce(path: string): void {
    const key = `${this.store.host}\0${path}`;
    if (this._loadingDirs.has(key)) return;
    this._loadingDirs.add(key);
    void this.store.loadDir(path).finally(() => this._loadingDirs.delete(key));
  }

  async reveal(req: RevealInTreeRequest): Promise<boolean> {
    if (this._disposed || !this.enabled || !req.host || !req.path) return false;
    this._search = { query: '', hits: null, truncated: false };
    if (req.enter) {
      this.tabStore?.clearPendingReveal(req);
      const other = req.host !== this.store.host;
      return (await this.store.navigate(req.host, req.path, other ? { pin: true } : {})).ok;
    }
    const dir = dirOf(req.path);
    const store = this.store;
    if (!(await this._locateFor(req, dir))) return false;
    for (const anc of ancestorDirs(store.dir, req.path, sepOf(store.dir))) {
      store.setExpanded(anc, true);
      if (!store.listing(store.host, anc)) await store.loadDir(anc);
      if (this._disposed) return false;
    }
    this._revealed = req.path;
    this._selectedDir = dir;
    this.paint();
    this._tree.tree.setSelected(req.path);
    const row = this._tree.tree.el.querySelector<HTMLElement>(`[data-tree-id="${escapeAttrValue(req.path)}"]`);
    if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    this.tabStore?.clearPendingReveal(req);
    return row !== null;
  }

  /** Moves the location to the file's folder when the file is not under it (or, on a phone, not in it). */
  private async _locateFor(req: RevealInTreeRequest, dir: string): Promise<boolean> {
    const store = this.store;
    const outside = store.host !== req.host || !isInsideDir(store.dir, req.path) || samePath(store.dir, req.path);
    if (!dir || !(outside || (this._phone && !samePath(store.dir, dir)))) return true;
    const out = await store.navigate(req.host, dir);
    return out.ok && !this._disposed;
  }

  private async _copyPath(): Promise<void> {
    if (this.store.dir) await this._entries.copyPath(this.store.dir);
  }

  private _togglePin(): void {
    if (this.store.mode === 'pinned') void this.store.unpin();
    else this.store.pin();
  }

  private _openPlaces(anchor: HTMLElement): void {
    const store = this.store;
    const cwd = store.topicCwd();
    const topic = store.topic;
    const entries = buildPlacesEntries(
      {
        host: store.host,
        hosts: store.hosts,
        ...(topic && cwd ? { topic: { title: topic.title, host: cwd.host, path: cwd.path } } : {}),
        bookmarks: store.bookmarks,
        recent: store.recent().filter((d) => !samePath(d, store.dir)),
      },
      (key, vars) => this.ctx.i18n.t(key, vars),
      (target) => this._goPlace(target),
    );
    this._menu.open(anchor, entries);
  }

  private _goPlace(target: PlaceTarget): void {
    if (target.kind === 'topic') {
      void this.store.unpin();
      return;
    }
    if (target.kind === 'file') {
      this.openInEditor(target.path, target.host);
      return;
    }
    const other = target.host !== this.store.host;
    void this.store.navigate(target.host, target.path, other ? { pin: true } : {});
  }

  private _openTerminal(host = this.store.host, dir = this.store.dir): void {
    const topic = this.ctx.topics.active();
    if (!topic || !host || !dir) return;
    const name = baseName(dir) || dir;
    // The wrapper behind ttyd gets them as $2 and $3; the daemon never learns what it does with them.
    void this.ctx.commands
      .execute(TERMINAL_NEW_TAB_COMMAND, {
        topicId: topic.id,
        args: [host, dir],
        title: host === LOCAL_HOST ? name : `${name} · ${host}`,
      })
      .catch(() => undefined);
  }

  /** What a new topic in `dir` would start with; null when none can (or the page cannot open one). */
  private _topicAgent(host: string, dir: string): { readonly agent?: string } | null {
    const { openTopicAt, topicAgents } = this.deps;
    if (!openTopicAt || !topicAgents) return null;
    const roots = (this.store.hostInfo(host)?.roots ?? []).filter((r) => r.kind === 'agent').map((r) => r.path);
    return agentForDir(topicAgents(), host, dir, roots);
  }

  private _isRoot(host: string, path: string): boolean {
    const roots = this.store.hostInfo(host)?.roots ?? [];
    return samePath(path, this.store.root) || roots.some((r) => samePath(r.path, path));
  }

  /** A row's entry; the location itself for `..` and the empty area. */
  private _entryAt(row: HTMLElement | null): (EntryRef & { readonly kind: EntryTargetKind }) | null {
    const { host, dir } = this.store;
    if (!host || !dir) return null;
    const hit = row?.dataset.filesHit;
    if (hit !== undefined) {
      const found = this._search.hits?.find((h) => h.path === hit);
      return found ? { kind: found.dir ? 'dir' : 'file', host, path: hit, name: baseName(hit), dir: found.dir } : null;
    }
    const id = row?.dataset.treeId;
    if (id !== undefined && id !== UP_NODE_ID) {
      const d = findEntry(this._nodes, id);
      return d ? { kind: d.dir ? 'dir' : 'file', host, path: d.path, name: d.name, dir: d.dir } : null;
    }
    if (this._search.hits) return null;
    return { kind: 'blank', host, path: dir, name: baseName(dir) || dir, dir: true };
  }

  private _menuFor(row: HTMLElement | null): RowMenu | null {
    const e = this.enabled ? this._entryAt(row) : null;
    if (!e) return null;
    const topic = Boolean(this.ctx.topics.active());
    const entries = buildEntryMenu(
      e.kind,
      {
        isRoot: this._isRoot(e.host, e.path),
        bookmarked: this.store.isBookmarked(e.host, e.path),
        canTerminal: topic && isTerminalEnabled(this.deps),
        canNewTopic: e.dir && this._topicAgent(e.host, e.path) !== null,
        canInsert: topic,
      },
      (key, vars) => this.ctx.i18n.t(key, vars),
      (action) => this._run(action, e),
    );
    return { title: e.name, subtitle: e.path, entries };
  }

  private _run(action: EntryAction, e: EntryRef): void {
    const does: Record<EntryAction, () => unknown> = {
      open: () => (e.dir ? this.store.navigate(e.host, e.path) : this.openInEditor(e.path, e.host)),
      download: () => this._entries.download(e),
      bookmark: () => this.store.toggleBookmark(e.host, e.path, e.dir ? undefined : 'file'),
      'new-topic': () => {
        const at = this._topicAgent(e.host, e.path);
        if (at) this.deps.openTopicAt?.({ ...at, cwd: e.path });
      },
      terminal: () => this._openTerminal(e.host, e.path),
      'new-file': () => this._startCreate(false, e.path),
      'new-dir': () => this._startCreate(true, e.path),
      upload: () => {
        const add = (files: readonly File[]): void => this._uploader.add(e.host, e.path, files);
        if (this.deps.pickFiles) this.deps.pickFiles(add);
        else pickFiles(this._doc, add);
      },
      'insert-path': () => this._entries.insertPath(e),
      'copy-path': () => this._entries.copyPath(e.path),
      rename: () => this._entries.rename(e),
      delete: () => this._entries.remove(e),
      refresh: () => this.store.refresh(),
    };
    void does[action]();
  }

  /** The name field, for something new in `parent`. A phone lists one folder at a time, so it goes there first. */
  private async _startCreate(dir: boolean, parent?: string): Promise<void> {
    if (parent && this._phone && !samePath(parent, this.store.dir)) {
      if (!(await this.store.navigate(this.store.host, parent)).ok) return;
    }
    this._creating = { dir, name: '', ...(parent ? { parent } : {}) };
    this.paint();
    focusSafely(this.dom.searchHost.querySelector<HTMLElement>('.fh-files-create-input'));
  }

  /** A folder's contents changed: list it again, and the search over it. */
  private async _reload(host: string, dir: string): Promise<void> {
    void this.store.loadBookmarks();
    const again = this._search.hits !== null;
    if (this.store.listing(host, dir)) await this.store.loadDir(dir, host);
    if (again && !this._disposed) await this.runSearch();
  }

  private _uploadEnded(s: UploadSummary): void {
    const t = (key: string, vars?: Record<string, unknown>): string => this.ctx.i18n.t(key, vars);
    const lines: string[] = [];
    if (s.done > 0) {
      lines.push(t(s.done === 1 ? 'files.uploadedOne' : 'files.uploadedMany', { count: s.done, dir: baseName(s.dir) || s.dir }));
    }
    if (s.failed.length > 0) {
      const list = s.failed.map((f) => t('files.uploadFailedItem', f)).join(t('files.uploadFailedSep'));
      lines.push(t('files.uploadFailed', { list }));
    }
    if (lines.length > 0) this.store.setNotice({ text: lines.join(t('files.uploadSentenceSep')), tone: s.failed.length > 0 ? 'err' : 'ok' });
    if (s.done > 0) void this._reload(s.host, s.dir);
  }

  async runSearch(): Promise<void> {
    const q = this._search.query.trim();
    const { host, dir } = this.store;
    if (!q || !host || !dir) {
      this._search = { ...this._search, hits: null };
      this.paint();
      return;
    }
    try {
      const res = await this._http.get('search', { host, q, under: dir });
      if (this._disposed) return;
      if (!res.ok) {
        this.store.setNotice({ text: fileErrorMessage(this.ctx, res, res.body), tone: 'err' });
        return;
      }
      const hits = Array.isArray(res.body.hits) ? (res.body.hits as FilesPanelHit[]) : [];
      noteUsage({ kind: 'search', name: 'files', n: hits.length });
      this._search = { ...this._search, hits, truncated: Boolean(res.body.truncated) };
      this.paint();
    } catch {
      if (!this._disposed) this.store.setNotice({ text: this.ctx.i18n.t('common.reachDaemonError'), tone: 'err' });
    }
  }

  async submitCreate(): Promise<void> {
    const creating = this._creating;
    const { host, dir: location } = this.store;
    if (!creating || !host || !location) return;
    const t = (key: string, vars?: Record<string, unknown>): string => this.ctx.i18n.t(key, vars);
    const name = creating.name.trim();
    if (!isValidSegment(name)) {
      this.store.setNotice({ text: t('files.invalidSegment'), tone: 'err' });
      return;
    }
    const selected = creating.parent ?? this._selectedDir;
    const dir = selected && isInsideDir(location, selected) ? selected : location;
    const abs = joinPath(dir, name, sepOf(dir));
    const confirmed = await openConfirmDialog({
      title: creating.dir ? t('files.newFolder') : t('files.newFile'),
      body: t(creating.dir ? 'files.confirmCreateFolder' : 'files.confirmCreateFile', { path: name }),
      overlays: this.deps.overlays,
      doc: this._doc,
    });
    if (!confirmed || this._disposed) return;
    try {
      const res = await this._http.post('create', { host, path: abs, dir: creating.dir });
      if (this._disposed) return;
      if (!res.ok) {
        this.store.setNotice({ text: fileErrorMessage(this.ctx, res, res.body), tone: 'err' });
        return;
      }
      this._creating = null;
      if (!samePath(dir, location)) this.store.setExpanded(dir, true);
      await this.store.loadDir(dir, host);
      if (!creating.dir) this.openInEditor(abs, host);
      this.paint();
    } catch {
      if (!this._disposed) this.store.setNotice({ text: t('common.reachDaemonError'), tone: 'err' });
    }
  }

  private _bindKeys(): void {
    this._subs.add(
      addDisposableListener(this.dom.element, 'keydown', (ev: KeyboardEvent) => {
        if (ev.isComposing) return;
        const ctrl = ev.ctrlKey || ev.metaKey;
        if (ev.altKey && ev.key === 'ArrowUp') {
          ev.preventDefault();
          void this.up();
        } else if (ctrl && (ev.key === 'l' || ev.key === 'L') && !ev.altKey && !ev.shiftKey) {
          ev.preventDefault();
          if (!this._pathBar.editing) this._pathBar.edit();
        } else if (ev.key === 'Backspace' && !ctrl && !ev.altKey) {
          const target = ev.target as Node | null;
          if (target && this._tree.tree.el.contains(target) && !isEditableTarget(target)) {
            ev.preventDefault();
            void this.up();
          }
        }
      }),
    );
  }

  paint(): void {
    if (this._disposed) return;
    // Search is scoped to the location: hits from somewhere else are not shown here.
    const where = `${this.store.host}\0${this.store.dir}`;
    if (where !== this._searchedAt) {
      this._searchedAt = where;
      this._search = { query: '', hits: null, truncated: false };
    }
    this._phone = this._isPhone();
    this.dom.element.classList.toggle('is-phone', this._phone);
    this._paintHead();
    render(
      this.store.notice
        ? renderNotice({
            tone: this.store.notice.tone,
            message: this.store.notice.text,
            dismissible: true,
            onDismiss: () => this.store.setNotice(null),
          })
        : nothing,
      this.dom.noticeHost,
    );
    const favorites = this.enabled && !this.project;
    this._favorites.el.hidden = !favorites;
    if (favorites) this._favorites.update(this.store.bookmarks);
    this._paintHits();
    this._paintTree();
  }

  private _paintUpload(): void {
    const p = this._uploader.progress;
    const t = (key: string, vars?: Record<string, unknown>): string => this.ctx.i18n.t(key, vars);
    render(
      p
        ? html`<div class="fh-files-upload-row" role="status">
            <span class="fh-files-upload-name">${t(p.count > 1 ? 'files.uploadingOf' : 'files.uploading', { name: p.name, index: p.index, count: p.count })}</span>
            <button
              type="button"
              class="fh-btn fh-btn--ghost fh-btn--icon"
              data-files-upload-cancel
              title=${t('files.uploadCancel')}
              aria-label=${t('files.uploadCancel')}
              @click=${() => this._uploader.cancel()}
            >${renderIcon(icon('cross'), 'fh-icon')}</button>
          </div>
          <progress max=${p.size || 1} .value=${p.size ? Math.min(p.loaded, p.size) : 0}></progress>`
        : nothing,
      this.dom.uploadHost,
    );
  }

  private _paintHead(): void {
    const store = this.store;
    const t = (key: string, vars?: Record<string, unknown>): string => this.ctx.i18n.t(key, vars);
    const enabled = this.enabled;
    const model: FilesHeadModel = {
      host: store.host,
      dir: store.dir,
      hosts: store.hosts,
      mode: store.mode,
      loading: store.loading,
      canTerminal: Boolean(this.ctx.topics.active()) && isTerminalEnabled(this.deps),
    };
    const cb: FilesHeadCallbacks = {
      t,
      switchHost: (h) => void store.switchHost(h),
      togglePin: () => this._togglePin(),
      openPlaces: (anchor) => this._openPlaces(anchor),
      openNew: (anchor) => this._menu.open(anchor, buildFilesNewEntries(model, cb)),
      newEntry: (dir) => void this._startCreate(dir),
      openTerminal: () => this._openTerminal(),
      refresh: () => void store.refresh(),
    };
    this.dom.headTop.hidden = !enabled;
    render(!enabled ? nothing : this.project ? this._renderProject() : renderFilesMachine(model, cb), this.dom.machineHost);
    this._actions.update(enabled ? buildFilesHeadActions(model, cb) : []);
    this._actionsHost?.sync();
    const pathBar = enabled && Boolean(store.dir) && !this.project;
    this._pathBar.el.hidden = !pathBar;
    if (pathBar) {
      this._pathBar.update({
        host: store.host,
        dir: store.dir,
        root: store.root,
        hostRoots: (store.hostInfo()?.roots ?? []).map((r) => r.path),
        bookmarked: store.isBookmarked(store.host, store.dir),
        phone: this._phone,
      });
    }
    render(enabled ? this._renderSearch(t) : nothing, this.dom.searchHost);
  }

  /** Where in the project the view is: its folder, and on a phone the one gone into. */
  private _renderProject(): TemplateResult | typeof nothing {
    const cwd = this.store.topicCwd()?.path;
    const dir = this.store.dir;
    if (!cwd || !dir) return nothing;
    const rel = dir.slice(cwd.length).replace(/^[\\/]+/, '');
    return html`<span class="fh-files-project" title=${dir}>${baseName(cwd) || cwd}${rel ? `${sepOf(dir)}${rel}` : ''}</span>`;
  }

  private _renderSearch(t: (key: string, vars?: Record<string, unknown>) => string): TemplateResult {
    const s = this._search;
    const where = this.store.dir ? baseName(this.store.dir) || this.store.dir : '';
    return html`<div class="fh-files-search">
        ${renderIcon(icon('search'), 'fh-files-search-icon')}
        <input
          type="search"
          class="fh-input fh-files-search-input"
          placeholder=${where ? t('files.searchHere', { name: where }) : t('files.searchPlaceholder')}
          ?disabled=${!this.store.dir}
          .value=${s.query}
          @input=${(ev: Event) => {
            const query = (ev.target as HTMLInputElement).value;
            this._search = query.trim() ? { ...s, query } : { query, hits: null, truncated: false };
            if (!query.trim()) this.paint();
          }}
          @keydown=${(ev: KeyboardEvent) => {
            if (ev.key === 'Enter' && !ev.isComposing) {
              ev.preventDefault();
              void this.runSearch();
            }
          }}
        />
      </div>
      ${this._creating ? this._renderCreate(t) : nothing}`;
  }

  private _renderCreate(t: (key: string, vars?: Record<string, unknown>) => string): TemplateResult {
    const creating = this._creating!;
    const close = (): void => {
      this._creating = null;
      this.paint();
    };
    return html`<div class="fh-files-create-row">
      <input
        type="text"
        class="fh-input fh-files-create-input"
        aria-label=${t('files.nameAria')}
        placeholder=${creating.parent && !samePath(creating.parent, this.store.dir)
          ? t('files.nameInDir', { dir: baseName(creating.parent) })
          : t('files.namePlaceholder')}
        .value=${creating.name}
        @input=${(ev: Event) => {
          creating.name = (ev.target as HTMLInputElement).value;
        }}
        @keydown=${(ev: KeyboardEvent) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            void this.submitCreate();
          } else if (ev.key === 'Escape') close();
        }}
      />
      <button type="button" class="fh-btn fh-btn--primary" data-files-create-go @click=${() => void this.submitCreate()}>
        ${t('common.done')}
      </button>
      <button type="button" class="fh-btn fh-btn--ghost" @click=${close}>${t('common.cancel')}</button>
    </div>`;
  }

  private _paintHits(): void {
    const { hitsHost } = this.dom;
    const hits = this._search.hits;
    if (!hits) {
      hitsHost.hidden = true;
      render(nothing, hitsHost);
      return;
    }
    const t = (key: string, vars?: Record<string, unknown>): string => this.ctx.i18n.t(key, vars);
    hitsHost.hidden = false;
    const heading =
      hits.length === 0
        ? t('files.noMatches')
        : this._search.truncated
          ? t('files.firstMatches', { count: hits.length })
          : t('files.matchesCount', { count: hits.length });
    const host = this.store.host;
    render(
      html`<div class="fh-files-hits-head">${heading}</div>
        ${hits.map(
          (hit, i) => html`<button
            type="button"
            class="fh-files-hit-row"
            data-files-hit=${hit.path}
            title=${hit.path}
            @click=${() => {
              noteUsage({ kind: 'pick', name: 'files', n: i + 1 });
              if (hit.dir) void this.store.navigate(host, hit.path);
              else this.openInEditor(hit.path, host);
            }}
          >
            ${renderIcon(hit.dir ? icon('folder') : icon('note'), 'fh-icon')}
            <span>${hit.rel || hit.path}</span>
          </button>`,
        )}`,
      hitsHost,
    );
  }

  private _viewModel(): FilesViewModel {
    const store = this.store;
    return {
      host: store.host,
      dir: store.dir,
      ...(store.parent ? { parent: store.parent } : {}),
      ...(this.project ? { topIsTop: true } : {}),
      phone: this._phone,
      expanded: store.expanded(),
      ...(this._revealed ? { revealed: this._revealed } : {}),
      listing: (h, d) => store.listing(h, d),
    };
  }

  private _empty(opts: string | EmptyStateOptions): void {
    this._tree.tree.setNodes([]);
    this.dom.treeWrap.hidden = true;
    this.dom.emptyHost.hidden = false;
    render(renderEmptyState(typeof opts === 'string' ? { title: opts } : opts), this.dom.emptyHost);
  }

  private _paintTree(): void {
    const t = (key: string): string => this.ctx.i18n.t(key);
    const store = this.store;
    if (!this.enabled) {
      this._empty(t('files.notEnabled'));
      return;
    }
    const vm = this._viewModel();
    const nodes = buildLocationNodes(vm);
    this._nodes = nodes;
    const listed = Boolean(store.dir && store.listing(store.host, store.dir));
    if (!listed) {
      if (store.loading) {
        this._empty(t('common.loading'));
      } else if (store.topicLoadFailed) {
        this._empty({
          title: t('files.loadFailed'),
          action: { label: t('common.refresh'), onClick: () => void store.refresh() },
        });
      } else {
        this._empty(t(this.project ? 'files.noProject' : 'files.noLocation'));
      }
      return;
    }
    this.dom.treeWrap.hidden = Boolean(this._search.hits);
    this._tree.tree.setNodes(nodes);
    this._tree.syncExpanded(this._phone ? new Set() : vm.expanded);
    const empty = nodes.every((n) => n.id === UP_NODE_ID) && !store.loading;
    this.dom.emptyHost.hidden = !empty || Boolean(this._search.hits);
    render(empty ? renderEmptyState({ title: t('files.emptyDir') }) : nothing, this.dom.emptyHost);
    for (const dir of unlistedExpanded(vm, nodes)) this._loadOnce(dir);
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._subs.dispose();
    const { machineHost, searchHost, noticeHost, uploadHost, hitsHost, emptyHost } = this.dom;
    for (const host of [machineHost, searchHost, noticeHost, uploadHost, hitsHost, emptyHost]) render(nothing, host);
    this.dom.element.remove();
  }
}

/** The project view's own memory: which folders are open there says nothing about the file window. */
function projectStorage(storage: PluginContext['storage']): Pick<PluginContext['storage'], 'get' | 'set'> {
  return { get: (k) => storage.get(`project.${k}`), set: (k, v) => storage.set(`project.${k}`, v) };
}

export function createFilesToolPanel(
  ctx: PluginContext,
  deps: FilesPluginDeps,
  tabStore?: FileTabStore,
  project = false,
): FeaturePanelComponent {
  const tool = new FilesTool(ctx, deps, tabStore, project);
  const subs = new DisposableStore();
  return {
    element: tool.dom.element,
    init(_params: unknown, initCtx: FeaturePanelInitContext): void {
      if (tabStore && !project) subs.add(tabStore.onReveal((req) => void tool.reveal(req)));
      subs.add(
        initCtx.api.onDidVisibilityChange((visible) => {
          if (!visible) return;
          tool.paint();
          tool.refreshBookmarks();
        }),
      );
      tool.hostActions(initCtx.api);
      tool.start();
    },
    focus(): void {
      tool.dom.element.focus?.();
    },
    dispose(): void {
      subs.dispose();
      tool.dispose();
    },
  };
}
