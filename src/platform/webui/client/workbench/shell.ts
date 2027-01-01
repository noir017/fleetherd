import { addDisposableListener, observeResize } from '../base/dom.js';
import { Emitter, type Event } from '../base/event.js';
import { type Disposable, DisposableStore, toDisposable } from '../base/lifecycle.js';
import { createMenu, type MenuController } from '../components/menu/index.js';
import type {
  ContributionTitle,
  EditorContribution,
  OpenEditorOptions,
  TopicToolContribution,
  ViewContribution,
} from '../plugins/api.js';
import { type ContributionRegistry, titleText } from '../plugins/registry.js';
import type { CommandRegistry } from '../services/commands.js';
import type { KeybindingService } from '../services/keybindings.js';
import type { OverlayManager } from '../services/overlays.js';
import { memoryStorageBackend, StorageService } from '../services/storage.js';
import type { Direction, DockEngine, LayoutState, PanelPosition, PanelRef, PartId } from './contracts.js';
import { DynamicDockEngine, extractTopicId, MAIN_GROUP_ID } from './dock/engine.js';
import {
  buildMoveViewMenuItems,
  cornerGroupId,
  registerLayoutCommands,
} from './dock/layout-commands.js';
import {
  LAYOUT_STORAGE_KEY as SERIALIZE_LAYOUT_KEY,
  loadSavedLayout,
  resetSavedLayout,
  saveLayout as writeSavedLayout,
} from './dock/serialize.js';
import { SplitView } from './dock/splitview.js';
import { ActivityBarPart, type ActivityBarItem } from './parts/activity-bar.js';
import { PanelPart } from './parts/panel-part.js';
import { SecondaryPart } from './parts/secondary-part.js';
import { SidebarPart } from './parts/sidebar-part.js';
import { StatusBarPart, type StatusBarItem } from './parts/status-bar.js';
import { getLocale, t as tr } from '../i18n/index.js';
import { MobileDrawerController } from './mobile-drawer.js';
import {
  createMobileMorePanel,
  MobileTabBar,
  type MobileMorePanelController,
  type MobileMoreState,
  type MobileNavTab,
} from './mobile-tabbar.js';

export const LAYOUT_STORAGE_KEY = SERIALIZE_LAYOUT_KEY;
export const SPLIT_STORAGE_KEY = 'aa_split_sizes';

export const DESKTOP_BREAKPOINT = 1024;
export const MOBILE_BREAKPOINT = 640;
export const MIN_EDITOR_WIDTH = 640;
// The primary side bar's default width: a 1280px window with both activity bars still fits
// 52 + 264 + 640 + 264 + 52 with the topic list kept open.
export const SECONDARY_MIN_WIDTH = 264;
/** What a drag, or a window too narrow for MIN_EDITOR_WIDTH, still leaves the editor. */
const CENTER_MIN_WIDTH = 320;
type SidePart = 'sidebar' | 'secondary';
const DEFAULT_SIDE_WIDTHS: Readonly<Record<SidePart, number>> = { sidebar: 264, secondary: 480 };
export const ACTIVITY_BAR_WIDTH = 52;
export const STATUS_BAR_HEIGHT = 22;

export type ShellMode = 'desktop' | 'tablet' | 'mobile';

export function resolveShellMode(width: number): ShellMode {
  if (width < MOBILE_BREAKPOINT) return 'mobile';
  if (width < DESKTOP_BREAKPOINT) return 'tablet';
  return 'desktop';
}

function isDrawerMode(mode: ShellMode): boolean {
  return mode === 'tablet' || mode === 'mobile';
}

function isPartId(value: string): value is PartId {
  return value === 'sidebar' || value === 'secondary' || value === 'panel';
}

// The shell's storage holds only its layout; a topic's own window keeps that in memory.
function layoutStorage(options: WorkbenchShellOptions): StorageService {
  if (options.solo) return new StorageService('', memoryStorageBackend());
  return options.storage ?? new StorageService();
}

function createRegistryCommandAdapter(registry: ContributionRegistry): CommandRegistry {
  return {
    register: (id, run, meta) => registry.registerCommand(id, run, meta),
    has: (id) => registry.commands.has(id),
    get: (id) => registry.commands.get(id),
    list: () => registry.commands.list(),
    execute: (id, ...args) => registry.executeCommand(id, ...args),
    onDidChange: registry.commands.onDidChange,
    dispose: () => {},
  } as CommandRegistry;
}

export interface WorkbenchShellOptions {
  readonly root: HTMLElement;
  readonly doc?: Document;
  readonly win?: Window;
  readonly storage?: StorageService;
  readonly registry?: ContributionRegistry;
  readonly commands?: CommandRegistry;
  readonly keybindings?: KeybindingService;
  readonly overlays?: OverlayManager;
  readonly notify?: (message: string) => void;
  readonly autoSaveLayout?: boolean;
  readonly resolveIcon?: (name: string) => string;
  readonly initialWidth?: number;
  readonly initialHeight?: number;
  /**
   * A topic's own window (solo-window.ts): the editor area alone — no activity bars, primary side
   * bar or status bar — and a layout kept in memory, because the saved one is the main window's.
   */
  readonly solo?: boolean;
}

export interface OpenEditorRequest extends OpenEditorOptions {
  readonly id?: string;
  /** Leave a phone's drawers as they are: what changed is not something the person just asked for. */
  readonly keepDrawers?: boolean;
  /** `false`: an editor already open takes the input where it is, not brought forward (`AddPanelOptions`). */
  readonly activate?: boolean;
}

export interface SideActivity {
  readonly item: ActivityBarItem;
  readonly open: boolean;
}

export interface SecondaryToggleState {
  readonly open: boolean;
  readonly badge: boolean;
}

export interface MobileNavActivities {
  readonly primary: readonly ActivityBarItem[];
  readonly extra: readonly ActivityBarItem[];
}

const MOBILE_PRIMARY_TABS = 4;

function toNavTab(a: ActivityBarItem): MobileNavTab {
  return { id: a.id, title: titleText(a.title), icon: a.icon, view: a.view, badge: a.badge, onClick: a.onClick };
}

export class WorkbenchShell implements Disposable {
  readonly root: HTMLElement;
  readonly activityBar: ActivityBarPart;
  /** The right edge's bar: the activities whose view lives in the secondary side bar. */
  readonly secondaryActivityBar: ActivityBarPart;
  readonly sidebar: SidebarPart;
  readonly secondary: SecondaryPart;
  readonly panel: PanelPart;
  readonly statusBar: StatusBarPart;
  readonly mobileTabBar: MobileTabBar;
  /** The phone's right drawer's bottom bar, the twin of `mobileTabBar` in the left one. */
  readonly secondaryTabBar: MobileTabBar;
  readonly dock: DynamicDockEngine;

  private readonly _doc: Document;
  private readonly _win: Window | null;
  private readonly _storage: StorageService;
  private readonly _overlays?: OverlayManager;
  private readonly _notifyCallback?: (message: string) => void;
  private readonly _autoSaveLayout: boolean;
  private readonly _resolveIcon?: (name: string) => string;
  private readonly _solo: boolean;
  private readonly _desktopShell: HTMLElement;
  private readonly _workspaceEl: HTMLElement;
  private readonly _centerEl: HTMLElement;
  private readonly _editorContainer: HTMLElement;
  private readonly _backdrop: HTMLElement;
  private readonly _splitView: SplitView;
  private readonly _moveMenu: MenuController;
  private readonly _mobileDrawer: MobileDrawerController;
  /** The right side's toggle while it is open, at the top of its activity bar. */
  private readonly _barToggle: HTMLButtonElement;
  private readonly _morePanel: MobileMorePanelController;
  private _commands: CommandRegistry | undefined;
  private _layoutCommandsRegistered = false;
  private _toastEl: HTMLElement | undefined;
  private _toastTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly _views = new Map<string, ViewContribution>();
  private readonly _editors = new Map<string, EditorContribution>();
  private readonly _tools = new Map<string, TopicToolContribution>();

