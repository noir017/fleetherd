import { isZhLocale, withLocale } from '../core/i18n.js';
import {
  acceptanceLabelKey,
  normalizeAcceptanceMode,
  OPTION_VALUES,
  planReviewLabelKey,
  verificationLabelKey,
  workspaceModeLabelKey,
} from '../core/options.js';
import { registerListAction, registerPage } from '../core/registry.js';
import type { PageContext, PageHandle } from '../core/types.js';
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
} from '../core/d2a-create-helpers.js';

export const DRAFT_STORAGE_KEY = 'fleetherd.iteration.create.draft.v1';

export interface RoleCandidateDraft {
  readonly agentId: string;
}

export interface CreateDraft {
  template: string;
  title: string;
  direction: string;
  host: string;
  directory: string;
  workspaceMode: string;
  targetBranch: string;
  checklistText: string;
  roles: {
    worker: RoleCandidateDraft[];
    reviewer: RoleCandidateDraft[];
    manager: RoleCandidateDraft[];
  };
  maxConcurrency: number;
  verificationMode: string;
  acceptanceMode: string;
  planReviewMode: string;
  prepareCommandsText: string;
  checkCommandsText: string;
  postCommandsText: string;
  workerDailyTokenLimit: number;
  managerDailyTokenLimit: number;
}

export interface CreateMetaAgent {
  readonly agentId: string;
  readonly host?: string;
  readonly hostStatus: string;
  readonly availability: string;
  readonly quotaStatus: string;
}

export type CreateTemplateOption = D2aTemplateMeta;

export interface CreateMetaResponse {
  readonly agents: readonly CreateMetaAgent[];
  readonly agentsAvailable: boolean;
  readonly templates: readonly CreateTemplateOption[];
  readonly draft?: Partial<CreateDraft> | null;
  readonly defaults?: Partial<{
    template: string;
    host: string;
    workspaceMode: string;
    targetBranch: string;
    maxConcurrency: number;
    verificationMode: string;
    acceptanceMode: string;
    planReviewMode: string;
  }>;
  readonly revision: number;
  readonly latestSeq: number;
}

export interface ParsedTaskItem {
  readonly line: number;
  readonly id: string;
  readonly title: string;
  readonly dependsOn?: readonly string[];
}

export interface ParseErrorItem {
  readonly line: number;
  readonly code: string;
  readonly field: string;
  readonly message: string;
  readonly messageZh: string;
}

export interface ParseChecklistResponse {
  readonly valid: boolean;
  readonly tasks: readonly ParsedTaskItem[];
  readonly edges: readonly { readonly taskId: string; readonly dependsOnTaskId: string }[];
  readonly errors: readonly ParseErrorItem[];
}

export interface ValidationIssueItem {
  readonly field: string;
  readonly code: string;
  readonly message: string;
  readonly messageZh: string;
}

export interface PreviewSummary {
  readonly title: string;
  readonly template: string;
  readonly taskCount: number;
  readonly edgeCount: number;
  readonly host: string;
  readonly directory: string;
  readonly workspaceMode: string;
  readonly targetBranch: string;
  readonly checkoutUpdateDir?: string;
  readonly fallbackBranch?: string;
  readonly agents: readonly { readonly agentId: string; readonly roles: readonly string[] }[];
  readonly purposes: readonly string[];
  readonly commands: {
    readonly prepare?: readonly string[];
    readonly check?: readonly string[];
    readonly post?: readonly string[];
  };
  readonly maxConcurrency: number;
  readonly workerDailyTokenLimit: number;
  readonly managerDailyTokenLimit: number;
  readonly verificationMode: string;
  readonly acceptanceMode: string;
  readonly planReviewMode: string;
}

export interface CreatePreviewResponse {
  readonly valid: boolean;
  readonly issues: readonly ValidationIssueItem[];
  readonly parsed: ParseChecklistResponse;
  readonly summary: PreviewSummary;
  readonly requiresReauth: readonly string[];
  readonly noReauthNeeded: readonly string[];
  readonly managerRequirement?: { readonly required: boolean; readonly reasons?: readonly string[]; readonly message?: string };
}

