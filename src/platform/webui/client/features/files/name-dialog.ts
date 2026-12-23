import { focusSafely } from '../../base/dom.js';
import { html, nothing } from '../../base/html.js';
import { openDialog } from '../../components/index.js';
import type { OverlayManager } from '../../services/overlays.js';

export interface NameDialogOptions {
  readonly title: string;
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly hint?: string;
  /** What going on loses (unsaved changes): the button says it too, and is a danger one. */
  readonly warning?: string;
  readonly confirmLabel: string;
  readonly maxLength?: number;
  /** Select the name without its extension, as a file's rename does. */
  readonly stem?: boolean;
  /** Throws to say why not: the dialog stays open and shows it. */
  readonly submit: (name: string) => Promise<void>;
  readonly overlays?: OverlayManager;
  readonly doc?: Document;
}

/** A dialog with one field: an entry's new name, a bookmark's display name. */
export function openNameDialog(o: NameDialogOptions): void {
  let value = o.value;
  const ctl = openDialog({
    title: o.title,
    confirmLabel: o.confirmLabel,
    ...(o.warning ? { danger: true } : {}),
    overlays: o.overlays,
    doc: o.doc,
    className: 'fh-files-name-dialog',
    body: html`<input
        type="text"
        class="fh-input fh-files-name-input"
        spellcheck="false"
        autocapitalize="off"
        aria-label=${o.label}
        placeholder=${o.placeholder ?? nothing}
        maxlength=${o.maxLength ?? nothing}
        .value=${o.value}
        @input=${(ev: Event) => {
          value = (ev.target as HTMLInputElement).value;
        }}
        @keydown=${(ev: KeyboardEvent) => {
          if (ev.key !== 'Enter' || ev.isComposing) return;
          ev.preventDefault();
          ctl.el.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')?.click();
        }}
      />
      ${o.hint ? html`<p class="fh-files-dialog-hint">${o.hint}</p>` : nothing}
      ${o.warning ? html`<p class="fh-files-dialog-warn">${o.warning}</p>` : nothing}`,
    onConfirm: () => o.submit(value),
  });
  const input = ctl.el.querySelector<HTMLInputElement>('.fh-files-name-input');
  focusSafely(input);
  const dot = o.stem ? o.value.lastIndexOf('.') : -1;
  input?.setSelectionRange(0, dot > 0 ? dot : o.value.length);
}
