import { randomUUID } from 'node:crypto';

import type { TopicStore } from './topics.js';
import { summaryShowsToken, type TranscriptSummary } from './transcript-summary.js';

/**
 * How many files stay downloadable, across all topics: the agent's sent files and the operator's
 * own pictures (see `submit`) share the one table.
 */
const MAX_DOWNLOADS = 200;

/**
 * Where the files this room serves from a copy of its own are kept: the operator's pictures, so the
 * message they sent can show them, and every file the agent sends (`publishCopy`).
 *
 * Injected (`useUploads`) rather than written here, so this file stays free of the disk the way it
 * is free of HTTP — `index.ts` owns the directory. Absent in a test that does not care, which then
 * renders sent pictures as names, as every message did before.
 */
export interface UploadStore {
  /**
   * Start writing one upload; returns where it will be and when it is there. `ready` never
   * rejects: a write that failed is logged by the store, and the download it backs answers 404,
   * which the page already turns into "show the name, hide the frame".
   */
  save(name: string, base64: string): { path: string; ready: Promise<void> };
  /**
   * Copy a file the agent sent; resolves with where the copy is, once all of it is there. Unlike
   * `save` this one rejects: the agent is still waiting on its `send-file`, and a file that cannot
   * be read is its error to hear, not a link that will 404.
   */
  copy(source: string): Promise<string>;
  /** Delete one the download table has let go of. Best-effort. */
  discard(path: string): void;
}

/** One file of the download table as it is kept across a restart: only a file this room wrote itself. */
export interface KeptDownload {
  token: string;
  path: string;
  name: string;
  /** When it was published (ms), which is what the retention period counts from. */
  at: number;
}

/**
 * Where the download table is kept, so the files restored transcripts show still open after a restart
 * (README "Files outlive a restart"). Injected (`useDownloads`) for the reason `UploadStore` is.
 */
export interface DownloadStore {
  /**
   * What an earlier run kept, oldest first — the order eviction depends on. The store has already
   * dropped whatever it could judge on its own: a path outside its directory, a file gone or past
   * the retention period. Never throws: a table it cannot read is an empty one.
   */
  load(): KeptDownload[];
  /**
   * After `load`: whether a file the table does not name may be deleted. False when the table could not be
   * read, and for as long as a copy of such a one, set aside by this start or an earlier one, is beside it.
   */
  intact(): boolean;
  /** Replace the kept table. Best-effort: a failure is logged by the store. */
  save(entries: KeptDownload[]): void;
}

/** How long a change to the download table is gathered before it is written (see `keepDownloads`). */
const DOWNLOADS_KEEP_MS = 1_000;

/** One entry of the download table. `ready`/`owned`/`at` only on a file this room wrote itself. */
export interface Download {
  path: string;
  name: string;
  ready?: Promise<void>;
  /** The file is ours to delete once nothing can reach it — never true of a path handed to `publish`. */
  owned?: boolean;
  /** When it was published; only an owned entry is kept across a restart, and this goes with it. */
  at?: number;
  /** The log of a run nobody was told of: the first to go. After a restart, what the message showing it says. */
  quiet?: boolean;
}

