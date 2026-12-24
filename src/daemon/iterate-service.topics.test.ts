import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OlderIteration } from '../core/iterate-older.js';
import { asVersion2 } from '../core/iterate.test-helpers.js';
import type { ConversationId } from '../types.js';
import { CODE, DOCS, gate, git, JOB, LONG, useWorlds, World } from './iterate-world.test-helpers.js';

/** The loop from end to end: the topics each job has, and those from before it had any. */

useWorlds();

describe('the topics of a job', () => {
  const state = (w: World, n: number, role: 'worker' | 'reviewer'): unknown => w.panel.markOf({ platform: 'web', channel: 'main', thread: w.placeOf(n, role)! } as never);
  const thread = (w: World, n: number, role: 'worker' | 'reviewer'): string => w.placeOf(n, role)!;

  it('are its own: opened as each agent is needed, gone on in when it comes back, and there while it waits for the person', async () => {
    const w = await World.started(CODE);
    let checks = 0;
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', ++checks === 1 ? 'redo' : 'pass'], 'Reason: the button cannot be tapped. All else is fine.');
    };
    w.acts.worker = () => void w.commit(w.copy('work'), { 'src/new.ts': `${w.sent.length}\n` }, `job ${w.flat.item!.n}`);
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the worker at work');
    expect(w.jobs).toEqual(['Iteration · app', '  Job 1: Say what the app is']);
    expect(w.panel.list().rows[0]!.topics).toEqual({ main: 't1', worker: 't3' });
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    // Sent back once, and nothing was opened for that.
    expect(w.jobs).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1']);
    expect(w.it.recent.at(-1)).toMatchObject({ key: '1', outcome: 'waiting', topics: { worker: 't3', reviewer: 't4', pick: 't2' } });
    expect((await w.panel.detail(w.id))!.shelf[0]!.topics).toEqual({ worker: 't3', reviewer: 't4', pick: 't2' });
    await w.until(() => w.flat.item?.n === 2 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'the second one under check');
    expect(w.jobs).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1', '  Job 2: Say what the app is', '    Check of job 2']);
    expect(state(w, 1, 'worker')).toEqual({ id: w.id, role: 'worker', job: 1, state: 'waiting' });
    expect(state(w, 2, 'reviewer')).toEqual({ id: w.id, role: 'reviewer', job: 2 });
    expect(w.panel.markOf({ platform: 'web', channel: 'main', thread: 't1' } as never)).toMatchObject({ role: 'main', row: { topics: { main: 't1', worker: 't6', reviewer: 't7' } } });
    expect(w.renewed.filter((r) => r.role !== 'pick').map((r) => r.title)).toEqual(['Iteration · app', 'Job 1: Say what the app is', 'Check of job 1', 'Check of job 1', 'Job 2: Say what the app is', 'Check of job 2']);
    expect(w.card(1)).toMatch(/^\*\*Job 1: \[Say what the app is\]\(\?t=t3\)\*\*\n- Work ✓ .*\n- \[Check\]\(\?t=t4\) ✗ sent back: the button cannot be tapped\n- Rework ✓ .*\n- \[Check again\]\(\?t=t4\) ✓ .*\n- \*\*Waiting for you to take it\*\*$/);
  }, LONG);

  it('are taken off the list once it is over, the check\'s first, and not while somebody has them open', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'work', 'one done and another begun');
    const [work, check] = [thread(w, 1, 'worker'), thread(w, 1, 'reviewer')];
    w.open.add(check);
    await w.op({ op: 'refuse', item: 1, reason: 'not like this' });
    await w.pass(3 * 60_000);
    // Without it the check's would be left at the top of the list.
    expect([w.topics.has(work), w.topics.has(check), w.topics.get(check)?.under]).toEqual([true, true, work]);
    expect(state(w, 1, 'worker')).toEqual({ id: w.id, role: 'worker', job: 1, state: 'over' });
    expect(w.service.topics.owns({ platform: 'web', channel: 'main', thread: work } as never)).toBe(false);
    // … and still is after a restart.
    w.boot();
    expect(state(w, 1, 'reviewer')).toEqual({ id: w.id, role: 'reviewer', job: 1, state: 'over' });
    const ofJobs = (): string[] => w.released.filter((k) => w.service.roleOf(k as ConversationId)?.role !== 'pick').map((k) => k.split('#').at(-1)!);
    expect(ofJobs()).toEqual([]);
    w.open.clear();
    await w.pass(2 * 60_000);
    expect([w.topics.has(work), w.topics.has(check)]).toEqual([false, false]);
    expect(w.it.gone).toBeUndefined();
    expect(ofJobs()).toEqual([check, work]);
    expect(w.card(1)).toMatch(/You did not take it: not like this$/);
    // The log names them for as long as there is one.
    expect(w.panel.records(w.id).records.find((r) => r.key === '1')?.topics).toEqual({ worker: work, reviewer: check, pick: 't2' });
  }, LONG);

  it('take along what was opened under them, once that is done: left behind it would be nobody\'s sub-agent', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    let sub = '' as ConversationId;
    w.acts.worker = () => {
      w.topics.set('sub', { name: 'a sub-agent', under: thread(w, 1, 'worker') });
      sub = 'web#main#sub' as ConversationId;
      w.bound.add(sub);
      w.turn(sub, () => held.wait);
      w.commit(w.copy('work'), DOCS(1), 'job 1');
    };
    await w.until(() => w.landed(1), 'the job in');
    await w.pass(3 * 60_000);
    expect(w.jobs.slice(0, 3)).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    a sub-agent']);
    held.open();
    await w.until(() => !w.topics.has('sub'), 'the sub-agent gone');
    expect(w.topics.has(w.it.recent.find((r) => r.key === '1')!.topics!.worker!)).toBe(false);
    expect(w.released).toContain(sub);
  }, LONG);

  it('have no agent once it is done, whatever is said or handed in there: the next job has the copies', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1, 'a job done');
    const work = w.jobKey(1, 'worker');
    const check = w.jobKey(1, 'reviewer');
    expect([w.live.has(work), w.live.has(check)]).toEqual([false, false]);
    expect(w.service.overIn(work)).toBe('Nobody works on job 1 any more, so there is no agent here. The main agent is in [its topic](?t=t1).');
    expect(w.service.overIn(w.key('main'))).toBeUndefined();
    w.service.wroteInOver(work, { text: 'make it blue', attachments: ['shot.png'] });
    // Under what it answers: the page puts that into the topic only after this.
    expect(w.said).toEqual([]);
    await Promise.resolve();
    expect(w.said.at(-1)).toEqual({ thread: thread(w, 1, 'worker'), text: expect.stringMatching(/passed on to the main agent.*\[its topic\]\(\?t=t1\)/) });
    // A command says nothing anybody could go by.
    w.service.wroteInOver(work, { text: '', attachments: [] });
    await Promise.resolve();
    expect(w.said.at(-1)!.text).not.toContain('passed on');
    expect(w.it.words).toEqual([{ at: w.now, role: 'worker', text: 'make it blue\n[shot.png]', about: { kind: 'item', n: 1 } }]);
    await w.until(() => w.flat.item?.n === 2 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'the next one under check');
    // Not a part of that one, though it was said to its worker's predecessor.
    expect(w.flat.item!.added).toBeUndefined();
    // The first one's checker has no say in it, nor its worker a look at what is kept from it.
    await expect(w.service.handle(check, { kind: 'iterate-hand-in', words: ['verdict', 'pass'], text: 'fine' }, false)).rejects.toThrow('no check is running');
    await expect(w.service.handle(work, { kind: 'iterate-page' }, false)).rejects.toThrow('not shown to the agent doing the job');
    expect(w.flat.item!.verdict).toBeUndefined();
    expect(w.service.at('web', { channel: 'main', thread: thread(w, 1, 'reviewer') })).toEqual({ key: check, since: Infinity });
    await w.until(() => w.it.round.n === 3 && w.it.pick?.turn?.sent === true, 'the next picking');
    expect(w.to('pick').at(-1)!.text).toContain('(said to the agent doing the job, in the topic of #1, on which nobody works any more) make it blue');
  }, LONG);

  it('stay the iteration\'s for as long as there is one, off the list and after a restart too', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.landed(1) && !w.it.gone, 'a job in, and its topics off the list');
    const old = w.jobKey(1, 'worker');
    expect(w.topics.has(old.split('#').at(-1)!)).toBe(false);
    w.boot();
    // What may put anything into one asks this (Delegation, cross-session, ScheduleService, the review).
    expect(w.service.roleOf(old)).toEqual({ id: w.id, role: 'worker', n: 1 });
    expect(w.service.overIn(old)).toContain('job 1');
    expect(w.service.at('web', { channel: 'main', thread: old.split('#').at(-1)! })).toEqual({ key: old, since: Infinity });
  }, LONG);

  it('let a turn the person began there finish, keep the copy for it, and leave no question open', async () => {
    const w = await World.started(CODE);
    const talk = gate();
    await w.until(() => w.flat.phase === 'check' && w.running.size > 0, 'a check');
    const work = w.key('worker');
    w.says('worker', 'why like this?', () => talk.wait.then(() => 'It was the shortest way.'));
    await w.until(() => w.flat.item?.n === 2 && w.flat.phase === 'prepare', 'the next one picked');
    await w.pass(60_000);
    // Its copy is made ready only when nobody is in there any more.
    expect([w.flat.phase, w.live.has(work), w.panel.list().rows[0]!.wait]).toEqual(['prepare', true, { why: 'busy', role: 'worker' }]);
    talk.open();
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the next one at work');
    expect(w.live.has(work)).toBe(false);
    const asks = gate();
    w.acts.reviewer = async () => {
      w.evidence();
      w.says('worker', 'may I?', () => asks.wait);
      w.asking.add(w.key('worker'));
      await w.handIn('reviewer', ['verdict', 'pass'], 'fine');
    };
    await w.until(() => w.flat.item?.n === 3 && w.flat.phase === 'work', 'the third one at work');
    expect(w.stopped).toContain(w.jobKey(2, 'worker'));
  }, LONG);

  it('keep no process of a turn that outlasted the job, however long it went on', async () => {
    const w = await World.started(CODE);
    const talk = gate();
    await w.until(() => w.flat.phase === 'check' && w.running.size > 0, 'a check');
    const work = w.key('worker');
    w.says('worker', 'why like this?', () => talk.wait.then(() => 'It was the shortest way.'));
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    // Nothing follows that would clear its copy.
    await w.op({ op: 'pause' });
    await w.pass(10 * 60_000);
    expect(w.live.has(work)).toBe(true);
    talk.open();
    await w.until(() => !w.live.has(work), 'its process ended');
  }, LONG);

  it('are gone back to when it collides after the person took it', async () => {
    const w = await World.started(() => ({ 'src/a.ts': 'theirs\n' }));
    await w.until(() => w.flat.shelf.length === 1, 'a job done');
    const [work, check] = [thread(w, 1, 'worker'), thread(w, 1, 'reviewer')];
    w.push({ 'src/a.ts': 'somebody else\'s\n' }, 'theirs');
    w.acts.worker = () => {
      const dir = w.copy('work');
      if (!w.flat.item?.rework) return void w.commit(dir, { 'src/z.ts': 'z\n' }, 'another');
      git(dir, 'merge', '-q', '-X', 'ours', '--no-edit', 'main');
    };
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.flat.item?.rework !== undefined && w.flat.turn?.sent === true, 'the worker back at it');
    expect([w.key('worker'), w.service.overIn(w.key('worker'))]).toEqual([`web#main#${work}`, undefined]);
    expect(state(w, 1, 'worker')).toEqual({ id: w.id, role: 'worker', job: 1 });
    expect(w.to('worker').at(-1)!.text).toContain('What to do');
    await w.until(() => w.landed(1), 'it is in');
    expect(w.it.recent.find((r) => r.key === '1')!.topics).toEqual({ worker: work, reviewer: check, pick: 't2' });
  }, LONG);

  it('are opened again when the person deletes them in the middle of it, and never twice', async () => {
    const w = await World.started(CODE);
    let checks = 0;
    w.acts.reviewer = async () => {
      if (++checks === 1) w.remove(thread(w, 1, 'worker'));
      w.evidence();
      await w.handIn('reviewer', ['verdict', checks === 1 ? 'redo' : 'pass'], 'again');
    };
    w.acts.worker = () => void w.commit(w.copy('work'), { 'src/new.ts': `${w.sent.length}\n` }, 'job');
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    await w.until(() => w.jobs.length === 3, 'what is left of the first two gone');
    expect(w.jobs.slice(0, 3)).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1']);
    // It knows nothing of the job any more, and is told all of it.
    expect(w.to('worker').at(1)!.text).toMatch(/# What to do[\s\S]*The check did not pass/);
  }, LONG);

  it('go together when the person deletes the one of a job that waits, which can still be taken', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'work', 'one done and another begun');
    const check = thread(w, 1, 'reviewer');
    w.remove(thread(w, 1, 'worker'));
    await w.pass(2 * 60_000);
    expect(w.topics.has(check)).toBe(false);
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'it is in');
  }, LONG);

  it('are not opened for a job that is called off meanwhile, nor left behind by one', async () => {
    const w = await World.started(CODE);
    const adapter = w.service.deps.platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    adapter.createThread = async (...a) => {
      const t = await open(...a);
      if (w.flat.item?.n === 1) w.service.dispatch(w.id, { type: 'skip' });
      return t;
    };
    await w.until(() => w.flat.item?.n === 2 && w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the next one at work');
    expect(w.to('worker')).toHaveLength(1);
    expect(w.jobs).toEqual(['Iteration · app', '  Job 2: Say what the app is']);
    expect(w.card(1)).toMatch(/You called it off$/);
  }, LONG);

  it('are found again when the gateway went down before one was on record', async () => {
    const w = await World.started(CODE);
    const adapter = w.service.deps.platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    let down = false;
    adapter.createThread = async (...a) => {
      const t = await open(...a);
      if (!a[1].startsWith('Job')) return t;
      w.cut();
      down = true;
      // A process that is gone cleans nothing up.
      adapter.topics!.removeThread = () => false;
      return t;
    };
    await w.until(() => down, 'the topic opened');
    expect(w.jobs).toHaveLength(2);
    w.boot();
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    expect(w.jobs.slice(0, 3)).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1']);
    expect(w.it.recent.at(-1)!.topics!.worker).toBe('t3');
  }, LONG);

  it('and cards are the same ones after a restart in every phase', async () => {
    const w = await World.started(CODE);
    const phases = ['prepare', 'work', 'check', 'merge', 'rest'] as const;
    for (const phase of phases) {
      await w.until(() => w.flat.phase === phase, phase);
      await w.until(() => w.running.size === 0 || phase === 'work' || phase === 'check', 'nothing in the way');
      w.cards.clear();
      w.boot();
      // Put out again under its name: the last ones before a crash may not have been kept.
      await w.until(() => w.card(1) !== '', `the card in ${phase}`);
    }
    await w.until(() => w.it.items === 2, 'the next one');
    expect(w.jobs.filter((l) => l.includes('ob 1'))).toEqual(['  Job 1: Say what the app is', '    Check of job 1']);
    expect(w.card(1)).toContain('Waiting for you to take it');
  }, LONG);

  it('all go with the iteration', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 2 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'two done and a third under check');
    w.open.add(thread(w, 1, 'reviewer'));
    await w.op({ op: 'refuse', item: 1, reason: 'no' });
    expect(w.jobs).toHaveLength(7);
    const { id } = w.it;
    const old = w.jobKey(2, 'worker');
    expect(await w.panel.op(id, { op: 'delete', waiting: [2] })).toEqual({ ok: true, deleted: true });
    expect(w.tree).toEqual([]);
    expect(w.service.roleOf(old)).toBeUndefined();
  }, LONG);

  it('are held against being pushed out of the list while it is under way or waits, and so is the main one', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'one done and one under check');
    await w.until(() => w.it.pick === undefined, 'nobody picking');
    const owned = (): number => [...w.topics.keys()].filter((t) => w.service.topics.owns({ platform: 'web', channel: 'main', thread: t } as never)).length;
    expect(owned()).toBe(5);
    await w.op({ op: 'end' });
    // What waits can still be taken.
    expect(owned()).toBe(3);
    await w.op({ op: 'refuse', item: 1, reason: 'no' });
    expect(owned()).toBe(0);
  }, LONG);

  it('do not hide the agent\'s quota from the first look: a job with no topic yet waits for it like any other', async () => {
    const w = await World.started(CODE);
    const asked: string[] = [];
    w.quota = (key, agent) => {
      if (agent !== 'beta') return undefined;
      asked.push(key);
      return [{ name: 'week', remaining: 0.1, resetsAt: Date.UTC(2026, 0, 5, 9, 0) } as never];
    };
    await w.until(() => w.it.entries.length === 1 && w.it.pick === undefined, 'a job for the worker');
    // It is not taken up before that.
    expect(w.panel.list().rows[0]).toMatchObject({ wait: { why: 'quota', role: 'worker', until: Date.UTC(2026, 0, 5, 9, 0) }, counts: { queued: 1, doing: 0 } });
    expect(w.jobs).toHaveLength(1);
    w.quota = (key, agent) => void (agent === 'beta' && asked.push(key));
    await w.until(() => w.flat.shelf.length === 1, 'a job done');
    asked.length = 0;
    await w.until(() => w.flat.item?.n === 2 && w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the second one');
    // What its last conversation knows of the account and the model counts for the next.
    expect(asked[0]).toBe(w.jobKey(1, 'worker'));
  }, LONG);
});

