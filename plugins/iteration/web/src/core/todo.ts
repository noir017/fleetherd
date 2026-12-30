import type { UiTemplate } from 'fleetherd-webview-sdk';
import { askRejectReason, askReopenHint } from './ask-text.js';
import type { PendingDecisionItem } from './d2c-state.js';
import { landingHoldText } from './landing-hold.js';
import type { PageContext } from './types.js';
import { dedupeWaitReasons } from './wait-reason.js';

type Ctx = Pick<PageContext, 'sdk' | 'ui' | 't'>;
type T = PageContext['t'];

/** A task somebody else brought after the iteration was done, held for the person's yes. */
export function isArrival(item: PendingDecisionItem): boolean {
  return item.kind === 'plan_review' && item.summary === 'waiting_human_arrived_after_stop';
}

/** What is known about it under the headline, each thing once. */
export function todoWhy(item: PendingDecisionItem, t: T): readonly string[] {
  switch (item.kind) {
    case 'grant_reauth':
    case 'stray_files':
    case 'held_session':
      return [];
    case 'landing_hold':
      return item.blockingReason === 'check_failed' ? dedupeWaitReasons([item.detail], t) : [];
    case 'suggestion':
      return dedupeWaitReasons([item.detail], t);
    default:
      return dedupeWaitReasons([item.waitCode, item.summary, item.detail], t);
  }
}

