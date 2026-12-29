// An iteration with several candidates per role, started through the real plugin, and what its database says.
import { openSqlite, type CrashTestHarness } from './iteration-crash-helpers.js';
import type { ScriptedRule } from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

export interface MultiCandidateSetup {
  readonly iterationId: string;
  readonly tasks: readonly { readonly id: string; readonly title: string; readonly description: string }[];
  readonly deps?: readonly { readonly taskId: string; readonly dependsOn: string }[];
  readonly workers: readonly string[];
  readonly reviewers: readonly string[];
  readonly maxConcurrency?: number;
  readonly isolated?: boolean; // each attempt in a directory of its own instead of a worktree
  readonly gitGrant?: {
    readonly targetBranches: readonly string[];
    readonly branchPrefixes?: readonly string[];
    readonly allowPush: boolean;
    readonly allowCheckoutFastForward?: boolean;
  };
}

export async function setupIteration(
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

  if (opts.isolated) {
    await h.callIteration('iteration.workspace.policy.set', {
      iterationId: opts.iterationId, mode: 'isolated_dir', host: 'local', baseRoot: h.workDir, actor: 'human:owner-1',
    });
  }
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
    useWorktree: !opts.isolated,
    grantId: grant.grantId,
    scopeId: opts.iterationId,
    purpose: 'work',
    approvedAgents: allAgents,
  });
  if (!opts.isolated) await h.callIteration('iteration.landing.config.set', {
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

export function getTaskRow(dbPath: string, iterationId: string, taskId: string): Record<string, unknown> | undefined {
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

export function getRecoveryRow(dbPath: string, iterationId: string, taskId: string): Record<string, unknown> | undefined {
  const db = openSqlite(dbPath);
  try {
    return db
      .prepare(`SELECT state, retry_count, handoff_count, next_retry_at, failure_class FROM task_recovery_states WHERE iteration_id = ? AND task_id = ?`)
      .get(iterationId, taskId);
  } finally {
    db.close();
  }
}

/** The scripted agents' steps: `worker-a: done(T1)`, in the order a scenario tries them. */
export const steps = {
  done(taskId: string, extra: Partial<ScriptedRule> = {}): ScriptedRule {
    return {
      agentId: 'worker-a',
      promptIncludes: `Task: ${taskId}`,
      ...extra,
      action: {
        type: 'submit_result',
        status: 'succeeded',
        summary: `${taskId} is done`,
        writeFiles: { [`${taskId}.txt`]: `${taskId}\n` },
        gitCommitMessage: `feat(${taskId}): add ${taskId}.txt`,
        artifacts: [{ kind: 'file', title: `${taskId}.txt`, relPath: `${taskId}.txt` }],
      },
    };
  },
  verdict(verdict: 'pass' | 'reject', extra: Partial<ScriptedRule> = {}): ScriptedRule {
    return {
      agentId: 'reviewer-a',
      ...extra,
      action: {
        type: 'submit_verification',
        verdict,
        summary: verdict === 'pass' ? 'looks right' : 'the second line is missing',
        evidence: [{ kind: 'command', command: 'cat *.txt', exitCode: 0, summary: 'read it' }],
      },
    };
  },
  says(message: string, extra: Partial<ScriptedRule> = {}): ScriptedRule {
    return { agentId: 'worker-a', ...extra, action: { type: 'error', message } };
  },
};

/** The prompts an agent was given, in order. */
export function prompts(h: CrashTestHarness, agentId: string): string[] {
  return h.readTrace().filter((e) => e.agentId === agentId && e.event === 'prompt_received').map((e) => String(e.prompt ?? ''));
}

/** Waits until recovery has put a task off, and has its time come now instead of in half a minute. */
export async function comeDue(h: CrashTestHarness, iterationId: string, taskId: string, state: string): Promise<void> {
  await waitFor(() => getRecoveryRow(h.iterationDbPath, iterationId, taskId)?.['state'] === state, {
    timeoutMs: 20_000,
    intervalMs: 100,
    label: `${taskId} is ${state}`,
    diagnose: () => JSON.stringify([getTaskRow(h.iterationDbPath, iterationId, taskId), getRecoveryRow(h.iterationDbPath, iterationId, taskId)]),
  });
  const db = openSqlite(h.iterationDbPath);
  try {
    db.prepare(`UPDATE task_recovery_states SET next_retry_at = 1 WHERE iteration_id = ? AND task_id = ?`).run(iterationId, taskId);
    db.prepare(`UPDATE agent_health SET cooldown_until = 1, next_check_at = 1 WHERE status <> 'available'`).run();
  } finally {
    db.close();
  }
  await h.callIteration('iteration.recovery.tick', { iterationId });
}
