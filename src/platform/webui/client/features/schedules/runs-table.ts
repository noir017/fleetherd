import type { SchedulePanelRun } from '../../../../workbench.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';

import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderStatusDot } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext, TopicInfo } from '../../plugins/api.js';
import { formatStamp } from './describe.js';
import { formatDuration, runStatusWord } from './helpers.js';

export type RunStatusFilter = 'all' | SchedulePanelRun['status'];

export interface RunStatusCounts {
  readonly all: number;
  readonly ok: number;
  readonly failed: number;
  readonly interrupted: number;
  readonly skipped: number;
  readonly missed: number;
}

export function countRunsByStatus(runs: readonly SchedulePanelRun[]): RunStatusCounts {
  let ok = 0;
  let failed = 0;
  let interrupted = 0;
  let skipped = 0;
  let missed = 0;
  for (const r of runs) {
    if (r.status === 'ok') ok++;
    // A refusal sits with the failures: the run did not do its job (its record says why).
    else if (r.status === 'failed' || r.status === 'refused') failed++;
    else if (r.status === 'interrupted') interrupted++;
    else if (r.status === 'skipped') skipped++;
    else if (r.status === 'missed') missed++;
  }
  return { all: runs.length, ok, failed, interrupted, skipped, missed };
}

export function filterRunsByStatus(
  runs: readonly SchedulePanelRun[],
  filter: RunStatusFilter,
): SchedulePanelRun[] {
  if (filter === 'all') return runs.slice();
  if (filter === 'failed') return runs.filter((r) => r.status === 'failed' || r.status === 'refused');
  return runs.filter((r) => r.status === filter);
}

export function runBadgeTone(status: SchedulePanelRun['status']): 'ok' | 'err' | 'warn' | 'idle' {
  if (status === 'ok') return 'ok';
  if (status === 'failed' || status === 'refused') return 'err';
  if (status === 'interrupted') return 'warn';
  return 'idle';
}

export function formatRunSummary(
  run: SchedulePanelRun,
  ctx: PluginContext,
): { readonly text: string; readonly isError: boolean } {
  const exitPart = run.exitCode != null ? tr('taskPage.exitCode', { code: run.exitCode }) : '';
  if (run.error) {
    const alreadyStatesExit =
      run.exitCode != null &&
      (run.error.includes(exitPart) ||
        new RegExp(`\\bexit(?:ed)?(?:\\s+code)?\\s+${run.exitCode}\\b`, 'i').test(run.error));
    return {
      text: exitPart && !alreadyStatesExit && run.exitCode !== 0 ? `${run.error} (${exitPart})` : run.error,
      // What is noted of a run that went well (it has no topic, nothing was sent) is no error.
      isError: run.status !== 'ok',
    };
  }
  if (exitPart) {
    return { text: exitPart, isError: run.status !== 'ok' };
  }
  if (run.status === 'ok') {
    return { text: ctx.i18n.t('wb.sched.summaryOk'), isError: false };
  }
  return { text: runStatusWord(run.status), isError: run.status === 'failed' || run.status === 'refused' };
}

function buildFilterTabs(counts: RunStatusCounts, ctx: PluginContext): Array<{ value: RunStatusFilter; label: string; count: number }> {
  const tabs: Array<{ value: RunStatusFilter; label: string; count: number }> = [
    { value: 'all', label: ctx.i18n.t('wb.sched.runsAll'), count: counts.all },
    { value: 'ok', label: runStatusWord('ok'), count: counts.ok },
    { value: 'failed', label: runStatusWord('failed'), count: counts.failed },
  ];
  if (counts.interrupted > 0) tabs.push({ value: 'interrupted', label: runStatusWord('interrupted'), count: counts.interrupted });
  if (counts.skipped > 0) tabs.push({ value: 'skipped', label: runStatusWord('skipped'), count: counts.skipped });
  if (counts.missed > 0) tabs.push({ value: 'missed', label: runStatusWord('missed'), count: counts.missed });
  return tabs;
}

