import { addDisposableListener, focusSafely } from '../../../base/dom.js';
import { DisposableStore, MutableDisposable } from '../../../base/lifecycle.js';
import {
  createMenu,
  openQuickPick,
  type MenuController,
  type MenuEntry,
  type QuickPickController,
  type QuickPickItem,
} from '../../../components/index.js';
import { t as tr } from '../../../i18n/index.js';
import { RowMenus } from '../../files/row-menu.js';
import type { TopicInfo } from '../../../plugins/api.js';
import type { ComposerController } from '../composer/index.js';
import { createComposerController } from '../composer/index.js';
import type { TopicStatusController } from '../status/index.js';
import { createTopicStatusController } from '../status/index.js';
import type { TranscriptController } from '../transcript/index.js';
import {
  createTranscriptController,
  extractMessageMarkdown,
  extractSelectedMessageText,
} from '../transcript/index.js';
import { polishLabel } from '../transcript/message-actions.js';
import { buildTopicEditorDom, resolveTopicEditorIcons } from './dom.js';
import { createTopicHeaderController, type TopicHeaderController } from './header.js';
import { createQuickTools, type QuickToolsController } from './quick-tools.js';
import { createSelectionBubble, type SelectionBubbleController } from './selection-bubble.js';
import {
  parseTopicEditorInput,
  type MessageMenuTarget,
  type TopicEditorDeps,
  type TopicEditorElements,
  type TopicEditorHandle,
  type TopicEditorIcons,
  type TopicEditorMenuEntry,
  type TopicPanelInitContext,
  type TopicStreamState,
} from './types.js';

function buildMessageMenuEntries(
  groups: readonly (readonly TopicEditorMenuEntry[])[],
  target: MessageMenuTarget,
  resolveIcon?: (name: string) => string,
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  for (const group of groups) {
    if (!group || group.length === 0) continue;
    if (entries.length > 0) entries.push({ kind: 'separator' });
    for (const resolved of group) {
      const iconSvg = resolved.item.icon
        ? resolveIcon
          ? resolveIcon(resolved.item.icon)
          : resolved.item.icon
        : undefined;
      entries.push({
        id: resolved.item.id,
        label: resolved.item.label,
        icon: iconSvg,
        title: resolved.disabledReason ?? resolved.item.title,
        disabled: resolved.disabled,
        danger: resolved.item.danger,
        onSelect: () => {
          void resolved.item.run(target);
        },
      });
    }
  }
  return entries;
}

const TOUCH_CONTEXTMENU_WINDOW_MS = 1500;

/** The last folder of a path (`/a/b/` → `b`); a path with none, like `/`, is shown whole. */
function lastFolder(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1) || path;
}

export class TopicEditorPanel implements TopicEditorHandle {
  readonly element: HTMLElement;
  readonly els: TopicEditorElements;

  private readonly _doc: Document;
  private readonly _win: Window;
  private readonly _icons: TopicEditorIcons;
  private readonly _listeners = new DisposableStore();
  private readonly _menuSelectionSub = new MutableDisposable();
  private _header: TopicHeaderController | null = null;
  private _quick: QuickToolsController | null = null;
  private _messageMenu: MenuController | null = null;
  private _selectionBubble: SelectionBubbleController | null = null;
  private _activeQuickPick: QuickPickController<string> | null = null;
  private _panelCtx: TopicPanelInitContext | null = null;
  private _topicId = '';
  private _streamState: TopicStreamState;
  private _disposed = false;
  private _lastPointerType = '';
  private _lastTouchTime = 0;
  private readonly _activeTouchIds = new Set<number>();

  private _transcript: TranscriptController | null = null;
  private _status: TopicStatusController | null = null;
  private _composer: ComposerController | null = null;

