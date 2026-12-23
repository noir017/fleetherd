import { addDisposableListener, isEditableTarget } from '../../base/dom.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import { createMenu, type MenuAnchor, type MenuController, type MenuEntry } from '../../components/index.js';
import type { OverlayManager } from '../../services/overlays.js';
import { createTopicRowSheet, type TopicRowSheetController } from '../topics/row-sheet.js';

const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;
/** How long after the finger lifts from a long press a `click` for it may still arrive. */
const PRESS_ECHO_MS = 400;

export interface RowMenu {
  /** The bottom sheet's heading on a phone. */
  readonly title: string;
  readonly subtitle?: string;
  readonly entries: readonly MenuEntry[];
}

export interface RowMenusOptions {
  readonly container: HTMLElement;
  readonly rowSelector: string;
  /** The row's own "more" button. */
  readonly moreSelector: string;
  readonly phone: () => boolean;
  /** The menu of a row, or of the empty area (`null`). Null: none, and the browser's own shows. */
  readonly menuFor: (row: HTMLElement | null) => RowMenu | null;
  readonly className?: string;
  readonly overlays?: OverlayManager;
  readonly doc?: Document;
}

interface Press {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  timer: ReturnType<typeof setTimeout> | null;
}

function asElement(target: EventTarget | null): Element | null {
  return target && typeof (target as Element).closest === 'function' ? (target as Element) : null;
}

/**
 * The topic list's way to a row's menu, for the file window's rows: right click, the menu key, the
 * row's "more" button, and a long press; a bottom sheet on a phone, a menu anywhere else.
 */
export class RowMenus implements Disposable {
  private readonly _subs = new DisposableStore();
  private readonly _menu: MenuController;
  private readonly _sheet: TopicRowSheetController;
  private _press: Press | null = null;
  /** A long press opened a menu and the finger is still down. */
  private _held = false;
  private _quietUntil = 0;
  private _anchor: HTMLElement | null = null;

  constructor(private readonly o: RowMenusOptions) {
    const doc = o.doc ?? document;
    const c = o.container;
    this._menu = this._subs.add(
      createMenu({
        doc,
        win: doc.defaultView ?? undefined,
        overlays: o.overlays,
        className: o.className,
        onClose: () => {
          this._anchor = null;
        },
      }),
    );
    this._sheet = this._subs.add(createTopicRowSheet({ doc, overlays: o.overlays }));
    this._subs.add(addDisposableListener(c, 'contextmenu', (ev) => this._onContextMenu(ev)));
    // In the capture phase: a row acts on its own clicks and keys, and these are not the row's.
    this._subs.add(addDisposableListener(c, 'click', (ev) => this._onClick(ev), true));
    this._subs.add(addDisposableListener(c, 'keydown', (ev) => this._onKeydown(ev), true));
    this._subs.add(addDisposableListener(c, 'pointerdown', (ev) => this._onPointerDown(ev)));
    // Document-wide: by the time the finger lifts, the sheet is under it, and the click is aimed there.
    this._subs.add(addDisposableListener(doc, 'click', (ev) => this._dropEcho(ev), true));
    this._subs.add(addDisposableListener(doc, 'pointerdown', () => this._newPress(), true));
    this._subs.add(addDisposableListener(doc, 'pointermove', (ev) => this._onPointerMove(ev)));
    for (const type of ['pointerup', 'pointercancel'] as const) {
      this._subs.add(addDisposableListener(doc, type, () => this._lift()));
    }
  }

  dispose(): void {
    this._endPress();
    this._subs.dispose();
  }

  private _row(target: Element): HTMLElement | null {
    return target.closest<HTMLElement>(this.o.rowSelector);
  }

  private _open(row: HTMLElement | null, anchor: MenuAnchor): boolean {
    const model = this.o.menuFor(row);
    if (!model || model.entries.length === 0) return false;
    if (this.o.phone()) this._sheet.open({ title: model.title, subtitle: model.subtitle ?? '' }, model.entries);
    else this._menu.open(anchor, model.entries);
    return true;
  }

  private _onContextMenu(ev: MouseEvent): void {
    const el = asElement(ev.target);
    if (!el || isEditableTarget(el)) return;
    if (this._echo()) {
      ev.preventDefault();
      return;
    }
    const row = this._row(el);
    if (!this._open(row, anchorOf(ev, row))) return;
    ev.preventDefault();
    // Android sends this for a long press, sometimes before our own timer is due.
    if (this._press) this._held = true;
    this._endPress();
  }

  private _dropEcho(ev: MouseEvent): void {
    if (!this._echo()) return;
    this._quietUntil = 0;
    ev.preventDefault();
    ev.stopPropagation();
  }

  /** A click after another press is that press's own, however soon it comes. */
  private _newPress(): void {
    this._held = false;
    this._quietUntil = 0;
  }

  private _onClick(ev: MouseEvent): void {
    const more = asElement(ev.target)?.closest<HTMLElement>(this.o.moreSelector);
    if (!more) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (this._menu.isOpen() && this._anchor === more) {
      this._menu.close(true);
      return;
    }
    if (this._open(this._row(more), more)) this._anchor = more;
  }

  private _onKeydown(ev: KeyboardEvent): void {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    if (asElement(ev.target)?.closest(this.o.moreSelector)) ev.stopPropagation();
  }

  private _onPointerDown(ev: PointerEvent): void {
    this._endPress();
    const el = asElement(ev.target);
    if (!el || ev.button !== 0 || (ev.pointerType === 'mouse' && !this.o.phone())) return;
    if (isEditableTarget(el) || el.closest(this.o.moreSelector)) return;
    const press: Press = { pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY, timer: null };
    press.timer = setTimeout(() => {
      if (this._press !== press) return;
      this._press = null;
      if (this._open(this._row(el), { x: press.x, y: press.y })) this._held = true;
    }, LONG_PRESS_MS);
    this._press = press;
  }

  private _onPointerMove(ev: PointerEvent): void {
    const p = this._press;
    if (!p || ev.pointerId !== p.pointerId) return;
    if (Math.hypot(ev.clientX - p.x, ev.clientY - p.y) > LONG_PRESS_MOVE_PX) this._endPress();
  }

  private _echo(): boolean {
    return this._held || Date.now() < this._quietUntil;
  }

  private _lift(): void {
    this._endPress();
    if (this._held) this._quietUntil = Date.now() + PRESS_ECHO_MS;
    this._held = false;
  }

  private _endPress(): void {
    if (this._press?.timer) clearTimeout(this._press.timer);
    this._press = null;
  }
}

/** At the pointer; the menu key has none, and some browsers then give a point off the row. */
function anchorOf(ev: MouseEvent, row: HTMLElement | null): MenuAnchor {
  if (row) {
    const r = row.getBoundingClientRect();
    const on = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
    if (!on) return { x: r.left + 24, y: r.bottom };
  }
  return { x: ev.clientX, y: ev.clientY };
}
