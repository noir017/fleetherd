import { COPY_DIRS } from './iterate-tree.js';
import type { Workspace } from './workspace.js';

/**
 * What an iteration's agent left running in its copy: a dev server, a browser session. It is told of in
 * the log and never ended. The first agent to need a tunnel, a build daemon or a terminal multiplexer is the
 * one it comes up under, with that agent's environment and directory, and everybody on the machine uses it
 * from then on: nothing that can be read of a process tells the two apart. No signal goes to one that was
 * found by looking (2026-12-23: a search that ended what it found took other people's services with it).
 *
 * The mark travels as the turn token does, to an agent on either machine; what a `connect` agent started
 * has none. Without /proc (not Linux) nothing is found.
 */

/** Not `FLEETHERD_…`: a gateway started to try something out is started without those, and is what is left behind most. */
const MARK = 'ITERATION_COPY';

/** For the environment of an agent that is started in an iteration's copy, on either machine; nothing for any other. */
export function agentMark(cwd: string): Record<string, string> {
  const copy = /\/\.fleetherd\/iterate\/[a-z0-9]{6}\/([a-z0-9-]+)$/.exec(cwd)?.[1];
  return copy !== undefined && COPY_DIRS.includes(copy) ? { [MARK]: cwd } : {};
}

/**
 * An orphan of our own first, to see who takes one in; then three lines for each process that has the mark and
 * works in the copy. The list is grep's alone: uutils' `cat` and `head` (Ubuntu 26.04) exit with another code, or
 * stop, where a process ends while it is read.
 */
const LOOK = `
[ -r /proc/self/environ ] || exit 0
copy=$(cd "$2" 2>/dev/null && pwd -P) || exit 0
orphan=$(sh -c 'sleep 2 >/dev/null 2>&1 & echo "$!"') && IFS= read -r stat < "/proc/$orphan/stat" || exit 1
printf '%s\\n' "$stat"
marked=$(grep -lsxzE -e "$1" /proc/[0-9]*/environ); [ $? -le 2 ] || exit 1
for p in $marked; do
  p=\${p%/environ}
  at=$(readlink -n "$p/cwd" | tr '\\n' ' ')
  case $at/ in "$copy"/*) ;; *) continue ;; esac
  IFS= read -r stat < "$p/stat" || continue
  printf '%s\\n%s\\n%s\\n' "$stat" "$at" "$(tr '\\000\\n' '  ' < "$p/cmdline" | head -c 4096)"
done 2>/dev/null
exit 0
`;

export interface Stray {
  pid: number;
  /** When it began, which with its pid is it alone. */
  start: string;
  name: string;
  cwd: string;
  command: string;
}

function processOf(stat: string): Pick<Stray, 'pid' | 'start' | 'name'> & { parent: number } | undefined {
  const m = /^(\d+) \((.*)\) [^ZX] (\d+) (.*)$/.exec(stat);
  // After the state and the parent: the time it began, eighteen on.
  return m ? { pid: Number(m[1]), name: m[2]!, parent: Number(m[3]), start: m[4]!.split(' ')[17] ?? '' } : undefined;
}

/** What no agent holds any more of what one started in `copy` and works there, by the topmost of each. */
export async function findStrays(ws: Workspace, copy: string, clean: readonly string[] = ['env']): Promise<Stray[]> {
  const mark = `${MARK}=${copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
  const r = await ws.run([...clean, 'sh', '-c', LOOK, 'sh', mark, copy], { cwd: '/', timeoutMs: 60_000 });
  if (r.code !== 0 || r.timedOut) throw new Error(r.spawnError ?? (r.timedOut ? 'it did not finish in time' : r.stderr.trim() || `exit ${r.code}`));
  const [orphan = '', ...lines] = r.output.toString('utf8').split('\n');
  const adopter = processOf(orphan)?.parent;
  // Orphans come to the gateway itself where it is a container's first process, and cannot be told from its own children.
  if (adopter === undefined || (ws.host === 'local' && adopter === process.pid)) return [];
  const found: Stray[] = [];
  for (let i = 0; i + 2 < lines.length; i += 3) {
    const p = processOf(lines[i]!);
    if (p?.parent === adopter) found.push({ pid: p.pid, start: p.start, name: p.name, cwd: lines[i + 1]!, command: lines[i + 2]!.trim() });
  }
  return found;
}
