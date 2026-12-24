import { addDisposableListener, isEditableTarget } from '../../base/dom.js';
import { LiftClick } from '../../base/lift-click.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import { createMenu, type MenuAnchor, type MenuController, type MenuEntry } from '../../components/index.js';
import type { OverlayManager } from '../../services/overlays.js';
import { createTopicRowSheet, type TopicRowSheetController } from '../topics/row-sheet.js';

const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

export interface RowMenu {
  /** The bottom sheet's heading on a phone. */
  readonly title: string;
  readonly subtitle?: string;
  readonly entries: readonly MenuEntry[];
}

export interface RowMenusOptions {
  readonly container: HTMLElement;
  readonly rowSelector: string;
  /** The row's own "more" button; without one, rows have none. */
  readonly moreSelector?: string;
  readonly phone: () => boolean;
  /** The menu of a row, or of the empty area (`null`). Null: none, and the browser's own shows. */
  readonly menuFor: (row: HTMLElement | null) => RowMenu | null;
  /** Given, only a finger opens these menus: whether this `contextmenu` came from one. */
  readonly fromTouch?: (ev: MouseEvent) => boolean;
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
 * The topic list's way to a row's menu, for the file window's rows and the links in a transcript:
 * right click, the menu key, the row's "more" button, and a long press; a bottom sheet on a phone, a
 * menu anywhere else.
 */
export class RowMenus implements Disposable {
  private readonly _subs = new DisposableStore();
  private readonly _menu: MenuController;
  private readonly _sheet: TopicRowSheetController;
  private readonly _lift: LiftClick;
  private _press: Press | null = null;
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
    this._lift = this._subs.add(new LiftClick(doc));
    this._subs.add(addDisposableListener(c, 'contextmenu', (ev) => this._onContextMenu(ev)));
    // In the capture phase: a row acts on its own clicks and keys, and these are not the row's.
    this._subs.add(addDisposableListener(c, 'click', (ev) => this._onClick(ev), true));
    this._subs.add(addDisposableListener(c, 'keydown', (ev) => this._onKeydown(ev), true));
    this._subs.add(addDisposableListener(c, 'pointerdown', (ev) => this._onPointerDown(ev)));
    this._subs.add(addDisposableListener(doc, 'pointermove', (ev) => this._onPointerMove(ev)));
    for (const type of ['pointerup', 'pointercancel'] as const) {
      this._subs.add(addDisposableListener(doc, type, () => this._endPress()));
    }
  }

  dispose(): void {
    this._endPress();
    this._subs.dispose();
  }

  private _row(target: Element): HTMLElement | null {
    return target.closest<HTMLElement>(this.o.rowSelector);
  }

  private _more(target: EventTarget | null): HTMLElement | null {
    const sel = this.o.moreSelector;
    return sel ? (asElement(target)?.closest<HTMLElement>(sel) ?? null) : null;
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
    if (this._lift.pending) {
      ev.preventDefault();
      return;
    }
    if (this.o.fromTouch && !this.o.fromTouch(ev)) return;
    const row = this._row(el);
    if (!this._open(row, anchorOf(ev, row))) return;
    ev.preventDefault();
    // Android sends this for a long press, sometimes before our own timer is due.
    if (this._press) this._lift.arm();
    this._endPress();
  }

  private _onClick(ev: MouseEvent): void {
    const more = this._more(ev.target);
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
    if (this._more(ev.target)) ev.stopPropagation();
  }

  private _onPointerDown(ev: PointerEvent): void {
    this._endPress();
    const el = asElement(ev.target);
    if (!el || ev.button !== 0 || (ev.pointerType === 'mouse' && (this.o.fromTouch || !this.o.phone()))) return;
    if (isEditableTarget(el) || this._more(el)) return;
    const press: Press = { pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY, timer: null };
    press.timer = setTimeout(() => {
      if (this._press !== press) return;
      this._press = null;
      // A list repainted under the finger has a new row there: the one pressed is in no document.
      const now = el.isConnected ? el : asElement(el.ownerDocument.elementFromPoint(press.x, press.y));
      if (!now || !this.o.container.contains(now)) return;
      if (this._open(this._row(now), { x: press.x, y: press.y })) this._lift.arm();
    }, LONG_PRESS_MS);
    this._press = press;
  }

  private _onPointerMove(ev: PointerEvent): void {
    const p = this._press;
    if (!p || ev.pointerId !== p.pointerId) return;
    if (Math.hypot(ev.clientX - p.x, ev.clientY - p.y) > LONG_PRESS_MOVE_PX) this._endPress();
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
