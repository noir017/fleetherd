import type { PageContext } from './types.js';

type Ctx = Pick<PageContext, 'ui' | 't'>;

interface Question {
  readonly title: string;
  readonly about?: string;
  readonly placeholder: string;
  readonly confirm: string;
  /** Said when nothing was written; without it an empty answer is an answer. */
  readonly required?: string;
  readonly danger?: boolean;
}

/** Asks the person for a few words. null: they closed the dialog. */
export function askText({ ui, t }: Ctx, q: Question): Promise<string | null> {
  return new Promise((resolve) => {
    let text = '';
    const body = document.createElement('div');
    body.className = 'iter-stack';
    const dlg = ui.openDialog({
      title: q.title,
      body,
      confirmLabel: q.confirm,
      cancelLabel: t('it.cancel'),
      ...(q.danger ? { danger: true } : {}),
      onConfirm: () => {
        if (q.required && !text.trim()) {
          dlg.setError(q.required);
          return false;
        }
        resolve(text.trim());
        return true;
      },
      onClose: () => resolve(null),
    });
    ui.render(
      ui.html`
        ${q.about ? ui.html`<p class="iter-dim">${q.about}</p>` : ui.nothing}
        <textarea
          class="fh-input iter-textarea"
          data-testid="ask-text-input"
          aria-label=${q.placeholder}
          placeholder=${q.placeholder}
          @input=${(e: Event) => {
            text = (e.target as HTMLTextAreaElement).value;
          }}
        ></textarea>
      `,
      body,
    );
  });
}

/** What the next attempt should know before a task is done again; it may be left empty. */
export function askReopenHint(ctx: Ctx, task: string): Promise<string | null> {
  return askText(ctx, {
    title: ctx.t('it.retryTitle'),
    about: task,
    placeholder: ctx.t('it.retryPlaceholder'),
    confirm: ctx.t('it.retry'),
  });
}

export function askRejectReason(ctx: Ctx, about?: string): Promise<string | null> {
  return askText(ctx, {
    title: ctx.t('it.rejectTitle'),
    ...(about ? { about } : {}),
    placeholder: ctx.t('it.rejectPlaceholder'),
    confirm: ctx.t('it.reject'),
    required: ctx.t('it.rejectRequired'),
    danger: true,
  });
}
