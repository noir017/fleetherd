import type { FhDropdownElement } from '../../components/index.js';
import { renderSegmented } from '../../components/index.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr } from '../../i18n/index.js';
import { describeSchedule, dowName, foreignZone, formatStamp, pad2, parseQuickPreset, zonedParts } from '../schedules/describe.js';

/**
 * Times in the iteration's pages: how one is said and how one is chosen. All of them are in the zone of the
 * gateway's schedules, whatever the browser's is, and are said as the scheduled tasks' page says them.
 */

// ── Saying one ──

/** Something with times in it, and at its end the zone where that is not the reader's own: once, however many there are. */
export const inZone = (text: string, tz: string): string => (text && foreignZone({ tz }) ? tr('sched.inZone', { when: text, tz }) : text);

/** `Tomorrow 10:30`. */
export const stamp = (at: number, now: number, tz: string): string => formatStamp(at, now, tz);

/** Every day of the week, Monday first. */
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;
const ON_DAYS = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+([0-6](?:,[0-6])*|1-5|\*)$/;

interface OnDays {
  readonly time: string;
  readonly days: readonly number[];
}

/** A cron that is a time of the day on some days of the week. */
function onDays(cron: string): OnDays | undefined {
  const [, m, h, days] = ON_DAYS.exec(cron.trim()) ?? [];
  if (m === undefined || Number(m) > 59 || Number(h) > 23) return undefined;
  return { time: `${pad2(Number(h))}:${pad2(Number(m))}`, days: days === '*' ? WEEK : days === '1-5' ? [1, 2, 3, 4, 5] : days!.split(',').map(Number) };
}

function cronOn({ time, days }: OnDays): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const some = WEEK.filter((d) => days.includes(d));
  const which = some.length === 7 ? '*' : some.join() === '1,2,3,4,5' ? '1-5' : [...some].sort().join();
  return `${m} ${h} * * ${which}`;
}

/** The names of some days, Monday first; empty for all of them. */
export const daysText = (days: readonly number[]): string => (days.length === 7 ? '' : WEEK.filter((d) => days.includes(d)).map(dowName).join(tr('iterate.when.comma')));

/** The same, with three or more in a row as one stretch: `Mon–Fri`. */
export function runOfDays(days: readonly number[]): string {
  const on = WEEK.filter((d) => days.includes(d));
  const [first, last] = [on[0], on.at(-1)];
  if (first === undefined || last === undefined || on.length < 3 || on.length === 7) return daysText(days);
  return WEEK.indexOf(last) - WEEK.indexOf(first) === on.length - 1 ? tr('iterate.set.dayRun', { from: dowName(first), to: dowName(last) }) : daysText(days);
}

/** `Daily at 09:00`, `Mon, Wed 18:00`; the cron itself where nothing plainer says it. */
export function cronText(cron: string): string {
  const on = onDays(cron);
  // A single day, the weekdays and every day have words there already.
  if (on && on.days.length > 1 && on.days.length < 7 && !cron.trim().endsWith('1-5')) return `${daysText(on.days)} ${on.time}`;
  return describeSchedule({ cron, when: cron } as Parameters<typeof describeSchedule>[0], 0);
}

// ── Choosing one ──

/** What a field for a date and a time holds, for a moment. */
export function localOf(at: number, tz: string): string {
  const { year, month, day, hour, minute } = zonedParts(at, tz);
  return `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}`;
}

/** The moment the clock of the zone reads what such a field holds. Undefined while it is not filled in. */
export function momentOf(local: string, tz: string): number | undefined {
  const wall = Date.parse(`${local}Z`);
  if (!local || Number.isNaN(wall)) return undefined;
  const reads = (at: number): number => Date.parse(`${localOf(at, tz)}Z`);
  // Twice, because it is the zone's offset at the answer that counts, which a change of the clock makes another one.
  const first = wall - (reads(wall) - wall);
  const at = first - (reads(first) - wall);
  // A time that the change to summer leaves out comes as much later.
  return at + Math.max(0, wall - reads(at));
}

const valueOf = (ev: Event): string => (ev.currentTarget as HTMLInputElement).value;

export function renderMoment(o: { id: string; label: string; value: string; tz: string; onInput: (value: string) => void }): TemplateResult {
  return html`<div class="it-when-row">
    <input id=${o.id} class="skill-field it-when-at" type="datetime-local" aria-label=${o.label} .value=${o.value} @input=${(ev: Event) => o.onInput(valueOf(ev))} />
    <span class="tp-hint">${tr('iterate.when.zone', { tz: o.tz })}</span>
  </div>`;
}

