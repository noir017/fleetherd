import { addDisposableListener, focusSafely, observeResize } from '../../base/dom.js';
import { html, nothing, render } from '../../base/html.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import { t as tr } from '../../i18n/index.js';

export const INDEX_OTHER_KEY = '#';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const PINYIN_INITIALS = 'ABCDEFGHJKLMNOPQRSTWXYZ';
const HAN = /\p{Script=Han}/u;

let hanIndexer: ((ch: string) => string) | null | undefined;

// CLDR's pinyin collation sorts U+FDD0 + letter just before the first Han character with that
// initial — the boundaries ICU's AlphabeticIndex uses. A runtime without that tailoring fails the
// probe, and Han labels then fall under '#' rather than under a wrong letter.
function hanIndexOf(ch: string): string {
  if (hanIndexer === undefined) {
    hanIndexer = null;
    try {
      const collator = new Intl.Collator('zh-CN');
      const bounds = [...PINYIN_INITIALS].map((l) => `﷐${l}`);
      const candidate = (c: string): string => {
        let key = INDEX_OTHER_KEY;
        for (let i = 0; i < bounds.length; i++) {
          if (collator.compare(c, bounds[i] ?? '') < 0) break;
          key = PINYIN_INITIALS[i] ?? INDEX_OTHER_KEY;
        }
        return key;
      };
      if (candidate('阿') === 'A' && candidate('他') === 'T' && candidate('周') === 'Z') hanIndexer = candidate;
    } catch {
      hanIndexer = null;
    }
  }
  return hanIndexer ? hanIndexer(ch) : INDEX_OTHER_KEY;
}

/** 'A'–'Z' for a label starting with a Latin letter (accents and full-width folded) or a Han
 *  character (its pinyin initial); '#' for anything else. */
export function indexKeyOf(label: string): string {
  const cp = label.trim().codePointAt(0);
  if (cp === undefined) return INDEX_OTHER_KEY;
  const ch = String.fromCodePoint(cp);
  const base = ch.normalize('NFKD').charAt(0).toUpperCase();
  if (base.length === 1 && LETTERS.includes(base)) return base;
  if (HAN.test(ch)) return hanIndexOf(ch);
  return INDEX_OTHER_KEY;
}

function keyRank(key: string): number {
  const i = key.length === 1 ? LETTERS.indexOf(key) : -1;
  return i >= 0 ? i : LETTERS.length;
}

const labelCollator = new Intl.Collator('zh-CN', { numeric: true });

