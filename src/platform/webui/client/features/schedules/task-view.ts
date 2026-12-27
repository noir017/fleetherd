import type { SchedulePanelTask, SchedulePanelTaskDetail } from '../../../../workbench.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';

import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext, TopicInfo } from '../../plugins/api.js';
import {
  describeIterate,
  describeRunner,
  describeSchedule,
  describeSession,
  describeWake,
  formatDayLabel,
  formatDuration,
  formatStamp,
  taskStateWord,
} from './describe.js';
import { formatDueIn, resolveTargetShort, taskAssociatedSessions, taskTags } from './helpers.js';
import { renderRunsTableSection, type RunStatusFilter } from './runs-table.js';

/**
 * A task's page in view mode: a key–value summary, the prompt or command, and one run history.
 *
 * The page used to list "Sessions" and "Runs" as two boxes, and for a task that opens a topic per run
 * the first only repeated the second's Open buttons. Now each run carries its topic, and the one
 * conversation a fixed or daily task keeps is a link in the summary (`Session` / `Posts to`).
 */

export type TaskViewAction = 'edit' | 'pause' | 'resume' | 'run' | 'remove';

export interface TaskViewOptions {
  readonly ctx: PluginContext;
  readonly detail: SchedulePanelTaskDetail;
  readonly topics: readonly TopicInfo[];
  readonly nowMs: number;
  readonly actions: TemplateResult;
  readonly runFilter: RunStatusFilter;
  readonly expandedRuns: ReadonlySet<string>;
  readonly promptOpen: boolean;
  readonly onRunFilterChange: (next: RunStatusFilter) => void;
  readonly onToggleRunOutput: (key: string) => void;
  readonly onRemoveTag: (tag: string) => void;
  readonly onAddTags: (raw: string, input: HTMLInputElement) => void;
  readonly onOpenTopic: (id: string) => void;
  readonly onOpenIterate: (id: string) => void;
  readonly onTogglePrompt: () => void;
}

interface KvRow {
  readonly key: string;
  readonly label: string;
  readonly value: TemplateResult | string;
  readonly cls?: string;
}

/** The iteration by name, which leads there; of a deleted one there is nothing to open. */
function iterateValue(o: TaskViewOptions, it: NonNullable<SchedulePanelTask['iterate']>): TemplateResult {
  const name = describeIterate(it);
  const link =
    it.state === 'gone'
      ? html`<span>${name}</span>`
      : html`<button type="button" class="tp-kv-link" data-tp-iterate=${it.id} title=${it.project} @click=${() => o.onOpenIterate(it.id)}>
          <span>${name}</span>${unsafeHTML(icon('chevronRight'))}
        </button>`;
  return it.state === 'on' ? link : html`${link} <span class="tp-kv-none">${tr('taskPage.iterateOver')}</span>`;
}

function topicLink(id: string, label: string, title: string, onOpen: (id: string) => void): TemplateResult {
  return html`<button type="button" class="tp-kv-link" data-tp-topic=${id} title=${title} @click=${() => onOpen(id)}>
    <span>${label}</span>${unsafeHTML(icon('chevronRight'))}
  </button>`;
}

/** The conversation a daily task is in today (its newest), or the topic a fixed one runs in. */
function keptSession(o: TaskViewOptions): { readonly id: string; readonly label: string; readonly title: string } | null {
  const t = o.detail.task;
  if (t.session === 'daily') {
    const newest = taskAssociatedSessions(o.detail, o.topics)[0];
    if (!newest) return null;
    const day = newest.lastAt ? formatDayLabel(newest.lastAt, o.nowMs) : '';
    return { id: newest.id, label: day ? tr('taskPage.sessionOfDay', { day }) : tr('common.open'), title: newest.title };
  }
  return null;
}

function nextValue(t: SchedulePanelTask, nowMs: number): string {
  if (t.running) return tr('sched.runningNow');
  if (t.state === 'active' && t.nextAt !== undefined) {
    return tr('taskPage.nextValue', { when: formatStamp(t.nextAt, nowMs, t.tz), left: formatDueIn(t.nextAt, nowMs) });
  }
  return t.state === 'paused' ? taskStateWord(t) : '';
}

