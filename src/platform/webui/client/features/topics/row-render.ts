import { resolveLocalizedText } from '../../../../../core/localized-text.js';
import { getLocale, t as tr } from '../../i18n/index.js';
import { text } from '../../services/api.js';
import { type IterateHere, iterateHere, iterateJob, iterateLine, iterateNeeds, iterateState, iterateStateHere } from '../iterate/words.js';
import { ageHtml } from './age.js';
import { displayParents } from './group.js';
import { activeIterTopicIds, isFinishedCacheCurrent, isTopicInFinishedHistory, type FinishedSubagentState } from './iterate-subagents.js';
import { clockTitleHtml, runTitleParts } from './title.js';
import { agentOf, agentTagHtml, isDraftTopic, rowRunning, splitTitle, subtreeOf } from './tree.js';
import { isManagedSectionMain, isPluginPinned } from './tree.js';
import type { RowHtmlOpts, Topic, TopicIcons, TreeRow, TreeRowOpts } from './types.js';

export function rowHtml(o: RowHtmlOpts, rowMenuKey: string | null, icons: TopicIcons): string {
  const key = o.key || '';
  const moreTitle = o.moreTitle || tr('topic.rowActions');
  const more =
    `<button type="button" class="btn-icon topic-more" data-rm="${text(key)}"` +
    ` aria-haspopup="menu" aria-expanded="${rowMenuKey === key ? 'true' : 'false'}"` +
    ` title="${text(moreTitle)}" aria-label="${text(moreTitle)}">${icons.more}</button>`;
  const sub = o.sub || o.time ? `<span class="topic-sub">${o.sub || ''}${o.time || ''}</span>` : '';
  return (
    `<div class="topic-item${o.cls ? ` ${o.cls}` : ''}"${o.attrs}>` +
    `${o.legend || ''}` +
    `<span class="${o.dot || 'topic-dot'}"${o.dotTitle ? ` title="${text(o.dotTitle)}" aria-label="${text(o.dotTitle)}"` : ''}>${o.dotInner || ''}</span>` +
    `<span class="topic-main">${o.title || ''}${sub}</span>` +
    `${o.badge || ''}` +
    `<span class="topic-acts">${o.mark || ''}${more}</span>` +
    `</div>`
  );
}

export function forkFromText(t: Topic, topicById: (id: string) => Topic | null): string {
  const src = t.forkOf ? topicById(t.forkOf) : null;
  const source = src ? src.title || tr('common.untitled') : tr('topic.anotherTopic');
  return t.forkTurn
    ? tr('topic.forkedFromTurn', { source, turn: t.forkTurn })
    : tr('topic.forkedFrom', { source });
}

export function forkMarkHtml(
  t: Topic,
  topicById: (id: string) => Topic | null,
  icons: TopicIcons,
): string {
  if (!t.forkOf) return '';
  return `<span class="topic-fork-mark" title="${text(forkFromText(t, topicById))}">${icons.fork}</span>`;
}

export function topicDirHtml(
  t: Topic,
  offSince: (host: string) => number,
  offTitle: (host: string) => string,
  icons: TopicIcons,
): string {
  if (!t.dir) return '';
  const offAt = t.dir.host ? offSince(t.dir.host) : 0;
  const where = t.dir.host
    ? offAt
      ? `<span class="topic-off" title="${text(offTitle(t.dir.host))}">${icons.offline}${text(t.dir.host)}</span> · `
      : text(`${t.dir.host} · `)
    : '';
  return `<span class="topic-dir" title="${text(`${t.dir.host ? `${t.dir.host}:` : ''}${t.dir.path}`)}">${where}${text(t.dir.name)}</span>`;
}

export interface TreeRowRenderContext {
  readonly activeTopicId: string;
  readonly topics: readonly Topic[];
  readonly rowMenuKey: string | null;
  readonly icons: TopicIcons;
  readonly unreadOf: (t: Topic) => number;
  readonly topicById: (id: string) => Topic | null;
  readonly offSince: (host: string) => number;
  readonly offTitle: (host: string) => string;
  readonly now?: number;
  readonly filtering?: boolean;
  readonly iterFinishedState?: (iterId: string) => FinishedSubagentState | undefined;
}

function isRowNested(row: TreeRow): boolean {
  return row.depth > 0 || Boolean(row.t.parent);
}

