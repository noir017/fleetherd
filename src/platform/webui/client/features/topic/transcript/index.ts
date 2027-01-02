import type { BackgroundTasksView, PluginCard, PluginCardOpenView } from '../../../../../../types.js';
import { addDisposableListener } from '../../../base/dom.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import { unmountWorkdirIndexes, type WorkdirMkdirRequest } from '../../../components/workdirpicker/index.js';
import { t as tr } from '../../../i18n/index.js';
import { type AskFormDrafts, type AskForms, createAskForms } from './ask-form.js';
import { createBannersController, type BannersController } from './banners.js';
import { createSubagentTray, type SubagentTrayController } from './subagent-tray.js';
import { btwAsked, createBtwController, seqOf, type BtwController } from './btw.js';
import { text } from '../../../services/api.js';
import { createCodeBlocksController, type CodeBlocksController } from './code-blocks.js';
import { createDecisionCard, type DecisionCard, type DecisionCardDeps } from './decision-card.js';
import { attachLogEvents, postButton } from './events.js';
import { clock, elapsedText, failedActions, renderMsgMarkup, stuck, type ParsedSubagent } from './markup.js';
import {
  extractMessageMarkdown,
  extractSelectedMessageText,
  formatQuoteReply,
  polishLabel,
  replyActsMarkup,
} from './message-actions.js';
import { createRelayFolds } from './relay-card.js';
import { createScrollManager, type ScrollManager } from './scroll.js';
import type { TurnDiffOutcome } from './turn-diff.js';
import type {
  CodeViewModule,
  HandoffAction,
  LaunchChoice,
  MsgMarkupResult,
  OfflineMachine,
  ToolOpenState,
  TranscriptIcons,
  TranscriptMessage,
  TranscriptTopicLike,
} from './types.js';

export * from './types.js';
export * from './scroll.js';
export * from './code-blocks.js';
export * from './btw.js';
export * from './markup.js';
export * from './banners.js';
export * from './events.js';
export * from './message-actions.js';
export * from './turn-diff.js';

export interface TranscriptDeps {
  readonly log: HTMLElement;
  /** What is typed into the forms of every topic, shared by the page's editors. */
  readonly formDrafts?: AskFormDrafts;
  readonly btwBox: HTMLElement;
  readonly btwQ: HTMLElement;
  readonly btwBody: HTMLElement;
  readonly btwClose: HTMLElement | null;
  readonly machineNoteEl: HTMLElement;
  readonly subagentTrayEl?: HTMLElement | null;
  /** The topic's background tasks, for the bar above the status line (subagent-tray.ts). */
  readonly getTasks?: () => BackgroundTasksView | undefined;
  readonly forkNote: HTMLElement;
  readonly getExtraCodeRoots: () => readonly (HTMLElement | null | undefined)[];
  readonly getData: () => Record<string, TranscriptMessage | undefined>;
  readonly getEls: () => Record<string, HTMLElement | undefined>;
  readonly getTopic: () => string;
  readonly getTopics: () => readonly TranscriptTopicLike[];
  readonly topicById: (id: string) => TranscriptTopicLike | null | undefined;
  readonly getEpoch: () => number;
  readonly isSynced: () => boolean;
  readonly isStale: () => boolean;
  readonly isTranscriptDamaged?: () => boolean;
  readonly isEntering: () => boolean;
  readonly getLaunch: () => LaunchChoice | null;
  readonly keyOf: (m: TranscriptMessage) => string;
  readonly isHistory: (m: TranscriptMessage | undefined) => boolean;
  readonly getIcons: () => TranscriptIcons;
  readonly formatStatusClock: (ms: number) => string;
  readonly codeView: () => Promise<CodeViewModule | null | undefined>;
  readonly copyText: (s: string, cb: (ok: boolean) => void) => void;
  readonly hasOutbox: (nonce: string) => boolean;
  readonly claim: (m: TranscriptMessage) => void;
  readonly adoptLegacy: (m: TranscriptMessage) => boolean;
  readonly showUnsent: (topicId: string) => void;
  readonly cacheSave: () => void;
  readonly getHistoryMessage: (key: string) => TranscriptMessage | undefined;
  readonly repaintHistoryMessage: (key: string) => void;
  readonly paintTopics: () => void;
  readonly paintStatus: () => void;
  readonly switchTopic: (id: string) => void;
  readonly openTopicLink?: (id: string) => void;
  readonly openGone: (id: string) => void;
  readonly isNarrow: () => boolean;
  readonly setSidebar: (open: boolean) => void;
  readonly openShot: (img: HTMLImageElement) => void;
  readonly sendCommand: (cmd: string) => void;
  readonly onLaunchShown?: (agentId: string) => void;
  readonly selectLaunchAgent?: (agentId: string) => void;
  readonly browseLaunchWorkdir?: (dir: string) => void;
  readonly refreshLaunchWorkdir?: (dir: string) => void;
  readonly refreshLaunchAgents?: () => void;
  readonly pickLaunchWorkdir?: (cwd: string) => void;
  readonly createWorkdir?: (req: WorkdirMkdirRequest) => void;
  readonly openReader: (link: HTMLAnchorElement) => void;
  readonly deliverLocal: (nonce: string) => void;
  readonly copyLocal: (nonce: string, btn: HTMLElement) => void;
  readonly discardLocal: (nonce: string) => void;
  readonly quoteToComposer?: (text: string) => void;
  readonly openMessageMenu?: (key: string, anchor: HTMLElement) => void;
  readonly onRewindMessage?: (turn: number, key: string) => void;
  readonly openTurnDiffSideBySide?: (turn: number) => Promise<TurnDiffOutcome | void> | void;
  readonly canOpenSideDiff?: () => boolean;
  readonly onHandoff?: (handoff: HandoffAction, btn: HTMLButtonElement) => void;
  readonly openCardView?: (card: PluginCard, view: PluginCardOpenView) => void;
  readonly onLoadOlder?: () => void;
  readonly onViewportShown?: () => void;
  readonly onJumpToMessage?: (msgId: string) => void;
  /** What the "needs your decision" card asks of the page; without it no card is drawn. */
  readonly decision?: Pick<DecisionCardDeps, 'isAnswering' | 'notNow' | 'othersWaiting' | 'goNext'>;
}

