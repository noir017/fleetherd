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

  it('supports wildcard * and ! exclusions (exclusions win regardless of order)', () => {
    expect(matchesCallerAgent('awsquick@uniagent', ['*'])).toBe(true);
    expect(matchesCallerAgent('cc', ['*', '!muse'])).toBe(true);
    expect(matchesCallerAgent('muse', ['*', '!muse'])).toBe(false);
    expect(matchesCallerAgent('muse@uniagent', ['*', '!muse'])).toBe(false);
    expect(matchesCallerAgent('muse@uniagent', ['!muse', '*'])).toBe(false);
    expect(matchesCallerAgent('muse@laptop', ['*', '!muse@laptop'])).toBe(false);
    expect(matchesCallerAgent('muse@uniagent', ['*', '!muse@laptop'])).toBe(true);
    // Exclusions alone never grant access.
    expect(matchesCallerAgent('gwt@uniagent', ['!muse'])).toBe(false);
  });

  it('is the union of the tools of every caller that lists it, and nothing for an agent none lists', () => {
    expect([...callerToolsFor('gwt@uniagent', mcp)].sort()).toEqual(['skills', 'tasks']);
    expect([...callerToolsFor('gwt-free@laptop', mcp)]).toEqual(['sessions']);
    // A caller without `agents` reaches no agent's own conversation, however many tools it has.
    expect([...callerToolsFor('muse@uniagent', mcp)]).toEqual([]);
    expect([...callerToolsFor('gwt', undefined)]).toEqual([]);

    const wild = {
      host: '127.0.0.1',
      port: 8790,
      callers: [{ name: 'proxy', tokenEnv: 'A', tools: ['skills' as const, 'tasks' as const], agents: ['*', '!muse'] }],
    };
    expect([...callerToolsFor('awsquick@uniagent', wild)].sort()).toEqual(['skills', 'tasks']);
    expect([...callerToolsFor('muse@uniagent', wild)]).toEqual([]);
  });
});
