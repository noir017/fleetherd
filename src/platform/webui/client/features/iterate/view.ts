import { lastedText, whole, type DailyTokenUsage } from '../../../../../core/iterate-tally.js';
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
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { repeat } from 'lit-html/directives/repeat.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import type { IterateActions } from './actions.js';
import type { IterateStore } from './store.js';
import {
  ITERATE_FILTERS,
  isAttentionItemStillPending,
  rowMatchesFilter,
  summarizeIterations,
  type AttentionGroup,
  type AttentionItem,
  type IterateFilter,
  type IterateListSummary,
} from './summary.js';
import { sayTook } from './took.js';
import type { IteratePanelComponent, IteratePanelInitContext, IteratePluginDeps } from './types.js';
import { iterateFor, iterateJobs, iterateNeeds, iterateState, iterateWaiting, pauseText, trOn, type IterateTone } from './words.js';

/** Times on the rows, and an iteration none of whose topics is left to say that it moved. */
const REFRESH_MS = 30_000;
const INTERACT_HOLD_MS = 1_500;

export const TONE_DOT: Readonly<Record<IterateTone, { status: StatusTone; pulsing?: boolean }>> = {
  run: { status: 'ok', pulsing: true },
  wait: { status: 'live' },
  attn: { status: 'warn' },
  idle: { status: 'idle' },
};

const FILTER_LABELS: Readonly<Record<IterateFilter, MessageKey>> = {
  all: 'iterate.list.filterAll',
  needs: 'iterate.list.filterNeeds',
  running: 'iterate.list.filterRunning',
  paused: 'iterate.list.filterPaused',
};

export interface IterateViewState {
  filter: IterateFilter;
  attnOpen: boolean;
  scrollTop: number;
}

/** What needs the person first, then what runs, then the rest; each as the daemon lists them. */
function ordered(rows: readonly IteratePanelRow[]): IteratePanelRow[] {
  const rank = (r: IteratePanelRow): number =>
    iterateNeeds(r) ? 0 : r.status === 'running' ? 1 : r.status === 'draft' ? 2 : r.status === 'paused' ? 3 : 4;
  return [...rows].sort((a, b) => rank(a) - rank(b));
}

function waitedDuration(at: number | undefined, now: number): string {
  return at === undefined ? '' : lastedText(Math.max(0, now - at), sayTook);
}

function todayTokensText(usage: DailyTokenUsage | undefined): string {
  const limit = usage?.limit !== undefined ? whole(usage.limit) : undefined;
  if (!usage?.recorded) {
    return limit !== undefined ? tr('iterate.list.tokensNoneCap', { limit }) : tr('iterate.list.tokensNone');
  }
  if (usage.used === undefined) {
    return limit !== undefined ? tr('iterate.list.tokensUnreportedCap', { limit }) : tr('iterate.list.tokensUnreported');
  }
  const used = whole(usage.used);
  if (usage.incomplete) {
    return limit !== undefined ? tr('iterate.list.tokensAtLeastCap', { used, limit }) : tr('iterate.list.tokensAtLeast', { used });
  }
  return limit !== undefined ? tr('iterate.list.tokensUsedCap', { used, limit }) : tr('iterate.list.tokensUsed', { used });
}