export class DownloadTable {
  readonly downloads = new Map<string, Download>();
  /** See `UploadStore`; set once by `useUploads`. */
  uploads: UploadStore | null = null;
  /** See `DownloadStore`; set once by `useDownloads`, with the timer of a write it has not had yet. */
  private downloadStore: DownloadStore | null = null;
  downloadsTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly instanceId: string,
    private readonly topics: TopicStore,
    private readonly summaries: ReadonlyMap<string, TranscriptSummary>,
    private readonly parentOf: (topicId: string) => string | undefined,
    private readonly childrenOf: (topicId: string) => string[],
    private readonly restoreViews: () => void
  ) {}

  /**
   * Register a file, and return the page-relative URL that serves it.
   *
   * The path never reaches the browser and the browser never names one: it gets an opaque
   * token this map alone can resolve. Relative (`f/<token>`, no leading slash) so the page
   * works unchanged when a reverse proxy mounts it under a sub-path.
   *
   * `upload` marks a file this room wrote itself (see `submit`, `publishCopy`): the download waits
   * for its write, and when the table lets it go nothing else can reach it, so it is deleted then.
   * A path published without it is someone else's and is never touched. Only the first kind is kept
   * across a restart (`useDownloads`).
   */
  publish(path: string, name: string, upload?: { ready: Promise<void> }, quiet = false): string {
    if (this.downloads.size >= MAX_DOWNLOADS) this.evictOldest();
    const token = randomUUID().replace(/-/g, '');
    this.downloads.set(token, { path, name, ...(upload ? { ready: upload.ready, owned: true, at: Date.now() } : {}), ...(quiet ? { quiet } : {}) });
    if (upload) this.keepDownloads();
    return `f/${token}`;
  }

  /** Let the oldest entry go, a quiet run's log before any other. */
  private evictOldest(): void {
    const oldest = this.oldestQuietFile() ?? this.downloads.keys().next().value;
    if (oldest !== undefined) this.unpublish(oldest);
  }

  private oldestQuietFile(): string | undefined {
    for (const [token, d] of this.downloads) if (d.quiet) return token;
    return undefined;
  }

  /** The files a quiet run left go with its topic: nothing else shows them, and the task keeps its log. */
  dropFilesOf(topicId: string): void {
    const summary = this.summaries.get(topicId);
    if (!summary) return;
    for (const token of summary.fileTokens.keys()) {
      if (this.downloads.get(token)?.quiet) this.unpublish(token);
    }
  }

  /** Take an entry out of the table, deleting its file when it is ours. */
  private unpublish(token: string): void {
    const gone = this.downloads.get(token);
    this.downloads.delete(token);
    if (!gone?.owned) return;
    void (gone.ready ?? Promise.resolve()).then(() => this.uploads?.discard(gone.path));
    this.keepDownloads();
  }

  /**
   * Publish a file the agent sent, from a copy taken now rather than from where it lies.
   *
   * Every other platform uploads the bytes inside `sendFile`; this one reads them when someone
   * clicks, which can be days later, and by then the path may name nothing. It names nothing at
   * once for an agent on a remote host: the daemon fetches that file into a temporary one and
   * removes it as soon as `sendFile` returns (`daemon.ts` sendAgentFile), so every such link was a
   * 404 — which a browser following a `download` link saves as `<token>.json`. A local agent's
   * `/tmp` is no better, and a report rewritten since would be served as its newer self. So the copy
   * is complete before this resolves, and like an upload it is deleted when the table lets it go.
   *
   * Without a store (a test that does not care) the path itself is published, as before.
   *
   * `quiet`: the log of a run nobody is told of. It takes no other file's place: undefined where the
   * table is full of them.
   */
  async publishCopy(path: string, name: string): Promise<string>;
  async publishCopy(path: string, name: string, quiet: boolean): Promise<string | undefined>;
  async publishCopy(path: string, name: string, quiet = false): Promise<string | undefined> {
    const noRoom = (): boolean => quiet && this.downloads.size >= MAX_DOWNLOADS && this.oldestQuietFile() === undefined;
    if (noRoom()) return undefined;
    const store = this.uploads;
    if (!store) return this.publish(path, name, undefined, quiet);
    const copy = await store.copy(path);
    if (!noRoom()) return this.publish(copy, name, { ready: Promise.resolve() }, quiet);
    store.discard(copy);
    return undefined;
  }

  resolveDownload(token: string): Download | undefined {
    return this.downloads.get(token);
  }

  /**
   * The published file `token` names, for whoever acts from `topicId`: only when that topic, a
   * topic it sits under, or one opened under it shows the file. Tokens are global to this page, so
   * without this an agent holding any link (another topic's, a log line's) could read a file no
   * conversation of its own showed.
   */
  publishedIn(topicId: string, token: string): Download | undefined {
    const entry = this.downloads.get(token);
    if (!entry) return undefined;
    const seen = new Set<string>();
    for (let t = this.parentOf(topicId); t !== undefined && !seen.has(t); t = this.parentOf(t)) {
      seen.add(t);
      if (this.shows(t, token)) return entry;
    }
    const queue = [topicId];
    for (let t = queue.shift(); t !== undefined; t = queue.shift()) {
      if (seen.has(t)) continue;
      seen.add(t);
      if (this.shows(t, token)) return entry;
      queue.push(...this.childrenOf(t));
    }
    return undefined;
  }

  /**
   * Whether a topic shows a published file: as a file the gateway posted there, or in a message the
   * person wrote (a picture they sent, a link they pasted). Never by an agent's own text — an agent
   * that printed a token it learned elsewhere would otherwise grant itself that file.
   */
  private shows(topicId: string, token: string): boolean {
    return summaryShowsToken(this.summaries.get(topicId), token);
  }

  /**
   * Where the page fetches a published file rendered for reading: the same token, under the route
   * that renders it (`server.ts` `view`) instead of the one that hands over the bytes. Here because
   * this is where `f/<token>` is minted.
   */
  viewUrl(url: string): string {
    return url.replace(/^f\//, 'view/');
  }

  useUploads(store: UploadStore): void {
    this.uploads = store;
  }

  /**
   * Take the kept download table back, and keep it from here on.
   *
   * Called once, AFTER `useUploads` and `useTranscripts`: a kept file no restored message shows is
   * deleted through the upload store, so called first it would delete every one. Survivors give their
   * restored messages the reader back (`file.view`, which `parseKept` never restores).
   */
  useDownloads(store: DownloadStore): void {
    this.downloadStore = store;
    const kept = store.load();
    const shown = this.shownTokens(kept.map((k) => k.token));
    const quiet = this.quietFiles();
    let unshown = 0;
    let over = 0;
    for (const k of kept) {
      // The store never hands one over twice; a second entry is not a reason to delete a file.
      if (this.downloads.has(k.token)) continue;
      // Not while the topic list is incomplete: the message showing it may be in a transcript nothing named.
      // Nor while a damaged table is being repaired: the token beside the file may be the mistake.
      if (this.topics.complete && store.intact() && !shown.has(k.token)) {
        this.uploads?.discard(k.path);
        unshown += 1;
        continue;
      }
      this.downloads.set(k.token, { path: k.path, name: k.name, owned: true, at: k.at, ...(quiet.has(k.token) ? { quiet: true } : {}) });
    }
    while (this.downloads.size > MAX_DOWNLOADS) {
      this.evictOldest();
      over += 1;
    }
    this.restoreViews();
    if (unshown + over > 0) {
      console.log(
        `[webui] "${this.instanceId}": kept ${this.downloads.size} file(s) from the last run; let go of ${unshown} no message shows` +
          (over ? ` and ${over} past the ${MAX_DOWNLOADS}-file table` : '')
      );
    }
    // Written back once whatever happened, so the file matches the table this run starts with.
    this.writeDownloads();
  }

  /**
   * Of `tokens`, those some message in some topic shows: `showsToken`'s rule, in one pass over every
   * message rather than one per token — a restart can hold 200 topics of 1000 messages each.
   */
  private shownTokens(tokens: string[]): Set<string> {
    const shown = new Set<string>();
    if (tokens.length === 0) return shown;
    for (const token of tokens) {
      for (const summary of this.summaries.values()) {
        if (summaryShowsToken(summary, token)) {
          shown.add(token);
          break;
        }
      }
    }
    return shown;
  }

  private quietFiles(): Set<string> {
    const out = new Set<string>();
    for (const summary of this.summaries.values()) {
      for (const token of summary.quietFileTokens.keys()) out.add(token);
    }
    return out;
  }

  /** Note that the owned part of the table changed; it is written within `DOWNLOADS_KEEP_MS`. */
  private keepDownloads(): void {
    if (!this.downloadStore || this.downloadsTimer) return;
    this.downloadsTimer = setTimeout(() => this.writeDownloads(), DOWNLOADS_KEEP_MS);
    this.downloadsTimer.unref();
  }

  writeDownloads(): void {
    if (this.downloadsTimer) clearTimeout(this.downloadsTimer);
    this.downloadsTimer = null;
    const entries: KeptDownload[] = [];
    for (const [token, d] of this.downloads) {
      if (d.owned && d.at !== undefined) entries.push({ token, path: d.path, name: d.name, at: d.at });
    }
    this.downloadStore?.save(entries);
  }
}
