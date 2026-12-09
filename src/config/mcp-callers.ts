import type { UserConfig } from './schema.js';

/** The `mcp:` block as config holds it. */
type McpSettings = UserConfig['mcp'];

/** Whether `agentId` is one of `names`: exactly, or a pod's `<name>@<host>` for a base `name`. */
export function matchesCallerAgent(agentId: string, names: readonly string[]): boolean {
  return names.some((name) => agentId === name || agentId.startsWith(`${name}@`));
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
