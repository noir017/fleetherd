import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StateFile } from '../../platform/state-file.js';
import { inside } from '../file-reach.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

export type WorkspaceScopeCommandKind = 'prepare' | 'check' | 'post';
export type WorkspaceExecKind = WorkspaceScopeCommandKind | 'deploy';

export interface WorkspaceScopeCommands {
  readonly prepare?: readonly string[];
  readonly check?: readonly string[];
  readonly post?: readonly string[];
}

export interface WorkspaceScopeGitGrant {
  readonly targetBranches: readonly string[];
  readonly branchPrefixes?: readonly string[];
  readonly allowCheckoutFastForward?: boolean;
  readonly allowPush?: boolean;
  readonly pushRemotes?: readonly string[];
}

export interface WorkspaceScopeGitGrantInput {
  readonly targetBranches?: readonly string[];
  readonly branchPrefixes?: readonly string[];
  readonly allowCheckoutFastForward?: boolean;
  readonly allowPush?: boolean;
  readonly pushRemotes?: readonly string[];
}

export interface WorkspaceScopeGrant {
  readonly grantId: string;
  readonly pluginId: string;
  readonly scopeId?: string;
  readonly host: string;
  readonly roots: readonly string[];
  readonly agents?: readonly string[];
  readonly purposes?: readonly string[];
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

export interface WorkspaceDeployGrant {
  readonly grantId: string;
  readonly pluginId: string;
  readonly host: string;
  readonly root: string;
  readonly commandHash: string;
  readonly approvedBy: 'human';
  readonly grantedAt: number;
  readonly revokedAt?: number;
}

export interface WorkspaceScopeGrantInput {
  readonly grantId?: string;
  readonly pluginId: string;
  readonly scopeId?: string;
  readonly host: string;
  readonly roots?: readonly string[];
  readonly agents?: readonly string[];
  readonly purposes?: readonly string[];
  readonly commands?: WorkspaceScopeCommands;
  readonly git?: WorkspaceScopeGitGrantInput;
}

export type WorkSessionGrantRejectReason =
  | 'grant_not_found'
  | 'grant_plugin_mismatch'
  | 'grant_revoked'
  | 'grant_scope_mismatch'
  | 'agent_not_granted'
  | 'purpose_not_granted'
  | 'cwd_out_of_scope';

export interface WorkSessionGrantCheckInput {
  readonly pluginId: string;
  readonly grantId: string;
  readonly scopeId?: string;
  readonly agentId: string;
  readonly purpose?: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly P: typeof path.posix;
}

export type WorkSessionGrantCheckResult =
  | { readonly ok: true; readonly grant: WorkspaceScopeGrant }
  | { readonly ok: false; readonly reason: WorkSessionGrantRejectReason; readonly message: string };

export interface WorkspaceDeployGrantInput {
  readonly grantId?: string;
  readonly pluginId: string;
  readonly host: string;
  readonly root: string;
  readonly command: string;
}

interface PersistedGrantsFile {
  readonly version: 1;
  readonly scopes: readonly WorkspaceScopeGrant[];
  readonly deploys: readonly WorkspaceDeployGrant[];
}

export function hashWorkspaceCommand(command: string): string {
  return createHash('sha256').update(command, 'utf8').digest('hex');
}

function hashList(commands: readonly string[] | undefined): readonly string[] {
  if (!commands || commands.length === 0) return [];
  return [...new Set(commands.map(hashWorkspaceCommand))];
}

function uniqueStrings(items: readonly string[]): readonly string[] {
  return [...new Set(items.filter(Boolean))];
}

const SAFE_GIT_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FORBIDDEN_GIT_REF_CHARS_RE = /[\x00-\x1f\x7f\s~^:?*[\]\\]/;

function isValidGitBranchSegment(seg: string): boolean {
  return seg.length > 0 && !seg.startsWith('.') && !seg.endsWith('.lock');
}

export function normalizeGitBranchName(raw: string): string | null {
  const trimmed = raw.trim();
  const stripped = trimmed.startsWith('refs/heads/') ? trimmed.slice('refs/heads/'.length) : trimmed;
  if (!stripped || stripped.length > 256) return null;
  if (/^head$/i.test(stripped) || /^refs\//i.test(stripped)) return null;
  if (stripped.startsWith('-') || stripped.endsWith('.') || stripped.includes('..') || stripped.includes('@{')) {
    return null;
  }
  if (FORBIDDEN_GIT_REF_CHARS_RE.test(stripped)) return null;
  if (!stripped.split('/').every(isValidGitBranchSegment)) return null;
  return stripped;
}

export function normalizeShortGitBranchName(raw: string): string | null {
  if (raw !== raw.trim()) return null;
  if (/^refs\//i.test(raw)) return null;
  return normalizeGitBranchName(raw);
}

export function normalizeGitBranchPrefix(raw: string): string | null {
  const trimmed = raw.trim();
  const stripped = trimmed.startsWith('refs/heads/') ? trimmed.slice('refs/heads/'.length) : trimmed;
  if (!stripped || stripped.length > 200) return null;
  if (!stripped.endsWith('/') && !stripped.endsWith('-')) return null;
  if (!normalizeShortGitBranchName(`${stripped}x`)) return null;
  return stripped;
}

export function normalizeGitRemoteName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!SAFE_GIT_REMOTE_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeGitNameList(
  rawList: readonly string[] | undefined,
  normalize: (raw: string) => string | null,
  label: string
): string[] {
  const out: string[] = [];
  for (const raw of rawList ?? []) {
    const norm = normalize(raw);
    if (!norm) {
      throw new Error(`invalid git ${label} "${raw}"`);
    }
    if (!out.includes(norm)) out.push(norm);
  }
  return out;
}

function normalizeScopeGitGrant(input: WorkspaceScopeGitGrantInput | undefined): WorkspaceScopeGitGrant | undefined {
  if (!input) return undefined;
  const branches = normalizeGitNameList(input.targetBranches, normalizeGitBranchName, 'target branch');
  const branchPrefixes = normalizeGitNameList(input.branchPrefixes, normalizeGitBranchPrefix, 'branch prefix');
  const allowPush = input.allowPush === true;
  if (allowPush && branches.length === 0) {
    throw new Error('git allowPush requires at least one targetBranch');
  }
  const allowCheckoutFastForward = input.allowCheckoutFastForward === true;
  if (allowCheckoutFastForward && branches.length === 0) {
    throw new Error('git allowCheckoutFastForward requires at least one targetBranch');
  }
  const remotes = normalizeGitNameList(input.pushRemotes, normalizeGitRemoteName, 'remote');
  if (
    branches.length === 0 &&
    branchPrefixes.length === 0 &&
    !allowPush &&
    !allowCheckoutFastForward &&
    remotes.length === 0
  ) {
    return undefined;
  }
  return {
    targetBranches: branches,
    ...(branchPrefixes.length > 0 ? { branchPrefixes } : {}),
    ...(allowCheckoutFastForward ? { allowCheckoutFastForward: true } : {}),
    ...(allowPush ? { allowPush: true } : {}),
    ...(remotes.length > 0 ? { pushRemotes: remotes } : {}),
  };
}

export function resolveLocalExistingRealpath(abs: string): string {
  let cursor = abs;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return suffix.length === 0 ? real : path.join(real, ...suffix.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function coversRoot(
  targetRoot: string,
  grantRoots: readonly string[],
  P: typeof path.posix,
  host?: string
): boolean {
  const target = host === 'local' ? resolveLocalExistingRealpath(path.resolve(targetRoot)) : targetRoot;
  return grantRoots.some((r) => {
    const root = host === 'local' ? resolveLocalExistingRealpath(path.resolve(r)) : r;
    return inside(target, root, P);
  });
}

export class PluginWorkspaceGrantStore {
  private readonly filePath: string;
  private readonly stateFile: StateFile;
  private readonly clock: () => number;
  private readonly scopes = new Map<string, WorkspaceScopeGrant>();
  private readonly deploys = new Map<string, WorkspaceDeployGrant>();
  private readonly revokeListeners = new Set<(grant: WorkspaceScopeGrant) => void>();

  constructor(opts: { readonly baseDir: string; readonly clock: () => number }) {
    this.filePath = path.join(opts.baseDir, 'plugin-data', '_workspace', 'grants.json');
    this.clock = opts.clock;
    this.stateFile = new StateFile(this.filePath, {
      tag: 'plugin-workspace',
      unsaved: 'workspace grant changes will not be saved',
      lost: 'Workspace grants started empty.',
    });
    this.loadFromDisk();
  }

  approveScopeGrant(
    input: WorkspaceScopeGrantInput,
    normalizeRoot: (host: string, rawRoot: string) => string
  ): WorkspaceScopeGrant {
    const now = this.clock();
    const grantId = input.grantId ?? `grant_${randomUUID()}`;
    const existing = this.scopes.get(grantId);
    const rawRoots = input.roots ?? [];
    const roots = uniqueStrings(rawRoots.map((r) => normalizeRoot(input.host, r)));
    const agents = uniqueStrings(input.agents ?? []);
    const purposes = uniqueStrings(input.purposes ?? []);
    if (roots.length === 0 && agents.length === 0) {
      throw new Error('approveScopeGrant requires at least one root');
    }
    if (agents.length > 0 && purposes.length === 0) {
      throw new Error('approveScopeGrant requires at least one purpose when agents are granted');
    }
    const git = normalizeScopeGitGrant(input.git);
    const grant: WorkspaceScopeGrant = {
      grantId,
      pluginId: input.pluginId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      host: input.host,
      roots,
      ...(agents.length > 0 ? { agents } : {}),
      ...(purposes.length > 0 ? { purposes } : {}),
      ...(git ? { git } : {}),
      commandHashes: {
        prepare: hashList(input.commands?.prepare),
        check: hashList(input.commands?.check),
        post: hashList(input.commands?.post),
      },
      approvedBy: 'human',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.scopes.set(grantId, grant);
    this.saveToDisk();
    return grant;
  }

  /** Human editing commands in UI/config equals immediate approval without an extra prompt. */
  updateScopeCommandsByHuman(
    grantId: string,
    commands: WorkspaceScopeCommands
  ): WorkspaceScopeGrant {
    const existing = this.scopes.get(grantId);
    if (!existing) {
      throw new Error(`workspace scope grant "${grantId}" not found`);
    }
    if (existing.revokedAt !== undefined) {
      throw new Error(`workspace scope grant "${grantId}" has been revoked`);
    }
    const updated: WorkspaceScopeGrant = {
      ...existing,
      commandHashes: {
        prepare:
          commands.prepare !== undefined
            ? hashList(commands.prepare)
            : existing.commandHashes.prepare,
        check:
          commands.check !== undefined
            ? hashList(commands.check)
            : existing.commandHashes.check,
        post:
          commands.post !== undefined
            ? hashList(commands.post)
            : existing.commandHashes.post,
      },
      updatedAt: this.clock(),
    };
    this.scopes.set(grantId, updated);
    this.saveToDisk();
    return updated;
  }

  approveDeployGrant(
    input: WorkspaceDeployGrantInput,
    normalizeRoot: (host: string, rawRoot: string) => string
  ): WorkspaceDeployGrant {
    const grantId = input.grantId ?? `deploy_${randomUUID()}`;
    const grant: WorkspaceDeployGrant = {
      grantId,
      pluginId: input.pluginId,
      host: input.host,
      root: normalizeRoot(input.host, input.root),
      commandHash: hashWorkspaceCommand(input.command),
      approvedBy: 'human',
      grantedAt: this.clock(),
    };
    this.deploys.set(grantId, grant);
    this.saveToDisk();
    return grant;
  }

  revokeGrant(grantId: string): boolean {
    const scope = this.scopes.get(grantId);
    if (scope) {
      if (scope.revokedAt === undefined) {
        const now = this.clock();
        const revoked: WorkspaceScopeGrant = { ...scope, revokedAt: now, updatedAt: now };
        this.scopes.set(grantId, revoked);
        this.saveToDisk();
        for (const listener of this.revokeListeners) {
          try {
            listener(revoked);
          } catch {
            // Listener errors must never undo a revocation.
          }
        }
      }
      return true;
    }
    const deploy = this.deploys.get(grantId);
    if (deploy) {
      if (deploy.revokedAt === undefined) {
        this.deploys.set(grantId, { ...deploy, revokedAt: this.clock() });
        this.saveToDisk();
      }
      return true;
    }
    return false;
  }

  getScopeGrant(grantId: string): WorkspaceScopeGrant | undefined {
    return this.scopes.get(grantId);
  }

  listScopeGrants(pluginId?: string): readonly WorkspaceScopeGrant[] {
    const all = [...this.scopes.values()];
    return pluginId ? all.filter((g) => g.pluginId === pluginId) : all;
  }

  onRevoke(listener: (grant: WorkspaceScopeGrant) => void): () => void {
    this.revokeListeners.add(listener);
    return () => {
      this.revokeListeners.delete(listener);
    };
  }

  checkWorkSessionGrant(input: WorkSessionGrantCheckInput): WorkSessionGrantCheckResult {
    const grant = this.scopes.get(input.grantId);
    if (!grant) {
      return { ok: false, reason: 'grant_not_found', message: `scope grant "${input.grantId}" not found` };
    }
    if (grant.pluginId !== input.pluginId) {
      return {
        ok: false,
        reason: 'grant_plugin_mismatch',
        message: `scope grant "${input.grantId}" does not belong to plugin "${input.pluginId}"`,
      };
    }
    if (grant.revokedAt !== undefined) {
      return { ok: false, reason: 'grant_revoked', message: `scope grant "${input.grantId}" has been revoked` };
    }
    if ((grant.scopeId ?? undefined) !== (input.scopeId ?? undefined)) {
      return {
        ok: false,
        reason: 'grant_scope_mismatch',
        message: `scope grant "${input.grantId}" is bound to a different work scope`,
      };
    }
    if (!grant.agents?.includes(input.agentId)) {
      return {
        ok: false,
        reason: 'agent_not_granted',
        message: `agent "${input.agentId}" is not covered by scope grant "${input.grantId}"`,
      };
    }
    if (!input.purpose || !grant.purposes?.includes(input.purpose)) {
      return {
        ok: false,
        reason: 'purpose_not_granted',
        message: `purpose "${input.purpose ?? ''}" is not covered by scope grant "${input.grantId}"`,
      };
    }
    if (input.cwd) {
      const reqHost = input.host ?? 'local';
      if (reqHost !== grant.host) {
        return {
          ok: false,
          reason: 'grant_scope_mismatch',
          message: `host "${reqHost}" does not match scope grant "${input.grantId}"`,
        };
      }
      if (grant.roots.length === 0 || !coversRoot(input.cwd, grant.roots, input.P, reqHost)) {
        return {
          ok: false,
          reason: 'cwd_out_of_scope',
          message: `directory "${input.cwd}" is outside approved scope grant "${input.grantId}"`,
        };
      }
    }
    return { ok: true, grant };
  }

  addSingleCommandGrant(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly kind: WorkspaceExecKind;
    readonly command: string;
  }): { readonly commandHash: string; readonly grantedAt: number } {
    if (input.kind === 'deploy') {
      const g = this.approveDeployGrant(
        { pluginId: input.pluginId, host: input.host, root: input.root, command: input.command },
        (_h, r) => r
      );
      return { commandHash: g.commandHash, grantedAt: g.grantedAt };
    }
    const slotId = `single:${input.pluginId}:${input.host}:${input.root}`;
    const existing = this.scopes.get(slotId);
    const hash = hashWorkspaceCommand(input.command);
    const now = this.clock();
    const base =
      existing && existing.revokedAt === undefined
        ? existing.commandHashes
        : { prepare: [], check: [], post: [] };
    const nextKindList = uniqueStrings([...base[input.kind], hash]);
    const grant: WorkspaceScopeGrant = {
      grantId: slotId,
      pluginId: input.pluginId,
      host: input.host,
      roots: [input.root],
      commandHashes: {
        ...base,
        [input.kind]: nextKindList,
      },
      approvedBy: 'human',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.scopes.set(slotId, grant);
    this.saveToDisk();
    return { commandHash: hash, grantedAt: now };
  }

  revokeMatchingCommands(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly kind?: WorkspaceExecKind;
  }): void {
    const now = this.clock();
    let changed = false;
    if (!input.kind || input.kind === 'deploy') {
      changed = this.revokeMatchingDeploys(input.pluginId, input.host, input.root, now) || changed;
    }
    const scopeKinds = this.scopeKindsToRevoke(input.kind);
    if (scopeKinds.length > 0) {
      changed = this.revokeMatchingScopes(input.pluginId, input.host, input.root, scopeKinds, now) || changed;
    }
    if (changed) this.saveToDisk();
  }

  private scopeKindsToRevoke(kind: WorkspaceExecKind | undefined): readonly WorkspaceScopeCommandKind[] {
    if (!kind) return ['prepare', 'check', 'post'];
    return kind === 'deploy' ? [] : [kind];
  }

  private revokeMatchingDeploys(pluginId: string, host: string, root: string, now: number): boolean {
    let changed = false;
    for (const [id, d] of this.deploys) {
      if (d.pluginId === pluginId && d.host === host && d.root === root && d.revokedAt === undefined) {
        this.deploys.set(id, { ...d, revokedAt: now });
        changed = true;
      }
    }
    return changed;
  }

  private revokeMatchingScopes(
    pluginId: string,
    host: string,
    root: string,
    scopeKinds: readonly WorkspaceScopeCommandKind[],
    now: number
  ): boolean {
    let changed = false;
    for (const [id, s] of this.scopes) {
      if (s.pluginId !== pluginId || s.host !== host || !s.roots.includes(root)) continue;
      const nextHashes = {
        prepare: scopeKinds.includes('prepare') ? [] : s.commandHashes.prepare,
        check: scopeKinds.includes('check') ? [] : s.commandHashes.check,
        post: scopeKinds.includes('post') ? [] : s.commandHashes.post,
      };
      this.scopes.set(id, { ...s, commandHashes: nextHashes, updatedAt: now });
      changed = true;
    }
    return changed;
  }

  assertScopeRootAllowed(
    pluginId: string,
    host: string,
    root: string,
    grantId: string | undefined,
    P: typeof path.posix
  ): void {
    if (!grantId) return;
    const grant = this.scopes.get(grantId);
    if (!grant || grant.pluginId !== pluginId || grant.host !== host) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace grant "${grantId}" does not cover this plugin or host`,
        { reason: 'grant_scope_mismatch', grantId, host, root, holdScope: 'task' }
      );
    }
    if (grant.revokedAt !== undefined) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace grant "${grantId}" has been revoked`,
        { reason: 'grant_revoked', grantId, holdScope: 'task' }
      );
    }
    if (!coversRoot(root, grant.roots, P, host)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace root "${root}" is outside approved grant "${grantId}"`,
        { reason: 'grant_scope_mismatch', grantId, host, root, holdScope: 'task' }
      );
    }
  }

  assertCommandAllowed(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly kind: WorkspaceExecKind;
    readonly commandHash: string;
    readonly grantId?: string;
    readonly P: typeof path.posix;
  }): void {
    if (input.kind === 'deploy') {
      this.assertDeployAllowed(input);
      return;
    }
    if (input.grantId) {
      this.assertCommandAgainstSpecificGrant({ ...input, kind: input.kind, grantId: input.grantId });
      return;
    }
    this.assertCommandAgainstAnyScopeGrant({ ...input, kind: input.kind });
  }

  assertGitWriteAllowed(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly grantId?: string;
    readonly targetBranch?: string;
    readonly allowBranchPrefix?: boolean;
    readonly requireBranchPrefixOnly?: boolean;
    readonly requireCheckoutFastForward?: boolean;
    readonly requirePush?: boolean;
    readonly remote?: string;
    readonly P: typeof path.posix;
  }): WorkspaceScopeGrant {
    if (input.grantId) {
      this.assertScopeRootAllowed(input.pluginId, input.host, input.root, input.grantId, input.P);
      const grant = this.scopes.get(input.grantId)!;
      this.assertGrantCoversGitWrite(grant, input);
      return grant;
    }
    return this.assertAnyGrantCoversGitWrite(input);
  }

  private isBranchAuthorizedByGitGrant(
    git: WorkspaceScopeGitGrant,
    rawBranch: string,
    opts: { readonly allowBranchPrefix?: boolean; readonly requireBranchPrefixOnly?: boolean }
  ): boolean {
    const branch = normalizeGitBranchName(rawBranch);
    if (!branch) return false;
    const allowPrefix = Boolean(opts.allowBranchPrefix || opts.requireBranchPrefixOnly);
    const matchesPrefix =
      allowPrefix &&
      Boolean(git.branchPrefixes?.some((prefix) => branch.startsWith(prefix) && branch.length > prefix.length));
    if (opts.requireBranchPrefixOnly) return matchesPrefix;
    return git.targetBranches.includes(branch) || matchesPrefix;
  }

  private assertPushAllowedByGitGrant(
    grantId: string,
    git: WorkspaceScopeGitGrant,
    rawRemote: string | undefined
  ): void {
    if (!git.allowPush) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git push is not authorized in grant "${grantId}"`,
        { reason: 'git_push_not_granted', grantId, holdScope: 'task' }
      );
    }
    const allowedRemotes = git.pushRemotes?.length ? git.pushRemotes : ['origin'];
    const remote = rawRemote ? normalizeGitRemoteName(rawRemote) : null;
    if (!remote || !allowedRemotes.includes(remote)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git push remote "${rawRemote ?? ''}" is not authorized in grant "${grantId}"`,
        { reason: 'git_remote_not_granted', remote: rawRemote ?? '', grantId, holdScope: 'task' }
      );
    }
  }

  private assertGrantCoversGitWrite(
    grant: WorkspaceScopeGrant,
    input: {
      readonly targetBranch?: string;
      readonly allowBranchPrefix?: boolean;
      readonly requireBranchPrefixOnly?: boolean;
      readonly requireCheckoutFastForward?: boolean;
      readonly requirePush?: boolean;
      readonly remote?: string;
    }
  ): void {
    const git = grant.git;
    const allowPrefix = Boolean(input.allowBranchPrefix || input.requireBranchPrefixOnly);
    const hasBranchScope = Boolean(git && (git.targetBranches.length > 0 || (allowPrefix && git.branchPrefixes?.length)));
    if (!git || !hasBranchScope) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git write is not authorized in grant "${grant.grantId}"`,
        { reason: 'git_write_not_granted', grantId: grant.grantId, holdScope: 'task' }
      );
    }
    if (input.targetBranch !== undefined && !this.isBranchAuthorizedByGitGrant(git, input.targetBranch, input)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git target branch "${input.targetBranch}" is not authorized in grant "${grant.grantId}"`,
        { reason: 'git_ref_not_granted', branch: input.targetBranch, grantId: grant.grantId, holdScope: 'task' }
      );
    }
    if (input.requireCheckoutFastForward && !git.allowCheckoutFastForward) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git checkout fast-forward is not authorized in grant "${grant.grantId}"`,
        { reason: 'git_checkout_ff_not_granted', grantId: grant.grantId, holdScope: 'task' }
      );
    }
    if (input.requirePush) {
      this.assertPushAllowedByGitGrant(grant.grantId, git, input.remote);
    }
  }

