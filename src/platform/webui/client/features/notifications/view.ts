import { icon } from '../../../icons.js';
import { addDisposableListener } from '../../base/dom.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore } from '../../base/lifecycle.js';
import {
  createActionBar,
  createNotice,
  createSidebarActionBarHost,
  renderEmptyState,
  type ActionBarController,
  type ActionItem,
  type NoticeController,
  type SidebarActionBarHost,
} from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';
import type { ViewContribution } from '../../plugins/api.js';
import type { NotificationsStore } from './store.js';
import type { NotificationGroup, NotificationItem } from './types.js';

type PanelComponent = ReturnType<ViewContribution['component']>;
type PanelInitContext = Parameters<PanelComponent['init']>[1];

export interface NotificationsViewOptions {
  readonly doc: Document;
  readonly formatAgo: (at: number) => string;
  readonly onRefresh: () => void;
}

function renderItem(item: NotificationItem, fresh: boolean, formatAgo: (at: number) => string): TemplateResult {
  const meta = [formatAgo(item.at), item.meta].filter(Boolean).join(' · ');
  if (item.onClick) {
    return html`<button
      type="button"
      class=${`fh-notif-item fh-notif-item--action${fresh ? ' is-new' : ''}`}
      data-notification=${item.id}
      @click=${item.onClick}
    >
      <span class="fh-notif-title">${item.title}</span>
      ${meta ? html`<small class="fh-notif-meta">${meta}</small>` : nothing}
    </button>`;
  }
  return html`<div class=${`fh-notif-item${fresh ? ' is-new' : ''}`} data-notification=${item.id}>
    <span class="fh-notif-title">${item.title}</span>
    ${meta ? html`<small class="fh-notif-meta">${meta}</small>` : nothing}
  </div>`;
}

function renderGroup(
  group: NotificationGroup,
  seen: ReadonlySet<string> | null,
  formatAgo: (at: number) => string,
): TemplateResult {
  return html`<section class="fh-notif-group" data-group=${group.id}>
    <div class="fh-notif-group-title">${group.title}</div>
    ${group.items.map((item) => renderItem(item, seen !== null && !seen.has(item.id), formatAgo))}
  </section>`;
}

/**
 * The right side's notifications. While it is in front, whatever it shows counts as seen; the items
 * that were new when it came into view keep their mark until it is closed, so a glance still tells
 * what arrived.
 */
export class NotificationsView implements PanelComponent {
  readonly element: HTMLElement;
  private readonly _store: NotificationsStore;
  private readonly _opts: NotificationsViewOptions;
  private readonly _body: HTMLElement;
  private readonly _notice: NoticeController;
  private readonly _actionBar: ActionBarController;
  private readonly _disposables = new DisposableStore();
  private _actionBarHost: SidebarActionBarHost | null = null;
  private _visible = false;
  private _openSeen: ReadonlySet<string> | null = null;
  private _disposed = false;

  constructor(store: NotificationsStore, opts: NotificationsViewOptions) {
    this._store = store;
    this._opts = opts;
    const doc = opts.doc;
    this.element = doc.createElement('div');
    this.element.className = 'fh-notifications-view';
    this._notice = createNotice({ tone: 'err', message: '' }, doc);
    this._notice.dismiss();
    this._disposables.add(this._notice);
    this._body = doc.createElement('div');
    this._body.className = 'fh-notifications-body';
    this._body.tabIndex = -1;
    this.element.append(this._notice.el, this._body);
    this._actionBar = createActionBar(
      { compact: true, ariaLabel: tr('notifications.title'), items: this._actionItems(false) },
      doc,
    );
    this._disposables.add(this._actionBar);
  }

  init(_params: unknown, ctx: PanelInitContext): void {
    this._actionBarHost?.dispose();
    this._actionBarHost = createSidebarActionBarHost({
      viewEl: this.element,
      actionBarEl: this._actionBar.el,
      api: ctx.api,
    });
    this._disposables.add(this._actionBarHost);
    this._disposables.add(this._store.onDidChange(() => this._paint()));
    this._disposables.add(
      ctx.api.onDidVisibilityChange((visible) => {
        const opened = visible && !this._visible;
        this._visible = visible;
        if (opened) this._open();
      }),
    );
    this._disposables.add(
      addDisposableListener(this._opts.doc, 'visibilitychange', () => {
        this._markSeenIfShown();
      }),
    );
    this._visible = ctx.api.isVisible ?? true;
    if (this._visible) this._open();
    this._paint();
  }

  focus(): void {
    this._body.focus();
  }

  refreshLocale(): void {
    this._actionBar.update(this._actionItems(this._store.snapshot().loading));
    this._paint();
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._disposables.dispose();
    render(nothing, this._body);
    this.element.remove();
  }

  private _open(): void {
    this._openSeen = this._store.seen();
    this._markSeenIfShown();
    void this._store.load();
  }

  private _markSeenIfShown(): void {
    if (this._visible && this._opts.doc.visibilityState !== 'hidden') this._store.markSeen();
  }

  private _actionItems(loading: boolean): ActionItem[] {
    return [
      {
        id: 'notifications.refresh',
        icon: icon('refresh'),
        title: tr('notifications.refresh'),
        ariaLabel: tr('notifications.refresh'),
        variant: 'ghost',
        disabled: loading,
        onClick: () => this._opts.onRefresh(),
      },
    ];
  }

  private _paint(): void {
    if (this._disposed) return;
    const snap = this._store.snapshot();
    this._actionBar.update(this._actionItems(snap.loading));
    this._actionBarHost?.sync();
    if (snap.error) {
      this._notice.update({
        tone: 'err',
        message: tr('notifications.loadFailed', { err: snap.error }),
        dismissible: true,
        onDismiss: () => this._store.clearError(),
      });
    } else {
      this._notice.dismiss();
    }
    if (this._visible && this._openSeen === null) this._openSeen = this._store.seen();
    const body =
      snap.groups.length > 0
        ? html`${snap.groups.map((g) => renderGroup(g, this._openSeen, this._opts.formatAgo))}`
        : snap.loaded
          ? renderEmptyState({ icon: icon('bell'), title: tr('notifications.empty') })
          : nothing;
    render(body, this._body);
    this._markSeenIfShown();
  }
}
