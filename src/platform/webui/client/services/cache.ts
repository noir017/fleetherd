import type { Disposable } from '../base/lifecycle.js';

export interface CacheMessage {
  readonly id?: string;
  readonly _g?: number;
  readonly _local?: boolean;
  readonly [key: string]: unknown;
}

export interface CacheMeta {
  readonly epoch: number;
  readonly last?: string;
  readonly stale?: boolean;
  readonly hasMore?: boolean;
  readonly oldestSeq?: number;
}

export interface CacheCopy {
  readonly topic?: string;
  readonly msgs: readonly CacheMessage[];
  readonly epoch: number;
  readonly last: string;
  readonly stale: boolean;
  readonly hasMore?: boolean;
  readonly oldestSeq?: number;
  readonly at?: number;
}

export interface CacheVersion {
  readonly last: string;
  readonly epoch: number;
}

export interface CacheStoredRecord {
  readonly topic: string;
  readonly at: number;
  readonly json: string;
  readonly epoch?: number;
  readonly last?: string;
  readonly stale?: boolean;
  readonly hasMore?: boolean;
  readonly oldestSeq?: number;
  readonly placed?: boolean;
}

export interface CacheOpenResult {
  readonly db?: IDBDatabase;
  readonly error?: unknown;
}

export interface CachePutResult {
  stood: CacheStoredRecord | null;
}

/**
 * Shared contract injected from `src/platform/webui/cache-script.ts` (`CACHE_CORE`) at build time
 * so the page and `sw.ts` use the exact same IndexedDB schema, rotation, and freshness rules.
 */
export interface CacheCore {
  readonly STORE: string;
  readonly cacheOpen: (factory: IDBFactory) => Promise<CacheOpenResult>;
  readonly newer: (
    a: string | undefined,
    b: string | undefined,
    aEpoch?: number,
    bEpoch?: number,
  ) => boolean;
  readonly cacheRecord: (
    tId: string,
    msgs: readonly CacheMessage[],
    meta: CacheMeta,
  ) => CacheStoredRecord;
  readonly cachePut: (store: IDBObjectStore, rec: CacheStoredRecord) => CachePutResult;
  readonly cacheEvict: (store: IDBObjectStore, keep: string, all: boolean) => void;
}

export interface CacheTopicState {
  readonly synced: boolean;
  readonly stale: boolean;
  readonly lastEventId: string;
  readonly hasMore?: boolean;
  readonly oldestSeq?: number;
  readonly collectMessages: () => CacheMessage[];
}

export interface CacheServiceDeps {
  readonly core: CacheCore;
  readonly getIndexedDB?: () => IDBFactory | undefined | null;
  readonly getTopic: () => string;
  readonly getEpoch: () => number;
  readonly isSynced: () => boolean;
  readonly isStale: () => boolean;
  readonly getLastEventId: () => string;
  readonly collectScreenMessages: () => CacheMessage[];
  readonly getTopicState?: (topicId: string) => CacheTopicState | null;
  readonly getOpenTopics?: () => readonly string[];
  /** Whether this tab is the one on screen: only that one writes held copies on its own schedule. */
  readonly isVisible?: () => boolean;
  readonly saveMs?: number;
  readonly heldMs?: number;
  readonly copyTopics?: number;
  readonly copyMsgs?: number;
  readonly warn?: (msg: string, detail: unknown) => void;
}

export interface CacheService extends Disposable {
  isDbAvailable(): boolean;
  getVersion(id: string): CacheVersion | undefined;
  setVersion(id: string, version: CacheVersion): void;
  noteVersion(id: string, last: string | undefined, epoch: number | undefined): void;
  isNewer(
    a: string | undefined,
    b: string | undefined,
    aEpoch?: number,
    bEpoch?: number,
  ): boolean;
  memCopy(id: string): CacheCopy | null;
  put(id: string, msgs: readonly CacheMessage[], meta: CacheMeta): Promise<boolean>;
  /**
   * Keep a copy in memory only — a topic the stream follows with no pane showing it. It reaches
   * IndexedDB at `flushHeld`, on the held timer, when the copy leaves memory, or at `leave()`.
   */
  hold(id: string, msgs: readonly CacheMessage[], meta: CacheMeta): void;
  /** Write held copies (one, or all). Unless forced, a hidden tab keeps them for later. */
  flushHeld(id?: string, force?: boolean): void;
  /** The copy of a topic, read into memory from IndexedDB when only the database has it. */
  warm(id: string): Promise<CacheCopy | null>;
  get(id: string): Promise<CacheCopy | null>;
  peek(id: string): Promise<void>;
  drop(id: string): void;
  keepOnly(keep: Readonly<Record<string, unknown>>): void;
  forget(id: string): void;
  prune(known: Readonly<Record<string, unknown>>): void;
  liveMeta(topicId?: string): CacheMeta | null;
  keepScreen(topicId?: string): void;
  scheduleSave(topicId?: string): void;
  leave(topicId?: string): void;
}

