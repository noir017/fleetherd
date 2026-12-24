import type { IterateAsk, IterateRecord } from '../../../../../core/iterate.js';
import type { IteratePanelDetail } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderNotice } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { computeLineDiff } from '../skills/history-diff.js';
import { ageClock, schedAgo } from '../topics/age.js';
import { repeat } from 'lit-html/directives/repeat.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { isWaiting } from './actions.js';
import { type EvidenceState, renderEvidence, renderPlaying } from './evidence.js';
import { type RecordView, renderJobRecord } from './job-record.js';
import type { RecordList } from './record-list.js';
import { type JobTalks, renderTalks } from './talks.js';
import { renderTook, renderTotal } from './took.js';
import { iterateDrafting, iterateOutcome } from './words.js';

/** A page being written: `text` is what is in the box, unlike what was last read once `dirty`. */
export interface PageDraft {
  readonly text: string;
  readonly dirty: boolean;
  readonly saving: boolean;
  /** Somebody else wrote it since it was read here. */
  readonly conflict: boolean;
}

export interface PageActions {
  input(text: string): void;
  save(force: boolean): void;
  /** Drop what is typed for what is there now. */
  reload(): void;
}

function editor(name: string, draft: PageDraft, placeholder: string, actions: PageActions, max: number): TemplateResult {
  return html`${draft.conflict
      ? renderNotice({
          tone: 'warn',
          message: tr('iterate.conflict'),
          actions: html`<button type="button" class="fh-btn fh-btn--secondary" data-it-act="reload" @click=${() => actions.reload()}>${tr('iterate.takeTheirs')}</button>
            <button type="button" class="fh-btn fh-btn--secondary" data-it-act="force" @click=${() => actions.save(true)}>${tr('iterate.keepMine')}</button>`,
        })
      : nothing}
    <textarea
      name=${name}
      class="it-page"
      aria-label=${placeholder}
      placeholder=${placeholder}
      maxlength=${max}
      .value=${draft.text}
      @input=${(ev: Event) => actions.input((ev.currentTarget as HTMLTextAreaElement).value)}
      @keydown=${(ev: KeyboardEvent) => {
        if (ev.key !== 's' || !(ev.ctrlKey || ev.metaKey)) return;
        ev.preventDefault();
        if (draft.dirty && !draft.saving) actions.save(false);
      }}
    ></textarea>`;
}

function saveBar(draft: PageDraft, note: string, actions: PageActions): TemplateResult {
  return html`<div class="it-savebar">
    <span class="it-savenote">${draft.dirty ? tr('iterate.unsaved') : note}</span>
    <button type="button" class="fh-btn fh-btn--primary" data-it-act="save" ?disabled=${!draft.dirty || draft.saving} @click=${() => actions.save(false)}>
      ${tr(draft.saving ? 'common.saving' : 'common.save')}
    </button>
  </div>`;
}

function renderDiff(before: string, after: string): TemplateResult {
  const { lines } = computeLineDiff(before, after, 2);
  return html`<div class="sc-diff it-diff" role="group" aria-label=${tr('iterate.diffAria')}>
    ${lines.map((l) => (l.kind === 'hunk' ? html`<div class="d-skip">⋯</div>` : html`<div class=${l.kind === 'add' ? 'd-add' : l.kind === 'del' ? 'd-del' : ''}>${l.text}</div>`))}
  </div>`;
}

export interface DirectionView {
  readonly detail: IteratePanelDetail;
  readonly draft: PageDraft;
  readonly actions: PageActions;
  readonly decide: (ask: IterateAsk, agree: boolean) => void;
  readonly deciding: boolean;
  readonly now: number;
}

/** The direction, with a suggested change of it above: what goes and what comes, and a yes or a no. */
export function renderDirection(view: DirectionView): TemplateResult {
  const { detail, draft, actions, now } = view;
  const { direction, asks, row } = detail;
  const suggested = asks.filter((a) => a.direction !== undefined);
  const by = tr(direction.by === 'person' ? 'iterate.byYou' : 'iterate.byMain', { when: schedAgo(direction.at, now) });
  const empty = row.status === 'draft' && !direction.text && !draft.dirty;
  const unsure = row.status === 'draft' ? asks.find((a) => a.direction === undefined) : undefined;
  return html`${suggested.map(
      (a) => html`<section class="it-sect it-suggest" data-it-suggest=${a.id}>
        <h3 class="it-h">${tr('iter.askDirection')}</h3>
        <p class="it-reason">${a.question}</p>
        ${renderDiff(direction.text, a.direction ?? '')}
        <div class="it-acts">
          <button type="button" class="fh-btn fh-btn--secondary" data-it-act="disagree" ?disabled=${view.deciding} @click=${() => view.decide(a, false)}>${tr('iterate.disagree')}</button>
          <button type="button" class="fh-btn fh-btn--primary" data-it-act="agree" ?disabled=${view.deciding} @click=${() => view.decide(a, true)}>${tr('iterate.agree')}</button>
        </div>
      </section>`,
    )}
    ${unsure
      ? html`<section class="it-sect" data-it-unsure>
          <h3 class="it-h">${tr('iterate.draftUnsure')}</h3>
          <p class="it-reason">${unsure.question}</p>
        </section>`
      : nothing}
    <section class="it-sect it-grow">
      ${empty ? html`<p class="it-lead">${tr(iterateDrafting(row) ? 'iterate.draftingLead' : 'iterate.draftNone')}</p>` : nothing}
      ${editor('direction', draft, tr('iterate.directionHint'), actions, 8000)}
      ${saveBar(draft, direction.text ? by : '', actions)}
    </section>`;
}