function attentionLabel(row: IteratePanelRow, item: AttentionItem): { readonly tag: string; readonly text: string; readonly sub?: string } {
  switch (item.kind) {
    case 'blocked':
      return {
        tag: tr('iterate.list.kindBlocked'),
        text: `${tr('iter.job', { n: item.job })} ${item.title}`,
        ...(item.note ? { sub: item.note } : {}),
      };
    case 'ask':
      return {
        tag: tr('iterate.list.kindAsk'),
        text: item.direction ? tr('iter.askDirection') : item.question,
      };
    case 'pause':
      return {
        tag: tr('iterate.list.kindPause'),
        text: pauseText(row),
        ...(item.note ? { sub: item.note } : {}),
      };
    case 'stopped':
      return {
        tag: tr('iterate.list.kindPause'),
        text: tr('iter.wait.stopped'),
      };
    case 'waiting':
      return {
        tag: tr('iterate.list.kindWaiting'),
        text: trOn(row.project.branch, 'iter.waiting', { count: item.count }),
      };
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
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
  private _handledNote: string | null = null;
  private _checking = false;
  private _interacting = false;
  private _pendingPaint = false;
  private _interactTimer: ReturnType<typeof setTimeout> | undefined;
  private _restoringScroll = false;
  private _restoreRaf: number | undefined;
  private _disposed = false;
  private readonly _doc: Document;
  private readonly _win: Window;
  private readonly _now: () => number;

  constructor(
    private readonly _ctx: PluginContext,
    private readonly _store: IterateStore,
    private readonly _actions: IterateActions,
    deps: IteratePluginDeps,
    private readonly _inFront: (row: IteratePanelRow) => boolean,
    private readonly _state: IterateViewState,
  ) {
    this._doc = deps.doc ?? document;
    this._win = deps.win ?? window;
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
    this._subs.add(
      this._store.onDidChange(() => {
        if (this._interacting) this._pendingPaint = true;
        else this._paint();
      }),
    );
    this._subs.add(
      addDisposableListener(this._list, 'scroll', () => {
        if (!this._visible) return;
        if (this._restoringScroll) {
          if (this._list.scrollTop === 0) return;
          if (this._list.scrollTop !== this._state.scrollTop) this._cancelRestoreScroll();
        }
        this._state.scrollTop = this._list.scrollTop;
      }),
    );
    this._subs.add(
      addDisposableListener(this._list, 'pointerdown', () => {
        this._interacting = true;
        clearTimeout(this._interactTimer);
        this._interactTimer = setTimeout(() => this._endInteract(), INTERACT_HOLD_MS);
      }),
    );
    const release = (): void => {
      if (!this._interacting) return;
      clearTimeout(this._interactTimer);
      this._interactTimer = setTimeout(() => this._endInteract(), 0);
    };
    this._subs.add(addDisposableListener(this._doc, 'pointerup', release));
    this._subs.add(addDisposableListener(this._doc, 'pointercancel', release));
    // Also how a change of what is on screen is told.
    this._subs.add(
      this._ctx.events.on('topic.list', () => {
        if (!this._visible) return;
        if (this._interacting) this._pendingPaint = true;
        else this._paint();
      }),
    );
    const timer = setInterval(() => {
      if (this._visible && this._doc.visibilityState !== 'hidden') void this._store.load();
    }, REFRESH_MS);
    this._subs.add({
      dispose: () => {
        clearInterval(timer);
        clearTimeout(this._interactTimer);
        this._cancelRestoreScroll();
      },
    });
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
        if (visible) {
          this._paint();
          this._restoreScroll();
          void this._store.load();
        } else {
          this._cancelRestoreScroll();
        }
      }),
    );
    this._paint();
    this._restoreScroll();
    void this._store.load();
  }

  focus(): void {
    this.element.querySelector<HTMLElement>('button, [tabindex="0"]')?.focus();
  }

  refreshLocale(): void {
    this._paint();
  }

  dispose(): void {
    this._disposed = true;
    this._subs.dispose();
    render(nothing, this._notice);
    render(nothing, this._list);
    this.element.remove();
  }

  private _endInteract(): void {
    clearTimeout(this._interactTimer);
    this._interactTimer = undefined;
    this._interacting = false;
    if (this._pendingPaint && !this._disposed) {
      this._pendingPaint = false;
      this._paint();
    }
  }

  private _cancelRestoreScroll(): void {
    if (this._restoreRaf !== undefined) {
      this._win.cancelAnimationFrame(this._restoreRaf);
      this._restoreRaf = undefined;
    }
    this._restoringScroll = false;
  }

  private _restoreScroll(): void {
    this._cancelRestoreScroll();
    const target = this._state.scrollTop;
    if (target <= 0) return;
    this._restoringScroll = true;
    this._list.scrollTop = target;
    // Re-apply after layout settles: mobile drawer open can briefly toggle hidden and fire scroll(0).
    this._restoreRaf = this._win.requestAnimationFrame(() => {
      this._restoreRaf = undefined;
      if (this._disposed || !this._visible) {
        this._restoringScroll = false;
        return;
      }
      if (this._state.scrollTop > 0) this._list.scrollTop = this._state.scrollTop;
      this._restoreRaf = this._win.requestAnimationFrame(() => {
        this._restoreRaf = undefined;
        if (!this._disposed && this._visible && this._state.scrollTop > 0 && this._list.scrollTop === 0) {
          this._list.scrollTop = this._state.scrollTop;
        }
        this._restoringScroll = false;
      });
    });
  }

  private _paint(): void {
    const { enabled, rows, problems, note } = this._store.list();
    const keepScroll = this._restoringScroll ? this._state.scrollTop : this._list.scrollTop || this._state.scrollTop;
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
    this._notice.hidden = !note && !this._handledNote && problems.length === 0;
    render(
      html`${this._handledNote ? renderNotice({ tone: 'info', message: this._handledNote }) : nothing}
      ${note ? renderNotice({ tone: 'warn', message: note }) : nothing}
      ${problems.length ? renderNotice({ tone: 'err', title: tr('iterate.damaged'), message: html`${problems.map((p) => html`<div>${p}</div>`)}` }) : nothing}`,
      this._notice,
    );
    render(this._body(enabled, rows, note), this._list);
    if (keepScroll > 0 && this._list.scrollTop !== keepScroll) this._list.scrollTop = keepScroll;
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
    const summary = summarizeIterations(rows);
    if (rows.length === 1) {
      const only = rows[0]!;
      const group = summary.groups[0];
      return html`<div class="fh-schedules-task-list">
        ${this._row(only)}
        ${group ? this._singleDirect(group) : nothing}
      </div>`;
    }
    const filtered = ordered(rows.filter((r) => rowMatchesFilter(r, this._state.filter)));
    const showAttn = summary.groups.length > 0 && (this._state.filter === 'all' || this._state.filter === 'needs');
    return html`${this._filterBar(summary)}
      ${showAttn ? this._attentionSection(summary) : nothing}
      ${filtered.length
        ? html`<div class="fh-schedules-task-list">${repeat(filtered, (r) => r.id, (r) => this._row(r))}</div>`
        : html`<div class="sched-empty it-pad">${tr('iterate.list.filterEmpty')}</div>`}`;
  }

  private _filterBar(summary: IterateListSummary): TemplateResult {
    return html`<div class="it-filter-bar" role="group" aria-label=${tr('iterate.list.filterAria')}>
      ${ITERATE_FILTERS.map((f) => {
        const count = summary.counts[f];
        const active = this._state.filter === f;
        return html`<button
          type="button"
          class=${`it-filter-btn${active ? ' is-on' : ''}${f === 'needs' && count > 0 ? ' is-attn' : ''}`}
          data-it-filter=${f}
          aria-pressed=${active ? 'true' : 'false'}
          @click=${() => {
            if (this._state.filter === f) return;
            this._state.filter = f;
            this._handledNote = null;
            this._paint();
          }}
        >
          <span class="it-filter-label">${tr(FILTER_LABELS[f])}</span>
          <span class="it-filter-count">${count}</span>
        </button>`;
      })}
    </div>`;
  }

  private _attentionSection(summary: IterateListSummary): TemplateResult {
    const now = this._now();
    const oldest = waitedDuration(summary.earliestAt, now);
    const meta =
      summary.groups.length > 1
        ? tr('iterate.list.needsMeta', { items: summary.totalItems, projects: summary.groups.length })
        : tr('iterate.list.needsMetaOne', { items: summary.totalItems });
    const sub = [meta, oldest ? tr('iterate.list.oldestWait', { time: oldest }) : ''].filter(Boolean).join(' · ');
    return html`<section class=${`it-attn-group${this._state.attnOpen ? ' is-open' : ''}`} aria-label=${tr('iterate.list.needsGroup')}>
      <button
        type="button"
        class="it-attn-head"
        data-it-attn-toggle
        aria-expanded=${this._state.attnOpen ? 'true' : 'false'}
        @click=${() => {
          this._state.attnOpen = !this._state.attnOpen;
          this._paint();
        }}
      >
        <span class="it-attn-head-main">
          <span class="it-attn-title">${tr('iterate.list.needsGroup')}</span>
          <span class="it-attn-meta">${sub}</span>
        </span>
        ${unsafeHTML(icon('chevronDown'))}
      </button>
      ${this._state.attnOpen
        ? html`<div class="it-attn-list">${repeat(summary.groups, (g) => g.row.id, (g) => this._attentionCard(g, now))}</div>`
        : nothing}
    </section>`;
  }

  private _attentionCard(group: AttentionGroup, now: number): TemplateResult {
    const { row, items } = group;
    const wait = waitedDuration(group.earliestAt, now);
    return html`<div class="it-attn-card" data-it-attn=${row.id}>
      <div class="it-attn-card-head">
        <button
          type="button"
          class="it-attn-proj"
          data-it-attn-open=${row.id}
          @click=${() => this._actions.open(row.id)}
        >${row.name}</button>
        ${wait ? html`<span class="it-attn-wait">${tr('iterate.list.waited', { time: wait })}</span>` : nothing}
      </div>
      <div class="it-attn-items">
        ${repeat(items, (item) => item.key, (item) => this._attentionEntry(row, item, now))}
      </div>
    </div>`;
  }

  private _singleDirect(group: AttentionGroup): TemplateResult {
    const now = this._now();
    return html`<div class="it-single-needs">
      ${repeat(group.items, (item) => item.key, (item) => this._attentionEntry(group.row, item, now))}
    </div>`;
  }

  private _attentionEntry(row: IteratePanelRow, item: AttentionItem, now: number): TemplateResult {
    const { tag, text, sub } = attentionLabel(row, item);
    const wait = waitedDuration(item.at, now);
    return html`<button
      type="button"
      class=${`it-attn-entry is-${item.kind}`}
      data-it-attn-kind=${item.kind}
      data-it-attn-key=${item.key}
      @click=${() => void this._openAttention(row, item)}
    >
      <span class="it-attn-entry-top">
        <span class=${`it-attn-kind is-${item.kind}`}>${tag}</span>
        ${wait ? html`<span class="it-attn-entry-wait">${wait}</span>` : nothing}
      </span>
      <span class="it-attn-entry-text">${text}</span>
      ${sub ? html`<span class="it-attn-entry-sub">${sub}</span>` : nothing}
    </button>`;
  }

  private async _openAttention(row: IteratePanelRow, item: AttentionItem): Promise<void> {
    if (this._checking) return;
    this._checking = true;
    try {
      const result = await this._store.detail(row.id);
      if (this._disposed) return;
      if (!result.ok) {
        this._handledNote = result.error;
        this._paint();
        void this._store.load();
        return;
      }
      if (!isAttentionItemStillPending(result.detail, item)) {
        this._handledNote = tr('iterate.list.alreadyHandled');
        this._paint();
        void this._store.load();
        return;
      }
      if (this._handledNote) {
        this._handledNote = null;
        this._paint();
      }
      this._navigateAttention(row, item);
    } finally {
      this._checking = false;
    }
  }

  private _navigateAttention(row: IteratePanelRow, item: AttentionItem): void {
    switch (item.kind) {
      case 'blocked':
        this._actions.open(row.id, 'list', item.job);
        return;
      case 'waiting':
        this._actions.open(row.id, 'needs');
        return;
      case 'ask':
        this._actions.open(row.id, item.direction ? 'direction' : 'needs');
        return;
      case 'pause':
      case 'stopped':
        this._actions.open(row.id, 'list');
        return;
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  }

  private _row(row: IteratePanelRow): TemplateResult {
    const now = this._now();
    const state = iterateState(row, now);
    const waiting = iterateWaiting(row);
    const today = row.todayTokens;
    const budgetReached = today?.used !== undefined && today.limit !== undefined && today.used >= today.limit;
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
        ${iterateJobs(row).map((j) => html`<span class="topic-sub it-now"><b>${tr('iter.job', { n: j.n })}</b>${j.title}</span>`)}
        <span class=${`topic-sub it-state is-${state.tone}`}>
          ${[state.text, iterateFor(row, now)].filter(Boolean).join(' · ')}
        </span>
        <span class="it-today-meta" data-it-today>
          <span class="it-today-done" data-it-today-done>${tr('iterate.doneToday', { count: row.counts.doneToday })}</span>
          <span class=${`it-today-tokens${budgetReached ? ' is-reached' : ''}`} data-it-today-tokens>${todayTokensText(today)}</span>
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
                      this._actions.open(row.id, 'needs');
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
  state: IterateViewState = { filter: 'all', attnOpen: true, scrollTop: 0 },
): IterateViewController {
  return new IterateView(ctx, store, actions, deps, inFront, state);
}
