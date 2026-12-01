import { describe, expect, it } from 'vitest';
import { statusGoal, turnGoalClock, updateGoalClock } from './goal-clock.js';

const G = { objective: 'ship it', status: 'active' as const };

describe('goal clock', () => {
  it('starts at zero, and only runs while the goal is active and a turn runs', () => {
    expect(updateGoalClock(undefined, G, 1_000, false)).toEqual({ goal: G, usedMs: 0 });
    expect(updateGoalClock(undefined, G, 1_000, true)).toEqual({ goal: G, usedMs: 0, since: 1_000 });
    expect(updateGoalClock(undefined, { ...G, status: 'blocked' }, 1_000, true)).toEqual({ goal: { ...G, status: 'blocked' }, usedMs: 0 });
  });

  it('banks a turn when it ends, and picks up where it was at the next', () => {
    let c = updateGoalClock(undefined, G, 0, false)!;
    c = turnGoalClock(c, true, 10_000);
    c = turnGoalClock(c, false, 25_000);
    expect(c).toEqual({ goal: G, usedMs: 15_000 });
    c = turnGoalClock(c, true, 99_000);
    expect(statusGoal(c)).toEqual({ ...G, usedSeconds: 15, since: 99_000 });
  });

  it('treats the same words with a different stamp as a new goal', () => {
    const a = updateGoalClock(undefined, { ...G, createdAt: 1 }, 0, true)!;
    expect(updateGoalClock(a, { ...G, createdAt: 1 }, 4_000, true)?.usedMs).toBe(4_000);
    expect(updateGoalClock(a, { ...G, createdAt: 2 }, 4_000, true)?.usedMs).toBe(0);
    expect(updateGoalClock(a, null, 4_000, true)).toBeUndefined();
  });

  it('leaves out what the harness did not say', () => {
    expect(statusGoal({ goal: { ...G, iterations: 2, lastReason: 'tests still red', createdAt: 9 }, usedMs: 1_999 })).toEqual({
      ...G,
      iterations: 2,
      lastReason: 'tests still red',
      usedSeconds: 1,
    });
  });
});
