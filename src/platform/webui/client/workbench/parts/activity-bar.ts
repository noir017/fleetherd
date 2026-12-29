import { addDisposableListener } from '../../base/dom.js';
import { Emitter, type Event } from '../../base/event.js';
import { type Disposable, DisposableStore, toDisposable } from '../../base/lifecycle.js';
import { t as tr } from '../../i18n/index.js';
import type { ContributionTitle } from '../../plugins/api.js';
import { titleText } from '../../plugins/registry.js';

export interface ActivityBarItem {
  readonly id: string;
  readonly title: ContributionTitle;
  readonly icon: string;
  readonly view: string;
  readonly badge?: () => number | 'dot' | null;
  readonly quietBadge?: boolean;
  readonly order?: number;
  readonly section?: 'top' | 'bottom';
  readonly onClick?: () => void;
}

export interface ActivityBarOptions {
  readonly doc?: Document;
  readonly logoText?: string;
  readonly resolveIcon?: (name: string) => string;
  /** The primary bar sits at the left edge with the logo; the secondary one mirrors it at the right. */
  readonly side?: 'primary' | 'secondary';
  /** Which registered items this bar shows; re-applied by refresh(). */
  readonly accepts?: (item: ActivityBarItem) => boolean;
  /** Put in the logo's place, which keeps its room so the two bars' items still line up. */
  readonly head?: HTMLElement;
}

interface RegisteredActivity {
  readonly item: ActivityBarItem;
  readonly seq: number;
}

function defaultResolveIcon(_name: string): string {
  return '';
}

export class ActivityBarPart implements Disposable {
  readonly element: HTMLElement;
  private readonly _doc: Document;
  private readonly _logoText: string;
  private readonly _resolveIcon: (name: string) => string;
  private readonly _side: 'primary' | 'secondary';
  private readonly _accepts: (item: ActivityBarItem) => boolean;
  private readonly _head: HTMLElement | undefined;
  private _shownSig = '';
  private readonly _items = new Map<string, RegisteredActivity>();
  private readonly _buttons = new Map<string, HTMLButtonElement>();
  private readonly _disposables = new DisposableStore();
  private readonly _renderDisposables = new DisposableStore();
  private readonly _onDidSelect = new Emitter<ActivityBarItem>();
  private _activeId: string | undefined;
  private _openViews: ReadonlySet<string> = new Set();
  private _seq = 0;

  readonly onDidSelect: Event<ActivityBarItem> = this._onDidSelect.event;

  constructor(options: ActivityBarOptions = {}) {
    this._doc = options.doc ?? document;
    this._logoText = options.logoText ?? 'f';
    this._resolveIcon = options.resolveIcon ?? defaultResolveIcon;
    this._side = options.side ?? 'primary';
    this._accepts = options.accepts ?? (() => true);
    this._head = options.head;
    this.element = this._doc.createElement('nav');
    this.element.className =
      this._side === 'secondary' ? 'wb-activity-bar wb-activity-bar--secondary' : 'wb-activity-bar';
    this._paintBarName();
    this._disposables.add(this._onDidSelect);
    this._disposables.add(this._renderDisposables);
    this._render();
  }

  registerItem(item: ActivityBarItem): Disposable {
    this._items.set(item.id, { item, seq: this._seq++ });
    this._render();
    return toDisposable(() => {
      if (this._items.get(item.id)?.item === item) {
        this._items.delete(item.id);
        this._render();
      }
    });
  }

