import type { TabContext } from '../../core/types.js';

interface ParsedTaskPreview {
  readonly id: string;
  readonly title: string;
  readonly dependsOn?: readonly string[];
}

interface ParseErrorItem {
  readonly line: number;
  readonly message: string;
  readonly messageZh?: string;
}

interface ParseResponse {
  readonly valid: boolean;
  readonly tasks: readonly ParsedTaskPreview[];
  readonly errors: readonly ParseErrorItem[];
}

interface AddTasksResponse {
  readonly addedCount: number;
  readonly taskIds: readonly string[];
  readonly planVersionNo: number;
  readonly requiresHuman: boolean;
  readonly iterationStatus?: string;
  readonly needsReauth?: boolean;
  /** The iteration is done, and its setting for new work turns this away, or holds it for the person's yes. */
  readonly refused?: boolean;
  readonly held?: boolean;
  readonly revision: number;
  readonly latestSeq: number;
}

/** What becomes of the tasks: "added" alone is said only when they are going to be done. */
export function addedTasksNotice(res: Pick<AddTasksResponse, 'requiresHuman' | 'needsReauth' | 'iterationStatus' | 'held'>): {
  readonly key: string;
  readonly tone: 'ok' | 'warn';
} {
  if (res.held) return { key: 'board.addTasksHeld', tone: 'warn' };
  if (res.needsReauth) return { key: 'board.addTasksNeedsReauth', tone: 'warn' };
  if (res.requiresHuman) return { key: 'board.addTasksPendingApproval', tone: 'warn' };
  if (res.iterationStatus?.startsWith('paused')) return { key: 'board.addTasksPaused', tone: 'warn' };
  return { key: 'board.addTasksSuccess', tone: 'ok' };
}

export function openAddTasksDialog(
  ctx: TabContext,
  iterationId: string,
  onAdded: () => Promise<void>,
): void {
  const { ui, t, sdk, locale } = ctx;
  const isZh = locale === 'zh-CN';
  let text = '';
  let preview: ParseResponse | null = null;
  let parsing = false;
  let submitting = false;
  let errText: string | null = null;
  let parseTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const container = document.createElement('div');

  const scheduleParse = (): void => {
    if (parseTimer) clearTimeout(parseTimer);
    if (!text.trim()) {
      preview = null;
      parsing = false;
      renderBody();
      return;
    }
    parsing = true;
    renderBody();
    parseTimer = setTimeout(() => {
      void (async () => {
        try {
          const res = (await sdk.call('ui.iteration.tasks.add.parse', {
            iterationId,
            text,
          })) as ParseResponse;
          if (closed) return;
          preview = res;
        } catch {
          if (closed) return;
          preview = null;
        } finally {
          parsing = false;
          if (!closed) renderBody();
        }
      })();
    }, 180);
  };

  const handleSubmit = async (): Promise<void> => {
    if (submitting || !text.trim()) return;
    submitting = true;
    errText = null;
    renderBody();
    try {
      const res = (await sdk.call('ui.iteration.tasks.add', {
        iterationId,
        text,
      })) as AddTasksResponse;
      if (closed) return;
      if (res.refused) throw new Error(t('board.addTasksRefused'));
      ctx.recordCursor(res.revision, res.latestSeq);
      const said = addedTasksNotice(res);
      ui.showToast(t(said.key, { count: String(res.addedCount) }), { tone: said.tone });
      closeModal();
      await onAdded();
    } catch (err) {
      if (closed) return;
      errText = err instanceof Error ? err.message : String(err);
      submitting = false;
      renderBody();
    }
  };

  const renderBody = (): void => {
    const canSubmit = !submitting && Boolean(text.trim()) && (!preview || preview.valid);
    ui.render(
      ui.html`
        <div class="iter-add-tasks-body" style="display:flex;flex-direction:column;gap:12px;">
          <p class="iter-detail-muted" style="margin:0;">${t('board.addTasksHint')}</p>
          <textarea
            class="fh-textarea"
            rows="6"
            data-testid="board-add-tasks-input"
            placeholder=${t('board.addTasksPlaceholder')}
            .value=${text}
            ?disabled=${submitting}
            @input=${(ev: Event) => {
              text = (ev.target as HTMLTextAreaElement).value;
              errText = null;
              scheduleParse();
            }}
          ></textarea>
          ${parsing
            ? ui.html`<p class="iter-detail-muted" style="margin:0;">${t('board.addTasksParsing')}</p>`
            : preview
              ? preview.errors.length > 0
                ? ui.html`
                    <ul class="iter-error-inline" style="margin:0;padding-left:18px;">
                      ${preview.errors.map(
                        (e) => ui.html`<li>${isZh && e.messageZh ? e.messageZh : e.message}</li>`,
                      )}
                    </ul>
                  `
                : ui.html`
                    <div class="iter-detail-muted" style="font-size:0.85em;">
                      <strong>${t('board.addTasksParsedCount', { count: String(preview.tasks.length) })}</strong>
                      <ul style="margin:4px 0 0;padding-left:18px;">
                        ${preview.tasks.slice(0, 8).map(
                          (tk) => ui.html`
                            <li>
                              <code>${tk.id}</code> ${tk.title}
                              ${tk.dependsOn && tk.dependsOn.length > 0
                                ? ui.html` <span>(${t('board.addTasksDeps', { deps: tk.dependsOn.join(', ') })})</span>`
                                : ui.nothing}
                            </li>
                          `,
                        )}
                      </ul>
                    </div>
                  `
              : ui.nothing}
          ${errText ? ui.html`<p class="iter-error-inline" style="margin:0;">${errText}</p>` : ui.nothing}
          <div class="iter-detail-action-row" style="justify-content:flex-end;">
            <button
              type="button"
              class="fh-btn fh-btn--ghost"
              ?disabled=${submitting}
              @click=${() => closeModal()}
            >
              ${t('board.actionCancel')}
            </button>
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              data-testid="board-add-tasks-submit"
              ?disabled=${!canSubmit}
              @click=${() => void handleSubmit()}
            >
              ${submitting ? t('board.addTasksSubmitting') : t('board.addTasksSubmit')}
            </button>
          </div>
        </div>
      `,
      container,
    );
  };

  renderBody();
  const handle = ui.openDialog({
    title: t('board.addTasksTitle'),
    body: container,
    showCancel: false,
    confirmLabel: t('board.actionClose'),
    onConfirm: () => true,
    onClose: () => {
      closed = true;
      if (parseTimer) clearTimeout(parseTimer);
    },
  });
  const closeModal = (): void => {
    closed = true;
    if (parseTimer) clearTimeout(parseTimer);
    handle.close();
  };
}
