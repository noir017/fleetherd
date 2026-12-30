import type { TabContext } from '../../core/types.js';
import '../../i18n/lazy/outcomes.js';
import { parseDiffLines, shortHash } from '../../core/safe-render.js';
import type { OutcomesDiffResponse } from './outcome-types.js';

export function openCodeDiffDialog(ctx: TabContext, taskId: string, taskTitle: string): void {
  const hostEl = document.createElement('div');
  hostEl.className = 'iter-stack';
  let closed = false;

  ctx.ui.render(ctx.ui.html`<p class="iter-dim">${ctx.t('outcomes.diffLoading')}</p>`, hostEl);

  ctx.ui.openDialog({
    title: `${ctx.t('outcomes.diffTitle')} · ${taskTitle}`,
    body: hostEl,
    showCancel: false,
    confirmLabel: ctx.t('outcomes.close'),
    onConfirm: () => true,
    onClose: () => {
      closed = true;
    },
  });

  void (async () => {
    try {
      const data = (await ctx.sdk.call('ui.iteration.outcomes.diff', {
        iterationId: ctx.iterationId,
        taskId,
      })) as OutcomesDiffResponse;
      if (closed) return;
      renderDiffBody(ctx, hostEl, data);
    } catch (err) {
      if (closed) return;
      const msg = err instanceof Error ? err.message : String(err);
      ctx.ui.render(ctx.ui.html`<p class="iter-err">${msg}</p>`, hostEl);
    }
  })();
}

function renderDiffBody(ctx: TabContext, hostEl: HTMLElement, data: OutcomesDiffResponse): void {
  const lines = parseDiffLines(data.diff);
  const changed = data.changedFiles ?? [];
  const conflicts = data.conflictFiles ?? [];

  ctx.ui.render(
    ctx.ui.html`
      <div class="iter-stack">
        <div class="iter-kv">
          ${data.branch ? ctx.ui.html`<span>${ctx.t('outcomes.codeBranch')}: <code class="iter-mono">${data.branch}</code></span>` : ctx.ui.nothing}
          ${data.targetRef ? ctx.ui.html`<span>→ <code class="iter-mono">${data.targetRef}</code></span>` : ctx.ui.nothing}
        </div>
        <div class="iter-kv">
          ${data.headCommit ? ctx.ui.html`<span>${ctx.t('outcomes.codeCommit')}: <code class="iter-mono">${shortHash(data.headCommit)}</code></span>` : ctx.ui.nothing}
          ${data.landedCommit ? ctx.ui.html`<span>${ctx.t('outcomes.codeLanded')}: <code class="iter-mono">${shortHash(data.landedCommit)}</code></span>` : ctx.ui.nothing}
        </div>
        ${changed.length > 0
          ? ctx.ui.html`<p class="iter-dim">${ctx.t('outcomes.codeFilesCount', { count: changed.length })}: ${changed.join(', ')}</p>`
          : ctx.ui.nothing}
      </div>

      ${conflicts.length > 0
        ? ctx.ui.html`<div class="iter-warnbox">
            <span class="iter-strong">${ctx.t('outcomes.conflictFiles')}</span>
            <span class="iter-mono">${conflicts.join(', ')}</span>
          </div>`
        : ctx.ui.nothing}

      ${data.failedCommand || data.failureOutput
        ? ctx.ui.html`<div class="iter-warnbox">
            ${data.failedCommand
              ? ctx.ui.html`<span class="iter-strong">${ctx.t('outcomes.failedCommand')}: <code class="iter-mono">${data.failedCommand}</code></span>`
              : ctx.ui.nothing}
            ${data.failureOutput ? ctx.ui.html`<pre class="iter-pre">${data.failureOutput}</pre>` : ctx.ui.nothing}
          </div>`
        : ctx.ui.nothing}

      ${data.diffError ? ctx.ui.html`<p class="iter-err">${data.diffError}</p>` : ctx.ui.nothing}
      ${data.truncated ? ctx.ui.html`<p class="iter-dim">${ctx.t('outcomes.diffTruncated')}</p>` : ctx.ui.nothing}

      ${lines.length === 0
        ? ctx.ui.html`<p class="iter-dim">${ctx.t('outcomes.diffEmpty')}</p>`
        : ctx.ui.html`<pre class="iter-pre">${lines.map(
            (ln) => ctx.ui.html`<span class="iter-diff-${ln.kind}">${ln.text}\n</span>`,
          )}</pre>`}
    `,
    hostEl,
  );
}
