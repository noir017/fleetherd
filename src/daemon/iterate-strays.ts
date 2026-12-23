import type { Workspace } from './workspace.js';

/**
 * What an iteration's agent left running in its copy once nothing more is wanted of it: a dev server,
 * a test gateway's children, a browser session. Nobody ends those, and the copy is wiped under them.
 *
 * A process is only ended when it is certain to be one of these. It works in the copy, names it on its
 * command line or has its HOME there; and it is an orphan, or runs under one that is. What has a live
 * parent belongs to somebody (an agent at work, the person's editor, one of the gateway's own
 * commands), and so does what has a terminal. A multiplexer or a shared ssh connection keeps the
 * directory it was started in and may serve others by now, so those are left, by name.
 *
 * Without /proc (not Linux) nothing is found.
 */

const ROUND_S = 0.3;
/** Rounds to wait for an agent that is being ended to let go of its children. */
const WAIT_ROUNDS = 10;
const TERM_ROUNDS = 10;
const MAX_ROUNDS = 40;

/** Reads `S <stat>`, `C <ls -l of a cwd>` and `M <file under /proc/pid>`; prints `K <pid> <name>` for what is to end and `L` for what may be about to. */
const PICK = `
BEGIN { n = split(ENVIRON["STRAY_DIRS"], dir, "\\n"); self = ENVIRON["STRAY_SELF"]; adopter = ENVIRON["STRAY_ADOPTER"] }
$1 == "S" {
  pid = $2; rest = $0; name = $0
  sub(/^.*\\) /, "", rest); split(rest, f, " ")
  if (f[1] == "Z" || f[1] == "X") next
  sub(/^S [0-9]+ \\(/, "", name); sub(/\\) [^)]*$/, "", name)
  parent[pid] = f[2]; tty[pid] = f[5]; comm[pid] = name; next
}
$1 == "C" {
  rest = substr($0, index($0, "/proc/") + 6); to = substr(rest, index(rest, " -> ") + 4)
  for (i = 1; i <= n; i++) if (to == dir[i] || to == dir[i] " (deleted)" || index(to, dir[i] "/") == 1) ours[rest + 0] = 1
  next
}
$1 == "M" { ours[substr($2, 7) + 0] = 1 }
function shared(p) { return comm[p] ~ /^(tmux|screen|SCREEN|ssh)(:|$)/ }
function under(p, top,  i) { for (i = 0; p > 1 && i < 200; i++) { if (p == top) return 1; p = parent[p] } return 0 }
END {
  for (p in ours) if ((p in parent) && parent[p] == adopter && tty[p] == 0 && !shared(p)) root[p] = 1
  for (p in parent) {
    if (under(p, self)) continue
    left = 0
    for (r in root) if (under(p, r)) left = 1
    if (left && !shared(p)) print "K", p, comm[p]
    else if ((p in ours) && tty[p] == 0 && !shared(p)) live = 1
  }
  if (live) print "L"
}
`;

const END_STRAYS = `
[ -r /proc/self/stat ] || exit 0
# A process's directory reads with every link resolved.
STRAY_DIRS=$(printf '%s\\n' "$1" | while IFS= read -r d; do printf '%s\\n' "$d"; (cd "$d" 2>/dev/null && pwd -P); done | sort -u)
# Who takes in an orphan here: an agent's come to the same one. When that is the gateway itself they cannot be told from its own children.
orphan=$(sh -c 'sleep 5 >/dev/null 2>&1 & echo $!'); STRAY_ADOPTER=$(cut -d' ' -f4 "/proc/$orphan/stat"); kill "$orphan" 2>/dev/null
[ -n "$STRAY_ADOPTER" ] && [ "$STRAY_ADOPTER" != "$2" ] || exit 0
STRAY_SELF=$$; export STRAY_DIRS STRAY_ADOPTER STRAY_SELF
pick() {
  {
    cat /proc/[0-9]*/stat 2>/dev/null | sed 's/^/S /'
    ls -ld /proc/[0-9]*/cwd 2>/dev/null | sed 's/^/C /'
    printf '%s\\n' "$STRAY_DIRS" | while IFS= read -r d; do
      grep -lsF -- "$d" /proc/[0-9]*/cmdline
      grep -lsF -- "HOME=$d" /proc/[0-9]*/environ
    done | sed 's/^/M /'
  } | awk "$PICK"
}
i=0; since=; said=
while :; do
  found=$(pick)
  pids=$(printf '%s\\n' "$found" | sed -n 's/^K \\([0-9]*\\) .*/\\1/p' | tr '\\n' ' ')
  if [ -z "$pids" ]; then
    [ -n "$found" ] && [ "$i" -lt ${WAIT_ROUNDS} ] || exit 0
  else
    printf '%s\\n' "$found" | sed -n 's/^K //p'
    if [ -z "$since" ]; then since=$i; kill -TERM $pids 2>/dev/null
    elif [ $((i - since)) -ge ${TERM_ROUNDS} ]; then kill -KILL $pids 2>/dev/null
    fi
  fi
  i=$((i+1))
  [ "$i" -le ${MAX_ROUNDS} ] || { echo "still running: $pids" >&2; exit 1; }
  sleep ${ROUND_S}
done
`;

/** End what was left running in `dirs`; what it was, as `name (pid)`. Every agent that worked there has to be ended, or on its way out. */
export async function endStrays(ws: Workspace, dirs: readonly string[], clean: readonly string[] = ['env']): Promise<string[]> {
  const gateway = ws.host === 'local' ? String(process.pid) : '';
  const r = await ws.run([...clean, `PICK=${PICK}`, 'sh', '-c', END_STRAYS, 'sh', dirs.join('\n'), gateway], { cwd: '/', timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(r.spawnError ?? (r.timedOut ? 'it did not finish in time' : r.stderr.trim() || `exit ${r.code}`));
  const found = new Map(r.output.toString('utf8').split('\n').flatMap((l) => (/^\d+ /.test(l) ? [[l.split(' ')[0]!, l.slice(l.indexOf(' ') + 1)] as const] : [])));
  return [...found].map(([pid, name]) => `${name} (${pid})`);
}
