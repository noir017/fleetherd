import type { RequestOptions } from './plugin.js';

export const TRIGGERS_MANAGE_CAPABILITY = 'triggers.manage' as const;
export const TRIGGERS_EVENT_SOURCE = 'gateway.triggers' as const;

export const TRIGGERS_METHODS = {
  upsert: 'triggers.upsert',
  get: 'triggers.get',
  list: 'triggers.list',
  pause: 'triggers.pause',
  resume: 'triggers.resume',
  delete: 'triggers.delete',
} as const;

export const TRIGGER_EVENT_TYPES = {
  fired: 'trigger.fired',
  scheduleFailed: 'schedule.failed',
} as const;

export type TriggerState = 'active' | 'paused' | 'done';
export type TriggerLastStatus = 'fired' | 'missed' | 'skipped_unavailable';

export interface TriggerSummary {
  readonly triggerId: string;
  readonly pluginId: string;
  readonly key: string;
  readonly cron?: string;
  readonly at?: string;
  readonly tz: string;
  readonly state: TriggerState;
  readonly graceMs: number;
  readonly payload?: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly nextPlannedAt?: string;
  readonly lastPlannedAt?: string;
  readonly lastFiredAt?: string;
  readonly lastStatus?: TriggerLastStatus;
  readonly lastError?: string;
  readonly fireCount: number;
}

export interface TriggerFiredEventData {
  readonly triggerId: string;
  readonly key: string;
  readonly pluginId: string;
  readonly plannedAt: string;
  readonly firedAt: string;
  readonly lateMs: number;
  readonly oneShot: boolean;
  readonly payload?: Record<string, unknown>;
}

export interface ScheduleFailedEventData {
  readonly taskId: string;
  readonly taskName: string;
  readonly kind: string;
  readonly error: string;
  readonly plannedAt: string;
  readonly failedAt: string;
  readonly topicId?: string;
  readonly platform?: string;
  readonly channel?: string;
  readonly thread?: string;
}

export interface UpsertTriggerParams {
  readonly operationId: string;
  readonly key: string;
  readonly cron?: string;
  readonly at?: string;
  readonly tz?: string;
  readonly graceMs?: number;
  readonly payload?: Record<string, unknown>;
}

export interface UpsertTriggerResult {
  readonly trigger: TriggerSummary;
  readonly created: boolean;
}

export interface TriggerSelectorParams {
  readonly triggerId?: string;
  readonly key?: string;
}

export interface MutateTriggerParams extends TriggerSelectorParams {
  readonly operationId: string;
}

export interface GetTriggerResult {
  readonly trigger: TriggerSummary;
}

export interface ListTriggersParams {
  readonly state?: TriggerState;
}

export interface ListTriggersResult {
  readonly triggers: readonly TriggerSummary[];
}

export interface DeleteTriggerResult {
  readonly deleted: boolean;
}

export interface TriggerRpcCaller {
  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<TResult>;
}

export function upsertTrigger(
  caller: TriggerRpcCaller,
  params: UpsertTriggerParams,
  options?: RequestOptions
): Promise<UpsertTriggerResult> {
  return caller.request<UpsertTriggerResult>(
    TRIGGERS_METHODS.upsert,
    params as unknown as Record<string, unknown>,
    options
  );
}

export function getTrigger(
  caller: TriggerRpcCaller,
  params: TriggerSelectorParams,
  options?: RequestOptions
): Promise<GetTriggerResult> {
  return caller.request<GetTriggerResult>(
    TRIGGERS_METHODS.get,
    params as unknown as Record<string, unknown>,
    options
  );
}

export function listTriggers(
  caller: TriggerRpcCaller,
  params: ListTriggersParams = {},
  options?: RequestOptions
): Promise<ListTriggersResult> {
  return caller.request<ListTriggersResult>(
    TRIGGERS_METHODS.list,
    params as unknown as Record<string, unknown>,
    options
  );
}

export function pauseTrigger(
  caller: TriggerRpcCaller,
  params: MutateTriggerParams,
  options?: RequestOptions
): Promise<GetTriggerResult> {
  return caller.request<GetTriggerResult>(
    TRIGGERS_METHODS.pause,
    params as unknown as Record<string, unknown>,
    options
  );
}

export function resumeTrigger(
  caller: TriggerRpcCaller,
  params: MutateTriggerParams,
  options?: RequestOptions
): Promise<GetTriggerResult> {
  return caller.request<GetTriggerResult>(
    TRIGGERS_METHODS.resume,
    params as unknown as Record<string, unknown>,
    options
  );
}

export function deleteTrigger(
  caller: TriggerRpcCaller,
  params: MutateTriggerParams,
  options?: RequestOptions
): Promise<DeleteTriggerResult> {
  return caller.request<DeleteTriggerResult>(
    TRIGGERS_METHODS.delete,
    params as unknown as Record<string, unknown>,
    options
  );
}
