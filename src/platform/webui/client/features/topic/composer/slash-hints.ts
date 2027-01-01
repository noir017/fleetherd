import { addDisposableListener } from '../../../base/dom.js';
import { DisposableStore, type Disposable } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { SlashCommand } from './types.js';

let nextHintsId = 0;

function isComposingEvent(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

function highlightCommandName(name: string, query: string): string {
  if (!query) return text(name);
  const idx = name.toLowerCase().indexOf(query);
  if (idx < 0) return text(name);
  const before = name.slice(0, idx);
  const match = name.slice(idx, idx + query.length);
  const after = name.slice(idx + query.length);
  return `${text(before)}<mark class="sh-mark">${text(match)}</mark>${text(after)}`;
}

export function findArgCommand(value: string, commands: readonly SlashCommand[]): SlashCommand | null {
  if (value.charAt(0) !== '/' || value.charAt(value.length - 1) !== ' ') return null;
  const name = value.slice(1, -1);
  for (const cmd of commands) {
    if (cmd.name === name && cmd.options && cmd.options.length > 0) return cmd;
  }
  return null;
}

export function filterSlashCommands(
  value: string,
  commands: readonly SlashCommand[],
  limit?: number,
): SlashCommand[] {
  if (value.charAt(0) !== '/' || value.indexOf(' ') >= 0 || value.indexOf('\n') >= 0) return [];
  const query = value.slice(1).toLowerCase();
  if (!query) return limit === undefined ? [...commands] : commands.slice(0, limit);
  const exact: SlashCommand[] = [];
  const prefix: SlashCommand[] = [];
  const middle: SlashCommand[] = [];
  for (const cmd of commands) {
    const lower = cmd.name.toLowerCase();
    if (lower === query) exact.push(cmd);
    else if (lower.startsWith(query)) prefix.push(cmd);
    else if (lower.includes(query)) middle.push(cmd);
  }
  const merged = [...exact, ...prefix, ...middle];
  return limit === undefined ? merged : merged.slice(0, limit);
}

export function renderSlashHintsHtml(
  value: string,
  commands: readonly SlashCommand[],
  activeIndex = 0,
  idPrefix = 'hints',
): string {
  const picked = findArgCommand(value, commands);
  const firstOpt = picked?.options?.[0];
  if (picked && firstOpt) {
    const desc = picked.description ? `<span class="sh-desc">${text(picked.description)}</span>` : '';
    return `<div class="arg-hint"><span class="sh-name"><b>/${text(picked.name)} &lt;${text(firstOpt.name)}&gt;</b></span>${desc}</div>`;
  }
  const hits = filterSlashCommands(value, commands);
  if (!hits.length) return '';
  const query = value.slice(1).toLowerCase();
  const clamped = activeIndex >= 0 && activeIndex < hits.length ? activeIndex : 0;
  let html = '';
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i]!;
    const active = i === clamped;
    const optId = `${text(idPrefix)}-opt-${i}`;
    const desc = hit.description ? `<span class="sh-desc">${text(hit.description)}</span>` : '';
    html +=
      `<button type="button" class="sh-item${active ? ' is-active' : ''}" role="option" id="${optId}" ` +
      `tabindex="-1" aria-selected="${active ? 'true' : 'false'}" data-cmd="${text(hit.name)}" data-idx="${i}">` +
      `<span class="sh-name">/${highlightCommandName(hit.name, query)}</span>${desc}</button>`;
  }
  return html;
}

export interface SlashHintsDeps {
  readonly input: HTMLTextAreaElement;
  readonly hints: HTMLElement;
  readonly onPick: () => void;
}

export interface SlashHintsController {
  setCommands(list: readonly SlashCommand[]): void;
  suggest(): void;
  isOpen(): boolean;
  close(): void;
  attach(): Disposable;
}

class SlashHintsControllerImpl implements SlashHintsController {
  private commands: readonly SlashCommand[] = [];
  private hits: SlashCommand[] = [];
  private activeIndex = 0;
  private lastValue = '';
  private isList = false;
  private readonly hintsId: string;

  constructor(private readonly deps: SlashHintsDeps) {
    this.hintsId = deps.hints.id || (deps.hints.id = `hints-${++nextHintsId}`);
    deps.input.setAttribute('aria-controls', this.hintsId);
    deps.input.setAttribute('aria-expanded', 'false');
  }

  setCommands(list: readonly SlashCommand[]): void {
    this.commands = list;
  }

  isOpen(): boolean {
    return !this.deps.hints.hidden;
  }

  private syncActiveAria(): void {
    if (!this.isList || !this.hits.length) {
      this.deps.input.removeAttribute('aria-activedescendant');
      return;
    }
    this.deps.input.setAttribute('aria-activedescendant', `${this.hintsId}-opt-${this.activeIndex}`);
  }

  private fitHeight(): void {
    const { hints, input } = this.deps;
    if (hints.hidden) return;
    const anchor = (hints.offsetParent as HTMLElement | null) ?? input;
    const rect = anchor.getBoundingClientRect();
    if (rect.top <= 0) {
      if (hints.style.maxHeight) hints.style.maxHeight = '';
      return;
    }
    const win = hints.ownerDocument.defaultView;
    const vv = win?.visualViewport;
    const topEdge = vv ? vv.offsetTop : 0;
    const avail = Math.floor(rect.top - topEdge - 14);
    const cap = win && win.innerWidth <= 640 ? 286 : 236;
    hints.style.maxHeight = avail > 0 && avail < cap ? `${Math.max(48, avail)}px` : '';
  }

