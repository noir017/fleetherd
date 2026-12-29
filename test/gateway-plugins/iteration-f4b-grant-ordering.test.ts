/**
 * F4b Integration Tests — Authorization & Plan Ordering, Revoke/Re-approve, and Startup Wake Race.
 *
 * Real fleetherd Daemon + compiled `plugins/iteration/bin/iteration` + scripted ACP agent.
 * Verifies:
 * 1. Plan approved BEFORE grant approved: waits cleanly with `waiting_for_grant` notice and 0 cards;
 *    as soon as human approves scope grant, `grant_id` is persisted and task dispatches automatically.
 * 2. Settings saved BEFORE plan approved (and settings saved unlocking dispatch): `ui.iteration.plan.approve`
 *    and `ui.d2a.settings.save` both wake the scheduler automatically without stalling.
 * 3. Grant revoked mid-flight: in-flight task finishes normally, queued task is NOT dispatched (0 cards,
 *    `waiting_for_grant` shown); re-approving a new grant automatically writes back the new `grant_id`
 *    and dispatches the queued task.
 * 4. Startup `ui.create.start` (and early `grant.approved` before `CreateIteration`): zero
 *    `auto-wake ... not found` errors in plugin log and no dropped wake.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ensureWebuiAssets } from './ensure-artifacts.js';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

const activeHarnesses = new Set<IterationTestHarness>();

beforeAll(() => {
  ensureWebuiAssets();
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

function setVerificationNone(dbPath: string, iterationId: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`UPDATE iterations SET verification_mode = 'none' WHERE id = ?`).run(iterationId);
  } finally {
    db.close();
  }
}

function readTaskStatus(dbPath: string, iterationId: string, taskId: string): string {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db
      .prepare(`SELECT status FROM tasks WHERE iteration_id = ? AND id = ?`)
      .get(iterationId, taskId) as { status: string } | undefined;
    return row?.status ?? '';
  } finally {
    db.close();
  }
}

function isTaskSubmittedDone(status: string): boolean {
  return status === 'succeeded' || status === 'accepted' || status === 'pending_accept';
}

function readDispatchGrantId(dbPath: string, iterationId: string): string {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db
      .prepare(`SELECT grant_id FROM iteration_dispatch_configs WHERE iteration_id = ?`)
      .get(iterationId) as { grant_id: string } | undefined;
    return row?.grant_id ?? '';
  } finally {
    db.close();
  }
}

function readPluginLog(configDir: string): string {
  const logPath = path.join(configDir, 'plugin-data', 'iteration', 'log', 'plugin.log');
  if (!fs.existsSync(logPath)) return '';
  return fs.readFileSync(logPath, 'utf8');
}

async function openIterationView(h: IterationTestHarness): Promise<
  <T>(method: string, params?: unknown) => Promise<T>
> {
  const viewMgr = h.daemon().gatewayPlugins()!.views();
  const sessionKey = 'owner-web-session';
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

interface BoardViewResp {
  readonly limits: readonly {
    readonly kind: string;
    readonly reason?: string;
  }[];
}

interface WakeResp {
  readonly dispatched?: readonly { readonly taskId: string }[];
  readonly blocked?: readonly { readonly code: string; readonly detail?: string }[];
}

describe('F4b grant/plan ordering, revocation, and startup wake race', () => {
  it('F4b-1: plan approved before grant waits with waiting_for_grant, then auto-dispatches on grant approval with 0 cards', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 't1-done',
            promptIncludes: 'Task: T1',
            action: { type: 'submit_result', status: 'succeeded', summary: 'T1 done after late grant' },
          },
        ],
      },
    });
    const callView = await openIterationView(h);
    const iterId = 'iter-f4b-plan-first';

    h.seedIterationAndTasks({
      iterationId: iterId,
      title: 'Plan First Then Grant',
      status: 'running',
      maxConcurrency: 1,
      tasks: [{ id: 'T1', title: 'Task One', status: 'queued' }],
      roleCandidates: [{ role: 'worker', agentId: 'worker-a' }],
    });
    setVerificationNone(h.iterationDbPath, iterId);

    // Save dispatch config WITHOUT a grantId yet.
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId: iterId,
      host: 'local',
      cwd: h.workDir,
      useWorktree: false,
      grantId: '',
      scopeId: iterId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
      hasApprovedAgents: true,
    });

    // Propose and approve plan via WebUI view method BEFORE any scope grant exists.
    const proposed = await h.callIteration<{
      version: { versionNo: number; planFingerprint: string };
    }>('iteration.plan.propose', {
      iterationId: iterId,
      createdBy: 'owner-1',
      eventId: 'ev-propose-f4b-1',
    });
    await callView('ui.iteration.plan.approve', {
      iterationId: iterId,
      versionNo: proposed.version.versionNo,
      expectedFingerprint: proposed.version.planFingerprint,
      note: 'approved before grant',
    });

    // Wake must refuse dispatch cleanly because startup scope grant is missing (no confirmation card spam).
    const preWake = await h.callIteration<WakeResp>('iteration.scheduler.wake', {
      iterationId: iterId,
      reason: 'check_before_grant',
    });
    expect(preWake.dispatched ?? []).toHaveLength(0);
    expect((preWake.blocked ?? []).some((b) => b.code === 'scope_grant_missing')).toBe(true);
    expect(h.platform().confirmationCards()).toHaveLength(0);
    expect(h.readTrace().filter((e) => e.event === 'prompt_received')).toHaveLength(0);

    // Board page must explicitly show that it is waiting for authorization.
    const boardBefore = await callView<BoardViewResp>('ui.iteration.board', {
      iterationId: iterId,
    });
    expect(boardBefore.limits.some((n) => n.kind === 'waiting_for_grant')).toBe(true);

    // Now human clicks to approve scope grant — do NOT manually call scheduler.wake!
    const grant = await h.approveScopeGrantByClick({
      scopeId: iterId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    const cardsAfterGrantClick = h.platform().confirmationCards().length;

    // Plugin must persist the new grant_id and auto-dispatch T1 to completion.
    await waitFor(
      () => isTaskSubmittedDone(readTaskStatus(h.iterationDbPath, iterId, 'T1')),
      { timeoutMs: 20_000, label: 'T1 should auto-dispatch and succeed after late grant approval' }
    );
    expect(readDispatchGrantId(h.iterationDbPath, iterId)).toBe(grant.grantId);
    // Zero extra per-call confirmation cards beyond the single startup grant click.
    expect(h.platform().confirmationCards().length).toBe(cardsAfterGrantClick);

    const boardAfter = await callView<BoardViewResp>('ui.iteration.board', {
      iterationId: iterId,
    });
    expect(boardAfter.limits.some((n) => n.kind === 'waiting_for_grant')).toBe(false);
  }, 45_000);

  it('F4b-2: settings.save before plan.approve, and settings.save unlocking concurrency, both auto-wake without manual wake', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 't1-slow',
            promptIncludes: 'Task: T1',
            action: {
              type: 'slow',
              delayMs: 800,
              then: { type: 'submit_result', status: 'succeeded', summary: 'T1 done' },
            },
          },
          {
            id: 't2-fast',
            promptIncludes: 'Task: T2',
            action: { type: 'submit_result', status: 'succeeded', summary: 'T2 done' },
          },
        ],
      },
    });
    const callView = await openIterationView(h);
    const iterId = 'iter-f4b-settings-plan';

    h.seedIterationAndTasks({
      iterationId: iterId,
      title: 'Settings Then Plan',
      status: 'running',
      maxConcurrency: 1,
      tasks: [
        { id: 'T1', title: 'First Task', status: 'queued', priority: 20 },
        { id: 'T2', title: 'Second Task', status: 'queued', priority: 10 },
      ],
      roleCandidates: [{ role: 'worker', agentId: 'worker-a' }],
    });
    setVerificationNone(h.iterationDbPath, iterId);

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    const cardsAfterGrant = h.platform().confirmationCards().length;

    await h.callIteration('iteration.scheduler.config.set', {
      iterationId: iterId,
      host: 'local',
      cwd: h.workDir,
      useWorktree: false,
      grantId: grant.grantId,
      scopeId: iterId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
      hasApprovedAgents: true,
    });

    // Propose plan (stays pending_approval under first_review).
    const proposed = await h.callIteration<{
      version: { versionNo: number; planFingerprint: string };
    }>('iteration.plan.propose', {
      iterationId: iterId,
      createdBy: 'owner-1',
      eventId: 'ev-propose-f4b-2',
    });

    const settingsBase = {
      iterationId: iterId,
      template: 'checklist',
      title: 'Settings Then Plan',
      direction: 'Verify settings.save and plan.approve auto-wake',
      host: 'local',
      directory: h.workDir,
      workspaceMode: 'shared',
      workspaceAllowParallel: true,
      workspaceAckConflictRisk: true,
      targetBranch: 'main',
      roles: {
        worker: [{ agentId: 'worker-a' }],
        reviewer: [],
        manager: [],
      },
      maxConcurrency: 1,
      verificationMode: 'none',
      acceptanceMode: 'auto',
      planReviewMode: 'first_review',
      commands: { prepare: [], check: [], post: [] },
      workerDailyTokenLimit: 0,
      managerDailyTokenLimit: 0,
    };

    // 1. Save settings BEFORE plan is approved -> nothing dispatches yet.
    const savedBefore = await callView<{ saved: boolean }>('ui.d2a.settings.save', settingsBase);
    expect(savedBefore.saved).toBe(true);
    expect(h.readTrace().filter((e) => e.event === 'prompt_received')).toHaveLength(0);

    // 2. Approve plan via WebUI -> must auto-wake and dispatch T1 (maxConcurrency=1).
    await callView('ui.iteration.plan.approve', {
      iterationId: iterId,
      versionNo: proposed.version.versionNo,
      expectedFingerprint: proposed.version.planFingerprint,
      note: 'approve after settings',
    });

    await waitFor(
      () => h.readTrace().some((e) => e.event === 'prompt_received' && e.ruleId === 't1-slow'),
      { timeoutMs: 15_000, label: 'T1 should auto-dispatch after ui.iteration.plan.approve' }
    );
    // While T1 is running with maxConcurrency=1, T2 must not have started yet.
    expect(h.readTrace().some((e) => e.event === 'prompt_received' && String(e.prompt ?? '').includes('Task: T2'))).toBe(false);

    // 3. Raise maxConcurrency to 2 via ui.d2a.settings.save -> must auto-wake and immediately dispatch T2 while T1 is still slow!
    const savedRaise = await callView<{ saved: boolean }>('ui.d2a.settings.save', {
      ...settingsBase,
      maxConcurrency: 2,
    });
    expect(savedRaise.saved).toBe(true);

    await waitFor(
      () => readTaskStatus(h.iterationDbPath, iterId, 'T2') === 'accepted',
      { timeoutMs: 15_000, label: 'T2 should auto-dispatch immediately after settings.save raises maxConcurrency' }
    );
    await waitFor(
      () => readTaskStatus(h.iterationDbPath, iterId, 'T1') === 'accepted',
      { timeoutMs: 15_000, label: 'T1 should also finish' }
    );
    expect(h.platform().confirmationCards().length).toBe(cardsAfterGrant);
  }, 45_000);

  it('F4b-3: revoking grant lets in-flight task finish, blocks queued task with waiting_for_grant, and re-approving resumes automatically', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 't1-inflight',
            promptIncludes: 'Task: T1',
            action: {
              type: 'slow',
              delayMs: 700,
              then: { type: 'submit_result', status: 'succeeded', summary: 'T1 finished after revoke' },
            },
          },
          {
            id: 't2-after-reapprove',
            promptIncludes: 'Task: T2',
            action: { type: 'submit_result', status: 'succeeded', summary: 'T2 finished after re-approve' },
          },
        ],
      },
    });
    const callView = await openIterationView(h);
    const iterId = 'iter-f4b-revoke-reapprove';

    h.seedIterationAndTasks({
      iterationId: iterId,
      title: 'Revoke Then Re-approve',
      status: 'running',
      maxConcurrency: 1,
      tasks: [
        { id: 'T1', title: 'In-flight Task', status: 'queued', priority: 20 },
        { id: 'T2', title: 'Queued Task', status: 'queued', priority: 10 },
      ],
      roleCandidates: [{ role: 'worker', agentId: 'worker-a' }],
    });
    setVerificationNone(h.iterationDbPath, iterId);

    const grant1 = await h.approveScopeGrantByClick({
      scopeId: iterId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });

    await h.callIteration('iteration.scheduler.config.set', {
      iterationId: iterId,
      host: 'local',
      cwd: h.workDir,
      useWorktree: false,
      grantId: grant1.grantId,
      scopeId: iterId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
      hasApprovedAgents: true,
    });

    const proposed = await h.callIteration<{
      version: { versionNo: number; planFingerprint: string };
    }>('iteration.plan.propose', {
      iterationId: iterId,
      createdBy: 'owner-1',
      eventId: 'ev-propose-f4b-3',
    });
    await callView('ui.iteration.plan.approve', {
      iterationId: iterId,
      versionNo: proposed.version.versionNo,
      expectedFingerprint: proposed.version.planFingerprint,
    });

    // Wait until T1 is actively running in-flight.
    await waitFor(
      () => h.readTrace().some((e) => e.event === 'prompt_received' && e.ruleId === 't1-inflight'),
      { timeoutMs: 15_000, label: 'T1 should start in-flight' }
    );

    // Revoke grant1 via WebUI while T1 is running.
    const revokeRes = await callView<{ revoked: boolean }>('ui.iteration.grants.revoke-scope', {
      iterationId: iterId,
      grantId: grant1.grantId,
      reason: 'operator revoked mid-flight',
    });
    expect(revokeRes.revoked).toBe(true);

    // T1 (already in-flight) must finish normally.
    await waitFor(
      () => isTaskSubmittedDone(readTaskStatus(h.iterationDbPath, iterId, 'T1')),
      { timeoutMs: 15_000, label: 'In-flight T1 should still finish after grant revocation' }
    );

    // Give any post-completion auto-wake time to settle, then verify T2 was NOT dispatched and 0 extra cards appeared.
    const cardsBeforeCheck = h.platform().confirmationCards().length;
    const wakeWhileRevoked = await h.callIteration<WakeResp>('iteration.scheduler.wake', {
      iterationId: iterId,
      reason: 'check_after_revoke',
    });
    expect(wakeWhileRevoked.dispatched ?? []).toHaveLength(0);
    expect(
      (wakeWhileRevoked.blocked ?? []).some(
        (b) => b.code === 'scope_grant_missing' || b.code === 'scope_grant_revoked'
      )
    ).toBe(true);
    expect(readTaskStatus(h.iterationDbPath, iterId, 'T2')).toBe('queued');
    expect(h.readTrace().some((e) => e.event === 'prompt_received' && String(e.prompt ?? '').includes('Task: T2'))).toBe(false);
    expect(h.platform().confirmationCards().length).toBe(cardsBeforeCheck);

    // Board must clearly show waiting_for_grant.
    const boardRevoked = await callView<BoardViewResp>('ui.iteration.board', {
      iterationId: iterId,
    });
    expect(boardRevoked.limits.some((n) => n.kind === 'waiting_for_grant')).toBe(true);

    // Now human re-approves a new scope grant — do NOT manually call scheduler.wake!
    const grant2 = await h.approveScopeGrantByClick({
      scopeId: iterId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    expect(grant2.grantId).not.toBe(grant1.grantId);
    const cardsAfterReapprove = h.platform().confirmationCards().length;

    // T2 must automatically dispatch using grant2 and complete with 0 extra confirmation cards.
    await waitFor(
      () => isTaskSubmittedDone(readTaskStatus(h.iterationDbPath, iterId, 'T2')),
      { timeoutMs: 20_000, label: 'T2 should auto-dispatch after grant re-approval' }
    );
    expect(readDispatchGrantId(h.iterationDbPath, iterId)).toBe(grant2.grantId);
    expect(h.platform().confirmationCards().length).toBe(cardsAfterReapprove);
  }, 55_000);

  it('F4b-4: startup ui.create.start produces zero auto-wake not-found errors and never drops early grant approval wake', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 'start-t1',
            promptIncludes: 'Task: T1',
            action: { type: 'submit_result', status: 'succeeded', summary: 'Startup T1 done' },
          },
          {
            id: 'pre-t1',
            promptIncludes: 'Task: P1',
            action: { type: 'submit_result', status: 'succeeded', summary: 'Pre-granted P1 done' },
          },
        ],
      },
    });
    const callView = await openIterationView(h);

    // Part A: ui.create.start (real WebUI flow where requestStartupScopeGrant emits grant.approved before CreateIteration).
    const started = await callView<{
      iterationId: string;
      grantId: string;
      status: string;
    }>('ui.create.start', {
      template: 'checklist',
      title: 'Startup Race Check',
      direction: 'Ensure grant.approved before CreateIteration does not error or drop wake',
      host: 'local',
      directory: h.workDir,
      workspaceMode: 'shared',
      workspaceAllowParallel: true,
      workspaceAckConflictRisk: true,
      targetBranch: 'main',
      checklistText: 'T1: Verify startup race',
      roles: {
        worker: [{ agentId: 'worker-a' }],
        reviewer: [],
        manager: [],
      },
      maxConcurrency: 1,
      verificationMode: 'none',
      acceptanceMode: 'auto',
      planReviewMode: 'first_review',
      commands: { prepare: [], check: [], post: [] },
      workerDailyTokenLimit: 0,
      managerDailyTokenLimit: 0,
    });
    expect(started.status).toBe('running');
    expect(started.grantId).toBeTruthy();

    await waitFor(
      () => readTaskStatus(h.iterationDbPath, started.iterationId, 'T1') === 'accepted',
      { timeoutMs: 20_000, label: 'Startup checklist task T1 should succeed' }
    );
    expect(h.platform().confirmationCards()).toHaveLength(0);

    // Part B: Approve a grant for an iteration ID BEFORE the iteration exists, then create iteration + approve plan
    // + save dispatch config with empty grantId -> the buffered grant.approved must be replayed so P1 dispatches!
    const preIterId = 'iter-f4b-early-grant';
    const earlyGrant = await h.approveScopeGrantByClick({
      scopeId: preIterId,
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['work'],
    });
    const cardsAfterEarly = h.platform().confirmationCards().length;

    // Brief pause so any buggy immediate auto-wake would have already fired and logged "not found".
    await new Promise((r) => setTimeout(r, 150));

    h.seedIterationAndTasks({
      iterationId: preIterId,
      title: 'Early Grant Iteration',
      status: 'running',
      maxConcurrency: 1,
      tasks: [{ id: 'P1', title: 'Pre-granted Task', status: 'queued' }],
      roleCandidates: [{ role: 'worker', agentId: 'worker-a' }],
    });
    setVerificationNone(h.iterationDbPath, preIterId);

    const proposed = await h.callIteration<{
      version: { versionNo: number; planFingerprint: string };
    }>('iteration.plan.propose', {
      iterationId: preIterId,
      createdBy: 'owner-1',
      eventId: 'ev-propose-f4b-4',
    });
    await callView('ui.iteration.plan.approve', {
      iterationId: preIterId,
      versionNo: proposed.version.versionNo,
      expectedFingerprint: proposed.version.planFingerprint,
    });

    // Save dispatch config with empty grantId: buffered early grant must be applied & wake P1!
    await h.callIteration('iteration.scheduler.config.set', {
      iterationId: preIterId,
      host: 'local',
      cwd: h.workDir,
      useWorktree: false,
      grantId: '',
      scopeId: preIterId,
      purpose: 'work',
      approvedAgents: ['worker-a'],
      hasApprovedAgents: true,
    });

    await waitFor(
      () => isTaskSubmittedDone(readTaskStatus(h.iterationDbPath, preIterId, 'P1')),
      { timeoutMs: 20_000, label: 'Early-granted P1 must dispatch via replayed grant event without losing wake' }
    );
    expect(readDispatchGrantId(h.iterationDbPath, preIterId)).toBe(earlyGrant.grantId);
    expect(h.platform().confirmationCards().length).toBe(cardsAfterEarly);

    // Plugin log must contain ZERO "auto-wake ... not found" errors across both Part A and Part B.
    const logText = readPluginLog(h.configDir);
    const notFoundLines = logText
      .split('\n')
      .filter((line) => line.includes('auto-wake') && line.includes('not found'));
    expect(notFoundLines).toEqual([]);
  }, 55_000);
});
