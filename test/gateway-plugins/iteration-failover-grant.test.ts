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
  readonly workers: readonly string[];
  readonly reviewers: readonly string[];
  readonly maxConcurrency?: number;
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
    git: { targetBranches: ['main'], allowPush: false },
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
});
