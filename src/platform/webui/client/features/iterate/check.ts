import type { IterateSettings } from '../../../../../core/iterate.js';
import type { IteratePanelEntry } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderSwitch } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';

/** Whether a job is checked: the switch each has, and what is said of one that was not. */

export type CheckRule = NonNullable<IterateSettings['verify']> | 'all';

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