/** Days of the week to switch on and off; at least one stays on. */
export function renderDays(days: readonly number[], label: string, onChange: (days: number[]) => void): TemplateResult {
  return html`<div class="it-days" role="group" aria-label=${label}>
    ${WEEK.map((d) => {
      const on = days.includes(d);
      const press = (): void => {
        const next = on ? days.filter((x) => x !== d) : [...days, d];
        if (next.length) onChange(next);
      };
      return html`<button type="button" class="it-day" data-day=${d} aria-pressed=${on ? 'true' : 'false'} @click=${press}>${dowName(d)}</button>`;
    })}
  </div>`;
}

/** `raw`: the person writes the cron themselves, whatever it is. */
export interface Again {
  readonly cron: string;
  readonly raw: boolean;
}

export const againOf = (cron: string): Again => ({ cron, raw: kindOf(cron) === 'cron' });

type Kind = 'days' | 'interval' | 'cron';
const kindOf = (cron: string): Kind => (onDays(cron) ? 'days' : parseQuickPreset(cron).kind === 'interval' ? 'interval' : 'cron');

function renderInterval(id: string, cron: string, set: (cron: string) => void): TemplateResult {
  const { every, unit } = parseQuickPreset(cron);
  const most = (u: string): number => (u === 'h' ? 23 : 59);
  const say = (n: number, u: string): void => {
    const some = Math.max(1, Math.min(most(u), Math.round(n) || 1));
    set(u === 'h' ? `0 */${some} * * *` : `*/${some} * * * *`);
  };
  return html`<div class="it-when-row">
    <span class="tp-hint">${tr('iterate.when.every')}</span>
    <input id=${`${id}-every`} class="skill-field it-when-num" type="number" min="1" max=${most(unit)} aria-label=${tr('iterate.when.interval')} .value=${String(every)} @change=${(ev: Event) => say(Number(valueOf(ev)), unit)} />
    <fh-dropdown id=${`${id}-unit`} class="skill-field it-when-unit" aria-label=${tr('iterate.when.interval')} .value=${unit} @change=${(ev: Event) => say(every, (ev.currentTarget as FhDropdownElement).value)}>
      <option value="m" ?selected=${unit === 'm'}>${tr('iterate.when.minutes')}</option>
      <option value="h" ?selected=${unit === 'h'}>${tr('iterate.when.hoursUnit')}</option>
    </fh-dropdown>
  </div>`;
}

/** A time that comes again and again: on days of the week, every so often, or as a cron. */
export function renderAgain(o: { id: string; value: Again; tz: string; onChange: (value: Again) => void }): TemplateResult {
  const { id, value, tz, onChange } = o;
  const kind = value.raw ? 'cron' : kindOf(value.cron);
  const set = (cron: string): void => onChange({ cron, raw: false });
  const on = onDays(value.cron) ?? { time: '09:00', days: WEEK };
  return html`<div class="it-again" id=${id}>
    ${renderSegmented({
      kind: 'value',
      value: kind,
      ariaLabel: tr('iterate.when.again'),
      options: [
        { value: 'days', label: tr('iterate.when.days') },
        { value: 'interval', label: tr('iterate.when.interval') },
        { value: 'cron', label: tr('iterate.when.cron') },
      ],
      onChange: (next) => (next === 'cron' ? onChange({ cron: value.cron, raw: true }) : set(next === 'days' ? cronOn(on) : '0 */6 * * *')),
    })}
    ${kind === 'days'
      ? html`<div class="it-when-row">
          <input id=${`${id}-time`} class="skill-field it-when-time" type="time" aria-label=${tr('iterate.when.time')} .value=${on.time} @input=${(ev: Event) => valueOf(ev) && set(cronOn({ ...on, time: valueOf(ev) }))} />
          ${renderDays(on.days, tr('iterate.when.days'), (days) => set(cronOn({ ...on, days })))}
        </div>`
      : kind === 'interval'
        ? renderInterval(id, value.cron, set)
        : html`<div class="it-when-row">
            <input id=${`${id}-cron`} class="skill-field tp-mono it-when-cron" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="0 9 * * 1-5" aria-label=${tr('iterate.when.cron')} .value=${value.cron} @input=${(ev: Event) => onChange({ cron: valueOf(ev), raw: true })} />
            <span class="tp-hint">${tr('iterate.when.cronHint')}</span>
          </div>`}
    <div class="tp-hint">${kind === 'cron' ? nothing : html`<span data-it-again>${cronText(value.cron)}</span> · `}${tr('iterate.when.zone', { tz })}</div>
  </div>`;
}
