import type { IterateSettings } from '../../../../../core/iterate.js';
import type { IteratePanelEntry } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { type FhDropdownElement, renderSwitch } from '../../components/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';

/** Whether jobs are checked: the choice for all of them, the switch each has, and what is said of one that was not. */

export type CheckRule = NonNullable<IterateSettings['verify']> | 'all';

const RULES = ['all', 'some', 'none'] as const satisfies readonly CheckRule[];
const RULE_NAME = { all: 'iterate.check.all', some: 'iterate.check.some', none: 'iterate.check.none' } as const satisfies Record<CheckRule, MessageKey>;
const RULE_HINT = { all: 'iterate.check.allHint', some: 'iterate.check.someHint', none: 'iterate.check.noneHint' } as const satisfies Record<CheckRule, MessageKey>;

export function checkField({ id, value, onChange }: { readonly id: string; readonly value: CheckRule; readonly onChange: (value: CheckRule) => void }): TemplateResult {
  return html`<div class="fh-fld" data-it-set="check">
    <label class="fh-fld-label" for=${id}>${tr('iterate.check.title')}</label>
    <fh-dropdown
      id=${id}
      class="skill-field"
      .value=${value}
      @change=${(ev: Event) => onChange(RULES.find((r) => r === (ev.currentTarget as FhDropdownElement).value) ?? 'all')}
    >
      ${RULES.map((r) => html`<option value=${r} ?selected=${value === r}>${tr(RULE_NAME[r])}</option>`)}
    </fh-dropdown>
    <div class="tp-hint">${tr(RULE_HINT[value])}</div>
    ${value === 'all' ? nothing : html`<div class="tp-hint it-warn">${tr('iterate.check.unseen')}</div>`}
  </div>`;
}

/** Nothing for one that is through: what came of it is not changed any more. */
export function renderCheckSwitch({ n, check }: Pick<IteratePanelEntry, 'n' | 'check'>, busy: boolean, verify: (n: number, need: boolean) => void): TemplateResult | typeof nothing {
  if (!check.open) return nothing;
  return html`<span class="it-check-of" data-it-check=${n}>${renderSwitch({
    checked: check.need,
    label: tr('iterate.check.title'),
    ariaLabel: tr('iterate.check.of', { n }),
    disabled: busy,
    onChange: (need) => verify(n, need),
  })}</span>`;
}

/** Who has it so, where that is not what holds for all. */
export function checkText({ check: { need, by, why } }: Pick<IteratePanelEntry, 'check'>): string {
  if (by === undefined) return need ? '' : tr('iterate.check.off');
  if (by === 'main') return tr('iterate.check.offMain', { why: why ?? '' });
  return tr(need ? 'iterate.check.onPerson' : 'iterate.check.offPerson');
}

/** On one that is done: nobody but its worker looked at it. */
export const renderUnchecked = (unchecked: true | undefined): TemplateResult | typeof nothing =>
  unchecked ? html`<span class="fh-pill fh-pill--warn" data-it-unchecked title=${tr('iterate.check.uncheckedTitle')}>${tr('iterate.check.unchecked')}</span>` : nothing;
