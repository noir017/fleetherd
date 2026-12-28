import type { HistoryPanelSession } from '../../../../workbench.js';
import type { WebMessage } from '../../../protocol.js';
import { addDisposableListener } from '../../base/dom.js';
import { DisposableStore } from '../../base/lifecycle.js';
import {
  createActionBar,
  createNotice,
  type ActionBarController,
  type ActionItem,
  type NoticeController,
} from '../../components/index.js';
import { getLocale, t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { text } from '../../services/api.js';
import {
  copyWithFallback,
  defaultMsgMarkup,
  errorMessage,
  formatHistoryRef,
  formatHistoryTime,
  historyAgentClass,
  type HistoryEditorComponent,
  type HistoryEditorInput,
  type HistoryPanelInitContext,
  type HistoryPluginDeps,
  type HistoryReadResponse,
  normalizeHistoryEditorInput,
  readOnlySentence,
  resolveHistoryIcons,
} from './helpers.js';

export interface HistoryEditorInstance extends HistoryEditorComponent {
  readonly sessionId: string | null;
  refreshReadOnly(): void;
  refreshLocale(): void;
  getMessage(key: string): WebMessage | undefined;
  repaintMessage(key: string): void;
}

const SEARCH_HIT_CLASS = 'fh-search-hit';
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'MARK']);
const TERM_WORD_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}]+|[\p{L}\p{N}_]+/gu;

interface RunFindOptions {
  readonly targetMessage?: number;
  readonly splitTerms?: boolean;
}

function clearMarks(container: HTMLElement): void {
  const marks = container.querySelectorAll(`mark.${SEARCH_HIT_CLASS}`);
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(container.ownerDocument.createTextNode(mark.textContent ?? ''), mark);
    parent.normalize();
  }
}

function collectHighlightRoots(container: HTMLElement): HTMLElement[] {
  const msgs = Array.from(container.querySelectorAll<HTMLElement>('[data-k]'));
  return msgs.length > 0 ? msgs : [container];
}

function splitSearchTerms(query: string): string[] {
  const unique = [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))];
  return unique.sort((a, b) => b.length - a.length);
}

function refineTermsForText(terms: readonly string[], lowerText: string): string[] {
  const out: string[] = [];
  for (const term of terms) {
    if (lowerText.includes(term)) {
      out.push(term);
      continue;
    }
    const words = term.match(TERM_WORD_RE);
    if (words && words.length > 0) out.push(...words);
    else out.push(term);
  }
  return [...new Set(out)].sort((a, b) => b.length - a.length);
}

function findNextTermMatch(lower: string, terms: readonly string[], pos: number): { idx: number; len: number } | null {
  let best: { idx: number; len: number } | null = null;
  for (const term of terms) {
    const idx = lower.indexOf(term, pos);
    if (idx < 0) continue;
    if (!best || idx < best.idx || (idx === best.idx && term.length > best.len)) {
      best = { idx, len: term.length };
    }
  }
  return best;
}

function highlightTextNode(textNode: Text, terms: readonly string[], doc: Document): HTMLElement[] {
  const raw = textNode.nodeValue ?? '';
  const lower = raw.toLowerCase();
  if (!findNextTermMatch(lower, terms, 0)) return [];
  let pos = 0;
  const marks: HTMLElement[] = [];
  const frag = doc.createDocumentFragment();
  while (pos < raw.length) {
    const hit = findNextTermMatch(lower, terms, pos);
    if (!hit) {
      frag.appendChild(doc.createTextNode(raw.slice(pos)));
      break;
    }
    if (hit.idx > pos) frag.appendChild(doc.createTextNode(raw.slice(pos, hit.idx)));
    const mark = doc.createElement('mark');
    mark.className = SEARCH_HIT_CLASS;
    mark.textContent = raw.slice(hit.idx, hit.idx + hit.len);
    frag.appendChild(mark);
    marks.push(mark);
    pos = hit.idx + hit.len;
  }
  textNode.parentNode?.replaceChild(frag, textNode);
  return marks;
}

