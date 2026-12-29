import { formatTokens } from '../core/format.js';
import { registerTab } from '../core/registry.js';
import type { TabContext, TabHandle } from '../core/types.js';

interface ScopeUsageView {
  readonly scope: string;
  readonly knownTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reportedTurns: number;
  readonly unknownUsageTurns: number;
  readonly partialUsageTurns: number;
  readonly usageStatus: 'none' | 'known' | 'partial' | 'unknown';
  readonly dailyLimit: number;
  readonly exceeded: boolean;
  readonly warning?: string;
}

interface ManagerInvocationView {
  readonly id: number;
  readonly runKind: string;
  readonly reasonCode: string;
  readonly reasonDetail?: string;
  readonly turnId?: string;
  readonly invokedAt: number;
}

interface UsageGetResponse {
  readonly iterationId: string;
  readonly dayKey: string;
  readonly timezone: string;
  readonly manager: ScopeUsageView;
  readonly worker: ScopeUsageView;
  readonly reviewer: ScopeUsageView;
  readonly managerLimitReached: boolean;
  readonly plannedTasksKeepRunning: boolean;
  readonly hasUnknownUsage: boolean;
  readonly managerInvocationsToday: number;
  readonly managerInvocations: readonly ManagerInvocationView[];
  readonly revision: number;
  readonly latestSeq: number;
}

function reasonLabelKey(code: string): string {
  switch (code) {
    case 'decompose':
      return 'd2a.reasonDecompose';
    case 'goal_check':
      return 'd2a.reasonGoalCheck';
    case 'explore':
      return 'd2a.reasonExplore';
    case 'inbound':
      return 'd2a.reasonInbound';
    case 'retrospective':
      return 'd2a.reasonRetrospective';
    case 'intervene':
      return 'd2a.reasonIntervene';
    default:
      return 'd2a.reasonOther';
  }
}

function formatReasonDetail(detail: string | undefined, t: TabContext['t']): string {
  const raw = (detail ?? '').trim();
  if (!raw) return '';
  const low = raw.toLowerCase();
  if (low === 'goal_check_on_drain:task_accepted' || low.startsWith('goal_check_on_drain:')) {
    return t('d2a.detailGoalCheckOnDrain');
  }
  if (low.startsWith('explore_on_drain') || low === 'explore_queue_drained') {
    return t('d2a.detailExploreOnDrain');
  }
  if (low === 'initial_decompose' || low === 'startup_decompose' || low === 'initial goal breakdown') {
    return t('d2a.detailInitialDecompose');
  }
  if (low === 'verify completion evidence') {
    return t('d2a.detailVerifyCompletion');
  }
  if (/^[a-z0-9_:-]+$/.test(low) && (low.includes('_') || low.includes(':'))) {
    return '';
  }
  return raw;
}

