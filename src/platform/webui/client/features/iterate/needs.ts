import type { IterateEntry, IteratePanelDetail, IteratePanelItem } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { schedAgo } from '../topics/age.js';
import { repeat } from 'lit-html/directives/repeat.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { isWaiting } from './actions.js';
import { renderUnchecked } from './check.js';
import { type EvidenceState, renderEvidence, renderPlaying } from './evidence.js';
import { type RecordView, renderFailed, renderFiles, renderJobRecord } from './job-record.js';
import { type JobTalks, renderTalks } from './talks.js';
import { renderTook } from './took.js';
import type { Opened } from './wholes.js';
import { trPage } from './in-place.js';

/** What the person has done to the jobs that wait for them and not sent yet. */
export interface NeedsState extends EvidenceState {
  readonly picked: ReadonlySet<number>;
  /** The job being turned down, or with `back` sent back, and what is typed so far. */
  readonly refusing: { readonly n: number; readonly reason: string; readonly back?: boolean } | null;
  /** Jobs whose yes or no is on its way. */
  readonly sending: ReadonlySet<number>;
}

export interface NeedsActions {
  pick(n: number, on: boolean): void;
  pickAll(on: boolean): void;
  open(n: number): void;
  retry(n: number): void;
  accept(items: readonly number[]): void;
  refuse(n: number, reason: string): void;
  back(n: number, text: string): void;
  /** Opens or closes the reason of a refusal, or takes what is typed there. */
  reason(value: NeedsState['refusing']): void;
  dismiss(ask: number): void;
  toTopic(id: string): void;
  toDirection(): void;
}

export interface NeedsView {
  readonly ctx: PluginContext;
  readonly detail: IteratePanelDetail;
  readonly state: NeedsState;
  readonly actions: NeedsActions;
  /** One that is open, all of it once that was fetched. */
  readonly opened: (n: number) => Opened<IterateEntry> | undefined;
  readonly talks: JobTalks;
  readonly now: number;
}

function renderAsks({ detail, actions }: NeedsView): TemplateResult | typeof nothing {
  if (detail.asks.length === 0) return nothing;
  const { main } = detail.row.topics;
  return html`<div class="it-list" data-it-asks>
    ${repeat(
      detail.asks,
      (a) => a.id,
      (a) => html`<div class="ask" data-st="open" data-it-key=${`ask ${a.id}`}>
        <div class="ask-q ia-q">${a.question}</div>
        <div class="ask-os row">
          ${a.direction !== undefined
            ? html`<button type="button" class="ask-o allow" @click=${() => actions.toDirection()}><span class="ask-l">${tr('iter.askSee')}</span></button>`
            : html`<button type="button" class="ask-o allow" @click=${() => main && actions.toTopic(main)}><span class="ask-l">${tr('iterate.answerThere')}</span></button>
                <button type="button" class="ask-o" @click=${() => actions.dismiss(a.id)}><span class="ask-l">${tr('iterate.askDrop')}</span></button>`}
        </div>
      </div>`,
    )}
  </div>`;
}

const STATE = {
  accepted: { label: 'iter.state.accepted', cls: 'fh-pill--ok' },
  blocked: { label: 'iter.state.blocked', cls: 'fh-pill--err' },
  rework: { label: 'iter.state.rework', cls: 'fh-pill--neutral' },
} as const satisfies Record<Exclude<IteratePanelItem['state'], 'waiting'>, { label: MessageKey; cls: string }>;

function pillOf({ entries }: IteratePanelDetail, { n, state }: IteratePanelItem): { label: MessageKey; cls: string } | undefined {
  if (state === 'waiting') return undefined;
  return entries.find((e) => e.n === n)?.wait?.why === 'queue' ? { label: 'iter.wait.queue', cls: 'fh-pill--neutral' } : STATE[state];
}

/** Two iterations' pages can be open side by side, and a label finds its field by id. */
export const refusalId = (iteration: string, n: number): string => `it-${iteration}-why-${n}`;

const isBudgetReached = (detail: IteratePanelDetail): boolean =>
  detail.holds?.some((h) => h.why === 'budget') === true || detail.row.wait?.why === 'budget';