function canShowReviewDot(t: Topic, nested: boolean): boolean {
  if (nested || t.stage !== 'review') return false;
  return !(t.managed?.section && !isManagedSectionMain(t));
}

function isPriorityReviewDot(t: Topic): boolean {
  return t.iterate?.role === 'main' || isManagedSectionMain(t);
}

function dotClassFor(t: Topic, isRunning: boolean, nested: boolean): string {
  if (t.asking || t.stage === 'answer') return 'topic-dot asking';
  const reviewable = canShowReviewDot(t, nested);
  if (reviewable && isPriorityReviewDot(t)) return 'topic-dot review';
  if (isRunning) return 'topic-dot running';
  if (t.stage === 'decide') return 'topic-dot decide';
  if (isMonitoring(t)) return 'topic-dot monitoring';
  if (t.stage === 'failed') return 'topic-dot failed';
  if (reviewable) return 'topic-dot review';
  if (t.live) return 'topic-dot live';
  return 'topic-dot';
}

/** No turn, background tasks still going (the server's `monitoring` stage, with its count). */
function isMonitoring(t: Topic): boolean {
  return t.stage === 'monitoring' && (t.bg ?? 0) > 0;
}

/** Orca's AgentStateDot for `monitoring`: a pulse in the running colour, with how many beside it. */
function monitoringDot(t: Topic, icons: TopicIcons): { inner: string; title: string } | undefined {
  if (!isMonitoring(t)) return undefined;
  const n = t.bg ?? 0;
  return {
    inner: `${icons.activity ?? ''}<span class="topic-dot-n">${n}</span>`,
    title: n === 1 ? tr('topic.monitoringOne') : tr('topic.monitoring', { count: n }),
  };
}

/** The dot for rowHtml: its class, and for `monitoring` what it holds and its title. */
function dotOpts(
  t: Topic,
  isRunning: boolean,
  icons: TopicIcons,
  nested: boolean,
): Pick<RowHtmlOpts, 'dot' | 'dotInner' | 'dotTitle'> {
  const dot = dotClassFor(t, isRunning, nested);
  const mon = dot === 'topic-dot monitoring' ? monitoringDot(t, icons) : undefined;
  return mon ? { dot, dotInner: mon.inner, dotTitle: mon.title } : { dot };
}

/** The dot as markup: a dot, or for `monitoring` its glyph and count with a title saying what they are. */
function dotHtmlFor(t: Topic, isRunning: boolean, icons: TopicIcons, nested: boolean): string {
  const cls = dotClassFor(t, isRunning, nested);
  const mon = cls === 'topic-dot monitoring' ? monitoringDot(t, icons) : undefined;
  if (!mon) return `<span class="${cls}"></span>`;
  return `<span class="${cls}" title="${text(mon.title)}" aria-label="${text(mon.title)}">${mon.inner}</span>`;
}

function foldCountOf(row: TreeRow, ctx: TreeRowRenderContext): number {
  if (ctx.filtering || row.t.iterate?.role !== 'main') return row.kids;
  const iterId = row.t.iterate.id;
  const iterRow = row.t.iterate.row;
  const summaryFinished = iterRow?.subagents?.finished ?? 0;
  const state = ctx.iterFinishedState?.(iterId);
  const currentState = isFinishedCacheCurrent(state, summaryFinished) ? state : undefined;
  const finishedCount = currentState ? currentState.total : summaryFinished;
  if (finishedCount <= 0) return row.kids;
  const activeIds = activeIterTopicIds(iterRow);
  let overlap = 0;
  for (const child of ctx.topics) {
    if (child.parent === row.t.id && isTopicInFinishedHistory(child, iterId, activeIds, currentState)) overlap++;
  }
  return row.kids + Math.max(0, finishedCount - overlap);
}

function foldButtonHtml(row: TreeRow, ctx: TreeRowRenderContext, bare = false): string {
  const count = foldCountOf(row, ctx);
  if (!count) return '';
  const titleKey = row.shut
    ? count > 1
      ? 'topic.foldShowPlural'
      : 'topic.foldShow'
    : count > 1
      ? 'topic.foldHidePlural'
      : 'topic.foldHide';
  return (
    `<button type="button" class="topic-fold${bare ? ' bare' : ''}${row.shut ? ' folded' : ''}${row.under ? ` ${row.under}` : ''}"` +
    ` data-fold="${text(row.t.id)}" aria-expanded="${row.shut ? 'false' : 'true'}"` +
    ` title="${text(tr(titleKey, { count }))}"${bare ? ` aria-label="${text(tr(titleKey, { count }))}"` : ''}>` +
    `${row.shut ? ctx.icons.chevronRight : ctx.icons.chevronDown}${bare ? '' : ` ${count}`}</button>`
  );
}

