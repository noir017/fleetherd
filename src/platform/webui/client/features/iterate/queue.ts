import type { EntrySource } from '../../../../../core/iterate-list.js';
import type { IterateEntry, IteratePanelEntry } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderSegmented, renderSwitch } from '../../components/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import { schedAgo } from '../topics/age.js';
import { repeat } from 'lit-html/directives/repeat.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { checkText, renderCheckSwitch } from './check.js';
import { detailRow, type RecordView, renderFailed, renderJobRecord } from './job-record.js';
import { type RoutineDraft, renderRoutineFields, renderRoutines, routineProblem, type RoutinesView } from './routines.js';
import { inZone, localOf, momentOf, renderMoment, stamp } from './when.js';
import type { Opened } from './wholes.js';
import { trPage } from './in-place.js';
import { iterateTime } from './words.js';

/** What comes next: a box to add to it, what is lined up in its order, and what a check came across, folded. */

/** What is typed in the box: a job for as soon as it is its turn, for a time (`at`, as the field for it has it), or one that comes again. */
export interface Adding {
  readonly text: string;
  readonly when: 'now' | 'at' | 'again';
  readonly at: string;
  /** Whether each line of it is a job of its own; undefined while nobody said, and it is as is usual there. */
  readonly each?: boolean;
  /** All that a routine has besides. */
  readonly routine: RoutineDraft;
  readonly sending: boolean;
}

export interface QueueState {
  readonly adding: Adding;
  /** The one that gets another time, and what is in the field for it. */
  /** `was`: the time it had when this was opened. */
  readonly timing: { readonly n: number; readonly at: string; readonly was?: number } | null;
  /** The one being crossed off, and the reason typed so far. */
  readonly crossing: { readonly n: number; readonly reason: string } | null;
  readonly sending: ReadonlySet<number>;
  /** The row that is dragged, and before which it would go: `null` for the end, undefined for where it is. */
  readonly drag: { readonly item: number; readonly before: number | null | undefined } | undefined;
  readonly candidates: boolean;
}

export interface QueueActions {
  type(change: Partial<Pick<Adding, 'text' | 'when' | 'at' | 'each' | 'routine'>>): void;
  add(): void;
  open(n: number): void;
  /** The page of the scheduled task one came from. */
  openTask(id: string, name: string): void;
  /** Open the source topic an entry was added from. */
  openTopic(id: string): void;
  retry(n: number): void;
  grab(ev: PointerEvent, n: number): void;
  /** One place up or down. */
  shift(n: number, by: -1 | 1): void;
  cross(n: number, reason: string): void;
  /** Opens or closes the reason of a crossing-off, or takes what is typed there. */
  reason(value: { n: number; reason: string } | null): void;
  /** The same for its time. */
  timing(value: QueueState['timing']): void;
  /** `null`: as soon as it is its turn. */
  time(n: number, at: number | null): void;
  /** Whether that one is checked. */
  verify(n: number, need: boolean): void;
  foldCandidates(): void;
}

export interface QueueView {
  readonly id: string;
  readonly branch: string | undefined;
  /** All that is not over. */
  readonly entries: readonly IteratePanelEntry[];
  /** What is lined up, as it is drawn now. */
  readonly next: readonly IteratePanelEntry[];
  readonly state: QueueState;
  readonly actions: QueueActions;
  readonly opened: (n: number) => Opened<IterateEntry> | undefined;
  readonly tz: string;
  readonly routines: RoutinesView;
  /** On a phone Enter begins a new line, as in the message box. */
  readonly narrow: boolean;
  readonly now: number;
}

export const isLinedUp = (e: IteratePanelEntry): boolean => e.state === 'queued' || e.state === 'rough';

export const addId = (iteration: string): string => `it-${iteration}-add`;
export const timeId = (iteration: string, n: number): string => `it-${iteration}-time-${n}`;
export const crossId = (iteration: string, n: number): string => `it-${iteration}-cross-${n}`;

const SOURCE = {
  person: 'iterate.source.person',
  main: 'iterate.source.main',
  routine: 'iterate.source.routine',
  schedule: 'iterate.source.schedule',
  check: 'iterate.source.check',
} as const satisfies Record<EntrySource, MessageKey>;

const WAIT_PATHS = 3;

function overlapList(paths: readonly string[]): string {
  const shown = paths.slice(0, WAIT_PATHS).join(', ');
  return paths.length > WAIT_PATHS ? tr('iterate.landHold.more', { files: shown, count: paths.length - WAIT_PATHS }) : shown;
}

