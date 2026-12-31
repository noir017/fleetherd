import type { UiMenuEntry } from 'fleetherd-webview-sdk';
import { failure, type Board, type Changed, type Summary } from './api.js';
import { control, pauseMenu } from './control.js';
import { div, ic, type Ctx } from './dom.js';
import { isCoded, say } from './i18n.js';
import { fetchBoard, fetchCreateMetaOptional, fetchHistoryFirst, fetchMemoryDefault, fetchSettings, fetchUsage, memo } from './memo.js';
import { clock, isLimitCompleted, needsCount, short } from './model.js';
import { mount as mountPlan } from './plan.js';
import { mount as mountRecords } from './records.js';
import { mount as mountSettings } from './settings.js';
import { TasksTab } from './tasks.js';

export const TABS = ['tasks', 'plan', 'records', 'settings'] as const;
export type Tab = (typeof TABS)[number];
const asTab = (v: string): Tab => (TABS.includes(v as Tab) ? (v as Tab) : 'tasks');

/** A tab other than the task list, loaded the first time it is opened. */
export interface TabPart {
  update(board: Board): void;
  shown?(): void;
}
export interface TabEnv {
  readonly ctx: Ctx;
  readonly iteration: string;
  board(): Board | undefined;
  reload(): void;
  applied(res: Changed | undefined): void;
}

const MOUNTERS: Record<Exclude<Tab, 'tasks'>, (env: TabEnv, host: HTMLElement) => TabPart> = {
  plan: mountPlan,
  records: mountRecords,
  settings: mountSettings,
};

function stateTone(s: Summary): 'accent' | 'neutral' | 'ok' | 'warn' | 'err' {
  if (isLimitCompleted(s)) return 'warn';
  if ((s.state === 'running' || s.state === 'draining') && s.limits?.blockedBy) return 'warn';
  if (s.state === 'running' || s.state === 'creating' || s.state === 'draining') return 'accent';
  if (s.state === 'completed') return 'ok';
  if (s.state === 'terminated') return 'err';
  if (s.state === 'paused') return 'warn';
  return 'neutral';
}

/** One iteration: its head, the four tabs, and the task list under the first. */
export class IterationPage {
  private board: Board | undefined;
  private tab: Tab;
  private error = '';
  private loading: Promise<void> | undefined;
  private again = false;
  private againFull = false;
  private warmed = false;
  private readonly head = div('itp-headbox');
  private readonly tabs = div('itp-tabs');
  private readonly notice = div('itp-noticebar');
  private readonly bodies = new Map<Tab, HTMLElement>();
  private readonly parts = new Map<Tab, TabPart>();
  private readonly tasks: TasksTab;

  constructor(
    private readonly ctx: Ctx,
    host: HTMLElement,
    readonly id: string,
    tab: Tab,
  ) {
    this.tab = tab;
    const body = div('itp-body');
    for (const t of TABS) {
      const el = div(`itp-tab is-${t}`);
      el.hidden = true;
      this.bodies.set(t, el);
      body.append(el);
    }
    host.replaceChildren(this.head, this.tabs, this.notice, body);
    this.tasks = new TasksTab({ ctx, iteration: id, reload: () => void this.refresh(), applied: (res) => this.applied(res) }, this.bodies.get('tasks')!);
    this.parts.set('tasks', this.tasks);
    const kept = memo.boards.get(id);
    if (kept) this.apply(kept);
    this.show(tab);
  }

  setTab(tab: Tab): void {
    if (tab !== this.tab) this.show(tab);
  }

  private env(): TabEnv {
    return { ctx: this.ctx, iteration: this.id, board: () => this.board, reload: () => void this.refresh(), applied: (res) => this.applied(res) };
  }

  private show(tab: Tab): void {
    this.tab = tab;
    for (const [t, el] of this.bodies) el.hidden = t !== tab;
    this.drawTabs();
    const part = this.parts.get(tab);
    if (part) {
      part.shown?.();
      return;
    }
    if (tab === 'tasks') return;
    const host = this.bodies.get(tab)!;
    const p = MOUNTERS[tab](this.env(), host);
    this.parts.set(tab, p);
    if (this.board) p.update(this.board);
  }

