import type { LandingHold } from './landing-hold.js';
import type { IterationSummary } from './types.js';

export type BoardColumnId =
  | 'waiting_human'
  | 'running'
  | 'verifying'
  | 'queued'
  | 'blocked'
  | 'done';

export interface ConfirmationTrigger {
  readonly code: string;
  readonly detail?: string;
}

export interface BoardLimitNotice {
  readonly kind:
    | 'waiting_for_grant'
    | 'paused_scheduling'
    | 'paused_immediate'
    | 'outside_time_window'
    | 'deadline_reached'
    | 'max_tasks_reached'
    | 'schedule_window'
    | 'daily_token_limit'
    | 'agent_quota'
    | 'all_agents_unavailable'
    | 'landing_hold'
    | string;
  readonly hold?: LandingHold;
  readonly reason?: string;
  readonly resumeAt?: number;
  readonly agents?: readonly string[];
  readonly scope?: 'worker' | 'manager' | 'all' | string;
  readonly used?: number;
  readonly limit?: number;
}

export interface ActivePauseRecord {
  readonly iterationId: string;
  readonly mode: string;
  readonly reason?: string;
  readonly pausedBy?: string;
  readonly pausedAt: number;
}

export interface PendingConfirmationRecord {
  readonly confirmationId: string;
  readonly iterationId: string;
  readonly action: 'terminate' | 'delete' | string;
  readonly actor?: string;
  readonly cardId?: string;
  readonly reason?: string;
  readonly status?: string;
  readonly requestedAt?: number;
  readonly expiresAt?: number;
}

export interface BoardLifecycleView {
  readonly status: IterationSummary['status'];
  readonly activePause?: ActivePauseRecord;
  readonly pendingConfirmations?: readonly PendingConfirmationRecord[];
  readonly canPauseScheduling: boolean;
  readonly canPauseImmediate: boolean;
  readonly canResume: boolean;
  readonly canTerminate: boolean;
  readonly canDelete: boolean;
  readonly activeSessionCount: number;
  readonly queuedCount: number;
}

export interface BoardTaskCard {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly column: BoardColumnId;
  readonly priority: number;
  readonly seq: number;
  readonly version: number;
  readonly currentAttempt: number;
  readonly source: string;
  readonly kind: string;
  readonly waitReason?: string;
  readonly needsRecheck?: boolean;
  readonly recheckReason?: string;
  readonly recheckSourceTaskId?: string;
  readonly waitingKind?: 'accept' | 'landing' | 'plan_approval' | 'reopened' | 'blocked' | string;
  readonly waitingSummary?: string;
  readonly waitingTriggers?: readonly ConfirmationTrigger[];
  readonly humanConfirmMarked?: boolean;
  readonly canAccept: boolean;
  readonly canReject: boolean;
  readonly canMarkHumanConfirm: boolean;
  readonly canReorder: boolean;
  readonly canSkip: boolean;
  readonly canReopen: boolean;
  readonly activeAgentId?: string;
  readonly activeTopicId?: string;
  readonly reworkCount?: number;
  readonly verificationOutcome?: string;
  /** Taken by a person although no verification had passed it. */
  readonly acceptedAnyway?: boolean;
  readonly changedFileCount?: number;
  readonly updatedAt: number;
  readonly lastRun?: RunBrief;
  /** The commit the task's worktree ended on, when it moved past its base. */
  readonly headCommit?: string;
  readonly verifyTopicId?: string;
  readonly verifyAgentId?: string;
  readonly verifySummary?: string;
  readonly acceptStatus?: string;
  readonly landingStatus?: string;
  /** Prerequisites not accepted yet. */
  readonly dependsOn?: readonly string[];
}

/** The latest work attempt. `delivered`: the plugin received the worker's result; `summary` is what it submitted. */
export interface RunBrief {
  readonly attemptNo: number;
  readonly agentId?: string;
  readonly topicId?: string;
  readonly state: string;
  readonly outcomeReason?: string;
  readonly failure?: string;
  readonly delivered: boolean;
  readonly summary?: string;
  readonly finishedAt?: number;
}

export interface BoardColumnView {
  readonly id: BoardColumnId;
  readonly count: number;
  readonly tasks: readonly BoardTaskCard[];
}

