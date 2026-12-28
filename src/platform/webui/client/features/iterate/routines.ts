import type { IterateRoutine } from '../../../../../core/iterate.js';
import type { IteratePanelDetail, IteratePanelEntry, IteratePanelItem, IteratePanelOp } from '../../../../workbench.js';
import { projectPath } from '../../../../../core/project-path.js';
import { icon } from '../../../icons.js';
import type { FhDropdownElement } from '../../components/index.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderNotice } from '../../components/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import { repeat } from 'lit-html/directives/repeat.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { type Again, againOf, cronText, inZone, renderAgain, stamp } from './when.js';
import { iterateCameTo, trOn } from './words.js';

/** Jobs that come again and again: what is written of one, and the rows they have under what comes next. */

/** One as it is written. `id`: of one that is there already. */
export interface RoutineDraft {
  readonly id?: string;
  readonly again: Again;
  readonly what: string;
  readonly done: string;
  readonly verify: string;
  readonly touches: string;
  readonly check: 'as' | 'yes' | 'no';
}

/** One that is there already, while it is written anew: the draft, and how it was when that was begun. `theirs`: it is not like that any more. */
export interface RoutineEdit {
  readonly draft: RoutineDraft;
  readonly read: RoutineDraft;
  readonly theirs?: true;
}

const CHECKS = ['as', 'yes', 'no'] as const satisfies ReadonlyArray<RoutineDraft['check']>;
const CHECK_NAME = { as: 'iterate.check.as', yes: 'iterate.check.yes', no: 'iterate.check.no' } as const satisfies Record<RoutineDraft['check'], MessageKey>;

export const NEW_ROUTINE: RoutineDraft = { again: againOf('0 9 * * *'), what: '', done: '', verify: '', touches: '', check: 'as' };

export const draftOf = ({ id, cron, what, done = '', verify, touches = [], check }: IterateRoutine): RoutineDraft => ({ id, again: againOf(cron), what, done, verify, touches: touches.join(', '), check: check === undefined ? 'as' : check ? 'yes' : 'no' });

const linesOf = (text: string): string[] => text.split(/[\n,，、]/).map((l) => l.trim()).filter(Boolean);

/** What is missing of it or wrong with it, in one sentence. */
export function routineProblem({ again, what, verify, touches }: RoutineDraft): string | undefined {
  if (!what.trim()) return tr('iterate.when.needWhat');
  if (!again.cron.trim()) return tr('iterate.when.needCron');
  if (!verify.trim()) return tr('iterate.when.needVerify');
  const bad = linesOf(touches).find((p) => projectPath(p) === undefined);
  return bad === undefined ? undefined : tr('iterate.badPath', { path: bad });
}

/** What the daemon is asked. `off`: as the one that is there. */
export function routineOp({ id, again, what, done, verify, touches, check }: RoutineDraft, off = false): Extract<IteratePanelOp, { op: 'routine' }> {
  const files = linesOf(touches);
  return {
    op: 'routine',
    ...(id ? { id } : {}),
    cron: again.cron.trim(),
    what: what.trim(),
    ...(done.trim() ? { done: done.trim() } : {}),
    verify: verify.trim(),
    ...(files.length ? { touches: files } : {}),
    ...(check === 'as' ? {} : { check: check === 'yes' }),
    ...(off ? { off: true } : {}),
  };
}

export const sameRoutine = (a: RoutineDraft, b: RoutineDraft): boolean => JSON.stringify(routineOp(a)) === JSON.stringify(routineOp(b));

/** `theirs` with what is `mine` that is not as it was `read`. */
export function mergedRoutine(theirs: RoutineDraft, mine: RoutineDraft, read: RoutineDraft): RoutineDraft {
  const changed = Object.fromEntries((['what', 'done', 'verify', 'touches', 'check'] as const).filter((k) => mine[k] !== read[k]).map((k) => [k, mine[k]]));
  return { ...theirs, ...changed, ...(mine.again.cron === read.again.cron ? {} : { again: mine.again }) };
}

function textField(id: string, label: MessageKey, value: string, o: { rows: number; max: number; hint?: MessageKey }, onInput: (value: string) => void): TemplateResult {
  return html`<label class="tp-label" for=${id}>${tr(label)}</label>
    <textarea id=${id} class="it-field" rows=${o.rows} maxlength=${o.max} placeholder=${o.hint ? tr(o.hint) : nothing} .value=${value} @input=${(ev: Event) => onInput((ev.currentTarget as HTMLTextAreaElement).value)}></textarea>`;
}

