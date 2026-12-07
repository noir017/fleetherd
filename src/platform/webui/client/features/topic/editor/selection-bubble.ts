import { addDisposableListener } from '../../../base/dom.js';
import { html, nothing, render } from '../../../base/html.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import type { MenuActionItem, MenuEntry } from '../../../components/index.js';
import { renderIcon } from '../../../components/shared.js';
import { extractSelectedMessageText } from '../transcript/index.js';

export interface SelectionBubbleOptions {
  readonly log: HTMLElement;
  readonly doc: Document;
  readonly win: Window;
  readonly ariaLabel: string;
  /** Entries for a settled selection inside `msgEl`; an empty list shows nothing. */
  readonly getEntries: (msgEl: HTMLElement, selectedText: string) => readonly MenuEntry[];
  readonly doneIcon?: string;
}

export interface SelectionBubbleController extends Disposable {
  readonly el: HTMLElement;
  isVisible(): boolean;
  hide(): void;
}

interface FoundSelection {
  readonly msgEl: HTMLElement;
  readonly text: string;
  readonly range: Range;
}

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

const SETTLE_MOUSE_MS = 120;
const SETTLE_TOUCH_MS = 350;
const DONE_FLASH_MS = 700;
// A tap on the bubble can clear a touch selection before its click arrives (Android Chrome).
const PRESS_GRACE_MS = 450;
const GAP = 8;
// Room for the native selection handles, which hang below the last line on a phone.
const HANDLE_ROOM = 30;
// Room for the phone's own copy/select-all callout, which sits above the selection.
const CALLOUT_ROOM = 52;
const EDGE = 6;

function isActionItem(entry: MenuEntry): entry is MenuActionItem {
  return entry.kind === undefined || entry.kind === 'item';
}

function rangeBoxes(range: Range, fallback: HTMLElement): readonly Box[] {
  const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : [];
  const boxes = rects.filter((r) => r.width > 0 || r.height > 0);
  if (boxes.length > 0) return boxes;
  const whole = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
  if (whole && (whole.width > 0 || whole.height > 0)) return [whole];
  return [fallback.getBoundingClientRect()];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(v, hi));
}

export function placeSelectionBubble(
  boxes: readonly Box[],
  size: { readonly width: number; readonly height: number },
  area: Box,
  viewport: { readonly width: number; readonly height: number },
  touch: boolean,
): { readonly left: number; readonly top: number } | null {
  const first = boxes[0];
  const last = boxes[boxes.length - 1];
  if (!first || !last) return null;
  const top0 = Math.max(area.top, 0);
  const bottom0 = Math.min(area.bottom, viewport.height);
  if (last.bottom < top0 || first.top > bottom0) return null;

  const above = first.top - size.height - GAP;
  const below = last.bottom + (touch ? HANDLE_ROOM : GAP);
  let top: number;
  if (touch) {
    top = below + size.height <= bottom0 - EDGE ? below : above - CALLOUT_ROOM;
  } else {
    top = above >= top0 + EDGE ? above : below;
  }
  top = clamp(top, top0 + EDGE, bottom0 - size.height - EDGE);

  const anchor = top > first.top ? last : first;
  const cx = (anchor.left + anchor.right) / 2;
  const left = clamp(cx - size.width / 2, EDGE, viewport.width - size.width - EDGE);
  return { left, top };
}

class SelectionBubble implements SelectionBubbleController {
  readonly el: HTMLElement;

  private readonly _listeners = new DisposableStore();
  private _handlers = new Map<string, MenuActionItem>();
  private _found: FoundSelection | null = null;
  private _mouseDown = false;
  private _pressing = false;
  private _touch: boolean | null = null;
  private _settleTimer: ReturnType<typeof setTimeout> | undefined;
  private _pressTimer: ReturnType<typeof setTimeout> | undefined;
  private _doneTimer: ReturnType<typeof setTimeout> | undefined;
  private _disposed = false;

  constructor(private readonly _opts: SelectionBubbleOptions) {
    const { doc } = _opts;
    this.el = doc.createElement('div');
    this.el.className = 'wb-sel-bubble';
    this.el.setAttribute('role', 'toolbar');
    this.el.setAttribute('aria-label', _opts.ariaLabel);
    this.el.hidden = true;
    doc.body.appendChild(this.el);
    this._wire();
  }

  isVisible(): boolean {
    return !this.el.hidden;
  }

  hide(): void {
    this._clearTimer('_settleTimer');
    this._clearTimer('_doneTimer');
    this._found = null;
    this.el.hidden = true;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.hide();
    this._clearTimer('_pressTimer');
    this._listeners.dispose();
    render(nothing, this.el);
    this.el.remove();
  }

  private _clearTimer(name: '_settleTimer' | '_pressTimer' | '_doneTimer'): void {
    const t = this[name];
    if (t !== undefined) clearTimeout(t);
    this[name] = undefined;
  }

  private _isTouch(): boolean {
    if (this._touch !== null) return this._touch;
    return Boolean(this._opts.win.matchMedia?.('(hover: none)').matches);
  }

