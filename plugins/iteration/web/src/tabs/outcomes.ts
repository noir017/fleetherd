import { formatShortTime, type PendingDecisionItem } from '../core/d2c-state.js';
import { landingHoldText, type LandingHold } from '../core/landing-hold.js';
import { askReopenHintDialog } from '../core/reopen-dialog.js';
import { waitReasonText } from '../core/wait-reason.js';
import { registerTab } from '../core/registry.js';
import type { TabContext } from '../core/types.js';
import { openCodeDiffDialog } from './outcomes/diff-dialog.js';
import { downloadArtifactFile, openArtifactPreviewDialog } from './outcomes/preview-dialog.js';
import { formatBytes, isSafeHttpUrl, shortHash } from './outcomes/safe-render.js';
import { ensureOutcomesStyles } from './outcomes/styles.js';
import type {
  OutcomesArtifactItem,
  OutcomesBatchAcceptResponse,
  OutcomesBatchItem,
  OutcomesCodeDelivery,
  OutcomesCompletionSummary,
  OutcomesNonGitDelivery,
  OutcomesResponse,
  OutcomesTaskItem,
} from './outcomes/types.js';

type OutcomesFilter = 'all' | 'pending' | 'accepted' | 'waived' | 'undelivered' | 'stale';

registerTab({
  id: 'outcomes',
  labelKey: 'outcomes.tabTitle',
  icon: 'folder',
  order: 40,
  badge: (header) => (header.waitingHumanCount > 0 ? header.waitingHumanCount : undefined),
  mount(initialCtx) {
    ensureOutcomesStyles();
    let ctx = initialCtx;
    const root = document.createElement('div');
    root.className = 'iter-out-wrap';
    ctx.container.replaceChildren(root);

    let data: OutcomesResponse | null = null;
    let loading = true;
    let loadError = '';
    let filter: OutcomesFilter = 'all';
    let busyTaskId = '';
    const rejectOpen = new Set<string>();
    const rejectDraft = new Map<string, string>();
    const rejectError = new Map<string, string>();

    const render = (): void => {
      if (loading && !data) {
        ctx.ui.render(ctx.ui.html`<p class="iter-loading">${ctx.t('outcomes.loading')}</p>`, root);
        return;
      }
      if (loadError && !data) {
        ctx.ui.render(ctx.ui.html`<p class="iter-error-inline">${loadError}</p>`, root);
        return;
      }
      if (!data) return;

      const filtered = filterTasks(data.tasks, filter);
      ctx.ui.render(
        ctx.ui.html`
          ${data.landingHold ? renderLandingHold(ctx, data.landingHold) : ctx.ui.nothing}
          ${data.completionSummary
            ? renderCompletionSummary(ctx, data.completionSummary, data.waitingDecisions ?? [], {
                busyTaskId,
                onAcceptTask: (taskId) => void handleAcceptById(taskId),
                onReopenTask: (taskId, title) => void handleReopenById(taskId, title),
                onGoDecisions: () => ctx.navigate({ page: 'decisions' }),
              })
            : ctx.ui.nothing}
          ${renderToolbar(ctx, data, filter, (next) => {
            filter = next;
            render();
          }, () => openBatchAcceptDialog(ctx, data?.batchAcceptable ?? [], () => void load()))}
          ${data.tasks.length === 0
            ? ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.empty')}</p>`
            : filtered.length === 0
              ? ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.emptyFilter')}</p>`
              : ctx.ui.html`<div class="iter-out-list">
                  ${filtered.map((task) =>
                    renderTaskOutcomeCard(ctx, task, {
                      busy: busyTaskId === task.taskId,
                      rejecting: rejectOpen.has(task.taskId),
                      rejectText: rejectDraft.get(task.taskId) ?? '',
                      rejectErr: rejectError.get(task.taskId) ?? '',
                      onAccept: () => void handleSingleAccept(task),
                      onToggleReject: (open) => {
                        if (open) rejectOpen.add(task.taskId);
                        else rejectOpen.delete(task.taskId);
                        rejectError.delete(task.taskId);
                        render();
                      },
                      onRejectInput: (val) => {
                        rejectDraft.set(task.taskId, val);
                        if (rejectError.has(task.taskId)) {
                          rejectError.delete(task.taskId);
                          render();
                        }
                      },
                      onConfirmReject: () => void handleSingleReject(task),
                      onReopen: () => void handleReopenById(task.taskId, task.title),
                      onGoDecisions: () => ctx.navigate({ page: 'decisions' }),
                    }),
                  )}
                </div>`}
        `,
        root,
      );
    };

    const load = async (): Promise<void> => {
      loading = true;
      loadError = '';
      render();
      try {
        const res = (await ctx.sdk.call('ui.iteration.outcomes', {
          iterationId: ctx.iterationId,
        })) as OutcomesResponse;
        data = res;
        ctx.recordCursor(res.revision, res.latestSeq);
      } catch (err) {
        loadError = err instanceof Error ? err.message : String(err);
      } finally {
        loading = false;
        render();
      }
    };

    const handleSingleAccept = async (task: OutcomesTaskItem): Promise<void> => {
      await handleAcceptById(task.taskId);
    };

    const handleAcceptById = async (taskId: string): Promise<void> => {
      busyTaskId = taskId;
      render();
      try {
        await ctx.sdk.call('ui.iteration.task.accept', {
          iterationId: ctx.iterationId,
          taskId,
        });
        ctx.ui.showToast(ctx.t('outcomes.acceptDone'), { tone: 'ok' });
        await load();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.showToast(msg, { tone: 'err' });
      } finally {
        busyTaskId = '';
        render();
      }
    };

    const handleReopenById = async (taskId: string, title?: string): Promise<void> => {
      const hint = await askReopenHintDialog(ctx, title || taskId);
      if (hint === null) return;
      busyTaskId = taskId;
      render();
      try {
        await ctx.sdk.call('ui.iteration.task.reopen', {
          iterationId: ctx.iterationId,
          taskId,
          ...(hint ? { reason: hint } : {}),
        });
        ctx.ui.showToast(ctx.t('outcomes.reopenDone'), { tone: 'ok' });
        await load();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.showToast(msg, { tone: 'err' });
      } finally {
        busyTaskId = '';
        render();
      }
    };

    const handleSingleReject = async (task: OutcomesTaskItem): Promise<void> => {
      const reason = (rejectDraft.get(task.taskId) ?? '').trim();
      if (!reason) {
        rejectError.set(task.taskId, ctx.t('outcomes.rejectReasonRequired'));
        render();
        return;
      }
      busyTaskId = task.taskId;
      render();
      try {
        await ctx.sdk.call('ui.iteration.task.reject', {
          iterationId: ctx.iterationId,
          taskId: task.taskId,
          reason,
        });
        rejectOpen.delete(task.taskId);
        rejectDraft.delete(task.taskId);
        rejectError.delete(task.taskId);
        ctx.ui.showToast(ctx.t('outcomes.rejectDone'), { tone: 'ok' });
        await load();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        rejectError.set(task.taskId, msg);
      } finally {
        busyTaskId = '';
        render();
      }
    };

    const unsub = ctx.onPush(() => {
      void load();
    });
    void load();

    return {
      update(nextCtx) {
        ctx = nextCtx;
        void load();
      },
      onLocaleChange() {
        render();
      },
      dispose() {
        unsub();
      },
    };
  },
});

function filterTasks(tasks: readonly OutcomesTaskItem[], filter: OutcomesFilter): readonly OutcomesTaskItem[] {
  switch (filter) {
    case 'pending':
      return tasks.filter((t) => t.deliveryState === 'pending_accept');
    case 'accepted':
      return tasks.filter((t) => t.deliveryState === 'accepted');
    case 'waived':
      return tasks.filter((t) => t.verification.state === 'waived');
    case 'undelivered':
      return tasks.filter((t) => t.deliveryState === 'undelivered');
    case 'stale':
      return tasks.filter((t) => t.verification.stale);
    default:
      return tasks;
  }
}

function stopReasonLabel(ctx: TabContext, reason: string): string {
  const key = `outcomes.stopReason.${reason}`;
  const val = ctx.t(key);
  return val === key ? ctx.t('outcomes.stopReason.default') : val;
}

function renderLandingHold(ctx: TabContext, hold: LandingHold): unknown {
  return ctx.ui.html`
    <div class="iter-out-stale-banner" role="status" data-testid="outcomes-landing-hold">
      <span class="iter-out-stale-title">${ctx.t('hold.title')}</span>
      <span>${landingHoldText(hold, ctx.t)}</span>
      ${hold.files?.length ? ctx.ui.html`<span>${ctx.t('hold.files', { files: hold.files.join(', ') })}</span>` : ctx.ui.nothing}
    </div>
  `;
}

const NATURAL_STOPS: readonly string[] = [
  'queue_drained',
  'goal_achieved',
  'explore_exhausted',
  'deadline_reached',
  'task_limit_reached',
];

function nextStepLabel(ctx: TabContext, summary: OutcomesCompletionSummary): string {
  if (summary.nextWakeAt) {
    return ctx.t('outcomes.nextStep.wakes', { at: formatShortTime(summary.nextWakeAt, ctx.locale) });
  }
  return summary.waitingHumanCount > 0 ? ctx.t('outcomes.nextStep.decide') : '';
}

interface SummaryWaitingCallbacks {
  busyTaskId: string;
  onAcceptTask: (taskId: string) => void;
  onReopenTask: (taskId: string, title?: string) => void;
  onGoDecisions: () => void;
}

function waitingItemReason(ctx: TabContext, item: PendingDecisionItem): string {
  const parts: string[] = [];
  const add = (raw?: string): void => {
    const text = waitReasonText(raw, ctx.t);
    if (text && !parts.includes(text)) parts.push(text);
  };
  add(item.waitCode);
  add(item.summary);
  add(item.detail);
  return parts.join(' · ');
}

function renderCompletionSummary(
  ctx: TabContext,
  summary: OutcomesCompletionSummary,
  waitingDecisions: readonly PendingDecisionItem[],
  cb: SummaryWaitingCallbacks,
): unknown {
  const next = nextStepLabel(ctx, summary);
  const canClickNext = !summary.nextWakeAt && (summary.waitingHumanCount > 0 || waitingDecisions.length > 0);
  const summaryLine = ctx.t(NATURAL_STOPS.includes(summary.stopReason) ? 'outcomes.summaryLine' : 'outcomes.summaryLineSoFar', {
    reason: stopReasonLabel(ctx, summary.stopReason),
    succeeded: summary.succeededCount,
    failed: summary.failedCount,
    waiting: summary.waitingHumanCount,
  });
  const fallbackLabels = waitingDecisions.length === 0 ? (summary.waitingHumanItems ?? []) : [];
  return ctx.ui.html`
    <section class="iter-out-summary-card" data-testid="outcomes-completion-summary">
      <div class="iter-out-summary-head">
        <h3 class="iter-out-summary-title">${ctx.t('outcomes.summaryTitle')}</h3>
        <span class="iter-out-pill iter-out-pill--info">${stopReasonLabel(ctx, summary.stopReason)}</span>
      </div>
      <p class="iter-out-text">${summaryLine}</p>
      <div class="iter-out-summary-grid">
        <div class="iter-out-stat">
          <span class="iter-out-stat-label">${ctx.t('outcomes.summaryAccepted')}</span>
          <span class="iter-out-stat-val">${summary.succeededCount}</span>
        </div>
        <div class="iter-out-stat">
          <span class="iter-out-stat-label">${ctx.t('outcomes.summaryPendingAccept')}</span>
          <span class="iter-out-stat-val">${summary.pendingAcceptCount ?? 0}</span>
        </div>
        <div class="iter-out-stat">
          <span class="iter-out-stat-label">${ctx.t('outcomes.summaryBlocked')}</span>
          <span class="iter-out-stat-val">${summary.blockedCount ?? summary.failedCount}</span>
        </div>
        <div class="iter-out-stat">
          <span class="iter-out-stat-label">${ctx.t('outcomes.summaryWaiting')}</span>
          <span class="iter-out-stat-val">${summary.waitingHumanCount}</span>
        </div>
        <div class="iter-out-stat">
          <span class="iter-out-stat-label">${ctx.t('outcomes.summaryTokens')}</span>
          <span class="iter-out-stat-val">${summary.totalTokens.toLocaleString()}</span>
        </div>
      </div>
      ${waitingDecisions.length > 0 || fallbackLabels.length > 0
        ? ctx.ui.html`
            <div class="iter-out-waiting-list" data-testid="outcomes-waiting-list">
              <span class="iter-out-sec-title">${ctx.t('outcomes.waitingListTitle')}</span>
              ${waitingDecisions.map((wd) => {
                const label = wd.taskTitle || wd.taskId || wd.iterationTitle || wd.id;
                const reason = waitingItemReason(ctx, wd);
                const busy = Boolean(wd.taskId && cb.busyTaskId === wd.taskId);
                return ctx.ui.html`
                  <div class="iter-out-waiting-row" data-waiting-id=${wd.id}>
                    <div class="iter-out-waiting-info">
                      <span class="iter-out-waiting-name">${label}</span>
                      ${reason ? ctx.ui.html`<span class="iter-out-waiting-reason">${reason}</span>` : ctx.ui.nothing}
                    </div>
                    <div class="iter-out-waiting-actions">
                      ${wd.kind === 'acceptance' && wd.taskId
                        ? ctx.ui.html`<button type="button" class="fh-btn fh-btn--primary" ?disabled=${busy} @click=${() => cb.onAcceptTask(wd.taskId!)}>
                            ${ctx.t('outcomes.accept')}
                          </button>`
                        : ctx.ui.nothing}
                      ${wd.kind === 'blocked' && wd.taskId
                        ? ctx.ui.html`<button type="button" class="fh-btn fh-btn--primary" ?disabled=${busy} @click=${() => cb.onReopenTask(wd.taskId!, label)}>
                            ${ctx.t('outcomes.reopen')}
                          </button>`
                        : ctx.ui.nothing}
                      <button type="button" class="fh-btn fh-btn--secondary" @click=${cb.onGoDecisions}>
                        ${ctx.t('outcomes.waitingHandle')}
                      </button>
                    </div>
                  </div>
                `;
              })}
              ${fallbackLabels.map(
                (lbl) => ctx.ui.html`
                  <div class="iter-out-waiting-row">
                    <div class="iter-out-waiting-info">
                      <span class="iter-out-waiting-name">${lbl}</span>
                    </div>
                    <div class="iter-out-waiting-actions">
                      <button type="button" class="fh-btn fh-btn--secondary" @click=${cb.onGoDecisions}>
                        ${ctx.t('outcomes.waitingHandle')}
                      </button>
                    </div>
                  </div>
                `,
              )}
            </div>
          `
        : ctx.ui.nothing}
      ${next
        ? ctx.ui.html`
            <div class="iter-out-next-row">
              <p class="iter-out-muted" style="margin:0">${ctx.t('outcomes.summaryNextStep', { next })}</p>
              ${canClickNext
                ? ctx.ui.html`
                    <button type="button" class="fh-btn fh-btn--secondary" data-testid="outcomes-next-step-btn" @click=${cb.onGoDecisions}>
                      ${ctx.t('outcomes.nextStepAction')}
                    </button>
                  `
                : ctx.ui.nothing}
            </div>
          `
        : ctx.ui.nothing}
      ${summary.unknownTurnCount > 0
        ? ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.summaryUnknownTurns', { count: summary.unknownTurnCount })}</p>`
        : ctx.ui.nothing}
    </section>
  `;
}

function renderToolbar(
  ctx: TabContext,
  data: OutcomesResponse,
  active: OutcomesFilter,
  onFilter: (f: OutcomesFilter) => void,
  onOpenBatch: () => void,
): unknown {
  const chips: { id: OutcomesFilter; label: string; count: number; warn?: boolean }[] = [
    { id: 'all', label: ctx.t('outcomes.filterAll'), count: data.counts.totalTasks },
    { id: 'pending', label: ctx.t('outcomes.filterPending'), count: data.counts.pendingAcceptCount, warn: data.counts.pendingAcceptCount > 0 },
    { id: 'accepted', label: ctx.t('outcomes.filterAccepted'), count: data.counts.acceptedCount },
    { id: 'waived', label: ctx.t('outcomes.filterWaived'), count: data.counts.waivedCount },
    { id: 'undelivered', label: ctx.t('outcomes.filterUndelivered'), count: data.counts.undeliveredCount },
    { id: 'stale', label: ctx.t('outcomes.filterStale'), count: data.counts.staleCount, warn: data.counts.staleCount > 0 },
  ];

  return ctx.ui.html`
    <div class="iter-out-toolbar">
      <div class="iter-out-chips">
        ${chips.map(
          (ch) => ctx.ui.html`
            <button
              type="button"
              class="iter-out-chip ${active === ch.id ? 'iter-out-chip--active' : ''} ${ch.warn ? 'iter-out-chip--warn' : ''}"
              @click=${() => onFilter(ch.id)}
            >
              <span>${ch.label}</span>
              <span>${ch.count}</span>
            </button>
          `,
        )}
      </div>
      ${data.batchAcceptable.length > 0
        ? ctx.ui.html`
            <button type="button" class="fh-btn fh-btn--primary" data-testid="outcomes-batch-btn" @click=${onOpenBatch}>
              ${ctx.t('outcomes.batchButton', { count: data.batchAcceptable.length })}
            </button>
          `
        : ctx.ui.nothing}
    </div>
  `;
}

interface TaskCardCallbacks {
  busy: boolean;
  rejecting: boolean;
  rejectText: string;
  rejectErr: string;
  onAccept: () => void;
  onToggleReject: (open: boolean) => void;
  onRejectInput: (val: string) => void;
  onConfirmReject: () => void;
  onReopen: () => void;
  onGoDecisions: () => void;
}

function deliveryPillTone(state: OutcomesTaskItem['deliveryState']): string {
  if (state === 'accepted') return 'iter-out-pill--ok';
  if (state === 'pending_accept') return 'iter-out-pill--warn';
  if (state === 'rejected' || state === 'failed') return 'iter-out-pill--err';
  return '';
}

function verificationPillTone(state: OutcomesTaskItem['verification']['state'], stale: boolean): string {
  if (stale || state === 'rejected' || state === 'invalidated' || state === 'failed') return 'iter-out-pill--err';
  if (state === 'passed') return 'iter-out-pill--ok';
  if (state === 'waived' || state === 'running') return 'iter-out-pill--info';
  return '';
}

function renderTaskOutcomeCard(ctx: TabContext, task: OutcomesTaskItem, cb: TaskCardCallbacks): unknown {
  const isWaitingBlocked = Boolean(task.waitingForHuman && task.deliveryState !== 'pending_accept');
  const cardCls = task.verification.stale
    ? 'iter-out-card iter-out-card--stale'
    : task.deliveryState === 'pending_accept' || isWaitingBlocked
      ? 'iter-out-card iter-out-card--pending'
      : 'iter-out-card';
  const deliveryTone = isWaitingBlocked ? 'iter-out-pill--warn' : deliveryPillTone(task.deliveryState);
  const deliveryLabel = isWaitingBlocked
    ? ctx.t('outcomes.delivery.waiting_human')
    : ctx.t(`outcomes.delivery.${task.deliveryState}`);

  return ctx.ui.html`
    <article class=${cardCls} data-task-id=${task.taskId}>
      <div class="iter-out-card-head">
        <h4 class="iter-out-card-title">${task.title}</h4>
        <div class="iter-out-badges">
          <span class="iter-out-pill ${deliveryTone}">
            ${deliveryLabel}
          </span>
          <span class="iter-out-pill ${verificationPillTone(task.verification.state, task.verification.stale)}">
            ${task.verification.stale ? ctx.t('outcomes.verif.invalidated') : ctx.t(`outcomes.verif.${task.verification.state}`)}
          </span>
        </div>
      </div>

      ${isWaitingBlocked
        ? ctx.ui.html`
            <div class="iter-out-wait-box" data-testid="outcomes-task-wait-box">
              ${task.waitReason ? ctx.ui.html`<span class="iter-out-waiting-name">${waitReasonText(task.waitReason, ctx.t)}</span>` : ctx.ui.nothing}
              ${task.waitDetail && task.waitDetail !== waitReasonText(task.waitReason, ctx.t)
                ? ctx.ui.html`<span class="iter-out-waiting-reason">${task.waitDetail}</span>`
                : ctx.ui.nothing}
              <div class="iter-out-btn-row">
                ${task.canReopen
                  ? ctx.ui.html`<button type="button" class="fh-btn fh-btn--primary" ?disabled=${cb.busy} @click=${cb.onReopen}>
                      ${ctx.t('outcomes.reopen')}
                    </button>`
                  : ctx.ui.nothing}
                <button type="button" class="fh-btn fh-btn--secondary" @click=${cb.onGoDecisions}>
                  ${ctx.t('outcomes.waitingHandle')}
                </button>
              </div>
            </div>
          `
        : ctx.ui.nothing}

      ${task.deliverySummary ? ctx.ui.html`<p class="iter-out-text">${task.deliverySummary}</p>` : ctx.ui.nothing}

      ${renderArtifactsSection(ctx, task.artifacts)}
      ${task.codeDelivery ? renderCodeSection(ctx, task.taskId, task.title, task.codeDelivery) : ctx.ui.nothing}
      ${task.nonGitDelivery ? renderNonGitSection(ctx, task.nonGitDelivery) : ctx.ui.nothing}
      ${renderVerificationSection(ctx, task)}
      ${renderDecisionSection(ctx, task, cb)}
    </article>
  `;
}

function renderArtifactsSection(ctx: TabContext, artifacts: readonly OutcomesArtifactItem[]): unknown {
  return ctx.ui.html`
    <div class="iter-out-section">
      <h5 class="iter-out-sec-title">${ctx.t('outcomes.artifactsTitle')}</h5>
      ${artifacts.length === 0
        ? ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.noArtifacts')}</p>`
        : ctx.ui.html`<div class="iter-out-art-list">${artifacts.map((art) => renderArtifactRow(ctx, art))}</div>`}
    </div>
  `;
}

function renderArtifactRow(ctx: TabContext, art: OutcomesArtifactItem): unknown {
  const label = art.title || art.relPath || shortHash(art.commitSha) || art.linkUrl || art.refId;
  const isBroken = art.status === 'missing' || art.status === 'replaced' || art.status === 'needs_repair';
  const canInlinePreview = art.previewKind === 'text' || art.previewKind === 'markdown' || art.previewKind === 'image';

  return ctx.ui.html`
    <div class="iter-out-art-row" data-ref-id=${art.refId}>
      <div class="iter-out-art-info">
        <span class="iter-out-art-name">${label}</span>
        <div class="iter-out-art-meta">
          <span class="iter-out-pill">${ctx.t(`outcomes.kind.${art.kind}`)}</span>
          ${art.kind === 'file' ? ctx.ui.html`<span>${formatBytes(art.sizeBytes)}</span>` : ctx.ui.nothing}
          ${art.kind === 'directory' ? ctx.ui.html`<span>${ctx.t('outcomes.dirFiles', { count: art.fileCount })}</span>` : ctx.ui.nothing}
          ${art.kind === 'git_commit' && art.commitSha ? ctx.ui.html`<span class="iter-out-mono">${shortHash(art.commitSha)}</span>` : ctx.ui.nothing}
          ${art.isRemote && art.host ? ctx.ui.html`<span class="iter-out-pill iter-out-pill--info">${ctx.t('outcomes.remoteHost', { host: art.host })}</span>` : ctx.ui.nothing}
          ${art.tooLargeForPreview ? ctx.ui.html`<span>${ctx.t('outcomes.largePreviewHint', { limit: formatBytes(art.maxPreviewBytes) })}</span>` : ctx.ui.nothing}
          ${art.tooLargeForDownload
            ? ctx.ui.html`<span>${ctx.t(
                art.isRemote && art.host ? 'outcomes.largeDownloadHintRemote' : 'outcomes.largeDownloadHint',
                {
                  size: formatBytes(art.sizeBytes),
                  limit: formatBytes(art.maxDownloadBytes),
                  dir: art.workspaceRoot || art.relPath || '-',
                  host: art.host || '',
                },
              )}</span>`
            : ctx.ui.nothing}
          ${isBroken ? ctx.ui.html`<span class="iter-out-pill iter-out-pill--err">${art.status === 'missing' ? ctx.t('outcomes.artifactMissing') : ctx.t('outcomes.artifactStale')}</span>` : ctx.ui.nothing}
        </div>
      </div>
      <div class="iter-out-art-actions">
        ${art.kind === 'file' && canInlinePreview
          ? ctx.ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => openArtifactPreviewDialog(ctx, art)}>
              ${ctx.t('outcomes.actionPreview')}
            </button>`
          : ctx.ui.nothing}
        ${art.kind === 'file'
          ? ctx.ui.html`<button
              type="button"
              class="fh-btn fh-btn--ghost"
              ?disabled=${isBroken || Boolean(art.tooLargeForDownload)}
              @click=${() => void downloadArtifactFile(ctx, art.refId, art.digest)}
            >
              ${ctx.t('outcomes.actionDownload')}
            </button>`
          : ctx.ui.nothing}
        ${art.kind === 'directory'
          ? ctx.ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => openArtifactPreviewDialog(ctx, art)}>
              ${ctx.t('outcomes.actionBrowse')}
            </button>`
          : ctx.ui.nothing}
        ${art.kind === 'git_commit'
          ? ctx.ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => openArtifactPreviewDialog(ctx, art)}>
              ${ctx.t('outcomes.actionInspectCommit')}
            </button>`
          : ctx.ui.nothing}
        ${art.kind === 'link' && isSafeHttpUrl(art.linkUrl)
          ? ctx.ui.html`<a class="fh-btn fh-btn--secondary iter-out-link" href=${art.linkUrl ?? ''} target="_blank" rel="noopener noreferrer">
              ${ctx.t('outcomes.actionOpenLink')}
            </a>`
          : ctx.ui.nothing}
      </div>
    </div>
  `;
}

function landingStateLabel(ctx: TabContext, state: string): string {
  const key = `outcomes.landing.${state}`;
  const val = ctx.t(key);
  return val === key ? ctx.t('outcomes.landing.in_progress') : val;
}

function renderCodeSection(ctx: TabContext, taskId: string, taskTitle: string, code: OutcomesCodeDelivery): unknown {
  const hasFailure = Boolean(code.conflictFiles?.length || code.failedCommand || code.failureOutput);
  return ctx.ui.html`
    <div class="iter-out-section">
      <h5 class="iter-out-sec-title">${ctx.t('outcomes.codeTitle')}</h5>
      <div class="iter-out-code-box">
        <div class="iter-out-kv-row">
          ${code.branch ? ctx.ui.html`<span>${ctx.t('outcomes.codeBranch')}: <code class="iter-out-mono">${code.branch}</code></span>` : ctx.ui.nothing}
          ${code.targetRef ? ctx.ui.html`<span>→ <code class="iter-out-mono">${code.fallbackBranch || code.targetRef}</code></span>` : ctx.ui.nothing}
          ${code.landedCommit ? ctx.ui.html`<span>${ctx.t('outcomes.codeLanded')}: <code class="iter-out-mono">${shortHash(code.landedCommit)}</code></span>` : ctx.ui.nothing}
          ${code.landingState
            ? ctx.ui.html`<span class="iter-out-pill ${code.landingState === 'landed' ? 'iter-out-pill--ok' : hasFailure ? 'iter-out-pill--err' : 'iter-out-pill--info'}">
                ${landingStateLabel(ctx, code.landingState)}
              </span>`
            : ctx.ui.nothing}
        </div>
        ${code.changedFiles.length > 0
          ? ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.codeFilesCount', { count: code.changedFiles.length })}: ${code.changedFiles.slice(0, 6).join(', ')}${code.changedFiles.length > 6 ? '…' : ''}</p>`
          : ctx.ui.nothing}
        ${hasFailure
          ? ctx.ui.html`<div class="iter-out-stale-banner">
              ${code.conflictFiles?.length
                ? ctx.ui.html`<span class="iter-out-stale-title">${ctx.t('outcomes.conflictFiles')}: ${code.conflictFiles.join(', ')}</span>`
                : ctx.ui.nothing}
              ${code.failedCommand
                ? ctx.ui.html`<span class="iter-out-stale-title">${ctx.t('outcomes.failedCommand')}: <code class="iter-out-mono">${code.failedCommand}</code></span>`
                : ctx.ui.nothing}
              ${code.failureOutput ? ctx.ui.html`<pre class="iter-out-pre">${code.failureOutput}</pre>` : ctx.ui.nothing}
            </div>`
          : ctx.ui.nothing}
        ${code.canLoadDiff
          ? ctx.ui.html`<div class="iter-out-btn-row">
              <button type="button" class="fh-btn fh-btn--secondary" @click=${() => openCodeDiffDialog(ctx, taskId, taskTitle)}>
                ${ctx.t('outcomes.actionViewDiff')}
              </button>
            </div>`
          : ctx.ui.nothing}
      </div>
    </div>
  `;
}

function renderNonGitSection(ctx: TabContext, ng: OutcomesNonGitDelivery): unknown {
  return ctx.ui.html`
    <div class="iter-out-section">
      <h5 class="iter-out-sec-title">${ctx.t('outcomes.nonGitTitle')}</h5>
      ${ng.status === 'tampered'
        ? ctx.ui.html`<div class="iter-out-stale-banner"><span class="iter-out-stale-title">${ctx.t('outcomes.nonGitTampered')}</span></div>`
        : ctx.ui.nothing}
      ${ng.preservedDirRel
        ? ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.nonGitPreserved', { count: ng.preservedCount ?? 0, dir: ng.preservedDirRel })}</p>`
        : ctx.ui.nothing}
      ${ng.diffSummary
        ? ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.nonGitDiff', {
            added: ng.diffSummary.added?.length ?? 0,
            modified: ng.diffSummary.modified?.length ?? 0,
            deleted: ng.diffSummary.deleted?.length ?? 0,
          })}</p>`
        : ctx.ui.nothing}
    </div>
  `;
}

