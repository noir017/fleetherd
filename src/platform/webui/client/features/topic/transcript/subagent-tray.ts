import { addDisposableListener } from '../../../base/dom.js';
import { type Disposable, NOOP_DISPOSABLE } from '../../../base/lifecycle.js';
import { t as tr, type MessageKey } from '../../../i18n/index.js';
import { post, text } from '../../../services/api.js';
import type { BackgroundTask, BackgroundTaskOutput, BackgroundTasksView } from '../../../../../../types.js';
import { foldLines, subagentHead } from './markup.js';
import { SubagentIndex, type SubagentRow } from './subagent-series.js';
import type { ToolOpenState, TranscriptIcons, TranscriptMessage } from './types.js';

export interface SubagentTrayDeps {
  readonly el: HTMLElement | null;
  readonly getData: () => Record<string, TranscriptMessage | undefined>;
  readonly getIcons: () => TranscriptIcons;
  /** The topic's background tasks, as the server last pushed them (`bgtasks`). */
  readonly getTasks?: () => BackgroundTasksView | undefined;
  /** The topic the tray is showing, for the stop and output requests. */
  readonly getTopic?: () => string;
  /** The clock the elapsed times count on; the page's own unless a test moves it. */
  readonly now?: () => number;
}

export interface SubagentTrayController extends Disposable {
  /** The topic's subagent messages or background tasks changed: repaint once the current task is done. */
  refresh(): void;
  /** The subagent a message is part of (subagent-series.ts): its first message's key and its state. */
  rowOf(key: string): SubagentRow | undefined;
  /** Open the bar on one subagent, its tools shown (the transcript's one-line message, tapped). */
  reveal(key: string): void;
  /** Another topic: folded, nothing open. */
  reset(): void;
  attach(): Disposable;
}

/** What one background task's output pane holds. */
type OutputState =
  | { readonly loading: true }
  | { readonly error: string }
  | ({ readonly loading?: false } & BackgroundTaskOutput);

/** One row: a subagent (with the background task its call started, if any), or a task alone. */
type Entry =
  | { readonly type: 'sub'; readonly key: string; readonly row: SubagentRow; readonly task?: BackgroundTask; readonly at: number; readonly order: number }
  | { readonly type: 'task'; readonly key: string; readonly task: BackgroundTask; readonly at: number; readonly order: number };

const TASK_KEY = 't:';

/** Kind → icon, as Orca's worker dock draws them (agent, workflow, command, monitor). */
const KIND_ICON: Record<BackgroundTask['kind'], string> = {
  agent: 'subagent',
  workflow: 'workflow',
  command: 'terminal',
  monitor: 'activity',
  unknown: 'clock',
  scheduled: 'clock',
};

function isLive(t: BackgroundTask): boolean {
  return t.state === 'running' || t.state === 'paused';
}

/** `1m 05s`, `2h 03m`: how long a task has run, ticked once a second while the bar is open. */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

function tokensText(n: number): string {
  return n >= 1000 ? tr('bgtasks.tokensK', { count: (n / 1000).toFixed(n >= 10_000 ? 0 : 1) }) : tr('bgtasks.tokens', { count: n });
}

/**
 * The bar above the status line: the harness's own subagents (kind `subagent` messages) and the
 * background tasks it reports (`bgtasks`: background commands, monitors, workflows), one row each —
 * a task its subagent's call started is that subagent's row (by toolCallId). Folded to how many are
 * running; open to one row each with what it is, how long it has run, its tokens, Stop, and — tapped —
 * the end of its output, read from the agent's machine when asked. The information is Orca's worker
 * dock and T3 Code's BackgroundWorkDetails, drawn in this page's rows.
 */
class SubagentTray implements SubagentTrayController {
  private expanded = false;
  private readonly open = new Set<string>();
  private readonly lines: Record<string, ToolOpenState> = {};
  private readonly items = new Map<string, HTMLElement>();
  private readonly sig = new Map<string, string>();
  private readonly outputs = new Map<string, OutputState>();
  private readonly stopping = new Set<string>();
  private head: HTMLButtonElement | null = null;
  private list: HTMLElement | null = null;
  private headSig = '';
  private queued = false;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private readonly index: SubagentIndex;

  constructor(private readonly deps: SubagentTrayDeps) {
    this.index = new SubagentIndex(deps.getData, () => deps.el?.ownerDocument ?? document);
  }

  rowOf(key: string): SubagentRow | undefined {
    return this.index.rowOf(key);
  }

