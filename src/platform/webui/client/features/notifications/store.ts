import { Emitter, type Event } from '../../base/event.js';
import { type Disposable } from '../../base/lifecycle.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import type { NotificationGroup, NotificationSource } from './types.js';

export const SEEN_STORAGE_KEY = 'notifications_seen_v1';

export interface NotificationsSnapshot {
  readonly groups: readonly NotificationGroup[];
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return tr('common.networkError');
}

function readSeen(raw: unknown): Set<string> | null {
  if (!Array.isArray(raw)) return null;
  return new Set(raw.filter((id): id is string => typeof id === 'string'));
}

/**
 * What every source answered last, and which items this device has shown. Seen is kept by item id,
 * not time — a search counts as unread only half an hour after it was made, so it can turn up older
 * than one already seen — and only for the items still listed, so it stays as short as the list.
 * The first load takes everything already there as seen: a page opened for the first time does not
 * start with a badge for the whole backlog.
 */
export class NotificationsStore implements Disposable {
  private readonly _ctx: PluginContext;
  private readonly _sources: readonly NotificationSource[];
  private readonly _bySource = new Map<string, readonly NotificationGroup[]>();
  private readonly _onDidChange = new Emitter<void>();
  private _seen: Set<string> | null;
  private _loaded = false;
  private _loading = false;
  private _error: string | null = null;
  private _inFlight: Promise<void> | null = null;
  private _loadedAt = 0;
  private _disposed = false;

  readonly onDidChange: Event<void> = this._onDidChange.event;

  constructor(ctx: PluginContext, sources: readonly NotificationSource[]) {
    this._ctx = ctx;
    this._sources = sources;
    this._seen = readSeen(ctx.storage.get<unknown>(SEEN_STORAGE_KEY));
  }

  snapshot(): NotificationsSnapshot {
    return { groups: this.groups(), loaded: this._loaded, loading: this._loading, error: this._error };
  }

  groups(): NotificationGroup[] {
    const out: NotificationGroup[] = [];
    for (const source of this._sources) {
      for (const group of this._bySource.get(source.id) ?? []) {
        if (group.items.length > 0) out.push(group);
      }
    }
    return out;
  }

  /** The ids seen so far — a copy, so a view can hold the set it opened on — or null before the first load. */
  seen(): ReadonlySet<string> | null {
    return this._seen ? new Set(this._seen) : null;
  }

  unseenCount(): number {
    if (!this._seen) return 0;
    let n = 0;
    for (const id of this._ids()) if (!this._seen.has(id)) n++;
    return n;
  }

  /** Milliseconds since the last load finished, or Infinity before the first. */
  age(now: number): number {
    return this._loadedAt ? now - this._loadedAt : Number.POSITIVE_INFINITY;
  }

  load(): Promise<void> {
    if (this._disposed) return Promise.resolve();
    if (this._inFlight) return this._inFlight;
    this._loading = true;
    this._emit();
    const task = Promise.allSettled(this._sources.map((s) => s.load(this._ctx.api))).then((results) => {
      this._inFlight = null;
      if (this._disposed) return;
      let failure: string | null = null;
      let answered = results.length === 0;
      for (let i = 0; i < results.length; i++) {
        const result = results[i]!;
        if (result.status === 'fulfilled') {
          this._bySource.set(this._sources[i]!.id, result.value);
          answered = true;
        } else {
          failure = errorMessage(result.reason);
        }
      }
      this._loading = false;
      this._error = failure;
      if (answered) {
        this._loaded = true;
        this._loadedAt = Date.now();
        if (!this._seen) this._setSeen(this._ids());
      }
      this._emit();
    });
    this._inFlight = task;
    return task;
  }

  markSeen(): void {
    if (!this._loaded) return;
    const next = new Set(this._ids());
    const seen = this._seen;
    if (seen && seen.size === next.size && [...next].every((id) => seen.has(id))) return;
    this._setSeen([...next]);
    this._emit();
  }

  clearError(): void {
    if (this._error === null) return;
    this._error = null;
    this._emit();
  }

  dispose(): void {
    this._disposed = true;
    this._onDidChange.dispose();
  }

  private _ids(): string[] {
    const ids: string[] = [];
    for (const group of this.groups()) for (const item of group.items) ids.push(item.id);
    return ids;
  }

  private _setSeen(ids: readonly string[]): void {
    this._seen = new Set(ids);
    this._ctx.storage.set(SEEN_STORAGE_KEY, [...this._seen]);
  }

  private _emit(): void {
    if (!this._disposed) this._onDidChange.fire();
  }
}