/** All of one but its first box, which a new one shares with a job that comes once. */
export function renderRoutineFields(id: string, draft: RoutineDraft, tz: string, patch: (change: Partial<RoutineDraft>) => void): TemplateResult {
  return html`<div class="it-routine-form">
    ${renderAgain({ id: `${id}-again`, value: draft.again, tz, onChange: (again) => patch({ again }) })}
    ${textField(`${id}-verify`, 'iterate.when.verify', draft.verify, { rows: 2, max: 8000, hint: draft.check === 'no' ? 'iterate.check.verifyHint' : 'iterate.when.verifyHint' }, (verify) => patch({ verify }))}
    ${textField(`${id}-done`, 'iterate.when.done', draft.done, { rows: 2, max: 8000 }, (done) => patch({ done }))}
    ${textField(`${id}-touches`, 'iterate.when.touches', draft.touches, { rows: 1, max: 4000, hint: 'iterate.when.touchesHint' }, (touches) => patch({ touches }))}
    <label class="tp-label" for=${`${id}-check`}>${tr('iterate.check.title')}</label>
    <fh-dropdown id=${`${id}-check`} class="skill-field" .value=${draft.check} @change=${(ev: Event) => patch({ check: CHECKS.find((c) => c === (ev.currentTarget as FhDropdownElement).value) ?? 'as' })}>
      ${CHECKS.map((c) => html`<option value=${c} ?selected=${draft.check === c}>${tr(CHECK_NAME[c])}</option>`)}
    </fh-dropdown>
    <div class="tp-hint">${tr('iterate.when.routineHint')}</div>
  </div>`;
}

export interface RoutineActions {
  /** Opens it to be written anew, as it is now; `null` puts it away. */
  open(routine: IterateRoutine | null): void;
  type(change: Partial<RoutineDraft>): void;
  /** `force`: what was changed here goes over what somebody else made of it, and the rest is theirs. */
  save(force: boolean): void;
  turn(routine: IterateRoutine, off: boolean): void;
  drop(routine: IterateRoutine): void;
}

export interface RoutinesView {
  readonly iteration: string;
  readonly detail: IteratePanelDetail;
  readonly editing: RoutineEdit | null;
  readonly sending: ReadonlySet<string>;
  readonly actions: RoutineActions;
  readonly now: number;
}

export const routineId = (iteration: string, id: string): string => `it-${iteration}-routine-${id}`;

const IS = { queued: 'iterate.when.isQueued', rough: 'iterate.when.isQueued', candidate: 'iterate.when.isQueued', doing: 'iterate.when.isDoing', waiting: 'iterate.when.isWaiting' } as const satisfies Record<IteratePanelEntry['state'], MessageKey>;
const ITEM_STATE = { accepted: 'iter.state.accepted', blocked: 'iter.state.blocked', rework: 'iter.state.rework' } as const satisfies Record<Exclude<IteratePanelItem['state'], 'waiting'>, MessageKey>;
const SKIPPED = { busy: 'iterate.when.skippedBusy', missed: 'iterate.when.skippedMissed', paused: 'iterate.when.skippedPaused' } as const satisfies Record<NonNullable<NonNullable<IterateRoutine['last']>['skipped']>, MessageKey>;

function entryText(entry: IteratePanelEntry, n: number, branch: string | undefined): string {
  if (entry.state === 'waiting' && entry.item && entry.item.state !== 'waiting') {
    return `${tr('iter.job', { n })} · ${trOn(branch, ITEM_STATE[entry.item.state])}`;
  }
  return tr(IS[entry.state], { n });
}

/** What came of it the last time: how its job stands or ended, or why there was none. */
function lastText({ last }: IterateRoutine, { detail, now }: RoutinesView): string {
  if (!last) return '';
  const { n = 0, planned, skipped } = last;
  const entry = detail.entries.find((e) => e.n === n);
  const over = detail.recent.find((r) => r.key === String(n));
  const how = skipped ? tr(SKIPPED[skipped], { n }) : entry ? entryText(entry, n, detail.row.project.branch) : over ? `${tr('iter.job', { n })} · ${iterateCameTo(over, detail.row.project.branch)}` : tr('iter.job', { n });
  return tr('iterate.when.last', { when: stamp(planned, now, detail.row.tz), how });
}