export interface OlderPagingState {
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly error?: boolean;
}

export interface TranscriptController extends Disposable {
  readonly scroll: ScrollManager;
  readonly codeBlocks: CodeBlocksController;
  readonly btw: BtwController;
  readonly banners: BannersController;
  readonly subagents: SubagentTrayController;
  tasksChanged(): void;
  /** The card under a reply that asks for a go-ahead. */
  readonly decision: DecisionCard;
  /** The forms being filled in: told before the log is emptied. */
  readonly forms: AskForms;
  getMessage(key: string): TranscriptMessage | undefined;
  isHistory(m: TranscriptMessage | undefined): boolean;
  paint(key: string, before?: Node | null): void;
  msgMarkup(key: string, m: TranscriptMessage, hist: boolean): MsgMarkupResult;
  toggleAll(key: string): void;
  toggleLine(line: HTMLElement): void;
  /** Shows a run of tools row by row, or folds it back to its line. */
  toggleSteps(key: string): void;
  repaintKey(key: string): void;
  forgetOpenedPrefix(prefix: string): void;
  upsert(m: TranscriptMessage): void;
  drop(key: string): void;
  truncateFrom(fromKey: string): number;
  syncRewindButtons(busy?: boolean): void;
  reconcile(
    list: readonly TranscriptMessage[],
    opts?: { readonly partial?: boolean; readonly dropDisconnected?: boolean; readonly rewindAbove?: boolean },
  ): void;
  prependOlder(list: readonly TranscriptMessage[]): number;
  setOlderState(state: OlderPagingState): void;
  findMessageEl(msgId: string): HTMLElement | null;
  scrollToMessage(msgId: string): HTMLElement | null;
  sinkLocals(): void;
  repaintHistory(): void;
  adopt(list: readonly TranscriptMessage[], current?: boolean): void;
  openTurnChanges(turn: number): void;
  openTurnDiffSideBySide(turn: number, btn?: HTMLButtonElement): Promise<void>;
  postButton(btn: HTMLButtonElement, topicId: string): void;
  resetForTopicSwitch(nextTopicId: string): void;
  transferLocalKey(pk: string, key: string): void;
  retireLocalKey(pk: string): void;
  attachEvents(doc?: Document): Disposable;
  refreshI18n(): void;
  setMachines(list: readonly OfflineMachine[] | null | undefined): void;
  takeMachines(list: readonly OfflineMachine[] | null | undefined): boolean;
  btwAsked(key: string, m: TranscriptMessage | null | undefined): string | null;
}

function getOpenGitWindow(): Window['openGitWindow'] {
  if (typeof window === 'undefined') return undefined;
  return typeof window.openGitWindow === 'function' ? window.openGitWindow : undefined;
}

function areNodesContiguousInParent(parent: Node, nodes: readonly HTMLElement[]): boolean {
  if (nodes.length === 0) return true;
  const first = nodes[0];
  if (!first || first.parentNode !== parent) return false;
  for (let i = 1; i < nodes.length; i++) {
    if (nodes[i - 1]?.nextSibling !== nodes[i]) return false;
  }
  return true;
}

/**
 * Puts `els` after everything else in the log, in their order. The message being typed in stays
 * where it is and the others go around it: a node that moves loses its focus, and an IME its words.
 */
function moveToEnd(log: HTMLElement, els: readonly HTMLElement[], before: Node | null): void {
  const held = els.findIndex((el) => el.contains(log.ownerDocument.activeElement));
  const stays = els[held];
  if (stays) {
    const mine = new Set<Node>(els);
    for (let n = stays.nextSibling; n && n !== before; ) {
      const next: ChildNode | null = n.nextSibling;
      if (!mine.has(n)) log.insertBefore(n, stays);
      n = next;
    }
  }
  els.forEach((el, i) => {
    if (i !== held) log.insertBefore(el, stays && i < held ? stays : before);
  });
}

/** Drawn in the log, and no step of the turn: a subagent's line, a side question and its answer. */
const besideTheTurn = (key: string, m: TranscriptMessage): boolean =>
  m.kind === 'subagent' || m.kind === 'aside' || btwAsked(key, m) !== null;

/** What the agent said, rather than something it posted to be answered. */
const isReply = (m: TranscriptMessage): boolean => !m.own && !m.kind && !m.buttons?.length && !m.ask && !m.pluginCard && !m.workdir;

class TranscriptControllerImpl implements TranscriptController {
  private readonly _deps: TranscriptDeps;
  private _sig: Record<string, string> = {};
  private readonly _opened: Record<string, ToolOpenState> = {};
  private _sideDiffs: Record<string, TurnDiffOutcome> = {};
  private readonly _disposables = new DisposableStore();
  private _olderBar: HTMLElement | null = null;
  private _olderState: OlderPagingState = { hasMore: false, loading: false };
  private _actionsOpenKey: string | null = null;
  /** The tool bubble the running turn is still adding to. */
  private _liveKey: string | null = null;
  private _stepsTimer: ReturnType<typeof setInterval> | null = null;
  private _doc: Document;
  /** The newest reply, once the turn is over: it keeps its copy and quote buttons in view. */
  private _replyKey: string | null = null;
  private readonly _replyActs: HTMLElement;
  private readonly _relays = createRelayFolds();
  readonly scroll: ScrollManager;
  readonly codeBlocks: CodeBlocksController;
  readonly btw: BtwController;
  readonly banners: BannersController;
  readonly subagents: SubagentTrayController;
  readonly decision: DecisionCard;
  readonly forms: AskForms;

