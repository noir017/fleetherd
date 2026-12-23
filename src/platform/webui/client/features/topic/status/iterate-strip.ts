import type { IteratePanelRow } from '../../../../../workbench.js';
import { icon } from '../../../../icons.js';
import { addDisposableListener } from '../../../base/dom.js';
import type { Disposable } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { IterateButton } from '../../iterate/types.js';
import { iterateCanGo, iterateFor, iterateJob, iterateState, iterateWaiting } from '../../iterate/words.js';

export const ITERATE_TICK_MS = 15_000;

/** What the strip asks of the page: `iterate.open`, `iterate.op` and `iterate.menu` (features/iterate/plugin.ts). */
export interface IterateStripActions {
  open(id: string, tab?: 'direction' | 'results'): void;
  op(id: string, op: IterateButton): void;
  menu(id: string, anchor: HTMLElement): void;
  goTopic(id: string): void;
}

export interface IterateStripDeps {
  readonly el: HTMLElement | null;
  readonly doc: Document;
  readonly now: () => number;
  readonly getTopic: () => string;
  readonly rowOf: (topicId: string) => IteratePanelRow | undefined;
  readonly actions: IterateStripActions;
}

export interface IterateStrip extends Disposable {
  /** Draw it as the topic rows say now. */
  sync(): void;
  /** Draw all of it again (a language switch). */
  repaint(): void;
}

/** The strip over the composer in an iteration's three topics: the job, where it stands, for how long, and what waits. */
export function iterateStripHtml(row: IteratePanelRow, topicId: string, now: number): string {
  const state = iterateState(row, now);
  const running = row.status === 'running';
  const took = iterateFor(row, now);
  const since = took ? ` · <span class="it-since">${text(took)}</span>` : '';
  const job = iterateJob(row);
  const what = row.item ? `<b>${text(job)}</b> ${text(row.item.title)}` : `<b>${text(row.name)}</b>`;
  // The other two topics are for watching: from there a person goes back to the main one.
  const main = topicId === row.topics.main || !row.topics.main;
  const waiting = iterateWaiting(row);
  const word = (act: string, label: string, cls = 'it-word'): string => `<button type="button" class="it-btn ${cls}" data-it="${act}">${text(label)}</button>`;
  const mark = (act: string, label: string, glyph: string, cls = ''): string =>
    `<button type="button" class="it-btn${cls}" data-it="${act}" title="${text(label)}" aria-label="${text(label)}">${glyph}</button>`;
  const stopped = row.status === 'paused' || row.status === 'ended';
  const acts = main
    ? (waiting ? word('results', waiting, 'it-wait') : '') +
      (row.status === 'draft' ? word('direction', tr('iter.readDirection')) : '') +
      (stopped ? word('resume', tr(row.status === 'ended' ? 'iter.restart' : 'iter.resume')) : '') +
      // One of the two: a phone has no room for both, and the menu has the other.
      (iterateCanGo(row) ? word('go', tr('iter.go')) : running ? mark('pause', tr('iter.pause'), icon('pause')) : '')
    : word('main', tr('iter.toMain'));
  return (
    `<button type="button" class="it-main" data-it="open" title="${text(tr('iter.open'))}">${icon('iterate', 'it-ic')}` +
    `<span class="it-text"><span class="it-job">${what}</span><span class="it-state">${text(state.text)}${since}</span></span></button>` +
    acts +
    mark('menu', tr('iter.more'), icon('more'), ' it-more')
  );
}

export function createIterateStrip(deps: IterateStripDeps): IterateStrip {
  const { el, actions } = deps;
  let drawn = '';
  let timer: ReturnType<typeof setInterval> | null = null;

  const row = (): IteratePanelRow | undefined => deps.rowOf(deps.getTopic());

  const sync = (): void => {
    if (!el) return;
    const r = row();
    const html = r ? iterateStripHtml(r, deps.getTopic(), deps.now()) : '';
    el.hidden = !r;
    if (r) el.setAttribute('data-tone', iterateState(r, deps.now()).tone);
    const ticks = Boolean(r) && deps.doc.visibilityState !== 'hidden';
    if (ticks && !timer) timer = setInterval(sync, ITERATE_TICK_MS);
    else if (!ticks && timer) {
      clearInterval(timer);
      timer = null;
    }
    if (html === drawn) return;
    const focused = el.contains(deps.doc.activeElement) ? deps.doc.activeElement?.getAttribute('data-it') : undefined;
    // The menu hangs off its button: that node outlives a repaint, or the open menu would lose its place.
    const more = drawn && r ? el.querySelector('.it-more') : null;
    el.innerHTML = html;
    drawn = html;
    if (more) el.querySelector('.it-more')?.replaceWith(more);
    if (focused) el.querySelector<HTMLElement>(`[data-it="${focused}"]`)?.focus();
  };

  const act = (what: string, btn: HTMLElement): void => {
    const r = row();
    if (!r) return;
    if (what === 'open') actions.open(r.id);
    else if (what === 'direction' || what === 'results') actions.open(r.id, what);
    else if (what === 'pause' || what === 'resume' || what === 'go') actions.op(r.id, what);
    else if (what === 'main' && r.topics.main) actions.goTopic(r.topics.main);
    else if (what === 'menu') actions.menu(r.id, btn);
  };

  const click = el
    ? addDisposableListener(el, 'click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-it]') : null;
        if (btn) act(btn.getAttribute('data-it') ?? '', btn);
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
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