function nextText(r: RoutinesView['detail']['routines'][number], { detail, now }: RoutinesView): string {
  if (r.off) return tr('iterate.when.off');
  if (r.next !== undefined) return tr('iterate.when.next', { when: stamp(r.next, now, detail.row.tz) });
  return detail.row.status === 'paused' ? tr('iterate.wait.paused') : detail.row.status === 'draft' ? tr('iterate.wait.draft') : '';
}

function renderRow(view: RoutinesView, r: RoutinesView['detail']['routines'][number]): TemplateResult {
  const { iteration, detail, editing, sending, actions } = view;
  const { draft, theirs } = editing?.draft.id === r.id ? editing : {};
  const busy = sending.has(r.id);
  const id = routineId(iteration, r.id);
  const button = (act: string, label: MessageKey, glyph: 'pencil' | 'pause' | 'play' | 'trash', run: () => void): TemplateResult =>
    html`<button type="button" class="fh-btn fh-btn--ghost" data-it-act=${act} ?disabled=${busy} @click=${run}>${unsafeHTML(icon(glyph))}<span>${tr(label)}</span></button>`;
  return html`<article class=${`it-next it-routine${r.off ? ' is-off' : ''}`} data-it-routine=${r.id} data-it-key=${`routine ${r.id}`}>
    <div class="it-next-row"><span class="it-item-name">${r.what.split('\n')[0]}</span></div>
    <div class="it-next-sub">
      <span>${inZone(cronText(r.cron), detail.row.tz)}</span>
      ${nextText(r, view) ? html`<span data-it-comes>${nextText(r, view)}</span>` : nothing}
      ${r.check === undefined ? nothing : html`<span>${tr(r.check ? 'iterate.check.onPerson' : 'iterate.check.offPerson')}</span>`}
      ${r.last ? html`<span data-it-last class=${r.last.skipped ? 'is-held-up' : ''}>${lastText(r, view)}</span>` : nothing}
    </div>
    ${draft
      ? html`<div class="it-refuse">
          ${textField(`${id}-what`, 'iterate.when.whatHint', draft.what, { rows: 2, max: 8000 }, (what) => actions.type({ what }))}
          ${renderRoutineFields(id, draft, detail.row.tz, (change) => actions.type(change))}
          ${theirs
            ? renderNotice({
                tone: 'warn',
                message: tr('iterate.when.routineConflict'),
                actions: html`<button type="button" class="fh-btn fh-btn--secondary" data-it-act="routine-reload" ?disabled=${busy} @click=${() => actions.open(r)}>${tr('iterate.takeTheirs')}</button>
                  <button type="button" class="fh-btn fh-btn--secondary" data-it-act="routine-force" ?disabled=${busy || routineProblem(draft) !== undefined} @click=${() => actions.save(true)}>${tr('iterate.keepMine')}</button>`,
              })
            : nothing}
          <div class="it-acts">
            <button type="button" class="fh-btn fh-btn--secondary" ?disabled=${busy} @click=${() => actions.open(null)}>${tr('common.cancel')}</button>
            <button type="button" class="fh-btn fh-btn--primary" data-it-act="routine-save" ?disabled=${busy || routineProblem(draft) !== undefined} @click=${() => actions.save(false)}>${tr('common.save')}</button>
          </div>
        </div>`
      : html`<div class="it-next-acts">
          ${button('routine-edit', 'common.edit', 'pencil', () => actions.open(r))}
          ${r.off ? button('routine-on', 'iterate.when.turnOn', 'play', () => actions.turn(r, false)) : button('routine-off', 'iterate.when.turnOff', 'pause', () => actions.turn(r, true))}
          ${button('routine-drop', 'common.delete', 'trash', () => actions.drop(r))}
        </div>`}
  </article>`;
}

export function renderRoutines(view: RoutinesView): TemplateResult | typeof nothing {
  const { routines } = view.detail;
  if (!routines.length) return nothing;
  return html`<div class="it-candidates" data-it-routines>
    <h4 class="it-sub">${tr('iterate.when.routines')} <span class="it-count">${routines.length}</span></h4>
    <div class="it-list">${repeat(routines, (r) => r.id, (r) => renderRow(view, r))}</div>
  </div>`;
}
