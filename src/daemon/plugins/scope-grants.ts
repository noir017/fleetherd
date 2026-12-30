import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { ConversationAddress } from '../../core/conversation.js';
import type { PlatformAdapter } from '../../platform/adapter.js';
import type { ButtonInteraction } from '../../types.js';
import type { ConversationStore } from '../conversation-store.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import type { PluginEvent, PluginEventBus } from './events.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { WorkSessionAuthorization, WorkSessionAuthorizer, WorkSessionLaunchRequest } from './topics.js';
import type {
  PluginWorkspaceGrantStore,
  WorkspaceScopeCommands,
  WorkspaceScopeGitGrant,
  WorkspaceScopeGrant,
  WorkspaceScopeGrantInput,
} from './workspace-grants.js';
import {
  normalizeGitBranchName,
  normalizeGitBranchPrefix,
  normalizeGitRemoteName,
  resolveLocalExistingRealpath,
} from './workspace-grants.js';
import type { PluginWorkspaceService } from './workspace.js';

export const GRANTS_SCOPE_CAPABILITY = 'grants.scope' as const;
export const GRANTS_EVENT_SOURCE = 'gateway.grants' as const;
export const SCOPE_GRANT_CONFIRM_PREFIX = 'gsg:' as const;
export const DEFAULT_GRANT_CONFIRM_TIMEOUT_MS = 60 * 60 * 1_000;

export const GRANTS_METHODS = {
  request: 'grants.request',
  get: 'grants.get',
  list: 'grants.list',
  revoke: 'grants.revoke',
} as const;

export const GRANT_EVENT_TYPES = {
  approved: 'grant.approved',
  revoked: 'grant.revoked',
} as const;

export interface PluginScopeGrantClock {
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
}

const DEFAULT_CLOCK: PluginScopeGrantClock = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

export interface PublicScopeGrant {
  readonly grantId: string;
  readonly pluginId: string;
  readonly scopeId?: string;
  readonly host: string;
  readonly roots: readonly string[];
  readonly agents: readonly string[];
  readonly purposes: readonly string[];
  readonly git?: WorkspaceScopeGitGrant;
  readonly commandHashes: {
    readonly prepare: readonly string[];
    readonly check: readonly string[];
    readonly post: readonly string[];
  };
  readonly approvedBy: 'human';
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revokedAt?: number;
}

/**
 * A grant asked for inside an agent's `sessions.call` (`sessionCallToken`) goes as a sub-task of
 * that conversation would (invariant 6): at once with a record, or on a card there.
 */
export interface SessionGrantGate {
  readonly where: (conversation: string) => { platform: string; address: ConversationAddress } | undefined;
  readonly startsAtOnce: (conversation: string, agents: readonly string[]) => boolean;
  readonly confirmed: (conversation: string, agents: readonly string[]) => void;
}

type GrantTarget = { platform: string; address: ConversationAddress };

export interface PluginScopeGrantManagerDeps {
  readonly workspace: PluginWorkspaceService;
  readonly eventBus: PluginEventBus;
  readonly platforms?: ReadonlyMap<string, PlatformAdapter>;
  readonly store?: ConversationStore;
  readonly isUserAllowed?: (platform: string, userId: string) => boolean;
  readonly defaultPlatform?: () => { platform: string; channel: string; thread?: string } | undefined;
  readonly consumeViewApprovalToken?: (pluginId: string, token: string) => boolean;
  readonly consumeSessionCallToken?: (pluginId: string, token: string) => { readonly conversation: string } | undefined;
  readonly sessionGrants?: SessionGrantGate;
  readonly clock?: PluginScopeGrantClock;
  readonly confirmTimeoutMs?: number;
}

interface PendingGrantApproval {
  readonly confirmId: string;
  readonly platform: string;
  readonly resolve: (approved: boolean) => void;
  readonly cancelTimer: () => void;
  settled: boolean;
}