function runnerRows(o: TaskViewOptions): KvRow[] {
  const t = o.detail.task;
  const f = o.detail.fields;
  if (t.kind !== 'bash') return [{ key: 'agent', label: tr('taskPage.agent'), value: describeRunner(t) }];
  const rows: KvRow[] = [{ key: 'host', label: tr('taskPage.machine'), value: t.host || tr('taskPage.gatewayMachineCap') }];
  if (t.timeoutMs) rows.push({ key: 'timeout', label: tr('taskPage.timeout'), value: formatDuration(t.timeoutMs) });
  const wake = describeWake(t);
  if (wake) rows.push({ key: 'wake', label: tr('taskPage.wakeLabel'), value: wake });
  if (f.notify) rows.push({ key: 'notify', label: tr('taskPage.notifyRule'), value: html`<span class="tp-mono">${f.notify}</span>` });
  if (f.notifyChannels?.length) {
    rows.push({ key: 'notifyChannels', label: tr('taskPage.alsoNotifies'), value: html`<span class="tp-mono">${f.notifyChannels.join(', ')}</span>` });
  }
  return rows;
}

function sessionValue(o: TaskViewOptions): TemplateResult | string {
  const words = describeSession(o.detail.task);
  const kept = keptSession(o);
  if (!kept) return words;
  return html`<span>${words}</span><span class="tp-kv-sep">·</span>${topicLink(kept.id, kept.label, kept.title, o.onOpenTopic)}`;
}

function targetValue(o: TaskViewOptions): TemplateResult | string {
  const t = o.detail.task;
  const label = resolveTargetShort(t, o.topics);
  const own = t.targetTopic ? o.topics.find((x) => x.id === t.targetTopic) : undefined;
  return own ? topicLink(own.id, label, own.title, o.onOpenTopic) : label;
}

function renderTagEditor(o: TaskViewOptions): TemplateResult {
  const t = o.detail.task;
  if (o.detail.archived) return html`${taskTags(t).map((tag) => html`<span class="sched-tag fh-tagx"><span>${tag}</span></span>`)}`;
  return html`<div class="sched-tag-edit">
    ${taskTags(t).map((tag) => {
      const removeLabel = tr('taskPage.removeTag', { tag });
      return html`<span class="sched-tag fh-tagx">
        <span>${tag}</span>
        <button
          type="button"
          class="sched-tag-x"
          data-tag-del=${tag}
          title=${removeLabel}
          aria-label=${removeLabel}
          @click=${() => o.onRemoveTag(tag)}
        >${unsafeHTML(icon('cross'))}</button>
      </span>`;
    })}
    <span class="sched-tag-add">
      <input
        type="text"
        data-tag-input="1"
        placeholder=${o.ctx.i18n.t('wb.sched.addTagPlaceholder')}
        aria-label=${tr('taskPage.addTagAria')}
        autocomplete="off"
        spellcheck="false"
        @keydown=${(ev: KeyboardEvent) => {
          if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault();
            const input = ev.currentTarget as HTMLInputElement;
            o.onAddTags(input.value, input);
          }
        }}
      />
    </span>
  </div>`;
}

function summaryRows(o: TaskViewOptions): KvRow[] {
  const t = o.detail.task;
  const f = o.detail.fields;
  const rows: KvRow[] = [{ key: 'when', label: tr('taskPage.when'), value: describeSchedule(t, o.nowMs) }];
  // A one-shot task's time already is its next run.
  const next = t.at === undefined ? nextValue(t, o.nowMs) : '';
  if (next) rows.push({ key: 'next', label: tr('taskPage.next'), value: next });
  rows.push(...runnerRows(o));
  const session = sessionValue(o);
  if (session) rows.push({ key: 'session', label: tr('taskPage.session'), value: session });
  if (t.keepContext) {
    rows.push({ key: 'keepContext', label: tr('taskPage.keepContext'), value: html`<span class="tp-kv-lines">${t.keepContext}</span>`, cls: 'is-wide' });
  }
  rows.push({ key: 'target', label: tr('taskPage.postsTo'), value: targetValue(o) });
  if (t.iterate) rows.push({ key: 'iterate', label: tr('taskPage.iterateShort'), value: iterateValue(o, t.iterate) });
  rows.push({
    key: 'cwd',
    label: tr('taskPage.directory'),
    value: f.cwd ? html`<span class="tp-mono">${f.cwd}</span>` : html`<span class="tp-kv-none">${tr('taskPage.dirDefault')}</span>`,
  });
  if (t.expiresAt !== undefined) {
    rows.push({ key: 'until', label: tr('taskPage.validUntil'), value: formatStamp(t.expiresAt, o.nowMs, t.tz) });
  }
  rows.push({ key: 'priority', label: tr('sched.priority'), value: String(t.priority ?? 0) });
  rows.push({ key: 'tags', label: tr('sched.tags'), value: renderTagEditor(o), cls: 'is-wide' });
  const idBits = [
    `#${t.id}`,
    tr(t.runs === 1 ? 'taskPage.runCountOne' : 'taskPage.runCountMany', { count: t.runs }),
    t.createdAt ? tr('taskPage.created', { when: formatStamp(t.createdAt, o.nowMs, t.tz) }) : '',
    o.detail.archived ? tr('taskPage.archived') : '',
  ].filter(Boolean);
  rows.push({ key: 'id', label: 'ID', value: idBits.join(' · '), cls: 'is-wide is-quiet' });
  return rows;
}

