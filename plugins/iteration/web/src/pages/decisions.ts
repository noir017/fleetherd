import {
  DECISION_KINDS,
  filterDecisions,
  formatShortTime,
  type DecisionKind,
  type PendingDecisionItem,
} from '../core/d2c-state.js';
import { ensureD2cStyles } from '../core/d2c-styles.js';
import { withLocale } from '../core/i18n.js';
import { landingHoldText } from '../core/landing-hold.js';
import { askRejectReason, askReopenHint } from '../core/ask-text.js';
import { dedupeWaitReasons } from '../core/wait-reason.js';
import { registerListAction, registerPage } from '../core/registry.js';
import type { PageContext, PageHandle } from '../core/types.js';

interface DecisionsListResponse {
  readonly items: readonly PendingDecisionItem[];
  readonly totalCount: number;
  readonly countsByKind: Readonly<Record<string, number>>;
  readonly iterations: readonly { readonly id: string; readonly title: string }[];
  readonly revision: number;
  readonly latestSeq: number;
}

registerListAction({
  id: 'decisions-inbox',
  order: 5,
  build: (ctx) => ({
    id: 'decisions-inbox',
    label: ctx.t('dec.inboxButton'),
    icon: ctx.ui.icon('bell'),
    variant: 'secondary',
    onClick: () => ctx.navigate({ page: 'decisions' }),
  }),
});

/** What is known about it under the headline, each thing once. */
export function whyLines(item: PendingDecisionItem, t: PageContext['t']): readonly string[] {
  switch (item.kind) {
    case 'grant_reauth':
    case 'stray_files':
    case 'held_session':
      return [];
    case 'landing_hold':
      return item.blockingReason === 'check_failed' ? dedupeWaitReasons([item.detail], t) : [];
    case 'suggestion':
      return dedupeWaitReasons([item.detail], t);
    default:
      return dedupeWaitReasons([item.waitCode, item.summary, item.detail], t);
  }
}

/** A task somebody else brought after the iteration was done, held for the person's yes. */
function isArrival(item: PendingDecisionItem): boolean {
  return item.kind === 'plan_review' && item.summary === 'waiting_human_arrived_after_stop';
}

export function oneLinePrompt(item: PendingDecisionItem, t: PageContext['t']): string {
  switch (item.kind) {
    case 'plan_review':
      if (isArrival(item)) return t('dec.oneLine.arrival', { task: item.taskTitle || item.taskId || '' });
      return t('dec.oneLine.plan_review', { ver: item.versionNo ?? 1 });
    case 'acceptance':
      return t('dec.oneLine.acceptance', { task: item.taskTitle || item.taskId || '' });
    case 'permission':
      return t('dec.oneLine.permission');
    case 'blocked':
      if (!item.taskId) return t('dec.oneLine.blocked_iteration');
      return t('dec.oneLine.blocked', { task: item.taskTitle || item.taskId || '' });
    case 'grant_reauth':
      return item.summary === 'scope_grant_revoked'
        ? t('dec.oneLine.grant_revoked')
        : t('dec.oneLine.grant_missing');
    case 'suggestion':
      return t('dec.oneLine.suggestion', {
        plugin: item.callerPluginId || '',
        title: item.summary || '',
      });
    case 'stray_files':
      return t('dec.oneLine.stray_files', { session: item.summary, dir: item.blockingDir || '' });
    case 'held_session':
      return t(item.summary === 'taken_over' ? 'dec.oneLine.session_taken_over' : 'dec.oneLine.session_paused', {
        task: item.taskTitle || item.taskId || '',
      });
    case 'landing_hold':
      return landingHoldText(
        {
          branch: item.fallbackBranch || '',
          targetRef: item.targetRef || '',
          dir: item.blockingDir,
          reason: item.blockingReason || '',
          taskIds: item.taskIds,
        },
        t,
      );
  }
}

