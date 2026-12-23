import { randomBytes } from 'node:crypto';
import type { Workspace, WorkspaceRunResult } from './workspace.js';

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
 *   a daemon, or by having detached itself with nothing of the copy on its command line. In doubt it is left,
 *   and the caller is told what and why (`Left`), for the log: whoever finds a port taken has somewhere to look.
 *
 * What the project's own commands left (`endRuns`) is found by their mark alone, and what serves
 * others is left there too: a check can be the first to need it just as well.
 *
 * It is looked at first and decided here, not in a script on the machine: a command that could not be
 * started there, on a machine with too much to do, gives an empty list, and to a search an empty line is
 * found everywhere. Each look says that it is complete (`look`), an answer in doubt ends nothing at all,
 * and right before a process is ended it is asked for its mark once more, whole and by itself (END).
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

const ROUND_MS = 300;
/** Rounds to wait for an agent that is being ended to let go of its children. */
const WAIT_ROUNDS = 10;
const TERM_ROUNDS = 10;
const MAX_ROUNDS = 40;
/** More than one agent leaves behind: past this the search is taken to be wrong, and nothing is ended. */
export const MAX_ENDED = 50;
const LOOK_BYTES = 32 << 20;

const DAEMON = 'it calls itself a daemon, a proxy or a tunnel';
const SERVICES = 'tmux|screen|SCREEN|ssh|sshd|autossh|ssh-agent|gpg-agent|tsh|gost|chisel|cloudflared|frpc|socat|nc|ncat|dockerd|containerd.*|conmon|adb|watchman';

/** Every step of it by itself, with no pipe and nothing taken from another command's output: one that was not started is noticed. */
const STEP = `
none() { printf 'none\\n'; exit 0; }
part() { printf '\\n%s %s\\n' "$1" "$2"; }
did() { [ "$1" -le 2 ] || { echo "a command could not be run (exit $1)" >&2; exit 1; }; }
`;

/** Who carries the mark, and who has its HOME there. This one is found both times, by an entry nothing else has, and `never` by nobody, or the search does not work. */
const MARKED = `${STEP}
[ -r /proc/self/environ ] || none
[ $# -eq 4 ] || exit 1
for a; do [ -n "$a" ] || exit 1; done
end=$1; mark=$2; home=$3; never=$4; check=ITERATION_LOOK=$end
part "$end" self; echo "$$"
part "$end" mark; grep -lsxzE -e "$mark" -e "$check" /proc/[0-9]*/environ; did $?
part "$end" home; grep -lsxzE -e "$home" -e "$check" /proc/[0-9]*/environ; did $?
part "$end" never; grep -lsxzE -e "$never" /proc/[0-9]*/environ; did $?
part "$end" end
`;

/** Every process, and an orphan of our own to see who takes one in. */
const EVERYONE = `${STEP}
end=$1; [ -n "$end" ] || exit 1
part "$end" self; echo "$$"
part "$end" orphan; sh -c 'sleep 2 >/dev/null 2>&1 & echo "$!"'; did $?
part "$end" stat; cat /proc/[0-9]*/stat 2>/dev/null; did $?
part "$end" cwd; ls -ld /proc/[0-9]*/cwd 2>/dev/null; did $?
part "$end" cmd; head -v -c 16384 /proc/[0-9]*/cmdline 2>/dev/null; did $?
part "$end" end
`;

/** What some of them have open, up to a `-`; then which of these are files where they work, by pid and name. */
const CLOSER = `${STEP}
end=$1; [ -n "$end" ] || exit 1; shift
part "$end" self; echo "$$"
part "$end" open
while [ $# -gt 0 ] && [ "$1" != - ]; do printf 'of %s\\n' "$1"; ls -l "/proc/$1/fd" 2>/dev/null; did $?; shift; done
[ "$1" = - ] || exit 1; shift
part "$end" file
while [ $# -ge 2 ]; do [ ! -f "/proc/$1/cwd/$2" ] || echo "$1"; shift 2; done
part "$end" end
`;

const RESOLVE = `${STEP}
end=$1; [ -n "$end" ] || exit 1; shift
part "$end" self; echo "$$"
part "$end" dir
for d; do if cd "$d" 2>/dev/null; then pwd -P; fi; done
part "$end" end
`;

