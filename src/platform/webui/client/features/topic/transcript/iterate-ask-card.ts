import type { IteratePanelAsk, IteratePanelRow } from '../../../../../workbench.js';
import { icon } from '../../../../icons.js';
import { addDisposableListener } from '../../../base/dom.js';
import type { Disposable } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { ScrollManager } from './scroll.js';

/**
 * What an iteration waits for the person with, at the end of its main topic: a question, with a
 * button per option, or a suggested direction, which is read and agreed to on the iteration's page.
 * Drawn from the topic's row, never kept with the messages.
 *
 * The first thing the person says there answers every open question (core/iterate.ts `said`). So an
 * option is sent as it is only when one question is open; with several it goes into the message box,
 * beside its question, for one message that answers them all.
 */
export interface IterateAskCardDeps {
  readonly log: HTMLElement;
  readonly scroll: ScrollManager;
  readonly getTopic: () => string;
  /** The row of the iteration whose main topic this is; undefined for any other topic. */
  readonly rowOf: (topicId: string) => IteratePanelRow | undefined;
  readonly hasMessages: () => boolean;
  readonly send: (words: string) => void;
  readonly insert: (words: string) => void;
  readonly openDirection: (id: string) => void;
}

export interface IterateAskCard extends Disposable {
  sync(): void;
  /** The person's message to this topic was taken by the server: the questions it answers go at once. */
  accepted(topicId: string): void;
  element(): HTMLElement | null;
  refreshI18n(): void;
}

/** How long an answered card stays away before the row has the last word again. */
export const ANSWERED_MS = 8_000;

function askHtml(ask: IteratePanelAsk): string {
  const head =
    `<div class="ask-h"><span class="ask-ic">${icon('question')}</span>` +
    `<span class="ask-t">${text(tr(ask.direction ? 'iter.askDirection' : 'iter.askTitle'))}</span></div>`;
  const options = ask.direction
    ? `<button type="button" class="ask-o allow" data-ia-direction="1"><span class="ask-l">${text(tr('iter.askSee'))}</span></button>`
    : ask.options
        .map((o, i) => `<button type="button" class="ask-o" data-ia="${ask.id}" data-ia-o="${i}"><span class="ask-l">${text(o)}</span></button>`)
        .join('');
  return (
    `<div class="ask" data-st="open" role="group" aria-label="${text(tr('iter.askTitle'))}">${head}` +
    `<div class="ask-q ia-q">${text(ask.question)}</div>${options ? `<div class="ask-os row">${options}</div>` : ''}</div>`
  );
}

export function createIterateAskCard(deps: IterateAskCardDeps): IterateAskCard {
  const el = deps.log.ownerDocument.createElement('div');
  el.className = 'decide-card iterate-asks';
  let drawn = '';
  let answered: { topic: string; upTo: number; until: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const open = (): readonly IteratePanelAsk[] => {
    const topic = deps.getTopic();
    const asks = deps.rowOf(topic)?.asks ?? [];
    if (!deps.hasMessages()) return [];
    const gone = answered && answered.topic === topic && Date.now() < answered.until ? answered.upTo : 0;
    return asks.filter((a) => a.direction || a.id > gone);
  };

  const sync = (): void => {
    const asks = open();
    const questions = asks.filter((a) => !a.direction).length;
    const hint = questions > 1 ? tr('iter.askMany') : questions === 1 ? tr('iter.askType') : '';
    const html = asks.length ? asks.map(askHtml).join('') + (hint ? `<div class="ia-hint">${text(hint)}</div>` : '') : '';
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

  const pick = (btn: Element): void => {
    const asks = open();
    const ask = asks.find((a) => String(a.id) === btn.getAttribute('data-ia'));
    const answer = ask?.options[Number(btn.getAttribute('data-ia-o'))];
    if (!ask || answer === undefined) return;
    if (asks.filter((a) => !a.direction).length > 1) {
      const question = ask.question.split('\n')[0]!.replace(/[?？:：\s]+$/, '');
      deps.insert(tr('iter.askLine', { question, answer }));
      return;
    }
    deps.send(answer);
  };

  const click = addDisposableListener(el, 'click', (e) => {
    const btn = (e.target as Element | null)?.closest('button');
    if (!btn) return;
    e.stopPropagation();
    const row = deps.rowOf(deps.getTopic());
    if (btn.hasAttribute('data-ia-direction')) {
      if (row) deps.openDirection(row.id);
      return;
    }
    pick(btn);
  });

  return {
    sync,
    accepted(topicId) {
      const asks = deps.rowOf(topicId)?.asks ?? [];
      if (asks.length === 0) return;
      answered = { topic: topicId, upTo: Math.max(...asks.map((a) => a.id)), until: Date.now() + ANSWERED_MS };
      if (timer) clearTimeout(timer);
      timer = setTimeout(sync, ANSWERED_MS + 50);
      sync();
    },
    element: () => (el.parentNode === deps.log ? el : null),
    refreshI18n() {
      drawn = '';
      sync();
    },
    dispose() {
      if (timer) clearTimeout(timer);
      click.dispose();
      el.remove();
    },
  };
}