registerPage({
  id: 'decisions',
  order: 15,
  mount(ctx: PageContext): PageHandle {
    ensureD2cStyles();
    let currentCtx = ctx;
    let activeKind: 'all' | DecisionKind = 'all';
    let filterIterId = '';
    let items: readonly PendingDecisionItem[] = [];
    let counts: Readonly<Record<string, number>> = {};
    let iterOpts: readonly { readonly id: string; readonly title: string }[] = [];
    let loading = true;
    let loadError: string | null = null;
    let loadSeq = 0;
    let disposed = false;

    const root = document.createElement('div');
    root.className = 'iter-page-host d2c-stack';
    root.setAttribute('data-testid', 'd2c-decisions-page');
    ctx.container.replaceChildren(root);

    const load = async (): Promise<void> => {
      const seq = ++loadSeq;
      loading = true;
      loadError = null;
      render();
      try {
        const res = (await currentCtx.sdk.call('ui.decisions.list', {})) as DecisionsListResponse;
        if (disposed || seq !== loadSeq) return;
        items = res.items ?? [];
        counts = res.countsByKind ?? {};
        iterOpts = res.iterations ?? [];
        currentCtx.recordCursor(res.revision, res.latestSeq);
      } catch (err) {
        if (disposed || seq !== loadSeq) return;
        loadError = err instanceof Error ? err.message : String(err);
      } finally {
        if (!disposed && seq === loadSeq) {
          loading = false;
          render();
        }
      }
    };

    const runAction = async (fn: () => Promise<void | string>): Promise<void> => {
      try {
        const but = await fn();
        currentCtx.ui.showToast(but || currentCtx.t('dec.doneToast'), { tone: but ? 'warn' : 'ok' });
        void load();
      } catch (err) {
        currentCtx.ui.showToast(err instanceof Error ? err.message : String(err), { tone: 'err' });
      }
    };

    const renderItemActions = (item: PendingDecisionItem) => {
      const { ui, t, sdk, navigate } = currentCtx;
      const jump = () =>
        navigate({
          page: 'detail',
          iterationId: item.iterationId,
          tab: item.targetTab || 'board',
        });

      switch (item.kind) {
        case 'plan_review':
          if (isArrival(item)) {
            const decide = (decision: 'accepted' | 'dismissed') => () =>
              void runAction(async () => {
                const res = (await sdk.call('ui.decisions.task.decide', {
                  iterationId: item.iterationId,
                  taskId: item.taskId,
                  decision,
                })) as { needsReauth?: boolean };
                return res.needsReauth ? t('board.addTasksNeedsReauth', { count: '1' }) : undefined;
              });
            return ui.html`
              <button type="button" class="fh-btn fh-btn--primary" data-testid="arrival-take" @click=${decide('accepted')}>
                ${t('dec.action.takeArrival')}
              </button>
              <button type="button" class="fh-btn fh-btn--secondary" data-testid="arrival-leave" @click=${decide('dismissed')}>
                ${t('dec.action.leaveArrival')}
              </button>
              <button type="button" class="fh-btn fh-btn--ghost" @click=${jump}>
                ${t('dec.action.openIteration')}
              </button>
            `;
          }
          return ui.html`
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              @click=${() =>
                void runAction(async () => {
                  await sdk.call('ui.iteration.plan.approve', {
                    iterationId: item.iterationId,
                    versionNo: item.versionNo,
                    expectedFingerprint: item.planFingerprint,
                  });
                })}
            >
              ${t('dec.action.approvePlan')}
            </button>
            <button
              type="button"
              class="fh-btn fh-btn--danger"
              @click=${async () => {
                const reason = await askRejectReason(currentCtx);
                if (!reason) return;
                await runAction(async () => {
                  await sdk.call('ui.iteration.plan.reject', {
                    iterationId: item.iterationId,
                    versionNo: item.versionNo,
                    expectedFingerprint: item.planFingerprint,
                    note: reason,
                  });
                });
              }}
            >
              ${t('dec.action.rejectPlan')}
            </button>
            <button type="button" class="fh-btn fh-btn--ghost" @click=${jump}>
              ${t('dec.action.viewPlan')}
            </button>
          `;

        case 'acceptance':
          return ui.html`
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              @click=${() =>
                void runAction(async () => {
                  await sdk.call('ui.iteration.task.accept', {
                    iterationId: item.iterationId,
                    taskId: item.taskId,
                  });
                })}
            >
              ${t('dec.action.acceptResult')}
            </button>
            <button
              type="button"
              class="fh-btn fh-btn--danger"
              @click=${async () => {
                const reason = await askRejectReason(currentCtx);
                if (!reason) return;
                await runAction(async () => {
                  await sdk.call('ui.iteration.task.reject', {
                    iterationId: item.iterationId,
                    taskId: item.taskId,
                    reason,
                  });
                });
              }}
            >
              ${t('dec.action.rejectResult')}
            </button>
            <button type="button" class="fh-btn fh-btn--ghost" @click=${jump}>
              ${t('dec.action.openIteration')}
            </button>
          `;

        case 'permission':
        case 'held_session':
          return ui.html`
            ${item.topicId
              ? ui.html`
                  <button
                    type="button"
                    class="fh-btn fh-btn--primary"
                    @click=${() => void sdk.openTopic(item.topicId!)}
                  >
                    ${t(item.kind === 'permission' ? 'dec.action.openCard' : 'dec.action.openHeld')}
                  </button>
                `
              : ui.nothing}
            <button type="button" class="fh-btn fh-btn--ghost" @click=${jump}>
              ${t('dec.action.openIteration')}
            </button>
          `;

        case 'blocked':
          if (!item.taskId) {
            return ui.html`
              <button type="button" class="fh-btn fh-btn--primary" @click=${jump}>
                ${t('dec.action.openIteration')}
              </button>
            `;
          }
          return ui.html`
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              @click=${async () => {
                const hint = await askReopenHint(currentCtx, item.taskTitle || item.taskId || '');
                if (hint === null) return;
                await runAction(async () => {
                  await sdk.call('ui.iteration.task.reopen', {
                    iterationId: item.iterationId,
                    taskId: item.taskId,
                    reason: hint,
                  });
                });
              }}
            >
              ${t('dec.action.retryTask')}
            </button>
            <button
              type="button"
              class="fh-btn fh-btn--secondary"
              @click=${() =>
                void runAction(async () => {
                  await sdk.call('ui.iteration.task.skip', {
                    iterationId: item.iterationId,
                    taskId: item.taskId,
                  });
                })}
            >
              ${t('dec.action.skipTask')}
            </button>
            <button type="button" class="fh-btn fh-btn--ghost" @click=${jump}>
              ${t('dec.action.openIteration')}
            </button>
          `;

        case 'suggestion':
          return ui.html`
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              @click=${() =>
                void runAction(async () => {
                  await sdk.call('ui.decisions.suggestion.decide', {
                    suggestionId: item.suggestionId,
                    decision: 'accepted',
                  });
                })}
            >
              ${t('dec.action.adoptSuggestion')}
            </button>
            <button
              type="button"
              class="fh-btn fh-btn--secondary"
              @click=${() =>
                void runAction(async () => {
                  await sdk.call('ui.decisions.suggestion.decide', {
                    suggestionId: item.suggestionId,
                    decision: 'dismissed',
                  });
                })}
            >
              ${t('dec.action.dismissSuggestion')}
            </button>
            <button type="button" class="fh-btn fh-btn--ghost" @click=${jump}>
              ${t('dec.action.openIteration')}
            </button>
          `;

        case 'stray_files':
          return ui.html`
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              @click=${() =>
                void runAction(async () => {
                  await sdk.call('ui.decisions.stray.seen', { requestId: item.requestId });
                })}
            >
              ${t('dec.action.straySeen')}
            </button>
            <button type="button" class="fh-btn fh-btn--ghost" @click=${jump}>
              ${t('dec.action.openIteration')}
            </button>
          `;

        case 'landing_hold':
          return ui.html`
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              data-testid="merge-fallback-btn"
              @click=${() =>
                void (async () => {
                  try {
                    const res = (await sdk.call('ui.decisions.landing.merge', {
                      iterationId: item.iterationId,
                    })) as {
                      result?: {
                        merged?: boolean;
                        stillBlocked?: boolean;
                        needsRework?: boolean;
                        reason?: string;
                        detail?: string;
                      };
                    };
                    const r = res?.result;
                    if (r?.merged) {
                      currentCtx.ui.showToast(t('dec.landingMergedToast'), { tone: 'ok' });
                    } else if (r?.reason === 'in_progress') {
                      currentCtx.ui.showToast(t('dec.landingInProgressToast'), { tone: 'info' });
                    } else if (r?.needsRework) {
                      currentCtx.ui.showToast(
                        t('dec.landingConflictToast', { detail: r.detail || '' }),
                        { tone: 'err' },
                      );
                    } else {
                      currentCtx.ui.showToast(
                        t('dec.landingStillBlockedToast', { detail: r?.detail || '' }),
                        { tone: 'warn' },
                      );
                    }
                    void load();
                  } catch (err) {
                    currentCtx.ui.showToast(
                      err instanceof Error ? err.message : String(err),
                      { tone: 'err' },
                    );
                  }
                })()}
            >
              ${t('dec.action.mergeFallback')}
            </button>
            <button type="button" class="fh-btn fh-btn--ghost" @click=${jump}>
              ${t('dec.action.openIteration')}
            </button>
          `;

        case 'grant_reauth':
          return ui.html`
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              data-testid="reauthorize-grant-btn"
              @click=${() =>
                void runAction(async () => {
                  await sdk.call('ui.iteration.grants.reauthorize', {
                    iterationId: item.iterationId,
                  });
                })}
            >
              ${t('dec.action.reauthorizeGrant')}
            </button>
            <button type="button" class="fh-btn fh-btn--ghost" @click=${jump}>
              ${t('dec.action.openIteration')}
            </button>
          `;
      }
    };

    const render = (): void => {
      const { ui, t, locale, navigate } = currentCtx;
      const visible = filterDecisions(items, activeKind, filterIterId);
      ui.render(
        ui.html`
          <header class="iter-header">
            <div class="iter-header-left">
              <div class="iter-title-row">
                <button
                  type="button"
                  class="fh-btn fh-btn--ghost"
                  @click=${() => navigate({ page: 'list' })}
                >
                  ${t('dec.backToList')}
                </button>
              </div>
              <div class="iter-title-row">
                <h1 class="iter-title">${t('dec.title')}</h1>
                ${items.length > 0 ? ui.renderBadge({ count: items.length, tone: 'warn' }) : ui.nothing}
              </div>
              <p class="iter-subtitle">${t('dec.subtitle')}</p>
            </div>
            <div class="iter-header-actions">
              <button type="button" class="fh-btn fh-btn--ghost" @click=${() => void load()}>
                ${t('shell.refresh')}
              </button>
            </div>
          </header>

          <div class="d2c-toolbar">
            <div class="d2c-chips">
              ${DECISION_KINDS.map(
                (k) => ui.html`
                  <button
                    type="button"
                    class="d2c-chip"
                    aria-pressed=${activeKind === k ? 'true' : 'false'}
                    @click=${() => {
                      activeKind = k;
                      render();
                    }}
                  >
                    <span>${t(`dec.filter.${k}`)}</span>
                    <span class="d2c-chip-count">${counts[k] ?? 0}</span>
                  </button>
                `,
              )}
            </div>
            ${iterOpts.length > 1
              ? ui.html`
                  <select
                    class="d2c-select"
                    .value=${filterIterId}
                    @change=${(e: Event) => {
                      filterIterId = (e.target as HTMLSelectElement).value;
                      render();
                    }}
                  >
                    <option value="">${t('dec.filterAllIterations')}</option>
                    ${iterOpts.map(
                      (it) => ui.html`<option value=${it.id} ?selected=${filterIterId === it.id}>${it.title}</option>`,
                    )}
                  </select>
                `
              : ui.nothing}
          </div>

          ${loadError
            ? ui.html`<div class="fh-card d2c-card">${loadError}</div>`
            : loading && items.length === 0
              ? ui.html`<div class="d2c-section-sub">...</div>`
              : visible.length === 0
                ? ui.html`
                    <div class="fh-card d2c-card">
                      <strong>${t('dec.emptyTitle')}</strong>
                      <p class="d2c-section-sub">${t('dec.emptyBody')}</p>
                    </div>
                  `
                : ui.html`
                    <div class="d2c-list">
                      ${visible.map(
                        (item) => ui.html`
                          <article class="fh-card d2c-card" data-decision-id=${item.id} data-decision-kind=${item.kind}>
                            <div class="d2c-card-head">
                              <div class="d2c-card-title-row">
                                ${ui.renderTag({
                                  label: t(isArrival(item) ? 'dec.kind.arrival' : `dec.kind.${item.kind}`),
                                  tone:
                                    item.kind === 'permission' ||
                                    item.kind === 'blocked' ||
                                    item.kind === 'landing_hold' ||
                                    item.kind === 'stray_files'
                                      ? 'warn'
                                      : 'accent',
                                })}
                                <strong>${item.iterationTitle}</strong>
                              </div>
                              <span class="d2c-kv-label">${formatShortTime(item.createdAt, locale)}</span>
                            </div>
                            <p class="d2c-card-body"><strong>${oneLinePrompt(item, t)}</strong></p>
                            ${whyLines(item, t).map((line) => ui.html`<p class="d2c-section-sub">${line}</p>`)}
                            ${(item.kind === 'landing_hold' || item.kind === 'stray_files') && item.reasons && item.reasons.length > 0
                              ? ui.html`<p class="d2c-section-sub">${t('hold.files', { files: item.reasons.join(', ') })}</p>`
                              : ui.nothing}
                            <div class="d2c-actions">${renderItemActions(item)}</div>
                          </article>
                        `,
                      )}
                    </div>
                  `}
        `,
        root,
      );
    };

    const unsub = ctx.onPush(() => {
      void load();
    });
    void load();

    return {
      update(nextCtx: PageContext) {
        currentCtx = nextCtx;
        void load();
      },
      onLocaleChange(nextLocale) {
        currentCtx = withLocale(currentCtx, nextLocale);
        render();
      },
      dispose() {
        disposed = true;
        unsub();
      },
    };
  },
});
