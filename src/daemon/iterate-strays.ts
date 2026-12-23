import type { Workspace } from './workspace.js';

/**
 * What an iteration's agent left running in its copy once nothing more is wanted of it: a dev server,
 * a test gateway's children, a browser session. Nobody ends those, and the copy is wiped under them.
 *
 * A process is only ended when it is certain to be one of these:
 * - an agent of this copy started it, by the mark every process of its inherits, and it works in the
 *   copy or names it on its command line; or its HOME is in there, which nobody else's is;
 * - it is an orphan, or runs under one that is. What has a live parent belongs to somebody (an agent at
 *   work, the person's editor, one of the gateway's own commands), and so does what has a terminal;
 * - it does not serve others. The first agent to need a tunnel, a shared ssh connection or a daemon is
 *   the one it comes up under, with that agent's mark and directory, and every other agent on the
 *   machine uses it from then on. Known by name, by being what an ssh talks through, by calling itself
 *   a daemon, or by having detached itself with nothing of the copy on its command line. In doubt it is left.
 *
 * What the project's own commands left (`endRuns`) is found by their mark alone, and what serves
 * others is left there too: a check can be the first to need it just as well.
 *
 * The mark travels as the turn token does, to an agent on either machine. A `connect` agent is no
 * process of ours and gets none: only what has its HOME in the copy is ended of its. Without /proc
 * (not Linux) nothing is found.
 */

/** Not `FLEETHERD_…`: a gateway started to try something out is started without those, and is what is left behind most. */
const MARK = 'ITERATION_COPY';

/** For the environment of an agent that is started in an iteration's copy, on either machine; nothing for any other. */
export function agentMark(cwd: string): Record<string, string> {
  return /\/\.fleetherd\/iterate\/[a-z0-9]{6}\/(?:main|work|check)$/.test(cwd) ? { [MARK]: cwd } : {};
}

const ROUND_S = 0.3;
/** Rounds to wait for an agent that is being ended to let go of its children. */
const WAIT_ROUNDS = 10;
const TERM_ROUNDS = 10;
const MAX_ROUNDS = 40;

const SERVICES = 'tmux|screen|SCREEN|ssh|sshd|autossh|ssh-agent|gpg-agent|tsh|gost|chisel|cloudflared|frpc|socat|nc|ncat|dockerd|containerd.*|conmon|adb|watchman';

/**
 * Reads `S <stat>`, `C <ls -l of a cwd>`, `A <head -v of the command lines>`, `P <ls -l of the open
 * files of what carries the mark, and of every ssh>`, and by /proc/pid what carries the mark (`E`), has
 * its HOME there (`H`) or runs a file of the directory it is in (`F`). Prints `K <pid> <name>` for what
 * is to end and `L` for what may be about to.
 */