describe('an iteration from before each job had topics of its own', () => {
  /** The state file as that version left it: two fixed topics, and nothing of the rest. */
  function asBefore(w: World): void {
    const file = path.join(w.root, 'config', 'iterate', `${w.id}.json`);
    const it: OlderIteration = { ...asVersion2(w.it), v: 1 };
    const places = it.item?.topics ?? {};
    for (const [role, name] of [['worker', 'Worker · app'], ['reviewer', 'Checker · app']] as const) {
      const thread = places[role]?.thread ?? `old-${role}`;
      w.topics.set(thread, { name, under: 't1' });
      w.bound.add(`web#main#${thread}`);
      it.topics[role] = { channel: 'main', thread };
    }
    delete it.gone;
    delete it.over;
    for (const i of [...it.shelf, ...(it.item ? [it.item] : [])]) {
      delete i.topics;
      delete i.steps;
    }
    for (const r of it.recent) delete r.topics;
    w.cards.clear();
    fs.writeFileSync(file, JSON.stringify(it));
  }

  it.each(['work', 'check'] as const)('goes on in them with the job in its %s phase, then lets them go', async (phase) => {
    const w = await World.started(CODE);
    const held = gate();
    const act = w.acts[phase === 'work' ? 'worker' : 'reviewer'];
    w.acts[phase === 'work' ? 'worker' : 'reviewer'] = (t, n) => held.wait.then(() => act(t, n));
    await w.until(() => w.flat.phase === phase && w.running.size > 0, phase);
    const key = w.key(phase === 'work' ? 'worker' : 'reviewer');
    asBefore(w);
    w.boot();
    expect(w.key(phase === 'work' ? 'worker' : 'reviewer')).toBe(key);
    expect(w.service.overIn(key)).toBeUndefined();
    held.open();
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    // The turn that was under way counts, and nothing was sent twice.
    expect(w.to('worker')).toHaveLength(1);
    expect(w.it.recent.at(-1)!.topics).toMatchObject({ worker: expect.any(String), reviewer: expect.any(String) });
    expect(w.card(1)).toMatch(/- Work ✓[\s\S]*- \[Check\]\(\?t=[^)]+\) ✓[\s\S]*Waiting for you/);
    await w.until(() => w.flat.item?.n === 2 && w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the next one');
    expect(w.jobs).toEqual(['Iteration · app', '  Job 2: Say what the app is']);
  }, LONG);

  it('takes them off the list at once between jobs, and leaves a job that waits as it is until it needs a worker', async () => {
    const w = await World.started(() => ({ 'src/a.ts': 'theirs\n' }));
    w.acts.pick = async (_t, n) => {
      if (n === 1) await w.handIn('pick', ['next'], JOB);
      await w.handIn('pick', ['none'], 'looked everywhere');
    };
    await w.until(() => w.flat.shelf.length === 1 && w.it.pick === undefined && w.it.rest?.why === 'none', 'a rest');
    for (const t of w.topics.keys()) if (t !== 't1') w.topics.delete(t);
    asBefore(w);
    w.open.add('old-reviewer');
    w.boot();
    const mark = (t: string): unknown => w.panel.markOf({ platform: 'web', channel: 'main', thread: t } as never);
    expect(mark('old-worker')).toEqual({ id: w.id, role: 'worker', state: 'over' });
    // Not one of a sub-agent's either, for whoever would put something into it.
    expect(w.service.roleOf('web#main#old-reviewer' as ConversationId)).toMatchObject({ role: 'reviewer' });
    w.service.wroteInOver('web#main#old-reviewer' as ConversationId, { text: 'hm', attachments: [] });
    await Promise.resolve();
    expect(w.said.at(-1)!.text).toContain('This topic is not used any more');
    w.open.clear();
    await w.pass(2 * 60_000);
    expect(w.jobs).toEqual(['Iteration · app']);
    expect((await w.panel.detail(w.id))!.shelf[0]).not.toHaveProperty('topics');
    expect(w.cards.size).toBe(0);
    w.push({ 'src/a.ts': 'somebody else\'s\n' }, 'theirs');
    w.acts.worker = () => void git(w.copy('work'), 'merge', '-q', '-X', 'ours', '--no-edit', 'main');
    await w.op({ op: 'accept', items: [1] });
    await w.op({ op: 'go' });
    await w.until(() => w.flat.item?.n === 1 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'it is reworked');
    expect(w.jobs).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1']);
    await w.until(() => w.landed(1), 'it is in');
  }, LONG);
});