function renderRefusal(
  id: string,
  item: IteratePanelItem,
  { reason, back }: NonNullable<NeedsState['refusing']>,
  busy: boolean,
  detail: IteratePanelDetail,
  actions: NeedsActions,
): TemplateResult {
  const branch = detail.row.project.branch;
  return html`<div class="it-refuse">
    ${back && isBudgetReached(detail) ? html`<p class="tp-hint it-warn" data-it-budget-warn>${tr('iterate.backBudgetWarn')}</p>` : nothing}
    <label class="tp-hint" for=${id}>${back ? tr('iterate.backWhy') : trPage(branch, 'iterate.refuseWhy')}</label>
    <textarea
      id=${id}
      class="it-field"
      rows="2"
      maxlength="4000"
      .value=${reason}
      @input=${(ev: Event) => actions.reason({ n: item.n, reason: (ev.currentTarget as HTMLTextAreaElement).value, ...(back ? { back } : {}) })}
    ></textarea>
    <div class="it-acts">
      <button type="button" class="fh-btn fh-btn--secondary" ?disabled=${busy} @click=${() => actions.reason(null)}>${tr('common.cancel')}</button>
      ${back
        ? html`<button type="button" class="fh-btn fh-btn--primary" data-it-act="back" ?disabled=${busy || !reason.trim()} @click=${() => actions.back(item.n, reason.trim())}>${tr('iterate.back')}</button>`
        : html`<button type="button" class="fh-btn fh-btn--danger" data-it-act="refuse" ?disabled=${busy || !reason.trim()} @click=${() => actions.refuse(item.n, reason.trim())}>${trPage(branch, 'iterate.refuseDo')}</button>`}
    </div>
  </div>`;
}

const HOLD_PATHS = 3;

function formatList(items: readonly string[]): string {
  const shown = items.slice(0, HOLD_PATHS).join(', ');
  return items.length > HOLD_PATHS ? tr('iterate.landHold.more', { files: shown, count: items.length - HOLD_PATHS }) : shown;
}

function landHoldText(hold: NonNullable<IteratePanelItem['landHold']>): string {
  switch (hold.why) {
    case 'ask':
    case 'empty':
      return tr(`iterate.landHold.${hold.why}`);
    case 'only':
    case 'docs':
    case 'paths':
    case 'protected':
      return tr(`iterate.landHold.${hold.why}`, { files: formatList(hold.files) });
    case 'checks':
      return hold.checks.length ? tr('iterate.landHold.checks', { checks: formatList(hold.checks) }) : tr('iterate.landHold.checksNone');
    default: {
      const _exhaustive: never = hold;
      return _exhaustive;
    }
  }
}

/** What went in meanwhile and is in the way of a job: which files, and the commits that changed them. */
export const renderCollided = (why: string, branch: string | undefined): TemplateResult => html`<p class="it-note" data-it-collided>${trPage(branch, 'iterate.collided', { why })}</p>`;

function renderNotes(item: IteratePanelItem, branch: string | undefined): TemplateResult {
  const hold = branch !== undefined && item.state === 'waiting' ? item.landHold : undefined;
  return html`${item.state === 'rework' && item.collided ? renderCollided(item.collided, branch) : item.note && item.state !== 'accepted' ? html`<p class="it-note">${item.note}</p>` : nothing}
  ${hold ? html`<p class="it-note" data-it-land-hold>${landHoldText(hold)}</p>` : nothing}
  ${item.oldFailures?.length && hold?.why !== 'checks' ? html`<p class="it-note">${tr('iterate.oldFailures', { checks: item.oldFailures.join(', ') })}</p>` : nothing}`;
}

/** What was asked, step by step what became of it, and what it changed: at once, and why a step went wrong when that is there. */
function renderDetails(item: IteratePanelItem, { whole, error }: Opened<IterateEntry>, o: RecordView, retry: () => void): TemplateResult {
  const { what, evidence, done, verify, picked, steps } = item;
  return html`<div class="it-whole" data-it-whole>
    ${renderJobRecord({ words: whole?.words, asked: { what, evidence, done, verify, ...(whole?.added ? { added: whole.added } : {}) }, picked, steps: whole?.steps ?? steps }, o)}
    ${error ? renderFailed(error, retry) : nothing}
    ${renderFiles(item.changed, undefined, item.commit ? [tr('iterate.commit', { sha: item.commit.slice(0, 9) })] : [])}
  </div>`;
}

