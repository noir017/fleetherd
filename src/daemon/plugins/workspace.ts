import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { secretEnvNames } from '../../config/env-expand.js';
import { secrets } from '../../config/redact.js';
import type { Config } from '../../config/schema.js';
import { deleteEnv } from '../../legacy-name.js';
import type { RemoteHost } from '../../remote/host.js';
import { expandHome, inside, sep } from '../file-reach.js';
import { remoteHosts } from '../remote-hosts.js';
import { commandEnv, runBashCommand, runRemoteBashCommand, type BashRunResult } from '../shell-run.js';
import {
  WorkspaceConflictError,
  WorkspaceReplaceError,
  workspaceOn,
  type Workspace,
} from '../workspace.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
} from './capabilities.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  PluginWorkspaceGrantStore,
  hashWorkspaceCommand,
  normalizeGitBranchName,
  normalizeShortGitBranchName,
  normalizeGitRemoteName,
  resolveLocalExistingRealpath,
  type WorkspaceDeployGrant,
  type WorkspaceDeployGrantInput,
  type WorkspaceExecKind,
  type WorkspaceScopeCommandKind,
  type WorkspaceScopeCommands,
  type WorkspaceScopeGrant,
  type WorkspaceScopeGrantInput,
} from './workspace-grants.js';
import {
  ALLOWED_WORKTREE_LIST_FLAGS,
  ALLOWED_WORKTREE_PRUNE_FLAGS,
  validateReadGitSubcommandArgs,
} from './workspace-git-policy.js';

export type {
  WorkspaceDeployGrant,
  WorkspaceDeployGrantInput,
  WorkspaceExecKind,
  WorkspaceScopeCommandKind,
  WorkspaceScopeCommands,
  WorkspaceScopeGrant,
  WorkspaceScopeGrantInput,
};

export const WORKSPACE_FILES_CAPABILITY = 'workspace.files';
export const WORKSPACE_EXEC_CAPABILITY = 'workspace.exec';

export const WORKSPACE_METHODS = {
  open: 'workspace.open',
  close: 'workspace.close',
  stat: 'workspace.stat',
  listDir: 'workspace.list-dir',
  readFile: 'workspace.read-file',
  writeFile: 'workspace.write-file',
  mkdirp: 'workspace.mkdirp',
  rename: 'workspace.rename',
  remove: 'workspace.remove',
  exec: 'workspace.exec',
  execCancel: 'workspace.exec.cancel',
  execReceipt: 'workspace.exec.receipt',
  git: 'workspace.git',
} as const;

export const MAX_WORKSPACE_READ_BYTES = 512 * 1024;
export const MAX_WORKSPACE_WRITE_BYTES = 512 * 1024;
export const MAX_WORKSPACE_HASH_BYTES = 100 * 1024 * 1024;
export const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
export const MAX_EXEC_TIMEOUT_MS = 1_800_000;
export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const MAX_GIT_TIMEOUT_MS = 1_800_000;
const MAX_RECEIPTS_PER_PLUGIN = 200;

export type WorkspaceExecStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'spawn_error';

export interface WorkspaceCommandGrant {
  readonly pluginId: string;
  readonly host: string;
  readonly root: string;
  readonly kind: WorkspaceExecKind;
  readonly commandHash: string;
  readonly grantedAt: number;
}

export interface WorkspaceExecReceipt {
  readonly execId: string;
  readonly pluginId: string;
  readonly workspaceRef: string;
  readonly host: string;
  readonly root: string;
  readonly cwd: string;
  readonly kind: WorkspaceExecKind;
  readonly commandHash: string;
  readonly status: WorkspaceExecStatus;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly tail: string;
  readonly bytes: number;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly cancelReason?: string;
  readonly spawnError?: string;
}

export interface PluginWorkspaceConfigView {
  readonly agents?: Config['agents'];
  readonly platforms?: Config['platforms'];
  readonly hosts?: Config['hosts'];
}

export interface PluginWorkspaceServiceOptions {
  readonly baseDir: string;
  readonly getConfig?: () => PluginWorkspaceConfigView | undefined;
  readonly getHosts?: () => readonly string[];
  readonly workspaceFor?: (host: string, root: string) => Workspace | undefined;
  readonly remoteHostFor?: (host: string) => RemoteHost | undefined;
  readonly allowedRoots?: Readonly<Record<string, readonly string[]>>;
  readonly redact?: (text: string) => string;
  readonly clock?: () => number;
  readonly runLocalBash?: typeof runBashCommand;
  readonly runRemoteBash?: typeof runRemoteBashCommand;
}

interface WorkspaceHandle {
  readonly ref: string;
  readonly pluginId: string;
  readonly host: string;
  readonly root: string;
  readonly authorizedRoot: string;
  readonly grantId?: string;
  readonly openedAt: number;
}

interface ActiveExec {
  readonly execId: string;
  readonly pluginId: string;
  readonly controller: AbortController;
  cancelReason?: string;
}

const FORBIDDEN_ENV_EXACT = new Set([
  'TURN_TOKEN',
  'GIT_LOCATION',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'IFS',
]);

const FORBIDDEN_ENV_PREFIXES = ['FLEETHERD_', 'TALKCODE_', 'LD_', 'DYLD_'];

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'rev-parse',
  'status',
  'diff',
  'log',
  'show',
  'ls-files',
  'ls-tree',
  'cat-file',
  'branch',
  'symbolic-ref',
  'for-each-ref',
  'merge-base',
  'check-ref-format',
  'show-ref',
  'worktree',
  'rev-list',
  'merge',
  'read-tree',
  'update-ref',
  'push',
]);

const ALLOWED_BRANCH_READ_FLAGS = new Set([
  '--show-current',
  '-l',
  '--list',
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '-q',
  '--quiet',
  '-i',
  '--ignore-case',
  '--color',
  '--no-color',
  '--abbrev',
  '--no-abbrev',
  '--column',
  '--no-column',
  '--merged',
  '--no-merged',
]);

const ALLOWED_BRANCH_READ_VALUE_FLAGS = new Set([
  '--format',
  '--sort',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
]);

const ALLOWED_BRANCH_READ_PREFIX_FLAGS = [
  '--format=',
  '--sort=',
  '--contains=',
  '--no-contains=',
  '--merged=',
  '--no-merged=',
  '--points-at=',
  '--color=',
  '--abbrev=',
  '--column=',
] as const;

const BRANCH_DELETE_FLAGS = new Set(['-d', '-D', '--delete']);
const ALLOWED_SYMBOLIC_REF_FLAGS = new Set(['--short', '-q', '--quiet', '--no-recurse']);
const ALLOWED_WORKTREE_ADD_FLAGS = new Set(['--detach', '-d', '-q', '--quiet', '--lock', '--no-checkout']);
const ALLOWED_WORKTREE_REMOVE_FLAGS = new Set(['-f', '--force']);

const ALLOWED_MERGE_FLAGS = new Set([
  '--no-ff',
  '--ff-only',
  '--ff',
  '--no-edit',
  '--no-commit',
  '--abort',
  '--quit',
]);

const ALLOWED_MERGE_VALUE_FLAGS = new Set(['-m', '--message', '-s', '--strategy', '-X', '--strategy-option']);

const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ZERO_GIT_OID_RE = /^0+$/;

const ALLOWED_WORKTREE_ACTIONS = new Set([
  'add',
  'list',
  'remove',
  'prune',
]);

const FORBIDDEN_GIT_FLAGS = new Set([
  '-c',
  '--config-env',
  '--exec-path',
  '--git-dir',
  '--work-tree',
  '--upload-pack',
  '--receive-pack',
  '--namespace',
]);

const FORBIDDEN_GIT_FLAG_PREFIXES = [
  '--config-env=',
  '--exec-path=',
  '--git-dir=',
  '--work-tree=',
  '--upload-pack=',
  '--receive-pack=',
  '--namespace=',
] as const;

const BRANCH_LIST_FILTER_PREFIXES = [
  '--merged',
  '--no-merged',
  '--contains',
  '--no-contains',
  '--points-at',
] as const;

const openSchema = z
  .object({
    host: z.string().min(1),
    root: z.string().min(1),
    grantId: z.string().min(1).max(128).optional(),
  })
  .strict();

const closeSchema = z
  .object({
    workspaceRef: z.string().min(1),
    host: z.string().min(1).optional(),
  })
  .strict();

const statSchema = z
  .object({
    workspaceRef: z.string().min(1),
    host: z.string().min(1).optional(),
    path: z.string(),
    includeSha256: z.boolean().optional(),
  })
  .strict();

const listDirSchema = z
  .object({
    workspaceRef: z.string().min(1),
    host: z.string().min(1).optional(),
    path: z.string().optional(),
  })
  .strict();