function clockOfLastAt(t: Topic): string {
  if (!t.lastAt) return '';
  const d = new Date(t.lastAt);
  return `${d.getHours() < 10 ? '0' : ''}${d.getHours()}:${d.getMinutes() < 10 ? '0' : ''}${d.getMinutes()}`;
}

/** The title's markup and, in a run list, the run's time for the time slot (see TreeRowOpts.runs). */
function rowTitleHtml(
  t: Topic,
  title: string,
  o: TreeRowOpts,
  running: boolean,
): { readonly html: string; readonly time?: string } {
  if (!o.runs) return { html: clockTitleHtml(title, o.scheduled) };
  const run = runTitleParts(title);
  if (!run.scheduled && o.label === undefined) return { html: clockTitleHtml(title) };
  const clock = running ? '' : run.clock ?? clockOfLastAt(t);
  const html = `<span class="topic-run-name" title="${text(title)}">${text(o.label ?? run.name)}</span>`;
  return clock ? { html, time: `<span class="topic-age topic-clock">${text(clock)}</span>` } : { html };
}

export function treeRowHtml(row: TreeRow, o: TreeRowOpts, ctx: TreeRowRenderContext): string {
  const t = row.t;
  const isCur = t.id === ctx.activeTopicId;
  const isRunning = rowRunning(t, ctx.topics);
  const isLive = Boolean(t.live);
  const unread = ctx.unreadOf(t);
  const cls =
    `${isCur ? 'on ' : ''}${isRunning ? 'running' : 'idle'}${isLive ? ' live' : ''}` +
    `${t.starred ? ' starred' : ''} framed${o.cls || ''}` +
    `${row.depth ? ` sub d${Math.min(row.depth, 3)}` : ''}${o.tail || ''}`;
  const badge = unread > 0 ? `<span class="topic-badge">${unread > 99 ? '99+' : unread}</span>` : '';
  const term = t.term ? `<span class="topic-term" title="${text(tr('topic.termAttached'))}">&gt;_</span>` : '';
  const line =
    o.sub !== undefined ? o.sub : topicDirHtml(t, ctx.offSince, ctx.offTitle, ctx.icons);
  const shown = rowTitleHtml(t, splitTitle(t.title || tr('common.untitled')).rest, o, isRunning);
  const title = `<span class="topic-title">${forkMarkHtml(t, ctx.topicById, ctx.icons)}${shown.html}</span>`;
  const starMark = t.starred
    ? `<span class="topic-star-mark" title="${text(tr('topic.starredTitle'))}" aria-hidden="true">${ctx.icons.star}</span>`
    : '';
  const fold = foldButtonHtml(row, ctx);

  return rowHtml(
    {
      cls,
      attrs: ` ${o.attr}="${text(t.id)}" role="button" tabindex="0"${o.attrs || ''}`,
      key: `${o.menu}:${t.id}`,
      legend: agentTagHtml(t),
      ...dotOpts(t, isRunning, ctx.icons, isRowNested(row)),
      title,
      sub: fold ? `<span class="topic-line">${fold}${line}</span>` : line,
      time: o.time !== undefined ? o.time : shown.time ?? ageHtml(t, ctx.topics, ctx.now),
      badge: term + badge,
      mark: starMark,
      moreTitle: o.moreTitle,
    },
    ctx.rowMenuKey,
    ctx.icons,
  );
}

function harnessBadgeHtml(t: Topic): string {
  const agent = agentOf(t);
  if (!agent) return '';
  const harnessCls = agent.harness ? ` h-${text(agent.harness)}` : '';
  return `<span class="topic-hc${harnessCls}" title="${text(`Agent: ${agent.id}`)}">${text(agent.label)}</span>`;
}

function managedStatusHtml(t: Topic, more = ''): string {
  if (t.iterate || !t.managed?.pluginActive || !t.managed.status) return '';
  const locale = getLocale();
  const label = resolveLocalizedText(t.managed.status.text, locale).trim();
  if (!label) return '';
  const own = t.managed.status.tooltip ? resolveLocalizedText(t.managed.status.tooltip, locale).trim() : '';
  const tip = [own, more].filter(Boolean).join('\n');
  const warn = t.managed.status.tone === 'warn' ? ' is-warn' : '';
  return `<span class="topic-managed-status${warn}"${tip ? ` title="${text(tip)}"` : ''}>${text(label)}</span>`;
}

