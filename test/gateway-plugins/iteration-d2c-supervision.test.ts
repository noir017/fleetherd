/**
 * Iteration Memory, Execution History, Authorization & Pending Decisions
 * Integration Tests (I45 / D2c).
 *
 * Runs the real fleetherd Daemon + compiled `plugins/iteration/bin/iteration`
 * through `daemon.gatewayPlugins().views()` and `entries()` to verify:
 * 1. Memory CRUD, human protection, revision history, `version_conflict` on
 *    concurrent edit, and strict iteration isolation.
 * 2. Execution history timeline (task/actor filters, topic links), manager call
 *    costs, and graceful handling when retrospective_runs is absent.
 * 3. Startup scope grant inspection & revocation, plus human-only external
 *    plugin collaboration access levels.
 * 4. Cross-iteration "Needs Decision" ("等我定") aggregation, inline actions,
 *    and sidebar badge (`iterations-nav`) sync & persistence across gateway restart.
 *
 * Prerequisites:
 *   OFFLOAD=0 node plugins/iteration/build.mjs --native
 */
import { createRequire } from 'node:module';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

interface SqliteDatabase {
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}

function openSqlite(dbPath: string): SqliteDatabase {
  const mod = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync: new (file: string) => SqliteDatabase;
  };
  return new mod.DatabaseSync(dbPath);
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

async function bootHarness(): Promise<IterationTestHarness> {
  const h = await startIterationHarness();
  activeHarnesses.add(h);
  return h;
}