export interface CreateStartResponse {
  readonly iterationId: string;
  readonly grantId: string;
  readonly status: string;
  readonly taskCount: number;
  readonly revision: number;
  readonly latestSeq: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type RoleKey = 'worker' | 'reviewer' | 'manager';

export type ResolvedHostState =
  | { readonly kind: 'none'; readonly host: '' }
  | { readonly kind: 'resolved'; readonly host: string; readonly isRemote: boolean }
  | { readonly kind: 'conflict'; readonly host: string; readonly hosts: readonly string[] }
  | { readonly kind: 'missing'; readonly host: string; readonly missingAgents: readonly string[] };

export function resolveAgentHost(agentId: string, agents: readonly CreateMetaAgent[]): string {
  const trimmed = agentId.trim();
  if (!trimmed) return '';
  const found = agents.find((a) => a.agentId.trim() === trimmed);
  if (found) {
    const explicit = typeof found.host === 'string' ? found.host.trim() : '';
    if (explicit) return explicit;
    if (found.hostStatus === 'local') return 'local';
  }
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx > 0 && atIdx < trimmed.length - 1) {
    const fromId = trimmed.slice(atIdx + 1).trim();
    if (fromId) return fromId;
  }
  return '';
}

export function resolveDraftHost(
  draft: Pick<CreateDraft, 'roles'>,
  agents: readonly CreateMetaAgent[],
): ResolvedHostState {
  const workers = draft.roles.worker;
  if (workers.length === 0) {
    return { kind: 'none', host: '' };
  }
  const hosts: string[] = [];
  const missingAgents: string[] = [];
  for (const cand of workers) {
    const id = cand.agentId.trim();
    if (!id) continue;
    const h = resolveAgentHost(id, agents);
    if (!h) {
      if (!missingAgents.includes(id)) missingAgents.push(id);
    } else if (!hosts.includes(h)) {
      hosts.push(h);
    }
  }
  if (hosts.length > 1) {
    return { kind: 'conflict', host: hosts[0]!, hosts };
  }
  if (missingAgents.length > 0) {
    return { kind: 'missing', host: hosts[0] ?? '', missingAgents };
  }
  if (hosts.length === 1) {
    const host = hosts[0]!;
    return { kind: 'resolved', host, isRemote: host !== 'local' };
  }
  return { kind: 'none', host: '' };
}

export function findCrossHostRoleAgents(
  targetHost: string,
  roles: CreateDraft['roles'],
  agents: readonly CreateMetaAgent[],
): { readonly agentId: string; readonly host: string }[] {
  const target = targetHost.trim();
  if (!target) return [];
  const out: { agentId: string; host: string }[] = [];
  const seen = new Set<string>();
  for (const list of [roles.worker, roles.reviewer, roles.manager]) {
    for (const cand of list) {
      const id = cand.agentId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const h = resolveAgentHost(id, agents);
      if (h && h !== target) {
        out.push({ agentId: id, host: h });
      }
    }
  }
  return out;
}

export function buildHostValidationIssues(
  hostState: ResolvedHostState,
  roles: CreateDraft['roles'],
  agents: readonly CreateMetaAgent[],
  metaLoaded: boolean,
  backendIssues: readonly ValidationIssueItem[],
  t: PageContext['t'],
): ValidationIssueItem[] {
  const hasBackendMismatch = backendIssues.some((iss) => iss.code === 'agent_host_mismatch');
  const out: ValidationIssueItem[] = [];
  if (hostState.kind === 'conflict' && !hasBackendMismatch) {
    const msg = t('create.hostConflictIssue', { hosts: hostState.hosts.join(', ') });
    out.push({ field: 'host', code: 'agent_host_mismatch', message: msg, messageZh: msg });
  } else if (hostState.kind === 'missing' && metaLoaded) {
    const msg = t('create.hostUnknownIssue', { agents: hostState.missingAgents.join(', ') });
    out.push({ field: 'host', code: 'host_unknown', message: msg, messageZh: msg });
  } else if (hostState.kind === 'resolved' && !hasBackendMismatch) {
    const cross = findCrossHostRoleAgents(hostState.host, roles, agents);
    if (cross.length > 0) {
      const detail = cross.map((c) => `${c.agentId} (${c.host})`).join(', ');
      const msg = t('create.crossRoleHostIssue', { agents: detail, host: hostState.host });
      out.push({ field: 'roles', code: 'agent_host_mismatch', message: msg, messageZh: msg });
    }
  }
  return out;
}

