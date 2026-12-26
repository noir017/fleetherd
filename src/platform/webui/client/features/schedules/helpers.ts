import type {
  SchedulePanelFormContext,
  SchedulePanelRunStatus,
  SchedulePanelSetting,
  SchedulePanelShape,
  SchedulePanelTask,
  SchedulePanelTaskDetail,
  SchedulePanelTaskName,
} from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import type { ScheduleTargetRequest } from '../../../protocol.js';
import { FIXED_SESSION_WINDOW_MS, longGapOf, parseWhen } from '../../../../../core/schedule-time.js';
import {
  compareIndexLabels,
  type FilterBarGroup,
  type FilterBarOption,
  type FilterBarState,
  INDEX_OTHER_KEY,
  indexKeyOf,
} from '../../components/index.js';
import { type MessageKey, t as tr } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { runTitleParts } from '../topics/title.js';
import { splitTitle } from '../topics/tree.js';
import { formatDayLabel, formatDuration, formatTimeLeft } from './describe.js';
import type { TaskEditPayload, TaskPageDetail } from './types.js';

export { formatDuration, formatTimeLeft } from './describe.js';

const MONTH_KEYS: readonly MessageKey[] = [
  'age.month0',
  'age.month1',
  'age.month2',
  'age.month3',
  'age.month4',
  'age.month5',
  'age.month6',
  'age.month7',
  'age.month8',
  'age.month9',
  'age.month10',
  'age.month11',
];

const RUN_STATUS_KEYS: Record<string, MessageKey> = {
  ok: 'sched.runOk',
  failed: 'sched.runFailed',
  refused: 'sched.runRefused',
  interrupted: 'sched.runInterrupted',
  skipped: 'sched.runSkipped',
  missed: 'sched.runMissed',
};

export interface SessionGroup {
  readonly key: string;
  readonly label: string;
  readonly items: TopicInfo[];
  unread: number;
  running: number;
  asking: number;
  current: boolean;
}

export type TaskGroupBy = 'tag' | 'kind' | 'agent' | 'none';

export interface TaskGroup {
  readonly key: string;
  readonly label: string;
  /** The group's letter on the index bar; tail groups (uncategorized, ended) sit under '#'. */
  readonly indexKey: string;
  readonly items: SchedulePanelTask[];
  failing: number;
  readonly ended: boolean;
  /** Starts folded: what the list keeps out of the way until asked (ended tasks, background commands). */
  readonly folded: boolean;
  /** How many there are, when `items` are only the ones loaded so far (the archive). */
  readonly total?: number;
}

export interface TaskGroupsResult {
  readonly flat: SchedulePanelTask[];
  readonly groups: TaskGroup[];
  /** One-time background commands (isBackgroundRun), running or ended, apart from the tasks proper. */
  readonly background: TaskGroup | null;
  readonly ended: TaskGroup | null;
}

export interface TaskFormValues {
  readonly name: string;
  readonly kind: 'agent' | 'bash';
  readonly session: 'new' | 'daily' | 'fixed';
  readonly text: string;
  readonly whenMode: 'cron' | 'at';
  readonly cron: string;
  readonly at: string;
  readonly tz: string;
  readonly agent: string;
  readonly model: string;
  readonly host: string;
  readonly cwd: string;
  readonly timeout: string;
  readonly bashSession: '' | 'fixed' | 'new' | 'daily';
  readonly notify: string;
  readonly notifyChannels: string;
  readonly wake: boolean;
  readonly wakeOn: string;
  readonly wakeMax: string;
  readonly wakePrompt: string;
  readonly targetKind: string;
  readonly targetOther: string;
  readonly tags: string;
  readonly priority: string;
  /** An iteration's id; empty for none. */
  readonly iterate: string;
}

export function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return tr('common.networkError');
}

export function monthName(index: number): string {
  const key = MONTH_KEYS[index];
  return key ? tr(key) : '';
}

export function runStatusWord(status: string): string {
  const key = RUN_STATUS_KEYS[status];
  return key ? tr(key) : status;
}

export function formatDurationInput(ms: number): string {
  if (ms % 3600000 === 0) return `${ms / 3600000}h`;
  if (ms % 60000 === 0) return `${ms / 60000}m`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

export function parseDurationInput(raw: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(String(raw).trim());
  if (!match) return null;
  const unit = (match[2] || 's').toLowerCase();
  const mult: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000 };
  const factor = mult[unit];
  if (!factor) return null;
  return Math.round(parseFloat(match[1] || '0') * factor);
}

export function formatRelativeAge(at: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - at);
  if (diff < 60000) return tr('age.secAgo', { n: Math.max(1, Math.floor(diff / 1000)) });
  if (diff < 3600000) return tr('age.minAgo', { n: Math.floor(diff / 60000) });
  if (diff < 86400000) return tr('age.hourAgo', { n: Math.floor(diff / 3600000) });
  return tr('age.dayAgo', { n: Math.floor(diff / 86400000) });
}