async function openIterationsView(h: IterationTestHarness, sessionKey = 'web:d2c-human') {
  const views = h.daemon().gatewayPlugins().views();
  const opened = await views.open({
    plugin: 'iteration',
    view: 'iterations',
    sessionKey,
  });
  if (!opened.ok) {
    throw new Error(`failed to open iterations view (${opened.code}): ${opened.error}`);
  }
  const callView = async <T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> => {
    const res = await views.call({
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
  const callViewRaw = async (method: string, params?: Record<string, unknown>) =>
    views.call({
      instance: opened.instance,
      sessionKey,
      method,
      params,
    });
  return { opened, callView, callViewRaw, views, sessionKey };
}

function getIterationsBadge(h: IterationTestHarness): number | string | null | undefined {
  const list = h.daemon().gatewayPlugins().entries().listEntries();
  return list.find((e) => e.pluginId === 'iteration' && e.id === 'iterations-nav')?.badge;
}

describe('Iteration D2c memory, history, grants, and decisions inbox', () => {
  it('supports memory CRUD, human protection, version_conflict, and iteration isolation', async () => {
    const h = await bootHarness();
    h.seedIterationAndTasks({
      iterationId: 'iter-mem-1',
      title: 'Memory Iter 1',
      status: 'running',
      tasks: [{ id: 'T1', title: 'Task 1', status: 'queued' }],
    });
    h.seedIterationAndTasks({
      iterationId: 'iter-mem-2',
      title: 'Memory Iter 2',
      status: 'running',
      tasks: [{ id: 'T2', title: 'Task 2', status: 'queued' }],
    });

    const { callView, callViewRaw } = await openIterationsView(h);

    // Create memory in iter-mem-1
    const created = await callView<{
      note: { key: string; title: string; version: number; humanProtected: boolean };
    }>('ui.iteration.memory.put', {
      iterationId: 'iter-mem-1',
      key: 'db-rule',
      category: 'constraint',
      title: 'No schema drops',
      content: 'Never drop production tables.',
      pinned: true,
    });
    expect(created.note.key).toBe('db-rule');
    expect(created.note.humanProtected).toBe(true);
    expect(created.note.version).toBe(1);

    // Create separate memory in iter-mem-2
    await callView('ui.iteration.memory.put', {
      iterationId: 'iter-mem-2',
      key: 'other-rule',
      category: 'decision',
      title: 'Other iteration only',
      content: 'Must not leak into iter-mem-1.',
    });

    // Verify strict iteration isolation
    const list1 = await callView<{ notes: Array<{ key: string }> }>('ui.iteration.memory.list', {
      iterationId: 'iter-mem-1',
    });
    expect(list1.notes.map((n) => n.key)).toEqual(['db-rule']);

    // Update memory with matching expectedVersion
    const updated = await callView<{
      note: { key: string; version: number; content: string; humanProtected: boolean };
    }>('ui.iteration.memory.put', {
      iterationId: 'iter-mem-1',
      key: 'db-rule',
      category: 'constraint',
      title: 'No schema drops',
      content: 'Never drop production tables without backup.',
      expectedVersion: 1,
    });
    expect(updated.note.version).toBe(2);
    expect(updated.note.humanProtected).toBe(true);

    // Concurrent edit with stale expectedVersion returns version_conflict with latest
    const conflict = await callViewRaw('ui.iteration.memory.put', {
      iterationId: 'iter-mem-1',
      key: 'db-rule',
      category: 'constraint',
      title: 'Stale title',
      content: 'Stale content',
      expectedVersion: 1,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('plugin_error');
      const data = conflict.data as
        | { code?: string; latest?: { version?: number; content?: string } }
        | undefined;
      expect(data?.code).toBe('version_conflict');
      expect(data?.latest?.version).toBe(2);
      expect(data?.latest?.content).toContain('without backup');
    }

    // Revision history records both edits
    const detail = await callView<{
      note: { version: number };
      revisions: Array<{ version: number; editedBy: string }>;
    }>('ui.iteration.memory.get', {
      iterationId: 'iter-mem-1',
      key: 'db-rule',
    });
    expect(detail.note.version).toBe(2);
    expect(detail.revisions.length).toBeGreaterThanOrEqual(2);

    // Delete removes the note
    await callView('ui.iteration.memory.delete', {
      iterationId: 'iter-mem-1',
      key: 'db-rule',
    });
    const afterDelete = await callView<{ notes: Array<{ key: string }> }>('ui.iteration.memory.list', {
      iterationId: 'iter-mem-1',
    });
    expect(afterDelete.notes).toEqual([]);
  });

  it('serves execution history timeline, manager calls, and scope/collab grants', async () => {
    const h = await bootHarness();
    const grant = await h.approveScopeGrantByClick({
      scopeId: 'iter-hist-1',
      roots: [h.workDir],
      agents: ['worker-a'],
      purposes: ['execute', 'verify'],
      commands: {
        prepare: ['npm ci'],
        check: ['npm test'],
      },
      git: { allowPush: false },
    });

    h.seedIterationAndTasks({
      iterationId: 'iter-hist-1',
      title: 'History & Grants Iter',
      status: 'running',
      tasks: [{ id: 'T1', title: 'Implement API', status: 'running' }],
    });

    // Link scope_grant_id + seed execution event & manager turn in SQLite
    const db = openSqlite(h.iterationDbPath);
    try {
      const nowMs = Date.now();
      db.prepare(
        `INSERT INTO events (event_id, iteration_id, task_id, kind, actor, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'ev-d2c-1',
        'iter-hist-1',
        'T1',
        'execution.started',
        'agent:worker-a',
        JSON.stringify({ topicId: 'web:main/topic-t1', summary: 'Started API implementation' }),
        nowMs,
      );
      db.prepare(
        `INSERT INTO usage_turn_reports (
           idempotency_key, iteration_id, task_id, scope, topic_id, turn_id, agent_id,
           day_key, usage_status, input_tokens, output_tokens, total_tokens, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'idem-mgr-1',
        'iter-hist-1',
        '',
        'manager',
        'web:main/topic-mgr',
        'turn-mgr-1',
        'manager',
        '2026-12-28',
        'ok',
        1200,
        350,
        1550,
        nowMs - 60_000,
      );
      db.prepare(
        `INSERT INTO retrospective_runs (
           iteration_id, run_no, operation_id, state, trigger_reasons_json,
           topic_id, agent_id, model, report_json, report_markdown,
           plan_status, input_tokens, output_tokens, total_tokens, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'iter-hist-1',
        1,
        'op-retro-e2e-1',
        'completed',
        JSON.stringify(['completed_count', 'human']),
        'web:main/topic-retro-1',
        'manager',
        'mock-model',
        JSON.stringify({ summary: 'Completed API work smoothly' }),
        '### 做成什么\n- 完成核心接口\n\n### 下一步\n- 推进集成测试',
        'none',
        1100,
        550,
        1650,
        nowMs - 30_000,
        nowMs - 10_000,
      );
    } finally {
      db.close();
    }

    const { callView } = await openIterationsView(h);

    // History timeline, manager calls & C9c retrospective reports
    const hist = await callView<{
      events: Array<{ kind: string; taskId: string; actor: string; topicId?: string }>;
      managerCalls: Array<{ reason: string; totalTokens: number }>;
      retrospectives: Array<{
        runNo: number;
        state: string;
        topicId?: string;
        triggerReasons: string[];
        reportMarkdown: string;
        totalTokens: number;
      }>;
    }>('ui.iteration.history.list', {
      iterationId: 'iter-hist-1',
      taskId: 'T1',
    });
    expect(hist.events.length).toBe(1);
    expect(hist.events[0]?.kind).toBe('execution.started');
    expect(hist.events[0]?.topicId).toBe('web:main/topic-t1');
    expect(hist.managerCalls.length).toBe(1);
    expect(hist.managerCalls[0]?.totalTokens).toBe(1550);
    expect(hist.retrospectives.length).toBe(1);
    expect(hist.retrospectives[0]?.runNo).toBe(1);
    expect(hist.retrospectives[0]?.topicId).toBe('web:main/topic-retro-1');
    expect(hist.retrospectives[0]?.triggerReasons).toEqual(['completed_count', 'human']);
    expect(hist.retrospectives[0]?.reportMarkdown).toContain('完成核心接口');
    expect(hist.retrospectives[0]?.totalTokens).toBe(1650);

    // Grants: startup scope grant visible, then revocable
    const grantsBefore = await callView<{
      scopeGrants: Array<{
        grantId: string;
        active: boolean;
        agents: string[];
        purposes: string[];
      }>;
    }>('ui.iteration.grants.get', { iterationId: 'iter-hist-1' });
    const foundBefore = grantsBefore.scopeGrants.find((g) => g.grantId === grant.grantId);
    expect(foundBefore).toBeDefined();
    expect(foundBefore?.active).toBe(true);
    expect(foundBefore?.agents).toContain('worker-a');

    await callView('ui.iteration.grants.revoke-scope', {
      iterationId: 'iter-hist-1',
      grantId: grant.grantId,
      reason: 'User revoked from grants tab',
    });

    const grantsAfter = await callView<{
      scopeGrants: Array<{ grantId: string; active: boolean }>;
    }>('ui.iteration.grants.get', { iterationId: 'iter-hist-1' });
    const foundAfter = grantsAfter.scopeGrants.find((g) => g.grantId === grant.grantId);
    expect(foundAfter?.active).toBe(false);

    // External plugin collaboration grants (C9d)
    await callView('collab.grants.set', {
      iterationId: 'iter-hist-1',
      callerPluginId: 'observer-plugin',
      level: 'observe',
    });
    const collabList = await callView<{
      grants: Array<{ callerPluginId: string; level: string }>;
    }>('collab.grants.list', { iterationId: 'iter-hist-1' });
    expect(collabList.grants.find((g) => g.callerPluginId === 'observer-plugin')?.level).toBe(
      'observe',
    );
  });

  it('aggregates cross-iteration decisions and keeps sidebar badge across gateway restart', async () => {
    const h = await bootHarness();
    // iter-dec-2 has no startup authorization: nothing can start in it, so that waits for the person as well.
    const authorize = (iterationId: string) =>
      h.approveScopeGrantByClick({ scopeId: iterationId, roots: [h.workDir], agents: ['worker-a'], purposes: ['work'] });
    h.seedIterationAndTasks({
      iterationId: 'iter-dec-1',
      title: 'Alpha Iter',
      status: 'running',
      tasks: [
        { id: 'T1', title: 'Review output', status: 'pending_accept', awaitsPerson: true },
        { id: 'T2', title: 'Stuck build', status: 'blocked' },
      ],
    });
    h.seedIterationAndTasks({
      iterationId: 'iter-dec-2',
      title: 'Beta Iter',
      status: 'running',
      tasks: [{ id: 'T3', title: 'Queued task', status: 'queued' }],
    });

    await authorize('iter-dec-1');

    // Seed a pending suggestion in iter-dec-2
    const db = openSqlite(h.iterationDbPath);
    try {
      const nowMs = Date.now();
      db.prepare(
        `INSERT INTO collab_suggestions (id, iteration_id, task_id, caller_plugin_id, kind, title, body, status, operation_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'sug-1',
        'iter-dec-2',
        '',
        'qa-helper',
        'general',
        'Add smoke test',
        'Run smoke check before landing.',
        'open',
        '',
        nowMs,
        nowMs,
      );
    } finally {
      db.close();
    }

    // Trigger badge sync via a view call or wait for startup/refresh
    const { callView } = await openIterationsView(h);
    const decisions = await callView<{
      totalCount: number;
      items: Array<{ id: string; kind: string; iterationId: string }>;
    }>('ui.decisions.list', {});
    expect(decisions.items.map((i) => [i.kind, i.iterationId]).sort()).toEqual([
      ['acceptance', 'iter-dec-1'],
      ['blocked', 'iter-dec-1'],
      ['grant_reauth', 'iter-dec-2'],
      ['suggestion', 'iter-dec-2'],
    ]);
    expect(decisions.totalCount).toBe(4);

    // Restart gateway and verify sidebar badge automatically restores to 4
    await h.restartGateway();
    await waitFor(
      () => getIterationsBadge(h) === 4,
      {
        timeoutMs: 15_000,
        intervalMs: 100,
        label: 'sidebar badge restores to 4 after gateway restart',
        diagnose: () =>
          JSON.stringify({
            entries: h.daemon().gatewayPlugins().entries().listEntries(),
            plugins: h.daemon().gatewayPlugins().list(),
          }),
      },
    );

    // Resolve all 4 items via view RPCs
    const { callView: callAfterRestart } = await openIterationsView(h);
    await callAfterRestart('ui.iteration.task.skip', {
      iterationId: 'iter-dec-1',
      taskId: 'T1',
      reason: 'Resolved in test',
    });
    await callAfterRestart('ui.iteration.task.skip', {
      iterationId: 'iter-dec-1',
      taskId: 'T2',
      reason: 'Not needed',
    });
    await callAfterRestart('ui.decisions.suggestion.decide', {
      suggestionId: 'sug-1',
      decision: 'dismissed',
    });

    await authorize('iter-dec-2');

    const emptyDec = await callAfterRestart<{ items: unknown[]; totalCount: number }>('ui.decisions.list', {});
    expect(emptyDec.items).toEqual([]);
    expect(emptyDec.totalCount).toBe(0);

    // Sidebar badge hides (null) when pending count reaches 0
    await waitFor(
      () => getIterationsBadge(h) === null,
      { timeoutMs: 15_000, intervalMs: 100, label: 'sidebar badge hides when pending count reaches 0' },
    );
  });
});
