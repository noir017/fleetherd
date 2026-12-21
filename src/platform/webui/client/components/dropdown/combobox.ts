import { icon } from '../../../icons.js';
import { realmOf } from './dropdown.js';
import { type ListboxItem, type ListboxPopup, listboxPopup } from './popup.js';

export const COMBOBOX_TAG = 'fh-combobox';

/** `<fh-combobox>`: its input is the field; `open()` shows every suggestion, as its toggle does. */
export interface FhComboboxElement extends HTMLElement {
  open(): void;
}

const SHADOW =
  '<style>' +
  ':host{display:block;position:relative;min-width:0}' +
  '.toggle{position:absolute;top:0;bottom:0;right:1px;display:flex;align-items:center;justify-content:center;' +
  'width:24px;color:var(--fh-fg-dim,currentColor);cursor:pointer;-webkit-tap-highlight-color:transparent}' +
  '.toggle svg{width:14px;height:14px;opacity:.75;transition:transform .12s}' +
  ':host([data-open]) .toggle svg{transform:rotate(180deg)}' +
  ':host([data-empty]) .toggle{display:none}' +
  ':host([data-disabled]) .toggle{cursor:not-allowed;opacity:.4}' +
  '</style>' +
  `<slot></slot><span class="toggle" part="toggle" aria-hidden="true">${icon('chevronDown')}</span>`;

const TOGGLE_ROOM = '26px';

/** The rows a typed text shows: every option when it is empty, else those containing it, prefixes first. */
export function filterSuggestions(items: readonly ListboxItem[], text: string | null): ListboxItem[] {
  const q = (text ?? '').trim().toLowerCase();
  if (!q) return [...items];
  const starts: ListboxItem[] = [];
  const contains: ListboxItem[] = [];
  for (const item of items) {
    const value = item.value.toLowerCase();
    if (value.startsWith(q)) starts.push(item);
    else if (value.includes(q) || (item.detail ?? '').toLowerCase().includes(q)) contains.push(item);
  }
  return [...starts, ...contains];
}

/**
 * `<fh-combobox>` wraps a text `<input>` and a `<datalist>` that holds its suggestions — the markup
 * an `<input list>` would take, minus the `list` attribute that would summon the browser's own popup.
 * The field stays a plain input: whatever is typed is its value, a picked row only fills it in.
 */
export class ComboboxCore {
  private _observer: MutationObserver | null = null;
  private _picking = false;
  private readonly _toggleEl: HTMLElement;

  constructor(private readonly host: HTMLElement) {
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = SHADOW;
    this._toggleEl = root.querySelector<HTMLElement>('.toggle')!;
    this._toggleEl.addEventListener('mousedown', (ev) => ev.preventDefault());
    // Capture: Enter on an active row must pick it before the field's own Enter handler submits.
    host.addEventListener('keydown', (ev) => this._onKey(ev), true);
    host.addEventListener('input', (ev) => this._onInput(ev));
    host.addEventListener('click', (ev) => this._onClick(ev));
  }

