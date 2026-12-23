import type { AgentGoal, GoalStatus } from '../types.js';
import { airMeta } from './air-meta.js';

const STATUSES: ReadonlySet<string> = new Set<GoalStatus>(['active', 'paused', 'blocked', 'limited', 'complete']);

/**
 * The goal a `session_info_update` reports, read off its `_meta.goal` (claude-agent-acp 0.81) or
 * `_meta.jetbrains.air.goal` (0.82.0 on, #1153): an AgentGoal, `null` when the goal was cleared, or
 * undefined when the update says nothing about one (or something unreadable).
 *
 * ⚠️ HYRUM'S LAW: claude-agent-acp's goal extension, not ACP. In 0.81.0 (dist/goal-extension.js,
 * acp-agent.js publishGoal) it sends `{sessionUpdate: "session_info_update", _meta: {goal}}` with a
 * GoalSnapshot — `{objective, status, iterations?, lastReason?, createdAt?, …}` — when a prompt
 * opens with `/goal …` and again when Claude Code reports the goal (`active_goal`), and `goal: null`
 * when it is cleared. claude-goal.test.ts runs the adapter's own snapshot builders through this, so
 * a renamed field fails there; at runtime a change degrades to no banner, never a wrong one.
 */
export function readGoal(meta: unknown): AgentGoal | null | undefined {
  const from = isRecord(meta) && 'goal' in meta ? meta : airMeta(meta);
  if (!from || !('goal' in from)) return undefined;
  const goal = from.goal;
  if (goal === null) return null;
  if (!isRecord(goal)) return undefined;
  const objective = typeof goal.objective === 'string' ? goal.objective.trim() : '';
  const status = typeof goal.status === 'string' && STATUSES.has(goal.status) ? (goal.status as GoalStatus) : undefined;
  if (!objective || !status) {
    console.debug('[acp] ignoring a goal update with no objective or an unknown status:', JSON.stringify(goal).slice(0, 200));
    return undefined;
  }
  const iterations = finite(goal.iterations);
  const lastReason = typeof goal.lastReason === 'string' ? goal.lastReason.trim() : '';
  const createdAt = finite(goal.createdAt);
  return {
    objective,
    status,
    ...(iterations !== undefined ? { iterations } : {}),
    ...(lastReason ? { lastReason } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function finite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
