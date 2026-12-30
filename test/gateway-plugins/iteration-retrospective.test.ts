/**
 * Iteration Periodic Retrospective Integration Tests (C9c / I39).
 *
 * Runs the real fleetherd Daemon + compiled `plugins/iteration/bin/iteration` +
 * scripted ACP manager agent to verify:
 * 1. Retrospective opens a real manager work session over the startup scope grant
 *    (0 extra confirmation cards), binds `iteration_submit_retrospective`, persists
 *    provenance-tagged memory via C9b, applies in-scope plan changes via C3a, and
 *    produces a concise 4-section report.
 * 2. Re-evaluating with nothing new skips with 0 extra manager invocations.
 * 3. Disabling retrospective prevents automatic calls even when thresholds are met.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

interface RetroTriggerView {
  readonly iterationId: string;
  readonly action: string;
  readonly skipped: boolean;
  readonly skipReason?: string;
  readonly runNo?: number;
  readonly topicId?: string;
  readonly triggerReasons?: readonly string[];
}

interface RetroRunView {
  readonly iterationId: string;
  readonly runNo: number;
  readonly state: string;
  readonly reportMarkdown: string;
  readonly planStatus: string;
  readonly planVersionNo?: number;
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

function seedRoles(
  dbPath: string,
  iterationId: string,
  roles: readonly { role: string; ordinal: number; agentId: string }[]
): void {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  try {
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

function insertTask(
  dbPath: string,
  iterationId: string,
  taskId: string,
  source: string,
  status: string,
  priority: number,
  seq: number
): void {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  const now = Date.now();
  try {
    db.prepare(
      `INSERT INTO tasks (
        iteration_id, id, title, description, acceptance_criteria, kind, source,
        priority, seq, status, created_at, updated_at
      ) VALUES (?, ?, ?, '', 'Tests pass', 'complete', ?, ?, ?, ?, ?, ?)`
    ).run(iterationId, taskId, `Task ${taskId}`, source, priority, seq, status, now, now);
  } finally {
    db.close();
  }
}

describe('iteration periodic retrospective (C9c / I39)', () => {
  it('runs a real manager retrospective via MCP tool, updates memory & plan, skips when unchanged, and respects disabled flag', async () => {
    const h = await bootHarness({
      agents: ['manager-agent', 'worker-agent'],
    });
    h.setScenario({
      rules: [
        {
          id: 'retro-submit',
          promptIncludes: 'Iteration Retrospective (#1)',
          action: {
            type: 'submit_result',
            toolName: 'iteration_submit_retrospective',
            summary: 'Retrospective #1 done',
            toolArgs: {
              summary: 'Merged duplicate task and captured fixture pitfall.',
              accomplishedJson: JSON.stringify(['Completed T1 and T2']),
              blockersJson: JSON.stringify(['None']),
              decisionsJson: JSON.stringify([]),
              nextStepsJson: JSON.stringify(['Run T3 next']),
              memoryUpdatesJson: JSON.stringify([
                {
                  key: 'e2e-pitfall',
                  category: 'experience',
                  title: 'E2E Pitfall',
                  content: 'Always isolate temp sqlite files.',
                  sourceNote: 'observed in T1',
                },
              ]),
              planChangesJson: JSON.stringify({
                summary: 'Drop obsolete T4 and boost T3',
                dropObsolete: [{ taskId: 'T4', reason: 'no longer needed' }],
                reprioritize: [{ taskId: 'T3', priority: 25 }],
              }),
            },
          },
        },
      ],
    });

    const iterId = 'iter-retro-e2e';
    h.seedIterationAndTasks({
      iterationId: iterId,
      title: 'Retro E2E',
      direction: 'Ship reliable backend',
      status: 'running',
      maxConcurrency: 1,
      tasks: [],
    });

    // Approve startup scope grant for manager + worker so retrospective runs with 0 confirmation cards.
    const grant = await h.approveScopeGrantByClick({
      scopeId: `iter:${iterId}`,
      roots: [h.workDir],
      agents: ['manager-agent', 'worker-agent'],
      purposes: ['work', 'plan'],
    });
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId: iterId,
      grantId: grant.grantId,
      scopeId: `iter:${iterId}`,
      purpose: 'work',
      approvedAgents: ['manager-agent', 'worker-agent'],
      cwd: h.workDir,
      platform: 'web',
      channel: 'main',
    });

    seedRoles(h.iterationDbPath, iterId, [
      { role: 'manager', ordinal: 0, agentId: 'manager-agent' },
    ]);

    // Seed tasks: 2 accepted (we'll set threshold=2), 2 queued (T3, T4).
    insertTask(h.iterationDbPath, iterId, 'T1', 'goal', 'accepted', 0, 1);
    insertTask(h.iterationDbPath, iterId, 'T2', 'goal', 'accepted', 0, 2);
    insertTask(h.iterationDbPath, iterId, 'T3', 'goal', 'queued', 5, 3);
    insertTask(h.iterationDbPath, iterId, 'T4', 'goal', 'queued', 1, 4);

    // Approve initial plan so in-scope retrospective changes auto-apply under first_review.
    const v1 = await h.callIteration<{ version: { versionNo: number } }>('iteration.plan.propose', {
      iterationId: iterId,
      createdBy: 'manager',
    });
    await h.callIteration('iteration.plan.approve', {
      iterationId: iterId,
      versionNo: v1.version.versionNo,
      humanActor: 'human',
    });

    // Configure completedThreshold = 2.
    await h.callIteration('iteration.retrospective.config.set', {
      iterationId: iterId,
      enabled: true,
      completedThreshold: 2,
    });

    // Evaluate -> should start retrospective #1 with 0 confirmation cards.
    const cardsBefore = h.platform().cards.length;
    const eval1 = await h.callIteration<RetroTriggerView>('iteration.retrospective.evaluate', {
      iterationId: iterId,
    });
    expect(['started', 'coalesced']).toContain(eval1.action);
    expect(eval1.runNo).toBe(1);
    if (eval1.action === 'started') {
      expect(eval1.triggerReasons).toContain('completed_count');
    }

    // Wait for scripted manager agent to submit_retrospective via MCP.
    await waitFor(
      async () => {
        const latest = await h.callIteration<{ run: RetroRunView | null }>('iteration.retrospective.latest', {
          iterationId: iterId,
        });
        return latest.run?.state === 'completed' ? latest.run : null;
      },
      {
        timeoutMs: 10_000,
        label: 'retrospective #1 completion',
        diagnose: async () =>
          JSON.stringify({
            latest: await h.callIteration('iteration.retrospective.latest', { iterationId: iterId }),
            trace: h.readTrace(),
            logs: h.daemon().gatewayPlugins().recentLogs('iteration', 30),
          }, null, 2),
      }
    );

    expect(h.platform().cards.length).toBe(cardsBefore);

    // Verify concise 4-section report and auto-applied plan changes.
    const latest = await h.callIteration<{ run: RetroRunView }>('iteration.retrospective.latest', {
      iterationId: iterId,
    });
    expect(latest.run.planStatus).toBe('auto_applied');
    expect(latest.run.reportMarkdown).toContain('做成什么');
    expect(latest.run.reportMarkdown).toContain('卡在哪');
    expect(latest.run.reportMarkdown).toContain('要人定什么');
    expect(latest.run.reportMarkdown).toContain('下一步');

    // Verify C9b memory was persisted with retrospective provenance.
    const mem = await h.callIteration<{ key: string; source: { kind: string; ref: string } }>(
      'iteration.memory.get',
      { iterationId: iterId, key: 'e2e-pitfall' }
    );
    expect(mem.key).toBe('e2e-pitfall');
    expect(mem.source.kind).toBe('retrospective');
    expect(mem.source.ref).toContain('retro:iter-retro-e2e:r1');

    // Verify nothing_new skips without waking the manager again.
    const traceCountAfterRun1 = h.readTrace().filter((e) => e.event === 'prompt').length;
    const evalUnchanged = await h.callIteration<RetroTriggerView>('iteration.retrospective.trigger', {
      iterationId: iterId,
      triggerKind: 'human',
    });
    expect(evalUnchanged.skipped).toBe(true);
    expect(evalUnchanged.skipReason).toBe('nothing_new');

    // Disable retrospective and add 2 more accepted tasks -> 0 automatic calls.
    await h.callIteration('iteration.retrospective.config.set', {
      iterationId: iterId,
      enabled: false,
    });
    insertTask(h.iterationDbPath, iterId, 'T5', 'goal', 'accepted', 0, 5);
    insertTask(h.iterationDbPath, iterId, 'T6', 'goal', 'accepted', 0, 6);
    const evalDisabled = await h.callIteration<RetroTriggerView>('iteration.retrospective.evaluate', {
      iterationId: iterId,
    });
    expect(evalDisabled.skipped).toBe(true);
    expect(evalDisabled.skipReason).toBe('retrospective_disabled');
    expect(h.readTrace().filter((e) => e.event === 'prompt').length).toBe(traceCountAfterRun1);
  });
});
