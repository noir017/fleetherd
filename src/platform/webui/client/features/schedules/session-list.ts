import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import type { SchedulePanelTaskName } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { text } from '../../services/api.js';
import { runTitleParts } from '../topics/title.js';
import {
  topicDotHtml,
  wbTopicRowHtml,
  type TreeRow,
  type TreeRowOpts,
  type TreeRowRenderContext,
} from '../topics/topic-row-list.js';
import { createTreeWalker, isOlderProposal, needsYou, rowBusy, rowRunning, splitTitle, subtreeOf } from '../topics/tree.js';
import type { Topic, TopicTree } from '../topics/types.js';
import { formatClockOnly, formatDayLabel, formatShortDay } from './describe.js';
import {
  aboveFold,
  groupScheduledSessions,
  groupSessionsByTask,
  isQuietRun,
  runTaskResolver,
  taskPriority,
  type SessionGroupBy,
  type TaskSessionGroup,
} from './helpers.js';

/** Everything the Scheduled sessions list is drawn from; the view owns the state behind the callbacks. */
export interface SessionListInput {
  /** The runs' top topics that match the search, newest first. */
  readonly roots: readonly Topic[];
  readonly sessTopics: readonly Topic[];
  readonly tree: TopicTree;
  /** The tasks in the list and the archived ones these runs belong to; null while loading. */
  readonly tasks: readonly SchedulePanelTaskName[] | null;
  readonly groupBy: SessionGroupBy;
  /** Tasks below this priority fold into one group at the bottom; null folds nothing. */
  readonly below: number | null;
  readonly searching: boolean;
  readonly activeId: string;
  /** ListView.onScreen: a result in front of the person asks for nothing. */
  readonly onScreen: readonly string[];
  readonly nowMs: number;
  readonly renderCtx: TreeRowRenderContext;
  readonly folded: Readonly<Record<string, boolean>>;
  readonly unreadOf: (t: TopicInfo) => number;
  /** Whether the group `key` is open, `dflt` when the person has not said. */
  readonly isOpen: (key: string, dflt: boolean) => boolean;
  readonly onToggle: (key: string, open: boolean) => void;
}

interface Stats {
  /** Runs with something unread anywhere in their subtree. */
  unread: number;
  asking: number;
  failed: number;
  running: number;
  current: boolean;
}

const LOW_KEY = 'low';

function statsOf(roots: readonly Topic[], input: SessionListInput): Stats {
  const s: Stats = { unread: 0, asking: 0, failed: 0, running: 0, current: false };
  for (const root of roots) {
    let unread = false;
    for (const t of subtreeOf(root.id, input.sessTopics)) {
      if (t.id === input.activeId) s.current = true;
      if (input.unreadOf(t as unknown as TopicInfo) > 0) unread = true;
      if (t.asking) s.asking++;
      else if (t.running) s.running++;
      if (t.stage === 'failed') s.failed++;
    }
    if (unread) s.unread++;
  }
  return s;
}

function flagsHtml(s: Stats, open: boolean): TemplateResult {
  return html`${s.unread > 0 ? html`<span class="sess-group-flag unread">${tr('sched.unreadSessions', { count: s.unread })}</span>` : nothing}${
    s.asking > 0 ? html`<span class="sess-group-flag asking">${tr('sched.awaitingCount', { count: s.asking })}</span>` : nothing
  }${s.failed > 0 ? html`<span class="sess-group-flag failing">${tr('sched.failingCount', { count: s.failed })}</span>` : nothing}${
    !open && s.running > 0 ? html`<span class="sess-group-flag running">${tr('sched.runningCount', { count: s.running })}</span>` : nothing
  }`;
}

function flagged(s: Stats, open: boolean): boolean {
  return s.unread > 0 || s.asking > 0 || s.failed > 0 || (!open && s.running > 0);
}

function caret(open: boolean): TemplateResult {
  return html`<span class="sess-group-caret">${unsafeHTML(open ? icon('chevronDown') : icon('chevronRight'))}</span>`;
}

