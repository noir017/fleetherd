import type { LandingHold } from '../../core/landing-hold.js';
import type { PendingDecisionItem } from '../../core/d2c-state.js';

export interface OutcomesIterationMeta {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly verificationMode: 'all' | 'on_demand' | 'none';
  readonly acceptanceMode: 'auto' | 'on_demand' | 'all_confirm';
}

export interface OutcomesCounts {
  readonly totalTasks: number;
  readonly acceptedCount: number;
  readonly pendingAcceptCount: number;
  readonly waivedCount: number;
  readonly undeliveredCount: number;
  readonly staleCount: number;
  readonly artifactCount: number;
}

export interface OutcomesCompletionSummary {
  readonly id: number;
  readonly active: boolean;
  readonly stopReason: string;
  readonly stopDetail?: string;
  readonly succeededCount: number;
  readonly pendingAcceptCount?: number;
  readonly blockedCount?: number;
  readonly failedCount: number;
  readonly waitingHumanCount: number;
  readonly skippedOrCancelledCount: number;
  readonly totalTasks: number;
  readonly nextWakeAt?: number;
  readonly nextStep?: string;
  readonly waitingHumanItems?: readonly string[];
  readonly acceptedAnyway?: readonly string[];
  readonly totalTokens: number;
  readonly managerTokens: number;
  readonly workerTokens: number;
  readonly reviewerTokens: number;
  readonly unknownTurnCount: number;
  readonly onNewTaskAfterStop?: string;
  readonly summaryText: string;
  /** Done, but on a branch of its own: the target branch does not have these yet. Gone once it is merged back. */
  readonly fallbackBranch?: string;
  readonly fallbackTargetRef?: string;
  readonly fallbackTaskIds?: readonly string[];
  readonly completedAt: number;
}

export type ArtifactPreviewKind =
  | 'text'
  | 'markdown'
  | 'image'
  | 'download_only'
  | 'directory'
  | 'git_commit'
  | 'link';

export interface OutcomesArtifactItem {
  readonly refId: string;
  readonly attemptNo: number;
  readonly kind: 'file' | 'directory' | 'git_commit' | 'link';
  readonly title?: string;
  readonly host?: string;
  readonly workspaceRoot?: string;
  readonly relPath?: string;
  readonly commitSha?: string;
  readonly linkUrl?: string;
  readonly digest: string;
  readonly sizeBytes: number;
  readonly fileCount: number;
  readonly status: string;
  readonly lastCheckNote?: string;
  readonly previewKind: ArtifactPreviewKind;
  readonly tooLargeForPreview?: boolean;
  readonly tooLargeForDownload?: boolean;
  readonly maxPreviewBytes?: number;
  readonly maxDownloadBytes?: number;
  readonly isRemote?: boolean;
  readonly createdAt: number;
  readonly verifiedAt?: number;
}

export interface OutcomesCodeDelivery {
  readonly branch?: string;
  readonly targetRef?: string;
  readonly baseCommit?: string;
  readonly headCommit?: string;
  readonly landedCommit?: string;
  readonly changedFiles: readonly string[];
  readonly outOfScopeFiles?: readonly string[];
  readonly violations?: readonly string[];
  readonly landingState?: string;
  readonly conflictFiles?: readonly string[];
  readonly failedCommand?: string;
  readonly failureOutput?: string;
  readonly failureReason?: string;
  readonly pushAttempted?: boolean;
  readonly pushSucceeded?: boolean;
  readonly pushError?: string;
  readonly fallbackBranch?: string;
  readonly canLoadDiff: boolean;
}

export interface OutcomesNonGitDiffSummary {
  readonly added?: readonly string[];
  readonly modified?: readonly string[];
  readonly deleted?: readonly string[];
}

export interface OutcomesNonGitDelivery {
  readonly workspaceMode?: string;
  readonly status?: string;
  readonly reason?: string;
  readonly detail?: string;
  readonly preservedDirRel?: string;
  readonly preservedCount?: number;
  readonly cleanedIsolated?: boolean;
  readonly diffSummary?: OutcomesNonGitDiffSummary;
}

export interface OutcomesEvidenceItem {
  readonly kind: string;
  readonly command?: string;
  readonly exitCode?: number;
  readonly artifactRef?: string;
  readonly artifactDigest?: string;
  readonly location?: string;
  readonly linkUrl?: string;
  readonly summary: string;
}