  connected(): void {
    this._observer ??= new (realmOf(this.host).MutationObserver)(() => this._sync());
    this._observer.observe(this.host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'readonly', 'value', 'label'],
    });
    this._sync();
  }

  disconnected(): void {
    this._observer?.disconnect();
    const input = this._input();
    if (input && this._popup().isOpenFor(input)) this._popup().close();
  }

  /** For suggestions that arrive while the field is in use: nothing happens on a field that cannot take them. */
  open(): void {
    const input = this._input();
    if (this._usable(input) && this._options().length > 0) this._openAll(input);
  }

  private _input(): HTMLInputElement | null {
    return this.host.querySelector('input');
  }

  private _popup(): ListboxPopup {
    return listboxPopup(this.host.ownerDocument);
  }

  private _options(): ListboxItem[] {
    const list = this.host.querySelector('datalist');
    if (!list) return [];
    return Array.from(list.querySelectorAll('option')).map((o) => {
      const text = (o.getAttribute('label') ?? o.textContent ?? '').trim();
      return {
        value: o.value,
        label: o.value,
        detail: text && text !== o.value ? text : undefined,
        disabled: o.disabled,
      };
    });
  }

  private _usable(input: HTMLInputElement | null): input is HTMLInputElement {
    return input !== null && !input.disabled && !input.readOnly;
  }

  private _sync(): void {
    const input = this._input();
    const empty = this._options().length === 0;
    this.host.toggleAttribute('data-empty', empty);
    this.host.toggleAttribute('data-disabled', !this._usable(input));
    if (!input) return;
    input.style.paddingInlineEnd = empty ? '' : TOGGLE_ROOM;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('autocomplete', 'off');
    if (!input.hasAttribute('aria-expanded')) input.setAttribute('aria-expanded', 'false');
    const popup = this._popup();
    if (popup.isOpenFor(input) && (empty || !this._usable(input))) popup.close();
  }

  /** Every option on an explicit open, unless the field holds text that is not one of them. */
  private _openAll(input: HTMLInputElement): void {
    const all = this._options();
    const exact = all.some((it) => it.value === input.value);
    this._show(input, exact ? null : input.value, true);
  }

  private _show(input: HTMLInputElement, filter: string | null, explicit: boolean): void {
    const popup = this._popup();
    const items = filterSuggestions(this._options(), filter);
    if (items.length === 0) {
      if (popup.isOpenFor(input)) popup.close();
      return;
    }
    popup.open({
      owner: input,
      items,
      selected: input.value || null,
      active: explicit ? items.findIndex((it) => it.value === input.value) : -1,
      onPick: (item) => this._pick(input, item.value),
      onClose: () => this.host.removeAttribute('data-open'),
    });
    this.host.setAttribute('data-open', '');
  }

  private _pick(input: HTMLInputElement, value: string): void {
    if (input.value !== value) {
      input.value = value;
      this._picking = true;
      const W = realmOf(input);
      try {
        input.dispatchEvent(new W.Event('input', { bubbles: true }));
        input.dispatchEvent(new W.Event('change', { bubbles: true }));
      } finally {
        this._picking = false;
      }
    }
    try {
      input.setSelectionRange(value.length, value.length);
    } catch {
      // Not every input type has a caret.
    }
  }

  private _onInput(ev: Event): void {
    const input = this._input();
    if (this._picking || ev.target !== input || !this._usable(input)) return;
    this._show(input, input.value, false);
  }

  private _onClick(ev: MouseEvent): void {
    const input = this._input();
    if (!this._usable(input)) return;
    const popup = this._popup();
    if (ev.composedPath().includes(this._toggleEl)) {
      if (popup.isOpenFor(input)) popup.close();
      else this._openAll(input);
      input.focus();
      return;
    }
    if (ev.target === input && !popup.isOpenFor(input)) this._openAll(input);
  }

  private _arrow(input: HTMLInputElement, popup: ListboxPopup, open: boolean, step: 1 | -1): void {
    if (open) {
      popup.move(step);
      return;
    }
    this._openAll(input);
    if (popup.activeIndex() < 0 && step > 0) popup.move(1);
  }

  private _onKey(ev: KeyboardEvent): void {
    const input = this._input();
    if (ev.isComposing || ev.keyCode === 229 || ev.target !== input || !this._usable(input)) return;
    const popup = this._popup();
    const open = popup.isOpenFor(input);
    switch (ev.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        ev.preventDefault();
        this._arrow(input, popup, open, ev.key === 'ArrowDown' ? 1 : -1);
        return;
      case 'Enter':
        if (open && popup.pickActive()) {
          ev.preventDefault();
          ev.stopPropagation();
        } else if (open) popup.close();
        return;
      case 'Escape':
        if (!open) return;
        ev.preventDefault();
        ev.stopPropagation();
        popup.close();
        return;
      case 'Tab':
        if (open) popup.close();
        return;
    }
  }
}

export function createComboboxClass(win: Window & typeof globalThis): CustomElementConstructor {
  return class FhCombobox extends win.HTMLElement implements FhComboboxElement {
    readonly #core = new ComboboxCore(this);

    open(): void {
      this.#core.open();
    }

    connectedCallback(): void {
      this.#core.connected();
    }

    disconnectedCallback(): void {
      this.#core.disconnected();
    }
  };
}
