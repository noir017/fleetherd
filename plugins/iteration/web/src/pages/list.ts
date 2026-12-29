import type { UiActionBarController, UiFilterBarController, UiFilterBarState } from 'fleetherd-webview-sdk';
import { formatTokens, formatUsageBreakdown, statusDotTone, statusTagTone } from '../core/format.js';
import { withLocale } from '../core/i18n.js';
import { heldTag } from '../core/landing-hold.js';
import { listListActions, registerPage } from '../core/registry.js';
import type { IterationStatus, IterationSummary, PageContext, PageHandle } from '../core/types.js';

const ALL_STATUSES: readonly IterationStatus[] = [
  'running',
  'paused_scheduling',
  'paused_immediate',
  'draft',
  'completed',
  'terminated',
];

function statusLabelKey(status: IterationStatus): string {
  switch (status) {
    case 'running':
      return 'shell.statusRunning';
    case 'paused_scheduling':
      return 'shell.statusPausedScheduling';
    case 'paused_immediate':
      return 'shell.statusPausedImmediate';
    case 'completed':
      return 'shell.statusCompleted';
    case 'terminated':
      return 'shell.statusTerminated';
    case 'draft':
    default:
      return 'shell.statusDraft';
  }
}

registerPage({
  id: 'list',
  order: 10,
  mount(ctx: PageContext): PageHandle {
    let currentCtx = ctx;
    let items: readonly IterationSummary[] = [];
    let loading = true;
    let loadError: string | null = null;
    let disposed = false;
    let filterBar: UiFilterBarController | null = null;
    let actionBar: UiActionBarController | null = null;
    let filterState: UiFilterBarState = { q: '', sel: {}, sort: '', dir: '', open: false };

    const root = document.createElement('div');
    root.className = 'iter-page-host';
    ctx.container.replaceChildren(root);

    const headerEl = document.createElement('header');
    headerEl.className = 'iter-header';

    const headerLeft = document.createElement('div');
    headerLeft.className = 'iter-header-left';
    const titleRow = document.createElement('div');
    titleRow.className = 'iter-title-row';
    const titleEl = document.createElement('h1');
    titleEl.className = 'iter-title';
    const countBadgeSlot = document.createElement('span');
    titleRow.append(titleEl, countBadgeSlot);
    const subtitleEl = document.createElement('p');
    subtitleEl.className = 'iter-subtitle';
    headerLeft.append(titleRow, subtitleEl);

    const headerActions = document.createElement('div');
    headerActions.className = 'iter-header-actions';
    headerEl.append(headerLeft, headerActions);

    const noticeSlot = document.createElement('div');
    const toolbarEl = document.createElement('div');
    toolbarEl.className = 'iter-toolbar';
    const filterSlot = document.createElement('div');
    filterSlot.className = 'iter-filter-grow';
    toolbarEl.append(filterSlot);

    const bodySlot = document.createElement('div');
    bodySlot.className = 'iter-list';

    root.append(headerEl, noticeSlot, toolbarEl, bodySlot);

    const rebuildActions = (): void => {
      actionBar?.dispose();
      const extra = listListActions()
        .map((def) => def.build(currentCtx))
        .filter((a): a is NonNullable<typeof a> => a !== null);
      const refreshAction = {
        id: 'refresh',
        label: currentCtx.t('shell.refresh'),
        icon: currentCtx.ui.icon('refresh'),
        variant: 'ghost' as const,
        onClick: () => {
          void fetchList();
        },
      };
      actionBar = currentCtx.ui.createActionBar({
        items: [...extra, refreshAction],
      });
      headerActions.replaceChildren(actionBar.el);
    };

    const statusOptions = () =>
      ALL_STATUSES.map((st) => ({
        value: st,
        label: currentCtx.t(statusLabelKey(st)),
        count: items.filter((it) => it.status === st).length,
      })).filter((opt) => opt.count > 0);

    const ensureFilterBar = (): void => {
      if (items.length === 0) {
        filterBar?.dispose();
        filterBar = null;
        toolbarEl.hidden = true;
        return;
      }
      toolbarEl.hidden = false;
      const groups = [
        {
          id: 'status',
          label: currentCtx.t('list.filterStatus'),
          options: statusOptions(),
        },
      ];
      if (!filterBar) {
        filterBar = currentCtx.ui.createFilterBar({
          key: 'iteration-list',
          placeholder: currentCtx.t('list.searchPlaceholder'),
          groups,
          storage: null,
          onChange(next) {
            filterState = next;
            renderList();
          },
        });
        filterSlot.replaceChildren(filterBar.el);
      } else {
        filterBar.setGroups(groups);
        filterBar.refreshI18n(currentCtx.t('list.searchPlaceholder'));
      }
    };

    const filteredItems = (): readonly IterationSummary[] => {
      const q = filterState.q.trim().toLowerCase();
      const statuses = filterState.sel.status ?? [];
      return items.filter((it) => {
        if (statuses.length > 0 && !statuses.includes(it.status)) return false;
        if (!q) return true;
        return (
          it.title.toLowerCase().includes(q) ||
          it.id.toLowerCase().includes(q) ||
          it.direction.toLowerCase().includes(q)
        );
      });
    };

    const renderHeader = (): void => {
      titleEl.textContent = currentCtx.t('list.title');
      subtitleEl.textContent = currentCtx.t('list.subtitle');
      currentCtx.ui.mountBadge(countBadgeSlot, {
        count: items.length,
        tone: 'neutral',
      });
      rebuildActions();
    };

    const renderCard = (item: IterationSummary) => {
      const { ui, t } = currentCtx;
      const dot = statusDotTone(item.status);
      const breakdown = formatUsageBreakdown(item.todayUsage, t);
      const openDetail = () => {
        currentCtx.navigate({ page: 'detail', iterationId: item.id });
      };
      return ui.html`
        <article
          class="fh-card iter-card"
          role="button"
          tabindex="0"
          data-iteration-id=${item.id}
          @click=${openDetail}
          @keydown=${(ev: KeyboardEvent) => {
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault();
              openDetail();
            }
          }}
        >
          <div class="fh-card-body">
            <div class="iter-card-top">
              <div class="iter-card-name-group">
                ${ui.renderStatusDot({ status: dot.status, pulsing: dot.pulsing })}
                <span class="iter-card-name">${item.title}</span>
                <span class="iter-card-id">${item.id}</span>
              </div>
              <span class="iter-status-tags">
                ${ui.renderTag({
                  label: t(statusLabelKey(item.status)),
                  tone: statusTagTone(item.status),
                })}
                ${item.landingHold ? ui.renderTag({ label: heldTag(item.landingHold, t), tone: 'warn' }) : ui.nothing}
              </span>
            </div>
            ${item.direction ? ui.html`<p class="iter-card-direction">${item.direction}</p>` : ui.nothing}
            <div class="iter-metrics-grid">
              <div class="iter-metric">
                <span class="iter-metric-label">${t('list.metricActive')}</span>
                <span class="iter-metric-value">${item.activeCount}</span>
                <span class="iter-metric-sub">${t('list.tasksProgress', { done: item.doneCount, total: item.totalCount })}</span>
              </div>
              <div class="iter-metric">
                <span class="iter-metric-label">${t('list.metricWaitingHuman')}</span>
                <span class=${item.waitingHumanCount > 0 ? 'iter-metric-value iter-metric-value--warn' : 'iter-metric-value'}>
                  ${item.waitingHumanCount}
                </span>
              </div>
              <div class="iter-metric">
                <span class="iter-metric-label">${t('list.metricTodayUsage')}</span>
                <span class="iter-metric-value">${formatTokens(item.todayUsage.totalTokens)}</span>
                ${breakdown ? ui.html`<span class="iter-metric-sub">${breakdown}</span>` : ui.nothing}
              </div>
            </div>
          </div>
        </article>
      `;
    };

    const renderList = (): void => {
      const { ui, t } = currentCtx;
      if (loadError) {
        const notice = ui.createNotice({
          tone: 'err',
          message: t('shell.loadError', { message: loadError }),
          actions: ui.html`<button class="fh-btn fh-btn--secondary" @click=${() => void fetchList()}>${t('shell.retry')}</button>`,
        });
        noticeSlot.replaceChildren(notice.el);
      } else {
        noticeSlot.replaceChildren();
      }

      if (loading && items.length === 0) {
        ui.render(ui.html`<div class="iter-loading">${t('shell.loading')}</div>`, bodySlot);
        return;
      }

      ensureFilterBar();

      if (items.length === 0) {
        const empty = ui.createEmptyState({
          icon: ui.icon('iterate'),
          title: t('list.emptyTitle'),
          description: t('list.emptyDescription'),
        });
        ui.render(ui.html`${empty.el}`, bodySlot);
        return;
      }

      const visible = filteredItems();
      filterBar?.setCounts(visible.length, items.length);

      if (visible.length === 0) {
        const emptyFiltered = ui.createEmptyState({
          icon: ui.icon('search'),
          title: t('list.emptyFilteredTitle'),
          description: t('list.emptyFilteredDescription'),
          action: {
            label: t('list.resetFilters'),
            variant: 'secondary',
            onClick: () => {
              filterBar?.clear();
            },
          },
        });
        ui.render(ui.html`${emptyFiltered.el}`, bodySlot);
        return;
      }

      ui.render(ui.html`${visible.map((it) => renderCard(it))}`, bodySlot);
    };

    const fetchList = async (): Promise<void> => {
      try {
        const res = await currentCtx.sdk.call('ui.iterations.list');
        if (disposed) return;
        items = res.iterations;
        loadError = null;
        loading = false;
        currentCtx.recordCursor(res.revision, res.latestSeq);
        renderHeader();
        renderList();
      } catch (err) {
        if (disposed) return;
        loading = false;
        loadError = err instanceof Error ? err.message : String(err);
        renderList();
      }
    };

    const unsubPush = ctx.onPush(() => {
      void fetchList();
    });

    renderHeader();
    renderList();
    void fetchList();

    return {
      update(nextCtx) {
        currentCtx = nextCtx;
        renderHeader();
        renderList();
      },
      onLocaleChange(nextLocale) {
        currentCtx = withLocale(currentCtx, nextLocale);
        renderHeader();
        renderList();
      },
      dispose() {
        disposed = true;
        unsubPush();
        filterBar?.dispose();
        actionBar?.dispose();
      },
    };
  },
});
