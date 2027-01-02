import { addDisposableListener } from '../../../base/dom.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import { handleAgentPickerClick } from '../../../components/agentpicker/index.js';
import {
  filterWorkdirPicker,
  handleWorkdirPickerClick,
  handleWorkdirPickerKeydown,
  type WorkdirMkdirRequest,
  type WorkdirPickerActions,
} from '../../../components/workdirpicker/index.js';
import { post } from '../../../services/api.js';
import { handleToolbarKeydown } from './message-actions.js';
import type { TranscriptTopicLike } from './types.js';

export type PostClickFn = (
  url: string,
  body: Record<string, unknown>,
  retries: number,
) => Promise<{ readonly ok: boolean }>;

export function postButton(
  b: HTMLButtonElement,
  topicId: string,
  postFn: PostClickFn = post,
): void {
  b.disabled = true;
  b.classList.add('busy');
  postFn(
    'api/click',
    {
      topic: topicId,
      messageId: b.getAttribute('data-msg'),
      buttonId: b.getAttribute('data-btn'),
    },
    2,
  )
    .then((r) => {
      if (!r.ok) b.classList.remove('busy');
    })
    .catch(() => {
      b.disabled = false;
      b.classList.remove('busy');
    });
}

export interface LogEventsDeps {
  readonly getTopic: () => string;
  readonly getTopics: () => readonly TranscriptTopicLike[];
  readonly isNarrow: () => boolean;
  readonly setSidebar: (open: boolean) => void;
  readonly switchTopic: (id: string) => void;
  /** A link to an existing topic inside a message; defaults to `switchTopic`. */
  readonly openTopicLink?: (id: string) => void;
  /** A link to a topic that is not in the list any more. */
  readonly openGone: (id: string) => void;
  readonly openShot: (img: HTMLImageElement) => void;
  readonly sendCommand: (cmd: string) => void;
  readonly selectLaunchAgent?: (agentId: string) => void;
  readonly browseLaunchWorkdir?: (dir: string) => void;
  readonly refreshLaunchWorkdir?: (dir: string) => void;
  readonly pickLaunchWorkdir?: (cwd: string) => void;
  readonly createWorkdir?: (req: WorkdirMkdirRequest) => void;
  readonly unfoldLaunch?: (part?: 'agents' | 'workdir') => void;
  readonly refreshLaunchAgents?: () => void;
  readonly toggleBtw: (qk: string) => void;
  readonly openReader: (link: HTMLAnchorElement) => void;
  readonly deliverLocal: (nonce: string) => void;
  readonly copyLocal: (nonce: string, btn: HTMLElement) => void;
  readonly discardLocal: (nonce: string) => void;
  readonly toggleAll: (key: string) => void;
  readonly toggleLine: (line: HTMLElement) => void;
  readonly toggleSteps: (key: string) => void;
  readonly revealSubagent: (key: string) => void;
  readonly openTurnChanges: (turn: number) => void;
  readonly openTurnDiffSideBySide?: (turn: number, btn: HTMLButtonElement) => void;
  readonly onMessageAction?: (action: string, key: string, btn: HTMLButtonElement) => void;
  readonly onToggleMessageActions?: (msgEl: HTMLElement | null) => void;
  readonly onHandoff?: (key: string, btn: HTMLButtonElement) => void;
  readonly postButton?: (btn: HTMLButtonElement, topicId: string) => void;
  /** A plugin card's button that opens one of the plugin's views. */
  readonly onCardView?: (msgId: string, actionId: string) => void;
  readonly onLoadOlder?: () => void;
  readonly onJumpToMessage?: (msgId: string) => void;
}

function handleLocalAction(act: HTMLElement, deps: LogEventsDeps): void {
  const retry = act.getAttribute('data-retry');
  if (retry) {
    deps.deliverLocal(retry);
    return;
  }
  const copy = act.getAttribute('data-copy');
  if (copy) {
    deps.copyLocal(copy, act);
    return;
  }
  const discard = act.getAttribute('data-discard');
  if (discard) deps.discardLocal(discard);
}

function handleLaunchClick(target: Element, deps: LogEventsDeps): boolean {
  return (
    handleAgentPickerClick(target, {
      pick: (id) => (deps.selectLaunchAgent ? deps.selectLaunchAgent(id) : deps.sendCommand(`/agent ${id}`)),
      unfold: () => deps.unfoldLaunch?.('agents'),
      refresh: () => deps.refreshLaunchAgents?.(),
    }) || handleWorkdirPickerClick(target, folderActions(deps))
  );
}