export function formatDueIn(at: number, nowMs: number): string {
  if (at <= nowMs) return tr('sched.dueNow');
  return tr('sched.inLeft', { left: formatTimeLeft(at - nowMs) });
}

export function taskStatusKey(t: SchedulePanelTask): 'running' | 'paused' | 'active' | 'ended' {
  if (t.running) return 'running';
  if (t.state === 'paused') return 'paused';
  if (t.state === 'active') return 'active';
  return 'ended';
}

export function isEndedTask(t: SchedulePanelTask): boolean {
  return t.state === 'expired' || t.state === 'done';
}

/**
 * A one-time waking bash task — what `schedule background` registers: a command an agent ran once
 * for its conversation, not a task anyone keeps. The list groups them apart (groupTasks).
 */
export function isBackgroundRun(t: SchedulePanelTask): boolean {
  return t.kind === 'bash' && t.at !== undefined && t.wakeOn !== undefined;
}

export function taskRecentRuns(t: SchedulePanelTask): readonly SchedulePanelRunStatus[] {
  if (t.recent) return t.recent;
  return t.last ? [t.last.status] : [];
}

export function taskFailStreak(t: SchedulePanelTask): number {
  if (typeof t.failStreak === 'number') return t.failStreak;
  let streak = 0;
  for (const status of taskRecentRuns(t)) {
    if (status === 'failed' || status === 'refused') streak++;
    else break;
  }
  return streak;
}

export function taskAgentOf(t: SchedulePanelTask): string {
  if (t.kind !== 'agent') return '';
  if (t.agent) return t.agent;
  const head = (t.run || '').split(' \u00b7 ')[0]?.trim() ?? '';
  return head;
}

export function taskTags(t: SchedulePanelTask): string[] {
  return t.tags && t.tags.length > 0 ? t.tags : [];
}

