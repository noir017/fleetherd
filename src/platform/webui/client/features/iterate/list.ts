import type { IterateEntry, IteratePanelDetail, IteratePanelEntry, IteratePanelOp } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import type { Disposable } from '../../base/lifecycle.js';
import { renderStatusDot } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { type IterateActions, isWaiting } from './actions.js';
import { renderAfterNow } from './after.js';
import { type DoingActions, renderDoing } from './doing.js';
import { renderDone } from './done.js';
import type { EvidenceState } from './evidence.js';
import { type NeedsActions, type NeedsView, refusalId, renderNeeds } from './needs.js';
import { addId, crossId, isLinedUp, type QueueActions, type QueueView, renderQueue } from './queue.js';
import { RecordList } from './record-list.js';
import { type Move, moved, RowDrag, step } from './sorting.js';
import type { IterateStore } from './store.js';
import type { JobTalks } from './talks.js';
import { renderTotal } from './took.js';
import type { IterateButton, IteratePart } from './types.js';
import { TONE_DOT } from './view.js';
import { iterateCanGo, iterateState } from './words.js';
import { Wholes } from './wholes.js';

const SEARCH_MS = 250;

/** The page the list is on. */
export interface ListHost {
  readonly ctx: PluginContext;
  readonly store: IterateStore;
  readonly actions: IterateActions;
  readonly talks: JobTalks;
  readonly doc: Document;
  readonly element: HTMLElement;
  readonly now: () => number;
  readonly detail: () => IteratePanelDetail | null;
  readonly narrow: () => boolean;
  /** Runs one, takes what it answers and says what went wrong. True once it is done. */
  readonly run: (op: IteratePanelOp) => Promise<boolean>;
  readonly tell: (message: string) => void;
  readonly paint: () => void;
  readonly toDirection: () => void;
}

const shape = (e: IteratePanelEntry): string => JSON.stringify({ ...e, wait: undefined });
const BODY = '.fh-schedule-editor-body';

/**
 * The list of one iteration, from what needs the person to what is done, and all they have on it that the
 * daemon knows nothing of: what is open, ticked, typed, dragged and searched for. The page is drawn again
 * all the time while the iteration works, and none of that may be lost to it.
 */
export class IterateList implements Disposable {
  private readonly _picked = new Set<number>();
  private readonly _sending = new Set<number>();
  private readonly _playing = new Set<string>();
  private readonly _wholes: Wholes<IterateEntry>;
  private _refusing: { n: number; reason: string } | null = null;
  private _crossing: { n: number; reason: string } | null = null;
  private _adding = { text: '', sending: false };
  private _candidates = false;
  /** Rows put elsewhere, until the daemon's own order has them there. */
  private _moves: readonly Move[] = [];
  private _queue: Promise<unknown> = Promise.resolve();
  private readonly _drag: RowDrag<IteratePanelEntry>;
  /** For who cannot see where a row went. */
  private _said = '';
  private readonly _records: RecordList;
  private _found: RecordList | null = null;
  private _query = '';
  private _searching = false;
  private _timer: ReturnType<typeof setTimeout> | undefined;
  /** What was asked for with the page, until it is on screen. */
  private _goal: { readonly part?: IteratePart; readonly job?: number } | null = null;
  private _disposed = false;

  constructor(
    private readonly _host: ListHost,
    readonly id: string,
  ) {
    const { store, paint } = _host;
    this._records = this._list();
    this._wholes = new Wholes(async (n) => {
      const result = await store.entry(id, Number(n));
      return result.ok ? { ok: true, whole: result.entry } : result;
    }, paint);
    this._drag = new RowDrag({
      doc: _host.doc,
      body: () => _host.element.querySelector<HTMLElement>(BODY),
      rows: () => [..._host.element.querySelectorAll<HTMLElement>('[data-it-sort] > [data-it-next]')].map((el) => ({ n: Number(el.dataset.itNext), el })),
      list: () => this._next(),
      changed: paint,
      drop: (move) => this._move(move),
    });
  }

  dispose(): void {
    this._disposed = true;
    this._drag.cancel();
    clearTimeout(this._timer);
    for (const part of [this._wholes, this._records, this._found]) part?.dispose();
  }

  /** What is typed here and was not sent. */
  unsent(): boolean {
    return [this._adding.text, this._refusing?.reason, this._crossing?.reason].some((text) => text?.trim());
  }

