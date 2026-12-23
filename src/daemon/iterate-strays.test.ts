import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { agentMark, endRuns, endStrays, findStrays, MAX_ENDED } from './iterate-strays.js';
import { agentLeaves, alive, killAllWith, pidsIn, program } from './iterate-strays.test-helpers.js';
import { localWorkspace, type Workspace } from './workspace.js';

/**
 * Which processes are taken for an agent's leftovers. The ones that must survive matter more than the ones
 * that go, on the machine the tests run on above all: nothing is ended before it was looked at what would be.
 */

const tmp = useTempDirs('fleetherd-iterate-strays-');

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  for (const root of roots.splice(0)) killAllWith(root);
});

let seq = 0;
/** Run `script`, which writes the pids it wants watched to $PIDS; its own shell stays unless `orphan`. */
async function run(root: string, cwd: string, script: string, o: { orphan?: boolean; env?: Record<string, string> } = {}): Promise<number[]> {
  const pids = path.join(root, `pids-${++seq}`);
  const c = spawn('sh', ['-c', `${script}\n${o.orphan ? '' : 'wait'}`], { cwd, env: { ...process.env, ...o.env, PIDS: pids }, stdio: 'ignore', detached: true });
  children.push(c);
  if (o.orphan) await new Promise((r) => c.on('exit', r));
  return pidsIn(pids);
}

const LEFT = 'sleep 300 & echo $! >> "$PIDS"; echo . >> "$PIDS"';