  setActive(idOrView: string | undefined): void {
    let resolved = idOrView;
    if (idOrView && !this._items.has(idOrView)) {
      for (const entry of this._items.values()) {
        if (entry.item.view === idOrView) {
          resolved = entry.item.id;
          break;
        }
      }
    }
    if (this._activeId === resolved) return;
    this._activeId = resolved;
    for (const [id, btn] of this._buttons) {
      const on = id === this._activeId;
      btn.classList.toggle('is-active', on);
      if (on) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
  }

  getActive(): string | undefined {
    return this._activeId;
  }

  /** Marks the items whose view is showing outside the primary side bar (they toggle, not navigate). */
  setOpenViews(viewIds: ReadonlySet<string>): void {
    const same = viewIds.size === this._openViews.size && [...viewIds].every((v) => this._openViews.has(v));
    if (same) return;
    this._openViews = new Set(viewIds);
    for (const entry of this._items.values()) {
      const btn = this._buttons.get(entry.item.id);
      if (btn) this._paintOpen(btn, entry.item);
    }
  }

  /** Every registered item, shown here or not. */
  getItems(): readonly ActivityBarItem[] {
    return this._sortedItems().map((e) => e.item);
  }

  getShownItems(): readonly ActivityBarItem[] {
    return this._shownItems().map((e) => e.item);
  }

  /** Re-applies `accepts`, redrawing only when the set of shown items changed. */
  refresh(): void {
    if (this._signature(this._shownItems()) !== this._shownSig) this._render();
  }

  /** After a language change: the same buttons, so none loses the focus or its badge. */
  refreshTitles(): void {
    this._paintBarName();
    for (const [id, btn] of this._buttons) {
      const entry = this._items.get(id);
      if (entry) this._paintTitle(btn, entry.item);
    }
  }

  refreshBadges(): void {
    for (const [id, entry] of this._items) {
      const btn = this._buttons.get(id);
      if (!btn) continue;
      this._paintBadge(btn, entry.item.badge?.() ?? null);
    }
  }

  dispose(): void {
    this._items.clear();
    this._buttons.clear();
    this._disposables.dispose();
  }

  private _sortedItems(): RegisteredActivity[] {
    return [...this._items.values()].sort((a, b) => {
      const oa = a.item.order ?? 0;
      const ob = b.item.order ?? 0;
      return oa !== ob ? oa - ob : a.seq - b.seq;
    });
  }

  private _shownItems(): RegisteredActivity[] {
    return this._sortedItems().filter((e) => this._accepts(e.item));
  }

  private _signature(entries: readonly RegisteredActivity[]): string {
    return entries.map((e) => e.item.id).join(',');
  }

  private _render(): void {
    this._renderDisposables.clear();
    this._buttons.clear();
    this.element.replaceChildren();

    if (this._head) {
      this.element.appendChild(this._head);
    } else {
      // The secondary bar keeps the logo's room blank, so its items line up with the primary bar's.
      const logo = this._doc.createElement('div');
      logo.className = this._side === 'secondary' ? 'wb-activity-logo wb-activity-logo--blank' : 'wb-activity-logo';
      logo.setAttribute('aria-hidden', 'true');
      if (this._side === 'primary') logo.textContent = this._logoText;
      this.element.appendChild(logo);
    }

    const sorted = this._shownItems();
    this._shownSig = this._signature(sorted);
    const topItems = sorted.filter((e) => (e.item.section ?? 'top') === 'top');
    const bottomItems = sorted.filter((e) => e.item.section === 'bottom');

    for (const entry of topItems) {
      this.element.appendChild(this._createItemButton(entry.item));
    }

    const spacer = this._doc.createElement('div');
    spacer.className = 'wb-activity-spacer';
    this.element.appendChild(spacer);

    for (const entry of bottomItems) {
      this.element.appendChild(this._createItemButton(entry.item));
    }
  }

  private _createItemButton(item: ActivityBarItem): HTMLButtonElement {
    const btn = this._doc.createElement('button');
    btn.type = 'button';
    btn.className = `wb-activity-item${item.id === this._activeId ? ' is-active' : ''}`;
    btn.dataset.activityId = item.id;
    btn.dataset.viewId = item.view;
    if (item.id === this._activeId) btn.setAttribute('aria-current', 'page');
    this._paintOpen(btn, item);

    const iconWrap = this._doc.createElement('span');
    iconWrap.className = 'wb-activity-icon';
    const svg = this._resolveIcon(item.icon);
    if (svg) iconWrap.innerHTML = svg;
    btn.appendChild(iconWrap);

    const label = this._doc.createElement('span');
    label.className = 'wb-activity-label';
    btn.appendChild(label);
    this._paintTitle(btn, item);

    this._paintBadge(btn, item.badge?.() ?? null);
    this._renderDisposables.add(
      addDisposableListener(btn, 'click', () => {
        this._onDidSelect.fire(item);
      }),
    );
    this._buttons.set(item.id, btn);
    return btn;
  }

  private _paintBarName(): void {
    this.element.setAttribute('aria-label', tr(this._side === 'secondary' ? 'wb.nav.right' : 'wb.nav.left'));
  }

  private _paintTitle(btn: HTMLButtonElement, item: ActivityBarItem): void {
    const title = titleText(item.title);
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.querySelector('.wb-activity-label')!.textContent = title;
  }

  private _paintOpen(btn: HTMLButtonElement, item: ActivityBarItem): void {
    const open = this._openViews.has(item.view);
    btn.classList.toggle('is-open', open);
    if (open) btn.setAttribute('aria-pressed', 'true');
    else btn.removeAttribute('aria-pressed');
  }

  private _paintBadge(btn: HTMLButtonElement, value: number | 'dot' | null): void {
    const existing = btn.querySelector('.wb-badge');
    if (value === null || value === 0) {
      existing?.remove();
      return;
    }
    const badge = existing ?? this._doc.createElement('span');
    badge.className = value === 'dot' ? 'wb-badge wb-badge-dot' : 'wb-badge';
    badge.textContent = value === 'dot' ? '' : value > 99 ? '99+' : String(value);
    if (!existing) btn.appendChild(badge);
  }
}
