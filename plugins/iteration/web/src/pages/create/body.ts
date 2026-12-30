import { isZhLocale, withLocale } from '../../core/i18n.js';
import {
  acceptanceLabelKey,
  normalizeAcceptanceMode,
  OPTION_VALUES,
  planReviewLabelKey,
  verificationLabelKey,
  workspaceModeLabelKey,
} from '../../core/options.js';
import type { PageContext, PageHandle } from '../../core/types.js';
import {
  applyTemplateDefaultsToExtras,
  buildD2aPayloadFragment,
  defaultD2aExtras,
  describeTemplateSwitchChanges,
  renderD2aComposableGroups,
  renderD2aTemplatePanels,
  renderD2aWorkspaceSection,
  type D2aExtrasState,
  type D2aTemplateMeta,
  type SchedulePreviewItem,
} from '../../core/d2a-create-helpers.js';

import {
  addRoleCandidate, buildDraftPayload, clearDraft, defaultDraft, isDraftNonEmpty, loadDraft, moveRoleCandidate,
  removeRoleCandidate, resolveAgentHost, resolveDraftHost, saveDraft, splitCommandLines,
  type CreateDraft, type CreateMetaAgent, type CreateMetaResponse, type CreatePreviewResponse, type CreateStartResponse,
  type ParseChecklistResponse, type ResolvedHostState, type RoleKey, type ValidationIssueItem, type PreviewSummary, type CreateTemplateOption,
} from '../../core/create-draft.js';
import '../../i18n/lazy/create.js';
import '../../i18n/lazy/d2a.js';

function describeHost(state: ResolvedHostState, t: PageContext['t']) {
  switch (state.kind) {
    case 'none':
      return {
        value: t('create.hostPending'), badge: null,
        hint: t('create.hostAutoHint'), summary: t('create.summaryHostPending'),
      };
    case 'missing':
      return {
        value: t('create.hostUnknownValue'),
        badge: { label: t('create.hostUnknownBadge'), tone: 'warn' as const },
        hint: t('create.hostUnknownHint', { agents: state.missingAgents.join(', ') }),
        summary: t('create.hostUnknownValue'),
      };
    case 'conflict': {
      const hosts = state.hosts.join(', ');
      return {
        value: state.hosts.join(' / '),
        badge: { label: t('create.hostConflictBadge'), tone: 'err' as const },
        hint: t('create.hostConflictHint', { hosts }),
        summary: t('create.summaryHostConflict', { hosts }),
      };
    }
    case 'resolved': {
      const label = t(state.isRemote ? 'create.hostRemoteBadge' : 'create.hostLocalBadge');
      return {
        value: state.host,
        badge: { label, tone: state.isRemote ? 'accent' as const : 'neutral' as const },
        hint: t('create.hostAutoHint'),
        summary: `${state.host} (${label})`,
      };
    }
  }
  const _exhaustive: never = state;
  return _exhaustive;
}

function templateCopyKeys(id: string): { name: string; desc: string } {
  switch (id) {
    case 'goal':
      return { name: 'create.tplGoalName', desc: 'create.tplGoalDesc' };
    case 'daemon':
    case 'resident':
      return { name: 'create.tplResidentName', desc: 'create.tplResidentDesc' };
    case 'explore':
      return { name: 'create.tplExploreName', desc: 'create.tplExploreDesc' };
    case 'checklist':
    default:
      return { name: 'create.tplChecklistName', desc: 'create.tplChecklistDesc' };
  }
}

function roleLabelKey(role: string): string {
  switch (role) {
    case 'worker':
      return 'create.roleWorker';
    case 'reviewer':
      return 'create.roleReviewer';
    case 'manager':
      return 'create.roleManager';
    default:
      return role;
  }
}


