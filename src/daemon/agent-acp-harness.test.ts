import { describe, expect, it } from 'vitest';
import type { AgentDef } from '../config/schema.js';
import { clientCapabilitiesFor } from './agent-acp-harness.js';

describe('clientCapabilitiesFor: what initialize tells the harness', () => {
  const def = (harness: AgentDef['harness']): AgentDef => ({ id: harness, harness, args: [] }) as unknown as AgentDef;

  it('asks claude-agent-acp for its background task lifecycle (AIR asyncTasks), beside failures and subagents', () => {
    const air = (clientCapabilitiesFor(def('claude'))._meta as { jetbrains: { air: { version: number; capabilities: string[] } } }).jetbrains.air;
    expect(air.version).toBe(1);
    expect(air.capabilities).toEqual(['sessionFailure', 'nativeSubagentSessions', 'asyncTasks']);
  });

  it('tells no other harness of AIR', () => {
    expect(clientCapabilitiesFor(def('opencode'))._meta).toBeUndefined();
  });
});
