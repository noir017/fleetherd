import type { LandingHold } from './landing-hold.js';
import '../i18n/board.js';
import { translate } from './i18n.js';
import type { IterationSummary } from './types.js';

export type BoardColumnId =
  | 'waiting_human'
  | 'running'
  | 'verifying'
  | 'queued'
  | 'blocked'
  | 'done';

export const BOARD_COLUMN_ORDER: readonly BoardColumnId[] = [
  'waiting_human',
  'running',
  'verifying',
  'queued',
  'blocked',
  'done',
];

export const DEFAULT_COLUMN_PAGE_SIZE = 24;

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

export interface ColumnSlice<T> {
  readonly visible: readonly T[];
  readonly hiddenCount: number;
  readonly total: number;
}

export function orderBoardColumns(columns: readonly BoardColumnView[]): BoardColumnView[] {
  const byId = new Map<BoardColumnId, BoardColumnView>();
  for (const col of columns) {
    byId.set(col.id, col);
  }
  return BOARD_COLUMN_ORDER.map((id) => byId.get(id) ?? { id, count: 0, tasks: [] });
}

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

export function filterBoardColumns(
  columns: readonly BoardColumnView[],
  query: string,
  filterMode: BoardFilterMode,
  focusColumn: BoardColumnId | 'all' = 'all',
): BoardColumnView[] {
  const ordered = orderBoardColumns(columns);
  const scoped = focusColumn === 'all' ? ordered : ordered.filter((c) => c.id === focusColumn);
  return scoped.map((col) => {
    const tasks = col.tasks.filter((card) => matchesTaskFilter(card, query, filterMode));
    return { id: col.id, count: tasks.length, tasks };
  });
}

export function sliceColumnTasks<T>(tasks: readonly T[], limit: number): ColumnSlice<T> {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_COLUMN_PAGE_SIZE;
  if (tasks.length <= safeLimit) {
    return { visible: tasks, hiddenCount: 0, total: tasks.length };
  }
  return {
    visible: tasks.slice(0, safeLimit),
    hiddenCount: tasks.length - safeLimit,
    total: tasks.length,
  };
}

export function nextColumnLimit(current: number, step: number = DEFAULT_COLUMN_PAGE_SIZE): number {
  const base = Number.isFinite(current) && current > 0 ? Math.floor(current) : DEFAULT_COLUMN_PAGE_SIZE;
  const inc = Number.isFinite(step) && step > 0 ? Math.floor(step) : DEFAULT_COLUMN_PAGE_SIZE;
  return base + inc;
}

export function formatResumeTime(resumeAtMs: number, nowMs: number, locale: string): string {
  if (!Number.isFinite(resumeAtMs) || resumeAtMs <= 0) return '';
  const diffMin = Math.max(1, Math.round((resumeAtMs - nowMs) / 60_000));
  const date = new Date(resumeAtMs);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const clock = `${hh}:${mm}`;
  if (resumeAtMs <= nowMs) {
    return translate(locale, 'board.resumeShortly');
  }
  if (diffMin < 60) {
    return translate(locale, 'board.resumeInMinutes', { min: diffMin, clock });
  }
  const hrs = Math.floor(diffMin / 60);
  const rem = diffMin % 60;
  if (hrs < 24) {
    return rem > 0
      ? translate(locale, 'board.resumeInHoursMinutes', { hrs, min: rem, clock })
      : translate(locale, 'board.resumeInHours', { hrs, clock });
  }
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const da = String(date.getDate()).padStart(2, '0');
  return `${mo}-${da} ${clock}`;
}

export function normalizePriority(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(-999, Math.min(999, parsed));
}
