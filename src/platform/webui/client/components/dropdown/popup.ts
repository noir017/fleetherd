import { icon } from '../../../icons.js';
import { addDisposableListener } from '../../base/dom.js';
import { DisposableStore } from '../../base/lifecycle.js';
import { asNode } from '../shared.js';

export interface ListboxItem {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
  readonly title?: string;
  readonly disabled?: boolean;
}

export interface ListboxOpenOptions {
  /** Keeps focus while the list is open and carries aria-expanded / aria-activedescendant. */
  readonly owner: HTMLElement;
  /** The box the list is placed against; the owner when omitted. */
  readonly anchor?: HTMLElement;
  readonly items: readonly ListboxItem[];
  readonly selected?: string | null;
  readonly active?: number;
  readonly onPick: (item: ListboxItem) => void;
  readonly onClose?: () => void;
}

export interface ListboxPlacement {
  readonly left: number;
  readonly top: number;
  readonly maxHeight: number;
}

const GAP = 4;
const MARGIN = 8;
const MAX_HEIGHT = 320;
const MIN_WIDTH = 140;

/** Below the anchor unless the list fits better above it; the height is capped to the side chosen. */
export function placeListbox(
  anchor: { readonly left: number; readonly top: number; readonly bottom: number },
  size: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): ListboxPlacement {
  const below = viewport.height - anchor.bottom - GAP - MARGIN;
  const above = anchor.top - GAP - MARGIN;
  const natural = Math.min(size.height, MAX_HEIGHT);
  const down = natural <= below || below >= above;
  const maxHeight = Math.max(0, Math.min(MAX_HEIGHT, down ? below : above));
  const height = Math.min(natural, maxHeight);
  const maxLeft = Math.max(MARGIN, viewport.width - MARGIN - size.width);
  return {
    left: Math.max(MARGIN, Math.min(anchor.left, maxLeft)),
    top: down ? anchor.bottom + GAP : anchor.top - GAP - height,
    maxHeight,
  };
}

/**
 * The floating list behind every `<fh-dropdown>` and `<fh-combobox>`: one per document, drawn in
 * the context menu's look. It never takes focus — the owner keeps it and points at the active row
 * with aria-activedescendant, which is what lets a combobox keep typing while the list is open.
 */
export class ListboxPopup {
  readonly el: HTMLElement;
  private readonly _doc: Document;
  private readonly _open = new DisposableStore();
  private _opts: ListboxOpenOptions | null = null;
  private _items: readonly ListboxItem[] = [];
  private _active = -1;

  constructor(doc: Document) {
    this._doc = doc;
    const el = doc.createElement('div');
    el.className = 'fh-menu fh-dd-pop';
    el.id = 'fh-dd-pop';
    el.setAttribute('role', 'listbox');
    el.hidden = true;
    // Rows are not focusable, but a press would still move focus to <body>; the owner must keep it.
    el.addEventListener('mousedown', (ev) => ev.preventDefault());
    el.addEventListener('click', (ev) => {
      const idx = this._indexOf(ev.target);
      if (idx >= 0) this._pick(idx);
    });
    el.addEventListener('pointermove', (ev) => {
      const idx = this._indexOf(ev.target);
      if (idx >= 0 && idx !== this._active && !this._items[idx]?.disabled) this._setActive(idx, false);
    });
    this.el = el;
  }

  isOpenFor(owner: HTMLElement): boolean {
    return this._opts !== null && this._opts.owner === owner;
  }

  open(opts: ListboxOpenOptions): void {
    if (this._opts && this._opts.owner !== opts.owner) this.close();
    const reopening = this._opts !== null;
    this._opts = opts;
    if (!this.el.isConnected) this._doc.body.appendChild(this.el);
    if (!reopening) this._listen(opts.owner);
    opts.owner.setAttribute('aria-expanded', 'true');
    opts.owner.setAttribute('aria-controls', this.el.id);
    this._render(opts.items, opts.active ?? -1);
  }

  /** New rows for the owner already open (a combobox filtering as it is typed in). */
  update(items: readonly ListboxItem[], active = -1): void {
    if (this._opts) this._render(items, active);
  }

  close(): void {
    const opts = this._opts;
    if (!opts) return;
    this._opts = null;
    this._open.clear();
    this.el.hidden = true;
    this.el.replaceChildren();
    this._items = [];
    this._active = -1;
    opts.owner.setAttribute('aria-expanded', 'false');
    opts.owner.removeAttribute('aria-activedescendant');
    opts.onClose?.();
  }

  items(): readonly ListboxItem[] {
    return this._items;
  }

  activeIndex(): number {
    return this._active;
  }

  move(step: 1 | -1): void {
    const n = this._items.length;
    if (n === 0) return;
    let idx = this._active;
    for (let i = 0; i < n; i++) {
      idx = idx < 0 ? (step > 0 ? 0 : n - 1) : (idx + step + n) % n;
      if (!this._items[idx]?.disabled) {
        this._setActive(idx, true);
        return;
      }
    }
  }

  moveTo(edge: 'first' | 'last'): void {
    this._active = -1;
    this.move(edge === 'first' ? 1 : -1);
  }

  setActive(idx: number): void {
    if (idx >= 0 && idx < this._items.length && !this._items[idx]?.disabled) this._setActive(idx, true);
  }

  /** Picks the active row; false when none is active, so the key can do its own job instead. */
  pickActive(): boolean {
    if (this._active < 0) return false;
    this._pick(this._active);
    return true;
  }

