import type { IterateAsk } from '../../../../../core/iterate.js';
import type { IteratePanelDetail } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderNotice } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';
import { computeLineDiff } from '../skills/history-diff.js';
import { schedAgo } from '../topics/age.js';
import { iterateDrafting, iterateTime } from './words.js';

export const MAX_DIRECTION = 8_000;
/** Under the direction there is room for a few judgements, no more. */
export const MAX_STATUS = 1_500;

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

/** `max`: a page from before can be longer than what is taken now, and is cut by the person. */
function saveBar(draft: PageDraft, note: string, actions: PageActions, max = Infinity): TemplateResult {
  const over = draft.text.length - max;
  return html`<div class="it-savebar">
    <span class=${`it-savenote${draft.dirty && over > 0 ? ' it-warn' : ''}`}>${draft.dirty ? (over > 0 ? tr('iterate.tooLong', { n: over }) : tr('iterate.unsaved')) : note}</span>
    <button type="button" class="fh-btn fh-btn--primary" data-it-act="save" ?disabled=${!draft.dirty || draft.saving || over > 0} @click=${() => actions.save(false)}>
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
    <section class="it-sect it-grow" data-it-page="direction">
      ${empty ? html`<p class="it-lead">${tr(iterateDrafting(row) ? 'iterate.draftingLead' : row.ready ? 'iterate.here.draftNone' : 'iterate.draftNone')}</p>` : nothing}
      ${editor('direction', draft, tr('iterate.directionHint'), actions, MAX_DIRECTION)}
      ${saveBar(draft, direction.text ? by : '', actions)}
    </section>`;
}

/** What an agent made out about the project, which the person may correct. Under the direction. */
export function renderStatusPage(detail: IteratePanelDetail, draft: PageDraft, actions: PageActions, now: number): TemplateResult {
  const { page } = detail;
  const head = html`<h3 class="it-h">${tr('iterate.judgement')}</h3>
    <p class="it-lead">${tr('iterate.judgementLead')}</p>`;
  if (!page.ok) {
    return html`<section class="it-sect it-status" data-it-page="status" data-it-part="status">
      ${head}
      ${renderNotice({
        tone: 'err',
        message: page.text === undefined ? page.error : html`${page.error}<br />${tr('iterate.oldCopy', { when: page.at ? iterateTime(page.at, now, detail.row.tz) : '' })}`,
      })}
      ${page.text === undefined ? nothing : html`<pre class="it-page is-read">${page.text}</pre>`}
    </section>`;
  }
  return html`<section class="it-sect it-status" data-it-page="status" data-it-part="status">
    ${head}${editor('status', draft, tr('iterate.statusHint'), actions, MAX_STATUS)}
    ${saveBar(draft, page.mtimeMs && page.text ? tr('iterate.changedAt', { when: schedAgo(page.mtimeMs, now) }) : '', actions, MAX_STATUS)}
  </section>`;
}
