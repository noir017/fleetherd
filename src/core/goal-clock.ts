import type { AgentGoal, StatusGoal } from '../types.js';

/**
 * The time spent on a goal, which the harness does not report (claude-agent-acp's GoalSnapshot has
 * no `timeUsedSeconds`), so the gateway keeps it: it accrues only while the goal is active and a
 * turn runs — Orca's rule (agentSessionThreadGoalElapsedSeconds). Pure; the clock is passed in.
 */
export interface GoalClock {
  goal: AgentGoal;
  /** Milliseconds banked from turns that have ended (or from before `since` in the running one). */
  usedMs: number;
  /** When the running turn took the goal up, while it is active; undefined otherwise. */
  since?: number;
}

/**
 * Apply a goal update. The same goal reported again — the adapter announces a `/goal` as the prompt
 * goes out, then once more when Claude Code confirms it — keeps its clock; a different one starts
 * from zero; `null` clears it.
 */
export function updateGoalClock(
  prev: GoalClock | undefined,
  goal: AgentGoal | null,
  now: number,
  turnRunning: boolean
): GoalClock | undefined {
  if (goal === null) return undefined;
  const usedMs = prev && sameGoal(prev.goal, goal) ? banked(prev, now) : 0;
  return { goal, usedMs, ...(turnRunning && goal.status === 'active' ? { since: now } : {}) };
}

/** A turn started or ended: start the clock on an active goal, or bank what the turn spent on it. */
export function turnGoalClock(clock: GoalClock, running: boolean, now: number): GoalClock {
  if (running) {
    if (clock.since !== undefined || clock.goal.status !== 'active') return clock;
    return { ...clock, since: now };
  }
  return clock.since === undefined ? clock : { goal: clock.goal, usedMs: banked(clock, now) };
}

/** The goal as the status strip carries it. */
export function statusGoal(clock: GoalClock): StatusGoal {
  const { objective, status, iterations, lastReason } = clock.goal;
  return {
    objective,
    status,
    ...(iterations !== undefined ? { iterations } : {}),
    ...(lastReason ? { lastReason } : {}),
    usedSeconds: Math.floor(clock.usedMs / 1000),
    ...(clock.since !== undefined ? { since: clock.since - (clock.usedMs % 1000) } : {}),
  };
}

function banked(clock: GoalClock, now: number): number {
  return clock.usedMs + (clock.since !== undefined ? Math.max(0, now - clock.since) : 0);
}

function sameGoal(a: AgentGoal, b: AgentGoal): boolean {
  if (a.objective !== b.objective) return false;
  return a.createdAt === undefined || b.createdAt === undefined || a.createdAt === b.createdAt;
}
