/**
 * `_meta.jetbrains.air`: where claude-agent-acp puts what it tells a client that declared AIR
 * (harness/claude.ts capabilityMeta). Its own extension, not ACP. 0.82.0 (#1153) moved the goal, the
 * compaction sizes and the subagent mark here from where 0.81 has them, and a host runs whichever
 * version it has installed.
 */
export function airMeta(meta: unknown): Record<string, unknown> | undefined {
  return asRecord(asRecord(asRecord(meta)?.jetbrains)?.air);
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}
