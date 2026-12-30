import {
  BOARD_COLUMN_ORDER,
  DEFAULT_COLUMN_PAGE_SIZE,
  filterBoardColumns,
  formatResumeTime,
  nextColumnLimit,
  orderBoardColumns,
  sliceColumnTasks,
  type BoardColumnId,
  type BoardFilterMode,
  type BoardLimitNotice,
  type BoardResponse,
  type BoardTaskCard,
  type PendingConfirmationRecord,
} from '../core/board-state.js';
import { withLocale } from '../core/i18n.js';
import { formatTokens } from '../core/format.js';
import { landingHoldText } from '../core/landing-hold.js';
import { registerTab } from '../core/registry.js';
import type { TabContext, TabHandle } from '../core/types.js';
import { waitReasonText } from '../core/wait-reason.js';
import { columnLabel, extraTriggerLabels, waitingKindLabel } from './board/labels.js';
import { registerLifecycleDetailActions, rememberIterationMainTopic } from './board/lifecycle.js';
import { ensureBoardStyles } from './board/styles.js';
import { openTaskDetailDialog } from './board/task-detail.js';
import { openAddTasksDialog } from './board/add-tasks-dialog.js';

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? 'Unknown error');
}

function limitScopeLabel(scope: string | undefined, t: TabContext['t']): string {
  switch (scope) {
    case 'manager':
      return t('board.limitScopeManager');
    case 'worker':
      return t('board.limitScopeWorker');
    default:
      return t('board.limitScopeAll');
  }
}

function describeLimit(
  notice: BoardLimitNotice,
  locale: string,
  t: TabContext['t'],
): { title: string; body: string; resume: string; tone: 'warn' | 'err' | 'info' } {
  const resumeText = notice.resumeAt
    ? t('board.limitResumeAt', { time: formatResumeTime(notice.resumeAt, Date.now(), locale) })
    : '';

  switch (notice.kind) {
    case 'waiting_for_grant':
      return {
        title: t('board.limitWaitingGrantTitle'),
        body:
          notice.reason === 'revoked'
            ? t('board.limitWaitingGrantRevokedBody')
            : t('board.limitWaitingGrantBody'),
        resume: t('board.limitResumeGrant'),
        tone: 'warn',
      };
    case 'landing_hold':
      return {
        title: t('hold.title'),
        body: notice.hold ? landingHoldText(notice.hold, t) : '',
        resume: notice.hold?.files?.length ? t('hold.files', { files: notice.hold.files.join(', ') }) : '',
        tone: 'warn',
      };
    case 'paused_scheduling':
      return {
        title: t('board.limitPausedSchedulingTitle'),
        body: notice.reason ? `${t('board.limitPausedSchedulingBody')} ${notice.reason}` : t('board.limitPausedSchedulingBody'),
        resume: t('board.limitResumeManual'),
        tone: 'warn',
      };
    case 'paused_immediate':
      return {
        title: t('board.limitPausedImmediateTitle'),
        body: notice.reason ? `${t('board.limitPausedImmediateBody')} ${notice.reason}` : t('board.limitPausedImmediateBody'),
        resume: t('board.limitResumeManual'),
        tone: 'err',
      };
    case 'outside_time_window':
      return {
        title: t('board.limitOutsideWindowTitle'),
        body: notice.reason
          ? t('board.limitOutsideWindowBodyTz', { tz: notice.reason })
          : t('board.limitOutsideWindowBody'),
        resume: resumeText,
        tone: 'info',
      };
    case 'deadline_reached':
      return {
        title: t('board.limitDeadlineTitle'),
        body: t('board.limitDeadlineBody'),
        resume: '',
        tone: 'warn',
      };
    case 'max_tasks_reached':
      return {
        title: t('board.limitMaxTasksTitle'),
        body: t('board.limitMaxTasksBody', {
          used: String(notice.used ?? 0),
          limit: String(notice.limit ?? 0),
        }),
        resume: '',
        tone: 'warn',
      };
    case 'schedule_window':
      return {
        title: t('board.limitScheduleWindowTitle'),
        body: notice.reason
          ? `${t('board.limitScheduleWindowBody')} (${notice.reason})`
          : t('board.limitScheduleWindowBody'),
        resume: resumeText,
        tone: 'info',
      };
    case 'daily_token_limit':
      return {
        title: t('board.limitDailyTokenTitle'),
        body: t('board.limitDailyTokenBody', {
          used: formatTokens(notice.used ?? 0),
          limit: formatTokens(notice.limit ?? 0),
          scope: limitScopeLabel(notice.scope, t),
        }),
        resume: resumeText,
        tone: 'warn',
      };
    case 'agent_quota':
      return {
        title: t('board.limitAgentQuotaTitle'),
        body: t('board.limitAgentQuotaBody', {
          agents: (notice.agents ?? []).join(', '),
        }),
        resume: resumeText,
        tone: 'warn',
      };
    case 'all_agents_unavailable':
    default:
      return {
        title: t('board.limitAllAgentsTitle'),
        body: t('board.limitAllAgentsBody', {
          agents: (notice.agents ?? []).join(', '),
        }),
        resume: resumeText,
        tone: 'err',
      };
  }
}

