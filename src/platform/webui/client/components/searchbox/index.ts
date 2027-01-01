import { icon } from '../../../icons.js';
import { onLocaleChange, t as tr } from '../../i18n/index.js';

export const SEARCH_TAG = 'fh-search';

/**
 * `<fh-search>` is every search box on the page. It wraps a plain `<input>` with a placeholder, and
 * adds the magnifier before it and the clear button after it; what else the search needs (a filter
 * button) is written after the input. Clearing is an `input` event like any typed one.
 */
function createSearchClass(win: Window & typeof globalThis): CustomElementConstructor {
  return class FhSearch extends win.HTMLElement {
    #clear: HTMLButtonElement | null = null;
    #unsubscribe: (() => void) | null = null;

    connectedCallback(): void {
      this.#build();
      this.#label();
      this.#unsubscribe ??= onLocaleChange(() => this.#label());
    }

    disconnectedCallback(): void {
      this.#unsubscribe?.();
      this.#unsubscribe = null;
    }

    #build(): void {
      const input = this.querySelector('input');
      if (!input || this.#clear) return;
      const doc = this.ownerDocument;
      if (!this.querySelector('.fh-search-icon')) {
        const glyph = doc.createElement('span');
        glyph.className = 'fh-search-icon';
        glyph.setAttribute('aria-hidden', 'true');
        glyph.innerHTML = icon('search');
        this.prepend(glyph);
      }
      const clear = doc.createElement('button');
      clear.type = 'button';
      clear.className = 'fh-search-clear';
      clear.innerHTML = icon('cross');
      clear.addEventListener('click', () => {
        input.value = '';
        input.dispatchEvent(new win.Event('input', { bubbles: true }));
        input.focus();
      });
      input.after(clear);
      this.#clear = clear;
    }

    #label(): void {
      if (!this.#clear) return;
      this.#clear.title = tr('common.clearSearch');
      this.#clear.setAttribute('aria-label', tr('common.clearSearch'));
    }
  };
}

/** Registers the element in a window, as `defineDropdownElements` does its own. */
export function defineSearchElement(win: Window & typeof globalThis): void {
  const registry = win.customElements;
  if (registry && !registry.get(SEARCH_TAG)) registry.define(SEARCH_TAG, createSearchClass(win));
}

if (typeof window !== 'undefined') defineSearchElement(window);
