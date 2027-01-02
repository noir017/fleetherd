import type { UiMenuEntry } from 'fleetherd-webview-sdk';
import { failure, requestId, type Changed, type Output, type Run, type Summary, type TaskDetail, type TaskRow } from './api.js';
import { ic, type Ctx } from './dom.js';
import { isCoded, say, word, type Said } from './i18n.js';
import { actionsOf, blockers, clock, groupOf, isActiveRun, isAgentWait, isFinished, moveTarget, needsPerson, reviewChip, short, standing, verdictLabel, who } from './model.js';

export interface Draft {
  kind: 'reject' | 'verify' | 'edit' | 'cancel';
  text: string;
  body?: string;
  criteria?: string;
  agent?: string;
  model?: string;
  method?: string;
  needs?: string;
  priority?: string;
  decision: 'pass' | 'reject';
  /** The task's revision and output the person is writing about: sent with the decision, so a newer output refuses it. */
  revision: number;
  outputRev?: number;
}

interface Slot {
  key: string;
  data?: TaskDetail;
  error?: string;
  body?: string;
  bodyError?: string;
  diff?: DiffState;
}

interface DiffState {
  files?: readonly { path: string; status?: string; added?: number; removed?: number }[];
  truncated?: boolean;
  open?: string;
  patch?: string;
  error?: string;
}

/** What rows remember while the page is open: kept by task id, so pushes and returns leave it alone. */
export class RowState {
  readonly expanded = new Set<string>();
  readonly checked = new Set<string>();
  readonly drafts = new Map<string, Draft>();
  readonly busy = new Set<string>();
  readonly slots = new Map<string, Slot>();
}

/** Where rows live: the task list of one iteration, or the cross-iteration list of what needs the person. */
export interface RowHost {
  readonly ctx: Ctx;
  readonly state: RowState;
  redraw(iteration: string, task: string): void;
  changed(iteration: string, res: Changed | undefined): void;
  reload(iteration: string): void;
  order?(iteration: string): readonly string[];
  iterationSummary?(iteration: string): Summary | undefined;
  byId(iteration: string): ReadonlyMap<string, TaskRow>;
}

const slotKey = (iteration: string, task: string): string => `${iteration}\u0000${task}`;
const rowKey = (row: TaskRow): string => [row.revision, row.outputRev ?? 0, row.runState ?? '', row.phase, row.waitReason ?? '', row.waitUntil ?? 0, row.review?.at ?? 0, row.delivery?.kind ?? '', row.delivery?.to ?? ''].join(':');

const TASK_METHOD: Record<string, string> = {
  accept: 'ui.iteration.task.accept',
  accept_anyway: 'ui.iteration.task.accept',
  reject: 'ui.iteration.task.reject',
  verify: 'ui.iteration.task.verify',
  edit: 'ui.iteration.task.edit',
  retry: 'ui.iteration.task.retry',
  inspect: 'ui.iteration.task.inspect',
  approve: 'ui.iteration.tasks.approve',
  verification: 'ui.iteration.task.verification',
  move: 'ui.iteration.task.move',
  cancel: 'ui.iteration.task.cancel',
  diff: 'ui.iteration.outcomes.diff',
};
const BUTTONS = ['accept', 'verify', 'reject', 'approve', 'retry', 'inspect', 'accept_anyway'];
const PRIMARY = new Set(['accept', 'approve']);

export function methodOf(action: string): string | undefined {
  return TASK_METHOD[action];
}

/** The row's actions the plugin can take now: what it offers, less what this plugin build does not have. */
export function usable(host: RowHost, row: TaskRow): string[] {
  return actionsOf(row).filter((a) => {
    const m = TASK_METHOD[a];
    return !m || host.ctx.api.has(m);
  });
}

function params(iteration: string, row: TaskRow, action: string, extra: Record<string, unknown>): Record<string, unknown> {
  const base = { iteration, task: row.id, requestId: requestId() };
  if (action === 'approve') return { iteration, tasks: [row.id], requestId: base.requestId };
  if (action === 'verify') return { iteration, task: row.id, rev: row.outputRev, ...extra };
  if (action === 'edit' || action === 'move' || action === 'cancel') return { ...base, expectedRevision: row.revision, ...extra };
  if (action === 'verification') return { ...base, ...extra };
  return { ...base, expectedRevision: row.revision, outputRev: row.outputRev, ...(action === 'accept_anyway' ? { anyway: true } : {}), ...extra };
}

/** Run one action on one task and say how it went; a version that moved reads the list again and says so. */
export async function act(host: RowHost, iteration: string, row: TaskRow, action: string, extra: Record<string, unknown> = {}): Promise<boolean> {
  const { ctx, state } = host;
  const method = TASK_METHOD[action];
  if (!method) return false;
  state.busy.add(row.id);
  host.redraw(iteration, row.id);
  try {
    const res = await ctx.api.call<Changed>(method, params(iteration, row, action, extra));
    state.drafts.delete(row.id);
    host.changed(iteration, res);
    return true;
  } catch (err) {
    const f = failure(err, ctx.t);
    if (f.reason === 'stale') {
      ctx.ui.showToast(ctx.t('stale'), { tone: 'warn' });
      host.reload(iteration);
    } else {
      ctx.ui.showToast(ctx.api.has(method) ? f.message : ctx.t('notYet'), { tone: 'err' });
    }
    return false;
  } finally {
    state.busy.delete(row.id);
    host.redraw(iteration, row.id);
  }
}