function renderSessionCell(
  r: SchedulePanelRun,
  topics: readonly TopicInfo[],
  onOpenTopic: (id: string) => void,
): TemplateResult {
  if (r.topic) {
    const topic = topics.find((item) => item.id === r.topic);
    if (topic) {
      return html`<button
        type="button"
        class="tp-run-open fh-run-jump"
        data-tp-topic=${r.topic}
        title=${topic.title}
        @click=${() => onOpenTopic(r.topic!)}
      >${tr('common.open')}</button>`;
    }
    return html`<span class="tp-run-where" title=${tr('taskPage.topicGoneTitle')}>${tr('taskPage.topicGone')}</span>`;
  }
  if (r.where) {
    return html`<span class="tp-run-where" title=${r.where}>${r.where}</span>`;
  }
  return html`<span class="fh-run-dash">\u2014</span>`;
}

export function runOutputKey(run: SchedulePanelRun, index: number): string {
  return `${run.at}:${run.log ?? index}`;
}

export function scheduleLogHref(taskId: string, stamp: string): string {
  return `/api/schedules/log?id=${encodeURIComponent(taskId)}&log=${encodeURIComponent(stamp)}`;
}

/** The page's reader (reader/plugin.ts), registered under this id by the lazily loaded extras. */
const READER_OPEN = 'reader.open';

/**
 * A plain click opens the log in the page's reader, as a tab beside the task, with the log itself
 * behind its download link. A click that asks for a new tab or window (a modifier, the middle
 * button) keeps the link's own behaviour; so does a reader that is not there.
 */
function openLogInReader(ev: MouseEvent, ctx: PluginContext, href: string, title: string): void {
  if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
  ev.preventDefault();
  const fallback = (): void => void (ev.view ?? window).open(href, '_blank', 'noopener');
  ctx.commands
    .execute(READER_OPEN, { viewUrl: `${href}&view=1`, title, downloadUrl: href })
    .then((opened) => {
      if (opened === false) fallback();
    })
    .catch(fallback);
}

function renderRunRow(opts: {
  readonly ctx: PluginContext;
  readonly run: SchedulePanelRun;
  readonly index: number;
  readonly taskId?: string;
  readonly taskName?: string;
  readonly topics: readonly TopicInfo[];
  readonly expandedRuns?: ReadonlySet<string>;
  readonly onToggleRunOutput?: (key: string) => void;
  readonly onOpenTopic: (id: string) => void;
  readonly tz?: string;
  readonly nowMs: number;
  readonly showSession: boolean;
}): TemplateResult {
  const { ctx, run: r, index, taskId, topics, expandedRuns, onToggleRunOutput, onOpenTopic } = opts;
  const tone = runBadgeTone(r.status);
  const summary = formatRunSummary(r, ctx);
  const key = runOutputKey(r, index);
  const hasTail = Boolean(r.tail);
  const expanded = hasTail && Boolean(expandedRuns?.has(key));
  const logHref = taskId && r.log ? scheduleLogHref(taskId, r.log) : '';
  const when = formatStamp(r.at, opts.nowMs, opts.tz);
  const logTitle = opts.taskName ? `${opts.taskName} \u00b7 ${when}` : when;
  return html`<tr class="fh-run-row" data-run-status=${r.status}>
    <td class="fh-run-time" title=${r.atText}>${when}</td>
    <td class="fh-run-status-cell">
      <span class=${`fh-run-badge fh-run-badge--${tone}`}>
        ${renderStatusDot({ status: tone })}
        <span>${runStatusWord(r.status)}</span>
      </span>
    </td>
    <td class="fh-run-dur">${r.durationMs != null ? formatDuration(r.durationMs) : '\u2014'}</td>
    <td class=${`fh-run-summary${summary.isError ? ' is-error' : ''}`}>
      <div class="fh-run-summary-inner">
        <span class="fh-run-summary-text" title=${summary.text}>${summary.text}</span>
        ${hasTail || logHref
          ? html`<span class="fh-run-output-actions">
              ${hasTail
                ? html`<button
                    type="button"
                    class=${`fh-run-tail-toggle${expanded ? ' is-open' : ''}`}
                    data-run-output-toggle=${key}
                    aria-expanded=${expanded ? 'true' : 'false'}
                    @click=${() => onToggleRunOutput?.(key)}
                  ><span class="fh-run-tail-caret">${unsafeHTML(icon(expanded ? 'chevronDown' : 'chevronRight'))}</span><span>${ctx.i18n.t('wb.sched.output')}</span></button>`
                : nothing}
              ${logHref
                ? html`<a
                    class="fh-run-log-link"
                    data-run-log-link=${r.log!}
                    href=${logHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    @click=${(ev: MouseEvent) => openLogInReader(ev, ctx, logHref, logTitle)}
                  >${ctx.i18n.t('wb.sched.fullLog')}</a>`
                : nothing}
            </span>`
          : nothing}
      </div>
    </td>
    ${opts.showSession ? html`<td class="fh-run-session">${renderSessionCell(r, topics, onOpenTopic)}</td>` : nothing}
  </tr>${expanded
    ? html`<tr class="fh-run-output-row" data-run-output-for=${key}>
        <td colspan=${opts.showSession ? '5' : '4'}><pre class="fh-run-tail">${r.tail}</pre></td>
      </tr>`
    : nothing}`;
}