export function parseTagList(raw: string): string[] {
  return String(raw)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

export function resolveTargetShort(t: SchedulePanelTask, topics: readonly TopicInfo[]): string {
  if (t.targetTopic) {
    const found = topics.find((item) => item.id === t.targetTopic);
    if (found) return (found.title && splitTitle(found.title).rest) || found.title || t.targetTopic;
  }
  return t.target;
}

export function formatLastRun(t: SchedulePanelTask, nowMs: number): string {
  if (!t.last) return '';
  const word = runStatusWord(t.last.status);
  let out = tr('sched.lastRun', { status: word, ago: formatRelativeAge(t.last.at, nowMs) });
  if (t.last.durationMs != null) out += ` \u00b7 ${formatDuration(t.last.durationMs)}`;
  if (t.last.error) out += ` \u2014 ${t.last.error}`;
  return out;
}

export function formatLastRunShort(t: SchedulePanelTask, nowMs: number): string {
  if (!t.last) return '';
  return tr('sched.lastShort', {
    status: runStatusWord(t.last.status),
    ago: formatRelativeAge(t.last.at, nowMs),
  });
}

export function buildFilterGroups(tasks: readonly SchedulePanelTask[]): FilterBarGroup[] {
  const counts = { running: 0, active: 0, failing: 0, paused: 0, ended: 0 };
  const tags: Record<string, number> = {};
  const order: string[] = [];
  let untagged = 0;

  for (const t of tasks) {
    const list = taskTags(t);
    counts[taskStatusKey(t)]++;
    if (taskFailStreak(t) >= 1) counts.failing++;
    if (list.length === 0) untagged++;
    for (const tag of list) {
      if (tags[tag] === undefined) {
        tags[tag] = 0;
        order.push(tag);
      }
      tags[tag] = (tags[tag] ?? 0) + 1;
    }
  }
  order.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const tagIcon = icon('tag');
  const tagOpts: FilterBarOption[] = order.map((tag) => ({
    value: tag,
    label: tag,
    icon: tagIcon,
    count: tags[tag] ?? 0,
  }));
  tagOpts.push({ value: ' untagged', label: tr('sched.untagged'), icon: tagIcon, count: untagged });

  return [
    {
      id: 'status',
      label: tr('sched.sortStatus'),
      options: [
        { value: 'running', label: tr('sched.statusRunning'), short: tr('filter.runShort'), icon: icon('play'), count: counts.running },
        { value: 'active', label: tr('sched.statusActive'), short: tr('sched.statusActive'), icon: icon('clock'), count: counts.active },
        { value: 'failing', label: tr('sched.statusFailing'), short: tr('sched.statusFailingShort'), icon: icon('failed'), count: counts.failing },
        { value: 'paused', label: tr('sched.statusPaused'), short: tr('sched.statusPausedShort'), icon: icon('pause'), count: counts.paused },
        { value: 'ended', label: tr('sched.statusEnded'), short: tr('sched.statusEndedShort'), icon: icon('stop'), count: counts.ended },
      ],
    },
    { id: 'tags', label: tr('sched.tags'), options: tagOpts },
  ];
}

export function matchesTaskFilter(
  t: SchedulePanelTask,
  words: readonly string[],
  sel: Record<string, string[] | undefined>,
  topics: readonly TopicInfo[],
): boolean {
  if (words.length > 0) {
    const targetText = tr('sched.postsTo', { target: resolveTargetShort(t, topics) });
    const hay = `${t.name || ''} ${t.detail || ''} ${t.target || ''} ${targetText}`.toLowerCase();
    for (const w of words) {
      if (!hay.includes(w)) return false;
    }
  }
  const statusSel = sel.status;
  if (statusSel && statusSel.length > 0) {
    const hit = statusSel.includes(taskStatusKey(t)) || (statusSel.includes('failing') && taskFailStreak(t) >= 1);
    if (!hit) return false;
  }
  const tagSel = sel.tags;
  if (tagSel && tagSel.length > 0) {
    const tags = taskTags(t);
    const hit = tags.length === 0 ? tagSel.includes(' untagged') : tags.some((tag) => tagSel.includes(tag));
    if (!hit) return false;
  }
  return true;
}

export function filterAndSortTasks(
  tasks: readonly SchedulePanelTask[],
  fs: Pick<FilterBarState, 'q' | 'sel' | 'sort' | 'dir'>,
  topics: readonly TopicInfo[],
): SchedulePanelTask[] {
  const words = fs.q.trim() ? fs.q.trim().toLowerCase().split(/\s+/) : [];
  const rows: Array<{ t: SchedulePanelTask; i: number }> = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (t && matchesTaskFilter(t, words, fs.sel, topics)) rows.push({ t, i });
  }
  const sort = fs.sort || 'status';
  const desc = fs.dir === 'desc';
  if (sort === 'priority') {
    return rows
      .slice()
      .sort((a, b) => (taskPriority(b.t) - taskPriority(a.t)) * (desc ? -1 : 1) || a.i - b.i)
      .map((r) => r.t);
  }
  if (sort === 'status') {
    return rows
      .slice()
      .sort((a, b) => (a.i - b.i) * (desc ? -1 : 1))
      .map((r) => r.t);
  }
  const getKey = (r: { t: SchedulePanelTask; i: number }): number | undefined => {
    if (sort === 'next') return r.t.nextAt;
    if (sort === 'last') return r.t.last?.at;
    return r.t.createdAt;
  };
  const valued: Array<{ t: SchedulePanelTask; i: number }> = [];
  const missing: Array<{ t: SchedulePanelTask; i: number }> = [];
  for (const r of rows) (getKey(r) === undefined ? missing : valued).push(r);
  valued.sort((a, b) => {
    const d = (getKey(a) ?? 0) - (getKey(b) ?? 0);
    return d !== 0 ? (desc ? -d : d) : a.i - b.i;
  });
  return valued.concat(missing).map((r) => r.t);
}

function taskGroupMeta(t: SchedulePanelTask, groupBy: Exclude<TaskGroupBy, 'none'>): {
  key: string;
  label: string;
  tail: boolean;
} {
  if (groupBy === 'tag') {
    const first = taskTags(t)[0];
    if (first) return { key: `tag:${first}`, label: first, tail: false };
    return { key: 'tag:__untagged__', label: tr('sched.groupUncategorized'), tail: true };
  }
  if (groupBy === 'kind') {
    return t.kind === 'bash'
      ? { key: 'kind:bash', label: tr('sched.groupKindBash'), tail: false }
      : { key: 'kind:agent', label: tr('sched.groupKindAgent'), tail: false };
  }
  const agent = taskAgentOf(t);
  if (agent) return { key: `agent:${agent}`, label: agent, tail: false };
  return { key: 'agent:__bash__', label: tr('sched.groupKindBash'), tail: true };
}

/** A group of its own at the list's tail, folded until opened: ended tasks, background commands. */
function tailGroup(key: string, label: string, items: SchedulePanelTask[], ended: boolean): TaskGroup | null {
  if (items.length === 0) return null;
  const failing = items.filter((t) => taskFailStreak(t) >= 1).length;
  return { key, label, indexKey: INDEX_OTHER_KEY, items, failing, ended, folded: true };
}

