import { addDisposableListener } from '../../../base/dom.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { ScrollManager } from './scroll.js';
import type { TranscriptIcons, TranscriptTopicLike } from './types.js';

/**
 * The card under a reply that asks for a go-ahead (the topic's stage is `decide`): a button per word
 * the operator configured, and one that puts the proposal aside. A word is sent as the person's own
 * message, down the composer's path, with nothing added. After it only the way to the next topic
 * waiting stays, until the person leaves. Drawn from the topic's row and never cached with the messages.
 */
export interface DecisionCardDeps {
  readonly log: HTMLElement;
  readonly scroll: ScrollManager;
  readonly getTopic: () => string;
  readonly topicById: (id: string) => TranscriptTopicLike | null | undefined;
  readonly getIcons: () => TranscriptIcons;
  /** Nothing is drawn before the reply it belongs under. */
  readonly hasMessages: () => boolean;
  /** The person's own words are on their way to this topic: that is their answer. */
  readonly isAnswering: (topicId: string) => boolean;
  readonly send: (word: string) => void;
  /** Put the proposal of the turn that ended `at` aside; false when the server could not be told. */
  readonly notNow: (topicId: string, at: number) => Promise<boolean>;
  /** How many other topics wait for the person, and the way to the next. */
  readonly othersWaiting: (topicId: string) => number;
  readonly goNext: (topicId: string) => void;
}

export interface DecisionCard extends Disposable {
  /** Draw, redraw or take away the card, by what the topic's row says now. */
  sync(): void;
  /** The person's message to this topic was taken by the server: hide until the row moves on. */
  accepted(topicId: string): void;
  /** The card, or the line left of it, in the log: the messages go before it. */
  element(): HTMLElement | null;
  refreshI18n(): void;
}

interface Proposal {
  readonly topic: string;
  readonly at: number;
  readonly words: readonly string[];
}

export function createDecisionCard(deps: DecisionCardDeps): DecisionCard {
  const el = deps.log.ownerDocument.createElement('div');
  el.className = 'decide-card';
  const listeners = new DisposableStore();
  let drawn = '';
  /** The proposal already answered from here, by topic and the end of the turn that made it. */
  let answered = '';
  /** The topic given its answer from here: the way on to the next stays under it. */
  let wentAhead = '';

  const keyOf = (p: Proposal): string => `${p.topic}:${p.at}`;

  const proposal = (): Proposal | null => {
    const topic = deps.getTopic();
    const row = topic ? deps.topicById(topic) : null;
    if (row?.stage !== 'decide' || row.running || !row.decide?.length || !row.outcome) return null;
    return { topic, at: row.outcome.at, words: row.decide };
  };

  const shown = (): Proposal | null => {
    const p = proposal();
    if (!p || keyOf(p) === answered || deps.isAnswering(p.topic) || !deps.hasMessages()) return null;
    return p;
  };

  const nextHtml = (others: number): string =>
    others > 0
      ? `<button type="button" class="ask-next" data-decide-next="1">${text(tr('decide.next', { count: others }))}${deps.getIcons().icon.chevronRight ?? ''}</button>`
      : '';

  const markup = (p: Proposal, others: number): string => {
    const { icon } = deps.getIcons();
    const option = (attr: string, label: string, cls = ''): string =>
      `<button type="button" class="ask-o${cls}" ${attr}><span class="ask-l">${text(label)}</span></button>`;
    const words = p.words.map((w, i) => option(`data-decide="${i}"`, w, i === 0 ? ' allow' : '')).join('');
    return (
      `<div class="ask" data-st="open" role="group" aria-label="${text(tr('decide.title'))}">` +
      `<div class="ask-h"><span class="ask-ic">${icon.clock ?? ''}</span><span class="ask-t">${text(tr('decide.title'))}</span>` +
      `<span class="ask-st">${text(tr('msg.askWaiting'))}</span></div>` +
      `<div class="ask-os row">${words}${option('data-decide-not-now="1"', tr('decide.notNow'))}</div>` +
      `<div class="ask-f"><span class="ask-n">${text(tr('decide.orType'))}</span>${nextHtml(others)}</div></div>`
    );
  };

  const sync = (): void => {
    const topic = deps.getTopic();
    if (wentAhead !== topic) wentAhead = '';
    const p = shown();
    const html = p ? markup(p, deps.othersWaiting(topic)) : wentAhead ? nextHtml(deps.othersWaiting(topic)) : '';
    if (!html) {
      el.remove();
      drawn = '';
      return;
    }
    if (html === drawn && el.parentNode === deps.log) return;
    const stick = deps.scroll.atBottom();
    if (html !== drawn) {
      el.innerHTML = html;
      drawn = html;
    }
    if (el.parentNode !== deps.log) deps.log.appendChild(el);
    if (stick) deps.scroll.toBottom();
  };

  const putAside = (p: Proposal): void => {
    answered = keyOf(p);
    wentAhead = '';
    sync();
    void deps.notNow(p.topic, p.at).then((ok) => {
      if (ok || answered !== keyOf(p)) return;
      answered = '';
      sync();
    });
  };

  listeners.add(
    addDisposableListener(el, 'click', (e) => {
      const btn = (e.target as Element | null)?.closest('button');
      if (!btn) return;
      e.stopPropagation();
      if (btn.hasAttribute('data-decide-next')) {
        deps.goNext(deps.getTopic());
        return;
      }
      // Read again at the tap: a second one, or one on a row that moved on, finds no proposal.
      const p = shown();
      if (!p) return;
      if (btn.hasAttribute('data-decide-not-now')) {
        putAside(p);
        return;
      }
      const word = p.words[Number(btn.getAttribute('data-decide'))];
      if (word === undefined) return;
      wentAhead = p.topic;
      deps.send(word);
      sync();
    }),
  );

  return {
    sync,
    accepted(topicId) {
      const p = proposal();
      if (p && p.topic === topicId) {
        answered = keyOf(p);
        wentAhead = topicId;
      }
      sync();
    },
    element: () => (el.parentNode === deps.log ? el : null),
    refreshI18n() {
      drawn = '';
      sync();
    },
    dispose() {
      listeners.dispose();
      el.remove();
    },
  };
}