  private assertAnyGrantCoversGitWrite(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly targetBranch?: string;
    readonly allowBranchPrefix?: boolean;
    readonly requireBranchPrefixOnly?: boolean;
    readonly requireCheckoutFastForward?: boolean;
    readonly requirePush?: boolean;
    readonly remote?: string;
    readonly P: typeof path.posix;
  }): WorkspaceScopeGrant {
    let sawRevoked = false;
    let lastErr: PluginRpcError | undefined;
    for (const grant of this.scopes.values()) {
      if (grant.pluginId !== input.pluginId || grant.host !== input.host) continue;
      if (!coversRoot(input.root, grant.roots, input.P, input.host)) continue;
      if (grant.revokedAt !== undefined) {
        sawRevoked = true;
        continue;
      }
      try {
        this.assertGrantCoversGitWrite(grant, input);
        return grant;
      } catch (err) {
        if (err instanceof PluginRpcError) lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
    if (sawRevoked) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'workspace grant for git write has been revoked',
        { reason: 'grant_revoked', holdScope: 'task' }
      );
    }
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      'git write is not authorized in this workspace',
      { reason: 'git_write_not_granted', holdScope: 'task' }
    );
  }

  private assertDeployAllowed(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly commandHash: string;
    readonly grantId?: string;
    readonly P: typeof path.posix;
  }): void {
    let sawDifferentHash = false;
    let sawRevoked = false;
    for (const d of this.deploys.values()) {
      if (d.pluginId !== input.pluginId || d.host !== input.host) continue;
      if (input.grantId && d.grantId !== input.grantId) continue;
      if (!inside(input.root, d.root, input.P)) continue;
      if (d.revokedAt !== undefined) {
        sawRevoked = true;
        continue;
      }
      if (d.commandHash === input.commandHash) return;
      sawDifferentHash = true;
    }
    if (sawDifferentHash) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'deploy command changed and requires re-approval',
        { reason: 'command_changed_reapproval_required', kind: 'deploy', commandHash: input.commandHash, holdScope: 'task' }
      );
    }
    if (sawRevoked) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'deploy authorization grant has been revoked',
        { reason: 'grant_revoked', kind: 'deploy', commandHash: input.commandHash, holdScope: 'task' }
      );
    }
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      'deploy commands require a dedicated deploy authorization grant',
      { reason: 'deploy_grant_required', kind: 'deploy', commandHash: input.commandHash, holdScope: 'task' }
    );
  }

  private assertCommandAgainstSpecificGrant(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly kind: WorkspaceScopeCommandKind;
    readonly commandHash: string;
    readonly grantId: string;
    readonly P: typeof path.posix;
  }): void {
    this.assertScopeRootAllowed(input.pluginId, input.host, input.root, input.grantId, input.P);
    const grant = this.scopes.get(input.grantId)!;
    const allowed = grant.commandHashes[input.kind];
    if (allowed.includes(input.commandHash)) return;
    if (allowed.length > 0) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `command changed for "${input.kind}" outside approved grant "${input.grantId}"`,
        { reason: 'command_changed_reapproval_required', kind: input.kind, commandHash: input.commandHash, grantId: input.grantId, holdScope: 'task' }
      );
    }
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      `command is not authorized for "${input.kind}" in grant "${input.grantId}"`,
      { reason: 'command_not_granted', kind: input.kind, commandHash: input.commandHash, grantId: input.grantId, holdScope: 'task' }
    );
  }

  private assertCommandAgainstAnyScopeGrant(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly kind: WorkspaceScopeCommandKind;
    readonly commandHash: string;
    readonly P: typeof path.posix;
  }): void {
    let sawApprovedKind = false;
    let sawRevoked = false;
    for (const grant of this.scopes.values()) {
      if (grant.pluginId !== input.pluginId || grant.host !== input.host) continue;
      if (!coversRoot(input.root, grant.roots, input.P, input.host)) continue;
      if (grant.revokedAt !== undefined) {
        sawRevoked = true;
        continue;
      }
      const allowed = grant.commandHashes[input.kind];
      if (allowed.includes(input.commandHash)) return;
      if (allowed.length > 0) sawApprovedKind = true;
    }
    if (sawApprovedKind) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `command changed for "${input.kind}" and requires re-approval`,
        { reason: 'command_changed_reapproval_required', kind: input.kind, commandHash: input.commandHash, holdScope: 'task' }
      );
    }
    if (sawRevoked) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace grant for "${input.kind}" has been revoked`,
        { reason: 'grant_revoked', kind: input.kind, commandHash: input.commandHash, holdScope: 'task' }
      );
    }
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      `command is not authorized for "${input.kind}" in this workspace`,
      { reason: 'command_not_granted', kind: input.kind, commandHash: input.commandHash, holdScope: 'task' }
    );
  }

  private loadFromDisk(): void {
    const res = this.stateFile.read();
    if ('missing' in res) return;
    if ('damage' in res) {
      this.stateFile.recover(res.damage, () => this.saveToDisk());
      return;
    }
    const parsed = res.data as Partial<PersistedGrantsFile>;
    if (parsed.version !== 1) {
      this.stateFile.recover('it is not a version-1 workspace grants file', () => this.saveToDisk());
      return;
    }
    this.restoreScopes(parsed.scopes ?? []);
    for (const d of parsed.deploys ?? []) {
      if (d?.grantId && d.pluginId && d.host) this.deploys.set(d.grantId, d);
    }
  }

  private restoreScopes(scopes: readonly WorkspaceScopeGrant[]): void {
    for (const s of scopes) {
      if (!s?.grantId || !s.pluginId || !s.host || s.approvedBy !== 'human') continue;
      const agents = Array.isArray(s.agents) ? uniqueStrings(s.agents.filter((a): a is string => typeof a === 'string')) : [];
      const purposes = Array.isArray(s.purposes) ? uniqueStrings(s.purposes.filter((p): p is string => typeof p === 'string')) : [];
      let git: WorkspaceScopeGitGrant | undefined;
      if (s.git && typeof s.git === 'object') {
        try {
          git = normalizeScopeGitGrant(s.git);
        } catch {
          git = undefined;
        }
      }
      this.scopes.set(s.grantId, {
        ...s,
        ...(agents.length > 0 ? { agents } : {}),
        ...(purposes.length > 0 ? { purposes } : {}),
        ...(git ? { git } : {}),
      });
    }
  }

  private saveToDisk(): void {
    const payload: PersistedGrantsFile = {
      version: 1,
      scopes: [...this.scopes.values()],
      deploys: [...this.deploys.values()],
    };
    try {
      this.stateFile.write(JSON.stringify(payload, null, 2));
    } catch (e) {
      console.warn(`[plugin-workspace] could not save ${this.filePath}:`, e instanceof Error ? e.message : e);
    }
  }
}
