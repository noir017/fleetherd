/**
 * Iteration R3 Startup & Authorization Integration Tests (E1b B1/B2, E1c B1/B6).
 *
 * 1. Check command failure blocks landing: code never reaches target branch `main`.
 * 2. Revoking a startup scope grant exposes one-click re-authorization in Grants & Decisions,
 *    preserves commands, recovers revoke-blocked tasks, and completes downstream tasks.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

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

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function ensureMainBranch(cwd: string): string {
  try {
    return gitIn(cwd, 'rev-parse', '--verify', 'refs/heads/main');
  } catch {
    gitIn(cwd, 'branch', '-M', 'main');
    return gitIn(cwd, 'rev-parse', '--verify', 'refs/heads/main');
  }
}

interface BoardTask {
  id: string;
  status: string;
  waitReason?: string;
}

interface BoardResponse {
  columns: { id: string; tasks: BoardTask[] }[];
}

function findBoardTask(board: BoardResponse, taskId: string): BoardTask | undefined {
  for (const col of board.columns ?? []) {
    const found = col.tasks?.find((t) => t.id === taskId);
    if (found) return found;
  }
  return undefined;
}

describe('Iteration R3 startup commands & one-click re-authorization', () => {
  it('runs configured check command on landing and refuses to merge failing code into main', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 't1-missing-file',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T1 wrote feature.txt without required marker',
              writeFiles: {
                'feature.txt': 'unverified-change\n',
              },
              gitCommitMessage: 'feat(T1): add feature.txt',
              artifacts: [{ kind: 'file', title: 'feature', relPath: 'feature.txt' }],
            },
          },
        ],
      },
    });

    const initialMainSha = ensureMainBranch(h.workDir);
    const viewMgr = h.daemon().gatewayPlugins()!.views();
    const sessionKey = 'owner-r3-cmd';

    const opened = await viewMgr.open({
      plugin: 'iteration',
      view: 'iterations',
      sessionKey,
    });
    if (!opened.ok) throw new Error(`views.open failed: ${opened.error}`);

    const callView = async <T>(method: string, params?: unknown): Promise<T> => {
      const res = await viewMgr.call({
        instance: opened.instance,
        sessionKey,
        method,
        params,
      });
      if (!res.ok) throw new Error(`view call ${method} failed (${res.code}): ${res.error}`);
      return res.result as T;
    };

    const started = await callView<{ iterationId: string }>('ui.create.start', {
      template: 'checklist',
      title: 'R3 Check Command Gate',
      host: 'local',
      directory: h.workDir,
      workspaceMode: 'worktree',
      targetBranch: 'main',
      checklistText: 'T1: Add feature without required marker',
      roles: { worker: [{ agentId: 'worker-a' }], reviewer: [], manager: [] },
      maxConcurrency: 1,
      verificationMode: 'none',
      acceptanceMode: 'auto',
      commands: {
        prepare: ['echo prep >> .r3-prep-ran'],
        check: ['test -f must-exist.txt'],
        post: ['echo post >> .r3-post-ran'],
      },
    });

    await waitFor(async () => {
      const board = await callView<BoardResponse>('ui.iteration.board', {
        iterationId: started.iterationId,
      });
      const t1 = findBoardTask(board, 'T1');
      return Boolean(t1 && t1.status !== 'queued' && t1.status !== 'running' && (t1.waitReason?.includes('landing_failed') || t1.status === 'blocked' || t1.status === 'failed'));
    }, {
      timeoutMs: 30_000,
      label: 'T1 landing check failure',
      diagnose: () => JSON.stringify(h.dumpIteration(started.iterationId)),
    });

    // Target branch main MUST NOT advance when check command fails.
    expect(gitIn(h.workDir, 'rev-parse', 'main')).toBe(initialMainSha);
    expect(fs.existsSync(path.join(h.workDir, 'feature.txt'))).toBe(false);
    expect(fs.existsSync(path.join(h.workDir, '.r3-post-ran'))).toBe(false);

    const board = await callView<BoardResponse>('ui.iteration.board', {
      iterationId: started.iterationId,
    });
    const t1 = findBoardTask(board, 'T1');
    expect(t1?.status).not.toBe('accepted');
  }, 60_000);

  it('recovers from grant revocation via one-click re-authorization while preserving commands and completing tasks', async () => {
    const h = await bootHarness({
      agents: ['worker-a'],
      initialScenario: {
        rules: [
          {
            id: 't1-work',
            promptIncludes: 'Task: T1',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T1 done',
              writeFiles: { 't1.txt': 't1\n' },
              gitCommitMessage: 'feat(T1): add t1.txt',
              artifacts: [{ kind: 'file', title: 't1', relPath: 't1.txt' }],
            },
          },
          {
            id: 't2-work',
            promptIncludes: 'Task: T2',
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'T2 done',
              writeFiles: { 't2.txt': 't2\n' },
              gitCommitMessage: 'feat(T2): add t2.txt',
              artifacts: [{ kind: 'file', title: 't2', relPath: 't2.txt' }],
            },
          },
        ],
      },
    });

    const viewMgr = h.daemon().gatewayPlugins()!.views();
    const sessionKey = 'owner-r3-reauth';
    ensureMainBranch(h.workDir);

    const opened = await viewMgr.open({
      plugin: 'iteration',
      view: 'iterations',
      sessionKey,
    });
    if (!opened.ok) throw new Error(`views.open failed: ${opened.error}`);

    const callView = async <T>(method: string, params?: unknown): Promise<T> => {
      const res = await viewMgr.call({
        instance: opened.instance,
        sessionKey,
        method,
        params,
      });
      if (!res.ok) throw new Error(`view call ${method} failed (${res.code}): ${res.error}`);
      return res.result as T;
    };

    const started = await callView<{ iterationId: string; grantId: string }>('ui.create.start', {
      template: 'checklist',
      title: 'R3 Reauth Recovery',
      host: 'local',
      directory: h.workDir,
      workspaceMode: 'worktree',
      targetBranch: 'main',
      checklistText: 'T1: First task\nT2: Second task -> T1',
      roles: { worker: [{ agentId: 'worker-a' }], reviewer: [], manager: [] },
      maxConcurrency: 1,
      verificationMode: 'none',
      acceptanceMode: 'auto',
      commands: {
        prepare: [],
        check: ['true'],
        post: [],
      },
    });

    // Revoke the startup scope grant immediately.
    await callView('ui.iteration.grants.revoke-scope', {
      iterationId: started.iterationId,
      grantId: started.grantId,
    });

    // Decisions queue must surface the re-authorization action.
    await waitFor(async () => {
      const dec = await callView<{
        items: { kind: string; iterationId: string }[];
      }>('ui.decisions.list', { iterationId: started.iterationId });
      return dec.items.some((item) => item.kind === 'grant_reauth' && item.iterationId === started.iterationId);
    }, { timeoutMs: 15_000, label: 'reauthorize decision item' });

    // One-click re-authorize without editing any settings.
    const reauth = await callView<{
      reauthorized: boolean;
      grantId: string;
    }>('ui.iteration.grants.reauthorize', {
      iterationId: started.iterationId,
    });
    expect(reauth.reauthorized).toBe(true);
    expect(reauth.grantId).toBeTruthy();
    expect(reauth.grantId).not.toBe(started.grantId);

    // Commands from the original grant must still be preserved on the new grant.
    const grantsView = await callView<{
      scopeGrants: {
        grantId: string;
        active: boolean;
        commands?: { prepare?: string[]; check?: string[]; post?: string[] };
        commandHashes?: { prepare?: string[]; check?: string[]; post?: string[] };
      }[];
    }>('ui.iteration.grants.get', { iterationId: started.iterationId });
    const activeGrant = grantsView.scopeGrants.find((g) => g.grantId === reauth.grantId);
    expect(activeGrant?.active).toBe(true);
    expect(activeGrant?.commands?.check).toContain('true');
    expect(activeGrant?.commandHashes?.check?.length ?? 0).toBeGreaterThan(0);

    // Both T1 and downstream T2 complete and land on main.
    await waitFor(async () => {
      const board = await callView<BoardResponse>('ui.iteration.board', {
        iterationId: started.iterationId,
      });
      return (
        findBoardTask(board, 'T1')?.status === 'accepted' &&
        findBoardTask(board, 'T2')?.status === 'accepted'
      );
    }, {
      timeoutMs: 30_000,
      label: 'T1 and T2 accepted after reauth',
      diagnose: () => JSON.stringify(h.dumpIteration(started.iterationId)),
    });

    expect(fs.existsSync(path.join(h.workDir, 't1.txt'))).toBe(true);
    expect(fs.existsSync(path.join(h.workDir, 't2.txt'))).toBe(true);
  }, 60_000);
});
