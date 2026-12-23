import { addDisposableListener } from './dom.js';
import { type Disposable, DisposableStore } from './lifecycle.js';

/** How long after the finger lifts the click for it may still arrive. */
const LIFT_CLICK_MS = 400;

/**
 * Drops the click a browser makes of the finger lifting from a long press. By then what the press
 * opened is under the finger, and the click is aimed there, not at the row that was pressed: so it
 * is caught document-wide, and only until the next press.
 */
export class LiftClick implements Disposable {
  private readonly _subs = new DisposableStore();
  private _held = false;
  private _until = 0;

  constructor(doc: Document) {
    this._subs.add(addDisposableListener(doc, 'pointerdown', () => this._clear(), true));
    for (const type of ['pointerup', 'pointercancel'] as const) {
      this._subs.add(addDisposableListener(doc, type, () => this._lift()));
    }
    this._subs.add(addDisposableListener(doc, 'click', (ev) => this._onClick(ev), true));
  }

  /** A long press opened something, and the finger is still down. */
  arm(): void {
    this._held = true;
  }

  /** The press is still held, or its click may still come. */
  get pending(): boolean {
    return this._held || Date.now() < this._until;
  }

  dispose(): void {
    this._clear();
    this._subs.dispose();
  }

  private _lift(): void {
    if (this._held) this._until = Date.now() + LIFT_CLICK_MS;
    this._held = false;
  }

  private _onClick(ev: MouseEvent): void {
    if (!this.pending) return;
    this._clear();
    ev.preventDefault();
    ev.stopPropagation();
  }

  private _clear(): void {
    this._held = false;
    this._until = 0;
  }
}
