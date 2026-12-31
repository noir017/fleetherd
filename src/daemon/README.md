# `src/daemon/` — the running system

The only module allowed to depend on every other one. It owns routing, conversation
lifetime, turn orchestration, and the agent runtimes.

Vocabulary, since the two used to be one word and that is much of why this went wrong:
a **conversation** is the IM-side unit (a topic, a thread, a channel — see
[`core/conversation.ts`](../core/README.md)); a **session** is the agent-side one (an ACP
session id, agy's conversation id). One conversation holds one session *per agent*.

## Files

| File | Role |
|---|---|
| `daemon.ts` | Top-level wiring: platforms + conversation registry + IPC, startup/shutdown drain, config reload, web UI panels, slash registration, and platform event routing. Re-exports helper functions and `COORDINATION_WRITE_ACTIONS` from its collaborators below. |
| `daemon-context.ts` | Types only: `AskOutcome`, `AskButtonsOptions`, and `DaemonContext` — the shared view handed to `DaemonMenus` and `DaemonReverse` so neither imports `daemon.ts` |
| `daemon-menus.ts` | `DaemonMenus` — all eight pending interactive states (`PendingAsk` + elicitation/permission prompts, `PendingPick`, `PendingModelMenu`, `PendingEffortMenu`, `PendingSettingsMenu`, `PendingScheduleMenu`, `PendingWorkdirMenu`, `PendingAgentMenu`), their retirement/expiry, and button click handling |
| `daemon-reverse.ts` | `DaemonReverse` — `handleReverse` and its grouped IPC handlers (chat actions, gateway queries, schedules, sessions, skills) with exhaustive `never` guards and the `COORDINATION_WRITE_ACTIONS` guard (invariant 11) |
| `routing.ts` | Pure: inbound → which agent (and whether the user *asked* for it) + which scope |
| `conversation.ts` | `ConversationRegistry` — the per-conversation state table, access + gating, `route()`, agent binding, and the facade the daemon calls. The work is done by the collaborators below |
| `conversation-context.ts` | Types only: `ConversationState`, `ConversationHooks`, and `ConversationContext` — the view of the registry (dependencies, state table, lookups) each collaborator is given |
| `conversation-turns.ts` | Each conversation's merger and the `TurnRunner` behind it, delivery into the merger, `/stop` and `/kill`, the restart drain, idle reclaim, and Retry / continue after a failed turn |
| `conversation-controls.ts` | `/model`, `/effort`, `/cd` (with remote directory listings), `/fork`, `/title` and automatic topic naming, and the web UI's model and option switches |
| `conversation-commands.ts` | The slash commands `route()` meets before a turn: `DAEMON_COMMANDS`, `/setting`, the agent switch lock, a pending question's answer, bare agent commands, and generic command translation with its local and busy answers |
| `conversation-history.ts` | The library rows a turn writes (`history.db`), the claude transcript's cache reading, and `fleetherd channels` |
| `conversation-delegation.ts` | Work arriving from outside a conversation: scheduled runs and sub-agents' topics — opening the topic, applying the task's model, `handTo` |
| `settings-store.ts` | The write half of `/setting`: validate, patch config.yaml, apply to the live `Config` |
| `review-run.ts` | Who runs an automatic review and how: `review.api` (one `/chat/completions` request), an agy agent (`agy -p` with every class denied), or any other agent (one ACP session of its own, its tools switched off, every permission refused) |
| `review-related.ts` | Pure: which skills beyond the used ones a review is given in full (description match on the person's words), and which of their reference files are quoted |
| `model-catalog.ts` | Any agent's model list for the settings screen: from a live session, from what was learned, or from a session brought up just to ask |
| `config-reload.ts` | `/reload` and `fleetherd reload`: diff the re-read config against the live one, copy it in place, and say what changed. Which sections apply live and which need a restart is decided in its `RELOAD_KIND`; what happens to running agent processes is `ConversationRegistry.respawnAgents` |
| `turn-runner.ts` | One turn end to end: prompt, streaming, tools, footer, errors |
| `turn-meter.ts` | What an agent session used, turn by turn: tokens, cost and sub-agents (see [What a turn used](#what-a-turn-used-turn-meterts)) |
| `turn-changes.ts` | What a web UI turn changed: a work-tree snapshot before the prompt and one after it, in a repository of the daemon's own on the agent's machine; the last 50 turns per conversation in `<configDir>/turn-changes.json`; the two reads the page's git window makes |
| `paced-adapter.ts` | Wraps every `PlatformAdapter` in the shared per-chat write budget |
| `agent.ts` | `AgentFactory` / `AgentSession` / `AgentStreamHandlers` interfaces. Dependency-free. |
| `agent-acp.ts` | ACP runtime factory, session lifecycle, update pump, watchdogs, and permission/elicitation answering (`session/request_permission`: approve under none/`auto`/`full`, ask via `onPermission` under `plan`/`ask`/`edits`, fail-closed when unanswered). Re-exports its three submodules below. |
| `agent-acp-harness.ts` | ACP harness launch dispatch (`resolveHarness`), MCP server wiring, startup diagnostics, steering/folded-prompt drivers, and harness quirk adapters |
| `harness/` | `HarnessProfile` seam (`profile.ts`, `index.ts`, and one file per `Harness`): launch, capability `_meta`, model/option hooks, relay, required `reviewIsolation`, `doctor` checks, skill/instruction/transcript locations, and log probes |
| `agent-acp-options.ts` | ACP model, effort, mode, and custom config option parsing, normalization, and permission-level mode mapping (`applyPermissionLevel`, `AcpOptionState`) |
| `agent-acp-translate.ts` | Pure ACP `session/update`, permission, and elicitation translation to `AgentStreamHandlers` (`translateUpdate`, `decidePermission`, `permissionRequestOf`, `permissionResponse`, `parseFormElicitation`) |
| `session-failure.ts` | Failures read off the ACP wire: claude-agent-acp's typed failure records (the capability that asks for them), and a prompt that ended in `stopReason: "refusal"` with whatever cause the harness attached |
| `acp-steering.ts` | How an ACP harness takes a message into a running turn (a second prompt, `_session/steering`, or not at all), read off `initialize` |
| `acp-side-question.ts` | A side question (`/btw`): `session/fork` the live session, ask the copy, delete it; which harnesses may be asked while a turn runs |
| `agy-acp.ts` | What `agy acp` does its own way, for the ACP runtime: model ids split into model + level, the model re-applied after a reload, `⚠` warnings in the message stream, which context report to trust and against what, the quota one-shot, tool labels |
| `agy-cli.ts` | agy as a one-shot CLI (`agy -p=/<command>`), here or on a host — used by the ACP runtime and by chat commands |
| `agy-meters.ts` | agy's measured context-window table, the `agy -p=/usage` parser (agy's Gemini / 3P names, any other family named after itself, e.g. `Claude` → `claude-5h`), and which quota pool the serving model spends from |
| `quota-meter.ts` | How an agent's quota is read: its `quotaCommand` (run where the agent runs) and the parse of what it prints (agy's table or JSON pools), the `quotaAccountHeader` account extractor |
| `quota-hub.ts` | Every agent's quota, one reading per source for the whole gateway (see [The quota](#the-quota-quota-hubts)): when to read, and what each conversation shows of it |
| `session-quota.ts` | One session's part in that: when it would like a reading, whether a turn is running, which account and model it is on. Reads nothing itself |
| `agy-relay.ts` | agy behind a relay: for `contextBudget`, rewrites the compaction point in the model list Google sends it, and remembers what each model was told for the footer; behind a model gateway, for `gatewayModels`, narrows the gateway's model list to the matches |
| `relay.ts` | Relays: a loopback forwarder between an agent and its API that lets a harness's transform replace the responses on paths it names. Here for a local agent; on a host through fleetherd-remote (`remote/relay.go`), which hands those responses back over the link. Which harness uses one, and for what, is `harnessRelay` |
| `agy-transcript.ts` | agy's context after a turn that ran tools, read off agy's own transcript here or on a host (its prompt usage is a sum over the turn's calls) |
| `status-board.ts` | Each conversation's live agent status, pushed (deduped, throttled) to a platform that can show one — the web UI's strip |
| `air-meta.ts` | `_meta.jetbrains.air`, where claude-agent-acp puts what it tells an AIR client; since 0.82.0 that includes the goal and the compaction sizes |
| `acp-compaction.ts` | ACP `compaction_update`, carried past an SDK that does not know it yet (see [Compaction](#compaction-acp-compactionts)) |
| `acp-elicitation.ts` | What each option of an agent's question means, carried past an SDK that strips it, and a text field's `format` taken off where that SDK would refuse the whole form over it (see [Asking the user something](#asking-the-user-something-acp-elicitation)) |
| `elicit-form.ts` | A form that is filled in (`AgentElicitation.fields`), all of it pure: what a value is checked for, the card and its words, and one field's question and buttons where the platform draws no form |
| `compaction-notices.ts` | The line a compaction gets in the chat: one message per compaction, edited from running to how it ended |
| `compaction-points.ts` | Where each agent last compacted by itself, per model (`<configDir>/compaction-points.json`), for the context meter's mark |
| `claude-transcript.ts` | claude's prompt-cache expiry, read off Claude Code's own transcript (headless Claude Code runs no status line) |
| `claude-rate-limit.ts` | A Claude subscription's quota windows as `claude-5h` / `claude-weekly` / `claude-<model>-weekly` pools, from claude-agent-acp's `_claude/rateLimit` or from `anthropic-ratelimit-unified-*` response headers — one window table for both (`utilization` a 0–1 fraction, resets in epoch seconds) |
| `claude-quota-probe.ts` | claude's quota behind a relay: a one-token `/v1/messages` with the agent's own URL and key, run on the agent's machine (`bash` + `curl`, the key on curl's stdin), its headers read by `claude-rate-limit.ts` |
| `agent-common.ts` | Protocol-agnostic helpers shared by the ACP runtime and the one-shot CLI paths |
| `connect-agent.ts` | `connect` agents: an ACP service that is already running, dialled per session instead of started — the connection as an `AgentChild` here (on a host, fleetherd-remote's), and the `_meta` its `initialize` carries (token, machine, instructions) |
| `agent-reconnect.ts` | An agent whose connection is the agent (a `connect` agent, or one that declares it can pick a turn up) going away: the redial window and its backoff, what the agent declared (`reconnectTurn`, `promptId`), and whether a lost turn can be picked up |
| `agent-hooks.ts` | The operator's `agents[].hooks`: `preLaunch`, run to completion before every spawn of an agent's child |
| `conversation-store.ts` | Persisted per conversation: the bound agent, each agent's own session id, and the directory it works in. Written atomically (temp file + rename, `0600`); only a turn's lane and `lastAt` wait up to 1 s to ride on the next write, everything restart needs is written at once |
| `workdir-scan.ts` | The `/cd` option list: an agent's configured root plus the projects one level inside it |
| `workdir-usage.ts` | How often each directory has been chosen with `/cd`, so the menu leads with the ones in use |
| `skills-scan.ts` | The `/skills` list: where each harness keeps its installed skills, read off disk |
| `conversation-token-registry.ts` | Per-conversation reverse-command token ↔ conversation id |
| `attachment-io.ts` | Real attachment IO + the SSRF guards |
| `voice.ts` | Voice messages: download, transcribe (Gemini `generateContent`), the Send/Cancel card, re-entry as text, `voice-log.jsonl` |
| `scheduler.ts` | Scheduled tasks' timing: one re-armed timer, what is due, the bookkeeping that keeps a restart from repeating or losing a run |
| `schedule-store.ts` | `<configDir>/schedules.json`: 0600, atomic writes; a bad entry is dropped loudly, and the original kept |
| `schedule-archive.ts` | tasks that ended a day ago, `task.json` beside their run logs in `<configDir>/schedule-runs/<id>/` |
| `schedule-service.ts` | Scheduled tasks wired to the rest: a run as a bash process or a turn, the agent's `schedule` commands, the cards |
| `schedule-outbox.ts` | The one way out for what a schedule posts: a card, a result or a notice, to the target or the task's alert topic |
| `scheduled-runs.ts` | A scheduled bash run, while it goes, as a background task of the topic it posts to (the web UI's tray), and which topic may stop it |
| `iterate-service.ts` | [Iterations](#iterations): asks `core/iterate.ts` what is due, does it, feeds the answer back; the hooks that tell it a turn is over, the messages to its three agents, their hand-ins |
| `iterate-store.ts` | `<configDir>/iterate/<id>.json`, 0600 and atomic, one file each so a damaged one costs only itself, and `<id>/` beside it: the log, the evidence, the output of the project's commands. `STATE_VERSION` goes up when a field gets a new value, or a gateway that is rolled back takes the file for damaged. A file of an older version is written in this one's shape as it is loaded, and kept beside it as it was (`<id>.json.v3`): once, never written over, gone with the iteration |
| `iterate-git.ts` | What an iteration does with the copies it works in on the project's machine: putting them at a commit, merging, the project's own checks, landing, keeping what passed, and commits that went around it |
| `iterate-repo.ts` | The one repository those copies are working trees of: the way in for every command, making it, making it anew, and what an older version left |
| `iterate-gateway.ts` | The way to those copies for one gateway process: none begins a command there once it is to stop, nor before what the last one left running is over |
| `iterate-tree.ts` | The names of the copies (`copyDir`), and the scripts for them and their repository |
| `iterate-strays.ts` | What an agent left running in its copy, for the log; none of it is ended |
| `iterate-evidence.ts` | What a check left as proof, copied to the gateway: only what got here counts |
| `iterate-topics.ts` | Whose topic is which: every one an iteration has or had, opening those of a job as its agents are needed, and the jobs' cards in the main one |
| `iterate-page.ts` | `fleetherd iterate page` and `records`: the main agent's page of what it found out, written over what it last saw only, and what both print |
| `iterate-panel.ts`, `iterate-view.ts` | The web UI's page: the only way to accept, end or delete one (security invariant 6). One iteration as a line, also for `fleetherd iterate list` and `show` |
| `iterate-edit.ts`, `iterate-asked.ts` | Setting one up, its settings, Start and going on, with every check on that, for the page and for an agent alike. That agent: who may do it for the person at once, for whom they tap a card, and who is refused (security invariant 6) |
| `shell-run.ts` | General shell command runner (local and remote): its own process group, a bounded output tail, and the full log on disk. Shared by scheduled `--bash` tasks, `agent-hooks.ts`, `quota-meter.ts` and an iteration's checks |
| `restart-drain.ts` | A SIGTERM with work in progress that cannot cross the restart — a turn of an agent on the gateway's own machine, a reply being put on screen (`ConversationTurns.atWork`), a scheduled run that is on no host yet, a command on the gateway's own machine or one still waiting for its host (`ScheduleService.runsHoldingRestart`): the bounded wait for it before the daemon stops (`Daemon.beginDrain` refuses new turns and holds the scheduler meanwhile). Everything else is handed over or carried (`handover.ts`), so most restarts do not wait at all |
| `handover.ts` | A restart that leaves the agents on hosts running: on SIGTERM/SIGINT the registry lets go of every conversation whose agent runs on a host and is between turns or in one it can go on with (`ConversationTurns.turnSurvivesRestart`) (`ConversationRegistry.handOver` → `AgentFactory.handOver` → `AcpSession.handOver`), each host is handed over (`RemoteHosts.handOverAll`), and `handover.json` carries both to the next process, which takes them back before any platform starts (`takeBack`, the same chain). The runtime's half — the `initialize` answers, the session's options and background tasks — is `AcpSession`'s own and opaque to the rest; an agent whose definition changed (`agentFingerprint`) is taken back only to finish what it is on — a turn, the person's or its own, or live background work — with its harness, host and relay unchanged (`worthFinishing`), then restarts on the new one (`runsOldDefinition`, `respawnOnIdle`), and the host stops what nobody took (`RemoteHosts.endUntaken`). A turn crosses on its unanswered `session/prompt`: `acp-rpc-ledger.ts` numbers each connection's requests on the wire from where the previous process stopped, and the next process's reconnect turn adopts that prompt instead of sending one (`AcpSession.startTakeover`, `ConversationRegistry.resumeTakenOverTurns`); the old process's turn never ends (`neverEnds`), so it reports nothing and leaves the in-flight mark to the next. A permission or question the agent waits on crosses the same way: the ledger keeps the agent's unanswered requests, the stopping side is sealed so its card answers nothing, and the next connection reads them again first, to be put to the person by the turn taken over. What no agent has yet — messages queued behind a turn, a turn whose prompt never went out (`AcpSession.letGoOfTurnStart`), solo turns waiting, what a `/stop` kept — is taken out of each merger (`InboundMerger.handOff`, which keeps whatever arrives after it too), written as `inbox`, and put back by the next process once the platforms are up, behind the turns it carries on (`ConversationRegistry.restoreInbox`, `InboundMerger.restore`). A scheduled bash run on a host crosses as its `run` request: the stopping process leaves it unanswered (`Scheduler.stop` keeps it, `ScheduleService.letGoOfRuns`, `RemoteHost.handOver` `keep.run`), writes it as `runs`, and the next one claims the host's answer (`ScheduleService.takeBack` → `RemoteHost.takeBackRun`) and puts it in flight before the scheduler starts (`resumeCarried` → `Scheduler.adopt`), so it posts, records and wakes as any run; one it cannot claim — the handover ran out, the host's daemon was replaced — ends `lost`: recorded interrupted, and it still wakes |
| `reverse-cli-shim.ts` | Guarantees `fleetherd` is on the agent's PATH; `selfInvocation` — how to re-run this CLI, shared with the tool server entry |
| `provision.ts` | `AgentProvision`, `ProvisionMeta`, and the narrow `HostFiles` port implemented by `RemoteHost` for spawn-time local, remote, and connect-agent `_meta` provisioning; `provisionsFor` drops the provisions marked `skills` for a private agent (docs/agents.md#private-agents) |
| `ssh-identity.ts` | Leaf helper: gateway default SSH identity file, `known_hosts` path resolution, and local `~` expansion |
| `agy-plugin.ts` | Links the bundled agy plugin (`agy-plugin/`: a Stop hook that keeps a turn open while a background command runs) into `~/.gemini/config/plugins` |
| `skill-link.ts` | Links the bundled skills (`fleetherd`, `super`) into the skill directories the harnesses read (`~/.claude/skills`, `~/.agents/skills`, `~/.gemini/config/skills`); `fleetherd` through its rendered copy in `~/.fleetherd/bundled/<readers>` |
| `bundled-skill.ts` | The `fleetherd` skill rendered for one skill directory: the library skills reaching every harness that reads it (`ipc/tools.ts` libraryLine) appended to the frontmatter description, checked by parsing it back as YAML |
| `skill-copy.ts` | Keeping a directory of the gateway's equal to a map of files, writing only what differs — the managed skills' copies and the bundled skill's |
| `instructions.ts` | The operator's instructions (`<configDir>/instructions/`: `common.md` + one file per kind of agent), composed and linked into each harness's own user-level instruction file (`~/.codex/AGENTS.md` …) — the per-harness evidence is in its header |
| `instruction-imports.ts` | An agent's OWN instruction files, per harness, in one table (`harnessSources`): what each reads besides the delivered file — rules directories, `@path` / `@[label](path)` references and how deep they go, opencode's `instructions` list, codex's override — with the evidence |
| `file-reach.ts` | What the web UI's file window may touch: the roots a topic or a machine reaches, and `locate`, which normalizes a path and refuses one outside them (invariant 9) |
| `file-panel.ts` | The file window's operations over a `Workspace`: list, read, checked write, create, rename, remove, search, upload (raw bytes, "nothing there" unless told to overwrite, at most `attachments.maxDownloadBytes`) and download (in pieces); one log line per write |
| `instructions-panel.ts` | The web UI's instruction editor: the gateway's files by name, an agent's own files walked on its machine for every request, a checked write, and a save of a global file placed at once on every machine (invariant 10) |
| `skills-store.ts` | The gateway's own skills (`<configDir>/skills/`, a git repository): names, paths and size rules, content versions, the usage file, `archive/`, and history and `revert` read from git |
| `skills-git.ts` | The git under the store: commits with trailers, the log per skill, files at a commit — run with the machine's git config switched off |
| `skills-repo.ts` | `skills.repo`: moving an old store into a repository, and fetch → rebase → push around every write and every five minutes |
| `skill-library.ts` | The `skills` tool's search and show for one asking agent: what reaches it, the resident note, "unchanged" for a version this conversation read. A caller outside the gateway gets no path and no resident note, and search points at `show` |
| `skill-index.ts` | BM25 over a skill's name, description, category and body, Chinese split into two-character words — pure, handed the skills |
| `skill-order.ts` | The library's names by use, for the line that names them to every agent: used in the last 28 days first, then by number of uses. Taken once a day and kept in `skills-order.json`, because that line is in a prompt the harness caches |
| `skill-queries.ts` | The search log (`skills-queries.jsonl`): searches that found nothing, hits nobody opened, and one conversation's misses for the review |
| `skills-panel.ts` | The web UI's skills page: store records → the page's shape, every operation forwarded to `skills-store.ts`, and the archive notice the reverse command sends |
| `skill-usage.ts` | What counts as using a managed skill — a `Skill` tool call, `/<name>`, a file under its directory — once per turn, with `fleetherd skills` excluded |
| `skill-lifecycle.ts` | The daily check (14 days expired, 30 archived; pinned and hand-written skills exempt) and its archive notice |
| `managed-skills.ts` | Delivering active skills to `~/.fleetherd/skills/` on an agent's machine and linking only links that point back there; taking an archived skill's links back |
| `harness-log.ts` | Reading a harness's own log for the reason a silent turn failed (opencode's rate-limit retries), during the turn and on timeout — see [TurnRunner](#turnrunner) |
| `turn-outcomes.ts` | What each turn left for the person (pushed to a platform that lists conversations), `hooks.turnFailed` (automatic continue, the alert command), the per-agent usage-limit cooldown, and turns a restart cut off — see [What needs the person](#what-needs-the-person-outcomes-and-sub-agents) |
| `failed-input.ts` | A failed turn's input: held for the next turn when the agent never received it, and kept for the ❌ notice's Retry buttons — see [Failed turns: held input and Retry](#failed-turns-held-input-and-retry) |
| `delegation.ts` | Sub-agents: the task commands (acting only on the topics the asking conversation opened), the confirmation card every start waits on by default (or once per agent in the `first` tier, or the record card when it is off), the `[sub-agent updates]` card, and the review loop (`task-new --review-by`, `task-verdict`). An external caller's coordination topic (`externalOf`) always gets the card, and its updates are shown, never sent to an agent |
| `git-head.ts` | The commit a working directory is on (`readHead`, one `git rev-parse` through a `Workspace`) — what the review loop compares to tell whether a turn committed anything |
| `external-mcp.ts` | The external MCP entrance: MCP over HTTP (POST `/mcp`, JSON only), a bearer token per caller compared in constant time, each caller's tool list — security invariant 11 |
| `external-calls.ts` | What an external caller's calls do: skills search/show as from no host and outside the gateway (no path, no resident note), `tasks open`, ownership of coordination topics (a sub-task reached only through its parent), the hosted topics answering now for an agent that lost its own, and the answer to the person typing in such a topic |
| `external-topics.ts` | `<configDir>/external-topics.json`: which coordination topics each caller opened — the one record of ownership, keyed by the topic's own id rather than the scope-dependent conversation id |
| `remote-hosts.ts` | The `hosts:` table: one `RemoteHost` (src/remote/) per entry, shared by its agents; this gateway's namespace; running an agent's `fleetherd …` back here (the allowlisted bridge) |
| `pods.ts` | What each host's pod declares: its `~/.fleetherd/pod.yaml`, or the harness commands on its login PATH when it has none. Read at startup and on every `/reload` (`Daemon.reloadAll`) into `pods.json`, which `config/pods.ts` merges into `agents` as `<id>@<host>`. A host that cannot be read, or whose file does not validate, keeps what it had |
| `pod-admin.ts` | `fleetherd pod-add` / `pod-remove`: a `hosts:` entry in config.yaml and its pinned host key, changed together and refused before anything is written when either would end up wrong; and the authorized_keys line `fleetherd pods` offers a new host |
| `pod-peers.ts` | The pod-to-pod ssh mesh (`peer:` in pod.yaml): the `authorized_keys`, `known_hosts` and `config` it writes into each member's `~/.fleetherd/ssh/` after every read of the pods. Host keys come from the gateway's own known_hosts, never the network |
| `host-probe.ts` | The `command -v` script run on a host in the PATH an agent will have: `fleetherd doctor`'s check of each host, and `pods.ts`'s look at a host with no `pod.yaml` |
| `host-availability.ts` | Which hosts can be reached now: a TCP connect to each ssh port every minute (`remote/reachable.ts`), offline after two failures in a row, a live connection taken as proof. `Daemon.pushOfflineMachines` turns it into `OfflineMachine`s (`core/agent-menu.ts` offlinePlaces) for `TopicPresence.setOfflineMachines` and the `/agent` menu |
| `workbench-wiring.ts` | Wires `WorkbenchHost` lookup and panel hooks (`attachWorkbench`) at daemon startup, enforcing opt-in gates for `files.enabled` and `instructions.enabled` (security invariants 9 & 10) and attaching `GatewayPluginsPanel` + SSE `gatewayPluginsChanged` notifications |
| `agent-renames.ts` | `agent-renames.json`: new ids for agents, applied at startup to config.yaml, `conversations.json` and `schedules.json` together (after backing them up), because an id is also the key each conversation and task remembers its agent by |
| `rotating-log.ts` | Size-capped rotating log sink (`RotatingLog`, `LogSink`) shared by `commands/log-file.ts` and `plugins/plugin-logs.ts` |
| `plugins/` | Out-of-process gateway plugin runtime, capabilities, settings, inter-plugin services, and Web UI panel — see [Gateway plugins (`plugins/`)](#gateway-plugins-plugins) |

## Inbound flow

```
adapter.onMessage
   │
   ▼
Daemon.onInbound ─── cross-event dedup (platform:address:message, 15 s TTL)
   │
   ▼
ConversationRegistry.route
   ├─ access gate        access.allowFrom — `platform:userId`
   ├─ conversationKey    scope + the message's ConversationRef → the conversation id
   ├─ resolveAgent       routing.pipeline, then HARNESS_FACTS[*].command → { agentId, explicit }
   ├─ response gate      core/inbound-gate shouldRespond
   ├─ /new · /clear      reset the conversation, drop every agent's id, ack. Never forwarded.
   ├─ /stop              cancel the running turn, keep the queued backlog for the next message — or,
   │                     with no turn, a burst of background output (AgentSession.stopBackground) —
   │                     ack, quoting what was kept or dropped. Never forwarded.
   ├─ /kill              /stop, then end the agent child; the session id is kept. Never forwarded.
   ├─ /help              the registered vocabulary, from core/command-translate. Never forwarded.
   ├─ unconfigured agent `/agy` with no agy agent → say so, run no turn. Never forwarded.
   ├─ agent switch lock  explicit `/oc` in a topic whose agent has a session → refuse, hand over its id
   ├─ bind or rebind     new conversation → bind; explicit `/oc` with no session yet → rebind; else keep
   ├─ bare command       `/oc` alone → its command menu, or a binding ack if it reports none
   ├─ voice message      audio and nothing else → VoiceIntake: transcribe, card, and — on ✅ Send —
   │                     back into route() as typed text. Nothing reaches the merger until then.
   ├─ command translate  generic → native, or refuse
   ├─ header bubble      once per conversation, on receipt
   ├─ supersede          a typed message drops any transcript still waiting here
   ▼
InboundMerger.ingest ── merge window; mid-turn: TurnRunner.steer, else queue
   ▼
TurnRunner.runTurn
```

Several orderings in `route()` are load-bearing and commented in place:

- **`hasActiveSession` is read before any merger is built** — otherwise it is always
  true once a conversation exists and the thread-participation exemption is distorted.
- **Gating runs on the original content**, not the prefix-stripped one. A bare `/oc`
  strips to empty and would trip the empty-message gate, losing the usage ack. The gate
  rejects messages that *arrived* empty (a native slash command's phantom message), not
  ones `route` just emptied.
- **Command translation sits after binding**: it is the first point that knows *which*
  agent will answer, and the last point at which the message can still be refused.
- **The header is sent after every gate**, so it cannot become a probe — a message that
  will not be answered gets no acknowledgement of any kind.
- **`/new` is intercepted before the merger**, so it works mid-turn (dispose aborts the
  in-flight turn). `/stop` sits beside it for the same reason: a stop command that only
  worked between turns would be useless exactly when it is wanted. `/kill` too, and more so —
  the turn it is for is one `/stop` could not end.
- **The unconfigured-harness check runs before binding**, and only on a name `resolveAgent`
  declined — so a `when.command` rule or a configured harness always wins, and a name nobody
  claimed never binds a conversation on its way to being refused.

## Voice messages

A message that is audio and nothing else — a Telegram or Feishu voice note, a web UI recording,
an audio file sent without a caption — is taken by `VoiceIntake` (`voice.ts`) when config has a
`voice:` block. The decisions (what counts, which formats, the prompt, the card's wording, the log
fold) are pure and live in [`core/voice.ts`](../core/README.md); this file does the IO.

```
route() ──take()──► download (attachment-io: SSRF guard, platform fetcher)
                    → sniff the container, save the file
                    → transcribe: <baseUrl>/models/<model>:generateContent  (audio → words as heard)
                    → cleanup (voice.cleanup): the same endpoint again, text only (words → message meant)
                    → card: "🎙️ Voice transcript · <model> · <s>" + cleaned-up, then as spoken
                          + [✅ Send] [🗣️ Send as spoken] [✖ Cancel]
                          (confirm: false, or no buttons on this platform → posted as sent, at once)
          ✅ Send ──► route(msg with the cleaned-up text — or the transcript, when there is none —
                          as content, no attachments, same messageId, { transcript: true })
```

Why it is shaped this way, one line each:

- **Taken before the merger.** The merger hands a mid-turn message straight to the running turn;
  a recording nobody has approved must not reach the agent. It does when the transcript is sent,
  like any typed message.
- **Re-enters through `route()`**, not `dispatchTo`, so a transcript is answered exactly as typed
  text: it can answer a question the agent is waiting on, and `/stop` said aloud is a `/stop`.
  `{ transcript: true }` stops it being offered for transcription again and stops it superseding
  the *other* transcripts waiting (confirming one of two voice notes must not drop the second).
- **The message id is kept**, so the 👀/✅ reactions land on the voice note.
- **Typing supersedes.** The card says to type a corrected version instead of tapping, and a typed
  message reaching the agent retires every transcript still waiting in that conversation —
  including one still being transcribed, whose card then arrives already marked.
- **`/stop` and `/new` call transcripts off**, pending or in flight; `/stop` says so when that was
  all there was.
- **Serialized per conversation**, so two notes sent back to back reach the agent in order even
  when the second transcribes faster.
- **`confirm` is read when the transcript is ready**, not when the job starts — `/setting voice` is
  live, and applies to a note already being transcribed.
- **The cleanup never hears the audio.** It is a second, text-only request given the transcript.
  Asking for both versions in the one audio request was tried first, and on a three-second
  recording the verbatim prompt answers with `[no speech]` it invented a whole request as both
  versions (see `cleanupInstructions` in core/voice.ts). A cleanup that fails leaves the transcript
  standing and the card says why; it never fails the voice note.
- **Two deadlines.** `transcriber.timeoutMs` bounds the whole transcription, cleanup included; each
  attempt has its own shorter one and is retried when it stalls, because the upstream's latency is erratic rather
  than slow (the same six-second note took 1.3 s and 65 s on 2026-09-25). A 400 that refuses the
  thinking config is retried once without it — `gemini-3-flash` behind newapi is an alias for 3.6 on
  some channels and 3.7 on others, and they accept different thinking levels. So is a 200 with an
  empty answer or `blockReason: OTHER`: both came back from requests that answered properly
  moments later (2026-10-17), and an empty answer used to be read as "no speech".

Every step is logged: `[voice]` lines in daemon.log, and one JSON event per fact in
`<configDir>/voice-log.jsonl` (0600, rotated to `.1` past 5 MB) — the transcript and its
cleaned-up version (or why there is none) with the audio path, model, latency and token counts,
then its outcome. The agent reads its own conversation's
entries with `fleetherd voice-log`; nothing in its prompt says a message was spoken.

## Routing, binding, and conversation keys

`routing.ts` answers two questions with **different lifetimes**, which is why it is two
functions rather than one:

- `resolveScope` — how a conversation is identified. A property of config.
- `resolveAgent` — `{ agentId, explicit }`. Config chooses a conversation's *initial*
  agent; after that the user does.

Both walk `routing.pipeline` in order; the first rule whose `when` **fully** matches
wins, else `routing.default`. Match fields: `platform` (instance id), `serverId`,
`channelId` (matches the channel, ignoring any lane), `userId`, `chat`
(private/group/thread), `isBot`, `command`.

`when.command` matches the leading `/name` of **plain message text**, so command routing
works on every platform regardless of native slash support — `Daemon.onCommand`
synthesizes native invocations into a full inbound message, so one code path covers both.

**Agent commands resolve without a rule.** When no pipeline rule matched on `command`,
`resolveAgent` falls back to `HARNESS_FACTS[*].command` (`/cc`, `/oc`, `/agy` — see
[`core/harness-facts.ts`](../core/README.md)) and selects the first configured agent
of that harness. Those names are what gets registered in the platform menu, so without
this a fresh install advertised commands the daemon did not recognise and forwarded them
to the bound agent as literal text. Precedence:

1. a pipeline rule that matched on `when.command` — hand-wired, so it wins (and can point
   `/cc` at a *second* claude agent, or keep an alias the presets know nothing about);
2. a built-in agent command;
3. whatever rule matched on where the message came from — the initial binding;
4. `routing.default`.

Step 2 sits above step 3 because naming an agent is an instruction, while a rule matching
on platform or channel only supplies that conversation's default answerer.

**`explicit` is the hinge.** It is true when the user *named* the agent — via a
`when.command` rule or a built-in agent command. The registry then:

| situation | what happens |
|---|---|
| conversation is new | bind the resolved agent (or the one the store remembers, after a restart) |
| existing + explicit `/oc`, bound agent has **no** session id yet | **rebind** — this is still choosing: nothing to strand |
| existing + explicit `/oc`, bound agent **has** a session id | **refuse** (`refuseAgentSwitch`): no turn, no rebind; the reply carries the bound agent's session id and directory |
| existing + not explicit | **use the bound agent** — the fix for the reported bug |

**A topic keeps its agent** (2026-09-30). Switching in place used to be supported, and was
unused: none of the 335 conversations on the live deployment had ever held two agents'
sessions. What it cost was a topic whose `[cc]` tag, header and history described one agent
while another answered it blind. So a topic whose agent has a session is locked to it, and
the refusal is written as a handover — the session id and working directory are exactly what
another agent, in a new topic, needs to read the earlier conversation off disk. `/new` (and
`/cd`, which also drops the ids) empties a topic, after which naming any agent is choosing
again. The check reads the **store**, not in-memory state, so the first message after a
restart is held to the same rule. It sits after the daemon commands, so `/oc /new` still
clears, and before the pending-question check, so `/oc …` is never filed as an answer.

A non-command rule deliberately does *not* rebind an existing conversation: re-applying
it on every message would make the binding impossible to change, and stickiness
meaningless. The `/name` prefix is consumed, so the target agent never sees it.

Conversation keys carry **no agent id**:

```
shared       → shared
per_user     → <platform>#u#<userId>
per_channel  → <platform>#<channel>
per_thread   → <platform>#<channel>#<thread|>      (default)
```

**A conversation can be closed to agents** (`ConversationHooks.overIn`: the topic of an iteration's finished
job). `route` hands what the person writes there to `onWroteInOver` instead, past the gate and after a
recording is words, and lets only `/stop` and `/kill` through. Everything that starts a turn another way (a
message carried over a restart, a sub-agent's report, a continue, a scheduled run) meets the same question in
the merger's `runTurn`, but for the turn an agent is in already, taken back after a restart. A Retry button and
the model, settings and rewind menus ask it themselves, because those start an agent without a message. A new way to start
one has to ask it too; `over-topic.test.ts` lists them.

That absence is the whole point. When the agent led the key, `/oc hi` and the plain
message after it were two different conversations in one topic — the second silently fell
back to `routing.default` with empty context. Under `per_thread` the lane component is
present but empty for a channel root, so a root and a topic can never collide.

## Conversation lifetime

**A conversation lives for the daemon's lifetime; its agent process does not.** The
conversation ends only when the daemon stops or the user sends `/new`. The resident
harness child under it is reclaimed after `session.idleTimeoutMs` of silence — see
[Idle reclaim](#idle-reclaim) below.

`ConversationState` is one object per conversation (previously parallel `Map`s). Creation
sets it in one assignment (no half-init), release is one `delete` (no leak), and adding a
field touches only that interface. The stable token is the exception — it lives in
`SessionTokenRegistry`, since token bookkeeping is a separate concern from turn
orchestration.

`ConversationRegistry` holds that table and is the only class the daemon sees; the work behind
its methods is split by concern into the `conversation-*.ts` collaborators (see [Files](#files)).
Each is constructed with one `ConversationContext` — the registry's dependencies, the state table
and the lookups over it — plus the sibling collaborators it calls, so none of them imports the
registry and each can be read on its own. Construction order follows those calls: history,
controls, turns, then commands and delegation.

### The agent owns its context

**The IM side is a client. It must never make an agent restart a task.** That rule
decides the store's shape: `ConversationStore` (`<configDir>/conversations.json`) holds,
per conversation, the bound agent *and* a map of `agentId → that agent's own session id` —
plus how the conversation is set up: its directory (`/cd`) and the model and effort the person
chose (`/model`, `/effort`). Those last two are values from the bound agent's lists, so a rebind
drops them; `/new` and `/cd` keep them. They are on disk because the runtimes' own copies live in
a session object that `/new`, `/cd` and a restart replace — before 2.38.1 each of those quietly put
the conversation back on the configured model while the status line still named the chosen one.

Keying sessions by `(conversation, agent)` is what stops claude from ever being handed
opencode's session id — and what once made `/oc` → `/cc` → `/oc` *resume* opencode's thread,
before topics stopped switching agents (above). The harness keeps the actual history on its own disk; this only
remembers *which* of its sessions belongs where, so a restarted daemon can `session/load`
it rather than starting blank.

A missing file is a first start. One that cannot be read never stops the gateway either, and is never
written over: the records that can be read are used (none of them, when it is the whole file), and the
original is renamed to `conversations.json.damaged-<time>`, at most `0600`, as the good records take its
place — at start, so a second start finds a good file and makes no second copy. When it cannot be
renamed, nothing is written until it can. The log says which file, why and where it went, never what a
record holds; `JSON.parse`'s own message quotes the text, so it is not printed. Agent histories are
untouched throughout. Repairing one: `docs/conversation-history.md`. All of this is `StateFile`'s
(`platform/state-file.ts`), and `schedules.json` goes through it too.

`/stop` is the narrow sibling of `/new` and touches none of this: it cancels the running
turn through `InboundMerger.interrupt()`, leaving the context, the session ids, the binding and
the child process exactly as they were. The messages queued behind the turn are kept for the
person's next one, and the ack quotes them (`stopInputNote`); a second `/stop` drops them and `/new`
lets go of them, each saying which. Callers that answer the person themselves (`/stop`, `/kill`, a
parent's `task-stop` and `/stop`) take the report from `interruptConversation` / `stopWithPending`
and put the note in their own message; `stopConversation` and `killConversation` post it in the
lane for the rest. The child process is left alone unless the turn outlives the cancel — see
[A `/stop` that does not stop the agent](#a-stop-that-does-not-stop-the-agent). It
deliberately does not reach the agent through `agents.getOrCreate` — building a session
for a conversation that has none, in order to stop it, is backwards; the abort travels via
the merger, which only fires it in the `running` phase where a session must exist.

When the merger is idle, `/stop` asks the existing session (`agents.peek`, same reason) to
`stopBackground()`: the harness may be reporting on background work with no turn open, which
the merger cannot see — see [Out-of-turn output](#out-of-turn-output-becomes-a-follow-up-message).
That answers `⏹ Stopped the background work`; only when neither has anything is it
"Nothing is running here."

`/kill` sits between the two. It ends the agent child and keeps everything else — the idle
sweeper's reclaim, asked for by name, and the only way out of a harness wedged in a tool call,
since `/stop`'s `session/cancel` is cooperative and a wedged harness never answers it.
`killConversation` is order-sensitive: it asks the session's `reclaimState` first and refuses
outright on `unresumable` (ending that child would restart the conversation, which is `/new`);
then it calls off pending asks, interrupts the merger, and only then disposes the session — never
the factory's handle, so the runtime `/model` choice survives. Disposing without the interrupt
would let the merger mark the dead turn ✅ and start the queued backlog, respawning the child a
moment after the ack said it was gone. Unlike `reclaimAfterAskTimeout` it does not wait for the
turn to unwind; a turn that never unwinds is the case it exists for.

`/new` is the single context-destroying path in the system, and it clears **every**
agent's id for that conversation: the topic *is* the conversation, so a reset that let
another agent's history resurface on the next `/oc` would be a surprise rather than a
reset. A pre-0.3 `sessions.json` is migrated on first start (`migrateLegacySessions`), so
in-flight work survives the upgrade.

### What `/cd` offers, and in what order

The candidate list is derived, never configured: `workdir-scan.ts` reads `agents[].cwd`
and the directories one level inside it, so a new project appears in the menu by existing
on disk. One level, because recursing turns a menu into a file browser; the root is always
the first option, so a conversation that wandered into a project can get back out.

The ORDER comes from `workdir-usage.ts` (`<configDir>/workdir-usage.json`) — two numbers
per absolute path, ranked by [`core/frecency.ts`](../core/README.md). It is a separate file
from `conversations.json` for a reason that is easy to get backwards: how often a directory
is used is a fact about the **machine**, not about one topic, so a brand-new conversation
should get the benefit of it on its very first menu. (And `conversations.json` is literally
a map of conversation key → record, validated entry by entry, so a usage table at its top
level would be read back as one more malformed conversation and dropped.)

A use is counted where a move actually happened — `setWorkdir` returning `applied`. Not on
`unchanged`, because re-picking the directory already in use is how a user dismisses the
menu (it is the one marked ●), and not on `missing`, because a directory that turned out
not to exist should not earn a place in the ranking. With no usage file, the list is the
scan's alphabetical order, which is what it was before any of this existed.

### Auto-thread adoption

When `autoThread: perTurn` opens a thread mid-turn, the reply moves into it — so the
user's next message arrives from a place that would otherwise key as a *new* conversation,
and the agent would answer its own follow-up from scratch. `TurnRunner` calls
`deps.adoptThread`, and the registry aliases the thread's key to the conversation that
opened it. The alias is in-memory only: after a restart such a thread becomes its own
conversation, which is a self-correcting degradation, unlike discarding context.

### Conversation titles

A Telegram forum topic keeps the name it was created with, so a topic-per-task workflow ends up
as a column of names typed before any work happened. `ConversationControls.nameConversation`
names a lane after its opening message — **once**: it is called at every turn start and acts on
the first only. Following the harness's `session_info_update` instead made topics drift to
whatever was discussed last, and a name that moves costs more than one slightly off; `/title` and
`/new` are the ways to get another. It runs **beside the turn**, so the lane is renamed seconds
into a turn that may run for minutes.

Every early return is a decision: no lane yet (nothing to point at); no `thread` (the address is
the whole chat — renaming a group after one conversation is indefensible); already named (the
once rule); a topic whose name says what it is for (`keepsName`, an iteration's); a naming call in flight (the model takes seconds, and the store records nothing until
the platform accepts the rename); `autoRenameThread: false`; and the platform refusing (nothing is
recorded, so the next turn tries again). The thread and capability checks run *before* the model
call as well as inside `retitleLane`, because thread-less platforms otherwise paid one summary per
conversation that nothing could use. A rename made in the Telegram UI is not detected: Telegram
offers no way to read a topic's name back.

### Idle reclaim

`scope: per_thread` means every topic anyone has ever messaged holds its own resident
harness child, and a Claude Code process is hundreds of MB. So after
`session.idleTimeoutMs` (user-facing, default 1 h, `0` disables) the registry's sweeper
stops the child of a conversation nothing is happening in.

**Reclaim is the restart path, applied one conversation at a time.** A daemon restart
already kills every child and resumes each conversation from the session id in
`conversations.json` — ACP `session/load`. This does that to one
idle conversation deliberately, to get its memory back. Nothing that identifies the
conversation is touched: state, binding, reverse-command token and stored session ids all
stay, and `AgentSession.dispose()` is called rather than `AgentFactory.dispose()` so the
session HANDLE survives too — which is what keeps the conversation's runtime `/model`
choice across the respawn. The only thing a user can perceive is that the next message
waits a few seconds for the child to come back. So a disposed session is not a finished one:
the next start clears `disposed` (`ensureStarted`), and work that ends later on behalf of one
child compares `this.proc` with it instead of reading that flag.

That earlier paragraph in this file claiming reclaim would "silently drop the agent's
context" predates `conversations.json`. It was true when the daemon held the only copy of
which session belonged where.

Four conditions, each protecting against a different way of being wrong:

| gate | what it prevents |
|---|---|
| quiet longer than the deadline | — |
| `merger.isIdle()` | killing work in flight. The clock starts when the last turn ENDED (the merger's `onIdle`), so a task that runs for hours — subagents included — is never a candidate while it runs |
| `hooks.hasPendingWork(id)` | stranding a pending `ask`: a CLI process blocked on a button click is work this conversation is doing from outside any turn |
| `AgentSession.reclaimState() === 'resumable'` | silently restarting the user's task on a harness that cannot reload a stored session |

A reverse command also counts as activity (`handleReverse` → `registry.touch`), so an
agent whose turn ended but whose background job is still reporting through
`fleetherd send` keeps its child. A session that reports `unresumable` is left
resident and said so once, not once a minute.

Verified resumable on the three harnesses in use: `claude` (claude-agent-acp advertises
`loadSession: true`), `opencode` 1.18.18 (same, plus `sessionCapabilities.resume`), and
`agy` (`agy acp` 1.5.1 advertises `loadSession`).

### Automatic review

`review.ts` reads a quiet conversation and, if it has anything to teach, has a reviewer propose
changes to the managed skills; the gateway applies them through skills-store's own rules
(`docs/skills.md#auto-review`). Off unless `review` names a reviewer: an agent (`review.agent`) or
an endpoint (`review.api`). `review.ts` decides when and what; `review-run.ts` how the prompt gets
there and the answer back.

**The trigger is reclaim's own moment, expressed as a sweep.** `eligible` is the whole rule:
quiet for an hour, no turn running, no pending `ask`, and either the child is gone or it can
never be reclaimed (reclaim off, or `reclaimState() === 'unresumable'`). That one predicate covers
the four cases the plan names — the reclaim that just happened, `/kill` and `/new` an hour later,
a conversation a harness will never let us reclaim, and the backfill after a restart (no state at
all, so `reviewCandidatesFrom` defaults it to stopped and takes the idle clock from the library).
It is a sweep rather than a hook on `reclaimSession` because a sweep is also the only thing that
can see the last two cases at all, and because the timer already exists at the same coarse minute.

**Three messages since the last review.** `reviews.json` (`review-state.ts`) holds, per
conversation, the last message id a review saw — the same integer `reviewWindow` uses to decide
what to quote. "Three" counts `role: user, kind: normal` rows, so a scheduled turn or a sub-agent
prompt in the same topic does not count as the person speaking.

**One at a time, a back-off and three tries per batch, and a 24-hour rule for unseen
conversations.** `sweep` is guarded by a flag, so a review that outlives the minute simply makes
the next tick a no-op; it reads the clock per candidate, because without the cap a pass can outlast
the hour. There is no daily cap: the per-conversation watermark is what stops the same conversation
being reviewed again, and a conversation this feature has never seen whose newest message is over a
day old is skipped, so turning it on cannot replay months of history. Once a mark exists — reviewed
or failed — the watermark and the retry time decide. A failed run records a retry time instead of
advancing the watermark, so a broken reviewer is not retried every minute; the third failure on the
same batch gives up, advances the watermark past it, and leaves a failed row in the library saying
so, so an exhausted reviewer cannot hold the single lane forever. And a mark that cannot be written
to disk is held in memory (`review-state.ts`): with no cap, a full disk would otherwise leave the
watermark unchanged and review the same conversation on every sweep.

**A provider with no capacity is not a failed attempt, and neither is a timeout.** A run that ends
with `No capacity available`, or with `UNAVAILABLE` and a standalone `503`, records `capacity: true`
and waits `REVIEW_CAPACITY_RETRY_MS` (an hour) without moving `attempts`. A timeout does the same:
agy retries a 503 itself with no give-up limit (1.5.1 retried past attempt 5), so it can still be
waiting when `REVIEW_TIMEOUT_MS` kills it, and the kill leaves no result event or stderr to read.
Failures that happen at once — a spawn error, ssh refused — never reach the timeout and stay
ordinary, counted failures. The exemption stops after `REVIEW_CAPACITY_MAX_ATTEMPTS` (12) in a row,
about 18 hours with an hour's wait and up to 30 minutes each; after that the same failure is counted
and the batch can be given up on. Two scheduling rules keep the lane from starving everything else:
a conversation whose mark says `capacity` sorts behind conversations without it, and a pass stops
*starting* reviews after `REVIEW_PASS_BUDGET_MS` (40 minutes), leaving the rest to the next tick.
The review already running is never cut short, so a pass can last 70 minutes.

One known limit: `host.run` has no gateway-side deadline, only the host-side `timeoutMs`, so an ssh
link that drops mid-review leaves `sweep` busy until the host's timeout fires. Not addressed here.

**The reviewer cannot write.** Three routes (`review-run.ts` runReview), each measured on
2026-11-07 with a prompt asking it to read a file outside its directory, write one and run a
command (project-scripts/talkcode-review-tools):

- `review.api`: one `POST <url>/chat/completions`, the prompt as one user message. No tools exist.
  A non-2xx is a failure carrying the body; a timeout is capacity, as on every route.
- an agy agent: one `agy -p` on the agent's machine, in an empty directory removed afterwards,
  with every permission class denied (`AGY_NO_TOOLS`). Measured on agy 1.5.0 (2026-11-04), and
  both halves contradict the plan: print mode WITHOUT `--dangerously-skip-permissions` still
  auto-approves file writes, and `deny: ["*"]` denies NOTHING (`"*"` names a permission class
  literally). The explicit list refuses `write_file`, `command`, `read_file` and `mcp`. Not
  `agy acp`: on 1.5.2 it has no `--settings` and loads no CLI settings at all, and its read and
  write tools ask nobody.
- any other agent: one ACP session of its own (`runAcpReview`), spawned like a conversation's —
  here, or through `RemoteHost.spawn` on its host — but in an empty directory under the host's
  `~/.fleetherd/reviews`, with `mcpServers: []`, no fleetherd token in its environment, and a client
  that advertises no fs, terminal or elicitation and refuses every `session/request_permission`
  (`refusePermission`). `acpReviewLaunch` adds the harness's own switches: claude
  `_meta.claudeCode.options {tools: [], settingSources: [], strictMcpConfig: true}`; opencode
  `OPENCODE_CONFIG_CONTENT {"permission":"deny"}`; codex `CODEX_CONFIG` with `shell_tool` and
  `unified_exec` off, and `INITIAL_AGENT_MODE=read-only` so its one remaining tool, apply_patch,
  has to ask — and the refusal cancels the turn, which `driveAcpReview` reports as a failure
  naming what was refused. `custom`, `gemini` and `dsh` get `review.args` and nothing else. The
  session never touches the registry or the library, so it is not a topic and never a candidate.

What a harness cannot switch off may still read outside the directory; writes and commands are
held by the refusal. That is the security contract (AGENTS.md invariant 8). The runner is
injectable (`ReviewDeps.run`) so no test starts a model; `review-run.test.ts` drives the ACP route
against a fake agent and the api route against a stubbed `fetch`.

**The prompt goes on stdin, not in argv.** Linux caps one argument at 128 KB (`MAX_ARG_STRLEN`),
and the conversation window alone is 40k characters — ~120 KB of Chinese — before eight used
skills at 20 KB each. Measured: a 360 KB `-p=` fails with "Argument list too long", and a 231 KB
review prompt through stdin answers normally. So the reviewer runs agy in its headless print
mode: `--input-format=stream-json --output-format=stream-json -p=`, one NDJSON
`{"event":"user","message":{"content":…}}` frame on stdin, the answer read off the `result` event
(and the `agent_response` deltas before it). Remote reuses `RemoteHost.run`'s body as the child's
stdin, so the temporary directory stays empty.

**What the prompt holds.** The rules, the skill catalog and the categories in use, the text of
the skills the conversation used (a `fleetherd skills` read or write and the native `skills` tool's
`show` count), then of up to three more whose name, description or category best match the title
and the person's messages, and the reference files of all of them that best match those, quoted
within 30 000 characters beyond the used skills' `SKILL.md` (`ReviewService.skillsInFull`,
`review-related.ts`: before 2026-11-09 three reviews wrote three references on one subject into
antigravity-config, never having been shown the skill), the skill files the conversation wrote with what they hold now
(`ReviewService.writtenFiles`: the skills repository's commits whose `Fleetherd-Conversation` trailer
names it — `conversationSkillFiles` — plus `writtenSkillFiles`, the write-type calls in
`reviewWindow`'s `skillCalls`; quoted up to 8 000 characters a file and 20 000 in all), every file
in `instructions/` (`standing`, read per review through `standingInstructions`; unreadable is
logged and the review goes on without it), and last the conversation — without tool calls (see
`history/README.md#what-a-review-reads`). The written files are there because on 2026-11-06 a
review created `vlt` an hour after the person had the agent write that very skill in another
library, and on 2026-11-07 one added a rule to server-ops' `SKILL.md`, twice, that the agent had
written into a reference with `fleetherd skills write-file` — a Bash call the tool-row scan cannot
read, and a name it would not have quoted anyway. The standing rules are there because two of the
first thirteen suggestions were already in them; every file rather than `common.md`, because the
review suggested `claude.md`'s rules back too.

**Who writes.** Only the gateway, one change at a time through `createSkill` / `patchSkill` /
`writeSkillFile` (`applyChange`). The reviewer's `edit` is exact replacements, each of whose
originals must occur exactly once in the version it was shown (`applyEdits`); the gateway computes
the new file and writes it through `patchSkill` or `writeSkillFile`. `patch` — the whole `SKILL.md`
retyped — is no longer offered and is refused if it comes anyway: on 2026-11-06 it took 18 000
characters to add two lines to server-ops, and changed an unrelated word on the way. `write-file`
is for a new file only, and one its `SKILL.md` does not point to is refused: new files are applied
after every other change of the answer, so the `edit` (or `create` body) that links one may come
anywhere in it, and the check reads the store after those ran. An `archive` is never applied — it
is filed as `suggested` when it names an active skill (and `into` another one), refused otherwise,
and left to the person on the Reviews tab. A change the store refuses — a taken name, a file outside the three
directories, a version that moved while the reviewer was thinking — is dropped and logged; the
rest of the answer still applies. An `edit` is recorded as the `patch` or `write-file` it amounts
to (`recordedAction`), so the Reviews tab keeps its three verbs. The reviewer's own output and the prompt are filed in the
library as a `review` session, which search and `list` leave out (`history/store.ts`).

**What the person sees.** One line, and only when something changed: the skills, the `revert`
command for each (or `archive` for a create), and any preference the reviewer noticed. No change,
no line — a review that says "nothing to do" every hour is noise.

**What the library keeps.** `record()` files the session (prompt + raw answer, or the prompt alone
when the run failed); `writeResult()` then attaches the result row — each change with `applied`,
the store's `error` when it refused one, the `revertId` a `revert` names, the preference
suggestions, the shape-check rejects, and the outcome `classifyReview` derives from them. A failed
run is filed too, so "why was this conversation never reviewed" is answerable from the web UI
instead of only from the log. `review-panel.ts` turns those rows into the Reviews tab's entries,
gathers the pending suggestions across the newest 200 reviews — preferences, less any the
standing instructions already contain, and archive suggestions whose skills are both still
active — less the ones dismissed in the same `ReviewStateStore` the sweep writes
(`dismissedPreferences`), and marks an old review
(raw answer only, no result row) as inferred. `review-result.ts` holds the wording and the
classification both sides share. The panel's one write is dismissing a suggestion, to
`reviews.json` alone; nothing on it touches a skill or a review — the undo is the command the row
names, and the page's Archive button posts to the Skills tab's own operation.

## Scheduled tasks

An agent registers them (`fleetherd schedule add …`, documented to it on demand by
`fleetherd help schedule`); the daemon keeps and runs them. The decisions are
[`core/schedule.ts`](../core/README.md) — when a task next runs, whether a late run is still worth
making, every sentence said about one — and the files here do the timing and the IO.

**Why the gateway schedules at all.** The harnesses have schedulers (Claude Code's CronCreate), and
they live in the harness PROCESS — which this daemon reclaims after an idle hour and restarts on
every upgrade. A "every morning at 8" made that way is gone by lunchtime. A task here is a file and a
timer in the one process that is always up. The harness tools are left enabled: the gateway does not
edit an agent's toolbox, and the help page says which one survives.

```
schedule add ──IPC──► ScheduleService.add ── core buildTask (every rule, every refusal) ──► ScheduleStore
                                         └── card posted in the caller's conversation (the daemon's words)
schedule edit ──IPC──► ScheduleService.edit ── core editTask (the same buildTask, over the old task) ──► ScheduleStore
Scheduler.look ── core decide ──► run │ skip │ missed │ expire │ done
      run ─► ScheduleService.run ─┬─ bash  → shell-run (process group, tail + log) → result posted
                                  ├─ fixed → notice, then registry.runScheduledPrompt in THAT conversation
                                  └─ new   → registry.openScheduledConversation (new topic, or throwaway)
                                             → notice → runScheduledPrompt → released if throwaway
```

What each piece is shaped by, one line each:

- **At most once.** `lastPlannedAt` is written before a run starts, so a daemon killed mid-run does not
  make it again on restart. The next run is the first planned time after it.
- **A command here that was cut off with the gateway is recorded and told at the next start.** No later
  gateway can take one back as it does a host's, so the write before the run also leaves `going` on the task
  (when it started, its planned time), and the one after it takes that away. `recordCutRuns` settles what is
  still there, before the scheduler starts: on record as `interrupted` first, then told as any end is
  (`announce`: `--notify`, `--wake-on`, the topic it would have had), so another restart repeats neither. It is
  not a run in flight meanwhile, or a time that fell due during the outage would be skipped as "still going",
  but a restart waits for it (`runsHoldingRestart`). How long it ran is not known and not said; what it had
  logged by then is. Once the command is over, `going.ended` holds what it came to (`commandOver`), since the run
  goes on for as long as the turn it woke: a gateway killed then leaves that on record, tells nobody again, and
  never calls a finished command interrupted. Prompt runs and commands on a host have no such mark.
- **Catch-up is one run, the latest.** A run missed by less than `CATCH_UP_GRACE_MS` (1 h — the update
  that restarted us) is made once when the daemon comes back; older is recorded `missed`. After a long
  outage an every-minute task makes one run, not a burst.
- **No overlap.** A run due while the previous run of the same task is still going is `skipped`.
- **A host that is away is waited for `HOST_WAIT_MS` (10 min), never for as long as it is gone**, and a
  run that waited it out is void. Requests queue through an outage by design (`remote/host.ts`), so the
  bound is the schedule's own: a command's `run` carries a `Patience` (that long to go out, its timeout
  plus that long to answer), and a prompt run asks `RemoteHost.answers` before it opens or says anything
  (`waitForAgentHost`), a round trip because a connection whose host has just gone still reads as up.
  Both end as a command that never reached its host does (`BashOutcome.hostAway`, `hostAwayText`); a
  prompt's failure goes to the conversation it would have joined and marks it, else to the alert topic.
  A run carried over a restart has the same bound (`carriedWait`), and a prompt run still waiting holds a
  restart (`runsHoldingRestart`), because it is no turn yet. A host never reached fails at once, as before.
- **A wake whose agent's host is away waits outside the run** (`wakeOrHold`), usually the very host the
  command was for: inside it, the run would last as long as the outage and every later one be skipped.
  The topic is marked and says so; one wake a task is kept, its latest, and counted once against
  `--wake-max`. In memory only: after a gateway restart the topic's mark is what is left.
- **One timer, capped at a minute.** Re-armed after every look for the earliest thing due, so a host
  clock that jumps costs at most a minute and no timeout comes near Node's 2^31 ms ceiling.
- **A fixed-session run is a SOLO turn** (`InboundMerger.enqueueSolo`): it waits behind the turn
  running there, is never handed into it or merged into what the user is typing, goes behind the
  user's own queued messages, and gets no reactions (there is no platform message). The reverse does
  not hold — a message typed during it is handed into it like into any turn.
- **A fixed-session task lives 24 h** (`FIXED_SESSION_WINDOW_MS`, the operator's rule): a topic a
  schedule talks into forever grows a context nobody reads. `--at` beyond the window, or a cron with
  no run inside it, is refused at registration; at the end it is marked `expired` and kept (visible,
  deletable, not resumable), and a line says so where it ran.
- **A fixed-session prompt that comes long after is refused once** (`core/schedule.ts` `withReason`, limit
  `schedule.keepContextMs`, 50 min): the model's cache of the conversation has expired by then, and the run pays for all
  of it again. `add` and `edit` say so to every agent alike, here or on a host, through the CLI or the tool, and store
  nothing; `--keep-context "<why>"` goes through. The service adds only who asks (`Asker`): `addFromPanel` and
  `editFromPanel` are a person and are never refused, and a caller of the external entrance is not told of an option
  it has no command line for. The limit is read from the config for every task, so `/setting keep-context` and a reload
  hold at once, and no reverse command reaches it. Waking commands and `schedule background` are not looked at: they
  go on with work in hand. Measured 2026-12-25 on a month of Claude Code sessions: 15 of 15 scheduled runs within
  50 minutes hit the cache; 5 of 5 past 62 minutes missed it and wrote 73,000 tokens again on average, against about
  24,000 for the first request of a new session.
- **A topic keeps its agent** — so a fixed-session task for another agent is refused at registration,
  and a run that finds the topic answered by someone else (after `/new`) is skipped with a line,
  never rebinds.
- **A new-session run gets a topic where the platform can open one without a message** (web UI,
  Telegram forum groups), created already named `[agent] ⏰ name · time` and recorded so the namer
  leaves it alone; the user can carry on in it. Elsewhere it runs in a throwaway conversation
  (`schedule#<id>#<planned>`) that posts into the target and is released afterwards. A topic that
  comes back with an empty lane (Slack's `thread_ts` with no message) is treated as no topic:
  posting into the channel instead would put the run into the person's own conversation.
- **A daily-session run keeps one topic per local day.** The first run of the day opens it (same
  shape as a new-session run), names it `⏰ name · YYYY-MM-DD`, and records that day and topic in
  the task; later runs that day — including a catch-up whose planned time was before midnight —
  join it, and the next day opens a fresh one. The day is the task's own `tz`, taken from the
  run's planned time. A restart reads the topic back from `schedules.json`; a topic deleted
  meanwhile is reopened on the next run — the web UI answers `hasThread`, and elsewhere a post
  into the topic that fails clears the record. There is no throwaway fallback: a platform that
  cannot open a topic with no message is refused at registration (`standaloneThread`), a create
  that fails or comes back empty fails the run and says so, and consecutive runs failing the same
  way are reported once rather than on every run.
- **A new- or daily-session task can name its model** (`--model`). The id is checked at
  registration against the agent's own `/model` list — the caller's session for its own agent, a
  throwaway one for another — and a name it does not offer is refused there, with the list. Each
  run then applies it through `session.setModel` (the `/model` path), with the session brought up
  first so the harness answers now: `applyModelPreference` at spawn is best-effort and would keep
  its default, which is right for an operator's config typo but not for an explicit instruction,
  so a refusal here fails the run and says why. A conversation that already has an override is
  left alone — that is the task's own earlier application in a daily topic, or a person's
  `/model`, and the person wins. A daily task also records a person's `/model` in the day's
  `daySession`, because that override is in memory and a restart would otherwise let the next run
  put the task's model back. A fixed-session task runs in a person's topic and keeps its model, so
  `--model` is refused for it.
- **`schedule edit` changes anything add takes, and keeps the id.** `ScheduleService.edit` merges
  the task with what was given and hands it to the same `buildTask`, so every refusal is add's; only
  after it passes does anything get written, which is why a refused edit leaves the file untouched.
  What a task IS changes too — prompt ↔ bash, `--session`, and `--channel`, which `editContext`
  turns into the new target (a platform that is not running is refused, as add refuses it; the
  task's own target on a down platform still edits). The id, `createdAt`, the tags, `runs`, the
  history, `lastRun` and the state stay, whatever changed: they are the record of what this id did,
  each run naming its own conversation. A fixed-session task keeps the 24 h window it was registered
  with while it stays fixed in the same conversation (an edit must not extend how long a schedule
  may talk into someone's own conversation); one that becomes fixed there or elsewhere starts the
  window add would give. A changed time rule starts from the edit (`lastPlannedAt` = now), so a task
  edited at 10:00 to "0 9 * * *" waits for tomorrow instead of firing a catch-up run that never
  existed; a change that leaves the time alone keeps it, so a rename cannot swallow a run that is
  already due. A moved task's card goes to where it posted before as well as where it posts now.
  A daily task whose agent, directory or target changed drops today's `daySession`: the
  day's topic keeps its agent and its directory, so the next run opens a new topic for the rest of
  the day, and the earlier one is left as it is (like yesterday's). A bash task's `--host` is the
  machine it runs on, and `--host gateway` (`GATEWAY_MACHINE`, the word `task-agents` prints) the
  gateway's own — `null` in the input, which has no `hosts:` id; a host configured under that name
  keeps it. Editing a task whose run is in
  flight is refused — that run is using the old values and, for a daily task, would write the old
  day's topic back over the edit. A task whose directory belongs to one machine and whose runs
  happen on another is refused by `add` and `edit` alike (`cwdHostProblem`, against `hostOfTask`):
  a `--cwd` belongs to the machine the command was typed on (the CLI resolved it there), `add`'s
  default to the registering conversation's, and the directory an edit keeps to the task's machine
  before the edit — so `add --agent` / `edit --agent` naming an agent on another host is refused
  while the task carries a directory from here. `--host <id>` is the explicit way through: it says
  the `--cwd` given in the same command is that machine's, the directory is checked there with
  `test -d` over the host's own link (`dirOnHostProblem`), and with no `--cwd` the task starts in
  that machine's own default directory instead of the caller's. A `--cwd` under `--host` must be
  absolute, refused at parse time: the CLI resolves a relative path or `~` against the caller's
  directory, so it would arrive naming a place on the wrong machine and nothing downstream could
  tell. Without `--host` the rule is unchanged, and the refusal names both ways out — `--host`, or
  the command from a conversation on the task's machine. Nothing is written until every
  check passes, and
  the task is re-read after the one `await` (the model list): a run that finished meanwhile, or a
  delete, is reported rather than overwritten, and `Scheduler.update` refuses an id that is gone.
- **A bash run is not an agent**: `bash -lc` in its own process group (killed whole on timeout — `a |
  b` forks), the daemon's environment minus the reverse-command token and the variables its config
  takes secrets from (`secretEnvNames`, security invariant 5), a 16 KB tail kept for the chat
  and the full output in `<configDir>/schedule-runs/<id>/` (20 per task). Longer than 3000 characters
  inline, the log is attached.
- **Every run speaks first, and a run that did not deliver speaks too.** A notice before an agent
  run, the result for a bash one — output that arrives unasked always says which task produced it.
  A run that ended failed, one skipped because the previous run of the task was still going, and
  one missed because the gateway was down each post one line to the task's target (a new/daily run
  to the topic it opened; see the next point when there is none), deduplicated by REASON — `reportFailure`, keyed on `lastRun.error`, not
  on its status: the two skip paths record `failed`, so a status comparison let the same skip line
  through every time. A turn that ends failed is the case this exists for: the merger posts nothing
  on its own, so before this the start notice was the last thing the chat ever saw.
- **Everything a schedule posts goes through `ScheduleOutbox.send`** (`schedule-outbox.ts`), which
  picks the address by what is posted, because on a `topicOnly` platform (the web UI) `web:main` and a
  deleted topic take no messages. A `card` is left out there. A `result` or a `notice` goes to the
  task's alert topic, stored as `alertTopic` and opened with `createThread` directly: no conversation,
  no agent. Never to `createdBy`: of the tasks it was measured on, most had lost the topic that
  registered them. `send` answers a note when nobody could be told, which goes first in the run's
  `error` (`withNote`; the scheduler cuts it at 200 characters), so the reason differs from the next
  run's and the dedupe lets that one try again. A `fixed` run whose target is unreachable runs as
  `new` (`sessionNow`), decided at the run, so stored tasks need no migration. On every other platform
  a failed send is logged and nothing else, as before.
- **A failure marks the topic it was said in**, through the `setActivity` a failed turn uses, so the
  page lists and pushes it. Which runs count is core's `countsAsFailure`; the outbox marks once the
  message is posted, and only a topic the task opened (`Outgoing.own`) or its alert topic: any other is
  an agent's to report on, and a coordination topic is nobody's here (security invariant 11). A reason
  the last run gave already is not marked again (`saidLastTime`, the test `reportFailure` posts by). An
  agent's turn reports itself, so a run that woke one is marked only when no turn ran after all
  (`commandMarks`, `unwoken`). The mark carries no `TurnOutcome.reason`, which every failed turn has:
  that is how `recovered`, called when a run succeeds in a day's topic, takes off the schedule's own mark
  and nothing else, after a restart too, with nothing added to `schedules.json`. What an agent had left
  under it is put back, from memory. In an outage a task due more often than `HOST_WAIT_MS` alternates
  "offline" and "still going"; `saidLastTime` looks past the one for the other, so each is said once.
- **Every command run has a topic where one can be opened unannounced** (`capabilities.quietTopics`, the web UI alone: in a
  chat app a new topic rings). `--notify` decides who is told, not whether there is a record: a run it does not pick goes
  to the topic it would have had, `quiet` (`keepQuietly`), so the page counts nothing, marks nothing and moves nothing,
  and no `--notify-channel` hears of it. A task that posts into a topic somebody named leaves a quiet copy a day as well,
  always quiet since the message there is the notice; that topic is the task's `daySession`, so what holds for a daily
  one (restart, deletion, edits: `sameDailyTopicScope`) holds for it. A command its own conversation waits for opens
  none, and its record names that conversation. A quiet run that can have no topic is not a failure and nobody is told;
  its record says why (`schedule.noTopic`).
  A topic the page clears away to make room is told to the daemon (`useQuietGone` → `forgetUnused`), or every run would
  leave a record in `conversations.json` for good; one that ever had a turn keeps its own. No turn records the lane of a
  command's topic, so the task's page finds it by the key (`ConversationRegistry.placeOf`).
- **A task keeps its last 20 runs** (`history` on the task, newest first, capped by
  `MAX_RUN_HISTORY` because the whole task is rewritten on every run): time, status, duration,
  exit code, error and the conversation the output went to. Missed and skipped runs are in it too,
  and `schedule show` prints it. `lastRun` stays the single line lists show.
- **`schedule run <id> --wait [duration]`** starts the run exactly as run-now does and answers when
  it ends (`Scheduler.runNow` hands back the run's promise), with the record `schedule show` would
  print. The wait is 10m by default, at most 1h, refused in words outside that range; when it runs
  out the answer says the run is still going and the run carries on — the output still reaches the
  conversation and the history still keeps the record.
- **What a run comes to can go on an iteration's list as well** (`iterate` on the task; `bring`): a
  command's output or the last reply of a prompt's turn, cut and labelled by `core/schedule-result.ts`,
  whatever the chat hears of it. How much of an output was left out is counted in `raw`, the bytes as they
  were written: as text, what is no UTF-8 is longer. It is put there in the tick the run ends, before
  anything is posted and before an agent is woken with it, because those take time and a gateway that goes
  away then would lose it. `bringing` on the task, written before the run, is what is left when that tick
  never came: at the next start `recordCutRuns` writes an `interrupted` run that says nothing was sent,
  unless the list has it all the same (`hasBrought`). So it is there once or the record says it is not, and
  it is never sent again. What the record says of it is in the run's `error` in `history` and not in
  `lastRun`, by which a repeated failure is told to be the same. The reply is that turn's own: one from
  before the run, or of a turn the schedule did not start, is somebody else's (`daemon.ts` `lastReplyIn`).
  Under `delegation.confirm: true | 'first'`, only `addFromPanel` and `editFromPanel` set which iteration and
  an edit from a conversation may not change what a connected task runs (`assertMayChangeWork`,
  [security invariant #6](../../AGENTS.md#security-invariants)). When `delegation.confirm` is `false`, an
  authorized own agent may also pass `--iterate <id>|none` and edit connected work (posting a main-topic audit note).
- **An ended task is archived a day later** (`Scheduler.tidy`, at start and hourly; the rules are
  `core/schedule-archive.ts`): out of `schedules.json`, which is rewritten whole on every run and read
  whole by every `list`, into the directory of its logs. Whatever reads a task by id goes through
  `ScheduleService.get`, which looks in both; whatever runs or changes one goes through
  `Scheduler.get`, which does not, so nothing in the archive can run. The logs of a task in neither
  place are deleted, unless a task may only be unreadable (`ScheduleStore.intact`): the file was missing
  or did not load whole at this start, or `schedules.json.damaged-<time>`, the original an earlier start
  set aside, is still beside it. Without the second, the start after would find the rewritten file good
  and delete the lost tasks' logs. Repairing one: `docs/scheduled-tasks.md`. The web UI gets the
  archive's size with the list, its pages on request, and the names of the archived tasks its topics
  belong to — without those, their sessions would read as a deleted task's and lose their priority.
- **Cards are the daemon's.** Register, edit, pause, resume and delete post the task's card in the
  caller's conversation, never left to the agent's retelling — and in the task's target
  conversation as well, because whoever will read the output is the one a change is news to
  (pause, resume and delete included: the target stops, starts or stops for good receiving the
  task). The answer names the places that took it (`ScheduleTaskView.carded`): a call from outside
  that gave no topic may have none, and is told so, to tell the person itself. The prompt is quoted in full rather than cut at 200 characters, chunked by RENDERED length
  (`splitByMeasure` over `measureRendered`: WeCom counts UTF-8 bytes, and rendering expands). An
  edit's card is told against the task it started from (`before`): what changed, and the prompt
  quoted only when the edit changed it. A platform declaring `scheduleCard` (the web UI) gets the
  card's data with its text instead, in one message, and draws it (`core/schedule-card.ts`). A
  manual run posts no card — its own output is the record. `/setting` (below) answers in its own
  message instead of posting a second one.
- **Trust.** Registering needs a reverse-command token — an agent the operator already runs with
  full tool access — so a bash task grants nothing that agent could not have written into crontab
  itself, on its own machine. On the gateway's it would, so `commitAdd` and `commitEdit` refuse a
  command there to anyone but a person or an agent that runs there (`assertMayRunOnGateway`,
  [security invariant #5](../../AGENTS.md#security-invariants)), unless `delegation.confirm` is `false` and the
  caller is an own agent on a host (non-hosted external callers are still refused, and gateway secrets are never passed). What IS new is persistence past the session: a prompt-injected agent's task outlives the
  conversation that planted it. That is what the cards and the `/setting` list are for — nothing
  is scheduled that the user was not shown — and why the task file is 0600. `access.allowFrom`
  remains the gate ([security invariant #1](../../AGENTS.md#security-invariants)).

`/setting` reaches the tasks through one extra button after the settings rows. They are not rows —
every row is a config.yaml value with a parser and an ack — so the button edits the settings message
into the task menu (`core/schedule-menu.ts`), and "◀ Settings" edits it back: one message, handed
between `pendingSettingsMenus` and `pendingScheduleMenus` under the same reqId. Pause and resume are
one tap; delete asks twice. Where there are no buttons, `/setting schedule [pause|resume|delete|run
<id>]` does the same by typing and answers with the card.

## Iterations

One agent picks jobs in a project, a second does one, a third checks it by using it, the gateway
merges and hands out the next, for days. `docs/iterations.md` is the person's page. The rules are pure and in
[`core/iterate*.ts`](../core/README.md#iteratets): `reduce` is the only writer of the state, `stepsOf`
says what is due. `IterateService` runs that and keeps nothing of its own that matters, so **a restart
is: load the state and ask again**. Every step can be done again from its start, and an answer carries
the `gen` it was started under and is dropped once that has moved on.

```
hook, command, click, timer ─► poke ─► pump ─┬─ a turn that was owed is over ─► collect ─► reduce
                                             └─ stepsOf ─► send │ pick │ begin │ prepare │ merge ─► reduce
a job the person took ─► land, beside it, one at a time in the copy the gateway merges in
```

**Where jobs are done** is an `IterateSite` (`iterate-site.ts`): copies that are merged (`iterate-git.ts`), or the project's
directory itself (`iterate-place.ts`, `inPlace`). The second gets nothing ready and merges nothing, and the gateway never looks
at what is in it: `reduce` takes a job from `work` to `check` or straight to its end, so none of the steps, queues and looks at
the project below is there for one. `siteOf` is either, `copiesOf` the first alone. Its agents all stand in one directory, so
there is one line, and a job that is not over (`holdsAll`) holds up the rest.

**When a turn is over** is the question that goes wrong first. A hook fires before its turn has
unwound, one can be missed, and a restart forgets them all. So a hook only means "look in three
seconds", everything is looked at again once a minute, and what decides is the registry: no turn, no
open question, no automatic continue waiting, nothing being said out of turn. An agent's own
background work is waited for half an hour at most, and only while the turn has nothing to show for
itself. Work the agent waits on (`BackgroundTask.holds`) keeps its turn open, and so do sub-agents it handed work to, without an end: it has a turn
of its own when it is told of theirs (`Delegation.awaitsSubAgents`). A server or a build it
left running does so only while nothing is committed or handed in. A hand-in ends the wait.

- **A failed turn is that turn's failure, not the job's.** It is tried again after 1, 5 and 15 minutes.
  The worker goes on in its conversation, with whatever it committed, and the other two begin again. That
  covers the silence watchdog ending an agent that answered long ago and hung on a sub-agent of its own
  (`sent no update for 600000ms`). What was handed in before the turn broke off stands. When the tries
  are used up and the commit is there with nothing beside it, the check decides whether it is a whole job.
- **A machine that is away is waited for**, with nothing counted, and neither is a copy that cannot be
  read in the first five minutes: a link takes that long to be known as down. A machine or an agent
  that is gone from the configuration is a pause, because it does not come back by itself.
- **Each copy is used by one at a time, and no copy waits for another** (`inCopy`). Preparing has `work/`, a check
  `check/`, merging and landing `merge/`, and showing the main agent the project `main/`, with the message to whoever
  picks. So a merge waits for nobody's turn: `merge/` is the gateway's alone. A step is called off when what is due
  changes under it; a job being landed is not. Two things have a queue across all of them: the look at the project
  (`sync`), or two would report the same commit twice, and what is written that all copies go by, which
  `IterateRepo` sees to itself (`shared`).
- **One merge at a time into a project, whichever of its iterations it is for** (`inProject`): inside the turn for `merge/`,
  first come first served, by machine and directory. It is for the project's checks: beside each other, whoever comes
  second finds the branch moved on and has all of them run again, three times over until it gives up. Nothing would be
  lost without it, since nothing goes in but forward. Whoever waits is in `queued`, which the page shows (`queue`) and
  nothing else goes by; one whose job is called off leaves at once. It is not on record: after a restart everybody
  queues again. The command for once work is in runs in the same turn, so that of two iterations' never go on together.
- **What went in is shown to the main agent as soon as nobody is at work in `main/`** (`catchUp`): not by the merge, as
  it was when both used one copy, and never under an agent that is reading there.
- **With several lines each has its steps done beside the others'** (`takeNext`, `takeBeside`): one that installs or is checked for
  half an hour holds up none of them, and neither does it hold up what is no line's, the main topic and the picking. A lane (`laneOf`) has
  one step at a time, whatever is asked meanwhile, or a message would go out twice; what it is at is in memory only, so a
  restart asks anew. What all lanes share has a queue: `merge/`, the look at the project, and opening topics, since one that
  another lane has just opened looks like one that a crash left over (`leftOpen`).
- **Picking goes on beside a job, the gateway's own steps do not, while there is one line.** One pump does them one after another, a job's before
  the picking's. Three things are waited for each by itself, and none calls another off.
- **A merge holds up nothing but its own line, with one line too** (`takeNext`): it has the project's checks to run and can be behind
  another iteration's, which may be hours. Jobs are picked meanwhile, what was said in the main topic is taken, and
  other lines go on. It is the one step that is done beside the pump there.
- **The main topic is put in the project with the first picking** (`seatMain`), without a word: nothing is asked there
  any more, and what a person writes in a topic no agent was put in gets the default one, in its own directory. Where
  there was a draft its agent is there already, and stays.
- **After Start no turn of the loop's runs in the main topic**, and nothing of the loop waits for the talk there to go quiet: it picks
  and hands out while the main agent answers. That agent reads the copy in `main/`, so a picking that begins
  meanwhile takes it as it is (`showMain`).
- **Only the person clears the main topic** (`clearChat`), at once, with no turn before it or after it. The state says
  what is still to be done (`Iteration.chat`): `clear` until the conversation is a new one with the role's settings, which
  the next gateway process does if this one goes away, and `brief` until the agent has been told how things stand,
  which goes with the person's next words. That process does it before its platforms start (`clearAsked`): words
  that came first would go to the old conversation and count as told. An older state's clearing is finished the
  same way, unless its agent was in the new conversation already.
- **What the main agent does to the list from there is taken as it comes**, by command, or as the blocks at the very end of its reply
  (`takeAll`). It is owed no answer and gets no reminder; what came of the blocks is posted for the person to read (`answerChat`).
- **What a picking hands in is taken one by one**, by command as it comes, or all the blocks of its reply at its end
  (`takeAll`). Each is answered at once, and a job is on its way as soon as it is on the list.
- **A check that is called off is stopped at once** (`partsOver`, `callOff`): the state is at the merge by then, so what its agent
  still hands in is refused, the copy that was made ready for it is given up (`gen`), and the merge waits for neither. It is told by
  the change of the state and not by who asked, since a setting does it as well as the switch of one job.
- **A stop is a pause, or with several lines the end of that one's part until the person says so** (`IterateLine.stopped`). `/stop` on the agent whose turn is owed pauses the iteration, or the loop would
  start it again behind the person's back. `/clear` there sends it the whole message again.
- **A gateway that is stopping** (`hold`) takes in what ends and begins nothing. The project's checks
  are cut off and run again. The turn of an agent on a host goes on into the next process like any other
  (`handover.ts`).
- **One gateway process at a time in the copies** (`oneGateway`, `iterate-gateway.ts`). Once `stop` was called no other command of its is
  begun there, whatever step is half done. A step goes on by itself otherwise, and one that fails since the next process
  has the copy by then is done again from its start (`mended`): it cleared the worker's copy under the worker, whose commit was
  gone or could not be made (2026-12-25). What is still running as the process goes away is on record, on this machine in
  `running/` beside the iteration's log, and the next process begins with nothing in the copies before it is over. It is
  waited for and not ended: it may be moving the person's branch. On a host the helper ends it, when the link is handed over
  or another process connects.

**The person's command for once work is in** (`settings.after`; `runAfter`) comes right after the landings, in the same queue
for `merge/`, so nothing is merged while it runs, and nothing else waits for it. Where it runs is said in one place,
`AFTER_IN` of `iterate-git.ts`: put at the commit with its dependencies like anything that is judged there, and emptied afterwards.

- **Until `begins` was asked it did not run**, and whatever went wrong is tried again like a landing (`afterFails`): the
  machine is waited for, an install that fails is tried again three times, and a job taken meanwhile goes in first.
- **From there on it is never started again by the gateway.** That it is begun has to be on the disk first, and synced
  (`IterateStore.holds`), or it is not. An answer that does not come is a failure that says so: the
  link to the host is gone for good, or the process is. The next process finds `ran` with no result (`start`). One that goes on
  without its gateway is waited for first (`afterLeft`), at the head of the queue for the copies and shown as running: whoever
  opens a copy next ends what still runs there (`endUnfinished`), in the middle of a deployment too.
- **A restart waits for it** (`commandsRunning`, `restart-drain.ts`), as for a scheduled command on this machine: a check can
  be done over, this cannot. Deleting the iteration ends it, which goes on record at once (`remove`), because the deletion can hang on a machine that is away, or fail; pausing and ending do not. An iteration that has ended has nothing to pause: there a failure
  is told in the main topic alone.

**What it may do to the project** (`iterate-git.ts`, where each rule stands beside its command). The
person's repository is read, and written in three places: refs of its own under `refs/iterate/<id>/`, the
branch on the remote, and the branch in the repository when there is no remote. Never by force, never
over changes, never through a hook or a setting of theirs. Everything else happens in one repository
without a remote on the project's machine, and in working trees of it:

```
~/.fleetherd/iterate/<id>/
  repo.git                    bare; its objects are hard links to the project's
  repo.git/fleetherd/         the same repository as the gateway goes by it, with a configuration of its own
  repo.git/worktrees/fleetherd-<copy>/   what git keeps of one copy; any other name in there is a tree an agent added
  main                        read by the main agent, at both its desks
  merge                       the gateway's alone: merging, and the project's checks on the result
  work, check                 the worker's and the reviewer's; work-2 and check-2, work-3 and check-3 for further lines
```

`copyDir(name, line)` is the one place that makes these names, and `COPY_DIRS` has all of them. An agent there can still
read the machine's git credentials. That there is no remote keeps it from pushing by accident; commits that came from
there and went in around the program are found afterwards, and pause it.

**All copies share what git keeps, and an agent can write to it from any of them.** What follows from that:

- **The gateway's git goes by none of an agent's settings.** `git config` in one copy sets it for all, and so do hooks.
  `GIT_COMMON_DIR` is `repo.git/fleetherd` for every command of the gateway's: links to all of the repository but its
  configuration and its hooks.
- **Nor does the next job.** Where a worker or a checker begins, the agents' settings and hooks are put back to what the
  repository was made with (`SETTLE`), and the setup that runs next makes the project's own again. While another agent is at
  work they are put back to what the setup before that one had made of them (`fleetherd/setup`): that agent commits by the
  project's hooks and filters, and an install takes minutes, or fails. In between, what they set stays, unless nobody
  can read it any more. That configuration does not say that the repository is bare: with
  `extensions.worktreeConfig`, which git's own message tells an agent to set, that went for every copy, none of them had
  a working tree any more, and each job after that came to nothing.
- **Every job has a branch of its own, and the project's branch is checked out nowhere.** git has a branch in one tree
  only, and moving one under a tree that has it makes all that is new look like changes of whoever sits there. So `main/`
  is at a commit on no branch, and before the gateway moves a branch, whoever has that checked out is put at the
  commit it was at (`MOVE`), holding the lock git takes for that: they may just be on their way to another branch. The project's branch moves when a job is prepared or handed back, never in between: what a
  worker merges is then what its job is compared with. **With several lines it moves under the others**, so the
  files of a job are told from where it left the project last (`leftAt`), not from its `base` alone, and a worker that only took in what others
  put there has committed nothing. It never moves back: a line that asked for the latest commit a while ago may come after one that
  was told of a later one (`newest`).
- **Clearing away for one copy must not reach into another** (`SETTLE`). A lock is deleted when nobody took it for two
  seconds, since git holds none for that long; one that comes and goes is somebody at work. Its time tells, never its
  inode: most file systems give the next file of that name the number of the last. A working tree an agent
  added goes when nobody of the iteration is at work, when its own files are gone, or with the copy it stands in: the
  agents are told to compare with the old code in such a tree, and one may be in the middle of that. Those of the
  gateway's are never dropped, and are locked against `git worktree prune`.
- **What a setup left beside the commit is ignored in all copies** (`INSTALLED`), by one file in which each copy has a
  part of its own, written anew with each install. Lines that somebody else put there stay.
- **`git stash` is shared**, which the worker is told.

**Commits that went around it** (`foreignIn`) cannot be told by which copy has them any more, since every commit is in all
of them. So it goes by who put one there (`MADE`). What is on any branch or on record in any copy counts as an agent's, but

- the gateway's own merges: `refs/iterate/landing`, and all that `merge/` was ever at,
- all the project was ever seen at (`fleetherd/mains`, a line for each). A copy stands at a commit of the person's until it
  is next used, and its record names that for months. Whoever takes theirs back, words it better and puts it there again
  was reported for it while only the project's latest commit was left out.

What was once found in the project of an agent's is on record too (`fleetherd/around`): it is among those the project was
seen at, and has to be found again when the person took it out and it is back. This takes in what is committed in
`main/`, which it did not with three clones. When a tree, a clone or a whole repository goes, the commits made there go on
record in `repo.git/logs/HEAD` first (`NOTE`), or nothing would know them when they turn up; a job's commit has a ref of its
own as well (`refs/iterate/item/<n>`), for good.

**Of several iterations on one project each looks for what came from its own copies.** Two agents can make the same change, and one
that the gateway merged for another iteration is then like one of here (`besideOf`, from the records of all of them,
those that ended included). What is excused is what such a merge itself brought, its second parent without its first.
Not all that is behind it: a job of the other may have begun from the very commit that an agent here pushed. A merge
that is not on record yet, because the gateway was cut off in between, is known by the job it is of. The iterations
share nothing else but the person's repository, where each writes under its own `refs/iterate/<id>/`.

**A job is held to the places its iteration may change** (`settings.only`) by the names in its diff, both of a file that was
moved, whenever there is a new commit, whether that is checked or not (`core/iterate-reduce.ts` `committedAt`). A merge can still end up elsewhere, in a
file that somebody moved meanwhile: that one waits for the person whatever may go in by itself (`mergeItem`). The three
agents are all told: a worker that is not would keep to the project's rules and bring the changelog along, and a
reviewer would send the job back for leaving it out.

**What is checked is in the person's repository**, as `refs/iterate/<id>/job/<n>`, from before its checker begins until its
job is off the list (`keepResults`). It is the only copy that no agent works in. All of `~/.fleetherd/iterate/<id>/` can go
and what waits for the person can still be taken, and a checker that wrecks the repository and passes the job costs
nothing. It is looked at with every look at the project, for what is missing and for what is over, so a gateway that went away
in between is made up for, and once when a gateway starts, for the iterations that rest, are paused or are over and do not
look at theirs. A job that is under way again keeps its earlier one. Where one cannot be kept (a full disk, a directory of
another user's), the job is not held up: it goes in if it may. If it would wait, it is on the shelf as blocked, with the
reason, so that the person knows it is in one place only, and it is tried again each time.

**An iteration of 3.117.0 or before has three clones**, and goes on without a pause. The order is what makes it safe to be cut off
anywhere: first what waits for the person is kept in their repository, and nothing is touched while that fails; then
`repo.git` is made beside the clones; then each clone becomes a working tree when it is next put at a commit. Until
then a clone is used as it is, so a worker in the middle of a job notices nothing (`at` in `iterate-tree.ts` tells one
from the other). What was committed in a clone goes on record before it is deleted. One that is broken, or leads
elsewhere, is not read, and what only that had is said to be lost in the log.

**A copy holds a commit, what was installed for it, and nothing else** (`IterateCopies.place`). Each time
one is put at a commit, everything in it is deleted, what git kept of it is written anew, the commit is checked out, and the setup
command runs from its start: what a check says, or the checker sees, must not depend on what the copy was
used for before. A build directory of the job before made a broken job pass and a good one fail
(2026-12-23). What was installed is no exception. An older version kept it for as long as it could tell that
nothing had changed, and was wrong in one more way each time it was looked at: `npm ci` builds a
`binding.gyp` from the project's own code, a requirements file names another one, `git clean` does not look
into a submodule, and a setup that only starts something leaves no file to go by. So do not bring that back;
what makes an install quick is the package manager's own cache. A job has it run three times (worker,
checker, merged result), and once more for each time its checks are run without it. The one that is not done
over is for the main agent to read `main/` at the commit it is at already (`stands`); nothing is judged there. What was
installed takes most of the room, so it goes when it is not needed: from `merge/` with the merge, from `work/` and
`check/` when their job is over (`leave`), which leaves the code there and what nobody committed.

Within one run the checks share what they make, so a check that is run again is run with those before it.
Nothing outside the copy is cleared: a global cache, a database, `/tmp`, a server that a check left running.
That a check passed once is not kept either: whether a failure is the job's is found out by running it
without the job, there and then. An install that fails is judged the same way (`equip`): it is the commit's
doing only when the project installs without it at that moment and it fails once more, or a network that was
away for a minute would cost a job.

**Nothing goes into what is not the iteration's own** (`guarded`). An agent can put a link to the project in the place of
its copy, of the repository, or of something git writes to in that, and a `.git` file, `commondir` or `alternates` do the
same without a link. What is done to the copy is done to the person's repository then: their `config` and `HEAD` were
written over that way, and their index deleted. So every git command and every script for a copy runs behind
one check that all of it is its own (`OWN` and `at`, `iterate-tree.ts`): a copy's `.git` may lead to this iteration's `repo.git`
and nowhere else, and that may have objects from elsewhere only where the project itself does. A repository that is not is
given up, and before anything is read from it for the new one, all that leads elsewhere is taken out of it (`SALVAGE`): the
link, never what is behind it. A copy that is not costs that copy alone. Links in `hooks` are left alone: many a project's own setup makes them. A setup that writes to `.git/hooks` by that name fails, since `.git` is a
file in a working tree; `git rev-parse --git-path hooks` names the place in either.

**That a job is in is never told by its commit alone** (`foundIn`). One that is in the project already was put there by the gateway,
which was cut off before it said so: there is its merge, with that commit as the second parent. Or the person put it there, and takes it. Any
other waits for them, and one from before the job began has nothing of the job's in it: that is `blocked`, whoever took it. An agent can leave the
worker's copy at a commit of the project's, and what was then taken for the job's went down as merged with nothing in the
project (2026-12-25). So a copy that is back where the job began has no new commit to check either (`committed`): the one that
was checked stands, and is had from where it is kept.

**A repository nothing works in any more is made anew, all of it** (`mended`), when that check, git or a deletion fails in
it for the second time: the first may have been an agent's git at the same reference. Trying again later would meet the
same, and the ways an agent can leave one in are more than can be put right one by one. The new one is whole before it
takes the old one's place, so a project that cannot be cloned at the moment costs nothing. What the person's repository
cannot fetch from it counts too, if a look says that it cannot be read (`give`, `SOUND`): one damaged object of one
job would keep all others from going in. Of what is damaged, each commit that can be had is brought along by itself.

The copies follow into the new one (`FOLLOW`): each keeps its files, its branch and its commit, though nothing is staged any
more, so an agent at work in one goes on. A gateway that goes away before that is done leaves the old one beside it, and
the next process does it then (`settleIn`, once in each). Where nothing of the old one is left, the worker's copy gets
its place again at the commit that was checked last, or the one the job began from, with its files as they are
(`IterateCopies.work`): what it had committed since is there to be committed once more. So a job under way is lost with its
files alone. The checker's copy needs none of that, since it is made anew every time it is put at a commit, and the main
agent's is shown the project again (`adrift`). What cannot be deleted of a copy, as files of root's that a container left,
stays beside it as `<copy>.old-<n>`, named in the log. When no repository can be made the step fails with a sentence for the
person (`copy.stuck`), which its record and the pause after five of those show. What it is made on is the project's latest commit as
it is on record (`CopiesOptions.main`), also in a process that has not looked at the project yet: with none git takes the
person's HEAD, and a gateway that started with a job waiting and looked at that first made the repository anew, under whoever
was at work. Deleting an iteration never waits for a file it
cannot delete, nor for a project that is gone: the page says what is left, and where.

**What an agent leaves running** (`iterate-strays.ts`) is written to the log and left alone. The gateway sends
no signal to a process it found by looking. The first agent to need a tunnel, a build daemon or a terminal
multiplexer is the one it comes up under, with that agent's environment and directory, and everybody on
the machine uses it from then on; a search that ended what it found took other people's services with it
(2026-12-23), and no rule by name, parent or command line made that safe. So the agents are told to stop
what they started. When a part is over, and again before its copy is used, there is one line for each process
that has the mark of an agent of this copy (`agentMark`), works in the copy and has lost its parent, the
first time it is met, with its command line masked. A look that fails is one warning.

What the gateway does end is what it started and can name. An agent's process and a command that is called
off or runs too long are ended as ever, by their own process group. A check that a gateway did not see the
end of would go on in the copy where it is run again: on this machine its process and when it began are on
record beside the copy while it runs (`<copy>.run`), and the next gateway process ends that process group,
if its shell is still that very one, before it touches the copy (`endUnfinished`). A host's helper does it by
itself as soon as another gateway process connects (`remote/daemon.go` `resetAll`). It asks with SIGTERM, as
a gateway that stops in good order does here: a program that ignores that, under a shell that does not, can
outlive its check in both cases, and is not looked for.

**A job has two topics of its own**, its worker's under the main one and its checker's under that, and each picking has
one beside them (`iterate-topics.ts`). Each is opened by the message that first needs it, after everything else is ready: in a
topic no agent was put in yet, a person's message would start the default one in its own directory. One that
is opened is on record before it is used, and one that a crash left between the two is found again, because
every other topic under these has an agent (`leftOpen`).

- **While a job is under way** its topics are gone back to for every rework and recheck. One the person
  deletes is opened again when it is next needed, and with the worker's the checker's too, which would hang
  under nothing. The main one gone is a pause.
- **When nobody works on it any more**, waiting for the person included, no agent starts there
  (`overIn`; [Routing](#routing-binding-and-conversation-keys)) and those that run are ended (`clearAway`).
  A turn the person began before that is let finish, and the next job's copy waits for it (`busy` looks at the
  former topics too). Its questions are called off: the topic is about to go, and nobody would see them.
- **When it is over**, its topics go off the list, after what was opened under them, and a picking's as soon as that is. `retireThread` says
  whether one can go: not while a page may have it open. It is asked again every minute. Until then the row
  says `over`, which the page does not draw, and which neither asks for the person nor holds a place in a full
  list.
- **Nothing of a topic may be looked up by the role alone.** Between jobs, and before the first message of
  one, there is none. The quota is asked for by the conversation that desk had last (`lastRan`), which is
  kept for that long after its topic is gone.

**What waits for the person is tried against each new commit of the project** (`checkShelf`), by whoever that is from: a landing and every
look at the project ask for it, and with nothing going on the sweep looks every ten minutes (`watchProject`), one look at a time.
`git merge-tree` says yes without a working tree (`goesOnto`). Its no is not believed: it does not know what `.gitattributes`
says of merging, and a git before 2.38 cannot answer at all. So the merge is made then, in `merge/`, without the project's checks
(`collides`), and that gives the files and the commits that changed them. What was found is kept in memory alone, by job, commit and
commit of the project. Nothing is taken off the shelf while nothing is begun: paused, ended, or outside the hours.

**A line there is no more of leaves its copies when its job is over** (`dropLines`, `IterateCopies.drop`): first what git kept of each, with its
commits noted as an agent's, then the directory. Each gateway process looks once for what the one before it did not get to.

**The card of a job** is a message under a name (`SendOptions.card`), sent again whenever its text is another
one, and once for each when the gateway starts. The web UI edits the one that has the name, or posts it. No
message id is kept: a crash can lose the last seconds of a transcript, and the id with them is given out again.

**The page of what was found out has one copy**, `status.md` beside the copies, and two writers: the person on the web
page (`iterate-panel.ts`) and the main agent (`iterate-page.ts`, by `iterate page` or a block at the end of
its reply). Both go through `IterateCopies.writeStatusPage` with the version they read (security invariant
9). For the main agent that version is only half of it: the gateway reads the file and first compares it
with what this agent last saw (`core/iterate.ts` `knownPage`), so what the person saved an hour ago is
noticed like what they save between that look and the write. The agent never handles a version. What a block
could not save is asked for again in the next message, and in the main topic told to the person: the agent was not there to
read the refusal. A conversation that is cleared has seen nothing of it. The file is not hidden from an agent that writes it itself, and a turn that ends with it
changed counts as having written it. What an iteration of 3.116.0 or before had on it is kept beside the log as
`page-before-list.md`: what the state had as that is taken over, and what is on the project's machine before the first
picking is opened (`IterateStore.keepPage`). Where that fails nobody is asked to boil it down, and the failure is tried again like any other.

**A state of an older version is read into this one's shape** (`IterateStore`, `core/iterate-older.ts`). The copy of
the old file is on the disk, whole, before anything is written in its place; until then a crash leaves the old one,
which is read again. Where no copy can be kept the file is left alone and the iteration is not loaded, which the page
says: a gateway that is rolled back does not read the new shape, so the copy is the only way back.

**The records are only in the gateway's log** (`log.jsonl`), and `iterate records` reads them from there. What was
asked and why each step went wrong are nowhere else once a job is over: the state and the pages of
`/api/iterate/records` have the short form, and `IteratePanel.record` gives one whole
([`core/iterate-record.ts`](../core/README.md#iteratets)). A record written again from the state is filled up
from the line before in `IterateStore.append`, the one place that writes the log.

**The list of jobs is changed from the page through events of its own** (`add`, `move`, `cross`), after `mayDo` said yes
and in the same tick as it was looked at (`iterate-panel.ts` `performOnList`). What is gone or begun by then is a
conflict and changes nothing. What an entry waits for is worked out for each reading (`entriesOf`), so taking or
declining the job in its way is all there is to do. A topic's row has only how many entries there are in each state: it
goes out to every open page with every change, and the list itself is read when the row or ten seconds say so.

**What a connected scheduled task brings** (`bring`) is one more rough entry, in the task's name, taken in every state
but `ended`. While nobody did anything about the one before, it takes that one's place (`core/iterate-entries.ts`
`bringEntry`): under the same number as long as nobody was told of that, and under a new one after, which is what has
jobs picked for it. While jobs are picked it is always a new one: whoever picks can look the list up in the middle of
it, and what they write out by a number has to be of the text they read there. One that is gone is refused, and they
are told to look again. The same text again changes the time and nothing else, or a task that runs more often than a
picking takes would have jobs picked without end. A picking under way keeps the one it was shown beside the latest,
until it is over (`onlyLatest`). What it was shown is settled as its message is put together and not as that is `sent`
(`tellList`, `deliver`): a result that comes between the two would else stand under a number whose old text it is
about to write out.

**What it does by the clock** is worked out from the state each time ([`core/iterate-when.ts`, `iterate-routine.ts`](../core/README.md#iteratets)),
in the zone of the schedules (`deps.tz`), and there is no timer for it beside the pump's: that wakes at the next time
there is, and the look around once a minute finds what it missed. What has come due is put down before anything else is
done (`takeDue`), a routine's job with it in one `reduce`, so a gateway that is killed there neither loses one nor does it
twice. A picking that is for a time (`Picking.look`) has dealt with that only once it is over: when nobody could pick,
it is due again within the hour. Where jobs are not picked at the start, the main topic is put in the project by itself
(`seat`), for the person to talk there; it holds up nothing and is tried again each minute. Hours that end when they begin,
and times to look for jobs of which none is within the hours, are refused when they are set, whichever of the two is
set last (`timesProblem`). A change of the limit counts for the picking under way too (`roomLeft`).

| while it is | jobs looked for at a time | a job with its time | a routine |
|---|---|---|---|
| a draft | not, and nothing is noted | written out and done after Start | not, and nothing is noted |
| paused | skipped, noted as `paused` | waits, and is done once it goes on | skipped, noted as `paused` |
| ended | not, and nothing is noted; from now on when it is started again | stays on the list | as with a draft |
| without its machine | once it is back, if that is within the hour; else `missed` | when it is back | comes on the list at its time and waits there |
| short of quota | the picking is opened, and its message waits | waits for its worker's quota | comes on the list and waits there |
| at 20 jobs that wait for the person | as ever, for what lands by itself alone | done | done |
| at 25 | paused, as above | as above | as above |
| slowed down after jobs that came to nothing | all the same, but what it queues waits | done | done, and `unneeded` counts for nothing |
| outside its hours | once they begin, if that is within the hour; else skipped within a minute, noted as `hours` | written out and done | done |

**What the person wants of every job and of every check** (`settings.rules`) stands in the first message of each
conversation, wherever one begins: a rework in a new one, or one that lost its conversation. A message into a conversation
that has it does not repeat it, and a change to it counts from the next that begins.

**What the agents use** goes to the state and the log as each turn ends (`used`), by the conversation it was in
and not by what is due: the turn that was stopped with a job tells of it when the job's record is already
written. The rules are in [`core/iterate-usage.ts`](../core/README.md#iteratets).

**Who may do what** (security invariant 6). Start on the page is the yes for the three agents chosen
there, whose topics are opened without the card. Whatever those propose waits on the card at any setting
(`Delegation.underIteration`), no other conversation can write to them (`Delegation.child`,
`cross-session.ts`), save to the main agent in the main topic (`notHeard`), nor time anything into them (`ScheduleService.assertNotIteration`), whatever became of the
job a topic was for, and no reverse
command accepts, ends or deletes one. `iterate new | set | start | resume` go past the service to `askIteration`
(`iterate-asked.ts`): `leaveOf` says who may, before anything is waited for, since the turn that asks may be over by then; a planner looks at what is to be done and
says it in rows; the card shows those, and after the tap the planner looks again and has to come to the same ones, or nothing
is done. The rows are what the main topic is told as well. How a setting is typed is
[`core/iterate-typed.ts`](../core/iterate-typed.ts)'s, what it may be `core/iterate-request.ts`'s, for the page too. The page is written by its own main agent
alone. The worker is not shown the direction, the page, the list or the records (`look`): that spares it what the
person wrote there for the check, and how a job is checked, which the list and its record have. It stops nobody, since
the files are its own user's.

`iterate-service*.test.ts` run the loop against real repositories with scripted agents, and take the
gateway away in every phase. They are several files because the tests of one run one after another; what they share is
`iterate-world.test-helpers.ts`; `iterate-flow.test.ts` is about picking several jobs beside one that is done, and
`iterate-chat.test.ts` about the main topic, `iterate-asked.test.ts` about what an agent does for the person, and `iterate-many.test.ts` about several iterations of one project and one that is
kept to some directories. The copies have three: what one has to be is in `iterate-git.test.ts`, what they
share in `iterate-repo.test.ts`, and how three clones become that in `iterate-moved.test.ts`.
`iterate-lines.test.ts` and `iterate-lines-git.test.ts` are about several lines and about what waits while the project goes on.
`iterate-restart.test.ts` has the next gateway process come while the last one is in the middle of a step, and `iterate-gateway.test.ts` is about
what that one leaves running. `iterate.integration.test.ts` does them through the real helper.

## `TurnRunner`

One turn, end to end. It receives a narrow DI interface (`TurnRunnerDeps`) rather than
the whole `ConversationRegistry`, to avoid bidirectional coupling: the registry stays the
sole owner of state and lifecycle, and the runner borrows read-only views (`agentIdOf`,
`tokenFor`, `getModelOverride`) plus a few write entries (`setLane`, `adoptThread`,
`touch`).

Per turn it: resolves the platform instance from the batch (a shared-scope conversation
may hop instances between turns, so this is per-turn) → resolves the outbound address
(opening a thread first when `autoThread: perTurn`, so the whole turn lands in it) →
starts a typing keep-alive loop (Discord's indicator self-expires ~10 s) → builds a
`StreamBuffer` factory and a `ToolRenderer` → takes the turn's first workspace snapshot when
the platform shows changes (`turn-changes.ts`, three seconds at most) → runs the agent turn →
final-flushes with the footer → takes the second snapshot in the background, after the reply
has gone.

Two mechanisms worth understanding before editing:

**What the prompt actually contains.** `mergePrompt` joins the batch and adds nothing
about who sent it. No sender name is added in any kind of conversation. The `[<authorName>] `
prefix that used to go on outside DMs was removed because `access.allowFrom` admits one
person here, so it never told two speakers apart. And a Telegram private chat in topic mode
reports `kind: 'thread'`, so that one person's own DMs carried their handle on every turn. A
quoted reply prepends one `(replying to: "…")` line, with no author for the same reason.
Attachments append a block: readable text inlined, anything else as one
`[Attachment <name>: <path> (<mime>)]` line — where it is, not how to open it. A slash command is
passed through bare, since the SDK decides native-command execution by the leading `/`. That is
the whole list: the runtimes add nothing to it, on any turn (see "What a session is given").

**The effects chain.** All stream-event side effects are serialized into one promise
chain (`enqueue`), so "text push → tool-boundary flush → tool bubble → trailing text"
execute in strict arrival order with no interleaving. Failures are swallowed into the
chain — rendering is best-effort — rather than escaping as unhandled rejections.

**`TurnRef`.** The stream callbacks are extracted into `buildStreamHandlers`, so the
"current buffer" and "did we produce output" cannot be bare `let`s (a mutable binding is
not shared across that function boundary). They live in one mutable object read and
written by both ends. Never cache `ref.stream` — it is rotated at segment boundaries.

**Outbound lanes.** Every write a turn makes goes through the shared per-chat budget (see
[`paced-adapter.ts`](#paced-adapterts)), but not every write is worth the same wait:

| lane | what goes on it | under congestion |
|---|---|---|
| `reply` (default) | the body, the footer, error notices, reactions | queued, never dropped |
| `progress` | tool bubbles | superseded by a newer paint, or dropped when stale |
| `typing` | the keep-alive beats | dropped immediately |

That is also why `finalize` ends with `tools.settle(outbound.finalizeWaitMs)` followed by
`tools.abort()`. `settle` returns the moment everything has landed, so in the ordinary case
neither call does anything. When it does not — a chat Telegram has paused for 229 s — the
turn completes and gets its ✅ instead of being held open for the same 229 s, and the
renderer stops trying. The `abort()` is not optional bookkeeping: an armed retry keeps the
whole render alive on a timer, so without it a finished turn would go on repainting its
bubble for the life of the process.

Turn outcomes:

- **Normal**: final flush with the footer.
- **Stopped** (`signal.aborted`, from `/stop`): finalize the partial reply cleanly — drop the
  no footer, no ✅, skip the command fallback.
- **Failed**: log the stack, deliver what the turn had produced (the same no-footer
  finalize as a stop), then send a capped (300 char) `❌ This turn failed: <reason>`
  in-channel and rethrow for the merger to mark ❌. The flush is not optional: text is sent
  when its segment completes, so everything after the last tool — usually the conclusion —
  exists only in the buffer until finalize, and skipping it threw the answer away
  (2026-09-29, `turn-failure.test.ts`). The reason is surfaced because the
  runtime error messages (`auth_required`, startup/turn timeout, command not on PATH) are
  written to be user-actionable — a bare ❌ reaction wastes them.
- **Command with zero output**: some harness built-ins (`/compact`) produce a
  marker-only shell that the harness strips to nothing, leaving the chat silent. A
  fallback note is sent instead.

The **per-turn silence watchdog** (`session.turnTimeoutMs`, 10 min) bounds *silence*,
not total turn length — the timer resets on every agent update. On trip the subprocess is
force-disposed and the turn fails.

Silence, though, has more than one cause, and the watchdog can only report the silence.
`harness-log.ts` closes that gap for harnesses that admit their failures **only to their
own log file**: opencode retries an upstream rate limit internally, reporting it neither
over ACP nor on stderr, so every affected turn read as "hung" ten minutes later
(2026-09-17). The daemon's ACP session id appears verbatim in opencode's log, so one
conversation's errors can be picked out of a log shared by all of them:

- **During the turn** (60 s poll, only for harnesses with a probe) each distinct reason is
  announced once through `onNotice` — a separate message, never folded into the agent's
  own reply.
- **On timeout** the log is read once more *before* `dispose()`, which would destroy the
  session id the lookup needs, and the reason is appended to the failure message.

It never ends a turn: a logged error is evidence something went wrong, not that the turn
is lost — opencode often retries and wins. A missing file, a renamed field or an
unparsable line yields nothing, which puts the message back to exactly its old text.

Claude Code's equivalent is its API retry loop, and that one can be heard over ACP, but
only if the client asks. Reported 2026-10-06: the API gateway failed for ten minutes, and
Claude Code retried silently until the watchdog failed the turn as "hung".
claude-agent-acp turns each retry into a typed failure record (its private AIR
`sessionFailure` extension), and sends those records only to a client that advertised the
capability at `initialize`. The runtime advertises it for the `claude` harness only (see
`session-failure.ts`). Then:

- Each retry is a `session_info_update`, so it re-arms the watchdog like any other update,
  and is announced through `onNotice` once per cause, not once per attempt.
- A turn that fails anyway **resolves** `end_turn` with the record in `_meta`, where the
  old contract rejected the prompt. `runTurn` reads it and fails the turn with the
  record's title, so a failure can never be reported as a success.
- A failure with no turn (a background cycle's own) is announced through the follow-up
  sink's `onNotice`, without opening a background-update message.
- Records that `session/load` replays from history arrive before the first prompt and are
  only logged.

The before/after was reproduced against the real adapter and Claude Code with a fake API
answering 503 (`project-scripts/aa-air-failure/`): without the capability the turn failed
as hung while Claude Code was still retrying, and with it the turn ended with the
provider's own error text.

**A refusal is a failed turn — always when it names a cause.** `stopReason: "refusal"` is ACP's
"the agent refused to complete the request without answering". An empty turn that ended that
way used to unwind as a normal `turn complete`: no ❌ in the chat, a sub-agent card that said
finished with no reply, and no `hooks.turnFailed.continue`. `runTurn` fails a refusal that
carries CodeBuddy's cause (`readPromptRefusal` in `session-failure.ts`) whatever the turn had
already streamed — a 429 after a tool call is still a rejected turn. Only an unnamed refusal
consults `trackVisibleOutput`: claude-agent-acp sends `lastRefusalExplanation` as an ordinary
`agent_message_chunk` before its refusal, and that text is the answer, so a ❌ under it would
be a bug. The cause is read from `_meta["codebuddy.ai/errorMessage"]`, which CodeBuddy attaches
when its upstream rejects the call (a JSON `{code, message, data}`; a `quota*` category is
`limit`, `auth*` or `custom_model_auth` is `access`). An unnamed refusal is `request`, said as
`the agent refused this request (stopReason: refusal)`. That split is the one worth making:
`request` is not in the default continue list, because re-asking a model that declined does not
change its answer, while a quota rejection is exactly what continuing is for. `max` still
bounds either. This lane does not overlap agy's: its warning failures arrive on an `end_turn`
(`AgyTurnWatch`, below), and `settleAgyTurn` runs first, so a refusal that ended on one reports
agy's own reason.

One more silence is not a hang at all: claude-agent-acp's **folded prompt** (upstream
#1145, fixed in 0.97.0). With an older one, which a host may run, a prompt sent while
Claude Code is reporting a finished background task on its own is folded into that cycle
and answered there, but the cycle's result is filed as autonomous and `session/prompt`
never returns. The adapter still says the cycle ended — the result-tied `usage_update`
carries `_meta["_claude/origin"]` — so a turn that sees an autonomous cycle end and then
hears nothing of its own for `FOLDED_PROMPT_GRACE_MS` (30 s, or half the watchdog if that
is less) ends normally with what it rendered. It sends no cancel, because a prompt merely
*queued* behind that cycle looks the same until its own output starts; if that output is
later than the grace, it still arrives, as a background update. The abandoned prompt is
settled by the adapter at the next prompt, so a turn only ends on a `stop` carrying **its
own** prompt's response — otherwise that late settlement would end the next turn before
its reply was read. With 0.97.0 or later, as `initialize` names it
(`settlesFoldedPrompts`), the watch is off: that adapter settles a folded prompt with the
cycle's result (0.119.2: 1 ms after it), and the guess was wrong for a prompt queued
behind the cycle whose own reply began after the grace — the turn ended without its
answer.

## What needs the person: outcomes and sub-agents

One person watching their agents is the ceiling on how many they can run (the numbers are in
`delegation.ts`'s header). Three pieces answer it, and all three decide from facts, never from what
a reply says — core/topic-stage.ts carries the reasoning, borrowed from DeepSeek's Super-agent
prototype, which refuses to infer "waiting on a person" from prose. The one exception is a literal
match on words the operator configured (`core/decision.ts`), off by default.

**TurnOutcomes** (`turn-outcomes.ts`) hears every turn's start and end from TurnRunner
(`recordTurnStart` / `recordTurnEnd`, exactly one end per start, on every way out) and keeps what
the last one left: a finished reply in full — its first line for a platform's list, its end for one
that looks for a go-ahead there (`TopicPresence.endingChars`; not even cut out for one that does not),
the text for the update card — or a failure, its reason and the whole error (`TurnFailure`, thrown by the
runtimes wherever they know why; anything else is `other`). It pushes that to the platform
(`TopicPresence.setActivity`) and tells delegation. A start supersedes the last outcome; a
`/stop` leaves none.

- **`hooks.turnFailed.continue`** schedules the operator's message after a failure whose reason it
  names, as a solo turn with `CONTINUE_SENDER`, so an agent whose level asks still asks (a
  scheduled run does too). The count of continues sent survives the continue's own turn
  (it may fail too) and is reset by a normal end, a stop, or anything the person does
  (`personActed`, called from `route()` for every accepted message, and from `/stop` `/new` `/kill`).
  A turn that starts for any other reason calls a waiting continue off.
- **Interrupted turns.** `conversations.json` marks a conversation `inFlight` from a turn's start to
  its end. A mark still there when the daemon starts (`recoverInterruptedTurns`, after the platforms
  and IPC) is a turn the last process never finished; it is said in its lane and handled as a failure
  with reason `restart`. Two writes per turn, on top of the lane write that was already there.
- **A `limit` cools the agent down** (`Cooldown`, per agent id). A usage limit is the account's, so
  a `limit` failure does not schedule its conversation's own continue: it joins the agent's line.
  When the wait ends one waiting continue is sent (the probe); a probe that gets through, or any turn
  on that agent ending normally, lifts the cooldown and sends every waiting continue at once; a probe
  that hits the limit again doubles the wait (`strikes`); a probe that fails for another reason lifts
  it too. Only news counts as a strike — the first failure and each probe's — so a burst of
  simultaneous failures does not stretch the wait. When the probe spends `max`, every conversation
  waiting with it is given up (`giveUpWaiting`): one limit gets `max` continues in all. An agent
  with no policy for `limit` still cools down (at `LIMIT_WAIT_MS`), because `coolingDown` is also
  what Delegation reads to hold update cards for a parent that agent answers; `onCooldownOver`
  releases them. In memory only.

### Failed turns: held input and Retry

`failed-input.ts` keeps what a failed turn was asked (`RunningTurn.input`: its batch plus what joined
it mid-turn), handed over by TurnRunner (`keepFailedInput`) before the ❌ notice goes out, because the
notice says what became of it.

- **Undelivered.** A runtime marks a failure that came before the prompt was sent
  (`TurnFailure.undelivered`; agent-acp's `runTurn` wraps whatever `ensureStarted` threw with
  `asUndelivered`). Such a turn's messages are held, minus a scheduled prompt, the continue message
  and a slash command (which would run with the next message as its argument), and TurnRunner puts
  them in front of the next turn's own (`takeUndelivered`) — whatever starts it. The turn's trigger
  and the person's words reported to Delegation are the new messages only. `TurnEnd.undelivered`
  carries how many were held, so the ❌, the card's failure quote and the library's `detail` all say
  the agent did not receive it (`undeliveredLine`).
- **Retry.** Every failed turn with an input gets a record and an id, which the ❌ notice's buttons
  carry (`core/turn-retry.ts`, `rty:`) on a platform with buttons. A continue-only turn keeps the
  record of the failure it continued. The daemon checks the clicker against `access.allowFrom`;
  "another agent" first posts the `/agent` menu with `purpose: 'retry'`. `ConversationRegistry.retryTurn`
  then calls off a waiting continue (`personActed`), and enqueues the input as one solo turn
  (`enqueueSolo` takes a batch) as the clicker's — so in a sub-agent's topic it is reported to the
  parent like anything the person writes there. Another agent rebinds a topic with no session, or
  else opens a sibling topic under the same parent, carrying the directory when both agents are on
  one machine; a platform without topics gets the switch refusal's text.
- **Never twice.** Claiming a record drops the hold; a turn that ends normally or is stopped retires
  the record; a newer failure replaces it. A retired record's notice has its buttons taken off
  (`editButtons(ref, text, [])`) where the platform can edit them; where it cannot, a tap answers that
  there is nothing to retry.

**Sub-agents** (`delegation.ts`) are an agent handing parts of its job to other agents, each in a
topic of its own nested under the asking one — on a platform that records that relation
(`TopicTree.parentOf` / `childrenOf` via `adapter.topics`, today the web UI's `Topic.parent`), which is the only copy
of it: the daemon keeps none, so deleting a topic on the page is what ends it. Three structural rules:

- By default (`delegation.confirm: true`) `task-new` only proposes. The proposal stays open until the
  person answers: the first card goes up
  after `PROPOSAL_GATHER_MS`, and a later call while that card is on screen re-renders it with the new
  item on it, so a burst is one card however far apart the calls are. It is put up through the
  daemon's `askButtons` with `acceptsText: false`: a typed reply is the person's next message to the
  agent, never a yes — and it drops the proposal (`supersedeProposals` → `personSpoke`), so the
  re-proposal that follows starts a fresh card rather than appending to the one it means to replace.
  A newer card aborts the one on screen (`signal`). With `delegation.confirm: 'first'`, only an
  agent's first sub-task in a conversation goes on that card; a confirmed Start records the agents
  it covered (`confirmedOnce`, in memory and per tree of topics, keyed by its top conversation —
  `rootOf`), and later `task-new` calls for them anywhere in that tree open at once and queue the
  record card. A change of tier clears that record — the
  settings store calls `forgetConfirmations` on a `/setting` write, and `propose` compares the tier
  so a `/reload` is noticed too. With `delegation.confirm: false`, `task-new` opens
  every part at once (so its answer can say it is running) and queues the same list as a card without
  buttons, gathered the same way and never dropped by a message from the person. The `'first'` and
  `false` tiers apply in a conversation with no parent and in the topics it opened (`SWITCH_DEPTH`
  = 2): a topic two levels down or deeper still puts up the confirmation card, so a chain of agents
  cannot grow without a tap. `task-new` without `--agent` uses the asking
  conversation's own agent, and `task-agents` lists that agent first.
  `task-new --model` is checked against the agent's list when proposed (`scheduledModelProblem`,
  the check `schedule add --model` uses), and applied by `openTask` before the first turn
  (`applyScheduledModel`, strict): a refusal is said in the new topic and reported as a part that
  could not start. It is then written to the topic's record like a `/model` choice, because nothing
  re-applies it later — unlike a scheduled run's, which is applied per run and never written.
  `task-new --option` (the agent's own settings, `SessionOption`) goes the same way: checked in the
  same probe as the model (`scheduledChoicesProblem`, so a cold agent starts one throwaway session,
  not two) and applied right after the model (`applyScheduledOptions`, strict, same refusal path).
  Settings are always read off a throwaway session, never the asking conversation's own: a session
  that has run may list only the value it locked. Nothing is written to the record — the agent keeps
  its settings across a reload itself (`AgentSession.setOption`).
  `task-agents <id>` reads the same lists through `agentLists` (`readLists`, the probe both share):
  always a fresh throwaway session, one per agent at a time however many callers ask at once, and
  given up after `LISTS_TIMEOUT_MS` (45s, inside the CLI's 60s) with the reason instead of the
  lists. The detail adds `runningOn` (turns in progress on that agent, across the gateway) and
  `coolingDown`, both read from state the daemon already holds; plain `task-agents` reads config only.
  Start opens each part with `ConversationRegistry.openTask` (`createThread` with `under`), whose
  `handTo` shows the text under a `↳ From [parent]` header and ingests it with `DELEGATE_SENDER`.
  `task-send --forward <topic>` resolves that topic through `child` too, reads its last
  normally-ended reply (the turn `task-read --reply` answers with: background turns that said nothing
  after it are passed over), posts it first as a `report`
  bubble — line-based, so the page folds it — and appends it, under a heading naming the topic and
  turn, to what the agent reads. Both topics must be ones this conversation opened.
- The review loop (`task-new --review-by`, `ReviewLoop` in delegation.ts) takes over the ends of
  turns it is waiting for in `sendUpdates` (`takenByLoop`) before they become update cards — not in
  `childChanged`, which runs before the turn has unwound and before the library has closed it: a turn
  of the work that ended normally — compared by `headOf` (git-head.ts, through the topic's
  `Workspace`) with the commit last reviewed — or a turn of its reviewer, whose `task-verdict` was
  recorded during it. New commits open the reviewer (`openTask` with `forward`) or hand it the
  increment (`handTo` with no text, only the forward); the verdict goes back the same way. The parent
  is told through the ordinary `queueUpdates` — once at the end, about both topics, or with a `note`
  when the loop holds (no commit, no reply in the turn that ended — `forwardable`'s `latest`: the
  last round's words never go out as this round's). `personWrote`, `task-stop`, `/stop` and "End agent"
  disarm it. Persisted atomically (0600) in `<configDir>/review-loops.json` (`review-loop-store.ts`)
  and restored at startup (dropping loops whose topics no longer exist, and re-arming `owed` for
  active loops so post-restart turns still advance the loop).
- A conversation acts only on topics it opened (`Delegation.child` checks `parentOf`).
- Updates come back through `childChanged` — TurnOutcomes' `onNeedsPerson`, and a sub-agent's ask —
  for turns the parent is owed (`owed`, in memory): one it handed out (task-new, task-send), one
  the person started or joined by writing in the sub-agent's topic, or one an update card about the
  sub-agent's own sub-agents woke in it (`tell` marks it; since 2026-12-15 — without it a part
  carrying its parent's job through parts of its own ended without the parent hearing). The second kind was added on
  2026-11-06; before that a person's turn there was theirs alone, and the parent kept acting on a
  reply the person had since corrected. TurnRunner reports the person's own messages of a batch —
  never a gateway sender's — through `recordPersonWords` at turn start, and again when `steer`
  hands them to the running turn (`joined`, or `detached`; a `refused` one is reported when its own
  turn starts, so never twice); the registry passes them on as `onPersonWords` to
  `Delegation.personWrote`, which keeps them only for a topic with a parent and tells only that
  parent. They are quoted on the next card from that topic, above the result, and dropped once shown
  — a question card included, so the turn's end does not repeat them. A turn the person stops is not
  reported, but its words stay for the next card: the sub-agent's session still holds them.
  Gathered for `CARD_DELAY_MS`, shown folded in the parent's topic,
  then run there as a solo turn with `UPDATE_SENDER`, which the namer skips. The card quotes what
  the sub-agent said — reply, question or error, line breaks kept — within `CARD_ITEM_CHARS` for
  one entry and `CARD_TOTAL_CHARS` for a burst, both hard limits, and the person's words within
  `CARD_SAID_CHARS`, attachments by name in the heading; one card lists at most
  `CARD_MAX_ENTRIES` and folds the rest into a line pointing at `fleetherd tasks`. A cut states its
  full length and where the rest is, by the turn's number: the card quotes `turns.seq` (carried from
  `TurnEnd.turn` into `KeptText.turn`), so `task-read <topic> --turn <n> --full` reads that reply
  back and `--turn <n>` reads a failed turn's whole error. By number, because a later background
  burst would otherwise be "the last turn" before the parent reads it; the ❌ notice in the topic
  carries only the error's opening. A question names no turn and no command: the ask is the
  gateway's own message, not a row the library keeps. The stage is read
  without `seenAt`: the person having read a reply does not mean the parent agent has.
  **Batches** (since 2026-11-28, decided with the operator): parts `start` opens within
  `BATCH_WINDOW_MS` of a batch's first are one `Batch`, and everything one card starts is one batch
  however long the opens take. `release` holds an ordinary end (`review`, not `urgent`) in its batch
  until no member is `atWork` (a turn running or retrying, a question open, or a review loop with no
  outcome; a reviewer counts under its work), or `BATCH_HOLD_MS` passes. Anything else that goes
  wakes the parent anyway, so it carries what the batch holds. A stop tells nobody, so TurnOutcomes'
  `onStopped` → `childStopped` re-checks the batch after `CARD_DELAY_MS`. A loop that finishes inside
  `takeLoopEnds` reports synchronously, and that report is folded into the same card, or the batch
  would be read as done without it. Batches are memory only, and a coordination topic gets none.
  **While the parent is busy** `sendUpdates` re-queues instead of writing: a card is a solo turn that
  waits behind the running one, so writing it early queued one card per end, and each was stale by
  the time it ran. **Read dedupe**: `task-read` records the newest finished turn it returned
  (`readTurn`; `--reply`'s turn, or agent rows of a topic not busy at the time), and a `review` or
  `failed` end whose kept turn is no later is settled off the card, unless the person wrote there.
- `task-read` reads the library, not the platform's own history: the same rows and the same
  `READ_FILTER_OPTIONS` as `sessions read`, plus its own `--tail` (the last lines of each message)
  and `--reply` (the reply of the last turn that ended normally and said something, whole; a turn
  asked for after it that was refused or ended without a word is named in the note, `askedSince`).
  `--turn` carries that turn's record,
  including the failure detail, which is why `history` is a Delegation dep.

`/super` is not the daemon's: it is the bundled `super` skill (`skill-super/`), linked beside
`fleetherd` by `skill-link.ts`. The daemon's one concession to it is naming — `jobInCommand` seeds a
`/super <job>` topic's name from the job, where every other command names nothing.

## The status strip (`status-board.ts`)

What the footer says once per reply, kept current between replies, for a platform with somewhere to
put it — `TopicPresence.setStatus`, which only the web UI implements (the strip above its
composer). The registry owns a `StatusBoard` and feeds it from the same `TurnRunnerDeps` that feed
`/context`: `recordUsage` (context and cost), `recordModel`, `recordEffort`, and
`recordTurnComplete`. The quota is not among them: it is composed from `quota-hub.ts` (below). `forgetUsage` — `/new`, `/cd`, a rebind — resets it, which clears the strip.

The constraint it is built around is cost, because the user asked for exactly that:

- **Nothing is polled.** Every value arrives on an event the daemon was already handling.
- **Repeats are dropped and changes throttled**: at most one status per conversation per 2 s,
  leading and trailing, so a turn emitting a `usage_update` per API call costs the page a few
  updates and the last one always lands.
- **A lane on a platform without `setStatus` does no work at all** — in particular no file reads.

Each harness reports a different subset, and an absent field is shown as nothing, never as a zero:

| Field | Source |
|---|---|
| model, effort | `onModel` / `onEffort` — ACP config options, `agy acp` included |
| context | `onUsage` — ACP `usage_update`; for an agy that sends none, the prompt response's per-turn `usage` after a turn of one model call (`agy-acp.ts`), else agy's transcript (`agy-transcript.ts`); agy's either way shown against the point where agy compacts (`agy-meters.ts`) or the budget its relay gave it (`agy-relay.ts`) |
| cost | `onUsage.cost` — claude and opencode; kept across the mid-stream snapshots that carry none |
| cache expiry | claude only: `claude-transcript.ts`, read once a moment after each model cycle ends |
| quota | not reported per conversation: composed at send time from `quota-hub.ts` (`StatusQuota`), and sent again to every conversation on a source when that source changes. Its sources: an agent's `quotaCommand`, else its harness's (`HarnessProfile.quota`: agy's `agy -p=/usage`, claude's relay probe); claude's `_claude/rateLimit` on a `usage_update`, when it comes, replaces the probe (`claude-rate-limit.ts`) |
| context.compactAt | `HarnessProfile.compactAt`, read at compose time with the window it would mark: agy's measured points or its relay budget; claude's only from the agent's own `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (less 33k). Where that knows nothing, `compaction-points.ts`: the size of the agent's last automatic compaction on this model. Kept only inside the window |
| plan | `onPlan` — ACP `plan`, the main agent's only (`agent-acp-translate.ts` ingestPlan drops a subagent's), the whole list each time; in-turn and follow-up alike |
| live | `turn-progress.ts` via `ConversationTurns`: set at `recordTurnStart` and each `recordTool`, cleared at `recordTurnEnd`. A follow-up's tools never set it: the progress board keeps a finished turn's record for `task-status`, and a strip revived from it would never be taken down |

## The quota (`quota-hub.ts`)

An agent's quota is the agent's, not a conversation's, so there is one reading per **source** for the
whole gateway — a `quotaCommand` keyed by the agent's home and the command, a harness's own source by
its `key` (claude's relay probe: the agent) or the home — and no conversation keeps a copy. Before
3.98.0 each session reported pools into its own conversation's strip at its own turn boundaries: a
reading taken for one topic never reached another on the same agent, and a turn running for hours
kept the reading from its start until its countdown sat at `<1m` on the old figure.

- **Sessions signal, the hub decides** (`session-quota.ts`). A session's first output and every
  turn's end ask for a reading (`demand`), which the hub runs unless one is in flight or the source's
  interval forbids (10 s; claude's probe 8–12 min, backing off on failure). A turn that starts marks
  its conversation busy, and while any conversation on a source is busy the hub reads it every
  10–20 minutes, never sooner than that interval. Nothing reads an idle agent.
- **Conversations compose** (`core/quota-view.ts`). The status board asks for the view when it sends
  a status: the reading cut to the conversation's account (observed on a relay header, or named by
  one of its settings — `facts`, keyed by conversation and agent so a rebind drops them), its model's
  pools marked, every window past its reset shown full. The hub announces every change by source
  (`subscribe`), and the board sends each conversation on it again through its usual throttle and
  dedupe.
- **Resets are timed.** The hub keeps a timer for the earliest reset of each source and announces it
  half a minute after; if a turn is running then it also reads, skipping the interval. An idle agent
  is not read at a reset: probing an idle claude would open its next five-hour window early.
- **Every reading is one**: harness-reported pools (`record`, which stands the source down) and a
  `/usage` the person ran (`offer`) land the same way as a scheduled read.


**Why the cache expiry comes off a transcript.** Headless Claude Code runs no status line at all
(probed on 2.1.291: zero invocations in a whole turn), so the `prompt_cache` its TUI status line is
handed never exists here, and ACP carries no TTL. The transcript keeps the API's own
`cache_creation` 5m/1h split and every entry's timestamp; the expiry is the time the last request
went out plus the TTL its prefix was written with. That file is Claude Code's private format —
the module header carries the Hyrum's Law warning, and the failure mode is a missing segment, not a
wrong one. Between reads, a `usage_update` (a request just happened) projects the expiry forward
with the TTL the last read established, so a long turn does not show a cache expiring that it is
renewing on every call.

**claude's quota: pushed on a subscription, probed behind a relay.** On a claude.ai login Claude
Code turns the `anthropic-ratelimit-unified-*` response headers into an SDK `rate_limit_event`, and
claude-agent-acp forwards it as a `usage_update` with the info under `_meta["_claude/rateLimit"]`
(`claude-rate-limit.ts`). The top level names one window (`rateLimitType` + `utilization`); Claude
Code 2.1.x adds an `@internal` `unifiedWindows` with the five-hour and weekly ones, read when present.
Units are taken from Claude Code's own schema text, pinned in the contract test: `utilization` is the
fraction used, `resetsAt` epoch seconds. Those pools go to `QuotaMeter.record`, which stands the
harness's own source down for that agent. Two lags are upstream's: Claude Code emits an event only
when a window's rounded percentage or reset moves, and claude-agent-acp 0.81.0 drops one that arrives
before the turn's first assistant message (it attaches the last usage snapshot and has none yet).

Behind a relay (`ANTHROPIC_BASE_URL`, API key or auth token) no event ever comes, so the claude
profile's `quota` source probes: a one-token `/v1/messages` to the agent's haiku model, sent from the
agent's machine with its own environment, whose `anthropic-ratelimit-unified-*` headers a relay in
front of subscription accounts passes on (`claude-quota-probe.ts`). It costs a request, so its
interval is 8–12 minutes at random (backing off from 15 minutes to 2 hours after failures), and like
every source it is read only when a session asks — its first output, a turn's end — so an idle agent
is never probed: a probe after a window reset would open the next five-hour window early. Keyed per
agent, because the relay and key are the agent's own environment. A relay answering without the
headers, or an agent with no `ANTHROPIC_BASE_URL`, returns a `final` reading and is not asked again
until the agent is redefined. On a host, `ANTHROPIC_BASE_URL` may come from the host's own
environment rather than the agent's definition, which is why the script, not the gateway, decides
whether there is a relay.

**codex's quota: pushed over ACP (`acp-quota.ts`).** On a ChatGPT OAuth login, `codex-acp` 2.18.0
advertises `agentCapabilities.quota` on `initialize`, answers `quota/status` (zero token cost, backed
by `account/rateLimits/read`), and pushes `quota/status_update` whenever `codex app-server` emits
`account/rateLimits/updated`. Because `@agentclientprotocol/sdk` 0.29.0 does not yet carry those
methods in its schemas, `relayQuotaUpdates` intercepts `quota/status_update` on the NDJSON stream and
observes `agentCapabilities.quota` on the `initialize` response; when present and no `quotaCommand`
is configured, the session requests `quota/status` once on start and forwards all updates to
`SessionQuota.record`. Five-hour (`PT5H`) and weekly (`P7D`) windows map to `codex-5h` and
`codex-weekly`; any USD monthly spend cap (`spend_cap` with `used`/`limit`) maps to `usd-monthly`
with the dollar figures in `QuotaPool.detail`. The `codex` profile declares a push-only `quota`
source keyed by `CODEX_HOME` (or the agent's home), so `QuotaHub` never polls it while still sharing
readings across conversations and arming refill timers.

## Agent runtimes

```
                AgentFactory  (agent.ts — interface, imports nothing)
                      ▲
            createAcpAgentFactory  (agent-acp.ts)
                      │
        claude/codex/opencode/gemini/dsh/agy/custom
```

Everything above this boundary — `ConversationRegistry`, `TurnRunner`, `StreamBuffer`,
`ToolRenderer` — is **protocol-agnostic** and is not touched by a harness. A harness that speaks
ACP is a profile in `src/daemon/harness/` (dispatched via `HARNESS_PROFILES` and `resolveHarness`);
one that ever speaks something else would be a sibling runtime implementing `AgentFactory`, not a
branch upstream.

`agent.ts` holds only interfaces and imports nothing from the project, so either kind of runtime
can implement it without a cycle.

One agent lives outside this module: `fleetherd api-agent <backend>` (`src/api-agent/`) is an ACP
**agent**, which the daemon spawns through `custom` like any other executable. Nothing here knows
it exists — that is how a service with only an HTTP API becomes a harness without a new arm.

### Adding a harness

Add the literal to `Harness` (`src/types.ts`) and `HARNESSES` (`src/config/schema.ts`), then fill in
four places:

1. `src/daemon/harness/<name>.ts` implementing `HarnessProfile` (launch, required `reviewIsolation`,
   `doctor`, and skill/instruction/transcript/relay/option/quota hooks), and one line in
   `HARNESS_PROFILES` (`src/daemon/harness/index.ts`, compiler-enforced).
2. `HARNESS_FACTS` in `src/core/harness-facts.ts` (compiler-enforced).
3. `harnessKind` in `src/config/instructions.ts` (compiler-enforced).
4. `REVIEW_ARGS_HARNESSES` in `src/config/schema.ts` when `reviewIsolation` is `'operator-args'` (not
   compiler-enforced; caught by `src/daemon/harness/index.test.ts`).

Anything else that differs by harness goes into its profile or `HARNESS_FACTS`, not into an
`if (def.harness === …)` at the call site: `src/harness-seam.test.ts` fails on a new one. A harness that
does not speak ACP would need a sibling runtime implementing `AgentFactory`, wired where `start.ts`
builds the factory — nothing does today. A service with an HTTP API is neither: it is a backend of
[`src/api-agent/`](../api-agent/README.md).

### `agent-acp.ts` — the ACP runtime

The daemon is the ACP **client/host**. Each conversation+agent pair spawns a resident ACP
agent child — one per `(conversationId, agentId)`, which is why two agents can answer the
same topic without sharing a process — and `session/update` notifications are translated
back into `AgentStreamHandlers`:

| ACP | → |
|---|---|
| `session/new` / `session/load` | an `AgentSession` (context across turns) |
| `session/prompt` | `runTurn` |
| `agent_message_chunk` | `onText`; an `image` block → `onImage` (sent as a file in place — see below) |
| `tool_call` / `tool_call_update` | `onToolStart` / `onToolFinish` |
| `available_commands_update` | `onAvailableCommands` |
| `usage_update` | `onUsage` (feeds the footer's context segment; its `cost`, when present, feeds a busy `/usage`) |
| `config_option_update` | `onModel`, `onEffort` |
| `compaction_update` | `onCompaction` (see [Compaction](#compaction-acp-compactionts)) |
| `session_info_update` | `onTitle` (renames the chat lane — see below) |
| `session/request_permission` | **auto-approved** — see below |

**Pictures in the reply.** An `image` block in `agent_message_chunk` goes to `onImage` with its
base64 and claimed `mimeType` (and, when the block has a `uri`, its last segment as the name), and
nothing is checked in the runtime. `TurnRunner.sendImage` decodes it and sniffs the bytes
(`agent-files.ts` `decodeAgentImage`: PNG/JPEG/GIF/WebP, ≤ 15 MB, refused ones logged) and queues
the send on the render's effects chain: the text before it is completed first, the picture goes out
through `sendBytesAsFile` (a private temporary file, removed once `sendFile` returns), and the text
after it starts a new message. Being on the chain is what sends a reply's pictures one at a time and
in order, and what holds `finalize` — so the turn's ✅ — until the last one is out. A subagent's
picture is kept out like its text, and counts as visible output for an unnamed refusal like text.

A `tool_call_update` can also reach `onToolStart`: a call is drawn as soon as its status
advances, so a harness that announces the call before its parameters (CodeBuddy Code sends
`{title:"Bash", kind:"other", rawInput:{}}` first, the command after) gets its row corrected in
place by `upgradeToolRow` when the name or preview changes. Only a changed row re-emits, and
nothing re-emits after the finish.

**Subagents.** The `claude` adapter tags everything a subagent produces with
`_meta.claudeCode.parentToolUseId` — the id of the Agent/Task call that spawned it — and marks
that call with `_meta.claudeCode.subagent`. `translateUpdate` reads both (`claudeAttribution`):
the subagent's tools go out with `ToolEvent.agent` set to the spawning call's `description`, and
any subagent text is kept out of the reply body. The name map is session-scoped, not per turn,
because a background subagent's tools keep arriving after the turn that launched it has ended.
Neither field is in the ACP schema; the contract test in `agent-acp.test.ts` replays the shapes
claude-agent-acp 0.81.2 sent on 2026-10-10. A subagent's own text arrives too, since the client
declares native subagent sessions (below), and is dropped in `ingestText`: the main agent's relay
of it is the reply.

**Subagent cards.** A subagent's tools also carry `ToolEvent.parent` (the spawning call's id —
two subagents can share a description, never a call), and the spawning call carries `spawns`:
`background` when Claude Code's Agent input says `run_in_background`, else `foreground`. They do
not break the reply's segments either way (`maybeStartTool`, `finishTool`): a subagent's Bash in
the middle of the main agent's sentence used to end that message and start another. `TurnRunner`
routes them off the reply's tool bubble into `SubagentCards`, one `ToolRenderer` per subagent
with a header (core README, Tool bubbles), sent with `kind: 'subagent'`. They still ride the
render's effects chain, so a card is never posted ahead of what came before it, but nothing waits
for a card's placement, and a card is not `ref.lastRef` — it is not the reply. A card ends:
- when the adapter says that subagent ended (`onSubagentEnd`, native subagent sessions below) —
  the only per-subagent end it sends, and the one that ends a background subagent's card when it
  finishes rather than when the turn does;
- with the call that started it, for a foreground subagent — that call lasts as long as it does;
- with the render, for any still open. claude-agent-acp holds a turn open until the background
  subagents it spawned are done (`Turn.deferredSettle`, `turnAwaitingSubagents`) unless the client
  declares AIR `backgroundSubagents`, which the gateway does not, so
  their tools arrive inside the turn;
- with a ✗ when the render is stopped or fails (`Render.abort`): the cards are not aborted there,
  so that ✗ still paints, and `finalize` stops them after its bounded settle.
With subagent tools no longer cutting the reply, what tells two of the main agent's messages apart
is ACP's own `messageId` (`ingestText`): a text chunk whose id differs from the last one's starts a
new segment, as a tool between them would. A held turn needs it — each background subagent's report
starts a cycle of its own, whose text otherwise ran on from the last cycle's mid-line. A harness
that sends no id is unaffected; claude-agent-acp, opencode and codex-acp all send one per message.
A tool for a card that has ended reopens it. The cards are per render: a subagent whose tools
outlive the render that started it — one resumed after the turn ended — gets a new card under the
same name in the follow-up's render. That card, like a bubble a card overflowed into, is sent under
the card's key, the spawning call's id (`SendOptions.series`), and the web UI draws a series as one
subagent (platform/webui README, Sub-agent bubbles).

**Native subagent sessions** (`acp-native-subagents.ts`, since 3.48.0). claude's profile declares
AIR `nativeSubagentSessions`, the one way claude-agent-acp reports each subagent's end
(`subagent_state_update`); without it a background subagent's card could only end with the turn,
and read **Running** for as long as its slowest sibling. The rest of that extension is undone at
the stream, before the SDK reads it (`relayNativeSubagents`, wrapped around `ndJsonStream`):
`subagent_spawned` is remembered and dropped; everything under a subagent's own session id is put
back on the session that owns the conversation, still carrying `parentToolUseId` and stamped with
the subagent's name (the spawning call no longer reaches the client, so it cannot name it); and the
end becomes a `session_info_update` stamped with the call it ends, read in `translateUpdate`. In
the stream rather than in a handler because the SDK (0.29) parses both new updates against a schema
that has neither — it logs and drops them — and routes by session id, so a subagent's tools would
otherwise go nowhere; and in-band so an end never overtakes the subagent's last tool in the queue.
Shapes recorded by `project-scripts/fleetherd-subagent-end/probe.mjs` (2026-11-28), replayed in
`acp-native-subagents.test.ts`. The draft schema is ACP PR #1992.

A subagent resumed after it ended (the main agent's SendMessage to its agent id) is a new
generation of the same task, `subagent_spawned` with `<task>:generation:N`; the resumed run's own
updates keep the first run's call as `parentToolUseId`, so they would land on the first card's key.
What says that such a run began, and whether its tools come at all, depends on the adapter's version
and on whether the process that first ran the subagent is still there (recorded 2026-12-23, replayed
in the same test):

| | says the run began | its tools |
|---|---|---|
| 0.81, same process | the SendMessage result's `_meta.claudeCode.toolResponse.resumedAgentId`; the new generation (`subagent_spawned`) comes a moment before it in 0.81.2, only with the end in 0.81.0 | dropped ("ignoring late update for terminal subagent") |
| 0.81, after a reload or an idle reclaim | the result; the end names the bare agent id | dropped ("unattributed") |
| 0.119.2, same process | the new generation, as it starts; the result names nobody | dropped, as before |
| 0.119.2, after a reload or an idle reclaim | the same | sent, under the first run's call (upstream PR #1684) |

Whichever sign comes first is passed on, once (`NativeSubagentRelay`), to the card and to the board
of background work (below): `onSubagentResume` puts the card back to running with no tool under it
(`ToolRenderer.setHeader` `alone`), and the end finds it by agent id. Before that, twenty subagents
resumed after a rate limit worked for two hours under a bar that said all had ended (2026-12-22). A
run that was going when the agent's process went counts as over (`endAllRuns`), or the next one
would not be said to start. Every version must end on one card per subagent, so a run whose first
call this gateway never learned goes on the board alone under 0.119.2: its first tool carries that
call, and a card keyed by the agent id beside it would be a second row. Under 0.81 no tool ever
comes, and the agent id is the key. A `session/load` of 0.119.2 replays ends of old runs, which are
held with the rest of the replay (`isReplayHeld`).

The runs (`SubagentRun`) belong to the `AcpSession`, not to the connection: they outlive the child,
so a resumed subagent keeps its name and its first card, and a restart hands them over. A reload
replaces the session object; the card is then keyed by the agent id and named by the message's
`summary` until the end gives its name. One still running at a restart is on the board the next
process takes over (Background tasks, below), which ends it there; its old card needs no message.
A render that is over marks no card whose subagent the board still counts as running
(`TurnRunnerDeps.subagentRuns`).

#### Compaction (`acp-compaction.ts`)

**What ACP defines is shown for any harness; what it does not define stays in a profile.** ACP v1 has
`compaction_update` (an id, a status, an error) since 2026-10-09, sent only to a client that declares
`session.compaction`. It says nothing about sizes or about who asked. So the line in the chat comes
from the protocol alone, and the sizes come from `HarnessProfile.compactionTokens`, which claude's
profile reads off claude-agent-acp's own `contextCompaction` (at the root of `_meta` in 0.81, under
`jetbrains.air` from 0.82.0). The capability is declared per
profile (`compactionUpdates`), and a harness gets it once a real compaction of its has been seen to
arrive (enabled for `claude`, `codex`, and `opencode` 2.6.7+): strict harnesses refuse an `initialize`
with a capability they do not know.

`relayCompactions` turns the update into a stamped `session_info_update`, for the reason the relays
below do: the SDK (0.29) drops an update its schema lacks. The summary itself is not shown, and a
compaction replayed by `session/load`, or one inside a subagent, is not either. An end may come twice,
the second time with the sizes. A compaction counts as something the turn showed, so a `/compact` is
not followed by the "no output" line.

**When to compact is the harness's and its adapter's to decide.** The gateway shows what they report; it
never sends a `/compact` of its own, keeps no timer and has no setting for it (agy's `contextBudget`
predates the rule). claude-agent-acp 0.101.0 and later compact a session left idle on their own: a
`/compact` that is no turn here, reported with `trigger: "idle"`. It arrives through the follow-up
sink and opens nothing there: one line in the chat, no reply, no typing, no history turn, and in the
web UI no unread count (`platform/webui/unread.ts`). A message sent meanwhile is a prompt like any
other, which the adapter answers after the compaction; the line's end then arrives inside that turn
and is still the same line, by its id. An agent that goes away in the middle never reports an end, so
`AcpSession` calls the line off itself (`cancelCompaction`). Not covered: a gateway restart in the
middle, after which the end arrives in a new line, since the ids shown are kept in memory.

Only a compaction the full context forced sets the meter's mark: an idle one happens at any size. The
mark is where the agent did compact, not where it will: a changed setting shows at the next one, and a context seen well past the mark drops it. The
total beside the meter stays the model's window, which is what the harness reports.

**Background tasks** (`acp-async-tasks.ts`, `core/background-tasks.ts`). claude's profile also
declares AIR `asyncTasks`, under which claude-agent-acp publishes the life of the work Claude
Code leaves running — a background Bash, a Monitor, a workflow; never a subagent, which it leaves to
the extension above — as `async_task_spawned` / `_progress` / `_state_update`, and accepts
`_session/async_task/stop` for one task. The same relay pattern carries them: `relayAsyncTasks`
turns each into a `session_info_update` stamped with the parsed event, and `AcpSession` takes it
off the pump before anything chooses a destination — a task's lifecycle is never output, never
opens a follow-up, never re-arms a turn's watchdog — into a `BackgroundTaskBoard` that belongs to
the session, not the turn (ended as `stopped` when the child goes). Three things the live adapter
does that the board must absorb, recorded with a real `claude` on 2026-12-01
(`project-scripts/fleetherd-bg-tasks/`): a task is often first announced from the SDK's level of
running tasks with no tool call, which a later progress names — so the Bash command, which is what
says whether it is a `sleep` timer, is looked up whenever a tool call id arrives; the level closes a
finished task as `stopped` and the real end corrects it a moment later; and after a stop the adapter
writes `**Task stopped by user:** …` (a blockquote in 0.119.2) as ordinary reply text to a client
without `session.notices`, which the session holds back while a stop it asked for is pending.
Declaring the capability also adds `_meta.air.asyncTasks.backgrounded` to the Bash result's
`tool_call_update`; nothing reads it.

**What else is at work with no turn open.** Two things, besides the tasks above:

- **Subagents of the harness's own.** `async_task_*` leaves them out (`isSubagentTask`), so the
  relay for them puts them on this board itself (`SubagentStamp.task`): kind `agent`, by agent id
  whichever run it is on, running from `subagent_spawned` or the SendMessage that resumed it until
  its own end or the child's. Any tool of one not known to have ended says it runs, too (`heardFrom`):
  a start missed once is made up for by the next sign of life. Nothing may keep a second record of
  which subagents run. One still
  running also means the turn is neither a folded prompt (`watchForFoldedPrompt`) nor hung (the
  silence watchdog: a resumed one may report nothing until it ends); `/stop` is what ends such a
  turn early. What a `session/load` replays is not put on the board.
- **A turn Claude Code starts by itself**: answering a finished task, a wakeup it scheduled. 0.119.2
  files it as a task of type `turn`, "Claude is working"; 0.81 says nothing of it. It is the agent
  at work, not work it left running, so the board keeps it apart (`inOwnTurn`), in no view and in no
  count. `AgentSession.workingAlone()` says so until the turn ends, or until the agent has been
  silent for longer than a turn may be, so that a lost end holds nothing for good.

Whatever may end the child asks for both: idle reclaim, Close idle, a reload's respawn (now, at a
turn's end, or once the background work is over), `/rewind`, the restart drain, and
`worthFinishing`, which decides whether an agent redefined meanwhile is taken back after a restart.
Until 3.105.0 none asked about subagents, and the gateway ended four of them itself (2026-12-23).

What the board feeds: `ConversationTurns` counts a live task toward a restart only when the agent
waits on it (`holds`: a subagent, a workflow, an unnamed kind, a `sleep` timer — T3 Code's
`backgroundWorkHoldsCompletion` and `isClaudeSleepTimer`), and `backgroundActive()` stays true for
up to `TASK_WAKE_GRACE_MS` after a task completes or fails, until Claude Code's answer to it renders;
idle reclaim, the web UI's Close idle and a reload's respawn refuse any child with a live task, of
any kind (`respawnOnIdle` is finished `RESPAWN_AFTER_BACKGROUND_MS` after the last one ends), and any
that is at work with no turn open (`atWorkUnasked`: `backgroundActive()` or `workingAlone()`). The
clock alone does not protect that one: a task that ran for hours ends, and the agent has said nothing
since long before. A restart waits for `workingAlone()` only on this machine: on a host, the agent
goes on under the next process. The web
UI gets the view as STATE (`presence.setBackgroundTasks`), and stops a task or reads its output's
tail through `useBackgroundTasks` by task id alone — the file is the one the harness named, read on
the agent's machine with `tail` through `Workspace.run` (`background-task-output.ts`).

The board is one of two sources of a topic's background tasks. The other is the gateway's own
scheduled bash runs (`scheduled-runs.ts` `ScheduledRunBoard`, fed by `ScheduleService.runBash`): a
run whose topic is known before it starts — a fixed-session task, which is what `schedule
background` makes — is a row of kind `scheduled` there while its command runs (`schedule:<task
id>`, with the task's timeout as `limitMs`, no output file), then one of the topic's last five ended.
Each source replaces only its own view (`setBackgroundTasks(…, source)`); the web room shows them
merged. Such a row never counts toward the agent's restart, idle reclaim or respawn — the
scheduler's own `inFlightBash` holds a restart for it — and its Stop is the schedule's
(`ScheduleService.stopRun`, checked against the topic the row is in): the run ends `interrupted`,
`stopped from the web UI`, with no result card and no turn for the agent, since the person who
stopped it is the one looking. That a person did it is on the outcome (`BashOutcome.stoppedHere`), so
the record and the run's quiet topic say the same.

The `claude` adapter is **bundled** as a dependency and resolved via
`resolveClaudeAdapterEntry`, so it needs no separate install. Every other harness —
`codex`, `gemini`, `opencode`, `dsh`, `custom` — is located on PATH.

`codex` is the one worth explaining, because it used to be bundled too. Its adapter
(`@agentclientprotocol/codex-acp`, replacing Zed's deprecated `@zed-industries/codex-acp`)
declares `@openai/codex` as a regular dependency, whose platform binary is ~284 MB
unpacked. Bundling that would tax every `npm i -g fleetherd` for a harness most
operators never configure, while the operator who *does* configure it has already installed
and logged into the codex CLI by hand. So it follows the opencode/dsh contract instead:
install it alongside the daemon, and `doctor` names the package when it is missing.

#### One reader for the whole session, not one per turn

The SDK's update queue has exactly **one** reader (`pumpUpdates`), started when the session comes
up and running until its child goes away. A turn does not read the queue at all: it installs its
translation state, sends the prompt, and waits for the pump to report the queue's `stop`.

Two constraints force that shape, and the second is the load-bearing one.

**A turn's answer is not the end of the harness's output.** Claude Code puts long work in the
background — a `run_in_background` Bash call, a background Task — and ends its turn saying it will
report back; when the work finishes the Agent SDK re-invokes the model on its own with a
task-notification. claude-agent-acp settles the ACP prompt at the turn's terminal `result`
precisely so the client unlocks instead of blocking on that work (its own comment cites issue
\#773), and then keeps emitting `session/update` notifications with no prompt in flight, stating
that "the consumer keeps draining afterward (absorbing idle and forwarding any background
output)". A loop that returned at `stop` read none of it: every character the agent produced after
a long script finished went into the queue unread and was cleared as residue on the next turn. The
chat simply went silent at the moment the answer arrived.

**The queue cannot be handed back and forth.** `AsyncQueue.next()` pushes a waiter when the queue
is empty, and an abandoned waiter still consumes the next value that arrives — so "drain between
turns, then let the turn read again" is unimplementable: whichever reader was waiting when the next
turn began would swallow that turn's first update. A permanent reader whose *destination* switches
has no handover to get wrong.

What a permanent reader has to handle that a per-turn loop got for free:

- **Ownership across the await.** `active !== session` is checked before *and* after every read.
  `turnState` / `endTurnWait` are session-wide, so a value from a child replaced while the read was
  parked would otherwise end — or be rendered into — the turn of a freshly spawned one. The old
  waiter died with its turn and could not do this.
- **Rejections mean two different things.** A failed prompt rejects the queue **once**; a closed
  connection fails it **permanently**, so every later read rejects with the same error. A
  consecutive-rejection counter with a small backoff tells them apart, and on standing down the
  reader *tears the connection down* rather than returning — leaving `active` set with no reader
  would present a session that looks ready but can never deliver a `stop`.
- **The turn needs a failure path of its own.** It waits on `stop` for success (the harness's last
  updates precede the prompt response, and the pump delivers them in order), but on **promptDone's
  rejection** for failure — because a failed prompt produces no `stop`, and `AsyncQueue.reject` is
  a no-op once the queue has terminally failed. Without that the turn waited out the whole silence
  watchdog and blamed the agent for "sending no update", or hung forever with `turnTimeoutMs: 0`.
- **One bad notification must not kill the reader.** `translateUpdate` is wrapped: an escaping
  throw would leave the child permanently deaf, where the old per-turn loop merely failed that turn.
- **Replayed history is not output.** `session/load` replays the stored conversation as ordinary
  notifications (the resumed session is attached *before* the request precisely so they land in
  this queue) and the deleted drain discarded them — "history must not re-render to the IM". A
  `promptedYet` flag now does that job: until this child has been asked for something, renderable
  updates are dropped and only reported facts are kept. Without it, every daemon restart would
  re-narrate the previous conversation into the chat as a background update.
- **A cancelled tool's tail is not output either.** See below.

The silence watchdog (`session.turnTimeoutMs`) moved with the reader: one timer per turn, re-armed
by the pump on every update it hands to that turn, so it still bounds silence rather than turn
length. It also learned the difference between a hang and a long script — a tool call emits nothing
for exactly as long as it runs, so from outside the two are identical, and the collision was
guaranteed rather than unlucky: Claude Code's Bash tool allows up to 600000ms, which is *precisely*
this watchdog's default. A turn quiet past its deadline with a tool call still open is therefore
forgiven once, for `TOOL_SILENCE_FACTOR`× longer (30 minutes at the default), and only then failed
— finite, so a genuinely wedged tool still cannot pin a conversation in `running` forever.

The pre-prompt residue drain is gone with all of this. Nothing accumulates in the queue any more,
and `session_info_update` — which claude-agent-acp sends from its turn-end idle handler, i.e.
behind the `stop` — used to be salvageable only as next-turn residue (the log line
`drain: dropped 1 residual update(s)` after every single turn). It now arrives when it is sent, so
a lane is renamed a turn sooner.

#### Out-of-turn output becomes a follow-up message

Everything the pump reads with no turn running goes to the conversation's `FollowUpSink`
(`TurnRunner.followUpSink`), which renders it as a **new** message in the conversation's lane,
introduced by a `⏱ background update` bubble. New rather than an edit: the reply it follows was
already sealed and footered, and a chat that silently rewrites an old message is worse than one
that posts a new one.

- **The message opens lazily, and so does the burst.** `handlers()` always answers, because the
  metadata half (title, usage, model) must be recorded whether or not anything is displayed — but a
  message is opened, and a burst announced, only when text or a tool actually arrives. Otherwise
  the post-turn `session_info_update` that claude-agent-acp sends after *every* turn would post an
  empty follow-up to every conversation, log a misleading "rendering a follow-up" line after every
  exchange, and leave each idle conversation holding a three-minute timer.
- **A burst is sealed a moment after the harness reports a result.** In the default `once` delivery
  mode nothing is sent until the buffer completes, so "the work finished" has to be detectable: the
  `usage_update` tied to a terminal `result` carries `cost`, the mid-stream ones do not (verified
  against claude-agent-acp 0.58.1). That marker only *shortens* the timer rather than closing
  outright, because the ACP schema documents `cost` as "Cumulative session cost (optional)" — a
  harness reporting it on every snapshot would otherwise have one report cut into a message per
  snapshot. A long quiet window backs the whole thing up.
- **Closing is awaited where it matters.** `close()` returns a promise, and `runTurn` awaits it
  before writing its own reply into the same lane. Fired and forgotten, a burst sealed by an
  incoming turn would flush concurrently with that turn's answer and the background report would
  land underneath something it has nothing to do with, its marker orphaned above both.
- **A cancel's trailing writes are dropped — once the stopped turn has ended.** A cancelled tool
  call still emits its `tool_call_update`, after the prompt has settled. Two tests catch it: while
  `aborting` stands (between the stopped turn's end and the next turn) anything tool-shaped is the
  cancelled turn's tail, and once a new turn has cleared that flag, the tool ids the cancel
  snapshotted still identify it — which matters because a message sent right after `/stop` starts
  the next turn within milliseconds, so the wreckage would otherwise be rendered into *its* reply.
  That is the case the deleted drain described verbatim. Before the stopped turn ends
  (`TurnState.stopped`) nothing is dropped: the harness is still working on it, and a call it starts
  then is drawn with `still running after /stop` (`ToolEvent.afterStop`).
- **A rendering burst reads as running.** Opening the message takes a typing hold
  (`TurnRunner.holdTyping`), released after the seal's flush — every surface that says "running"
  reads typing, and on the web UI that is the topic's dot, its "running" label and the Stop button.
  Holds are counted per conversation because a turn and a burst overlap at both ends: `runTurn`
  switches typing on before the runtime seals the previous burst from inside it, and a finishing
  turn's cleanup can run after a new burst opened. Whoever lets go last switches it off.
- **So does the agent before its first word.** The session asks the sink for a hold of its own
  (`FollowUpSink.holdRunning`), counted with the others, or a topic would read as idle while the
  agent thinks. Newer claude adapters say when a turn of its own starts and ends (`inOwnTurn`), and
  the hold is that turn, output or not. For one that never says so it starts when a background task
  completes or fails with no turn running, and ends when the burst that answers it is sealed, a turn
  starts, or `TASK_WAKE_GRACE_MS` is up — never by `backgroundActive()`, which can outlast the
  answer. Once an agent has said so, the task alone starts nothing (`reportsOwnTurns`). `/stop` and
  the child going away end either at once, `workingAlone()`'s limit one whose end was lost, and an
  agent taken back after a restart gets it again with its first sink. A sub-agent topic's stage does
  not read typing (`Delegation.stageOf`).
- **`/stop` reaches a burst, or the agent while it reads as running without one.**
  `stopBackground()` sends `session/cancel` with no prompt in flight — claude-agent-acp's `cancel()`
  interrupts the SDK query regardless (verified live against 0.81.0 and 0.119.2: no further output,
  and the next turn answers normally). It marks
  the burst's open tools ✗ and seals it at once, and records their ids as wreckage *without*
  setting `aborting`, which would stand until the next turn and drop every later background
  report's tool bubbles. It answers false for a burst that only ever carried metadata and otherwise
  between bursts, where no model cycle is running and claiming a stop would be untrue.
- **A burst is told the model and effort when it begins**, the same up-front report `runTurn`
  makes. Both arrive with `session/new` and are never re-sent unless they change, so without it a
  background report's footer fell back to config — which for the `claude` harness names no model.

Where the message goes comes from `ConversationState.lane`: the lane the last turn ran in, recorded
by `setLane` and never cleared. It used to be an *active* address wiped at turn end, which is why
three separate things were dropped after a turn — background output, a late harness title, and a
reverse command from a job the agent left running (`resolveAddress` answered "this conversation has
no active turn right now" and the job's whole report went nowhere). All three read the lane now.
Nothing reads "is a turn running" off an address; the merger's phase is the authority on that.

That last one widens the reverse-command token from turn-scoped to conversation-scoped; the cost is
spelled out at `resolveAddress`.

agy runs on this runtime, so it has the same sink. Nothing out of a turn was seen from `agy acp`
1.5.1 either — a subagent it started stayed quiet for the minute after the turn ended — so an
event that does arrive is **logged** rather than dropped silently.

#### What a turn used (`turn-meter.ts`)

`AgentStreamHandlers.onTurnUsage` is told once, before the conversation reads as idle, for every turn the
agent got, however it ended, and for every stretch it worked with no turn open. `TurnRunner` passes it on to
`ConversationHooks.onTurnUsage`; iterations are the one thing that counts it so far. The prompt's answer has the
tokens and is read before anything about it can throw (`createTurnPromptDriver`). What the harnesses do, recorded
on the real adapters on 2026-12-24 (claude-agent-acp 0.119.2, codex-acp 2.5.0) and replayed in the test:

- **claude**: `_meta.quota.model_usage` is the one to add up. The total beside it leaves out sub-agents and is zero
  for a turn that was stopped. A prompt another one joined is answered with zeros, and the last has the whole.
  The cost comes in `usage_update`, several times a turn, and is the conversation's so far, in the next process too.
  What it does by itself, after a sub-agent or a command of its own ended, is in the cost and in no answer: such a
  turn is marked `tokensShort`.
- **codex**: the whole turn in one answer, and nothing for one that was stopped. Never a cost, nor the tokens of its
  sub-agents, so a turn that started one is `tokensShort` too.
- **CodeBuddy** has a cost without a currency, credits by the call. Only a three-letter code makes it money.

A turn that crosses a gateway restart is told of by the process it ends in: the meter goes along
(`HandedOverAcp.usage`), and the answers to prompts before the last are read by the ledger for it
(`RpcLedger.armAdopt`). One the last process went away in is told of with nothing but when it began
(`TurnOutcomes.recoverInterrupted`, `TurnUsage.unseen`). A side question is not counted.

#### A `/stop` that does not stop the agent

On 2026-11-13 (#214115) a cbc turn ran for eleven minutes after `/stop`, two more `/stop`s seemed to
do nothing, and only "End agent" ended it — while every tool call it made was dropped as the
cancel's wreckage, so the chat showed nothing. Measured against a real cbc the same day, it was two
things. The first `/stop` came one second in, during the cold start, when there was no session to
send `session/cancel` to: the prompt went out anyway (reproduced on 3.2.0: a `/stop` three seconds
into a fresh topic, and the turn still ran its commands and answered). And CodeBuddy 2.181.0 does act
on a cancel, but takes 10–12 s, longer than the person waited before ending it. `session/cancel` is
a notification — it asks, and nothing bounds how long the harness takes or makes it comply. Three
things answer it:

- **A deadline** (`STOP_GRACE_MS`, 20 s, or half the watchdog if that is less). `abort()` calls the
  running turn's `turnStopped`, which marks the turn stopped and starts the clock once (a second
  `/stop` does not restart it). If the turn has not ended by then, the child is ended — `/kill`'s
  remedy, applied for the person — and the turn ends as a stop, with a notice in the chat; the next
  message resumes the session through `session/load`. A harness that cannot reload a stored session
  (`canResume`, the same test `reclaimState` uses) keeps its child, and the notice says `/new` ends
  it. Harnesses that honour the cancel end their turn in well under a second, so for them nothing
  changes. Separate and untouched: a `/stop` while claude still holds a joined message ends the
  child at the turn's end (`endChildAfterStop` in agent-acp.ts, steering below), which its
  cooperative cancel reaches long before the deadline.
- **A stop before the prompt is out is not lost.** A `/stop` while the child was still starting had
  no session to send `session/cancel` to, so the prompt went out afterwards and the whole turn ran.
  `abort()` with no turn prompt out sets `stoppedWhileStarting`, and runTurn returns before
  prompting; `TurnRunner` likewise skips `agent.runTurn` when the signal tripped while it was
  resolving the lane or building the prompt.
- **Nor is what it was asked.** Such a turn's input goes in with the person's next message, like the
  backlog behind it, and the ack quotes it. `TurnRunner.unsentInput` is the judge — the prompt still
  being built, or `AgentSession.turnNotStarted` — and `FailedInputs.unsent` sorts it by the rule a
  failed start has; a slash command is dropped and named. Through 3.100.2 it was gone, under an ack
  saying the reply had got that far, which mattered more once a page's message no longer sat out the
  merge window: a quick `/stop` lands here instead.
- **What it does after the stop is shown** (see the wreckage rule above).

#### Starting a session without running a turn

`AgentSession.ensureSession(token)` does everything the first turn does except send a prompt:
spawn, `initialize`, `session/new` (or `session/load`). It exists because the model list arrives
in the `session/new` response, so `modelSelector()` genuinely has nothing to report before a
conversation's first turn — and `/model` used to answer "send a message, then /model", which is
unactionable right after `/cd` invites you to pick a project and then a model.

`ensureStarted` shares one in-flight startup between concurrent callers. That is load-bearing now
that there are two of them: `active` is assigned only at the *end* of startup, so an unguarded
second entrant would spawn its own child, overwrite `proc`, and leave the first as an orphan that
no `dispose` can reach while it still holds the harness's session.

A startup that fails says how far it got (`StartupProgress`, `startupFailureMessage`): a process
that never answered `initialize` "did not start", and one that answered and then failed or went
quiet on `session/load` / `session/new` / `set_config_option` "started, but …" — with the agent's
own error (its `data` included) when it sent one. Either carries the tail of the child's stderr
(`adoptChild` keeps the last 4 KB). The two used to read alike, as a launch command missing from
PATH, which sent the person to the wrong place for the four agy starts of 2026-11-11 that had
answered `initialize` in 11 ms and hung on `session/new` behind a relay answering 502. Whatever
`ensureStarted` throws reaches TurnRunner marked `undelivered` (see
[Failed turns](#failed-turns-held-input-and-retry)): no prompt was sent.

#### A message sent while a turn runs (`steer`)

A message the user sends mid-turn is handed to the running turn — the way Claude Code's own CLI
queues what you type while it works and shows it to the model at the next tool boundary — and
nothing is cancelled: the tool that is running finishes. `InboundMerger` offers it
(`deps.steer`), `TurnRunner.steer` builds its prompt exactly as a turn's and passes it to
`AgentSession.steer`, and the runtime answers `joined`, `detached` or `refused` (`SteerOutcome` in
`types.ts`). Refused messages wait behind the turn and run as the next one, which is all the
gateway did for any harness before. `TurnRunner` refuses two kinds itself: a slash command (it only
runs as one at the start of a prompt), and a message from a lane the turn is not answering in.

How a harness takes one is read off its `initialize` (`acp-steering.ts`, where the evidence lives),
probed 2026-10-10 with a message sent six seconds into a thirty-second foreground command:

| mode | harness | what is sent | what happened |
|---|---|---|---|
| `prompt` | claude (claude-agent-acp 0.81, Claude Code 2.1.296) | another `session/prompt` | queued at priority `next`, absorbed at the tool boundary (`absorbed_mid_turn`); the command ran its 30 s; one reply answered both |
| `steer` | codex (codex-acp 2.2.1, codex 0.160.1), opencode (2.6.7+) | `_session/steering` → app-server `turn/steer` (codex) / advertised via `_meta.steering.supported` | read before the next model request; same result; one `end_turn` |
| `none` | opencode (before 2.6.7, e.g. 2.0.26) | nothing | advertises neither; a second `session/prompt` is rejected (-32603) and the message lost — so it is never sent |

`agy acp` 1.5.1 declares neither, so it is `none` and everything queues.

Two things in `runTurn` exist for `prompt` mode:

- **The turn ends on the LAST prompt it sent**, not its own. When Claude Code absorbs a queued
  message, the adapter settles the first prompt as soon as the absorbed one starts being answered,
  and the reply streams under the second. Ending on the first `stop` would close the turn and push
  the very answer the user asked for into a background-update message. `send()` re-points
  `promptDone`/`ownResponse` at each prompt, and any of them rejecting fails the turn.
- **A message sent while the turn is still starting waits** (`promptSent`) instead of being
  refused: a cold start — spawn, `session/load` — can take seconds, and refusing would hold the
  message back for the whole turn.

claude-agent-acp also implements `_session/steering`, deliberately unused: it delivers at priority
`now`, which pre-empts — probed, Claude Code moved the running foreground command to the
background, answered at once, and the command's result came back later as a background
notification. A different feature from a queue. `steer` mode sends `idleBehavior:
"promptRequired"` so a harness that finds no turn hands the message back; codex-acp ignores that
and starts a detached turn, which is what `detached` reports — its reply then arrives through the
follow-up sink.

#### A side question (`/btw`)

`/btw <question>` is answered while a turn runs, without stopping it or queueing behind it, and
neither the question nor the answer becomes part of the conversation's context. It is a `local`
generic command, so `ConversationRegistry` answers it before the merger (`answerSideQuestion`);
`AgentSession.sideQuestion` asks it and `TurnRunner.beginAside` draws the answer — a message of
its own marked `aside`, header `↪ btw: <question>`, a closing line instead of the footer, and no
usage, model, status strip or library row, since the numbers would be the copy's.

Every message of the answer, a notice about it, and a refusal (the runtime's, or
`applyCommandTranslation`'s for a harness that has no `/btw`) is a reply to the `/btw` where the
platform has replies (`sendAside`), so a chat app hangs it off the question and the web UI can pair
the two by id and keep both out of the transcript ([its README](../platform/webui/README.md#side-questions)).
A refused reply — a native slash command's interaction is no message to quote, and QQ takes a passive
reply only within five minutes — falls back to a plain send, still marked `aside`.

Under ACP it is `session/fork` in the child already running (`acp-side-question.ts`): fork,
`session/resume` when declared, attach, prompt, read to the `stop`, then `session/delete` (or
`session/close`). The copy has its own update queue — the SDK routes by session id — so the pump
never sees it, and its permission requests and questions are routed to the side answer by session
id rather than to the running turn. `/stop` cancels it too (`stopSideQuestions`); the session's
silence timeout bounds it.

What decides support is the child's `initialize` (`sessionCapabilities.fork`), checked every time,
so a refusal names the agent and the reason (`SideQuestionRefused`). Probed 2026-11-13 — a fork
taken mid-turn, asked about the conversation, then the conversation asked to list its messages:

| harness | fork | notes |
|---|---|---|
| claude (claude-agent-acp 0.81.0) | yes | the fork is made on disk and not loaded — a prompt fails "Session not found" until `session/resume` |
| codex (codex-acp 2.5.0) | yes | live at once |
| opencode 2.2.5 | between turns only | a fork taken mid-turn carries on with the running turn too and repeats its commands, so it is refused while a turn runs |
| agy 1.5.7, CodeBuddy 2.181.0 | no | no `fork` declared |

#### Forking a topic (`/fork`)

`/fork` keeps the copy `/btw` throws away and gives it a web UI topic of its own. It is a
DAEMON_COMMAND, answered in `answerDaemonCommand` before the merger (`forkAndReport`), and only a
person can reach it: there is no reverse command or tool, because a conversation an agent could
open for itself would be a sub-agent without the card (Security invariant 6).

The order is: refuse off a platform without `TopicTree.forkThread` (`adapter.topics`, every one but the web
UI), with no stored session, while a turn or a background burst runs, and when the agent declares
no fork — `AgentSession.canFork`, which needs an `initialize`, so a conversation with no child is
started first, as `/btw` does. Only then is the topic opened (`forkThread`, named and drawn by the
web UI), its record written as the source's — binding, cwd, model, effort; the runtime reads those
when its session object is built — and its session started with `forkFrom`, which makes that
child's startup send `session/fork` of the source's stored id, then `session/resume` when declared,
instead of `session/new`. A copy that cannot be made takes the topic away again (`discard`). The
ack names the source's last turn (`HistoryStore.turnRecord`); a turn that started in the source
while the copy was being made is said in the fork, not undone.

The copy is made in the NEW topic's child, never the source's, because of what the harnesses do
across processes — probed 2026-11-20 in `project-scripts/fleetherd-fork/`, details in
`acp-fork.ts`: codex will not load a fork while the process that made it lives (`session/close`
does not release it), and claude, codex and opencode all fork a session another process holds.
Nothing is sent to either agent, and no history is replayed into the new topic.

> **The daemon auto-approves every tool permission request.** Agents run with full tool
> access. There is no per-call policy in the config schema by design — tightening tool
> permissions is delegated to the harness itself via that agent's `args`/`env`. The
> daemon's only access control is `access.allowFrom`. See
> [security invariants](../../AGENTS.md#security-invariants).

`onModel` reports what the harness says is actually serving the session, which is more
accurate than the config: the `claude` harness takes its model from `ANTHROPIC_MODEL` and
resolves aliases like `opus[1m]` internally. Header = what was asked for; footer = what
ran.

`onEffort` is the same idea for reasoning effort, read from the option in ACP's
`thought_level` category rather than by id, because the ids differ (`effort` on claude and
opencode, `reasoning_effort` on codex). It is re-reported with `undefined` when an update
drops the level, so the footer never keeps showing a level the session left, and at a turn's start
whenever the model has levels — `undefined` for `default`, which the status strip then reads off the
selector, since its effort switch shows `default` where the footer shows nothing.

`/effort` writes that same option (`setEffort`, sent to whatever id the harness gave it), and
the choice is held beside `modelPreference` as `effortPreference`, surviving `resetHandles`.
Both are seeded from the conversation's record when a session object is created (the registry
writes the record for a person's choice only, never a scheduled task's `--model`). Both are
re-applied after `session/load` as well as `session/new` — the model only when someone chose one
here, since the configured model was enforced when the session was created — and the effort after
a runtime `/model` too. Re-applying on load is not optional: probed 2026-09-23, claude-agent-acp
0.81.0 and codex-acp 1.13.0 both reload at their default level, so every idle reclaim would
otherwise undo the user's choice (opencode 2.0.14 keeps it, and then the re-apply costs
nothing, since an unchanged value is not re-sent). The order is model first, then effort,
because the levels on offer are the model's.

### agy over ACP (`agy-acp.ts`)

Since 2026-11-06 `harness: agy` launches `agy acp` (agy 1.5+) and is served by `agent-acp.ts` like
any ACP harness: sessions, `session/load`, the `model` and `thought_level` selectors, permission
requests (put to the person under a level that asks), `session/cancel` for `/stop`, pictures as image blocks and
the native tools over MCP. No launch flag from the previous print-mode runtime carries over —
re-measured on 1.5.1 (2026-11-06): there is no print-mode timeout to lift, permissions arrive via
`session/request_permission` (so `--dangerously-skip-permissions` would bypass permission levels),
and writes land in cwd (so `--add-dir` is unneeded). What `agy acp` 1.5.1 does its own way is in `agy-acp.ts`, each measured with
`project-scripts/talkcode-agy-acp/` and recorded in the file header:

- **Model ids.** The selector offers `gemini-3.8-flash` with a separate `thought_level`; configs and
  stored choices say `gemini-3.8-flash-high` (`agy models`). `agySplitModel` turns the second into
  the first plus a level, in `reapplyPreferences`.
- **A reload forgets the model.** `session/load` and `session/resume` answer on agy's default, so for
  agy the configured model is re-applied after a load too (`forgetsModelOnLoad`), not only the
  person's `/model` choice.
- **Warnings are message chunks** (`"\n⚠ API error (attempt 1) …\n"`, `"\n⚠ You have exhausted your
  quota on this model.\n"`). `AgyTurnWatch` (on `TurnState.agy`) keeps them out of the reply: a retry
  becomes a notice at once, a turn whose last output was a warning fails with it (`provider`), any
  other is said as recovered at the end.
- **Usage comes once per turn**, in the `session/prompt` response, summed over the turn's model
  calls: input plus cache reads is the context only for a turn that ran no tool. A turn that ran
  tools reads the last call's figure off agy's own transcript instead (`agy-transcript.ts`, a file
  tail here or a filtered `readTail` on a host): once at the end, which the footer waits for, and
  at most every 10 s while it runs, on each tool call. 1.5.8 also sends a `usage_update` after every
  model call; once one arrives in a turn, it is the turn's only source (`AgyTurnWatch.usage`) — no
  transcript reads, nothing at the end — but its `size` is the model's window, so it is replaced like
  the others. Every figure is reported against the point where agy compacts for that model
  (`agy-meters.ts` COMPACTION_POINTS), `contextWindow` when the agent sets one, or the budget its
  relay gave it.
- **Quota** has no ACP channel: `createQuotaMeter` (`quota-meter.ts`) runs the agy profile's source, `agy -p=/usage` (`agy-cli.ts`)
  — or the agent's `quotaCommand`, which through a model gateway is the only source. A turn's start
  reports the last reading only; the session's first output and the end of every turn read anew
  (`AgyMeterHelper`). Not at the start: the agent may not be up yet — a web agent's browser for the
  account is often still opening, its quota command then had nothing for it, and the strip stayed
  blank for the whole turn (2026-11-21). One run per source at a time, and one begun in the last 10 s
  answers instead of a new one, so conversations ending together share it. It is reported whenever
  it lands, even after the turn, and nothing waits for it: quota feeds the conversation's status
  strip, not the turn's footer. (A 5 s wait at the turn's end, which dropped a later reading, lost
  the quota on the first turn after a restart on a remote host, measured 2026-11-06.)
- **Tool labels.** Calls of kind `other` are titled `Run <tool>`; `agyAcpToolLabel` reads the tool
  from there (`invoke_subagent` → Task, `mcp_chat_send_file` → `send_file`). agy also sends a `name`
  field, but the SDK's validation strips it. Its generic `call_mcp_tool` is the exception: kind
  `execute`, title `Bash`, and the server and tool only in the input — `agyMcpCall` reads those and
  labels the row `MCP <tool>` with the server as the preview. The same name heads the permission
  card (`permissionRequestOf`), with the server in its title because that card's second block is
  the change the tool will make, not the tool's arguments. codex's MCP calls are kind `execute` too,
  titled `<server>: <tool>`; `codexMcpCall` reads them and they are drawn the same way.

`/usage` and the other CLI-answered names still go to one-shots (`agy-cli.ts`): `agy acp` survives
them but hands them to the model as a question.

- **A second prompt mid-turn is taken** (`takesPromptMidTurn`, measured on 1.5.8), the way
  claude-agent-acp's `promptQueueing` is, but unadvertised — so `steeringModeOf` is told.
- **A background command ends the prompt**, and what agy does when it finishes is never sent: its
  own turn has no prompt to stream under, and its first permission request waits for the next one.
  `agy-plugin.ts` ships a Stop hook (`agy-plugin/` at the package root) that holds the turn open,
  silently, until agy's mailbox has something new. Linked like the skills via `agyPluginProvision`
  (local and remote). The file header has the measurements and the limits.

### An agent that goes away mid-turn (`agent-reconnect.ts`)

A `connect` agent's connection is the agent, and the service behind it carries on when it drops —
it restarts its container, or the network blips. Until 3.27.0 every such drop was a ❌: on
2026-11-21 one such restart failed three turns at once with `connect ECONNREFUSED`, including one
that was only queued there, and each needed a person to send "continue". Now the runtime waits it
out.

- **Which agents.** The dial is tried again for a `connect` agent, and for any agent whose
  `initialize` declared `agentCapabilities._meta.fleetherd.reconnectTurn` or `.promptId` (a relay
  run as the agent's `command` is a process standing for the same service). A dial is "unreachable"
  when it is refused or the connection closes before the agent answers (`AgentUnreachable`); an
  answer the agent gave — a bad token, a missing setting — fails at once, as before. Other harnesses
  are untouched.
- **The window.** `RECONNECT_WINDOW_MS` (2 minutes) from the moment the connection was lost, tries
  after 1, 2, 4, 8 and then every 15 s. A container restart takes `docker stop`'s 10 s plus a few to
  start, a recreate after `compose up --build` the same again: two minutes covers that with room,
  and an agent that is really down still reaches the chat as a failure soon, well inside the 600 s
  silence watchdog. Only when the window is over does the turn fail as before — ❌ with Reconnect and
  Resend for a turn the agent had, the held input and Retry for one it never got.
- **Back, but unable to start.** The service answers the dial and then fails the start — an error to
  `initialize`, or nothing within the 30 s startup deadline. That is not dialled again; the turn fails
  at once with the same "lost its connection mid-turn" notice and buttons, and keeps the half reply.
  A failed start tears the child down without setting `aborting`, which means a person's `/stop` and
  nothing else: through 3.100.2 it set it, so such a turn was recorded as done.
- **What the chat sees.** Nothing for a blip. Past 10 s, one ⚠️ notice and a ✅ once back — the
  remote link's convention (`watchRemoteLink`). The log has every try.
- **Picking a turn up never sends the input on the gateway's own initiative.** After a mid-turn loss
  the same session is loaded (`session/load`; a session that comes back new fails the turn) and a
  reconnect prompt is sent (`_meta.fleetherd.reconnect`). An agent that declared `promptId` gets
  every prompt with `_meta.fleetherd.promptId`, and the reconnect names it; if it never took that
  prompt — it was queued when the service died — it refuses with `data.notSent`, and only then is
  the prompt sent, under the same id, which the agent takes at most once. An agent that declared
  `reconnectTurn` alone is picked up only once the turn showed reply text: before that a running
  turn and a queued one look alike from here, and a reconnect to a queued one would pick up the
  previous reply. A dial that fails before the prompt is written sends it once the agent answers.
- **The id is stable across a Retry.** `promptIdOf` (failed-input.ts) hashes the batch's message
  identities, and a Retry keeps each message's original identity in `InboundMessage.deliveryId`
  (the Retry rewrites `messageId` and `timestamp`). So a person's Resend of a turn the agent already
  took reaches it under the same id, and the agent picks that turn up instead of starting the task
  again. A new message with the same words is a new id.
- **Compatibility.** Every field is under `_meta.fleetherd` and sent only after `initialize` declared
  it: an older agent never sees a `promptId`, and an older gateway never sends one.

### `agent-common.ts`

Protocol-agnostic pieces every spawn must get *identically* right: the child
environment, working-directory resolution (`agents[].cwd`, or an auto-created
`~/.fleetherd/agents/<id>`), tool-preview formatting, and child termination (SIGTERM, then
SIGKILL after `KILL_GRACE_MS` — harness CLIs may ignore SIGTERM mid-turn).

`buildAgentEnv` runs at every spawn, which makes it the one place that provisions
what the reverse CLI depends on: the shim at the front of `PATH`, followed by the injected
`AgentProvision` list assembled in `commands/start.ts` (`bundledSkillProvision`, `agyPluginProvision`,
`instructionsProvision`, `managedSkillsProvision`) under the home this agent runs as. An agent on a
remote host runs the same list through `prepareRemoteSpawn`.

#### Agents on a remote host

An agent with `host:` is spawned through that host's `RemoteHost` instead of `child_process`, and
everything else in this module has a remote twin used at the same points: `prepareRemoteSpawn`
(reach the host, settle the directory there, place the bundled skill, the operator's instructions
and the managed skills), `remoteAgentEnv` (an overlay — the
base is the host's login environment, never this daemon's), `expandRemoteHome`, and
`watchRemoteLink`, which tells the chat about an outage longer than a blip and restarts the silence
watchdog when the link is back (the runtime's `onSilence` also re-arms while the link is down: an
outage is not the agent being silent). `AgentChild` is what the runtime holds — met by a local child
and a `RemoteChild` alike — so it does not branch on where its process is beyond the spawn.

The rest of the daemon follows the same rule — the agent's machine is the one that matters: hooks
and an agent's scheduled `--bash` tasks run there (`shell-run.ts` runRemoteBashCommand),
inbound files are written there (`attachment-io.ts` remoteAttachmentSave), `send-file` fetches from
there (`daemon.ts` sendAgentFile), and `/cd`, `/skills`, the claude cache countdown and opencode's
log are read there. The `/cd` menu code is synchronous, so a remote listing is read into
`ConversationControls.remoteScans` first; an explicit `/cd` always refreshes it.

### What a session is given: the user's words, three tools, a skill

The runtime adds no text of its own to a turn. `promptBlocks` sends the user's text as the only
text block on every turn. Until 1.40 a `<system-reminder>` went in front of
each session's first turn — see [`src/ipc/README.md`](../ipc/README.md#how-it-got-here) for its
history and why it went.

The user's pictures go in as ACP `image` blocks ahead of that text, on a harness whose `initialize`
claims `promptCapabilities.image` (asked per harness, kept across a rebuilt child like
`loadSession`); the text still names each by its saved path. `agy acp` claims it; a model there that
cannot see (GPT-OSS) answers that it cannot, without failing the turn (probed 2026-11-06). A harness
that does not claim it gets the text alone and a log line saying the pictures stayed paths. Which pictures qualify is
core's call (`attachment-ingest.ts` `pickImages`); `turn-runner.ts` only base64s them, for a turn and
for a message joined into one. Verified 2026-10-19 on cc and cx, both fresh and mid-turn: two
screenshots read with zero tool calls. A picture whose pixels do not decode does not wedge the
session on either — Claude Code swaps it for a text note before the request, codex falls back to the
path.

What replaced it:

- **Native tools**, ACP only. `acpMcpServers` lists `fleetherd mcp` — named `chat`, so Claude
  Code shows `mcp__chat__send_file` — in `session/new` *and* `session/load`, as a stdio server the
  harness starts per session (for an agent on a remote host the gateway serves that session
  in-process instead: `remote-hosts.ts` runCli). Stdio because every ACP agent must support it (2026-10-09: cc, cx and
  oc also advertise http, which would mean a listening port where there is only a 0600 socket).
  Its environment is spelled out — token, socket, and the session's cwd for relative paths —
  because a harness may not pass its own on (codex gives MCP servers an allowlist), and ACP's stdio
  entry has no `cwd`. It is re-invoked through `selfInvocation`, so a test worker, which is not the
  CLI, gets no server at all rather than a broken one.
- **The skill**, every harness that has a known skill directory (`skill-link.ts`): `~/.claude/skills`
  for claude, `~/.agents/skills` for codex and opencode, `~/.gemini/config/skills` for agy — each
  probed by asking the model what it sees, because a directory a harness documents is not
  necessarily one it reads (agy's own help names `~/.gemini/antigravity-cli/skills`, and a skill
  there never reached the model). The evidence is in the file header. `super` is a symlink into the installed package; `fleetherd` a symlink to
  a copy rendered from it at every spawn with the library line in its description
  (`bundled-skill.ts`, written only when its bytes change; on a host, under the version's own
  directory, sent only when its digest changes) — so it is only on machines that run the daemon
  and always the running version's own. Linked only once the harness's own config
  directory exists; a real directory by that name is the operator's and is left alone.
  `FLEETHERD_NO_SKILL_LINK=1` turns it off — set it on a test daemon run from a checkout, or
  it repoints the live daemon's link at the checkout until the live one next spawns an agent.
- **agy gets the tools over ACP** like the others — `agy acp` takes stdio MCP servers in
  `session/new` and names them `mcp_chat_send_file` (probed 2026-11-06).

#### Why nothing of the gateway's is in the prompt

Decided on 2026-10-09, after the injected hint had already shrunk from thirteen lines to three: any
text the gateway puts in front of the work tells the model what kind of job this is before it reads
the job, and no wording avoids that. A change that adds text to what an agent receives needs to say
why the harness could not carry it.

#### The nine things the person did not type

Each was decided with the operator and is kept to the one place it is for. A tenth is the
operator's decision, not yours.

1. **What its sub-agents did** (`delegation.ts`, 2026-11-02), in a `[sub-agent updates]` card, because
   no harness can carry another conversation's state. It goes only to the conversation that opened
   those topics, and is shown folded there before it is sent. It tells only about turns
   - it handed them;
   - the person started or joined by writing in one (2026-11-06), quoting what they wrote above the
     result: until then the agent that opened the topic went on summarising, reviewing or redoing work
     from a reply the person had already corrected there;
   - an update card about their own sub-agents woke in them (2026-12-15): a part carrying its parent's
     job through parts of its own otherwise finished without the parent hearing;
   - a one-shot background command the sub-agent started woke in them (2026-12-21): `schedule
     background` carried the job and the parent heard only that it started.
2. **`hooks.turnFailed.continue.message`** (2026-11-02), sent after a failed turn: the operator's own
   words, announced in the chat first, off unless configured.
3. **`task-send --forward`**: the reply it carries into a topic arrives under a
   `↳ Forwarded from … · turn N` heading, a source label, because those words are another agent's
   verdict and without it the agent would take them for the person's instruction.
4. **The review loop** (`task-new --review-by`, `delegation.ts`, 2026-11-20): the same forward, sent by
   the gateway instead of a coordinator — a part's reply to its reviewer, the reviewer's reply back to
   the part — under that heading with the commit range or the verdict added to it, and no words of the
   gateway's around it. It replaced the hops coordinators only relayed (126 of the 218 turns update
   cards woke them into, in a week); the reviewer and its text are on the card the person confirms.
5. **A waking scheduled bash task** (`schedule add --bash … --wake`, `schedule-service.ts`, 2026-11-27):
   when a run matches its `--wake-on` rule, the run's output tail arrives in the conversation it was
   registered in under a one-line `↳ Scheduled task "<name>" · exit <code> · <duration>` source label
   (a run that came to no exit code has the reason there: `interrupted: …` for one cut off with the gateway)
   and nothing else from the gateway — no instructions, no explanation — because the agent itself asked
   to be told that command's result.
6. **Cross-session delivery** (`fleetherd sessions send`, `cross-session.ts`): a one-way message from
   another conversation arrives under a one-line
   `↳ Message from <sourceTitle> (<sourceTopicId> · <agentId>)` source label and nothing else from the
   gateway. It is gated by `delegation.confirm` (buttons only, `acceptsText: false`), private-agent
   isolation, external-coordination-topic refusal (`COORDINATION_WRITE_ACTIONS`), an iteration's own rule (its main
   topic alone, and a tap unless a person is in the turn: `assertHeard`), internal `handTo`
   queueing (never interrupts, never parses slash commands), and `CrossSessionGuard` rate/hop limits.
   The web UI gets the confirmation as a card (`relayCard`), drawn once more through the outcome's `redraw` when the
   message is delivered or was refused after the tap; a chat platform gets the same text and buttons without one.
7. **A `connect` agent's project context** (`project-context.ts`, 2026-12-01), in the session's
   `_meta.fleetherd`, not in a turn: its harness is a service that does not read the directory it works
   in, so the gateway reads what a local harness would — `projectInstructions` files from the git root
   down to the working directory, and the skills they name. The section headings are the gateway's, and
   two sentences: that a file over 32 KiB was left out and where it is, and which MCP servers a
   `.mcp.json` defines. Facts only; how to reach them is the operator's instructions' to say.

8. **An iteration's messages to its three agents** (`iterate-service.ts` `deliver`, 2026-12-23): the
   gateway drives that loop, so each message is the whole of what an agent there goes by — what its
   part is, the job, how to hand in, the commands there are, the list and the page when jobs are picked. All of the words are in
   `core/i18n/iterate.ts` and nowhere else. The first one of each conversation says at its top which
   directory the agent has been put in (`compose`: the very path `renewTask` is given), so that it does not
   `cd` there before every command; it stands outside `reviewer.body`, whose wording was tried out.
   Each goes out through `handTo`, so the topic shows it whole, under a header the agent is not sent.
   No other conversation gets any of it.
9. **What stands before the first words in an iteration's main topic once that was cleared**
   (`iterate-service.ts` `introduce`, `core/iterate-pick.ts` `chatMessage`, 2026-12-24): the list of jobs, the
   direction, what the person said lately, the questions still open and the commands there are, under a one-line
   `↳ Iteration "<name>" · …` source label. Their own words come last and as they are, under a label of their own.
   Clearing costs nothing then: what was decided is on the list or on the direction page, and an agent that has just
   been cleared sees both. `TurnRunner` asks for it (`ConversationHooks.introduce`) before a turn, or a message joined
   into one, that a person wrote or another agent sent (6; under `chat.passed` then, 2026-12-25); never before a command, which an agent runs only as the first thing in a prompt. It
   counts as told once the prompt is with the agent (`onPrompted`), and no longer when it turns out not to be. The
   library and the person's bubble keep their words alone; the topic shows the rest under them, folded, under a header
   the agent is not sent.

A sub-agent gets the task text it was handed — and, when one is forwarded, that heading and the reply
under it — and nothing else; how to split a job and use the updates is the `super` skill's
(`skill-super/`), read through the harness's own skill mechanism. (A standing dispatcher topic with an
`AGENTS.md` of its own shipped in 2.18.0 and was removed the same day: see `delegation.ts` for why.)

### `session/load` replay must not reach the chat

Resuming a stored session replays its whole history as ordinary `session/update`
notifications. `promptedYet` suppresses rendering until the first prompt — but on its own
that is a **race**, and losing it re-narrates the entire conversation into the chat
(2026-09-11: five updates suppressed, hours of history re-sent). The flag is written by
`runTurn` just before `prompt()` and read by the pump at dequeue time, with only a few
microtask ticks between them; the reader drops what it reaches and renders the rest.

So the flag now waits on a fence the pump releases (`replayFence`). By the time
`session/load` returns, every replayed notification is already queued — the agent emits
them before answering and one JSON-RPC stream is ordered — so the replay is a finite
buffered prefix, and `readNext` decides "caught up" by racing each read against a
macrotask: `AsyncQueue.next()` answers a buffered read on a microtask, so a `setImmediate`
can only win when the queue is empty. **That is an SDK internal** — see the Hyrum's Law
note on `readNext` and the contract test.

Two rules if you touch this: never start a second `nextUpdate()` while one is outstanding
(the abandoned promise is the one the queue feeds, so its message is lost), and release
the fence in `resetHandles` or a turn parked on a dead child waits forever.

### Asking the user something (ACP elicitation)

The client advertises `clientCapabilities.elicitation.form` at `initialize`, and this is
load-bearing rather than decorative: **claude-agent-acp keeps the model's own
`AskUserQuestion` tool disabled unless it is set** (`disallowedTools = elicitationSupport
.form ? [] : ["AskUserQuestion"]`). Without it a model that needs a decision either picks
for you or asks in prose and ends its turn.

The value must be an **object**, not `true`. ACP types it as `ElicitationFormCapabilities`;
claude reads it as a truthy check so `{}` satisfies it, but opencode validates strictly and
answers `form: true` with `-32602 Invalid params`, which fails `initialize` and takes down
every opencode session — not just its elicitations.

Path: `elicitation/create` → `parseFormElicitation()` (pure; reads the questions back out
of the request's JSON Schema) → `AgentStreamHandlers.onElicit` → TurnRunner's
`onElicitRequest` hook → `daemon.askButtons()`, the same machinery the `ask` reverse
command uses. Anything unrenderable (url mode, no turn open, no tappable options) is
`cancel`led rather than answered, so the model learns the question went unanswered instead
of acting on a choice nobody made.

**An option's `description` is carried past the SDK** (`acp-elicitation.ts`). The model's one line on
what choosing an option means travels in the option's own `description`, and SDK 0.29.0 validates the
request against a schema (`zEnumOption`) with only `const`, `title` and `_meta`, which strips it.
`relayElicitations`, wrapped around the stream like the relays for compactions and background tasks,
copies it into the option's `_meta` under `fleetherd/optionDescription`, beside whatever the harness
put there, for a single-select (`oneOf`) and a multi-select (`items.anyOf`) alike.
`parseFormElicitation` reads the option's own field first and that key otherwise. Once the SDK knows
the field, the first test in `acp-elicitation.test.ts` fails, and the relay and the key can go.
The same relay leaves out a text field's `format` unless it is `email`, `uri`, `date` or `date-time`: those are
all SDK 0.29.0 knows, and one it does not (`password`) has the whole request refused, form and all. A test of its
own fails once that is no longer so. `password` leaves a mark in the field's `_meta` (`fleetherd/secret`), which
becomes `ElicitField.secret`. Only the agent's own word sets it, never a field's name, and only one thing reads it:
the page, which drops that field from what it keeps of a form taken back.

**A form with anything to fill in is one card, answered once** (`elicit-form.ts`). As soon as one property is a
free text, a number or a checkbox, `parseFormElicitation` hands the whole form over as `fields`, in the agent's
order and with its questions among them, and `questions` is empty. claude's `question_<n>_custom` is not such a
field: it is an optional text beside a question. A property that cannot be put in a form (a multi-select, a
question with no usable option) is left out with a log line, unless it is required: then the form is
`cancel`led, because an answer without it is none.

- Where the platform draws forms (`capabilities.forms`) one message has two buttons, submit (index 0) and cancel
  (index 1), and the card with the fields. It is a `PendingAsk` like any question, so waiting, the reminder,
  the timeout, `/stop` and a restart are the ones above. Submit is a click with `ButtonInteraction.form`.
  `checkForm` holds it against the fields; if it does not pass, or came with no values, the card stays open and is drawn again
  with one sentence in `problem`. An accepted one goes to the agent with only what was filled in, each value in its own type.
- Elsewhere `askFields` asks a field at a time: text and numbers are typed, a checkbox and a choice are tapped, an
  optional field can be skipped, and every step has a button that calls the form off. What cannot be the answer
  is asked for again with the reason. A platform without buttons cannot be asked at all, as with any question.
- What is typed while a form card is up goes to the agent, as beside a permission request: the card takes its
  values from its own fields. `ElicitGap.acceptsText` is set by hand for it, since `every` over no questions is true, and that
  used to hold the first message back and drop it.
- What is filled in never goes into this module's log lines, a password among it: a problem names the field and not
  the value, and a parked answer nobody took is logged by its length. (The `[in]` line every message gets in
  `src/platform/` has the first 50 characters of one typed in a chat app.) It is shown on the answered card like any other text.

**A question can also be answered by typing.** claude declares a free-text `question_<n>_custom`
field beside every question (its "Other" box) and prefers it over the enum, so a message typed while
a question is on screen is recorded there — `ElicitQuestion.customKey` carries the key. The
interception lives in `ConversationRegistry.route()`, deliberately placed past the gate and past the
daemon commands but **before the merger**: reaching the merger is the bug. The merger hands a
mid-turn message to the running turn as a new message, and the running turn is the one blocked on
the question; before this interception (when the merger still cancelled the turn instead) typing an
answer to question 2 of 3 killed the form — the first two answers thrown away, the third never
asked, and the reply re-run as a fresh instruction. Not consumed: a message carrying attachments
(the field takes a string), and any question whose form declared no free-text field (sending the
words as the enum value would hand the agent something it never offered). Both go to the merger as
ordinary messages, which no longer cancels the turn — so the way out of a question you cannot
answer is `/stop`.

**A question that takes more than one answer** (`multiSelect`, `type: 'array'` on the wire) is a
stateful bubble rather than a one-tap one: each option carries a checkbox in its own label, a tap
toggles it and repaints the row, and a Done button one index past the options — which is what lets
`onAskClick` tell "finish" from "toggle option n" without a second id grammar — resolves the round
with everything ticked, in the agent's own option order. Done with nothing ticked says so and stays
up, because there is no answer to give and a silent no-op reads as the bot ignoring the tap. All of
that rests on repainting the posted buttons, so it happens only where `capabilities.editButtons` is
true; elsewhere the round degrades to one tap and the body says so, pointing at typing — which
genuinely works, since a typed answer travels under the free-text field the harness prefers anyway.

Questions are retired — buttons cleared, outcome written onto the bubble — on every exit: a tap, a
typed answer, a timeout, `/stop`, `/new`, the agent taking it back (below), and any cancel of the turn
(`abortTurn`, the one choke point every cancellation passes through). Leaving one behind is not cosmetic: its buttons stay
live against a request that no longer exists, `hasPendingWork` pins the child until the ask times
out, and the next message would be read as its answer. The clearing goes through `editButtons(ref,
text, [])` rather than a text-only `editMessage` for the reason given at `editModelMenu` — only
Discord and Telegram drop components on a plain edit.

Why one was called off has two forms. `CallOffReason` is what the log says; the card, and the line under the text on a
chat platform, say `CALL_OFF_NOTES` (`daemon-menus.ts`) in the gateway's language. A new reason does not compile until it has both.

**An agent can take back what it asked** (`$/cancel_request`), a permission request too: what it waited for
settled itself. `withdrawalOf` (`agent-acp-translate.ts`) turns that into the `withdrawn` signal that goes with the
request through `onElicit` / `onPermission` to `postAsk` (`AskButtonsOptions.signal` with `signalMeans: 'withdrawn'`).
It is not the SDK's own `signal`, which is aborted for every open request when the connection closes as well: a gateway
that stops takes nothing back.

- The card closes as `withdrawn` and says no answer is needed, the turn goes on, and nothing more of the same form is
  asked: not the next question, not the next field. A card still being posted closes as it lands, and one not yet sent
  is not sent. An answer and a withdrawal that cross come to whichever settled the ask first (`settleAsk`).
- The agent is answered `cancel`, and a permission request `cancelled`, whatever the handler came back with
  (security invariant 1).
- Words typed from then on are a message. Words held for a question on its way (`ElicitGap.parked`) become one
  too: `asMessage` sends them on.
- The web UI keeps what was typed into the form on its card, in the page's memory only
  ([webui README](../platform/webui/README.md#a-form-to-fill-in)).

**An agent that goes away with something asked closes it the same way**, though its turn fails: nobody is left to take
the answer. The signal is joined with `AcpSession.gone`, one per process, which `resetHandles` aborts when the process
ended or is being ended. `handOver` drops it without aborting: an agent left running for the next gateway process still
waits, and is asked for again there.

Two things this costs elsewhere: the turn's silence watchdog treats a pending elicitation
as "blocked on a human, not hung" and re-arms instead of aborting (`awaitingUser`), and
option rationales are rendered into the message body because a button label cannot hold a
sentence.

Probed live: `claude` and `opencode` (2.6.7+) support form elicitation; **`dsh` 0.1.2-rc.1
and older `opencode` (1.18.27) send none at all** (older opencode sent no reverse requests
whatsoever, not even `session/request_permission`). Where elicitation is not implemented, a
model that wants to ask writes the question as text and ends the turn, which the user answers
in the next message — a graceful degradation that needs no code.

## Skills the gateway keeps

`<configDir>/skills/` is a second kind of skill, beside the two the package bundles: one an agent
writes through `fleetherd skills` (`skills-store.ts`) or a person commits to the shared repository
(`skills-repo.ts`), delivered to every agent on every host at
spawn (`managed-skills.ts` `managedSkillsProvision`, locally and on a remote host). The copy lives
in `~/.fleetherd/skills/<name>/` — never under a version directory — and is
read-only; the link into each harness's skill directory is made only when the harness's own config
directory exists, and is repointed or removed only when it points back into that copy. A real
directory, a real file, or the operator's own link at the same name is left alone and logged.

`SKILL.md` is capped at 64 KB and every write is validated (`skills-store.ts`), because the skill
enters every agent's context. `show` prints a content hash; `patch` refuses unless it carries that
hash, so a half-read edit cannot silently undo a newer one. Each change is one commit
(`skills-git.ts`), its action and versions in `Fleetherd-*` trailers, its author naming the writer
(`fleetherd`, `fleetherd-review`, `fleetherd-web`). `history` is `git log` over `skills/<name>` and
`archive/<name>`, so a person's commit is listed too, and `revert <id>` restores the files as they
were at that commit's parent — whoever made it. `archive` moves the directory into `archive/`; the
next spawn takes the copy and every link of ours back, and the conversation the skill came from
gets one line. A skill that arrived by `git pull` and breaks the rules (`skillProblem`) is not
delivered, and `list` says why.

**Git, and the network around it.** Local git is synchronous: a commit or a rebase over a few small
files takes milliseconds, and inside one turn of the event loop a spawn reading the skills can never
see a tree halfway through one. Fetch and push are asynchronous and time out. Every write goes
through `SkillsRepo.write` — pull, the synchronous store call, push — serialized with the
five-minute cycle, so the version a `patch` is checked against is the shared repository's newest.
When both sides changed one file the repository wins and the gateway's commits go to a
`fleetherd-unpushed-*` branch; nothing is force-pushed. Every git call runs with the machine's
config switched off (`GIT_CONFIG_GLOBAL=/dev/null`): a global hook, signing requirement or prompting
credential helper of the operator's must not turn a skill write into a hang. The store directory
became a repository in 2.42.0; `prepareSkillsRepo` moves an old one in as one commit at start and
keeps it as `skills.pre-git`.

**Resident and library.** A skill's tier is its frontmatter's `metadata.fleetherd-resident`
(`skillMetaOf`; the Agent Skills spec makes `metadata` strings to strings, so the gateway's keys are
flat quoted strings; before 3.0.0 they were `talkcode-…`, and both spellings are read as one key,
either `"true"` making a skill resident — see [docs/legacy-name.md](../../docs/legacy-name.md)).
Delivery copies every skill that reaches the agent (`fleetherd-hosts`,
`fleetherd-harnesses`, `deliveredTo`) but links only the resident ones; a skill moved to the library
has its links taken back — on a remote host once per daemon instance, remembered as `absent`. A
resident description is held to 120 characters on every gateway write; a person's commit over it
is delivered with a `warning`. Only a person changes the tier: `patchSkill` refuses an agent's or
the review's edit of that line (`assertResidentUnchanged`), and `setResident` is reached only from
the web UI's page. The library is reached through the `skills` native tool (`skill-library.ts`):
`search` ranks with `skill-index.ts` over the skills that reach the asker, and `show` returns the
file from the gateway (so a skill created after the agent started is readable at once), counts a
`read` use, and answers "unchanged" for a version this conversation and generation already read.
Every search and read goes to `skill-queries.ts`; the review is handed the reviewed conversation's
misses.

The same store is behind the web UI's skills page (`skills-panel.ts`): the page lists, creates,
edits, archives/restores and reverts through these functions, so its rules are these rules, and an
archive made there calls the same `notifySkillArchived`. It has no hard delete because the store
has none — its Delete is `archive`, and Restore is `restore`.

Use is counted from events the gateway already has (`skill-usage.ts`): a `Skill` tool call naming
the skill, a message starting with `/<name>`, or any tool call whose arguments mention
`~/.fleetherd/skills/<name>/`. A turn counts a skill once; `fleetherd skills` is management and is
excluded. `skill-lifecycle.ts` sweeps daily: 14 days unused marks expired, 30 archives; a pinned
skill is exempt, and nothing is deleted.

## `daemon.ts` responsibilities

**Outbound pacing is applied once, in the constructor.** `this.platforms` is not the map
the caller passed but a copy in which every adapter is wrapped by
`withOutboundPacing`. That single wrap is what puts the reply, the tool bubbles, the
reactions, the acks, the menus and the agent's own reverse commands on one shared per-chat
budget — the call sites across `conversation*.ts`, `daemon.ts` and `turn-runner.ts`
need no changes, and a path added later is paced by default rather than by remembering.

`stop()` **drains** the pacer before stopping the adapters: a queued write is somebody's
reply, and a lane that happened to be paused at shutdown must not lose it. Bounded by
`outbound.drainMs` so a chat the platform has silenced for minutes cannot hold the
shutdown for the same minutes.

**Slash registration is fixed at startup**, derived from config alone
(`buildRegisteredSpecs`), deliberately *not* the union of what agents report — see
[`core/command-translate.ts`](../core/README.md) for why that union misrouted commands.
Registration is best-effort: a failure is logged, never thrown, since slash is a
convenience over plain text. Duplicate names are deduped defensively (Telegram rejects
the whole `setMyCommands` batch on one duplicate).

**`ask` buttons.** `handleAsk` posts a button message and suspends the IPC response until
a click or timeout (default 1 h, matching `session.idleTimeoutMs`), then returns `{ chosen }` to
the blocked CLI process. An intermediate reminder is posted after 30 minutes if no answer has arrived.
Button ids are `ask:<reqId>:<index>` — the **index**, not the label, because Telegram
caps `callback_data` at 64 bytes and a longer id degrades to a lossy hash. On resolve or
timeout the buttons are stripped and the message annotated. On 1 h timeout, the resident agent
child process is automatically reclaimed to free system resources (either immediately if idle, or as
soon as the turn settles). When the user later responds, the session is resumed seamlessly via
ACP `session/load`. While pending, an ask also holds its conversation against idle reclaim
(`hasPendingWork`) until the ask timeout fires.

**At a stop, what a command waits on ends first.** `IpcServer.stop()` waits for every connection, and a
command's stays open until its question ends, so `stop()` calls `DaemonMenus.stopCommandAsks()` before it:
the command (`ask`, the confirmation of `sessions send`, `iterate set` and the like) gets `GatewayStopping`,
an error and never a yes, and its card says so. Whatever a command waits on goes through
`DaemonContext.askButtons`, which is what puts it under this. For an agent on a host, `stop()` then waits up to
two seconds for one-shot commands to flush and exit (`RemoteHosts.commandsOver`); anything still open at the handover
is ended with an unknown-outcome error rather than re-run (only bare `mcp` sessions cross a restart). What an agent asks itself (a permission, an elicitation) must not end here: a restart hands
it over unanswered, and `clearAsks()` ends what is left once the platforms are down.

**Harness pickers** — the bare form of an agent command (`/cc`, `/oc`) — post the agent's
*reported* commands as buttons, never a guessed list. Names already reachable through the
generic vocabulary are filtered out. Buttons are capped at 25 (Discord's
components-per-message limit; the `claude` harness reports ~39, so this is reached in
practice) and the remainder is **listed as text, not dropped**. A click is delivered
straight back to the recorded conversation via `dispatchTo` — re-routing a bare `/init`
would resolve it against the pipeline instead of the conversation's bound agent, landing
on whichever agent config prefers rather than the one whose menu offered it. The clicker
is re-checked against the allowlist, because a button in a shared channel can be pressed
by someone other than the person who opened the menu. A harness that reports no list
(`agy`) acks the binding instead — see `HARNESS_FACTS[*].command` in
[`core/harness-facts.ts`](../core/README.md).

Two things about a click are worth stating, because every way this path could fail used
to be a silent `return` — indistinguishable, from the chat, from a dead button:

- **The ack edits the MENU message**, whose ref is captured from the send, not the click
  event's `messageId`. `ButtonInteraction.messageId` is contractually the message the
  button is on, but Telegram's Satori adapter puts the `callback_query` id there — not a
  message id at all — so editing it 400s and the caller swallows it. That was the whole
  visible feedback for a click, and it never applied. The Telegram profile now corrects
  the field at the source too (`rawCallbackMessageId`), which also restores the 👀/✅
  lifecycle reactions on the resulting turn.
- **An expired menu says so.** `pendingPicks` is in-memory and one-shot, so a second click
  or a click after a daemon restart finds nothing — and used to answer nothing.

**The model menu** — a bare `/model` where the platform can post buttons *and* replace them
(`capabilities.editButtons`). The registry decides who the menu is for and hands over the
live selector; `daemon.ts` posts it, pages it and acks it. Three things it does differently
from the harness picker, each for a reason:

- **It is not one-shot.** Paging is the point, so a page click leaves the entry in place;
  only a successful pick (or a `gone`/`rebound`/`missing` outcome) retires it.
- **At most one live menu per conversation.** Opening a new one retires the old *in place*,
  saying so on the message rather than leaving live-looking buttons behind. That is what
  bounds `pendingModelMenus` — by live conversations, which `access.allowFrom` already
  bounds — with no TTL (which would expire a menu still on screen because a clock ran out)
  and no LRU (which would let one user's traffic kill another's open menu).
- **The option list is frozen at open, and the resolved VALUE is re-checked at click.** A
  pick id carries an absolute index into that snapshot; the page a button targets lives in
  its id too, so the daemon holds no page cursor that could disagree with the screen. The
  harness can rebuild its list mid-session, and without the value re-check a stale index
  would switch to a model the user never saw — the one path here that could be silently
  wrong. `ConversationRegistry.applyModelChoice` does that check, along with "conversation
  still exists", "same agent still bound", and "there is a live selector at all".

The pure half — paging, labels, ids, matching, and every string either surface says — is
[`core/model-menu.ts`](../core/README.md), so the menu and `/model <query>` cannot answer
differently.

**The settings menu** — `/setting`, on the same capability test as the model menu, and built
on the same three rules (not one-shot, at most one per conversation, frozen snapshot +
re-read value). Two levels in one message: the row list, and one setting's values. It differs
from the model menu in what a pick does and what it costs:

- **A successful write returns to the LIST**, with the ack above it and the changed row
  showing its new value. Changing two settings in a row is the normal case, so the screen
  keeps working instead of retiring. Anything that did *not* write stays on the value level.
- **The clicker is re-checked against `access.allowFrom`** — as on every menu, but here the
  click does not merely change who answers a conversation: it edits the operator's
  config.yaml. (Where the allowlist is empty nothing new is granted either — agents already
  run with full tool access, so anyone who can message the bot can edit that file directly.
  See [security invariant #1](../../AGENTS.md#security-invariants).)
- **Row identity comes from the frozen list; the value is re-read every redraw.** So a menu
  left open across a change from the other surface shows the current value, while a button
  still means the setting it was drawn for.

`ConversationRegistry` owns the writing (`applySetting`, `settingRows`, `settingOptionsFor`)
for the same reason it owns `applyModelChoice`: it holds the `Config` that has to be mutated
and the sessions whose model list validates a value. `daemon.ts` owns the buttons. The pure
half is [`core/settings.ts`](../core/README.md); the file itself is written by
`settings-store.ts` (below).

## `settings-store.ts`

Six steps, in a fixed order: parse the value (core), skip a no-op write, **validate a whole
candidate config**, resolve the on-disk path, patch the file, apply in memory.

Step three earns its keep on its own. `/setting` writes the file the daemon needs in order to
*start*, from a chat message — so a value that parses but fails `ConfigSchema.superRefine`
would leave a deployment that runs until someone restarts it and then refuses to. Validating
a candidate copy first turns that into a refusal in chat. Nothing throws: every failure
becomes a `SettingApplyResult`, because one of the two callers is a button click with nobody
to re-prompt.

Two details that are easy to get wrong:

- **The `agents[]` index is resolved against the FILE**, not the runtime array
  (`readRawConfigIfExists`). If anyone reordered `agents:` by hand since startup, patching by
  the in-memory index would set the wrong agent's model — silently, which is the worst
  outcome available here.
- **Clearing a value deletes the key**, it does not write `null`. `agents[].model` is
  `z.string().optional()`, so a `null` would fail the very next `loadConfig` — a write that
  bricks the file it was clearing. `saveConfigPatch` treats `value: undefined` as a delete
  for exactly this.
- **A pod's agent is written to `podModels`**, not `agents[]` — config.yaml does not define it
  (config/pods.ts). The row knows it is a pod's (`SettingRow.pod`, from `podAgentModels` over
  pods.json), so the location is `['podModels', '<id>@<host>']`, "already set" compares with the
  gateway's own entry rather than the merged model, and clearing applies the pod's model to the
  live definition — what the next `readConfig` would compute. Clearing the last entry removes the
  map rather than leaving `podModels: {}`.

### Any agent's model list (`model-catalog.ts`)

A model row's list used to exist only for the agent answering the conversation `/setting` was typed
in, and only once it had replied — a list is part of a live ACP session, and a conversation has at
most one. `ModelCatalog` answers for any agent: a live session of that agent in any conversation,
else what an earlier answer said (kept against the definition object, so a `/reload` that replaces
it asks again), else a session brought up under `models:<agent id>` just to read its selector and
disposed straight after, with its store entry and token. Never the conversation's own session:
warming that would record a session id there and close a new web UI topic's choice of agent
(`agentCatalogForRef`). The ask runs while the screen says so; `daemon.ts` `whenModelsArrive`
redraws the same level when it settles, if the menu is still on that row. A failure is shown and
asked again on the next opening, not on the redraw.

Only the single scalar the user chose is patched, through the yaml Document API, so comments,
key order, hand-edited siblings and `${VAR}` templates all survive byte-identical — the
validated candidate, which holds *expanded* values, never reaches disk. See
[security invariant #4](../../AGENTS.md#security-invariants).

**Inbound dedup.** On platforms where a slash *is* a normal message (Telegram), one
`/cmd` fires both a message event and a command event with the same `messageId`; they are
deduped by `platform:<address>:messageId` within 15 s. When `messageId` is empty (Slack
slash) dedup is skipped — distinct events would collide on the empty-string key, and
those platforms have no double-fire anyway.

**`lastResolvedConversationId`** is a scratch slot written by `resolveAddress` and read by
`handleReverse`, because IPC's `handle(action, address)` signature omits the conversation
id. It is safe **only** because there is no `await` between the two within one dispatch.
The constraint is documented at the field; if you add an await there, you break it.

**Graceful shutdown** runs once (signals repeat on double Ctrl-C): remove signal
handlers, stop IPC, stop every adapter, clear pending asks/picks, dispose the registry.
Exit codes follow shell convention (SIGINT 130, SIGTERM 143). Without this, resident
child processes are orphaned and the socket file lingers.

## Gateway plugins (`plugins/`)

| File | Role |
|---|---|
| `protocol.ts` | v1 wire protocol constants (`GATEWAY_PLUGIN_API_VERSION = 1`, `MAX_FRAME_BYTES = 1 MiB`, `PROTOCOL_TIMEOUTS_MS`: handshake `10 s`, defaultRequest `30 s`, shutdown `5 s`, exitGrace `2 s`), method names, error specs/codes, and zod message schemas |
| `frames.ts` | Bounded stdio NDJSON transport (`PluginFrameTransport`, `MAX_WRITE_BUFFER_BYTES = 4 MiB`, `MAX_LOG_LINE_BYTES = 16 KiB`) with strict UTF-8 decoding and separated stderr capture |
| `rpc.ts` | Bidirectional JSON-RPC 2.0 connection (`PluginRpcConnection`): request/response correlation, cancellation (`protocol.cancel`), timeouts, and error mapping (`PluginRpcError`) |
| `session.ts` | Handshake (`protocol.initialize` / `protocol.initialized`), capability negotiation, `dataDir` delivery, `onClosed` cleanup hooks, and connection-bound `PluginSession` |
| `manifest.ts` | `fleetherd-gateway-plugin.json` parser and directory validator (`validateGatewayPluginDir` / `validateGatewayPluginDirs`): checks `apiVersion`, `engines.fleetherd` SemVer ranges, strict fields, settings (`group` max 40 chars, default `基础设置`), commands, and `services` (`provides`/`uses`) |
| `trusted.ts` | Opt-in `plugins:` trust resolution (`resolveTrustedGatewayPlugins`) and `fleetherd doctor` check (`checkGatewayPlugins`): rejects directories inside `forbiddenPluginRoots` before manifest validation and reports duplicate/missing/incompatible services |
| `capabilities.ts` | Capability registry (`PluginCapabilityRegistry`, `defineCapabilityMethod`): rejects duplicate registrations, exposes only registered ∩ manifest-declared capabilities, validates params (field names only, never raw values), and routes `sideEffect: true` methods through `PluginOperationLedger` |
| `launcher.ts` | Single plugin process launcher (`launchGatewayPlugin`, `buildPluginEnv`): `shell: false`, separate POSIX process group, allowlisted env, pre-launch `X_OK`/path checks, graceful shutdown escalation (`shutdown` 5 s → `exit` + stdin close → 2 s `SIGTERM` → 2 s `SIGKILL`), redacted stderr tail (`2 KiB`), and `500 ms` exit drain |
| `restart.ts` | Pure restart policy (`DEFAULT_PLUGIN_RESTART_POLICY`: `1 s` base backoff capped at `60 s`, `5` consecutive failures to auto-disable, `5 min` `stableRunMs` to reset, `30 s` ping interval / `10 s` timeout / `3` missed pings), non-retryable error classification, reason sanitization, and disabled alert formatting |
| `storage.ts` | Per-plugin KV store (`PluginKvStore`, capability `storage.kv`: `storage.get`/`set`/`delete`/`list`) under `<configDir>/plugin-data/<id>/kv/<sha256(key)>` (`0700`/`0600`, no symlinks, `O_NOFOLLOW`, atomic `.tmp-*` + `fsync` + rename; limits: `256 B` key, `256 KiB` value, `64 MiB` total, `10,000` keys, `200` list page) plus shared safe-dir helpers and `dataDir` (`files/`) |
| `plugin-logs.ts` | Per-plugin stderr log store (`PluginLogStore`): redacts via `secrets.redact` plus plugin-specific secret patterns before truncation; `1,000` lines / `1 MiB` memory ring; `<configDir>/plugin-data/<id>/log/plugin.log` (`1 MiB` × `3` files, `10,000` lines/s & `4 MiB/s` disk flood cap); `200` lines/min daemon-log rate limit |
| `events.ts` | Event bus (`PluginEventBus`, capability `events.subscribe`: `events.subscribe`/`unsubscribe`/`snapshot`/`deliver`): `1,000`-entry per-source ring buffer, `50`-event batches within `1 MiB`, `1` in-flight batch per plugin, `30 s` delivery timeout with `3` retries, `256`-event / `1 MiB` per-plugin queue cap, and gap reporting |
| `operations.ts` | Side-effect deduplication ledger (`PluginOperationLedger`, capability `operations.query`: `operations.get`) under `<configDir>/plugin-data/<id>/operations/<sha256(operationId)>` (`128 B` ID cap, `256 KiB` stored result cap, `7 d` settled / `30 d` `unknown` TTL, `10,000` records/plugin) |
| `settings.ts` | Runtime settings store (`PluginSettingsStore`) in `<configDir>/plugin-settings.json` (`0600`, `StateFile` atomic writes): revision-checked saves, per-type validation, `{ "$env": "VAR" }` secret references (never plaintext), queued `settings.changed` hot-push, rollback on `-32602`, and `.env` secret sync on `/reload` |
| `services.ts` | Inter-plugin service catalog (`PluginServiceCatalog`, capability `services.discover`: `services.list`, event source `gateway.services`): first-declared-wins conflict tracking per `config.yaml` order, SemVer compatibility checks, and `services.uses`-scoped visibility |
| `service-calls.ts` | Inter-plugin action router (`PluginServiceCaller`, capability `services.call`: `services.call` → `services.invoke`): gateway-minted caller context and one-time `callToken`, loop/depth guards (`SERVICE_CALL_MAX_DEPTH = 4`), concurrency/queue limits (`8` concurrent / `64` queued per provider, `32` in-flight per caller), `30 s` default/max deadline, `effect: true` ledger integration, and provider error-code rewriting |
| `service-events.ts` | Inter-plugin service event bridge (`PluginServiceEvents`, capability `services.provide`: `services.publish`/`revoke`, provider callbacks `services.authorize`/`snapshot`): per-`(service, object)` `1,000`-ID dedup & ring buffers under `service:<serviceId>`, uniform `-32008` denial, `provider_restarted` re-auth catch-up, and immediate revocation |
| `views.ts`, `view-css.ts`, `view-streams.ts` | Plugin views (`ui.views`): instances bound to a login session, `views.call` forwarding, `ui.emit` routing, and the view code itself — fetched once per plugin generation via `views.asset` and served by content-hashed address (`<plugin>/<hash>/index.{js,css}` plus chunks fetched by name), stylesheet rules for the whole page confined to the plugin's views; byte streams for previews and downloads |
| `panel.ts` | Web UI management adapter (`buildGatewayPluginsPanel`): implements the 4-method `GatewayPluginsPanel` (`list`, `detail`, `updateSettings`, `logs`, default log limit `200`), redacts/strips full paths (`sanitizePanelText`), hides secret plaintext, and computes `needsAttention` |
| `supervisor.ts` | Daemon lifecycle supervisor (`GatewayPluginSupervisor`, `mergePluginCheckPlatforms`): async startup in `Daemon.run()`, full re-validation and fingerprint diffing on `/reload` (`configure`), serial per-plugin queues, ping hang detection, backoff restarts, and parallel shutdown in `Daemon.stop()` (not handed over across daemon restarts) |

**Identity comes only from the connection.** Every capability handler (`storage.ts`, `operations.ts`, `events.ts`, `services.ts`, `service-calls.ts`, `service-events.ts`) attributes requests strictly to the session's verified `context.pluginId` and ignores any `pluginId` supplied in `params`. On inter-plugin calls and event authorizations, the gateway mints `context` (`caller`, `chain`, `deadlineMs`, `operationId`, and a per-call, per-connection `callToken`) itself, rejects forged/stale/cross-connection `parent` tokens with `-32602`, and rewrites provider-returned transport error codes (`-32700`, `-32600`, `-32001`, `-32004`, `-32005`) to `-32603` so a provider cannot spoof gateway transport failures.

**Record before executing (`operations.ts`).** Any capability method marked `sideEffect: true` (or `services.call` with `effect: true`) requires a 1–128 byte `operationId` and writes + `fsync`s a `running` record to `<configDir>/plugin-data/<id>/operations/` before invoking the handler; if the write fails, the handler never runs and `-32603` is returned. Concurrent calls with the same ID coalesce, settled IDs replay without re-running, mismatched method/canonical-params hash returns `-32602` (`operation_conflict`), results over `256 KiB` are returned live with `resultOmitted: true` on disk, and orphaned `running` records after a crash or disconnect become `unknown` and return `-32003` (`OUTCOME_UNKNOWN`) rather than risking double execution. Records expire after 7 days (settled) or 30 days (`unknown`) and cap at `10,000` per plugin, rejecting new operations (`operation_ledger_full`) if the ledger is full of `running`/`unknown` entries.

**Gap detection and snapshot catch-up (`events.ts`, `service-events.ts`).** `events.deliver` sends at most `50` events per batch within `MAX_FRAME_BYTES` (`1 MiB`) and keeps at most `1` batch in flight per plugin, retrying up to `3` times on error or `30 s` timeout with the same event `id` before recording a `delivery_failed` gap and moving on. Per-plugin queues cap at `256` events / `1 MiB` (`queue_overflow`), single events exceeding one frame drop individually (`oversized_event`), and expired, cross-generation, or malformed `after` cursors emit `cursor_expired`, `generation_mismatch`, or `invalid_cursor` gaps instead of failing silently. `events.snapshot` captures the current cursor before calling the snapshot provider so concurrent publishes never fall into a crack between snapshot and `after` catch-up; inter-plugin `service:<id>` subscriptions keep isolated `1,000`-entry buffers per `(service, object)`, re-run `services.authorize` after a provider restart (`provider_restarted` gap or `ended: { reason: 'revoked' }`), and terminate immediately on `services.revoke`.

**Restart, hang detection, and auto-disable (`restart.ts`, `supervisor.ts`).** Any exit not initiated by the gateway (including exit code `0`) and any hang-triggered stop count as a failure and schedule an exponential backoff restart (`1 s` base, `60 s` cap). Five consecutive failures — or any single non-retryable error (`ENOENT`, `EACCES`, `-32007`, `-32006`, `-32005`, or a pre-restart validation failure) — auto-disable the plugin in memory with a `console.error` alert without editing `config.yaml`; failure counts reset only after `5 min` of stable uptime (`stableRunMs`), not on handshake alone. Ready plugins are probed serially with `protocol.ping` every `30 s` (`10 s` timeout; `3` consecutive misses trigger stop so a machine sleep/wake cannot trip all three at once). Every backoff restart re-runs `resolveTrustedGatewayPlugins` from disk, `/reload` clears counters and restarts auto-disabled plugins, and a plugin that calls `setsid` to escape its process group still settles `exited` after the `500 ms` stderr drain so it cannot wedge shutdown.

**Re-check queued calls before dispatch (`service-calls.ts`).** `PluginServiceCaller` validates caller/provider enabled state, manifest `services.uses`, action declaration, and SemVer range both before admitting a call to the queue (`PROVIDER_MAX_CONCURRENT = 8`, `PROVIDER_MAX_QUEUE = 64`, `CALLER_MAX_IN_FLIGHT = 32`) and a second time immediately before dispatching `services.invoke`, because a `/reload` or provider restart may revoke a declaration while the call waits. Calls already dispatched to a provider are not recalled by a reload; `effect: true` calls continue waiting for the provider to settle in the ledger even if the caller disconnects.

**Environment allowlist, never inherit-and-strip (`launcher.ts`).** `buildPluginEnv` starts from an empty object and copies only `PLUGIN_ENV_ALLOWLIST_POSIX` / `PLUGIN_ENV_ALLOWLIST_WINDOWS` plus `LC_*`, then deletes `secretEnvNames()`. Never refactor it to clone `process.env` and strip a denylist: any new gateway credential, proxy variable, `NODE_OPTIONS`, or session token added to the daemon environment must stay excluded from plugin children by default.

## Security-critical files

**`attachment-io.ts`** does the real IO behind `core/attachment-ingest.ts`, and its
guards are the reason for the split. Inbound attachment URLs are user-controlled, so
`assertSafeAttachmentUrl` validates the scheme and rejects internal, loopback, and
cloud-metadata targets — and because a `3xx` `Location` can bounce a public CDN URL to an
internal address that the initial check passed, redirects are followed **manually** with
every hop re-validated (`redirect: 'manual'`, capped at `MAX_ATTACHMENT_REDIRECTS`).
Downloads early-exit on a `content-length` over the cap. Saved filenames are sanitized
against traversal and prefixed with a short hash to avoid overwrite. Coverage thresholds
are set on this file's pure guards specifically (`vitest.config.ts`).

One URL class never reaches those guards: a platform that declares `fetchAttachment` gets first
refusal on each URL, and Lark's `internal:lark/…` resource addresses are fetched through the
bot's own authenticated client instead (nothing else *can* fetch them — the guard rejects the
scheme, which is why a Feishu image used to arrive as "failed to download"). That is not a hole
in the SSRF model: those requests go to the vendor endpoint the operator configured, with the
bot's token, and the only user-controlled part is a path segment the profile validates against
Feishu's id alphabet. The size cap still applies and is enforced after the fetch, since that
route reports no `content-length` to pre-check.

**`conversation-token-registry.ts`** compares tokens with `timingSafeEqual` against each
registered token rather than a `Map.get`, so a timing side-channel cannot reveal how many
leading characters of a guess are correct. Defense in depth — tokens are 122-bit UUIDs
and the socket is `0600` — but cheap, since the live set is small.

**`reverse-cli-shim.ts`** guarantees the skill's promise that `fleetherd` is on PATH.
Whether it actually is depends on how the daemon was launched: a global npm install puts
it there, `node dist/cli.js start` or a `tsx` dev run does not, and a service manager may
strip PATH entirely. So the daemon writes a two-line shim re-executing *exactly* the
runtime it is itself running as (`execPath` + `execArgv` + `argv[1]`) and prepends the
shim dir to each child's PATH. This also pins the agent to *this* daemon's version when a
different global one exists. POSIX only; on win32 it returns `null` and the agent falls
back to whatever PATH offers. The shim's path is shared with whatever daemon runs on the machine, so
it is written only when `argv[1]` really is this CLI (`isCliEntry`): before that guard a test run
repointed a live daemon's shim at vitest's worker entry, and every reverse command of its agents
failed. If you touch that file, keep the guard and keep `reverse-cli-shim.test.ts` green.

## Tests

Ninety-one test files. `agent-acp.test.ts` covers protocol translation; `agent-acp-agy.test.ts`
drives the ACP runtime against a fake `agy acp` built from the 1.5.1 probes, and `agy-acp.test.ts`
its pure parts; `routing.test.ts`, `command-routing.test.ts`, `session-control.test.ts`,
`session-reclaim.test.ts`,
`conversation-store.test.ts`, `conversation-token-registry.test.ts`,
`multi-platform.test.ts`, `slash-register.test.ts`, `ask-button.test.ts`,
`picker-click.test.ts`, `model-menu-click.test.ts`, `settings-command.test.ts`,
`local-commands.test.ts`, `agy-cli-command.test.ts`, `agy-meters.test.ts`,
`permission.test.ts`, `attachment-io.test.ts`, `voice.test.ts` and `voice-routing.test.ts` cover
the rest.

`agy-cli-command.test.ts` is worth knowing about before you touch the agy harness: it is written
as negative assertions — each case asserts that a name agy's CLI owns did NOT become a prompt,
because the failure it guards is a turn spent asking the model a question the CLI owns, rather
than a wrong answer.

`settings-command.test.ts` is the only suite here that asserts against a real file on disk
(`FLEETHERD_CONFIG_FILE` pointed at a tmp dir), and deliberately so: its most valuable
assertions are that a refusal leaves the file byte-identical, that clearing deletes a key
rather than writing a `null`, that a `${VAR}` template is never expanded on the way through,
and that `loadConfig()` still succeeds afterwards. Each of those, if it broke, would produce
a deployment that runs fine until someone restarts it.

`session-reclaim.test.ts` is written almost entirely as negative assertions, for the same
reason the click suites are: every gate that fails open produces an agent that silently
forgot a task, and none of them announce themselves.

Two suites are load-bearing for the design rather than for a function:
`command-routing.test.ts`'s *sticky agent binding* block reproduces the reported bug
(`/oc hi` then a plain follow-up must stay with opencode, in one conversation), and
`conversation-store.test.ts` pins the "agent owns its context" invariant — bind, switch
away, switch back, and the first agent's own session id is still there. A third,
`model-menu-click.test.ts`, exists for the same reason `picker-click.test.ts` does: on a
button, a silent `return` is indistinguishable from a dead button, so every way a click can
fail has a test asserting it produces words.

`daemon.ts` (with `daemon-menus.ts` and `daemon-reverse.ts`) and `turn-runner.ts` have no direct
test file — their pure helpers are exported (and re-exported from `daemon.ts`) and tested from the
files above (`parseAskButtonId`, `parsePickButtonId`, `agentCommandToSpec`,
`buildRegisteredSpecs`). When adding logic to either, extract the decision as a pure exported
function and test it there; that is the established pattern.