/** Signals each `pid:start` that is still that process and carries what it was chosen for, by a search that finds nothing where there is nothing. */
const END = `
sig=$1; want=$2; never=$3; shift 3
[ -n "$sig" ] && [ -n "$want" ] && [ -n "$never" ] || exit 1
for one; do
  pid=\${one%%:*}; start=\${one#*:}
  case $pid in ''|0|1|*[!0-9]*) exit 1 ;; esac
  case $start in ''|*[!0-9]*) exit 1 ;; esac
  now=; IFS= read -r now 2>/dev/null < "/proc/$pid/stat" || continue
  now=\${now##*) }; i=0; at=
  for f in $now; do i=$((i+1)); if [ $i -eq 20 ]; then at=$f; break; fi; done
  [ "$at" = "$start" ] || continue
  # Gone by now is 2, as an environment that is somebody else's is.
  grep -qsxzE -e "$want" "/proc/$pid/environ"; case $? in 0) ;; 1|2) continue ;; *) exit 1 ;; esac
  grep -qsxzE -e "$never" "/proc/$pid/environ"; case $? in 1) ;; 2) continue ;; *) exit 1 ;; esac
  kill -s "$sig" "$pid" 2>/dev/null
done
exit 0
`;

/** One process, as it was looked at. */
export interface Proc {
  pid: number;
  /** When it began, which with its pid is it alone. */
  start: string;
  parent: number;
  name: string;
  /** Leads a session: it, or what started it, detached it. */
  leader: boolean;
  terminal: boolean;
  args: string[];
  cwd: string;
  marked: boolean;
  /** Its HOME is in the copy. */
  home: boolean;
  /** Runs a file of the directory it is in. */
  file: boolean;
  /** The other ends of its pipes: stdin and stdout, then the rest. */
  std: string[];
  held: string[];
}

export interface Seen {
  procs: ReadonlyMap<number, Proc>;
  /** Who takes in an orphan there. */
  adopter: number;
}

interface Target {
  dirs: readonly string[];
  names: readonly string[];
  /** A command's, not an agent's: found by the mark alone, orphan or not. */
  every: boolean;
}

/** One that has to do with the copy and stays, and why. Nothing is ended by this list. */
export interface Left {
  proc: Proc;
  why: string;
}

export interface Choice {
  end: Proc[];
  left: Left[];
  /** Another look is worth it: something of its is still held by somebody. */
  live: boolean;
}

/** What of all that is to end. Whatever has neither the mark nor its HOME there never is, whoever started it. */
export function choose({ procs, adopter }: Seen, of: Target): Choice {
  const all = [...procs.values()];
  const inside = (dir: string): boolean => of.dirs.some((d) => dir === d || dir === `${d} (deleted)` || dir.startsWith(`${d}/`));
  const line = (p: Proc): string => p.args.join(' ');
  const named = (p: Proc): boolean => of.dirs.some((d) => line(p).includes(d)) || of.names.some((n) => line(p).includes(n));
  const wired = new Set(all.filter((p) => p.name === 'ssh').flatMap((p) => p.held));
  const serves = (p: Proc): string | undefined => {
    if (service(p)) return 'others use what has this name';
    // What an ssh was given to connect through is an orphan of its own once that ssh has gone to the background, by any name.
    if (p.std.length === 2 && p.std.every((w) => wired.has(w))) return 'an ssh connection goes through it';
    if (of.every) return p.args.includes('--daemon') ? DAEMON : undefined;
    if (p.home || named(p) || (inside(p.cwd) && p.file)) return undefined;
    if (isShell(p) && p.args.some((a) => /^-[a-z]*c$/.test(a))) return undefined;
    if (/daemon|fork-server|proxy|tunnel/i.test(line(p))) return DAEMON;
    return p.leader ? 'it detached itself, and nothing on its command line is of the copy' : undefined;
  };
  const shared = (p: Proc): boolean => serves(p) !== undefined;
  const ours = new Set(all.filter((p) => (of.every ? p.marked : p.home || (p.marked && (inside(p.cwd) || named(p))))));
  const up = function* (p: Proc | undefined): Generator<Proc> {
    for (let i = 0; p && p.pid > 1 && i < 200; i++, p = procs.get(p.parent)) yield p;
  };
  const roots = new Set([...ours].filter((p) => (of.every ? !ours.has(procs.get(p.parent)!) : p.parent === adopter && !p.terminal) && !shared(p)));
  const keep = new Set<Proc>();
  // The script that keeps a shared one going goes with it. A project's command does not: it would go on to its next line.
  if (roots.size && !of.every) for (const p of all.filter(shared)) for (const q of up(procs.get(p.parent))) if (q.pid !== adopter && isShell(q)) keep.add(q); else break;
  const spared = (p: Proc): boolean => {
    for (const q of up(p)) {
      if (shared(q)) return true;
      if (roots.has(q)) return false;
    }
    return false;
  };
  const under = (p: Proc): boolean => [...up(p)].some((q) => roots.has(q));
  const end = all.filter((p) => (p.marked || p.home) && under(p) && !keep.has(p) && !spared(p));
  const live = !of.every && [...ours].some((p) => !end.includes(p) && !keep.has(p) && !p.terminal && !shared(p));
  const why = (p: Proc): string | undefined => {
    // sshd and others write their title over their environment, and the mark with it.
    if (!p.marked && !p.home) return !of.every && p.parent === adopter && !p.terminal && named(p) ? 'nothing shows that an agent of this copy started it' : undefined;
    if (p.terminal) return 'it has a terminal';
    if (keep.has(p)) return 'something others may use runs under it';
    return serves(p) ?? (p.parent === adopter ? `it works in ${p.cwd || 'a directory that cannot be read'}, and nothing on its command line is of the copy` : 'what started it is still running');
  };
  const stays = new Map<Proc, string>();
  for (const p of all) {
    const reason = end.includes(p) ? undefined : why(p);
    if (reason) stays.set(p, reason);
  }
  // The topmost stands for what runs under it.
  const left = [...stays].filter(([p]) => ![...up(procs.get(p.parent))].some((q) => stays.has(q))).map(([proc, reason]) => ({ proc, why: reason }));
  return { end, left, live };
}

