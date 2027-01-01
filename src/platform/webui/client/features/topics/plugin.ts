import { addDisposableListener } from '../../base/dom.js';
import { DisposableStore } from '../../base/lifecycle.js';
import {
  createActionBar,
  createFilterBar,
  createSidebarActionBarHost,
  openConfirmDialog,
  type ActionBarController,
  type ActionItem,
  type FilterBarController,
  type FilterBarGroup as ComponentFilterBarGroup,
  type FilterBarOption as ComponentFilterBarOption,
  type SidebarActionBarHost,
  type SidebarActionBarVisibilityApi,
} from '../../components/index.js';
import {
  attachListNavigation,
  type DomListBatchAction,
  type DomListNavigationController,
} from '../../components/list/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import {
  definePlugin,
  type MenuItem,
  type MenuLocation,
  type PluginContext,
  type TopicInfo,
  type ViewContribution,
  type WebuiPlugin,
} from '../../plugins/api.js';
import type { ContributionRegistry, ResolvedMenuItem } from '../../plugins/registry.js';
import { text } from '../../services/api.js';
import type { OverlayManager } from '../../services/overlays.js';
import { StarredFiles, type StarredFilesDeps } from './starred-files.js';
import { displayParents } from './group.js';
import {
  effectiveFinishedCount,
  FINISHED_INLINE_MAX,
  IterateSubagentsStore,
  managedFinishedBadge,
  renderCompactFinishedRowHtml,
  renderFinishedSubagentRows,
  SUBAGENTS_PAGE_SIZE,
} from './iterate-subagents.js';
import { createTopicPrefetcher, type TopicPrefetchDeps, type TopicPrefetcher } from './prefetch.js';
import {
  createTopicRowInteraction,
  resolveTopicIcons,
  resolveTopicIconSvg,
  wbTopicRowHtml,
  type TopicRowInteractionController,
} from './topic-row-list.js';
import {
  buildTabForest,
  buildTopicFilterGroups,
  buildTopicForest,
  buildTopicRows,
  countWaiting,
  isDraftTopic,
  isManagedCollapsed,
  isManagedFinished,
  isOlderProposal,
  listSection,
  NEEDS_WHAT,
  needsYou,
  nextWaiting,
  runOwners,
  subtreeOf,
  toMarkRead,
} from './tree.js';
import { TypedSearch } from '../../services/usage-event.js';
import type {
  FilterBarGroup,
  ListSection,
  ListView,
  OlderProposals,
  Topic,
  TopicForest,
  TopicIcons,
  TopicRowsResult,
} from './types.js';

export type TopicsPluginTab = 'topics' | 'starred';

/** Starred topics are a view of their own, with their own button beside Topics. */
export const STARRED_VIEW_ID = 'starred';

type TopicsPanelComponent = ReturnType<ViewContribution['component']>;

export interface TopicsPluginDeps {
  readonly doc?: Document;
  readonly win?: Window;
  readonly instanceId?: string;
  readonly overlays?: OverlayManager;
  readonly registry?: Pick<ContributionRegistry, 'listMenuGroups' | 'refreshActivityBadges'>;
  readonly getMenuGroups?: (where: MenuLocation, target: unknown) => readonly (readonly ResolvedMenuItem[])[];
  readonly refreshActivityBadges?: () => void;
  readonly getIcons?: () => Partial<TopicIcons>;
  readonly getTopics?: () => readonly Topic[];
  /** Full unfiltered gateway topic list (including hidden `over` topics still present on the gateway). */
  readonly getAllTopics?: () => readonly Topic[];
  readonly getActiveTopicId?: () => string;
  /** The topics in front of the person now (ListView.onScreen); the active one when absent. */
  readonly getOnScreen?: () => readonly string[];
  readonly unreadOf?: (t: Topic) => number;
  readonly needsRead?: (t: Topic) => boolean;
  readonly offSince?: (host: string) => number;
  readonly offTitle?: (host: string) => string;
  readonly onSelectTopic?: (id: string) => void;
  /** Open an iteration sub-agent topic (live topic if still present, otherwise read-only history). */
  readonly onOpenIterateSubagent?: (id: string, title?: string) => void;
  /** Open a topic at what it waits on: the end of its transcript, whatever the scroll was left at. */
  readonly onGoToWaiting?: (id: string) => void;
  readonly canOpenInNewTab?: () => boolean;
  readonly canOpenInNewWindow?: () => boolean;
  readonly onOpenInNewWindow?: (id: string) => void;
  readonly onCreateTopic?: () => void | Promise<unknown>;
  readonly onStarTopic?: (id: string, nextStarred: boolean) => void | Promise<void>;
  readonly onCopyTopicRef?: (id: string) => void | Promise<void>;
  readonly onForkTopic?: (id: string) => void | Promise<void>;
  readonly onPromoteTopic?: (id: string) => void | Promise<void>;
  readonly onEndTopic?: (id: string) => void | Promise<void>;
  readonly onDeleteTopic?: (id: string) => void | Promise<void>;
  /** Throw away a new topic the server has not opened yet (a row `isDraftTopic` says is one). */
  readonly onDiscardDraft?: (key: string) => void;
  readonly onMarkAllRead?: (list: readonly Topic[]) => void | Promise<void>;
  readonly onClearUnstarred?: () => void | Promise<void>;
  readonly prefetchDeps?: Omit<TopicPrefetchDeps, 'doc' | 'getActiveTopic' | 'getTopics' | 'topicById' | 'now'>;
  readonly confirmFn?: (message: string) => boolean;
  readonly alertFn?: (message: string) => void;
  readonly copyText?: (value: string) => void | Promise<void>;
  /** The file window is on: its bookmarks are listed under the starred topics. */
  readonly files?: StarredFilesDeps;
  readonly now?: () => number;
}

function asElement(target: EventTarget | null): Element | null {
  return target && typeof (target as Element).closest === 'function' ? (target as Element) : null;
}

/** A topic the server has: every row action but a draft's Discard needs one. */
function isTopicTarget(target: unknown): target is Topic {
  return Boolean(target && typeof target === 'object' && typeof (target as Topic).id === 'string') && !isDraftTopic(target);
}

function toTopic(info: TopicInfo): Topic {
  return info as unknown as Topic;
}

function resolveIcons(deps: TopicsPluginDeps): TopicIcons {
  return resolveTopicIcons(deps.getIcons?.());
}

function mapFilterGroups(
  groups: readonly FilterBarGroup[],
  icons: TopicIcons,
): ComponentFilterBarGroup[] {
  return groups.map((g) => ({
    id: g.id,
    label: g.label,
    pinned: g.pinned,
    options: g.options.map((o): ComponentFilterBarOption => ({
      value: o.value,
      label: o.label,
      short: o.short,
      icon: resolveTopicIconSvg(icons, o.icon),
      count: o.count,
    })),
  }));
}