export function priorityChip(priority: number | undefined): TemplateResult | typeof nothing {
  if (!priority) return nothing;
  const up = priority > 0;
  return html`<span class=${`sched-prio ${up ? 'up' : 'down'}`} title=${tr('sched.priorityTitle', { value: priority })}
    >${unsafeHTML(icon(up ? 'arrowUp' : 'arrowDown'))}${Math.abs(priority)}</span
  >`;
}

const BASE_ROW: TreeRowOpts = { attr: 'data-topic', menu: 'sess', runs: true };

/** The rows of these runs, each with its sub-agents under it; `top` dresses a run's own row. */
function rowsHtml(roots: readonly Topic[], input: SessionListInput, top: (root: Topic) => Partial<TreeRowOpts>): string {
  const walker = createTreeWalker(input.tree, input.activeId, input.folded);
  for (const root of roots) {
    const t = input.renderCtx.topicById(root.id);
    if (t) walker.walk(t, 0);
  }
  const base = { ...BASE_ROW, moreTitle: tr('topic.topicActions') };
  return walker.rows.map((row: TreeRow) => wbTopicRowHtml(row, row.depth === 0 ? { ...base, ...top(row.t) } : base, input.renderCtx)).join('');
}

/**
 * A group's rows, the runs nobody was told of folded under the others: a check every few minutes leaves
 * thirty of them beside the one that found something. With no other there is nothing to fold them under.
 */
function foldedRowsHtml(key: string, roots: readonly Topic[], input: SessionListInput, top: (root: Topic) => Partial<TreeRowOpts>): TemplateResult {
  const told = roots.filter((t) => !isQuietRun(t));
  const quiet = roots.filter(isQuietRun);
  if (told.length === 0 || quiet.length === 0) return html`${unsafeHTML(rowsHtml(roots, input, top))}`;
  const stats = statsOf(quiet, input);
  const quietKey = `quiet:${key}`;
  const open = input.isOpen(quietKey, input.searching || stats.current);
  return html`${unsafeHTML(rowsHtml(told, input, top))}${lowHeadHtml(quietKey, 'sess-day-low', tr('sched.quietRuns'), String(quiet.length), stats, open, input, tr('sched.quietRunsTitle'))}${
    open ? unsafeHTML(rowsHtml(quiet, input, top)) : nothing
  }`;
}

function bashNote(bash: boolean): string | undefined {
  return bash ? tr('sched.bashOnly') : undefined;
}

/** The run's day and time, as a task group's header shows its latest: `Today 09:00`, `12-15 18:00`. */
function runWhen(root: Topic, nowMs: number): string {
  const clock = runTitleParts(splitTitle(root.title || '').rest).clock ?? formatClockOnly(root.lastAt || 0);
  return `${formatShortDay(root.lastAt || 0, nowMs)} ${clock}`;
}

function conclusionOf(root: Topic, bash: boolean): { text: string; cls: string } {
  if (root.line) return { text: root.line, cls: root.outcome?.kind === 'failed' && !root.asking ? ' is-failed' : '' };
  const note = bashNote(bash);
  return note ? { text: note, cls: ' is-empty' } : { text: '', cls: '' };
}

