import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setSecretEnvNames } from '../config/env-expand.js';
import type { IteratePanelDetail, IteratePanelOp } from '../platform/workbench.js';
import type { ConversationId } from '../types.js';
import { CODE, DOCS, gate, git, LONG, useWorlds, World } from './iterate-world.test-helpers.js';
import { beganAt } from './shell-run.js';

/** The person's command for once work is in, from the page to a real shell in the copy that is merged in, and all that can get in its way. */

useWorlds();
afterEach(() => {
  vi.unstubAllEnvs();
  setSecretEnvNames([]);
});

const RUNS = 'echo "$ITERATE_COMMIT|$ITERATE_JOBS|$PWD|$(git rev-parse HEAD)|$(git symbolic-ref --short HEAD)" >> "$OUT"';

/** One whose jobs wait for the person, with this command. Each run of it leaves a line in `ran`. */
async function world(command: string, o: { settings?: Record<string, unknown>; files?: (n: number) => Record<string, string>; world?: ConstructorParameters<typeof World>[0] } = {}): Promise<{ w: World; ran: () => string[] }> {
  let out = '';
  const w = await World.started(o.files ?? CODE, { ...o.world, settings: { after: command.replaceAll('$OUT', '$HOME_OF_TEST/ran'), ...o.settings } });
  out = path.join(w.root, 'ran');
  vi.stubEnv('HOME_OF_TEST', w.root);
  return { w, ran: () => (fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim().split('\n') : []) };
}
const waiting = (w: World): number[] => w.it.entries.filter((e) => e.shelf === 'waiting').map((e) => e.n);
const waits = (w: World, count: number): Promise<void> => w.until(() => waiting(w).length >= count, `${count} waiting`);
const accept = (w: World, ...items: number[]): Promise<void> => w.op({ op: 'accept', items });
const after = (w: World, n: number) => w.service.deps.store.record(w.id, String(n))?.after;
const detail = async (w: World): Promise<IteratePanelDetail> => (await w.panel.detail(w.id))!;
const op = (w: World, o: IteratePanelOp): Promise<unknown> => w.panel.op(w.id, o);
const quiet = (): void => void vi.spyOn(console, 'warn').mockImplementation(() => {});
/** In place of a shell: the command hangs until its gate opens, and anything else goes through. */
function holding(w: World, code = 0): { runs: string[]; open: () => void } {
  const [held, runs] = [gate(), [] as string[]];
  w.command = async (command, signal) => {
    if (command !== './deploy') return 0;
    runs.push(command);
    await Promise.race([held.wait, new Promise((r) => signal.addEventListener('abort', r, { once: true }))]);
    return code;
  };
  return { runs, open: held.open };
}