const NonEmptyShort = z.string().min(1).max(128);
const NonEmptyPath = z.string().min(1).max(1024);
const CommandList = z.array(z.string().min(1).max(4096)).max(64).optional();

// Strict schema: rejects any plugin-forged approval flags (e.g. approved, approvedBy, skipConfirm) or deploy commands.
const RequestGrantParamsSchema = z
  .object({
    scopeId: NonEmptyShort,
    title: z.string().min(1).max(256).optional(),
    summary: z.string().min(1).max(1024).optional(),
    host: NonEmptyShort.optional(),
    roots: z.array(NonEmptyPath).max(32).optional(),
    agents: z.array(NonEmptyShort).max(64).optional(),
    purposes: z.array(NonEmptyShort).max(32).optional(),
    commands: z
      .object({
        prepare: CommandList,
        check: CommandList,
        post: CommandList,
      })
      .strict()
      .optional(),
    git: z
      .object({
        targetBranches: z.array(z.string().min(1).max(256)).max(16).optional(),
        branchPrefixes: z.array(z.string().min(1).max(200)).max(16).optional(),
        allowCheckoutFastForward: z.boolean().optional(),
        allowPush: z.boolean().optional(),
        pushRemotes: z.array(NonEmptyShort).max(8).optional(),
      })
      .strict()
      .optional(),
    parentTopicId: z.string().min(1).max(256).optional(),
    platform: NonEmptyShort.optional(),
    channel: NonEmptyShort.optional(),
    approvalToken: z.string().min(16).max(128).optional(),
    sessionCallToken: z.string().min(16).max(128).optional(),
  })
  .strict();

const GetGrantParamsSchema = z
  .object({
    grantId: NonEmptyShort.optional(),
    scopeId: NonEmptyShort.optional(),
  })
  .strict()
  .refine((v) => v.grantId !== undefined || v.scopeId !== undefined, {
    message: 'grantId or scopeId is required',
  });

const ListGrantsParamsSchema = z
  .object({
    scopeId: NonEmptyShort.optional(),
    includeRevoked: z.boolean().optional(),
  })
  .strict();

const RevokeGrantParamsSchema = z
  .object({
    grantId: NonEmptyShort,
  })
  .strict();

function deny(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, message, data);
}

function invalidParams(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, message, data);
}

export function toPublicScopeGrant(grant: WorkspaceScopeGrant): PublicScopeGrant {
  return {
    grantId: grant.grantId,
    pluginId: grant.pluginId,
    ...(grant.scopeId ? { scopeId: grant.scopeId } : {}),
    host: grant.host,
    roots: [...grant.roots],
    agents: [...(grant.agents ?? [])],
    purposes: [...(grant.purposes ?? [])],
    ...(grant.git
      ? {
          git: {
            targetBranches: [...grant.git.targetBranches],
            ...(grant.git.branchPrefixes?.length ? { branchPrefixes: [...grant.git.branchPrefixes] } : {}),
            ...(grant.git.allowCheckoutFastForward ? { allowCheckoutFastForward: true } : {}),
            ...(grant.git.allowPush ? { allowPush: true } : {}),
            ...(grant.git.pushRemotes?.length ? { pushRemotes: [...grant.git.pushRemotes] } : {}),
          },
        }
      : {}),
    commandHashes: {
      prepare: [...grant.commandHashes.prepare],
      check: [...grant.commandHashes.check],
      post: [...grant.commandHashes.post],
    },
    approvedBy: grant.approvedBy,
    createdAt: grant.createdAt,
    updatedAt: grant.updatedAt,
    ...(grant.revokedAt !== undefined ? { revokedAt: grant.revokedAt } : {}),
  };
}

function pushListLine(lines: string[], label: string, items: readonly string[] | undefined, sep = ', '): void {
  if (items?.length) lines.push(`• ${label}: ${items.join(sep)}`);
}