registerLifecycleDetailActions();

registerTab({
  id: 'board',
  order: 10,
  labelKey: 'board.tabLabel',
  badge: (header) => (header.waitingHumanCount > 0 ? header.waitingHumanCount : undefined),
  mount(ctx: TabContext): TabHandle {
    ensureBoardStyles();

    let currentCtx = ctx;
    let board: BoardResponse | null = null;
    let loading = true;
    let loadError: string | null = null;
    let disposed = false;

    let searchQuery = '';
    let filterMode: BoardFilterMode = 'all';
    let focusColumn: BoardColumnId | 'all' = 'all';
    const columnLimits = new Map<BoardColumnId, number>();

    let inlineRejectTaskId: string | null = null;
    let inlineRejectReason = '';
    let inlineRejectError: string | null = null;
    let busyTaskId: string | null = null;

    const root = document.createElement('div');
    root.className = 'iter-board-wrap';
    ctx.container.replaceChildren(root);

    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReload = (): void => {
      if (disposed) return;
      if (reloadTimer !== null) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        void fetchBoard();
      }, 150);
    };

    const fetchBoard = async (): Promise<void> => {
      if (disposed) return;
      const isInitial = board === null;
      if (isInitial) {
        loading = true;
        renderBoard();
      }
      try {
        const res = (await currentCtx.sdk.call('ui.iteration.board', {
          iterationId: currentCtx.iterationId,
        })) as BoardResponse;
        if (disposed) return;
        board = res;
        loadError = null;
        rememberIterationMainTopic(currentCtx.iterationId, res.mainTopicId);
        currentCtx.recordCursor(res.revision, res.latestSeq);
      } catch (err) {
        if (disposed) return;
        loadError = errorMessage(err);
      } finally {
        if (!disposed) {
          loading = false;
          renderBoard();
        }
      }
    };

    const handleInlineAccept = async (card: BoardTaskCard): Promise<void> => {
      if (busyTaskId) return;
      busyTaskId = card.id;
      renderBoard();
      try {
        await currentCtx.sdk.call('ui.iteration.task.accept', {
          iterationId: currentCtx.iterationId,
          taskId: card.id,
        });
        currentCtx.ui.showToast(currentCtx.t('board.acceptSuccess'), { tone: 'ok' });
        await fetchBoard();
      } catch (err) {
        currentCtx.ui.showToast(errorMessage(err), { tone: 'err' });
      } finally {
        busyTaskId = null;
        renderBoard();
      }
    };

    const handleInlineRejectSubmit = async (card: BoardTaskCard): Promise<void> => {
      if (busyTaskId) return;
      if (!inlineRejectReason.trim()) {
        inlineRejectError = currentCtx.t('board.rejectReasonRequired');
        renderBoard();
        return;
      }
      busyTaskId = card.id;
      inlineRejectError = null;
      renderBoard();
      try {
        await currentCtx.sdk.call('ui.iteration.task.reject', {
          iterationId: currentCtx.iterationId,
          taskId: card.id,
          reason: inlineRejectReason.trim(),
        });
        inlineRejectTaskId = null;
        inlineRejectReason = '';
        currentCtx.ui.showToast(currentCtx.t('board.rejectSuccess'), { tone: 'ok' });
        await fetchBoard();
      } catch (err) {
        inlineRejectError = errorMessage(err);
      } finally {
        busyTaskId = null;
        renderBoard();
      }
    };

    const handleCancelConfirmation = async (conf: PendingConfirmationRecord): Promise<void> => {
      try {
        await currentCtx.sdk.call('ui.iteration.lifecycle.confirm.cancel', {
          confirmationId: conf.confirmationId,
        });
        currentCtx.ui.showToast(currentCtx.t('board.pendingConfirmCancelled'), { tone: 'ok' });
        await fetchBoard();
      } catch (err) {
        currentCtx.ui.showToast(errorMessage(err), { tone: 'err' });
      }
    };

    const renderTaskCard = (card: BoardTaskCard) => {
      const { ui, t } = currentCtx;
      const isWaitingCol = card.column === 'waiting_human';
      const isRejectOpen = inlineRejectTaskId === card.id;
      const isBusy = busyTaskId === card.id;
      const summaryText = card.waitingSummary ? waitReasonText(card.waitingSummary, t) : '';
      const triggerTags = isWaitingCol ? extraTriggerLabels(card.waitingTriggers, summaryText, t, 2) : [];

      return ui.html`
        <article
          class=${`iter-task-card ${isWaitingCol ? 'iter-task-card--waiting' : ''}`}
          data-task-id=${card.id}
        >
          <button
            type="button"
            class="iter-task-open-btn"
            @click=${() =>
              openTaskDetailDialog(
                currentCtx,
                currentCtx.iterationId,
                card.id,
                () => {
                void fetchBoard();
                },
                card.title,
              )}
          >
            <div class="iter-task-head">
              <span class="iter-task-title">${card.title}</span>
              <span class="iter-task-id">${card.id}</span>
            </div>
            ${isWaitingCol || card.waitingKind === 'landing'
              ? ui.html`
                  <div class="iter-task-waiting-box">
                    <div><strong>${waitingKindLabel(card.waitingKind, t)}</strong></div>
                    ${summaryText ? ui.html`<div>${summaryText}</div>` : ui.nothing}
                  </div>
                `
              : ui.nothing}
            <div class="iter-task-meta">
              <span>${t('board.badgePriority', { priority: card.priority })}</span>
              ${card.activeAgentId ? ui.html`<span>· ${card.activeAgentId}</span>` : ui.nothing}
              ${card.currentAttempt > 0
                ? ui.html`<span>· ${t('board.badgeAttempt', { n: card.currentAttempt })}</span>`
                : ui.nothing}
              ${(card.reworkCount ?? 0) > 0
                ? ui.html`<span>· ${t('board.badgeRework', { n: card.reworkCount ?? 0 })}</span>`
                : ui.nothing}
              ${(card.changedFileCount ?? 0) > 0
                ? ui.html`<span>· ${t('board.badgeFiles', { n: card.changedFileCount ?? 0 })}</span>`
                : ui.nothing}
            </div>
            ${card.needsRecheck || card.humanConfirmMarked || card.acceptedAnyway || triggerTags.length > 0
              ? ui.html`
                  <div class="iter-chip-row">
                    ${card.needsRecheck
                      ? ui.renderTag({ label: t('board.badgeNeedsRecheck'), tone: 'warn' })
                      : ui.nothing}
                    ${card.humanConfirmMarked
                      ? ui.renderTag({ label: t('board.badgeHumanCheck'), tone: 'warn' })
                      : ui.nothing}
                    ${card.acceptedAnyway
                      ? ui.renderTag({ label: t('board.badgeAcceptedAnyway'), tone: 'warn' })
                      : ui.nothing}
                    ${triggerTags.map((label) => ui.renderTag({ label, tone: 'warn' }))}
                  </div>
                `
              : ui.nothing}
          </button>

          ${isWaitingCol && (card.canAccept || card.canReject)
            ? ui.html`
                <div class="iter-task-inline-actions">
                  ${card.canAccept
                    ? ui.html`
                        <button
                          type="button"
                          class="fh-btn fh-btn--primary"
                          data-action="accept"
                          ?disabled=${isBusy}
                          @click=${() => void handleInlineAccept(card)}
                        >
                          ${t('board.actionAccept')}
                        </button>
                      `
                    : ui.nothing}
                  ${card.canReject
                    ? ui.html`
                        <button
                          type="button"
                          class="fh-btn fh-btn--danger"
                          data-action="reject"
                          ?disabled=${isBusy}
                          @click=${() => {
                            if (isRejectOpen) {
                              inlineRejectTaskId = null;
                              inlineRejectError = null;
                            } else {
                              inlineRejectTaskId = card.id;
                              inlineRejectReason = '';
                              inlineRejectError = null;
                            }
                            renderBoard();
                          }}
                        >
                          ${t('board.actionReject')}
                        </button>
                      `
                    : ui.nothing}
                  ${card.activeTopicId
                    ? ui.html`
                        <button
                          type="button"
                          class="fh-btn fh-btn--ghost"
                          @click=${() => currentCtx.sdk.openTopic(card.activeTopicId!)}
                        >
                          ${t('board.actionOpenSession')}
                        </button>
                      `
                    : ui.nothing}
                </div>
                ${isRejectOpen
                  ? ui.html`
                      <div class="iter-reject-inline">
                        <textarea
                          .value=${inlineRejectReason}
                          placeholder=${t('board.rejectReasonPlaceholder')}
                          @input=${(ev: Event) => {
                            inlineRejectReason = (ev.target as HTMLTextAreaElement).value;
                          }}
                        ></textarea>
                        ${inlineRejectError
                          ? ui.html`<p class="iter-error-inline">${inlineRejectError}</p>`
                          : ui.nothing}
                        <div class="iter-detail-action-row">
                          <button
                            type="button"
                            class="fh-btn fh-btn--danger"
                            data-action="confirm-reject"
                            ?disabled=${isBusy}
                            @click=${() => void handleInlineRejectSubmit(card)}
                          >
                            ${t('board.actionConfirmReject')}
                          </button>
                          <button
                            type="button"
                            class="fh-btn fh-btn--ghost"
                            ?disabled=${isBusy}
                            @click=${() => {
                              inlineRejectTaskId = null;
                              inlineRejectError = null;
                              renderBoard();
                            }}
                          >
                            ${t('board.actionCancel')}
                          </button>
                        </div>
                      </div>
                    `
                  : ui.nothing}
              `
            : ui.nothing}
        </article>
      `;
    };

    const renderBoard = (): void => {
      const { ui, t, locale } = currentCtx;

      if (loading && !board) {
        ui.render(ui.html`<p class="iter-detail-muted">${t('board.loading')}</p>`, root);
        return;
      }

      if (loadError && !board) {
        ui.render(ui.renderNotice({ tone: 'err', message: loadError }), root);
        return;
      }

      if (!board) return;

      const orderedAll = orderBoardColumns(board.columns);
      const totalTasks = orderedAll.reduce((acc, col) => acc + col.tasks.length, 0);
      const filteredCols = filterBoardColumns(orderedAll, searchQuery, filterMode, focusColumn);
      const filteredTotal = filteredCols.reduce((acc, col) => acc + col.tasks.length, 0);
      const pendingConfs = board.lifecycle.pendingConfirmations ?? [];

      ui.render(
        ui.html`
          ${board.limits.length > 0 || pendingConfs.length > 0
            ? ui.html`
                <div class="iter-board-banners">
                  ${board.limits.map((lim) => {
                    const info = describeLimit(lim, locale, t);
                    const cls =
                      info.tone === 'err'
                        ? 'iter-limit-banner iter-limit-banner--err'
                        : info.tone === 'info'
                          ? 'iter-limit-banner iter-limit-banner--info'
                          : 'iter-limit-banner';
                    return ui.html`
                      <div class=${cls} role="status">
                        <div class="iter-limit-main">
                          <div class="iter-limit-title">${info.title}</div>
                          <div class="iter-limit-desc">${info.body}</div>
                          ${info.resume
                            ? ui.html`<div class="iter-limit-resume">${info.resume}</div>`
                            : ui.nothing}
                        </div>
                      </div>
                    `;
                  })}
                  ${pendingConfs.map(
                    (conf) => ui.html`
                      <div class="iter-limit-banner iter-limit-banner--info" role="status">
                        <div class="iter-limit-main">
                          <div class="iter-limit-title">${t('board.pendingConfirmTitle')}</div>
                          <div class="iter-limit-desc">
                            ${conf.action === 'delete'
                              ? t('board.pendingConfirmDelete')
                              : t('board.pendingConfirmTerminate')}
                          </div>
                        </div>
                        <div class="iter-detail-action-row">
                          ${board?.mainTopicId
                            ? ui.html`
                                <button
                                  type="button"
                                  class="fh-btn fh-btn--primary"
                                  @click=${() =>
                                    currentCtx.sdk.openTopic(
                                      board!.mainTopicId!,
                                    )}
                                >
                                  ${t('board.pendingConfirmOpenTopic')}
                                </button>
                              `
                            : ui.nothing}
                          <button
                            type="button"
                            class="fh-btn fh-btn--ghost"
                            @click=${() => void handleCancelConfirmation(conf)}
                          >
                            ${t('board.pendingConfirmCancel')}
                          </button>
                        </div>
                      </div>
                    `,
                  )}
                </div>
              `
            : ui.nothing}

          <div class="iter-board-controls">
            <div class="iter-board-search-row">
              ${board.iteration.status !== 'terminated'
                ? ui.html`
                    <button
                      type="button"
                      class="fh-btn fh-btn--primary"
                      data-testid="board-add-tasks-btn"
                      @click=${() =>
                        openAddTasksDialog(currentCtx, currentCtx.iterationId, async () => {
                          await fetchBoard();
                        })}
                    >
                      ${t('board.addTasksBtn')}
                    </button>
                  `
                : ui.nothing}
              <input
                type="search"
                class="fh-input iter-board-search-input"
                .value=${searchQuery}
                placeholder=${t('board.searchPlaceholder')}
                aria-label=${t('board.searchPlaceholder')}
                @input=${(ev: Event) => {
                  searchQuery = (ev.target as HTMLInputElement).value;
                  renderBoard();
                }}
              />
              <div class="iter-chip-row">
                ${(['all', 'needs_recheck', 'human_marked'] as const).map((mode) => {
                  const labelKey =
                    mode === 'all'
                      ? 'board.filterAll'
                      : mode === 'needs_recheck'
                        ? 'board.filterRecheck'
                        : 'board.filterHumanMarked';
                  return ui.html`
                    <button
                      type="button"
                      class=${`iter-chip ${filterMode === mode ? 'iter-chip--active' : ''}`}
                      @click=${() => {
                        filterMode = mode;
                        renderBoard();
                      }}
                    >
                      ${t(labelKey)}
                    </button>
                  `;
                })}
              </div>
            </div>

            <div class="iter-chip-row" role="group" aria-label=${t('board.allColumns')}>
              <button
                type="button"
                class=${`iter-chip ${focusColumn === 'all' ? 'iter-chip--active' : ''}`}
                @click=${() => {
                  focusColumn = 'all';
                  renderBoard();
                }}
              >
                ${t('board.allColumns')}
                <span class="iter-chip-count">${totalTasks}</span>
              </button>
              ${BOARD_COLUMN_ORDER.map((cid) => {
                const colData = orderedAll.find((c) => c.id === cid);
                const count = colData?.tasks.length ?? 0;
                return ui.html`
                  <button
                    type="button"
                    class=${`iter-chip ${focusColumn === cid ? 'iter-chip--active' : ''} ${
                      cid === 'waiting_human' && count > 0 ? 'iter-chip--waiting' : ''
                    }`}
                    @click=${() => {
                      focusColumn = cid;
                      renderBoard();
                    }}
                  >
                    ${columnLabel(cid, t)}
                    <span class="iter-chip-count">${count}</span>
                  </button>
                `;
              })}
            </div>
          </div>

          ${totalTasks === 0
            ? ui.renderEmptyState({
                title: t('board.emptyBoardTitle'),
                description: t('board.emptyBoardDescription'),
              })
            : filteredTotal === 0
              ? ui.renderEmptyState({
                  title: t('board.noMatchesTitle'),
                  description: t('board.noMatchesDescription'),
                })
              : ui.html`
                  <div
                    class=${`iter-board-grid ${
                      focusColumn !== 'all' ? 'iter-board-grid--single' : ''
                    }`}
                  >
                    ${filteredCols.map((col) => {
                      const limit = columnLimits.get(col.id) ?? DEFAULT_COLUMN_PAGE_SIZE;
                      const sliced = sliceColumnTasks(col.tasks, limit);
                      return ui.html`
                        <section
                          class=${`iter-col ${
                            col.id === 'waiting_human' ? 'iter-col--waiting' : ''
                          }`}
                          data-column-id=${col.id}
                        >
                          <header class="iter-col-head">
                            <h3 class="iter-col-title">${columnLabel(col.id, t)}</h3>
                            ${ui.renderBadge({
                              count: col.count,
                              tone:
                                col.id === 'waiting_human' && col.count > 0
                                  ? 'warn'
                                  : col.id === 'blocked' && col.count > 0
                                    ? 'err'
                                    : 'neutral',
                              max: 999,
                            })}
                          </header>
                          <div class="iter-col-cards">
                            ${sliced.visible.length === 0
                              ? ui.html`<div class="iter-col-empty">${t('board.colEmpty')}</div>`
                              : sliced.visible.map((card) => renderTaskCard(card))}
                          </div>
                          ${sliced.hiddenCount > 0
                            ? ui.html`
                                <div class="iter-col-more">
                                  <button
                                    type="button"
                                    class="fh-btn fh-btn--secondary"
                                    @click=${() => {
                                      columnLimits.set(
                                        col.id,
                                        nextColumnLimit(limit, DEFAULT_COLUMN_PAGE_SIZE * 2),
                                      );
                                      renderBoard();
                                    }}
                                  >
                                    ${t('board.showMore', { count: sliced.hiddenCount })}
                                  </button>
                                  <button
                                    type="button"
                                    class="fh-btn fh-btn--ghost"
                                    @click=${() => {
                                      columnLimits.set(col.id, col.tasks.length);
                                      renderBoard();
                                    }}
                                  >
                                    ${t('board.showAll')}
                                  </button>
                                </div>
                              `
                            : ui.nothing}
                        </section>
                      `;
                    })}
                  </div>
                `}
        `,
        root,
      );
    };

    const unsubPush = ctx.onPush((ev) => {
      if (ev.kind === 'state.changed' || ev.kind === 'sync.caught_up') {
        scheduleReload();
      }
    });

    void fetchBoard();

    return {
      update(nextCtx: TabContext) {
        const iterChanged = nextCtx.iterationId !== currentCtx.iterationId;
        currentCtx = nextCtx;
        if (iterChanged) {
          board = null;
          columnLimits.clear();
          inlineRejectTaskId = null;
          void fetchBoard();
        } else {
          renderBoard();
        }
      },
      onLocaleChange(nextLocale) {
        currentCtx = withLocale(currentCtx, nextLocale);
        renderBoard();
      },
      dispose() {
        disposed = true;
        unsubPush();
        if (reloadTimer !== null) clearTimeout(reloadTimer);
      },
    };
  },
});
