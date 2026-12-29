/**
 * Iteration Workspace Modes Integration Tests (C8a — I17 shared_dir & I18 isolated_dir).
 *
 * Prerequisites (build locally for host arch — never offload cross-arch):
 *   OFFLOAD=0 node plugins/iteration/build.mjs --native
 *
 * Run locally:
 *   OFFLOAD=0 npx vitest run test/gateway-plugins/iteration-workspaces-integration.test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  readonly cwd?: string;
  readonly state: string;
  readonly receiptSummary?: string;
}

interface WakeResultView {
  readonly dispatched?: readonly {
    readonly attemptNo: number;
    readonly claim: { readonly taskId: string };
  }[];
  readonly blocked?: readonly {
    readonly gate: string;
    readonly code: string;
  }[];
}

interface WorkspaceDiffView {
  readonly hasChanges: boolean;
  readonly added?: readonly { readonly relPath: string }[];
  readonly modified?: readonly { readonly relPath: string }[];
  readonly deleted?: readonly { readonly relPath: string }[];
  readonly summary: string;
}

interface RejectionNoticeView {
  readonly writesRetained: boolean;
  readonly notice: string;
  readonly diff?: WorkspaceDiffView;
}

interface WorkspaceRecordView {
  readonly iterationId: string;
  readonly taskId: string;
  readonly attemptNo: number;
  readonly mode: string;
  readonly workDirRel?: string;
  readonly workDirAbs: string;
  readonly status: string;
  readonly preservedDirRel?: string;
}

interface ArtifactVerifyView {
  readonly status: string;
  readonly needsRepair: boolean;
}

interface ArtifactRecordView {
  readonly refId: string;
  readonly taskId: string;
  readonly relPath: string;
  readonly digest: string;
}

interface NonGitLandingRunView {
  readonly status: string;
  readonly preservedCount: number;
  readonly preservedDirRel?: string;
  readonly cleanedIsolated: boolean;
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

function seedWorkerRole(dbPath: string, iterationId: string, agentId: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO iteration_roles (iteration_id, role, ordinal, agent_id, model, thinking)
       VALUES (?, 'worker', 0, ?, '', '')`
    ).run(iterationId, agentId);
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

async function waitForTaskSucceeded(
  h: IterationTestHarness,
  iterationId: string,
  taskId: string,
  label: string
): Promise<AttemptSessionView> {
  return waitFor(
    async () => {
      const s = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
        iterationId,
        taskId,
        attemptNo: 1,
      }).catch(() => undefined);
      return s?.state === 'succeeded' ? s : false;
    },
    { timeoutMs: 25_000, intervalMs: 100, label }
  );
}

describe('Iteration plugin workspace modes integration (C8a — I17 & I18)', () => {
  it('I17 shared_dir: serializes by default in a non-git dir, injects in-place notice, records diff & rejection notice, and preserves ownership across restart', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 's1-slow-inplace',
            promptIncludes: 'Task: S1',
            action: {
              type: 'slow',
              delayMs: 400,
              then: {
                type: 'submit_result',
                status: 'succeeded',
                summary: 'S1 updated existing.txt and added outputs/s1.txt',
                writeFiles: {
                  'existing.txt': 'modified-by-S1\n',
                  'outputs/s1.txt': 'new-file-from-S1\n',
                },
                artifacts: [
                  { kind: 'file', title: 'S1 Output', relPath: 'outputs/s1.txt' },
                ],
              },
            },
          },
          {
            id: 's2-inplace',
            promptIncludes: 'Task: S2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'S2 finished after S1',
              writeFiles: {
                'outputs/s2.txt': 'output-from-S2\n',
              },
              artifacts: [
                { kind: 'file', title: 'S2 Output', relPath: 'outputs/s2.txt' },
              ],
            },
          },
        ],
      },
    });

    // Make h.workDir a genuine non-git shared directory with a pre-existing file.
    fs.rmSync(path.join(h.workDir, '.git'), { recursive: true, force: true });
    fs.writeFileSync(path.join(h.workDir, 'existing.txt'), 'original-content\n', 'utf8');

    const iterationId = 'iter-c8a-shared';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Shared directory integration',
      direction: 'Run S1 and S2 in a shared non-git directory',
      maxConcurrency: 2,
      tasks: [
        { id: 'S1', title: 'First shared task', description: 'Modify existing.txt in place.' },
        { id: 'S2', title: 'Second shared task', description: 'Write outputs/s2.txt in place.' },
      ],
    });
    seedWorkerRole(h.iterationDbPath, iterationId, 'worker-a');

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });

    await h.callIteration('iteration.workspace.policy.set', {
      iterationId,
      mode: 'shared_dir',
      host: 'local',
      baseRoot: h.workDir,
      actor: 'human:owner-1',
    });
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId,
      host: 'local',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
    });
    await approvePlan(h, iterationId);

    // approvePlan auto-wakes: even with maxConcurrency=2 and 2 ready tasks, shared_dir serializes to 1 active task (S1).
    await waitFor(
      async () => {
        const s1 = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'S1',
          attemptNo: 1,
        }).catch(() => undefined);
        return s1?.state === 'running' || s1?.state === 'opening' ? s1 : false;
      },
      { timeoutMs: 15_000, intervalMs: 50, label: 'S1 auto-dispatched after approvePlan' }
    );

    // Second wake while S1 is still running is blocked by shared_dir_serial_busy.
    const wakeWhileBusy = await h.callIteration<WakeResultView>('iteration.scheduler.wake', {
      iterationId,
      reason: 'check_serial_gate',
    });
    expect(wakeWhileBusy.dispatched ?? []).toHaveLength(0);
    expect(wakeWhileBusy.blocked?.some((b) => b.code === 'shared_dir_serial_busy')).toBe(true);

    // Wait for S1 to finish and S2 to backfill and finish automatically.
    await waitFor(
      async () => {
        const s2 = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'S2',
          attemptNo: 1,
        }).catch(() => undefined);
        return s2?.state === 'succeeded' ? s2 : false;
      },
      { timeoutMs: 25_000, intervalMs: 100, label: 'S2 completed after S1 in shared_dir' }
    );

    // Verify S1 received the in-place write notice in its prompt.
    const s1Prompt = h.readTrace().find(
      (e) => e.event === 'prompt_received' && String(e.prompt ?? '').includes('Task: S1')
    );
    expect(String(s1Prompt?.prompt ?? '')).toContain('shared_dir (in-place execution)');
    expect(String(s1Prompt?.prompt ?? '')).toContain('does not automatically roll back');

    // Compute baseline-vs-current diff for S1 (non-git).
    const diff = await h.callIteration<WorkspaceDiffView>('iteration.workspace.diff', {
      iterationId,
      taskId: 'S1',
      attemptNo: 1,
    });
    expect(diff.hasChanges).toBe(true);
    expect(diff.added?.some((f) => f.relPath === 'outputs/s1.txt')).toBe(true);
    expect(diff.modified?.some((f) => f.relPath === 'existing.txt')).toBe(true);

    // Rejection notice warns writes remain in place and attaches the diff.
    const rej = await h.callIteration<RejectionNoticeView>('iteration.workspace.rejection-notice', {
      iterationId,
      taskId: 'S1',
      attemptNo: 1,
      rejectReason: 'needs polish',
      actor: 'human:owner-1',
    });
    expect(rej.writesRetained).toBe(true);
    expect(rej.notice).toContain('NOT automatically rolled back');
    expect(rej.diff?.hasChanges).toBe(true);

    // Explicit human parallel opt-in succeeds with risk acknowledgement.
    const parallelPol = await h.callIteration<{ allowParallel: boolean; conflictRiskNotice: string }>(
      'iteration.workspace.policy.set',
      {
        iterationId,
        mode: 'shared_dir',
        host: 'local',
        baseRoot: h.workDir,
        allowParallel: true,
        ackConflictRisk: true,
        actor: 'human:owner-1',
      }
    );
    expect(parallelPol.allowParallel).toBe(true);
    expect(parallelPol.conflictRiskNotice).toContain('overwrite');

    // Restart plugin and verify directory ownership is still recognized.
    await h.restartPlugin();
    const ownerRes = await h.callIteration<{ owners: readonly WorkspaceRecordView[] }>(
      'iteration.workspace.owner',
      { host: 'local', dirPath: h.workDir }
    );
    expect(ownerRes.owners.some((o) => o.iterationId === iterationId && o.taskId === 'S1')).toBe(true);
  });

  it('I18 isolated_dir: runs parallel tasks without overwriting same-named outputs, preserves deliverables before safe cleanup, and passes refs downstream', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 'i1-submit',
            promptIncludes: 'Task: I1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'I1 wrote isolated report',
              writeFiles: {
                'outputs/report.txt': 'isolated-payload-I1\n',
              },
              artifacts: [
                { kind: 'file', title: 'I1 Report', relPath: 'outputs/report.txt' },
              ],
            },
          },
          {
            id: 'i2-submit',
            promptIncludes: 'Task: I2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'I2 wrote isolated report',
              writeFiles: {
                'outputs/report.txt': 'isolated-payload-I2\n',
              },
              artifacts: [
                { kind: 'file', title: 'I2 Report', relPath: 'outputs/report.txt' },
              ],
            },
          },
          {
            id: 'i3-submit',
            promptIncludes: 'Task: I3',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'I3 combined I1 and I2 by refId',
              writeFiles: {
                'outputs/combined.txt': 'combined-I1-I2\n',
              },
              artifacts: [
                { kind: 'file', title: 'Combined Report', relPath: 'outputs/combined.txt' },
              ],
            },
          },
        ],
      },
    });

    // User file in base root that cleanup must never touch.
    const userKeepPath = path.join(h.workDir, 'user-keep.txt');
    fs.writeFileSync(userKeepPath, 'user-owned-file\n', 'utf8');

    const iterationId = 'iter-c8a-isolated';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Isolated directory integration',
      direction: 'Run I1 and I2 in parallel isolated dirs then I3 consumes both by reference',
      maxConcurrency: 2,
      tasks: [
        { id: 'I1', title: 'Parallel isolated task 1', description: 'Produce outputs/report.txt' },
        { id: 'I2', title: 'Parallel isolated task 2', description: 'Produce outputs/report.txt' },
        { id: 'I3', title: 'Downstream synthesis', description: 'Consume I1 and I2 by refId' },
      ],
      edges: [
        { taskId: 'I3', dependsOnTaskId: 'I1' },
        { taskId: 'I3', dependsOnTaskId: 'I2' },
      ],
    });
    seedWorkerRole(h.iterationDbPath, iterationId, 'worker-a');
    await approvePlan(h, iterationId);

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });

    await h.callIteration('iteration.workspace.policy.set', {
      iterationId,
      mode: 'isolated_dir',
      host: 'local',
      baseRoot: h.workDir,
      actor: 'human:owner-1',
    });
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId,
      host: 'local',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
    });

    // config.set after approvePlan auto-wakes and dispatches BOTH I1 and I2 in parallel (no manual wake needed).
    await waitFor(
      async () => {
        const s1 = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'I1',
          attemptNo: 1,
        }).catch(() => undefined);
        const s2 = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'I2',
          attemptNo: 1,
        }).catch(() => undefined);
        return s1?.state === 'succeeded' && s2?.state === 'succeeded';
      },
      {
        timeoutMs: 25_000,
        intervalMs: 100,
        label: 'I1 and I2 succeeded in parallel isolated dirs',
        diagnose: async () => {
          const [st, ex, pol] = await Promise.all([
            h.callIteration('iteration.scheduler.status', { iterationId }).catch((e) => String(e)),
            h.callIteration('iteration.execution.list', { iterationId }).catch((e) => String(e)),
            h.callIteration('iteration.workspace.policy.get', { iterationId }).catch((e) => String(e)),
          ]);
          return JSON.stringify({ st, ex, pol });
        },
      }
    );

    const ws1 = await h.callIteration<WorkspaceRecordView>('iteration.workspace.get', {
      iterationId,
      taskId: 'I1',
      attemptNo: 1,
    });
    const ws2 = await h.callIteration<WorkspaceRecordView>('iteration.workspace.get', {
      iterationId,
      taskId: 'I2',
      attemptNo: 1,
    });
    expect(ws1.workDirAbs).not.toBe(ws2.workDirAbs);
    expect(ws1.workDirRel).toContain('.fleetherd-iter/tasks/');
    expect(ws2.workDirRel).toContain('.fleetherd-iter/tasks/');

    // Verify same-named artifacts have distinct digests (no overwrite).
    const list1 = await h.callIteration<{ artifacts: readonly ArtifactRecordView[] }>(
      'iteration.artifact.list',
      { iterationId, taskId: 'I1' }
    );
    const list2 = await h.callIteration<{ artifacts: readonly ArtifactRecordView[] }>(
      'iteration.artifact.list',
      { iterationId, taskId: 'I2' }
    );
    expect(list1.artifacts).toHaveLength(1);
    expect(list2.artifacts).toHaveLength(1);
    expect(list1.artifacts[0]?.digest).not.toBe(list2.artifacts[0]?.digest);

    // Preserve deliverables and clean up I1 temporary isolated directory.
    const cleanRes = await h.callIteration<{
      workspace: WorkspaceRecordView;
      removedFiles: number;
      removedDirs: number;
    }>('iteration.workspace.cleanup', {
      iterationId,
      taskId: 'I1',
      attemptNo: 1,
      actor: 'plugin:iteration',
    });
    expect(cleanRes.workspace.status).toBe('cleaned');
    expect(cleanRes.workspace.preservedDirRel).toContain('.fleetherd-iter/preserved/');
    expect(fs.existsSync(ws1.workDirAbs)).toBe(false);
    // User file and sibling I2 directory remain completely untouched.
    expect(fs.readFileSync(userKeepPath, 'utf8')).toBe('user-owned-file\n');
    expect(fs.existsSync(ws2.workDirAbs)).toBe(true);

    // Preserved deliverable remains readable and verified after temp dir removal.
    const verified = await h.callIteration<ArtifactVerifyView>('iteration.artifact.verify', {
      iterationId,
      refId: list1.artifacts[0]?.refId,
    });
    expect(verified.status).toBe('verified');
    expect(verified.needsRepair).toBe(false);

    // Mark I1 and I2 accepted and wake downstream I3: I3 receives prereq refs by refId.
    h.setTaskStatus(iterationId, 'I1', 'accepted');
    h.setTaskStatus(iterationId, 'I2', 'accepted');
    // The plugin's own sweep may get there first.
    await h.callIteration('iteration.scheduler.wake', { iterationId, reason: 'prereqs_accepted' });

    await waitFor(
      async () => {
        const s3 = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'I3',
          attemptNo: 1,
        }).catch(() => undefined);
        return s3?.state === 'succeeded' ? s3 : false;
      },
      { timeoutMs: 20_000, intervalMs: 100, label: 'I3 succeeded with prereq refs' }
    );

    const i3Prompt = h.readTrace().find(
      (e) => e.event === 'prompt_received' && String(e.prompt ?? '').includes('Task: I3')
    );
    expect(String(i3Prompt?.prompt ?? '')).toContain(list1.artifacts[0]?.refId ?? '');
    expect(String(i3Prompt?.prompt ?? '')).toContain(list2.artifacts[0]?.refId ?? '');

    // Restart plugin and verify directory ownership survives restart.
    await h.restartPlugin();
    const ownerI2 = await h.callIteration<{ owners: readonly WorkspaceRecordView[] }>(
      'iteration.workspace.owner',
      { host: 'local', dirPath: ws2.workDirAbs }
    );
    expect(ownerI2.owners.some((o) => o.iterationId === iterationId && o.taskId === 'I2')).toBe(true);
  });

  it('I18 reverse order: config.set before approvePlan also auto-wakes and dispatches parallel isolated tasks', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 'r1-submit',
            promptIncludes: 'Task: R1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'R1 done',
              writeFiles: { 'outputs/report.txt': 'reverse-R1\n' },
              artifacts: [{ kind: 'file', title: 'R1 Report', relPath: 'outputs/report.txt' }],
            },
          },
          {
            id: 'r2-submit',
            promptIncludes: 'Task: R2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'R2 done',
              writeFiles: { 'outputs/report.txt': 'reverse-R2\n' },
              artifacts: [{ kind: 'file', title: 'R2 Report', relPath: 'outputs/report.txt' }],
            },
          },
        ],
      },
    });

    const iterationId = 'iter-c8a-isolated-reverse';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Isolated directory reverse order',
      direction: 'Configure policy and scheduler first, then approvePlan auto-wakes R1 and R2',
      maxConcurrency: 2,
      tasks: [
        { id: 'R1', title: 'Reverse isolated task 1', description: 'Produce outputs/report.txt' },
        { id: 'R2', title: 'Reverse isolated task 2', description: 'Produce outputs/report.txt' },
      ],
    });
    seedWorkerRole(h.iterationDbPath, iterationId, 'worker-a');

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    const cardsAfterGrant = h.platform().cards.length;

    await h.callIteration('iteration.workspace.policy.set', {
      iterationId,
      mode: 'isolated_dir',
      host: 'local',
      baseRoot: h.workDir,
      actor: 'human:owner-1',
    });
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId,
      host: 'local',
      cwd: h.workDir,
      grantId: grant.grantId,
      scopeId: iterationId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
    });
    // Plan is not approved yet, so 0 tasks dispatched so far.
    const beforeApprove = await h.callIteration<{ sessions?: readonly AttemptSessionView[] }>(
      'iteration.execution.list',
      { iterationId }
    );
    expect(beforeApprove.sessions ?? []).toHaveLength(0);

    // Approving plan auto-wakes and dispatches BOTH R1 and R2 without manual wake.
    await approvePlan(h, iterationId);
    await waitFor(
      async () => {
        const s1 = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'R1',
          attemptNo: 1,
        }).catch(() => undefined);
        const s2 = await h.callIteration<AttemptSessionView>('iteration.execution.get', {
          iterationId,
          taskId: 'R2',
          attemptNo: 1,
        }).catch(() => undefined);
        return s1?.state === 'succeeded' && s2?.state === 'succeeded';
      },
      { timeoutMs: 25_000, intervalMs: 100, label: 'R1 and R2 auto-dispatched and succeeded after approvePlan' }
    );
    expect(h.platform().cards.length).toBe(cardsAfterGrant);
  });

  it('I27 C8c non-git isolated_dir: accepting N1 preserves deliverables, cleans temp dir, and auto-dispatches downstream N2 to completion', async () => {
    const outline = '# Outline\nSection A\n';
    const model = 'm'.repeat(600 * 1024); // more than the gateway reads or writes at once
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 'n1-submit',
            promptIncludes: 'Task: N1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'N1 drafted outline',
              writeFiles: { 'outputs/outline.md': outline, 'outputs/model.txt': model },
              artifacts: [
                { kind: 'file', title: 'Outline', relPath: 'outputs/outline.md' },
                { kind: 'file', title: 'Model', relPath: 'outputs/model.txt' },
              ],
            },
          },
          {
            id: 'n2-submit',
            promptIncludes: 'Task: N2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'N2 wrote chapter from N1 outline',
              copyFiles: { 'outputs/chapter.md': '.fleetherd-iter/inputs/N1/outputs/outline.md' },
              artifacts: [{ kind: 'file', title: 'Chapter 1', relPath: 'outputs/chapter.md' }],
            },
          },
        ],
      },
    });

    // Genuine non-git directory (no .git).
    fs.rmSync(path.join(h.workDir, '.git'), { recursive: true, force: true });

    const iterationId = 'iter-c8c-nongit-chain';
    h.seedIterationAndTasks({
      iterationId,
      title: 'Non-git isolated chain (C8c)',
      direction: 'Accept N1 in isolated_dir and auto-dispatch N2 to produce downstream output',
      maxConcurrency: 2,
      tasks: [
        { id: 'N1', title: 'Draft outline', description: 'Produce outputs/outline.md' },
        { id: 'N2', title: 'Write chapter', description: 'Use N1 outline to produce outputs/chapter.md' },
      ],
      edges: [{ taskId: 'N2', dependsOnTaskId: 'N1' }],
    });
    seedWorkerRole(h.iterationDbPath, iterationId, 'worker-a');

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    await h.callIteration('iteration.workspace.policy.set', { iterationId, mode: 'isolated_dir', host: 'local', baseRoot: h.workDir, actor: 'human:owner-1' });
    await h.callIteration('iteration.verification.policy.set', { iterationId, mode: 'none', actor: 'human:owner-1', eventId: 'evt-c8c-vpol' });
    await h.callIteration('iteration.acceptance.policy.set', { iterationId, mode: 'all_confirm', actor: 'human:owner-1', eventId: 'evt-c8c-apol' });
    await h.callIteration('iteration.scheduler.config.set', { iterationId, host: 'local', cwd: h.workDir, grantId: grant.grantId, scopeId: iterationId, purpose: 'work', approvedAgents: ['worker-a'] });
    await approvePlan(h, iterationId);

    // N1 auto-dispatches and succeeds; N2 stays blocked until N1 is accepted.
    await waitForTaskSucceeded(h, iterationId, 'N1', 'N1 succeeded in isolated_dir');
    await h.callIteration('iteration.verification.start', { iterationId, taskId: 'N1' });
    await waitFor(
      async () => {
        const rec = await h.callIteration<{ status: string }>('iteration.acceptance.get', {
          iterationId,
          taskId: 'N1',
        }).catch(() => undefined);
        return rec?.status === 'pending_human' ? rec : false;
      },
      { timeoutMs: 15_000, intervalMs: 100, label: 'N1 entered pending_human' }
    );
    const beforeAccept = await h.callIteration<{ sessions?: readonly AttemptSessionView[] }>('iteration.execution.list', { iterationId });
    expect(beforeAccept.sessions?.some((s) => s.taskId === 'N2')).toBe(false);

    const ws1 = await h.callIteration<WorkspaceRecordView>('iteration.workspace.get', { iterationId, taskId: 'N1', attemptNo: 1 });
    const n1Arts = await h.callIteration<{ artifacts: readonly ArtifactRecordView[] }>('iteration.artifact.list', { iterationId, taskId: 'N1' });
    expect(n1Arts.artifacts).toHaveLength(2);

    // Access taken back and given again in between: the directory was prepared under the grant that is gone.
    expect(h.daemon().gatewayPlugins()!.scopeGrants().revokeByHuman(grant.grantId)).toBe(true);
    await h.approveScopeGrantByClick({ scopeId: iterationId, roots: [h.workDir], agents: ['worker-a'], purposes: ['work'] });

    // Human accepts N1 -> C8c preserves deliverable, cleans temp dir, and auto-wakes N2 (no manual wake).
    const accepted = await h.callIteration<{ record: { status: string }; wokeScheduler?: boolean }>('iteration.acceptance.human.accept', {
      iterationId,
      taskId: 'N1',
      actor: 'human:owner-1',
      reason: 'outline approved',
      eventId: 'evt-c8c-accept-n1',
    });
    expect(accepted.record.status).toBe('accepted');
    expect(accepted.wokeScheduler).toBe(true);

    const landingRun = await h.callIteration<NonGitLandingRunView>('iteration.nongit.landing.get', { iterationId, taskId: 'N1', attemptNo: 1 });
    expect(landingRun.status).toBe('landed');
    expect(landingRun.preservedCount).toBe(2);
    expect(landingRun.cleanedIsolated).toBe(true);
    expect(fs.existsSync(ws1.workDirAbs)).toBe(false);

    for (const { refId } of n1Arts.artifacts) {
      const verified = await h.callIteration<ArtifactVerifyView>('iteration.artifact.verify', { iterationId, refId });
      expect(verified).toMatchObject({ status: 'verified', needsRepair: false });
    }

    // Downstream N2 auto-dispatches and produces its own deliverable in a separate isolated dir.
    await waitForTaskSucceeded(h, iterationId, 'N2', 'N2 auto-dispatched and succeeded after N1 accept');
    const ws2 = await h.callIteration<WorkspaceRecordView>('iteration.workspace.get', { iterationId, taskId: 'N2', attemptNo: 1 });
    expect(ws2.workDirAbs).not.toBe(ws1.workDirAbs);

    const n2Prompt = h.readTrace().find(
      (e) => e.event === 'prompt_received' && String(e.prompt ?? '').includes('Task: N2')
    );
    const brief = String(n2Prompt?.prompt ?? '');
    for (const { refId } of n1Arts.artifacts) expect(brief).toContain(refId);
    const kept = /\S+\/outputs\/model\.txt/.exec(brief.replaceAll(/[`'"()=,]/g, ' '))?.[0] ?? '';
    expect(fs.readFileSync(kept, 'utf8').length).toBe(model.length);

    const n2Arts = await h.callIteration<{ artifacts: readonly ArtifactRecordView[] }>('iteration.artifact.list', { iterationId, taskId: 'N2' });
    expect(n2Arts.artifacts).toHaveLength(1);
    const n2Verified = await h.callIteration<ArtifactVerifyView>('iteration.artifact.verify', { iterationId, refId: n2Arts.artifacts[0]?.refId });
    expect(n2Verified.status).toBe('verified');
    const chapter = path.join(ws2.workDirAbs, 'outputs/chapter.md');
    expect(fs.readFileSync(chapter, 'utf8')).toBe(outline);
  });
});
