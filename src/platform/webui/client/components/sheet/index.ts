import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { icon } from '../../../icons.js';
import { addDisposableListener, focusSafely } from '../../base/dom.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { type Disposable, DisposableStore, NOOP_DISPOSABLE } from '../../base/lifecycle.js';
import { t as tr } from '../../i18n/index.js';
import type { OverlayManager } from '../../services/overlays.js';
import { type IconInput, renderIcon, trapTabKey } from '../shared.js';

export interface BottomSheetAction {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly icon?: IconInput;
  readonly selected?: boolean;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onSelect?: () => void;
}

export interface BottomSheetOptions {
  readonly title?: string;
  readonly subtitle?: string;
  readonly body?: TemplateResult;
  readonly actions?: readonly BottomSheetAction[];
  readonly cancelLabel?: string;
  readonly showCancel?: boolean;
  readonly closeOnBackdrop?: boolean;
  readonly closeOnEscape?: boolean;
  readonly overlays?: OverlayManager;
  readonly container?: HTMLElement;
  readonly doc?: Document;
  readonly className?: string;
  readonly onSelect?: (id: string, action: BottomSheetAction) => void;
  /** Asked before the person puts it away; `false` keeps it open. `close()` does not ask. */
  readonly mayClose?: () => boolean;
  readonly onClose?: () => void;
}

export interface BottomSheetController extends Disposable {
  readonly el: HTMLElement;
  isOpen(): boolean;
  close(): void;
}

let sheetSeq = 0;

function renderCheckMark(): TemplateResult {
  return html`${unsafeHTML(icon('check', 'fh-sheet-check'))}`;
}

function renderSheetActions(
  actions: readonly BottomSheetAction[],
  onPick: (action: BottomSheetAction) => void,
): TemplateResult {
  return html`
    <div class="fh-sheet-options" role="menu">
      ${actions.map((action) => {
        const cls =
          `fh-sheet-option${action.selected ? ' is-selected' : ''}` +
          `${action.danger ? ' is-danger' : ''}` +
          `${action.disabled ? ' is-disabled' : ''}`;
        return html`<button
          type="button"
          class=${cls}
          role="menuitem"
          data-sheet-action=${action.id}
          ?disabled=${Boolean(action.disabled)}
          @click=${() => onPick(action)}
        >
          ${renderIcon(action.icon, 'fh-sheet-option-icon')}
          <span class="fh-sheet-option-label">${action.label}</span>
          ${action.detail ? html`<small class="fh-sheet-option-detail">${action.detail}</small>` : nothing}
          ${action.selected ? renderCheckMark() : nothing}
        </button>`;
      })}
    </div>
  `;
}

function renderSheetTemplate(
  opts: BottomSheetOptions,
  titleId: string,
  showCancel: boolean,
  cancelLabel: string,
  onPick: (action: BottomSheetAction) => void,
  onClose: () => void,
): TemplateResult {
  return html`<div
    class="fh-sheet"
    role="dialog"
    aria-modal="true"
    aria-labelledby=${opts.title ? titleId : nothing}
    tabindex="-1"
  >
    <div class="fh-sheet-grab" aria-hidden="true"></div>
    ${opts.title || opts.subtitle
      ? html`<div class="fh-sheet-head">
          ${opts.title ? html`<b class="fh-sheet-title" id=${titleId}>${opts.title}</b>` : nothing}
          ${opts.subtitle ? html`<small class="fh-sheet-subtitle">${opts.subtitle}</small>` : nothing}
        </div>`
      : nothing}
    <div class="fh-sheet-body">
      ${opts.body ?? nothing}
      ${opts.actions && opts.actions.length > 0 ? renderSheetActions(opts.actions, onPick) : nothing}
    </div>
    ${showCancel
      ? html`<button type="button" class="fh-sheet-cancel" data-sheet-cancel="true" @click=${onClose}>${cancelLabel}</button>`
      : nothing}
  </div>`;
}

/** A phone's keyboard lies over the page without making it smaller: the sheet stands on top of it, or what is typed is out of sight. */
function standOnKeyboard(sheet: HTMLElement, win: Window | null): Disposable {
  const view = win?.visualViewport;
  if (!win || !view) return NOOP_DISPOSABLE;
  const fit = (): void => {
    const covered = view.scale > 1.01 ? 0 : Math.round(win.innerHeight - view.height - view.offsetTop);
    sheet.style.bottom = covered > 0 ? `${covered}px` : '';
    sheet.style.maxHeight = covered > 0 ? `${Math.round(view.height * 0.94)}px` : '';
  };
  const subs = new DisposableStore();
  for (const what of ['resize', 'scroll']) subs.add(addDisposableListener(view, what, fit));
  return subs;
}

export function openBottomSheet(opts: BottomSheetOptions): BottomSheetController {
  const doc = opts.doc ?? document;
  const listeners = new DisposableStore();
  const prevFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  const seq = ++sheetSeq;
  const titleId = `fh-sheet-title-${seq}`;

  const backdrop = doc.createElement('div');
  backdrop.className = `fh-sheet-backdrop${opts.className ? ` ${opts.className}` : ''}`;
  (opts.container ?? doc.body).appendChild(backdrop);

  let closed = false;
  const closeOnBackdrop = opts.closeOnBackdrop !== false;
  const closeOnEscape = opts.closeOnEscape !== false;
  const showCancel = opts.showCancel === true || Boolean(opts.cancelLabel);
  const cancelLabel = opts.cancelLabel ?? tr('common.cancel');

  const close = (): void => {
    if (closed) return;
    closed = true;
    listeners.dispose();
    render(nothing, backdrop);
    backdrop.remove();
    opts.onClose?.();
    if (!opts.overlays) focusSafely(prevFocus);
  };

  /** What the person does to be rid of it. True once it is gone. */
  const dismiss = (): boolean => {
    if (opts.mayClose?.() === false) return false;
    close();
    return true;
  };

  const pickAction = (action: BottomSheetAction): void => {
    if (action.disabled) return;
    close();
    action.onSelect?.();
    opts.onSelect?.(action.id, action);
  };

  render(
    renderSheetTemplate(opts, titleId, showCancel, cancelLabel, pickAction, dismiss),
    backdrop,
  );

  const sheetEl = backdrop.querySelector<HTMLElement>('.fh-sheet');
  if (sheetEl) listeners.add(standOnKeyboard(sheetEl, doc.defaultView));

  listeners.add(
    addDisposableListener(backdrop, 'click', (ev: MouseEvent) => {
      if (closeOnBackdrop && ev.target === backdrop) dismiss();
    }),
  );

  listeners.add(
    addDisposableListener(backdrop, 'keydown', (ev: KeyboardEvent) => {
      if (sheetEl) trapTabKey(sheetEl, ev, doc);
      if (ev.key === 'Escape' && !opts.overlays && !ev.isComposing && closeOnEscape) {
        ev.preventDefault();
        ev.stopPropagation();
        dismiss();
      }
    }),
  );

  if (opts.overlays) {
    listeners.add(
      opts.overlays.push({
        id: `fh-sheet-${seq}`,
        close: () => closeOnEscape && dismiss(),
        restoreFocus: prevFocus,
      }),
    );
  }

  focusSafely(sheetEl?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? sheetEl);

  return {
    el: backdrop,
    isOpen: () => !closed,
    close,
    dispose: close,
  };
}