export function groupTasks(tasks: readonly SchedulePanelTask[], groupBy: TaskGroupBy): TaskGroupsResult {
  const live: SchedulePanelTask[] = [];
  const endedItems: SchedulePanelTask[] = [];
  const backgroundItems: SchedulePanelTask[] = [];
  for (const t of tasks) {
    if (isBackgroundRun(t)) backgroundItems.push(t);
    else if (isEndedTask(t)) endedItems.push(t);
    else live.push(t);
  }
  const ended = tailGroup('ended', tr('sched.groupEnded'), endedItems, true);
  const background = tailGroup('background', tr('sched.groupBackground'), backgroundItems, false);
  if (groupBy === 'none') {
    return { flat: live, groups: [], background, ended };
  }
  const named = new Map<string, TaskGroup>();
  let tail: TaskGroup | null = null;
  for (const t of live) {
    const meta = taskGroupMeta(t, groupBy);
    let group: TaskGroup | null | undefined = meta.tail ? tail : named.get(meta.key);
    if (!group) {
      group = {
        key: meta.key,
        label: meta.label,
        indexKey: meta.tail ? INDEX_OTHER_KEY : indexKeyOf(meta.label),
        items: [],
        failing: 0,
        ended: false,
        folded: false,
      };
      if (meta.tail) tail = group;
      else named.set(meta.key, group);
    }
    group.items.push(t);
    if (taskFailStreak(t) >= 1) group.failing++;
  }
  const groups = Array.from(named.values()).sort((a, b) => compareIndexLabels(a.label, b.label));
  if (tail) groups.push(tail);
  return { flat: [], groups, background, ended };
}

/**
 * The archive's group, last in the list: the loaded tasks the filter matches, in the archive's own
 * order (the last to end first). Null when there is nothing to show or load under this filter.
 */
export function archivedGroup(
  archive: { readonly count: number; readonly tasks: readonly SchedulePanelTask[] },
  fs: Pick<FilterBarState, 'q' | 'sel'>,
  topics: readonly TopicInfo[],
): TaskGroup | null {
  const status = fs.sel.status ?? [];
  if (archive.count === 0 || (status.length > 0 && !status.includes('ended') && !status.includes('failing'))) return null;
  const items = filterAndSortTasks(archive.tasks, { q: fs.q, sel: fs.sel, sort: 'status', dir: 'asc' }, topics);
  const filtering = fs.q.trim() !== '' || Object.values(fs.sel).some((v) => v && v.length > 0);
  if (items.length === 0 && archive.tasks.length >= archive.count) return null;
  return {
    key: 'archived',
    label: tr('sched.groupArchived'),
    indexKey: INDEX_OTHER_KEY,
    items,
    failing: 0,
    ended: true,
    folded: true,
    ...(filtering ? {} : { total: archive.count }),
  };
}

export type SessionGroupBy = 'task' | 'day';

export function normalizeSessionGroupBy(raw: unknown): SessionGroupBy {
  return raw === 'day' ? 'day' : 'task';
}

export function taskPriority(task: Pick<SchedulePanelTask, 'priority'> | undefined): number {
  return task?.priority ?? 0;
}

/** True when nothing folds (`below` null) or the priority is at or above the threshold. */
export function aboveFold(priority: number, below: number | null): boolean {
  return below === null || priority >= below;
}

/** The runs of one task in the Scheduled sessions list, grouped by task. */
export interface TaskSessionGroup {
  /** `task:<id>`, or `name:<task name>` for a run whose topic predates the task id being recorded. */
  readonly key: string;
  readonly label: string;
  readonly priority: number;
  /** The task was deleted: neither in the list nor archived; only known once the list has loaded. */
  readonly gone: boolean;
  readonly bash: boolean;
  /** Each run's top topic, newest first. */
  readonly items: TopicInfo[];
}

/** A run topic's task name, from its title: `[agent] ⏰ <name> · <time>`. */
export function runTaskName(t: Pick<TopicInfo, 'title'>): string {
  return runTitleParts(splitTitle(t.title || '').rest).name;
}

/** A run nobody was told of. A starred one stands with the others. */
export function isQuietRun(t: Pick<TopicInfo, 'quiet' | 'starred'>): boolean {
  return t.quiet === true && !t.starred;
}

/** When the person was last told of a run of the group; 0 when they never were. */
function lastTold(g: TaskSessionGroup): number {
  return g.items.find((t) => !isQuietRun(t))?.lastAt || 0;
}

/**
 * Group the runs' top topics by the task that opened them, highest priority first, then the task
 * whose run was most recent, those nobody was told of aside: they move no group, and a task with no
 * other goes by its name. `tasks` is null while the list is still loading: nothing is called
 * deleted then, and every priority reads as 0 until it arrives.
 */
