/**
 * Iteration Gateway Plugin Integration Tests (T1).
 *
 * Runs the real fleetherd Daemon + compiled `plugins/iteration/bin/iteration` +
 * real `fleetherd mcp` + scripted fake ACP agent in an isolated temp config dir.
 *
 * Run directly on either local or remote offload hosts (builds the native binary
 * on demand when missing, stale, or compiled for another architecture):
 *   npx vitest run test/gateway-plugins/iteration-integration.test.ts
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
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
  readonly topicKey: string;
  readonly agentId: string;
  readonly state: string;
  readonly reminderCount: number;
  readonly receiptId?: string;
  readonly receiptSummary?: string;
}

interface StartAttemptView {
  readonly session: AttemptSessionView;
  readonly replayed: boolean;
}

interface ReconcileView {
  readonly checked: number;
  readonly reattached: number;
  readonly reminded: number;
  readonly finished: number;
  readonly stillRunning: number;
  readonly pausedOrTakenOver: number;
  readonly errors: number;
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

describe('Iteration plugin end-to-end integration (T1)', () => {
  it('runs two ordered tasks from import to result submission with 0 confirmation cards and survives plugin + gateway restarts without re-opening or re-dispatching', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 't1-submit',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T1 produced baseline artifact',
              writeFiles: {
                'outputs/t1-report.txt': 'baseline-payload-from-T1\n',
              },
              artifacts: [
                {
                  kind: 'file',
                  title: 'T1 Baseline Report',
                  relPath: 'outputs/t1-report.txt',
                },
              ],
              verifyToolsAfterSubmit: true,
            },
          },
          {
            id: 't2-submit',
            promptIncludes: 'Task: T2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T2 built on T1 artifact',
              writeFiles: {
                'outputs/t2-final.txt': 'final-payload-from-T2\n',
              },
              artifacts: [
                {
                  kind: 'file',
                  title: 'T2 Final Output',
                  relPath: 'outputs/t2-final.txt',
                },
              ],
              verifyToolsAfterSubmit: true,
            },
          },
        ],
      },
    });

    const iterationId = 'iter-t1-ordered';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Two ordered tasks integration',
      direction: 'Run T1 then T2 with zero human clicks after startup approval',
      tasks: [
        {
          id: 'T1',
          title: 'Generate baseline report',
          description: 'Produce outputs/t1-report.txt and submit result.',
          acceptanceCriteria: 'outputs/t1-report.txt exists and receipt is submitted.',
        },
        {
          id: 'T2',
          title: 'Consume baseline report',
          description: 'Read T1 output and produce outputs/t2-final.txt.',
          acceptanceCriteria: 'outputs/t2-final.txt exists and receipt is submitted.',
        },
      ],
      edges: [{ taskId: 'T2', dependsOnTaskId: 'T1' }],
    });

    // Propose & approve the imported plan (C3a) so version 1 is active.
    const proposed = await h.callIteration<{ version: { versionNo: number }; requiresHuman: boolean }>(
      'iteration.plan.propose',
      {
        iterationId,
        createdBy: 'owner-1',
        eventId: 'evt-plan-propose-1',
      }
    );
    if (proposed.requiresHuman) {
      await h.callIteration('iteration.plan.approve', {
        iterationId,
        versionNo: proposed.version.versionNo,
        humanActor: 'owner-1',
        eventId: 'evt-plan-approve-1',
      });
    }

    // Real "human clicks once" startup authorization via grants.request -> sendButtons -> onButton.
    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    expect(grant.grantId).toBeTruthy();

    // Everything after startup authorization must produce 0 confirmation cards.
    const cardsAfterStartup = h.platform().cards.length;

    // 1. Dispatch T1 and wait for its MCP submit_result receipt.
    const startT1 = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T1',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });
    expect(startT1.session.topicId).toBeTruthy();

    const t1Done = await waitFor(
      async () => {
        const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'T1',
          attemptNo: startT1.session.attemptNo,
        });
        return s.state === 'succeeded' ? s : false;
      },
      {
        timeoutMs: 20_000,
        intervalMs: 100,
        label: 'T1 attempt succeeded',
        diagnose: () => JSON.stringify({ trace: h.readTrace(), cards: h.platform().cards }),
      }
    );
    expect(t1Done.receiptId).toBeTruthy();
    expect(t1Done.receiptSummary).toBe('T1 produced baseline artifact');
    expect(h.platform().confirmationCards(cardsAfterStartup)).toHaveLength(0);

    // Verify B14 immediate tool revocation on T1.
    const t1After = await waitFor(
      () => h.readTrace().find((e) => e.event === 'mcp_tools_after_submit') ?? false,
      {
        timeoutMs: 10_000,
        intervalMs: 50,
        label: 'T1 mcp_tools_after_submit trace',
        diagnose: () => JSON.stringify({ trace: h.readTrace() }),
      }
    );
    const t1Listed = h.readTrace().find((e) => e.event === 'mcp_tools_listed');
    expect(t1Listed?.toolNames).toContain('iteration_submit_result');
    expect(t1After?.toolNames).not.toContain('iteration_submit_result');

    // Verify C2 artifact was registered for T1.
    const t1Artifacts = await h.callIteration<{ artifacts: Array<{ relPath?: string; title?: string }> }>(
      'iteration.artifact.list',
      { iterationId, taskId: 'T1' }
    );
    expect(t1Artifacts.artifacts).toHaveLength(1);
    expect(t1Artifacts.artifacts[0]?.relPath).toBe('outputs/t1-report.txt');

    // 2. Restart the iteration plugin mid-run: must not re-open or re-dispatch T1.
    const { oldPid, newPid } = await h.restartPlugin();
    expect(newPid).not.toBe(oldPid);

    const recAfterPluginRestart = await h.callIteration<ReconcileView>('iteration.execution.reconcile', {});
    expect(recAfterPluginRestart.errors).toBe(0);
    expect(h.readTrace().filter((e) => e.event === 'session_new')).toHaveLength(1);
    expect(h.readTrace().filter((e) => e.event === 'prompt_received')).toHaveLength(1);

    // Mark T1 accepted (acceptance workflow lands in C4a/C4b) so C8b handoff exposes T1's outputs to T2.
    h.setTaskStatus(iterationId, 'T1', 'accepted');
    const handoffInputs = await h.callIteration<{ prerequisites: Array<{ taskId: string }> }>(
      'iteration.handoff.inputs',
      { iterationId, taskId: 'T2' }
    );
    expect(handoffInputs.prerequisites.map((p) => p.taskId)).toEqual(['T1']);

    // 3. Dispatch T2 under the same startup grant: 0 confirmation cards, distinct session, receives T1 handoff.
    const startT2 = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T2',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });
    expect(startT2.session.topicId).toBeTruthy();
    expect(startT2.session.topicId).not.toBe(startT1.session.topicId);

    const t2Done = await waitFor(
      async () => {
        const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'T2',
          attemptNo: startT2.session.attemptNo,
        });
        return s.state === 'succeeded' ? s : false;
      },
      {
        timeoutMs: 20_000,
        intervalMs: 100,
        label: 'T2 attempt succeeded',
        diagnose: () => JSON.stringify({ trace: h.readTrace(), cards: h.platform().cards }),
      }
    );
    expect(t2Done.receiptSummary).toBe('T2 built on T1 artifact');
    expect(h.platform().confirmationCards(cardsAfterStartup)).toHaveLength(0);

    const traceAfterT2 = h.readTrace();
    const prompts = traceAfterT2.filter((e) => e.event === 'prompt_received');
    expect(traceAfterT2.filter((e) => e.event === 'session_new')).toHaveLength(2);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.prompt).toContain('T1 Baseline Report');
    expect(prompts[1]?.prompt).toContain('outputs/t1-report.txt');

    // 4. Restart the entire gateway: persisted grant stays valid, no re-open or re-dispatch.
    await h.restartGateway();
    const persistedGrant = h.daemon().gatewayPlugins().scopeGrants().getGrant('iteration', {
      grantId: grant.grantId,
    });
    expect(persistedGrant.grant.grantId).toBe(grant.grantId);

    const recAfterGatewayRestart = await h.callIteration<ReconcileView>('iteration.execution.reconcile', {});
    expect(recAfterGatewayRestart.errors).toBe(0);

    const allSessions = await h.callIteration<{ sessions: AttemptSessionView[] }>(
      'iteration.execution.list',
      { iterationId }
    );
    expect(allSessions.sessions).toHaveLength(2);
    expect(allSessions.sessions.every((s) => s.state === 'succeeded')).toBe(true);
    expect(h.readTrace().filter((e) => e.event === 'session_new')).toHaveLength(2);
    expect(h.readTrace().filter((e) => e.event === 'prompt_received')).toHaveLength(2);
    expect(h.platform().confirmationCards(0)).toHaveLength(0);
  });

  it('keeps an in-flight slow task running across plugin restart without duplicating sessions or dispatching twice', async () => {
    const h = await bootHarness({ agents: ['worker-a'] });
    const gateFile = path.join(h.rootDir, 'release-slow.gate');

    h.setScenario({
      rules: [
        {
          id: 'slow-then-submit',
          promptIncludes: 'Task: T-SLOW',
          action: {
            type: 'slow',
            waitForFile: gateFile,
            partialText: 'Working slowly on T-SLOW...',
            then: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T-SLOW finished after plugin restart',
            },
          },
        },
      ],
    });

    const iterationId = 'iter-t1-slow';
    h.seedIterationAndTasks({
      iterationId,
      title: 'In-flight restart test',
      tasks: [{ id: 'T-SLOW', title: 'Slow task surviving plugin restart' }],
    });

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    const cardsAfterStartup = h.platform().cards.length;

    const started = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T-SLOW',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });

    // Wait until the scripted agent has actually entered the slow wait.
    await waitFor(
      () => h.readTrace().some((e) => e.event === 'slow_waiting'),
      { timeoutMs: 15_000, intervalMs: 50, label: 'T-SLOW entered slow_waiting' }
    );

    // Kill and auto-restart the iteration plugin while the agent turn is in flight.
    const { oldPid, newPid } = await h.restartPlugin();
    expect(newPid).not.toBe(oldPid);

    const rec = await h.callIteration<ReconcileView>('iteration.execution.reconcile', {});
    expect(rec.errors).toBe(0);
    expect(rec.stillRunning).toBeGreaterThanOrEqual(1);
    expect(h.readTrace().filter((e) => e.event === 'session_new')).toHaveLength(1);
    expect(h.readTrace().filter((e) => e.event === 'prompt_received')).toHaveLength(1);

    // Release the gate file so the original in-flight agent submits its receipt to the restarted plugin.
    fs.writeFileSync(gateFile, 'go\n', 'utf8');

    const finished = await waitFor(
      async () => {
        const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'T-SLOW',
          attemptNo: started.session.attemptNo,
        });
        return s.state === 'succeeded' ? s : false;
      },
      {
        timeoutMs: 20_000,
        intervalMs: 100,
        label: 'T-SLOW completed after plugin restart',
        diagnose: () => JSON.stringify({ trace: h.readTrace() }),
      }
    );

    expect(finished.receiptSummary).toBe('T-SLOW finished after plugin restart');
    expect(h.readTrace().filter((e) => e.event === 'session_new')).toHaveLength(1);
    expect(h.readTrace().filter((e) => e.event === 'prompt_received')).toHaveLength(1);
    expect(h.platform().confirmationCards(cardsAfterStartup)).toHaveLength(0);
  });

  it('exercises no_submit reminder, out-of-scope refusal, error, quota_exhausted, and crash scripted modes', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'worker-b'],
      initialScenario: {
        rules: [
          {
            id: 'remind-turn-1',
            promptIncludes: 'Task: T-REMIND',
            turn: 1,
            action: { type: 'no_submit', text: 'Forgot to submit on turn 1' },
          },
          {
            id: 'remind-turn-2',
            turn: 2,
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'Submitted after reminder on turn 2',
            },
          },
          {
            id: 'err-mode',
            promptIncludes: 'Task: T-ERR',
            action: { type: 'error', message: 'synthetic tool runtime error' },
          },
          {
            id: 'quota-mode',
            promptIncludes: 'Task: T-QUOTA',
            action: { type: 'quota_exhausted' },
          },
          {
            id: 'crash-mode',
            promptIncludes: 'Task: T-CRASH',
            action: { type: 'crash', exitCode: 137, partialText: 'about to die...' },
          },
        ],
      },
    });

    const iterationId = 'iter-t1-modes';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Scripted failure & refusal modes',
      tasks: [
        { id: 'T-REMIND', title: 'Missing receipt then submit' },
        { id: 'T-DENIED', title: 'Out-of-scope agent refusal' },
        { id: 'T-ERR', title: 'Agent returns RPC error' },
        { id: 'T-QUOTA', title: 'Agent reports quota exhausted' },
        { id: 'T-CRASH', title: 'Agent crashes mid-turn' },
      ],
    });

    // Only grant worker-a (NOT worker-b).
    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    const cardsAfterStartup = h.platform().cards.length;

    // 1. no_submit on turn 1 -> automatic reminder -> submit_result on turn 2 (0 confirmation cards).
    const startRemind = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T-REMIND',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });
    const remindDone = await waitFor(
      async () => {
        const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'T-REMIND',
          attemptNo: startRemind.session.attemptNo,
        });
        return s.state === 'succeeded' ? s : false;
      },
      { timeoutMs: 20_000, intervalMs: 100, label: 'T-REMIND succeeded after reminder' }
    );
    expect(remindDone.reminderCount).toBe(1);
    expect(remindDone.receiptSummary).toBe('Submitted after reminder on turn 2');
    expect(h.platform().confirmationCards(cardsAfterStartup)).toHaveLength(0);

    // 2. Out-of-scope agent (worker-b) is NOT auto-approved: gateway posts a ptp: card; human cancels -> refused.
    const deniedPromise = h.callIteration('iteration.execution.start', {
      iterationId,
      taskId: 'T-DENIED',
      agentId: 'worker-b',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });
    const cancelBtn = await waitFor(
      () => {
        for (const card of h.platform().cards.slice(cardsAfterStartup)) {
          const btn = card.buttons.find((b) => b.id.startsWith('ptp:') && b.id.endsWith(':cancel'));
          if (btn) return btn;
        }
        return false;
      },
      { timeoutMs: 5_000, intervalMs: 25, label: 'out-of-scope confirmation card for worker-b' }
    );
    h.platform().clickButton(cancelBtn.id, 'owner-1');
    await expect(deniedPromise).rejects.toThrow(/cancel|declined|open work session/i);
    expect(h.readTrace().filter((e) => e.agentId === 'worker-b')).toHaveLength(0);

    // 3. error, quota_exhausted, and crash scripted modes all execute cleanly and record trace events.
    for (const [taskId, expectedEvent] of [
      ['T-ERR', 'prompt_error'],
      ['T-QUOTA', 'quota_exhausted'],
      ['T-CRASH', 'crashing'],
    ] as const) {
      await h.callIteration<StartAttemptView>('iteration.execution.start', {
        iterationId,
        taskId,
        agentId: 'worker-a',
        cwd: h.workDir,
        grantId: grant.grantId,
        scopeId: iterationId,
        purpose: 'work',
      });
      await waitFor(
        () => h.readTrace().some((e) => e.event === expectedEvent),
        {
          timeoutMs: 15_000,
          intervalMs: 50,
          label: `${taskId} emitted ${expectedEvent}`,
          diagnose: () => JSON.stringify({ trace: h.readTrace() }),
        }
      );
    }

    const trace = h.readTrace();
    expect(trace.some((e) => e.event === 'prompt_error' && e.message === 'synthetic tool runtime error')).toBe(true);
    expect(trace.some((e) => e.event === 'quota_exhausted' && String(e.message).includes('429'))).toBe(true);
    expect(trace.some((e) => e.event === 'crashing')).toBe(true);
  });

  it('reworks a rejected task in its existing worker session, deduplicates duplicate triggers, and blocks only the stuck task on exhaustion while independent tasks continue (C5c / I30)', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 't1-rework',
            promptIncludes: 'empty input panics',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T1 fixed edge case after rework',
              writeFiles: {
                'outputs/t1-v2.txt': 'fixed-v2\n',
              },
              artifacts: [
                {
                  kind: 'file',
                  title: 'T1 Fixed Artifact',
                  relPath: 'outputs/t1-v2.txt',
                },
              ],
              verifyToolsAfterSubmit: true,
            },
          },
          {
            id: 't1-initial',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T1 initial delivery',
              writeFiles: {
                'outputs/t1-v1.txt': 'initial-v1\n',
              },
              artifacts: [
                {
                  kind: 'file',
                  title: 'T1 Initial Artifact',
                  relPath: 'outputs/t1-v1.txt',
                },
              ],
              verifyToolsAfterSubmit: true,
            },
          },
          {
            id: 't2-independent',
            promptIncludes: 'Task: T2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T2 completed independently',
              writeFiles: {
                'outputs/t2-ok.txt': 'independent-ok\n',
              },
              artifacts: [
                {
                  kind: 'file',
                  title: 'T2 Output',
                  relPath: 'outputs/t2-ok.txt',
                },
              ],
            },
          },
        ],
      },
    });

    const iterationId = 'iter-c5c-rework';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Bounded rework integration',
      tasks: [
        {
          id: 'T1',
          title: 'Build parser',
          description: 'Produce outputs/t1-v1.txt and fix findings on rework.',
        },
        {
          id: 'T2',
          title: 'Independent branch',
          description: 'Produce outputs/t2-ok.txt regardless of T1.',
        },
      ],
    });

    // Bound rework to 1 and disable manager so 2nd rejection blocks T1 directly.
    await h.callIteration('iteration.rework.policy.set', {
      iterationId,
      maxReworks: 1,
      maxManagerInterventions: 0,
      actor: 'owner-1',
    });

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    const cardsAfterStartup = h.platform().cards.length;

    // Seed worker role candidate and dispatch config so rework can dispatch without human prompts.
    {
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
        DatabaseSync: new (file: string) => {
          prepare(sql: string): { run(...params: unknown[]): unknown };
          close(): void;
        };
      };
      const db = new DatabaseSync(h.iterationDbPath);
      try {
        db.prepare(
          `INSERT INTO iteration_roles (iteration_id, role, ordinal, agent_id, model, thinking) VALUES (?, 'worker', 1, 'worker-a', '', '')`
        ).run(iterationId);
      } finally {
        db.close();
      }
    }
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId,
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
    });

    // 1. Initial T1 attempt succeeds.
    const startT1 = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T1',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });
    await waitFor(
      async () => {
        const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'T1',
          attemptNo: startT1.session.attemptNo,
        });
        return s.state === 'succeeded' ? s : false;
      },
      { timeoutMs: 20_000, intervalMs: 100, label: 'T1 initial attempt succeeded' }
    );

    // 2. First verification rejection triggers rework reusing the existing worker topic.
    interface ReworkHandleView {
      readonly action: string;
      readonly deduplicated?: boolean;
      readonly reusedSession?: boolean;
      readonly reworkCount: number;
      readonly attemptNo?: number;
      readonly topicId?: string;
      readonly blockReport?: {
        readonly stuckOn: string;
        readonly tried: readonly { readonly kind: string; readonly number: number }[];
        readonly decisionNeeded: string;
      };
    }
    const rw1 = await h.callIteration<ReworkHandleView>('iteration.rework.handle', {
      iterationId,
      taskId: 'T1',
      triggerKey: 'verify:T1:v1',
      source: 'verification_rejected',
      attemptNo: startT1.session.attemptNo,
      verificationNo: 1,
      summary: 'Edge-case verification failed',
      reason: 'Parser crashed on empty input',
      findings: ['empty input panics in parseHeader'],
      evidence: [{ kind: 'command', ref: 'go test ./parser', summary: 'FAIL TestEmptyInput' }],
      actor: 'reviewer-1',
    });
    expect(rw1.action).toBe('rework');
    expect(rw1.deduplicated ?? false).toBe(false);
    expect(rw1.reusedSession).toBe(true);
    expect(rw1.topicId).toBe(startT1.session.topicId);
    expect(rw1.attemptNo).toBe(2);
    expect(rw1.reworkCount).toBe(1);

    // Wait for rework attempt #2 to submit via real MCP on the reused topic.
    const t1ReworkDone = await waitFor(
      async () => {
        const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'T1',
          attemptNo: 2,
        });
        return s.state === 'succeeded' ? s : false;
      },
      {
        timeoutMs: 20_000,
        intervalMs: 100,
        label: 'T1 rework attempt #2 succeeded on reused topic',
        diagnose: () => JSON.stringify({ trace: h.readTrace() }),
      }
    );
    expect(t1ReworkDone.topicId).toBe(startT1.session.topicId);
    expect(t1ReworkDone.receiptSummary).toBe('T1 fixed edge case after rework');
    expect(fs.readFileSync(path.join(h.workDir, 'outputs/t1-v2.txt'), 'utf8')).toBe('fixed-v2\n');

    // 3. Duplicate triggerKey is idempotent and does not double-count.
    const rw1Dup = await h.callIteration<ReworkHandleView>('iteration.rework.handle', {
      iterationId,
      taskId: 'T1',
      triggerKey: 'verify:T1:v1',
      source: 'verification_rejected',
      summary: 'Duplicate event',
      actor: 'reviewer-1',
    });
    expect(rw1Dup.deduplicated).toBe(true);
    expect(rw1Dup.reworkCount).toBe(1);

    // 4. Second rejection exhausts limit (maxReworks=1, maxManagerInterventions=0) -> structured block report on T1.
    const rw2 = await h.callIteration<ReworkHandleView>('iteration.rework.handle', {
      iterationId,
      taskId: 'T1',
      triggerKey: 'verify:T1:v2',
      source: 'verification_rejected',
      attemptNo: 2,
      verificationNo: 2,
      summary: 'Still fails spec check',
      reason: 'Spec ambiguity on trailing whitespace',
      actor: 'reviewer-1',
    });
    expect(rw2.action).toBe('blocked_human');
    expect(rw2.blockReport?.stuckOn).toContain('Spec ambiguity');
    expect(rw2.blockReport?.tried.length).toBeGreaterThanOrEqual(1);
    expect(rw2.blockReport?.decisionNeeded).toBeTruthy();

    // 5. Independent branch T2 is unaffected by T1 being blocked and completes with 0 confirmation cards.
    const startT2 = await h.callIteration<StartAttemptView>('iteration.execution.start', {
      iterationId,
      taskId: 'T2',
      agentId: 'worker-a',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
    });
    const t2Done = await waitFor(
      async () => {
        const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'T2',
          attemptNo: startT2.session.attemptNo,
        });
        return s.state === 'succeeded' ? s : false;
      },
      { timeoutMs: 20_000, intervalMs: 100, label: 'T2 succeeded while T1 is blocked' }
    );
    expect(t2Done.receiptSummary).toBe('T2 completed independently');
    expect(h.platform().confirmationCards(cardsAfterStartup)).toHaveLength(0);
  });

  it('runs two tasks in a real git repo from dispatch to pre-merge checks and atomic landing with 0 clicks and untouched user checkout (I26)', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 'land-t1',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T1 committed outputs/t1.txt',
              writeFiles: {
                'outputs/t1.txt': 'landed-from-T1\n',
              },
              gitCommitMessage: 'feat: T1 output',
              artifacts: [
                {
                  kind: 'file',
                  title: 'T1 Output',
                  relPath: 'outputs/t1.txt',
                },
              ],
            },
          },
          {
            id: 'land-t2',
            promptIncludes: 'Task: T2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T2 committed outputs/t2.txt',
              writeFiles: {
                'outputs/t2.txt': 'landed-from-T2\n',
              },
              gitCommitMessage: 'feat: T2 output',
              artifacts: [
                {
                  kind: 'file',
                  title: 'T2 Output',
                  relPath: 'outputs/t2.txt',
                },
              ],
            },
          },
        ],
      },
    });

    const repoDir = path.join(h.workDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();

    // Initialize real git repo on branch main with a dirty uncommitted user file.
    git('init', '-b', 'main');
    git('config', 'user.email', 'owner@example.com');
    git('config', 'user.name', 'Repo Owner');
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'base-line\n', 'utf8');
    git('add', 'shared.txt');
    git('commit', '-m', 'init');
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'user-uncommitted-edit\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'scratch.txt'), 'untracked-user-note\n', 'utf8');

    const iterationId = 'iter-i26-landing';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Two-task real git landing',
      direction: 'Dispatch two tasks in isolated worktrees, run pre-merge checks, and land onto main',
      tasks: [
        {
          id: 'T1',
          title: 'Write T1 output',
          description: 'Commit outputs/t1.txt in isolated worktree.',
          acceptanceCriteria: 'outputs/t1.txt landed on main.',
        },
        {
          id: 'T2',
          title: 'Write T2 output',
          description: 'Commit outputs/t2.txt in isolated worktree.',
          acceptanceCriteria: 'outputs/t2.txt landed on main.',
        },
      ],
      edges: [{ taskId: 'T2', dependsOnTaskId: 'T1' }],
    });

    const proposed = await h.callIteration<{ version: { versionNo: number }; requiresHuman: boolean }>(
      'iteration.plan.propose',
      { iterationId, createdBy: 'owner-1', eventId: 'evt-i26-propose' }
    );
    if (proposed.requiresHuman) {
      await h.callIteration('iteration.plan.approve', {
        iterationId,
        versionNo: proposed.version.versionNo,
        humanActor: 'owner-1',
        eventId: 'evt-i26-approve',
      });
    }

    // Approve ONE startup grant including approved commands and target branch `main`.
    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [repoDir],
      agents: ['worker-a'],
      purposes: ['work'],
      commands: {
        prepare: ['echo prep-ok'],
        check: ['test -f shared.txt'],
        post: ['echo post-ok'],
      },
      git: {
        targetBranches: ['main'],
      },
    });
    const cardsAfterStartup = h.platform().cards.length;

    await h.callIteration('iteration.landing.config.set', {
      iterationId,
      host: 'local',
      repoRoot: repoDir,
      targetRef: 'main',
      grantId: grant.grantId,
      prepareCommands: ['echo prep-ok'],
      checkCommands: ['test -f shared.txt'],
      postCommands: ['echo post-ok'],
    });
    await h.callIteration('iteration.verification.policy.set', {
      iterationId,
      mode: 'none',
      actor: 'human:owner-1',
      eventId: 'evt-i26-vpol',
    });
    await h.callIteration('iteration.acceptance.policy.set', {
      iterationId,
      mode: 'auto',
      actor: 'human:owner-1',
      eventId: 'evt-i26-policy',
    });

    for (const taskId of ['T1', 'T2'] as const) {
      const wt = await h.callIteration<{ worktreeAbs: string }>('iteration.worktree.create', {
        iterationId,
        taskId,
        attemptNo: 1,
        host: 'local',
        repoRoot: repoDir,
        baseRef: 'main',
      });
      expect(wt.worktreeAbs).toContain('.worktrees');

      const started = await h.callIteration<StartAttemptView>('iteration.execution.start', {
        iterationId,
        taskId,
        agentId: 'worker-a',
        cwd: wt.worktreeAbs,
        grantId: grant.grantId,
        scopeId: iterationId,
        purpose: 'work',
      });

      await waitFor(
        async () => {
          const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
            iterationId,
            taskId,
            attemptNo: started.session.attemptNo,
          });
          return s.state === 'succeeded' ? s : false;
        },
        {
          timeoutMs: 20_000,
          intervalMs: 100,
          label: `${taskId} attempt succeeded`,
          diagnose: () => JSON.stringify({ trace: h.readTrace(), cards: h.platform().cards }),
        }
      );

      await h.callIteration('iteration.verification.start', {
        iterationId,
        taskId,
      });
      const acc = await waitFor(
        async () => {
          try {
            const rec = await h.callIteration<{ status: string }>('iteration.acceptance.get', {
              iterationId,
              taskId,
            });
            return rec.status === 'accepted' ? rec : false;
          } catch {
            return false;
          }
        },
        {
          timeoutMs: 15_000,
          intervalMs: 100,
          label: `${taskId} auto-landed and accepted`,
        }
      );
      expect(acc.status).toBe('accepted');
    }

    // 0 confirmation cards after startup approval.
    expect(h.platform().confirmationCards(cardsAfterStartup)).toHaveLength(0);

    // Both commits landed on refs/heads/main.
    expect(git('show', 'refs/heads/main:outputs/t1.txt')).toBe('landed-from-T1');
    expect(git('show', 'refs/heads/main:outputs/t2.txt')).toBe('landed-from-T2');

    // User's checkout directory and uncommitted changes remain untouched.
    expect(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8')).toBe('user-uncommitted-edit\n');
    expect(fs.readFileSync(path.join(repoDir, 'scratch.txt'), 'utf8')).toBe('untracked-user-note\n');

    // Landing audit records show both tasks landed and no leftover merge worktrees.
    const landed = await h.callIteration<{ runs: Array<{ taskId: string; state: string }> }>(
      'iteration.landing.list',
      { iterationId }
    );
    expect(landed.runs.filter((r) => r.state === 'landed').map((r) => r.taskId).sort()).toEqual(['T1', 'T2']);
    const wtDir = path.join(repoDir, '.worktrees');
    const leftoverMerge = fs.existsSync(wtDir)
      ? fs.readdirSync(wtDir).filter((name) => name.startsWith('iter-merge-'))
      : [];
    expect(leftoverMerge).toEqual([]);
  }, 60_000);
});