describe('the command for once work is in', () => {
  it('runs once for a job the person takes, in the copy that is merged in, at what just went in, with everything installed', async () => {
    const { w, ran } = await world(`test -f node_modules/dep && ${RUNS}`, { settings: { setup: 'mkdir -p node_modules && : > node_modules/dep' } });
    await waits(w, 1);
    expect(ran()).toEqual([]);
    await accept(w, 1);
    await w.until(() => after(w, 1) !== undefined, 'what came of it');
    const landed = w.it.recent.find((r) => r.key === '1')!.landed!;
    expect(ran()).toEqual([`${landed}|1|${fs.realpathSync(w.copy('main'))}|${landed}|main`]);
    expect(landed).toBe(git(w.bare, 'rev-parse', 'main'));
    expect(after(w, 1)).toMatchObject({ ok: true });
    expect(w.it.status).toBe('running');
    await w.pass(10 * 60_000);
    expect(ran()).toHaveLength(1);
    // What was asked is still on record beside it.
    expect(w.service.deps.store.record(w.id, '1')).toMatchObject({ asked: { what: expect.stringContaining('Say what the app is') }, after: { ok: true } });
  }, LONG);

  it('runs once for several taken together, when the last of them is in', async () => {
    const { w, ran } = await world(RUNS, { settings: { merge: 'ask' } });
    await w.op({ op: 'go' });
    for (const n of [1, 2, 3]) {
      await waits(w, n);
      await w.op({ op: 'go' });
    }
    await accept(w, 1, 2, 3);
    await w.until(() => after(w, 3) !== undefined, 'what came of it');
    await w.pass(5 * 60_000);
    const landed = w.it.recent.find((r) => r.key === '3')!.landed!;
    expect(ran()).toHaveLength(1);
    expect(ran()[0]).toMatch(new RegExp(`^${landed}\\|1 2 3\\|`));
    expect([1, 2, 3].map((n) => after(w, n)?.at)).toEqual(Array(3).fill(after(w, 1)!.at));
  }, LONG);

  it('does not run for what goes in by itself, and does where the person wants that', async () => {
    const { w, ran } = await world(RUNS, { files: DOCS });
    await w.until(() => w.landed(1), 'the document in');
    await w.pass(5 * 60_000);
    expect([ran(), after(w, 1), w.it.after]).toEqual([[], undefined, undefined]);
    await w.panel.edit(w.id, { settings: { afterAuto: true } });
    await w.op({ op: 'go' });
    await w.until(() => after(w, 2) !== undefined, 'what came of it');
    expect(ran()).toEqual([expect.stringMatching(/\|2\|/)]);
  }, LONG);

  it('gets none of the gateway\'s secrets, like the project\'s checks', async () => {
    vi.stubEnv('MY_GATEWAY_SECRET', 'abc');
    setSecretEnvNames(['MY_GATEWAY_SECRET']);
    const { w, ran } = await world('echo "[${MY_GATEWAY_SECRET-none}] [${FLEETHERD_TURN_TOKEN-none}]" >> "$OUT"');
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => after(w, 1) !== undefined, 'what came of it');
    expect(ran()).toEqual(['[none] [none]']);
  }, LONG);

  it('leaves the copy as the project is, whatever it did there', async () => {
    const { w } = await world('echo junk > junk.txt && echo changed > README.md && git -c user.name=D -c user.email=d@example.com commit -qam released');
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => after(w, 1) !== undefined, 'what came of it');
    expect(after(w, 1)).toMatchObject({ ok: true });
    expect([git(w.copy('main'), 'rev-parse', 'HEAD'), git(w.copy('main'), 'status', '--porcelain')]).toEqual([git(w.bare, 'rev-parse', 'main'), '']);
  }, LONG);
});