function taskGroupHtml(g: TaskSessionGroup, input: SessionListInput): TemplateResult {
  const roots = g.items as unknown as readonly Topic[];
  const latest = roots[0];
  if (!latest) return html``;
  const stats = statsOf(roots, input);
  const open = input.isOpen(g.key, input.searching || stats.current);
  const id = `sess-t-${g.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const line = conclusionOf(latest, g.bash);
  const rows = open
    ? foldedRowsHtml(g.key, roots, input, (t) => ({
        label: runTitleParts(splitTitle(t.title || '').rest).note ?? formatDayLabel(t.lastAt || 0, input.nowMs),
        outcome: { agent: false, empty: bashNote(g.bash) },
      }))
    : nothing;
  return html`<div class="sess-group sess-task-group" data-sess-task=${g.key}>
    <button
      type="button"
      class=${`sess-task-head${open ? ' open' : ''}${flagged(stats, open) ? ' has-flags' : ''}`}
      data-sgroup=${g.key}
      aria-expanded=${open ? 'true' : 'false'}
      aria-controls=${id}
      @click=${() => input.onToggle(g.key, open)}
    >
      ${caret(open)}
      ${unsafeHTML(topicDotHtml(latest, input.sessTopics, input.renderCtx.icons))}
      <span class="sess-task-name">
        <span class="sess-task-label">${g.label}</span>
        <span class="sess-group-count">${g.items.length}</span>
        ${priorityChip(g.priority)}
        ${g.gone ? html`<span class="sess-task-gone">${tr('sched.taskGone')}</span>` : nothing}
      </span>
      <span class="sess-task-when">${runWhen(latest, input.nowMs)}</span>
      ${line.text && !open ? html`<span class=${`sess-task-line${line.cls}`}>${line.text}</span>` : nothing}
      <span class="sess-task-flags">${flagsHtml(stats, open)}</span>
    </button>
    <div class="sess-group-rows" id=${id} ?hidden=${!open}>${rows}</div>
  </div>`;
}

function lowHeadHtml(
  key: string,
  cls: string,
  label: string,
  count: string,
  stats: Stats,
  open: boolean,
  input: SessionListInput,
  title = '',
): TemplateResult {
  return html`<button
    type="button"
    class=${`${cls}${open ? ' open' : ''}`}
    title=${title || nothing}
    data-sgroup=${key}
    aria-expanded=${open ? 'true' : 'false'}
    @click=${() => input.onToggle(key, open)}
  >
    ${caret(open)}
    <span class="sess-low-name">${label}</span>
    <span class="sess-group-count">${count}</span>
    <span class="sess-task-flags">${flagsHtml(stats, open)}</span>
  </button>`;
}

function byTaskHtml(input: SessionListInput): TemplateResult {
  const groups = groupSessionsByTask(input.roots as unknown as readonly TopicInfo[], input.tasks);
  const shown = groups.filter((g) => aboveFold(g.priority, input.below));
  const low = groups.filter((g) => !aboveFold(g.priority, input.below));
  let lowHtml: TemplateResult | typeof nothing = nothing;
  if (low.length > 0 && input.below !== null) {
    const lowRoots = low.flatMap((g) => g.items) as unknown as readonly Topic[];
    const stats = statsOf(lowRoots, input);
    const open = input.isOpen(LOW_KEY, input.searching || stats.current);
    const count = tr(low.length === 1 ? 'sched.lowTasksOne' : 'sched.lowTasksMany', { count: low.length });
    lowHtml = html`<div class="sess-group sess-low" data-sess-low="1">
      ${lowHeadHtml(LOW_KEY, 'sess-low-head', tr('sched.lowPriority', { below: input.below }), count, stats, open, input)}
      <div class="sess-low-body" ?hidden=${!open}>${open ? low.map((g) => taskGroupHtml(g, input)) : nothing}</div>
    </div>`;
  }
  return html`${shown.map((g) => taskGroupHtml(g, input))}${lowHtml}`;
}

function byDayHtml(input: SessionListInput): TemplateResult {
  const taskOf = runTaskResolver(input.tasks);
  const prio = (t: TopicInfo): number => taskPriority(taskOf(t));
  const groups = groupScheduledSessions(input.roots as unknown as readonly TopicInfo[], input.activeId || undefined, input.unreadOf, input.nowMs);
  return html`${groups.map((g, idx) => {
    const items = [...g.items].sort((a, b) => prio(b) - prio(a) || (b.lastAt || 0) - (a.lastAt || 0));
    const roots = items as unknown as readonly Topic[];
    const stats = statsOf(roots, input);
    const open = input.isOpen(g.key, stats.current || idx === 0 || input.searching);
    const top = (t: Topic): Partial<TreeRowOpts> => ({ outcome: { agent: true, empty: bashNote(taskOf(t)?.kind === 'bash') } });
    const shown = roots.filter((t) => aboveFold(prio(t), input.below));
    const low = roots.filter((t) => !aboveFold(prio(t), input.below));
    const lowKey = `${LOW_KEY}:${g.key}`;
    const lowOpen = low.length > 0 && input.isOpen(lowKey, input.searching || statsOf(low, input).current);
    const id = `sess-g-${g.key.replace(/:/g, '-')}`;
    return html`<div class="sess-group">
      <button
        type="button"
        class="sess-group-head"
        data-sgroup=${g.key}
        aria-expanded=${open ? 'true' : 'false'}
        aria-controls=${id}
        @click=${() => input.onToggle(g.key, open)}
      >
        ${caret(open)}
        <span class="sess-group-name">${g.label}</span>
        <span class="sess-group-count">${items.length}</span>
        <span class="sess-task-flags">${flagsHtml(stats, open)}</span>
      </button>
      <div class="sess-group-rows" id=${id} ?hidden=${!open}>
        ${open ? foldedRowsHtml(g.key, shown, input, top) : nothing}
        ${open && low.length > 0
          ? html`${lowHeadHtml(lowKey, 'sess-day-low', tr('sched.lowPriorityShort'), String(low.length), statsOf(low, input), lowOpen, input)}${
              lowOpen ? foldedRowsHtml(lowKey, low, input, top) : nothing
            }`
          : nothing}
      </div>
    </div>`;
  })}`;
}

type RunState = 'needs' | 'running' | 'idle';

/**
 * Where a run stands, as the topic list sorts conversations: a question, a failure or an unseen
 * result anywhere in it needs the person; a turn or background work still going is running. A task
 * folded below the priority threshold is lifted only for a question, a proposal or a failure — its
 * routine results and runs are what the fold is for. A proposal gone old (isOlderProposal) lifts nothing.
 */
function runState(root: Topic, input: SessionListInput, low: boolean): RunState {
  const members = subtreeOf(root.id, input.sessTopics);
  const view = { topics: input.sessTopics, activeTopicId: input.activeId, onScreen: input.onScreen, now: input.nowMs };
  const asks = (m: Topic): boolean => needsYou(m, view) && !isOlderProposal(m, input.nowMs) && (!low || m.stage !== 'review');
  if (members.some(asks)) return 'needs';
  if (!low && rowBusy(root, input.sessTopics)) return 'running';
  return 'idle';
}

function partitionRuns(input: SessionListInput): Record<RunState, Topic[]> {
  const taskOf = runTaskResolver(input.tasks);
  const out: Record<RunState, Topic[]> = { needs: [], running: [], idle: [] };
  for (const root of input.roots) {
    const low = !aboveFold(taskPriority(taskOf(root as unknown as TopicInfo)), input.below);
    out[runState(root, input, low)].push(root);
  }
  return out;
}

function groupHeadHtml(key: MessageKey): TemplateResult {
  return html`<div class="wb-topics-grp" role="presentation">${tr(key)}</div>`;
}

/** A state section: its runs side by side whatever their task or day, each with its day and time. */
function stateSectionHtml(key: MessageKey, roots: readonly Topic[], input: SessionListInput): TemplateResult {
  const taskOf = runTaskResolver(input.tasks);
  const top = (t: Topic): Partial<TreeRowOpts> => ({
    needs: key === 'topics.groupNeeds',
    outcome: { agent: true, empty: bashNote(taskOf(t as unknown as TopicInfo)?.kind === 'bash') },
    ...(rowRunning(t, input.sessTopics) ? {} : { time: `<span class="topic-age topic-clock">${text(runWhen(t, input.nowMs))}</span>` }),
  });
  return html`<div class="sess-state" data-sess-state=${key}>${groupHeadHtml(key)}${unsafeHTML(rowsHtml(roots, input, top))}</div>`;
}

export function renderSessionList(input: SessionListInput): TemplateResult {
  const runs = partitionRuns(input);
  const rest = { ...input, roots: runs.idle };
  const lifted = runs.needs.length + runs.running.length > 0;
  return html`<div class="fh-schedules-session-list wb-topics-list" data-group-by=${input.groupBy}>
    ${runs.needs.length ? stateSectionHtml('topics.groupNeeds', runs.needs, input) : nothing}
    ${runs.running.length ? stateSectionHtml('topics.groupRunning', runs.running, input) : nothing}
    ${lifted && runs.idle.length ? groupHeadHtml('topics.groupIdle') : nothing}
    ${input.groupBy === 'task' ? byTaskHtml(rest) : byDayHtml(rest)}
  </div>`;
}
