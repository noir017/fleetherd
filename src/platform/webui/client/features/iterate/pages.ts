import type { IterateAsk, IterateRecord } from '../../../../../core/iterate.js';
import type { IteratePanelDetail } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderNotice } from '../../components/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { computeLineDiff } from '../skills/history-diff.js';
import { ageClock, schedAgo } from '../topics/age.js';
import { type EvidenceState, renderEvidence, renderPlaying } from './evidence.js';
import { iterateDrafting } from './words.js';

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

const OUTCOME = {
  waiting: { label: 'iterate.out.waiting', cls: 'is-wait' },
  landed: { label: 'iterate.out.landed', cls: 'is-ok' },
  refused: { label: 'iterate.out.refused', cls: '' },
  rejected: { label: 'iterate.out.rejected', cls: '' },
  empty: { label: 'iterate.out.empty', cls: '' },
  skipped: { label: 'iterate.out.skipped', cls: '' },
  conflict: { label: 'iterate.out.conflict', cls: '' },
  trouble: { label: 'iterate.out.trouble', cls: 'is-err' },
  none: { label: 'iterate.out.none', cls: '' },
} as const satisfies Record<IterateRecord['outcome'], { label: MessageKey; cls: string }>;

export interface RecordsView {
  readonly ctx: PluginContext;
  readonly detail: IteratePanelDetail;
  /** Newest first; null until the first answer. */
  readonly records: readonly IterateRecord[] | null;
  readonly more: boolean;
  readonly loading: boolean;
  readonly evidence: EvidenceState;
  readonly loadMore: () => void;
  readonly now: number;
}

export function renderRecords(view: RecordsView): TemplateResult {
  const { records, detail, now } = view;
  if (records === null) return html`<div class="it-none">${tr('common.loading')}</div>`;
  if (records.length === 0) return html`<div class="it-none">${tr('iterate.noRecords')}</div>`;
  const branch = detail.row.project.branch;
  return html`<section class="it-sect it-records">
    ${records.map((r) => {
      const out = OUTCOME[r.outcome];
      // A round that found nothing is titled with the start of its own note: one of the two is enough.
      const note = r.note?.trim() === r.title ? '' : (r.note ?? '');
      const title = r.outcome === 'none' && note ? '' : r.title;
      return html`<div class="it-rec" data-it-rec=${r.key}>
        <div class="it-rec-head">
          <span class=${`it-out ${out.cls}`}>${tr(out.label, { branch })}</span>
          <span class="it-rec-title">${/^\d+$/.test(r.key) ? html`<b>${tr('iter.job', { n: r.key })}</b> ` : nothing}${title}</span>
          <span class="it-item-age">${ageClock(r.at, new Date(now))}</span>
        </div>
        ${note ? html`<p class="it-reason">${note}</p>` : nothing}
        ${renderEvidence(view.ctx, detail.row.id, r.evidence ?? [], view.evidence)}${renderPlaying(detail.row.id, r.evidence ?? [], view.evidence)}
      </div>`;
    })}
    ${view.more
      ? html`<button type="button" class="fh-btn fh-btn--secondary it-older" ?disabled=${view.loading} @click=${view.loadMore}>${tr(view.loading ? 'common.loading' : 'iterate.older')}</button>`
      : nothing}
  </section>`;
}