export function defaultDraft(): CreateDraft {
  return {
    template: 'checklist',
    title: '',
    direction: '',
    host: '',
    directory: '',
    workspaceMode: 'worktree',
    targetBranch: 'main',
    checklistText: '',
    roles: {
      worker: [],
      reviewer: [],
      manager: [],
    },
    maxConcurrency: 2,
    verificationMode: 'all',
    acceptanceMode: 'on_demand',
    planReviewMode: 'first_review',
    prepareCommandsText: '',
    checkCommandsText: '',
    postCommandsText: '',
    workerDailyTokenLimit: 0,
    managerDailyTokenLimit: 0,
  };
}

export function isDraftNonEmpty(d: CreateDraft): boolean {
  return Boolean(
    d.title.trim() ||
      d.direction.trim() ||
      d.directory.trim() ||
      d.checklistText.trim() ||
      d.roles.worker.length > 0 ||
      d.roles.reviewer.length > 0 ||
      d.roles.manager.length > 0 ||
      d.prepareCommandsText.trim() ||
      d.checkCommandsText.trim() ||
      d.postCommandsText.trim() ||
      d.workerDailyTokenLimit > 0 ||
      d.managerDailyTokenLimit > 0,
  );
}

function getBrowserStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadDraft(storage: StorageLike | null = getBrowserStorage()): {
  draft: CreateDraft;
  restored: boolean;
} {
  const base = defaultDraft();
  if (!storage) return { draft: base, restored: false };
  try {
    const raw = storage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return { draft: base, restored: false };
    const parsed = JSON.parse(raw) as Partial<CreateDraft>;
    const merged: CreateDraft = {
      ...base,
      ...parsed,
      acceptanceMode: normalizeAcceptanceMode(parsed.acceptanceMode),
      roles: {
        worker: Array.isArray(parsed.roles?.worker) ? parsed.roles.worker.filter((x) => Boolean(x?.agentId)) : [],
        reviewer: Array.isArray(parsed.roles?.reviewer) ? parsed.roles.reviewer.filter((x) => Boolean(x?.agentId)) : [],
        manager: Array.isArray(parsed.roles?.manager) ? parsed.roles.manager.filter((x) => Boolean(x?.agentId)) : [],
      },
      maxConcurrency: typeof parsed.maxConcurrency === 'number' && parsed.maxConcurrency > 0 ? parsed.maxConcurrency : base.maxConcurrency,
      workerDailyTokenLimit: typeof parsed.workerDailyTokenLimit === 'number' && parsed.workerDailyTokenLimit >= 0 ? parsed.workerDailyTokenLimit : 0,
      managerDailyTokenLimit: typeof parsed.managerDailyTokenLimit === 'number' && parsed.managerDailyTokenLimit >= 0 ? parsed.managerDailyTokenLimit : 0,
    };
    return { draft: merged, restored: isDraftNonEmpty(merged) };
  } catch {
    return { draft: base, restored: false };
  }
}

export function saveDraft(draft: CreateDraft, storage: StorageLike | null = getBrowserStorage()): void {
  if (!storage) return;
  try {
    if (!isDraftNonEmpty(draft)) {
      storage.removeItem(DRAFT_STORAGE_KEY);
      return;
    }
    storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // Ignore quota or storage restriction errors.
  }
}

