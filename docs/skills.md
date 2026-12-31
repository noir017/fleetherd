# Skills the gateway keeps

English | [简体中文](zh-CN/skills.md)

A managed skill is a skill the gateway stores itself and gives to every agent on every host —
Claude Code, Codex, OpenCode, Antigravity, CodeBuddy and AtomCode, local or remote — except a
[private agent](agents.md#private-agents), which is given none. An agent can
write one when you say "remember this as a skill", and every agent reads it from its next start.

```text
<config dir>/skills/                 (~/.config/fleetherd/skills/) — a git repository
  skills/
    deploy-check/
      SKILL.md                       the skill: frontmatter (name, description) + body
      references/                    optional: what the skill reads
      templates/
      scripts/
  archive/                           archived skills, whole and unmodified
<config dir>/skills-usage.json       source, created, last use, uses, agents, status, pin
<config dir>/skills-order.json       the skills' names by use, taken once a day
```

Every change is a commit, so a skill's history is the repository's log. Anything else in the
repository — a README, scripts of its own, `skills-alone/` — is left alone and is not delivered.

## The command

`fleetherd skills <action>` is a reverse command, so an agent finds it through the bundled
`fleetherd` skill and `fleetherd help skills`. It is gateway-wide: `--channel` does not apply.

| action | what it does |
|---|---|
| `search <what you need>` | up to five skills that fit, best first — how an agent finds a library skill |
| `show <name> [file] [--again] [--raw]` | one file (default `SKILL.md`, with the list of the skill's other files) and the version every `patch` must name |
| `list` | every skill, with tier, status, pin, uses, last use and the agents that used it |
| `categories` | how many skills, per category |
| `create <name> --description "<when to use it>" [--body <markdown>]` | a new skill |
| `patch <name> --version <v> --content <full SKILL.md>` | replace `SKILL.md`, only from the version read |
| `patch <name> --version <v> --replace <old> <new>` | change text that occurs exactly once in `SKILL.md`, only from the version read |
| `write-file <name> <path> --content <text>` | add or replace a file under `references/`, `templates/`, `scripts/` |
| `remove-file <name> <path>` | remove one of those files |
| `archive <name>` / `restore <name>` | move to `.archive/` and back |
| `pin <name>` / `unpin <name>` | keep a skill out of (or back in) the expiry check |
| `history <name>` | every recorded content change, newest first |
| `revert <name> <id>` | put the files from one change back, as a new change |

### Rules

- **Names** are lowercase words joined by hyphens (`a-z`, `0-9`), at most 64 characters. `fleetherd`
  and `super` are the bundled skills and cannot be reused.
- **`SKILL.md`** is at most 64 KB and must start with `---` frontmatter naming the skill and giving a
  non-empty one-line description. That is what a harness lists in its skill menu.
- **Extra files** go only in `references/`, `templates/` or `scripts/`, at most 1 MB each. A script
  is delivered executable; everything else is read-only.
- **Read before write.** `patch` carries the version `show` printed. If the skill changed in
  between, the patch is refused and says the current version — run `show` again, re-apply the edit,
  and patch with the new number. `write-file` and `remove-file` do not need a version; each still
  makes a new one.
- **Nothing is deleted.** `archive` moves a skill into `archive/`; `revert <name> <id>` puts back the
  files as they were just before commit `<id>` — the gateway's or a person's. Both are commits, and
  `revert` can itself be reverted.

## The repository

Without configuration the repository is local, under the config directory. Point it at a shared
one and the gateway keeps the two in step:

```yaml
skills:
  repo: ssh://git@git.example:22/you/agent-skills.git
  branch: main                     # optional; main by default
```

- **Fetched** every five minutes and before every write, so a `patch` is checked against the
  newest version — a person's commit refuses a stale edit exactly as another agent's would.
- **Pushed** after every write, while the turn that made it is still waiting. The author says who
  wrote it: `fleetherd` for an agent, `fleetherd-web` for the web UI's page. The commit's trailers
  name the agent and the conversation.
- **Edited by hand** like any repository: commit and push, and the gateway picks it up within five
  minutes. A hand-written skill that breaks the rules below is not delivered; `list` says why.
- **Unreachable**: a write still lands locally and is pushed later; the log says once when the
  repository stops answering and once when it answers again.
- **Both sides changed one file**: the repository's version wins. The gateway's commits are kept on
  a branch named `fleetherd-unpushed-<time>` and pushed there, and the log names it. Nothing is
  force-pushed.

An ssh URL is reached the way a [remote host](remote-hosts.md) is: the gateway's own key
(`<config dir>/ssh/id_ed25519`) and known_hosts (`<config dir>/ssh/known_hosts`), no ssh config of
the machine's, and strict host key checking — put the repository host's key in that known_hosts
first; the gateway never learns one. `identityFile` and `knownHostsFile` under `skills:` point
elsewhere. `fleetherd doctor` checks git and the repository. A `/reload` that changes `skills:`
takes effect at the next fetch.

The gateway needs `git` (the container image has it). The first start with this version moves an
old store into a repository as one commit and keeps the old directory as `skills.pre-git`.

## Resident and library

A skill is in one of two tiers, set in its own frontmatter:

```yaml
---
name: server-ops
description: Use when operating a build server — deploys, backups, log rotation.
metadata:
  fleetherd-resident: "true"        # absent: the library
  fleetherd-resident-agents: "gwt@laptop" # optional: resident only for these agents (exact id or bare id)
  fleetherd-category: "运维"
  fleetherd-hosts: "uniagent, buildbox"   # optional: only agents on these hosts get it
  fleetherd-harnesses: "claude, codex"    # optional: only these harnesses get it
---
```

- **Resident** skills are linked into every harness's skill directory, so every agent sees their
  name and description on every request. That is why the description is held to **120
  characters** — written as "Use when …" — and why only a person makes a skill resident: the web
  UI's **Resident** / **Library** switch, or a commit. A `patch` from an agent that changes
  `fleetherd-resident` is refused.
- **Agent-scoped resident (`fleetherd-resident-agents`)** makes a library skill resident only for
  the listed agents while keeping it in the library for everyone else. Each entry matches either
  an exact agent id (such as `gwt@laptop`, targeting one pod) or a bare id without `@host` (such
  as `gwt`, targeting every pod's `gwt`). The same 120-character description limit applies, and the
  web UI skill editor exposes it under **Resident for**.
- **Library** skills are everything else. They are delivered to every host like a resident one but
  linked nowhere, so they cost no context until an agent looks one up with the `skills` tool. A
  skill an agent creates starts here.
- **Category** groups skills on the web UI's page and in `categories`. The `skills` tool's
  description ends with the library skills that reach that agent, the most used first (`In the
  library: deploy-check, siyuan-notes, email-reader.`), which is what tells an agent there is
  something worth a `show` before it starts. Past 80 names the rest are a number at the end
  (`…, +12 more, search.`), so a large library does not grow every request. The bundled
  `fleetherd` skill's description ends with the same line, because Codex, OpenCode, Antigravity and
  CodeBuddy list their skills before the first turn but not a tool's description — see
  [how it reaches an agent](#how-it-reaches-an-agent).
  **Hosts** and **harnesses** (a host is a `hosts:` id,
  or `local`; a harness is `claude`, `codex`, `opencode`, `agy` or `codebuddy`) keep a skill off
  the agents it would only mislead.

The values are quoted strings because the Agent Skills spec makes `metadata` a map of strings, so
a harness that checks the spec lists the skill unchanged.

## Finding a skill: the `skills` tool

Every agent has a `skills` tool beside `send_file` and `schedule` (an agent without native tools
runs `fleetherd skills search` / `show`, which is the same thing):

- **search** — what it needs, in a few words, in any language. Up to five skills come back, best
  first, without the tail that scores under 40% of the best one: name, description, category, tier, and where the files are on its machine. A resident hit
  says it is already in the agent's own list. Ranking is BM25 over the name, description, category
  and body, the description weighted above a passing mention in a body; Chinese is matched by
  two-character words, so 「部署检查」 finds a skill about 「检查部署」. Only skills that reach the
  asking agent (its host and harness) are searched. When nothing matches, the answer names the
  library skills that do reach it — the same line as the tool's description — so the
  agent can pick one or stop looking.
- **show** — one skill: `SKILL.md` whole, with the list of its other files, which `file` reads.
  Reading counts as a use. A version this conversation already read comes back as "unchanged"
  instead of the whole text again, until `/new` or a change; `--again` reads it anyway, for an
  agent whose context was compacted since. `--raw` prints the file alone on stdout and the header
  (name, version, files) on stderr, so `show <name> --raw > SKILL.md` saves it as it is; it always
  answers whole and does not count as this conversation having read it.
- **patch** — `--content` sends the whole `SKILL.md`; `--replace <old> <new>` (repeatable) changes
  part of it. Each old text must occur exactly once in the version named by `--version`: found
  nowhere, or more than once, the patch is refused and nothing is written. For text a shell argument
  cannot carry — several lines, or a line starting with `-` — `--replace -` reads SEARCH/REPLACE
  blocks from stdin (`<<<<<<< SEARCH`, the old text, `=======`, the new text, `>>>>>>> REPLACE`); a
  trusted caller of the [external MCP entrance](external-mcp.md) passes the same blocks as `replace`.

A skill created after an agent started is searchable and readable at once; its files reach that
agent's machine at the agent's next start.

**Searches that found nothing** are where the library falls short. The web UI's **Notifications**,
on the right side, lists them, and the searches whose hits nobody opened (the descriptions did not say "this is the one"). They are kept in `<config dir>/skills-queries.jsonl`.

## From the web UI

**Skills** in the web UI's **⚙ Menu** at the foot of the topic list. It lists every managed skill
under two tabs, **Library** and **Resident**, each with its count; an off skill stays in its tier's
tab, listed last. A row shows whether the skill is pinned, its category, and when it was last
used. Every row carries two switches, so neither needs the skill opened:

- **Resident** / **Library** puts a skill in every agent's list or takes it out to the library; a
  description over 120 characters is refused until it is shortened. An off skill's tier is greyed
  out: it comes back where it was.
- **On** / **Off** turns a skill off, which is `archive` — the skill moves into `archive/` whole and
  is delivered to no agent — and on again, which is `restore`. One tap, because the same tap undoes
  it. Nothing in the gateway hard-deletes a skill, and the page has no such operation.

A switch moves the moment it is tapped and the change is saved behind it; a refusal puts it back
and says why. The row stays in its tab until the page is next opened. Agents pick up either change
when they next start; a library search sees it at once. The name
opens the skill for editing, with the same two switches beside **Pin**:

- **New** creates a skill from a name, a one-line description and an optional body.
- **Edit** changes `SKILL.md` or any file under `references/`, `templates/` or `scripts/`;
  **New file** adds one. Saving `SKILL.md` carries the version the page read, so the same
  read-before-write rule as `patch` applies, and a refusal says the current version. Saving any
  other file carries that file's own version: if an agent or a commit changed
  or removed it since you opened it, the save is refused, what you typed stays in the editor and
  what they wrote stays in the skill. A change to the rest of the skill does not get in the way.
  **New file** is refused at a path that already has a file.
- **History** lists every commit that touched the skill; **Restore this version** is `revert`, and
  is itself recorded as a new change.

It is the same store and the same rules as `fleetherd skills`, because every write goes through
`skills-store.ts`. Turning a skill off from the page also tells the conversation that created it,
exactly as archiving from a chat does. A commit someone made by hand shows its author, and can be
restored too.

## How it reaches an agent

At every agent start the gateway copies each active skill that reaches the agent to
`~/.fleetherd/skills/<name>/` on the machine the agent runs on, then links each **resident** one into
the directory that harness reads (a library skill stays a copy, for the `skills` tool to point at):

| agent | its skills directory |
|---|---|
| Claude Code | `~/.claude/skills` |
| Codex, OpenCode | `~/.agents/skills` |
| Antigravity (agy) | `~/.gemini/config/skills` |
| CodeBuddy Code | `~/.codebuddy/skills` |

The copy is read-only, so an agent that wants to change a skill has to use `fleetherd skills` —
where the change is versioned and can be reverted — instead of editing the copy that the next
start would overwrite.

Only a link pointing into `~/.fleetherd/skills` is ever repointed or removed. A real directory, a
real file, or a link of your own at `~/.claude/skills/<name>` stays as it is, and the log says that
agent does not get the managed copy. An unchanged version is not written again. An archived skill —
or one deleted or renamed directly in the repository — has its old copy and every link of the
gateway's taken back at the next start; a skill moved to the library has its links taken back and
keeps its copy.

The bundled `fleetherd` skill is linked the same way, but to a copy the gateway renders: its
`description` ends with the library skills that reach every harness reading that directory on that
machine (`In the library: deploy-check, email-reader.`) — one copy for
`~/.agents/skills`, which Codex and OpenCode share. It is kept in `~/.fleetherd/bundled/` (on a
remote host, beside that version's own files), rewritten only when the line changes, and left as
shipped when nothing in the library reaches that machine. It names as many skills as the Agent
Skills spec's 1,024-character description has room for — about thirty — and ends with how many more
there are. Both lines put the skills used in the last 28 days first, by number of uses; that order is
taken once a day (`skills-order.json` in the config directory), so an agent starting does not find
the line changed by every use. The package's own `skill/SKILL.md` is never edited.

## When a skill counts as used

Four signals, all from events the gateway already receives:

1. an agent calls the skill as a `Skill` tool (Claude Code, CodeBuddy);
2. a message starts with `/<name>`;
3. any tool call mentions a file under `~/.fleetherd/skills/<name>/` — how Codex, OpenCode, agy and
   AtomCode read a skill, and how a reference or script under it counts;
4. an agent reads it with `show` (the `skills` tool, or `fleetherd skills show`) — how a library
   skill is used.

A turn counts a skill once however many times it appears through the first three. The rest of
`fleetherd skills` is management, not use, and does not count.

## Expiry and archive

Once a day the gateway checks every skill an agent created: **14 days** without a
use marks it expired, **30 days** moves it into `archive/` and takes it off every agent at its next
start. A pinned skill is left alone, and so is every skill a person wrote — committed by hand or
made on the web UI's page — because the gateway cannot see it read from a terminal. An archived skill is never deleted; `restore` brings it back with its clock reset, and the
conversation that created it is told when it is archived.

A skill used from a terminal is not counted, because no gateway turn saw it used. That is the one
blind spot; pin an agent-written skill if it matters and the check would otherwise archive it.

## Any agent can write one

That is the point — "remember this as a skill" works in the conversation where you said it — and
also the risk: a managed skill enters **every** agent's context, so an agent that writes one is
writing instructions the others will follow. The guards are the validation above, the history and
`revert`, the archive notice, and the 30-day archive. Keep the access list to people you trust —
and, with `skills.repo` set, the repository's write access too: whoever can push to it is writing
into every agent's skills as well.
