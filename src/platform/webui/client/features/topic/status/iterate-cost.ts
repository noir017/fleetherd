import { icon } from '../../../../icons.js';
import { addDisposableListener } from '../../../base/dom.js';
import type { Disposable } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { IterateHere } from '../../iterate/words.js';
import { stTokens } from './format.js';
import type { AgentStatus } from './types.js';

/** Past so many tokens the next message costs enough, once none of them are cached, to be worth a word. */
const LONG_TOKENS = 80_000;

export interface IterateCostDeps {
  readonly el: HTMLElement | null;
  readonly now: () => number;
  readonly getTopic: () => string;
  readonly hereOf: (topicId: string) => IterateHere | undefined;
  readonly status: () => AgentStatus | null;
  /** Asks the person first (`iterate.clear`). */
  readonly clear: (id: string) => void;
}

export interface IterateCost extends Disposable {
  /** Draw it as the topic's status and the clock say now. */
  sync(): void;
  /** Draw all of it again (a language switch). */
  repaint(): void;
}

/** How much the next message in an iteration's main topic has read anew, where that is a lot. Only an agent that tells when its cache runs out has one that is known to have. */
function costlyTokens(here: IterateHere | undefined, topicId: string, s: AgentStatus | null, now: number): number | undefined {
  if (!here || here.done || here.row.status === 'draft' || here.row.topics.main !== topicId) return undefined;
  if (!s?.context || s.live || s.cacheExpiresAt === undefined || s.cacheExpiresAt > now) return undefined;
  return s.context.used > LONG_TOKENS ? s.context.used : undefined;
}

/** The line over the composer of an iteration's main topic once going on there costs a lot more than beginning anew. */
export function createIterateCost(deps: IterateCostDeps): IterateCost {
  const { el } = deps;
  let drawn = '';

  const sync = (): void => {
    if (!el) return;
    const topicId = deps.getTopic();
    const used = costlyTokens(deps.hereOf(topicId), topicId, deps.status(), deps.now());
    const html =
      used === undefined
        ? ''
        : `${icon('clock', 'it-ic')}<span class="it-text"><span class="it-job">${text(tr('iter.costly'))}</span> ` +
          `<span class="it-state">${text(tr('iter.costlyWhy', { tokens: stTokens(used) }))}</span></span> ` +
          `<button type="button" class="it-btn it-word" title="${text(tr('iter.clearTitle'))}">${text(tr('iter.clear'))}</button>`;
    el.hidden = !html;
    if (html === drawn) return;
    const focused = el.contains(el.ownerDocument.activeElement);
    el.innerHTML = html;
    drawn = html;
    if (focused) el.querySelector('button')?.focus();
  };

  const click = el
    ? addDisposableListener(el, 'click', (e) => {
        const here = e.target instanceof Element && e.target.closest('button') ? deps.hereOf(deps.getTopic()) : undefined;
        if (here) deps.clear(here.row.id);
      })
    : undefined;

  return {
    sync,
    repaint() {
      drawn = '';
      sync();
    },
    dispose() {
      click?.dispose();
    },
  };
}