  private setActive(nextIdx: number, scroll: boolean): void {
    if (!this.hits.length) return;
    const clamped = ((nextIdx % this.hits.length) + this.hits.length) % this.hits.length;
    if (clamped === this.activeIndex) return;
    const prevEl = this.deps.hints.querySelector<HTMLElement>(`[data-idx="${this.activeIndex}"]`);
    const nextEl = this.deps.hints.querySelector<HTMLElement>(`[data-idx="${clamped}"]`);
    if (prevEl) {
      prevEl.classList.remove('is-active');
      prevEl.setAttribute('aria-selected', 'false');
    }
    this.activeIndex = clamped;
    if (nextEl) {
      nextEl.classList.add('is-active');
      nextEl.setAttribute('aria-selected', 'true');
      if (scroll) nextEl.scrollIntoView?.({ block: 'nearest' });
    }
    this.syncActiveAria();
  }

  close(): void {
    const { hints, input } = this.deps;
    this.hits = [];
    this.activeIndex = 0;
    this.lastValue = '';
    this.isList = false;
    if (!hints.hidden) hints.hidden = true;
    if (hints.innerHTML) hints.innerHTML = '';
    if (hints.style.maxHeight) hints.style.maxHeight = '';
    hints.removeAttribute('role');
    hints.removeAttribute('aria-label');
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }

  suggest(): void {
    const { hints, input } = this.deps;
    const value = input.value;
    const picked = findArgCommand(value, this.commands);
    if (picked?.options?.[0]) {
      this.hits = [];
      this.activeIndex = 0;
      this.lastValue = value;
      this.isList = false;
      const html = renderSlashHintsHtml(value, this.commands, 0, this.hintsId);
      if (hints.innerHTML !== html) hints.innerHTML = html;
      hints.setAttribute('role', 'status');
      hints.removeAttribute('aria-label');
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      if (hints.hidden) hints.hidden = false;
      this.fitHeight();
      return;
    }

    const nextHits = filterSlashCommands(value, this.commands);
    if (!nextHits.length) {
      this.close();
      return;
    }
    if (value !== this.lastValue) this.activeIndex = 0;
    else if (this.activeIndex >= nextHits.length) this.activeIndex = nextHits.length - 1;
    this.hits = nextHits;
    this.lastValue = value;
    this.isList = true;

    const html = renderSlashHintsHtml(value, this.commands, this.activeIndex, this.hintsId);
    if (hints.innerHTML !== html) hints.innerHTML = html;
    hints.setAttribute('role', 'listbox');
    hints.setAttribute('aria-label', tr('composer.commandsAria'));
    input.setAttribute('aria-expanded', 'true');
    this.syncActiveAria();
    if (hints.hidden) hints.hidden = false;
    this.fitHeight();
  }

  private pick(cmd: string): void {
    const { input, onPick } = this.deps;
    input.value = `/${cmd} `;
    const end = input.value.length;
    try {
      input.setSelectionRange(end, end);
    } catch {
      // Ignore selection errors when detached.
    }
    this.suggest();
    input.focus();
    onPick();
  }

  private onInputKeydown(e: KeyboardEvent): void {
    if (isComposingEvent(e) || this.deps.hints.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close();
      return;
    }
    if (!this.isList || !this.hits.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      this.setActive(this.activeIndex + (e.key === 'ArrowDown' ? 1 : -1), true);
      return;
    }
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    const active = this.hits[this.activeIndex];
    if (!active) return;
    if (e.key === 'Tab') {
      e.preventDefault();
      this.pick(active.name);
      return;
    }
    if (e.key === 'Enter' && active.name.toLowerCase() !== this.deps.input.value.slice(1).toLowerCase()) {
      e.preventDefault();
      this.pick(active.name);
    }
  }

  attach(): Disposable {
    const { hints, input } = this.deps;
    const store = new DisposableStore();
    store.add(
      addDisposableListener(hints, 'mousedown', (e) => {
        if (e.target instanceof Element && e.target.closest('button[data-cmd]')) e.preventDefault();
      }),
    );
    store.add(
      addDisposableListener(hints, 'click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('button[data-cmd]') : null;
        const cmd = btn?.getAttribute('data-cmd');
        if (cmd) this.pick(cmd);
      }),
    );
    store.add(
      addDisposableListener(hints, 'mousemove', (e) => {
        const btn = e.target instanceof Element ? e.target.closest<HTMLElement>('button[data-idx]') : null;
        if (!btn) return;
        const idx = Number(btn.getAttribute('data-idx'));
        if (Number.isInteger(idx)) this.setActive(idx, false);
      }),
    );
    store.add(addDisposableListener(input, 'keydown', (e) => this.onInputKeydown(e)));
    const win = hints.ownerDocument.defaultView;
    if (win) {
      const fit = () => this.fitHeight();
      store.add(addDisposableListener(win, 'resize', fit));
      if (win.visualViewport) {
        store.add(addDisposableListener(win.visualViewport, 'resize', fit));
        store.add(addDisposableListener(win.visualViewport, 'scroll', fit));
      }
    }
    return store;
  }
}

export function createSlashHintsController(deps: SlashHintsDeps): SlashHintsController {
  return new SlashHintsControllerImpl(deps);
}
