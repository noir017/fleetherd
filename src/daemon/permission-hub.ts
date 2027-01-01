import { randomUUID } from 'node:crypto';
import { secrets } from '../config/redact.js';
import type { ManagedTopicControlStatus } from '../core/managed-topic-control.js';
import type { AgentPermissionRequest, ConversationId } from '../types.js';
import type { HumanPresenceTracker } from './human-presence.js';

export const SUPER_AGENT_PLUGIN_ID = 'super-agent' as const;

export type PermissionProxyScope = 'work_sessions' | 'agents' | 'all_except';

export interface PermissionProxyPolicy {
  readonly enabled: boolean;
  readonly scope: PermissionProxyScope;
  readonly allowedAgents: readonly string[];
  readonly excludedAgents: readonly string[];
  readonly offlineThresholdMs: number;
}

export interface PendingPermissionOptionView {
  readonly optionId: string;
  readonly label: string;
  readonly allows: boolean;
  readonly always: boolean;
}

export interface PendingPermissionView {
  readonly requestId: string;
  readonly topicId: ConversationId;
  readonly agentId: string;
  readonly summary: string;
  readonly options: readonly PendingPermissionOptionView[];
  readonly askedAt: number;
  readonly expiresAt: number;
  readonly isWorkSession: boolean;
  readonly ownerPluginId?: string;
  readonly controlStatus?: ManagedTopicControlStatus;
}

export type PermissionDecisionMode = 'duty_proxy' | 'chat_user';

export interface PermissionDecisionInput {
  readonly requestId: string;
  readonly mode: PermissionDecisionMode;
  readonly decision: 'select' | 'escalate';
  readonly optionId?: string;
  readonly reason: string;
  readonly pluginId: string;
  readonly callerTopicId?: string;
  readonly callerAgentId?: string;
  readonly identityVerified: boolean;
  /** True when the caller topic is a plugin-managed background topic (duty or work session). */
  readonly callerIsBackgroundTopic?: boolean;
  /** True only when the gateway verified that a human wrote in the caller topic's current turn. */
  readonly callerAskedByPerson?: boolean;
  readonly expectedTopicId?: string;
  readonly expectedAgentId?: string;
  readonly policy?: PermissionProxyPolicy;
}

export type PermissionDecisionErrorCode =
  | 'not_found'
  | 'already_settled'
  | 'withdrawn'
  | 'expired'
  | 'plugin_forbidden'
  | 'invalid_option'
  | 'permanent_option_forbidden'
  | 'identity_unknown'
  | 'self_approval_forbidden'
  | 'not_human_turn'
  | 'proxy_forbidden'
  | 'proxy_disabled'
  | 'presence_unknown'
  | 'human_online'
  | 'topic_human_controlled'
  | 'private_agent'
  | 'out_of_scope'
  | 'ownership_mismatch';

export interface PermissionAuditEntry {
  readonly auditId: string;
  readonly requestId: string;
  readonly topicId: ConversationId;
  readonly agentId: string;
  readonly mode: PermissionDecisionMode | 'card';
  readonly decision: 'select' | 'escalate' | 'rejected';
  readonly optionId?: string;
  readonly allows?: boolean;
  readonly decider: string;
  readonly executor: string;
  readonly reason: string;
  readonly outcome: 'settled' | 'escalated' | PermissionDecisionErrorCode;
  readonly at: number;
}

export type PermissionDecisionResult =
  | {
      readonly ok: true;
      readonly requestId: string;
      readonly outcome: 'settled' | 'escalated';
      readonly optionId?: string;
      readonly allows?: boolean;
      readonly audit: PermissionAuditEntry;
    }
  | {
      readonly ok: false;
      readonly requestId: string;
      readonly code: PermissionDecisionErrorCode;
      readonly message: string;
      readonly audit?: PermissionAuditEntry;
    };

export interface RegisterPendingPermissionInput {
  readonly requestId?: string;
  readonly topicId: ConversationId;
  readonly agentId: string;
  readonly request: AgentPermissionRequest;
  readonly timeoutMs: number;
  readonly isWorkSession: boolean;
  readonly ownerPluginId?: string;
  readonly withdrawn?: AbortSignal;
  readonly settleExternal: (optionId: string, note: string) => boolean;
}