  /** Where the page was asked to open. */
  goTo(goal: { readonly part?: IteratePart; readonly job?: number }): void {
    this._goal = goal;
    this.arrive();
  }

  /** The iteration was read again. `news`: what a row shows of it is not as it was, and this is on screen. */
  take(detail: IteratePanelDetail, news: boolean): void {
    const at = new Map(detail.entries.map((e) => [e.n, e]));
    for (const e of detail.entries) this._wholes.follow(String(e.n), shape(e));
    const waits = (n: number): boolean => detail.shelf.some((i) => i.n === n && isWaiting(i));
    for (const n of this._picked) if (!waits(n)) this._picked.delete(n);
    if (this._refusing && !waits(this._refusing.n)) this._refusing = this._gone(this._refusing);
    if (this._crossing && !at.get(this._crossing.n)?.crossable) this._crossing = this._gone(this._crossing);
    const unread = (list: RecordList | null): boolean => list !== null && (list.all === null || list.error !== undefined);
    if (news || unread(this._records) || unread(this._found)) this.refresh();
    this.arrive();
  }

  readonly refresh = (): void => {
    this._records.refresh();
    this._found?.refresh();
  };

  /** Bring what was asked for into view, as soon as it is there. */
  arrive(): void {
    const goal = this._goal;
    const detail = this._host.detail();
    if (!goal || !detail) return;
    if (goal.job !== undefined) return this._arriveAt(goal.job, detail);
    if (goal.part === 'done' && this._records.all === null) return;
    this._goal = null;
    this._host.paint();
    this._show(goal.part ? `[data-it-part="${goal.part}"]` : undefined);
  }

  private _arriveAt(n: number, { entries }: IteratePanelDetail): void {
    this._goal = null;
    const entry = entries.find((e) => e.n === n);
    if (entry) {
      if (entry.state === 'candidate') this._candidates = true;
      this._wholes.open(String(n), shape(entry));
      this._host.paint();
      return this._show(`[data-it-item="${n}"],[data-it-line="${n}"],[data-it-next="${n}"]`);
    }
    this._clearSearch();
    this._records.refresh();
    void this._records.reach(String(n)).then((there) => {
      if (this._disposed || !there) return;
      this._host.paint();
      this._show(`[data-it-rec="${n}"]`);
    });
  }

  private _show(selector: string | undefined): void {
    const { element } = this._host;
    if (selector) element.querySelector(selector)?.scrollIntoView?.({ block: 'start' });
    else element.querySelector(BODY)?.scrollTo?.({ top: 0 });
  }

  /** What was being written about is not there to write about any more: the words are the person's to keep. */
  private _gone({ n, reason }: { n: number; reason: string }): null {
    if (reason.trim() && !this._sending.has(n)) this._host.tell(tr('iterate.typedGone', { n, text: reason.trim() }));
    return null;
  }

  // ── The order ──

  private _next(): readonly IteratePanelEntry[] {
    return this._moves.reduce<readonly IteratePanelEntry[]>((list, m) => moved(list, m), (this._host.detail()?.entries ?? []).filter(isLinedUp));
  }

  /** At once here, and with the daemon one after another: it is told what goes before what, never the whole order. */
  private _move(move: Move): void {
    this._moves = [...this._moves, move];
    const list = this._next();
    this._said = tr('iterate.nowAt', { n: move.item, at: list.findIndex((e) => e.n === move.item) + 1, count: list.length });
    this._host.paint();
    this._queue = this._queue.then(async () => {
      if (this._disposed) return;
      const ok = await this._host.run({ op: 'move', ...move });
      this._moves = this._moves.filter((m) => m !== move);
      if (!ok) this._said = '';
      this._host.paint();
    });
  }

  // ── What the person does ──

  private _find(n: number): IteratePanelEntry | undefined {
    return this._host.detail()?.entries.find((e) => e.n === n);
  }

  private readonly _open = (n: number): void => {
    const entry = this._find(n);
    if (entry) this._wholes.toggle(String(n), shape(entry));
  };

  private readonly _retry = (n: number): void => {
    const entry = this._find(n);
    if (entry) this._wholes.retry(String(n), shape(entry));
  };

  /** Sends what is about these jobs, whose buttons are off until it is answered. */
  private async _settle(items: readonly number[], op: IteratePanelOp): Promise<boolean> {
    for (const n of items) this._sending.add(n);
    this._host.paint();
    const ok = await this._host.run(op);
    for (const n of items) {
      this._sending.delete(n);
      if (ok) this._picked.delete(n);
    }
    return ok;
  }

