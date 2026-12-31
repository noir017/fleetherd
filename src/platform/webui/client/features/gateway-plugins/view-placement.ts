import type { Event } from '../../base/event.js';
import type { Disposable } from '../../base/lifecycle.js';
import type { PluginContext } from '../../plugins/api.js';
import {
  GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
  pluginSideViewId,
  type GatewayPluginViewEditorInput,
} from './types.js';
import { openPluginViewNewTab } from './view-solo.js';

export const CMD_GATEWAY_PLUGINS_OPEN_VIEW = 'gateway-plugins.openView';
export const MIN_PLUGIN_VIEW_SPLIT_WIDTH = 680;
/** Closed page views kept mounted, newest last: one opened again comes back as it was left. */
export const MAX_KEPT_PLUGIN_VIEWS = 6;

export type PluginViewPlacementMode = 'right' | 'tab' | 'fullscreen' | 'new-tab';

export function parsePluginViewPlacementMode(value: unknown): PluginViewPlacementMode | undefined {
  return value === 'right' || value === 'tab' || value === 'fullscreen' || value === 'new-tab' ? value : undefined;
}
export type PluginViewShellMode = 'desktop' | 'tablet' | 'mobile';

export type PluginViewPanelPosition =
  | { readonly group: string; readonly direction: 'within' | 'left' | 'right' | 'above' | 'below' }
  | { readonly referencePanel: string; readonly direction: 'within' | 'left' | 'right' | 'above' | 'below' };

export interface PluginViewPanelRef {
  readonly id: string;
  readonly group?: string;
  focus(): void;
  close?(): void;
}

export interface OpenPluginViewRequest extends GatewayPluginViewEditorInput {
  readonly mode?: PluginViewPlacementMode;
  /** The side view this was opened from: on a phone, going back shows it again. */
  readonly fromSide?: string;
}

export interface DockGroupLike {
  readonly id: string;
  getPanels(): ReadonlyArray<{ readonly id: string; readonly componentName: string }>;
  getPanel(id: string): PluginViewPanelRef | undefined;
}

export interface PluginViewDockAdapter {
  getMode(): PluginViewShellMode;
  isSolo(): boolean;
  getEditorWidth(): number;
  getActiveGroupId(): string | undefined;
  getActiveGroupPanel(): string | undefined;
  getGroups(): readonly DockGroupLike[];
  getPanel(id: string): PluginViewPanelRef | undefined;
  setActiveGroup(groupId: string): void;
  removePanel(id: string): void;
  maximizeGroup(groupId: string): void;
  exitMaximized(): void;
  getMaximizedGroup(): string | undefined;
  closeMobileDrawers(): void;
  openEditor(
    kind: string,
    input: unknown,
    opts?: { readonly id?: string; readonly position?: PluginViewPanelPosition; readonly activate?: boolean },
  ): PluginViewPanelRef | undefined;
  /** Show a view of a side bar (opening the bar); false when there is no such view. */
  revealView?(viewId: string): boolean;
  onDidLayoutChange: Event<void>;
}

export interface LivePluginViewHostHandle {
  setVisible(visible: boolean): void;
  detachToPark(): void;
  dispose(): void;
}

interface ParkedViewRecord {
  readonly panelId: string;
  readonly input: GatewayPluginViewEditorInput;
  readonly host: LivePluginViewHostHandle;
}

interface MobileReturnState {
  readonly prevPanelId?: string;
  readonly prevScrollTop?: number;
  readonly scrollSelector?: string;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalizeValue(v);
    }
    return out;
  }
  return value;
}

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function canonicalPluginViewParams(params: Record<string, unknown> | undefined): string {
  if (!params || Object.keys(params).length === 0) return '';
  try {
    return JSON.stringify(canonicalizeValue(params));
  } catch {
    return '';
  }
}

export function pluginViewPanelId(input: {
  readonly plugin: string;
  readonly view: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  readonly key?: string;
}): string {
  let id = `${GATEWAY_PLUGIN_VIEW_EDITOR_KIND}:${input.plugin}:${input.view}`;
  if (input.topic) id += `:t=${input.topic}`;
  if (input.key) return `${id}:k=${input.key.length <= 64 ? input.key : fnv1aHex(input.key)}`;
  const encodedParams = canonicalPluginViewParams(input.params);
  if (encodedParams) {
    id += encodedParams.length <= 64 ? `:p=${encodedParams}` : `:ph=${fnv1aHex(encodedParams)}`;
  }
  return id;
}

