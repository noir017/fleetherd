import type { FilesPanelHit } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { addDisposableListener, isEditableTarget } from '../../base/dom.js';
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
  renderEmptyState,
  renderNotice,
  type MenuController,
} from '../../components/index.js';
import { escapeAttrValue, renderIcon } from '../../components/shared.js';
import type { PluginContext } from '../../plugins/api.js';
import {
  buildFilesHeadActions,
  buildFilesMoreEntries,
  renderFilesMachine,
  type FilesHeadCallbacks,
  type FilesHeadModel,
} from './files-header.js';
import { buildLocationNodes, createFilesTree, unlistedExpanded, type FilesTree, type FilesViewModel } from './files-view.js';
import {
  ancestorDirs,
  baseName,
  copyToClipboard,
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
import { buildPlacesEntries, type PlaceTarget } from './places-menu.js';
import type { FileTabStore } from './tab-store.js';
import type {
  FeaturePanelComponent,
  FeaturePanelInitContext,
  FileEditorInput,
  FilesPluginDeps,
  RevealInTreeRequest,
} from './types.js';

export const TERMINAL_NEW_TAB_COMMAND = 'terminal.newTab';

interface SearchState {
  query: string;
  hits: readonly FilesPanelHit[] | null;
  truncated: boolean;
}

interface FilesToolDom {
  readonly element: HTMLElement;
  readonly headTop: HTMLElement;
  readonly machineHost: HTMLElement;
  /** Where the actions sit when the part has no title bar to take them. */
  readonly actsFallback: HTMLElement;
  readonly searchHost: HTMLElement;
  readonly noticeHost: HTMLElement;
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
  const hitsHost = el('fh-files-hits');
  hitsHost.hidden = true;
  const emptyHost = el('fh-files-tree-empty');
  const treeWrap = el('fh-files-tree-wrap');
  header.append(headTop, searchHost);
  element.append(header, noticeHost, hitsHost, treeWrap, emptyHost);
  return { element, headTop, machineHost, actsFallback, searchHost, noticeHost, hitsHost, emptyHost, treeWrap };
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
  private readonly _actions: ActionBarController;
  private _actionsHost: SidebarActionBarHost | null = null;
  private readonly _loadingDirs = new Set<string>();
  private _search: SearchState = { query: '', hits: null, truncated: false };
  private _searchedAt = '';
  private _creating: { dir: boolean; name: string } | null = null;
  private _selectedDir = '';
  private _revealed = '';
  private _phone = false;
  private _disposed = false;

  constructor(
    private readonly ctx: PluginContext,
    private readonly deps: FilesPluginDeps,
    private readonly tabStore?: FileTabStore,
  ) {
    this._doc = deps.doc ?? document;
    this._http = createFilesHttpClient(resolveFilesApi(deps));
    this.dom = createDom(this._doc);
    const t = (key: string, vars?: Record<string, unknown>): string => ctx.i18n.t(key, vars);
    this.store = this._subs.add(
      new FilesLocationStore({
        http: this._http,
        storage: ctx.storage,
        errorText: (res) => fileErrorMessage(ctx, res, res.body),
        reachError: () => t('common.reachDaemonError'),
        now: deps.now,
      }),
    );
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
    this._subs.add(this.store.onDidChange(() => this.paint()));
    this._bindKeys();
  }

  get enabled(): boolean {
    return isFilesFeatureEnabled(this.deps);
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
      const pending = this.tabStore?.consumePendingReveal();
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
    const dir = this.store.dir;
    if (!dir) return;
    const ok = await copyToClipboard(this.deps, dir);
    this.store.setNotice(
      ok
        ? { text: this.ctx.i18n.t('files.copiedPath', { path: dir }), tone: 'ok' }
        : { text: this.ctx.i18n.t('files.copyFailed'), tone: 'err' },
    );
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
    const other = target.host !== this.store.host;
    void this.store.navigate(target.host, target.path, other ? { pin: true } : {});
  }

  private _openTerminal(): void {
    const topic = this.ctx.topics.active();
    if (!topic || !this.store.host || !this.store.dir) return;
    const { host, dir } = this.store;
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
    const dir = this._selectedDir && isInsideDir(location, this._selectedDir) ? this._selectedDir : location;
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
    this._paintHits();
    this._paintTree();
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
      openMore: (anchor) => this._menu.open(anchor, buildFilesMoreEntries(model, cb)),
      newEntry: (dir) => {
        this._creating = { dir, name: '' };
        this.paint();
      },
      openTerminal: () => this._openTerminal(),
      refresh: () => void store.refresh(),
    };
    this.dom.headTop.hidden = !enabled;
    render(enabled ? renderFilesMachine(model, cb) : nothing, this.dom.machineHost);
    this._actions.update(enabled ? buildFilesHeadActions(model, cb) : []);
    this._actionsHost?.sync();
    this._pathBar.el.hidden = !enabled || !store.dir;
    if (enabled && store.dir) {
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

  private _renderCreate(t: (key: string) => string): TemplateResult {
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
        placeholder=${t('files.namePlaceholder')}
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
          (hit) => html`<button
            type="button"
            class="fh-files-hit-row"
            data-files-hit=${hit.path}
            title=${hit.path}
            @click=${() => {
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
      phone: this._phone,
      expanded: store.expanded(),
      ...(this._revealed ? { revealed: this._revealed } : {}),
      listing: (h, d) => store.listing(h, d),
    };
  }

  private _empty(title: string): void {
    this._tree.tree.setNodes([]);
    this.dom.treeWrap.hidden = true;
    this.dom.emptyHost.hidden = false;
    render(renderEmptyState({ title }), this.dom.emptyHost);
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
    if (nodes.length === 0) {
      this._empty(store.loading ? t('common.loading') : t('files.noLocation'));
      return;
    }
    this.dom.treeWrap.hidden = Boolean(this._search.hits);
    this._tree.tree.setNodes(nodes);
    this._tree.syncExpanded(this._phone ? new Set() : vm.expanded);
    const empty = nodes.length === 1 && !store.loading;
    this.dom.emptyHost.hidden = !empty || Boolean(this._search.hits);
    render(empty ? renderEmptyState({ title: t('files.emptyDir') }) : nothing, this.dom.emptyHost);
    for (const dir of unlistedExpanded(vm, nodes)) this._loadOnce(dir);
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._subs.dispose();
    for (const host of [this.dom.machineHost, this.dom.searchHost, this.dom.noticeHost, this.dom.hitsHost, this.dom.emptyHost]) {
      render(nothing, host);
    }
    this.dom.element.remove();
  }
}

export function createFilesToolPanel(
  ctx: PluginContext,
  deps: FilesPluginDeps,
  tabStore?: FileTabStore,
): FeaturePanelComponent {
  const tool = new FilesTool(ctx, deps, tabStore);
  const subs = new DisposableStore();
  return {
    element: tool.dom.element,
    init(_params: unknown, initCtx: FeaturePanelInitContext): void {
      if (tabStore) subs.add(tabStore.onReveal((req) => void tool.reveal(req)));
      subs.add(
        initCtx.api.onDidVisibilityChange((visible) => {
          if (visible) tool.paint();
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
