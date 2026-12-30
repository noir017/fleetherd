import type { UiTemplate } from 'fleetherd-webview-sdk';
import { normalizePriority, type BoardTaskCard, type TaskDetailResponse } from '../../core/board-state.js';
import { formatBytes, shortHash } from '../../core/safe-render.js';
import { needsLines } from '../../core/task-facts.js';
import { errorText } from '../../core/todo.js';
import type { TabContext } from '../../core/types.js';
import { dedupeWaitReasons } from '../../core/wait-reason.js';
import '../../i18n/lazy/tasks.js';
import { openCodeDiffDialog } from './diff.js';
import type { OutcomesArtifactItem, OutcomesResponse, OutcomesTaskItem } from './outcome-types.js';
import { downloadArtifactFile, openArtifactPreviewDialog } from './preview.js';

export interface MoreOps {
  readonly reload: () => void;
  readonly draw: () => void;
  readonly act: (id: string, fn: () => Promise<unknown>, ok: string) => Promise<boolean>;
  readonly call: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}

interface Entry<V> {
  readonly stamp: string;
  value?: V;
  error?: string;
}

const details = new Map<string, Entry<TaskDetailResponse>>();
const outcomes = new Map<string, Entry<Map<string, OutcomesTaskItem>>>();

/** Read once per state of the card: a row that moved on is read again, one that did not is not. */
function cached<V>(map: Map<string, Entry<V>>, key: string, stamp: string, load: () => Promise<V>, draw: () => void): Entry<V> {
  const hit = map.get(key);
  if (hit && hit.stamp === stamp) return hit;
  const entry: Entry<V> = { stamp, ...(hit?.value ? { value: hit.value } : {}) };
  map.set(key, entry);
  load().then(
    (v) => {
      entry.value = v;
      delete entry.error;
      draw();
    },
    (err) => {
      entry.error = errorText(err);
      draw();
    },
  );
  return entry;
}

export function openDiff(ctx: TabContext, card: BoardTaskCard): void {
  openCodeDiffDialog(ctx, card.id, card.title);
}

const ATTEMPT_OK = new Set(['succeeded', 'accepted']);

/** Everything about one task, in place: what it asks, its runs and checks, what came of it, and what can be done. */
export function renderMore(ctx: TabContext, card: BoardTaskCard, ops: MoreOps): UiTemplate {
  const { ui, t } = ctx;
  const stamp = `${card.version}:${card.updatedAt}`;
  const det = cached(details, `${ctx.iterationId}/${card.id}`, stamp, () => ops.call('ui.iteration.task.detail', { taskId: card.id }) as Promise<TaskDetailResponse>, ops.draw);
  const outs = cached(
    outcomes,
    ctx.iterationId,
    String(ctx.store.get().board?.revision ?? 0),
    async () => new Map(((await ops.call('ui.iteration.outcomes', {})) as OutcomesResponse).tasks.map((x) => [x.taskId, x])),
    ops.draw,
  );
  const d = det.value;
  if (!d) return ui.html`<div class="iter-more iter-dim">${det.error ?? t('it.loading')}</div>`;
  const out = outs.value?.get(card.id);
  const run = card.lastRun;
  const topicOf = (id?: string) =>
    id ? ui.html`<button type="button" class="fh-btn fh-btn--ghost iter-small" @click=${() => ctx.sdk.openTopic(id)}>${t('itm.conversation')}</button>` : ui.nothing;
  const downstream = d.affectedDownstream ?? [];
  const note = needsLines(card, t).note;
  return ui.html`<div class="iter-more">
    ${!run?.topicId && (run || card.currentAttempt > 0)
      ? ui.html`<div class="iter-warn">${t('itm.noTopic')}
          <button type="button" class="fh-btn fh-btn--ghost iter-small" @click=${() => ctx.openTab('records', { taskId: card.id })}>${t('itm.history')}</button></div>`
      : ui.nothing}
    ${d.task.description ? ui.html`<div><div class="iter-label">${t('itm.description')}</div><div class="iter-prose">${d.task.description}</div></div>` : ui.nothing}
    ${d.task.acceptanceCriteria ? ui.html`<div><div class="iter-label">${t('itm.criteria')}</div><div class="iter-prose">${d.task.acceptanceCriteria}</div></div>` : ui.nothing}
    ${card.dependsOn?.length || downstream.length
      ? ui.html`<div class="iter-dim">
          ${card.dependsOn?.length ? t('itm.waitsFor', { ids: card.dependsOn.join(', ') }) : ''}
          ${downstream.length ? t('itm.blocks', { ids: downstream.join(', ') }) : ''}</div>`
      : ui.nothing}
    ${note ? ui.html`<div><div class="iter-label">${t('itm.waitNote')}</div><div class="iter-dim">${note}</div></div>` : ui.nothing}
    ${run?.failure ? ui.html`<div><div class="iter-label">${t('itm.rawError')}</div><pre class="iter-pre">${run.failure}</pre></div>` : ui.nothing}
    ${d.attempts.length
      ? ui.html`<div><div class="iter-label">${t('itm.runs')}</div>
          ${d.attempts.map(
            (a) => ui.html`<div class="iter-line">
              <span class=${ATTEMPT_OK.has(a.status) ? 'iter-tone-ok' : a.status === 'failed' ? 'iter-tone-err' : ''}>${t('itm.run', { n: a.attemptNo, role: t(`itm.role.${a.role}`), agent: a.agentId })}</span>
              <span class="iter-dim">${dedupeWaitReasons([a.summary, a.errorMessage, a.outcomeReason], t).join(' · ')}</span>
              ${topicOf(a.topicId)}
            </div>`,
          )}</div>`
      : ui.nothing}
    ${d.verifications.length
      ? ui.html`<div><div class="iter-label">${t('itm.checks')}</div>
          ${d.verifications.map(
            (v) => ui.html`<div class="iter-line">
              <span class=${v.outcome === 'passed' ? 'iter-tone-ok' : v.outcome === 'rejected' || v.outcome === 'failed' ? 'iter-tone-err' : ''}>${t('itm.check', { n: v.attemptNo, verdict: t(`it.verify.${v.outcome}`), agent: v.agentId ?? '' })}</span>
              <span class="iter-dim">${v.summary ?? ''}</span>
              ${topicOf(v.topicId)}
            </div>
            ${[...(v.evidence ?? []), ...(v.findings ?? [])].map((x) => ui.html`<div class="iter-dim iter-indent">${x}</div>`)}`,
          )}</div>`
      : ui.nothing}
    ${d.reworkReasons.length
      ? ui.html`<div><div class="iter-label">${t('itm.rework')}</div>
          ${d.reworkReasons.map((r) => ui.html`<div class="iter-line"><span class="iter-dim">${r.attemptNo ? t('itm.afterRun', { n: r.attemptNo }) : ''}</span><span>${r.reason}</span></div>`)}</div>`
      : ui.nothing}
    ${d.changedFiles.length
      ? ui.html`<div><div class="iter-label">${t('itm.files', { n: d.changedFiles.length })}
            ${d.worktree?.branch ? ui.html`<span class="iter-mono iter-dim">${d.worktree.branch}${d.worktree.targetRef ? ` → ${d.worktree.targetRef}` : ''}</span>` : ui.nothing}
            <button type="button" class="fh-btn fh-btn--ghost iter-small" @click=${() => openDiff(ctx, card)}>${t('it.viewChanges')}</button></div>
          <div class="iter-mono iter-dim">${d.changedFiles.slice(0, 12).join('  ')}${d.changedFiles.length > 12 ? ' …' : ''}</div></div>`
      : ui.nothing}
    ${out?.artifacts.length ? ui.html`<div><div class="iter-label">${t('itm.outcomes')}</div>${out.artifacts.map((a) => artifactRow(ctx, a))}</div>` : ui.nothing}
    <div class="iter-acts">${manage(ctx, card, d, ops)}</div>
  </div>`;
}

