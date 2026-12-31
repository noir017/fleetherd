import { mergeBoard, type Api, type Board, type Decision, type HistoryItem, type MemoryListResult, type Summary } from './api.js';

export interface HistoryCache {
  readonly seq: number;
  readonly items: readonly HistoryItem[];
  readonly next?: number;
}

export interface TimedEntry<T> {
  readonly seq: number;
  readonly data: T;
}

const inflight = new Map<string, Promise<unknown>>();
let owner: Api | undefined;

/** Reset in-memory caches if a new Api instance is used (keeps unit tests isolated; browser has one Api per page). */
export function bindApi(api: Api): void {
  if (owner && owner !== api) {
    memo.list = undefined;
    memo.boards.clear();
    memo.boardAt.clear();
    memo.settings.clear();
    memo.history.clear();
    memo.usage.clear();
    memo.memory.clear();
    memo.createMeta = undefined;
    memo.createMetaAt = 0;
    memo.decisions = undefined;
    memo.decisionsAt = 0;
    inflight.clear();
  }
  owner = api;
}

function dedup<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const cur = inflight.get(key) as Promise<T> | undefined;
  if (cur) return cur;
  const p = fn().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/**
 * What the page last showed, for the life of the page: a view opened again draws this at once and then reads
 * again. It is in memory only, so it never outlives the signed-in page that read it.
 */
export const memo = {
  list: undefined as Summary[] | undefined,
  boards: new Map<string, Board>(),
  boardAt: new Map<string, number>(),
  settings: new Map<string, TimedEntry<unknown>>(),
  history: new Map<string, HistoryCache>(),
  usage: new Map<string, TimedEntry<unknown>>(),
  memory: new Map<string, TimedEntry<MemoryListResult>>(),
  createMeta: undefined as unknown,
  createMetaAt: 0,
  decisions: undefined as Decision[] | undefined,
  decisionsAt: 0,
  dedup,
};

/** Fetch a board (incrementally when cached and not forced full), deduplicating concurrent calls for the same id. */
export function fetchBoard(api: Api, id: string, opts?: { full?: boolean }): Promise<Board> {
  bindApi(api);
  const prev = opts?.full ? undefined : memo.boards.get(id);
  const key = opts?.full ? `board:full:${id}` : `board:${id}`;
  return dedup(key, async () => {
    const raw = await api.board(id, prev?.seq);
    const merged = mergeBoard(prev, raw);
    memo.boards.set(id, merged);
    memo.boardAt.set(id, Date.now());
    return merged;
  });
}

export function fetchSettings<T>(api: Api, id: string, seq: number, force = false): Promise<T | undefined> {
  bindApi(api);
  const hit = memo.settings.get(id);
  if (!force && hit && hit.seq === seq) return Promise.resolve(hit.data as T);
  return dedup(`settings:${id}`, async () => {
    const data = await api.optional<T>('ui.iteration.settings.get', { iteration: id });
    if (data !== undefined) memo.settings.set(id, { seq, data });
    return data;
  });
}

export function fetchHistoryFirst(api: Api, id: string, seq: number, force = false): Promise<{ items: HistoryItem[]; next?: number } | undefined> {
  bindApi(api);
  const hit = memo.history.get(id);
  if (!force && hit && hit.seq === seq) return Promise.resolve({ items: [...hit.items], ...(hit.next !== undefined ? { next: hit.next } : {}) });
  return dedup(`history:${id}`, async () => {
    const res = await api.optional<{ items: HistoryItem[]; next?: number }>('ui.iteration.history.list', { iteration: id, limit: 50 });
    if (res) memo.history.set(id, { seq, items: res.items, ...(res.next !== undefined ? { next: res.next } : {}) });
    return res;
  });
}

export function fetchUsage<T>(api: Api, id: string, seq: number, force = false): Promise<T | undefined> {
  bindApi(api);
  const hit = memo.usage.get(id);
  if (!force && hit && hit.seq === seq) return Promise.resolve(hit.data as T);
  return dedup(`usage:${id}`, async () => {
    const data = await api.optional<T>('ui.iteration.usage', { iteration: id });
    if (data !== undefined) memo.usage.set(id, { seq, data });
    return data;
  });
}

export function fetchMemoryDefault(api: Api, id: string, seq: number, force = false): Promise<MemoryListResult | undefined> {
  bindApi(api);
  const hit = memo.memory.get(id);
  if (!force && hit && hit.seq === seq) return Promise.resolve(hit.data);
  return dedup(`memory:${id}`, async () => {
    const data = await api.optional<MemoryListResult>('ui.iteration.memory.list', { iteration: id });
    if (data !== undefined) memo.memory.set(id, { seq, data });
    return data;
  });
}

export function fetchCreateMeta<T>(api: Api): Promise<T> {
  bindApi(api);
  return dedup('create:meta', async () => {
    const data = await api.call<T>('ui.create.meta');
    memo.createMeta = data;
    memo.createMetaAt = Date.now();
    return data;
  });
}

export function fetchCreateMetaOptional<T>(api: Api, force = false): Promise<T | undefined> {
  bindApi(api);
  if (!force && memo.createMeta !== undefined) return Promise.resolve(memo.createMeta as T);
  return dedup('create:meta:opt', async () => {
    const data = await api.optional<T>('ui.create.meta', {});
    if (data !== undefined) {
      memo.createMeta = data;
      memo.createMetaAt = Date.now();
    }
    return data;
  });
}

export function fetchDecisions(api: Api): Promise<{ items: Decision[]; seq?: number } | undefined> {
  bindApi(api);
  return dedup('decisions:list', async () => {
    const res = await api.decisions();
    if (res) {
      memo.decisions = res.items;
      memo.decisionsAt = Date.now();
    }
    return res;
  });
}