export interface OutcomesVerificationView {
  readonly state: 'passed' | 'waived' | 'rejected' | 'invalidated' | 'running' | 'failed' | 'none';
  readonly verificationNo?: number;
  readonly attemptNo?: number;
  readonly policyMode?: string;
  readonly decisionSource?: string;
  readonly decisionReason?: string;
  readonly verdictSummary?: string;
  readonly evidence?: readonly OutcomesEvidenceItem[];
  readonly findings?: readonly string[];
  readonly artifactManifestHash?: string;
  readonly currentManifestHash?: string;
  readonly stale: boolean;
  readonly staleReason?: string;
  readonly requestHumanAccept?: boolean;
  readonly humanAcceptReason?: string;
  readonly verdictAt?: number;
  readonly invalidatedAt?: number;
  readonly invalidatedReason?: string;
  readonly topicId?: string;
}

export interface OutcomesAcceptanceView {
  readonly status: string;
  readonly decidedBy?: string;
  readonly decidedAt?: number;
  readonly reason?: string;
  readonly acceptedAnyway?: boolean;
  readonly triggers?: readonly string[];
  readonly canAccept: boolean;
  readonly canReject: boolean;
  readonly expectedManifestHash?: string;
}

export interface OutcomesTaskItem {
  readonly taskId: string;
  readonly title: string;
  readonly status: string;
  readonly kind: string;
  readonly currentAttempt: number;
  readonly needsRecheck?: boolean;
  readonly recheckReason?: string;
  readonly deliveryState: 'undelivered' | 'delivered' | 'pending_accept' | 'accepted' | 'rejected' | 'failed';
  readonly deliverySummary?: string;
  readonly waitingForHuman?: boolean;
  readonly waitReason?: string;
  readonly waitDetail?: string;
  readonly canReopen?: boolean;
  readonly artifacts: readonly OutcomesArtifactItem[];
  readonly codeDelivery?: OutcomesCodeDelivery;
  readonly nonGitDelivery?: OutcomesNonGitDelivery;
  readonly verification: OutcomesVerificationView;
  readonly acceptance: OutcomesAcceptanceView;
}

export interface OutcomesBatchArtifactBrief {
  readonly refId: string;
  readonly kind: string;
  readonly title?: string;
  readonly location?: string;
}

export interface OutcomesBatchItem {
  readonly taskId: string;
  readonly title: string;
  readonly artifactCount: number;
  readonly verificationState: string;
  readonly expectedManifestHash?: string;
  readonly summary?: string;
  readonly artifacts: readonly OutcomesBatchArtifactBrief[];
}

export interface OutcomesResponse {
  readonly iteration: OutcomesIterationMeta;
  readonly landingHold?: LandingHold | null;
  readonly completionSummary?: OutcomesCompletionSummary | null;
  readonly waitingDecisions?: readonly PendingDecisionItem[];
  readonly counts: OutcomesCounts;
  readonly batchAcceptable: readonly OutcomesBatchItem[];
  readonly tasks: readonly OutcomesTaskItem[];
  readonly revision: number;
  readonly latestSeq: number;
}

export interface OutcomesDirEntry {
  readonly name: string;
  readonly subPath: string;
  readonly dir: boolean;
  readonly previewKind: ArtifactPreviewKind;
}

export interface OutcomesPreviewResponse {
  readonly refId: string;
  readonly kind: string;
  readonly previewKind?: ArtifactPreviewKind;
  readonly host?: string;
  readonly workspaceRoot?: string;
  readonly relPath?: string;
  readonly subPath?: string;
  readonly filename?: string;
  readonly title?: string;
  readonly commitSha?: string;
  readonly linkUrl?: string;
  readonly safe?: boolean;
  readonly missing?: boolean;
  readonly stale?: boolean;
  readonly sizeBytes?: number;
  readonly digest?: string;
  readonly liveDigest?: string;
  readonly mimeType?: string;
  readonly content?: string;
  readonly encoding?: string;
  readonly truncated?: boolean;
  readonly tooLarge?: boolean;
  readonly maxPreviewBytes?: number;
  readonly maxDownloadBytes?: number;
  readonly canDownload?: boolean;
  readonly entries?: readonly OutcomesDirEntry[];
}

export interface OutcomesDiffResponse {
  readonly taskId: string;
  readonly attemptNo: number;
  readonly host?: string;
  readonly branch?: string;
  readonly targetRef?: string;
  readonly baseCommit?: string;
  readonly headCommit?: string;
  readonly landedCommit?: string;
  readonly changedFiles?: readonly string[];
  readonly diff: string;
  readonly truncated?: boolean;
  readonly diffError?: string;
  readonly landingState?: string;
  readonly conflictFiles?: readonly string[];
  readonly failedCommand?: string;
  readonly failureOutput?: string;
  readonly failureReason?: string;
}

export interface OutcomesBatchAcceptResponse {
  readonly results: readonly {
    readonly taskId: string;
    readonly ok: boolean;
    readonly status?: string;
    readonly error?: string;
  }[];
  readonly acceptedCount: number;
  readonly failedCount: number;
  readonly revision: number;
  readonly latestSeq: number;
}