/** The topic whose agent a row names: in an iteration's main one and in the job under way, the one at work; else its own. */
function atWorkOf(t: Topic, ctx: TreeRowRenderContext): Topic {
  const here = iterateHere(t, ctx.topics);
  const { role, job } = t.iterate ?? {};
  if (!here || here.done || (role !== 'main' && (role !== 'worker' || job === undefined))) return t;
  const { row } = here;
  if (iterateState(row, ctx.now ?? Date.now()).tone !== 'run') return t;
  const id = row.phase === 'work' ? row.topics.worker : row.phase === 'check' ? row.topics.reviewer : undefined;
  const at = id ? ctx.topicById(id) : null;
  return at && agentOf(at) ? at : t;
}

/** A topic's line as a row says it: a command it wants to run is named as one. */
function lineOf(t: Topic): string {
  if (!t.line) return '';
  return t.asks === 'permission' ? tr('topics.approveLine', { command: t.line }) : t.line;
}

/** A run's second line: what its last turn came to, or `empty` where it has none. */
function outcomeDetailHtml(t: Topic, o: NonNullable<TreeRowOpts['outcome']>): string | undefined {
  if (t.line) {
    const failed = t.outcome?.kind === 'failed' && !t.asking;
    return `<span class="topic-dir topic-outcome${failed ? ' is-failed' : ''}">${text(lineOf(t))}</span>`;
  }
  return o.empty ? `<span class="topic-dir topic-outcome is-empty">${text(o.empty)}</span>` : undefined;
}

export function topicDotHtml(t: Topic, topics: readonly Topic[], icons: TopicIcons): string {
  return dotHtmlFor(t, rowRunning(t, topics), icons, Boolean(t.parent) || displayParents(topics).has(t.id));
}

/** Whether a row's second line is what the topic itself says: a question, a failure, a reply to read. */
function saysItsLine(t: Topic, needs: boolean): boolean {
  return Boolean(t.line) && (needs || Boolean(t.asking) || t.stage === 'failed' || t.stage === 'answer');
}

/**
 * The second line of a plugin section's main row (an iteration's): what its plugin says of it, and nothing that
 * stays the same from row to row. The agent and the directory are in the tooltip; a host that is away is still named.
 */
function sectionMainDetailHtml(t: Topic, ctx: TreeRowRenderContext, needs: boolean): string | undefined {
  // A reply merely unread does not take the line: where the whole thing stands says more than its first words.
  if (!isManagedSectionMain(t) || saysItsLine(t, needs && t.stage !== 'review')) return undefined;
  const place = t.dir ? `${t.dir.host ? `${t.dir.host}:` : ''}${t.dir.path}` : '';
  const status = managedStatusHtml(t, [agentOf(t)?.label, place].filter(Boolean).join(' · '));
  if (!status) return undefined;
  const host = t.dir?.host;
  const off = host && ctx.offSince(host) ? `<span class="topic-off" title="${text(ctx.offTitle(host))}">${ctx.icons.offline}${text(host)}</span>` : '';
  return off ? `${off}<span class="topic-sep" aria-hidden="true">·</span>${status}` : status;
}

/** The second line's text when nothing more specific is given: a state worth saying, else where it works. */
function rowDetailHtml(t: Topic, ctx: TreeRowRenderContext, untitled: boolean, needs: boolean): string {
  if (isDraftTopic(t) && t.draft === 'failed') {
    return `<span class="topic-dir topic-outcome is-failed">${text(tr('topics.draftFailed'))}</span>`;
  }
  if (untitled && !t.dir) return `<span class="topic-dir">${text(tr('topics.chooseAgentHint'))}</span>`;
  if (saysItsLine(t, needs)) {
    return `<span class="topic-dir">${text(lineOf(t))}</span>`;
  }
  if (t.managed && !t.managed.pluginActive) {
    return `<span class="topic-dir topic-plugin-offline">${text(tr('topic.pluginInactive', { plugin: t.managed.pluginId }))}</span>`;
  }
  return topicDirHtml(t, ctx.offSince, ctx.offTitle, ctx.icons);
}