/** What is still to happen to the job another waits for: the person takes it, it goes in, or it is done, again when newer code got in its way. */
function dueText(e: IteratePanelEntry | undefined): MessageKey {
  if (e?.state !== 'waiting' || e.item?.state === 'rework') return 'iterate.wait.done';
  return e.item?.state === 'accepted' ? 'iterate.wait.landing' : 'iterate.wait.taken';
}

function entryWaitText(wait: Extract<NonNullable<IteratePanelEntry['wait']>, { why: 'entry' }>, entries: readonly IteratePanelEntry[], branch: string | undefined): string {
  if (branch === undefined) return tr('iterate.here.wait', { n: wait.n });
  const other = entries.find((e) => e.n === wait.n);
  if (!wait.paths?.length) return tr(dueText(other), { n: wait.n });
  const files = overlapList(wait.paths);
  if (other?.state === 'waiting' && other.item?.state !== 'rework') {
    return tr(other.item?.state === 'accepted' ? 'iterate.wait.landingActual' : 'iterate.wait.takenActual', { n: wait.n, files });
  }
  return tr(wait.basis === 'actual' ? 'iterate.wait.doneActual' : 'iterate.wait.donePlanned', { n: wait.n, files });
}

/** What one waits for, in words. */
export function waitText(wait: NonNullable<IteratePanelEntry['wait']>, entries: readonly IteratePanelEntry[], now: number, tz: string, branch: string | undefined): string {
  switch (wait.why) {
    case 'line':
      return tr('iterate.wait.line');
    case 'time':
      return tr('iterate.wait.time', { time: inZone(stamp(wait.until, now, tz), tz) });
    case 'hours':
      return tr('iterate.when.waitHours', { time: inZone(stamp(wait.until, now, tz), tz) });
    case 'entry':
      return entryWaitText(wait, entries, branch);
    case 'alone':
      return wait.n === undefined ? tr('iterate.wait.alone') : tr('iterate.wait.beside', { n: wait.n });
    case 'quota':
      return wait.until === undefined ? tr('iterate.wait.quota') : tr('iterate.wait.quotaUntil', { time: iterateTime(wait.until, now, tz) });
    case 'budget':
      return tr('iterate.wait.budget', { time: inZone(stamp(wait.until, now, tz), tz) });
    case 'rest':
      return wait.until === undefined ? tr('iterate.wait.rest') : tr('iterate.wait.restUntil', { time: iterateTime(wait.until, now, tz) });
    case 'paused':
      return tr('iterate.wait.paused');
    case 'draft':
      return tr('iterate.wait.draft');
    case 'queue':
      return tr('iter.wait.queue');
    default: {
      const _exhaustive: never = wait;
      return _exhaustive;
    }
  }
}

const WHENS = [
  { value: 'now', label: 'iterate.when.now' },
  { value: 'at', label: 'iterate.when.at' },
  { value: 'again', label: 'iterate.when.repeat' },
] as const satisfies ReadonlyArray<{ value: Adding['when']; label: MessageKey }>;

/** How many jobs the text is, when each of its lines is one. Where a sentence is done as it stands a list of them is most likely that. */
export function jobsIn({ text, when, each }: Adding, branch: string | undefined): number {
  const lines = text.split('\n').filter((l) => l.trim()).length;
  return when !== 'again' && lines > 1 && (each ?? branch === undefined) ? lines : 1;
}

/** Whether all is there that it takes. */
export function isReady({ text, when, at, routine }: Adding, tz: string): boolean {
  if (!text.trim()) return false;
  return when === 'now' || (when === 'at' ? momentOf(at, tz) !== undefined : routineProblem({ ...routine, what: text }) === undefined);
}

