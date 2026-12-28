import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CODE, gate, git, LONG, useWorlds, World } from './iterate-world.test-helpers.js';

/** End-to-end rework recovery: clean worktree reset, fresh worker topic, blocked fallback, and restarts. */

useWorlds();

describe('iterate rework recovery', () => {
  it('switches once to a fresh worker topic on a clean worktree from item.commit, drops dirty leftovers, and lands when fresh chat commits', async () => {
    const w = await World.started(CODE);
    const workDir = w.copy('work');
    let firstTopic = '';
    let firstCommit = '';
    let checks = 0;
    let workerTurns = 0;
    let sawDirtyInFresh = true;
    let freshPrompt = '';

    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', ++checks === 1 ? 'redo' : 'pass'], 'Reason: button alignment is off.');
    };

    w.acts.worker = ({ text }) => {
      workerTurns += 1;
      const item = w.flat.item!;
      if (workerTurns === 1) {
        firstTopic = w.placeOf(1, 'worker')!;
        firstCommit = w.commit(workDir, { 'src/btn.ts': 'export const a = 1;\n' }, 'initial attempt');
        return 'Committed initial attempt.';
      }
      if (!item.restarted) {
        // First rework conversation: leave uncommitted dirty junk and stall without committing.
        fs.writeFileSync(path.join(workDir, 'dirty.txt'), 'half-baked junk\n');
        return 'FIRST_CHAT_SECRET_REPLY: stuck in old conversation.';
      }
      // Fresh worker conversation: verify dirty file is gone and HEAD is cleanly at firstCommit.
      freshPrompt = text;
      sawDirtyInFresh = fs.existsSync(path.join(workDir, 'dirty.txt'));
      expect(git(workDir, 'rev-parse', 'HEAD')).toBe(firstCommit);
      w.commit(workDir, { 'src/btn.ts': 'export const a = 2;\n' }, 'clean rework commit');
      return 'Committed clean fix.';
    };

    await w.until(() => w.flat.shelf.length === 1, 'job 1 finishes via fresh rework conversation');

    const item = w.flat.shelf[0]!;
    expect(item.n).toBe(1);
    expect(item.shelf).toBe('waiting');
    expect(sawDirtyInFresh).toBe(false);
    expect(freshPrompt).toContain('Say what the app is');
    expect(freshPrompt).toContain('button alignment is off');
    expect(freshPrompt).not.toContain('FIRST_CHAT_SECRET_REPLY');

    const newTopic = w.placeOf(1, 'worker')!;
    expect(newTopic).not.toBe(firstTopic);
    expect(item.priorTopics?.some((p) => p.id === firstTopic && p.role === 'worker')).toBe(true);
    expect(w.panel.markOf({ platform: 'web', channel: 'main', thread: firstTopic } as never)).toMatchObject({ id: w.id, role: 'worker', job: 1, state: 'over' });
    const detail = await w.panel.detail(w.id);
    expect(detail!.shelf[0]!.priorTopics?.some((p) => p.id === firstTopic)).toBe(true);
  }, LONG);

  it('lands in Needs you (blocked) if fresh chat also stalls, lets next job run, and accept on unverified redo reworks instead of merging', async () => {
    const w = await World.started(CODE);
    const workDir = w.copy('work');
    let firstCommit = '';
    let job1Committed = false;
    let job1AcceptedRetry = false;
    let checks = 0;

    w.acts.reviewer = async () => {
      w.evidence();
      const n = w.flat.item!.n;
      if (n === 1 && !job1AcceptedRetry) {
        checks += 1;
        await w.handIn('reviewer', ['verdict', 'redo'], 'Reason: missing null guard.');
      } else {
        await w.handIn('reviewer', ['verdict', 'pass'], 'Reason: verified.');
      }
    };

    w.acts.worker = () => {
      const item = w.flat.item!;
      if (item.n === 1) {
        if (!job1Committed) {
          job1Committed = true;
          firstCommit = w.commit(workDir, { 'src/guard.ts': 'export const g = 1;\n' }, 'job 1 v1');
          return 'Committed v1.';
        }
        if (job1AcceptedRetry) {
          w.commit(workDir, { 'src/guard.ts': 'export const g = 2;\n' }, 'job 1 v2');
          return 'Committed v2 after Try again.';
        }
        // Stall in both original and fresh rework conversations.
        return item.restarted ? 'SECOND_CHAT_STALL_REPLY' : 'FIRST_CHAT_STALL_REPLY';
      }
      w.commit(workDir, { 'src/other.ts': 'export const o = 1;\n' }, 'job 2');
      return 'Committed job 2.';
    };

    await w.until(() => w.flat.shelf.some((i) => i.n === 1 && i.shelf === 'blocked'), 'job 1 lands in blocked');
    const blocked = w.flat.shelf.find((i) => i.n === 1)!;
    expect(blocked.commit).toBe(firstCommit);
    expect(blocked.note).toContain('missing null guard');
    expect(blocked.note).toContain('SECOND_CHAT_STALL_REPLY');
    expect(w.card(1)).not.toMatch(/nothing was changed|没有做出改动/i);

    // Job 2 proceeds normally while job 1 is blocked.
    await w.until(() => w.flat.shelf.some((i) => i.n === 2 && i.shelf === 'waiting'), 'job 2 completes normally');

    // Person clicks Try again (accept) on unverified blocked job 1 -> must NOT merge firstCommit; must rework & verify!
    const mainBefore = git(w.it.project.dir, 'rev-parse', 'HEAD');
    job1AcceptedRetry = true;
    await w.op({ op: 'accept', items: [1] });
    expect(w.it.entries.find((e) => e.n === 1)?.shelf).toBe('rework');
    expect(w.it.entries.find((e) => e.n === 1)?.accepted).toBeUndefined();
    expect(git(w.it.project.dir, 'rev-parse', 'HEAD')).toBe(mainBefore);

    await w.until(() => w.flat.shelf.some((i) => i.n === 1 && i.shelf === 'waiting'), 'job 1 passes after Try again rework');
    expect(w.flat.shelf.find((i) => i.n === 1)?.commit).not.toBe(firstCommit);
    expect(checks).toBeGreaterThanOrEqual(1);
  }, LONG);

  it('survives restarts before switch, during fresh conversation, and after landing in Needs you without duplicate switch or loss', async () => {
    const w = await World.started(CODE);
    const workDir = w.copy('work');
    let committed = false;
    let firstReworkReplyCount = 0;
    const holdBeforeSwitch = gate();
    const holdInFresh = gate();
    let freshReplies = 0;

    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', 'redo'], 'Reason: needs retry handling.');
    };

    w.acts.worker = async () => {
      const item = w.flat.item!;
      if (item.n !== 1) return void w.commit(workDir, { 'src/next.ts': '1\n' }, 'next');
      if (!committed) {
        committed = true;
        w.commit(workDir, { 'src/retry.ts': '1\n' }, 'initial');
        return 'Initial commit.';
      }
      if (!item.restarted) {
        firstReworkReplyCount += 1;
        if (firstReworkReplyCount === 1) await holdBeforeSwitch.wait;
        return 'Old chat reply.';
      }
      freshReplies += 1;
      if (freshReplies === 1) await holdInFresh.wait;
      return 'Fresh chat still stalled.';
    };

    // 1. Restart BEFORE switching conversation (during first rework turn).
    await w.until(() => firstReworkReplyCount === 1, 'paused in first rework turn');
    holdBeforeSwitch.open();
    w.boot();

    // 2. Wait until fresh conversation starts, then restart DURING fresh conversation.
    await w.until(() => freshReplies === 1, 'paused in fresh rework conversation');
    const freshTopicBeforeBoot = w.placeOf(1, 'worker');
    const priorCountBeforeBoot = w.flat.item!.priorTopics?.length ?? 0;
    holdInFresh.open();
    w.boot();

    // 3. Fresh conversation stalls -> lands in blocked without switching a 2nd time.
    await w.until(() => w.flat.shelf.some((i) => i.n === 1 && i.shelf === 'blocked'), 'lands in blocked after restart');
    const blockedBeforeBoot = w.flat.shelf.find((i) => i.n === 1)!;
    expect(w.placeOf(1, 'worker')).toBe(freshTopicBeforeBoot);
    expect(blockedBeforeBoot.priorTopics?.length).toBe(priorCountBeforeBoot);

    // 4. Restart AFTER landing in blocked -> stays blocked with commit intact, no auto-retry.
    w.boot();
    await w.pass(10_000);
    const blockedAfterBoot = w.flat.shelf.find((i) => i.n === 1)!;
    expect(blockedAfterBoot.shelf).toBe('blocked');
    expect(blockedAfterBoot.commit).toBe(blockedBeforeBoot.commit);
  }, LONG);
});