  constructor(deps: TranscriptDeps) {
    this._deps = deps;
    this._doc = deps.log.ownerDocument;
    this._replyActs = deps.log.ownerDocument.createElement('span');
    this._replyActs.className = 'reply-acts';
    this.scroll = createScrollManager(deps.log, deps.onLoadOlder, deps.onViewportShown);
    this.codeBlocks = createCodeBlocksController({
      log: deps.log,
      getExtraRoots: () => [deps.btwBody, ...deps.getExtraCodeRoots()],
      getTopic: deps.getTopic,
      getTopics: deps.getTopics,
      codeView: deps.codeView,
      getIcons: deps.getIcons,
      copyText: deps.copyText,
    });
    this.forms = createAskForms({
      log: deps.log,
      drafts: deps.formDrafts ?? new Map(),
      getTopic: deps.getTopic,
      getMessage: (key) => this._msgAt(key),
    });
    this.banners = createBannersController({
      log: deps.log,
      machineNoteEl: deps.machineNoteEl,
      forkNote: deps.forkNote,
      getTopic: deps.getTopic,
      getTopics: deps.getTopics,
      topicById: deps.topicById,
      getData: deps.getData,
      getEls: deps.getEls,
      isSynced: deps.isSynced,
      isStale: deps.isStale,
      ...(deps.isTranscriptDamaged ? { isTranscriptDamaged: deps.isTranscriptDamaged } : {}),
      getLaunch: deps.getLaunch,
      isHistory: deps.isHistory,
      getIcons: deps.getIcons,
      formatStatusClock: deps.formatStatusClock,
      paintTopics: deps.paintTopics,
      paintStatus: deps.paintStatus,
      switchTopic: deps.switchTopic,
      isNarrow: deps.isNarrow,
      setSidebar: deps.setSidebar,
      onLaunchShown: deps.onLaunchShown,
    });
    this.subagents = createSubagentTray({
      el: deps.subagentTrayEl ?? null,
      getData: deps.getData,
      getIcons: deps.getIcons,
      ...(deps.getTasks ? { getTasks: deps.getTasks } : {}),
      getTopic: deps.getTopic,
    });
    this.decision = createDecisionCard({
      log: deps.log,
      scroll: this.scroll,
      getTopic: deps.getTopic,
      topicById: deps.topicById,
      getIcons: deps.getIcons,
      hasMessages: () => Boolean(deps.decision) && this.banners.hasMessages(),
      isAnswering: (id) => deps.decision?.isAnswering(id) ?? false,
      send: deps.sendCommand,
      notNow: (id, at) => deps.decision?.notNow(id, at) ?? Promise.resolve(false),
      othersWaiting: (id) => deps.decision?.othersWaiting(id) ?? 0,
      goNext: (id) => deps.decision?.goNext(id),
    });
    this.btw = createBtwController({
      btwBox: deps.btwBox,
      btwQ: deps.btwQ,
      btwBody: deps.btwBody,
      getData: deps.getData,
      getEls: deps.getEls,
      getEpoch: deps.getEpoch,
      isHistory: deps.isHistory,
      isStuck: stuck,
      renderFailedActions: (m) => failedActions(m, Boolean(m._nonce && deps.hasOutbox(m._nonce))),
      formatClock: clock,
      getIcons: deps.getIcons,
      paint: (k) => this.paint(k),
      enhanceCodeBlocks: (root) => this.codeBlocks.enhance(root),
    });
  }

  msgMarkup(key: string, m: TranscriptMessage, hist: boolean): MsgMarkupResult {
    const canOpenSideDiff = this._deps.canOpenSideDiff
      ? this._deps.canOpenSideDiff()
      : Boolean(this._deps.openTurnDiffSideBySide);
    return renderMsgMarkup(key, m, hist, {
      icons: this._deps.getIcons(),
      opened: this._opened,
      canOpenGit: Boolean(getOpenGitWindow()),
      canOpenSideDiff,
      sideDiffs: this._sideDiffs,
      topicBusy: this._isTopicBusy(),
      liveSteps: (k) => k === this._liveKey,
      hasOutbox: this._deps.hasOutbox,
      isBtwHeld: (k, msg) => this.btw.isHeld(k, msg),
      subagentsAt: (k) => this._subagentsAt(k),
      btwLineMarkup: (k, msg, asked, h) => this.btw.lineMarkup(k, msg, asked, h),
    });
  }

  private _isTopicBusy(): boolean {
    const topic = this._deps.topicById(this._deps.getTopic());
    return Boolean(topic?.running || topic?.asking);
  }

  isHistory(m: TranscriptMessage | undefined): boolean {
    return this._deps.isHistory(m);
  }

  getMessage(key: string): TranscriptMessage | undefined {
    return this._msgAt(key);
  }

  paint(
    key: string,
    before?: Node | null,
    batchFrag?: DocumentFragment | null,
    deferHighlight = false,
    skipHighlight = false,
  ): void {
    const data = this._deps.getData();
    const els = this._deps.getEls();
    const m = data[key];
    if (!m || m.settings || m.wasSettings) return;
    let el = els[key];
    if (!el) {
      this.banners.clearSkeleton();
      el = this._deps.log.ownerDocument.createElement('div');
      el.setAttribute('data-k', key);
      if (batchFrag) {
        batchFrag.appendChild(el);
      } else {
        const at = before && before.parentNode === this._deps.log ? before : this._tail();
        if (at) this._deps.log.insertBefore(el, at);
        else this._deps.log.appendChild(el);
      }
      els[key] = el;
    }
    if (m.kind === 'subagent') this.subagents.refresh();
    const out = this.msgMarkup(key, m, this._deps.isHistory(m));
    if (!this.btw.isNesting()) this.btw.link(key, m);
    const cls = key === this._actionsOpenKey ? `${out.cls} actions-open` : out.cls;
    if (this._sig[key] !== out.h || el.className !== cls) {
      el.className = cls;
      this.forms.draw(el, key, out.h);
      this._sig[key] = out.h;
      this._relays.painted(el, m);
      this.codeBlocks.enhance(
        el,
        deferHighlight ? { defer: true, skipHighlight, liveEl: null } : undefined,
      );
    }
    this._placeReplyActs(key);
    this.forms.painted(key, m, this._deps.isHistory(m));
    if (m.kind === 'subagent') this._repaintSubagentLine(key);
    this._tickSteps(key);
  }

  /** The card at the end of the log: a proposal's. */
  private _card(): HTMLElement | null {
    return this.decision.element();
  }

  /** What stays after the last message, whatever arrives: the card, then the syncing note. */
  private _tail(): HTMLElement | null {
    return this._card() ?? this.banners.getSyncingEl();
  }

  /** The topic's background tasks changed: the bar, and the line of each subagent they now tell otherwise. */
  tasksChanged(): void {
    this.subagents.refresh();
    this._syncSubagentLines();
  }

