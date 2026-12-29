/**
 * Iteration Create-to-Start End-to-End Integration Test (D1b / I42).
 *
 * Verifies the real gateway `views.open` -> `ui.create.meta` -> `ui.create.parseChecklist`
 * -> `ui.create.preview` -> `ui.create.start` flow with gateway-minted single-use
 * approvalToken: clicking Start once authorizes the scope grant with 0 chat confirmation
 * cards and dispatches 2 checklist tasks to completion via the scripted ACP agent.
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

describe('Iteration D1b create-to-start integration (I42)', () => {
  it('creates a checklist iteration via webview Start with 0 confirmation cards and completes 2 tasks', async () => {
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
              summary: 'T1 finished via D1b one-click start',
              writeFiles: {
                'outputs/d1b-t1.txt': 'ok-t1\n',
              },
              artifacts: [
                { kind: 'file', title: 'T1 Output', relPath: 'outputs/d1b-t1.txt' },
              ],
            },
          },
          {
            id: 't2-submit',
            promptIncludes: 'Task: T2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T2 finished via D1b one-click start',
              writeFiles: {
                'outputs/d1b-t2.txt': 'ok-t2\n',
              },
              artifacts: [
                { kind: 'file', title: 'T2 Output', relPath: 'outputs/d1b-t2.txt' },
              ],
            },
          },
        ],
      },
    });

    const viewMgr = h.daemon().gatewayPlugins()!.views();
    const sessionKey = 'owner-web-session';

    const opened = await viewMgr.open({
      plugin: 'iteration',
      view: 'iterations',
      sessionKey,
    });
    if (!opened.ok) throw new Error(`views.open failed (${opened.code}): ${opened.error}`);
    expect(opened.ok).toBe(true);

    const callView = async <T>(method: string, params?: unknown): Promise<T> => {
      const res = await viewMgr.call({
        instance: opened.instance,
        sessionKey,
        method,
        params,
      });
      if (!res.ok) {
        throw new Error(`view call ${method} failed (${res.code}): ${res.error}`);
      }
      return res.result as T;
    };

    // 1. Meta lists available gateway agent and 4 template slots (only checklist enabled).
    const meta = await callView<{
      agents: { agentId: string }[];
      agentsAvailable: boolean;
      templates: { id: string; enabled: boolean; comingSoon: boolean }[];
    }>('ui.create.meta');
    expect(meta.agentsAvailable).toBe(true);
    expect(meta.agents.some((a) => a.agentId === 'worker-a')).toBe(true);
    expect(meta.templates).toHaveLength(4);
    expect(meta.templates[0]).toMatchObject({ id: 'checklist', enabled: true, comingSoon: false });
    expect(meta.templates.every((t) => t.enabled && !t.comingSoon)).toBe(true);

    // 2. Parse checklist reports line-numbered error on bad line.
    const badParse = await callView<{
      valid: boolean;
      errors: { line: number; code: string }[];
    }>('ui.create.parseChecklist', {
      text: 'T1: Valid\nT2: Missing dep -> T99',
    });
    expect(badParse.valid).toBe(false);
    expect(badParse.errors[0]).toMatchObject({ line: 2, code: 'missing_dependency' });

    // 3. Invalid start is rejected cleanly without creating iterations or confirmation cards.
    const badStart = await viewMgr.call({
      instance: opened.instance,
      sessionKey,
      method: 'ui.create.start',
      params: { template: 'checklist', title: '', directory: h.workDir },
    });
    expect(badStart.ok).toBe(false);
    expect(h.platform().cards).toHaveLength(0);

    // 4. Preview & one-click Start for a 2-task checklist (no manager required).
    const draftPayload = {
      template: 'checklist',
      title: 'D1b E2E Checklist',
      direction: 'Verify one-click start with zero confirmation cards',
      host: 'local',
      directory: h.workDir,
      workspaceMode: 'shared',
      workspaceAllowParallel: true,
      workspaceAckConflictRisk: true,
      targetBranch: 'main',
      checklistText: 'T1: Produce first output\nT2: Produce second output',
      roles: {
        worker: [{ agentId: 'worker-a' }],
        reviewer: [],
        manager: [],
      },
      maxConcurrency: 2,
      verificationMode: 'none',
      acceptanceMode: 'auto',
      planReviewMode: 'first_review',
      commands: { prepare: [], check: [], post: [] },
      workerDailyTokenLimit: 0,
      managerDailyTokenLimit: 0,
    };

    const preview = await callView<{ valid: boolean; summary: { taskCount: number } }>(
      'ui.create.preview',
      draftPayload
    );
    expect(preview.valid).toBe(true);
    expect(preview.summary.taskCount).toBe(2);

    const started = await callView<{
      iterationId: string;
      grantId: string;
      status: string;
      taskCount: number;
      dispatchedCount: number;
    }>('ui.create.start', draftPayload);

    expect(started.iterationId).toBeTruthy();
    expect(started.grantId).toBeTruthy();
    expect(started.status).toBe('running');
    expect(started.taskCount).toBe(2);
    expect(started.dispatchedCount).toBe(2);

    // 5. Wait for both tasks' scripted ACP agents to write outputs & submit results.
    const t1Path = path.join(h.workDir, 'outputs/d1b-t1.txt');
    const t2Path = path.join(h.workDir, 'outputs/d1b-t2.txt');
    await waitFor(
      () => fs.existsSync(t1Path) && fs.existsSync(t2Path),
      { timeoutMs: 30_000, intervalMs: 100, label: 'both T1 and T2 outputs written' }
    );

    await waitFor(
      async () => {
        const [s1, s2] = await Promise.all([
          h.callIteration<{ state: string; receiptId?: string }>('iteration.execution.get', {
            iterationId: started.iterationId,
            taskId: 'T1',
            attemptNo: 1,
          }),
          h.callIteration<{ state: string; receiptId?: string }>('iteration.execution.get', {
            iterationId: started.iterationId,
            taskId: 'T2',
            attemptNo: 1,
          }),
        ]);
        return (
          s1.state === 'succeeded' &&
          Boolean(s1.receiptId) &&
          s2.state === 'succeeded' &&
          Boolean(s2.receiptId)
        );
      },
      { timeoutMs: 30_000, intervalMs: 150, label: 'both T1 and T2 execution sessions finished with receipts' }
    );

    // 6. Zero chat confirmation cards throughout the entire flow!
    expect(h.platform().confirmationCards()).toHaveLength(0);

    // 7. Header endpoint reflects natural checklist completion after both tasks are accepted.
    await waitFor(
      async () => {
        const hdr = await callView<{
          iteration: { id: string; title: string; status: string; totalCount: number };
        }>('ui.iteration.header', { iterationId: started.iterationId });
        return hdr.iteration.status === 'completed';
      },
      { timeoutMs: 15_000, intervalMs: 150, label: 'checklist header reflects completed status' }
    );
    const header = await callView<{
      iteration: { id: string; title: string; status: string; totalCount: number };
    }>('ui.iteration.header', { iterationId: started.iterationId });
    expect(header.iteration).toMatchObject({
      id: started.iterationId,
      title: 'D1b E2E Checklist',
      status: 'completed',
      totalCount: 2,
    });
  }, 60_000);
});
