import { addDisposableListener } from './dom.js';
import { type Disposable, toDisposable } from './lifecycle.js';

const MARK = 'fhOver';
const STACK = '__fhBack';

/** What is written in an entry: what lay over the page at it, the last on top. A reload keeps the entry and closes all of that: `load` tells. */
interface Mark {
  readonly load: number;
  readonly ids: readonly number[];
}

interface Layer {
  readonly id: number;
  readonly leave: () => boolean;
  /** Whether it has its entry yet. */
  entered: boolean;
}

class BackStack {
  private readonly _layers: Layer[] = [];
  private _seq = 0;
  /**
   * Until the `popstate` of a `go()` of ours: it comes 10 to 35 ms later (Chromium, 2026-12-26) and lands under whatever
   * was pushed meanwhile, which then looks gone back from. So nothing is pushed before it.
   */
  private _going = false;

  constructor(private readonly _win: Window) {
    addDisposableListener(_win, 'popstate', () => this._landed());
  }

  add(leave: () => boolean): Disposable {
    const layer: Layer = { id: ++this._seq, leave, entered: false };
    this._layers.push(layer);
    this._settle();
    return toDisposable(() => {
      this._layers.splice(this._layers.indexOf(layer), 1);
      this._settle();
    });
  }

  private _state(): Record<string, unknown> {
    const { state } = this._win.history;
    return state && typeof state === 'object' ? (state as Record<string, unknown>) : {};
  }

  /** What was open at this entry, none of it where that was before a reload. */
  private _here(): readonly number[] {
    const mark = this._state()[MARK] as Mark | undefined;
    return mark?.load === this._win.performance.timeOrigin ? mark.ids : [];
  }

  /** Leaves the entries of what was put away, or gives what has none its own. */
  private _settle(): void {
    if (this._going) return;
    const here = this._here();
    let gone = 0;
    while (gone < here.length && !this._layers.some((l) => l.id === here[here.length - 1 - gone])) gone++;
    if (gone) {
      this._going = true;
      this._win.history.go(-gone);
      return;
    }
    for (const layer of this._layers) if (!layer.entered) this._enter(layer);
  }

  private _enter(layer: Layer): void {
    const { history, performance } = this._win;
    const state = this._state();
    const mark: Mark = { load: performance.timeOrigin, ids: [...this._here(), layer.id] };
    layer.entered = true;
    // The entry of something that a reload closed is there to be had: another on top of it would be one to go back to for nothing.
    if (state[MARK] !== undefined && !this._here().length) history.replaceState({ ...state, [MARK]: mark }, '');
    else history.pushState({ ...state, [MARK]: mark }, '');
  }

  private _landed(): void {
    const here = this._here();
    const left = this._layers.filter((l) => l.entered && !here.includes(l.id)).reverse();
    this._going = true;
    const stays = left.findIndex((l) => !l.leave());
    this._going = false;
    if (stays >= 0) for (const layer of left.slice(stays)) layer.entered = false;
    this._settle();
  }
}

/**
 * Going back puts away what lies over the page instead of leaving the page. `leave` does it, and says
 * `false` where it stays: the next time asks again. Put away in any other way, the entry goes with it.
 */
export function onBack(win: Window, leave: () => boolean): Disposable {
  // On the window: `app-*.js` and the extras chunk each carry a copy of this module, and there is one history.
  const at = win as Window & { [STACK]?: BackStack };
  return (at[STACK] ??= new BackStack(win)).add(leave);
}
