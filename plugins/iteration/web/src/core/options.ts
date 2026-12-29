import rawOptions from './option-values.json' with { type: 'json' };

export const OPTION_VALUES = rawOptions as {
  readonly acceptanceMode: readonly ('on_demand' | 'all_confirm' | 'auto')[];
  readonly verificationMode: readonly ('all' | 'on_demand' | 'none')[];
  readonly planReviewMode: readonly ('first_review' | 'every_change' | 'auto')[];
  readonly workspaceMode: readonly ('worktree' | 'shared' | 'isolated')[];
  readonly afterStopPolicy: readonly ('reject' | 'queue_pending' | 'reopen')[];
  readonly scheduleMode: readonly ('enqueue_task' | 'wake_iteration')[];
  readonly scheduleKind: readonly ('cron' | 'at')[];
  readonly scheduleOverlap: readonly ('skip' | 'coalesce')[];
  readonly template: readonly ('checklist' | 'goal' | 'daemon' | 'explore')[];
};

export type AcceptanceModeValue = (typeof OPTION_VALUES.acceptanceMode)[number];
export type VerificationModeValue = (typeof OPTION_VALUES.verificationMode)[number];
export type PlanReviewModeValue = (typeof OPTION_VALUES.planReviewMode)[number];
export type WorkspaceModeValue = (typeof OPTION_VALUES.workspaceMode)[number];
export type AfterStopPolicyValue = (typeof OPTION_VALUES.afterStopPolicy)[number];
export type ScheduleModeValue = (typeof OPTION_VALUES.scheduleMode)[number];
export type ScheduleKindValue = (typeof OPTION_VALUES.scheduleKind)[number];
export type ScheduleOverlapValue = (typeof OPTION_VALUES.scheduleOverlap)[number];

export function normalizeAcceptanceMode(mode: string | undefined): AcceptanceModeValue {
  if (mode === 'all' || mode === 'all_confirm') return 'all_confirm';
  if (mode === 'auto') return 'auto';
  return 'on_demand';
}

export function workspaceModeLabelKey(mode: string): string {
  switch (mode) {
    case 'shared':
      return 'create.wsShared';
    case 'isolated':
      return 'create.wsIsolated';
    case 'worktree':
    default:
      return 'create.wsWorktree';
  }
}

export function verificationLabelKey(mode: string): string {
  switch (mode) {
    case 'on_demand':
      return 'create.verifyOnDemand';
    case 'none':
      return 'create.verifyNone';
    case 'all':
    default:
      return 'create.verifyAll';
  }
}

export function acceptanceLabelKey(mode: string): string {
  switch (mode) {
    case 'all_confirm':
    case 'all':
      return 'create.acceptAll';
    case 'auto':
      return 'create.acceptAuto';
    case 'on_demand':
    default:
      return 'create.acceptOnDemand';
  }
}

export function planReviewLabelKey(mode: string): string {
  switch (mode) {
    case 'every_change':
      return 'create.planEveryChange';
    case 'auto':
      return 'create.planAuto';
    case 'first_review':
    default:
      return 'create.planFirstReview';
  }
}

export function afterStopLabelKey(mode: string): string {
  switch (mode) {
    case 'queue_pending':
      return 'd2a.afterStopQueue';
    case 'reopen':
      return 'd2a.afterStopReopen';
    case 'reject':
    default:
      return 'd2a.afterStopReject';
  }
}

export function scheduleModeLabelKey(mode: string): string {
  return mode === 'wake_iteration' ? 'd2a.scheduleModeWake' : 'd2a.scheduleModeEnqueue';
}

export function scheduleKindLabelKey(kind: string): string {
  return kind === 'at' ? 'd2a.scheduleKindAt' : 'd2a.scheduleKindCron';
}

export function scheduleOverlapLabelKey(mode: string): string {
  return mode === 'coalesce' ? 'd2a.scheduleOverlapCoalesce' : 'd2a.scheduleOverlapSkip';
}
