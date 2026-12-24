import type { IteratePanelDetail, IteratePanelItem } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { schedAgo } from '../topics/age.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { isWaiting } from './actions.js';
import { type EvidenceState, renderEvidence, renderPlaying } from './evidence.js';
import { type JobTalks, renderTalks } from './talks.js';
import { iterateFor, iterateState } from './words.js';

/** What the person has done on the results tab and not sent yet. */
export interface ResultsState extends EvidenceState {
  readonly picked: ReadonlySet<number>;
  readonly opened: ReadonlySet<number>;
  /** The job being turned down, and the reason typed so far. */
  readonly refusing: { readonly n: number; readonly reason: string } | null;
  /** Jobs whose yes or no is on its way. */
  readonly sending: ReadonlySet<number>;
}

export interface ResultsActions {
  pick(n: number, on: boolean): void;
  pickAll(on: boolean): void;
  open(n: number): void;
  accept(items: readonly number[]): void;
  refuse(n: number, reason: string): void;
  /** Opens or closes the reason of a refusal, or takes what is typed there. */
  reason(value: { n: number; reason: string } | null): void;
  dismiss(ask: number): void;
  /** Stop the job in hand. */
  skip(): void;
  toTopic(id: string): void;
  toDirection(): void;
}

export interface ResultsView {
  readonly ctx: PluginContext;
  readonly detail: IteratePanelDetail;
  readonly state: ResultsState;
  readonly actions: ResultsActions;
  readonly talks: JobTalks;
  readonly now: number;
}

const STEPS = [
  { phases: ['choose', 'prepare'], label: 'iterate.step.choose' },
  { phases: ['work'], label: 'iterate.step.work' },
  { phases: ['check'], label: 'iterate.step.check' },
  { phases: ['merge'], label: 'iterate.step.merge' },
] as const satisfies readonly { phases: readonly string[]; label: MessageKey }[];

/** What is being worked on: the job, the four steps it goes through, and the way to watch it. */
function renderNow({ detail, actions, now }: ResultsView): TemplateResult | typeof nothing {
  const { row } = detail;
  // Paused between two jobs, the line under the name has said all there is.
  if (row.status === 'ended' || row.status === 'draft' || (row.status === 'paused' && !row.item)) return nothing;
  const at = STEPS.findIndex((s) => (s.phases as readonly string[]).includes(row.phase));
  const state = iterateState(row, now);
  const watch = row.item && ((row.phase === 'check' ? row.topics.reviewer : undefined) ?? row.topics.worker);
  return html`<section class="fh-card it-nowcard" data-it-now>
    <div class="it-now-head">
      ${row.item
        ? html`<div class="it-now-job"><b>${tr('iter.job', { n: row.item.n })}</b> ${row.item.title}</div>`
        : html`<div class="it-now-job">${state.text}</div>`}
      ${watch ? html`<button type="button" class="tp-kv-link" data-it-act="watch" @click=${() => actions.toTopic(watch)}><span>${tr('iterate.watch')}</span>${unsafeHTML(icon('chevronRight'))}</button>` : nothing}
    </div>
    ${row.item
      ? html`<ol class="it-steps">
            ${STEPS.map(
              (s, i) => html`<li class=${i < at ? 'is-done' : i === at ? 'is-now' : ''} aria-current=${i === at ? 'step' : nothing}>${tr(s.label)}</li>`,
            )}
          </ol>
          <div class="it-now-head it-now-sub">
            <span>${[state.text, iterateFor(row, now), row.item.sentBack ? tr('iterate.sentBack', { count: row.item.sentBack }) : ''].filter(Boolean).join(' · ')}</span>
            ${row.status === 'running' ? html`<button type="button" class="tp-kv-link" data-it-act="skip" @click=${() => actions.skip()}>${tr('iterate.skip')}</button>` : nothing}
          </div>`
      : nothing}
    ${row.status === 'running' && row.wait?.why === 'quota' ? html`<p class="it-lead" data-it-quota>${tr('iterate.quotaHint', { floor: detail.settings.quotaFloor })}</p>` : nothing}
  </section>`;
}