interface StoredCopy extends CacheCopy {
  readonly topic: string;
  readonly at: number;
}

interface TxResult<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly error?: unknown;
}

const DEFAULT_SAVE_MS = 400;
const DEFAULT_HELD_MS = 10_000;
/** At least the stream's topic limit (stream-set.ts `MAX_STREAM_TOPICS`): each topic it follows lives here. */
const DEFAULT_COPY_TOPICS = 20;
const DEFAULT_COPY_MSGS = 4000;

function defaultIndexedDB(): IDBFactory | undefined {
  return typeof window !== 'undefined' ? window.indexedDB : undefined;
}

function defaultWarn(msg: string, detail: unknown): void {
  try {
    console.warn(msg, detail);
  } catch {
    // Ignore console failures in restricted environments.
  }
}

function errorDetail(why: unknown): unknown {
  if (why && typeof why === 'object' && 'message' in why) {
    const msg = (why as { readonly message?: unknown }).message;
    if (msg) return msg;
  }
  return why || 'unavailable';
}

function metaOf(c: CacheCopy): CacheMeta {
  return {
    epoch: c.epoch,
    last: c.last,
    stale: c.stale,
    ...(c.hasMore ? { hasMore: true } : {}),
    ...(c.oldestSeq ? { oldestSeq: c.oldestSeq } : {}),
  };
}

/**
 * A record's messages; null when their order cannot be trusted, and the daemon sends the topic again. Pages
 * from before `placed` could keep old messages after the newest, or at the top with holes (webui README).
 */
function messagesOf(rec: CacheStoredRecord): CacheMessage[] | null {
  let list: unknown = null;
  try {
    list = JSON.parse(rec.json);
  } catch {
    // Read as no record.
  }
  if (!Array.isArray(list)) return null;
  const msgs = list as CacheMessage[];
  if (rec.placed) return msgs;
  if (rec.hasMore) return null;
  let newest = 0;
  for (const m of msgs) {
    if (m._local || typeof m.at !== 'number') continue;
    if (m.at < newest) return null;
    newest = m.at;
  }
  return msgs;
}

export function collectCacheableMessages(
  logEl: ParentNode | null,
  dataByKey: Readonly<Record<string, CacheMessage | undefined>>,
): CacheMessage[] {
  if (!logEl) return [];
  const out: CacheMessage[] = [];
  for (let n: ChildNode | null = logEl.firstChild; n; n = n.nextSibling) {
    const el = n as Partial<Element>;
    const key = typeof el.getAttribute === 'function' ? el.getAttribute('data-k') : null;
    const msg = key ? dataByKey[key] : undefined;
    if (!msg || msg._local) continue;
    out.push(msg);
  }
  return out;
}

class CacheServiceImpl implements CacheService {
  private readonly _deps: CacheServiceDeps;
  private readonly _getIndexedDB: () => IDBFactory | undefined | null;
  private readonly _saveMs: number;
  private readonly _heldMs: number;
  private readonly _copyTopics: number;
  private readonly _copyMsgs: number;
  private readonly _warn: (msg: string, detail: unknown) => void;

  private _db: IDBDatabase | null = null;
  private _dbOff = false;
  private readonly _saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly _held = new Set<string>();
  private _heldTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly _copies: Record<string, StoredCopy> = {};
  private readonly _vers: Record<string, CacheVersion> = {};
  private _copySeq = 0;

  constructor(deps: CacheServiceDeps) {
    this._deps = deps;
    this._getIndexedDB = deps.getIndexedDB ?? defaultIndexedDB;
    this._saveMs = deps.saveMs ?? DEFAULT_SAVE_MS;
    this._heldMs = deps.heldMs ?? DEFAULT_HELD_MS;
    this._copyTopics = deps.copyTopics ?? DEFAULT_COPY_TOPICS;
    this._copyMsgs = deps.copyMsgs ?? DEFAULT_COPY_MSGS;
    this._warn = deps.warn ?? defaultWarn;
  }