  private _reason(which: '_refusing' | '_crossing', value: { n: number; reason: string } | null, field: (n: number) => string): void {
    const opening = value !== null && this[which]?.n !== value.n;
    this[which] = value;
    this._host.paint();
    if (opening) this._host.element.querySelector<HTMLElement>(`#${field(value.n)}`)?.focus();
  }

  private _needsActions(): NeedsActions {
    const { ctx, paint, detail, run, toDirection } = this._host;
    const over = async (n: number, op: IteratePanelOp): Promise<void> => {
      if ((await this._settle([n], op)) && this._refusing?.n === n) this._refusing = null;
      paint();
    };
    return {
      pick: (n, on) => {
        if (on) this._picked.add(n);
        else this._picked.delete(n);
        paint();
      },
      pickAll: (on) => {
        this._picked.clear();
        if (on) for (const i of detail()?.shelf.filter(isWaiting) ?? []) this._picked.add(i.n);
        paint();
      },
      open: this._open,
      retry: this._retry,
      accept: (items) => void this._settle(items, { op: 'accept', items: [...items] }).then(paint),
      refuse: (n, reason) => void over(n, { op: 'refuse', item: n, reason }),
      reason: (value) => this._reason('_refusing', value, (n) => refusalId(this.id, n)),
      dismiss: (ask) => void run({ op: 'dismiss', ask, agree: false }),
      toTopic: (id) => ctx.topics.open(id),
      toDirection,
    };
  }

  private _queueActions(): QueueActions {
    const { paint } = this._host;
    return {
      type: (text) => {
        this._adding = { ...this._adding, text };
        paint();
      },
      add: () => void this._add(),
      open: this._open,
      retry: this._retry,
      grab: (ev, n) => this._drag.start(ev, n),
      shift: (n, by) => {
        const move = step(this._next(), n, by);
        if (move) this._move(move);
      },
      cross: (n, reason) =>
        void this._settle([n], { op: 'cross', item: n, ...(reason ? { reason } : {}) }).then((ok) => {
          if (ok && this._crossing?.n === n) this._crossing = null;
          paint();
        }),
      reason: (value) => this._reason('_crossing', value, (n) => crossId(this.id, n)),
      foldCandidates: () => {
        this._candidates = !this._candidates;
        paint();
      },
    };
  }

  private async _add(): Promise<void> {
    const { text } = this._adding;
    this._adding = { text, sending: true };
    this._host.paint();
    const ok = await this._host.run({ op: 'add', text: text.trim() });
    // What was typed meanwhile is the next one.
    const { text: now } = this._adding;
    this._adding = { text: ok ? (now.startsWith(text) ? now.slice(text.length).trimStart() : now) : now, sending: false };
    this._host.paint();
    if (this._adding.text) return;
    this._host.element.querySelector<HTMLElement>(`#${addId(this.id)}`)?.style.removeProperty('height');
  }

  // ── What is done ──

  private _list(q?: string): RecordList {
    const { store, paint } = this._host;
    const changed = (): void => {
      paint();
      this.arrive();
    };
    return new RecordList(store, this.id, changed, q);
  }

  private _clearSearch(): void {
    clearTimeout(this._timer);
    this._query = '';
    this._searching = false;
    this._found?.dispose();
    this._found = null;
  }

  /** What was found last stays until the next is there. */
  private readonly _search = (text: string): void => {
    clearTimeout(this._timer);
    this._query = text;
    const q = text.trim();
    if (!q) this._clearSearch();
    else {
      this._searching = true;
      this._timer = setTimeout(() => {
        const next = this._list(q);
        void next.first().then(() => {
          if (this._disposed || this._query.trim() !== q) return next.dispose();
          this._found?.dispose();
          this._found = next;
          this._searching = false;
          this._host.paint();
        });
      }, SEARCH_MS);
    }
    this._host.paint();
  };

  // ── Drawing ──

