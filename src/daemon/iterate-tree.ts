/**
 * The scripts that put one of an iteration's copies (iterate-git.ts) back to a commit and nothing else,
 * on whichever machine the copy is.
 */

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
for w in "$git"/worktrees/*/; do cat "$w/logs/HEAD" >> "$git"/logs/HEAD 2>/dev/null; done
rm -rf "$git"/worktrees
`;

/** Deletes all there is in a copy but its repository. Not `git clean`, which does not look into a submodule. */
export const EMPTY = `
for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do
  [ "$p" = "$1/.git" ] || rm -rf "$p" || exit 1
done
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

/**
 * After an install: what it did to the commit's own files is undone, and what it left beside them that the
 * project does not ignore is ignored here, not the worker's to commit.
 */
export const INSTALLED = `${OPEN_UP}
copy=$1; git=$1/.git
g() { git --git-dir="$git" --work-tree="$copy" -c core.quotePath=false -c core.fsmonitor=false "$@"; }
open_up "$copy"
g reset -q --hard || exit 1
mkdir -p "$git/info" && { printf '/node_modules\\n'; g ls-files -o --directory --exclude-per-directory=.gitignore | sed 's/[][\\\\*?!# ]/\\\\&/g; s/^/\\//'; } > "$git/info/exclude"
`;
