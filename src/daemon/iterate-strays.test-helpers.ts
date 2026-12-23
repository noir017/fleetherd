import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentDef } from '../config/schema.js';
import type { AgentChild } from './agent-common.js';
import { launchAcpChild, type RemotePlace } from './agent-acp-harness.js';

/** Real processes for the tests of what an iteration's agent leaves running, on the gateway's machine and on a host. */

export function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch {
    return false;
  }
}

/** Kill everything started with `text`, a directory of the test's, in its environment, for what a failed test would leave. */
export function killAllWith(text: string): void {
  if (!text.includes(`${fs.realpathSync(os.tmpdir())}/`) && !text.includes(`${os.tmpdir()}/`)) throw new Error(`that may be in any process: ${JSON.stringify(text)}`);
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d) && Number(d) !== process.pid)) {
    try {
      if (fs.readFileSync(`/proc/${pid}/environ`, 'utf8').includes(text)) process.kill(Number(pid), 'SIGKILL');
    } catch {
      /* gone, or somebody else's */
    }
  }
}

/** A program by this name that takes any argument and does nothing. */
export function program(root: string, name: string): string {
  const file = path.join(root, 'bin', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, '#!/bin/sh\nsleep 300 & wait\n', { mode: 0o755 });
  return file;
}

/** The pids a script wrote to this file, once it has written the `.` that ends them. */
export async function pidsIn(file: string): Promise<number[]> {
  for (let i = 0; i < 200; i++) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (text.endsWith('.\n')) return text.split('\n').map(Number).filter(Boolean);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`nothing was started: ${file}`);
}

/**
 * An agent as the gateway starts one, on either machine, of a harness that is a shell. It is the first
 * to need a tunnel and an ssh connection's proxy, and leaves a server of its own beside them.
 */
export async function agentLeaves(root: string, cwd: string, place?: RemotePlace): Promise<{ child: AgentChild; tunnel: number; proxy: number; server: number }> {
  const pids = path.join(root, `agent-${path.basename(cwd)}.pids`);
  const script = `
    setsid ${program(root, 'gost')} -L socks5://127.0.0.1:1081 >/dev/null 2>&1 & echo $! >> ${pids}
    ${program(root, 'tsh')} proxy ssh me@myhost >/dev/null 2>&1 & echo $! >> ${pids}
    ${program(root, 'dev-server')} serve >/dev/null 2>&1 & echo $! >> ${pids}
    echo . >> ${pids}; cat`;
  const def = { id: 'me', harness: 'custom', command: 'sh', args: ['-c', script], env: { TEST_ROOT: root }, cwd } as unknown as AgentDef;
  const { child } = await launchAcpChild({ def, cwd, socketPath: '', sessionToken: 'a-token', place, provisions: [] });
  const [tunnel, proxy, server] = await pidsIn(pids);
  return { child, tunnel: tunnel!, proxy: proxy!, server: server! };
}