interface TopicsRuntime {
  readonly ctx: PluginContext;
  readonly deps: TopicsPluginDeps;
  readonly doc: Document;
  readonly win: Window;
  readonly nowFn: () => number;
  readonly confirmFn?: (message: string) => boolean;
  readonly alertFn: (message: string) => void;
  topics: Topic[];
  activeTopicId: string;
  folded: Record<string, boolean>;
  readonly views: Set<TopicsViewInstance>;
  getIcons(): TopicIcons;
  getTopics(): readonly Topic[];
  getActiveTopicId(): string;
  topicById(id: string): Topic | null;
  view(): ListView;
  getFullForest(): TopicForest;
  olderOpen: boolean;
  managedCollapsedOpen: Record<string, boolean>;
  managedCollapsedLimit: Record<string, number>;
  readonly iterSubagents: IterateSubagentsStore;
  toggleFold(topicId: string): void;
  paintAll(): void;
  refreshLocale(): void;
  refreshBadges(): void;
  openTopic(id: string): void;
  getMenuGroups(where: MenuLocation, target: unknown): readonly (readonly ResolvedMenuItem[])[];
  schedulePrefetch(): void;
}

interface TopicsViewInstance extends TopicsPanelComponent {
  paint(): void;
  refreshLocale(): void;
}

