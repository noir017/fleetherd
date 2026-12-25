import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { focusSafely } from '../base/dom.js';
import { html, nothing, type TemplateResult } from '../base/html.js';

export type IconInput = string | TemplateResult;

/** The page's icons as markup, by name, for a component that builds its own as a string. */
export interface IconSet {
  readonly icon: Readonly<Record<string, string>>;
}

export function renderIcon(
  icon: IconInput | null | undefined,
  cls = 'fh-icon',
): TemplateResult | typeof nothing {
  if (!icon) return nothing;
  if (typeof icon === 'string') {
    return html`<span class=${cls} aria-hidden="true">${unsafeHTML(icon)}</span>`;
  }
  return html`<span class=${cls} aria-hidden="true">${icon}</span>`;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hidden && el.getAttribute('aria-hidden') !== 'true',
  );
}

/** Tab goes round inside a modal, never out into the page behind it. */
export function trapTabKey(modal: HTMLElement, ev: KeyboardEvent, doc: Document): void {
  if (ev.key !== 'Tab') return;
  const focusables = getFocusableElements(modal);
  if (focusables.length === 0) {
    ev.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = doc.activeElement as HTMLElement | null;
  if (ev.shiftKey) {
    if (!active || active === first || !modal.contains(active)) {
      ev.preventDefault();
      focusSafely(last);
    }
  } else if (!active || active === last || !modal.contains(active)) {
    ev.preventDefault();
    focusSafely(first);
  }
}

export function asElement(target: EventTarget | null): Element | null {
  return target && typeof (target as Element).closest === 'function' ? (target as Element) : null;
}

export function asNode(target: EventTarget | null): Node | null {
  return target && typeof (target as Node).nodeType === 'number' ? (target as Node) : null;
}

export function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
