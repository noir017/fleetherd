import { describe, expect, it } from 'vitest';
import { callerToolsFor, matchesCallerAgent } from './mcp-callers.js';

describe('which external MCP tools an agent is wired to', () => {
  const mcp = {
    host: '127.0.0.1',
    port: 8790,
    callers: [
      { name: 'proxy', tokenEnv: 'A', tools: ['skills' as const, 'tasks' as const], agents: ['gwt'] },
      { name: 'other', tokenEnv: 'B', tools: ['sessions' as const], agents: ['gwt-free@laptop'] },
      { name: 'open', tokenEnv: 'C', tools: ['skills' as const] },
    ],
  };

  it('matches an id exactly, or a pod agent by its base name', () => {
    expect(matchesCallerAgent('gwt', ['gwt'])).toBe(true);
    expect(matchesCallerAgent('gwt@uniagent', ['gwt'])).toBe(true);
    expect(matchesCallerAgent('gwt-free@laptop', ['gwt'])).toBe(false);
    expect(matchesCallerAgent('gw', ['gwt'])).toBe(false);
  });

  it('is the union of the tools of every caller that lists it, and nothing for an agent none lists', () => {
    expect([...callerToolsFor('gwt@uniagent', mcp)].sort()).toEqual(['skills', 'tasks']);
    expect([...callerToolsFor('gwt-free@laptop', mcp)]).toEqual(['sessions']);
    // A caller without `agents` reaches no agent's own conversation, however many tools it has.
    expect([...callerToolsFor('muse@uniagent', mcp)]).toEqual([]);
    expect([...callerToolsFor('gwt', undefined)]).toEqual([]);
  });
});
