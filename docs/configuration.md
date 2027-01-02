# Configuration

English | [简体中文](zh-CN/configuration.md)

`~/.config/fleetherd/config.yaml`, or `--config <path>`. `fleetherd setup` writes a working one
(and when re-run on an existing config, backs it up to `config.yaml.bak` and preserves existing
agents, routing, scope, and allowlist by default); this page covers what the wizard does not ask
about — several agents, routing, more than one account per platform.

```yaml
version: 1
locale: en                    # en (default) | zh-CN: gateway UI, chat menus, notifications, CLI

platforms:                    # named instances; the key is the instance id
  discord-main:
    type: discord             # discord|telegram|slack|lark|qq|line|wecom|dingtalk|webui
    token: ${DISCORD_TOKEN}   # every string supports ${VAR}
    chat:
      requireMention: true    # group channels need an @mention
  telegram-bot:               # same type twice = multi-account
    type: telegram
    token: ${TELEGRAM_TOKEN}

agents:                       # at least one; routing picks by id
  - id: claude
    harness: claude           # claude|codex|opencode|agy|custom
    cwd: ~/projects/main
  - id: codex
    harness: codex
  - id: ag
    harness: agy
  - id: claude-devbox
    harness: claude
    host: devbox              # runs on another machine — see Remote hosts
    group: build machines     # how /agent groups it (default: its host)

hosts:                        # optional; machines agents run on, reached over ssh
  devbox:
    ssh: me@192.0.2.5:22
    # identityFile: ~/.config/fleetherd/ssh/id_ed25519   (default)
    # knownHostsFile: ~/.config/fleetherd/ssh/known_hosts (default)

routing:
  default: claude
  pipeline:                   # ordered; first match wins
    - when: { platform: telegram-bot }
      use: { agent: codex }
    - when: { command: codex } # "/codex fix the tests" → codex agent
      use: { agent: codex }

session:
  scope: per_thread           # per_thread|per_channel|per_user|shared
  idleTimeoutMs: 3600000      # stop an idle conversation's agent process after 1h; 0 = never

schedule:                     # optional
  keepContextMs: 3000000      # a prompt an agent schedules into an existing conversation more than 50m after its last run: turned down once, a new session advised; 0 = never

access:
  allowFrom: ["discord-main:123456"]   # <instanceId>:userId; empty = anyone

skills:                       # optional; the managed skills' shared git repository
  repo: ssh://git@git.example:22/you/agent-skills.git

workdir:                      # optional; directory choice menus (/cd, /new)
  sort: name                  # name (alphabetical, default) | frecency (usage-weighted)
```

`${VAR}` expands from the environment plus a `<configDir>/.env` sidecar, so
the YAML can be committed.