function renderAdd({ id, branch, state: { adding }, actions, narrow, tz }: QueueView): TemplateResult {
  const many = jobsIn(adding, branch);
  const lines = adding.when !== 'again' && adding.text.split('\n').filter((l) => l.trim()).length > 1;
  const { text, when, at, routine, sending } = adding;
  const ready = isReady(adding, tz) && !sending;
  return html`<form
    class="it-add"
    @submit=${(ev: Event) => {
      ev.preventDefault();
      if (ready) actions.add();
    }}
  >
    <div class="it-add-what">
      <textarea
        id=${addId(id)}
        class="it-field"
        rows="1"
        maxlength="4000"
        aria-label=${tr('iterate.add')}
        placeholder=${when === 'again' ? tr('iterate.when.whatHint') : trPage(branch, 'iterate.addHint')}
        .value=${text}
        @input=${(ev: Event) => {
          const box = ev.currentTarget as HTMLTextAreaElement;
          actions.type({ text: box.value });
          box.style.height = 'auto';
          box.style.height = `${box.scrollHeight + 2}px`;
        }}
        @keydown=${(ev: KeyboardEvent) => {
          if (ev.key !== 'Enter' || ev.isComposing || ev.shiftKey || ev.altKey || (narrow && !ev.ctrlKey && !ev.metaKey)) return;
          ev.preventDefault();
          if (ready) actions.add();
        }}
      ></textarea>
      <button type="submit" class="fh-btn fh-btn--primary" data-it-act="add" ?disabled=${!ready}>${many > 1 && !sending ? tr('iterate.addMany', { count: many }) : tr(sending ? 'common.adding' : when === 'again' ? 'iterate.when.addRoutine' : 'iterate.add')}</button>
    </div>
    ${lines ? html`<div class="it-each" data-it-each>${renderSwitch({ checked: many > 1, ariaLabel: tr('iterate.each'), onChange: (each) => actions.type({ each }) })}<span>${tr('iterate.each')}</span></div>` : nothing}
    <div data-it-add-when>
      ${renderSegmented({
        kind: 'value',
        value: when,
        ariaLabel: tr('iterate.when.which'),
        options: WHENS.map((w) => ({ value: w.value, label: tr(w.label) })),
        onChange: (value) => actions.type({ when: WHENS.find((w) => w.value === value)?.value ?? 'now' }),
      })}
    </div>
    ${when === 'at' ? renderMoment({ id: `${addId(id)}-at`, label: tr('iterate.when.at'), value: at, tz, onInput: (value) => actions.type({ at: value }) }) : nothing}
    ${when === 'again' ? renderRoutineFields(addId(id), routine, tz, (change) => actions.type({ routine: { ...routine, ...change } })) : nothing}
  </form>`;
}

/** Another time for one that nobody has begun. */
function renderTiming({ id, state, actions, tz }: QueueView, e: IteratePanelEntry, timing: NonNullable<QueueState['timing']>): TemplateResult {
  const { n, at } = timing;
  const busy = state.sending.has(n);
  const moment = momentOf(at, tz);
  return html`<div class="it-refuse" data-it-timing>
    ${renderMoment({ id: timeId(id, n), label: tr('iterate.when.at'), value: at, tz, onInput: (value) => actions.timing({ ...timing, at: value }) })}
    <div class="it-acts">
      <button type="button" class="fh-btn fh-btn--secondary" ?disabled=${busy} @click=${() => actions.timing(null)}>${tr('common.cancel')}</button>
      ${e.notBefore === undefined ? nothing : html`<button type="button" class="fh-btn fh-btn--secondary" data-it-act="time-off" ?disabled=${busy} @click=${() => actions.time(n, null)}>${tr('iterate.when.now')}</button>`}
      <button type="button" class="fh-btn fh-btn--primary" data-it-act="time-set" ?disabled=${busy || moment === undefined} @click=${() => moment !== undefined && actions.time(n, moment)}>${tr('iterate.when.set')}</button>
    </div>
  </div>`;
}

function renderCrossing({ id, state, actions }: QueueView, n: number, reason: string): TemplateResult {
  const box = crossId(id, n);
  const busy = state.sending.has(n);
  return html`<div class="it-refuse">
    <label class="tp-hint" for=${box}>${tr('iterate.crossWhy')}</label>
    <textarea
      id=${box}
      class="it-field"
      rows="2"
      maxlength="4000"
      .value=${reason}
      @input=${(ev: Event) => actions.reason({ n, reason: (ev.currentTarget as HTMLTextAreaElement).value })}
    ></textarea>
    <div class="it-acts">
      <button type="button" class="fh-btn fh-btn--secondary" ?disabled=${busy} @click=${() => actions.reason(null)}>${tr('common.cancel')}</button>
      <button type="button" class="fh-btn fh-btn--danger" data-it-act="cross-off" ?disabled=${busy} @click=${() => actions.cross(n, reason.trim())}>${tr('iterate.cross')}</button>
    </div>
  </div>`;
}

