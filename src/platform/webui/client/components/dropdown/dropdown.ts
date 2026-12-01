import { icon } from '../../../icons.js';
import { type ListboxItem, type ListboxPopup, listboxPopup } from './popup.js';

/** `<fh-dropdown>`: what a `<select>` is to the page — `value`, `options`, `disabled`, input/change. */
export interface FhDropdownElement extends HTMLElement {
  value: string;
  disabled: boolean;
  readonly options: HTMLOptionElement[];
  readonly selectedIndex: number;
}

export const DROPDOWN_TAG = 'fh-dropdown';

const SHADOW =
  '<style>' +
  ':host{display:inline-flex;align-items:center;box-sizing:border-box;min-width:0;max-width:100%;line-height:normal;cursor:pointer;' +
  'user-select:none;-webkit-user-select:none;vertical-align:middle;-webkit-tap-highlight-color:transparent}' +
  ':host([disabled]){cursor:not-allowed;opacity:.5}' +
  '.box{display:flex;align-items:center;gap:6px;width:100%;min-width:0}' +
  '.label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
  '.chev{flex:none;display:inline-flex;opacity:.6;transition:transform .12s}' +
  '.chev svg{width:14px;height:14px}' +
  ':host([aria-expanded="true"]) .chev{transform:rotate(180deg)}' +
  'slot{display:none}' +
  '</style>' +
  `<span class="box" part="box"><span class="label" part="label"></span><span class="chev" part="chevron">${icon('chevronDown')}</span></span>` +
  '<slot></slot>';

const TYPEAHEAD_MS = 600;

export function isPrintableKey(ev: KeyboardEvent): boolean {
  return ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey;
}

/** Lit may set a property before the element is defined; that own property would hide the accessor. */
export function upgradeProperty(el: HTMLElement, prop: string): void {
  if (!Object.prototype.hasOwnProperty.call(el, prop)) return;
  const record = el as unknown as Record<string, unknown>;
  const value = record[prop];
  delete record[prop];
  record[prop] = value;
}

/** The window an element lives in: its events and observers must come from that realm. */
export function realmOf(el: Element): Window & typeof globalThis {
  return (el.ownerDocument.defaultView ?? globalThis) as Window & typeof globalThis;
}

function optionText(o: HTMLOptionElement): string {
  return o.label || (o.textContent ?? '').trim() || o.value;
}

/** Everything `<fh-dropdown>` does; the element class itself is a shell made per window. */
export class DropdownCore {
  private _value: string | null = null;
  private _observer: MutationObserver | null = null;
  private _typed = '';
  private _typedAt = 0;
  private readonly _label: HTMLElement;

  constructor(private readonly host: HTMLElement) {
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = SHADOW;
    this._label = root.querySelector<HTMLElement>('.label')!;
    host.addEventListener('click', () => this._toggle());
    host.addEventListener('keydown', (ev) => this._onKey(ev));
  }

