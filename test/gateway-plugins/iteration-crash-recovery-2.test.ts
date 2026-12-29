/**
 * T3 Crash Recovery Integration Tests — Part 2 (Moments 5..8).
 *
 * Uses a real fleetherd Daemon child process, real compiled iteration plugin,
 * real git repo + worktrees, and scripted ACP agents (worker-a, reviewer-a).
 *
 * Covers:
 * - Moment 5: Kill both (SIGKILL) during landing merge & check command execution
 * - Moment 6: Kill plugin (SIGKILL) right after target branch advanced, before marked accepted
 * - Moment 7: Kill gateway (SIGKILL) during rework after verification rejection
 * - Moment 8: Kill both (SIGKILL) after immediate pause; stays paused across restart until human resumes
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  buildStandardThreeTaskScenario,
  startCrashHarness,
  type CrashMetrics,
  type CrashTestHarness,
} from './iteration-crash-helpers.js';
import { assertBuiltIterationPlugin } from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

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

async function bootCrashHarness(
  opts?: Parameters<typeof startCrashHarness>[0]
): Promise<CrashTestHarness> {
  const h = await startCrashHarness(opts);
  activeHarnesses.add(h);
  return h;
}

function assertCleanThreeTaskOutcome(
  m: CrashMetrics,
  opts?: { readonly expectedDispatchesA?: number; readonly maxWorkSessions?: number }
): void {
  expect(m.confirmationCardsAfterStartup).toBe(0);
  expect(m.managerCalls).toBe(0);
  expect(m.landingsPerTask).toEqual({ A: 1, B: 1, C: 1 });
  expect(m.dispatchesPerTask['A']).toBe(opts?.expectedDispatchesA ?? 1);
  expect(m.dispatchesPerTask['B']).toBe(1);
  expect(m.dispatchesPerTask['C']).toBe(1);
  expect(m.workSessionsOpened).toBeGreaterThanOrEqual(3);
  expect(m.workSessionsOpened).toBeLessThanOrEqual(opts?.maxWorkSessions ?? 3);
  expect(m.firstParentCommitCount).toBe(4);
  expect(m.taskCommitSubjects).toEqual([
    'feat(A): add a.txt',
    'feat(B): add b.txt',
    'feat(C): add c.txt',
  ]);
}

describe('T3 crash recovery integration — part 2 (moments 5..8)', () => {
  it('moment 5 (merging & running check): SIGKILL both during landing check recovers without duplicate landing', async () => {
    const h = await bootCrashHarness();
    const checkStarted = path.join(h.rootDir, 'm5-check-started.flag');
    const checkBypass = path.join(h.rootDir, 'm5-check-bypass.flag');
    const checkCmd = `if [ ! -f "${checkBypass}" ]; then touch "${checkStarted}"; sleep 30; fi`;

    const { cardsIndexAfterStartup } = await h.setupThreeTaskIteration({
      iterationId: 't3-m5-landing-check',
      maxConcurrency: 2,
      checkCommands: [checkCmd],
    });

    await waitFor(() => fs.existsSync(checkStarted), {
      timeoutMs: 25_000,
      intervalMs: 50,
      label: 'landing check command started in merge worktree',
    });

    // Enable fast check pass after restart, then SIGKILL both plugin and gateway mid-check.
    fs.writeFileSync(checkBypass, 'ok\n', 'utf8');
    await h.killBothAndRestart();

    await h.waitForAllAccepted('t3-m5-landing-check');
    const m = h.collectMetrics('t3-m5-landing-check', cardsIndexAfterStartup);
    assertCleanThreeTaskOutcome(m);
  }, 75_000);

  it('moment 6 (landed on target, not yet accepted): SIGKILL plugin in post-hook confirms landing without re-landing', async () => {
    const h = await bootCrashHarness();
    const postStarted = path.join(h.rootDir, 'm6-post-started.flag');
    const postBypass = path.join(h.rootDir, 'm6-post-bypass.flag');
    const gateC = path.join(h.rootDir, 'm6-c.go');
    const postCmd = `if [ ! -f "${postBypass}" ]; then touch "${postStarted}"; sleep 30; fi`;

    h.setScenario(
      buildStandardThreeTaskScenario({
        extraRules: [
          {
            id: 'm6-worker-C-slow',
            agentId: 'worker-a',
            promptIncludes: 'Task: C',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateC,
              partialText: 'Waiting for plugin restart before C submits...',
              then: {
                type: 'submit_result',
                status: 'succeeded',
                summary: 'Implemented task C',
                writeFiles: { 'c.txt': 'task C output\n' },
                gitCommitMessage: 'feat(C): add c.txt',
                artifacts: [{ kind: 'file', title: 'c.txt', relPath: 'c.txt' }],
              },
            },
          },
        ],
      })
    );

    const { cardsIndexAfterStartup } = await h.setupThreeTaskIteration({
      iterationId: 't3-m6-post-landed',
      maxConcurrency: 1,
      postCommands: [postCmd],
    });

    await waitFor(() => fs.existsSync(postStarted), {
      timeoutMs: 25_000,
      intervalMs: 50,
      label: 'landing post command running after target branch advanced',
    });

    // At this exact instant, main already has A's commit, while A is still pending_accept.
    expect(h.getTaskStatus('t3-m6-post-landed', 'A')).toBe('pending_accept');

    fs.writeFileSync(postBypass, 'ok\n', 'utf8');
    await h.killPluginAndWaitRestart();
    fs.writeFileSync(gateC, 'go\n', 'utf8');

    await h.waitForAllAccepted('t3-m6-post-landed');
    const m = h.collectMetrics('t3-m6-post-landed', cardsIndexAfterStartup);
    assertCleanThreeTaskOutcome(m);
  }, 75_000);

  it('moment 7 (during rework): SIGKILL gateway mid-rework recovers and lands final commit once', async () => {
    const h = await bootCrashHarness();
    const gateRework = path.join(h.rootDir, 'm7-rework.go');
    const reworkStarted = path.join(h.rootDir, 'm7-rework-started.flag');

    h.setScenario(
      buildStandardThreeTaskScenario({
        extraRules: [
          {
            id: 'm7-worker-A-attempt1',
            agentId: 'worker-a',
            promptIncludes: 'Task: A',
            once: true,
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'Initial draft for task A',
              writeFiles: { 'a.txt': 'task A draft\n' },
              gitCommitMessage: 'wip(A): initial draft',
              artifacts: [{ kind: 'file', title: 'a.txt', relPath: 'a.txt' }],
            },
          },
          {
            id: 'm7-reviewer-reject-A1',
            agentId: 'reviewer-a',
            promptIncludes: 'Task: A',
            once: true,
            action: {
              type: 'submit_verification',
              verdict: 'reject',
              summary: 'a.txt needs final output text',
              findings: ['a.txt contains draft text instead of final output'],
            },
          },
          {
            id: 'm7-worker-A-rework-slow',
            agentId: 'worker-a',
            promptIncludes: 'draft text instead of final output',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateRework,
              touchFile: reworkStarted,
              partialText: 'Reworking task A...',
              then: {
                type: 'submit_result',
                status: 'succeeded',
                summary: 'Fixed task A in rework',
                writeFiles: { 'a.txt': 'task A output\n' },
                gitCommitMessage: 'feat(A): add a.txt',
                artifacts: [{ kind: 'file', title: 'a.txt', relPath: 'a.txt' }],
              },
            },
          },
          {
            id: 'm7-worker-A-rework-reminder',
            agentId: 'worker-a',
            promptIncludes: 'Reminder',
            once: true,
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'Fixed task A after gateway restart during rework',
              writeFiles: { 'a.txt': 'task A output\n' },
              gitCommitMessage: 'feat(A): add a.txt',
              artifacts: [{ kind: 'file', title: 'a.txt', relPath: 'a.txt' }],
            },
          },
        ],
      })
    );

    const { cardsIndexAfterStartup } = await h.setupThreeTaskIteration({
      iterationId: 't3-m7-rework',
      maxConcurrency: 2,
    });

    await waitFor(() => fs.existsSync(reworkStarted), {
      timeoutMs: 25_000,
      intervalMs: 50,
      label: 'worker-a started rework attempt for A',
    });

    await h.killGatewayAndRestart();
    fs.writeFileSync(gateRework, 'go\n', 'utf8');

    await h.waitForAllAccepted('t3-m7-rework');
    const m = h.collectMetrics('t3-m7-rework', cardsIndexAfterStartup);
    expect(m.confirmationCardsAfterStartup).toBe(0);
    expect(m.managerCalls).toBe(0);
    expect(m.dispatchesPerTask).toEqual({ A: 2, B: 1, C: 1 });
    expect(m.landingsPerTask).toEqual({ A: 1, B: 1, C: 1 });
    expect(m.firstParentCommitCount).toBe(4);
    // Final target branch tree has exact final a.txt (rework overwrote draft a.txt).
    const landedA = execFileSync('git', ['show', 'main:a.txt'], {
      cwd: h.workDir,
      encoding: 'utf8',
    });
    expect(landedA).toBe('task A output\n');
    expect(m.taskCommitSubjects).toContain('feat(A): add a.txt');
    expect(m.taskCommitSubjects).toContain('feat(B): add b.txt');
    expect(m.taskCommitSubjects).toContain('feat(C): add c.txt');
  }, 75_000);

  it('moment 8 (after immediate pause): SIGKILL both stays paused across restart until human resumes', async () => {
    const h = await bootCrashHarness();
    const gateA = path.join(h.rootDir, 'm8-a.go');
    const startedA = path.join(h.rootDir, 'm8-a-started.flag');

    h.setScenario(
      buildStandardThreeTaskScenario({
        extraRules: [
          {
            id: 'm8-worker-A-slow',
            agentId: 'worker-a',
            promptIncludes: 'Task: A',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateA,
              touchFile: startedA,
              partialText: 'Task A running before immediate pause...',
              then: {
                type: 'submit_result',
                status: 'succeeded',
                summary: 'Implemented task A',
                writeFiles: { 'a.txt': 'task A output\n' },
                gitCommitMessage: 'feat(A): add a.txt',
                artifacts: [{ kind: 'file', title: 'a.txt', relPath: 'a.txt' }],
              },
            },
          },
          {
            id: 'm8-worker-A-resumed',
            agentId: 'worker-a',
            promptIncludes: 'Iteration has resumed after an immediate pause',
            once: true,
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'Implemented task A after human resume',
              writeFiles: { 'a.txt': 'task A output\n' },
              gitCommitMessage: 'feat(A): add a.txt',
              artifacts: [{ kind: 'file', title: 'a.txt', relPath: 'a.txt' }],
            },
          },
        ],
      })
    );

    const { cardsIndexAfterStartup } = await h.setupThreeTaskIteration({
      iterationId: 't3-m8-paused',
      maxConcurrency: 1,
    });

    await waitFor(() => fs.existsSync(startedA), {
      timeoutMs: 15_000,
      intervalMs: 50,
      label: 'task A running before immediate pause',
    });

    // Human triggers immediate pause.
    const paused = await h.callIteration<{ status: string }>('iteration.lifecycle.pause-immediate', {
      iterationId: 't3-m8-paused',
      actor: 'human:owner-1',
      reason: 't3 pause test',
    });
    expect(paused.status).toBe('paused_immediate');

    // SIGKILL both plugin and gateway while paused.
    fs.writeFileSync(gateA, 'go\n', 'utf8');
    await h.killBothAndRestart();

    // Must remain paused after restart with no new dispatches or landings!
    await new Promise((r) => setTimeout(r, 1_200));
    expect(h.getIterationStatus('t3-m8-paused')).toBe('paused_immediate');
    const pausedMetrics = h.collectMetrics('t3-m8-paused', cardsIndexAfterStartup);
    expect(pausedMetrics.landingsPerTask).toEqual({ A: 0, B: 0, C: 0 });
    expect(pausedMetrics.dispatchesPerTask).toEqual({ A: 1, B: 0, C: 0 });
    expect(pausedMetrics.confirmationCardsAfterStartup).toBe(0);

    // Human resumes -> all 3 tasks complete and land automatically!
    const resumed = await h.callIteration<{ status: string }>('iteration.lifecycle.resume', {
      iterationId: 't3-m8-paused',
      actor: 'human:owner-1',
    });
    expect(resumed.status).toBe('running');

    await h.waitForAllAccepted('t3-m8-paused');
    const m = h.collectMetrics('t3-m8-paused', cardsIndexAfterStartup);
    assertCleanThreeTaskOutcome(m);
  }, 75_000);
});
