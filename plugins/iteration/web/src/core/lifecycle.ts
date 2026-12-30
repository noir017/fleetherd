import type { BoardLimitNotice, PendingConfirmationRecord } from './board-state.js';
import { formatTokens } from './format.js';
import { errorText } from './todo.js';
import type { IterationSummary, PageContext } from './types.js';

type Ctx = Pick<PageContext, 'sdk' | 'ui' | 't' | 'locale'>;
type T = PageContext['t'];

/** Pausing keeps both of its ways: stop dispatching, or stop now. */
export function openPauseDialog(ctx: Ctx, header: IterationSummary, after: () => void): void {
  const { ui, t, sdk } = ctx;
  let mode = header.status === 'running' ? 'scheduling' : 'immediate';
  let reason = '';
  const body = document.createElement('div');
  body.className = 'iter-stack';
  const draw = (): void => {
    const options = [
      ...(header.status === 'running' ? [{ value: 'scheduling', label: t('it.pauseSched'), hint: t('it.pauseSchedHint') }] : []),
      { value: 'immediate', label: t('it.pauseNow'), hint: t('it.pauseNowHint', { active: header.activeCount }) },
    ];
    ui.render(
      ui.html`${ui.renderRadioGroup({ name: 'iter-pause', value: mode, options, onChange: (v) => ((mode = v), draw()) })}
        ${ui.renderFieldRow({
          label: t('it.pauseReason'),
          control: ui.renderTextInput({ value: reason, onInput: (v) => (reason = v) }),
        })}`,
      body,
    );
  };
  draw();
  const dlg = ui.openDialog({
    title: t('it.pauseTitle'),
    body,
    confirmLabel: t('it.pause'),
    cancelLabel: t('it.cancel'),
    onConfirm: async () => {
      dlg.setLoading(true);
      try {
        await sdk.call(mode === 'scheduling' ? 'ui.iteration.lifecycle.pause-scheduling' : 'ui.iteration.lifecycle.pause-immediate', {
          iterationId: header.id,
          reason: reason.trim() || undefined,
        });
        ui.showToast(t('it.paused'), { tone: 'ok' });
        after();
        return true;
      } catch (err) {
        dlg.setLoading(false);
        dlg.setError(errorText(err));
        return false;
      }
    },
  });
}

export async function resumeIteration(ctx: Ctx, id: string, after: () => void): Promise<void> {
  try {
    await ctx.sdk.call('ui.iteration.lifecycle.resume', { iterationId: id });
    ctx.ui.showToast(ctx.t('it.resumed'), { tone: 'ok' });
  } catch (err) {
    ctx.ui.showToast(errorText(err), { tone: 'err' });
  }
  after();
}

/** Ending and deleting keep their confirmation: here at once, or as a card in the main topic. */
export function openEndDialog(
  ctx: Ctx & Pick<PageContext, 'navigate'>,
  header: IterationSummary,
  action: 'terminate' | 'delete',
  mainTopicId: string | undefined,
  after: () => void,
): void {
  const { ui, t, sdk } = ctx;
  const k = action === 'terminate' ? 'end' : 'delete';
  const body = document.createElement('div');
  body.className = 'iter-stack';
  const sendCard = async (): Promise<void> => {
    try {
      await sdk.call('ui.iteration.lifecycle.confirm.request', { iterationId: header.id, action, topicId: mainTopicId });
      ui.showToast(t('it.cardSent'), { tone: 'ok' });
      dlg.close(false);
      after();
      if (mainTopicId) sdk.openTopic(mainTopicId);
    } catch (err) {
      dlg.setError(errorText(err));
    }
  };
  ui.render(
    ui.html`<p>${t(`it.${k}Intro`, { active: header.activeCount })}</p>
      <p class="iter-dim">${t(`it.${k}Kept`)}</p>
      ${mainTopicId ? ui.html`<div><button type="button" class="fh-btn fh-btn--secondary" @click=${() => void sendCard()}>${t('it.sendCard')}</button></div>` : ui.nothing}`,
    body,
  );
  const dlg = ui.openDialog({
    title: t(`it.${k}Title`),
    body,
    danger: true,
    confirmLabel: t(`it.${k}Confirm`),
    cancelLabel: t('it.cancel'),
    onConfirm: async () => {
      dlg.setLoading(true);
      try {
        const req = (await sdk.call('ui.iteration.lifecycle.confirm.request', { iterationId: header.id, action, skipCard: true })) as {
          confirmation: { confirmationId: string };
        };
        await sdk.call(action === 'terminate' ? 'ui.iteration.lifecycle.terminate' : 'ui.iteration.lifecycle.delete', {
          iterationId: header.id,
          confirmationId: req.confirmation.confirmationId,
          confirmed: true,
        });
        ui.showToast(t(`it.${k}Done`), { tone: 'ok' });
        if (action === 'delete') ctx.navigate({ page: 'list' });
        else after();
        return true;
      } catch (err) {
        dlg.setLoading(false);
        dlg.setError(errorText(err));
        return false;
      }
    },
  });
}

