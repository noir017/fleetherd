import type { RequestOptions } from './plugin.js';

export const INSTRUCTIONS_MANAGE_CAPABILITY = 'instructions.manage' as const;

export const INSTRUCTIONS_METHODS = {
  get: 'instructions.get',
  propose: 'instructions.propose',
  proposals: 'instructions.proposals',
  versions: 'instructions.versions',
} as const;

export type InstructionProposalStatus = 'pending' | 'applied' | 'rejected' | 'expired' | 'superseded';

export interface ActiveInstructionsView {
  readonly pluginId: string;
  readonly activeVersion: number;
  readonly content: string;
  readonly sha256: string;
  readonly updatedAt: number;
  readonly pendingCount: number;
}

export interface InstructionProposalRecord {
  readonly id: string;
  readonly baseVersion: number;
  readonly baseSha256: string;
  readonly proposedContent: string;
  readonly proposedSha256: string;
  readonly diff: string;
  readonly reason: string;
  readonly proposer: string;
  readonly proposerRole: string;
  readonly proposerConversationId?: string;
  readonly proposerTurn?: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: InstructionProposalStatus;
  readonly resolvedAt?: number;
  readonly resolvedBy?: string;
  readonly resolutionReason?: string;
  readonly appliedVersion?: number;
}

export interface InstructionVersionEntry {
  readonly version: number;
  readonly content: string;
  readonly sha256: string;
  readonly reason: string;
  readonly actor: string;
  readonly appliedAt: number;
  readonly proposalId?: string;
  readonly rollbackFrom?: number;
}

export interface ProposeInstructionsParams {
  readonly content: string;
  readonly reason: string;
  readonly baseVersion?: number;
  readonly ttlMs?: number;
  readonly proposerRole?: 'ordinary' | 'main' | 'duty' | 'work';
  readonly proposerConversationId?: string;
  readonly proposerTurn?: number;
}

export interface ProposeInstructionsResult {
  readonly proposal: InstructionProposalRecord;
}

export interface ListInstructionProposalsParams {
  readonly status?: InstructionProposalStatus;
}

export interface ListInstructionProposalsResult {
  readonly proposals: readonly InstructionProposalRecord[];
}

export interface ListInstructionVersionsResult {
  readonly versions: readonly InstructionVersionEntry[];
}

export interface InstructionsRpcCaller {
  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<TResult>;
}

export function getInstructions(
  caller: InstructionsRpcCaller,
  options?: RequestOptions
): Promise<ActiveInstructionsView> {
  return caller.request<ActiveInstructionsView>(INSTRUCTIONS_METHODS.get, {}, options);
}

export function proposeInstructions(
  caller: InstructionsRpcCaller,
  params: ProposeInstructionsParams,
  options?: RequestOptions
): Promise<ProposeInstructionsResult> {
  const wire: Record<string, unknown> = {
    content: params.content,
    reason: params.reason,
  };
  if (params.baseVersion !== undefined) wire.baseVersion = params.baseVersion;
  if (params.ttlMs !== undefined) wire.ttlMs = params.ttlMs;
  if (params.proposerRole !== undefined) wire.proposerRole = params.proposerRole;
  if (params.proposerConversationId !== undefined) wire.proposerConversationId = params.proposerConversationId;
  if (params.proposerTurn !== undefined) wire.proposerTurn = params.proposerTurn;
  return caller.request<ProposeInstructionsResult>(INSTRUCTIONS_METHODS.propose, wire, options);
}

export function listInstructionProposals(
  caller: InstructionsRpcCaller,
  params: ListInstructionProposalsParams = {},
  options?: RequestOptions
): Promise<ListInstructionProposalsResult> {
  const wire: Record<string, unknown> = {};
  if (params.status !== undefined) wire.status = params.status;
  return caller.request<ListInstructionProposalsResult>(INSTRUCTIONS_METHODS.proposals, wire, options);
}

export function listInstructionVersions(
  caller: InstructionsRpcCaller,
  options?: RequestOptions
): Promise<ListInstructionVersionsResult> {
  return caller.request<ListInstructionVersionsResult>(INSTRUCTIONS_METHODS.versions, {}, options);
}
