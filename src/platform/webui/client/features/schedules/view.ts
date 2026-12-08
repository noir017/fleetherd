import type { SchedulePanelTask } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { addDisposableListener } from '../../base/dom.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore } from '../../base/lifecycle.js';
import {
  createActionBar,
  createFilterBar,
  createMenu,
  createSegmented,
  createSidebarActionBarHost,
  type ActionBarController,
  type ActionItem,
  type MenuEntry,
  renderNotice,
  renderStatusDot,
  type SidebarActionBarHost,
  type StatusTone,
} from '../../components/index.js';
import { escapeAttrValue } from '../../components/shared.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext, TopicInfo } from '../../plugins/api.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import {
  buildFilterGroups,
  filterAndSortTasks,
  formatDueIn,
  formatLastRun,
  formatLastRunShort,
  groupScheduledSessions,
  groupTasks,
  resolveTargetShort,
  runStatusWord,
  scheduledSessions,
  type SessionGroup,
  type TaskGroup,
  type TaskGroupBy,
  taskFailStreak,
  taskRecentRuns,
  taskTags,
} from './helpers.js';
import {
  buildTopicRowRenderContext,
  createTopicRowInteraction,
  resolveTopicIcons,
  wbTopicRowHtml,
  type TopicRowInteractionController,
  type TreeRow,
  type TreeRowRenderContext,
} from '../topics/topic-row-list.js';
import { createTreeWalker, runOwners, subtreeOf, topicTree } from '../topics/tree.js';
import type { Topic } from '../topics/types.js';
import type { SchedulesStore } from './store.js';
import type {
  SchedulePanelComponent,
  SchedulesPluginDeps,
  ScheduleSubtab,
} from './types.js';

const SUBTAB_STORAGE_KEY = 'subtab';
const SESS_GROUPS_STORAGE_KEY = 'sess_groups';
const SESS_FOLDED_STORAGE_KEY = 'sess_folded';
const TASK_GROUPS_STORAGE_KEY = 'task_groups';
const SPARKBAR_MAX = 10;

function taskDotStatus(t: SchedulePanelTask): { tone: StatusTone; pulsing: boolean } {
  if (t.running) return { tone: 'ok', pulsing: true };
  if (taskFailStreak(t) >= 1) return { tone: 'err', pulsing: false };
  if (t.state === 'active') return { tone: 'live', pulsing: false };
  return { tone: 'idle', pulsing: false };
}

function renderSparkbar(t: SchedulePanelTask): TemplateResult | typeof nothing {
  const recent = taskRecentRuns(t);
  if (recent.length === 0) return nothing;
  const slice = recent.slice(0, SPARKBAR_MAX).reverse();
  const tip = slice.map((s) => runStatusWord(s)).join(' \u2192 ');
  return html`<span
    class="sched-spark"
    aria-label=${tr('sched.recentRunsAria', { count: slice.length })}
    title=${tip}
  >${slice.map((s) => html`<span class=${`sched-spark-bar is-${s}`}></span>`)}</span>`;
}

function taskRowTooltip(t: SchedulePanelTask, topics: readonly TopicInfo[], nowMs: number): string {
  const bits: string[] = [];
  if (t.when) bits.push(t.when);
  if (t.next) bits.push(tr('sched.nextPrefix', { next: t.next }));
  bits.push(tr('sched.postsTo', { target: resolveTargetShort(t, topics) }));
  const last = formatLastRun(t, nowMs);
  if (last) bits.push(last);
  if (t.run) bits.push(t.run);
  return bits.join(' \u00b7 ');
}