> [!WARNING]
> Agents run with full tool access unless given a
> [permission level](agents.md#permission-levels) that asks. An empty `access.allowFrom` lets anyone
> who can message the bot run commands on your machine — fill it in any
> shared deployment.

The rest is described where it is used: each harness's options in [Agents](agents.md), the web
UI's `terminal:` and `sso:` in [Web UI](web-ui.md), `title:` in [Topic names](topic-names.md),
`voice:` in [Voice messages](voice.md), `hosts:` with `agents[].host` in
[Remote hosts](remote-hosts.md), `agents[].hooks` in [Agents](agents.md#pre-launch-hook),
`skills:` in [Skills](skills.md), `delegation:` in
[Sub-agents](sub-agents.md), `mcp:` in [Callers from outside](external-mcp.md), and `plugins:` (default off) in [Gateway plugins](gateway-plugins.md). A handful of fields can also be changed from chat, without a
restart — see [Settings from chat](settings.md).

## Gateway plugins and the iteration plugin

Gateway plugins are **off by default** and can only be added or enabled in `config.yaml` (`/setting plugins` is refused); apply changes with `/reload` (or `fleetherd reload` / `SIGHUP`). Each entry sets either `id` (a bundled official plugin, `linux-amd64` / `linux-arm64`) or `path` (a local plugin directory), not both, plus boolean `enabled: true`:

```yaml
plugins:
  - id: iteration             # bundled iteration plugin
    enabled: true
  # - path: /opt/fleetherd-plugins/demo
  #   enabled: true
```

> [!WARNING]
> Enabling a plugin means trusting it: it runs code as the gateway OS account, and a plugin's own page script can start an iteration without a human click.

- **Where plugin settings live**: runtime settings for gateway plugins that declare them are stored separately from `config.yaml` in `<configDir>/plugin-settings.json` (`0600`) and edited from the Web UI's Plugins page. Secret settings store only `{ "$env": "VAR" }` references (resolved from `<configDir>/.env` or the daemon environment, never plaintext). When a plugin is auto-disabled after repeated crashes or a non-retryable failure, fix the cause and run `/reload` (or `SIGHUP`) to reset its failure count and start it again.
- **Iteration plugin settings and defaults**: the bundled `iteration` plugin declares no global entries in `plugin-settings.json`; each iteration is set up on the Web UI's **Iterations** page (which lists them under In progress, Paused, Completed and Ended) and stored in `<configDir>/plugin-data/iteration/files/iteration-v2.db`. Iterations made before 4.5.0 (`files/store/iteration.db`) are not carried over; the legacy built-in `iterate` backend, `iterate:` config block, UI, CLI, and external MCP entry points have been removed. Defaults on the create form:
  - Where: a git repository (`targetBranch: main`; starting tags it `iteration/<id>/start` instead of cloning it, each task gets its own worktree under `.worktrees/`, and its session opens in the repository root), or a plain folder (tasks one after another, the reply is the result). The directory has to be inside an agent's working directories.
  - `concurrency: 2` (when a concurrency slot opens, higher priority runs first; at the same priority, tasks waiting for review are dispatched ahead of tasks waiting to start, keeping position order within each group), verification `all` (`all` | `pick` | `none`; a verdict is given with `iterations verify` or the bound `verify` tool, or `plugins` `manage.verify` for external MCP callers), acceptance `pick` (`auto` | `pick` | `all`), plan review `first` (`auto` | `first` | `each`), rework limit `3`.
  - Optional: a main agent (your instructions, periodic retrospective interval `wakeEveryMinutes`, task-count retrospective cadence `reviewEveryTasks` — `0` disables each — `wakeOnStuck` toggle defaulting to on, and `idleResetMinutes` to auto-clear the main chat context before the next message after N idle minutes, `0` or unset to disable; its persistent main chat uses the iteration's title, syncing when the iteration is renamed while preserving manual topic renames) and schedules (a cron expression and the task each firing adds).
  - An agent can do whatever you can on the page via the standalone `iterations` CLI (`iterations --help`; `fh plugin-call iteration manage.*` remains compatible for scripts and external MCP): `iterations create --json -` creates and starts one with the create form's fields, `iterations settings <id> [--json -]` shows or changes an iteration's settings while it runs (from the next session on; where it works stays as created), `iterations add` / `iterations edit` can set or edit per-task `body`, acceptance `criteria`, execution overrides (`agent`, `model`, `method`; omitted fields stay as-is, `""` clears back to the iteration default without replacing in-flight sessions), prerequisite `needs` (queued tasks only; rejects missing prerequisites, self-dependencies, duplicate edges, and cycles), and/or `priority` (`-1000..1000`, higher runs first) in place (`""` or `[]` clears, optional `--expected-revision` prevents concurrent overwrites; preserves task ID, source, approval, outputs and history, and recalculates dispatch when `needs`, `priority`, or an unavailable `agent` change), `iterations move` reorders a queued task in the dispatch queue (`--before` places it before another task or at the end when omitted), `iterations cancel` cancels a queued or in-flight task (stopping active runs, preserving outputs and history, letting unrelated tasks continue, and never treating cancellation as satisfying downstream prerequisites), and `iterations accept`, `iterations reject`, `iterations approve`, `iterations verification`, `iterations retry`, `iterations landing-retry`, `iterations pause` (with optional `--now` to stop in-flight sessions immediately without failing them and resume in the same topic and worktree), `iterations resume`, `iterations complete` and `iterations terminate` decide and steer. An unreviewed git task that returns only a reply and no commit still waits for an explicit decision rather than auto-accepting; either a person or another agent (never the task's own executor session) can give a verdict, accept, or send it back, with the deciding actor recorded. The sessions an iteration opens bind only the high-frequency tools for their role—main-agent sessions bind `view`, `add_tasks`, `edit_task`, `verify`, `accept`, and `reject`, reviewer sessions bind `view` and `verify`, and executor sessions bind none—while every operation remains callable via `iterations` (or `fh plugin-call iteration manage.*`). A grant one of these needs follows `delegation.confirm` of the conversation that asked, as a sub-agent does. `fh plugin-actions iteration` lists them with their CLI usage and JSON params.
  - Agents running inside other plugins operate iterations the same way as regular agents via `iterations` (or `fh plugin-call iteration manage.*`), without per-iteration collaboration tiers; legacy stored `collab` values and `collab` parameters are silently ignored.
  - When landing a task onto the target branch or fallback branch hits a real git merge conflict, the plugin keeps the worktree and branch intact and automatically returns the task to its original work session (falling back to the next candidate worker if unavailable) with the branches, commits, worktree, conflicting files, and git output—without spending a quality rework or entering "Needs you"; whenever the worker makes new commits, it continues through normal verification, acceptance, and delivery without a cap. If the worker returns with no new commits, the unchanged revision is not sent to review again: it still lands normally if the target branch has moved so it now merges cleanly, or stops in "Needs you" (noting no new commits) until a person or agent retries, and does not auto-redispatch across restarts. Fallback-to-target conflicts likewise dispatch an executor session in the fallback worktree and stop in "Needs you" for retry if left unresolved.
  - Optional pre-merge check commands (`commands.check`, configurable on the create and settings pages or via `manage.create`/`manage.settings` for git iterations) run in an isolated detached worktree on the actual candidate commit (fast-forward, real merge, fallback branch, and fallback-to-target re-landing) before advancing the target/fallback branch or unblocking downstream tasks; moving the target re-runs checks on the new candidate, and crash recovery reuses gateway `workspace.exec.receipt` without duplicate runs. Product check failures (non-zero exit codes) return to the original work session (or a landing session for fallback-to-target) without spending quality reworks or entering "Needs you"; if the worker returns with no new commits and checks still fail (skipping duplicate review), it stops in "Needs you" (noting no new commits) until retried, while still landing if the target moved and checks now pass; environment failures (timeout, spawn error, cancellation, exit `126`/`127`/`>128`) and unauthorized commands (`PERMISSION_DENIED`) enter "Needs you" for retry or re-grant. When `commands.check` is empty, no extra worktrees or checks are added.
  - When a main agent is configured, background wakes open a temporary management session (`iter:<iid>:manager:<runID>`) only when the task list needs replenishment (`start` / `done`), when a task or final landing onto the target branch gets stuck and needs attention (`stuck`, controlled by `wakeOnStuck`, default on; covers stuck tasks with `run_failed`, `review_missing`, `rework_limit`, `needs_decision`, `merge_blocked`, `merge_conflict`, `check_failed`, `check_env`, `check_denied`, or `inputs_unavailable`, plus blocked final landing when not actively resolving by an executor, excluding auto-recovering `quota`/`agents_unavailable` waits and `human_accept`), when new external facts arrive (`facts`), or when retrospective thresholds (`reviewEveryTasks` completed tasks or `wakeEveryMinutes` elapsed, each disabled at `0`) are reached—normal task completions below threshold, dependency waits, and quota waits do not wake it. Simultaneous triggers coalesce into one wake (at most one in-flight management run per iteration, surviving restarts without loss or duplication; each stuck task or blocked landing state wakes once and re-wakes only if its state or reason changes), passing confirmed direction/criteria/constraints/method (`expectedRevision`), progress summary, stuck-task reason/session/git/uncommitted-changes context (and for blocked final landing, the fallback branch, reason, and `iterations landing-retry` command), and evidence entry points; while the main agent is going to handle or is handling a stuck item (running iteration with `wakeOnStuck` on and a healthy main agent), the item shows "Main agent handling" and is excluded from "Needs you" counts across the iteration page, list badges, topic status line, and `iterations view`, entering "Needs you" only if it remains unresolved after the main agent finishes (or immediately when no main agent can handle it, or for human-only waits like `human_accept` and plan approval). The manager's reply is recorded as `manager_completed` in history without automatically altering direction or adding tasks from prose, and pause is never lifted by wakes or timers.
  - Each iteration supports three run modes (`stop`: `list` default | `goal` | `explore`) sharing the same task list, execution/review/landing pipeline, `planReview` (`auto` | `first` | `each`), and persistent/temporary management sessions without depending on Super Agent. `goal` (with `direction`, optional `goalCriteria`, and `constraints`) and `explore` (with `direction` and `constraints`) require a main agent and allow starting with an empty task list: the main agent decomposes and supplements tasks in batches via the bound tools (`add_tasks`, `edit_task`) and `iterations` (e.g. `iterations move`, `iterations cancel`). In `goal` mode, an empty task list or a finished management reply never completes the iteration—completion requires calling `iterations complete` (`manage.complete` / `ui.iteration.complete`) with a completion `basis` and verifiable accepted task `evidence` (`<taskId>` or `<taskId>@v<N>`), which the engine rejects if any non-manager run or landing is pending, any task is unfinished or unaccepted, or prerequisites are unresolved. In `explore` mode, when no tasks remain and nothing new has arrived, the iteration enters `explore_sleeping` without repeated model calls (preserved across restarts) and wakes (`facts`) only when direction/constraints/method updates, new tasks, or retrospective timers arrive. Fixed-list (`list`) iterations remain unchanged with zero extra management turns.
  - When an executor, reviewer, main agent, or landing session hits quota exhaustion (`failureReason: "limit"`) or temporary agent unavailability, the plugin distinguishes it from genuine failures: if another healthy candidate exists, it fails over immediately while keeping the worktree, files, and commits intact without counting a quality rework or entering "Needs you"; when all candidates are unavailable, the task or landing enters an automatic wait (`quota` / `agents_unavailable`, freeing its concurrency slot so other tasks keep running, and showing the waited candidate(s) and approximate recovery time—or explicit "recovery time unknown"—consistently in both the Web UI and agent queries). For reviewers, only review waits without redoing finished work. On recovery time or gateway `agent.availability_changed` / `agent.quota_changed` events (including across restarts), waiting work auto-resumes once—preferring the original session/topic—without human clicks or idle model calls, while manually paused iterations stay paused until resumed. Genuine failures continue to follow existing retry and "Needs you" rules.
  - The plugin Web UI ships as a single cached bundle (eliminating per-page and per-tab chunk waterfalls), prefetches board/create/decisions data in parallel with `views/open`, warms tab caches (Plan, Records, Settings) after first paint with shared in-memory deduplication, and renders cached content immediately on reopen before refreshing. `ui.iteration.board` omits per-row repeated `effectiveMethod` and full `review.basis` (loaded on demand by `ui.iteration.task` when expanding a row) and supports `sinceSeq` incremental/unchanged responses alongside `seq`-aware `changed` pushes that preserve open rows and drafts (falling back to a full reload on `onMissedEvents`).
  - Each candidate in `workers` and `reviewers` supports an optional `followUpPrefix` (default empty; not available for the main agent), configurable on the Create and Settings pages and via `manage.create` / `manage.settings`. Whenever the plugin sends a follow-up message to an existing session for that candidate (rework, merge conflict, pre-merge check failure, resume after immediate pause, same-session retry after failure, subsequent landing run on the same session, or a long-message file pointer), `followUpPrefix` is prepended verbatim at the beginning of the message; new sessions never receive the prefix, and empty prefixes leave messages unchanged. Tasks pinning a specific executor inherit that candidate's `followUpPrefix`.
  - Each review brief includes the executor's reply even when commits exist. From version 2 onward, it also includes verbatim rejection reasons from earlier versions (whether rejected by a reviewer, a person, or another agent; when history is long, the latest rejection is always included in full while older ones point to a note file and `iterations view <iteration> <task>`, noting when task requirements changed since an earlier version) and whether there are new commits since the previous version (with the commit range when changed). The plugin supplies facts only and never auto-rejects or adds extra state or retry limits.
  - `iterations view <iteration>` (and agent `manage.view` / bound `view` without `task`) lists only unfinished tasks by default and includes an `omitted` summary (`total`, `done`, `cancelled`, and a hint on how to view all). Pass `--all` (`all: true`) to return all tasks identically to the full board; viewing a single task (`iterations view <iteration> <task>`) works for finished tasks as well, and the Web UI (`ui.iteration.board`) continues to show all tasks.
  - Main chat auto-clear after idle (`manager.idleResetMinutes`, configurable on the Create and Settings pages and via `manage.create` / `manage.settings`; unset or `0` disables it): when the persistent main chat has been idle for at least `idleResetMinutes` since the last user message or main-agent turn completion—and is not currently running or waiting on active background tasks—the plugin resets the underlying harness session via `topics.reset` before dispatching the next user message or background management report. The topic ID, URL, chat history, and bound iteration tools are preserved, a notice card is posted in the main chat, concurrent bursts or restarts reset at most once without dropping or duplicating messages, and if a reset fails the message is still delivered while recording the failure in history.
  - Background management session reports: when a temporary management session finishes normally with a non-empty reply and the iteration has a persistent main chat, the plugin sends the verbatim reply to the main chat via `topics.send` with a brief header stating the wake reason, background session/run ID, and that the main agent should relay it to the user without redoing already-completed actions. Each run delivers at most once across plugin/gateway restarts and send retries (pre-upgrade finished runs are not backfilled), queues behind an active turn when the main chat is busy, still delivers when the iteration is `completed` or `paused`, follows `manager.idleResetMinutes` like user messages, never triggers another background wake when the main chat replies, and logs send failures in history without blocking tasks.
- **Not yet verified**: real mobile phones and real remote hosts.

## Changing it while the daemon runs

Edit the file, then send `/reload` in any chat. An agent that made the edit can run
`fleetherd reload` instead (a reverse command, so only from inside a conversation). On POSIX hosts
outside a conversation — scripts, systemd, or the Docker host wrapper (`fleetherd reload`) — send
`SIGHUP` to the daemon (`kill -HUP <pid>` or `docker kill -s HUP fleetherd`). The daemon re-reads
`config.yaml`, `.env`, and remote pods, logs the summary, and (when triggered from chat/CLI) replies
with what changed:

```
config.yaml reloaded.
- agents: added oc2; changed cc
- applied: routing
- conversations: 1 restart their agent on the next message
```

- Everything except `platforms` takes effect at once. A `platforms` change (a token, a new
  instance) is reported as needing a daemon restart. The one exception is the web UI's
  [`decide`](web-ui.md) list, which applies at once.
- A changed agent restarts its process on each conversation's next message and resumes the
  session there. A reply already in progress finishes first. An agent whose harness cannot resume a
  session stays on its old definition in conversations that already use it, until `/new`.
- An agent's [permission level](agents.md#permission-levels) is the exception: a changed
  `permissions:` holds at once in every open conversation, for the rest of a reply in progress and in
  the ones left on an old definition too.
- A new `model:` is picked up by new sessions only, as with `/setting`: a resumed session keeps
  the model it was on. `/new` starts one on the new model.
- Conversations bound to a removed agent move to whichever agent routing picks now.
- If the file does not load, nothing changes, and the reply says what is wrong.

## CLI

| Command | |
|---|---|
| `setup` | configuration wizard |
| `doctor` | self-check (default); `--migrate-config` upgrades v0 files |
| `start` | run the daemon |
| `<reverse-command>` | chat actions for the agent — see [Acting in the chat](agent-actions.md#acting-in-the-chat) |

All commands accept `-c, --config <path>` before the command (`fleetherd -c <path> start`) and
print structured output to stdout. After the command, `-c` is that command's own: `--channel` for
the chat actions.

`start` prints its log and also keeps it in `<configDir>/logs/daemon.log`, five files of 10 MB. If
whatever reads its output goes away (a closed terminal, `| head`, a log collector that died), the
gateway runs on: the file says so once and has everything after it.

Unknown or misspelled keys in `config.yaml` that schema validation would otherwise ignore are
logged as warnings by `start` (without blocking startup) and reported as a failing config check by
`doctor` (exit code 1), showing each full path with a suggested key or the valid keys at that level.

## Windows

fleetherd runs natively on Windows (PowerShell or Command Prompt) with **Node.js ≥ 22** for local
agents and all chat platforms / Web UI. For a full POSIX toolchain, **WSL2** is also supported and
behaves like Linux.

### Prerequisites (native Windows)

- **Node.js ≥ 22** on `PATH`.
- **Git for Windows** if you use the Web UI Git panel, per-turn file diffs, or the managed skill
  repository.
- **Windows Developer Mode** (Settings → System → For developers) is optional, but recommended if
  you use [standing instructions](instructions.md): directory skills use NTFS junctions (no elevated
  privileges needed), while instruction files are linked as file symlinks.

### Behavior differences on native Windows

- **IPC transport**: the daemon listens on a per-config-directory Windows named pipe
  (`\\.\pipe\fleetherd-<hash>`) instead of a Unix domain socket. You can still override it via
  `ipc.socketPath`.
- **Reverse CLI shims**: `fleetherd` and `talkcode` shims are provisioned under
  `<configDir>\bin\` as both `.cmd` wrappers (for `cmd.exe` / PowerShell) and POSIX `#!/bin/sh`
  scripts (for Git Bash / MSYS2 subshells).
- **Config reload**: Windows does not use `SIGHUP` for reload; trigger hot reload with `/reload` in
  chat or `fleetherd reload` from inside an agent session.
- **Scheduled shell tasks & `quotaCommand`**: local shell tasks run via `%ComSpec% /d /s /c`
  (Command Prompt) instead of `bash -lc`.

### Known OS boundaries

- **Remote SSH hosts (`hosts:`)**: the gateway itself can run on Windows and connect over OpenSSH
  to Linux remote hosts, but the remote host helper binary (`fleetherd-remote`) targets **Linux
  (amd64 / arm64)** only — a Windows machine cannot act as a `hosts:` remote target.
- **Web UI docked terminal**: the optional `terminal:` panel expects a `ttyd` + `tmux` Unix socket
  bridge (Linux / macOS / WSL2).
- **Antigravity background-wait plugin**: `agy-plugin/wait-background.sh` is a POSIX shell hook; on
  native Windows `agy` still runs, but long background commands will not hold the turn open.
