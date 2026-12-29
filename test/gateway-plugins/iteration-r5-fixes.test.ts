/**
 * R5 Regression Integration Tests (Scope Globs, Trigger Catch-Up, Retrospective Wiring).
 *
 * Real fleetherd Daemon + compiled `plugins/iteration/bin/iteration` + scripted ACP agents:
 * 1. Forbidden scope `secrets/**` blocks matching exploration candidates (`pending_approval`)
 *    while allowing in-scope candidates to proceed.
 * 2. Gateway downtime spanning 2 cron slots catches up exactly once on restart (0 duplicates).
 * 3. Completing 10 checklist tasks automatically triggers a `completed_count` retrospective
 *    using the unified startup scope grant with 0 confirmation cards, and skips when nothing is new.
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

interface TaskRow {
  readonly id: string;
  readonly status: string;
  readonly source: string;
}

interface RetroRunView {
  readonly iterationId: string;
  readonly runNo: number;
  readonly state: string;
  readonly triggerReasonsJson?: string;
}

interface StoredTriggersFile {
  readonly version?: number;
  readonly triggers?: Array<{
    key: string;
    createdAt: number;
    updatedAt: number;
    lastPlannedAt?: number;
    fireCount: number;
  }>;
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

async function createViewCaller(
  h: IterationTestHarness
): Promise<<T>(method: string, params?: unknown) => Promise<T>> {
  const viewMgr = h.daemon().gatewayPlugins()!.views();
  const sessionKey = 'r5-owner-session';
  const opened = await viewMgr.open({
    plugin: 'iteration',
    view: 'iterations',
    sessionKey,
  });
  if (!opened.ok) {
    throw new Error(`views.open failed (${opened.code}): ${opened.error}`);
  }
  return async <T>(method: string, params?: unknown): Promise<T> => {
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
}

function readTasks(dbPath: string, iterationId: string): TaskRow[] {
  const db = new DatabaseSync(dbPath);
  try {
    return db
      .prepare(`SELECT id, status, source FROM tasks WHERE iteration_id = ? ORDER BY seq, id`)
      .all(iterationId) as unknown as TaskRow[];
  } finally {
    db.close();
  }
}

describe('R5 regression integration (scope globs, trigger catch-up, retrospective triggers)', () => {
  it('blocks exploration candidate matching forbidden scope secrets/** while running in-scope work', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'manager-a'],
      initialScenario: {
        rules: [
          {
            id: 'explore-propose',
            promptIncludes: 'propose_exploration',
            action: {
              type: 'submit_result',
              toolName: 'iteration_propose_exploration',
              summary: 'Proposed two exploration candidates',
              toolArgs: {
                summary: 'Found secret config and docs task',
                candidatesJson: JSON.stringify([
                  {
                    id: 'X1',
                    title: 'Rotate API secret',
                    description: 'Touch secrets/api.key',
                    acceptanceCriteria: 'Done',
                    scope: 'secrets/api.key',
                    dedupKey: 'r5-secret-1',
                  },
                  {
                    id: 'X2',
                    title: 'Update docs note',
                    description: 'Touch src/notes/ok.md',
                    acceptanceCriteria: 'Done',
                    scope: 'src/notes/ok.md',
                    dedupKey: 'r5-note-1',
                  },
                ]),
              },
            },
          },
          {
            id: 'worker-done',
            promptIncludes: 'Task:',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'Completed in-scope task',
            },
          },
        ],
      },
    });

    const callView = await createViewCaller(h);
    const started = await callView<{ iterationId: string; status: string }>('ui.create.start', {
      template: 'explore',
      title: 'R5 Forbidden Glob',
      direction: 'Audit files without touching secrets',
      host: 'local',
      directory: h.workDir,
      workspaceMode: 'shared',
      maxConcurrency: 1,
      verificationMode: 'none',
      acceptanceMode: 'auto',
      planReviewMode: 'auto',
      timezone: 'UTC',
      roles: {
        worker: [{ agentId: 'worker-a' }],
        reviewer: [],
        manager: [{ agentId: 'manager-a' }],
      },
      sources: {
        manual: true,
        explore: true,
        exploreMinReadyTasks: 1,
        exploreBatchSize: 2,
        exploreForbiddenScopes: ['secrets/**'],
      },
      stop: {
        whenExploreExhausted: true,
        exploreMaxEmptyPasses: 1,
        whenLimitsReached: true,
        onNewTaskAfterStop: 'queue_pending',
      },
    });
    expect(started.status).toBe('running');

    await waitFor(
      async () => {
        const tasks = readTasks(h.iterationDbPath, started.iterationId);
        const x1 = tasks.find((t) => t.id === 'X1');
        const x2 = tasks.find((t) => t.id === 'X2');
        return x1?.status === 'pending_approval' &&
          (x2?.status === 'queued' || x2?.status === 'running' || x2?.status === 'accepted')
          ? tasks
          : null;
      },
      {
        timeoutMs: 15_000,
        label: 'X1 blocked in pending_approval and X2 queued/accepted',
        diagnose: () =>
          JSON.stringify({
            tasks: readTasks(h.iterationDbPath, started.iterationId),
            trace: h.readTrace(),
            logs: h.daemon().gatewayPlugins()?.recentLogs('iteration', 30),
          }),
      }
    );

    const workerPrompts = h
      .readTrace()
      .filter((e) => e.agentId === 'worker-a' && e.event === 'prompt_received');
    expect(workerPrompts.some((e) => String(e.prompt ?? '').includes('X1'))).toBe(false);
    expect(h.platform().cards).toHaveLength(0);
  });

  it('catches up exactly once when gateway downtime spans two hourly cron slots', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 'worker-sched-ok',
            promptIncludes: 'Task:',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'Scheduled task finished',
            },
          },
        ],
      },
    });

    const callView = await createViewCaller(h);
    const started = await callView<{ iterationId: string; status: string }>('ui.create.start', {
      template: 'daemon',
      title: 'R5 Cron Catch-Up',
      direction: 'Run hourly health check',
      host: 'local',
      directory: h.workDir,
      workspaceMode: 'shared',
      maxConcurrency: 1,
      verificationMode: 'none',
      acceptanceMode: 'auto',
      planReviewMode: 'auto',
      timezone: 'UTC',
      roles: {
        worker: [{ agentId: 'worker-a' }],
        reviewer: [],
        manager: [],
      },
      sources: { manual: true, schedule: true },
      stop: { whenLimitsReached: true, sleepWhenIdle: true, onNewTaskAfterStop: 'reopen' },
      scheduleRules: [
        {
          id: 'hourly-ping',
          mode: 'enqueue_task',
          cron: '0 * * * *',
          tz: 'UTC',
          taskTitle: 'Hourly ping',
        },
      ],
    });
    expect(started.status).toBe('running');

    const triggersFile = path.join(h.configDir, 'plugin-triggers.json');
    await waitFor(
      async () => {
        if (!fs.existsSync(triggersFile)) return null;
        const data = JSON.parse(fs.readFileSync(triggersFile, 'utf8')) as StoredTriggersFile;
        return data.triggers?.find((t) => t.key.includes('hourly-ping')) ?? null;
      },
      { timeoutMs: 10_000, label: 'hourly-ping trigger persisted' }
    );

    // Simulate gateway downtime spanning two top-of-hour slots (~2h10m ago, inside 1h+ grace for the latest slot).
    const now = Date.now();
    const lastHour = Math.floor(now / 3_600_000) * 3_600_000;
    const twoSlotsBeforeLast = lastHour - 2 * 3_600_000 + 60_000;
    const stored = JSON.parse(fs.readFileSync(triggersFile, 'utf8')) as StoredTriggersFile;
    for (const trig of stored.triggers ?? []) {
      if (trig.key.includes('hourly-ping')) {
        trig.createdAt = twoSlotsBeforeLast;
        trig.updatedAt = twoSlotsBeforeLast;
        trig.lastPlannedAt = twoSlotsBeforeLast;
        trig.fireCount = 0;
      }
    }
    fs.writeFileSync(triggersFile, JSON.stringify(stored, null, 2));

    await h.restartGateway();

    await waitFor(
      async () => {
        const tasks = readTasks(h.iterationDbPath, started.iterationId).filter(
          (t) => t.source === 'schedule'
        );
        return tasks.length >= 1 && tasks[0]?.status === 'accepted' ? tasks : null;
      },
      {
        timeoutMs: 15_000,
        label: 'catch-up scheduled task accepted after gateway restart',
        diagnose: () =>
          JSON.stringify({
            tasks: readTasks(h.iterationDbPath, started.iterationId),
            triggers: fs.existsSync(triggersFile) ? fs.readFileSync(triggersFile, 'utf8') : null,
            logs: h.daemon().gatewayPlugins()?.recentLogs('iteration', 30),
          }),
      }
    );

    // Wait briefly to ensure no second duplicate catch-up task is enqueued.
    await new Promise((r) => setTimeout(r, 500));
    const scheduledTasks = readTasks(h.iterationDbPath, started.iterationId).filter(
      (t) => t.source === 'schedule'
    );
    expect(scheduledTasks).toHaveLength(1);
    const afterFile = JSON.parse(fs.readFileSync(triggersFile, 'utf8')) as StoredTriggersFile;
    const trigAfter = afterFile.triggers?.find((t) => t.key.includes('hourly-ping'));
    expect(trigAfter?.fireCount).toBe(1);
    expect(h.platform().cards).toHaveLength(0);
  });

  it(
    'automatically triggers completed_count retrospective at 10 accepted tasks with 0 cards and skips when unchanged',
    { timeout: 90_000 },
    async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'manager-a'],
      initialScenario: {
        rules: [
          {
            id: 'retro-submit',
            promptIncludes: 'Iteration Retrospective (#1)',
            action: {
              type: 'submit_result',
              toolName: 'iteration_submit_retrospective',
              summary: 'Retro #1 submitted',
              toolArgs: {
                summary: 'Ten tasks completed smoothly.',
                accomplishedJson: JSON.stringify(['Finished T1..T10']),
                blockersJson: JSON.stringify([]),
                decisionsJson: JSON.stringify([]),
                nextStepsJson: JSON.stringify(['Continue']),
                inputTokens: 120,
                outputTokens: 60,
              },
            },
          },
          {
            id: 'worker-checklist-ok',
            promptIncludes: 'Task:',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'Checklist item done',
            },
          },
        ],
      },
    });

    const callView = await createViewCaller(h);
    const checklistText = Array.from({ length: 10 }, (_, i) => `T${i + 1}: item ${i + 1}`).join('\n');
    const started = await callView<{ iterationId: string; status: string }>('ui.create.start', {
      template: 'checklist',
      title: 'R5 Ten-Task Retro',
      direction: 'Complete 10 checklist items and trigger retrospective',
      host: 'local',
      directory: h.workDir,
      workspaceMode: 'shared',
      maxConcurrency: 1,
      verificationMode: 'none',
      acceptanceMode: 'auto',
      planReviewMode: 'auto',
      timezone: 'UTC',
      checklistText,
      roles: {
        worker: [{ agentId: 'worker-a' }],
        reviewer: [],
        manager: [{ agentId: 'manager-a' }],
      },
    });
    expect(started.status).toBe('running');

    const latest = await waitFor(
      async () => {
        const res = await h.callIteration<{ run: RetroRunView | null }>(
          'iteration.retrospective.latest',
          { iterationId: started.iterationId }
        );
        return res.run?.state === 'completed' ? res.run : null;
      },
      {
        timeoutMs: 60_000,
        label: 'retrospective #1 auto-triggered and completed at 10 tasks',
        diagnose: async () =>
          JSON.stringify({
            tasks: readTasks(h.iterationDbPath, started.iterationId),
            latest: await h.callIteration('iteration.retrospective.latest', {
              iterationId: started.iterationId,
            }),
            logs: h.daemon().gatewayPlugins()?.recentLogs('iteration', 30),
          }),
      }
    );

    expect(latest.runNo).toBe(1);
    expect(JSON.parse(latest.triggerReasonsJson ?? '[]')).toContain('completed_count');
    expect(h.platform().confirmationCards()).toHaveLength(0);

    const managerPromptsBefore = h
      .readTrace()
      .filter((e) => e.agentId === 'manager-a' && e.event === 'prompt_received').length;
    expect(managerPromptsBefore).toBe(1);

    // Triggering manually with nothing new must skip without calling manager-a again.
    const manualSkip = await callView<{
      result: { skipped: boolean; skipReason?: string };
    }>('ui.iteration.retrospective.trigger', { iterationId: started.iterationId });
    expect(manualSkip.result.skipped).toBe(true);
    expect(['nothing_new', 'iteration_completed']).toContain(manualSkip.result.skipReason);

    const managerPromptsAfter = h
      .readTrace()
      .filter((e) => e.agentId === 'manager-a' && e.event === 'prompt_received').length;
    expect(managerPromptsAfter).toBe(1);
  }
  );
});