function jobDetailHtml(t: Topic, here: IterateHere, now: number): string {
  return t.iterate?.role !== 'reviewer' ? `<span class="topic-dir topic-iterate">${text(iterateStateHere(here, now).text)}</span>` : '';
}

/**
 * What an iteration's topic says under its name. The main one: what it asks, else the job, where that
 * stands and how many wait. A job's: where that job stands, on the worker's row only, which the
 * reviewer's hangs from. One jobs are picked in: that they are. Their directory is a copy the gateway made, which tells a person nothing.
 */
function mainSubagentsHtml(sub: NonNullable<NonNullable<Topic['iterate']>['row']>['subagents']): string {
  if (!sub) return '';
  const title = tr('topics.iterSubagentsTitle', { total: sub.total, running: sub.running });
  const label = tr('topics.iterSubagents', { total: sub.total, running: sub.running });
  return `<span class="topic-iter-subagents${sub.running > 0 ? ' is-running' : ''}" title="${text(title)}">${text(label)}</span>`;
}

function iterateDetailHtml(t: Topic, ctx: TreeRowRenderContext): string | undefined {
  const here = iterateHere(t, ctx.topics);
  if (!here) return undefined;
  const { row } = here;
  const now = ctx.now ?? Date.now();
  const { role, job } = t.iterate!;
  if (role === 'main') {
    const line = t.line && (row.asks.length > 0 || t.stage === 'review' || t.stage === 'failed') ? t.line : iterateLine(row, now);
    const counts = mainSubagentsHtml(row.subagents);
    const sep = counts && line ? '<span class="topic-sep" aria-hidden="true">·</span>' : '';
    return `${counts}${sep}<span class="topic-dir topic-iterate${iterateNeeds(row) ? ' needs' : ''}">${text(line)}</span>`;
  }
  if (here.done || job !== undefined || role === 'pick') return jobDetailHtml(t, here, now);
  const theirs = row.status === 'running' && row.phase === (role === 'worker' ? 'work' : 'check');
  const line = theirs ? `${iterateJob(row)} · ${iterateState(row, now).text}` : tr('iter.standby');
  return `<span class="topic-dir topic-iterate">${text(line)}</span>`;
}

function wbMetaHtml(
  row: TreeRow,
  o: TreeRowOpts,
  ctx: TreeRowRenderContext,
  untitled: boolean,
): string {
  const t = row.t;
  const ownMain = isManagedSectionMain(t) && Boolean(t.managed?.pluginActive && t.managed.status);
  const main = sectionMainDetailHtml(t, ctx, Boolean(o.needs));
  if (main !== undefined) return `<span class="topic-sub">${foldButtonHtml(row, ctx, true)}${main}</span>`;
  const outcome = t.iterate ? iterateDetailHtml(t, ctx) : o.outcome && !untitled ? outcomeDetailHtml(t, o.outcome) : undefined;
  const hc = ownMain || (outcome !== undefined && !t.iterate && !o.outcome?.agent) ? '' : harnessBadgeHtml(atWorkOf(t, ctx));
  const fold = foldButtonHtml(row, ctx, ownMain);
  const status = ownMain ? '' : managedStatusHtml(t);
  const detail = outcome ?? o.sub ?? rowDetailHtml(t, ctx, untitled, Boolean(o.needs));
  const parts = [hc, status, detail].filter(Boolean);
  if (!fold && parts.length === 0) return '';
  return `<span class="topic-sub">${fold}${parts.join('<span class="topic-sep" aria-hidden="true">·</span>')}</span>`;
}

function swipeActionsHtml(t: Topic, topics: readonly Topic[], icons: TopicIcons): string {
  const starLabel = tr(t.starred ? 'topics.swipeUnstar' : 'topics.swipeStar');
  const stopLabel = tr('topics.swipeStop');
  const moreLabel = tr('topics.swipeMore');
  const able = subtreeOf(t.id, topics).some((item) => Boolean(item.live));
  const id = text(t.id);
  return (
    `<div class="wb-topic-swipe-actions" aria-hidden="true">` +
    `<button type="button" class="wb-swipe-btn wb-swipe-star" data-swipe-act="star" data-swipe-id="${id}" tabindex="-1">${icons.star}<span>${text(starLabel)}</span></button>` +
    `<button type="button" class="wb-swipe-btn wb-swipe-stop" data-swipe-act="stop" data-swipe-id="${id}" tabindex="-1"${able ? '' : ' disabled'}>${icons.power}<span>${text(stopLabel)}</span></button>` +
    `<button type="button" class="wb-swipe-btn wb-swipe-more" data-swipe-act="more" data-swipe-id="${id}" tabindex="-1">${icons.more}<span>${text(moreLabel)}</span></button>` +
    `</div>`
  );
}

