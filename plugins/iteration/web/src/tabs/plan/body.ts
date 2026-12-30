import type { UiBadgeTone } from 'fleetherd-webview-sdk';
import type { TabContext, TabHandle } from '../../core/types.js';
import '../../i18n/lazy/plan.js';
import '../../i18n/lazy/dag.js';
import '../../i18n/lazy/d2c.js';

interface PlanDiffCounts {
  readonly added: number;
  readonly updated: number;
  readonly removed: number;
  readonly cancelled: number;
  readonly edgesAdded: number;
  readonly edgesRemoved: number;
  readonly criteriaChanged: number;
}

interface PlanVersionSummary {
  readonly versionNo: number;
  readonly parentVersionNo: number;
  readonly status: 'pending_approval' | 'approved' | 'rejected' | 'superseded';
  readonly reviewPolicy: 'auto' | 'first_review' | 'every_change';
  readonly planFingerprint: string;
  readonly requiresHuman: boolean;
  readonly humanReasons: readonly string[];
  readonly createdBy: string;
  readonly decidedBy?: string;
  readonly decisionNote?: string;
  readonly createdAt: number;
  readonly decidedAt?: number;
  readonly isActive: boolean;
  readonly isPending: boolean;
  readonly diffCounts: PlanDiffCounts;
}

interface PlanTaskBrief {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly acceptanceCriteria?: string;
  readonly priority: number;
  readonly source: string;
  readonly status: string;
  readonly userAssigned?: boolean;
}

interface PlanTaskChange {
  readonly id: string;
  readonly title: string;
  readonly previousTitle?: string;
  readonly titleChanged?: boolean;
  readonly descriptionChanged?: boolean;
  readonly previousDescription?: string;
  readonly nextDescription?: string;
  readonly acceptanceCriteriaChanged?: boolean;
  readonly previousAcceptanceCriteria?: string;
  readonly nextAcceptanceCriteria?: string;
  readonly priorityChanged?: boolean;
  readonly previousPriority?: number;
  readonly nextPriority?: number;
  readonly statusChanged?: boolean;
  readonly previousStatus?: string;
  readonly nextStatus?: string;
}

interface PlanEdgeDiff {
  readonly taskId: string;
  readonly taskTitle: string;
  readonly dependsOnTaskId: string;
  readonly dependsOnTitle: string;
}

interface PlanDiffDetail {
  readonly directionChanged: boolean;
  readonly previousDirection?: string;
  readonly nextDirection?: string;
  readonly addedTasks: readonly PlanTaskBrief[];
  readonly updatedTasks: readonly PlanTaskChange[];
  readonly removedTasks: readonly PlanTaskBrief[];
  readonly cancelledTasks: readonly PlanTaskBrief[];
  readonly addedEdges: readonly PlanEdgeDiff[];
  readonly removedEdges: readonly PlanEdgeDiff[];
  readonly scopeExpanded: boolean;
  readonly expandedAgents: readonly string[];
  readonly expandedRoots: readonly string[];
  readonly expandedPurposes: readonly string[];
  readonly expandedCommands: readonly string[];
  readonly criteriaChangedCount: number;
}

interface EditableTask {
  id: string;
  title: string;
  description?: string;
  acceptanceCriteria?: string;
  kind?: string;
  source?: string;
  priority?: number;
  status?: string;
  userAssigned?: boolean;
}

interface EditableEdge {
  taskId: string;
  dependsOnTaskId: string;
}

interface EditableSnapshot {
  direction: string;
  tasks: EditableTask[];
  edges: EditableEdge[];
  scope?: {
    agents?: string[];
    roots?: string[];
    purposes?: string[];
    commands?: string[];
  };
}

interface PlanSelectedDetail {
  readonly summary: PlanVersionSummary;
  readonly direction: string;
  readonly baseVersionNo: number;
  readonly diff: PlanDiffDetail;
  readonly editableSnapshot: EditableSnapshot;
}

