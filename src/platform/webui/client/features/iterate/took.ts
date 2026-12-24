import {
  lastedText,
  type SayTook,
  spentParts,
  tallyParts,
  type JobSpent,
  type Tally,
  type TimedStep,
  timesOf,
  type TotalSpent,
  usageOf,
  wholeOf,
} from '../../../../../core/iterate-tally.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { getLocale, t as tr } from '../../i18n/index.js';

/** The page's words for what core/iterate-tally.ts works out: every sum, `-` and "at least" is decided there. */
export const sayTook: SayTook = (key, params) => tr(`iterate.${key}`, params);

/** `a · b · c`, broken between two of them where the line ends and never inside one. */
export function renderParts(parts: readonly string[], more: TemplateResult | typeof nothing = nothing): TemplateResult {
  return html`<div class="it-took">${parts.map((p, i) => html`<span>${p}${i < parts.length - 1 ? ' ·' : ''}</span> `)}${more}</div>`;
}

/** What a part of the work used, and `-` where nobody said. */
export function usedParts(tally: Tally | undefined, missed = false): readonly string[] {
  return spentParts(tally, sayTook, missed) ?? [tr('iterate.usedNone')];
}

/**
 * One line under a job: how long, how many agents and turns, tokens and cost, and by itself how long the
 * person let it wait. `waits`: it still does. A round that found nothing has no work to time.
 */
export function renderTook(job: JobSpent & { readonly steps?: readonly TimedStep[] }, o: { now: number; waits: boolean; round?: boolean }): TemplateResult {
  const { took, tookShort, waited } = timesOf(job.steps ?? [], o.waits ? o.now : undefined);
  const lasted = took === undefined ? '-' : lastedText(took, sayTook);
  const time = tookShort ? tr('iterate.used.atLeast', { n: lasted }) : lasted;
  const used = usageOf(job, o.round === true);
  return renderParts(
    [...(o.round ? [] : [tr('iterate.took', { time })]), ...(used ? tallyParts(used.all, sayTook, { missed: used.missed }) : [tr('iterate.usedNone')])],
    waited === undefined ? nothing : html`<span class=${`it-waited${o.waits ? ' is-on' : ''}`}>${tr('iterate.waited', { time: lastedText(waited, sayTook) })}</span>`,
  );
}

function dayText(at: number, now: number): string {
  const day = new Date(at);
  const year = day.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' as const };
  return day.toLocaleDateString(getLocale(), { ...year, month: 'short', day: 'numeric' });
}

/** What the whole iteration took, since when it is counted, and beside the cost whose number that is. */
export function renderTotal(spent: TotalSpent | undefined, now: number): TemplateResult {
  const all = spent && wholeOf(spent);
  return html`<section class="it-total" data-it-total>
    <h3 class="it-h">${tr('iterate.total')}</h3>
    ${spent ? html`<span class="it-since-day">${tr('iterate.totalSince', { day: dayText(spent.since, now) })}</span>` : nothing}
    ${renderParts(usedParts(all), all?.cost ? html`<span class="it-cost-note">${tr('iterate.costNote')}</span>` : nothing)}
  </section>`;
}
