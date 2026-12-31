import {
  resolveLocalizedText,
  sameLocalizedText,
  type LocalizedText,
} from '../../../../../core/localized-text.js';
import type {
  GatewayPluginEntryActionResult,
  GatewayPluginEntryBadge,
  GatewayPluginResolvedEntry,
} from '../../../../workbench.js';
import { type Disposable, DisposableStore, toDisposable } from '../../base/lifecycle.js';
import { getLocale, onLocaleChange, t as tr } from '../../i18n/index.js';
import type { PluginContext, TopicInfo } from '../../plugins/api.js';
import { ApiError } from '../../services/api.js';
import type { GatewayPluginsShellState } from './shell-state.js';
import {
  GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
  pluginSideViewId,
  type GatewayPluginViewEditorInput,
  type GatewayPluginsPluginDeps,
} from './types.js';
import { openPluginView, pluginViewPanelId } from './view-placement.js';

const ENTRY_ID_PREFIX = 'gw-plugin-entry:';
const ACTIVITY_ORDER_BASE = 110;
const MENU_ORDER_BASE = 500;
const MAX_ACTIVITY_TITLE = 32;
const MAX_MENU_TITLE = 40;
const MAX_NOTICE_TEXT = 160;

export function truncateEntryText(raw: string, maxLen = MAX_MENU_TITLE): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  if (chars.length <= maxLen) return cleaned;
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('')}…`;
}

function entryKey(entry: GatewayPluginResolvedEntry): string {
  return `${ENTRY_ID_PREFIX}${entry.pluginId}:${entry.id}`;
}

function resolveTopicTitle(entry: GatewayPluginResolvedEntry, topicId: string | undefined): LocalizedText {
  if (topicId && entry.topics?.[topicId]?.title) {
    return entry.topics[topicId].title;
  }
  return entry.title;
}

function displayEntryTitle(title: LocalizedText, maxLen: number): string {
  return truncateEntryText(resolveLocalizedText(title, getLocale()), maxLen);
}

function isTopicEntryVisible(entry: GatewayPluginResolvedEntry, topicId: string): boolean {
  const state = entry.topics?.[topicId];
  if (state !== undefined) return state.visible;
  return entry.visible;
}

function resolveTopicBadge(entry: GatewayPluginResolvedEntry, topicId: string): GatewayPluginEntryBadge {
  const state = entry.topics?.[topicId];
  if (state && state.badge !== undefined) return state.badge;
  return entry.badge;
}

function extractTopicId(target: unknown): string | undefined {
  if (!target || typeof target !== 'object') return undefined;
  const rec = target as Record<string, unknown>;
  if (typeof rec.id === 'string' && rec.id) return rec.id;
  if (typeof rec.topicId === 'string' && rec.topicId) return rec.topicId;
  return undefined;
}

function extractMessageTarget(target: unknown): { readonly topicId: string; readonly messageKey: string } | undefined {
  if (!target || typeof target !== 'object') return undefined;
  const rec = target as Record<string, unknown>;
  if (typeof rec.topicId !== 'string' || !rec.topicId) return undefined;
  if (typeof rec.messageKey !== 'string' || !rec.messageKey) return undefined;
  return { topicId: rec.topicId, messageKey: rec.messageKey };
}

function noopPanel() {
  return {
    element: document.createElement('div'),
    init(): void {},
    dispose(): void {},
  };
}

function extractApiErrorInfo(err: unknown): { readonly code?: string; readonly error?: string } {
  if (err instanceof ApiError && err.body && typeof err.body === 'object') {
    const rec = err.body as Record<string, unknown>;
    return {
      code: typeof rec.code === 'string' ? rec.code : undefined,
      error: typeof rec.error === 'string' ? rec.error : undefined,
    };
  }
  return {};
}

interface ResolvedEntriesResponse {
  readonly ok?: boolean;
  readonly entries?: readonly GatewayPluginResolvedEntry[];
}

export class GatewayPluginEntriesController implements Disposable {
  private readonly _subs = new DisposableStore();
  private readonly _entrySubs = new DisposableStore();
  private readonly _menuSubs = new DisposableStore();
  /** Kept across refreshes: dropping a side view closes its panel, and a badge changing must not. */
  private readonly _sideViews = new Map<string, { readonly sub: Disposable; title: LocalizedText }>();
  private _sideRenamed = false;
  private _entries: readonly GatewayPluginResolvedEntry[] = [];
  private _sig = '';
  private _seq = 0;
  private _disposed = false;

  constructor(
    private readonly _ctx: PluginContext,
    private readonly _shellState: GatewayPluginsShellState,
    private readonly _deps: GatewayPluginsPluginDeps = {},
  ) {
    this._subs.add(this._entrySubs);
    this._subs.add(this._menuSubs);
    this._subs.add(toDisposable(() => this._keepSideViews(new Set())));
    this._subs.add(toDisposable(onLocaleChange(() => this._refreshMenuRegistrations())));
    this._subs.add(
      this._shellState.onDidChange(() => {
        if (!this._shellState.hasDeclaredEntries()) {
          this._clearRegistrations();
          return;
        }
        void this.refresh();
      }),
    );
    this._subs.add(
      this._ctx.events.on('gatewayPlugins.entriesChanged', () => {
        if (!this._shellState.hasDeclaredEntries()) {
          this._clearRegistrations();
          return;
        }
        void this.refresh();
      }),
    );
    this._subs.add(
      this._ctx.events.on('stream.state', ({ state }) => {
        if (state === 'open' && this._shellState.hasDeclaredEntries()) {
          void this.refresh();
        }
      }),
    );
    if (this._shellState.hasDeclaredEntries()) {
      void this.refresh();
    }
  }

  entries(): readonly GatewayPluginResolvedEntry[] {
    return this._entries;
  }

  async refresh(): Promise<void> {
    if (this._disposed) return;
    if (!this._shellState.hasDeclaredEntries()) {
      this._clearRegistrations();
      return;
    }
    const seq = ++this._seq;
    try {
      const res = await this._ctx.api.get<ResolvedEntriesResponse>('/api/gateway-plugins/entries');
      if (this._disposed || seq !== this._seq) return;
      const list = Array.isArray(res?.entries) ? res.entries : [];
      this._applyEntries(list);
    } catch {
      // Keep last known entries on transient network errors; stale clicks handle errors explicitly.
    }
  }

  private _clearRegistrations(): void {
    this._seq++;
    if (this._entries.length === 0 && this._sig === '') return;
    this._entries = [];
    this._sig = '';
    this._entrySubs.clear();
    this._menuSubs.clear();
    this._keepSideViews(new Set());
    this._deps.onBadgeChange?.();
  }

  private _keepSideViews(wanted: ReadonlySet<string>): void {
    for (const [id, rec] of [...this._sideViews]) {
      if (wanted.has(id)) continue;
      this._sideViews.delete(id);
      rec.sub.dispose();
    }
  }

  private _applyEntries(entries: readonly GatewayPluginResolvedEntry[]): void {
    const nextSig = JSON.stringify(entries);
    if (nextSig === this._sig) return;
    this._sig = nextSig;
    this._entries = entries;
    this._entrySubs.clear();
    this._menuSubs.clear();

    let activityIdx = 0;
    let menuIdx = 0;
    const sideViews = new Set<string>();
    for (const entry of entries) {
      if (entry.where === 'activity' && entry.place === 'side' && entry.view) {
        if (entry.visible) this._registerSideView(entry, activityIdx++, sideViews);
        continue;
      }
      if (entry.where === 'activity') {
        if (entry.visible) this._registerActivity(entry, activityIdx++);
      } else if (entry.where === 'topic-tool') {
        this._registerTopicTool(entry);
      } else if (entry.where === 'topic-menu') {
        this._registerTopicMenu(entry, menuIdx++);
      } else if (entry.where === 'message-menu') {
        this._registerMessageMenu(entry, menuIdx++);
      }
    }
    this._keepSideViews(sideViews);
    if (this._sideRenamed) {
      this._sideRenamed = false;
      this._deps.refreshViewTitles?.();
    }
    this._deps.onBadgeChange?.();
  }

  private _refreshMenuRegistrations(): void {
    this._menuSubs.clear();
    let menuIdx = 0;
    for (const entry of this._entries) {
      if (entry.where === 'topic-menu') {
        this._registerTopicMenu(entry, menuIdx++);
      } else if (entry.where === 'message-menu') {
        this._registerMessageMenu(entry, menuIdx++);
      }
    }
  }

  private _registerActivity(entry: GatewayPluginResolvedEntry, idx: number): void {
    const id = entryKey(entry);
    this._entrySubs.add(
      this._ctx.activity.register({
        id,
        title: () => displayEntryTitle(entry.title, MAX_ACTIVITY_TITLE),
        icon: entry.icon,
        view: id,
        order: ACTIVITY_ORDER_BASE + idx,
        badge: () => entry.badge,
        onClick: () => {
          void this._activateEntry(entry);
        },
      }),
    );
  }

  /** A side view: its button on the right edge reveals it in the right side bar, as a built-in one would. */
  private _registerSideView(entry: GatewayPluginResolvedEntry, idx: number, registered: Set<string>): void {
    const sideView = this._deps.sideView;
    if (!sideView || !entry.view) return;
    const viewId = pluginSideViewId(entry.pluginId, entry.view);
    const title = entry.title;
    const input: GatewayPluginViewEditorInput = { plugin: entry.pluginId, view: entry.view, title };
    registered.add(viewId);
    const kept = this._sideViews.get(viewId);
    if (kept) {
      if (!sameLocalizedText(kept.title, title)) {
        kept.title = title;
        this._sideRenamed = true;
      }
    } else {
      const sub = this._ctx.views.register({
        id: viewId,
        title: () => displayEntryTitle(this._sideViews.get(viewId)?.title ?? title, MAX_ACTIVITY_TITLE),
        icon: entry.icon,
        part: 'secondary',
        component: () => sideView(input),
      });
      this._sideViews.set(viewId, { sub, title });
    }
    this._entrySubs.add(
      this._ctx.activity.register({
        id: entryKey(entry),
        title: () => displayEntryTitle(this._sideViews.get(viewId)?.title ?? title, MAX_ACTIVITY_TITLE),
        icon: entry.icon,
        view: viewId,
        order: ACTIVITY_ORDER_BASE + idx,
        badge: () => entry.badge,
      }),
    );
  }

  private _registerTopicTool(entry: GatewayPluginResolvedEntry): void {
    const id = entryKey(entry);
    this._entrySubs.add(
      this._ctx.topicTools.register({
        id,
        title: () => displayEntryTitle(entry.title, MAX_ACTIVITY_TITLE),
        titleForTopic: (topic: TopicInfo) => displayEntryTitle(resolveTopicTitle(entry, topic.id), MAX_ACTIVITY_TITLE),
        icon: entry.icon,
        defaultPart: 'panel',
        available: (topic: TopicInfo) => isTopicEntryVisible(entry, topic.id),
        badge: (topic: TopicInfo) => resolveTopicBadge(entry, topic.id),
        component: noopPanel,
        onClick: (topic: TopicInfo) => {
          void this._activateEntry(entry, { topicId: topic.id });
        },
      }),
    );
  }

  private _registerTopicMenu(entry: GatewayPluginResolvedEntry, idx: number): void {
    const id = entryKey(entry);
    this._menuSubs.add(
      this._ctx.menus.register('topic.row', {
        id,
        label: displayEntryTitle(entry.title, MAX_MENU_TITLE),
        icon: entry.icon,
        group: 'gateway-plugins',
        order: MENU_ORDER_BASE + idx,
        when: (target) => {
          const topicId = extractTopicId(target);
          return Boolean(topicId && isTopicEntryVisible(entry, topicId));
        },
        run: (target) => {
          const topicId = extractTopicId(target);
          if (topicId) void this._activateEntry(entry, { topicId });
        },
      }),
    );
  }

  private _registerMessageMenu(entry: GatewayPluginResolvedEntry, idx: number): void {
    const id = entryKey(entry);
    this._menuSubs.add(
      this._ctx.menus.register('message', {
        id,
        label: displayEntryTitle(entry.title, MAX_MENU_TITLE),
        icon: entry.icon,
        group: 'gateway-plugins',
        order: MENU_ORDER_BASE + idx,
        when: (target) => {
          const msg = extractMessageTarget(target);
          return Boolean(msg && isTopicEntryVisible(entry, msg.topicId));
        },
        run: (target) => {
          const msg = extractMessageTarget(target);
          if (msg) void this._activateEntry(entry, msg);
        },
      }),
    );
  }

  private async _activateEntry(
    entry: GatewayPluginResolvedEntry,
    target?: { readonly topicId?: string; readonly messageKey?: string },
  ): Promise<void> {
    const pluginItem = this._shellState.plugins().find((p) => p.id === entry.pluginId);
    if (pluginItem && pluginItem.state !== 'running') {
      this._deps.notify?.(tr('gwPlugins.entryPluginStopped'));
      void this.refresh();
      return;
    }

    if (entry.view && !entry.action) {
      await this._openView({
        plugin: entry.pluginId,
        view: entry.view,
        title: resolveTopicTitle(entry, target?.topicId),
        ...(target?.topicId ? { topic: target.topicId } : {}),
      });
      return;
    }

    if (!entry.action) return;
    await this._invokeAction(entry, target);
  }

  private async _invokeAction(
    entry: GatewayPluginResolvedEntry,
    target?: { readonly topicId?: string; readonly messageKey?: string },
  ): Promise<void> {
    try {
      const res = await this._ctx.api.post<GatewayPluginEntryActionResult>('/api/gateway-plugins/entries/action', {
        plugin: entry.pluginId,
        entry: entry.id,
        ...(target?.topicId ? { topic: target.topicId } : {}),
        ...(target?.messageKey ? { message: target.messageKey } : {}),
      });
      if (!res || !res.ok) {
        this._handleActionFailure(res?.code, res?.error);
        return;
      }
      if (res.openView) {
        await this._openView({
          plugin: res.openView.plugin,
          view: res.openView.view,
          title: res.openView.title,
          ...(res.openView.topic ? { topic: res.openView.topic } : {}),
          ...(res.openView.params ? { params: res.openView.params } : {}),
        });
      } else if (res.message) {
        this._deps.notify?.(truncateEntryText(res.message, MAX_NOTICE_TEXT));
      }
    } catch (err) {
      const info = extractApiErrorInfo(err);
      this._handleActionFailure(info.code, info.error);
    }
  }

  private async _openView(input: GatewayPluginViewEditorInput): Promise<void> {
    if (this._deps.placement) {
      this._deps.placement.openView(input);
      return;
    }
    try {
      await openPluginView(this._ctx, input);
    } catch {
      if (this._disposed) return;
      this._ctx.editors.open(GATEWAY_PLUGIN_VIEW_EDITOR_KIND, input, { id: pluginViewPanelId(input) });
    }
  }

  private _handleActionFailure(code: string | undefined, error: string | undefined): void {
    if (code === 'plugin_not_running') {
      this._deps.notify?.(tr('gwPlugins.entryPluginStopped'));
      void this.refresh();
      return;
    }
    if (code === 'unknown_entry' || code === 'entry_not_visible') {
      this._deps.notify?.(tr('gwPlugins.entryUnavailable'));
      void this.refresh();
      return;
    }
    if (error) {
      this._deps.notify?.(tr('gwPlugins.entryActionFailed', { error: truncateEntryText(error, MAX_NOTICE_TEXT) }));
      return;
    }
    this._deps.notify?.(tr('gwPlugins.entryActionFailedGeneric'));
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._entries = [];
    this._sig = '';
    this._subs.dispose();
  }
}
