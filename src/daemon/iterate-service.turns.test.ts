import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../core/iterate.js';
import type { ConversationId } from '../types.js';
import { agentMark } from './iterate-strays.js';
import { alive, endNoted } from './iterate-strays.test-helpers.js';
import { CODE, DOCS, gate, git, LONG, useWorlds, willing, World } from './iterate-world.test-helpers.js';

/** The loop from end to end: when a turn is over, what becomes of one that goes wrong, and what the loop depends on. */

useWorlds();

describe('when a turn is over', () => {
  it('is not taken from a hook that comes while the agent is still at it', async () => {
    const w = await World.started(CODE);
    const k = (): ConversationId => w.key('worker');
    w.acts.worker = () => {
      // It ends its turn with a build still going, which will wake it.
      w.background.set(k(), 'left');
      return 'the build is running';
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent && w.running.size === 0, 'the worker\'s turn');
    await w.pass(5 * 60_000);
    expect(w.flat).toMatchObject({ phase: 'work', turn: { kind: 'opening', nudges: 0 } });
    // Woken: it puts output out with no turn running, and commits.
    w.background.delete(k());
    w.waking.add(k());
    w.service.changed(k());
    await w.pass(60_000);
    expect(w.flat.turn).toMatchObject({ kind: 'opening', nudges: 0 });
    w.commit(w.copy('work'), CODE(1), 'job 1');
    w.waking.delete(k());
    await w.until(() => w.flat.phase === 'check', 'the check');
    expect(w.to('worker')).toHaveLength(1);
  }, LONG);

  it.each([
    ['a sub-agent it waits for', 'awaited', true, 30],
    ['a build, with nothing committed yet', 'left', false, 30],
    ['a server it left on, with the job committed', 'left', true, 0],
  ] as const)('waits half an hour at most for %s', async (_what, kind, commits, minutes) => {
    const w = await World.started(CODE);
    w.acts.worker = (_t, n) => {
      if (n === 1) w.background.set(w.key('worker'), kind);
      if (commits || n > 1) w.commit(w.copy('work'), CODE(1), 'job 1');
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent && w.running.size === 0, 'the worker\'s turn');
    const since = w.now;
    await w.until(() => w.flat.phase === 'check', 'the check');
    expect(Math.round((w.now - since) / 60_000)).toBeGreaterThanOrEqual(minutes);
    expect((w.now - since) / 60_000).toBeLessThan(minutes + 5);
    expect(w.to('worker')).toHaveLength(commits ? 1 : 2);
  }, LONG);

  it('counts at once when it handed in, whatever it left running', async () => {
    const w = await World.started(CODE);
    const { reviewer } = w.acts;
    w.acts.reviewer = (t, n) => {
      w.background.set(w.key('reviewer'), 'awaited');
      return reviewer(t, n);
    };
    await w.until(() => w.flat.phase === 'check' && w.flat.turn?.sent === true, 'the check');
    const since = w.now;
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
    expect(w.now - since).toBeLessThan(5 * 60_000);
  }, LONG);

  it('is not taken for over before it was seen to begin', async () => {
    const w = await World.started(DOCS);
    const { registry } = w.service.deps;
    const hand = registry.handTo.bind(registry);
    let late = false;
    registry.handTo = async (...a) => {
      if (late || w.service.roleOf(a[0])!.role !== 'worker') return hand(...a);
      late = true;
      // An agent on another machine that takes a while to show any sign of it.
      w.service.deps.clock.schedule(() => void hand(...a), 20_000);
      return 'started';
    };
    await w.until(() => late, 'the worker told');
    await w.until(() => w.flat.phase === 'check', 'the check');
    expect(w.to('worker')).toHaveLength(1);
  }, LONG);

  it('is found out without a hook', async () => {
    const w = await World.started(DOCS);
    w.hooks = false;
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('counts only with what it says itself: an earlier reply\'s hand-in is not taken again', async () => {
    const w = await World.started(CODE);
    let checks = 0;
    w.acts.reviewer = () => {
      w.evidence();
      // Says nothing at all the second time.
      return ++checks === 1 ? '```iterate verdict redo\nnot yet\n```' : checks === 2 ? undefined : '```iterate verdict pass\nfine\n```';
    };
    w.acts.worker = (_t, n) => void w.commit(w.copy('work'), { 'src/a.ts': `${n}\n` }, `try ${n}`);
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
    expect(w.flat.shelf[0]).toMatchObject({ sentBack: 1 });
    expect(w.to('reviewer').map((s) => s.header.includes('check'))).toEqual([true, true, true]);
    expect(w.to('reviewer')[2]!.text).toContain('no verdict yet');
  }, LONG);

  it('is a pause when somebody stopped it, and goes on from there when told to', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    w.stops.get(w.key('worker'))!();
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause?.why).toBe('stopped');
    await w.pass(10 * 60_000);
    expect(w.to('worker')).toHaveLength(1);
    willing(w, DOCS);
    await w.op({ op: 'resume' });
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('is tried again after a wait when it failed, and a usage limit is waited out without counting', async () => {
    const w = await World.started(DOCS);
    w.acts.worker = (_t, n) => {
      if (n === 1) throw new Error('overloaded');
      if (n === 2) throw Object.assign(new Error('limit reached'), { limit: true });
      w.commit(w.copy('work'), DOCS(1), 'job 1');
    };
    await w.until(() => w.flat.fails === 1, 'the failure to be noticed');
    const at = w.now;
    await w.until(() => w.landed(1), 'the job in');
    expect(w.now - at).toBeGreaterThanOrEqual(16 * 60_000);
    expect(w.to('worker')[1]!.text).toContain('overloaded');
    expect(w.it.troubles).toBe(0);
  }, LONG);
});

describe('an agent that ends every turn with an error for an answer', () => {
  it('is not asked over and over: the loop slows down, then pauses and says what came back', async () => {
    const w = await World.started(CODE);
    w.acts.worker = () => 'API Error: 529 overloaded';
    const from = w.now;
    await w.until(() => w.it.items === 2 && w.flat.item === undefined, 'two jobs come to nothing');
    await w.pass(from + 55 * 60_000 - w.now);
    // It used to be eleven jobs and fifty-five messages by then.
    expect(w.it.items).toBeLessThanOrEqual(4);
    expect(w.sent.length).toBeLessThanOrEqual(20);
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'fruitless', note: expect.stringContaining('529 overloaded') });
    expect(w.posts.at(-1)).toContain('came to nothing');
    willing(w, DOCS);
    await w.op({ op: 'resume' });
    await w.until(() => w.it.recent.some((r) => r.outcome === 'landed'), 'a job in');
  }, LONG);
});

