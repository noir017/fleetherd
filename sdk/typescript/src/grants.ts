import type { RequestOptions } from './plugin.js';

export const GRANTS_SCOPE_CAPABILITY = 'grants.scope' as const;
export const GRANTS_EVENT_SOURCE = 'gateway.grants' as const;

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

export interface ScopeGrantCommands {
  readonly prepare?: readonly string[];
  readonly check?: readonly string[];
  readonly post?: readonly string[];
}

export interface ScopeGrantGit {
  readonly targetBranches?: readonly string[];
  readonly branchPrefixes?: readonly string[];
  readonly allowCheckoutFastForward?: boolean;
  readonly allowPush?: boolean;
  readonly pushRemotes?: readonly string[];
}

export interface ScopeGrant {
  readonly grantId: string;
  readonly pluginId: string;
  readonly scopeId?: string;
  readonly host: string;
  readonly roots: readonly string[];
  readonly agents: readonly string[];
  readonly purposes: readonly string[];
  readonly git?: ScopeGrantGit;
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

export interface RequestScopeGrantParams {
  readonly operationId: string;
  readonly scopeId: string;
  readonly title?: string;
  readonly summary?: string;
  readonly host?: string;
  readonly roots?: readonly string[];
  readonly agents?: readonly string[];
  readonly purposes?: readonly string[];
  readonly commands?: ScopeGrantCommands;
  readonly git?: ScopeGrantGit;
  readonly parentTopicId?: string;
  readonly platform?: string;
  readonly channel?: string;
  readonly approvalToken?: string;
}

export interface RequestScopeGrantResult {
  readonly grant: ScopeGrant;
}

export interface GetScopeGrantParams {
  readonly grantId?: string;
  readonly scopeId?: string;
}

export interface GetScopeGrantResult {
  readonly grant: ScopeGrant;
}

export interface ListScopeGrantsParams {
  readonly scopeId?: string;
  readonly includeRevoked?: boolean;
}

export interface ListScopeGrantsResult {
  readonly grants: readonly ScopeGrant[];
}

export interface RevokeScopeGrantParams {
  readonly operationId: string;
  readonly grantId: string;
}

export interface RevokeScopeGrantResult {
  readonly grantId: string;
  readonly revoked: boolean;
}

export interface GrantRpcCaller {
  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<TResult>;
}

export function requestScopeGrant(
  caller: GrantRpcCaller,
  params: RequestScopeGrantParams,
  options?: RequestOptions
): Promise<RequestScopeGrantResult> {
  return caller.request<RequestScopeGrantResult>(GRANTS_METHODS.request, { ...params }, options);
}

export function getScopeGrant(
  caller: GrantRpcCaller,
  params: GetScopeGrantParams,
  options?: RequestOptions
): Promise<GetScopeGrantResult> {
  return caller.request<GetScopeGrantResult>(GRANTS_METHODS.get, { ...params }, options);
}

export function listScopeGrants(
  caller: GrantRpcCaller,
  params: ListScopeGrantsParams = {},
  options?: RequestOptions
): Promise<ListScopeGrantsResult> {
  return caller.request<ListScopeGrantsResult>(GRANTS_METHODS.list, { ...params }, options);
}

export function revokeScopeGrant(
  caller: GrantRpcCaller,
  params: RevokeScopeGrantParams,
  options?: RequestOptions
): Promise<RevokeScopeGrantResult> {
  return caller.request<RevokeScopeGrantResult>(GRANTS_METHODS.revoke, { ...params }, options);
}