/** All there is of one that nobody works on any more or yet: the words it came in, what is asked, and its steps so far. */
export function renderEntry(opened: Opened<IterateEntry>, o: RecordView, retry: () => void): TemplateResult {
  const { whole, error } = opened;
  if (error) return renderFailed(error, retry);
  if (!whole) return html`<p class="it-lead">${tr('common.loading')}</p>`;
  const asked = whole.what || whole.done ? whole : undefined;
  const { touches, words, picked, steps, note } = whole;
  const more = Boolean(asked || steps?.length || note);
  return html`${words || touches?.length
      ? html`<div class="it-details">
          ${words ? detailRow('iterate.f.words', words) : nothing}
          ${touches?.length ? html`<div class="it-dt">${tr('iterate.f.touches')}</div><div class="it-dd it-files">${touches.map((f) => html`<code>${f}</code>`)}</div>` : nothing}
        </div>`
      : nothing}
    ${more || !words ? renderJobRecord({ asked, picked, steps, note }, o) : nothing}`;
}

/** Which scheduled task brought it: by name to its page, and by its id once that is deleted. */
function renderTask({ id, name }: NonNullable<IteratePanelEntry['task']>, actions: QueueActions): TemplateResult {
  if (name === undefined) return html`${tr('iterate.source.taskGone', { id })}`;
  return html`${tr('iterate.source.task')} <button type="button" class="it-task" data-it-task=${id} title=${tr('iterate.openTask')} @click=${() => actions.openTask(id, name)}>${name}</button>`;
}

/** The agent and topic that added this entry from outside the iteration, clickable when it is a WebUI topic. */
function renderOrigin({ agent, topic, thread, title }: NonNullable<IteratePanelEntry['origin']>, actions: QueueActions): TemplateResult {
  const label = title || topic;
  if (!thread) return html`${tr('iterate.source.agentPlain', { agent, topic: label })}`;
  return html`${tr('iterate.source.agent', { agent })} <button type="button" class="it-task" data-it-origin=${thread} title=${tr('iterate.openTopic')} @click=${() => actions.openTopic(thread)}>${label}</button>`;
}

/** Where it came from, when, and what it will change. */
function renderFrom(e: IteratePanelEntry, now: number, actions: QueueActions): TemplateResult {
  const [first, ...others] = e.touches ?? [];
  const who = e.origin ? renderOrigin(e.origin, actions) : e.task ? renderTask(e.task, actions) : tr(SOURCE[e.source]);
  return html`<span title=${new Date(e.at).toLocaleString()}>${who} · ${schedAgo(e.at, now)}</span>
    ${first ? html`<span class="it-touch"><code>${first}</code>${others.length ? ` +${others.length}` : nothing}</span>` : nothing}`;
}

function renderGrip(actions: QueueActions, n: number): TemplateResult {
  const label = tr('iterate.grip', { n });
  return html`<button
    type="button"
    class="it-grip"
    data-it-grip=${n}
    title=${label}
    aria-label=${label}
    @pointerdown=${(ev: PointerEvent) => actions.grab(ev, n)}
    @keydown=${(ev: KeyboardEvent) => {
      if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
      ev.preventDefault();
      actions.shift(n, ev.key === 'ArrowUp' ? -1 : 1);
    }}
  >${unsafeHTML(icon('menu'))}</button>`;
}

function renderActs({ state, actions, tz }: QueueView, { n, notBefore }: IteratePanelEntry, shifts: { readonly first: boolean; readonly last: boolean } | undefined): TemplateResult {
  const button = (act: string, glyph: 'arrowUp' | 'arrowDown' | 'clock' | 'cross', label: MessageKey, off: boolean, run: () => void, cls = ''): TemplateResult =>
    html`<button type="button" class=${`fh-btn fh-btn--ghost${cls}`} data-it-act=${act} ?disabled=${off} @click=${run}>${unsafeHTML(icon(glyph))}<span>${tr(label)}</span></button>`;
  return html`<div class="it-next-acts">
    ${shifts
      ? html`${button('earlier', 'arrowUp', 'iterate.earlier', shifts.first, () => actions.shift(n, -1), ' it-shift')}
          ${button('later', 'arrowDown', 'iterate.later', shifts.last, () => actions.shift(n, 1), ' it-shift')}
          ${button('time', 'clock', 'iterate.when.time', state.sending.has(n), () => actions.timing({ n, ...(notBefore === undefined ? { at: '' } : { at: localOf(notBefore, tz), was: notBefore }) }))}`
      : nothing}
    ${button('cross', 'cross', 'iterate.cross', state.sending.has(n), () => actions.reason({ n, reason: '' }))}
  </div>`;
}

