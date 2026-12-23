import type { FilesPanelEntry } from '../../../../workbench.js';
import { html, nothing } from '../../base/html.js';
import type { Disposable } from '../../base/lifecycle.js';
import { openDialog } from '../../components/index.js';
import { getLocale } from '../../i18n/index.js';
import type { OverlayManager } from '../../services/overlays.js';
import { joinPath, sepOf, type FilesHttpClient } from './helpers.js';
import type { FilesHttpResult, UploadTransport } from './types.js';

type T = (key: string, vars?: Record<string, unknown>) => string;

export type SameNameChoice = 'overwrite' | 'keep' | 'skip';

export interface SameNameAnswer {
  readonly choice: SameNameChoice;
  /** The same for every later file of this upload whose name is taken. */
  readonly all: boolean;
}

export interface SameNameQuestion {
  readonly name: string;
  /** What has the name is a folder: a file cannot take its place. */
  readonly isDir: boolean;
  /** What "keep both" would call the new one. */
  readonly keepAs: string;
  /** How many more of this upload's files have a taken name. */
  readonly more: number;
}

export interface UploadProgress {
  readonly name: string;
  /** From 1. */
  readonly index: number;
  readonly count: number;
  readonly loaded: number;
  readonly size: number;
}

export interface UploadSummary {
  readonly host: string;
  readonly dir: string;
  readonly done: number;
  readonly skipped: number;
  readonly failed: readonly { readonly name: string; readonly reason: string }[];
  readonly cancelled: boolean;
}

export interface UploaderOptions {
  readonly http: FilesHttpClient;
  readonly send: UploadTransport;
  readonly t: T;
  readonly errorText: (res: FilesHttpResult) => string;
  /** The largest file the daemon takes, once it is known. */
  readonly limit: () => number | undefined;
  /** Null: the person closed the question, and with it the upload. */
  readonly ask: (q: SameNameQuestion) => Promise<SameNameAnswer | null>;
  readonly onChange: () => void;
  readonly onEnd: (s: UploadSummary) => void;
}

interface Batch {
  readonly host: string;
  readonly dir: string;
  readonly files: readonly File[];
}

interface Planned {
  readonly file: File;
  name: string;
  overwrite: boolean;
}

interface Run {
  readonly batch: Batch;
  /** Names in the folder, and whether each is a folder; names this upload has taken included. */
  readonly taken: Map<string, boolean>;
  readonly failed: { name: string; reason: string }[];
  sticky: SameNameChoice | null;
  done: number;
  skipped: number;
}

