import type { FilesPanelBookmark } from '../../../../workbench.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { ApiClient } from '../../services/api.js';
import type { OverlayManager } from '../../services/overlays.js';
import { announceBookmarks, FavoritesSection, onBookmarksAnnounced } from '../files/favorites.js';
import { createFilesHttpClient, LOCAL_HOST } from '../files/helpers.js';

export interface StarredFilesDeps {
  readonly api: Pick<ApiClient, 'get' | 'post'>;
  /** Show the place in the file window. */
  readonly open: (b: FilesPanelBookmark) => void;
}

export interface StarredFilesOptions extends StarredFilesDeps {
  readonly fold: { get(): boolean; set(folded: boolean): void };
  readonly phone: () => boolean;
  readonly alert: (message: string) => void;
  readonly overlays?: OverlayManager;
  readonly doc: Document;
}

/** The Starred view's second group: the file window's bookmarks, the same list as at the top of it. */
export class StarredFiles implements Disposable {
  private readonly _subs = new DisposableStore();
  private readonly _section: FavoritesSection;
  private readonly _http: ReturnType<typeof createFilesHttpClient>;
  private _disposed = false;

  constructor(private readonly o: StarredFilesOptions) {
    this._http = createFilesHttpClient(o.api);
    this._section = this._subs.add(
      new FavoritesSection({
        t: (key, vars) => tr(key as MessageKey, vars as Record<string, string | number> | undefined),
        titleKey: 'files.favStarredTitle',
        emptyKey: () => 'files.favStarredEmpty',
        fold: o.fold,
        phone: o.phone,
        machineOf: (b) => (b.host === LOCAL_HOST ? undefined : b.host),
        open: o.open,
        remove: ({ host, path }) => {
          void this._change({ op: 'remove', host, path }).catch((err: unknown) => {
            o.alert(err instanceof Error ? err.message : tr('common.didNotWork'));
          });
        },
        rename: ({ host, path }, name) => this._change({ op: 'add', host, path, ...(name ? { name } : {}) }),
        overlays: o.overlays,
        doc: o.doc,
      }),
    );
    this._section.el.classList.add('wb-starred-files');
    this._section.paint();
    this._subs.add(onBookmarksAnnounced(o.doc, this, (list) => this._section.update(list)));
  }

  get el(): HTMLElement {
    return this._section.el;
  }

  paint(): void {
    this._section.paint();
  }

  /** Quietly: the group is beside the topics, and the last list known stays. */
  async load(): Promise<void> {
    const res = await this._http.get('bookmarks', {}).catch(() => null);
    if (res?.ok) this._take(res.body.bookmarks);
  }

  dispose(): void {
    this._disposed = true;
    this._subs.dispose();
  }

  private async _change(body: Record<string, unknown>): Promise<void> {
    const res = await this._http.post('bookmarks', body).catch(() => {
      throw new Error(tr('common.reachDaemonError'));
    });
    if (!res.ok) throw new Error(typeof res.body.error === 'string' ? res.body.error : tr('common.didNotWork'));
    this._take(res.body.bookmarks);
    announceBookmarks(this.o.doc, res.body.bookmarks as FilesPanelBookmark[], this);
  }

  private _take(raw: unknown): void {
    if (!this._disposed && Array.isArray(raw)) this._section.update(raw as FilesPanelBookmark[]);
  }
}