function formatGrantCard(pluginId: string, params: z.infer<typeof RequestGrantParamsSchema>): string {
  const host = params.host ?? 'local';
  const lines = [
    `Plugin "${pluginId}" requests startup scope authorization:`,
    `• Scope: ${params.scopeId}`,
  ];
  if (params.title) lines.push(`• Title: ${params.title}`);
  if (params.summary) lines.push(`• Summary: ${params.summary}`);
  pushListLine(lines, 'Agents', params.agents);
  pushListLine(lines, 'Purposes', params.purposes);
  pushListLine(lines, `Directories (${host})`, params.roots);
  const cmds = params.commands;
  pushListLine(lines, 'Prepare commands', cmds?.prepare, ' ; ');
  pushListLine(lines, 'Check commands', cmds?.check, ' ; ');
  pushListLine(lines, 'Post commands', cmds?.post, ' ; ');
  pushListLine(lines, 'Git target branches', params.git?.targetBranches);
  pushListLine(lines, 'Git branch prefixes', params.git?.branchPrefixes);
  if (params.git?.allowCheckoutFastForward) {
    lines.push('• Git checkout update: fast-forward checked-out target branch (preserves uncommitted changes)');
  }
  if (params.git?.allowPush) {
    const remotes = params.git.pushRemotes?.length ? params.git.pushRemotes.join(', ') : 'origin';
    lines.push(`• Git push: enabled (${remotes})`);
  }
  return lines.join('\n');
}

function normalizeCheckPath(host: string, rawPath: string): string {
  return host === 'local'
    ? resolveLocalExistingRealpath(path.resolve(rawPath))
    : path.posix.normalize(rawPath);
}

export class PluginScopeGrantManager {
  private readonly clock: PluginScopeGrantClock;
  private readonly confirmTimeoutMs: number;
  private readonly pending = new Map<string, PendingGrantApproval>();
  private readonly unsubRevoke: () => void;
  private eventSourceRegistered = false;

  constructor(private readonly deps: PluginScopeGrantManagerDeps) {
    this.clock = deps.clock ?? DEFAULT_CLOCK;
    this.confirmTimeoutMs = deps.confirmTimeoutMs ?? DEFAULT_GRANT_CONFIRM_TIMEOUT_MS;
    this.registerEventSource();
    this.unsubRevoke = this.grantStore().onRevoke((grant) => {
      this.publishEvent(grant.grantId, GRANT_EVENT_TYPES.revoked, {
        grant: toPublicScopeGrant(grant),
      });
    });
  }

  grantStore(): PluginWorkspaceGrantStore {
    return this.deps.workspace.grants();
  }

  private registerEventSource(): void {
    if (this.eventSourceRegistered) return;
    this.eventSourceRegistered = true;
    this.deps.eventBus.registerSource({
      name: GRANTS_EVENT_SOURCE,
      canReceive: (pluginId, event) => this.canReceiveEvent(pluginId, event),
      snapshot: (object, ctx) => this.buildSnapshot(object, ctx?.pluginId),
    });
  }

  private canReceiveEvent(pluginId: string, event: PluginEvent): boolean {
    const grant = this.grantStore().getScopeGrant(event.object);
    return grant?.pluginId === pluginId;
  }

  private buildSnapshot(object: string, pluginId: string | undefined): Record<string, unknown> {
    if (!pluginId) deny('plugin identity is required for grant snapshot');
    if (object === '*' || object === '') {
      return { grants: this.listGrants(pluginId, { includeRevoked: true }) };
    }
    const grant = this.grantStore().getScopeGrant(object);
    if (!grant || grant.pluginId !== pluginId) {
      deny('grant is not owned by this plugin', { reason: 'grant_plugin_mismatch' });
    }
    return { grant: toPublicScopeGrant(grant) };
  }

