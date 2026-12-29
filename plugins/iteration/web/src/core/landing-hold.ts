import type { TabContext } from './types.js';

/** Work that is landed but waits on a branch of its own. The board, the results and "waiting for me" word it from here. */
export interface LandingHold {
  readonly branch: string;
  readonly targetRef: string;
  readonly dir?: string;
  readonly reason: string;
  readonly files?: readonly string[];
  readonly taskIds?: readonly string[];
}

/** The same as far as the list and the title of an iteration need it. */
export type HeldWork = Pick<LandingHold, 'branch' | 'targetRef' | 'taskIds'>;

/** Beside the status: "completed" alone would say that the target branch has all of it. */
export function heldTag(hold: HeldWork, t: TabContext['t']): string {
  const count = hold.taskIds?.length ?? 0;
  return count > 0 ? t('hold.tag', { count, target: hold.targetRef }) : t('hold.tagSome', { target: hold.targetRef });
}

const REASONS: readonly string[] = [
  'overlap_files',
  'operation_in_progress',
  'checkout_outside_root',
  'checkout_ff_not_granted',
  'target_branch_busy',
  'fallback_branch_not_granted',
  'merge_conflict',
  'check_failed',
];

export function landingHoldText(hold: LandingHold, t: TabContext['t']): string {
  const why = t(`hold.reason.${REASONS.includes(hold.reason) ? hold.reason : 'other'}`, {
    dir: hold.dir || '',
    branch: hold.branch,
    target: hold.targetRef,
  });
  const count = hold.taskIds?.length ?? 0;
  return t(count > 0 ? 'hold.textCount' : 'hold.text', { count, branch: hold.branch, target: hold.targetRef, why });
}