function artifactRow(ctx: TabContext, a: OutcomesArtifactItem): UiTemplate {
  const { ui, t } = ctx;
  const broken = a.status === 'missing' || a.status === 'replaced' || a.status === 'needs_repair';
  const label = a.title || a.relPath || (a.commitSha ? shortHash(a.commitSha) : '') || a.linkUrl || a.refId;
  const canPreview = a.kind === 'git_commit' || a.kind === 'directory' || (a.kind === 'file' && ['text', 'markdown', 'image'].includes(a.previewKind));
  return ui.html`<div class="iter-line">
    <span>${label}</span>
    <span class="iter-dim">${a.sizeBytes ? formatBytes(a.sizeBytes) : ''}${broken ? ` · ${t('itm.broken')}` : ''}</span>
    ${canPreview && !broken ? ui.html`<button type="button" class="fh-btn fh-btn--ghost iter-small" @click=${() => openArtifactPreviewDialog(ctx, a)}>${t('itm.preview')}</button>` : ui.nothing}
    ${a.kind === 'file' && !broken && !a.tooLargeForDownload
      ? ui.html`<button type="button" class="fh-btn fh-btn--ghost iter-small" @click=${() => void downloadArtifactFile(ctx, a.refId, a.digest)}>${t('itm.download')}</button>`
      : ui.nothing}
  </div>`;
}

/** What is done to a task less often, kept in its row: order, the person's check, taking it in anyway. */
function manage(ctx: TabContext, card: BoardTaskCard, d: TaskDetailResponse, ops: MoreOps): UiTemplate {
  const { ui, t } = ctx;
  const prio = (delta: number) => () =>
    void ops.act(card.id, () => ops.call('ui.iteration.task.priority', { taskId: card.id, priority: normalizePriority(String(card.priority + delta), card.priority) }), t('itm.prioritySaved'));
  return ui.html`
    ${card.canReorder
      ? ui.html`<span class="iter-dim">${t('itm.priority', { n: card.priority })}</span>
          <button type="button" class="fh-btn fh-btn--ghost iter-small" @click=${prio(10)}>${t('itm.earlier')}</button>
          <button type="button" class="fh-btn fh-btn--ghost iter-small" @click=${prio(-10)}>${t('itm.later')}</button>`
      : ui.nothing}
    ${card.canMarkHumanConfirm
      ? ui.renderSwitch({
          checked: d.humanConfirmMarked,
          label: t('itm.humanCheck'),
          onChange: (on) => void ops.act(card.id, () => ops.call('ui.iteration.task.mark-confirm', { taskId: card.id, requireHuman: on }), t('itm.saved')),
        })
      : ui.nothing}
    ${d.canAcceptAnyway
      ? ui.html`<button type="button" class="fh-btn fh-btn--secondary iter-small" @click=${() => void acceptAnyway(ctx, card, ops)}>${t('itm.acceptAnyway')}</button>`
      : ui.nothing}`;
}

