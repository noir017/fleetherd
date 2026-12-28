import type { IterateRecord } from '../../../../../core/iterate.js';
import { interpretRecord, type RecordKind } from '../../../../../core/iterate-outcome.js';
import type { IteratePanelDetail } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { foreignZone } from '../schedules/describe.js';
import { ageClock } from '../topics/age.js';
import { repeat } from 'lit-html/directives/repeat.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { renderUnchecked } from './check.js';
import { type EvidenceState, renderEvidence, renderPlaying } from './evidence.js';
import { renderAfterStep } from './after.js';
import { type RecordView, renderFailed, renderFiles, renderJobRecord } from './job-record.js';
import type { RecordList } from './record-list.js';
import { type JobTalks, renderTalks } from './talks.js';
import { renderTook } from './took.js';
import { iterateCameTo } from './words.js';

/** What is over, the newest first, with a way to find one: each with what came of it and what it took, and opened all there is on record. */

export interface DoneView {
  readonly ctx: PluginContext;
  readonly detail: IteratePanelDetail;
  /** What is shown: all of them, or those that mention what was typed. */
  readonly records: RecordList;
  readonly query: string;
  /** What was typed last is still being looked for. */
  readonly searching: boolean;
  readonly search: (text: string) => void;
  /** Read again what could not be read. */
  readonly retry: () => void;
  readonly evidence: EvidenceState;
  readonly talks: JobTalks;
  readonly now: number;
}

const KIND_CLASS: Readonly<Partial<Record<RecordKind, string>>> = {
  verified_waiting: 'is-wait',
  delivered_waiting: 'is-wait',
  verified_landed: 'is-ok',
  delivered_landed: 'is-ok',
  undelivered_blocked: 'is-err',
  unverified_blocked: 'is-err',
  trouble: 'is-err',
  bypassed_undelivered: 'is-warn',
  bypassed_unverified: 'is-warn',
  legacy_unverified: 'is-warn',
};

const isRound = (r: IterateRecord): boolean => !/^\d+$/.test(r.key);
/** A round without a job is titled with the start of its own note: one of the two is enough. */
const noteApart = (r: IterateRecord): string => (r.note?.trim() === r.title ? '' : (r.note ?? ''));

function renderHead({ detail, records, now }: DoneView, r: IterateRecord, note: string): TemplateResult {
  const round = isRound(r);
  const { kind } = interpretRecord(r);
  const unchecked = kind === 'delivered_waiting' || kind === 'delivered_landed' ? true : undefined;
  const head = html`<span class=${`it-out ${KIND_CLASS[kind] ?? ''}`}>${iterateCameTo(r, detail.row.project.branch)}</span>${renderUnchecked(unchecked)}
    <span class="it-rec-title">${round ? nothing : html`<b>${tr('iter.job', { n: r.key })}</b> `}${round && note ? '' : r.title}</span>
    <span class="it-item-age">${ageClock(r.at, new Date(now), detail.row.tz)}</span>`;
  if (round && !note) return html`<div class="it-rec-head">${head}</div>`;
  return html`<button type="button" class="it-rec-head" aria-expanded=${records.opened(r.key) ? 'true' : 'false'} @click=${() => records.toggle(r)}>
    ${head}${unsafeHTML(icon('chevronDown'))}
  </button>`;
}

function renderRecord(view: DoneView, r: IterateRecord): TemplateResult {
  const { ctx, detail, records, evidence, talks, now } = view;
  const { id } = detail.row;
  const note = noteApart(r);
  const open = records.opened(r.key);
  const proof = r.evidence ?? [];
  // Never begun, there is nothing to time.
  const begun = r.outcome !== 'declined' || Boolean(r.steps?.length || r.picked);
  return html`<div class=${`it-rec${open ? ' is-open' : ''}`} data-it-rec=${r.key} data-it-key=${`rec ${r.key}`}>
    ${renderHead(view, r, note)}${begun ? renderTook(r, { now, waits: false, round: isRound(r) }) : nothing}
    ${note && !open?.whole ? html`<p class="it-reason">${note}</p>` : nothing}
    ${renderEvidence(ctx, id, proof, evidence)}${renderTalks(talks, r.topics, { n: r.key, title: r.title }, r.priorTopics)}${renderPlaying(id, proof, evidence)}
    ${open ? html`<div class="it-whole" data-it-whole>${renderOpen(records, r, { now, waits: false, tz: detail.row.tz, last: renderAfterStep(open.whole ?? r, detail, now) })}</div>` : nothing}
  </div>`;
}

const sha = (commit: string): string => commit.slice(0, 9);

function renderOpen(records: RecordList, r: IterateRecord, o: RecordView): TemplateResult {
  const { whole, error } = records.opened(r.key) ?? {};
  if (whole) {
    const commits = [...(whole.commit ? [tr('iterate.commit', { sha: sha(whole.commit) })] : []), ...(whole.landed ? [tr('iterate.landedAs', { sha: sha(whole.landed) })] : [])];
    return html`${renderJobRecord(whole, o)}${renderFiles(whole.files, whole.filesMore, commits)}`;
  }
  return error ? renderFailed(error, () => records.retry(r)) : html`<p class="it-lead">${tr('common.loading')}</p>`;
}

function renderSearch({ query, search }: DoneView): TemplateResult {
  return html`<label class="fh-search-box it-search">
    ${unsafeHTML(icon('search'))}
    <input
      type="search"
      autocomplete="off"
      spellcheck="false"
      maxlength="200"
      data-it-search
      aria-label=${tr('iterate.search')}
      placeholder=${tr('iterate.search')}
      .value=${query}
      @input=${(ev: Event) => search((ev.currentTarget as HTMLInputElement).value)}
    />
  </label>`;
}

function renderList(view: DoneView): TemplateResult {
  const { records, detail, retry } = view;
  const failed = records.error === undefined ? nothing : renderFailed(records.error, retry);
  if (records.all === null) return failed === nothing ? html`<div class="it-none">${tr('common.loading')}</div>` : html`${failed}`;
  // One that waits for the person has a line in the log already, and stands above.
  const above = new Set(detail.entries.map((e) => String(e.n)));
  // A picking that brought several is no job that was done: it is only there to be found.
  const list = records.all.filter((r) => !above.has(r.key) && (r.outcome !== 'picked' || Boolean(records.q)));
  return html`${failed}${list.length || records.more
      ? html`<div class="it-records">${repeat(list, (r) => r.key, (r) => renderRecord(view, r))}</div>`
      : html`<div class="it-none">${records.q ? tr('iterate.foundNone', { q: records.q }) : tr('iterate.noRecords')}</div>`}
    ${records.more
      ? html`<button type="button" class="fh-btn fh-btn--secondary it-older" ?disabled=${records.turning} @click=${() => records.older()}>${tr(records.turning ? 'common.loading' : 'iterate.older')}</button>`
      : nothing}`;
}

export function renderDone(view: DoneView): TemplateResult {
  const { tz } = view.detail.row;
  return html`<section class=${`it-sect it-done${view.query ? ' is-searched' : ''}`} data-it-part="done" aria-busy=${view.searching ? 'true' : 'false'}>
    <div class="it-done-head"><h3 class="it-h" data-it-key="done">${tr('iterate.done')}</h3>${renderSearch(view)}</div>
    ${foreignZone({ tz }) ? html`<p class="it-lead" data-it-zone>${tr('iterate.when.zone', { tz })}</p>` : nothing}${renderList(view)}
  </section>`;
}
