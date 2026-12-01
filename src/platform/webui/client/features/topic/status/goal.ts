import { addDisposableListener } from '../../../base/dom.js';
import type { Disposable } from '../../../base/lifecycle.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { StatusGoal } from './types.js';

/** How often a goal's time is redrawn while its clock runs. */
export const GOAL_TICK_MS = 1000;

/**
 * Seconds spent on a goal at `now`: what the daemon banked, plus the running turn's share. Orca's
 * agentSessionThreadGoalElapsedSeconds, with the daemon's `since` standing in for the later of the
 * goal's update and the turn's start (core/goal-clock.ts).
 */
export function goalElapsedSeconds(goal: StatusGoal, now: number): number {
  const banked = Math.max(0, goal.usedSeconds);
  if (goal.status !== 'active' || goal.since === undefined) return banked;
  return banked + Math.max(0, Math.floor((now - goal.since) / 1000));
}

/** Orca's formatAgentSessionThreadGoalElapsed: `42s`, `3m 5s`, `1h 2m`. */
export function formatGoalElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

/**
 * The banner's lead-in, or null for a goal it does not show (a completed one). Orca's labels: an
 * active goal reads as pursued only while a turn runs, and as set between turns.
 */
export function goalLabel(goal: StatusGoal): string | null {
  switch (goal.status) {
    case 'active':
      return tr(goal.since !== undefined ? 'goal.pursuing' : 'goal.set');
    case 'paused':
      return tr('goal.paused');
    case 'blocked':
      return tr('goal.blocked');
    case 'limited':
      return tr('goal.limited');
    case 'complete':
      return null;
    default:
      return null;
  }
}

/** The banner's markup. Read-only: Claude's goal is the agent's, so there is nothing here to press but the row itself. */
export function goalBannerHtml(goal: StatusGoal, now: number, icon: string): string {
  const label = goalLabel(goal) ?? '';
  const n = goal.iterations;
  const checks = n ? `<span class="gl-n">${text(n === 1 ? tr('goal.checksOne') : tr('goal.checks', { count: n }))}</span>` : '';
  const why = goal.lastReason ? `<div class="gl-why">${text(goal.lastReason)}</div>` : '';
  return (
    `<div class="gl-row"><span class="gl-ic">${icon}</span>` +
    `<span class="gl-t"><b class="gl-k">${text(label)}</b> <span class="gl-o">${text(goal.objective)}</span></span>` +
    checks +
    `<span class="gl-d">${text(formatGoalElapsed(goalElapsedSeconds(goal, now)))}</span></div>` +
    why
  );
}

export interface GoalBannerDeps {
  readonly el: HTMLElement | null;
  readonly doc: Document;
  readonly now: () => number;
  readonly icon: () => string;
}

export interface GoalBanner extends Disposable {
  set(goal: StatusGoal | undefined): void;
  /** Redraw (a language switch), and start or stop the clock for the page's visibility. */
  repaint(): void;
}

/**
 * The thin bar above the status strip naming the goal the agent is pursuing, how it stands and the
 * time spent on it. A tap opens it to the whole objective and the last check's reason.
 */
export function createGoalBanner(deps: GoalBannerDeps): GoalBanner {
  const el = deps.el;
  let goal: StatusGoal | undefined;
  let timer: ReturnType<typeof setInterval> | null = null;
  const click = el
    ? addDisposableListener(el, 'click', () => {
        el.classList.toggle('open');
        el.setAttribute('aria-expanded', el.classList.contains('open') ? 'true' : 'false');
      })
    : undefined;

  const ticking = (): boolean =>
    goal !== undefined && goal.status === 'active' && goal.since !== undefined && deps.doc.visibilityState !== 'hidden';

  const tick = (): void => {
    const d = el?.querySelector('.gl-d');
    if (d && goal) d.textContent = formatGoalElapsed(goalElapsedSeconds(goal, deps.now()));
  };

  const arm = (): void => {
    if (ticking() && !timer) timer = setInterval(tick, GOAL_TICK_MS);
    else if (!ticking() && timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const paint = (): void => {
    if (!el) return;
    const shown = goal !== undefined && goalLabel(goal) !== null;
    el.hidden = !shown;
    if (!shown || !goal) {
      el.innerHTML = '';
      el.classList.remove('open');
      el.removeAttribute('data-st');
      return;
    }
    el.setAttribute('data-st', goal.status);
    el.title = goal.objective;
    el.innerHTML = goalBannerHtml(goal, deps.now(), deps.icon());
  };

  return {
    set(next) {
      goal = next;
      paint();
      arm();
    },
    repaint() {
      paint();
      arm();
    },
    dispose() {
      click?.dispose();
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
