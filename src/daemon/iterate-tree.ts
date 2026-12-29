/**
 * The names of an iteration's copies, and the scripts that keep them (iterate-repo.ts), on whichever machine they are.
 *
 * `HOME/repo.git` is the repository, `HOME/<copy>` a working tree of it, and `repo.git/worktrees/fleetherd-<copy>`
 * what git keeps of that one: called so that no tree an agent adds, which git names after its directory, is taken for it.
 * `repo.git/fleetherd` is the same repository as the gateway goes by it, with a configuration that no agent's `git config`
 * writes to, and beside that `agents`, the configuration theirs begins with, `setup`, what the project's setup last made of
 * that, `mains`, every commit the project was seen at, and `around`, the agents' commits that were found there. A copy
 * that has a repository of its own in it is one of 3.117.0 or before.
 */

import { OPEN_UP } from './remove-tree.js';

export type CopyName = 'main' | 'merge' | 'work' | 'check';

/** The directory of a copy, beside the repository. Each line of jobs has a `work` and a `check`, the first by the plain name. */
export const copyDir = (name: CopyName, line = 1): string => (line > 1 && (name === 'work' || name === 'check') ? `${name}-${line}` : name);
/** Whether it is one that a worker or a checker begins in. */
export const begins = (copy: string): boolean => /^(?:work|check)/.test(copy);
/** The highest number a line of jobs has. */
export const LINES = 3;
/** All there can be. */
export const COPY_DIRS: readonly string[] = [
  ...new Set((['main', 'merge', 'work', 'check'] as const).flatMap((name) => Array.from({ length: LINES }, (_, i) => copyDir(name, i + 1)))),
];

/** The exit code of GUARD for what is none of an iteration's own. */
export const NOT_OWN = 97;

/** What `repo.git/fleetherd` has of the repository beside it; all else in there is the gateway's alone. */
const SHARED = 'refs objects logs worktrees info shallow packed-refs';

/**
 * Whether what git writes to is an iteration's own. An agent can have made any of it a link to the person's
 * repository, and `commondir`, a `.git` file or `alternates` lead there without one. Links in `hooks` are only
 * read, and many a project's setup makes them. Alternates are there where the person's repository has some.
 * What git keeps of a copy is looked at with that copy alone: the others, and all that is committed, are not lost with it.
 */
const OWN = `
no() { printf '%s\\n' "$*" >&2; return 1; }
unlinked() {
  links=$(find "$1" \\( -path "$1/hooks" -o -path '*/modules/*/hooks' -o -path "$1/objects/??" -o -path "$1/fleetherd" -o -path "$1/worktrees/fleetherd-*" \\) -prune -o -type l -print 2>/dev/null) || [ $? -eq 1 ] || exit 126
  [ -z "$links" ] || no "links lead out of it: $links"
}
dir_of_its_own() { [ -d "$1" ] && [ ! -L "$1" ] || no "$1 is no directory of its own"; }
place_of_its_own() { dir_of_its_own "$1" && unlinked "$1"; }
own_clone() {
  dir_of_its_own "$1" && dir_of_its_own "$1/.git" || return 1
  [ ! -e "$1/.git/commondir" ] || no "$1/.git leads on to another repository" || return 1
  unlinked "$1/.git" || return 1
  [ -f "$1/.git/fleetherd-copy" ] || no "$1 was never finished"
}
own_repo() {
  dir_of_its_own "$1" || return 1
  [ ! -e "$1/commondir" ] || no "$1 leads on to another repository" || return 1
  unlinked "$1" || return 1
  dir_of_its_own "$1/fleetherd" && [ -f "$1/fleetherd/config" ] || no "$1 was never finished" || return 1
  for l in config HEAD alternates agents mains around looked; do [ ! -L "$1/fleetherd/$l" ] || no "$1/fleetherd/$l is a link" || return 1; done
  for l in ${SHARED}; do
    [ "$1/fleetherd/$l" -ef "$1/$l" ] || { [ ! -e "$1/fleetherd/$l" ] && [ "$(readlink "$1/fleetherd/$l")" = "../$l" ]; } || no "$1/fleetherd/$l does not lead to $1/$l" || return 1
  done
  [ ! -e "$1/objects/info/alternates" ] && [ ! -e "$1/fleetherd/alternates" ] || cmp -s "$1/objects/info/alternates" "$1/fleetherd/alternates" || no "$1 has objects from elsewhere"
}
# Without another process: this comes before every command there is.
says() { [ -f "$1" ] && [ ! -L "$1" ] && IFS= read -r said < "$1" && [ "$said" = "$2" ]; }
`;

