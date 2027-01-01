import type { UiListItem, UiStatusTone } from 'fleetherd-webview-sdk';
import { failure, type Summary } from './api.js';
import { control, controlMenu } from './control.js';
import { div, ic, type Ctx } from './dom.js';
import { fetchBoard, fetchCreateMeta, fetchDecisions, memo } from './memo.js';
import { isLimitCompleted, LIST_GROUPS, listGroupOf, needsCount } from './model.js';

function tone(s: Summary): UiStatusTone {
  if (needsCount(s) > 0 || isLimitCompleted(s)) return 'warn';
  if ((s.state === 'running' || s.state === 'draining') && s.limits?.blockedBy) return 'warn';
  if (s.state === 'running' || s.state === 'creating' || s.state === 'draining') return 'live';
  if (s.state === 'terminated') return 'err';
  if (s.state === 'completed') return 'ok';
  return 'idle';
}

/** The list of iterations: the side bar, and the page when it is opened with nothing to show. */
export function mountList(ctx: Ctx, host: HTMLElement): { refresh(): Promise<void>; dispose(): void } {
  const { ui, t, api } = ctx;
  let selected: string | null = null;
  let error = '';
  const root = div('itp-side');
  const top = div('itp-side-top');
  const notice = div('itp-side-notice');
  const list = ui.createList<Summary>({
    groups: [],
    ariaLabel: t('iterations'),
    empty: { icon: ui.icon('iterate'), title: t('none'), description: t('noneHint'), action: { label: t('new'), onClick: () => openCreate() } },
    className: 'itp-side-list',
    framed: true,
    menuIcon: ui.icon('more'),
    onActivate: (item) => open(item),
    onItemMenu: (item, anchor) => {
      const s = item.data;
      if (!s) return;
      const m = ui.createMenu({ align: 'end', onClose: () => m.dispose() });
      m.open(anchor, controlMenu(ui, t, s), (id) => void control(ctx, s, id).then((res) => res && refresh()));
    },
  });
  root.append(top, notice, list.el);
  host.replaceChildren(root);

  function open(item: UiListItem<Summary>): void {
    selected = item.id;
    list.setSelected(selected);
    void fetchBoard(api, item.id).catch(() => undefined);
    ctx.openIteration(item.id, item.label);
  }

  function openCreate(): void {
    void fetchCreateMeta(api).catch(() => undefined);
    ctx.openCreate();
  }

  function openDecisions(): void {
    void fetchDecisions(api).catch(() => undefined);
    ctx.openDecisions();
  }
  function item(s: Summary): UiListItem<Summary> {
    const n = needsCount(s);
    const now = s.current ? ui.html`<span class="itp-side-now">${t('now')} <b>${s.current.task}</b> ${s.current.title}</span>` : ui.nothing;
    return {
      id: s.id,
      label: s.title || s.id,
      leading: ui.renderStatusDot({ status: tone(s), pulsing: s.state === 'running' && s.counts.working > 0 }),
      meta: ui.html`<span class="itp-side-meta">${t(isLimitCompleted(s) ? 'state.limit_reached' : `state.${s.state}`)} · ${t('doneOf', { done: s.counts.done, total: s.counts.total })}</span>${now}`,
      trailing: n > 0 ? ui.renderBadge({ count: n, tone: 'warn', title: t('needsN', { n }) }) : undefined,
      hasMenu: controlMenu(ui, t, s).length > 0,
      menuTitle: t('more'),
      data: s,
    };
  }

  function draw(items: readonly Summary[] | undefined): void {
    const total = (items ?? []).reduce((sum, s) => sum + needsCount(s), 0);
    ui.render(
      ui.html`<button type="button" class="fh-btn fh-btn--primary itp-new" @click=${() => openCreate()}>${ic(ui, 'plus')}<span>${t('new')}</span></button>
        <button type="button" class="fh-btn fh-btn--secondary itp-decide" @click=${() => openDecisions()}>${ic(ui, 'hand')}<span>${t('decide')}</span>${total > 0 ? ui.renderBadge({ count: total, tone: 'warn' }) : ui.nothing}</button>`,
      top,
    );
    ui.render(
      error
        ? ui.renderNotice({ tone: 'warn', message: t('refreshFailed', { msg: error }), actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => void refresh()}>${t('retry')}</button>` })
        : ui.nothing,
      notice,
    );
    if (items) {
      list.setGroups(
        LIST_GROUPS.map((id) => {
          const own = items.filter((s) => listGroupOf(s) === id);
          return { id, label: `${t(`list.${id}`)} ${own.length}`, items: own.map(item) };
        }),
      );
      list.setSelected(selected);
    }
  }

  async function refresh(): Promise<void> {
    try {
      const { iterations } = await api.list();
      memo.list = iterations;
      error = '';
      draw(iterations);
    } catch (err) {
      error = failure(err, t).message;
      draw(memo.list);
    }
  }

  draw(memo.list);
  return { refresh, dispose: () => list.dispose() };
}