export interface BoardResponse {
  readonly iteration: IterationSummary;
  readonly lifecycle: BoardLifecycleView;
  readonly limits: readonly BoardLimitNotice[];
  readonly columns: readonly BoardColumnView[];
  readonly mainTopicId?: string;
  readonly revision: number;
  readonly latestSeq: number;
}

export interface TaskAttemptView {
  readonly attemptNo: number;
  readonly role: string;
  readonly agentId: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly status: string;
  readonly sessionState?: string;
  readonly controlStatus?: string;
  readonly topicId?: string;
  readonly summary?: string;
  readonly errorMessage?: string;
  readonly outcomeReason?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export interface ReworkReasonView {
  readonly source: string;
  readonly attemptNo?: number;
  readonly reason: string;
  readonly actor?: string;
  readonly createdAt: number;
}

export interface VerificationView {
  readonly verificationNo: number;
  readonly attemptNo: number;
  readonly outcome: string;
  readonly decisionSource?: string;
  readonly agentId?: string;
  readonly topicId?: string;
  readonly summary?: string;
  readonly outcomeReason?: string;
  readonly evidence?: readonly string[];
  readonly findings?: readonly string[];
  readonly requestHuman?: boolean;
  readonly humanAcceptReason?: string;
  readonly invalidatedReason?: string;
  readonly createdAt: number;
  readonly finishedAt?: number;
}

export interface AcceptanceView {
  readonly acceptanceNo: number;
  readonly attemptNo: number;
  readonly status: string;
  readonly policyMode?: string;
  readonly decisionSource?: string;
  readonly acceptedAnyway?: boolean;
  readonly decidedBy?: string;
  readonly reason?: string;
  readonly triggers?: readonly ConfirmationTrigger[];
  readonly landingStatus?: string;
  readonly landingDetail?: string;
  readonly createdAt: number;
  readonly decidedAt?: number;
}

export interface TaskWorktreeSummary {
  readonly branch?: string;
  readonly baseRef?: string;
  readonly targetRef?: string;
  readonly headCommit?: string;
  readonly outOfScopeFiles?: readonly string[];
}

export interface TaskRecord {
  readonly id: string;
  readonly iterationId: string;
  readonly title: string;
  readonly description?: string;
  readonly acceptanceCriteria?: string;
  readonly status: string;
  readonly priority: number;
  readonly seq: number;
  readonly version: number;
  readonly currentAttempt: number;
  readonly waitReason?: string;
  readonly needsRecheck?: boolean;
  readonly recheckReason?: string;
  readonly recheckSourceTaskId?: string;
  readonly updatedAt: number;
}

export interface TaskDetailResponse {
  readonly task: TaskRecord;
  readonly column: BoardColumnId;
  readonly humanConfirmMarked: boolean;
  readonly humanConfirmReason?: string;
  readonly canAccept: boolean;
  readonly canAcceptAnyway?: boolean;
  readonly canReject: boolean;
  readonly canMarkHumanConfirm: boolean;
  readonly canReorder: boolean;
  readonly canSkip: boolean;
  readonly canReopen: boolean;
  readonly waitingKind?: string;
  readonly waitingSummary?: string;
  readonly waitingDetail?: string;
  readonly waitingTriggers?: readonly ConfirmationTrigger[];
  readonly attempts: readonly TaskAttemptView[];
  readonly reworkReasons: readonly ReworkReasonView[];
  readonly verifications: readonly VerificationView[];
  readonly acceptances: readonly AcceptanceView[];
  readonly changedFiles: readonly string[];
  readonly worktree?: TaskWorktreeSummary | null;
  readonly affectedDownstream?: readonly string[];
  readonly revision: number;
  readonly latestSeq: number;
}

export type BoardFilterMode = 'all' | 'needs_recheck' | 'human_marked';

export function matchesTaskFilter(
  card: BoardTaskCard,
  query: string,
  filterMode: BoardFilterMode,
): boolean {
  if (filterMode === 'needs_recheck' && !card.needsRecheck) return false;
  if (filterMode === 'human_marked' && !card.humanConfirmMarked) return false;

  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    card.id,
    card.title,
    card.activeAgentId ?? '',
    card.waitingSummary ?? '',
    card.waitReason ?? '',
  ]
    .join('\n')
    .toLowerCase();
  return hay.includes(q);
}

export function normalizePriority(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(-999, Math.min(999, parsed));
}