/** `at HOME COPY`: git's environment for that copy, or without one for the repository, once that is certain to be its own. */
const AT = `${OWN}
at() {
  repo=$1/repo.git; copy=$1/$2
  if [ -n "$2" ]; then
    dir_of_its_own "$copy" || return 1
    if [ -d "$copy/.git" ]; then
      own_clone "$copy" || return 1
      GIT_DIR=$copy/.git; GIT_WORK_TREE=$copy; export GIT_DIR GIT_WORK_TREE
      return 0
    fi
  fi
  own_repo "$repo" || return 1
  GIT_COMMON_DIR=$repo/fleetherd; export GIT_COMMON_DIR
  if [ -z "$2" ]; then GIT_DIR=$repo/fleetherd; export GIT_DIR; return 0; fi
  tree=$repo/worktrees/fleetherd-$2
  says "$copy/.git" "gitdir: $tree" || no "$copy/.git does not lead to $repo" || return 1
  place_of_its_own "$tree" || return 1
  says "$tree/commondir" ../.. || no "$tree does not lead to $repo" || return 1
  GIT_DIR=$tree; GIT_WORK_TREE=$copy; export GIT_DIR GIT_WORK_TREE
}
`;

/** `HOME COPY command…`: runs what reads or writes a copy, or with an empty name the repository. */
export const GUARD = `${AT}
at "$1" "$2" || exit ${NOT_OWN}
shift 2; exec "$@"
`;

/** `HOME COPY`: prints why there is no such copy, or repository, that is its own and finished; nothing when all is well. */
export const FIT = `${AT}
p=$1/\${2:-repo.git}
[ -e "$p" ] || [ -L "$p" ] || { echo none; exit 0; }
at "$1" "$2" 2>&1 || exit 0
`;

/** `HOME COPY…`: the ones among these that are clones of their own, as 3.117.0 and before had them, or had put aside. */
export const CLONES = `${OWN}
home=$1; shift
for c; do
  for p in "$home/$c" "$home/$c".old-*; do if [ -d "$p/.git" ] && own_clone "$p" 2>/dev/null; then printf '%s\\n' "\${p##*/}"; fi; done
done
`;

/** `HOME`: what was put aside there, or not finished. */
export const LEFT_OVER = `
for p in "$1"/*.old-* "$1"/*.part; do if [ -e "$p" ] || [ -L "$p" ]; then printf '%s\\n' "$p"; fi; done
`;

/**
 * `empty DIR KEEP`: deletes all there is in a directory but KEEP, from inside it: swapped for a link meanwhile, it is
 * still the one that is emptied. What is a link by now is not gone into.
 */