const base = (s = ''): string => s.slice(s.lastIndexOf('/') + 1);
const isShell = (p: Proc): boolean => /^(?:ba|da|z|k|a)?sh$/.test(p.name);
const SERVICE = new RegExp(`^(?:${SERVICES})$`);
function service(p: Proc): boolean {
  // Some write a title of their own over their arguments: `ssh: /path [mux]`.
  const [first = '', second] = p.args.flatMap((a) => a.split(' '));
  return new RegExp(`^(?:${SERVICES})(?::|$)`).test(p.name) || SERVICE.test(base(first).replace(/:$/, '')) || (/^(?:node|python|perl|ruby|sh|bash)/.test(base(first)) && SERVICE.test(base(second)));
}

export interface Strays {
  /** The copy whose agent they are of, as its mark has it. */
  copy: string;
  /** Where they work: the copy, and what else is that agent's alone. */
  dirs: readonly string[];
  /** What only something of this iteration has on its command line. */
  names?: readonly string[];
}

export interface Ended {
  /** As `name (pid)`. */
  ended: string[];
  left: Left[];
}

/** End what was left running. Every agent that worked there has to be ended, or on its way out. */
export async function endStrays(ws: Workspace, of: Strays, clean?: readonly string[]): Promise<Ended> {
  return end(await searchFor(ws, MARK, of, false, clean));
}

/** End what carries `name` with the copy for its value, wherever it is and whether or not it is an orphan. No command given that mark may still be wanted. */
export async function endRuns(ws: Workspace, name: string, copy: string, clean?: readonly string[]): Promise<Ended> {
  return end(await searchFor(ws, name, { copy, dirs: [copy] }, true, clean));
}

/** What `endStrays`, or with a `name` `endRuns`, would end now. Ends nothing. */
export async function findStrays(ws: Workspace, of: Strays, name?: string): Promise<Proc[]> {
  return (await look(await searchFor(ws, name ?? MARK, of, name !== undefined)))?.end ?? [];
}

interface Search extends Target {
  /** One of the scripts above, whole or not at all: its parts by name. */
  ask(script: string, args: readonly string[]): Promise<Map<string, string>>;
  run(argv: readonly string[]): Promise<WorkspaceRunResult>;
  /** What a process has in its environment to be one of these, as a pattern for a whole entry of it. */
  mark: string;
  home: string;
  never: string;
  gateway?: number;
}

const COPY = /^\/(?:[^/\n]+\/)*\.fleetherd\/iterate\/([a-z0-9]{6}\/[a-z]+)$/;

/** A search is for a directory of an iteration's, never for nothing or for a whole disk. */
function placeOf(dir: string): string {
  const place = COPY.exec(dir)?.[1];
  if (!place) throw new Error(`refusing to look for processes in ${JSON.stringify(dir)}: that is no copy of an iteration's`);
  return place;
}