  private readonly _disposables = new DisposableStore();
  private readonly _onDidModeChange = new Emitter<ShellMode>();
  private readonly _onDidActiveTopicChange = new Emitter<string | undefined>();
  private _mode: ShellMode;
  private _width: number;
  private _height: number;
  private _sidebarAutoCollapsed = false;
  private _dockReady = false;
  /** The side bars' widths as a person set them, and as saved; a window short of room shows less and leaves these alone. */
  private _sideWidths: Record<SidePart, number>;
  /** What the last layout gave them, so that a width that differs is one somebody set since. */
  private _shownWidths: Record<SidePart, number>;
  private _split: LayoutState['split'];
  private _mobileNavSig = '';
  private _sideButtonsSig = '';
  private readonly _onDidChangeMobileNav = new Emitter<void>();
  private _editorSeq = 0;
  private _pendingSavedLayout: LayoutState | null = null;
  private _suppressAutoSave = true;
  private _syncingLayout = false;
  private _disposed = false;

  readonly onDidModeChange: Event<ShellMode> = this._onDidModeChange.event;
  readonly onDidActiveTopicChange: Event<string | undefined> = this._onDidActiveTopicChange.event;
  /** The activities on the phone's bottom bar or in its More panel changed. */
  readonly onDidChangeMobileNav: Event<void> = this._onDidChangeMobileNav.event;

  readonly editors = {
    register: (e: EditorContribution): Disposable => this._registerEditor(e),
    open: (kind: string, input: unknown, opts?: OpenEditorRequest): PanelRef | undefined =>
      this._openEditor(kind, input, opts),
    close: (id: string): void => this.dock.removePanel(id),
    active: (): PanelRef | undefined => {
      const id = this.dock.getActiveGroupPanel();
      return id ? this.dock.getPanel(id) : undefined;
    },
  };

  readonly views = {
    register: (v: ViewContribution): Disposable => {
      const sub = this._registerView(v);
      this._syncLayout();
      return sub;
    },
    reveal: (id: string, opts?: { readonly openPart?: boolean }): PanelRef | undefined => this._revealView(id, opts),
    active: (part: PartId = 'sidebar'): string | undefined => this.dock.getActivePartPanel(part),
  };

  readonly tools = {
    register: (t: TopicToolContribution): Disposable => this._registerTool(t),
    open: (id: string, params?: unknown): PanelRef | undefined => this._openTool(id, params),
    close: (id: string): void => this._closeTool(id),
    toggle: (id: string, params?: unknown): boolean => this._toggleTool(id, params),
    list: (): readonly TopicToolContribution[] => [...this._tools.values()],
  };

  readonly activity = {
    register: (a: ActivityBarItem): Disposable => {
      const sub = this._registerActivity(a);
      this._syncMobileTabs();
      this._syncLayout();
      return toDisposable(() => {
        sub.dispose();
        this._syncMobileTabs();
        this._syncLayout();
      });
    },
    refreshBadges: (): void => {
      this.activityBar.refreshBadges();
      this.secondaryActivityBar.refreshBadges();
      this.mobileTabBar.refreshBadges();
      this.secondaryTabBar.refreshBadges();
      this._refreshGroupSideButtons();
    },
    setActive: (id: string | undefined): void => {
      this.activityBar.setActive(id);
      this.mobileTabBar.setActive(id);
    },
  };

  readonly statusBarApi = {
    register: (s: StatusBarItem): Disposable => this.statusBar.registerItem(s),
    refresh: (id?: string): void => this.statusBar.refresh(id),
  };

  constructor(options: WorkbenchShellOptions) {
    this.root = options.root;
    this._doc = options.doc ?? options.root.ownerDocument;
    this._win = options.win ?? this._doc.defaultView;
    this._solo = options.solo ?? false;
    this._storage = layoutStorage(options);
    this._overlays = options.overlays;
    this._notifyCallback = options.notify;
    this._autoSaveLayout = options.autoSaveLayout ?? true;
    this._resolveIcon = options.resolveIcon;
    this._commands = options.commands;

    this._width = options.initialWidth ?? this._win?.innerWidth ?? DESKTOP_BREAKPOINT;
    this._height = options.initialHeight ?? this._win?.innerHeight ?? 800;
    this._mode = resolveShellMode(this._width);

    // Each bar shows the activities whose view lives on its side, so moving a view moves its button.
    this.activityBar = new ActivityBarPart({
      doc: this._doc,
      resolveIcon: this._resolveIcon,
      accepts: (item) => this.viewPart(item.view) !== 'secondary',
    });
    this._barToggle = this._createSecondaryToggle('wb-activity-bar-toggle');
    this.secondaryActivityBar = new ActivityBarPart({
      doc: this._doc,
      resolveIcon: this._resolveIcon,
      side: 'secondary',
      accepts: (item) => this.viewPart(item.view) === 'secondary',
      head: this._barToggle,
    });
    const isActivityView = (panelId: string): boolean => this._hasButton(panelId);
    this.sidebar = new SidebarPart({ doc: this._doc, resolveIcon: this._resolveIcon, isActivityView });
    this.secondary = new SecondaryPart({ doc: this._doc, resolveIcon: this._resolveIcon, isActivityView });
    this.panel = new PanelPart({ doc: this._doc, resolveIcon: this._resolveIcon });
    this.statusBar = new StatusBarPart({ doc: this._doc });
    this.mobileTabBar = new MobileTabBar({ doc: this._doc, resolveIcon: this._resolveIcon });
    this.sidebar.element.appendChild(this.mobileTabBar.element);
    this.secondaryTabBar = new MobileTabBar({
      doc: this._doc,
      resolveIcon: this._resolveIcon,
      label: () => tr('wb.nav.phoneRight'),
    });
    this.secondary.element.appendChild(this.secondaryTabBar.element);
    this._morePanel = createMobileMorePanel({ doc: this._doc, resolveIcon: this._resolveIcon });

    this._desktopShell = this._doc.createElement('div');
    this._desktopShell.className = 'wb-shell';

    this._workspaceEl = this._doc.createElement('div');
    this._workspaceEl.className = 'wb-workspace';

    this._centerEl = this._doc.createElement('div');
    this._centerEl.className = 'wb-center';

    this._editorContainer = this._doc.createElement('section');
    this._editorContainer.className = 'wb-editor-area';
    this._centerEl.append(this._editorContainer, this.panel.element);

    this._backdrop = this._doc.createElement('div');
    this._backdrop.className = 'wb-drawer-backdrop';
    this._backdrop.hidden = true;

    this._splitView = new SplitView({
      container: this._workspaceEl,
      orientation: 'horizontal',
      storage: this._storage,
      storageKey: SPLIT_STORAGE_KEY,
      panes: [
        {
          id: 'sidebar',
          element: this.sidebar.element,
          minSize: 180,
          maxSize: 480,
          defaultSize: DEFAULT_SIDE_WIDTHS.sidebar,
          visible: true,
          priority: 'low',
        },
        {
          id: 'center',
          element: this._centerEl,
          minSize: CENTER_MIN_WIDTH,
          defaultSize: 640,
          visible: true,
          priority: 'high',
        },
        {
          id: 'secondary',
          element: this.secondary.element,
          minSize: SECONDARY_MIN_WIDTH,
          maxSize: 720,
          defaultSize: DEFAULT_SIDE_WIDTHS.secondary,
          visible: false,
          priority: 'normal',
        },
      ],
    });
    const preferred = (part: SidePart): number => this._splitView.getPreferredPaneSize(part);
    this._sideWidths = { sidebar: preferred('sidebar'), secondary: preferred('secondary') };
    this._shownWidths = { ...this._sideWidths };

    this.dock = new DynamicDockEngine({
      doc: this._doc,
      editorContainer: this._editorContainer,
      dndHost: this._desktopShell,
      overlays: this._overlays,
      splitView: this._splitView,
      storage: this._storage,
      storageKey: LAYOUT_STORAGE_KEY,
      allowSplit: this._mode === 'desktop',
      alwaysShowTabs: true,
      initialVisible: {
        sidebar: !this._solo && this._mode === 'desktop',
      },
      resolveIcon: this._resolveIcon,
      renderGroupHeaderEnd: (head, groupId) => this._renderGroupHeaderEnd(head, groupId),
      menuCount: () => this._topicsCount(),
      parts: {
        sidebar: this.sidebar,
        secondary: this.secondary,
        panel: this.panel,
      },
      partSizes: { ...this._sideWidths, panel: this.panel.getHeight() },
    });
    this.dock.getDndController().setEnabled(this._mode !== 'mobile');
    this.dock.setKeepPartActiveShown(this._mode === 'mobile' ? ['sidebar', 'secondary'] : []);
    this._dockReady = true;

    this._moveMenu = createMenu({
      doc: this._doc,
      win: this._win ?? undefined,
      overlays: this._overlays,
      className: 'wb-view-move-menu',
    });

    this._mobileDrawer = this._createMobileDrawer();

    this._desktopShell.append(
      this.activityBar.element,
      this._workspaceEl,
      this.secondaryActivityBar.element,
      this.statusBar.element,
      this._backdrop,
    );
    this.root.classList.add('wb-root');
    this.root.classList.toggle('wb-solo', this._solo);
    this.root.replaceChildren(this._desktopShell);

    this._loadInitialSavedLayout();
    this._wireEvents();
    this._finishInit(options);
    this.layout(this._width, this._height);
    this._suppressAutoSave = false;
  }

