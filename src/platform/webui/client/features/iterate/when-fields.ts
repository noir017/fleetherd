import type { IterateHours, IterateLook, IterateSettings, IterateSettingsChange } from '../../../../../core/iterate.js';
import { STOCK } from '../../../../../core/iterate-list.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { type FhDropdownElement, renderSwitch } from '../../components/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import { againOf, cronText, daysText, inZone, renderAgain, renderDays, runOfDays } from './when.js';

/** The part of the settings that says when it works: how jobs are looked for, and its hours. */

/** As the form has them: strings as they are typed, and a day of the week as its digit. */
export interface WhenValues {
  readonly look: IterateLook['when'];
  readonly perDay: string;
  readonly lookCron: string;
  /** The person writes the cron themselves. */
  readonly lookRaw: boolean;
  readonly max: string;
  readonly inHours: boolean;
  readonly from: string;
  readonly to: string;
  readonly days: string;
}

export const PER_DAY = 50;
const MAX = 20;
const ALL_DAYS = '0123456';
const digits = (days: readonly number[]): string => [...days].sort().join('');
const numbers = (days: string): number[] => [...days].map(Number);

export function whenValues({ look, hours }: Pick<IterateSettings, 'look' | 'hours'>): WhenValues {
  const cron = look?.when === 'cron' ? look.cron : '0 9 * * 1-5';
  return {
    look: look?.when ?? 'always',
    perDay: look?.when === 'always' ? String(look.perDay ?? '') : '',
    lookCron: cron,
    lookRaw: againOf(cron).raw,
    max: look?.when === 'cron' ? String(look.max ?? '') : '',
    inHours: hours !== undefined,
    from: hours?.from ?? '09:00',
    to: hours?.to ?? '18:00',
    days: digits(hours?.days ?? numbers(ALL_DAYS)),
  };
}

const lookOf = (v: WhenValues): IterateLook => {
  if (v.look === 'never') return { when: 'never' };
  if (v.look === 'cron') return { when: 'cron', cron: v.lookCron.trim(), ...(v.max.trim() ? { max: Number(v.max) } : {}) };
  return { when: 'always', ...(v.perDay.trim() ? { perDay: Number(v.perDay) } : {}) };
};
const hoursOf = (v: WhenValues): IterateHours => ({ from: v.from, to: v.to, ...(v.days === ALL_DAYS ? {} : { days: numbers(v.days) }) });

export const whenSettings = (v: WhenValues): Required<Pick<IterateSettingsChange, 'look' | 'hours'>> => ({ look: lookOf(v), hours: v.inHours ? hoursOf(v) : null });

/** What a new one is made with: nothing where nothing is limited. */
export function whenGiven(v: WhenValues): Pick<IterateSettings, 'look' | 'hours'> {
  const { look, hours } = whenSettings(v);
  return { ...(look.when === 'always' && look.perDay === undefined ? {} : { look }), ...(hours ? { hours } : {}) };
}

export const isCount = (text: string, most: number, least = 1): boolean => /^\d+$/.test(text.trim()) && Number(text) >= least && Number(text) <= most;
const noCount = (text: string, most: number): boolean => text.trim() !== '' && !isCount(text, most);

/** What is wrong with them, in one sentence. */
export function whenProblem(v: WhenValues): string | undefined {
  if (v.look === 'always' && noCount(v.perDay, PER_DAY)) return tr('iterate.when.badCount', { field: tr('iterate.when.perDay'), max: PER_DAY });
  if (v.look === 'cron' && !v.lookCron.trim()) return tr('iterate.when.needCron');
  if (v.look === 'cron' && noCount(v.max, MAX)) return tr('iterate.when.badCount', { field: tr('iterate.when.max'), max: MAX });
  if (!v.inHours) return undefined;
  if (!v.from || !v.to) return tr('iterate.when.needHours');
  return v.from === v.to ? tr('iterate.when.sameHours') : undefined;
}

const LOOKS = ['always', 'cron', 'never'] as const satisfies ReadonlyArray<IterateLook['when']>;
const LOOK_NAME = { always: 'iterate.when.always', cron: 'iterate.when.atTimes', never: 'iterate.when.never' } as const satisfies Record<IterateLook['when'], MessageKey>;
const LOOK_HINT = { always: 'iterate.when.alwaysHint', cron: 'iterate.when.atTimesHint', never: 'iterate.when.neverHint' } as const satisfies Record<IterateLook['when'], MessageKey>;

export interface WhenView {
  /** The id of a field of this form. */
  readonly id: (name: string) => string;
  readonly values: WhenValues;
  readonly tz: string;
  readonly patch: (change: Partial<WhenValues>) => void;
}

const valueOf = (ev: Event): string => (ev.currentTarget as HTMLInputElement).value;

