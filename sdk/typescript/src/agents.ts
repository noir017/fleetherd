import type { RequestOptions } from './plugin.js';

export const AGENTS_HEALTH_CAPABILITY = 'agents.health' as const;
export const AGENTS_EVENT_SOURCE = 'gateway.agents' as const;

export const AGENTS_HEALTH_METHODS = {
  get: 'agents.health',
} as const;

export const AGENT_EVENT_TYPES = {
  availabilityChanged: 'agent.availability_changed',
  quotaChanged: 'agent.quota_changed',
} as const;

export type AgentHostStatus = 'local' | 'online' | 'offline' | 'unknown';
export type AgentAvailabilityStatus = 'available' | 'unavailable' | 'unknown';
export type AgentQuotaStatus = 'known' | 'unknown';
export type AgentUnavailableReason = 'host_offline' | 'cooldown' | 'quota_exhausted';

export interface AgentQuotaPool {
  readonly id: string;
  readonly remaining: number;
  readonly resetsAt?: number;
  readonly readAt?: number;
}

export interface AgentHealthRecord {
  readonly agentId: string;
  readonly host?: string;
  readonly hostStatus: AgentHostStatus;
  readonly hostOnline?: boolean;
  readonly availability: AgentAvailabilityStatus;
  readonly available?: boolean;
  readonly unavailableReasons?: readonly AgentUnavailableReason[];
  readonly coolingDown: boolean;
  readonly cooldownUntil?: number;
  readonly quotaStatus: AgentQuotaStatus;
  readonly quota?: readonly AgentQuotaPool[];
}

export interface GetAgentsHealthParams {
  readonly agentIds?: readonly string[];
}

export interface GetAgentsHealthResult {
  readonly agents: readonly AgentHealthRecord[];
}

export interface AgentAvailabilityChangedEventData {
  readonly agentId: string;
  readonly previousAvailability: AgentAvailabilityStatus;
  readonly agent: AgentHealthRecord;
}

export interface AgentQuotaChangedEventData {
  readonly agentId: string;
  readonly agent: AgentHealthRecord;
}

export interface AgentHealthRpcCaller {
  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<TResult>;
}

export async function getAgentsHealth(
  caller: AgentHealthRpcCaller,
  params: GetAgentsHealthParams = {},
  options?: RequestOptions
): Promise<GetAgentsHealthResult> {
  const wireParams: Record<string, unknown> = {};
  if (params.agentIds !== undefined) {
    wireParams.agentIds = [...params.agentIds];
  }
  return caller.request<GetAgentsHealthResult>(AGENTS_HEALTH_METHODS.get, wireParams, options);
}