  /** Repaints each subagent line that no longer says what it should: messages came in, moved, or ended. */
  private _syncSubagentLines(): void {
    for (const { key } of this.subagents.rows()) {
      const m = this._deps.getData()[key];
      if (m && this._deps.getEls()[key] && this.msgMarkup(key, m, this._deps.isHistory(m)).h !== this._sig[key]) this.paint(key);
    }
  }

  /** A subagent's message changed: the line that tells it may be another's. */
  private _repaintSubagentLine(key: string): void {
    const first = this.subagents.rowOf(key)?.key;
    const line = first && first !== key ? first : this._subagentRun(key)[0];
    if (line && line !== key && this._deps.getEls()[line]) this.paint(line);
  }

  /** The subagents started one after another around this one, by first message, oldest first. */
  private _subagentRun(key: string): string[] {
    const el = this._deps.getEls()[key];
    const run = [key];
    if (!el || !this._joinsRun(key)) return run;
    for (const dir of ['previousElementSibling', 'nextElementSibling'] as const) {
      for (let n = el[dir]; n; n = n[dir]) {
        const k = n.getAttribute('data-k');
        const m = k ? this._deps.getData()[k] : undefined;
        if (!k || !m) break;
        if (this.btw.isHeld(k, m)) continue;
        const first = this.subagents.rowOf(k)?.key;
        // A later message of some subagent shows nothing, so it parts nothing.
        if (first && first !== k) continue;
        if (!first || !this._joinsRun(k)) break;
        if (dir === 'previousElementSibling') run.unshift(k);
        else run.push(k);
      }
    }
    return run;
  }

  /** A message is gone from between these two: what parted two runs of subagents, or one of a run. */
  private _rejoinRuns(beside: readonly (Element | null | undefined)[]): void {
    for (const el of beside) {
      const k = el?.getAttribute('data-k');
      if (k && this._deps.getData()[k]?.kind === 'subagent' && this._deps.getEls()[k]) this.paint(k);
    }
  }

  /** One that carries something of its own, as the changes of the turn it ended, keeps its own line. */
  private _joinsRun(key: string): boolean {
    const m = this._deps.getData()[key];
    return m?.kind === 'subagent' && !m.turnChanges && !m.reactions?.length;
  }

  private _subagentsAt(key: string): readonly ParsedSubagent[] | null | undefined {
    const row = this.subagents.rowOf(key);
    if (!row) return undefined;
    if (row.key !== key) return null;
    const run = this._subagentRun(key);
    if (run[0] !== key) return null;
    return run.flatMap((k) => this.subagents.rowOf(k)?.p ?? []);
  }

  private _msgAt(key: string): TranscriptMessage | undefined {
    return this._deps.getData()[key] || this._deps.getHistoryMessage(key);
  }

  repaintKey(key: string): void {
    if (this._deps.getHistoryMessage(key)) this._deps.repaintHistoryMessage(key);
    else this.paint(key);
  }

  toggleAll(key: string): void {
    if (!this._msgAt(key)) return;
    const st = this._opened[key];
    this._opened[key] = { ...(st?.steps ? { steps: true } : {}), all: !(st && st.all), lines: {} };
    this.repaintKey(key);
  }

  toggleSteps(key: string): void {
    if (!this._msgAt(key)) return;
    const st = this._opened[key] || (this._opened[key] = { all: false, lines: {} });
    st.steps = !st.steps;
    this.repaintKey(key);
  }

  /** What the log ends in: the bubble a running turn still adds to, or the reply it ended with. */
  private _readEnd(busy: boolean): { readonly live: string | null; readonly reply: string | null } {
    const data = this._deps.getData();
    for (let n: ChildNode | null = this._deps.log.lastChild; n; n = n.previousSibling) {
      const key = n instanceof Element ? n.getAttribute('data-k') : null;
      const m = key ? data[key] : undefined;
      if (!key || !m || besideTheTurn(key, m) || (busy && m.own)) continue;
      if (busy) return { live: m.kind === 'tools' && !this._deps.isHistory(m) ? key : null, reply: null };
      if (m.own) break;
      if (isReply(m)) return { live: null, reply: key };
    }
    return { live: null, reply: null };
  }

  /** Folds the run of tools the turn has moved on from, and gives the newest reply its buttons. */
  private _syncEnd(): void {
    const busy = Boolean(this._deps.topicById(this._deps.getTopic())?.running);
    const { live, reply } = this._readEnd(busy);
    if (live === this._liveKey && reply === this._replyKey) return;
    const stick = this.scroll.atBottom();
    const changed = live === this._liveKey ? [] : [this._liveKey, live];
    this._liveKey = live;
    for (const key of changed) {
      const el = key ? this._deps.getEls()[key] : undefined;
      if (key && el) this.scroll.keepPlace(el, () => this.paint(key));
    }
    this._replyKey = reply;
    if (reply) this._placeReplyActs(reply);
    else this._replyActs.remove();
    this._syncStepsTicker();
    if (stick && !this._deps.isEntering()) this.scroll.toBottom();
  }

  private _tickSteps(onlyKey?: string): void {
    const key = this._liveKey;
    if (!key || (onlyKey !== undefined && onlyKey !== key)) return;
    const el = this._deps.getEls()[key];
    const m = this._deps.getData()[key];
    if (!el || !m) return;
    const span = el.querySelector<HTMLElement>('[data-steps-since]');
    if (!span) return;
    const since = Number(span.getAttribute('data-steps-since'));
    if (!Number.isFinite(since)) return;
    const floor = m.endedAt !== undefined ? Math.max(since, m.endedAt) : since;
    const value = elapsedText(Math.max(Date.now(), floor) - since);
    if (span.textContent !== value) span.textContent = value;
  }

  private _stopStepsTicker(): void {
    if (this._stepsTimer) clearInterval(this._stepsTimer);
    this._stepsTimer = null;
  }

  private _syncStepsTicker(): void {
    if (this._liveKey && this._doc.visibilityState !== 'hidden') {
      this._tickSteps();
      if (!this._stepsTimer) this._stepsTimer = setInterval(() => this._tickSteps(), 1000);
    } else {
      this._stopStepsTicker();
    }
  }

