import { addDisposableListener } from '../../../base/dom.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { pageFetch } from '../../../services/api.js';
import { hasCountdown, modelChips, renderBareStatus, statusSegments, stElapsed } from './format.js';
import { renderPlanCard, planSummary } from './plan-card.js';
import { createGoalBanner, type GoalBanner } from './goal.js';
import { createIterateCost, type IterateCost } from './iterate-cost.js';
import { createIterateStrip, type IterateStrip, type IterateStripActions, type IterateStripDeps } from './iterate-strip.js';
import { createModelPopController, EFFORT_OPT_ID, PERM_OPT_ID, type ModelPopElements } from './model-pop.js';
import { createPendingQueueController } from './pending-queue.js';
import { createAskBarController, type AskBarController, type AskBarDeps } from './ask-bar.js';
import type {
  AgentStatus,
  LocalPendingItem,
  OptionPeekResponse,
  StatusIcons,
  StatusOption,
  StatusPermissions,
  WebPendingAsk,
  WebPendingItem,
} from './types.js';

export * from './types.js';
export * from './format.js';
export * from './ask-bar.js';
export * from './pending-queue.js';
export * from './model-pop.js';
export * from './plan-card.js';
export * from './goal.js';

export const STATUS_TICK_MS = 30000;
/** The live segment's clock (`Bash (8s)`): only its text is rewritten, never the strip. */
export const LIVE_TICK_MS = 1000;
export const PEEK_DEBOUNCE_MS = 400;
const SCROLLERS = ['.st-who', '.st-info'] as const;
/** Prefixes a new topic's key in the strip's state; no topic id starts with it. */
const DRAFT_KEY_PREFIX = 'draft:';

export interface TopicStatusDeps {
  readonly statusEl: HTMLElement | null;
  /** Where the model and effort switches go instead of the strip: the composer's box. */
  readonly modelEl?: HTMLElement | null;
  /** The plan card above the status line (AgentStatus.plan); absent = no plan shown. */
  readonly planEl?: HTMLElement | null;
  /** The goal banner above the strip (status/goal.ts); absent where the layout has none. */
  readonly goalEl?: HTMLElement | null;
  /** The strip of an iteration's topics (status/iterate-strip.ts); absent where the page has none. */
  readonly iterate?: Pick<IterateStripDeps, 'el' | 'input' | 'hereOf' | 'outcomeOf'> & {
    readonly actions: IterateStripActions;
    /** The hint that going on in the main topic costs more (status/iterate-cost.ts). */
    readonly costEl: HTMLElement | null;
    readonly clear: (id: string) => void;
  };
  readonly pendingQueueEl: HTMLElement | null;
  /** Jump bar above the composer for off-screen / unloaded unanswered ask cards. */
  readonly askBar?: AskBarDeps;
  readonly modelPopEls: ModelPopElements;
  readonly doc?: Document;
  readonly getTopic: () => string;
  /** The agent picked in a new topic the server has not opened yet; undefined anywhere else. */
  readonly draftAgent?: () => string | undefined;
  /** Open that new topic on the server; true once the editor shows it. A switch needs the topic. */
  readonly openDraft?: () => Promise<boolean>;
  readonly isSynced: () => boolean;
  readonly hasLauncher: () => boolean;
  readonly hasMessages: () => boolean;
  readonly narrow: () => boolean;
  readonly getIcons: () => StatusIcons;
  readonly inl: (s: string) => string;
  readonly setNote: (msg: string) => void;
  readonly onRetireLocalNonce: (nonce: string) => void;
  readonly onRecallContent: (content: string) => void;
  readonly now?: () => number;
  readonly fetchFn?: typeof fetch;
  readonly postFn?: (path: string, body: unknown, tries?: number, limit?: number) => Promise<Response>;
}