function openDraft(host: RowHost, iteration: string, row: TaskRow, kind: Draft['kind']): void {
  host.state.drafts.set(row.id, { kind, text: '', decision: kind === 'verify' ? 'pass' : 'reject', revision: row.revision, ...(row.outputRev ? { outputRev: row.outputRev } : {}) });
  host.redraw(iteration, row.id);
}

async function openEditDraft(host: RowHost, iteration: string, row: TaskRow): Promise<void> {
  host.state.expanded.add(row.id);
  await loadDetail(host, iteration, row);
  const d = host.state.slots.get(slotKey(iteration, row.id))?.data;
  if (!d) return;
  host.state.drafts.set(row.id, {
    kind: 'edit',
    text: '',
    body: d.spec.body ?? '',
    criteria: d.spec.criteria ?? '',
    agent: d.spec.agent ?? '',
    model: d.spec.model ?? '',
    method: d.spec.method ?? '',
    needs: (d.needs ?? []).join(', '),
    priority: String(d.priority ?? 0),
    decision: 'pass',
    revision: d.revision,
  });
  host.redraw(iteration, row.id);
}

function openCancelDraft(host: RowHost, iteration: string, row: TaskRow): void {
  host.state.expanded.add(row.id);
  host.state.drafts.set(row.id, { kind: 'cancel', text: '', decision: 'reject', revision: row.revision });
  host.redraw(iteration, row.id);
  void loadDetail(host, iteration, row);
}

function onButton(host: RowHost, iteration: string, row: TaskRow, action: string): void {
  if (action === 'reject' || action === 'verify') openDraft(host, iteration, row, action);
  else void act(host, iteration, row, action);
}

function titleClick(host: RowHost, iteration: string, row: TaskRow): void {
  if (row.workTopicId) {
    host.ctx.client.openTopic(row.workTopicId);
    return;
  }
  toggle(host, iteration, row);
}

export function toggle(host: RowHost, iteration: string, row: TaskRow): void {
  const { expanded } = host.state;
  if (expanded.has(row.id)) expanded.delete(row.id);
  else {
    expanded.add(row.id);
    void loadDetail(host, iteration, row);
  }
  host.redraw(iteration, row.id);
}

async function loadDetail(host: RowHost, iteration: string, row: TaskRow, force = false): Promise<void> {
  const k = slotKey(iteration, row.id);
  const want = rowKey(row);
  const have = host.state.slots.get(k);
  if (!force && have && have.key === want && (have.data || have.error)) return;
  const slot: Slot = { key: want, ...(have?.data ? { data: have.data } : {}) };
  host.state.slots.set(k, slot);
  try {
    slot.data = await host.ctx.api.task(iteration, row.id);
    delete slot.error;
  } catch (err) {
    slot.error = failure(err, host.ctx.t).message;
  }
  host.redraw(iteration, row.id);
}

/** An expanded row whose task changed reads its details again. */
export function refreshDetail(host: RowHost, iteration: string, row: TaskRow): void {
  if (!host.state.expanded.has(row.id)) return;
  const slot = host.state.slots.get(slotKey(iteration, row.id));
  if (!slot || slot.key !== rowKey(row)) void loadDetail(host, iteration, row, true);
}

function menuEntries(host: RowHost, iteration: string, row: TaskRow, actions: readonly string[]): UiMenuEntry[] {
  const { t } = host.ctx;
  const out: UiMenuEntry[] = [];
  if (actions.includes('edit')) out.push({ id: 'edit', label: t('act.edit') });
  const order = host.order?.(iteration);
  if (actions.includes('move') && order) {
    for (const where of ['top', 'up', 'down', 'bottom'] as const) {
      out.push({ id: `move:${where}`, label: t(`act.move${where[0]!.toUpperCase()}${where.slice(1)}`), icon: host.ctx.ui.icon(where === 'top' || where === 'up' ? 'arrowUp' : 'arrowDown') });
    }
  }
  if (actions.includes('verification')) {
    if (out.length) out.push({ kind: 'separator' });
    for (const v of ['require', 'waive', 'default'] as const) out.push({ id: `verification:${v}`, label: t(`act.${v}`), checked: (row.verify ?? 'default') === v || (v === 'default' && !row.verify) });
  }
  if (actions.includes('cancel')) {
    if (out.length) out.push({ kind: 'separator' });
    out.push({ id: 'cancel', label: t('act.cancel'), danger: true });
  }
  return out;
}

async function onMenu(host: RowHost, iteration: string, row: TaskRow, id: string): Promise<void> {
  const [what, arg] = id.split(':') as [string, string | undefined];
  if (what === 'edit') {
    await openEditDraft(host, iteration, row);
    return;
  }
  if (what === 'cancel') {
    openCancelDraft(host, iteration, row);
    return;
  }
  if (what === 'move' && arg) {
    const order = host.order?.(iteration) ?? [];
    const target = moveTarget(order, row.id, arg as 'top' | 'up' | 'down' | 'bottom');
    if (target) await act(host, iteration, row, 'move', target);
    return;
  }
  if (what === 'verification' && arg) {
    await act(host, iteration, row, 'verification', { verify: arg });
    return;
  }
  await act(host, iteration, row, what);
}

export interface RowOptions {
  readonly selectable: boolean;
  readonly card: boolean;
}