  attachRegistry(registry: ContributionRegistry): Disposable {
    const store = new DisposableStore();
    if (!this._commands) {
      this._commands = registry.commands;
    }
    if (!this._layoutCommandsRegistered) {
      store.add(this._attachLayoutCommands(createRegistryCommandAdapter(registry)));
    }
    const activitySubs = new DisposableStore();
    const viewRegs = new Map<string, { readonly view: ViewContribution; readonly reg: Disposable }>();
    const editorSubs = new DisposableStore();
    const toolSubs = new DisposableStore();
    const statusSubs = new DisposableStore();
    const dropView = (id: string): void => {
      const rec = viewRegs.get(id);
      if (!rec) return;
      viewRegs.delete(id);
      this._views.delete(id);
      this.dock.removePanel(id);
      rec.reg.dispose();
    };
    store.add(activitySubs);
    store.add(toDisposable(() => [...viewRegs.keys()].forEach(dropView)));
    store.add(editorSubs);
    store.add(toolSubs);
    store.add(statusSubs);

    const syncActivities = (): void => {
      activitySubs.clear();
      const items = registry.listActivities();
      for (const item of items) {
        activitySubs.add(
          this._registerActivity({
            id: item.id,
            title: item.title,
            icon: item.icon,
            view: item.view,
            badge: item.badge,
            quietBadge: item.quietBadge,
            order: item.order,
            section: (item.order ?? 0) >= 100 ? 'bottom' : 'top',
            onClick: item.onClick,
          }),
        );
      }
      const activeSidebar = this.dock.getActivePartPanel('sidebar');
      if (activeSidebar) this.activityBar.setActive(activeSidebar);
      this._syncMobileTabs();
      this._syncLayout();
    };

    // An activity's bar follows its view's part, so a view arriving can move a button across.
    // Only what changed: re-registering every view removed every open panel, the topic list
    // included, whenever a plugin's view arrived after the page had started.
    const syncViews = (): void => {
      const next = registry.listViews();
      const ids = new Set(next.map((v) => v.id));
      for (const id of [...viewRegs.keys()]) if (!ids.has(id)) dropView(id);
      for (const view of next) {
        const prev = viewRegs.get(view.id);
        if (prev?.view === view) continue;
        prev?.reg.dispose();
        viewRegs.set(view.id, { view, reg: this.dock.registerComponent(`view:${view.id}`, view.component) });
        this._views.set(view.id, view);
      }
      this._syncMobileTabs();
      this._syncLayout();
    };

    const syncEditors = (): void => {
      editorSubs.clear();
      for (const editor of registry.listEditors()) {
        editorSubs.add(this._registerEditor(editor));
      }
    };

    const syncTools = (): void => {
      toolSubs.clear();
      for (const tool of registry.listTopicTools()) {
        toolSubs.add(this._registerTool(tool));
      }
    };

    const syncStatusBar = (): void => {
      statusSubs.clear();
      for (const item of registry.listStatusBar()) {
        statusSubs.add(this.statusBar.registerItem(item));
      }
    };

    registry.setEditorOpener((kind, input, opts) => {
      this._openEditor(kind, input, opts);
    });
    store.add(
      toDisposable(() => {
        registry.setEditorOpener(undefined);
      }),
    );

    syncActivities();
    syncViews();
    syncEditors();
    syncTools();
    syncStatusBar();

    store.add(registry.onDidChangeActivity(syncActivities));
    store.add(
      registry.onDidChangeActivityBadges(() => {
        this.activity.refreshBadges();
        this.dock.refreshMenuCounts();
      }),
    );
    store.add(registry.onDidChangeViews(syncViews));
    store.add(registry.onDidChangeEditors(syncEditors));
    store.add(registry.onDidChangeTopicTools(syncTools));
    store.add(registry.onDidChangeStatusBar(syncStatusBar));

    return store;
  }

  getDock(): DockEngine {
    return this.dock;
  }

  getActiveTopicId(): string | undefined {
    return this.dock.getActiveTopicId();
  }

  getMode(): ShellMode {
    return this._mode;
  }

  isSolo(): boolean {
    return this._solo;
  }

  /** A short line at the bottom of the window, or the host's own notifier when it gave one. */
  notify(message: string): void {
    this._notify(message);
  }

  setMobileMoreState(next: MobileMoreState): void {
    this._morePanel.setState(next);
  }

  /** After a language change. A title given as a string stays: its panel may have set another since. */
  refreshViewTitles(): void {
    for (const [panelId, title] of this._contributedTitles()) {
      if (typeof title === 'function') this.dock.getPanel(panelId)?.setTitle(title());
    }
    this.activityBar.refreshTitles();
    this.secondaryActivityBar.refreshTitles();
  }

  refreshMobileTabs(): void {
    this._syncMobileTabs();
    this._morePanel.paint();
  }

  /** What is on show, by kind and never by title: each open part's view and each group's front tab. */
  shownKinds(): readonly string[] {
    const parts = (['sidebar', 'secondary', 'panel'] as const)
      .filter((part) => this.dock.isPartVisible(part))
      .flatMap((part) => this.dock.getActivePartPanel(part) ?? []);
    const tabs = this.dock.getGroups().flatMap((g) => {
      const front = g.getPanels().find((p) => p.id === g.activePanelId);
      return front ? [front.componentName] : [];
    });
    return [...new Set([...parts, ...tabs])];
  }

  /** Every kind `shownKinds` can name. */
  knownKinds(): readonly string[] {
    return [
      ...this._views.keys(),
      ...[...this._tools.keys()].map((id) => `tool:${id}`),
      ...[...this._editors.keys()].map((kind) => `editor:${kind}`),
    ];
  }

  isPartVisible(part: PartId): boolean {
    return this.dock.isPartVisible(part);
  }

  /** On a phone a drawer covers the editor area, so whatever was picked in one closes it. */
  closeMobileDrawers(): void {
    if (this._mode !== 'mobile') return;
    if (!this.dock.isPartVisible('sidebar') && !this.dock.isPartVisible('secondary')) return;
    this.dock.setPartVisible('sidebar', false);
    this.dock.setPartVisible('secondary', false);
    this._syncLayout();
  }

  /** Whether something outside its part opens the view, so that the part need not draw a tab for it. */
  private _hasButton(viewId: string): boolean {
    return (
      viewId === 'more' ||
      Boolean(this._views.get(viewId)?.ownButton) ||
      this.activityBar.getItems().some((a) => a.view === viewId)
    );
  }

  /** Where a view lives now: the part a person moved it to, else the part it was registered for. */
  viewPart(viewId: string): PartId {
    const group = this.dock.getPanel(viewId)?.group;
    if (group && isPartId(group)) return group;
    return this._views.get(viewId)?.part ?? 'sidebar';
  }

  isViewShowing(viewId: string): boolean {
    const part = this.viewPart(viewId);
    return this.dock.isPartVisible(part) && this.dock.getActivePartPanel(part) === viewId;
  }

  /** Shows the view, or closes its part when the view is already what that part shows. */
  toggleView(viewId: string): boolean {
    if (this.isViewShowing(viewId)) {
      this.setPartVisible(this.viewPart(viewId), false);
      return false;
    }
    return this._revealView(viewId) !== undefined;
  }

  /** Activities whose view was moved into the bottom panel: on a phone nothing else leads to them. */
  panelActivities(): readonly SideActivity[] {
    if (this._solo) return [];
    return this.activityBar
      .getItems()
      .filter((item) => this.viewPart(item.view) === 'panel')
      .map((item) => ({ item, open: this.isViewShowing(item.view) }));
  }

