import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { StateFile } from '../../platform/state-file.js';
import { validateInstructionText } from '../instructions.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import { PLUGIN_DATA_DIR_NAME } from './storage.js';

export const INSTRUCTIONS_MANAGE_CAPABILITY = 'instructions.manage' as const;

export const INSTRUCTIONS_METHODS = {
  get: 'instructions.get',
  propose: 'instructions.propose',
  proposals: 'instructions.proposals',
  versions: 'instructions.versions',
} as const;

export const DEFAULT_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_PROPOSAL_TTL_MS = 1_000;
export const MAX_PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_VERSIONS = 100;
const MAX_STORED_PROPOSALS = 100;
const FILE_VERSION = 1;
const INSTRUCTIONS_FILENAME = 'instructions.json';

export type InstructionProposalStatus = 'pending' | 'applied' | 'rejected' | 'expired' | 'superseded';

export type InstructionCallerRole = 'ordinary' | 'main' | 'duty' | 'work' | 'operator';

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

export interface InstructionProposalRecord {
  readonly id: string;
  readonly baseVersion: number;
  readonly baseSha256: string;
  readonly proposedContent: string;
  readonly proposedSha256: string;
  readonly diff: string;
  readonly reason: string;
  readonly proposer: string;
  readonly proposerRole: InstructionCallerRole;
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

export interface ActiveInstructionsView {
  readonly pluginId: string;
  readonly activeVersion: number;
  readonly content: string;
  readonly sha256: string;
  readonly updatedAt: number;
  readonly pendingCount: number;
}

interface StoredPluginInstructions {
  version: 1;
  activeVersion: number;
  activeContent: string;
  activeSha256: string;
  updatedAt: number;
  versions: InstructionVersionEntry[];
  proposals: InstructionProposalRecord[];
}

export interface ProposeInstructionInput {
  readonly content: string;
  readonly reason: string;
  readonly baseVersion?: number;
  readonly ttlMs?: number;
  readonly proposer?: string;
  readonly proposerRole?: InstructionCallerRole;
  readonly proposerConversationId?: string;
  readonly proposerTurn?: number;
}

export interface ApplyInstructionProposalInput {
  readonly proposalId: string;
  readonly confirmed: boolean;
  readonly content?: string;
  readonly reason?: string;
  readonly actor: string;
  readonly callerRole: InstructionCallerRole;
  readonly callerConversationId?: string;
  readonly callerTurn?: number;
}

export interface RejectInstructionProposalInput {
  readonly proposalId: string;
  readonly reason?: string;
  readonly actor: string;
  readonly callerRole: InstructionCallerRole;
}

export interface RollbackInstructionsInput {
  readonly targetVersion?: number;
  readonly confirmed: boolean;
  readonly reason?: string;
  readonly actor: string;
  readonly callerRole: InstructionCallerRole;
}

export type InstructionMutationCode =
  | 'duty_cannot_self_approve'
  | 'confirmation_required'
  | 'same_turn_self_approval'
  | 'proposal_not_found'
  | 'proposal_not_pending'
  | 'proposal_expired'
  | 'stale_base_version'
  | 'invalid_content'
  | 'invalid_version';

export type InstructionProposeResult =
  | { readonly ok: true; readonly proposal: InstructionProposalRecord }
  | { readonly ok: false; readonly code: InstructionMutationCode; readonly error: string };

export type InstructionApplyResult =
  | {
      readonly ok: true;
      readonly active: ActiveInstructionsView;
      readonly proposal: InstructionProposalRecord;
      readonly version: InstructionVersionEntry;
    }
  | { readonly ok: false; readonly code: InstructionMutationCode; readonly error: string };

export type InstructionRejectResult =
  | { readonly ok: true; readonly proposal: InstructionProposalRecord }
  | { readonly ok: false; readonly code: InstructionMutationCode; readonly error: string };

export type InstructionRollbackResult =
  | {
      readonly ok: true;
      readonly active: ActiveInstructionsView;
      readonly version: InstructionVersionEntry;
    }
  | { readonly ok: false; readonly code: InstructionMutationCode; readonly error: string };

export interface PluginInstructionsStoreOptions {
  readonly baseDir: string;
  readonly clock?: { readonly now: () => number };
  readonly onLog?: (message: string) => void;
}

const EMPTY_SHA256 = createHash('sha256').update('', 'utf8').digest('hex');

function defaultState(): StoredPluginInstructions {
  return {
    version: FILE_VERSION,
    activeVersion: 0,
    activeContent: '',
    activeSha256: EMPTY_SHA256,
    updatedAt: 0,
    versions: [],
    proposals: [],
  };
}

/** Simple deterministic line-level unified diff between two instruction texts. */
export function buildInstructionDiff(before: string, after: string, baseVersion: number): string {
  const oldLines = before === '' ? [] : before.split('\n');
  const newLines = after === '' ? [] : after.split('\n');
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  if (removed.length === 0 && added.length === 0) {
    return `(no changes from v${baseVersion})`;
  }
  const header = `--- v${baseVersion}\n+++ proposed\n@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`;
  const body = [...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)];
  return `${header}\n${body.join('\n')}`;
}