describe('a turn that hangs on something it left running', () => {
  const HUNG = 'agent "beta" sent no update for 600000ms; treating it as hung and aborting this turn';

  it('is a failure of that turn alone: it goes on in the same conversation, and what it committed is kept', async () => {
    const w = await World.started(DOCS);
    let head = '';
    w.acts.worker = (t, n) => {
      if (n === 1) {
        head = w.commit(w.copy('work'), DOCS(1), 'job 1');
        throw new Error(HUNG);
      }
      expect(t.text).toContain('sent no update');
      return 'It was committed already.';
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(git(w.bare, 'log', '--format=%H', 'main')).toContain(head);
    expect(w.renewed.filter((r) => r.role === 'worker')).toHaveLength(1);
    expect(w.it.troubles).toBe(0);
  }, LONG);

  it('does not undo what was handed in, by command or in a reply that got that far', async () => {
    const w = await World.started(DOCS);
    w.acts.reviewer = () => {
      w.evidence();
      const k = w.key('reviewer');
      w.replies.set(k, { text: 'Tried it.\n\n```iterate verdict pass\nit reads well\n```\nWaiting for the browser to close.', at: w.now });
      throw new Error(HUNG);
    };
    const { pick } = w.acts;
    w.acts.pick = async (t, n) => {
      await pick(t, n);
      if (n === 1) throw new Error(HUNG);
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('reviewer')).toHaveLength(1);
    expect(w.to('pick').filter((s) => s.header.includes('round 1'))).toHaveLength(1);
  }, LONG);

  it('takes no verdict from a reply that broke off in the middle of it', async () => {
    const w = await World.started(DOCS);
    const { reviewer } = w.acts;
    w.acts.reviewer = (t, n) => {
      if (n > 1) return reviewer(t, n);
      w.evidence();
      w.replies.set(w.key('reviewer'), { text: '```iterate verdict pass\nit reads well, but', at: w.now });
      throw new Error(HUNG);
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('reviewer')).toHaveLength(2);
  }, LONG);
});

describe.skipIf(process.platform !== 'linux')('what its agents left running', () => {
  const noted: number[] = [];
  let said: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    said = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    said.mockRestore();
    endNoted(noted);
  });
  const told = (pid: number): number => said.mock.calls.flat().filter((l: unknown) => String(l).includes(`sleep (${pid}) was left running`)).length;
  /** As the shell of the agent in that copy does it: nothing holds it any more, and it works there. */
  function leave(copy: string, dir = '.'): number {
    const out = execFileSync('sh', ['-c', 'sleep 300 >/dev/null 2>&1 & echo $!'], { cwd: path.join(copy, dir), env: { ...process.env, ...agentMark(copy) } }).toString();
    noted.push(Number(out));
    return Number(out);
  }

  it('is said in the log once their part is over, the checker\'s with its verdict, the worker\'s with its job, and is not ended', async () => {
    const w = await World.started(CODE);
    const { worker, reviewer, pick } = w.acts;
    const left: Partial<Record<Role, number>> = {};
    w.acts.worker = (t, n) => {
      left.worker ??= leave(w.copy('work'));
      return worker(t, n);
    };
    w.acts.reviewer = async (t, n) => {
      // The worker may be sent on with this job yet.
      expect(told(left.worker!)).toBe(0);
      left.reviewer ??= leave(w.copy('check'), 'src');
      await reviewer(t, n);
    };
    // Nothing follows for a while: it is not the next job that looks.
    w.acts.pick = async (t, n) => (n > 1 ? void (await w.handIn('pick', ['none'], 'nothing')) : pick(t, n));
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    await expect.poll(() => [left.reviewer, left.worker].map((p) => told(p!)), { timeout: 20_000 }).toEqual([1, 1]);
    expect([left.reviewer, left.worker].map((p) => alive(p!))).toEqual([true, true]);
    // Their own processes are ended first: what they left hangs under those.
    expect(w.killed.filter((k) => w.service.roleOf(k)?.role !== 'pick').slice(-2)).toEqual([w.jobKey(1, 'reviewer'), w.jobKey(1, 'worker')]);
  }, LONG);

  it('is said too when the job is called off in the middle, once the turn has unwound', async () => {
    const w = await World.started(CODE);
    const held = gate();
    let left = 0;
    w.acts.worker = () => {
      left = leave(w.copy('work'));
      return held.wait;
    };
    await w.until(() => left > 0, 'the worker at work');
    await w.op({ op: 'end' });
    await w.until(() => told(left) === 1, 'its server named');
    expect(alive(left)).toBe(true);
  }, LONG);
});

