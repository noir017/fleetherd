import type { IterateRecord } from '../../../../../core/iterate.js';
import type { AskedJob, JobStep } from '../../../../../core/iterate-record.js';
import { badKey, lastedText, noteOf, stepKey, type Tally, usageOf, whole } from '../../../../../core/iterate-tally.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderNotice } from '../../components/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import { ageClock } from '../topics/age.js';
import { renderParts, sayTook, usedParts } from './took.js';
import { inZone } from './when.js';

/** All there is on record of one job. It draws what it is given, so whatever lists jobs can show one with it. */

/** What stands in the place of something that could not be read, with the way to try again. */
export function renderFailed(error: string, retry: () => void): TemplateResult {
  return renderNotice({
    tone: 'err',
    message: error,
    actions: html`<button type="button" class="fh-btn fh-btn--secondary" data-it-act="retry" @click=${retry}>${tr('common.retry')}</button>`,
  });
}

export function detailRow(label: MessageKey, value: string | undefined): TemplateResult | typeof nothing {
  if (value === undefined) return nothing;
  return html`<div class="it-dt">${tr(label)}</div>
    <div class="it-dd">${value}</div>`;
}

/** The four parts of a job as they were handed in. */
function askedRows(asked: Partial<AskedJob>): TemplateResult {
  return html`${detailRow('iterate.f.what', asked.what)}${detailRow('iterate.f.evidence', asked.evidence)}${detailRow('iterate.f.done', asked.done)}
  ${detailRow('iterate.f.verify', asked.verify)}`;
}

/** A text and, where it was cut, how much is missing. */
const withMore = (text: string, more: number | undefined): string => (more ? `${text}\n${tr('iterate.cut', { n: whole(more) })}` : text);

export function spanText(s: Pick<JobStep, 'at' | 'end'>, o: RecordView): string {
  const clock = (at: number, beside: number): string => ageClock(at, new Date(beside), o.tz);
  const from = s.at === undefined ? undefined : clock(s.at, o.now);
  if (s.end === undefined) return from === undefined ? '' : [tr('iterate.from', { at: from }), ...(o.waits ? [lastedText(o.now - s.at!, sayTook)] : [])].join(' · ');
  if (from === undefined) return tr('iterate.until', { at: clock(s.end, o.now) });
  return `${from} – ${clock(s.end, s.at!)} · ${lastedText(s.end - s.at!, sayTook)}`;
}

/** What a record has of the course of a job. One that is not over has it too. */
export type Course = Partial<Pick<IterateRecord, 'words' | 'picked' | 'steps' | 'note' | 'noteMore'>> & { readonly asked?: Partial<AskedJob> };

export interface RecordView {
  readonly now: number;
  /** It waits for the person now. */
  readonly waits: boolean;
  /** Drawn after the steps, as one of them. */
  readonly last?: TemplateResult | typeof nothing;
  /** The zone its times are in. */
  readonly tz: string;
}

interface StepLine {
  readonly name: string;
  readonly step?: JobStep;
  /** Absent where no agent was at work. */
  readonly used?: readonly string[];
}

/** The picking first, which has no times of its own, then each step. */
function stepLines(steps: readonly JobStep[], picked: Tally | undefined): StepLine[] {
  const used = usageOf({ picked, steps: [...steps] }, false);
  return [
    ...(used ? [{ name: tr('iterate.step.choose'), used: usedParts(picked) }] : []),
    ...steps.map((step, i) => ({
      name: tr(`iterate.${stepKey(steps, i)}`),
      step,
      ...(used && (step.what === 'work' || step.what === 'check') ? { used: usedParts(step.spent, i <= used.from) } : {}),
    })),
  ];
}

function renderStep({ name, step, used }: StepLine, o: RecordView): TemplateResult {
  const wrong = step && badKey(step);
  const tone = wrong ? 'is-bad' : step?.what === 'wait' ? 'is-wait' : step?.end !== undefined ? 'is-ok' : '';
  return html`<li class=${tone} data-it-step>
    <div class="it-step-head">
      <b>${name}</b>
      ${wrong ? html`<span class="it-step-bad">${tr(`iterate.${wrong}`)}</span>` : nothing}
      <span class="it-step-time">${step ? spanText(step, o) : ''}</span>
    </div>
    ${used ? renderParts(used) : nothing}
    ${step?.why ? html`<div class="it-why">${withMore(step.why, step.whyMore)}</div>` : nothing}
  </li>`;
}

/** What a job changed, and the commits it is known by. */
export function renderFiles(files: readonly string[] | undefined, more: number | undefined, commits: readonly string[]): TemplateResult | typeof nothing {
  const line = commits.length ? html`<span class="it-commit">${commits.join(' · ')}</span>` : nothing;
  if (!files?.length) return commits.length ? html`<div class="it-commit">${commits.join(' · ')}</div>` : nothing;
  return html`<h4 class="it-h">${tr('iterate.f.changed')}</h4>
    <div class="it-files">${files.map((f) => html`<code>${f}</code>`)}${more ? html`<span>${tr('iterate.filesMore', { n: whole(more) })}</span>` : nothing}${line}</div>`;
}

/** The words it came in, what was made of them, and what the person told its worker since. */
function renderAsked(words: string | undefined, asked: Course['asked']): TemplateResult {
  return html`<div class="it-details">
    ${words ? detailRow('iterate.f.words', words) : nothing}${asked ? askedRows(asked) : nothing}
    ${asked?.added
      ? html`<div class="it-dt">${tr('iterate.f.added')}</div>
          <div class="it-dd it-added">${asked.added.map((said) => html`<div>${said}</div>`)}${asked.addedMore ? html`<div>${tr('iterate.cut', { n: whole(asked.addedMore) })}</div>` : nothing}</div>`
      : nothing}
  </div>`;
}

export function renderJobRecord(rec: Course, o: RecordView): TemplateResult {
  const { words, asked, picked, steps = [] } = rec;
  const lines = steps.some((s) => s.at !== undefined || s.end !== undefined || s.why || s.spent) ? stepLines(steps, picked) : [];
  const note = noteOf(rec);
  const { last = nothing } = o;
  if (!words && !asked && lines.length === 0 && last === nothing && !note) return html`<p class="it-lead">${tr('iterate.recordBare')}</p>`;
  return html`${words || asked ? renderAsked(words, asked) : nothing}
    ${lines.length || last !== nothing
      ? html`<h4 class="it-h">${inZone(tr('iterate.course'), o.tz)}</h4>
          <ol class="it-course">${lines.map((l) => renderStep(l, o))}${last}</ol>`
      : nothing}
    ${note
      ? html`${lines.length || asked || words ? html`<h4 class="it-h">${tr('iterate.f.reason')}</h4>` : nothing}
          <div class="it-why">${withMore(note, rec.noteMore)}</div>`
      : nothing}`;
}