function isNonHumanRole(role: InstructionCallerRole): boolean {
  return role === 'duty' || role === 'work';
}

function clampTtlMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_PROPOSAL_TTL_MS;
  return Math.min(MAX_PROPOSAL_TTL_MS, Math.max(MIN_PROPOSAL_TTL_MS, Math.floor(raw)));
}

function parseStoredState(raw: Record<string, unknown>): StoredPluginInstructions | undefined {
  if (raw.version !== FILE_VERSION) return undefined;
  if (typeof raw.activeVersion !== 'number' || !Number.isInteger(raw.activeVersion) || raw.activeVersion < 0) {
    return undefined;
  }
  if (typeof raw.activeContent !== 'string' || typeof raw.activeSha256 !== 'string') return undefined;
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  const versions = Array.isArray(raw.versions) ? (raw.versions as InstructionVersionEntry[]) : [];
  const proposals = Array.isArray(raw.proposals) ? (raw.proposals as InstructionProposalRecord[]) : [];
  return {
    version: FILE_VERSION,
    activeVersion: raw.activeVersion,
    activeContent: raw.activeContent,
    activeSha256: raw.activeSha256,
    updatedAt,
    versions: [...versions],
    proposals: [...proposals],
  };
}

/**
 * Gateway-owned versioned behavioral instructions store per plugin.
 * Persists under `<configDir>/plugin-data/<pluginId>/instructions.json`.
 *
 * Security boundary:
 * - Only `activeVersion` / `activeContent` is ever returned as active instructions (including after restart).
 * - Proposals are pending until explicitly confirmed by a human in a non-duty/non-work turn (or operator UI).
 * - Duty and work sessions cannot self-approve, reject, or rollback instructions.
 * - Expired proposals and proposals whose `baseVersion` no longer matches `activeVersion` are refused.
 */
export class PluginInstructionsStore {
  private readonly baseDir: string;
  private readonly clock: { readonly now: () => number };
  private readonly cache = new Map<string, StoredPluginInstructions>();
  private readonly files = new Map<string, StateFile>();
  private readonly defaults = new Map<string, { readonly content: string; readonly sha256: string }>();

  constructor(options: PluginInstructionsStoreOptions) {
    this.baseDir = options.baseDir;
    this.clock = options.clock ?? { now: () => Date.now() };
  }

  /** Register a plugin's built-in default behavioral instructions (shown at v0 and restored on rollback to v0). */
  registerDefault(pluginId: string, content: string | undefined): void {
    if (content === undefined || content.trim() === '') {
      this.defaults.delete(pluginId);
      return;
    }
    const checked = validateInstructionText(content);
    if (!checked.ok) return;
    this.defaults.set(pluginId, { content: checked.text, sha256: checked.sha256 });
  }

