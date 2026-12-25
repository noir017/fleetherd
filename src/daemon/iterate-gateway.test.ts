import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CalledOff, oneGateway } from './iterate-gateway.js';
import { commit, git, never, rig, useRigs } from './iterate-git.test-helpers.js';
import { TAKE } from './iterate-tree.js';
import { localWorkspace, type Workspace } from './workspace.js';

useRigs('fleetherd-iterate-gateway-');

const until = async (done: () => boolean): Promise<void> => {
  while (!done()) await new Promise((r) => setTimeout(r, 5));
};

describe('one gateway process at a time in the copies', () => {
  it('begins nothing more once it was told to stop, and what goes on is on record until it is over', async () => {
    const r = rig();
    const stop = new AbortController();
    const running = path.join(r.root, 'running');
    const ws = oneGateway(localWorkspace(r.root), { stopping: stop.signal, running });
    const [go, ran] = [path.join(r.root, 'go'), path.join(r.root, 'ran')];
    const first = ws.run(['sh', '-c', 'while [ ! -e go ]; do sleep 0.02; done; echo it']);
    await until(() => fs.existsSync(running) && fs.readdirSync(running).length === 1);
    stop.abort();
    await expect(ws.run(['touch', ran])).rejects.toBeInstanceOf(CalledOff);
    expect(fs.readdirSync(running)).toHaveLength(1);
    fs.writeFileSync(go, '');
    expect((await first).output.toString()).toBe('it\n');
    expect(fs.readdirSync(running)).toEqual([]);
    expect(fs.existsSync(ran)).toBe(false);
  });

  it('is called off by that, and does not go down as a result that could not be kept', async () => {
    const r = rig();
    const job = await r.job(1, { 'src/b.ts': 'two\n' });
    git(r.dir, 'update-ref', '-d', 'refs/iterate/abc123/job/1');
    const stop = new AbortController();
    const local = localWorkspace(r.dir);
    const last: Workspace = { ...local, run: async (argv, o) => local.run(argv, o).finally(() => argv.includes('for-each-ref') && stop.abort()) };
    const c = r.another(oneGateway(last, { stopping: stop.signal, running: path.join(r.root, 'running') }));
    await expect(c.keepResults()).rejects.toBeInstanceOf(CalledOff);
    expect(await r.another().keepResults()).toEqual(new Map());
    expect(git(r.dir, 'rev-parse', 'refs/iterate/abc123/job/1')).toBe(job.commit);
  });

  // Without /proc nothing tells a process from a later one of its number.
  it.runIf(process.platform === 'linux')('waits for a command that outlived the process before it', async () => {
    const r = rig();
    const job = { n: 1, title: 'a', what: '', evidence: '', done: '', verify: '', startedAt: 0, checks: 1, sentBack: 0, conflicts: 0, rechecks: 0 };
    await r.prepare(job);
    const running = path.join(r.root, 'running');
    const go = path.join(r.root, 'go');
    // A copy with many files in it takes long to clear.
    let clearing = false;
    const local = localWorkspace(r.dir);
    const slow: Workspace = {
      ...local,
      run: (argv, o) => {
        if (!argv.includes(TAKE)) return local.run(argv, o);
        const run = local.run(['sh', '-c', `while [ ! -e '${go}' ]; do sleep 0.02; done; exec "$@"`, 'sh', ...argv], o);
        clearing = true;
        return run;
      },
    };
    const stop = new AbortController();
    const first = r.another(oneGateway(slow, { stopping: stop.signal, running })).prepare(job, r.main!, undefined, never).catch((e: unknown) => e);
    await until(() => clearing);
    // Its process is gone, and the next one has another: only the command is still there.
    stop.abort();
    let ready = false;
    const next = r.another(oneGateway(local, { stopping: never, running })).prepare(job, r.main!, undefined, never).then(() => (ready = true));
    await new Promise((done) => setTimeout(done, 1_000));
    const early = ready ? commit(r.c.dir('work'), { 'src/b.ts': 'two\n' }, 'job 1') : undefined;
    fs.writeFileSync(go, '');
    expect(await first).toBeInstanceOf(CalledOff);
    await next;
    expect(git(r.c.dir('work'), 'rev-parse', 'HEAD')).toBe(early ?? r.main);
    expect(early).toBeUndefined();
    expect(git(r.c.dir('work'), 'status', '--porcelain', '--branch')).toBe('## iterate-1');
    expect(fs.readdirSync(running)).toEqual([]);
  });
});