  private resolveParentLane(pluginId: string, parentTopicId: string) {
    const rec = this.deps.store?.recordOf(parentTopicId);
    if (!rec?.managed || rec.managed.pluginId !== pluginId) {
      deny('parentTopicId is not owned by this plugin', { reason: 'not_topic_owner' });
    }
    return rec.lane;
  }

  private resolveTarget(
    pluginId: string,
    params: z.infer<typeof RequestGrantParamsSchema>
  ): GrantTarget {
    const lane = params.parentTopicId ? this.resolveParentLane(pluginId, params.parentTopicId) : undefined;
    if (lane) {
      return {
        platform: params.platform ?? lane.platform,
        address: lane.thread ? { channel: lane.channel, thread: lane.thread } : { channel: lane.channel },
      };
    }
    if (params.platform && params.channel) {
      return { platform: params.platform, address: { channel: params.channel } };
    }
    const fallback = this.deps.defaultPlatform?.();
    if (!fallback) {
      deny('human confirmation is required but no interactive channel is available', {
        reason: 'confirmation_unavailable',
      });
    }
    const channel = params.channel ?? fallback.channel;
    const thread = !params.channel ? fallback.thread : undefined;
    return {
      platform: params.platform ?? fallback.platform,
      address: thread ? { channel, thread } : { channel },
    };
  }

  private validateRequestScope(params: z.infer<typeof RequestGrantParamsSchema>): void {
    const hasRoots = (params.roots?.length ?? 0) > 0;
    const hasAgents = (params.agents?.length ?? 0) > 0;
    if (!hasRoots && !hasAgents) {
      invalidParams('grants.request requires at least one root or agent');
    }
    if (hasAgents && (params.purposes?.length ?? 0) === 0) {
      invalidParams('grants.request requires at least one purpose when agents are requested');
    }
    if (params.git) {
      this.validateGitScopeRequest(params.git, hasRoots);
    }
  }

  private validateGitScopeRequest(
    git: NonNullable<z.infer<typeof RequestGrantParamsSchema>['git']>,
    hasRoots: boolean
  ): void {
    const branches = git.targetBranches ?? [];
    for (const b of branches) {
      if (!normalizeGitBranchName(b)) {
        invalidParams(`invalid git target branch "${b}"`);
      }
    }
    const prefixes = git.branchPrefixes ?? [];
    for (const p of prefixes) {
      if (!normalizeGitBranchPrefix(p)) {
        invalidParams(`invalid git branch prefix "${p}"`);
      }
    }
    if (git.allowPush && branches.length === 0) {
      invalidParams('git allowPush requires at least one targetBranch');
    }
    if (git.allowCheckoutFastForward && branches.length === 0) {
      invalidParams('git allowCheckoutFastForward requires at least one targetBranch');
    }
    for (const r of git.pushRemotes ?? []) {
      if (!normalizeGitRemoteName(r)) {
        invalidParams(`invalid git remote "${r}"`);
      }
    }
    if ((branches.length > 0 || prefixes.length > 0) && !hasRoots) {
      invalidParams('git targetBranches or branchPrefixes requires at least one root');
    }
  }

  async requestScopeGrant(
    pluginId: string,
    params: z.infer<typeof RequestGrantParamsSchema>
  ): Promise<{ readonly grant: PublicScopeGrant }> {
    this.validateRequestScope(params);
    let record: GrantTarget | undefined;
    if (params.approvalToken !== undefined) {
      const verified = this.deps.consumeViewApprovalToken?.(pluginId, params.approvalToken) ?? false;
      if (!verified) {
        deny('invalid or expired view approval token', { reason: 'invalid_approval_token' });
      }
    } else {
      const asker = params.sessionCallToken !== undefined
        ? this.deps.consumeSessionCallToken?.(pluginId, params.sessionCallToken)
        : undefined;
      if (asker && this.deps.sessionGrants) {
        record = await this.confirmForSession(pluginId, params, this.deps.sessionGrants, asker.conversation);
      } else {
        await this.confirmGrantViaCard(pluginId, params);
      }
    }
    const input = this.buildGrantInput(pluginId, params);
    // As they are on that machine, links followed: what works in them later is compared the same way.
    // A host that does not answer now does not undo what the person just said.
    const roots = input.roots && (await this.deps.workspace.realPaths(input.host ?? 'local', input.roots).catch(() => input.roots));
    const grant = this.approveByHuman({ ...input, ...(roots ? { roots } : {}) });
    if (record) this.postRecord(record, pluginId, params);
    return { grant: toPublicScopeGrant(grant) };
  }