  private effectiveActive(pluginId: string, state: StoredPluginInstructions): { readonly content: string; readonly sha256: string } {
    if (state.activeVersion === 0 && state.versions.length === 0) {
      const def = this.defaults.get(pluginId);
      if (def) return def;
    }
    return { content: state.activeContent, sha256: state.activeSha256 };
  }

  private stateFile(pluginId: string): StateFile {
    const existing = this.files.get(pluginId);
    if (existing) return existing;
    const pluginRoot = path.join(this.baseDir, PLUGIN_DATA_DIR_NAME, pluginId);
    fs.mkdirSync(pluginRoot, { recursive: true, mode: 0o700 });
    const file = new StateFile(path.join(pluginRoot, INSTRUCTIONS_FILENAME), {
      tag: `plugin-instructions:${pluginId}`,
      unsaved: `behavioral instruction changes for ${pluginId} were not saved`,
      lost: `behavioral instructions for ${pluginId} fell back to empty`,
    });
    this.files.set(pluginId, file);
    return file;
  }

  private load(pluginId: string): StoredPluginInstructions {
    const cached = this.cache.get(pluginId);
    if (cached) return cached;
    const file = this.stateFile(pluginId);
    const read = file.read();
    const state = ('data' in read ? parseStoredState(read.data) : undefined) ?? defaultState();
    this.cache.set(pluginId, state);
    return state;
  }

  private save(pluginId: string, state: StoredPluginInstructions): void {
    if (state.versions.length > MAX_STORED_VERSIONS) {
      state.versions = state.versions.slice(-MAX_STORED_VERSIONS);
    }
    if (state.proposals.length > MAX_STORED_PROPOSALS) {
      state.proposals = state.proposals.slice(-MAX_STORED_PROPOSALS);
    }
    this.cache.set(pluginId, state);
    this.stateFile(pluginId).write(`${JSON.stringify(state, null, 2)}\n`);
  }

  private expirePending(pluginId: string, state: StoredPluginInstructions): boolean {
    const now = this.clock.now();
    let changed = false;
    state.proposals = state.proposals.map((p) => {
      if (p.status !== 'pending' || now < p.expiresAt) return p;
      changed = true;
      return { ...p, status: 'expired', resolvedAt: now, resolutionReason: 'expired' };
    });
    if (changed) this.save(pluginId, state);
    return changed;
  }

  private toActiveView(pluginId: string, state: StoredPluginInstructions): ActiveInstructionsView {
    const pendingCount = state.proposals.filter((p) => p.status === 'pending').length;
    const effective = this.effectiveActive(pluginId, state);
    return {
      pluginId,
      activeVersion: state.activeVersion,
      content: effective.content,
      sha256: effective.sha256,
      updatedAt: state.updatedAt,
      pendingCount,
    };
  }

  /** Return ONLY the currently active (human-confirmed) behavioral instructions. */
  getActive(pluginId: string): ActiveInstructionsView {
    const state = this.load(pluginId);
    this.expirePending(pluginId, state);
    return this.toActiveView(pluginId, state);
  }

  listProposals(
    pluginId: string,
    status?: InstructionProposalStatus
  ): readonly InstructionProposalRecord[] {
    const state = this.load(pluginId);
    this.expirePending(pluginId, state);
    return status ? state.proposals.filter((p) => p.status === status) : [...state.proposals];
  }

  listVersions(pluginId: string): readonly InstructionVersionEntry[] {
    const state = this.load(pluginId);
    return [...state.versions];
  }

