import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { IterateItem, MergeResult } from '../core/iterate.js';
import { remoteBinary } from '../remote/binaries.js';
import { RemoteHost } from '../remote/host.js';
import { hasGo, localHosts, type LocalHosts } from '../remote/local-host.test-helpers.js';
import { commandRunner, IterateCopies } from './iterate-git.js';
import { remoteWorkspace } from './workspace.js';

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

  function project(): { home: string; dir: string; bare: string; copies: (host: RemoteHost) => IterateCopies } {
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
      copies: (host) =>
        new IterateCopies({
          id: 'abc123',
          ws: remoteWorkspace(host, dir),
          project: { host: 'myhost', dir, branch: 'main', remote: 'origin' },
          home: path.join(home, '.fleetherd/iterate/abc123'),
          run: commandRunner(host, path.join(home, 'logs')),
          locale: () => 'en',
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

  const alive = (pid: number): boolean => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
    } catch {
      return false;
    }
  };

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

  it.skipIf(process.platform !== 'linux')('ends what an agent there left running, and nothing while one is at work', async () => {
    const p = project();
    const host = connect(p.home);
    const c = p.copies(host);
    await job(c);
    const agent = host.spawn('sh', ['-c', 'sleep 300 >/dev/null 2>&1 & echo $!; cat'], { cwd: c.dir('check') });
    const server = await new Promise<number>((r) => agent.stdout.once('data', (d: Buffer) => r(Number(d.toString()))));
    await c.endStrays('check');
    expect(alive(server)).toBe(true);
    const over = new Promise((r) => agent.on('exit', r));
    agent.kill('SIGTERM');
    // Not waited for: the gateway has only asked for its end by then.
    await c.endStrays('check');
    await over;
    expect(alive(server)).toBe(false);
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('starts over after a gateway that went away in the middle of a check, which is not left running', async () => {
    const p = project();
    const first = connect(p.home);
    const c = p.copies(first);
    const item = await job(c);
    const pid = path.join(p.home, 'pid');
    const slow = `[ -f ${p.home}/again ] || { (trap '' TERM HUP; echo $BASHPID > ${pid}; while :; do echo x >> stray.txt; sleep 0.1; done) & wait; }`;
    const cut = merge(c, item, [slow]).catch((e: Error) => e);
    await expect.poll(() => fs.existsSync(pid) && fs.readFileSync(pid, 'utf8').endsWith('\n'), { timeout: 20_000 }).toBe(true);
    const running = Number(fs.readFileSync(pid, 'utf8'));
    // Killed: no goodbye, only a connection that is gone.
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
