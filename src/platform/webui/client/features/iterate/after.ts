import { failedAfter } from '../../../../../core/iterate-after.js';
import type { IterateRecord } from '../../../../../core/iterate.js';
import { lastedText } from '../../../../../core/iterate-tally.js';
import type { IteratePanelDetail } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr } from '../../i18n/index.js';
import { spanText } from './job-record.js';
import { sayTook } from './took.js';

/** The person's command for once work is in: that it runs now, that it did not go through, and what came of it for one job. */

const names = (jobs: readonly number[]): string => jobs.map((n) => `#${n}`).join(' ');

/** What a command printed: its end is what counts, so a long one is shown from there. */
export const renderOutput = (text: string): TemplateResult => html`<div class="it-why is-tail"><div>${text}</div></div>`;

/** Under where the iteration stands. While it runs nothing else gets at the copies, so whatever waits for one stands still. */
export function renderAfterNow({ row, recent, settings }: IteratePanelDetail, now: number, busy: boolean, again: () => void): TemplateResult | typeof nothing {
  const { after } = row;
  if (after) {
    const text =
      after.ran === undefined
        ? tr('iterate.after.owed', { jobs: names(after.jobs) })
        : tr('iterate.after.runs', { jobs: names(after.jobs), time: lastedText(now - after.ran, sayTook) });
    return html`<p class="it-after" data-it-after=${after.ran === undefined ? 'owed' : 'runs'}>${text}</p>`;
  }
  const last = settings.after ? failedAfter({ recent }) : undefined;
  if (!last) return nothing;
  const { why, over } = row.pause ?? {};
  const text = why !== 'after' ? 'iterate.after.failed' : over ? 'iterate.after.failedOver' : 'iterate.after.failedPaused';
  return html`<div class="it-after is-bad" data-it-after="failed">
    <span>${tr(text, { jobs: names(last.jobs) })}</span>
    <button type="button" class="fh-btn fh-btn--secondary" data-it-act="after" ?disabled=${busy} @click=${again}>${tr('iterate.after.again')}</button>
  </div>`;
}

/** The last of a job's steps: whether it ran for this one, how long, and what it said when it did not go through. */
export function renderAfterStep(rec: Pick<IterateRecord, 'key' | 'outcome' | 'after'>, { row, settings }: IteratePanelDetail, now: number): TemplateResult | typeof nothing {
  const going = row.after?.jobs.includes(Number(rec.key)) ? row.after : undefined;
  if (!going && !rec.after && !(rec.outcome === 'landed' && settings.after)) return nothing;
  const { ok, note } = going ? {} : (rec.after ?? {});
  const time = going
    ? going.ran === undefined
      ? tr('iterate.after.stepOwed')
      : spanText({ at: going.ran }, { now, waits: true, tz: row.tz })
    : rec.after
      ? spanText(rec.after, { now, waits: false, tz: row.tz })
      : tr('iterate.after.stepNone');
  return html`<li class=${ok === undefined ? '' : ok ? 'is-ok' : 'is-bad'} data-it-step="after">
    <div class="it-step-head">
      <b>${tr('iterate.after.label')}</b>
      ${ok === false ? html`<span class="it-step-bad">${tr('iterate.after.stepFailed')}</span>` : nothing}
      <span class="it-step-time">${time}</span>
    </div>
    ${note ? renderOutput(note) : nothing}
  </li>`;
}
