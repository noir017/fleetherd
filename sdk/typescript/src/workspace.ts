import type { Plugin, RequestOptions } from './plugin.js';

export const WORKSPACE_FILES_CAPABILITY = 'workspace.files' as const;
export const WORKSPACE_EXEC_CAPABILITY = 'workspace.exec' as const;

export const WORKSPACE_METHODS = Object.freeze({
  open: 'workspace.open',
  close: 'workspace.close',
  stat: 'workspace.stat',
  listDir: 'workspace.list-dir',
  readFile: 'workspace.read-file',
  writeFile: 'workspace.write-file',
  mkdirp: 'workspace.mkdirp',
  rename: 'workspace.rename',
  remove: 'workspace.remove',
  removeTree: 'workspace.remove-tree',
  linkFile: 'workspace.link-file',
  exec: 'workspace.exec',
  execCancel: 'workspace.exec.cancel',
  execReceipt: 'workspace.exec.receipt',
  git: 'workspace.git',
} as const);

export type WorkspaceExecKind = 'prepare' | 'check' | 'post' | 'deploy';

export type WorkspaceExecStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'spawn_error';

export interface WorkspaceOpenParams {
  readonly host: string;
  readonly root: string;
  readonly grantId?: string;
}

export interface WorkspaceOpenResult {
  readonly workspaceRef: string;
  readonly host: string;
  readonly root: string;
}

export interface WorkspaceCloseParams {
  readonly workspaceRef: string;
  readonly host?: string;
}

export interface WorkspaceCloseResult {
  readonly closed: boolean;
}

export interface WorkspaceStatParams {
  readonly workspaceRef: string;
  readonly host?: string;
  readonly path: string;
  readonly includeSha256?: boolean;
}

export interface WorkspaceStatResult {
  readonly exists: boolean;
  readonly dir?: boolean;
  readonly size?: number;
  readonly mtimeMs?: number;
  readonly mode?: number;
  readonly sha256?: string;
  /** Set when the path goes through a link: where that leads, from the root of the workspace. */
  readonly leadsTo?: string;
}

export interface WorkspaceListDirParams {
  readonly workspaceRef: string;
  readonly host?: string;
  readonly path?: string;
}

export interface WorkspaceDirEntry {
  readonly name: string;
  /** Also true for a link to a directory. */
  readonly dir: boolean;
  readonly link?: boolean;
}

export interface WorkspaceListDirResult {
  readonly entries: readonly WorkspaceDirEntry[];
}

export interface WorkspaceReadFileParams {
  readonly workspaceRef: string;
  readonly host?: string;
  readonly path: string;
  readonly offset?: number;
  readonly maxBytes?: number;
  readonly encoding?: 'utf8' | 'base64';
}

export interface WorkspaceReadFileResult {
  readonly content: string;
  readonly encoding: 'utf8' | 'base64';
  readonly size: number;
  readonly offset?: number;
  readonly totalSize?: number;
  readonly eof?: boolean;
  readonly mtimeMs: number;
  readonly sha256: string;
}

export interface WorkspaceWriteExpect {
  readonly mtimeMs?: number;
  readonly size?: number;
  readonly sha256?: string;
  readonly missing?: boolean;
  readonly force?: boolean;
}

export interface WorkspaceWriteFileParams {
  readonly workspaceRef: string;
  readonly host?: string;
  readonly path: string;
  readonly content: string;
  readonly encoding?: 'utf8' | 'base64';
  readonly expect: WorkspaceWriteExpect;
  /** Refuse when there is a link on the way. */
  readonly noLinks?: boolean;
}

export interface WorkspaceWriteFileResult {
  readonly mtimeMs: number;
  readonly size: number;
  readonly sha256: string;
}

export interface WorkspacePathParams {
  readonly workspaceRef: string;
  readonly host?: string;
  readonly path: string;
}

export interface WorkspaceMkdirpParams extends WorkspacePathParams {
  /** Refuse when there is a link on the way. */
  readonly noLinks?: boolean;
  /**
   * Makes the directory, when it is not there yet, one that `removeTree` deletes whatever comes to be in it, git
   * repositories included. Implies `noLinks`.
   */
  readonly own?: boolean;
}

export interface WorkspaceMkdirpResult {
  readonly created: boolean;
}

export interface WorkspaceRenameParams {
  readonly workspaceRef: string;
  readonly host?: string;
  readonly from: string;
  readonly to: string;
}

export interface WorkspaceLinkFileParams {
  readonly workspaceRef: string;
  readonly host?: string;
  readonly from: string;
  readonly to: string;
}

export interface WorkspaceLinkFileResult {
  readonly linked: boolean;
}

export interface WorkspaceRenameResult {
  readonly renamed: boolean;
}

export interface WorkspaceRemoveResult {
  readonly removed: boolean;
  readonly notEmpty?: boolean;
}

export interface WorkspaceRemoveTreeResult {
  readonly removed: boolean;
  readonly files: number;
  readonly dirs: number;
  /** Some of what could not be deleted. */
  readonly left?: string;
}