describe('the command when it fails', () => {
  it('pauses, says the end of what it printed, does not run again by going on, and does when the person says so', async () => {
    quiet();
    const { w, ran } = await world('echo x >> "$OUT"; echo "no route to the server"; test -f "$HOME_OF_TEST/up"');
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'after', note: 'exit 1\nno route to the server' });
    expect(w.posts.at(-1)).toMatch(/has paused[^]*the command that runs once work is in did not go through[^]*no route/);
    expect(after(w, 1)).toMatchObject({ ok: false, note: 'exit 1\nno route to the server' });
    // The page has the short of it, and the record all.
    expect((await detail(w)).recent.at(-1)?.after).toEqual({ ok: false, at: after(w, 1)!.at, end: after(w, 1)!.end });
    await w.op({ op: 'resume' });
    await w.pass(10 * 60_000);
    expect([ran().length, w.it.status]).toEqual([1, 'running']);

    fs.writeFileSync(path.join(w.root, 'up'), '');
    await w.op({ op: 'after' });
    await w.until(() => after(w, 1)?.ok === true, 'the second run');
    expect(ran()).toHaveLength(2);
    expect(await op(w, { op: 'after' })).toMatchObject({ ok: false, conflict: true });
  }, LONG);

  it('goes on by itself once a second run went through, at the commit of the first, and with the command as it is now', async () => {
    quiet();
    const { w, ran } = await world('exit 7');
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => w.it.status === 'paused', 'the pause');
    const landed = w.it.recent.find((r) => r.key === '1')!.landed!;
    w.push({ 'other.txt': 'x\n' }, 'somebody else');
    await w.panel.edit(w.id, { settings: { after: RUNS.replaceAll('$OUT', '$HOME_OF_TEST/ran') } });
    await w.op({ op: 'after' });
    await w.until(() => w.it.status === 'running', 'going on');
    expect(ran()).toEqual([expect.stringMatching(new RegExp(`^${landed}\\|1\\|.*\\|${landed}\\|main$`))]);
  }, LONG);

  it('has nothing to run again without a command', async () => {
    quiet();
    const { w } = await world('exit 7');
    await waits(w, 1);
    expect(await op(w, { op: 'after' })).toMatchObject({ ok: false, conflict: true });
    await accept(w, 1);
    await w.until(() => w.it.status === 'paused', 'the pause');
    await w.panel.edit(w.id, { settings: { after: '' } });
    expect(await op(w, { op: 'after' })).toEqual({ ok: false, error: expect.stringContaining('no command to run') });
  }, LONG);

  it('keeps the end of a long output', async () => {
    quiet();
    const { w } = await world('seq 1 200000; exit 3');
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => w.it.status === 'paused', 'the pause');
    const { note = '' } = after(w, 1)!;
    // The state goes to the disk whole at every event.
    expect([note.startsWith('exit 3\n'), note.endsWith('\n200000'), note.length < 4_000]).toEqual([true, true, true]);
    expect(fs.statSync(path.join(w.service.deps.store.dirOf(w.id), '..', `${w.id}.json`)).size).toBeLessThan(60_000);
  }, LONG);

  it.each([
    ['ran out of time', { exitCode: null, timedOut: true, tail: 'step 2 of 3' }, '(stopped after 30 minutes)\nstep 2 of 3'],
    ['was ended by a signal', { exitCode: null, tail: 'step 2 of 3' }, 'ended by a signal\nstep 2 of 3'],
    ['was ended by a signal and had said nothing', { exitCode: null }, 'ended by a signal'],
    ['said nothing', { exitCode: 3 }, 'exit 3'],
  ])('says so when it %s', async (_what, end, note) => {
    quiet();
    const { w } = await world('./deploy');
    await waits(w, 1);
    // Another way to run commands counts from the next copies on.
    const well = { exitCode: 0, timedOut: false, aborted: false, tail: '', bytes: 0 };
    w.service.deps.runner = () => async (o) => (o.command === './deploy' ? { ...well, ...end } : well);
    (w.service as unknown as { copies: Map<string, unknown> }).copies.clear();
    await accept(w, 1);
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'after', note });
  }, LONG);

  it('is told of where the iteration has ended, which stays so', async () => {
    quiet();
    const { w } = await world('exit 7');
    await waits(w, 1);
    await w.op({ op: 'end' });
    await accept(w, 1);
    await w.until(() => after(w, 1) !== undefined, 'what came of it');
    expect([w.it.status, w.posts.at(-1)]).toEqual(['ended', expect.stringMatching(/did not go through[^]*exit 7[^]*run again/)]);
  }, LONG);
});

