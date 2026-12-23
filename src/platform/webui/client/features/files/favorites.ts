import type { FilesPanelBookmark } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { addDisposableListener } from '../../base/dom.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { type Disposable, DisposableStore, toDisposable } from '../../base/lifecycle.js';
import type { MenuEntry } from '../../components/index.js';
import { renderIcon } from '../../components/shared.js';
import type { OverlayManager } from '../../services/overlays.js';
import { baseName } from './helpers.js';
import { openNameDialog } from './name-dialog.js';
import { RowMenus } from './row-menu.js';

/** Same limit as the daemon's (webui/bookmarks.ts MAX_BOOKMARK_NAME). */
const MAX_NAME = 80;
const BOOKMARKS_EVENT = 'fh:files-bookmarks';

interface BookmarksChange {
  readonly list: readonly FilesPanelBookmark[];
  readonly from: object;
}

/**
 * The file window and the Starred view show one list, and are in two bundles with no module in
 * common: whichever learned a newer list tells the other over a DOM event.
 */
export function announceBookmarks(doc: Document, list: readonly FilesPanelBookmark[], from: object): void {
  const View = doc.defaultView ?? window;
  doc.dispatchEvent(new View.CustomEvent<BookmarksChange>(BOOKMARKS_EVENT, { detail: { list, from } }));
}

export function onBookmarksAnnounced(
  doc: Document,
  self: object,
  cb: (list: readonly FilesPanelBookmark[]) => void,
): Disposable {
  const on = (ev: Event): void => {
    const { list, from } = (ev as CustomEvent<BookmarksChange>).detail;
    if (from !== self) cb(list);
  };
  doc.addEventListener(BOOKMARKS_EVENT, on);
  return toDisposable(() => doc.removeEventListener(BOOKMARKS_EVENT, on));
}

export function bookmarkName(b: FilesPanelBookmark): string {
  return b.name || baseName(b.path) || b.path;
}

export interface FavoritesOptions {
  readonly t: (key: string, vars?: Record<string, unknown>) => string;
  readonly titleKey: string;
  readonly emptyKey: () => string;
  /** Whether the list is folded, kept across visits. */
  readonly fold: { get(): boolean; set(folded: boolean): void };
  readonly phone: () => boolean;
  /** The machine to name on a row; undefined where it goes without saying. */
  readonly machineOf: (b: FilesPanelBookmark) => string | undefined;
  readonly open: (b: FilesPanelBookmark) => void;
  readonly remove: (b: FilesPanelBookmark) => void;
  /** Throws to say why not. */
  readonly rename: (b: FilesPanelBookmark, name: string) => Promise<void>;
  readonly overlays?: OverlayManager;
  readonly doc?: Document;
}

/** The kept folders and files: a heading that folds, a row each, or one line on how to keep one. */
export class FavoritesSection implements Disposable {
  readonly el: HTMLElement;
  private readonly _subs = new DisposableStore();
  private _list: readonly FilesPanelBookmark[] = [];

  constructor(private readonly o: FavoritesOptions) {
    const doc = o.doc ?? document;
    this.el = doc.createElement('section');
    this.el.className = 'fh-favs';
    this._subs.add(
      new RowMenus({
        container: this.el,
        rowSelector: '[data-fav]',
        moreSelector: '[data-fav-more]',
        phone: o.phone,
        menuFor: (row) => {
          const b = row ? this._at(row) : undefined;
          return b ? { title: bookmarkName(b), subtitle: b.path, entries: this._entries(b) } : null;
        },
        className: 'fh-files-menu',
        overlays: o.overlays,
        doc,
      }),
    );
    this._subs.add(
      addDisposableListener(this.el, 'keydown', (ev) => {
        const row = (ev.target as Element).closest<HTMLElement>('[data-fav]');
        if (!row || (ev.key !== 'Enter' && ev.key !== ' ')) return;
        ev.preventDefault();
        row.click();
      }),
    );
  }

  update(list: readonly FilesPanelBookmark[]): void {
    this._list = list;
    this.paint();
  }

  paint(): void {
    const { t } = this.o;
    const folded = this.o.fold.get();
    this.el.classList.toggle('is-folded', folded);
    this.el.setAttribute('aria-label', t(this.o.titleKey));
    render(
      html`<button
          type="button"
          class="fh-favs-head"
          aria-expanded=${folded ? 'false' : 'true'}
          @click=${() => {
            this.o.fold.set(!folded);
            this.paint();
          }}
        >
          ${renderIcon(icon(folded ? 'chevronRight' : 'chevronDown'), 'fh-favs-twist')}
          <span class="fh-favs-title">${t(this.o.titleKey)}</span>
          ${folded && this._list.length > 0 ? html`<span class="fh-favs-count">${this._list.length}</span>` : nothing}
        </button>
        ${folded ? nothing : this._renderList()}`,
      this.el,
    );
  }

  dispose(): void {
    this._subs.dispose();
    render(nothing, this.el);
    this.el.remove();
  }

  private _at(row: HTMLElement): FilesPanelBookmark | undefined {
    return this._list[Number(row.dataset.fav)];
  }

  private _renderList(): TemplateResult {
    const { t } = this.o;
    if (this._list.length === 0) return html`<p class="fh-favs-empty">${t(this.o.emptyKey())}</p>`;
    return html`<div class="fh-favs-list">
      ${this._list.map((b, i) => {
        const machine = this.o.machineOf(b);
        return html`<div
          class="fh-favs-row"
          role="button"
          tabindex="0"
          data-fav=${String(i)}
          title=${`${b.host}:${b.path}`}
          @click=${() => this.o.open(b)}
        >
          ${renderIcon(icon(b.kind === 'file' ? 'note' : 'folder'), 'fh-favs-icon')}
          <span class="fh-favs-name">${bookmarkName(b)}</span>
          ${machine ? html`<span class="fh-favs-machine">${machine}</span>` : nothing}
          <button
            type="button"
            class="fh-row-more"
            data-fav-more
            tabindex="-1"
            title=${t('files.rowMenu')}
            aria-label=${t('files.rowMenu')}
            aria-haspopup="menu"
            aria-expanded="false"
          >${renderIcon(icon('more'), 'fh-icon')}</button>
        </div>`;
      })}
    </div>`;
  }

  private _entries(b: FilesPanelBookmark): MenuEntry[] {
    const { t } = this.o;
    return [
      { id: 'open', label: t('files.favOpen'), icon: icon(b.kind === 'file' ? 'note' : 'folder'), onSelect: () => this.o.open(b) },
      { id: 'rename', label: t('files.favRename'), icon: icon('pencil'), onSelect: () => this._rename(b) },
      { id: 'remove', label: t('files.favRemove'), icon: icon('star'), onSelect: () => this.o.remove(b) },
    ];
  }

  private _rename(b: FilesPanelBookmark): void {
    const { t } = this.o;
    openNameDialog({
      title: t('files.favRename'),
      label: t('files.favName'),
      value: b.name ?? '',
      placeholder: baseName(b.path) || b.path,
      hint: t('files.favNameHint'),
      confirmLabel: t('common.done'),
      maxLength: MAX_NAME,
      submit: (name) => this.o.rename(b, name.trim()),
      overlays: this.o.overlays,
      doc: this.o.doc,
    });
  }
}
