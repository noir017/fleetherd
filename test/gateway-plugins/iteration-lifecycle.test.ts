/**
 * Iteration Lifecycle Control Integration Tests (C5b / I34).
 *
 * Runs the real fleetherd Daemon + compiled `plugins/iteration/bin/iteration` +
 * scripted ACP agent to verify:
 * 1. pause-scheduling (in-flight completes, queued not dispatched) -> resume
 * 2. pause-immediate (stops active session, leaves human-taken-over session untouched)
 *    + restart persistence + resume continues without re-opening
 * 3. terminate (human-only, confirmation gate, stops sessions/queue, preserves memory,
 *    never revives on restart)
 * 4. delete (confirmation gate, purges iteration memory via C9b, records tombstone)
 *
 * Prerequisites (build locally for host arch — never offload cross-arch):
 *   OFFLOAD=0 node plugins/iteration/build.mjs --native
 *
 * Run locally:
 *   OFFLOAD=0 npx vitest run test/gateway-plugins/iteration-lifecycle.test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

interface AttemptSessionView {
  readonly iterationId: string;
  readonly taskId: string;
  readonly attemptNo: number;
  readonly topicId: string;
  readonly state: string;
}

interface StartAttemptView {
  readonly session: AttemptSessionView;
  readonly replayed: boolean;
}

interface SideEffectsView {
  readonly topicsPaused: number;
  readonly topicsResumed: number;
  readonly continueMessages: number;
  readonly topicsTerminated: number;
  readonly toolsRevoked: number;
  readonly triggersDeleted: number;
  readonly worktreesReclaimed: number;
  readonly grantsRevoked: number;
  readonly claimsReleased: number;
  readonly tasksCancelled: number;
  readonly memoryPurged: number;
  readonly schedulerWakes: number;
}

interface SessionOutcomeView {
  readonly topicId: string;
  readonly sessionKind: string;
  readonly taskId: string;
  readonly action: string;
  readonly detail?: string;
}

interface LifecycleResultView {
  readonly iterationId: string;
  readonly status?: string;
  readonly deleted?: boolean;
  readonly changed: boolean;
  readonly pauseId?: string;
  readonly confirmationId?: string;
  readonly sideEffects: SideEffectsView;
  readonly sessions?: readonly SessionOutcomeView[];
  readonly tombstone?: {
    readonly iterationId: string;
    readonly deletedBy: string;
    readonly reason?: string;
  };
}

interface ConfirmResultView {
  readonly confirmation: {
    readonly confirmationId: string;
    readonly action: string;
    readonly status: string;
  };
  readonly cardPosted: boolean;
}

interface LifecycleStatusView {
  readonly iterationId: string;
  readonly exists: boolean;
  readonly status?: string;
  readonly tombstone?: {
    readonly iterationId: string;
    readonly deletedBy: string;
  };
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

async function approvePlan(h: IterationTestHarness, iterationId: string): Promise<void> {
  const proposed = await h.callIteration<{ version: { versionNo: number }; requiresHuman: boolean }>(
    'iteration.plan.propose',
    {
      iterationId,
      createdBy: 'owner-1',
      eventId: `evt-propose-${iterationId}`,
    }
  );
  if (proposed.requiresHuman) {
    await h.callIteration('iteration.plan.approve', {
      iterationId,
      versionNo: proposed.version.versionNo,
      humanActor: 'owner-1',
      eventId: `evt-approve-${iterationId}`,
    });
  }
}

describe('Iteration lifecycle control integration (C5b / I34)', () => {
  it('supports pause-scheduling, pause-immediate with human-owned isolation, restart persistence, and resume', async () => {
    const h = await bootHarness({ agents: ['worker-a'] });
    const gate1 = path.join(h.rootDir, 'gate-t1.go');
    const gate2 = path.join(h.rootDir, 'gate-t2.go');
    const gate3 = path.join(h.rootDir, 'gate-t3.go');

    h.setScenario({
      rules: [
        {
          id: 't1-slow-submit',
          promptIncludes: 'Task: T1',
          action: {
            type: 'slow',
            waitForFile: gate1,
            partialText: 'T1 working...',
            then: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T1 finished while pause-scheduling',
            },
          },
        },
        {
          id: 't2-slow-submit',
          promptIncludes: 'Task: T2',
          action: {
            type: 'slow',
            waitForFile: gate2,
            partialText: 'T2 working...',
            then: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T2 finished',
            },
          },
        },
        {
          id: 't3-slow-submit',
          promptIncludes: 'Task: T3',
          action: {
            type: 'slow',
            waitForFile: gate3,
            partialText: 'T3 working...',
            then: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T3 finished after immediate pause and resume',
            },
          },
        },
        {
          id: 't3-resume-continue',
          promptIncludes: 'Iteration has resumed after an immediate pause',
          action: {
            type: 'submit_result',
            status: 'succeeded',
            summary: 'T3 continued and submitted after resume',
          },
        },
      ],
    });

    const iterationId = 'iter-c5b-pause';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Lifecycle pause/resume test',
      maxConcurrency: 2,
      tasks: [
        { id: 'T1', title: 'In-flight during pause-scheduling' },
        { id: 'T2', title: 'Human-taken-over task' },
        { id: 'T3', title: 'Immediate-paused task' },
      ],
    });
    await approvePlan(h, iterationId);

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });

    // Manager actor must be rejected.
    await expect(
      h.callIteration('iteration.lifecycle.pause-scheduling', {
        iterationId,
        actor: 'manager',
      })
    ).rejects.toThrow(/human actor required/i);

    // Start T1 and T2.
    const t1 = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T1',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });
    const t2 = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T2',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });

    // Pause scheduling: T1 stays running, no topics paused, T3 not dispatched.
    const pausedSched = await h.callIteration<LifecycleResultView>(
      'iteration.lifecycle.pause-scheduling',
      {
        iterationId,
        actor: 'owner-1',
        reason: 'drain current work',
      }
    );
    expect(pausedSched.status).toBe('paused_scheduling');
    expect(pausedSched.changed).toBe(true);
    expect(pausedSched.sideEffects.topicsPaused).toBe(0);

    const wakeWhilePaused = await h.callIteration<{ dispatched?: readonly unknown[] }>(
      'iteration.scheduler.wake',
      { iterationId }
    );
    expect(wakeWhilePaused.dispatched ?? []).toHaveLength(0);

    // Release T1 gate -> T1 completes normally while paused_scheduling.
    fs.writeFileSync(gate1, 'go\n', 'utf8');
    await waitFor(
      async () => {
        const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'T1',
          attemptNo: t1.session.attemptNo,
        });
        return s.state === 'succeeded' ? s : false;
      },
      { timeoutMs: 20_000, intervalMs: 100, label: 'T1 finishes during pause-scheduling' }
    );

    // Resume back to running.
    const resumed1 = await h.callIteration<LifecycleResultView>('iteration.lifecycle.resume', {
      iterationId,
      actor: 'owner-1',
    });
    expect(resumed1.status).toBe('running');
    expect(resumed1.changed).toBe(true);

    // Human takes over T2; start T3 (iteration-owned).
    const topicMgr = h.daemon().gatewayPlugins().topics();
    expect(topicMgr).toBeDefined();
    topicMgr!.humanControlTopic(t2.session.topicId, 'takeover', 'human inspecting T2');

    const t3 = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T3',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });

    // Wait until T3 turn has started before immediate pause.
    await waitFor(
      () => h.readTrace().some((e) => e.prompt?.includes('Task: T3')),
      { timeoutMs: 15_000, intervalMs: 50, label: 'T3 started turn' }
    );

    // Immediate pause: pauses T3, skips human-taken-over T2.
    const pausedImm = await h.callIteration<LifecycleResultView>(
      'iteration.lifecycle.pause-immediate',
      {
        iterationId,
        actor: 'owner-1',
        reason: 'pause now',
      }
    );
    expect(pausedImm.status).toBe('paused_immediate');
    expect(pausedImm.changed).toBe(true);
    expect(pausedImm.sideEffects.topicsPaused).toBe(1);
    const t2Outcome = pausedImm.sessions?.find((s) => s.topicId === t2.session.topicId);
    const t3Outcome = pausedImm.sessions?.find((s) => s.topicId === t3.session.topicId);
    expect(t2Outcome?.action).toBe('skipped_taken_over');
    expect(t3Outcome?.action).toBe('paused');

    // Restart plugin and gateway: paused_immediate persists and never auto-resumes.
    await h.restartPlugin();
    const afterPluginRestart = await h.callIteration<LifecycleStatusView>(
      'iteration.lifecycle.status',
      { iterationId }
    );
    expect(afterPluginRestart.status).toBe('paused_immediate');

    await h.restartGateway();
    const afterGatewayRestart = await h.callIteration<LifecycleStatusView>(
      'iteration.lifecycle.status',
      { iterationId }
    );
    expect(afterGatewayRestart.status).toBe('paused_immediate');

    // Release gate3 and resume: T3 resumes and finishes on the same attempt; T2 stays taken_over.
    fs.writeFileSync(gate3, 'go\n', 'utf8');
    const resumed2 = await h.callIteration<LifecycleResultView>('iteration.lifecycle.resume', {
      iterationId,
      actor: 'owner-1',
      reason: 'continue',
    });
    expect(resumed2.status).toBe('running');
    expect(resumed2.sideEffects.topicsResumed).toBe(1);
    expect(resumed2.sideEffects.continueMessages).toBe(1);

    await waitFor(
      async () => {
        const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'T3',
          attemptNo: t3.session.attemptNo,
        });
        return s.state === 'succeeded' ? s : false;
      },
      { timeoutMs: 20_000, intervalMs: 100, label: 'T3 finishes after resume' }
    );

    const t2TopicAfter = h
      .daemon()
      .gatewayPlugins()
      .topics()!
      .getTopic('iteration', { topicId: t2.session.topicId }) as {
      topic?: { controlStatus?: string };
    };
    expect(t2TopicAfter.topic?.controlStatus).toBe('taken_over');
  }, 90_000);

  it('enforces confirmation on terminate and delete, preserves memory on terminate, never revives on restart, and purges memory on delete', async () => {
    const h = await bootHarness({ agents: ['worker-a'] });
    const gate1 = path.join(h.rootDir, 'gate-term-t1.go');

    h.setScenario({
      rules: [
        {
          id: 'term-t1-slow',
          promptIncludes: 'Task: T1',
          action: {
            type: 'slow',
            waitForFile: gate1,
            partialText: 'working before terminate...',
            then: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'late result',
            },
          },
        },
      ],
    });

    const iterationId = 'iter-c5b-term';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Lifecycle terminate and delete test',
      maxConcurrency: 1,
      tasks: [
        { id: 'T1', title: 'Running task to terminate' },
        { id: 'T2', title: 'Queued task to cancel' },
      ],
    });
    await approvePlan(h, iterationId);

    // Seed an iteration memory entry to verify terminate preserves it and delete purges it.
    await h.callIteration('iteration.memory.put', {
      iterationId,
      key: 'arch-decision-1',
      title: 'Architecture decision',
      content: 'Keep records on terminate, purge on delete.',
      category: 'decision',
      actor: 'human',
      source: { kind: 'message' },
    });
    const memBefore = await h.callIteration<{ notes: readonly unknown[]; total: number }>(
      'iteration.memory.list',
      {
        iterationId,
      }
    );
    expect(memBefore.total).toBe(1);

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });

    const t1 = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T1',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });
    await waitFor(
      () => h.readTrace().some((e) => e.prompt?.includes('Task: T1')),
      { timeoutMs: 15_000, intervalMs: 50, label: 'T1 started before terminate' }
    );

    // Unconfirmed terminate and manager terminate must fail.
    await expect(
      h.callIteration('iteration.lifecycle.terminate', {
        iterationId,
        actor: 'owner-1',
      })
    ).rejects.toThrow(/confirmation/i);

    await expect(
      h.callIteration('iteration.lifecycle.terminate', {
        iterationId,
        actor: 'manager',
        confirmed: true,
        confirmationId: 'fake',
      })
    ).rejects.toThrow(/human actor required/i);

    // Request human confirmation and execute terminate.
    const termConfirm = await h.callIteration<ConfirmResultView>(
      'iteration.lifecycle.confirm.request',
      {
        iterationId,
        action: 'terminate',
        actor: 'owner-1',
        reason: 'stop iteration',
      }
    );
    expect(termConfirm.confirmation.confirmationId).toBeTruthy();

    const terminated = await h.callIteration<LifecycleResultView>('iteration.lifecycle.terminate', {
      iterationId,
      actor: 'owner-1',
      confirmationId: termConfirm.confirmation.confirmationId,
      confirmed: true,
      reason: 'stop iteration',
    });
    expect(terminated.status).toBe('terminated');
    expect(terminated.changed).toBe(true);
    expect(terminated.sideEffects.topicsTerminated).toBeGreaterThanOrEqual(1);
    expect(terminated.sideEffects.tasksCancelled).toBeGreaterThanOrEqual(1);

    // Memory preserved after terminate.
    const memAfterTerm = await h.callIteration<{ notes: readonly unknown[]; total: number }>(
      'iteration.memory.list',
      {
        iterationId,
      }
    );
    expect(memAfterTerm.total).toBe(1);

    // Resume after terminate is rejected.
    await expect(
      h.callIteration('iteration.lifecycle.resume', {
        iterationId,
        actor: 'owner-1',
      })
    ).rejects.toThrow(/terminated/i);

    // Restart plugin: remains terminated, never revives.
    await h.restartPlugin();
    const statusAfterRestart = await h.callIteration<LifecycleStatusView>(
      'iteration.lifecycle.status',
      { iterationId }
    );
    expect(statusAfterRestart.status).toBe('terminated');

    // Request human confirmation and execute delete -> purges memory and writes tombstone.
    const delConfirm = await h.callIteration<ConfirmResultView>(
      'iteration.lifecycle.confirm.request',
      {
        iterationId,
        action: 'delete',
        actor: 'owner-1',
        reason: 'remove iteration',
      }
    );
    const deleted = await h.callIteration<LifecycleResultView>('iteration.lifecycle.delete', {
      iterationId,
      actor: 'owner-1',
      confirmationId: delConfirm.confirmation.confirmationId,
      confirmed: true,
      reason: 'remove iteration',
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.tombstone?.iterationId).toBe(iterationId);
    expect(deleted.sideEffects.memoryPurged).toBeGreaterThanOrEqual(1);

    // After delete, iteration is gone (memory purged and row removed).
    await expect(
      h.callIteration('iteration.memory.list', {
        iterationId,
      })
    ).rejects.toThrow(/not found/i);

    const statusAfterDelete = await h.callIteration<LifecycleStatusView>(
      'iteration.lifecycle.status',
      { iterationId }
    );
    expect(statusAfterDelete.exists).toBe(false);
    expect(statusAfterDelete.tombstone?.iterationId).toBe(iterationId);
    expect(t1.session.topicId).toBeTruthy();
  }, 90_000);
});