describe('what it depends on', () => {
  it('waits for a machine that is away, without counting it as trouble or giving anything up', async () => {
    const w = await World.started(DOCS, { host: true });
    const held = gate();
    w.acts.worker = async () => {
      await held.wait;
      w.commit(w.copy('work'), DOCS(1), 'job 1');
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    w.offline = true;
    held.open();
    await w.pass(3 * 60 * 60_000);
    expect(w.flat).toMatchObject({ status: 'running', phase: 'work', fails: 0, troubles: 0 });
    expect(w.panel.list().rows[0]!.wait?.why).toBe('machine');
    // Eight hours of it must not pile up timers.
    expect((w as unknown as { timers: unknown[] }).timers.length).toBeLessThan(5);
    expect(await w.panel.op(w.id, { op: 'delete', waiting: [] })).toMatchObject({ ok: false });
    w.offline = false;
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('does not hold it against a job that the machine did not answer at the end of a turn', async () => {
    const w = await World.started(DOCS, { host: true });
    const copies = w.service.copiesOf(w.it);
    const read = vi.spyOn(copies, 'work');
    for (let i = 0; i < 3; i++) read.mockRejectedValueOnce(new Error('the connection to "myhost" was lost'));
    await w.until(() => read.mock.calls.length > 3, 'the copy read at last');
    expect(w.flat).toMatchObject({ fails: 0, troubles: 0 });
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('worker')).toHaveLength(1);
  }, LONG);

  it('pauses when the project\'s machine is gone from the configuration: that one does not come back by itself', async () => {
    const w = await World.started(DOCS, { host: true });
    const held = gate();
    w.acts.reviewer = () => held.wait;
    await w.until(() => w.flat.turn?.role === 'reviewer' && w.flat.turn.sent, 'a check');
    vi.spyOn(w.service.deps, 'machine').mockReturnValue(undefined);
    // Its turn ends with nothing there to read what it left.
    held.open();
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'agent', note: expect.stringContaining('myhost') });
    expect(await w.panel.op(w.id, { op: 'delete', waiting: [] })).toEqual({ ok: true, deleted: true });
    expect([w.topics.size, w.panel.list().rows.length]).toEqual([0, 0]);
  }, LONG);

  it('tries an accepted job again when the remote is away, and gives it back after a while', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1, 'a job on the shelf');
    await w.op({ op: 'pause' });
    await Promise.all(w.running.values());
    fs.renameSync(w.bare, `${w.bare}.away`);
    await w.op({ op: 'accept', items: [1] });
    await w.pass(2 * 60_000);
    expect(w.flat.shelf[0]).toMatchObject({ shelf: 'accepted' });
    fs.renameSync(`${w.bare}.away`, w.bare);
    await w.until(() => w.landed(1), 'it in after all');

    await w.op({ op: 'resume' });
    await w.until(() => w.flat.shelf.length === 1, 'another one');
    await w.op({ op: 'pause' });
    fs.renameSync(w.bare, `${w.bare}.away`);
    await w.op({ op: 'accept', items: [2] });
    await w.until(() => w.flat.shelf[0]!.shelf === 'blocked', 'it given back');
    expect(w.flat.shelf[0]!.note).toContain('could not be merged');
  }, LONG);

  it('pauses when a role\'s agent is gone from the configuration, and goes on once it is back', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.flat.phase === 'check', 'a check');
    const { agents } = w.config;
    w.config.agents = agents.filter((a) => a.id !== 'alpha');
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'agent', note: expect.stringContaining('alpha') });
    expect((await w.panel.detail(w.id))!.roles.reviewer).toMatchObject({ problem: expect.stringContaining('alpha') });
    w.config.agents = agents;
    await w.op({ op: 'resume' });
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('gives up a draft nobody can write, and says so', async () => {
    const w = new World();
    await w.create({ direction: '' });
    w.config.agents = w.config.agents.filter((a) => a.id !== 'alpha');
    await w.until(() => w.flat.turn === undefined, 'the draft given up');
    expect(w.posts.at(-1)).toMatch(/could not be drafted[\s\S]*alpha/);
    expect(w.sent).toEqual([]);
  }, LONG);

  it('opens the topics it needs again when the main one was deleted, and leaves none of the old ones', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'check', 'one done and one under check');
    w.acts.pick = async () => void (await w.handIn('pick', ['none'], 'nothing'));
    w.remove(w.it.topics.main!.thread!);
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause?.why).toBe('topic');
    expect(w.topics.size).toBeGreaterThan(2);
    w.cards.clear();
    await w.op({ op: 'resume' });
    await w.until(() => w.flat.shelf.length === 2, 'the job done');
    await w.until(() => [...w.topics.values()].filter((t) => !t.name.startsWith('Picking')).length === 3, 'the old ones gone');
    // The one that waits is still to be taken, and read about in the history.
    expect(w.tree.filter((t) => !t.includes('Picking'))).toEqual(['Iteration · app', '  Job 2: Say what the app is', '    Check of job 2']);
    expect((await w.panel.detail(w.id))!.shelf.map((i) => [i.n, Object.keys(i.topics ?? {})])).toEqual([[1, ['worker', 'reviewer', 'pick']], [2, ['worker', 'reviewer', 'pick']]]);
    // Their cards went with it, and are in the new one.
    expect([w.card(1), w.card(2)]).toEqual([expect.stringContaining('Waiting for you'), expect.stringContaining('Waiting for you')]);
  }, LONG);

  it('keeps going after the setup command was emptied on the page, and loads again', async () => {
    const w = await World.started(DOCS, { settings: { setup: 'true' } });
    expect(await w.panel.edit(w.id, { settings: { setup: '', checks: ['', 'true'] } })).toMatchObject({ ok: true, detail: { settings: { checks: ['true'] } } });
    w.boot();
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);
});
