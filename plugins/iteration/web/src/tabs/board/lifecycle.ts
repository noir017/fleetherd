import type { UiActionItem } from 'fleetherd-webview-sdk';
import { registerDetailAction } from '../../core/registry.js';
import type { IterationSummary, PageContext } from '../../core/types.js';

export interface LifecycleContextInfo {
  readonly activeSessions: number;
  readonly mainTopicId?: string;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? 'Unknown error');
}

export function openPauseDialog(
  ctx: PageContext,
  header: IterationSummary,
  onMutated?: () => void,
): void {
  const { ui, t, sdk } = ctx;
  const canSched = header.status === 'running';
  let selectedMode: 'scheduling' | 'immediate' = canSched ? 'scheduling' : 'immediate';
  let reason = '';

  const bodyHost = document.createElement('div');
  bodyHost.className = 'iter-life-body';

  const renderBody = (): void => {
    ui.render(
      ui.html`
        <p class="iter-detail-text">${t('board.lifePauseChoose')}</p>
        ${canSched
          ? ui.html`
              <label
                class=${`iter-pause-option ${selectedMode === 'scheduling' ? 'iter-pause-option--selected' : ''}`}
                @click=${() => {
                  selectedMode = 'scheduling';
                  renderBody();
                }}
              >
                <input
                  type="radio"
                  name="iter-pause-mode"
                  value="scheduling"
                  .checked=${selectedMode === 'scheduling'}
                  @change=${() => {
                    selectedMode = 'scheduling';
                    renderBody();
                  }}
                />
                <div>
                  <div class="iter-limit-title">${t('board.lifePauseSchedTitle')}</div>
                  <div class="iter-limit-desc">${t('board.lifePauseSchedDesc')}</div>
                </div>
              </label>
            `
          : ui.nothing}
        <label
          class=${`iter-pause-option ${selectedMode === 'immediate' ? 'iter-pause-option--selected' : ''}`}
          @click=${() => {
            selectedMode = 'immediate';
            renderBody();
          }}
        >
          <input
            type="radio"
            name="iter-pause-mode"
            value="immediate"
            .checked=${selectedMode === 'immediate'}
            @change=${() => {
              selectedMode = 'immediate';
              renderBody();
            }}
          />
          <div>
            <div class="iter-limit-title">${t('board.lifePauseImmTitle')}</div>
            <div class="iter-limit-desc">
              ${t('board.lifePauseImmDesc', { active: header.activeCount })}
            </div>
          </div>
        </label>
        ${ui.renderFieldRow({
          label: t('board.lifePauseReasonLabel'),
          control: ui.renderTextInput({
            value: reason,
            placeholder: t('board.lifePauseReasonPlaceholder'),
            onInput: (val) => {
              reason = val;
            },
          }),
        })}
      `,
      bodyHost,
    );
  };

  renderBody();

  const dlg = ui.openDialog({
    title: t('board.lifePauseTitle'),
    body: bodyHost,
    confirmLabel: t('board.lifePauseConfirm'),
    cancelLabel: t('board.actionCancel'),
    onConfirm: async () => {
      dlg.setError(null);
      dlg.setLoading(true);
      try {
        const method =
          selectedMode === 'scheduling'
            ? 'ui.iteration.lifecycle.pause-scheduling'
            : 'ui.iteration.lifecycle.pause-immediate';
        await sdk.call(method, {
          iterationId: header.id,
          reason: reason.trim() || undefined,
        });
        ui.showToast(t('board.lifePausedToast'), { tone: 'ok' });
        onMutated?.();
      } catch (err) {
        dlg.setLoading(false);
        dlg.setError(errorMessage(err));
        return false;
      }
      return true;
    },
  });
}

export async function runResume(
  ctx: PageContext,
  header: IterationSummary,
  onMutated?: () => void,
): Promise<void> {
  const { ui, t, sdk } = ctx;
  try {
    await sdk.call('ui.iteration.lifecycle.resume', { iterationId: header.id });
    ui.showToast(t('board.lifeResumedToast'), { tone: 'ok' });
    onMutated?.();
  } catch (err) {
    ui.showToast(errorMessage(err), { tone: 'err' });
  }
}

