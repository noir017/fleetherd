import type { PageContext } from './types.js';

export function askReopenHintDialog(
  ctx: Pick<PageContext, 'ui' | 't'>,
  taskTitle?: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    const { ui, t } = ctx;
    let hint = '';
    const bodyHost = document.createElement('div');
    let settled = false;
    const dlg = ui.openDialog({
      title: t('dec.reopenHintTitle'),
      body: bodyHost,
      confirmLabel: t('dec.reopenHintConfirm'),
      cancelLabel: t('mem.cancel'),
      onConfirm: () => {
        settled = true;
        resolve(hint.trim());
        return true;
      },
      onClose: () => {
        if (!settled) resolve(null);
      },
    });
    ui.render(
      ui.html`
        <div class="iter-d2c-stack">
          ${taskTitle ? ui.html`<p class="iter-out-muted" style="margin:0">${taskTitle}</p>` : ui.nothing}
          <textarea
            class="fh-textarea"
            rows="3"
            data-testid="reopen-hint-input"
            placeholder=${t('dec.reopenHintPlaceholder')}
            @input=${(e: Event) => {
              hint = (e.target as HTMLTextAreaElement).value;
            }}
          ></textarea>
        </div>
      `,
      bodyHost,
    );
    void dlg;
  });
}
