import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { endStrays } from './iterate-strays.js';
import { localWorkspace } from './workspace.js';

/** Which processes are taken for an agent's leftovers. The ones that must survive matter more than the ones that go. */

const tmp = useTempDirs('fleetherd-iterate-strays-');

const started = new Set<number>();
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  for (const pid of started) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone, as it should be */
    }
  }
  started.clear();
});

const alive = (pid: number): boolean => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch {
    return false;
  }
};

let seq = 0;
/** Run `script`, which writes the pids it wants watched to $PIDS; its own shell stays unless `orphan`. */
async function run(root: string, cwd: string, script: string, o: { orphan?: boolean; env?: Record<string, string> } = {}): Promise<number[]> {
  const pids = path.join(root, `pids-${++seq}`);
  const c = spawn('sh', ['-c', `${script}\n${o.orphan ? '' : 'wait'}`], { cwd, env: { ...process.env, ...o.env, PIDS: pids }, stdio: 'ignore', detached: true });
  children.push(c);
  if (o.orphan) await new Promise((r) => c.on('exit', r));
  await expect.poll(() => fs.existsSync(pids) && fs.readFileSync(pids, 'utf8').endsWith('.\n')).toBe(true);
  const out = fs.readFileSync(pids, 'utf8').split('\n').map(Number).filter(Boolean);
  for (const p of out) started.add(p);
  return out;
}

const LEFT = 'sleep 300 & echo $! >> "$PIDS"; echo . >> "$PIDS"';

describe.skipIf(process.platform !== 'linux')('what an agent left running', () => {
  function rig(): { root: string; check: string; evidence: string; end: () => Promise<string[]> } {
    const root = tmp();
    const [check, evidence] = [path.join(root, 'check'), path.join(root, 'evidence')];
    fs.mkdirSync(path.join(evidence, 'tmp'), { recursive: true });
    fs.mkdirSync(path.join(check, 'src'), { recursive: true });
    return { root, check, evidence, end: () => endStrays(localWorkspace(root), [check, evidence]) };
  }

  it('is ended by where it works, what it was called with or its HOME, with everything under it, politely first', async () => {
    const r = rig();
    const inCopy = await run(r.root, path.join(r.check, 'src'), LEFT, { orphan: true });
    const named = await run(r.root, '/', `sh -c 'sleep 300; :' "${r.check}/server.js" & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true });
    // Its child works elsewhere and says nothing about the copy.
    const home = await run(r.root, '/', `sh -c 'env -u HOME sleep 300 & echo $! >> "$PIDS"; echo . >> "$PIDS"; wait' & echo $! >> "$PIDS"`, {
      orphan: true,
      env: { HOME: path.join(r.evidence, 'tmp', 'home') },
    });
    const deaf = await run(r.root, r.check, `(trap '' TERM; while :; do sleep 0.2; done) & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true });
    expect(home).toHaveLength(2);
    const said = await r.end();
    expect([...inCopy, ...named, ...home, ...deaf].filter(alive)).toEqual([]);
    expect(said).toEqual(expect.arrayContaining([`sleep (${inCopy[0]})`]));
    expect(await r.end()).toEqual([]);
  }, 30_000);

  it('is not an agent at work there, nor what it runs, nor anything of anybody else\'s', async () => {
    const r = rig();
    // An agent and its server: under a live parent, as a session's are under the gateway or the helper.
    const session = await run(r.root, r.check, LEFT);
    // The person's: put in the background from a terminal of theirs, which is still open.
    const inTerminal = `cd ${r.check}; (sleep 300 & echo $! >> "$PIDS"); echo . >> "$PIDS"; sleep 300`;
    const terminal = await run(r.root, r.root, `script -qfc '${inTerminal}' /dev/null </dev/null >/dev/null 2>&1 &`);
    const elsewhere = await run(r.root, r.root, LEFT, { orphan: true });
    const sibling = path.join(r.root, 'checkers');
    fs.mkdirSync(sibling);
    const near = await run(r.root, sibling, LEFT, { orphan: true });
    // Started from the copy, as anything an agent starts is, and serving others since.
    const wandered = await run(r.root, r.check, `cd / && ${LEFT}`, { orphan: true });
    expect(await r.end()).toEqual([]);
    expect([...session, ...terminal, ...elsewhere, ...near, ...wandered].every(alive)).toBe(true);
  }, 30_000);

  it('leaves a terminal multiplexer and a shared ssh connection alone, whoever started them', async () => {
    const r = rig();
    const bin = path.join(r.root, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['tmux', 'ssh', 'other']) fs.copyFileSync('/bin/sleep', path.join(bin, name));
    for (const name of ['tmux', 'ssh', 'other']) fs.chmodSync(path.join(bin, name), 0o755);
    const left = (name: string): Promise<number[]> => run(r.root, r.check, `${bin}/${name} 300 & echo $! >> "$PIDS"; echo . >> "$PIDS"`, { orphan: true });
    const [tmux, ssh, other] = [await left('tmux'), await left('ssh'), await left('other')];
    await r.end();
    expect([...tmux, ...ssh, ...other].map(alive)).toEqual([true, true, false]);
  }, 30_000);

  it('waits a moment for an agent that is just being ended to let go of it', async () => {
    const r = rig();
    const left = await run(r.root, r.check, LEFT);
    setTimeout(() => children.at(-1)!.kill('SIGKILL'), 700);
    await r.end();
    expect(left.filter(alive)).toEqual([]);
  }, 30_000);
});