/** Marks on a row while one is dragged: that one, and the line where it would go. */
function dragClass(drag: QueueState['drag'], n: number, last: boolean): string {
  if (!drag) return '';
  if (drag.item === n) return drag.before === null && last ? ' is-held is-after' : ' is-held';
  return drag.before === n ? ' is-before' : drag.before === null && last ? ' is-after' : '';
}

function renderWaits({ entries, now, tz, branch }: QueueView, e: IteratePanelEntry): TemplateResult | typeof nothing {
  const { wait } = e;
  const rough = e.notBefore !== undefined && e.notBefore > now ? `${tr('iterate.wait.rough')} · ${tr('iterate.wait.time', { time: inZone(stamp(e.notBefore, now, tz), tz) })}` : tr('iterate.wait.rough');
  const text = e.state === 'rough' ? rough : wait ? waitText(wait, entries, now, tz, branch) : '';
  return text ? html`<span class=${`it-wait-for${wait && wait.why !== 'line' ? ' is-held-up' : ''}`} data-it-waits>${text}</span> ` : nothing;
}

function renderRow(view: QueueView, e: IteratePanelEntry, at: number): TemplateResult {
  const { state, actions, now, tz } = view;
  const { n } = e;
  const opened = view.opened(n);
  const crossing = state.crossing?.n === n ? state.crossing : null;
  const timing = state.timing?.n === n ? state.timing : null;
  const last = at === view.next.length - 1;
  const sorts = isLinedUp(e) ? { first: at === 0, last } : undefined;
  return html`<article class=${`it-next${opened ? ' is-open' : ''}${sorts ? dragClass(state.drag, n, last) : ''}`} data-it-next=${n} data-it-key=${`next ${n}`}>
    <div class="it-next-row">
      ${sorts ? renderGrip(actions, n) : nothing}
      <button type="button" class="it-item-title" aria-expanded=${opened ? 'true' : 'false'} @click=${() => actions.open(n)}>
        <span class="it-item-name"><b>${tr('iter.job', { n })}</b> ${e.title}</span>
        ${e.state === 'rough' ? html`<span class="fh-pill fh-pill--neutral">${tr('iterate.rough')}</span>` : nothing}
        ${unsafeHTML(icon('chevronDown'))}
      </button>
    </div>
    <div class="it-next-sub">${renderWaits(view, e)}${renderFrom(e, now, actions)}${checkText(e) ? html`<span data-it-check-text>${checkText(e)}</span>` : nothing}</div>
    ${e.crossable && !crossing && !timing ? html`${renderCheckSwitch(e, state.sending.has(n), actions.verify)}${renderActs(view, e, sorts)}` : nothing}${crossing ? renderCrossing(view, n, crossing.reason) : nothing}${timing ? renderTiming(view, e, timing) : nothing}
    ${opened ? html`<div class="it-whole" data-it-whole>${renderEntry(opened, { now, waits: false, tz }, () => actions.retry(n))}</div>` : nothing}
  </article>`;
}

const rowsOf = (view: QueueView, list: readonly IteratePanelEntry[]): unknown => repeat(list, (e) => e.n, (e, at) => renderRow(view, e, at));

export function renderQueue(view: QueueView): TemplateResult {
  const { entries, next, state, actions } = view;
  const candidates = entries.filter((e) => e.state === 'candidate');
  return html`<section class="it-sect" data-it-part="next">
    <h3 class="it-h" data-it-key="next">${tr('iterate.next')}${next.length ? html` <span class="it-count">${next.length}</span>` : nothing}</h3>
    ${renderAdd(view)}
    <div class="it-list" data-it-sort>${next.length ? rowsOf(view, next) : html`<div class="it-none">${tr('iterate.nextNone')}</div>`}</div>
    ${renderRoutines(view.routines)}
    ${candidates.length
      ? html`<div class="it-candidates">
          <button type="button" class=${`it-fold${state.candidates ? ' is-open' : ''}`} data-it-act="candidates" aria-expanded=${state.candidates ? 'true' : 'false'} @click=${() => actions.foldCandidates()}>
            ${unsafeHTML(icon('chevronDown'))}<span>${tr('iterate.candidates', { count: candidates.length })}</span>
          </button>
          ${state.candidates ? html`<p class="it-lead">${tr('iterate.candidatesHint')}</p><div class="it-list">${rowsOf(view, candidates)}</div>` : nothing}
        </div>`
      : nothing}
  </section>`;
}
