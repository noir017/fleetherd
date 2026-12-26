import { type Disposable } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import { topicTitleHtml } from '../../topics/title.js';
import type { AskFace } from './markup.js';
import type { AskCard, TranscriptMessage } from './types.js';

/** A message for another topic is shown whole up to this many lines, as they come out on this screen. */
export const RELAY_LINES = 6;

/** What the card of a message for another topic says: tapped is not sent, so `answered` never reads as that. */
export function relayFace(ask: AskCard, hist: boolean): AskFace {
  if (ask.state !== 'answered') return ask.state;
  const go = ask.picked?.some((i) => ask.options[i]?.allows === true);
  return go ? (hist ? 'unsure' : 'sending') : 'cancelled';
}

/** Where it goes, and the message in a frame of its own: whatever it looks like, it is not the card talking. */
export function relayAsked(key: string, ask: AskCard, body: string, open: boolean): string {
  const to = ask.target;
  const title = topicTitleHtml(to?.title ?? '');
  const name = to?.topic ? `<a href="?t=${text(encodeURIComponent(to.topic))}" data-goto="${text(to.topic)}">${title}</a>` : `<b>${title}</b>`;
  const label = open ? tr('msg.collapse') : tr('msg.relayShowAll', { count: [...ask.prompt.trim()].length });
  return (
    (to ? `<div class="ask-to">${text(tr('msg.relayTo'))} ${name} · ${text(to.agent)}</div>` : '') +
    `<div class="ask-msg"><div class="ask-fold" data-open="${open}">${body}</div></div>` +
    `<button type="button" class="ask-next ask-all" data-tl-all="${text(key)}" aria-expanded="${open}" hidden>${text(label)}</button>`
  );
}

interface Band {
  readonly top: number;
  readonly bottom: number;
}

/** Where the last of `max` lines ends, when there are more; `rects` are those of the text, in any order. */
export function lastLineBottom(rects: readonly Band[], max: number): number | undefined {
  let lines = 0;
  let bottom = -Infinity;
  for (const r of [...rects].sort((a, b) => a.top + a.bottom - b.top - b.bottom)) {
    if ((r.top + r.bottom) / 2 <= bottom) {
      bottom = Math.max(bottom, r.bottom);
      continue;
    }
    if (lines === max) return bottom;
    lines++;
    bottom = r.bottom;
  }
  return undefined;
}

/** The boxes of the text itself: those of a paragraph or a code block hold several lines each. */
function textRects(root: Element): Band[] {
  const doc = root.ownerDocument;
  const range = doc.createRange();
  if (typeof range.getClientRects !== 'function') return [];
  const out: Band[] = [];
  const walk = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  while (walk.nextNode()) {
    range.selectNodeContents(walk.currentNode);
    for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) out.push(r);
  }
  return out;
}

function fold(content: Element): void {
  const box = content.parentElement;
  const toggle = box?.closest('.ask')?.querySelector<HTMLElement>('.ask-all');
  if (!box || !toggle) return;
  const rects = textRects(content);
  if (!rects.length) return;
  const end = lastLineBottom(rects, RELAY_LINES);
  const cut = end !== undefined && box.dataset.open !== 'true';
  toggle.hidden = end === undefined;
  box.classList.toggle('cut', cut);
  box.style.maxHeight = cut ? `${Math.ceil(end - content.getBoundingClientRect().top)}px` : '';
}

export interface RelayFolds extends Disposable {
  /** A message was drawn: fold what is long in it, now or once it is in the page, and again whenever its lines break anew. */
  painted(el: Element, m: TranscriptMessage): void;
  /** What was drawn apart is in the page now. */
  attached(): void;
}

export function createRelayFolds(): RelayFolds {
  const apart = new Set<Element>();
  const sizes =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          for (const { target } of entries) {
            if (target.isConnected) fold(target);
            else sizes?.unobserve(target);
          }
        })
      : undefined;
  return {
    painted(el, m) {
      if (m.ask?.variant !== 'relay') return;
      for (const content of el.querySelectorAll('.ask-fold>.ask-q')) {
        if (content.isConnected) fold(content);
        else apart.add(content);
        sizes?.observe(content);
      }
    },
    attached() {
      for (const content of apart) if (content.isConnected) fold(content);
      apart.clear();
    },
    dispose() {
      apart.clear();
      sizes?.disconnect();
    },
  };
}