function findTopicPanel(groups: readonly DockGroupLike[]): { panelId: string; groupId: string } | null {
  for (const group of groups) {
    for (const tab of group.getPanels()) {
      if (tab.componentName === 'editor:topic') {
        return { panelId: tab.id, groupId: group.id };
      }
    }
  }
  return null;
}

export function resolvePluginViewPosition(
  dock: PluginViewDockAdapter,
  mode?: PluginViewPlacementMode,
): PluginViewPanelPosition | undefined {
  const activeGroup = dock.getActiveGroupId();
  const inActiveGroup: PluginViewPanelPosition | undefined = activeGroup
    ? { group: activeGroup, direction: 'within' }
    : undefined;
  if (mode === 'tab' || mode === 'fullscreen' || dock.isSolo() || dock.getMode() !== 'desktop') {
    return inActiveGroup;
  }
  const editorWidth = dock.getEditorWidth();
  if (editorWidth > 0 && editorWidth < MIN_PLUGIN_VIEW_SPLIT_WIDTH) {
    return inActiveGroup;
  }
  const groups = dock.getGroups();
  const topic = findTopicPanel(groups);
  if (!topic) {
    return inActiveGroup;
  }
  const rightGroup = groups.find((g) => g.id !== topic.groupId);
  if (rightGroup) {
    return { group: rightGroup.id, direction: 'within' };
  }
  return { referencePanel: topic.panelId, direction: 'right' };
}

function capturePanelScroll(doc: Document): { scrollTop: number; selector: string } | null {
  const selectors = ['.wb-topic-editor:not([hidden]) .log', '.wb-topic-editor:not([hidden]) .wb-topic-log'];
  for (const selector of selectors) {
    const el = doc.querySelector<HTMLElement>(selector);
    if (el && el.scrollTop > 0) {
      return { scrollTop: el.scrollTop, selector };
    }
  }
  return null;
}

function isPluginViewHistoryState(state: unknown): state is { readonly wbPluginView: string } {
  return Boolean(
    state &&
      typeof state === 'object' &&
      typeof (state as { readonly wbPluginView?: unknown }).wbPluginView === 'string',
  );
}

function toEditorInput(req: OpenPluginViewRequest): GatewayPluginViewEditorInput {
  return {
    plugin: req.plugin,
    view: req.view,
    ...(req.title ? { title: req.title } : {}),
    ...(req.topic ? { topic: req.topic } : {}),
    ...(req.params ? { params: req.params } : {}),
    ...(req.key ? { key: req.key } : {}),
  };
}

export interface PluginViewPlacementOptions {
  /** Where a plugin's view shows, from its manifest; unknown views are taken for page views. */
  readonly placeOf?: (plugin: string, view: string) => 'page' | 'topic' | 'side' | undefined;
}

export class PluginViewPlacementController implements Disposable {
  private readonly _dock: PluginViewDockAdapter;
  private readonly _doc: Document;
  private readonly _win: Window;
  private readonly _opts: PluginViewPlacementOptions;
  /** Topic views of a topic that is not in front: brought back when it is. */
  private readonly _parked = new Map<string, ParkedViewRecord>();
  /** Closed page views, oldest first (`MAX_KEPT_PLUGIN_VIEWS`). */
  private readonly _kept = new Map<string, ParkedViewRecord>();
  private readonly _fromSide = new Map<string, string>();
  private readonly _parkingIds = new Set<string>();
  private readonly _fullscreenPanels = new Set<string>();
  private readonly _liveHosts = new Map<string, { input: GatewayPluginViewEditorInput; host: LivePluginViewHostHandle }>();
  private readonly _mobileReturn = new Map<string, MobileReturnState>();
  private _activeTopicId = '';
  private _historyPanelId: string | null = null;
  private _historyTimer: ReturnType<typeof setTimeout> | null = null;
  private _ignoringPopstate = false;
  private _disposed = false;
  private readonly _onPopState: () => void;

  constructor(dock: PluginViewDockAdapter, doc: Document, win: Window, opts: PluginViewPlacementOptions = {}) {
    this._dock = dock;
    this._doc = doc;
    this._win = win;
    this._opts = opts;
    this._onPopState = () => {
      if (this._disposed) return;
      if (this._ignoringPopstate) {
        this._ignoringPopstate = false;
        return;
      }
      if (this._historyPanelId && !isPluginViewHistoryState(this._win.history?.state)) {
        const panelId = this._historyPanelId;
        this._historyPanelId = null;
        this.closeView(panelId, { fromPopstate: true });
      }
    };
    this._win.addEventListener('popstate', this._onPopState);
  }

