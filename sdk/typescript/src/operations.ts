import type { RequestOptions } from './plugin.js';

export const OPERATIONS_QUERY_CAPABILITY = 'operations.query' as const;

export const OPERATIONS_METHODS = {
  get: 'operations.get',
} as const;

export type OperationStatus = 'running' | 'succeeded' | 'failed' | 'unknown' | 'not_found';

export interface OperationError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface OperationQueryResult {
  readonly operationId: string;
  readonly status: OperationStatus;
  readonly method?: string;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly result?: unknown;
  readonly error?: OperationError;
}

export interface OperationsRpcCaller {
  request<T = unknown>(method: string, params?: unknown, options?: RequestOptions): Promise<T>;
}

export function getOperation(
  caller: OperationsRpcCaller,
  operationId: string,
  options?: RequestOptions
): Promise<OperationQueryResult> {
  return caller.request<OperationQueryResult>(OPERATIONS_METHODS.get, { operationId }, options);
}