  private _cacheOff(why: unknown): void {
    if (this._dbOff) return;
    this._dbOff = true;
    this._db = null;
    this._warn('[webui] local transcript cache disabled:', errorDetail(why));
  }

  isDbAvailable(): boolean {
    return !this._dbOff && Boolean(this._getIndexedDB());
  }

  private _idb(): Promise<IDBDatabase | null> {
    if (this._db) return Promise.resolve(this._db);
    if (!this.isDbAvailable()) return Promise.resolve(null);
    const factory = this._getIndexedDB();
    if (!factory) return Promise.resolve(null);
    return this._deps.core.cacheOpen(factory).then((r) => {
      if (r.db) {
        this._db = r.db;
        return this._db;
      }
      this._cacheOff(r.error);
      return null;
    });
  }

  private _tx<T>(
    mode: IDBTransactionMode,
    body: (store: IDBObjectStore) => IDBRequest<T> | null,
  ): Promise<TxResult<T | null>> {
    return this._idb().then((d) => {
      if (!d) return { ok: false };
      return new Promise<TxResult<T | null>>((resolve) => {
        let tx: IDBTransaction;
        let out: T | null = null;
        try {
          tx = d.transaction(this._deps.core.STORE, mode);
        } catch (err) {
          this._cacheOff(err);
          resolve({ ok: false });
          return;
        }
        const rq = body(tx.objectStore(this._deps.core.STORE));
        if (rq) {
          rq.onsuccess = () => {
            out = rq.result;
          };
        }
        tx.oncomplete = () => resolve({ ok: true, value: out });
        tx.onabort = () => resolve({ ok: false, error: tx.error });
        tx.onerror = () => resolve({ ok: false, error: tx.error });
      });
    });
  }

  getVersion(id: string): CacheVersion | undefined {
    return this._vers[id];
  }

  setVersion(id: string, version: CacheVersion): void {
    this._vers[id] = { last: version.last, epoch: version.epoch };
  }

  noteVersion(id: string, last: string | undefined, epoch: number | undefined): void {
    const v = this._vers[id];
    if (!v || this._deps.core.newer(last, v.last, epoch, v.epoch)) {
      this._vers[id] = { last: last || '', epoch: epoch || 0 };
    }
  }

  isNewer(
    a: string | undefined,
    b: string | undefined,
    aEpoch?: number,
    bEpoch?: number,
  ): boolean {
    return this._deps.core.newer(a, b, aEpoch, bEpoch);
  }

