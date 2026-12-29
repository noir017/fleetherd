// What follows a failure (plugins/iteration/internal/recovery/next.go), through a real gateway and scripted agents.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startCrashHarness, type CrashTestHarness } from './iteration-crash-helpers.js';
import { comeDue, getTaskRow, prompts, setupIteration, steps } from './iteration-failover-helpers.js';
import { assertBuiltIterationPlugin, type ScriptedRule } from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

const harnesses = new Set<CrashTestHarness>();
beforeAll(() => assertBuiltIterationPlugin());
afterEach(async () => {
  for (const h of harnesses) await h.stop();
  harnesses.clear();
});

async function boot(agents: string[], rules: ScriptedRule[]): Promise<CrashTestHarness> {
  const h = await startCrashHarness({ agents, initialScenario: { rules } });
  harnesses.add(h);
  return h;
}

const T1 = [{ id: 'T1', title: 'Write T1.txt', description: 'Write T1.txt with two lines and commit it.' }];
const row = (h: CrashTestHarness, id: string) => getTaskRow(h.iterationDbPath, id, 'T1');

describe('what follows a failure', () => {
  it('an error nobody has a name for is tried again with the same agent', async () => {
    const h = await boot(['worker-a', 'reviewer-a'], [steps.says('Internal error', { id: 'e1', once: true }), steps.done('T1'), steps.verdict('pass')]);
    await setupIteration(h, { iterationId: 'next-again', tasks: T1, workers: ['worker-a'], reviewers: ['reviewer-a'] });
    await comeDue(h, 'next-again', 'T1', 'backoff_waiting');
    await h.waitForAllAccepted('next-again', ['T1'], 30_000);
    expect([row(h, 'next-again')?.['current_attempt'], row(h, 'next-again')?.['rework_count']]).toEqual([2, 0]);
  }, 60_000);

  it('one that says it is done and never hands anything in is replaced by the next', async () => {
    const h = await boot(['worker-a', 'worker-b', 'reviewer-a'], [
      { agentId: 'worker-a', action: { type: 'no_submit' } }, steps.done('T1', { agentId: 'worker-b' }), steps.verdict('pass'),
    ]);
    await setupIteration(h, { iterationId: 'next-silent', tasks: T1, workers: ['worker-a', 'worker-b'], reviewers: ['reviewer-a'] });
    await h.waitForAllAccepted('next-silent', ['T1'], 30_000);
    expect(row(h, 'next-silent')?.['current_attempt']).toBe(2);
    expect(prompts(h, 'worker-a').length).toBeGreaterThan(1); // it was reminded first
  }, 60_000);

  it('a reviewer without quota verifies when it is back, and nobody does the work again', async () => {
    const h = await boot(['worker-a', 'reviewer-a'], [
      steps.done('T1'), steps.says("You've hit your session limit · resets 3pm", { id: 'q', agentId: 'reviewer-a', once: true }), steps.verdict('pass'),
    ]);
    await setupIteration(h, { iterationId: 'next-quota', tasks: T1, workers: ['worker-a'], reviewers: ['reviewer-a'] });
    await comeDue(h, 'next-quota', 'T1', 'waiting_candidates');
    await h.waitForAllAccepted('next-quota', ['T1'], 30_000);
    expect(prompts(h, 'worker-a')).toHaveLength(1);
    expect(prompts(h, 'reviewer-a')).toHaveLength(2);
  }, 60_000);

  it('without a git identity the worker is asked once, and accepting lands it once there is one', async () => {
    const h = await boot(['worker-a', 'reviewer-a'], [steps.done('T1'), steps.verdict('pass')]);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: h.workDir, stdio: 'ignore' });
    git('config', '--unset', 'user.name');
    git('config', '--unset', 'user.email');
    git('config', 'user.useConfigOnly', 'true');
    await setupIteration(h, { iterationId: 'next-noid', tasks: T1, workers: ['worker-a'], reviewers: ['reviewer-a'] });
    await waitFor(() => row(h, 'next-noid')?.['wait_reason'] === 'waiting_human_environment', {
      timeoutMs: 30_000, label: 'left to the person', diagnose: () => JSON.stringify(row(h, 'next-noid')),
    });
    expect([row(h, 'next-noid')?.['status'], row(h, 'next-noid')?.['rework_count'], prompts(h, 'worker-a').length]).toEqual(['pending_accept', 0, 1]);
    git('config', 'user.name', 'iter-t3');
    git('config', 'user.email', 'iter-t3@example.test');
    await h.callIteration('iteration.acceptance.human.accept', { iterationId: 'next-noid', taskId: 'T1', actor: 'human:owner-1' });
    await h.waitForAllAccepted('next-noid', ['T1'], 20_000);
    expect(prompts(h, 'worker-a')).toHaveLength(1);
  }, 90_000);

  it('a landing that something held up is done again, and the work is not', async () => {
    const h = await boot(['worker-a', 'reviewer-a'], [steps.done('T1'), steps.verdict('pass')]);
    const lock = path.join(h.workDir, '.git', 'refs', 'heads', 'main.lock'); // another git at work on the branch
    fs.writeFileSync(lock, '');
    await setupIteration(h, { iterationId: 'next-land', tasks: T1, workers: ['worker-a'], reviewers: ['reviewer-a'] });
    await waitFor(() => row(h, 'next-land')?.['wait_reason'] === 'transient_backoff_retry_1', {
      timeoutMs: 30_000, label: 'the landing is put off', diagnose: () => JSON.stringify(row(h, 'next-land')),
    });
    fs.rmSync(lock);
    await comeDue(h, 'next-land', 'T1', 'backoff_waiting');
    await h.waitForAllAccepted('next-land', ['T1'], 20_000);
    expect([row(h, 'next-land')?.['rework_count'], prompts(h, 'worker-a').length, prompts(h, 'reviewer-a').length]).toEqual([0, 1, 1]);
  }, 90_000);

  it('a rework in a directory of its own finds what is there, and its file is accepted', async () => {
    const h = await boot(['worker-a', 'reviewer-a'], [steps.done('T1'), steps.verdict('reject', { id: 'no', once: true }), steps.verdict('pass')]);
    fs.rmSync(path.join(h.workDir, '.git'), { recursive: true, force: true });
    const rules = [steps.done('T1'), steps.verdict('reject', { id: 'no', once: true }), steps.verdict('pass')];
    for (const r of rules) delete (r.action as Record<string, unknown>)['gitCommitMessage'];
    h.setScenario({ rules });
    await setupIteration(h, { iterationId: 'next-iso', tasks: T1, workers: ['worker-a'], reviewers: ['reviewer-a'], isolated: true });
    await h.waitForAllAccepted('next-iso', ['T1'], 40_000);
    expect([row(h, 'next-iso')?.['current_attempt'], row(h, 'next-iso')?.['rework_count']]).toEqual([2, 1]);
  }, 90_000);
});