function renderTaskRow(
  t: SchedulePanelTask,
  active: boolean,
  menuOpen: boolean,
  topics: readonly TopicInfo[],
  nowMs: number,
  onOpen: (task: SchedulePanelTask) => void,
  onMenu: (anchor: HTMLElement, task: SchedulePanelTask) => void,
): TemplateResult {
  const taskState = t.state || 'active';
  const dot = taskDotStatus(t);
  const streak = taskFailStreak(t);
  const lastShort = formatLastRunShort(t, nowMs);
  const rightLabel = t.running
    ? tr('sched.statusRunning')
    : taskState === 'active' && t.nextAt
      ? formatDueIn(t.nextAt, nowMs)
      : taskState !== 'active'
        ? taskState
        : '';

  return html`<div class=${`sched-item ${taskState}${t.running ? ' running' : ''}`} data-id=${t.id}>
    <div
      class=${`topic-item sched-row${active ? ' on' : ''}${t.running ? ' running' : ''}${taskState === 'active' ? '' : ' idle'}`}
      role="button"
      tabindex="0"
      title=${taskRowTooltip(t, topics, nowMs)}
      @click=${() => onOpen(t)}
      @keydown=${(ev: KeyboardEvent) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          onOpen(t);
        }
      }}
    >
      ${renderStatusDot({ status: dot.tone, pulsing: dot.pulsing })}
      <span class="topic-main">
        <span class="sched-title-row">
          <span class="topic-title">${t.name}</span>
          ${streak >= 1
            ? html`<span class="sched-fail-badge">${tr('sched.failStreak', { count: streak })}</span>`
            : nothing}
        </span>
        <span class="topic-sub">
          <span class="topic-dir sched-line">
            ${t.when ? html`<span class="sched-when">${t.when}</span>` : nothing}
            <span class="sched-target">${` \u00b7 \u2192 ${resolveTargetShort(t, topics)}`}</span>
            ${lastShort
              ? html`<span class=${`sched-last${t.last && t.last.status !== 'ok' ? ' bad' : ''}`}>${` \u00b7 ${lastShort}`}</span>`
              : nothing}
            ${taskTags(t).map((tag) => html`<span class="sched-row-tag">${` \u00b7 #${tag}`}</span>`)}
          </span>
          ${renderSparkbar(t)}
        </span>
      </span>
      ${rightLabel ? html`<span class=${`sched-row-age${t.running ? ' is-running' : ''}`}>${rightLabel}</span>` : nothing}
      <button
        type="button"
        class="topic-more"
        data-task-menu=${t.id}
        title=${tr('sched.taskActions')}
        aria-label=${tr('sched.taskActions')}
        aria-haspopup="menu"
        aria-expanded=${menuOpen ? 'true' : 'false'}
        @click=${(ev: MouseEvent) => {
          ev.stopPropagation();
          onMenu(ev.currentTarget as HTMLElement, t);
        }}
      >${unsafeHTML(icon('more'))}</button>
    </div>
  </div>`;
}

function matchesSessionQuery(t: Topic, query: string): boolean {
  const hay = `${t.title || ''} ${t.agent?.id || ''} ${t.agent?.harness || ''} ${t.dir?.name || ''} ${t.dir?.host || ''}`.toLowerCase();
  return hay.includes(query);
}

function renderSessionGroup(
  g: SessionGroup,
  rows: readonly TreeRow[],
  renderCtx: TreeRowRenderContext,
  open: boolean,
  onToggle: (key: string) => void,
): TemplateResult {
  const id = `sess-g-${g.key.replace(/:/g, '-')}`;
  const rowsHtml = rows
    .map((row) =>
      wbTopicRowHtml(
        row,
        {
          attr: 'data-topic',
          menu: 'sess',
          moreTitle: tr('topic.topicActions'),
        },
        renderCtx,
      ),
    )
    .join('');
  return html`<div class="sess-group">
    <button
      type="button"
      class="sess-group-head"
      data-sgroup=${g.key}
      aria-expanded=${open ? 'true' : 'false'}
      aria-controls=${id}
      @click=${() => {
        if (!g.current) onToggle(g.key);
      }}
    >
      <span class="sess-group-caret">${unsafeHTML(open ? icon('chevronDown') : icon('chevronRight'))}</span>
      <span class="sess-group-name">${g.label}</span>
      <span class="sess-group-count">${g.items.length}</span>
      ${g.unread > 0
        ? html`<span class="sess-group-flag unread">${tr('sched.unreadCount', { count: g.unread })}</span>`
        : nothing}
      ${g.asking > 0
        ? html`<span class="sess-group-flag asking">${tr('sched.awaitingCount', { count: g.asking })}</span>`
        : nothing}
      ${!open && g.running > g.asking
        ? html`<span class="sess-group-flag running">${tr('sched.runningCount', { count: g.running - g.asking })}</span>`
        : nothing}
    </button>
    <div class="sess-group-rows" id=${id} ?hidden=${!open}>
      ${unsafeHTML(rowsHtml)}
    </div>
  </div>`;
}