  refresh(): void {
    this.index.invalidate();
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.paint();
    });
  }

  reveal(key: string): void {
    this.expanded = true;
    this.open.add(key);
    this.paint();
    const item = this.items.get(key);
    if (item && this.list) this.list.scrollTop = Math.max(0, item.offsetTop - this.list.offsetTop);
    item?.querySelector<HTMLElement>('[data-sat]')?.focus({ preventScroll: true });
  }

  reset(): void {
    this.index.invalidate();
    this.expanded = false;
    this.open.clear();
    this.outputs.clear();
    this.stopping.clear();
    for (const k of Object.keys(this.lines)) delete this.lines[k];
    for (const el of this.items.values()) el.remove();
    this.items.clear();
    this.sig.clear();
    this.paint();
  }

  attach(): Disposable {
    const el = this.deps.el;
    if (!el) return NOOP_DISPOSABLE;
    return addDisposableListener(el, 'click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target) this.onClick(target);
    });
  }

  dispose(): void {
    this.stopTicker();
    this.items.clear();
  }

  private onClick(target: Element): void {
    if (target.closest('.sat-h')) {
      this.expanded = !this.expanded;
      this.paint();
      return;
    }
    const stop = target.closest('[data-bt-stop]')?.getAttribute('data-bt-stop');
    if (stop) return void this.stop(stop);
    const reload = target.closest('[data-bt-reload]')?.getAttribute('data-bt-reload');
    if (reload) return void this.loadOutput(reload);
    const rowKey = target.closest('[data-sat]')?.getAttribute('data-sat');
    if (rowKey) {
      if (!this.open.delete(rowKey)) {
        this.open.add(rowKey);
        const id = rowKey.startsWith(TASK_KEY) ? rowKey.slice(TASK_KEY.length) : undefined;
        if (id !== undefined && !this.outputs.has(id) && this.hasOutput(id)) void this.loadOutput(id);
      }
      this.paint();
      return;
    }
    const line = target.closest<HTMLElement>('.tl');
    if (line) this.toggleLine(line);
  }

  private toggleLine(line: HTMLElement): void {
    const sel = line.ownerDocument.defaultView?.getSelection?.();
    if (sel && String(sel)) return;
    const key = line.closest('[data-sat-k]')?.getAttribute('data-sat-k');
    const i = line.getAttribute('data-i');
    if (!key || i === null) return;
    const st = this.lines[key] || (this.lines[key] = { all: false, lines: {} });
    st.lines[i] = !st.lines[i];
    this.paint();
  }

  /** Whether the task named an output file to read; one that did not is not asked for it. */
  private hasOutput(taskId: string): boolean {
    const view = this.deps.getTasks?.();
    return Boolean(view && [...view.tasks, ...view.settled].some((t) => t.id === taskId && t.hasOutput));
  }

  private async stop(taskId: string): Promise<void> {
    const topic = this.deps.getTopic?.();
    if (!topic || this.stopping.has(taskId)) return;
    this.stopping.add(taskId);
    this.paint();
    try {
      const res = await post('api/tasks/stop', { topic, task: taskId }, 0);
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        this.outputs.set(taskId, { error: body.error || tr('bgtasks.stopFailed') });
      }
    } catch {
      this.outputs.set(taskId, { error: tr('common.networkError') });
    } finally {
      this.stopping.delete(taskId);
      this.paint();
    }
  }

  private async loadOutput(taskId: string): Promise<void> {
    const topic = this.deps.getTopic?.();
    if (!topic) return;
    this.outputs.set(taskId, { loading: true });
    this.paint();
    try {
      const res = await post('api/tasks/output', { topic, task: taskId }, 0);
      const body = (await res.json().catch(() => ({}))) as Partial<BackgroundTaskOutput> & { ok?: boolean; error?: string };
      this.outputs.set(
        taskId,
        res.ok && body.ok
          ? { text: body.text ?? '', truncated: body.truncated === true, ...(body.bytes !== undefined ? { bytes: body.bytes } : {}) }
          : { error: body.error || tr('bgtasks.outputFailed') }
      );
    } catch {
      this.outputs.set(taskId, { error: tr('common.networkError') });
    }
    this.paint();
  }

  /** Subagents and tasks, newest first: the ones still running are the latest the agent started. */
  private entries(): Entry[] {
    const view = this.deps.getTasks?.();
    const tasks = view ? [...view.tasks, ...view.settled] : [];
    const byCall = new Map<string, BackgroundTask>();
    for (const t of tasks) if (t.toolCallId) byCall.set(t.toolCallId, t);
    const merged = new Set<string>();
    const out: Entry[] = [];
    for (const row of this.index.rows()) {
      const task = row.call ? byCall.get(row.call) : undefined;
      if (task) merged.add(task.id);
      out.push({ type: 'sub', key: row.key, row, ...(task ? { task } : {}), at: row.at, order: row.order });
    }
    for (const task of tasks) {
      if (merged.has(task.id)) continue;
      out.push({ type: 'task', key: TASK_KEY + task.id, task, at: task.startedAt, order: 0 });
    }
    return out.sort((a, b) => b.at - a.at || b.order - a.order);
  }

  private paint(): void {
    const el = this.deps.el;
    if (!el) return;
    const all = this.entries();
    if (all.length === 0) {
      el.hidden = true;
      this.stopTicker();
      return;
    }
    this.build(el);
    el.hidden = false;
    el.classList.toggle('open', this.expanded);
    this.paintHead(all);
    if (this.list) this.list.hidden = !this.expanded;
    if (this.expanded) this.paintList(all);
    this.tick();
    if (this.expanded && all.some((e) => e.task && isLive(e.task))) this.startTicker();
    else this.stopTicker();
  }

  private build(el: HTMLElement): void {
    if (this.head && this.list) return;
    const doc = el.ownerDocument;
    this.head = doc.createElement('button');
    this.head.type = 'button';
    this.head.className = 'sat-h';
    this.list = doc.createElement('div');
    this.list.className = 'sat-list';
    el.replaceChildren(this.head, this.list);
  }

  private paintHead(all: readonly Entry[]): void {
    const head = this.head;
    if (!head) return;
    const icons = this.deps.getIcons();
    const tasks = all.filter((e) => e.type === 'task' && e.task.kind !== 'agent').length;
    const running = all.filter((e) => (e.type === 'sub' ? e.row.p.st === 'run' : isLive(e.task))).length;
    const label =
      tasks === 0
        ? running
          ? tr(running === 1 ? 'subagents.runningOne' : 'subagents.running', { count: running })
          : tr(all.length === 1 ? 'subagents.endedOne' : 'subagents.ended', { count: all.length })
        : running
          ? tr('bgtasks.running', { count: running })
          : tr(all.length === 1 ? 'bgtasks.endedOne' : 'bgtasks.ended', { count: all.length });
    const lead = running ? '<span class="sa-spin"></span>' : ((tasks ? icons.icon.activity : icons.icon.subagent) ?? '');
    const html = `${lead}<span class="sat-t">${text(label)}</span>${icons.icon.chevronDown ?? ''}`;
    head.setAttribute('aria-expanded', String(this.expanded));
    head.classList.toggle('st-run', running > 0);
    if (html !== this.headSig) {
      head.innerHTML = html;
      this.headSig = html;
    }
  }

  private paintList(all: readonly Entry[]): void {
    const list = this.list;
    if (!list) return;
    const keep = new Set<string>();
    let prev: Element | null = null;
    for (const e of all) {
      keep.add(e.key);
      const item = this.item(e.key, list);
      const opened = this.open.has(e.key);
      const html = e.type === 'sub' ? this.subHtml(e, opened) : this.taskHtml(e.task, e.key, opened);
      const st = e.type === 'sub' ? e.row.p.st : taskSt(e.task);
      const cls = `sa${e.type === 'task' ? ' bt' : ''} st-${st}${opened ? ' open' : ''}`;
      if (this.sig.get(e.key) !== html || item.className !== cls) {
        item.className = cls;
        item.innerHTML = html;
        this.sig.set(e.key, html);
      }
      const at: Element | null = prev ? prev.nextElementSibling : list.firstElementChild;
      if (at !== item) list.insertBefore(item, at);
      prev = item;
    }
    for (const [key, item] of this.items) {
      if (keep.has(key)) continue;
      item.remove();
      this.items.delete(key);
      this.sig.delete(key);
      this.open.delete(key);
      delete this.lines[key];
    }
  }

  private subHtml(e: Extract<Entry, { type: 'sub' }>, opened: boolean): string {
    const icons = this.deps.getIcons();
    const button =
      `<button type="button" class="sa-h" data-sat="${text(e.key)}" aria-expanded="${opened}">` +
      `${subagentHead(e.row.p, icons, e.task ? this.taskMeta(e.task, e.row.p.dur !== '') : '')}${icons.icon.chevronDown ?? ''}</button>`;
    const stop = e.task ? this.stopButton(e.task) : '';
    return (stop ? `<div class="bt-row">${button}${stop}</div>` : button) + (opened ? foldLines(e.key, e.row.p.body, this.lines) : '');
  }

  private taskHtml(task: BackgroundTask, key: string, opened: boolean): string {
    const icons = this.deps.getIcons();
    const label = task.description || task.name;
    const state = isLive(task)
      ? `<span class="sa-spin"></span>${text(tr(task.holds && task.kind !== 'agent' ? 'bgtasks.waiting' : 'bgtasks.runningState'))}`
      : task.state === 'completed'
        ? (icons.icon.check ?? '') + text(tr('msg.subagentDone'))
        : task.state === 'failed'
          ? (icons.icon.cross ?? '') + text(tr('msg.subagentFailed'))
          : (icons.icon.stop ?? '') + text(tr('bgtasks.stopped'));
    return (
      `<div class="bt-row"><button type="button" class="sa-h" data-sat="${text(key)}" aria-expanded="${opened}"` +
      ` title="${text(label)}">${icons.icon[KIND_ICON[task.kind]] ?? ''}<span class="sa-n">${text(label)}</span>` +
      `<span class="sa-m">${text(tr(`bgtasks.kind.${task.kind}`))}${this.taskMeta(task)}</span>` +
      `<span class="sa-s">${state}</span>${icons.icon.chevronDown ?? ''}</button>${this.stopButton(task)}</div>` +
      (opened ? this.outputHtml(task) : '')
    );
  }

  /** Elapsed (filled in by tick, so a second passing does not repaint the row), its limit, and tokens. */
  private taskMeta(task: BackgroundTask, timed = false): string {
    const end = task.endedAt !== undefined ? ` data-bt-end="${task.endedAt}"` : '';
    const limit = task.limitMs !== undefined && isLive(task) ? ` / ${text(elapsedText(task.limitMs))}` : '';
    const tokens = task.totalTokens ? ` · ${text(tokensText(task.totalTokens))}` : '';
    const elapsed = timed ? '' : ` · <span class="bt-el" data-bt-since="${task.startedAt}"${end}></span>${limit}`;
    return elapsed + tokens;
  }

  private stopButton(task: BackgroundTask): string {
    if (!task.stoppable || !isLive(task)) return '';
    const busy = this.stopping.has(task.id);
    const label = tr(busy ? 'bgtasks.stopping' : 'bgtasks.stop');
    return (
      `<button type="button" class="bt-stop" data-bt-stop="${text(task.id)}"${busy ? ' disabled' : ''}` +
      ` title="${text(label)}" aria-label="${text(label)}">${this.deps.getIcons().icon.stop ?? ''}<span>${text(label)}</span></button>`
    );
  }

  private outputHtml(task: BackgroundTask): string {
    const icons = this.deps.getIcons();
    const out = this.outputs.get(task.id);
    const reload =
      `<button type="button" class="bt-reload" data-bt-reload="${text(task.id)}" title="${text(tr('bgtasks.reload'))}"` +
      ` aria-label="${text(tr('bgtasks.reload'))}">${icons.icon.refresh ?? ''}</button>`;
    let body: string;
    if (!task.hasOutput) body = `<div class="bt-note">${text(tr(noOutputKey(task)))}</div>`;
    else if (!out || ('loading' in out && out.loading)) body = `<div class="bt-note">${text(tr('bgtasks.loading'))}</div>`;
    else if ('error' in out) body = `<div class="bt-note bt-err">${text(out.error)}</div>`;
    else if (!out.text) body = `<div class="bt-note">${text(tr('bgtasks.empty'))}</div>`;
    else body = `${out.truncated ? `<div class="bt-note">${text(tr('bgtasks.truncated'))}</div>` : ''}<pre class="bt-pre">${text(out.text)}</pre>`;
    const summary = task.summary ? `<div class="bt-sum">${text(task.summary)}</div>` : '';
    return `<div class="bt-out">${summary}${task.hasOutput ? reload : ''}${body}</div>`;
  }

  private item(key: string, list: HTMLElement): HTMLElement {
    let item = this.items.get(key);
    if (!item) {
      item = list.ownerDocument.createElement('div');
      item.setAttribute('data-sat-k', key);
      this.items.set(key, item);
    }
    return item;
  }

  /** Every elapsed time on screen, from its own start and end: a live one counts on. */
  private tick(): void {
    const el = this.deps.el;
    if (!el || !this.expanded) return;
    const now = this.deps.now?.() ?? Date.now();
    for (const span of el.querySelectorAll<HTMLElement>('[data-bt-since]')) {
      const since = Number(span.getAttribute('data-bt-since'));
      const end = span.getAttribute('data-bt-end');
      const value = elapsedText((end !== null ? Number(end) : now) - since);
      if (span.textContent !== value) span.textContent = value;
    }
  }

  private startTicker(): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => this.tick(), 1000);
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }
}

/** What a row with no output file says when opened: a scheduled run's output goes to the conversation instead. */
function noOutputKey(task: BackgroundTask): MessageKey {
  if (task.kind !== 'scheduled') return 'bgtasks.noOutput';
  if (isLive(task)) return 'bgtasks.scheduledNote';
  return task.state === 'stopped' ? 'bgtasks.scheduledNoteStopped' : 'bgtasks.scheduledNoteEnded';
}

function taskSt(task: BackgroundTask): 'run' | 'ok' | 'err' | 'stop' {
  if (isLive(task)) return 'run';
  return task.state === 'completed' ? 'ok' : task.state === 'failed' ? 'err' : 'stop';
}

export function createSubagentTray(deps: SubagentTrayDeps): SubagentTrayController {
  return new SubagentTray(deps);
}