  /** What a phone's one way to the right side shows, as the desktop's corner toggle does; none when nothing lives there. */
  secondaryToggleState(): SecondaryToggleState | undefined {
    if (this._solo || this.secondaryActivityBar.getShownItems().length === 0) return undefined;
    return { open: this.dock.isPartVisible('secondary'), badge: this._secondaryBarHasBadge() };
  }

  /** The phone's bottom bar and More panel list only what opens in the primary side bar drawer. */
  mobileNavActivities(): MobileNavActivities {
    const items = this.activityBar.getItems().filter((item) => this.viewPart(item.view) === 'sidebar');
    return { primary: items.slice(0, MOBILE_PRIMARY_TABS), extra: items.slice(MOBILE_PRIMARY_TABS) };
  }

  /** The right activity bar shows only with the secondary side bar, never alone; a phone never shows it. */
  isSecondaryActivityBarShown(): boolean {
    return !this._solo && this._mode !== 'mobile' && this.dock.isPartVisible('secondary') && this.secondaryActivityBar.getShownItems().length > 0;
  }

  /** Opens the right side on the view it last showed (else its bar's first), or closes it. */
  toggleSecondarySide(): boolean {
    if (this.dock.isPartVisible('secondary')) {
      this.setPartVisible('secondary', false);
      return false;
    }
    const view = this.dock.getActivePartPanel('secondary') ?? this.secondaryActivityBar.getShownItems()[0]?.view;
    if (!view || !this._revealView(view)) this.setPartVisible('secondary', true);
    return true;
  }

  setPartVisible(part: PartId, visible: boolean): void {
    if (part === 'sidebar') {
      if (this._solo && visible) return;
      this._sidebarAutoCollapsed = false;
      this.dock.setPartVisible('sidebar', visible);
      if (isDrawerMode(this._mode) && visible) {
        this.dock.setPartVisible('secondary', false);
      }
      this._fitDesktopSides(false);
      this._syncLayout();
      return;
    }

    if (part === 'secondary') {
      if (visible) {
        if (isDrawerMode(this._mode)) {
          this.dock.setPartVisible('sidebar', false);
        }
        this.dock.setPartVisible('secondary', true);
        this._fitDesktopSides();
      } else {
        // The dock remembers the width it closes a part at: the person's, not a narrowed one.
        this._splitView.setPaneSize('secondary', this._sideWidths.secondary, false, false);
        this.dock.setPartVisible('secondary', false);
        this._maybeRestoreSidebar();
      }
      this._syncLayout();
      return;
    }

    this.dock.setPartVisible(part, visible);
    this._syncLayout();
  }

  layout(width?: number, height?: number): void {
    const nextW = Math.max(0, Math.round(width ?? this._win?.innerWidth ?? this._width));
    const nextH = Math.max(0, Math.round(height ?? this._win?.innerHeight ?? this._height));
    const prevMode = this._mode;
    const nextMode = resolveShellMode(nextW);

    this._width = nextW;
    this._height = nextH;
    this._mode = nextMode;
    this.root.dataset.wbMode = nextMode;
    this.dock.setAllowSplit(nextMode === 'desktop');
    this.dock.getDndController().setEnabled(nextMode !== 'mobile');
    this.dock.setKeepPartActiveShown(nextMode === 'mobile' ? ['sidebar', 'secondary'] : []);

    this._desktopShell.hidden = false;
    if (isDrawerMode(nextMode) && this.dock.getGroups().length > 1) {
      this._collapseExtraGroups();
    }
    if (isDrawerMode(nextMode) && !isDrawerMode(prevMode)) {
      const prevSuppress = this._suppressAutoSave;
      this._suppressAutoSave = true;
      try {
        this.dock.setPartVisible('sidebar', false);
        this.dock.setPartVisible('secondary', false);
      } finally {
        this._suppressAutoSave = prevSuppress;
      }
    }
    this._leaveMobileMoreIfNeeded(prevMode, nextMode);
    this._fitDesktopSides();
    this._syncLayout();

    if (prevMode !== nextMode) {
      this._onDidModeChange.fire(nextMode);
    }
  }

  saveLayout(): void {
    const { parts, ...rest } = this.dock.toJSON();
    const { sidebar, secondary } = this._sideWidths;
    const state: LayoutState = {
      ...rest,
      parts: {
        ...parts,
        sidebar: { ...parts.sidebar, size: sidebar },
        secondary: { ...parts.secondary, size: secondary },
      },
      ...(this._split ? { split: this._split } : {}),
    };
    writeSavedLayout(this._storage, state, LAYOUT_STORAGE_KEY);
  }

  restoreLayout(): boolean {
    if (this._pendingSavedLayout) {
      return this._applyPendingSavedLayout();
    }
    const raw = this._storage.getRaw(LAYOUT_STORAGE_KEY);
    if (raw === null) return false;
    const saved = loadSavedLayout(this._storage, undefined, LAYOUT_STORAGE_KEY);
    if (!saved) {
      resetSavedLayout(this._storage, LAYOUT_STORAGE_KEY);
      return false;
    }
    this._applySavedLayout(saved);
    return true;
  }

  resetLayout(): void {
    this._pendingSavedLayout = null;
    const prevSuppress = this._suppressAutoSave;
    this._suppressAutoSave = true;
    try {
      resetSavedLayout(this._storage, LAYOUT_STORAGE_KEY);
      this._storage.remove(SPLIT_STORAGE_KEY);
      this._sidebarAutoCollapsed = false;
      this._splitView.resetSizes();
      this._sideWidths = { ...DEFAULT_SIDE_WIDTHS };
      this._split = undefined;
      this.dock.exitMaximized();
      this._collapseExtraGroups();
      this._restoreDefaultViewParts();
      this.dock.setPartVisible('sidebar', !this._solo);
      this.dock.setPartVisible('secondary', false);
      this.dock.setPartVisible('panel', false);
      this._syncLayout();
    } finally {
      this._suppressAutoSave = prevSuppress;
    }
  }

  dispose(): void {
    this._disposed = true;
    if (this._toastTimer) {
      clearTimeout(this._toastTimer);
      this._toastTimer = undefined;
    }
    this._toastEl?.remove();
    this._toastEl = undefined;
    this._views.clear();
    this._editors.clear();
    this._tools.clear();
    this._disposables.dispose();
  }

  private _createMobileDrawer(): MobileDrawerController {
    return new MobileDrawerController({
      doc: this._doc,
      win: this._win,
      shellEl: this._desktopShell,
      activityBarEl: this.activityBar.element,
      sidebarEl: this.sidebar.element,
      backdropEl: this._backdrop,
      isMobile: () => this._mode === 'mobile',
      isSidebarOpen: () => this.dock.isPartVisible('sidebar'),
      isSecondaryOpen: () => this.dock.isPartVisible('secondary'),
      setSidebarOpen: (open) => this.setPartVisible('sidebar', open),
      closeAllDrawers: () => {
        this.dock.setPartVisible('sidebar', false);
        this.dock.setPartVisible('secondary', false);
        this._syncLayout();
      },
    });
  }

  private _finishInit(options: WorkbenchShellOptions): void {
    this._disposables.add(
      this._registerView({
        id: 'more',
        title: () => tr('mobile.more'),
        icon: 'more',
        part: 'sidebar',
        component: () => this._morePanel.component,
      }),
    );
    this._disposables.add(this._onDidModeChange);
    this._disposables.add(this._onDidActiveTopicChange);
    this._disposables.add(this._onDidChangeMobileNav);
    this._disposables.add(this.activityBar);
    this._disposables.add(this.secondaryActivityBar);
    this._disposables.add(this.sidebar);
    this._disposables.add(this.secondary);
    this._disposables.add(this.panel);
    this._disposables.add(this.statusBar);
    this._disposables.add(this.mobileTabBar);
    this._disposables.add(this.secondaryTabBar);
    this._disposables.add(this._splitView);
    this._disposables.add(this.dock);
    this._disposables.add(this._moveMenu);
    this._disposables.add(this._mobileDrawer);
    this._disposables.add(addDisposableListener(this._barToggle, 'click', () => this.toggleSecondarySide()));
    this._syncMobileTabs();
    if (options.commands) {
      this._disposables.add(this._attachLayoutCommands(options.commands, options.keybindings));
    }
    if (options.registry) {
      this._disposables.add(this.attachRegistry(options.registry));
    }
  }

