import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENTS_EVENT_SOURCE,
  AGENTS_HEALTH_CAPABILITY,
  AGENTS_HEALTH_METHODS,
  AGENT_EVENT_TYPES,
  getAgentsHealth,
  type AgentHealthRpcCaller,
  type GetAgentsHealthResult,
} from '../src/index.js';

test('agents.health constants and getAgentsHealth wrapper', async () => {
  assert.equal(AGENTS_HEALTH_CAPABILITY, 'agents.health');
  assert.equal(AGENTS_EVENT_SOURCE, 'gateway.agents');
  assert.equal(AGENTS_HEALTH_METHODS.get, 'agents.health');
  assert.equal(AGENT_EVENT_TYPES.availabilityChanged, 'agent.availability_changed');
  assert.equal(AGENT_EVENT_TYPES.quotaChanged, 'agent.quota_changed');

  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const sample: GetAgentsHealthResult = {
    agents: [
      {
        agentId: 'worker-a',
        hostStatus: 'online',
        hostOnline: true,
        availability: 'available',
        available: true,
        coolingDown: false,
        quotaStatus: 'known',
        quota: [{ id: 'claude-5h', remaining: 0.8, resetsAt: 1_700_000_000_000 }],
      },
      {
        agentId: 'worker-b',
        hostStatus: 'unknown',
        availability: 'unknown',
        coolingDown: false,
        quotaStatus: 'unknown',
      },
    ],
  };

  const caller: AgentHealthRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      return sample as TResult;
    },
  };

  const all = await getAgentsHealth(caller);
  assert.equal(all.agents.length, 2);
  assert.equal(all.agents[0]?.quotaStatus, 'known');
  assert.equal(all.agents[1]?.quotaStatus, 'unknown');
  assert.equal(all.agents[1]?.quota, undefined);

  await getAgentsHealth(caller, { agentIds: ['worker-a'] });

  assert.deepEqual(calls, [
    { method: 'agents.health', params: {} },
    { method: 'agents.health', params: { agentIds: ['worker-a'] } },
  ]);
});