async function acceptAnyway(ctx: TabContext, card: BoardTaskCard, ops: MoreOps): Promise<void> {
  const { askText } = await import('../../core/ask-text.js');
  const reason = await askText(ctx, { title: ctx.t('itm.acceptAnyway'), about: card.title, placeholder: ctx.t('itm.acceptAnywayWhy'), confirm: ctx.t('it.accept'), required: ctx.t('itm.acceptAnywayWhy') });
  if (reason) await ops.act(card.id, () => ops.call('ui.iteration.task.accept', { taskId: card.id, reason, overrideVerification: true }), ctx.t('it.accepted'));
}

interface ParseResponse {
  readonly valid: boolean;
  readonly tasks: readonly { readonly id: string; readonly title: string; readonly dependsOn?: readonly string[] }[];
  readonly errors: readonly { readonly message: string; readonly messageZh?: string }[];
}

interface AddResponse {
  readonly addedCount: number;
  readonly requiresHuman?: boolean;
  readonly iterationStatus?: string;
  readonly needsReauth?: boolean;
  readonly refused?: boolean;
  readonly held?: boolean;
  readonly revision: number;
  readonly latestSeq: number;
}

export function addedNotice(res: AddResponse): { readonly key: string; readonly tone: 'ok' | 'warn' } {
  if (res.held) return { key: 'itm.addHeld', tone: 'warn' };
  if (res.needsReauth) return { key: 'itm.addNeedsReauth', tone: 'warn' };
  if (res.requiresHuman) return { key: 'itm.addNeedsApproval', tone: 'warn' };
  if (res.iterationStatus?.startsWith('paused')) return { key: 'itm.addPaused', tone: 'warn' };
  return { key: 'itm.added', tone: 'ok' };
}

/** One task a line, `ID: title [after: ID]`, read back as it is typed. */
export function openAddTasks(ctx: TabContext, after: () => void): void {
  const { ui, t, sdk } = ctx;
  const zh = ctx.locale.startsWith('zh');
  let text = '';
  let preview: ParseResponse | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const body = document.createElement('div');
  body.className = 'iter-stack';
  const draw = (): void => {
    ui.render(
      ui.html`<p class="iter-dim">${t('itm.addHint')}</p>
        <textarea class="fh-input iter-textarea" rows="6" data-testid="add-tasks-input" placeholder=${t('itm.addPlaceholder')} .value=${text}
          @input=${(e: Event) => {
            text = (e.target as HTMLTextAreaElement).value;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => void parse(), 180);
          }}></textarea>
        ${preview?.errors.length
          ? ui.html`<ul class="iter-err">${preview.errors.map((e) => ui.html`<li>${zh && e.messageZh ? e.messageZh : e.message}</li>`)}</ul>`
          : preview?.tasks.length
            ? ui.html`<div class="iter-dim">${t('itm.addReady', { n: preview.tasks.length })}
                ${preview.tasks.slice(0, 8).map((x) => ui.html`<div><span class="iter-mono">${x.id}</span> ${x.title}${x.dependsOn?.length ? ` (${t('itm.waitsFor', { ids: x.dependsOn.join(', ') })})` : ''}</div>`)}</div>`
            : ui.nothing}`,
      body,
    );
  };
  const parse = async (): Promise<void> => {
    preview = text.trim() ? ((await sdk.call('ui.iteration.tasks.add.parse', { iterationId: ctx.iterationId, text }).catch(() => null)) as ParseResponse | null) : null;
    if (!closed) draw();
  };
  draw();
  const dlg = ui.openDialog({
    title: t('it.addTasks'),
    body,
    confirmLabel: t('itm.add'),
    cancelLabel: t('it.cancel'),
    onConfirm: async () => {
      if (!text.trim() || (preview && !preview.valid)) {
        dlg.setError(t('itm.addInvalid'));
        return false;
      }
      dlg.setLoading(true);
      try {
        const res = (await sdk.call('ui.iteration.tasks.add', { iterationId: ctx.iterationId, text })) as AddResponse;
        if (res.refused) throw new Error(t('itm.addRefused'));
        ctx.recordCursor(res.revision, res.latestSeq);
        const said = addedNotice(res);
        ui.showToast(t(said.key, { count: res.addedCount }), { tone: said.tone });
        after();
        return true;
      } catch (err) {
        dlg.setLoading(false);
        dlg.setError(errorText(err));
        return false;
      }
    },
    onClose: () => {
      closed = true;
      if (timer) clearTimeout(timer);
    },
  });
}