function renderAsks({ detail, actions }: ResultsView): TemplateResult | typeof nothing {
  if (detail.asks.length === 0) return nothing;
  const { main } = detail.row.topics;
  return html`<section class="it-sect" data-it-asks>
    <h3 class="it-h">${tr('iter.askTitle')}</h3>
    ${detail.asks.map(
      (a) => html`<div class="ask" data-st="open">
        <div class="ask-q ia-q">${a.question}</div>
        <div class="ask-os row">
          ${a.direction !== undefined
            ? html`<button type="button" class="ask-o allow" @click=${() => actions.toDirection()}><span class="ask-l">${tr('iter.askSee')}</span></button>`
            : html`<button type="button" class="ask-o allow" @click=${() => main && actions.toTopic(main)}><span class="ask-l">${tr('iterate.answerThere')}</span></button>
                <button type="button" class="ask-o" @click=${() => actions.dismiss(a.id)}><span class="ask-l">${tr('iterate.askDrop')}</span></button>`}
        </div>
      </div>`,
    )}
  </section>`;
}

const STATE = {
  accepted: { label: 'iter.state.accepted', cls: 'fh-pill--ok' },
  blocked: { label: 'iter.state.blocked', cls: 'fh-pill--err' },
  rework: { label: 'iter.state.rework', cls: 'fh-pill--neutral' },
} as const satisfies Record<Exclude<IteratePanelItem['state'], 'waiting'>, { label: MessageKey; cls: string }>;

function detailRow(label: MessageKey, value: string): TemplateResult {
  return html`<div class="it-dt">${tr(label)}</div>
    <div class="it-dd">${value}</div>`;
}

/** Two iterations' pages can be open side by side, and a label finds its field by id. */
export const refusalId = (iteration: string, n: number): string => `it-${iteration}-why-${n}`;

function renderRefusal(id: string, item: IteratePanelItem, reason: string, busy: boolean, actions: ResultsActions): TemplateResult {
  return html`<div class="it-refuse">
    <label class="tp-hint" for=${id}>${tr('iterate.refuseWhy')}</label>
    <textarea
      id=${id}
      class="it-field"
      rows="2"
      .value=${reason}
      @input=${(ev: Event) => actions.reason({ n: item.n, reason: (ev.currentTarget as HTMLTextAreaElement).value })}
    ></textarea>
    <div class="it-acts">
      <button type="button" class="fh-btn fh-btn--secondary" ?disabled=${busy} @click=${() => actions.reason(null)}>${tr('common.cancel')}</button>
      <button type="button" class="fh-btn fh-btn--danger" data-it-act="refuse" ?disabled=${busy || !reason.trim()} @click=${() => actions.refuse(item.n, reason.trim())}>
        ${tr('iterate.refuseDo')}
      </button>
    </div>
  </div>`;
}

function renderNotes(item: IteratePanelItem): TemplateResult {
  return html`${item.note && item.state !== 'accepted' ? html`<p class="it-note">${item.note}</p>` : nothing}
  ${item.oldFailures?.length ? html`<p class="it-note">${tr('iterate.oldFailures', { checks: item.oldFailures.join(', ') })}</p>` : nothing}`;
}

function renderDetails(item: IteratePanelItem): TemplateResult {
  return html`<div class="it-details">
    ${detailRow('iterate.f.what', item.what)}${detailRow('iterate.f.evidence', item.evidence)}${detailRow('iterate.f.done', item.done)}
    ${detailRow('iterate.f.verify', item.verify)}
    <div class="it-dt">${tr('iterate.f.changed')}</div>
    <div class="it-dd it-files">${item.changed.map((f) => html`<code>${f}</code>`)}<span class="it-commit">${tr('iterate.commit', { sha: item.commit.slice(0, 9) })}</span></div>
  </div>`;
}

