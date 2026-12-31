import type { IteratePanelRow, IterateSubagentItem, IterateSubagentPage } from '../../../../workbench.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import { text } from '../../services/api.js';
import { ageText } from './age.js';
import type { Topic, TopicIcons } from './types.js';

export const FINISHED_INLINE_MAX = 5;
export const SUBAGENTS_PAGE_SIZE = 20;

export interface FinishedSubagentState {
  open: boolean;
  items: IterateSubagentItem[];
  total: number;
  hasMore: boolean;
  nextCursor?: string;
  loading: boolean;
  loaded: boolean;
  loadedFinishedCount: number;
  error: boolean;
}

type FetchSubagents = (path: string) => Promise<(IterateSubagentPage & { ok?: boolean }) | undefined>;

const ROLE_LABEL: Record<IterateSubagentItem['role'], MessageKey> = {
  pick: 'topics.iterRolePick',
  worker: 'topics.iterRoleWork',
  reviewer: 'topics.iterRoleCheck',
};

export interface CompactFinishedRowOpts {
  readonly badgeLabel: string;
  readonly badgeTone?: string;
  readonly title: string;
  readonly finishedAt?: number | undefined;
  readonly depth: number;
  readonly now: number;
  readonly hint: string;
  readonly attrs: string;
  readonly active?: boolean;
}

export function managedFinishedBadge(badge: string | undefined): { readonly label: string; readonly tone: string } {
  const key = badge?.trim().toLowerCase() ?? '';
  if (!key) return { label: '', tone: '' };
  if (key === 'work' || key === 'worker') return { label: tr('topics.iterRoleWork'), tone: 'worker' };
  if (key === 'review' || key === 'reviewer') return { label: tr('topics.iterRoleCheck'), tone: 'reviewer' };
  if (key === 'pick') return { label: tr('topics.iterRolePick'), tone: 'pick' };
  if (key === 'manager') return { label: tr('topics.managedRoleManager'), tone: 'manager' };
  if (key === 'landing') return { label: tr('topics.managedRoleLanding'), tone: 'pick' };
  return { label: badge!.trim(), tone: '' };
}

export function renderCompactFinishedRowHtml(opts: CompactFinishedRowOpts): string {
  const when = opts.finishedAt ? ageText(Math.max(0, opts.now - opts.finishedAt), true) : '';
  const badgeClass = opts.badgeTone ? `wb-iter-role is-${text(opts.badgeTone)}` : 'wb-iter-role';
  const badgeHtml = opts.badgeLabel ? `<span class="${badgeClass}">${text(opts.badgeLabel)}</span>` : '';
  const activeCls = opts.active ? ' on' : '';
  return (
    `<button type="button" class="wb-iter-finished-row${activeCls}" ${opts.attrs}` +
    ` style="--depth:${opts.depth}" title="${text(opts.hint)}">` +
    `${badgeHtml}` +
    `<span class="wb-iter-finished-title">${text(opts.title)}</span>` +
    `${when ? `<span class="wb-iter-finished-age">${text(when)}</span>` : ''}` +
    `</button>`
  );
}

function emptyState(): FinishedSubagentState {
  return {
    open: false,
    items: [],
    total: 0,
    hasMore: false,
    loading: false,
    loaded: false,
    loadedFinishedCount: -1,
    error: false,
  };
}

