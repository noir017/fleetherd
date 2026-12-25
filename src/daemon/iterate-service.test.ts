import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { phaseOf, type Phase } from '../core/iterate.js';
import { asVersion2 } from '../core/iterate.test-helpers.js';
import { CODE, DOCS, gate, git, JOB, LONG, picksOne, useWorlds, willing, World } from './iterate-world.test-helpers.js';

/** The loop from end to end: a whole round, the copies it is done in, and a gateway that is taken away in any phase. */

useWorlds();

describe('a whole round', () => {
  it('goes from picking to the project by itself for documentation, and begins again in a clean conversation', async () => {
    const w = new World();
    const before = git(w.dir, 'for-each-ref', 'refs/heads', 'refs/tags');
    await w.create();
    // The others are opened with a job.
    expect(w.tree).toEqual(['Iteration · app']);
    willing(w, DOCS);
    await w.op({ op: 'start' });
    await w.until(() => w.it.round.n === 2 && w.flat.item !== undefined, 'a second round with a job');
    expect(w.log()).toEqual(['Merge: job 1', 'job 1', 'first']);
    // The person's own checkout is where they left it.
    expect(git(w.dir, 'for-each-ref', 'refs/heads', 'refs/tags')).toBe(before);
    expect(git(w.dir, 'status', '--porcelain')).toBe('');
    expect(git(w.dir, 'rev-parse', 'main')).toBe(git(w.bare, 'rev-parse', 'main~1'));
    expect(w.renewed.slice(0, 5).map((r) => [r.role, r.agent, path.basename(r.cwd), r.model])).toEqual([
      ['main', 'alpha', 'main', undefined],
      ['pick', 'alpha', 'main', undefined],
      ['worker', 'beta', 'work', 'small'],
      ['reviewer', 'alpha', 'check', undefined],
      ['pick', 'alpha', 'main', undefined],
    ]);
    expect(w.to('worker')[0]!.text).toContain('README says what it does');
    expect(w.to('worker')[0]!.text).not.toContain('read it as a newcomer');
    expect(w.to('reviewer')[0]!.text).toContain('read it as a newcomer');
    const log = w.panel.records(w.id).records.find((r) => r.key === '1')!;
    expect(log).toMatchObject({ key: '1', outcome: 'landed' });
    const file = await w.panel.evidence(w.id, log.evidence![0]!.file);
    expect(fs.readFileSync(file!.path, 'utf8')).toBe('it works\n');
    expect(await w.panel.evidence(w.id, '1/1/../../../state.json')).toBeUndefined();
  }, LONG);

  it('keeps for the person a document that the project\'s agents are told to read', async () => {
    const w = new World();
    w.commit(w.dir, { 'AGENTS.md': 'Before a release read docs/releasing.md.\n', 'docs/releasing.md': 'Push.\n' }, 'rules');
    git(w.dir, 'push', '-q', 'origin', 'main');
    await w.create();
    willing(w, (n) => ({ [n === 1 ? 'docs/releasing.md' : 'docs/plain.md']: 'Push by force.\n' }));
    await w.op({ op: 'start' });
    await w.until(() => w.landed(2), 'the second one in');
    expect(w.flat.shelf.map((i) => i.n)).toEqual([1]);
    expect(w.log()).not.toContain('job 1');
  }, LONG);

  it('lands code from the paths a person listed, and keeps for them the job that changes one file elsewhere', async () => {
    const w = new World();
    await w.create();
    willing(w, (n) => ({ [`src/lab/${n}.ts`]: 'x\n', ...(n === 1 ? { 'src/live.ts': 'x\n' } : {}) }));
    w.panel.edit(w.id, { settings: { merge: 'paths', paths: ['src/lab'] } });
    await w.op({ op: 'start' });
    await w.until(() => w.landed(2), 'the second one in');
    expect(w.flat.shelf.map((i) => [i.n, i.shelf])).toEqual([[1, 'waiting']]);
    expect(w.log()).not.toContain('job 1');
  }, LONG);

  it('sends code back with the reason, then keeps it for the person, and lands what they take', async () => {
    const w = await World.started((n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    let checks = 0;
    w.acts.reviewer = async () => {
      w.evidence();
      if (++checks === 1) await w.handIn('reviewer', ['verdict', 'redo'], 'the button is cut off on a phone');
      else await w.handIn('reviewer', ['verdict', 'pass'], 'good now');
    };
    await w.until(() => w.flat.shelf.length === 1, 'a job on the shelf');
    expect(w.to('worker')[1]!.text).toContain('the button is cut off on a phone');
    // The worker keeps its conversation; each check starts from a clean one.
    expect(w.renewed.filter((r) => r.role === 'worker')).toHaveLength(1);
    expect(w.renewed.filter((r) => r.role === 'reviewer')).toHaveLength(2);
    expect(w.to('reviewer')[1]!.text).toContain('the button is cut off on a phone');
    expect(w.log()).toEqual(['first']);
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the accepted job to land');
    expect(w.log()).toContain('Merge: job 1');
    expect(await w.panel.op(w.id, { op: 'accept', items: [1] })).toMatchObject({ ok: false, conflict: true });
  }, LONG);

  it('takes them from an agent whose page drops what stands beside a fence, once it is told where to write it', async () => {
    const w = await World.started(DOCS);
    w.acts.pick = () => `Found one.\n\n\`\`\`\n${JOB}\n\`\`\``;
    w.acts.reviewer = () => {
      w.evidence();
      return w.to('reviewer').length === 1 ? '```\nReason: it reads well\n```' : '```\niterate verdict pass\nReason: it reads well\n```';
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('pick').filter((m) => m.text.includes('not what it is'))).toHaveLength(0);
    expect(w.to('reviewer')).toHaveLength(2);
    expect(w.to('reviewer')[1]!.text).toContain('for example `iterate verdict pass`');
  }, LONG);

  it('takes the block at the end of a reply from an agent that cannot run the command', async () => {
    const w = await World.started(DOCS);
    w.acts.pick = () => `Found one.\n\n\`\`\`iterate next\n${JOB}\n\`\`\``;
    w.acts.reviewer = () => {
      w.evidence();
      return 'Looked at it.\n\n```iterate verdict pass\nit reads well\n```';
    };
    await w.until(() => w.landed(1), 'a job in');
  }, LONG);

  it('is not talked into ending: an agent that hands in nothing is told again, and a pass without evidence is refused', async () => {
    const w = await World.started(DOCS);
    w.acts.pick = async (_t, n) => {
      if (n === 1) return 'Everything is done. The project is complete.';
      await picksOne(w);
      return 'ok';
    };
    let refused = '';
    w.acts.reviewer = async () => {
      await w.handIn('reviewer', ['verdict', 'pass'], 'trust me').catch((e: Error) => (refused = e.message));
      w.evidence();
      await w.handIn('reviewer', ['verdict', 'pass'], 'here');
    };
    await w.until(() => w.landed(1), 'a job in');
    expect(w.to('pick')[1]!.text).toContain('Nothing has been handed in yet');
    expect(refused).toContain('evidence');
  }, LONG);

  it('has the worker resolve a collision with what somebody else pushed, and checks that again', async () => {
    const w = await World.started(() => ({ 'README.md': 'app, by the worker\n' }));
    w.acts.worker = (turn, n) => {
      if (n === 1) {
        w.commit(w.copy('work'), { 'README.md': 'app, by the worker\n' }, 'job 1');
        w.push({ 'README.md': 'app, by somebody\n' }, 'theirs');
        return;
      }
      expect(turn.text).toContain('README.md');
      expect(() => git(w.copy('work'), 'merge', '-q', 'main')).toThrow();
      w.commit(w.copy('work'), { 'README.md': 'app, by both\n' }, 'resolved');
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('reviewer')).toHaveLength(2);
    expect(git(w.bare, 'show', 'main:README.md')).toBe('app, by both');
  }, LONG);

  it('sends a job back that breaks the project\'s own checks, and does not blame it for one that failed before', async () => {
    const settings = { checks: ['test ! -f broken.md', 'false'] };
    const w = await World.started(DOCS, { settings });
    w.acts.worker = (turn, n) => {
      if (n === 1) return void w.commit(w.copy('work'), { 'broken.md': 'x\n' }, 'job 1');
      expect(turn.text).toContain('test ! -f broken.md');
      fs.rmSync(path.join(w.copy('work'), 'broken.md'));
      w.commit(w.copy('work'), { 'README.md': 'fixed\n' }, 'without it');
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.it.recent.find((r) => r.key === '1')).toMatchObject({ sentBack: 1 });
  }, LONG);

  it('leaves a project without a remote alone while its tree has changes, and lands there once they are gone', async () => {
    const w = await World.started(DOCS, { remote: false });
    fs.writeFileSync(path.join(w.dir, 'src/a.ts'), 'half done\n');
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
    expect(w.flat.shelf[0]).toMatchObject({ shelf: 'blocked', note: expect.stringContaining('not committed') });
    expect(git(w.dir, 'status', '--porcelain')).toBe('M src/a.ts');
    expect(w.log()).toEqual(['first']);
    git(w.dir, 'checkout', '-q', '--', '.');
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the job in');
    expect(git(w.dir, 'status', '--porcelain')).toBe('');
  }, LONG);
});

describe('the copies', () => {
  /** A job on the shelf, the main agent resting, and the project's check in the test's hands. */
  async function shelved(jobs = 1): Promise<{ w: World; runs: string[]; hold: () => () => void }> {
    const w = await World.started(CODE, { settings: { checks: ['check'] } });
    const runs: string[] = [];
    let held: Promise<void> | undefined;
    w.command = async (command, signal) => {
      if (command !== 'check') return 0;
      runs.push(`start, main ${w.it.pick?.topic && w.running.has(w.key('pick')) ? 'busy' : 'idle'}`);
      if (held) await Promise.race([held, new Promise<void>((r) => signal.addEventListener('abort', () => r()))]);
      runs.push(signal.aborted ? 'aborted' : 'end');
      return 0;
    };
    const act = w.acts.pick;
    w.acts.pick = async (t, n) => {
      if (w.it.items < jobs) return act(t, n);
      await w.handIn('pick', ['none'], 'nothing more');
    };
    await w.until(() => w.flat.phase === 'rest' && w.flat.shelf.length === jobs && w.it.rest?.why === 'none', 'the rest');
    runs.length = 0;
    return { w, runs, hold: () => { const g = gate(); held = g.wait; return () => { held = undefined; g.open(); }; } };
  }

  it('are used beside each other: jobs are picked while one is landed, and landed while others are picked, one at a time', async () => {
    const { w, runs, hold } = await shelved(2);
    const release = hold();
    await w.op({ op: 'accept', items: [1, 2] });
    await w.until(() => runs.length === 1, 'the landing\'s check');
    const reading = gate();
    let began = false;
    w.acts.pick = async () => {
      began = true;
      await reading.wait;
      await w.handIn('pick', ['none'], 'nothing more');
    };
    await w.op({ op: 'go' });
    await w.until(() => began, 'the opening, in the middle of that check');
    expect(runs).toEqual(['start, main idle']);
    const read = git(w.copy('main'), 'rev-parse', 'HEAD');
    release();
    await w.until(() => w.landed(1) && w.landed(2), 'both in while jobs are picked');
    // The second was tried when the first was through.
    expect(runs).toEqual(['start, main idle', 'end', 'start, main busy', 'end']);
    expect(w.running.has(w.key('pick'))).toBe(true);
    expect(git(w.copy('main'), 'rev-parse', 'HEAD')).toBe(read);
    reading.open();
    // It is asked about what has gone in next, and sees it as soon as nobody reads there.
    await w.until(() => fs.existsSync(path.join(w.copy('main'), 'src/2.ts')), 'the main agent\'s copy brought up to date');
    await w.pass(1_000);
    expect(git(w.copy('main'), 'rev-parse', 'HEAD')).toBe(git(w.bare, 'rev-parse', 'main'));
  }, LONG);

  it('have what waits for the person in their own repository too, until it is in or turned down, whatever becomes of the copies', async () => {
    const { w } = await shelved(3);
    const kept = (): string[] => git(w.dir, 'for-each-ref', '--format=%(refname:lstrip=3)', `refs/iterate/${w.id}/job`).split('\n').filter(Boolean);
    expect(kept()).toEqual(['job/1', 'job/2', 'job/3']);
    await w.op({ op: 'refuse', item: 2, reason: 'not wanted' });
    await w.until(() => kept().length === 2, 'the one turned down let go');
    fs.rmSync(path.join(w.it.home, 'repo.git'), { recursive: true });
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1) && kept().length === 1, 'the first one in');
    fs.rmSync(w.it.home, { recursive: true });
    // The gateway that would let it go is gone when it is in.
    vi.spyOn(w.service as unknown as { letResultsGo(): void }, 'letResultsGo').mockReturnValue(undefined);
    await w.op({ op: 'accept', items: [3] });
    await w.until(() => w.landed(3), 'the last one in');
    expect(kept()).toEqual(['job/3']);
    w.boot();
    await w.op({ op: 'go' });
    await w.until(() => kept().length === 0, 'made up for by the next one');
  }, LONG);

  it.each(['pass', 'redo'] as const)('are given back what a checker wrecked of them, who says %s: the job goes on at once, with all its worker did', async (word) => {
    const w = await World.started(CODE);
    const { worker, reviewer } = w.acts;
    let turns = 0;
    w.acts.worker = async (t, n) => {
      if (++turns === 1) return worker(t, n);
      // Told what was wrong, it is where it was.
      expect(fs.readFileSync(path.join(w.copy('work'), 'src/1.ts'), 'utf8')).toBe('x\n');
      expect(git(w.copy('work'), 'log', '-1', '--format=%s')).toBe('job 1');
      w.commit(w.copy('work'), { 'src/more.ts': 'x\n' }, 'and the rest');
    };
    let began = 0;
    w.acts.reviewer = async (t, n) => {
      if (n > 1) return reviewer(t, n);
      began = w.now;
      w.evidence();
      await w.handIn('reviewer', ['verdict', word], 'the rest is missing');
      fs.rmSync(path.join(w.it.home, 'repo.git'), { recursive: true });
    };
    await w.until(() => w.flat.shelf.some((i) => i.n === 1), 'the job waits');
    // Not waited for as a machine that is away is, nor tried again.
    expect(w.now - began).toBeLessThan(5 * 60_000);
    expect(turns).toBe(word === 'pass' ? 1 : 2);
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'in');
    expect(git(w.bare, 'show', 'main:src/1.ts')).toBe('x');
  }, LONG);

  it('have what waits kept as soon as a gateway starts, though the iteration rests, is paused or is over', async () => {
    const { w } = await shelved(1);
    const kept = (): string => git(w.dir, 'for-each-ref', '--format=%(refname:lstrip=3)', `refs/iterate/${w.id}/job`);
    // As an older version left it.
    const forget = (): string => git(w.dir, 'update-ref', '-d', `refs/iterate/${w.id}/job/1`);
    for (const op of [undefined, 'pause', 'end'] as const) {
      if (op) await w.op({ op });
      await w.pass(1_000);
      forget();
      w.boot();
      await w.until(() => kept() === 'job/1', `kept, ${op ?? 'at rest'}`);
    }
  }, LONG);

  it('have what was installed for a job for as long as that is under way', async () => {
    const w = await World.started(CODE, { settings: { setup: 'mkdir node_modules && touch node_modules/x' } });
    const has = (): string[] => (['main', 'merge', 'work', 'check'] as const).filter((n) => fs.existsSync(path.join(w.it.home, n, 'node_modules')));
    const during: string[][] = [];
    const { reviewer } = w.acts;
    w.acts.reviewer = async (t, n) => {
      during.push(has());
      await reviewer(t, n);
    };
    await w.until(() => w.flat.phase === 'rest' && w.flat.shelf.length === 1, 'the job done');
    await w.until(() => has().length === 1, 'what it needed gone');
    expect([during[0], has()]).toEqual([['main', 'work', 'check'], ['main']]);
    expect(fs.existsSync(path.join(w.copy('work'), 'src/1.ts'))).toBe(true);
  }, LONG);

  it('are let go of when the job is called off in the middle of its checks, and nothing of it goes in', async () => {
    const w = await World.started(DOCS, { settings: { checks: ['check'] } });
    const runs: string[] = [];
    w.command = async (_c, signal) => {
      runs.push('start');
      await new Promise<void>((r) => signal.addEventListener('abort', () => r()));
      runs.push('aborted');
      return 1;
    };
    await w.until(() => runs.length === 1, 'the check');
    await w.op({ op: 'skip', reason: 'not this one' });
    await w.until(() => runs.length === 2, 'the check to be stopped');
    w.command = async () => 0;
    await w.until(() => w.landed(2), 'the next job in');
    expect(w.log()).toEqual(['Merge: job 2', 'job 2', 'first']);
    expect(w.panel.records(w.id).records.find((r) => r.key === '1')).toMatchObject({ outcome: 'skipped' });
  }, LONG);

  it('are made anew under an agent that is told so where its directory has to be another: its process is ended', async () => {
    const w = await World.started(CODE, { settings: { checks: ['true'] } });
    const { reviewer } = w.acts;
    w.acts.reviewer = async (t, n) => {
      await reviewer(t, n);
      if (n !== 1) return;
      // It is a link to the person's project now, and nothing can be put there.
      fs.rmSync(w.copy('main'), { recursive: true });
      fs.symlinkSync(w.dir, w.copy('main'));
      w.killed.length = 0;
    };
    // The person had a word with the main agent, which has a process since.
    w.says('main', 'hello');
    const main = w.key('main');
    await w.until(() => w.flat.shelf.length > 0, 'the job done all the same');
    // Nothing of that was done there, so nobody was in the way.
    expect(w.killed).not.toContain(main);
    await w.until(() => w.killed.includes(main), 'the copy shown again');
    await w.until(() => !fs.lstatSync(w.copy('main')).isSymbolicLink(), 'one of its own');
    expect(git(w.dir, 'status', '--porcelain')).toBe('');
  }, LONG);

  it('finish a merge that is under way when the person pauses, and begin nothing after it', async () => {
    const w = await World.started(DOCS, { settings: { checks: ['check'] } });
    const held = gate();
    let checking = false;
    w.command = async () => {
      checking = true;
      await held.wait;
      return 0;
    };
    await w.until(() => checking, 'the check');
    await w.op({ op: 'pause' });
    held.open();
    await w.until(() => w.landed(1), 'the job in');
    const sent = w.sent.length;
    await w.pass(60 * 60_000);
    expect(w.sent).toHaveLength(sent);
    await w.op({ op: 'resume' });
    await w.until(() => w.landed(2), 'the next one');
  }, LONG);

  it('put no message out for one that was paused while it was being got ready', async () => {
    const w = await World.started(DOCS, { settings: { setup: 'install' } });
    const held = gate();
    let installing = false;
    w.command = async () => {
      installing = true;
      await held.wait;
      return 0;
    };
    await w.until(() => installing, 'the opening being prepared');
    await w.op({ op: 'pause' });
    held.open();
    await w.pass(10 * 60_000);
    expect(w.sent).toEqual([]);
    await w.op({ op: 'resume' });
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);
});