  openView(req: OpenPluginViewRequest): PluginViewPanelRef | undefined {
    if (this._disposed) return undefined;
    const input = toEditorInput(req);
    const place = this._opts.placeOf?.(req.plugin, req.view);
    if (place === 'side') {
      this._dock.revealView?.(pluginSideViewId(req.plugin, req.view));
      return undefined;
    }
    if (req.mode === 'new-tab') {
      openPluginViewNewTab(this._win, input);
      return undefined;
    }

    const id = pluginViewPanelId(input);
    if (req.fromSide) this._fromSide.set(id, req.fromSide);
    else this._fromSide.delete(id);
    const existing = this._dock.getPanel(id);
    if (existing) return this._bringForward(id, existing, input, req.mode);

    this._recordMobileReturnIfNeeded(id);
    const position = resolvePluginViewPosition(this._dock, req.mode);
    const ref = this._dock.openEditor(GATEWAY_PLUGIN_VIEW_EDITOR_KIND, input, { id, position });
    if (ref) this._maximizeIfRequested(ref.group, id, req.mode);
    this._pushMobileHistoryIfNeeded(id);
    return ref;
  }

  /** An open panel comes forward; with other params it takes them where it is (the editor tells its view). */
  private _bringForward(
    id: string,
    existing: PluginViewPanelRef,
    input: GatewayPluginViewEditorInput,
    mode: PluginViewPlacementMode | undefined,
  ): PluginViewPanelRef {
    this._recordMobileReturnIfNeeded(id);
    const live = this._liveHosts.get(id);
    const paramsChanged = canonicalPluginViewParams(live?.input.params) !== canonicalPluginViewParams(input.params);
    const ref = paramsChanged ? (this._dock.openEditor(GATEWAY_PLUGIN_VIEW_EDITOR_KIND, input, { id }) ?? existing) : existing;
    if (!paramsChanged) existing.focus();
    if (typeof ref.group === 'string') {
      this._dock.setActiveGroup(ref.group);
      this._maximizeIfRequested(ref.group, id, mode);
    }
    this._dock.closeMobileDrawers();
    this._pushMobileHistoryIfNeeded(id);
    return ref;
  }

  private _maximizeIfRequested(
    group: string | undefined,
    panelId: string,
    mode: PluginViewPlacementMode | undefined,
  ): void {
    if (mode !== 'fullscreen' || this._dock.isSolo() || this._dock.getMode() === 'mobile') return;
    if (typeof group !== 'string') return;
    this._fullscreenPanels.add(panelId);
    this._dock.maximizeGroup(group);
  }

  private _exitFullscreenAfterClose(panelId: string, wasFullscreen: boolean): void {
    const tracked = this._fullscreenPanels.delete(panelId);
    if (!wasFullscreen && !tracked) return;
    if (!this._dock.getMaximizedGroup()) return;
    const activePanel = this._dock.getActiveGroupPanel();
    if (!activePanel || !this._fullscreenPanels.has(activePanel)) {
      this._dock.exitMaximized();
    }
  }

  openInNewTab(input: GatewayPluginViewEditorInput): boolean {
    return openPluginViewNewTab(this._win, input);
  }

  isFullscreen(panelId: string): boolean {
    const panel = this._dock.getPanel(panelId);
    if (!panel || typeof panel.group !== 'string') return false;
    return this._dock.getMaximizedGroup() === panel.group;
  }

  toggleFullscreen(panelId: string): boolean {
    if (this._dock.isSolo() || this._dock.getMode() === 'mobile') return false;
    const panel = this._dock.getPanel(panelId);
    if (!panel || typeof panel.group !== 'string') return false;
    if (this._dock.getMaximizedGroup() === panel.group) {
      this._dock.exitMaximized();
      return false;
    }
    this._dock.maximizeGroup(panel.group);
    return true;
  }

  exitFullscreen(): boolean {
    const maxGroup = this._dock.getMaximizedGroup();
    if (!maxGroup) return false;
    const group = this._dock.getGroups().find((g) => g.id === maxGroup);
    const hasPluginView = group?.getPanels().some((p) => p.componentName === `editor:${GATEWAY_PLUGIN_VIEW_EDITOR_KIND}`);
    if (!hasPluginView) return false;
    this._dock.exitMaximized();
    return true;
  }

