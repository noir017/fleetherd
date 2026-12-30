import { failure, type Decision, type TaskRow } from './api.js';
import { renderRow, RowState, type RowHost } from './card.js';
import { div, ic, Keyed, place, type Ctx } from './dom.js';
import { extend, word } from './i18n.js';
import { memo } from './memo.js';
import { needsCount, needsPerson } from './model.js';

extend({
  zh: { 'd.title': '等我定', 'd.none': '没有等你定的事', 'd.noneHint': '有任务要你收下、退回或处理例外时会列在这里。', 'd.open': '打开迭代' },
  en: { 'd.title': 'Needs you', 'd.none': 'Nothing needs you', 'd.noneHint': 'Tasks to accept, send back or sort out show up here.', 'd.open': 'Open iteration' },
});

/** Ticks, drafts and open rows here outlive the view, like the task list's. */
const state = new RowState();
let kept: Decision[] | undefined;
/** A plugin without `ui.decisions.list` is read board by board, at most this many. */
const FALLBACK_BOARDS = 8;

export function mount(ctx: Ctx, host: HTMLElement): { refresh(): Promise<void>; pushed(ids: readonly string[]): void } {
  const { ui, t, api } = ctx;
  let error = '';
  let items: Decision[] = kept ?? [];
  const head = div('itp-dec-head');
  const notice = div('itp-noticebar');
  const list = div('itp-dec-list');
  const blocks = new Keyed(() => div('itp-dec-block'));
  const cells = new Keyed(() => div('itp-row-slot'));
  host.replaceChildren(head, notice, list);
  ctx.client.setTitle(t('d.title'));

  const rowsOf = (iteration: string): Map<string, TaskRow> =>
    new Map([...(memo.boards.get(iteration)?.tasks ?? []), ...items.filter((d) => d.iteration === iteration && d.row).map((d) => d.row!)].map((r) => [r.id, r]));

  const rowHost: RowHost = {
    ctx,
    state,
    redraw: (iteration, task) => {
      const d = items.find((x) => x.iteration === iteration && x.row?.id === task);
      if (d) drawCell(d);
    },
    changed: () => void refresh(),
    reload: () => void refresh(),
    byId: rowsOf,
  };

  function drawCell(d: Decision): HTMLElement {
    const el = cells.get(d.id);
    ui.render(
      d.row
        ? renderRow(rowHost, d.iteration, d.row, { selectable: false, card: true })
        : ui.html`<div class="itp-row is-needs"><div class="itp-card"><div class="itp-reason">${word(t, 'wait', d.kind)}</div>
            ${d.detail ? ui.html`<div class="itp-facts">${d.detail}</div>` : ui.nothing}
            <div class="itp-acts"><button type="button" class="fh-btn fh-btn--secondary" @click=${() => ctx.openIteration(d.iteration, d.iterationTitle ?? d.iteration)}>${t('d.open')}</button></div></div></div>`,
      el,
    );
    return el;
  }

  function draw(): void {
    ui.render(ui.html`<h2 class="itp-dec-title">${ic(ui, 'hand')}<span>${t('d.title')}</span>${items.length ? ui.html`<span class="itp-count is-attn">${items.length}</span>` : ui.nothing}</h2>`, head);
    ui.render(
      error
        ? ui.renderNotice({ tone: 'warn', message: t('refreshFailed', { msg: error }), actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => void refresh()}>${t('retry')}</button>` })
        : !kept
          ? ui.html`<div class="itp-muted itp-pad">${t('loading')}</div>`
          : items.length === 0
            ? ui.renderEmptyState({ icon: 'check', title: t('d.none'), description: t('d.noneHint') })
            : ui.nothing,
      notice,
    );
    const order: string[] = [];
    const by = new Map<string, Decision[]>();
    for (const d of items) {
      if (!by.has(d.iteration)) {
        by.set(d.iteration, []);
        order.push(d.iteration);
      }
      by.get(d.iteration)!.push(d);
    }
    blocks.keep(order);
    cells.keep(items.map((d) => d.id));
    place(
      list,
      order.map((iid) => {
        const el = blocks.get(iid);
        const group = by.get(iid)!;
        const title = group[0]?.iterationTitle ?? iid;
        if (!el.firstElementChild) el.append(div('itp-dec-it'), div('itp-group-list'));
        ui.render(ui.html`<button type="button" class="itp-dec-it-btn" @click=${() => ctx.openIteration(iid, title)}>${title}</button><span class="itp-count is-attn">${group.length}</span>`, el.firstElementChild as HTMLElement);
        place(el.lastElementChild!, group.map(drawCell));
        return el;
      }),
    );
  }

  async function fallback(): Promise<Decision[]> {
    const { iterations } = await api.list();
    memo.list = iterations;
    const busy = iterations.filter((s) => needsCount(s) > 0).slice(0, FALLBACK_BOARDS);
    const boards = await Promise.all(busy.map((s) => api.board(s.id)));
    return boards.flatMap((b) => {
      memo.boards.set(b.iteration.id, b);
      return b.tasks.filter(needsPerson).map((row) => ({ id: `${b.iteration.id}/${row.id}`, iteration: b.iteration.id, iterationTitle: b.iteration.title, kind: row.waitReason ?? 'plan', row }));
    });
  }

  async function refresh(): Promise<void> {
    try {
      const res = await api.decisions();
      items = res ? res.items : await fallback();
      kept = items;
      error = '';
    } catch (err) {
      error = failure(err).message;
    }
    draw();
  }

  draw();
  void refresh();
  return { refresh, pushed: () => void refresh() };
}