async function searchFor(ws: Workspace, name: string, of: Strays, every: boolean, clean: readonly string[] = ['env']): Promise<Search> {
  if (!/^[A-Z_]{8,}$/.test(name)) throw new Error(`refusing to look for processes by ${JSON.stringify(name)}`);
  if (!of.dirs.length || of.names?.some((n) => n.length < 8)) throw new Error('refusing to look for processes by nothing in particular');
  placeOf(of.copy);
  const places = new Set(of.dirs.map(placeOf));
  const run = (argv: readonly string[], as = ''): Promise<WorkspaceRunResult> => ws.run([...clean, `ITERATION_LOOK=${as}`, 'sh', '-c', ...argv], { cwd: '/', timeoutMs: 60_000, maxBytes: LOOK_BYTES });
  const ask = async (script: string, args: readonly string[]): Promise<Map<string, string>> => {
    const cut = randomBytes(12).toString('hex');
    return partsOf(await run([script, 'sh', cut, ...args], cut), cut);
  };
  // A process's directory reads with every link resolved.
  const real = lines((await ask(RESOLVE, of.dirs)).get('dir'));
  for (const dir of real) if (![...places].some((p) => dir.startsWith('/') && dir.endsWith(`/${p}`))) throw new Error(`refusing to look for processes in ${JSON.stringify(dir)}: that is no copy of an iteration's`);
  const dirs = [...new Set([...of.dirs, ...real])];
  return {
    dirs,
    names: of.names ?? [],
    every,
    ask,
    run,
    mark: `${name}=${literal(of.copy)}`,
    home: `HOME=(${dirs.map(literal).join('|')})(/.*)?`,
    never: `${name}=${randomBytes(12).toString('hex')}`,
    ...(ws.host === 'local' ? { gateway: process.pid } : {}),
  };
}

const lines = (text = ''): string[] => text.split('\n').filter(Boolean);
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function partsOf(r: WorkspaceRunResult, cut: string): Map<string, string> {
  if (r.code !== 0 || r.timedOut) throw new Error(r.spawnError ?? (r.timedOut ? 'it did not finish in time' : r.stderr.trim() || `exit ${r.code}`));
  if (r.truncated) throw new Error('there are more processes than can be looked through');
  const parts = new Map(
    r.output
      .toString('utf8')
      .split(`\n${cut} `)
      .slice(1)
      .map((t) => [t.slice(0, t.indexOf('\n')), t.slice(t.indexOf('\n') + 1)] as const)
  );
  if (!parts.has('end') && r.output.toString('utf8') !== 'none\n') throw new Error('the look at what is running broke off');
  return parts;
}

