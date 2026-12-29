/**
 * Real-gateway integration test for R7 post-start task additions (`ui.iteration.tasks.add`)
 * verifying that newly added tasks are immediately dispatched by R1's sweep/nudge loop.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
  type ScriptedAction,
  type ScriptedRule,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

const harnesses = new Set<IterationTestHarness>();

beforeAll(() => {
  assertBuiltIterationPlugin();
});

afterEach(async () => {
  for (const h of [...harnesses]) {
    harnesses.delete(h);
    await h.stop();
  }
});

const done = (task: string): ScriptedAction => ({
  type: 'submit_result',
  summary: `did ${task}`,
  writeFiles: { [`${task}.txt`]: `${task}\n` },
  gitCommitMessage: task,
});

const work = (task: string, action: ScriptedAction = done(task)): ScriptedRule => ({
  agentId: 'worker-a',
  promptIncludes: `Task: ${task}`,
  action,
});

const held = (task: string, file: string): ScriptedRule =>
  work(task, { type: 'slow', waitForFile: file, touchFile: `${file}.${task}`, then: done(task) });

async function setupRig() {
  const h = await startIterationHarness({ agents: ['worker-a'] });
  harnesses.add(h);
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: h.workDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('checkout', '-q', '-B', 'main');
  git('config', 'user.email', 'owner@example.test');
  git('config', 'user.name', 'Owner');

  const views = h.daemon().gatewayPlugins().views();
  const sessionKey = 'owner-web-session';
  const opened = await views.open({ plugin: 'iteration', view: 'iterations', sessionKey });
  if (!opened.ok) throw new Error(opened.error);

  const callView = async <T = Record<string, unknown>>(method: string, params?: unknown) =>
    views.call({ instance: opened.instance, sessionKey, method, params }) as Promise<
      { ok: true; result: T } | { ok: false; error: string }
    >;

  const view = async <T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> => {
    const res = await callView<T>(method, params);
    if (!res.ok) throw new Error(`${method}: ${res.error}`);
    return res.result;
  };

  const rows = (sql: string): Record<string, unknown>[] => {
    const db = new DatabaseSync(h.iterationDbPath, { readOnly: true });
    try {
      return db.prepare(sql).all() as Record<string, unknown>[];
    } finally {
      db.close();
    }
  };

  const statuses = (id: string): string =>
    rows(`SELECT id, status FROM tasks WHERE iteration_id = '${id}' ORDER BY id`)
      .map((t) => `${String(t.id)}=${String(t.status)}`)
      .join(' ');

  const diagnose = (): string =>
    JSON.stringify({
      tasks: rows('SELECT id, status, wait_reason FROM tasks ORDER BY id'),
      landing: rows('SELECT task_id, state, failure_reason FROM landing_runs'),
      events: rows('SELECT kind, task_id, substr(payload_json, 1, 200) AS p FROM events ORDER BY seq DESC LIMIT 8'),
    });

  return {
    h,
    git,
    gate: (name: string) => path.join(h.rootDir, name),
    callView,
    view,
    statuses,
    diagnose,
  };
}

describe('R7 post-start task addition with R1 sweep dispatch', () => {
  it('immediately dispatches tasks added via ui.iteration.tasks.add and lands them on main', async () => {
    const r = await setupRig();
    const gateFile = r.gate('go');
    r.h.setScenario({ rules: [held('T1', gateFile), work('T2'), work('T3')] });

    const started = await r.view<{ iterationId: string }>('ui.create.start', {
      template: 'checklist',
      title: 'post-start add test',
      direction: 'add tasks while running',
      host: 'local',
      directory: r.h.workDir,
      workspaceMode: 'worktree',
      targetBranch: 'main',
      checklistText: 'T1: initial held task',
      roles: { worker: [{ agentId: 'worker-a' }], reviewer: [], manager: [] },
      maxConcurrency: 2,
      verificationMode: 'none',
      acceptanceMode: 'auto',
      planReviewMode: 'first_review',
      commands: { prepare: [], check: [], post: [] },
    });
    const id = started.iterationId;

    await waitFor(() => fs.existsSync(`${gateFile}.T1`), {
      timeoutMs: 20_000,
      label: 'T1 started',
      diagnose: r.diagnose,
    });

    // Add T2 and dependent T3 while T1 is still running.
    const added = await r.view<{ addedCount: number; taskIds: string[]; requiresHuman: boolean }>(
      'ui.iteration.tasks.add',
      {
        iterationId: id,
        text: 'T2: added while running\nT3: depends on added -> T2',
      },
    );
    expect(added.addedCount).toBe(2);
    expect(added.taskIds).toEqual(['T2', 'T3']);
    expect(added.requiresHuman).toBe(false);

    // R1's nudge/sweep must pick up T2 immediately and then T3 without releasing T1.
    await waitFor(() => r.statuses(id) === 'T1=running T2=accepted T3=accepted', {
      timeoutMs: 30_000,
      label: 'T2 and T3 dispatched and accepted while T1 is still running',
      diagnose: r.diagnose,
    });

    // Release T1 and verify everything lands cleanly on main.
    fs.writeFileSync(gateFile, '');
    await waitFor(() => r.statuses(id) === 'T1=accepted T2=accepted T3=accepted', {
      timeoutMs: 30_000,
      label: 'all three tasks accepted',
      diagnose: r.diagnose,
    });

    expect(r.git('show', 'main:T1.txt')).toBe('T1');
    expect(r.git('show', 'main:T2.txt')).toBe('T2');
    expect(r.git('show', 'main:T3.txt')).toBe('T3');

    // Validation rejection: cycle and missing dependency must be rejected without mutating tasks.
    const badDep = await r.callView('ui.iteration.tasks.add', {
      iterationId: id,
      text: 'T4: broken -> T999',
    });
    expect(badDep.ok).toBe(false);

    const cycle = await r.callView('ui.iteration.tasks.add', {
      iterationId: id,
      text: 'T4: a -> T5\nT5: b -> T4',
    });
    expect(cycle.ok).toBe(false);

    expect(r.statuses(id)).toBe('T1=accepted T2=accepted T3=accepted');
  }, 90_000);
});