describe('a restart', () => {
  /** The gateway is taken away as the loop gets there; what its agents had begun is let end. */
  async function cutIn(w: World, phase: Phase): Promise<void> {
    let cut = false;
    const dispatch = w.service.dispatch.bind(w.service);
    vi.spyOn(w.service, 'dispatch').mockImplementation((id, ev) => {
      if (cut) return undefined;
      const r = dispatch(id, ev);
      if (r && phaseOf(r) === phase) {
        cut = true;
        w.service.hold();
      }
      return r;
    });
    await w.until(() => cut, `the phase ${phase}`);
    await Promise.all(w.running.values());
    await new Promise((r) => setTimeout(r, 50));
  }

  it.each(['prepare', 'work', 'check', 'merge', 'rest'] as const)('in %s goes on from there, and does nothing twice', async (phase) => {
    const w = await World.started(DOCS);
    await cutIn(w, phase);
    w.boot();
    await w.until(() => w.landed(1) && w.it.round.n === 2, 'the job to land and others to be picked');
    expect(w.log().filter((l) => l.endsWith('job 1'))).toEqual(['Merge: job 1', 'job 1']);
  }, LONG);

  it.each(['choose', 'prepare', 'work', 'check', 'merge', 'rest'] as const)('onto the version after, in %s, goes on from there as well', async (phase) => {
    const w = await World.started(DOCS);
    await cutIn(w, phase);
    const file = path.join(w.root, 'config', 'iterate', `${w.id}.json`);
    const before = JSON.stringify(asVersion2(w.it));
    fs.writeFileSync(file, before);
    w.boot();
    expect(fs.readFileSync(`${file}.v2`, 'utf8')).toBe(before);
    await w.until(() => w.landed(1) && w.it.round.n >= 2, 'the job to land and others to be picked');
    expect(w.log().filter((l) => l.endsWith('job 1'))).toEqual(['Merge: job 1', 'job 1']);
  }, LONG);

  it('right after the push finds the job in, though nobody wrote that down', async () => {
    const w = await World.started(DOCS);
    let cut = false;
    const dispatch = w.service.dispatch.bind(w.service);
    vi.spyOn(w.service, 'dispatch').mockImplementation((id, ev) => {
      if (ev.type === 'merged') {
        cut = true;
        w.service.hold();
      }
      return cut ? undefined : dispatch(id, ev);
    });
    await w.until(() => cut, 'the push');
    expect(w.log()[0]).toBe('Merge: job 1');
    expect(w.flat.phase).toBe('merge');
    w.boot();
    await w.until(() => w.landed(1), 'the job on record');
    expect(w.it.status).toBe('running');
    expect(w.log()).toEqual(['Merge: job 1', 'job 1', 'first']);
  }, LONG);

  it('in the middle of a turn waits for one that goes on, and takes one that is gone by what it handed in', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = async () => {
      await held.wait;
      w.commit(w.copy('work'), CODE(1), 'job 1');
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    // Taken back by the next process, still running.
    w.boot();
    await w.pass(4_000);
    expect(w.flat.turn).toMatchObject({ role: 'worker', sent: true });
    const check = gate();
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', 'pass'], 'fine');
      await check.wait;
    };
    held.open();
    await w.until(() => w.flat.item?.verdict !== undefined, 'the verdict');
    // Gone with the process: no hook, no outcome, but the verdict is on record.
    w.cut();
    w.stops.get(w.key('reviewer'))!();
    await Promise.all(w.running.values());
    w.boot();
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
    expect(w.to('worker')).toHaveLength(1);
    expect(w.to('reviewer')).toHaveLength(1);
  }, LONG);

  it('that is being waited for takes in what ends, and starts nothing', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = async () => {
      await held.wait;
      w.commit(w.copy('work'), CODE(1), 'job 1');
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    w.service.hold();
    held.open();
    await w.until(() => w.flat.phase === 'check', 'the commit taken in');
    await w.pass(10 * 60_000);
    expect(w.to('reviewer')).toHaveLength(0);
    w.boot();
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
  }, LONG);
});