function mergeFirstPage(fresh: readonly IterateSubagentItem[], existing: readonly IterateSubagentItem[]): IterateSubagentItem[] {
  const seen = new Set<string>();
  const out: IterateSubagentItem[] = [];
  for (const item of fresh) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  for (const item of existing) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function appendPage(existing: readonly IterateSubagentItem[], extra: readonly IterateSubagentItem[]): IterateSubagentItem[] {
  const seen = new Set(existing.map((i) => i.id));
  const out = [...existing];
  for (const item of extra) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export class IterateSubagentsStore {
  private readonly states = new Map<string, FinishedSubagentState>();

  constructor(
    private readonly fetchPage: FetchSubagents,
    private readonly onUpdate: () => void,
  ) {}

  stateOf(iterId: string): FinishedSubagentState {
    let state = this.states.get(iterId);
    if (!state) {
      state = emptyState();
      this.states.set(iterId, state);
    }
    return state;
  }

  ensureLoaded(iterId: string, expectedFinished: number): void {
    const state = this.stateOf(iterId);
    if (state.loading) return;
    if (state.loaded && state.loadedFinishedCount === expectedFinished) return;
    void this.loadFirst(iterId, expectedFinished);
  }

  toggle(iterId: string, expectedFinished: number): void {
    const state = this.stateOf(iterId);
    state.open = !state.open;
    if (state.open) this.ensureLoaded(iterId, expectedFinished);
    this.onUpdate();
  }

  loadMore(iterId: string): void {
    const state = this.stateOf(iterId);
    if (state.loading || !state.hasMore || !state.nextCursor) return;
    void this.fetchNext(iterId, state.nextCursor);
  }

  private async loadFirst(iterId: string, expectedFinished: number): Promise<void> {
    const state = this.stateOf(iterId);
    state.loading = true;
    state.error = false;
    this.onUpdate();
    try {
      const res = await this.fetchPage(`/api/iterate/subagents?id=${encodeURIComponent(iterId)}&limit=${SUBAGENTS_PAGE_SIZE}`);
      if (!res || !Array.isArray(res.items)) {
        state.error = true;
      } else {
        const hadOlderPages = state.items.length > SUBAGENTS_PAGE_SIZE;
        state.items = hadOlderPages ? mergeFirstPage(res.items, state.items) : [...res.items];
        state.total = res.total;
        if (!hadOlderPages) {
          state.hasMore = res.hasMore;
          state.nextCursor = res.nextCursor;
        } else {
          state.hasMore = state.items.length < res.total;
        }
        state.loaded = true;
        state.loadedFinishedCount = expectedFinished;
      }
    } catch {
      state.error = true;
    } finally {
      state.loading = false;
      this.onUpdate();
    }
  }

  private async fetchNext(iterId: string, cursor: string): Promise<void> {
    const state = this.stateOf(iterId);
    state.loading = true;
    state.error = false;
    this.onUpdate();
    try {
      const url = `/api/iterate/subagents?id=${encodeURIComponent(iterId)}&before=${encodeURIComponent(cursor)}&limit=${SUBAGENTS_PAGE_SIZE}`;
      const res = await this.fetchPage(url);
      if (!res || !Array.isArray(res.items)) {
        state.error = true;
      } else {
        state.items = appendPage(state.items, res.items);
        state.total = res.total;
        state.hasMore = res.hasMore && Boolean(res.nextCursor);
        state.nextCursor = res.nextCursor;
      }
    } catch {
      state.error = true;
    } finally {
      state.loading = false;
      this.onUpdate();
    }
  }
}

export function subagentRowTitle(item: IterateSubagentItem): string {
  if (item.job !== undefined) return item.title ? `#${item.job} ${item.title}` : `#${item.job}`;
  if (item.round !== undefined) {
    const roundLabel = tr('topics.iterSubagentRound', { round: item.round });
    return item.title && item.title !== '-' ? `${roundLabel} · ${item.title}` : roundLabel;
  }
  return item.title || item.id;
}

export interface RenderFinishedOpts {
  readonly iterId: string;
  readonly iterRow: IteratePanelRow | undefined;
  readonly depth: number;
  readonly expectedFinished: number;
  readonly shownChildren: readonly Topic[];
  readonly shownLiveIds: ReadonlySet<string>;
  readonly liveTopicIds: ReadonlySet<string>;
  readonly state: FinishedSubagentState;
  readonly icons: TopicIcons;
  readonly now: number;
}

export interface EffectiveFinishedOpts {
  readonly iterId: string;
  readonly iterRow: IteratePanelRow | undefined;
  readonly expectedFinished: number;
  readonly shownChildren: readonly Topic[];
  readonly state: FinishedSubagentState;
}

export function activeIterTopicIds(iterRow: IteratePanelRow | undefined): Set<string> {
  const ids = new Set<string>();
  if (!iterRow) return ids;
  if (iterRow.topics?.worker) ids.add(iterRow.topics.worker);
  if (iterRow.topics?.reviewer) ids.add(iterRow.topics.reviewer);
  if (iterRow.pick?.topic) ids.add(iterRow.pick.topic);
  for (const line of iterRow.lines ?? []) {
    if (line.topics?.worker) ids.add(line.topics.worker);
    if (line.topics?.reviewer) ids.add(line.topics.reviewer);
  }
  return ids;
}

export function isFinishedCacheCurrent(
  state: FinishedSubagentState | undefined,
  expectedFinished: number,
): state is FinishedSubagentState {
  return Boolean(state?.loaded && state.loadedFinishedCount === expectedFinished);
}

export function isTopicInFinishedHistory(
  topic: Topic,
  iterId: string,
  activeIds: ReadonlySet<string>,
  state: FinishedSubagentState | undefined,
): boolean {
  if (state?.loaded) {
    if (state.items.some((i) => i.id === topic.id)) return true;
    if (!state.hasMore) return false;
  }
  if (topic.iterate?.id !== iterId || topic.iterate.role === 'main' || topic.iterate.state !== 'over') return false;
  return !activeIds.has(topic.id);
}

export function effectiveFinishedCount(opts: EffectiveFinishedOpts): number {
  const { iterId, iterRow, expectedFinished, shownChildren, state } = opts;
  const totalFinished = state.loaded ? state.total : expectedFinished;
  if (totalFinished <= 0) return 0;
  const activeIds = activeIterTopicIds(iterRow);
  let shownFinished = 0;
  for (const child of shownChildren) {
    if (isTopicInFinishedHistory(child, iterId, activeIds, state)) shownFinished++;
  }
  return Math.max(0, totalFinished - shownFinished);
}

function finishedRowHtml(
  item: IterateSubagentItem,
  depth: number,
  isLive: boolean,
  now: number,
): string {
  const roleLabel = tr(ROLE_LABEL[item.role]);
  const titleText = subagentRowTitle(item);
  const hint = isLive ? `${roleLabel} · ${titleText}` : `${roleLabel} · ${titleText} · ${tr('topics.iterSubagentReadOnly')}`;
  return renderCompactFinishedRowHtml({
    badgeLabel: roleLabel,
    badgeTone: item.role,
    title: titleText,
    finishedAt: item.finishedAt,
    depth,
    now,
    hint,
    attrs: `data-iter-subagent="${text(item.id)}" data-iter-subagent-title="${text(titleText)}"`,
  });
}

export function renderFinishedSubagentRows(opts: RenderFinishedOpts): { readonly html: string }[] {
  const { iterId, iterRow, depth, expectedFinished, shownChildren, shownLiveIds, liveTopicIds, state, icons, now } = opts;
  const effectiveCount = effectiveFinishedCount({ iterId, iterRow, expectedFinished, shownChildren, state });
  if (effectiveCount === 0 && !state.loading) return [];

  const out: { readonly html: string }[] = [];
  const collapsedByRule = effectiveCount > FINISHED_INLINE_MAX;

  if (collapsedByRule) {
    out.push({
      html:
        `<button type="button" class="wb-iter-finished-toggle" data-iter-finished-toggle="${text(iterId)}"` +
        ` aria-expanded="${state.open ? 'true' : 'false'}" style="--depth:${depth}">` +
        `${state.open ? icons.chevronDown : icons.chevronRight}` +
        `<span>${text(tr('topics.iterFinishedToggle', { count: effectiveCount }))}</span></button>`,
    });
    if (!state.open) return out;
  }

  if (state.loading && !state.loaded) {
    out.push({
      html: `<div class="wb-iter-finished-note" style="--depth:${depth}">${text(tr('topics.iterSubagentsLoading'))}</div>`,
    });
    return out;
  }

  if (state.error && !state.items.length) {
    out.push({
      html: `<div class="wb-iter-finished-note" style="--depth:${depth}">${text(tr('topics.iterSubagentsFailed'))}</div>`,
    });
    return out;
  }

  for (const item of state.items) {
    if (shownLiveIds.has(item.id)) continue;
    out.push({ html: finishedRowHtml(item, depth, liveTopicIds.has(item.id), now) });
  }

  if (state.hasMore) {
    out.push({
      html:
        `<button type="button" class="wb-iter-finished-more" data-iter-finished-more="${text(iterId)}"` +
        ` style="--depth:${depth}"${state.loading ? ' disabled' : ''}>` +
        `${text(tr(state.loading ? 'topics.iterSubagentsLoading' : 'topics.iterSubagentsMore'))}</button>`,
    });
  }

  return out;
}
