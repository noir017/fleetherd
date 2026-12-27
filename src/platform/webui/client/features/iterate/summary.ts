import type { PauseWhy } from '../../../../../core/iterate.js';
import type { IteratePanelDetail, IteratePanelRow } from '../../../../workbench.js';

export const ITERATE_FILTERS = ['all', 'needs', 'running', 'paused'] as const;
export type IterateFilter = (typeof ITERATE_FILTERS)[number];

interface AttentionBase {
  readonly key: string;
  /** 0 for immediate decisions/blockers, 1 for finished jobs waiting to be accepted. */
  readonly priority: 0 | 1;
  /** How many individual pending items this entry represents. */
  readonly count: number;
  readonly at?: number;
}

export type AttentionItem =
  | (AttentionBase & { readonly kind: 'ask'; readonly askId: number; readonly question: string; readonly direction?: true })
  | (AttentionBase & { readonly kind: 'blocked'; readonly job: number; readonly title: string; readonly note?: string })
  | (AttentionBase & { readonly kind: 'pause'; readonly why: PauseWhy; readonly note?: string })
  | (AttentionBase & { readonly kind: 'stopped' })
  | (AttentionBase & { readonly kind: 'waiting' });

export interface AttentionGroup {
  readonly row: IteratePanelRow;
  readonly items: readonly AttentionItem[];
  readonly todoCount: number;
  readonly priority: 0 | 1;
  readonly earliestAt?: number;
}

export interface IterateListSummary {
  readonly counts: Readonly<Record<IterateFilter, number>>;
  readonly groups: readonly AttentionGroup[];
  readonly totalItems: number;
  readonly earliestAt?: number;
}

function collectBlocked(row: IteratePanelRow): Map<number, { n: number; title: string; at: number; note?: string }> {
  const map = new Map<number, { n: number; title: string; at: number; note?: string }>();
  if (row.held) map.set(row.held.n, { ...row.held });
  for (const b of row.blocked ?? []) {
    const prev = map.get(b.n);
    if (!prev) map.set(b.n, { ...b });
    else map.set(b.n, { n: b.n, title: prev.title || b.title, at: Math.min(prev.at, b.at), ...(prev.note || b.note ? { note: prev.note ?? b.note } : {}) });
  }
  return map;
}

function earliest(values: ReadonlyArray<number | undefined>): number | undefined {
  let min: number | undefined;
  for (const v of values) {
    if (v !== undefined && (min === undefined || v < min)) min = v;
  }
  return min;
}

function askAttention(row: IteratePanelRow): AttentionItem[] {
  return row.asks.map((ask) => ({
    kind: 'ask',
    key: `ask:${ask.id}`,
    priority: 0,
    count: 1,
    at: ask.at,
    askId: ask.id,
    question: ask.question,
    ...(ask.direction ? { direction: true as const } : {}),
  }));
}

function pauseAttention(row: IteratePanelRow): AttentionItem | undefined {
  const pause = row.status === 'paused' ? row.pause : undefined;
  if (!pause || pause.why === 'person') return undefined;
  if (pause.why === 'shelf' && row.waiting > 0) return undefined;
  if (pause.why === 'main' && row.asks.length > 0) return undefined;
  return {
    kind: 'pause',
    key: `pause:${pause.why}`,
    priority: 0,
    count: 1,
    at: pause.at,
    why: pause.why,
    ...(pause.note ? { note: pause.note } : {}),
  };
}

/**
 * Human-actionable items for one iteration, deduplicated so a single stall is never counted twice
 * and auto-recoverable waits (quota, hours, machine, retry, quiet, queue, etc.) are excluded.
 */
export function attentionItems(row: IteratePanelRow): AttentionItem[] {
  const items: AttentionItem[] = askAttention(row);
  const blocked = collectBlocked(row);
  for (const b of blocked.values()) {
    items.push({
      kind: 'blocked',
      key: `job:${b.n}`,
      priority: 0,
      count: 1,
      at: b.at,
      job: b.n,
      title: b.title,
      ...(b.note ? { note: b.note } : {}),
    });
  }
  const pauseItem = pauseAttention(row);
  if (pauseItem) items.push(pauseItem);
  if (row.status === 'running' && row.wait?.why === 'stopped') {
    items.push({
      kind: 'stopped',
      key: 'stopped',
      priority: 0,
      count: 1,
      ...(row.item ? { at: row.item.since } : {}),
    });
  }
  const remainingWaiting = Math.max(0, row.waiting - blocked.size);
  if (remainingWaiting > 0) {
    items.push({
      kind: 'waiting',
      key: 'waiting',
      priority: 1,
      count: remainingWaiting,
      ...(row.waitingAt !== undefined ? { at: row.waitingAt } : {}),
    });
  }
  return items.sort((a, b) => a.priority - b.priority || (a.at ?? Infinity) - (b.at ?? Infinity));
}

export function rowMatchesFilter(row: IteratePanelRow, filter: IterateFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'needs':
      return attentionItems(row).length > 0;
    case 'running':
      return row.status === 'running';
    case 'paused':
      return row.status === 'paused';
    default: {
      const _exhaustive: never = filter;
      return _exhaustive;
    }
  }
}

export function summarizeIterations(rows: readonly IteratePanelRow[]): IterateListSummary {
  const groups: Array<AttentionGroup & { readonly index: number }> = [];
  let running = 0;
  let paused = 0;
  let totalItems = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.status === 'running') running++;
    if (row.status === 'paused') paused++;
    const items = attentionItems(row);
    if (items.length === 0) continue;
    const todoCount = items.reduce((sum, item) => sum + item.count, 0);
    totalItems += todoCount;
    const earliestAt = earliest(items.map((item) => item.at));
    groups.push({
      row,
      items,
      todoCount,
      priority: items.some((item) => item.priority === 0) ? 0 : 1,
      ...(earliestAt !== undefined ? { earliestAt } : {}),
      index: i,
    });
  }
  groups.sort((a, b) => a.priority - b.priority || (a.earliestAt ?? Infinity) - (b.earliestAt ?? Infinity) || a.index - b.index);
  const earliestAt = earliest(groups.map((g) => g.earliestAt));
  return {
    counts: { all: rows.length, needs: groups.length, running, paused },
    groups,
    totalItems,
    ...(earliestAt !== undefined ? { earliestAt } : {}),
  };
}

/** Check against fresh detail before navigating so items already handled on another device are never re-opened. */
export function isAttentionItemStillPending(detail: IteratePanelDetail, item: AttentionItem): boolean {
  switch (item.kind) {
    case 'ask':
      return detail.asks.some((a) => a.id === item.askId);
    case 'blocked':
      return detail.shelf.some((i) => i.n === item.job && (i.state === 'waiting' || i.state === 'blocked')) || detail.row.held?.n === item.job;
    case 'waiting':
      return detail.shelf.some((i) => i.state === 'waiting' || i.state === 'blocked');
    case 'pause':
      return detail.row.status === 'paused' && detail.row.pause?.why === item.why;
    case 'stopped':
      return detail.row.status === 'running' && detail.row.wait?.why === 'stopped';
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}
