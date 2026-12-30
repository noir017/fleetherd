import type { UiMenuController, UiTabsController } from 'fleetherd-webview-sdk';
import { createDetailStore } from '../core/detail-store.js';
import { withLocale } from '../core/i18n.js';
import { heldTag } from '../core/landing-hold.js';
import { cancelConfirmation, limitText, openEndDialog, openPauseDialog, resumeIteration } from '../core/lifecycle.js';
import { listTabs, registerPage } from '../core/registry.js';
import type { PageContext, PageHandle, TabContext, TabHandle } from '../core/types.js';
import { iconNode, statusDot, statusKey } from '../core/view.js';

/** Tabs that were pages of their own: an old link still lands where that is now. */
const MOVED: Readonly<Record<string, string>> = {
  board: 'tasks',
  outcomes: 'tasks',
  dag: 'plan',
  history: 'records',
  usage: 'records',
  memory: 'settings',
  grants: 'settings',
};

export function tabOf(raw: string | undefined): string {
  const tabs = listTabs();
  const id = raw ? (MOVED[raw] ?? raw) : '';
  return tabs.find((tb) => tb.id === id)?.id ?? tabs[0]?.id ?? '';
}

registerPage({
  id: 'detail',
  order: 20,
  mount(ctx: PageContext): PageHandle {
    let cur = ctx;
    let iterationId = ctx.route.iterationId ?? '';
    let activeTab = tabOf(ctx.route.tab);
    let tabParams = ctx.route.params;
    let tabHandle: TabHandle | null = null;
    let mountedTab = '';
    let tabs: UiTabsController | null = null;
    let menu: UiMenuController | null = null;
    let store = createDetailStore(ctx.sdk, iterationId, (r, s) => cur.recordCursor(r, s));

    const root = document.createElement('div');
    root.className = 'iter-page iter-detail';
    const head = document.createElement('header');
    head.className = 'iter-head';
    const notices = document.createElement('div');
    notices.className = 'iter-notices';
    const bar = document.createElement('div');
    bar.className = 'iter-tabbar';
    const tabsSlot = document.createElement('div');
    tabsSlot.className = 'iter-tabbar-tabs';
    const toolbar = document.createElement('div');
    toolbar.className = 'iter-tabbar-tools';
    bar.append(tabsSlot, toolbar);
    const body = document.createElement('div');
    body.className = 'iter-tabbody';
    root.append(head, notices, bar, body);
    ctx.container.replaceChildren(root);

    const reload = (): void => void store.reload();

    const openMenu = (anchor: HTMLElement): void => {
      const { t } = cur;
      const board = store.get().board;
      if (!board) return;
      menu ??= cur.ui.createMenu({ align: 'end' });
      const header = board.iteration;
      menu.open(anchor, [
        ...(board.lifecycle.canTerminate
          ? [{ id: 'end', label: t('it.end'), danger: true, onSelect: () => openEndDialog(cur, header, 'terminate', board.mainTopicId, reload) }]
          : []),
        { id: 'delete', label: t('it.delete'), danger: true, onSelect: () => openEndDialog(cur, header, 'delete', board.mainTopicId, reload) },
        { kind: 'separator' as const },
        { id: 'refresh', label: t('it.refresh'), onSelect: reload },
        { id: 'copy', label: t('it.copyId', { id: header.id }), onSelect: () => void navigator.clipboard?.writeText(header.id) },
      ]);
    };

    const drawHead = (): void => {
      const { ui, t } = cur;
      const { board, error } = store.get();
      const it = board?.iteration;
      const life = board?.lifecycle;
      const now = Date.now();
      ui.render(
        ui.html`<div class="iter-head-row">
            <div class="iter-head-name">
              ${cur.openPage
                ? ui.nothing
                : ui.html`<button type="button" class="fh-btn fh-btn--ghost fh-btn--icon" data-act="back" aria-label=${t('it.back')} title=${t('it.back')}
                    @click=${() => cur.navigate({ page: 'list' })}>${iconNode(ui, 'chevronLeft')}</button>`}
              ${it ? ui.renderStatusDot(statusDot(it.status)) : ui.nothing}
              <h1 class="iter-title">${it?.title ?? iterationId}</h1>
              ${it ? ui.renderTag({ label: t(statusKey(it.status)), tone: it.status === 'running' ? 'accent' : 'neutral' }) : ui.nothing}
              ${it?.landingHold ? ui.renderTag({ label: heldTag(it.landingHold, t), tone: 'warn' }) : ui.nothing}
            </div>
            <div class="iter-head-acts">
              ${board?.mainTopicId
                ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" data-act="main-topic" @click=${() => cur.sdk.openTopic(board.mainTopicId!)}>
                    ${iconNode(ui, 'chat')}${t('it.mainTopic')}</button>`
                : ui.nothing}
              ${it && life?.canResume
                ? ui.html`<button type="button" class="fh-btn fh-btn--primary" data-act="resume" @click=${() => void resumeIteration(cur, it.id, reload)}>${t('it.resume')}</button>`
                : it && (life?.canPauseScheduling || life?.canPauseImmediate)
                  ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" data-act="pause" @click=${() => openPauseDialog(cur, it, reload)}>${t('it.pause')}</button>`
                  : ui.nothing}
              ${board
                ? ui.html`<button type="button" class="fh-btn fh-btn--ghost fh-btn--icon" aria-label=${t('it.more')} title=${t('it.more')}
                    @click=${(e: MouseEvent) => openMenu(e.currentTarget as HTMLElement)}>${iconNode(ui, 'more')}</button>`
                : ui.nothing}
            </div>
          </div>
          ${it?.direction ? ui.html`<p class="iter-direction" title=${it.direction}>${it.direction}</p>` : ui.nothing}`,
        head,
      );
      ui.render(
        ui.html`${error && !board
            ? ui.renderNotice({
                tone: 'err',
                message: t('it.loadError', { message: error }),
                actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${reload}>${t('it.retryLoad')}</button>`,
              })
            : ui.nothing}
          ${(board?.limits ?? []).filter((n) => !(n.kind === 'waiting_for_grant' && store.get().todos.some((d) => d.kind === 'grant_reauth'))).map((n) => {
            const said = limitText(n, now, t);
            return said ? ui.renderNotice({ tone: said.tone, message: said.text }) : ui.nothing;
          })}
          ${(life?.pendingConfirmations ?? []).map((conf) =>
            ui.renderNotice({
              tone: 'info',
              message: t(conf.action === 'delete' ? 'it.pendingDelete' : 'it.pendingEnd'),
              actions: ui.html`${board?.mainTopicId
                ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => cur.sdk.openTopic(board.mainTopicId!)}>${t('it.openCard')}</button>`
                : ui.nothing}
                <button type="button" class="fh-btn fh-btn--ghost" @click=${() => void cancelConfirmation(cur, conf, reload)}>${t('it.cancelRequest')}</button>`,
            }),
          )}`,
        notices,
      );
    };

    const tabItems = () => {
      const header = store.get().board?.iteration;
      return listTabs().map((tb) => ({
        id: tb.id,
        label: cur.t(tb.labelKey),
        ...(tb.badge && header ? { badge: tb.badge(header) } : {}),
      }));
    };

    const drawTabs = (): void => {
      if (!tabs) {
        tabs = cur.ui.createTabs({
          items: tabItems(),
          activeId: activeTab,
          ariaLabel: cur.t('it.tabsAria'),
          onSelect: (id) => switchTab(id),
        });
        tabsSlot.replaceChildren(tabs.el);
      } else {
        tabs.update({ items: tabItems(), activeId: activeTab });
      }
    };

    const tabCtx = (): TabContext | null => {
      const board = store.get().board;
      if (!board) return null;
      return {
        ...cur,
        get locale() {
          return cur.locale;
        },
        container: body,
        route: { page: 'detail', iterationId, tab: activeTab, ...(tabParams ? { params: tabParams } : {}) },
        iterationId,
        header: board.iteration,
        store,
        toolbar,
        openTab: (id, params) => switchTab(id, params),
      };
    };

    const mountTab = async (): Promise<void> => {
      const tc = tabCtx();
      if (!tc) return;
      if (mountedTab === activeTab) {
        await tabHandle?.update?.(tc);
        return;
      }
      tabHandle?.dispose();
      tabHandle = null;
      toolbar.replaceChildren();
      body.replaceChildren();
      const id = activeTab;
      mountedTab = id;
      const def = listTabs().find((tb) => tb.id === id);
      const handle = def ? await def.mount(tc) : null;
      if (mountedTab !== id) handle?.dispose();
      else tabHandle = handle;
    };

    function switchTab(id: string, params?: Readonly<Record<string, string>>): void {
      const next = tabOf(id);
      tabParams = params;
      if (next === activeTab && !params) return;
      activeTab = next;
      if (params) mountedTab = '';
      drawTabs();
      cur.navigate({ page: 'detail', iterationId, tab: next, ...(params ? { params } : {}) });
    }

    const draw = (): void => {
      drawHead();
      const { board, loading } = store.get();
      if (!board) {
        if (loading) body.replaceChildren(Object.assign(document.createElement('div'), { className: 'iter-loading', textContent: cur.t('it.loading') }));
        return;
      }
      drawTabs();
      if (mountedTab !== activeTab) void mountTab();
    };

    let unsubStore = store.subscribe(draw);
    const unsubPush = ctx.onPush(() => store.scheduleReload());
    draw();
    void store.reload();

    const switchIteration = (id: string): void => {
      unsubStore();
      store.dispose();
      tabHandle?.dispose();
      tabHandle = null;
      mountedTab = '';
      iterationId = id;
      store = createDetailStore(cur.sdk, id, (r, s) => cur.recordCursor(r, s));
      unsubStore = store.subscribe(draw);
      draw();
      void store.reload();
    };

    return {
      update(next) {
        cur = next;
        const nextId = next.route.iterationId ?? '';
        activeTab = tabOf(next.route.tab ?? activeTab);
        tabParams = next.route.params ?? tabParams;
        if (nextId !== iterationId) {
          switchIteration(nextId);
          return;
        }
        draw();
      },
      onLocaleChange(locale) {
        cur = withLocale(cur, locale);
        draw();
        tabHandle?.onLocaleChange?.(locale);
      },
      dispose() {
        unsubStore();
        unsubPush();
        store.dispose();
        tabHandle?.dispose();
        tabs?.dispose();
        menu?.dispose();
      },
    };
  },
});
