import type { UiTemplate } from 'fleetherd-webview-sdk';
import type { PendingDecisionItem } from './d2c-state.js';
import { withLocale } from './i18n.js';
import { heldTag } from './landing-hold.js';
import { renderKeyed } from './keyed.js';
import { openRoute } from './nav.js';
import { errorText, renderTodo } from './todo.js';
import type { IterationSummary, IterationsListResponse, PageContext, PageHandle } from './types.js';
import { iconNode, statusDot } from './view.js';

interface DecisionsResponse {
  readonly items: readonly PendingDecisionItem[];
}

/** Where the list was, kept across the page being mounted again (back from a detail on a phone). */
const kept = { scrollTop: 0, selected: '', todosOpen: false };

export function rowLine(it: IterationSummary, t: PageContext['t']): string {
  const cur = it.current ?? [];
  if (it.status === 'running' && cur.length) {
    const first = cur[0]!;
    const who = first.agentId ? ` · ${first.agentId}` : '';
    const more = cur.length > 1 ? ` ${t('it.list.more', { n: cur.length - 1 })}` : '';
    return `${first.id} ${first.title}${who}${more}`;
  }
  switch (it.status) {
    case 'running':
      if (it.waitingHumanCount > 0) return t('it.list.waiting', { n: it.waitingHumanCount });
      return it.queuedCount > 0 ? t('it.list.queued', { n: it.queuedCount }) : t('it.list.idle');
    case 'completed':
      return t('it.list.completed', { done: it.doneCount, total: it.totalCount });
    default:
      return t(`it.status.${it.status}`);
  }
}

/**
 * The iterations, one row each: its state, a non-zero count of what waits for the person, and what is being
 * done. To-dos of every iteration are done in place above them. `narrow` is the side panel.
 */