export function countField(id: string, label: MessageKey, value: string, o: { max: number; none: string }, onInput: (value: string) => void): TemplateResult {
  return html`<div class="it-when-row">
    <label class="tp-hint" for=${id}>${tr(label)}</label>
    <input id=${id} class="skill-field it-when-num" type="number" inputmode="numeric" min="1" max=${o.max} placeholder=${o.none} .value=${value} @input=${(ev: Event) => onInput(valueOf(ev))} />
  </div>`;
}

/** Looking at set times: which, and for how many. */
export function timesFields({ id, values, tz, patch }: WhenView): TemplateResult {
  return html`${renderAgain({ id: id('look-at'), value: { cron: values.lookCron, raw: values.lookRaw }, tz, onChange: ({ cron, raw }) => patch({ lookCron: cron, lookRaw: raw }) })}
    ${countField(id('look-max'), 'iterate.when.max', values.max, { max: MAX, none: String(STOCK) }, (max) => patch({ max }))}`;
}

/** From when until when, and on which days. */
export function hoursFields({ id, values, patch }: WhenView): TemplateResult {
  return html`<div class="it-when-row">
      <input id=${id('from')} class="skill-field it-when-time" type="time" aria-label=${tr('iterate.when.from')} .value=${values.from} @input=${(ev: Event) => patch({ from: valueOf(ev) })} />
      <span aria-hidden="true">–</span>
      <input id=${id('to')} class="skill-field it-when-time" type="time" aria-label=${tr('iterate.when.to')} .value=${values.to} @input=${(ev: Event) => patch({ to: valueOf(ev) })} />
      ${values.from && values.to && values.to < values.from ? html`<span class="tp-hint" data-it-overnight>${tr('iterate.when.nextDay')}</span>` : nothing}
    </div>
    ${renderDays(numbers(values.days), tr('iterate.when.days'), (days) => patch({ days: digits(days) }))}`;
}

export function whenFields(view: WhenView): TemplateResult {
  const { id, values, tz, patch } = view;
  return html`<div class="fh-fld" data-it-when>
    <h3 class="it-h">${tr('iterate.when.title')}</h3>
    <label class="fh-fld-label" for=${id('look')}>${tr('iterate.when.look')}</label>
    <fh-dropdown
      id=${id('look')}
      class="skill-field"
      .value=${values.look}
      @change=${(ev: Event) => patch({ look: LOOKS.find((l) => l === (ev.currentTarget as FhDropdownElement).value) ?? 'always' })}
    >
      ${LOOKS.map((l) => html`<option value=${l} ?selected=${values.look === l}>${tr(LOOK_NAME[l])}</option>`)}
    </fh-dropdown>
    ${values.look === 'always' ? countField(id('per-day'), 'iterate.when.perDay', values.perDay, { max: PER_DAY, none: tr('iterate.when.noLimit') }, (perDay) => patch({ perDay })) : nothing}
    ${values.look === 'cron' ? timesFields(view) : nothing}
    <div class="tp-hint">${tr(LOOK_HINT[values.look])}</div>
    <div class="it-when-hours">
      ${renderSwitch({ id: id('hours'), checked: values.inHours, label: tr('iterate.when.hours'), onChange: (inHours) => patch({ inHours }) })}
      ${values.inHours ? hoursFields(view) : nothing}
      <div class="tp-hint">${tr('iterate.when.hoursHint')}${values.inHours ? html` ${tr('iterate.when.zone', { tz })}` : nothing}</div>
    </div>
  </div>`;
}

/** The same in a few words, for the folded settings of a new one and the top of the list. Empty where nothing is limited. */
export function whenLine({ look, hours }: Pick<IterateSettings, 'look' | 'hours'>): string[] {
  const looks =
    look?.when === 'never'
      ? tr('iterate.when.lineNever')
      : look?.when === 'cron'
        ? tr('iterate.when.lineAt', { when: cronText(look.cron) })
        : look?.perDay !== undefined
          ? tr('iterate.when.lineDay', { count: look.perDay })
          : '';
  const works = hours ? tr('iterate.when.lineHours', { hours: [daysText(hours.days ?? numbers(ALL_DAYS)), `${hours.from}–${hours.to}`].filter(Boolean).join(' ') }) : '';
  return [looks, works].filter(Boolean);
}

/** Each by itself, for the row it has: how jobs are looked for, and the hours. */
export function lookText(v: WhenValues, tz: string): string {
  if (v.look === 'never') return tr('iterate.set.never');
  if (v.look === 'cron') return tr('iterate.set.at', { when: inZone(cronText(v.lookCron), tz) });
  return v.perDay.trim() ? tr('iterate.set.perDay', { count: v.perDay }) : tr('iterate.set.always');
}

export function hoursText(v: WhenValues, tz: string): string {
  if (!v.inHours) return tr('iterate.set.allDay');
  return inZone([runOfDays(numbers(v.days)), `${v.from}–${v.to}`].filter(Boolean).join(' '), tz);
}
