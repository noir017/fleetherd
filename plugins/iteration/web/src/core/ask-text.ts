import { ensureD2cStyles } from './d2c-styles.js';
import type { PageContext } from './types.js';

type Ctx = Pick<PageContext, 'ui' | 't'>;

interface Question {
  readonly title: string;
  readonly about?: string;
  readonly placeholder: string;
  readonly confirm: string;
  /** Said when nothing was written; without it an empty answer is an answer. */
  readonly required?: string;
}

/** Asks the person for a few words. null: they closed the dialog. */
function askText({ ui, t }: Ctx, q: Question): Promise<string | null> {
  ensureD2cStyles();
  return new Promise((resolve) => {
    let text = '';
    const body = document.createElement('div');
    const dlg = ui.openDialog({
      title: q.title,
      body,
      confirmLabel: q.confirm,
      cancelLabel: t('mem.cancel'),
      onConfirm: () => {
        if (q.required && !text.trim()) {
          dlg.setError(q.required);
          return false;
        }
        resolve(text.trim());
        return true;
      },
      onClose: () => resolve(null), // after a confirm this settles nothing any more
    });
    ui.render(
      ui.html`
        <div class="d2c-form">
          ${q.about ? ui.html`<p style="margin:0">${q.about}</p>` : ui.nothing}
          <textarea
            class="d2c-textarea"
            data-testid="ask-text-input"
            aria-label=${q.placeholder}
            placeholder=${q.placeholder}
            @input=${(e: Event) => {
              text = (e.target as HTMLTextAreaElement).value;
            }}
          ></textarea>
        </div>
      `,
      body,
    );
  });
}

/** What the next attempt should know before a task is done again; it may be left empty. */
export function askReopenHint(ctx: Ctx, task: string): Promise<string | null> {
  return askText(ctx, {
    title: ctx.t('dec.reopenHintTitle'),
    about: task,
    placeholder: ctx.t('dec.reopenHintPlaceholder'),
    confirm: ctx.t('dec.reopenHintConfirm'),
  });
}

export function askRejectReason(ctx: Ctx): Promise<string | null> {
  return askText(ctx, {
    title: ctx.t('dec.rejectReasonTitle'),
    placeholder: ctx.t('dec.rejectReasonPlaceholder'),
    confirm: ctx.t('mem.save'),
    required: ctx.t('dec.rejectReasonRequired'),
  });
}