const pidsOf = (part: string | undefined): Set<number> => new Set(lines(part).map((l) => Number(/^\/proc\/(\d+)\//.exec(l)?.[1])));

/** What is to end now; undefined where there is nothing to look for. Throws rather than go by half of an answer. */
async function look(s: Search): Promise<Choice | undefined> {
  const found = await s.ask(MARKED, [s.mark, s.home, s.never]);
  // Not Linux.
  if (!found.size) return undefined;
  const self = Number(found.get('self'));
  const [marked, home] = [pidsOf(found.get('mark')), s.every ? new Set<number>([self]) : pidsOf(found.get('home'))];
  if (!self || !marked.delete(self) || !home.delete(self) || lines(found.get('never')).length) throw new Error('the search for what is running does not work here');
  // Without either nothing can be ended; what names the copy and lost its mark is still told of.
  if (s.every && !marked.size) return undefined;
  const seen = await everyone(s, marked, home);
  // Its orphans come to it, and cannot be told from its own children.
  if (!s.every && seen.adopter === s.gateway) return undefined;
  const choice = choose(seen, s);
  if (choice.end.some((p) => p.pid === s.gateway)) throw new Error('the gateway itself would be ended, which cannot be right: nothing was');
  if (choice.end.length > MAX_ENDED) throw new Error(`${choice.end.length} processes would be ended, which cannot be right: none was`);
  return choice;
}

async function everyone(s: Search, marked: ReadonlySet<number>, home: ReadonlySet<number>): Promise<Seen> {
  const parts = await s.ask(EVERYONE, []);
  const procs = procsOf(parts, marked, home);
  const own = procs.get(Number(parts.get('self')));
  const adopter = procs.get(Number(parts.get('orphan')))?.parent;
  if (!own?.start || !own.cwd || !own.args.length || !adopter) throw new Error('the look at what is running is not complete');
  await closer(s, procs);
  return { procs, adopter };
}

function procsOf(parts: ReadonlyMap<string, string>, marked: ReadonlySet<number>, home: ReadonlySet<number>): Map<number, Proc> {
  const procs = new Map<number, Proc>();
  for (const line of lines(parts.get('stat'))) {
    const m = /^(\d+) \((.*)\) (\S) (.*)$/.exec(line);
    const f = m?.[4]?.split(' ');
    if (!m || !f || m[3] === 'Z' || m[3] === 'X') continue;
    const pid = Number(m[1]);
    // After the state: parent, group, session, terminal; and the time it began, sixteen on.
    procs.set(pid, { pid, start: f[18] ?? '', parent: Number(f[0]), name: m[2]!, leader: Number(f[2]) === pid, terminal: f[3] !== '0', args: [], cwd: '', marked: marked.has(pid), home: home.has(pid), file: false, std: [], held: [] });
  }
  for (const line of lines(parts.get('cwd'))) {
    const m = /\/proc\/(\d+)\/cwd -> (.*)$/.exec(line);
    const p = m && procs.get(Number(m[1]));
    if (p) p.cwd = m[2]!;
  }
  for (const [, pid, text] of (parts.get('cmd') ?? '').matchAll(/==> \/proc\/(\d+)\/cmdline <==\n([^]*?)(?=\n==> \/proc\/\d+\/cmdline <==\n|$)/g)) {
    const p = procs.get(Number(pid));
    if (p) p.args = text!.replace(/\0+$/, '').split('\0');
  }
  return procs;
}

/** What only few of them are asked: the pipes of an ssh and of what may be one's proxy, and whether an argument is a file where it works. */
async function closer(s: Search, procs: ReadonlyMap<number, Proc>): Promise<void> {
  const ours = [...procs.values()].filter((p) => p.marked || p.home);
  // Every ssh: one in the background writes its title over its environment, mark and all.
  const asked = [...ours, ...[...procs.values()].filter((p) => p.name === 'ssh' && !ours.includes(p))];
  const files = ours.flatMap((p) => p.args.slice(0, 8).flatMap((a) => (a && !/^[-/]|\.\./.test(a) ? [String(p.pid), a] : [])));
  const parts = await s.ask(CLOSER, [...asked.map((p) => String(p.pid)), '-', ...files]);
  let of: Proc | undefined;
  for (const line of lines(parts.get('open'))) {
    if (/^of \d+$/.test(line)) of = procs.get(Number(line.slice(3)));
    const m = / (\d+) -> (pipe:\S+)$/.exec(line);
    if (of && m) (Number(m[1]) <= 1 ? of.std : Number(m[1]) > 2 ? of.held : []).push(m[2]!);
  }
  for (const pid of lines(parts.get('file'))) {
    const p = procs.get(Number(pid));
    if (p) p.file = true;
  }
}

async function end(s: Search): Promise<Ended> {
  const told = new Map<string, { name: string; round: number }>();
  for (let i = 0; i <= MAX_ROUNDS; i++) {
    const found = await look(s);
    if (!found || (!found.end.length && !(found.live && i < WAIT_ROUNDS))) return { ended: [...told].map(([id, p]) => `${p.name} (${id.split(':')[0]})`), left: found?.left ?? [] };
    const idOf = (p: Proc): string => `${p.pid}:${p.start}`;
    const fresh = found.end.filter((p) => !told.has(idOf(p)));
    const deaf = found.end.filter((p) => i - (told.get(idOf(p))?.round ?? i) >= TERM_ROUNDS);
    for (const p of fresh) told.set(idOf(p), { name: p.name, round: i });
    if (told.size > MAX_ENDED) throw new Error(`more than ${MAX_ENDED} processes would be ended, which cannot be right`);
    for (const [signal, some] of [['TERM', fresh], ['KILL', deaf]] as const) {
      if (!some.length) continue;
      const r = await s.run([END, 'sh', signal, s.every ? s.mark : `(${s.mark})|(${s.home})`, s.never, ...some.map(idOf)]);
      if (r.code !== 0) throw new Error(r.spawnError ?? (r.stderr.trim() || 'what was found could not be ended'));
    }
    await new Promise((resolve) => setTimeout(resolve, ROUND_MS));
  }
  throw new Error(`still running: ${[...told].map(([id, p]) => `${p.name} (${id.split(':')[0]})`).join(', ')}`);
}