export function renderItem(view: NeedsView, item: IteratePanelItem): TemplateResult {
  const { ctx, detail, state, actions, now } = view;
  const waits = isWaiting(item);
  const opened = view.opened(item.n);
  const open = opened !== undefined;
  const busy = state.sending.has(item.n);
  const branch = detail.row.project.branch;
  const refusing = waits && state.refusing?.n === item.n ? state.refusing : null;
  const pill = pillOf(detail, item);
  return html`<article class=${`it-item${waits ? '' : ' is-going'}${open ? ' is-open' : ''}`} data-it-item=${item.n} data-it-key=${`item ${item.n}`}>
    <div class="it-item-head">
      ${waits
        ? html`<label class="it-tick"
            ><input
              type="checkbox"
              class="it-check"
              aria-label=${tr('iterate.pick', { n: item.n })}
              .checked=${state.picked.has(item.n)}
              ?disabled=${busy}
              @change=${(ev: Event) => actions.pick(item.n, (ev.currentTarget as HTMLInputElement).checked)}
          /></label>`
        : nothing}
      <button type="button" class="it-item-title" aria-expanded=${open ? 'true' : 'false'} @click=${() => actions.open(item.n)}>
        <span class="it-item-name"><b>${tr('iter.job', { n: item.n })}</b> ${item.title}</span>
        ${renderUnchecked(item.unchecked)}
        ${pill ? html`<span class=${`fh-pill ${pill.cls}`}>${trPage(branch, pill.label)}</span>` : nothing}
        <span class="it-item-age">${schedAgo(item.doneAt, now)}</span>
        ${unsafeHTML(icon('chevronDown'))}
      </button>
    </div>
    <div class="it-item-body">
      ${renderTook(item, { now, waits })}
      ${item.unchecked ? html`<p class="it-lead" data-it-alone>${tr(item.reason ? 'iterate.check.alone' : 'iterate.check.aloneNothing')}</p>` : nothing}
      <p class="it-reason">${item.reason}</p>
      <div class="it-foot">
        ${renderEvidence(ctx, detail.row.id, item.files, state, open ? undefined : () => actions.open(item.n))}${renderTalks(view.talks, item.topics, item, item.priorTopics)}
        ${waits && !refusing
          ? html`<div class="it-acts">
              <button type="button" class="fh-btn fh-btn--secondary" data-it-act="no" ?disabled=${busy} @click=${() => actions.reason({ n: item.n, reason: '' })}>
                ${trPage(branch, 'iterate.refuse')}
              </button>
              <button type="button" class="fh-btn fh-btn--secondary" data-it-act="send-back" ?disabled=${busy || detail.row.status === 'ended'} @click=${() => actions.reason({ n: item.n, reason: '', back: true })}>
                ${tr('iterate.back')}
              </button>
              <button type="button" class="fh-btn fh-btn--primary" data-it-act="accept" ?disabled=${busy} @click=${() => actions.accept([item.n])}>
                ${trPage(branch, item.state === 'blocked' ? 'iterate.again' : 'iterate.accept')}
              </button>
            </div>`
          : nothing}
      </div>
      ${refusing ? renderRefusal(refusalId(detail.row.id, item.n), item, refusing, busy, detail, actions) : nothing}${renderPlaying(detail.row.id, item.files, state)}
      ${renderNotes(item, branch)}${opened ? renderDetails(item, opened, { now, waits, tz: detail.row.tz }, () => actions.retry(item.n)) : nothing}
    </div>
  </article>`;
}

/** What waits for a word from the person: questions first, then finished jobs, the newest on top. */
export function renderNeeds(view: NeedsView): TemplateResult {
  const { detail, state, actions } = view;
  const waiting = detail.shelf.filter(isWaiting).sort((a, b) => b.doneAt - a.doneAt);
  const picked = waiting.filter((i) => state.picked.has(i.n));
  const all = `it-${detail.row.id}-all`;
  const count = waiting.length + detail.asks.length;
  return html`<section class="it-sect" data-it-part="needs">
    <h3 class="it-h" data-it-key="needs">${tr('iterate.needs')}${count ? html` <span class="it-count is-on">${count}</span>` : nothing}</h3>
    ${count ? nothing : html`<div class="it-none">${tr('iterate.needsNone')}</div>`}
    ${renderAsks(view)}
    <div class="it-bar" ?hidden=${waiting.length < 2 && !picked.length}>
      <label class="it-tick">
        <input
          type="checkbox"
          class="it-check"
          id=${all}
          .checked=${picked.length === waiting.length}
          .indeterminate=${picked.length > 0 && picked.length < waiting.length}
          @change=${(ev: Event) => actions.pickAll((ev.currentTarget as HTMLInputElement).checked)}
        />${tr('iterate.pickAll', { count: waiting.length })}
      </label>
      ${picked.length > 0
        ? html`<button
            type="button"
            class="fh-btn fh-btn--primary"
            data-it-act="accept-picked"
            ?disabled=${picked.some((i) => state.sending.has(i.n))}
            @click=${() => actions.accept(picked.map((i) => i.n))}
          >${trPage(detail.row.project.branch, 'iterate.acceptPicked', { count: picked.length })}</button>`
        : nothing}
    </div>
    ${waiting.length ? html`<div class="it-list">${repeat(waiting, (i) => i.n, (i) => renderItem(view, i))}</div>` : nothing}
  </section>`;
}