  /** Invariant 6: at once (where to post the record) when a sub-task for these agents would start there, else its card there. */
  private async confirmForSession(
    pluginId: string,
    params: z.infer<typeof RequestGrantParamsSchema>,
    gate: SessionGrantGate,
    conversation: string
  ): Promise<GrantTarget | undefined> {
    const agents = params.agents ?? [];
    const where = gate.where(conversation);
    if (gate.startsAtOnce(conversation, agents)) return where;
    await this.confirmGrantViaCard(pluginId, params, where);
    gate.confirmed(conversation, agents);
    return undefined;
  }

  private postRecord(target: GrantTarget, pluginId: string, params: z.infer<typeof RequestGrantParamsSchema>): void {
    const adapter = this.deps.platforms?.get(target.platform);
    if (!adapter) return;
    const text = `${formatGrantCard(pluginId, params)}\n\n✓ Approved without asking (delegation.confirm)`;
    void adapter
      .sendMessage(target.address, text, { kind: 'dispatch' })
      .catch((e) => console.warn('[plugins] could not post the grant record:', e instanceof Error ? e.message : e));
  }

  private buildGrantInput(
    pluginId: string,
    params: z.infer<typeof RequestGrantParamsSchema>
  ): WorkspaceScopeGrantInput {
    return {
      pluginId,
      scopeId: params.scopeId,
      host: params.host ?? 'local',
      ...(params.roots ? { roots: params.roots } : {}),
      ...(params.agents ? { agents: params.agents } : {}),
      ...(params.purposes ? { purposes: params.purposes } : {}),
      ...(params.commands ? { commands: params.commands } : {}),
      ...(params.git ? { git: params.git } : {}),
    };
  }

  private async confirmGrantViaCard(
    pluginId: string,
    params: z.infer<typeof RequestGrantParamsSchema>,
    at?: GrantTarget
  ): Promise<void> {
    const target = at ?? this.resolveTarget(pluginId, params);
    const adapter = this.deps.platforms?.get(target.platform);
    if (!adapter?.capabilities.buttons) {
      deny('human confirmation is required but no interactive channel is available', {
        reason: 'confirmation_unavailable',
      });
    }

    const confirmId = randomUUID().slice(0, 12);
    const cardText = formatGrantCard(pluginId, params);
    const buttons = [
      { id: `${SCOPE_GRANT_CONFIRM_PREFIX}${confirmId}:approve`, label: 'Start & Approve', style: 'primary' as const },
      { id: `${SCOPE_GRANT_CONFIRM_PREFIX}${confirmId}:deny`, label: 'Cancel', style: 'danger' as const },
    ];

    let msgRef;
    try {
      msgRef = await adapter.sendButtons(target.address, cardText, buttons, undefined, { kind: 'dispatch' });
    } catch {
      deny('failed to post startup approval card', { reason: 'confirmation_unavailable' });
    }

    const outcome = await this.waitForHumanDecision(confirmId, target.platform);
    if (adapter.capabilities.editButtons) {
      const status =
        outcome === 'approved'
          ? '✓ Approved & Started'
          : outcome === 'declined'
            ? '✕ Cancelled'
            : '⏱ Approval timed out';
      void adapter.editButtons(msgRef, `${cardText}\n\n${status}`, []).catch(() => {});
    }

    if (outcome === 'declined') {
      deny('startup scope grant cancelled by user', { reason: 'confirmation_declined' });
    }
    if (outcome === 'timeout') {
      deny('startup scope grant confirmation timed out', { reason: 'confirmation_timeout' });
    }
  }