function highlightMatches(container: HTMLElement, query: string, splitTerms = false): HTMLElement[] {
  clearMarks(container);
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const doc = container.ownerDocument;
  const allNodes: Text[] = [];
  for (const root of collectHighlightRoots(container)) {
    const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    let node = walker.nextNode();
    while (node) {
      const parentTag = node.parentElement?.tagName;
      if ((!parentTag || !SKIP_TAGS.has(parentTag)) && node.nodeValue) {
        allNodes.push(node as Text);
      }
      node = walker.nextNode();
    }
  }
  let terms = splitTerms ? splitSearchTerms(needle) : [needle];
  if (splitTerms && allNodes.length > 0) {
    const combined = allNodes.map((n) => (n.nodeValue ?? '').toLowerCase()).join('\n');
    if (terms.some((t) => !combined.includes(t))) {
      terms = refineTermsForText(terms, combined);
    }
  }
  const marks: HTMLElement[] = [];
  for (const textNode of allNodes) {
    marks.push(...highlightTextNode(textNode, terms, doc));
  }
  return marks;
}

function formatMatchCount(current: number, total: number, hasQuery: boolean): string {
  const zh = getLocale() === 'zh-CN';
  if (total === 0) {
    if (!hasQuery) return '';
    return zh ? '0/0 处' : '0 / 0';
  }
  return zh ? `第 ${current}/${total} 处` : `${current} / ${total}`;
}