const EMPTIED = `
empty() (
  up=$(cd -P "\${1%/*}" && pwd -P) && cd -P "$1" && [ "$(pwd -P)" = "$up/\${1##*/}" ] || exit 1
  bad=0
  for p in ./* ./.[!.]* ./..?*; do [ "$p" = "./$2" ] || rm -rf "$p" 2>/dev/null || bad=1; done
  exit $bad
)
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
  [ ! -L "\${p%/*}" ] || { printf '%s\\n' "\${p%/*} is a link" >&2; exit 1; }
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
 * `REPO`: ends the making of a repository. The configuration the gateway goes by is written last: without it this is made
 * again. The agents' does not say that it is bare: with `extensions.worktreeConfig`, which git itself tells them to set,
 * that would go for every copy.
 */
export const FINISH = `
cd "$1" && mkdir -p refs logs worktrees info fleetherd || exit 1
: > logs/HEAD
[ -e packed-refs ] || : > packed-refs
printf 'ref: refs/heads/none\\n' > HEAD && cp HEAD fleetherd/HEAD || exit 1
for l in ${SHARED}; do ln -s "../$l" "fleetherd/$l" || exit 1; done
[ ! -f objects/info/alternates ] || cp objects/info/alternates fleetherd/alternates || exit 1
printf '\\n/node_modules\\n' >> info/exclude && cp config fleetherd/config.part || exit 1
git config --file config --unset core.bare; cp config fleetherd/agents && mv fleetherd/config.part fleetherd/config
`;

/** `REPO`: those of the name that were put aside, the latest first, and this one after them. A link is none. */
export const OLD_ONES = `
for p in "$1" "$1".old-*; do if [ -d "$p" ] && [ ! -L "$p" ]; then printf '%s %s\\n' "\${p##*.old-}" "$p"; fi; done | sort -k 1,1nr | cut -d' ' -f2-
`;

/**
 * `OLD GOOD`: makes a repository that is given up readable enough to fetch from: whatever in it leads elsewhere is taken
 * out before anything is read, it has the configuration of a sound one, and no references that lead nowhere.
 */
export const SALVAGE = `
old=$1; good=$2
rm -rf "$old/commondir"
find "$old" \\( -path "$old/hooks" -o -path "$old/objects/??" -o -path "$old/fleetherd" \\) -prune -o -type l -exec rm -f {} + 2>/dev/null
if [ -f "$old/fleetherd/alternates" ] && [ ! -L "$old/fleetherd/alternates" ] && [ ! -L "$old/fleetherd" ]; then cp "$old/fleetherd/alternates" "$old/objects/info/alternates"; else rm -f "$old/objects/info/alternates"; fi 2>/dev/null
mkdir -p "$old/refs" "$old/objects" "$old/logs" "$old/worktrees"
cat "$good/config" > "$old/config" 2>/dev/null
printf 'ref: refs/heads/none\\n' > "$old/HEAD" 2>/dev/null
git --git-dir="$old" for-each-ref >/dev/null 2>&1 || rm -f "$old/packed-refs"
find "$old/refs" -type f -print | while IFS= read -r f; do
  git --git-dir="$old" cat-file -e "$(cat "$f")^{commit}" 2>/dev/null || rm -f "$f"
done
for f in mains around; do
  if [ -f "$old/fleetherd/$f" ] && [ ! -L "$old/fleetherd/$f" ] && [ ! -L "$old/fleetherd" ]; then cat "$old/fleetherd/$f" >> "$good/fleetherd/$f"; fi
done
[ ! -f "$old/info/exclude" ] || cat "$old/info/exclude" > "$good/info/exclude"
exit 0
`;

/** `NEW OLD flags…`: fetches what it can of the commits given, one by one, and prints the ones it got: one that is damaged costs only itself. */
export const ONE_BY_ONE = `
new=$1; old=$2; shift 2
while IFS= read -r c; do
  case $c in '^'*) continue ;; esac
  git --git-dir="$new" cat-file -e "$c^{commit}" 2>/dev/null && continue
  if git --git-dir="$new" "$@" "$old" "$c" >/dev/null 2>&1 </dev/null; then printf '%s\\n' "$c"; fi
