import fs from 'node:fs';
import path from 'node:path';
import type { Workspace } from '../workspace.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

/** What a path on a machine is, once every link on its way has been followed. */
export interface PathPlace {
  /** Where it leads, or would once it is made: a link to nothing counts for what it names. */
  readonly real: string;
  readonly kind: 'dir' | 'file' | 'other' | 'none';
  /** Whether it is a git directory or lies in one, whatever that one is called. */
  readonly inGitDir: boolean;
}

/** `follow`: what the path leads to. `entry`: the thing of that name itself, which may be a link. */
export type PathMode = 'follow' | 'entry';

const MAX_LINKS = 40;

/** What is at a path, or nothing where the system will not say, as `[ -d … ]` has it. */
function statOf(read: (p: string) => fs.Stats, p: string): fs.Stats | undefined {
  try {
    return read(p);
  } catch {
    return undefined;
  }
}
const isDir = (p: string): boolean => statOf(fs.statSync, p)?.isDirectory() === true;

/** A directory git takes for a repository: `.git`, a bare one, one of `--separate-git-dir`, a worktree's. */
function isGitDir(dir: string): boolean {
  const has = (name: string): boolean => statOf(fs.lstatSync, path.join(dir, name)) !== undefined;
  return has('HEAD') && (has('commondir') || (isDir(path.join(dir, 'objects')) && isDir(path.join(dir, 'refs'))));
}

function placeHere(raw: string, mode: PathMode): PathPlace | undefined {
  let cursor = mode === 'entry' ? path.dirname(raw) : raw;
  let tail = mode === 'entry' ? path.sep + path.basename(raw) : '';
  let base: string | undefined;
  for (let links = 0; base === undefined; ) {
    if (isDir(cursor)) {
      base = fs.realpathSync(cursor);
    } else if (statOf(fs.lstatSync, cursor)?.isSymbolicLink()) {
      if (++links > MAX_LINKS) return undefined;
      const to = fs.readlinkSync(cursor);
      cursor = path.isAbsolute(to) ? to : `${path.dirname(cursor)}${path.sep}${to}`;
    } else {
      tail = path.sep + path.basename(cursor) + tail;
      cursor = path.dirname(cursor);
    }
  }
  const whole = base + tail;
  if (whole.split(/[\\/]/).includes('..')) return undefined;
  const real = path.normalize(whole);
  const st = statOf(mode === 'entry' ? fs.lstatSync : fs.statSync, real);
  let inGitDir = false;
  for (let dir = real; !inGitDir; dir = path.dirname(dir)) {
    inGitDir = isGitDir(dir);
    if (dir === path.dirname(dir)) break;
  }
  return { real, kind: !st ? 'none' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other', inGitDir };
}

/**
 * The same, asked of a host's shell: `$1` is the mode, the rest are absolute paths. Three fields for each, ended by
 * NUL; an empty first one for a path that cannot be told. `workspace-paths.test.ts` holds the two against each other.
 */
const PLACES = `m=$1; shift
for p; do
  t=; n=0; f=
  if [ "$m" = entry ]; then t=/\${p##*/}; p=\${p%/*}; [ -n "$p" ] || p=/; fi
  while :; do
    if [ -d "$p" ]; then
      f=$(cd -P -- "$p" 2>/dev/null && pwd -P && echo x) && f=\${f%?x} && f=$f$t
      break
    elif [ -h "$p" ]; then
      n=$((n+1)); [ "$n" -le ${MAX_LINKS} ] || break
      l=$(readlink -- "$p" && echo x) || break
      l=\${l%?x}
      case $l in /*) p=$l ;; *) p=\${p%/*}/$l ;; esac
    else
      t=/\${p##*/}$t; p=\${p%/*}; [ -n "$p" ] || p=/
    fi
  done
  k=none; g=0
  if [ -n "$f" ]; then
    if [ "$m" = entry ] && [ -h "$f" ]; then k=other
    elif [ -d "$f" ]; then k=dir
    elif [ -f "$f" ]; then k=file
    elif [ -e "$f" ]; then k=other; fi
    d=$f
    while :; do
      if { [ -e "$d/HEAD" ] || [ -h "$d/HEAD" ]; } && { [ -e "$d/commondir" ] || [ -h "$d/commondir" ] || { [ -d "$d/objects" ] && [ -d "$d/refs" ]; }; }; then g=1; break; fi
      [ -n "$d" ] || break
      d=\${d%/*}
    done
  fi
  printf '%s\\000%s\\000%s\\000' "$f" "$k" "$g"
done`;

/** Where paths on a machine lead, all in one question. A path that cannot be told (a circle of links) is undefined. */
export async function placesOf(ws: Workspace, paths: readonly string[], mode: PathMode = 'follow'): Promise<Array<PathPlace | undefined>> {
  if (paths.length === 0) return [];
  if (ws.host === 'local') {
    return paths.map((p) => {
      try {
        return placeHere(p, mode);
      } catch {
        return undefined;
      }
    });
  }
  const res = await ws.run(['sh', '-c', PLACES, 'fleetherd', mode, ...paths], { cwd: '/', timeoutMs: 10_000 });
  const said = res.output.toString('utf8').split('\0');
  if (res.code !== 0 || said.length !== paths.length * 3 + 1) {
    throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, `host unreachable: "${ws.host}" did not say where a path leads`, {
      reason: 'host_unreachable',
      host: ws.host,
    });
  }
  return paths.map((_, i) => {
    const [whole, kind, git] = said.slice(i * 3, i * 3 + 3) as [string, PathPlace['kind'], string];
    if (!whole || whole.split('/').includes('..')) return undefined;
    return { real: path.posix.normalize(whole), kind, inGitDir: git === '1' };
  });
}

const LINKS = `cd -- "$1" || exit 1; for f in * .[!.]* ..?*; do if [ -h "./$f" ]; then printf '%s\\000' "$f"; fi; done`;

/** The names in a directory that are links. */
export async function linksIn(ws: Workspace, dir: string): Promise<ReadonlySet<string>> {
  if (ws.host === 'local') return new Set(fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isSymbolicLink()).map((e) => e.name));
  const res = await ws.run(['sh', '-c', LINKS, 'fleetherd', dir], { cwd: '/', timeoutMs: 30_000, maxBytes: 8 << 20 });
  if (res.code !== 0 || res.truncated) throw new Error(`could not tell the links in ${dir} on ${ws.host}`);
  return new Set(res.output.toString('utf8').split('\0').filter(Boolean));
}

/** `.git`, also as the file systems of other machines spell it: any case, a dot or space at its end, its short name, a stream of it, characters macOS leaves out. */
export function isGitName(name: string): boolean {
  const plain = name.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '').split(':')[0]!.toLowerCase().replace(/[. ]+$/, '');
  return plain === '.git' || /^git~\d+$/.test(plain);
}

export const namesGit = (p: string): boolean => p.split(/[\\/]/).some(isGitName);