/** A name nothing has: `report.pdf` → `report (1).pdf`. */
export function freeName(name: string, taken: (name: string) => boolean): string {
  const dot = name.lastIndexOf('.');
  const at = dot > 0 ? dot : name.length;
  for (let n = 1; ; n++) {
    const next = `${name.slice(0, at)} (${n})${name.slice(at)}`;
    if (!taken(next)) return next;
  }
}

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1).replace(/\.0$/, '') : Math.round(mb)} MB`;
}

/**
 * Files from the person's device to a folder, one after another. A name already there is asked
 * about before anything is sent; the daemon writes only where nothing is unless told to overwrite,
 * so a file that appeared since is asked about too, never replaced.
 */
export class Uploader implements Disposable {
  private readonly _queue: Batch[] = [];
  private _progress: UploadProgress | null = null;
  private _abort: AbortController | null = null;
  private _cancelled = false;
  private _running = false;
  private _disposed = false;

  constructor(private readonly o: UploaderOptions) {}

  get progress(): UploadProgress | null {
    return this._progress;
  }

  add(host: string, dir: string, files: readonly File[]): void {
    if (files.length === 0 || this._disposed) return;
    this._queue.push({ host, dir, files });
    if (!this._running) void this._drain();
  }

  /** Stops what is being sent and drops what is waiting. What arrived stays. */
  cancel(): void {
    this._cancelled = true;
    this._queue.length = 0;
    this._abort?.abort();
  }

  dispose(): void {
    this._disposed = true;
    this.cancel();
  }

  private async _drain(): Promise<void> {
    this._running = true;
    try {
      for (let batch = this._queue.shift(); batch && !this._disposed; batch = this._queue.shift()) {
        this._cancelled = false;
        const summary = await this._run(batch);
        this._setProgress(null);
        if (!this._disposed) this.o.onEnd(summary);
      }
    } finally {
      this._running = false;
    }
  }

  private _setProgress(p: UploadProgress | null): void {
    this._progress = p;
    if (!this._disposed) this.o.onChange();
  }

  private async _run(batch: Batch): Promise<UploadSummary> {
    const run: Run = { batch, taken: new Map(), failed: [], sticky: null, done: 0, skipped: 0 };
    const refused = await this._listNames(run);
    if (refused) {
      for (const f of batch.files) run.failed.push({ name: f.name, reason: refused });
    } else {
      const plan = await this._plan(run);
      for (let i = 0; i < plan.length && !this._cancelled; i++) await this._send(run, plan[i]!, i + 1, plan.length);
    }
    const { done, skipped, failed } = run;
    return { host: batch.host, dir: batch.dir, done, skipped, failed, cancelled: this._cancelled };
  }

  private async _listNames(run: Run): Promise<string> {
    try {
      const res = await this.o.http.get('list', { host: run.batch.host, path: run.batch.dir });
      if (!res.ok) return this.o.errorText(res);
      const entries = Array.isArray(res.body.entries) ? (res.body.entries as FilesPanelEntry[]) : [];
      for (const e of entries) run.taken.set(e.name, e.dir);
      return '';
    } catch {
      return this.o.t('common.reachDaemonError');
    }
  }

  /** Every question first, then nothing more to answer while the files go. */
  private async _plan(run: Run): Promise<Planned[]> {
    const plan: Planned[] = [];
    const mine = new Set<string>();
    const limit = this.o.limit();
    const fits = run.batch.files.filter((f) => {
      if (limit === undefined || f.size <= limit) return true;
      run.failed.push({ name: f.name, reason: this.o.t('files.uploadTooBig', { size: sizeText(f.size), max: sizeText(limit) }) });
      return false;
    });
    let more = fits.filter((f) => run.taken.has(f.name)).length;
    for (const file of fits) {
      const p: Planned = { file, name: file.name, overwrite: false };
      if (mine.has(file.name)) {
        // A phone names every photo it takes `image.jpg`: two of one upload never replace each other.
        p.name = freeName(file.name, (n) => run.taken.has(n));
      } else if (run.taken.has(file.name)) {
        more -= 1;
        const keep = await this._settle(run, p, more);
        if (this._cancelled) return [];
        if (!keep) continue;
      }
      mine.add(file.name);
      run.taken.set(p.name, false);
      plan.push(p);
    }
    return plan;
  }

  /** The person's answer for a taken name, asked for unless they gave one for all. False: not sent. */
  private async _settle(run: Run, p: Planned, more: number): Promise<boolean> {
    const isDir = run.taken.get(p.name) === true;
    const keepAs = freeName(p.file.name, (n) => run.taken.has(n));
    let choice = run.sticky;
    if (!choice || (isDir && choice === 'overwrite')) {
      const answer = await this.o.ask({ name: p.name, isDir, keepAs, more });
      if (!answer || this._disposed) {
        this._cancelled = true;
        return false;
      }
      choice = answer.choice;
      if (answer.all) run.sticky = choice;
    }
    if (choice === 'skip') {
      run.skipped += 1;
      return false;
    }
    p.overwrite = choice === 'overwrite';
    if (choice === 'keep') p.name = keepAs;
    return true;
  }

  private async _send(run: Run, p: Planned, index: number, count: number): Promise<void> {
    const { host, dir } = run.batch;
    for (;;) {
      const show = (loaded: number): void => this._setProgress({ name: p.name, index, count, loaded, size: p.file.size });
      show(0);
      this._abort = new AbortController();
      const res = await this._post(host, joinPath(dir, p.name, sepOf(dir)), p, show, this._abort.signal);
      if (this._cancelled) return;
      if (typeof res === 'string') {
        run.failed.push({ name: p.name, reason: res });
        return;
      }
      if (res.ok) {
        run.done += 1;
        return;
      }
      if (res.status !== 409) {
        run.failed.push({ name: p.name, reason: this._refusal(res) });
        return;
      }
      // Something took the name since the folder was listed.
      run.taken.set(p.name, false);
      if (!(await this._settle(run, p, 0)) || this._cancelled) return;
      run.taken.set(p.name, false);
    }
  }

  private _refusal(res: FilesHttpResult): string {
    const max = res.body.replaceLimit;
    return typeof max === 'number' ? this.o.t('files.uploadNoReplace', { max: sizeText(max) }) : this.o.errorText(res);
  }

  private async _post(
    host: string,
    path: string,
    p: Planned,
    onProgress: (loaded: number) => void,
    signal: AbortSignal,
  ): Promise<FilesHttpResult | string> {
    const q = `host=${encodeURIComponent(host)}&path=${encodeURIComponent(path)}${p.overwrite ? '&overwrite=1' : ''}`;
    try {
      const { status, body } = await this.o.send(`/api/files/upload?${q}`, p.file, onProgress, signal);
      return { ok: status >= 200 && status < 300 && body.ok !== false, status, body };
    } catch {
      return this.o.t('files.uploadBroke');
    }
  }
}

/** `fetch` tells nothing of how much of a body has gone, so this is an XHR. */
export const xhrUpload: UploadTransport = (url, file, onProgress, signal) =>
  new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', url);
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.setRequestHeader('X-Fleetherd-Locale', getLocale());
    x.upload.addEventListener('progress', (ev) => onProgress(ev.loaded));
    x.addEventListener('load', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(x.responseText) as Record<string, unknown>;
      } catch {
        // Not ours (a proxy's page): the status says enough.
      }
      resolve({ status: x.status, body });
    });
    x.addEventListener('error', () => reject(new Error('network')));
    x.addEventListener('abort', () => reject(new Error('aborted')));
    signal.addEventListener('abort', () => x.abort());
    x.send(file);
  });

/** The browser's own file picker. Must run inside the click that asked for it. */
export function pickFiles(doc: Document, onPick: (files: readonly File[]) => void): void {
  const input = doc.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  input.addEventListener('change', () => {
    onPick([...(input.files ?? [])]);
    input.remove();
  });
  input.addEventListener('cancel', () => input.remove());
  doc.body.appendChild(input);
  input.click();
}

export function askSameName(
  q: SameNameQuestion,
  o: { readonly t: T; readonly overlays?: OverlayManager; readonly doc?: Document },
): Promise<SameNameAnswer | null> {
  const { t } = o;
  const choices: SameNameChoice[] = q.isDir ? ['keep', 'skip'] : ['overwrite', 'keep', 'skip'];
  const labels: Record<SameNameChoice, string> = {
    overwrite: t('files.sameOverwrite'),
    keep: t('files.sameKeep', { name: q.keepAs }),
    skip: t('files.sameSkip'),
  };
  let choice: SameNameChoice = 'keep';
  let all = false;
  return new Promise((resolve) => {
    openDialog({
      title: t(q.isDir ? 'files.sameFolderTitle' : 'files.sameTitle', { name: q.name }),
      className: 'fh-files-same',
      confirmLabel: t('files.sameGo'),
      cancelLabel: t('files.uploadCancel'),
      overlays: o.overlays,
      doc: o.doc,
      body: html`<div class="fh-files-same-choices" role="radiogroup">
          ${choices.map(
            (c) => html`<label>
              <input
                type="radio"
                name="fh-files-same"
                value=${c}
                ?checked=${c === 'keep'}
                @change=${() => {
                  choice = c;
                }}
              />
              <span>${labels[c]}</span>
            </label>`,
          )}
        </div>
        ${q.more > 0
          ? html`<label class="fh-files-same-all">
              <input
                type="checkbox"
                @change=${(ev: Event) => {
                  all = (ev.target as HTMLInputElement).checked;
                }}
              />
              <span>${t('files.sameAll', { count: q.more })}</span>
            </label>`
          : nothing}`,
      onClose: (confirmed) => resolve(confirmed ? { choice, all } : null),
    });
  });
}
