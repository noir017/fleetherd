import type { IteratePanelRow } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { addDisposableListener } from '../../base/dom.js';
import { DisposableStore } from '../../base/lifecycle.js';
import {
  createActionBar,
  createMenu,
  createSidebarActionBarHost,
  renderEmptyState,
  renderNotice,
  renderStatusDot,
  type ActionBarController,
  type MenuController,
  type SidebarActionBarHost,
  type StatusTone,
} from '../../components/index.js';
import { escapeAttrValue } from '../../components/shared.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import type { IterateActions } from './actions.js';
import type { IterateStore } from './store.js';
import type { IteratePanelComponent, IteratePanelInitContext, IteratePluginDeps } from './types.js';
import { iterateFor, iterateNeeds, iterateState, iterateWaiting, type IterateTone } from './words.js';

/** Times on the rows, and an iteration none of whose topics is left to say that it moved. */
const REFRESH_MS = 30_000;

export const TONE_DOT: Readonly<Record<IterateTone, { status: StatusTone; pulsing?: boolean }>> = {
  run: { status: 'ok', pulsing: true },
  wait: { status: 'live' },
  attn: { status: 'warn' },
  idle: { status: 'idle' },
};

/** What needs the person first, then what runs, then the rest; each as the daemon lists them. */
function ordered(rows: readonly IteratePanelRow[]): IteratePanelRow[] {
  const rank = (r: IteratePanelRow): number =>
    iterateNeeds(r) ? 0 : r.status === 'running' ? 1 : r.status === 'draft' ? 2 : r.status === 'paused' ? 3 : 4;
  return [...rows].sort((a, b) => rank(a) - rank(b));
}

export interface IterateViewController extends IteratePanelComponent {
  refreshLocale(): void;
}

class IterateView implements IterateViewController {
  readonly element: HTMLElement;
  private readonly _subs = new DisposableStore();
  private readonly _notice: HTMLElement;
  private readonly _list: HTMLElement;
  private readonly _bar: ActionBarController;
  private readonly _menu: MenuController;
  private _barHost: SidebarActionBarHost | null = null;
  private _menuId = '';
  private _visible = true;
  private readonly _doc: Document;
  private readonly _now: () => number;

  constructor(
    private readonly _ctx: PluginContext,
    private readonly _store: IterateStore,
    private readonly _actions: IterateActions,
    deps: IteratePluginDeps,
    private readonly _inFront: (row: IteratePanelRow) => boolean,
  ) {
    this._doc = deps.doc ?? document;
    this._now = deps.now ?? Date.now;
    this.element = this._doc.createElement('div');
    this.element.className = 'fh-schedules-view it-view';
    this._notice = this._doc.createElement('div');
    this._notice.className = 'fh-schedules-notice';
    this._list = this._doc.createElement('div');
    this._list.className = 'fh-schedules-body';
    this.element.append(this._notice, this._list);
    this._bar = this._subs.add(createActionBar({ items: [], compact: true, ariaLabel: tr('iter.title') }, this._doc));
    this._menu = this._subs.add(
      createMenu({ overlays: deps.overlays, doc: this._doc, win: deps.win ?? window, onClose: () => (this._menuId = '') }),
    );
    this._subs.add(this._store.onDidChange(() => this._paint()));
    // Also how a change of what is on screen is told.
    this._subs.add(
      this._ctx.events.on('topic.list', () => {
        if (this._visible) this._paint();
      }),
    );
    const timer = setInterval(() => {
      if (this._visible && this._doc.visibilityState !== 'hidden') void this._store.load();
    }, REFRESH_MS);
    this._subs.add({ dispose: () => clearInterval(timer) });
    this._subs.add(
      addDisposableListener(this._doc, 'visibilitychange', () => {
        if (this._visible && this._doc.visibilityState !== 'hidden') void this._store.load();
      }),
    );
  }

  init(_params: unknown, panelCtx: IteratePanelInitContext): void {
    this._barHost?.dispose();
    this._barHost = createSidebarActionBarHost({ viewEl: this.element, actionBarEl: this._bar.el, api: panelCtx.api });
    this._subs.add(this._barHost);
    this._subs.add(
      panelCtx.api.onDidVisibilityChange((visible) => {
        this._visible = visible;
        if (visible) void this._store.load();
      }),
    );
    this._paint();
    void this._store.load();
  }

  focus(): void {
    this.element.querySelector<HTMLElement>('button, [tabindex="0"]')?.focus();
  }

  refreshLocale(): void {
    this._paint();
  }

  dispose(): void {
    this._subs.dispose();
    render(nothing, this._notice);
    render(nothing, this._list);
    this.element.remove();
  }