  private waitForHumanDecision(
    confirmId: string,
    platformId: string
  ): Promise<'approved' | 'declined' | 'timeout'> {
    return new Promise((resolve) => {
      const cancelTimer = this.clock.schedule(() => {
        const entry = this.pending.get(confirmId);
        if (!entry || entry.settled) return;
        entry.settled = true;
        this.pending.delete(confirmId);
        resolve('timeout');
      }, this.confirmTimeoutMs);

      this.pending.set(confirmId, {
        confirmId,
        platform: platformId,
        cancelTimer,
        settled: false,
        resolve: (approved) => resolve(approved ? 'approved' : 'declined'),
      });
    });
  }

  /** Handle a button click on a startup scope grant card (`gsg:<id>:approve|deny`). */
  onButton(ev: ButtonInteraction): boolean {
    if (!ev.buttonId.startsWith(SCOPE_GRANT_CONFIRM_PREFIX)) return false;
    const rest = ev.buttonId.slice(SCOPE_GRANT_CONFIRM_PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) return false;
    const confirmId = rest.slice(0, sep);
    const action = rest.slice(sep + 1);
    if (action !== 'approve' && action !== 'deny') return false;

    const entry = this.pending.get(confirmId);
    if (!entry || entry.settled) return true;
    if (ev.conversation.platform !== entry.platform) return true;
    if (this.deps.isUserAllowed && !this.deps.isUserAllowed(ev.conversation.platform, ev.conversation.user)) {
      return true;
    }

    entry.settled = true;
    entry.cancelTimer();
    this.pending.delete(confirmId);
    entry.resolve(action === 'approve');
    return true;
  }

  /** Gateway-side human-verified entry point (WebUI start button or card click). */
  approveByHuman(input: WorkspaceScopeGrantInput): WorkspaceScopeGrant {
    const grant = this.deps.workspace.approveScopeGrant(input);
    this.publishEvent(grant.grantId, GRANT_EVENT_TYPES.approved, {
      grant: toPublicScopeGrant(grant),
    });
    return grant;
  }

  /** Gateway-side human-verified command edit checkpoint. */
  updateCommandsByHuman(grantId: string, commands: WorkspaceScopeCommands): WorkspaceScopeGrant {
    return this.deps.workspace.updateScopeCommandsByHuman(grantId, commands);
  }

  /** Gateway-side human-verified revoke entry point (revokes sessions, dirs, and commands together). */
  revokeByHuman(grantId: string): boolean {
    return this.deps.workspace.revokeGrant(grantId);
  }

  getGrant(pluginId: string, params: z.infer<typeof GetGrantParamsSchema>): { readonly grant: PublicScopeGrant } {
    if (params.grantId) {
      const grant = this.grantStore().getScopeGrant(params.grantId);
      if (!grant || grant.pluginId !== pluginId) {
        deny(`grant "${params.grantId}" not found for plugin`, { reason: 'grant_not_found' });
      }
      return { grant: toPublicScopeGrant(grant) };
    }
    const matches = this.grantStore()
      .listScopeGrants(pluginId)
      .filter((g) => g.scopeId === params.scopeId && g.revokedAt === undefined);
    const latest = matches.at(-1);
    if (!latest) {
      deny(`active grant for scope "${params.scopeId}" not found`, { reason: 'grant_not_found' });
    }
    return { grant: toPublicScopeGrant(latest) };
  }

  listGrants(pluginId: string, params: z.infer<typeof ListGrantsParamsSchema>): readonly PublicScopeGrant[] {
    return this.grantStore()
      .listScopeGrants(pluginId)
      .filter((g) => {
        if (params.scopeId && g.scopeId !== params.scopeId) return false;
        if (!params.includeRevoked && g.revokedAt !== undefined) return false;
        return true;
      })
      .map(toPublicScopeGrant);
  }