  private _wire(): void {
    const { doc, win } = this._opts;
    const add = (d: Disposable): void => {
      this._listeners.add(d);
    };
    add(
      addDisposableListener(doc, 'selectionchange', () => {
        if (this._pressing || this._doneTimer !== undefined) return;
        // Hide while the selection moves, like the platform's own callout; show again once it settles.
        this._found = null;
        this.el.hidden = true;
        this._schedule();
      }),
    );
    add(
      addDisposableListener(
        doc,
        'pointerdown',
        (ev: PointerEvent) => {
          const target = ev.target instanceof Node ? ev.target : null;
          if (target && this.el.contains(target)) {
            this._press();
            return;
          }
          if (ev.pointerType) this._touch = ev.pointerType === 'touch';
          if (ev.pointerType !== 'touch' && ev.button === 0) {
            this._mouseDown = true;
            this.hide();
          }
        },
        true,
      ),
    );
    const onUp = (): void => {
      if (this._pressing) {
        this._clearTimer('_pressTimer');
        this._pressTimer = setTimeout(() => this._release(), PRESS_GRACE_MS);
      }
      if (!this._mouseDown) return;
      this._mouseDown = false;
      this._schedule();
    };
    add(addDisposableListener(doc, 'pointerup', onUp, true));
    add(addDisposableListener(doc, 'pointercancel', onUp, true));
    add(
      addDisposableListener(doc, 'keydown', (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && this.isVisible()) this.hide();
      }),
    );
    add(addDisposableListener(doc, 'scroll', () => this._reposition(), true));
    add(addDisposableListener(win, 'resize', () => this._reposition()));
    add(
      addDisposableListener(this.el, 'mousedown', (ev: MouseEvent) => {
        ev.preventDefault();
      }),
    );
    add(
      addDisposableListener(this.el, 'click', (ev: MouseEvent) => {
        const target = ev.target instanceof Element ? ev.target : null;
        const btn = target?.closest<HTMLButtonElement>('button[data-sel-id]');
        if (!btn || btn.disabled) return;
        this._run(btn);
      }),
    );
  }

  private _press(): void {
    this._pressing = true;
    this._clearTimer('_pressTimer');
    this._pressTimer = setTimeout(() => this._release(), PRESS_GRACE_MS * 2);
  }

  private _release(): void {
    this._clearTimer('_pressTimer');
    if (!this._pressing) return;
    this._pressing = false;
    if (this._doneTimer === undefined) this._schedule();
  }

  private _schedule(): void {
    this._clearTimer('_settleTimer');
    if (this._mouseDown) return;
    this._settleTimer = setTimeout(() => {
      this._settleTimer = undefined;
      this._update();
    }, this._isTouch() ? SETTLE_TOUCH_MS : SETTLE_MOUSE_MS);
  }

  private _readSelection(): FoundSelection | null {
    const { win, log } = this._opts;
    const sel = win.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const start = node.nodeType === 1 ? (node as Element) : node.parentElement;
    const msgEl = start?.closest<HTMLElement>('[data-k]');
    if (!msgEl || !log.contains(msgEl)) return null;
    const text = extractSelectedMessageText(msgEl, win);
    return text ? { msgEl, text, range } : null;
  }

  private _update(): void {
    if (this._disposed || this._mouseDown) return;
    const found = this._readSelection();
    const entries = found ? this._opts.getEntries(found.msgEl, found.text) : [];
    if (!found || !entries.some(isActionItem)) {
      this.hide();
      return;
    }
    this._found = found;
    this._render(entries);
    this.el.hidden = false;
    this._reposition();
  }

  private _render(entries: readonly MenuEntry[]): void {
    const parts = entries.map((entry) => {
      if (!isActionItem(entry)) {
        return entry.kind === 'separator' ? html`<span class="wb-sel-sep" aria-hidden="true"></span>` : nothing;
      }
      return html`<button
        type="button"
        class=${entry.danger ? 'wb-sel-btn is-danger' : 'wb-sel-btn'}
        data-sel-id=${entry.id}
        title=${entry.title ?? nothing}
        ?disabled=${Boolean(entry.disabled)}
      >${renderIcon(entry.icon, 'wb-sel-icon')}<span class="wb-sel-label">${entry.label}</span></button>`;
    });
    // Fresh DOM every time: _run swaps a button's icon by hand, which lit would otherwise reuse.
    render(nothing, this.el);
    render(html`${parts}`, this.el);
    this._handlers = new Map(entries.filter(isActionItem).map((e) => [e.id, e]));
  }

  private _run(btn: HTMLButtonElement): void {
    const id = btn.getAttribute('data-sel-id') ?? '';
    const entry = this._handlers.get(id);
    this._pressing = false;
    this._clearTimer('_pressTimer');
    if (!entry) return;
    entry.onSelect?.();
    const { doneIcon } = this._opts;
    const iconHost = btn.querySelector<HTMLElement>('.wb-sel-icon');
    btn.classList.add('is-done');
    if (doneIcon && iconHost) iconHost.innerHTML = doneIcon;
    this._clearTimer('_doneTimer');
    this._doneTimer = setTimeout(() => {
      this._doneTimer = undefined;
      if (this._readSelection()) this._opts.win.getSelection?.()?.removeAllRanges();
      this.hide();
    }, DONE_FLASH_MS);
  }

  private _reposition(): void {
    if (this.el.hidden || !this._found) return;
    const { log, win } = this._opts;
    const { msgEl, range } = this._found;
    if (!msgEl.isConnected) {
      this.hide();
      return;
    }
    const pos = placeSelectionBubble(
      rangeBoxes(range, msgEl),
      { width: this.el.offsetWidth, height: this.el.offsetHeight },
      log.getBoundingClientRect(),
      { width: win.innerWidth, height: win.innerHeight },
      this._isTouch(),
    );
    this.el.style.visibility = pos ? '' : 'hidden';
    if (!pos) return;
    this.el.style.left = `${Math.round(pos.left)}px`;
    this.el.style.top = `${Math.round(pos.top)}px`;
  }
}

export function createSelectionBubble(opts: SelectionBubbleOptions): SelectionBubbleController {
  return new SelectionBubble(opts);
}