export async function mount(ctx: PageContext): Promise<PageHandle> {
  let currentCtx = ctx;
  let disposed = false;
  const root = document.createElement('div');
  root.className = 'iter-page';
  ctx.container.replaceChildren(root);

  const loaded = loadDraft();
  let draft: CreateDraft = loaded.draft;
  let restoredBanner = loaded.restored;

  let meta: CreateMetaResponse = {
    agents: [],
    agentsAvailable: false,
    templates: [
      { id: 'checklist', enabled: true, comingSoon: false, requiresManager: false },
      { id: 'goal', enabled: true, comingSoon: false, requiresManager: true },
      { id: 'daemon', enabled: true, comingSoon: false, requiresManager: false },
      { id: 'explore', enabled: true, comingSoon: false, requiresManager: true },
    ],
    revision: 0,
    latestSeq: 0,
  };

  let extras: D2aExtrasState = defaultD2aExtras();
  let pendingSwitchTpl: CreateTemplateOption | null = null;
  let pendingSwitchChanges: string[] = [];
  const schedulePreviews: Record<number, SchedulePreviewItem | 'loading'> = {};
  let metaLoaded = false;

  const buildFullPayload = () => ({
    ...buildDraftPayload(draft, meta.agents),
    ...buildD2aPayloadFragment(extras),
  });

  const previewScheduleRule = async (idx: number) => {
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

  let preview: CreatePreviewResponse | null = null;
  let manualAgentInput: Record<RoleKey, string> = { worker: '', reviewer: '', manager: '' };
  let submitting = false;
  let submitError = '';
  let previewSeq = 0;
  let previewTimer: ReturnType<typeof setTimeout> | null = null;

  const persistAndSchedulePreview = (immediate = false) => {
    draft.host = resolveDraftHost(draft, meta.agents).host;
    saveDraft(draft);
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    const saveRemoteDraft = () => {
      if (disposed) return;
      if (isDraftNonEmpty(draft)) {
        void currentCtx.sdk.call('ui.create.draft.save', draft).catch(() => {});
      } else {
        void currentCtx.sdk.call('ui.create.draft.clear').catch(() => {});
      }
    };
    if (immediate) {
      saveRemoteDraft();
      void runPreview();
    } else {
      previewTimer = setTimeout(() => {
        previewTimer = null;
        saveRemoteDraft();
        void runPreview();
      }, 180);
    }
  };

  const runPreview = async () => {
    if (!metaLoaded) return;
    const seq = ++previewSeq;
    try {
      const res = (await currentCtx.sdk.call('ui.create.preview', buildFullPayload())) as CreatePreviewResponse;
      if (disposed || seq !== previewSeq) return;
      preview = res;
      renderView();
    } catch {
      // Keep last preview if transient call fails.
    }
  };

  const loadMeta = async () => {
    try {
      const res = (await currentCtx.sdk.call('ui.create.meta')) as CreateMetaResponse;
      if (disposed) return;
      meta = res;
      metaLoaded = true;
      if (!restoredBanner && !isDraftNonEmpty(draft) && res.draft && typeof res.draft === 'object') {
        const merged: CreateDraft = {
          ...defaultDraft(),
          ...res.draft,
          acceptanceMode: normalizeAcceptanceMode(res.draft.acceptanceMode),
          roles: {
            worker: Array.isArray(res.draft.roles?.worker) ? res.draft.roles.worker : [],
            reviewer: Array.isArray(res.draft.roles?.reviewer) ? res.draft.roles.reviewer : [],
            manager: Array.isArray(res.draft.roles?.manager) ? res.draft.roles.manager : [],
          },
        };
        if (isDraftNonEmpty(merged)) {
          draft = merged;
          restoredBanner = true;
          saveDraft(draft);
        }
      }
      const { host } = resolveDraftHost(draft, meta.agents);
      currentCtx.recordCursor(res.revision, res.latestSeq);
      renderView();
      if (draft.host !== host && isDraftNonEmpty(draft)) {
        persistAndSchedulePreview(true);
        return;
      }
    } catch {
      metaLoaded = true;
      // Fall back to default template list and manual agent input.
    }
    if (!disposed) {
      void runPreview();
    }
  };

  const mayStart = (state: ResolvedHostState) =>
    !submitting && metaLoaded && preview?.valid && state.kind === 'resolved' && preview.summary.host === state.host;

  const handleStart = async () => {
    if (!mayStart(resolveDraftHost(draft, meta.agents))) return;
    submitError = '';
    submitting = true;
    renderView();
    try {
      const res = (await currentCtx.sdk.call('ui.create.start', buildFullPayload())) as CreateStartResponse;
      if (disposed) return;
      clearDraft();
      currentCtx.recordCursor(res.revision, res.latestSeq);
      currentCtx.ui.showToast(currentCtx.t('create.startSuccessToast'), { tone: 'ok' });
      currentCtx.navigate({ page: 'detail', iterationId: res.iterationId });
    } catch (err) {
      if (disposed) return;
      submitError = err instanceof Error ? err.message : String(err);
      submitting = false;
      renderView();
    }
  };

  const resetForm = () => {
    clearDraft();
    void currentCtx.sdk.call('ui.create.draft.clear').catch(() => {});
    draft = defaultDraft();
    const firstTpl = meta.templates.find((x) => x.id === draft.template);
    extras = defaultD2aExtras(firstTpl);
    pendingSwitchTpl = null;
    pendingSwitchChanges = [];
    restoredBanner = false;
    submitError = '';
    manualAgentInput = { worker: '', reviewer: '', manager: '' };
    renderView();
    void runPreview();
  };

  const renderRoleBox = (role: RoleKey, titleKey: string, required: boolean, hintText?: string) => {
    const { html, renderTag } = currentCtx.ui;
    const t = currentCtx.t;
    const selected = draft.roles[role];
    const availableOptions = meta.agents.filter((a) => !selected.some((s) => s.agentId === a.agentId));

    return html`
      <div class="iter-box" data-role=${role}>
        <div class="iter-row">
          <span class="iter-strong">${t(titleKey)}</span>
          ${renderTag({
            label: required ? t('create.roleRequired') : t('create.roleOptional'),
            tone: required ? 'accent' : 'neutral',
          })}
        </div>
        ${hintText ? html`<p class="iter-dim">${hintText}</p>` : ''}
        ${meta.agents.length > 0
          ? html`
              <div class="iter-row">
                <select
                  class="fh-select"
                  aria-label=${t(titleKey)}
                  .value=${''}
                  @change=${(e: Event) => {
                    const sel = e.target as HTMLSelectElement;
                    const picked = sel.value;
                    if (!picked) return;
                    draft.roles[role] = addRoleCandidate(draft.roles[role], picked);
                    sel.value = '';
                    renderView();
                    persistAndSchedulePreview(true);
                  }}
                >
                  <option value="">${t('create.selectAgentPlaceholder')}</option>
                  ${availableOptions.map(
                    (ag) => {
                      const agHost = resolveAgentHost(ag.agentId, meta.agents);
                      const hostLabel = agHost === 'local' ? t('create.hostLocalBadge') : agHost;
                      const avail =
                        ag.availability === 'available'
                          ? t('create.agentAvailable')
                          : t('create.agentUnavailable');
                      return html`
                        <option value=${ag.agentId}>
                          ${hostLabel ? `${ag.agentId} · ${hostLabel} (${avail})` : `${ag.agentId} (${avail})`}
                        </option>
                      `;
                    },
                  )}
                </select>
              </div>
            `
          : html`
              <div class="iter-row">
                <input
                  class="fh-input"
                  type="text"
                  placeholder=${t('create.manualAgentPlaceholder')}
                  .value=${manualAgentInput[role]}
                  @input=${(e: Event) => {
                    manualAgentInput[role] = (e.target as HTMLInputElement).value;
                  }}
                  @keydown=${(e: KeyboardEvent) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      const v = manualAgentInput[role].trim();
                      if (!v) return;
                      draft.roles[role] = addRoleCandidate(draft.roles[role], v);
                      manualAgentInput[role] = '';
                      renderView();
                      persistAndSchedulePreview(true);
                    }
                  }}
                />
                <button
                  type="button"
                  class="fh-btn"
                  @click=${() => {
                    const v = manualAgentInput[role].trim();
                    if (!v) return;
                    draft.roles[role] = addRoleCandidate(draft.roles[role], v);
                    manualAgentInput[role] = '';
                    renderView();
                    persistAndSchedulePreview(true);
                  }}
                >
                  ${t('create.addAgent')}
                </button>
              </div>
            `}
        ${selected.length === 0
          ? html`<p class="iter-dim">${t('create.noRoleCandidates')}</p>`
          : html`
              <ol class="iter-stack">
                ${selected.map(
                  (cand, idx) => {
                    const candHost = resolveAgentHost(cand.agentId, meta.agents);
                    return html`
                    <li class="iter-line">
                      <span class="iter-row">
                        <span class="iter-dim">#${idx + 1}</span>
                        <span class="" title=${cand.agentId}>${cand.agentId}</span>
                        ${candHost
                          ? html`<span class="iter-dim">${candHost === 'local' ? t('create.hostLocalBadge') : candHost}</span>`
                          : ''}
                      </span>
                      <span class="iter-acts iter-role-actions">
                        <button
                          type="button"
                          class="fh-btn fh-btn--ghost iter-small"
                          aria-label=${t('create.moveUp')}
                          title=${t('create.moveUp')}
                          ?disabled=${idx === 0}
                          @click=${() => {
                            draft.roles[role] = moveRoleCandidate(draft.roles[role], idx, -1);
                            renderView();
                            persistAndSchedulePreview(true);
                          }}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          class="fh-btn fh-btn--ghost iter-small"
                          aria-label=${t('create.moveDown')}
                          title=${t('create.moveDown')}
                          ?disabled=${idx === selected.length - 1}
                          @click=${() => {
                            draft.roles[role] = moveRoleCandidate(draft.roles[role], idx, 1);
                            renderView();
                            persistAndSchedulePreview(true);
                          }}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          class="fh-btn fh-btn--ghost iter-small"
                          aria-label=${t('create.remove')}
                          title=${t('create.remove')}
                          @click=${() => {
                            draft.roles[role] = removeRoleCandidate(draft.roles[role], idx);
                            renderView();
                            persistAndSchedulePreview(true);
                          }}
                        >
                          ×
                        </button>
                      </span>
                    </li>
                  `;
                  },
                )}
              </ol>
            `}
      </div>
    `;
  };

  const renderView = () => {
    if (disposed) return;
    const { html, render, renderTag, renderNotice } = currentCtx.ui;
    const t = currentCtx.t;
    const zh = isZhLocale(currentCtx.locale);
    const parsed = preview?.parsed;
    const summary = preview?.summary;
    const issues = preview?.issues ?? [];
    const hostState = resolveDraftHost(draft, meta.agents);
    const canStart = mayStart(hostState);

    const { value, badge, hint, summary: hostSummary } = describeHost(hostState, t);

    const formatLimit = (n: number) => (n > 0 ? n.toLocaleString() : t('create.summaryUnlimited'));
    const cmdLines: string[] = [];
    if (summary?.commands?.prepare?.length) {
      cmdLines.push(`${t('create.summaryCmdPrepare')}: ${summary.commands.prepare.join(' ; ')}`);
    }
    if (summary?.commands?.check?.length) {
      cmdLines.push(`${t('create.summaryCmdCheck')}: ${summary.commands.check.join(' ; ')}`);
    }
    if (summary?.commands?.post?.length) {
      cmdLines.push(`${t('create.summaryCmdPost')}: ${summary.commands.post.join(' ; ')}`);
    }

    render(
      html`
        <div class="iter-stack">
          <header class="iter-head-row">
            <div class="iter-stack">
              <div class="iter-row">
                <button
                  type="button"
                  class="fh-btn fh-btn--ghost"
                  @click=${() => currentCtx.navigate({ page: 'list' })}
                >
                  ← ${t('create.backToList')}
                </button>
                <h1 class="iter-title">${t('create.pageTitle')}</h1>
              </div>
            </div>
            <div class="iter-acts">
              <button type="button" class="fh-btn" @click=${resetForm}>
                ${t('create.clearDraft')}
              </button>
            </div>
          </header>

          ${restoredBanner
            ? renderNotice({
                tone: 'info',
                message: t('create.draftRestored'),
              })
            : ''}

          <section class="iter-box">
            <h2 class="iter-strong">${t('create.sectionTemplate')}</h2>
            <p class="iter-dim">${t('d2a.tplNote')}</p>
            <div class="iter-grid">
              ${meta.templates.map((tpl) => {
                const keys = templateCopyKeys(tpl.id);
                const active = draft.template === tpl.id;
                return html`
                  <button
                    type="button"
                    class=${`iter-choice ${active ? 'is-on' : ''} ${!tpl.enabled ? 'is-off' : ''}`}
                    ?disabled=${!tpl.enabled}
                    data-template=${tpl.id}
                    @click=${() => {
                      if (!tpl.enabled || tpl.id === draft.template) return;
                      const changes = describeTemplateSwitchChanges(extras, tpl, t);
                      if (changes.length > 0 && isDraftNonEmpty(draft)) {
                        pendingSwitchTpl = tpl;
                        pendingSwitchChanges = changes;
                        renderView();
                        return;
                      }
                      draft.template = tpl.id;
                      applyTemplateDefaultsToExtras(extras, tpl);
                      pendingSwitchTpl = null;
                      pendingSwitchChanges = [];
                      renderView();
                      persistAndSchedulePreview(true);
                    }}
                  >
                    <div class="iter-row">
                      <span class="iter-strong">${t(keys.name)}</span>
                      ${tpl.comingSoon
                        ? renderTag({ label: t('create.comingSoon'), tone: 'neutral' })
                        : tpl.requiresManager
                          ? renderTag({ label: t('d2a.managerRequiredBadge'), tone: 'accent' })
                        : ''}
                    </div>
                    <p class="iter-dim">${t(keys.desc)}</p>
                  </button>
                `;
              })}
            </div>
            ${pendingSwitchTpl
              ? html`
                  <div class="iter-warnbox" data-testid="template-switch-confirm">
                    <strong>${t('d2a.switchConfirmTitle', { name: t(templateCopyKeys(pendingSwitchTpl.id).name) })}</strong>
                    <span class="iter-dim">${t('d2a.switchConfirmBody')}</span>
                    <ul class="iter-stack">
                      ${pendingSwitchChanges.map((item) => html`<li>${item}</li>`)}
                    </ul>
                    <div class="iter-acts">
                      <button
                        type="button"
                        class="fh-btn fh-btn--primary"
                        data-action="confirm-template-switch"
                        @click=${() => {
                          if (!pendingSwitchTpl) return;
                          draft.template = pendingSwitchTpl.id;
                          applyTemplateDefaultsToExtras(extras, pendingSwitchTpl);
                          pendingSwitchTpl = null;
                          pendingSwitchChanges = [];
                          renderView();
                          persistAndSchedulePreview(true);
                        }}
                      >
                        ${t('d2a.switchConfirmBtn')}
                      </button>
                      <button
                        type="button"
                        class="fh-btn fh-btn--ghost"
                        @click=${() => {
                          pendingSwitchTpl = null;
                          pendingSwitchChanges = [];
                          renderView();
                        }}
                      >
                        ${t('d2a.switchCancelBtn')}
                      </button>
                    </div>
                  </div>
                `
              : ''}
          </section>

          <section class="iter-box">
            <h2 class="iter-strong">${t('create.sectionBasics')}</h2>
            <div class="iter-grid">
              <label class="iter-field">
                <span class="iter-label">${t('create.fieldTitle')}</span>
                <input
                  class="fh-input"
                  type="text"
                  name="title"
                  placeholder=${t('create.placeholderTitle')}
                  .value=${draft.title}
                  @input=${(e: Event) => {
                    draft.title = (e.target as HTMLInputElement).value;
                    persistAndSchedulePreview(false);
                  }}
                />
              </label>

              <label class="iter-field">
                <span class="iter-label">${t('create.fieldDirectory')}</span>
                <input
                  class="fh-input"
                  type="text"
                  name="directory"
                  placeholder=${t('create.placeholderDirectory')}
                  .value=${draft.directory}
                  @input=${(e: Event) => {
                    draft.directory = (e.target as HTMLInputElement).value;
                    persistAndSchedulePreview(false);
                  }}
                />
              </label>

              <div class="iter-field" data-testid="create-target-host">
                <span class="iter-label">${t('create.fieldHost')}</span>
                <div
                  class=${`iter-row ${hostState.kind === 'conflict' || hostState.kind === 'missing' ? 'iter-tone-warn' : ''}`}
                >
                  <span class=${`iter-mono ${hostState.kind === 'none' ? 'iter-dim' : ''}`}>
                    ${value}
                  </span>
                  ${badge ? renderTag(badge) : ''}
                </div>
                <span class="iter-dim">${hint}</span>
              </div>

              <label class="iter-field">
                <span class="iter-label">${t('create.fieldDirection')}</span>
                <input
                  class="fh-input"
                  type="text"
                  name="direction"
                  placeholder=${t('create.placeholderDirection')}
                  .value=${draft.direction}
                  @input=${(e: Event) => {
                    draft.direction = (e.target as HTMLInputElement).value;
                    persistAndSchedulePreview(false);
                  }}
                />
              </label>

              <label class="iter-field iter-full">
                <span class="iter-label">${t('create.fieldChecklist')}</span>
                <span class="iter-dim">${t('create.checklistHint')}</span>
                <textarea
                  class="fh-input iter-textarea"
                  name="checklistText"
                  rows="6"
                  placeholder=${t('create.placeholderChecklist')}
                  .value=${draft.checklistText}
                  @input=${(e: Event) => {
                    draft.checklistText = (e.target as HTMLTextAreaElement).value;
                    persistAndSchedulePreview(false);
                  }}
                ></textarea>
              </label>
            </div>

            <div class="iter-box" data-testid="checklist-preview">
              ${!parsed || (parsed.tasks.length === 0 && parsed.errors.length === 0)
                ? html`<p class="iter-dim">${t('create.parseEmpty')}</p>`
                : html`
                    <div class="iter-label">
                      <span>
                        ${t('create.parseSummary', {
                          tasks: parsed.tasks.length,
                          edges: parsed.edges.length,
                        })}
                      </span>
                      ${parsed.errors.length > 0
                        ? renderTag({
                            label: t('create.parseErrorsTitle', { count: parsed.errors.length }),
                            tone: 'err',
                          })
                        : ''}
                    </div>
                    ${parsed.errors.length > 0
                      ? html`
                          <ul class="iter-err">
                            ${parsed.errors.map(
                              (err) => html`<li>${zh ? err.messageZh : err.message}</li>`,
                            )}
                          </ul>
                        `
                      : ''}
                    ${parsed.tasks.length > 0
                      ? html`
                          <ul class="iter-stack">
                            ${parsed.tasks.map(
                              (item) => html`
                                <li class="iter-line">
                                  <span class="iter-mono">${item.id}</span>
                                  <span>${item.title}</span>
                                  ${item.dependsOn && item.dependsOn.length > 0
                                    ? html`
                                        <span class="iter-dim">
                                          ${t('create.parseDepsLabel', { deps: item.dependsOn.join(', ') })}
                                        </span>
                                      `
                                    : ''}
                                </li>
                              `,
                            )}
                          </ul>
                        `
                      : ''}
                  `}
            </div>
          </section>

          ${renderD2aTemplatePanels({
            ui: currentCtx.ui,
            t,
            locale: currentCtx.locale,
            direction: draft.direction,
            extras,
            schedulePreviews,
            onDirectionChange: (v) => {
              draft.direction = v;
              persistAndSchedulePreview(false);
            },
            cb: {
              onMutate: (imm) => {
                renderView();
                persistAndSchedulePreview(Boolean(imm));
              },
              onPreviewSchedule: (idx) => {
                void previewScheduleRule(idx);
              },
            },
          })}

          <section class="iter-box">
            <h2 class="iter-strong">${t('create.sectionRoles')}</h2>
            <p class="iter-dim">${t('create.rolesHint')}</p>
            ${meta.agents.length === 0
              ? html`<p class="iter-dim">${t('create.noAgentsOnline')}</p>`
              : ''}
            <div class="iter-grid">
              ${renderRoleBox('worker', 'create.roleWorker', true)}
              ${renderRoleBox(
                'reviewer',
                'create.roleReviewer',
                draft.verificationMode !== 'none',
                draft.verificationMode === 'none' ? t('create.roleReviewerOptionalHint') : undefined,
              )}
              ${renderRoleBox(
                'manager',
                'create.roleManager',
                Boolean(preview?.managerRequirement?.required),
                preview?.managerRequirement?.required ? t('d2a.managerRequiredHint') : t('d2a.managerOptionalHint'),
              )}
            </div>
          </section>

          <details class="iter-fold" data-testid="create-advanced">
            <summary>${t('create.advancedToggle')}</summary>
            <div class="iter-stack">
          ${renderD2aWorkspaceSection({
            ui: currentCtx.ui,
            t,
            workspaceMode: draft.workspaceMode,
            targetBranch: draft.targetBranch,
            extras,
            onChangeMode: (m) => {
              draft.workspaceMode = m;
              if (m === 'shared' && !extras.workspaceAllowParallel) draft.maxConcurrency = 1;
              renderView();
              persistAndSchedulePreview(true);
            },
            onChangeBranch: (b) => {
              draft.targetBranch = b;
              persistAndSchedulePreview(false);
            },
            onMutate: (imm) => {
              renderView();
              persistAndSchedulePreview(Boolean(imm));
            },
          })}

          ${renderD2aComposableGroups({
            ui: currentCtx.ui,
            t,
            extras,
            workerDailyTokenLimit: draft.workerDailyTokenLimit,
            managerDailyTokenLimit: draft.managerDailyTokenLimit,
            onWorkerLimitChange: (v) => {
              draft.workerDailyTokenLimit = v;
              persistAndSchedulePreview(false);
            },
            onManagerLimitChange: (v) => {
              draft.managerDailyTokenLimit = v;
              persistAndSchedulePreview(false);
            },
            onMutate: (imm) => {
              renderView();
              persistAndSchedulePreview(Boolean(imm));
            },
          })}

          <div class="iter-stack">
            <h2 class="iter-strong">${t('create.sectionSettings')}</h2>
            <div class="iter-grid">
              <label class="iter-field">
                <span class="iter-label">${t('create.fieldConcurrency')}</span>
                <input
                  class="fh-input"
                  type="number"
                  name="maxConcurrency"
                  min="1"
                  max="32"
                  .value=${String(draft.maxConcurrency)}
                  @input=${(e: Event) => {
                    const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                    draft.maxConcurrency = Number.isFinite(n) && n > 0 ? n : 1;
                    persistAndSchedulePreview(false);
                  }}
                />
              </label>

              <label class="iter-field">
                <span class="iter-label">${t('create.fieldVerification')}</span>
                <select
                  class="fh-select"
                  name="verificationMode"
                  .value=${draft.verificationMode}
                  @change=${(e: Event) => {
                    draft.verificationMode = (e.target as HTMLSelectElement).value;
                    renderView();
                    persistAndSchedulePreview(true);
                  }}
                >
                  ${OPTION_VALUES.verificationMode.map(
                    (v) => html`<option value=${v}>${t(verificationLabelKey(v))}</option>`,
                  )}
                </select>
              </label>

              <label class="iter-field">
                <span class="iter-label">${t('create.fieldAcceptance')}</span>
                <select
                  class="fh-select"
                  name="acceptanceMode"
                  .value=${draft.acceptanceMode}
                  @change=${(e: Event) => {
                    draft.acceptanceMode = (e.target as HTMLSelectElement).value;
                    persistAndSchedulePreview(true);
                  }}
                >
                  ${OPTION_VALUES.acceptanceMode.map(
                    (v) => html`<option value=${v}>${t(acceptanceLabelKey(v))}</option>`,
                  )}
                </select>
              </label>
            </div>

            <div class="iter-stack">
              <div class="iter-stack">
                <label class="iter-field">
                  <span class="iter-label">${t('create.fieldPlanReview')}</span>
                  <select
                    class="fh-select"
                    name="planReviewMode"
                    .value=${draft.planReviewMode}
                    @change=${(e: Event) => {
                      draft.planReviewMode = (e.target as HTMLSelectElement).value;
                      persistAndSchedulePreview(true);
                    }}
                  >
                    ${OPTION_VALUES.planReviewMode.map(
                      (v) => html`<option value=${v}>${t(planReviewLabelKey(v))}</option>`,
                    )}
                  </select>
                </label>

                <label class="iter-field iter-full">
                  <span class="iter-label">${t('create.fieldPrepareCmds')}</span>
                  <textarea
                    class="fh-input iter-textarea "
                    name="prepareCommands"
                    placeholder=${t('create.placeholderCmds')}
                    .value=${draft.prepareCommandsText}
                    @input=${(e: Event) => {
                      draft.prepareCommandsText = (e.target as HTMLTextAreaElement).value;
                      persistAndSchedulePreview(false);
                    }}
                  ></textarea>
                </label>

                <label class="iter-field iter-full">
                  <span class="iter-label">${t('create.fieldCheckCmds')}</span>
                  <textarea
                    class="fh-input iter-textarea "
                    name="checkCommands"
                    placeholder=${t('create.placeholderCmds')}
                    .value=${draft.checkCommandsText}
                    @input=${(e: Event) => {
                      draft.checkCommandsText = (e.target as HTMLTextAreaElement).value;
                      persistAndSchedulePreview(false);
                    }}
                  ></textarea>
                </label>

                <label class="iter-field iter-full">
                  <span class="iter-label">${t('create.fieldPostCmds')}</span>
                  <textarea
                    class="fh-input iter-textarea "
                    name="postCommands"
                    placeholder=${t('create.placeholderCmds')}
                    .value=${draft.postCommandsText}
                    @input=${(e: Event) => {
                      draft.postCommandsText = (e.target as HTMLTextAreaElement).value;
                      persistAndSchedulePreview(false);
                    }}
                  ></textarea>
                </label>
              </div>
            </div>
          </div>
            </div>
          </details>

          <section class="iter-box" data-testid="prestart-summary">
            <h2 class="iter-strong">${t('create.sectionSummary')}</h2>
            <p class="iter-dim">${t('create.summaryLead')}</p>

            <div class="iter-grid">
              <div class="iter-kv">
                <span class="iter-label">${t('create.summaryAgents')}</span>
                <span class="">
                  ${summary && summary.agents.length > 0
                    ? summary.agents
                        .map((a) => `${a.agentId} (${a.roles.map((r) => t(roleLabelKey(r))).join(' / ')})`)
                        .join(t('create.summaryAgentSep'))
                    : t('create.summaryNone')}
                </span>
              </div>

              <div class="iter-kv" data-testid="summary-host">
                <span class="iter-label">${t('create.summaryHost')}</span>
                <span class=" iter-mono">${hostSummary}</span>
              </div>

              <div class="iter-kv">
                <span class="iter-label">${t('create.summaryWorkspace')}</span>
                <span class=" iter-mono">
                  ${summary?.directory || t('create.summaryNone')}
                  ${summary?.workspaceMode === 'worktree' && summary?.targetBranch
                    ? ` · ${summary.targetBranch}`
                    : ''}
                  ${summary?.workspaceMode ? ` (${t(workspaceModeLabelKey(summary.workspaceMode))})` : ''}
                </span>
              </div>

              ${summary?.checkoutUpdateDir
                ? html`
                    <div class="iter-kv" data-testid="summary-checkout-update-dir">
                      <span class="iter-label">${t('create.summaryCheckoutUpdate')}</span>
                      <span class=" iter-mono">
                        ${t('create.summaryCheckoutUpdateVal', {
                          dir: summary.checkoutUpdateDir,
                          branch: summary.targetBranch,
                        })}
                      </span>
                    </div>
                  `
                : ''}

              <div class="iter-kv">
                <span class="iter-label">${t('create.summaryCommands')}</span>
                <span class=" iter-mono">
                  ${cmdLines.length > 0 ? cmdLines.join(' | ') : t('create.summaryNone')}
                </span>
              </div>

              <div class="iter-kv">
                <span class="iter-label">${t('create.summaryLimits')}</span>
                <span class="">
                  ${t('create.summaryWorkerLimitVal', {
                    val: formatLimit(summary?.workerDailyTokenLimit ?? draft.workerDailyTokenLimit),
                  })}
                  ·
                  ${t('create.summaryReviewerLimitVal', {
                    val: formatLimit(extras.reviewerDailyTokenLimit),
                  })}
                  ·
                  ${t('create.summaryManagerLimitVal', {
                    val: formatLimit(summary?.managerDailyTokenLimit ?? draft.managerDailyTokenLimit),
                  })}
                </span>
              </div>

              <div class="iter-kv">
                <span class="iter-label">${t('create.summaryRun')}</span>
                <span class="">
                  ${t(verificationLabelKey(summary?.verificationMode ?? draft.verificationMode))}
                  ·
                  ${t(acceptanceLabelKey(summary?.acceptanceMode ?? draft.acceptanceMode))}
                  · ×${summary?.maxConcurrency ?? draft.maxConcurrency}
                  ${(summary?.acceptanceMode ?? draft.acceptanceMode) === 'all_auto' &&
                  (summary?.workspaceMode ?? draft.workspaceMode) === 'worktree' &&
                  (summary?.targetBranch || draft.targetBranch)
                    ? ` · ${t('create.summaryAutoMergeNote', {
                        branch: summary?.targetBranch || draft.targetBranch,
                      })}`
                    : ''}
                </span>
              </div>
            </div>

            ${metaLoaded && (hostState.kind === 'missing' ||
              (hostState.kind === 'conflict' && !issues.some((issue) => issue.code === 'agent_host_mismatch')))
              ? renderNotice({ tone: 'err', message: hint })
              : ''}
            ${issues.length > 0
              ? html`
                  <ul class="iter-err" data-testid="validation-issues">
                    <li><strong>${t('create.validationBlocked')}</strong></li>
                    ${issues.map((iss) => html`<li>${zh ? iss.messageZh : iss.message}</li>`)}
                  </ul>
                `
              : ''}

            ${submitError
              ? renderNotice({
                  tone: 'err',
                  message: t('create.startFailed', { reason: submitError }),
                })
              : ''}

            <div class="iter-acts">
              <span class="iter-dim">
                ${summary
                  ? summary.taskCount === 0 && draft.template !== 'checklist'
                    ? t('create.startTasksGeneratedHint')
                    : t('create.parseSummary', { tasks: summary.taskCount, edges: summary.edgeCount })
                  : ''}
              </span>
              <button
                type="button"
                class="fh-btn fh-btn--primary iter-start-btn"
                data-testid="start-iteration-btn"
                ?disabled=${!canStart}
                @click=${() => void handleStart()}
              >
                ${submitting ? t('create.startingButton') : t('create.startButton')}
              </button>
            </div>
          </section>
        </div>
      `,
      root,
    );
  };

  renderView();
  void loadMeta();

  return {
    update(nextCtx) {
      currentCtx = nextCtx;
      renderView();
    },
    onLocaleChange(nextLocale) {
      currentCtx = withLocale(currentCtx, nextLocale);
      renderView();
    },
    dispose() {
      disposed = true;
      if (previewTimer) {
        clearTimeout(previewTimer);
        previewTimer = null;
      }
    },
  };
}
