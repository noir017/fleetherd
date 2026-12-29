import {
  buildD2aPayloadFragment,
  defaultD2aExtras,
  detectBrowserTimezone,
  epochMsToDeadlineLocal,
  renderD2aComposableGroups,
  renderD2aTemplatePanels,
  renderD2aWorkspaceSection,
  type D2aExtrasState,
  type SchedulePreviewItem,
  type SourcesDraft,
  type StopDraft,
  type TimeWindowDraft,
} from '../core/d2a-create-helpers.js';
import { registerTab } from '../core/registry.js';
import { isZhLocale, withLocale } from '../core/i18n.js';
import {
  acceptanceLabelKey,
  normalizeAcceptanceMode,
  OPTION_VALUES,
  planReviewLabelKey,
  verificationLabelKey,
} from '../core/options.js';
import type { TabContext, TabHandle } from '../core/types.js';

interface RoleCandidate {
  readonly agentId: string;
}

interface SettingsGetResponse {
  readonly iterationId: string;
  readonly template: string;
  readonly title: string;
  readonly direction: string;
  readonly host: string;
  readonly directory: string;
  readonly workspaceMode: string;
  readonly workspaceAllowParallel: boolean;
  readonly workspaceAckConflictRisk: boolean;
  readonly targetBranch: string;
  readonly maxConcurrency: number;
  readonly verificationMode: string;
  readonly acceptanceMode: string;
  readonly planReviewMode: string;
  readonly commands?: {
    readonly prepare?: readonly string[];
    readonly check?: readonly string[];
    readonly post?: readonly string[];
  };
  readonly sessionCollapseEnabled?: boolean;
  readonly sessionCollapseDelaySeconds?: number;
  readonly roles: {
    readonly worker: readonly RoleCandidate[];
    readonly reviewer: readonly RoleCandidate[];
    readonly manager: readonly RoleCandidate[];
  };
  readonly sources: SourcesDraft;
  readonly stop: StopDraft;
  readonly timezone: string;
  readonly windows?: readonly TimeWindowDraft[];
  readonly deadlineAt?: number;
  readonly maxTasks: number;
  readonly managerDailyTokenLimit: number;
  readonly workerDailyTokenLimit: number;
  readonly reviewerDailyTokenLimit: number;
  readonly scheduleRules: readonly {
    readonly id: string;
    readonly mode: 'enqueue_task' | 'wake_iteration';
    readonly cron?: string;
    readonly at?: string;
    readonly tz?: string;
    readonly overlapPolicy?: 'skip' | 'coalesce';
    readonly taskTitle?: string;
    readonly taskDescription?: string;
  }[];
  readonly agents: readonly { readonly agentId: string }[];
  readonly revision: number;
  readonly latestSeq: number;
}

interface SettingsPreviewResponse {
  readonly valid: boolean;
  readonly issues: readonly { readonly field: string; readonly code: string; readonly message: string; readonly messageZh: string }[];
  readonly baselineImpact?: {
    readonly needsReauth: boolean;
    readonly changedFields: readonly string[];
  };
}

function fieldLabelKey(f: string): string {
  switch (f) {
    case 'agents':
      return 'd2a.fieldAgents';
    case 'directory':
      return 'd2a.fieldDirectory';
    case 'targetBranch':
      return 'd2a.fieldTargetBranch';
    case 'commands':
      return 'd2a.fieldCommands';
    case 'host':
      return 'd2a.fieldHost';
    default:
      return f;
  }
}