export function todoPrompt(item: PendingDecisionItem, t: T): string {
  const task = item.taskTitle || item.taskId || '';
  switch (item.kind) {
    case 'plan_review':
      return isArrival(item) ? t('it.todo.arrival', { task }) : t('it.todo.plan', { ver: item.versionNo ?? 1 });
    case 'acceptance':
      return t('it.todo.accept', { task });
    case 'permission':
      return t('it.todo.permission');
    case 'blocked':
      return item.taskId ? t('it.todo.blocked', { task }) : t('it.todo.standstill');
    case 'grant_reauth':
      return t(item.summary === 'scope_grant_revoked' ? 'it.todo.grantRevoked' : 'it.todo.grantMissing');
    case 'suggestion':
      return t('it.todo.suggestion', { plugin: item.callerPluginId || '', title: item.summary || '' });
    case 'stray_files':
      return t('it.todo.stray', { session: item.summary, dir: item.blockingDir || '' });
    case 'held_session':
      return t(item.summary === 'taken_over' ? 'it.todo.takenOver' : 'it.todo.paused', { task });
    case 'landing_hold':
      return landingHoldText(
        { branch: item.fallbackBranch || '', targetRef: item.targetRef || '', dir: item.blockingDir, reason: item.blockingReason || '', taskIds: item.taskIds },
        t,
      );
    default: {
      const _exhaustive: never = item.kind;
      return String(_exhaustive);
    }
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : String(err ?? '');
}

/** Runs one action: a toast for what came of it, then `after` (a reload). Refusals become a toast too. */
export async function runTodo(ctx: Ctx, act: () => Promise<string | void>, after: () => void): Promise<void> {
  try {
    const said = await act();
    ctx.ui.showToast(said || ctx.t('it.done'), { tone: said ? 'warn' : 'ok' });
  } catch (err) {
    ctx.ui.showToast(errorText(err), { tone: 'err' });
  } finally {
    after();
  }
}

async function mergeBack(ctx: Ctx, iterationId: string): Promise<string | void> {
  const res = (await ctx.sdk.call('ui.decisions.landing.merge', { iterationId })) as {
    result?: { merged?: boolean; needsRework?: boolean; reason?: string; detail?: string };
  };
  const r = res?.result;
  if (r?.merged) return;
  if (r?.reason === 'in_progress') return ctx.t('it.mergeInProgress');
  return ctx.t(r?.needsRework ? 'it.mergeConflict' : 'it.mergeStillBlocked', { detail: r?.detail || '' });
}

export interface TodoHooks {
  readonly after: () => void;
  /** Shows the plan in place, where there is one to show; else the plan is approved or rejected as it is. */
  readonly openPlan?: (item: PendingDecisionItem) => void;
}

/** The buttons of one to-do, the same wherever it is listed. Task results are taken or sent back here too. */
export function todoActions(ctx: Ctx, item: PendingDecisionItem, hooks: TodoHooks): UiTemplate {
  const { ui, sdk, t } = ctx;
  const run = (act: () => Promise<string | void>) => void runTodo(ctx, act, hooks.after);
  const btn = (label: string, variant: 'primary' | 'secondary' | 'ghost' | 'danger', onClick: () => void, testid = '') =>
    ui.html`<button type="button" class=${`fh-btn fh-btn--${variant}`} data-testid=${testid} @click=${onClick}>${label}</button>`;
  const iterationId = item.iterationId;
  const taskId = item.taskId;
  const openTopic = item.topicId ? btn(t('it.openConversation'), 'secondary', () => void sdk.openTopic(item.topicId!)) : ui.nothing;
  switch (item.kind) {
    case 'plan_review':
      if (isArrival(item)) {
        return ui.html`${btn(t('it.doIt'), 'primary', () => run(() => decideArrival(ctx, item, 'accepted')))}
          ${btn(t('it.dontDoIt'), 'secondary', () => run(() => decideArrival(ctx, item, 'dismissed')))}`;
      }
      return ui.html`${btn(t('it.approvePlan'), 'primary', () =>
          run(async () => {
            await sdk.call('ui.iteration.plan.approve', { iterationId, versionNo: item.versionNo, expectedFingerprint: item.planFingerprint });
          }),
        )}
        ${btn(t('it.rejectPlan'), 'danger', async () => {
          const note = await askRejectReason(ctx);
          if (note) run(async () => void (await sdk.call('ui.iteration.plan.reject', { iterationId, versionNo: item.versionNo, expectedFingerprint: item.planFingerprint, note })));
        })}
        ${hooks.openPlan ? btn(t('it.viewPlan'), 'ghost', () => hooks.openPlan!(item)) : ui.nothing}`;
    case 'acceptance':
      return ui.html`${btn(t('it.accept'), 'primary', () => run(async () => void (await sdk.call('ui.iteration.task.accept', { iterationId, taskId }))))}
        ${btn(t('it.reject'), 'danger', async () => {
          const reason = await askRejectReason(ctx, item.taskTitle);
          if (reason) run(async () => void (await sdk.call('ui.iteration.task.reject', { iterationId, taskId, reason })));
        })}`;
    case 'permission':
    case 'held_session':
      return openTopic;
    case 'blocked':
      if (!taskId) return openTopic;
      return ui.html`${btn(t('it.retry'), 'primary', async () => {
          const hint = await askReopenHint(ctx, item.taskTitle || taskId);
          if (hint !== null) run(async () => void (await sdk.call('ui.iteration.task.reopen', { iterationId, taskId, ...(hint ? { reason: hint } : {}) })));
        })}
        ${btn(t('it.skip'), 'secondary', () => run(async () => void (await sdk.call('ui.iteration.task.skip', { iterationId, taskId }))))}
        ${openTopic}`;
    case 'suggestion':
      return ui.html`${btn(t('it.adopt'), 'primary', () =>
          run(async () => void (await sdk.call('ui.decisions.suggestion.decide', { suggestionId: item.suggestionId, decision: 'accepted' }))),
        )}
        ${btn(t('it.dismiss'), 'secondary', () =>
          run(async () => void (await sdk.call('ui.decisions.suggestion.decide', { suggestionId: item.suggestionId, decision: 'dismissed' }))),
        )}`;
    case 'stray_files':
      return btn(t('it.straySeen'), 'primary', () => run(async () => void (await sdk.call('ui.decisions.stray.seen', { requestId: item.requestId }))));
    case 'landing_hold':
      return btn(t('it.mergeBack'), 'primary', () => run(() => mergeBack(ctx, iterationId)), 'merge-fallback-btn');
    case 'grant_reauth':
      return btn(t('it.reauthorize'), 'primary', () => run(async () => void (await sdk.call('ui.iteration.grants.reauthorize', { iterationId }))), 'reauthorize-grant-btn');
    default: {
      const _exhaustive: never = item.kind;
      return _exhaustive;
    }
  }
}

async function decideArrival(ctx: Ctx, item: PendingDecisionItem, decision: 'accepted' | 'dismissed'): Promise<string | void> {
  const res = (await ctx.sdk.call('ui.decisions.task.decide', { iterationId: item.iterationId, taskId: item.taskId, decision })) as { needsReauth?: boolean };
  if (res?.needsReauth) return ctx.t('it.needsReauth');
}

/** One to-do as a block: what it asks, why, and its buttons. `head` goes before the prompt (an iteration's name). */
export function renderTodo(ctx: Ctx, item: PendingDecisionItem, hooks: TodoHooks, head?: UiTemplate): UiTemplate {
  const { ui, t } = ctx;
  const why = todoWhy(item, t);
  const files = (item.kind === 'landing_hold' || item.kind === 'stray_files') && item.reasons?.length ? t('it.files', { files: item.reasons.join(', ') }) : '';
  return ui.html`<div class="iter-todo" data-todo=${item.id} data-kind=${item.kind}>
    ${head ?? ui.nothing}
    <div class="iter-todo-text">${todoPrompt(item, t)}</div>
    ${why.map((line) => ui.html`<div class="iter-dim">${line}</div>`)}
    ${files ? ui.html`<div class="iter-dim iter-mono">${files}</div>` : ui.nothing}
    <div class="iter-acts">${todoActions(ctx, item, hooks)}</div>
  </div>`;
}