export async function cancelConfirmation(ctx: Ctx, conf: PendingConfirmationRecord, after: () => void): Promise<void> {
  try {
    await ctx.sdk.call('ui.iteration.lifecycle.confirm.cancel', { confirmationId: conf.confirmationId });
    ctx.ui.showToast(ctx.t('it.cardCancelled'), { tone: 'ok' });
  } catch (err) {
    ctx.ui.showToast(errorText(err), { tone: 'err' });
  }
  after();
}

export function formatResumeTime(resumeAtMs: number, nowMs: number, t: T): string {
  if (!Number.isFinite(resumeAtMs) || resumeAtMs <= 0) return '';
  if (resumeAtMs <= nowMs) return t('it.resumeShortly');
  const date = new Date(resumeAtMs);
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const min = Math.max(1, Math.round((resumeAtMs - nowMs) / 60_000));
  if (min < 60) return t('it.resumeInMin', { min, clock });
  if (min < 24 * 60) return t('it.resumeInHours', { hrs: Math.floor(min / 60), min: min % 60, clock });
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${clock}`;
}

/** Why the whole iteration is not moving, said once, with when it goes on where that is known. Holds are to-dos. */
export function limitText(notice: BoardLimitNotice, now: number, t: T): { readonly text: string; readonly tone: 'info' | 'warn' | 'err' } | null {
  const agents = (notice.agents ?? []).join(', ');
  const at = notice.resumeAt ? t('it.resumesAt', { time: formatResumeTime(notice.resumeAt, now, t) }) : '';
  const withAt = (s: string) => (at ? `${s} ${at}` : s);
  const why = notice.reason ? ` ${notice.reason}` : '';
  switch (notice.kind) {
    case 'landing_hold':
      return null;
    case 'waiting_for_grant':
      return { text: t(notice.reason === 'revoked' ? 'it.limit.grantRevoked' : 'it.limit.grant'), tone: 'warn' };
    case 'paused_scheduling':
      return { text: t('it.limit.pausedSched') + why, tone: 'warn' };
    case 'paused_immediate':
      return { text: t('it.limit.pausedNow') + why, tone: 'err' };
    case 'outside_time_window':
      return { text: withAt(t('it.limit.window', { tz: notice.reason ?? '' })), tone: 'info' };
    case 'schedule_window':
      return { text: withAt(t('it.limit.schedule')), tone: 'info' };
    case 'deadline_reached':
      return { text: t('it.limit.deadline'), tone: 'warn' };
    case 'max_tasks_reached':
      return { text: t('it.limit.maxTasks', { used: notice.used ?? 0, limit: notice.limit ?? 0 }), tone: 'warn' };
    case 'daily_token_limit':
      return {
        text: withAt(t('it.limit.tokens', { used: formatTokens(notice.used ?? 0), limit: formatTokens(notice.limit ?? 0), scope: t(`it.scope.${notice.scope ?? 'all'}`) })),
        tone: 'warn',
      };
    case 'agent_quota':
      return { text: withAt(t('it.limit.quota', { agents })), tone: 'warn' };
    default:
      return { text: withAt(t('it.limit.noAgents', { agents })), tone: 'err' };
  }
}