const PICK = `
BEGIN {
  n = split(ENVIRON["STRAY_DIRS"], dir, "\\n"); m = split(ENVIRON["STRAY_NAMES"], word, "\\n")
  self = ENVIRON["STRAY_SELF"]; adopter = ENVIRON["STRAY_ADOPTER"]; every = ENVIRON["STRAY_EVERY"]
}
$1 == "S" {
  pid = $2; rest = $0; name = $0
  sub(/^.*\\) /, "", rest); split(rest, f, " ")
  if (f[1] == "Z" || f[1] == "X") next
  sub(/^S [0-9]+ \\(/, "", name); sub(/\\) [^)]*$/, "", name)
  parent[pid] = f[2]; leader[pid] = (f[4] == pid); tty[pid] = f[5]; comm[pid] = name; next
}
$1 == "C" {
  rest = substr($0, index($0, "/proc/") + 6); to = substr(rest, index(rest, " -> ") + 4)
  for (i = 1; i <= n; i++) if (to == dir[i] || to == dir[i] " (deleted)" || index(to, dir[i] "/") == 1) here[rest + 0] = 1
  next
}
$1 == "A" {
  if ($0 ~ /^A ==> \\/proc\\/[0-9]+\\/cmdline <==$/) { at = substr($3, 7) + 0; next }
  cmd[at] = cmd[at] " " substr($0, 3); next
}
$1 == "P" {
  if ($0 ~ /^P \\/proc\\/[0-9]+\\/fd:$/) { at = substr($2, 7) + 0; next }
  if ($NF !~ /^pipe:/) next
  if ($(NF-2) > 2) held[at] = held[at] " " $NF; else fd[at, $(NF-2)] = $NF
  next
}
$1 == "E" { mark[substr($2, 7) + 0] = 1 }
$1 == "H" { home[substr($2, 7) + 0] = 1 }
$1 == "F" { file[substr($2, 7) + 0] = 1 }
function base(s) { sub(/^.*\\//, "", s); return s }
function shell(p) { return comm[p] ~ /^(ba|da|z|k|a)?sh$/ }
function named(p,  i) {
  for (i = 1; i <= n; i++) if (index(cmd[p], dir[i])) return 1
  for (i = 1; i <= m; i++) if (word[i] != "" && index(cmd[p], word[i])) return 1
  return 0
}
function service(p,  a) {
  split(cmd[p], a, " ")
  return comm[p] ~ /^(${SERVICES})(:|$)/ || base(a[1]) ~ /^(${SERVICES})$/ || (base(a[1]) ~ /^(node|python|perl|ruby|sh|bash)/ && base(a[2]) ~ /^(${SERVICES})$/)
}
# What an ssh was given to connect through is an orphan of its own once that ssh has gone to the background, by any name.
function carries(p) { return fd[p, 0] in wired && fd[p, 1] in wired }
function shared(p) {
  if (service(p) || carries(p)) return 1
  if (every) return cmd[p] ~ / --daemon( |$)/
  if (home[p] || named(p) || (here[p] && file[p])) return 0
  if (shell(p) && cmd[p] ~ / -[a-z]*c /) return 0
  return leader[p] || tolower(cmd[p]) ~ /daemon|fork-server|proxy|tunnel/
}
function under(p, top,  i) { for (i = 0; p > 1 && i < 200; i++) { if (p == top) return 1; p = parent[p] } return 0 }
function spared(p,  i) { for (i = 0; p > 1 && i < 200; i++) { if (shared(p)) return 1; if (root[p]) return 0; p = parent[p] } return 0 }
END {
  for (p in held) if (comm[p] == "ssh") { k = split(held[p], wire, " "); for (i = 1; i <= k; i++) wired[wire[i]] = 1 }
  for (p in parent) if (every ? mark[p] : home[p] || (mark[p] && (here[p] || named(p)))) ours[p] = 1
  for (p in ours) if ((every ? !(parent[p] in ours) : parent[p] == adopter && tty[p] == 0) && !shared(p)) { root[p] = 1; any = 1 }
  # The script that keeps a shared one going goes with it. A project's command does not: it would go on to its next line.
  if (any && !every) for (p in parent) if (shared(p)) for (q = parent[p]; q > 1 && q != adopter && shell(q); q = parent[q]) keep[q] = 1
  for (p in parent) {
    if (under(p, self)) continue
    left = 0
    for (r in root) if (under(p, r)) left = 1
    if (left && !keep[p] && !spared(p)) print "K", p, comm[p]
    else if (!every && (p in ours) && !keep[p] && tty[p] == 0 && !shared(p)) live = 1
  }
  if (live) print "L"
}
`;