export interface TopicStatusController extends Disposable {
  attach(): void;
  setStatus(s: AgentStatus | null | undefined): void;
  paintStatus(): void;
  armStatusTick(): void;
  schedulePeek(): void;
  peekOptions(): void;
  onMessageArrived(): void;
  onAgentChosen(agentId?: string): void;
  /** The new topic shown before it was opened now has this id: what was read for it stays. */
  carryDraft(topicId: string): void;
  clearAgentChoice(fallbackAgent?: string): void;
  openModelPop(): void;
  openOptPop(id: string): void;
  closeModelPop(): void;
  setPending(items: readonly WebPendingItem[] | null | undefined): void;
  paintPending(): void;
  setAsks(items: readonly WebPendingAsk[] | null | undefined, resetCursor?: boolean): void;
  refreshAskBar(): void;
  /** The topic rows changed: draw the iteration's strip as they say. */
  syncIterate(): void;
  addLocalPending(item: LocalPendingItem): void;
  hasLocalPending(nonce: string): boolean;
  removeLocalPending(nonce: string): boolean;
  onLocaleChange(): void;
}

interface PeekState {
  topic: string | null;
  agent: string;
  model: string;
  effort: string | null;
  options: StatusOption[];
  permissions: StatusPermissions | null;
  loading: boolean;
  error: string;
  seq: number;
  timer: ReturnType<typeof setTimeout> | null;
}

class TopicStatusControllerImpl implements TopicStatusController {
  private readonly doc: Document;
  private readonly nowFn: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly listeners = new DisposableStore();
  private readonly pop: ReturnType<typeof createModelPopController>;
  private readonly pendingQueue: ReturnType<typeof createPendingQueueController>;
  private readonly askBar: AskBarController | undefined;
  private readonly goal: GoalBanner;
  private readonly iterate: IterateStrip | undefined;
  private readonly cost: IterateCost | undefined;

  private agentStatus: AgentStatus | null = null;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private liveTimer: ReturnType<typeof setInterval> | null = null;
  private statusHtml = '';
  private modelHtml = '';
  private planHtml = '';
  /** The topic whose plan card is open; another topic's opens folded. */
  private planOpenTopic: string | null = null;
  private chosenTopic: string | null = null;
  private readonly opk: PeekState = {
    topic: null,
    agent: '',
    model: '',
    effort: null,
    options: [],
    permissions: null,
    loading: false,
    error: '',
    seq: 0,
    timer: null,
  };

  constructor(private readonly deps: TopicStatusDeps) {
    this.doc = deps.doc ?? document;
    this.nowFn = deps.now ?? (() => Date.now());
    this.fetchFn = deps.fetchFn ?? pageFetch;
    this.pop = createModelPopController({
      els: deps.modelPopEls,
      doc: this.doc,
      getTopic: deps.getTopic,
      getIcons: deps.getIcons,
      narrow: deps.narrow,
      inl: deps.inl,
      resolveOptName: (id) => this.resolveOptName(id),
      onVisibilityChange: () => this.paintStatus(),
      onListLoaded: (t) => {
        if (t === deps.getTopic() && !this.agentStatus) this.peekOptions();
      },
      onModelChosen: (t, model) => {
        if (t !== deps.getTopic()) return;
        if (this.agentStatus) this.agentStatus = { ...this.agentStatus, model };
        // The effort levels belong to the model; a live status gets them from the daemon's next push.
        else this.peekOptions();
      },
      onOptionChosen: (t) => {
        if (t === deps.getTopic()) this.peekOptions();
      },
      onPermChosen: (t, level) => {
        if (t !== deps.getTopic()) return;
        if (this.agentStatus?.permissions) {
          this.agentStatus = { ...this.agentStatus, permissions: { ...this.agentStatus.permissions, level: level as StatusPermissions['level'], unset: false } };
        }
        if (this.opk.topic === t && this.opk.permissions) {
          this.opk.permissions = { ...this.opk.permissions, level: level as StatusPermissions['level'], unset: false };
        }
        this.paintStatus();
      },
      onEffortKnown: (t, level) => this.noteEffort(t, level),
      setNote: deps.setNote,
      fetchFn: deps.fetchFn,
      postFn: deps.postFn,
    });
    this.goal = createGoalBanner({
      el: deps.goalEl ?? null,
      doc: this.doc,
      now: this.nowFn,
      icon: () => deps.getIcons().goal ?? '',
    });
    this.iterate = deps.iterate
      ? createIterateStrip({ ...deps.iterate, doc: this.doc, now: this.nowFn, getTopic: deps.getTopic })
      : undefined;
    this.cost = deps.iterate
      ? createIterateCost({ el: deps.iterate.costEl, now: this.nowFn, getTopic: deps.getTopic, hereOf: deps.iterate.hereOf, status: () => this.agentStatus, clear: deps.iterate.clear })
      : undefined;
    this.pendingQueue = createPendingQueueController({
      pendingQueueEl: deps.pendingQueueEl,
      getTopic: deps.getTopic,
      getIcons: deps.getIcons,
      onRetireLocalNonce: deps.onRetireLocalNonce,
      onRecallContent: deps.onRecallContent,
      postFn: deps.postFn,
    });
    this.askBar = deps.askBar ? createAskBarController(deps.askBar) : undefined;
  }

