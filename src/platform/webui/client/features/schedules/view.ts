import type { SchedulePanelTask } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { addDisposableListener } from '../../base/dom.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore } from '../../base/lifecycle.js';
import {
  createActionBar,
  createFilterBar,
  createIndexBar,
  createMenu,
  createSidebarActionBarHost,
  renderSegmented,
  type ActionBarController,
  type ActionItem,
  type IndexBarController,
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
import { describeIterate, describeRunner, describeSchedule, describeSession, formatStamp, taskStateWord } from './describe.js';
import { onDidChangeFoldPref, readFoldBelow } from './fold-pref.js';
import {
  archivedGroup,
  buildFilterGroups,
  filterAndSortTasks,
  formatDueIn,
  formatLastRun,
  formatLastRunShort,
  groupTasks,
  normalizeSessionGroupBy,
  resolveTargetShort,
  runStatusWord,
  runTaskResolver,
  scheduledSessions,
  type SessionGroupBy,
  type TaskGroup,
  type TaskGroupBy,
  taskFailStreak,
  taskRecentRuns,
  taskTags,
} from './helpers.js';
import { priorityChip, renderSessionList } from './session-list.js';
import {
  buildTopicRowRenderContext,
  createTopicRowInteraction,
  resolveTopicIcons,
  type TopicRowInteractionController,
} from '../topics/topic-row-list.js';
import { runOwners, subtreeOf, topicTree } from '../topics/tree.js';
import type { Topic } from '../topics/types.js';
import type { ArchiveSnapshot, SchedulesStore } from './store.js';
import type {
  SchedulePanelComponent,
  SchedulesPluginDeps,
  ScheduleSubtab,
} from './types.js';

const SESS_GROUPS_STORAGE_KEY = 'sess_groups';
const SESS_FOLDED_STORAGE_KEY = 'sess_folded';
const SESS_GROUP_BY_STORAGE_KEY = 'sess_group_by';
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
  const bits: string[] = [describeSchedule(t, nowMs)];
  if (t.nextAt !== undefined && t.cron !== undefined) bits.push(tr('sched.nextPrefix', { next: formatStamp(t.nextAt, nowMs, t.tz) }));
  bits.push(tr('sched.postsTo', { target: resolveTargetShort(t, topics) }));
  if (t.iterate) bits.push(tr('sched.toIterate', { name: describeIterate(t.iterate) }));
  const last = formatLastRun(t, nowMs);
  if (last) bits.push(last);
  const runner = [describeRunner(t), describeSession(t)].filter(Boolean).join(' \u00b7 ');
  if (runner) bits.push(runner);
  return bits.filter(Boolean).join(' \u00b7 ');
}