registerTab({
  id: 'settings',
  labelKey: 'd2a.tabSettings',
  icon: 'settings',
  order: 50,
  mount(ctx: TabContext): TabHandle {
    let currentCtx = ctx;
    let loading = true;
    let saving = false;
    let errMsg: string | null = null;
    let disposed = false;
    let editSeq = 0;
    const markEdited = (): void => {
      editSeq += 1;
    };

    let template = 'checklist';
    let title = '';
    let direction = '';
    let host = 'local';
    let directory = '';
    let workspaceMode = 'worktree';
    let targetBranch = 'main';
    let maxConcurrency = 2;
    let verificationMode = 'all';
    let acceptanceMode = 'on_demand';
    let planReviewMode = 'first_review';
    let prepareCommandsText = '';
    let checkCommandsText = '';
    let postCommandsText = '';
    let sessionCollapseEnabled = true;
    let sessionCollapseDelaySeconds = 300;
    let workerDailyTokenLimit = 0;
    let managerDailyTokenLimit = 0;
    let roles: { worker: RoleCandidate[]; reviewer: RoleCandidate[]; manager: RoleCandidate[] } = {
      worker: [],
      reviewer: [],
      manager: [],
    };
    let availableAgents: readonly { readonly agentId: string }[] = [];
    let extras: D2aExtrasState = defaultD2aExtras();
    let preview: SettingsPreviewResponse | null = null;
    const schedulePreviews: Record<number, SchedulePreviewItem | 'loading'> = {};
    let previewTimer: ReturnType<typeof setTimeout> | null = null;

    const root = document.createElement('div');
    root.className = 'd2a-settings-stack';
    root.addEventListener('input', markEdited);
    root.addEventListener('change', markEdited);
    ctx.container.replaceChildren(root);

    const splitCmdLines = (raw: string): string[] =>
      raw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

    const buildPayload = () => ({
      iterationId: currentCtx.iterationId,
      template,
      title,
      direction,
      host,
      directory,
      workspaceMode,
      targetBranch,
      maxConcurrency,
      verificationMode,
      acceptanceMode,
      planReviewMode,
      commands: {
        prepare: splitCmdLines(prepareCommandsText),
        check: splitCmdLines(checkCommandsText),
        post: splitCmdLines(postCommandsText),
      },
      sessionCollapseEnabled,
      sessionCollapseDelaySeconds,
      roles,
      workerDailyTokenLimit,
      managerDailyTokenLimit,
      ...buildD2aPayloadFragment(extras),
    });

    const runPreview = async (): Promise<void> => {
      try {
        const res = (await currentCtx.sdk.call('ui.d2a.settings.preview', buildPayload())) as SettingsPreviewResponse;
        if (disposed) return;
        preview = res;
        renderView();
      } catch {
        // Keep last preview on transient error.
      }
    };

    const schedulePreview = (immediate = false): void => {
      markEdited();
      if (previewTimer) clearTimeout(previewTimer);
      if (immediate) {
        void runPreview();
      } else {
        previewTimer = setTimeout(() => void runPreview(), 250);
      }
    };

    const previewScheduleRule = async (idx: number): Promise<void> => {
      const rule = extras.scheduleRules[idx];
      if (!rule) return;
      schedulePreviews[idx] = 'loading';
      renderView();
      try {
        const res = (await currentCtx.sdk.call('ui.d2a.schedule.preview', {
          cron: rule.exprKind === 'cron' ? rule.cron : '',
          at: rule.exprKind === 'at' ? rule.at : '',
          tz: rule.tz || extras.timezone || 'UTC',
          count: 5,
        })) as SchedulePreviewItem;
        if (disposed) return;
        schedulePreviews[idx] = res;
        renderView();
      } catch {
        delete schedulePreviews[idx];
        renderView();
      }
    };

    const handleSave = async (): Promise<void> => {
      if (saving) return;
      saving = true;
      errMsg = null;
      const seqAtSave = editSeq;
      renderView();
      try {
        const res = (await currentCtx.sdk.call('ui.d2a.settings.save', buildPayload())) as {
          readonly saved: boolean;
          readonly reauthorized: boolean;
          readonly startedOver?: readonly string[];
          readonly warnings?: readonly string[];
          readonly revision: number;
          readonly latestSeq: number;
        };
        if (disposed) return;
        currentCtx.recordCursor(res.revision, res.latestSeq);
        if (res.startedOver && res.startedOver.length > 0) {
          currentCtx.ui.showToast(currentCtx.t('d2a.settingsMoved', { tasks: res.startedOver.join(', ') }), { tone: 'warn' });
        } else if (res.warnings && res.warnings.length > 0) {
          currentCtx.ui.showToast(res.warnings.join('; '), { tone: 'warn' });
        } else {
          currentCtx.ui.showToast(
            res.reauthorized ? currentCtx.t('d2a.settingsReauthorized') : currentCtx.t('d2a.settingsSaved'),
            { tone: 'ok' },
          );
        }
        if (editSeq === seqAtSave) {
          await load();
        } else {
          void runPreview();
        }
      } catch (err) {
        if (disposed) return;
        errMsg = err instanceof Error ? err.message : String(err);
      } finally {
        saving = false;
        renderView();
      }
    };

    const renderRoleList = (roleKey: 'worker' | 'reviewer' | 'manager', labelKey: string) => {
      const { ui, t } = currentCtx;
      const { html } = ui;
      const list = roles[roleKey];
      const selectedIds = new Set(list.map((c) => c.agentId));
      const addable = availableAgents.filter((a) => !selectedIds.has(a.agentId));
      return html`
        <div class="d2a-group-box">
          <h3 class="d2a-group-title">${t(labelKey)}</h3>
          <div class="d2a-preview-runs">
            ${list.map(
              (c, idx) => html`
                <span class="d2a-run-chip">
                  ${c.agentId}
                  <button
                    type="button"
                    class="fh-btn fh-btn--ghost"
                    @click=${() => {
                      roles[roleKey] = list.filter((_, i) => i !== idx);
                      renderView();
                      schedulePreview(true);
                    }}
                  >
                    ×
                  </button>
                </span>
              `,
            )}
          </div>
          ${addable.length > 0
            ? html`
                <select
                  class="iter-select"
                  @change=${(e: Event) => {
                    const sel = e.target as HTMLSelectElement;
                    const v = sel.value;
                    if (!v) return;
                    roles[roleKey] = [...list, { agentId: v }];
                    sel.value = '';
                    renderView();
                    schedulePreview(true);
                  }}
                >
                  <option value="">+ ${t(labelKey)}</option>
                  ${addable.map((a) => html`<option value=${a.agentId}>${a.agentId}</option>`)}
                </select>
              `
            : ''}
        </div>
      `;
    };

    const renderView = (): void => {
      if (disposed) return;
      const { ui, t, locale } = currentCtx;
      const { html, render, renderNotice } = ui;
      const isZh = isZhLocale(locale);

      if (loading) {
        render(html`<p class="d2a-note">${t('shell.loading')}</p>`, root);
        return;
      }

      const needsReauth = Boolean(preview?.baselineImpact?.needsReauth);
      const changedLabels = (preview?.baselineImpact?.changedFields ?? []).map((f) => t(fieldLabelKey(f)));

      render(
        html`
          <div>
            <h2 class="iter-create-section-title">${t('d2a.settingsTitle')}</h2>
            <p class="d2a-note">${t('d2a.settingsSubtitle')}</p>
          </div>

          ${errMsg ? renderNotice({ tone: 'err', message: errMsg }) : ''}
          ${preview && !preview.valid && preview.issues.length > 0
            ? renderNotice({
                tone: 'err',
                message: (isZh ? preview.issues[0]?.messageZh : preview.issues[0]?.message) || preview.issues[0]?.message || '',
              })
            : ''}

          <section class="fh-card iter-create-section">
            <div class="iter-form-grid">
              <label class="iter-field">
                <span class="iter-field-label">${t('create.fieldTitle')}</span>
                <input
                  class="iter-input"
                  type="text"
                  .value=${title}
                  @input=${(e: Event) => {
                    title = (e.target as HTMLInputElement).value;
                    schedulePreview(false);
                  }}
                />
              </label>
              <label class="iter-field">
                <span class="iter-field-label">${t('create.fieldDirectory')}</span>
                <input
                  class="iter-input"
                  type="text"
                  .value=${directory}
                  @input=${(e: Event) => {
                    directory = (e.target as HTMLInputElement).value;
                    schedulePreview(false);
                  }}
                />
              </label>
              <label class="iter-field">
                <span class="iter-field-label">${t('create.fieldConcurrency')}</span>
                <input
                  class="iter-input"
                  type="number"
                  min="1"
                  max="32"
                  .value=${String(maxConcurrency)}
                  @input=${(e: Event) => {
                    const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                    maxConcurrency = Number.isFinite(n) && n > 0 ? n : 1;
                    schedulePreview(false);
                  }}
                />
              </label>
              <label class="iter-field">
                <span class="iter-field-label">${t('create.fieldVerification')}</span>
                <select
                  class="iter-select"
                  name="verificationMode"
                  data-testid="settings-verification-mode"
                  .value=${verificationMode}
                  @change=${(e: Event) => {
                    verificationMode = (e.target as HTMLSelectElement).value;
                    schedulePreview(true);
                  }}
                >
                  ${OPTION_VALUES.verificationMode.map(
                    (v) => html`<option value=${v}>${t(verificationLabelKey(v))}</option>`,
                  )}
                </select>
              </label>
              <label class="iter-field">
                <span class="iter-field-label">${t('create.fieldAcceptance')}</span>
                <select
                  class="iter-select"
                  name="acceptanceMode"
                  data-testid="settings-acceptance-mode"
                  .value=${acceptanceMode}
                  @change=${(e: Event) => {
                    acceptanceMode = (e.target as HTMLSelectElement).value;
                    schedulePreview(true);
                  }}
                >
                  ${OPTION_VALUES.acceptanceMode.map(
                    (v) => html`<option value=${v}>${t(acceptanceLabelKey(v))}</option>`,
                  )}
                </select>
              </label>
              <label class="iter-field">
                <span class="iter-field-label">${t('create.fieldPlanReview')}</span>
                <select
                  class="iter-select"
                  .value=${planReviewMode}
                  @change=${(e: Event) => {
                    planReviewMode = (e.target as HTMLSelectElement).value;
                    schedulePreview(true);
                  }}
                >
                  ${OPTION_VALUES.planReviewMode.map(
                    (v) => html`<option value=${v}>${t(planReviewLabelKey(v))}</option>`,
                  )}
                </select>
              </label>
              <label class="iter-field">
                <span class="iter-field-label">${t('create.fieldSessionCollapseDelay')}</span>
                <div style="display:flex;align-items:center;gap:8px;">
                  <input
                    type="checkbox"
                    .checked=${sessionCollapseEnabled}
                    @change=${(e: Event) => {
                      sessionCollapseEnabled = (e.target as HTMLInputElement).checked;
                      renderView();
                    }}
                  />
                  <input
                    class="iter-input"
                    type="number"
                    min="0"
                    max="86400"
                    ?disabled=${!sessionCollapseEnabled}
                    .value=${String(sessionCollapseDelaySeconds)}
                    @input=${(e: Event) => {
                      const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                      sessionCollapseDelaySeconds = Number.isFinite(n) && n >= 0 ? n : 0;
                    }}
                  />
                </div>
              </label>
            </div>
          </section>

          ${renderD2aWorkspaceSection({
            ui,
            t,
            workspaceMode,
            targetBranch,
            extras,
            onChangeMode: (m) => {
              workspaceMode = m;
              if (m === 'shared' && !extras.workspaceAllowParallel) maxConcurrency = 1;
              renderView();
              schedulePreview(true);
            },
            onChangeBranch: (b) => {
              targetBranch = b;
              schedulePreview(false);
            },
            onMutate: (imm) => {
              renderView();
              schedulePreview(Boolean(imm));
            },
          })}

          ${renderD2aTemplatePanels({
            ui,
            t,
            locale,
            direction,
            extras,
            schedulePreviews,
            onDirectionChange: (v) => {
              direction = v;
              schedulePreview(false);
            },
            cb: {
              onMutate: (imm) => {
                renderView();
                schedulePreview(Boolean(imm));
              },
              onPreviewSchedule: (idx) => {
                void previewScheduleRule(idx);
              },
            },
          })}

          ${renderD2aComposableGroups({
            ui,
            t,
            extras,
            workerDailyTokenLimit,
            managerDailyTokenLimit,
            onWorkerLimitChange: (v) => {
              workerDailyTokenLimit = v;
              schedulePreview(false);
            },
            onManagerLimitChange: (v) => {
              managerDailyTokenLimit = v;
              schedulePreview(false);
            },
            onMutate: (imm) => {
              renderView();
              schedulePreview(Boolean(imm));
            },
          })}

          <section class="fh-card iter-create-section">
            <h3 class="iter-create-section-title">${t('d2a.settingsCommandsTitle')}</h3>
            <p class="d2a-field-hint">${t('d2a.settingsCommandsReauthNote')}</p>
            <div class="iter-field-grid">
              <label class="iter-field iter-field--full">
                <span class="iter-field-label">${t('create.fieldPrepareCmds')}</span>
                <textarea
                  class="iter-textarea iter-textarea--compact"
                  name="prepareCommands"
                  data-testid="settings-prepare-commands"
                  placeholder=${t('create.placeholderCmds')}
                  .value=${prepareCommandsText}
                  @input=${(e: Event) => {
                    prepareCommandsText = (e.target as HTMLTextAreaElement).value;
                    schedulePreview(false);
                  }}
                ></textarea>
              </label>
              <label class="iter-field iter-field--full">
                <span class="iter-field-label">${t('create.fieldCheckCmds')}</span>
                <textarea
                  class="iter-textarea iter-textarea--compact"
                  name="checkCommands"
                  data-testid="settings-check-commands"
                  placeholder=${t('create.placeholderCmds')}
                  .value=${checkCommandsText}
                  @input=${(e: Event) => {
                    checkCommandsText = (e.target as HTMLTextAreaElement).value;
                    schedulePreview(false);
                  }}
                ></textarea>
              </label>
              <label class="iter-field iter-field--full">
                <span class="iter-field-label">${t('create.fieldPostCmds')}</span>
                <textarea
                  class="iter-textarea iter-textarea--compact"
                  name="postCommands"
                  data-testid="settings-post-commands"
                  placeholder=${t('create.placeholderCmds')}
                  .value=${postCommandsText}
                  @input=${(e: Event) => {
                    postCommandsText = (e.target as HTMLTextAreaElement).value;
                    schedulePreview(false);
                  }}
                ></textarea>
              </label>
            </div>
          </section>

          <section class="fh-card iter-create-section">
            <h3 class="iter-create-section-title">${t('create.sectionRoles')}</h3>
            <div class="d2a-composable-grid">
              ${renderRoleList('worker', 'create.roleWorker')}
              ${renderRoleList('reviewer', 'create.roleReviewer')}
              ${renderRoleList('manager', 'create.roleManager')}
            </div>
          </section>

          <section class="fh-card iter-create-section">
            <h3 class="d2a-group-title">${t('d2a.settingsReauthGuideTitle')}</h3>
            <p class="d2a-note">${t('d2a.settingsReauthYes')}</p>
            <p class="d2a-note">${t('d2a.settingsReauthNo')}</p>
            ${needsReauth
              ? renderNotice({
                  tone: 'warn',
                  message:
                    t('d2a.settingsReauthNotice', { fields: changedLabels.join(', ') }) +
                    (preview?.baselineImpact?.changedFields.includes('directory') ? t('d2a.settingsMoveNotice') : ''),
                })
              : renderNotice({
                  tone: 'info',
                  message: t('d2a.settingsNoReauthNotice'),
                })}
            <div class="d2a-settings-footer">
              <span></span>
              <button
                type="button"
                class="fh-btn fh-btn--primary"
                data-action="save-settings"
                ?disabled=${saving || (preview !== null && !preview.valid)}
                @click=${() => void handleSave()}
              >
                ${saving
                  ? t('d2a.settingsSaving')
                  : needsReauth
                    ? t('d2a.settingsSaveReauthBtn')
                    : t('d2a.settingsSaveBtn')}
              </button>
            </div>
          </section>
        `,
        root,
      );
    };

    const load = async (): Promise<void> => {
      loading = true;
      errMsg = null;
      const seqAtLoad = editSeq;
      renderView();
      try {
        const res = (await currentCtx.sdk.call('ui.d2a.settings.get', {
          iterationId: currentCtx.iterationId,
        })) as SettingsGetResponse;
        if (disposed) return;
        if (editSeq !== seqAtLoad) {
          loading = false;
          renderView();
          return;
        }
        template = res.template || 'checklist';
        title = res.title;
        direction = res.direction;
        host = res.host || 'local';
        directory = res.directory;
        workspaceMode = res.workspaceMode || 'worktree';
        targetBranch = res.targetBranch || 'main';
        maxConcurrency = res.maxConcurrency || 2;
        verificationMode = res.verificationMode || 'all';
        acceptanceMode = normalizeAcceptanceMode(res.acceptanceMode);
        planReviewMode = res.planReviewMode || 'first_review';
        const cmds = res.commands;
        prepareCommandsText = (cmds?.prepare ?? []).join('\n');
        checkCommandsText = (cmds?.check ?? []).join('\n');
        postCommandsText = (cmds?.post ?? []).join('\n');
        sessionCollapseEnabled = res.sessionCollapseEnabled ?? true;
        sessionCollapseDelaySeconds = typeof res.sessionCollapseDelaySeconds === 'number' ? res.sessionCollapseDelaySeconds : 300;
        workerDailyTokenLimit = res.workerDailyTokenLimit || 0;
        managerDailyTokenLimit = res.managerDailyTokenLimit || 0;
        roles = {
          worker: [...res.roles.worker],
          reviewer: [...res.roles.reviewer],
          manager: [...res.roles.manager],
        };
        availableAgents = res.agents ?? [];
        const activeTz = res.timezone || detectBrowserTimezone();
        extras = {
          sources: { ...res.sources },
          stop: { ...res.stop },
          timezone: activeTz,
          windows: (res.windows ?? []).map((w) => ({
            daysOfWeek: [...(w.daysOfWeek ?? [])],
            start: w.start || '09:00',
            end: w.end || '18:00',
          })),
          deadlineLocal: res.deadlineAt ? epochMsToDeadlineLocal(res.deadlineAt, activeTz) : '',
          maxTasks: res.maxTasks || 0,
          reviewerDailyTokenLimit: res.reviewerDailyTokenLimit || 0,
          workspaceAllowParallel: Boolean(res.workspaceAllowParallel),
          workspaceAckConflictRisk: Boolean(res.workspaceAckConflictRisk),
          scheduleRules: (res.scheduleRules ?? []).map((r) => ({
            id: r.id,
            mode: r.mode || 'enqueue_task',
            exprKind: r.at ? 'at' : 'cron',
            cron: r.cron || '',
            at: r.at || '',
            tz: r.tz || activeTz,
            overlapPolicy: r.overlapPolicy || 'skip',
            taskTitle: r.taskTitle || '',
            taskDescription: r.taskDescription || '',
          })),
          exploreAllowedText: (res.sources?.exploreAllowedScopes ?? []).join('\n'),
          exploreForbiddenText: (res.sources?.exploreForbiddenScopes ?? []).join('\n'),
        };
        currentCtx.recordCursor(res.revision, res.latestSeq);
        loading = false;
        renderView();
        void runPreview();
      } catch (err) {
        if (disposed) return;
        loading = false;
        errMsg = err instanceof Error ? err.message : String(err);
        renderView();
      }
    };

    void load();

    return {
      update(nextCtx) {
        currentCtx = nextCtx;
      },
      onLocaleChange(nextLocale) {
        currentCtx = withLocale(currentCtx, nextLocale);
        renderView();
      },
      dispose() {
        disposed = true;
        if (previewTimer) clearTimeout(previewTimer);
        root.removeEventListener('input', markEdited);
        root.removeEventListener('change', markEdited);
      },
    };
  },
});