export function openTerminateDialog(
  ctx: PageContext,
  header: IterationSummary,
  info: LifecycleContextInfo,
  onMutated?: () => void,
): void {
  const { ui, t, sdk } = ctx;
  const bodyHost = document.createElement('div');
  bodyHost.className = 'iter-life-body';
  let sendingCard = false;

  let dlgRef: ReturnType<typeof ui.openDialog> | null = null;

  const sendCard = async (): Promise<void> => {
    if (sendingCard) return;
    sendingCard = true;
    renderBody();
    try {
      await sdk.call('ui.iteration.lifecycle.confirm.request', {
        iterationId: header.id,
        action: 'terminate',
        topicId: info.mainTopicId || undefined,
      });
      ui.showToast(t('board.pendingConfirmSent'), { tone: 'ok' });
      dlgRef?.close(false);
      onMutated?.();
      if (info.mainTopicId) {
        sdk.openTopic(info.mainTopicId);
      }
    } catch (err) {
      dlgRef?.setError(errorMessage(err));
    } finally {
      sendingCard = false;
      renderBody();
    }
  };

  const renderBody = (): void => {
    ui.render(
      ui.html`
        <p class="iter-detail-text">${t('board.lifeTerminateIntro')}</p>
        <ul class="iter-life-list">
          <li>${t('board.lifeTerminateRemoved', { active: info.activeSessions })}</li>
          <li>${t('board.lifeTerminateKept')}</li>
        </ul>
        ${info.mainTopicId
          ? ui.html`
              <div class="iter-detail-action-row">
                <button
                  type="button"
                  class="fh-btn fh-btn--secondary"
                  ?disabled=${sendingCard}
                  @click=${() => void sendCard()}
                >
                  ${t('board.lifeTerminateSendCard')}
                </button>
              </div>
            `
          : ui.nothing}
      `,
      bodyHost,
    );
  };

  renderBody();

  dlgRef = ui.openDialog({
    title: t('board.lifeTerminateTitle'),
    body: bodyHost,
    confirmLabel: t('board.lifeTerminateConfirm'),
    cancelLabel: t('board.actionCancel'),
    danger: true,
    onConfirm: async () => {
      dlgRef?.setError(null);
      dlgRef?.setLoading(true);
      try {
        const req = (await sdk.call('ui.iteration.lifecycle.confirm.request', {
          iterationId: header.id,
          action: 'terminate',
          skipCard: true,
        })) as { confirmation: { confirmationId: string } };
        await sdk.call('ui.iteration.lifecycle.terminate', {
          iterationId: header.id,
          confirmationId: req.confirmation.confirmationId,
          confirmed: true,
        });
        ui.showToast(t('board.lifeTerminatedToast'), { tone: 'ok' });
        onMutated?.();
      } catch (err) {
        dlgRef?.setLoading(false);
        dlgRef?.setError(errorMessage(err));
        return false;
      }
      return true;
    },
  });
}