  constructor(private readonly _deps: TopicEditorDeps) {
    this._doc = _deps.doc ?? document;
    this._win = _deps.win ?? window;
    this._icons = resolveTopicEditorIcons(_deps.icons);
    this._streamState = _deps.getStreamState?.() ?? 'open';
    this.els = buildTopicEditorDom(this._doc, this._icons);
    this.element = this.els.root;
  }

  get transcript(): TranscriptController | null {
    return this._transcript;
  }

  get status(): TopicStatusController | null {
    return this._status;
  }

  get composer(): ComposerController | null {
    return this._composer;
  }

  getTopicId(): string {
    return this._topicId;
  }

  getPanelId(): string | undefined {
    return this._panelCtx?.id;
  }

  init(params: unknown, ctx: TopicPanelInitContext): void {
    if (this._disposed) return;
    if (this._panelCtx !== null) {
      this._panelCtx = ctx;
      if (params !== undefined) this.update(params);
      else this.refreshHeader();
      return;
    }
    this._panelCtx = ctx;
    this._topicId = parseTopicEditorInput(params);
    this.els.root.dataset.topicId = this._topicId;

    this._header = createTopicHeaderController({
      els: this.els,
      doc: this._doc,
      win: this._win,
      overlays: this._deps.overlays,
      resolveIcon: (name) => this._resolveIcon(name),
      getTopicTools: this._deps.getTopicTools,
      onToggleTopicTool: this._deps.onToggleTopicTool,
      getQuickTools: this._deps.getQuickTools,
      onQuickTool: this._deps.onQuickTool,
      getTitleMenuGroups: this._deps.getTitleMenuGroups,
      onBack: this._deps.onBack,
      onToggleSidebar: this._deps.onToggleSidebar,
      getWaitingCount: this._deps.getWaitingCount,
      getSideViews: this._deps.getSideViews,
      onToggleSideView: this._deps.onToggleSideView,
      getSecondaryToggle: this._deps.getSecondaryToggle,
      onToggleSecondary: this._deps.onToggleSecondary,
      isNarrow: this._deps.isNarrow,
    });

    this._quick = createQuickTools({
      els: this.els,
      getTools: this._deps.getQuickTools,
      onTool: this._deps.onQuickTool,
      resolveIcon: (name) => this._resolveIcon(name),
    });

    this._initSubControllers();
    this._wireQuickPickInterception();
    this._wireMessageContextMenu();
    this._wireLinkMenus();
    this._wireSelectionBubble();
    this._listeners.add(
      addDisposableListener(this.els.powerBtn, 'click', () => {
        this._composer?.command('/kill');
      }),
    );
    this._listeners.add(
      addDisposableListener(this.els.root, 'focusin', () => {
        if (!this._disposed) this._deps.onFocus?.(this);
      }),
    );
    this._listeners.add(
      addDisposableListener(this.els.root, 'pointerdown', () => {
        if (!this._disposed) this._deps.onFocus?.(this);
      }),
    );

    if (this._topicId) {
      this._composer?.loadDraft(this._topicId);
    }
    this.refreshHeader();
    this._deps.onMount?.(this);
  }

  update(params: unknown): void {
    if (this._disposed) return;
    const nextId = parseTopicEditorInput(params);
    if (nextId === this._topicId) {
      this.refreshHeader();
      return;
    }
    const prevId = this._topicId;
    if (prevId) {
      this._composer?.stashDraft(prevId);
    }
    this._header?.closeMenu();
    this._messageMenu?.close(false);
    this._selectionBubble?.hide();
    this._closeQuickPick();
    this._status?.closeModelPop();
    this._transcript?.resetForTopicSwitch(nextId);

    this._topicId = nextId;
    this.els.root.dataset.topicId = nextId;
    // The bar reads its tasks by this editor's topic: reset before here (resetSessionView), it
    // painted the topic being left, and a resumed topic with no tasks gets no event to repaint it.
    this._transcript?.subagents.reset();

    if (nextId) {
      this._composer?.loadDraft(nextId);
    } else if (this.els.input.value) {
      this.els.input.value = '';
    }
    this._deps.onTopicChange?.(nextId, prevId);
    this.refreshHeader();
  }