/** One task: a line that says where it stands, and for what needs the person, the facts and what can be done. */
export function renderRow(host: RowHost, iteration: string, row: TaskRow, opts: RowOptions): unknown {
  const { ctx, state } = host;
  const { ui, t } = ctx;
  const open = state.expanded.has(row.id);
  const busy = state.busy.has(row.id);
  const attn = needsPerson(row);
  const actions = usable(host, row);
  const chip = reviewChip(row, t);
  const menu = menuEntries(host, iteration, row, actions);
  const tone = attn ? 'warn' : row.managerHandling || isActiveRun(row) ? 'live' : isFinished(row) ? (row.phase === 'done' ? 'ok' : 'idle') : 'idle';
  const selectable = opts.selectable && actions.includes('accept');
  const openMenu = (ev: MouseEvent): void => {
    const m = ui.createMenu({ align: 'end', onClose: () => m.dispose() });
    m.open(ev.currentTarget as HTMLElement, menu, (id) => void onMenu(host, iteration, row, id));
  };
  return ui.html`<div class=${`itp-row is-${groupOf(row)}${busy ? ' is-busy' : ''}`} data-task=${row.id}>
    <div class="itp-line">
      ${selectable
        ? ui.html`<input type="checkbox" class="itp-check" aria-label=${row.title} .checked=${state.checked.has(row.id)} @change=${(ev: Event) => {
            const on = (ev.target as HTMLInputElement).checked;
            if (on) state.checked.add(row.id);
            else state.checked.delete(row.id);
            host.redraw(iteration, '');
          }}>`
        : ui.nothing}
      ${ui.renderStatusDot({ status: tone, pulsing: isActiveRun(row) || !!row.managerHandling })}
      <span class="itp-id">${row.id}</span>
      <button type="button" class="itp-title" title=${row.workTopicId ? t('act.chat') : open ? t('collapse') : t('expand')} @click=${() => titleClick(host, iteration, row)}>${row.title}</button>
      <span class="itp-tail">
        ${row.priority ? ui.html`<span class="itp-chip">${t('priorityBadge', { n: row.priority })}</span>` : ui.nothing}
        ${renderExecBadge(host, row)}
        <span class=${`itp-standing${attn ? ' is-attn' : ''}`}>${standing(row, t, host.byId(iteration), ctx.locale)}</span>
        ${chip
          ? ui.html`<button type="button" class=${`itp-chip is-${chip.tone}`} ?disabled=${!row.reviewTopicId} title=${row.reviewTopicId ? t('act.reviewChat') : chip.label}
              @click=${() => row.reviewTopicId && ctx.client.openTopic(row.reviewTopicId)}>${chip.label}</button>`
          : ui.nothing}
        ${menu.length ? ui.html`<button type="button" class="itp-icbtn" title=${t('more')} aria-label=${t('more')} aria-haspopup="menu" @click=${openMenu}>${ic(ui, 'more')}</button>` : ui.nothing}
        <button type="button" class="itp-icbtn" aria-expanded=${open ? 'true' : 'false'} title=${open ? t('collapse') : t('expand')} aria-label=${open ? t('collapse') : t('expand')}
          @click=${() => toggle(host, iteration, row)}>${ic(ui, open ? 'chevronDown' : 'chevronRight')}</button>
      </span>
    </div>
    ${opts.card || attn
      ? renderCard(host, iteration, row, actions)
      : !isFinished(row) && row.managerHandling
        ? ui.html`<div class="itp-card is-soft">
            <div class="itp-reason">${row.waitReason ? word(t, 'wait', row.waitReason) : t('managerHandling')}</div>
            ${waitDetail(host, row) ? ui.html`<div class="itp-why">${waitDetail(host, row)}</div>` : ui.nothing}
          </div>`
      : !isFinished(row) && isAgentWait(row.waitReason) && waitDetail(host, row)
        ? ui.html`<div class="itp-card is-soft"><div class="itp-why">${waitDetail(host, row)}</div></div>`
      : row.phase === 'work' && row.delivery?.kind === 'conflict'
        ? ui.html`<div class="itp-card is-soft">${renderConflict(host, row)}</div>`
        : row.phase === 'work' && row.delivery?.kind === 'check_failed'
          ? ui.html`<div class="itp-card is-soft">${renderCheckFailure(host, row)}</div>`
        : row.landing?.state === 'pending'
          ? ui.html`<div class="itp-card is-soft">${renderLanding(host, row, false)}</div>`
          : ui.nothing}
    ${open ? renderDetail(host, iteration, row, actions, opts.card || attn) : ui.nothing}
  </div>`;
}

const CODES = /^[a-z][a-z_]*(,\s*[a-z][a-z_]*)*$/;

/** The plugin's detail for a wait: codes it already lists as gaps are not said twice; text (a git error) is shown as is. */
function waitDetail(host: RowHost, row: TaskRow): string {
  const w = row.waitDetail;
  if (isCoded(w) && w.code !== 'gaps') return say(host.ctx.t, w);
  const d = (isCoded(w) ? String(w.params?.gaps ?? '') : w)?.trim();
  if (!d) return '';
  if (!CODES.test(d)) return d;
  return d
    .split(',')
    .map((c) => c.trim())
    .filter((c) => !(row.gaps ?? []).includes(c))
    .map((c) => word(host.ctx.t, 'gap', c))
    .join(' · ');
}

