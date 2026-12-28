import type { IteratePanelLine, IteratePanelRow } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import { repeat } from 'lit-html/directives/repeat.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { isWaiting } from './actions.js';
import { checkText, renderCheckSwitch } from './check.js';
import { type NeedsView, renderCollided, renderItem } from './needs.js';
import { renderEntry } from './queue.js';
import { renderTalks } from './talks.js';
import { iterateFor, iterateOnLine, iterateState } from './words.js';

/** What is being done now: a row for each line, one while jobs are picked, and what is on its way in. */

export interface DoingActions {
  open(n: number): void;
  retry(n: number): void;
  toTopic(id: string): void;
  /** Whether that one is checked: a check under way is called off. */
  verify(n: number, need: boolean): void;
  /** Stop that job. */
  skip(n: number): void;
  /** Have one go on that was stopped, or that waits to try again. */
  goOn(n: number): void;
}

const STEPS = [
  { phase: 'prepare', label: 'iterate.step.prepare' },
  { phase: 'work', label: 'iterate.step.work' },
  { phase: 'check', label: 'iterate.step.check' },
  { phase: 'merge', label: 'iterate.step.merge' },
] as const satisfies readonly { phase: IteratePanelLine['phase']; label: MessageKey }[];

const watchLink = (act: string, open: () => void): TemplateResult =>
  html`<button type="button" class="tp-kv-link" data-it-act=${act} @click=${open}><span>${tr('iterate.watch')}</span>${unsafeHTML(icon('chevronRight'))}</button>`;

function renderLine(view: NeedsView, actions: DoingActions, line: IteratePanelLine): TemplateResult {
  const { detail, now } = view;
  const { row } = detail;
  const entry = detail.entries.find((e) => e.n === line.n);
  // One that is not checked has no such step.
  const inCopies = row.project.branch !== undefined;
  const steps = STEPS.filter((s) => (inCopies || (s.phase !== 'prepare' && s.phase !== 'merge')) && (s.phase !== 'check' || line.phase === 'check' || entry?.check.need !== false));
  const at = steps.findIndex((s) => s.phase === line.phase);
  const mine = iterateOnLine(row, line);
  const collided = entry?.collided;
  const held = line.wait?.why === 'stopped' || (row.lines.length > 1 && line.wait?.why === 'retry');
  const link = (act: string, label: string, run: () => void): TemplateResult => html`<button type="button" class="tp-kv-link" data-it-act=${act} @click=${run}>${label}</button>`;
  const watch = (line.phase === 'check' ? line.topics.reviewer : undefined) ?? line.topics.worker;
  const opened = view.opened(line.n);
  return html`<article class=${`fh-card it-nowcard${opened ? ' is-open' : ''}`} data-it-line=${line.n} data-it-key=${`line ${line.n}`}>
    <div class="it-now-head">
      <button type="button" class="it-item-title" aria-expanded=${opened ? 'true' : 'false'} @click=${() => actions.open(line.n)}>
        <span class="it-item-name"><b>${tr('iter.job', { n: line.n })}</b> ${line.title}</span>${unsafeHTML(icon('chevronDown'))}
      </button>
      ${watch ? watchLink('watch', () => actions.toTopic(watch)) : nothing}
    </div>
    <ol class="it-steps">
      ${steps.map((s, i) => html`<li class=${i < at ? 'is-done' : i === at ? 'is-now' : ''} aria-current=${i === at ? 'step' : nothing}>${tr(s.label)}</li>`)}
    </ol>
    <div class="it-now-head it-now-sub">
      <span>${[iterateState(mine, now).text, iterateFor(mine, now), line.sentBack ? tr('iterate.sentBack', { count: line.sentBack }) : '', entry ? checkText(entry) : ''].filter(Boolean).join(' · ')}</span>
      ${entry ? renderCheckSwitch(entry, view.state.sending.has(line.n), actions.verify) : nothing}
      ${row.status === 'running'
        ? html`<span class="it-now-acts">${held ? link('go-on', tr('iterate.goOn'), () => actions.goOn(line.n)) : nothing}${link('skip', tr('iterate.skip'), () => actions.skip(line.n))}</span>`
        : nothing}
    </div>
    ${collided ? renderCollided(collided, row.project.branch) : nothing}
    ${opened
      ? html`${renderTalks(view.talks, line.topics, line, line.priorTopics)}
          <div class="it-whole" data-it-whole>${renderEntry(opened, { now, waits: false, tz: row.tz }, () => actions.retry(line.n))}</div>`
      : nothing}
  </article>`;
}

/** Picking has a topic of its own, or while the main agent does it that of the iteration. */
function renderPick({ row }: NeedsView['detail'], now: number, actions: DoingActions): TemplateResult | typeof nothing {
  const { pick } = row;
  if (!pick) return nothing;
  const mine: IteratePanelRow = { ...row, phase: 'choose', item: undefined, ...(row.lines.length ? { wait: undefined } : {}) };
  const { topic } = pick;
  return html`<div class="fh-card it-nowcard" data-it-pick data-it-key="pick">
    <div class="it-now-head">
      <span>${[iterateState(mine, now).text, iterateFor(mine, now)].filter(Boolean).join(' · ')}</span>
      ${topic ? watchLink('watch-pick', () => actions.toTopic(topic)) : nothing}
    </div>
  </div>`;
}

export function renderDoing(view: NeedsView, actions: DoingActions): TemplateResult {
  const { row, shelf } = view.detail;
  const goingIn = shelf.filter((i) => !isWaiting(i)).sort((a, b) => b.doneAt - a.doneAt);
  const count = row.lines.length + goingIn.length;
  return html`<section class="it-sect" data-it-part="doing" data-it-now>
    <h3 class="it-h" data-it-key="doing">${tr('iterate.doing')}${count ? html` <span class="it-count">${count}</span>` : nothing}${row.atOnce ? html` <span class="it-h-more">${tr('iterate.atOnce', { count: row.atOnce })}</span>` : nothing}</h3>
    ${count || row.pick ? nothing : html`<div class="it-none">${tr('iterate.doingNone')}</div>`}
    ${repeat(row.lines, (l) => l.n, (l) => renderLine(view, actions, l))}${renderPick(view.detail, view.now, actions)}
    ${goingIn.length ? html`<div class="it-list">${repeat(goingIn, (i) => i.n, (i) => renderItem(view, i))}</div>` : nothing}
  </section>`;
}