function folderActions(deps: LogEventsDeps): WorkdirPickerActions {
  return {
    browse: (dir) => deps.browseLaunchWorkdir?.(dir),
    refresh: (dir) => deps.refreshLaunchWorkdir?.(dir),
    pick: (dir) => deps.pickLaunchWorkdir?.(dir),
    unfold: () => deps.unfoldLaunch?.('workdir'),
    createFolder: (req) => deps.createWorkdir?.(req),
  };
}

function handleNavClick(target: Element, e: MouseEvent, deps: LogEventsDeps): boolean {
  const shot = target.closest('img.shot');
  if (shot) {
    deps.openShot(shot as HTMLImageElement);
    return true;
  }
  const go = target.closest('a[data-goto]');
  if (go) {
    e.preventDefault();
    const goId = go.getAttribute('data-goto');
    if (goId && deps.getTopics().some((t) => t.id === goId)) {
      (deps.openTopicLink ?? deps.switchTopic)(goId);
      if (deps.isNarrow()) deps.setSidebar(false);
    } else if (goId) deps.openGone(goId);
    return true;
  }
  if (handleLaunchClick(target, deps)) return true;
  const chip = target.closest('.btw-chip');
  if (chip) {
    const holder = chip.closest('[data-k]');
    const qk = holder ? holder.getAttribute('data-k') : null;
    if (qk) deps.toggleBtw(qk);
    return true;
  }
  const view = target.closest('a[data-view]');
  if (view) {
    e.preventDefault();
    deps.openReader(view as HTMLAnchorElement);
    return true;
  }
  const loadOlder = target.closest('button[data-load-older]');
  if (loadOlder) {
    deps.onLoadOlder?.();
    return true;
  }
  const jumpQuote = target.closest('[data-jump-msg]');
  if (jumpQuote) {
    const msgId = jumpQuote.getAttribute('data-jump-msg');
    if (msgId) deps.onJumpToMessage?.(msgId);
    return true;
  }
  return false;
}

function handleTurnAndHandoffClick(target: Element, deps: LogEventsDeps): boolean {
  const turns = target.closest('button[data-turns]');
  if (turns) {
    deps.openTurnChanges(Number(turns.getAttribute('data-turns')));
    return true;
  }
  const splitTurns = target.closest<HTMLButtonElement>('button[data-turns-split]');
  if (splitTurns) {
    deps.openTurnDiffSideBySide?.(Number(splitTurns.getAttribute('data-turns-split')), splitTurns);
    return true;
  }
  const handoffBtn = target.closest<HTMLButtonElement>('button[data-handoff-k]');
  if (handoffBtn) {
    const key = handoffBtn.getAttribute('data-handoff-k');
    if (key) deps.onHandoff?.(key, handoffBtn);
    return true;
  }
  return false;
}

/** A run of tools, all its rows, or one of them: opened or folded. */
function handleFoldClick(target: Element, deps: LogEventsDeps): boolean {
  const steps = target.closest('[data-steps]')?.getAttribute('data-steps');
  const all = target.closest('[data-tl-all]')?.getAttribute('data-tl-all');
  const line = target.closest<HTMLElement>('.tl');
  if (steps) deps.toggleSteps(steps);
  else if (all) deps.toggleAll(all);
  else if (line) deps.toggleLine(line);
  return Boolean(steps || all || line);
}

function handleActionClick(target: Element, deps: LogEventsDeps): void {
  const msgAct = target.closest<HTMLButtonElement>('button[data-msg-act]');
  if (msgAct) {
    const action = msgAct.getAttribute('data-msg-act');
    const key = msgAct.getAttribute('data-msg-k');
    if (action && key) deps.onMessageAction?.(action, key, msgAct);
    return;
  }
  const act = target.closest('[data-retry],[data-copy],[data-discard]');
  if (act) {
    handleLocalAction(act as HTMLElement, deps);
    return;
  }
  const mark = target.closest('[data-sa-jump]');
  if (mark) {
    const key = mark.getAttribute('data-sa-jump');
    if (key) deps.revealSubagent(key);
    return;
  }
  if (handleFoldClick(target, deps)) return;
  if (handleTurnAndHandoffClick(target, deps)) return;
  const view = target.closest('button[data-card-view]');
  if (view) {
    deps.onCardView?.(view.getAttribute('data-msg') ?? '', view.getAttribute('data-card-view') ?? '');
    return;
  }
  const btn = target.closest('button[data-btn]');
  if (btn) {
    const runPost = deps.postButton ?? ((el, t) => postButton(el, t));
    runPost(btn as HTMLButtonElement, deps.getTopic());
  }
}

const ACTIONS_TAP_IGNORE_SELECTOR =
  'a, button, input, textarea, select, label, [contenteditable="true"], [role="button"], .msg-actions, .cb-b, .tl, img.shot, .files, [data-jump-msg], .ask-form';

