/**
 * Iteration D2a End-to-End Integration Test (I42).
 *
 * Verifies against a real gateway daemon:
 * - All 4 templates (checklist, goal, daemon, explore) start with 0 chat confirmation cards
 * - On-demand manager blocking before start (goal/explore require manager; daemon/checklist do not)
 * - Shared directory parallel risk acknowledgement enforcement
 * - Schedule syntax live preview (cron, alias, at, invalid)
 * - Post-start settings preview & save (non-reauth vs reauth scope change, still 0 confirmation cards)
 * - Separate Manager / Worker / Reviewer usage breakdown (unknown when unavailable)
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';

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

describe('Iteration D2a 4-template, workspace, settings & usage integration (I42)', () => {
  it('starts all 4 templates with 0 confirmation cards, enforces manager & shared-dir rules, and supports runtime settings & usage', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'manager-a', 'reviewer-a'],
      initialScenario: {
        rules: [
          {
            id: 'default-ok',
            promptIncludes: 'Task:',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'Done',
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

    // 1. All 4 templates are enabled in ui.create.meta.
    const meta = await callView<{
      templates: { id: string; enabled: boolean; comingSoon: boolean; requiresManager: boolean }[];
    }>('ui.create.meta');
    expect(meta.templates.map((t) => t.id)).toEqual(['checklist', 'goal', 'daemon', 'explore']);
    expect(meta.templates.every((t) => t.enabled && !t.comingSoon)).toBe(true);
    expect(meta.templates.find((t) => t.id === 'goal')?.requiresManager).toBe(true);
    expect(meta.templates.find((t) => t.id === 'explore')?.requiresManager).toBe(true);
    expect(meta.templates.find((t) => t.id === 'checklist')?.requiresManager).toBe(false);
    expect(meta.templates.find((t) => t.id === 'daemon')?.requiresManager).toBe(false);

    // 2. Schedule preview validates cron, alias, at, and rejects invalid expressions.
    const cronOk = await callView<{ valid: boolean; nextRuns: unknown[] }>(
      'ui.d2a.schedule.preview',
      { cron: '0 9 * * *', tz: 'UTC', count: 3 }
    );
    expect(cronOk.valid).toBe(true);
    expect(cronOk.nextRuns).toHaveLength(3);

    const aliasOk = await callView<{ valid: boolean; nextRuns: unknown[] }>(
      'ui.d2a.schedule.preview',
      { cron: '@daily', tz: 'UTC', count: 2 }
    );
    expect(aliasOk.valid).toBe(true);
    expect(aliasOk.nextRuns).toHaveLength(2);

    const atOk = await callView<{ valid: boolean; nextRuns: unknown[] }>(
      'ui.d2a.schedule.preview',
      { at: '+45m', tz: 'UTC', count: 2 }
    );
    expect(atOk.valid).toBe(true);
    expect(atOk.nextRuns).toHaveLength(1);

    const badCron = await callView<{ valid: boolean; error?: string }>(
      'ui.d2a.schedule.preview',
      { cron: 'not a cron', tz: 'UTC', count: 3 }
    );
    expect(badCron.valid).toBe(false);
    expect(badCron.error).toBeTruthy();

    // 3. Goal without manager is blocked before start; shared dir parallel without ack is blocked.
    const goalNoMgr = await callView<{ valid: boolean; issues: { code: string }[] }>(
      'ui.create.preview',
      {
        template: 'goal',
        title: 'Goal missing manager',
        direction: 'Build feature X',
        host: 'local',
        directory: h.workDir,
        workspaceMode: 'shared',
        maxConcurrency: 2,
        workspaceAllowParallel: true,
        workspaceAckConflictRisk: false,
        roles: { worker: [{ agentId: 'worker-a' }], reviewer: [], manager: [] },
        sources: { manual: true, goalDecompose: true, goalCriteria: 'All tests pass' },
        stop: { whenGoalAchieved: true, whenLimitsReached: true, onNewTaskAfterStop: 'queue_pending' },
      }
    );
    expect(goalNoMgr.valid).toBe(false);
    expect(goalNoMgr.issues.some((e) => e.code === 'manager_required')).toBe(true);
    expect(goalNoMgr.issues.some((e) => e.code === 'shared_parallel_risk_unacked')).toBe(true);

    // 4. Start all 4 templates one by one with 0 confirmation cards.
    const startedChecklist = await callView<{ iterationId: string; status: string; grantId: string }>(
      'ui.create.start',
      {
        template: 'checklist',
        title: 'D2a Checklist Run',
        direction: 'Run checklist',
        host: 'local',
        directory: h.workDir,
        workspaceMode: 'isolated',
        checklistText: 'T1: Do task one',
        roles: { worker: [{ agentId: 'worker-a' }], reviewer: [], manager: [] },
        maxConcurrency: 1,
        verificationMode: 'none',
        acceptanceMode: 'auto',
      }
    );
    expect(startedChecklist.status).toBe('running');
    expect(startedChecklist.grantId).toBeTruthy();

    const startedGoal = await callView<{ iterationId: string; status: string; grantId: string }>(
      'ui.create.start',
      {
        template: 'goal',
        title: 'D2a Goal Run',
        direction: 'Deliver search index',
        host: 'local',
        directory: h.workDir,
        workspaceMode: 'worktree',
        targetBranch: 'main',
        roles: {
          worker: [{ agentId: 'worker-a' }],
          reviewer: [],
          manager: [{ agentId: 'manager-a' }],
        },
        maxConcurrency: 2,
        verificationMode: 'none',
        planReviewMode: 'first_review',
        sources: { manual: true, goalDecompose: true, goalCriteria: 'Index builds cleanly' },
        stop: { whenGoalAchieved: true, whenLimitsReached: true, onNewTaskAfterStop: 'queue_pending' },
        managerDailyTokenLimit: 50000,
      }
    );
    expect(startedGoal.status).toBe('running');

    const startedDaemon = await callView<{ iterationId: string; status: string; grantId: string }>(
      'ui.create.start',
      {
        template: 'daemon',
        title: 'D2a Daemon Run',
        direction: 'Monitor nightly build',
        host: 'local',
        directory: h.workDir,
        workspaceMode: 'shared',
        maxConcurrency: 1,
        verificationMode: 'none',
        roles: { worker: [{ agentId: 'worker-a' }], reviewer: [], manager: [] },
        sources: { manual: true, schedule: true, external: true },
        stop: { whenLimitsReached: true, sleepWhenIdle: true, onNewTaskAfterStop: 'reopen' },
        scheduleRules: [
          {
            id: 'nightly-check',
            mode: 'enqueue_task',
            cron: '0 2 * * *',
            tz: 'UTC',
            taskTitle: 'Run nightly check',
          },
        ],
      }
    );
    expect(startedDaemon.status).toBe('running');

    const explorePayload = {
      template: 'explore',
      title: 'D2a Explore Run',
      direction: 'Find dead code in utils',
      host: 'local',
      directory: h.workDir,
      workspaceMode: 'isolated',
      maxConcurrency: 2,
      verificationMode: 'none',
      roles: {
        worker: [{ agentId: 'worker-a' }],
        reviewer: [],
        manager: [{ agentId: 'manager-a' }],
      },
      sources: {
        manual: true,
        explore: true,
        exploreMinReadyTasks: 2,
        exploreBatchSize: 3,
        exploreForbiddenScopes: ['deploy/**', 'secrets/**'],
      },
      stop: {
        whenExploreExhausted: true,
        exploreMaxEmptyPasses: 2,
        whenLimitsReached: true,
        onNewTaskAfterStop: 'queue_pending',
      },
      maxTasks: 15,
      timezone: 'UTC',
    };
    const startedExplore = await callView<{ iterationId: string; status: string; grantId: string }>(
      'ui.create.start',
      explorePayload
    );
    expect(startedExplore.status).toBe('running');

    // Zero confirmation cards after starting all 4 templates!
    expect(h.platform().cards).toHaveLength(0);

    // 5. Post-start settings: inspect, preview non-reauth vs reauth, and save both.
    const currentSettings = await callView<{
      iterationId: string;
      template: string;
      maxConcurrency: number;
      managerDailyTokenLimit: number;
      sources: { exploreBatchSize: number; exploreForbiddenScopes: string[] };
      maxTasks: number;
    }>('ui.d2a.settings.get', { iterationId: startedExplore.iterationId });
    expect(currentSettings.template).toBe('explore');
    expect(currentSettings.sources.exploreBatchSize).toBe(3);
    expect(currentSettings.sources.exploreForbiddenScopes).toEqual(['deploy/**', 'secrets/**']);
    expect(currentSettings.maxTasks).toBe(15);

    const nonReauthPreview = await callView<{
      valid: boolean;
      baselineImpact?: { needsReauth: boolean; changedFields: string[] };
    }>('ui.d2a.settings.preview', {
      iterationId: startedExplore.iterationId,
      ...explorePayload,
      maxConcurrency: 3,
      managerDailyTokenLimit: 80000,
    });
    expect(nonReauthPreview.valid).toBe(true);
    expect(nonReauthPreview.baselineImpact?.needsReauth).toBe(false);

    const nonReauthSave = await callView<{
      saved: boolean;
      reauthorized: boolean;
      grantId: string;
    }>('ui.d2a.settings.save', {
      iterationId: startedExplore.iterationId,
      ...explorePayload,
      maxConcurrency: 3,
      managerDailyTokenLimit: 80000,
    });
    expect(nonReauthSave.saved).toBe(true);
    expect(nonReauthSave.reauthorized).toBe(false);

    const reauthRoles = {
      worker: [{ agentId: 'worker-a' }],
      reviewer: [{ agentId: 'reviewer-a' }],
      manager: [{ agentId: 'manager-a' }],
    };
    const reauthPreview = await callView<{
      valid: boolean;
      baselineImpact?: { needsReauth: boolean; changedFields: string[] };
    }>('ui.d2a.settings.preview', {
      iterationId: startedExplore.iterationId,
      ...explorePayload,
      maxConcurrency: 3,
      managerDailyTokenLimit: 80000,
      roles: reauthRoles,
    });
    expect(reauthPreview.valid).toBe(true);
    expect(reauthPreview.baselineImpact?.needsReauth).toBe(true);
    expect(reauthPreview.baselineImpact?.changedFields).toContain('agents');

    const reauthSave = await callView<{
      saved: boolean;
      reauthorized: boolean;
      grantId: string;
    }>('ui.d2a.settings.save', {
      iterationId: startedExplore.iterationId,
      ...explorePayload,
      maxConcurrency: 3,
      managerDailyTokenLimit: 80000,
      roles: reauthRoles,
    });
    expect(reauthSave.saved).toBe(true);
    expect(reauthSave.reauthorized).toBe(true);
    expect(reauthSave.grantId).not.toBe(startedExplore.grantId);

    // 6. Usage breakdown shows 3 separate scopes and does not fabricate 0 as known usage.
    const usage = await callView<{
      manager: { usageStatus: string; dailyLimit: number };
      worker: { usageStatus: string };
      reviewer: { usageStatus: string };
      managerInvocationsToday: number;
      managerInvocations: unknown[];
      plannedTasksKeepRunning: boolean;
    }>('ui.d2a.usage.get', { iterationId: startedExplore.iterationId });
    expect(usage.manager.dailyLimit).toBe(80000);
    expect(['none', 'unknown']).toContain(usage.manager.usageStatus);
    expect(['none', 'unknown']).toContain(usage.worker.usageStatus);
    expect(['none', 'unknown']).toContain(usage.reviewer.usageStatus);
    expect(usage.plannedTasksKeepRunning).toBe(true);
    expect(typeof usage.managerInvocationsToday).toBe('number');
    expect(Array.isArray(usage.managerInvocations)).toBe(true);

    // Still 0 confirmation cards across the entire flow.
    expect(h.platform().cards).toHaveLength(0);
  }, 90_000);
});
