/**
 * Iteration Board, Task Actions & Lifecycle View Integration Tests (I43 / D1c).
 *
 * Runs the real fleetherd Daemon + compiled `plugins/iteration/bin/iteration`
 * through `daemon.gatewayPlugins().views()` to verify:
 * 1. `ui.iteration.board` returns 6 columns with `waiting_human` first + active limits.
 * 2. Task detail & actions (`mark-confirm`, `priority`, `reopen` with downstream `needs_recheck`,
 *    `skip`, `reject` validation).
 * 3. Lifecycle view RPCs (`pause-scheduling`, `pause-immediate`, `resume`,
 *    `confirm.request` -> C5b card posted, `confirm.cancel`, `terminate`, `delete`).
 *
 * Prerequisites:
 *   OFFLOAD=0 node plugins/iteration/build.mjs --native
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

async function bootHarness(): Promise<IterationTestHarness> {
  const h = await startIterationHarness();
  activeHarnesses.add(h);
  return h;
}

async function openBoardView(h: IterationTestHarness, sessionKey = 'web:d1c-human') {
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
  return { opened, callView, views, sessionKey };
}

describe('Iteration D1c board, task actions, and lifecycle view RPCs', () => {
  it('serves 6-column board with waiting_human first and supports task actions', async () => {
    const h = await bootHarness();
    h.seedIterationAndTasks({
      iterationId: 'iter-d1c-1',
      title: 'D1c Board Test',
      direction: 'Verify board columns and task actions',
      status: 'running',
      tasks: [
        { id: 'T1', title: 'Accepted parent', status: 'accepted', priority: 20 },
        { id: 'T2', title: 'Downstream queued', status: 'queued', priority: 10 },
        { id: 'T3', title: 'Needs human accept', status: 'pending_accept', awaitsPerson: true, priority: 30 },
        { id: 'T4', title: 'Running task', status: 'running', priority: 15 },
        { id: 'T5', title: 'Verifying task', status: 'verifying', priority: 12 },
        { id: 'T6', title: 'Blocked task', status: 'blocked', priority: 5 },
      ],
      edges: [{ taskId: 'T2', dependsOnTaskId: 'T1' }],
    });

    const { callView } = await openBoardView(h);

    const board = await callView<{
      columns: Array<{ id: string; count: number; tasks: Array<{ id: string; canAccept: boolean; canReject: boolean }> }>;
      lifecycle: { status: string; canPauseScheduling: boolean; canTerminate: boolean };
    }>('ui.iteration.board', { iterationId: 'iter-d1c-1' });

    expect(board.columns.map((c) => c.id)).toEqual([
      'waiting_human',
      'running',
      'verifying',
      'queued',
      'blocked',
      'done',
    ]);
    expect(board.columns[0]?.tasks.map((t) => t.id)).toEqual(['T3']);
    expect(board.columns[0]?.tasks[0]?.canAccept).toBe(true);
    expect(board.columns[0]?.tasks[0]?.canReject).toBe(true);
    expect(board.lifecycle.status).toBe('running');
    expect(board.lifecycle.canPauseScheduling).toBe(true);

    // Task detail shows affectedDownstream for T1
    const detail = await callView<{
      task: { id: string; version: number };
      affectedDownstream: string[];
      canReopen: boolean;
    }>('ui.iteration.task.detail', { iterationId: 'iter-d1c-1', taskId: 'T1' });
    expect(detail.affectedDownstream).toEqual(['T2']);
    expect(detail.canReopen).toBe(true);

    // Mark T2 for human confirmation & update priority
    await callView('ui.iteration.task.mark-confirm', {
      iterationId: 'iter-d1c-1',
      taskId: 'T2',
      requireHuman: true,
      reason: 'Need manual review',
    });
    const prio = await callView<{ task: { priority: number } }>('ui.iteration.task.priority', {
      iterationId: 'iter-d1c-1',
      taskId: 'T2',
      priority: 88,
    });
    expect(prio.task.priority).toBe(88);

    // Reopen T1 -> T2 becomes needs_recheck
    const reopened = await callView<{ task: { status: string } }>('ui.iteration.task.reopen', {
      iterationId: 'iter-d1c-1',
      taskId: 'T1',
      expectedVersion: detail.task.version,
      reason: 'Edge case discovered',
    });
    expect(reopened.task.status).toBe('reopened');

    const t2Detail = await callView<{
      task: { needsRecheck: boolean };
      humanConfirmMarked: boolean;
    }>('ui.iteration.task.detail', { iterationId: 'iter-d1c-1', taskId: 'T2' });
    expect(t2Detail.task.needsRecheck).toBe(true);
    expect(t2Detail.humanConfirmMarked).toBe(true);

    // Skip T2
    const skipped = await callView<{ task: { status: string } }>('ui.iteration.task.skip', {
      iterationId: 'iter-d1c-1',
      taskId: 'T2',
      reason: 'Deferred',
    });
    expect(skipped.task.status).toBe('skipped');

    // Reject without reason must fail
    await expect(
      callView('ui.iteration.task.reject', {
        iterationId: 'iter-d1c-1',
        taskId: 'T3',
        reason: '   ',
      }),
    ).rejects.toThrow();
  });

  it('supports lifecycle pause modes, resume, confirmation card request/cancel, terminate, and delete', async () => {
    const h = await bootHarness();
    h.seedIterationAndTasks({
      iterationId: 'iter-d1c-life',
      title: 'D1c Lifecycle Test',
      direction: 'Verify pause/resume/terminate/delete from view',
      status: 'running',
      tasks: [{ id: 'T1', title: 'Queued task', status: 'queued', priority: 10 }],
    });

    const { callView } = await openBoardView(h);

    // Pause scheduling -> Pause immediate -> Resume
    const p1 = await callView<{ result: { status: string } }>(
      'ui.iteration.lifecycle.pause-scheduling',
      { iterationId: 'iter-d1c-life', reason: 'Wait for review' },
    );
    expect(p1.result.status).toBe('paused_scheduling');

    const p2 = await callView<{ result: { status: string } }>(
      'ui.iteration.lifecycle.pause-immediate',
      { iterationId: 'iter-d1c-life', reason: 'Stop immediately' },
    );
    expect(p2.result.status).toBe('paused_immediate');

    const r1 = await callView<{ result: { status: string } }>('ui.iteration.lifecycle.resume', {
      iterationId: 'iter-d1c-life',
    });
    expect(r1.result.status).toBe('running');

    // Request confirmation -> cancel confirmation
    const req = await callView<{ confirmation: { confirmationId: string; action: string } }>(
      'ui.iteration.lifecycle.confirm.request',
      { iterationId: 'iter-d1c-life', action: 'terminate' },
    );
    expect(req.confirmation.action).toBe('terminate');
    expect(req.confirmation.confirmationId).toBeTruthy();

    await callView('ui.iteration.lifecycle.confirm.cancel', {
      confirmationId: req.confirmation.confirmationId,
    });

    // Terminate then Delete
    const termConf = await callView<{ confirmation: { confirmationId: string } }>(
      'ui.iteration.lifecycle.confirm.request',
      { iterationId: 'iter-d1c-life', action: 'terminate', skipCard: true },
    );
    const term = await callView<{ result: { status: string } }>(
      'ui.iteration.lifecycle.terminate',
      {
        iterationId: 'iter-d1c-life',
        confirmationId: termConf.confirmation.confirmationId,
        confirmed: true,
        reason: 'Done',
      },
    );
    expect(term.result.status).toBe('terminated');

    const delConf = await callView<{ confirmation: { confirmationId: string } }>(
      'ui.iteration.lifecycle.confirm.request',
      { iterationId: 'iter-d1c-life', action: 'delete', skipCard: true },
    );
    const del = await callView<{ result: { deleted: boolean } }>('ui.iteration.lifecycle.delete', {
      iterationId: 'iter-d1c-life',
      confirmationId: delConf.confirmation.confirmationId,
      confirmed: true,
      reason: 'Cleanup',
    });
    expect(del.result.deleted).toBe(true);
  });
});
