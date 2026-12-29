import type { UiActionBarController, UiTabsController } from 'fleetherd-webview-sdk';
import { formatTokens, formatUsageBreakdown, statusDotTone, statusTagTone } from '../core/format.js';
import { withLocale } from '../core/i18n.js';
import { heldTag } from '../core/landing-hold.js';
import { listDetailActions, listTabs, registerPage } from '../core/registry.js';
import type { IterationStatus, IterationSummary, PageContext, PageHandle, TabContext, TabHandle } from '../core/types.js';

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
  id: 'detail',
  order: 20,
  mount(ctx: PageContext): PageHandle {
    let currentCtx = ctx;
    let iterationId = ctx.route.iterationId ?? '';
    let header: IterationSummary | null = null;
    let loading = true;
    let loadError: string | null = null;
    let disposed = false;

    let actionBar: UiActionBarController | null = null;
    let tabsCtrl: UiTabsController | null = null;
    let activeTabId = ctx.route.tab ?? '';
    let activeTabHandle: TabHandle | null = null;

    const root = document.createElement('div');
    root.className = 'iter-page-host';
    ctx.container.replaceChildren(root);

    const headerEl = document.createElement('header');
    headerEl.className = 'iter-header';

    const headerLeft = document.createElement('div');
    headerLeft.className = 'iter-header-left';
    const navRow = document.createElement('div');
    navRow.className = 'iter-title-row';
    const titleRow = document.createElement('div');
    titleRow.className = 'iter-title-row';
    const subtitleEl = document.createElement('p');
    subtitleEl.className = 'iter-subtitle';
    headerLeft.append(navRow, titleRow, subtitleEl);

    const headerActions = document.createElement('div');
    headerActions.className = 'iter-header-actions';
    headerEl.append(headerLeft, headerActions);

    const noticeSlot = document.createElement('div');
    const summarySlot = document.createElement('section');
    summarySlot.className = 'iter-detail-summary';

    const tabsCard = document.createElement('section');
    tabsCard.className = 'fh-card iter-tabs-shell';
    const tabsBarSlot = document.createElement('div');
    const tabBodySlot = document.createElement('div');
    tabBodySlot.className = 'iter-tab-body';
    tabsCard.append(tabsBarSlot, tabBodySlot);

    root.append(headerEl, noticeSlot, summarySlot, tabsCard);

    const disposeActiveTab = (): void => {
      activeTabHandle?.dispose();
      activeTabHandle = null;
    };

    const renderHeader = (): void => {
      const { ui, t } = currentCtx;
      ui.render(
        ui.html`
          <button
            class="fh-btn fh-btn--ghost"
            type="button"
            @click=${() => currentCtx.navigate({ page: 'list' })}
          >
            ${t('shell.backToList')}
          </button>
        `,
        navRow,
      );

      if (header) {
        const dot = statusDotTone(header.status);
        ui.render(
          ui.html`
            ${ui.renderStatusDot({ status: dot.status, pulsing: dot.pulsing })}
            <h1 class="iter-title">${header.title}</h1>
            ${ui.renderTag({
              label: t(statusLabelKey(header.status)),
              tone: statusTagTone(header.status),
            })}
            ${header.landingHold ? ui.renderTag({ label: heldTag(header.landingHold, t), tone: 'warn' }) : ui.nothing}
            <span class="iter-card-id">${header.id}</span>
          `,
          titleRow,
        );
        subtitleEl.textContent = header.direction;
      } else {
        ui.render(ui.html`<h1 class="iter-title">${iterationId || t('list.title')}</h1>`, titleRow);
        subtitleEl.textContent = '';
      }

      actionBar?.dispose();
      const extra = header
        ? listDetailActions()
            .map((def) => def.build(currentCtx, header!))
            .filter((a): a is NonNullable<typeof a> => a !== null)
        : [];
      actionBar = ui.createActionBar({
        items: [
          ...extra,
          {
            id: 'refresh',
            label: t('shell.refresh'),
            icon: ui.icon('refresh'),
            variant: 'ghost',
            onClick: () => void fetchHeader(),
          },
        ],
      });
      headerActions.replaceChildren(actionBar.el);
    };

    const renderSummary = (): void => {
      const { ui, t } = currentCtx;
      if (!header) {
        summarySlot.hidden = true;
        return;
      }
      summarySlot.hidden = false;
      const breakdown = formatUsageBreakdown(header.todayUsage, t);
      ui.render(
        ui.html`
          <article class="fh-card">
            <div class="fh-card-body">
              <span class="iter-metric-label">${t('detail.metricActive')}</span>
              <div class="iter-metric-value">${header.activeCount}</div>
              <div class="iter-metric-sub">${t('list.tasksProgress', { done: header.doneCount, total: header.totalCount })}</div>
            </div>
          </article>
          <article class="fh-card">
            <div class="fh-card-body">
              <span class="iter-metric-label">${t('detail.metricWaitingHuman')}</span>
              <div class=${header.waitingHumanCount > 0 ? 'iter-metric-value iter-metric-value--warn' : 'iter-metric-value'}>
                ${header.waitingHumanCount}
              </div>
            </div>
          </article>
          <article class="fh-card">
            <div class="fh-card-body">
              <span class="iter-metric-label">${t('detail.metricTodayUsage')}</span>
              <div class="iter-metric-value">${formatTokens(header.todayUsage.totalTokens)}</div>
              ${breakdown ? ui.html`<div class="iter-metric-sub">${breakdown}</div>` : ui.nothing}
            </div>
          </article>
          <article class="fh-card">
            <div class="fh-card-body">
              <span class="iter-metric-label">${t('detail.metricConcurrency')}</span>
              <div class="iter-metric-value">${header.maxConcurrency}</div>
            </div>
          </article>
        `,
        summarySlot,
      );
    };

    const mountActiveTab = async (): Promise<void> => {
      const { ui, t } = currentCtx;
      if (!header) return;

      const tabs = listTabs();
      if (tabs.length === 0) {
        tabsCtrl?.dispose();
        tabsCtrl = null;
        tabsBarSlot.replaceChildren();
        disposeActiveTab();
        const empty = ui.createEmptyState({
          icon: ui.icon('workflow'),
          title: t('detail.noTabsTitle'),
          description: t('detail.noTabsDescription'),
        });
        tabBodySlot.replaceChildren(empty.el);
        return;
      }

      const selected = tabs.find((tb) => tb.id === activeTabId) ?? tabs[0]!;
      activeTabId = selected.id;

      const tabItems = tabs.map((tb) => ({
        id: tb.id,
        label: t(tb.labelKey),
        icon: tb.icon ? ui.icon(tb.icon) : undefined,
        badge: tb.badge ? tb.badge(header!) : undefined,
      }));

      if (!tabsCtrl) {
        tabsCtrl = ui.createTabs({
          items: tabItems,
          activeId: activeTabId,
          ariaLabel: t('detail.tabsAriaLabel'),
          onSelect(nextId) {
            if (nextId === activeTabId) return;
            activeTabId = nextId;
            disposeActiveTab();
            currentCtx.navigate({ page: 'detail', iterationId, tab: nextId });
            void mountActiveTab();
          },
        });
        tabsBarSlot.replaceChildren(tabsCtrl.el);
      } else {
        tabsCtrl.update({ items: tabItems, activeId: activeTabId });
      }

      const tabCtx: TabContext = {
        sdk: currentCtx.sdk,
        ui: currentCtx.ui,
        container: tabBodySlot,
        route: currentCtx.route,
        get locale() {
          return currentCtx.locale;
        },
        t: currentCtx.t,
        navigate: currentCtx.navigate,
        onPush: currentCtx.onPush,
        recordCursor: currentCtx.recordCursor,
        iterationId,
        header,
      };
      if (activeTabHandle?.update) {
        await activeTabHandle.update(tabCtx);
      } else {
        disposeActiveTab();
        activeTabHandle = await selected.mount(tabCtx);
      }
    };

    const renderBodyState = (): void => {
      const { ui, t } = currentCtx;
      if (loadError) {
        tabsCard.hidden = true;
        summarySlot.hidden = true;
        const empty = ui.createEmptyState({
          icon: ui.icon('failed'),
          title: t('detail.notFoundTitle'),
          description: loadError,
          action: {
            label: t('shell.backToList'),
            variant: 'secondary',
            onClick: () => currentCtx.navigate({ page: 'list' }),
          },
        });
        noticeSlot.replaceChildren(empty.el);
        return;
      }
      noticeSlot.replaceChildren();
      if (loading && !header) {
        tabsCard.hidden = false;
        tabsBarSlot.replaceChildren();
        const loadingEl = document.createElement('div');
        loadingEl.className = 'iter-loading';
        loadingEl.textContent = t('shell.loading');
        tabBodySlot.replaceChildren(loadingEl);
        return;
      }
      tabsCard.hidden = false;
      renderSummary();
      void mountActiveTab();
    };

    const fetchHeader = async (): Promise<void> => {
      if (!iterationId) {
        loading = false;
        loadError = currentCtx.t('detail.notFoundDescription');
        renderHeader();
        renderBodyState();
        return;
      }
      try {
        const res = await currentCtx.sdk.call('ui.iteration.header', { iterationId });
        if (disposed) return;
        header = res.iteration;
        loadError = null;
        loading = false;
        currentCtx.recordCursor(res.revision, res.latestSeq);
        renderHeader();
        renderBodyState();
      } catch (err) {
        if (disposed) return;
        header = null;
        loading = false;
        loadError = err instanceof Error ? err.message : currentCtx.t('detail.notFoundDescription');
        renderHeader();
        renderBodyState();
      }
    };

    const unsubPush = ctx.onPush(() => {
      void fetchHeader();
    });

    renderHeader();
    renderBodyState();
    void fetchHeader();

    return {
      update(nextCtx) {
        currentCtx = nextCtx;
        const nextId = nextCtx.route.iterationId ?? '';
        const nextTab = nextCtx.route.tab ?? '';
        if (nextId !== iterationId) {
          iterationId = nextId;
          header = null;
          loading = true;
          loadError = null;
          activeTabId = nextTab;
          disposeActiveTab();
          renderHeader();
          renderBodyState();
          void fetchHeader();
          return;
        }
        if (nextTab && nextTab !== activeTabId) {
          activeTabId = nextTab;
          disposeActiveTab();
          void mountActiveTab();
        }
      },
      onLocaleChange(locale) {
        currentCtx = withLocale(currentCtx, locale);
        renderHeader();
        if (loadError || (loading && !header)) {
          renderBodyState();
          return;
        }
        renderSummary();
        if (header && tabsCtrl) {
          const tabs = listTabs();
          tabsCtrl.update({
            items: tabs.map((tb) => ({
              id: tb.id,
              label: currentCtx.t(tb.labelKey),
              icon: tb.icon ? currentCtx.ui.icon(tb.icon) : undefined,
              badge: tb.badge ? tb.badge(header!) : undefined,
            })),
            activeId: activeTabId,
          });
        } else if (header) {
          void mountActiveTab();
        }
        activeTabHandle?.onLocaleChange?.(locale);
      },
      dispose() {
        disposed = true;
        unsubPush();
        disposeActiveTab();
        tabsCtrl?.dispose();
        actionBar?.dispose();
      },
    };
  },
});
