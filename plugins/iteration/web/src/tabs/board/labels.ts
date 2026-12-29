import { waitReasonText } from '../../core/wait-reason.js';
import type { UiBadgeTone } from 'fleetherd-webview-sdk';
import type { BoardColumnId, ConfirmationTrigger } from '../../core/board-state.js';

export type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

export function columnLabel(id: BoardColumnId, t: TranslateFn): string {
  switch (id) {
    case 'waiting_human':
      return t('board.colWaitingHuman');
    case 'running':
      return t('board.colRunning');
    case 'verifying':
      return t('board.colVerifying');
    case 'queued':
      return t('board.colQueued');
    case 'blocked':
      return t('board.colBlocked');
    case 'done':
      return t('board.colDone');
  }
}

export function taskStatusLabel(status: string, t: TranslateFn): string {
  switch (status) {
    case 'pending_accept':
      return t('board.statusPendingAccept');
    case 'pending_approval':
      return t('board.statusPendingApproval');
    case 'reopened':
      return t('board.statusReopened');
    case 'running':
      return t('board.statusRunning');
    case 'verifying':
      return t('board.statusVerifying');
    case 'queued':
      return t('board.statusQueued');
    case 'blocked':
      return t('board.statusBlocked');
    case 'failed':
      return t('board.statusFailed');
    case 'accepted':
      return t('board.statusAccepted');
    case 'skipped':
      return t('board.statusSkipped');
    case 'cancelled':
      return t('board.statusCancelled');
    default:
      return t('board.statusQueued');
  }
}

export function taskStatusTone(status: string): UiBadgeTone {
  switch (status) {
    case 'pending_accept':
    case 'pending_approval':
    case 'reopened':
      return 'warn';
    case 'running':
    case 'verifying':
      return 'accent';
    case 'blocked':
    case 'failed':
      return 'err';
    case 'accepted':
      return 'ok';
    default:
      return 'neutral';
  }
}

export function waitingKindLabel(kind: string | undefined, t: TranslateFn): string {
  switch (kind) {
    case 'accept':
      return t('board.waitingAccept');
    case 'plan_approval':
      return t('board.waitingPlanApproval');
    case 'landing':
      return t('board.waitingLanding');
    case 'reopened':
      return t('board.waitingReopened');
    case 'blocked':
      return t('board.waitingBlocked');
    default:
      return '';
  }
}

export function triggerLabel(trigger: ConfirmationTrigger, t: TranslateFn): string {
  if (trigger.detail && trigger.detail.trim()) {
    const raw = trigger.code ? `${trigger.code}: ${trigger.detail.trim()}` : trigger.detail.trim();
    return waitReasonText(raw, t);
  }
  if (trigger.code && trigger.code.trim()) {
    return waitReasonText(trigger.code.trim(), t);
  }
  return t('board.triggerOther');
}

/** Deduplicated trigger labels excluding any already shown in waitingSummary. */
export function extraTriggerLabels(
  triggers: readonly ConfirmationTrigger[] | undefined,
  summaryText: string,
  t: TranslateFn,
  limit?: number,
): string[] {
  if (!triggers || triggers.length === 0) return [];
  const out: string[] = [];
  for (const tr of triggers) {
    const label = triggerLabel(tr, t);
    if (!label || label === summaryText || out.includes(label)) continue;
    out.push(label);
    if (limit !== undefined && out.length >= limit) break;
  }
  return out;
}

export function roleLabel(role: string, t: TranslateFn): string {
  switch (role) {
    case 'verifier':
      return t('board.detailRoleVerifier');
    case 'manager':
      return t('board.detailRoleManager');
    case 'worker':
    default:
      return t('board.detailRoleWorker');
  }
}

export function verifyOutcomeLabel(outcome: string, t: TranslateFn): string {
  switch (outcome) {
    case 'passed':
      return t('board.verifyPassed');
    case 'rejected':
      return t('board.verifyRejected');
    case 'failed':
      return t('board.verifyFailed');
    case 'waived':
      return t('board.verifyWaived');
    default:
      return t('board.verifyRunning');
  }
}

export function verifyOutcomeTone(outcome: string): UiBadgeTone {
  switch (outcome) {
    case 'passed':
    case 'waived':
      return 'ok';
    case 'rejected':
    case 'failed':
      return 'err';
    default:
      return 'accent';
  }
}