  propose(pluginId: string, input: ProposeInstructionInput): InstructionProposeResult {
    const state = this.load(pluginId);
    this.expirePending(pluginId, state);
    const reason = input.reason.trim();
    if (!reason) {
      return { ok: false, code: 'invalid_content', error: 'proposal reason is required' };
    }
    const checked = validateInstructionText(input.content);
    if (!checked.ok) {
      return { ok: false, code: 'invalid_content', error: checked.error };
    }
    if (input.baseVersion !== undefined && input.baseVersion !== state.activeVersion) {
      return {
        ok: false,
        code: 'stale_base_version',
        error: `baseVersion ${input.baseVersion} does not match active version ${state.activeVersion}`,
      };
    }
    const now = this.clock.now();
    const ttlMs = clampTtlMs(input.ttlMs);
    const current = this.effectiveActive(pluginId, state);
    const proposal: InstructionProposalRecord = {
      id: `prop_${randomBytes(6).toString('hex')}`,
      baseVersion: state.activeVersion,
      baseSha256: current.sha256,
      proposedContent: checked.text,
      proposedSha256: checked.sha256,
      diff: buildInstructionDiff(current.content, checked.text, state.activeVersion),
      reason,
      proposer: input.proposer?.trim() || 'agent',
      proposerRole: input.proposerRole ?? 'main',
      ...(input.proposerConversationId ? { proposerConversationId: input.proposerConversationId } : {}),
      ...(input.proposerTurn !== undefined ? { proposerTurn: input.proposerTurn } : {}),
      createdAt: now,
      expiresAt: now + ttlMs,
      status: 'pending',
    };
    state.proposals.push(proposal);
    this.save(pluginId, state);
    return { ok: true, proposal };
  }

  applyProposal(pluginId: string, input: ApplyInstructionProposalInput): InstructionApplyResult {
    if (isNonHumanRole(input.callerRole)) {
      return {
        ok: false,
        code: 'duty_cannot_self_approve',
        error: `${input.callerRole} sessions cannot approve or apply behavioral instructions`,
      };
    }
    if (input.confirmed !== true) {
      return {
        ok: false,
        code: 'confirmation_required',
        error: 'explicit user confirmation is required before applying behavioral instructions',
      };
    }
    const state = this.load(pluginId);
    this.expirePending(pluginId, state);
    const idx = state.proposals.findIndex((p) => p.id === input.proposalId);
    if (idx < 0) {
      return { ok: false, code: 'proposal_not_found', error: `proposal "${input.proposalId}" not found` };
    }
    const proposal = state.proposals[idx]!;
    if (proposal.status === 'expired') {
      return { ok: false, code: 'proposal_expired', error: `proposal "${proposal.id}" has expired` };
    }
    if (proposal.status !== 'pending') {
      return {
        ok: false,
        code: 'proposal_not_pending',
        error: `proposal "${proposal.id}" is already ${proposal.status}`,
      };
    }
    if (
      proposal.proposerConversationId !== undefined &&
      input.callerConversationId !== undefined &&
      proposal.proposerConversationId === input.callerConversationId &&
      proposal.proposerTurn !== undefined &&
      input.callerTurn !== undefined &&
      proposal.proposerTurn === input.callerTurn
    ) {
      return {
        ok: false,
        code: 'same_turn_self_approval',
        error: 'a proposal cannot be confirmed and applied in the same turn it was created',
      };
    }
    if (proposal.baseVersion !== state.activeVersion) {
      const now = this.clock.now();
      state.proposals[idx] = {
        ...proposal,
        status: 'superseded',
        resolvedAt: now,
        resolutionReason: `base version ${proposal.baseVersion} superseded by v${state.activeVersion}`,
      };
      this.save(pluginId, state);
      return {
        ok: false,
        code: 'stale_base_version',
        error: `proposal "${proposal.id}" targets v${proposal.baseVersion}, but active version is v${state.activeVersion}`,
      };
    }
    const rawContent = input.content !== undefined ? input.content : proposal.proposedContent;
    const checked = validateInstructionText(rawContent);
    if (!checked.ok) {
      return { ok: false, code: 'invalid_content', error: checked.error };
    }
    const now = this.clock.now();
    const nextVersion = state.activeVersion + 1;
    const entry: InstructionVersionEntry = {
      version: nextVersion,
      content: checked.text,
      sha256: checked.sha256,
      reason: input.reason?.trim() || proposal.reason,
      actor: input.actor,
      appliedAt: now,
      proposalId: proposal.id,
    };
    state.activeVersion = nextVersion;
    state.activeContent = checked.text;
    state.activeSha256 = checked.sha256;
    state.updatedAt = now;
    state.versions.push(entry);
    const appliedProposal: InstructionProposalRecord = {
      ...proposal,
      status: 'applied',
      resolvedAt: now,
      resolvedBy: input.actor,
      appliedVersion: nextVersion,
    };
    state.proposals = state.proposals.map((p, i) => {
      if (i === idx) return appliedProposal;
      if (p.status === 'pending' && p.baseVersion < nextVersion) {
        return {
          ...p,
          status: 'superseded',
          resolvedAt: now,
          resolutionReason: `superseded by v${nextVersion}`,
        };
      }
      return p;
    });
    this.save(pluginId, state);
    return { ok: true, active: this.toActiveView(pluginId, state), proposal: appliedProposal, version: entry };
  }

