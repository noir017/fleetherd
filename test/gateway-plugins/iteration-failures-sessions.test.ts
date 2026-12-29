// A session cut off at a bad moment, through a real gateway killed with SIGKILL: nothing is lost, and nothing done twice.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openSqlite, startCrashHarness, type CrashTestHarness } from './iteration-crash-helpers.js';
import { getTaskRow, prompts, setupIteration, steps } from './iteration-failover-helpers.js';
import { assertBuiltIterationPlugin, type ScriptedRule } from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

const harnesses = new Set<CrashTestHarness>();
beforeAll(() => assertBuiltIterationPlugin());
afterEach(async () => {
  for (const h of harnesses) await h.stop();
  harnesses.clear();
});

const T1 = [{ id: 'T1', title: 'Write T1.txt', description: 'Write T1.txt with two lines and commit it.' }];

/** A gateway whose `agentId` takes its time to open its first session, until the returned gate is opened. */
async function slowToOpen(agentId: string): Promise<{ h: CrashTestHarness; opening: () => boolean; letItOpen: () => void }> {
  const h = await startCrashHarness({ agents: ['worker-a', 'reviewer-a'] });
  harnesses.add(h);
  const opening = path.join(h.rootDir, 'opening.flag');
  const gate = path.join(h.rootDir, 'gate.flag');
  const slow: ScriptedRule = {
    id: 'slow-open', phase: 'session_new', agentId, once: true, action: { type: 'slow', touchFile: opening, waitForFile: gate },
  };
  h.setScenario({ rules: [slow, steps.done('T1'), steps.verdict('pass')] });
  return { h, opening: () => fs.existsSync(opening), letItOpen: () => fs.writeFileSync(gate, '') };
}

describe('a session cut off at a bad moment', () => {
  for (const agentId of ['worker-a', 'reviewer-a']) {
    it(`the gateway dies while the session of ${agentId} is being opened`, async () => {
      const { h, opening, letItOpen } = await slowToOpen(agentId);
      const { cardsIndexAfterStartup } = await setupIteration(h, { iterationId: 'cut-open', tasks: T1, workers: ['worker-a'], reviewers: ['reviewer-a'] });
      await waitFor(opening, { timeoutMs: 15_000, label: 'the session is being opened' });
      await h.killGatewayAndRestart();
      letItOpen();
      await h.waitForAllAccepted('cut-open', ['T1'], 40_000);

      const task = getTaskRow(h.iterationDbPath, 'cut-open', 'T1');
      expect([task?.['current_attempt'], task?.['rework_count']]).toEqual([1, 0]);
      expect(prompts(h, 'worker-a')).toHaveLength(1);
      expect(prompts(h, 'worker-a')[0]).toContain(T1[0]!.description);
      expect(prompts(h, 'reviewer-a')).toHaveLength(1);
      expect(h.confirmationCards(cardsIndexAfterStartup)).toHaveLength(0);
    }, 90_000);
  }

  it('paused at once while the session is being opened, then resumed: it gets its whole brief', async () => {
    const { h, opening, letItOpen } = await slowToOpen('worker-a');
    await setupIteration(h, { iterationId: 'cut-pause', tasks: T1, workers: ['worker-a'], reviewers: ['reviewer-a'] });
    await waitFor(opening, { timeoutMs: 15_000, label: 'the session is being opened' });
    await h.callIteration('iteration.lifecycle.pause-immediate', { iterationId: 'cut-pause', actor: 'human:owner-1' });
    letItOpen();
    await new Promise((r) => setTimeout(r, 1_500));
    expect(h.getTaskStatus('cut-pause', 'T1')).not.toBe('accepted');
    await h.callIteration('iteration.lifecycle.resume', { iterationId: 'cut-pause', actor: 'human:owner-1' });
    await h.waitForAllAccepted('cut-pause', ['T1'], 40_000);
    expect(getTaskRow(h.iterationDbPath, 'cut-pause', 'T1')?.['current_attempt']).toBe(1);
    expect(prompts(h, 'worker-a').at(-1)).toContain(T1[0]!.description);
  }, 90_000);

  it('a permission nobody answered before the gateway died is not on record as approved', async () => {
    const h = await startCrashHarness({ agents: ['worker-a', 'reviewer-a'], agentPermissions: 'ask' });
    harnesses.add(h);
    h.setScenario({
      rules: [
        { id: 'asks', agentId: 'worker-a', once: true, action: { type: 'request_permission', title: 'rm -rf build' } },
        steps.done('T1'),
        steps.verdict('pass'),
      ],
    });
    await setupIteration(h, { iterationId: 'cut-perm', tasks: T1, workers: ['worker-a'], reviewers: ['reviewer-a'] });
    await waitFor(() => getTaskRow(h.iterationDbPath, 'cut-perm', 'T1')?.['wait_reason'] === 'waiting_permission', {
      timeoutMs: 20_000, label: 'it asks', diagnose: () => JSON.stringify([getTaskRow(h.iterationDbPath, 'cut-perm', 'T1'), h.readTrace().slice(-3)]),
    });
    await h.killGatewayAndRestart();
    await h.waitForAllAccepted('cut-perm', ['T1'], 40_000);
    const db = openSqlite(h.iterationDbPath);
    try {
      const rows = db.prepare(`SELECT status, reason FROM permission_waits WHERE iteration_id = 'cut-perm'`).all();
      expect(rows.map((r) => [r['status'], r['reason']])).toEqual([['interrupted', 'no_answer_while_gateway_was_down']]);
    } finally {
      db.close();
    }
  }, 90_000);
});