  connected(): void {
    const host = this.host;
    upgradeProperty(host, 'value');
    upgradeProperty(host, 'disabled');
    if (!host.hasAttribute('role')) host.setAttribute('role', 'combobox');
    host.setAttribute('aria-haspopup', 'listbox');
    if (!host.hasAttribute('aria-expanded')) host.setAttribute('aria-expanded', 'false');
    this._observer ??= new (realmOf(host).MutationObserver)(() => this.sync());
    this._observer.observe(host, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['value', 'label', 'selected', 'disabled'],
    });
    this.sync();
  }

  disconnected(): void {
    this._observer?.disconnect();
    const popup = this._popup();
    if (popup.isOpenFor(this.host)) popup.close();
  }

  options(): HTMLOptionElement[] {
    return Array.from(this.host.querySelectorAll('option'));
  }

  value(): string {
    return this._current()?.value ?? '';
  }

  setValue(v: string | null | undefined): void {
    this._value = v == null ? null : String(v);
    this.sync();
  }

  selectedIndex(): number {
    const cur = this._current();
    return cur ? this.options().indexOf(cur) : -1;
  }

  sync(): void {
    const host = this.host;
    const cur = this._current();
    this._label.textContent = cur ? optionText(cur) : '';
    const off = this._disabled();
    host.tabIndex = off ? -1 : 0;
    host.setAttribute('aria-disabled', off ? 'true' : 'false');
    const popup = this._popup();
    if (!popup.isOpenFor(host)) return;
    if (off) popup.close();
    else this._open(popup.activeIndex());
  }

  private _disabled(): boolean {
    return this.host.hasAttribute('disabled');
  }

  /** Like a `<select>`: the option given by value, else the one marked selected, else the first usable. */
  private _current(): HTMLOptionElement | null {
    const opts = this.options();
    if (this._value !== null) return opts.find((o) => o.value === this._value) ?? null;
    return opts.find((o) => o.hasAttribute('selected')) ?? opts.find((o) => !o.disabled) ?? null;
  }

  private _items(): ListboxItem[] {
    return this.options().map((o) => ({
      value: o.value,
      label: optionText(o),
      title: o.title || undefined,
      disabled: o.disabled,
    }));
  }

  private _popup(): ListboxPopup {
    return listboxPopup(this.host.ownerDocument);
  }

  private _open(active?: number): void {
    this._popup().open({
      owner: this.host,
      items: this._items(),
      selected: this._current()?.value ?? null,
      active: active ?? this.selectedIndex(),
      onPick: (item) => this._pick(item.value),
    });
  }

  private _toggle(): void {
    if (this._disabled()) return;
    const popup = this._popup();
    if (popup.isOpenFor(this.host)) popup.close();
    else this._open();
  }

  private _pick(value: string): void {
    if (value === this.value()) return;
    this._value = value;
    this.sync();
    const W = realmOf(this.host);
    this.host.dispatchEvent(new W.Event('input', { bubbles: true, composed: true }));
    this.host.dispatchEvent(new W.Event('change', { bubbles: true }));
  }

  private _onKey(ev: KeyboardEvent): void {
    if (this._disabled() || ev.isComposing) return;
    const popup = this._popup();
    const handled = popup.isOpenFor(this.host) ? this._keyOpen(ev, popup) : this._keyClosed(ev, popup);
    if (handled) ev.preventDefault();
  }

  private _keyClosed(ev: KeyboardEvent, popup: ListboxPopup): boolean {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(ev.key)) {
      this._open();
      return true;
    }
    if (!isPrintableKey(ev)) return false;
    this._open();
    this._typeahead(ev.key, popup);
    return true;
  }

  private _keyOpen(ev: KeyboardEvent, popup: ListboxPopup): boolean {
    const typing = Date.now() - this._typedAt < TYPEAHEAD_MS;
    switch (ev.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        popup.move(ev.key === 'ArrowDown' ? 1 : -1);
        return true;
      case 'Home':
      case 'End':
        popup.moveTo(ev.key === 'Home' ? 'first' : 'last');
        return true;
      case 'Escape':
        // Stops here so a dialog around the field stays open: Escape shuts the list first.
        ev.stopPropagation();
        popup.close();
        return true;
      case 'Tab':
        popup.close();
        return false;
      case 'Enter':
        if (!popup.pickActive()) popup.close();
        return true;
      case ' ':
        if (typing) break;
        if (!popup.pickActive()) popup.close();
        return true;
    }
    if (!isPrintableKey(ev)) return false;
    this._typeahead(ev.key, popup);
    return true;
  }

  private _typeahead(ch: string, popup: ListboxPopup): void {
    const now = Date.now();
    this._typed = now - this._typedAt > TYPEAHEAD_MS ? ch : this._typed + ch;
    this._typedAt = now;
    const items = popup.items();
    const q = this._typed.toLowerCase();
    const first = q[0] ?? '';
    const repeat = q.split('').every((c) => c === first);
    const needle = repeat ? first : q;
    const start = popup.activeIndex();
    const from = repeat ? start + 1 : Math.max(start, 0);
    for (let i = 0; i < items.length; i++) {
      const idx = (from + i) % items.length;
      const item = items[idx];
      if (item && !item.disabled && item.label.toLowerCase().startsWith(needle)) {
        popup.setActive(idx);
        return;
      }
    }
  }
}

export function createDropdownClass(win: Window & typeof globalThis): CustomElementConstructor {
  return class FhDropdown extends win.HTMLElement implements FhDropdownElement {
    static readonly formAssociated = true;
    static get observedAttributes(): string[] {
      return ['disabled'];
    }

    readonly #core = new DropdownCore(this);

    connectedCallback(): void {
      this.#core.connected();
    }

    disconnectedCallback(): void {
      this.#core.disconnected();
    }

    attributeChangedCallback(): void {
      if (this.isConnected) this.#core.sync();
    }

    get options(): HTMLOptionElement[] {
      return this.#core.options();
    }

    get value(): string {
      return this.#core.value();
    }

    set value(v: string) {
      this.#core.setValue(v);
    }

    get selectedIndex(): number {
      return this.#core.selectedIndex();
    }

    get disabled(): boolean {
      return this.hasAttribute('disabled');
    }

    set disabled(on: boolean) {
      this.toggleAttribute('disabled', Boolean(on));
    }
  };
}
