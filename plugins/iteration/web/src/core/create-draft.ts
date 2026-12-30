import type { D2aTemplateMeta } from './d2a-create-helpers.js';
import { normalizeAcceptanceMode } from './options.js';

/** The form a new iteration is made from, as kept in this browser and sent to the plugin; no page here. */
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
  const { worker, reviewer, manager } = draft.roles;
  const [first, ...others] = worker;
  if (!first) return { kind: 'none', host: '' };
  const host = resolveAgentHost(first.agentId, agents);
  const hosts = new Set<string>();
  const missing = new Set<string>();
  if (host) hosts.add(host);
  else missing.add(first.agentId);
  for (const { agentId } of [...others, ...reviewer, ...manager]) {
    const value = resolveAgentHost(agentId, agents);
    if (value) hosts.add(value);
    else missing.add(agentId);
  }
  if (missing.size) return { kind: 'missing', host, missingAgents: [...missing] };
  if (hosts.size > 1) return { kind: 'conflict', host, hosts: [...hosts] };
  return { kind: 'resolved', host, isRemote: host !== 'local' };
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