  private opkFor(t: string): readonly StatusOption[] {
    return this.opk.topic === t ? this.opk.options : [];
  }

  /** What the strip is about: the topic, or — in a new topic not opened yet — the agent picked there. */
  private statusKey(): string {
    const t = this.deps.getTopic();
    if (t) return t;
    const agent = this.deps.draftAgent?.();
    return agent ? `${DRAFT_KEY_PREFIX}${agent}` : '';
  }

  private noteEffort(t: string, level: string | null): void {
    if (t !== this.deps.getTopic()) return;
    if (this.agentStatus) {
      const { effort: _old, ...rest } = this.agentStatus;
      this.agentStatus = level ? { ...rest, effort: level } : rest;
    }
    if (this.opk.topic === t) this.opk.effort = level;
    this.paintStatus();
  }

  private resolveOptName(id: string): string {
    if (id === PERM_OPT_ID) return tr('status.permLabel');
    if (id === EFFORT_OPT_ID) return tr('status.effortLabel');
    const list = (this.agentStatus && this.agentStatus.options) || this.opkFor(this.statusKey());
    for (const item of list) {
      if (item.id === id) return item.name;
    }
    return tr('modelPop.settingFallback');
  }

  armStatusTick(): void {
    const visible = this.doc.visibilityState !== 'hidden';
    const want = hasCountdown(this.agentStatus) && visible;
    if (want && !this.statusTimer) {
      this.statusTimer = setInterval(() => this.paintStatus(), STATUS_TICK_MS);
    } else if (!want && this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    const live = Boolean(this.agentStatus?.live) && visible;
    if (live && !this.liveTimer) {
      this.liveTimer = setInterval(() => this.tickLive(), LIVE_TICK_MS);
    } else if (!live && this.liveTimer) {
      clearInterval(this.liveTimer);
      this.liveTimer = null;
    }
  }

  /** Rewrite the live clocks in place: a whole repaint every second would take focus off a switch. */
  private tickLive(): void {
    const now = this.nowFn();
    this.deps.statusEl?.querySelectorAll<HTMLElement>('.st-live-t[data-since]').forEach((el) => {
      const since = Number(el.getAttribute('data-since'));
      if (Number.isFinite(since)) el.textContent = stElapsed(now - since);
    });
  }

  private paintPlan(): void {
    const el = this.deps.planEl;
    if (!el) return;
    const t = this.deps.getTopic();
    const plan = this.agentStatus?.plan;
    const open = Boolean(t) && this.planOpenTopic === t;
    const html = plan?.length ? renderPlanCard(plan, open) : '';
    el.hidden = !html;
    el.classList.toggle('open', Boolean(html) && open);
    el.classList.toggle('done', Boolean(plan?.length) && !planSummary(plan ?? []).current);
    if (html === this.planHtml) return;
    this.planHtml = html;
    el.innerHTML = html;
  }

  private togglePlan(): void {
    const t = this.deps.getTopic();
    const head = this.deps.planEl?.querySelector('.plan-h');
    const focused = Boolean(head) && this.doc.activeElement === head;
    this.planOpenTopic = this.planOpenTopic === t ? null : t;
    this.paintPlan();
    if (focused) this.deps.planEl?.querySelector<HTMLElement>('.plan-h')?.focus();
  }

  peekOptions(): void {
    const t = this.statusKey();
    if (!t || this.agentStatus) return;
    const topic = this.deps.getTopic();
    const query = topic ? `t=${encodeURIComponent(topic)}` : `agent=${encodeURIComponent(this.deps.draftAgent?.() ?? '')}`;
    const n = ++this.opk.seq;
    // Claim the topic immediately so repaints while the request is in flight do not re-trigger peek.
    if (this.opk.topic !== t) {
      this.opk.topic = t;
      this.opk.agent = '';
      this.opk.model = '';
      this.opk.effort = null;
      this.opk.options = [];
      this.opk.permissions = null;
    }
    this.opk.loading = true;
    this.opk.error = '';
    this.paintStatus();
    this.fetchFn(`api/options?peek=1&${query}`, { credentials: 'same-origin' })
      .then(async (r): Promise<{ ok: true; j: OptionPeekResponse } | { ok: false; status: number }> => {
        if (!r.ok) return { ok: false, status: r.status };
        return { ok: true, j: (await r.json()) as OptionPeekResponse };
      })
      .then(
        (res) => {
          if (n !== this.opk.seq || t !== this.opk.topic) return;
          this.opk.loading = false;
          if (!res.ok) {
            this.opk.error = `HTTP ${res.status}`;
            this.paintStatus();
            return;
          }
          const j = res.j;
          if (j) {
            this.opk.agent = j.agent || this.opk.agent;
            this.opk.model = j.model || '';
            this.opk.effort = j.effort || null;
            this.opk.options = j.options ? [...j.options] : [];
            this.opk.permissions = j.permissions ?? null;
            this.opk.error = j.probeError || '';
          }
          this.paintStatus();
        },
        () => {
          if (n !== this.opk.seq || t !== this.opk.topic) return;
          this.opk.loading = false;
          this.opk.error = tr('status.probeReachErr');
          this.paintStatus();
        },
      );
  }

  schedulePeek(): void {
    if (this.opk.timer) clearTimeout(this.opk.timer);
    this.opk.timer = setTimeout(() => {
      this.opk.timer = null;
      this.peekOptions();
    }, PEEK_DEBOUNCE_MS);
  }

  /** The strip with no live status: once an agent is picked, or for a topic that has messages. */
  private showsBare(t: string): boolean {
    if (!t) return false;
    // A new topic not opened yet has no sync to wait for: it is empty, and the agent was just picked.
    if (!this.deps.isSynced() && this.deps.getTopic()) return false;
    return this.chosenTopic === t || (!this.deps.hasLauncher() && this.deps.hasMessages());
  }

  private renderStatusHtml(t: string, openModel: boolean, openOptId: string | null): string {
    const s = this.agentStatus;
    const opkSame = this.opk.topic === t;
    if (s) {
      return statusSegments(s, this.nowFn(), Boolean(this.deps.statusEl?.classList.contains('open')), {
        fallbackOptions: this.opkFor(t),
        fallbackPermissions: opkSame ? this.opk.permissions : null,
        openModel,
        openOptId,
        modelElsewhere: Boolean(this.deps.modelEl),
      });
    }
    if (!this.showsBare(t)) return '';
    if (this.opk.topic !== t) this.schedulePeek();
    return renderBareStatus({
      agent: opkSame ? this.opk.agent : '',
      model: (opkSame && this.opk.model) || tr('status.model'),
      effort: opkSame ? this.opk.effort : null,
      options: this.opkFor(t),
      permissions: opkSame ? this.opk.permissions : null,
      openModel,
      openOptId,
      loading: opkSame ? this.opk.loading : false,
      probeError: opkSame ? this.opk.error : '',
      modelElsewhere: Boolean(this.deps.modelEl),
    });
  }

  private paintModel(t: string, openModel: boolean, openOptId: string | null): void {
    const el = this.deps.modelEl;
    if (!el) return;
    const s = this.agentStatus;
    const peeked = this.opk.topic === t;
    const html = s
      ? modelChips(s.model, s.effort, openModel, openOptId)
      : this.showsBare(t)
        ? modelChips(peeked ? this.opk.model : '', peeked ? this.opk.effort : null, openModel, openOptId)
        : '';
    if (html === this.modelHtml) return;
    this.modelHtml = html;
    el.innerHTML = html;
    el.hidden = !html;
  }

  paintStatus(): void {
    this.cost?.sync();
    const statusEl = this.deps.statusEl;
    if (!statusEl) return;
    const t = this.statusKey();
    // Ask the live launcher element rather than the sync snapshot so the switch appears immediately
    // after picking an agent in a new topic, before the first reply reports a status.
    const openModel = this.pop.isOpen() && !this.pop.currentOpt();
    const openOptId = this.pop.currentOpt();
    const html = this.renderStatusHtml(t, openModel, openOptId);
    this.paintModel(t, openModel, openOptId);
    if (html === this.statusHtml) return;
    this.statusHtml = html;
    // On a phone both lines scroll sideways (composer.css); a repaint — a switch's list opening,
    // the countdown ticking — must not throw the reader back to the start of either.
    const scrolled = SCROLLERS.map((sel) => statusEl.querySelector<HTMLElement>(sel)?.scrollLeft ?? 0);
    statusEl.innerHTML = html;
    SCROLLERS.forEach((sel, i) => {
      const el = scrolled[i] ? statusEl.querySelector<HTMLElement>(sel) : null;
      if (el) el.scrollLeft = scrolled[i] ?? 0;
    });
    statusEl.hidden = !html;
  }

  setStatus(s: AgentStatus | null | undefined): void {
    this.agentStatus = s || null;
    this.paintStatus();
    this.paintPlan();
    this.armStatusTick();
    this.goal.set(this.agentStatus?.goal);
  }

  onMessageArrived(): void {
    if (!this.agentStatus) {
      this.paintStatus();
      this.schedulePeek();
    }
  }

  onAgentChosen(agentId?: string): void {
    const t = this.statusKey();
    if (!t) return;
    this.chosenTopic = t;
    this.pop.close();
    this.opk.topic = t;
    this.opk.agent = agentId || '';
    this.opk.model = '';
    this.opk.effort = null;
    this.opk.options = [];
    this.opk.permissions = null;
    this.opk.loading = Boolean(agentId);
    this.opk.error = '';
    if (this.opk.timer) {
      clearTimeout(this.opk.timer);
      this.opk.timer = null;
    }
    this.paintStatus();
  }

  carryDraft(topicId: string): void {
    if (!this.opk.topic?.startsWith(DRAFT_KEY_PREFIX)) return;
    if (this.chosenTopic === this.opk.topic) this.chosenTopic = topicId;
    this.opk.topic = topicId;
    this.paintStatus();
  }

  clearAgentChoice(fallbackAgent?: string): void {
    const t = this.statusKey();
    if (!t) return;
    if (!fallbackAgent) this.chosenTopic = null;
    if (this.opk.topic === t) {
      this.opk.agent = fallbackAgent || '';
      this.opk.loading = false;
      this.opk.error = '';
    }
    this.paintStatus();
  }

  openModelPop(): void {
    this.pop.openModel();
  }

  openOptPop(id: string): void {
    this.pop.openOption(id);
  }

  closeModelPop(): void {
    this.pop.close();
  }

  setPending(items: readonly WebPendingItem[] | null | undefined): void {
    this.pendingQueue.setPending(items);
  }

  paintPending(): void {
    this.pendingQueue.paint();
  }

  setAsks(items: readonly WebPendingAsk[] | null | undefined, resetCursor?: boolean): void {
    this.askBar?.setItems(items, resetCursor);
  }

  refreshAskBar(): void {
    this.askBar?.refresh();
  }

  syncIterate(): void {
    this.iterate?.sync();
    this.cost?.sync();
  }

  addLocalPending(item: LocalPendingItem): void {
    this.pendingQueue.addLocal(item);
  }

  hasLocalPending(nonce: string): boolean {
    return this.pendingQueue.hasLocal(nonce);
  }

  removeLocalPending(nonce: string): boolean {
    return this.pendingQueue.removeLocal(nonce);
  }

  onLocaleChange(): void {
    this.statusHtml = '';
    this.modelHtml = '';
    this.planHtml = '';
    this.paintStatus();
    this.paintPlan();
    this.goal.repaint();
    this.iterate?.repaint();
    this.cost?.repaint();
    this.askBar?.repaint();
    this.pop.refreshI18n();
  }

  private togglePermPop(): void {
    const sameTopic = this.opk.topic === this.statusKey();
    const perms = this.agentStatus?.permissions ?? (sameTopic ? this.opk.permissions : null);
    const agent = this.agentStatus?.agent || (sameTopic ? this.opk.agent : '');
    if (!perms || !agent) return;
    if (this.pop.isOpen() && this.pop.currentOpt() === PERM_OPT_ID) this.pop.close();
    else this.pop.openPermissions(agent, perms);
  }

  private toggleEffortPop(): void {
    if (this.pop.isOpen() && this.pop.currentOpt() === EFFORT_OPT_ID) this.pop.close();
    else this.pop.openEffort();
  }

  private toggleOptPop(ob: HTMLButtonElement): void {
    if (ob.disabled) return;
    const oid = ob.getAttribute('data-opt');
    if (!oid) return;
    if (this.pop.isOpen() && this.pop.currentOpt() === oid) this.pop.close();
    else this.pop.openOption(oid);
  }

  private handleStatusClick(target: Element): void {
    if (target.closest('.st-probe-err')) {
      this.peekOptions();
      return;
    }
    // Every switch acts on the topic's own agent session: a new topic is opened for it first.
    if (!this.deps.getTopic() && this.deps.openDraft && target.closest('.st-perm, .st-eff, .st-opt, .st-model')) {
      void this.deps.openDraft().then((ok) => {
        if (ok) this.handleStatusClick(target);
      });
      return;
    }
    if (target.closest('.st-perm')) {
      this.togglePermPop();
      return;
    }
    if (target.closest('.st-eff')) {
      this.toggleEffortPop();
      return;
    }
    const ob = target.closest<HTMLButtonElement>('.st-opt');
    if (ob) {
      this.toggleOptPop(ob);
      return;
    }
    if (target.closest('.st-model')) {
      if (this.pop.isOpen() && !this.pop.currentOpt()) this.pop.close();
      else this.pop.openModel();
      return;
    }
    this.deps.statusEl?.classList.toggle('open');
    this.paintStatus();
  }

  attach(): void {
    const statusEl = this.deps.statusEl;
    this.listeners.add(this.pendingQueue.attach());
    if (this.askBar) this.listeners.add(this.askBar.attach());
    this.listeners.add(this.pop.attach());
    const modelEl = this.deps.modelEl;
    if (modelEl) {
      this.listeners.add(
        addDisposableListener(modelEl, 'click', (e) => {
          if (e.target instanceof Element && e.target.closest('.st-model')) this.handleStatusClick(e.target);
        }),
      );
    }
    if (statusEl) {
      this.listeners.add(
        addDisposableListener(statusEl, 'click', (e) => {
          if (e.target instanceof Element) this.handleStatusClick(e.target);
        }),
      );
    }
    const planEl = this.deps.planEl;
    if (planEl) {
      this.listeners.add(
        addDisposableListener(planEl, 'click', (e) => {
          if (e.target instanceof Element && e.target.closest('.plan-h')) this.togglePlan();
        }),
      );
    }
    this.listeners.add(
      addDisposableListener(this.doc, 'visibilitychange', () => {
        if (this.doc.visibilityState !== 'hidden') this.paintStatus();
        this.armStatusTick();
        this.goal.repaint();
        this.iterate?.sync();
        this.askBar?.refresh();
      }),
    );
  }

  dispose(): void {
    this.listeners.dispose();
    this.goal.dispose();
    this.iterate?.dispose();
    this.cost?.dispose();
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    if (this.liveTimer) {
      clearInterval(this.liveTimer);
      this.liveTimer = null;
    }
    if (this.opk.timer) {
      clearTimeout(this.opk.timer);
      this.opk.timer = null;
    }
  }
}

export function createTopicStatusController(deps: TopicStatusDeps): TopicStatusController {
  return new TopicStatusControllerImpl(deps);
}