const readFileSchema = z
  .object({
    workspaceRef: z.string().min(1),
    host: z.string().min(1).optional(),
    path: z.string().min(1),
    offset: z.number().int().nonnegative().optional(),
    maxBytes: z.number().int().positive().max(MAX_WORKSPACE_READ_BYTES).optional(),
    encoding: z.enum(['utf8', 'base64']).optional(),
  })
  .strict();

const writeExpectSchema = z
  .object({
    mtimeMs: z.number().finite().optional(),
    size: z.number().int().nonnegative().optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
    missing: z.boolean().optional(),
    force: z.boolean().optional(),
  })
  .strict();

const writeFileSchema = z
  .object({
    workspaceRef: z.string().min(1),
    host: z.string().min(1).optional(),
    path: z.string().min(1),
    content: z.string(),
    encoding: z.enum(['utf8', 'base64']).optional(),
    expect: writeExpectSchema,
  })
  .strict();

const pathOpSchema = z
  .object({
    workspaceRef: z.string().min(1),
    host: z.string().min(1).optional(),
    path: z.string().min(1),
  })
  .strict();

const renameSchema = z
  .object({
    workspaceRef: z.string().min(1),
    host: z.string().min(1).optional(),
    from: z.string().min(1),
    to: z.string().min(1),
  })
  .strict();

const execKindSchema = z.enum(['prepare', 'check', 'post', 'deploy']);

const execSchema = z
  .object({
    workspaceRef: z.string().min(1),
    host: z.string().min(1).optional(),
    cwd: z.string().optional(),
    kind: execKindSchema,
    command: z.string().min(1),
    env: z.record(z.string(), z.string()).optional(),
    timeoutMs: z.number().int().positive().max(MAX_EXEC_TIMEOUT_MS).optional(),
    execId: z.string().min(1).max(128).optional(),
    grantId: z.string().min(1).max(128).optional(),
  })
  .strict();

const execCancelSchema = z
  .object({
    execId: z.string().min(1).max(128),
    reason: z.string().max(256).optional(),
  })
  .strict();

const execReceiptSchema = z
  .object({
    execId: z.string().min(1).max(128),
  })
  .strict();

const gitSchema = z
  .object({
    workspaceRef: z.string().min(1),
    host: z.string().min(1).optional(),
    cwd: z.string().optional(),
    args: z.array(z.string()).min(1).max(64),
    timeoutMs: z.number().int().positive().max(MAX_GIT_TIMEOUT_MS).optional(),
    grantId: z.string().min(1).max(128).optional(),
  })
  .strict();

export function hashCommand(command: string): string {
  return hashWorkspaceCommand(command);
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function tidyPath(p: string, P: typeof path.posix): string {
  const n = P.normalize(p);
  return n.length > P.parse(n).root.length && n.endsWith(P.sep) ? n.slice(0, -1) : n;
}

function isForbiddenEnvKey(key: string, secretKeys: ReadonlySet<string>): boolean {
  if (FORBIDDEN_ENV_EXACT.has(key) || secretKeys.has(key)) return true;
  return FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function validateEnvOverlay(
  overlay: Record<string, string> | undefined
): Record<string, string> {
  if (!overlay) return {};
  const secretKeys = secretEnvNames();
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(overlay)) {
    if (!key || key.includes('\0') || key.includes('=')) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `invalid env variable name "${key}"`,
        { reason: 'invalid_env_key', key }
      );
    }
    if (isForbiddenEnvKey(key, secretKeys)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `environment variable "${key}" is forbidden in workspace execution`,
        { reason: 'forbidden_env_key', key }
      );
    }
    clean[key] = value;
  }
  return clean;
}

function buildSanitizedLocalEnv(overlay: Record<string, string>): Record<string, string | undefined> {
  const env = commandEnv();
  deleteEnv(env, 'TURN_TOKEN');
  delete env.GIT_LOCATION;
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete env[key];
    }
  }
  return { ...env, ...overlay };
}

function hasWriteExpectation(expect: z.infer<typeof writeExpectSchema>): boolean {
  return (
    expect.mtimeMs !== undefined ||
    expect.size !== undefined ||
    expect.sha256 !== undefined ||
    expect.missing === true ||
    expect.force === true
  );
}

export class PluginWorkspaceService {
  private readonly baseDir: string;
  private readonly getConfig: () => PluginWorkspaceConfigView | undefined;
  private readonly getHosts: () => readonly string[];
  private readonly workspaceFor: (host: string, root: string) => Workspace | undefined;
  private readonly remoteHostFor: (host: string) => RemoteHost | undefined;
  private readonly extraAllowedRoots: Readonly<Record<string, readonly string[]>>;
  private readonly redact: (text: string) => string;
  private readonly clock: () => number;
  private readonly runLocalBash: typeof runBashCommand;
  private readonly runRemoteBash: typeof runRemoteBashCommand;

  private readonly handles = new Map<string, WorkspaceHandle>();
  private readonly grantStore: PluginWorkspaceGrantStore;
  private readonly activeExecs = new Map<string, ActiveExec>();
  private readonly receipts = new Map<string, WorkspaceExecReceipt>();
  private readonly pluginReceiptOrder = new Map<string, string[]>();

  constructor(options: PluginWorkspaceServiceOptions) {
    this.baseDir = options.baseDir;
    this.getConfig = options.getConfig ?? (() => undefined);
    this.getHosts = options.getHosts ?? (() => []);
    this.workspaceFor = options.workspaceFor ?? workspaceOn;
    this.remoteHostFor = options.remoteHostFor ?? ((id) => remoteHosts.get(id));
    this.extraAllowedRoots = options.allowedRoots ?? {};
    this.redact = options.redact ?? secrets.redact;
    this.clock = options.clock ?? (() => Date.now());
    this.runLocalBash = options.runLocalBash ?? runBashCommand;
    this.runRemoteBash = options.runRemoteBash ?? runRemoteBashCommand;
    this.grantStore = new PluginWorkspaceGrantStore({
      baseDir: this.baseDir,
      clock: this.clock,
    });
  }

  /** Gateway-side checkpoint (used by I07): approve workspace roots + prepare/check/post commands once at startup. Persists across restarts. */
  approveScopeGrant(input: WorkspaceScopeGrantInput): WorkspaceScopeGrant {
    return this.grantStore.approveScopeGrant(input, (host, rawRoot) => {
      const P = (host === 'local' ? path : path.posix) as typeof path.posix;
      return this.normalizeKnownRoot(host, rawRoot, P);
    });
  }

  /** Gateway-side checkpoint: human editing commands equals immediate approval, persisted without extra confirmation. */
  updateScopeCommandsByHuman(
    grantId: string,
    commands: WorkspaceScopeCommands
  ): WorkspaceScopeGrant {
    return this.grantStore.updateScopeCommandsByHuman(grantId, commands);
  }

  /** Gateway-side checkpoint: deploy commands always require a dedicated deploy grant. */
  approveDeployGrant(input: WorkspaceDeployGrantInput): WorkspaceDeployGrant {
    return this.grantStore.approveDeployGrant(input, (host, rawRoot) => {
      const P = (host === 'local' ? path : path.posix) as typeof path.posix;
      return this.normalizeKnownRoot(host, rawRoot, P);
    });
  }

  /** Revoke a startup scope grant or deploy grant; subsequent operations fail closed immediately. */
  revokeGrant(grantId: string): boolean {
    return this.grantStore.revokeGrant(grantId);
  }

  getGrant(grantId: string): WorkspaceScopeGrant | undefined {
    return this.grantStore.getScopeGrant(grantId);
  }

  listGrants(pluginId?: string): readonly WorkspaceScopeGrant[] {
    return this.grantStore.listScopeGrants(pluginId);
  }

  grants(): PluginWorkspaceGrantStore {
    return this.grantStore;
  }

  normalizeScopeRoot(host: string, rawRoot: string): string {
    const P = (host === 'local' ? path : path.posix) as typeof path.posix;
    return this.normalizeKnownRoot(host, rawRoot, P);
  }

