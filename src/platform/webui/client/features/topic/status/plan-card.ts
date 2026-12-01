import { icon } from '../../../../icons.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { PlanStep } from './types.js';

export interface PlanSummary {
  readonly done: number;
  readonly total: number;
  /** The step in progress, else the first not started; absent once every step is done. */
  readonly current?: PlanStep;
}

export function planSummary(plan: readonly PlanStep[]): PlanSummary {
  const done = plan.filter((s) => s.status === 'completed').length;
  const current = plan.find((s) => s.status === 'in_progress') ?? plan.find((s) => s.status === 'pending');
  return { done, total: plan.length, ...(current ? { current } : {}) };
}

const STEP_ICON = { completed: 'check', in_progress: 'circleDot', pending: 'circle' } as const;
const STEP_LABEL = { completed: 'plan.completed', in_progress: 'plan.running', pending: 'plan.pending' } as const;

/**
 * The agent's task list above the status line, after T3 Code's ThreadDetailsTasks: folded to one
 * line — `Plan · 2/5 · <the step in progress>` — and open to every step. The element's `open` and
 * `done` classes are the caller's (index.ts paintPlan).
 */
export function renderPlanCard(plan: readonly PlanStep[], open: boolean): string {
  const { done, total, current } = planSummary(plan);
  const aria = tr(open ? 'plan.collapse' : 'plan.expand', { done, total });
  const now = open ? '' : ` · <span class="plan-cur">${text(current?.content ?? tr('plan.allDone'))}</span>`;
  const head =
    `<button type="button" class="plan-h" aria-expanded="${open}" aria-label="${text(aria)}">` +
    `<span class="plan-k">${text(tr('plan.label'))}</span> · <span class="plan-n">${done}/${total}</span>${now}` +
    `${icon('chevronDown')}</button>`;
  if (!open) return head;
  const items = plan
    .map(
      (s) =>
        `<li class="plan-i is-${s.status}">${icon(STEP_ICON[s.status])}` +
        `<span class="plan-t"><span class="wb-sr-only">${text(tr(STEP_LABEL[s.status]))}: </span>${text(s.content)}</span></li>`,
    )
    .join('');
  return `${head}<ul class="plan-list">${items}</ul>`;
}