  /** Where it stands, what it came to and what that took, and the button to stop it or go on. */
  private _overview(detail: IteratePanelDetail, busy: boolean, press: (op: IterateButton) => void): TemplateResult {
    const { row } = detail;
    const now = this._host.now();
    const state = iterateState(row, now);
    const button = (act: IterateButton, label: string, primary = false): TemplateResult =>
      html`<button type="button" class=${`fh-btn fh-btn--${primary ? 'primary' : 'secondary'}`} data-it-act=${act} ?disabled=${busy} @click=${() => press(act)}>${label}</button>`;
    return html`<section class="fh-card it-over" data-it-over data-it-key="over">
      <div class="it-over-head">
        <span class="it-over-state">${renderStatusDot(TONE_DOT[state.tone])}<span class=${`it-state is-${state.tone}`}>${state.text}</span></span>
        <span class="it-today">${tr('iterate.doneToday', { count: row.counts.doneToday })}</span>
        <span class="it-over-acts">
          ${iterateCanGo(row) ? button('go', tr('iter.go')) : nothing}
          ${row.status === 'running' ? button('pause', tr('iter.pause')) : nothing}
          ${row.status === 'paused' ? button('resume', tr('iter.resume'), true) : nothing}
          ${row.status === 'ended' ? button('resume', tr('iter.restart')) : nothing}
        </span>
      </div>
      ${renderAfterNow(detail, now, busy, () => press('after'))}${renderTotal(detail.spent, now)}
      ${row.status === 'running' && [row.wait, ...row.lines.map((l) => l.wait)].some((w) => w?.why === 'quota')
        ? html`<p class="it-lead" data-it-quota>${tr('iterate.quotaHint', { floor: detail.settings.quotaFloor })}</p>`
        : nothing}
    </section>`;
  }

  render(detail: IteratePanelDetail, busy: boolean, press: (op: IterateButton) => void): TemplateResult {
    const { ctx, talks, actions } = this._host;
    const now = this._host.now();
    const evidence: EvidenceState = {
      playing: this._playing,
      toggle: (file) => {
        if (!this._playing.delete(file)) this._playing.add(file);
        this._host.paint();
      },
    };
    const opened = (n: number) => this._wholes.opened(String(n));
    const needs: NeedsView = {
      ctx,
      detail,
      now,
      talks,
      opened,
      state: { picked: this._picked, sending: this._sending, refusing: this._refusing, ...evidence },
      actions: this._needsActions(),
    };
    const doing: DoingActions = {
      open: this._open,
      retry: this._retry,
      toTopic: (id) => ctx.topics.open(id),
      skip: () => actions.skip(detail.row),
    };
    const { item, target } = this._drag;
    const queue: QueueView = {
      id: this.id,
      entries: detail.entries,
      next: this._drag.list ?? this._next(),
      opened,
      now,
      narrow: this._host.narrow(),
      state: {
        adding: this._adding,
        crossing: this._crossing,
        sending: this._sending,
        candidates: this._candidates,
        drag: item === undefined ? undefined : { item, before: target?.before },
      },
      actions: this._queueActions(),
    };
    return html`${this._overview(detail, busy, press)}${renderNeeds(needs)}${renderDoing(needs, doing)}${renderQueue(queue)}
    ${renderDone({ ctx, detail, now, evidence, talks, records: this._found ?? this._records, query: this._query, searching: this._searching, search: this._search, retry: this.refresh })}
      <div class="wb-sr-only" role="status">${this._said}</div>`;
  }
}

/**
 * Where the reader is on a page that scrolls, and the way to put them back there: rows come in above, and
 * go. It is held by the box they type in, else by what is at the top of the screen, unless that alone was
 * put elsewhere.
 */
export function keepPlace(element: HTMLElement): (() => void) | undefined {
  const body = element.querySelector<HTMLElement>(BODY);
  if (!body) return undefined;
  const { top: from, bottom: to } = body.getBoundingClientRect();
  const box = body.querySelector<HTMLElement>('textarea:focus,input:not([type="checkbox"]):focus');
  const { top: was, bottom } = box?.getBoundingClientRect() ?? { top: 0, bottom: 0 };
  if (box && bottom > from && was < to) {
    return () => {
      const by = box.isConnected ? Math.round(box.getBoundingClientRect().top - was) : 0;
      if (by) body.scrollTop += by;
    };
  }
  if (body.scrollTop <= 0) return undefined;
  const seen = [...body.querySelectorAll<HTMLElement>('[data-it-key]')].flatMap((el) => {
    const { top, bottom } = el.getBoundingClientRect();
    return bottom > from && top < to ? [{ el, top }] : [];
  });
  return () => {
    const by = seen.filter(({ el }) => el.isConnected).map(({ el, top }) => Math.round(el.getBoundingClientRect().top - top));
    const together = by[0] === 0 ? 0 : (by.find((d, i) => d === by[i + 1]) ?? by[0]);
    if (together) body.scrollTop += together;
  };
}
