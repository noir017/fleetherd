import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { agentMark, endStrays } from './iterate-strays.js';
import { agentLeaves, alive, killAllWith, pidsIn, program } from './iterate-strays.test-helpers.js';
import { localWorkspace } from './workspace.js';

/** Which processes are taken for an agent's leftovers. The ones that must survive matter more than the ones that go. */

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
  type Rig = { root: string; check: string; evidence: string; mark: Record<string, string>; end: () => Promise<string[]> };
  function rig(): Rig {
    // As an iteration has them, which is what an agent's mark is told by.
    const root = path.join(tmp(), '.fleetherd', 'iterate', 'abc123');
    roots.push(root);
    const [check, evidence] = [path.join(root, 'check'), path.join(root, 'evidence')];
    fs.mkdirSync(path.join(evidence, 'tmp'), { recursive: true });
    fs.mkdirSync(path.join(check, 'src'), { recursive: true });
    return { root, check, evidence, mark: agentMark(check), end: () => endStrays(localWorkspace(root), { copy: check, dirs: [check, evidence], names: ['it-abc123-'] }) };
  }

  it('is ended by where it works, what it was called with or its HOME, with everything under it, politely first', async () => {
    const r = rig();
    const inCopy = await run(r.root, path.join(r.check, 'src'), LEFT, { orphan: true, env: r.mark });
    const named = await run(r.root, '/', `sh -c 'sleep 300; :' "${r.check}/server.js" & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true, env: r.mark });
    // Its child works elsewhere and says nothing about the copy. A test gateway is started with an environment of its own: a HOME there is enough.
    const home = await run(r.root, '/', `sh -c 'echo $$ >> "$PIDS"; env -u HOME sleep 300 & echo $! >> "$PIDS"; echo . >> "$PIDS"; wait' &`, {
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
  }, 30_000);

  /** Whatever an agent is the first to need comes up in its directory, with its mark, and serves everybody from then on. */
  it.each([
    ['a terminal multiplexer', 'tmux', 'new -d', ''],
    ['a shared ssh connection', 'ssh', '-fN myhost', ''],
    ['the proxy under one', 'tsh', 'proxy ssh me@myhost', ''],
    ['a tunnel', 'gost', '-L socks5://127.0.0.1:1081', 'setsid'],
    ['the other end of it', 'chisel', 'client http://myhost:1 R:1080', ''],
    ['one that says it is a daemon', 'some-tool', '--daemon', ''],
    ['one that detached itself, by no name we know', 'some-tool', 'serve', 'setsid'],
  ])('leaves %s alone, though an agent was the first to start it', async (_what, name, args, by) => {
    const r = rig();
    const pids = await run(r.root, r.check, `${by} ${program(r.root, name)} ${args} & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true, env: r.mark });
    // One it does take, so that nothing is spared for having looked too early.
    const other = await run(r.root, r.check, `${program(r.root, 'dev-server')} serve & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true, env: r.mark });
    await expect.poll(() => fs.readFileSync(`/proc/${pids[0]}/cmdline`, 'utf8')).toContain(name);
    await r.end();
    expect([...pids, ...other].map(alive)).toEqual([true, false]);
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