export interface WorkspaceExecParams {
  readonly workspaceRef: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly kind: WorkspaceExecKind;
  readonly command: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly execId?: string;
  readonly grantId?: string;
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

export interface WorkspaceExecCancelParams {
  readonly execId: string;
  readonly reason?: string;
}

export interface WorkspaceExecCancelResult {
  readonly execId: string;
  readonly status: WorkspaceExecStatus;
  readonly cancelled: boolean;
}

export interface WorkspaceExecReceiptParams {
  readonly execId: string;
}

export interface WorkspaceGitParams {
  readonly workspaceRef: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
  readonly grantId?: string;
}

export interface WorkspaceGitResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly spawnError?: string;
}

export class WorkspaceClient {
  constructor(private readonly plugin: Plugin) {}

  private call<TResult>(
    method: string,
    params: object,
    opts?: RequestOptions
  ): Promise<TResult> {
    return this.plugin.request(
      method,
      { ...params } as Record<string, unknown>,
      opts
    ) as Promise<TResult>;
  }

  open(params: WorkspaceOpenParams, opts?: RequestOptions): Promise<WorkspaceOpenResult> {
    return this.call<WorkspaceOpenResult>(WORKSPACE_METHODS.open, params, opts);
  }

  close(params: WorkspaceCloseParams, opts?: RequestOptions): Promise<WorkspaceCloseResult> {
    return this.call<WorkspaceCloseResult>(WORKSPACE_METHODS.close, params, opts);
  }

  stat(params: WorkspaceStatParams, opts?: RequestOptions): Promise<WorkspaceStatResult> {
    return this.call<WorkspaceStatResult>(WORKSPACE_METHODS.stat, params, opts);
  }

  listDir(params: WorkspaceListDirParams, opts?: RequestOptions): Promise<WorkspaceListDirResult> {
    return this.call<WorkspaceListDirResult>(WORKSPACE_METHODS.listDir, params, opts);
  }

  readFile(params: WorkspaceReadFileParams, opts?: RequestOptions): Promise<WorkspaceReadFileResult> {
    return this.call<WorkspaceReadFileResult>(WORKSPACE_METHODS.readFile, params, opts);
  }

  writeFile(params: WorkspaceWriteFileParams, opts?: RequestOptions): Promise<WorkspaceWriteFileResult> {
    return this.call<WorkspaceWriteFileResult>(WORKSPACE_METHODS.writeFile, params, opts);
  }

  mkdirp(params: WorkspaceMkdirpParams, opts?: RequestOptions): Promise<WorkspaceMkdirpResult> {
    return this.call<WorkspaceMkdirpResult>(WORKSPACE_METHODS.mkdirp, params, opts);
  }

  rename(params: WorkspaceRenameParams, opts?: RequestOptions): Promise<WorkspaceRenameResult> {
    return this.call<WorkspaceRenameResult>(WORKSPACE_METHODS.rename, params, opts);
  }

  remove(params: WorkspacePathParams, opts?: RequestOptions): Promise<WorkspaceRemoveResult> {
    return this.call<WorkspaceRemoveResult>(WORKSPACE_METHODS.remove, params, opts);
  }

  /**
   * Deletes a file, or a directory with all that is in it. No link is followed: one in there, or in its place, is
   * deleted as the link it is. A directory with a git repository in it has to have been made with `own`.
   */
  removeTree(params: WorkspacePathParams, opts?: RequestOptions): Promise<WorkspaceRemoveTreeResult> {
    return this.call<WorkspaceRemoveTreeResult>(WORKSPACE_METHODS.removeTree, params, opts);
  }

  /**
   * Gives a file of any size a second place in the workspace: as another name for it where the file system has that,
   * else as a copy. No link is followed on either way, and a file already at `to` is replaced.
   */
  linkFile(params: WorkspaceLinkFileParams, opts?: RequestOptions): Promise<WorkspaceLinkFileResult> {
    return this.call<WorkspaceLinkFileResult>(WORKSPACE_METHODS.linkFile, params, opts);
  }

  exec(params: WorkspaceExecParams, opts?: RequestOptions): Promise<WorkspaceExecReceipt> {
    return this.call<WorkspaceExecReceipt>(WORKSPACE_METHODS.exec, params, opts);
  }

  execCancel(
    params: WorkspaceExecCancelParams,
    opts?: RequestOptions
  ): Promise<WorkspaceExecCancelResult> {
    return this.call<WorkspaceExecCancelResult>(WORKSPACE_METHODS.execCancel, params, opts);
  }

  execReceipt(
    params: WorkspaceExecReceiptParams,
    opts?: RequestOptions
  ): Promise<WorkspaceExecReceipt> {
    return this.call<WorkspaceExecReceipt>(WORKSPACE_METHODS.execReceipt, params, opts);
  }

  git(params: WorkspaceGitParams, opts?: RequestOptions): Promise<WorkspaceGitResult> {
    return this.call<WorkspaceGitResult>(WORKSPACE_METHODS.git, params, opts);
  }
}

export function createWorkspaceClient(plugin: Plugin): WorkspaceClient {
  return new WorkspaceClient(plugin);
}