const END_STRAYS = `
[ -r /proc/self/stat ] || exit 0
mark=$1; STRAY_NAMES=$4; STRAY_EVERY=$5; STRAY_SELF=$$; STRAY_DIRS=; STRAY_ADOPTER=
if [ -z "$STRAY_EVERY" ]; then
  # A process's directory reads with every link resolved.
  STRAY_DIRS=$(printf '%s\\n' "$2" | while IFS= read -r d; do printf '%s\\n' "$d"; (cd "$d" 2>/dev/null && pwd -P); done | sort -u)
  # Who takes in an orphan here: an agent's come to the same one. When that is the gateway itself they cannot be told from its own children.
  orphan=$(sh -c 'sleep 5 >/dev/null 2>&1 & echo $!'); STRAY_ADOPTER=$(cut -d' ' -f4 "/proc/$orphan/stat"); kill "$orphan" 2>/dev/null
  [ -n "$STRAY_ADOPTER" ] && [ "$STRAY_ADOPTER" != "$3" ] || exit 0
fi
export STRAY_DIRS STRAY_NAMES STRAY_ADOPTER STRAY_SELF STRAY_EVERY
pick() {
  marked=$(grep -lsF -- "$mark" /proc/[0-9]*/environ)
  [ -n "$marked$STRAY_DIRS" ] || return 0
  {
    cat /proc/[0-9]*/stat 2>/dev/null | sed 's/^/S /'
    ls -ld /proc/[0-9]*/cwd 2>/dev/null | sed 's/^/C /'
    { head -v -c 16384 /proc/[0-9]*/cmdline 2>/dev/null; echo; } | tr '\\0' ' ' | sed 's/^/A /'
    printf '%s\\n' "$marked" | sed -n 's/^./E &/p'
    # Every ssh: one in the background writes its title over its environment, mark and all.
    # This shell's own first: one directory alone is listed without its name.
    ls -l "/proc/$$/fd" $({ printf '%s\\n' "$marked"; grep -lsx ssh /proc/[0-9]*/comm; } | sed -n 's/environ$/fd/p; s/comm$/fd/p') 2>/dev/null | sed 's/^/P /'
    [ -z "$STRAY_DIRS" ] || printf '%s\\n' "$STRAY_DIRS" | while IFS= read -r d; do grep -lsF -- "HOME=$d" /proc/[0-9]*/environ; done | sed 's/^/H /'
    for e in $marked; do
      p=\${e%/environ}
      tr '\\0' '\\n' < "$p/cmdline" 2>/dev/null | head -n 8 | while IFS= read -r a; do
        case $a in ''|-*|/*|*..*) continue ;; esac
        if [ -f "$p/cwd/$a" ]; then echo "F $p/"; break; fi
      done
    done
  } | awk "$PICK"
}
i=0; since=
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

export interface Strays {
  /** The copy whose agent they are of, as its mark has it. */
  copy: string;
  /** Where they work: the copy, and what else is that agent's alone. */
  dirs: readonly string[];
  /** What only something of this iteration has on its command line. */
  names?: readonly string[];
}

/** End what was left running; what it was, as `name (pid)`. Every agent that worked there has to be ended, or on its way out. */
export function endStrays(ws: Workspace, of: Strays, clean?: readonly string[]): Promise<string[]> {
  const gateway = ws.host === 'local' ? String(process.pid) : '';
  return end(ws, [`${MARK}=${of.copy}`, of.dirs.join('\n'), gateway, (of.names ?? []).join('\n'), ''], clean);
}

/** End what carries `mark` (`NAME=value`), wherever it is and whether or not it is an orphan. No command given that mark may still be wanted. */
export function endRuns(ws: Workspace, mark: string, clean?: readonly string[]): Promise<string[]> {
  return end(ws, [mark, '', '', '', '1'], clean);
}

async function end(ws: Workspace, args: readonly string[], clean: readonly string[] = ['env']): Promise<string[]> {
  const r = await ws.run([...clean, `PICK=${PICK}`, 'sh', '-c', END_STRAYS, 'sh', ...args], { cwd: '/', timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(r.spawnError ?? (r.timedOut ? 'it did not finish in time' : r.stderr.trim() || `exit ${r.code}`));
  const found = new Map(r.output.toString('utf8').split('\n').flatMap((l) => (/^\d+ /.test(l) ? [[l.split(' ')[0]!, l.slice(l.indexOf(' ') + 1)] as const] : [])));
  return [...found].map(([pid, name]) => `${name} (${pid})`);
}
