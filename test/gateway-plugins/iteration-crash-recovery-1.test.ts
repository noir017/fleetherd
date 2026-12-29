/**
 * T3 Crash Recovery Integration Tests — Part 1 (Baseline + Moments 1..4).
 *
 * Uses a real fleetherd Daemon child process, real compiled iteration plugin,
 * real git repo + worktrees, and scripted ACP agents (worker-a, reviewer-a).
 *
 * Covers:
 * - Baseline (no kill) on 3-task checklist (B depends on A, C independent, auto-accept)
 * - Moment 1: Kill plugin (SIGKILL) right after dispatch (before downstream B)
 * - Moment 2: Kill gateway (SIGKILL) while worker-a is actively executing task A
 * - Moment 3: Kill both (SIGKILL) after A submits result, while reviewer session is opening
 * - Moment 4: Kill plugin (SIGKILL) while reviewer-a is actively verifying task A
 */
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
let baselineMetrics: CrashMetrics | undefined;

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

function assertMatchesBaseline(
  actual: CrashMetrics,
  expected: CrashMetrics,
  opts?: { readonly maxDispatchesA?: number; readonly maxWorkSessions?: number }
): void {
  expect(actual.confirmationCardsAfterStartup).toBe(0);
  expect(actual.managerCalls).toBe(0);
  expect(actual.landingsPerTask).toEqual({ A: 1, B: 1, C: 1 });
  expect(actual.dispatchesPerTask['B']).toBe(1);
  expect(actual.dispatchesPerTask['C']).toBe(1);
  expect(actual.dispatchesPerTask['A']).toBeGreaterThanOrEqual(1);
  expect(actual.dispatchesPerTask['A']).toBeLessThanOrEqual(opts?.maxDispatchesA ?? 1);
  expect(actual.workSessionsOpened).toBeGreaterThanOrEqual(3);
  expect(actual.workSessionsOpened).toBeLessThanOrEqual(opts?.maxWorkSessions ?? 3);
  expect(actual.targetTreeHash).toBe(expected.targetTreeHash);
  expect(actual.firstParentCommitCount).toBe(expected.firstParentCommitCount);
  expect(actual.taskCommitSubjects).toEqual(expected.taskCommitSubjects);
}

