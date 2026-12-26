import { addDisposableListener, observeResize } from '../../../base/dom.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { icon } from '../../../../icons.js';
import type { WebPendingAsk } from './types.js';

export interface AskBarDeps {
  readonly el: HTMLButtonElement | null;
  readonly log: HTMLElement | null;
  readonly findMessageEl: (msgId: string) => HTMLElement | null;
  readonly onJump: (msgId: string) => void | Promise<unknown>;
}

export interface AskBarController {
  attach(): Disposable;
  setItems(items: readonly WebPendingAsk[] | null | undefined, resetCursor?: boolean): void;
  refresh(): void;
  repaint(): void;
}

const MIN_VISIBLE_PX = 24;

function isVisibleIn(container: HTMLElement, target: HTMLElement): boolean {
  const cr = container.getBoundingClientRect();
  const trRect = target.getBoundingClientRect();
  if (cr.height <= 0 || trRect.height <= 0) return false;
  const overlap = Math.min(trRect.bottom, cr.bottom) - Math.max(trRect.top, cr.top);
  return overlap >= Math.min(MIN_VISIBLE_PX, trRect.height);
}

export function createAskBarController(deps: AskBarDeps): AskBarController {
  let items: WebPendingAsk[] = [];
  let cursorId: string | null = null;
  let leadEl: HTMLSpanElement | null = null;
  let lineEl: HTMLSpanElement | null = null;

  function ensureDom(el: HTMLButtonElement): { lead: HTMLSpanElement; line: HTMLSpanElement } {
    if (leadEl && lineEl && leadEl.parentNode === el) {
      return { lead: leadEl, line: lineEl };
    }
    const doc = el.ownerDocument;
    const dot = doc.createElement('span');
    dot.className = 'ab-dot';
    dot.setAttribute('aria-hidden', 'true');
    const lead = doc.createElement('span');
    lead.className = 'ab-lead';
    const line = doc.createElement('span');
    line.className = 'ab-line';
    const arrow = doc.createElement('span');
    arrow.className = 'ab-ic';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.innerHTML = icon('arrowUp');
    el.replaceChildren(dot, lead, line, arrow);
    leadEl = lead;
    lineEl = line;
    return { lead, line };
  }

  function isItemVisible(id: string): boolean {
    if (!deps.log) return false;
    const node = deps.findMessageEl(id);
    return node !== null && isVisibleIn(deps.log, node);
  }

  function pickTarget(): WebPendingAsk | null {
    if (items.length === 0) return null;
    const startIdx = Math.max(0, items.findIndex((it) => it.id === cursorId));
    for (let step = 0; step < items.length; step += 1) {
      const candidate = items[(startIdx + step) % items.length]!;
      if (!isItemVisible(candidate.id)) {
        cursorId = candidate.id;
        return candidate;
      }
    }
    return null;
  }

  function paint(): void {
    const el = deps.el;
    if (!el) return;
    const target = pickTarget();
    if (!target) {
      el.hidden = true;
      return;
    }
    const { lead, line } = ensureDom(el);
    const count = items.length;
    const summary = target.line.trim();
    const prefixText = summary
      ? tr(count === 1 ? 'askBar.onePrefix' : 'askBar.manyPrefix', { count })
      : tr(count === 1 ? 'askBar.one' : 'askBar.many', { count });
    lead.textContent = prefixText;
    line.textContent = summary;
    line.hidden = !summary;
    el.title = summary ? `${prefixText}${summary}` : prefixText;
    el.hidden = false;
  }

  function handleClick(): void {
    const target = pickTarget();
    if (!target) {
      paint();
      return;
    }
    const idx = items.findIndex((it) => it.id === target.id);
    cursorId = items[(idx + 1) % items.length]?.id ?? null;
    paint();
    void Promise.resolve(deps.onJump(target.id)).finally(() => paint());
  }

  return {
    attach(): Disposable {
      const store = new DisposableStore();
      if (deps.el) {
        store.add(addDisposableListener(deps.el, 'click', () => handleClick()));
      }
      if (deps.log) {
        store.add(addDisposableListener(deps.log, 'scroll', () => paint(), { passive: true }));
        store.add(observeResize(deps.log, () => paint()));
      }
      return store;
    },

    setItems(next: readonly WebPendingAsk[] | null | undefined, resetCursor = false): void {
      items = Array.isArray(next) ? [...next] : [];
      if (resetCursor || !cursorId || !items.some((it) => it.id === cursorId)) {
        cursorId = items[0]?.id ?? null;
      }
      paint();
    },

    refresh(): void {
      paint();
    },

    repaint(): void {
      paint();
    },
  };
}
