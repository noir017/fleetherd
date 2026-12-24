import { addDisposableListener, focusSafely } from '../../base/dom.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import type { IconSet } from '../shared.js';
import { filterWorkdirPicker, handleWorkdirPickerClick, type WorkdirPickerActions } from './events.js';
import { setWorkdirMarkup, unmountWorkdirIndexes } from './index-bars.js';
import { withCurrentWorkdir, workdirChosenHtml, workdirPendingHtml, workdirPickerHtml } from './markup.js';
import type { WorkdirScreen } from './types.js';

export interface WorkdirFieldOptions {
  readonly icons: IconSet;
  readonly doc: Document;
  /** One listing: of `dir`, or of where to start for `''`. Rejects with an `Error` that says why there is none. */
  readonly load: (dir: string, refresh: boolean) => Promise<WorkdirScreen>;
  readonly onPick: (path: string) => void;
  /** It was opened or closed by a press: what stands beside it may differ. */
  readonly onToggle: () => void;
}

/**
 * The folder picker as a form's field: the folders until one is chosen, then one line with the way
 * back to them. Its element is its own, so a form drawn around it any number of times leaves the
 * list, its scroll and its filter alone.
 */
export interface WorkdirFieldController extends Disposable {
  readonly el: HTMLElement;
  readonly isOpen: boolean;
  /** `source`: whose folders these are. Another one starts over: open, unless a folder is chosen. */
  update(source: string, value: string): HTMLElement;
  /** Take what the form holds as the choice. */
  close(): void;
  reset(): void;
}

class WorkdirField implements WorkdirFieldController {
  readonly el: HTMLElement;
  private readonly _subs = new DisposableStore();
  private _source: string | null = null;
  private _value = '';
  /** The choice as of opening: rows are not marked again for each letter typed beside them. */
  private _marked = '';
  private _open = true;
  private _screen: WorkdirScreen | null = null;
  private _error: string | undefined;
  private _loading = false;
  private _seq = 0;
  private _markup = '';

  constructor(private readonly _opts: WorkdirFieldOptions) {
    this.el = _opts.doc.createElement('div');
    this.el.className = 'fh-pick wd-field';
    const actions: WorkdirPickerActions = {
      browse: (dir) => this._go(dir),
      refresh: (dir) => this._go(dir, true),
      pick: (dir) => {
        this._value = dir;
        this._toggle(false, () => _opts.onPick(dir));
      },
      unfold: () => this._toggle(true, _opts.onToggle),
    };
    const at = (ev: Event): Element | null => (ev.target instanceof Element ? ev.target : null);
    this._subs.add(
      addDisposableListener(this.el, 'click', (ev) => {
        const target = at(ev);
        if (!target || handleWorkdirPickerClick(target, actions)) return;
        if (!this._open && target.closest('.wd-head')) actions.unfold();
      }),
    );
    this._subs.add(
      addDisposableListener(this.el, 'input', (ev) => {
        const target = at(ev);
        if (target?.classList.contains('wd-q')) filterWorkdirPicker(target as HTMLInputElement);
      }),
    );
    // Enter in a text field submits the form around it.
    this._subs.add(
      addDisposableListener(this.el, 'keydown', (ev) => {
        if (ev.key === 'Enter' && at(ev)?.classList.contains('wd-q')) ev.preventDefault();
      }),
    );
  }

  get isOpen(): boolean {
    return this._open;
  }

  update(source: string, value: string): HTMLElement {
    this._value = value;
    if (source !== this._source) {
      this.reset();
      this._source = source;
      this._open = !value;
      this._marked = value;
      if (this._open) this._go('');
    }
    this._draw();
    return this.el;
  }

  close(): void {
    this._toggle(false, this._opts.onToggle);
    this._focusFirst();
  }

  reset(): void {
    this._seq++;
    this._source = null;
    this._screen = null;
    this._error = undefined;
    this._loading = false;
  }

  dispose(): void {
    this.reset();
    this._subs.dispose();
    unmountWorkdirIndexes(this.el);
  }

  private _toggle(open: boolean, tell: () => void): void {
    this._open = open;
    this._marked = this._value;
    // What was on its way belongs to the folders just put away.
    if (!open) this._seq++;
    this._loading = false;
    this._draw();
    if (open) {
      this.el.querySelector('.wd-row.on')?.scrollIntoView?.({ block: 'nearest' });
      if (!this._screen) this._go('');
    }
    tell();
  }

  private _go(dir: string, refresh = false): void {
    const seq = ++this._seq;
    const settle = (screen: WorkdirScreen | null, error?: string): void => {
      if (seq !== this._seq) return;
      this._loading = false;
      if (screen) this._screen = screen;
      this._error = error;
      this._draw();
    };
    this._loading = true;
    this._error = undefined;
    this._draw();
    this._opts.load(dir, refresh).then(
      (screen) => settle(screen),
      (err: unknown) => settle(null, err instanceof Error ? err.message : String(err)),
    );
  }

  private _html(): string {
    const { icons } = this._opts;
    if (!this._open) return workdirChosenHtml(this._value, icons);
    if (!this._screen) return workdirPendingHtml(this._error, icons);
    const error = this._error ?? this._screen.error;
    return workdirPickerHtml({ ...withCurrentWorkdir(this._screen, this._marked), ...(error ? { error } : {}) }, icons, { kind: 'field' });
  }

  private _draw(): void {
    this.el.classList.toggle('loading', this._loading && this._screen !== null);
    const markup = this._html();
    if (markup === this._markup) return;
    const active = this.el.contains(this._opts.doc.activeElement) ? this._opts.doc.activeElement : null;
    this._markup = markup;
    setWorkdirMarkup(this.el, markup);
    // A form is narrower than a topic: of a path too long for it, the end says where this is.
    const crumbs = this.el.querySelector('.wd-crumbs');
    if (crumbs) crumbs.scrollLeft = crumbs.scrollWidth;
    if (active) this._focusFirst(['wd-up', 'wd-home', 'wd-refresh'].find((c) => active.classList.contains(c)));
  }

  /** The press that redrew it took its own button away: on with the same one, or with what comes next. */
  private _focusFirst(same?: string): void {
    const to =
      (same && this.el.querySelector<HTMLElement>(`.${same}:not(:disabled)`)) ||
      this.el.querySelector<HTMLElement>('.wd-row.on .wd-open') ||
      this.el.querySelector<HTMLElement>('.wd-open') ||
      this.el.querySelector<HTMLElement>('button:not(:disabled)');
    focusSafely(to);
  }
}

export function createWorkdirField(opts: WorkdirFieldOptions): WorkdirFieldController {
  return new WorkdirField(opts);
}