  rejectProposal(pluginId: string, input: RejectInstructionProposalInput): InstructionRejectResult {
    if (isNonHumanRole(input.callerRole)) {
      return {
        ok: false,
        code: 'duty_cannot_self_approve',
        error: `${input.callerRole} sessions cannot reject behavioral instruction proposals`,
      };
    }
    const state = this.load(pluginId);
    this.expirePending(pluginId, state);
    const idx = state.proposals.findIndex((p) => p.id === input.proposalId);
    if (idx < 0) {
      return { ok: false, code: 'proposal_not_found', error: `proposal "${input.proposalId}" not found` };
    }
    const proposal = state.proposals[idx]!;
    if (proposal.status !== 'pending') {
      return {
        ok: false,
        code: 'proposal_not_pending',
        error: `proposal "${proposal.id}" is already ${proposal.status}`,
      };
    }
    const updated: InstructionProposalRecord = {
      ...proposal,
      status: 'rejected',
      resolvedAt: this.clock.now(),
      resolvedBy: input.actor,
      ...(input.reason?.trim() ? { resolutionReason: input.reason.trim() } : {}),
    };
    state.proposals[idx] = updated;
    this.save(pluginId, state);
    return { ok: true, proposal: updated };
  }

  rollback(pluginId: string, input: RollbackInstructionsInput): InstructionRollbackResult {
    if (isNonHumanRole(input.callerRole)) {
      return {
        ok: false,
        code: 'duty_cannot_self_approve',
        error: `${input.callerRole} sessions cannot roll back behavioral instructions`,
      };
    }
    if (input.confirmed !== true) {
      return {
        ok: false,
        code: 'confirmation_required',
        error: 'explicit user confirmation is required before rolling back behavioral instructions',
      };
    }
    const state = this.load(pluginId);
    this.expirePending(pluginId, state);
    if (state.activeVersion <= 0) {
      return { ok: false, code: 'invalid_version', error: 'no active instruction version to roll back' };
    }
    const target = input.targetVersion !== undefined ? input.targetVersion : state.activeVersion - 1;
    if (!Number.isInteger(target) || target < 0 || target >= state.activeVersion) {
      return {
        ok: false,
        code: 'invalid_version',
        error: `targetVersion must be an integer between 0 and ${state.activeVersion - 1}`,
      };
    }
    const def = this.defaults.get(pluginId);
    let targetContent = def?.content ?? '';
    let targetSha = def?.sha256 ?? EMPTY_SHA256;
    if (target > 0) {
      const found = state.versions.find((v) => v.version === target);
      if (!found) {
        return { ok: false, code: 'invalid_version', error: `instruction version v${target} not found in history` };
      }
      targetContent = found.content;
      targetSha = found.sha256;
    }
    const now = this.clock.now();
    const nextVersion = state.activeVersion + 1;
    const entry: InstructionVersionEntry = {
      version: nextVersion,
      content: targetContent,
      sha256: targetSha,
      reason: input.reason?.trim() || `rollback to v${target}`,
      actor: input.actor,
      appliedAt: now,
      rollbackFrom: target,
    };
    state.activeVersion = nextVersion;
    state.activeContent = targetContent;
    state.activeSha256 = targetSha;
    state.updatedAt = now;
    state.versions.push(entry);
    state.proposals = state.proposals.map((p) =>
      p.status === 'pending'
        ? { ...p, status: 'superseded', resolvedAt: now, resolutionReason: `superseded by rollback to v${target} (v${nextVersion})` }
        : p
    );
    this.save(pluginId, state);
    return { ok: true, active: this.toActiveView(pluginId, state), version: entry };
  }
}