describe.skipIf(process.platform !== 'linux')('what an agent left running', () => {
  type Rig = { root: string; check: string; evidence: string; mark: Record<string, string>; of: { copy: string; dirs: string[]; names: string[] }; end: () => Promise<string[]>; /** What the last `end` left, by number: why. */ left: Map<number, string> };
  function rig(): Rig {
    // As an iteration has them, which is what an agent's mark is told by.
    const root = path.join(tmp(), '.fleetherd', 'iterate', 'abc123');
    roots.push(root);
    const [check, evidence] = [path.join(root, 'check'), path.join(root, 'evidence')];
    fs.mkdirSync(path.join(evidence, 'tmp'), { recursive: true });
    fs.mkdirSync(path.join(check, 'src'), { recursive: true });
    const of = { copy: check, dirs: [check, evidence], names: ['it-abc123-'] };
    const end = async (): Promise<string[]> => {
      const strangers = (await findStrays(localWorkspace(root), of)).filter((p) => !environ(p.pid).includes(root));
      if (strangers.length) throw new Error(`these are not the test's: ${JSON.stringify(strangers)}`);
      const { ended, left } = await endStrays(localWorkspace(root), of);
      r.left = new Map(left.map(({ proc, why }) => [proc.pid, why]));
      return ended;
    };
    const r: Rig = { root, check, evidence, mark: agentMark(check), of, end, left: new Map() };
    return r;
  }
  /** Of one that is alive and cannot be read, nothing: it is somebody else's. */
  function environ(pid: number): string {
    try {
      return fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    } catch {
      return alive(pid) ? '' : roots.join('\n');
    }
  }

  it('is ended by where it works, what it was called with or its HOME, with everything under it, politely first', async () => {
    const r = rig();
    const inCopy = await run(r.root, path.join(r.check, 'src'), LEFT, { orphan: true, env: r.mark });
    const named = await run(r.root, '/', `sh -c 'sleep 300; :' "${r.check}/server.js" & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true, env: r.mark });
    // A test gateway is started with an environment of its own: a HOME there is enough, for its children too.
    const home = await run(r.root, '/', `sh -c 'echo $$ >> "$PIDS"; sleep 300 & echo $! >> "$PIDS"; echo . >> "$PIDS"; wait' &`, {
      orphan: true,
      env: { HOME: path.join(r.evidence, 'tmp', 'home') },
    });
    const deaf = await run(r.root, r.check, `(trap '' TERM; while :; do sleep 0.2; done) & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true, env: r.mark });
    expect(home).toHaveLength(2);
    const said = await r.end();
    expect([...inCopy, ...named, ...home, ...deaf].filter(alive)).toEqual([]);
    expect(said).toEqual(expect.arrayContaining([`sleep (${inCopy[0]})`]));
    expect(await r.end()).toEqual([]);
  }, 30_000);

  it('is nothing that cannot be told by itself, under one that is even: neither the mark nor a HOME there', async () => {
    const r = rig();
    const pids = await run(r.root, r.check, `sh -c 'echo $$ >> "$PIDS"; env -u ITERATION_COPY sleep 300 & echo $! >> "$PIDS"; echo . >> "$PIDS"; wait' &`, { orphan: true, env: r.mark });
    // Next to the mark, but not it.
    const near: number[] = [];
    const others: Record<string, string>[] = [{ ITERATION_COPY: `${r.check}2` }, { ITERATION_COPY: `${r.check}/src` }, { MY_ITERATION_COPY: r.check }, { NOTE: `a\nITERATION_COPY=${r.check}` }, { ITERATION_COPY: `${r.check}\n` }, { MY_HOME: r.check }, { HOME: `${r.check}2` }];
    for (const env of others) near.push(...(await run(r.root, r.check, LEFT, { orphan: true, env })));
    await r.end();
    expect(pids.map(alive)).toEqual([false, true]);
    expect(near.every(alive)).toBe(true);
  }, 30_000);

  it('is not an agent at work there, nor what it runs, nor anything of anybody else\'s', async () => {
    const r = rig();
    // An agent and its server: under a live parent, as a session's are under the gateway or the helper.
    const session = await run(r.root, r.check, LEFT, { env: r.mark });
    // The person's: put in the background from a terminal of theirs, which is still open.
    const inTerminal = `cd ${r.check}; (sleep 300 & echo $! >> "$PIDS"); echo . >> "$PIDS"; sleep 300`;
    const terminal = await run(r.root, r.root, `ITERATION_COPY=${r.check} script -qfc '${inTerminal}' /dev/null </dev/null >/dev/null 2>&1 &`);
    const elsewhere = await run(r.root, r.root, LEFT, { orphan: true, env: r.mark });
    const sibling = path.join(r.root, 'checkers');
    fs.mkdirSync(sibling);
    const near = await run(r.root, sibling, LEFT, { orphan: true, env: r.mark });
    // Started from the copy, as anything an agent starts is, and serving others since.
    const wandered = await run(r.root, r.check, `cd / && ${LEFT}`, { orphan: true, env: r.mark });
    // In the copy, and no agent's of this iteration that anybody could tell: the person's own, or the worker's.
    const unmarked = await run(r.root, r.check, LEFT, { orphan: true });
    const others = await run(r.root, r.check, LEFT, { orphan: true, env: agentMark(path.join(r.root, 'work')) });
    expect(await r.end()).toEqual([]);
    expect([...session, ...terminal, ...elsewhere, ...near, ...wandered, ...unmarked, ...others].every(alive)).toBe(true);
    // Told of are those with this agent's mark, by the topmost of each.
    const told = (pids: number[]): (string | undefined)[] => pids.map((p) => r.left.get(p));
    expect(told([children[0]!.pid!])).toEqual(['what started it is still running']);
    for (const pid of [...elsewhere, ...near, ...wandered]) expect(r.left.get(pid)).toMatch(/^it works in \/.*, and nothing on its command line is of the copy$/);
    expect(told([...session, ...unmarked, ...others])).toEqual([undefined, undefined, undefined]);
  }, 30_000);

  /** Whatever an agent is the first to need comes up in its directory, with its mark, and serves everybody from then on. */
  it.each([
    ['a terminal multiplexer', 'tmux', 'new -d', '', 'this name'],
    ['a shared ssh connection', 'ssh', '-fN myhost', '', 'this name'],
    ['the proxy under one', 'tsh', 'proxy ssh me@myhost', '', 'this name'],
    ['a tunnel', 'gost', '-L socks5://127.0.0.1:1081', 'setsid', 'this name'],
    ['a tunnel with its configuration in the copy', 'gost', '-C COPY/gost.yml', '', 'this name'],
    ['the other end of it', 'chisel', 'client http://myhost:1 R:1080', '', 'this name'],
    ['one that says it is a daemon', 'some-tool', '--daemon', '', 'calls itself'],
    ['one that detached itself, by no name we know', 'some-tool', 'serve', 'setsid', 'detached itself'],
    ['a script of the project\'s that was detached', 'npm', 'run dev', 'setsid', 'detached itself'],
    ['one of a name others have too', 'npm', 'run proxy', '', 'calls itself'],
  ])('leaves %s alone and says so, though an agent was the first to start it', async (_what, name, args, by, why) => {
    const r = rig();
    const pids = await run(r.root, r.check, `${by} ${program(r.root, name)} ${args.replace('COPY', r.check)} & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true, env: r.mark });
    // One it does take, so that nothing is spared for having looked too early.
    const other = await run(r.root, r.check, `${program(r.root, 'dev-server')} serve & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true, env: r.mark });
    await expect.poll(() => fs.readFileSync(`/proc/${pids[0]}/cmdline`, 'utf8')).toContain(name);
    await r.end();
    expect([...pids, ...other].map(alive)).toEqual([true, false]);
    // By the one that was started, not by what runs under it.
    expect([...r.left]).toEqual([[pids[0], expect.stringContaining(why)]]);
  }, 30_000);

  it.skipIf(!fs.existsSync('/usr/sbin/sshd'))('is told of when it wrote over its own mark, as sshd does, and is not ended', async () => {
    const r = rig();
    const [key, config, pidFile] = ['key', 'sshd_config', 'sshd.pid'].map((f) => path.join(r.evidence, f)) as [string, string, string];
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address() as net.AddressInfo;
        s.close(() => resolve(port));
      });
    });
    fs.writeFileSync(config, `HostKey ${key}\nPidFile ${pidFile}\nListenAddress 127.0.0.1:${port}\nUsePAM no\nStrictModes no\n`);
    execFileSync('/usr/sbin/sshd', ['-f', config], { cwd: r.check, env: { ...process.env, ...r.mark } });
    await expect.poll(() => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : '')).toMatch(/\d\n$/);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    try {
      expect(await r.end()).toEqual([]);
      expect(alive(pid)).toBe(true);
      expect([...r.left]).toEqual([[pid, 'nothing shows that an agent of this copy started it']]);
    } finally {
      process.kill(pid, 'SIGKILL');
    }
  }, 30_000);

  it.skipIf(!fs.existsSync('/usr/sbin/sshd'))('leaves what a shared ssh connection goes through, whatever that is called', async () => {
    const r = rig();
    const at = (name: string): string => path.join(r.root, name);
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', at('key')]);
    fs.writeFileSync(at('sshd_config'), `HostKey ${at('key')}\nAuthorizedKeysFile ${at('key.pub')}\nStrictModes no\nUsePAM no\nPidFile none\n`);
    const link = program(r.root, 'my-link');
    fs.writeFileSync(link, `#!/bin/sh\necho $$ >> "$PIDS"\n/usr/sbin/sshd -i -f ${at('sshd_config')}\n`);
    const ssh = `ssh -F none -i ${at('key')} -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ControlPath=./s`;
    const me = `${os.userInfo().username}@myhost`;
    const [through, server] = await run(
      r.root,
      r.check,
      `${ssh} -o ControlMaster=auto -o ControlPersist=60 -o ProxyCommand=${link} ${me} true; ${program(r.root, 'dev-server')} serve & echo $! >> "$PIDS"; echo . >> "$PIDS"`,
      { orphan: true, env: r.mark }
    );
    expect(alive(through!)).toBe(true);
    await r.end();
    expect(alive(server!)).toBe(false);
    expect(alive(through!)).toBe(true);
    expect(execFileSync('sh', ['-c', `${ssh} -O check ${me} 2>&1`], { cwd: r.check }).toString()).toContain('Master running');
  }, 30_000);

  it('is told by what the gateway gives an agent it starts there, and by nothing of an agent elsewhere', async () => {
    const r = rig();
    const elsewhere = path.join(r.root, 'project');
    fs.mkdirSync(elsewhere);
    const [there, other] = [await agentLeaves(r.root, r.check), await agentLeaves(r.root, elsewhere)];
    for (const { child } of [there, other]) {
      const over = new Promise((resolve) => child.on('exit', resolve));
      child.kill('SIGTERM');
      await over;
    }
    await r.end();
    expect([there.server, there.tunnel, there.proxy].map(alive)).toEqual([false, true, true]);
    expect([other.server, other.tunnel, other.proxy].map(alive)).toEqual([true, true, true]);
    const environ = fs.readFileSync(`/proc/${other.server}/environ`, 'utf8');
    expect(environ).toContain('FLEETHERD_TURN_TOKEN=');
    expect(environ).not.toContain('ITERATION_COPY');
  }, 30_000);

  it('leaves the script a shared one runs under, and takes what else that started', async () => {
    const r = rig();
    const wrapper = `sh -c 'echo $$ >> "$PIDS"; ${program(r.root, 'tsh')} proxy ssh me@myhost & echo $! >> "$PIDS"; sleep 300 & echo $! >> "$PIDS"; echo . >> "$PIDS"; wait' &`;
    const pids = await run(r.root, r.check, wrapper, { orphan: true, env: r.mark });
    await expect.poll(() => pids.map((p) => fs.readFileSync(`/proc/${p}/cmdline`, 'utf8')).some((c) => c.includes('tsh') && !c.includes('PIDS'))).toBe(true);
    const said = await r.end();
    expect(said).toEqual([expect.stringMatching(/^sleep /)]);
    expect(pids.filter(alive)).toHaveLength(2);
    expect([...r.left]).toEqual([[pids[0], 'something others may use runs under it']]);
  }, 30_000);

  it('is ended however it detached itself when it runs something of the copy, or is named after the iteration', async () => {
    const r = rig();
    fs.writeFileSync(path.join(r.check, 'server.js'), 'setTimeout(() => {}, 300_000);\n');
    const detached = (what: string, cwd = r.check): Promise<number[]> => run(r.root, cwd, `setsid ${what} & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true, env: r.mark });
    const own = await detached(`${process.execPath} server.js`);
    const browser = await detached(`${program(r.root, 'cliDaemon.js')} it-abc123-4-phone`, '/');
    // A command the agent ran in the background: its shell leads a session, and is no daemon for that.
    const shell = await detached(`sh -c 'sleep 300; :'`);
    await r.end();
    expect([...own, ...browser, ...shell].filter(alive)).toEqual([]);
  }, 30_000);

  it('waits a moment for an agent that is just being ended to let go of it', async () => {
    const r = rig();
    const left = await run(r.root, r.check, LEFT, { env: r.mark });
    setTimeout(() => children.at(-1)!.kill('SIGKILL'), 700);
    await r.end();
    expect(left.filter(alive)).toEqual([]);
  }, 30_000);
});

/** What went wrong once: a list that came out empty because a command could not be started, and every process matched it. */
describe.skipIf(process.platform !== 'linux')('a search that cannot be relied on', () => {
  const DIR = '/home/me/.fleetherd/iterate/abc123/check';
  it.each([
    ['nothing', []],
    ['an empty line', ['']],
    ['the whole disk', ['/']],
    ['everybody\'s home', ['/home']],
    ['a home', ['/home/me']],
    ['all iterations', ['/home/me/.fleetherd/iterate']],
    ['a path that is not absolute', [DIR.slice(1)]],
    ['one line of two', [DIR, '']],
    ['two in one line', [`/\n${DIR}`]],
    ['a way out of it', [`${DIR}/../../../../..`]],
  ])('is not begun with %s for its directories', async (_what, dirs) => {
    const asked: unknown[] = [];
    const ws = { ...localWorkspace('/'), run: async (argv: readonly string[]) => asked.push(argv) } as unknown as Workspace;
    await expect(endStrays(ws, { copy: DIR, dirs })).rejects.toThrow(/refusing/);
    if (dirs.length !== 2) await expect(endStrays(ws, { copy: dirs[0] ?? '', dirs: [DIR] })).rejects.toThrow(/refusing/);
    if (dirs.length !== 2) await expect(endRuns(ws, 'FLEETHERD_ITERATE_RUN', dirs[0] ?? '')).rejects.toThrow(/refusing/);
    await expect(endRuns(ws, '', DIR)).rejects.toThrow(/refusing/);
    await expect(endStrays(ws, { copy: DIR, dirs: [DIR], names: [''] })).rejects.toThrow(/refusing/);
    expect(asked).toEqual([]);
  });

  interface Left {
    root: string;
    of: { copy: string; dirs: string[] };
    /** One of each kind that would be ended, and one of nobody's. */
    pids: number[];
    ws: Workspace;
  }
  async function left(): Promise<Left> {
    const root = path.join(tmp(), '.fleetherd', 'iterate', 'abc123');
    roots.push(root);
    const check = path.join(root, 'check');
    fs.mkdirSync(check, { recursive: true });
    const pids = [
      ...(await run(root, check, LEFT, { orphan: true, env: agentMark(check) })),
      ...(await run(root, check, LEFT, { orphan: true, env: { FLEETHERD_ITERATE_RUN: check } })),
      ...(await run(root, root, LEFT, { orphan: true })),
    ];
    return { root, of: { copy: check, dirs: [check] }, pids, ws: localWorkspace(root) };
  }
  /** Nothing is even chosen, and both ways of ending something say why. */
  async function refuses(l: Left, ws: Workspace, clean?: string[]): Promise<void> {
    await expect(endStrays(ws, l.of, clean)).rejects.toThrow();
    await expect(endRuns(ws, 'FLEETHERD_ITERATE_RUN', l.of.copy, clean)).rejects.toThrow();
    expect(l.pids.map(alive)).toEqual([true, true, true]);
  }

  it.skipIf(process.getuid?.() === 0)('ends nothing on a machine that starts no more processes', async () => {
    const l = await left();
    const full: Workspace = { ...l.ws, run: (argv, o) => l.ws.run(['bash', '-c', 'ulimit -u 1; exec "$@"', 'bash', ...argv], o) };
    await refuses(l, full);
  }, 30_000);

  it.each([
    ...['grep', 'cat', 'ls', 'head', 'sh'].flatMap((tool) => [
      [tool, 'could not be started', 'exit 126'],
      [tool, 'says nothing', 'exit 0'],
      [tool, 'broke off', `REAL "$@" | head -c 40; kill -9 $$`],
    ]),
    // As a search for an empty line does.
    ['grep', 'finds everything', 'case $1 in *l*) ls -d /proc/[0-9]*/environ ;; esac; exit 0'],
    // Found well, and wrong when each is asked once more.
    ['grep', 'finds everything the second time', 'case $1 in *q*) exit 0 ;; esac; REAL "$@"'],
    ['grep', 'could not be started the second time', 'case $1 in *q*) exit 126 ;; esac; REAL "$@"'],
  ])('ends nothing when %s %s', async (tool, _how, script) => {
    const l = await left();
    const bin = path.join(l.root, 'stubs');
    fs.mkdirSync(bin);
    const real = execFileSync('sh', ['-c', `command -v ${tool}`]).toString().trim();
    fs.writeFileSync(path.join(bin, tool), `#!/bin/bash\nPATH=${process.env.PATH}\n${script.replaceAll('REAL', real)}\n`, { mode: 0o755 });
    await refuses(l, l.ws, ['env', `PATH=${bin}:${process.env.PATH}`]);
  }, 30_000);

  it('ends no process that took the number of one it found, nor one that is not marked', async () => {
    const l = await left();
    const start = (pid: number): string => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[19]!;
    const [found, , stranger] = l.pids as [number, number, number];
    for (const instead of [`${found}:${Number(start(found)) + 1}`, `${stranger}:${start(stranger)}`]) {
      const sent: string[] = [];
      const ws: Workspace = { ...l.ws, run: (argv, o) => l.ws.run(argv.map((a) => (/^\d+:\d+$/.test(a) ? (sent.push(a), instead) : a)), o) };
      await expect(endStrays(ws, l.of)).rejects.toThrow('still running');
      expect(new Set(sent)).toEqual(new Set([`${found}:${start(found)}`]));
      expect(l.pids.map(alive)).toEqual([true, true, true]);
    }
    expect((await endStrays(l.ws, l.of)).ended).toEqual([`sleep (${found})`]);
    expect(l.pids.map(alive)).toEqual([false, true, true]);
  }, 60_000);

  it('ends none of more than an agent can have left', async () => {
    const l = await left();
    const many = await run(l.root, l.of.copy, `for i in $(seq ${MAX_ENDED}); do sleep 300 & echo $! >> "$PIDS"; done; echo . >> "$PIDS"`, { orphan: true, env: { ...agentMark(l.of.copy), FLEETHERD_ITERATE_RUN: l.of.copy } });
    await expect(endStrays(l.ws, l.of)).rejects.toThrow(`${MAX_ENDED + 1} processes`);
    await expect(endRuns(l.ws, 'FLEETHERD_ITERATE_RUN', l.of.copy)).rejects.toThrow(`${MAX_ENDED + 1} processes`);
    expect([...l.pids, ...many].every(alive)).toBe(true);
  }, 30_000);
});
