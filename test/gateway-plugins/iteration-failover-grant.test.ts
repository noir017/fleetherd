/**
 * F3 Real-Gateway Integration Tests: Worker/Reviewer Failover, Recovery, and Startup Grant Propagation.
 *
 * Uses a real fleetherd Daemon child process, real compiled iteration plugin,
 * real git repo + worktrees, and scripted ACP agents (worker-a, worker-b, reviewer-a, reviewer-b).
 *
 * Covers:
 * 1. Worker quota exhausted (429) -> preserves site & hands off to worker-b -> verified & landed (0 extra cards, 0 rework).
 * 2. Worker process crash (exit code 137) -> bounded retries -> hands off to worker-b -> verified & landed (0 extra cards, 0 rework).
 * 3. Reviewer quota exhausted (429) -> hands off to reviewer-b with startup grant -> verified & landed (0 extra cards, 0 rework).
 * 4. All worker candidates unavailable (worker-a & worker-b 429) -> waits -> recovers automatically without human click -> verified & landed (0 extra cards, 0 rework).
 * 5. Gateway SIGKILL mid-flight (running worker + verifying reviewer) -> restarts and re-dispatches with startup grant -> all landed (0 extra cards).
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startCrashHarness, type CrashTestHarness } from './iteration-crash-helpers.js';
import { assertBuiltIterationPlugin } from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function openSqlite(dbPath: string): SqliteDatabase {
  const mod = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync?: new (file: string) => SqliteDatabase;
  };
  if (!mod.DatabaseSync) {
    throw new Error('node:sqlite DatabaseSync is unavailable');
  }
  const db = new mod.DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

const activeHarnesses = new Set<CrashTestHarness>();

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
  opts?: Parameters<typeof startCrashHarness>[0]
): Promise<CrashTestHarness> {
  const h = await startCrashHarness(opts);
  activeHarnesses.add(h);
  return h;
}

interface MultiCandidateSetup {
  readonly iterationId: string;
  readonly tasks: readonly { readonly id: string; readonly title: string; readonly description: string }[];
  readonly deps?: readonly { readonly taskId: string; readonly dependsOn: string }[];
  readonly workers: readonly string[];
  readonly reviewers: readonly string[];
  readonly maxConcurrency?: number;
  readonly gitGrant?: {
    readonly targetBranches: readonly string[];
    readonly branchPrefixes?: readonly string[];
    readonly allowPush: boolean;
    readonly allowCheckoutFastForward?: boolean;
  };
}

async function setupIteration(
  h: CrashTestHarness,
  opts: MultiCandidateSetup
): Promise<{ readonly cardsIndexAfterStartup: number; readonly grantId: string }> {
  const now = Date.now();
  const db = openSqlite(h.iterationDbPath);
  try {
    db.prepare(
      `INSERT INTO iterations (
        id, title, direction, status, version, max_concurrency, verification_mode,
        active_planner_session_id, planner_lease_token, planner_lease_expires_at,
        plan_fingerprint, last_planned_fingerprint, last_planned_at,
        manager_daily_token_limit, worker_daily_token_limit, created_at, updated_at
      ) VALUES (?, ?, ?, 'draft', 1, ?, 'all', '', '', 0, '', '', 0, 0, 0, ?, ?)`
    ).run(
      opts.iterationId,
      `F3 ${opts.iterationId}`,
      'Verify failover, recovery, and startup grant propagation with 0 extra confirmation cards',
      opts.maxConcurrency ?? 2,
      now,
      now
    );

    const insertRole = db.prepare(
      `INSERT INTO iteration_roles (iteration_id, role, ordinal, agent_id, model, thinking) VALUES (?, ?, ?, ?, '', '')`
    );
    opts.workers.forEach((agentId, idx) => insertRole.run(opts.iterationId, 'worker', idx + 1, agentId));
    opts.reviewers.forEach((agentId, idx) => insertRole.run(opts.iterationId, 'reviewer', idx + 1, agentId));

    const insertTask = db.prepare(
      `INSERT INTO tasks (
        iteration_id, id, title, description, acceptance_criteria, kind,
        source, raw_request, originator, dedup_key, priority, seq, status,
        wait_reason, version, current_attempt, needs_recheck, recheck_reason,
        recheck_source_task_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'File exists and committed on branch', 'complete', 'manual', '', 'owner-1', NULL, ?, ?, 'queued', '', 1, 0, 0, '', '', ?, ?)`
    );
    opts.tasks.forEach((t, idx) =>
      insertTask.run(opts.iterationId, t.id, t.title, t.description, 100 - idx * 10, idx + 1, now, now)
    );
    if (opts.deps && opts.deps.length > 0) {
      const insertDep = db.prepare(
        `INSERT INTO task_dependencies (iteration_id, task_id, depends_on_task_id, created_at) VALUES (?, ?, ?, ?)`
      );
      opts.deps.forEach((d) => insertDep.run(opts.iterationId, d.taskId, d.dependsOn, now));
    }
  } finally {
    db.close();
  }

  const proposed = await h.callIteration<{ version: { versionNo: number }; requiresHuman: boolean }>(
    'iteration.plan.propose',
    {
      iterationId: opts.iterationId,
      createdBy: 'owner-1',
      eventId: `evt-propose-${opts.iterationId}`,
    }
  );
  if (proposed.requiresHuman) {
    await h.callIteration('iteration.plan.approve', {
      iterationId: opts.iterationId,
      versionNo: proposed.version.versionNo,
      humanActor: 'owner-1',
      eventId: `evt-approve-${opts.iterationId}`,
    });
  }

  const allAgents = [...new Set([...opts.workers, ...opts.reviewers])];
  const grant = await h.approveScopeGrantByClick({
    scopeId: opts.iterationId,
    host: 'local',
    roots: [h.workDir],
    agents: allAgents,
    purposes: ['work', 'review'],
    // Match D1b real startup grant (F5): clean checked-out main fast-forwards directly instead of falling back.
    git: opts.gitGrant ?? {
      targetBranches: ['main'],
      branchPrefixes: ['iter/'],
      allowPush: false,
      allowCheckoutFastForward: true,
    },
  });

  const cardsIndexAfterStartup = h.cards().length;

  await h.callIteration('iteration.acceptance.policy.set', {
    iterationId: opts.iterationId,
    mode: 'auto',
    actor: 'human:owner-1',
  });
  await h.callIteration('iteration.scheduler.config.set', {
    iterationId: opts.iterationId,
    platform: 'web',
    channel: 'main',
    host: 'local',
    cwd: h.workDir,
    repoRoot: h.workDir,
    baseRef: 'main',
    useWorktree: true,
    grantId: grant.grantId,
    scopeId: opts.iterationId,
    purpose: 'work',
    approvedAgents: allAgents,
  });
  await h.callIteration('iteration.landing.config.set', {
    iterationId: opts.iterationId,
    host: 'local',
    repoRoot: h.workDir,
    targetRef: 'main',
    grantId: grant.grantId,
  });
  await h.callIteration('iteration.profile.apply-preset', {
    iterationId: opts.iterationId,
    presetId: 'checklist',
  });
  await h.callIteration('iteration.profile.start', {
    iterationId: opts.iterationId,
    actor: 'human:owner-1',
  });

  return { cardsIndexAfterStartup, grantId: grant.grantId };
}

function getTaskRow(dbPath: string, iterationId: string, taskId: string): Record<string, unknown> | undefined {
  const db = openSqlite(dbPath);
  try {
    const task = db
      .prepare(`SELECT status, wait_reason, current_attempt FROM tasks WHERE iteration_id = ? AND id = ?`)
      .get(iterationId, taskId);
    if (!task) return undefined;
    const rework = db
      .prepare(`SELECT rework_count FROM task_rework_states WHERE iteration_id = ? AND task_id = ?`)
      .get(iterationId, taskId);
    return { ...task, rework_count: rework?.['rework_count'] ?? 0 };
  } finally {
    db.close();
  }
}

function getRecoveryRow(dbPath: string, iterationId: string, taskId: string): Record<string, unknown> | undefined {
  const db = openSqlite(dbPath);
  try {
    return db
      .prepare(`SELECT state, retry_count, handoff_count, next_retry_at, failure_class FROM task_recovery_states WHERE iteration_id = ? AND task_id = ?`)
      .get(iterationId, taskId);
  } finally {
    db.close();
  }
}

describe('F3 failover, recovery, and startup grant propagation (real gateway)', () => {
  it('worker quota exhausted (429) preserves site and hands off to worker-b with 0 extra confirmation cards and 0 rework', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'worker-b', 'reviewer-a'],
      initialScenario: {
        rules: [
          {
            id: 'worker-a-429',
            agentId: 'worker-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'quota_exhausted',
              message: 'You have hit your usage limit (429 quota_exhausted).',
            },
          },
          {
            id: 'worker-b-complete',
            agentId: 'worker-b',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'worker-b completed T1 after handoff',
              writeFiles: { 't1.txt': 'from worker-b\n' },
              gitCommitMessage: 'feat(T1): add t1.txt via worker-b',
              artifacts: [{ kind: 'file', title: 't1.txt', relPath: 't1.txt' }],
            },
          },
          {
            id: 'reviewer-a-pass',
            agentId: 'reviewer-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_verification',
              verdict: 'pass',
              summary: 'T1 verified',
              evidence: [{ kind: 'command', command: 'git status --short', exitCode: 0, summary: 'Verified artifacts and git commit' }],
            },
          },
        ],
      },
    });

    const { cardsIndexAfterStartup } = await setupIteration(h, {
      iterationId: 'f3-worker-429',
      tasks: [{ id: 'T1', title: 'Create t1.txt', description: 'Create t1.txt and commit it.' }],
      workers: ['worker-a', 'worker-b'],
      reviewers: ['reviewer-a'],
    });

    await h.waitForAllAccepted('f3-worker-429', ['T1'], 40_000);

    expect(h.confirmationCards(cardsIndexAfterStartup)).toHaveLength(0);
    const task = getTaskRow(h.iterationDbPath, 'f3-worker-429', 'T1');
    expect(task?.['status']).toBe('accepted');
    expect(Number(task?.['rework_count'] ?? 0)).toBe(0);

    const trace = h.readTrace();
    expect(trace.some((e) => e.agentId === 'worker-a' && e.event === 'quota_exhausted')).toBe(true);
    expect(trace.some((e) => e.agentId === 'worker-b' && e.event === 'submit_result_done')).toBe(true);
  }, 60_000);

  it('worker process crash (exit 137) does bounded retries then hands off to worker-b with 0 extra cards and 0 rework', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'worker-b', 'reviewer-a'],
      initialScenario: {
        rules: [
          {
            id: 'worker-a-crash',
            agentId: 'worker-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'crash',
              delayMs: 50,
              exitCode: 137,
            },
          },
          {
            id: 'worker-b-complete',
            agentId: 'worker-b',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'worker-b completed T1 after worker-a crash',
              writeFiles: { 't1-crash.txt': 'from worker-b after crash\n' },
              gitCommitMessage: 'feat(T1): add t1-crash.txt via worker-b',
              artifacts: [{ kind: 'file', title: 't1-crash.txt', relPath: 't1-crash.txt' }],
            },
          },
          {
            id: 'reviewer-a-pass',
            agentId: 'reviewer-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_verification',
              verdict: 'pass',
              summary: 'T1 verified',
              evidence: [{ kind: 'command', command: 'git status --short', exitCode: 0, summary: 't1-crash.txt verified' }],
            },
          },
        ],
      },
    });

    const { cardsIndexAfterStartup } = await setupIteration(h, {
      iterationId: 'f3-worker-crash',
      tasks: [{ id: 'T1', title: 'Create t1-crash.txt', description: 'Create t1-crash.txt and commit it.' }],
      workers: ['worker-a', 'worker-b'],
      reviewers: ['reviewer-a'],
    });

    // Wait for worker-a to enter bounded backoff retry (retry 1..3), accelerating next_retry_at so the test completes quickly.
    for (let retry = 1; retry <= 3; retry++) {
      await waitFor(
        () => {
          const rec = getRecoveryRow(h.iterationDbPath, 'f3-worker-crash', 'T1');
          return rec?.['state'] === 'backoff_waiting' && Number(rec?.['retry_count']) === retry;
        },
        { timeoutMs: 20_000, intervalMs: 100, label: `backoff_waiting retry ${retry}` }
      );
      const db = openSqlite(h.iterationDbPath);
      try {
        db.prepare(`UPDATE task_recovery_states SET next_retry_at = 1 WHERE iteration_id = ? AND task_id = ?`).run(
          'f3-worker-crash',
          'T1'
        );
      } finally {
        db.close();
      }
      await h.callIteration('iteration.recovery.tick', { iterationId: 'f3-worker-crash' });
    }

    await h.waitForAllAccepted('f3-worker-crash', ['T1'], 40_000);

    expect(h.confirmationCards(cardsIndexAfterStartup)).toHaveLength(0);
    const task = getTaskRow(h.iterationDbPath, 'f3-worker-crash', 'T1');
    expect(task?.['status']).toBe('accepted');
    expect(Number(task?.['rework_count'] ?? 0)).toBe(0);

    const trace = h.readTrace();
    const crashes = trace.filter((e) => e.agentId === 'worker-a' && e.event === 'crashing');
    expect(crashes.length).toBeGreaterThanOrEqual(2);
    expect(trace.some((e) => e.agentId === 'worker-b' && e.event === 'submit_result_done')).toBe(true);
  }, 60_000);

  it('reviewer quota exhausted (429) hands off to reviewer-b with startup grant and 0 extra confirmation cards', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'reviewer-a', 'reviewer-b'],
      initialScenario: {
        rules: [
          {
            id: 'worker-a-complete',
            agentId: 'worker-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'worker-a completed T1',
              writeFiles: { 't1-rev.txt': 'verified by reviewer-b\n' },
              gitCommitMessage: 'feat(T1): add t1-rev.txt',
              artifacts: [{ kind: 'file', title: 't1-rev.txt', relPath: 't1-rev.txt' }],
            },
          },
          {
            id: 'reviewer-a-429',
            agentId: 'reviewer-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'quota_exhausted',
              message: 'You have hit your usage limit (429 quota_exhausted).',
            },
          },
          {
            id: 'reviewer-b-pass',
            agentId: 'reviewer-b',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_verification',
              verdict: 'pass',
              summary: 'reviewer-b verified T1 after handoff',
              evidence: [{ kind: 'command', command: 'git status --short', exitCode: 0, summary: 't1-rev.txt verified by reviewer-b' }],
            },
          },
        ],
      },
    });

    const { cardsIndexAfterStartup } = await setupIteration(h, {
      iterationId: 'f3-reviewer-429',
      tasks: [{ id: 'T1', title: 'Create t1-rev.txt', description: 'Create t1-rev.txt and commit it.' }],
      workers: ['worker-a'],
      reviewers: ['reviewer-a', 'reviewer-b'],
    });

    await h.waitForAllAccepted('f3-reviewer-429', ['T1'], 40_000);

    expect(h.confirmationCards(cardsIndexAfterStartup)).toHaveLength(0);
    const task = getTaskRow(h.iterationDbPath, 'f3-reviewer-429', 'T1');
    expect(task?.['status']).toBe('accepted');
    expect(Number(task?.['rework_count'] ?? 0)).toBe(0);

    await waitFor(
      () => h.readTrace().some((e) => e.agentId === 'reviewer-b' && e.event === 'submit_verification_done'),
      { timeoutMs: 5_000, intervalMs: 50, label: 'reviewer-b submit_verification_done trace' }
    );
    const trace = h.readTrace();
    expect(trace.some((e) => e.agentId === 'reviewer-a' && e.event === 'quota_exhausted')).toBe(true);
    expect(trace.some((e) => e.agentId === 'reviewer-b' && e.event === 'submit_verification_done')).toBe(true);
  }, 60_000);

  it('all worker candidates unavailable waits and auto-resumes when recovered with 0 extra confirmation cards and 0 rework', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'worker-b', 'reviewer-a'],
      initialScenario: {
        rules: [
          {
            id: 'worker-a-429-once',
            agentId: 'worker-a',
            promptIncludes: 'Task: T1',
            once: true,
            action: {
              type: 'quota_exhausted',
              message: 'You have hit your usage limit (429 quota_exhausted).',
            },
          },
          {
            id: 'worker-b-429-once',
            agentId: 'worker-b',
            promptIncludes: 'Task: T1',
            once: true,
            action: {
              type: 'quota_exhausted',
              message: 'You have hit your usage limit (429 quota_exhausted).',
            },
          },
          {
            id: 'worker-a-recover-complete',
            agentId: 'worker-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'worker-a completed T1 after recovery',
              writeFiles: { 't1-wait.txt': 'recovered automatically\n' },
              gitCommitMessage: 'feat(T1): add t1-wait.txt after recovery',
              artifacts: [{ kind: 'file', title: 't1-wait.txt', relPath: 't1-wait.txt' }],
            },
          },
          {
            id: 'reviewer-a-pass',
            agentId: 'reviewer-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_verification',
              verdict: 'pass',
              summary: 'T1 verified',
              evidence: [{ kind: 'command', command: 'git status --short', exitCode: 0, summary: 't1-wait.txt verified' }],
            },
          },
        ],
      },
    });

    const { cardsIndexAfterStartup } = await setupIteration(h, {
      iterationId: 'f3-all-unavail',
      tasks: [{ id: 'T1', title: 'Create t1-wait.txt', description: 'Create t1-wait.txt and commit it.' }],
      workers: ['worker-a', 'worker-b'],
      reviewers: ['reviewer-a'],
    });

    // Both worker-a and worker-b hit 429 -> task enters waiting_candidates automatically.
    await waitFor(
      () => {
        const rec = getRecoveryRow(h.iterationDbPath, 'f3-all-unavail', 'T1');
        return rec?.['state'] === 'waiting_candidates';
      },
      { timeoutMs: 25_000, intervalMs: 100, label: 'waiting_candidates after both workers 429' }
    );

    const waitingTask = getTaskRow(h.iterationDbPath, 'f3-all-unavail', 'T1');
    expect(waitingTask?.['status']).toBe('queued');
    expect(waitingTask?.['wait_reason']).toBe('all_candidates_unavailable');

    // Simulate cooldown expiry and recovery tick (no human click, no manual health override).
    const db = openSqlite(h.iterationDbPath);
    try {
      db.prepare(`UPDATE agent_health SET cooldown_until = 1, next_check_at = 1 WHERE agent_id = 'worker-a'`).run();
    } finally {
      db.close();
    }
    await h.callIteration('iteration.recovery.tick', { iterationId: 'f3-all-unavail' });

    await h.waitForAllAccepted('f3-all-unavail', ['T1'], 40_000);

    expect(h.confirmationCards(cardsIndexAfterStartup)).toHaveLength(0);
    const task = getTaskRow(h.iterationDbPath, 'f3-all-unavail', 'T1');
    expect(task?.['status']).toBe('accepted');
    expect(Number(task?.['rework_count'] ?? 0)).toBe(0);
  }, 60_000);

  it('SIGKILL gateway mid-flight (running worker + verifying reviewer) restarts and re-dispatches with startup grant and 0 extra cards', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'reviewer-a'],
    });
    const gateK1 = path.join(h.rootDir, 'gate-k1.flag');
    const startedK1 = path.join(h.rootDir, 'started-k1.flag');
    const gateK2Verify = path.join(h.rootDir, 'gate-k2-verify.flag');
    const startedK2Verify = path.join(h.rootDir, 'started-k2-verify.flag');

    h.setScenario({
      rules: [
        {
          id: 'k1-worker-slow-once',
          agentId: 'worker-a',
          promptIncludes: 'Task: K1',
          once: true,
          action: {
            type: 'slow',
            waitForFile: gateK1,
            touchFile: startedK1,
            partialText: 'K1 working...',
            then: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'K1 done',
              writeFiles: { 'k1.txt': 'k1\n' },
              gitCommitMessage: 'feat(K1): add k1.txt',
              artifacts: [{ kind: 'file', title: 'k1.txt', relPath: 'k1.txt' }],
            },
          },
        },
        {
          id: 'k1-worker-after-restart',
          agentId: 'worker-a',
          cwdIncludes: '-K1-',
          action: {
            type: 'submit_result',
            status: 'succeeded',
            summary: 'K1 done after restart',
            writeFiles: { 'k1.txt': 'k1-after-restart\n' },
            gitCommitMessage: 'feat(K1): add k1.txt',
            artifacts: [{ kind: 'file', title: 'k1.txt', relPath: 'k1.txt' }],
          },
        },
        {
          id: 'k2-worker-fast',
          agentId: 'worker-a',
          promptIncludes: 'Task: K2',
          action: {
            type: 'submit_result',
            status: 'succeeded',
            summary: 'K2 done',
            writeFiles: { 'k2.txt': 'k2\n' },
            gitCommitMessage: 'feat(K2): add k2.txt',
            artifacts: [{ kind: 'file', title: 'k2.txt', relPath: 'k2.txt' }],
          },
        },
        {
          id: 'k2-reviewer-slow-once',
          agentId: 'reviewer-a',
          promptIncludes: 'Task: K2',
          once: true,
          action: {
            type: 'slow',
            waitForFile: gateK2Verify,
            touchFile: startedK2Verify,
            partialText: 'K2 verifying...',
            then: {
              type: 'submit_verification',
              verdict: 'pass',
              summary: 'K2 verified',
              evidence: [{ kind: 'command', command: 'git status --short', exitCode: 0, summary: 'k2.txt ok' }],
            },
          },
        },
        {
          id: 'reviewer-pass-all',
          agentId: 'reviewer-a',
          action: {
            type: 'submit_verification',
            verdict: 'pass',
            summary: 'verified after restart',
            evidence: [{ kind: 'command', command: 'git status --short', exitCode: 0, summary: 'verified ok' }],
          },
        },
      ],
    });

    const { cardsIndexAfterStartup } = await setupIteration(h, {
      iterationId: 'f3-sigkill-redispatch',
      tasks: [
        { id: 'K1', title: 'Create k1.txt', description: 'Create k1.txt and commit it.' },
        { id: 'K2', title: 'Create k2.txt', description: 'Create k2.txt and commit it.' },
      ],
      workers: ['worker-a'],
      reviewers: ['reviewer-a'],
      maxConcurrency: 2,
    });

    await waitFor(
      () => fs.existsSync(startedK1) && fs.existsSync(startedK2Verify),
      { timeoutMs: 25_000, intervalMs: 100, label: 'K1 running and K2 verifying before SIGKILL' }
    );

    // SIGKILL gateway while K1 is executing and K2 is verifying.
    await h.killGatewayAndRestart();

    // Release gates in case any resumed prompt hits a gate; also accelerate any transient backoff if scheduled.
    fs.writeFileSync(gateK1, 'go\n', 'utf8');
    fs.writeFileSync(gateK2Verify, 'go\n', 'utf8');

    // If recovery scheduled a short backoff for interrupted turns, advance it so re-dispatch runs within test timeout.
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline) {
      const k1 = h.getTaskStatus('f3-sigkill-redispatch', 'K1');
      const k2 = h.getTaskStatus('f3-sigkill-redispatch', 'K2');
      if (k1 === 'accepted' && k2 === 'accepted') break;
      if (k1 === 'failed' || k2 === 'failed') break;
      const db = openSqlite(h.iterationDbPath);
      let ticked = false;
      try {
        const res = db
          .prepare(
            `UPDATE task_recovery_states SET next_retry_at = 1 WHERE iteration_id = ? AND state = 'backoff_waiting' AND next_retry_at > 1`
          )
          .run('f3-sigkill-redispatch') as { changes?: number };
        ticked = (res?.changes ?? 0) > 0;
      } finally {
        db.close();
      }
      if (ticked) {
        await h.callIteration('iteration.recovery.tick', { iterationId: 'f3-sigkill-redispatch' });
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    await h.waitForAllAccepted('f3-sigkill-redispatch', ['K1', 'K2'], 15_000);
    expect(h.confirmationCards(cardsIndexAfterStartup)).toHaveLength(0);
  }, 90_000);

  it('checklist stays running while a task waits for recovery and auto-completes once last task finishes after failover', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'worker-b', 'reviewer-a'],
      initialScenario: {
        rules: [
          {
            id: 'worker-a-t1-ok',
            agentId: 'worker-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'worker-a completed T1',
              writeFiles: { 't1-f4.txt': 't1 ok\n' },
              gitCommitMessage: 'feat(T1): add t1-f4.txt',
              artifacts: [{ kind: 'file', title: 't1-f4.txt', relPath: 't1-f4.txt' }],
            },
          },
          {
            id: 'worker-a-t2-429',
            agentId: 'worker-a',
            promptIncludes: 'Task: T2',
            action: {
              type: 'quota_exhausted',
              message: '429 quota_exhausted on worker-a',
            },
          },
          {
            id: 'worker-b-t2-429-initially',
            agentId: 'worker-b',
            promptIncludes: 'Task: T2',
            action: {
              type: 'quota_exhausted',
              message: '429 quota_exhausted on worker-b',
            },
          },
          {
            id: 'reviewer-pass-all',
            agentId: 'reviewer-a',
            action: {
              type: 'submit_verification',
              verdict: 'pass',
              summary: 'verified',
              evidence: [{ kind: 'command', command: 'git status --short', exitCode: 0, summary: 'ok' }],
            },
          },
        ],
      },
    });

    const { cardsIndexAfterStartup } = await setupIteration(h, {
      iterationId: 'f3-f4-recovery-stop',
      tasks: [
        { id: 'T1', title: 'Create t1-f4.txt', description: 'Create t1-f4.txt and commit it.' },
        { id: 'T2', title: 'Create t2-f4.txt', description: 'Create t2-f4.txt and commit it.' },
      ],
      workers: ['worker-a', 'worker-b'],
      reviewers: ['reviewer-a'],
      maxConcurrency: 2,
    });

    // Wait for T1 to be accepted AND T2 to enter waiting_candidates (both workers hit 429 on T2).
    await waitFor(
      () => {
        const t1 = h.getTaskStatus('f3-f4-recovery-stop', 'T1');
        const rec = getRecoveryRow(h.iterationDbPath, 'f3-f4-recovery-stop', 'T2');
        return t1 === 'accepted' && rec?.['state'] === 'waiting_candidates';
      },
      { timeoutMs: 30_000, intervalMs: 150, label: 'T1 accepted while T2 waiting_candidates' }
    );

    // Explicitly evaluate run profile as well: iteration must remain running, never falsely completed.
    const evalWhileWaiting = await h.callIteration<{ iterationStatus: string; completed: boolean }>(
      'iteration.profile.evaluate',
      { iterationId: 'f3-f4-recovery-stop', reason: 'check_waiting_recovery' }
    );
    expect(evalWhileWaiting.completed).toBe(false);
    expect(evalWhileWaiting.iterationStatus).toBe('running');

    // Now worker-b recovers: switch scenario so worker-b succeeds on T2, expire cooldown, and tick recovery.
    h.setScenario({
      rules: [
        {
          id: 'worker-b-t2-ok',
          agentId: 'worker-b',
          promptIncludes: 'Task: T2',
          action: {
            type: 'submit_result',
            status: 'succeeded',
            summary: 'worker-b completed T2 after failover recovery',
            writeFiles: { 't2-f4.txt': 't2 from worker-b\n' },
            gitCommitMessage: 'feat(T2): add t2-f4.txt via worker-b',
            artifacts: [{ kind: 'file', title: 't2-f4.txt', relPath: 't2-f4.txt' }],
          },
        },
        {
          id: 'reviewer-pass-all',
          agentId: 'reviewer-a',
          action: {
            type: 'submit_verification',
            verdict: 'pass',
            summary: 'T2 verified',
            evidence: [{ kind: 'command', command: 'git status --short', exitCode: 0, summary: 'ok' }],
          },
        },
      ],
    });
    await h.callIteration('iteration.recovery.health.record', {
      agentId: 'worker-b',
      status: 'available',
      reason: 'quota_recovered',
    });

    await h.waitForAllAccepted('f3-f4-recovery-stop', ['T1', 'T2'], 30_000);

    // Checklist iteration must auto-complete once T2 finishes after failover.
    await waitFor(
      () => {
        const db = openSqlite(h.iterationDbPath);
        try {
          const row = db
            .prepare(`SELECT status FROM iterations WHERE id = ?`)
            .get('f3-f4-recovery-stop') as { status?: string } | undefined;
          return row?.status === 'completed';
        } finally {
          db.close();
        }
      },
      { timeoutMs: 15_000, intervalMs: 150, label: 'iteration auto-completed after failover task T2 accepted' }
    );

    expect(h.confirmationCards(cardsIndexAfterStartup)).toHaveLength(0);
    const t2 = getTaskRow(h.iterationDbPath, 'f3-f4-recovery-stop', 'T2');
    expect(t2?.['status']).toBe('accepted');
    expect(Number(t2?.['rework_count'] ?? 0)).toBe(0);
  }, 90_000);

  it('legacy grant (target branch only, no fallback branch) holds overlapping task for human while independent task runs and lands with 0 extra cards', async () => {
    const h = await bootHarness({
      agents: ['worker-a', 'reviewer-a'],
      initialScenario: {
        rules: [
          {
            id: 'worker-t1-overlap',
            agentId: 'worker-a',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T1 wrote overlap.txt',
              writeFiles: { 'overlap.txt': 'agent-t1-version\n' },
              gitCommitMessage: 'feat(T1): write overlap.txt',
              artifacts: [{ kind: 'file', title: 'overlap.txt', relPath: 'overlap.txt' }],
            },
          },
          {
            id: 'worker-t2-independent',
            agentId: 'worker-a',
            promptIncludes: 'Task: T2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T2 wrote independent.txt',
              writeFiles: { 'independent.txt': 'agent-t2-version\n' },
              gitCommitMessage: 'feat(T2): write independent.txt',
              artifacts: [{ kind: 'file', title: 'independent.txt', relPath: 'independent.txt' }],
            },
          },
          {
            id: 'worker-t3-downstream',
            agentId: 'worker-a',
            promptIncludes: 'Task: T3',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T3 wrote downstream.txt',
              writeFiles: { 'downstream.txt': 'agent-t3-version\n' },
              gitCommitMessage: 'feat(T3): write downstream.txt',
              artifacts: [{ kind: 'file', title: 'downstream.txt', relPath: 'downstream.txt' }],
            },
          },
          {
            id: 'reviewer-pass-all',
            agentId: 'reviewer-a',
            action: {
              type: 'submit_verification',
              verdict: 'pass',
              summary: 'verified',
              evidence: [{ kind: 'command', command: 'git status --short', exitCode: 0, summary: 'ok' }],
            },
          },
        ],
      },
    });

    // Human has an uncommitted file overlapping T1 (but NOT T2) in their checked-out main directory.
    const humanOverlap = 'human-unsaved-work\n';
    fs.writeFileSync(path.join(h.workDir, 'overlap.txt'), humanOverlap, 'utf8');

    const { cardsIndexAfterStartup } = await setupIteration(h, {
      iterationId: 'f6-legacy-overlap-wait',
      tasks: [
        { id: 'T1', title: 'Write overlap.txt', description: 'Write overlap.txt and commit it.' },
        { id: 'T2', title: 'Write independent.txt', description: 'Write independent.txt and commit it.' },
        { id: 'T3', title: 'Write downstream.txt', description: 'Write downstream.txt after T1.' },
      ],
      deps: [{ taskId: 'T3', dependsOn: 'T1' }],
      workers: ['worker-a'],
      reviewers: ['reviewer-a'],
      maxConcurrency: 1,
      // Pre-F5 style grant: only authorizes target branch 'main' (no iteration/* fallback branch).
      gitGrant: {
        targetBranches: ['main'],
        branchPrefixes: ['iter/'],
        allowPush: false,
        allowCheckoutFastForward: true,
      },
    });

    // T1 hits overlap & unauthorized fallback -> enters waiting_human (NOT failed_error);
    // T2 (independent) must still wake, run, verify, and land onto main!
    await waitFor(
      () => {
        const t1 = getTaskRow(h.iterationDbPath, 'f6-legacy-overlap-wait', 'T1');
        const t2 = getTaskRow(h.iterationDbPath, 'f6-legacy-overlap-wait', 'T2');
        return t1?.['status'] === 'pending_accept' && t2?.['status'] === 'accepted';
      },
      { timeoutMs: 45_000, intervalMs: 150, label: 'T1 waiting_human while independent T2 accepted' }
    );

    expect(h.confirmationCards(cardsIndexAfterStartup)).toHaveLength(0);

    const t1 = getTaskRow(h.iterationDbPath, 'f6-legacy-overlap-wait', 'T1');
    const t3 = getTaskRow(h.iterationDbPath, 'f6-legacy-overlap-wait', 'T3');
    expect(t1?.['status']).toBe('pending_accept');
    expect(String(t1?.['wait_reason'] ?? '')).toMatch(/^awaiting_human_accept:/);
    expect(t3?.['status']).toBe('queued');

    // Landing run and acceptance record must both be waiting_human / pending_human (NOT failed_error / landing_failed).
    const db = openSqlite(h.iterationDbPath);
    try {
      const lr = db
        .prepare(`SELECT state, failure_reason FROM landing_runs WHERE iteration_id = ? AND task_id = 'T1' ORDER BY created_at DESC LIMIT 1`)
        .get('f6-legacy-overlap-wait');
      expect(lr?.['state']).toBe('waiting_human');
      expect(lr?.['failure_reason']).toBe('fallback_branch_not_granted');

      const ar = db
        .prepare(`SELECT status, landing_status FROM acceptance_records WHERE iteration_id = ? AND task_id = 'T1' ORDER BY acceptance_no DESC LIMIT 1`)
        .get('f6-legacy-overlap-wait');
      expect(ar?.['status']).toBe('pending_human');
      expect(ar?.['landing_status']).toBe('waiting_human');
    } finally {
      db.close();
    }

    // No unauthorized fallback branch created; human file intact; T2's file landed in checkout.
    const fallbackBranches = execFileSync('git', ['branch', '--list', 'iteration/*'], {
      cwd: h.workDir,
      encoding: 'utf8',
    }).trim();
    expect(fallbackBranches).toBe('');
    expect(fs.readFileSync(path.join(h.workDir, 'overlap.txt'), 'utf8')).toBe(humanOverlap);
    expect(fs.readFileSync(path.join(h.workDir, 'independent.txt'), 'utf8')).toBe('agent-t2-version\n');

    // Human removes their conflicting file and accepts T1 -> T1 lands onto main and wakes downstream T3.
    fs.unlinkSync(path.join(h.workDir, 'overlap.txt'));
    await h.callIteration('iteration.acceptance.human.accept', {
      iterationId: 'f6-legacy-overlap-wait',
      taskId: 'T1',
      actor: 'human:owner-1',
    });

    await h.waitForAllAccepted('f6-legacy-overlap-wait', ['T1', 'T2', 'T3'], 40_000);
    expect(h.confirmationCards(cardsIndexAfterStartup)).toHaveLength(0);
    expect(fs.readFileSync(path.join(h.workDir, 'overlap.txt'), 'utf8')).toBe('agent-t1-version\n');
    expect(fs.readFileSync(path.join(h.workDir, 'downstream.txt'), 'utf8')).toBe('agent-t3-version\n');
  }, 90_000);
});