export function clearDraft(storage: StorageLike | null = getBrowserStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function addRoleCandidate(list: readonly RoleCandidateDraft[], agentId: string): RoleCandidateDraft[] {
  const trimmed = agentId.trim();
  if (!trimmed) return [...list];
  if (list.some((item) => item.agentId === trimmed)) return [...list];
  return [...list, { agentId: trimmed }];
}

export function removeRoleCandidate(list: readonly RoleCandidateDraft[], index: number): RoleCandidateDraft[] {
  if (index < 0 || index >= list.length) return [...list];
  return list.filter((_, i) => i !== index);
}

export function moveRoleCandidate(
  list: readonly RoleCandidateDraft[],
  index: number,
  delta: -1 | 1,
): RoleCandidateDraft[] {
  const nextIdx = index + delta;
  if (index < 0 || index >= list.length || nextIdx < 0 || nextIdx >= list.length) {
    return [...list];
  }
  const copy = [...list];
  const current = copy[index]!;
  copy[index] = copy[nextIdx]!;
  copy[nextIdx] = current;
  return copy;
}

export function splitCommandLines(raw: string): string[] {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function buildDraftPayload(draft: CreateDraft, agents: readonly CreateMetaAgent[] = []) {
  const resolved = resolveDraftHost(draft, agents);
  return {
    template: draft.template,
    title: draft.title,
    direction: draft.direction,
    host: resolved.host,
    directory: draft.directory,
    workspaceMode: draft.workspaceMode,
    targetBranch: draft.targetBranch,
    checklistText: draft.checklistText,
    roles: {
      worker: draft.roles.worker.map((c) => ({ agentId: c.agentId })),
      reviewer: draft.roles.reviewer.map((c) => ({ agentId: c.agentId })),
      manager: draft.roles.manager.map((c) => ({ agentId: c.agentId })),
    },
    maxConcurrency: draft.maxConcurrency,
    verificationMode: draft.verificationMode,
    acceptanceMode: draft.acceptanceMode,
    planReviewMode: draft.planReviewMode,
    commands: {
      prepare: splitCommandLines(draft.prepareCommandsText),
      check: splitCommandLines(draft.checkCommandsText),
      post: splitCommandLines(draft.postCommandsText),
    },
    workerDailyTokenLimit: draft.workerDailyTokenLimit,
    managerDailyTokenLimit: draft.managerDailyTokenLimit,
  };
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

registerListAction({
  id: 'new-iteration',
  order: 10,
  build(ctx) {
    return {
      id: 'new-iteration',
      label: ctx.t('create.newButton'),
      icon: ctx.ui.icon('plus'),
      variant: 'primary',
      onClick: () => ctx.navigate({ page: 'create' }),
    };
  },
});

registerPage({
  id: 'create',
  order: 30,
  async mount(ctx: PageContext): Promise<PageHandle> {
    let currentCtx = ctx;
    let disposed = false;
    const root = document.createElement('div');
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

    const syncDraftHost = (persistIfChanged = false): boolean => {
      const resolved = resolveDraftHost(draft, meta.agents);
      const changed = draft.host !== resolved.host;
      draft.host = resolved.host;
      if (persistIfChanged && changed) {
        saveDraft(draft);
        if (isDraftNonEmpty(draft)) {
          void currentCtx.sdk.call('ui.create.draft.save', draft).catch(() => {});
        }
      }
      return changed;
    };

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
        syncDraftHost(true);
        currentCtx.recordCursor(res.revision, res.latestSeq);
        renderView();
      } catch {
        metaLoaded = true;
        // Fall back to default template list and manual agent input.
      }
      if (!disposed) {
        void runPreview();
      }
    };

    const handleStart = async () => {
      if (submitting) return;
      syncDraftHost();
      const hostState = resolveDraftHost(draft, meta.agents);
      if (hostState.kind !== 'resolved') return;
      if ((preview?.summary.host?.trim() || '') !== hostState.host) return;
      if (findCrossHostRoleAgents(hostState.host, draft.roles, meta.agents).length > 0) return;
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
        <div class="iter-role-box" data-role=${role}>
          <div class="iter-role-head">
            <span class="iter-role-name">${t(titleKey)}</span>
            ${renderTag({
              label: required ? t('create.roleRequired') : t('create.roleOptional'),
              tone: required ? 'accent' : 'neutral',
            })}
          </div>
          ${hintText ? html`<p class="iter-create-hint">${hintText}</p>` : ''}
          ${meta.agents.length > 0
            ? html`
                <div class="iter-role-picker">
                  <select
                    class="iter-select"
                    aria-label=${t(titleKey)}
                    .value=${''}
                    @change=${(e: Event) => {
                      const sel = e.target as HTMLSelectElement;
                      const picked = sel.value;
                      if (!picked) return;
                      draft.roles[role] = addRoleCandidate(draft.roles[role], picked);
                      syncDraftHost();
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
                <div class="iter-role-picker">
                  <input
                    class="iter-input"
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
                        syncDraftHost();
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
                      syncDraftHost();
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
            ? html`<p class="iter-create-hint">${t('create.noRoleCandidates')}</p>`
            : html`
                <ol class="iter-role-list">
                  ${selected.map(
                    (cand, idx) => {
                      const candHost = resolveAgentHost(cand.agentId, meta.agents);
                      return html`
                      <li class="iter-role-item">
                        <span class="iter-role-item-main">
                          <span class="iter-role-rank">#${idx + 1}</span>
                          <span class="iter-role-agent" title=${cand.agentId}>${cand.agentId}</span>
                          ${candHost
                            ? html`<span class="iter-role-host">${candHost === 'local' ? t('create.hostLocalBadge') : candHost}</span>`
                            : ''}
                        </span>
                        <span class="iter-role-actions">
                          <button
                            type="button"
                            class="iter-mini-btn"
                            aria-label=${t('create.moveUp')}
                            title=${t('create.moveUp')}
                            ?disabled=${idx === 0}
                            @click=${() => {
                              draft.roles[role] = moveRoleCandidate(draft.roles[role], idx, -1);
                              syncDraftHost();
                              renderView();
                              persistAndSchedulePreview(true);
                            }}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            class="iter-mini-btn"
                            aria-label=${t('create.moveDown')}
                            title=${t('create.moveDown')}
                            ?disabled=${idx === selected.length - 1}
                            @click=${() => {
                              draft.roles[role] = moveRoleCandidate(draft.roles[role], idx, 1);
                              syncDraftHost();
                              renderView();
                              persistAndSchedulePreview(true);
                            }}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            class="iter-mini-btn"
                            aria-label=${t('create.remove')}
                            title=${t('create.remove')}
                            @click=${() => {
                              draft.roles[role] = removeRoleCandidate(draft.roles[role], idx);
                              syncDraftHost();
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
      const clientHostIssues = buildHostValidationIssues(hostState, draft.roles, meta.agents, metaLoaded, issues, t);
      const allIssues = [...issues, ...clientHostIssues];
      const hostMatchesPreview =
        hostState.kind === 'resolved' &&
        (summary?.host?.trim() || '') === hostState.host;
      const canStart =
        Boolean(preview?.valid) &&
        hostMatchesPreview &&
        clientHostIssues.length === 0 &&
        !submitting;

      const hostDisplayText =
        hostState.kind === 'resolved'
          ? hostState.host
          : hostState.kind === 'conflict'
            ? hostState.hosts.join(' / ')
            : hostState.kind === 'missing'
              ? t('create.hostUnknownValue')
              : t('create.hostPending');
      const hostBadge =
        hostState.kind === 'resolved'
          ? {
              label: hostState.isRemote ? t('create.hostRemoteBadge') : t('create.hostLocalBadge'),
              tone: hostState.isRemote ? ('accent' as const) : ('neutral' as const),
            }
          : hostState.kind === 'conflict'
            ? { label: t('create.hostConflictBadge'), tone: 'err' as const }
            : hostState.kind === 'missing'
              ? { label: t('create.hostUnknownBadge'), tone: 'warn' as const }
              : null;
      const hostHintText =
        hostState.kind === 'conflict'
          ? t('create.hostConflictHint', { hosts: hostState.hosts.join(', ') })
          : hostState.kind === 'missing'
            ? t('create.hostUnknownHint', { agents: hostState.missingAgents.join(', ') })
            : t('create.hostAutoHint');
      const summaryHostText =
        hostState.kind === 'resolved'
          ? `${hostState.host} (${hostState.isRemote ? t('create.hostRemoteBadge') : t('create.hostLocalBadge')})`
          : hostState.kind === 'conflict'
            ? t('create.summaryHostConflict', { hosts: hostState.hosts.join(', ') })
            : hostState.kind === 'missing'
              ? t('create.hostUnknownValue')
              : t('create.summaryHostPending');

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
          <div class="iter-create">
            <header class="iter-header">
              <div class="iter-header-left">
                <div class="iter-title-row">
                  <button
                    type="button"
                    class="fh-btn"
                    @click=${() => currentCtx.navigate({ page: 'list' })}
                  >
                    ← ${t('create.backToList')}
                  </button>
                  <h1 class="iter-title">${t('create.pageTitle')}</h1>
                </div>
                <p class="iter-subtitle">${t('create.pageSubtitle')}</p>
              </div>
              <div class="iter-header-actions">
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

            <section class="fh-card iter-create-section">
              <h2 class="iter-create-section-title">${t('create.sectionTemplate')}</h2>
              <p class="d2a-note">${t('d2a.tplNote')}</p>
              <div class="iter-template-grid">
                ${meta.templates.map((tpl) => {
                  const keys = templateCopyKeys(tpl.id);
                  const active = draft.template === tpl.id;
                  return html`
                    <button
                      type="button"
                      class=${`iter-template-card ${active ? 'iter-template-card--active' : ''} ${!tpl.enabled ? 'iter-template-card--disabled' : ''}`}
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
                      <div class="iter-template-top">
                        <span class="iter-template-name">${t(keys.name)}</span>
                        ${tpl.comingSoon
                          ? renderTag({ label: t('create.comingSoon'), tone: 'neutral' })
                          : tpl.requiresManager
                            ? renderTag({ label: t('d2a.managerRequiredBadge'), tone: 'accent' })
                          : ''}
                      </div>
                      <p class="iter-template-desc">${t(keys.desc)}</p>
                    </button>
                  `;
                })}
              </div>
              ${pendingSwitchTpl
                ? html`
                    <div class="d2a-switch-banner" data-testid="template-switch-confirm">
                      <strong>${t('d2a.switchConfirmTitle', { name: t(templateCopyKeys(pendingSwitchTpl.id).name) })}</strong>
                      <span class="d2a-note">${t('d2a.switchConfirmBody')}</span>
                      <ul class="d2a-switch-list">
                        ${pendingSwitchChanges.map((item) => html`<li>${item}</li>`)}
                      </ul>
                      <div class="d2a-switch-actions">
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

            <section class="fh-card iter-create-section">
              <h2 class="iter-create-section-title">${t('create.sectionBasics')}</h2>
              <div class="iter-form-grid">
                <label class="iter-field">
                  <span class="iter-field-label">${t('create.fieldTitle')}</span>
                  <input
                    class="iter-input"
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
                  <span class="iter-field-label">${t('create.fieldDirectory')}</span>
                  <input
                    class="iter-input"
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
                  <span class="iter-field-label">${t('create.fieldHost')}</span>
                  <div
                    class=${`iter-host-display ${hostState.kind === 'conflict' || hostState.kind === 'missing' ? 'iter-host-display--warn' : ''}`}
                  >
                    <span class=${`iter-host-value ${hostState.kind === 'none' ? 'iter-host-value--muted' : ''}`}>
                      ${hostDisplayText}
                    </span>
                    ${hostBadge ? renderTag(hostBadge) : ''}
                  </div>
                  <span class="iter-create-hint">${hostHintText}</span>
                </div>

                <label class="iter-field">
                  <span class="iter-field-label">${t('create.fieldDirection')}</span>
                  <input
                    class="iter-input"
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

                <label class="iter-field iter-field--full">
                  <span class="iter-field-label">${t('create.fieldChecklist')}</span>
                  <span class="iter-create-hint">${t('create.checklistHint')}</span>
                  <textarea
                    class="iter-textarea"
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

              <div class="iter-parse-box" data-testid="checklist-preview">
                ${!parsed || (parsed.tasks.length === 0 && parsed.errors.length === 0)
                  ? html`<p class="iter-create-hint">${t('create.parseEmpty')}</p>`
                  : html`
                      <div class="iter-field-label">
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
                            <ul class="iter-error-list">
                              ${parsed.errors.map(
                                (err) => html`<li>${zh ? err.messageZh : err.message}</li>`,
                              )}
                            </ul>
                          `
                        : ''}
                      ${parsed.tasks.length > 0
                        ? html`
                            <ul class="iter-parse-list">
                              ${parsed.tasks.map(
                                (item) => html`
                                  <li class="iter-parse-item">
                                    <span class="iter-parse-id">${item.id}</span>
                                    <span>${item.title}</span>
                                    ${item.dependsOn && item.dependsOn.length > 0
                                      ? html`
                                          <span class="iter-parse-deps">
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

            <section class="fh-card iter-create-section">
              <h2 class="iter-create-section-title">${t('create.sectionRoles')}</h2>
              <p class="iter-create-hint">${t('create.rolesHint')}</p>
              ${meta.agents.length === 0
                ? html`<p class="iter-create-hint">${t('create.noAgentsOnline')}</p>`
                : ''}
              <div class="iter-roles-grid">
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

            <section class="fh-card iter-create-section">
              <h2 class="iter-create-section-title">${t('create.sectionSettings')}</h2>
              <div class="iter-form-grid">
                <label class="iter-field">
                  <span class="iter-field-label">${t('create.fieldConcurrency')}</span>
                  <input
                    class="iter-input"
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
                  <span class="iter-field-label">${t('create.fieldVerification')}</span>
                  <select
                    class="iter-select"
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
                  <span class="iter-field-label">${t('create.fieldAcceptance')}</span>
                  <select
                    class="iter-select"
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

              <details class="iter-advanced">
                <summary>${t('create.advancedToggle')}</summary>
                <div class="iter-advanced-body">
                  <label class="iter-field">
                    <span class="iter-field-label">${t('create.fieldPlanReview')}</span>
                    <select
                      class="iter-select"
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

                  <label class="iter-field iter-field--full">
                    <span class="iter-field-label">${t('create.fieldPrepareCmds')}</span>
                    <textarea
                      class="iter-textarea iter-textarea--compact"
                      name="prepareCommands"
                      placeholder=${t('create.placeholderCmds')}
                      .value=${draft.prepareCommandsText}
                      @input=${(e: Event) => {
                        draft.prepareCommandsText = (e.target as HTMLTextAreaElement).value;
                        persistAndSchedulePreview(false);
                      }}
                    ></textarea>
                  </label>

                  <label class="iter-field iter-field--full">
                    <span class="iter-field-label">${t('create.fieldCheckCmds')}</span>
                    <textarea
                      class="iter-textarea iter-textarea--compact"
                      name="checkCommands"
                      placeholder=${t('create.placeholderCmds')}
                      .value=${draft.checkCommandsText}
                      @input=${(e: Event) => {
                        draft.checkCommandsText = (e.target as HTMLTextAreaElement).value;
                        persistAndSchedulePreview(false);
                      }}
                    ></textarea>
                  </label>

                  <label class="iter-field iter-field--full">
                    <span class="iter-field-label">${t('create.fieldPostCmds')}</span>
                    <textarea
                      class="iter-textarea iter-textarea--compact"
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
              </details>
            </section>

            <section class="fh-card iter-create-section" data-testid="prestart-summary">
              <h2 class="iter-create-section-title">${t('create.sectionSummary')}</h2>
              <p class="iter-create-hint">${t('create.summaryLead')}</p>

              <div class="iter-summary-grid">
                <div class="iter-summary-item">
                  <span class="iter-summary-label">${t('create.summaryAgents')}</span>
                  <span class="iter-summary-val">
                    ${summary && summary.agents.length > 0
                      ? summary.agents
                          .map((a) => `${a.agentId} (${a.roles.map((r) => t(roleLabelKey(r))).join(' / ')})`)
                          .join(t('create.summaryAgentSep'))
                      : t('create.summaryNone')}
                  </span>
                </div>

                <div class="iter-summary-item" data-testid="summary-host">
                  <span class="iter-summary-label">${t('create.summaryHost')}</span>
                  <span class="iter-summary-val iter-summary-mono">${summaryHostText}</span>
                </div>

                <div class="iter-summary-item">
                  <span class="iter-summary-label">${t('create.summaryWorkspace')}</span>
                  <span class="iter-summary-val iter-summary-mono">
                    ${summary?.directory || t('create.summaryNone')}
                    ${summary?.workspaceMode === 'worktree' && summary?.targetBranch
                      ? ` · ${summary.targetBranch}`
                      : ''}
                    ${summary?.workspaceMode ? ` (${t(workspaceModeLabelKey(summary.workspaceMode))})` : ''}
                  </span>
                </div>

                ${summary?.checkoutUpdateDir
                  ? html`
                      <div class="iter-summary-item" data-testid="summary-checkout-update-dir">
                        <span class="iter-summary-label">${t('create.summaryCheckoutUpdate')}</span>
                        <span class="iter-summary-val iter-summary-mono">
                          ${t('create.summaryCheckoutUpdateVal', {
                            dir: summary.checkoutUpdateDir,
                            branch: summary.targetBranch,
                          })}
                        </span>
                      </div>
                    `
                  : ''}

                <div class="iter-summary-item">
                  <span class="iter-summary-label">${t('create.summaryCommands')}</span>
                  <span class="iter-summary-val iter-summary-mono">
                    ${cmdLines.length > 0 ? cmdLines.join(' | ') : t('create.summaryNone')}
                  </span>
                </div>

                <div class="iter-summary-item">
                  <span class="iter-summary-label">${t('create.summaryLimits')}</span>
                  <span class="iter-summary-val">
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

                <div class="iter-summary-item">
                  <span class="iter-summary-label">${t('create.summaryRun')}</span>
                  <span class="iter-summary-val">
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

              <div class="iter-reauth-box">
                <strong>${t('create.reauthRulesTitle')}</strong>
                <div><strong>${t('create.reauthYesLabel')}</strong> ${t('create.reauthYesItems')}</div>
                <div><strong>${t('create.reauthNoLabel')}</strong> ${t('create.reauthNoItems')}</div>
              </div>

              ${allIssues.length > 0
                ? html`
                    <ul class="iter-error-list" data-testid="validation-issues">
                      <li><strong>${t('create.validationBlocked')}</strong></li>
                      ${allIssues.map((iss) => html`<li>${zh ? iss.messageZh : iss.message}</li>`)}
                    </ul>
                  `
                : ''}

              ${submitError
                ? renderNotice({
                    tone: 'err',
                    message: t('create.startFailed', { reason: submitError }),
                  })
                : ''}

              <div class="iter-start-bar">
                <span class="iter-create-hint">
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
  },
});