  grantCommand(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly kind: WorkspaceExecKind;
    readonly command: string;
  }): WorkspaceCommandGrant {
    const P = (input.host === 'local' ? path : path.posix) as typeof path.posix;
    const normalizedRoot = this.normalizeKnownRoot(input.host, input.root, P);
    const saved = this.grantStore.addSingleCommandGrant({
      ...input,
      root: normalizedRoot,
    });
    return {
      pluginId: input.pluginId,
      host: input.host,
      root: normalizedRoot,
      kind: input.kind,
      commandHash: saved.commandHash,
      grantedAt: saved.grantedAt,
    };
  }

  revokeCommands(input: {
    readonly pluginId: string;
    readonly host: string;
    readonly root: string;
    readonly kind?: WorkspaceExecKind;
  }): void {
    const P = (input.host === 'local' ? path : path.posix) as typeof path.posix;
    const normalizedRoot = this.normalizeKnownRoot(input.host, input.root, P);
    this.grantStore.revokeMatchingCommands({ ...input, root: normalizedRoot });
  }

  clearPlugin(pluginId: string): void {
    for (const [ref, handle] of this.handles) {
      if (handle.pluginId === pluginId) {
        this.handles.delete(ref);
      }
    }
    for (const active of this.activeExecs.values()) {
      if (active.pluginId === pluginId) {
        active.cancelReason = 'plugin_closed';
        active.controller.abort();
      }
    }
  }

  async open(
    pluginId: string,
    raw: z.infer<typeof openSchema>
  ): Promise<{ workspaceRef: string; host: string; root: string }> {
    const host = raw.host;
    this.assertHostConfigured(host);
    const ws = this.workspaceFor(host, raw.root);
    if (!ws) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace host "${host}" is not configured or reachable`,
        { reason: 'unknown_host', host }
      );
    }

    const resolvedRoot = await this.resolveDirectory(ws, raw.root);
    const authorizedRoot = await this.findAuthorizedRoot(ws, resolvedRoot);
    if (!authorizedRoot) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace root "${resolvedRoot}" on "${host}" is outside authorized roots`,
        { reason: 'unauthorized_root', host, root: resolvedRoot }
      );
    }
    this.grantStore.assertScopeRootAllowed(pluginId, host, resolvedRoot, raw.grantId, sep(ws));

    const ref = `ws_${randomUUID()}`;
    this.handles.set(ref, {
      ref,
      pluginId,
      host,
      root: resolvedRoot,
      authorizedRoot,
      ...(raw.grantId ? { grantId: raw.grantId } : {}),
      openedAt: this.clock(),
    });
    return { workspaceRef: ref, host, root: resolvedRoot };
  }

  close(
    pluginId: string,
    raw: z.infer<typeof closeSchema>
  ): { closed: boolean } {
    const handle = this.requireHandle(pluginId, raw.workspaceRef, raw.host);
    this.handles.delete(handle.ref);
    return { closed: true };
  }

  async stat(
    pluginId: string,
    raw: z.infer<typeof statSchema>
  ): Promise<{
    exists: boolean;
    dir?: boolean;
    size?: number;
    mtimeMs?: number;
    mode?: number;
    sha256?: string;
  }> {
    const { handle, ws } = await this.resolveActiveWorkspace(pluginId, raw.workspaceRef, raw.host);
    const abs = this.resolveScopedPath(handle, ws, raw.path, { allowRoot: true });
    const st = await ws.stat(abs);
    if (!st.exists || st.dir || !raw.includeSha256) {
      return st;
    }
    if (st.size !== undefined && st.size > MAX_WORKSPACE_HASH_BYTES) {
      return st;
    }
    const sha256 = await this.hashFile(ws, abs, st.size ?? MAX_WORKSPACE_HASH_BYTES);
    return { ...st, sha256 };
  }

  async listDir(
    pluginId: string,
    raw: z.infer<typeof listDirSchema>
  ): Promise<{ entries: Array<{ name: string; dir: boolean }> }> {
    const { handle, ws } = await this.resolveActiveWorkspace(pluginId, raw.workspaceRef, raw.host);
    const abs = this.resolveScopedPath(handle, ws, raw.path ?? '.', { allowRoot: true });
    const entries = await ws.listDir(abs);
    return { entries };
  }

  async readFile(
    pluginId: string,
    raw: z.infer<typeof readFileSchema>
  ): Promise<{
    content: string;
    encoding: 'utf8' | 'base64';
    size: number;
    offset: number;
    totalSize: number;
    eof: boolean;
    mtimeMs: number;
    sha256: string;
  }> {
    const { handle, ws } = await this.resolveActiveWorkspace(pluginId, raw.workspaceRef, raw.host);
    const abs = this.resolveScopedPath(handle, ws, raw.path, { allowRoot: false });
    const limit = raw.maxBytes ?? MAX_WORKSPACE_READ_BYTES;
    const st = await ws.stat(abs);
    if (!st.exists || st.dir) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `file does not exist: ${raw.path}`,
        { reason: 'not_found', path: raw.path }
      );
    }
    const totalSize = st.size ?? 0;
    const offset = raw.offset ?? 0;
    let buf: Buffer;
    if (raw.offset === undefined) {
      buf = await ws.readFile(abs, limit);
    } else if (offset >= totalSize) {
      buf = Buffer.alloc(0);
    } else {
      const parts: Buffer[] = [];
      for await (const piece of ws.readPieces(abs, limit, offset)) {
        parts.push(Buffer.isBuffer(piece) ? piece : Buffer.from(piece));
      }
      buf = Buffer.concat(parts);
    }
    const encoding = raw.encoding ?? 'utf8';
    return {
      content: buf.toString(encoding),
      encoding,
      size: buf.length,
      offset,
      totalSize: raw.offset === undefined ? buf.length : totalSize,
      eof: raw.offset === undefined ? true : offset + buf.length >= totalSize,
      mtimeMs: st.mtimeMs ?? 0,
      sha256: sha256Hex(buf),
    };
  }

  async writeFile(
    pluginId: string,
    raw: z.infer<typeof writeFileSchema>
  ): Promise<{ mtimeMs: number; size: number; sha256: string }> {
    if (!hasWriteExpectation(raw.expect)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'writeFile requires an explicit version expectation (mtimeMs, size, sha256, missing, or force)',
        { reason: 'missing_version_expectation' }
      );
    }
    const { handle, ws } = await this.resolveActiveWorkspace(pluginId, raw.workspaceRef, raw.host);
    const abs = this.resolveScopedPath(handle, ws, raw.path, { allowRoot: false });
    const encoding = raw.encoding ?? 'utf8';
    const data = Buffer.from(raw.content, encoding);
    if (data.length > MAX_WORKSPACE_WRITE_BYTES) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `write payload exceeds ${MAX_WORKSPACE_WRITE_BYTES} bytes`,
        { reason: 'payload_too_large', maxBytes: MAX_WORKSPACE_WRITE_BYTES }
      );
    }
    try {
      const res = await ws.writeFile(abs, data, raw.expect);
      return { mtimeMs: res.mtimeMs, size: res.size, sha256: sha256Hex(data) };
    } catch (err) {
      if (err instanceof WorkspaceConflictError) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          err.message,
          {
            reason: 'version_conflict',
            exists: err.exists,
            ...(err.size !== undefined ? { size: err.size } : {}),
            ...(err.mtimeMs !== undefined ? { mtimeMs: err.mtimeMs } : {}),
          }
        );
      }
      if (err instanceof WorkspaceReplaceError) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          err.message,
          { reason: 'payload_too_large', limit: err.limit }
        );
      }
      throw err;
    }
  }

  async mkdirp(
    pluginId: string,
    raw: z.infer<typeof pathOpSchema>
  ): Promise<{ created: boolean }> {
    const { handle, ws } = await this.resolveActiveWorkspace(pluginId, raw.workspaceRef, raw.host);
    const abs = this.resolveScopedPath(handle, ws, raw.path, { allowRoot: true });
    await ws.mkdirp(abs);
    return { created: true };
  }

  async rename(
    pluginId: string,
    raw: z.infer<typeof renameSchema>
  ): Promise<{ renamed: boolean }> {
    const { handle, ws } = await this.resolveActiveWorkspace(pluginId, raw.workspaceRef, raw.host);
    const fromAbs = this.resolveScopedPath(handle, ws, raw.from, { allowRoot: false });
    const toAbs = this.resolveScopedPath(handle, ws, raw.to, { allowRoot: false });
    await ws.rename(fromAbs, toAbs, handle.root);
    return { renamed: true };
  }

  async remove(
    pluginId: string,
    raw: z.infer<typeof pathOpSchema>
  ): Promise<{ removed: boolean; notEmpty?: boolean }> {
    const { handle, ws } = await this.resolveActiveWorkspace(pluginId, raw.workspaceRef, raw.host);
    const abs = this.resolveScopedPath(handle, ws, raw.path, { allowRoot: false });
    return ws.remove(abs, handle.root);
  }

  async exec(
    pluginId: string,
    raw: z.infer<typeof execSchema>,
    signal: AbortSignal
  ): Promise<WorkspaceExecReceipt> {
    const { handle, ws } = await this.resolveActiveWorkspace(pluginId, raw.workspaceRef, raw.host);
    const cwd = this.resolveScopedPath(handle, ws, raw.cwd ?? '.', { allowRoot: true });
    const commandHash = hashCommand(raw.command);
    const effectiveGrantId = raw.grantId ?? handle.grantId;
    this.grantStore.assertCommandAllowed({
      pluginId,
      host: handle.host,
      root: handle.root,
      kind: raw.kind,
      commandHash,
      ...(effectiveGrantId ? { grantId: effectiveGrantId } : {}),
      P: sep(ws),
    });
    const envOverlay = validateEnvOverlay(raw.env);

    const execId = raw.execId ?? `exec_${randomUUID()}`;
    if (this.receipts.has(execId) || this.activeExecs.has(execId)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `execId "${execId}" already exists`,
        { reason: 'duplicate_exec_id', execId }
      );
    }

    const startedAt = this.clock();
    const runningReceipt: WorkspaceExecReceipt = {
      execId,
      pluginId,
      workspaceRef: handle.ref,
      host: handle.host,
      root: handle.root,
      cwd,
      kind: raw.kind,
      commandHash,
      status: 'running',
      exitCode: null,
      timedOut: false,
      cancelled: false,
      tail: '',
      bytes: 0,
      startedAt,
    };
    this.storeReceipt(runningReceipt);

    const controller = new AbortController();
    const active: ActiveExec = { execId, pluginId, controller };
    this.activeExecs.set(execId, active);
    const onParentAbort = (): void => {
      if (!active.cancelReason) active.cancelReason = 'rpc_cancelled';
      controller.abort();
    };
    if (signal.aborted) {
      onParentAbort();
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const result = await this.runCommandOnHost(
        handle.host,
        raw.command,
        cwd,
        raw.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
        envOverlay,
        execId,
        controller.signal
      );
      const receipt = this.finalizeExecReceipt(runningReceipt, result, active.cancelReason);
      this.storeReceipt(receipt);
      return receipt;
    } finally {
      signal.removeEventListener('abort', onParentAbort);
      this.activeExecs.delete(execId);
    }
  }

  execCancel(
    pluginId: string,
    raw: z.infer<typeof execCancelSchema>
  ): { execId: string; status: WorkspaceExecStatus; cancelled: boolean } {
    const receipt = this.receipts.get(raw.execId);
    if (!receipt || receipt.pluginId !== pluginId) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `execution "${raw.execId}" not found`,
        { reason: 'exec_not_found', execId: raw.execId }
      );
    }
    const active = this.activeExecs.get(raw.execId);
    if (!active) {
      return {
        execId: raw.execId,
        status: receipt.status,
        cancelled: receipt.cancelled,
      };
    }
    active.cancelReason = raw.reason ?? 'explicit_cancel';
    active.controller.abort();
    return {
      execId: raw.execId,
      status: 'cancelled',
      cancelled: true,
    };
  }

  execReceipt(
    pluginId: string,
    raw: z.infer<typeof execReceiptSchema>
  ): WorkspaceExecReceipt {
    const receipt = this.receipts.get(raw.execId);
    if (!receipt || receipt.pluginId !== pluginId) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `execution receipt "${raw.execId}" not found`,
        { reason: 'exec_not_found', execId: raw.execId }
      );
    }
    return receipt;
  }

  async git(
    pluginId: string,
    raw: z.infer<typeof gitSchema>
  ): Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
    timedOut: boolean;
    spawnError?: string;
  }> {
    const { handle, ws } = await this.resolveActiveWorkspace(pluginId, raw.workspaceRef, raw.host);
    const cwd = this.resolveScopedPath(handle, ws, raw.cwd ?? '.', { allowRoot: true });
    const effectiveGrantId = raw.grantId ?? handle.grantId;
    if (raw.grantId) {
      this.grantStore.assertScopeRootAllowed(pluginId, handle.host, handle.root, raw.grantId, sep(ws));
    }
    await this.validateGitArgs(handle, ws, cwd, raw.args, effectiveGrantId);

    const runEnv =
      handle.host === 'local'
        ? (buildSanitizedLocalEnv({}) as Record<string, string>)
        : undefined;
    const extraGitArgs: string[] = [];
    const subcommand = raw.args[0];
    if (
      subcommand === 'merge' ||
      subcommand === 'commit' ||
      subcommand === 'cherry-pick' ||
      subcommand === 'revert'
    ) {
      const [nameRes, emailRes] = await Promise.all([
        ws.run(['git', 'config', '--get', 'user.name'], {
          cwd,
          timeoutMs: 5000,
          ...(runEnv ? { env: runEnv } : {}),
        }),
        ws.run(['git', 'config', '--get', 'user.email'], {
          cwd,
          timeoutMs: 5000,
          ...(runEnv ? { env: runEnv } : {}),
        }),
      ]);
      if (nameRes.code !== 0 || !nameRes.output.toString('utf8').trim()) {
        extraGitArgs.push('-c', 'user.name=fleetherd');
      }
      if (emailRes.code !== 0 || !emailRes.output.toString('utf8').trim()) {
        extraGitArgs.push('-c', 'user.email=fleetherd@local');
      }
    }
    const argv = ['git', '-c', 'core.hooksPath=/dev/null', ...extraGitArgs, ...raw.args];
    const res = await ws.run(argv, {
      cwd,
      timeoutMs: raw.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      ...(runEnv ? { env: runEnv } : {}),
    });
    return {
      exitCode: res.code,
      stdout: this.redact(res.output.toString('utf8')),
      stderr: this.redact(res.stderr),
      truncated: res.truncated,
      timedOut: res.timedOut,
      ...(res.spawnError ? { spawnError: this.redact(res.spawnError) } : {}),
    };
  }

  private assertHostConfigured(host: string): void {
    if (host === 'local') return;
    const known = new Set<string>(this.getHosts());
    const cfgHosts = this.getConfig()?.hosts;
    if (cfgHosts) {
      for (const id of Object.keys(cfgHosts)) known.add(id);
    }
    if (this.extraAllowedRoots[host]) known.add(host);
    if (!known.has(host)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace host "${host}" is not configured`,
        { reason: 'unknown_host', host }
      );
    }
  }

  private requireHandle(
    pluginId: string,
    workspaceRef: string,
    expectedHost?: string
  ): WorkspaceHandle {
    const handle = this.handles.get(workspaceRef);
    if (!handle || handle.pluginId !== pluginId) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace handle "${workspaceRef}" is not open for this plugin`,
        { reason: 'unknown_workspace_ref', workspaceRef }
      );
    }
    if (expectedHost !== undefined && expectedHost !== handle.host) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace host mismatch: expected "${handle.host}", got "${expectedHost}"`,
        { reason: 'host_mismatch', expectedHost: handle.host, actualHost: expectedHost }
      );
    }
    return handle;
  }

  private async resolveActiveWorkspace(
    pluginId: string,
    workspaceRef: string,
    expectedHost?: string
  ): Promise<{ handle: WorkspaceHandle; ws: Workspace }> {
    const handle = this.requireHandle(pluginId, workspaceRef, expectedHost);
    this.assertHostConfigured(handle.host);
    const ws = this.workspaceFor(handle.host, handle.root);
    if (!ws) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace host "${handle.host}" is no longer reachable`,
        { reason: 'unknown_host', host: handle.host }
      );
    }
    const stillAuthorized = await this.findAuthorizedRoot(ws, handle.root);
    if (!stillAuthorized) {
      this.handles.delete(handle.ref);
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `workspace root "${handle.root}" on "${handle.host}" is no longer authorized`,
        { reason: 'unauthorized_root', host: handle.host, root: handle.root }
      );
    }
    if (handle.grantId) {
      this.grantStore.assertScopeRootAllowed(pluginId, handle.host, handle.root, handle.grantId, sep(ws));
    }
    return { handle, ws };
  }

  private normalizeKnownRoot(host: string, rawRoot: string, P: typeof path.posix): string {
    if (host === 'local') {
      const expanded = expandHome(rawRoot, os.homedir(), P);
      const resolved = P.resolve(expanded);
      return tidyPath(resolveLocalExistingRealpath(resolved), P);
    }
    return tidyPath(rawRoot, P);
  }

  private async resolveDirectory(ws: Workspace, rawRoot: string): Promise<string> {
    if (rawRoot.includes('\0')) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'workspace root contains invalid NUL character',
        { reason: 'invalid_path' }
      );
    }
    const P = sep(ws);
    if (ws.host === 'local') {
      const expanded = expandHome(rawRoot, os.homedir(), P);
      if (!P.isAbsolute(expanded)) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          'workspace root must be an absolute path',
          { reason: 'invalid_path' }
        );
      }
      let real: string;
      try {
        real = fs.realpathSync(expanded);
      } catch {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          `workspace root does not exist: ${rawRoot}`,
          { reason: 'root_not_directory' }
        );
      }
      const st = await ws.stat(real);
      if (!st.exists || !st.dir) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          `workspace root is not a directory: ${rawRoot}`,
          { reason: 'root_not_directory' }
        );
      }
      return tidyPath(real, P);
    }

    const res = await ws.run(['sh', '-c', 'cd -- "$1" && pwd -P', '_', rawRoot], {
      timeoutMs: 10_000,
    });
    const resolved = res.code === 0 ? res.output.toString('utf8').trim() : '';
    if (!resolved || !P.isAbsolute(resolved)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `workspace root is not a reachable directory on "${ws.host}": ${rawRoot}`,
        { reason: 'root_not_directory' }
      );
    }
    return tidyPath(resolved, P);
  }

  private authorizedCandidates(ws: Workspace): Set<string> {
    const rawCandidates: string[] = [];
    const cfg = this.getConfig();

    if (cfg?.agents) {
      for (const agent of Object.values(cfg.agents)) {
        const agentHost = agent.host ?? 'local';
        if (agentHost === ws.host && agent.cwd) {
          rawCandidates.push(agent.cwd);
        }
      }
    }
    if (cfg?.platforms) {
      for (const platform of Object.values(cfg.platforms)) {
        if (platform.type === 'webui' && platform.files?.roots) {
          rawCandidates.push(...platform.files.roots);
        }
      }
    }
    const extra = this.extraAllowedRoots[ws.host];
    if (extra) rawCandidates.push(...extra);
    return new Set(rawCandidates);
  }

  private async tryResolveAuthDir(
    ws: Workspace,
    candidate: string,
    P: typeof path.posix
  ): Promise<string | undefined> {
    if (ws.host === 'local') {
      const expanded = expandHome(candidate, os.homedir(), P);
      if (!P.isAbsolute(expanded)) return undefined;
      try {
        return tidyPath(fs.realpathSync(expanded), P);
      } catch {
        return tidyPath(expanded, P);
      }
    }
    const res = await ws.run(['sh', '-c', 'cd -- "$1" 2>/dev/null && pwd -P', '_', candidate], {
      timeoutMs: 10_000,
    });
    const out = res.code === 0 ? res.output.toString('utf8').trim() : '';
    if (out && P.isAbsolute(out)) return tidyPath(out, P);
    return P.isAbsolute(candidate) ? tidyPath(candidate, P) : undefined;
  }

  private async tryGitTopLevel(
    ws: Workspace,
    dir: string,
    P: typeof path.posix
  ): Promise<string | undefined> {
    const res = await ws.run(['git', '-C', dir, 'rev-parse', '--show-toplevel'], {
      timeoutMs: 10_000,
    });
    if (res.spawnError || res.code !== 0) return undefined;
    const out = res.output.toString('utf8').trim();
    return out && P.isAbsolute(out) ? tidyPath(out, P) : undefined;
  }

  private async findAuthorizedRoot(ws: Workspace, targetRoot: string): Promise<string | undefined> {
    const P = sep(ws);
    const dirs = new Set<string>();
    for (const candidate of this.authorizedCandidates(ws)) {
      const dir = await this.tryResolveAuthDir(ws, candidate, P);
      if (!dir) continue;
      if (inside(targetRoot, dir, P)) return dir;
      dirs.add(dir);
    }
    // Every call asks this, and git costs a process per directory (a round trip on a host): only when none has it.
    for (const dir of dirs) {
      const top = await this.tryGitTopLevel(ws, dir, P);
      if (top && inside(targetRoot, top, P)) return top;
    }
    return undefined;
  }

  private resolveScopedPath(
    handle: WorkspaceHandle,
    ws: Workspace,
    rawPath: string,
    opts: { readonly allowRoot: boolean }
  ): string {
    if (rawPath.includes('\0')) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'path contains invalid NUL character',
        { reason: 'invalid_path' }
      );
    }
    const P = sep(ws);
    const candidate = P.isAbsolute(rawPath)
      ? tidyPath(rawPath, P)
      : tidyPath(P.resolve(handle.root, rawPath), P);
    if (!inside(candidate, handle.root, P)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `path "${rawPath}" escapes workspace root "${handle.root}"`,
        { reason: 'path_outside_workspace', path: rawPath }
      );
    }
    const finalPath = ws.host === 'local' ? tidyPath(resolveLocalExistingRealpath(candidate), P) : candidate;
    if (!inside(finalPath, handle.root, P)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `path "${rawPath}" resolves outside workspace root "${handle.root}"`,
        { reason: 'path_outside_workspace', path: rawPath }
      );
    }
    if (!opts.allowRoot && finalPath === handle.root) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'operation cannot target the workspace root itself',
        { reason: 'root_target_forbidden' }
      );
    }
    return finalPath;
  }

  private async hashFile(ws: Workspace, abs: string, maxBytes: number): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of ws.readPieces(abs, maxBytes)) {
      hash.update(chunk);
    }
    return hash.digest('hex');
  }

  private async runCommandOnHost(
    host: string,
    command: string,
    cwd: string,
    timeoutMs: number,
    envOverlay: Record<string, string>,
    execId: string,
    signal: AbortSignal
  ): Promise<BashRunResult> {
    const logDir = path.join(this.baseDir, 'plugin-data', '_workspace', 'exec-logs');
    if (host === 'local') {
      return this.runLocalBash({
        command,
        cwd,
        timeoutMs,
        logDir,
        stamp: execId,
        signal,
        env: buildSanitizedLocalEnv(envOverlay),
      });
    }
    const remote = this.remoteHostFor(host);
    if (!remote) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `remote host "${host}" is not available for command execution`,
        { reason: 'unknown_host', host }
      );
    }
    return this.runRemoteBash(remote, {
      command,
      cwd,
      timeoutMs,
      logDir,
      stamp: execId,
      signal,
      env: envOverlay,
    });
  }

  private finalizeExecReceipt(
    base: WorkspaceExecReceipt,
    result: BashRunResult,
    cancelReason?: string
  ): WorkspaceExecReceipt {
    const status: WorkspaceExecStatus = result.aborted
      ? 'cancelled'
      : result.timedOut
        ? 'timed_out'
        : result.spawnError
          ? 'spawn_error'
          : result.exitCode === 0
            ? 'completed'
            : 'failed';
    return {
      ...base,
      status,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      cancelled: result.aborted,
      tail: this.redact(result.tail),
      bytes: result.bytes,
      finishedAt: this.clock(),
      ...(cancelReason && result.aborted ? { cancelReason } : {}),
      ...(result.spawnError ? { spawnError: this.redact(result.spawnError) } : {}),
    };
  }

  private storeReceipt(receipt: WorkspaceExecReceipt): void {
    const existed = this.receipts.has(receipt.execId);
    this.receipts.set(receipt.execId, receipt);
    if (existed) return;
    const order = this.pluginReceiptOrder.get(receipt.pluginId) ?? [];
    order.push(receipt.execId);
    while (order.length > MAX_RECEIPTS_PER_PLUGIN) {
      const oldest = order.shift();
      if (oldest && !this.activeExecs.has(oldest)) {
        this.receipts.delete(oldest);
      }
    }
    this.pluginReceiptOrder.set(receipt.pluginId, order);
  }

  private assertNoForbiddenGitFlags(args: readonly string[]): void {
    for (const arg of args) {
      if (FORBIDDEN_GIT_FLAGS.has(arg) || FORBIDDEN_GIT_FLAG_PREFIXES.some((p) => arg.startsWith(p))) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          `git option "${arg}" is not allowed`,
          { reason: 'git_flag_forbidden', flag: arg }
        );
      }
    }
  }

  private async validateGitArgs(
    handle: WorkspaceHandle,
    ws: Workspace,
    cwd: string,
    args: readonly string[],
    grantId: string | undefined
  ): Promise<void> {
    const subcommand = args[0];
    if (!subcommand || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git subcommand "${subcommand ?? ''}" is not allowed`,
        { reason: 'git_subcommand_forbidden', subcommand: subcommand ?? '' }
      );
    }
    this.assertNoForbiddenGitFlags(args);
    if (subcommand === 'symbolic-ref') {
      this.validateGitSymbolicRefArgs(args.slice(1));
      return;
    }
    if (subcommand === 'worktree') {
      this.validateGitWorktreeArgs(handle, ws, args.slice(1), grantId);
      return;
    }
    if (subcommand === 'branch') {
      this.validateGitBranchArgs(handle, ws, args.slice(1), grantId);
      return;
    }
    if (subcommand === 'merge') {
      await this.validateGitMergeArgs(handle, ws, cwd, args.slice(1), grantId);
      return;
    }
    if (subcommand === 'read-tree') {
      await this.validateCheckoutUndo(handle, ws, cwd, args.slice(1), grantId);
      return;
    }
    if (subcommand === 'update-ref') {
      await this.validateGitUpdateRefArgs(handle, ws, args.slice(1), grantId);
      return;
    }
    if (subcommand === 'push') {
      await this.validateGitPushArgs(handle, ws, args.slice(1), grantId);
      return;
    }
    validateReadGitSubcommandArgs(subcommand, args.slice(1), (rawPath) =>
      this.assertScopedGitPath(handle, ws, cwd, rawPath)
    );
  }

  private assertScopedGitPath(
    handle: WorkspaceHandle,
    ws: Workspace,
    cwd: string,
    rawPath: string
  ): void {
    if (rawPath.startsWith(':')) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git magic pathspec "${rawPath}" is not allowed`,
        { reason: 'path_outside_workspace', path: rawPath }
      );
    }
    const P = sep(ws);
    const candidate = P.isAbsolute(rawPath) ? rawPath : P.resolve(cwd, rawPath);
    this.resolveScopedPath(handle, ws, candidate, { allowRoot: true });
  }

  private validateGitSymbolicRefArgs(rest: readonly string[]): void {
    const positionals: string[] = [];
    for (const token of rest) {
      if (ALLOWED_SYMBOLIC_REF_FLAGS.has(token)) continue;
      if (token.startsWith('-')) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          `git symbolic-ref option "${token}" is not allowed`,
          { reason: 'git_flag_forbidden', flag: token }
        );
      }
      positionals.push(token);
    }
    if (positionals.length !== 1) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'git symbolic-ref is read-only and accepts only a single ref name',
        { reason: 'git_symbolic_ref_write_forbidden' }
      );
    }
  }

  private assertAuthorizedShortBranch(
    handle: WorkspaceHandle,
    ws: Workspace,
    rawBranch: string,
    grantId: string | undefined
  ): void {
    const branch = normalizeShortGitBranchName(rawBranch);
    if (!branch) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git branch "${rawBranch}" is not a valid short branch name`,
        { reason: 'git_ref_not_granted', branch: rawBranch }
      );
    }
    this.grantStore.assertGitWriteAllowed({
      pluginId: handle.pluginId,
      host: handle.host,
      root: handle.root,
      ...(grantId ? { grantId } : {}),
      targetBranch: branch,
      allowBranchPrefix: true,
      P: sep(ws),
    });
  }

  private classifyBranchFlag(token: string): 'delete' | 'show_current' | 'list' | 'list_value' | 'read' {
    if (BRANCH_DELETE_FLAGS.has(token)) return 'delete';
    if (token === '--show-current') return 'show_current';
    if (token === '-l' || token === '--list') return 'list';
    if (ALLOWED_BRANCH_READ_VALUE_FLAGS.has(token)) return 'list_value';
    const isPrefixFlag = ALLOWED_BRANCH_READ_PREFIX_FLAGS.some((p) => token.startsWith(p));
    if (ALLOWED_BRANCH_READ_FLAGS.has(token) || isPrefixFlag) {
      return BRANCH_LIST_FILTER_PREFIXES.some((p) => token.startsWith(p)) ? 'list' : 'read';
    }
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      `git branch option "${token}" is not allowed`,
      { reason: 'git_flag_forbidden', flag: token }
    );
  }

  private parseBranchArgs(rest: readonly string[]): {
    readonly isDelete: boolean;
    readonly isList: boolean;
    readonly isShowCurrent: boolean;
    readonly positionals: readonly string[];
  } {
    let isDelete = false;
    let isList = false;
    let isShowCurrent = false;
    let afterDashDash = false;
    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (!afterDashDash && token === '--') {
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && token.startsWith('-')) {
        const kind = this.classifyBranchFlag(token);
        if (kind === 'delete') isDelete = true;
        else if (kind === 'show_current') isShowCurrent = true;
        else if (kind === 'list') isList = true;
        else if (kind === 'list_value') {
          isList = true;
          if (i + 1 < rest.length && !rest[i + 1]!.startsWith('-')) {
            i += 1;
          }
        }
        continue;
      }
      positionals.push(token);
    }
    return { isDelete, isList, isShowCurrent, positionals };
  }

  private validateGitBranchArgs(
    handle: WorkspaceHandle,
    ws: Workspace,
    rest: readonly string[],
    grantId: string | undefined
  ): void {
    const { isDelete, isList, isShowCurrent, positionals } = this.parseBranchArgs(rest);
    if (isDelete) {
      if (isList || isShowCurrent) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          'git branch delete cannot be combined with listing options',
          { reason: 'git_flag_forbidden' }
        );
      }
      if (positionals.length === 0) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          'git branch delete requires at least one branch name'
        );
      }
      for (const rawBranch of positionals) {
        this.assertAuthorizedShortBranch(handle, ws, rawBranch, grantId);
      }
      return;
    }
    if (isShowCurrent) {
      if (positionals.length > 0) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          'git branch --show-current takes no branch arguments'
        );
      }
      return;
    }
    if (isList || positionals.length === 0) return;
    if (positionals.length > 2) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'git branch create accepts at most <branch> [<start-point>]'
      );
    }
    this.assertAuthorizedShortBranch(handle, ws, positionals[0]!, grantId);
  }

  private isStrictCheckoutFastForward(rest: readonly string[]): boolean {
    if (rest.length !== 2 || rest[0] !== '--ff-only') return false;
    const oid = rest[1]!;
    return GIT_OID_RE.test(oid) && !ZERO_GIT_OID_RE.test(oid);
  }

  private async assertNoGitOperationInProgress(
    handle: WorkspaceHandle,
    ws: Workspace,
    cwd: string,
    branch: string,
    runEnv: Record<string, string> | undefined
  ): Promise<void> {
    const pathsRes = await ws.run(
      [
        'git',
        '-c',
        'core.hooksPath=/dev/null',
        'rev-parse',
        '--git-path',
        'MERGE_HEAD',
        '--git-path',
        'REBASE_HEAD',
        '--git-path',
        'CHERRY_PICK_HEAD',
        '--git-path',
        'REVERT_HEAD',
        '--git-path',
        'BISECT_LOG',
        '--git-path',
        'rebase-merge',
        '--git-path',
        'rebase-apply',
      ],
      { cwd, timeoutMs: DEFAULT_GIT_TIMEOUT_MS, ...(runEnv ? { env: runEnv } : {}) }
    );
    const P = sep(ws);
    if (pathsRes.code === 0) {
      for (const rawLine of pathsRes.output.toString('utf8').split('\n')) {
        const rel = rawLine.trim();
        if (!rel) continue;
        const full = P.isAbsolute(rel) ? rel : P.resolve(cwd, rel);
        const st = await ws.stat(full);
        if (st.exists) {
          throw new PluginRpcError(
            PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
            'git checkout fast-forward refused: a merge, rebase, or other git operation is in progress',
            { reason: 'git_operation_in_progress', branch }
          );
        }
      }
    }
    const unmerged = await ws.run(
      ['git', '-c', 'core.hooksPath=/dev/null', 'diff', '--name-only', '--diff-filter=U'],
      { cwd, timeoutMs: DEFAULT_GIT_TIMEOUT_MS, ...(runEnv ? { env: runEnv } : {}) }
    );
    if (unmerged.code === 0 && unmerged.output.toString('utf8').trim() !== '') {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'git checkout fast-forward refused: repository has unmerged conflict entries',
        { reason: 'git_operation_in_progress', branch }
      );
    }
  }

  /** The checked-out branch a grant allows to be moved, with no git operation of the person's under way. */
  private async assertMovableCheckout(
    handle: WorkspaceHandle,
    ws: Workspace,
    cwd: string,
    grantId: string | undefined
  ): Promise<{ readonly branch: string; readonly runEnv: Record<string, string> | undefined }> {
    const runEnv =
      handle.host === 'local'
        ? (buildSanitizedLocalEnv({}) as Record<string, string>)
        : undefined;
    const sym = await ws.run(
      ['git', '-c', 'core.hooksPath=/dev/null', 'symbolic-ref', '--short', 'HEAD'],
      { cwd, timeoutMs: DEFAULT_GIT_TIMEOUT_MS, ...(runEnv ? { env: runEnv } : {}) }
    );
    const branch = sym.code === 0 ? normalizeGitBranchName(sym.output.toString('utf8')) : null;
    if (!branch) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'git checkout fast-forward requires HEAD to be on an authorized target branch (not detached)',
        { reason: 'git_checkout_not_on_branch' }
      );
    }
    this.grantStore.assertGitWriteAllowed({
      pluginId: handle.pluginId,
      host: handle.host,
      root: handle.root,
      ...(grantId ? { grantId } : {}),
      targetBranch: branch,
      requireCheckoutFastForward: true,
      P: sep(ws),
    });
    await this.assertNoGitOperationInProgress(handle, ws, cwd, branch, runEnv);
    return { branch, runEnv };
  }

  private async validateCheckoutFastForward(
    handle: WorkspaceHandle,
    ws: Workspace,
    cwd: string,
    newOid: string,
    grantId: string | undefined
  ): Promise<void> {
    const { branch, runEnv } = await this.assertMovableCheckout(handle, ws, cwd, grantId);
    const anc = await ws.run(
      ['git', '-c', 'core.hooksPath=/dev/null', 'merge-base', '--is-ancestor', 'HEAD', newOid],
      { cwd, timeoutMs: DEFAULT_GIT_TIMEOUT_MS, ...(runEnv ? { env: runEnv } : {}) }
    );
    if (anc.code !== 0) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git checkout fast-forward refused: HEAD is not an ancestor of ${newOid} (history rewrite forbidden)`,
        { reason: 'git_history_rewrite_forbidden', branch, newOid }
      );
    }
  }

  /**
   * A fast-forward git gave up on after it had already changed the files (the branch was locked) is taken back with
   * `read-tree -m -u <commit> HEAD`, and in no other form: it resets only what is, byte for byte, what that commit has.
   */
  private async validateCheckoutUndo(
    handle: WorkspaceHandle,
    ws: Workspace,
    cwd: string,
    rest: readonly string[],
    grantId: string | undefined
  ): Promise<void> {
    const [merge, update, oid, head] = rest;
    if (
      rest.length !== 4 ||
      merge !== '-m' ||
      update !== '-u' ||
      head !== 'HEAD' ||
      !GIT_OID_RE.test(oid!) ||
      ZERO_GIT_OID_RE.test(oid!)
    ) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'git read-tree is only allowed as: -m -u <full commit SHA> HEAD',
        { reason: 'git_flag_forbidden' }
      );
    }
    const { branch, runEnv } = await this.assertMovableCheckout(handle, ws, cwd, grantId);
    const landed = await ws.run(
      ['git', '-c', 'core.hooksPath=/dev/null', 'merge-base', '--is-ancestor', oid!, 'HEAD'],
      { cwd, timeoutMs: DEFAULT_GIT_TIMEOUT_MS, ...(runEnv ? { env: runEnv } : {}) }
    );
    if (landed.code !== 1) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git read-tree refused: ${oid} is not a commit that failed to reach ${branch}`,
        { reason: 'git_nothing_to_undo', branch, oid }
      );
    }
  }

  private async getCheckedOutBranch(
    handle: WorkspaceHandle,
    ws: Workspace,
    cwd: string
  ): Promise<string | null> {
    const runEnv =
      handle.host === 'local'
        ? (buildSanitizedLocalEnv({}) as Record<string, string>)
        : undefined;
    const sym = await ws.run(
      ['git', '-c', 'core.hooksPath=/dev/null', 'symbolic-ref', '--short', 'HEAD'],
      { cwd, timeoutMs: DEFAULT_GIT_TIMEOUT_MS, ...(runEnv ? { env: runEnv } : {}) }
    );
    return sym.code === 0 ? normalizeGitBranchName(sym.output.toString('utf8')) : null;
  }

  private async validateGitMergeArgs(
    handle: WorkspaceHandle,
    ws: Workspace,
    cwd: string,
    rest: readonly string[],
    grantId: string | undefined
  ): Promise<void> {
    if (cwd === handle.root) {
      if (this.isStrictCheckoutFastForward(rest)) {
        await this.validateCheckoutFastForward(handle, ws, cwd, rest[1]!, grantId);
        return;
      }
      this.grantStore.assertGitWriteAllowed({
        pluginId: handle.pluginId,
        host: handle.host,
        root: handle.root,
        ...(grantId ? { grantId } : {}),
        P: sep(ws),
      });
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'git merge must run inside an isolated worktree, not the repository root',
        { reason: 'git_merge_root_forbidden' }
      );
    }
    const checkedOut = await this.getCheckedOutBranch(handle, ws, cwd);
    if (checkedOut !== null) {
      if (this.isStrictCheckoutFastForward(rest)) {
        await this.validateCheckoutFastForward(handle, ws, cwd, rest[1]!, grantId);
        return;
      }
      if (rest.length === 1 && (rest[0] === '--abort' || rest[0] === '--quit')) {
        this.grantStore.assertGitWriteAllowed({
          pluginId: handle.pluginId,
          host: handle.host,
          root: handle.root,
          ...(grantId ? { grantId } : {}),
          targetBranch: checkedOut,
          allowBranchPrefix: true,
          P: sep(ws),
        });
        return;
      }
      this.grantStore.assertGitWriteAllowed({
        pluginId: handle.pluginId,
        host: handle.host,
        root: handle.root,
        ...(grantId ? { grantId } : {}),
        targetBranch: checkedOut,
        requireBranchPrefixOnly: true,
        P: sep(ws),
      });
      this.validateWorktreeMergeFlags(rest);
      return;
    }
    this.grantStore.assertGitWriteAllowed({
      pluginId: handle.pluginId,
      host: handle.host,
      root: handle.root,
      ...(grantId ? { grantId } : {}),
      P: sep(ws),
    });
    this.validateWorktreeMergeFlags(rest);
  }

  private validateWorktreeMergeFlags(rest: readonly string[]): void {
    let positionalCount = 0;
    let sawAbort = false;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (ALLOWED_MERGE_FLAGS.has(token)) {
        if (token === '--abort' || token === '--quit') sawAbort = true;
        continue;
      }
      if (ALLOWED_MERGE_VALUE_FLAGS.has(token)) {
        if (i + 1 >= rest.length) {
          throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, `git merge option "${token}" requires a value`);
        }
        i += 1;
        continue;
      }
      if (
        token.startsWith('--message=') ||
        token.startsWith('--strategy=') ||
        token.startsWith('--strategy-option=')
      ) {
        continue;
      }
      if (token.startsWith('-')) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          `git merge option "${token}" is not allowed`,
          { reason: 'git_flag_forbidden', flag: token }
        );
      }
      positionalCount += 1;
    }
    if (!sawAbort && positionalCount !== 1) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'git merge requires a single commit/branch argument (or --abort/--quit)'
      );
    }
  }

  private async validateGitUpdateRefArgs(
    handle: WorkspaceHandle,
    ws: Workspace,
    rest: readonly string[],
    grantId: string | undefined
  ): Promise<void> {
    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === '--no-deref') continue;
      if (token === '-m') {
        if (i + 1 >= rest.length) {
          throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, 'git update-ref -m requires a message');
        }
        i += 1;
        continue;
      }
      if (token.startsWith('-')) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          `git update-ref option "${token}" is not allowed`,
          { reason: 'git_flag_forbidden', flag: token }
        );
      }
      positionals.push(token);
    }
    if (positionals.length !== 3) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'git update-ref requires exact CAS form: <refs/heads/branch> <new-oid> <old-oid>',
        { reason: 'git_cas_required' }
      );
    }
    const [ref, newOid, oldOid] = positionals as [string, string, string];
    if (!ref.startsWith('refs/heads/')) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git update-ref target "${ref}" must be under refs/heads/`,
        { reason: 'git_ref_not_granted', ref }
      );
    }
    const branch = normalizeGitBranchName(ref);
    if (!branch) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git update-ref target "${ref}" is not a valid branch ref`,
        { reason: 'git_ref_not_granted', ref }
      );
    }
    if (!GIT_OID_RE.test(newOid) || !GIT_OID_RE.test(oldOid) || ZERO_GIT_OID_RE.test(newOid) || ZERO_GIT_OID_RE.test(oldOid)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'git update-ref requires non-zero full commit SHAs for both new and expected old OIDs',
        { reason: 'git_invalid_oid' }
      );
    }
    this.grantStore.assertGitWriteAllowed({
      pluginId: handle.pluginId,
      host: handle.host,
      root: handle.root,
      ...(grantId ? { grantId } : {}),
      targetBranch: branch,
      P: sep(ws),
    });
    // Enforce fast-forward only: oldOid must be an ancestor of newOid (no history rewrite).
    const runEnv =
      handle.host === 'local'
        ? (buildSanitizedLocalEnv({}) as Record<string, string>)
        : undefined;
    const anc = await ws.run(
      ['git', '-c', 'core.hooksPath=/dev/null', 'merge-base', '--is-ancestor', oldOid, newOid],
      {
        cwd: handle.root,
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        ...(runEnv ? { env: runEnv } : {}),
      }
    );
    if (anc.code !== 0) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git update-ref refused: ${oldOid} is not an ancestor of ${newOid} (history rewrite forbidden)`,
        { reason: 'git_history_rewrite_forbidden', branch, oldOid, newOid }
      );
    }
  }

  private async assertPushRefNotAmbiguous(
    handle: WorkspaceHandle,
    ws: Workspace,
    branch: string,
    refspec: string
  ): Promise<void> {
    const runEnv =
      handle.host === 'local'
        ? (buildSanitizedLocalEnv({}) as Record<string, string>)
        : undefined;
    const tagRes = await ws.run(
      ['git', '-c', 'core.hooksPath=/dev/null', 'show-ref', '--verify', '--quiet', `refs/tags/${branch}`],
      { cwd: handle.root, timeoutMs: DEFAULT_GIT_TIMEOUT_MS, ...(runEnv ? { env: runEnv } : {}) }
    );
    const headRes = await ws.run(
      ['git', '-c', 'core.hooksPath=/dev/null', 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
      { cwd: handle.root, timeoutMs: DEFAULT_GIT_TIMEOUT_MS, ...(runEnv ? { env: runEnv } : {}) }
    );
    if (tagRes.code === 0 || headRes.code !== 0) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git push refspec "${refspec}" is ambiguous with a tag or missing branch; use explicit refs/heads/${branch}:refs/heads/${branch}`,
        { reason: 'git_ambiguous_ref', branch, refspec }
      );
    }
  }

  private async validateGitPushArgs(
    handle: WorkspaceHandle,
    ws: Workspace,
    rest: readonly string[],
    grantId: string | undefined
  ): Promise<void> {
    const positionals: string[] = [];
    for (const token of rest) {
      if (token === '--porcelain') continue;
      if (token.startsWith('-')) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          `git push option "${token}" is not allowed`,
          { reason: 'git_flag_forbidden', flag: token }
        );
      }
      positionals.push(token);
    }
    if (positionals.length !== 2) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'git push requires exact form: <remote> <branch-refspec>',
        { reason: 'git_push_invalid_args' }
      );
    }
    const [rawRemote, refspec] = positionals as [string, string];
    const remote = normalizeGitRemoteName(rawRemote);
    if (!remote) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git push remote "${rawRemote}" is not a valid remote name`,
        { reason: 'git_remote_not_granted', remote: rawRemote }
      );
    }
    if (refspec.startsWith('+') || refspec.startsWith(':')) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git push refspec "${refspec}" (force or delete) is forbidden`,
        { reason: 'git_force_push_forbidden', refspec }
      );
    }
    const parts = refspec.split(':');
    if (parts.length > 2) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git push refspec "${refspec}" is invalid`,
        { reason: 'git_ref_not_granted', refspec }
      );
    }
    const srcBranch = normalizeGitBranchName(parts[0]!);
    const dstBranch = parts.length === 2 ? normalizeGitBranchName(parts[1]!) : srcBranch;
    if (!srcBranch || !dstBranch || srcBranch !== dstBranch) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git push refspec "${refspec}" must target the same approved branch`,
        { reason: 'git_ref_not_granted', refspec }
      );
    }
    this.grantStore.assertGitWriteAllowed({
      pluginId: handle.pluginId,
      host: handle.host,
      root: handle.root,
      ...(grantId ? { grantId } : {}),
      targetBranch: dstBranch,
      requirePush: true,
      remote,
      P: sep(ws),
    });
    const fullRef = `refs/heads/${dstBranch}`;
    const isFullHeadRefspec = parts.length === 2 && parts[0] === fullRef && parts[1] === fullRef;
    if (!isFullHeadRefspec) {
      await this.assertPushRefNotAmbiguous(handle, ws, dstBranch, refspec);
    }
  }

  private validateGitWorktreeArgs(
    handle: WorkspaceHandle,
    ws: Workspace,
    rest: readonly string[],
    grantId: string | undefined
  ): void {
    const action = rest[0];
    if (!action || !ALLOWED_WORKTREE_ACTIONS.has(action)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git worktree action "${action ?? ''}" is not allowed`,
        { reason: 'git_subcommand_forbidden', action: action ?? '' }
      );
    }
    if (action === 'add') {
      this.validateGitWorktreeAddArgs(handle, ws, rest.slice(1), grantId);
      return;
    }
    if (action === 'remove') {
      this.validateGitWorktreeRemoveArgs(handle, ws, rest.slice(1));
      return;
    }
    const allowedFlags = action === 'list' ? ALLOWED_WORKTREE_LIST_FLAGS : ALLOWED_WORKTREE_PRUNE_FLAGS;
    for (const token of rest.slice(1)) {
      if (allowedFlags.has(token)) continue;
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `git worktree ${action} argument "${token}" is not allowed`,
        { reason: 'git_flag_forbidden', flag: token }
      );
    }
  }

  private parseWorktreeAddArgs(rest: readonly string[]): {
    readonly isDetach: boolean;
    readonly newBranch: string | undefined;
    readonly positionals: readonly string[];
  } {
    let isDetach = false;
    let newBranch: string | undefined;
    let afterDashDash = false;
    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (!afterDashDash && token === '--') {
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && token.startsWith('-')) {
        if (token === '-b') {
          if (newBranch !== undefined || i + 1 >= rest.length) {
            throw new PluginRpcError(
              PROTOCOL_ERROR_CODES.INVALID_PARAMS,
              'git worktree add -b requires a single branch name'
            );
          }
          newBranch = rest[i + 1]!;
          i += 1;
          continue;
        }
        if (ALLOWED_WORKTREE_ADD_FLAGS.has(token)) {
          if (token === '--detach' || token === '-d') isDetach = true;
          continue;
        }
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          `git worktree add option "${token}" is not allowed`,
          { reason: 'git_flag_forbidden', flag: token }
        );
      }
      positionals.push(token);
    }
    return { isDetach, newBranch, positionals };
  }

  private validateGitWorktreeAddArgs(
    handle: WorkspaceHandle,
    ws: Workspace,
    rest: readonly string[],
    grantId: string | undefined
  ): void {
    const { isDetach, newBranch, positionals } = this.parseWorktreeAddArgs(rest);
    if (isDetach && newBranch !== undefined) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'git worktree add cannot combine --detach and -b'
      );
    }
    if (!isDetach && newBranch === undefined) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        'git worktree add must specify --detach or an authorized -b <branch>',
        { reason: 'git_worktree_branch_required' }
      );
    }
    const targetPath = positionals[0];
    if (!targetPath) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'git worktree add requires a target path',
        { reason: 'invalid_path' }
      );
    }
    if (positionals.length > 2) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'git worktree add accepts at most <path> [<commit-ish>]'
      );
    }
    this.resolveScopedPath(handle, ws, targetPath, { allowRoot: false });
    if (newBranch !== undefined) {
      this.assertAuthorizedShortBranch(handle, ws, newBranch, grantId);
    }
  }

  private validateGitWorktreeRemoveArgs(
    handle: WorkspaceHandle,
    ws: Workspace,
    rest: readonly string[]
  ): void {
    let afterDashDash = false;
    const positionals: string[] = [];
    for (const token of rest) {
      if (!afterDashDash && token === '--') {
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && token.startsWith('-')) {
        if (ALLOWED_WORKTREE_REMOVE_FLAGS.has(token)) continue;
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          `git worktree remove option "${token}" is not allowed`,
          { reason: 'git_flag_forbidden', flag: token }
        );
      }
      positionals.push(token);
    }
    const targetPath = positionals[0];
    if (!targetPath || positionals.length !== 1) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'git worktree remove requires a single target path',
        { reason: 'invalid_path' }
      );
    }
    this.resolveScopedPath(handle, ws, targetPath, { allowRoot: false });
  }
}

