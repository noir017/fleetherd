import { icon } from '../../../icons.js';
import { focusSafely, observeResize } from '../../base/dom.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore } from '../../base/lifecycle.js';
import { createMenu, renderActionBar, type ActionItem, type MenuController } from '../../components/index.js';
import '../../components/dropdown/index.js';
import { renderIcon } from '../../components/shared.js';
import { isInsideDir, pathCrumbs, type PathCrumb } from './helpers.js';

export interface PathBarModel {
  readonly host: string;
  readonly dir: string;
  /** Where crumbs stop being clickable: the reachable root the location sits under. */
  readonly root: string;
  /** Every root the daemon lists for this machine: an ancestor inside one of them is in reach too. */
  readonly hostRoots: readonly string[];
  readonly bookmarked: boolean;
  readonly phone: boolean;
}

export interface PathBarCallbacks {
  readonly t: (key: string, vars?: Record<string, unknown>) => string;
  go(path: string): void;
  /** Enter in the field. Resolves true when the window went there (the field closes). */
  submit(typed: string): Promise<boolean>;
  complete(typed: string): Promise<string[]>;
  copy(): void;
  toggleBookmark(): void;
}

const MAX_FIT_PASSES = 32;

/** Strip what a copied path tends to carry: whitespace, a trailing newline, wrapping quotes. */
export function cleanTypedPath(raw: string): string {
  const t = raw.trim();
  const quoted = /^(['"])(.*)\1$/.exec(t);
  return (quoted ? quoted[2]! : t).trim();
}

/**
 * The location as a breadcrumb that turns, in place, into a field with directory completion.
 * Middle crumbs fold into `…` when the bar is too narrow (never on a phone, where it scrolls).
 */
export class PathBar {
  readonly el: HTMLElement;
  private readonly _store = new DisposableStore();
  private readonly _menu: MenuController;
  private _model: PathBarModel | null = null;
  private _editing = false;
  private _draft = '';
  private _options: string[] = [];
  private _completeSeq = 0;
  private _collapse = 0;
  /** The location a phone's crumb row was last scrolled to the end for. */
  private _scrolledFor = '';
  private _disposed = false;

  constructor(
    private readonly doc: Document,
    private readonly cb: PathBarCallbacks,
  ) {
    this.el = doc.createElement('div');
    this.el.className = 'fh-files-pathbar';
    this._menu = this._store.add(createMenu({ doc, win: doc.defaultView ?? undefined, className: 'fh-files-crumbs-menu' }));
    let width = -1;
    this._store.add(
      observeResize(this.el, (size) => {
        if (size.width === width) return;
        width = size.width;
        if (this._editing || !this._model) return;
        if (this._model.phone) {
          this._scrollToEnd();
          return;
        }
        this._collapse = 0;
        this._paint();
      }),
    );
    // A web font arriving widens the crumbs after they were scrolled: scroll again.
    const fonts = (doc as Document & { fonts?: FontFaceSet }).fonts;
    if (fonts) {
      const again = (): void => {
        if (!this._disposed && this._model?.phone && !this._editing) this._scrollToEnd();
      };
      void fonts.ready?.then(again);
      fonts.addEventListener?.('loadingdone', again);
      this._store.add({ dispose: () => fonts.removeEventListener?.('loadingdone', again) });
    }
  }

  get editing(): boolean {
    return this._editing;
  }

  update(model: PathBarModel): void {
    const moved = !this._model || this._model.dir !== model.dir || this._model.host !== model.host;
    this._model = model;
    if (moved) {
      this._collapse = 0;
      if (this._editing) this._draft = model.dir;
    }
    this._paint();
  }

  /** Ctrl+L, the pencil, a click on the bar's empty space. */
  edit(): void {
    if (!this._model || this._disposed) return;
    this._editing = true;
    this._draft = this._model.dir;
    this._options = [];
    this._paint();
    const input = this.el.querySelector<HTMLInputElement>('.fh-files-path-input');
    focusSafely(input);
    input?.select();
    void this._complete(this._draft);
  }

  cancel(): void {
    if (!this._editing) return;
    this._editing = false;
    this._options = [];
    this._paint();
  }

  dispose(): void {
    this._disposed = true;
    this._store.dispose();
    render(nothing, this.el);
    this.el.remove();
  }

  private async _submit(): Promise<void> {
    const typed = cleanTypedPath(this._draft);
    if (!typed) {
      this.cancel();
      return;
    }
    const went = await this.cb.submit(typed);
    if (went && !this._disposed) this.cancel();
  }

  private async _complete(typed: string): Promise<void> {
    const seq = ++this._completeSeq;
    const options = await this.cb.complete(cleanTypedPath(typed));
    if (this._disposed || seq !== this._completeSeq || !this._editing) return;
    this._options = options;
    this._paint();
  }

  private _paint(): void {
    if (this._disposed) return;
    const m = this._model;
    if (!m || !m.dir) {
      render(nothing, this.el);
      return;
    }
    this.el.classList.toggle('is-editing', this._editing);
    render(this._editing ? this._renderField() : this._renderCrumbs(m), this.el);
    if (this._editing) this._scrolledFor = '';
    else if (m.phone) this._showCurrent(m);
    else this._fit();
  }

  /** A phone's row scrolls instead of folding: the folder you are in is its end, so show the end. */
  private _showCurrent(m: PathBarModel): void {
    const key = `${m.host}\0${m.dir}`;
    if (key === this._scrolledFor) return;
    // Until the row is laid out (a drawer still shut, a restore before the first layout) there is no
    // end to scroll to: it is not counted as done, and the next paint, resize or font load does it.
    if (this._scrollToEnd()) this._scrolledFor = key;
  }

  private _scrollToEnd(): boolean {
    const nav = this.el.querySelector<HTMLElement>('.fh-files-crumbs');
    if (!nav || nav.clientWidth <= 0) return false;
    nav.scrollLeft = nav.scrollWidth;
    return true;
  }

  private _renderField(): TemplateResult {
    const t = this.cb.t;
    return html`<fh-combobox class="fh-files-path-combo">
      <input
        type="text"
        class="fh-input fh-files-path-input"
        spellcheck="false"
        autocapitalize="off"
        aria-label=${t('files.pathInput')}
        placeholder=${t('files.pathPlaceholder')}
        .value=${this._draft}
        @input=${(ev: Event) => {
          this._draft = (ev.target as HTMLInputElement).value;
          void this._complete(this._draft);
        }}
        @keydown=${(ev: KeyboardEvent) => {
          if (ev.isComposing) return;
          if (ev.key === 'Enter') {
            ev.preventDefault();
            void this._submit();
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            this.cancel();
          }
        }}
        @blur=${() => {
          // A pick from the suggestions keeps focus in the field; leaving it is Esc.
          queueMicrotask(() => {
            if (this.doc.activeElement !== this.el.querySelector('.fh-files-path-input')) this.cancel();
          });
        }}
      />
      <datalist>${this._options.map((o) => html`<option value=${o}></option>`)}</datalist>
    </fh-combobox>`;
  }

  private _reachable(m: PathBarModel, path: string): boolean {
    return isInsideDir(m.root, path) || m.hostRoots.some((r) => isInsideDir(r, path));
  }

  private _renderCrumb(m: PathBarModel, c: PathCrumb, last: boolean): TemplateResult {
    if (last) {
      return html`<span class="fh-files-crumb is-current" aria-current="location" title=${c.path}>${c.name}</span>`;
    }
    if (!this._reachable(m, c.path)) {
      return html`<span class="fh-files-crumb is-outside" title=${this.cb.t('files.crumbOutside')}>${c.name}</span>`;
    }
    return html`<button type="button" class="fh-files-crumb" data-files-crumb=${c.path} title=${c.path} @click=${() => this.cb.go(c.path)}>
      ${c.name}
    </button>`;
  }

  private _renderCrumbs(m: PathBarModel): TemplateResult {
    const t = this.cb.t;
    const crumbs = pathCrumbs(m.dir);
    const k = m.phone ? 0 : Math.min(this._collapse, Math.max(0, crumbs.length - 2));
    const hidden = k > 0 ? crumbs.slice(1, 1 + k) : [];
    const shown = k > 0 ? [crumbs[0]!, ...crumbs.slice(1 + k)] : crumbs;
    const sep = renderIcon(icon('chevronRight'), 'fh-files-crumb-sep');
    const parts: TemplateResult[] = [];
    shown.forEach((c, i) => {
      if (i > 0) parts.push(html`${sep}`);
      parts.push(this._renderCrumb(m, c, i === shown.length - 1));
      if (i === 0 && hidden.length > 0) {
        parts.push(html`${sep}<button
            type="button"
            class="fh-files-crumb fh-files-crumb--more"
            data-files-crumb-more
            title=${t('files.crumbsMore')}
            aria-label=${t('files.crumbsMore')}
            @click=${(ev: MouseEvent) => this._openHidden(m, hidden, ev.currentTarget as HTMLElement)}
          >…</button>`);
      }
    });
    const actions: ActionItem[] = [
      { id: 'path-edit', icon: icon('pencil'), title: t('files.pathEdit'), onClick: () => this.edit() },
      { id: 'path-copy', icon: icon('copy'), title: t('files.copyPath'), onClick: () => this.cb.copy() },
      {
        id: 'path-star',
        icon: icon('star'),
        title: m.bookmarked ? t('files.bookmarkRemove') : t('files.bookmarkAdd'),
        active: m.bookmarked,
        onClick: () => this.cb.toggleBookmark(),
      },
    ];
    const cls = m.phone ? 'fh-files-crumbs fh-files-mpath' : 'fh-files-crumbs';
    return html`<nav
        class=${cls}
        aria-label=${t('files.pathAria')}
        title=${m.dir}
        @click=${(ev: MouseEvent) => {
          if (ev.target === ev.currentTarget && !m.phone) this.edit();
        }}
      >${parts}</nav>
      ${renderActionBar({ items: actions, compact: true, className: 'fh-files-path-acts' })}`;
  }

  private _openHidden(m: PathBarModel, hidden: readonly PathCrumb[], anchor: HTMLElement): void {
    this._menu.open(
      anchor,
      hidden.map((c) => ({
        id: c.path,
        label: c.name,
        title: c.path,
        icon: icon('folder'),
        disabled: !this._reachable(m, c.path),
        onSelect: () => this.cb.go(c.path),
      })),
    );
  }

  /** Fold middle crumbs one at a time until the bar fits. jsdom reports no widths, so it never folds there. */
  private _fit(): void {
    const nav = this.el.querySelector<HTMLElement>('.fh-files-crumbs');
    const m = this._model;
    if (!nav || !m) return;
    const max = Math.max(0, pathCrumbs(m.dir).length - 2);
    for (let pass = 0; pass < MAX_FIT_PASSES && this._collapse < max; pass++) {
      if (nav.clientWidth <= 0 || nav.scrollWidth <= nav.clientWidth) return;
      this._collapse += 1;
      render(this._renderCrumbs(m), this.el);
    }
  }
}