  reposition(): void {
    const opts = this._opts;
    if (!opts) return;
    const anchor = opts.anchor ?? opts.owner;
    if (!anchor.isConnected) {
      this.close();
      return;
    }
    const win = this._doc.defaultView;
    const rect = anchor.getBoundingClientRect();
    const style = this.el.style;
    style.minWidth = `${Math.max(rect.width, MIN_WIDTH)}px`;
    style.maxHeight = '';
    const vv = win?.visualViewport;
    const innerH = win?.innerHeight ?? 0;
    const viewport = {
      width: win?.innerWidth ?? 0,
      height: vv ? Math.min(innerH, vv.offsetTop + vv.height) : innerH,
    };
    const pos = placeListbox(rect, { width: this.el.offsetWidth, height: this.el.scrollHeight }, viewport);
    style.left = `${pos.left}px`;
    style.top = `${pos.top}px`;
    style.maxHeight = `${pos.maxHeight}px`;
  }

  dispose(): void {
    this.close();
    this.el.remove();
  }

  private _listen(owner: HTMLElement): void {
    const doc = this._doc;
    const win = doc.defaultView;
    this._open.add(
      addDisposableListener(
        doc,
        'pointerdown',
        (ev: PointerEvent) => {
          const target = asNode(ev.target);
          const anchor = this._opts?.anchor;
          if (target && (this.el.contains(target) || owner.contains(target) || anchor?.contains(target))) return;
          this.close();
        },
        true,
      ),
    );
    // A null relatedTarget is iOS reporting the tap on a row before its click; a click outside is
    // left to pointerdown above.
    this._open.add(
      addDisposableListener(owner, 'focusout', (ev: FocusEvent) => {
        const to = asNode(ev.relatedTarget);
        if (to && !this.el.contains(to) && !owner.contains(to)) this.close();
      }),
    );
    this._open.add(
      addDisposableListener(
        doc,
        'scroll',
        (ev: Event) => {
          if (ev.target !== this.el) this.reposition();
        },
        true,
      ),
    );
    if (win) this._open.add(addDisposableListener(win, 'resize', () => this.reposition()));
    if (win?.visualViewport) {
      this._open.add(addDisposableListener(win.visualViewport, 'resize', () => this.reposition()));
    }
  }

  private _render(items: readonly ListboxItem[], active: number): void {
    const opts = this._opts;
    if (!opts) return;
    this._items = items;
    this._active = -1;
    const doc = this._doc;
    const rows = items.map((item, i) => {
      const row = doc.createElement('div');
      row.className = 'fh-menu-item fh-dd-opt';
      row.id = `${this.el.id}-${i}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      row.dataset.index = String(i);
      row.dataset.value = item.value;
      if (item.title) row.title = item.title;
      if (item.disabled) row.setAttribute('aria-disabled', 'true');
      const label = doc.createElement('span');
      label.className = 'fh-menu-label';
      label.textContent = item.label;
      row.appendChild(label);
      if (item.detail) {
        const detail = doc.createElement('span');
        detail.className = 'fh-dd-detail';
        detail.textContent = item.detail;
        row.appendChild(detail);
      }
      if (opts.selected != null && item.value === opts.selected) {
        row.classList.add('is-checked');
        const check = doc.createElement('span');
        check.className = 'fh-menu-check';
        check.setAttribute('aria-hidden', 'true');
        check.innerHTML = icon('check');
        row.appendChild(check);
      }
      return row;
    });
    this.el.replaceChildren(...rows);
    this.el.hidden = items.length === 0;
    this.el.scrollTop = 0;
    this.reposition();
    if (active >= 0 && active < items.length && !items[active]?.disabled) this._setActive(active, true);
    else opts.owner.removeAttribute('aria-activedescendant');
  }

  private _setActive(idx: number, scroll: boolean): void {
    const prev = this.el.children[this._active];
    if (prev) {
      prev.classList.remove('is-active');
      prev.setAttribute('aria-selected', 'false');
    }
    this._active = idx;
    const row = this.el.children[idx] as HTMLElement | undefined;
    if (!row) return;
    row.classList.add('is-active');
    row.setAttribute('aria-selected', 'true');
    this._opts?.owner.setAttribute('aria-activedescendant', row.id);
    if (scroll) this._scrollTo(row);
  }

  private _scrollTo(row: HTMLElement): void {
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < this.el.scrollTop) this.el.scrollTop = top;
    else if (bottom > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = bottom - this.el.clientHeight;
  }

  private _indexOf(target: EventTarget | null): number {
    const node = asNode(target);
    const el = node && node.nodeType === 1 ? (node as Element) : node?.parentElement;
    const row = el?.closest<HTMLElement>('.fh-dd-opt');
    if (!row || !this.el.contains(row)) return -1;
    return Number(row.dataset.index ?? -1);
  }

  private _pick(idx: number): void {
    const opts = this._opts;
    const item = this._items[idx];
    if (!opts || !item || item.disabled) return;
    this.close();
    opts.onPick(item);
  }
}

const POPUPS = new WeakMap<Document, ListboxPopup>();

export function listboxPopup(doc: Document): ListboxPopup {
  let popup = POPUPS.get(doc);
  if (!popup) {
    popup = new ListboxPopup(doc);
    POPUPS.set(doc, popup);
  }
  return popup;
}