function facts(host: RowHost, row: TaskRow): string[] {
  const { t } = host.ctx;
  const out: string[] = [];
  if (row.outputRev) out.push(t('rev', { n: row.outputRev }));
  if (row.git?.head) out.push(short(row.git.head));
  if (row.git?.filesTotal !== undefined) out.push(t('files', { n: row.git.filesTotal }));
  if (row.git?.commits !== undefined) out.push(t('commits', { n: row.git.commits }));
  if (row.reply) {
    if (row.reply.chars) out.push(t('replyChars', { n: row.reply.chars }));
    if (!row.reply.chars || row.reply.status === 'truncated') out.push(word(t, 'gap', `reply_${row.reply.status}`));
  }
  for (const g of row.gaps ?? []) out.push(word(t, 'gap', g));
  if (row.reworks) out.push(t('reworks', { n: row.reworks }));
  return out;
}

function renderButtons(host: RowHost, iteration: string, row: TaskRow, actions: readonly string[]): unknown {
  const { ui, t } = host.ctx;
  const busy = host.state.busy.has(row.id);
  const draft = host.state.drafts.get(row.id);
  const shown = BUTTONS.filter((a) => actions.includes(a) && !(draft && (a === 'reject' || a === 'verify')));
  return ui.html`<div class="itp-acts">
    ${row.workTopicId ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => host.ctx.client.openTopic(row.workTopicId!)}>${ic(ui, 'chat')}<span>${t('act.chat')}</span></button>` : ui.nothing}
    ${actions.includes('diff') ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => void showDiff(host, iteration, row)}>${ic(ui, 'diff')}<span>${t('act.diff')}</span></button>` : ui.nothing}
    ${shown.map(
      (a) => ui.html`<button type="button" class=${`fh-btn ${PRIMARY.has(a) ? 'fh-btn--primary' : 'fh-btn--secondary'}`} ?disabled=${busy}
        @click=${() => onButton(host, iteration, row, a)}>${t(`act.${a}`)}</button>`,
    )}
  </div>`;
}

/** Work kept on the fallback branch. The git error goes with it only where the person acts on this task. */
function renderLanding(host: RowHost, row: TaskRow, withDetail = true): unknown {
  const { ui, t, locale } = host.ctx;
  const l = row.landing;
  if (l?.state !== 'pending') return ui.nothing;
  const agentWait = isAgentWait(l.reason);
  const until = l.waitUntil ? ` · ${t('until', { time: clock(l.waitUntil, locale) })}` : agentWait ? ` · ${t('untilUnknown')}` : '';
  return ui.html`<div class="itp-facts is-warn">${t('landingPending')}${l.reason ? ` · ${word(t, 'landing', l.reason)}` : ''}${until}${l.branch ? ui.html` · <code>${l.branch}</code>` : ui.nothing}</div>
    ${(withDetail || agentWait) && l.detail ? ui.html`<div class="itp-why">${say(t, l.detail)}</div>` : ui.nothing}`;
}

function renderConflict(host: RowHost, row: TaskRow): unknown {
  const { ui, t } = host.ctx;
  const c = row.delivery?.conflict;
  const target = c?.target ?? row.delivery?.target ?? '';
  const files = c?.files?.join(', ');
  const text = files ? t('deliveryConflict', { target, files }) : t('deliveryConflictNoFiles', { target });
  return ui.html`<div class="itp-facts">${text}</div>`;
}

function renderCheckFailure(host: RowHost, row: TaskRow): unknown {
  const { ui, t } = host.ctx;
  const cf = row.delivery?.checkFailure;
  const target = cf?.target ?? row.delivery?.target ?? '';
  const command = cf?.command ?? '';
  const text = t('deliveryCheckFailed', { target, command });
  return ui.html`<div class="itp-facts">${text}</div>`;
}

function renderCard(host: RowHost, iteration: string, row: TaskRow, actions: readonly string[]): unknown {
  const { ui, t } = host.ctx;
  const f = facts(host, row);
  const finished = isFinished(row);
  const detail = finished ? '' : waitDetail(host, row);
  const reason = finished
    ? standing(row, t, host.byId(iteration), host.ctx.locale)
    : !row.approved
      ? t('notApproved')
      : row.waitReason
        ? word(t, 'wait', row.waitReason)
        : standing(row, t, host.byId(iteration), host.ctx.locale);
  return ui.html`<div class="itp-card">
    <div class="itp-reason">${reason}</div>
    ${detail ? ui.html`<div class="itp-why">${detail}</div>` : ui.nothing}
    ${renderLanding(host, row)}
    ${(row.staleInputs ?? []).map((x) => ui.html`<div class="itp-facts is-warn">${t('staleInput', { task: x.task, used: x.usedRev, now: x.nowRev })}</div>`)}
    ${f.length ? ui.html`<div class="itp-facts">${f.join(' · ')}</div>` : ui.nothing}
    ${row.review ? ui.html`<div class="itp-basis"><b>${verdictLabel(row.review, t)}</b>${(row.review.basis || host.state.slots.get(row.id)?.data?.review?.basis) ? ui.html` <span>${row.review.basis || host.state.slots.get(row.id)?.data?.review?.basis}</span>` : ui.nothing}</div>` : ui.nothing}
    ${renderButtons(host, iteration, row, actions)}
    ${renderDraft(host, iteration, row)}
    ${renderDiff(host, iteration, row)}
  </div>`;
}