  adoptTopicId(id: string): void {
    if (this._disposed || this._topicId || !id) return;
    this._topicId = id;
    this.els.root.dataset.topicId = id;
    this._transcript?.banners.adoptTopic(id);
    this.refreshHeader();
  }

  refreshHeader(): void {
    if (this._disposed) return;
    const topic = this._topicId ? this._deps.getTopicInfo(this._topicId) : undefined;
    const title = topic?.title || tr('common.untitled');
    this._panelCtx?.api.setTitle(title);
    this._header?.refresh(topic, this._streamState);
    this._quick?.refresh(topic);
    this._syncFromRows();
    this._syncTabActions(topic);
    const running = Boolean(topic?.running);
    this.els.typingEl.hidden = !running;
    this._syncStopButton(running);
    this.els.composerForm.classList.toggle('is-running', running);
    this._transcript?.syncRewindButtons?.(running || Boolean(topic?.asking));
    this._syncStatusRow(topic?.dir, topic?.live, topic?.agent?.harness);
  }

  private _syncStopButton(running: boolean): void {
    const below = !running && Boolean(this._topicId && this._deps.hasTurnsBelow?.(this._topicId));
    this.els.stopBtn.hidden = !running && !below;
    this.els.stopBtn.title = tr(below ? 'composer.stopSubTitle' : 'composer.stopTitle');
  }

  /** What is drawn from the topic rows rather than from the stream: the cards under the log. */
  private _syncFromRows(): void {
    this._transcript?.decision.sync();
  }

  // The tab strip carries the topic's tools wherever it shows; the header row is hidden there (workbench.css).
  private _syncTabActions(topic: TopicInfo | undefined): void {
    const api = this._panelCtx?.api;
    if (!api?.setActions) return;
    const tools = topic && this._deps.getTopicTools ? this._deps.getTopicTools(topic) : [];
    const topicId = topic?.id ?? '';
    api.setActions(
      tools.map((tool) => ({
        id: tool.id,
        title: tool.title,
        icon: this._resolveIcon(tool.icon),
        active: Boolean(tool.active),
        badge: tool.badge ?? null,
        ...(tool.danger ? { danger: true } : {}),
        disabledReason: tool.disabledReason,
        hint: tool.hint,
        run: () => this._deps.onToggleTopicTool?.(tool.id, topicId),
      })),
    );
  }

  private _syncStatusRow(
    dir: { readonly name?: string; readonly path?: string } | undefined,
    live: boolean | undefined,
    harness: string | undefined,
  ): void {
    const full = dir?.path || dir?.name || '';
    const name = dir?.name || lastFolder(full);
    this.els.dirNameEl.textContent = name;
    // Its length, for the phone's shrink floor (composer.css), as agentChip does for the agent.
    this.els.dirEl.style.setProperty('--n', String([...name].length));
    this.els.dirFullEl.textContent = full ? tr('status.dirAria', { path: full }) : '';
    this.els.dirEl.title = full;
    this.els.dirEl.hidden = !full;
    this.els.powerBtn.hidden = !live;
    if (harness) {
      this.els.statusRowEl.dataset.harness = harness;
    } else {
      delete this.els.statusRowEl.dataset.harness;
    }
  }

  setStreamState(state: TopicStreamState): void {
    if (this._disposed || this._streamState === state) return;
    this._streamState = state;
    this.refreshHeader();
  }

  openTitleMenu(): void {
    if (this._disposed) return;
    this._header?.openMenu();
  }

  insertIntoComposer(text: string): void {
    if (this._disposed || !text) return;
    const current = this.els.input.value;
    const sep = current && !/\s$/.test(current) ? '\n' : '';
    this._fillComposer(`${current}${sep}${text}`);
  }