  private _leaveMobileMoreIfNeeded(prevMode: ShellMode, nextMode: ShellMode): void {
    if (prevMode !== 'mobile' || nextMode === 'mobile') return;
    if (this.dock.getActivePartPanel('sidebar') !== 'more') return;
    const fallback = this.activityBar.getItems()[0]?.view;
    if (fallback) this._revealView(fallback, { openPart: false });
  }

  private _mobileNavSignature(): string {
    const { primary, extra } = this.mobileNavActivities();
    const right = this.secondaryActivityBar.getShownItems();
    return [primary, extra, right].map((list) => list.map((a) => a.id).join(',')).join('|');
  }

  private _syncMobileTabs(): void {
    const nav = this.mobileNavActivities();
    const primary: MobileNavTab[] = nav.primary.map(toNavTab);
    const extra = nav.extra;
    const moreBadge = (): number | 'dot' | null => {
      let sum = 0;
      let hasDot = false;
      for (const item of extra) {
        if (item.quietBadge) continue;
        const b = item.badge?.() ?? null;
        if (typeof b === 'number' && b > 0) sum += b;
        else if (b === 'dot') hasDot = true;
      }
      if (sum > 0) return sum;
      return hasDot ? 'dot' : null;
    };
    const tabs: MobileNavTab[] = [...primary, { id: 'more', title: tr('mobile.more'), icon: 'more', view: 'more', badge: moreBadge }];
    this.mobileTabBar.setTabs(tabs);
    this.mobileTabBar.setActive(this.dock.getActivePartPanel('sidebar') ?? 'topics');
    this.secondaryTabBar.setTabs(this.secondaryActivityBar.getShownItems().map(toNavTab));
    this.secondaryTabBar.setActive(this.dock.getActivePartPanel('secondary'));
    const sig = this._mobileNavSignature();
    if (sig !== this._mobileNavSig) {
      this._mobileNavSig = sig;
      this._onDidChangeMobileNav.fire();
    }
  }

  private _loadInitialSavedLayout(): void {
    const raw = this._storage.getRaw(LAYOUT_STORAGE_KEY);
    if (raw === null) return;
    const saved = loadSavedLayout(this._storage, undefined, LAYOUT_STORAGE_KEY);
    if (!saved) {
      resetSavedLayout(this._storage, LAYOUT_STORAGE_KEY);
      return;
    }
    this._pendingSavedLayout = saved;
  }

  private _applyPendingSavedLayout(): boolean {
    const saved = this._pendingSavedLayout;
    if (!saved) return false;
    this._pendingSavedLayout = null;
    this._applySavedLayout(saved);
    return true;
  }

  private _applySavedLayout(saved: LayoutState): void {
    const prevSuppress = this._suppressAutoSave;
    this._suppressAutoSave = true;
    try {
      this._sideWidths = { sidebar: saved.parts.sidebar.size, secondary: saved.parts.secondary.size };
      this._split = saved.split;
      this.dock.fromJSON(this._withCurrentTitles(saved));
      const panelHeight = this.dock.getPartSize('panel');
      if (panelHeight > 0) this.panel.setHeight(panelHeight);
      if (isDrawerMode(this._mode)) {
        if (this.dock.getGroups().length > 1) {
          this._collapseExtraGroups();
        }
        this.dock.setPartVisible('sidebar', false);
        this.dock.setPartVisible('secondary', false);
      }
      this._syncLayout();
    } finally {
      this._suppressAutoSave = prevSuppress;
    }
  }

  /** The titles of views and topic tools, by panel id. */
  private _contributedTitles(): [string, ContributionTitle][] {
    return [
      ...[...this._views.values()].map((v): [string, ContributionTitle] => [v.id, v.title]),
      ...[...this._tools.values()].map((t): [string, ContributionTitle] => [`tool:${t.id}`, t.title]),
    ];
  }

  /** A stored view title is in the language it was stored in; an editor's is a name, and stays. */
  private _withCurrentTitles(saved: LayoutState): LayoutState {
    const panels = { ...saved.panels };
    for (const [panelId, title] of this._contributedTitles()) {
      const panel = panels[panelId];
      if (panel) panels[panelId] = { ...panel, title: titleText(title) };
    }
    return { ...saved, panels };
  }

  private _attachLayoutCommands(
    commands: CommandRegistry,
    keybindings?: KeybindingService,
  ): Disposable {
    this._layoutCommandsRegistered = true;
    const reg = registerLayoutCommands({
      engine: this.dock,
      commands,
      keybindings,
      storage: this._storage,
      storageKey: LAYOUT_STORAGE_KEY,
      isSplitAllowed: () => this._mode === 'desktop' && this.dock.getAllowSplit(),
      notify: (msg) => this._notify(msg),
      setPartVisible: (part, visible) => this.setPartVisible(part, visible),
      onResetLayout: () => this.resetLayout(),
      toggleSecondary: () => this.toggleSecondarySide(),
      getActiveViewId: () => this._getActiveViewId(),
    });
    return toDisposable(() => {
      reg.dispose();
      this._layoutCommandsRegistered = false;
    });
  }

  private _getActiveViewId(): string | undefined {
    for (const part of ['sidebar', 'secondary', 'panel'] as const) {
      if (!this.dock.isPartVisible(part)) continue;
      const active = this.dock.getActivePartPanel(part);
      if (active) return active;
    }
    return undefined;
  }

  private _openMoveViewMenu(part: PartId, anchor: HTMLElement, panelId: string): void {
    const items = buildMoveViewMenuItems(panelId, part, this.dock, {
      commands: this._commands,
      setPartVisible: (targetPart, visible) => this.setPartVisible(targetPart, visible),
    });
    if (items.length === 0) return;
    this._moveMenu.open(anchor, items);
  }