  pushed(ids: readonly string[], seq?: number): void {
    if (ids.length && !ids.includes(this.id)) return;
    if (seq !== undefined && this.board && seq <= this.board.seq) return;
    void this.refresh();
  }

  /** Read the board again; a call that comes while one is under way is folded into one more read after it. */
  refresh(opts?: { full?: boolean; onMount?: boolean }): Promise<void> {
    if (opts?.onMount && this.board && Date.now() - (memo.boardAt.get(this.id) ?? 0) < 1000) return Promise.resolve();
    if (this.loading) {
      this.again = true;
      if (opts?.full) this.againFull = true;
      return this.loading;
    }
    let nextFull = !!opts?.full;
    this.loading = (async () => {
      do {
        this.again = false;
        const full = nextFull || this.againFull;
        nextFull = false;
        this.againFull = false;
        try {
          const b = await fetchBoard(this.ctx.api, this.id, { full });
          this.error = '';
          if (b !== this.board) this.apply(b);
        } catch (err) {
          this.error = failure(err, this.ctx.t).message;
          this.drawNotice();
        }
      } while (this.again);
      this.loading = undefined;
    })();
    return this.loading;
  }

  private warmTabs(seq: number): void {
    if (this.warmed) return;
    this.warmed = true;
    const { api } = this.ctx;
    setTimeout(() => {
      void fetchSettings(api, this.id, seq).catch(() => undefined);
      void fetchCreateMetaOptional(api).catch(() => undefined);
      void fetchHistoryFirst(api, this.id, seq).catch(() => undefined);
      void fetchUsage(api, this.id, seq).catch(() => undefined);
      void fetchMemoryDefault(api, this.id, seq).catch(() => undefined);
    }, 120);
  }

  applied(res: Changed | undefined): void {
    if (this.board && res?.tasks?.length) {
      const fresh = new Map(res.tasks.map((r) => [r.id, r]));
      this.apply({ ...this.board, ...(res.iteration ? { iteration: res.iteration } : {}), tasks: this.board.tasks.map((r) => fresh.get(r.id) ?? r) });
    }
    void this.refresh();
  }

  private apply(b: Board): void {
    this.board = b;
    memo.boards.set(this.id, b);
    this.ctx.client.setTitle(b.iteration.title || b.iteration.id);
    this.drawHead();
    this.drawTabs();
    this.drawNotice();
    for (const p of this.parts.values()) p.update(b);
    this.warmTabs(b.seq);
  }