  startAside(): void {
    if (this._disposed) return;
    const current = this.els.input.value;
    this._fillComposer(/^\/btw(\s|$)/.test(current) ? current : `/btw ${current}`);
  }

  private _fillComposer(value: string): void {
    const input = this.els.input;
    input.value = value;
    const end = input.value.length;
    try {
      input.setSelectionRange(end, end);
    } catch {
      // Ignore selection errors when textarea is detached.
    }
    if (this._composer) {
      this._composer.grow();
      this._composer.suggest();
      if (this._topicId) this._composer.stashDraft(this._topicId);
    } else {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    focusSafely(input);
  }

  async openModelQuickPick(optId: string | null = null): Promise<boolean> {
    const adapter = this._deps.quickPick;
    const topicId = this._topicId;
    if (this._disposed || !adapter || !topicId) return false;
    this._closeQuickPick();

    if (optId) {
      if (!adapter.listOptionChoices || !adapter.selectOption) return false;
      const result = await adapter.listOptionChoices(topicId, optId);
      const items: QuickPickItem<string>[] = result.items.map((o) => ({
        id: o.value,
        label: o.name || o.value,
        description: o.current ? tr('common.on') : o.description,
        data: o.value,
      }));
      const qp = openQuickPick<string>({
        items,
        placeholder: result.title || tr('common.filter'),
        overlays: this._deps.overlays,
        doc: this._doc,
      });
      this._activeQuickPick = qp;
      const picked = await qp.promise;
      if (this._activeQuickPick === qp) this._activeQuickPick = null;
      if (picked?.data !== undefined) {
        await adapter.selectOption(topicId, optId, picked.data);
      }
      return true;
    }

    if (!adapter.listModels || !adapter.selectModel) return false;
    const models = await adapter.listModels(topicId);
    const items: QuickPickItem<string>[] = models.map((m) => ({
      id: m.value,
      label: m.value,
      description: m.name && m.name !== m.value ? m.name : undefined,
      detail: m.configured ? tr('chat.defaultTag') : undefined,
      data: m.value,
    }));
    const qp = openQuickPick<string>({
      items,
      placeholder: tr('modelPop.filterModels'),
      overlays: this._deps.overlays,
      doc: this._doc,
    });
    this._activeQuickPick = qp;
    const picked = await qp.promise;
    if (this._activeQuickPick === qp) this._activeQuickPick = null;
    if (picked?.data !== undefined) {
      await adapter.selectModel(topicId, picked.data);
    }
    return true;
  }

  focus(): void {
    if (this._disposed || this._transcript?.forms?.holdsFocus()) return;
    focusSafely(this.els.input);
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    if (this._topicId) {
      this._composer?.stashDraft(this._topicId);
    }
    this._deps.onDispose?.(this);
    this._closeQuickPick();
    this._menuSelectionSub.dispose();
    this._messageMenu?.dispose();
    this._messageMenu = null;
    this._selectionBubble?.dispose();
    this._selectionBubble = null;
    this._header?.dispose();
    this._header = null;
    this._quick?.dispose();
    this._quick = null;
    this._transcript?.dispose();
    this._transcript = null;
    this._status?.dispose();
    this._status = null;
    this._composer?.dispose();
    this._composer = null;
    this._listeners.dispose();
    this.element.remove();
  }

  private _resolveIcon(name: string): string {
    if (name.startsWith('<svg')) return name;
    const resolved = this._deps.resolveIcon?.(name);
    if (resolved) return resolved;
    const map = this._icons as unknown as Readonly<Record<string, string | undefined>>;
    return map[name] ?? '';
  }

  private _initSubControllers(): void {
    const getTopicId = (): string => this._topicId;
    const factories = this._deps.controllers;

    if (factories?.createTranscript) {
      this._transcript = factories.createTranscript(this.els, getTopicId);
    } else if (this._deps.transcriptDeps) {
      const baseDeps = this._deps.transcriptDeps(this.els, getTopicId);
      this._transcript = createTranscriptController({
        ...baseDeps,
        quoteToComposer: baseDeps.quoteToComposer ?? ((text) => this.insertIntoComposer(text)),
        openMessageMenu: baseDeps.openMessageMenu ?? ((key, anchor) => this._openMessageMenuFromAnchor(key, anchor)),
        onRewindMessage:
          baseDeps.onRewindMessage ??
          (this._deps.onRewindMessage
            ? (turn) => this._deps.onRewindMessage!(this._topicId, turn)
            : undefined),
        openTurnDiffSideBySide:
          baseDeps.openTurnDiffSideBySide ??
          (this._deps.onOpenTurnDiffSideBySide
            ? (turn) => this._deps.onOpenTurnDiffSideBySide!(this._topicId, turn, this._panelCtx?.id)
            : undefined),
        canOpenSideDiff: baseDeps.canOpenSideDiff ?? this._deps.canOpenSideDiff,
      });
      this._transcript.attachEvents(this._doc);
    }

    if (factories?.createStatus) {
      this._status = factories.createStatus(this.els, getTopicId);
    } else if (this._deps.statusDeps) {
      this._status = createTopicStatusController(this._deps.statusDeps(this.els, getTopicId));
      this._status.attach();
    }

    if (factories?.createComposer) {
      this._composer = factories.createComposer(this.els, getTopicId);
    } else if (this._deps.composerDeps) {
      this._composer = createComposerController(this._deps.composerDeps(this.els, getTopicId));
      this._composer.attach();
    }
  }

  private _wireQuickPickInterception(): void {
    if (!this._deps.quickPick) return;
    const onClick = (ev: MouseEvent): void => {
      const target = ev.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.st-perm')) return;
      const optBtn = target.closest<HTMLButtonElement>('.st-opt');
      if (optBtn && !optBtn.disabled && this._deps.quickPick?.listOptionChoices) {
        const oid = optBtn.getAttribute('data-opt');
        if (!oid) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        void this.openModelQuickPick(oid);
        return;
      }
      if (target.closest('.st-model') && this._deps.quickPick?.listModels) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        void this.openModelQuickPick(null);
      }
    };
    for (const host of [this.els.statusEl, this.els.modelEl]) {
      this._listeners.add(addDisposableListener(host, 'click', onClick, true));
    }
  }

