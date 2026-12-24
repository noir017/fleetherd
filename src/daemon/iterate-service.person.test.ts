import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Role } from '../core/iterate.js';
import type { ConversationId } from '../types.js';
import { CODE, DOCS, gate, git, JOB, LONG, useWorlds, willing, World } from './iterate-world.test-helpers.js';
import { snapshotDirOf } from './turn-changes.js';

/** The loop from end to end: the person in its topics and on its page, and what an agent may not do. */

useWorlds();

describe('the person in its topics', () => {
  it('talks the main agent into a job while it rests, across a restart even', async () => {
    const w = await World.started(DOCS);
    w.acts.main = async () => {
      w.page(`p${w.sent.length}\n`);
      if (w.flat.phase === 'choose') await w.handIn('main', ['none'], 'looked everywhere');
    };
    await w.until(() => w.flat.phase === 'rest', 'a rest');
    const held = gate();
    w.says('main', 'say what the app is', async () => {
      await w.handIn('main', ['next'], JOB);
      await held.wait;
    });
    await w.until(() => w.it.round.result !== undefined, 'the job handed in');
    expect(w.flat.phase).toBe('rest');
    w.boot();
    held.open();
    await w.until(() => w.flat.item !== undefined, 'the job taken up');
    expect(w.it.words.at(-1)?.text).toBe('say what the app is');
    willing(w, DOCS);
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('has the main agent\'s answer to read, beside a job, across a restart, and once it is over', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the worker at work');
    const said = () => w.panel.list().rows[0]!.answered?.line;
    expect(said()).toBeUndefined();
    w.says('main', 'why this one?', () => 'Let me look.\n\nIt loses data.');
    await w.until(() => said() !== undefined, 'the answer on the row');
    expect(said()).toBe('It loses data.');
    const slow = gate();
    w.now += 1_000;
    w.says('main', 'and next?', () => slow.wait.then(() => 'The header.'));
    w.boot();
    slow.open();
    await w.until(() => said() === 'The header.', 'the answer to a turn that outlived the gateway');
    await w.op({ op: 'end' });
    await w.until(() => w.running.size === 0, 'the turns stopped');
    w.now += 1_000;
    w.says('main', 'what was the best of it?', () => 'The first one.');
    await w.until(() => said() === 'The first one.', 'the answer of one that is over');
    held.open();
  }, LONG);

  it('is not cut off by the round\'s own message, and is read before it', async () => {
    const w = await World.started(DOCS);
    const talk = gate();
    const seen: string[] = [];
    // The person writes while the copy for the opening is still being made.
    w.command = undefined;
    const showing = vi.spyOn(w.service, 'copiesOf');
    await w.until(() => showing.mock.calls.length > 0, 'the opening being prepared');
    w.says('main', 'start with the README', async () => {
      await talk.wait;
      seen.push(`${w.to('main').length} sent`);
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(w.to('main')).toHaveLength(0);
    talk.open();
    await w.until(() => w.to('main').length > 0, 'the opening');
    expect(seen).toEqual(['0 sent']);
    expect(w.to('main')[0]!.text).toContain('start with the README');
  }, LONG);

  it('clears the worker\'s conversation: it is told the whole job again', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    w.acts.worker = (_t, n) => (n === 1 ? held.wait : void w.commit(w.copy('work'), DOCS(1), 'job 1'));
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    w.stops.get(w.key('worker'))!();
    w.clears('worker');
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('worker')[1]!.text).toBe(w.to('worker')[0]!.text);
    expect(w.it.pause).toBeUndefined();
  }, LONG);

  it('clears it when it was sent back: it is told the job and what was wrong with it', async () => {
    const w = await World.started(DOCS);
    const { worker, reviewer } = w.acts;
    w.acts.reviewer = async (t, n) => {
      if (n > 1) return reviewer(t, n);
      await w.handIn('reviewer', ['verdict', 'redo'], 'the title is missing');
    };
    const held = gate();
    w.acts.worker = (t, n) => (n === 2 ? held.wait : worker(t, n));
    await w.until(() => w.to('worker').length === 2, 'the job sent back');
    w.stops.get(w.key('worker'))!();
    w.clears('worker');
    held.open();
    await w.until(() => w.to('worker').length === 3, 'the worker told again');
    expect(w.to('worker')[2]!.text).toContain('README says what it does');
    expect(w.to('worker')[2]!.text).toContain('the title is missing');
  }, LONG);

  it('clears the main agent\'s: the round is opened again, or it is told what is under way', async () => {
    const w = await World.started(DOCS);
    let none = true;
    const act = w.acts.main;
    w.acts.main = (t, n) => (none ? undefined : act(t, n));
    await w.until(() => w.flat.turn?.role === 'main' && w.flat.turn.sent && w.running.size === 0, 'the opening');
    w.clears('main');
    none = false;
    const held = gate();
    w.acts.worker = async () => {
      await held.wait;
      w.commit(w.copy('work'), DOCS(1), 'job 1');
    };
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the worker at work');
    expect(w.to('main').map((s) => s.header)).toEqual([expect.stringContaining('round 1'), expect.stringContaining('round 1')]);
    w.clears('main');
    await w.until(() => w.to('main').length === 3, 'the main agent told');
    expect(w.to('main')[2]!.text).toContain('is under way');
    held.open();
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('is asked by the page for a clearing, which has the status page written first; so does a long conversation', async () => {
    const w = await World.started(DOCS);
    w.context = { used: 70, size: 100 };
    await w.until(() => w.to('main').some((s) => s.header.includes('status page')), 'the page asked for');
    w.context = { used: 10, size: 100 };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.renewed.filter((r) => r.role === 'main').length).toBeGreaterThan(1);
  }, LONG);
});

describe('what only the page may do', () => {
  it('an agent can hand in only what is due from it, and start, accept or delete nothing', async () => {
    const w = new World();
    await w.create();
    await w.staffed();
    await expect(w.handIn('worker', ['next'], JOB)).rejects.toThrow(/committing it with git/);
    await expect(w.handIn('main', ['verdict', 'pass'], 'x')).rejects.toThrow(/checking/);
    await expect(w.handIn('main', ['start'], 'x')).rejects.toThrow(/not "start"/);
    await expect(w.service.handle('web#main#elsewhere' as ConversationId, { kind: 'iterate-hand-in', words: ['none'], text: 'x' }, false)).rejects.toThrow(/not one of/);
    await expect(w.service.handle(undefined, { kind: 'iterate-list' }, true)).rejects.toThrow();
    expect(w.it.status).toBe('draft');
    expect(w.sent).toEqual([]);
  });

  it('knows its topics by their address, and since when each agent is on what it is on', async () => {
    const w = await World.started(CODE);
    const at = (role: Role): unknown => w.service.at('web', { channel: 'main', thread: w.key(role).split('#').at(-1)! });
    expect(w.service.at('web', { channel: 'main', thread: 'elsewhere' })).toBeUndefined();
    await w.until(() => w.flat.phase === 'choose' && w.flat.turn?.sent === true, 'the main agent asked');
    // Nothing is wanted of the other two yet: there is no topic of theirs.
    expect(w.topics.size).toBe(1);
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the worker at work');
    expect(at('worker')).toEqual({ key: w.key('worker'), since: w.flat.item!.startedAt });
    expect(at('main')).toEqual({ key: w.key('main'), since: w.it.round.at });
  }, LONG);

  it('offers a form the agents that are not private, with what a new topic says of each, by machine', () => {
    const w = new World();
    w.config.agents.push({ ...w.config.agents[0]!, id: 'mine', private: true });
    const form = w.panel.form();
    expect(form.agents).toEqual([{ id: 'alpha' }, { id: 'beta' }, { id: 'elsewhere', host: 'other' }]);
    expect(form.groups).toEqual([
      { name: 'this machine', agents: [{ id: 'alpha', harness: 'claude', kind: 'Claude Code' }, { id: 'beta', harness: 'codex', kind: 'Codex' }] },
      { name: 'other', agents: [{ id: 'elsewhere', harness: 'claude', kind: 'Claude Code' }] },
    ]);
  });

  it('refuses an agent on another machine, a second iteration on the project, and an outdated page', async () => {
    const w = new World();
    expect(await w.panel.create({ dir: w.dir, roles: { worker: { follow: false, agent: 'elsewhere' } } })).toMatchObject({ ok: false, error: expect.stringContaining('not on the machine') });
    // Two requests at once: the slower one finds the project taken.
    const both = await Promise.all([w.panel.create({ dir: w.dir }), w.panel.create({ dir: path.join(w.dir, 'src') })]);
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(w.panel.list().rows).toHaveLength(1);
    expect(await w.panel.create({ dir: path.join(w.dir, 'src') })).toMatchObject({ ok: false, error: expect.stringContaining('already works') });
    expect(await w.panel.op(w.id, { op: 'direction', text: 'x', version: 0 })).toMatchObject({ ok: false, conflict: true });
    // Before anything was ever sent there is no directory for it yet.
    expect(await w.panel.writePage(w.id, 'first', { missing: true })).toMatchObject({ ok: true, page: { text: 'first' } });
    w.page('by the agent\n');
    expect(await w.panel.writePage(w.id, 'mine', { missing: true })).toMatchObject({ ok: false, conflict: true });
    const page = (await w.panel.detail(w.id))!.page;
    expect(page).toMatchObject({ ok: true, text: 'by the agent\n' });
    if (page.ok) expect(await w.panel.writePage(w.id, 'mine', { mtimeMs: page.mtimeMs, size: page.size, sha256: page.sha256 })).toMatchObject({ ok: true, page: { text: 'mine' } });
  });

  it('leaves nothing of one whose topic could not be opened', async () => {
    const w = new World();
    const { platforms } = w.service.deps;
    const adapter = platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    let n = 0;
    adapter.createThread = (async (...a: Parameters<typeof open>) => (++n === 1 ? Promise.reject(new Error('no room')) : open(...a))) as typeof open;
    expect(await w.panel.create({ dir: w.dir, direction: 'x' })).toMatchObject({ ok: false, error: 'no room' });
    expect(w.topics.size).toBe(0);
    expect(w.panel.list().rows).toEqual([]);
    expect(fs.readdirSync(path.join(w.root, 'config', 'iterate'))).toEqual([]);
  });

  it('pauses when somebody went around the program, and leaves nothing behind once deleted', async () => {
    const w = await World.started(CODE);
    w.acts.worker = () => {
      w.commit(w.copy('work'), { 'src/b.ts': 'x\n' }, 'pushed by hand');
      git(w.copy('work'), 'push', '-q', w.bare, 'HEAD:main');
    };
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'foreign', note: expect.stringContaining('pushed by hand') });
    expect(w.posts.at(-1)).toContain('paused');
    const { home, id } = w.it;
    const waiting = w.flat.shelf.map((i) => i.n);
    // The page's turn changes keep a repository of every directory an agent works in.
    const kept = path.join(w.root, '.fleetherd', 'snapshots', 'somebody-elses');
    const ofCopies = (['main', 'work'] as const).map((n) => snapshotDirOf(w.root, fs.realpathSync(w.copy(n))));
    for (const dir of [kept, ...ofCopies]) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    expect(await w.panel.op(id, { op: 'delete', waiting: [99] })).toMatchObject({ ok: false, conflict: true });
    expect(await w.panel.op(id, { op: 'delete', waiting })).toEqual({ ok: true, deleted: true });
    expect(fs.existsSync(home)).toBe(false);
    expect([kept, ...ofCopies].filter((dir) => fs.existsSync(dir))).toEqual([kept]);
    expect(w.topics.size).toBe(0);
    expect(git(w.dir, 'for-each-ref', 'refs/iterate')).toBe('');
    expect(w.panel.list().rows).toEqual([]);
    expect(fs.readdirSync(path.join(w.root, 'config', 'iterate'))).toEqual([]);
  }, LONG);

  it('deletes one whose files cannot all be deleted, or whose project is gone, and says what is still there', async () => {
    let root = true;
    try {
      execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
    } catch {
      root = false;
    }
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length > 0, 'a finished job');
    const { home, id } = w.it;
    w.service.hold();
    try {
      if (root) execFileSync('sudo', ['-n', 'sh', '-c', 'mkdir data && echo x > data/x'], { cwd: w.copy('check') });
      fs.rmSync(w.dir, { recursive: true });
      const left = root ? { left: expect.stringContaining(path.join(home, 'check/data/x')) } : {};
      expect(await w.panel.op(id, { op: 'delete', waiting: w.flat.shelf.map((i) => i.n) })).toEqual({ ok: true, deleted: true, ...left });
      expect(w.panel.list().rows).toEqual([]);
      expect(w.topics.size).toBe(0);
      expect(fs.existsSync(home)).toBe(root);
    } finally {
      if (root) execFileSync('sudo', ['-n', 'rm', '-rf', home]);
    }
  }, LONG);

  it('deletes one in the middle of its checks, and nothing of it comes back', async () => {
    const w = await World.started(DOCS, { settings: { checks: ['check'] } });
    let checking = false;
    const main = w.copy('main');
    w.command = async (_c, signal) => {
      checking = true;
      // Told to stop, it still writes for a moment.
      await new Promise<void>((r) => signal.addEventListener('abort', () => setTimeout(r, 300)));
      fs.mkdirSync(path.join(main, 'cache'), { recursive: true });
      return 1;
    };
    await w.until(() => checking, 'the check');
    const { id, home } = w.it;
    expect(await w.panel.op(id, { op: 'delete', waiting: [] })).toEqual({ ok: true, deleted: true });
    await w.pass(10 * 60_000);
    expect([w.topics.size, fs.existsSync(home), w.panel.list().rows.length]).toEqual([0, false, 0]);
    expect(w.log()).toEqual(['first']);
  }, LONG);

  it('leaves no topic behind that was being opened while it was deleted', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.flat.phase === 'check', 'a check');
    const adapter = w.service.deps.platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    const { it, flat } = w;
    adapter.createThread = async (...a) => {
      const t = await open(...a);
      w.service.forget(it);
      return t;
    };
    w.remove(flat.item!.topics!.worker!.thread!);
    await expect(w.service.topics.open(it, 'worker')).rejects.toThrow();
    expect(w.topics.size).toBe(0);
  }, LONG);

  it('drops the job on hand when the person does not want it, and says so to the main agent', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.flat.phase === 'work' && w.running.size > 0, 'the worker at work');
    const work = w.key('worker');
    await w.op({ op: 'skip', reason: 'not this week' });
    expect(w.stopped).toContain(work);
    await w.until(() => w.it.round.n === 2 && w.flat.turn?.sent === true, 'the next round');
    expect(w.it.status).toBe('running');
    expect(w.to('main').at(-1)!.text).toContain('not this week');
  }, LONG);

  it('ends with the turns stopped and the shelf kept: what is taken later still goes in, and it can go on', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'work' && w.flat.turn?.sent === true, 'one done and another begun');
    await w.op({ op: 'end' });
    const sent = w.sent.length;
    await w.pass(60 * 60_000);
    expect(w.sent).toHaveLength(sent);
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the accepted one in');
    expect(w.it.status).toBe('ended');
    await w.op({ op: 'resume' });
    await w.until(() => w.it.items === 3, 'a new job');
  }, LONG);

  it('posts the day\'s results once, and lets go of the evidence of what was not taken after a month', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1, 'a job done');
    const evidence = path.join(w.service.deps.store.dirOf(w.id), 'evidence', '1');
    await w.op({ op: 'pause' });
    await w.pass(6 * 60 * 60_000);
    expect(w.posts.filter((p) => p.includes('Results'))).toEqual([expect.stringContaining('#1 Say what the app is')]);
    await w.op({ op: 'refuse', item: 1, reason: 'no' });
    expect(fs.existsSync(evidence)).toBe(true);
    w.now += 31 * 24 * 60 * 60_000;
    await w.pass(2 * 60_000);
    await expect.poll(() => fs.existsSync(evidence)).toBe(false);
  }, LONG);
});

