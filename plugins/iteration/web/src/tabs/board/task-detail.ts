import {
  normalizePriority,
  type TaskDetailResponse,
} from '../../core/board-state.js';
import { dedupeWaitReasons } from '../../core/wait-reason.js';
import type { PageContext } from '../../core/types.js';
import {
  extraTriggerLabels,
  roleLabel,
  taskStatusLabel,
  taskStatusTone,
  verifyOutcomeLabel,
  verifyOutcomeTone,
  waitingKindLabel,
} from './labels.js';

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? 'Unknown error');
}

export function openTaskDetailDialog(
  ctx: PageContext,
  iterationId: string,
  taskId: string,
  onMutated: () => void,
  taskTitle?: string,
): void {
  const { ui, t, sdk } = ctx;
  const bodyHost = document.createElement('div');
  bodyHost.className = 'iter-detail-body';

  let detail: TaskDetailResponse | null = null;
  let loading = true;
  let loadErr: string | null = null;
  let busy = false;
  let actionErr: string | null = null;

  let showRejectBox = false;
  let rejectReason = '';
  let showAcceptAnywayBox = false;
  let acceptAnywayReason = '';
  let priorityDraft = '';
  let showSkipBox = false;
  let skipReason = '';
  let showReopenBox = false;
  let reopenReason = '';

  const openTopic = (topicId: string): void => {
    if (!topicId) return;
    dlg.close(false);
    sdk.openTopic(topicId);
  };

  const runMutation = async (fn: () => Promise<void>, toastKey: string): Promise<void> => {
    if (busy) return;
    busy = true;
    actionErr = null;
    renderBody();
    try {
      await fn();
      ui.showToast(t(toastKey), { tone: 'ok' });
      onMutated();
      await fetchDetail();
    } catch (err) {
      actionErr = errorMessage(err);
    } finally {
      busy = false;
      renderBody();
    }
  };

  const fetchDetail = async (): Promise<void> => {
    loading = detail === null;
    loadErr = null;
    renderBody();
    try {
      const res = (await sdk.call('ui.iteration.task.detail', {
        iterationId,
        taskId,
      })) as TaskDetailResponse;
      detail = res;
      priorityDraft = String(res.task.priority);
      ctx.recordCursor(res.revision, res.latestSeq);
    } catch (err) {
      loadErr = errorMessage(err);
    } finally {
      loading = false;
      renderBody();
    }
  };

  const renderBody = (): void => {
    if (loading) {
      ui.render(ui.html`<p class="iter-detail-muted">${t('board.detailLoading')}</p>`, bodyHost);
      return;
    }
    if (loadErr || !detail) {
      ui.render(
        ui.renderNotice({ tone: 'err', message: loadErr ?? t('board.loadError') }),
        bodyHost,
      );
      return;
    }

    const d = detail;
    const task = d.task;
    const downstream = d.affectedDownstream ?? [];
    const anyway = d.acceptances.at(-1)?.acceptedAnyway ? d.acceptances.at(-1) : undefined;
    const waitingLines = dedupeWaitReasons([d.waitingSummary, d.waitingDetail], t);
    const waitingTags = extraTriggerLabels(d.waitingTriggers, '', t).filter((label) => !waitingLines.includes(label));

    ui.render(
      ui.html`
        <div class="iter-detail-section">
          <div class="iter-detail-item-head">
            <div class="iter-chip-row">
              ${ui.renderTag({
                label: taskStatusLabel(task.status, t),
                tone: taskStatusTone(task.status),
              })}
              ${ui.renderTag({
                label: t('board.badgePriority', { priority: task.priority }),
                tone: 'neutral',
              })}
              ${d.humanConfirmMarked
                ? ui.renderTag({ label: t('board.badgeHumanCheck'), tone: 'warn' })
                : ui.nothing}
              ${task.needsRecheck
                ? ui.renderTag({ label: t('board.badgeNeedsRecheck'), tone: 'warn' })
                : ui.nothing}
              ${anyway
                ? ui.renderTag({ label: t('board.badgeAcceptedAnyway'), tone: 'warn' })
                : ui.nothing}
            </div>
            <span class="iter-task-id">${task.id}</span>
          </div>
          ${task.needsRecheck && task.recheckSourceTaskId
            ? ui.renderNotice({
                tone: 'warn',
                message: t('board.recheckHint', { source: task.recheckSourceTaskId }),
              })
            : ui.nothing}
          ${anyway?.reason ? ui.html`<p class="iter-detail-text">${anyway.reason}</p>` : ui.nothing}
          ${actionErr ? ui.html`<p class="iter-error-inline">${actionErr}</p>` : ui.nothing}
        </div>

        ${d.canAccept || d.canAcceptAnyway || d.canReject || d.waitingKind === 'blocked'
          ? ui.html`
              <div class="iter-detail-section">
                <h4 class="iter-detail-sec-title">${t('board.detailWaitingDecision')}</h4>
                <div class="iter-task-waiting-box">
                  ${waitingKindLabel(d.waitingKind, t)
                    ? ui.html`<div><strong>${waitingKindLabel(d.waitingKind, t)}</strong></div>`
                    : ui.nothing}
                  ${waitingLines.map(
                    (line) => ui.html`<div data-testid="task-waiting-line">${line}</div>`,
                  )}
                  ${waitingTags.length > 0
                    ? ui.html`
                        <div class="iter-chip-row" style="margin-top:6px">
                          ${waitingTags.map((label) => ui.renderTag({ label, tone: 'warn' }))}
                        </div>
                      `
                    : ui.nothing}
                </div>
                <div class="iter-detail-action-row">
                  ${d.canAccept
                    ? ui.html`
                        <button
                          type="button"
                          class="fh-btn fh-btn--primary"
                          ?disabled=${busy}
                          @click=${() =>
                            void runMutation(async () => {
                              await sdk.call('ui.iteration.task.accept', {
                                iterationId,
                                taskId: task.id,
                              });
                            }, 'board.acceptSuccess')}
                        >
                          ${t('board.actionAccept')}
                        </button>
                      `
                    : ui.nothing}
                  ${d.canAcceptAnyway
                    ? ui.html`
                        <button
                          type="button"
                          class="fh-btn fh-btn--primary"
                          data-testid="task-accept-anyway-btn"
                          ?disabled=${busy}
                          @click=${() => {
                            showAcceptAnywayBox = !showAcceptAnywayBox;
                            actionErr = null;
                            renderBody();
                          }}
                        >
                          ${t('board.actionAcceptAnyway')}
                        </button>
                      `
                    : ui.nothing}
                  ${d.canReject
                    ? ui.html`
                        <button
                          type="button"
                          class="fh-btn fh-btn--danger"
                          ?disabled=${busy}
                          @click=${() => {
                            showRejectBox = !showRejectBox;
                            actionErr = null;
                            renderBody();
                          }}
                        >
                          ${t('board.actionReject')}
                        </button>
                      `
                    : ui.nothing}
                </div>
                ${showAcceptAnywayBox
                  ? ui.html`
                      <div class="iter-reject-inline">
                        <textarea
                          .value=${acceptAnywayReason}
                          placeholder=${t('board.acceptAnywayReasonPlaceholder')}
                          @input=${(ev: Event) => {
                            acceptAnywayReason = (ev.target as HTMLTextAreaElement).value;
                          }}
                        ></textarea>
                        <div class="iter-detail-action-row">
                          <button
                            type="button"
                            class="fh-btn fh-btn--primary"
                            ?disabled=${busy}
                            @click=${() => {
                              if (!acceptAnywayReason.trim()) {
                                actionErr = t('board.acceptAnywayReasonRequired');
                                renderBody();
                                return;
                              }
                              void runMutation(async () => {
                                await sdk.call('ui.iteration.task.accept', {
                                  iterationId,
                                  taskId: task.id,
                                  reason: acceptAnywayReason.trim(),
                                  overrideVerification: true,
                                });
                                showAcceptAnywayBox = false;
                                acceptAnywayReason = '';
                              }, 'board.acceptSuccess');
                            }}
                          >
                            ${t('board.actionConfirmAcceptAnyway')}
                          </button>
                          <button
                            type="button"
                            class="fh-btn fh-btn--ghost"
                            ?disabled=${busy}
                            @click=${() => {
                              showAcceptAnywayBox = false;
                              renderBody();
                            }}
                          >
                            ${t('board.actionCancel')}
                          </button>
                        </div>
                      </div>
                    `
                  : ui.nothing}
                ${showRejectBox
                  ? ui.html`
                      <div class="iter-reject-inline">
                        <textarea
                          .value=${rejectReason}
                          placeholder=${t('board.rejectReasonPlaceholder')}
                          @input=${(ev: Event) => {
                            rejectReason = (ev.target as HTMLTextAreaElement).value;
                          }}
                        ></textarea>
                        <div class="iter-detail-action-row">
                          <button
                            type="button"
                            class="fh-btn fh-btn--danger"
                            ?disabled=${busy}
                            @click=${() => {
                              if (!rejectReason.trim()) {
                                actionErr = t('board.rejectReasonRequired');
                                renderBody();
                                return;
                              }
                              void runMutation(async () => {
                                await sdk.call('ui.iteration.task.reject', {
                                  iterationId,
                                  taskId: task.id,
                                  reason: rejectReason.trim(),
                                });
                                showRejectBox = false;
                                rejectReason = '';
                              }, 'board.rejectSuccess');
                            }}
                          >
                            ${t('board.actionConfirmReject')}
                          </button>
                          <button
                            type="button"
                            class="fh-btn fh-btn--ghost"
                            ?disabled=${busy}
                            @click=${() => {
                              showRejectBox = false;
                              renderBody();
                            }}
                          >
                            ${t('board.actionCancel')}
                          </button>
                        </div>
                      </div>
                    `
                  : ui.nothing}
              </div>
            `
          : ui.nothing}

        <div class="iter-detail-section">
          <h4 class="iter-detail-sec-title">${t('board.detailDescription')}</h4>
          <p class="iter-detail-text">
            ${task.description?.trim() ? task.description : t('board.detailNoDescription')}
          </p>
          <h4 class="iter-detail-sec-title" style="margin-top:6px">${t('board.detailCriteria')}</h4>
          <p class="iter-detail-text">
            ${task.acceptanceCriteria?.trim()
              ? task.acceptanceCriteria
              : t('board.detailNoCriteria')}
          </p>
        </div>

        <div class="iter-detail-section">
          <h4 class="iter-detail-sec-title">
            ${t('board.detailAttempts', { count: d.attempts.length })}
          </h4>
          ${d.attempts.length === 0
            ? ui.html`<p class="iter-detail-muted">${t('board.detailNoAttempts')}</p>`
            : d.attempts.map(
                (att) => ui.html`
                  <div class="iter-detail-item">
                    <div class="iter-detail-item-head">
                      <strong>
                        ${t('board.badgeAttempt', { n: att.attemptNo })} · ${roleLabel(att.role, t)} ·
                        ${att.agentId}${att.model ? ` (${att.model})` : ''}
                      </strong>
                      ${att.topicId
                        ? ui.html`
                            <button
                              type="button"
                              class="fh-btn fh-btn--secondary"
                              @click=${() => openTopic(att.topicId!)}
                            >
                              ${t('board.actionOpenSession')}
                            </button>
                          `
                        : ui.nothing}
                    </div>
                    ${att.summary
                      ? ui.html`<p class="iter-detail-text">${att.summary}</p>`
                      : ui.nothing}
                    ${att.errorMessage
                      ? ui.html`<p class="iter-error-inline">${dedupeWaitReasons([att.errorMessage], t).join(' ')}</p>`
                      : ui.nothing}
                  </div>
                `,
              )}
        </div>

        ${d.reworkReasons.length > 0
          ? ui.html`
              <div class="iter-detail-section">
                <h4 class="iter-detail-sec-title">${t('board.detailReworkReasons')}</h4>
                ${d.reworkReasons.map(
                  (rw) => ui.html`
                    <div class="iter-detail-item">
                      <p class="iter-detail-text">${dedupeWaitReasons([rw.reason], t).join(' ')}</p>
                      <span class="iter-detail-muted">
                        ${rw.attemptNo ? t('board.badgeAttempt', { n: rw.attemptNo }) : ''}
                        ${rw.actor ? ` · ${rw.actor}` : ''}
                      </span>
                    </div>
                  `,
                )}
              </div>
            `
          : ui.nothing}

        <div class="iter-detail-section">
          <h4 class="iter-detail-sec-title">${t('board.detailVerifications')}</h4>
          ${d.verifications.length === 0
            ? ui.html`<p class="iter-detail-muted">${t('board.detailNoVerifications')}</p>`
            : d.verifications.map(
                (v) => ui.html`
                  <div class="iter-detail-item">
                    <div class="iter-detail-item-head">
                      <div class="iter-chip-row">
                        ${ui.renderTag({
                          label: verifyOutcomeLabel(v.outcome, t),
                          tone: verifyOutcomeTone(v.outcome),
                        })}
                        <span class="iter-detail-muted">
                          ${t('board.badgeAttempt', { n: v.attemptNo })}
                          ${v.agentId ? ` · ${v.agentId}` : ''}
                        </span>
                      </div>
                      ${v.topicId
                        ? ui.html`
                            <button
                              type="button"
                              class="fh-btn fh-btn--ghost"
                              @click=${() => openTopic(v.topicId!)}
                            >
                              ${t('board.actionOpenSession')}
                            </button>
                          `
                        : ui.nothing}
                    </div>
                    ${v.summary ? ui.html`<p class="iter-detail-text">${v.summary}</p>` : ui.nothing}
                    ${v.evidence && v.evidence.length > 0
                      ? ui.html`
                          <div class="iter-detail-muted">${t('board.detailEvidence')}</div>
                          <ul class="iter-life-list">
                            ${v.evidence.map((item) => ui.html`<li>${item}</li>`)}
                          </ul>
                        `
                      : ui.nothing}
                    ${v.findings && v.findings.length > 0
                      ? ui.html`
                          <div class="iter-detail-muted">${t('board.detailFindings')}</div>
                          <ul class="iter-life-list">
                            ${v.findings.map((item) => ui.html`<li>${item}</li>`)}
                          </ul>
                        `
                      : ui.nothing}
                  </div>
                `,
              )}
        </div>

        <div class="iter-detail-section">
          <h4 class="iter-detail-sec-title">
            ${t('board.detailChangedFiles', { count: d.changedFiles.length })}
          </h4>
          ${d.worktree?.branch
            ? ui.html`
                <p class="iter-detail-muted">
                  ${t('board.detailWorktree')}: ${d.worktree.branch}
                  ${d.worktree.targetRef ? ` → ${d.worktree.targetRef}` : ''}
                </p>
              `
            : ui.nothing}
          ${d.changedFiles.length === 0
            ? ui.html`<p class="iter-detail-muted">${t('board.detailNoChangedFiles')}</p>`
            : ui.html`
                <ul class="iter-detail-file-list">
                  ${d.changedFiles.map((f) => ui.html`<li>${f}</li>`)}
                </ul>
              `}
          ${d.worktree?.outOfScopeFiles && d.worktree.outOfScopeFiles.length > 0
            ? ui.html`
                <div class="iter-detail-muted">${t('board.detailOutOfScope')}</div>
                <ul class="iter-detail-file-list">
                  ${d.worktree.outOfScopeFiles.map((f) => ui.html`<li>${f}</li>`)}
                </ul>
              `
            : ui.nothing}
        </div>

        ${d.canMarkHumanConfirm || d.canReorder || d.canSkip || d.canReopen
          ? ui.html`
              <div class="iter-detail-section">
                <h4 class="iter-detail-sec-title">${t('board.detailActions')}</h4>

                ${d.canMarkHumanConfirm
                  ? ui.html`
                      <label class="iter-detail-action-row" style="cursor:pointer">
                        <input
                          type="checkbox"
                          .checked=${d.humanConfirmMarked}
                          ?disabled=${busy}
                          @change=${(ev: Event) => {
                            const checked = (ev.target as HTMLInputElement).checked;
                            void runMutation(async () => {
                              await sdk.call('ui.iteration.task.mark-confirm', {
                                iterationId,
                                taskId: task.id,
                                requireHuman: checked,
                              });
                            }, 'board.detailMarkHumanSaved');
                          }}
                        />
                        <span>${t('board.detailMarkHumanConfirm')}</span>
                      </label>
                    `
                  : ui.nothing}

                ${d.canReorder
                  ? ui.html`
                      <div class="iter-detail-action-row">
                        <span class="iter-detail-muted">${t('board.detailPriorityLabel')}:</span>
                        <button
                          type="button"
                          class="fh-btn fh-btn--secondary"
                          ?disabled=${busy}
                          @click=${() => {
                            const next = normalizePriority(String(task.priority - 10), task.priority);
                            void runMutation(async () => {
                              await sdk.call('ui.iteration.task.priority', {
                                iterationId,
                                taskId: task.id,
                                priority: next,
                              });
                            }, 'board.detailPrioritySaved');
                          }}
                        >
                          ${t('board.detailPriorityLower')}
                        </button>
                        <input
                          type="number"
                          class="fh-input"
                          style="width:88px"
                          .value=${priorityDraft}
                          @input=${(ev: Event) => {
                            priorityDraft = (ev.target as HTMLInputElement).value;
                          }}
                        />
                        <button
                          type="button"
                          class="fh-btn fh-btn--secondary"
                          ?disabled=${busy}
                          @click=${() => {
                            const next = normalizePriority(String(task.priority + 10), task.priority);
                            void runMutation(async () => {
                              await sdk.call('ui.iteration.task.priority', {
                                iterationId,
                                taskId: task.id,
                                priority: next,
                              });
                            }, 'board.detailPrioritySaved');
                          }}
                        >
                          ${t('board.detailPriorityHigher')}
                        </button>
                        <button
                          type="button"
                          class="fh-btn fh-btn--primary"
                          ?disabled=${busy}
                          @click=${() => {
                            const next = normalizePriority(priorityDraft, task.priority);
                            void runMutation(async () => {
                              await sdk.call('ui.iteration.task.priority', {
                                iterationId,
                                taskId: task.id,
                                priority: next,
                              });
                            }, 'board.detailPrioritySaved');
                          }}
                        >
                          ${t('board.detailPrioritySave')}
                        </button>
                      </div>
                    `
                  : ui.nothing}

                <div class="iter-detail-action-row">
                  ${d.canSkip
                    ? ui.html`
                        <button
                          type="button"
                          class="fh-btn fh-btn--secondary"
                          ?disabled=${busy}
                          @click=${() => {
                            showSkipBox = !showSkipBox;
                            showReopenBox = false;
                            renderBody();
                          }}
                        >
                          ${t('board.detailSkipBtn')}
                        </button>
                      `
                    : ui.nothing}
                  ${d.canReopen
                    ? ui.html`
                        <button
                          type="button"
                          class="fh-btn fh-btn--danger"
                          ?disabled=${busy}
                          @click=${() => {
                            showReopenBox = !showReopenBox;
                            showSkipBox = false;
                            renderBody();
                          }}
                        >
                          ${t('board.detailReopenBtn')}
                        </button>
                      `
                    : ui.nothing}
                </div>

                ${showSkipBox
                  ? ui.html`
                      <div class="iter-reject-inline">
                        <textarea
                          .value=${skipReason}
                          placeholder=${t('board.detailSkipPlaceholder')}
                          @input=${(ev: Event) => {
                            skipReason = (ev.target as HTMLTextAreaElement).value;
                          }}
                        ></textarea>
                        <div class="iter-detail-action-row">
                          <button
                            type="button"
                            class="fh-btn fh-btn--primary"
                            ?disabled=${busy}
                            @click=${() =>
                              void runMutation(async () => {
                                await sdk.call('ui.iteration.task.skip', {
                                  iterationId,
                                  taskId: task.id,
                                  reason: skipReason.trim() || undefined,
                                });
                                showSkipBox = false;
                                skipReason = '';
                              }, 'board.detailSkipSaved')}
                          >
                            ${t('board.detailSkipConfirm')}
                          </button>
                        </div>
                      </div>
                    `
                  : ui.nothing}

                ${showReopenBox
                  ? ui.html`
                      <div class="iter-reject-inline">
                        ${downstream.length > 0
                          ? ui.renderNotice({
                              tone: 'warn',
                              message: t('board.detailReopenWarning', {
                                count: downstream.length,
                                tasks: downstream.join(', '),
                              }),
                            })
                          : ui.nothing}
                        <textarea
                          .value=${reopenReason}
                          placeholder=${t('board.detailReopenPlaceholder')}
                          @input=${(ev: Event) => {
                            reopenReason = (ev.target as HTMLTextAreaElement).value;
                          }}
                        ></textarea>
                        <div class="iter-detail-action-row">
                          <button
                            type="button"
                            class="fh-btn fh-btn--danger"
                            ?disabled=${busy}
                            @click=${() =>
                              void runMutation(async () => {
                                await sdk.call('ui.iteration.task.reopen', {
                                  iterationId,
                                  taskId: task.id,
                                  expectedVersion: task.version,
                                  reason: reopenReason.trim() || undefined,
                                });
                                showReopenBox = false;
                                reopenReason = '';
                              }, 'board.detailReopenSaved')}
                          >
                            ${t('board.detailReopenConfirm')}
                          </button>
                        </div>
                      </div>
                    `
                  : ui.nothing}
              </div>
            `
          : ui.nothing}
      `,
      bodyHost,
    );
  };

  const cleanTitle = taskTitle?.trim();
  const dlg = ui.openDialog({
    title: cleanTitle ? `${taskId} · ${cleanTitle}` : `${taskId}`,
    body: bodyHost,
    showCancel: false,
    confirmLabel: t('board.actionClose'),
    onConfirm: () => true,
  });

  void fetchDetail();
}
