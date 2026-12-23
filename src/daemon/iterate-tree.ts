/**
 * What stands in one of an iteration's copies (iterate-git.ts): a commit, what was installed for it, and
 * nothing else. The scripts here clear away the rest, on whichever machine the copy is.
 *
 * What an install left is on record in three files beside the copy: `<copy>.deps` holds what it was
 * installed for, written last, `.deps.roots` where it is and `.deps.list` every name in it. It is kept
 * for another commit only while each of those is there as it was: what was added goes, and for anything
 * else the whole of it is installed again. Told by the time a file last changed (its ctime), which
 * nothing that writes into it can set back.
 */

/** Files that say what an install brings, wherever in the project they are. */
const LOCK_FILES = [
  ...['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'],
  ...['go.sum', 'Cargo.lock', 'uv.lock', 'poetry.lock'],
];
const MANIFESTS = [
  ...LOCK_FILES,
  ...['package.json', 'pnpm-workspace.yaml', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnpmfile.cjs', '.yarn/**', 'patches/**'],
  ...['*requirements*', '*requirements*/**', '*constraints*', '.nvmrc', '.node-version', '.python-version', '.tool-versions'],
];
const anywhere = (files: readonly string[]): string[] => files.map((f) => `:(glob)**/${f}`);
export const LOCK_SPECS = anywhere(LOCK_FILES);
export const MANIFEST_SPECS = anywhere(MANIFESTS);

/** The words of a command that are neither options nor what one of `takes` is given. */
function operands(words: readonly string[], takes: RegExp): string[] {
  return words.filter((w, i) => !w.startsWith('-') && !takes.test(words[i - 1] ?? ''));
}
const NPM_TAKES = /^(?:--(?:prefix|dir|cwd|filter|workspace|omit|include|cache|registry|loglevel)|-[CFw])$/;
const PIP_TAKES = /^(?:--(?:requirement|constraint|index-url|extra-index-url|find-links)|-[rcif])$/;
const PACKAGE = /^[A-Za-z][\w.-]*(?:\[[\w,.-]+\])?(?:==[\w.*+!-]+)?$/;

function installs(step: string): boolean {
  if (/[|&<>()`$]/.test(step)) return false;
  const words = step.replace(/^(?:\w+=\S*\s+)+/, '').split(/\s+/);
  const tool = words[0]!.replace(/^.*\//, '');
  const rest = words.slice(1);
  if (/^(?:npm|pnpm|yarn|bun)$/.test(tool)) {
    const [what, ...more] = operands(rest, NPM_TAKES);
    return more.length === 0 && (what === undefined ? step === 'yarn' : /^(?:ci|clean-install|install|i)$/.test(what));
  }
  if (tool === 'cd' || tool === 'corepack') return true;
  if (tool === 'source' || tool === '.') return /\/bin\/activate$/.test(rest[0] ?? '');
  const module = /^python[\d.]*$/.test(tool) && rest[0] === '-m' ? rest[1] : undefined;
  if (module === 'venv') return true;
  if (module === 'pip') return pip(rest.slice(2));
  return /^pip[\d.]*$/.test(tool) && pip(rest);
}

/** From an index, or as a file says that is known to be one (MANIFESTS). */
function pip([what, ...rest]: readonly string[]): boolean {
  if (what !== 'install' || rest.some((w) => /^(?:-e|--editable)/.test(w))) return false;
  const lists = rest.flatMap((w, i) => (/^(?:-[rc]|--requirement|--constraint)$/.test(rest[i - 1] ?? '') ? [w] : (/^(?:-[rc]|--(?:requirement|constraint)=)(.+)$/.exec(w)?.slice(1) ?? [])));
  return lists.every((f) => /requirements|constraints/.test(f)) && operands(rest, PIP_TAKES).every((w) => PACKAGE.test(w));
}

/**
 * Whether a setup command does nothing but install what the project's own files name, so that what it
 * leaves is the same for every commit with the same ones. In doubt it is not: `pip install .` copies the
 * project's code, `npm ci && npm run build` builds it, and either is run for every commit.
 */
export function installsOnly(setup: string): boolean {
  const steps = setup.split(/&&|;|\n/).map((s) => s.trim()).filter(Boolean);
  return steps.length > 0 && steps.every(installs);
}

/** In a package.json: scripts of the project's that an install runs, and a directory it copies in. */
export const OWN_SCRIPTS = '"((pre|post)?(install|prepare)|prepublish)"[[:space:]]*:';
export const OWN_FILES = '"file:';
/** In a requirements file: the project itself. */
export const OWN_PACKAGE = '^[[:space:]]*(-e|--editable|\\.|file:)';

/** The exit code of GUARD for what is no copy. */
export const NOT_OWN = 97;

/**
 * `own COPY`: whether it, its .git and all that is written to in there are its own. An agent can have made any
 * of these a link to the person's repository. Links in `hooks` are only read, and many a project's setup makes them.
 */
const OWN = `
own() {
  for d in "$1" "$1/.git"; do
    [ -d "$d" ] && [ ! -L "$d" ] || { echo "$d is no directory of its own" >&2; return 1; }
  done
  [ ! -e "$1/.git/commondir" ] || { echo "$1/.git leads on to another repository" >&2; return 1; }
  links=$(find "$1/.git" \\( -path '*/.git/hooks' -o -path '*/.git/modules/*/hooks' -o -path '*/.git/objects/??' \\) -prune -o -type l -print 2>/dev/null) || [ $? -eq 1 ] || exit 126
  [ -z "$links" ] || { echo "links lead out of it: $links" >&2; return 1; }
}
`;

/** Runs a command that reads or writes COPY, once that is certain to be one. */
export const GUARD = `${OWN}
own "$1" || exit ${NOT_OWN}
shift; exec "$@"
`;

/** Prints why this is no finished copy, `none` where there is nothing, and nothing when all is well. */
export const FIT = `${OWN}
[ -e "$1" ] || [ -L "$1" ] || { echo none; exit 0; }
own "$1" 2>&1 || exit 0
[ -f "$1/.git/fleetherd-copy" ] || echo "it was never finished"
`;

/**
 * What an agent ran can leave directories nobody may write in (Go's module cache is one), and neither
 * rm nor git gets past those. Directories only: a copy's object files are hard links to the project's own.
 */
const OPEN_UP = `
open_up() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 0
  find "$1" -type d \\( ! -perm -500 -exec chmod u+rwx {} \\; -o ! -perm -700 -exec chmod u+rwx {} + \\) 2>/dev/null
  return 0
}
`;

/** `aside PATH`: a name of its own for what is there, in the same directory, where nothing in it is needed to move it. */
const ASIDE = `
there() { [ -e "$1" ] || [ -L "$1" ]; }
aside() {
  n=1; while there "$1.old-$n"; do n=$((n+1)); done
  mv "$1" "$1.old-$n"
}
`;

/**
 * Deletes each of these as far as it can be: files of another user's, as a container run as root leaves them,
 * cannot. Such a rest is put aside, so that its place is free, and the names of all rests are printed.
 */
export const CLEAR = `${OPEN_UP}${ASIDE}
for p; do
  there "$p" || continue
  open_up "$p"; rm -rf "$p" 2>/dev/null
  there "$p" || continue
  case \${p##*/} in *.old-*) printf '%s\\n' "$p" ;; *) aside "$p" && printf '%s\\n' "$p.old-$n" || exit 1 ;; esac
done
`;

/** Deletes each of these directories and prints what is still there after that, the first of it. */
export const DELETE = `${OPEN_UP}
for p; do
  open_up "$p"; rm -rf "$p" 2>/dev/null
  [ -e "$p" ] || continue
  find "$p" ! -type d 2>/dev/null | head -n 5
  [ -n "$(find "$p" ! -type d 2>/dev/null | head -n 1)" ] || printf '%s\\n' "$p"
done
`;

/**
 * Makes a repository that is given up readable enough to fetch from: with the configuration of a sound one,
 * on a commit that is there, and without references that lead nowhere.
 */
export const SALVAGE = `
old=$1; good=$2; at=$3
cat "$good/config" > "$old/config" 2>/dev/null
printf '%s\\n' "$at" > "$old/HEAD" 2>/dev/null
git --git-dir="$old" for-each-ref >/dev/null 2>&1 || rm -f "$old/packed-refs"
find "$old/refs" -type f -print | while IFS= read -r f; do
  git --git-dir="$old" cat-file -e "$(cat "$f")^{commit}" 2>/dev/null || rm -f "$f"
done
exit 0
`;

/** Puts a new copy in the place of the old one, which is put aside whole. Prints all that were ever put aside. */
export const SWAP = `${ASIDE}
rm -rf "$1.deps" "$1.deps".*
if there "$1"; then aside "$1" || exit 1; fi
mv "$2" "$1" || exit 1
for p in "$1".old-*; do ! there "$p" || printf '%s\\n' "$p"; done
`;

/** Copies of this name that were put aside, and the one there is: what of their own they have is still wanted. */
export const OLD_ONES = `${OWN}
for p in "$1" "$1".old-*; do if own "$p" 2>/dev/null; then printf '%s\\n' "$p"; fi; done
`;

/**
 * Drop the locks and half-done operations left in a copy's repository, once what left them has been ended,
 * and its index: a file marked there as unchanged, or as not wanted, would be left as it is.
 *
 * Working trees an agent added to the repository are dropped from it: git moves no branch one of them
 * has checked out. What was committed in one is still to be known afterwards (`madeIn`), so its reflog stays.
 */
export const SETTLE = `${OPEN_UP}
copy=$1; git=$2
open_up "$copy"
find "$git" -path "$git/objects" -prune -o -name '*.lock' ! -type d -exec rm -f {} + || exit 1
rm -f "$git"/index "$git"/MERGE_HEAD "$git"/MERGE_MODE "$git"/MERGE_MSG "$git"/CHERRY_PICK_HEAD "$git"/REVERT_HEAD "$git"/BISECT_*
rm -rf "$git"/rebase-merge "$git"/rebase-apply "$git"/sequencer
[ -d "$git"/worktrees ] || exit 0
for w in "$git"/worktrees/*/; do
  cat "$w/logs/HEAD" >> "$git"/logs/HEAD 2>/dev/null
  tree=$(cat "$w/gitdir" 2>/dev/null)
  case $tree in
    */../*) ;;
    "$copy"/*/.git) open_up "\${tree%/.git}"; rm -rf "\${tree%/.git}" ;;
  esac
done
rm -rf "$git"/worktrees
`;

/**
 * `cp -a` keeps a link as a link, and a shared directory of dependencies is what must not happen: npm ci in
 * a copy would empty the person's. What tools keep in there is about the person's own files, and is left out.
 */
export const COPY_DEPS = `
mkdir -p "$TO" || exit 1
set --
for e in "$FROM"/* "$FROM"/.[!.]*; do
  case \${e##*/} in .cache|.tmp|.vite*|.vitest*) continue ;; esac
  if [ -e "$e" ] || [ -L "$e" ]; then set -- "$@" "$e"; fi
done
[ $# -gt 0 ] || exit 0
cp -a --reflink=auto "$@" "$TO/" 2>/dev/null || { rm -rf "$TO" && mkdir -p "$TO" && cp -a "$@" "$TO/"; }
`;

/** `untracked FILE`: every name in the copy that is not the commit's, a directory with a slash. Fails on one that would not fit on a line. */
const UNTRACKED = `
LC_ALL=C; export LC_ALL
copy=$1; git=$2; deps=$3; key=$4
cd "$copy" || exit 1
none() { grep "$@"; [ $? -eq 1 ]; }
g() { git --git-dir="$git" --work-tree="$copy" -c core.quotePath=false -c core.fsmonitor=false "$@"; }
untracked() {
  g ls-files -o --directory > "$1.roots" || return 1
  none -q '^"' "$1.roots" || return 1
  while IFS= read -r p; do
    find "./\${p%/}" -type d -exec printf '%s/\\n' {} + -o -print || return 1
  done < "$1.roots" > "$1.part"
  [ -s "$1.part" ] || [ ! -s "$1.roots" ] || return 1
  none -qv '^\\./.' "$1.part" && none -qE '/\\.\\.?(/|$)' "$1.part" && sort "$1.part" > "$1.list"
}
`;

/** Prints \`same\` when what was installed for this key is there as it was, once everything else is gone. */
export const KEEP = `${UNTRACKED}
[ "$(cat "$deps" 2>/dev/null)" = "$key" ] && [ -f "$deps.list" ] && [ -f "$deps.roots" ] || exit 0
now=$deps.now
trap 'rm -f "$now" "$now".*' EXIT
untracked "$now" || exit 0
comm -13 "$deps.list" "$now.list" > "$now.new" || exit 0
awk '{ up = $0; sub(/\\/$/, "", up); sub(/[^\\/]*$/, "", up); if (!(up in gone)) print; gone[$0] = 1 }' "$now.new" > "$now.part" || exit 0
while IFS= read -r p; do rm -rf "\${p%/}" || exit 0; done < "$now.part"
# Another copy of a file that has several names (pnpm, uv) comes and goes without this one being touched.
while IFS= read -r p; do
  find "./\${p%/}" ! -type d -newercc "$deps" ! \\( -links +1 ! -newermc "$deps" \\) -print || exit 0
done < "$deps.roots" > "$now.part" 2>/dev/null
[ ! -s "$now.part" ] || exit 0
# The names once more: nothing of it is missing, and nothing is left beside it.
untracked "$now" && cmp -s "$deps.list" "$now.list" && echo same
exit 0
`;

/**
 * Puts on record what an install left, and undoes what it did to the commit's own files. What the project
 * does not ignore is ignored here: it is not the worker's to commit.
 */
export const RECORD = `${OPEN_UP}${UNTRACKED}
open_up "$copy"
g reset -q --hard || exit 1
mkdir -p "$git/info" && { printf '/node_modules\\n'; g ls-files -o --directory --exclude-per-directory=.gitignore | sed 's/[][\\\\*?!# ]/\\\\&/g; s/^/\\//'; } > "$git/info/exclude" || exit 1
untracked "$deps" || { rm -f "$deps".*; exit 0; }
rm -f "$deps.part"
printf %s "$key" > "$deps"
`;
