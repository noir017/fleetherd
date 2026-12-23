import { html, nothing } from '../../base/html.js';
import { openDialog } from '../../components/index.js';
import type { PluginContext } from '../../plugins/api.js';
import {
  copyToClipboard,
  dirOf,
  fileErrorMessage,
  isInsideDir,
  isValidSegment,
  joinPath,
  sepOf,
  type FilesHttpClient,
} from './helpers.js';
import type { FilesLocationStore } from './location-store.js';
import { openNameDialog } from './name-dialog.js';
import type { FileTabRecord, FileTabStore } from './tab-store.js';
import type { FilesHttpResult, FilesPluginDeps } from './types.js';

export interface EntryRef {
  readonly host: string;
  readonly path: string;
  readonly name: string;
  readonly dir: boolean;
}

export interface EntryActionsOptions {
  readonly ctx: PluginContext;
  readonly deps: FilesPluginDeps;
  readonly doc: Document;
  readonly http: FilesHttpClient;
  readonly store: FilesLocationStore;
  readonly tabs?: FileTabStore;
  readonly openInEditor: (path: string, host: string) => void;
  /** Something changed in `dir`: list it again, wherever it is shown. */
  readonly reload: (host: string, dir: string) => Promise<void>;
}

/** What an entry's menu does to that entry, on whichever machine it is. */
export class EntryActions {
  constructor(private readonly o: EntryActionsOptions) {}

  private _t(key: string, vars?: Record<string, unknown>): string {
    return this.o.ctx.i18n.t(key, vars);
  }

  private _refusal(res: FilesHttpResult): string {
    return fileErrorMessage(this.o.ctx, res, res.body);
  }

  private async _post(route: string, body: Record<string, unknown>): Promise<FilesHttpResult> {
    try {
      return await this.o.http.post(route, body);
    } catch {
      throw new Error(this._t('common.reachDaemonError'));
    }
  }

  /** Open tabs of the entry, or of anything inside it. */
  private _tabsOf(e: EntryRef): FileTabRecord[] {
    return (this.o.tabs?.list() ?? []).filter((tab) => tab.input.host === e.host && isInsideDir(e.path, tab.input.path));
  }

  private _unsaved(e: EntryRef): string {
    const names = this._tabsOf(e)
      .filter((tab) => tab.dirty)
      .map((tab) => tab.title);
    return names.length > 0 ? this._t('files.unsavedLost', { names: names.join(', ') }) : '';
  }

  rename(e: EntryRef): void {
    const warning = this._unsaved(e);
    openNameDialog({
      title: this._t('files.renameTitle', { name: e.name }),
      label: this._t('files.nameAria'),
      value: e.name,
      stem: !e.dir,
      ...(warning ? { warning } : {}),
      confirmLabel: this._t(warning ? 'files.discardAndRename' : 'common.rename'),
      submit: (name) => this._rename(e, name),
      overlays: this.o.deps.overlays,
      doc: this.o.doc,
    });
  }

  private async _rename(e: EntryRef, name: string): Promise<void> {
    if (name === e.name) return;
    if (!isValidSegment(name)) throw new Error(this._t('files.invalidSegment'));
    const dir = dirOf(e.path);
    const to = joinPath(dir, name, sepOf(dir));
    const res = await this._post('rename', { host: e.host, from: e.path, to });
    if (!res.ok) throw new Error(this._refusal(res));
    this.o.store.moved(e.host, e.path, to);
    // A tab is one file for good, so each is closed and the file opened again where it now is.
    for (const tab of this._tabsOf(e)) {
      const now = to + tab.input.path.slice(e.path.length);
      tab.panelApi?.close();
      this.o.openInEditor(now, e.host);
    }
    await this.o.reload(e.host, dir);
  }

  remove(e: EntryRef): void {
    const warning = this._unsaved(e);
    openDialog({
      title: this._t(e.dir ? 'files.deleteFolderTitle' : 'files.deleteFileTitle'),
      body: html`${this._t('files.confirmDelete', { name: e.name })}
      ${warning ? html`<p class="fh-files-dialog-warn">${warning}</p>` : nothing}`,
      confirmLabel: this._t('common.delete'),
      danger: true,
      overlays: this.o.deps.overlays,
      doc: this.o.doc,
      onConfirm: () => this._remove(e),
    });
  }

  private async _remove(e: EntryRef): Promise<void> {
    const res = await this._post('remove', { host: e.host, path: e.path });
    if (!res.ok) throw new Error(res.body.notEmpty === true ? this._t('files.notEmpty', { name: e.name }) : this._refusal(res));
    for (const tab of this._tabsOf(e)) tab.panelApi?.close();
    this.o.store.gone(e.host, e.path);
    await this.o.reload(e.host, dirOf(e.path));
  }

  /** Asked first with `check`, so a refusal is a sentence here and not a broken download. */
  async download(e: EntryRef): Promise<void> {
    const { store, http, deps } = this.o;
    try {
      const res = await http.get('download', { host: e.host, path: e.path, check: '1' });
      if (!res.ok) {
        store.setNotice({ text: this._refusal(res), tone: 'err' });
        return;
      }
    } catch {
      store.setNotice({ text: this._t('common.reachDaemonError'), tone: 'err' });
      return;
    }
    const url = `/api/files/download?host=${encodeURIComponent(e.host)}&path=${encodeURIComponent(e.path)}`;
    if (deps.saveUrl) deps.saveUrl(url);
    else saveByLink(this.o.doc, url, e.name);
  }

  async copyPath(path: string): Promise<void> {
    const ok = await copyToClipboard(this.o.deps, path);
    this.o.store.setNotice(
      ok
        ? { text: this._t('files.copiedPath', { path }), tone: 'ok' }
        : { text: this._t('files.copyFailed'), tone: 'err' },
    );
  }

  /** The absolute path, with its machine in front when the topic's agent is on another one. */
  insertPath(e: EntryRef): void {
    const { ctx, store, deps } = this.o;
    const topic = ctx.topics.active();
    if (!topic) return;
    const at = store.topicCwd()?.host;
    deps.showComposer?.();
    ctx.topics.insertIntoComposer(topic.id, at !== undefined && at !== e.host ? `${e.host}:${e.path}` : e.path);
  }
}

function saveByLink(doc: Document, url: string, name: string): void {
  const a = doc.createElement('a');
  a.href = url;
  a.download = name;
  a.hidden = true;
  doc.body.appendChild(a);
  a.click();
  a.remove();
}