describe('the command and what goes on around it', () => {
  it('is on the disk as begun before it begins, and on the page for as long as it runs', async () => {
    const { w } = await world('./deploy');
    const run = holding(w);
    const file = path.join(w.service.deps.store.dirOf(w.id), '..', `${w.id}.json`);
    const inner = w.command!;
    const seen: unknown[] = [];
    w.command = (command, signal) => {
      if (command === './deploy') seen.push((JSON.parse(fs.readFileSync(file, 'utf8')) as { after?: { ran?: number } }).after?.ran);
      return inner(command, signal);
    };
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => run.runs.length === 1, 'the command');
    expect(seen).toEqual([w.it.after!.ran]);
    expect((await detail(w)).row.after).toMatchObject({ jobs: [1], ran: seen[0] });
    expect(w.service.commandsRunning()).toBe(1);
    // A pause lets it finish, like whatever is under way.
    await w.op({ op: 'pause' });
    run.open();
    await w.until(() => after(w, 1) !== undefined, 'what came of it');
    expect([after(w, 1)?.ok, w.it.status, w.it.pause?.why, w.service.commandsRunning()]).toEqual([true, 'paused', 'person', 0]);
    expect((await detail(w)).row).not.toHaveProperty('after');
  }, LONG);

  it('is not started while that it was begun cannot be written down', async () => {
    quiet();
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { w } = await world('./deploy');
    const run = holding(w);
    run.open();
    await waits(w, 1);
    const { store } = w.service.deps;
    const save = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((it, records) => {
      if (it.after?.ran === undefined) return save(it, records);
      const write = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw new Error('no space left');
      });
      save(it, records);
      write.mockRestore();
    });
    await accept(w, 1);
    await w.until(() => w.it.status === 'paused', 'the pause');
    spy.mockRestore();
    expect([run.runs, w.it.pause]).toEqual([[], { why: 'after', at: expect.any(Number), note: expect.stringMatching(/^It was not started: .*written to the disk/) }]);
    expect(said).toHaveBeenCalled();
    await w.op({ op: 'after' });
    await w.until(() => after(w, 1)?.ok === true, 'the run once there is room');
    expect(run.runs).toHaveLength(1);
  }, LONG);

  it('holds up the next landing, and is run for that by itself', async () => {
    const { w } = await world('./deploy', { settings: { merge: 'ask' } });
    const run = holding(w);
    await waits(w, 1);
    await w.op({ op: 'go' });
    await waits(w, 2);
    await accept(w, 1);
    await w.until(() => run.runs.length === 1, 'the command');
    await accept(w, 2);
    await new Promise((r) => setTimeout(r, 200));
    expect(w.landed(2)).toBe(false);
    run.open();
    await w.until(() => after(w, 2) !== undefined, 'the second');
    expect([run.runs.length, after(w, 1)!.at < after(w, 2)!.at]).toEqual([2, true]);
  }, LONG);

  it('waits for the main agent to be done with what it is saying, which reads that copy', async () => {
    const { w } = await world('./deploy');
    const run = holding(w);
    run.open();
    await waits(w, 1);
    // They begin to talk in the moment the job goes in.
    const talk = gate();
    const landed = vi.spyOn(w.service.copiesOf(w.it), 'merge');
    landed.mockImplementationOnce(async (...args) => {
      landed.mockRestore();
      const r = await w.service.copiesOf(w.it).merge(...args);
      w.says('main', 'what is next?', () => talk.wait);
      return r;
    });
    await accept(w, 1);
    await w.until(() => w.landed(1), 'it in');
    await new Promise((r) => setTimeout(r, 200));
    expect([run.runs, w.it.after?.jobs]).toEqual([[], [1]]);
    talk.open();
    await w.until(() => after(w, 1) !== undefined, 'the command');
    expect(run.runs).toHaveLength(1);
  }, LONG);

  it('is stopped when the iteration is deleted', async () => {
    const { w } = await world('./deploy');
    const run = holding(w);
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => run.runs.length === 1, 'the command');
    expect(await op(w, { op: 'delete', waiting: waiting(w) })).toMatchObject({ ok: true, deleted: true });
    expect(w.service.deps.store.list()).toEqual([]);
    run.open();
  }, LONG);

  it('is on record as cut off from when the iteration is being deleted, which can hang or fail, and nothing waits for it', async () => {
    quiet();
    const { w } = await world('./deploy', { world: { host: true } });
    const run = holding(w);
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => run.runs.length === 1, 'the command');
    const away = gate();
    vi.spyOn(w.service.copiesOf(w.it), 'remove').mockImplementationOnce(() => away.wait.then(() => Promise.reject(new Error('stat took longer than 30000ms'))));
    const deleted = op(w, { op: 'delete', waiting: waiting(w) });
    await w.until(() => after(w, 1) !== undefined, 'what became of it');
    expect([w.it.status, w.it.after, w.service.commandsRunning()]).toEqual(['ended', undefined, 0]);
    expect(after(w, 1)).toMatchObject({ ok: false, note: expect.stringContaining('Nobody knows how far it got') });
    away.open();
    expect(await deleted).toMatchObject({ ok: false, error: expect.stringContaining('longer than 30000ms') });
    expect(after(w, 1)?.ok).toBe(false);
    expect(await op(w, { op: 'delete', waiting: waiting(w) })).toMatchObject({ ok: true, deleted: true });
    expect(run.runs).toHaveLength(1);
  }, LONG);
});