interface PlanResponse {
  readonly iterationId: string;
  readonly reviewPolicy: 'auto' | 'first_review' | 'every_change';
  readonly activeVersionNo: number;
  readonly pendingVersionNo: number;
  readonly firstApprovedAt?: number;
  readonly firstReviewPromise: boolean;
  readonly oldPlanRunning: boolean;
  readonly versions: readonly PlanVersionSummary[];
  readonly selected?: PlanSelectedDetail;
  readonly revision: number;
  readonly latestSeq: number;
}

interface RpcErrorLike {
  readonly message?: string;
  readonly data?: {
    readonly code?: string;
    readonly cycle?: readonly { id: string; title: string }[];
  };
}

function versionStatusKey(status: PlanVersionSummary['status']): string {
  switch (status) {
    case 'approved':
      return 'plan.statusApproved';
    case 'rejected':
      return 'plan.statusRejected';
    case 'superseded':
      return 'plan.statusSuperseded';
    case 'pending_approval':
    default:
      return 'plan.statusPending';
  }
}

function versionStatusTone(status: PlanVersionSummary['status']): UiBadgeTone {
  switch (status) {
    case 'approved':
      return 'ok';
    case 'rejected':
      return 'err';
    case 'pending_approval':
      return 'warn';
    default:
      return 'neutral';
  }
}

function policyLabelKey(policy: PlanResponse['reviewPolicy']): string {
  switch (policy) {
    case 'auto':
      return 'plan.policyAuto';
    case 'every_change':
      return 'plan.policyEveryChange';
    case 'first_review':
    default:
      return 'plan.policyFirstReview';
  }
}

function reasonLabelKey(reason: string): string {
  switch (reason) {
    case 'first_review':
      return 'plan.reasonFirstReview';
    case 'every_change':
      return 'plan.reasonEveryChange';
    case 'direction_changed':
      return 'plan.reasonDirectionChanged';
    case 'user_task_cancelled':
      return 'plan.reasonUserTaskCancelled';
    case 'scope_expanded':
      return 'plan.reasonScopeExpanded';
    default:
      return reason;
  }
}

function formatActor(raw: string | undefined, t: TabContext['t']): string {
  const s = (raw ?? '').trim();
  if (!s) return t('plan.actorSystem');
  if (s.startsWith('human:')) return t('plan.actorHuman', { name: s.slice('human:'.length) });
  if (s.startsWith('auto:')) return t('plan.actorAuto');
  if (s.startsWith('agent:')) return t('plan.actorManager');
  return s;
}

function isVersionConflict(err: unknown): boolean {
  const e = err as RpcErrorLike | undefined;
  return e?.data?.code === 'version_conflict';
}

