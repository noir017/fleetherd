import type { UiTemplate } from 'fleetherd-webview-sdk';
import { askReopenHint } from '../core/ask-text.js';
import { matchesTaskFilter, type BoardFilterMode, type BoardTaskCard } from '../core/board-state.js';
import type { PendingDecisionItem } from '../core/d2c-state.js';
import { withLocale } from '../core/i18n.js';
import { renderKeyed } from '../core/keyed.js';
import { registerTab } from '../core/registry.js';
import { agentOf, rowState, sectionOf, stageFacts, titleTarget, type Section } from '../core/task-facts.js';
import { errorText, renderTodo, todoActions } from '../core/todo.js';
import type { TabContext, TabHandle } from '../core/types.js';
import { iconNode } from '../core/view.js';
import { waitReasonText } from '../core/wait-reason.js';

const SECTIONS: readonly Section[] = ['needs', 'doing', 'queue', 'done'];
const TASK_TODO_KINDS = new Set(['permission', 'held_session', 'plan_review']);

/** What the person has on this page that the plugin knows nothing of; it outlives every redraw. */
export interface TaskListState {
  query: string;
  filter: BoardFilterMode;
  doneOpen: boolean;
  readonly expanded: Set<string>;
  readonly checked: Set<string>;
  /** Reasons being written, by task, with the status the task had when writing began. */
  readonly drafts: Map<string, { text: string; status: string }>;
  readonly busy: Set<string>;
}

export function newTaskListState(): TaskListState {
  return { query: '', filter: 'all', doneOpen: false, expanded: new Set(), checked: new Set(), drafts: new Map(), busy: new Set() };
}

type More = typeof import('./tasks/more.js');
let more: Promise<More> | null = null;
const loadMore = (): Promise<More> => (more ??= import('./tasks/more.js'));

