import fs from 'node:fs';
import path from 'node:path';
import type { Workspace } from './workspace.js';

/**
 * Deleting a directory with all that is in it, on any machine. An agent may still be at work in there, or have left
 * links to the person's files. The system's `rm` takes a link for a link and goes down by directory handles, so that
 * what is swapped for one while it runs is not followed; Node's `rm` and `git worktree remove` go by path, and with a
 * directory being swapped they emptied what the link led to in 141 of 307 and 52 of 207 runs (2026-12-30, git 2.39,
 * Node 24; `rm`: 0 of 268). It is given a name in the directory the shell is in, so nothing above can be swapped either.
 */

/**
 * What an agent ran can leave directories nobody may write in (Go's module cache is one), and neither
 * rm nor git gets past those. Directories only: a copy's object files are hard links to the project's own.
 */
export const OPEN_UP = `
open_up() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 0
  find "$1" -type d \\( ! -perm -500 -exec chmod u+rwx {} \\; -o ! -perm -700 -exec chmod u+rwx {} + \\) 2>/dev/null
  return 0
}
`;

/** `enter DIR`: into that directory, unless the way there leads elsewhere by now. */
const ENTER = `
enter() { cd -P -- "$1" 2>/dev/null && at=$(pwd -P && echo x) && [ "\${at%?x}" = "$1" ] || exit 97; }
`;

/** `DIR NAME OWN`: OWN is `any`, or the inode a directory with a git directory in it must have to be deleted. */
const REMOVE = `${OPEN_UP}${ENTER}
[ -e "$1" ] || [ -L "$1" ] || { echo 0 0; exit 0; }
enter "$1"; n=./$2; gone=./.fleetherd-gone-$2; own=$3
there() { [ -e "$1" ] || [ -L "$1" ]; }
clear() { for again in 1 2 3; do rm -rf -- "$1" 2>/dev/null; there "$1" || return 0; open_up "$1"; done; return 1; }
clear "$gone" # Of a run that was cut off.
there "$n" || { echo 0 0; exit 0; }
if [ -L "$n" ] || [ ! -d "$n" ]; then rm -f -- "$n" && echo 1 0; exit; fi
set -f; set -- $(ls -di -- "$n"); set +f
if [ "$own" != any ] && [ "$own" != "$1" ]; then
  g=$(find "$n" \\( -name '.[gG][iI][tT]' -o -name '.[gG][iI][tT][. :]*' -o -name '[gG][iI][tT]~[0-9]*' \\) -print 2>/dev/null | head -n 1)
  [ -n "$g" ] || g=$(find "$n" -name HEAD -exec sh -c 'd=\${1%/HEAD}; [ -e "$d/commondir" ] || { [ -d "$d/objects" ] && [ -d "$d/refs" ]; }' sh {} \\; -print 2>/dev/null | head -n 1)
  [ -z "$g" ] || { printf '%s\\n' "$g"; exit 96; }
fi
files=$(find "$n" ! -type d 2>/dev/null | wc -l); dirs=$(find "$n" -type d 2>/dev/null | wc -l)
# Under another name, whoever still swaps things in there by their path no longer finds them.
mv -- "$n" "$gone" && clear "$gone" || { there "$n" || mv -- "$gone" "$n"; find "$n" ! -type d 2>/dev/null | head -n 3; exit 95; }
echo $files $dirs
`;

/** `DIR NAME`: makes that directory, which must not be there yet, and prints its inode. */
const MAKE = `${ENTER}
mkdir -p -- "$1" && enter "$1" && mkdir -- "./$2" 2>/dev/null || exit 98
set -f; set -- $(ls -di -- "./$2"); echo "$1"
`;

