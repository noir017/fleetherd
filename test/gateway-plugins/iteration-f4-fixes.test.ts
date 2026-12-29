/**
 * F4 Bugfix Regression Integration Tests.
 *
 * Real fleetherd Daemon + compiled `plugins/iteration/bin/iteration` + scripted ACP agent.
 * Covers all 5 F4 fixes:
 * 1. Auto-completion on all 4 run profiles (checklist, goal, daemon, explore) + single human notification on natural stop.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

interface CompletionSummaryView {
  readonly iterationId: string;
  readonly stopReason: string;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly waitingHumanCount: number;
  readonly summaryText: string;
}

interface StatusSnapshotView {
  readonly iterationId: string;
  readonly iterationStatus: string;
  readonly runtimeState: string;
  readonly activeSummary?: CompletionSummaryView;
}

const activeHarnesses = new Set<IterationTestHarness>();

beforeAll(() => {
  assertBuiltIterationPlugin();
});

afterEach(async () => {
  for (const h of [...activeHarnesses]) {
    activeHarnesses.delete(h);
    await h.stop();
  }
});

async function bootHarness(
  opts?: Parameters<typeof startIterationHarness>[0]
): Promise<IterationTestHarness> {
  const h = await startIterationHarness(opts);
  activeHarnesses.add(h);
  return h;
}

function seedRolesAndVerifyNone(
  dbPath: string,
  iterationId: string,
  roles: readonly { role: string; ordinal: number; agentId: string }[]
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`UPDATE iterations SET verification_mode = 'none' WHERE id = ?`).run(iterationId);
    const ins = db.prepare(
      `INSERT INTO iteration_roles (iteration_id, role, ordinal, agent_id, model, thinking)
       VALUES (?, ?, ?, ?, '', '')`
    );
    for (const r of roles) {
      ins.run(iterationId, r.role, r.ordinal, r.agentId);
    }
  } finally {
    db.close();
  }
}

async function approvePlan(h: IterationTestHarness, iterationId: string): Promise<void> {
  const proposed = await h.callIteration<{ version: { versionNo: number }; requiresHuman: boolean }>(
    'iteration.plan.propose',
    {
      iterationId,
      createdBy: 'owner-1',
      eventId: `evt-propose-${iterationId}-${Date.now()}`,
    }
  );
  if (proposed.requiresHuman) {
    await h.callIteration('iteration.plan.approve', {
      iterationId,
      versionNo: proposed.version.versionNo,
      humanActor: 'owner-1',
      eventId: `evt-approve-${iterationId}-${Date.now()}`,
    });
  }
}

describe('F4 integration fixes', () => {
  it('F4-1: checklist auto-completes and notifies once; daemon/explore stay running; goal stops only when goal achieved', async () => {
    const h = await bootHarness({ agents: ['worker-a', 'manager-a'] });
    h.setScenario({
      rules: [
        {
          id: 't1',
          promptIncludes: 'Task: T1',
          action: { type: 'submit_result', status: 'succeeded', summary: 'T1 done' },
        },
        {
          id: 't2',
          promptIncludes: 'Task: T2',
          action: { type: 'submit_result', status: 'succeeded', summary: 'T2 done' },
        },
        {
          id: 'd1',
          promptIncludes: 'Task: D1',
          action: { type: 'submit_result', status: 'succeeded', summary: 'D1 done' },
        },
        {
          id: 'g1',
          promptIncludes: 'Task: G1',
          action: { type: 'submit_result', status: 'succeeded', summary: 'G1 done' },
        },
        {
          id: 'e1',
          promptIncludes: 'Task: E1',
          action: { type: 'submit_result', status: 'succeeded', summary: 'E1 done' },
        },
        {
          id: 'goal-not-yet',
          promptIncludes: 'iteration_assess_goal',
          once: true,
          action: {
            type: 'submit_result',
            summary: 'not achieved yet',
            toolName: 'iteration_assess_goal',
            toolArgs: {
              achieved: false,
              summary: 'Need more evidence',
              missingCriteriaJson: JSON.stringify(['More verification needed']),
            },
          },
        },
        {
          id: 'goal-yes',
          promptIncludes: 'iteration_assess_goal',
          action: {
            type: 'submit_result',
            summary: 'goal achieved',
            toolName: 'iteration_assess_goal',
            toolArgs: {
              achieved: true,
              summary: 'All criteria met',
              evidenceJson: JSON.stringify([
                { kind: 'task_accepted', taskId: 'G1', summary: 'G1 accepted' },
              ]),
            },
          },
        },
        {
          id: 'explore-noop',
          promptIncludes: 'iteration_propose_exploration',
          action: {
            type: 'submit_result',
            summary: 'no new tasks proposed',
            toolName: 'iteration_propose_exploration',
            toolArgs: { summary: 'No immediate candidates', noMoreWork: true },
          },
        },
      ],
    });

    // --- 1. Checklist: must auto-complete WITHOUT manual iteration.profile.evaluate ---
    const checkId = 'iter-f4-checklist';
    h.seedIterationAndTasks({
      iterationId: checkId,
      title: 'F4 Checklist',
      direction: 'complete all checklist tasks',
      status: 'draft',
      maxConcurrency: 1,
      tasks: [
        { id: 'T1', title: 'Checklist task 1' },
        { id: 'T2', title: 'Checklist task 2', dependsOn: ['T1'] },
      ],
    });
    seedRolesAndVerifyNone(h.iterationDbPath, checkId, [
      { role: 'worker', ordinal: 1, agentId: 'worker-a' },
    ]);
    await approvePlan(h, checkId);
    const checkGrant = await h.approveScopeGrantByClick({
      scopeId: checkId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId: checkId,
      platform: 'web',
      channel: 'main',
      cwd: h.workDir,
      grantId: checkGrant.grantId,
      scopeId: checkId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
    });
    await h.callIteration('iteration.profile.apply-preset', {
      iterationId: checkId,
      presetId: 'checklist',
    });

    const cardsBeforeCheck = h.platform().cards.length;
    await h.callIteration('iteration.profile.start', {
      iterationId: checkId,
      actor: 'human:owner-1',
    });

    // Wait for automatic transition to completed without calling evaluate!
    await waitFor(
      async () => {
        const snap = await h.callIteration<StatusSnapshotView>('iteration.profile.status', {
          iterationId: checkId,
        });
        return snap.iterationStatus === 'completed';
      },
      {
        timeoutMs: 25_000,
        intervalMs: 150,
        label: 'checklist auto-completes after T1 and T2 accepted',
      }
    );

    const checkSum = await h.callIteration<{ active?: CompletionSummaryView }>(
      'iteration.profile.summary',
      { iterationId: checkId }
    );
    expect(checkSum.active?.stopReason).toBe('queue_drained');
    expect(checkSum.active?.succeededCount).toBe(2);

    // Human notified once (informational card, 0 confirmation cards).
    await waitFor(
      () =>
        h
          .platform()
          .cards.slice(cardsBeforeCheck)
          .filter((c) => c.buttons.length === 0).length === 1,
      { timeoutMs: 10_000, intervalMs: 100, label: 'checklist completion notification card posted' }
    );
    expect(h.platform().confirmationCards(cardsBeforeCheck)).toHaveLength(0);

    // Re-evaluating must NOT send a duplicate notification.
    await h.callIteration('iteration.profile.evaluate', {
      iterationId: checkId,
      reason: 'duplicate_check',
    });
    const notifyCardsAfterReeval = h
      .platform()
      .cards.slice(cardsBeforeCheck)
      .filter((c) => c.buttons.length === 0);
    expect(notifyCardsAfterReeval).toHaveLength(1);

    // --- 2. Daemon: does NOT stop on queue drain (enters sleeping, stays running) ---
    const daemonId = 'iter-f4-daemon';
    h.seedIterationAndTasks({
      iterationId: daemonId,
      title: 'F4 Daemon',
      direction: 'stay running on idle',
      status: 'draft',
      maxConcurrency: 1,
      tasks: [{ id: 'D1', title: 'Daemon task 1' }],
    });
    seedRolesAndVerifyNone(h.iterationDbPath, daemonId, [
      { role: 'worker', ordinal: 1, agentId: 'worker-a' },
    ]);
    await approvePlan(h, daemonId);
    const daemonGrant = await h.approveScopeGrantByClick({
      scopeId: daemonId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId: daemonId,
      platform: 'web',
      channel: 'main',
      cwd: h.workDir,
      grantId: daemonGrant.grantId,
      scopeId: daemonId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
    });
    await h.callIteration('iteration.profile.apply-preset', {
      iterationId: daemonId,
      presetId: 'daemon',
    });
    const cardsBeforeDaemon = h.platform().cards.length;
    await h.callIteration('iteration.profile.start', {
      iterationId: daemonId,
      actor: 'human:owner-1',
    });
    await waitFor(
      async () => {
        const snap = await h.callIteration<StatusSnapshotView>('iteration.profile.status', {
          iterationId: daemonId,
        });
        return snap.runtimeState === 'sleeping';
      },
      { timeoutMs: 25_000, intervalMs: 150, label: 'daemon transitions to sleeping after D1' }
    );
    const daemonSnap = await h.callIteration<StatusSnapshotView>('iteration.profile.status', {
      iterationId: daemonId,
    });
    expect(daemonSnap.iterationStatus).toBe('running');
    expect(
      h
        .platform()
        .cards.slice(cardsBeforeDaemon)
        .filter((c) => c.buttons.length === 0)
    ).toHaveLength(0);

    // --- 3. Goal: stays running when goalAchieved=false, completes + notifies once when goalAchieved=true ---
    const goalId = 'iter-f4-goal';
    h.seedIterationAndTasks({
      iterationId: goalId,
      title: 'F4 Goal',
      direction: 'stop only when goal achieved',
      status: 'draft',
      maxConcurrency: 1,
      tasks: [{ id: 'G1', title: 'Goal task 1' }],
    });
    seedRolesAndVerifyNone(h.iterationDbPath, goalId, [
      { role: 'worker', ordinal: 1, agentId: 'worker-a' },
      { role: 'manager', ordinal: 1, agentId: 'manager-a' },
    ]);
    await approvePlan(h, goalId);
    const goalGrant = await h.approveScopeGrantByClick({
      scopeId: goalId,
      roots: [h.workDir],
      agents: ['worker-a', 'manager-a'],
      purposes: ['work'],
    });
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId: goalId,
      platform: 'web',
      channel: 'main',
      cwd: h.workDir,
      grantId: goalGrant.grantId,
      scopeId: goalId,
      purpose: 'work',
      approvedAgents: ['worker-a', 'manager-a'],
    });
    await h.callIteration('iteration.manager.config.set', {
      iterationId: goalId,
      platform: 'web',
      channel: 'main',
      cwd: h.workDir,
      grantId: goalGrant.grantId,
      scopeId: goalId,
      purpose: 'work',
      approvedAgents: ['manager-a'],
    });
    await h.callIteration('iteration.profile.apply-preset', {
      iterationId: goalId,
      presetId: 'goal',
    });
    const cardsBeforeGoal = h.platform().cards.length;
    await h.callIteration('iteration.profile.start', {
      iterationId: goalId,
      actor: 'human:owner-1',
    });
    // Wait until G1 is accepted and first goal check (goalAchieved=false) completes.
    await waitFor(
      async () => {
        const st = await h.callIteration<{
          session?: { turnCount?: number; goalAchieved?: boolean; activeTurnId?: string };
        }>('iteration.manager.status', { iterationId: goalId });
        return (st.session?.turnCount ?? 0) >= 1 && !st.session?.activeTurnId;
      },
      { timeoutMs: 25_000, intervalMs: 150, label: 'goal first assessment completed' }
    );
    const goalSnapMid = await h.callIteration<StatusSnapshotView>('iteration.profile.status', {
      iterationId: goalId,
    });
    expect(goalSnapMid.iterationStatus).toBe('running');
    expect(
      h
        .platform()
        .cards.slice(cardsBeforeGoal)
        .filter((c) => c.buttons.length === 0)
    ).toHaveLength(0);

    // Trigger second goal check -> scripted agent returns goalAchieved=true -> auto-completes!
    await h.callIteration('iteration.manager.goal.check', {
      iterationId: goalId,
      reason: 'second_check',
      force: true,
    });
    await waitFor(
      async () => {
        const snap = await h.callIteration<StatusSnapshotView>('iteration.profile.status', {
          iterationId: goalId,
        });
        return snap.iterationStatus === 'completed';
      },
      { timeoutMs: 25_000, intervalMs: 150, label: 'goal auto-completes after goalAchieved=true' }
    );
    const goalSum = await h.callIteration<{ active?: CompletionSummaryView }>(
      'iteration.profile.summary',
      { iterationId: goalId }
    );
    expect(goalSum.active?.stopReason).toBe('goal_achieved');
    await waitFor(
      () =>
        h
          .platform()
          .cards.slice(cardsBeforeGoal)
          .filter((c) => c.buttons.length === 0).length === 1,
      { timeoutMs: 10_000, intervalMs: 100, label: 'goal completion notification card posted' }
    );

    // --- 4. Explore: does NOT stop merely because queue drained ---
    const exploreId = 'iter-f4-explore';
    h.seedIterationAndTasks({
      iterationId: exploreId,
      title: 'F4 Explore',
      direction: 'do not stop on queue drain',
      status: 'draft',
      maxConcurrency: 1,
      tasks: [{ id: 'E1', title: 'Explore task 1' }],
    });
    seedRolesAndVerifyNone(h.iterationDbPath, exploreId, [
      { role: 'worker', ordinal: 1, agentId: 'worker-a' },
      { role: 'manager', ordinal: 1, agentId: 'manager-a' },
    ]);
    await approvePlan(h, exploreId);
    const exploreGrant = await h.approveScopeGrantByClick({
      scopeId: exploreId,
      roots: [h.workDir],
      agents: ['worker-a', 'manager-a'],
      purposes: ['work'],
    });
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId: exploreId,
      platform: 'web',
      channel: 'main',
      cwd: h.workDir,
      grantId: exploreGrant.grantId,
      scopeId: exploreId,
      purpose: 'work',
      approvedAgents: ['worker-a', 'manager-a'],
    });
    await h.callIteration('iteration.manager.config.set', {
      iterationId: exploreId,
      platform: 'web',
      channel: 'main',
      cwd: h.workDir,
      grantId: exploreGrant.grantId,
      scopeId: exploreId,
      purpose: 'work',
      approvedAgents: ['manager-a'],
    });
    await h.callIteration('iteration.profile.apply-preset', {
      iterationId: exploreId,
      presetId: 'explore',
    });
    await h.callIteration('iteration.profile.start', {
      iterationId: exploreId,
      actor: 'human:owner-1',
    });
    await waitFor(
      async () => {
        const ex = await h.callIteration<{ state: string }>('iteration.execution.get', {
          iterationId: exploreId,
          taskId: 'E1',
          attemptNo: 1,
        });
        return ex.state === 'succeeded';
      },
      { timeoutMs: 25_000, intervalMs: 150, label: 'E1 accepted' }
    );
    // Give explore evaluation a moment to run and verify it stays running (never auto-completes on queue drain).
    await new Promise((r) => setTimeout(r, 600));
    const exploreSnap = await h.callIteration<StatusSnapshotView>('iteration.profile.status', {
      iterationId: exploreId,
    });
    expect(exploreSnap.iterationStatus).toBe('running');
  }, 120_000);
});