function wbTopicRowClasses(
  row: TreeRow,
  o: TreeRowOpts,
  isCur: boolean,
  isRunning: boolean,
  untitled: boolean,
): string {
  const t = row.t;
  const parts = [
    isCur ? 'on' : '',
    isRunning ? 'running' : 'idle',
    t.live ? 'live' : '',
    t.starred ? 'starred' : '',
    t.managed ? 'is-managed' : '',
    isPluginPinned(t) ? 'is-pinned' : '',
    t.managed && !t.managed.pluginActive ? 'is-plugin-offline' : '',
    untitled ? 'is-untitled' : '',
    isDraftTopic(t) ? 'is-draft' : '',
    o.cls ? o.cls.trim() : '',
    row.depth ? `sub d${Math.min(row.depth, 3)}` : '',
    o.tail ? o.tail.trim() : '',
  ];
  return parts.filter(Boolean).join(' ');
}

export function wbTopicRowHtml(row: TreeRow, o: TreeRowOpts, ctx: TreeRowRenderContext): string {
  const t = row.t;
  const isCur = t.id === ctx.activeTopicId;
  const isRunning = rowRunning(t, ctx.topics);
  const untitled = !t.title;
  const unread = o.needs ? 0 : ctx.unreadOf(t);
  const cls = wbTopicRowClasses(row, o, isCur, isRunning, untitled);
  const key = `${o.menu}:${t.id}`;
  const moreTitle = o.moreTitle || tr('topic.topicActions');
  const more =
    `<button type="button" class="btn-icon topic-more" data-rm="${text(key)}"` +
    ` aria-haspopup="menu" aria-expanded="${ctx.rowMenuKey === key ? 'true' : 'false'}"` +
    ` title="${text(moreTitle)}" aria-label="${text(moreTitle)}">${ctx.icons.more}</button>`;
  const shown = untitled
    ? { html: text(tr('topics.newPlaceholderTitle')) }
    : rowTitleHtml(t, splitTitle(t.title || tr('common.untitled')).rest, o, isRunning);
  const title = `<span class="topic-title">${forkMarkHtml(t, ctx.topicById, ctx.icons)}${shown.html}</span>`;
  const starMark = t.starred
    ? `<span class="topic-star-mark" title="${text(tr('topic.starredTitle'))}" aria-hidden="true">${ctx.icons.star}</span>`
    : '';
  const pinMark =
    isPluginPinned(t) && ctx.icons.pin
      ? `<span class="topic-pin-mark" title="${text(tr('topic.pinnedTitle', { plugin: t.managed!.pluginId }))}" aria-hidden="true">${ctx.icons.pin}</span>`
      : '';
  const badge = unread > 0 ? `<span class="topic-badge">${unread > 99 ? '99+' : unread}</span>` : '';
  const term = t.term ? `<span class="topic-term" title="${text(tr('topic.termAttached'))}">&gt;_</span>` : '';
  const age = o.time !== undefined ? o.time : shown.time ?? ageHtml(t, ctx.topics, ctx.now);
  const meta = wbMetaHtml(row, o, ctx, untitled);
  const rowMarkup =
    `<div class="topic-item wb-topic-row ${cls}" ${o.attr}="${text(t.id)}" role="button" tabindex="0"${o.attrs || ''}>` +
    `${isDraftTopic(t) && t.draft === 'failed' ? '<span class="topic-dot failed"></span>' : dotHtmlFor(t, isRunning, ctx.icons, isRowNested(row))}` +
    `${title}` +
    `<span class="topic-tail">${term}${badge}${pinMark}${starMark}${age}</span>` +
    `${meta}` +
    `<span class="topic-acts">${more}</span>` +
    `</div>`;
  const swipe = isDraftTopic(t) ? '' : swipeActionsHtml(t, ctx.topics, ctx.icons);
  return `<div class="wb-topic-swipe-wrap" data-swipe-wrap="${text(t.id)}">${swipe}${rowMarkup}</div>`;
}