function renderItem(view: ResultsView, item: IteratePanelItem): TemplateResult {
  const { ctx, detail, state, actions, now } = view;
  const waits = isWaiting(item);
  const open = state.opened.has(item.n);
  const busy = state.sending.has(item.n);
  const branch = detail.row.project.branch;
  const refusing = waits && state.refusing?.n === item.n ? state.refusing : null;
  const pill = item.state === 'waiting' ? undefined : STATE[item.state];
  return html`<article class=${`it-item${open ? ' is-open' : ''}`} data-it-item=${item.n}>
    <div class="it-item-head">
      ${waits
        ? html`<input
            type="checkbox"
            class="it-check"
            aria-label=${tr('iterate.pick', { n: item.n })}
            .checked=${state.picked.has(item.n)}
            ?disabled=${busy}
            @change=${(ev: Event) => actions.pick(item.n, (ev.currentTarget as HTMLInputElement).checked)}
          />`
        : html`<span class="it-check"></span>`}
      <button type="button" class="it-item-title" aria-expanded=${open ? 'true' : 'false'} @click=${() => actions.open(item.n)}>
        <span class="it-item-name"><b>${tr('iter.job', { n: item.n })}</b> ${item.title}</span>
        ${pill ? html`<span class=${`fh-pill ${pill.cls}`}>${tr(pill.label, { branch })}</span>` : nothing}
        <span class="it-item-age">${schedAgo(item.doneAt, now)}</span>
        ${unsafeHTML(icon('chevronDown'))}
      </button>
    </div>
    <div class="it-item-body">
      <p class="it-reason">${item.reason}</p>
      <div class="it-foot">
        ${renderEvidence(ctx, detail.row.id, item.files, state, open ? undefined : () => actions.open(item.n))}${renderTalks(view.talks, item.topics, item)}
        ${waits && !refusing
          ? html`<div class="it-acts">
              <button type="button" class="fh-btn fh-btn--secondary" data-it-act="no" ?disabled=${busy} @click=${() => actions.reason({ n: item.n, reason: '' })}>
                ${tr('iterate.refuse')}
              </button>
              <button type="button" class="fh-btn fh-btn--primary" data-it-act="accept" ?disabled=${busy} @click=${() => actions.accept([item.n])}>
                ${tr(item.state === 'blocked' ? 'iterate.again' : 'iterate.accept')}
              </button>
            </div>`
          : nothing}
      </div>
      ${refusing ? renderRefusal(refusalId(detail.row.id, item.n), item, refusing.reason, busy, actions) : nothing}${renderPlaying(detail.row.id, item.files, state)}
      ${renderNotes(item)}${open ? renderDetails(item) : nothing}
    </div>
  </article>`;
}

export function renderResults(view: ResultsView): TemplateResult {
  const { detail, state, actions } = view;
  // What needs a yes or a no first, then what is on its way in; each newest first.
  const items = [...detail.shelf].sort((a, b) => Number(isWaiting(b)) - Number(isWaiting(a)) || b.doneAt - a.doneAt);
  const waiting = items.filter(isWaiting);
  const picked = waiting.filter((i) => state.picked.has(i.n));
  const all = `it-${detail.row.id}-all`;
  return html`${renderAsks(view)}${renderNow(view)}
    <section class="it-sect">
      <div class="it-bar" ?hidden=${waiting.length === 0}>
        ${waiting.length > 1
          ? html`<input
              type="checkbox"
              class="it-check"
              id=${all}
              .checked=${picked.length === waiting.length}
              .indeterminate=${picked.length > 0 && picked.length < waiting.length}
              @change=${(ev: Event) => actions.pickAll((ev.currentTarget as HTMLInputElement).checked)}
            /><label for=${all} class="it-h">${tr('iterate.waitingTitle', { count: waiting.length })}</label>`
          : html`<h3 class="it-h">${tr('iterate.waitingTitle', { count: waiting.length })}</h3>`}
        ${picked.length > 0
          ? html`<button
              type="button"
              class="fh-btn fh-btn--primary"
              data-it-act="accept-picked"
              ?disabled=${picked.some((i) => state.sending.has(i.n))}
              @click=${() => actions.accept(picked.map((i) => i.n))}
            >${tr('iterate.acceptPicked', { count: picked.length })}</button>`
          : nothing}
      </div>
      ${items.length ? items.map((i) => renderItem(view, i)) : html`<div class="it-none">${tr('iterate.nothingWaits')}</div>`}
    </section>`;
}