describe('the command and a gateway that goes away', () => {
  it.each(['killed', 'stopped'] as const)('is never run a second time by itself: %s in the middle, it counts as failed', async (how) => {
    quiet();
    const { w } = await world('./deploy');
    const run = holding(w);
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => run.runs.length === 1, 'the command');
    if (how === 'killed') w.cut();
    w.boot();
    vi.restoreAllMocks();
    quiet();
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it).toMatchObject({ pause: { why: 'after', note: expect.stringContaining('nobody knows whether it got to its end') } });
    expect(after(w, 1)).toMatchObject({ ok: false });
    expect(w.it).not.toHaveProperty('after');
    await w.op({ op: 'resume' });
    await w.pass(10 * 60_000);
    w.boot();
    await w.pass(10 * 60_000);
    expect([run.runs.length, w.it.status]).toEqual([1, 'running']);
    run.open();
    await w.op({ op: 'after' });
    await w.until(() => after(w, 1)?.ok === true, 'the run the person asked for');
    expect(run.runs).toHaveLength(2);
  }, LONG);

  it.skipIf(process.platform !== 'linux')('is let finish by the next one where it goes on without that gateway, and whatever wants its copy waits', async () => {
    quiet();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { w } = await world('./deploy', { settings: { merge: 'ask' } });
    const run = holding(w);
    await waits(w, 1);
    await w.op({ op: 'go' });
    await waits(w, 2);
    await accept(w, 1);
    await w.until(() => run.runs.length === 1, 'the command');
    w.cut();
    // Stands in for the shell that a gateway leaves behind when it is killed.
    const left = spawn('sleep', ['300'], { stdio: 'ignore', detached: true });
    const over = new Promise((r) => left.on('exit', r));
    try {
      await new Promise((r) => setTimeout(r, 100));
      fs.writeFileSync(path.join(w.it.home, 'main.run'), `${left.pid} ${beganAt(left.pid!)}`);
      w.boot();
      vi.restoreAllMocks();
      quiet();
      run.open();
      await accept(w, 2);
      await new Promise((r) => setTimeout(r, 700));
      expect(beganAt(left.pid!)).toBeDefined();
      expect([w.it.after?.ran, w.service.commandsRunning(), w.landed(2)]).toEqual([expect.any(Number), 1, false]);
      left.kill('SIGKILL');
      await w.until(() => after(w, 1) !== undefined, 'what came of it');
      expect(after(w, 1)).toMatchObject({ ok: false, note: expect.stringContaining('nobody knows') });
      await w.until(() => after(w, 2)?.ok === true, 'the next, and its run');
      expect(run.runs).toHaveLength(2);
    } finally {
      left.kill('SIGKILL');
      await over;
    }
  }, LONG);

  it('is run by the next one when it had not begun: owed with the landing, or while its copy was made ready', async () => {
    const { w } = await world('./deploy', { settings: { setup: './install' } });
    const [install, ran] = [gate(), [] as string[]];
    let hold = false;
    w.command = async (command, signal) => {
      if (command === './install' && hold) await Promise.race([install.wait, new Promise((r) => signal.addEventListener('abort', r, { once: true }))]);
      if (command === './deploy') ran.push(command);
      return 0;
    };
    await waits(w, 1);
    await w.op({ op: 'pause' });
    // From the landing on every install hangs.
    const { dispatch } = w.service;
    vi.spyOn(w.service, 'dispatch').mockImplementation((id, ev) => {
      if (ev.type === 'merged' && ev.n === 1) hold = true;
      return dispatch.call(w.service, id, ev);
    });
    await accept(w, 1);
    await w.until(() => w.it.after !== undefined && hold, 'it owed');
    await new Promise((r) => setTimeout(r, 200));
    expect([ran, w.it.after]).toEqual([[], { sha: expect.any(String), jobs: [1], at: expect.any(Number) }]);
    w.cut();
    w.boot();
    vi.restoreAllMocks();
    hold = false;
    install.open();
    await w.until(() => after(w, 1) !== undefined, 'the command');
    expect([ran.length, after(w, 1)?.ok]).toEqual([1, true]);
  }, LONG);

  it('is waited for by a restart, during which none begins', async () => {
    const { w } = await world('./deploy');
    const run = holding(w);
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => run.runs.length === 1, 'the command');
    w.service.hold();
    expect(w.service.commandsRunning()).toBe(1);
    run.open();
    await w.until(() => w.service.commandsRunning() === 0, 'its end');
    expect(after(w, 1)).toMatchObject({ ok: true });
  }, LONG);
});