function renderSummary(o: TaskViewOptions): TemplateResult {
  return html`<dl class="tp-kv">
    ${summaryRows(o).map(
      (r) => html`<div class=${`tp-kv-row${r.cls ? ` ${r.cls}` : ''}`} data-kv=${r.key}>
        <dt>${r.label}</dt>
        <dd>${r.value}</dd>
      </div>`,
    )}
  </dl>`;
}

/**
 * The prompt as the transcript renders a message (`promptHtml`, web-markdown.ts on the server, inside
 * the same `.b` the transcript and the file preview style), a command as typed. Long text is folded to
 * about twelve lines; whether it overflows is measured after paint (`measurePromptFold`).
 */
function renderPrompt(o: TaskViewOptions): TemplateResult {
  const t = o.detail.task;
  const md = t.kind !== 'bash' && o.detail.promptHtml;
  const body = md
    ? html`<div class="tp-body tp-md b">${unsafeHTML(o.detail.promptHtml)}</div>`
    : html`<div class=${t.kind === 'bash' ? 'tp-body is-code' : 'tp-body'}>${t.detail}</div>`;
  return html`<div class="tp-label">${t.kind === 'bash' ? tr('taskPage.command') : tr('taskPage.prompt')}</div>
    <div class=${`fh-card tp-prompt-card${o.promptOpen ? ' is-open' : ''}`} data-prompt-card="1">
      ${body}
      <button type="button" class="tp-fold-btn" data-prompt-fold="1" aria-expanded=${o.promptOpen ? 'true' : 'false'} @click=${o.onTogglePrompt}>
        ${unsafeHTML(icon('chevronDown'))}<span>${o.promptOpen ? tr('taskPage.foldPrompt') : tr('taskPage.unfoldPrompt')}</span>
      </button>
    </div>`;
}

function neverRanText(t: SchedulePanelTask, nowMs: number): string {
  if (t.state === 'active' && t.nextAt !== undefined) return tr('taskPage.neverRanFirst', { when: formatStamp(t.nextAt, nowMs, t.tz) });
  return tr('taskPage.neverRan');
}

export function renderTaskView(o: TaskViewOptions): TemplateResult {
  const t = o.detail.task;
  return html`<div class="tp-view fh-pcol">
    ${o.actions}
    ${o.detail.locked ? html`<div class="tp-locked">${o.detail.locked}</div>` : nothing}
    ${renderSummary(o)}
    ${renderPrompt(o)}
    ${renderRunsTableSection({
      ctx: o.ctx,
      runs: o.detail.runs,
      filter: o.runFilter,
      taskId: t.id,
      taskName: t.name,
      tz: t.tz,
      nowMs: o.nowMs,
      topics: o.topics,
      expandedRuns: o.expandedRuns,
      emptyText: neverRanText(t, o.nowMs),
      onFilterChange: o.onRunFilterChange,
      onToggleRunOutput: o.onToggleRunOutput,
      onOpenTopic: o.onOpenTopic,
    })}
  </div>`;
}

/** Folded text gets its Expand button only when it really is cut: a browser measures, jsdom never does. */
export function measurePromptFold(root: ParentNode): void {
  const card = root.querySelector<HTMLElement>('[data-prompt-card]');
  if (!card || card.classList.contains('is-open')) return;
  const body = card.querySelector<HTMLElement>('.tp-body');
  if (!body) return;
  card.toggleAttribute('data-overflow', body.scrollHeight > body.clientHeight + 1);
}
