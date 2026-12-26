import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IterateItem } from '../core/iterate.js';
import type { MergeResult } from '../core/iterate-reduce.js';
import { remoteBinary } from '../remote/binaries.js';
import { RemoteHost } from '../remote/host.js';
import { hasGo, localHosts, type LocalHosts } from '../remote/local-host.test-helpers.js';
import { commandRunner, IterateCopies } from './iterate-git.js';
import { IteratePlace } from './iterate-place.js';
import { agentLeaves, alive, endNoted } from './iterate-strays.test-helpers.js';
import { remoteWorkspace, WorkspaceConflictError } from './workspace.js';

/**
 * An iteration's copies on another machine, through the real fleetherd-remote: the project, its
 * agents and its checks are there, and only the gateway is here. What is the same on both machines
 * is in iterate-git.test.ts and iterate-strays.test.ts.
 */
describe.skipIf(!hasGo)('an iteration on a host', () => {
  let local: LocalHosts;
  const hosts: RemoteHost[] = [];

  beforeAll(() => {
    local = localHosts();
  }, 120_000);
  afterEach(() => {
    for (const h of hosts.splice(0)) h.close();
    local.killTransports();
  });
  afterAll(() => local?.cleanUp());

  /** The gateway's end of the link; another `epoch` is another gateway process. */
  function connect(home: string, epoch = 'E1'): RemoteHost {
    const host = new RemoteHost({ id: 'myhost', ns: 'gw1', epoch, transport: local.transport(home), binary: (arch) => remoteBinary(arch, local.binDir) });
    hosts.push(host);
    return host;
  }

  const git = (dir: string, ...args: string[]): string =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=Me', '-c', 'user.email=me@example.com', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

  function commit(dir: string, file: string, text: string): string {
    fs.writeFileSync(path.join(dir, file), text);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', `change ${file}`);
    return git(dir, 'rev-parse', 'HEAD');
  }

  function project(): { home: string; dir: string; bare: string; jobs: Array<{ n: number; commit?: string }>; copies: (host: RemoteHost) => IterateCopies } {
    const jobs: Array<{ n: number; commit?: string }> = [];
    const home = local.newHome();
    const [dir, bare] = [path.join(home, 'app'), path.join(home, 'remote.git')];
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    commit(dir, 'README.md', 'app\n');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    git(dir, 'remote', 'add', 'origin', bare);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    return {
      home,
      dir,
      bare,
      jobs,
      copies: (host) =>
        new IterateCopies({
          id: 'abc123',
          ws: remoteWorkspace(host, dir),
          project: { host: 'myhost', dir, branch: 'main', remote: 'origin' },
          home: path.join(home, '.fleetherd/iterate/abc123'),
          run: commandRunner(host, path.join(home, 'logs')),
          locale: () => 'en',
          jobs: () => jobs,
        }),
    };
  }

  const never = new AbortController().signal;
  const merge = (c: IterateCopies, item: IterateItem, checks: string[]): Promise<MergeResult> =>
    c.merge(item, { lands: () => true, checks, onHand: true, wanted: () => true, sync: async () => (await c.sync(item.base, [item.commit!])).sha, signal: never });

  /** A job committed and at its check. */
  async function job(c: IterateCopies): Promise<IterateItem> {
    const { sha } = await c.sync(undefined, []);
    const item: IterateItem = { n: 1, title: 'b', what: '', evidence: '', done: '', verify: '', startedAt: 0, checks: 1, sentBack: 0, conflicts: 0, rechecks: 0, base: sha };
    await c.prepare(item, sha, undefined, never);
    item.commit = commit(c.dir('work'), 'b.txt', 'two\n');
    expect((await c.work(item)).files).toEqual(['b.txt']);
    await c.check(item, sha, undefined, never);
    return item;
  }

  it('merges and pushes from there, and leaves the person\'s checkout as it was', async () => {
    const p = project();
    const c = p.copies(connect(p.home));
    fs.writeFileSync(path.join(p.dir, 'README.md'), 'being edited\n');
    const branch = git(p.dir, 'for-each-ref', 'refs/heads');
    const out = await merge(c, await job(c), ['test -f b.txt']);
    expect(out).toMatchObject({ kind: 'landed' });
    expect(git(p.bare, 'rev-parse', 'main')).toBe((out as { sha: string }).sha);
    expect(git(p.dir, 'for-each-ref', 'refs/heads')).toBe(branch);
    expect(git(p.dir, 'status', '--porcelain')).toBe('M README.md');
    await c.remove();
    expect(fs.existsSync(path.join(p.home, '.fleetherd/iterate/abc123'))).toBe(false);
  }, 60_000);

  it('has its jobs done in place there: pages beside the directory, evidence, and nothing of it left but what was made', async () => {
    const home = local.newHome();
    const dir = path.join(home, 'book');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '1.txt'), 'once\n');
    const own = path.join(home, '.fleetherd/iterate/abc123');
    const place = new IteratePlace({ ws: remoteWorkspace(connect(home), dir), project: { host: 'myhost', dir }, home: own });
    expect([place.dir(), await place.statusPage()]).toEqual([dir, { text: '', version: { missing: true } }]);
    await place.showMain();
    await place.writePage('direction.md', 'Write it.\n');
    await place.writeStatusPage('first\n', { missing: true });
    const { text, version } = await place.statusPage();
    expect([text, fs.statSync(own).mode & 0o777]).toEqual(['first\n', 0o700]);
    fs.writeFileSync(path.join(own, 'status.md'), 'the agent wrote this meanwhile\n');
    await expect(place.writeStatusPage('second\n', version as never)).rejects.toThrow(WorkspaceConflictError);
    const item = { n: 1, checks: 1, base: '', handed: { n: 2, text: 'x' } } as IterateItem;
    await place.check(item);
    expect([fs.readdirSync(path.join(own, 'evidence')), (await place.work(item)).head]).toEqual([['1-1'], 'hand-in 2']);
    expect(await place.remove()).toBeUndefined();
    expect([fs.existsSync(own), fs.readdirSync(dir)]).toEqual([false, ['1.txt']]);
    fs.rmSync(dir, { recursive: true });
    await expect(place.workRules()).rejects.toThrow('is gone');
  }, 60_000);

  it('still has what waits for the person when all of its directory there is gone', async () => {
    const p = project();
    const c = p.copies(connect(p.home));
    const item = await job(c);
    p.jobs.push({ n: 1, commit: item.commit });
    const o = { checks: ['test -f b.txt'], onHand: true, wanted: () => true, sync: async () => (await c.sync(item.base, [item.commit!])).sha, signal: never };
    expect(await c.merge(item, { ...o, lands: () => false })).toEqual({ kind: 'ready' });
    expect(git(p.dir, 'rev-parse', 'refs/iterate/abc123/job/1')).toBe(item.commit);
    fs.rmSync(path.join(p.home, '.fleetherd/iterate/abc123'), { recursive: true });
    expect(await c.merge(item, { ...o, onHand: false, lands: () => true })).toMatchObject({ kind: 'landed' });
    p.jobs.length = 0;
    await c.keepResults();
    expect(git(p.dir, 'for-each-ref', 'refs/iterate/abc123/job')).toBe('');
  }, 60_000);

  it('runs the person\'s command there once work is in, at that commit, and says how it ended', async () => {
    const p = project();
    const c = p.copies(connect(p.home));
    const { sha } = (await merge(c, await job(c), [])) as { sha: string };
    const out = path.join(p.home, 'ran');
    let begun = 0;
    const run = (command: string) => c.after(sha, { begins: () => (begun++, command), env: { ITERATE_COMMIT: sha, ITERATE_JOBS: '1 2' }, main: sha, signal: never });
    expect(await run(`echo "$ITERATE_COMMIT|$ITERATE_JOBS|$PWD|$(git rev-parse HEAD)" >> ${out}`)).toMatchObject({ ok: true, output: '' });
    expect(fs.readFileSync(out, 'utf8')).toBe(`${sha}|1 2|${c.dir('merge')}|${sha}\n`);
    expect(await run('echo x > junk; seq 1 100000; exit 3')).toMatchObject({ ok: false, output: expect.stringMatching(/^exit 3\n[^]*\n100000$/) });
    expect(fs.existsSync(path.join(c.dir('merge'), 'junk'))).toBe(false);
    expect(begun).toBe(2);
    await expect(c.after(sha, { begins: () => (begun++, ''), env: {}, main: sha, setup: 'exit 4', signal: never })).rejects.toThrow(/exit 4/);
    expect(begun, 'it was never begun').toBe(2);
  }, 60_000);

  it('writes the status page there over the version it read, and over no other', async () => {
    const p = project();
    const c = p.copies(connect(p.home));
    const none = await c.statusPage();
    expect(none).toEqual({ text: '', version: { missing: true } });
    await c.writeStatusPage('# 现状\n', none.version);
    const first = await c.statusPage();
    expect(first.text).toBe('# 现状\n');
    // As long as the one before it, and as old as far as anybody can tell.
    const file = c.file('status.md');
    const { mtime } = fs.statSync(file);
    fs.writeFileSync(file, '# 改过\n');
    fs.utimesSync(file, mtime, mtime);
    await expect(c.writeStatusPage('mine\n', first.version)).rejects.toBeInstanceOf(WorkspaceConflictError);
    await expect(c.writeStatusPage('mine\n', none.version)).rejects.toBeInstanceOf(WorkspaceConflictError);
    expect((await c.statusPage()).text).toBe('# 改过\n');
    await c.writeStatusPage('mine\n', (await c.statusPage()).version);
    expect(fs.readFileSync(file, 'utf8')).toBe('mine\n');
    fs.writeFileSync(file, 'x'.repeat(70 * 1024));
    expect(await c.statusPage()).toMatchObject({ cut: true, text: 'x'.repeat(64 * 1024) });
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('says what an agent there left running, nothing while one is at work, and ends none of it', async () => {
    const p = project();
    const host = connect(p.home);
    const c = p.copies(host);
    await job(c);
    const agent = await agentLeaves(p.home, c.dir('check'), { host, welcome: await host.ready() });
    const said = vi.spyOn(console, 'log').mockImplementation(() => {});
    const told = (): number => said.mock.calls.flat().filter((l) => String(l).includes(`sleep (${agent.server}) was left running`)).length;
    try {
      await c.tellStrays('check');
      expect(told()).toBe(0);
      const over = new Promise((r) => agent.child.on('exit', r));
      agent.child.kill('SIGTERM');
      await over;
      await c.tellStrays('check');
      expect(told()).toBe(1);
      expect(alive(agent.server)).toBe(true);
    } finally {
      said.mockRestore();
      endNoted([agent.server]);
    }
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('starts over after a gateway that went away in the middle of a check, which is not left running', async () => {
    const p = project();
    const first = connect(p.home);
    const c = p.copies(first);
    const item = await job(c);
    const pid = path.join(p.home, 'pid');
    const slow = `[ -f ${p.home}/again ] || { echo $$ > ${pid}; while :; do echo x >> stray.txt; sleep 0.1; done; }`;
    const cut = merge(c, item, [slow]).catch((e: Error) => e);
    await expect.poll(() => fs.existsSync(pid) && fs.readFileSync(pid, 'utf8').endsWith('\n'), { timeout: 20_000 }).toBe(true);
    const running = Number(fs.readFileSync(pid, 'utf8'));
    // Killed: no goodbye, only a connection that is gone. The helper ends the command when the next one connects.
    first.close();
    local.killTransports();
    void cut;
    expect(git(p.bare, 'log', '--format=%s', 'main')).toBe('change README.md');
    fs.writeFileSync(path.join(p.home, 'again'), '');
    const next = p.copies(connect(p.home, 'E2'));
    expect(await merge(next, item, [slow, 'test ! -f stray.txt'])).toMatchObject({ kind: 'landed' });
    expect(alive(running)).toBe(false);
  }, 60_000);
});