  closeView(panelId: string, opts?: { readonly fromPopstate?: boolean }): void {
    this._parkingIds.delete(panelId);
    const parked = this._parked.get(panelId);
    if (parked) {
      this._parked.delete(panelId);
      parked.host.dispose();
    }
    const mobileReturn = this._mobileReturn.get(panelId);
    this._mobileReturn.delete(panelId);
    const fromSide = this._fromSide.get(panelId);
    this._fromSide.delete(panelId);
    this._leaveHistory(panelId, opts?.fromPopstate === true);
    const wasFullscreen = this.isFullscreen(panelId);
    if (this._dock.getPanel(panelId)) this._dock.removePanel(panelId);
    this._exitFullscreenAfterClose(panelId, wasFullscreen);
    if (this._dock.getMode() !== 'mobile' || this._dock.isSolo()) return;
    if (fromSide) {
      const plugin = panelId.split(':')[1] ?? '';
      if (this._dock.revealView?.(pluginSideViewId(plugin, fromSide))) return;
    }
    if (mobileReturn?.prevPanelId) this._returnTo(mobileReturn);
  }

  private _leaveHistory(panelId: string, fromPopstate: boolean): void {
    if (this._historyTimer !== null) {
      clearTimeout(this._historyTimer);
      this._historyTimer = null;
    }
    if (fromPopstate || this._historyPanelId !== panelId) return;
    this._historyPanelId = null;
    if (isPluginViewHistoryState(this._win.history?.state) && this._win.history.state.wbPluginView === panelId) {
      this._ignoringPopstate = true;
      this._win.history.back();
    }
  }

  /** On a phone, back from a view lands on the panel it was opened from, scrolled where it was. */
  private _returnTo(mobileReturn: MobileReturnState): void {
    const prev = mobileReturn.prevPanelId ? this._dock.getPanel(mobileReturn.prevPanelId) : undefined;
    if (!prev) return;
    prev.focus();
    const { scrollSelector, prevScrollTop } = mobileReturn;
    if (!scrollSelector || !prevScrollTop) return;
    const restore = (): void => {
      const el = this._doc.querySelector<HTMLElement>(scrollSelector);
      if (el) el.scrollTop = prevScrollTop;
    };
    if (typeof this._win.requestAnimationFrame === 'function') this._win.requestAnimationFrame(restore);
    else restore();
  }

  registerLiveHost(panelId: string, input: GatewayPluginViewEditorInput, host: LivePluginViewHostHandle): void {
    this._liveHosts.set(panelId, { input, host });
  }

  unregisterLiveHost(panelId: string, host: LivePluginViewHostHandle): void {
    if (this._liveHosts.get(panelId)?.host === host) {
      this._liveHosts.delete(panelId);
    }
  }

  adoptParkedHost(panelId: string): LivePluginViewHostHandle | null {
    const rec = this._parked.get(panelId) ?? this._kept.get(panelId);
    if (!rec) return null;
    this._parked.delete(panelId);
    this._kept.delete(panelId);
    return rec.host;
  }

  /**
   * A view's panel went away: a topic view whose topic left the front is parked until it is back, any
   * other is kept mounted, off screen, so opening it again shows it as it was; past
   * `MAX_KEPT_PLUGIN_VIEWS` the oldest is ended.
   */
  release(panelId: string, input: GatewayPluginViewEditorInput, host: LivePluginViewHostHandle): void {
    this.unregisterLiveHost(panelId, host);
    if (this._disposed) {
      host.dispose();
      return;
    }
    host.setVisible(false);
    host.detachToPark();
    if (this._parkingIds.has(panelId)) {
      this._parked.set(panelId, { panelId, input, host });
      return;
    }
    this._exitFullscreenAfterClose(panelId, false);
    this._kept.get(panelId)?.host.dispose();
    this._kept.delete(panelId);
    this._kept.set(panelId, { panelId, input, host });
    while (this._kept.size > MAX_KEPT_PLUGIN_VIEWS) {
      const [oldest, rec] = this._kept.entries().next().value as [string, ParkedViewRecord];
      this._kept.delete(oldest);
      rec.host.dispose();
    }
  }

  keptCount(): number {
    return this._kept.size;
  }

  isParking(panelId: string): boolean {
    return this._parkingIds.has(panelId);
  }

  parkedCount(): number {
    return this._parked.size;
  }