/** The status page: the main agent's account of where the project stands, which the person may correct. */
export function renderStatusPage(detail: IteratePanelDetail, draft: PageDraft, actions: PageActions, now: number): TemplateResult {
  const { page } = detail;
  if (!page.ok) {
    return html`<section class="it-sect it-grow">
      ${renderNotice({
        tone: 'err',
        message: page.text === undefined ? page.error : html`${page.error}<br />${tr('iterate.oldCopy', { when: page.at ? ageClock(page.at, new Date(now)) : '' })}`,
      })}
      ${page.text === undefined ? nothing : html`<pre class="it-page is-read">${page.text}</pre>`}
    </section>`;
  }
  return html`<section class="it-sect it-grow">
    ${editor('status', draft, tr('iterate.statusHint'), actions, 20_000)}
    ${saveBar(draft, page.mtimeMs && page.text ? tr('iterate.changedAt', { when: schedAgo(page.mtimeMs, now) }) : '', actions)}
  </section>`;
}

const OUTCOME_CLASS: Readonly<Partial<Record<IterateRecord['outcome'], string>>> = { waiting: 'is-wait', landed: 'is-ok', trouble: 'is-err' };

export interface RecordsView {
  readonly ctx: PluginContext;
  readonly detail: IteratePanelDetail;
  readonly records: RecordList;
  readonly evidence: EvidenceState;
  readonly talks: JobTalks;
  readonly now: number;
}

export function renderRecords(view: RecordsView): TemplateResult {
  const { records, detail, now } = view;
  const { all } = records;
  if (all === null) return html`<div class="it-none">${tr('common.loading')}</div>`;
  const nothingYet = all.length === 0;
  return html`${nothingYet && !detail.spent?.roles.main ? nothing : renderTotal(detail.spent, now)}
    ${nothingYet
      ? html`<div class="it-none">${tr('iterate.noRecords')}</div>`
      : html`<section class="it-sect it-records">
          ${repeat(all, (r) => r.key, (r) => renderRecord(view, r))}
          ${records.more
            ? html`<button type="button" class="fh-btn fh-btn--secondary it-older" ?disabled=${records.turning} @click=${() => records.older()}>${tr(records.turning ? 'common.loading' : 'iterate.older')}</button>`
            : nothing}
        </section>`}`;
}

const isRound = (r: IterateRecord): boolean => !/^\d+$/.test(r.key);
/** A round without a job is titled with the start of its own note: one of the two is enough. */
const noteApart = (r: IterateRecord): string => (r.note?.trim() === r.title ? '' : (r.note ?? ''));

function renderRecordHead({ detail, records, now }: RecordsView, r: IterateRecord, note: string): TemplateResult {
  const round = isRound(r);
  const head = html`<span class=${`it-out ${OUTCOME_CLASS[r.outcome] ?? ''}`}>${iterateOutcome(r.outcome, detail.row.project.branch)}</span>
    <span class="it-rec-title">${round ? nothing : html`<b>${tr('iter.job', { n: r.key })}</b> `}${round && note ? '' : r.title}</span>
    <span class="it-item-age">${ageClock(r.at, new Date(now))}</span>`;
  if (round && !note) return html`<div class="it-rec-head">${head}</div>`;
  return html`<button type="button" class="it-rec-head" aria-expanded=${records.opened(r.key) ? 'true' : 'false'} @click=${() => records.toggle(r)}>
    ${head}${unsafeHTML(icon('chevronDown'))}
  </button>`;
}

function renderRecord(view: RecordsView, r: IterateRecord): TemplateResult {
  const { ctx, detail, records, evidence, talks, now } = view;
  const { id } = detail.row;
  const note = noteApart(r);
  const open = records.opened(r.key);
  const proof = r.evidence ?? [];
  // The record of a job that was taken is written again only once it is in; until then the job itself knows more.
  const item = detail.shelf.find((i) => String(i.n) === r.key);
  const waits = item !== undefined && isWaiting(item);
  return html`<div class=${`it-rec${open ? ' is-open' : ''}`} data-it-rec=${r.key}>
    ${renderRecordHead(view, r, note)}${renderTook(item ?? r, { now, waits, round: isRound(r) })}
    ${note && !open?.whole ? html`<p class="it-reason">${note}</p>` : nothing}
    ${renderEvidence(ctx, id, proof, evidence)}${renderTalks(talks, r.topics, { n: r.key, title: r.title })}${renderPlaying(id, proof, evidence)}
    ${open ? html`<div class="it-whole" data-it-whole>${renderOpen(records, r, { now, waits })}</div>` : nothing}
  </div>`;
}

function renderOpen(records: RecordList, r: IterateRecord, o: RecordView): TemplateResult {
  const { whole, error } = records.opened(r.key) ?? {};
  if (whole) return renderJobRecord(whole, o);
  if (!error) return html`<p class="it-lead">${tr('common.loading')}</p>`;
  return renderNotice({
    tone: 'err',
    message: error,
    actions: html`<button type="button" class="fh-btn fh-btn--secondary" data-it-act="retry" @click=${() => records.retry(r)}>${tr('common.retry')}</button>`,
  });
}