function renderDraft(host: RowHost, iteration: string, row: TaskRow): unknown {
  const { ui, t } = host.ctx;
  const draft = host.state.drafts.get(row.id);
  if (!draft) return ui.nothing;
  const busy = host.state.busy.has(row.id);
  if (draft.kind === 'edit') {
    return renderEditDraft(host, iteration, row, draft, busy);
  }
  if (draft.kind === 'cancel') {
    const moved = draft.revision !== row.revision;
    const submit = (): void => {
      const reason = draft.text.trim();
      void act(host, iteration, row, 'cancel', { ...(reason ? { reason } : {}), expectedRevision: draft.revision });
    };
    return ui.html`<div class="itp-draft">
      <input type="text" class="fh-input" data-field="reason" placeholder=${t('cancelReason')} .value=${draft.text}
        @input=${(ev: Event) => {
          draft.text = (ev.target as HTMLInputElement).value;
        }}>
      ${moved
        ? ui.renderNotice({
            tone: 'warn',
            message: t('draftKept'),
            actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => {
              draft.revision = row.revision;
              host.redraw(iteration, row.id);
            }}>${t('rebindTask')}</button>`,
          })
        : ui.nothing}
      <div class="itp-acts">
        <button type="button" class="fh-btn fh-btn--danger" ?disabled=${busy} @click=${submit}>${t('cancelConfirm')}</button>
        <button type="button" class="fh-btn fh-btn--ghost" @click=${() => {
          host.state.drafts.delete(row.id);
          host.redraw(iteration, row.id);
        }}>${t('cancel')}</button>
      </div>
    </div>`;
  }
  const moved = draft.revision !== row.revision || draft.outputRev !== row.outputRev;
  const submit = (): void => {
    const text = draft.text.trim();
    if (!text) return;
    if (draft.kind === 'reject') void act(host, iteration, row, 'reject', { reason: text, expectedRevision: draft.revision, outputRev: draft.outputRev });
    else void act(host, iteration, row, 'verify', { decision: draft.decision, basis: text, rev: draft.outputRev });
  };
  return ui.html`<div class="itp-draft">
    ${draft.kind === 'verify'
      ? ui.renderSegmentedField({
          value: draft.decision,
          options: [{ value: 'pass', label: t('pass') }, { value: 'reject', label: t('rejectIt') }],
          onChange: (v) => {
            draft.decision = v === 'reject' ? 'reject' : 'pass';
            host.redraw(iteration, row.id);
          },
        })
      : ui.nothing}
    <textarea class="fh-input itp-text" rows="3" placeholder=${draft.kind === 'reject' ? t('rejectReason') : t('basis')} .value=${draft.text}
      @input=${(ev: Event) => {
        const had = draft.text.trim() !== '';
        draft.text = (ev.target as HTMLTextAreaElement).value;
        if (had !== (draft.text.trim() !== '')) host.redraw(iteration, row.id);
      }}></textarea>
    ${moved
      ? ui.renderNotice({
          tone: 'warn',
          message: t('draftKept'),
          actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => {
            draft.revision = row.revision;
            if (row.outputRev) draft.outputRev = row.outputRev;
            else delete draft.outputRev;
            host.redraw(iteration, row.id);
          }}>${t('rebind', { n: row.outputRev ?? 0 })}</button>`,
        })
      : ui.nothing}
    <div class="itp-acts">
      <button type="button" class=${`fh-btn ${draft.kind === 'reject' || draft.decision === 'reject' ? 'fh-btn--danger' : 'fh-btn--primary'}`} ?disabled=${busy || !draft.text.trim()} @click=${submit}>
        ${draft.kind === 'reject' ? t('rejectSend') : t('act.verify')}</button>
      <button type="button" class="fh-btn fh-btn--ghost" @click=${() => {
        host.state.drafts.delete(row.id);
        host.redraw(iteration, row.id);
      }}>${t('cancel')}</button>
    </div>
  </div>`;
}

async function showDiff(host: RowHost, iteration: string, row: TaskRow, file?: string): Promise<void> {
  const k = slotKey(iteration, row.id);
  const slot = host.state.slots.get(k) ?? { key: rowKey(row) };
  host.state.slots.set(k, slot);
  if (!file && slot.diff) {
    delete slot.diff;
    host.redraw(iteration, row.id);
    return;
  }
  const diff: DiffState = slot.diff ?? {};
  slot.diff = diff;
  try {
    if (file) {
      const res = await host.ctx.api.call<{ patch?: string }>('ui.iteration.outcomes.diff', { iteration, task: row.id, rev: row.outputRev, file });
      diff.open = file;
      diff.patch = res.patch ?? '';
    } else {
      const res = await host.ctx.api.call<{ files?: DiffState['files']; truncated?: boolean }>('ui.iteration.outcomes.diff', { iteration, task: row.id, rev: row.outputRev });
      diff.files = res.files ?? [];
      diff.truncated = !!res.truncated;
    }
    delete diff.error;
  } catch (err) {
    diff.error = host.ctx.api.has('ui.iteration.outcomes.diff') ? failure(err, host.ctx.t).message : host.ctx.t('notYet');
  }
  host.redraw(iteration, row.id);
}

function renderDiff(host: RowHost, iteration: string, row: TaskRow): unknown {
  const { ui } = host.ctx;
  const diff = host.state.slots.get(slotKey(iteration, row.id))?.diff;
  if (!diff) return ui.nothing;
  return ui.html`<div class="itp-diff">
    ${diff.error ? ui.renderNotice({ tone: 'warn', message: diff.error }) : ui.nothing}
    ${(diff.files ?? []).map(
      (f) => ui.html`<button type="button" class=${`itp-file${diff.open === f.path ? ' is-open' : ''}`} @click=${() => void showDiff(host, iteration, row, f.path)}>
        <span class="itp-file-st">${f.status ?? ''}</span><span class="itp-file-path">${f.path}</span>
        <span class="itp-file-n">${f.added !== undefined ? `+${f.added}` : ''} ${f.removed !== undefined ? `−${f.removed}` : ''}</span></button>`,
    )}
    ${diff.open && diff.patch !== undefined ? ui.html`<pre class="itp-pre itp-patch">${diff.patch}</pre>` : ui.nothing}
  </div>`;
}

async function readBody(host: RowHost, iteration: string, row: TaskRow): Promise<void> {
  const k = slotKey(iteration, row.id);
  const slot = host.state.slots.get(k);
  if (!slot) return;
  try {
    const d = await host.ctx.api.task(iteration, row.id, true);
    slot.body = d.outputs.at(-1)?.body ?? '';
    delete slot.bodyError;
  } catch (err) {
    slot.bodyError = failure(err, host.ctx.t).message;
  }
  host.redraw(iteration, row.id);
}

function runLine(host: RowHost, run: Run): unknown {
  const { ui, t, locale } = host.ctx;
  const when = clock(run.endedAt ?? run.startedAt, locale);
  const whoModel = run.model ? `${run.agent} (${run.model})` : run.agent;
  return ui.html`<li class="itp-run">
    <span class="itp-run-head">${word(t, 'role', run.role)}${run.outputRev ? ` · ${t('rev', { n: run.outputRev })}` : ''} · ${whoModel} · ${word(t, 'run', run.state)} · ${when}</span>
    ${run.topicId ? ui.html`<button type="button" class="itp-link" @click=${() => host.ctx.client.openTopic(run.topicId!)}>${run.role === 'review' ? t('act.reviewChat') : t('act.chat')}</button>` : ui.nothing}
    ${run.reason ? ui.html`<div class="itp-why">${run.reason}</div>` : ui.nothing}
    ${run.method ? ui.html`<div class="itp-why">${t('execMethod')}: ${run.method}</div>` : ui.nothing}
    ${run.brief ? ui.html`<div class="itp-why">${t('briefAt', { path: run.brief })}</div>` : ui.nothing}
    ${run.error ? ui.html`<div class="itp-err">${t('error')}: ${say(t, run.error)}</div>` : ui.nothing}
  </li>`;
}

function acceptanceLine(host: RowHost, o: Output): unknown {
  const { ui, t } = host.ctx;
  const a = o.acceptance!;
  const by = a.auto ? t('by.auto') : who(a.by, false, t);
  if (a.decision === 'reject') return ui.html`<div class="itp-basis"><b>${t('rejectedBy', { who: by })}</b>${a.reason ? ui.html` <span>${a.reason}</span>` : ui.nothing}</div>`;
  return ui.html`<div class="itp-facts">${t(a.anyway ? 'acceptedAnyway' : 'acceptedBy', { who: by })}</div>`;
}

function deliveryText(host: RowHost, o: Output): string {
  const { t } = host.ctx;
  const d = o.delivery!;
  if (d.kind === 'conflict') {
    const files = d.conflict?.files?.join(', ');
    const target = d.conflict?.target ?? d.target ?? '';
    return files ? t('deliveryConflict', { target, files }) : t('deliveryConflictNoFiles', { target });
  }
  if (d.kind === 'check_failed') {
    const target = d.checkFailure?.target ?? d.target ?? '';
    const command = d.checkFailure?.command ?? '';
    return t('deliveryCheckFailed', { target, command });
  }
  if (d.fallback && !d.fallback.landedTo) return t('onFallback', { branch: d.fallback.branch });
  const to = d.fallback?.landedTo ?? d.to;
  if (d.kind === 'text') return t('textOutput');
  return to ? t('landed', { to: `${d.target ?? ''} ${short(to)}`.trim() }) : d.kind;
}

function outputBlock(host: RowHost, iteration: string, row: TaskRow, o: Output, current: boolean): unknown {
  const { ui, t } = host.ctx;
  const g = o.manifest.git;
  const bits: string[] = [t('rev', { n: o.rev })];
  if (g) {
    bits.push(`${short(g.base)}..${short(g.head)}`, t('commits', { n: g.commits }), t('files', { n: g.filesTotal }));
  } else bits.push(t('textOutput'));
  bits.push(o.manifest.reply.chars ? t('replyChars', { n: o.manifest.reply.chars }) : t('noReply'));
  if (o.manifest.inspected) bits.push(t('inspected'));
  const slot = host.state.slots.get(slotKey(iteration, row.id));
  return ui.html`<div class=${`itp-out${current ? ' is-current' : ''}`}>
    <div class="itp-out-head">${bits.join(' · ')}</div>
    ${(o.manifest.gaps ?? []).length ? ui.html`<div class="itp-facts is-warn">${(o.manifest.gaps ?? []).map((x) => word(t, 'gap', x)).join(' · ')}</div>` : ui.nothing}
    ${g?.files?.length ? ui.html`<div class="itp-files">${g.files.join('  ')}${g.filesTotal > g.files.length ? ' …' : ''}</div>` : ui.nothing}
    ${o.review ? ui.html`<div class="itp-basis"><b>${verdictLabel(o.review, t)}</b>${o.review.basis ? ui.html` <span>${o.review.basis}</span>` : ui.nothing}</div>` : ui.nothing}
    ${o.acceptance ? acceptanceLine(host, o) : ui.nothing}
    ${o.delivery ? ui.html`<div class="itp-facts">${deliveryText(host, o)}</div>` : ui.nothing}
    ${current && o.manifest.reply.chars
      ? slot?.body !== undefined
        ? ui.html`<div class="itp-sub">${t('agentSays')}</div><pre class="itp-pre">${slot.body}</pre>`
        : ui.html`<button type="button" class="itp-link" @click=${() => void readBody(host, iteration, row)}>${t('readReply')}</button>${slot?.bodyError ? ui.html`<div class="itp-err">${slot.bodyError}</div>` : ui.nothing}`
      : ui.nothing}
  </div>`;
}

function renderDetail(host: RowHost, iteration: string, row: TaskRow, actions: readonly string[], cardShown: boolean): unknown {
  const { ui, t } = host.ctx;
  const slot = host.state.slots.get(slotKey(iteration, row.id));
  const d = slot?.data;
  if (!d) {
    return ui.html`<div class="itp-more">${slot?.error ? ui.renderNotice({ tone: 'warn', message: slot.error }) : ui.html`<div class="itp-muted">${t('loading')}</div>`}${cardShown ? ui.nothing : renderDraft(host, iteration, row)}</div>`;
  }
  const byId = host.byId(iteration);
  const wait = blockers(row, byId);
  return ui.html`<div class="itp-more">
    <section><h4>${t('requirement')}</h4><div class="itp-pre-wrap">${d.spec.body || d.spec.title}</div>
      ${d.spec.source && d.spec.source.kind !== 'human' ? ui.html`<div class="itp-muted">${t('source', { who: who(d.spec.source, false, t) })}</div>` : ui.nothing}</section>
    ${d.spec.criteria ? ui.html`<section><h4>${t('criteria')}</h4><div class="itp-pre-wrap">${d.spec.criteria}</div></section>` : ui.nothing}
    ${renderExecDetail(host, d)}
    ${(row.needs ?? []).length
      ? ui.html`<section><h4>${t('needsList')}</h4><div>${(row.needs ?? []).map((id) => {
          const dep = byId.get(id);
          const suffix = dep?.phase === 'cancelled' ? ` (${t('phase.cancelled')})` : '';
          return ui.html`<span class=${`itp-need${wait.includes(id) ? ' is-open' : ''}`}>${id} ${dep?.title ?? ''}${suffix}</span>`;
        })}</div></section>`
      : ui.nothing}
    ${d.runs.length
      ? ui.html`<section><h4>${t('runs')}</h4>${row.workTopicId ? ui.nothing : ui.html`<div class="itp-muted">${t('noTopic')}</div>`}<ul class="itp-runs">${d.runs.map((r) => runLine(host, r))}</ul></section>`
      : ui.nothing}
    ${d.outputs.length
      ? ui.html`<section><h4>${t('outputs')}</h4>${[...d.outputs].reverse().map((o) => outputBlock(host, iteration, row, o, o.rev === row.outputRev))}</section>`
      : ui.nothing}
    ${cardShown ? ui.nothing : ui.html`${renderButtons(host, iteration, row, actions)}${renderDraft(host, iteration, row)}${renderDiff(host, iteration, row)}`}
  </div>`;
}

/** A decision about the whole iteration, not one task: today, work kept on the fallback branch. */
export function renderIterationDecision(
  ctx: Ctx,
  d: { iteration: string; kind: string; detail?: Said; summary?: string; actions: readonly string[] },
  after: () => void,
): unknown {
  const { ui, t, api } = ctx;
  const retry = async (): Promise<void> => {
    try {
      await api.call('ui.iteration.landing.retry', { iteration: d.iteration, requestId: requestId() });
    } catch (err) {
      ui.showToast(api.has('ui.iteration.landing.retry') ? failure(err, t).message : t('notYet'), { tone: 'err' });
    }
    after();
  };
  return ui.html`<div class="itp-row is-needs"><div class="itp-card">
    <div class="itp-reason">${d.summary ?? word(t, 'wait', d.kind)}</div>
    ${d.detail ? ui.html`<div class="itp-why">${say(t, d.detail)}</div>` : ui.nothing}
    <div class="itp-acts">
      ${d.actions.includes('retry_landing') && api.has('ui.iteration.landing.retry') ? ui.html`<button type="button" class="fh-btn fh-btn--primary" @click=${() => void retry()}>${t('act.retry_landing')}</button>` : ui.nothing}
    </div>
  </div></div>`;
}

function renderExecBadge(host: RowHost, row: TaskRow): unknown {
  const { ui, t } = host.ctx;
  const overridden = (row.overrides?.length ?? 0) > 0;
  const agent = row.agent || (overridden ? row.effectiveAgent : '');
  const model = overridden && row.overrides?.includes('model') ? row.effectiveModel : '';
  const label = [agent, model].filter(Boolean).join(' / ');
  if (!label && !overridden) return ui.nothing;
  const text = label || t('overrideTag');
  return ui.html`<span class=${`itp-agent${overridden ? ' is-override' : ''}`} title=${overridden ? t('overrideTag') : ''}>${text}</span>`;
}

function renderExecDetail(host: RowHost, d: TaskDetail): unknown {
  const { ui, t } = host.ctx;
  const agent = d.effectiveAgent ?? d.spec.agent;
  const model = d.effectiveModel ?? d.spec.model;
  const method = d.effectiveMethod ?? d.spec.method;
  if (!agent && !model && !method) return ui.nothing;
  const tag = (custom: boolean): string => (custom ? t('overrideTag') : t('defaultTag'));
  return ui.html`<section><h4>${t('execConfig')}</h4><div class="itp-exec-list">
    ${agent ? ui.html`<div class="itp-exec-item"><span class="itp-exec-k">${t('execAgent')}</span><code>${agent}</code><span class="itp-exec-badge">(${tag(!!d.spec.agent)})</span></div>` : ui.nothing}
    ${model ? ui.html`<div class="itp-exec-item"><span class="itp-exec-k">${t('execModel')}</span><code>${model}</code><span class="itp-exec-badge">(${tag(!!d.spec.model)})</span></div>` : ui.nothing}
    ${method ? ui.html`<div class="itp-exec-item"><span class="itp-exec-k">${t('execMethod')}</span><span class="itp-pre-wrap">${method}</span><span class="itp-exec-badge">(${tag(!!d.spec.method)})</span></div>` : ui.nothing}
  </div></section>`;
}

function renderEditDraft(host: RowHost, iteration: string, row: TaskRow, draft: Draft, busy: boolean): unknown {
  const { ui, t } = host.ctx;
  const moved = draft.revision !== row.revision;
  const canEditPriority = !isFinished(row);
  const canEditNeeds = row.phase === 'work' && !isActiveRun(row);
  const workers = host.iterationSummary?.(iteration)?.workers ?? [];
  const workerIds = workers.map((w) => w.agent);
  const options = draft.agent && !workerIds.includes(draft.agent) ? [...workerIds, draft.agent] : workerIds;
  const submit = (): void => {
    const payload: Record<string, unknown> = {
      body: draft.body ?? '',
      criteria: draft.criteria ?? '',
      agent: draft.agent ?? '',
      model: draft.model ?? '',
      method: draft.method ?? '',
      expectedRevision: draft.revision,
    };
    if (canEditPriority && draft.priority !== undefined && draft.priority.trim() !== '') {
      const p = Number.parseInt(draft.priority.trim(), 10);
      if (!Number.isNaN(p)) payload.priority = p;
    }
    if (canEditNeeds && draft.needs !== undefined) {
      payload.needs = draft.needs
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    void act(host, iteration, row, 'edit', payload);
  };
  return ui.html`<div class="itp-draft">
    <textarea class="fh-input itp-text" rows="4" data-field="body" placeholder=${t('editBody')} .value=${draft.body ?? ''}
      @input=${(ev: Event) => {
        draft.body = (ev.target as HTMLTextAreaElement).value;
      }}></textarea>
    <textarea class="fh-input itp-text" rows="3" data-field="criteria" placeholder=${t('editCriteria')} .value=${draft.criteria ?? ''}
      @input=${(ev: Event) => {
        draft.criteria = (ev.target as HTMLTextAreaElement).value;
      }}></textarea>
    <div class="itp-override-row">
      <select class="fh-input" data-field="agent" aria-label=${t('editAgent')} .value=${draft.agent ?? ''}
        @change=${(ev: Event) => {
          draft.agent = (ev.target as HTMLSelectElement).value;
        }}>
        <option value="">${t('useDefault')}${workers[0] ? ` (${workers[0].agent})` : ''}</option>
        ${options.map((a) => ui.html`<option value=${a} ?selected=${draft.agent === a}>${a}</option>`)}
      </select>
      <input type="text" class="fh-input" data-field="model" placeholder=${t('editModel')} .value=${draft.model ?? ''}
        @input=${(ev: Event) => {
          draft.model = (ev.target as HTMLInputElement).value;
        }}>
    </div>
    <textarea class="fh-input itp-text" rows="2" data-field="method" placeholder=${t('editMethod')} .value=${draft.method ?? ''}
      @input=${(ev: Event) => {
        draft.method = (ev.target as HTMLTextAreaElement).value;
      }}></textarea>
    ${canEditNeeds
      ? ui.html`<input type="text" class="fh-input" data-field="needs" placeholder=${t('editNeeds')} .value=${draft.needs ?? ''}
          @input=${(ev: Event) => {
            draft.needs = (ev.target as HTMLInputElement).value;
          }}>`
      : ui.nothing}
    ${canEditPriority
      ? ui.html`<input type="number" class="fh-input" data-field="priority" min="-1000" max="1000" placeholder=${t('editPriority')} .value=${draft.priority ?? '0'}
          @input=${(ev: Event) => {
            draft.priority = (ev.target as HTMLInputElement).value;
          }}>`
      : ui.nothing}
    ${moved
      ? ui.renderNotice({
          tone: 'warn',
          message: t('draftKept'),
          actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => {
            draft.revision = row.revision;
            host.redraw(iteration, row.id);
          }}>${t('rebindTask')}</button>`,
        })
      : ui.nothing}
    <div class="itp-acts">
      <button type="button" class="fh-btn fh-btn--primary" ?disabled=${busy} @click=${submit}>${t('save')}</button>
      <button type="button" class="fh-btn fh-btn--ghost" @click=${() => {
        host.state.drafts.delete(row.id);
        host.redraw(iteration, row.id);
      }}>${t('cancel')}</button>
    </div>
  </div>`;
}