  private _trimCopies(): void {
    const ids = Object.keys(this._copies).sort((a, b) => {
      const ca = this._copies[a];
      const cb = this._copies[b];
      return (cb?.at ?? 0) - (ca?.at ?? 0);
    });
    let total = 0;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!id) continue;
      const entry = this._copies[id];
      if (!entry) continue;
      total += entry.msgs.length;
      if (i < this._copyTopics && (i === 0 || total <= this._copyMsgs)) continue;
      if (this._held.delete(id)) void this._write(id, entry.msgs, metaOf(entry), false);
      delete this._copies[id];
      if (!this.isDbAvailable()) delete this._vers[id];
    }
  }

  memCopy(id: string): CacheCopy | null {
    const m = this._copies[id];
    const v = this._vers[id];
    if (!m) return null;
    return !(v && this._deps.core.newer(v.last, m.last, v.epoch, m.epoch)) ? m : null;
  }

  put(id: string, msgs: readonly CacheMessage[], meta: CacheMeta): Promise<boolean> {
    const copy = this._stored(id, msgs, meta);
    const existing = this._copies[id];
    if (!existing || !this._deps.core.newer(existing.last, copy.last, existing.epoch, copy.epoch)) {
      this._copies[id] = copy;
      this._held.delete(id);
      this._trimCopies();
    }
    this.noteVersion(id, copy.last, copy.epoch);
    return this.isDbAvailable() ? this._write(id, msgs, meta, false) : Promise.resolve(false);
  }

  hold(id: string, msgs: readonly CacheMessage[], meta: CacheMeta): void {
    const copy = this._stored(id, msgs, meta);
    const existing = this._copies[id];
    if (existing && this._deps.core.newer(existing.last, copy.last, existing.epoch, copy.epoch)) return;
    this._copies[id] = copy;
    this.noteVersion(id, copy.last, copy.epoch);
    if (this.isDbAvailable()) {
      this._held.add(id);
      this._armHeld();
    }
    this._trimCopies();
  }

  flushHeld(id?: string, force = false): void {
    if (!force && !this._isVisible()) {
      if (this._held.size > 0) this._armHeld();
      return;
    }
    const ids = id === undefined ? [...this._held] : [id];
    for (const t of ids) {
      if (!this._held.delete(t)) continue;
      const c = this._copies[t];
      if (c) void this._write(t, c.msgs, metaOf(c), false);
    }
    if (this._held.size === 0) this._clearHeldTimer();
  }

  warm(id: string): Promise<CacheCopy | null> {
    const m = this.memCopy(id);
    if (m || !this.isDbAvailable()) return Promise.resolve(m);
    return this._read(id).then((r) => {
      if (!r) return null;
      const o = this._copies[id];
      if (!o || this._deps.core.newer(r.last, o.last, r.epoch, o.epoch)) {
        this._copies[id] = { ...r, topic: id, at: ++this._copySeq };
        this._trimCopies();
      }
      return this.memCopy(id);
    });
  }

  private _stored(id: string, msgs: readonly CacheMessage[], meta: CacheMeta): StoredCopy {
    return {
      topic: id,
      msgs,
      epoch: meta.epoch,
      last: meta.last || '',
      stale: Boolean(meta.stale),
      ...(meta.hasMore ? { hasMore: true } : {}),
      ...(meta.oldestSeq ? { oldestSeq: meta.oldestSeq } : {}),
      at: ++this._copySeq,
    };
  }

  private _isVisible(): boolean {
    return this._deps.isVisible ? this._deps.isVisible() : true;
  }

  private _armHeld(): void {
    if (this._heldTimer !== undefined) return;
    this._heldTimer = setTimeout(() => {
      this._heldTimer = undefined;
      this.flushHeld();
    }, this._heldMs);
  }

  private _clearHeldTimer(): void {
    if (this._heldTimer === undefined) return;
    clearTimeout(this._heldTimer);
    this._heldTimer = undefined;
  }

  get(id: string): Promise<CacheCopy | null> {
    const m = this.memCopy(id);
    if (m || !this.isDbAvailable()) return Promise.resolve(m || this._copies[id] || null);
    return this._read(id).then((r) => {
      const o = this._copies[id];
      if (o && (!r || this._deps.core.newer(o.last, r.last, o.epoch, r.epoch))) return o;
      return r;
    });
  }

  private _write(
    tId: string,
    msgs: readonly CacheMessage[],
    meta: CacheMeta,
    retried: boolean,
  ): Promise<boolean> {
    const rec = this._deps.core.cacheRecord(tId, msgs, meta);
    let written: CachePutResult | null = null;
    return this._tx<unknown>('readwrite', (store) => {
      written = this._deps.core.cachePut(store, rec);
      return null;
    }).then((r) => {
      if (r.ok) {
        if (written?.stood) {
          this.noteVersion(tId, written.stood.last, written.stood.epoch);
        }
        return true;
      }
      if (this._dbOff) return false;
      if (retried) {
        this._cacheOff(r.error || 'the write was refused twice');
        return false;
      }
      return this._tx<unknown>('readwrite', (store) => {
        this._deps.core.cacheEvict(store, tId, true);
        return null;
      }).then(() => this._write(tId, msgs, meta, true));
    });
  }

  private _read(tId: string): Promise<CacheCopy | null> {
    return this._tx<CacheStoredRecord | undefined>('readonly', (store) => store.get(tId)).then(
      (r) => {
        const v = r.ok ? r.value : null;
        const msgs = v?.json ? messagesOf(v) : null;
        if (!v || !msgs) {
          if (r.ok) this.noteVersion(tId, '', 0);
          return null;
        }
        this.noteVersion(tId, v.last, v.epoch);
        return {
          msgs,
          epoch: v.epoch || 0,
          last: v.last || '',
          stale: Boolean(v.stale),
          ...(v.hasMore ? { hasMore: true } : {}),
          ...(v.oldestSeq ? { oldestSeq: v.oldestSeq } : {}),
        };
      },
    );
  }

  peek(tId: string): Promise<void> {
    return this._tx<CacheStoredRecord | undefined>('readonly', (store) => store.get(tId)).then(
      (r) => {
        const v = r.ok && r.value && r.value.json ? r.value : null;
        const usable = v && (v.placed || messagesOf(v)) ? v : null;
        this.noteVersion(tId, usable ? usable.last : '', usable ? usable.epoch : 0);
      },
    );
  }

  drop(tId: string): void {
    this._held.delete(tId);
    void this._tx<unknown>('readwrite', (store) => {
      store.delete(tId);
      return null;
    });
  }

  keepOnly(keep: Readonly<Record<string, unknown>>): void {
    void this._tx<unknown>('readwrite', (store) => {
      const cur = store.index('at').openKeyCursor();
      cur.onsuccess = () => {
        const at = cur.result;
        if (!at) return;
        const key = String(at.primaryKey);
        if (!keep[key]) store.delete(at.primaryKey);
        at.continue();
      };
      return null;
    });
    for (const id of Object.keys(this._copies)) {
      if (!keep[id]) {
        delete this._copies[id];
        this._held.delete(id);
      }
    }
    for (const id of Object.keys(this._vers)) {
      if (!keep[id]) delete this._vers[id];
    }
  }

  forget(id: string): void {
    delete this._copies[id];
    delete this._vers[id];
    this._held.delete(id);
  }

  prune(known: Readonly<Record<string, unknown>>): void {
    for (const id of Object.keys(this._copies)) {
      if (!known[id]) {
        delete this._copies[id];
        this._held.delete(id);
      }
    }
    for (const id of Object.keys(this._vers)) {
      if (!known[id]) delete this._vers[id];
    }
  }

  liveMeta(topicId?: string): CacheMeta | null {
    const main = this._deps.getTopic();
    const topic = topicId ?? main;
    const epoch = this._deps.getEpoch();
    if (!topic || !epoch) return null;
    const state = this._paneState(topic, main);
    if (!state) return null;
    const last = state.lastEventId.startsWith(`${topic}.`) ? state.lastEventId : '';
    if (!(state.synced || last)) return null;
    return {
      epoch,
      stale: state.stale,
      last,
      ...(state.hasMore ? { hasMore: true } : {}),
      ...(state.oldestSeq ? { oldestSeq: state.oldestSeq } : {}),
    };
  }

  /**
   * What the pane showing a topic holds of it. The page-wide readings are the main pane's alone: a
   * topic no pane shows is not that one, and reading it off the main pane wrote one topic's
   * transcript under another's id.
   */
  private _paneState(topic: string, main: string): CacheTopicState | null {
    const state = this._deps.getTopicState?.(topic) ?? null;
    if (state || topic !== main) return state;
    return {
      synced: this._deps.isSynced(),
      stale: this._deps.isStale(),
      lastEventId: this._deps.getLastEventId() || '',
      collectMessages: () => this._deps.collectScreenMessages(),
    };
  }

  keepScreen(topicId?: string): void {
    const topic = topicId ?? this._deps.getTopic();
    if (!topic) return;
    const meta = this.liveMeta(topic);
    const state = meta ? this._paneState(topic, this._deps.getTopic()) : null;
    if (meta && state) void this.put(topic, state.collectMessages(), meta);
  }

  scheduleSave(topicId?: string): void {
    const topic = topicId ?? this._deps.getTopic();
    if (!topic || this._saveTimers.has(topic)) return;
    const timer = setTimeout(() => {
      this._saveTimers.delete(topic);
      this.keepScreen(topic);
    }, this._saveMs);
    this._saveTimers.set(topic, timer);
  }

  leave(topicId?: string): void {
    if (topicId) {
      const timer = this._saveTimers.get(topicId);
      if (timer !== undefined) {
        clearTimeout(timer);
        this._saveTimers.delete(topicId);
      }
      this.keepScreen(topicId);
      return;
    }
    for (const timer of this._saveTimers.values()) clearTimeout(timer);
    this._saveTimers.clear();
    const topics = this._deps.getOpenTopics
      ? [...new Set(this._deps.getOpenTopics().filter(Boolean))]
      : [this._deps.getTopic()].filter(Boolean);
    for (const id of topics) this.keepScreen(id);
    this.flushHeld(undefined, true);
  }

  dispose(): void {
    for (const timer of this._saveTimers.values()) clearTimeout(timer);
    this._saveTimers.clear();
    this._clearHeldTimer();
  }
}

export function createCacheService(deps: CacheServiceDeps): CacheService {
  return new CacheServiceImpl(deps);
}
