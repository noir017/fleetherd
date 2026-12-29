/**
 * Iteration Run Profiles & Stop Conditions Integration Tests (C7b / I33).
 *
 * Runs the real fleetherd Daemon + compiled `plugins/iteration/bin/iteration` +
 * scripted ACP agent to verify:
 * 1. Four preset templates (`checklist`, `goal`, `daemon`, `explore`) exposed via RPC.
 * 2. Pre-start validation blocks `goal` without a manager role BEFORE starting (`draft` unchanged),
 *    while `checklist` (0 managers) starts, dispatches a real ACP task, survives plugin restart,
 *    naturally completes with a concise CompletionSummary, and rejects new work after stop.
 * 3. `daemon` preset starts into `sleeping` (0 managers, 0 dispatches), survives restart still
 *    sleeping, and wakes automatically when a new task arrives.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

interface PresetTemplateView {
  readonly id: string;
  readonly name: string;
  readonly needsManagerByDefault: boolean;
  readonly editableFields: readonly string[];
}

interface StartValidationView {
  readonly iterationId: string;
  readonly valid: boolean;
  readonly managerRequirement: {
    readonly required: boolean;
    readonly reasons?: readonly string[];
  };
  readonly issues?: readonly { readonly code: string; readonly message: string }[];
}

interface CompletionSummaryView {
  readonly iterationId: string;
  readonly stopReason: string;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly waitingHumanCount: number;
  readonly onNewTaskAfterStop: string;
  readonly summaryText: string;
}

interface EvaluateResultView {
  readonly iterationId: string;
  readonly iterationStatus: string;
  readonly runtimeState: string;
  readonly dispatchedCount: number;
  readonly completed: boolean;
  readonly summary?: CompletionSummaryView;
}

interface StartResultView {
  readonly iterationId: string;
  readonly status: string;
  readonly validation: StartValidationView;
  readonly evaluation?: EvaluateResultView;
}

interface NewTaskDecisionView {
  readonly iterationId: string;
  readonly iterationStatus: string;
  readonly allowed: boolean;
  readonly action: string;
  readonly woken: boolean;
  readonly dispatchedCount: number;
}

interface StatusSnapshotView {
  readonly iterationId: string;
  readonly iterationStatus: string;
  readonly runtimeState: string;
  readonly sleepingSince?: number;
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

describe('Iteration run profiles & stop conditions integration (C7b / I33)', () => {
  it('validates manager requirement before start, runs checklist to natural stop across restart, and wakes sleeping daemon', async () => {
    const h = await bootHarness({ agents: ['worker-a'] });
    h.setScenario({
      rules: [
        {
          id: 't1-submit',
          promptIncludes: 'Task: T1',
          action: {
            type: 'submit_result',
            status: 'succeeded',
            summary: 'T1 done',
          },
        },
        {
          id: 'd1-submit',
          promptIncludes: 'Task: D1',
          action: {
            type: 'submit_result',
            status: 'succeeded',
            summary: 'D1 done after daemon wake',
          },
        },
      ],
    });

    // 1. Verify all 4 preset templates are exposed.
    const presetsRes = await h.callIteration<{ presets: PresetTemplateView[] }>(
      'iteration.profile.presets'
    );
    expect(presetsRes.presets.map((p) => p.id)).toEqual(['checklist', 'goal', 'daemon', 'explore']);
    expect(presetsRes.presets.every((p) => p.editableFields.length > 10)).toBe(true);

    // 2. Checklist & pre-start manager gate: seed draft iteration WITHOUT manager.
    const checkId = 'iter-c7b-checklist';
    h.seedIterationAndTasks({
      iterationId: checkId,
      title: 'C7b Checklist',
      direction: 'finish checklist',
      status: 'draft',
      maxConcurrency: 1,
      tasks: [{ id: 'T1', title: 'First checklist task' }],
    });
    seedRolesAndVerifyNone(h.iterationDbPath, checkId, [
      { role: 'worker', ordinal: 1, agentId: 'worker-a' },
    ]);
    await approvePlan(h, checkId);

    const grant = await h.approveScopeGrantByClick({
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
      grantId: grant.grantId,
      scopeId: checkId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
    });

    // Applying goal preset without manager must fail pre-start validation BEFORE leaving draft.
    await h.callIteration('iteration.profile.apply-preset', {
      iterationId: checkId,
      presetId: 'goal',
    });
    const valGoal = await h.callIteration<StartValidationView>('iteration.profile.validate-start', {
      iterationId: checkId,
    });
    expect(valGoal.valid).toBe(false);
    expect(valGoal.managerRequirement.required).toBe(true);
    await expect(
      h.callIteration('iteration.profile.start', { iterationId: checkId, actor: 'human:owner-1' })
    ).rejects.toThrow();

    // Switch to checklist (0 managers required) -> start succeeds and dispatches T1.
    await h.callIteration('iteration.profile.apply-preset', {
      iterationId: checkId,
      presetId: 'checklist',
    });
    const startCheck = await h.callIteration<StartResultView>('iteration.profile.start', {
      iterationId: checkId,
      actor: 'human:owner-1',
    });
    expect(startCheck.status).toBe('running');
    expect(startCheck.evaluation?.dispatchedCount).toBe(1);

    // Wait for scripted ACP worker to submit result for T1.
    await waitFor(
      async () => {
        const s = await h.callIteration<{ state: string }>('iteration.execution.get', {
          iterationId: checkId,
          taskId: 'T1',
          attemptNo: 1,
        });
        return s.state === 'succeeded' ? s : false;
      },
      {
        timeoutMs: 15_000,
        intervalMs: 100,
        label: 'T1 attempt succeeded',
        diagnose: () => JSON.stringify({ trace: h.readTrace() }),
      }
    );
    h.setTaskStatus(checkId, 'T1', 'accepted');

    // Restart plugin before final evaluation -> natural completion persists cleanly.
    await h.restartPlugin();
    const evalDone = await h.callIteration<EvaluateResultView>('iteration.profile.evaluate', {
      iterationId: checkId,
      reason: 't1_accepted_after_restart',
    });
    expect(evalDone.completed).toBe(true);
    expect(evalDone.iterationStatus).toBe('completed');
    expect(evalDone.summary?.stopReason).toBe('queue_drained');
    expect(evalDone.summary?.succeededCount).toBe(1);
    expect(evalDone.summary?.summaryText).toContain('做成 1 件');

    // New task after checklist stop is rejected.
    const afterStop = await h.callIteration<NewTaskDecisionView>('iteration.profile.new-task', {
      iterationId: checkId,
      source: 'manual',
      taskId: 'T2',
    });
    expect(afterStop.allowed).toBe(false);
    expect(afterStop.action).toBe('rejected');

    // 3. Daemon preset: starts sleeping with 0 tasks, survives restart, wakes on new task.
    const daemonId = 'iter-c7b-daemon';
    h.seedIterationAndTasks({
      iterationId: daemonId,
      title: 'C7b Daemon',
      status: 'draft',
      maxConcurrency: 1,
      tasks: [],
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
    const startDaemon = await h.callIteration<StartResultView>('iteration.profile.start', {
      iterationId: daemonId,
      actor: 'human:owner-1',
    });
    expect(startDaemon.status).toBe('running');
    expect(startDaemon.evaluation?.runtimeState).toBe('sleeping');

    await h.restartPlugin();
    const daemonStatus = await h.callIteration<StatusSnapshotView>('iteration.profile.status', {
      iterationId: daemonId,
    });
    expect(daemonStatus.runtimeState).toBe('sleeping');

    // Insert a new task and notify new-task -> daemon wakes from sleep and dispatches D1.
    const db = new DatabaseSync(h.iterationDbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const now = Date.now();
      db.prepare(
        `INSERT INTO tasks (
          iteration_id, id, title, description, acceptance_criteria, kind,
          source, raw_request, originator, dedup_key, priority, seq, status,
          wait_reason, version, current_attempt, needs_recheck, recheck_reason,
          recheck_source_task_id, created_at, updated_at
        ) VALUES (?, 'D1', 'Daemon task', '', '', 'complete', 'external', '', 'owner-1', NULL, 10, 1, 'queued', '', 1, 0, 0, '', '', ?, ?)`
      ).run(daemonId, now, now);
    } finally {
      db.close();
    }
    await approvePlan(h, daemonId);

    const wakeDec = await h.callIteration<NewTaskDecisionView>('iteration.profile.new-task', {
      iterationId: daemonId,
      source: 'external',
      taskId: 'D1',
      reason: 'webhook',
    });
    expect(wakeDec.allowed).toBe(true);
    expect(wakeDec.woken).toBe(true);
    expect(wakeDec.action).toBe('woken_from_sleep');

    // Assert D1 was actually dispatched once (regardless of whether this call or a concurrent wake won the claim).
    const d1Sessions = await waitFor(
      async () => {
        const execs = await h.callIteration<{
          sessions?: ReadonlyArray<{ readonly taskId: string; readonly attemptNo: number }>;
        }>('iteration.execution.list', { iterationId: daemonId });
        const matches = (execs.sessions ?? []).filter((s) => s.taskId === 'D1');
        return matches.length > 0 ? matches : undefined;
      },
      { timeoutMs: 10_000, intervalMs: 100, label: 'D1 dispatched after daemon wake' }
    );
    expect(d1Sessions).toHaveLength(1);
    expect(d1Sessions[0]?.attemptNo).toBe(1);
  }, 60_000);
});