  revokeGrantForPlugin(
    pluginId: string,
    grantId: string
  ): { readonly grantId: string; readonly revoked: boolean } {
    const grant = this.grantStore().getScopeGrant(grantId);
    if (!grant || grant.pluginId !== pluginId) {
      deny(`grant "${grantId}" is not owned by this plugin`, { reason: 'grant_plugin_mismatch' });
    }
    return { grantId, revoked: this.deps.workspace.revokeGrant(grantId) };
  }

  /**
   * WorkSessionAuthorizer backed by the single unified startup scope grant store (I07).
   * In-scope calls pass with 0 confirmation cards; any missing, out-of-scope, re-bound,
   * impersonated-purpose, or revoked grant falls back to the per-call human confirmation card.
   */
  createWorkSessionAuthorizer(): WorkSessionAuthorizer {
    return async (req: WorkSessionLaunchRequest): Promise<WorkSessionAuthorization> => {
      if (!req.grantId) {
        return { decision: 'confirm', fallbackReason: 'no_grant' };
      }
      const host = req.host ?? 'local';
      const P = (host === 'local' ? path : path.posix) as typeof path.posix;
      const [cwd] = req.cwd ? await this.deps.workspace.realPaths(host, [req.cwd]) : [];
      const normalizedCwd = cwd !== undefined ? normalizeCheckPath(host, cwd) : undefined;
      const check = this.grantStore().checkWorkSessionGrant({
        pluginId: req.pluginId,
        grantId: req.grantId,
        ...(req.scopeId !== undefined ? { scopeId: req.scopeId } : {}),
        agentId: req.agentId,
        ...(req.purpose !== undefined ? { purpose: req.purpose } : {}),
        host,
        ...(normalizedCwd !== undefined ? { cwd: normalizedCwd } : {}),
        P,
      });
      if (check.ok) {
        return { decision: 'allow' };
      }
      return { decision: 'confirm', fallbackReason: check.reason };
    };
  }

  private publishEvent(grantId: string, type: string, data: unknown): void {
    this.deps.eventBus.publish({
      source: GRANTS_EVENT_SOURCE,
      object: grantId,
      type,
      data,
    });
  }

  dispose(): void {
    this.unsubRevoke();
    for (const entry of this.pending.values()) {
      if (!entry.settled) {
        entry.settled = true;
        entry.cancelTimer();
        entry.resolve(false);
      }
    }
    this.pending.clear();
  }
}

export function createGrantsScopeCapability(manager: PluginScopeGrantManager): PluginCapabilitySpec {
  return {
    name: GRANTS_SCOPE_CAPABILITY,
    methods: {
      [GRANTS_METHODS.request]: defineCapabilityMethod({
        paramsSchema: RequestGrantParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.requestScopeGrant(ctx.pluginId, params),
      }),
      [GRANTS_METHODS.get]: defineCapabilityMethod({
        paramsSchema: GetGrantParamsSchema,
        handler: (params, ctx) => manager.getGrant(ctx.pluginId, params),
      }),
      [GRANTS_METHODS.list]: defineCapabilityMethod({
        paramsSchema: ListGrantsParamsSchema,
        handler: (params, ctx) => ({ grants: manager.listGrants(ctx.pluginId, params) }),
      }),
      [GRANTS_METHODS.revoke]: defineCapabilityMethod({
        paramsSchema: RevokeGrantParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.revokeGrantForPlugin(ctx.pluginId, params.grantId),
      }),
    },
  };
}

export function registerGrantsScopeCapability(
  registry: PluginCapabilityRegistry,
  manager: PluginScopeGrantManager
): void {
  registry.register(createGrantsScopeCapability(manager));
}