  private _notify(message: string): void {
    if (this._notifyCallback) {
      this._notifyCallback(message);
      return;
    }
    if (!this._toastEl) {
      this._toastEl = this._doc.createElement('div');
      this._toastEl.className = 'wb-toast';
      this._toastEl.setAttribute('role', 'status');
      this._toastEl.setAttribute('aria-live', 'polite');
      this._desktopShell.appendChild(this._toastEl);
    }
    this._toastEl.textContent = message;
    this._toastEl.hidden = false;
    if (this._toastTimer) clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      if (this._toastEl) this._toastEl.hidden = true;
    }, 2500);
  }

  private _collapseExtraGroups(): void {
    const groups = this.dock.getGroups();
    if (groups.length <= 1) return;
    const targetId = this.dock.getActiveGroupId() ?? groups[0]!.id;
    for (const group of groups) {
      if (group.id === targetId) continue;
      for (const panelId of [...group.getPanelIds()]) {
        this.dock.movePanel(panelId, { group: targetId, direction: 'within' });
      }
    }
  }

  private _restoreDefaultViewParts(): void {
    for (const view of this._views.values()) {
      const panel = this.dock.getPanel(view.id);
      if (panel && panel.group !== view.part) {
        this.dock.movePanel(view.id, { part: view.part });
      }
    }
    for (const tool of this._tools.values()) {
      const panelId = `tool:${tool.id}`;
      const panel = this.dock.getPanel(panelId);
      if (panel && panel.group !== tool.defaultPart) {
        this.dock.movePanel(panelId, { part: tool.defaultPart });
      }
    }
  }

  private _wireEvents(): void {
    this._wirePartEvents();
    this._wireDockAndViewportEvents();
  }

  private _wirePartEvents(): void {
    const onSelect = (item: ActivityBarItem): void => {
      if (item.onClick) {
        item.onClick();
        return;
      }
      if (this.viewPart(item.view) !== 'sidebar') {
        this.toggleView(item.view);
        return;
      }
      const isCurrent =
        this.activityBar.getActive() === item.id && this.dock.isPartVisible('sidebar');
      if (isCurrent && this._mode !== 'mobile') {
        this.setPartVisible('sidebar', false);
        return;
      }
      this.activityBar.setActive(item.id);
      this._revealView(item.view);
      if (isDrawerMode(this._mode)) {
        this.setPartVisible('sidebar', true);
      }
    };
    this._disposables.add(this.activityBar.onDidSelect(onSelect));
    this._disposables.add(this.secondaryActivityBar.onDidSelect(onSelect));
    this._disposables.add(
      this.secondaryTabBar.onDidSelectTab((tab) => {
        this._revealView(tab.view);
      }),
    );

    this._disposables.add(
      this.mobileTabBar.onDidSelectTab((tab) => {
        if (tab.view === 'more') {
          this._morePanel.resetSubview();
          this._revealView('more');
          this.setPartVisible('sidebar', true);
          return;
        }
        if (tab.onClick) {
          tab.onClick();
          return;
        }
        this.activityBar.setActive(tab.id);
        this._revealView(tab.view);
        this.setPartVisible('sidebar', true);
      }),
    );

    const partPairs: readonly [PartId, SidebarPart | SecondaryPart | PanelPart][] = [
      ['sidebar', this.sidebar],
      ['secondary', this.secondary],
      ['panel', this.panel],
    ];
    for (const [partId, host] of partPairs) {
      this._disposables.add(
        host.onDidSelectTab((panelId) => {
          this.dock.getPanel(panelId)?.focus();
        }),
      );
      this._disposables.add(
        host.onDidRequestClose(() => {
          this.setPartVisible(partId, false);
        }),
      );
      this._disposables.add(
        host.onDidRequestMoveMenu(({ anchor, panelId }) => {
          this._openMoveViewMenu(partId, anchor, panelId);
        }),
      );
    }

    this._disposables.add(
      this.panel.onDidResize((h) => {
        this.dock.setPartSize('panel', h);
      }),
    );
  }

  private _wireDockAndViewportEvents(): void {
    this._disposables.add(
      this.dock.onDidActiveTopicChange((topicId) => {
        this._onDidActiveTopicChange.fire(topicId);
      }),
    );

    this._disposables.add(
      this.dock.onDidLayoutChange(() => {
        this._syncLayout();
        this._autoSave();
      }),
    );

    this._disposables.add(this._splitView.onDidChange(() => this._takeSetWidths()));
    // Once, as the edge is let go: a drag fires onDidChange on every move.
    this._disposables.add(this._splitView.onDidUserResize(() => this._autoSave()));

    this._disposables.add(
      addDisposableListener(this._backdrop, 'click', () => {
        if (isDrawerMode(this._mode)) {
          this.dock.setPartVisible('sidebar', false);
          this.dock.setPartVisible('secondary', false);
          this._syncLayout();
        }
      }),
    );

    this._disposables.add(
      addDisposableListener(this._editorContainer, 'click', (ev) => {
        const target = ev.target;
        if (!(target instanceof Element)) return;
        if (target.closest('.wb-group-bar-toggle')) {
          this.toggleSecondarySide();
          return;
        }
        if (this._mode !== 'mobile') return;
        if (target.closest('.wb-group-mobile-menu')) {
          this.setPartVisible('sidebar', !this.dock.isPartVisible('sidebar'));
          return;
        }
        const side = target.closest<HTMLElement>('.wb-group-side-btn')?.dataset.sideView;
        if (side) this.toggleView(side);
      }),
    );

    this._disposables.add(
      addDisposableListener(this._doc, 'keydown', (ev) => {
        if (ev.key !== 'Escape' || ev.isComposing || ev.defaultPrevented || !isDrawerMode(this._mode)) return;
        if (this._overlays && this._overlays.size > 0) return;
        if (this.dock.isPartVisible('sidebar') || this.dock.isPartVisible('secondary')) {
          ev.preventDefault();
          this.dock.setPartVisible('sidebar', false);
          this.dock.setPartVisible('secondary', false);
          this._syncLayout();
        }
      }),
    );

    if (this._win) {
      this._disposables.add(
        addDisposableListener(this._win, 'resize', () => {
          this.layout(this._win?.innerWidth, this._win?.innerHeight);
        }),
      );
      this._disposables.add(
        addDisposableListener(this._win, 'beforeunload', (ev: BeforeUnloadEvent) => {
          if (!this.dock.hasUnsaved()) return;
          ev.preventDefault();
          ev.returnValue = '';
        }),
      );
    }

    this._disposables.add(
      observeResize(this.root, ({ width, height }) => {
        if (width > 0 && height > 0) this.layout(width, height);
      }),
    );
  }

  private _autoSave(): void {
    if (this._autoSaveLayout && !this._suppressAutoSave && !this._pendingSavedLayout) this.saveLayout();
  }

  // Every layout but a drag's, a double-click's or setPartSize's goes through _syncLayout, so a width
  // that changed outside it is one somebody set. The other side's, narrowed or not, is as it was.
  private _takeSetWidths(): void {
    if (this._mode !== 'desktop' || this._syncingLayout) return;
    const [sidebar = 0, editor = 0, secondary = 0] = this._splitView.getSizes();
    const now: Record<SidePart, number> = { sidebar, secondary };
    let changed = false;
    for (const part of ['sidebar', 'secondary'] as const) {
      if (now[part] === 0 || now[part] === this._shownWidths[part]) continue;
      this._sideWidths[part] = now[part];
      this._shownWidths[part] = now[part];
      changed = true;
    }
    if (!changed) return;
    this._split = sidebar > 0 && secondary > 0 ? { room: sidebar + editor + secondary, editor } : undefined;
  }

  /**
   * Desktop with the secondary open: the editor keeps `_editorMin`, first by narrowing the secondary
   * (`_fittedWidths`), and here by collapsing the sidebar when even its minimum is not enough; both
   * come back as room returns. A sidebar the person just opened is never collapsed again (allowCollapse).
   */
  private _fitDesktopSides(allowCollapse = true): void {
    if (this._mode !== 'desktop' || !this.dock.isPartVisible('secondary')) return;
    if (!this.dock.isPartVisible('sidebar') && !this._sidebarAutoCollapsed) return;
    const room = Math.max(0, this._width - this._activityBarsWidth());
    const fits = room - this._sideWidths.sidebar - this._editorMin(room) >= SECONDARY_MIN_WIDTH;
    if (fits || !allowCollapse) {
      if (!this._sidebarAutoCollapsed) return;
      this._sidebarAutoCollapsed = false;
      this.dock.setPartVisible('sidebar', true);
    } else if (!this._sidebarAutoCollapsed) {
      this._sidebarAutoCollapsed = true;
      this.dock.setPartVisible('sidebar', false);
    }
  }

  private _activityBarsWidth(): number {
    if (this._solo || this._mode === 'mobile') return 0;
    return this.isSecondaryActivityBarShown() ? 2 * ACTIVITY_BAR_WIDTH : ACTIVITY_BAR_WIDTH;
  }

  /**
   * What the editor keeps beside both side bars: MIN_EDITOR_WIDTH, unless a person dragged it narrower
   * and the window has not shrunk since. In a window of the very width they did it in, what they left it.
   */
  private _editorMin(room: number): number {
    const split = this._split;
    if (!split || room < split.room) return MIN_EDITOR_WIDTH;
    return room === split.room ? split.editor : Math.min(split.editor, MIN_EDITOR_WIDTH);
  }

  /** The side widths a window with this much room shows; a closed side's is its own. */
  private _fittedWidths(room: number, sbVisible: boolean, secVisible: boolean): Record<SidePart, number> {
    const { sidebar, secondary } = this._sideWidths;
    if (!secVisible) return { sidebar, secondary };
    if (!sbVisible) return { sidebar, secondary: Math.min(secondary, room - CENTER_MIN_WIDTH) };
    const left = Math.min(sidebar, room - SECONDARY_MIN_WIDTH - CENTER_MIN_WIDTH);
    const beside = room - left - this._editorMin(room);
    return { sidebar: left, secondary: Math.max(SECONDARY_MIN_WIDTH, Math.min(secondary, beside)) };
  }

  private _maybeRestoreSidebar(): void {
    if (!this._sidebarAutoCollapsed) return;
    this._sidebarAutoCollapsed = false;
    if (this._mode === 'desktop') {
      this.dock.setPartVisible('sidebar', true);
    }
  }

  private _syncLayout(): void {
    if (this._syncingLayout || this._disposed) return;
    this._syncingLayout = true;
    try {
      const sbVisible = this.dock.isPartVisible('sidebar');
      const secVisible = this.dock.isPartVisible('secondary');
      this._syncActivityBars(secVisible);
      const mobile = this._mode === 'mobile';
      const drawer = isDrawerMode(this._mode);
      const rightBar = this.isSecondaryActivityBarShown();
      const workW = Math.max(0, this._width - this._activityBarsWidth());
      const workH = mobile || this._solo ? this._height : Math.max(0, this._height - STATUS_BAR_HEIGHT);

      if (drawer) {
        this._splitView.setPaneVisible('sidebar', false, false);
        this._splitView.setPaneVisible('secondary', false, false);
        // Layout splitView before toggling drawer visibility so SplitView does not re-hide drawers.
        this._splitView.layout(workW);
        this.sidebar.setVisible(sbVisible);
        this.secondary.setVisible(secVisible);
        this._backdrop.hidden = !(sbVisible || secVisible);
      } else {
        this._backdrop.hidden = true;
        this._splitView.setPaneVisible('sidebar', sbVisible, false);
        this._splitView.setPaneVisible('secondary', secVisible, false);
        // The split view shrinks its low-priority panes first, so a window that narrowed would
        // squeeze the side bars while the editor kept its width: the editor takes what is left.
        const widths = this._fittedWidths(workW, sbVisible, secVisible);
        const sides = (sbVisible ? widths.sidebar : 0) + (secVisible ? widths.secondary : 0);
        this._splitView.setPaneSizes({ ...widths, center: workW - sides });
        this._splitView.layout(workW);
        this._shownWidths = widths;
      }

      this._desktopShell.classList.toggle('is-sidebar-open', drawer && sbVisible);
      this._desktopShell.classList.toggle('is-secondary-open', drawer && secVisible);
      this._desktopShell.classList.toggle('is-single-topic', this._isSingleTopic());
      this.mobileTabBar.element.hidden = !mobile;
      this.secondaryTabBar.element.hidden = !mobile || this.secondaryTabBar.getTabs().length < 2;
      this._desktopShell.classList.toggle('has-secondary-bar', rightBar);
      this.secondaryActivityBar.element.hidden = !rightBar;
      this.activityBar.element.hidden = this._solo;
      this.activityBar.element.inert = mobile;
      this.secondaryActivityBar.element.inert = mobile;
      this._mobileDrawer.syncDrawerHistory(mobile && (sbVisible || secVisible));

      this.dock.layout(workW, workH);
    } finally {
      this._syncingLayout = false;
    }
  }

  /** The main topic editor alone in the editor area: a phone and a topic's own window drop its tab strip. */
  private _isSingleTopic(): boolean {
    if (this._mode !== 'mobile' && !this._solo) return false;
    const groups = this.dock.getGroups();
    return groups.length === 1 && groups[0]!.size === 1 && this.dock.getActiveGroupPanel() === 'topic:active';
  }

  private _syncActivityBars(secVisible: boolean): void {
    const activeSidebar = this.dock.getActivePartPanel('sidebar');
    const activeSecondary = this.dock.getActivePartPanel('secondary');
    this.activityBar.refresh();
    this.secondaryActivityBar.refresh();
    if (activeSidebar) {
      this.activityBar.setActive(activeSidebar);
      this.mobileTabBar.setActive(activeSidebar);
    }
    this.secondaryActivityBar.setActive(secVisible ? activeSecondary : undefined);
    this.secondaryTabBar.setActive(activeSecondary);
    this.activityBar.setOpenViews(this._openSideViews(secVisible));
    if (this._mobileNavSignature() !== this._mobileNavSig) this._syncMobileTabs();
    this._refreshGroupSideButtons();
  }

  /** The Topics badge: on a phone the menu button, which opens that list, is the only place for it. */
  private _topicsCount(): number {
    if (!this._dockReady || this._solo) return 0;
    const badge = this.activityBar.getItems().find((item) => item.view === 'topics')?.badge?.();
    return typeof badge === 'number' ? badge : 0;
  }

  private _renderGroupHeaderEnd(head: HTMLElement, groupId: string): void {
    // Groups draw their first header while the dock is still being built.
    if (!this._dockReady || this._solo) return;
    this._renderGroupSideButtons(head);
    if (groupId === this._cornerGroupId() && !this.isSecondaryActivityBarShown()) this._renderSecondaryBarToggle(head);
  }

  private _cornerGroupId(): string | undefined {
    const state = this.dock.toJSON();
    return cornerGroupId(state.grid, state.maximizedGroup);
  }

  /** While the bar is hidden its badges have nowhere to show, so the corner toggle carries a dot for them. */
  private _secondaryBarHasBadge(): boolean {
    return this.secondaryActivityBar.getShownItems().some((item) => {
      if (item.quietBadge) return false;
      const badge = item.badge?.() ?? null;
      return badge !== null && badge !== 0;
    });
  }

  // While the right side's bar is hidden (always, on a phone): the top-right corner of the editor area opens it.
  private _renderSecondaryBarToggle(head: HTMLElement): void {
    if (this.secondaryActivityBar.getShownItems().length === 0) return;
    const btn = this._createSecondaryToggle('wb-group-bar-toggle');
    btn.dataset.dndIgnore = '1';
    if (this._secondaryBarHasBadge()) {
      const dot = this._doc.createElement('span');
      dot.className = 'wb-badge wb-badge-dot';
      btn.appendChild(dot);
    }
    head.appendChild(btn);
  }

  /** The right side's toggle: in the editor area's corner while it is closed, atop its bar while open. */
  private _createSecondaryToggle(className: string): HTMLButtonElement {
    const btn = this._doc.createElement('button');
    btn.type = 'button';
    btn.className = `wb-icon-btn ${className}`;
    btn.innerHTML = this._resolveIcon?.('sideBarRight') ?? '';
    this._paintSecondaryToggle(btn);
    return btn;
  }

  private _paintSecondaryToggle(btn: HTMLButtonElement): void {
    const open = this._dockReady && this.dock.isPartVisible('secondary');
    const label = tr(open ? 'wb.secondarySide.close' : 'wb.secondarySide.open');
    btn.classList.toggle('is-active', open);
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', String(open));
  }

  // A phone has no activity bar: the editor group's tab strip ends with these, as its ☰ starts it.
  private _renderGroupSideButtons(head: HTMLElement): void {
    const side = this.panelActivities();
    if (side.length === 0) return;
    // One sticky group, so several buttons stay side by side at the end of a strip that scrolls.
    const host = this._doc.createElement('span');
    host.className = 'wb-group-side';
    host.dataset.dndIgnore = '1';
    head.appendChild(host);
    for (const { item, open } of side) {
      const btn = this._doc.createElement('button');
      btn.type = 'button';
      btn.className = `wb-icon-btn wb-group-side-btn${open ? ' is-active' : ''}`;
      btn.dataset.sideView = item.view;
      btn.dataset.dndIgnore = '1';
      btn.title = titleText(item.title);
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-pressed', String(open));
      btn.innerHTML = this._resolveIcon?.(item.icon) ?? '';
      const badge = item.badge?.() ?? null;
      if (badge !== null && badge !== 0) {
        const b = this._doc.createElement('span');
        b.className = badge === 'dot' ? 'wb-badge wb-badge-dot' : 'wb-badge';
        b.textContent = badge === 'dot' ? '' : String(badge);
        btn.appendChild(b);
      }
      host.appendChild(btn);
    }
  }

  private _refreshGroupSideButtons(): void {
    const bar = this.secondaryActivityBar.getShownItems().length > 0;
    this._paintSecondaryToggle(this._barToggle);
    const toggle = `${bar}:${this.isSecondaryActivityBarShown()}:${this.dock.isPartVisible('secondary')}:${this._cornerGroupId() ?? ''}:${bar && this._secondaryBarHasBadge()}`;
    const sig = `${this._mode}|${getLocale()}|${toggle}|${this.panelActivities()
      .map(({ item, open }) => `${item.view}:${open}:${item.badge?.() ?? ''}`)
      .join(',')}`;
    if (sig === this._sideButtonsSig) return;
    this._sideButtonsSig = sig;
    this.dock.refreshGroupHeaders();
  }

  private _openSideViews(secVisible: boolean): ReadonlySet<string> {
    const open = new Set<string>();
    const secondary = secVisible ? this.dock.getActivePartPanel('secondary') : undefined;
    if (secondary) open.add(secondary);
    const panel = this.dock.isPartVisible('panel') ? this.dock.getActivePartPanel('panel') : undefined;
    if (panel) open.add(panel);
    return open;
  }

  private _registerActivity(item: ActivityBarItem): Disposable {
    const left = this.activityBar.registerItem(item);
    const right = this.secondaryActivityBar.registerItem(item);
    return toDisposable(() => {
      left.dispose();
      right.dispose();
    });
  }

  private _registerView(v: ViewContribution): Disposable {
    const compName = `view:${v.id}`;
    const reg = this.dock.registerComponent(compName, v.component);
    this._views.set(v.id, v);
    return toDisposable(() => {
      this._views.delete(v.id);
      this.dock.removePanel(v.id);
      reg.dispose();
    });
  }

  private _revealView(id: string, opts?: { readonly openPart?: boolean }): PanelRef | undefined {
    this._applyPendingSavedLayout();
    const existing = this.dock.getPanel(id);
    const view = this._views.get(id);
    if (!view && !existing) return undefined;
    const shouldOpen = opts?.openPart !== false;

    if (existing) {
      const targetPart = isPartId(existing.group) ? existing.group : (view?.part ?? 'sidebar');
      if (shouldOpen) {
        this.setPartVisible(targetPart, true);
        existing.focus();
      }
      if (targetPart === 'sidebar') this.activityBar.setActive(id);
      return existing;
    }

    const part = view!.part;
    const keepCollapsedOnTabletInit =
      !shouldOpen ||
      (isDrawerMode(this._mode) &&
        part === 'sidebar' &&
        !this.dock.isPartVisible('sidebar') &&
        this.dock.getPartPanels('sidebar').length === 0);
    if (!keepCollapsedOnTabletInit) {
      this.setPartVisible(part, true);
    }
    const ref = this.dock.addPanel({
      id: view!.id,
      component: `view:${view!.id}`,
      title: titleText(view!.title),
      position: { part },
    });
    if (part === 'sidebar') this.activityBar.setActive(view!.id);
    return ref;
  }

  private _registerEditor(e: EditorContribution): Disposable {
    const compName = `editor:${e.kind}`;
    const reg = this.dock.registerComponent(compName, e.component);
    this._editors.set(e.kind, e);
    return toDisposable(() => {
      this._editors.delete(e.kind);
      reg.dispose();
    });
  }

  /** The count starts over with the page, and a restored layout brings back tabs numbered before it did. */
  private _newEditorId(kind: string): string {
    let id: string;
    do id = `editor:${kind}:${++this._editorSeq}`;
    while (this.dock.getPanel(id));
    return id;
  }

  private _findTopicEditor(input: unknown): PanelRef | undefined {
    const topicId = extractTopicId('editor:topic', input);
    if (!topicId) return undefined;
    for (const group of this.dock.getGroups()) {
      for (const tab of group.getPanels()) {
        if (tab.componentName !== 'editor:topic') continue;
        const ref = group.getPanel(tab.id);
        if (ref && extractTopicId(tab.componentName, ref.params) === topicId) return ref;
      }
    }
    return undefined;
  }

  private _focusExistingTopicEditor(input: unknown, opts?: OpenEditorRequest): PanelRef | undefined {
    const existing = this._findTopicEditor(input);
    if (!existing) return undefined;
    if (opts?.activate !== false) {
      existing.focus();
      this.dock.setActiveGroup(existing.group);
    }
    if (!opts?.keepDrawers) this.closeMobileDrawers();
    return existing;
  }

  private _findTurnDiffGroup(topicId: string, sourceGroupId?: string): string | undefined {
    for (const group of this.dock.getGroups()) {
      if (group.id === sourceGroupId) continue;
      for (const tab of group.getPanels()) {
        if (tab.componentName !== 'editor:diff') continue;
        const ref = group.getPanel(tab.id);
        if (ref && turnDiffTopicId(ref.params) === topicId) return group.id;
      }
    }
    return undefined;
  }

  private _resolveEditorPosition(
    kind: string,
    input: unknown,
    position: PanelPosition | undefined,
  ): PanelPosition {
    if (!position) {
      return { group: this.dock.getActiveGroupId() ?? MAIN_GROUP_ID };
    }
    if (kind === 'diff' && !('part' in position) && isSplitDirection(position.direction)) {
      const topicId = turnDiffTopicId(input);
      if (topicId) {
        const sourceGroupId =
          'referencePanel' in position ? this.dock.getPanel(position.referencePanel)?.group : position.group;
        const existingGroup = this._findTurnDiffGroup(topicId, sourceGroupId);
        if (existingGroup) return { group: existingGroup, direction: 'within' };
      }
    }
    return position;
  }

  private _openEditor(
    kind: string,
    input: unknown,
    opts?: OpenEditorRequest,
  ): PanelRef | undefined {
    this._applyPendingSavedLayout();
    const editor = this._editors.get(kind);
    if (!editor) return undefined;
    if (kind === 'topic' && !opts?.id) {
      const existing = this._focusExistingTopicEditor(input, opts);
      if (existing) return existing;
    }
    const id = opts?.id ?? this._newEditorId(kind);
    const ref = this.dock.addPanel({
      id,
      component: `editor:${kind}`,
      title: editor.title(input),
      params: input,
      position: this._resolveEditorPosition(kind, input, opts?.position),
      ...(opts?.activate === false ? { activate: false } : {}),
    });
    if (!opts?.keepDrawers) this.closeMobileDrawers();
    return ref;
  }

  private _registerTool(t: TopicToolContribution): Disposable {
    const compName = `tool:${t.id}`;
    const reg = this.dock.registerComponent(compName, t.component);
    this._tools.set(t.id, t);
    return toDisposable(() => {
      this._tools.delete(t.id);
      this.dock.removePanel(`tool:${t.id}`);
      reg.dispose();
    });
  }

  private _openTool(id: string, params?: unknown): PanelRef | undefined {
    this._applyPendingSavedLayout();
    const tool = this._tools.get(id);
    if (!tool) return undefined;
    const panelId = `tool:${tool.id}`;
    const existing = this.dock.getPanel(panelId);
    if (existing) {
      const part = isPartId(existing.group) ? existing.group : tool.defaultPart;
      this.setPartVisible(part, true);
      existing.focus();
      return existing;
    }
    this.setPartVisible(tool.defaultPart, true);
    return this.dock.addPanel({
      id: panelId,
      component: `tool:${tool.id}`,
      title: titleText(tool.title),
      params,
      position: { part: tool.defaultPart },
    });
  }

  private _closeTool(id: string): void {
    const tool = this._tools.get(id);
    if (!tool) return;
    const panelId = `tool:${tool.id}`;
    const existing = this.dock.getPanel(panelId);
    const part = existing && isPartId(existing.group) ? existing.group : tool.defaultPart;
    this.dock.removePanel(panelId);
    if (this.dock.getPartPanels(part).length === 0) {
      this.setPartVisible(part, false);
    }
  }

  private _toggleTool(id: string, params?: unknown): boolean {
    this._applyPendingSavedLayout();
    const tool = this._tools.get(id);
    if (!tool) return false;
    const panelId = `tool:${tool.id}`;
    const existing = this.dock.getPanel(panelId);
    const part = existing && isPartId(existing.group) ? existing.group : tool.defaultPart;
    const partVisible = this.dock.isPartVisible(part);
    const isActive = partVisible && this.dock.getActivePartPanel(part) === panelId;
    if (isActive) {
      this.setPartVisible(part, false);
      return false;
    }
    this._openTool(id, params);
    return true;
  }
}

export function mountWorkbench(
  doc: Document = document,
  options: Omit<WorkbenchShellOptions, 'root' | 'doc'> = {},
): WorkbenchShell | null {
  const root = doc.getElementById('workbench-root');
  if (!root) return null;
  return new WorkbenchShell({ ...options, root, doc });
}

const TURN_DIFF_FILE_URL_PREFIX = '/api/turn-changes/file';

function isSplitDirection(direction: Direction | undefined): boolean {
  return direction === 'left' || direction === 'right' || direction === 'above' || direction === 'below';
}

function turnDiffTopicId(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const rec = input as Record<string, unknown>;
  const topicId = typeof rec.topicId === 'string' ? rec.topicId.trim() : '';
  if (!topicId) return undefined;
  const source = rec.source;
  if (!source || typeof source !== 'object') return undefined;
  const fileUrl = (source as Record<string, unknown>).fileUrl;
  return typeof fileUrl === 'string' && fileUrl.startsWith(TURN_DIFF_FILE_URL_PREFIX) ? topicId : undefined;
}