function normalizeGroupBy(raw: string | undefined): TaskGroupBy {
  if (raw === 'kind' || raw === 'agent' || raw === 'none') return raw;
  return 'tag';
}

function renderTaskGroup(
  g: TaskGroup,
  open: boolean,
  onToggle: (key: string) => void,
  renderRow: (task: SchedulePanelTask) => TemplateResult,
): TemplateResult {
  const id = `task-g-${g.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  return html`<div class=${`sess-group task-group${g.ended ? ' is-ended' : ''}`} data-task-group=${g.key}>
    <button
      type="button"
      class="sess-group-head"
      data-tgroup=${g.key}
      aria-expanded=${open ? 'true' : 'false'}
      aria-controls=${id}
      @click=${() => onToggle(g.key)}
    >
      <span class="sess-group-caret">${unsafeHTML(open ? icon('chevronDown') : icon('chevronRight'))}</span>
      <span class="sess-group-name">${g.label}</span>
      <span class="sess-group-count">${g.items.length}</span>
      ${g.failing > 0
        ? html`<span class="sess-group-flag failing">${tr('sched.failingCount', { count: g.failing })}</span>`
        : nothing}
    </button>
    <div class="task-group-rows" id=${id} ?hidden=${!open}>
      ${g.items.map(renderRow)}
    </div>
  </div>`;
}

export interface SchedulesViewController extends SchedulePanelComponent {
  refreshLocale(): void;
  refreshTopics(): void;
}

class SchedulesView implements SchedulesViewController {
  readonly element: HTMLElement;
  private readonly _ctx: PluginContext;
  private readonly _store: SchedulesStore;
  private readonly _deps: SchedulesPluginDeps;
  private readonly _resolveTaskMenu: (task: SchedulePanelTask) => readonly MenuEntry[];
  private readonly _doc: Document;
  private readonly _now: () => number;
  private readonly _unreadOf: (t: TopicInfo) => number;
  private readonly _disposables = new DisposableStore();
  private readonly _filterHost: HTMLElement;
  private readonly _sessSearchHost: HTMLElement;
  private readonly _sessSearchInput: HTMLInputElement;
  private readonly _noticeHost: HTMLElement;
  private readonly _listHost: HTMLElement;
  private readonly _actionBar: ActionBarController;
  private readonly _menu: ReturnType<typeof createMenu>;
  private readonly _segmented: ReturnType<typeof createSegmented>;
  private readonly _filterBar: ReturnType<typeof createFilterBar>;
  private readonly _topicRows: TopicRowInteractionController;
  private readonly _sessGroups: Record<string, boolean>;
  private readonly _sessFolded: Record<string, boolean>;
  private readonly _taskGroups: Record<string, boolean>;
  private readonly _tempTaskGroups = new Map<string, boolean>();
  private _lastTempScope = '';
  private _actionBarHost: SidebarActionBarHost | null = null;
  private _subtab: ScheduleSubtab;
  private _activeTaskId: string | null = null;
  private _menuTaskId: string | null = null;
  private _sessQuery = '';
  private _visible = true;
  private _pollTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    ctx: PluginContext,
    store: SchedulesStore,
    deps: SchedulesPluginDeps,
    resolveTaskMenu: (task: SchedulePanelTask) => readonly MenuEntry[],
  ) {
    this._ctx = ctx;
    this._store = store;
    this._deps = deps;
    this._resolveTaskMenu = resolveTaskMenu;
    this._doc = deps.doc ?? document;
    this._now = deps.now ?? (() => Date.now());
    this._unreadOf = deps.unreadOf ?? (() => 0);

    this.element = this._doc.createElement('div');
    this.element.className = 'fh-schedules-view';
    const subtabHost = this._doc.createElement('div');
    subtabHost.className = 'fh-schedules-subnav fh-sidebar-seg';
    this._filterHost = this._doc.createElement('div');
    this._filterHost.className = 'fh-schedules-filter fh-sidebar-filter';
    this._sessSearchHost = this._doc.createElement('div');
    this._sessSearchHost.className = 'fh-schedules-sess-search';
    const sessSearchBox = this._doc.createElement('div');
    sessSearchBox.className = 'fh-search-box';
    sessSearchBox.innerHTML = icon('search');
    this._sessSearchInput = this._doc.createElement('input');
    this._sessSearchInput.type = 'search';
    this._sessSearchInput.className = 'fh-search-input';
    this._sessSearchInput.placeholder = this._ctx.i18n.t('wb.sched.searchSessions');
    this._sessSearchInput.setAttribute('aria-label', this._ctx.i18n.t('wb.sched.searchSessions'));
    sessSearchBox.appendChild(this._sessSearchInput);
    this._sessSearchHost.appendChild(sessSearchBox);
    this._noticeHost = this._doc.createElement('div');
    this._noticeHost.className = 'fh-schedules-notice';
    this._listHost = this._doc.createElement('div');
    this._listHost.className = 'fh-schedules-body';
    this.element.append(
      subtabHost,
      this._filterHost,
      this._sessSearchHost,
      this._noticeHost,
      this._listHost,
    );

    this._actionBar = createActionBar(
      { items: [], compact: true, ariaLabel: tr('sideTasks.tabScheduled') },
      this._doc,
    );
    this._disposables.add(this._actionBar);

    this._subtab = ctx.storage.get<string>(SUBTAB_STORAGE_KEY) === 'sessions' ? 'sessions' : 'tasks';
    this._sessGroups = { ...(ctx.storage.get<Record<string, boolean>>(SESS_GROUPS_STORAGE_KEY) ?? {}) };
    this._sessFolded = { ...(ctx.storage.get<Record<string, boolean>>(SESS_FOLDED_STORAGE_KEY) ?? {}) };
    this._taskGroups = { ...(ctx.storage.get<Record<string, boolean>>(TASK_GROUPS_STORAGE_KEY) ?? {}) };
    this._menu = createMenu({
      overlays: deps.overlays,
      doc: this._doc,
      win: deps.win ?? window,
      onClose: () => {
        this._menuTaskId = null;
      },
    });
    this._disposables.add(this._menu);
    this._topicRows = this._createTopicRows();
    this._disposables.add(this._topicRows);

    this._segmented = createSegmented(
      {
        kind: 'nav',
        value: this._subtab,
        ariaLabel: tr('sideTasks.subnavAria'),
        options: [
          { value: 'tasks', label: tr('sideTasks.tabTasks') },
          { value: 'sessions', label: tr('sideTasks.tabSessions') },
        ],
        onChange: (val) => {
          this._menu.close(false);
          this._subtab = val === 'sessions' ? 'sessions' : 'tasks';
          this._ctx.storage.set(SUBTAB_STORAGE_KEY, this._subtab);
          this._paint();
        },
      },
      this._doc,
    );
    this._disposables.add(this._segmented);
    subtabHost.appendChild(this._segmented.el);

    this._filterBar = createFilterBar(
      {
        key: 'aa_sched_filter',
        placeholder: tr('sched.searchTasks'),
        groups: [],
        overlays: deps.overlays,
        icons: {
          search: icon('search'),
          cross: icon('cross'),
          filter: icon('filter'),
          sort: icon('sort'),
          arrowUp: icon('arrowUp'),
          arrowDown: icon('arrowDown'),
        },
        sort: {
          options: [
            { value: 'status', label: tr('sched.sortStatus') },
            { value: 'next', label: tr('sched.sortNext') },
            { value: 'last', label: tr('sched.sortLast') },
            { value: 'created', label: tr('sched.sortCreated') },
          ],
          value: 'status',
          dir: 'asc',
        },
        groupBy: {
          label: tr('sched.groupBy'),
          value: 'tag',
          options: [
            { value: 'tag', label: tr('sched.groupTag') },
            { value: 'kind', label: tr('sched.groupKind') },
            { value: 'agent', label: tr('sched.groupAgent') },
            { value: 'none', label: tr('sched.groupNone') },
          ],
        },
        onChange: () => this._paintBody(),
      },
      this._doc,
    );
    this._disposables.add(this._filterBar);
    this._filterBar.setGroups(null);
    this._filterHost.appendChild(this._filterBar.el);

    this._disposables.add(this._store.onDidChange(() => this._paint()));
    this._disposables.add(
      addDisposableListener(this._sessSearchInput, 'input', () => {
        this._sessQuery = this._sessSearchInput.value.trim().toLowerCase();
        this._paintBody();
      }),
    );
    this._disposables.add(
      addDisposableListener(this._doc, 'visibilitychange', () => {
        if (!this._visible) return;
        if (this._doc.visibilityState === 'hidden') this._disarmPoll();
        else void this._store.loadTasks().then(() => this._armPoll());
      }),
    );
  }

  init(_params: unknown, panelCtx: Parameters<SchedulePanelComponent['init']>[1]): void {
    this._actionBarHost?.dispose();
    this._actionBarHost = createSidebarActionBarHost({
      viewEl: this.element,
      actionBarEl: this._actionBar.el,
      api: panelCtx?.api,
    });
    this._disposables.add(this._actionBarHost);
    this._disposables.add(
      panelCtx.api.onDidVisibilityChange((isVisible) => {
        this._visible = isVisible;
        if (this._visible) void this._store.loadTasks().then(() => this._armPoll());
        else this._disarmPoll();
      }),
    );
    this._paint();
    void this._store.loadTasks().then(() => this._armPoll());
  }

  focus(): void {
    this.element.querySelector<HTMLElement>('button, input, [tabindex="0"]')?.focus();
  }

  refreshLocale(): void {
    const ph = this._ctx.i18n.t('wb.sched.searchSessions');
    this._sessSearchInput.placeholder = ph;
    this._sessSearchInput.setAttribute('aria-label', ph);
    this._filterBar.refreshI18n(
      tr('sched.searchTasks'),
      {
        status: tr('sched.sortStatus'),
        next: tr('sched.sortNext'),
        last: tr('sched.sortLast'),
        created: tr('sched.sortCreated'),
      },
      {
        label: tr('sched.groupBy'),
        options: {
          tag: tr('sched.groupTag'),
          kind: tr('sched.groupKind'),
          agent: tr('sched.groupAgent'),
          none: tr('sched.groupNone'),
        },
      },
    );
    this._paint();
    this._topicRows.paintAges();
  }

  refreshTopics(): void {
    this._syncActionBar();
    this._paintSegmented();
    this._paintBody();
  }

  dispose(): void {
    this._disarmPoll();
    this._disposables.dispose();
    render(nothing, this._noticeHost);
    render(nothing, this._listHost);
    this.element.remove();
  }

  private _disarmPoll(): void {
    if (this._pollTimer !== undefined) {
      clearTimeout(this._pollTimer);
      this._pollTimer = undefined;
    }
  }

  private _armPoll(): void {
    this._disarmPoll();
    if (!this._visible) return;
    const waitMs = this._store.hasRunningTask() ? 5000 : 30000;
    this._pollTimer = setTimeout(() => {
      this._pollTimer = undefined;
      if (!this._visible) return;
      if (this._doc.visibilityState === 'hidden') {
        this._armPoll();
        return;
      }
      void this._store.loadTasks().then(() => this._armPoll());
    }, waitMs);
  }

  private _paint(): void {
    const snap = this._store.snapshot();
    if (snap.tasks !== null) this._filterBar.setGroups(buildFilterGroups(snap.tasks));
    this._syncActionBar();
    this._paintSegmented();
    this._paintNotice();
    this._paintBody();
  }

  private _syncActionBar(): void {
    const snap = this._store.snapshot();
    const sessions = scheduledSessions(this._ctx.topics.list());
    const unreadSessions = sessions.filter((t) => this._unreadOf(t) > 0).length;
    const items: ActionItem[] = [];
    if (this._subtab === 'sessions' && this._deps.markAllRead) {
      items.push({
        id: 'schedules.markAllRead',
        icon: icon('check'),
        disabled: unreadSessions === 0,
        title:
          unreadSessions > 0
            ? tr(unreadSessions === 1 ? 'sched.markAllReadSessionsOne' : 'sched.markAllReadSessionsMany', {
                count: unreadSessions,
              })
            : tr('sidebar.markAllReadNone'),
        ariaLabel: tr('sidebar.markAllReadNone'),
        variant: 'ghost',
        onClick: () => {
          void this._deps.markAllRead?.(sessions);
        },
      });
    }
    items.push({
      id: 'schedules.refresh',
      icon: icon('refresh'),
      title: tr('common.refresh'),
      ariaLabel: tr('common.refresh'),
      variant: 'ghost',
      onClick: () => {
        void this._ctx.commands.execute('schedules.refresh');
      },
    });
    if (snap.enabled) {
      items.push({
        id: 'schedules.new',
        icon: icon('plus'),
        title: tr('sideTasks.newTask'),
        ariaLabel: tr('sideTasks.newTask'),
        variant: 'ghost',
        onClick: () => {
          void this._ctx.commands.execute('schedules.new');
        },
      });
    }
    this._actionBar.update(items);
    this._actionBarHost?.sync();
  }

  private _paintSegmented(): void {
    const snap = this._store.snapshot();
    const sessions = scheduledSessions(this._ctx.topics.list());
    this._segmented.update({
      value: this._subtab,
      options: [
        { value: 'tasks', label: tr('sideTasks.tabTasks'), badge: snap.tasks?.length || null },
        { value: 'sessions', label: tr('sideTasks.tabSessions'), badge: sessions.length || null },
      ],
    });
    this._filterHost.hidden = this._subtab !== 'tasks';
    this._sessSearchHost.hidden = this._subtab !== 'sessions';
  }

  private _paintNotice(): void {
    const { note } = this._store.snapshot();
    if (!note) {
      render(nothing, this._noticeHost);
      this._noticeHost.hidden = true;
      return;
    }
    this._noticeHost.hidden = false;
    render(
      renderNotice({
        tone: 'warn',
        message: note,
        dismissible: true,
        dismissIcon: icon('cross'),
        onDismiss: () => this._store.clearNote(),
      }),
      this._noticeHost,
    );
  }

  private _paintBody(): void {
    if (this._subtab === 'sessions') this._paintSessionsBody();
    else this._paintTasksBody();
  }

  private _paintTasksBody(): void {
    const snap = this._store.snapshot();
    if (snap.tasks === null) {
      this._filterBar.setCounts(0, 0);
      render(html`<div class="sched-empty">${tr('common.loading')}</div>`, this._listHost);
      this._syncOpenMenu();
      return;
    }
    const topics = this._ctx.topics.list();
    const fs = this._filterBar.state();
    const filtered = filterAndSortTasks(snap.tasks, fs, topics);
    this._filterBar.setCounts(filtered.length, snap.tasks.length);

    if (snap.tasks.length === 0) {
      render(
        html`<div class="sched-empty">${snap.enabled ? tr('sched.noTasksEnabled') : tr('sched.noTasksDisabled')}</div>`,
        this._listHost,
      );
      this._syncOpenMenu();
      return;
    }
    if (filtered.length === 0) {
      render(
        html`<div class="sched-empty sched-none">
          <span>${tr('sched.noMatchingTasks')}</span>
          <button type="button" class="fb-clear" data-sched-clear="1" @click=${() => this._filterBar.clear()}>
            ${tr('common.clear')}
          </button>
        </div>`,
        this._listHost,
      );
      this._syncOpenMenu();
      return;
    }
    const nowMs = this._now();
    const groupBy = normalizeGroupBy(fs.groupBy);
    const isSearching = fs.q.trim() !== '';
    const statusSel = fs.sel.status ?? [];
    const onlyEndedFilter = statusSel.length === 1 && statusSel[0] === 'ended';
    const tempScope = `${isSearching ? fs.q.trim() : ''}|${onlyEndedFilter ? '1' : '0'}`;
    if (tempScope !== this._lastTempScope) {
      this._lastTempScope = tempScope;
      this._tempTaskGroups.clear();
    }
    const grouped = groupTasks(filtered, groupBy);
    const renderRow = (task: SchedulePanelTask): TemplateResult =>
      renderTaskRow(
        task,
        this._activeTaskId === task.id,
        this._menuTaskId === task.id && this._menu.isOpen(),
        topics,
        nowMs,
        (t) => {
          this._activeTaskId = t.id;
          this._paintBody();
          this._ctx.editors.open('schedule', { id: t.id, mode: 'view', title: t.name }, { id: `schedule:${t.id}` });
        },
        (anchor, t) => {
          if (this._menu.isOpen() && this._menuTaskId === t.id) {
            this._menu.close(true);
            return;
          }
          const entries = this._resolveTaskMenu(t);
          if (entries.length > 0) {
            this._menuTaskId = t.id;
            this._menu.open(anchor, entries);
          }
        },
      );
    const isGroupOpen = (g: TaskGroup): boolean => {
      const tempForced = isSearching || (g.ended && onlyEndedFilter);
      if (tempForced) return this._tempTaskGroups.get(g.key) ?? true;
      return g.ended ? this._taskGroups[g.key] === true : this._taskGroups[g.key] !== false;
    };
    const toggleGroup = (g: TaskGroup): void => {
      const next = !isGroupOpen(g);
      const tempForced = isSearching || (g.ended && onlyEndedFilter);
      if (tempForced) {
        this._tempTaskGroups.set(g.key, next);
      } else {
        this._taskGroups[g.key] = next;
        this._ctx.storage.set(TASK_GROUPS_STORAGE_KEY, this._taskGroups);
      }
      this._paintBody();
    };
    render(
      html`<div class="fh-schedules-task-list">
        ${grouped.flat.map(renderRow)}
        ${grouped.groups.map((g) => renderTaskGroup(g, isGroupOpen(g), () => toggleGroup(g), renderRow))}
        ${grouped.ended ? renderTaskGroup(grouped.ended, isGroupOpen(grouped.ended), () => toggleGroup(grouped.ended!), renderRow) : nothing}
      </div>`,
      this._listHost,
    );
    this._syncOpenMenu();
  }

  private _syncOpenMenu(): void {
    if (!this._menu.isOpen() || !this._menuTaskId) return;
    const anchor = this._listHost.querySelector<HTMLElement>(
      `[data-task-menu="${escapeAttrValue(this._menuTaskId)}"]`,
    );
    if (!anchor) {
      this._menu.close(false);
      return;
    }
    this._menu.setAnchor(anchor);
  }

  private _createTopicRows(): TopicRowInteractionController {
    const deps = this._deps;
    return createTopicRowInteraction({
      container: this._listHost,
      menuPrefix: 'sess',
      doc: this._doc,
      win: deps.win ?? window,
      overlays: deps.overlays,
      nowFn: this._now,
      getTopics: () => this._ctx.topics.list() as unknown as readonly Topic[],
      getIcons: () => resolveTopicIcons(deps.getIcons?.()),
      getMenuGroups: (where, target) =>
        deps.getMenuGroups?.(where, target) ?? deps.registry?.listMenuGroups(where, target) ?? [],
      activateOnClick: true,
      onActivate: (id) => this._ctx.topics.open(id),
      canOpenInNewTab: deps.canOpenInNewTab,
      onOpenInNewTab: (id) => this._ctx.editors.open('topic', { topicId: id }, { preview: false }),
      onToggleFold: (id) => {
        this._sessFolded[id] = this._sessFolded[id] === false;
        this._ctx.storage.set(SESS_FOLDED_STORAGE_KEY, this._sessFolded);
        this._paintBody();
      },
      onStarTopic: async (id, nextStarred) => {
        if (deps.onStarTopic) {
          await deps.onStarTopic(id, nextStarred);
          return;
        }
        await this._ctx.api.post('/api/topics/star', { topic: id, starred: nextStarred });
      },
      onEndTopic: async (id) => {
        if (deps.onEndTopic) {
          await deps.onEndTopic(id);
          return;
        }
        const ids = subtreeOf(id, this._ctx.topics.list() as unknown as readonly Topic[])
          .filter((t) => Boolean(t.live))
          .map((t) => t.id);
        if (ids.length === 0) return;
        await this._ctx.api.post('/api/topics/kill', { topic: id, topics: ids });
      },
    });
  }

  private _paintSessionsBody(): void {
    const allTopics = this._ctx.topics.list() as unknown as readonly Topic[];
    const owners = runOwners(allTopics);
    const sessTopics = allTopics.filter((t) => Boolean(owners[t.id]));
    const tree = topicTree(sessTopics);
    tree.roots.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    for (const kids of Object.values(tree.kids)) {
      kids.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    }
    const matchingRoots = this._sessQuery
      ? tree.roots.filter((root) =>
          subtreeOf(root.id, sessTopics).some((member) => matchesSessionQuery(member, this._sessQuery)),
        )
      : tree.roots;
    if (matchingRoots.length === 0) {
      render(html`<div class="sched-empty">${tr('sched.noSessions')}</div>`, this._listHost);
      this._topicRows.syncOpenMenu();
      return;
    }
    const activeId = this._ctx.topics.active()?.id ?? '';
    const nowMs = this._now();
    const groups = groupScheduledSessions(
      matchingRoots as unknown as readonly TopicInfo[],
      activeId || undefined,
      this._unreadOf,
      nowMs,
    );
    for (const g of groups) {
      for (const rootInfo of g.items) {
        for (const sub of subtreeOf(rootInfo.id, sessTopics).slice(1)) {
          if (sub.id === activeId) g.current = true;
          g.unread += this._unreadOf(sub as unknown as TopicInfo);
          if (sub.running) g.running++;
          if (sub.asking) g.asking++;
        }
      }
    }
    const renderCtx = buildTopicRowRenderContext({
      activeTopicId: activeId,
      topics: allTopics,
      rowMenuKey: this._topicRows.getOpenMenuKey(),
      icons: resolveTopicIcons(this._deps.getIcons?.()),
      unreadOf: (t) => this._unreadOf(t as unknown as TopicInfo),
      offSince: this._deps.offSince,
      offTitle: this._deps.offTitle,
      now: nowMs,
    });
    const foldState: Record<string, boolean> = this._sessQuery
      ? Object.fromEntries(sessTopics.map((t) => [t.id, false]))
      : this._sessFolded;
    render(
      html`<div class="fh-schedules-session-list wb-topics-list">
        ${groups.map((g, idx) => {
          const open = g.current || (this._sessGroups[g.key] ?? idx === 0);
          const walker = createTreeWalker(tree, activeId, foldState);
          for (const rootInfo of g.items) {
            const rootTopic = renderCtx.topicById(rootInfo.id);
            if (rootTopic) walker.walk(rootTopic, 0);
          }
          return renderSessionGroup(
            g,
            walker.rows,
            renderCtx,
            open,
            (key) => {
              const prev = this._sessGroups[key];
              this._sessGroups[key] = prev === undefined ? false : !prev;
              this._ctx.storage.set(SESS_GROUPS_STORAGE_KEY, this._sessGroups);
              this._paintBody();
            },
          );
        })}
      </div>`,
      this._listHost,
    );
    this._topicRows.syncOpenMenu();
    this._topicRows.armAgeTick();
  }
}

export function createSchedulesViewComponent(
  ctx: PluginContext,
  store: SchedulesStore,
  deps: SchedulesPluginDeps,
  resolveTaskMenu: (task: SchedulePanelTask) => readonly MenuEntry[],
): SchedulesViewController {
  return new SchedulesView(ctx, store, deps, resolveTaskMenu);
}