function readFoldedMap(ctx: PluginContext): Record<string, boolean> {
  const stored = ctx.storage.get<unknown>('folded');
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

function buildToolbarActions(
  rt: TopicsRuntime,
  fullForest: TopicForest,
  tab: TopicsPluginTab,
): ActionItem[] {
  const icons = rt.getIcons();
  const view = rt.view();
  const needsRead = rt.deps.needsRead ?? ((t: Topic) => needsYou(t, view));
  const stars = fullForest.visible.some((v) => v.starred);
  const toRead = toMarkRead(fullForest, view).filter(needsRead).length;
  const readTitle = toRead
    ? tr(toRead === 1 ? 'sidebar.markAllReadTopics' : 'sidebar.markAllReadTopicsPlural', { count: toRead })
    : tr('sidebar.markAllReadNone');
  const clearLabel = stars ? tr('sidebar.clearUnstarredTopics') : tr('sidebar.clearAllTopics');

  const items: ActionItem[] = [
    {
      id: 'topics.new',
      icon: icons.plus,
      title: tr('sidebar.newTopic'),
      ariaLabel: tr('sidebar.newTopic'),
      variant: 'ghost',
      onClick: () => {
        void rt.ctx.commands.execute('topics.new');
      },
    },
    {
      id: 'topics.markAllRead',
      icon: icons.check,
      title: readTitle,
      ariaLabel: tr('sidebar.markAllRead'),
      variant: 'ghost',
      disabled: toRead === 0,
      onClick: () => {
        void rt.ctx.commands.execute('topics.markAllRead');
      },
    },
  ];
  if (tab !== 'starred') {
    items.push({
      id: 'topics.clearUnstarred',
      icon: icons.trash,
      title: clearLabel,
      ariaLabel: clearLabel,
      variant: 'ghost',
      onClick: () => {
        void rt.ctx.commands.execute('topics.clearUnstarred');
      },
    });
  }
  return items;
}

function renderEmptyTopicsHtml(filtering: boolean, tab: TopicsPluginTab): string {
  if (filtering) {
    return (
      `<div class="topics-empty"><span>${text(tr('sidebar.noMatchingTopics'))}</span>` +
      `<button type="button" class="fb-clear" data-filter-clear="1">${text(tr('common.clear'))}</button></div>`
    );
  }
  if (tab === 'starred') {
    return `<div class="topics-empty"><span>${text(tr('sidebar.noStarredTopics'))}</span></div>`;
  }
  return '';
}

async function confirmAction(
  rt: TopicsRuntime,
  opts: {
    readonly title: string;
    readonly body: string;
    readonly confirmLabel: string;
    readonly danger?: boolean;
    readonly fallbackMessage?: string;
  },
): Promise<boolean> {
  if (rt.confirmFn) {
    return rt.confirmFn(opts.fallbackMessage ?? opts.title);
  }
  return openConfirmDialog({
    title: opts.title,
    body: opts.body,
    confirmLabel: opts.confirmLabel,
    cancelLabel: tr('common.cancel'),
    danger: opts.danger,
    overlays: rt.deps.overlays,
    doc: rt.doc,
  });
}

const SECTION_TITLE: Readonly<Record<ListSection, MessageKey>> = {
  pinned: 'topics.groupPinned',
  decide: 'topics.groupDecide',
  failed: 'topics.groupFailed',
  review: 'topics.groupReview',
  new: 'topics.groupNew',
  running: 'topics.groupRunning',
  idle: 'topics.groupIdle',
  iterate: 'topics.groupIterate',
  stopped: 'topics.groupStopped',
};

/** The sections whose heading says how many are in it. */
const COUNTED: ReadonlySet<ListSection> = new Set<ListSection>(['decide', 'failed', 'review', 'running', 'iterate']);

/** How many rows each counted section holds; proposals under the "older" fold are on its own line. */
function countSections(painted: TopicRowsResult, view: ListView): Map<ListSection, number> {
  const counts = new Map<ListSection, number>();
  for (const row of painted.rows) {
    if (row.depth > 0 || (painted.older && isOlderProposal(row.t, view.now))) continue;
    const section = listSection(row.t, view);
    if (COUNTED.has(section)) counts.set(section, (counts.get(section) ?? 0) + 1);
  }
  return counts;
}

function sectionHeadHtml(section: ListSection, count: number | undefined): string {
  return `<div class="wb-topics-grp" role="presentation">${text(tr(SECTION_TITLE[section]))}${count ? ` ${count}` : ''}</div>`;
}

function olderHtml(older: OlderProposals, icons: TopicIcons): string {
  return (
    `<button type="button" class="wb-topics-older" data-older="1" aria-expanded="${older.open ? 'true' : 'false'}"` +
    ` title="${text(tr('topics.olderTitle'))}">` +
    `${older.open ? icons.chevronDown : icons.chevronRight}<span>${text(tr('topics.older', { count: older.count }))}</span></button>`
  );
}

interface RenderedTopicItem {
  readonly html: string;
}

function collectShownChildren(
  rows: ReturnType<typeof buildTopicRows>['rows'],
  mainIdx: number,
  baseDepth: number,
  pushTopicRow: (idx: number) => void,
): { readonly end: number; readonly shownChildren: Topic[]; readonly shownLiveIds: Set<string> } {
  const shownChildren: Topic[] = [];
  const shownLiveIds = new Set<string>();
  let end = mainIdx;
  while (end + 1 < rows.length && (rows[end + 1]?.depth ?? 0) > baseDepth) {
    end++;
    const child = rows[end]!;
    shownChildren.push(child.t);
    shownLiveIds.add(child.t.id);
    pushTopicRow(end);
  }
  return { end, shownChildren, shownLiveIds };
}

function appendMainFinishedSubagents(
  rt: TopicsRuntime,
  painted: ReturnType<typeof buildTopicRows>,
  mainIdx: number,
  pushTopicRow: (idx: number) => void,
  items: RenderedTopicItem[],
  liveTopicIds: ReadonlySet<string>,
  icons: TopicIcons,
  now: number,
): number {
  const row = painted.rows[mainIdx]!;
  const t = row.t;
  const iterRow = t.iterate?.row;
  const finishedCount = iterRow?.subagents?.finished ?? 0;
  if (painted.filtering || t.iterate?.role !== 'main' || row.shut || finishedCount <= 0) return mainIdx;
  const iterId = t.iterate.id;
  const { end, shownChildren, shownLiveIds } = collectShownChildren(painted.rows, mainIdx, row.depth, pushTopicRow);
  const state = rt.iterSubagents.stateOf(iterId);
  const effectiveCount = effectiveFinishedCount({
    iterId,
    iterRow,
    expectedFinished: finishedCount,
    shownChildren,
    state,
  });
  if (effectiveCount > 0 && (effectiveCount <= FINISHED_INLINE_MAX || state.open)) {
    rt.iterSubagents.ensureLoaded(iterId, finishedCount);
  }
  items.push(
    ...renderFinishedSubagentRows({
      iterId,
      iterRow,
      depth: row.depth + 1,
      expectedFinished: finishedCount,
      shownChildren,
      shownLiveIds,
      liveTopicIds,
      state,
      icons,
      now,
    }),
  );
  return end;
}

function renderManagedCollapsedChildHtml(
  child: Topic,
  depth: number,
  ctx: Parameters<typeof wbTopicRowHtml>[2],
): string {
  if (isManagedFinished(child)) {
    const fin = child.managed!.finished!;
    const badge = managedFinishedBadge(fin.badge);
    const titleText = fin.title?.trim() || child.title || child.id;
    const hint = badge.label ? `${badge.label} · ${titleText}` : titleText;
    return renderCompactFinishedRowHtml({
      badgeLabel: badge.label,
      badgeTone: badge.tone,
      title: titleText,
      finishedAt: fin.finishedAt ?? child.lastAt,
      depth,
      now: ctx.now ?? Date.now(),
      hint,
      attrs: `data-managed-finished-topic="${text(child.id)}"`,
      active: child.id === ctx.activeTopicId,
    });
  }
  return wbTopicRowHtml(
    { t: child, depth, kids: 0, shut: false, under: '' },
    {
      attr: 'data-topic',
      menu: 'topic',
      cls: ' is-managed-collapsed',
      tail: '',
      attrs: '',
      moreTitle: tr('topic.topicActions'),
      needs: false,
      scheduled: false,
    },
    ctx,
  );
}

function appendManagedCollapsedTopics(
  rt: TopicsRuntime,
  painted: ReturnType<typeof buildTopicRows>,
  tabForest: TopicForest,
  mainIdx: number,
  pushTopicRow: (idx: number) => void,
  items: RenderedTopicItem[],
  allTopics: readonly Topic[],
  ctx: Parameters<typeof wbTopicRowHtml>[2],
  icons: TopicIcons,
): number {
  const row = painted.rows[mainIdx]!;
  const t = row.t;
  if (painted.filtering || row.shut) return mainIdx;
  const parents = displayParents(allTopics);
  const collapsed = allTopics
    .filter((child) => {
      if (!tabForest.byId[child.id] || !isManagedCollapsed(child)) return false;
      const pid = parents.get(child.id) ?? child.parent;
      if (pid !== t.id) return false;
      return isManagedFinished(child) || child.id !== ctx.activeTopicId;
    })
    .sort((a, b) => {
      const bAt = b.managed?.finished?.finishedAt ?? b.lastAt ?? 0;
      const aAt = a.managed?.finished?.finishedAt ?? a.lastAt ?? 0;
      if (bAt !== aAt) return bAt - aAt;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  if (collapsed.length === 0) return mainIdx;
  const { end } = collectShownChildren(painted.rows, mainIdx, row.depth, pushTopicRow);
  const isOpen = Boolean(rt.managedCollapsedOpen[t.id]);
  const count = collapsed.length;
  const hasFinished = collapsed.some((child) => isManagedFinished(child));
  const titleKey = isOpen ? 'topic.managedCollapsedHide' : 'topic.managedCollapsedShow';
  const label = hasFinished ? tr('topics.iterFinishedToggle', { count }) : tr('topic.managedCollapsed', { count });
  const depth = row.depth + 1;
  items.push({
    html:
      `<button type="button" class="wb-iter-finished-toggle" data-managed-collapsed-toggle="${text(t.id)}"` +
      ` style="--depth:${depth}" aria-expanded="${isOpen ? 'true' : 'false'}" title="${text(tr(titleKey, { count }))}">` +
      `${isOpen ? icons.chevronDown : icons.chevronRight}<span>${text(label)}</span></button>`,
  });
  if (isOpen) {
    const limit = hasFinished ? (rt.managedCollapsedLimit[t.id] ?? SUBAGENTS_PAGE_SIZE) : collapsed.length;
    const visibleCollapsed = collapsed.slice(0, limit);
    for (const child of visibleCollapsed) {
      items.push({ html: renderManagedCollapsedChildHtml(child, depth, ctx) });
    }
    if (hasFinished && collapsed.length > visibleCollapsed.length) {
      items.push({
        html:
          `<button type="button" class="wb-iter-finished-more" data-managed-collapsed-more="${text(t.id)}"` +
          ` style="--depth:${depth}">${text(tr('topics.iterSubagentsMore'))}</button>`,
      });
    }
  }
  return end;
}

function renderTopicRowsHtml(
  rt: TopicsRuntime,
  tab: TopicsPluginTab,
  tabForest: TopicForest,
  view: ListView,
  icons: TopicIcons,
  openKey: string | null,
  filterState: ReturnType<FilterBarController['state']>,
): { readonly html: string; readonly items: readonly RenderedTopicItem[]; readonly matched: number; readonly total: number } {
  const { topics } = view;
  const runs = runOwners(topics);
  const painted = buildTopicRows(tabForest, view, rt.folded, filterState, rt.olderOpen, tab);
  const counts = countSections(painted, view);
  const unreadOf = rt.deps.unreadOf ?? (() => 0);
  const offSince = rt.deps.offSince ?? (() => 0);
  const offTitle = rt.deps.offTitle ?? ((host: string) => host);
  const byId = new Map<string, Topic>();
  for (const item of topics) byId.set(item.id, item);
  const allTopics = rt.deps.getAllTopics ? rt.deps.getAllTopics() : topics;
  const liveTopicIds = new Set(allTopics.map((item) => item.id));
  const ctx = {
    activeTopicId: view.activeTopicId,
    topics,
    rowMenuKey: openKey,
    icons,
    unreadOf,
    topicById: (id: string) => byId.get(id) ?? null,
    offSince,
    offTitle,
    now: view.now,
    filtering: painted.filtering,
    iterFinishedState: (iterId: string) => rt.iterSubagents.stateOf(iterId),
  };
  const items: RenderedTopicItem[] = [];
  let current: ListSection | null = null;
  const head = (section: ListSection): void => {
    if (section === current) return;
    current = section;
    items.push({ html: sectionHeadHtml(section, counts.get(section)) });
  };
  const olderAt = (i: number): void => {
    if (painted.older?.at !== i) return;
    head('decide');
    items.push({ html: olderHtml(painted.older, icons) });
  };
  const pushTopicRow = (idx: number): void => {
    const row = painted.rows[idx]!;
    const t = row.t;
    const needs = needsYou(t, view);
    const whatKey = t.stage ? NEEDS_WHAT[t.stage] : undefined;
    const attrs = needs && whatKey ? ` title="${text(`${tr(whatKey)}${t.line ? `: ${t.line}` : ''}`)}"` : '';
    items.push({
      html: wbTopicRowHtml(
        row,
        {
          attr: 'data-topic',
          menu: 'topic',
          cls: painted.dividers[idx] ? ' after-needs' : '',
          tail: needs ? ' needs' : '',
          attrs,
          moreTitle: tr('topic.topicActions'),
          needs,
          scheduled: row.depth === 0 && Boolean(runs[t.id]),
        },
        ctx,
      ),
    });
  };
  for (let i = 0; i < painted.rows.length; i++) {
    const row = painted.rows[i];
    if (!row) continue;
    const t = row.t;
    olderAt(i);
    if (row.depth === 0) head(listSection(t, view));
    pushTopicRow(i);
    i = appendMainFinishedSubagents(rt, painted, i, pushTopicRow, items, liveTopicIds, icons, view.now);
    i = appendManagedCollapsedTopics(rt, painted, tabForest, i, pushTopicRow, items, topics, ctx, icons);
  }
  olderAt(painted.rows.length);
  return {
    html: items.map((it) => it.html).join('') || renderEmptyTopicsHtml(painted.filtering, tab),
    items,
    matched: painted.matched,
    total: painted.total,
  };
}

function filterGroupsSig(groups: readonly FilterBarGroup[]): string {
  let out = '';
  for (const g of groups) {
    out += `${g.id}:${g.label}:${g.pinned ? 1 : 0}|`;
    for (const o of g.options) {
      out += `${o.value}=${o.count ?? ''}:${o.label}:${o.short ?? ''},`;
    }
    out += ';';
  }
  return out;
}

function actionItemsSig(items: readonly ActionItem[]): string {
  let out = '';
  for (const item of items) {
    out += `${item.id}:${item.label ?? ''}:${item.title ?? ''}:${item.disabled ? 1 : 0}|`;
  }
  return out;
}

async function starTopicById(rt: TopicsRuntime, id: string, nextStarred: boolean): Promise<void> {
  if (rt.deps.onStarTopic) {
    await rt.deps.onStarTopic(id, nextStarred);
    return;
  }
  await rt.ctx.api.post('/api/topics/star', { topic: id, starred: nextStarred });
}

async function endTopicById(rt: TopicsRuntime, id: string): Promise<void> {
  if (rt.deps.onEndTopic) {
    await rt.deps.onEndTopic(id);
    return;
  }
  const ids = subtreeOf(id, rt.getTopics())
    .filter((t) => Boolean(t.live))
    .map((t) => t.id);
  if (ids.length === 0) return;
  await rt.ctx.api.post('/api/topics/kill', { topic: id, topics: ids });
}

function buildTopicsBatchActions(
  rt: TopicsRuntime,
  selectedIds: ReadonlySet<string>,
  clearSelection: () => void,
): DomListBatchAction[] {
  const icons = rt.getIcons();
  const selected: Topic[] = [];
  for (const id of selectedIds) {
    const found = rt.topicById(id);
    if (found && !isDraftTopic(found)) selected.push(found);
  }
  const hasUnstarred = selected.some((t) => !t.starred);
  const hasStarred = selected.some((t) => Boolean(t.starred));
  const liveTargets = selected.filter((t) =>
    subtreeOf(t.id, rt.getTopics()).some((s) => Boolean(s.live)),
  );
  const actions: DomListBatchAction[] = [];
  if (hasUnstarred) {
    actions.push({
      id: 'star',
      label: tr('topic.star'),
      icon: icons.star,
      variant: 'secondary',
      onAction: async () => {
        for (const t of selected) {
          if (!t.starred) await starTopicById(rt, t.id, true);
        }
        clearSelection();
      },
    });
  }
  if (hasStarred) {
    actions.push({
      id: 'unstar',
      label: tr('topic.unstar'),
      icon: icons.star,
      variant: 'secondary',
      onAction: async () => {
        for (const t of selected) {
          if (t.starred) await starTopicById(rt, t.id, false);
        }
        clearSelection();
      },
    });
  }
  actions.push({
    id: 'end',
    label: tr('topic.endAgent'),
    icon: icons.power,
    variant: 'secondary',
    disabled: liveTargets.length === 0,
    onAction: async () => {
      for (const t of liveTargets) await endTopicById(rt, t.id);
      clearSelection();
    },
  });
  actions.push({
    id: 'delete',
    label: tr('topic.deleteTopic'),
    icon: icons.trash,
    variant: 'danger',
    onAction: async () => {
      const confirmed = await confirmAction(rt, {
        title: tr('topics.confirmBatchDeleteTitle', { count: selected.length }),
        body: tr('topics.confirmDeleteBody'),
        confirmLabel: tr('common.delete'),
        danger: true,
      });
      if (!confirmed) return;
      if (rt.deps.onDeleteTopic) {
        for (const t of selected) await rt.deps.onDeleteTopic(t.id);
        clearSelection();
        return;
      }
      for (const t of selected) {
        await rt.ctx.api.post('/api/topics/delete', { topic: t.id });
      }
      clearSelection();
    },
  });
  return actions;
}

class TopicsViewPanel implements TopicsViewInstance {
  readonly element: HTMLElement;
  private readonly headerEl: HTMLElement;
  private readonly mobileTitleEl: HTMLElement;
  private readonly batchBarHost: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly listeners = new DisposableStore();
  private readonly actionBar: ActionBarController;
  private readonly filterBar: FilterBarController;
  private matched = 0;
  private readonly search = new TypedSearch('topics', () => this.matched);
  private readonly topicRows: TopicRowInteractionController;
  private readonly listNav: DomListNavigationController;
  private readonly starredFiles: StarredFiles | null;
  private disposed = false;
  private panelVisible = true;
  private actionBarHost: SidebarActionBarHost | null = null;
  private dirty = false;
  private lastActSig = '';
  private lastFilterSig = '';
  private lastListHtml = '';
  private lastRowHtmls: string[] = [];
  private readonly patchTpl: HTMLTemplateElement;

  constructor(
    private readonly rt: TopicsRuntime,
    private readonly tab: TopicsPluginTab,
  ) {
    const { doc, win } = rt;
    const all = tab === 'topics';
    this.element = doc.createElement('div');
    this.element.className = 'wb-topics-view';
    this.patchTpl = doc.createElement('template');

    this.headerEl = doc.createElement('div');
    this.headerEl.className = 'wb-topics-head';
    this.mobileTitleEl = doc.createElement('div');
    this.mobileTitleEl.className = 'wb-topics-mobile-title';
    this.mobileTitleEl.textContent = this.title();
    const filterHost = doc.createElement('div');
    filterHost.className = 'wb-topics-filter fh-sidebar-filter';
    if (all && !doc.getElementById('topics-filter')) filterHost.id = 'topics-filter';
    this.batchBarHost = doc.createElement('div');
    this.batchBarHost.className = 'wb-topics-batch';
    this.batchBarHost.hidden = true;
    this.listEl = doc.createElement('div');
    this.listEl.className = 'wb-topics-list';
    if (all && !doc.getElementById('topics')) this.listEl.id = 'topics';
    this.listEl.setAttribute('role', 'list');
    this.listEl.setAttribute('aria-multiselectable', 'true');

    this.element.appendChild(this.headerEl);
    this.element.appendChild(this.mobileTitleEl);
    this.element.appendChild(filterHost);
    this.element.appendChild(this.batchBarHost);
    this.element.appendChild(this.listEl);

    const icons = rt.getIcons();

    this.actionBar = createActionBar({ items: [], compact: true, ariaLabel: this.title() }, doc);
    this.headerEl.appendChild(this.actionBar.el);

    this.filterBar = createFilterBar(
      {
        key: all ? 'aa_topic_filter' : 'aa_topic_filter_starred',
        placeholder: tr('sidebar.searchTopics'),
        groups: [],
        icons: {
          search: icons.search,
          cross: icons.cross,
          filter: icons.filter,
          sort: icons.sort,
          arrowUp: icons.arrowUp,
          arrowDown: icons.arrowDown,
        },
        storage: {
          getItem: (k) => rt.ctx.storage.get<string>(k) ?? null,
          setItem: (k, v) => rt.ctx.storage.set(k, v),
        },
        onChange: () => {
          this.paint();
          this.search.typed(this.filterBar.state().q);
        },
      },
      doc,
    );
    filterHost.appendChild(this.filterBar.el);

    this.topicRows = createTopicRowInteraction({
      container: this.listEl,
      menuPrefix: 'topic',
      doc,
      win,
      overlays: rt.deps.overlays,
      nowFn: rt.nowFn,
      getTopics: () => rt.getTopics(),
      topicById: (id) => rt.topicById(id),
      getIcons: () => rt.getIcons(),
      getMenuGroups: (where, target) => rt.getMenuGroups(where, target),
      canOpenInNewTab: rt.deps.canOpenInNewTab,
      isBatchMode: () => this.listNav.isBatchMode(),
      onOpenInNewTab: (id) =>
        isDraftTopic(rt.topicById(id)) ? rt.openTopic(id) : rt.ctx.editors.open('topic', { topicId: id }, { preview: false }),
      onToggleFold: (id) => rt.toggleFold(id),
      onStarTopic: (id, nextStarred) => starTopicById(rt, id, nextStarred),
      onEndTopic: (id) => endTopicById(rt, id),
    });
    this.listNav = attachListNavigation({
      container: this.listEl,
      batchBarHost: this.batchBarHost,
      rowSelector: '[data-topic]',
      getRowId: (row) => row.getAttribute('data-topic'),
      ignoreSelector: '[data-rm],[data-fold],[data-older],[data-filter-clear],[data-swipe-act],[data-iter-finished-toggle],[data-iter-finished-more],[data-iter-subagent],[data-managed-collapsed-toggle],[data-managed-collapsed-more],[data-managed-finished-topic]',
      ctrlSelect: false,
      getBatchActions: (ids) => buildTopicsBatchActions(this.rt, ids, () => this.listNav.clearSelection()),
      onActivate: (id) => {
        if (this.topicRows.consumeSuppressedClick()) return;
        if (this.topicRows.closeGesturesIfOpen()) return;
        const rows = [...this.listEl.querySelectorAll('[data-topic]')];
        this.search.picked(rows.findIndex((row) => row.getAttribute('data-topic') === id) + 1);
        this.rt.openTopic(id);
      },
    });
    this.listeners.add(
      addDisposableListener(this.listEl, 'click', (e) => {
        this.handleListClick(e);
      }),
    );
    this.starredFiles = !all && rt.deps.files ? this.createStarredFiles(rt.deps.files) : null;
  }

  private handleListClick(e: Event): void {
    const el = asElement(e.target);
    if (!el) return;
    if (el.closest('[data-filter-clear]')) {
      e.stopPropagation();
      this.filterBar.clear();
    }
    if (el.closest('[data-older]')) {
      e.stopPropagation();
      this.rt.olderOpen = !this.rt.olderOpen;
      this.rt.paintAll();
    }
    const collapsedToggle = el.closest<HTMLElement>('[data-managed-collapsed-toggle]');
    if (collapsedToggle) {
      e.stopPropagation();
      const parentId = collapsedToggle.getAttribute('data-managed-collapsed-toggle');
      if (parentId) {
        this.rt.managedCollapsedOpen[parentId] = !this.rt.managedCollapsedOpen[parentId];
        this.rt.paintAll();
      }
      return;
    }
    const collapsedMore = el.closest<HTMLElement>('[data-managed-collapsed-more]');
    if (collapsedMore) {
      e.stopPropagation();
      const parentId = collapsedMore.getAttribute('data-managed-collapsed-more');
      if (parentId) {
        this.rt.managedCollapsedLimit[parentId] =
          (this.rt.managedCollapsedLimit[parentId] ?? SUBAGENTS_PAGE_SIZE) + SUBAGENTS_PAGE_SIZE;
        this.rt.paintAll();
      }
      return;
    }
    const finishedTopic = el.closest<HTMLElement>('[data-managed-finished-topic]');
    if (finishedTopic) {
      e.stopPropagation();
      const topicId = finishedTopic.getAttribute('data-managed-finished-topic');
      if (topicId) this.rt.openTopic(topicId);
      return;
    }
    this.handleIterSubagentClick(e, el);
  }

  private handleIterSubagentClick(e: Event, el: Element): void {
    const toggleBtn = el.closest<HTMLElement>('[data-iter-finished-toggle]');
    if (toggleBtn) {
      e.stopPropagation();
      const iterId = toggleBtn.getAttribute('data-iter-finished-toggle');
      if (iterId) {
        const main = this.rt.getTopics().find((t) => t.iterate?.role === 'main' && t.iterate.id === iterId);
        this.rt.iterSubagents.toggle(iterId, main?.iterate?.row?.subagents?.finished ?? 0);
      }
      return;
    }
    const moreBtn = el.closest<HTMLElement>('[data-iter-finished-more]');
    if (moreBtn) {
      e.stopPropagation();
      const iterId = moreBtn.getAttribute('data-iter-finished-more');
      if (iterId) this.rt.iterSubagents.loadMore(iterId);
      return;
    }
    const subBtn = el.closest<HTMLElement>('[data-iter-subagent]');
    if (!subBtn) return;
    e.stopPropagation();
    const topicId = subBtn.getAttribute('data-iter-subagent');
    if (!topicId) return;
    const title = subBtn.getAttribute('data-iter-subagent-title') ?? undefined;
    if (this.rt.deps.onOpenIterateSubagent) this.rt.deps.onOpenIterateSubagent(topicId, title);
    else this.rt.openTopic(topicId);
  }

  private createStarredFiles(files: StarredFilesDeps): StarredFiles {
    const { rt } = this;
    const group = this.listeners.add(
      new StarredFiles({
        ...files,
        fold: {
          get: () => rt.ctx.storage.get<boolean>('starredFiles.folded') === true,
          set: (folded) => rt.ctx.storage.set('starredFiles.folded', folded),
        },
        phone: () => Boolean(this.element.closest('[data-wb-mode="mobile"]')),
        alert: rt.alertFn,
        overlays: rt.deps.overlays,
        doc: rt.doc,
      }),
    );
    this.element.classList.add('has-files');
    this.element.appendChild(group.el);
    return group;
  }

  private title(): string {
    return tr(this.tab === 'starred' ? 'sidebar.starred' : 'sidebar.topics');
  }

  init(params?: unknown, panelCtx?: { readonly api?: SidebarActionBarVisibilityApi }): void {
    this.rt.views.add(this);
    const ctx =
      panelCtx ??
      (params && typeof params === 'object' && 'api' in params
        ? (params as { readonly api?: SidebarActionBarVisibilityApi })
        : undefined);
    if (ctx?.api) {
      if (typeof ctx.api.isVisible === 'boolean') this.panelVisible = ctx.api.isVisible;
      const sub = ctx.api.onDidVisibilityChange?.((visible) => {
        this.panelVisible = visible;
        if (visible) void this.starredFiles?.load();
        if (visible && this.dirty) {
          this.dirty = false;
          this.paint();
        }
      });
      if (sub) this.listeners.add(sub);
    }
    this.actionBarHost?.dispose();
    this.actionBarHost = createSidebarActionBarHost({
      viewEl: this.element,
      actionBarEl: this.actionBar.el,
      fallbackHost: this.headerEl,
      api: { isVisible: this.panelVisible, onDidVisibilityChange: ctx?.api?.onDidVisibilityChange },
    });
    this.listeners.add(this.actionBarHost);
    void this.starredFiles?.load();
    this.paint();
  }

  update(): void {
    this.paint();
  }

  focus(): void {
    this.filterBar.el.querySelector<HTMLElement>('.fh-fb-q')?.focus();
  }

  paint(): void {
    if (this.disposed) return;
    if (!this.panelVisible) {
      this.dirty = true;
      return;
    }
    this.dirty = false;
    const view = this.rt.view();
    const fullForest = buildTopicForest(view);
    const toolbarItems = buildToolbarActions(this.rt, fullForest, this.tab);
    const actSig = actionItemsSig(toolbarItems);
    if (actSig !== this.lastActSig) {
      this.lastActSig = actSig;
      this.actionBar.update(toolbarItems);
    }
    this.actionBarHost?.sync();

    const tabForest = buildTabForest(fullForest, this.tab);
    const currentIcons = this.rt.getIcons();
    const fg = buildTopicFilterGroups(tabForest, this.tab);
    const fSig = filterGroupsSig(fg.groups);
    if (fSig !== this.lastFilterSig) {
      this.lastFilterSig = fSig;
      this.filterBar.setGroups(mapFilterGroups(fg.groups, currentIcons));
    }

    const openKey = this.topicRows.getOpenMenuKey();
    const rendered = renderTopicRowsHtml(
      this.rt,
      this.tab,
      tabForest,
      view,
      currentIcons,
      openKey,
      this.filterBar.state(),
    );
    this.matched = rendered.matched;
    this.filterBar.setCounts(rendered.matched, rendered.total);
    if (rendered.html !== this.lastListHtml) {
      this.applyRenderedList(rendered.html, rendered.items);
      this.listNav.sync();
      this.topicRows.armAgeTick();
    }
    this.topicRows.syncOpenMenu();
  }

  /**
   * Every row drawn as it was keeps its element, wherever it moved; only rows that changed are built.
   * A row rebuilt under a press or a hover loses the tap, so a list rebuilt for one row (a new
   * topic given its id, a row added) would cost the person whatever they were touching.
   */
  private applyRenderedList(html: string, items: readonly RenderedTopicItem[]): void {
    const prev = Array.from(this.listEl.children);
    if (!items.length || prev.length !== this.lastRowHtmls.length) {
      this.listEl.innerHTML = html;
    } else {
      const kept = new Map<string, Element[]>();
      prev.forEach((el, i) => {
        const was = this.lastRowHtmls[i] ?? '';
        kept.set(was, [...(kept.get(was) ?? []), el]);
      });
      const next = items.map((item) => kept.get(item.html)?.shift() ?? this.buildRow(item.html));
      for (const left of kept.values()) for (const el of left) el.remove();
      next.filter((el): el is Element => el !== null).forEach((el, i) => {
        if (this.listEl.children[i] !== el) this.listEl.insertBefore(el, this.listEl.children[i] ?? null);
      });
    }
    this.lastListHtml = html;
    this.lastRowHtmls = items.map((it) => it.html);
  }

  private buildRow(html: string): Element | null {
    this.patchTpl.innerHTML = html;
    return this.patchTpl.content.firstElementChild;
  }

  refreshLocale(): void {
    if (this.disposed) return;
    this.lastActSig = '';
    this.lastFilterSig = '';
    this.lastListHtml = '';
    this.lastRowHtmls = [];
    this.mobileTitleEl.textContent = this.title();
    this.filterBar.refreshI18n(tr('sidebar.searchTopics'));
    this.paint();
    this.starredFiles?.paint();
    this.topicRows.paintAges();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.rt.views.delete(this);
    this.listNav.dispose();
    this.topicRows.dispose();
    this.filterBar.dispose();
    this.search.dispose();
    this.actionBar.dispose();
    this.listeners.dispose();
    this.element.remove();
  }
}

function createTopicsView(rt: TopicsRuntime, tab: TopicsPluginTab): TopicsViewInstance {
  return new TopicsViewPanel(rt, tab);
}

function createTopicMenuHandlers(rt: TopicsRuntime) {
  const starRun = async (target: unknown, nextStarred: boolean): Promise<void> => {
    if (!isTopicTarget(target)) return;
    if (rt.deps.onStarTopic) {
      await rt.deps.onStarTopic(target.id, nextStarred);
      return;
    }
    await rt.ctx.api.post('/api/topics/star', { topic: target.id, starred: nextStarred });
  };

  const copyRefRun = async (target: unknown): Promise<void> => {
    if (!isTopicTarget(target)) return;
    if (rt.deps.onCopyTopicRef) {
      await rt.deps.onCopyTopicRef(target.id);
      return;
    }
    const instanceId = rt.deps.instanceId || 'web';
    const ref = `${target.title || tr('common.untitled')} (${instanceId}:main/${target.id})`;
    if (rt.deps.copyText) {
      await rt.deps.copyText(ref);
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(ref);
    }
  };

  const forkRun = async (target: unknown): Promise<void> => {
    if (!isTopicTarget(target)) return;
    if (rt.deps.onForkTopic) {
      await rt.deps.onForkTopic(target.id);
      return;
    }
    const nonce = Math.random().toString(36).slice(2) + rt.nowFn().toString(36);
    await rt.ctx.api.post('/api/send', { topic: target.id, text: '/fork', nonce });
  };

  const promoteRun = async (target: unknown): Promise<void> => {
    if (!isTopicTarget(target)) return;
    if (rt.deps.onPromoteTopic) {
      await rt.deps.onPromoteTopic(target.id);
      return;
    }
    await rt.ctx.api.post('/api/topics/promote', { topic: target.id });
  };

  const endRun = async (target: unknown): Promise<void> => {
    if (!isTopicTarget(target)) return;
    await endTopicById(rt, target.id);
  };

  const deleteRun = async (target: unknown): Promise<void> => {
    if (!isTopicTarget(target)) return;
    const title = target.title || tr('common.untitled');
    const ok = await confirmAction(rt, {
      title: tr(target.starred ? 'topics.confirmDeleteStarredTitle' : 'topics.confirmDeleteTitle', { title }),
      body: tr('topics.confirmDeleteBody'),
      confirmLabel: tr('common.delete'),
      danger: true,
      fallbackMessage: tr(target.starred ? 'topic.confirmDeleteStarred' : 'topic.confirmDelete', { title }),
    });
    if (!ok) return;
    if (rt.deps.onDeleteTopic) {
      await rt.deps.onDeleteTopic(target.id);
      return;
    }
    await rt.ctx.api.post('/api/topics/delete', { topic: target.id });
  };

  return { starRun, copyRefRun, forkRun, promoteRun, endRun, deleteRun };
}

function registerTopicMenus(rt: TopicsRuntime, bucket: DisposableStore): void {
  const canEnd = (target: unknown): boolean => {
    if (!isTopicTarget(target)) return false;
    const under = subtreeOf(target.id, rt.getTopics());
    return under.some((t) => Boolean(t.live));
  };
  const { starRun, copyRefRun, forkRun, promoteRun, endRun, deleteRun } = createTopicMenuHandlers(rt);

  const items: readonly MenuItem[] = [
    {
      id: 'topics.star',
      label: tr('topic.star'),
      icon: 'star',
      title: tr('topic.starTitle'),
      group: '1_primary',
      order: 10,
      when: (target) => isTopicTarget(target) && !target.starred,
      run: (target) => starRun(target, true),
    },
    {
      id: 'topics.unstar',
      label: tr('topic.unstar'),
      icon: 'star',
      title: tr('topic.unstarTitle'),
      group: '1_primary',
      order: 10,
      when: (target) => isTopicTarget(target) && Boolean(target.starred),
      run: (target) => starRun(target, false),
    },
    {
      id: 'topics.copyRef',
      label: tr('topic.copyRef'),
      icon: 'copy',
      title: tr('topic.copyRefBtn'),
      group: '1_primary',
      order: 20,
      when: isTopicTarget,
      run: copyRefRun,
    },
    {
      id: 'topics.fork',
      label: tr('topic.fork'),
      icon: 'fork',
      title: tr('topic.forkTitle'),
      group: '1_primary',
      order: 30,
      when: (target) => isTopicTarget(target) && !(target.agent && target.agent.canFork === false),
      disabled: (target) =>
        isTopicTarget(target) && Boolean(target.running || target.asking) ? tr('topic.forkBusyTitle') : false,
      run: forkRun,
    },
    {
      id: 'topics.promote',
      label: tr('topic.promote'),
      icon: 'arrowUp',
      title: tr('topic.promoteTitle'),
      group: '1_primary',
      order: 35,
      when: (target) => isTopicTarget(target) && Boolean(target.parent),
      run: promoteRun,
    },
    {
      id: 'topics.openInNewTab',
      label: tr('topics.openInNewTab'),
      icon: 'expand',
      title: tr('topics.openInNewTabTitle'),
      group: '1_primary',
      order: 40,
      when: (target) => isTopicTarget(target) && (rt.deps.canOpenInNewTab ? rt.deps.canOpenInNewTab() : true),
      run: (target) => {
        if (!isTopicTarget(target)) return;
        rt.ctx.editors.open('topic', { topicId: target.id }, { preview: false });
      },
    },
    {
      id: 'topics.openInNewWindow',
      label: tr('topics.openInNewWindow'),
      icon: 'popOut',
      title: tr('topics.openInNewWindowTitle'),
      group: '1_primary',
      order: 45,
      when: (target) =>
        isTopicTarget(target) && Boolean(rt.deps.onOpenInNewWindow) && (rt.deps.canOpenInNewWindow?.() ?? true),
      run: (target) => {
        if (isTopicTarget(target)) rt.deps.onOpenInNewWindow?.(target.id);
      },
    },
    {
      id: 'topics.endAgent',
      label: tr('topic.endAgent'),
      icon: 'power',
      title: tr('topic.endAgentTitle'),
      group: '2_process',
      order: 10,
      when: isTopicTarget,
      disabled: (target) => (canEnd(target) ? false : tr('topic.endAgentNoneTitle')),
      run: endRun,
    },
    {
      id: 'topics.delete',
      label: tr('topic.deleteTopic'),
      icon: 'trash',
      group: '9_danger',
      order: 10,
      danger: true,
      when: isTopicTarget,
      run: deleteRun,
    },
    {
      id: 'topics.discardDraft',
      label: tr('topics.discardDraft'),
      icon: 'trash',
      title: tr('topics.discardDraftTitle'),
      group: '9_danger',
      order: 10,
      danger: true,
      when: (target) => isDraftTopic(target) && Boolean(rt.deps.onDiscardDraft),
      run: (target) => {
        if (isDraftTopic(target)) rt.deps.onDiscardDraft?.(target.id);
      },
    },
  ];

  for (const item of items) {
    bucket.add(rt.ctx.menus.register('topic.row', item));
  }
}

function registerTopicCommands(rt: TopicsRuntime): void {
  rt.ctx.commands.register(
    'topics.new',
    async () => {
      if (rt.deps.onCreateTopic) {
        return rt.deps.onCreateTopic();
      }
      const res = await rt.ctx.api.post<{ readonly topic?: Topic }>('/api/topics', {});
      if (res?.topic?.id) {
        rt.openTopic(res.topic.id);
        return res.topic;
      }
      return undefined;
    },
    { title: tr('sidebar.newTopic') },
  );

  rt.ctx.commands.register(
    'topics.markAllRead',
    async () => {
      await rt.deps.onMarkAllRead?.(toMarkRead(rt.getFullForest(), rt.view()));
    },
    { title: tr('sidebar.markAllRead') },
  );

  rt.ctx.commands.register(
    'topics.nextWaiting',
    (from) => {
      const next = nextWaiting(rt.view(), typeof from === 'string' ? from : rt.getActiveTopicId());
      if (!next) return false;
      if (rt.deps.onGoToWaiting) rt.deps.onGoToWaiting(next.id);
      else rt.openTopic(next.id);
      return true;
    },
    { title: tr('topics.nextWaiting') },
  );

  rt.ctx.commands.register(
    'topics.clearUnstarred',
    async () => {
      const topics = rt.getTopics();
      const stars = topics.filter((t) => t.starred).length;
      const gone = topics.length - stars;
      if (stars && !gone) {
        rt.alertFn(tr('topic.allStarredAlert'));
        return;
      }
      const msg = stars
        ? tr('topic.confirmClearStarred', {
            gone,
            goneWord: gone === 1 ? tr('topic.nounSingular') : tr('topic.nounPlural'),
            stars,
            starsWord: stars === 1 ? tr('topic.starredOneIs') : tr('topic.starredManyAre'),
            scope: '',
          })
        : tr('topic.confirmClearAll', { total: topics.length, scope: '' });
      const ok = await confirmAction(rt, {
        title: tr('topics.confirmClearTitle'),
        body: msg,
        confirmLabel: tr('common.delete'),
        danger: true,
        fallbackMessage: msg,
      });
      if (!ok) return;
      if (rt.deps.onClearUnstarred) {
        await rt.deps.onClearUnstarred();
        return;
      }
      const res = await rt.ctx.api.post<{ readonly topic?: Topic }>('/api/topics/clear', {});
      if (res?.topic?.id) rt.openTopic(res.topic.id);
    },
    { title: tr('sidebar.clearUnstarredTopics') },
  );

}

/** All topics and the starred ones: two views of one list, each with its own button. */
function registerTopicsViews(rt: TopicsRuntime): void {
  rt.ctx.views.register({
    id: 'topics',
    title: () => tr('sidebar.topics'),
    icon: 'chat',
    part: 'sidebar',
    component: () => createTopicsView(rt, 'topics'),
  });
  rt.ctx.views.register({
    id: STARRED_VIEW_ID,
    title: () => tr('sidebar.starred'),
    icon: 'star',
    part: 'sidebar',
    component: () => createTopicsView(rt, 'starred'),
  });

  rt.ctx.activity.register({
    id: 'topics',
    title: () => tr('sidebar.topics'),
    icon: 'chat',
    view: 'topics',
    order: 10,
    badge: () => {
      const count = countWaiting(rt.getFullForest().visible, rt.view());
      return count > 0 ? count : null;
    },
  });
  rt.ctx.activity.register({
    id: STARRED_VIEW_ID,
    title: () => tr('sidebar.starred'),
    icon: 'star',
    view: STARRED_VIEW_ID,
    order: 11,
  });
}

export function createTopicsPlugin(deps: TopicsPluginDeps = {}): WebuiPlugin {
  let activeViews: Set<TopicsViewInstance> | null = null;

  return definePlugin({
    id: 'topics',
    activate(ctx) {
      const doc = deps.doc ?? document;
      const win = deps.win ?? window;
      const nowFn = deps.now ?? (() => Date.now());
      const views = new Set<TopicsViewInstance>();
      activeViews = views;
      const menuSubs = new DisposableStore();
      ctx.subscriptions.add(menuSubs);

      let prefetcher: TopicPrefetcher | null = null;

      const rt: TopicsRuntime = {
        ctx,
        deps,
        doc,
        win,
        nowFn,
        confirmFn: deps.confirmFn,
        alertFn: deps.alertFn ?? ((msg: string) => win.alert(msg)),
        topics: deps.getTopics ? [...deps.getTopics()] : ctx.topics.list().map(toTopic),
        activeTopicId: deps.getActiveTopicId ? deps.getActiveTopicId() : (ctx.topics.active()?.id ?? ''),
        folded: readFoldedMap(ctx),
        views,
        getIcons: () => resolveIcons(deps),
        getTopics: () => (deps.getTopics ? deps.getTopics() : rt.topics),
        getActiveTopicId: () => (deps.getActiveTopicId ? deps.getActiveTopicId() : rt.activeTopicId),
        topicById: (id) => rt.getTopics().find((t) => t.id === id) ?? null,
        view: () => {
          const activeTopicId = rt.getActiveTopicId();
          return { topics: rt.getTopics(), activeTopicId, onScreen: deps.getOnScreen?.() ?? [activeTopicId], now: nowFn() };
        },
        getFullForest: () => buildTopicForest(rt.view()),
        olderOpen: false,
        managedCollapsedOpen: {},
        managedCollapsedLimit: {},
        iterSubagents: new IterateSubagentsStore(
          (path) => ctx.api.get(path),
          () => rt.paintAll(),
        ),
        toggleFold(topicId) {
          rt.folded[topicId] = rt.folded[topicId] === false;
          ctx.storage.set('folded', rt.folded);
          rt.paintAll();
        },
        paintAll() {
          for (const view of views) view.paint();
        },
        refreshLocale() {
          menuSubs.clear();
          registerTopicMenus(rt, menuSubs);
          for (const view of views) view.refreshLocale();
        },
        refreshBadges() {
          deps.refreshActivityBadges?.();
          deps.registry?.refreshActivityBadges();
        },
        openTopic(id) {
          ctx.topics.open(id);
          deps.onSelectTopic?.(id);
        },
        getMenuGroups(where, target) {
          if (deps.getMenuGroups) return deps.getMenuGroups(where, target);
          if (deps.registry) return deps.registry.listMenuGroups(where, target);
          return [];
        },
        schedulePrefetch() {
          prefetcher?.schedule();
        },
      };

      if (deps.prefetchDeps) {
        prefetcher = createTopicPrefetcher({
          ...deps.prefetchDeps,
          doc,
          getActiveTopic: () => rt.getActiveTopicId(),
          getTopics: () => rt.getTopics().filter((t) => !isDraftTopic(t)),
          topicById: (id) => rt.topicById(id),
          now: nowFn,
        });
        ctx.subscriptions.add(prefetcher);
      }

      registerTopicsViews(rt);
      registerTopicMenus(rt, menuSubs);
      registerTopicCommands(rt);

      ctx.events.on('topic.list', ({ topics }) => {
        rt.topics = topics.map(toTopic);
        rt.paintAll();
        rt.refreshBadges();
        rt.schedulePrefetch();
      });

      // The prefetch gives up while the stream is down or the tab is hidden, and neither a quiet
      // resume (unchanged list) nor a brief tab switch (< parkMs) emits a list event to wake it.
      ctx.events.on('stream.state', ({ state }) => {
        if (state === 'open') rt.schedulePrefetch();
      });
      ctx.subscriptions.add(
        addDisposableListener(doc, 'visibilitychange', () => {
          if (doc.visibilityState !== 'hidden') rt.schedulePrefetch();
        }),
      );

      ctx.events.on('topic.active', ({ id }) => {
        rt.activeTopicId = id ?? '';
        rt.paintAll();
        rt.refreshBadges();
      });

      ctx.events.on('locale.change', () => {
        rt.refreshLocale();
      });
    },
    deactivate() {
      if (!activeViews) return;
      for (const view of [...activeViews]) {
        view.dispose();
      }
      activeViews.clear();
      activeViews = null;
    },
  });
}