/** Orders labels the way an index bar reads them: by `indexKeyOf` (A–Z, then '#'), then by name. */
export function compareIndexLabels(a: string, b: string): number {
  return keyRank(indexKeyOf(a)) - keyRank(indexKeyOf(b)) || labelCollator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export interface IndexBarOptions {
  /** The scrolling list the bar jumps in. The bar hides itself while that list has nothing to scroll. */
  readonly scroller: HTMLElement;
  /** The element to bring to the top of `scroller` for a key — normally the first section under it. */
  readonly resolveTarget: (key: string) => HTMLElement | null;
  readonly ariaLabel?: string;
  readonly keyLabel?: (key: string) => string;
  readonly className?: string;
  readonly onPick?: (key: string) => void;
}

export interface IndexBarController extends Disposable {
  readonly el: HTMLElement;
  /** Keys in list order; duplicates are dropped. Fewer than two keys hides the bar. */
  setKeys(keys: Iterable<string>): void;
  /** Re-reads labels (after a locale change) and whether the list overflows. */
  refresh(): void;
}

export function scrollToIndexTarget(scroller: HTMLElement, target: HTMLElement): void {
  scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

function nearestKeyButton(buttons: readonly HTMLElement[], clientY: number): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestDist = Infinity;
  for (const btn of buttons) {
    const r = btn.getBoundingClientRect();
    const dist = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    if (dist < bestDist) {
      best = btn;
      bestDist = dist;
    }
  }
  return best;
}

function nextFocusIndex(key: string, current: number, count: number): number {
  if (key === 'ArrowDown') return Math.min(count - 1, current + 1);
  if (key === 'ArrowUp') return Math.max(0, current - 1);
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return -1;
}

export function createIndexBar(opts: IndexBarOptions, doc: Document = document): IndexBarController {
  const listeners = new DisposableStore();
  const el = doc.createElement('div');
  el.className = `fh-indexbar${opts.className ? ` ${opts.className}` : ''}`;
  el.setAttribute('role', 'toolbar');
  el.setAttribute('aria-orientation', 'vertical');
  el.hidden = true;

  let keys: string[] = [];
  let focusIdx = 0;
  let activeKey: string | null = null;
  let bubble: { key: string; top: number } | null = null;
  let scrubPointer: number | null = null;

  const buttons = (): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>('.fh-indexbar-key'));

  const paint = (): void => {
    el.setAttribute('aria-label', opts.ariaLabel ?? tr('common.indexBar'));
    const label = opts.keyLabel ?? ((k: string) => tr('common.indexJump', { key: k }));
    render(
      html`${keys.map(
        (k, i) => html`<button
          type="button"
          class=${`fh-indexbar-key${k === activeKey ? ' is-active' : ''}`}
          data-key=${k}
          tabindex=${i === focusIdx ? '0' : '-1'}
          aria-label=${label(k)}
          title=${label(k)}
        >${k}</button>`,
      )}${bubble
        ? html`<span class="fh-indexbar-bubble" aria-hidden="true" style=${`top:${bubble.top}px`}>${bubble.key}</span>`
        : nothing}`,
      el,
    );
  };

  const syncVisible = (): void => {
    const overflows = opts.scroller.scrollHeight > opts.scroller.clientHeight + 1;
    el.hidden = keys.length < 2 || !overflows;
  };

  const pick = (key: string): void => {
    const target = opts.resolveTarget(key);
    if (target) scrollToIndexTarget(opts.scroller, target);
    opts.onPick?.(key);
  };

  const scrubTo = (clientY: number, withBubble: boolean): void => {
    const btn = nearestKeyButton(buttons(), clientY);
    const key = btn?.dataset.key;
    if (!btn || !key || key === activeKey) return;
    activeKey = key;
    focusIdx = Math.max(0, keys.indexOf(key));
    bubble = withBubble ? { key, top: btn.offsetTop + btn.offsetHeight / 2 } : null;
    paint();
    pick(key);
  };

  const endScrub = (ev: PointerEvent): void => {
    if (scrubPointer === null || ev.pointerId !== scrubPointer) return;
    scrubPointer = null;
    activeKey = null;
    bubble = null;
    paint();
  };

  listeners.add(
    addDisposableListener(el, 'pointerdown', (ev: PointerEvent) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (!(ev.target instanceof Element) || !ev.target.closest('.fh-indexbar-key')) return;
      ev.preventDefault();
      scrubPointer = ev.pointerId;
      activeKey = null;
      try {
        el.setPointerCapture(ev.pointerId);
      } catch {
        // Synthetic events (jsdom) carry no active pointer to capture.
      }
      scrubTo(ev.clientY, ev.pointerType !== 'mouse');
    }),
  );
  listeners.add(
    addDisposableListener(el, 'pointermove', (ev: PointerEvent) => {
      if (scrubPointer === null || ev.pointerId !== scrubPointer) return;
      scrubTo(ev.clientY, ev.pointerType !== 'mouse');
    }),
  );
  listeners.add(addDisposableListener(el, 'pointerup', endScrub));
  listeners.add(addDisposableListener(el, 'pointercancel', endScrub));
  listeners.add(addDisposableListener(el, 'lostpointercapture', endScrub));
  // Pointer presses already jumped on pointerdown; only a keyboard or assistive-tech activation
  // (detail 0) reaches pick() through click.
  listeners.add(
    addDisposableListener(el, 'click', (ev: MouseEvent) => {
      const btn = ev.target instanceof Element ? ev.target.closest<HTMLElement>('.fh-indexbar-key') : null;
      const key = btn?.dataset.key;
      if (!key || ev.detail !== 0) return;
      focusIdx = Math.max(0, keys.indexOf(key));
      pick(key);
    }),
  );
  listeners.add(
    addDisposableListener(el, 'keydown', (ev: KeyboardEvent) => {
      const next = nextFocusIndex(ev.key, focusIdx, keys.length);
      if (next < 0) return;
      ev.preventDefault();
      focusIdx = next;
      paint();
      focusSafely(buttons()[next] ?? null);
    }),
  );
  listeners.add(observeResize(opts.scroller, syncVisible));

  paint();

  return {
    el,
    setKeys(next): void {
      const deduped = [...new Set(next)];
      const same = deduped.length === keys.length && deduped.every((k, i) => k === keys[i]);
      if (!same) {
        keys = deduped;
        focusIdx = Math.min(focusIdx, Math.max(0, keys.length - 1));
        paint();
      }
      syncVisible();
    },
    refresh(): void {
      paint();
      syncVisible();
    },
    dispose(): void {
      listeners.dispose();
      render(nothing, el);
      el.remove();
    },
  };
}