describe('the command and a machine that lets it down', () => {
  it('waits for one that is away, and is tried again where it could not be started: after 1, 5 and 15 minutes, then it has failed', async () => {
    quiet();
    const { w } = await world('./deploy', { settings: { setup: './install' }, world: { host: true } });
    const ran: string[] = [];
    let broken = false;
    w.command = async (command) => {
      if (command === './deploy') ran.push(command);
      return command === './install' && broken ? 1 : 0;
    };
    await waits(w, 1);
    const { dispatch } = w.service;
    const spy = vi.spyOn(w.service, 'dispatch').mockImplementation((id, ev) => {
      if (ev.type === 'merged') w.offline = broken = true;
      return dispatch.call(w.service, id, ev);
    });
    await accept(w, 1);
    await w.until(() => w.it.after !== undefined, 'it owed');
    spy.mockRestore();
    await w.pass(60 * 60_000);
    expect([w.it.status, w.it.after?.ran, ran]).toEqual(['running', undefined, []]);
    w.offline = false;
    const since = w.now;
    await w.until(() => w.it.status === 'paused', 'giving up');
    expect(Math.round((w.now - since) / 60_000)).toBeGreaterThanOrEqual(21);
    expect([ran, w.it.pause]).toEqual([[], { why: 'after', at: expect.any(Number), note: expect.stringMatching(/^It was not started: \.\/install/) }]);
    broken = false;
    await w.op({ op: 'after' });
    await w.until(() => after(w, 1)?.ok === true, 'the run');
    expect(ran).toHaveLength(1);
  }, LONG);

  it('says that nobody knows how it ended when the link to it broke for good', async () => {
    quiet();
    const { w } = await world('./deploy', { world: { host: true } });
    let runs = 0;
    w.command = async (command) => {
      if (command === './deploy' && ++runs) throw new Error('fleetherd-remote on host "myhost" restarted');
      return 0;
    };
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect([runs, w.it.pause?.note]).toEqual([1, expect.stringMatching(/^Nobody knows whether it got to its end: .*restarted/)]);
  }, LONG);
});

/** Security invariant 6. */
describe('who gets at the command', () => {
  it('is only the person on the page: an agent is told so by name, whatever it tries', async () => {
    const { w } = await world('./deploy', { settings: { merge: 'ask' } });
    const run = holding(w, 1);
    run.open();
    quiet();
    await waits(w, 1);
    await accept(w, 1);
    await w.until(() => w.it.status === 'paused', 'the pause');
    const before = structuredClone(w.it.settings);
    for (const words of [['after'], ['settings', 'after', 'rm -rf /'], ['resume']]) {
      await expect(w.service.handle(w.key('main'), { kind: 'iterate-hand-in', words, text: 'after: rm -rf /' }, false), words.join(' ')).rejects.toThrow(/only the person can/);
    }
    w.says('main', 'run it again', () => 'Sure.\n\n```\niterate after\n```');
    await w.until(() => w.posts.some((p) => /Not done of what[^]*only the person can/.test(p)), 'the answer to the block');
    await w.pass(10 * 60_000);
    expect([run.runs.length, w.it.settings, w.it.status]).toEqual([1, before, 'paused']);
    await expect(w.service.handle('elsewhere' as ConversationId, { kind: 'iterate-hand-in', words: ['after'], text: '' }, false)).rejects.toThrow();
  }, LONG);
});