interface PendingEntry {
  readonly requestId: string;
  readonly topicId: ConversationId;
  readonly agentId: string;
  readonly summary: string;
  readonly options: readonly AgentPermissionRequest['options'][number][];
  readonly askedAt: number;
  readonly expiresAt: number;
  readonly isWorkSession: boolean;
  readonly ownerPluginId?: string;
  readonly withdrawn?: AbortSignal;
  readonly settleExternal: (optionId: string, note: string) => boolean;
  settled: boolean;
}

export interface PermissionHubDeps {
  readonly presence: HumanPresenceTracker;
  readonly clock?: { now(): number };
  readonly isPluginReady?: (pluginId: string) => boolean;
  readonly isPrivateAgent?: (agentId: string) => boolean;
  readonly controlStatusOfTopic?: (topicId: ConversationId) => ManagedTopicControlStatus | undefined;
  readonly maxAuditEntries?: number;
}

const MAX_SUMMARY_CHARS = 120;
const MAX_REASON_CHARS = 240;
const DEFAULT_MAX_AUDIT = 500;

function sanitizeText(raw: string, maxChars: number): string {
  const flat = secrets.redact(raw).replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

function matchesProxyScope(entry: PendingEntry, policy: PermissionProxyPolicy): boolean {
  if (policy.excludedAgents.includes(entry.agentId)) return false;
  switch (policy.scope) {
    case 'work_sessions':
      return entry.isWorkSession && entry.ownerPluginId === SUPER_AGENT_PLUGIN_ID;
    case 'agents':
      return policy.allowedAgents.includes(entry.agentId);
    case 'all_except':
      return true;
    default: {
      const _exhaustive: never = policy.scope;
      return Boolean(_exhaustive);
    }
  }
}

/**
 * Single-settlement gateway coordinator for ACP permission requests (Security Invariants #1 & #6).
 *
 * Guarantees:
 * - Every permission request settles at most once across native card click, chat user reply,
 *   offline duty proxy, withdrawal, or original deadline timeout.
 * - Deadlines are never extended when queued.
 * - Self-approval, permanent (`always`) options, private agents, human-controlled topics,
 *   unknown identities, online humans, and post-restart unknown presence all fail closed.
 */
export class PermissionHub {
  private readonly deps: PermissionHubDeps;
  private readonly clock: { now(): number };
  private readonly maxAudit: number;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly audits: PermissionAuditEntry[] = [];

  constructor(deps: PermissionHubDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? { now: () => Date.now() };
    this.maxAudit = deps.maxAuditEntries ?? DEFAULT_MAX_AUDIT;
  }

  register(input: RegisterPendingPermissionInput): string {
    const requestId = input.requestId ?? `perm-${randomUUID().slice(0, 12)}`;
    const askedAt = this.clock.now();
    const expiresAt = askedAt + Math.max(0, input.timeoutMs);
    const entry: PendingEntry = {
      requestId,
      topicId: input.topicId,
      agentId: input.agentId,
      summary: sanitizeText(input.request.title, MAX_SUMMARY_CHARS),
      options: input.request.options,
      askedAt,
      expiresAt,
      isWorkSession: input.isWorkSession,
      ...(input.ownerPluginId !== undefined ? { ownerPluginId: input.ownerPluginId } : {}),
      ...(input.withdrawn !== undefined ? { withdrawn: input.withdrawn } : {}),
      settleExternal: input.settleExternal,
      settled: false,
    };
    this.pending.set(requestId, entry);
    return requestId;
  }

  markSettled(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (entry) {
      entry.settled = true;
      this.pending.delete(requestId);
    }
  }

  listPending(): PendingPermissionView[] {
    const now = this.clock.now();
    const out: PendingPermissionView[] = [];
    for (const entry of this.pending.values()) {
      if (entry.settled || entry.withdrawn?.aborted || now >= entry.expiresAt) continue;
      if (this.deps.isPrivateAgent?.(entry.agentId)) continue;
      const controlStatus = this.deps.controlStatusOfTopic?.(entry.topicId);
      out.push({
        requestId: entry.requestId,
        topicId: entry.topicId,
        agentId: entry.agentId,
        summary: entry.summary,
        options: entry.options.map((o) => ({
          optionId: o.optionId,
          label: sanitizeText(o.label, 80),
          allows: Boolean(o.allows),
          always: Boolean(o.always),
        })),
        askedAt: entry.askedAt,
        expiresAt: entry.expiresAt,
        isWorkSession: entry.isWorkSession,
        ...(entry.ownerPluginId !== undefined ? { ownerPluginId: entry.ownerPluginId } : {}),
        ...(controlStatus !== undefined ? { controlStatus } : {}),
      });
    }
    return out;
  }

  auditLog(limit = 50): readonly PermissionAuditEntry[] {
    if (limit <= 0) return [];
    return this.audits.slice(-limit);
  }

  decide(input: PermissionDecisionInput): PermissionDecisionResult {
    const now = this.clock.now();
    const entry = this.pending.get(input.requestId);
    if (!entry) {
      return {
        ok: false,
        requestId: input.requestId,
        code: 'not_found',
        message: 'permission request not found or already closed',
      };
    }
    const cleanReason = sanitizeText(input.reason || '', MAX_REASON_CHARS);
    const { decider, executor } = formatDecisionActor(input);

    const reject = (code: PermissionDecisionErrorCode, message: string): PermissionDecisionResult => {
      const audit = this.recordAudit({
        requestId: entry.requestId,
        topicId: entry.topicId,
        agentId: entry.agentId,
        mode: input.mode,
        decision: 'rejected',
        ...(input.optionId ? { optionId: input.optionId } : {}),
        decider,
        executor,
        reason: cleanReason || message,
        outcome: code,
        at: now,
      });
      return { ok: false, requestId: entry.requestId, code, message, audit };
    };

    const preCheckErr = this.checkEntryActive(entry, now) ?? this.validateCallerAndPolicy(entry, input);
    if (preCheckErr) return reject(preCheckErr.code, preCheckErr.message);

    if (input.decision === 'escalate') {
      const audit = this.recordAudit({
        requestId: entry.requestId,
        topicId: entry.topicId,
        agentId: entry.agentId,
        mode: input.mode,
        decision: 'escalate',
        decider,
        executor,
        reason: cleanReason || 'escalated to human',
        outcome: 'escalated',
        at: now,
      });
      return { ok: true, requestId: entry.requestId, outcome: 'escalated', audit };
    }

    const pickedResult = resolveSingleUseOption(entry.options, input.optionId);
    if (!pickedResult.ok) return reject(pickedResult.code, pickedResult.message);
    const picked = pickedResult.option;

    // Re-check right before atomic settlement.
    const preSettleErr = this.checkEntryActive(entry, this.clock.now());
    if (preSettleErr) return reject(preSettleErr.code, preSettleErr.message);

    const verb = picked.allows ? 'Allowed once' : 'Denied';
    const note = formatSettlementNote(verb, input.mode, cleanReason);
    entry.settled = true;
    this.pending.delete(entry.requestId);
    if (!entry.settleExternal(picked.optionId, note)) {
      return reject('already_settled', 'permission card was already settled');
    }

    const audit = this.recordAudit({
      requestId: entry.requestId,
      topicId: entry.topicId,
      agentId: entry.agentId,
      mode: input.mode,
      decision: 'select',
      optionId: picked.optionId,
      allows: picked.allows,
      decider,
      executor,
      reason: cleanReason || verb,
      outcome: 'settled',
      at: now,
    });
    return {
      ok: true,
      requestId: entry.requestId,
      outcome: 'settled',
      optionId: picked.optionId,
      allows: picked.allows,
      audit,
    };
  }

  private validateCallerAndPolicy(
    entry: PendingEntry,
    input: PermissionDecisionInput
  ): { code: PermissionDecisionErrorCode; message: string } | undefined {
    if (!input.identityVerified || !input.callerTopicId) {
      return { code: 'identity_unknown', message: 'caller identity could not be verified' };
    }
    if (input.callerTopicId === entry.topicId) {
      return { code: 'self_approval_forbidden', message: 'an agent topic cannot approve its own permission request' };
    }
    if (input.expectedTopicId && input.expectedTopicId !== entry.topicId) {
      return { code: 'ownership_mismatch', message: 'request topicId does not match expectedTopicId' };
    }
    if (input.expectedAgentId && input.expectedAgentId !== entry.agentId) {
      return { code: 'ownership_mismatch', message: 'request agentId does not match expectedAgentId' };
    }
    if (this.deps.isPrivateAgent?.(entry.agentId)) {
      return { code: 'private_agent', message: 'private agents cannot be decided via plugin permission actions' };
    }
    if (input.mode === 'chat_user') {
      if (this.deps.isPluginReady?.(input.pluginId) === false) {
        return { code: 'plugin_forbidden', message: 'plugin is disabled or not ready' };
      }
      if (input.callerIsBackgroundTopic) {
        return {
          code: 'proxy_forbidden',
          message: 'duty and background work sessions cannot use chat_user mode',
        };
      }
      if (input.callerAskedByPerson !== true) {
        return {
          code: 'not_human_turn',
          message: 'chat_user permission decisions require an active human-prompted turn',
        };
      }
      return undefined;
    }
    return this.validateDutyProxyPolicy(entry, input);
  }

  private checkEntryActive(
    entry: PendingEntry,
    now: number
  ): { code: PermissionDecisionErrorCode; message: string } | undefined {
    if (entry.settled) return { code: 'already_settled', message: 'permission request is already settled' };
    if (entry.withdrawn?.aborted) return { code: 'withdrawn', message: 'permission request was withdrawn' };
    if (now >= entry.expiresAt) return { code: 'expired', message: 'permission request has expired' };
    return undefined;
  }

  private validateDutyProxyPolicy(
    entry: PendingEntry,
    input: PermissionDecisionInput
  ): { code: PermissionDecisionErrorCode; message: string } | undefined {
    // Offline duty proxy hard gates (Security Invariant #1 & #6).
    if (input.pluginId !== SUPER_AGENT_PLUGIN_ID || this.deps.isPluginReady?.(input.pluginId) === false) {
      return { code: 'proxy_forbidden', message: 'only an enabled, ready super-agent plugin may run offline duty proxy' };
    }
    if (!input.policy?.enabled) {
      return { code: 'proxy_disabled', message: 'offline permission proxy is disabled' };
    }
    const snap = this.deps.presence.snapshot(input.policy.offlineThresholdMs);
    if (!snap.known) {
      return { code: 'presence_unknown', message: 'human presence is unknown after restart; keeping human approval' };
    }
    if (!snap.offline) {
      return { code: 'human_online', message: 'human is online; offline duty proxy is revoked' };
    }
    const control = this.deps.controlStatusOfTopic?.(entry.topicId);
    if (control === 'taken_over' || control === 'paused' || control === 'terminated') {
      return { code: 'topic_human_controlled', message: `topic is ${control}; offline duty proxy is forbidden` };
    }
    if (!matchesProxyScope(entry, input.policy)) {
      return { code: 'out_of_scope', message: 'request is outside the configured offline proxy scope' };
    }
    return undefined;
  }

  private recordAudit(entry: Omit<PermissionAuditEntry, 'auditId'>): PermissionAuditEntry {
    const full: PermissionAuditEntry = {
      auditId: `paud-${randomUUID().slice(0, 12)}`,
      ...entry,
    };
    this.audits.push(full);
    while (this.audits.length > this.maxAudit) this.audits.shift();
    return full;
  }
}

function formatDecisionActor(input: PermissionDecisionInput): { decider: string; executor: string } {
  const decider =
    input.mode === 'chat_user'
      ? `user:chat(${input.callerTopicId ?? 'unknown'})`
      : `duty:${input.callerAgentId ?? input.pluginId}`;
  return { decider, executor: `${input.pluginId}:${input.callerAgentId ?? 'unknown'}` };
}

function resolveSingleUseOption<T extends { readonly optionId: string; readonly always?: boolean }>(
  options: readonly T[],
  optionId: string | undefined
):
  | { ok: true; option: T }
  | { ok: false; code: PermissionDecisionErrorCode; message: string } {
  const picked = options.find((o) => o.optionId === optionId);
  if (!picked) {
    return {
      ok: false,
      code: 'invalid_option',
      message: `option "${optionId ?? ''}" is not valid for this request`,
    };
  }
  if (picked.always) {
    return {
      ok: false,
      code: 'permanent_option_forbidden',
      message: 'permanent ("always") permission options are forbidden; only single-use decisions are allowed',
    };
  }
  return { ok: true, option: picked };
}

function formatSettlementNote(verb: string, mode: PermissionDecisionMode, cleanReason: string): string {
  const via = mode === 'duty_proxy' ? 'duty proxy' : 'chat';
  return cleanReason ? `${verb} (${via}: ${cleanReason})` : `${verb} (${via})`;
}