/** Before the rest of the line, which is cut where the row is narrow; that it is over comes before its name for the same reason. */
function renderIterateMark({ iterate }: SchedulePanelTask): TemplateResult | typeof nothing {
  if (!iterate) return nothing;
  const text = iterate.state === 'on' ? iterate.name : tr(iterate.state === 'gone' ? 'sched.markGone' : 'sched.markEnded', { name: iterate.name ?? iterate.id });
  return html`<span class=${`sched-iterate${iterate.state === 'on' ? '' : ' bad'}`} title=${tr('sched.toIterate', { name: describeIterate(iterate) })}>${unsafeHTML(icon('iterate'))}<span>${text}</span></span>`;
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
        ? taskStateWord(t)
        : '';
  const when = describeSchedule(t, nowMs);

  return html`<div class=${`sched-item ${taskState}${t.running ? ' running' : ''}`} data-id=${t.id}>
    <div
      class=${`topic-item sched-row${active ? ' on' : ''}${t.running ? ' running' : ''}${taskState === 'active' ? '' : ' idle'}`}
      role="button"
      tabindex="0"
      title=${taskRowTooltip(t, topics, nowMs)}
      @click=${() => onOpen(t)}
      @keydown=${(ev: KeyboardEvent) => {
        // On a button in the row, the key is that button's.
        if (ev.target !== ev.currentTarget || (ev.key !== 'Enter' && ev.key !== ' ')) return;
        ev.preventDefault();
        onOpen(t);
      }}
    >
      ${renderStatusDot({ status: dot.tone, pulsing: dot.pulsing })}
      <span class="topic-main">
        <span class="topic-title">${t.name}${priorityChip(t.priority)}</span>
        <span class="topic-sub">
          ${streak >= 1
            ? html`<span class="sched-fail-badge">${tr('sched.failStreak', { count: streak })}</span>`
            : nothing}
          ${renderSparkbar(t)}${renderIterateMark(t)}
          <span class="topic-dir sched-line">
            ${when ? html`<span class="sched-when">${when}</span>` : nothing}
            <span class="sched-target">${` \u00b7 \u2192 ${resolveTargetShort(t, topics)}`}</span>
            ${lastShort
              ? html`<span class=${`sched-last${t.last && t.last.status !== 'ok' ? ' bad' : ''}`}>${` \u00b7 ${lastShort}`}</span>`
              : nothing}
            ${taskTags(t).map((tag) => html`<span class="sched-row-tag">${` \u00b7 #${tag}`}</span>`)}
          </span>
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

function matchesSessionQuery(t: Topic, query: string, taskName: string): boolean {
  const hay = `${t.title || ''} ${taskName} ${t.line || ''} ${t.agent?.id || ''} ${t.agent?.harness || ''} ${t.dir?.name || ''} ${t.dir?.host || ''}`.toLowerCase();
  return hay.includes(query);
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
  foot: TemplateResult | typeof nothing = nothing,
): TemplateResult {
  const id = `task-g-${g.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const running = g.items.filter((t) => t.running).length;
  return html`<div
    class=${`sess-group task-group${g.ended ? ' is-ended' : ''}`}
    data-task-group=${g.key}
    data-index-key=${g.indexKey}
  >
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
      <span class="sess-group-count">${g.total ?? g.items.length}</span>
      ${g.failing > 0
        ? html`<span class="sess-group-flag failing">${tr('sched.failingCount', { count: g.failing })}</span>`
        : nothing}
      ${!open && running > 0 ? html`<span class="sess-group-flag running">${tr('sched.runningCount', { count: running })}</span>` : nothing}
    </button>
    <div class="task-group-rows" id=${id} ?hidden=${!open}>
      ${g.items.map(renderRow)}${foot}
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
  private readonly _indexBar: IndexBarController | null;
  private readonly _actionBar: ActionBarController;
  private readonly _menu: ReturnType<typeof createMenu>;
  private readonly _filterBar: ReturnType<typeof createFilterBar>;
  private readonly _topicRows: TopicRowInteractionController;
  private readonly _sessGroups: Record<string, boolean>;
  private readonly _sessFolded: Record<string, boolean>;
  private readonly _taskGroups: Record<string, boolean>;
  private readonly _tempTaskGroups = new Map<string, boolean>();
  private _lastTempScope = '';
  private _actionBarHost: SidebarActionBarHost | null = null;
  private readonly _subtab: ScheduleSubtab;
  private _activeTaskId: string | null = null;
  private _menuTaskId: string | null = null;
  private _sessQuery = '';
  private _sessGroupBy: SessionGroupBy;
  /** Groups opened or shut while searching: a search opens what it found, and forgets it after. */
  private readonly _sessSearchOpen = new Map<string, boolean>();
  private readonly _sessModeHost: HTMLElement;
  private _visible = true;
  private _pollTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    ctx: PluginContext,
    store: SchedulesStore,
    deps: SchedulesPluginDeps,
    resolveTaskMenu: (task: SchedulePanelTask) => readonly MenuEntry[],
    subtab: ScheduleSubtab,
  ) {
    this._ctx = ctx;
    this._subtab = subtab;
    this._store = store;
    this._deps = deps;
    this._resolveTaskMenu = resolveTaskMenu;
    this._doc = deps.doc ?? document;
    this._now = deps.now ?? (() => Date.now());
    this._unreadOf = deps.unreadOf ?? (() => 0);

    this.element = this._doc.createElement('div');
    this.element.className = 'fh-schedules-view';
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
    this._sessModeHost = this._doc.createElement('div');
    this._sessModeHost.className = 'fh-schedules-sess-mode';
    this._sessSearchHost.append(sessSearchBox, this._sessModeHost);
    this._sessGroupBy = normalizeSessionGroupBy(ctx.storage.get<string>(SESS_GROUP_BY_STORAGE_KEY));
    this._noticeHost = this._doc.createElement('div');
    this._noticeHost.className = 'fh-schedules-notice';
    this._listHost = this._doc.createElement('div');
    this._listHost.className = 'fh-schedules-body';
    this._filterHost.hidden = subtab !== 'tasks';
    this._sessSearchHost.hidden = subtab !== 'sessions';
    const main = this._doc.createElement('div');
    main.className = 'fh-schedules-main';
    main.appendChild(this._listHost);
    this._indexBar = subtab === 'tasks' ? this._createIndexBar() : null;
    if (this._indexBar) main.appendChild(this._indexBar.el);
    this.element.append(
      this._filterHost,
      this._sessSearchHost,
      this._noticeHost,
      main,
    );

    this._actionBar = createActionBar(
      { items: [], compact: true, ariaLabel: tr(subtab === 'sessions' ? 'sideTasks.sessionsTitle' : 'sideTasks.tabScheduled') },
      this._doc,
    );
    this._disposables.add(this._actionBar);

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
            { value: 'priority', label: tr('sched.sortPriority') },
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
        this._sessSearchOpen.clear();
        this._paintBody();
      }),
    );
    if (subtab === 'sessions') this._disposables.add(onDidChangeFoldPref(this._doc, () => this._paintBody()));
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
    const load = this._store.loadTasks();
    this._paint();
    void load.then(() => this._armPoll());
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
        priority: tr('sched.sortPriority'),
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
    this._indexBar?.refresh();
    this._topicRows.paintAges();
  }

  refreshTopics(): void {
    this._syncActionBar();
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
      render(
        snap.loading
          ? html`<div class="sched-empty">${tr('common.loading')}</div>`
          : html`<div class="sched-empty sched-retry">
              <button
                type="button"
                class="fh-btn fh-btn--secondary"
                data-sched-retry="1"
                @click=${() => void this._ctx.commands.execute('schedules.refresh')}
              >${tr('common.retry')}</button>
            </div>`,
        this._listHost,
      );
      this._indexBar?.setKeys([]);
      this._syncOpenMenu();
      return;
    }
    const topics = this._ctx.topics.list();
    const fs = this._filterBar.state();
    const filtered = filterAndSortTasks(snap.tasks, fs, topics);
    const archived = archivedGroup(snap.archive, fs, topics);
    const shown = filtered.length + (archived?.items.length ?? 0);
    this._filterBar.setCounts(shown, snap.tasks.length + snap.archive.count);

    const empty = this._emptyNote(snap, shown);
    if (filtered.length === 0 && !archived) {
      render(empty, this._listHost);
      this._indexBar?.setKeys([]);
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
      return g.folded ? this._taskGroups[g.key] === true : this._taskGroups[g.key] !== false;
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
    const allGroups = [grouped.background, grouped.ended, archived].reduce<TaskGroup[]>((all, g) => (g ? [...all, g] : all), [...grouped.groups]);
    render(
      html`${empty}<div class="fh-schedules-task-list">
        ${grouped.flat.map(renderRow)}
        ${allGroups.map((g) =>
          renderTaskGroup(g, isGroupOpen(g), () => toggleGroup(g), renderRow, g === archived ? this._archiveFoot(snap.archive) : nothing),
        )}
      </div>`,
      this._listHost,
    );
    this._indexBar?.setKeys(allGroups.map((g) => g.indexKey));
    this._syncOpenMenu();
    if (archived && isGroupOpen(archived) && !snap.archive.asked) void this._store.loadArchive();
  }

  private _emptyNote(snap: ReturnType<SchedulesStore['snapshot']>, shown: number): TemplateResult | typeof nothing {
    if (snap.tasks?.length === 0) {
      return html`<div class="sched-empty">${snap.enabled ? tr('sched.noTasksEnabled') : tr('sched.noTasksDisabled')}</div>`;
    }
    if (shown > 0 || snap.archive.loading) return nothing;
    return html`<div class="sched-empty sched-none">
      <span>${tr('sched.noMatchingTasks')}</span>
      <button type="button" class="fb-clear" data-sched-clear="1" @click=${() => this._filterBar.clear()}>
        ${tr('common.clear')}
      </button>
    </div>`;
  }

  private _archiveFoot(archive: ArchiveSnapshot): TemplateResult | typeof nothing {
    if (archive.loading) return html`<div class="sched-empty">${tr('common.loading')}</div>`;
    if (archive.tasks.length >= archive.count) return nothing;
    return html`<button type="button" class="sched-archive-more" data-archive-more="1" @click=${() => void this._store.loadArchive()}>
      ${tr('sched.archiveMore', { shown: archive.tasks.length, count: archive.count })}
    </button>`;
  }

  private _createIndexBar(): IndexBarController {
    const bar = createIndexBar(
      {
        scroller: this._listHost,
        resolveTarget: (key) =>
          this._listHost.querySelector<HTMLElement>(`.task-group[data-index-key="${escapeAttrValue(key)}"]`),
      },
      this._doc,
    );
    this._disposables.add(bar);
    return bar;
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

  private _paintSessModeToggle(): void {
    render(
      renderSegmented({
        options: [
          { value: 'task', label: tr('sched.groupByTask') },
          { value: 'day', label: tr('sched.groupByDay') },
        ],
        value: this._sessGroupBy,
        ariaLabel: tr('sched.groupBy'),
        className: 'fh-schedules-sess-seg',
        onChange: (value) => {
          const next = normalizeSessionGroupBy(value);
          if (next === this._sessGroupBy) return;
          this._sessGroupBy = next;
          this._ctx.storage.set(SESS_GROUP_BY_STORAGE_KEY, next);
          this._sessSearchOpen.clear();
          this._paintBody();
        },
      }),
      this._sessModeHost,
    );
  }

  private _isSessOpen(key: string, dflt: boolean): boolean {
    if (this._sessQuery) return this._sessSearchOpen.get(key) ?? dflt;
    return this._sessGroups[key] ?? dflt;
  }

  private _toggleSess(key: string, open: boolean): void {
    if (this._sessQuery) {
      this._sessSearchOpen.set(key, !open);
    } else {
      this._sessGroups[key] = !open;
      this._ctx.storage.set(SESS_GROUPS_STORAGE_KEY, this._sessGroups);
    }
    this._paintBody();
  }

  private _paintSessionsBody(): void {
    this._paintSessModeToggle();
    const allTopics = this._ctx.topics.list() as unknown as readonly Topic[];
    const owners = runOwners(allTopics);
    const sessTopics = allTopics.filter((t) => Boolean(owners[t.id]));
    const tree = topicTree(sessTopics);
    tree.roots.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    for (const kids of Object.values(tree.kids)) {
      kids.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    }
    const snap = this._store.snapshot();
    const tasks = snap.tasks && [...snap.tasks, ...snap.archive.names];
    const taskOf = runTaskResolver(tasks);
    const q = this._sessQuery;
    const roots = q
      ? tree.roots.filter((root) => {
          const taskName = taskOf(root as unknown as TopicInfo)?.name ?? '';
          return subtreeOf(root.id, sessTopics).some((member) => matchesSessionQuery(member, q, taskName));
        })
      : tree.roots;
    if (roots.length === 0) {
      render(html`<div class="sched-empty">${tr('sched.noSessions')}</div>`, this._listHost);
      this._topicRows.syncOpenMenu();
      return;
    }
    const activeId = this._ctx.topics.active()?.id ?? '';
    const nowMs = this._now();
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
    render(
      renderSessionList({
        roots,
        sessTopics,
        tree,
        tasks,
        groupBy: this._sessGroupBy,
        below: readFoldBelow(this._ctx.storage),
        searching: q !== '',
        activeId,
        onScreen: this._deps.getOnScreen?.() ?? [activeId],
        nowMs,
        renderCtx,
        folded: q ? Object.fromEntries(sessTopics.map((t) => [t.id, false])) : this._sessFolded,
        unreadOf: this._unreadOf,
        isOpen: (key, dflt) => this._isSessOpen(key, dflt),
        onToggle: (key, open) => this._toggleSess(key, open),
      }),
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
  subtab: ScheduleSubtab = 'tasks',
): SchedulesViewController {
  return new SchedulesView(ctx, store, deps, resolveTaskMenu, subtab);
}