  syncActiveTopic(topicId: string): void {
    if (this._disposed || !topicId || this._dock.isSolo()) return;
    if (this._activeTopicId === topicId) return;
    this._activeTopicId = topicId;

    // 1. Park the open views of other topics: their panels go, the views stay mounted (`release`).
    for (const [panelId, entry] of [...this._liveHosts.entries()]) {
      const viewTopic = entry.input.topic;
      if (!viewTopic || viewTopic === topicId) continue;
      if (!this._dock.getPanel(panelId)) continue;
      this._parkingIds.add(panelId);
      try {
        this._dock.removePanel(panelId);
        if (!this._parked.has(panelId)) {
          entry.host.setVisible(false);
          entry.host.detachToPark();
          this._parked.set(panelId, { panelId, input: entry.input, host: entry.host });
        }
      } finally {
        this._parkingIds.delete(panelId);
      }
    }

    // 2. Restore any parked views belonging to the newly active topic.
    const toRestore = [...this._parked.values()].filter((rec) => rec.input.topic === topicId);
    for (const rec of toRestore) {
      this.openView(rec.input);
    }
  }

  disposeTopicViews(topicId: string): void {
    for (const [panelId, rec] of [...this._parked.entries()]) {
      if (rec.input.topic === topicId) {
        this._parked.delete(panelId);
        rec.host.dispose();
      }
    }
  }

  isMobile(): boolean {
    return this._dock.getMode() === 'mobile';
  }

  isSolo(): boolean {
    return this._dock.isSolo();
  }

  onDidLayoutChange(listener: () => void): Disposable {
    return this._dock.onDidLayoutChange(listener);
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    if (this._historyTimer !== null) {
      clearTimeout(this._historyTimer);
      this._historyTimer = null;
    }
    this._win.removeEventListener('popstate', this._onPopState);
    for (const rec of [...this._parked.values(), ...this._kept.values()]) {
      rec.host.dispose();
    }
    this._parked.clear();
    this._kept.clear();
    this._fromSide.clear();
    this._liveHosts.clear();
    this._parkingIds.clear();
    this._fullscreenPanels.clear();
    this._mobileReturn.clear();
  }

  private _recordMobileReturnIfNeeded(panelId: string): void {
    if (this._dock.getMode() !== 'mobile' || this._dock.isSolo()) return;
    const activePanelId = this._dock.getActiveGroupPanel();
    if (!activePanelId || activePanelId === panelId) return;
    const scroll = capturePanelScroll(this._doc);
    this._mobileReturn.set(panelId, {
      prevPanelId: activePanelId,
      ...(scroll ? { prevScrollTop: scroll.scrollTop, scrollSelector: scroll.selector } : {}),
    });
  }

  private _pushMobileHistoryIfNeeded(panelId: string): void {
    if (this._dock.getMode() !== 'mobile' || this._dock.isSolo()) return;
    if (!this._win.history) return;
    if (this._historyTimer !== null) {
      clearTimeout(this._historyTimer);
      this._historyTimer = null;
    }
    const push = (): void => {
      if (this._disposed || this._dock.getMode() !== 'mobile') return;
      if (!this._dock.getPanel(panelId)) return;
      if (isPluginViewHistoryState(this._win.history.state) && this._win.history.state.wbPluginView === panelId) {
        this._historyPanelId = panelId;
        return;
      }
      const cur =
        this._win.history.state && typeof this._win.history.state === 'object'
          ? (this._win.history.state as Record<string, unknown>)
          : {};
      this._win.history.pushState({ ...cur, wbPluginView: panelId }, '');
      this._historyPanelId = panelId;
    };
    // If a mobile drawer just closed via history.back(), push after its async popstate settles.
    const state = this._win.history.state as { readonly wbDrawer?: unknown } | null;
    if (state && typeof state === 'object' && state.wbDrawer === true) {
      this._historyTimer = setTimeout(() => {
        this._historyTimer = null;
        push();
      }, 60);
    } else {
      push();
    }
  }
}

/**
 * Unified helper for opening a gateway plugin view from any entry (A2a entries, cards, plugin detail page).
 * Routes through `gateway-plugins.openView` so lazy-loaded plugin code activates on demand.
 */
export function openPluginView(
  ctx: Pick<PluginContext, 'commands'>,
  req: OpenPluginViewRequest,
): Promise<unknown> {
  return ctx.commands.execute(CMD_GATEWAY_PLUGINS_OPEN_VIEW, req);
}