const GetParamsSchema = z.object({}).strict();
const ProposeParamsSchema = z
  .object({
    content: z.string(),
    reason: z.string().min(1).max(512),
    baseVersion: z.number().int().min(0).optional(),
    ttlMs: z.number().int().min(MIN_PROPOSAL_TTL_MS).max(MAX_PROPOSAL_TTL_MS).optional(),
    proposerRole: z.enum(['ordinary', 'main', 'duty', 'work']).optional(),
    proposerConversationId: z.string().min(1).max(256).optional(),
    proposerTurn: z.number().int().min(0).optional(),
  })
  .strict();
const ListProposalsParamsSchema = z
  .object({
    status: z.enum(['pending', 'applied', 'rejected', 'expired', 'superseded']).optional(),
  })
  .strict();
const ListVersionsParamsSchema = z.object({}).strict();

/**
 * Capability `instructions.manage` exposes read & propose methods to plugins.
 * Applying, rejecting, or rolling back instructions is intentionally NOT exposed to plugin RPC
 * so no plugin or duty session can self-approve without gateway-verified human confirmation.
 */
export function createInstructionsManageCapability(store: PluginInstructionsStore): PluginCapabilitySpec {
  return {
    name: INSTRUCTIONS_MANAGE_CAPABILITY,
    methods: {
      [INSTRUCTIONS_METHODS.get]: defineCapabilityMethod({
        paramsSchema: GetParamsSchema,
        handler: (_params, ctx) => store.getActive(ctx.pluginId),
      }),
      [INSTRUCTIONS_METHODS.propose]: defineCapabilityMethod({
        paramsSchema: ProposeParamsSchema,
        handler: (params, ctx) => {
          const res = store.propose(ctx.pluginId, {
            content: params.content,
            reason: params.reason,
            ...(params.baseVersion !== undefined ? { baseVersion: params.baseVersion } : {}),
            ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
            proposer: `plugin:${ctx.pluginId}`,
            proposerRole: params.proposerRole ?? 'main',
            ...(params.proposerConversationId !== undefined
              ? { proposerConversationId: params.proposerConversationId }
              : {}),
            ...(params.proposerTurn !== undefined ? { proposerTurn: params.proposerTurn } : {}),
          });
          if (!res.ok) {
            throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, res.error, { code: res.code });
          }
          return { proposal: res.proposal };
        },
      }),
      [INSTRUCTIONS_METHODS.proposals]: defineCapabilityMethod({
        paramsSchema: ListProposalsParamsSchema,
        handler: (params, ctx) => ({
          proposals: store.listProposals(ctx.pluginId, params.status),
        }),
      }),
      [INSTRUCTIONS_METHODS.versions]: defineCapabilityMethod({
        paramsSchema: ListVersionsParamsSchema,
        handler: (_params, ctx) => ({
          versions: store.listVersions(ctx.pluginId),
        }),
      }),
    },
  };
}

export function registerInstructionsManageCapability(
  registry: PluginCapabilityRegistry,
  store: PluginInstructionsStore
): void {
  registry.register(createInstructionsManageCapability(store));
}