  private drawNotice(): void {
    const { ui, t } = this.ctx;
    ui.render(
      this.error
        ? ui.renderNotice({ tone: 'warn', message: t('refreshFailed', { msg: this.error }), actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => void this.refresh()}>${t('retry')}</button>` })
        : !this.board
          ? ui.html`<div class="itp-muted itp-pad">${t('loading')}</div>`
          : ui.nothing,
      this.notice,
    );
  }

  private drawTabs(): void {
    const { ui, t } = this.ctx;
    const n = this.board ? needsCount(this.board.iteration) : 0;
    ui.render(
      ui.renderTabs({
        items: TABS.map((id) => ({ id, label: t(`tab.${id}`), ...(id === 'tasks' && n > 0 ? { badge: n } : {}) })),
        activeId: this.tab,
        ariaLabel: this.board?.iteration.title ?? t('iterations'),
        onSelect: (id) => this.show(asTab(id)),
      }),
      this.tabs,
    );
  }

  private async control(action: string): Promise<void> {
    const s = this.board?.iteration;
    if (!s) return;
    const res = await control(this.ctx, s, action);
    if (res) this.applied(res);
  }

  private drawHead(): void {
    const { ui, t, locale } = this.ctx;
    const s = this.board?.iteration;
    if (!s) return;
    const acts = s.actions ?? [];
    const menu: UiMenuEntry[] = [];
    if (acts.includes('terminate')) menu.push({ id: 'terminate', label: t('terminate'), icon: ui.icon('stop'), danger: true });
    const openMenu = (ev: MouseEvent): void => {
      const m = ui.createMenu({ align: 'end', onClose: () => m.dispose() });
      m.open(ev.currentTarget as HTMLElement, menu, (id) => void this.control(id));
    };
    const pauseEntries = pauseMenu(ui, t, s);
    const openPauseMenu = (ev: MouseEvent): void => {
      const m = ui.createMenu({ align: 'end', onClose: () => m.dispose() });
      m.open(ev.currentTarget as HTMLElement, pauseEntries, (id) => void this.control(id));
    };
    const place = `${s.host && s.host !== 'local' ? `${s.host}:` : ''}${s.root}`;
    const mgrWait = isCoded(s.reason) && (s.reason.code === 'manager_quota' || s.reason.code === 'manager_quota_reserve' || s.reason.code === 'manager_agents_unavailable');
    const resumeTs = s.waitUntil || s.limits?.resumeAt || 0;
    const wait = resumeTs ? ` · ${t('until', { time: clock(resumeTs, locale) })}` : mgrWait || s.limits?.blockedBy === 'quota_reserve' ? ` · ${t('untilUnknown')}` : '';
    const limParts: string[] = [];
    if (s.limits?.active) {
      const u = s.limits;
      if (u.unknownTurns && u.todayTokens === 0) {
        limParts.push(t('limit.todayUnknownOnly', { unknown: u.unknownTurns }));
      } else if (u.unknownTurns) {
        limParts.push(t('limit.todayUsedUnknown', { used: u.todayTokens.toLocaleString(locale), unknown: u.unknownTurns }));
      } else {
        limParts.push(t('limit.todayUsed', { used: u.todayTokens.toLocaleString(locale) }));
      }
      if (u.quotaStatus === 'unknown') {
        limParts.push(t('limit.quotaUnknown'));
      } else if (u.quotaStatus === 'below_reserve') {
        const blockedAgents = (u.quotaAgents ?? []).filter((a) => a.status === 'below_reserve').map((a) => a.agent);
        if (blockedAgents.length) limParts.push(t('limit.quotaBlocked', { agents: blockedAgents.join(', ') }));
      }
    }
    ui.render(
      ui.html`<header class="itp-head">
        <div class="itp-head-main">
          <div class="itp-head-title"><h2>${s.title || s.id}</h2>${ui.renderTag({ label: t(isLimitCompleted(s) ? 'state.limit_reached' : `state.${s.state}`) + wait, tone: stateTone(s) })}</div>
          <div class="itp-head-sub" title=${place}>
            <span>${place}</span>${s.targetBranch ? ui.html`<span>${ic(ui, 'git')}${s.targetBranch}</span>` : ui.nothing}
            ${s.tag ? ui.html`<span title=${s.baselineOid ?? ''}>${ic(ui, 'tag')}${s.tag}${s.baselineOid ? ` @ ${short(s.baselineOid)}` : ''}</span>` : ui.nothing}
          </div>
          ${s.reason ? ui.html`<div class="itp-head-reason">${say(t, s.reason)}</div>` : ui.nothing}
          ${limParts.length ? ui.html`<div class="itp-head-limits">${limParts.join(' · ')}</div>` : ui.nothing}
        </div>
        <div class="itp-head-acts">
          ${s.mainTopicId ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => this.ctx.client.openTopic(s.mainTopicId!)}>${ic(ui, 'chat')}<span>${t('mainTopic')}</span></button>` : ui.nothing}
          ${acts.includes('pause')
            ? pauseEntries.length > 1
              ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" aria-haspopup="menu" @click=${openPauseMenu}>${ic(ui, 'pause')}<span>${t('pause')}</span></button>`
              : ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => void this.control('pause')}>${ic(ui, 'pause')}<span>${t('pause')}</span></button>`
            : acts.includes('resume')
              ? ui.html`<button type="button" class="fh-btn fh-btn--primary" @click=${() => void this.control('resume')}>${ic(ui, 'play')}<span>${t('resume')}</span></button>`
              : ui.nothing}
          ${menu.length ? ui.html`<button type="button" class="itp-icbtn" title=${t('more')} aria-label=${t('more')} aria-haspopup="menu" @click=${openMenu}>${ic(ui, 'more')}</button>` : ui.nothing}
        </div>
      </header>`,
      this.head,
    );
  }
}