function renderVerificationSection(ctx: TabContext, task: OutcomesTaskItem): unknown {
  const v = task.verification;
  if (v.state === 'none' && !v.stale) return ctx.ui.nothing;
  const evidence = v.evidence ?? [];
  const findings = v.findings ?? [];

  return ctx.ui.html`
    <div class="iter-out-section">
      <h5 class="iter-out-sec-title">${ctx.t('outcomes.verif.evidence')}</h5>

      ${v.stale
        ? ctx.ui.html`<div class="iter-out-stale-banner" data-testid="verif-stale-banner">
            <span class="iter-out-stale-title">${ctx.t('outcomes.verif.staleBanner')}</span>
            <span class="iter-out-muted">${ctx.t('outcomes.verif.staleDetail')}</span>
          </div>`
        : ctx.ui.nothing}

      ${v.state === 'waived' ? ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.verif.waivedNote')}</p>` : ctx.ui.nothing}
      ${v.verdictSummary ? ctx.ui.html`<p class="iter-out-text">${v.verdictSummary}</p>` : ctx.ui.nothing}

      <div class="iter-out-kv-row">
        ${v.artifactManifestHash
          ? ctx.ui.html`<span class="iter-out-muted">${ctx.t('outcomes.verif.version')}: <code class="iter-out-mono">${shortHash(v.artifactManifestHash)}</code></span>`
          : ctx.ui.nothing}
        ${v.topicId
          ? ctx.ui.html`<button type="button" class="fh-btn fh-btn--ghost" @click=${() => ctx.sdk.openTopic(v.topicId ?? '')}>
              ${ctx.t('outcomes.verif.openTopic')}
            </button>`
          : ctx.ui.nothing}
      </div>

      ${evidence.length > 0
        ? ctx.ui.html`<div class="iter-out-evidence-list">
            ${evidence.map(
              (ev) => ctx.ui.html`<div class="iter-out-evidence-item">
                <span>${ev.summary}</span>
                ${ev.command ? ctx.ui.html`<code class="iter-out-mono">${ev.command}${typeof ev.exitCode === 'number' ? ` (exit ${ev.exitCode})` : ''}</code>` : ctx.ui.nothing}
                ${ev.location ? ctx.ui.html`<code class="iter-out-mono">${ev.location}</code>` : ctx.ui.nothing}
              </div>`,
            )}
          </div>`
        : ctx.ui.nothing}

      ${findings.length > 0
        ? ctx.ui.html`<div class="iter-out-evidence-list">
            <span class="iter-out-sec-title">${ctx.t('outcomes.verif.findings')}</span>
            ${findings.map((f) => ctx.ui.html`<p class="iter-error-inline">• ${f}</p>`)}
          </div>`
        : ctx.ui.nothing}
    </div>
  `;
}

function renderDecisionSection(ctx: TabContext, task: OutcomesTaskItem, cb: TaskCardCallbacks): unknown {
  if (!task.acceptance.canAccept && !task.acceptance.canReject) return ctx.ui.nothing;
  return ctx.ui.html`
    <div class="iter-out-decision-bar">
      <div class="iter-out-btn-row">
        <button
          type="button"
          class="fh-btn fh-btn--primary"
          ?disabled=${cb.busy || !task.acceptance.canAccept}
          @click=${cb.onAccept}
        >
          ${ctx.t('outcomes.accept')}
        </button>
        <button
          type="button"
          class="fh-btn fh-btn--danger"
          ?disabled=${cb.busy}
          @click=${() => cb.onToggleReject(!cb.rejecting)}
        >
          ${ctx.t('outcomes.reject')}
        </button>
      </div>
      ${cb.rejecting
        ? ctx.ui.html`
            <textarea
              class="iter-out-textarea"
              placeholder=${ctx.t('outcomes.rejectPlaceholder')}
              .value=${cb.rejectText}
              @input=${(e: Event) => cb.onRejectInput((e.target as HTMLTextAreaElement).value)}
            ></textarea>
            ${cb.rejectErr ? ctx.ui.html`<p class="iter-error-inline">${cb.rejectErr}</p>` : ctx.ui.nothing}
            <div class="iter-out-btn-row">
              <button type="button" class="fh-btn fh-btn--danger" ?disabled=${cb.busy} @click=${cb.onConfirmReject}>
                ${ctx.t('outcomes.rejectConfirm')}
              </button>
              <button type="button" class="fh-btn fh-btn--ghost" ?disabled=${cb.busy} @click=${() => cb.onToggleReject(false)}>
                ${ctx.t('outcomes.rejectCancel')}
              </button>
            </div>
          `
        : ctx.ui.nothing}
    </div>
  `;
}

function openBatchAcceptDialog(
  ctx: TabContext,
  items: readonly OutcomesBatchItem[],
  onDone: () => void,
): void {
  const selected = new Set(items.map((it) => it.taskId));
  let note = '';
  const bodyEl = document.createElement('div');
  bodyEl.className = 'iter-out-dialog-body';

  const renderBody = (): void => {
    ctx.ui.render(
      ctx.ui.html`
        <p class="iter-out-muted">${ctx.t('outcomes.batchDesc')}</p>
        ${items.map(
          (it) => ctx.ui.html`
            <label class="iter-out-batch-item">
              <input
                type="checkbox"
                .checked=${selected.has(it.taskId)}
                @change=${(e: Event) => {
                  const checked = (e.target as HTMLInputElement).checked;
                  if (checked) selected.add(it.taskId);
                  else selected.delete(it.taskId);
                  renderBody();
                }}
              />
              <div class="iter-out-art-info">
                <span class="iter-out-art-name">${it.title}</span>
                ${it.summary ? ctx.ui.html`<span class="iter-out-muted">${it.summary}</span>` : ctx.ui.nothing}
                <div class="iter-out-art-meta">
                  <span class="iter-out-pill">${ctx.t(`outcomes.verif.${it.verificationState}`)}</span>
                  ${it.artifacts.map(
                    (a) => ctx.ui.html`<span>${ctx.t(`outcomes.kind.${a.kind}`)}: ${a.title || a.location || a.refId}</span>`,
                  )}
                </div>
              </div>
            </label>
          `,
        )}
        <label class="iter-out-sec-title">${ctx.t('outcomes.batchNoteLabel')}</label>
        <textarea
          class="iter-out-textarea"
          placeholder=${ctx.t('outcomes.batchNotePlaceholder')}
          .value=${note}
          @input=${(e: Event) => {
            note = (e.target as HTMLTextAreaElement).value;
          }}
        ></textarea>
      `,
      bodyEl,
    );
  };

  renderBody();

  const dlg = ctx.ui.openDialog({
    title: ctx.t('outcomes.batchTitle'),
    body: bodyEl,
    confirmLabel: ctx.t('outcomes.batchConfirm', { count: selected.size }),
    cancelLabel: ctx.t('outcomes.rejectCancel'),
    onConfirm: async () => {
      if (selected.size === 0) {
        dlg.setError(ctx.t('outcomes.batchNoneSelected'));
        return false;
      }
      const chosen = items
        .filter((it) => selected.has(it.taskId))
        .map((it) => ({
          taskId: it.taskId,
          ...(it.expectedManifestHash ? { expectedManifestHash: it.expectedManifestHash } : {}),
        }));
      try {
        const res = (await ctx.sdk.call('ui.iteration.outcomes.accept-batch', {
          iterationId: ctx.iterationId,
          items: chosen,
          ...(note.trim() ? { reason: note.trim() } : {}),
        })) as OutcomesBatchAcceptResponse;
        if (res.failedCount > 0) {
          ctx.ui.showToast(ctx.t('outcomes.batchPartial', { ok: res.acceptedCount, fail: res.failedCount }), { tone: 'warn' });
        } else {
          ctx.ui.showToast(ctx.t('outcomes.batchResult', { ok: res.acceptedCount }), { tone: 'ok' });
        }
        onDone();
        return true;
      } catch (err) {
        dlg.setError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
  });
}