/** `FROM-DIR FROM-NAME TO-DIR TO-NAME`: a second name for a file, or a copy where the file system has no such thing. */
const LINK = `${ENTER}
enter "$1"; [ -f "./$2" ] && [ ! -L "./$2" ] || exit 98
enter "$3"; [ ! -d "./$4" ] || [ -L "./$4" ] || exit 98
t=.$4.part-$$
{ ln -- "$1/$2" "./$t" 2>/dev/null || cp -p -- "$1/$2" "./$t"; } && [ ! -L "./$t" ] && rm -f -- "./$4" && mv -- "./$t" "./$4" || { rm -f -- "./$t"; exit 1; }
`;

export type TreeRemoval =
  | { readonly kind: 'removed'; readonly files: number; readonly dirs: number }
  | { readonly kind: 'none' }
  /** The way there leads elsewhere, or nowhere. */
  | { readonly kind: 'moved' }
  | { readonly kind: 'git'; readonly at: string }
  | { readonly kind: 'left'; readonly some: string };

const LONG_MS = 30 * 60_000;

/**
 * Deletes what is at `target`, a path with its links followed: a link as the link it is. With a git directory in it, only
 * `own`: any, or the directory of that inode.
 */
export async function removeTree(ws: Workspace, target: string, own: 'any' | { readonly inode: string | undefined }): Promise<TreeRemoval> {
  if (ws.host === 'local' && process.platform === 'win32') {
    if (!fs.lstatSync(target, { throwIfNoEntry: false })) return { kind: 'none' };
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3 });
    return { kind: 'removed', files: 0, dirs: 0 };
  }
  const P = path.posix;
  const inode = own === 'any' ? 'any' : own.inode ?? 'none';
  const res = await ws.run(['sh', '-c', REMOVE, 'fleetherd', P.dirname(target), P.basename(target), inode], { cwd: '/', timeoutMs: LONG_MS });
  const said = res.output.toString('utf8').trim();
  if (res.code === 97) return { kind: 'moved' };
  if (res.code === 96) return { kind: 'git', at: said };
  if (res.code === 95) return { kind: 'left', some: said };
  const [files, dirs] = said.split(/\s+/).map(Number);
  if (res.code !== 0 || files === undefined || dirs === undefined || Number.isNaN(files + dirs)) {
    throw new Error(`could not delete ${target}: ${res.spawnError ?? (res.timedOut ? 'it took too long' : res.stderr.trim() || `exit ${res.code}`)}`);
  }
  return files + dirs === 0 ? { kind: 'none' } : { kind: 'removed', files, dirs };
}

/** Makes a directory that was not there, and those above it; its inode, or undefined when something is there already or it could not be made. */
export async function makeTree(ws: Workspace, target: string): Promise<string | undefined> {
  if (ws.host === 'local' && process.platform === 'win32') return undefined;
  const res = await ws.run(['sh', '-c', MAKE, 'fleetherd', path.posix.dirname(target), path.posix.basename(target)], { cwd: '/', timeoutMs: 10_000 });
  const inode = res.output.toString('utf8').trim();
  return res.code === 0 && /^\d+$/.test(inode) ? inode : undefined;
}

/** Puts the file at `from` at `to` as well, both paths with their links followed. False when either leads elsewhere by now, or is no file. */
export async function linkFile(ws: Workspace, from: string, to: string): Promise<boolean> {
  if (ws.host === 'local' && process.platform === 'win32') {
    if (!fs.lstatSync(from).isFile()) return false;
    await fs.promises.rm(to, { force: true });
    await fs.promises.link(from, to).catch(() => fs.promises.copyFile(from, to));
    return true;
  }
  const P = path.posix;
  const res = await ws.run(['sh', '-c', LINK, 'fleetherd', P.dirname(from), P.basename(from), P.dirname(to), P.basename(to)], { cwd: '/', timeoutMs: LONG_MS });
  if (res.code === 97 || res.code === 98) return false;
  if (res.code !== 0) throw new Error(`could not put ${from} at ${to}: ${res.spawnError ?? (res.timedOut ? 'it took too long' : res.stderr.trim() || `exit ${res.code}`)}`);
  return true;
}