export function mount(ctx: TabContext): TabHandle {
  let currentCtx = ctx;
  let data: PlanResponse | null = null;
  let selectedVersionNo: number | undefined;
  let loading = true;
  let loadError: string | null = null;
  let busy = false;
  let disposed = false;

  const root = document.createElement('div');
  root.className = 'iter-stack';
  ctx.container.replaceChildren(root);

  const bannerSlot = document.createElement('div');
  const historySlot = document.createElement('div');
  const detailSlot = document.createElement('div');
  const emptySlot = document.createElement('div');
  root.append(bannerSlot, historySlot, detailSlot, emptySlot);

  const handleApprove = async (ver: PlanVersionSummary): Promise<void> => {
    if (busy) return;
    busy = true;
    renderAll();
    const { ui, t } = currentCtx;
    try {
      const res = (await currentCtx.sdk.call('ui.iteration.plan.approve', {
        iterationId: currentCtx.iterationId,
        versionNo: ver.versionNo,
        expectedFingerprint: ver.planFingerprint,
      })) as PlanResponse;
      if (!disposed) {
        data = res;
        selectedVersionNo = res.selected?.summary.versionNo;
        currentCtx.recordCursor(res.revision, res.latestSeq);
        ui.showToast(t('plan.approveSuccess'), { tone: 'ok' });
      }
    } catch (err) {
      if (!disposed) {
        if (isVersionConflict(err)) {
          ui.showToast(t('plan.staleConflict'), { tone: 'warn' });
          void fetchPlan();
        } else {
          ui.showToast(err instanceof Error ? err.message : String(err), { tone: 'err' });
        }
      }
    } finally {
      busy = false;
      if (!disposed) renderAll();
    }
  };

  const openRejectDialog = (ver: PlanVersionSummary): void => {
    const { ui, t } = currentCtx;
    let note = '';
    const host = document.createElement('div');
    host.className = 'iter-stack';
    ui.render(
      ui.html`
        <label class="iter-label">${t('plan.rejectNoteLabel')}</label>
        <textarea
          class="fh-input iter-textarea"
          data-d1d-reject-note
          placeholder=${t('plan.rejectNotePlaceholder')}
          @input=${(ev: Event) => {
            note = (ev.target as HTMLTextAreaElement).value;
          }}
        ></textarea>
      `,
      host,
    );

    const dlg = ui.openDialog({
      title: t('plan.rejectDialogTitle'),
      confirmLabel: t('plan.rejectDialogConfirm'),
      danger: true,
      body: host,
      async onConfirm() {
        if (!note.trim()) {
          dlg.setError(t('plan.rejectNoteRequired'));
          return false;
        }
        dlg.setError(null);
        try {
          const res = (await currentCtx.sdk.call('ui.iteration.plan.reject', {
            iterationId: currentCtx.iterationId,
            versionNo: ver.versionNo,
            expectedFingerprint: ver.planFingerprint,
            note: note.trim(),
          })) as PlanResponse;
          if (!disposed) {
            data = res;
            selectedVersionNo = res.selected?.summary.versionNo;
            currentCtx.recordCursor(res.revision, res.latestSeq);
            ui.showToast(t('plan.rejectSuccess'), { tone: 'ok' });
            renderAll();
          }
          return true;
        } catch (err) {
          if (isVersionConflict(err)) {
            dlg.setError(t('plan.staleConflict'));
            void fetchPlan();
          } else {
            dlg.setError(err instanceof Error ? err.message : String(err));
          }
          return false;
        }
      },
    });
  };

  const openEditApproveDialog = (sel: PlanSelectedDetail): void => {
    const { ui, t } = currentCtx;
    const draft: EditableSnapshot = {
      direction: sel.editableSnapshot.direction,
      tasks: sel.editableSnapshot.tasks.map((tk) => ({ ...tk })),
      edges: sel.editableSnapshot.edges.map((e) => ({ ...e })),
      scope: sel.editableSnapshot.scope ? { ...sel.editableSnapshot.scope } : undefined,
    };
    let approvalNote = '';
    let addTaskId = draft.tasks[0]?.id ?? '';
    let addDepId = draft.tasks[1]?.id ?? draft.tasks[0]?.id ?? '';

    const host = document.createElement('div');
    host.className = 'iter-stack';

    const taskTitleMap = (): Map<string, string> => {
      const m = new Map<string, string>();
      for (const tk of draft.tasks) m.set(tk.id, tk.title || tk.id);
      return m;
    };

    const renderEditor = (): void => {
      const titles = taskTitleMap();
      const taskOptions = draft.tasks.map((tk) => ({ value: tk.id, label: tk.title || tk.id }));

      ui.render(
        ui.html`
          <div>
            <label class="iter-label">${t('plan.editDirectionLabel')}</label>
            <input
              class="fh-input"
              type="text"
              data-d1d-edit-direction
              .value=${draft.direction}
              @input=${(ev: Event) => {
                draft.direction = (ev.target as HTMLInputElement).value;
              }}
            />
          </div>

          <div>
            <p class="iter-label">${t('plan.editTasksHeading')}</p>
            <div class="iter-stack">
              ${draft.tasks.map(
                (tk, idx) => ui.html`
                  <div class="iter-box">
                    <label class="iter-label">${t('plan.editTaskTitleLabel')}</label>
                    <input
                      class="fh-input"
                      type="text"
                      data-d1d-edit-task-title=${String(idx)}
                      .value=${tk.title}
                      @input=${(ev: Event) => {
                        tk.title = (ev.target as HTMLInputElement).value;
                      }}
                    />
                    <label class="iter-label">${t('plan.editTaskCriteriaLabel')}</label>
                    <textarea
                      class="fh-input iter-textarea"
                      data-d1d-edit-task-criteria=${String(idx)}
                      .value=${tk.acceptanceCriteria ?? ''}
                      @input=${(ev: Event) => {
                        tk.acceptanceCriteria = (ev.target as HTMLTextAreaElement).value;
                      }}
                    ></textarea>
                  </div>
                `,
              )}
            </div>
          </div>

          ${draft.tasks.length >= 2
            ? ui.html`
                <div>
                  <p class="iter-label">${t('plan.editEdgesHeading')}</p>
                  <div class="iter-stack" style="margin-bottom: 8px">
                    ${draft.edges.map(
                      (e, idx) => ui.html`
                        <div class="iter-row">
                          <span>${titles.get(e.dependsOnTaskId) ?? e.dependsOnTaskId} → ${titles.get(e.taskId) ?? e.taskId}</span>
                          <button
                            class="fh-btn fh-btn--ghost"
                            type="button"
                            @click=${() => {
                              draft.edges.splice(idx, 1);
                              renderEditor();
                            }}
                          >
                            ${t('plan.editRemoveEdgeBtn')}
                          </button>
                        </div>
                      `,
                    )}
                  </div>
                  <div class="iter-row">
                    ${ui.renderSelect({
                      value: addDepId,
                      options: taskOptions,
                      onChange: (v) => {
                        addDepId = v;
                        renderEditor();
                      },
                    })}
                    <span>→</span>
                    ${ui.renderSelect({
                      value: addTaskId,
                      options: taskOptions,
                      onChange: (v) => {
                        addTaskId = v;
                        renderEditor();
                      },
                    })}
                    <button
                      class="fh-btn fh-btn--secondary"
                      type="button"
                      @click=${() => {
                        if (!addTaskId || !addDepId || addTaskId === addDepId) return;
                        const dup = draft.edges.some(
                          (e) => e.taskId === addTaskId && e.dependsOnTaskId === addDepId,
                        );
                        if (!dup) {
                          draft.edges.push({ taskId: addTaskId, dependsOnTaskId: addDepId });
                          renderEditor();
                        }
                      }}
                    >
                      ${t('plan.editAddEdgeBtn')}
                    </button>
                  </div>
                </div>
              `
            : ui.nothing}

          <div>
            <label class="iter-label">${t('plan.editNoteLabel')}</label>
            <input
              class="fh-input"
              type="text"
              .value=${approvalNote}
              placeholder=${t('plan.editNotePlaceholder')}
              @input=${(ev: Event) => {
                approvalNote = (ev.target as HTMLInputElement).value;
              }}
            />
          </div>
        `,
        host,
      );
    };
    renderEditor();

    const dlg = ui.openDialog({
      title: t('plan.editDialogTitle'),
      confirmLabel: t('plan.editDialogConfirm'),
      body: host,
      async onConfirm() {
        if (draft.tasks.some((tk) => !tk.title.trim())) {
          dlg.setError(t('plan.editTaskTitleRequired'));
          return false;
        }
        dlg.setError(null);
        try {
          const res = (await currentCtx.sdk.call('ui.iteration.plan.edit_approve', {
            iterationId: currentCtx.iterationId,
            versionNo: sel.summary.versionNo,
            expectedFingerprint: sel.summary.planFingerprint,
            snapshot: draft,
            note: approvalNote.trim(),
          })) as PlanResponse;
          if (!disposed) {
            data = res;
            selectedVersionNo = res.selected?.summary.versionNo;
            currentCtx.recordCursor(res.revision, res.latestSeq);
            ui.showToast(t('plan.editApproveSuccess'), { tone: 'ok' });
            renderAll();
          }
          return true;
        } catch (err) {
          const e = err as RpcErrorLike | undefined;
          if (isVersionConflict(err)) {
            dlg.setError(t('plan.staleConflict'));
            void fetchPlan();
          } else if (e?.data?.code === 'dag_cycle') {
            const chain = (e.data.cycle ?? []).map((c) => c.title || c.id).join(' → ');
            dlg.setError(t('dag.errorCycle', { chain: chain || '?' }));
          } else {
            dlg.setError(err instanceof Error ? err.message : String(err));
          }
          return false;
        }
      },
    });
  };

  const renderBanner = (): void => {
    const { ui, t } = currentCtx;
    if (!data || data.versions.length === 0) {
      ui.render(ui.nothing, bannerSlot);
      return;
    }
    if (data.pendingVersionNo > 0) {
      const sub = data.oldPlanRunning
        ? t('plan.bannerOldRunning', { active: data.activeVersionNo })
        : t('plan.bannerNoActiveYet');
      ui.render(
        ui.html`
          <div class="iter-box iter-warnbox" data-d1d-plan-banner="pending">
            <div class="iter-stack">
              <div class="iter-strong">${t('plan.bannerPendingTitle', { ver: data.pendingVersionNo })}</div>
              <div class="iter-dim">${sub}</div>
            </div>
            ${ui.renderTag({ label: t(policyLabelKey(data.reviewPolicy)), tone: 'neutral' })}
          </div>
        `,
        bannerSlot,
      );
      return;
    }
    ui.render(
      ui.html`
        <div class="iter-box " data-d1d-plan-banner="active">
          <div class="iter-stack">
            <div class="iter-strong">${t('plan.bannerActiveTitle', { active: data.activeVersionNo })}</div>
            <div class="iter-dim">${t('plan.bannerNoAction')}</div>
          </div>
          ${ui.renderTag({ label: t(policyLabelKey(data.reviewPolicy)), tone: 'neutral' })}
        </div>
      `,
      bannerSlot,
    );
  };

  const renderHistory = (): void => {
    const { ui, t } = currentCtx;
    if (!data || data.versions.length === 0) {
      ui.render(ui.nothing, historySlot);
      return;
    }
    const activeSel = data.selected?.summary.versionNo;
    ui.render(
      ui.html`
        <div>
          <p class="iter-label">${t('plan.historyHeading')}</p>
          <div class="iter-row">
            ${data.versions.map((v) => {
              const isSel = v.versionNo === activeSel;
              return ui.html`
                <button
                  class=${isSel ? 'iter-chip is-selected' : 'iter-chip'}
                  type="button"
                  data-plan-version=${String(v.versionNo)}
                  @click=${() => {
                    selectedVersionNo = v.versionNo;
                    void fetchPlan();
                  }}
                >
                  <span>${t('plan.versionLabel', { ver: v.versionNo })}</span>
                  ${v.isPending
                    ? ui.renderTag({ label: t('plan.pendingBadge'), tone: 'warn' })
                    : v.isActive
                      ? ui.renderTag({ label: t('plan.activeBadge'), tone: 'ok' })
                      : ui.renderTag({ label: t(versionStatusKey(v.status)), tone: versionStatusTone(v.status) })}
                </button>
              `;
            })}
          </div>
        </div>
      `,
      historySlot,
    );
  };

  const renderDiffContent = (sel: PlanSelectedDetail) => {
    const { ui, t } = currentCtx;
    const d = sel.diff;
    const hasAny =
      d.directionChanged ||
      d.scopeExpanded ||
      d.addedTasks.length > 0 ||
      d.updatedTasks.length > 0 ||
      d.removedTasks.length > 0 ||
      d.cancelledTasks.length > 0 ||
      d.addedEdges.length > 0 ||
      d.removedEdges.length > 0;

    if (!hasAny) {
      return ui.html`<div class="iter-dim">${t('plan.diffNoChanges')}</div>`;
    }

    return ui.html`
      ${d.directionChanged
        ? ui.html`
            <div class="iter-line iter-tone-warn">
              <strong>${t('plan.diffDirectionHeading')}</strong>
              <div class="iter-stack">
                <div class="iter-dim">${t('plan.diffBefore')}: ${d.previousDirection || t('plan.diffEmptyVal')}</div>
                <div class="">${t('plan.diffAfter')}: ${d.nextDirection || t('plan.diffEmptyVal')}</div>
              </div>
            </div>
          `
        : ui.nothing}

      ${d.scopeExpanded
        ? ui.html`
            <div class="iter-line iter-tone-err">
              <strong>${t('plan.diffScopeHeading')}</strong>
              ${d.expandedAgents.length > 0
                ? ui.html`<div class="iter-dim">${t('plan.diffScopeAgents')}: ${d.expandedAgents.join(', ')}</div>`
                : ui.nothing}
              ${d.expandedRoots.length > 0
                ? ui.html`<div class="iter-dim">${t('plan.diffScopeRoots')}: ${d.expandedRoots.join(', ')}</div>`
                : ui.nothing}
              ${d.expandedPurposes.length > 0
                ? ui.html`<div class="iter-dim">${t('plan.diffScopePurposes')}: ${d.expandedPurposes.join(', ')}</div>`
                : ui.nothing}
              ${d.expandedCommands.length > 0
                ? ui.html`<div class="iter-dim">${t('plan.diffScopeCommands')}: ${d.expandedCommands.join(', ')}</div>`
                : ui.nothing}
            </div>
          `
        : ui.nothing}

      ${d.addedTasks.length > 0
        ? ui.html`
            <div class="iter-stack">
              <p class="iter-label">${t('plan.diffAddedHeading', { count: d.addedTasks.length })}</p>
              ${d.addedTasks.map(
                (tk) => ui.html`
                  <div class="iter-line iter-tone-ok">
                    <div>
                      <strong>${tk.title}</strong>
                      ${tk.userAssigned ? ui.renderTag({ label: t('plan.userAssignedTag'), tone: 'accent' }) : ui.nothing}
                    </div>
                    ${tk.acceptanceCriteria
                      ? ui.html`<div class="iter-dim">${t('plan.diffCriteriaLabel')}: ${tk.acceptanceCriteria}</div>`
                      : ui.nothing}
                  </div>
                `,
              )}
            </div>
          `
        : ui.nothing}

      ${d.updatedTasks.length > 0
        ? ui.html`
            <div class="iter-stack">
              <p class="iter-label">${t('plan.diffUpdatedHeading', { count: d.updatedTasks.length })}</p>
              ${d.updatedTasks.map(
                (ch) => ui.html`
                  <div class="iter-line iter-tone-warn">
                    <strong>${ch.title}</strong>
                    ${ch.titleChanged
                      ? ui.html`
                          <div class="iter-stack">
                            <div class="iter-dim">${t('plan.diffTitleLabel')} (${t('plan.diffBefore')}): ${ch.previousTitle}</div>
                            <div class="">${t('plan.diffTitleLabel')} (${t('plan.diffAfter')}): ${ch.title}</div>
                          </div>
                        `
                      : ui.nothing}
                    ${ch.acceptanceCriteriaChanged
                      ? ui.html`
                          <div class="iter-stack" data-d1d-criteria-diff>
                            <div class="iter-dim">${t('plan.diffCriteriaLabel')} (${t('plan.diffBefore')}): ${ch.previousAcceptanceCriteria || t('plan.diffEmptyVal')}</div>
                            <div class="">${t('plan.diffCriteriaLabel')} (${t('plan.diffAfter')}): ${ch.nextAcceptanceCriteria || t('plan.diffEmptyVal')}</div>
                          </div>
                        `
                      : ui.nothing}
                    ${ch.descriptionChanged
                      ? ui.html`
                          <div class="iter-stack">
                            <div class="iter-dim">${t('plan.diffDescLabel')} (${t('plan.diffBefore')}): ${ch.previousDescription || t('plan.diffEmptyVal')}</div>
                            <div class="">${t('plan.diffDescLabel')} (${t('plan.diffAfter')}): ${ch.nextDescription || t('plan.diffEmptyVal')}</div>
                          </div>
                        `
                      : ui.nothing}
                    ${ch.priorityChanged
                      ? ui.html`
                          <div class="iter-dim">
                            ${t('plan.diffPriorityLabel')}: ${ch.previousPriority} → ${ch.nextPriority}
                          </div>
                        `
                      : ui.nothing}
                  </div>
                `,
              )}
            </div>
          `
        : ui.nothing}

      ${d.removedTasks.length > 0
        ? ui.html`
            <div class="iter-stack">
              <p class="iter-label">${t('plan.diffRemovedHeading', { count: d.removedTasks.length })}</p>
              ${d.removedTasks.map(
                (tk) => ui.html`
                  <div class="iter-line iter-tone-err">
                    <div>
                      <strong>${tk.title}</strong>
                      ${tk.userAssigned ? ui.renderTag({ label: t('plan.userAssignedTag'), tone: 'err' }) : ui.nothing}
                    </div>
                  </div>
                `,
              )}
            </div>
          `
        : ui.nothing}

      ${d.cancelledTasks.length > 0
        ? ui.html`
            <div class="iter-stack">
              <p class="iter-label">${t('plan.diffCancelledHeading', { count: d.cancelledTasks.length })}</p>
              ${d.cancelledTasks.map(
                (tk) => ui.html`
                  <div class="iter-line iter-tone-err">
                    <div>
                      <strong>${tk.title}</strong>
                      ${tk.userAssigned ? ui.renderTag({ label: t('plan.userAssignedTag'), tone: 'err' }) : ui.nothing}
                    </div>
                  </div>
                `,
              )}
            </div>
          `
        : ui.nothing}

      ${d.addedEdges.length > 0 || d.removedEdges.length > 0
        ? ui.html`
            <div class="iter-stack">
              <p class="iter-label">${t('plan.diffEdgesHeading')}</p>
              ${d.addedEdges.map(
                (e) => ui.html`
                  <div class="iter-line iter-tone-ok">
                    <span>${t('plan.diffEdgeAdded')}: ${e.dependsOnTitle} → ${e.taskTitle}</span>
                  </div>
                `,
              )}
              ${d.removedEdges.map(
                (e) => ui.html`
                  <div class="iter-line iter-tone-err">
                    <span>${t('plan.diffEdgeRemoved')}: ${e.dependsOnTitle} → ${e.taskTitle}</span>
                  </div>
                `,
              )}
            </div>
          `
        : ui.nothing}
    `;
  };

  const renderDetail = (): void => {
    const { ui, t } = currentCtx;
    if (!data || !data.selected) {
      ui.render(ui.nothing, detailSlot);
      return;
    }
    const sel = data.selected;
    const sum = sel.summary;
    const compareLabel =
      sel.baseVersionNo > 0
        ? t('plan.versionBaseCompare', { base: sel.baseVersionNo })
        : t('plan.versionInitial');

    ui.render(
      ui.html`
        <div class="iter-stack">
          ${sum.isPending
            ? ui.html`
                <div class="iter-stack" data-d1d-review-panel>
                  ${data.firstReviewPromise
                    ? ui.html`
                        <div class="iter-box iter-warnbox" data-d1d-first-review-notice>
                          <div class="iter-stack">
                            <div class="iter-dim">${t('plan.firstReviewPromise')}</div>
                          </div>
                        </div>
                      `
                    : ui.nothing}
                  <div class="iter-acts">
                    <button
                      class="fh-btn fh-btn--primary "
                      type="button"
                      data-d1d-plan-approve
                      ?disabled=${busy}
                      @click=${() => void handleApprove(sum)}
                    >
                      ${t('plan.actionApprove')}
                    </button>
                    <button
                      class="fh-btn fh-btn--secondary "
                      type="button"
                      data-d1d-plan-edit-approve
                      ?disabled=${busy}
                      @click=${() => openEditApproveDialog(sel)}
                    >
                      ${t('plan.actionEditApprove')}
                    </button>
                    <button
                      class="fh-btn fh-btn--danger "
                      type="button"
                      data-d1d-plan-reject
                      ?disabled=${busy}
                      @click=${() => openRejectDialog(sum)}
                    >
                      ${t('plan.actionReject')}
                    </button>
                  </div>
                </div>
              `
            : ui.nothing}

          <div class="iter-grid">
            <div class="iter-kv">
              <p class="iter-label">${t('plan.whoChangedLabel')}</p>
              <div>${formatActor(sum.createdBy, t)}</div>
              <div class="iter-dim">${compareLabel}</div>
            </div>
            <div class="iter-kv">
              <p class="iter-label">${t('plan.whyReviewLabel')}</p>
              ${sum.humanReasons.length > 0
                ? ui.html`
                    <div class="iter-stack" style="gap: 4px">
                      ${sum.humanReasons.map((r) => ui.html`<div>${t(reasonLabelKey(r))}</div>`)}
                    </div>
                  `
                : ui.html`<div class="iter-dim">${t(policyLabelKey(sum.reviewPolicy))}</div>`}
            </div>
            ${sum.decidedBy
              ? ui.html`
                  <div class="iter-kv">
                    <p class="iter-label">${t('plan.decidedByLabel')}</p>
                    <div>${formatActor(sum.decidedBy, t)}</div>
                    ${sum.decisionNote
                      ? ui.html`<div class="iter-dim">${t('plan.decisionNoteLabel')}: ${
                          sum.decisionNote.trim().toLowerCase() === 'approved via startup preview'
                            ? t('hist.token.approved_startup')
                            : sum.decisionNote
                        }</div>`
                      : ui.nothing}
                  </div>
                `
              : ui.nothing}
          </div>

          <div class="iter-stack">
            <p class="iter-label">${t('plan.diffSummaryHeading')}</p>
            ${renderDiffContent(sel)}
          </div>
        </div>
      `,
      detailSlot,
    );
  };

  const renderAll = (): void => {
    const { ui, t } = currentCtx;
    if (loading && !data) {
      emptySlot.hidden = false;
      const el = document.createElement('div');
      el.className = 'iter-loading';
      el.textContent = t('it.loading');
      emptySlot.replaceChildren(el);
      renderBanner();
      renderHistory();
      renderDetail();
      return;
    }
    if (loadError) {
      emptySlot.hidden = false;
      const empty = ui.createEmptyState({
        icon: ui.icon('failed'),
        title: t('it.loadError', { message: loadError }),
        action: {
          label: t('it.retryLoad'),
          variant: 'secondary',
          onClick: () => void fetchPlan(),
        },
      });
      emptySlot.replaceChildren(empty.el);
      renderBanner();
      renderHistory();
      renderDetail();
      return;
    }
    if (!data || data.versions.length === 0) {
      emptySlot.hidden = false;
      const empty = ui.createEmptyState({
        icon: ui.icon('diff'),
        title: t('plan.emptyTitle'),
        description: t('plan.emptyDesc'),
      });
      emptySlot.replaceChildren(empty.el);
      renderBanner();
      renderHistory();
      renderDetail();
      return;
    }
    emptySlot.hidden = true;
    renderBanner();
    renderHistory();
    renderDetail();
  };

  const fetchPlan = async (): Promise<void> => {
    try {
      const res = (await currentCtx.sdk.call('ui.iteration.plan.get', {
        iterationId: currentCtx.iterationId,
        versionNo: selectedVersionNo,
      })) as PlanResponse;
      if (disposed) return;
      data = res;
      loading = false;
      loadError = null;
      selectedVersionNo = res.selected?.summary.versionNo;
      currentCtx.recordCursor(res.revision, res.latestSeq);
      renderAll();
    } catch (err) {
      if (disposed) return;
      loading = false;
      loadError = err instanceof Error ? err.message : String(err);
      renderAll();
    }
  };

  const unsub = ctx.onPush(() => {
    void fetchPlan();
  });

  renderAll();
  void fetchPlan();

  return {
    update(nextCtx) {
      currentCtx = nextCtx;
      void fetchPlan();
    },
    onLocaleChange() {
      renderAll();
    },
    dispose() {
      disposed = true;
      unsub();
    },
  };
}