function formatInvocationTime(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

registerTab({
  id: 'usage',
  labelKey: 'd2a.tabUsage',
  icon: 'activity',
  order: 40,
  mount(ctx: TabContext): TabHandle {
    let currentCtx = ctx;
    let data: UsageGetResponse | null = null;
    let loading = true;
    let errMsg: string | null = null;
    let disposed = false;

    const root = document.createElement('div');
    root.className = 'd2a-settings-stack';
    ctx.container.replaceChildren(root);

    const renderScopeCard = (titleKey: string, scope: ScopeUsageView) => {
      const { ui, t } = currentCtx;
      const { html, renderTag } = ui;
      const isUnknown = scope.usageStatus === 'unknown';
      const isNone = scope.usageStatus === 'none';
      const valueText = isUnknown
        ? t('d2a.usageUnknown')
        : isNone
          ? '0'
          : formatTokens(scope.knownTokens);

      return html`
        <article class="fh-card d2a-usage-card" data-usage-scope=${scope.scope}>
          <div class="d2a-schedule-head">
            <span class="iter-metric-label">${t(titleKey)}</span>
            ${scope.exceeded
              ? renderTag({ label: t('d2a.usageLimit', { limit: formatTokens(scope.dailyLimit) }), tone: 'warn' })
              : isUnknown
                ? renderTag({ label: t('d2a.usageUnknown'), tone: 'neutral' })
                : ''}
          </div>
          <div class="d2a-usage-value">${valueText}</div>
          <div class="d2a-usage-meta">
            ${scope.dailyLimit > 0
              ? t('d2a.usageLimit', { limit: formatTokens(scope.dailyLimit) })
              : t('d2a.usageUnlimited')}
          </div>
          <div class="d2a-usage-meta">
            ${isNone
              ? t('d2a.usageNoData')
              : scope.reportedTurns > 0
                ? t('d2a.usageTurns', { count: scope.reportedTurns })
                : ''}
            ${scope.unknownUsageTurns > 0
              ? ` · ${t('d2a.usageUnknownTurns', { count: scope.unknownUsageTurns })}`
              : ''}
          </div>
          ${scope.usageStatus === 'partial'
            ? html`<div class="d2a-usage-meta">${t('d2a.usagePartialNote')}</div>`
            : ''}
        </article>
      `;
    };

    const renderView = (): void => {
      if (disposed) return;
      const { ui, t } = currentCtx;
      const { html, render, renderNotice, renderTag } = ui;

      if (loading && !data) {
        render(html`<p class="d2a-note">${t('shell.loading')}</p>`, root);
        return;
      }
      if (errMsg && !data) {
        render(renderNotice({ tone: 'err', message: errMsg }), root);
        return;
      }
      if (!data) return;

      render(
        html`
          <div class="d2a-schedule-head">
            <h2 class="iter-create-section-title">${t('d2a.usageTitle')}</h2>
            <span class="d2a-note">${t('d2a.usageDayTz', { day: data.dayKey, tz: data.timezone })}</span>
          </div>

          ${data.managerLimitReached
            ? renderNotice({ tone: 'warn', message: t('d2a.usageManagerCapBanner') })
            : ''}

          <div class="d2a-usage-grid">
            ${renderScopeCard('d2a.usageRoleManager', data.manager)}
            ${renderScopeCard('d2a.usageRoleWorker', data.worker)}
            ${renderScopeCard('d2a.usageRoleReviewer', data.reviewer)}
          </div>

          <section class="fh-card iter-create-section" data-section="manager-invocations">
            <h3 class="iter-create-section-title">
              ${t('d2a.usageInvocationsTitle', { count: data.managerInvocationsToday })}
            </h3>
            ${data.managerInvocations.length === 0
              ? html`<p class="d2a-note">${t('d2a.usageInvocationsEmpty')}</p>`
              : html`
                  <ul class="d2a-inv-list">
                    ${data.managerInvocations.map(
                      (inv) => html`
                        <li class="d2a-inv-item">
                          <div>
                            ${renderTag({ label: t(reasonLabelKey(inv.reasonCode)), tone: 'accent' })}
                            ${(() => {
                              const label = formatReasonDetail(inv.reasonDetail, t);
                              return label ? html` <span>${label}</span>` : '';
                            })()}
                          </div>
                          <span class="d2a-inv-time">${formatInvocationTime(inv.invokedAt)}</span>
                        </li>
                      `,
                    )}
                  </ul>
                `}
          </section>
        `,
        root,
      );
    };

    const load = async (): Promise<void> => {
      loading = true;
      errMsg = null;
      renderView();
      try {
        const res = (await currentCtx.sdk.call('ui.d2a.usage.get', {
          iterationId: currentCtx.iterationId,
        })) as UsageGetResponse;
        if (disposed) return;
        data = res;
        currentCtx.recordCursor(res.revision, res.latestSeq);
      } catch (err) {
        if (disposed) return;
        errMsg = err instanceof Error ? err.message : String(err);
      } finally {
        loading = false;
        renderView();
      }
    };

    const unsub = currentCtx.onPush(() => {
      void load();
    });
    void load();

    return {
      update(nextCtx) {
        currentCtx = nextCtx;
        void load();
      },
      onLocaleChange() {
        renderView();
      },
      dispose() {
        disposed = true;
        unsub();
      },
    };
  },
});