export function renderRunsTableSection(opts: {
  readonly ctx: PluginContext;
  readonly runs: readonly SchedulePanelRun[];
  readonly filter: RunStatusFilter;
  readonly taskId?: string;
  /** Names the reader's tab when a run's full log is opened. */
  readonly taskName?: string;
  readonly topics: readonly TopicInfo[];
  readonly expandedRuns?: ReadonlySet<string>;
  readonly onFilterChange: (next: RunStatusFilter) => void;
  readonly onToggleRunOutput?: (key: string) => void;
  readonly onOpenTopic: (id: string) => void;
  /** The task's zone, which its run times are read in; and the clock "today" is decided by. */
  readonly tz?: string;
  readonly nowMs?: number;
  /** What an empty history says instead of "No runs yet" (the task page names the first run). */
  readonly emptyText?: string;
}): TemplateResult {
  const { ctx, runs, filter, taskId, topics, expandedRuns, onFilterChange, onToggleRunOutput, onOpenTopic } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  const counts = countRunsByStatus(runs);
  const filtered = filterRunsByStatus(runs, filter);
  const tabs = buildFilterTabs(counts, ctx);
  const countText = filter === 'all' ? String(runs.length) : `${filtered.length} / ${runs.length}`;
  // A bash task posting straight to its target has no conversation per run: no column of dashes.
  const showSession = runs.some((r) => r.topic !== undefined || r.where !== undefined);

  return html`<div class="fh-runs-section">
    <div class="fh-runs-head">
      <div class="tp-label">${tr('taskPage.runHistory')}<span class="tp-n">${countText}</span></div>
      ${runs.length > 0
        ? html`<div class="fh-runs-filters" role="group" aria-label=${tr('taskPage.runHistory')}>
            ${tabs.map(
              (tab) => html`<button
                type="button"
                class=${`fh-run-filter${filter === tab.value ? ' is-active' : ''}`}
                data-run-filter=${tab.value}
                aria-pressed=${filter === tab.value ? 'true' : 'false'}
                @click=${() => onFilterChange(tab.value)}
              ><span>${tab.label}</span><span class="fh-run-filter-n">${tab.count}</span></button>`,
            )}
          </div>`
        : ''}
    </div>
    ${runs.length === 0
      ? html`<div class="tp-empty fh-runs-empty">${opts.emptyText ?? tr('taskPage.noRuns')}</div>`
      : filtered.length === 0
        ? html`<div class="tp-empty fh-runs-empty">
            <span>${ctx.i18n.t('wb.sched.noMatchingRuns')}</span>
            <button
              type="button"
              class="fh-btn fh-btn--secondary fh-runs-reset"
              data-run-filter-reset="1"
              @click=${() => onFilterChange('all')}
            >${ctx.i18n.t('wb.sched.showAllRuns')}</button>
          </div>`
        : html`<div class="fh-runs-table-wrap">
            <table class="fh-runs-table">
              <thead>
                <tr>
                  <th scope="col">${ctx.i18n.t('wb.sched.colTime')}</th>
                  <th scope="col">${ctx.i18n.t('wb.sched.colStatus')}</th>
                  <th scope="col">${ctx.i18n.t('wb.sched.colDuration')}</th>
                  <th scope="col">${ctx.i18n.t('wb.sched.colSummary')}</th>
                  ${showSession ? html`<th scope="col">${ctx.i18n.t('wb.sched.colSession')}</th>` : nothing}
                </tr>
              </thead>
              <tbody>
                ${filtered.map((run, index) =>
                  renderRunRow({
                    ctx,
                    run,
                    index,
                    taskId,
                    taskName: opts.taskName,
                    topics,
                    expandedRuns,
                    onToggleRunOutput,
                    onOpenTopic,
                    tz: opts.tz,
                    nowMs,
                    showSession,
                  }),
                )}
              </tbody>
            </table>
          </div>`}
  </div>`;
}