  /** Puts the buttons beside the time of `key`, if it is the reply that has them: a repaint drops them. */
  private _placeReplyActs(key: string): void {
    if (key !== this._replyKey) return;
    const at = this._deps.getEls()[key]?.querySelector<HTMLElement>(':scope > .t');
    if (!at) return;
    if (this._replyActs.dataset.k !== key) {
      this._replyActs.dataset.k = key;
      this._replyActs.innerHTML = replyActsMarkup(key, this._deps.getIcons());
    }
    if (this._replyActs.parentNode !== at) at.append(this._replyActs);
  }

  toggleLine(line: HTMLElement): void {
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    if (sel && String(sel)) return;
    const host = line.closest('[data-k]');
    const key = host ? host.getAttribute('data-k') : null;
    if (!key || !this._msgAt(key)) return;
    const i = line.getAttribute('data-i');
    if (i === null) return;
    const st = this._opened[key] || (this._opened[key] = { all: false, lines: {} });
    const prev = st.lines[i] !== undefined ? st.lines[i] : st.all;
    st.lines[i] = !prev;
    this.repaintKey(key);
  }

  forgetOpenedPrefix(prefix: string): void {
    for (const k of Object.keys(this._opened)) {
      if (k.startsWith(prefix)) delete this._opened[k];
    }
  }

  upsert(m: TranscriptMessage): void {
    m._g = m.g || this._deps.getEpoch();
    if (m.settings || m.wasSettings) return;
    const stick = this.scroll.atBottom();
    const key = this._deps.keyOf(m);
    this._deps.getData()[key] = m;
    this.paint(key);
    this._syncEnd();
    this.banners.syncEmptyNote();
    if (stick) this.scroll.toBottom();
  }

  drop(key: string): void {
    const data = this._deps.getData();
    const els = this._deps.getEls();
    const m = data[key];
    const beside = [els[key]?.previousElementSibling, els[key]?.nextElementSibling];
    if (els[key]) {
      this.forms.leave(els[key]);
      els[key].remove();
      delete els[key];
    }
    delete data[key];
    delete this._sig[key];
    delete this._opened[key];
    delete this._sideDiffs[key];
    if (this._actionsOpenKey === key) this._actionsOpenKey = null;
    this.btw.onMessageDropped(key, m);
    if (m?.kind === 'subagent') {
      this.subagents.refresh();
      // The first message gone, the next one draws the subagent's line.
      const series = m.series;
      const rest = series ? Object.keys(data).find((k) => data[k]?.series === series) : undefined;
      const first = rest ? this.subagents.rowOf(rest)?.key : undefined;
      if (first && els[first]) this.paint(first);
    }
    this._rejoinRuns(beside);
    if (key === this._liveKey || key === this._replyKey) this._syncEnd();
    this.banners.syncEmptyNote();
  }

