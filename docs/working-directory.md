# Working directory (`/cd`)

English | [简体中文](zh-CN/working-directory.md)

`agents[].cwd` says which directory an agent starts in. `/cd` says which
directory *this conversation* works in, so one topic can be about one project and
the next about another without touching config.yaml.

The list is the agent's own `cwd` plus the directories one level inside it — no
second place to declare projects, and a new one appears in the menu by existing
on disk. The root is always offered, so a conversation can get back out.

```
/cd                →  a button menu of the projects under the root
/cd shop-api       →  move there by substring, on every platform
```

By default, projects are listed in alphabetical order (`workdir.sort: name`).
Setting `workdir.sort: frecency` (or `workdirSort: frecency`) orders the menu by
the directories you actually use — a project's rank is how often it has been
chosen, with each past choice discounted by how long ago it was (a fortnight
half-life). A plain counter would leave last quarter's project on top forever; a
plain "most recent" would let one curious click displace the project you have
lived in all month. Anything never chosen keeps its alphabetical place, and the
root stays first as the way back out. This is remembered per machine, not per
conversation, so a brand-new topic gets the benefit of it immediately.

A page holds as many directories as the platform can carry — twelve on Telegram,
Discord and Slack, which is one page for a typical workspace, and 24 in the web UI,
which lays the menu out as a grid — so choosing is usually a tap rather than a page
turn.

The web UI's folder list — on a new topic, and under `/cd` — sorts by name the way
an index reads: a Chinese name under the initial of its pinyin, and a name that
starts with neither a letter nor a Chinese character after Z. When the list is long
enough to scroll, a column of those initials runs down its right edge: click one, or
drag along it, to bring the first folder under it to the top — on a phone the letter
under your finger shows beside it — and typing in the filter leaves only the initials
still listed. With `workdir.sort: frecency` the list keeps its most-used order and
has no such column.

You are asked the question at the two moments it is free: a bare agent command
(`/cc`, `/oc`, `/agy`) in a conversation that has never run, and right after
`/new`. An **ongoing** conversation is never interrupted with it — including one
whose agent process was reclaimed while idle, which resumes where it left off.

Once a session has started, its working directory is **locked**: any open
directory picker closes automatically as soon as you send a message, and `/cd`
is refused until you run `/new` or open a new topic. That matches how harnesses
work — a session is pinned to the directory it was created in (ACP takes `cwd`
at `session/new`). Before the first message (or right after `/new`), tapping the
directory you are already in (marked ●) costs nothing, and picking another
records it per conversation so it survives restarts and `/new`, applying to
every agent that answers there.
