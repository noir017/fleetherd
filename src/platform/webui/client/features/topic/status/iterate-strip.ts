import type { Outcome } from '../../../../../../core/iterate.js';
import { icon } from '../../../../icons.js';
import { addDisposableListener } from '../../../base/dom.js';
import type { Disposable } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { IterateButton } from '../../iterate/types.js';
import { iterateCanGo, iterateFor, type IterateHere, iterateJob, iterateOutcome, iterateStateHere, iterateWaiting } from '../../iterate/words.js';

export const ITERATE_TICK_MS = 15_000;

/** What the strip asks of the page: `iterate.open`, `iterate.op` and `iterate.menu` (features/iterate/plugin.ts). */
export interface IterateStripActions {
  /** `job`: the one to show there. */
  open(id: string, tab?: 'direction' | 'results', job?: number): void;
  op(id: string, op: IterateButton): void;
  menu(id: string, anchor: HTMLElement): void;
  goTopic(id: string): void;
}

export interface IterateStripDeps {
  readonly el: HTMLElement | null;
  /** The message box, which says who reads what is typed in the topic of a finished job. */
  readonly input: HTMLTextAreaElement;
  readonly doc: Document;
  readonly now: () => number;
  readonly getTopic: () => string;
  readonly hereOf: (topicId: string) => IterateHere | undefined;
  /** What came of a job that is over, from the iteration's records; undefined when they do not say yet. */
  readonly outcomeOf: (id: string, job: number) => Promise<Outcome | undefined>;
  readonly actions: IterateStripActions;
}

export interface IterateStrip extends Disposable {
  /** Draw it as the topic rows say now. */
  sync(): void;
  /** Draw all of it again (a language switch). */
  repaint(): void;
}

function doneHtml({ n, name }: NonNullable<IterateHere['done']>): string {
  const job = n === undefined ? '' : tr('iter.job', { n });
  return job && name.startsWith(job) ? `<b>${text(job)}</b>${text(name.slice(job.length))}` : `<b>${text(name)}</b>`;
}

/**
 * The strip over the composer in an iteration's topics: the job, where it stands, for how long, and
 * what waits. In the topic of a finished job it is about that one, not the one under way.
 */
export function iterateStripHtml(here: IterateHere, topicId: string, now: number, outcome?: Outcome): string {
  const { row, done } = here;
  const state = iterateStateHere(here, now);
  const running = row.status === 'running';
  const took = done ? '' : iterateFor(row, now);
  const since = took ? ` · <span class="it-since">${text(took)}</span>` : outcome ? ` · ${text(iterateOutcome(outcome, row.project.branch))}` : '';
  const job = iterateJob(row);
  const what = done ? doneHtml(done) : row.item ? `<b>${text(job)}</b> ${text(row.item.title)}` : `<b>${text(row.name)}</b>`;
  // A job's topics are for watching: from there a person goes back to the main one.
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
    : (done && done.state !== 'over' ? word('results', tr('iter.seeResult'), 'it-wait') : '') + word('main', tr('iter.toMain'));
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
  let gone = false;

  /** By iteration and job: when it was asked for, and what came of it. */
  const outcomes = new Map<string, { at: number; is?: Outcome }>();
  const outcomeOf = ({ row, done }: IterateHere): Outcome | undefined => {
    if (done?.state !== 'over' || done.n === undefined) return undefined;
    const key = `${row.id}/${done.n}`;
    const known = outcomes.get(key);
    if (known && (known.is || deps.now() - known.at < ITERATE_TICK_MS)) return known.is;
    const asked: { at: number; is?: Outcome } = { at: deps.now() };
    outcomes.set(key, asked);
    void deps.outcomeOf(row.id, done.n).then(
      (is) => {
        if (!is || gone) return;
        asked.is = is;
        sync();
      },
      () => undefined
    );
    return undefined;
  };

  const tick = (on: boolean): void => {
    const ticks = on && deps.doc.visibilityState !== 'hidden';
    if (ticks && !timer) timer = setInterval(sync, ITERATE_TICK_MS);
    else if (!ticks && timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const sync = (): void => {
    if (!el) return;
    const here = deps.hereOf(deps.getTopic());
    const html = here ? iterateStripHtml(here, deps.getTopic(), deps.now(), outcomeOf(here)) : '';
    el.hidden = !here;
    tick(Boolean(here));
    deps.input.placeholder = tr(here?.done ? 'iter.sayToMain' : 'composer.placeholder');
    if (here) el.setAttribute('data-tone', iterateStateHere(here, deps.now()).tone);
    if (html === drawn) return;
    const focused = el.contains(deps.doc.activeElement) ? deps.doc.activeElement?.getAttribute('data-it') : undefined;
    // The menu hangs off its button: that node outlives a repaint, or the open menu would lose its place.
    const more = drawn && here ? el.querySelector('.it-more') : null;
    el.innerHTML = html;
    drawn = html;
    if (more) el.querySelector('.it-more')?.replaceWith(more);
    if (focused) el.querySelector<HTMLElement>(`[data-it="${focused}"]`)?.focus();
  };

  const act = (what: string, btn: HTMLElement): void => {
    const here = deps.hereOf(deps.getTopic());
    if (!here) return;
    const { row: r, done } = here;
    if (what === 'open') actions.open(r.id);
    else if (what === 'results' && done) actions.open(r.id, what, done.n);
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
      gone = true;
      click?.dispose();
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