  truncateFrom(fromKey: string): number {
    if (!fromKey) return 0;
    const keys: string[] = [];
    let cutting = false;
    for (let n: ChildNode | null = this._deps.log.firstChild; n; n = n.nextSibling) {
      if (!(n instanceof Element)) continue;
      const k = n.getAttribute('data-k');
      if (!k) continue;
      if (!cutting && k === fromKey) cutting = true;
      if (cutting) keys.push(k);
    }
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k) this.drop(k);
    }
    if (keys.length > 0) {
      this.scroll.forgetView(this._deps.getTopic());
      this.scroll.clearView();
      this.banners.placeDivider();
      this.scroll.toBottom();
    }
    return keys.length;
  }

  syncRewindButtons(busyOverride?: boolean): void {
    const busy = busyOverride ?? this._isTopicBusy();
    this._syncEnd();
    const title = polishLabel(busy ? 'msg.rewindBusyTitle' : 'msg.rewind');
    const btns = this._deps.log.querySelectorAll<HTMLButtonElement>('button[data-msg-act="rewind"]');
    for (let i = 0; i < btns.length; i++) {
      const btn = btns[i];
      if (!btn) continue;
      btn.disabled = busy;
      btn.title = title;
      const k = btn.getAttribute('data-msg-k');
      if (k) delete this._sig[k];
    }
  }

  sinkLocals(): void {
    const data = this._deps.getData();
    const syncingEl = this.banners.getSyncingEl();
    const card = this._card();
    const mine: ChildNode[] = [];
    let tail = 0;
    let other = false;
    for (let n: ChildNode | null = this._deps.log.lastChild; n; n = n.previousSibling) {
      if (n === syncingEl || n === card) continue;
      const k = n instanceof Element ? n.getAttribute('data-k') : null;
      if (k && data[k] && data[k]._local) {
        mine.unshift(n);
        if (!other) tail++;
      } else {
        other = true;
      }
    }
    if (tail === mine.length) return;
    const at = this._tail();
    for (let i = 0; i < mine.length; i++) {
      const node = mine[i];
      if (node) this._deps.log.insertBefore(node, at);
    }
  }

  private _collectAboveWindow(partial: boolean, windowFirstKey: string | null): Set<string> {
    const above = new Set<string>();
    if (!partial || !windowFirstKey) return above;
    for (let n: ChildNode | null = this._deps.log.firstChild; n; n = n.nextSibling) {
      const k = n instanceof Element ? n.getAttribute('data-k') : null;
      if (!k) continue;
      if (k === windowFirstKey) break;
      above.add(k);
    }
    return above;
  }

  private _pruneGone(
    keep: Readonly<Record<string, 1>>,
    epoch: number,
    partial: boolean,
    windowFirstKey: string | null,
    windowFirstSeq: number,
    windowFirstEpoch: number,
    dropDisconnected: boolean,
  ): void {
    const data = this._deps.getData();
    const els = this._deps.getEls();
    // In partial (windowed) syncs, messages strictly above the window boundary were loaded via
    // upward paging or cache and must not be treated as server-deleted.
    const aboveWindow = this._collectAboveWindow(partial, windowFirstKey);
    const gone: string[] = [];
    for (const k of Object.keys(els)) {
      if (keep[k]) continue;
      const held = data[k];
      if (!held || held._local) continue;
      const sameRestoredRun = dropDisconnected && windowFirstEpoch > 0 && held._g === windowFirstEpoch;
      if (held._g !== epoch && !sameRestoredRun) continue;
      const olderSeq = windowFirstSeq > 0 && seqOf(held.id) > 0 && seqOf(held.id) < windowFirstSeq;
      if (partial && (aboveWindow.has(k) || olderSeq)) continue;
      gone.push(k);
    }
    for (let j = 0; j < gone.length; j++) {
      const k = gone[j];
      if (k) this.drop(k);
    }
  }

  /** The mark taken off what the sync did not carry: cleared while the page was away, too long ago to be told. */
  private _clearRewindMarks(keep: Readonly<Record<string, 1>>): void {
    const data = this._deps.getData();
    for (const k of Object.keys(this._deps.getEls())) {
      const m = data[k];
      if (keep[k] || !m || m._local || m.rewindTurn === undefined) continue;
      const { rewindTurn: _cleared, ...rest } = m;
      data[k] = rest;
      this.paint(k);
    }
  }

  private _insertBatch(frag: DocumentFragment | null, at: ChildNode | null): void {
    if (!frag || frag.childNodes.length === 0) return;
    if (at && at.parentNode === this._deps.log) this._deps.log.insertBefore(frag, at);
    else this._deps.log.appendChild(frag);
    this._relays.attached();
    this.forms.refocus();
  }

  reconcile(
    list: readonly TranscriptMessage[],
    opts?: { readonly partial?: boolean; readonly dropDisconnected?: boolean; readonly rewindAbove?: boolean },
  ): void {
    this.banners.clearSkeleton();
    this.banners.clearSyncing();
    const data = this._deps.getData();
    const els = this._deps.getEls();
    const epoch = this._deps.getEpoch();
    const keep: Record<string, 1> = {};
    const orderedEls: HTMLElement[] = [];
    const bulk = list.length > 8;
    const batchFrag = bulk ? this._deps.log.ownerDocument.createDocumentFragment() : null;
    const tailStart = list.length - 10;
    let windowFirstKey: string | null = null;
    let windowFirstSeq = 0;
    let windowFirstEpoch = 0;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m) continue;
      m._g = m.g || epoch;
      if (m.settings || m.wasSettings) continue;
      this._deps.claim(m);
      const key = this._deps.keyOf(m);
      if (windowFirstKey === null) {
        windowFirstKey = key;
        windowFirstSeq = seqOf(m.id);
        windowFirstEpoch = m._g;
      }
      keep[key] = 1;
      data[key] = m;
      this.paint(key, null, batchFrag, bulk, bulk && i < tailStart);
      const el = els[key];
      if (el) orderedEls.push(el);
    }
    this._insertBatch(batchFrag, this._tail());
    this._pruneGone(
      keep,
      epoch,
      Boolean(opts?.partial),
      windowFirstKey,
      windowFirstSeq,
      windowFirstEpoch,
      Boolean(opts?.dropDisconnected),
    );
    if (!opts?.rewindAbove) this._clearRewindMarks(keep);
    if (!areNodesContiguousInParent(this._deps.log, orderedEls)) moveToEnd(this._deps.log, orderedEls, this._card());
    this._syncSubagentLines();
    this.sinkLocals();
    this._syncEnd();
    if (bulk) this.codeBlocks.scheduleSweep();
  }

  private _firstMessageNode(): ChildNode | null {
    for (let n: ChildNode | null = this._deps.log.firstChild; n; n = n.nextSibling) {
      if (n instanceof Element && n.getAttribute('data-k')) return n;
    }
    return null;
  }

  prependOlder(list: readonly TranscriptMessage[]): number {
    if (!list.length) return 0;
    const log = this._deps.log;
    const prevHeight = log.scrollHeight;
    const prevTop = log.scrollTop;
    const anchor = this._firstMessageNode();
    const data = this._deps.getData();
    const els = this._deps.getEls();
    const epoch = this._deps.getEpoch();
    const frag = log.ownerDocument.createDocumentFragment();
    let added = 0;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m || !m.id || m.settings || m.wasSettings) continue;
      m._g = m.g || epoch;
      const key = this._deps.keyOf(m);
      if (data[key] || els[key]) continue;
      data[key] = m;
      this.paint(key, anchor, frag, true, true);
      added++;
    }
    if (added > 0) {
      this._insertBatch(frag, anchor ?? this._tail());
      this._syncSubagentLines();
      this.scroll.adjustForPrepend(log.scrollHeight - prevHeight, prevTop);
      this.banners.placeDivider();
      this.codeBlocks.scheduleSweep();
    }
    return added;
  }

  setOlderState(state: OlderPagingState): void {
    this._olderState = state;
    const log = this._deps.log;
    if (!state.hasMore) {
      if (this._olderBar) {
        this._olderBar.remove();
        this._olderBar = null;
      }
      return;
    }
    if (!this._olderBar) {
      this._olderBar = log.ownerDocument.createElement('div');
      this._olderBar.className = 'older-bar';
    }
    if (state.loading) {
      this._olderBar.innerHTML = `<span class="set-spin" aria-hidden="true"></span><span>${text(tr('transcript.loadingOlder'))}</span>`;
    } else if (state.error) {
      this._olderBar.innerHTML =
        `<span>${text(tr('transcript.loadOlderFailed'))}</span>` +
        `<button type="button" class="older-btn" data-load-older="1">${text(tr('transcript.retryOlder'))}</button>`;
    } else {
      this._olderBar.innerHTML =
        `<button type="button" class="older-btn" data-load-older="1">${text(tr('transcript.loadOlder'))}</button>`;
    }
    if (this._olderBar.parentNode !== log || log.firstChild !== this._olderBar) {
      log.insertBefore(this._olderBar, log.firstChild);
    }
  }

  findMessageEl(msgId: string): HTMLElement | null {
    const els = this._deps.getEls();
    const exact = els[`${this._deps.getEpoch()}:${msgId}`];
    if (exact) return exact;
    const suffix = `:${msgId}`;
    for (const k of Object.keys(els)) {
      if (k === msgId || k.endsWith(suffix)) return els[k] ?? null;
    }
    return null;
  }

  scrollToMessage(msgId: string): HTMLElement | null {
    const target = this.findMessageEl(msgId);
    if (!target) return null;
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center' });
    }
    target.classList.remove('jump-flash');
    target.classList.add('jump-flash');
    setTimeout(() => target?.classList.remove('jump-flash'), 1600);
    return target;
  }

  repaintHistory(): void {
    const data = this._deps.getData();
    const els = this._deps.getEls();
    for (const k of Object.keys(els)) {
      if (this._deps.isHistory(data[k])) this.paint(k);
    }
    this.banners.placeDivider();
  }

  private _adoptOne(
    m: TranscriptMessage,
    synced: boolean,
    anchor: ChildNode | null,
    batchFrag: DocumentFragment | null,
    deferHighlight: boolean,
    skipHighlight: boolean,
  ): boolean {
    if (m._local) return this._deps.adoptLegacy(m);
    if (m.settings || m.wasSettings) return false;
    const data = this._deps.getData();
    const els = this._deps.getEls();
    const key = this._deps.keyOf(m);
    if (data[key] || els[key]) return false;
    if (synced && !this._deps.isHistory(m)) return false;
    data[key] = m;
    this.paint(key, synced ? anchor : null, batchFrag, deferHighlight, skipHighlight);
    return false;
  }

  adopt(list: readonly TranscriptMessage[], current?: boolean): void {
    this.banners.clearSkeleton();
    const entering = this._deps.isEntering();
    const synced = this._deps.isSynced();
    const stick = !entering && this.scroll.atBottom();
    const anchor = synced ? this._deps.log.firstChild : null;
    const els = this._deps.getEls();
    let moved = false;
    const bulk = list.length > 8;
    const batchFrag = bulk ? this._deps.log.ownerDocument.createDocumentFragment() : null;
    const tailStart = list.length - 10;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m || !m.id) continue;
      moved = this._adoptOne(m, synced, anchor, batchFrag, bulk, bulk && i < tailStart) || moved;
    }
    this._insertBatch(batchFrag, synced ? anchor : this._tail());
    this._syncSubagentLines();
    if (moved) {
      this._deps.showUnsent(this._deps.getTopic());
      this._deps.cacheSave();
    }
    this.sinkLocals();
    this._syncEnd();
    this.banners.placeDivider();
    this.banners.syncEmptyNote();
    if (!current) this.banners.showSyncing();
    if (entering) this.scroll.land(els);
    else if (stick) this.scroll.toBottom();
    if (bulk) this.codeBlocks.scheduleSweep();
  }

  openTurnChanges(turn: number): void {
    const openGitWindow = getOpenGitWindow();
    if (!openGitWindow || !turn) return;
    const q = `?t=${encodeURIComponent(this._deps.getTopic())}&turn=${encodeURIComponent(String(turn))}`;
    openGitWindow({
      title: tr('msg.turnChangesTitle', { turn }),
      statusUrl: `api/turn-changes/status${q}`,
      fileUrl: `api/turn-changes/file${q}`,
    });
  }

  async openTurnDiffSideBySide(turn: number, btn?: HTMLButtonElement): Promise<void> {
    const openSideDiff = this._deps.openTurnDiffSideBySide;
    if (!openSideDiff || !Number.isFinite(turn) || turn <= 0) return;
    const topic = this._deps.getTopic();
    const key = btn?.closest('[data-k]')?.getAttribute('data-k');
    if (btn) {
      btn.disabled = true;
      btn.classList.add('busy');
    }
    try {
      const outcome = await openSideDiff(turn);
      if (key && outcome && this._deps.getTopic() === topic) this._noteSideDiff(key, outcome);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.classList.remove('busy');
      }
    }
  }

  private _noteSideDiff(key: string, outcome: TurnDiffOutcome): void {
    this._sideDiffs[key] = outcome;
    this.repaintKey(key);
    const note = this._deps.getEls()[key]?.querySelector('.tc-note');
    // It is drawn below the button, which may have been the last thing on the screen.
    if (typeof note?.scrollIntoView === 'function') note.scrollIntoView({ block: 'nearest' });
  }

  private _copyMessageAction(m: TranscriptMessage | undefined, el: HTMLElement | null, btn: HTMLButtonElement): void {
    const selected = el ? extractSelectedMessageText(el) : '';
    const md = selected || extractMessageMarkdown(m, el);
    if (!md) return;
    const icons = this._deps.getIcons().icon;
    this._deps.copyText(md, (ok) => {
      if (!ok) return;
      const doneLabel = tr('common.copied');
      btn.classList.add('is-done');
      btn.setAttribute('aria-label', doneLabel);
      btn.title = doneLabel;
      if (icons.check) btn.innerHTML = icons.check;
      setTimeout(() => {
        if (!btn.isConnected) return;
        const origLabel = polishLabel('msg.copyMarkdown');
        btn.classList.remove('is-done');
        btn.setAttribute('aria-label', origLabel);
        btn.title = origLabel;
        if (icons.copy) btn.innerHTML = icons.copy;
      }, 1500);
    });
  }

  private _handleMessageAction(action: string, key: string, btn: HTMLButtonElement): void {
    const m = this._msgAt(key);
    const el = this._deps.getEls()[key] ?? btn.closest<HTMLElement>('[data-k]');
    if (action === 'copy') {
      this._copyMessageAction(m, el, btn);
      return;
    }
    if (action === 'quote') {
      this._quoteMessageAction(m, el);
      return;
    }
    if (action === 'btw') {
      this._deps.quoteToComposer?.('/btw ');
      return;
    }
    if (action === 'rewind') {
      this._rewindMessageAction(m, key, btn);
      return;
    }
    if (action === 'more') {
      this._deps.openMessageMenu?.(key, btn);
    }
  }

  private _quoteMessageAction(m: TranscriptMessage | undefined, el: HTMLElement | null): void {
    const selected = el ? extractSelectedMessageText(el) : '';
    const md = selected || extractMessageMarkdown(m, el);
    const quoted = formatQuoteReply(md);
    if (quoted) this._deps.quoteToComposer?.(quoted);
  }

  private _rewindMessageAction(m: TranscriptMessage | undefined, key: string, btn: HTMLButtonElement): void {
    if (btn.disabled) return;
    if (m?.own && m.rewindTurn !== undefined) {
      this._deps.onRewindMessage?.(m.rewindTurn, key);
    }
  }

  private _setActionsOpen(msgEl: HTMLElement | null): void {
    const nextKey = msgEl ? msgEl.getAttribute('data-k') : null;
    const resolved = nextKey && nextKey !== this._actionsOpenKey ? nextKey : null;
    if (this._actionsOpenKey === resolved) return;
    const els = this._deps.getEls();
    if (this._actionsOpenKey) {
      els[this._actionsOpenKey]?.classList.remove('actions-open');
    }
    this._actionsOpenKey = resolved;
    if (resolved) {
      (els[resolved] ?? msgEl)?.classList.add('actions-open');
    }
  }

  postButton(btn: HTMLButtonElement, topicId: string): void {
    postButton(btn, topicId);
  }

  resetForTopicSwitch(nextTopicId: string): void {
    if (this._actionsOpenKey) {
      this._deps.getEls()[this._actionsOpenKey]?.classList.remove('actions-open');
      this._actionsOpenKey = null;
    }
    unmountWorkdirIndexes(this._deps.log);
    this.forms.leave();
    this.forms.entered();
    this._deps.log.innerHTML = '';
    this._sig = {};
    this._sideDiffs = {};
    this._liveKey = null;
    this._stopStepsTicker();
    this._replyKey = null;
    this._replyActs.remove();
    this.banners.resetForTopicSwitch();
    this.btw.close(false);
    this.scroll.prepareEnter(nextTopicId);
  }

  transferLocalKey(pk: string, key: string): void {
    const data = this._deps.getData();
    const els = this._deps.getEls();
    const localEl = els[pk];
    if (!localEl) return;
    if (els[key]) {
      localEl.remove();
    } else {
      els[key] = localEl;
      if (this._sig[pk] !== undefined) this._sig[key] = this._sig[pk];
      localEl.setAttribute('data-k', key);
    }
    delete els[pk];
    delete this._sig[pk];
    delete data[pk];
    if (this._actionsOpenKey === pk) this._actionsOpenKey = key;
    this.btw.transferKey(pk, key);
  }

  retireLocalKey(pk: string): void {
    const data = this._deps.getData();
    const els = this._deps.getEls();
    if (els[pk]) {
      els[pk].remove();
      delete els[pk];
    }
    delete this._sig[pk];
    delete data[pk];
  }

  attachEvents(doc: Document = document): Disposable {
    this._doc = doc;
    const store = new DisposableStore();
    store.add(this.codeBlocks.attachDocumentEvents(doc));
    store.add(addDisposableListener(doc, 'visibilitychange', () => this._syncStepsTicker()));
    store.add(this.btw.attachCloseButton(this._deps.btwClose));
    store.add(this.banners.attachForkNoteClick());
    store.add(this.subagents.attach());
    store.add(this.forms.attach(doc));
    store.add(
      attachLogEvents(this._deps.log, {
        getTopic: this._deps.getTopic,
        getTopics: this._deps.getTopics,
        isNarrow: this._deps.isNarrow,
        setSidebar: this._deps.setSidebar,
        switchTopic: this._deps.switchTopic,
        openTopicLink: this._deps.openTopicLink,
        openGone: this._deps.openGone,
        openShot: this._deps.openShot,
        sendCommand: this._deps.sendCommand,
        selectLaunchAgent: this._deps.selectLaunchAgent,
        browseLaunchWorkdir: this._deps.browseLaunchWorkdir,
        refreshLaunchWorkdir: this._deps.refreshLaunchWorkdir,
        refreshLaunchAgents: this._deps.refreshLaunchAgents,
        pickLaunchWorkdir: this._deps.pickLaunchWorkdir,
        createWorkdir: this._deps.createWorkdir,
        unfoldLaunch: (part) => this.banners.unfoldLaunch(part),
        toggleBtw: (qk) => {
          if (this.btw.isOpen() && this.btw.getKey() === qk) this.btw.close(true);
          else this.btw.open(qk);
        },
        openReader: this._deps.openReader,
        deliverLocal: this._deps.deliverLocal,
        copyLocal: this._deps.copyLocal,
        discardLocal: this._deps.discardLocal,
        toggleAll: (key) => this.toggleAll(key),
        toggleSteps: (key) => this.toggleSteps(key),
        toggleLine: (line) => this.toggleLine(line),
        revealSubagent: (key) => this.subagents.reveal(this._subagentRun(key)),
        openTurnChanges: (turn) => this.openTurnChanges(turn),
        openTurnDiffSideBySide: (turn, btn) => {
          void this.openTurnDiffSideBySide(turn, btn);
        },
        onMessageAction: (action, key, btn) => this._handleMessageAction(action, key, btn),
        onToggleMessageActions: (msgEl) => this._setActionsOpen(msgEl),
        onHandoff: (key, btn) => {
          const m = this._deps.getData()[key];
          if (m?.handoff) this._deps.onHandoff?.(m.handoff, btn);
        },
        onCardView: (msgId, actionId) => {
          const card = Object.values(this._deps.getData()).find((m) => m?.id === msgId && m.pluginCard)?.pluginCard;
          const view = card?.actions?.find((a) => a.id === actionId)?.openView;
          if (card && view) this._deps.openCardView?.(card, view);
        },
        onLoadOlder: this._deps.onLoadOlder,
        onJumpToMessage: this._deps.onJumpToMessage,
      }, doc),
    );
    this._disposables.add(store);
    this._syncStepsTicker();
    return store;
  }

  refreshI18n(): void {
    this.banners.refreshI18n();
    this.decision.refreshI18n();
    for (const [key, m] of Object.entries(this._deps.getData())) {
      if (m?.pluginCard && this._deps.getEls()[key]) this.paint(key);
    }
    if (this._olderState.hasMore) this.setOlderState(this._olderState);
  }

  setMachines(list: readonly OfflineMachine[] | null | undefined): void {
    this.banners.setMachines(list);
  }

  takeMachines(list: readonly OfflineMachine[] | null | undefined): boolean {
    return this.banners.takeMachines(list);
  }

  btwAsked(key: string, m: TranscriptMessage | null | undefined): string | null {
    return btwAsked(key, m);
  }

  dispose(): void {
    this._stopStepsTicker();
    this.forms.leave();
    this.scroll.dispose();
    this.codeBlocks.dispose();
    this.btw.dispose();
    this.banners.dispose();
    this.subagents.dispose();
    this.decision.dispose();
    this._relays.dispose();
    this._disposables.dispose();
  }
}

export function createTranscriptController(deps: TranscriptDeps): TranscriptController {
  return new TranscriptControllerImpl(deps);
}
