import type { UserConfig } from './schema.js';

/** The `mcp:` block as config holds it. */
type McpSettings = UserConfig['mcp'];

/** Whether `agentId` matches one positive pattern: `*`, exact id, or `<name>@<host>` for a base `name`. */
export function matchesCallerAgentEntry(agentId: string, pattern: string): boolean {
  return pattern === '*' || agentId === pattern || agentId.startsWith(`${pattern}@`);
}

/**
 * Whether `agentId` is allowed by a caller's `agents` list: `*` matches every agent, a bare `<name>`
 * matches `<name>` and `<name>@<host>`, and `!<pattern>` excludes any match (exclusions win regardless
 * of order; a list of exclusions alone matches nothing).
 */
export function matchesCallerAgent(agentId: string, names: readonly string[]): boolean {
  let matched = false;
  for (const raw of names) {
    if (raw.startsWith('!')) {
      if (matchesCallerAgentEntry(agentId, raw.slice(1))) return false;
    } else if (matchesCallerAgentEntry(agentId, raw)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * The external MCP tools an agent's own conversation is wired to: the union of `tools` over every
 * `mcp.callers[]` whose `agents` names it. `agents` is the one place config says that a web agent
 * reaches this gateway through that caller, so it is also what decides whether the agent is told
 * about those tools at all (daemon/connect-agent.ts connectMeta) — an agent no caller lists has none
 * of them, whatever the caller itself may call.
 */
export function callerToolsFor(agentId: string, mcp: McpSettings): ReadonlySet<string> {
  const tools = new Set<string>();
  for (const c of mcp?.callers ?? []) {
    if (c.agents?.length && matchesCallerAgent(agentId, c.agents)) for (const t of c.tools) tools.add(t);
  }
  return tools;
}