export function openDeleteDialog(
  ctx: PageContext,
  header: IterationSummary,
  info: LifecycleContextInfo,
  onMutated?: () => void,
): void {
  const { ui, t, sdk } = ctx;
  const bodyHost = document.createElement('div');
  bodyHost.className = 'iter-life-body';
  let sendingCard = false;
  let dlgRef: ReturnType<typeof ui.openDialog> | null = null;

  const sendCard = async (): Promise<void> => {
    if (sendingCard) return;
    sendingCard = true;
    renderBody();
    try {
      await sdk.call('ui.iteration.lifecycle.confirm.request', {
        iterationId: header.id,
        action: 'delete',
        topicId: info.mainTopicId || undefined,
      });
      ui.showToast(t('board.pendingConfirmSent'), { tone: 'ok' });
      dlgRef?.close(false);
      onMutated?.();
      if (info.mainTopicId) {
        sdk.openTopic(info.mainTopicId);
      }
    } catch (err) {
      dlgRef?.setError(errorMessage(err));
    } finally {
      sendingCard = false;
      renderBody();
    }
  };

  const renderBody = (): void => {
    ui.render(
      ui.html`
        <p class="iter-detail-text">${t('board.lifeDeleteIntro')}</p>
        <ul class="iter-life-list">
          <li>${t('board.lifeDeleteRemoved')}</li>
          <li>${t('board.lifeDeleteKept')}</li>
        </ul>
        ${info.mainTopicId
          ? ui.html`
              <div class="iter-detail-action-row">
                <button
                  type="button"
                  class="fh-btn fh-btn--secondary"
                  ?disabled=${sendingCard}
                  @click=${() => void sendCard()}
                >
                  ${t('board.lifeDeleteSendCard')}
                </button>
              </div>
            `
          : ui.nothing}
      `,
      bodyHost,
    );
  };

  renderBody();

  dlgRef = ui.openDialog({
    title: t('board.lifeDeleteTitle'),
    body: bodyHost,
    confirmLabel: t('board.lifeDeleteConfirm'),
    cancelLabel: t('board.actionCancel'),
    danger: true,
    onConfirm: async () => {
      dlgRef?.setError(null);
      dlgRef?.setLoading(true);
      try {
        const req = (await sdk.call('ui.iteration.lifecycle.confirm.request', {
          iterationId: header.id,
          action: 'delete',
          skipCard: true,
        })) as { confirmation: { confirmationId: string } };
        await sdk.call('ui.iteration.lifecycle.delete', {
          iterationId: header.id,
          confirmationId: req.confirmation.confirmationId,
          confirmed: true,
        });
        ui.showToast(t('board.lifeDeletedToast'), { tone: 'ok' });
        onMutated?.();
        ctx.navigate({ page: 'list' });
      } catch (err) {
        dlgRef?.setLoading(false);
        dlgRef?.setError(errorMessage(err));
        return false;
      }
      return true;
    },
  });
}

let lifecycleRegistered = false;
const latestMainTopicByIteration = new Map<string, string>();

export function rememberIterationMainTopic(iterationId: string, topicId: string | undefined): void {
  if (topicId) {
    latestMainTopicByIteration.set(iterationId, topicId);
  }
}

export function registerLifecycleDetailActions(): void {
  if (lifecycleRegistered) return;
  lifecycleRegistered = true;

  registerDetailAction({
    id: 'lifecycle-pause',
    order: 10,
    build(ctx, header): UiActionItem | null {
      if (header.status !== 'running' && header.status !== 'paused_scheduling') {
        return null;
      }
      return {
        id: 'lifecycle-pause',
        label: ctx.t('board.lifePauseBtn'),
        variant: 'secondary',
        onClick: () => openPauseDialog(ctx, header),
      };
    },
  });

  registerDetailAction({
    id: 'lifecycle-resume',
    order: 15,
    build(ctx, header): UiActionItem | null {
      if (header.status !== 'paused_scheduling' && header.status !== 'paused_immediate') {
        return null;
      }
      return {
        id: 'lifecycle-resume',
        label: ctx.t('board.lifeResumeBtn'),
        variant: 'primary',
        onClick: () => void runResume(ctx, header),
      };
    },
  });

  registerDetailAction({
    id: 'lifecycle-terminate',
    order: 20,
    build(ctx, header): UiActionItem | null {
      if (header.status === 'terminated') {
        return null;
      }
      return {
        id: 'lifecycle-terminate',
        label: ctx.t('board.lifeTerminateBtn'),
        variant: 'danger',
        onClick: () =>
          openTerminateDialog(ctx, header, {
            activeSessions: header.activeCount,
            mainTopicId: latestMainTopicByIteration.get(header.id),
          }),
      };
    },
  });

  registerDetailAction({
    id: 'lifecycle-delete',
    order: 30,
    build(ctx, header): UiActionItem | null {
      return {
        id: 'lifecycle-delete',
        label: ctx.t('board.lifeDeleteBtn'),
        variant: 'ghost',
        onClick: () =>
          openDeleteDialog(ctx, header, {
            activeSessions: header.activeCount,
            mainTopicId: latestMainTopicByIteration.get(header.id),
          }),
      };
    },
  });
}