export function mountIterationList(ctx: PageContext, narrow: boolean, todosOpen = false): PageHandle {
  let cur = ctx;
  if (todosOpen) kept.todosOpen = true;
  let items: readonly IterationSummary[] = [];
  let todos: readonly PendingDecisionItem[] = [];
  let loaded = false;
  let error: string | null = null;
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const root = document.createElement('div');
  root.className = `iter-page iter-list${narrow ? ' is-narrow' : ''}`;
  const head = document.createElement('div');
  head.className = 'iter-list-head';
  const todoHost = document.createElement('div');
  todoHost.className = 'iter-list-todos';
  const rowsHost = document.createElement('div');
  rowsHost.className = 'iter-list-rows';
  const todoMsg = document.createElement('div');
  const todoList = document.createElement('div');
  todoHost.append(todoMsg, todoList);
  const rowsMsg = document.createElement('div');
  const rowsList = document.createElement('div');
  rowsHost.append(rowsMsg, rowsList);
  root.append(head, todoHost, rowsHost);
  ctx.container.replaceChildren(root);
  const scroller = (): HTMLElement => (narrow ? root : (root.closest('.iter-page-host') as HTMLElement | null) ?? root);

  const load = async (): Promise<void> => {
    const mine = ++seq;
    try {
      const [list, dec] = await Promise.all([
        cur.sdk.call('ui.iterations.list') as Promise<IterationsListResponse>,
        cur.sdk.call('ui.decisions.list', {}) as Promise<DecisionsResponse>,
      ]);
      if (disposed || mine !== seq) return;
      items = list.iterations;
      todos = dec.items ?? [];
      error = null;
      cur.recordCursor(list.revision, list.latestSeq);
    } catch (err) {
      if (disposed || mine !== seq) return;
      error = errorText(err);
    }
    loaded = true;
    draw();
  };
  const reload = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void load(), 200);
  };

  const open = (route: { page: string; iterationId?: string; tab?: string }): void => {
    if (route.iterationId) kept.selected = route.iterationId;
    kept.scrollTop = scroller().scrollTop;
    openRoute(cur, route);
    draw();
  };

  const row = (it: IterationSummary): UiTemplate => {
    const { ui, t } = cur;
    const selected = kept.selected === it.id;
    const go = () => open({ page: 'detail', iterationId: it.id });
    return ui.html`<div class=${`iter-irow${selected ? ' is-selected' : ''}`} role="button" tabindex="0" data-iteration-id=${it.id}
        @click=${go} @keydown=${(e: KeyboardEvent) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), go())}>
      ${ui.renderStatusDot(statusDot(it.status))}
      <span class="iter-irow-main">
        <span class="iter-irow-title">${it.title}</span>
        <span class="iter-irow-sub">${rowLine(it, t)}</span>
      </span>
      ${it.landingHold ? ui.renderTag({ label: heldTag(it.landingHold, t), tone: 'warn' }) : ui.nothing}
      ${it.waitingHumanCount > 0 ? ui.renderBadge({ count: it.waitingHumanCount, tone: 'warn', title: t('it.list.waiting', { n: it.waitingHumanCount }) }) : ui.nothing}
    </div>`;
  };

  const draw = (): void => {
    const { ui, t } = cur;
    const n = todos.length;
    ui.render(
      ui.html`${narrow ? ui.nothing : ui.html`<h1 class="iter-title">${t('it.list.title')}</h1>`}
        <button type="button" class="fh-btn fh-btn--primary" data-act="new" @click=${() => open({ page: 'create' })}>${iconNode(ui, 'plus')}${t('it.list.new')}</button>
        <button type="button" class=${`fh-btn fh-btn--secondary${kept.todosOpen ? ' is-active' : ''}`} data-act="todos" aria-expanded=${kept.todosOpen ? 'true' : 'false'}
          @click=${() => ((kept.todosOpen = !kept.todosOpen), draw())}>
          ${t('it.list.todos')}${n ? ui.html` ${ui.renderBadge({ count: n, tone: 'warn' })}` : ui.nothing}</button>
        <span class="iter-grow"></span>
        <button type="button" class="fh-btn fh-btn--ghost fh-btn--icon" aria-label=${t('it.refresh')} title=${t('it.refresh')} @click=${() => void load()}>${iconNode(ui, 'refresh')}</button>`,
      head,
    );
    const hooks = (d: PendingDecisionItem) => ({ after: reload, openPlan: () => open({ page: 'detail', iterationId: d.iterationId, tab: 'plan' }) });
    const todoHead = (d: PendingDecisionItem) =>
      ui.html`<button type="button" class="iter-link iter-todo-iter" @click=${() => open({ page: 'detail', iterationId: d.iterationId })}>${d.iterationTitle}</button>`;
    todoHost.hidden = !kept.todosOpen;
    ui.render(kept.todosOpen && n === 0 ? ui.html`<p class="iter-dim iter-pad">${t('it.list.noTodos')}</p>` : ui.nothing, todoMsg);
    renderKeyed(ui, todoList, kept.todosOpen ? todos : [], (d) => d.id, (d) => renderTodo(cur, d, hooks(d), todoHead(d)));
    const msg =
      error && !items.length
        ? ui.renderNotice({ tone: 'err', message: t('it.loadError', { message: error }), actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => void load()}>${t('it.retryLoad')}</button>` })
        : !loaded
          ? ui.html`<div class="iter-loading">${t('it.loading')}</div>`
          : !items.length
            ? ui.renderEmptyState({ title: t('it.list.empty'), description: t('it.list.emptyHint'), action: { label: t('it.list.new'), onClick: () => open({ page: 'create' }) } })
            : ui.nothing;
    ui.render(msg, rowsMsg);
    renderKeyed(ui, rowsList, items, (it) => it.id, row);
  };

  const unsub = ctx.onPush(reload);
  draw();
  void load().then(() => {
    if (kept.scrollTop) scroller().scrollTop = kept.scrollTop;
  });

  return {
    update(next) {
      cur = next;
      if (next.route.iterationId) kept.selected = next.route.iterationId;
      draw();
    },
    onLocaleChange(locale) {
      cur = withLocale(cur, locale);
      draw();
    },
    dispose() {
      disposed = true;
      kept.scrollTop = scroller().scrollTop || kept.scrollTop;
      unsub();
      if (timer) clearTimeout(timer);
    },
  };
}