class HistoryEditorPanel implements HistoryEditorInstance {
  readonly element: HTMLElement;
  private readonly doc: Document;
  private readonly headTitleEl: HTMLElement;
  private readonly headPillEl: HTMLElement;
  private readonly findInput: HTMLInputElement;
  private readonly findCount: HTMLElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly clearFindBtn: HTMLButtonElement;
  private readonly noteHost: HTMLElement;
  private readonly logEl: HTMLElement;
  private readonly roNotice: NoticeController;
  private readonly actionBar: ActionBarController;
  private readonly listeners = new DisposableStore();
  private noteNotice: NoticeController | null = null;
  private panelCtx: HistoryPanelInitContext | null = null;
  private currentInput: HistoryEditorInput | null = null;
  private session: HistoryPanelSession | null = null;
  private msgData: Record<string, WebMessage> = {};
  private msgEls: Record<string, Element> = {};
  private matches: HTMLElement[] = [];
  private matchIndex = -1;
  private findSplitTerms = false;
  private seq = 0;
  private disposed = false;
  private copyFeedback: 'idle' | 'ok' | 'err' = 'idle';
  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly ctx: PluginContext,
    private readonly deps: HistoryPluginDeps,
    private readonly onDispose: (inst: HistoryEditorInstance) => void,
  ) {
    this.doc = deps.doc ?? document;
    this.element = this.doc.createElement('div');
    this.element.className = 'wb-history-editor';
    this.element.setAttribute('aria-label', tr('history.recordedAria'));

    const headBar = this.doc.createElement('div');
    headBar.className = 'wb-history-head';
    this.headTitleEl = this.doc.createElement('span');
    this.headTitleEl.className = 'wb-history-head-title';
    this.headTitleEl.textContent = tr('sidebar.history');
    this.headPillEl = this.doc.createElement('span');
    this.headPillEl.className = 'wb-history-pill';
    this.headPillEl.textContent = tr('history.readOnlyTag');
    const headSpacer = this.doc.createElement('span');
    headSpacer.className = 'wb-history-spacer';
    headBar.append(this.headTitleEl, this.headPillEl, headSpacer);

    const findBar = this.doc.createElement('div');
    findBar.className = 'wb-history-find';
    this.findInput = this.doc.createElement('input');
    this.findInput.type = 'text';
    this.findInput.className = 'fh-input wb-history-find-input';
    this.findInput.placeholder = tr('common.search');
    this.findInput.setAttribute('aria-label', tr('common.search'));
    this.findCount = this.doc.createElement('span');
    this.findCount.className = 'wb-history-find-count';

    const icons = resolveHistoryIcons(deps);
    this.prevBtn = this.makeIconBtn('wb-history-find-prev', tr('common.prev'), icons.arrowUp, true);
    this.nextBtn = this.makeIconBtn('wb-history-find-next', tr('common.next'), icons.arrowDown, true);
    this.clearFindBtn = this.makeIconBtn('wb-history-find-clear', tr('common.clearSearch'), icons.cross, false);
    this.clearFindBtn.hidden = true;
    findBar.append(this.findInput, this.findCount, this.prevBtn, this.nextBtn, this.clearFindBtn);

    this.noteHost = this.doc.createElement('div');
    this.noteHost.className = 'wb-history-note';
    this.noteHost.hidden = true;
    this.logEl = this.doc.createElement('div');
    this.logEl.className = 'wb-history-log';

    const bannerHost = this.doc.createElement('div');
    bannerHost.className = 'wb-history-ro-bar';
    const actionsHost = this.doc.createElement('div');
    actionsHost.className = 'wb-history-ro-actions';
    const footWrap = this.doc.createElement('div');
    footWrap.className = 'wb-history-foot';
    const footCol = this.doc.createElement('div');
    footCol.className = 'wb-history-col';
    const topBar = this.doc.createElement('div');
    topBar.className = 'wb-history-top';
    topBar.append(bannerHost, actionsHost);
    footCol.appendChild(topBar);
    footWrap.appendChild(footCol);
    this.element.append(headBar, findBar, this.noteHost, this.logEl, footWrap);

    this.roNotice = createNotice(
      { tone: 'info', title: tr('history.readOnlyTag'), message: tr('history.roLibrary') },
      this.doc,
    );
    bannerHost.appendChild(this.roNotice.el);
    this.actionBar = createActionBar(
      { items: this.buildActions(), compact: true, ariaLabel: tr('history.readOnlyTag') },
      this.doc,
    );
    actionsHost.appendChild(this.actionBar.el);
    this.bindEvents();
  }

  get sessionId(): string | null {
    return this.currentInput?.id ?? null;
  }

  private makeIconBtn(cls: string, label: string, iconSvg: string, disabled: boolean): HTMLButtonElement {
    const btn = this.doc.createElement('button');
    btn.type = 'button';
    btn.className = `fh-btn fh-btn--ghost fh-btn--icon ${cls}`;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.disabled = disabled;
    btn.innerHTML = iconSvg;
    return btn;
  }

  private topicExists(topicId: string): boolean {
    return Boolean(topicId) && this.ctx.topics.list().some((t) => t.id === topicId);
  }

  private bindEvents(): void {
    this.listeners.add(addDisposableListener(this.findInput, 'input', () => this.runFind(this.findInput.value)));
    this.listeners.add(
      addDisposableListener(this.findInput, 'keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          if (this.matches.length) this.stepMatch(e.shiftKey ? -1 : 1);
          else this.runFind(this.findInput.value);
        } else if (e.key === 'Escape' && this.findInput.value) {
          e.preventDefault();
          this.findInput.value = '';
          this.runFind('');
        }
      }),
    );
    this.listeners.add(addDisposableListener(this.prevBtn, 'click', () => this.stepMatch(-1)));
    this.listeners.add(addDisposableListener(this.nextBtn, 'click', () => this.stepMatch(1)));
    this.listeners.add(
      addDisposableListener(this.clearFindBtn, 'click', () => {
        this.findInput.value = '';
        this.runFind('');
        this.findInput.focus();
      }),
    );
    this.listeners.add(
      addDisposableListener(this.element, 'keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          this.findInput.focus();
          this.findInput.select();
        }
      }),
    );
    this.listeners.add(addDisposableListener(this.logEl, 'click', (e) => this.handleLogClick(e)));
  }

  private handleLogClick(e: MouseEvent): void {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const shot = target.closest('img.shot');
    if (shot) {
      this.deps.openShot?.(shot);
      return;
    }
    const go = target.closest('a[data-goto]');
    if (go) {
      e.preventDefault();
      const goId = go.getAttribute('data-goto');
      if (goId && this.topicExists(goId)) this.ctx.topics.open(goId);
      return;
    }
    const all = target.closest('[data-tl-all]');
    if (all) {
      this.deps.toggleAll?.(all.getAttribute('data-tl-all'));
      return;
    }
    const line = target.closest('.tl');
    if (line) this.deps.toggleLine?.(line);
  }

  private buildActions(): ActionItem[] {
    const ic = resolveHistoryIcons(this.deps);
    const items: ActionItem[] = [];
    if (this.session) {
      const ref = formatHistoryRef(this.session.title, this.session.id);
      const copyLabel =
        this.copyFeedback === 'ok'
          ? tr('common.copied')
          : this.copyFeedback === 'err'
            ? tr('common.copyFailed')
            : tr('topic.copyRef');
      items.push({
        id: 'copy-ref',
        icon: this.copyFeedback === 'ok' ? ic.check : this.copyFeedback === 'err' ? ic.cross : ic.copy,
        label: copyLabel,
        title: tr('topic.copyRefWith', { ref }),
        variant: 'secondary',
        onClick: () => this.copyReference(ref),
      });
      if (this.session.topic && this.topicExists(this.session.topic)) {
        const targetTopic = this.session.topic;
        items.push({
          id: 'open-topic',
          label: tr('history.openTopic'),
          variant: 'primary',
          onClick: () => this.ctx.topics.open(targetTopic),
        });
      }
    }
    items.push({
      id: 'back',
      icon: ic.chevronLeft,
      label: tr('common.back'),
      title: tr('history.closeTitle'),
      variant: 'secondary',
      onClick: () => {
        const closedId = this.currentInput?.id ?? '';
        this.panelCtx?.api.close();
        this.deps.onCloseEditor?.(closedId);
      },
    });
    return items;
  }

  private copyReference(ref: string): void {
    copyWithFallback(ref, this.deps, (ok) => {
      if (this.disposed) return;
      this.copyFeedback = ok ? 'ok' : 'err';
      this.actionBar.update(this.buildActions());
      if (this.copyTimer !== null) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        this.copyTimer = null;
        if (this.disposed) return;
        this.copyFeedback = 'idle';
        this.actionBar.update(this.buildActions());
      }, 1500);
    });
  }

  private setNote(note: string | undefined): void {
    if (!note) {
      this.noteHost.hidden = true;
      this.noteNotice?.dispose();
      this.noteNotice = null;
      return;
    }
    this.noteHost.hidden = false;
    if (!this.noteNotice) {
      this.noteNotice = createNotice({ tone: 'warn', message: note }, this.doc);
      this.noteHost.replaceChildren(this.noteNotice.el);
    } else {
      this.noteNotice.update({ tone: 'warn', message: note });
    }
  }

  private focusMatch(index: number): void {
    for (const m of this.matches) m.classList.remove('is-current');
    if (this.matches.length === 0) {
      this.matchIndex = -1;
      this.findCount.textContent = formatMatchCount(0, 0, Boolean(this.findInput.value.trim()));
      this.prevBtn.disabled = true;
      this.nextBtn.disabled = true;
      return;
    }
    this.matchIndex = ((index % this.matches.length) + this.matches.length) % this.matches.length;
    const target = this.matches[this.matchIndex];
    if (target) {
      target.classList.add('is-current');
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
    }
    this.findCount.textContent = formatMatchCount(this.matchIndex + 1, this.matches.length, true);
    this.prevBtn.disabled = false;
    this.nextBtn.disabled = false;
  }

  private stepMatch(delta: 1 | -1): void {
    if (this.matchIndex < 0) {
      this.focusMatch(delta > 0 ? 0 : this.matches.length - 1);
      return;
    }
    this.focusMatch(this.matchIndex + delta);
  }

  private syncUnfocusedMatches(): void {
    for (const m of this.matches) m.classList.remove('is-current');
    this.matchIndex = -1;
    const hasQuery = Boolean(this.findInput.value.trim());
    this.findCount.textContent = formatMatchCount(0, this.matches.length, hasQuery);
    const disabled = this.matches.length === 0;
    this.prevBtn.disabled = disabled;
    this.nextBtn.disabled = disabled;
  }

  private runFind(query: string, opts: RunFindOptions = {}): void {
    this.clearFindBtn.hidden = !query;
    this.findSplitTerms = Boolean(opts.splitTerms);
    this.matches = highlightMatches(this.logEl, query, this.findSplitTerms);
    if (opts.targetMessage !== undefined) {
      const targetEl = this.msgEls[`h:h${opts.targetMessage}`];
      if (!targetEl) {
        this.syncUnfocusedMatches();
        return;
      }
      const idx = this.matches.findIndex((m) => targetEl.contains(m));
      if (idx >= 0) {
        this.focusMatch(idx);
      } else {
        this.syncUnfocusedMatches();
        if (typeof targetEl.scrollIntoView === 'function') targetEl.scrollIntoView({ block: 'center' });
      }
      return;
    }
    this.focusMatch(0);
  }

  private titleOf(s: HistoryPanelSession): string {
    return s.title || this.currentInput?.title || tr('history.untitled');
  }

  private paintRead(res: HistoryReadResponse, initialQuery?: string, initialMessage?: number): void {
    const s = (res.session ?? {}) as HistoryPanelSession;
    const title = this.titleOf(s);
    this.session = s;
    this.headTitleEl.textContent = title;
    this.panelCtx?.api.setTitle(title);

    const count = s.messages || 0;
    const agentBadge = s.agent ? `<span class="${historyAgentClass(s.agent)}">${text(s.agent)}</span>` : '';
    const meta = [
      s.platform || tr('history.unknown'),
      tr(count === 1 ? 'sched.msgOne' : 'sched.msgMany', { count }),
      formatHistoryTime(s.lastAt),
      `#${s.id}`,
    ];
    let h =
      `<div class="wb-history-col"><div class="lib-head"><div class="hist-meta">${agentBadge}${text(meta.join(' · '))}</div>` +
      (s.key ? `<div class="hist-meta hist-key">${text(s.key)}</div>` : '') +
      `</div>`;
    const list = res.messages ?? [];
    const renderMsg = this.deps.msgMarkup ?? ((k: string, m: WebMessage) => defaultMsgMarkup(k, m));
    this.msgData = {};
    this.msgEls = {};
    for (const msg of list) {
      const key = `h:${msg.id}`;
      this.msgData[key] = msg;
      const out = renderMsg(key, msg, false);
      h += `<div class="${out.cls}" data-k="${text(key)}">${out.h}</div>`;
    }
    if (!list.length) h += `<div class="empty">${text(tr('history.noMessages'))}</div>`;
    h += '</div>';
    this.logEl.innerHTML = h;
    this.deps.codeBlocks?.(this.logEl);
    for (const node of this.logEl.querySelectorAll('[data-k]')) {
      const k = node.getAttribute('data-k');
      if (k) this.msgEls[k] = node;
    }
    this.setNote(res.note);
    this.refreshReadOnly();

    const searchQ = (initialQuery ?? this.findInput.value).trim();
    if (searchQ) {
      this.findInput.value = searchQ;
      this.runFind(searchQ, {
        targetMessage: initialMessage,
        splitTerms: initialMessage !== undefined,
      });
    } else if (initialMessage !== undefined) {
      this.runFind('', { targetMessage: initialMessage });
    } else {
      this.matches = [];
      this.matchIndex = -1;
      this.findSplitTerms = false;
      this.findCount.textContent = '';
      this.prevBtn.disabled = true;
      this.nextBtn.disabled = true;
      this.logEl.scrollTop = this.logEl.scrollHeight;
    }
  }

  private paintFailure(msg: string): void {
    this.session = null;
    this.logEl.innerHTML = `<div class="hist-note bad">${text(msg)}</div>`;
    this.roNotice.update({ tone: 'err', title: tr('history.readOnlyTag'), message: tr('history.roFailed') });
    this.actionBar.update(this.buildActions());
  }

  private loadSession(input: HistoryEditorInput): void {
    const mySeq = ++this.seq;
    this.currentInput = input;
    this.session = null;
    this.msgData = {};
    this.msgEls = {};
    this.matches = [];
    this.matchIndex = -1;
    this.deps.forgetOpenedPrefix?.('h:');
    this.setNote(undefined);
    if (input.title) {
      this.headTitleEl.textContent = input.title;
      this.panelCtx?.api.setTitle(input.title);
    }
    this.roNotice.update({ tone: 'info', title: tr('history.readOnlyTag'), message: tr('history.roLibrary') });
    this.actionBar.update(this.buildActions());
    this.logEl.innerHTML = `<div class="empty">${text(tr('common.loading'))}</div>`;

    void this.read(input).then(
      (res) => {
        if (this.disposed || mySeq !== this.seq) return;
        if (!res || res.error) {
          this.paintFailure(res?.error || tr('history.readConvDefault'));
          return;
        }
        if (input.topic && res.session) this.currentInput = { ...input, id: String(res.session.id) };
        this.paintRead(res, input.query, input.message);
      },
      (err: unknown) => {
        if (this.disposed || mySeq !== this.seq) return;
        const none = input.topic && (err as { status?: unknown } | null)?.status === 404;
        this.paintFailure(none ? tr('history.topicGone') : tr('history.readConvFailed', { err: errorMessage(err) }));
      },
    );
  }

  private read({ id, topic }: HistoryEditorInput): Promise<HistoryReadResponse> {
    if (topic && this.deps.readTopic) return this.deps.readTopic(topic);
    return this.ctx.api.get(`/api/history/read?${topic ? `topic=${encodeURIComponent(topic)}` : `id=${encodeURIComponent(id)}`}`);
  }

  init(params: unknown, initCtx: HistoryPanelInitContext): void {
    this.panelCtx = initCtx;
    const parsed = normalizeHistoryEditorInput(params);
    if (parsed) this.loadSession(parsed);
    else this.paintFailure(tr('history.readConvDefault'));
  }

  update(params: unknown): void {
    const parsed = normalizeHistoryEditorInput(params);
    if (!parsed) return;
    const now = this.currentInput;
    if (now && this.session && (parsed.topic ? parsed.topic === now.topic : parsed.id === now.id)) {
      this.currentInput = {
        ...now,
        id: now.id || parsed.id,
        ...(parsed.topic ? { topic: parsed.topic } : {}),
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        ...(parsed.query !== undefined ? { query: parsed.query } : {}),
        ...(parsed.message !== undefined ? { message: parsed.message } : {}),
      };
      if (parsed.query !== undefined) {
        this.findInput.value = parsed.query;
        this.runFind(parsed.query, {
          targetMessage: parsed.message,
          splitTerms: parsed.message !== undefined,
        });
      } else if (parsed.message !== undefined) {
        this.runFind(this.findInput.value, {
          targetMessage: parsed.message,
          splitTerms: Boolean(this.findInput.value.trim()),
        });
      }
      // Opening it again named the tab after what it was opened by.
      this.panelCtx?.api.setTitle(this.titleOf(this.session));
      return;
    }
    this.loadSession(parsed);
  }

  focus(): void {
    this.findInput.focus();
  }

  refreshReadOnly(): void {
    if (this.disposed) return;
    if (this.session) {
      const here = Boolean(this.session.topic) && this.topicExists(this.session.topic ?? '');
      this.roNotice.update({
        tone: 'info',
        title: tr('history.readOnlyTag'),
        message: readOnlySentence(this.session, here),
      });
    }
    this.actionBar.update(this.buildActions());
  }

  refreshLocale(): void {
    this.element.setAttribute('aria-label', tr('history.recordedAria'));
    this.headPillEl.textContent = tr('history.readOnlyTag');
    this.findInput.placeholder = tr('common.search');
    this.findInput.setAttribute('aria-label', tr('common.search'));
    this.prevBtn.title = tr('common.prev');
    this.prevBtn.setAttribute('aria-label', tr('common.prev'));
    this.nextBtn.title = tr('common.next');
    this.nextBtn.setAttribute('aria-label', tr('common.next'));
    this.clearFindBtn.title = tr('common.clearSearch');
    this.clearFindBtn.setAttribute('aria-label', tr('common.clearSearch'));
    this.findCount.textContent = formatMatchCount(
      this.matchIndex >= 0 ? this.matchIndex + 1 : 0,
      this.matches.length,
      Boolean(this.findInput.value.trim()),
    );
    this.refreshReadOnly();
  }

  getMessage(key: string): WebMessage | undefined {
    return this.msgData[key];
  }

  repaintMessage(key: string): void {
    const msg = this.msgData[key];
    const el = this.msgEls[key];
    if (!msg || !el) return;
    const renderMsg = this.deps.msgMarkup ?? ((k: string, m: WebMessage) => defaultMsgMarkup(k, m));
    const out = renderMsg(key, msg, false);
    el.className = out.cls;
    el.innerHTML = out.h;
    this.deps.codeBlocks?.(el);
    if (this.findInput.value.trim()) {
      const prevIdx = this.matchIndex;
      this.matches = highlightMatches(this.logEl, this.findInput.value, this.findSplitTerms);
      if (prevIdx >= 0) this.focusMatch(prevIdx);
      else this.syncUnfocusedMatches();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.seq++;
    if (this.copyTimer !== null) {
      clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.deps.forgetOpenedPrefix?.('h:');
    this.roNotice.dispose();
    this.noteNotice?.dispose();
    this.actionBar.dispose();
    this.listeners.dispose();
    this.element.remove();
    this.onDispose(this);
  }
}

export function createHistoryEditor(
  ctx: PluginContext,
  deps: HistoryPluginDeps,
  onDispose: (inst: HistoryEditorInstance) => void,
): HistoryEditorInstance {
  return new HistoryEditorPanel(ctx, deps, onDispose);
}