  private _paint(): void {
    const { enabled, rows, problems, note } = this._store.list();
    const command = (id: string, glyph: string, title: string) => ({
      id: `iterate.${id}`,
      icon: glyph,
      title,
      ariaLabel: title,
      variant: 'ghost' as const,
      onClick: () => void this._ctx.commands.execute(`iterate.${id}`),
    });
    this._bar.update([
      command('refresh', icon('refresh'), tr('common.refresh')),
      ...(enabled ? [command('new', icon('plus'), tr('iter.new'))] : []),
    ]);
    this._barHost?.sync();
    this._notice.hidden = !note && problems.length === 0;
    render(
      html`${note ? renderNotice({ tone: 'warn', message: note }) : nothing}
      ${problems.length ? renderNotice({ tone: 'err', title: tr('iterate.damaged'), message: html`${problems.map((p) => html`<div>${p}</div>`)}` }) : nothing}`,
      this._notice,
    );
    render(this._body(enabled, rows, note), this._list);
    this._syncMenu();
  }

  private _body(enabled: boolean, rows: readonly IteratePanelRow[] | null, note: string | null): TemplateResult | typeof nothing {
    if (rows === null) return note ? nothing : html`<div class="sched-empty it-pad">${tr('common.loading')}</div>`;
    if (!enabled) return html`<div class="sched-empty it-pad">${tr('iterate.off')}</div>`;
    if (rows.length === 0) {
      return renderEmptyState({
        icon: icon('iterate'),
        title: tr('iterate.emptyTitle'),
        description: tr('iterate.emptyBody'),
        action: { label: tr('iter.new'), variant: 'primary', onClick: () => void this._ctx.commands.execute('iterate.new') },
      });
    }
    return html`<div class="fh-schedules-task-list">${ordered(rows).map((r) => this._row(r))}</div>`;
  }

  private _row(row: IteratePanelRow): TemplateResult {
    const now = this._now();
    const state = iterateState(row, now);
    const waiting = iterateWaiting(row);
    const place = `${row.project.host ? `${row.project.host}:` : ''}${row.project.dir}`;
    const idle = state.tone === 'idle';
    const go = (): void => this._actions.open(row.id);
    return html`<div
      class=${`topic-item sched-row it-row${this._inFront(row) ? ' on' : ''}${idle ? ' idle' : ''}`}
      role="button"
      tabindex="0"
      data-iterate=${row.id}
      title=${place}
      @click=${go}
      @keydown=${(ev: KeyboardEvent) => {
        // On a button in the row, the key is that button's.
        if (ev.target !== ev.currentTarget || (ev.key !== 'Enter' && ev.key !== ' ')) return;
        ev.preventDefault();
        go();
      }}
    >
      ${renderStatusDot(TONE_DOT[state.tone])}
      <span class="topic-main">
        <span class="topic-title">${row.name}</span>
        ${row.item
          ? html`<span class="topic-sub it-now"><b>${tr('iter.job', { n: row.item.n })}</b>${row.item.title}</span>`
          : nothing}
        <span class=${`topic-sub it-state is-${state.tone}`}>
          ${[state.text, iterateFor(row, now)].filter(Boolean).join(' · ')}
        </span>
        ${row.asks.length || waiting
          ? html`<span class="it-tags">
              ${row.asks.length ? html`<span class="it-tag is-ask">${tr('iterate.asks', { count: row.asks.length })}</span>` : nothing}
              ${waiting
                ? html`<button
                    type="button"
                    class="it-tag is-wait"
                    @click=${(ev: MouseEvent) => {
                      ev.stopPropagation();
                      this._actions.open(row.id, 'results');
                    }}
                  >${waiting}</button>`
                : nothing}
            </span>`
          : nothing}
      </span>
      <button
        type="button"
        class="topic-more"
        data-it-menu=${row.id}
        title=${tr('iter.more')}
        aria-label=${tr('iter.more')}
        aria-haspopup="menu"
        aria-expanded=${this._menuId === row.id ? 'true' : 'false'}
        @click=${(ev: MouseEvent) => {
          ev.stopPropagation();
          this._openMenu(ev.currentTarget as HTMLElement, row);
        }}
      >${unsafeHTML(icon('more'))}</button>
    </div>`;
  }

  private _openMenu(anchor: HTMLElement, row: IteratePanelRow): void {
    if (this._menu.isOpen() && this._menuId === row.id) {
      this._menu.close(true);
      return;
    }
    this._menu.open(anchor, this._actions.menu(row, 'topic'));
    this._menuId = row.id;
  }

  private _syncMenu(): void {
    if (!this._menu.isOpen()) return;
    const anchor = this._list.querySelector<HTMLElement>(`[data-it-menu="${escapeAttrValue(this._menuId)}"]`);
    if (anchor) this._menu.setAnchor(anchor);
    else this._menu.close(false);
  }
}

export function createIterateView(
  ctx: PluginContext,
  store: IterateStore,
  actions: IterateActions,
  deps: IteratePluginDeps,
  inFront: (row: IteratePanelRow) => boolean,
): IterateViewController {
  return new IterateView(ctx, store, actions, deps, inFront);
}