describe('a command the loop has no place for yet', () => {
  const LATER: Array<[words: string[], text: string]> = [
    [['next', '7'], JOB],
    [['next'], `${JOB}\ntouches: src/a.ts`],
    [['decline', '7'], 'mended'],
    [['decline'], 'The queue\nit works'],
    [['add'], 'show the length'],
    [['move', '7', 'first'], ''],
    [['pause'], ''],
  ];

  it('says so and changes nothing, and a wrong one is told what is wrong with it first', async () => {
    const w = await World.started(CODE);
    const answers: string[] = [];
    const states: string[] = [];
    const tried = (role: Role, words: string[], text: string): Promise<void> => w.handIn(role, words, text).then(() => void answers.push('taken'), (e: Error) => void answers.push(e.message));
    const mine = w.acts.main;
    w.acts.main = async (t, n) => {
      if (w.flat.phase === 'choose') {
        // On record that it was asked: what changes from here on is the commands' doing.
        while (!w.flat.turn?.sent) await new Promise((r) => setTimeout(r, 1));
        states.push(JSON.stringify(w.it));
        for (const [words, text] of LATER) await tried('main', words, text);
        await tried('main', ['unneeded'], 'mended');
        await tried('main', ['move', '7', 'up'], '');
        await w.run('main', { kind: 'iterate-jobs' }).catch((e: Error) => answers.push(e.message));
        states.push(JSON.stringify(w.it));
      }
      return mine(t, n);
    };
    const does = w.acts.worker;
    w.acts.worker = async (t, n) => {
      await tried('worker', ['unneeded'], 'mended');
      await tried('worker', ['add'], 'x');
      await w.run('worker', { kind: 'iterate-jobs' }).catch((e: Error) => answers.push(e.message));
      return does(t, n);
    };
    await w.until(() => w.flat.phase === 'check', 'the first job done');
    expect(answers).toEqual([
      ...['`iterate next 7`', '`touches:`', '`iterate decline`', '`iterate decline`', '`iterate add`', '`iterate move`', '`iterate pause`'].map((what) => `${what} cannot be used yet; nothing was changed`),
      'only the agent doing the job can say that nothing needs changing',
      expect.stringContaining('iterate move 12 before 7'),
      '`iterate jobs` cannot be used yet; nothing was changed',
      '`iterate unneeded` cannot be used yet; nothing was changed',
      expect.stringContaining('committing it with git'),
      expect.stringContaining('the list of jobs is not shown to the agent doing one'),
    ]);
    expect(states[1]).toBe(states[0]);
    expect(w.it).toMatchObject({ status: 'running', items: 1 });
  }, LONG);

  it('says so from a block too, in the reminder that follows', async () => {
    const w = await World.started(CODE);
    const mine = w.acts.main;
    w.acts.main = (t, n) => (n === 1 ? 'Not worth it.\n\n```\niterate decline 7\nmended\n```' : mine(t, n));
    await w.until(() => w.flat.phase === 'work', 'a job after the reminder');
    expect(w.to('main')).toHaveLength(2);
    expect(w.to('main')[1]!.header).toContain('reminder');
    expect(w.to('main')[1]!.text).toContain('`iterate decline` cannot be used yet; nothing was changed');
  }, LONG);
});