  private _wireMessageContextMenu(): void {
    if (!this._deps.getMessageMenuGroups) return;
    this._messageMenu = createMenu({
      doc: this._doc,
      win: this._win,
      overlays: this._deps.overlays,
      align: 'start',
      className: 'wb-topic-message-menu',
      onClose: () => {
        this._menuSelectionSub.clear();
      },
    });
    this._listeners.add(
      addDisposableListener(this.els.log, 'pointerdown', (ev: PointerEvent) => {
        if (ev.pointerType === 'touch') {
          this._lastPointerType = 'touch';
          this._lastTouchTime = Date.now();
          if (typeof ev.pointerId === 'number') this._activeTouchIds.add(ev.pointerId);
        } else if (ev.pointerType) {
          this._lastPointerType = ev.pointerType;
          this._lastTouchTime = 0;
        }
      }),
    );
    const onTouchPointerEnd = (ev: PointerEvent): void => {
      if (ev.pointerType !== 'touch') return;
      // Android Chrome fires pointercancel right before long-press contextmenu; keep timestamp fresh.
      this._lastTouchTime = Date.now();
      if (typeof ev.pointerId === 'number') this._activeTouchIds.delete(ev.pointerId);
    };
    this._listeners.add(addDisposableListener(this.els.log, 'pointerup', onTouchPointerEnd));
    this._listeners.add(addDisposableListener(this.els.log, 'pointercancel', onTouchPointerEnd));
    this._listeners.add(
      addDisposableListener(
        this.els.log,
        'touchstart',
        () => {
          this._lastPointerType = 'touch';
          this._lastTouchTime = Date.now();
        },
        { passive: true },
      ),
    );
    const onTouchEnd = (): void => {
      this._lastTouchTime = Date.now();
    };
    this._listeners.add(addDisposableListener(this.els.log, 'touchend', onTouchEnd, { passive: true }));
    this._listeners.add(addDisposableListener(this.els.log, 'touchcancel', onTouchEnd, { passive: true }));
    this._listeners.add(
      addDisposableListener(this.els.log, 'contextmenu', (ev: MouseEvent) => {
        const target = ev.target;
        if (!(target instanceof Element)) return;
        const msgEl = target.closest<HTMLElement>('[data-k]');
        // A field's own menu is the one with Paste.
        if (!msgEl || target.closest('input, textarea')) return;
        // A long press belongs to the platform's own text selection; the selection bar and the
        // tap-revealed action bar carry the menu on touch. One on a link is _wireLinkMenus'.
        if (this._isTouchContextMenu(ev)) return;
        const link = target.closest<HTMLAnchorElement>('a[href]') ?? undefined;
        if (this._openMessageMenuForElement(msgEl, { x: ev.clientX, y: ev.clientY }, link)) {
          ev.preventDefault();
        }
      }),
    );
  }