describe('T3 crash recovery integration — part 1 (baseline + moments 1..4)', () => {
  it('baseline (no kill): 3-task checklist (B->A, C independent) lands cleanly with 0 extra cards', async () => {
    const h = await bootCrashHarness();
    const { cardsIndexAfterStartup } = await h.setupThreeTaskIteration({
      iterationId: 't3-baseline',
      maxConcurrency: 2,
    });
    await h.waitForAllAccepted('t3-baseline');

    const m = h.collectMetrics('t3-baseline', cardsIndexAfterStartup);
    expect(m.workSessionsOpened).toBe(3);
    expect(m.verificationSessionsOpened).toBe(3);
    expect(m.dispatchesPerTask).toEqual({ A: 1, B: 1, C: 1 });
    expect(m.landingsPerTask).toEqual({ A: 1, B: 1, C: 1 });
    expect(m.managerCalls).toBe(0);
    expect(m.confirmationCardsAfterStartup).toBe(0);
    expect(m.taskCommitSubjects).toEqual([
      'feat(A): add a.txt',
      'feat(B): add b.txt',
      'feat(C): add c.txt',
    ]);
    expect(m.firstParentCommitCount).toBe(4);
    baselineMetrics = m;
  }, 60_000);

  it('moment 1 (around dispatch): SIGKILL plugin right after initial dispatch recovers without human touch', async () => {
    const h = await bootCrashHarness();
    const gateA = path.join(h.rootDir, 'gate-m1-a.go');
    const startedA = path.join(h.rootDir, 'started-m1-a.flag');

    h.setScenario(
      buildStandardThreeTaskScenario({
        extraRules: [
          {
            id: 'm1-worker-A-slow',
            agentId: 'worker-a',
            promptIncludes: 'Task: A',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateA,
              touchFile: startedA,
              partialText: 'Task A dispatched...',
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
            id: 'm1-worker-C-slow',
            agentId: 'worker-a',
            promptIncludes: 'Task: C',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateA,
              partialText: 'Task C dispatched...',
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
      iterationId: 't3-m1-dispatch',
      maxConcurrency: 2,
    });

    await waitFor(() => fs.existsSync(startedA), {
      timeoutMs: 15_000,
      intervalMs: 50,
      label: 'task A dispatched',
    });

    // Kill plugin right after dispatch (B is still queued waiting for A).
    expect(h.getTaskStatus('t3-m1-dispatch', 'B')).toBe('queued');
    await h.killPluginAndWaitRestart();
    fs.writeFileSync(gateA, 'go\n', 'utf8');

    await h.waitForAllAccepted('t3-m1-dispatch');
    const m = h.collectMetrics('t3-m1-dispatch', cardsIndexAfterStartup);
    expect(baselineMetrics).toBeDefined();
    assertMatchesBaseline(m, baselineMetrics!);
  }, 60_000);

  it('moment 2 (agent executing): SIGKILL gateway while worker-a is mid-turn recovers without human touch', async () => {
    const h = await bootCrashHarness();
    const gateA = path.join(h.rootDir, 'gate-m2-a.go');
    const startedA = path.join(h.rootDir, 'started-m2-a.flag');

    h.setScenario(
      buildStandardThreeTaskScenario({
        extraRules: [
          {
            id: 'm2-worker-A-slow',
            agentId: 'worker-a',
            promptIncludes: 'Task: A',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateA,
              touchFile: startedA,
              partialText: 'Working on task A...',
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
            id: 'm2-worker-C-slow',
            agentId: 'worker-a',
            promptIncludes: 'Task: C',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateA,
              partialText: 'Working on task C...',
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
          {
            id: 'm2-worker-A-reminder',
            agentId: 'worker-a',
            promptIncludes: 'Reminder',
            once: true,
            action: {
              type: 'submit_result',
              status: 'succeeded',
              summary: 'Implemented task A after gateway restart',
              writeFiles: { 'a.txt': 'task A output\n' },
              gitCommitMessage: 'feat(A): add a.txt',
              artifacts: [{ kind: 'file', title: 'a.txt', relPath: 'a.txt' }],
            },
          },
        ],
      })
    );

    const { cardsIndexAfterStartup } = await h.setupThreeTaskIteration({
      iterationId: 't3-m2-executing',
      maxConcurrency: 2,
    });

    await waitFor(() => fs.existsSync(startedA), {
      timeoutMs: 15_000,
      intervalMs: 50,
      label: 'worker-a actively executing A',
    });

    // SIGKILL the real gateway process while worker-a is mid-turn.
    await h.killGatewayAndRestart();
    fs.writeFileSync(gateA, 'go\n', 'utf8');

    await h.waitForAllAccepted('t3-m2-executing');
    const m = h.collectMetrics('t3-m2-executing', cardsIndexAfterStartup);
    expect(baselineMetrics).toBeDefined();
    assertMatchesBaseline(m, baselineMetrics!);
  }, 60_000);

  it('moment 3 (submitted result, before verification): SIGKILL both plugin and gateway recovers cleanly', async () => {
    const h = await bootCrashHarness();
    const gateReviewOpen = path.join(h.rootDir, 'gate-m3-review-open.go');
    const reviewOpening = path.join(h.rootDir, 'opening-m3-review.flag');

    h.setScenario(
      buildStandardThreeTaskScenario({
        extraRules: [
          {
            id: 'm3-reviewer-open-slow',
            phase: 'session_new',
            agentId: 'reviewer-a',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateReviewOpen,
              touchFile: reviewOpening,
            },
          },
        ],
      })
    );

    const { cardsIndexAfterStartup } = await h.setupThreeTaskIteration({
      iterationId: 't3-m3-pre-verify',
      maxConcurrency: 2,
    });

    await waitFor(() => fs.existsSync(reviewOpening), {
      timeoutMs: 20_000,
      intervalMs: 50,
      label: 'reviewer-a session opening after submit_result',
    });

    // Release gate for post-restart opens and SIGKILL both plugin + gateway right now.
    fs.writeFileSync(gateReviewOpen, 'go\n', 'utf8');
    await h.killBothAndRestart();

    await h.waitForAllAccepted('t3-m3-pre-verify');
    const m = h.collectMetrics('t3-m3-pre-verify', cardsIndexAfterStartup);
    expect(baselineMetrics).toBeDefined();
    assertMatchesBaseline(m, baselineMetrics!);
  }, 60_000);

  it('moment 4 (during verification): SIGKILL plugin while reviewer-a is verifying recovers cleanly', async () => {
    const h = await bootCrashHarness();
    const gateReview = path.join(h.rootDir, 'gate-m4-review.go');
    const reviewStarted = path.join(h.rootDir, 'started-m4-review.flag');

    h.setScenario(
      buildStandardThreeTaskScenario({
        extraRules: [
          {
            id: 'm4-reviewer-slow',
            agentId: 'reviewer-a',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateReview,
              touchFile: reviewStarted,
              partialText: 'Reviewing artifacts...',
              then: {
                type: 'submit_verification',
                verdict: 'pass',
                summary: 'Verified after plugin restart',
                evidence: [
                  {
                    kind: 'command',
                    command: 'git status --short',
                    exitCode: 0,
                    summary: 'Clean worktree with committed output',
                  },
                ],
              },
            },
          },
          {
            id: 'm4-worker-C-slow',
            agentId: 'worker-a',
            promptIncludes: 'Task: C',
            once: true,
            action: {
              type: 'slow',
              waitForFile: gateReview,
              partialText: 'Working on task C while A verifies...',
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
      iterationId: 't3-m4-verifying',
      maxConcurrency: 1,
    });

    await waitFor(() => fs.existsSync(reviewStarted), {
      timeoutMs: 20_000,
      intervalMs: 50,
      label: 'reviewer-a actively verifying',
    });

    await h.killPluginAndWaitRestart();
    fs.writeFileSync(gateReview, 'go\n', 'utf8');

    await h.waitForAllAccepted('t3-m4-verifying');
    const m = h.collectMetrics('t3-m4-verifying', cardsIndexAfterStartup);
    expect(baselineMetrics).toBeDefined();
    assertMatchesBaseline(m, baselineMetrics!);
  }, 60_000);
});