function isTouchClick(ev: MouseEvent, win: Window | null, lastPointerType: string): boolean {
  const pt = (ev as MouseEvent & { readonly pointerType?: string }).pointerType || lastPointerType;
  if (pt === 'mouse' || pt === 'pen') return false;
  if (pt === 'touch') return true;
  return Boolean(win?.matchMedia?.('(hover: none)').matches);
}

function hasNonEmptySelection(win: Window | null): boolean {
  const sel = win?.getSelection?.();
  return Boolean(sel && !sel.isCollapsed && String(sel).length > 0);
}

function attachMessageActionsTap(
  log: HTMLElement,
  doc: Document,
  onToggle: (msgEl: HTMLElement | null) => void,
): Disposable {
  const store = new DisposableStore();
  let lastPointerType = '';
  store.add(
    addDisposableListener(doc, 'pointerdown', (ev: PointerEvent) => {
      if (ev.pointerType) lastPointerType = ev.pointerType;
    }),
  );
  store.add(
    addDisposableListener(
      doc,
      'touchstart',
      () => {
        lastPointerType = 'touch';
      },
      { passive: true },
    ),
  );
  store.add(
    addDisposableListener(doc, 'click', (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      // Use composedPath too: toggleLine/toggleAll repaints innerHTML on #log before bubbling to doc.
      const inLog =
        log.contains(target) || (typeof e.composedPath === 'function' && e.composedPath().includes(log));
      if (!inLog) {
        onToggle(null);
        return;
      }
      const win = doc.defaultView;
      if (!isTouchClick(e, win, lastPointerType)) return;
      if (hasNonEmptySelection(win)) return;
      if (target.closest(ACTIONS_TAP_IGNORE_SELECTOR)) return;
      const msgEl = target.closest<HTMLElement>('.m[data-k]');
      onToggle(msgEl && msgEl.querySelector('.msg-actions') ? msgEl : null);
    }),
  );
  return store;
}

/** The one-line summaries (.steps-sum) are no buttons, so Enter and Space are theirs to answer. */
function handleSummaryKeydown(target: Element | null, e: KeyboardEvent, deps: LogEventsDeps): boolean {
  if (!target || (e.key !== 'Enter' && e.key !== ' ')) return false;
  const agents = target.getAttribute('data-sa-jump');
  const steps = target.getAttribute('data-steps');
  if (!agents && !steps) return false;
  e.preventDefault();
  if (agents) {
    deps.revealSubagent(agents);
  } else if (steps) {
    const bubble = target.closest('[data-k]');
    deps.toggleSteps(steps);
    bubble?.querySelector<HTMLElement>('[data-steps]')?.focus();
  }
  return true;
}

export function attachLogEvents(
  log: HTMLElement,
  deps: LogEventsDeps,
  doc: Document = log.ownerDocument,
): Disposable {
  const store = new DisposableStore();
  if (deps.onToggleMessageActions) {
    store.add(attachMessageActionsTap(log, doc, deps.onToggleMessageActions));
  }
  store.add(
    addDisposableListener(log, 'mousedown', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('button[data-msg-act="copy"], button[data-msg-act="quote"], button[data-msg-act="more"]')) {
        e.preventDefault();
      }
    }),
  );
  store.add(
    addDisposableListener(log, 'click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      if (handleNavClick(target, e, deps)) return;
      handleActionClick(target, deps);
    }),
  );
  store.add(
    addDisposableListener(log, 'keydown', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const toolbar = target?.closest<HTMLElement>('.msg-actions');
      if (toolbar) {
        handleToolbarKeydown(e, toolbar);
        return;
      }
      if (handleSummaryKeydown(target, e, deps)) return;
      const jumpQuote = target?.closest<HTMLElement>('[data-jump-msg]');
      if (jumpQuote && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        const msgId = jumpQuote.getAttribute('data-jump-msg');
        if (msgId) deps.onJumpToMessage?.(msgId);
        return;
      }
      if (target) handleWorkdirPickerKeydown(target, e, folderActions(deps));
    }),
  );
  store.add(
    addDisposableListener(log, 'input', (e) => {
      const target = e.target;
      if (target instanceof HTMLInputElement && target.classList.contains('wd-q')) {
        filterWorkdirPicker(target);
      }
    }),
  );
  // Capture phase: <img> error does not bubble.
  store.add(
    addDisposableListener(
      log,
      'error',
      (e) => {
        const target = e.target;
        if (target instanceof HTMLElement && target.classList.contains('shot')) {
          target.style.display = 'none';
        }
      },
      true,
    ),
  );
  return store;
}