  /** A long press on a link: an app's web view has no menu of its own for one, so no way to copy it. */
  private _wireLinkMenus(): void {
    const getGroups = this._deps.getLinkMenuGroups;
    if (!getGroups) return;
    this._listeners.add(
      new RowMenus({
        container: this.els.log,
        rowSelector: 'a[href]',
        phone: () => Boolean(this._deps.isNarrow?.()),
        fromTouch: (ev) => this._isTouchContextMenu(ev),
        menuFor: (row) => {
          const msgEl = row?.closest<HTMLElement>('[data-k]');
          if (!row || !msgEl) return null;
          const target = this._linkTarget(msgEl, row as HTMLAnchorElement);
          const label = (row.textContent ?? '').trim();
          const href = target.link.href;
          return {
            title: label || href,
            subtitle: label === href ? '' : href,
            entries: buildMessageMenuEntries(getGroups(target), target, (name) => this._resolveIcon(name)),
          };
        },
        overlays: this._deps.overlays,
        doc: this._doc,
      }),
    );
  }

  /** The message as a menu's target, on one of its links. */
  private _linkTarget(msgEl: HTMLElement, link: HTMLAnchorElement): MessageMenuTarget & { readonly link: HTMLAnchorElement } {
    return {
      ...this._messageTarget(msgEl),
      // A reply still streaming is repainted under the open menu, and a click on the old node goes nowhere.
      get link(): HTMLAnchorElement {
        if (link.isConnected) return link;
        return Array.from(msgEl.querySelectorAll<HTMLAnchorElement>('a[href]')).find((a) => a.href === link.href) ?? link;
      },
    };
  }

  private _wireSelectionBubble(): void {
    const getGroups = this._deps.getSelectionMenuGroups;
    if (!getGroups) return;
    this._selectionBubble = createSelectionBubble({
      log: this.els.log,
      doc: this._doc,
      win: this._win,
      ariaLabel: polishLabel('msg.selectionActionsAria'),
      doneIcon: this._icons.check,
      getEntries: (msgEl, selectedText) => {
        const target = { ...this._messageTarget(msgEl), selectedText };
        return buildMessageMenuEntries(getGroups(target), target, (name) => this._resolveIcon(name));
      },
    });
  }