done
exit 0
`;

/** `REPO NEW`: puts a new one in the place of the old, which is put aside whole. */
export const SWAP = `${ASIDE}
if there "$1"; then aside "$1" || exit 1; fi
mv "$2" "$1"
`;

/** `place HOME COPY COMMIT BRANCH`: what git keeps of a copy, made anew around its files as they are. Nothing is staged then, and the branch is optional. */
const PLACE = `
place() {
  p=$1/repo.git/worktrees/fleetherd-$2
  rm -rf "$1/$2/.git" && mkdir -p "$p/logs" && printf '%s\\n' "$1/$2/.git" > "$p/gitdir" && echo ../.. > "$p/commondir" && echo fleetherd > "$p/locked" && printf '%s\\n' "$3" > "$p/HEAD" && printf 'gitdir: %s\\n' "$p" > "$1/$2/.git" || return 1
  ( at "$1" "$2" && { [ -z "$4" ] || { git update-ref "refs/heads/$4" "$3" && git symbolic-ref HEAD "refs/heads/$4"; }; } && git read-tree HEAD ) || { rm -rf "$p"; return 1; }
}
`;

/**
 * `HOME OLD COPY…`: gives each copy that has none a place in the new repository, where it was in the old one: its files,
 * its branch and its commit are as its agent left them. One whose commit did not come along gets none.
 */
export const FOLLOW = `${AT}${PLACE}
home=$1; old=$2; shift 2
for c; do
  was=$old/worktrees/fleetherd-$c; tree=$home/repo.git/worktrees/fleetherd-$c
  dir_of_its_own "$home/$c" 2>/dev/null && place_of_its_own "$was" 2>/dev/null && [ ! -e "$tree" ] && says "$home/$c/.git" "gitdir: $tree" || continue
  head=$(cat "$was/HEAD" 2>/dev/null); branch=
  case $head in 'ref: refs/heads/'*) branch=\${head#ref: refs/heads/}; head=$(git --git-dir="$old" rev-parse -q --verify "refs/heads/$branch^{commit}") || head= ;; esac
  # Its own record says so too, where the branch is gone.
  [ -n "$head" ] || head=$(tail -n 1 "$was/logs/HEAD" 2>/dev/null | cut -d' ' -f2)
  [ -n "$head" ] && git --git-dir="$home/repo.git" cat-file -e "$head^{commit}" 2>/dev/null || continue
  place "$home" "$c" "$head" "$branch" || continue
  [ ! -d "$was/modules" ] || mv "$was/modules" "$tree/modules"
  [ ! -f "$was/logs/HEAD" ] || cat "$was/logs/HEAD" >> "$tree/logs/HEAD"
done
exit 0
`;

/**
 * `HOME COPY COMMIT BRANCH`: gives a copy its place again at the commit it was last known at, when nothing of that is left.
 * What was committed on top is then in its files, not committed. Prints `clone` for one of an older version, which is left alone.
 */
export const HOLD = `${AT}${PLACE}
dir_of_its_own "$1/$2" || exit 1
[ ! -e "$1/$2/.git/fleetherd-copy" ] || { echo clone; exit 0; }
tree=$1/repo.git/worktrees/fleetherd-$2
place_of_its_own "$tree" 2>/dev/null && cat "$tree/logs/HEAD" >> "$1/repo.git/logs/HEAD" 2>/dev/null
rm -rf "$tree" && place "$1" "$2" "$3" "$4"
`;

/**
 * What was committed in here, for `rev-list --stdin`: all that any reference or record of git's own names, but the
 * gateway's merges, and with a `^` all the project was seen at. A copy stands at a commit of the person's for as long as they
 * like, who may take it back and make it anew. Runs behind GUARD, or with a repository given up.
 */
export const MADE = `
r=\${GIT_COMMON_DIR:-$GIT_DIR}
for f in "$r/mains" "$r/fleetherd/mains"; do [ ! -f "$f" ] || sort -u "$f" | sed 's/^/^/'; done
{
  git for-each-ref --format='%(refname) %(objectname)' | sed -n '/^refs\\/iterate\\/\\(main\\|landing\\) /d; s/.* //p'
  find -H "$r/logs/" "$r/worktrees/" \\( -path '*/logs/refs/iterate' -o -path '*/worktrees/fleetherd-merge' -o -path '*/worktrees/*/modules' \\) -prune -o -type f \\( -path '*/logs/*' -o -name HEAD \\) -print | while IFS= read -r f; do
    case $f in */logs/*) cut -d' ' -f2 "$f" ;; *) cat "$f" ;; esac
  done
  [ ! -f "$r/HEAD" ] || cat "$r/HEAD"
} 2>/dev/null | grep -xE '[0-9a-f]{40}|[0-9a-f]{64}' | grep -vxE '0+' | sort -u
exit 0
`;

/** `COMMIT`, behind GUARD: the project's latest commit, as `refs/iterate/main`, and on record as the project's. */
export const MAIN = `
git -c core.hooksPath=/dev/null update-ref refs/iterate/main "$1" || exit 1
f=$GIT_COMMON_DIR/mains
[ -z "$GIT_COMMON_DIR" ] || [ "$(tail -n 1 "$f" 2>/dev/null)" = "$1" ] || printf '%s\\n' "$1" >> "$f"
`;

/** Behind GUARD: puts commits, one a line, on record as an agent's though the project has them, or prints those that are. */
export const AROUND = `
f=$GIT_COMMON_DIR/around
case $1 in add) cat >> "$f" ;; *) [ ! -f "$f" ] || sort -u "$f" ;; esac
`;

/** `COMMIT`, behind GUARD: whether all of it can be read here, and the references, as whoever fetches it does. */
export const SOUND = `
git for-each-ref --format='%(objecttype)' >/dev/null && printf '%s\\n^refs/iterate/main\\n' "$1" | git pack-objects --revs --stdout -q >/dev/null
`;

/** Puts commits, one a line, on record as made here: their branches and trees are going, and one may still turn up in the project. */
export const NOTE = `
r=\${GIT_COMMON_DIR:-$GIT_DIR}; now=$(date +%s)
while IFS= read -r c; do printf '%s %s fleetherd <fleetherd@localhost> %s +0000\\tkept\\n' "$(printf %s "$c" | tr '0-9a-f' 0)" "$c" "$now"; done >> "$r/logs/HEAD"
`;

/**
 * `HOME COPY ALONE FRESH`: what stands in the way of the next use of a copy goes from the repository. Agents may be at
 * work in the others. So a lock only goes when nobody took it for two seconds, since git holds none for that long, and
 * that is told by its time: the next one of that name gets the same inode. A working tree an agent added only goes when
 * nobody is at work (`ALONE` is 1) who may have it, or when its files are gone or in this copy. What was committed in it
 * stays on record. `FRESH` is 1 where a worker or a checker begins: the settings and hooks are as the repository was made
 * with, and the setup that runs next puts the project's there again. While somebody is at work they are as the setup
 * before that one left them: that agent goes by them, and an install can take long, or fail.
 */
export const SETTLE = `
home=$1; copy=$2; alone=$3; fresh=$4; repo=$home/repo.git
looked=$repo/fleetherd/looked; made=$repo/fleetherd/setup; config=$repo/fleetherd/agents
locks() { find "$repo" \\( -path "$repo/objects" -o -path "$repo/worktrees" -o -path "$repo/fleetherd" \\) -prune -o -name '*.lock' ! -type d "$@" 2>/dev/null; }
[ -z "$(locks -print)" ] || { : > "$looked" && sleep 2 && locks ! -newer "$looked" -exec rm -f {} +; }
if [ "$fresh" = 1 ]; then
  rm -rf "$repo/hooks.new" "$repo/config.worktree"
  if [ "$alone" != 1 ] && [ -d "$made/hooks" ] && git config --file "$made/config" --list >/dev/null 2>&1; then
    config=$made/config; cp -RP "$made/hooks" "$repo/hooks.new"
  else mkdir "$repo/hooks.new" && rm -f "$repo/info/attributes"; fi && rm -rf "$repo/hooks" && mv "$repo/hooks.new" "$repo/hooks" || exit 1
  cmp -s "$repo/config" "$config"
else git config --file "$repo/config" --list >/dev/null 2>&1; fi ||
  { cp "$config" "$repo/config.new" && mv "$repo/config.new" "$repo/config"; } || exit 1
[ -s "$repo/HEAD" ] || cp "$repo/fleetherd/HEAD" "$repo/HEAD" || exit 1
here=$(cd "$home/$copy" 2>/dev/null && pwd -P) || here=/dev/null
for w in "$repo"/worktrees/*/; do
  w=\${w%/}
  case $w in */worktrees/fleetherd-*|*/worktrees/'*') continue ;; esac
  if [ "$alone" != 1 ]; then
    tree=$(cat "$w/gitdir" 2>/dev/null); tree=$(cd "$w" && cd "\${tree%/.git}" 2>/dev/null && pwd -P)
    case $tree/ in /|"$here"/*) ;; *) continue ;; esac
  fi
  cat "$w/logs/HEAD" >> "$repo/logs/HEAD" 2>/dev/null
  rm -rf "$w" || exit 1
done
exit 0
`;

/**
 * `HOME COPY COMMIT`: an empty copy, at that commit on no branch, whatever is there: all in it is deleted, and what git
 * kept of it is written anew. Not `git clean`, which does not look into a submodule. The directory stays the same one
 * for whoever sits in it, unless something in it cannot be deleted: then it is put aside, and that name is printed.
 * What was fetched of submodules is kept.
 */
export const TAKE = `${OWN}${OPEN_UP}${EMPTIED}${ASIDE}
[ ! -L "$1" ] || { printf '%s\\n' "$1 is a link" >&2; exit 1; }
copy=$1/$2; tree=$1/repo.git/worktrees/fleetherd-$2; logs=$1/repo.git/logs
if there "$copy"; then
  rest=1
  if [ -d "$copy" ] && [ ! -L "$copy" ]; then
    open_up "$copy"; empty "$copy" && rest=
  fi
  [ -z "$rest" ] || { aside "$copy" && printf '%s\\n' "$copy.old-$n"; } || exit 1
fi
place_of_its_own "$tree" 2>/dev/null || rm -rf "$tree" || exit 1
if [ -d "$tree" ]; then
  open_up "$tree"
  [ "$2" = merge ] || cat "$tree/logs/HEAD" >> "$logs/HEAD" 2>/dev/null
  for p in "$tree"/* "$tree"/.[!.]*; do [ "$p" = "$tree/modules" ] || rm -rf "$p" || exit 1; done
  [ ! -d "$tree/modules" ] || find "$tree/modules" -name '*.lock' ! -type d -exec rm -f {} + || exit 1
fi
mkdir -p "$copy" "$tree" || exit 1
printf '%s\\n' "$copy/.git" > "$tree/gitdir" && echo ../.. > "$tree/commondir" && echo fleetherd > "$tree/locked" && printf '%s\\n' "$3" > "$tree/HEAD" && printf 'gitdir: %s\\n' "$tree" > "$copy/.git"
`;

/** Behind GUARD in a copy: its half-done operations go, and its index: a file marked there as unchanged, or as not wanted, would be left as it is. */
export const STILL = `${OPEN_UP}
open_up "$GIT_WORK_TREE"
find "$GIT_DIR" -name '*.lock' ! -type d -exec rm -f {} + || exit 1
rm -f "$GIT_DIR"/index "$GIT_DIR"/MERGE_HEAD "$GIT_DIR"/MERGE_MODE "$GIT_DIR"/MERGE_MSG "$GIT_DIR"/CHERRY_PICK_HEAD "$GIT_DIR"/REVERT_HEAD "$GIT_DIR"/BISECT_*
rm -rf "$GIT_DIR"/rebase-merge "$GIT_DIR"/rebase-apply "$GIT_DIR"/sequencer
`;

/**
 * `BRANCH COMMIT`, behind GUARD: moves a branch. Whoever has it checked out keeps the commit they are at, on no
 * branch: moved under them, all that is new would look like changes of theirs, and git has a branch in one tree only. Their
 * HEAD is written as git does it, holding its lock: they may be committing there, or on their way to another branch. One that
 * is still held after three seconds is left over.
 */
export const MOVE = `
b=refs/heads/$1; r=\${GIT_COMMON_DIR:-$GIT_DIR}
g() { git -c core.hooksPath=/dev/null "$@"; }
on() { [ "$(cat "$1" 2>/dev/null)" = "ref: $b" ]; }
for h in "$GIT_DIR/HEAD" "$r"/worktrees/*/HEAD; do
  [ ! -L "\${h%/HEAD}" ] && [ ! -L "$h" ] && on "$h" || continue
  n=0; until ( set -C; : > "$h.lock" ) 2>/dev/null; do n=$((n+1)); [ $n -le 5 ] || exit 1; [ $n -ne 4 ] || rm -f "$h.lock"; sleep 1; done
  if on "$h" && at=$(g rev-parse -q --verify "$b^{commit}") && printf '%s\\n' "$at" > "$h.lock"; then mv "$h.lock" "$h" || exit 1; else rm -f "$h.lock"; fi
done
g update-ref "$b" "$2" 2>/dev/null || { rm -f "$r/$b" 2>/dev/null; g update-ref "$b" "$2"; }
`;

/** Behind GUARD in a copy: deletes what git ignores there, its dependencies above all. The code stays, and what nobody committed. */
export const LEAVE = `${OPEN_UP}
open_up "$GIT_WORK_TREE"
# Not \`git clean\`, which goes by path: a directory swapped for a link while it runs would be emptied behind it.
cd "$GIT_WORK_TREE" && git -c core.fsmonitor=false ls-files -z -o -i --exclude-standard --directory | xargs -0 rm -rf --
`;

/** `HOME COPY`: what git keeps of a copy goes from the repository, before the copy itself: its line is one there is no more. What was committed in it stays on record. */
export const DROP = `${OWN}${OPEN_UP}
repo=$1/repo.git; tree=$repo/worktrees/fleetherd-$2; x=$repo/info/exclude
own_repo "$repo" 2>/dev/null || exit 0
if place_of_its_own "$tree" 2>/dev/null; then cat "$tree/logs/HEAD" >> "$repo/logs/HEAD" 2>/dev/null; open_up "$tree"; fi
rm -rf "$tree" || exit 1
[ ! -f "$x" ] || { sed "/^# $2 {\$/,/^# }\$/d" "$x" > "$x.new" && mv "$x.new" "$x"; }
`;

/** Behind GUARD in a copy: deletes all there is in it but its place in the repository. */
export const EMPTY = `${OPEN_UP}${EMPTIED}
open_up "$GIT_WORK_TREE"
empty "$GIT_WORK_TREE" .git
`;

/**
 * `cp -a` keeps a link as a link, and a shared directory of dependencies is what must not happen: npm ci in
 * a copy would empty the person's. What tools keep in there is about the person's own files, and is left out.
 */
export const COPY_DEPS = `
[ ! -L "$TO" ] || exit 0 # The commit's own: what it leads to is somebody else's.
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
 * `COPY KEEP`, behind GUARD, after an install: what it did to the commit's own files is undone, and what it left beside
 * them that the project does not ignore is ignored here, not the worker's to commit. All copies go by one file for that,
 * in which each has its own part. With `KEEP` being 1 SETTLE goes by the settings and hooks there are now, while somebody
 * is at work.
 */
export const INSTALLED = `${OPEN_UP}
g() { git -c core.quotePath=false -c core.fsmonitor=false "$@"; }
open_up "$GIT_WORK_TREE"
g reset -q --hard || exit 1
x=$GIT_COMMON_DIR/info/exclude
{
  sed "/^# $1 {\\$/,/^# }\\$/d" "$x" 2>/dev/null
  printf '# %s {\\n' "$1"; g ls-files -o --directory --exclude-per-directory=.gitignore | sed 's/[][\\\\*?!# ]/\\\\&/g; s/^/\\//'; printf '# }\\n'
} > "$x.new" && mv "$x.new" "$x" || exit 1
[ "$2" = 1 ] || exit 0
made=$GIT_COMMON_DIR/setup; r=\${GIT_COMMON_DIR%/*}
rm -rf "$made" "$made.new"
[ -d "$r/hooks" ] || mkdir "$r/hooks"
mkdir "$made.new" && cp "$r/config" "$made.new/config" && cp -RP "$r/hooks" "$made.new/hooks" && mv "$made.new" "$made"
`;
