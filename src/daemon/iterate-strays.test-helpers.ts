import fs from 'node:fs';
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

/** End what a test started, each by the number it noted then: nothing here is ended for what it looks like. */
export function endNoted(pids: number[]): void {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* over already */
    }
  }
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

/** An agent as the gateway starts one, on either machine, of a harness that is a shell, and the server it starts. */
export async function agentLeaves(root: string, cwd: string, place?: RemotePlace): Promise<{ child: AgentChild; server: number }> {
  const pids = path.join(root, `agent-${path.basename(cwd)}.pids`);
  const script = `sleep 300 >/dev/null 2>&1 & echo $! >> ${pids}; echo . >> ${pids}; cat`;
  const def = { id: 'me', harness: 'custom', command: 'sh', args: ['-c', script], env: {}, cwd } as unknown as AgentDef;
  const { child } = await launchAcpChild({ def, cwd, socketPath: '', sessionToken: 'a-token', place, provisions: [] });
  const [server] = await pidsIn(pids);
  return { child, server: server! };
}