registerTab({
  id: 'tasks',
  order: 10,
  labelKey: 'it.tab.tasks',
  badge: (header) => (header.waitingHumanCount > 0 ? header.waitingHumanCount : undefined),
  mount(ctx: TabContext): TabHandle {
    let cur = ctx;
    const st = newTaskListState();
    const focus = ctx.route.params?.taskId;
    if (focus) st.expanded.add(focus);
    let moreMod: More | null = null;

    const root = document.createElement('div');
    root.className = 'iter-tasks';
    const empty = document.createElement('div');
    const hosts = new Map<Section, { el: HTMLElement; head: HTMLElement; body: HTMLElement }>();
    for (const s of SECTIONS) {
      const el = document.createElement('section');
      el.className = 'iter-sect';
      el.dataset.section = s;
      const head = document.createElement('div');
      head.className = 'iter-sect-head';
      const body = document.createElement('div');
      body.className = 'iter-sect-body';
      el.append(head, body);
      hosts.set(s, { el, head, body });
      root.append(el);
    }
    root.prepend(empty);
    ctx.container.replaceChildren(root);

    const reload = (): void => void cur.store.reload();
    const act = async (id: string, fn: () => Promise<unknown>, ok: string): Promise<boolean> => {
      if (st.busy.has(id)) return false;
      st.busy.add(id);
      draw();
      try {
        await fn();
        cur.ui.showToast(ok, { tone: 'ok' });
        return true;
      } catch (err) {
        cur.ui.showToast(errorText(err), { tone: 'err' });
        return false;
      } finally {
        st.busy.delete(id);
        reload();
      }
    };

    const call = (method: string, params: Record<string, unknown>) => cur.sdk.call(method, { iterationId: cur.iterationId, ...params });

    const openTitle = (card: BoardTaskCard): void => {
      const target = titleTarget(card);
      if ('topicId' in target) {
        cur.sdk.openTopic(target.topicId);
        return;
      }
      toggle(card.id);
    };

    const toggle = (id: string): void => {
      if (st.expanded.has(id)) st.expanded.delete(id);
      else {
        st.expanded.add(id);
        void loadMore().then((m) => {
          moreMod = m;
          draw();
        });
      }
      draw();
    };

    const sendBack = async (card: BoardTaskCard): Promise<void> => {
      const draft = st.drafts.get(card.id);
      const reason = draft?.text.trim() ?? '';
      if (!reason) {
        cur.ui.showToast(cur.t('it.rejectRequired'), { tone: 'warn' });
        return;
      }
      const ok = await act(card.id, () => call('ui.iteration.task.reject', { taskId: card.id, reason }), cur.t('it.rejected'));
      if (ok) st.drafts.delete(card.id);
      draw();
    };

    const retry = async (card: BoardTaskCard): Promise<void> => {
      const hint = await askReopenHint(cur, card.title);
      if (hint === null) return;
      await act(card.id, () => call('ui.iteration.task.reopen', { taskId: card.id, expectedVersion: card.version, ...(hint ? { reason: hint } : {}) }), cur.t('it.retried'));
    };

    const skip = async (card: BoardTaskCard): Promise<void> => {
      const yes = await cur.ui.openConfirmDialog({ title: cur.t('it.skipTitle'), body: card.title, confirmLabel: cur.t('it.skip'), cancelLabel: cur.t('it.cancel'), danger: true });
      if (yes) await act(card.id, () => call('ui.iteration.task.skip', { taskId: card.id }), cur.t('it.skipped'));
    };

    const acceptChecked = async (cards: readonly BoardTaskCard[]): Promise<void> => {
      const items = cards.filter((c) => st.checked.has(c.id)).map((c) => ({ taskId: c.id }));
      if (!items.length) return;
      try {
        const res = (await call('ui.iteration.outcomes.accept-batch', { items })) as { acceptedCount?: number; failedCount?: number };
        const failed = res.failedCount ?? 0;
        cur.ui.showToast(cur.t(failed ? 'it.batchPartial' : 'it.batchDone', { ok: res.acceptedCount ?? 0, failed }), { tone: failed ? 'warn' : 'ok' });
        st.checked.clear();
      } catch (err) {
        cur.ui.showToast(errorText(err), { tone: 'err' });
      }
      reload();
    };

    const diff = (card: BoardTaskCard): void => void loadMore().then((m) => m.openDiff(cur, card));

    const drawToolbar = (): void => {
      const { ui, t } = cur;
      const terminated = cur.store.get().board?.iteration.status === 'terminated';
      ui.render(
        ui.html`<input type="search" class="fh-input iter-search" placeholder=${t('it.search')} aria-label=${t('it.search')} .value=${st.query}
            @input=${(e: Event) => {
              st.query = (e.target as HTMLInputElement).value;
              draw();
            }} />
          <button type="button" class=${`fh-btn fh-btn--ghost fh-btn--icon${st.filter !== 'all' ? ' is-active' : ''}`} aria-label=${t('it.filter')} title=${t('it.filter')}
            @click=${(e: MouseEvent) => openFilter(e.currentTarget as HTMLElement)}>${iconNode(ui, 'filter')}</button>
          ${terminated
            ? ui.nothing
            : ui.html`<button type="button" class="fh-btn fh-btn--primary" data-testid="add-tasks" @click=${() => void loadMore().then((m) => m.openAddTasks(cur, reload))}>
                ${iconNode(ui, 'plus')}${t('it.addTasks')}</button>`}`,
        cur.toolbar,
      );
    };

    const menu = ctx.ui.createMenu({ align: 'end' });
    const openFilter = (anchor: HTMLElement): void => {
      const pick = (f: BoardFilterMode) => () => {
        st.filter = f;
        draw();
      };
      menu.open(anchor, [
        { id: 'all', label: cur.t('it.filterAll'), checked: st.filter === 'all', onSelect: pick('all') },
        { id: 'recheck', label: cur.t('it.filterRecheck'), checked: st.filter === 'needs_recheck', onSelect: pick('needs_recheck') },
        { id: 'human', label: cur.t('it.filterHuman'), checked: st.filter === 'human_marked', onSelect: pick('human_marked') },
      ]);
    };

    const rejectBox = (card: BoardTaskCard): UiTemplate => {
      const { ui, t } = cur;
      const draft = st.drafts.get(card.id);
      if (!draft) return ui.nothing;
      const moved = draft.status !== card.status;
      return ui.html`<div class="iter-reject">
        <textarea class="fh-input iter-textarea" data-testid="reject-reason" placeholder=${t('it.rejectPlaceholder')} aria-label=${t('it.rejectPlaceholder')}
          .value=${draft.text} @input=${(e: Event) => (draft.text = (e.target as HTMLTextAreaElement).value)}></textarea>
        ${moved ? ui.html`<div class="iter-warn">${t(card.canReject ? 'it.statusMoved' : 'it.statusMovedNoReject', { state: rowState(card, t).text })}</div>` : ui.nothing}
        <div class="iter-acts">
          <button type="button" class="fh-btn fh-btn--danger" ?disabled=${!card.canReject || st.busy.has(card.id)} @click=${() => void sendBack(card)}>${t('it.rejectConfirm')}</button>
          <button type="button" class="fh-btn fh-btn--ghost" @click=${() => (st.drafts.delete(card.id), draw())}>${t('it.cancel')}</button>
        </div>
      </div>`;
    };

    const actions = (card: BoardTaskCard, todos: readonly PendingDecisionItem[]): UiTemplate => {
      const { ui, t } = cur;
      const target = titleTarget(card);
      const busy = st.busy.has(card.id);
      const btn = (label: string, variant: string, onClick: () => void, a = '') =>
        ui.html`<button type="button" class=${`fh-btn fh-btn--${variant}`} data-act=${a} ?disabled=${busy} @click=${onClick}>${label}</button>`;
      return ui.html`<div class="iter-acts">
        ${'topicId' in target ? btn(t('it.runConversation'), 'secondary', () => cur.sdk.openTopic(target.topicId), 'run-topic') : ui.nothing}
        ${card.headCommit || (card.changedFileCount ?? 0) > 0 ? btn(t('it.viewChanges'), 'secondary', () => diff(card), 'diff') : ui.nothing}
        ${card.canAccept ? btn(t('it.accept'), 'primary', () => void act(card.id, () => call('ui.iteration.task.accept', { taskId: card.id }), t('it.accepted')), 'accept') : ui.nothing}
        ${card.canReject && !st.drafts.has(card.id)
          ? btn(t('it.reject'), 'danger', () => (st.drafts.set(card.id, { text: '', status: card.status }), draw()), 'reject')
          : ui.nothing}
        ${card.canReopen ? btn(t('it.retry'), 'secondary', () => void retry(card), 'retry') : ui.nothing}
        ${card.canSkip && card.column !== 'running' ? btn(t('it.skip'), 'ghost', () => void skip(card), 'skip') : ui.nothing}
        ${todos.filter((d) => TASK_TODO_KINDS.has(d.kind)).map((d) => todoActions(cur, d, { after: reload }))}
      </div>`;
    };

    const row = (card: BoardTaskCard, section: Section, todos: readonly PendingDecisionItem[], batch: boolean): UiTemplate => {
      const { ui, t } = cur;
      const state = rowState(card, t);
      const agent = agentOf(card);
      const open = st.expanded.has(card.id);
      const target = titleTarget(card);
      const verifyTopic = card.verifyTopicId;
      const stateText = [agent, state.text].filter(Boolean).join(' · ');
      const facts = section === 'needs' ? stageFacts(card, t) : [];
      const reason = section === 'needs' && card.waitingSummary ? waitReasonText(card.waitingSummary, t) : '';
      return ui.html`<div class=${`iter-task${section === 'needs' ? ' is-needs' : ''}`} data-task=${card.id}>
        <div class="iter-task-line">
          ${batch && card.canAccept
            ? ui.html`<input type="checkbox" class="iter-check" aria-label=${t('it.select', { id: card.id })} .checked=${st.checked.has(card.id)}
                @change=${(e: Event) => ((e.target as HTMLInputElement).checked ? st.checked.add(card.id) : st.checked.delete(card.id), draw())} />`
            : ui.nothing}
          <button type="button" class=${`iter-twist${open ? ' is-open' : ''}`} aria-expanded=${open ? 'true' : 'false'} aria-label=${t('it.details')}
            @click=${() => toggle(card.id)}>${iconNode(ui, 'chevronRight')}</button>
          <span class="iter-task-id">${card.id}</span>
          <button type="button" class="iter-task-title" data-act="title" title=${'topicId' in target ? t('it.titleOpens') : t('it.titleExpands')}
            @click=${() => openTitle(card)}>${card.title}</button>
          ${verifyTopic && (card.status === 'verifying' || card.verificationOutcome)
            ? ui.html`<button type="button" class=${`iter-task-state is-link iter-tone-${state.tone ?? ''}`} data-act="verify-topic" title=${t('it.verifyOpens')}
                @click=${() => cur.sdk.openTopic(verifyTopic)}>${stateText}</button>`
            : ui.html`<span class=${`iter-task-state iter-tone-${state.tone ?? ''}`}>${stateText}</span>`}
        </div>
        ${section === 'needs'
          ? ui.html`<div class="iter-task-body">
              ${reason ? ui.html`<div class="iter-task-reason">${reason}</div>` : ui.nothing}
              ${facts.length ? ui.html`<div class="iter-facts">${facts.map((f) => ui.html`<span class=${`iter-tone-${f.tone ?? ''}`}>${f.text}</span>`)}</div>` : ui.nothing}
              ${card.lastRun?.delivered && card.lastRun.summary ? ui.html`<div class="iter-quote">${card.lastRun.summary}</div>` : ui.nothing}
              ${card.verifySummary ? ui.html`<div class="iter-quote">${t('it.verdict', { text: card.verifySummary })}</div>` : ui.nothing}
              ${todos.filter((d) => d.kind === 'permission' || d.kind === 'held_session').map((d) => ui.html`<div class="iter-task-reason">${renderTodoLine(d)}</div>`)}
              ${actions(card, todos)}
            </div>`
          : ui.nothing}
        ${rejectBox(card)}
        ${open ? (moreMod ? moreMod.renderMore(cur, card, { reload, draw, act, call }) : ui.html`<div class="iter-more iter-dim">${t('it.loading')}</div>`) : ui.nothing}
      </div>`;
    };

    const renderTodoLine = (d: PendingDecisionItem): string => cur.t(d.kind === 'permission' ? 'it.todo.permission' : d.summary === 'taken_over' ? 'it.todo.takenOverShort' : 'it.todo.pausedShort');

    const draw = (): void => {
      const { ui, t } = cur;
      drawToolbar();
      const { board, todos } = cur.store.get();
      if (!board) return;
      const cards = board.columns.flatMap((c) => c.tasks);
      const byTask = new Map<string, PendingDecisionItem[]>();
      const loose: PendingDecisionItem[] = [];
      for (const d of todos) {
        if (d.taskId && d.kind !== 'landing_hold' && cards.some((c) => c.id === d.taskId)) byTask.set(d.taskId, [...(byTask.get(d.taskId) ?? []), d]);
        else loose.push(d);
      }
      const shown = cards.filter((c) => matchesTaskFilter(c, st.query, st.filter));
      const grouped: Record<Section, BoardTaskCard[]> = { needs: [], doing: [], queue: [], done: [] };
      for (const c of shown) grouped[sectionOf(c, new Set(byTask.keys()))].push(c);
      const batch = grouped.needs.filter((c) => c.canAccept).length >= 2;

      if (!cards.length && !loose.length) {
        ui.render(
          ui.renderEmptyState({
            title: t('it.noTasks'),
            description: t('it.noTasksHint'),
            ...(board.iteration.status !== 'terminated' ? { action: { label: t('it.addTasks'), onClick: () => void loadMore().then((m) => m.openAddTasks(cur, reload)) } } : {}),
          }),
          empty,
        );
      } else if (!shown.length && !loose.length) {
        ui.render(ui.html`<p class="iter-dim iter-pad">${t('it.noMatch')}</p>`, empty);
      } else ui.render(ui.nothing, empty);

      for (const s of SECTIONS) {
        const host = hosts.get(s)!;
        const list = grouped[s];
        const extra = s === 'needs' ? loose : [];
        const count = list.length + extra.length;
        host.el.hidden = count === 0;
        const folded = s === 'done' && !st.doneOpen && !st.query;
        const checked = list.filter((c) => st.checked.has(c.id)).length;
        ui.render(
          s === 'done'
            ? ui.html`<button type="button" class=${`iter-sect-toggle${folded ? '' : ' is-open'}`} aria-expanded=${folded ? 'false' : 'true'}
                @click=${() => ((st.doneOpen = !st.doneOpen), draw())}>${iconNode(ui, 'chevronRight')}${t('it.sect.done')} <span class="iter-count">${count}</span></button>`
            : ui.html`<h2 class="iter-sect-title">${t(`it.sect.${s}`)}${s === 'needs' ? ui.html` <span class="iter-count is-warn">${count}</span>` : ui.nothing}</h2>
                ${s === 'needs' && batch
                  ? ui.html`<button type="button" class="fh-btn fh-btn--primary" ?disabled=${checked === 0} @click=${() => void acceptChecked(list)}>${t('it.acceptSelected', { n: checked })}</button>`
                  : ui.nothing}`,
          host.head,
        );
        const rows: { key: string; draw: () => UiTemplate }[] = folded
          ? []
          : [
              ...extra.map((d) => ({ key: `todo:${d.id}`, draw: () => renderTodo(cur, d, { after: reload, openPlan: () => cur.openTab('plan') }) })),
              ...list.map((c) => ({ key: c.id, draw: () => row(c, s, byTask.get(c.id) ?? [], batch) })),
            ];
        renderKeyed(ui, host.body, rows, (r) => r.key, (r) => r.draw());
      }
    };

    const unsub = cur.store.subscribe(draw);
    if (st.expanded.size) void loadMore().then((m) => ((moreMod = m), draw()));
    draw();
    if (focus) requestAnimationFrame(() => root.querySelector(`[data-task="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: 'center' }));

    return {
      update(next) {
        cur = next;
        const f = next.route.params?.taskId;
        if (f && !st.expanded.has(f)) toggle(f);
        draw();
      },
      onLocaleChange(locale) {
        cur = withLocale(cur, locale);
        draw();
      },
      dispose() {
        unsub();
        menu.dispose();
      },
    };
  },
});
