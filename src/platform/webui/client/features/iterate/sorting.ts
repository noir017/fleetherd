import { addDisposableListener } from '../../base/dom.js';
import { DisposableStore } from '../../base/lifecycle.js';

interface Numbered {
  readonly n: number;
}

/** Put right before another, `null` for the end. */
export interface Move {
  readonly item: number;
  readonly before: number | null;
}

/** `list` with that done to it; as it was when one of the two is not in it. */
export function moved<T extends Numbered>(list: readonly T[], { item, before }: Move): readonly T[] {
  const one = list.find((e) => e.n === item);
  const rest = list.filter((e) => e !== one);
  const at = before === null ? rest.length : rest.findIndex((e) => e.n === before);
  return one && at >= 0 ? [...rest.slice(0, at), one, ...rest.slice(at)] : list;
}

/** One place up or down; undefined where there is none. */
export function step(list: readonly Numbered[], item: number, by: -1 | 1): Move | undefined {
  const at = list.findIndex((e) => e.n === item);
  if (at < 0 || !list[at + by]) return undefined;
  return { item, before: list[by < 0 ? at - 1 : at + 2]?.n ?? null };
}

/** The first row whose middle is below `y`, less the one that is dragged. */
export function dropBefore(rows: ReadonlyArray<{ readonly n: number; readonly top: number; readonly height: number }>, item: number, y: number): number | null {
  return rows.find((r) => r.n !== item && y < r.top + r.height / 2)?.n ?? null;
}

const EDGE = 48;
const SCROLL_STEP = 10;
const SCROLL_MS = 24;

export interface DragDeps<T> {
  readonly doc: Document;
  /** What scrolls, and the rows in it. */
  readonly body: () => HTMLElement | null;
  readonly rows: () => ReadonlyArray<{ readonly n: number; readonly el: Element }>;
  readonly changed: () => void;
  readonly drop: (move: Move) => void;
  /** The list as it stands. */
  readonly list: () => readonly T[];
}

/**
 * Dragging a row to another place by its grip. The list stands still for as long as that takes, whatever
 * is news of it meanwhile, and nothing in the page is moved before the row is let go.
 */
export class RowDrag<T extends Numbered> {
  private _held: { readonly item: number; readonly list: readonly T[]; before: number | null; off: boolean } | null = null;
  private _subs = new DisposableStore();
  private _x = 0;
  private _y = 0;
  /** Where it was taken hold of. */
  private _from = 0;

  constructor(private readonly _deps: DragDeps<T>) {}

  /** The list as it was when a row was taken hold of; undefined while none is. */
  get list(): readonly T[] | undefined {
    return this._held?.list;
  }

  get item(): number | undefined {
    return this._held?.item;
  }

  /** Where the row would go now; undefined while that is where it is, and off the page, where letting go gives up. */
  get target(): Move | undefined {
    if (!this._held || this._held.off) return undefined;
    const { item, list, before } = this._held;
    const next = list[list.findIndex((e) => e.n === item) + 1]?.n ?? null;
    return before === next ? undefined : { item, before };
  }

  start(ev: PointerEvent, item: number): void {
    if (ev.button !== 0 || this._held) return;
    const { doc } = this._deps;
    const list = this._deps.list();
    this._held = { item, list, before: list[list.findIndex((e) => e.n === item) + 1]?.n ?? null, off: false };
    this._x = ev.clientX;
    this._y = this._from = ev.clientY;
    const mine = (run: (e: PointerEvent) => void) => (e: PointerEvent): void => {
      if (e.pointerId === ev.pointerId) run(e);
    };
    this._subs.add(
      addDisposableListener(doc, 'pointermove', mine((e) => this._aim(e))),
    );
    this._subs.add(
      addDisposableListener(doc, 'pointerup', mine((e) => {
        this._aim(e);
        const move = this.target;
        this.cancel();
        if (move) this._deps.drop(move);
      })),
    );
    this._subs.add(addDisposableListener(doc, 'pointercancel', mine(() => this.cancel())));
    this._subs.add(
      addDisposableListener(
        doc,
        'keydown',
        (e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          this.cancel();
        },
        true,
      ),
    );
    const timer = setInterval(() => this._scroll(), SCROLL_MS);
    this._subs.add({ dispose: () => clearInterval(timer) });
    this._deps.changed();
  }

  cancel(): void {
    if (!this._held) return;
    this._held = null;
    this._subs.dispose();
    this._subs = new DisposableStore();
    this._deps.changed();
  }

  private _aim({ clientX: x, clientY: y }: Pick<PointerEvent, 'clientX' | 'clientY'>): void {
    if (!this._held) return;
    this._x = x;
    this._y = y;
    const page = this._deps.body()?.getBoundingClientRect();
    const off = !page || x < page.left || x > page.right || y < page.top || y > page.bottom;
    const rows = this._deps.rows().map(({ n, el }) => {
      const { top, height } = el.getBoundingClientRect();
      return { n, top, height };
    });
    const before = dropBefore(rows, this._held.item, y);
    if (before === this._held.before && off === this._held.off) return;
    Object.assign(this._held, { before, off });
    this._deps.changed();
  }

  /** Taken to an end of what is on screen, the list comes along. One that was there already has to be moved on first. */
  private _scroll(): void {
    const body = this._deps.body();
    if (!body) return;
    const { top, bottom } = body.getBoundingClientRect();
    const by = this._y < Math.min(top + EDGE, this._from) ? -SCROLL_STEP : this._y > Math.max(bottom - EDGE, this._from) ? SCROLL_STEP : 0;
    if (!by) return;
    body.scrollTop += by;
    this._aim({ clientX: this._x, clientY: this._y });
  }
}