  private _messageTarget(msgEl: HTMLElement): MessageMenuTarget {
    const messageKey = msgEl.getAttribute('data-k') ?? '';
    const msg =
      messageKey && typeof this._transcript?.getMessage === 'function'
        ? this._transcript.getMessage(messageKey)
        : undefined;
    return {
      topicId: this._topicId,
      messageKey,
      text: msg ? extractMessageMarkdown(msg, msgEl) : (msgEl.textContent ?? '').trim(),
      element: msgEl,
      own: Boolean(msg?.own),
      ...(msg?.rewindTurn !== undefined ? { rewindTurn: msg.rewindTurn } : {}),
      isHistory:
        typeof this._transcript?.isHistory === 'function'
          ? this._transcript.isHistory(msg)
          : msgEl.classList.contains('hist'),
    };
  }

  private _isTouchContextMenu(ev: MouseEvent): boolean {
    const pt = (ev as MouseEvent & { readonly pointerType?: string }).pointerType;
    if (pt === 'touch') return true;
    if (pt === 'mouse' || pt === 'pen') return false;
    const sc = (
      ev as MouseEvent & {
        readonly sourceCapabilities?: { readonly firesTouchEvents?: boolean };
      }
    ).sourceCapabilities;
    if (sc?.firesTouchEvents) return true;
    return (
      this._lastPointerType === 'touch' &&
      (this._activeTouchIds.size > 0 || Date.now() - this._lastTouchTime < TOUCH_CONTEXTMENU_WINDOW_MS)
    );
  }

  private _openMessageMenuFromAnchor(key: string, anchor: HTMLElement): void {
    const msgEl =
      anchor.closest<HTMLElement>('[data-k]') ??
      Array.from(this.els.log.children).find(
        (c): c is HTMLElement => c instanceof HTMLElement && c.getAttribute('data-k') === key,
      ) ??
      null;
    if (!msgEl) return;
    this._openMessageMenuForElement(msgEl, anchor);
  }

  private _openMessageMenuForElement(
    msgEl: HTMLElement,
    anchor: HTMLElement | { readonly x: number; readonly y: number },
    link?: HTMLAnchorElement,
  ): boolean {
    if (!this._deps.getMessageMenuGroups || !this._messageMenu) return false;
    this._selectionBubble?.hide();
    let latestSelectedText = extractSelectedMessageText(msgEl, this._win);
    const captureSelection = (): string | undefined => {
      const live = extractSelectedMessageText(msgEl, this._win);
      if (live) latestSelectedText = live;
      return latestSelectedText || undefined;
    };
    const payload: MessageMenuTarget = {
      ...this._messageTarget(msgEl),
      ...(link ? { link } : {}),
      get selectedText(): string | undefined {
        return captureSelection();
      },
    };
    const groups = this._deps.getMessageMenuGroups(payload);
    const entries = buildMessageMenuEntries(groups, payload, (name) => this._resolveIcon(name));
    if (entries.length === 0) return false;
    this._messageMenu.open(anchor, entries);
    const menuSub = new DisposableStore();
    menuSub.add(
      addDisposableListener(this._doc, 'selectionchange', () => {
        const live = extractSelectedMessageText(msgEl, this._win);
        if (live) latestSelectedText = live;
      }),
    );
    menuSub.add(
      addDisposableListener(this._messageMenu.el, 'pointerdown', () => {
        captureSelection();
      }),
    );
    menuSub.add(
      addDisposableListener(
        this._messageMenu.el,
        'touchstart',
        () => {
          captureSelection();
        },
        { passive: true },
      ),
    );
    menuSub.add(
      addDisposableListener(this._messageMenu.el, 'mousedown', (ev: MouseEvent) => {
        captureSelection();
        ev.preventDefault();
      }),
    );
    this._menuSelectionSub.value = menuSub;
    return true;
  }

  private _closeQuickPick(): void {
    if (!this._activeQuickPick) return;
    this._activeQuickPick.dispose();
    this._activeQuickPick = null;
  }
}

export function createTopicEditorPanel(deps: TopicEditorDeps): TopicEditorHandle {
  return new TopicEditorPanel(deps);
}