export function registerWorkspaceFilesCapability(
  registry: PluginCapabilityRegistry,
  service: PluginWorkspaceService
): void {
  registry.register({
    name: WORKSPACE_FILES_CAPABILITY,
    methods: {
      [WORKSPACE_METHODS.open]: defineCapabilityMethod({
        paramsSchema: openSchema,
        handler: (params, ctx) => service.open(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.close]: defineCapabilityMethod({
        paramsSchema: closeSchema,
        handler: (params, ctx) => service.close(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.stat]: defineCapabilityMethod({
        paramsSchema: statSchema,
        handler: (params, ctx) => service.stat(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.listDir]: defineCapabilityMethod({
        paramsSchema: listDirSchema,
        handler: (params, ctx) => service.listDir(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.readFile]: defineCapabilityMethod({
        paramsSchema: readFileSchema,
        handler: (params, ctx) => service.readFile(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.writeFile]: defineCapabilityMethod({
        paramsSchema: writeFileSchema,
        handler: (params, ctx) => service.writeFile(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.mkdirp]: defineCapabilityMethod({
        paramsSchema: pathOpSchema,
        handler: (params, ctx) => service.mkdirp(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.rename]: defineCapabilityMethod({
        paramsSchema: renameSchema,
        handler: (params, ctx) => service.rename(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.remove]: defineCapabilityMethod({
        paramsSchema: pathOpSchema,
        handler: (params, ctx) => service.remove(ctx.pluginId, params),
      }),
    },
  });
}

export function registerWorkspaceExecCapability(
  registry: PluginCapabilityRegistry,
  service: PluginWorkspaceService
): void {
  registry.register({
    name: WORKSPACE_EXEC_CAPABILITY,
    methods: {
      [WORKSPACE_METHODS.exec]: defineCapabilityMethod({
        paramsSchema: execSchema,
        handler: (params, ctx) => service.exec(ctx.pluginId, params, ctx.signal),
      }),
      [WORKSPACE_METHODS.execCancel]: defineCapabilityMethod({
        paramsSchema: execCancelSchema,
        handler: (params, ctx) => service.execCancel(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.execReceipt]: defineCapabilityMethod({
        paramsSchema: execReceiptSchema,
        handler: (params, ctx) => service.execReceipt(ctx.pluginId, params),
      }),
      [WORKSPACE_METHODS.git]: defineCapabilityMethod({
        paramsSchema: gitSchema,
        handler: (params, ctx) => service.git(ctx.pluginId, params),
      }),
    },
  });
}