export function groupSessionsByTask(
  roots: readonly TopicInfo[],
  tasks: readonly SchedulePanelTaskName[] | null,
): TaskSessionGroup[] {
  const taskOf = runTaskResolver(tasks);
  const groups = new Map<string, TaskSessionGroup>();
  for (const root of roots) {
    const name = runTaskName(root);
    const task = taskOf(root);
    const key = task ? `task:${task.id}` : root.task ? `task:${root.task}` : `name:${name}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        label: task?.name ?? name,
        priority: taskPriority(task),
        gone: tasks !== null && !task,
        bash: task?.kind === 'bash',
        items: [],
      };
      groups.set(key, g);
    }
    g.items.push(root);
  }
  const out = [...groups.values()];
  for (const g of out) g.items.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  return out.sort((a, b) => b.priority - a.priority || lastTold(b) - lastTold(a) || (lastTold(a) ? 0 : a.label.localeCompare(b.label)));
}

/**
 * The task a run topic belongs to: by the id its topic recorded, else — for a topic from before the
 * id was recorded — by the name in its title, when exactly one task has that name.
 */
export function runTaskResolver(
  tasks: readonly SchedulePanelTaskName[] | null,
): (root: Pick<TopicInfo, 'title' | 'task'>) => SchedulePanelTaskName | undefined {
  const byId = new Map((tasks ?? []).map((t) => [t.id, t] as const));
  const byName = new Map<string, SchedulePanelTaskName | null>();
  for (const t of tasks ?? []) byName.set(t.name, byName.has(t.name) ? null : t);
  return (root) => (root.task ? byId.get(root.task) : (byName.get(runTaskName(root)) ?? undefined));
}

export function scheduledSessions(topics: readonly TopicInfo[]): TopicInfo[] {
  return topics.filter((t) => Boolean(t.scheduled)).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
}

export interface ScheduledSessionEntry {
  readonly topic: TopicInfo;
  readonly depth: number;
}

export function collectScheduledSessionTree(topics: readonly TopicInfo[]): ScheduledSessionEntry[] {
  const byId = new Map<string, TopicInfo>();
  for (const t of topics) byId.set(t.id, t);

  const childrenByParent = new Map<string, TopicInfo[]>();
  const roots: TopicInfo[] = [];
  for (const t of topics) {
    if (t.scheduled) {
      roots.push(t);
      continue;
    }
    if (t.parent) {
      const list = childrenByParent.get(t.parent) ?? [];
      list.push(t);
      childrenByParent.set(t.parent, list);
    }
  }
  roots.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));

  const out: ScheduledSessionEntry[] = [];
  const visited = new Set<string>();
  const walk = (node: TopicInfo, depth: number): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    out.push({ topic: node, depth });
    const kids = childrenByParent.get(node.id);
    if (!kids) return;
    kids.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    for (const child of kids) walk(child, Math.min(depth + 1, 3));
  };
  for (const root of roots) walk(root, 0);
  return out;
}

export function harnessClass(harness: string | undefined): string {
  const h = (harness || '').toLowerCase();
  if (h === 'claude') return 'fh-hc fh-hc--claude';
  if (h === 'codex') return 'fh-hc fh-hc--codex';
  if (h === 'opencode') return 'fh-hc fh-hc--opencode';
  if (h === 'agy') return 'fh-hc fh-hc--agy';
  if (h === 'gemini') return 'fh-hc fh-hc--gemini';
  if (h === 'dsh') return 'fh-hc fh-hc--dsh';
  return 'fh-hc';
}

function sessionGroupMeta(at: Date | null, now: Date): { key: string; label: string } {
  if (!at) return { key: 'x:earlier', label: tr('sched.earlier') };
  const sameMonth = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth();
  const month = String(at.getMonth() + 1).padStart(2, '0');
  if (!sameMonth) {
    return {
      key: `m:${at.getFullYear()}-${month}`,
      label: tr('sched.monthLabel', { month: monthName(at.getMonth()), y: at.getFullYear() }),
    };
  }
  const key = `d:${at.getFullYear()}-${month}-${String(at.getDate()).padStart(2, '0')}`;
  return { key, label: formatDayLabel(at.getTime(), now.getTime()) };
}

export function groupScheduledSessions(
  list: readonly TopicInfo[],
  activeTopicId: string | undefined,
  unreadOf: (t: TopicInfo) => number,
  nowMs: number,
): SessionGroup[] {
  const now = new Date(nowMs);
  const out: SessionGroup[] = [];
  const byKey = new Map<string, SessionGroup>();

  for (const t of list) {
    const at = t.lastAt ? new Date(t.lastAt) : null;
    const { key, label } = sessionGroupMeta(at, now);
    let g = byKey.get(key);
    if (!g) {
      g = { key, label, items: [], unread: 0, running: 0, asking: 0, current: false };
      byKey.set(key, g);
      out.push(g);
    }
    g.items.push(t);
    if (t.id === activeTopicId) g.current = true;
    g.unread += unreadOf(t);
    if (t.running) g.running++;
    if (t.asking) g.asking++;
  }
  const earlierIdx = out.findIndex((item) => item.key === 'x:earlier');
  if (earlierIdx >= 0 && earlierIdx < out.length - 1) {
    const [earlier] = out.splice(earlierIdx, 1);
    if (earlier) out.push(earlier);
  }
  return out;
}

export function taskAssociatedSessions(
  detail: SchedulePanelTaskDetail,
  topics: readonly TopicInfo[],
): TopicInfo[] {
  const runTopics = new Set<string>();
  for (const r of detail.runs) {
    if (r.topic) runTopics.add(r.topic);
  }
  return topics
    .filter((t) => t.task === detail.task.id || runTopics.has(t.id))
    .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
}

export function createNewTaskDetail(form: SchedulePanelFormContext): TaskPageDetail {
  return {
    ...form,
    task: null,
    runs: [],
    fields: { name: '', tz: form.tz, prompt: '', agent: form.agent, session: 'new', target: '' },
  };
}

export function resolveFormShape(kind: 'agent' | 'bash', session: 'new' | 'daily' | 'fixed'): SchedulePanelShape {
  if (kind === 'bash') return 'bash';
  return session;
}

function resolveInitialTargetKind(
  detail: TaskPageDetail,
  topics: readonly TopicInfo[],
  activeTopicId: string | undefined,
): string {
  if (detail.task) {
    const targetId = detail.task.targetTopic;
    return targetId && topics.some((t) => t.id === targetId) ? `topic:${targetId}` : 'other';
  }
  if (activeTopicId && topics.some((t) => t.id === activeTopicId && !t.scheduled && !t.parent)) {
    return `topic:${activeTopicId}`;
  }
  const first = topics.find((t) => !t.scheduled && !t.parent);
  return first ? `topic:${first.id}` : 'other';
}

function initialWakeFields(
  f: TaskPageDetail['fields'],
): Pick<TaskFormValues, 'bashSession' | 'notify' | 'notifyChannels' | 'wake' | 'wakeOn' | 'wakeMax' | 'wakePrompt'> {
  return {
    bashSession: f.command !== undefined ? (f.session ?? '') : '',
    notify: f.notify ?? '',
    notifyChannels: f.notifyChannels?.join(', ') ?? '',
    wake: Boolean(f.wake),
    wakeOn: f.wakeOn ?? 'any',
    wakeMax: f.wakeMax !== undefined ? String(f.wakeMax) : '',
    wakePrompt: f.wakePrompt ?? '',
  };
}

function initialLabels({ task, fields }: TaskPageDetail): Pick<TaskFormValues, 'tags' | 'priority' | 'iterate'> {
  return { tags: task ? task.tags.join(', ') : '', priority: String(taskPriority(task ?? undefined)), iterate: fields.iterate ?? '' };
}

export function initialFormValues(
  detail: TaskPageDetail,
  topics: readonly TopicInfo[],
  activeTopicId: string | undefined,
): TaskFormValues {
  const f = detail.fields;
  const isBash = f.command !== undefined;
  const targetKind = resolveInitialTargetKind(detail, topics, activeTopicId);
  const defaultHost = f.agent ? detail.agentHosts[f.agent] : undefined;
  const defaultAgent = [f.agent, detail.agent, detail.agents[0]].find(Boolean) ?? '';

  return {
    name: f.name,
    kind: isBash ? 'bash' : 'agent',
    session: f.session || 'new',
    text: (isBash ? f.command : f.prompt) ?? '',
    whenMode: f.at !== undefined ? 'at' : 'cron',
    cron: f.cron ?? '',
    at: f.at ? f.at.replace(' ', 'T') : '',
    tz: f.tz,
    agent: defaultAgent,
    model: f.model ?? '',
    host: f.host ?? defaultHost ?? '',
    cwd: f.cwd ?? '',
    timeout: f.timeoutMs ? formatDurationInput(f.timeoutMs) : '',
    ...initialWakeFields(f),
    targetKind,
    targetOther: targetKind === 'other' ? f.target : '',
    ...initialLabels(detail),
  };
}

/** The form's priority: empty is the default 0; anything but a whole number is null. */
export function parsePriorityInput(raw: string): number | null {
  const s = raw.trim();
  if (!s) return 0;
  if (!/^[-+]?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function diffWhenFields(
  values: TaskFormValues,
  prev: TaskPageDetail['fields'],
  isNew: boolean,
  out: TaskEditPayload,
): string | null {
  const tz = values.tz.trim();
  if (isNew || tz !== prev.tz) out.tz = tz;
  if (values.whenMode === 'at') {
    const at = values.at.replace('T', ' ').trim();
    if (!at) return tr('taskPage.pickDateErr');
    if (isNew || prev.at === undefined || at !== prev.at || out.tz !== undefined) out.at = at;
  } else {
    const cron = values.cron.trim();
    if (isNew || prev.cron === undefined || cron !== prev.cron) out.cron = cron;
  }
  return null;
}

function diffNullableStr(val: string, prev: string | undefined, isNew: boolean, force: boolean): string | null | undefined {
  const changed = force || (isNew ? Boolean(val) : val !== (prev || ''));
  return changed ? (val || null) : undefined;
}

function diffTimeoutSetting(
  raw: string,
  prevMs: number | undefined,
  isNew: boolean,
  turned: boolean,
  out: TaskEditPayload,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = parseDurationInput(trimmed);
  if (ms === null || ms <= 0) return tr('taskPage.timeoutErr');
  if (isNew || turned || ms !== prevMs) out.timeoutMs = ms;
  return null;
}

function diffWakeLongLived(
  values: TaskFormValues,
  prev: TaskPageDetail['fields'],
  fresh: boolean,
  out: TaskEditPayload,
): void {
  if (values.bashSession !== 'new' && values.bashSession !== 'daily') return;
  if (values.agent && (fresh || values.agent !== prev.agent)) out.agent = values.agent;
  const model = values.model.trim();
  if (fresh) {
    if (model) out.model = model;
    return;
  }
  const nextModel = diffNullableStr(model, prev.model, false, false);
  if (nextModel !== undefined) out.model = nextModel;
}

function parseWakeMaxInput(raw: string, session: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const value = trimmed ? Number(trimmed) : session === 'fixed' ? 3 : null;
  if (value !== null && (!Number.isInteger(value) || value < 1 || value > 100)) {
    return { ok: false, error: tr('taskPage.wakeMaxErr') };
  }
  return { ok: true, value };
}

function diffWakeSetting(
  values: TaskFormValues,
  prev: TaskPageDetail['fields'],
  isNew: boolean,
  turned: boolean,
  out: TaskEditPayload,
): string | null {
  if (!values.wake) {
    if (!isNew && !turned && prev.wake) out.wake = false;
    return null;
  }
  const wakeOn = values.wakeOn.trim() || 'any';
  const wakeSession = values.bashSession || 'fixed';
  const parsedMax = parseWakeMaxInput(values.wakeMax, wakeSession);
  if (!parsedMax.ok) return parsedMax.error;
  const wakeMax = parsedMax.value;
  const wakePrompt = values.wakePrompt.trim();
  const fresh = isNew || turned || !prev.wake;
  if (fresh) {
    out.wake = true;
    out.wakeOn = wakeOn;
    if (wakeMax !== null) out.wakeMax = wakeMax;
    if (wakePrompt) out.wakePrompt = wakePrompt;
    diffWakeLongLived(values, prev, true, out);
    return null;
  }
  if (wakeOn !== (prev.wakeOn ?? 'any')) out.wakeOn = wakeOn;
  if (wakeMax !== (prev.wakeMax ?? null)) out.wakeMax = wakeMax;
  const nextPrompt = diffNullableStr(wakePrompt, prev.wakePrompt, isNew, false);
  if (nextPrompt !== undefined) out.wakePrompt = nextPrompt;
  diffWakeLongLived(values, prev, false, out);
  return null;
}

function diffShapeSettings(
  values: TaskFormValues,
  prev: TaskPageDetail['fields'],
  keeps: readonly SchedulePanelSetting[],
  isNew: boolean,
  turned: boolean,
  out: TaskEditPayload,
): string | null {
  const has = (k: SchedulePanelSetting): boolean => keeps.includes(k);
  if (has('agent') && values.agent && (isNew || turned || values.agent !== prev.agent)) {
    out.agent = values.agent;
  }
  if (has('model')) {
    const next = diffNullableStr(values.model.trim(), prev.model, isNew, false);
    if (next !== undefined) out.model = next;
  }
  if (has('host')) {
    const next = diffNullableStr(values.host, prev.host, isNew, isNew || turned);
    if (next !== undefined) out.host = next;
  }
  if (has('cwd')) {
    const next = diffNullableStr(values.cwd.trim(), prev.cwd, isNew, false);
    if (next !== undefined) out.cwd = next;
  }
  if (has('timeout')) {
    const err = diffTimeoutSetting(values.timeout, prev.timeoutMs, isNew, turned, out);
    if (err) return err;
  }
  if (has('notify')) {
    const next = diffNullableStr(values.notify.trim(), prev.notify, isNew, false);
    if (next !== undefined) out.notify = next;
  }
  return has('wake') ? diffWakeSetting(values, prev, isNew, turned, out) : null;
}

function resolveTargetRequest(values: TaskFormValues): ScheduleTargetRequest | null {
  if (values.targetKind.startsWith('topic:')) {
    return { topic: values.targetKind.slice(6) };
  }
  const channel = values.targetOther.trim();
  return channel ? { channel } : null;
}

function diffBodyAndSession(
  values: TaskFormValues,
  prev: TaskPageDetail['fields'],
  isNew: boolean,
  turned: boolean,
  out: TaskEditPayload,
): void {
  if (values.kind === 'bash') {
    if (isNew || turned || values.text !== prev.command) out.command = values.text;
    const nextBashSession = values.bashSession || undefined;
    const prevBashSession = prev.command !== undefined ? prev.session : undefined;
    if (nextBashSession !== undefined && (isNew || turned || nextBashSession !== prevBashSession)) {
      out.session = nextBashSession;
    }
    return;
  }
  if (isNew || turned || values.text !== prev.prompt) out.prompt = values.text;
  if (isNew || turned || values.session !== prev.session) out.session = values.session;
}

function targetChanged(detail: TaskPageDetail, target: ScheduleTargetRequest, topics: readonly TopicInfo[]): boolean {
  if ('channel' in target) return target.channel !== detail.fields.target;
  const own = detail.task?.targetTopic;
  return target.topic !== (own && topics.some((t) => t.id === own) ? own : '');
}

function diffTargetAndTags(
  detail: TaskPageDetail,
  values: TaskFormValues,
  isNew: boolean,
  topics: readonly TopicInfo[],
  out: TaskEditPayload,
): string | null {
  const target = resolveTargetRequest(values);
  if (!target) return tr('taskPage.targetErr');
  if (isNew || targetChanged(detail, target, topics)) out.target = target;

  const tags = parseTagList(values.tags);
  const prevTags = detail.task?.tags ?? [];
  if (isNew ? tags.length > 0 : tags.join(',') !== prevTags.join(',')) out.tags = tags;

  const priorityErr = diffPriority(detail, values, isNew, out);
  if (priorityErr) return priorityErr;

  const iterate = diffNullableStr(values.iterate, detail.fields.iterate, isNew, false);
  if (iterate !== undefined) out.iterate = iterate;

  const notifyChannels = parseTagList(values.notifyChannels);
  const prevChannels = detail.fields.notifyChannels ?? [];
  if (isNew ? notifyChannels.length > 0 : notifyChannels.join(',') !== prevChannels.join(',')) {
    out.notifyChannels = notifyChannels;
  }
  return null;
}

function diffPriority(detail: TaskPageDetail, values: TaskFormValues, isNew: boolean, out: TaskEditPayload): string | null {
  const priority = parsePriorityInput(values.priority);
  if (priority === null) return tr('taskPage.priorityErr');
  if (priority !== (isNew ? 0 : taskPriority(detail.task ?? undefined))) out.priority = priority;
  return null;
}

export function buildTaskEditDiff(
  detail: TaskPageDetail,
  values: TaskFormValues,
  isNew: boolean,
  topics: readonly TopicInfo[],
): { readonly error: string } | { readonly edit: TaskEditPayload } {
  const prev = detail.fields;
  const out: TaskEditPayload = {};
  const shape = resolveFormShape(values.kind, values.session);
  const keeps = detail.shapes[shape] ?? [];
  const turned = !isNew && values.kind !== (prev.command !== undefined ? 'bash' : 'agent');

  const name = values.name.trim();
  if (isNew ? Boolean(name) : name !== prev.name) out.name = name;

  const whenErr = diffWhenFields(values, prev, isNew, out);
  if (whenErr) return { error: whenErr };

  diffBodyAndSession(values, prev, isNew, turned, out);
  const shapeErr = diffShapeSettings(values, prev, keeps, isNew, turned, out);
  if (shapeErr) return { error: shapeErr };

  const tailErr = diffTargetAndTags(detail, values, isNew, topics, out);
  if (tailErr) return { error: tailErr };

  return { edit: out };
}

/**
 * Whether the form's prompt comes back to its conversation so long after that all of it is paid for again. The rule is
 * the gateway's (`longGapOf`), and so is the window it looks at: a task that stays where it is keeps its own.
 */
export function comesBackLate(detail: TaskPageDetail, values: TaskFormValues, topics: readonly TopicInfo[], now: number): boolean {
  // Not `<= 0`: a gateway from before this field sends none.
  if (!(detail.keepContextMs > 0) || resolveFormShape(values.kind, values.session) !== 'fixed') return false;
  const when = parseWhen({ tz: values.tz.trim(), ...(values.whenMode === 'at' ? { at: values.at } : { cron: values.cron }) }, { now, defaultTz: detail.tz });
  if ('error' in when) return false;
  const task = detail.task;
  const target = resolveTargetRequest(values);
  const stays = task?.kind === 'agent' && task.session === 'fixed' && target !== null && !targetChanged(detail, target, topics);
  const expiresAt = (stays ? task.expiresAt : undefined) ?? now + FIXED_SESSION_WINDOW_MS;
  return longGapOf({ when, expiresAt }, now, detail.keepContextMs) !== undefined;
}

export function isFormDirty(
  detail: TaskPageDetail,
  values: TaskFormValues,
  isNew: boolean,
  topics: readonly TopicInfo[],
): boolean {
  if (isNew) {
    return Boolean(
      values.name.trim() || values.text.trim() || values.cron.trim() || values.tags.trim() || parsePriorityInput(values.priority) !== 0,
    );
  }
  const diff = buildTaskEditDiff(detail, values, false, topics);
  return 'error' in diff || Object.keys(diff.edit).length > 0;
}

export function listTimeZones(): string[] {
  try {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
    return typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : [];
  } catch {
    return [];
  }
}
