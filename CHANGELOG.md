# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

## [4.25.1] - 2027-01-02

### Fixed

- **A gateway restart no longer sends a notification again for every unread topic.** Topics that were already waiting for you before the restart stay quiet; one that finishes, fails or asks something afterwards notifies as usual. With many unread topics the burst also made the browsers' push services refuse the notifications that followed.

## [4.25.0] - 2027-01-02

### Added

- **A finished iteration tells you.** The browser gets a push notification, and the Notifications panel an unread entry, naming the iteration and how many of its tasks were done; either one opens the iteration. It is sent once, also when the gateway restarts in between, and for iterations without a main agent too. Plugins can do the same with the new `ui.notifications` capability (`ui.notify`).

### Fixed

- **A finished iteration without a main agent stays under "Done to review" until you have seen it.** It used to disappear from the topic list the moment it ended. Opening it or "Mark all read" moves it to the Iterations page.

## [4.24.0] - 2027-01-02

### Added

- **The Super Agent notices topics that keep running again or answering with nothing.** It reports each one once, with a Stop button, and stops a running turn only when you say so.
- **Plugin settings can offer pickers for an agent, several agents or a model**, name their choices in your language, say what an empty value means, and fold into groups. The Super Agent's settings use them: in Chinese where the page is, in six groups with only the common one open. Plugins declare this with `agent`, `agents` and `model` settings, `agentSetting`, `emptyLabel`, `enumLabels` and `contributes.settingGroups`, and describe themselves with `description`.

### Changed

- **Changes opens on what this topic changed.** Each turn that changed something is listed, newest first, with your message, its totals and a button that jumps to it, and its files by directory. Edits and commits in other repositories and worktrees count, and so do those of sub-agents, each under a link to its topic. Repository, beside it, is the view there was before.
- **On a phone, the project's tools open from a button in the topic's header.** They used to float over the conversation and cover the controls of a new topic.
- **"Gateway plugins" is now "Plugins", and the page is shorter.** Plugins that need attention come first, each row says what its plugin does, and settings are at the top of the detail page; what only a developer needs is folded at the bottom, and the save bar is there only when something has changed.
- **Pictures in a conversation are kept by the browser** instead of being downloaded again on every reload and every time one is opened.
- **An iteration asks for you only when something is yours to do.** A stuck task or a blocked final merge that its main agent is handling says so and is left out of "Needs you"; the main agent is woken once for it.
- **An iteration's main topic is named after the iteration**, without "· main chat". Existing ones are renamed, unless you gave them a name yourself.

### Fixed

- **A topic that waits for your decision or has failed keeps its amber or red dot** while topics under it are still running. It used to turn blue.
- **A deleted topic no longer runs its unfinished turn again at every gateway restart**, and a topic that comes back three times without getting anywhere is not started again.
- **A gateway or host helper started from inside an agent's terminal no longer makes bash crash.** Its `BASH_ENV` file ended up including itself. This changes the helper, so every agent on a host stops once with this update.

## [4.23.2] - 2027-01-02

### Fixed

- **The page stays responsive while agents work in the background.** Every change to any topic had the whole topic list worked out again several times over, even with the list closed, which made switching topics and scrolling stutter on a phone.
- **The gateway no longer stops for a moment every few seconds.** With thousands of conversations on record, working out which topics can be reconnected went through all of them for each topic, and replies, messages and page requests waited meanwhile.

## [4.23.1] - 2027-01-02

### Fixed

- **An iteration waits for a gateway restart instead of failing its tasks.** A task, a review or the main agent's wake-up that was being sent out during a restart was recorded as failed and waited for someone to retry it. It now goes out once the gateway is back, without counting as a failure. Plugins are told of a restart with a retryable error, `gateway_restarting`, in place of `INVALID_PARAMS`.
- **The Super Agent's patrol gets through all topics however many there are.** With thousands of them it ran into a time limit and was started over.
- **The Super Agent no longer reports an iteration task as failed while it is queued to run again.** It took how the last run ended for where the task stands.

## [4.23.0] - 2027-01-02

### Added

- **`topics.deliver` takes `display`**: what the topic's page shows in place of `text`, for a message whose answer says it in full. An older gateway refuses the field, so a plugin that uses it should ask for `>=4.23.0`.

### Changed

- **Each time the Super Agent is on duty it gets a topic of its own.** They used to share one, which read as a single conversation although every batch starts afresh. The title says when it was and the line below how it ended; one with nothing to tell you is archived at once, and the topic shared so far is archived with its history.
- **The Super Agent tells you what its duty found in plain words, and knows what you are answering.** Notices used to be pasted into its topic as the duty agent wrote them, internal fields and all, and its main agent never saw them. Now that agent puts them into words, under a line that links to the duty topic they came from. If it fails, is paused or has not answered within five minutes, you get the notice as it stands; an urgent one is still sent at once.
- **The Super Agent's duty retries an iteration task that was stopped by something outside it**, such as a gateway restart or a lost connection, instead of asking you to. It still tells you when the work itself failed, or when the same thing stopped the task again. Cancelling, accepting, pausing and settings are still yours unless you raise its intervention depth to `manage`.
- **The Super Agent's rows in the topic list say only what changes.** The agent, the machine and the folder, the same on every row, are gone.

### Fixed

- **The Super Agent's duty no longer takes up one of the places for background work.** After a restart it was counted as work that never ends, and the main topic said "1 running".
- **The first duty batch after a restart starts afresh too.** It went on in the conversation of the batch before it.

## [4.22.1] - 2027-01-02

### Changed

- **Subagents take one line in the conversation, and a plain list above the message box says what each is doing.** Three started together read "Started 3 subagents" instead of three cards. The list names each one with its current step and its time; tap a row for its tool count, tokens and calls. Background commands are in the same list, with their stop button.

## [4.22.0] - 2027-01-02

### Added

- **The Super Agent tells you what happened while you were away.** When you come back it sends one report to its own topic: what was done, what went wrong, and what still waits for your decision, each line linked to the topic it came from. Nothing is sent when nothing happened, it comes once however many devices you return on, and it works with the offline proxy off.
- **The Super Agent's patrol also looks at running iterations.** When it goes through the ordinary topics it checks whether an iteration is stuck or has failed. An unchanged problem is reported once; a changed one is reported at once.
- **Pictures can be zoomed and moved.** Pinch or scroll around a point, drag when zoomed in, double-tap or double-click between fit and 2.5x, or use `+`, `-` and `0`, without moving the page underneath. A picture opened in the file window uses the same viewer.
- **Folded tool steps show that they are running and how long they took.** A spinner and a running time while they work, then the total and the time they finished, still there after a reload.

### Changed

- **Slash commands open as a list above the message box.** It shows every match with its description instead of eight buttons, puts names that start with what you typed first, and works with the arrow keys.
- **The time of your own messages sits under the bubble instead of inside it.** The bubble holds only what you wrote, so a short message is no longer stretched to fit its time and reactions.
- **The Super Agent goes by that name everywhere**, and its topic no longer has the agent's name in front. The title follows the setting at once, unless you renamed the topic yourself. Its default instructions are rewritten: it hands work out, follows it up and reports.
- **The Super Agent's duty conversation is called 值班 and sits under its main topic.** One left at the top level by an earlier version is moved there, unless you put it there yourself.
- **Finished background work of the Super Agent is archived on time.** That used to happen only when the plugin started. It is done by the gateway's clock, without calling a model, and an archived conversation can still be opened again.

### Fixed

- **The Super Agent finds its main topic again after a restart.** Once its agent or title had been changed, a restart could leave it without one, and its notices went nowhere.
- **A notice that could not be delivered is no longer recorded as sent.** It is kept, across restarts too, and sent once when the main topic is back.
- **The Super Agent's patrol works with a thousand topics.** The list of topics did not fit in one answer, so the patrol failed every time. `topics.list` now takes `limit` and `cursor`, and an answer that is too large comes back as a `frame_too_large` error instead of no answer.
- **`/clear` and `/new` no longer ask for a directory in a topic that a plugin manages.**
- **The sidebars open much faster on a phone.** Opening and closing one no longer lays out the whole list again.
- **Switching views on a phone no longer brings up the keyboard.**

## [4.21.0] - 2027-01-02

### Added

- **Plugin cards can follow the language of the Web UI.** A card's `title`, `statusText` and button `label` accept `{ "default": "...", "<locale>": "..." }` alongside a plain string, and cards already on the page change with the language switch. Other platforms show the default text. An older gateway refuses such a card, so a plugin that uses it should ask for `>=4.21.0`.

## [4.20.0] - 2027-01-02

### Added

- **Plugin cards can now show the browser icon.** `icon: "browser"` on `cards.post` and `cards.update` draws the same icon as the Browser entry in the activity bar, so a card that opens a browser is recognisable at a glance. An older gateway refuses a card with this icon, so a plugin that uses it should ask for `>=4.20.0`.

## [4.19.1] - 2027-01-01

### Fixed

- **The Super Agent's own topic answers.** What you write there reaches the main agent, attachments included, and what arrives while the plugin is offline is delivered once when it is back. `/stop`, `/new` and the other gateway commands act there as in any topic, and `access.allowFrom` is checked before a plugin is given the message; both hold for every topic a plugin manages.
- **The Super Agent's behavioral instructions reach its agents.** The main, duty and background work conversations get the instructions in force with the first message of each session, and again when they change or another agent takes over. Without instructions of your own they get a short default, which `fleetherd plugins instructions super-agent` shows and changes.
- **Ordinary work handed over by the Super Agent is reported when it is done.** It finished, but was never matched to the task being followed, so nobody was told.
- **The Super Agent's patrol starts from now.** Turning it on, or upgrading, no longer queues the history of every existing topic.
- **Super Agent settings changed while the plugin is starting are kept.** The defaults it started with could overwrite them.
- **An urgent notice from the duty agent is no longer quietly downgraded.** Its messages now show the exact fields to use; a level under the wrong name was ignored and counted as an ordinary one.
- **Long Chinese text and emoji in Super Agent summaries are no longer cut in the middle of a character.**

## [4.19.0] - 2027-01-01

### Changed

- **Every search box in the web UI is now the same one.** A soft box without a border, with the magnifier, a button that clears it, and the filter and sort buttons inside it instead of beside it, so there is more room to type; on a phone it no longer touches the line above it. This covers topics, files, skills, history, settings, scheduled tasks and their conversations, the command palette, the shortcut list, the model list, the folder picker and an iteration's tasks.
- **Clearing the search in Settings no longer also turns off "modified only"**, which has a button of its own.

## [4.18.0] - 2027-01-01

### Added

- **The newest reply keeps its copy and quote buttons in view, beside its time.** Every other message still has them in the bar that hovering or tapping it brings up.
- **The project's tools gain Side chat, and the Browser of the BrowserMux plugin when it is installed.** Side chat makes what is in the message box a `/btw` question, answered beside the conversation.

### Changed

- **A run of tool calls folds to one line once the agent has moved on.** It says what was done, how much of it failed, and when; the step being taken stays in view while the run goes on. Click the line for every call.
- **A command shows what it is for before it shows itself**, where the agent said so (Claude Code and Antigravity do); opening the row shows the command.
- **Your own messages are grey bubbles on the right on a wide screen too**, as they were on a phone.

### Fixed

- **On a phone the quota no longer runs off the screen.** The readings are said short — no provider's name while it is the only one, only the larger unit of a countdown — and a tap shows them whole.
- **A search row shows what was searched for, not only the folder.**
- **The empty strip under every reply on a phone is gone.**

## [4.17.1] - 2027-01-01

### Fixed

- **On a phone the model and effort sheets no longer hang off the left edge, and the line under the message box is two lines again.** The first has the agent, its permissions, the directory and the power button; the second has context, cache, quota and cost, which one line had no room for.
- **On a phone the page no longer scrolls sideways while the project's tools are hidden.** They slid past the screen's edge, which left a scroll bar at the bottom and let the whole page be dragged aside.

## [4.17.0] - 2027-01-01

### Changed

- **`iterations view` lists only the tasks that are not finished.** What is left out is counted in `omitted`, and `--all` (`all: true` for the plugin's `manage.view` and `view`) brings the whole list. Asking for one task, and the Web UI, work as before.
- **`task-read` takes `--lines` instead of `--tail` for the last lines of each message**, and so does `tasks` `read` of the external MCP (`lines`). `sessions read --tail` means the newest messages, and the two were easily mixed up. The old name is refused with a pointer to `--lines` and `--limit`.
- **`fetch-messages --fields` also takes `id`, `author`, `time` and `text`**, as does the external MCP tool `messages`. Its description named these while only `messageId`, `userId`, `timestamp` and `content` were accepted; the output keeps the full names.
- **The `schedule` tool takes about 40% less of an agent's context.** Its descriptions are shorter; what it does and its parameters are the same.

### Removed

- **What was left of the old built-in iterations is gone: the code behind them and the `iterate:` block of the configuration.** A configuration that still has the block starts with a notice, and the files under `<configDir>/iterate/` are left alone. Use the iteration plugin.

### Fixed

- **A command that belongs to the gateway's own machine says so when an agent runs it.** `status`, `logs`, `update`, `restart` and `usage` used to be answered with a guess such as `task-status`.

## [4.16.0] - 2027-01-01

### Added

- **The tools of the project you are in are beside the chat.** Project files, Changes (with how many files are uncommitted) and the terminal are one press away, instead of behind the right side bar or a corner button. Project files always shows the current topic's directory and changes with the topic; Files on the left still goes anywhere. On a phone they are icons at the top right that slide away while you read on. The terminal's button is there now, and no longer on the tab strip or the phone's title bar.

### Changed

- **The model and its thinking effort are in the message box.** The agent, its permissions, the directory and the usage readings are one line under it, with the button that ends the agent at the end, on a phone too.
- **The page is drawn in quieter greys, with rounder corners.** Colour is left to what needs a look (running, waiting for you, failed, done) and to links.

## [4.15.0] - 2027-01-01

### Added

- **Super Agent can run several background tasks side by side, and you can step into any of them.** Each has a topic of its own: speak in it, pause it, take it over and hand it back, or stop it; "pause all" and "resume all" keep what each was doing. A finished one frees its agent at once and is archived, a click reopens it. After a restart, a message whose delivery is uncertain is looked up, never blindly sent again. Agents marked `private: true` are never used.
- **Super Agent can keep watch on its own.** It looks over the topics it follows without calling a model when nothing changed, sorts alerts by urgency, sends the urgent ones as a notification, reports an exhausted quota instead of working around it, and schedules rechecks and briefings.
- **How far Super Agent may step into other plugins' work is a setting: `off`, `observe`, `assist` (default) or `manage`.** It can be set for everything or for one target, and lowering it drops what was queued beyond it. A source that is offline is reported with the time it was last seen.
- **While you are away, Super Agent can answer permission requests for you, if you turn that on.** Off by default, and only for the agents and sessions you allow. Each answer is used once, it can never approve its own, coming back takes the right away at once, and you get one report of what was decided. Without it, an agent can only pass on an approval you gave in that same turn.
- **Reconnect is always there for web agents, as a button in the topic's toolbar and as `/reconnect`.** It used to hang on the latest failure notice and was gone after a refused message, `/stop`, a finished turn or a gateway restart. It never sends your message again or repeats a reply you have seen. Agents can follow a sub-agent they lost with `fh task-reconnect <topic>`.
- **The Web UI can keep a record of how you use it, and `fleetherd usage` shows what is used, slow, failing or awkward.** Off by default; turn it on with `usage: { enabled: true }` on the web UI platform. Only names and times are kept, on the gateway's own disk for 90 days: never messages, searches or file names.

### Changed

- **An iteration's row in the topic list says how far it is and what it is doing.** It reads `55/58 · 3 in progress: …`: done out of all, then what waits for you (in yellow), what is stuck and why, the task under way, or when it goes on. The agent, machine and directory moved to the tooltip. Plugins can set a longer status (160 characters) and mark it `tone: "warn"`.
- **The gateway no longer keeps every topic's messages in memory.** A topic is read from disk when it is opened and let go after ten idle minutes, so the gateway starts faster and needs less memory. A record that cannot be read is kept as it is, and the topic says so.

### Removed

- **The old built-in iterations are gone; use the iteration plugin.** Removed are their pages, `fleetherd iterate`, `schedule --iterate`, `/setting iterate.*` and the external MCP tool `iterate`. Configurations and schedules that still mention them load: `iterate` in `mcp.callers[].tools` is ignored with a notice.

### Fixed

- **An iteration waits for background commands to finish.** A command a task left running with `schedule background` or `--wake` was not counted, so the task could be sent to review too early or be reported as ending without a result.
- **Uploading a file over 8 MB to a remote host can replace an existing one, and leaves nothing behind when it is cut off.** Programs that ignore a request to stop are now also ended with the command that started them.
- **`fleetherd update` and `fleetherd restart` no longer report a failure after a switch that worked.** The wrapper on the gateway host has to be installed again for this.

## [4.14.0] - 2027-01-01

### Changed

- **Iterations have a section of their own in the topic list again, with only those that are not stopped.** 4.13.0 had put them among Running and Idle. Stopped ones stay on the Iterations page.
- **The iteration plugin's list is grouped by state: In progress, Paused, Completed and Ended, each with its number.** Finished ones used to stand between those at work.

## [4.13.1] - 2027-01-01

### Fixed

- **Clearing an iteration's chat no longer renames it.** `/new`, `/clear` and the automatic clearing after an idle period dropped the name its plugin gave it, and the next message named it like a new conversation. Ordinary topics are still named afresh.

## [4.13.0] - 2027-01-01

### Added

- **Super Agent can now delegate ordinary tasks and follow them through to completion.** Delegated topics use the same default agent and working directory as manual topics, share a single focus-follow toggle between chat and the Web UI topic menu, read updates incrementally without tool logs unless deep verification is requested, report completion once before unwatching, and remain usable after disabling the plugin.

### Changed

- **The topic list keeps to what is in use: a stopped starred topic is on the Starred page only, and a stopped iteration on the Iterations page only.** Both come back to the list when they run again or need you, and the separate Iterations section is gone: an iteration at work stands under Running or Idle like any topic. Searching or filtering the list still finds them, and the one you have open stays.

## [4.12.0] - 2027-01-01

### Added

- **Bundled Super Agent (`super-agent`) gateway plugin foundation (S01), disabled by default with zero processes spawned until enabled and zero new global MCP tools for ordinary sessions.** Configurable `main` / `duty` / `work` agent roles (with `duty` and `work` inheriting `main` by default), §7 runtime defaults (`offline_threshold_minutes`, `patrol_interval_minutes`, `archive_delay_hours`, `max_concurrent_work`, `max_auto_retries`, `nudge_interval_minutes`), single pinned primary topic (`key: "main"`, `pinned: true`), and a pure-Go (`CGO_ENABLED=0`) SQLite store (`work_records`, `cursors`, `receipts`) persisting across restarts while keeping original conversation history in the gateway's `history.db`.
- **Generic gateway plugin management from ordinary chat (`fh plugins list|enable|disable|settings|set|instructions`) without requiring Web UI.** Enabling, disabling, and recovering plugins works directly from chat while sharing the exact same `PluginSettingsStore` validation and persistence as Web UI (`GatewayPluginsPanel`).
- **Gateway `instructions.manage` capability (`PluginInstructionsStore`, Go SDK, TypeScript SDK, and `protocol/gateway-plugins/v1/payloads/instructions-manage.json`).** Reuses gateway instruction validation (`32 KiB`, NUL rejection, CRLF normalization) and adds proposal creation with unified diffs, TTL expiry, same-base optimistic concurrency conflict checks, non-duty/work + non-same-turn explicit user confirmation, active-version-only loading across restarts, and rollback.
- **The iteration plugin wakes the main agent whenever a task is stuck, not only at the rework limit.** A failed run, a review that ended without a verdict, a merge conflict, a failed check or missing inputs used to leave the task, and everything waiting on it, standing until someone looked. Each stop wakes the main agent once, with the reason, the work and review sessions and the commands that apply. Waits that end by themselves and tasks set for you to take in do not wake it. `wakeOnStuck` still turns it off.
- **An iteration's main chat can start with a fresh context after an idle period (`idleResetMinutes`).** Off by default; the chat's history stays.
- **The topic list shows an iteration's progress.** Its row carries the tasks left and done, with details on hover. Plugins set it with the new `topics.set-status`.
- **`iterations` is a command of its own.** It covers every `manage.*` action of the iteration plugin, with `--help` and typed arguments. Any plugin can declare such commands in `contributes.cli`; they follow the permissions of `plugin-call`.
- **`fh` is a short name for `fleetherd`**, on the gateway and on every host.
- **`fleetherd update` goes back to the previous image when the new one does not start.** It restores the old container, prints the end of the failed one's log and exits non-zero. The script on the gateway host has to be installed again for this (docs/docker.md).
- **Names and labels of gateway plugins follow the Web UI's language.** Manifests and `ui.set-entries` take `{ "default": "...", "<locale>": "..." }` beside a plain string.

### Changed

- **The gateway's own MCP server is called `fh` instead of `chat`.** Tools are now `mcp__fh__…` with the same names and parameters. Change permission rules in your harness that name `mcp__chat__…`.
- **A reviewer in an iteration is told what the executor replied and, from the second version on, why earlier versions were sent back and whether there are new commits.** Each review is a new session, so a version handed in again unchanged could pass.
- **Agents can decide on an iteration task that left a reply and no commit, as you can.** The session that did the task cannot decide on its own.
- **An iteration's agents see fewer tools: six for the main agent, two for a reviewer, none for an executor.** Everything else is in `iterations`.
- **The plan page of an iteration shows its completion criteria and constraints.**
- **What the main agent reports in the background is also posted in the iteration's main chat**, word for word, so you need not look for its session.
- **Two sessions can send each other 20 messages in a row before a person has to write, instead of 3.**
- **Scheduled tasks that run in their own conversation no longer expire after 24 hours.** They run until paused, deleted or finished.

### Removed

- **The automatic review of past conversations is gone**, with its `review:` settings and page. A configuration that still has the block starts and logs that it is ignored. Data already written is left alone.
- **`fleetherd api-agent` is gone.** A configuration that still names it starts with a warning, and that agent says so when used. `harness: custom` with a command of your own is unchanged.
- **The automatic review loop of sub-agents is gone** (`task-new --review-by`, `--review`, `--rounds`, `task-verdict`). Send the work to a reviewing sub-agent yourself, or use an iteration.
- **The iteration plugin loses what was unused or unfinished:** its own memory and requirements pages, taking over and handing back single sessions, the Skip button, the list of usage records, the prepare and post commands, and the two services for other plugins. Pause and resume are unchanged, and old records still show.

### Fixed

- **Enter and Space on a button in a list row press that button.** On the ⋯ of a scheduled task and the copy button of a skill they opened the task's or the skill's page instead, so by keyboard the menu could not be opened nor the name copied.
- **A host whose helper was only half installed repairs itself.** An upload cut off by a restart left a broken file in place, and the host could not connect until someone deleted it.
- **A command an agent on a host was running through `fleetherd` is not run a second time when the gateway restarts.** One still open at that moment ends with an error saying its outcome is unknown.
- **A sub-agent's confirmation card still works after the gateway restarts.** The agent that asked is also told when the card is cancelled or expires.
- **A sub-agent's result arrives when its last work ran in the background.** The turn that woke it up was not reported to the conversation that had sent the job.
- **Links to conversations on a plugin's page open them.** The main chat, a task's title and its review chat led to a topic that does not exist.
- **The card of changed files shows an iteration agent's own changes**, not what is uncommitted in the repository's root.
- **State files that cannot be read are kept as `.damaged-*` copies** instead of being overwritten by the next write; the last five of each are kept.
- **Web UI topics no longer wait on the sending limit meant for chat platforms** when several short turns follow each other.
- **The main chat of a built-in iteration is highlighted again when it has an unread reply.**
- **A finished iteration task no longer shows an earlier failure.** A session that dropped after its verdict marked the task as failed and put it among what waits for you. Old marks are cleared at the next start.
- **An agent reached by `connect` comes back sooner after a short restart.** A connection that opens but does not answer is dropped after 5 seconds and dialled again; before, the turn waited 30 seconds and failed.

## [4.11.0] - 2026-12-31

### Added

- **A plugin card's button can open one of the plugin's views (`openView: { view, params?, key? }` on a card action).** The Web UI opens it beside the topic without a round trip to the plugin, and such a button does not mark the topic as waiting for you. On other platforms the card says to open the topic in the web UI. Both SDKs have the field.

### Changed

- **A gateway plugin can post cards into an ordinary topic once an agent there has called it.** Until now cards went only to topics the plugin manages; the rule is now the one `ui.set-entries` already had.

## [4.10.0] - 2026-12-31

### Added

- **Iteration plugin supports an optional per-candidate follow-up prefix (`followUpPrefix`) for `workers` and `reviewers`.** Editable on the Create and Settings pages and via `manage.create` / `manage.settings` / `create_iteration` / `settings` (default empty; not available for the main agent), it is prepended verbatim at index 0 whenever the plugin sends a follow-up message to an existing session (rework, merge conflict, pre-merge check failure, resume after immediate pause, same-session retry, subsequent landing run on the same session, and long-message file pointers), while new sessions never include it and empty prefixes leave messages byte-for-byte unchanged. Candidate switches and per-task pinned executors use the matching candidate's prefix, and existing iteration databases upgrade cleanly.
- **Iteration plugin supports per-iteration running limits (`limits`: daily allowed time window with cross-midnight support, deadline, max tasks, daily token budget, quota reserve protection, and DST-safe IANA timezone).** All limits are optional, unlimited by default, combinable, and editable from both the Settings tab's grouped single-item sheets and `manage.create`/`manage.settings` (`tool.create`/`tool.settings` via `limitsJson`), taking effect from the next dispatch without interrupting in-flight work. Hitting any limit stops dispatching new work and main-agent wakes while letting in-flight tasks finish, undergo review, acceptance, and landing normally; allowed-window and daily-token limits auto-resume at the next window or local `00:00` (surviving restarts via `WakeAt` and never auto-resuming manually paused iterations), while deadline and max-tasks wind down (`draining`) and record the explicit limit reason upon completion (`limit_reached`). Daily token usage is deduplicated per turn in SQLite (`turn_usage`, schema v4), and turns without reported usage or agents whose remaining quota cannot be queried from the gateway are explicitly marked as unknown rather than assumed to be `0` or sufficient. Both the iteration header and Settings tab display the blocking limit, resume time, today's usage, and quota reserve status.
- **Iteration plugin automatically waits and resumes on quota exhaustion and temporary agent unavailability (`quota` / `agents_unavailable`, `waitUntil`, `agent.availability_changed`).** Distinguishes `limit` / temporary unavailability interruptions from genuine failures across executor (`work`), reviewer (`review`), main agent (`manager`), and landing (`landing`) sessions: when another candidate is available, it fails over immediately while preserving the worktree, files, and commits without counting against `reworks` or entering "Needs you"; when all candidates are unavailable, it waits without holding a concurrency slot (letting other tasks proceed), displays the wait reason, waited candidate(s), and approximate recovery time—or explicit unknown recovery time—consistently across the Web UI (zh-CN & en) and agent queries (`View`), and auto-resumes once on recovery time or gateway `agent.availability_changed` / `agent.quota_changed` events (preferring the original session/topic, surviving restarts, and never auto-resuming manually paused iterations). Reviewer quota exhaustion waits only for review without redoing completed work, while genuine failures continue to follow existing rules.
- **Iteration plugin Settings tab is now directly editable in the same grouped single-item dialog/bottom-sheet format as built-in iterations, covering all `manage.settings` fields (`ui.iteration.settings`) with optimistic concurrency protection (`expectedRevision`).** Displays grouped one-row-per-setting lists (dim for defaults, bright for modified values, single-line summaries for long text, and row-level notes for unavailable agents or unreviewed auto-accept); clicking a row on any running, paused, or completed iteration opens a centered dialog on desktop or a bottom sheet on mobile for that single setting. Choice settings include per-option descriptions and save immediately on tap, while text, ordered worker/reviewer candidates, main agent, schedules, numeric limits, target branch (worktree mode, without moving existing worktrees), and pre-merge check commands (`commands.check`) save via **Save** and confirm before discarding unsaved edits. Host/path/workspace stay read-only, terminated iterations display an explicit read-only notice, switching the main agent opens a dedicated topic key for the new agent on the next wake, lowering concurrency or changing workers leaves in-flight tasks running and applies from the next dispatch, concurrent edits show the latest server value first and overwrite only on a second press while preserving user inputs, and obsolete `ui.iteration.settings.preview` / `ui.iteration.settings.apply` client paths have been removed.
- **Iteration plugin supports goal-driven (`goal`) and continuous exploration (`explore`) modes sharing the same task list, `planReview` rules, and management sessions as fixed-list (`list`) iterations (`goalCriteria`, `constraints`, `manage.complete` / `complete` / `ui.iteration.complete` / `iteration.complete`, `explore_sleeping`).** Users can start an iteration with a goal and completion criteria (`stop: "goal"`) or an exploration direction and constraints (`stop: "explore"`) with an empty initial task list and a configured main agent (without depending on Super Agent); the main agent decomposes and supplements tasks in batches via existing management operations (`add_tasks`, `edit_task`, `move_task`, `cancel_task`), honoring `planReview` (`auto` / `first` / `each`, where `first` gates the initial batch for approval and auto-approves subsequent batches once any task is approved). Goal mode never treats an empty list or a finished management reply as completion—explicit `complete` calls require a completion `basis` and verifiable accepted task `evidence` (`<taskId>` or `<taskId>@v<N>`) and are rejected if non-manager runs, landings, unfinished/unaccepted outputs, or unresolved prerequisites remain. Exploration mode sleeps (`explore_sleeping`) when idle with zero repeated model calls (including across restarts) and wakes (`facts`) when new external memory notes, direction/constraints/method updates, new tasks, or retrospective timers arrive, while fixed-list (`list`) iterations add zero extra management turns.
- **Iteration plugin supports on-demand main-agent waking and configurable stage retrospectives (`reviewEveryTasks`, `wakeOnStuck`, `manager_completed`).** Combining temporary management sessions with per-iteration memory, the plugin wakes the main agent only when the task list needs replenishment (`start` / `done`), when tasks hit the quality rework limit (`stuck`, controlled by `wakeOnStuck`, default on), or when retrospective thresholds (`reviewEveryTasks` completed tasks or `wakeEveryMinutes` elapsed, each disabled at `0`) are reached—leaving normal task completions below threshold, dependency waits, and quota waits without extra management turns, and leaving managerless checklists unchanged. Simultaneous triggers coalesce into a single temporary management run (at most one in flight per iteration, surviving restarts without loss or duplication, and never lifting pause or session takeover), passing wake reasons, confirmed requirements (`expectedRevision`), relevant iteration memory notes, progress summary, stuck-task rejection/topic/git context, and evidence entry points; the manager's reply is recorded as `manager_completed` in history without automatically altering user direction or adding tasks from prose.
- **Individual Iteration plugin sessions can be taken over and handed back independently of iteration pause, across both humans and agents.** Reusing the gateway's managed-topic `takeover` / `handback` control (and allowing plugins to perform explicit `takeover` / `handback` while still blocking `pause` / `resume` / `terminate` on taken-over topics), humans and agents can take over or hand back a specific session via the Iteration board, `manage.takeover` / `manage.handback`, `tool.takeover` / `tool.handback`, `iteration.supervision`'s `session.takeover` / `session.handback`, or the gateway topic toolbar. Takeover pauses only automated plugin operations on that session while keeping human chat available and sibling tasks running; graceful pause, immediate pause (`now: true`), resume, periodic timers, late replies, and restarts never clear takeover. Handback supports cross-actor transitions (human takeover → agent handback and agent takeover → human handback), reconciles existing git commits or replies before continuing without duplicate execution or lost outputs, respects paused iterations without starting new tasks, and records `session_taken_over` / `session_handed_back` in operation history.

### Changed

- **Gateway plugin `contributes.sessionActions[].params` no longer enforces a 1000-character length limit.** Non-empty validation remains intact so plugins with detailed action parameter descriptions (such as the Iteration plugin's `manage.create`) load without rejection, and a source-level manifest test now validates `plugins/iteration/fleetherd-gateway-plugin.json` directly.
- **Iteration plugin now dispatches tasks waiting for review ahead of tasks waiting to start at the same priority when a concurrency slot opens.** Priority still comes first (higher-priority work tasks still dispatch ahead of lower-priority reviews), and tasks in the same group keep their queue position order, helping finished tasks land sooner with fewer merge conflicts without adding settings, changing concurrency semantics, or interrupting running sessions.
- **Iteration plugin Web UI opens and switches pages/tabs faster by removing chunk waterfalls, slimming board list payloads, and adding incremental board updates.** The webview now ships as a single cached bundle (eliminating per-page and per-tab dynamic-import waterfalls), prefetches board/create/decisions data in parallel with `views/open` and warms Plan/Records/Settings/Memory tab data with shared in-memory deduplication, and `ui.iteration.board` omits per-row repeated `effectiveMethod` and long `review.basis` (still returned in full by `ui.iteration.task` when expanding a row) while supporting `sinceSeq` incremental/unchanged responses and `seq`-aware `changed` pushes that preserve open rows and drafts (with full reload on `onMissedEvents`).
- **Iteration plugin removes per-iteration plugin collaboration tiers (`collab`: `off` / `observe` / `assist` / `manage`) so gateway-authenticated plugins have the same operations as regular agents.** The "Other plugins may" (`collab`) field is removed from the Create and Settings pages, manifest schemas, and engine tier checks, while gateway authentication, per-action plugin caller recording, and global `delegation.confirm` remain unchanged. Existing iterations with legacy stored `collab` values continue working normally, and callers passing `collab` in create or settings requests are silently ignored without error.
- **Finished plugin iteration sessions now collapse into a collapsible "Finished (N)" section in the WebUI topic list matching built-in iterations.** `topics.set-visibility` (gateway + Go SDK) now accepts an optional persisted `finished: { badge, title, finishedAt }` summary when collapsing a managed work session, and `topics.send` automatically restores visibility (clearing `finished`) when a collapsed session resumes for rework. The Iteration plugin syncs finished executor, reviewer, temporary main-agent, and landing sessions (including pre-upgrade sessions and after restarts) into the collapsed "Finished (N)" group with role badges, task/run titles, relative completion times, and 20-item pagination, keeping active sessions and the persistent main chat visible, anchoring managerless iterations on active sessions (or keeping the anchor visible when all sessions are finished), and opening the original session on click without pulling it back into the active list. Built-in iterations and ordinary topics remain unchanged.
- **Plugin iterations now appear in the WebUI topic list's counted "Iterations" section alongside built-in iterations via a generic `contributes.topicSection` manifest field.** Gateway plugins can declare `contributes.topicSection: "iterate"` (derived at runtime from the plugin manifest so pre-upgrade sessions and post-restart sessions are covered without changing persisted records). Each plugin iteration stays in "Iterations" across running, idle, paused, and completed states—with or without a main agent, preserving scoped sidebar grouping and 1 row per iteration—while needs-attention, failure, and primary unread-reply handling match built-in iterations. Built-in iterations, ordinary topics, and other plugins without `topicSection` remain unchanged.
- **Iteration plugin separates the main agent's persistent user chat session from temporary per-wake management sessions under the single existing `manager` configuration.** Active iterations with a main agent maintain one persistent primary topic (`iter:<iid>:main`, `role: "primary"`, `scopeId: <iid>`) via `topics.ensure` (which now accepts `scopeId`) for direct user conversation—handling `topic.inbound` messages in parallel without waiting for background management runs and recovering unconsumed inbound messages on restart—while each background wake (`start`, `done`, `interval`) opens a fresh temporary work session (`iter:<iid>:manager:<runID>`) with clean context and the latest requirements. Both sessions share iteration state through the same `tool.*` / `manage.*` operations, and `tool.settings` / `manage.settings` now accept optional `expectedRevision` so stale background conclusions cannot overwrite newer user changes. Sidebar grouping prioritizes `role: "primary"` as the stable group entry, preserving fallback `MainTopicID` compatibility for legacy `iter:<iid>:manager` topics and leaving managerless checklists unchanged.
- **Iteration details, New, and Needs you now open as a new tab in the active editor group without closing sidebars or splitting a new column, via `client.openView`'s `mode: 'tab'` option.** `sdk/webview` and the Web UI view bridge now support `mode?: 'right' | 'tab' | 'fullscreen' | 'new-tab'` on `client.openView`: `'tab'` matches the built-in Iterations page by adding a tab in the active editor group (reusing an already-open tab by key) while preserving left/right sidebars and existing split layouts, and keeping mobile open/return behavior intact. Other gateway plugins' default right-split placement as well as explicit `'fullscreen'` and `'new-tab'` modes remain unchanged.

## [4.9.0] - 2026-12-31

### Added

- **Iteration plugin adds isolated per-iteration memory and a shared confirmed-requirements view (`manage.memory.*`, `memory_*`, `ui.iteration.memory.*`, `manage.requirements`, `requirements`, `ui.iteration.requirements`, and `iteration.supervision` `memory.*` / `iteration.requirements`).** Reuses `sdk/go/memory` (`<dataDir>/memory/memory.db`, scoped per iteration as `iter:<id>`) to store experience and decisions with provenance (`source`), revision history, optimistic concurrency (`expectedVersion`), and idempotency (`requestId`) across restarts without cross-iteration leakage, and never alters direction, task settings, or dispatch when memory is modified. `Requirements` reads confirmed direction, task specs, budget-bounded memory notes, current outcomes, and recent execution records directly from existing stores without duplicating state. The Web UI Settings tab adds an inline Memory section for searching, creating, editing, archiving/restoring, deleting, and inspecting note revisions, and fixed-list iterations without a main agent continue running unchanged.
- **Iteration plugin supports per-task execution overrides for worker agent, model, and work method (`agent`, `model`, `method`) when creating or editing tasks.** Reuses task creation (`manage.tasks.add`, `add_tasks`, `ui.iteration.tasks.add`, `create`) and in-place editing (`manage.task.edit`, `edit_task`, `ui.iteration.task.edit`, `iteration.supervision` `task.edit`): omitted fields keep their current value, empty string `""` clears the override to fall back to the iteration's default workers and method, and pinned agents are validated against the iteration's approved worker candidates without altering global settings for other tasks or silently replacing in-flight sessions. When a task's pinned candidate is unavailable, the task waits with `agents_unavailable` naming that candidate instead of silently handing off to another worker. The board, task detail, run history, and Web UI display the effective agent/model/method (and whether overridden or inherited) alongside inline controls for setting and clearing overrides.
- **Iteration plugin supports dynamically adjusting task dependencies, priority, queue order, and cancelling tasks across Web UI, Agent CLI/tools, and `iteration.supervision` (2.5.0).** `manage.task.edit` / `edit_task` / `ui.iteration.task.edit` / `task.edit` now accept `needs` (or `needsJson` in bound tools) and `priority` (`-1000..1000`) alongside `body` and `criteria`, rejecting missing prerequisites, self-dependencies, duplicate edges, cycles, in-flight dependency edits, finished-task edits, and stale `expectedRevision` without corrupting the graph, and immediately waking dispatch when scheduling fields change. New `manage.task.move` / `move_task` / `ui.iteration.task.move` / `task.move` reorders queued tasks (`before`, adjusting priority as needed to hold queue order), and `manage.task.cancel` / `cancel_task` / `ui.iteration.task.cancel` / `task.cancel` cancels queued or in-flight tasks (stopping active runs, preserving source, approval, outputs, and history, letting unrelated work continue, and never treating cancellation as satisfying downstream dependencies). The Web UI task card menu exposes inline dependency/priority editing, move actions, priority badges, cancelled-prerequisite hints, and inline task cancellation with stale-revision rebind.
- **Iteration plugin supports editing an existing task card's body and acceptance criteria in place (`manage.task.edit`, `edit_task`, `ui.iteration.task.edit`, and `iteration.supervision` 2.4.0 `task.edit`).** Partial updates accept `body` and/or `criteria` (omitted fields stay unchanged; empty string `""` clears the field) with optional optimistic concurrency checking via `expectedRevision` (bumping `revision` and `specRev` and recording `task_edited` history). Editing preserves task ID, source, dependencies, order, approval status, delivered outputs, and history without triggering send-back or re-dispatch, and subsequent work, rework, and review briefs automatically read the updated requirements. The Web UI task card menu also provides an inline Edit form with stale-revision rebind support.
- **Plugin work sessions sharing a `scopeId` (including Iteration plugin sessions) now group under a single collapsible top-level entry in the WebUI topic list.** When a scope has a main/manager session (`purpose: "manager"` or `role: "primary"`), that topic is the group entry and appears once; without a main agent, the earliest session in the scope serves as the stable group entry with the remaining sessions folded beneath it and expandable to open each original session. Grouping is derived in the display layer from persisted `ManagedTopicRecord` metadata (`pluginId`, `scopeId`, `purpose`, `createdAt`)—covering both pre-upgrade flat topics and newly opened sessions across restarts—without altering real delegation (`Topic.parent`), delegation depth checks, or child-ended notifications, and without spawning any extra agent.
- **Iteration plugin supports immediate pause (`now: true`) alongside graceful pause.** Calling `ui.iteration.pause`, `manage.pause`, `tool.pause`, or `iteration.supervision`'s `iteration.pause` with `now: true` immediately marks the iteration paused and stops active work, review, and main-agent sessions via `topics.control` without treating the interruption as a failure (no candidate switch, rework count, todo, or partial output) while keeping worktrees, topics, and commits intact. Resuming lifts topic pause and sends a short continuation message in the same topic and worktree; paused state survives plugin and gateway restarts. The Web UI sidebar menu and iteration header pause button both offer "Pause after current" and "Pause now".
- **Other gateway plugins can deliver tasks to an iteration through the `iteration.tasks` service (`submit` action and `task.submitted` event).** Calls accept `iteration`, `tasks` (or `text`/`tasksJson` using the same parser as `add_tasks`), and `deliveryId`, deduplicating by the gateway-authenticated caller plugin plus `deliveryId` (returning the original tasks on identical retries and refusing conflicting payloads), reusing the regular agent `AddTasks` path and plan-review rules without gating on legacy `collab` levels, and publishing `task.submitted` to subscribers.
- **Iteration plugin automatically hands real git merge conflicts back to executor agents instead of stopping in "Needs you".** Covers all three conflict paths: task-to-target, task-to-fallback, and fallback-to-target. Task conflicts preserve the worktree/branch/commit and return to the original work session (or next candidate worker if unavailable) with branches, commits, worktree path, conflicting files, git output, and delivery goal—without counting against quality reworks or blocking other ready tasks—and the resolved output flows through normal verification, acceptance, and delivery. Fallback-to-target conflicts dispatch a dedicated executor session in the fallback worktree and automatically retry landing once resolved. Both the board API and Web UI (zh & en) show conflict-resolution progress without counting it as a user todo.
- **Iteration plugin supports optional pre-merge check commands (`commands.check`) on the actual candidate commit in an isolated worktree.** Configurable per git iteration from the Web UI create/settings pages and agent APIs (`manage.create`, `manage.settings`, `tool.create`, `tool.settings`, `iteration.settings`), reusing gateway `workspace.exec`, `workspace.exec.receipt`, and `grants.request` sha256 command authorization across fast-forward, real merge, fallback branch, and fallback-to-target re-landing paths. Checks run before advancing target/fallback branches or unblocking downstream tasks, re-run if the target moves to a new candidate, and recover from plugin/gateway restarts via receipts without duplicate execution. Product check failures return to the original work session (or a landing session for fallback-to-target) without spending quality reworks or entering "Needs you", while check environment failures and unauthorized commands (`PERMISSION_DENIED`) enter "Needs you" for retry or re-grant. Empty `commands.check` adds zero extra worktrees, commands, or model calls.

### Changed

- **Iteration plugin now stops and surfaces "Needs you" when a worker returned for a merge conflict or pre-merge check failure makes no new commits and the failure persists.** Previously, a session that ended without changes (for example after losing tools) was treated as a fresh version and re-dispatched in an endless loop even with verification enabled. Unchanged revisions now skip duplicate verification and retry delivery directly: if the target branch moved so the merge or checks now pass, the task lands normally; if the conflict or check failure remains (across task-to-target, task-to-fallback, and fallback-to-target paths), the task or landing stops in "Needs you" noting no new commits, does not auto-redispatch after a restart, and dispatches once more when retried via the existing retry action, while runs that produce new commits continue without limit.
- **Iteration details, New, and Needs you now open fullscreen directly from the Iterations sidebar without splitting a new column, via `client.openView`'s `mode: 'fullscreen'` option.** `sdk/webview` and the Web UI view bridge now forward `mode?: 'right' | 'fullscreen' | 'new-tab'` from `client.openView`, and `mode: 'fullscreen'` opens in the active editor group without creating a split column, maximizes it across the main area (including when split columns already exist), reuses an already-open view by key, and restores the prior layout on exit or close. Other gateway plugins keep their default placement beside the topic unchanged.

## [4.8.0] - 2026-12-31

### Changed

- **Trusted external MCP callers acting from their own hosted topics can now call gateway plugins, submit review-loop verdicts, and use all built-in iteration hand-in actions, matching a local agent in that topic; managing plugins in the Iteration plugin can also run all operations.** A new trusted-only `plugins` external MCP tool (`tools` / `actions` / `call`) exposes active plugin tools, `plugin-actions` and `plugin-call` for `hosted` topics (with `grants.request` carrying `sessionCallToken` following that conversation's `delegation.confirm`), `tasks` adds `verdict` (`pass` / `nits` / `changes`) for review loops, `iterate` no longer blocks hand-in actions (`next`, `none`, `ask`, `done`, `unneeded`, `verdict`), and the Iteration plugin's `manage` collaboration level now permits every operation including `accept`, `reject`, `approve`, `verification`, and `settings`, which its `iteration.supervision` service (2.3.0) now offers as `task.accept`, `task.reject`, `tasks.approve`, `task.verification`, `landing.retry` and `iteration.settings` (while `observe` and `assist` stay unchanged). Untrusted callers, coordination topics, and non-hosted topics remain refused as before.

## [4.7.0] - 2026-12-31

### Added

- **Agents can see what a gateway plugin lets them do and do it themselves: `fleetherd plugin-actions [plugin]` lists, for the asking conversation, each running plugin's actions with what they do and the JSON they take.** A plugin's `contributes.sessionActions` entries take an optional `params` text (at most 1000 characters) for that, and the iteration plugin fills it in for every `manage.*` action. The skill every agent reads and `fleetherd help plugins` now say to make such a call yourself rather than asking an agent that works for the plugin, and the `iterate` pages say they are about the built-in iteration only. Until now nothing an agent reads mentioned plugins: it had to find an action's name and fields in the plugin's manifest or code, and the only advice it had, written for the built-in iteration, sent it to the iteration's main agent, which spent a turn of that agent on a call it could have made itself.

## [4.6.0] - 2026-12-31

### Changed

- **When an agent asks a gateway plugin for something that needs your authorization, `delegation.confirm` decides whether you are asked, as it does for sub-agents; with it off, the authorization goes through and a record is posted in that conversation.** Each `sessions.call` now carries a `callToken` the gateway mints for that call alone; a plugin that passes it to `grants.request` as `sessionCallToken` gets the decision of the conversation that called it: `false` approves at once and posts a card without buttons, `'first'` asks only for agents you have not yet approved in that tree of topics (a sub-agent's Start counts too), and `true` always puts the card up, now in that conversation instead of the default one. Until now every such request waited for a tap on a card, even where you had turned confirmation off for sub-agents, so an agent could not set up or change an iteration for you. A plugin's own request without the token asks as before.
- **An agent can create an iteration, change its settings while it runs, and do anything else you can do on the Iteration page.** `fleetherd plugin-call iteration manage.create` takes the create form's fields and previews and starts in one call, answering with what is wrong instead of starting; `manage.settings` changes the settings given (agents, concurrency, review, acceptance, plan review, rework limit, collaboration, main agent, schedules, target branch, direction, method, name) and they apply from the next session on, sessions under way going on as they were; and taking a version in, sending it back, approving added tasks, choosing per task whether it is reviewed, retrying, pausing, resuming and ending are no longer the person's alone. The sessions an iteration opens get the same as tools. A wider grant is asked for in the agent's own call, so it follows `delegation.confirm` of that conversation like a sub-agent. Iterations could only be set up and steered on the page, though the old built-in one let agents create and change them, and agents here already run with full access.

## [4.5.0] - 2026-12-30

### Added

- **Gateway plugins can read a turn's whole reply, also after the gateway restarts.** `topics.turn` takes `includeFullReply: true` and returns the reply as the conversation library keeps it (up to 200,000 characters) with a `fullReplyStatus` of `complete`, `empty`, `truncated` or `unavailable`, and takes `turnSeq` or a `history-<seq>` turn id to name a turn from before a restart. Until now a plugin saw only the first 4,000 characters of the last text segment, held in memory, so it could not take a result an agent wrote in its reply. Without the new parameter the answer is as before.

### Changed

- **The Iteration plugin is rewritten from scratch: you start an iteration once and it keeps going, a plain reply is enough to hand in work, and the plugin no longer tells agents how to work.** Starting one tags the target branch in your repository (`iteration/<id>/start`) instead of cloning it, and each task works in a git worktree of its own under `.worktrees/`, its session opened in the repository root; a plain folder without git works too. A verdict is given with a tool that any agent can call (`fleetherd plugin-call iteration manage.verify`, or the bound tool in a reviewer's session), and the page shows who gave it, marking a worker's verdict on its own work as self-review. A git task that was not reviewed and made no commit waits for you; work that cannot land on the target goes onto one fallback branch that later tasks start from; a session that fails passes the task to the next candidate; an iteration can be paused, resumed and ended; an optional main agent is an ordinary session that follows your instructions and wakes on an interval; schedules add tasks. The old plugin, some 84,000 lines of Go, made agents call delivery tools and follow fixed procedures that agents on several harnesses could not, and spent turns chasing them instead of doing the work; the new one is about a tenth of that. Iterations made with the old plugin are not carried over (their database stays where it was), and the old code is kept at tag `archive/iteration-plugin-v1`.

## [4.4.0] - 2026-12-30

### Changed

- **Gateway plugin pages open as fast as built-in ones, and the Iteration plugin's list is now on the right side bar.** A plugin view no longer runs in a sandboxed iframe that was rebuilt, with a 674 KB document downloaded again, on every open: its code is an ES module loaded once by a content-hashed address the browser keeps, split into chunks loaded when needed, and run on the page with the page's own components, styles and language. Views stay as they were left when hidden, switched away from or closed and opened again. Plugins can declare a `side` view, shown in the right side bar behind a button on the right activity bar, and open their page views from it in the editor area; the Iteration plugin's entry moves there from the left bar. For plugin authors, `sdk/webview`'s `defineView((client, root) => …)` replaces `connect()` (rebuild with the SDK's build helper), and enabling a gateway plugin now also trusts its views to run as the signed-in page, as Web UI plugins already do.
- **The Iteration plugin's page is one task list you can act on.** What needs you comes first with its actual reason and buttons, then what is running, what is queued, and the finished ones folded away; the stat cards and the six-column board are gone. Clicking a task's title opens its latest run's conversation, its check status opens the check's conversation, and accepting, sending back, approving a plan or granting access happen in place, including the cross-iteration "waiting on me" list. A task the plugin got no delivery from says so instead of "tried several times". The nine tabs are now Tasks, Plan, Records and Settings, and the page follows the Web UI's own components and styles.

## [4.3.2] - 2026-12-30

### Fixed

- **Files the gateway writes keep their usual permissions when several gateway plugins start at once.** Starting two or more plugins together could leave the gateway's umask at 077 for good, so every file it wrote afterwards, such as a file saved in the file window, was readable by its owner only.
- **An iteration doing several jobs at once no longer loses one job's review evidence to another job's cleanup.** The lines shared one evidence directory and cleared it without taking turns, so a job could go to review a second time.

## [4.3.1] - 2026-12-30

### Fixed

- **New iterations now use the selected workers’ host.** The form and authorization summary show where the project will run. Mixed or unknown hosts block startup.

## [4.3.0] - 2026-12-30

### Added

- **Enabled local gateway plugins in `config.yaml` now run automatically and hot-reload on `/reload`.** Each enabled plugin runs as a managed child process with an allowlisted environment, per-plugin persistent KV storage (`storage.kv`), a dedicated `dataDir`, redacted rotating logs (3 × 1 MiB on disk, 1,000-line memory buffer, 200 lines/min to the daemon log), `operationId` deduplication (`operations.query`), bounded event subscriptions with gap/snapshot catch-up (`events.subscribe`), and declarative runtime settings in `<configDir>/plugin-settings.json` (`0600`) with `{ "$env": "VAR" }` secret references and live `settings.changed` updates. Manifest validation now reports `apiVersion` and `engines.fleetherd` mismatches before unknown fields, and `/reload` re-checks forbidden directories (`agent.cwd` and `files.roots`) and stops any plugin that becomes enclosed.
- **Gateway plugins restart automatically after crashes or hangs and disable themselves after repeated failures.** Unexpected exits and missed `protocol.ping` health checks (30 s interval, 10 s timeout, 3 consecutive misses) trigger exponential backoff restarts (1 s to 60 s cap, resetting after 5 minutes of stable uptime) with fresh directory and manifest checks before each restart; 5 consecutive failures or non-retryable errors (`ENOENT`, `EACCES`, identity/version/capability errors) auto-disable the plugin in memory with an alert until fixed and cleared with `/reload`.
- **The Web UI adds a dedicated Gateway Plugins management page.** When `plugins:` is configured, a separate Gateway Plugins view appears in the activity bar (with an attention badge when any plugin is rejected or auto-disabled) showing status, capabilities, service diagnostics, grouped schema-driven settings forms with 409 conflict handling, redacted runtime logs, and live SSE status updates; installing, enabling, or disabling plugins remains in `config.yaml` only.
- **Gateway plugins can discover, call, and subscribe to services provided by other plugins.** Plugins declare `services.provides` and `services.uses` in their manifests, discover declared peers via `services.list` and `gateway.services` events, invoke actions via `services.call`/`services.invoke` (with gateway-minted caller context, deadlines, loop/depth guards, and `operationId` deduplication for side-effect actions), and subscribe to per-resource events via `services.publish`/`services.authorize`/`services.snapshot`/`services.revoke` with automatic `provider_restarted` catch-up. The Go and TypeScript SDKs wrap these APIs (plus `dataDir`), `fleetherd doctor` reports service conflicts and missing required providers, and `examples/gateway-collab-{go,typescript}` plus `npm run test:plugins` verify dual-SDK collaboration end to end.
- **A new Iteration gateway plugin is bundled and can be enabled by name (`id: iteration`) in `config.yaml`, alongside existing built-in iterations.** It is off by default and keeps its own database and UI, adding four run presets (List, Goal, Standing, Exploring), a task dependency graph (skipped or cancelled prerequisites keep downstream tasks waiting), shared/per-task/Git-worktree workspaces, clean verification sessions, automatic/selective/manual acceptance (including manual override of failed checks, clearly marked as accepted without passing verification), artifact previews and downloads up to 50 MiB, editable per-iteration memory, periodic reviews, morning reports, working hours, daily token budgets, and a single startup scope-grant card covering agents, directories, commands, and target branches. Enabling a plugin trusts it (its own UI scripts can start an iteration without an extra click); independent verification did not pass across three rounds (the 8 issues found were fixed and re-checked by the authors with the original scripts, without another independent pass), and remote-host projects and real phones have not yet been verified.
- **Gateway plugins can open isolated Webview panels, post interactive cards, and expose per-topic controls in the Web UI.** Plugins can render views in a right-hand desktop workspace, full screen on mobile, or a standalone tab (keeping state when switching topics), transfer files/images over bounded data channels, contribute activity-bar/toolbar/menu entries and button/form cards, pin a primary topic, fold finished work sessions out of the sidebar (reopening them when visited or messaged), and provide Pause/Resume, Take over/Hand back, Terminate, and Pause-all controls in managed-topic toolbars that keep working even when the plugin is offline.
- **Gateway plugins gain scoped workspace, tool, schedule, forwarding, and agent-health interfaces.** Plugins can register session-scoped MCP tools and actions, run approved Git and shell commands inside authorized workspaces (including landing onto a checked-out target branch while preserving clean or non-overlapping local edits, or falling back to a separate branch), schedule attributed plugin callbacks, open destination-bound host port forwards, and read agent health, quota, turn usage, and running background-task counts.

### Changed

- **The release tarball is larger because it now bundles the `iteration` gateway plugin for Linux amd64 and arm64.** The built tarball (`npm pack`) grows from roughly 10.5 MiB to 21.4 MiB (+10.9 MiB compressed; the unpacked `linux-amd64` and `linux-arm64` binaries are 15.0 MiB and 13.7 MiB, each embedding its Webview assets and pure-Go SQLite). The plugin remains disabled unless explicitly enabled in `config.yaml`.

### Fixed

- **Mobile-to-desktop drawer transitions and segmented-control highlights behave cleanly in the Web UI.** Closing a mobile drawer on resize to desktop now clears drawer history with `replaceState` instead of `history.back()`, preventing Chromium from aborting an immediate reload, and the active cell of a segmented control no longer loses its highlight color on hover or touch.
- **Deleted topic directories stop flooding the daemon log, and skill copies no longer write through symlinks.** A topic whose working directory was removed is now logged once instead of on every topic-list render, and updating a managed skill copy clears subdirectory symlinks first (locally and on remote hosts) so writes cannot escape outside the copy.

## [4.2.0] - 2026-12-28

### Added

- **A job sent back for changes no longer loses the commits it had.** When the worker of a job that went back (a failed check, a broken merge, a conflict) ended without a new commit, the job was closed as "no changes made" and left the list, finished work and all. It now goes on once in a fresh conversation, on a clean copy of what was committed; if that brings nothing either, it waits under **Needs you** with its commit, and you can have it done again, send it back with a word, or drop it.
- **An agent you ask can take jobs in, turn them down and run an iteration by command.** `fleetherd iterate accept`, `refuse`, `back`, `skip`, `go` and `after` do what the buttons on the page do, when `delegation.confirm` is `false`. `add`, `move`, `decline` and `pause` take `--id`, so another topic can put a job on the list, and the list links back to where it came from.
- **A trusted agent on a web page can read and manage iterations.** List `iterate` under a caller's `tools` in `mcp.callers` (it needs `trusted: true` and a conversation of an agent on its `agents` list). What the workers and checkers hand in stays in the blocks at the end of their replies. In such a conversation the caller now counts as that topic's agent for every command, `schedule` included.
- **Duplicate an iteration as a new draft.** The iteration menu shows what is carried over, what you choose again and what is left behind before anything is made.
- **The iteration list says why a job is waiting.** A finished job says why it did not go in by itself, and a queued one names the job it waits for and the files both change.
- **An iteration's main topic counts its sub-agents and lists the finished ones.** Expand them to go back to a conversation, or to read one that is over.
- **`plugins:` in `config.yaml` names local gateway plugins, for `doctor` to check.** It is empty and off by default, and nothing is started from it yet.

### Changed

- **Turning confirmation off now holds everywhere.** With `delegation.confirm: false` (`/setting delegation off`) your own agents start sub-agents at any depth, change an iteration's settings, write to and from iterations, and register commands and iteration tasks on the gateway without a card; a note of it is posted instead. Topics opened by an outside caller still wait for your tap, and `on` and `first` work as before.
- **The timeout of a scheduled command needs a unit: `90s`, `10m`, `1500ms`.** A bare number meant milliseconds on the command line and seconds in the web UI, a thousand times apart, and is now refused in both.
- **A misspelled key in `config.yaml` is reported.** It used to be dropped without a word. `start` warns with the key you probably meant and goes on; `doctor` fails.
- **An iteration waits when the workspace is out of credits.** It tries the same job again every 15 minutes and spends none of its ordinary retries on it.
- **A job's record keeps apart what was delivered, what was checked and what you let through.** Job cards, the daily summary and today's count no longer call an undelivered job done; older records without evidence say so.

### Fixed

- **Running `fleetherd setup` again keeps what you had.** Pressing Enter through it used to replace the agents, clear the routing and empty `access.allowFrom`. It now keeps them, saves a `.bak` first, and does not write over a config file it cannot read.
- **The file editor only says "saved" once the gateway has confirmed it.** A login page answering in its place counted as a success, and the unsaved changes were gone.
- **The web UI starts without push notifications when their key file cannot be read.** It used to keep the gateway from starting.
- **A draft stays the same in every tab of a topic, and so does a message that failed to send.** A topic opened again no longer brings back text already sent, and a failed message can still be retried after its tab is closed.
- **Unread counts are right.** An edited message no longer counts as a new one and hides the next, and a browser opening the page for the first time no longer marks all of history unread.
- **History search goes to the message you clicked.** It marks each of several words, and only the row that is open.
- **Panels stop saying "Loading…" or "nothing here" when loading failed.** Scheduled tasks and their editor, reviews, skills, files and Changes say what happened and can be tried again in place. The schedule editor's Save waits for its form.
- **"Open diff side by side" uses the tabs and the pane that are open already.** It used to open the same file again and split the page further each time.
- **Changing a running task to a later, one-time run no longer ends it.** A paused one-time task whose time has passed asks for a new time instead of ending at once.
- **Escape in a narrow-screen drawer closes the open menu first, then the drawer.**
- **A task's action menu follows a change of language at once.**
- **The waiting count on an iteration's row goes straight to Needs you, and the token budget says when usage is incomplete.**
- **Cancelling an attachment download closes the file on the gateway at once.**

## [4.1.1] - 2026-12-27

### Changed

- **An agent on a web page can put a job on an iteration's list for you, like any other agent.** One that reaches the gateway
  through the MCP entrance was refused whenever it wrote to an iteration's main topic, even in a turn you had started in its
  own topic, and you had to copy its text over by hand. With `trusted: true` its `sessions send` out of a topic it answers in now
  follows `delegation.confirm`, as its sub-tasks there already did, to any conversation; before, every such message waited for a
  tap. From anywhere else a trusted caller still needs your tap, and now gets the card for an iteration too.

## [4.1.0] - 2026-12-27

### Added

- **The iteration list shows how many jobs each project finished today and the tokens it used today.** With a daily token budget set, the row shows what is used of it, and stands out once the limit is reached.

### Fixed

- **A link to a file on the agent's machine now shows the file's path in the web UI.** The page cannot open such a link (`sandbox:/mnt/data/plan.pdf`, `file://…`, a plain path), and used to drop the target without a word, so "Download the PDF" was left with nothing behind it. The path now follows the link's text, unless the text already says it.
- **Codex's MCP calls are shown by their own name instead of `Bash`.** codex-acp reports them with a shell command's kind, so `send_file` or a memory lookup read as a command with a JSON blob after it. They now read `MCP send_file`, with the server and the arguments beside it.

## [4.0.0] - 2026-12-27

### Added

- **Milestone 4.0.0 release with full backward compatibility.** Marks the promotion of the autonomous multi-agent iteration workflow alongside daily token budgets, OpenCode 2.6.7+ support, and Web UI polish; no breaking config, data, or remote protocol changes.
- **Iterations now track per-day token usage and support an optional daily token budget.** Usage is recorded per day in the gateway timezone (`spent.daily`, 30-day retention) and an optional person-only daily token budget can pause new jobs until the next day once reached.
- **Web UI iteration list now has a status filter bar and a cross-project "Needs your action" triage section.** Filter by All, Needs me, Running, or Paused, and jump straight to waiting items, blockers, or questions.
- **OpenCode 2.6.7+ now supports `/compact`, live ACP compaction notices, default skill directory scanning, and `opencode.jsonc`.** `/compact` forwards natively, `initialize` declares `session.compaction`, and `/skills` scans `~/.agents/skills`, `~/.config/opencode/skills`, `<cwd>/.agents/skills`, and `<cwd>/.opencode/skills` alongside `opencode.json` / `opencode.jsonc` entries.
- **Web UI scheduled task forms now remind you when a fixed-session task has a long gap, and show the agent's reason on both the task page and topic card.** Long-gap fixed-session tasks display a non-blocking hint matching `schedule.keepContextMs`, and both surfaces share the same "Why in this conversation" / "为什么在这个对话里跑" label.
- **Topics with unanswered cards now show a fixed prompt bar above the composer.** Clicking it jumps straight to the oldest pending card.

### Fixed

- **Killed `fleetherd ask` commands and crashed agents now withdraw their open question cards immediately.** Pending cards no longer linger or swallow the next message sent to the topic.
- **Iteration topics now show the amber dot for pending questions/pauses, keep the green review dot while background jobs run, and mobile needs-attention rows no longer render with a darker background.**
- **Signed-in Web UI reloads no longer flash the login gate.** Both password and SSO login overlays stay hidden until authentication is actually refused.
- **Pressing Back after following a topic link in a reply now returns to the previous topic, while switching from the topic list does not add Back steps.**
- **Clicking an already-open topic now focuses its existing tab instead of opening a duplicate.**
- **Desktop primary action buttons now render in accent blue to stand out clearly from Cancel.**
- **Mobile iteration list scroll position is preserved when returning from a detail view, and scheduled view empty states now have consistent horizontal padding.**
- **Chinese gateway localization fixes across cards, `/kill`, restart interruptions, and scheduled tasks.** Stopped ask cards, `/kill` replies, interrupted-turn restart reasons, scheduled run failure reasons, remote handover lost reasons, and fixed-session 24-hour save refusals now all localize cleanly in Chinese without raw English CLI flags.

## [3.123.0] - 2026-12-27

### Added

- **Codex agents signed in with ChatGPT now show their 5-hour and weekly quota (and any USD monthly spend cap) in the status strip.** `codex-acp` pushes `quota/status_update` and answers `quota/status` over ACP at zero token cost; the gateway now reads both, shares the reading across conversations using the same Codex home, announces refills automatically, and applies the same quota floor in iterations.

## [3.122.0] - 2026-12-26

### Added

- **An iteration can do jobs of any kind, in any directory.** So far it took a git project and nothing else: work that ended up
  elsewhere, a chapter written through a tool that saves it on a server for one, was taken for nothing done and thrown away.
  Choose **In the directory** when you set one up, and the gateway keeps to handing out the jobs on your list in their order,
  waiting until each is said to be done, and keeping the records. How a job is done is yours to write and the agent's to
  arrange: sub-agents as it likes, by `delegation.confirm` like everywhere, and the iteration waits for them. A line is a job,
  and a pasted list is as many. A check by another agent is a step you can turn on, with instructions of its own. Nothing is
  thrown away: a job that gets no further waits for you with a notification, and what comes after it waits too. There is no copy in
  this kind, so what the agents change counts at once and cannot be undone here. Iterations you have are code projects and stay as they are.
- **Send a finished job back with a word on what is to be different.** Until now you could only accept or decline it, and
  declining threw the work away.
- **An agent is advised against scheduling a prompt back into a conversation long after it went quiet.** By then the
  model's cache of the conversation has usually expired, and the whole conversation is paid for again: in a month of
  Claude Code sessions every scheduled run within 50 minutes hit the cache, and every one past 62 missed it and wrote
  73,000 tokens again on average. A prompt an agent schedules into an existing conversation, with more than 50 minutes
  before its first run or between two of its runs, is now turned down once, whichever agent it is: use a new session and
  write the background into the prompt. When it does need the conversation, `--keep-context "<why>"` on the command line
  registers it all the same, and the reason is on the task's card and in `schedule show`. Change the 50 minutes, or turn
  it off, on the settings page or with `/setting keep-context`. What you add or change on the web page is not checked,
  nor are tasks already registered, waking commands and background commands.
- **Before an agent's message goes to another topic, the web UI shows it to you on a card of its own.** It says which
  topic it is for and has the whole message, folded when it is long, and after your tap it says whether it was sent or
  why not. Until now this was a plain menu in which the topic's id and the message ran into what the agent said.

### Changed

- **An iteration's settings fit on little more than one phone screen, one row each.** Every row shows what is set, dim
  where it is the default. Tap one to change it: a choice is saved at once, what you type with Save, and only that
  setting is sent. If it was changed elsewhere meanwhile you are told what it is now before yours goes over it.
  Several have shorter names there: "Automatic merge", "Allowed changes", "Standing rules", "Stop when quota is down
  to".
- **Starting an iteration takes a directory and, if you like, a direction.** Everything else is below them as on the
  settings page, a line each with its default, and a tap changes it. Before, half of it was in the open and the rest
  folded away under other names than the settings page has, with the direction last. Nothing is sent before you press
  Create.
- **A topic moves up in Idle and Stopped when a fork of it was active.** A topic and the forks below it now stand
  where the most recent time among them belongs, so a fork that has just finished is no longer buried under a source
  nobody touched for days. The source stays above its forks and every row still says its own time.

### Fixed

- **An iteration waits for sub-agents its agents handed work to.** It counted only what an agent runs in its own process, so one that
  handed out work with `fleetherd task-new` and ended its turn was reminded twice and its job dropped.
- **The "…" above the message box goes away when the turn is over, also after the page reconnects.** A phone that had
  slept, or a page left open over a gateway restart, could go on showing it with nothing running, or not show it for a
  turn that began meanwhile; it now always says the same as the dot beside the title.
- **A damaged table of sent files no longer costs the files.** When the gateway could not read
  `webui-downloads-<instance>.json` at start, it deleted every picture and file shown in the web UI's topics and wrote
  an empty table over the original. It now keeps them all, renames the table to
  `webui-downloads-<instance>.json.damaged-<time>` and says in the log why it could not read it. The old links do not
  open until the table is repaired and put back; how to do that is in docs/web-ui.md, "If the table of sent files
  cannot be read". While the damaged copy is there, no file is cleared away at start.
- **A gateway that cannot start now exits.** When its port was taken, for example, `fleetherd start` printed the error
  and then stayed without doing anything, so Docker and systemd took it for running and never restarted it. It now
  exits with code 1 once the error is written, and whatever restarts it brings it up as soon as the port is free.
- **Reading a sub-agent's last reply no longer comes back empty when it went on working by itself afterwards.**
  `task-read --reply`, `sessions read --reply` (`--turn done`) and `task-send --forward` take the last turn that ended
  normally and said something; background turns that only ran tools are passed over.
- **In a dialog that asks before something is lost, the button that does it is red on a computer again.** It had the
  same grey as Cancel beside it, in both themes, so nothing but the word told them apart. On a phone it was red all
  along.
- **The title over a side bar view changes with the page's language.** Topics, Starred, Skills, Reviews, History,
  Settings and the other built-in views kept the title of the language they were first opened in, even after a reload,
  because it was stored with the layout. It is now always in the current language, wherever the view was moved, and a
  browser with an old title stored needs nothing done. A web UI plugin gets the same by giving `title` as a function.
- **A scheduled command you stop from its topic is no longer said to have been stopped by the gateway.** The copy of
  the run under Sessions says "stopped from the web UI", as the task's record does; it used to say "the gateway
  stopped while it ran", which read like an outage.
- **Working hours that begin and end at the same time now tell you which choice to take.** The message in an
  iteration's settings said to switch the hours off, and the page has no such switch; it names "Around the clock" now.
- **After a reload, a command such as `/new` still stands above its answer.** The web UI stored the answer first, so
  the topic looked right until it was reloaded or opened in another browser, and then showed "Context cleared" above
  the `/new` that asked for it. The same went for `/help`, `/stop`, `/cd` and every other command answered at once.
  Topics written before this keep the order they were stored in.
- **The chosen option of a segmented control stays readable under the pointer.** In the light theme its white text
  turned black on blue when hovered, and on a phone right after the tap that chose it, "Thinking effort" for one. It
  stays white on blue now, in both themes.
- **On a phone, the Reset beside a setting you changed is on one line again.** In Chinese its two characters stood one
  above the other, because the control next to it squeezed the button.
- **When an agent asks to change an iteration's settings, the card names each one as the settings page does.** The
  page had been given new names and the cards and the lines in the main topic kept the old ones, so what a card said
  could not be found on the page.
- **Cancel under a new iteration asks before it throws away what you filled in.** It closed the form at once, whatever
  was in it, while closing its tab asked. Now both ask the same question, and a form with nothing filled in still
  closes at once.
- **Stop stays beside Send for as long as a sub-agent of the topic is working.** Once the topic's own turn had ended,
  the button could vanish at the next update of the topic list although the sub-agents were still running, and there
  was nothing to stop them with from there.
- **After a reload, "Open in new tab" opens a new tab again.** It used to replace a tab that was already open, and
  showed the topic empty. Files and other tabs opened after a reload no longer take each other's place either.
- **A scheduled task turned down for its long gap is registered where it was meant to go.** When an agent points a
  prompt at another conversation with `--channel` and is asked for a reason first, the command it is given now carries
  that `--channel`, and the message names that conversation. Before, copying the command registered the task in the
  agent's own conversation, and on an edit it did not move the task.
- **A question is closed when the agent that asked it is gone.** When an agent's process ended (it crashed, or its
  host went down) while a question, form or permission request of its own was open, the turn failed but the card
  stayed, could still be answered, and the topic went on reading as waiting for you. The card now closes at once and
  says no answer is needed; what you had typed into a form stays on it to copy, a permission counts as not given, and
  Retry or your next message starts the agent again.
- **A side bar keeps the width you dragged it to when the page is reloaded.** The width was saved only when a tab or
  view was next opened, closed or moved, so a reload before that brought the old one back. What is kept is the width
  you set: one that a small window or a phone narrowed no longer replaces it, and double-clicking an edge gives the
  default width back even when the side bar was narrower than that.
- **When an agent asks to change an iteration's settings, the card says what is set in the words of the settings
  page.** "All the time", "Documents only" or "Use what is there" had other words on the card and in the line about
  the change, so the two were hard to compare. The line about jobs that did not get on the list now names the limit's
  setting too.
- **Stopping or restarting the gateway no longer hangs while an agent waits for your answer.** With `fleetherd ask` or
  the confirmation of `sessions send` on screen, the gateway waited for the answer and the command waited for the
  gateway, for up to an hour or until it was killed. The command now ends at once with an error saying nobody
  answered, which never counts as a yes, and its card is closed.
- **The names under the icons, the phone's bottom bar, Send and Stop change as soon as you switch the language.** They
  stayed in the old language, tooltips and screen reader names included, until the page was reloaded. What you are
  typing, attachments, the scroll position and open tabs are left alone. A web UI plugin gets the same for its icon by
  giving `title` as a function; a name given as text stays as it is.
- **A question, form or permission request that the agent takes back is closed at once.** The card stayed open for up
  to an hour, could still be answered, and then read "Answered" although nobody took the answer. It now says that no
  answer is needed, and what you had typed stays on it to copy until the page is reloaded.
- **Going back on a phone closes an open setting the first time.** After a reload, or right after another one was
  closed, the first try did nothing or closed the next one.

## [3.121.0] - 2026-12-25

### Added

- **You can have an agent change an iteration for you.** Tell the one you are talking with, in any topic, "two jobs at a
  time, and let src go in by itself", and it changes just that (`fleetherd iterate set`); it can set one up, start it and
  make it go on as well (`iterate new`, `start`, `resume`), and `iterate show` prints the settings. In a turn you wrote
  something in it is done at once. Commands that run on your machine and "Check none" always wait for your tap on a
  card, and so does all of it from a scheduled run or a sub-agent. The iteration's own agents that pick, do or check jobs,
  plugins and callers of the MCP entrance are refused. The main topic says who changed what. Taking a finished job,
  the direction, routines, ending and deleting are still yours alone. An agent that is misled in the middle of your turn
  can change a setting you did not ask for; that line in the main topic is there for you to notice.

## [3.120.0] - 2026-12-25

### Added

- **Ask for a job on an iteration's list from any topic.** Until now a job got there only if you went to the iteration's page
  or its main topic and put it there yourself; any other agent that tried was refused. Now you say it where you are ("put
  that on the list, first"), and the agent you are talking with tells the iteration's main agent (`fleetherd sessions send`),
  who adds, moves, crosses off or pauses as it can for you. In a turn you started it goes at once with
  `delegation.confirm: false`, and after a tap otherwise; from a scheduled run or a sub-agent it always waits for your tap. The main topic shows where it came from, and it never counts as your own word: it answers
  no question put to you and changes no direction. Starting, taking a job, the settings and the direction are still yours
  alone, the agents doing and checking a job still hear nobody, and callers of the MCP entrance cannot do it.

### Changed

- **The topic list keeps idle and stopped topics apart, each by when it was last active.** Idle (the agent process is
  up) stands above Iterations and Stopped (no agent process) is at the bottom; both go by the time on the row, so a
  topic whose long turn has just ended is on top. Starred topics no longer have a heading of their own: they come
  first in every section, and those whose agent is not running are in the list too. The state filter "No agent" is now
  called "Stopped".

### Fixed

- **Saving a skill's reference, template or script on the web UI's skills page no longer overwrites a change made
  elsewhere.** The page promised to refuse such a save, but only `SKILL.md` was checked; for any other file, what an
  agent or the automatic review had written since you opened it was silently replaced. The save is now refused, your
  text stays in the editor, and Discard shows what the file holds now. **New file** is refused at a path that already
  has a file. `fleetherd skills write-file` works as before.
- **When a save on the skills page is refused, the reason is on the screen.** It was shown at the top of the page, out
  of sight of anyone typing in the editor further down, so the save seemed to do nothing. It is now right under the
  bar with **Save**, however far down you have scrolled, and the line you are typing stays where it is.
- **A command that was running on the gateway's own machine when the gateway was killed or crashed no longer
  vanishes.** The next gateway records the run as interrupted, with when it started, why, and the output it had logged
  by then, says so in the topic its result would have gone to, and wakes the agent waiting for it (`schedule
  background`, `--wake`) once. The command is not run again, and a recurring task goes on at its next time. If the
  command had already ended and only its agent was still at work on the result, the run is recorded the way it ended.
- **The web UI's skills page and task form say what you are about to lose.** Going to another file over unsaved text,
  removing a file or restoring an older version on the skills page asked with a button that only said **Done**, and
  cancelling a half-filled task form asked under the title "Cancel", also with **Done**. The buttons now read
  **Discard changes**, **Remove file**, **Restore files** and **Discard new task**.
- **A question you answered still shows what was asked and what you chose after the gateway restarts.** Every restart,
  an update included, turned the web UI's question, permission and form cards into one line of text. They now come
  back as they were; one nobody had answered by then reads Unanswered and has nothing to tap.
- **The gateway keeps running when whatever reads its output goes away.** After `fleetherd start | head`, a closed
  terminal or a dead log collector, it used to spin on one core and overwrite all of its log files with the same
  error. It now says once in `logs/daemon.log` that the output is gone, and goes on logging there.
- **Clearing a long topic no longer brings your old messages back at its end.** After `/clear`, `/new` or `/cd` in a
  topic of more than 60 messages, your own messages from further back showed up again under the newest one, and stayed
  there after a reload. They now stay where they were said, and a browser that had saved the wrong order gets the right
  one the next time the topic is opened.

## [3.119.2] - 2026-12-25

### Fixed

- **A web agent that forgot which topic it is in can find it again.** An agent on a web page is told its topic in its
  first message, and the page drops that when it shortens a long conversation. Asked to have a scheduled task post in
  the topic, such an agent looked for it, was told that it had none and should open one, opened a second topic where no
  task may post, and said that your conversation does not exist here. When it asks for its topics (`tasks`, `list`), it
  now also gets the ones where an agent of its kind is answering right now, each with the message it is answering, and
  can tell which one it is in.

## [3.119.1] - 2026-12-25

### Fixed

- **You see a card when a web agent changes a scheduled task, or its agent is told that you did not.** An agent on a web
  page reaches the gateway through the external MCP entrance and has to say which topic it is in. When it gave only
  where the task posts (`web:main`), the card had no topic to go to and was dropped without a word, while the answer
  claimed one had been posted. The tool now asks for the topic with every change; the answer names the topics the card is
  in, or tells the agent to say in its reply what it changed; and the log has a line. A task paused, resumed or deleted
  without a topic now shows its card in the topic the task posts to, where it showed none.

## [3.119.0] - 2026-12-25

### Added

- **An iteration can do jobs without a check.** Every job had a second agent try it out, also a typo in a README, which cost a
  conversation and ten minutes or more. **Check** in the settings now has three choices: every job (as before), not the simple
  ones, which the main agent says for each with its reason, or none. Every job on the list also has a switch, which you
  can turn at any time; turned off in the middle of a check, that check is stopped and the job is merged. The worker of such
  a job is told that nobody else looks at it and has to say what it tried, and the job says **Not checked** with those words
  wherever you see it. With no checks you need no reviewer to start. Only you can turn checks off. What goes in by itself is
  not changed by it, but the command for once work is in never runs for a job that went in with nobody having looked at it.
- **The results of a scheduled task can go on an iteration's list.** A nightly test run or a scan of the logs found
  something, and you had to read it and write it down as a job yourself. Now you choose the iteration in the task's
  form on the web UI, under **Results go to iteration**, and each run brings its output, or the agent's last reply, to
  that list, up to 4,000 characters, to be worked out when jobs are next picked. When there is nothing to do about one, the
  main agent crosses it off and says why, which you find under **Done**. A run that says nothing brings
  nothing, and as long as nobody did anything about the last result the next one takes its place; one that says the
  same again has no jobs picked for it. The task's row and page say where its results go, and each one on the list
  names the task and opens it. When the iteration has ended or is deleted, the task goes on and its runs say that
  nothing was sent. Only you can connect a task, and only you can change what a connected one runs; agents see it in
  `schedule list` and `show`. If you go back to 3.117.0, the tasks run on but forget their iteration, also once you
  are on this version again; and an iteration that has such a result on its list cannot be opened there, nor does it
  show one that was crossed off, or a job made of one, among what is done. The files stay as they are, and all of it
  is back with this version. See [Scheduled tasks](docs/scheduled-tasks.md#sending-the-results-to-an-iteration).
- **Every run of a scheduled task has a topic on the web UI, commands without an agent included.** A command with a
  `--notify` condition left nothing to look at when the condition was not met, and one that posts into a topic you named
  was in **Sessions** not at all. Now each run is there, one topic per run or one a day, with its exit code, duration and
  output, and you can go on in it. `--notify` says only which runs you are told of, and when you are is as before: the
  others are not unread, not pushed, not marked failed, and folded as **Quiet runs** in their task's group. A task keeps
  30 of them, and when the topic list is full they are the first to go. In a full list one never takes the place of a
  conversation, of a failure or a result you have not read: it has no topic then, and the task's page says so. Other chat
  apps get what they got. See
  [Scheduled tasks](docs/scheduled-tasks.md#a-topic-for-every-run-on-the-web-ui).
- **You decide when an iteration looks for jobs, and when it works.** It looked for more around the clock, which spends
  quota on jobs nobody waits for. **Looking for jobs** in its settings has it look whenever hardly any is left, with a limit for each
  day if you like, only at times you set, or never, so that it does just what you add. **Only work at certain
  hours** has it begin nothing outside them. Left alone, both are as before. **Look for jobs now** has it look once, whatever is set.
  All times of an iteration are in the zone of your scheduled tasks now, in the topic list too, and that is named where
  yours is another.
- **A job in an iteration can have a time, or come again and again.** **Add a job** asks for when: right away, at a time, or
  repeating. One with a time is worked out at once and begun then. A routine, such as bringing the dependencies up to
  date every Monday, is lined up at its time as you wrote it, unless the one before is not over; finding nothing to
  change is a good result. What was missed while the gateway was down is made up for within an hour. The main agent sees
  the routines (`iterate jobs`), and only you can set one up, change it or take it away.
- **An iteration can run a command of yours once your work is in**, such as a deployment. Fill in **Command once work is
  in** under **Settings**. It runs when what you accepted yourself has gone in, once for all you accept together, at the
  commit that went in and with everything installed; for what goes in by itself only if you say so. It never runs
  twice by itself: a restart of the gateway waits for it, and one that was cut off all the same counts as failed.
  A failure pauses the iteration and notifies you, and **Run it again** is there for when that is put right. Each job
  says whether it ran, for how long and what it printed. No agent can write the command or start it, but what it calls
  in the project is a file like any other: see [the documentation](docs/iterations.md#a-command-once-work-is-in).
- **An iteration can do up to three jobs at a time.** It did one after another, and a small fix waited for hours behind a large
  job it had nothing to do with. Set **Jobs at a time** under **Settings**; left alone, it is one, as before. Each job has its own
  agents, copies of the project and row under **Under way**, and one that breaks down, waits for quota or is stopped with `/stop` holds
  up none of the others. Jobs that change the same place are not begun beside each other, one that does not say what it
  changes is done by itself, and where two collide all the same the later one is brought together with the first and
  checked again. While the quota is nearly down to the line you set, it is one again. Each job takes two more copies of the project
  with what is installed in them, and builds beside each other slow each other down: begin with two. See
  [Several jobs at a time](docs/iterations.md#several-jobs-at-a-time).
- **What waits for you is kept fit to go in.** You found out that a finished job had been overtaken when you accepted it, and then
  waited for the rework. Now each time something goes into the main branch, from the iteration or from anybody else, every
  job that waits is tried against it, and one that collides goes back to its worker by itself. It says which files and which
  commits got in its way, and waits for you again once it is checked. This holds with one job at a time too.
- **A project can have several iterations at once.** It could have one, and a second was refused until that ended. Now one can
  work on speed and another on the documentation, each with its own direction, list and agents. They merge one after
  another: one that has to wait says **Waits for another iteration to finish merging**, and where two changed the
  same place the later one is brought together with the first and checked again. The form names the iterations that
  work on the project already. See [Several iterations on one
  project](docs/iterations.md#several-iterations-on-one-project).
- **You can keep an iteration to some files and directories**, with **Only change files in** under **Settings**. Its jobs are
  picked to fit, and one that changed anything else, documents included, goes back to its worker with the names of
  the files before anybody checks it. Only you can change the list. See [Keeping one to some
  directories](docs/iterations.md#keeping-one-to-some-directories).

### Changed

- **A scheduled run no longer takes the place of a topic you talked in while an older run's can go.** Past `maxTopics` the
  oldest topic went, whatever it was, so a task due every few minutes cleared away your conversations.
- **An iteration merges while its main agent is still talking or picking jobs.** All of that used one copy of the project, so
  a finished job waited for whoever was reading there, up to an hour when jobs were being picked. Merging has a copy of
  its own now, which no agent works in, and the main agent's is brought up to date as soon as it is done with what it is saying.
- **What waits for you is safe when the iteration's own directory is not.** The code of a job that passed its check was only in
  `~/.fleetherd/iterate/<id>/`, where the agents work. It is in your repository now as well, as
  `refs/iterate/<id>/job/<number>`, from its check until you take it or turn it down: you can look at it there with `git show`, and if
  that directory is damaged or deleted, the rest is made anew and you can still accept. If it cannot be written there, the
  job says so.
- **An iteration's copies are quicker to make, and between jobs only one of them has the project's dependencies.** Three whole
  clones have become one repository and working trees of it. What was installed for a job is deleted with that job, and what
  the project's checks needed as soon as they are through; while those run there are four copies with dependencies, not three.
  Iterations that are running change over by themselves, and the job on hand is finished where it is. One thing to know if
  the command that installs a project's dependencies writes to `.git/hooks`: in a working tree `.git` is a file, so it has to ask for the
  place with `git rev-parse --git-path hooks`.
- **An iteration wakes its main agent about half as often to pick jobs.** It was woken as soon as fewer than three jobs
  were queued, which after the first picking was with every job: 13 times for twelve jobs, each time to read the
  direction, the list and the project anew for one more. Now it is woken when one is left in the queue or none, and brings
  it up to three again: 7 times for the same twelve. A sentence you add has it woken at once as before, and so does a queue in which
  everything waits for something else while nothing is being done.
- **Why an iteration paused is shown line by line** at the top of its page. The lines ran into one.
- **An iteration's state is kept as version 4, and an older gateway does not read it.** Only what an iteration can pause
  for has changed, so whatever it is at goes on as it was. As before, the file is kept as it was beside the new one in
  `iterate/` in the gateway's configuration directory, as `<id>.json.v3`. A gateway that is rolled back to 3.117.0
  leaves the new file alone and says so; to go on with the old one there, stop it and put that copy back as `<id>.json`.

### Fixed

- **An iteration never says that a job is merged when nothing of it went in.** An agent that put the worker's copy back to
  where the job began, to compare with the code of before for one, had the gateway take that for the job's new commit. It
  was found in the project, naturally, and the job was off the list as merged, without you and without its changes. Now the
  commit that was checked stands and goes on its way. A job is down as merged when the gateway merged it, or when you
  put it in the project yourself and accept it.

- **Every command run on a task's page opens its topic.** The list had a dash there: the gateway did not know where a
  topic was until an agent had answered in it. A prompt that could not use its model, or whose machine was offline, now
  leads to where that was said, and `schedule log` names the conversation of a command's run too.

## [3.118.0] - 2026-12-25

### Added

- **An agent can ask you to fill in a form, not only to pick.** A name, a number, a box to tick and a choice come together
  in one card in the web UI, and go back to the agent together when you press **Submit**. What does not fit is named on the card,
  which stays open. In a chat app the form is asked one field at a time, and you can skip what is optional. Until now
  only the choices of such a form were asked and the rest was dropped, so the agent got half an answer; a form with
  nothing to choose was cancelled without a word to you.

### Fixed

- **A question whose options are a plain list is asked.** An agent may give them as `enum`, without a title for each.
  Those questions were skipped.
- **A form with a password field reaches you.** The ACP library refuses a whole form over a field format it does not
  know, and `password` is one.
- **An answer you typed that no question took is not written into the gateway's log any more**, only how long it was.

### Changed

- **A file's link you paste into a message is gone from it once the file goes along.** The agent had the file and
  still tried to open the address, which is behind the page's login. Now it reads your words and the file: a link
  with a line to itself leaves nothing, one in a sentence leaves the file's name. Your message looks the same way on the
  page, and a topic that begins with a link is named by the file.

## [3.117.0] - 2026-12-25

### Changed

- **An iteration's page is one list now: what needs you, what is being done, what comes next and what is done.** It had
  five pages, and to follow one job you went from Results to Status to Records. **Jobs** has all of it from top to
  bottom, under a line with where it stands, how many were done today and what it used. You can add a job in one sentence,
  drag what is lined up into another order (with the keys too; on a phone there are **Earlier** and **Later**), cross one
  off with a reason, and search all that is done. Every row opens on all there is of that job. What you have open, typed or
  half dragged stays as it is while the iteration goes on, and two windows can work on the list at once. **Direction** has
  what was the status page below it, as **A few judgements**, with room for 1,500 characters. Links and layouts from
  before open the right place.
- **An iteration's worker first makes sure the problem is still there**, and may have sub-agents of its own change
  code: three at a time, no two in one file, and only the worker commits. The reviewer starts none and does all of the
  check itself. What the reviewer goes by in judging a job is word for word what it was.
- **An iteration's rows in the topic list say which agent is at work.** Every other topic has its agent in front of the
  second line; an iteration's had only the job and its step, so nobody could see who was on it, least of all on a phone.
  Now the iteration's row and the job's have the agent that does the job, and the one that checks it while that goes on.
  While none is at work, during a merge, a wait or a pause, each row has its own.
- **An iteration picks several jobs at a time, in a topic of its own, and does them one after another without asking
  in between.** The main agent used to pick one, wait for its result for an hour or so, write up its page and begin
  again, all in the topic where you talk with it. Now it is woken once, in a new topic called *Picking, round 5*,
  keeps three jobs queued and is done; the gateway hands them out, yours first. Others are picked while one is being
  done. The main topic has the cards of the jobs and your talk, and nothing of the work is sent into it any more.
- **An iteration's main topic is for talking with the main agent, and nothing else goes on there.** It was cleared every
  round and whenever it got long, after a turn to write up its page, and new jobs waited until you had been
  quiet for half an hour. Now the work never writes into it and never waits for you: jobs are picked and handed out while
  you talk. Only you clear it, at once and with no turn before that; what you say next goes to the main agent with the
  list, the direction and what you said lately, which you see folded under your words. **Clear the main agent's
  conversation…** asks first, and is there while the iteration is paused too.
- **A worker that finds nothing to change says so, and that is the end of the job.** It had to end its turn without a
  commit, was reminded twice, and the job was written down as failed. **Not needed** has the reason, and takes no check.
- **What is looked into and not worth doing is written down as ruled out**, with the reason, so the next picking does not
  look into it again.
- **What the main agent found out is a page of 1,500 characters.** Which jobs come next, and how the last ones came
  out, was copied there by hand each round; the list and the records have it now. The page as it was is kept beside
  the state, as `<id>/page-before-list.md`, and the first picking puts the jobs that were noted on it on the list.
- **An iteration's state is kept in another shape, and an older gateway does not read it.** That is the ground for
  a list of jobs you can add to and put in order. Each iteration is taken over as the gateway starts, wherever it is:
  drafting, in the middle of a job, waiting for you, paused or ended. A job goes on from where it was; what the main
  agent was picking is picked again. The file as it was is kept beside the new one in `iterate/` in the gateway's
  configuration directory, as `<id>.json.v2` (`.v1` for one from 3.114.0 or before). A gateway that is rolled back leaves the new
  file alone and says so; to go on with the old one there, stop it and put that copy back as `<id>.json`. What has
  happened since is not in it.

### Added

- **The main agent can change an iteration's list while you talk with it.** Tell it what you want done and it is on the list
  (`iterate add`), in the order you want (`move`); it can cross off what an agent added (`decline`) and pause. What you
  added it cannot take away, and starting, going on, taking a job, the settings and deleting stay with you, on the page.
  Until now what you said was only noted for the next round.
- **A line over the message box says when going on in an iteration's main topic costs more**: over 80,000 tokens in it, and the
  cache expired. **Clear…** is beside it. Only for agents that tell when their cache expires, which is Claude.
- **`fleetherd iterate jobs` prints an iteration's list**, and `iterate jobs 12` all of one that is not over yet.
- **The record of a job has the files it changed**, for as long as the record is kept: open one that is done to see them.
  A job you added has the sentence you wrote as well, beside what was made of it, and the search finds it by that.
- **What every job has to keep to, and what every check has to do**, are two boxes in an iteration's settings. The
  first is given to the worker with every job and the second to the reviewer with every check, word for word, also when a
  job comes back and a new conversation begins, so nobody has to write it into each job.
- **Small things a check comes across are kept.** They were a line at the end of a verdict, and gone with the job.
  Each is a **candidate** on the iteration's list now, with the job it was found with, for you to cross off or for a later
  pick to take up. The worker is not told of them when a job is sent back. The same one is not listed twice, and the
  latest 50 are kept.
- **Settings saved in two windows do not go over each other.** The second to save is told that they were changed, and
  either takes them as they are or changes only what it had changed.

## [3.116.0] - 2026-12-24

### Added

- **Paste the link of a file into a message, and the agent gets the file.** In the web UI, **Copy link** on a file
  gives an address that only you can open: it is behind the page's login, so an agent that was sent one fetched a login
  page and went looking for another way. Now the file goes with the message as if you had attached it, in any topic,
  with its name shown under your message; what you typed is not changed. A link to a file the page no longer keeps (30
  days, the newest 200 files) stays a link, as does one in a `/btw` or in an answer to a question.

## [3.115.0] - 2026-12-24

### Added

- **An iteration says what it used.** `fleetherd iterate records <id> 12` has the tokens, the cost, the number of
  agents and of turns that job took, by agent and by step, and `iterate show <id>` the same for the whole
  iteration, with the day it is counted from. Until now nobody could tell what a job had cost, or which step of it.
  The numbers are what each agent reports: `-` where it reports none, "at least" where some turn is missing. Jobs
  from before this version have none. A gateway that is rolled back does not load an iteration this version has
  written; the files stay as they are for the next update.
- **The record of a job keeps what was asked, how long each step took and every reason it was sent back for.**
  Once you had taken a job, `fleetherd iterate records <id> 12` could no longer say what exactly it had been
  about, nor why it had been sent back. It now has the four parts of the job and what you told its worker word for
  word, each piece of work, check and merge from when to when, the one it was called off in included, every reason
  whole, and how long the job waited for you. Records of older versions are shown as before, without these.
- **The iteration's page shows both.** Every job under **Records**, and every one that waits for you under **Results**,
  has a line with how long it took, how many agents and turns, tokens and cost, and by itself how long it has waited
  for you. Tap a job under **Records** for all of its record: what was asked, each step from when to when and what it
  used, and every reason it was sent back for. Above them is what the whole iteration took, and since when that is
  counted. Until now all of this was only to be had from `fleetherd iterate records`. What you have open, the older
  jobs you went back to and your place on the page stay as they are while the iteration goes on.

### Changed

- **The agents of an iteration are told where they are.** The first message of each new conversation, whether it is
  to draft, pick, do or check, begins with the directory its agent has been put in and that there is no need to `cd`
  there. They were told where the project is and went there first, command after command. A reminder or a rework in
  the same conversation does not repeat it.

## [3.114.0] - 2026-12-24

### Added

- **A link in a conversation can be copied from a phone.** Hold a finger on one, whether a web address, a
  file the agent sent or another topic, and a sheet offers **Copy link** and **Open**. In the Android app
  nothing happened, and a file's name only opened its reading tab, which now has **Copy link** beside
  **Download**. On a computer, a right click on a link has **Copy link** at the top of the message menu,
  which had taken the place of the browser's own.
- **A web address in a message you sent is a link.** It was plain text; not a character of the message
  changes.

### Fixed

- **The skill editor keeps what you have not saved.** Refresh, Pin, a click on the same skill in the list,
  or a save you typed on during used to replace the text with what was read again. They now leave it alone,
  and opening another file or New file asks first. A SKILL.md changed elsewhere is still refused when you
  save.
- **A `conversations.json` that cannot be read is kept, not written over.** The gateway renames it to
  `conversations.json.damaged-<time>`, says in the log why it could not read it, and starts with the
  conversations it could read. Before, it started empty without a word and the next message replaced the
  file, so every topic began again with nothing to restore from. How to repair one:
  docs/conversation-history.md.
- **A `schedules.json` that cannot be read is kept, not written over.** The gateway renames it to
  `schedules.json.damaged-<time>`, says in the log why it could not read it and which tasks were lost, and
  starts with the tasks it could read. Before, it started with none, or without the ones it did not know,
  and the next change replaced the file for good; a restart later the lost tasks' run logs were deleted as
  well. They are now kept for as long as the copy is there. How to repair one: docs/scheduled-tasks.md.
- **A permission level changed after a `/reload` holds at once in conversations already open.** Any
  `/reload` cut open conversations off from later changes: an agent tightened to `ask` went on being
  approved without asking, though the settings page said `ask`, and one loosened to `full` went on asking. A
  level edited in config.yaml now applies on `/reload` the same way, the turn then running and conversations
  left on their old definition included.
- **A web address ends where the sentence goes on.** In `https://example.com/a，thanks` the link took in
  the comma and the words after it, and likewise a closing quote or bracket such as `”`, `」` or `）`, so it
  opened, and would now copy, an address that does not exist.
- **The log of a scheduled command is complete by the time its run is reported.** The gateway told of the
  run while the last of the output was still on its way to the file, so a log read right away could be empty.

## [3.113.0] - 2026-12-24

### Changed

- **The iterations that are on have a section of their own in the topic list.** They sat under Running,
  where the few topics somebody is waiting for got lost among them, and fell under Idle while they rested
  until the next round, though they go on by themselves. **Iterations** comes right under Running, which
  counts them no more, and holds the resting ones too. One that needs you is still at the top of the list;
  one that is paused, being drafted or ended stands where it stood.
- **A scheduled task's session that asks you something, waits for your go-ahead or failed is now in the
  topic list too.** It was only in Sessions on the right, behind an amber dot, and a failure did not even
  have the dot. It stands under **Needs your decision** or **Failed** with a clock in front of its title,
  is counted on the Topics button, the phone's menu and the page's title, and leaves the list once you have
  answered or read it; so does a question from a sub-agent it started. A task that keeps failing takes one
  row, its latest failure. **Next topic waiting for you** now goes to these failures as well. Finished
  results stay in Sessions, which lists everything as before.

## [3.112.0] - 2026-12-24

### Added

- **An iteration can put code in by itself, from the files and directories you list.** Until now only
  documents could, and every piece of code waited for a tap, so an iteration on something its checks can
  judge stood still whenever nobody was looking. **What goes in by itself** in its settings has a third
  choice for it. A job that changes one file anywhere else waits as before, and so does one while any of the
  project's checks fails. What agents go by and names that start with a dot always wait. The default has not
  changed.
- **When an agent asks you something, each option now says what choosing it means.** The agent wrote a
  line for every option, but the ACP SDK dropped it on the way in, so the question arrived as bare names.
  The web UI's card shows the line under each option and keeps it on the one you chose; chat platforms show
  it in the question's text.

### Changed

- **A scheduled command that fails now asks for you in the web UI.** Its topic goes under "Needs you" with
  the reason (`exit 1`, `timed out after 10m`) and is pushed, as a failed agent run's is; so does the alert
  topic of a run that was missed. Before, both sat grey among the runs that went well. `--notify nonzero`
  still posts every failure and asks only when the command never finished; `--notify never` does not ask.

### Fixed

- **Closing a tab of the web UI asks before it throws away something you have not saved.** The tab's ×, a
  middle click and Close Active Editor closed a file, skill, instruction file, scheduled task or iteration
  at once, and what you had typed was gone. They now ask first, saying which one; a tab with nothing unsaved
  still closes at once.
- **A message whose Send you left behind no longer goes out by itself.** In the web UI, switching topics
  cancels a Send that is waiting for a picture to be compressed, but coming back before the picture was
  ready sent it after all. It now stays in the box until you send it.
- **What a turn changed can still be opened after its directory was deleted on a remote host.** A
  sub-agent's git worktree is usually removed once its branch is merged, and from then on the turn's diff
  said that small files were too large, or did not open at all after a restart. The snapshots were never
  lost: git was being started in the directory that was gone.

## [3.111.0] - 2026-12-24

### Changed

- **A tap on an iteration in the list opens its page, with the results, the direction and the settings.**
  It opened the main topic, which the topic list shows anyway. The page comes up on **Results**, or on
  **Direction** while that is still being settled; one that is open already comes to the front as you left
  it. **Open its topic** has taken the place of **Results and settings** in the row's ⋯ menu, and the row
  is marked while the page or one of the iteration's topics is on screen. Enter and Space on a button in
  the row now press that button instead of the row.
- **Each job of an iteration has a topic of its own, with its check under it, and a card in the main
  topic.** The worker and the reviewer each had one topic for everything, so the talk of dozens of jobs
  piled up in one place. Now the list shows the job on hand and the ones that wait for you, nested like
  sub-agents; the others go off it, and their conversations stay in the history. One you have open or
  starred is not taken away. The card is one message that is kept up to date: how long the work took, why
  it was sent back, and whether it waits for you, went in, or came to nothing and why. **Watch it** opens
  the job on hand, and every job under **Results** and **Records** opens its topic, or its history once
  that is gone. No agent works in the topic of a finished job any more, because the next one has its copy
  of the project: what you write there goes to the main agent, and the topic says so. A job under way
  during the update is finished in the old topics, which then go.

### Fixed

- **A panel of the web UI that did not load says so and can be retried.** Settings, Skills, Files, the
  terminal and the other panels whose code is downloaded on first use stayed blank until the page was
  reloaded if that download failed. They now show a Retry button, and try again by themselves once the
  page is connected again.

## [3.110.1] - 2026-12-24

### Fixed

- **A short message can no longer freeze the gateway while the web UI draws it.** Deeply nested quotes, a
  table separator with a long run of spaces and a few similar inputs took seconds to render, and every
  topic, host and scheduled task waited for them; a line of thousands of `>` was never sent at all. They
  render in milliseconds now. Quotes are framed up to 32 levels deep; below that a `>` is shown as text.
- **The gateway's memory no longer grows with every refresh of a message in the web UI.** Each topic kept
  the full text of its last 300 message updates for pages that reconnect. It now keeps only which messages
  changed and sends their current text: about 0.15 MB for a busy topic that used to take 3.7 MB.

## [3.110.0] - 2026-12-24

### Changed

- **An iteration's project directory and agents are chosen the way a new topic's are.** The directory
  opens as folders to click through, with the way up, a refresh and the A–Z bar; each of the three
  agents is one line that says who it is, or whom it follows, and opens into the same cards, with the
  badge, the model and the mark of a machine that is offline. They were a text field and plain
  drop-down lists, which showed an id and nothing else. A path can still be typed or pasted, and what
  can be chosen is unchanged.
- **An iteration's main agent now writes its status page with a command, and no longer over what you
  changed there.** `fleetherd iterate page` shows the page or replaces it whole, and says at once whether
  it was saved: too long, empty, or changed by you since the agent last saw it, and nothing is written;
  in the last case it is given your version to work in. Until now it edited a file by its path, a page
  that was too long came up a turn later, and an edit of yours made in between was lost without a word.
  `fleetherd iterate records` lists the jobs so far, and `iterate records 12` tells everything about one;
  `records.md` is no longer written. Both work from any conversation with the iteration's id. The agent
  doing the job is no longer shown the direction, the status page or the records by these commands,
  because you may have written there what only the reviewer is to go by. An agent that cannot run
  commands puts the page in a block at the end of its reply.

### Fixed

- **Saving an iteration's status page or direction no longer goes over what was written there while you
  typed.** The page reads the iteration again every few seconds, and a save went by the version read
  last instead of the one your text started from, so whatever the main agent, or you on another device,
  had written in between was replaced without a word. You are now asked: take theirs, or keep yours.

## [3.109.0] - 2026-12-24

### Added

- **Iterations: point three agents at a project and it keeps getting better, job by job.** The main
  agent finds what is most worth doing and writes it up, a second does it in a copy of the project, and
  a third uses the result like a user would and leaves a recording, screenshots or command output as
  proof; without proof a job does not pass. The gateway wakes them, clears their conversations between
  jobs, and merges. Documentation goes in by itself, except what agents go by, such as `AGENTS.md` and
  the pages it names; that and the rest waits for your **Accept**. You steer it by writing in its topic
  or editing one page. It sums up once a day, and notifies you only when it has a question or cannot go
  on. **Iterations** on the web UI's right activity bar; which agents take the three parts is on the
  settings page and in `iterate:` in config.yaml. Pressing Start is the yes for those three agents, so
  their jobs start without a card each. They run as the same user as your other agents, so read
  [what it does not stop](docs/iterations.md#what-it-does-not-stop) before giving it a project.
- **`fleetherd iterate list` and `iterate show`** tell any agent how the iterations stand. The rest of
  `iterate` is how the three agents hand in their part; no command sets up, starts or changes one.

## [3.108.0] - 2026-12-23

### Changed

- **The bundled Claude adapter is now `claude-agent-acp` 0.119.2 (from 0.81).** This is the one the
  gateway uses on its own machine; a host keeps the one installed there, and both work. What changes
  with it: new sessions start in Claude Code's Auto mode unless the agent has `permissions`. A session
  over 200,000 tokens left idle for about 54 minutes is compacted by the adapter: that is on by
  default, and `"idleCompaction": false` in Claude Code's own `settings.json` turns it off. After
  each turn Claude Code sends one more request, to guess your next message. And a background Monitor
  can no longer be stopped from the topic. See
  [docs/agents.md](docs/agents.md#claude-code-claude).

### Fixed

- **A topic reads Running while its agent thinks about a background task that just ended.** When a
  command or a subagent finishes after the turn, Claude goes on by itself, but the topic showed as idle
  until its first word, as if it had stopped. It now shows as running from that moment, with **Stop**
  there and working, and goes back to idle when the agent is done. With an older Claude adapter, which
  does not say when it starts, that is until it answers, or for a minute at most. Chat platforms show
  their typing indicator meanwhile. A device is not notified again when the agent had nothing to say.

## [3.107.1] - 2026-12-23

### Fixed

- **A subagent whose start the gateway missed is known to run as soon as it runs a tool.** One started
  under 3.104.0 or before and handed over by the updates since was on no list: from 3.107.0 it read
  **Interrupted** while it worked, and the gateway could still end it as idle or hung.

## [3.107.0] - 2026-12-23

### Fixed

- **A subagent that is gone no longer reads Running.** The page took a subagent's card without an end
  for one at work, so whenever the gateway or the agent's process stopped before that end was written —
  a restart, a crash, an agent that was replaced — the row went on spinning for good. A subagent now
  reads **Running** only while the gateway counts it as running, and otherwise says how it ended, or
  **Interrupted** when nobody knows. Rows left spinning by earlier versions change with it.
- **A subagent still at work when its turn ends is no longer marked done.** Its card took a ✓ with the
  turn, on chat platforms too. It now gets one when it ends, and on a chat platform none if that is
  after the turn.

## [3.106.0] - 2026-12-23

### Fixed

- **An answer to a message sent while Claude reports on background work no longer arrives as a
  background update.** If that answer took more than 30 seconds to begin, the turn had already ended
  without it. This was a workaround for an adapter bug fixed in 0.97; it is now used with older
  adapters only.
- **An agent that has started working by itself is not stopped as idle.** When a task that ran for more
  than an hour finished, the agent could be ended just as it began to answer. The same went for
  **Close idle** and `/reload`, and for an agent whose configuration changed just before an update.
  Newer adapters say when the agent starts; the gateway goes by that, and no longer shows it as one
  more background task beside the one it answers.
- **A subagent set going again shows as running with newer Claude adapters too.** Its row and its card
  kept the ✓ or ✗ of the run before while it worked. They go back to running, and stay the same ones
  after its agent was started again.
- **`/rewind` waits for a subagent that still runs**, as a reload does since 3.105.0: rewinding starts
  the agent anew, which ended it.
- **An agent whose configuration changed now does finish what it is on when an update comes.** 3.105.0
  said so, but the new process dropped what it needed to know while reading what the old one left, so
  the turn and its subagents were still cut off. Updating from 3.105.0 or 3.105.1 is covered.
- **Stopping a background task with a newer adapter leaves no stray "Task stopped by user" message.**
  The task's own row already says it was stopped.

## [3.105.1] - 2026-12-23

### Fixed

- **3.105.0 reaches hosts as this version.** Two of its tests failed whenever they ran between 08:00 and
  11:00 UTC, so its image was published but never became `latest`. The gateway is the same.

## [3.105.0] - 2026-12-23

### Fixed

- **The gateway no longer ends Claude Code's subagents while they work.** Claude's adapter does not list
  subagents among an agent's background tasks, and that list was all the gateway looked at before it
  stopped an agent. A config reload took a session whose subagent was at work for idle and stopped it,
  and a turn waiting on a quiet subagent could be ended as answered or as hung. Subagents are now on
  that list, from their start (or the message that set them going again) to their end, and a reload,
  the idle timeout, a restart and both of those checks leave an agent alone while one runs. A topic
  whose subagents go on after the turn shows as **monitoring**, and a subagent's row in the bar says how
  long it has run.
- **An update no longer cuts off a turn because the agent's configuration changed while it ran.** A
  reload waits for the turn before it restarts the agent, but an update after that reload stopped the
  agent at once, its subagents with it. The new gateway now takes it back, lets it finish, and restarts
  it on the new configuration afterwards. An idle agent restarts right away, as before, and so does
  one whose harness, host or relay changed. This applies from the update after this one.

## [3.104.0] - 2026-12-23

### Added

- **Hosts can run a newer Claude adapter.** A host uses whatever `claude-agent-acp` is installed on
  it, and the gateway only understood 0.81: from 0.82 on the `/goal` banner never appeared and a
  compaction lost its before and after sizes, and in Auto mode a subagent's own call was drawn as an
  extra `Task` row. The gateway now reads both. From 0.101 on, new sessions start in Claude Code's Auto
  mode, which may refuse commands behind a relay; write `permissions: auto` to keep full access.
  See [docs/agents.md](docs/agents.md#claude-code-claude), also for turning off the request that guesses
  your next message.
- **When Claude compacts a session you left idle, the topic says so and stays where it is.** Newer
  adapters do this by themselves shortly before the prompt cache expires. The line now reads "Context
  compacted while idle: 260k → 3k". It is not counted as unread and does not move the topic up the
  list, which any compaction did until now, and it does not set the meter's mark, since it happens at
  any size. If the agent is ended halfway, the line says the compaction was cancelled instead of
  reading **Compacting the context…** for good.

### Fixed

- **A message with many attachments no longer cuts the connection to a newer Claude adapter.** Pictures
  and files could add up to 47 MB in one message, and newer versions close the connection at 32 MB, so
  the turn failed. Text, pictures and files now share a limit of 22 MB; what does not fit is still
  saved and given to the agent by path, and the log names it. That also covers files over 10 MB, which
  were left out of the message without a word.
- **"No need to tell me 开工" is no longer read as waiting for your word.** With `decide` words set, a
  reply saying 不用跟我说开工, 无需你回个开工 or 别再跟我说开工 put its topic under **Needs your
  decision**: the check looked for the negation right before the verb, and a word or two between them
  hid it.

## [3.103.2] - 2026-12-23

### Fixed

- **An update no longer waits for, or cuts off, a topic you came back to after an hour.** On a host, a
  turn in progress carries on through a gateway restart, except in a topic whose agent had been
  stopped once, for being idle or by `/kill`: there the restart waited for the turn, up to half an
  hour, and then ended it. The session was marked as ended when its agent was stopped, and the mark
  stayed when the next message started the agent again. It also dropped a `/btw` waiting for the turn
  to end, and kept the topic's turns from refreshing its quota and, on agy, its context reading. The
  restart that installs this version is still done by the old one.

## [3.103.1] - 2026-12-23

### Fixed

- **3.103.0 never became `:latest`; this is the same gateway.** A test still looked for the phone rule
  that hides the token counts in its old wording, so the release was held back.

## [3.103.0] - 2026-12-23

### Added

- **The chat says when the agent compacts its context.** `claude` and `codex` replace the earlier
  conversation with a summary when it grows too large, and nothing told you: the context reading fell
  from 369k to 17k, and it looked as if something had been lost. A line now marks the point, on every
  platform, first while it runs and then when it is done; for `claude` with the size before and after.
- **The web UI's context meter shows where `claude` compacts, and how far that is.** Claude Code
  picks the point for each model, and it can be far below the window: one with 1M compacted at 369k,
  which the reading `323k/1M` did not suggest. Once an agent has compacted by itself on a model, the
  meter marks that point for it, and from 80% of the way there the strip adds how much is left. The total stays the model's window. See
  [docs/web-ui.md](docs/web-ui.md).

## [3.102.0] - 2026-12-23

### Added

- **A topic whose agent waits for your go-ahead stays on top until you answer it.** A reply that ends
  with "say *go* and I start" left **Needs you** as soon as it was read, so proposals were hunted for
  or forgotten. List your words in `platforms.<id>.decide` (empty by default, which is off): such a
  topic now has a section of its own, and a card under the reply sends a word in one tap, puts it
  aside, or goes to the next one waiting. See [docs/web-ui.md](docs/web-ui.md).
- **The file window's bookmarks are in sight, and its entries have menus.** Bookmarks existed behind a
  small star nobody found. They now have a section above the tree and a group in **Starred**, and hold
  files as well as folders. Right-click, the menu key, `…` or a long press opens an entry's menu, which
  brings back rename and delete (lost in the workbench redesign) and adds new topic here, upload and
  download. An upload takes files up to 25 MiB on every machine and never replaces one unless you say
  so; on a host, one over 8 MiB cannot replace a file at all.
- **Scheduled tasks that are over no longer pile up in the list.** Every one-time task and background
  command stayed there for good, so most of what `schedule list` printed was long finished. A day
  after a task ends it is now archived: `list` leaves it out and says how many there are,
  `list --archived [n]` and the web UI's **Archived** group show them, and `show`, `log` and `rm` take
  their ids as before. An archived task cannot be run again. The archive keeps tasks and their logs
  for 180 days, up to 200 MB.

### Changed

- **Needs you is three sections: your decision, failed, finished to read.** It put a question the
  agent is blocked on beside replies that only wait to be read. The badges now count the first two, so
  a number means something is blocked, and a notification says what is asked and opens the topic there.

### Fixed

- **A permission request shows its whole command**, wrapped, and **Always allow** is no longer a main
  button. A long command was cut, so it could be approved without being read.
- **A root of the file window can no longer be deleted by asking for its path with a slash at the
  end.** Spelled that way it was not recognised as a root, and an empty one inside another went.
- **Lifting the finger after a long press in the topic list no longer picks from the menu that came up
  under it**, and a right-click menu opens at the pointer instead of to its left, over the bar there.
- **A scheduled run that waits for you is marked as soon as the page opens.** The dot on **Sessions**
  came only once that list had been opened, so a question or a proposal from a task waited unseen.
- **A task's `alerts` topic says so when scheduled sessions are grouped by task.** It read as one more
  run, with a date for its name.
- **`task-read --reply` finds the reply after a restart.** A background command that ended while a
  sub-agent was still at work counts as a turn of its own, and as the later one, so the read came back
  empty although the answer was there. It now takes the turn that ended last.
- **Deleting a scheduled task deletes its run logs too.** They stayed on disk, with nothing left that
  could read them.
- **A paused task whose 24 hours ran out reads as expired.** It went on reading as paused, though
  resuming it could only answer that it had expired.

## [3.101.0] - 2026-12-23

### Changed

- **A message sent from the web UI reaches the agent at once.** Every message waited 1.5 s in case it
  was one part of a longer one, which only chat apps split; the page always sends the whole of it.
  Platforms now say so (`wholeMessages`): the web UI does, the others wait as before.
- **`:latest` moves only to a version whose tests passed.** A release pushes `main` and its tag
  together, so the image tag deployments pull used to move about two minutes before CI and the
  browser tests had answered, and five of 24 releases in ten days reached it red. It now waits for
  both on the released commit and otherwise stays at the previous version; the Release and the
  `X.Y.Z` image still come out at once. The helper for hosts is built with a pinned Go, so a new
  compiler no longer replaces it, and stops every agent there, without a change of its own.
- **A scheduled command runs on the gateway's own machine only for a person or an agent that runs
  there.** `schedule add --bash … --host gateway` gave an agent on any host, and any program on the
  external MCP entrance, a shell beside the gateway's config and keys. From elsewhere it is now
  refused, for `add` and `edit` alike, and the answer says what to use instead; tasks that run on an
  agent's own machine are untouched. A command that does run there no longer gets the variables the
  gateway takes its secrets from (`.env`, and every `${VAR}` in the config).
- **AGENTS.md reaches every coding agent whole.** At 61 KB, a `connect` agent got only a note that it
  was too large, and Codex cut it at 32 KiB without a word. It is now under 20 KB, held there by a
  test, with the detail in `docs/security-invariants.md`, `docs/releasing.md`, `docs/legacy-name.md`
  and the module READMEs.

### Fixed

- **A scheduled task on the web UI no longer loses what it has to say.** `web:main` and a deleted topic
  take no messages, so results and failures sent there vanished while the run read `ok`. Each result
  now opens a topic, a failure goes to the task's own `⏰ <name> · alerts` topic, and a run nobody could
  be told about says so in its record.
- **Agents see the names of the library's skills again.** Past 40 skills the list became a count per
  category, and sessions opening one by name fell from 25% to 1%. It now names up to 80, the most used
  first, and says how many more there are; the bundled skill's description names as many as fit.
- **A sub-agent's worktree is not cleaned up while it holds the only copy of something.** A report in
  an ignored directory, commits on a detached HEAD, or the output of a job still running went with it.
  It now stays, and `fleetherd tasks` says why.
- **A topic list that cannot be read no longer deletes every transcript and upload.** The gateway took
  an unreadable list for an empty one, and at that start cleared away whatever it did not name. The
  file is now set aside as `.damaged-<time>`, topics come back from their transcripts (without their
  stars, parents and full titles), nothing is cleared away until that file is gone, and the list is
  written by rename, so a full disk or a kill cannot leave half of it. Repairing one by hand is in
  [docs/web-ui.md](docs/web-ui.md).
- **Coming back to the page no longer reopens the event stream dozens of times a second.** What was
  missed while away is replayed with a message's edits folded into one event, and the page took the
  numbers that skips for events it had lost, so it asked for the same replay again, for ever.
- **A topic behind a file or settings tab is not marked read when its agent finishes.** It was cleared
  from **Needs you** without anybody having seen the answer.
- **A connect agent that came back unable to start no longer passes off half a reply as done.** When
  it answered the redial but failed to start (an error, or nothing within 30 s), the turn was
  recorded as finished, because a failed start set the same flag as a `/stop`. It now fails, keeps
  what was written, and offers Reconnect and Resend.
- **`/stop` before the agent has your message keeps it.** Pressed while the agent was still starting,
  it lost the message under an answer saying the reply had got that far. The answer now quotes the
  message, which goes in with your next one; a slash command is dropped, and the answer says so.

### Security

- **Bot tokens and other secrets no longer show up in the gateway's log, or in errors agents read.**
  HTTP clients put the whole URL in an error, and Telegram's carries the token. Values the config takes
  from the environment or `.env`, and credentials in URLs, now print as `***`; hosts, paths and numbers
  stay readable. A token that was already logged is still in the old log: rotate it, or delete the file.

## [3.100.2] - 2026-12-23

### Fixed

- **A built-in subagent the agent sets going again shows as running.** When Claude Code continues a
  subagent that had ended — one cut off by a rate limit, say — its adapter reports nothing of the new
  run until it is over, so the bar above the status line went on saying everything had ended while
  the subagents worked for hours. The gateway now reads the resume off the message that causes it:
  the subagent goes back to **Running** at once, on its own row where that is still known, and is
  marked done when it ends. Its individual tool calls are still not listed, since the adapter drops
  them. A chat platform gets the same as one line, `↳ {name}`, that takes its ✓ at the end.
- **A subagent still running when the gateway restarts is marked done when it ends.** The next
  gateway process no longer knew it, so its row could stay on **Running** for good.

## [3.100.1] - 2026-12-21

### Fixed

- **A sub-agent's parent is not woken while the sub-agent's background work still runs.** A part
  that ended its turn with "restarted the batch in the background, it wakes me when done" was
  reported at once, so its parent was woken twice in an afternoon only to answer "progress noted",
  while the web UI already showed that sub-agent as running. Such an end is now held until the work
  wakes the sub-agent and that turn ends, or until the work ends without waking it. Background work
  is what the web UI counts: a scheduled command posting into the sub-agent's topic, or its
  harness's own background tasks. After 30 minutes the end goes anyway, saying the work is still
  running, so a parent is never left with nothing for longer than that. A failure or a question
  still goes at once, and parts in the same batch wait with it. The hold is kept in memory: after
  a gateway restart, the end waits for the work to wake the sub-agent.

## [3.100.0] - 2026-12-21

### Changed

- **The web UI's model switch says what each model is for.** An agent can describe each model it
  offers (ACP's option `description`), and the switch now shows that under the model, after its
  display name, and finds it when you filter. Until now the description was dropped on the way to
  the page, so an agent that wanted its models' purpose on screen had to put it in the display name
  — which is what the status line names as the running model, and it then read "Deeper analysis"
  instead of the model.

## [3.99.0] - 2026-12-21

### Fixed

- **A sub-agent woken by its own background command reports how that turn ended.** A part that put
  the rest of its job behind `fleetherd schedule background` ended its turn with "started in the
  background", and its parent was told exactly that. The turns the command woke it into — an
  hour-long training run finished, evaluated and written up — were nobody's news, and the parent
  sat idle until the person asked it to go on. A turn a one-shot waking command (`schedule
  background`, or `--at … --wake` in the sub-agent's own topic) wakes now ends with the parent
  told, like a turn the person or an update card starts there. A recurring task's wakes stay the
  sub-agent's own, or a monitor would wake its parent on every run.
- **The topic that opened a sub-agent shows as running while that sub-agent waits on background
  work.** The web UI's list counted only turns below a topic, so a part waiting on a command it
  started pulsed in its own row while the conversation that handed it the job read as idle. Stop
  still reaches only turns: it cannot end a scheduled command.

### Changed

- **The Scheduled sessions list puts what needs you and what is still going first.** Like the topic
  list, runs with a question, a failure or a result you have not opened are listed under **Needs
  you**, and runs still going under **Running**, above the task or day groups, which keep the rest
  under **Idle**. A low-priority task's run is lifted only for a question or a failure: its routine
  results are what the fold is for.

## [3.98.0] - 2026-12-21

### Fixed

- **Every topic on an agent shows the same quota, and a long turn keeps it current.** Each session
  kept a copy of its agent's quota and refreshed only its own, at its own turn boundaries: a reading
  taken for a new topic never reached the older ones on the same agent, which went on showing
  their last figure until their next turn, and a turn running for hours was read once at its start
  — past the window's reset its countdown sat at `<1m` on the old percentage. A reading is now the
  agent's: whichever topic's turn took it, every topic on the agent shows it at once, and so does a
  `/usage` someone ran. While a turn runs on an agent it is read every 10–20 minutes (at random),
  never sooner than its source allows (claude's relay probe: 8–12 minutes); an agent nobody is
  using is still never read. A window past its reset shows as `100% (refilled)` until the next
  reading, which is taken half a minute after the reset if a turn is running then — an idle claude
  is not probed for it, since that would open its next five-hour window early. A multi-account agent
  still shows each topic its own account's pools. Hovering a pool shows when it was read.

## [3.97.0] - 2026-12-21

### Changed

- **The web UI keeps busy topics current without opening them, and enters them without a
  reconnect.** With seven or eight agents working at once on a link far from the gateway, every
  switch reopened the event stream for the topic chosen, and a topic mid-turn was never fetched
  ahead (its row moves with every edit, so it never "settled"): entering one waited on a round trip
  and a sync. The one stream the page already had now also follows the topics running, waiting on
  the person, or recently active — up to the daemon's 16 together with the open panes, panes first —
  as soon as the page holds a copy of this run to resume each one from; a running topic it has no
  copy of is fetched once for that. Their events go to the copy, not the screen (no unread count
  bumped per streamed edit, no list repaint per edit, no `topic.message` / `topic.turnEnd` for
  plugins, no settings page taken from them), and entering one paints that copy and resumes there,
  with no stream closed or opened. Those copies reach IndexedDB at a turn's end, every ten seconds
  while the tab is visible, and on hide, so a second tab does not write every reply too. The stream
  is reopened only when the set of topics changes, a second after the last change.
- **A dropped event stream is reopened by the page, from where each topic got to.** The browser's own
  retry reopened the URL the stream started with, so a stream following many topics for a while came
  back to a full sync of each; and a fresh start of the page's own topic no longer throws away the
  other topics' resume points.
- **The transcript cache keeps 200 topics** (was 100), the daemon's default `maxTopics`, and twenty
  in memory (was eight).
- **The page's script and stylesheet are compressed once per process**, gzip on first use and brotli
  for browsers that take it once it is ready (18% smaller), instead of a `gzipSync` on the event loop
  for every request.

### Fixed

- **Saving the copy of a topic no pane showed could store the main pane's transcript under its id.**
  Nothing reached that path while the stream carried only open topics; it would have with the
  above, and the page-wide state is now read only for the main pane's own topic.
- **The task page's model field lists the agent's models, and a display name is taken for an id.**
  The field was free text asking for a model id, while the page shows models only by their display
  names, so typing what it showed (`Deepseek-V4.1-Flash` for `deepseek-v4.1-flash`) was refused with
  a 400. Clicking into the field now asks the agent for its list — `GET /api/models?agent=`, the
  model switch's route for an agent instead of a topic, which starts a session of that agent the way
  `task-agents` does, so not before — and offers each id with its name. And a model given to
  `schedule add`/`edit` or `task-new` by its display name, in any case, is resolved the way `/model`
  resolves one and stored as the id; `/model` itself now takes a whole name in any case even where it
  is part of another (`Deepseek-V4.1-Flash` beside `Deepseek-V4.1-Flash (SG)`) instead of asking which.
- **A task the gateway will not save says why on its page.** Every refusal there — a model the agent
  does not offer, a directory missing on its machine — read "Could not reach the daemon: POST
  /api/schedules/edit failed (400)": the page's request helper threw on any 4xx before the sentence
  in its body was read. It now keeps that body, and the task page shows the gateway's own words.

## [3.96.1] - 2026-12-19

### Security

- **fleetherd-remote is built with a supported Go.** CI installed the Go that `remote/go.mod`'s
  `go 1.22` line names, 1.22.12, long out of support: the helper in 3.96.0 carries 70
  standard-library vulnerabilities that govulncheck finds reachable. CI now builds with the current
  stable Go. Nothing in `remote/` changed, but the binary did, and its hash is the version a host
  installs it under: the first release with this replaces the helper on every host, which stops
  every agent there once, though `git diff -- remote/` shows nothing.
- **Dependencies with published advisories are updated within their major versions** — undici,
  ws, the MCP SDK and hono under the Agent SDK, body-parser, proxy-addr, cross-spawn and others:
  `npm audit --omit=dev` went from 37 findings (2 critical, 14 high) to 23 (no critical). The
  Discord adapter stays where it was: its next patch wants a newer `@satorijs/core` than the one
  pinned for Slack, and would have installed a second copy of it.
- **zod 4, and one zod in the whole tree.** The memory-exhaustion advisory against zod
  (GHSA-mrhx-c7xc-m3w5) is fixed only in 4.6.6, so the config, IPC and web UI schemas move to
  zod 4, and `overrides` puts the copies pinned by claude-agent-acp (4.6.5) and koa-body (3.x) on
  the same 4.6.7. Configs parse exactly as before — every example in `docs/` and one per platform
  and harness give the same result under both — but a config error now reads in zod 4's words: a
  missing field says `Invalid input: expected string, received undefined` where it said
  `Required`. No high or critical advisory is left in the runtime dependencies.

## [3.96.0] - 2026-12-19

### Changed

- **A scheduled bash command running on a host no longer holds a restart.** An update waited for
  every scheduled bash run, wherever it ran, even though the docs said only the gateway's own
  machine's: in two weeks, ten restarts sat behind one for up to ten minutes, and the one cut short
  with `--force` — a `schedule background` command eleven minutes into its two hours — lost its
  output and never woke the agent waiting on it. A command on a host never needed the gateway to keep going:
  the host times it and keeps its output. Now the restart leaves it running there like an agent's
  turn, and the next gateway posts its exit code and output and wakes the agent as usual; `--force`
  no longer cuts it off either. If the next gateway is not back within 15 minutes, or the release
  replaced the helper on that host, the command is gone — and the run is then recorded as
  interrupted and still wakes the agent waiting on it, instead of disappearing. A command on the
  gateway's own machine ends with the process, so a restart still waits for it. The first update to
  this version still waits as before: it is the stopping gateway that hands the runs over.

## [3.95.0] - 2026-12-18

### Added

- **`schedule background`: a long command run now, with the agent woken when it ends.** A waking
  bash task already let an agent hand a command to the gateway and hear back, but it had to know to
  put `--at +1s`, `--wake` and a longer `--timeout` together, so in practice it reached for its own
  background process and polled it — on a web agent, through a connection that kills the process
  when it drops — unless someone told it otherwise. Now `fleetherd schedule background --bash …` (the
  `schedule` tool's `background` action, first in its list and its description) is that one thing,
  with an hour's timeout unless given.
- **A scheduled command running for a conversation shows in it.** The web UI drew nothing in the
  topic while such a run went: the agent had ended its turn, and only the hidden **Scheduled** panel
  knew. Now the run is a row in the topic's background tasks, beside a `claude` agent's own — its
  name, how long it has run and its time limit, and **Stop**, which ends it without posting or
  waking anyone — and the topic counts as running in the sidebar. `schedule list` and `show` have a
  `running` column, and `schedule log` says a run is going instead of that there are no runs yet.
  The **Scheduled** list keeps one-time background commands in a folded group of their own.

### Fixed

- Opening a background task that has no output file no longer asks the gateway for one.

## [3.94.1] - 2026-12-18

### Fixed

- **A new web UI topic getting its id no longer redraws the page under you.** 3.94.0 opens a new
  topic in the background, but when the gateway answered, the page switched to the topic as if you
  had picked it: the agent list and folders were drawn again (a click on them landed on nothing, a
  folder being listed was lost), the status bar flashed *connecting*, a menu you had opened closed,
  a tab you had moved to was brought back behind the new topic, the topic list was rebuilt (a tap on
  any row could be lost), and on a computer the cursor was moved into the message box — so the rest
  of what you were typing in the topic search went into the message instead. Now the page only
  records the id: nothing on screen changes, focus and what you type stay where they are, and the
  list keeps every row that did not change.

## [3.94.0] - 2026-12-18

### Changed

- **A new web UI topic is in the list the moment you press +, and you can have several.** 3.92.0
  made + ask nothing by keeping the new topic a draft until its first message, but that draft had no
  row — the list did not show the topic you had just started — and there was only ever one: its agent
  and folder were forgotten as soon as you looked at another topic. Now + still waits on nothing, the
  row appears at once, and the topic is opened on the gateway in the background; an agent or folder
  picked before it is open goes to it before anything else does, and a message sent by then goes out
  as soon as it exists. Each new topic keeps its own text, agent and folder — the agent and folder on
  the gateway, the text in the browser — so several can be started side by side. One the gateway
  could not open says so on its row, and is tried again by the next send or a tap on the row, or
  thrown away with **Discard**. A new topic left with nothing in it is deleted, so + still leaves no
  empty topics behind, and an untitled topic's row now names the folder it will work in. The topic
  arriving changes nothing you are doing: a phone's drawer stays open and the box keeps its focus.

## [3.93.1] - 2026-12-17

### Fixed

- **A new topic's launcher on a phone has the page's corners again.** 3.89.1 drew the agent chips
  as pills (18px radius) and the agent and folder cards at 12px, rounder than anything else in the
  workbench; they now take the card radius the desktop already uses. The agent tag and refresh
  button in those cards' headers had radii of their own (9px, 6px) on every width, and now take the
  control radius of the buttons beside them.

## [3.93.0] - 2026-12-17

### Added

- **Scheduled tasks have a priority, and the web UI's Sessions list is grouped by task.** With a
  dozen tasks opening some fifteen topics a day, Sessions was one long list per day with every task
  mixed in, each row's second line the same agent and folder, and the runs that matter lost among
  log-only ones. Now each task is one folded group — its name, how many runs, when the latest ran
  and the first line of what it came to — ordered by `--priority <n>` (any whole number, default 0;
  also on the task's form, card and `list`) and then by the latest run. Tasks below a threshold
  fold into one **Low priority** group at the bottom; the threshold is per browser, on the settings
  page (default: below 0). **By day** beside the search keeps the old list, in the same priority
  order within a day and with the run's conclusion in place of the folder. The Tasks list can sort by
  priority too.

## [3.92.0] - 2026-12-17

### Changed

- **+ in the web UI asks the gateway for nothing.** 3.91.0 drew the launcher from what the page had,
  but still opened the topic at once and then rebuilt the view and its stream around it — another
  round trip, a phone over a tunnel's slowest. A new topic is now a draft until it is used: drawn
  from the page's copy, with no row in the list, and opened with the agent and folder picked by its
  first message (shown at once, sent as soon as the topic exists), or when a status switch needs
  its session. A draft left without a message leaves no empty topic behind, and what was typed in it
  is there at the next **+**.
- **The agents and folders a new topic offers come from one snapshot, refreshed hourly by an open
  page.** The page asks the gateway for it (`GET /api/launch`) when its copy is an hour old, and only
  while someone has it open; the gateway lists every agent's starting folder at most once an hour
  however many pages ask, and never while none is open. A `/reload` sends open pages the new agent
  list at once. Every folder listed is kept across a reload, so only a folder never seen is fetched
  when entered; the agent card's refresh lists everything again now.

### Fixed

- **A topic tab kept the title of the topic it showed before** when the same editor was opened on
  another topic and nothing else redrew the tab strip — visible on a new topic, which said the old
  title until its first message.

## [3.91.0] - 2026-12-17

### Changed

- **A new web UI topic opens at once.** **+** waited for the gateway to open the topic behind
  placeholder blocks, and every launcher then listed its agent's folders again, so a new topic
  never appeared instantly — worse on a phone over a tunnel. The page now keeps the agent list and
  the folders it has listed (the agents and each agent's starting folder across a reload too), draws
  the launcher from them the moment **+** is pressed, and carries what is picked or typed in that
  moment into the topic once the gateway has opened it. Nothing is listed again on its own: the
  agent card's new refresh button fetches the agent list again (`GET /api/topics/agents`) and forgets
  every folder, and the folder card's refreshes its folder as before.
- **The agent list is a card, like the folder browser below it.** It has the same header — a
  title, the current agent, refresh, and **Change** once folded — in place of the centred heading
  and the separate summary bar.

## [3.90.0] - 2026-12-16

### Added

- **Configurable Web UI topic ceiling (`platforms.<id>.maxTopics`).** The topic limit was
  hardcoded at 200, which busy gateways with sub-agents and scheduled sessions filled in a few
  days. Operators can now raise or lower it per Web UI instance (10–2000, default 200); batch
  close/kill request validation follows the configurable upper bound.

## [3.89.4] - 2026-12-15

### Fixed

- **A sub-agent that hands work to sub-agents of its own reports the result upward.** Its parent
  heard only of the turns it handed out, so a part that went on in the turns its own parts' news
  woke it into finished without anyone above being told: on 2026-12-15 a novel's chapter
  coordinators each ran writing, two reviews and a rewrite through sub-agents of their own, and the
  conversation above heard only that the writer had been proposed — the person had to tell it every
  chapter was done. A turn an update card wakes in a sub-agent's topic is now its parent's news too.

### Changed

- **`/setting delegation first` and `off` reach the sub-agents a conversation opens.** Until now a
  sub-agent's own topic asked every time whatever the tier, so a three-level tree (a coordinator per
  part, handing out its own writing and reviews) put a card in every coordinator's topic even with
  confirmation off. The relaxed tiers now apply in the person's conversation and the sub-agents it
  opens; a sub-agent of a sub-agent still asks every time, so a chain of agents still stops at a
  tap. Under `first`, a confirmation now holds for the whole tree: an agent confirmed at the top, or
  in any sub-agent topic under it, starts at once anywhere in that tree.

## [3.89.3] - 2026-12-15

### Fixed

- **An agent that started sub-agents is told about them across a restart.** Since 3.88.0 a
  sub-agent's turn goes on through an update, but what its parent was owed did not: which turns it
  was waiting to hear about lived only in the stopping process, so the turn ended in the next one
  and nobody was told — on 2026-12-15, five sub-agents finished after two updates and their parents
  sat waiting until the person asked them. The stopping gateway now hands that over with its agents:
  which sub-agent turns a parent is owed, a batch started together (which still reports together,
  with what is left of its wait), an update waiting for the parent to finish its own turn or for its
  usage limit to lift (sent by the next gateway), what the person wrote in a sub-agent's topic and
  no update has carried yet, and which results the parent already read. A crash still loses it.
  Which agents the person confirmed under `delegation.confirm: first` is not carried: a restart asks
  again, as before.

## [3.89.2] - 2026-12-15

### Fixed

- **A connect agent's turn cut off by a restart is picked up again by itself, as 3.88.0 said it
  would be.** After every update the gateway posted "the gateway restarted before this turn finished"
  with a Reconnect button in each such conversation instead, and the turn waited there until someone
  opened the topic and tapped it — on 2026-12-15, five at once. The new process looked for where to
  pick the turn up only among the conversations it had already run a turn in, which right after a
  start is none of them; it now also reads where the conversation last wrote, as the notice beside it
  already did.

## [3.89.1] - 2026-12-15

### Changed

- **A new topic's agent list on a phone is chips that wrap, not a card per line.** Each agent took
  two lines across the whole screen, so eighteen agents on four machines made a list 1255px long —
  a screen and a half to scroll past before the folder or the first message. Each is now one chip:
  a dot in the harness's colour, the id and the model, with the tick on the one that answers; the
  same eighteen take 440px. What it is (Claude Code, a custom agent's command) moves to the
  tooltip. On every width, an id no longer repeats the `@machine` its heading already names, and a
  custom agent with no command no longer has its id printed a second time where its kind would be.

## [3.89.0] - 2026-12-14

### Changed

- **An update restarts the gateway at once: nothing an agent on a host is doing makes it wait.**
  3.88.0 handed a turn in progress over, but a restart still waited whenever anything around that
  turn could not cross — and on 2026-12-14 it waited eight minutes for two such things, until it was
  cut short by hand: a message the person had typed behind a running turn, and a turn whose agent
  had never come up because its host was offline (which would have held it the full 30 minutes).
  Now what a conversation was sent and no agent has yet goes to the next process with the agents —
  messages queued behind a turn, a turn whose agent was still starting or whose host could not be
  reached, a scheduled prompt or a sub-agent's report waiting its turn, what a `/stop` kept, and a
  message that arrives while the gateway is stopping — and the next gateway sends each where it
  would have gone, behind the turn it carries on. A permission or question card the agent is waiting
  on goes too: the next gateway puts it up again, and only the answer given there reaches the agent;
  the old card answers nothing. A `/btw` side question in progress is ended, and says so. What a
  restart still waits for is what cannot go on without the process: an agent on the gateway's own
  machine, a scheduled bash command running there, and the second or two a reply takes to reach the
  screen.
- **`fleetherd update` on the gateway host follows the switch through instead of listing turns and
  leaving.** It used to list every turn in progress — including the ones the restart hands over —
  and say the gateway would finish them first, which read as a restart waiting for every
  conversation. Now it follows the switch until the gateway is back, since the restart hands over
  the turn of whoever ran it; only when the gateway says it is waiting for something it cannot hand
  over does it quote that and return. `fleetherd status` names what a waiting restart waits for.
  The script is not in the image: install it on the host again.

### Fixed

- **`/stop` ends a turn whose agent is still starting.** A turn for an agent whose host had gone
  offline waited for the host to come back, and `/stop` could not end it: it answered "stopped" and
  the turn went on running (twice on 2026-12-14, for 25 minutes). The turn now ends at once; the
  start goes on by itself, and the next message uses the agent if it has come up.

## [3.88.1] - 2026-12-14

### Changed

- **A running scheduled task no longer puts a dot on the clock.** The dot is the amber one that
  means something is waiting on you, and a run needs nothing from you; on a task that runs for a
  while it sat there the whole time, pulling the eye for no reason. The task's row already pulses
  and says it is running, and the status bar counts it. A run waiting on an answer still puts its
  dot on the Sessions button.

### Fixed

- **The web UI's CodeMirror editor now uses the theme's selection colour when focused.** CodeMirror
  6's built-in `&light.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground` rule
  had higher selector specificity than the theme's `&.cm-focused .cm-selectionBackground`, so focused
  selections fell back to `#d7d4f0` and became nearly unreadable against light text in dark mode.
  Matching the full selector path restores `var(--cm-selection)` in both dark and light themes.

## [3.88.0] - 2026-12-13

### Changed

- **An update or a restart no longer waits for the turns of agents on hosts, nor cuts them off.**
  3.86.0 handed over only the agents between turns, so a restart still waited for every turn in
  progress — up to 30 minutes, and longer in practice when a sub-agent's report started a new turn
  in the meantime. The one thing that kept a turn from crossing was its end: a turn ends on the
  answer to its `session/prompt`, matched by request id, and the next process's connection numbered
  its requests from 0 again, so that answer was dropped as one to a request it never sent. Each
  connection now numbers its requests on the wire from where the previous process stopped, and the
  prompt still unanswered is handed over with the agent: the next process runs a turn that sends
  nothing and ends on that answer. The person sees the reply so far stay where it was, a line saying
  the gateway is restarting, and the rest of it below once it is back. Still waited for: a turn
  waiting on the person or with a message of theirs queued behind it, an agent on the gateway's own
  machine, and a scheduled bash command. A `connect` agent's turn interrupted by a restart is now
  picked up again by itself instead of offering a Reconnect button. The first restart onto this
  version still runs the old process's rules, and waits as before. See
  [When the gateway restarts](docs/remote-hosts.md#when-the-gateway-restarts).

## [3.87.1] - 2026-12-13

### Changed

- **The web UI now encodes compressed images as JPEG instead of WebP.** Images over 300 KB used to
  prefer WebP on browsers that support it, which downstream backends with stricter attachment
  allowlists (such as AWS Quick, accepting only PNG and JPEG) rejected with HTTP 400. The composer's
  client-side shrinker now encodes directly to JPEG (flattening transparency onto white) so
  compressed uploads work across all backends without per-agent conversion.

## [3.87.0] - 2026-12-12

### Added

- **The web UI's folder list has the Scheduled list's A–Z column.** Choosing a working directory —
  on a new topic or under `/cd` — in a workspace of forty projects meant scrolling a 320-pixel list
  or typing into the filter. When the list scrolls, a column of initials now runs down its right
  edge: click one or drag along it to bring the first folder under that letter to the top, and the
  filter narrows the column to the initials still listed. For the column to mean anything the list
  is now sorted the way it reads — a Chinese name under the initial of its pinyin, where it used to
  come after every Latin one, and names starting with a digit or a symbol after Z — in the web UI
  only; the chat platforms' button menus keep their order. With `workdir.sort: frecency` the list
  keeps its most-used order and has no column. See
  [Working directory](docs/working-directory.md).

### Fixed

- **`fleetherd update` on a gateway set to Chinese no longer ends with "the gateway has not reported
  running after 60s".** The host wrapper knew the gateway was up by its start line in English only,
  and a `locale: zh-CN` gateway prints it in Chinese, so every update ended on that message while
  the gateway was running fine. It now reads the line in either language, and a test holds the
  wrapper to every language the gateway has. Only the wrapper changed: install it on the host again
  (`docker/fleetherd-host`).

## [3.86.0] - 2026-12-11

### Changed

- **An update or a restart no longer stops the agents on hosts.** Every restart used to stop them:
  the next message started each one again and reloaded its session, which cost a cold start, and
  whatever was running inside the process — a background command, a sub-agent of Claude Code's, the
  tools it had started — was gone. Most of the time nothing about the host side needed to change for
  it: the helper on a host kept the agents through a dropped connection already, and a restart only
  looked to it like a new gateway, which it answered by stopping everything. Now the stopping gateway
  hands every agent between turns over to the next one, which carries on with the same process as a
  reconnect: no second `initialize`, no session reload, nothing the agent said in between lost, and
  its native tools and reverse commands working on the token it already holds. So an update no
  longer waits for such an agent's background tasks either — a sub-agent, a workflow, a timer it
  is waiting on goes on under the next gateway — only for its turns. A turn still running is cut
  off as before (the drain on SIGTERM still lets it finish first), an agent on the gateway's own
  machine still ends with it, and anything that no longer fits — the agent redefined, the host
  entry changed, the helper replaced — starts fresh the way every restart did. The helper waits 15
  minutes for the gateway to come back, then stops what was left. Details in
  [When the gateway restarts](docs/remote-hosts.md#when-the-gateway-restarts).
- **The helper on a host is replaced only when it changed.** Its version directory was the package
  version plus its hash, and the build stamped in the version and the commit, so every release
  retired the helper — and with it every agent it ran — even though five of the 122 releases since
  3.0.0 changed it. The directory is now the hash of the build alone, and the build is the same bytes
  for the same source. This release still replaces the helper once, as the naming changes.

### Fixed

- **Replacing the helper on a host with agents running no longer cuts the host off.** The old helper
  stops listening at once but waits for its agents to exit, and then removed the socket and pid
  file — by which time the new one had made its own at the same path, so every `fleetherd` an agent
  ran there answered "cannot reach the fleetherd-remote daemon" (seen at the 3.39.0 update). The new
  helper now waits for the old process itself before it starts, which also covers the old helper
  this release replaces; and a helper stopping no longer removes either file, which closing its
  socket had already done for its own.

## [3.85.0] - 2026-12-11

### Changed

- **The web UI names an open topic once.** On a desktop the editor showed the topic's title twice:
  on its tab, and again on a row of its own below with a status dot, the Terminal button and a **⋯**
  menu. That row is gone wherever the tab strip shows. Terminal moved to the right end of the strip,
  beside the toggle for the right side; the **⋯** went with the row, since everything on it is also
  on the topic's row menu in the list, and the status it showed is on that row and in the status
  bar. An editor can now put buttons of its own on the strip while its tab is in front, which is how
  the Terminal gets there. A phone showing one topic, and a topic in its own window, hide the strip
  instead, so they keep the row as it was.

### Fixed

- **Closing the last tab on a phone no longer strands the page.** The ☰ that opens the topic list
  lived on the tab strip, and with no tab left the strip was replaced by an empty title with no ☰, so
  the only way back was through a scheduled task's session in the right-hand drawer. An empty editor
  area now keeps the strip, and the ☰ on it.

## [3.84.0] - 2026-12-11

### Added

- **A web UI topic can open in a browser window of its own.** Side-by-side topics already fit in one
  window through tabs and splits, but a second monitor, or a tiling window manager putting a topic
  beside an editor, needs a separate window, and opening the page's address in one gave a second
  whole workbench whose saved layout then overwrote the main window's. **Open in new window**, on a
  topic's row menu and on the open topic's own **⋯** menu (desktop widths, like **Open in new
  tab**), opens `?t=<topic>&solo=1`: the topic alone — no activity bars, topic list or status bar,
  its own tools still opening beside it — under a window title that starts with the topic's, and
  with a layout kept in memory, so the main window's is never read or written. Asking again for the
  same topic brings that window forward rather than opening or reloading another. There is no
  modifier-click for it: `Shift`-click in the topic list already selects a range.

## [3.83.0] - 2026-12-10

### Added

- **Notifications, a bell on the web UI's right side, now holds the skill searches worth a look.**
  The searches that found nothing and the ones whose hits nobody opened sat in a strip pinned to the
  bottom of the skills page, taking a quarter of its height on a phone from the list it is for. They
  are hints, not tasks, so they moved to a view of their own beside Changes and Scheduled. The bell
  counts what this browser has not shown yet on its own button only — the toggle that opens the right
  side keeps its dot for a run waiting on an answer — and opening the view counts everything in it as
  seen, with what was new marked until it is closed. A browser's first load takes what is already
  there as seen, so no one meets a badge for the whole backlog. The view takes its entries from
  sources the features hand it, so other hints of this kind can join without a page of their own;
  the searches come from a route of their own, `/api/skills/searches`, read every five minutes while
  the page is in front, instead of riding on the skill list. Web UI plugins get the same choice with
  `quietBadge` on `ctx.activity.register`, and `notifications` is now a reserved plugin id.

## [3.82.2] - 2026-12-10

### Fixed

- **A `quotaCommand` row whose window the status line has no name for is shown, not dropped.** Only
  weekly, five-hour, one-hour and daily windows were understood, and any other row was left out of
  the quota — so a pool billed by the month, like the agent hours a web agent's own command prints as
  `Agent Hours Remaining`, vanished from the status line with only a debug log to say so.
  A monthly window is now `mo`, and any other is named in its own words (`aws quick agent hours`).

## [3.82.1] - 2026-12-10

### Fixed

- **What the agent wrote before a question or permission request now shows before it.** Replies go
  out whole at each segment's end (`stream.enabled: false`, the default), and a question or a
  permission request ended the segment only once it was answered. An agent that asks right after
  explaining why — with no tool call in between to end the segment, as agents that live on a web
  page do — had its card shown alone, and the explanation appeared only after the person had
  answered. The text before the card is now sent first, and the card waits for it.

## [3.82.0] - 2026-12-10

### Changed

- **Web UI: an agent's question and a permission request are drawn as a card.** They were a message
  like any reply with a row of grey buttons under it: the `(1/2)` step and each option's reason were
  written into the text, a multi-select's hint was a line of italics, and an answered question went
  back to being text with `→ Selected: …` under it — so a question waiting on you read like the agent
  talking. The gateway now sends the question as data beside its text (`SendOptions.ask`), kept in
  step as options are ticked and when it is answered, times out or is called off, and the web UI
  draws a card from it: amber while it waits, its step, one option per row with its reason, Done for
  a multi-select, whether typing answers it — and once answered, only the choice. A permission
  request is the same card with the options that let the call run in the accent colour, which is why
  a request's options now carry ACP's allow/reject kind. Every other platform gets the same text as
  before.

- **Project context: the `.mcp.json` summary states facts only.** It names the file it found and the
  servers in it, and says they are not among the agent's own tools. It no longer points at one MCP
  gateway's tool (`project_mcp`): whether and how a connect agent can reach those servers depends on
  the tools its operator gave it, so that now goes in the agent's instructions (`<id>.md`). Before,
  every connect agent was sent to that tool, including ones whose gateway cannot read their machine.

## [3.81.0] - 2026-12-10

### Added

- **Project context: auto-summarize `.mcp.json` servers for remote agents.** When a project
  directory (or its git root) contains `.mcp.json`, `loadProjectContext` appends a `# Project MCP Servers`
  summary listing server names and transport types (without credentials) and pointing to `project_mcp`.

## [3.80.0] - 2026-12-10

### Changed

- **Web UI: the file window goes where you work, not only where the open topic is.** It was bound
  to the active topic — its machine, its working directory — and forgot everything on every topic
  switch, which is not how anyone works across several projects on several machines. Its location is
  now a machine and a directory. It follows the active topic by default and pins itself once you
  switch machine or leave that topic's directory, with a pin button to go back. It has a machine
  menu with an online dot, a `..` row (and `Alt+↑`) up to the edge of what it may reach, a path bar
  you can type into with completion, a places menu (the topic's directory, bookmarks, recent
  directories, the machine's roots), bookmarks kept by the gateway so a phone and a desktop share
  them, search under the current location, and **Open in terminal**, which opens a terminal tab
  handed the machine and the directory for your ttyd wrapper to use. On a phone it is a one-level
  list. Editor tabs are one per machine and path, so a file opened from two topics is one tab.

  What it may reach is wider in reach but not in power (security invariant 9): on each machine,
  every agent's working directory there and every web UI topic's whose agent runs there, the git
  repository each sits in, and `files.roots`. Anyone who can sign in could already open a topic with
  any agent and `/cd` to its root; this removes the step of opening one. Containment is still decided
  on the normalized path, every write is still version-checked and logged, and with `files.enabled`
  off every route still answers 404. A search inside a git repository from a topic working in a
  subdirectory of it no longer names files at the repository's root as if they were in that
  subdirectory. The terminal docs' `endCommand` example now targets `=aa-{topic}`, so ending a
  topic's session cannot end a directory tab's by prefix.

## [3.79.0] - 2026-12-10

### Added

- **Web UI: an index of initials beside the Scheduled list.** With tasks grouped by tag, a long list
  meant scrolling past every group to reach the one you wanted. When the list scrolls, a column of
  the groups' initials now runs down its right edge — click one, or drag along it, and that group
  comes to the top; on a phone the letter under your finger shows beside it. A Chinese tag is filed
  under the initial of its pinyin, and the groups are now ordered the way the column reads (before,
  they sorted by code point, which put capitalised and Chinese tags after every lowercase one). The
  column is a shared component, so other grouped lists can take it up.

### Changed

- **Web UI: a scheduled task's health bar stays grey while runs go fine.** Every run was a bright
  green tick, so a list of healthy tasks was a wall of green that drew the eye from the one row that
  mattered. Runs that went fine are now grey and thinner; only a failed (red), interrupted or missed
  (amber) run has a colour.

## [3.78.0] - 2026-12-09

### Changed

- **Web UI: a phone's topic header keeps two icons, as the desktop does.** It carried the Terminal,
  the topic's **⋯**, and a button for every view of the right side (Changes, Scheduled, Sessions) —
  five icons crowding the title. It now keeps the Terminal and the desktop's one right-side toggle,
  which opens the drawer on the view it last showed, with its bottom tab bar to switch; the tab strip
  shown when several tabs are open ends with the same toggle. The topic's actions were already on its
  row in the topic drawer (**⋯** or a long press), so the header's **⋯** is gone on a phone.

## [3.77.1] - 2026-12-09

### Fixed

- **A scheduled run's Full log opens inside the Web UI.** The link on a task page's run list went
  straight to the raw log with `target="_blank"`, so the browser opened another tab — and the Web UI
  installed as an app, another window. It now opens the log in the reader, as a tab beside the task,
  the way a file an agent sent opens, with **Download** for the file itself. A click that asks for a
  new tab (Ctrl/Cmd or the middle button) still gets one.

## [3.77.0] - 2026-12-09

### Changed

- **Web UI: scheduled tasks read in the page's language.** The task panel used to glue core's English
  chat sentences (`once at 2026-12-11 10:30 (Asia/Shanghai)`, `new session each run`) and raw states
  (`paused`) onto a Chinese page, print times three different ways, and hide the "next run · last
  result" line it had already worked out. The daemon now sends a task's schedule and run shape as
  data, and the page says them itself: *Daily at 08:00*, *Weekdays at 09:30*, *Once, Fri Dec 11,
  10:30*, the zone only when it differs from the browser's, localized states and countdowns, and one
  stamp shape everywhere. Scheduled sessions are listed by task name and run time under their day
  instead of `⏰ name · date`, a ⏰ elsewhere is drawn as the page's clock icon, and tag groups keep
  the case they were written in.
- **Web UI: a task's page is a summary, a rendered prompt and one run list.** The prompt used to
  appear as raw Markdown in a monospace box, and "Sessions" and "Runs" listed the same topics twice
  (or were two empty boxes before the first run). The page now opens with a key–value summary (two
  columns on a desktop, one on a phone), renders the prompt the way the chat renders a message and
  folds it past about twelve lines, and keeps a single Runs list whose rows open each run's topic. A
  daily task links to today's session from the summary, and a task that has not run says when it first
  will.
- **A scheduled task's card is a card in the Web UI.** Its header carries the task's name, id and
  state, the details sit in two columns, and the prompt or command is shown as written, folded to five
  lines until opened — instead of a few bullet lines above pages of quoted prompt. Every other platform
  gets the text it did.
- **An edit's card says what changed.** In chat, a "Changed: Prompt, When" line goes under the
  header, and the prompt is quoted in full only when the edit changed it ("Prompt: unchanged"
  otherwise); an edit that changed nothing says only that, and pause, resume and delete cards no longer
  repeat the prompt. In the Web UI each changed detail is marked old → new, the rest dimmed, and a
  changed prompt shows as a line diff above the new text in full. A changed prompt is still never cut:
  the card exists so the conversation a task runs in sees exactly what will run.

### Fixed

- **A deleted task's card said "定时任务deleted" in Chinese.** The delete path passed a verb the card
  did not know; the verbs are now typed and translated in both languages.

## [3.76.1] - 2026-12-09

### Fixed

- **A topic no longer shows another topic's background tasks in the Web UI.** Switching from a topic
  whose agent had a command running in the background to one with none could leave the bar above
  the status line saying "1 running" — the other topic's task — until the page was reloaded. The bar
  was repainted while the editor still pointed at the topic being left, and a topic picked up again
  from the browser's copy gets no background-task update from the gateway when it has none, so
  nothing painted it again. It is now repainted once the editor is on the new topic.

## [3.76.0] - 2026-12-09

### Changed

- **Starred topics and scheduled sessions each get a button of their own in the Web UI.** The topic
  list's **All / Starred** switch and Scheduled's **Tasks / Sessions** switch are gone: **Starred**
  is now a button below **Topics** on the left bar, and **Sessions** one below the clock on the
  right, so either is one click from anywhere instead of a click into its panel and another on the
  switch — and the two can be told apart at a glance in the bar. The amber dot for a scheduled
  session waiting on you is now on **Sessions**; the clock keeps one for a task that is running. On
  a phone, **Starred** is a tab of the left drawer's bottom bar (History moves into **More**, or
  Reviews too when the file window is on) and **Sessions** a button at the end of the topic header.
  Each list keeps its own search.

### Fixed

- **A row of editor tabs too long for the screen scrolls on its own, without covering itself.** On a
  phone with two or three tabs open, the Changes and Scheduled buttons at the end of the row sat on
  top of the second tab, hiding its title and leaving its × sticking out beside them, and swiping
  the row carried the ☰ off the screen; some phones also drew a grey scrollbar under it. The whole
  header scrolled while those buttons tried to stay pinned to its end, and they could not. Now only
  the tabs scroll, between the ☰ and the buttons, with no scrollbar; a tab just opened or switched
  to is scrolled into view, as is the current one when the window gets narrower, and where you
  scrolled the row is kept when a badge or title changes. The panel toggle at the end of the row on
  a wider screen had the same problem and is fixed with it.

## [3.75.0] - 2026-12-09

### Changed

- **Web UI pictures and files still open after the gateway restarts, and `fetch-file` still reaches
  them.** The files were already on the gateway's disk, but the table that maps each `f/<id>` link
  to its file lived in memory, so a restart — every update is one — turned every picture and file
  in the restored transcripts into a 404, emptied the upload directory because nothing could find
  its files again, and left `fetch-file` / the external `fetch_file` refusing a screenshot the
  person had sent the day before with "links stop working when the gateway restarts". The table is
  now kept beside the topic list (`webui-downloads-<id>.json`) and read back at start: a link lasts
  30 days from when the file was sent, among the page's newest 200 files as before, and a file the
  restored transcripts no longer show is deleted then. A Markdown or text file from before a restart
  opens in the reader again instead of being only a download. Uploads and copies are now written
  under a temporary name and renamed once whole, so a gateway killed mid-write never serves half a
  file; the table file is read as untrusted input and a damaged one only costs the old links.

## [3.74.0] - 2026-12-09

### Added

- **`fleetherd fetch-file <link>` gets an agent a file the web UI shows.** The page's file links
  (`…/f/<id>`) sit behind its login and, deployed, an access proxy, so an agent that ran `curl` on
  one got a login page; `fetch-messages -f attachments` listed only that link, and an agent asked to
  read a file the person shared spent fifteen calls before it gave up and copied it off the
  gateway's disk over ssh. The gateway now hands the file over through the agent's own command
  channel and writes it onto the agent's machine — on its host for a host's agent — in the
  attachments directory or at `-o <path>`, and prints where. Only a file shown in that topic, the
  one it sits under, or a sub-task it opened can be fetched (a file an agent sent there, a picture
  the person sent, a link the person pasted; never a link an agent merely printed), up to the
  attachment size limit. `fetch-messages` now lists a web UI message's files as its attachments and
  points at `fetch-file` when it sees such a link; `help files` and `help history` say so.
- **The external MCP entrance can hand a caller the same files: `fetch_file`.** A web agent behind
  an MCP proxy meets the same login in front of `f/<id>` links. Listed for a caller, `fetch_file`
  reads such a file from a topic that caller may act from — its own, its hosted one, or a sub-task
  under one — with the same rule for which files count as shown. Text up to about 100 KB comes back
  as text, anything else as an MCP embedded resource (binary as a base64 blob), up to 5 MB. It needs
  no `trusted: true`: it only reads, and only where the caller already follows sub-tasks.
- **`fleetherd doctor` checks how each `connect` agent is wired up.** Adding a web agent takes up to
  three places in as many files — `connect.tokenFile` in its definition (often a host's `pod.yaml`),
  its id in an `mcp.callers[].agents` list, and `instructions/<id>.md` — and missing one fails
  quietly: an agent added by copying another's entry without its `tokenFile` was refused by its
  server on every connection, and nothing said why. Doctor now lists the three for every connect
  agent and warns, naming the line to add, where they contradict the rest of the config: no
  `tokenFile` while another agent dialling the same server sends one, a token file on this machine
  that is missing or empty, or a caller's `agents` naming no agent.
- **`skills patch --replace <old> <new>` changes part of a skill instead of sending all of it.**
  `patch` took only the whole SKILL.md, so a one-line fix meant reading the skill, rebuilding it in
  the shell and sending it back. `--replace` (repeatable) changes text that occurs exactly once in
  the version `--version` names: text found nowhere or more than once is refused and nothing is
  written, and the version check is patch's own. For several lines, or a line starting with `-`,
  `--replace -` reads SEARCH/REPLACE blocks from stdin; a trusted caller of the external MCP
  entrance passes the same blocks as the `skills` tool's `replace`.
- **`skills show --raw` prints the file alone on stdout.** Three sessions in a week cut the
  six-line header off with `tail -n +7` or `sed` before saving or diffing a skill. With `--raw` the
  header goes to stderr, the answer is always whole, and it does not count as this conversation
  having read that version, so a later plain `show` still prints it.
- **`fleetherd help <topic> <command>` prints one command of a help page, and the long pages open
  with a quick reference.** `help tasks` and `help schedule` were about 10 KB each; agents looked
  something up there 17 times in a week, often through `head -60`, which cut off the options and
  the rules they came for. `tasks`, `schedule`, `sessions` and `skills` now start with at most ten
  lines of the commands used most, as typed; `help schedule add` or `help tasks task-read` prints
  that command or action alone — its options, its examples, the notes that name it or its flags,
  and the topic's general rules — and `help task-read` does the same by command name. All of it is
  cut from the page itself, so nothing is written twice.

- **A scheduled run can say it could not do its job: `fleetherd schedule fail "<why>"`.** A run was
  recorded `ok` whenever its turn ended with a reply, whatever the reply said: a market-watch task
  answered "the tools are unavailable, no trade this time" eight runs in a row over two days, and
  its history read `ok` every time. Called from inside the run's own turn, `schedule fail` records
  that run as `failed` with `reported by the agent: <why>`, which `schedule show`, `list`'s last
  result and the line in the chat all carry. The run is found by the conversation the command comes
  from, and only while the turn running there is the scheduled one — a person's turn in the same
  topic, or no run at all, is refused with what to do instead. The native `schedule` tool and the
  external MCP entrance's take it too (`action: fail`, the reason in `id`); a hosted agent over the
  entrance names its topic. The help says to call it when a tool is missing or the data is not
  available.

- **A prompt run can be read back without opening its topic.** `schedule run --wait` answered a
  prompt task with its status and duration only, and `schedule log` said an agent task has no log.
  A prompt run now keeps the last 2 KB of the reply it ended on, as a bash run keeps its output's:
  `run --wait` shows the conversation it ran in and the reply's last lines, `schedule log` shows the
  end of the reply with the conversation (`fleetherd sessions read <it>` for the whole run), and the
  web UI's **Runs** open to it like a bash run's output.

### Changed

- **A second `skills show` of the same version prints why it is short.** The gateway answers a
  version this conversation already read with "unchanged" and a note naming `--again`, but the CLI
  printed only the header, an empty status and an empty body; one agent ran the same `show` four
  times before finding `--again` in the help. The answer now prints `unchanged: true` and the note.

- **`task-read` and the other task commands, refused for a topic this conversation did not open,
  now say how to read it.** The refusal only pointed at `fleetherd tasks`, which lists this
  conversation's own sub-agents — not what an agent reading another's topic, or a scheduled task's
  run, was after; two sessions in a week spent two or three `help | grep` rounds finding `sessions
  read`. It now names `fleetherd sessions read <id>`, and `schedule show <task id>`, whose history
  holds the conversation of each run.
- **`fetch-messages --channel` is described as the conversation it reads.** Every command's `-c,
  --channel` said "where to post", including the one that only reads, and the commands that refuse
  the flag (`sessions`, `skills`, the task commands …) still listed it in their `--help`. Now the
  reading command says "which conversation to read", and a command that refuses the flag no longer
  shows it — passing it still gets the sentence saying why it does not apply.
- **`schedule --model` says where its accepted values are listed.** The option said only "model
  for a --session new or daily task", and agents passed a wrong name on purpose to read the list in
  the refusal. Its help, the schedule page's note and the scheduled-tasks doc now point at
  `fleetherd task-agents <agent>`, which prints that agent's models.
- **`sessions read` and `task-read` take `--since <id>` with `--limit <n>`: the first n rows after
  that message.** The two were refused together, so following a long conversation forward meant
  either reading everything after the cursor (up to 500 rows) or guessing a `--turns` window. A
  `--since` read with `--limit` is now a page, oldest first; when more follow, its note says so and
  names the id the next page continues from. `--since` with `--turn`, `--turns` or `--tail` is still
  refused: those read from the newest end.
- **`task-agents` lists each machine's project directories once, not once per agent.** Every row
  carried its agent's `dirs`, and the agents of one machine share a root, so the same few dozen
  names were repeated for each of them: 5.5 KB for 19 agents, most of it repeats. The agent table
  no longer has the column; a `dirs` table after it gives each machine and root with its
  directories, merged across that machine's agents.

- **A `--bash` task that wakes nobody now opens a topic per run, unless it is told where to post.**
  Given neither `--session` nor `--channel`, such a task posted every run into the conversation it
  was registered in, for as long as it lived — five of one week's sixteen active tasks were bound to
  a passing topic that way, and the person moved each by hand. It now defaults to `--session new`: a
  new topic per run where the platform can open one (the web UI, Telegram forum groups), the chat
  itself elsewhere. `--channel` still posts straight into the conversation it names, `--wake` tasks
  still answer in theirs, and tasks already registered keep what they have. The card says where the
  output goes — "a new topic each run, opened from …", "one topic a day, …" — instead of naming the
  target a `new` or `daily` run only opens its topics from, and the help says the same.

### Fixed

- **A `connect` agent is told about the gateway's tools only when it can call them.** Every connect
  agent was sent its topic and the resident skills in `initialize`, and a web agent's driver turns
  those into "delegate with `fleetherd_tasks`" and "read skills with `fleetherd_skills`" — so a web
  agent with no MCP proxy behind it, such as a Muse agent, opened its answers with "I have no
  `fleetherd_tasks` tool". Both are now sent only to an agent that an `mcp.callers[]` entry lists
  under `agents` and grants `tasks` (the topic) or `skills` (the resident skills); the topic on each
  prompt follows the same rule. `agents` was already what let such an agent act in its own topic, so
  it is now also the one record that it has those tools; an agent listed nowhere gets its token, its
  machine and its instructions, as before, and nothing else.
- **A failed turn says why in the conversation library, not only in its record.** `sessions read`
  showed a failed turn as the prompt and nothing after it — in one week about 25 turns read that
  way, eight of them in a row in one sub-agent's topic — while the reason sat in the turn's record,
  which only `task-read --turn <n>` printed. A failed turn now ends with a row of role `error`
  carrying the same words, so a whole read and `--turn <n>` both show it under the prompt. The
  skill review leaves these rows out, as it does tool calls. Turns that failed before this keep the
  reason only in their record.

- **A turn the model refused is filed as refused, and the agent that handed it out is told.** Claude
  reports a classifier refusal as `stopReason: "refusal"` after streaming its one-line explanation,
  and the gateway took that explanation for the reply: a sub-agent whose whole answer was
  "…safeguards stopped the response…" was filed `done`, its parent read it as a result, and the
  person found out sixteen minutes later. Such a turn still ends normally in its own chat — no ❌,
  the explanation is what the person sees — but the library records it as `refused`, the
  `[sub-agent updates]` card and `tasks` say `refused by the model` with a note that it can be handed
  out again (and do not hold it back for the rest of its batch), `task-read --reply` says when the
  newest turn was refused instead of offering an older reply as the last word, and a scheduled
  prompt run records `refused` rather than `ok`, with a line in its chat saying it can simply run
  again. Nothing is retried by itself.

- **A web agent calling `schedule` through the external MCP entrance without a topic is told to pass
  one.** The entrance has no conversation of its own, so `add` and `edit` without `topic` or
  `channel` cannot be filed anywhere — and said only "cannot tell which conversation this came from
  (conversation expired?)", which seven calls in a row could not act on before one added a topic.
  The answer now says that a call from there needs `topic` (like `web:main/<id>`) or `channel`, and
  the tool's `topic` parameter says so too.

## [3.73.0] - 2026-12-08

### Fixed

- **The Web UI on a phone no longer sits on "Reconnecting…" after coming back from the
  background.** A phone's connections are often dead by the time it is unlocked, and the first
  request after the return could land on one and get no answer at all; the page waited for its
  65-second silence check before trying again, so quitting and reopening the app was faster. Each
  attempt now has 4 seconds to open (doubling to 30 for a network that is just slow) before a new
  one is made, the browser's own retry after a dropped stream comes after 1 second instead of 3,
  and the session check before a retry gives up after 3 seconds. In a real browser with the first
  connection after the return swallowed, a message sent while away appeared after 4.1 s instead of
  75.1 s. The gateway log now notes each return (`page back after …`: how long away, which attempt
  got through, how long after the return), so how it goes on a real phone can be read there.

## [3.72.0] - 2026-12-08

### Added

- **Every bash run of a scheduled task keeps its output, including the runs that post nothing.**
  A task with `--notify never`, a conditional `--notify`, or a `--wake-on` rule that did not match
  left only a status and an exit code behind: a watcher could fail every ten minutes for a day and
  `schedule show` said `failed · exit 1` each time, with no way to see why. Each run's record now
  carries the end of its output (about 2 KB) and the name of its full log, which the gateway was
  already writing and keeping for the last 20 runs. `fleetherd schedule log <id> [--run <n>]`
  prints a run's whole log (the newest by default; past 64 KB, its end), and says why when there is
  none — an agent task, a missed or skipped run, a log already rotated out. On the web UI, each bash
  run in a task's **Runs** opens to show its output, with a link to the full log; the route serves
  only logs named in that task's own history.

### Changed

- **The Web UI's scheduled task list is grouped, folds what has ended, and shows which tasks are
  failing.** With dozens of tasks the list was one flat column, a third of it one-shot tasks long
  finished, and a task failing quietly looked like any other. Tasks are now grouped under their
  first tag (untagged ones last), or by kind or agent, or not at all — chosen beside the filter and
  kept with it; groups fold, and stay folded. Expired and done tasks leave their groups for one
  **Ended** group at the bottom, folded by default and still deleted only by hand; a search, or the
  Ended filter, opens it for as long as it is needed. Each row carries a strip of its recent runs
  and, when its latest runs failed, a **Failed N×** badge and a red dot, and the Status
  filter gains **Failing**. A run the gateway interrupted, missed or skipped does not count as the
  task failing.

## [3.71.0] - 2026-12-08

### Changed

- **The Web UI's right activity bar and right side bar now show and hide strictly together.** 3.69.0
  made the top-right toggle open both at once, but the bar could still be left alone: closing the
  side bar with its × or by clicking the open view's button again took the side bar away and kept the
  bar. Now the bar shows only while the side bar does, however it was closed. And while the right
  side is open its toggle moves to the top of the right bar, above Changes, in the room that was
  left blank to line the two bars up, instead of sitting beside the side bar at the end of the tab
  row; it returns to the corner when the side closes. The command palette's **Toggle Right Activity
  Bar** is gone with the bar's separate state; **Toggle Secondary Side Bar** (Ctrl/Cmd+Alt+B) now
  opens and closes the right side the way the toggle does.

### Fixed

- **A topic whose agent still has background tasks going is listed under Running, not Idle.** When a
  turn ended with a background command, monitor or workflow still running, the row showed the pulse
  and count for it but sat in the Idle group, sorted and filtered as idle, as if nothing were
  happening there. The Running group, the **Running** filter chip and the list's order now count
  those tasks as work in progress; the row's dot still tells them apart from a running turn.

## [3.70.0] - 2026-12-08

### Fixed

- **On a phone, the terminal button in a topic's header looks like the buttons beside it.** It
  kept the desktop's boxed button group even with its label hidden, so it showed as a framed square
  with a smaller, dimmer icon than the Changes and Scheduled buttons next to it. It is now a plain
  44px icon button like them, and turns the accent colour while the terminal is open. The desktop
  header is unchanged.

## [3.69.0] - 2026-12-08

### Changed

- **The Web UI's top-right toggle opens and closes the whole right side in one click.** Since 3.67.0
  it only showed the right activity bar, so getting to Changes or Scheduled took a second click on
  the bar, and closing took two as well. One click now opens the bar and the right side bar together,
  on the view you had last (Changes the first time), and the next click closes both. The toggle reads
  pressed while the right side bar shows; the command palette's **Toggle Right Activity Bar** still
  shows or hides the bar alone.

## [3.68.0] - 2026-12-08

### Added

- **ACP `resource` blocks in agent replies are now delivered as file attachments.** When an ACP
  agent emits an `EmbeddedResource` (`blob` base64 or UTF-8 `text`) inside `agent_message_chunk`,
  the gateway validates its size (up to 15 MB), preserves the sanitized filename from `resource.uri`,
  and sends it in place via `sendFile` just like inline images.

### Fixed

- **`fleetherd update --force` and `restart --force` now interrupt an update or restart already
  waiting in the background.** The host wrapper (`docker/fleetherd-host`) used to take `.update.lock`
  before parsing `--force`, so running `--force` while a previous `update` or `restart` was draining
  in the background was rejected as "already under way". It now parses flags first, sends `SIGINT`
  to cut short the waiting drain, and follows `update.log` until the switch finishes.

## [3.67.0] - 2026-12-08

### Changed

- **The Web UI's right activity bar is hidden until you ask for it.** 3.66.0 gave the right edge a
  rail of its own, and it took 52px on every wide screen for two buttons, Changes and Scheduled,
  that most of a day goes by without. A button at the top-right corner of the editor area, at the
  end of the tab row, now shows or hides it, and the browser remembers which; **Reset Layout** and
  the command palette's **Toggle Right Activity Bar** reach the same switch. While the rail is
  hidden, the amber dot a scheduled run waiting on you puts on the clock shows on that button
  instead, so the signal is not lost with the rail. With the editor split, only the top-right
  group's tab row carries the button. Phones are unchanged: they never had the rail, and reach the
  right drawer from the buttons in the topic header.
- **A file clicked in the Web UI's file tree opens in the editor area at once.** It used to show a
  preview under the tree first, and opening it took a second click on **Open in editor** (or on the
  pencil that appeared on the row when hovered): two steps for what is nearly always one intent, with
  a preview pane taking room from the tree meanwhile. The preview pane and the pencil are gone; a
  file already open comes to the front instead of opening twice, and a directory still just expands.

### Fixed

- **On a phone, the topic list marks the topic you are in again.** The phone's stylesheet painted
  the current row like every other one, so opening the drawer gave no hint of where you were; the
  History, Reviews and Scheduled lists did the same with the item open in the editor. All four now
  show it with the selection colour and an accent bar on its left edge, as the wide layout does with
  its frame.

## [3.66.0] - 2026-12-08

### Changed

- **The Web UI's right side bar has an activity bar of its own, and Files moved to the left.**
  3.65.0 put scheduled tasks on the right, but on a wide screen their clock stayed on the left rail,
  among buttons that switch the left side bar — one button there opened the other side. The right
  edge now has a rail mirroring the left one, with **Changes** and **Scheduled**; the text tabs that
  switched between them at the top of the right side bar are gone, and its header shows the view's
  title as the left one does. **Files** is now a view of the left side bar, on the left rail after
  Topics, so the tree sits where file trees usually do and the right side keeps what you read beside
  the conversation. Both follow the topic you are in. A button sits on the rail of the side its view
  is on: move a view across with **⋯** and its button moves too. Changes and Files are no longer
  repeated in the topic header, which keeps Terminal. On a phone the left drawer's bottom bar holds
  four tabs before More (with Files on, Topics, Files, Skills, Reviews; otherwise History joins
  them), the right drawer gets a bottom bar of its own for Changes and Scheduled, and its way in is
  their two buttons at the right end of the topic header. The second rail takes 52px, so the right
  side bar now narrows to 264px instead of 280px before the topic list folds: a 1280px window still
  keeps the topic list, the right side bar and a 640px conversation side by side. A layout saved in
  the browser with Files or Changes open on the right loads without them, and the right side bar
  starts closed if nothing else was in it.

## [3.65.1] - 2026-12-07

### Fixed

- **A narrower browser window no longer squeezes the Web UI's side bars first.** Shrinking the
  window took the width out of the topic list (down to 180px) before the conversation lost any,
  and 3.65.0's check for whether the scheduled tasks fit beside the topic list then measured that
  squeezed list: on a window dragged from 1440px to 1200px the right side bar opened beside a
  cramped topic list instead of folding it away. The conversation now takes the change, and the
  side bars keep the widths you gave them.

## [3.65.0] - 2026-12-07

### Changed

- **Scheduled tasks open on the right in the Web UI, beside the topic list.** The clock used to swap
  the left side bar from the topic list to the task list, so going from a task's run to another
  topic and back meant switching the side bar each time. It now opens and closes the side bar on
  the right, and the task list stays there while you switch topics. When the window is too narrow
  for the topic list, the tasks and a 640px conversation, the right side bar narrows first (down to
  280px) and the topic list folds only when that is not enough, so a 1280px laptop keeps all three;
  the files and changes views on that side benefit too. Tablets and phones get it as a drawer from
  the right: on a phone the clock sits at the right end of the topic header (or of the tab strip
  when a task page is open), and the bottom tab bar keeps only what opens on the left — Reviews
moves up into it, and More stops listing it a second time. The layout
  saved in the browser is migrated once: views it had kept in a side bar reopen where they now
  belong, so a view you had moved by hand goes back to its default place one time.

## [3.64.0] - 2026-12-07

### Added

- **Quote or copy selected text from a floating bar in the Web UI.** Quoting part of a message
  meant a right-click on a computer and a long press on a phone, and the long press then opened a
  bottom menu over the very handles you were adjusting. Selecting text inside a message now brings
  up a small bar beside it with Quote and Copy once the selection settles — above it with a mouse,
  below it on a phone so the phone's own copy bar stays visible. A long press on a phone is left to
  the native selection and no longer opens the menu; the tap-revealed action bar still carries the
  rest. The bar is a new plugin menu location, `message.selection`, so a plugin can add its own
  actions on a selection.

### Fixed

- **Avoid reconnect loops when a browser agent rolls back a failed send.** When a `connect` agent
  reports that the message disappeared from the page or was not shown within the reconnect wait
  window, `failTurn` no longer offers Reconnect—showing Retry (resend) instead—and a failed
  Reconnect attempt preserves the original prompt in `FailedInputs` so Resend remains available.

## [3.63.0] - 2026-12-04

### Added

- **Create new subfolder inside the Web UI working directory picker.** Starting a fresh project in a
  new directory previously required shelling into the machine or creating the folder manually before
  picking it. Both the new-topic launcher and `/cd` directory pickers now include a New Folder button
  that creates a subdirectory on the agent's local or remote host (`POST /api/topics/workdirs/mkdir`)
  and navigates into it directly.

### Fixed

- **Web UI terminal auto-starting on hidden layout restore.** When `tool:terminal` remained in a
  hidden bottom panel from a previous session, `createTerminalPanelComponent.init()` unconditionally
  set `panelVisible = true` instead of reading `panelCtx.api.isVisible`, causing every subsequent
  topic switch or new topic to mount a hidden terminal iframe and attach a live WebSocket session.
- **Web UI rewind button disappearing after daemon restarts.** Message actions and the message
  context menu gated the Rewind button on `!isHistory`, which checks whether a message predates the
  current daemon startup epoch rather than whether its context was cleared by `/new` or `/cd`.
  Persisted `rewindTurn` markers from earlier daemon runs now keep their Rewind action available.

## [3.62.0] - 2026-12-02

### Changed

- **Default project instructions for `connect` agents.** `projectInstructions` now defaults to
  `['AGENTS.md', '.agents/AGENTS.md']`, walks upward from `cwd` to the git repository root
  (merging root-to-cwd, deduplicated by content hash), and replaces >32 KiB files with an explicit
  full-path read notice instead of truncating them mid-file.

## [3.61.0] - 2026-12-02

### Added

- **In-place conversation rewind (`/rewind`) and truncated topic fork (`/fork <N>`).** Fixing a
  misstated turn used to mean either starting over with `/new` or cluttering the sidebar with
  disposable `/fork` topics. The gateway now records each completed turn's last main-agent ACP
  `messageId` (plus SHA-256 content fingerprint and occurrence count) in `history.db` and passes
  `_meta.jetbrains.air.fork` to ACP `session/fork` on `claude` and `codex` so `/rewind <N>` rewinds
  the conversation in place to before turn `N` (keeping disk files untouched, soft-marking rolled-back
  turns in `history.db`, and truncating the web UI transcript via a `rewound` SSE event) and
  `/fork <N>` forks a new topic truncated after turn `N`. Bare `/rewind` lists up to the 8 most
  recent rewindable turns (as buttons where supported).

## [3.60.1] - 2026-12-01

### Fixed

- Removed the type-only import cycle between `daemon/connect-agent.ts` and `daemon/project-context.ts`.

## [3.60.0] - 2026-12-01

### Added

- **Per-project local instructions and preloaded skills for `connect` agents.** The gateway now
  reads optional project-local files under the session's working directory (default
  `.agents/AGENTS.md`, configurable via top-level `projectInstructions` or disabled with `[]`) over
  the host link, extracts any gateway skill names listed under YAML frontmatter `skills:`, inlines
  their `SKILL.md` bodies from the gateway's skills store (skipped for `private` agents), and sends
  the assembled text to `connect` agents in `_meta.fleetherd.projectContext` without mixing it into
  global standing instructions.

## [3.59.0] - 2026-12-01

### Added

- **Background tasks in the web UI, and kept alive until they end.** A `claude` agent's background
  commands, Monitors and workflows used to be invisible once its turn ended: nothing said they were
  still running, nothing could stop one without stopping the whole conversation, and the idle sweep
  or a reload could end the agent's process — and the work with it — while they ran. The gateway now
  asks claude-agent-acp for their lifecycle (AIR `asyncTasks`) and keeps them per conversation,
  turn or no turn. The web UI lists them in the subagent bar above the status line — folded to how
  many are running, open to a row each with its kind, a live elapsed time, its tokens and **Stop**
  for that one task, and its output's last 32 KB read from the agent's machine when the row is
  opened — and the sidebar marks a topic with work running and no turn as `monitoring`. Idle reclaim
  and a reload's respawn leave an agent with a background task running alone (one quiet for six
  hours is logged, not ended); a gateway restart waits for the tasks the agent is waiting on (a
  subagent, a workflow, a `sleep` timer, after T3 Code's rule) and for its answer to them, but not
  for a dev server or a watcher. Chat platforms are unchanged: the agent's own follow-up when a task
  ends reaches them as before.
- **The web UI's status area shows the agent's plan, the turn in flight, and where it compacts.**
  claude-agent-acp has been sending ACP `plan` updates for TodoWrite and the Task tools all along,
  and the gateway dropped them, so the one place a long turn says what it is working through never
  reached the page. They now land in a card above the status line — folded to `Plan · 2/5 ·` and
  the step in progress, open to every step, faded once all are done, cleared by `/new` — as the
  latest state rather than as messages, so it costs no room in a topic's backlog and a reconnect
  gets it back. A subagent's own list stays out of it. Claude Code offers those tools only to
  models up to 4.6, so an agent on a newer one needs `CLAUDE_CODE_ENABLE_TODO_TOOLS: "1"` in its
  `env:` for there to be a list at all. While a turn runs the readings start with
  `Step 12 · Bash (8s)`, from the progress the gateway already kept for sub-agent status, and the
  context meter gets a tick where the harness compacts by itself, with amber and red measured
  against that point: agy's measured compaction points (seen only under a larger `contextWindow`,
  its meter already ending there), and `claude` only when the agent's `env:` sets
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` below the model's window — Claude Code's default threshold is
  not reported by the adapter, and a guessed mark would read as a measurement. Chat platforms are
  unchanged.
- **The web UI shows the goal the agent is pursuing.** Claude Code's `/goal`, typed as an ordinary
  message, already reached the agent as it stood; what it set was reported by claude-agent-acp on
  every change and dropped by the gateway. A thin bar above the status line now names the goal, how
  it stands (pursuing, set, paused, blocked, limited), how many times the agent has checked it, and
  the time spent on it — counted only while it is active and a turn runs, the way Orca counts it —
  and is gone once the goal is met or cleared. It is part of the topic's status, so a page that
  reconnects gets it with the rest. Read-only: the goal is the agent's to change, so there is no
  button that sets or clears one, and chat platforms are unchanged.
- **The web UI shows the agent's thinking, folded into its tool bubble.** A harness's thought
  (`agent_thought_chunk`) was read and thrown away. It is now a row of the tool bubble, marked
  Thought, folded to one line like a tool call and opened on a click — T3 Code's and Orca's
  arrangement — streaming in at the reply's own pace and kept to its last 16 KB. A subagent's
  thinking stays out, as its reply does. Only the web UI asks for it; on every chat platform the
  messages a turn sends are byte for byte what they were, and neither the conversation library nor
  `fetch-messages` carries it.

### Changed

- **`/btw` on opencode waits for the running turn instead of refusing.** Its fork, taken mid-turn,
  carries on with that turn and repeats its commands, so a side question sent while a turn ran was
  turned away with "ask again". It is now queued, with a note saying so under the question, and asked
  as it was put the moment the turn ends; `/stop`, or the conversation ending first, drops it and says
  that too. agy, which declares no fork, still refuses it.

## [3.58.0] - 2026-12-01

### Added

- **Scheduled bash notification channels, silence rules, Web UI topics, and long-lived agent wake.**
  Bash scheduled tasks now support `--notify` (`always`, `never`, `nonempty`, `zero`, `nonzero`, or
  exit codes), `--notify-channel` for multi-channel fan-out (deduped and guarded against external
  coordination topics), and `--session new` / `--session daily` to open or reuse topics on
  platforms like the Web UI just like agent tasks while staying silent when a run does not notify
  or wake. Waking bash tasks (`--wake` / `--wake-on`, now also accepting `nonempty`) can run
  long-lived under `--session new` or `--session daily` without the 24-hour window or mandatory
  wake cap, with optional `--agent`, `--model`, and `--wake-prompt` overrides; all options are
  exposed across CLI, MCP, and the Web UI schedule editor.

## [3.57.0] - 2026-12-01

### Changed

- **Every dropdown on the web UI now opens the page's own list, not the browser's.** The skill
  category and "Resident for" fields, the new-skill dialog, the scheduled-task form (agent, machine,
  posts-to, weekday, interval unit, time zone, channel id), the settings page's choices, the git
  window's base branch and the topic list's sort all used a native `<select>` or `<datalist>`, whose
  popup the browser draws itself — on Chrome for Windows a rounded dark sheet of large bold rows that
  no stylesheet reaches, so each one looked like a different application from the menus beside it.
  They now open one list drawn like the context menus: the width of its field, the current value
  checked, arrow keys, Enter and Escape, type-ahead on the choices, and suggestions filtered as you
  type in the fields that take free text — where Enter on a highlighted suggestion fills it in
  without submitting, and Escape closes the list without closing the dialog around it. On a phone
  the list stays beside its field, with rows sized for a finger, instead of turning into a bottom
  sheet the keyboard would cover.

## [3.56.0] - 2026-12-01

### Added

- **Per-agent resident skills (`fleetherd-resident-agents`).** Library skills can now be marked
  resident for specific agents via `metadata.fleetherd-resident-agents` (supporting both exact
  pod-scoped IDs like `gwt@laptop` and bare IDs like `gwt`), keeping them in the library for all
  other agents. Delivered to matching `connect` agents via `initialize._meta.fleetherd.skills` and
  to file-based harnesses on spawn, respected by `skills search` / library listings, protected from
  unattended automatic review changes, and editable in the Web UI Skills editor under **Resident for**
  with scoped badges on Library list rows.

## [3.55.2] - 2026-12-01

### Changed

- **Show usage count and Resident/Library quick switcher on Web UI skill list rows.** Each row in
  the Skills sidebar now displays its usage count and a compact Resident/Library segmented toggle
  (disabled while archived) so tiers can be switched directly from the list without opening the
  skill editor, matching the pre-workbench Skills view.

## [3.55.1] - 2026-12-01

### Changed

- **Unified scheduled task topic lists with the Web UI topic row component.** Both the Schedules
  sidebar Sessions tab and the task detail page's Sessions card now render rows through the shared
  `wb-topic-swipe-wrap` / `wbTopicRowHtml` component and interaction controller instead of separate
  custom markup, bringing consistent desktop/mobile styling, `topic.row` context menus, mobile
  left-swipe actions and long-press bottom sheets, sub-agent folding, and live relative ages across
  all topic lists.

## [3.55.0] - 2026-12-01

### Changed

- **Skip remote disk skill sync for `connect` agents and bound remote sync concurrency.** Remote
  `connect` agents receive their instructions and resident skill list via `initialize._meta` rather
  than reading files from the remote host, yet `prepareRemoteSpawn` previously waited for a serial
  file-by-file sync of every managed skill before connecting — exceeding the 60s model probe timeout
  on high-RTT links. `prepareRemoteSpawn` now skips remote provisions for `connect` agents, while
  non-connect remote agents sync managed skills with bounded concurrency (8 in flight) and deduplicate
  overlapping syncs per host instance.

### Added

- **Web UI agent preparation and model-probe failure hints.** Selecting an agent or peeking its
  models/options now shows a live preparing indicator in the status bar and surfaces probe failures
  or timeouts (`probeError`) with a one-click retry action; the model/settings popover also switches
  to a slow-remote hint after 5s and distinguishes client timeouts from daemon disconnects.

## [3.54.0] - 2026-11-29

### Added

- **Manual refresh button in the Web UI working directory picker.** Both the new-topic launcher
  directory browser and `/cd` messages now include a refresh button beside the Up/Root controls
  (`GET /api/topics/workdirs?…&refresh=1` and `wdf:` clicks), bypassing both the browser's directory
  cache and the daemon's remote-host scan cache so newly created or removed folders appear immediately.

## [3.53.2] - 2026-11-29

### Fixed

- **Message Copy and Quote Reply now honour active text selection, including after dragging selection handles on mobile.** `topic.message.quote` and the inline `.msg-actions` Copy/Quote buttons previously ignored `extractSelectedMessageText`, and the message menu only snapshotted selection when opened — so adjusting mobile selection handles after long-press fell back to the entire message. The message menu now opens on touch long-press without blocking native selection or stealing focus, tracks `selectionchange` while open, and feeds the live selected slice to both Copy and Quote Reply.

## [3.53.1] - 2026-11-29

### Fixed

- **Removed type-only import cycle between `daemon/cross-session.ts` and `daemon/daemon-context.ts`.**

## [3.53.0] - 2026-11-29

### Added

- **Promote a sub-agent topic to an independent main topic.** Writing directly in a sub-agent's
  topic kept reporting every finished turn back to its parent and waking the parent agent. Sub-agent
  topics now offer **Promote to main topic** in the topic row menu (including the mobile More sheet)
  and the topic header menu (`POST /api/topics/promote`), clearing the parent link, dropping any
  pending parent update cards or active review loops for that topic, and leaving the conversation to
  continue on its own.
- **Cross-session message delivery via `fleetherd sessions send <target> <text>`.** Agents (and
  `trusted: true` external MCP callers via `sessions` `send`) can now queue a one-way turn into
  another conversation by topic key, short id, or `#sessionId` without creating a parent-child link
  or waking the sender on reply. Delivery reuses `handTo()` with a single-line source header,
  enforces self-send, coordination-topic, private-agent, and ping-pong rate/hop guards, and honours
  the existing `delegation.confirm` gate.

### Changed

- **Mobile topic swipe actions now show Star, Stop, and More (Delete lives in More only).** Swiping
  a topic row on mobile previously exposed Delete on the far right where it was easy to tap by
  mistake. The swipe tray now orders **Star | Stop | More**, with **Stop** ending live agents in the
  topic's subtree (`POST /api/topics/kill`, disabled when idle) and Delete kept inside the More
  action sheet.

## [3.52.0] - 2026-11-28

### Added

- **Per-session sticky-account quota attribution via `quotaAccountHeader`.** Agents behind a
  multi-account proxy (such as CLIProxyAPI with sticky sessions) previously had to average all pool
  accounts in `quotaCommand`. Setting `quotaAccountHeader` (`header`, optional `pattern` and `env`)
  routes each session through the host's loopback relay with a stripped session prefix, observes
  the configured upstream response header without buffering streams, and scopes `quotaCommand` JSON
  pools (`account` / `accountKey`) to whichever account actually handled that conversation —
  automatically following upstream failover when the header changes.

## [3.51.1] - 2026-11-28

### Fixed

- **Scrolling up in the web UI after a finished turn now loads older history reliably, including on
  mobile portrait screens.** Three gaps could strand a topic without upward paging: the service
  worker's push-triggered background cache dropped `hasMore` and `oldestSeq` when storing a
  windowed snapshot, a disconnected windowed `sync` after backlog overflow kept pre-gap messages
  and the old `oldestSeq` (leaving an unloadable hole in the middle), and a tall portrait viewport
  whose compact tail did not overflow its container could not trigger a scroll event. The service
  worker now stores the paging cursor, disconnected `sync` windows drop stranded pre-gap rows and
  adopt the server's cursor, `resumed` carries `visibleCount` so previously poisoned caches
  self-heal once, and short viewports auto-backfill up to three older pages when history remains.

## [3.51.0] - 2026-11-28

### Changed

- **The web UI keeps recent topics current with `?since=` deltas instead of full reloads.** The
  sidebar's topic-row updates act as a lightweight version signal; when a recent topic changes in
  the background, the client fetches only the new turns (`?since=`) and merges them into its local
  cache, expanding preloading beyond "Needs you" to active and recently finished topics. Idle
  traffic stays around 2.6 KB/h, background updates drop by ~76–83%, and opening a recent topic
  paints from cache with only a ~600 B delta check.
- **The web UI's page script is back under its size budget.** `app-*.js` had grown to 167 KiB
  gzipped against a budget of 160. Its two dictionaries carried every string of the views that load
  on demand (settings, schedules, reviews, skills, history, files, changes, terminal), and those
  strings now arrive with the chunk that brings the views; 69 strings nothing showed any more are
  gone. The page script is 149.5 KiB, and nothing on screen changes.

### Fixed

- **"Cannot reach host" says why again on a busy gateway.** The reason was read from what ssh had
  printed by the moment it exited, but a process's last output can still be in the pipe then, so
  under load the message could lose it and say only `exit 255`. The same race could fail an upload
  of fleetherd-remote that had succeeded, reported as `upload failed (exit 0)`. Both now wait until
  the process's output is closed.
- **The Web UI's message box on a phone no longer shows a scrollbar it does not need.** The box
  grows with what is typed by setting its height to the text's height, which leaves out the
  border. On desktop the box has none; on a narrow screen it has a 1px one, so from the first
  keystroke, and still after sending, the box was 2px short of its own text and a grey bar sat
  at its right edge. The height now includes the border. A long message still scrolls once the
  box reaches its maximum height, and the desktop box is unchanged.
- **The web UI's subagent bar counts each subagent once.** A subagent that ran many tools listed
  itself two or three times under the same name, and the bar counted every copy. A card that
  outgrows one message goes on in a new message, and a subagent resumed after its turn ended gets a
  card in the next turn, so one subagent could be several messages, and the page took each for a
  subagent of its own. Every message of a subagent now carries the call that started it, and the
  page draws them as one line in the transcript and one row in the bar. The row lists all its
  tools, each once. Its state is the newest message's, so a resumed subagent reads **Running**
  again, then **Done**. Messages kept from before this release have no such key and still show as
  they did.

## [3.50.0] - 2026-11-28

### Changed

- **Sub-agents started together report together.** Each part used to wake the agent that started
  it as soon as its turn ended, and only ends within the same five seconds shared a card, so a
  `/super` job of eight parts took up to eight more turns in the conversation, each one costing
  context. Parts started within a minute of each other are now one batch. A part that ends normally
  is held until none of its batch is still running, asking or under automatic review, and then the
  batch arrives on one card. Failures, questions and turns the person wrote into still go at once,
  and carry whatever the batch was holding. A result held for 30 minutes goes anyway.

### Fixed

- **An agent is no longer sent cards for results it has already read, or one card per result
  queued behind its turn.** A card was written the moment a sub-agent's end was gathered, then
  waited behind whatever the agent was doing. So a coordinator that had pulled all eight results
  itself with `task-read` was woken eight more times afterwards to read the same replies again, a
  thousand-odd characters each. While the agent is busy with a turn, updates now keep gathering and
  become one card when it is free. A finished turn it has read with `task-read` is left off that
  card. A read only counts once the turn has ended, and a turn the person wrote into is still
  reported, because `--reply` does not show their words.

## [3.49.0] - 2026-11-28

### Added

- **Private agents (`private: true`).** Some work should not meet what every agent shares — the
  skill library, the standing instructions, a long-term memory wired into the harness — nor leave
  anything behind in it. A private agent is given no skill (none placed, no `skills` tool,
  `fleetherd skills` refused) and no `common.md`, only its own instruction layer; its sub-tasks and
  their reviewers must be private too; the automatic review skips its conversations; and `sessions`
  hides them from every agent that is not private and from external callers, so another agent
  cannot carry them into memory either. What its harness loads by itself — MCP servers, hooks and
  skills installed in its home — is the harness's config, so a private agent is meant to run with a
  home of its own (`env.HOME`), and the gateway warns when one does not. A private agent and a
  shared one writing the same instruction file are refused like two different layers, because one
  file cannot hold both texts. See docs/agents.md#private-agents.

### Fixed

- **A local agent with a home of its own can run reverse commands again.** The `fleetherd` CLI
  found the daemon by loading the gateway's config from `~/.config/fleetherd` under its own HOME —
  so an agent with `env.HOME` set got "config not found" for every `send-file`, `schedule` or
  `sessions` — although every agent is handed its socket in `FLEETHERD_SOCKET`. It now uses that,
  and loads the config only when it was not given one; an agent on a host also stops seeing the
  gateway's config warnings on stderr after each command.

## [3.48.0] - 2026-11-28

### Changed

- **The Web UI keeps a claude agent's subagents in a bar above the status line instead of in the
  transcript.** A card per subagent (3.42.0) put a box of tool calls wherever each one started, so a
  run that spawned a handful of them read as a stack of cards with the agent's own words between
  them. The transcript now keeps one line where each started — its name, tool count, state and
  duration — and their calls sit in a bar right above the agent and model chips: folded to one line
  saying how many are running (or that all have ended), open to a list of every subagent in the
  topic, newest first, and each row open to its calls. The list scrolls on its own so the message
  box stays in view, and tapping a subagent's line in the transcript opens the bar on it. A
  transcript that was at its newest message stays there when the bar (or anything else under it)
  grows. Chat platforms are unchanged.

### Fixed

- **A background subagent is marked done when it finishes, not when the agent's turn ends.** Claude
  Code sent no per-subagent end that the gateway listened for, so every background subagent's card
  ended with the turn that held them — one that finished in ten seconds read **Running** for as long
  as its slowest sibling took. claude agents now ask claude-agent-acp for its native subagent
  sessions, the only place it reports each subagent's end, and each card takes its ✓ or ✗ then. That
  extension also moves a subagent's updates to a session of its own and hides the call that started
  it; the gateway puts both back as they were before it reads them, so nothing else changes.

## [3.47.0] - 2026-11-28

### Added

- **claude agents show their Claude subscription quota in the Web UI's status strip.** agy has shown
  its Gemini and third-party pools there for a while; claude showed nothing. A claude signed in to a
  claude.ai subscription reports its five-hour and weekly windows as it spends them, and those are
  now shown as `Claude 5h 73% (1h 30m)` and `Claude wk 40% (2d 3h)` — plus `Claude Opus wk` and the
  like where a plan has a per-model weekly limit — with nothing to configure. A claude behind a relay
  (`ANTHROPIC_BASE_URL`) reports nothing, so the gateway asks the relay itself: a one-token request
  to the agent's haiku model, sent from the agent's machine with its own URL and key, read for the
  rate-limit headers a relay in front of subscription accounts passes on. It goes out at most every
  8–12 minutes and only while the agent is in use — never while it is idle, which would open a
  five-hour window early — and a relay without those headers, or a failing one, shows nothing and
  is logged once. A `quotaCommand` still takes precedence.

### Changed

- **A `quotaCommand` row whose pool is not agy's is shown under its own name.** The parser knew
  only agy's two families: any row mentioning Claude was filed under agy's third-party pool, so
  Claude subscription quota showed up as `3P 5h`, and any other name was dropped. Rows are now named
  after their first column — `Claude` → `Claude 5h` / `Claude wk`, `Claude Opus` → `Claude Opus wk`,
  anything else as written — the same pools claude reports by itself. agy's own `Gemini Models` and
  `Claude and GPT models` read exactly as before. A reading whose reset time has passed is no longer
  shown until the next one, since that window has refilled.

## [3.46.0] - 2026-11-28

### Added

- **The Web UI's status line switches the reasoning effort, the way it switches the model.** The
  level sat beside the model as plain text, and only once the harness had reported one — so `default`
  never showed, and a new topic had no way to pick a level before its first message short of typing
  `/effort`. It is now a button right after the model's, drawn like the permission chip, opening the
  current model's levels in the same popover (a bottom sheet on a phone) with the one in use ticked.
  A tap goes through `/effort`'s own path: the same checks and sentences, and the choice is kept with
  the topic. The levels belong to the model, so a model switch redraws the button or takes it away,
  and a model without levels has none. Before the first message it shows what the gateway already
  knows without starting the topic's agent — the topic's own choice, a level pinned in the agent's
  `options`, or what a fresh session of that agent starts at, read once per agent alongside its
  settings. Nothing is per-harness: any agent that reports a `thought_level` option over ACP gets it.

### Changed

- **The Web UI's status chips above the composer take one line on a phone.** On a 390 px screen
  the agent, model, effort and permission chips and the working directory wrapped onto two rows,
  three or four with a long agent name or an account setting, and the context / cost / cache /
  quota readings wrapped under them: up to a fifth of the screen before the transcript got any.
  The chips now stay on one line of shorter pills (24 px drawn, the tap target 32 px tall, taller
  than the 28 px it replaces): when they do not fit, the working directory and then the agent's
  name are cut short first, and only then does the line scroll sideways, with no scrollbar. The
  readings are one line too and scroll the same way; the running cost moves to the end of it,
  since it is the one reading nobody acts on mid-conversation, so a narrow screen loses that
  rather than the cache countdown or a quota pool. Everywhere, desktop included, the directory
  chip shows just the last folder — the whole path cut from the left read as `…orkspace/fleetherd`
  — with the full path in its tooltip and for screen readers, and the permission and effort chips
  show a shield and a gauge instead of the words "Permissions" and "Effort", which stay in their
  tooltips and for screen readers. The desktop row keeps its layout.

## [3.45.0] - 2026-11-28

### Changed

- **Skills takes Reviews' place in the Web UI's mobile bottom tab bar.** The phone drawer's bottom
  bar shows the first three sidebar activities, which made it Topics, Scheduled, Reviews and left
  Skills a tap deeper under More. Skills now comes before Reviews in the activity order, so the bar
  reads Topics, Scheduled, Skills, and More lists Preference suggestions, Reviews, History,
  Settings. A pending suggestion is not lost from view: its count stays on the Preference
  suggestions row and now also shows on the More tab. The desktop activity bar follows the same
  order.

## [3.44.0] - 2026-11-27

### Changed

- **Compact tool-call lists and tap-to-reveal message actions on touch screens in the Web UI.**
  Consecutive tool calls inside a message previously rendered as individual bordered cards with
  per-row margins and tall mobile padding, taking up half a phone screen after a handful of calls,
  while the copy/quote/aside/more action bar stayed permanently visible beneath every message on
  touch devices (including a permanent 54 px bottom gap under every user bubble). Tool rows in a
  `.tools` group now share a single compact list container with thin dividers and ~26 px row height
  on both mobile and desktop while preserving expand-on-click, status icon colors, and Show all. On
  touch devices (`@media (hover: none)` / touch pointer), message action bars now stay hidden by
  default (reserving the user-bubble bottom gap only when shown) and reveal on tapping a message,
  dismissing on tapping elsewhere and ignoring links, buttons, inputs, tool rows, images/attachments,
  and active text selections so native long-press selection stays unaffected; desktop hover and
  keyboard `focus-within` behavior are unchanged.
- **Web UI topic loading now resumes from local cache on direct reloads and pages older messages on demand.**
  Reloading or cold-opening a topic URL previously skipped the IndexedDB transcript cache and
  transferred the entire topic (up to 1,000 messages) in one `sync` frame; initial bootstrap now
  waits up to 300 ms for `aa_cache` so reloads resume via `?last=` (with `resumed` carrying `epoch`
  and initial `commands`), falling back cleanly on restart or backlog overflow. When a full `sync`
  or `GET /api/topic` snapshot is needed, the server now sends only the latest tail window (up to
  60 messages or 256 KiB, minimum 10) alongside `totalCount`, `hasMore`, `oldestSeq`, and
  `recentNonces`, and deduplicates the topic list and command table across multiplexed cold syncs.
  Scrolling near the top fetches earlier pages from `GET /api/messages` (seq-cursor paginated,
  guarded by session/SSO auth) while preserving scroll position, keeping partial reconciliation,
  unread counts, outbox confirmation, `/btw` pairing, and quote/message jumps working across
  unloaded history.
- **Mobile web UI status strip now wraps into two rows instead of scrolling horizontally.** On
  narrow viewports (`<= 640px`), the status pills above the composer previously sat in a single
  `overflow-x: auto` strip that pushed context usage, cost, cache countdown, and quota pools off
  screen behind long agent, model, and option chips. The strip now groups settings (agent, model,
  effort, permissions, agent options, and the working directory pill) on the first row—truncating
  the directory from the left to keep the tail folder name visible, then the model name, and
  wrapping if space still runs out—and places context, cost, cache, and quota info inside a
  dedicated `.st-info` second row that wraps cleanly and leaves no blank space when absent, while
  leaving the desktop layout unchanged.
- **Relaxed the web UI send timeout for slow uplinks.** `sendLimit` previously budgeted 1 s per
  64 KiB (~512 kbps) with a 300 s cap, leaving only ~4 s of margin for a 1 MB upload on a 250 kbps
  link and cutting off larger attachments on slower links. It now budgets 1 s per 16 KiB (~128 kbps)
  and raises both the client cap and `http.Server.requestTimeout` to 3600 s so uploads up to the
  36 MiB `MAX_BODY_BYTES` limit can finish without timing out and retrying from byte zero.

### Fixed

- **Web UI status strip and topic state now restore reliably on cached `?last=` stream resumes.**
  When resuming a cached topic whose room had no live `AgentStatus` push yet, the server's `status`
  event arrived before `resumed` while `session.synced` was still false, causing `paintStatus()` to
  skip bare-status rendering and `api/options?peek=1`, and `finishSessionResume()` never repainted
  the status strip after flipping `synced`. Resume completion now repaints the status strip, pending
  queue, header, stop button, offline-machine note, and history markers, emits `topic.active` for
  downstream tools, seeds `epoch` before adopting cached messages on cold reload, and delivers
  shared globals (`machines`, `commands`, `topics`) before `resumed` on multiplexed streams.
- **Antigravity stream recovery, long-pause tolerance, and continuation error guidance.** Free-tier
  turns can pause for over 70 seconds and close the idle SSE stream cleanly, which previously failed
  after two empty reconnects (~1.5 s); the adapter now checks the interaction status before failing,
  continues reconnecting with bounded backoff while `in_progress` (with immediate cancellation on
  abort), and falls back to recovery if the turn already completed. Stream recovery (`recover()`)
  now also replays missing `code_execution_call` and `code_execution_result` tool events so tool
  bubbles are not lost when a stream drops mid-execution, and continuation 400/404 errors where the
  upstream interaction still exists now suggest sending `/new` if the failure persists.
- **Managed skills deleted or renamed in the skills repository are now retracted from every host.**
  Previously, spawn-time delivery only removed copies and resident links for skills in `archive/`,
  so a skill deleted or renamed directly in the repository left its old copy under
  `~/.fleetherd/skills/<old-name>` and its symlinks in harness skill directories behind (putting
  both the old and new resident skills into agent context). Local and remote delivery now scan
  `~/.fleetherd/skills/` for copies absent from the active skill set and retract them along with
  any gateway-owned links across all harness skill directories, while leaving non-gateway files and
  directories untouched.
- **Sub-agent topics now show their own working directory and agent immediately during their first turn.** Opening a topic via `task-new` (with `--cwd`, `--worktree`, or a non-default agent), scheduled runs, `/fork`, or retry-in-new-topic previously announced the topic before the daemon bound its agent and recorded its working directory, caching the default agent's directory in the web UI's `dirCache` across the first turn's messages and typing updates. `WorkbenchHost.refreshWorkdir` now invalidates that cache and pushes the updated topic row as soon as the daemon finishes binding and setting the working directory.
- **Web UI new-topic launcher now keeps its chosen agent and working directory folded across topic
  switches and page reloads.** Previously, `BannersControllerImpl` kept the launcher's folded state
  only in single-topic memory flags and cleared them on every topic switch, so returning to a new
  topic whose agent and directory were already picked expanded both pickers again even though the
  server still held the binding. `AgentCatalog` now reports whether the topic already has an
  explicitly bound agent (`agentChosen`) and chosen working directory (`cwdChosen`, including an
  explicitly confirmed agent root), and the launcher derives its initial folded state from those
  server-known fields while leaving untouched new topics expanded.
- **Web UI message text selection on touch screens and selection-aware Copy.** The transcript's
  `contextmenu` handler previously intercepted every event with `preventDefault()` and opened the
  custom message menu, which blocked the native text-selection floating toolbar on Android Chrome
  when long-pressing message text, while the menu's **Copy** action always copied the entire message
  markdown. Touch-originated `contextmenu` events now pass through untouched (touch users still have
  the always-visible `⋯` action button on every message), and **Copy** in the message menu now copies
  the active plain-text selection when it falls within that message (stripping UI buttons and chrome)
  while keeping full-message copy when nothing is selected.

## [3.43.0] - 2026-11-27

### Added

- **Scheduled bash tasks can now wake the conversation's agent with their output tail.** Passing
  `--wake` (or `--wake-on any|zero|nonzero|<codes>`) on `fleetherd schedule add` / `edit` (and the
  web UI's task form) turns a bash task into a generic watcher: when a run matches `--wake-on`, the
  gateway posts the result card and sends the run's output tail to the target conversation's agent
  under a single `↳ Scheduled task "<name>" · exit <code> · <duration>` source label with no extra
  gateway prose. Non-waking runs stay quiet in chat while still recording into run history, and a
  stop-loss cap (`--wake-max`, default 3, max 100) plus the 24-hour fixed-session window keep watch
  loops bounded.
- **Gateway-managed git worktrees for sub-agents (`fleetherd task-new --worktree [<name>]`).**
  Coordinators previously had to run `git worktree add` by hand and pass `--cwd <absolute path>`
  when splitting work in one repository. `task-new --worktree [<name>]` now validates the target
  repository and name at proposal time without touching disk, shows the planned worktree path and
  branch on the confirmation card, and creates `<repo root>/.worktrees/<name>` on a new branch from
  `HEAD` on the agent's machine (local or remote) only when the part starts — adding `.worktrees/`
  to `.git/info/exclude` if needed rather than editing `.gitignore`. Created worktrees are persisted
  in `<configDir>/worktrees.json`, listed in `fleetherd tasks`, and cleaned up by a periodic
  15-minute sweep (`git worktree remove` without `--force` and `git branch -d`) only when merged
  into the base branch, completely clean, idle, and at least 1 hour past the last turn's end.
- **One-tap handoff to another agent in a new web UI topic.** When an agent switch is refused
  because the current topic already has a session (via `/cc`-style command, `/agent <id>`, or the
  `/agent` menu), the web UI now attaches a **Continue with `<agent>` in a new topic** action to the
  refusal message (`PlatformCapabilities.handoffAction`). Tapping it opens a new topic bound to the
  wanted agent in the same working directory and seeds the composer with an editable, unsent draft
  naming the earlier agent, session id, working directory, and earlier topic link — keeping the
  gateway out of the new agent's prompt. Other platforms keep the plain refusal text unchanged.
- **Side-by-side live topic editors in the desktop web UI.** Opening a topic via **Open in new
  tab** (sidebar context menu or `Ctrl/Cmd`-click) now keeps that editor pinned to its topic and
  fully live alongside the main sidebar-driven topic tab, whether split side by side (`Ctrl/Cmd+\`
  or tab drag) or stacked in tabs. All open topic editors share a single multiplexed
  `/api/events?t=...&t=...` SSE stream (keeping HTTP/1.1 connection usage to one per browser tab
  while preserving the unchanged single-topic wire format), maintain independent transcripts,
  composers, unsent/outbox retries, pending queues, status strips, and scroll positions, route
  keyboard shortcuts and global commands to the focused editor, mark every visible topic as seen,
  and restore pinned topic editors from `aa_layout` on reload (tablet and mobile stay single-topic).

### Changed

- **Automatic review loops now survive gateway restarts.** Review loops (`task-new --review-by`)
  previously lived only in memory, so every gateway update broke any loop in flight and caused the
  reviewer's `task-verdict` to be refused. Loops are now persisted atomically (`0600`) to
  `<configDir>/review-loops.json` on every state change and restored at startup (dropping with a log
  line any loop whose topics no longer exist), so `task-verdict`, subsequent commit reviews, and the
  `review` column in `fleetherd tasks` carry on across restarts.

## [3.42.0] - 2026-11-27

### Changed

- **Each subagent gets a card of its own.** When a Claude Code agent started subagents, their tool
  calls went into the agent's own tool bubble, one line after another with the agent's calls, and
  every time a subagent ran a tool in the middle of the agent's sentence that sentence was cut and
  carried on in a new message — on 2026-11-14 a background subagent's run read as one bubble of
  three owners' commands between the halves of the agent's replies. Now each subagent's calls go
  into a message of their own, headed `↳ {name}`, edited in place while it runs and marked ✓ or ✗
  with how long it took when it ends; the agent's reply is no longer split by them. The web UI
  draws it as a card — the name, the tool count, Running / Done / Did not finish — folded to the
  newest call until the name is clicked. A foreground subagent ends with the call that started it,
  a background one with the turn (claude-agent-acp keeps that turn open until its background
  subagents are done). Only `claude` agents say which subagent ran a tool, so other harnesses are
  unchanged.

## [3.41.2] - 2026-11-27

### Fixed

- **The external MCP tools say when a call left out its `action`.** A web agent sent `tasks` four
  `new` calls in a row with every field but `action`, and was told only "action must be one of
  open, agents, new, …"; it took that for its `"new"` arriving garbled, blamed the proxy and stopped.
  `tasks`, `sessions`, `messages` and `gateway` now answer a missing action with "action is
  required" and the parameters the call did carry, and an unknown one with the value that came.

## [3.41.1] - 2026-11-27

### Fixed

- **Sidebar activity bar order corrected.** Reordered the top activity bar to
  Topics → Scheduled → Reviews → Skills → History (with Scheduled, Reviews, and Topics on the
  mobile bottom bar and History under More), correcting the `3.41.0` placement that swapped
  Scheduled and History.

## [3.41.0] - 2026-11-27

### Changed

- **Unified settings editor with bidirectional scroll-spy.** Clicking any gateway or device section
  in the Settings sidebar now opens and focuses a single unified Settings tab (`editor:settings`)
  containing all gateway sections and device preferences on one scrollable page, clearing active
  filters when needed to scroll to the target section; scrolling the page updates the highlighted
  sidebar item automatically (instruction files remain in their dedicated multi-file editor).
- **Exact total conversation count in the History sidebar.** `HistoryStore.count()` (backed by a
  partial `sessions_list_idx` index excluding review sessions and a write-invalidated in-memory
  cache) and `HistoryPanelPage.total` now supply the library's exact conversation count instead of
  showing only the loaded page floor (`50+`).
- **Compact sidebar filter and sort controls.** Status chips in Topics, Scheduled, and Skills now
  live inside the collapsible Filter panel rather than occupying an always-visible pinned row, and
  `FilterBar` replaces the separate sort `<select>` and direction button with a compact sort button
  beside Filter that opens a checked menu (`sort fields`, separator, `Ascending` / `Descending`).
- **Scheduled moved after Skills, and narrower scrollbars.** The activity bar now orders views as
  Topics → History → Reviews → Skills → Scheduled (promoting Reviews to the mobile bottom bar and
  placing Scheduled after Skills in More), and scrollbars are narrowed from `10px` to `7px`
  (`scrollbar-width: thin` fallback).

### Fixed

- **Mid-turn disconnect/reconnect notices no longer stay pinned at the bottom behind later progress.**
  `TurnRunner` now seals the open accumulating tool bubble (`ToolRenderer.sealBubble`) and rotates the
  active `StreamBuffer` segment whenever `onNotice`, `onPermission`, or `onElicit` posts into a
  conversation lane, so subsequent tool progress and streamed text open new bubbles below the notice
  instead of editing an older bubble above it.
- **Mobile own-message action bar no longer renders inside the user bubble.** Below `640px`,
  `.m.own > .msg-actions` is anchored outside and right-aligned beneath the blue message bubble with
  matching bottom spacing instead of sitting inside the bubble and widening short messages.

## [3.40.0] - 2026-11-27

### Added

- **Custom skill categories in the web UI, CLI, and external MCP.** Skills already stored free-form
  categories in `metadata.fleetherd-category`, but only manual frontmatter edits or auto-review
  could assign one. The skill editor now includes a Category control (with existing-category
  suggestions and custom input; clearing it returns a skill to uncategorized), the New Skill dialog
  accepts an optional category, and `fleetherd skills create --category <group>` /
  `fleetherd skills category <name> [group]` (plus the trusted MCP `skills` tool) expose the same
  path.

### Fixed

- **The web UI skills list now refreshes on mount even when cached.** Loading the cached list from
  `localStorage` set `fetchedAt`, which caused `SkillsViewPanel.init()` to skip calling `/api/skills`
  until the user clicked Refresh manually; newly added skills now appear automatically while still
  rendering the cached list immediately. Uncategorized skills are now labelled "Other" / "其他" and
  can be filtered directly in the category filter bar.

## [3.39.1] - 2026-11-26

### Fixed

- **Sidebar title bar no longer piles up every view's buttons when the sidebar starts closed.**
  On phones (and any layout where the sidebar begins hidden), each sidebar view registered its
  title-bar action bar during `init()` while its root element was still unhidden and `PanelRef`
  carried no `isVisible` flag, and the subsequent sync never fired `onDidVisibilityChange(false)`
  because the engine already considered those panels hidden. `PanelRef` now exposes `isVisible`
  and the dock hides panel roots before `init()`, so only the active visible view mounts its
  actions in the sidebar header.

## [3.39.0] - 2026-11-26

### Changed

- **The web UI is a workbench.** Six betas, listed below, replaced the single-page client with a
  dockable workbench: views that move between the sidebars and the bottom panel, editor tabs and
  split groups, a command palette, VS Code Modern themes, and on phones a slide-out drawer with
  bottom tabs. A new topic picks its agent and folder on one page, and the sidebars keep their
  buttons in the title bar. The client is now typed modules, bundled on demand. Web UI plugins
  (`platforms.web.plugins`) arrive with it, off by default: they run as the gateway's own code,
  with no sandbox (`docs/webui-plugins.md`). Nothing changed after beta.6; the beta entries list
  every change and fix.

## [3.39.0-beta.6] - 2026-11-26

### Changed

- **A new topic folds into two rows, each opened on its own.** beta.5 folded the agent and the
  folder into one summary line with a single Change button that reopened both. The agent now folds
  to a row of its own (`Agent cc@myhost [Change]`), and the folder keeps the top of its picker —
  the title and the agent and host badges — with the chosen path in place of the hint and its own
  Change button. Each opens only its own part.
- **The folder picker chooses from its path bar.** The row under the path that repeated the folder
  being browsed, with its tags and a "Use this folder" button, is gone; a Select button at the end
  of the path bar does the same, highlighted when that folder is already the chosen one. This is
  the same picker as `/cd`'s, so both change.
- **Scheduled sessions can be marked read at once.** The Sessions tab of Scheduled had a Mark all
  read button that never appeared, because the page never handed the view what it needed to
  offer it. It is now in the title bar beside Refresh, as in Topics.

### Fixed

- **Switching a new topic to an agent on another machine no longer keeps the old folder.** A
  folder picked for an agent on one machine stayed recorded when the topic moved to an agent on
  another, so the summary showed a path that did not exist there and the picker failed with "no
  such file or directory". Moving machines without naming a folder now starts from the new agent's
  own; moving between agents on one machine still keeps it, as a retry already did.
- **`/super` works again on a host whose first agent after an update has no skill directory.**
  The bundled skills' files are copied once per version, and that copy was recorded as done even
  when the first agent started on the host — a custom harness such as a web agent — had nowhere to
  link them, so nothing was copied. Every later agent linked `super` to a directory that was never
  written, and the skill vanished from every harness on that host. The files are now copied by the
  first agent that has a skill directory to link them into.

## [3.39.0-beta.5] - 2026-11-26

### Changed

- **A new topic folds away what has been picked.** The agent cards and the folder browser stayed
  open after the choice, filling most of a phone's screen above the composer. Picking an agent now
  folds the cards and picking a folder folds the browser; the summary line keeps showing both, and
  its Change button opens them again.
- **The agent tag in the topic list no longer stands out.** It was a filled coloured chip on every
  row, the loudest thing in a long list. It is now dim text in the same line as the host and
  folder (`cc · myhost · project`), with only a faint tint of the harness colour.
- **Sidebar buttons sit in the title bar.** History, Schedules, Reviews and Skills each drew a
  row of their own under the title, repeating the title or a count ("30 sessions", "50 reviews")
  beside Refresh and New. Those buttons are now in the sidebar's title bar next to its menu, the
  way Topics already had them on desktop, and the rows are gone. On phones Topics' New, Select and
  Clear moved up there too.
- **Phones get the bottom tabs back, inside the drawer.** beta.4's drawer brought the desktop's
  vertical rail along, which took a column of an already narrow screen. The drawer now ends in
  beta.3's tab bar — Topics, History, Schedules and More, with Reviews, Skills and Settings under
  More — and the filter chips are compact enough to fit on one row instead of scrolling sideways.

### Fixed

- **A topic's menu stays where it opened.** Opening a row's menu and then letting the list repaint
  — the age ticking over, another topic updating — replaced the button the menu was anchored to,
  so the menu jumped to the top-left corner or closed. It now stays put until it is dismissed, in
  the topic list and in the schedules list.
- **The time and the menu button no longer overlap.** Hovering a row laid the menu button on top
  of its age; the age now gives way to the button without the row moving.
- **Scrollbars look the same everywhere.** The page's scrollbar colours were set with the standard
  properties, which make Chromium 121 and later ignore the slim square scrollbar the stylesheet
  defines, so Chromium drew its own native scrollbar instead — thick and rounded on phones. The
  standard properties now apply only where the browser has no other way to style scrollbars.

## [3.39.0-beta.4] - 2026-11-25

### Changed

- **Phones get the slide-out sidebar back.** The workbench gave phones a list screen with bottom
  tabs (Topics, History, Schedules, More) and opened each topic as a separate screen with a back
  button, so moving between topics meant two screens every time. Below 640px the topic is now the
  main screen and the same sidebar the desktop has — Topics, History, Schedules, Reviews, Skills,
  Settings — slides in from the menu button or the left edge, and closes on a pick, a tap outside,
  a swipe or the back gesture. The separate phone shell is gone.
- **A new topic picks its agent and its folder on one page.** beta.3 went back to choosing an agent
  first and a folder after it, because beta.2's grid of every directory was a wall of long paths.
  The launcher now has the agent cards and, below them, a folder browser for the chosen agent that
  shows one level at a time with the `/cd` picker's breadcrumbs, up and filter; either can be
  picked first, and the first message starts in both.
- **Larger default text.** The workbench had set everything to 13px. Messages and the composer are
  back at 15px and the rest of the interface at 14px, with the sizes kept in a few shared tokens.
- **Running is blue again.** A running topic's dot, age and badges, the Run filter and the status
  bar had turned green, the colour that means done; they are bright blue, and an idle topic whose
  agent is still up keeps the dim blue the sidebar uses for it.

### Fixed

- **A message sent with Send now no longer vanishes.** Tapping Send now on a queued message while
  a turn was running delivered it to the agent but dropped it from the page, and it was not in the
  history after a reload either: the queued copy was discarded before its delivery was recorded.
  It now shows in the transcript where it was delivered.
- **Topics open at the newest message, and open from the cache.** On phones a topic opened at its
  first message, because it scrolled to the bottom while still hidden; and every switch fetched
  the whole topic again instead of painting what the page had cached and fetching only what was
  new. A second open of a long topic now shows in about 0.15s instead of 1.2s on a slow network.
- **Typing, streaming and switching topics no longer stall the page.** Each keystroke made the
  browser lay out the whole transcript, a long transcript highlighted every code block before it
  showed, and every list update rebuilt the whole topic list, even while it was hidden. Code blocks
  are now highlighted as they scroll near the screen and only changed rows of the list are
  redrawn. Measured on a slowed-down CPU with 86 topics and a 150-message transcript, time spent in
  long tasks fell by 94–98% while typing, 72–88% while a reply streams in, and 30–38% when
  switching topics.

## [3.39.0-beta.3] - 2026-11-25

### Changed

- **New topics pick their directory with the folder picker again.** beta.2 laid every directory of
  the chosen agent out as a grid of path buttons; with dozens of long paths it was a wall to read.
  Tapping an agent card now sends `/agent` as before the workbench, and the gateway answers with the
  same folder picker `/cd` uses — breadcrumbs, up, filter. The agent catalogue no longer carries
  each agent's directory list.
- **A failed topic leaves Needs you once you have looked at it.** A failure used to stay there until
  the next turn, however often it was opened, so the group filled with topics already read. It now
  clears the way a finished reply does: when the topic is seen after the failure. Sub-agent
  tracking is unchanged — the agent waiting on a failed part has not seen it, so `fleetherd tasks`
  still reports it until the next turn.
- **Quieter tab counts, and one sidebar header for Topics, Skills and Schedules.** The counts beside
  **All** / **Starred** were solid accent pills that drew the eye more than the labels; every
  segmented control now shows them as plain secondary text. Skills' **Resident** / **Library** and
  the Schedules header (search, filter, sort, state chips) now use the same segmented tabs and
  filter bar as Topics, so the three sidebars line up instead of each drawing its own.

### Fixed

- **Choosing an agent on a new topic switches in place, and its model and settings can be picked
  right away.** beta.2 posted each pick to the setup endpoint, waited for the answer, then rebuilt
  the launcher and repainted the whole topic list, and the status line never offered the new agent's
  model or account. A pick is the `/agent` command again, and the status line shows that agent's
  switches as soon as it is chosen.
- **Sidebars and panels reopen at the width they were closed at.** Hiding and showing the sidebar
  (or the secondary sidebar and bottom panel) brought it back at a narrow default; a sidebar saved
  as collapsed now also stays collapsed on reload, and split editor groups keep their proportions
  when the window is resized.
- **Editor tabs switch again.** The tab strip captured the pointer on every press to be ready for a
  drag, which sent the click to the strip instead of the tab, so only the newest tab could be
  shown; the pointer is now captured only once a drag actually starts.

## [3.39.0-beta.2] - 2026-11-25

### Added

- **One-step new topic setup, review revert, file tree git badges, and status-line permissions.**
  New topics now show both agent cards and a working-directory grid upfront so you can pick an agent
  and directory before sending anything — without echoing `/agent` or `/cd` into the transcript or
  disturbing an existing draft. Review detail views now display reviewer, model, message count,
  duration, and inline diffs for applied skill changes, with a confirmed **Revert** button to roll
  back an applied skill commit in place. The file tree now surfaces git status badges (`M`, `A`,
  `?`, etc.) for changed entries inside git repositories, the status line above the composer adds a
  clickable **Permissions** chip, and the status bar and mobile **More** screen show the daemon
  version.
- **Quick schedule presets in the task editor.** Added **Daily**, **Weekly**, and **Interval**
  presets alongside custom cron and one-off schedules so common recurring timings generate cron
  expressions directly in the editor.

### Changed

- **Page-by-page workbench alignment and mobile stack shell polish.** Aligned desktop, tablet, and
  mobile layouts across the shell, topic list, composer, tools, skills, and settings views: unified
  mobile large-title headers and bottom action sheets, replaced remaining inline SVGs and hardcoded
  colors with shared icons and theme tokens, and moved the terminal plugin into the on-demand extras
  bundle to keep initial page load lean.

### Fixed

- **Workbench layout restoration and mobile state sync.** Kept the tablet sidebar drawer collapsed
  on reload when a saved layout is restored, restored the desktop topic editor when switching back
  from mobile detail view, and kept mobile **More** connection and notification toggles synchronized
  with live stream and push state.

## [3.39.0-beta.1] - 2026-11-25

### Added

- **Web UI dockable workbench, VS Code Modern themes, and multi-window workflows.** Rebuilt the
  browser UI as a modular workbench with a primary sidebar, secondary topic-tools sidebar, bottom
  panel, status bar, and draggable multi-group editor grid (`DynamicDockEngine`) with four-way
  splits, tab reordering, cross-part view moves, `aa_layout` persistence/reset, keyboard layout
  commands (`Mod+\`, `Mod+1/2/3`, `Mod+B`, `Mod+Alt+B`, `Mod+J`), responsive desktop/tablet/mobile
  breakpoints (preserving single-column `StackShell` on phones), and VS Code Dark Modern / Light
  Modern `--fh-*` color tokens.
- **Command palette and window polish across built-in tools.** Added `Mod+K` topic quick-open,
  `Mod+Shift+P` command palette, and `Mod+/` keyboard shortcuts overview; message action bars and
  one-click side-by-side turn diff; per-file diff tabs with hunk navigation and multi-comment
  staging; multi-file editor tabs with dirty indicators, 409 conflict banners, and reveal-in-tree;
  multi-tab terminals with rename and move-to-secondary/editor actions; settings search and
  modified-item markers, skill history diffs, scheduled task run tables, unified list keyboard/batch
  operations, and highlighted search inside read-only history transcripts.
- **External Web UI plugin system (`platforms.web.plugins`).** Added opt-in external plugins
  configured strictly via `config.yaml` (default `[]`), with manifest validation, safe directory
  containment checks (rejecting `files.roots` and agent workdirs), GUARDED `/plugins/<id>/` static
  asset allowlisting and `/api/plugins/<id>/` server routes, `PluginHost` (topics, events, SSE push,
  isolated 0600 storage, and mandatory `[plugin:<id>]` attribution prefix), error-isolated frontend
  loading, `fleetherd doctor` warnings, `dist/webui-plugin.d.ts` type generation, an example plugin
  (`examples/webui-plugin-hello/`), and English/Chinese plugin documentation (`docs/webui-plugins.md`).

### Changed

- **Web UI client architecture and on-demand bundling.** Replaced the monolithic `legacy-app.ts`
  and legacy `panels/` with 13 typed built-in plugins under `src/platform/webui/client/`, enabled
  full TypeScript and ESLint enforcement across the client, split lower-frequency built-in plugins
  into an on-demand `workbench-extras-*.js` chunk keeping `app-*.js` gzip under the 160 KiB budget,
  and added a Playwright E2E suite (`smoke`, `workbench`, `dock`, `plugins`) in `test/e2e/webui/`.

## [3.38.0] - 2026-11-24

### Added

- **Web UI Starred tab (`Topics | Starred | History`).** Added a dedicated **Starred** tab to the
  sidebar header so offline starred topics move out of the main **Topics** list into **Starred**,
  keeping the main switcher focused on current work while preserving quick access to saved
  conversations. Starred conversations that are active (needs attention or running) or have a
  resident idle agent continue to appear in both **Topics** and **Starred**.

## [3.37.3] - 2026-11-23

### Fixed

- **Recover custom session options (such as multi-account pickers) after a failed probe.** Previously,
  if an agent's initial `ModelCatalog` probe failed (e.g. a remote host was offline or its daemon had
  not started yet), the empty option list was permanently cached for that agent definition and ignored
  subsequent live sessions until a reload replaced the definition. Failed probes now back off for 60s
  instead of locking out permanently, and recover immediately once a live session reports options.

## [3.37.2] - 2026-11-23

### Changed

- **Web UI queued-message UX: card-only Send now with interrupt confirmation, and direct optimistic queuing.**
  Removed the bottom composer **Send now** button so immediate send lives exclusively on each queued
  message card. For non-steerable turns (`reason: 'turn'`), clicking **Send now** on a card now opens
  an inline secondary confirmation (**Stop turn & send** / **Cancel**) that aborts the running turn
  and dispatches the queued message next. Messages sent while a turn is running now render directly
  into the pending queue tray instead of flashing as a normal transcript bubble before moving to the
  queue (falling back to a failed bubble only if the request errors).

## [3.37.1] - 2026-11-23

### Fixed

- **Auto-close the working directory picker and lock workdir once a session starts.** Sending a
  message into a conversation now automatically retires any open working-directory picker (collapsing
  the Web UI folder browser and stripping buttons on chat platforms), and `/cd` or stale picker
  clicks are refused once a session has started — prompting the user to run `/new` or open a new
  topic to switch directories.

## [3.37.0] - 2026-11-23

### Added

- **Recallable mid-turn message queue and immediate send.** Messages sent while a turn is running
  are now held in the gateway until the active tool finishes (or a 3-second grace window when no
  tool is active) instead of being pushed to the harness immediately — making them recallable
  across all harnesses before they reach the agent. Added `/recall` (`/unqueue`) and `/sendnow`
  slash commands for all platforms, plus an immediate-send option (`immediate: true` / composer
  **Send now** button) that matches the previous instant-steer behavior. In the Web UI, queued
  messages stay pinned at the bottom above the composer in a visually distinct tray with per-item
  **Send now** and **Recall** actions (refilling an empty composer on recall).

## [3.36.1] - 2026-11-23

### Added

- **ACP embeddedContext file forwarding.** Agents declaring `promptCapabilities.embeddedContext: true` now receive persisted non-image attachments (up to 10 MB per file / 20 MB per prompt) as standard ACP `resource` (`blob`) blocks alongside the existing saved-path lines, enabling browser-backed agents (such as Gemini and Muse driven through a browser) to upload arbitrary files directly.

## [3.36.0] - 2026-11-23

### Changed

- **Interactive Web UI directory browser with parent & subfolder navigation.** Replaced the flat
  button grid shown after selecting an agent (or running `/cd`) in the Web UI with a dedicated
  structured directory picker (`WorkdirScreen`). Users can now climb to parent directories,
  drill into arbitrary nested subdirectories, jump via clickable path breadcrumbs or back to the
  agent's default root, filter long folder lists locally, and either enter a subfolder or select
  it in one click — on both local and remote hosts. Chat platforms keep the existing flat button
  menu unchanged.

## [3.35.1] - 2026-11-23

### Changed

- **Allow editing scheduled tasks while a run is in flight.** `schedule edit` and the Web UI task
  page no longer block edits while the task is currently running. Before writing, `ScheduleService`
  rebases the edited configuration onto the task's latest runtime state (`runs`, `lastRun`,
  `history`, `lastPlannedAt`, `state`, and `daySession`), and `rememberDay` checks that the task
  still shares the same daily topic scope before attaching a newly opened topic — so in-flight runs
  keep their completion records and updated prompts/schedules take effect cleanly on the next run.

## [3.35.0] - 2026-11-22

### Added

- **Dedicated onboarding & deployment skill (`skill-setup/SKILL.md`).** Added a standalone
  `fleetherd-setup` skill published in the package tarball and linked from `README.md` /
  `README.zh-CN.md` so any coding agent can run preflight checks, install fleetherd (native
  tarball or Docker gateway-only), write `config.yaml` + `.env` without interactive `setup`,
  validate with `fleetherd doctor`, and start the daemon cleanly. Kept out of `BUNDLED_SKILLS`
  so already-running agents do not pay context overhead for initial-setup instructions.
- **Improved native Windows support.** Switched Windows IPC to deterministic named pipes
  (`\\.\pipe\fleetherd-<hash>`), enabled `.cmd` + POSIX reverse-CLI shims and `Path`/`PATHEXT`
  resolution, added safe `.cmd`/`.bat` spawn handling with `windowsHide`, switched Windows
  directory links to NTFS junctions, added `%ComSpec%` + `taskkill` support for scheduled/quota
  commands and `scripts/stop.mjs`, fixed cross-platform path assertions in `load.test.ts` and
  `doctor.test.ts`, and documented native Windows vs. WSL2 boundaries in `docs/configuration.md`.

### Changed

- **Refreshed `skill/references/config.md` to match the current config schema.** Documented
  `locale`, `session.idleTimeoutMs`, `podModels`/`podPermissions`, five-level `permissions`,
  `agents[].connect`/`instructions`/`options`/`contextWindow`/`contextBudget`, Web UI
  `sso`/`terminal`/`files`/`instructions`, `autoRenameThread`, `delegation`, `review`, `skills`,
  `mcp` (including `trusted: true`), `display`, `title`, `voice` (`openai-audio` + `cleaner`),
  and `workdir`.

## [3.34.2] - 2026-11-22

### Changed

- **Send 24 kbps Opus WebM directly for Web UI voice dictation and cap OpenAI cleanup `max_tokens`.**
  Reverts browser-side WebM-to-16 kHz WAV transcoding so recordings stay ~14x smaller over the wire
  (native Whisper endpoints such as Groq and OpenAI accept `audio/webm` directly) without client
  decode/resample latency, and sets `max_tokens` proportionally to transcript length (`64–512`) on
  OpenAI `/chat/completions` cleanup requests to avoid per-minute output-token rate-limit retries.

## [3.34.1] - 2026-11-22

### Fixed

- **Encode WebM voice recordings as 16 kHz mono WAV in the browser before dictation upload.**
  Chromium's `MediaRecorder` emits `audio/webm`, which OpenAI-compatible gateways without `ffprobe`
  (such as `new-api`) reject when calculating audio duration. The Web UI now decodes and resamples
  WebM recordings into 16 kHz mono PCM WAV via Web Audio API before calling
  `POST /api/voice/transcribe`, falling back to the original container when Web Audio is absent.

## [3.34.0] - 2026-11-22

### Added

- **Fast OpenAI-compatible voice STT, dedicated cleanup model, and Web UI composer dictation.**
  `voice.transcriber` now supports `format: 'openai-audio'` (`POST <baseUrl>/audio/transcriptions`
  multipart upload with `vocabulary` priming and optional `language`) alongside the existing
  `gemini` format, and an optional `voice.cleaner` block (`format: 'openai' | 'gemini'`) decouples
  spoken-to-written cleanup from the transcription model so fast STT + fast text LLMs can finish in
  ~1–2s instead of waiting on a slow multimodal model. In the Web UI, 🎤 recordings now record at
  24 kbps Opus and call `POST /api/voice/transcribe` to fill the cleaned text straight into the
  composer input (showing latency and raw transcript in the status note) so you can edit or press
  Enter immediately, falling back to audio attachment upload when `voice:` is not configured.

## [3.33.0] - 2026-11-22

### Added

- **Full external MCP capability via per-caller `trusted: true`.** Callers in `mcp.callers[]` can
  now opt into `trusted: true` (default `false`, preserving existing read-only / card-gated defaults
  for untrusted callers). When enabled: `tasks` unlocks `send` (`interrupt`/`forward`), `new`
  automatic review loops (`reviewBy`/`review`/`rounds`), full `read` filters (`role`/`turns`/`since`/`grep`),
  and honours `/setting delegation` on `hosted` (`agents:`) topics; `skills` unlocks full CRUD,
  history, revert, archive, restore, and pin/unpin in place; and callers may also enable `schedule`,
  `send_file`, `messages` (`channels`/`send`/`reply`/`edit`/`react`/`delete`/`fetch`/`thread`/`ask`/`voice_log`),
  and `gateway` (`pods`/`pod_add`/`pod_remove`/`reload`).

### Changed

- **Agents and trusted external MCP callers can now change `fleetherd-resident`.** Relaxed
  `assertResidentUnchanged` in `skills-store.ts` so interactive agents (and `trusted: true` external
  callers) can promote or demote resident skills directly while keeping the guard in place for
  unattended automatic skill review (`by.kind === 'review'`).

## [3.32.1] - 2026-11-22

### Fixed

- **Restore default ask-reminder copy in English i18n catalog** so 30-minute pending-question
  reminders match `DEFAULT_ASK_REMINDER_TEXT`, and update settings/WebUI tests for the new
  `locale` setting row and `data-i18n` markup.

## [3.32.0] - 2026-11-22

### Added

- **Full project internationalization (`en` / `zh-CN`).** Added a pure, zero-dependency core
  i18n layer (`src/core/i18n/`) with domain catalogs (`settings`, `runtime`, `menus`, `workflows`,
  `cli`) and a live-reloaded `locale` option in `config.yaml` (also editable live via `/setting
  locale`). The WebUI settings page, permission level descriptions, Agent running/reconnecting/stop
  notices, tool-bubble stop marks, `/btw` footers, busy `/usage` snapshots, retry/reconnect buttons,
  slash commands and menus (`/help`, `/agent`, `/model`, `/effort`, `/cd`), sub-agent confirmation
  cards, scheduled task cards, voice transcript cards, Web Push notifications, and CLI `setup` /
  `doctor` / `start` prompts all support English and Simplified Chinese. WebUI requests now pass
  `X-Fleetherd-Locale` so switching language in the browser immediately updates the settings page
  as well, and remaining untranslated WebUI copy (code-block copy button, `Side tasks` header,
  `this topic` badge) has been wired into i18n.

## [3.31.0] - 2026-11-22

### Added

- **Read-only `sessions` tool on the external MCP entrance.** Callers configured with `sessions`
  in `mcp.callers[].tools` can now list, search, and read the gateway's conversation library
  (`list`, `search`, `read`) over the external HTTP MCP endpoint without write access or shell
  execution. Reuses `sessions`'s reverse-command validation and `HistoryStore` lookup (including
  full topic keys such as `web:main/2e233c24` and unambiguous 8-character short topic IDs), so
  external web agents can inspect referenced conversations directly.
- **`SIGHUP` hot reload for the daemon and host wrapper.** The daemon now listens for `SIGHUP`
  on POSIX platforms and runs `reloadAll()` in place (re-reading `config.yaml`, `.env`, and remote
  `pod.yaml` without restarting or requiring `FLEETHERD_TURN_TOKEN`), ignoring signals while
  shutting down or draining. The host-side Docker wrapper (`docker/fleetherd-host`) adds
  `fleetherd reload` to send `SIGHUP` to the container and print the resulting `[reload]` log line.

## [3.30.0] - 2026-11-22

### Added

- **WebUI theme system (`System` / `Dark` / `Light`).** All hardcoded colours in the WebUI
  stylesheet and CodeMirror syntax highlighter are now semantic CSS custom properties with
  `dark` and `light` palettes plus `@media (prefers-color-scheme: light)` support, making
  additional themes a single `[data-theme="..."]` block. A tiny external boot script in `<head>`
  applies the saved preference (`fh_theme` in `localStorage`) and updates `<meta name="theme-color">`
  before first paint with zero flash while keeping the strict `script-src 'self'` CSP unchanged.
  Switch themes anytime from **⚙ Menu → Theme**.
- **WebUI internationalization (`en` and `zh-CN`).** Added a zero-dependency i18n layer under
  `src/platform/webui/client/i18n/` (`en` as the default fallback and type source, `zh-CN`
  type-checked for key parity at compile time) covering the static HTML shell, login gate,
  sidebar/composer/modals, and all seven panel modules. Switch languages in place without
  reloading via **⚙ Menu → Language** (persisted in `localStorage` under `fh_lang`, falling
  back to `navigator.languages` and then `en`).

## [3.29.0] - 2026-11-22

### Added

- **Stdin (`-`) support for long-text CLI commands.** `task-new` (`<text>` and `--review`),
  `task-send`, `schedule add`/`edit --prompt`, `skills create --body`, `skills patch`/`write-file
  --content`, `send-message`, `reply`, and `edit-message` now accept `-` to read their text from
  stdin (e.g. `fleetherd task-new --title "x" - <<'EOF'` or `< file.md`), eliminating temporary
  files and shell-quoting errors on both local and remote hosts. The CLI fails closed if stdin is
  a terminal (including remote TTYs forwarded via `FLEETHERD_STDIN_TTY=1`), empty, or requested by
  more than one argument in the same command; MCP tools remain unaffected.
- **8-character short topic IDs in `sessions read`.** `HistoryStore.findSession()` now resolves
  unambiguous 8-hex-character topic suffixes (e.g. `aa1b2724` matching `web#main#aa1b2724` or
  `web:main/aa1b2724`), matching `task-read` ergonomics; ambiguous suffixes fail loudly with all
  matching `#id (key)` candidates.
- **Every agent can see the skill library's names on its first turn.** The names were only at the end
  of the `skills` tool's description, and most agents never read that before starting: Claude Code
  defers MCP tools behind its ToolSearch, and Codex, OpenCode, Antigravity and CodeBuddy do not show
  a deferred tool's description at all. Two changes, one line: the three native tools now carry
  `_meta["anthropic/alwaysLoad"]: true`, which Claude Code (2.1.330, measured) honours by loading
  them up front, and the bundled `fleetherd` skill — which every harness lists before the first turn —
  ends its description with the same `In the library: …` line, rendered per skill directory from
  the library skills that reach every harness reading it on that machine. The package's
  `skill/SKILL.md` is never edited: the copy lives in `~/.fleetherd/bundled/` (on a host, in that
  version's own directory), is rewritten only when the line changes, and stays as shipped when the
  library has nothing for that machine. The rewrite is checked by parsing it back as YAML, and steps
  down to counts, then to no line, rather than pass the Agent Skills spec's 1,024-character
  description.

### Changed

- **Eliminated two-hop `Skill -> help` discovery for common commands.** `skill/SKILL.md` now
  includes a compact one-line command signature reference for `tasks`, `sessions`, and `skills`
  (plus stdin `-` usage), and `skill-super/SKILL.md` no longer requires an upfront
  `fleetherd help tasks` call, adds guidance to batch independent `task-new` calls in parallel,
  and clarifies `task-read --tail` semantics.
- **Aligned `--tail` across `sessions read` and `task-read`.** `sessions read --tail <n>` now
  works with any `--role` or without `--role` to return the newest `n` matching messages (oldest
  first, matching `--limit`, while keeping `--role tool --tail <n>` unchanged). Fixed `task-read
  --tail <n>` missing its integer parser on the CLI so `--tail 20` is no longer silently dropped.
- **A skill search that finds nothing names what there is.** It answered with category counts
  (`the library has: 运维 6, 开发 2`), which told an agent there was something but not what to ask
  for. It now answers with the same line as the tool's description — the library skills that reach
  the asking agent, or the external caller, by name, and counts only past 40 names.

## [3.28.1] - 2026-11-22

### Fixed

- **Web UI reliably resumes new messages after mobile backgrounding.** Mobile browsers freeze JS
  timers soon after a tab is backgrounded, so the 15 s `park` timer never fired and returning to the
  page left `EventSource` attached to a dead or half-open TCP socket with no reconnect until a manual
  reload. The page now tracks wall-clock time spent hidden, reconnects immediately on return whenever
  the tab was away for at least `PARK_MS`, the stream is not open, a retry backoff is pending, or the
  page wakes from `pageshow` (bfcache) / `online`, and runs a client-side liveness watchdog driven by
  named `event: ping` heartbeats from the server.

## [3.28.0] - 2026-11-22

### Added

- **Web UI conversation reference copy.** Every topic row's `⋯` menu (in both the Topics sidebar and the Sessions tab), every History row, and the chat header now offer a one-click copy of `<title> (<instance>:main/<id>)` (or `<title> (#<id>)` for History entries), matching the IDs `fleetherd sessions read` accepts so an operator can point another agent at a prior conversation without looking up its ID.

## [3.27.1] - 2026-11-21

### Changed

- **Web UI hides the Fork menu item for agents that do not support `session/fork`.** Previously the
  topic row menu always showed **Fork**, even on agents whose ACP `initialize` declared no fork
  capability (so clicking it only produced a refusal). `ModelCatalog` now caches each agent's
  `canFork` capability once observed and forwards it on `Topic.agent`, so the row menu omits **Fork**
  whenever `canFork` is `false`.

## [3.27.0] - 2026-11-21

### Changed

- **A connect agent that goes away mid-turn is waited for, not failed.** A restart of its service
  used to fail every turn on it at once — `connect ECONNREFUSED`, a queued turn included — and each
  needed a person to send "continue". Now a dropped connection or a refused dial is tried again for
  up to two minutes (1, 2, 4, 8, then every 15 seconds; a container restart takes about 15), the
  session is loaded again and the turn picks up where the service left it, with nothing in the chat
  for a blip and one ⚠️ line, then a ✅, past ten seconds. The gateway never sends the message again
  on its own: an agent that declares `agentCapabilities._meta.fleetherd.promptId` gets an id with
  every prompt — the same for a Resend of it — and is asked to pick up that prompt, which it refuses
  with `data.notSent` if it never took it, and only then is the prompt sent, under the same id. An
  agent that declares only `reconnectTurn` is picked up once the turn showed reply text, since before
  that a queued turn looks like a running one; other agents are unchanged. Only when the window is
  over does the turn end in ❌ with its Reconnect / Resend buttons, as before.

## [3.26.0] - 2026-11-21

### Added

- **`task-agents <agent>` shows one agent in full, so a coordinator can choose before it proposes.**
  `task-new --model` and `--option` took only values the agent offers, but nothing said what those
  were: an agent learned them by being refused. Now `task-agents <agent>` (and the external MCP
  entrance's `agents` with `agent`) lists that agent's models with the default marked, every setting
  with all its values and the agent's note on each (an account's quota), its permission level, how
  many turns are running on it now and whether it is waiting out a usage limit. It reads a fresh
  session of that agent — the only one that lists a setting's every value — so it takes a few seconds
  on a cold agent and gives up after 45 seconds, saying why; callers asking about one agent at once
  share that session. Plain `task-agents` still reads only the config. A setting id `--option` does
  not know is now refused with every setting's values too, not just their names.

### Changed

- **The status strip's quota is read once the agent is up, and after every turn.** It was read as
  a turn started, at most once a minute per agent. A web agent's browser is often still opening
  then, so its quota command had nothing for that account and the strip went blank for the whole
  turn — most turns of a conversation that had sat idle a few minutes. Now a turn's start shows
  the last reading, the session's first output reads anew, and so does the end of every turn,
  stopped or failed ones included. Reads of one source never overlap, and one begun in the last
  10 s answers in place of a new one, so conversations finishing together share a run.

## [3.25.0] - 2026-11-21

### Added

- **A sub-task can pick the agent's own settings: `task-new --option key=value[,key=value]`.** An
  agent with settings of its own — the account a web agent works under, say — could be handed a
  sub-task only on whatever its default was, so the person had to open the topic and switch it by
  hand before the first message, or let the part run on the wrong account. The settings are checked
  against what the agent offers when proposed, in the same probe as `--model`, and a setting or value
  it does not offer is refused with its choices and their notes (an account's quota); the card shows
  them after the model; and they are applied before the first turn, strictly — one the agent refuses
  fails that part with the reason in its topic instead of running on the default. The external MCP
  entrance's `tasks new` takes the same as `option`.

### Fixed

- **The settings page knows what a `connect` agent reads.** Since 3.21.0 a connect agent is sent
  `common.md` and its `<id>.md` in `initialize`, but the instruction editor still went by where a
  harness's file is placed, and a connect agent has none: its card said *Its harness reads no
  instruction file the gateway knows of*, its layer file was listed under **Instructions no agent
  reads** as if left behind, a layer not written yet could not be created from the page, and a
  `common.md` save did not measure its layer against the size cap. The layer is now worked out in
  one place for both the sending and the editor, so the card lists both files, the layer is never
  an orphan, the cap counts it, and a save says the agent gets the new text with its next session.

## [3.24.2] - 2026-11-21

### Fixed

- **Preserve `caller.agents` during external MCP bearer authentication.** `ExternalMcp.authenticate()` previously reconstructed the matched caller with only `{ name, tools }`, dropping the `agents:` allowlist read by `usableCallers()`. As a result, external callers configured with `agents:` (such as connect agents attaching sub-tasks to their own topic) were always rejected as unowned topics.

## [3.24.1] - 2026-11-21

### Changed

- **Split `daemon/conversation.ts` into focused collaborator modules.** `ConversationRegistry` previously held over 5,300 lines of turn scheduling, slash-command routing, model/effort/directory controls, history restoration, and sub-agent delegation in one file. Those responsibilities now live in dedicated modules (`conversation-turns.ts`, `conversation-controls.ts`, `conversation-commands.ts`, `conversation-history.ts`, `conversation-delegation.ts`) while keeping `ConversationRegistry` as the façade and shrinking it under 1,000 lines with zero behavioral change.
- **Extracted the web UI's Reviews and History panels into typed client modules.** Continuing the Phase 1B web UI modularization, the Reviews and History panels moved out of `client/legacy-app.ts` into standalone modules under `src/platform/webui/client/panels/` with a dedicated `client/tsconfig.json` wired into `typecheck` and `lint`.

## [3.24.0] - 2026-11-21

### Added

- **External MCP callers with `agents:` configured can attach sub-tasks directly to a connect agent's own topic.** When a caller in `mcp.callers` lists `agents:` (matching both `<id>` and `<id>@<host>`), connect agents receive their topic id in `initialize._meta.fleetherd.topic` and can pass it to `tasks new` / `list` without opening a separate coordination topic. Proposals still require the Start confirmation card and `task-send` remains disallowed, while completed sub-tasks now wake the parent topic directly.

### Security

- **The web UI's CSP no longer allows inline scripts (`script-src 'self'`).** The page's script and stylesheet used to be inline in the HTML, so the policy had to admit `'unsafe-inline'` for scripts, which meant anything that ever got past the markdown escaping as an inline handler would have run. Both are now built into `dist/webui-assets/` with content-hashed names and linked from the page (the first step of splitting the 12,000-line inline script into modules). What the server decides per deployment reaches the script as a JSON `boot-config` element instead of being spliced into it. The page looks and behaves the same; it now makes two cached requests for its own files, which are open before sign-in like the page itself, while the code view stays behind the session. A source checkout needs `npm run build:assets` before `tsx src/cli.ts start` (and after editing the client), and the page says so if it was skipped.

## [3.23.0] - 2026-11-21

### Added

- **Connect agents receive matching resident skills in `initialize._meta.fleetherd.skills`.** Resident skills reaching the agent (respecting `fleetherd-hosts` and `fleetherd-harnesses`) are now passed as `{ name, description }[]` so remote/connect agents that do not read local skill directories can still surface resident skills in their initial context.
- **Reconnect vs. Resend on interrupted turns for reconnect-capable ACP agents.** Agents advertising `agentCapabilities._meta.fleetherd.reconnectTurn: true` now distinguish undelivered failures (`error.data.notSent: true` → **Retry** to resend) from mid-turn interruptions (primary **Reconnect** button to resume/fetch the latest reply via `_meta.fleetherd.reconnect: true` without resending input, plus a **Resend** fallback). Gateway-restart interruptions on connect agents also offer a **Reconnect** button.

## [3.22.2] - 2026-11-21

### Changed

- **External MCP tools now declare MCP `annotations`.** Clients that prompt for confirmation on any tool missing `readOnlyHint: true` were treating every `skills` lookup as a write operation. `skills` (strictly `search` and `show`) now advertises `readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`, and `tasks` advertises `readOnlyHint: false, destructiveHint: false, openWorldHint: false`.

## [3.22.1] - 2026-11-21

### Fixed

- **New topics show the newly chosen option default right away instead of the stale first-probe value.** `ModelCatalog` caches an agent's fresh-session `OptionKind.defaultValue` after the first probe so an empty topic's status line can render before opening a session. When an agent remembers a hand-picked setting across sessions (such as a browser-driving agent keeping the last chosen account as the default), switching that setting in one topic left the cached preview stuck on the initial value for subsequent empty topics until the first message. `chooseOptionForRef` now updates the cached option default on success.

## [3.22.0] - 2026-11-21

### Added

- **Pictures in an agent's reply reach the chat.** An ACP agent can answer with an `image` block in
  `agent_message_chunk` — a chart it drew, a screenshot it took — and the gateway used to drop it,
  because only text blocks were read. It is now sent as a file of its own, between the text before
  it and the text after it, on every platform that can send files; the web UI and the chat apps show
  it inline. The type is read off the bytes, not taken from the block's `mimeType`, and only PNG,
  JPEG, GIF and WebP up to 15 MB go out — anything else is logged and left out, and a picture the
  platform refuses is logged without failing the turn. The pictures of one reply go out one at a
  time, in order, and the turn is marked done only once they have. A sub-agent's pictures are kept
  out of the reply, as its text already was. See docs/agent-actions.md.

### Changed

- **Tightened topic row spacing in the web UI from 11px to 6px.** The 11px gap introduced with
  the framed agent legend left 5px of extra whitespace above each 6px-tall protruding legend; 6px
  clears the row above without overlap while keeping the list compact, with the top padding and
  the needs-you divider adjusted to match.

### Fixed

- **A tool call inside a code block no longer turns the rest of the reply into code.** The gateway
  starts a new message at every tool call, and each message is rendered on its own. A harness that
  reports a web page's steps as tool calls can report one at any point in the answer. On 2026-11-20,
  a browser-driving agent reported one just before a reply's closing fence: the next
  message opened with that fence, and its paragraph and footer showed as one code block. A message
  that ends inside a block now closes it, and the next one carries on inside it — reopened with the
  same fence and language, or without the closing line when that is how it starts. A reply that ends
  with a block left open has it closed before the footer, which used to be swallowed by it.

## [3.21.0] - 2026-11-21

### Added

- **An agent that is already running is connected to instead of started: `connect` on a `custom`
  agent.** A service that speaks ACP over TCP — such as a daemon driving web AI
  agents in a browser — used to need a relay process per session to reach it: a Node
  process that did nothing but copy bytes and cost 15–60 MB each. `connect: { url: tcp://host:port }`
  takes the place of `command`: each session dials the address — from the agent's host when it has
  one, through fleetherd-remote, so an address only that machine reaches (a container on its private
  network) works — and the connection is the session's stdin and stdout. What a process would have
  been given by its files and arguments goes in `initialize`'s `_meta` instead: the agent's own
  `meta` as written, the contents of `tokenFile` (read on the agent's machine), the machine's name
  and the operator's instructions for it. See docs/agents.md.

### Fixed

- **Ending a session sends the running turn's `session/cancel` before it hangs up, for a connect
  agent.** `/kill` and End agent interrupt the turn and then close the connection at once, and the
  SDK drops a message still in its write queue when the connection closes — so the cancel never
  left. A harness process does not need it (it is ended), but a connect agent keeps running when its
  connection goes, and a web task it was driving went on in the browser. Its teardown now waits up to
  a second for the cancel to be written, and the connection is half-closed after it.

## [3.20.0] - 2026-11-20

### Changed

- **The web UI's topic rows name their agent on the row's frame, and the title line is the subject
  alone.** The agent used to open every title as `[cc] ` or `[gemini-task] `, which took its width
  out of the one line a 240px column gives a title — a long agent id left a few characters of the
  subject. Each topic row now has a faint frame, with the agent id sitting on its top-left edge like
  a legend, in the colour of its harness (the agent cards' palette: Claude Code orange, Codex green,
  Antigravity blue, and so on; a custom agent is grey), a step brighter on the topic on screen. The
  id loses `@host` when the line below already names that machine, as the title's tag did, and the
  whole id is on its tooltip. The label shows the agent the topic is bound to now — the daemon says
  so with each topic — rather than the one it was named under, so a topic handed to another agent
  with `/agent` stops naming the old one; the Agent filter and the search follow it. Stored topic
  names are unchanged (the chat platforms' topic names still carry the tag), and the conversation
  header still shows the full name. The same rows appear in the side panel's Sessions tab and on a
  task's page, which now shows each run's agent too. Rows are 11px apart instead of 3px to make room
  for the legend.

## [3.19.0] - 2026-11-20

### Added

- **`/fork` copies a topic into a new one beside it, to carry on two ways from the same point.**
  Trying another approach used to mean either abandoning the conversation that got you here or
  re-explaining it to a fresh one. `/fork` (or **Fork** in a topic's ⋯ menu) opens a new web UI
  topic whose agent session starts as the agent's own copy of this one's — same agent, directory,
  model, effort and permission level — and both carry on independently. The fork is drawn right
  after its source with a fork mark, its page says which topic and turn it came from (tap to go
  back), and no message is replayed into it: the agent has them. It is the person's own topic, not
  a sub-agent's, so forking a sub-agent's topic does not put the copy under that agent, and the copy
  has sub-agents of its own; only a person can fork, so no agent can open a parallel conversation
  without the sub-agent card. Refused, with the reason, mid-turn (a copy then would hold half of
  it), before a topic has started, off the web UI, and on agents that declare no `session/fork`
  (agy, gemini, dsh, CodeBuddy). The copy is made by the new topic's own agent process: probed on
  claude-agent-acp 0.81.0, codex-acp 2.5.0 and opencode 2.2.5, codex cannot load a fork while the
  process that made it is alive, and all three fork a session another process is still holding.

- **Code blocks in the web UI have a bar with the language, Wrap and Copy, and are coloured.**
  A reply's code used to be a bare grey block: copying it meant selecting it by hand, and a long
  line could only be read by scrolling it sideways. Each block now names its language and offers
  Copy (the code exactly as written, confirmed with a check mark) and Wrap. Code is coloured with
  the grammars and palette the file viewer already bundles, loaded per language on first use — no
  new dependency, and it works without the file window turned on. The message a running turn is
  still writing stays plain, so a block is not re-coloured under the reader at every edit; it is
  coloured when a newer message follows it or the turn ends, and a block that was coloured once is
  coloured again in the same moment it is redrawn, without a flash. Colours are built as text on
  the page, never as markup. A `diff` / `patch` block is coloured by line on the server instead —
  added green, removed red, hunk headers blue — so it reads like the git panel even while it
  streams.
- **Task lists and wide tables in web UI replies.** `- [ ]` / `- [x]` items show as unticked and
  ticked boxes (read-only), and a table sits in a frame that scrolls sideways on a phone, its cells
  wrapping at spaces rather than breaking every word to fit.

### Fixed

- **A code block indented under a list item renders as a block in the web UI.** It was folded into
  the item's text, and its backticks made the whole block one inline code span with its newlines
  turned into line breaks — which is how a model writes the command that goes with step 2.
- **A `|` inside a table cell's code, or written `\|`, no longer splits the cell.** The row was cut
  at every pipe, so `` `a | b` `` broke into two cells with stray backticks and the row's last
  column was lost.

## [3.18.1] - 2026-11-20

### Fixed

- **Status line shows the default model and setting values before the first message.** Previously,
  peeking a fresh topic (`GET /api/options?peek=1`) returned only option names without values or a
  model, so picking a multi-account agent drew a bare `Model · Account` until the person clicked
  the setting button to warm the session. `ModelCatalog` now retains the fresh session's default
  model and setting defaults (probing once if the only live session has locked its setting), and
  warming via either the model or setting picker syncs both to the status board.
- **Multi-account quota readings are scoped to each conversation's active account.** When a shared
  `quotaCommand` reports per-account rows (TSV `Family (account)` or JSON `account`/`profile`),
  `parseAgyUsagePools` previously collapsed every account onto the same pool id, rendering repeated
  `5h` / `wk` chips in the status line. Pools now carry an optional `account` (deduplicated per
  account+pool, leaving aggregated summaries untouched), sessions filter quota readings to their
  active account (and re-scope on `config_option_update`), and the web UI prefixes account tags
  if multiple accounts remain unscoped.

## [3.18.0] - 2026-11-20

### Added

- **The web UI's status line shows an agent's own settings beside the model.** An agent can offer
  settings the gateway does not know by name — a web agent driver offers the account a session
  runs on — as ACP `select` config options in a `_` category, which the spec leaves to the agent.
  Each gets a button next to the model switch: named for the setting, showing its current value,
  opening its choices with the agent's note on each (an account whose quota is used up says so),
  and setting one through `session/set_config_option`. The agent decides what can change and when:
  a setting it lists one value for is drawn dim and inert, and a change it refuses shows its own
  reason. The button is there in a new topic before the first message, which for an account is the
  only time it can change. Nothing is kept on the gateway's side — the agent keeps its setting across
  a reload — and no other platform or command is involved.
- **A sub-task can carry its own review, run without the agent that asked** (`task-new --review-by
  <agent> --review "<what to check>"`, `task-verdict`). In the week to 2026-11-20, of the 218 turns
  an update card woke a `/super` coordinator into, 126 did nothing but pass a review verdict to its
  author or a fix back to its reviewer — a third of everything those coordinators read — and each
  re-review began with the coordinator looking up commit ids to write "only the increment a..b".
  Now, whenever a turn of the part ends with new commits in its directory, the gateway hands its
  reply to the reviewer under a heading naming the commit range, in a topic opened beside it the
  first time; the reviewer answers `task-verdict pass | nits | changes`, and `changes` goes back to
  the author and its next commits back to the same reviewer, at most `--rounds` times (3). The
  coordinator is told once, about both topics, when the review passes or the loop cannot go on by
  itself — a turn with no new commit or no reply, no verdict, the rounds used up, the person writing
  in either topic, `task-stop`. A turn that commits nothing starts no review, so a part that only
  investigates can carry the flag without effect. The reviewer and its text are on the card the
  person confirms with the part; what the gateway adds to the forwarded replies is the source
  heading and nothing else. `tasks` gains a `review` column, and the `super` skill attaches the
  review at dispatch instead of proposing it later.

## [3.17.4] - 2026-11-20

### Fixed

- **Eliminate flaky `ENOTEMPTY` cleanup race in `skills-repo.test.ts`.** Drain queued sync cycles after stopping the timer and use async retries in `afterEach` so child git processes finish before the temp repo is removed.

## [3.17.3] - 2026-11-20

### Added

- **Generic `quotaCommand` and `/usage` support across agents.** `quotaCommand` now accepts standard JSON (`QuotaPool[]` or `{ pools }`) in addition to the 4-column TSV table, recognizes `1h` windows, and answers `/usage` for any agent with a configured `quotaCommand` (not only `agy`).

## [3.17.2] - 2026-11-20

### Fixed

- **3.17.1 is published as 3.17.2.** The 3.17.1 tag exists, but its release never did: a new test
  held to git's own wording for a broken repository, which differs between git versions, and the
  release machine's git put it another way. The test now checks the kind of error instead. The
  changes are the ones listed under 3.17.1.

## [3.17.1] - 2026-11-20

### Fixed

- **The automatic review sees the skill files a conversation wrote, whenever it ran.** It asks git
  for the conversation's commits "since" the start of the reviewed window, and when the window was
  empty it passed `--since=@0` — which git does not read as the epoch but as *now*. So it saw only
  commits made in the same second as its own `git log`, and usually none: the review was handed no
  record of what the conversation had already written and could write it again. A window that is
  empty now asks for every commit. The same release-gating test that caught this failed only now
  and then, which is why it took a loaded machine to see it. Two checks that read "git failed" as
  "no such ref" — so an empty history or a skipped sync, silently — now say what failed, and the
  skills repository's log tells a local git error from a remote that does not answer.

## [3.17.0] - 2026-11-20

### Fixed

- **An external caller is answered as a caller, not as an agent of this gateway.** The MCP entrance
  (3.15.0) handed callers the same skill output agents get: resident skills said "already in your
  skill list", every hit carried a path under `~/.fleetherd/skills/`, and the `skills` tool told the
  caller most skills were "not in your skill list" — none of which a program outside the gateway
  has. A caller now gets the hits without paths and is pointed at `show`; empty `list` and `read`
  answers are worded for it too. `skills show` now prints the skill's other files (`files:`), which
  the description had always promised, for agents and callers alike.
- **Nothing but the gateway writes into an external caller's topic.** An agent could still post
  there — `send-message --channel`, `reply`, `ask`, a file — and a scheduled task, prompt or bash,
  could target it; a scheduled prompt would even have run a turn there, which the entrance's own
  rule forbids. All of these are refused now, when added and again when run. A caller's topics are
  also kept by their address rather than by conversation id, so a `/reload` that changes
  `session.scope` no longer loses them — before, the gateway stopped recognising them, and a person
  typing in one could start an agent. Under `per_channel`, callers and ordinary threads in one
  channel no longer see each other's sub-tasks or share a Start card.

- **The instruction editor shows every layer file and says who really reads it.** Three gaps in
  the settings page's instruction editor (3.15.0): once the last agent using a custom layer was
  removed or renamed, its `<layer>.md` vanished from the page while staying on disk, so it could be
  neither seen nor cleared, and a later agent reusing the name inherited it silently — such files now
  appear under "Instructions no agent reads", where they can be opened and emptied (`common.md`
  never does). A shared file's reach was a fixed phrase per preset layer, wrong once a custom layer
  shared a preset's name; it is now worked out from the agents that receive it ("every Claude Code
  agent", "the claude layer"). And a preset harness pointed at a different file with
  `instructions.file` was still described as reading its default one. The editor and the delivery
  path also check a layer name themselves now, rather than trusting that the config was validated.

- **Two agents on one machine can no longer fight over one instruction file.** `agents[].instructions`
  (3.16.0) let any agent name the file its harness reads, and its layer. When two agents on the same
  machine ended up at the same file with different layers — `cc` reading `~/.claude/CLAUDE.md` as
  the `claude` layer, `cc2` pointed at it as `cc2` — each start relinked the file to its own layer,
  the other agent read the wrong text until its next start, and the editor showed one row for both.
  Now `config.yaml` that does this is refused on load and on `/reload`, naming both agents, the file
  and their layers; sharing one file with the same layer is still fine. A host's `pod.yaml` can never
  stop the gateway's config from loading: a clash inside one `pod.yaml` keeps what that host
  declared before, and a pod agent that clashes with a `config.yaml` agent on its host keeps running
  but gets nothing delivered — the web UI says "Not delivering". Paths are compared as written, after
  folding `..`; a symbolic link is not followed. A layer named `Common` is refused like `common`.

- **Two topics in one repository no longer lose a turn's change list when they start together.**
  Each turn first prepares the gateway's snapshot repository for the topic's directory, and that
  ran `git init` every time. Two topics starting a turn in the same repository at once ran it
  concurrently, and `git init` is not safe to run that way: one side lost the race on
  `.git/config` or a template hook and exited 128, and that turn kept no snapshot — its "changes
  this turn" were simply missing, with nothing in the log. The same race made a release-gating
  test fail now and then. Preparing a snapshot directory is now done one at a time, a turn whose
  time ran out waiting does not start one, a failure is logged with its reason, and the exclude
  line is written by replacing the file rather than truncating it in place.

## [3.16.0] - 2026-11-19

### Added

- **Any harness can be given its own instruction file.** `agents[].instructions` names the
  user-level file an agent's harness reads on its host (`~` resolved against the agent's
  `env.HOME`) and, optionally, the layer the gateway composes beside `common.md` — the agent's id
  by default, and for a pod's agent the id in its `pod.yaml` without the `@host` the gateway adds.
  It works in `config.yaml` and in a pod's `pod.yaml`, so a `custom` harness no longer needs a
  built-in special case to receive the standing instructions.

### Removed

- **The command-name special case for one custom harness's instruction file (3.15.0).** Such an
  agent now declares its file with `instructions`.

## [3.15.0] - 2026-11-19

### Added

- **Callers from outside: an MCP entrance for web agents.** A web agent — Gemini's, reached
  through an MCP proxy — works with the account's own mail, calendar and logged-in sites, which no
  agent here has; what it lacked was the other direction, using this gateway's skills and agents.
  An `mcp:` block now opens an MCP server over HTTP for it (POST `/mcp`), with a bearer token per
  caller named by its environment variable and a tool list per caller. `skills` searches and reads
  the library and writes nothing. `tasks` opens a topic of the caller's own in the web UI and
  proposes sub-tasks there; every one waits on the Start card whatever `/setting delegation` says,
  its updates are shown in that topic rather than run as a turn, and the caller follows them with
  `list` and `read`. There is no `task-send`, `send_file` or `schedule`: such a caller reads pages
  and mail nobody vetted, so it may propose, and only a person starts. A caller sees and stops only
  sub-tasks under topics it opened; removing it (or its variable) and `/reload` revokes it. See
  [Callers from outside](docs/external-mcp.md) and security invariant 11 in AGENTS.md.

### Changed

- **The web UI's settings page shows each agent as a card, and lists its instruction files on it.**
  The agents were a table — a row each, a column per setting — and below the other sections an
  Instructions section listed the gateway's files, one row per harness, while each agent row had an
  Instructions column of its own. Two lists by one name, one a row per harness, read as the same
  per-agent prompt set twice; and on a phone each of a dozen agents was a three-line card under the
  last with only a hairline between them, 3,800px of near-identical rows to scroll past. Now each
  agent is a card of its own, grouped by the machine it runs on, with its harness in a colour of
  its own down the card's edge: shut, it is a one-line summary (harness, model, level, *this
  topic*, *default*), and a tap opens it in place. Open, the permission levels sit side by side with
  what the chosen one does under them, the model opens its list and comes back to the same open
  card, and — with the instruction editor on — every file that agent reads is listed: `common.md`
  and its harness's file, marked with how many agents read them since that is who an edit reaches,
  then its own on its machine, all in one editor window. The Instructions section is gone; nothing
  it could edit was lost. The scheduled tasks row draws a clock instead of the ⏰ a font without
  emoji showed as a box.

## [3.14.0] - 2026-11-19

### Fixed

- **A topic that needs you opens on its latest state, including one you left mid-turn.** The
  web UI's background fetch of "needs you" topics (3.1.0, 3.10.0) still left most taps waiting:
  of 871 streams the live gateway opened from 2026-11-17 to 11-19, only a third found the page's
  copy current — 27% sent the whole topic again, 41% replayed what the copy was missing. The page
  kept three copies of a topic — the one held in memory after you left it, the cached record, and
  the prefetched one — each with its own rule for being current, and opened whichever came first
  in a fixed order rather than the newest. So the commonest case never benefited: a topic you
  started, left, and came back to once it finished was skipped by the prefetch because it was held
  in memory, and then opened on that copy, as it was when you left. Scheduled runs and finished
  sub-agents were not fetched at all, and "current" meant the row's `lastAt`, which an edit does
  not move. Each topic row now names its newest event (`last`, sent within 300 ms of any change);
  the page keeps one copy per topic, in memory and IndexedDB, written only when it is newer, and a
  copy is current exactly when it has reached the row's `last`. Everything that needs you is fetched
  under that one rule — scheduled runs, sub-agents and topics this page left included — and opening
  any topic is one path: put the copy up, resume the stream from it. A resumed stream also sends
  each message once, as it now is, instead of every edit it went through. Measured in Chromium at
  400 ms RTT / 500 kbps (`project-scripts/fleetherd-topic-copies/topics.mts`), tap to the final
  reply on screen: a topic left mid-turn 538 → 125 ms, a scheduled run 929 → 109 ms, a finished
  sub-agent 899 → 93 ms, each now opened with nothing missed and no "checking" line.

## [3.13.2] - 2026-11-19

### Fixed

- **A restart waits for an agent still working after its turn.** When a background task an agent
  started finishes, its harness wakes up and carries on outside any turn, and the gateway shows that
  as a follow-up message. A SIGTERM counted only turns and scheduled runs, so it found nothing in
  progress and stopped at once, cutting the agent off mid-command. On 2026-11-18 that command was
  the agent updating the gateway itself over ssh: the update died with the agent's ssh between
  creating the new container and starting it, and the gateway stayed down for nine hours. Such work
  now counts as a turn in progress, so the restart waits for it like any other (at most 30 minutes),
  and the host's `fleetherd update` lists it as `background work`.
- **`fleetherd update` cannot be cut short by the session that ran it** (`docker/fleetherd-host`,
  reinstalled on the host by hand). The switch used to run in the caller's session whenever nothing
  was in progress, so a caller that ended mid-way — an ssh session dropping, an agent stopped by the
  very restart it asked for — took compose with it. It now always runs detached, writing to
  `update.log`, and the command follows that log when it has no reason to return at once. And an
  update that finds the image already current no longer says "the container is left alone" about a
  container that is not running: it starts it. `fleetherd status` names that state too.

## [3.13.1] - 2026-11-18

### Changed

- **The settings page's agents are a table.** 3.13.0 put each agent's settings on its row, but
  every row repeated the words Model, Permissions and Instructions above its own controls, in
  fixed pixel columns: on a gateway with sixteen agents a model id was cut to a dozen letters, an
  instruction summary to two words, and the permission control was five segments on one row, two on
  the next and a line of text on the third. The agents are now one table — a header naming the
  columns once, then a row per agent whose cells line up under it, in a window wide enough to hold
  them. A permission level is a dropdown on every row, or plain text where it is the only level an
  agent has, rather than a one-segment control that could not change anything. A value that is not
  set is in italics, as an unset model always was, with one line under the table saying so; the
  line under a value now says only where it comes from — a pinned mode, a running session's — and
  no longer repeats "not set" on fifteen rows of sixteen. An agent's instruction files are **Edit
  files**, the summary of where they come from in its title. On a phone each agent is a card.

### Fixed

- **A topic whose directory is gone says so in the git window.** A sub-agent's topic works in a
  worktree that is removed once its branch is merged, and git cannot start in a directory that does
  not exist — which both machines report as the program missing, so the window said `git rev-parse
  could not run: fork/exec /usr/bin/git: no such file or directory`, as if git were not installed.
  It now says the topic's directory no longer exists, and which one.

## [3.13.0] - 2026-11-18

### Added

- **The git window reads a repository's history.** Its three comparisons — the working tree, the
  branch, what was committed on it — are all against `HEAD` or a base branch, so on a checkout that
  commits straight to `main` and keeps a clean tree, every one of them was empty, and the window
  opened onto nothing at all. A fourth mode, **Commits**, lists the commits from `HEAD` back, fifty
  at a time; one opens onto the files it changed against its first parent (a root commit against the
  empty tree, SHA-1 or SHA-256), and a file onto its diff, with the same line comments, whose heading
  now carries the commit's short id so the agent does not read them as notes on the file as it is
  now. It is read-only like the rest of the window: three routes, a commit id checked as hex and
  resolved by `rev-parse` before git sees it, and a path accepted only if that commit changed it.

### Changed

- **The settings page has one row per agent.** An agent's default model and its permission level
  were two sections, each listing every agent again, so changing what one agent does meant finding
  it twice. The Agents section now has a row per agent with its model, its permission level and —
  with the instruction editor on — its own instruction files side by side; on a phone they stack
  under its name. The chat menu and its buttons are unchanged.
- **An agent whose harness reports no modes can be set to `ask`.** Only levels a harness had a
  mode for were offered, so an agent with none — agy among them — was left with `auto`, though the
  gateway's half of `ask` still holds there: whatever it does ask goes to you. It is offered now,
  and says what it is: only what the agent asks about waits for you, and on agy that is commands,
  not file edits. An API agent (`fleetherd api-agent`) asks about nothing and is offered `auto`
  alone. An agent with no level set shows the level it is actually at — `full` for one whose running
  session (or, with none, its pinned mode) is in its no-prompt mode — marked as not set.

### Fixed

- **The git window says why it is empty.** A clean tree was one small "No changes." in a corner of
  an otherwise blank window, and a directory outside any repository one red line; a topic working
  on a mounted volume was not even told that much, because git's last line there is "Stopping at
  filesystem boundary" and only that line was read, so the window showed git's raw error instead.
  The diff pane now says which comparison is empty and offers the commits, or that the directory is
  not in a repository; and a list with files opens the first one on a wide screen.

## [3.12.0] - 2026-11-18

### Added

- **Scheduled tasks can be created in the web UI.** The task panel managed and edited tasks but
  could not make one: every new task was a sentence to an agent in a topic, which costs a turn of
  that agent and a round of "did it register what I meant" for something the person could have
  filled in directly. The **+** in the panel's head opens the same form **Edit** uses, now holding
  everything `schedule add` takes — what it runs (an agent prompt or a bash command), the session,
  the agent, the model, the machine a command runs on, the directory, the timeout, the time and
  zone, where it posts (a topic of the page by name, or any id `fleetherd channels` prints) and the
  tags. It goes through the same service and rules as `schedule add`, so a refusal is the CLI's
  sentence, and the conversation the task posts to gets the same card. The page used not to create
  tasks so as not to put a command form behind the login, but the edit form already took commands,
  and whoever holds the page can ask an agent to run any command anyway: the login is the gate.
- **A permission level per agent, settable from the web UI's settings page.** `permissions` was
  `auto` or `ask`, and `ask` only changed what the gateway did with requests the harness chose to
  make — on Codex, which asked for almost nothing in its standard mode, it changed nothing at all.
  How much an agent may do without you is decided in two places, the harness's session mode (what
  it asks about) and the gateway (what becomes of what it asks), so a level now sets both: `plan`,
  `ask` and `edits` put requests to you as buttons, `auto` and `full` approve, and each puts the
  harness in the mode that means it — `read-only` / `workspace-write` / `agent-full-access` on
  Codex, `plan` / `default` / `acceptEdits` / `bypassPermissions` on Claude Code and CodeBuddy,
  `plan` / `build` on OpenCode — through `session/set_mode`, or the `mode` config option where a
  harness has only that. Only the levels a harness reports a mode for are offered, read off a
  running session the way a model list is. The settings page has a Permissions row per agent, and
  `/setting permissions.<agent> <level>` does the same anywhere; a change moves running sessions to
  the new mode at once, and a pod's agent is written to `podPermissions`. Unset keeps what every
  agent had: everything approved, the harness's own mode untouched. agy's modes are not used: they
  could not be measured, and its `default` wrote files without asking when last measured.
- **The web UI's settings page edits the instructions agents read.** The files in
  `<configDir>/instructions/` had to be edited on the gateway's disk, and each agent's own rules on
  the machine it runs on — over ssh, by hand, with nothing to say whether the edit had reached the
  hosts. With `platforms.<id>.instructions.enabled`, the settings page ends with an Instructions
  section: `common.md` and each harness's file open in the file window's editor, and a save places
  the text on every machine at once and says where it went (a host that does not answer gets it at
  its next agent start, as before), refusing a save that would put an agent over the 32 KiB cap.
  Below them, each agent's own files on its machine — Claude Code's and CodeBuddy's `@path`
  references and rules directories, Antigravity's standalone files, rules and `@[label](path)`
  includes, the files OpenCode's `instructions` lists, Codex's `AGENTS.override.md` — found by each
  harness's own rules, measured rather than read from docs, and written where they are. Off by
  default: with it on, the web UI's login can change what every agent reads on every platform. The
  page never names a path; the daemon works out what each harness reads again for every read and
  write, every save is version-checked like the file window's, and every write is logged.

### Changed

- **An edit can change what a task is, how it runs and where it posts.** `schedule edit` refused
  prompt ↔ bash, `--session` and `--channel` with "`rm` it and add a new one", which threw away the
  task's id, its tags and its run history — the record of how it had been going — for a change of
  mode or of room. Now `--prompt` turns a bash task into a prompt task, `--bash` the reverse,
  `--session` changes the mode and `--channel` moves it, from the CLI, the native tool and the web
  UI's form alike, through the one rule `schedule add` uses. The id, tags, run count, history and
  last result stay; a setting the new shape has no place for is left behind (a task turned into a
  fixed session runs in its topic's directory and model); a task that becomes a fixed session gets
  24 hours from the edit, as a new one would, while one that stays in its conversation keeps its
  window. A moved task's card goes to the conversation it left as well as the one it now posts to.
- **A bash task's machine can be chosen.** It ran where the agent that registered it did, and
  `--host` was refused for it, so a command could not be moved off a host or registered for one
  from elsewhere. `--host <id>` on a bash task is now the machine that runs it, on `add` and `edit`,
  with its directory checked there; `--host gateway` names the gateway's own machine.
- **A scheduled run asks too.** Under `ask` its permission requests were approved, since nobody
  watches a scheduled run — but an agent can schedule its own prompts, so an agent set to ask could
  approve itself by asking later. A level that asks now puts a scheduled run's requests to you like
  any other turn's, declined if nobody answers within the hour.
- **`permissions: ask` on Codex now asks.** It puts Codex in `read-only`, which asks before every
  edit and command, where it used to leave it in `agent`, whose own reviewer answered instead.
- **The web UI's terminal is a panel under the conversation, not a window over it.** Opening it
  used to swap out the transcript and the composer, so reading what the agent had said while a
  command ran meant minimizing, and going back to the chat meant losing sight of the terminal.
  It now docks at the bottom of the chat at half its height, with a divider above it: drag the
  divider (or use the arrow keys; a double-click goes back to half) and the panel keeps that
  height, in the browser, across a reload. The transcript and the composer stay on screen and
  usable the whole time, and on a phone the divider's strip is 20px tall instead of 9px, so a
  finger can grab it.

### Fixed

- **A permission request shows what it will change, not only the tool's name.** With
  `permissions: ask`, an edit arrived as a card reading `Edit src/app.ts` and nothing else: the
  diff the agent had sent with the request was dropped before the card was drawn, so approving it
  was a decision about a filename. The card now carries the change under the title — a unified
  diff for an edit or a write, or the text a write will put in the file, bounded to a preview that
  says how much it left out. CodeBuddy Code sends no title and no kind, so its Write used to reach
  the chat as a bare path; the tool's name now comes from `_meta` when the harness names it, and
  otherwise from the arguments themselves — a `file_path` beside the content it will write is a
  write — so the card reads `Write: <path>` with the content beneath. A request to leave plan mode
  now says `Exit plan mode` and carries the plan the user is being asked to approve, where it used
  to read `ExitPlanMode` or the raw `{"allowedPrompts":…}` JSON. A run of three backticks in that
  content is shown as two, so a file's own fence cannot end the bubble's code block.
- **A panel that was not on screen no longer looks like a dropped terminal connection.** It was
  hidden with `display:none`, which takes the iframe's box away — and a frame with no box is one
  a browser may throttle, freeze or throw away, which closes its WebSocket: the terminal then
  comes back as ttyd's reconnect and a redraw, or stays dead, instead of being the shell that
  was running. Closed — and while a record from History covers the chat — the panel is now
  parked: out of the flex flow at the size it had, invisible and `inert`. The frame keeps its
  box and its socket, so switching away and back is the same terminal, with no reconnect and no
  redraw.

## [3.11.0] - 2026-11-18

### Added

- **A code file the agent sends is shown highlighted in the web UI's reader.** It used to open as
  escaped text in a `<pre>` — readable, but every token the same colour, for a file whose whole
  point is to be read as code. A text file now opens in a CodeMirror 6 editor: its language's
  colours, line numbers, and wrapping on a phone, with the same cut-at-512-KB notice above it.
  Markdown keeps the rendered view, and a daemon built without the bundle still shows the plain
  text. The bundle is built by esbuild into `dist/webui-assets/` with a content-hashed name and
  served by `GET /assets/<file>` behind the session; the page loads it the first time a file needs
  it, and each language is its own chunk — opening a Go file does not download the other
  sixteen grammars. It is also the editor and diff the git-diff panel and file editor will use.
  The page's CSP gains `script-src 'self'` for that one route, and nothing the agent sent can be
  it: downloads are still `attachment` + `nosniff`, so a `.js` the agent wrote is never parsed by
  this origin. The build also writes `licenses.txt` beside the chunks — the licences of every
  package it bundled, which minification would otherwise erase and which MIT requires the copy to
  carry. A source checkout needs one `npm run build:assets` before `tsx src/cli.ts start`.
- **A turn's changes, under its reply in the web UI.** A topic whose files are a git work tree now
  gets a snapshot of the work tree before the agent is asked and another when the turn ends, and
  the reply ends with a line — `3 files changed +12 -4` — that opens that turn's diff in the git
  window. A turn that changed nothing leaves its reply as it was. The project's own `.git` is never
  written to: the snapshots are a repository of their own under
  `~/.fleetherd/snapshots/<hash of the repository root>` on the machine the agent runs on, built
  with a separate `GIT_DIR`, `GIT_WORK_TREE` and an index of its own. `.gitignore` still decides
  what a snapshot takes, with git's own exception: a file a snapshot has already recorded stays in
  it even if it is ignored later. The first snapshot has three seconds and a failure costs only
  that turn's entry; the second is taken after the reply has gone and nothing waits on it. Each
  topic keeps its last 50 turns, in a file that survives a restart, and the objects behind them are
  pruned periodically. The entry is part of the message, so a reload, a reconnect and a restart all
  bring it back. Only the web UI does this — a chat reply has nowhere to put a diff — and a page
  whose git window is absent draws no entry at all. Two topics working in the same directory at the
  same time see each other's edits in their diffs.
- **The web UI can browse and edit the files of the machine a topic's agent runs on.** A folder
  button in the chat header opens a window with a directory tree that expands as it is opened (a
  drawer on a phone), breadcrumbs, a filename search, and an editor — CodeMirror where the page has
  it, a plain text box otherwise. It works the same whether the agent is here or on a remote host,
  because both machines answer `Workspace` the same way. UTF-8 text up to 1 MiB is editable; images
  up to 5 MiB are shown in place; Markdown gets a rendered preview. New file, new folder, rename and
  delete are there, each confirmed — folders are renamed and deleted from their own row in the tree,
  and a folder is deleted only when it is empty. A save is version-checked: the size, mtime and SHA-256 the
  page read, checked before the temporary is written and again just before the rename. A file that
  changed since it was read comes back as a conflict with reload, overwrite and cancel, rather than
  replacing someone else's work. That check is advisory — it happens before the write, not as an
  atomic compare-and-swap, and a writer landing between the last check and the rename is
  overwritten. A save keeps the file's bytes otherwise: a BOM, and a uniform CRLF or LF, survive a
  save the person did not edit; a file whose endings are mixed (or only CR) says above the editor
  which ending a save will write. Off by default — a save writes a file where the agent runs, so it is the terminal's kind
  of opt-in — and when off the button is absent and every route answers 404. Reach is each topic's
  working directory, the git repository it is in, and `files.roots`; paths are normalized and `..` cannot climb out, while
  symlinks inside those directories are followed as they always are on these workspaces.

- **The web UI shows what changed in the repository a topic works in, and takes comments on the
  lines.** A branch icon in the chat header opens a read-only window: the changed files with their
  `+x −y`, and one file's diff on click. Three comparisons are offered — the working tree against
  `HEAD` (untracked files included), the working tree against the merge base of `HEAD` and a base
  branch, and `HEAD` against that merge base — with the base chosen from the branch list and
  defaulting to the repository's own. Git runs on whichever machine the topic's agent runs on, and
  every path is relative to the repository root even when the topic works in a subdirectory.
  Selecting lines in a diff and writing a comment inserts the file, the line range, a code block of
  the selected lines and the comment into the composer; nothing is sent from the window. Without
  the code view the window falls back to the coloured patch, which has no line selection and so
  offers no **Comment**. The list refreshes by itself when a turn in the topic ends.

### Changed

- **A remote host has a checked write, and `stat` reports a file's mode.** `fleetherd-remote`'s
  editor-facing write (`editWrite`) writes through a symlink to its target, keeps the existing
  file's permission bits, gives a new file the umask's default, and refuses a save whose size,
  mtime or SHA-256 is not the one the caller last saw — checked before the temporary is written and
  again immediately before the rename, which is still a check before the write rather than an
  atomic compare-and-swap. A mismatch is a conflict the gateway turns into the page's dialog. It
  writes a temporary beside the file, fsyncs, then renames. `rename` and `removeEntry` (one file or
  one empty directory, never a tree) join it, and `stat` now carries the permission bits. Deleting
  what is already gone answers `removed:false` on both machines. The local `Workspace` implements
  the same rules, so the editor behaves identically on both machines.


## [3.10.0] - 2026-11-17

### Fixed

- **A topic waiting for you opens at once, however many are waiting, and after a reload or a
  notification too.** The web UI fetched topics in "needs you" ahead of time, but only the first
  four, one at a time, into memory, and only while the page was on screen: a fifth was never
  fetched, a reload or a phone closing the app lost them all, and on a phone the fetching began when
  the person came back — the moment they were already tapping. Every waiting topic (up to 20) is now
  fetched, three at a time, into the browser's transcript cache, which keeps whole topics — up to
  1000 messages, 100 topics — instead of the last 200 messages of 24. A topic with a current copy
  there opens from it and only fetches what was said since, also after a reload. With
  notifications on, the topic a push is about is fetched into the cache when the push arrives, so a
  tapped notification opens on the reply already there. The service worker's own security policy
  now allows requests to the page's own address, and nothing else.

## [3.9.0] - 2026-11-16

### Added

- **A scheduled task has a page of its own in the web UI, and can be edited there.** Tapping a task
  folded open a few lines under its row — the prompt and the tags, in a panel 240–320px wide — and
  changing anything else meant asking an agent to run `fleetherd schedule edit`. The tap now opens a
  window with everything about the task, its actions as buttons, every topic its runs opened, and
  its recorded runs, each with a link to the topic it posted into. **Edit** (also in the row's ⋯)
  turns it into a form for what `schedule edit` can change: name, time and zone, prompt or command,
  agent, model, directory and timeout. Only the fields changed are sent, and the gateway applies them
  through the same rules as the CLI, so a refusal reads the same; emptying the directory or the model
  goes back to the agent's own. A directory typed there is a path on the machine the task runs on and
  is checked there before it is stored. The conversation the task posts to gets the updated card, as
  it does for an edit made by an agent. Topics a run opens now record the task, so the page lists
  every one still in the web UI rather than only those the last twenty runs name.

### Changed

- **`schedule edit` asks an agent for its model list only when the edit names a model or an agent.**
  It asked on every edit of a task with a model, which starts a session of that agent — a cold
  process, an ssh round trip for a remote one — to rename a task or change its prompt. The model was
  checked when it was set, and a run whose model the agent no longer offers still fails with the
  reason.

## [3.8.0] - 2026-11-15

### Changed

- **An agent on a remote host no longer costs the gateway a process.** Every agent session gets the
  native tools (`send_file`, `schedule`, `skills`) from a `fleetherd mcp` server. For an agent on a
  host, that server ran on the gateway, as a process of its own that lived as long as the session —
  an hour past the last message — at about 60 MB apiece: four sessions took a test gateway from
  121 MB to 361 MB, and a few sub-agents were enough to press a gateway container against a 1 GB
  limit. The gateway now serves those sessions in its own process. The calls are unchanged: each
  still goes over the daemon's socket with the session's token.
- **Each command an agent on a host runs costs the gateway about half the memory.** Such a command
  runs on the gateway as a short-lived `fleetherd` process, and that process loaded `setup` and
  `doctor` — the ACP SDK and the setup wizard's prompts — on every run: 110 MB where a command needs
  61. They are now loaded only when they are the command.

## [3.7.0] - 2026-11-14

### Added

- **`quotaCommand`: an agent's quota from a command of your own.** The status strip showed a quota
  only for agy signed in to Google, through `agy -p=/usage`. An agy that reaches its models through
  a model gateway (`AGY_LLM_GATEWAY_URL`, agy 1.5.8) prints nothing there — its quota belongs to
  whatever is behind the gateway, such as a proxy pooling several accounts — so it showed none.
  `quotaCommand` is a `bash -lc` command, run on the agent's machine with its environment, that
  prints the same table `agy -p=/usage` prints; the status strip reads it beside a turn at most once
  a minute, and agy's `/usage` answers with it. It works for any harness, not only agy.
- **`gatewayModels`: which of a model gateway's models agy is offered.** Behind
  `AGY_LLM_GATEWAY_URL` agy takes its model list from the gateway, keeps at most 32 models it does
  not know and drops the rest. A proxy that lists every provider's models in no fixed order — sixty
  of them on the one measured — lost a different half each time, so a new model could simply not be
  there. `gatewayModels` is a list of `*`-globs (`gemini-*`); a relay on the agent's machine filters
  the gateway's list before agy counts it, and forwards everything else, the model calls included,
  as it is. A model the gateway adds is offered as soon as it matches.

### Changed

- **No `contextBudget` relay behind a model gateway.** Through `AGY_LLM_GATEWAY_URL` agy never asks
  Google for the model list the relay rewrites, so the relay had nothing to do: it is no longer
  started, and the log says once why `contextBudget` has no effect there. agy then compacts where it
  decides itself — about 256k for Gemini 3.8 Flash, whatever window the gateway reports and whatever
  `AGY_CLI_AUTO_COMPACT_OVERRIDE` says (measured on 1.5.8). `doctor` no longer asks such an agent
  for a Google sign-in.

## [3.6.0] - 2026-11-14

### Fixed

- **agy comes back from a background command.** agy runs a command in the foreground for ten
  seconds at most; anything longer goes to the background and the turn ends. When the command
  finished, agy went on in a turn of its own that `agy acp` sends nothing of — and the first step of
  it that needed permission waited for the person's next message, so a scheduled job that started a
  long script never reported at all. The gateway cannot reach into that turn without writing to the
  model itself (an empty prompt is refused), so it now ships an agy plugin, linked like the bundled
  skills into `~/.gemini/config/plugins/fleetherd` on every machine agy runs on. Its Stop hook keeps
  the turn open while a background command runs, silently, until agy's mailbox says the command
  finished or the person wrote; the result, the permission request and the reply then arrive in the
  same turn, with no model calls while it waits — and what agy says once the command finished
  starts a message of its own instead of running on after "started". It lets the model go once
  after twenty minutes with nothing new, so the silence watchdog never fails the wait as a hang.
  This replaces a hand-installed hook that re-prompted the model every twenty seconds: agy allows a
  turn ten forced continuations, so it gave up after three and a half minutes, and the model,
  reading why, polled with `sleep 9.2` loops instead — one model call per poll.

### Changed

- **A message sent to agy mid-turn joins the turn.** `agy acp` 1.5.8 takes a second prompt the way
  Claude Code does — at the next tool boundary, one reply for both — without advertising it, so the
  gateway held every such message until the turn ended. Now that a turn waits for its background
  commands, that could be most of an hour; it is sent at once instead. The answer to it starts a
  message of its own, as does the answer to a message joined mid-turn on any harness that echoes it.

## [3.5.1] - 2026-11-14

### Fixed

- **agy's context stops jumping between 256k and 1M.** agy 1.5.8 started reporting its context
  after every model call, and the gateway took those reports as they came — measured against the
  model's 1M window, where everything else it drew for agy is measured against the 256k at which
  agy compacts (or the budget `contextBudget` gave it). The web UI's strip then switched between
  the two with each report, and between two slightly different counts as well, since the turn's
  end leaves the last call's output out. agy's own report is now drawn against the same compaction
  point, and once it has sent one in a turn it is that turn's only source: no transcript reads, no
  figure at the end. An agy that sends none is measured as before.

## [3.5.0] - 2026-11-13

### Added

- **Agents that can only poll, through a mailbox: `fleetherd api-agent mailbox`.** Meta's Muse runs
  in a cloud VM nobody can call; it can only run a script every few seconds and make HTTPS requests.
  The new backend reaches it through an agent-mailbox relay (a Cloudflare Worker, separate
  repository) that both sides poll, so neither opens a port. A turn delivers the message, shows
  Muse's progress lines as rows rather than thoughts — the gateway never displays thoughts, and an
  invisible "got it, working on it" is no use — and ends at Muse's final. Because Muse is an LLM
  following rules rather than a protocol, every way a turn can go wrong is said in the chat: a
  message nobody picks up in two minutes is withdrawn and the failure says when Muse last polled;
  five silent minutes end the turn with what arrived (under the gateway's ten-minute watchdog, so
  the person reads why rather than a hang); a late answer or one Muse sends on its own arrives as a
  background update, or opens the next reply when the process was gone. Text only — attachments
  are refused out loud, never dropped — and no model menu. One agent entry per Muse account. The
  generic half of `api-agent` learned what this needed and nothing more: backends without a model
  menu or pictures, and output between turns.

## [3.4.0] - 2026-11-13

### Changed

- **A `/btw` answer no longer lands in the middle of the conversation.** In the web UI the question
  and its answer were two more messages in the transcript — marked, but still between the turn's
  own replies, and usually right in the middle of one still streaming. Now the question stays where
  it was asked as one line, and the answer is read in a card over the composer: it opens as soon as
  the question is sent, follows the answer as it is written, and the line opens it again after ×
  or Escape. On chat platforms the answer, and a refusal, is a reply to the `/btw` — a quote on
  Telegram, Discord, Lark and QQ, the question's thread on Slack — so it hangs off the question
  rather than following the conversation. Where a reply is refused (a native slash command, a QQ
  question older than five minutes) it is sent as before.

- **Mark all read for scheduled sessions is in the side panel's title.** It was a button on a bar
  of its own above the Sessions list; it is now the same check icon the topic list has beside its
  title, shown while Sessions is open.

## [3.3.0] - 2026-11-13

### Added

- **Mark all read in the topic list.** The web UI's Sessions tab could clear every unread badge
  and finished reply at once; the topic list, where most of them pile up, could not. An icon
  beside Clear all topics now does the same there, through the same code, and is greyed out
  while there is nothing to mark. Scheduled runs are left to their own tab's button.

### Fixed

- **A sub-agent opened by a scheduled run is listed under that run.** The web UI keeps scheduled
  runs out of the topic list and in the side panel's Sessions tab, but a sub-agent a run started
  is not a run itself, so the topic list drew it as a conversation of its own, with no sign of
  where it came from. It now goes where its run is: nested under the run in Sessions, folded
  behind the same count pill a topic's sub-agents are, and a question from it lights the clock
  like a question from the run. Both lists now draw their trees with one walk and one row, so
  the two cannot drift apart again.

- **The gateway's log survives the container.** `docker logs` is the live view, but a container
  recreated for an update takes its json-file log with it — and the incidents that most need a log
  are the ones around a restart. On 2026-11-11 a crash and an update cut turns off, and by the time
  anyone looked the account of both had gone with the old container. The daemon now also writes
  `<configDir>/logs/daemon.log`: timestamped lines, 10 MB per file with five files kept, on the
  config volume that already holds conversations and schedules. The daemon writes it itself, so it
  works as soon as the image is updated — no compose change, no log driver, and nothing to do on the
  host.

- **agy's context is measured against where it compacts, not against Gemini's 1M window.** The
  window table was read off agy's status line, but agy stops and compacts far earlier — 256k on
  Gemini 3.8 Flash, 160k on Claude 4.6, 80k on GPT-OSS 120B — so the footer drew a session at
  236k as `236k / 1M (23%)`, 92% of the way to a compaction that then arrived as a surprise.
  Without a `contextBudget` the daemon now uses the compaction point Google hands agy with its
  model list — the figure the relay already reads — while `contextWindow` still overrides it and a
  model nobody has measured still shows no numbers.
- **agy's generic MCP calls are labelled as MCP calls.** `call_mcp_tool` reaches a server agy did
  not preload, its HTTP ones among them, and arrives as kind `execute` with the title `Bash` and
  the server and tool only in the input — so the chat drew `Bash: {"ServerName":…}`, and a turn
  that called an MCP tool looked like a shell command. The row now reads `MCP <tool>` with the
  server in the preview, and the permission card names it the same way.

- **A `/stop` sent while the agent is starting stops it.** A cold start takes seconds, and a
  `/stop` in that window had no session to send the cancel to: the prompt went out once the agent
  was up, and the whole turn ran. On 2026-11-13 a CodeBuddy turn stopped one second in this way
  went on for eleven minutes; reproduced the same day, a `/stop` three seconds into a fresh topic
  still let the agent run its commands and answer. The prompt is no longer sent.
- **`/stop` ends the agent's process if the turn has not ended 20 seconds later.** `/stop` reaches
  a harness as a cancel, which asks and cannot make it, nor say how long it will take: CodeBuddy
  acts on one after 10–12 seconds, long enough that the turn above looked unstoppable and was ended
  with "End agent". Past the deadline the process is ended, the chat says so, and the next message
  resumes the conversation through `session/load` — what `/kill` does, done for you. A harness that
  stops in time sees no change; one that cannot reload a stored session keeps its process, and the
  chat says `/new` ends it.
- **What an agent does after `/stop` is shown.** Every tool call that arrived between a cancel and
  the end of the turn was dropped as the cancel's leftovers, on the assumption that a harness told
  to stop starts nothing new. The turn above worked for eleven minutes with nothing on screen and no
  tool calls in its history. They are rendered now, and a call started after the stop is marked
  `still running after /stop`; only what trails in after the turn has ended is still dropped.
- **`/stop` no longer throws away messages without saying so.** What was waiting behind a turn —
  typed while an agent that cannot take input mid-turn was working — used to be dropped with the
  turn, silently. In the turn above, the person had written "give me a proper plan first"; a later
  `/stop` dropped it, and the agent went back to the original job for another 88 minutes. Those
  messages are now kept: the stop's answer quotes them, they go in ahead of whatever the person
  sends next, and a second `/stop` drops them — quoting them again. A message sent after a `/stop`,
  while the turn is still winding down, is not handed to that turn any more; it starts the next one
  as soon as it ends. `/new` lets go of kept messages and says which.

- **A scheduled task keeps its last 20 runs, and `schedule show` prints them.** Each row is when it
  ran, how it ended, how long it took and the topic its output went to; missed and skipped runs are
  in the list too, because those are the ones nobody sees in the chat. The record a task kept before
  this was one `last`, so a run that failed at 13:33 was indistinguishable by 15:08 from one that
  never happened — answering "how did the last few days go" meant a sub-agent reading the
  conversation library per day (four of them, 58–68 tool calls each, 2026-11-13). Twenty because the
  whole task is rewritten to disk on every run, and an every-minute task would otherwise grow
  `schedules.json` without limit.
- **`schedule run <id> --wait [duration]` waits for the run and answers with its result** — status,
  exit code, duration, and the topic an agent run's output went to. An agent that wants the outcome
  used to write `until …; do sleep 5; done` and then read the conversation back, polling a command
  the gateway already knows the end of. Bare `--wait` waits 10 minutes; `--wait 30m` says how long.
  A wait is at most an hour — past that the run keeps going on its own and the answer would only
  hold a connection open — and under a second is refused as meaningless rather than answered
  instantly. When the wait runs out it says the run is still going, and the run finishes and posts
  its output as any other does.
- **`schedule add/edit --host <id>` names the machine a `--cwd` is on**, which is the way to
  register a task for an agent on another host from a conversation here. The directory is checked
  on that machine (`test -d`, over the same link the run will use) so a typo is refused while the
  agent can still retype it; the path has to be absolute, since a relative one or `~` is resolved
  on the caller's machine and would arrive naming a place on the wrong host; and with no `--cwd`
  the task starts in that machine's own default directory instead of the caller's. The 2026-11-07
  rule is unchanged: a `--cwd` without `--host` is still this machine's, and is still refused for
  a task that runs elsewhere.

- **A scheduled run that fails, is skipped or is missed now says so in the chat.** A turn that ended
  failed posted nothing at all: the person had seen the run's start notice and then silence, which
  reads exactly like a run that is still thinking, while `last` went on showing ok from an earlier
  run. A run skipped because the previous one was still going, and one missed because the gateway
  was down, were recorded and never mentioned. Each now posts one line — `⏰ #id name failed at
  09:26 — reason` — in the conversation the task posts to, deduplicated by reason so a task that
  keeps failing the same way still reports once rather than every run.

### Changed

- **A release refuses a CHANGELOG that still carries conflict markers.** 19 of the 72 merges in
  the week to 2026-11-13 conflicted in `CHANGELOG.md`, and once a failed resolution script let
  later commands run and pushed a `<<<<<<<` line to main. `npm run release` now stops before
  stamping while a marker is still in the file, and folds a repeated `### Added`-style subsection
  into one when a merge left two.

- **A reverse command stops failing after it has worked, and stops hiding what it cut.** A `skills`
  write now waits as long as the repository round trip takes (60 s, the bound `pod-add` already
  had): 19 of 55 writes in a week answered "IPC timeout" after the commit had landed, and agents
  retried into a second one. `sessions read` takes the topic id every other command prints
  (`web:main/c962cd3f`) as well as the library's own (`web#main#c962cd3f`), and `sessions list`
  prints both; a full page says there may be more and continues with `--before <id>`, and a
  `--limit` over the bound is refused in the command's words rather than the schema's. `sessions
  read` also accepts `task-read`'s `--limit`, `--full` and `--reply`, so one word no longer depends
  on which of the two commands was typed. A `--role tool` answer over 50 KB points at `--tail` and
  `--since`; an `--agent` the library does not know lists the ids it does, instead of reusing the
  note about the library's coverage.
- **`task-read --reply` and `--turn <n> --full` print prose: a header line, then the reply or the
  turn as it was written.** Both used to be one TOON cell — a quoted line of `\n` escapes that 25 of
  61 answers in a week needed a script to undo. `--reply --full` is accepted and ignored rather
  than refused.
- **`pods` prints the table first and `gatewayKey` after it.** The key was the first line of all 20
  calls in a week, and every one piped the output through `head`, `tail` or `grep -v` to get past
  it; it is still there when a machine is being added.
- **A name that is not a command says what is.** `fleetherd help` now lists each topic's commands
  (`history — fetch-messages`), and a refused one points at its help topic (`history`) or the
  nearest command (`status` → `task-status`, `agents` → `task-agents`). On a host the refusal also
  says that `FLEETHERD_REMOTE_SOCK` is set and how to unset it to get the full CLI back. The
  `sessions`, `files` and `pods` pages now say when to search the library instead of a harness's
  own transcripts, that a report written for the user is a file to send, and which library skill
  carries the remote-host procedure.

- **`task-send --forward` hands a reply to another sub-agent without retyping it.** Half of the
  `task-send` calls in a week's conversations (99 of 194) were a coordinator passing on a review
  verdict or a commit range by hand, and every copy cost a whole turn: read the update card, write
  the retelling. `task-send <topic> --forward <other topic> "<what to fix>"` now attaches
  `<other topic>`'s last normally-ended reply — the same turn `task-read --reply` answers with —
  whole, under a heading that names the topic and its turn. It is shown in the target topic as a
  folded report bubble, one row per line, and reaches the agent whole in the message it reads. Both
  topics must be ones the asking conversation opened; a source with no normally-ended reply is
  refused before anything is sent, and the answer says so when that source is still working, so
  the forwarded turn is not read as its latest word.

- **A sub-agent's update card says its turn ended, not that it finished.** A turn that ends after
  "the tests are running in the background, I will report when they are done" is a normal end, so
  the card called it finished, and a parent reading only the stage stopped waiting for work that
  was still going. The stage is `turn ended` now — all the gateway knows — and the tally line says
  the same. The `super` skill adds that a reply promising to carry on, or only waiting for a
  command, does not count as done.
- **The `super` skill ends the turn after handing out the parts, instead of polling.** Updates
  arrive as the next turn, so a coordinator that stayed in this one could only sleep and re-read
  `tasks` — 44 of the 50 same-turn repeat queries in a week were cbc's — and sometimes started the
  work it had just handed out. The skill says to end the turn, not to poll, and not to do a part's
  work while waiting.
- **`fleetherd help` no longer lists `--channel` on the commands that refuse it.** The page is
  rendered from the command catalog, which appended `-c, --channel` to every command, so `help
  tasks` advertised a flag `tasks` rejects — the mismatch that made `tasks -c web:main` look
  supported. A command that does not accept the flag says so in the catalog now, and the help page
  leaves it out.
- **`task-new --cwd` says it takes an absolute path, and the `super` skill uses it.** It always
  did — an absolute or `~` path is resolved as given — but the help and a comment described a name
  from `task-agents`, and the skill told the coordinator to write the worktree into the task text
  instead. 38 of 43 sub-agents sent to a named worktree started in the main checkout. The skill now
  has the coordinator make the worktree on the machine that runs the part and pass its path with
  `--cwd`.

- **`/btw <question>`: ask something on the side, even while a turn runs.** Until now a question
  asked mid-turn either joined the turn — and became part of the work — or waited for it to end,
  and either way the answer stayed in the conversation's context for good. A side question goes to
  a copy of the session instead: the gateway asks the agent's ACP `session/fork` in the child that
  is already running, prompts the copy, and deletes it, so the answer knows the whole conversation
  while neither it nor the question is ever part of it, the running turn is not stopped, and no
  second agent is started. The answer is a message of its own opening `↪ btw: <question>`, marked
  **Side question** in the web UI, and it reports nothing about the conversation (no footer, usage
  or status strip — those would be the copy's numbers). `/stop` stops it too. Whether an agent can
  is read off its `initialize` every time, and a refusal says which agent and why: claude, codex and
  opencode were probed to fork (claude-agent-acp 0.81.0 only after `session/resume`, which is sent
  when declared); agy and CodeBuddy declare no fork; and opencode is held to between turns, because
  its copy of a session mid-turn carried on with that turn too and ran its command a second time.

- **A failed turn can be retried from its ❌.** The notice now carries Retry, which sends that
  turn's input again — every message of it, attachments included — and, when there is more than one
  agent, Retry with another agent, which asks which one first. Until now the only way was to copy
  the message out and send it again: twice in one day the person pasted a whole request into a new
  conversation with another agent after agy failed upstream (#208467 → #208472, #208530 → #208565).
  A tap is the person's own act: a continue waiting after the failure is called off, and the input
  goes in as theirs. Another agent takes over the topic when it has no session yet; one that has a
  session keeps its agent, so the input goes to a new topic for the other one, beside this one and
  in the same directory when both are on one machine. The buttons come off once they stop meaning
  anything — used, or superseded by a later turn — and on a platform without buttons (WeCom,
  DingTalk) the notice is the plain text it always was. The web UI's own Retry is unchanged: it is
  for a message the browser never managed to send.

- **A message the agent never received goes along with the next one, and the chat says so.** A turn
  whose start failed never sent its prompt, and the ❌ only gave the cause — so the "continue" sent
  after it, by the person, the parent agent or `hooks.turnFailed`, was the only thing the agent ever
  read. On 2026-11-07 thirteen sub-agents failed to start, were each sent "继续执行原任务", and went
  looking through their own session logs for a task they had never been given; a sub-agent's task
  is handed over once, so it was simply gone. Such a turn's messages are now held and sent in front
  of whatever starts the next turn — a message, a continue, a sub-agent card, a scheduled run — and
  the ❌, the sub-agent card and the library all say "The agent did not receive this — it will be
  sent along with the next message." A scheduled prompt, the operator's continue message and a
  slash command are not held. Retrying the turn sends it instead, never both.
- **A usage limit cools the whole agent down, not each conversation separately.** `limit` is the
  account's, but `hooks.turnFailed.continue` counted per conversation: on 2026-11-07 eight cc
  sub-agents hit "All credentials … are cooling down" together, each continued three times on its
  own, every attempt spent ~200 s in Claude Code's own retries, and the parents woken by their
  failure cards failed and continued too — 43 failed turns in 11 conversations over 1.5 hours. Now
  their continues wait in one line: when the wait ends, one is sent to find out; if it gets through
  (or any turn on that agent ends normally) the rest go at once, and if it hits the limit again the
  wait doubles. The agent's limit gets `max` continues in all, not `max` per conversation — when
  they are spent, every conversation waiting on it is left for the person. While an agent cools
  down, sub-agent update cards for a parent it answers are held, said once in the parent's topic,
  and sent when the limit lifts — an agent with no continue policy cools down too, for that.
- **A startup failure says whether the process came up.** Every startup timeout told the person to
  check that the launch command was on PATH. The four agy timeouts of 2026-11-11 had answered
  `initialize` in 11 ms and hung on `session/new` behind a relay answering 502 and a DNS timeout.
  The message now tells the two apart: "did not start — its process gave no answer to initialize"
  points at the command and the machine; "started, but session/new got no answer" (or "failed:"
  with the agent's own error, its `data` included) points behind it, at the backend, relay or
  network. Either quotes the last lines the agent wrote to stderr.

- **A task's card is posted in the conversation the task posts to, and quotes the prompt in full.**
  It used to go only where the change was made, with the prompt cut at 200 characters: a sub-agent
  rewrote a task's prompt from a conversation the task never talks in, the card said "…" and the
  conversation that would run the new text at 18:00 saw nothing (2026-11-13). Whoever will read the
  output is now told what changed, and reads the whole text — as a blockquote, chunked to the
  platform's message limit, since an agent's prompt can outgrow one message.
- **`help schedule` documents compound cron**, which the code has supported all along and
  several running tasks use: several 5-field expressions separated by `;` are one schedule that runs at
  whichever comes next. The `schedule` tool's description now also says that a wait longer than the
  turn, or a result that should arrive later as a message, is a task here — a background process a
  shell starts dies with the session, which is how a two-hour monitor produced nothing at all.

## [3.2.0] - 2026-11-13

### Added

- **An HTTP API is enough to be an agent: `fleetherd api-agent <backend>`.** It speaks ACP on
  stdio and calls the backend over HTTPS, so the daemon starts it as an ordinary `custom` harness
  and learns nothing about the service — the same arrangement as any other ACP child, with no
  daemon change. The first backend is Antigravity on Google's Interactions API: a turn is created
  in the background and followed as an event stream that replays from the start (a dropped
  connection reconnects and skips what was already read; a reconnect after the answer finished is
  recovered from the interaction itself), the sandbox's code execution is drawn as a tool row,
  `/model` offers the six values `agent_config.model` accepts, and the interaction and
  environment ids are kept one file per session under `<configDir>/api-agent/<backend>/` (0600,
  seven days by mtime) so a daemon restart or an idle reclaim continues the conversation instead
  of forgetting it. What it cannot do, it says: no local files, no MCP, no
  `send_file`/`schedule`, no mid-turn steering; `/stop` ends the turn here at once and the
  server-side cancel is best-effort (the API accepts it only while the interaction is running).
  Failures are written for the chat — a context is called expired only when the API says the
  interaction is gone, and the session is reset then; a rejected request is reported as it is and
  keeps the session; hitting the token cap names the cap; a 429 carries the upstream message and
  `retry-after`. `--max-tokens` defaults to 200000 because one turn is a whole agent loop, and the
  harness spends ~5.3k input tokens before it says anything.

## [3.1.0] - 2026-11-12

### Added

- **A topic row says how long it has been working, or how long since it stopped.** A sidebar of
  parallel conversations is read to answer "what is still going", and the dot alone said whether
  something was running, not whether it had been running for two minutes or two hours — or whether
  the reply you are looking at arrived a moment ago or yesterday. Each row's second line now ends
  with that span (`3m`, `1h`, `1d10h`), in the running blue while the agent works and grey as
  `12m ago` once it has stopped; a /super dispatcher counts from the earliest start among the
  sub-agents it is waiting on, and a topic nothing has been said in shows no time at all. Hovering
  gives the clock time. The label is rewritten in place every 30 seconds rather than by repainting
  the list, and the Sessions tab's last-activity line uses the same units.
- **The web UI fetches a topic that needs an answer before it is opened.** The green rows are the
  ones a person is about to tap, and tapping one cost the same full sync as any first visit — up
  to 1000 messages, 83 KB gzipped and 2.3 s at 500 kbps for a long topic. The page now fetches the
  four most pressing of them in the background, in the order the sidebar draws them, one at a time
  and only while the tab is visible, and opening one paints at once and opens a resumed stream
  from the snapshot — under a kilobyte of status, machines and `resumed` — instead of downloading
  the topic again. Measured in Chromium at 400 ms RTT / 500 kbps: the prefetch of a 1000-message
  topic took 1.7 s and 83.3 KB while another topic was being read, and opening it went from 2.3 s
  to 0.4 s. The copies have their own budget (four topics, 2000 messages), a reply that arrives
  while one is waiting is fetched again, and nothing is fetched for the topic on screen, a
  scheduled run, or a topic already held in memory.

### Changed

- **A scheduled task is a row in the side panel, not a card.** The Tasks tab and the topic list are
  read the same way — what is it, what is it doing, and one control — so they draw the same row now
  (`rowHtml`), and the Sessions tab's rows do too: a state dot, the name, and one quiet line with
  what it is doing (a countdown, `running now`, or the state word), where it posts, how the last run
  ended and its tags. The cron expression left the row for the row's hover card and the detail,
  which is what makes a column of tasks scannable: it was the widest thing on every card and the one
  field nobody reads at a glance. A task's actions moved into the ⋯ every row now has — Pause or
  Resume, Run now (greyed while a run is in flight, with the reason), then Delete — which also gives
  a scheduled run the same Star / End agent / Delete a topic row has instead of a bare ×. Delete
  asks once, through the same `confirm` deleting a topic uses. The menu is one box shared by all
  three lists, re-found after each poll's repaint and closed when the row it acts on is gone.
- **`/cd` and `/new` list projects by name by default.** The directory menus used to lead with the
  projects chosen most often and most recently (a fortnight's half-life); they are now alphabetical
  after the root unless config.yaml says `workdir.sort: frecency` (or the shorthand
  `workdirSort: frecency`), which brings the usage order back. A config that sets neither sees the
  new order after upgrading.

## [3.0.0] - 2026-11-11

### Changed

- **talkcode is now fleetherd.** Too many projects already go by names like talkcode — in
  search results, on GitHub, as npm packages — for the name to say which one this is. Everything
  carries the new name: the repository (noir017/fleetherd; noir017/talkcode is gone, not
  redirected), the command, the release asset `fleetherd-X.Y.Z.tgz`, the image
  `ghcr.io/noir017/fleetherd`, the config directory `~/.config/fleetherd`, the directory on each
  host `~/.fleetherd` and its `fleetherd-remote`, the `FLEETHERD_*` variables, the bundled skill,
  the skill keys `fleetherd-resident` / `-category` / `-hosts` / `-harnesses`, and the
  skills-repository commits (`fleetherd`, `fleetherd-web`, `Fleetherd-` trailers).

  Unlike the rename to talkcode at 2.0.0, what already runs keeps running: `talkcode` stays a
  command — on the gateway, inside agents and on hosts; `TALKCODE_*` is read when the new variable
  is unset, and agents get both, since a host may still carry an older CLI; an existing
  `~/.config/talkcode` is used where it is, never moved, because it may be a bind mount and
  config.yaml may hold absolute paths into it; each host's `~/.talkcode` is moved to `~/.fleetherd`
  on the first connection, with a link left at the old name for sshd configs, ssh includes and the
  skill links that point into it; skills with `talkcode-*` keys, commits by `talkcode*` and the old
  bundled `talkcode` skill link are read or cleaned up as the gateway's own — with the resident
  guard treating both spellings as one key, so an agent cannot promote a skill by writing the old
  one. All of this goes in a later major.

  One step is the operator's: the image and the container's home moved (`/home/fleetherd`), so a
  compose file written for talkcode needs `image: ghcr.io/noir017/fleetherd` and its mounts under
  `/home/fleetherd`, and the host wrapper is installed as `/usr/local/bin/fleetherd` with
  `talkcode` linked to it. The new wrapper finds `~/apps/talkcode` and a container named talkcode,
  and refuses to update a compose file that still names the old image or home rather than start a
  gateway with no config.

## [2.60.0] - 2026-11-11

### Changed

- **The web UI's `/cd` menu lists the whole workspace on one page.** It was paged at the shared menu
  size — 24 — the number that keeps a page of long model ids to one phone screen; a list of short
  directory names has no such cost, so a 32-directory workspace was two pages for no reason a
  browser imposes. The web UI now declares `workdirPageSize` (61 — the scan's 60 sub-directories
  plus the root it prepends) and `/cd` never pages there, while `/model` keeps its 24.

## [2.59.0] - 2026-11-11

### Added

- **The web UI's skills window opens on the list it last saw.** `api/skills` is not a cheap read:
  the store opens and hashes every delivered file of every skill before it answers, so opening the
  window meant staring at **Loading…** each time. The browser now keeps the last answer — a row per
  skill, a few kilobytes, in the localStorage the page already uses for drafts — and paints it
  before the request leaves, while a silent refresh corrects it; the list is redrawn only when the
  answer differs, a failure behind it says nothing, and neither an open skill nor a half-typed New
  form is taken away. A refresh button in the header asks by hand and reports a failure; on a
  skill's page it also re-reads that skill unless the editor holds unsaved text. Each name can be
  copied from its row or from the skill's page, with the old `execCommand` fallback that the
  plain-http origins this page is often served from need. A list answer that a switch has made
  stale is dropped rather than drawn, and the list is asked for again once the switch is done, so
  a refresh can never put the old state back.

### Changed

- **The web UI's conversation library is a History tab beside Topics, and a conversation opens where
  a topic does.** In 2.58.0 it was a window over the page with a transcript of its own — role labels
  over plain text — so a reply full of code, tables and tool calls read nothing like the same reply
  in its topic. The sidebar's header is now two tabs; History holds the list, the search and Load
  older, and a row opens in the transcript's place, drawn with the same bubbles, markdown and folded
  tool lines (the daemon renders the read as a topic's messages). It is read-only, and says why
  where the composer was — another platform, or a topic cleared from this page — with **Open the
  topic** while the topic is still here and the note when a read was cut at 500 messages. The topic
  underneath keeps its stream and its place: **Close**, the Topics tab or any topic puts it back,
  and while it is covered nothing is marked seen and nothing pasted lands in its composer. On a phone
  a picked conversation closes the drawer like a picked topic. Neither the tab nor the conversation
  survives a reload, since `?t=` is what links and notifications open. At a sidebar under 232px the
  two tabs show their icons instead of their words.
- **The web UI's topic filter now keeps or drops whole conversations.** Filtering used to work on
  single rows: a matching sub-agent kept its parent only as dimmed context, the tree was forced
  open without its fold control, and the result was ordered by the match rather than by the list,
  so a search made the same conversation look like a different thing. A filter now picks
  conversations — a root and every sub-agent under it — and any match in the tree keeps all of it,
  drawn exactly as it is without a filter: the same fold and fold count, the same needs-you block
  and divider, the same order and stars, nothing dimmed. Because the unit is the conversation, the
  chips and **Showing N of M** count conversations rather than topics, so a chip's number is the
  number of conversations a tap on it leaves.

## [2.58.0] - 2026-11-10

### Added

- **The web UI can read every conversation the gateway ever recorded.** A button beside **Clear
  all topics** in the sidebar header opens the conversation library: every agent, every platform,
  including the topics cleared from the switcher and the ones that never had a topic here. It is
  the same `history.db` `talkcode sessions list/search/read` reads, and it is read-only — a list
  with each conversation's agent, platform, last activity and size; a keyword search over the whole
  library; and a conversation opened from its first message. A read the library had to cut short
  says so above the transcript rather than looking like the whole thing, and a conversation that
  is still a topic here offers the way back to it. `HistoryStore.list` gained an all-time mode and
  a keyset cursor, because "every conversation" cannot be the seven-day window `sessions list`
  means.

### Changed

- **The web UI's state filter is one row under the search, not a click inside Filter.** The topic
  list's four states (Needs you, Running, Idle, No agent) and the task list's four (Running,
  Active, Paused, Ended) were chips inside the Filter panel, so the filter a person reaches for
  most cost a click to see and another to put away. Both lists now draw that group as a pinned
  row of the shared `makeFilterBar`, always on screen and never wrapping: at the sidebar's 180px
  and the side panel's 220px the words give way to an icon and the count, with the full name on
  the chip's title and aria-label, and the short words return once the bar is wide enough. The
  Filter dot and highlight count the panel's groups only — a pinned chip is never hidden state —
  while **Showing N of M** and **Clear** still cover every group.

## [2.57.0] - 2026-11-10

### Added

- **An agent can pin the harness's own session options, and Cursor finally exposes them.** Cursor's
  ACP server reports one pre-combined model variant per model (`grok-4.7[context=256k,…]`) unless
  the client says it can render a parameterized picker — and a combination it did not pre-combine,
  such as 500k with extra-high effort and fast off, is rejected as an invalid model value, so it
  could not be chosen at all. A `custom` agent whose command is named `cursor-agent` now gets that
  picker: the model, its context size, its reasoning effort and its fast mode arrive as separate
  options, which is also what makes `/effort` work there. The ones chat has no command for are set
  by the new `options:` map on the agent definition, applied at session start and again after a
  model switch, before the conversation's own `/effort` — so a pinned `reasoning_effort` is a
  default, not an override. An option the current model does not offer is skipped with a log line
  rather than forced.

  ```yaml
  agents:
    - id: cur
      harness: custom
      command: cursor-agent
      args: [acp]
      options:
        context: 500k
        reasoning_effort: xhigh
        fast: false
  ```

## [2.56.0] - 2026-11-10

### Added

- **The web UI's Sessions list groups runs by day and month, and marks them all read in one tap.**
  A daily task opens a topic per run, and the list had become one undifferentiated column: this
  month's runs are now grouped by day and everything older by month, each group folded or opened
  on its own and remembered in the browser — the newest group and the one holding the topic on
  screen start open, and a folded header still says how many replies are unread and whether a run
  is working or waiting on an answer. **Mark all read** clears every badge at once and reports the
  replies the daemon still counted as unseen through the same `api/seen` the open topic uses, so
  the green finished marks go with them.

### Changed

- **Reloading the web UI is a 304, not 134 KB.** The page was served `no-store`, so every reload
  and every reopened tab downloaded the whole document again — 2.6 s on a 500 kbps link, 6.3 s at
  200 kbps — and the daemon rendered and gzipped it afresh each time (20 ms on the event loop). The
  reason was that a stale page after an upgrade is a support question; that rules out a cache used
  without asking, not one that asks. The page now carries an ETag that is a hash of its rendered
  bytes and `private, no-cache`, so the browser asks every time and an upgrade, a new title or a
  terminal turned on still reach the next load; it is rendered and compressed once. A reload at
  200 kbps went from 6.3 s to 1.0 s. The browser caches by address, and the address names the topic
  (`?t=`), so the first load of each topic's address in a browser still downloads the page once.
- **A web UI tab in the background stops receiving.** A phone on the table or a desktop tab behind
  others kept its event stream open and was sent every message in its topic and the whole topic
  list after every message posted anywhere — 2.5 KB per message at 200 topics. A tab hidden for
  15 seconds now closes its stream, and when it is looked at again it resumes from the last event
  it had: what was said meanwhile is replayed, with the topic list as it now is. Nothing on the
  page relied on the stream while hidden — notifications are Web Push. A sync now carries a resume
  point of its own, so a connection that drops straight after one resumes instead of taking the
  whole topic again.
- **A message in one web UI topic no longer re-sends the whole topic list to every page.** Every
  message posted anywhere sent every open page the entire list — 34 KB of JSON, 2.5 KB gzipped at
  200 topics, growing with each topic — although only that topic's row had changed. Pages are now
  sent the rows that changed, the ids that went, and the order only when they could not work it out
  themselves: 0.07 KB for the same message. A page resuming its stream says which list it holds and
  is sent the whole list only if that moved.
- **Going back to a web UI topic no longer downloads all of it again.** Every switch was a full
  sync of up to 1000 messages — 85 KB gzipped and over three seconds at 500 kbps for a long topic —
  even straight back to the topic just left, because the browser's cache keeps only the last 200
  and a switch emptied memory. The page now keeps the last topics it left in memory (up to 8, 4000
  messages between them) and resumes their stream from where it was: only what was said meanwhile
  comes down, or the whole topic as before when the daemon's backlog no longer reaches that far.
- **The web UI uploads files as bytes, not as base64 in JSON.** Base64 is a third larger than the
  file, and on a slow uplink that third decided whether a send finished inside its time limit at
  all: at 250 kbps a 1 MB file went up as 1.33 MB, ran past its 37-second limit, was retried twice
  from the start and failed after 110 s. A send that carries files is now posted to the same route
  as `application/octet-stream` — the request's JSON with each file's size, then the files — and the
  daemon turns it back into the same request and checks it with the same rules, size cap included.
  The same file now arrives in 33 s. Text alone is still sent as JSON.
- **The web UI's page is sent as brotli to a browser that takes it.** 114 KB instead of 139 KB of
  gzip, 18% less on a first load. Brotli at that ratio takes about a second, so it is made once, off
  the event loop, the first time a client that accepts it asks, and gzip is sent until then.
  Browsers ask for brotli only over https, so it reaches a page behind a TLS proxy that asks the
  daemon for it. The event stream stays gzip.
- **The web UI's topic list puts a topic with no title yet at the top.** A new topic is named by
  its first message, so until then it read as "Untitled" — and, with no agent behind it yet, sank
  to the bottom of the column among the topics that are not doing anything, at the moment it was
  the one the person had just opened. It now sits directly below the green needs-you group and
  above every state; a sub-agent's topic keeps its place under its parent, and the filter bar
  still counts it under the state its dot shows.

### Fixed

- **A web UI page left open through a daemon restart catches up by itself.** Two ways it did
  not. After a crash, `EventSource` reconnected with its last event id, the new process — whose
  numbering starts at 1 again and whose backlog is empty — found nothing newer in it and sent
  nothing: the page went on showing a transcript the new process had never seen, silently. Event
  ids now name the process that sent them, and one from another run is answered with a full sync.
  After an ordinary stop, the daemon's `bye` stopped the page for good with "Reload when it is
  back"; the page now reconnects on a back-off (1 s doubling to 30 s), and a stream refused by a
  proxy's 502 while the daemon is down no longer puts up the sign-in gate — only a 401 does. When
  the daemon that comes back serves a different page, a line above the composer offers a
  **Reload** instead of reloading by itself over whatever was open.

## [2.55.0] - 2026-11-09

### Changed

- **The web UI's topic menu ends an agent on the click.** "End agent" used to open a dialog
  listing every process it would stop and wait for a second confirmation; the item's own label
  already says how far it reaches ("End agent + 2 sub-agents"), and the power button in the
  header never asked. It now posts at once, carrying the list the page held so a sub-agent opened
  since is still left alone. A runtime that cannot resume leaves its process up, and the page
  says so in one alert rather than leaving a lit row unexplained.

## [2.54.0] - 2026-11-09

### Added

- **The web UI shrinks a large picture before it uploads it.** A phone writes 3–10 MB for one
  photo, and the upload — not the model — is the slow half of sending it: every harness sees at
  most about 3 MP anyway. A still over 300 KB is now redrawn to about 3.1 megapixels (2048×1536
  at 4:3, with a 4096 px cap on one side for a panorama) and encoded at the highest quality that
  stays under 300 KB — every still, JPEG included, as WebP where the browser really writes it,
  and as JPEG where iOS Safari answers a WebP request with a PNG — with the extension and MIME
  following the new format. A common phone screenshot keeps its own size or comes out close to
  it, so its text stays the size it was. GIF, SVG and anything already small go as they were, a
  picture that cannot be decoded is sent untouched, and a Send pressed during the second the
  shrink takes waits for it — in that conversation only, so switching topics cancels the wait
  rather than sending it elsewhere. Re-encoding also drops EXIF, GPS included.

## [2.53.0] - 2026-11-09

### Added

- **The web UI shows which machines are offline.** A remote host's connection is opened on demand
  and closed when idle, so "not connected" said nothing, and a message to a laptop that had gone to
  sleep just sat there — held until it came back, or failing only once it was tried — with nothing
  on screen saying why. The gateway now checks every host once a minute with a TCP connect to its
  ssh port (no login; offline after two failures in a row, five seconds apart), and the web UI marks
  an offline machine in the line of every topic on it, over its agents on a new topic (dimmed, still
  choosable), and above the composer of a topic on it, with the time it went. The `/agent` menu on
  every platform says `offline` after its name.

### Fixed

- **`pod-add`, `task-new --model` and `reload` no longer report a timeout for a change that went
  through.** The CLI waited 10 seconds for an answer; adding a host installs the helper on it, a
  reload reads every host (up to 20 seconds for one that does not answer), and a sub-task with a
  model starts the agent to read its model list. On a cold host each took longer, the CLI said
  "IPC timeout", and an agent that retried added the host twice or proposed the sub-task twice.
  They now wait up to 60 seconds, as `schedule add` already did.

## [2.52.0] - 2026-11-09

### Fixed

- **`-c` and `--version` after a command belong to that command.** Commander read the global
  options anywhere on the line, and two of them share a name with a command's own:
  `talkcode fetch-messages -c <channel>` was taken as a config file ("config not found at
  /tmp/<channel>"), and `talkcode skills patch <name> --version <v> --content …` printed the
  CLI's version and exited 0 without patching anything. An agent lost a skill edit that way and
  wrote a second skill on the same subject instead. Global options now count only before the
  command: `talkcode -c <file> start` works as before, `talkcode start -c <file>` no longer does.

### Changed

- **The automatic review sees the skills a conversation is about, not only the ones it used.**
  Up to three more skills whose description best matches what the person wrote come in full, with
  the reference files that best match it quoted. A review used to see every other skill as one
  line, so it could neither tell that a reference on the subject existed nor quote it to edit it:
  three reviews wrote three files on one subject into one skill. A skill read or written through
  `talkcode skills` or the `skills` tool now counts as used for this, too.
- **A file a review writes has to be linked from its SKILL.md.** The same answer adds the line with
  an `edit` (or carries it in a `create`'s body), or the file is refused: an agent reads the rest of
  a skill only where SKILL.md sends it, and four reference files in one skill were linked from
  nowhere.

### Added

- **The review can suggest archiving a skill.** When two skills cover one subject, it moves the
  useful part into the one that stays and suggests archiving the other. The gateway never applies
  it: the Reviews tab lists it under **Suggestions** with an **Archive** button (the Skills tab's
  own archive), and it leaves the list once the skill is archived by any route. "Never delete"
  alone had left two skills on one tool side by side, with the review that saw both saying nothing.
- **A suggested preference already in the instructions leaves the Reviews tab by itself.** One
  adopted word for word was still listed two days later, because only Dismiss took a suggestion
  off.

## [2.51.2] - 2026-11-07

### Fixed

- **Sub-agents start in batches, so a large card no longer times out every part.** Confirming
  thirteen parts used to spawn thirteen agent processes at once; on a 2-core host each cbc child
  costs about 4.5 CPU-seconds and 500MB before it answers, the machine went into swap, and every
  part failed with `startup timed out (30000ms)` before any work began. Cold starts are now capped
  at four per machine (this one, or a remote host's), and a queued start waits without its own
  30-second budget running.

## [2.51.1] - 2026-11-07

### Changed

- **A sub-task carries what the coordinator already found.** `/super` and `talkcode help tasks`
  asked for the goal, the constraints and how to tell it is done, and to leave the how to the
  sub-agent. Coordinators read that as "leave out what you know": a task arrived as a goal and a
  test, without the files, the cause or the dead ends its author had already worked through, and
  the sub-agent spent its first turns finding them again. They now hand those over and leave out
  only the steps nobody has worked out.

## [2.51.0] - 2026-11-07

### Changed

- **A question about a delegated investigation is answered by the part that ran it.** The
  coordinator used to answer from its own reading of the job, even while the sub-agent held the
  evidence — close enough to sound right and wrong in the details. It now sends the question to
  that part with `task-send` and uses its answer, and looks for itself only when no part covers it.

## [2.50.0] - 2026-11-07

### Added

- **Search and filter the topic list.** With sub-agents, a web UI sidebar holds dozens of topics,
  and finding one meant scrolling past the rest. A search box above the list now matches a topic's
  title, agent, directory and host; Filter opens chips for its state (needs you, running, idle, no
  agent), the star, the agent and the host. A sub-agent's topic that matches is drawn under the
  topics above it, dimmed, so the tree still reads. The choice is kept per browser. Clear still
  clears every topic, not only the ones shown, and says so while a filter is on.
  [→](docs/web-ui.md)
- **Tags on scheduled tasks, and a filter and sort for the Tasks list.** The side panel listed
  every task in one fixed order. A task can now carry up to five tags — `talkcode schedule add`
  or `edit --tag ci,report`, the `schedule` tool's `tag`, or `+ tag` on its card in the web UI —
  and the Tasks list can be searched, filtered by status and tag, and sorted by status (the old
  order, still the default), next run, last run or creation. A tag is letters of any script,
  digits and `- _ . /`; a hand-edited `schedules.json` with a bad one loses that tag, not the task.
  [→](docs/scheduled-tasks.md)

### Changed

- **A topic row's star and × are one ⋯ menu, which can also end the agents.** The menu holds
  Star, End agent and Delete. End agent ends the topic's agent and those of every sub-agent topic
  under it that has one — after a confirmation listing them, and only those listed: a topic
  opened after the list was shown is left alone. Each conversation is kept, as with `/kill`. Ending
  them does not start the agent above again: a finished sub-agent's report still waiting to be
  sent is dropped only when the topic it was going to is being ended too. The power button beside
  the title still ends only the topic on screen.
  [→](docs/web-ui.md)

## [2.49.0] - 2026-11-07

Mostly the automatic review, after two days of it on a live gateway: it ran reliably, but most of
what it produced went unread or unused, the changes it made to a person's skills were right in fact
and wrong in shape, and only an agy agent could run it.

### Added

- **Any agent can review, or an OpenAI-compatible endpoint.** The review was one `agy -p`, so it
  could only use agy's models and agy's quota. `review.agent` now takes an agent of any harness on
  any host, and `review.api: {url, key, model}` sends the review as one `/chat/completions`
  request to newapi, CLIProxyAPI or anything else that speaks it. A reviewer still cannot change
  anything itself: an endpoint has no tools; claude, opencode and codex run one session of their
  own in an empty directory, with no MCP servers, every permission request refused, and their
  tools switched off — claude with none at all, opencode with every permission denied, codex
  without its shell; agy stays on `agy -p` with every class denied, because `agy acp` reads no
  settings. Each switch was measured with a prompt asking the agent to read a file outside its
  directory, write one and run a command. A codex review whose write is refused ends as a failed
  attempt. A `custom` reviewer, whose switches the gateway cannot know, gets `review.args` added
  to its command for reviews only. `/setting review.agent` now offers every agent.
  [→](docs/skills.md#auto-review)

### Changed

- **The web UI draws its own icons instead of emoji.** A glyph is drawn by whatever font the
  reader's system has, so the page looked different on every machine, colour emoji ignored its
  palette, and a symbol a font lacks showed as an empty box. Tool bubbles (📖 💻 🔍 …, the ✓ / ✗ and
  a sub-agent's ↳), the lifecycle reactions (👀 ✅ ❌), menu marks (● ☑ ☐ ⌂) and page arrows, and
  the page's own controls (☰, the gear, the star, a fold's arrow, the microphone, `>_`) are now
  hand-drawn SVG in the text's colour, on its baseline. Only the web UI changes: every other
  platform gets the same text as before, and an emoji an operator configured that has no icon is
  still shown as itself.
- **The `skills` tool now names the library's skills, by category, instead of counting them.**
  With only `In the library: 协作 3, other 4.` the four skills the review had written in two days
  were read twice in all, and there were six searches in 19 hours — an agent spent a turn on agy's
  context accounting with `antigravity-config` in the library, and never looked. The line is now
  `In the library: 协作: grilling, siyuan-notes; other: antigravity-config, …`, only the library
  skills that reach that agent; past 40 names it goes back to counts, so a large library does not
  grow every request. A skill the review creates now carries a category too.
  [→](docs/skills.md#resident-and-library)
- **The review edits a file instead of retyping it.** A change to an existing `SKILL.md` or
  reference is now a list of exact replacements, each of whose originals must occur exactly once
  in the version the review was shown — or the change is refused. Retyping the whole `SKILL.md`
  took 18 000 characters to add two lines to server-ops, and changed an unrelated word on the way;
  that action is no longer offered, and is refused if it comes anyway. `write-file` from the
  review now only creates a file, never replaces one.
  [→](docs/skills.md#auto-review)
- **The review is shown what the conversation already wrote, with its current text, and is told
  to record only what was done.** It was given the names of skill files the agent wrote with an
  editor, and missed the ones written through `talkcode skills` altogether — so it added a rule to
  server-ops' `SKILL.md`, twice, that the agent had already put in one of its references. Those
  writes are now found in the skills repository by the conversation that made them, and quoted.
  It is also told not to record a plan nobody ran, a guess, or something later overturned: one
  review proposed writing an agreed-but-never-executed plan into server-ops as a rule, after
  another conversation had shown it would not work, and was stopped only by a version clash.
  [→](docs/skills.md#auto-review)
- **Fewer preference suggestions, and none you already have.** Of the 26 the review suggested in
  two days, all were cleared from the Reviews tab and two ever reached the instructions. It now
  suggests only what you said yourself and would want in any project — not something about one
  project or one machine, not an agent's idea you agreed to — and is shown every file of your
  instructions, not only `common.md`, so the rules kept for one kind of agent are not suggested
  back either.
  [→](docs/skills.md#auto-review)

## [2.48.0] - 2026-11-07

### Added

- **`contextBudget` moves where agy compacts.** agy compacts where Google tells it to, per model, with
  the model list it fetches at startup — at 256k for Gemini 3.8 Flash, a model with a 1M window — and
  nothing on the machine overrode that: agy's settings, `AGY_CLI_AUTO_COMPACT_OVERRIDE` and a binary
  with its own clamp patched out all still compacted at 256k (measured on agy 1.5.2). An agy agent
  with `contextBudget: 900000` now runs behind a relay that agy reaches through `CLOUD_CODE_URL`: it
  forwards every request as it is and rewrites only that model list, so each model whose window can
  hold the budget compacts there. The footer and `/context` then count against that budget, which is
  where the conversation will actually be compacted. A 600k Gemini 3.8 Flash context was confirmed to
  work. See [agents](docs/agents.md#antigravity-agy).
- **Relays, a general way to stand between an agent and its API.** The mechanism under
  `contextBudget` knows nothing of agy: a loopback listener that forwards an agent's traffic and hands
  the responses on named paths to a transform in the gateway. For an agent on a remote host it runs
  inside talkcode-remote, so the model calls never leave that machine and only the named responses
  cross the link (`rpc relay`, `relay-req` / `relay-res` — see `remote/README.md`). That is the first
  listening socket talkcode-remote opens: on 127.0.0.1 only, to the upstream the gateway named, adding
  nothing to what it forwards (AGENTS.md, security invariant 5).

## [2.47.1] - 2026-11-07

### Fixed

- **The log no longer calls a skill archived when a person only moved it to the library.** On a
  remote host every take-back was logged as `(archived)`, so two active library skills showed up
  as archived. Each line now names its real reason: `(archived)` or `(in the library now)`.
- **A scheduled task no longer stores a directory from one machine to run on another.** `schedule
  add --agent <an agent on a remote host>` without `--cwd` took the registering conversation's
  directory — a path on the machine it was typed on — and `schedule edit --agent` moving a task to
  such an agent kept the old machine's directory; either run then started where that path names a
  different place, or nothing. Both are now refused, as a `--cwd` typed on another machine already
  was for `edit` (and now is for `add`), and every refusal names what works: the command from a
  conversation on the task's machine, adding a `--cwd` there when moving a task. A task without a
  directory, a bash task (it runs where it was registered) and anything on one machine behave as
  before.
  [→](docs/scheduled-tasks.md)

## [2.47.0] - 2026-11-07

A pass over what a gateway running for weeks, with dozens of topics streaming at once on two cores,
spends its memory and its event loop on. Each item was measured before it was changed.

### Fixed

- **The web UI no longer holds an unbounded backlog for a browser that stopped reading its event
  stream** — a phone put down with the page open used to cost the daemon hundreds of megabytes on a
  busy day. A stream more than 2 MB behind for a minute is cut, and the page reconnects and catches
  up from its last event.
- **`conversations.json` is now written atomically** (temp file + rename). The old in-place rewrite
  could leave a truncated file if the process was killed mid-write, and the next start read that as
  empty, losing every binding and session id at once. A turn's lane now rides on its in-flight mark,
  so a turn costs two full rewrites instead of three.
- **Several pieces of per-conversation state no longer outlive what they describe.** A harness
  picker nobody clicked is replaced by the next one. A finished one-off scheduled run's status and
  outcome are dropped, and so is its pending auto-continue. The outbound pacer forgets a chat's lane
  once a fresh one would behave the same.
- **A line of unmatched `[` no longer stalls the gateway:** each one re-read the rest of the line
  for its `]`, so 20 000 of them took 0.8 s.

### Changed

- **Long replies render faster on Telegram, Slack, LINE/QQ/WeCom and the web UI.** Every streaming
  edit re-renders the whole message, and the inline scanners tried every rule at every character;
  they now copy plain text up to the next character a rule can start with — 6–10× less work on real
  agent replies, under 3× on the web UI where block parsing is now most of the cost — with
  byte-identical output.
- **Keeping a long topic's transcript on disk no longer stalls the daemon** for tens of milliseconds
  every few seconds while it streams, a message no longer rewrites the whole topic list on its way
  in, and a topic list that has not changed is no longer re-sent to every open page.
- **A sub-agent's `task-read` and `sessions read` no longer fetch 20,000 rows to fold ten:** they
  read in batches and stop once they have enough, 44 ms down to 2 on a long topic, with the same
  answer.
- **The skills tool's search no longer reads and hashes every skill file** to see whether its index
  is stale; it compares file stats, so a search over 17 skills dropped from up to 25 ms to 4.
- **Opening the conversation library after a restart no longer scans every message for each
  interrupted turn**, and listing conversations and the minute-by-minute review sweep stop counting
  rows they never show.

## [2.46.2] - 2026-11-07

### Fixed

- **agy shows its context again after a turn that ran tools, and while one runs.** Since 2.40.0
  moved agy onto `agy acp`, its context came only from the usage a turn reports at its end, which agy
  sums over every model call in the turn — the context for a turn of one call, and nothing usable
  for a turn that ran a tool. So the footer, the status strip and `talkcode tasks` showed no context
  for agy almost always. agy's hooks carry no tokens either, but the transcript they point to does:
  one line per model call with its input and cache reads, written as the call ends. The daemon now
  reads the last of those, on the agent's own machine, when such a turn ends and every ten seconds
  or so while it runs; if the file cannot be read, a turn that ran tools shows no context as before.

## [2.46.1] - 2026-11-06

### Fixed

- **Adopt and Dismiss on a suggested preference are an ordinary height on a phone.** They were
  44px, two under every suggestion, which read as a column of slabs between the lines they answer;
  they are 32px now, the height the skills page's buttons went to.

## [2.46.0] - 2026-11-06

### Fixed

- **The skills page's switches answer the tap.** With `skills.repo` set, every write pulls from and
  pushes to that repository before it answers, which takes seconds; the switches waited for it, so
  a tap seemed to do nothing, a tap on another row meanwhile was dropped, and the row then vanished
  into the other tab. A switch now moves the moment it is tapped and the write follows behind, one
  queue per skill so the store gets its taps in order and no other skill waits; a refusal puts the
  switch back and says why. The row stays in its tab until the page is next opened.

### Changed

- **`/super` asks for the tests that cover a change, not the whole suite.** Every part and every
  review ran the full suite again, and on a busy machine that was most of the wait: two small
  changes with one review round each ran it twelve times in an hour and a half. The `super` skill
  now asks parts and reviews for the tests that cover what changed, leaves the whole suite to one
  run before merging, and sends a fix after a review back to the same reviewer for the fix alone —
  or skips that second look when the fix is small and comes with a test that fails without it.

## [2.45.0] - 2026-11-06

### Added

- **A suggested preference can be adopted into a topic, not only dismissed.** The web UI's
  **Suggested preferences** list now puts **Adopt** beside **Dismiss**. Adopt opens a new topic
  whose composer holds a short draft asking an agent to add the suggestion to the person's
  instructions — which file, fitting the existing wording, and showing the diff before changing
  anything — with the suggestion quoted below it. Nothing is sent: the draft can be edited,
  `/agent` can change who gets it first, and throwing it away costs nothing. The suggestion leaves
  the list only when a message that still carries it is accepted in that topic, through the same
  dismissal the button sends; the link is by topic and in memory, so a reload forgets it and the
  suggestion stays pending, which is the way a lost link has to fail. A topic that cannot be
  opened — every one starred or in use — says why and keeps the suggestion. Both answers sit under
  the suggestion so neither squeezes it at the panel's width, and are 44px tall on a phone.
- **A scheduled task can be changed in place instead of deleted and rebuilt.** `talkcode schedule
  edit <id>` takes the fields `add` does — `--agent`, `--cwd`, `--model`, `--cron` / `--at` /
  `--tz`, `--name`, `--prompt`, and `--bash` / `--timeout` for a bash task — and keeps what made
  the task worth keeping: its id, its run count, its last result and its state. The merged task
  goes through the same `buildTask` as `add`, so every refusal is the one `add` gives, word for
  word, and nothing is written until it passes. The next run is computed from the edit under the
  new time rule, so moving a daily 8 o'clock to 9 at ten in the morning waits for tomorrow rather
  than making a catch-up run that never existed. What a task *is* still cannot change: the type
  (prompt ↔ bash), the session and the output target are refused, naming `rm` + `add`. A daily
  task whose agent or directory changed leaves the topic it opened today as it is and opens a new
  one for the rest of the day, because a topic keeps its agent and its directory. A `--cwd` is
  refused when the task runs on another machine: the path means the machine the edit was typed on.
  Nothing is written until every check passes, and a task is re-read after the one wait (the model
  list), so a run that finished meanwhile is not undone and a deleted task is not brought back.
  [→](docs/scheduled-tasks.md)

## [2.44.0] - 2026-11-06

### Changed

- **The skills page shows Library and Resident as two tabs, each with its count.** One list
  grouped three ways put a long library between the reader and the few resident skills; now each
  tier is a tab of its own, and an off skill sits at the end of its tier's tab, where it comes back
  to when turned on. The searches that found nothing are at the end of the Library tab, since they
  are what the library was asked for.

## [2.43.1] - 2026-11-06

### Fixed

- **The skills page's buttons are an ordinary height on a phone.** Every button on it — the two
  switches on each row of the list, and Pin, Save and the file buttons on a skill's page — was
  44px tall there, which with two controls on every row read as a page of slabs. They are 32px
  now; the window's own bar keeps its 44px close and New.

## [2.43.0] - 2026-11-06

### Changed

- **Skills are switched on and off, and between resident and library, from the list.** The web UI's
  skills page now groups skills under **Resident**, **Library** and **Off**, and every row carries
  a **Resident** / **Library** switch and an **On** / **Off** switch. Both used to be inside a
  skill's own page, and turning one off was a **Delete** that took two taps — when what it did was
  an archive, kept whole and brought back by the same page. Off is still exactly that archive, and
  still tells the conversation that created the skill; it now takes one tap because one tap undoes
  it. An off skill's tier is greyed rather than hidden, since it comes back where it was, and the
  store's refusal (a description too long for a resident skill) stays in sight of the row that was
  tapped however far down the list it is.

## [2.42.0] - 2026-11-06

### Added

- **A skill library agents search, instead of every skill in every agent's context.** A skill is
  now resident (`talkcode-resident: "true"` in its frontmatter's `metadata`) or in the library.
  Resident skills are linked as before; library skills are delivered to every host but linked
  nowhere, and an agent finds them with a new `skills` native tool — `search` for what it needs, in
  a few words, `show` to read one. Every skill linked meant every description in every request of
  every agent, which stops scaling at a few dozen; one tool definition does not grow. The search is
  BM25 over name, description, category and body, with Chinese matched by two-character words, and
  only over the skills that reach the asking agent (`talkcode-hosts`, `talkcode-harnesses`). The
  tool's description ends with what the library holds per category, so an agent knows a search is
  worth making; `show` of a version the conversation already read answers "unchanged" until `/new`
  or `--again`. Only a person makes a skill resident — the web UI's new **Make resident** / **Move to
  library**, or a commit — and an agent's or the review's patch that changes that line is refused,
  so nothing an agent writes reaches every other agent's context by itself. A resident description
  is held to 120 characters.
- **Searches that found nothing are kept and shown.** The web UI's skills page lists them, with the
  searches whose hits nobody opened, and the automatic review is handed the ones from the
  conversation it reviews — the clearest sign of a skill worth writing is an agent that looked for
  it.

### Changed

- **A sub-agent card now says who it went to, on the first line and in bold.** Both messages the
  daemon posts when parts start — the answer to Start, which the default tier sends every time, and
  the record card with confirmation off — now share one layout: the first line names every started
  agent (each once, however many parts it got) and every row of a batch opens with its own name in
  bold, `--model` beside it. The old rows led with the topic, leaving `cbc@uniagent` in the middle of
  a line of ids. A lone part is already named by the first line, so its row leaves the name out; the
  machine is not repeated when the agent's own name ends in `@<host>`; and "started by" is dropped
  when the asker is among the names. The topic link, machine and directory all stay. The
  confirmation card keeps its own shape — numbered items that quote the task and link nothing,
  because no topic exists yet — and only moves the model next to the name. [→](docs/sub-agents.md)
- **What you say to a sub-agent in its own topic now reaches the agent that started it.** A turn
  you started in a sub-agent's topic used to be yours alone, so the agent that opened the topic kept
  working from what it last heard — it would summarise, review or redo the part from a reply you had
  already corrected there. Now the end of such a turn, or of one you wrote into while it ran, comes
  back as a `[sub-agent updates]` entry like the work the agent handed over, gathered and counted the
  same way: your words first, marked as written to the sub-agent directly, then its reply. Your words
  are cut at 2,000 characters with a note saying how long they were and where to read the rest;
  attachments are named, and a voice message is its confirmed transcript. Each round you have there
  is one update when it ends — rounds a few seconds apart share one. A turn you `/stop` sends nothing,
  and only the topic's own parent is told. [→](docs/sub-agents.md#talking-to-a-sub-agent)

- **The managed skills are a git repository now, and can share one with the people who edit skills
  by hand.** Set `skills.repo` to a repository (an ssh URL is reached with the gateway's own key and
  known_hosts, pinned like a remote host) and the gateway fetches it every five minutes and before
  every write, and pushes every change it makes — an agent's `talkcode skills`, the web UI's page,
  the automatic review — while the turn that made it is still waiting. Until now the gateway's
  skills and a hand-kept skill repository were two libraries delivered two ways: the review could
  only see and improve the gateway's own four, and a skill in the hand-kept one reached only the
  machines that had cloned it. Now one repository feeds every agent on every host, a person's
  commit refuses a stale `patch` the same way another agent's would, and `history` / `revert` read
  git, so a hand-made commit is listed beside the gateway's and can be undone the same way. When
  both sides changed one file, the repository wins and the gateway's commits are kept on a
  `talkcode-unpushed-*` branch; nothing is force-pushed. A pulled skill that breaks the store's
  rules is not delivered and `list` says why. Without `skills.repo` the repository is local. The
  first start moves the old store in as one commit and keeps it as `skills.pre-git`. The gateway
  needs `git`; the container image now has it, and `talkcode doctor` checks it and the repository.
- **A skill a person wrote never expires.** The 14/30-day check now applies only to skills an agent
  or the review created; a hand-written one (committed to the repository, or made on the web UI's
  page) is read from terminals the gateway cannot see, so "unused" would be a guess about it.
- **`SKILL.md` may be up to 64 KB** (was 20 KB): hand-kept skills in daily use are already 26 and
  44 KB.

### Removed

- **agy's old stream-json runtime is gone.** 2.40.0 moved `harness: agy` onto `agy acp` and kept the
  print-mode runtime as a fallback for an agent whose `env` set `TALKCODE_AGY_RUNTIME: stream-json`,
  until every host had run the new one. Both hosts have run it, so the fallback and its switch are
  deleted, along with what existed only for it: the factory that dispatched between two runtimes,
  doctor's check that agy's `statusLine` still named the daemon's shim, the schema rule that refused
  `permissions: ask` there, the per-step usage and `agy -p=/model` parsers, and the status-line shim
  with its fourth-pipe plumbing (agy 1.4.7 had already stopped running it in print mode). `agy acp`
  reports what it needs itself, and quota still comes from `agy -p=/usage`; the one-shot commands
  (`agy -p=/<command>`) and the automatic review's `agy -p` with every tool denied are untouched. A
  `TALKCODE_AGY_RUNTIME` left in an agent's `env` is now ignored, not refused — `env` reaches the
  agent as written and nothing reads that name, so the agent runs on `agy acp`; delete the line. The
  daemon also stops installing the `statusLine` shim into agy's `settings.json`, and leaves an
  existing one in place: the script it points at stays on disk, so it keeps drawing.

### Fixed

- **A topic opened a moment ago is named, not shown as `web#main#5e94945d`.** Every name lookup went
  to `channels`, which lists the newest 200 topics; a topic with no turn yet has no last-turn
  timestamp, sorts last, and on a busy deployment is cut from that list — so the record card, the
  answer to Start, `tasks`, `task-status`, both stop notices and the `↳ From` header all fell back to
  the conversation id. The lookup now reads the store's recorded title first — `openTask` writes it
  when a `--title` is given, the namer after the first turn — and only then `channels`. `openTask`
  also answers the lane title it actually gave the topic, so a `--title` with a newline or leading
  `[a]` groups cannot put one name on the card and another on the topic.

## [2.41.0] - 2026-11-06

### Fixed

- **The automatic review reads the conversation, not its tool calls.** Over the first 42 reviews,
  76% of what the reviewer was given was tool calls and 0.6% was what the person said: the 40k
  budget filled newest-first with calls, so 262 of the 577 messages the person sent in those spans
  reached it, and five reviews saw none of them. The window is now what the person and the agent
  said — every message of the person first, then the agent's replies newest-first to the budget —
  and replayed on the same batches every message arrives, at a median of 13k characters instead of
  41k. Two things the calls did say are kept as facts: the skills the conversation used, and the
  skill files its own agent wrote, so a review no longer creates a skill the person had just had
  written somewhere else (it created a second `vlt` that way). The prompt also carries
  `instructions/common.md`, so a preference the person already set is not suggested again.
- **One tool call is one row in the conversation library, with its whole arguments.** A harness
  that streams a call's arguments re-sends the call as they arrive, and each one became a row: one
  CodeBuddy Write was twelve identical lines, and 14k of 55k tool rows in two days were copies,
  each holding a 200-character preview. A row now carries the call's id and is rewritten in place,
  ending with the arguments the call ran with — a heredoc, an edit, a written file's content (up to
  100k characters). The output is still not kept.

- **A restart no longer imports a web UI topic the library already recorded.** The one-time import
  of the web UI's transcripts took any transcript it had not taken yet, and a topic opened after the
  library existed was one of those at the next restart: its whole conversation came back as a
  second copy. On the live gateway 94 conversations held one (10,087 rows), which doubled search
  hits and the messages a review counted. The import now takes nothing of a conversation the
  library already has. Copies already written stay where they are.

### Changed

- **`sessions search` leaves tool calls out unless `--tools` asks, and `sessions read` folds
  them.** Tool calls are 94% of the library's rows, so a search for a word the person used came
  back as the commands that contained it, and a read of a working conversation was a page of
  commands with the conversation somewhere in it — the 500-row bound usually spent before it got
  going. A read that does not choose rows by `--role` or `--grep` (including `task-read`) now turns
  each run of calls into one line, `[37 tool calls: Bash ×20, Edit ×12, Write ×5]`, and says so;
  `--role tool` lists them with their arguments, and an `--around` window is unchanged.

### Added

- **The web UI's Reviews tab leads with the preference suggestions still pending.** A suggestion
  lived only inside the review that made it, so the same rule from three reviews was three rows to
  open, and nothing said which had been dealt with. **Suggested preferences** merges them — one
  entry per wording, how many reviews made it, which conversations — and each has **Dismiss**,
  which takes it off for good. None of them is in force: one takes effect when you have it added to
  your instructions. Dismissing writes `reviews.json` and nothing else; nothing on the tab touches a
  skill or a review.

## [2.40.0] - 2026-11-06

### Changed

- **Antigravity (`agy`) now runs as `agy acp`, on the same runtime as every other harness.** agy 1.5
  ships an ACP server, so the stream-json protocol code written for it before is no longer what
  serves it, and agy gets what the ACP path already does: permission requests (`permissions: ask`
  now works for agy), `/stop` through `session/cancel` instead of killing the process, `/effort` on
  its Gemini models, pictures as images, and the `send_file` / `schedule` native tools. Measured on
  1.5.1 here and on a remote host before the switch: models named the `agy models` way
  (`gemini-3.8-flash-high`) are split into the model and its thinking level; the configured model is
  set again after every reload, which agy otherwise answers on its default; agy's own `⚠` warnings
  become notices instead of reply text, and a turn that ends on one — a spent quota, retries run out
  — now fails instead of passing as an answer; quota still comes from `agy -p=/usage`. One thing is
  coarser: agy reports usage once per turn, summed over its model calls, so the footer shows context
  only after a turn that ran no tool. The stream-json runtime stays as a fallback for an agent whose
  `env` sets `TALKCODE_AGY_RUNTIME: stream-json`, until every host has run the new one;
  conversations carry over in both directions.
- **The web UI's composer splits into two rows by its own width, not the window's.** 2.39.0 gave
  the text area a full-width row below 640px of window, so one pixel above that the file, voice and
  Send buttons — Stop joins them only mid-turn — still shared its row: at 641px the sidebar is still
  a 240px column, the composer 369px, the three buttons and the gaps around them 156px, and the
  input was left 213px. The split is now a container query on the composer: at 480px of composer or
  less, which with the sidebar at its default width means a window of 641–752px, and also a wider
  window whose sidebar has been dragged wide. Below 640px the phone layout is unchanged, and a
  composer with more than 480px still holds one row. [→](docs/web-ui.md)

### Fixed

- **An automatic review no longer loses the batch when the model has no capacity.** 6 of 26 reviews
  on 11-05/06 failed as `agy on buildbox timed out after 5 min`, and every one was Google queueing
  `gemini-3.8-flash-high`: the request hangs for 2–4.5 minutes, answers `UNAVAILABLE (503): No
  capacity available for model gemini-3.8-flash-high`, and agy retries it itself after 4 s — the
  five-minute cap killed agy before those retries could finish. A review now gets 30 minutes
  (successful ones took 37–251 s), and a failure that says the provider has no capacity — `No
  capacity available`, or `UNAVAILABLE` with a `503` — is not counted as an attempt: it waits an
  hour instead of six and the batch stays. So is a run that reaches the 30-minute limit: agy
  retries a 503 on its own and has no give-up limit (1.5.1 was still retrying after attempt 5), so
  a kill can leave no output at all. Failures that happen at once — no such host, a spawn error,
  ssh refused — stay ordinary and counted. After twelve capacity failures in a row — about 18
  hours, each an hour's wait plus up to 30 minutes — they count like any other, so the
  three-attempt limit still catches a permanent fault. Other failures keep the six-hour back-off
  and the three-attempt limit. A conversation waiting on capacity goes behind fresh work, and a
  sweep stops starting reviews after 40 minutes — the one already running may take up to 30 more.
  [→](docs/skills.md#auto-review)
- **Side tasks keeps its amber alert dot whole at the panel's narrowest width.** At 220px the
  outer Scheduled tab is 100px wide, and "Scheduled 2 · 1" with the alert dot beside it needed a
  little more: 1.5px of the dot was cut off by the tab's own clipping. The task and session counts
  now meet without spaces around the separator ("2·1"), which leaves the dot 2.3px inside the tab.
  [→](docs/web-ui.md#side-tasks)
- **A turn an ACP agent ends with `stopReason: "refusal"` is a failed turn when the agent names a
  cause, or when an unnamed refusal showed nothing.** CodeBuddy reports an upstream rejection that
  way — its own log said `category=quota`, while the gateway logged `turn complete`, the sub-agent
  card said finished with no reply, and the chat showed nothing. The gateway now fails such a turn
  and carries the cause the harness attached (`_meta["codebuddy.ai/errorMessage"]`), so a quota
  rejection is classified `limit` and `hooks.turnFailed.continue` can continue it. This applies even
  when the turn had already opened a tool or streamed text: the provider rejected it, so what came
  before is a partial reply. A refusal that names no cause — a model declining to answer, which
  CodeBuddy reports the same way — fails only when the turn showed nothing, and is `request`, which
  the default continue list leaves alone because asking again does not change it. Claude sends its
  refusal explanation as an ordinary message first, so that shape stays a normal end.

## [2.39.0] - 2026-11-06

### Added

- **A sub-task can name its model, and goes to the asking agent unless told otherwise.** A
  sub-agent always ran on its agent's configured model, so a part that called for a cheaper or a
  stronger one could only be switched by hand in its topic, after its first turn had already run.
  `task-new --model <id>` now takes an id from that agent's `/model` list, checked the way
  `schedule add --model` checks it: one the agent does not offer is refused when proposed, with the
  list. The confirmation card and the card listing what started both name it, since the model
  decides what the part costs. It is applied before the first turn; a part that cannot switch to it
  does not start, says why in its topic and on the card, and never runs on another model instead.
  The topic keeps it afterwards, as if chosen there with `/model`. `--agent` is now optional: without
  it the part goes to the agent answering the conversation, which is what the `super` skill now
  does unless the person named another. [→](docs/sub-agents.md)
- **Sub-agent confirmation can ask each agent only once per conversation.** `delegation.confirm` —
  and `/setting delegation` — gained a middle tier, `first`. The first sub-task an agent is handed
  in a conversation still waits for Start on the card; once that card has been confirmed, later
  sub-tasks for that agent there start at once and post the record card, and a batch that mixes
  confirmed and new agents starts the former while putting only the latter on the card. The memory
  lives in the daemon's process, per conversation: a restart, another conversation, or a change of
  tier asks again, and a sub-agent's own topic still asks every time whatever the tier. `on` and
  `off` keep their meaning, including in existing config files. [→](docs/sub-agents.md)
- **The web UI draws sub-agent traffic as its own kind of bubble.** A card that hands work to a
  sub-agent — the confirmation card, the record of what started — and the task text a sub-agent's
  topic receives are marked **Sub-agent task** with a rail of their own; the `[sub-agent updates]`
  card is marked **Sub-agent report** and keeps its folded lines. The mark travels on the message
  itself (`SendOptions.kind`), so it survives a reload and a transcript restored after a restart,
  and every other platform shows the same text unchanged. [→](docs/web-ui.md)

### Changed

- **The web UI splits the composer into two rows on mobile screens.** Under narrow viewports (640px
  and below), the file upload, voice, Stop, and Send buttons shared the same flex row as the text
  box and squeezed it into a narrow sliver. The composer now wraps onto two rows below 640px: the
  textarea takes the full width across the first row, and the action buttons sit on the second row,
  with file attachment and voice recording on the left, and Stop and Send on the right. Desktop
  layouts and button states remain unchanged. [→](docs/web-ui.md)
- **Web UI Side tasks merges Scheduled tasks and Sessions into a single tab.** The side panel footer
  previously had three tabs (Sessions, Tasks, Reviews), which crowded the bottom row in narrow viewports
  and treated runs as top-level peers of definitions. The footer now holds two main tabs — **Scheduled**
  and **Reviews** — with Scheduled subdivided into **Tasks** (default) and **Sessions** under the header.
  The outer Scheduled tab shows both task and session counts (e.g. "2 · 1", or task count alone when
  there are no sessions) and the waiting-on-answer amber alert, keeping background work visible even while
  on the Reviews tab. [→](docs/web-ui.md#side-tasks)
- **Clear all topics in the web UI moved from the Manage menu to an icon beside Topics.** Placed
  beside Close idle in the Manage menu at the foot of the sidebar, the two actions were too easy
  to misclick. Clear is now an icon button in the sidebar header directly following the "Topics"
  title, using the broom icon, with its title and aria-label reflecting whether unstarred or all
  topics will be cleared. The confirmation step remains in place, and Manage holds Close idle
  alone (showing a disabled "No idle agents" when none are idle). [→](docs/web-ui.md)

### Fixed

- **Telegram no longer stays offline for good when it cannot connect at startup.** One 502 from
  Telegram's `getMe` as the daemon started was enough: adapter-telegram never waits on its own
  startup, so the failure surfaced only as an `[unhandledRejection]` line, the poll loop — which
  holds the adapter's only retry — never began, and the bot sat in "connecting" until the next
  restart while the daemon reported the instance `started`. Startup now retries a 5xx, a 429, a
  network error or a timeout after 5 s, doubling to once a minute, until it connects, with one line
  per attempt naming the instance, the error and the wait — the same holds for the requests between
  `getMe` and the first poll, which failed the same way. A 401 or 404, a wrong token, is logged as an
  error once and not retried. The bot token, which plugin-http puts in the URL of a failed request,
  is cut from these lines. [→](docs/platforms.md#when-a-platform-does-not-connect)
- **An instance that has not connected a minute after start says so.** Every platform instance with
  no bot online 60 s after start now logs a warning naming each bot's state, and logs again when it
  connects. The connection-state lines that were meant to make a dropped bot visible — online,
  offline, reconnecting — had never been printed: they read the status off the event's session
  instead of its login, found nothing, and fell through to a debug line. They print now.
  [→](docs/platforms.md#when-a-platform-does-not-connect)

## [2.38.1] - 2026-11-06

### Fixed

- **The web UI's model switch is there as soon as a new topic has an agent.** It waited for the
  first reply: the line above the composer hides the switch while the new-topic agent list is up,
  and it tested that against the sync's snapshot of the empty room, which nothing after a tap on an
  agent replaced. So the model the first message went to could not be chosen at all. The switch
  now appears the moment an agent is picked; opening it starts that agent to ask for its list, as
  it already did for a topic with no session yet. [→](docs/web-ui.md)
- **The model and effort chosen for a conversation are remembered.** Both lived only in memory,
  so a daemon restart dropped them, and `/new` and `/cd` — which replace the session object holding
  them — quietly put the conversation back on the configured model while the status line still
  named the chosen one. The new web UI flow made that the common case: pick an agent, pick a model,
  pick a directory, and the first message ran on the default. Both are now written to
  `conversations.json` when a person picks them (typed, from a menu or the web UI's switch; never a
  scheduled task's `--model`), applied to every new session, and put back after a session is
  reloaded — a harness that reloads at its default model would otherwise have dropped the choice on
  the first idle reclaim. `/new`, `/cd` and restarts keep them; choosing another agent for the
  conversation forgets them, since its lists are different ones. [→](docs/chat-commands.md#model)

## [2.38.0] - 2026-11-05

### Added

- **Auto review can be turned on and tuned from chat and the web UI.** `review.agent` and
  `review.model` were config.yaml-only, so the feature could only be switched on from a shell on
  the machine that runs the daemon. `/setting review.agent <agy agent>` (or `off`) and `/setting
  review.model` now write the same fields through the same validated patch path as every other
  setting, and the web UI's settings page has a Reviews section for them. Only `agy` agents are
  offered or accepted, because a review is one `agy -p` with every tool denied; any other id is
  refused with the reason rather than saved to fail at the next sweep. The model follows the
  reviewer's own until one is set, and is chosen from that agent's list when it can be asked for —
  a name typed while no list is available is saved as typed, and the ack says so. The reviewer is
  checked against the agents the files actually declare — config.yaml plus each host's pod.yaml —
  before the write, so a row left over from a failed `/reload` is refused instead of producing a
  config the next start rejects. Both fields are read from the live config at the start of every
  sweep, so a change lands within a minute without a restart. [→](docs/settings.md)

### Changed

- **Automatic review no longer has a daily cap.** Ten reviews per UTC day was meant to bound a bug
  that kept finding candidates, but it spent the whole budget on the backlog the first time the
  feature was switched on: with sixteen eligible conversations, the first sweep took ten of them
  and the rest were never looked at that day. The cap is gone; one review still runs at a time,
  and a failure still backs off six hours. The same batch of messages gets at most three attempts —
  the third failure is recorded in the Reviews tab and the watermark moves past the batch, so an
  exhausted reviewer cannot retry it forever. What replaces the cap's other job — not replaying
  months of history on the first start — is a freshness rule: a conversation this feature has
  never seen is reviewed only if its newest message is under 24 hours old. With no counter, each
  conversation's watermark is the only guard left, so a mark that cannot be written to
  `reviews.json` is now kept in memory; a full disk used to leave the watermark unchanged and
  review the same conversation on every sweep. The web UI's Reviews tab no longer shows `x/10
  today` or a "quota used up" line, and the pointless `10 reviews already ran today` log line is
  gone.

## [2.37.0] - 2026-11-05

### Added

- **The web UI's side panel has a Reviews tab.** Automatic review used to be visible only when it
  changed a skill: the one line posted in the reviewed conversation, and nothing for the reviews
  that found nothing, only noticed a preference, or failed. Every review is now listed with the
  conversation it read, when, and what it produced — a skill created or updated, only preferences,
  a change the skill store refused, nothing found, or a failed run. Opening one shows each change
  with the reviewer's reason, whether it actually took effect (and the store's own sentence when it
  did not), the preference suggestions, the `talkcode skills revert` / `archive` command that undoes
  a change, and a link back to the reviewed topic while that topic still exists. The tab also shows
  today's quota (`3/10 today`) and, once it is used up, the local time reviews resume (the counter
  resets at UTC midnight). A review now records its result in `history.db` — a failed run included
  — so the reason a quiet conversation was never reviewed is answerable without the log. The ten
  reviews recorded before this only kept their raw answer; those are shown as *inferred*, and the
  detail says that whether the proposed changes landed was never written down. The tab is
  read-only: reviews are still written by the sweep through the skill store's own validation and
  history, and undo is the command the row names. [→](docs/skills.md#auto-review)

### Changed

- **Raised web UI limits to 200 concurrent topics and 1000 messages per topic.** The previous ceiling
  of 64 topics was reached in active environments, evicting older conversations while users easily
  navigate larger lists via pinned, starred, and "needs you" ordering. The message ring per topic is
  doubled from 500 to 1000 messages (estimated ~460 MB if all 200 topics were completely full at ~2.3 KB
  per message, with actual production usage well below that). [→](docs/web-ui.md)

- **The scheduled-task panel is now Side tasks.** It holds more than scheduled work — Sessions,
  Tasks and now Reviews — so its title, the clock's tooltip and its accessible name say what the
  column is rather than what one tab of it does. The icon stays the clock, because scheduled work
  is still most of what is in it. [→](docs/web-ui.md)

### Fixed

- **Operator control menus in the web UI no longer mark the topic as waiting on an answer.**
  Opening `/setting` (or scheduled task menus, `/model`, `/effort`, `/cd`, `/agent`, and command
  pickers) leaves messages with live buttons in the conversation. `awaitingQuestion` treated any
  button message other than the workdir menu as an unanswered question, pinning the topic to the
  top in green with an amber dot and pushing "Waiting on your answer" even after the settings dialog
  was closed. All recognized operator control menus are now exempted from question classification
  while remaining in `awaiting` so `inUse` and `closeIdle` retain their eviction and reclaim
  protections. Real questions (`ask`, permission requests, elicitation, sub-agent cards) and
  unrecognized buttons continue to be treated as questions. [→](docs/web-ui.md)

- **The web UI sidebar footer aligns Menu and Manage to opposite ends, with an inline SVG cleanup icon.**
  In 2.35.0, the sidebar footer moved `Close idle` into a new `Manage` menu but left `#manage-toggle`
  clustered to the left beside `#opts-toggle` because `#close-idle`'s `margin-left: auto` was not
  connected to the new button. `#manage-toggle` now connects `margin-left: auto`, cleanly aligning
  Menu to the left and Manage to the right. The button icon replaces `⋯` with an inline SVG broom icon
  rendered in `currentColor`, staying strictly monochrome across all operating systems and fonts while
  clearly representing housekeeping and cleanup. [→](docs/web-ui.md)

## [2.36.0] - 2026-11-05

### Added

- **Compound cron expressions in scheduled tasks.** `--cron` accepts multiple 5-field expressions separated by semicolons (e.g. `"20 9 * * 1-5; 35 9 * * 1-5; 0,30 10 * * 1-5"`), and schedules the earliest next run among them.

## [2.35.0] - 2026-11-05

### Added

- **Switch a topic's model from the web UI's status line.** The model named above the composer is a
  button: it lists what the topic's agent offers — the one in use ticked, the agent's default
  marked, a filter for a long list (opencode offers ~90) — and a tap switches the model for this
  topic, exactly as `/model <id>` does: a runtime choice, config.yaml untouched, and a typed `/model`
  afterwards says the same. A cold agent is started to ask, and the list says so meanwhile; a harness
  with no model choice says that instead. A 44px target on a phone. [→](docs/web-ui.md)

- **The default model of an agent a host's pod declares can be set from the gateway.** Since pods
  declare their own agents (`~/.talkcode/pod.yaml`, 2026-11-03), `/setting model.<id>@<host>` and its
  row on the web UI's settings page were refused — the agent is not in config.yaml — so the page
  listed rows that could not be saved. The value now goes to a new `podModels` map in config.yaml,
  which outranks the `model:` the pod gives and is outranked by a conversation's `/model`; clearing
  it goes back to the pod's. The settings page says whose value an agent has (*pod.yaml* or *set
  here*). It is a map of model names and nothing else: everything else about a pod's agent stays the
  pod's, and pod.yaml cannot set it. `/reload` applies a hand edit like any other model change.
  [→](docs/remote-hosts.md)

### Changed

- **The web UI's two side panels are one component.** The topic list and the scheduled-task panel
  had drifted into two sets of rules: the left slid with a margin transition and the right switched
  `display`, the left became a drawer at 640px and the right at 1023px, the drawers were 82vw/300px
  and 88vw/380px, each had its own backdrop at its own depth, and their headers ended in a
  different glyph. They now share one `makePanel`, one set of `.panel` rules and one backdrop:
  same header and footer rows, same ×, same 0.18s slide on both, `inert` while shut, Escape and the
  backdrop on both, and the same `min(88vw, 380px)` drawer. The breakpoints stay apart — a 240px
  list plus a 240–320px panel leave too little chat on a laptop, while the list itself is usable
  down to 640px — and so do the default widths.
- **The sidebar footer is Menu and Manage.** Three buttons in a 240px row overflowed, and "Close
  idle (N)" was the one that got cut. Settings became **Menu** and keeps All settings,
  Notifications, Low attention and Skills; the new **Manage** holds Close idle and Clear all
  topics, and shows the idle count on its own face so the number is still visible at a glance. The
  two menus open the same way, one at a time, and close on an outside click or Escape.

- **The web UI's settings page is a settings page.** It was the chat menu redrawn: ten rows all
  titled "Default model" in a two-column zig-zag, sub-agent confirmation filed among them, the topic
  named in the bar as though these were its settings, and every value the same blue text with a ›.
  Now it is one column of sections — Agents, Default model, Sub-agents, Conversations, Replies,
  Voice — and each setting is changed in place with the control that fits it: a switch for on/off, a
  segmented control or a dropdown for a short list (one tap, where the menu needed two and a Back),
  and a row per agent for the default models, named by the agent, showing its whole model id or
  *harness default* in grey, with the agent answering the current topic marked. The bar says these
  are saved to config.yaml for every topic; "next session" is said once for the model rows rather
  than on each, and *after restart* only where it applies. What each change did — saved, already set,
  refused and why — is a banner, and a request that never reached the gateway puts the control back
  and says so. Every row is listed, not the chat menu's first 20. Chat platforms' `/setting` menus
  are unchanged. [→](docs/settings.md)

### Fixed

- **`talkcode` works in an agent's login shell on a remote host.** codex runs the shell commands it
  is asked to run with `bash -lc`, and a login shell rebuilds PATH from `/etc/profile` — so on a
  host whose image installs talkcode (uniagent's does) `talkcode` became that full Node CLI, which
  looked for a config file on the host that does not exist and answered `config not found at
  ~/.config/talkcode/config.yaml; run talkcode setup first`. Every reverse command that agent ran
  in a shell was dead, while the same command worked through the tools server. The host's helper now
  tells each agent where its `talkcode` shim is (`TALKCODE_REMOTE_CLI`), and the full CLI, finding
  itself in an agent's shell on a host, hands its argv to that shim instead of reading a config. It
  hands over only what needs the gateway — the reverse commands and `mcp`; `help` and `--version`
  are answered on the host, and `start`, `setup` and `doctor` are refused there, before anything
  leaves the machine. Nothing changes where there is no host: without `TALKCODE_REMOTE_SOCK` the
  CLI is the CLI it was. [→](docs/remote-hosts.md)

- **`/model` on a custom harness that offers a model list opens the menu.** Every command to a
  `custom` agent was passed through, so on CodeBuddy `/model` became a prompt it answered with
  nothing, and the chat said "Ran /model, but there was no output to display". CodeBuddy declares a
  `model` option in its ACP session (22 models in 2.179.3), which is all the gateway's menu needs, so
  a custom agent that declares one now gets the menu, switching with `session/set_config_option`; the
  status-line switch and the settings page list its models too. One that declares none has `/model`
  passed through exactly as before. A first `/model` before the agent has started starts it to find
  out — the start forwarding it would have caused — and the answer is remembered.
  [→](docs/chat-commands.md)

- **The settings page lists any agent's models, not only the one answering here.** A model list
  comes with a running session, so only the agent answering the topic `/setting` was opened in, and
  only after it had replied, had one; every other model row was a page saying "type a name". The
  gateway now asks: from a session of that agent running anywhere, from what it learned earlier, or
  by starting one just to read the list and stopping it again (once per agent, while the page says
  *Asking … for its models*). A harness that offers no model choice, and an agent that does not
  start, are each named, and on the web UI a name can be typed into the screen itself, which also
  filters a long list as it is typed into. [→](docs/settings.md)

## [2.34.0] - 2026-11-05

### Added

- **Turns in the conversation library.** `history.db` now keeps one row per turn: the agent that
  answered it, the conversation's generation (bumped by `/new` and `/cd`, so the two sides of a
  reset are distinguishable), what started it (`person`, `schedule`, `continue`, `delegate`,
  `update`, `background`), its span, and how it ended (`done`, `stopped`, `failed`, or `restart`
  for a turn the gateway never finished). Every prompt, tool line and reply written in a turn
  carries it — imported transcripts and rows from before turns do not — so "which reply was
  that, and did it finish" is a fact recorded when it happened rather than reconstructed
  afterwards. `talkcode sessions read` gains `--role`, `--turn` (last | done | n), `--turns`
  (at most 100; the note says when it actually cut), `--since` (in write order; its note names
  the id to continue from; not combinable with `--turn`/`--turns`/`--tail`), `--grep` and
  `--tail`; a filtered read prints each row's turn, that turn's outcome and its agent. Without a
  filter the output is exactly what it was. An existing file is migrated in place: old rows keep
  a NULL turn and read as unknown rather than being guessed into a neighbour.
  [→](docs/conversation-history.md)
- **A scheduled task can keep one conversation per day.** `schedule add --session daily` opens a
  topic on the first run of each local day and sends the rest of that day's runs into it, so a
  briefing can build on itself without a new topic every hour or a context that grows for a week.
  The day is counted in the task's own time zone by each run's already-written rules: the day of
  its planned time, so a catch-up after midnight still joins the day it was meant for, and the
  topic is named with that date. The topic is remembered in `schedules.json`, so restarting the
  gateway mid-day does not open a second one; a topic deleted during the day is reopened on the
  next run — a platform that cannot report whether it still exists is caught when a post into it
  fails, which clears the record. It needs a cron and a platform that can open a topic with no
  message to reply to (the web UI, a Telegram forum group), refused at registration otherwise;
  Telegram's ordinary groups are knowable only at run time, so a run there fails and says why,
  and consecutive runs failing the same way report it once rather than on every run. A failed
  create fails the run and says so, because the alternative (a throwaway conversation) is one the
  person cannot reply into. `fixed` and `new` are unchanged.
- **A scheduled task can name its model.** `schedule add --model <id>` gives a new- or
  daily-session task its own model instead of whatever its agent's config happens to carry; the
  previous way was to duplicate a whole agent entry just to change `model`, and keep every other
  field in step by hand. The id is checked at registration against the agent's own `/model` list
  (the caller's session for its own agent, a throwaway one for another), and a name it does not
  offer is refused with the list, so the agent can fix it in the same turn. Each run applies it
  through the `/model` path before the first request, with the session started first: a harness
  that refuses it fails that run and says why, instead of the best-effort fallback an operator's
  configured model gets. In a daily topic a `/model` typed by a person during the day wins, and
  keeps winning across a restart: the task records that the topic was set by hand and stops
  applying its own model. A fixed-session task runs in a person's conversation, whose model is that
  conversation's own, so `--model` is refused for it. [→](docs/scheduled-tasks.md)

- **Sub-agent starts can be left unconfirmed.** By default `task-new` still only proposes: every
  sub-task waits on a card listing all of them until the person taps Start. `/setting delegation
  off` (or `delegation.confirm: false`) removes that tap — each sub-task starts as the agent
  proposes it, and a card listing every one and its topic is posted afterwards, without buttons,
  so the chat still shows what an agent started on its own. `task-new` answers with the topic it is
  running in, and a sub-task that could not start is returned as a failure instead of reported as
  running. Only a person can change the switch: `/setting` or the file, never a reverse command.
  It applies only where the person talks to the agent directly — in a sub-agent's own topic,
  `task-new` still waits for a tap, so agents cannot chain more agents without one.
  [→](docs/sub-agents.md)

- **`task-read` reads the conversation library, and a cut update card points at the whole text.**
  A sub-agent's topic is read from `history.db` now, with the same `--role`, `--turn`, `--turns`,
  `--since` and `--grep` as `sessions read` — one definition, `READ_FILTER_OPTIONS` — while its own
  `--tail` still means the last lines of each message. `--reply` gives the last turn that ended
  normally, its reply whole: the card that sends the parent there carried only 4,000 characters of
  it. A failed turn's error is kept whole in that turn's record (`turns.detail`, up to 200,000
  characters) instead of its first 500, and `--turn <n>` reads it, so an error longer than the card
  is no longer unreadable. The card names the turn it quoted — a background burst after it would
  otherwise be "the last turn" by the time the parent reads — and `--turn <n> --full` returns that
  turn whole, past the 20,000-character cut a `--full` log read keeps. The `super` skill hands
  review to a sub-agent — the agent that split the
  job reads the verdict, not the diff — and asks each sub-agent for a conclusion-first reply under
  2,000 characters. [→](docs/sub-agents.md)

### Changed

- **The scheduled-task panel is a drawer on a phone.** Below 640px it took the whole screen, which
  made it a mode rather than a glance: the clock opened a surface with no chat behind it and the
  only way out was the ×. It is now the same drawer the topic sidebar is, on the other edge —
  sliding in from the right over a dimmed chat, at most 88% of the screen wide, dismissed by the
  backdrop, the ×, Escape or the clock. Below 1024px it keeps the slide; the docked column is
  unchanged, and only a docked panel is restored on a reload.
- **`/setting` is a page of its own in the web UI.** It used to arrive as a message in the
  transcript drawn as a settings screen: the screen was right, the message was not — opening
  settings left a row in the conversation, and changing one thing later meant scrolling back to
  it. The page opens from **All settings** in the ⚙ menu at the foot of the topic list, or by
  typing `/setting`, and never enters the transcript; the command you type stays as your message.
  It names the topic it is bound to, because the agent and model rows are that conversation's,
  and switching topics puts it away. The rows, values, validation and writes are still the
  daemon's (`core/settings.ts` and the existing apply path) — the page only draws the screen the
  daemon already sends. Every other platform keeps its button grid.
- **A finished sub-agent no longer lights the sidebar green.** A topic a `/super` job opened took
  the same green "unread reply" dot as a conversation the person is expected to read when its turn
  ended — but its reply goes to the agent that opened it, which acts on it and reports, so the row
  was pointing at work nobody had to pick up. It now keeps the ordinary idle/online grey (dim blue
  while its agent is resident); its blue "working" and amber "question" dots are unchanged, and
  the topic that opened it still turns green when the agent's answer is waiting to be read.

## [2.33.0] - 2026-11-05

### Added

- **A skills page in the web UI.** The gateway's managed skills could only be read and edited by
  asking an agent to run `talkcode skills`, which is a fine way to write one and a poor way to see
  what exists. The sidebar footer now has a **✦ Skills** button: every skill with its status, pin
  and last use; **New** to create one; an editor for `SKILL.md` and for the files under
  `references/`, `templates/` and `scripts/`; the recorded history with **Restore this version**;
  and **Delete**, which is the store's `archive` — the skill moves into `.archive/` whole and
  **Restore** brings it back, because there is no hard delete and this page does not add one.
  Every write goes through `skills-store.ts`, the same functions the command uses, so the name and
  path rules, the version `patch` demands and the `.history/` snapshot are the same; an archive
  made here also tells the conversation that created the skill. [→](docs/skills.md)

### Changed

- **The sub-agent update card carries the whole answer.** The `[sub-agent updates]` card a parent
  agent receives quoted 600 characters of a finished sub-agent's reply, flattened to one line, and
  the first 120 characters of a question or a failure; a review, a conclusion-first one included,
  lost its verdict, and the parent had to open the topic and read it again — the exact cost the
  card exists to remove. The card now quotes the reply a turn ended on, the question a sub-agent is
  waiting on, or the error a turn failed with, in full and with its line breaks and lists, and no
  longer repeats a reply's first line beside it. One entry carries at most 4,000 characters and one
  card 8,000 across a burst (`CARD_ITEM_CHARS`, `CARD_TOTAL_CHARS` in `delegation.ts`), both hard
  limits. A cut adds one line the gateway writes — the text's full length, where it stopped, and
  where the rest is: a reply or question stays in the topic (`task-read <topic> --full`), while a
  failed turn's error only exists as the opening of its ❌ notice, and the cut says that instead of
  pointing at text nobody kept. Apart from the sub-agents' own words, the card adds only one-line
  notes: the cut notice, `no reply` when a turn left no text, and the folded line for sub-agents
  past the first 20. No summary or instruction about the work is added.

## [2.32.0] - 2026-11-04

### Added

- **Quiet conversations review themselves.** The managed skills learn from what actually happened:
  when a conversation has been idle for an hour and the person has said at least three things
  since the last review, the gateway has an `agy` agent read it and propose `create`, `patch` and
  `write-file` changes, plus any preference it noticed. The moment is idle reclaim's own — the
  review runs once the agent process is stopped — and the three edges come with it: `/kill` and
  `/new` are reviewed an hour later, a restart backfills what went quiet while it was down, and a
  conversation whose agent can never be reclaimed is reviewed with its process still up.
  Scheduled tasks, sub-agents and reviews themselves are never reviewed. The reviewer has no
  tools: one `agy -p` in an empty temporary directory with every permission class denied — print
  mode without `--dangerously-skip-permissions` still auto-approves file writes on agy 1.5.0, and
  `deny: ["*"]` denies nothing at all (both measured 2026-11-04), so the explicit deny list is what
  makes the reviewer unable to touch a file. Its prompt travels on stdin as one stream-json frame,
  not in argv: Linux caps one argument at 128 KB, and a long conversation plus the skills it used
  is more than that. Only the gateway writes, through `talkcode skills`'
  own rules: a patch must carry the version the reviewer was given, and a change the store refuses
  is dropped and logged. One review runs at a time, at most
  ten a day; a failure waits six hours. When something changed, one line appears in the reviewed
  conversation with the `revert` command; no change, no line. Reviews are filed in the conversation
  library as `review` sessions, which search and `list` leave out. Off unless `review.agent` names
  an agy agent. [→](docs/skills.md#auto-review)

## [2.31.0] - 2026-11-04

### Added

- **Past conversations, searchable from any agent.** Everything the gateway carries is now kept
  in `<config dir>/history.db`: the prompt a turn gave its agent (attachments by name only), the
  reply in full, and one line per tool call. `talkcode sessions search <words>`, `read <session>`
  and `list` let an agent find what was said in another topic, on another platform, with another
  agent — the knowledge that used to die with each conversation's context. Search is BM25 over
  keyword text; Chinese works because every run of Han characters is indexed as overlapping
  two-character words (`跨会话查询` → `跨会 会话 话查 查询`) on the way in and on the way out —
  SQLite's default tokenizer treats the run as one token, and `trigram` cannot match a
  two-character word (measured on 3.53.4). A single character falls back to a substring match.
  Scheduled-task output sorts after ordinary conversations, so a noisy task cannot bury the
  conversation someone is looking for. The web UI's kept transcripts are folded in once on the
  first start; the file is `0600`, and a failed write is logged rather than allowed to fail the
  turn it describes. [→](docs/conversation-history.md)
- **Skills the gateway keeps for every agent.** An agent could write a file where it happened to
  run, but a skill worth keeping is one the next agent on the next host also gets. `talkcode
  skills` now owns that: `create`, `patch`, `write-file`, `remove-file`, `archive`, `restore`,
  `pin`/`unpin`, `history` and `revert`, with the gateway's directory (`<config dir>/skills/`) as
  the one copy. Each spawn copies the active skills to `~/.talkcode/skills/<name>/` on the agent's
  machine and links them into its harness's skill directory — only ever repointing or removing a
  link that points back into that directory, so an operator's own skill of the same name is left
  alone. `patch` must carry the version `show` printed, which is what stops a half-read edit from
  silently undoing a newer one; every content change keeps the previous files in `.history/`, and
  `revert` puts them back. Use is counted from the events the gateway already receives — a `Skill` tool
  call, a message starting with `/<name>`, or a tool touching a file under the skill's directory —
  once per turn, and `talkcode skills` itself does not count. After 14 days unused a skill is
  marked expired; after 30 it is moved into `.archive/` and taken off every agent, with a line in
  the conversation that created it. Pinned skills are exempt, and nothing is deleted. Because any
  agent can write one and every agent reads it, this is the first feature that lets an agent
  change another agent's instructions; the security notes say so. [→](docs/skills.md)

## [2.30.0] - 2026-11-04

### Added

- **Your instructions, for every agent.** How the operator wants to be worked with had to be
  written into each harness's own file on each machine — `~/.claude/CLAUDE.md` here, a hand-copied
  `AGENTS.md` there — and the copies drifted. Now it is one directory on the gateway,
  `<config dir>/instructions/`: `common.md` for every agent, and `claude.md`, `codex.md`,
  `opencode.md`, `agy.md`, `codebuddy.md`, `atomcode.md` for what suits only one (a rule about one
  harness's prompt cache is not a rule for the others). At every agent start the gateway joins the
  two, writes the result read-only to `~/.talkcode/instructions/` on that machine, and links the
  harness's own user-level instruction file to it — each location probed by asking the harness for
  a word planted there. It reaches the agent the way the harness's own settings do, with nothing
  added to the conversation, and reaches an agent started from a terminal too. A real file or the
  operator's own link at that path is left alone and logged; with nothing to deliver, a link of ours
  is taken back, so deleting the directory turns it off. The remote side gains an atomic write, an
  ownership check on links, and a `removeLink` that only removes its own. [→](docs/instructions.md)

## [2.29.0] - 2026-11-04

### Changed

- **A file the agent sends opens in a window, and its name is the way in.** Clicking the name of a
  Markdown file, a log or any other file the server can render used to download it; the **Preview**
  button beside it was the way to read it. The name now opens the preview, and the button beside it
  is **Download**, which is what the name used to do. The preview itself is a window over the
  conversation — a dimmed page behind a capped box — instead of an opaque full-screen page, so the
  transcript stays visible around the document and a click on the dimmed page closes it.

## [2.28.1] - 2026-11-04

### Fixed

- **The agent tag in a topic row dims with its title instead of sitting at one fixed grey.** The
  tag's `#6b7683` was tuned against an idle row, so beside the `#dcdcdc`/`#fff` title of a running
  or selected topic it read as disabled — the row's own metadata looking switched off in the two
  states most worth reading. It now inherits the title's colour at 85%, one step below whatever
  state the row is in, in the sidebar and in the scheduled panel's Sessions list.

## [2.28.0] - 2026-11-04

### Changed

- **The scheduled panel stays where it was put.** It used to be a side glance: it closed itself on
  every topic switch unless a pin held it open, and the pin was a second switch to understand for
  one behaviour. It is now open until it is closed — switching topics, opening a run from Sessions
  and reloading all leave it in place (`aa_sched_open`) — and a first visit starts with it closed.
  The pin is gone; the close button, Escape and the clock are the three ways to put it away, and
  each is remembered.

- **Its tabs moved to the foot of the panel, Sessions first.** They choose between two views of one
  column rather than heading its content, so they sit where the topic sidebar keeps its own row —
  same padding and type size, so the two columns end on the same line. The heading no longer carries
  a clock glyph; the clock is already the button that opens the panel.

- **The Tasks list says one thing per line.** Each card used to give its name, state, cron line,
  next run, run mode, target and last result the same weight, with a mark on the last one. It now
  reads name (with a state word only when it is not active), schedule, next run and target, last
  run — red only when it failed — with the prompt, run mode and bookkeeping behind a tap. Delete is
  quiet until the pointer is on it.

## [2.27.2] - 2026-11-04

### Changed

- **The topic list is ordered by what each topic is doing, and a /super dispatcher counts as
  working while its sub-agents are.** A dispatcher hands its job to topics of its own and then sits
  idle between turns, so its row — now the only one on screen, since sub-agent topics are folded
  away by default — was the one row that looked dead while the work ran. It is drawn as running
  (dot, title, chat header), sorts with the working group, and is no longer offered by "Close
  idle". Below the green needs-you group the list is ordered the way it is read: working, an agent
  that is up and idle, then one with no process behind it; a starred row leads its unstarred peers
  inside a state, and the daemon's most-recently-active order holds below that. Sub-agent topics
  start folded under the topic that opened them; opening one is remembered per browser.

## [2.27.1] - 2026-11-04

### Fixed

- **The web UI's three column headers are one height.** The topics bar, the topic title and the
  scheduled panel's bar each sized to their own content: the sidebar's `+` made its bar 44px and
  the panel's second line — the task/session summary — made that one 56, so the three bottom
  borders landed on three different rows and the panel's tabs started a line below the chat. All
  three now share `--headh` (42px; 49 on a phone, where the chat header's drawer toggle makes the
  bar taller for a finger), and the panel keeps its summary by tightening its leading instead of
  growing the bar.

## [2.27.0] - 2026-11-04

### Changed

- **The web UI's scheduled panel lists the runs, not just the tasks, and gives the topics back.**
  A new-session task opens a topic for every run, and those topics used to land in the ordinary
  switcher beside the person's own conversations — a column that grew by one row per run and said
  nothing about where the row came from. They now carry a `scheduled` mark (persisted, and adopted
  once for the runs an older install already has from their `[agent] ⏰ …` titles) and are left out
  of the switcher. A second tab in the panel, **Sessions**, lists them with their state and unread
  count; tapping one opens it, and its × deletes it. The tab needs no request of its own: the topic
  list the page already receives carries everything it draws.

- **The panel is narrower, and the operator can size it.** Its default column is
  `clamp(240px, 20vw, 320px)` rather than up to 380px, because it is a glance at background work
  rather than a second chat. The left edge is a drag handle, kept in this browser like the
  sidebar's width, and double-clicking it restores the default.

## [2.26.0] - 2026-11-04

### Added

- **The web UI has a scheduled-task panel of its own.** The clock at the right of the chat header
  opens a column listing every task the gateway has registered: what it runs, when it runs next,
  where its output goes, and how the last run ended. A task opens for its full prompt or command,
  and can be paused, resumed, run now, or deleted (two taps) — through the same service the agent's
  `schedule` commands and `/setting schedule` use, so a change made here is a change made there.
  The panel is hidden by default; 📌 pins it open across topic switches and reloads, and without
  the pin a topic switch puts it away. It is a column at 1024px and wider and a slide-over below
  that, so it never takes the chat's room on a phone. It does not create tasks: that stays a
  sentence to an agent in a topic.

## [2.25.0] - 2026-11-04

### Changed

- **`/setting` on the web UI is a settings screen, not a wall of buttons.** The bare command used
  to arrive as the same button grid every chat app gets: each row squeezed its label and value into
  one 40-character string, so a phone showed `Default model · cc · (harness …` with the value cut
  off and no way to tell a heading from a choice. The page now draws the same menu as grouped rows:
  the label on one line, the whole current value underneath it — wrapping rather than ellipsising —
  and the whole row as the target. A row opens its values in the same shape, the current value lit
  and ticked, and Back returns to the list. Rows are at least 44px tall; a wide screen may show two
  or three side by side inside a group. Chat platforms are unchanged: the daemon sends them the
  same text and buttons, and attaches the structured screen only to a platform that declares it.

### Fixed

- **A `/super` proposal keeps every part, however far apart the calls are.** `task-new` calls were
  batched by a three-second window, so an agent that made one call per step — the normal shape —
  produced one card per call, each replacing the one before, and the person's Start covered only the
  last one. On 2026-11-03 a three-part job ran as one part, twice. The card now stays open until the
  person answers: a later call re-renders it with its item on it, and only Start, Cancel or a
  message from the person ends the proposal. A message drops it too, so "use cbc instead" starts a
  fresh card rather than appending to the items it means to replace.
- **`task-agents` lists the agent answering the conversation first.** `task-new` has no default, and
  the first usable row is what an agent takes — which was whatever the config listed first (`cc`
  here), even in conversations cbc was answering. The conversation's own agent now leads the list,
  already on this machine with the same checkouts and tools; the other agents on that machine follow.

## [2.24.1] - 2026-11-03

### Fixed

- **A web UI topic you are still setting up no longer asks for attention.** Picking an agent in a new
  topic is a tap that types `/agent`, and the daemon answers with the directory menu — which the page
  counted as a question. So a topic with no agent in it yet pinned itself to the top of the sidebar in
  green, turned its dot amber, and pushed "Waiting on your answer", all while you were choosing a
  directory in it. The menu is a control for your own next step, not something an agent is blocked
  on, so it no longer puts the topic in the needs-you list or notifies. A real question still does.
- **The sidebar's agent tag no longer eats the topic's name.** A remote agent's id is `<id>@<host>`,
  and the tag in front of every title is that id — 15 characters of a 240px column spent naming a
  machine the line below already names, which left rows reading `[cbc@uniagent] Deploy A…`. The row
  now shows just the agent's id, dimmed, and keeps the whole name on hover. A tag whose machine the
  directory line does not name keeps its host: it is the only place on the row that says it.

## [2.24.0] - 2026-11-03

### Fixed

- **CodeBuddy Code gets the bundled skills, and the dead link it was left with is swept away.**
  The links were made for claude, codex, opencode and agy only; a `custom` harness — how CodeBuddy
  is configured — got none, so the operator had linked `~/.codebuddy/skills/{talkcode,super}` by
  hand into `~/.talkcode/remote/<version>/skill`. That directory is deleted on upgrade, and nothing
  repointed a link no spawn was responsible for: both hosts ended up with a dangling link, and every
  CodeBuddy session ran without the skill (no `/super` either) — including the one that would have
  used `talkcode send-file`. A `custom` harness whose command is `codebuddy` now maps to
  `~/.codebuddy/skills` like the others, so the next spawn repoints it; and once per version each
  known skill directory is swept for links into a version directory that is gone, so a mapping
  dropped in a later release cannot leave a link dead forever.

## [2.23.0] - 2026-11-03

### Added

- **A sub-agent's turn can be watched while it runs.** `tasks` said only `stage: working` until the
  turn ended, so a sub-agent 150 tool calls deep was a black box whose only diagnostic was its
  host's transcript; `task-read` then cut every message at 1500 characters, which on an accumulated
  tool bubble shows the oldest commands and hides the one running now. `tasks` now carries the tool
  it is running, its step count, how long the turn has gone and the context it has used;
  `task-status <topic>` gives one topic's last three tool calls; `task-read --tail <n>` shows the
  newest lines and `--full` the whole message (20k each, 80k in all, with what was left out said in
  the answer rather than silently dropped).
- **`task-send --interrupt` stops a turn and sends the correction as the next one.** A message sent
  mid-turn reaches the turn only on harnesses that take input there (claude, codex); agy has no such
  input, so a correction queued behind a long tool loop and changed nothing. `--interrupt` ends the
  turn first and hands the message to the next one, with the conversation's context kept.

### Fixed

- **`task-send` no longer says a message joined a running turn when it was only queued.** It
  answered "joined" whenever the conversation was busy, whether or not the harness could take input
  mid-turn — so an agent that sent "stop reading code, check the log" was told its words had been
  seen while the sub-agent kept running `sed`. The answer now distinguishes joined, queued behind
  the turn, and started.

## [2.22.0] - 2026-11-03

### Added

- **An agent can add a machine to the gateway: `talkcode pod-add`.** Adding a host meant editing
  the gateway's config.yaml, scanning the host's key into its known_hosts and copying the gateway's
  key into the host's authorized_keys, all by hand on the gateway. Now `talkcode pods` prints the
  line the new host needs, `talkcode pod-add <name> <user@address:port> --host-key "<key>"` writes
  the `hosts:` entry and pins the key, reloads, and answers with the agents it found there;
  `talkcode pod-remove` takes a host out. The host key is given, read on the host, never fetched:
  the gateway still never learns a key by itself. See `talkcode help pods`.
- **Hosts can ssh to one another: `peer:` in a host's pod.yaml.** Every pair of machines that needed
  to reach each other needed keys, known_hosts entries and an ssh alias set up by hand, in both
  directions. A host with `peer:` now joins a mesh: each gets a key of its own, made on the host,
  and the gateway writes the others' keys, host keys and a `Host <name>.pod` block into
  `~/.talkcode/ssh/` on every reload, so `ssh <name>.pod` — scp, rsync, git, -L/-R included — works
  between any two of them. The connections are direct; the gateway only sets them up. The host keys
  are the ones the gateway already checks each host against. The host's sshd and ssh have to read
  those files (two lines, already in the uniagent image). See
  [Remote hosts](docs/remote-hosts.md#pod-to-pod-ssh-peer).

## [2.21.0] - 2026-11-03

### Added

- **A remote host can declare its own agents, in `~/.talkcode/pod.yaml`.** With several hosts,
  config.yaml carried every agent of every machine, the same three entries copied per host with
  only the id and `host` changed, plus a routing line per id — and each new machine meant editing
  all of it on the gateway. Now a host lists its agents where they run, and the gateway names them
  `<id>@<host>` (`oc@devbox`). A host with no file is looked at instead: each harness command on its
  login PATH becomes an agent with default settings. The file is read when the gateway starts and
  on every `/reload`; what was read is kept in `pods.json`, so a host that is down — or whose file
  has a mistake, which the reload's answer names — keeps the agents it had. `${VAR}` is refused in
  that file, since it would be filled in from the gateway's environment, where the bot tokens are.
  See [Remote hosts](docs/remote-hosts.md#agents-the-host-declares-talkcodepodyaml).
- **Renaming an agent keeps its conversations.** An id was also the key every conversation and
  scheduled task remembered its agent by, so changing it in config.yaml sent all of its topics back
  to the default agent with a fresh session. `agent-renames.json` in the config directory renames
  ids in config.yaml, conversations and scheduled tasks together when the gateway starts, after
  backing up the three files.

### Fixed

- **A comment on a config.yaml line the gateway changes stays on it.** `/setting` (and now a
  rename) replaced the whole value, so `model: x  # the cheap one` lost its comment the first time
  the model was set from the chat. A scalar is now changed in place.

## [2.20.0] - 2026-11-03

### Added

- **Low attention, for a web UI with several agents working at once.** Turned on in the sidebar's
  new Settings menu, a running topic's dot stays bright blue but stops pulsing, and unread counts
  turn from a bright blue pill to grey. With a few agents running, the list never stopped moving —
  a pulse per running topic, and counts climbing with every message a turn posted — and none of it
  was anything to act on. What is left standing out is what needs you: a question (its amber dot
  still pulses), a failed turn and an unread reply, still moved to the top in green. Kept per
  browser, and off until turned on.

### Changed

- **The web UI's sidebar footer is one row**: ⚙ Settings, and Close idle (N) while any agent is
  idle. Notifications, Low attention and Clear all topics are in the Settings menu. The footer was
  a column of full-width buttons, three rows already and a fourth on the way, for things set once
  per device or used rarely; Close idle stays outside because its count is worth seeing at a glance.

## [2.19.3] - 2026-11-02

### Fixed

- **A tool row says what the tool actually did, on CodeBuddy Code too.** Every cbc tool drew as
  `⚙️ Tool: "Bash"` — no command, no per-tool emoji — for its whole life, so a turn's tool list said
  nothing about the turn. cbc announces each call before its parameters (`{title: "Bash", kind:
  "other", rawInput: {}}`, already `in_progress`) and streams the command after, and the row was
  drawn from that announcement and never redrawn. It now follows the call's later frames: the
  command, the tool's real name (`ToolSearch`, `DeferExecuteTool`) and its emoji land as they
  arrive, a parameter that has not streamed yet no longer shows as `{"command":""}`, and a call
  whose title only repeats its name reads `💻 Bash` instead of `💻 Bash: "Bash"`.

## [2.19.2] - 2026-11-02

### Added

- **Stop a whole /super job from where it started.** `/stop` (and Stop) in a topic now also stops
  every sub-agent it started that is still working, theirs included, and each says where it was
  stopped from. Stop is shown there while any of them works. The agent's own turn ends as soon as
  it has handed the parts out, so until now there was nothing to press: Stop was hidden, `/stop`
  answered "Nothing is running here", and stopping the job meant opening every sub-agent's topic.

- **The web UI's sidebar can be resized.** Drag its right edge; the width is kept in the browser,
  and a double-click on the edge puts the default back. At a fixed 240px most topic titles were cut
  off after a few words — "[ag2] 状态：小说与内容…" — which made topics of the same agent hard to
  tell apart. On a phone the sidebar is still a drawer the width of the screen.

### Changed

- **What needs you is the topic's own row, moved to the top and in green**, instead of a separate
  "Needs you" block above the list. The block repeated each topic's title, so a topic waiting on you
  was on screen twice and read as two conversations. The order is unchanged — questions, failures,
  unread replies — the dot still says which, and hovering a row shows the line the block used to.

## [2.19.1] - 2026-11-02

### Fixed

- **`/super` is in the web UI's command list.** 2.19.0 shipped it as a skill only, and the list
  above the composer offers the gateway's own commands, never an agent's skills — so the one way to
  start sub-agents had to be typed from memory. It is now there, and once chosen the row says what
  it takes (`/super <job>`) and what it does, which a phone never showed (the description was a
  hover title). It forwards to Claude Code, Codex, OpenCode and Antigravity, each checked against a
  real job; the `gemini` and `dsh` harnesses, which get no skills from the gateway, say it is not
  supported. On Telegram and the other chat apps it stays out of the menu, and typed there it is
  answered in one line instead of spending a turn on a refusal: sub-agents need the web UI's nested
  topics.

## [2.19.0] - 2026-11-02

### Added

- **Sub-agents: `/super <job>`.** The agent you are talking to splits the job, hands the parts to
  other agents that work in parallel, checks what they did and reports once — so you follow one
  topic instead of four. Each part gets a topic of its own, nested under the one that started it in
  the web UI's sidebar (▾ folds them away), where you can read it and talk to that agent directly.
  Nothing starts until you tap Start on a card that shows every part in full; to change it, say
  what instead. With agents on several machines, it prefers the ones on its own. The agent that
  started them is told when one finishes, fails or asks something (a folded 🔔 line shows exactly
  what), but not about turns you start in a sub-agent's topic yourself; and a sub-agent's finished
  replies and failures stay out of Needs you and notifications, since that agent reads them for
  you. Any agent can do the same when asked to split work, without `/super`. Web UI only. See
  docs/sub-agents.md.

### Removed

- **The dispatcher topic (📥), and `dispatcher:` in config.yaml**, added in 2.18.0. A standing
  router earns its keep sorting a team's requests — whose is this, is it new, which repository — and
  one person already knows which topic a message belongs in, so it mostly retold what the topics
  had said, at the cost of a model turn each time. What it was for is now sub-agents, started from
  the topic you are in. A config.yaml that still has `dispatcher:` no longer loads: delete the two
  lines. Needs you, notifications and `hooks.turnFailed` stay as they were.

## [2.18.0] - 2026-11-02

### Added

- **A dispatcher topic.** One person can only watch a few conversations at once: over a
  month on this deployment, the topics written to in an hour were two at the median and four at the
  90th percentile, and with five or more open, a reply to the one waiting took twice as long. So the
  checking now has an owner. Set `dispatcher.agent` and that agent answers a pinned **📥 Dispatcher**
  topic in the web UI. Tell it what you want: it opens a topic for each piece of work, hands it your
  words exactly as written, and comes back in 📥 with a link when one has a result, a question or a
  failure. Topics that are fine are not mentioned. On Claude Code it has no tools of its own — no
  shell, no files — so it cannot drift into doing the work itself. Its instructions are an
  `AGENTS.md` in a directory of its own that you can edit. See docs/dispatcher.md.
- **The web UI lists what needs you.** Above the topics, **Needs you** shows each topic waiting on
  an answer, a failure, or a reply you have not read, with its first line, and nothing else. A reply
  leaves the list once you have looked at it; a failed topic's dot stays red until something runs
  there again.
- **Notifications on your phone, with the page closed.** The web UI can send push notifications to
  any browser that turns them on (Chrome, Edge, Firefox; Safari once added to the home screen). A
  phone puts the page to sleep the moment it is put down, so until now nothing reached it until it
  was opened again. What notifies is what needs you; something you are reading when it happens does
  not. The content is encrypted for the device and is a topic's name and one line.
- **A failed turn can carry on by itself.** `agents[].hooks.turnFailed.continue` sends your own
  words (say, 继续) after the failures you name — an upstream outage, a dropped connection, a hung
  agent, a restart — with a doubling wait, up to a few times in a row, announcing each one first.
  Anything you send calls it off. `turnFailed.command` runs a command of yours after every failure,
  with the details as JSON, to alert you however you like.
- **A turn cut off by a restart says so.** When the gateway stops in the middle of a turn — an
  update that waited its 30 minutes, or a crash — the topic now says so when it is back, the topic
  is listed as failed, and `turnFailed` can continue it. Before, the last thing it said was that the
  restart would wait for it.

### Changed

- **MCP tool calls show the tool's name** (`send_file`, `task_new`) in their bubble instead of a
  bare "Tool".

## [2.17.0] - 2026-11-02

### Added

- **A new web UI topic lets you pick its agent.** It used to open on a blank page, and choosing
  anything but the default agent meant knowing `/agent` and tapping through machines, then agents.
  Now, with more than one agent configured, a new topic lays them all out, grouped by machine: each
  card says what the agent is (Claude Code, Codex, OpenCode, Antigravity, or a custom agent's
  command) and its model, if one is set. One tap and that agent answers the topic. Typing straight
  away still works, and the card marked **default** is the agent it reaches. The cards go as soon as
  anything is said.

### Changed

- **Choosing an agent with `/agent` asks where it should work**, on every platform, as `/cc` already
  did. In a topic that has not started yet, `/agent oc2` — typed, picked from the `/agent` menu, or
  tapped on the web UI's new topic — is now followed by the directory menu, where before the agent
  simply started in its root folder.

### Fixed

- **The web UI's topic list shows a topic's new machine and directory straight away.** Under each
  topic's title is where it works, and after `/agent` or `/cd` that line could keep naming the old
  machine and folder until the next message, because the page was only told about the list while
  the old answer was still remembered. It now follows within moments, and a change that lands
  late — a `/cd` on a remote host lists the folder first — shows within 20 seconds.
- **A web UI topic is no longer named after a command.** An unnamed topic takes its name from the
  first thing said in it, which for a topic set up with `/agent oc2` or `/cd shop-api` was that
  command. It is now named from the first message that is not a command.

## [2.16.0] - 2026-10-31

### Added

- **The web UI can close every idle agent at once.** An agent's process stays up after its turn
  until the idle timeout reclaims it, which is what the dim blue dot beside a topic shows, and
  closing them meant opening each topic and pressing its power button. **Close idle agents (N)**,
  above Clear at the bottom of the topic list, lists every topic whose agent it would close —
  title, machine and directory — and asks before doing it, then shows which were closed. Each
  conversation is kept: the next message in a topic starts its agent again where it left off. A
  topic that starts working while you are looking at the list is left running rather than cut
  off, because the gateway checks again, with the same rules its own idle timeout uses, at the
  moment it acts. Starred topics are closed like any other. Nothing is posted into the topics.

## [2.15.1] - 2026-10-31

### Fixed

- **A web UI topic whose agent is working shows it.** The dot beside the topic, the "running"
  label and the Stop button all follow the agent's typing indicator, and the gateway sends that
  through the same write budget as everything else, dropping it whenever the budget is spent —
  right for a chat app, whose indicator fades by itself and is sent again 8 seconds later, but on
  the web UI it is a switch, and a dropped one stayed off. Up to 2.13 every topic shared one
  budget, so a topic whose agent was busy while another topic was streaming could stay dim for its
  whole turn; replaying the real write budget on a fake clock, not one of 38 signals got through in
  five minutes. 2.14.0 gave each topic its own budget, which left the case where a turn starts
  while its own topic is still sending the last one's output. The web UI's indicator is no longer
  rationed at all; it costs nothing, since the page is only told when it changes.

## [2.15.0] - 2026-10-31

### Added

- **The web UI can show a file the agent sent without downloading it.** A report, a plan or a log
  the agent sends is meant to be read, and until now reading one meant the downloads folder and
  another app — on a phone, an app that may not be there. Markdown, plain-text and source files now
  have a **Preview** button beside their name, which opens the file over the conversation: Markdown
  rendered the way replies are, with headings, tables and code blocks, and anything else as plain
  text, wrapped to the screen. The browser never receives the file itself, only HTML the gateway
  built from it and escaped the way it escapes every reply, so an `.html` or `.svg` the agent sends
  is shown as its source and cannot run. A file over 512 KB shows its first 512 KB and says so; the
  reader's **Download** link gets the rest. PDFs, office documents and other binary files have no
  preview and stay downloads. Preview lasts as long as the download link does, which is until the
  gateway restarts.

## [2.14.0] - 2026-10-31

### Changed

- **The web UI's menus are laid out as a grid, and a page holds 24 instead of 12.** `/cd`,
  `/model`, `/setting`, `/agent` and an agent's questions drew their buttons wrapped like words,
  so a page of directories was a ragged block whose columns moved on every row, and on a phone one
  or two buttons a row in no order. Each menu is now a grid sized from its widest label: several
  columns of short names on a desktop, never fewer than two on a phone, with a long model id
  wrapping inside its cell. The current choice is lit instead of marked by a grey dot, and Prev,
  Next and Back sit on a row of their own under the choices instead of among them. With the rows
  that much shorter, a page holds 24 in the web UI; a page of long model ids is still one phone
  screen. The chat platforms keep their 12.

### Fixed

- **A tap on a web UI menu no longer waits for other topics to finish writing.** Every web UI
  topic shared one outbound budget, the one-write-a-second-per-chat limit that keeps Telegram from
  answering 429. A browser has no such limit, but its topics all live on one channel, so whenever
  other topics were streaming, the menu's response queued behind them: about a second with one
  other topic busy, five with three. Each web UI topic now has a budget of its own, and the tapped
  button lights up at once, so the tap shows before the answer arrives. Chat platforms are
  unchanged: a Telegram forum's topics still share their chat's limit, as Telegram requires.

## [2.13.0] - 2026-10-31

### Changed

- **The web UI keeps every topic through a restart, not only starred ones.** A page that has gone
  quiet, such as a phone put down mid-turn, hears nothing more, so what the agent said after that
  was only in the gateway's memory, and an update took it. The page came back showing the turn
  stopped halfway, at a tool still running, though the reply had finished minutes before. The agent
  still had it and could summarise it, but the reply itself was gone. Since 2.5.0 the gateway had
  kept starred topics on disk. Now it keeps every topic, written within a few seconds of each change,
  so after a restart a topic comes back in every browser with everything said in it. A part this
  browser never received is filled in where it belongs, above the divider. This costs a write every
  few seconds for each topic in which something is being said, and at most 500 messages per topic
  on disk. Deleting, evicting or clearing a topic removes its copy. A star now only keeps a topic
  from being removed to make room and from "Clear unstarred topics". Topics that were not starred
  before this release have nothing kept, so they come back as before.

## [2.12.1] - 2026-10-31

### Fixed

- **A file an agent on a host sends to the web UI can be downloaded again.** The gateway fetches
  such a file from the host into a temporary one and deletes it once it has been sent. Every other
  platform has uploaded it by then, but the web UI only noted where the file was and read it when
  the link was clicked, so the link answered 404 — and the browser saved the error as a `.json`
  file. This was so for every file an agent on a host sent since remote hosts arrived in 2.9.0. The
  web UI now copies a file when it is sent and serves the copy, which also means a file the agent
  changes or deletes afterwards downloads as it was sent. Copies are kept as long as the link is,
  the last 200 files. A path that cannot be read now fails the agent's `send-file`, instead of
  posting a link that leads nowhere. Links sent before this release still lead nowhere; ask the
  agent to send the file again.

## [2.12.0] - 2026-10-30

### Changed

- **Restarting the gateway lets the turns in progress finish first.** Stopping the container, which
  is how the gateway is updated, stopped the agents on the hosts at once, so a turn in progress was
  cut off halfway. `talkcode update` therefore refused to run while anything was in progress, and
  had to be tried again until nothing was. Now a SIGTERM that finds a turn or a scheduled run in
  progress waits for it, for at most 30 minutes, before the gateway stops. Each busy conversation is
  told the restart is waiting for it. A message that would start a new turn gets a reply instead,
  since a turn started then would only make the wait longer or be cut off. Messages to a busy
  conversation, `/stop` and answers work as usual. Scheduled tasks do not start, and a run that
  falls due meanwhile is run when the gateway is back. A second SIGTERM, or SIGINT, stops at once.
  The host's `talkcode update` and `restart` no longer refuse: with work in progress they let the
  gateway finish it and go on in the background, logging to `update.log`, and return at once, so
  an agent that runs them can end its own turn. `--force` stops at once, as before. Docker gives a
  container 10 seconds to stop, so the host command passes a longer timeout, and the compose
  example in [Running in a container](docs/docker.md) sets `stop_grace_period`. The host command is
  not in the image, so it has to be installed again (`docker/talkcode-host`).

## [2.11.2] - 2026-10-30

### Fixed

- **The first thing asked of a host after a quiet spell no longer fails as "restarted".** The
  gateway closes a connection nobody has used for five minutes, and the host's talkcode-remote exits
  ten minutes after that, so the next request reaches a new one. The gateway then fails everything
  the old one was running, which is right — but it failed the new request with it, which had never
  reached the old one. That request was whatever came first: the directory list behind a bare `/cc`
  (which then answered with Claude's command list, and only the next `/cc` got the menu), a
  scheduled task (`talkcode-remote on host "uniagent" restarted`), or starting the agent for a
  message. A new process or request now waits for the connection and goes to the new daemon. And a
  bare `/cc` or `/new` whose last directory list failed now reads it again, waiting up to five
  seconds as for a list never read, instead of answering from the failure.

## [2.11.1] - 2026-10-30

### Fixed

- **Topic titles in the web UI's sidebar use the whole row.** On a computer, a row's ☆ and ×
  appear only under the pointer, but they were only made transparent, so they kept their place:
  every title was cut off about a quarter of the way short of the column's edge, in front of an
  empty strip. They now appear over the end of
  the row when it is hovered, and take no room otherwise; a starred row keeps room for its star
  alone. Phones are unchanged, since without hover the buttons are always shown.

## [2.11.0] - 2026-10-30

### Added

- **The web UI's sidebar says which machine each topic's agent runs on.** The line under a topic's
  title showed only its directory, and two agents of one harness on two hosts usually work in
  directories of the same name, so their topics read `workspace` alike and the agent id in the
  title was the only way to tell them apart. An agent on a remote host now has the machine in front
  of the directory (`devbox · workspace`), with `devbox:/home/user/workspace` on hover. The name
  is the agent's `group`, else its `host` — the one the `/agent` menu already groups it under — and
  is read from the current config, so it follows an agent that `/reload` moved. Agents on the
  gateway's own machine show the directory alone, as before.

## [2.10.0] - 2026-10-30

### Added

- **The names routing rules give agents are in the slash menu and `/help`.** An agent command
  selects the first agent of its harness, so a second one — an opencode on another host beside the
  local one — has none, and a `when: { command: oc2 }` rule gives it a name. Typed, that already
  worked, but nothing on screen said the name existed: the menu and the web UI's suggestions
  offered `/oc` and nothing for the other agent, and `/help` left it out. Those names are now
  registered and listed, described by the agent they select ("Use oc-a2 (opencode on devbox)").
  Only a rule whose one condition is the command counts, and only ahead of the first rule that
  matches on something else: the menu is the same in every chat, so it offers only names that route
  the same way in all of them. A rule naming something the menu already has (`/oc`, `/opencode`,
  `/help`) adds nothing.

## [2.9.2] - 2026-10-29

### Fixed

- **A bare `/cc` offers the directory menu for an agent on a host from the first time.** In a new
  conversation, `/cc` alone asks which directory to work in. For an agent on a host, the gateway
  has to list that directory over the link first, and it kept the list only in memory. So after
  every restart, the first new conversation per host got Claude's own command list instead, and
  the menu came back only on the next try. The same happened to the menu that follows `/new`.
  This went unnoticed while agents ran beside the gateway, and showed up the day every agent moved
  to a host. The gateway now reads every remote agent's directory as it starts and after `/reload`.
  If a list is still missing, it waits for it, up to five seconds, before it answers.

## [2.9.1] - 2026-10-29

### Added

- **A container image of the gateway alone: `ghcr.io/noir017/talkcode`.** Since 2.9.0 every
  agent can run on a remote host, so the gateway itself needs only Node and an ssh client, and can
  live in a small container of its own. The image installs the Release tarball, pinned by its
  `SHA256SUMS` line, so it holds the same bytes as `npm i -g <release URL>`. It leaves out the
  Claude Code binary that a local `harness: claude` would run, about 220 MB per architecture. Each
  release now publishes `X.Y.Z` and moves `latest`, for amd64 and arm64. See
  [Running in a container](docs/docker.md).
- **`talkcode update` on the machine that runs that container** (`docker/talkcode-host`, installed
  as the host's `talkcode` command). Updating the container restarts the gateway, and a restarting
  gateway stops the agents it started on its hosts. So before anything else, `update` and `restart`
  read the gateway's log for turns and scheduled runs still in progress, and refuse while there are
  any. `--force` goes ahead anyway; `--dry-run` only reports. After the restart they wait until
  every host is connected again, then remove the image that was replaced. Anything else, such as
  `talkcode doctor`, runs the talkcode CLI inside the container.

### Fixed

- **A host that presents a host certificate can be reached.** The gateway pins a host's key, but
  OpenSSH negotiates a host certificate first when the server has one. It then checks the key inside
  the certificate, which need not be the host key. A Teleport agentless node is such a host: its
  sshd carries a second key with a Teleport-signed certificate. So the key the docs tell you to
  check never matched, and every connection failed with "Host key verification failed". The gateway
  now leaves certificates out, and the server presents its plain host key.
- **`talkcode doctor` checks a remote agent where it will run.** It looked for the harness command
  on the host's login `PATH`, even for an agent whose `env` sets its own `PATH`, and failed a host
  that worked. It now looks in that `PATH`. Its agy status-line and Claude transcript checks also
  read this machine's disk for agents that run on a host; those agents now say they are checked
  there.
- **No more `spawn agy ENOENT` when the gateway starts.** For an agy on a host, the model list was
  first asked for on the gateway's own machine. That happened before the hosts were registered, so a
  gateway without agy logged an error at every start. The list still arrived later from the host.
  The hosts are now registered first, and an agy on a host is never asked for here.

## [2.9.0] - 2026-10-29

### Added

- **Agents on other machines: `hosts:` and `agents[].host`.** An agent can now run on any Linux host
  the gateway reaches over ssh, and the chat cannot tell the difference: replies stream, files go
  both ways, and `/cd`, `/skills`, `/usage`, the model, effort, context and cache countdown all
  work. Running `ssh host claude-agent-acp` as a `custom` agent was tried first (2026-10-28). The
  agent answered, but everything the gateway does besides piping its stdio broke: native tools,
  reverse commands, attachments, the cache countdown, agy's `/stop`. A dropped connection also took
  the agent down with it. So the gateway now installs a small helper on the host by itself,
  talkcode-remote: one static Go binary of about 4 MiB per architecture, carried inside the release
  tarball. The helper owns the agents and does the filesystem and command work locally, over one
  connection per host. It is deliberately simple. Reverse commands, MCP and the command table stay
  in TypeScript and are not copied: the `talkcode` command on a host hands its argument list back
  to the gateway, which runs its own CLI with it. Hooks and an agent's scheduled `--bash` tasks run
  on the agent's host. Files you send are placed there, and files it sends are fetched from there.
  The agent's environment is the host account's login environment, so the model keys in its
  `.bashrc` are there; nothing from the gateway's own environment is sent. ssh is pinned to the
  gateway's own key and known_hosts with strict checking, and the helper opens no network port. See
  [Remote hosts](docs/remote-hosts.md).
- **Agents keep working through a dropped connection.** The helper is a resident process on the
  host, not part of the ssh session. While the link is down the agent keeps running, and what it
  writes waits on the host (up to 64 MiB) until the connection is back. Messages and `/stop` sent
  meanwhile wait on the gateway the same way. Both sides number what they send and resend what the
  other has not acknowledged, so nothing is lost or delivered twice. The gateway's heartbeat
  notices a dead route within about 15 seconds and reconnects with a growing pause, from 1 to 30
  seconds. The silence is not counted against the agent, and an outage longer than 10 seconds is
  announced in the conversation, as is its end. Measured end to end with a real Claude Code: a
  30-second command, a route black-holed for 35 seconds in the middle of it, and the reply arrived
  a second after the route came back.
- **A gateway upgrade retires the old helper.** Each version installs its own helper on a host,
  named by the package version plus the binary's hash. The first connection from an upgraded
  gateway stops the previous version's helper and its agents, and removes its directory once no
  gateway uses it. A restarted gateway stops the agents its previous run had started. If that run
  died without stopping them, the restart stops them on its first connection, made at startup. A
  host that hears from no gateway for a day stops that gateway's agents.
- **`/agent`: choose any agent, grouped by machine.** `/cc` and the other agent commands name a
  harness, so with Claude Code on two machines they could only reach the first. `/agent` shows the
  machines, then the agents on the one you pick. `/agent <id>` chooses one directly. Agents are
  grouped by the new `agents[].group`, else by their host. A topic with a session keeps its agent,
  as with `/cc`.
- **`talkcode doctor` checks each host**: the key and known_hosts, a real connection, and the agents'
  commands on the host's login `PATH`.

### Fixed

- **An agent that cannot be started now says why.** A harness command missing from `PATH` used to
  fail the turn as "ACP connection closed", with the real reason only in the daemon log. The chat
  now gets that reason.

## [2.8.0] - 2026-10-28

### Added

- **An agent can ask you before it runs a tool: `permissions: ask`.** Claude Code asks for permission
  before commands and file edits in its default mode, and the daemon has always answered every one
  of those requests with "allow" on your behalf. That is still the default (`permissions: auto`).
  An agent set to `ask` puts each request in the chat instead, as a message showing the command,
  with the agent's own options as buttons. A request nobody answers within the hour (the same clock
  as the agent's questions, with the same half-hour reminder) is declined. The agent is told it went
  unanswered, not that you refused. The protocol has no field for that, and Claude Code's adapter
  turns a plain "reject" into "User refused permission to run tool", so the decline travels as an
  error message the adapter hands to the model verbatim. A contract test pins that behaviour of the
  adapter. A request that cannot be put to anyone, for example on a platform without buttons, is
  declined the same way with the reason given. It is never approved. Scheduled runs are approved as
  before, since nobody is there to answer, and `/stop` cancels a pending request with its turn.
  When measured, Codex (in its `agent` mode) and OpenCode ran a file-writing command without asking,
  so this changes nothing for them, and `agy`, which has no such requests, cannot be set to `ask`.

## [2.7.0] - 2026-10-28

### Added

- **`/reload` applies an edited config.yaml without restarting the daemon.** Until now every edit to
  the file took a restart, and a restart ends every conversation's agent process, including the
  one that made the edit. That process is a child of the daemon, so it cannot even restart the
  daemon itself without cutting its own answer off. `/reload` in any chat, or `talkcode reload`
  from an agent, re-reads `config.yaml` and `.env` and copies the result into the running daemon,
  then replies with what changed. Agents, routing, access, session, display, title and voice take
  effect at once. An agent whose definition changed restarts its process on each conversation's
  next message and resumes its session there. A turn already running finishes first, and a harness
  that cannot resume a session is left on its old definition until `/new` rather than restarted
  blank. Conversations bound to a removed agent move to whichever agent routing picks now, and the
  slash menu is registered again if the set of agent commands changed. `platforms` is the one
  section that still needs a restart, because the adapters connect with those credentials once,
  and the reply says so. A file that does not load changes nothing, `process.env` included, and the
  reply names the field that is wrong. Variables from `.env` are listed by name, never by value.

## [2.6.0] - 2026-10-28

### Added

- **An agent can run a command of yours before it starts: `hooks.preLaunch`.** Some agents need
  something in place before their process can start: a container started, a tunnel opened, a checkout
  pulled. Until now the only way to do that was to point a `custom` harness at a wrapper script,
  which gave up the presets' own handling and had to keep its own output off the protocol pipe. The
  daemon now runs the command itself, under `bash -lc` in the conversation's directory with the
  agent's `env`, before every start of the agent's process: the first message, `/new`, a respawn after
  an idle stop or a crash. It works for every harness. It blocks. A non-zero exit, or a hook still
  running after 60 seconds, fails the turn with the last of its output and the agent is not started,
  because an agent on a half-prepared machine is worse than none. `/stop` cancels it quietly, and a
  session closed mid-hook spawns nothing. Something the hook leaves running in the background (`ssh
  -fN`, `cmd &`) is not waited for and keeps running. Full output goes to
  `<configDir>/hooks/<agent>/`. The field is deliberately not in `/setting`: editing it from chat
  would be remote shell execution. Only this one hook exists for now. Events inside a session already
  have the harness's own hooks, and the gateway-only events (a failed turn, a platform reconnect) are
  waiting for a concrete use.

## [2.5.2] - 2026-10-27

### Fixed

- **agy's footer and the web UI's status strip show its context, model and quota again.** All three
  used to come from agy's status line, which the daemon points at a shim that hands them back over a
  pipe. agy 1.4.7 stopped running the status line in headless `-p` runs — the only mode its
  stream-json protocol works in — so from that upgrade on, every agy reply carried just the agent's
  name, and the strip lost its context bar and quota pools. The same release started reporting each
  model step's token count in the stream, and that is now where the context comes from. It is the
  step's count, with the cached part added back (agy leaves it out, so a Claude turn that hit the
  cache read as a few hundred tokens), and not the one in agy's `result`, which is a running total over the whole
  conversation and would have climbed past the window in a conversation that never came near it.
  agy still names no window size, so the window is looked up from the ones measured off its own TUI
  status line (Gemini, Claude Sonnet/Opus 4.6, GPT-OSS 120B); any other model shows no context
  numbers rather than a guessed percentage. The quota pools, and agy's default model when none is
  configured, are fetched with `agy -p=/usage` and `agy -p=/model` while the turn runs. Each takes
  about three seconds, so the quota is asked at most once a minute, and it comes in whole
  percentages, which is all that command prints. An agy older than 1.4.7 still reports through the
  status line, and the shim is still installed for it and for your own interactive agy.

## [2.5.1] - 2026-10-27

### Fixed

- **The web UI application icon (`icon.png`) is no longer truncated with a white bottom half.** The
  rasterized 192×192 PNG embedded in `manifest.ts` was originally produced using headless Chrome with
  `--window-size=192,192`. In Chrome's `--headless=new` mode, window-size sets the outer browser window
  dimensions rather than the inner viewport, so standard window decorations (about 87px) were subtracted,
  leaving only 105px of viewport height. The top half of the SVG prompt was rendered while the bottom 87px
  fell outside the painted area and showed default white canvas. The PNG has been re-rasterized from `ICON_SVG`
  without window decoration clipping, restoring the full dark background and blue cursor.

## [2.5.0] - 2026-10-24

### Added

- **A starred web UI topic keeps what was said in it across a restart.** A star used to keep the
  topic's row and nothing in it: the daemon holds transcripts in memory, so a restart or a container
  rebuild emptied every topic, starred or not. The browser's own copy was supposed to cover that, and
  for the topics worth starring it is the wrong place. It keeps the 24 topics most recently written
  in that browser, so a topic you starred and open once a week is exactly the one it has dropped, and
  a phone that never opened it has nothing. Two starred topics came back empty that way after a
  rebuild. The daemon now writes each starred topic's transcript to its own file beside the topic
  list (`webui-transcripts-<id>/`, readable only by you), within three seconds of any change and at
  once when you star it, and reads it back on start. After a restart it is there in every browser,
  above the line that says it is from before the restart, with its buttons removed, since the
  process that would have answered them is gone. Unstarring or deleting the topic removes the file.
  Unstarred topics are unchanged, and the notice an emptied one shows now says that a star is what
  keeps one. Checked against the real adapter stopped and rebuilt on the same directory, in Chromium,
  with and without a browser cache. Transcripts already lost are not recovered by this. The agent
  still has their context.

## [2.4.2] - 2026-10-24

### Fixed

- **A prompt sent from the web UI is no longer lost when the connection goes away mid-send.** When
  a Cloudflare Access session lapses, every request is answered with a redirect to its sign-in page
  on another origin, so the send fails, the stream cannot reconnect, and a reload is the only way
  back in — and the page lost messages to that reload in three ways. One still in flight at the
  reload was in no store at all and was simply gone. One that had already failed came back from the
  transcript cache, but the first sync sorted it above the whole topic, which on a long topic is as
  good as gone. And one still in flight when you switched to another topic, if it then failed, had
  no bubble left to turn red. Every send is now written to the browser's localStorage before the
  request leaves, and kept until the daemon has it. After a reload it is back under the
  conversation, where you land. If it was still in flight when the page went away it says it is not
  confirmed, until the sync says whether it arrived. If it never did, it turns red with **Retry**,
  which now works after a reload for anything that was text alone. A message that carried files
  still offers Copy and Discard, since the files are not kept. Checked in jsdom and against the real
  server in Chromium, through a proxy playing Cloudflare Access, a dead link, a lost answer and an
  offline browser. It has not been run behind the real Access entrance.

### Changed

- **The web UI saves your draft once you stop typing for a second**, as well as when you leave the
  topic or the page is hidden. Those two are the last events a page that goes away normally fires,
  but a tab that crashes, or one a phone kills while it is on screen, fires neither, and that used to
  cost the whole draft.
## [2.4.1] - 2026-10-21

### Fixed

- **A web UI message that never got an answer no longer sits grey for ever.** The grey bubble means
  "still being sent", and the page waited on the request with no limit: `fetch` has none, and only a
  network error or a 5xx was retried. A request that simply went quiet — a tunnel that took the body
  and stopped — therefore left the message grey with no red edge and no **Retry**, and the text was
  gone from the composer. Now an attempt is abandoned after 15 seconds, plus one more per 64 KiB of
  what is being sent up to five minutes (the most Node lets a body take anyway, so a 20 MB
  attachment on a slow uplink is not cut off in the middle), and the message turns red with Retry,
  Copy and Discard. A short message is retried twice first, under the same nonce, so one that had in
  fact landed is not sent twice; an attempt that was given over a minute is an upload and fails
  once, since starting it over from its first byte twice more is a quarter of an hour of waiting.
  The same failure now covers a body the browser cannot build into one string, which used to throw
  out of the send and leave the bubble grey. The page's timeout is exercised in jsdom with a
  stubbed `fetch`; it has not been run against a real browser and tunnel.

### Changed

- **A send the web UI's server refuses, or loses, now leaves a line in the log.** A 413, a 415 or
  a 400 told the page and nobody else, and a client that hung up in the middle of a body came out
  of the route as `request failed` with a stack trace — which is what every abandoned upload would
  have become once the page started abandoning them. Each is now one `[webui] POST /api/send:
  refused — …` line; the hang-up says how many of the declared bytes had arrived. Only the send
  route logs it: `api/login` is open to strangers. The `[in]` line also ends `(+N files)`, so "did
  it arrive with its attachment" can be answered from the log; before, a file sent without text
  logged an empty line.

## [2.4.0] - 2026-10-19

### Added

- **A picture you send reaches the agent as a picture, not as a path it may or may not open.**
  Every picture used to be saved and named in the prompt by its path, and what happened next was
  the agent's call: Claude Code spent a Read call on a screenshot it then looked at, or answered
  about one it never saw. Now Claude Code, Codex and OpenCode are given each picture as an image in
  the prompt itself — on all platforms, and for a message joined into a running turn as well as for
  a new one. Measured on cc and cx: two screenshots sent together had their codes read back, in
  order, with no tool call at all. The path line is unchanged, so an agent that wants the file still
  has it. Whether a harness gets pictures is decided by what it says it accepts when it starts
  (`promptCapabilities.image`), not by its name; one that does not, and Antigravity, whose input is
  text only, keep the path and the daemon log says so. Only PNG, JPEG, GIF and WebP, at most 3.75 MB
  each and 15 MB across the pictures sent together: past that a picture goes by path, also logged.
  The type is read off the file's bytes rather than taken from the platform. An image labelled as
  the wrong type is rejected by the model API, and since the prompt stays in the session's history,
  every later turn in that session would be rejected too. A picture whose pixels do not decode was
  tried on both cc and cx and left the session working. The cost is context: each picture is now
  in it from the start, up to about 4.8k tokens for a large screenshot, even when the agent would
  not have looked.
- **The web UI shows the pictures you sent, not just their names.** A screenshot pasted into a
  message used to become a file name once sent, so there was no checking what it had shown. Now the
  sent message has it as a thumbnail, up to 160px high and side by side when they fit, and a tap
  fills the screen. The daemon keeps that copy only while it runs, in `webui-uploads-<id>/` beside
  the topic list: the folder is emptied at startup, and a picture is deleted once the 200-file
  download table lets it go. So after a restart, a message from before it keeps the name and the
  picture is hidden, the same as a file the agent sent. The bubble shown while the message is still
  being sent has names only, and the pictures come with the daemon's copy a moment later. Drawing
  them sooner would put each whole file into that bubble, and that bubble is what the page saves if
  the send fails.

## [2.3.0] - 2026-10-17

### Added

- **A voice message is also written up as the message you meant, and that is what ✅ Send sends.**
  A transcript is word for word, and nobody speaks a request the way they would type it: the agent
  was handed every "then — then, put that, put it on the…" and every correction made mid-sentence
  along with the request. Now, after transcribing, the gateway asks the same model to rewrite the
  transcript — fillers, repeats and stutters dropped, "A — no, B" kept as B, misheard names fixed,
  three or more steps numbered — without summarizing anything away or adding anything that was not
  said. The card shows the cleaned-up version first and the words as heard beneath it, with a
  🗣️ Send as spoken button for when the rewrite got it wrong. The rewrite is a second, text-only
  request that never hears the audio: asking for both in one request with the recording was tried
  first, and on a three-second clip the transcriber answers with "no speech" it invented an entire
  request — "act as a code review expert and refactor this in Go" — as both versions. A cleanup
  that fails leaves the transcript standing and the card says why. On by default
  (`voice.cleanup`); `/setting cleanup off` goes back to word-for-word, live. It costs a second
  request per voice message, which matters on a free tier with a daily cap.
- **`voice.vocabulary`: the names your deployment says out loud.** The transcriber is told a few
  names to expect (talkcode, Claude Code, Codex…), but a deployment's own — its hosts, its
  services — were spelled by ear: "Unraid" came back as 安瑞 and 昂立. The list is added to the
  built-in one, and both the transcription and the cleanup are given it.

### Fixed

- **A transcriber answer that came back empty is retried, not reported as "no speech".** The
  transcriber is told to answer `[no speech]` for silence precisely so that silence and a missing
  answer can be told apart, but an empty answer was read as silence all the same, and the user was
  told their recording had nothing in it. Upstream returns one now and then (2 calls in 18 on
  2026-10-17) for recordings it transcribes on every other attempt. `blockReason: OTHER` is retried
  too: one model behind the `gemini-3-flash` alias returned it for an ordinary voice note on 6 calls
  of 7 in one minute and on none of the next 5.

## [2.2.2] - 2026-10-10

### Changed

- **A subagent's tool lines name it once, not on every line.** Since 2.0.1 each line a subagent
  produced led with `↳` and its name, cut to sixteen characters — and the name was repeated on all
  of them. A subagent's tools usually come as one long unbroken run, so on a phone half of every
  row was the same label and the command it was there to show had shrunk to `Bash: "cd /h…`;
  fifteen rows of one subagent's work told you its name fifteen times and almost nothing else. Now
  the first line of a run carries the name and the lines under it keep only the `↳`
  (`↳ 💻 Bash: "cd /home/user/…"`), so the width goes to the command. The name comes back wherever
  it is needed to tell lines apart: when the owner changes — the main agent, or another subagent
  running in parallel — and at the top of every new tool message, since the line it would refer
  to may have scrolled away. Every platform gets this, not only the web UI: in the chat apps, where a
  long line wraps instead of being cut, the label alone was enough to push a line onto a second row.

## [2.2.1] - 2026-10-10

### Fixed

- **An agy turn that replied is no longer reported as failed because of an error it already got
  past.** agy's end-of-turn `result` describes the whole conversation, not the turn — its turn
  count, duration and token usage are running totals, and its status follows suit: once a
  conversation has had one API error, even one agy retried successfully four seconds later, every
  later turn in it ends `status: ERROR` with that same error, restarted process or not. The
  gateway believed it, so on 2026-10-10 a scheduled run delivered its full report and was then
  marked ❌ (its schedule recorded as failed), and every turn in that topic afterwards got the
  same ❌ under a normal reply. The gateway now reads the stream instead: an ERROR result fails the
  turn only when the turn did not end in the agent's own reply — when its last output was an
  error step, a tool, or nothing. A turn that hit an error and then replied gets one ⚠️ line
  saying so; a turn where agy is only repeating an older error gets a line in the log and nothing
  in the chat. Real failures — retries exhausted, a run cut off mid-tool, nothing written — still
  end in ❌ with agy's reason.

## [2.2.0] - 2026-10-10

### Added

- **The web UI shows the whole tool command, folded until you ask for it.** A tool bubble's line
  carried the first 40 characters of a command on every platform (`tools.previewLimit`), which on
  a phone keeps a run of tools one line each — and also cut almost every command before the part
  that told two of them apart: a dozen rows of `cd /home/user/workspace/tools/report...`. The
  web UI now receives up to 2000 characters per line and does the cutting itself, at the edge of
  the bubble, so a wide screen shows as much as fits and the ✓ and duration at the end of a line
  stay in view. Click a row to read it in full, and again to fold it; **Show all** under the bubble
  opens every row, including those the agent adds after it is pressed, and stays put while the
  bubble is still being edited. Commands are also shown verbatim now — a `*.ts` or a `foo_bar`
  in one was being read as markdown emphasis. Chat apps are unchanged: they show the text as sent,
  so there the short preview is still the right one.

## [2.1.0] - 2026-10-10

### Changed

- **A message sent while the agent is working no longer stops it.** Until now every message that
  arrived mid-turn cancelled the turn and started it again with the new input, so "also check the
  docs" cost a half-finished test run, and the only way to add something without losing the work
  was to wait. It now goes where Claude Code's own CLI puts what you type while it works: to the
  agent, which reads it at its next natural point — after the command it is running, before its
  next step — and answers it in the same reply. Probed on 2026-10-10 with a message sent six
  seconds into a thirty-second foreground command: claude (another `session/prompt`, which Claude
  Code queues and absorbs at the tool boundary) and codex (`_session/steering`, codex's
  `turn/steer`) both let the command finish and answered both requests in one reply. opencode
  rejects a second prompt over ACP and agy runs it as a separate turn, so on those two the message
  waits and is sent as soon as the turn ends — still without stopping anything. Slash commands
  always wait for the turn to end, since a command only runs at the start of a message. `/stop` is
  now the one way to stop a turn, and also the way out of a question whose options all fit badly,
  which used to be "type anything". The frozen `inbound.interruptOnNewMessage` switch is gone.

## [2.0.1] - 2026-10-10

### Changed

- **The README is an introduction again, and the manual moved to `docs/`.** At 680 lines it described
  every feature in full, so what a newcomer needs — what this is, what it looks like, how to install
  it — sat above forty screens of `/effort` levels and SSO claims. It now holds that, a screenshot
  of the web UI taken from a real Claude Code turn, the smallest working config, and an index. Each
  feature's description moved to its own page under `docs/` with its wording kept, and the Chinese
  to the same name under `docs/zh-CN/`. Three statements that had gone stale were corrected on the way: the web
  UI's topics are in a sidebar, not a row across the top (since 1.14.0); a daemon restart no longer
  empties the page, because the browser keeps its own copy of each topic (since 1.21.0); and the
  Chinese description of topic naming, which still said the name was chosen after the first answer,
  now matches the English — it is asked for as the turn starts.

### Fixed

- **A subagent's tool calls no longer pass for the main agent's.** When Claude Code hands work to a
  subagent, every tool call the subagent makes arrives tagged with the call that spawned it, but the
  gateway ignored the tag and drew those calls exactly like the main agent's own — so a background
  subagent's half-hour of fetching and backtesting read as the main agent doing eighty things it
  never did, in the same bubble. Its lines now lead with `↳` and the subagent's name, the short
  description the main agent gave the job (`↳ 回测按分红选股的收益与回撤 · 💻 Bash: "python3 …"`),
  which also tells two parallel subagents apart. The bubble for the spawning call itself now waits
  for that description and shows it, where it used to show whichever argument streamed in first —
  typically `{"subagent_type":"general-purpose"}`, which named nothing. A subagent's own narration
  stays out of the reply as before: the adapter keeps it internal, and the main agent's account of
  what the subagent found is what you read. Only the `claude` harness reports attribution; the
  others are unchanged.

## [2.0.0] - 2026-10-10

### Changed

- **The project is now talkcode, and every name it answers to changed with it.** It began as a fork
  of [l0ng-ai/agent-anywhere](https://github.com/l0ng-ai/agent-anywhere) and kept that project's
  npm package name, `agent-anywhere-cli`, which belongs to the upstream maintainer: the npm badge
  and the `npm install -g agent-anywhere-cli` line in this README installed his 0.3.x, not this.
  He asked for a distinct name, and a new package name under the old project name would only have
  moved the confusion, so everything was renamed in one step:
  - the command, `agent-anywhere` → `talkcode` — and with it every reverse command an agent runs
    (`talkcode send-file`, `talkcode help`, …);
  - the config directory, `~/.config/agent-anywhere` → `~/.config/talkcode`, and the auto-created
    agent workspaces, `~/.agent-anywhere/agents/<id>` → `~/.talkcode/agents/<id>`;
  - the environment variables, `AGENT_ANYWHERE_*` → `TALKCODE_*`;
  - the package, `agent-anywhere-cli` → `talkcode`, so the release asset is `talkcode-X.Y.Z.tgz`
    and a global install lives at `$(npm root -g)/talkcode`;
  - the bundled skill and the MCP server, both now `talkcode`, which is also the name of the
    skill's link in each harness's skill directory;
  - the repository, now noir017/talkcode ([noir017/fleetherd](https://github.com/noir017/fleetherd)
    since 3.0.0). Releases up to
    1.40.0 stay attached to `noir017/agent-anywhere`, which also still carries the branches of
    the pull requests open against upstream.

  **Nothing reads the old names** — no fallback to the old config directory, no alias for the old
  command, no `AGENT_ANYWHERE_*` honoured. There was one deployment, and its image's start script
  moves it across once; anything else has to move by hand: `mv ~/.config/agent-anywhere
  ~/.config/talkcode`, fix any absolute path inside `config.yaml` that names the old directory
  (the web UI terminal's `socket:` is the usual one), delete the stale `agent-anywhere` links in
  `~/.claude/skills` and `~/.agents/skills`, and `npm uninstall -g agent-anywhere-cli`. The two
  packages no longer share a command name, so installing talkcode does not displace the old one.
- **Installation is from the GitHub Release tarball.** talkcode is not on npm; the README now says
  so and installs `talkcode-X.Y.Z.tgz` by URL.

### Removed

- **The npm publish workflow.** It was fenced to the upstream repository and never ran here, and
  there is no npm package to publish to.

## [1.40.0] - 2026-10-09

### Changed

- **Nothing of the gateway's goes into the agent's prompt any more.** Every session used to open
  with a `<system-reminder>` in front of your first message — "Your replies reach the user
  automatically — just answer normally", the `send-file` command, and a pointer to
  `agent-anywhere help`. It had already been cut down from thirteen lines, but any text the gateway
  puts there tells the model what kind of job this is before it has read the job, and no wording
  avoids that. It is gone, and so are the two other places the gateway spoke to the agent in its own
  voice. A scheduled prompt no longer arrives prefixed with `[⏰ scheduled task …]`: it is the
  prompt the agent registered, sent as written, and the notice in your chat still says it ran. An
  attachment the agent has to open is now `[Attachment name: path (mime)]`, without "use the Read
  tool to view it when needed" — an instruction on how to work, naming a tool agy does not have.
  OpenCode and dsh are no longer told about `ask` up front; their models find it through the skill
  below, or ask in plain text.

### Added

- **`send_file` and `schedule` are native tools.** What the reminder used to teach now reaches the
  agent the way any capability does: every ACP session — Claude Code, Codex, OpenCode — is handed a
  small MCP server, `agent-anywhere mcp`, and the two tools sit in its tool list (Claude Code shows
  `mcp__chat__send_file`). They are the CLI commands behind a different door: the same validation,
  the same socket and session token, the same answers. Only these two, because a tool's definition is
  context paid on every request — on Claude Code these two measure about 1,030 input tokens
  (cached), where the reminder was about 80: one is the thing a text reply cannot carry, the other
  the thing an agent gets wrong unless it knows — asked for "every morning at 8", it reaches for its
  own scheduler, which dies with its process. Codex keeps MCP tools behind its own tool search, so
  it tends to find the same commands through the skill instead; the result is the same.
- **The bundled skill is linked for you.** The rest of the CLI — other chats, history, replies,
  edits, threads, button questions, voice transcripts — is found through `skill/SKILL.md`, which
  the daemon now symlinks where each configured harness that has been run on the machine reads
  skills: `~/.claude/skills` for Claude Code, `~/.agents/skills` for Codex and OpenCode,
  `~/.gemini/config/skills` for Antigravity. Each was checked by asking the model what it could
  see — Antigravity, for one, does not read the directory its own help names. The link points into the installed
  package, so the skill appears only where the daemon runs and is always the running version's own.
  Antigravity gets the skill but not the tools: it has no per-session way to add them, and the
  gateway will not edit its global MCP config. A real `agent-anywhere` directory already in one of
  those places — from `npx skills add`, say — is left alone with a warning; delete it to get the
  linked one. `AGENT_ANYWHERE_NO_SKILL_LINK=1` turns linking off.

## [1.39.0] - 2026-10-09

### Added

- **The web UI shows what you are about to send, and lets you take any of it back.** Until now an
  attachment in the composer was its file name and nothing else. You could not check a pasted
  screenshot before it went, and you could only get rid of one pasted by mistake by sending it,
  because switching topics keeps the draft along with its files. Now a picture appears as a
  thumbnail that opens full-screen when tapped, and every attachment, picture or not, has a × that
  removes it from the message. On a phone the × is a 44px target.

  The thumbnail is a `data:` URL rather than an object URL. The page's CSP has `img-src 'self'
  data:`, so a `blob:` URL would be refused and every thumbnail would show as a broken frame. Each
  chip is built once per file and then moved. A thumbnail's URL is the whole file again in base64,
  and rebuilding every chip on each paste would re-parse and re-decode every screenshot already
  attached. A picture the browser cannot decode (HEIC outside Safari) keeps its name and loses the
  broken frame. In the transcript, your sent message still shows its attachments as names. The
  page does not keep the bytes once they are sent, for the reason a failed message cannot be retried
  after a reload.

## [1.38.0] - 2026-10-08

### Added

- **The web UI shows the agent's live status above the composer.** One line: agent, model and
  effort; a context meter with tokens used; the session's cost; for claude, when the prompt cache
  expires; for agy, its quota pools with time to refill. The footer appended to each reply has the
  stable part of this, but only once per reply. The strip stays current between replies, which is
  when you decide whether to send the next message before the cache goes cold. Tap the strip to
  see the details: it wraps, and agy's pools that the current model is not using appear, dimmed.
  Fields a harness does not report are left out, not shown as zero. On a phone the token counts
  are hidden until the strip is tapped.

  Nothing is polled. The daemon pushes a status only when something it already handles changes it:
  an ACP `usage_update`, a frame from agy's status line, the end of a turn. Repeats are dropped and
  each topic gets at most one update every 2 seconds. Conversations on other platforms do none of
  this work. The browser counts down from absolute times with a timer that runs twice a minute,
  and only while a countdown is on screen and the tab is visible. Status events are not numbered
  and are not kept in the reconnect backlog, so a long turn cannot push the messages a reconnect
  needs out of it.

  claude's cache expiry is read from Claude Code's own session transcript, once per finished model
  cycle. That is the only source: headless Claude Code (which is how claude-agent-acp runs it)
  never runs a `statusLine` command. On 2.1.291 a whole turn produced zero calls. ACP does not carry
  the cache's 5-minute/1-hour TTL either. The transcript is Claude Code's private format, so if it
  changes, the strip loses its cache segment and shows nothing wrong. `doctor` reports whether each
  claude agent's transcript directory exists.

### Changed

- **No sender name reaches the agent anymore, in any conversation.** Messages from groups and
  threads used to arrive as `[<name>] text`, so that an agent could tell speakers apart. That
  never applied here: `access.allowFrom` admits one person, so the name only put their own
  handle at the start of every turn. It also reached further than intended. The prefix was
  skipped only for conversations of kind `direct`, and a Telegram private chat with topics
  enabled reports `thread`, so ordinary DMs carried the name too, as did a one-person Lark topic
  group. A quoted reply now reads `(replying to: "…")` without the quoted author, for the same
  reason. Group chats themselves still work exactly as before. Only the names are gone.

### Fixed

- **agy's status line is now set up on a machine where agy was first used after the daemon
  started.** The daemon points agy's `statusLine` at its own script, but it used to do that only at
  startup, and it skips any home where agy has never run. On a new machine the container starts the
  daemon before anyone logs agy in, so every agy turn reported no context usage until the next
  restart. The check now runs again before each agy process is started.

## [1.37.0] - 2026-10-08

### Added

- **Web UI topics can be starred.** A ☆ sits beside each topic's `×`. A starred topic is never
  removed to make room (see below), survives "Clear all topics" (the button reads "Clear unstarred
  topics" while any are starred), and is listed first in the sidebar. Its transcript cache, draft
  and terminal window survive the sweep on the page as well. The `×` still deletes a starred topic,
  and its confirmation says the topic is starred. The star is saved in the topic file only when it
  is set, so existing files are unchanged.

### Changed

- **A full web UI topic list now makes room instead of refusing.** The list holds 64 topics. The
  65th used to be refused, on the grounds that removing a topic leaves its agent session behind.
  On 2026-10-08 that limit was reached after two weeks of normal use, and `+` silently stopped
  working: the server answered `409 Conflict` and the page ignored it. Scheduled tasks that open a
  new topic per run had been falling back to posting into the chat for the same reason. Now the
  topic that has been quiet longest is removed first, and the log names it with its id and title,
  because that line is the only remaining way to find the session it leaves behind (in
  `conversations.json`, exactly as after a `×`). A topic is skipped if removing it would break
  something: a turn is running, a question is waiting for an answer, an agent process is still
  resident, a terminal is attached, or a scheduled task that can still run posts into it. Starred
  topics are always skipped.

### Fixed

- **The web UI says why a new topic could not be opened.** A refused `+` now shows the daemon's
  own explanation ("every one of the 64 topics is starred or in use; unstar or delete one before
  opening another"), and the daemon logs the refusal. Before, the page dropped the error and the
  daemon logged nothing, so the only trace was a 409 in the browser's network panel.

## [1.36.3] - 2026-10-06

### Fixed

- **cc no longer reports "hung" while Claude Code is retrying a failing API.** On 2026-10-06 the
  API gateway first left a request hanging for five minutes, then answered `500` and a run of
  `503`s. Claude Code kept retrying the whole time, but said nothing over ACP, so after ten
  minutes the turn failed with "sent no update for 600000ms; treating it as hung" and the agent
  process was killed. claude-agent-acp does report every retry, as a typed failure record, but
  only to a client that asks for those records when it connects, and the gateway never asked. It
  now asks, for the `claude` harness only. A retrying turn stays alive, and the chat gets one
  notice per cause (`⚠️ cc: Retrying Claude, attempt 2 of 10.`), not one per attempt. If the
  retries run out, the turn fails with the provider's own error text instead of a guess about a
  hang. Asking for the records also changes how the adapter reports a failed turn: it now ends
  the turn normally and puts the failure in metadata. The gateway reads that, so a failed turn is
  still reported as failed. A background task's failure, which the adapter used to write into the
  agent's own text, is posted as a notice. Failures the adapter replays from a resumed session's
  history are logged and not posted, since they are old news.

## [1.36.2] - 2026-10-03

### Fixed

- **agy's `/model` list now shows models added since the daemon started.** The list was read
  from `agy models` once, when the daemon started, on the assumption that it only changes when
  agy is upgraded. It does not: Google serves it, and on 2026-10-03 an agy binary that had not
  changed since 09-29 offered Claude Opus 5.5 while a daemon started on 09-29 still showed the
  older list, and `/model claude-opus-5-5-medium` answered "No model matches". Only a restart
  fixed it. Every `/model` now asks `agy models` again (about a second and a half, while the
  typing indicator is on) before answering. If that run fails or comes back empty, the previous
  list is kept, so a brief network failure does not turn into "this harness offers no model
  selector". The same refresh also recovers a startup fetch that failed, which used to leave
  `/model` broken until a restart.

## [1.36.1] - 2026-09-30

### Fixed

- **`/usage` and `/context` no longer interrupt a running turn.** Both were passed to the agent
  like any other message, so with `interruptOnNewMessage` on (the default) asking how much a turn
  had cost cancelled it. On cc that meant a Bash call running the test suite was killed so that
  Claude Code could answer `/usage` locally in under 50 ms, and the work then sat stopped until
  someone noticed and typed "继续". While a turn is running, or a message is still inside its merge
  window, the gateway now answers these itself, on every harness that would otherwise have been
  sent them (claude, codex, gemini, custom): `/context` with the same numbers the footer uses, and
  `/usage` with the context, the session's cumulative cost as of the last finished turn (claude
  reports it; codex does not, and the reply says so) and how long the turn has run. The reply ends
  with a line saying it is the gateway's snapshot and that sending the command again once the turn
  ends gets the agent's own, fuller answer. An idle conversation still gets the agent's own answer.
- **A command typed while the agent has a question on screen is no longer taken as the answer.**
  Sending `/usage` while cc waited on a button question used to file the literal text "/usage"
  away as the reply to that question. A command from the registered menu is now treated as a
  command, so the question stays on screen for its real answer. Text that merely starts with a
  slash, like a path, still answers the question.

## [1.36.0] - 2026-09-30

### Changed

- **A topic keeps the agent it started with.** Naming another agent (`/oc …`, or `/oc` alone) in
  a topic whose agent already has a session used to switch the topic over in place. That was
  unused — none of the 335 conversations on the live deployment had ever held two agents'
  sessions — and what it produced was a topic whose tag, header and history named one agent while
  another answered it with none of that context. It is now refused, and the refusal is a handover
  note: the answering agent's session id and working directory, in code spans so a tap copies
  them. To carry the work on with another agent, open a new topic with that agent's command and
  give it the id; it can read the earlier conversation off disk itself (a Claude Code session id
  is the transcript's file name). A topic with no session yet — a new one, one whose first turn
  never got a session started, or one `/new` has just cleared — still takes whichever agent you
  name. The menu entries now read "Use claude" rather than "Switch to claude".

### Added

- **Scheduled tasks.** Asked for "every morning at 8, …" or "in half an hour, run the backup", an
  agent now registers a task the gateway keeps, in `<configDir>/schedules.json`. The harnesses have
  schedulers of their own, but those live in the harness process, which the gateway reclaims after
  an idle hour and restarts on every upgrade, so a daily job set up that way was gone by lunchtime.
  There are three kinds. A prompt in a **fixed session** is a turn in the conversation it was
  registered from, answered by that conversation's agent, so context builds up and you can follow
  up in place; it lives 24 hours and is then marked expired. A prompt in a **new session** starts a
  fresh session every run, in a new topic where the platform can open one (web UI, Telegram
  forums, Discord), and has no time limit. A **bash** task is run by the gateway itself, and its
  exit code, duration and the end of its output are posted, with the full log attached when it is
  long. Output can go to any chat the gateway has answered in, on any platform. A run the gateway
  missed by less than an hour, because it was restarting, is made once when it comes back; an
  older one is recorded as missed. A run that comes due while the previous one is still going is
  skipped. A scheduled turn never cuts off what you are in the middle of: it waits behind the
  running turn and behind your queued messages. Every change posts a card with the task's details,
  written by the gateway, not retold by the agent, so what you read is what will run. `/setting`
  gains a **⏰ Scheduled tasks** button listing every task with its next and last run, with pause,
  resume and a two-tap delete; `/setting schedule pause|resume|delete|run <id>` does the same where
  there are no buttons. The harness schedulers are left enabled, because the gateway does not edit
  an agent's toolbox; the help page tells the agent which one survives.
- **The agent's instructions load on demand: `agent-anywhere help <topic>`.** The hint injected
  into a session's first turn gains one line. It points at `agent-anywhere help` and names the
  three things an agent could not guess the gateway does: scheduled tasks, posting to other chats,
  and chat history. Each help page prints its commands, rendered from the command catalog so they
  cannot drift, and its rules. A command now has to name the page it is documented on. This is the
  skill pattern done in the CLI, because every harness here has a shell and not all of them load
  skills. MCP tools would have been the opposite: only Claude Code defers their definitions, and
  opencode, codex and agy would carry every schema in every request. Tested 2026-09-30 against a
  throwaway daemon: asked in plain words to run a command in two minutes, Claude Code read
  `agent-anywhere help`, then `help schedule`, then registered the task correctly, told nothing
  beyond the pointer line. `help <command>` still shows one command's flags, and `--help` still
  lists everything.
- **`agent-anywhere channels`, and `--channel` that can name another platform.** An agent could
  post to another chat only on the platform it was answering on: an address alone cannot say
  which platform it is on, so every `--channel` went to the caller's own instance, and an agent
  answering on the web UI had no way to reach Telegram. A target can now carry its instance —
  `tg:5865716608/8068`, `web:main/21316953` — and `channels` lists every chat and topic the gateway
  has answered in, in exactly that form: chat roots first, then the most recent topics, with their
  titles and agents, filterable by platform or text. The list comes from `conversations.json`
  because most platforms cannot enumerate a bot's chats (the Telegram Bot API has no call for it),
  which is also why it only holds places someone has actually talked to the bot in. The store now
  records each conversation's lane and last use for this; records from before the upgrade are read
  off their keys until their next turn writes both. An unqualified `--channel` means exactly what it
  did, including ids that contain a colon.

## [1.35.0] - 2026-09-29

### Changed

- **Web UI: coming back to a topic puts you where you were reading.** Switching topics used to
  land every transcript at the bottom, so reading back through a long answer, checking another
  topic, and returning meant finding the place again by hand. The page now remembers the message
  at the top of the screen when you leave, and how far it was scrolled, and puts you back on it.
  That is a message, not a scroll offset, because on a long topic the transcript comes back from a
  200-message cache and the sync then adds older messages above it: in Chromium, on a
  250-message topic, the same message comes back to within a pixel after both the cache and the
  sync. A topic you left at the bottom still comes back at the bottom, with whatever arrived while
  you were away on screen. Once you have scrolled a topic that is still loading, the sync that
  finishes it no longer pulls you back. The position is kept in memory only, so a reload still
  opens at the bottom.

### Fixed

- **Web UI: each topic has its own composer.** One text box served every topic, so a half-written
  prompt followed you into the next topic. So did its attachments, and a screenshot pasted in one
  conversation went out with the next message sent in another. Text, caret position and
  attachments now belong to the topic they were typed in. The text is also saved in the browser,
  so a reload keeps it. It is saved when you switch topics, send, or put the page in the
  background, never on each keystroke. Attachments stay in memory, for the same reason a failed
  message cannot be retried after a reload. A draft over 64 KB stays in memory too, so it cannot
  fill the browser's storage. Deleting a topic, or clearing all of them, throws its draft away.
  Neither change costs anything measurable: switching between two empty composers touches no
  storage and no DOM, and in Chromium a switch into a 250-message topic took 88.6–92.6 ms
  afterwards, against 84.6–90.7 ms before, which is within run-to-run noise.

## [1.34.2] - 2026-09-29

### Fixed

- **A failed turn no longer throws away the answer it had already written.** Reply text is sent
  when its segment completes, at the next tool call or when the turn ends, so the part after the
  last tool, which is usually the conclusion, sits in a buffer until the very end. When a turn
  failed, the gateway posted `❌ This turn failed` and dropped that buffer. On 2026-09-29 a web-UI
  conversation lost a complete 613-character answer this way: the model finished at 10:21, and at
  10:31 the only thing the page gained was the ❌. A failed turn now sends what it has first, with
  no footer (like an interrupted one), and then the failure. This applies to every failure, not
  only timeouts.
- **Claude Code turns no longer hang for ten minutes when the message is answered inside a
  background report.** When a background task finishes, Claude Code starts a turn of its own to
  report it. A message sent during that turn gets folded in and answered there. But
  claude-agent-acp files that turn's result as Claude Code's own work, so the message's request
  never completes (upstream issue #1145, still open and unfixed in 0.84.0). The answer arrived,
  then the conversation sat on "running" until the silence watchdog failed it as hung. Most
  occurrences went unnoticed because sending another message cancels the stuck turn; this one
  surfaced because the user waited. The adapter still reports the origin of each result, so a
  turn that sees a background cycle end and then 30 seconds of silence now ends normally. It
  sends no cancel, so a message that was only queued behind that cycle is not cut short: if its
  reply comes later than that, it still arrives, as a background update. And a turn now ends only
  on its own prompt's completion, so the late completion the adapter delivers at the next message
  cannot end that next turn early.

## [1.34.1] - 2026-09-26

### Fixed

- **A long reply is cut between blocks, not wherever the message ran out.** A reply longer than
  the platform's limit went out as several messages, cut at the last line break that fit — so a
  4,632-character Telegram reply split its closing list of four questions into 1–2 at the bottom of
  one message and 3–4 at the top of the next. The section heading and half the list scrolled out of
  sight, and it read as if part of the reply had gone missing; the agent, asked about it, then
  guessed "truncated", although every character had been delivered. A cut now prefers a blank line
  or the line before a heading, as long as the message stays at least three quarters full, and
  never leaves a heading or a bold-only title line as a message's last line. Replaying that reply,
  the second message now starts at the heading with all four questions under it, in the same number
  of messages. Over the 308 long replies on the operator's machine, cuts inside a list fell from 110
  to 67 at QQ's 1000-char limit, and titles stranded at the bottom from 29 to 6, for 0.6 % more
  messages; at Telegram's limit the count did not change. A continuation also no longer opens with
  the newline it was cut at.

## [1.34.0] - 2026-09-25

### Added

- **Voice messages.** A voice note — or an audio file sent without a caption, or a recording from
  the web UI's new 🎤 button — is transcribed and shown in the chat as a `🎙️ Voice transcript` card
  with ✅ Send / ✖ Cancel before anything reaches the agent. Send hands the words on as if they had
  been typed; the agent is not told they were spoken, because the person who spoke has just read
  and approved them. Typing instead of tapping replaces the transcript, `/stop` and `/new` call it
  off, and an untouched card expires after 30 minutes — each of which the card then says, so
  scrolling back always shows which messages came from a voice and whether they were sent.
  `voice.confirm: false` (or `/setting voice off`, live) sends each transcript on at once, still
  posting the labelled card first; that is meant for once recognition has earned trust, which is
  why confirmation is the default. Audio with a caption is left alone — "trim this" plus an mp3 is
  an instruction about a file — and without a `voice:` block nothing changes. The transcriber is any
  Gemini `generateContent` endpoint; verified against newapi's google-ai-studio channels with real
  Telegram, Chromium WebM and Chromium MP4 recordings. Its latency there is erratic rather than slow
  (the same six-second note took 1.3 s on one call and 65 s on another), so a stalled attempt is
  abandoned and retried instead of waited out, and a 503 "high demand" is retried too.
- **`agent-anywhere voice-log`** lists the conversation's recent transcripts — what was heard, what
  became of it, and the saved audio file — for the turn where a message reads like a mishearing.
  Every transcription is also logged to `<configDir>/voice-log.jsonl` (0600). It is deliberately not
  advertised in the agent's prompt; `--help` and the bundled skill document it.

### Fixed

- **A voice note with no caption no longer puts the whole recording into the prompt as base64.**
  When a message had no text, the adapter's own `content` was used instead — and adapters build that
  by serializing the message's elements, so for a Telegram voice note it was
  `<audio src="data:audio/opus;base64,…"/>`. A 25 KB voice note reached the agent as 34,000
  characters of base64, above the attachment line that already pointed at the saved file. The
  fallback now applies only to a message with neither text nor attachments.

## [1.33.2] - 2026-09-24

### Fixed

- **An agent reporting back on background work shows as running, and `/stop` stops it.** Claude
  Code ends its turn once it has put a long job in the background, and when the job finishes it
  picks up again on its own — that is the `⏱ background update` message. None of it held the typing
  indicator, which is what every "running" signal is read from, so on the web UI a conversation
  running minutes of deploy commands showed a topic marked idle, no "running" label and no Stop
  button. `/stop` typed by hand answered "Nothing is running here" under tool bubbles that were
  still appearing, because from the daemon's side no turn was open. A background update now holds
  the indicator from its first output until it is sealed. `/stop` sends the harness a cancel even
  with no turn open (claude-agent-acp interrupts that work too; checked against a live session,
  which answered the next message normally), marks the tool it was running ✗, and answers
  `⏹ Stopped the background work`. While the agent is only waiting on a background process, the
  topic stays idle and `/stop` still says nothing is running: no model call is in progress, so there
  is nothing for a stop to reach, and the background job is not touched.
- **A background update's footer names the model and effort again.** It read `cc · 429k / 1M (43%)`
  directly under a reply footed `cc · 429k / 1M (43%) · opus-5-5 · high`. The harness reports both
  once, when the session starts, and only a turn was being told them — so a background update fell
  back to config, which for the `claude` harness names no model at all.

## [1.33.1] - 2026-09-23

### Fixed

- **An agy conversation left on agy's default model names that model in the footer again.** The
  footer took agy's model from the `init` event agy opens every session with, and until agy 1.2
  that event named the model even when nobody had chosen one. On agy 1.2.9 it names one only when
  `--model=` asked for it — so every conversation on agy's default showed its context numbers and
  no model, and the `/model` menu could not mark which one was current. agy still reports its
  default to the status line, so the model now comes from there, respelled as the id `agy models`
  lists (`Claude Sonnet 4.6 (Thinking)` becomes `claude-sonnet-4-6`) so it reads the same as a
  model picked from the menu.
- **agy's context numbers describe the turn they are printed under.** agy refreshes the snapshot
  it hands its status line only after a reply is done — measured at ~260ms after the turn ended —
  and the footer read it the moment the turn ended, so it always showed the count from one step
  earlier: `0` on a conversation's first turn. The runtime now waits for that refresh, for at most
  1.5 seconds.

### Changed

- **agy's status line reports straight to the daemon, over a pipe, instead of through files.** The
  shim the daemon installs as agy's `statusLine` used to write one JSON file per conversation for
  the daemon to read back, and none was ever deleted (39 had piled up on the machine that prompted
  this). It now writes each snapshot to a fourth descriptor the daemon opens when it starts agy,
  which agy passes on to the shim. Each snapshot therefore reaches exactly the agy process it came
  from, and the daemon can wait for the next one — which is what the fix above needed. The old
  directory is removed on startup. agy does not document that it passes the descriptor on (1.2.9
  does), so if a later release stops, the daemon says so in its log once rather than letting the
  footer quietly lose its numbers. Under an agy you start yourself, the shim only draws the status
  line, as before.

## [1.33.0] - 2026-09-23

### Added

- **`/kill` ends the agent's process and keeps the conversation.** `/stop` asks the agent to stop,
  and an agent stuck inside a tool call never answers — until now the only command that could
  still end it was `/new`, which also threw away everything you were trying to keep. `/kill`
  ends the process the way the idle timeout already does: the next message starts a fresh one
  that reloads the session and carries on. Mid-turn it stops the turn first and drops anything
  queued behind it, so the queue cannot start the agent straight back up. An agent that cannot
  reload its session (its harness does not offer `session/load`, or no session id has been
  recorded for it yet) is left running and says so, rather than quietly turning `/kill` into
  `/new`.
- **The web UI has buttons for both.** Beside the topic's title, a power button — shown while an
  agent process is up, the same moment the sidebar dot is lit — sends `/kill`; beside Send, a
  **Stop** button — shown while a reply is running — sends `/stop`. They send the command exactly
  as typing it would, so it appears in the transcript with its answer, and a half-written message
  in the composer stays where it is.

## [1.32.0] - 2026-09-23

### Added

- **`/effort` shows and changes how hard the agent thinks, from the chat.** On claude, codex and
  opencode: `/effort` alone opens a menu of the levels with the current one marked (a line of text
  on LINE, QQ and the other platforms that cannot edit buttons), and `/effort high` — or any
  unique start of one, `/effort x` for `xhigh` — switches it for the conversation from the next
  message on. No turn is spent: all three expose the level as the same ACP config option that the
  footer already reads (checked against each on 2026-09-23), so the gateway sets it directly.

  The levels belong to the model, not the harness, so they change with `/model` and a model can
  have none. opencode offers them only for models with reasoning variants; codex only for models
  in the installed codex-cli's own catalog — `gpt-6-luna` is missing from 0.155.1's and present in
  0.156.1's. In those cases `/effort` names the model and what would change it rather than a bare
  "not supported". A `/model` keeps your level where the new model offers it and leaves it alone
  where it does not.

  The choice survives the agent being stopped for idleness, and that took work: claude and codex
  both come back from a reload at their default level, not the one you left them on, so the
  gateway sets it again each time the agent restarts. It ends with `/new` or a restart of the
  daemon itself (so, in a container, with every upgrade), like a `/model` choice.
  agy has no such setting — its thinking variants are separate models, chosen with `/model` — and
  now says so directly instead of starting a one-shot `agy` process to print "not adjustable".

## [1.31.2] - 2026-09-23

### Fixed

- **Claude turns work when the daemon uses the global Claude Code binary.** The daemon strips
  inherited Claude session markers before starting an agent, but that also removed
  `CLAUDE_CODE_EXECUTABLE`, the path needed after the SDK's bundled binary was removed. Keep
  that one variable while continuing to strip the markers that trigger nested-session rejection.

## [1.31.1] - 2026-09-23

### Fixed

- **A web UI topic stops showing amber once you have written into it.** `/cc` offers a
  directory menu; typing `hello` instead of tapping one got an answer, yet the topic kept pulsing
  "awaiting you" indefinitely. Amber meant "a message here still carries buttons", and an ignored
  menu is never retired — its buttons stay, and stay clickable, which is right; the dot claiming
  the topic was blocked on you was not. Your own message now ends every wait that was on screen.
  A real question loses nothing by this: text sent while one is pending is taken as its answer,
  and a question asked after your message marks the topic again.

## [1.31.0] - 2026-09-23

### Fixed

- **The web UI no longer asks for the password after every update.** Sessions lived only in the
  daemon's memory, and in a container every release is a restart, so each upgrade signed
  everyone out. They now persist beside the topic list in `webui-sessions-<id>.json` (`0600`).
  The file holds an HMAC of each session id keyed by the configured `token`, not the ids
  themselves, so reading it does not sign anyone in — and changing `token` is now the way to
  log every browser out. Separately, the cookie's own one-week `Max-Age` is renewed whenever
  the page loads: the server already slid the session on every use, but the browser still
  dropped the cookie a week after login however often the tab was used.

## [1.30.0] - 2026-09-23

### Added

- **The footer shows the reasoning effort beside the model.** `cc · 18k / 1M (2%) · opus-5-5 ·
  high`. Effort changes what a reply costs and how long it takes as much as the model does, and
  until now the only way to learn which level a session was on was to ask it. The level is the
  one the harness reports, not one the config claims, so a `/effort` mid-session shows up on the
  next reply. It is on by default as a new `effort` entry in `display.footer.fields`; a config
  that lists its fields explicitly keeps exactly the line it had, and gets it by adding `effort`.

  Claude, Codex and OpenCode all report it (checked against each on 2026-09-23). They name the
  option differently (`effort`, `reasoning_effort`) but file it under the same ACP category,
  `thought_level`, which is what the footer reads. The segment is left out rather than guessed in
  three cases: OpenCode on a model without reasoning variants, which offers no level at all; a
  harness sitting at `default`, which names no level and would only look like one; and agy, which
  has no such setting (`agy -p=/effort` answers "not adjustable") and puts it in the model name
  instead, e.g. `Claude Sonnet 4.6 (Thinking)`.

## [1.29.0] - 2026-09-23

### Fixed

- **Claude model requests use a current Claude Code runtime.** The Claude ACP adapter bundles its
  own Claude Code binary; upgrading the global `claude` command does not update that runtime. The
  adapter now bundles Claude Code 2.1.280, required by current models.

## [1.28.0] - 2026-09-22

### Added

- **The web UI shows a picture the agent sent, instead of only naming it.** A screenshot arrived
  as a link called `shot.png`, and looking at it meant downloading it, finding it in a folder and
  opening it somewhere else — three steps to see something the agent had just produced *so that
  you would look at it*. Images now draw in the bubble, capped so a 4K screenshot does not push
  the rest of the transcript off the fold, and tapping one fills the screen. Not a new tab:
  installed as an app there is no tab bar to come back from, so leaving the app would have been
  the same friction in a different shape. The download link stays underneath — it is still the
  only route onto disk, and it is what a picture whose file has since been evicted degrades to.

  This bends the rule that every published file leaves the daemon as `application/octet-stream;
  attachment`, which exists so an agent-sent `.html` cannot render on the origin holding the
  session cookie. The exception is a closed list of raster formats decided in one place
  (`inlineImageType`), read by both the page and the server so they cannot disagree about the
  same file. SVG is deliberately not in it — it is XML with `<script>` in it that a browser runs
  as a document, the one image format that is also code — and neither is PDF. What makes trusting
  the extension safe is `nosniff`, which pins a file merely *named* `.png` to the type we
  declared: it renders as a broken image rather than as a document. Inline responses also carry
  `default-src 'none'; sandbox`, for the browser that ignores the other two headers.

  Your own uploads are still shown as named chips rather than thumbnails. They are base64 in the
  request body and never stored, which is the same reason a failed message cannot be retried
  after a reload.

## [1.27.0] - 2026-09-22

### Changed

- **The web UI's topic dot says what the topic is doing, rather than whether a turn is open.**
  Two states were being painted as something they are not. A question on screen kept the running
  blue, because the turn it belongs to *is* still open and still typing — so the one row on the
  sidebar that needed you to look at it looked exactly like the one grinding through a build. And
  a topic whose turn had ended went grey immediately, alongside every topic from last week, even
  though its agent was still resident with the whole conversation in memory and would answer the
  next message instantly.

  So the dot is now about the agent rather than about the turn: grey when nothing is resident,
  dim blue when a child is up and idle, blue and pulsing while a turn runs, amber and pulsing
  while a question is waiting on you. The header follows the same order and says "awaiting you"
  where it used to say "running", because during an ask both are true and only one of them is
  worth the space.

  The waiting state is derived in the page's own room rather than asked of the daemon, since it
  already holds the fact — every ask, elicitation round and menu arrives as a message with
  buttons and is retired by stripping them. Residency is a new lookup the daemon hands to
  adapters that can show it (`useLivenessLookup`, the same seam as the directory label), answered
  from the same `reclaimState` the idle sweeper consults, so the sidebar and the sweeper cannot
  disagree about what is running. That one is polled, and it is the only polled thing in the
  module: everything that turns it on already announces the list, and nothing announces it going
  off — an idle reclaim fires on a timer in a conversation nobody is touching, and a child that
  crashed is quieter still.

## [1.26.0] - 2026-09-21

### Added

- **The terminal is a window now, one per topic, and the switcher says which topics have one.**
  The pane was a mode: opening it swapped the transcript, leaving it tore the iframe down, and a
  topic switch dragged the single pane along behind you. Every one of those is wrong once you
  keep a terminal around for more than a minute — going back to the chat to read something meant
  hanging up on whatever was running, and there was nowhere on the page that said a terminal
  existed at all.

  So the pane grew a title bar with two controls that mean deliberately different things.
  **Minimize** hides the window and does nothing else: the iframe stays mounted and its
  WebSocket stays up, so coming back is a repaint rather than a reconnect and a redraw.
  **Close** ends the session, after a confirmation, and is a server round trip rather than a
  teardown — because dropping an iframe only hangs up on a shell that carries on without us.
  Windows are keyed by topic and outlive a switch, which is not a convenience: a single window
  following whichever topic is on screen would hang up on the one being left, and that alone
  would make the new marker meaningless, since at most one topic could ever be lit.

  The marker is fed by the daemon counting the terminal WebSockets it is proxying — a thing it
  already had in its hands, and the most it can honestly know. It says *a page is attached to
  this topic's terminal*, which is not the same claim as *a shell is alive over there*: close
  every tab and every marker goes out while the sessions carry on. Asking the far side the
  stronger question would mean teaching this process what is behind the socket, which is the one
  thing `terminal-proxy.ts` exists to avoid.

- **`terminal.endCommand`, so the close button can exist at all.** A session survives a dropped
  connection only because the operator's wrapper is `tmux new -A`; ttyd itself SIGHUPs its child.
  Undoing that is therefore *their* arrangement to describe, so it is configuration — an argv
  array with `{topic}` substituted, run through `execFile` with no shell, which is what makes a
  browser-supplied id an argument rather than syntax. Where no command is configured the window
  has no close button rather than one that cannot work, and the route answers 501 rather than
  pretending. Hard-coding `tmux kill-session` here instead would have traded "works with any
  backend" for "works with the one we guessed".

## [1.25.0] - 2026-09-21

### Added

- **Single sign-on for the web UI: the proxy in front can be the door.** The page's login was one
  shared secret — no name on it, no expiry, and no way to revoke it for one person while leaving
  it working for another. That is the right size of lock for a loopback bind and the wrong one for
  a page published to the internet, which is where this one increasingly is. A new `sso:` block
  points the daemon at an identity-aware proxy's public keys: Cloudflare Access and Teleport's
  Application Service both authenticate a *person* — SSO, MFA, an access list maintained where the
  operator maintains everything else — and state the result in an RS256 JWT. The daemon verifies
  that signature and lets the named person in. One module covers both providers because they
  differ only in a header name, a JWKS URL and which claim holds the person.

  `from` is a required field and not an optional hardening step, which is the design decision
  worth recording. The signature is already what makes a forged header useless; the CIDR
  allowlist is what keeps a mistake in `jwksUrl`, `issuer`, `audience` or `allow` from being
  fatal — the same belt-and-braces the IPC socket gets with both 0600 and a token. It costs one
  line of YAML and turns "my verification must be perfect" into "and you must also be the proxy".
  For the same reason nothing that decides *who* gets in has a default: a permissive `audience`
  would accept a token the provider minted for some other application of the same tenant.

  `sso.password: false` then closes the shared-secret door, and the page renders a gate with no
  field in it — under SSO there is no secret that works, so a password box turns "your session
  with the identity provider expired" into "that is not the right token" and sends the operator
  looking for a credential instead of signing in again. `doctor` now fetches the JWKS and reports
  how many keys it found, because a URL with a typo in it fails closed at 3am on a phone rather
  than at the terminal where it was written.

### Changed

- **The web UI and the terminal pane now say who may frame them** (`frame-ancestors 'self'`, plus
  `X-Frame-Options` on the proxied terminal responses). This was survivable while the only
  credential was a `SameSite=Strict` cookie the daemon sets itself — a third-party frame simply
  got the login page. Under SSO the admitting cookie belongs to the proxy in front and its
  attributes are not this code's to choose, so a live terminal could otherwise be framed and
  clicked on from another site.
- **The terminal pane's handshake checks its `Origin` before its identity, and whether a topic
  exists only after it.** Admission can now cost a key fetch, and making a cross-origin handshake
  wait for one before being told no was a slower refusal for no reason — while answering "no such
  topic" *before* admission would have been an existence oracle for topic ids that did not exist
  before. The set of handshakes that succeed is unchanged.

## [1.24.0] - 2026-09-21

### Added

- **A raw terminal in the web UI, for any coding-agent CLI at all.** Turned on, the chat header
  grows a `>_` button that swaps the transcript and composer for a real shell on the machine the
  daemon runs on — so a CLI with no ACP adapter, or one that only exists as a full-screen TUI, is
  now reachable from the same page as everything else. Each topic gets its own terminal.

  It could not have been built by tapping the agent, which is the thing worth recording here:
  neither runtime has raw terminal output to offer. Both spawn their child over plain pipes and
  read line-delimited JSON, a line that does not parse is *dropped*, and the ACP handshake
  declares `terminal: false`. So the pane is a second, parallel thing rather than a view onto the
  first — which is exactly why it works with any CLI, and also why nothing in it reaches the
  conversation: no transcript, no reverse CLI, no topic history.

  The daemon implements none of it. It proxies, behind the same session cookie, to a `ttyd` the
  operator runs on a unix socket, and embeds ttyd's page in a same-origin iframe. Writing it here
  instead would have meant a native PTY binding — node-pty publishes no Linux prebuilds at all,
  so every Linux install would suddenly need a compiler — plus xterm.js, a WebSocket server,
  scrollback, resize, reconnect and a mobile key bar. ttyd is 1.3 MB of static binary that already
  does all of that, with CJK and IME handling this page would otherwise have to re-earn. **The
  feature adds no dependency to this package.** Off by default: it moves the login token from
  guarding a conversation with an agent to guarding a shell, which is the same ceiling by a much
  shorter path. See the web UI section of the README for the ttyd invocation, and note that the
  wrapper wants `tmux new -A` around it — without something holding the session, ttyd forks a
  fresh process per connection and SIGHUPs it on disconnect, so switching apps on a phone would
  kill whatever was running.

  The gate this needed is not the one already there. A WebSocket upgrade never reaches the request
  handler, so the `OPEN`/`GUARDED` route tables, the session check and the origin check do not
  apply to it at all — a route added by editing those tables would be wide open while looking
  protected. The upgrade path therefore redoes all of it by hand, and is stricter in one place: a
  handshake is exempt from the same-origin policy and carries cookies whatever `SameSite` says, so
  there the `Origin` check is the only lock rather than the second one, and a request that names
  no origin is refused rather than waved through as it is elsewhere. The `?arg=` that selects the
  topic is a browser string that reaches an exec, so it is checked against the topic store before
  ttyd sees it and again by a pattern in the wrapper.

## [1.23.0] - 2026-09-21

### Changed

- **Enter sends again on a desktop; on a phone it still writes a newline.** 1.22.0 made Enter a
  newline at every screen width, and the half of that which was right is the phone: held upright
  there is no Shift key to hold down, so Enter-to-send does not make a multi-line prompt awkward,
  it makes one impossible to type. Neither half of that argument survives a keyboard, where
  Shift-Enter is right there and every other chat app on the screen sends on Enter — so what the
  one-behaviour-everywhere rule actually bought was the phone's problem paid for on a desktop
  that never had it. The layout already knows which of the two it is, so the composer now asks it:
  under the narrow-screen breakpoint Enter writes a newline, above it Enter sends and Shift-Enter
  writes the newline. It is read per keypress, so rotating a phone or dragging a window changes it
  with the layout. Ctrl/Cmd-Enter still sends on both.

### Fixed

- **Opening a topic from the local cache now says it is still waiting.** The transcript comes back
  out of the browser's cache instantly, which is the point of it — but the daemon's own sync is
  still a second or two away, and everything said in that topic while you were reading another one
  arrives in one frame with nothing in between having suggested more was coming. The existing
  placeholders could not answer this: they stand in for a transcript that is not there, and this
  one is. So a cached transcript is now followed by a line saying what is still outstanding, at
  the bottom where the missing messages are going to land, and it goes away when the sync arrives.
  It is deliberately a line about the room rather than another message-shaped placeholder: most
  syncs add nothing, and a placeholder would have promised one.

## [1.22.0] - 2026-09-20

### Added

- **The web UI can be installed as an app.** Chrome, Edge and Safari will now offer "install" or "add to home screen" rather than a bookmark, and what opens is a standalone window with no URL bar, its own launcher icon, and the status bar drawn in the app's own colour instead of framing it in white. The daemon serves a web app manifest and an icon — a `>_` prompt, which is what is on the other end — from three new routes alongside the page.

  Two decisions inside it are worth stating. There is **no service worker**, and one should not be added to make this work: Chrome dropped that requirement because the check was only ever a proxy for "has an offline story" and sites defeated it with empty fetch handlers, and a worker here would mean caching the app shell — which is served `no-store` precisely so that an upgrade cannot leave a stale copy behind. And the three routes are reachable **without signing in**, because a browser fetches them while deciding whether the site is installable, which is before anyone has signed in; a 401 there is indistinguishable from "not installable", with nothing in the UI to say so. They carry the configured title and a drawing, and the title is already in the `<title>` of the equally-open page.

  Every URL in the manifest is relative, so a daemon mounted under a sub-path by a reverse proxy still installs to the right place.

### Changed

- **Enter in the web UI's composer writes a newline; Ctrl/Cmd-Enter sends.** This is the inverse
  of the chat-app convention and is deliberate. The composer is most often reached from a phone,
  where there is no Shift key to hold down — Enter-to-send did not make a multi-line message
  awkward there, it made one impossible to type. What gets written into this box is prompts,
  which run to several lines more often than chat messages do, and losing a half-composed one to
  a stray Enter is the more expensive of the two mistakes. The shortcut is the same at every
  screen width rather than a narrow-screen special case: a send key that changes under you when
  the window is resized is worse than either choice on its own. The Send button's tooltip names
  the shortcut, since the keystroke is no longer the one people arrive expecting.

### Fixed

- **The web UI's drawer toggle is big enough to hit with a thumb.** On a narrow screen the `☰` in
  the chat header is the only way back to the topic list, and it was drawn at the desktop icon
  size — a 26×21 target, well under what every mobile interface guideline asks for. It is now a
  44px square with a larger glyph, and the header's vertical padding gives way to it, so the title
  bar goes from 42px to 49px rather than to 56.

## [1.21.0] - 2026-09-20

### Added

- **The web UI keeps its own copy of the conversation, so a restart no longer empties the page.** The daemon's transcript is memory and stays that way; what changed is that the browser now writes down what it has seen, in IndexedDB — one record per topic, a rotating 200 messages and 512KB each, 24 topics, evicted least-recently-written-first. Two things follow from it. A topic paints from the last visit before its stream has answered, which on a slow link is the difference between reading and waiting. And when the daemon comes back, the messages from before it went away stay on screen above a divider saying where they came from, instead of the room going blank under an apology.

  The part that makes this safe is not the storage, it is the key. Message ids are counted per process and start again at `w1`, so a restarted daemon hands out ids a cached transcript is already using — the first reply after a restart really is `w1` again. A sync therefore now carries an `epoch`, the daemon's generation, and the page keys every message by `<epoch>:<id>`. Cached messages from an older generation are *history*: they keep their place, no reconcile drops them, and their buttons are stripped, because the process that would answer them is gone and the id they name now means a different message. Cached messages from the CURRENT generation produce exactly the keys the sync produces, so the ordinary path reuses every node and writes no DOM at all — the cache is a head start, not a second source of truth. A browser with no IndexedDB (a private window, an old engine) loses the cache and nothing else.

- **A message typed in the web UI is on screen before the request leaves, and stays there if the request fails.** It used to be drawn only when the daemon echoed it back, so there was a visibly empty transcript for the length of the round trip — and on a POST that failed after its retries the text was simply gone: cleared out of the composer, never in the conversation, nowhere left to copy it from. The bubble is now local first: dimmed while the request is in flight, taken over by the echo when it arrives (the same DOM node, claimed by the send nonce, so nothing re-runs the fade-in or moves the scroll), and on failure edged red with **Retry / Copy / Discard** under it. Retry re-posts the original nonce, which the server already dedupes, so retrying something that actually landed cannot double it. A failed message survives a reload; its Retry does not, because the body it would re-send carries attachments as base64 and that does not belong in a transcript cache — the restored bubble offers Copy rather than pretending it can re-send files it no longer has.

### Fixed

- **The web UI's message cache no longer fills up with the same message.** Every streaming edit arrives as an upsert of one id, and the old per-topic cache appended each one instead of replacing it, so a single long answer could occupy most of the 40 slots a topic had.

## [1.20.0] - 2026-09-20

### Changed

- **The `codex` harness is no longer bundled, and now points at a different adapter.** Two changes that only make sense together. The adapter moved from Zed's `@zed-industries/codex-acp`, deprecated upstream, to `@agentclientprotocol/codex-acp`; and it stopped being a dependency of this package, so it is installed alongside the daemon the way `opencode` and `dsh` already are. The packaging half is the reason the migration is not free: the new adapter declares `@openai/codex` as an ordinary dependency, whose platform binary is ~284 MB unpacked, and nothing justifies putting that inside every `npm i -g agent-anywhere-cli` for a harness most installs never configure — particularly when the operator who *does* configure it has already installed and logged into the codex CLI by hand. Net effect for everyone not using codex: this package is 209 MB smaller. For everyone using it: one `npm i -g @agentclientprotocol/codex-acp`, which `doctor` now names when the command is missing.

  The old adapter was worth leaving behind on its own merits. Probed side by side against the same gateway: it advertised 6 commands to the new one's 42, reported no model list at all (so `/model` had only a stale selector two model generations old), had no equivalent of `/usage`, `/skills` or `/mcp`, and prefixed its first answer with `Model metadata for <model> not found. Defaulting to fallback metadata` — not on stderr, but inside the agent's message text, which is to say in the user's chat bubble.

### Added

- **`/usage`, `/compact`, `/mcp` and `/review` now work on codex, and `/context` and `/model` are answered for it.** The generic command table had nothing at all under `codex`, deliberately, because the adapter of the day could not be probed and a guessed native name is worse than an honest "unsupported". The new one can be, so the entries are a capture rather than a guess: `/usage` translates to codex's `status`, the rest keep their names, and `/context` and `/model` are answered by the gateway itself from `usage_update` and the session's `model` config option. Two holes remain and stay honest — `/doctor`, which codex has never had, and `/init`, which it *did* have until the new adapter dropped it.

  One asymmetry is worth knowing before you go looking for it: codex exposes reasoning effort as part of the model id (`gpt-5.6-terra[high]`), but only in a list the `/model` menu does not read, and feeding a suffixed id back is rejected outright. Effort is a `model_reasoning_effort` line in codex's own `config.toml`, and it has to sit above the first `[table]` header or TOML quietly makes it that table's key.

- **`/skills` lists codex's skills.** It read nothing for codex before, because the per-harness directory table had no entry for it and an absent entry degrades to an empty catalogue. The four directories now scanned were established by planting a uniquely-named marker skill under each candidate inside an isolated `HOME` and reading the adapter's own command list back — it publishes every skill as `$name` — rather than by assuming codex looks where claude looks. It does not: a marker under `~/.claude/skills` was ignored, while `.codex/skills` and `.agents/skills`, each at both the home and the project level, all came back.

  `.agents/skills` is the one that would have been missed by analogy and the one that carries the actual content. On the machine this was built for, `~/.codex/skills` holds only codex's six bundled skills — which this feature excludes on principle, since "the skills I installed" is what `/skills` answers — and all 25 real ones live in `~/.agents/skills`, the cross-vendor location the agy harness already scanned. A codex entry naming only the `.codex` paths would have reported an empty catalogue on a machine that visibly has skills, which is the confidently-wrong answer this feature was written to avoid rather than a smaller version of the right one.

### Fixed

- **The web UI shows your own message exactly as you typed it.** It used to run the operator's text through the same markdown renderer as the agent's, which is wrong for the one text on that page whose exact characters matter: what you send is a prompt, and the echo above the compose box is where you check what the agent actually received. Rendering hid the difference, and did it most visibly on numbered lists — "1. … 2. …" with a line in between that markdown does not read as a list item came back as "1. … 1. …", because the interruption ends the first list and the second one renumbers from the top. Your side is now escaped and shown verbatim, with its line breaks intact. Every other platform in the gateway already behaved this way; the web UI is the only one that renders its own inbound, so it was the only one that could disagree with the user about what they had sent.

- **A numbered list that resumes after an interruption keeps counting in the web UI.** The same renumbering, on the agent's side of the conversation, where it is not fixable by refusing to render: a numbered list broken by a paragraph, a code block or an indentation change is two `<ol>`s to any markdown parser, and the second one started at 1 regardless of what the agent wrote. It now carries `start`, so the numbers on screen are the numbers in the text.

## [1.19.0] - 2026-09-20

### Added

- **The web UI's sidebar can forget every topic at once.** A restart leaves the switcher full of rows that open onto nothing (see below), and deleting a dozen of those one `×` at a time is not a feature. *Clear all topics* sits in a footer under the list rather than beside the `+` in the header, because it is a misclick away from throwing every room away and a one-character icon next to "new topic" is not where that belongs. It confirms, then sweeps the list and lands in the fresh topic that replaced it, dropping the page's own per-topic caches and read marks with it — a cache left behind would repaint messages for ids the daemon has forgotten. What it deliberately does *not* do, exactly like the per-topic `×` it repeats, is end the agent sessions: their bindings in `conversations.json` outlive the rows. It clears a list.

### Fixed

- **A web UI topic from before the last restart opened onto nothing, and said nothing about it.** The topic list is a file and the transcript is memory, so a restart turns every older topic into a row that opens onto a blank panel — and a blank panel rendered faithfully is indistinguishable from a page that failed to load. That is how it was reported: the sidebar has history in it, clicking through shows nothing, and the event stream can be watched arriving with the transcript genuinely empty. Keeping transcripts across restarts is a different feature with different questions attached; what was wrong here was the silence. A sync for a room that holds no messages and whose last activity predates the running daemon now says so, and the page answers with a line explaining that transcripts are kept in memory only and that the agent still has its context — so the conversation reads as one that can be carried on rather than one that was lost.

## [1.18.1] - 2026-09-19

### Fixed

- **Entering a topic in the web UI went blank, then snapped the whole conversation into place.** Two things were wrong and they compounded. Nothing was shown while the first sync was in flight, so the panel was simply empty for however long the network took; and when the sync landed it emptied `#log` and rebuilt every message from scratch — which destroyed the scroll container along with its position, so even a topic already painted from the local cache flashed through blank on its way to looking identical. The transcript is now reconciled by id: a message that did not change is left alone (the paint writes nothing when the markup it builds matches what is already there), one that moved is moved rather than re-created, and only what the server no longer has is removed. In the gap before the first sync the panel holds message-shaped placeholders instead of nothing, so the real conversation replaces something of the same shape rather than appearing out of an empty box. New messages fade in over 180ms; both the fade and the placeholders' breathing are dropped under `prefers-reduced-motion`.

  A resync after a dropped connection no longer yanks the reader to the bottom either — which was invisible before only because the rebuild had already thrown their position away. Opening a topic still lands at the bottom, that being the one case where it is what you want.

## [1.18.0] - 2026-09-19

### Fixed

- **A question the agent asked with "select all that apply" could only be answered with one option.** The wire shape for a multi-select question was parsed correctly — `type: 'array'`, options under `items.anyOf` — and then collected with the ordinary one-tap question and sent back as a single-element array, so the model asked for several answers and was told one. The round is now a stateful bubble: every option carries its own checkbox, a tap toggles it and repaints the row, and a Done button sitting one index past the options resolves with everything ticked, in the order the agent listed them rather than the order they were tapped. Done with nothing ticked says so and leaves the question up — there is no answer to give, and doing nothing at all reads as the bot ignoring the tap. Because all of that rests on repainting buttons that are already posted, it happens only where the platform can replace them (Discord, Telegram, Slack, Lark, the web UI); on LINE and QQ the round stays one tap and the message says why, pointing at typing, which genuinely carries several answers since a typed reply travels under the question's own free-text field and the harness prefers it over the enum.

- **In the web UI, a button stayed greyed out for a second and a half after every click.** The page disables a button the moment it is pressed and re-enables it only when the message repaints, and message edits are deliberately held so a streaming reply is not re-broadcast on every flush. Those two are fine apart and wrong together: an edit carrying buttons is never streaming progress but always the acknowledgement of a tap — a menu page turn, a question being retired, a multi-select tick — so it is now sent at once. On a multi-select, where ticking and unticking land on the same button, holding it was not a delay but a broken control.

## [1.17.1] - 2026-09-19

### Fixed

- **A double quote in anything the web UI put inside an HTML attribute broke the element it was in.** The page's escaping helper set `textContent` and read `innerHTML` back, which escapes `<`, `>` and `&` — right for element content, and one character short for the inside of a double-quoted attribute, which is the other thing it was used for. A directory name containing a quote (legal on every filesystem this runs on) ended the new topic row's `title=` early and spilled the rest of the path into the tag; the same held for a slash command's description in the autocomplete. The helper now escapes the quote as well. Not a way in — everything it renders is the operator's own paths and their own command list, and agent output goes through `web-markdown.ts`, which never builds a tag from it at all.

## [1.17.0] - 2026-09-19

### Added

- **The web UI takes an image straight off the clipboard.** Ctrl-V (⌘-V) of a screenshot attaches it to the message being composed, which is the fastest way there is to show an agent what you are looking at — the alternative was saving the screenshot to a file first so the picker had something to point at. Every engine names a pasted screenshot `image.png`, so each paste is renamed `pasted-1.png`, `pasted-2.jpeg` as it is taken: two identical names would otherwise reach the agent as two attachments it cannot tell apart. The listener is on the document rather than on the textarea, because the composer is not focused after clicking a topic or a button and a paste that reaches nothing looks like a broken feature. A paste carrying no file is left alone, so pasting text into the composer still works the ordinary way.

- **Each topic in the web UI's sidebar says which directory it is working in.** A row carried only a title, so several topics open on different projects were told apart by remembering which was which. The row now has a second line with the project directory's name, and the full path on its tooltip — two checkouts of one project share a last segment. Deliberately not a copy kept beside the title: the daemon owns the answer and `/cd` moves it, so the adapter is handed a *lookup* (`PlatformAdapter.useWorkdirLookup`, optional and implemented only here — a chat platform has nowhere to put this) and asks per render, memoised for a few seconds because the list is rebuilt on every message. A directory changed with `/cd` is on the sidebar within seconds, and a topic that has never run still shows the root its agent would start in.

### Changed

- **Your own messages in the web UI now sit on a tinted panel instead of behind a hairline rule.** A 2px border and a 10px indent were all that separated the two sides of the conversation, and scanning back through a long transcript for where your own question ended and the answer began was harder than it should be. Own messages get a cool-tinted background; the agent's side stays flat on the page background. Only one side is marked deliberately — marking both would move the problem rather than solve it — and the quote rail and code blocks inside the panel are lifted a step so they do not disappear into the tint.

## [1.16.0] - 2026-09-19

### Changed

- **Agent questions (`ask`) wait up to 1 hour, post a 30-minute reminder notice, and reclaim the resident process upon timing out.**
  - The previous 10-minute timeout caused questions to close prematurely if the operator stepped away, while an indefinite wait would tie up hundreds of megabytes of resident agent memory indefinitely.
  - Clarifying questions now remain open for 1 hour by default (matching `session.idleTimeoutMs`). If unanswered after 30 minutes, an intermediate reminder notice is automatically posted to the channel.
  - When the 1-hour window expires without a response, buttons are retired, the question is marked timed out, and the resident agent child process is reclaimed cleanly. When the user eventually responds, the conversation is automatically rehydrated from stored session state (via ACP `session/load` or agy `--conversation`) and their answer is processed as normal.

- **Repository metadata and README links now point at this fork rather than at the repository it came from.**
  - `repository`, `homepage` and `bugs` in `package.json` still named the upstream repo, so `npm bugs` opened their tracker and the npm page linked to their code. The README badge rendered *their* CI status, and the `npx skills add` one-liner installed *their* skill rather than the one in this tree — the four references a reader is most likely to act on all pointed at a different project. All now point here.
  - Both READMEs credit the origin in their License section. `LICENSE` is unchanged and still carries the upstream copyright notice, which is what MIT asks for and what covers this tree too.

## [1.15.1] - 2026-09-19

### Fixed

- **The web UI showed an empty page while its event stream was working perfectly.**
  - Opening the UI at its own address — no `?t=` on the URL, which is how anyone reaches it the first time — rendered nothing at all: no messages, no topic list, no title. The stream was connected and the `sync` event was arriving; the browser was throwing it away.
  - The stale-sync guard added alongside the 1.15.0 message cache compared the event's topic against the client's own, but a first visit has no topic yet — the server is the one that picks it, precisely because the client named none. Comparing against the empty string discarded the only `sync` that visit was ever going to receive, and the page had no second chance to ask. The guard now only fires once the client is actually on a topic, so the server's choice is accepted and written into the URL for the reload after it.

### Changed

- **The web UI is usable on a phone held upright.**
  - It was laid out for a desktop and only conceded a narrow screen the sidebar's position. On a portrait handset the composer sat under the collapsing URL bar, tapping it zoomed the page in and left it there, the Send row hid behind the home indicator, and the topic drawer covered the chat with nothing but the one button it obscured to dismiss it.
  - Below 640px the sidebar is now a fixed drawer sized to the screen with a backdrop that closes it, viewport heights are stated in `dvh` so the composer stays where the browser chrome actually ends, the composer and token fields are 16px because Safari zooms in below that and never zooms back out, the Send row clears the home indicator via `env(safe-area-inset-bottom)`, and the input is no longer focused on open — the keyboard took half the screen before anything had been read.

## [1.15.0] - 2026-09-19

### Added

- **Topics in the web UI can be deleted directly from the sidebar.**
  - An inline delete button (`×`) appears on hover next to each topic in the sidebar. Clicking it prompts for confirmation, then removes the topic from persistent storage, cleans up the room's in-memory state, and broadcasts the updated topic list to all connected clients.
  - Deleting the currently active topic automatically navigates to the next available topic in the list, or mints a new one if none remain, ensuring the client is never stranded in an invalid room.
  - The HTTP server guards topic deletion with session authentication and CSRF origin verification, supporting both `POST /api/topics/delete` and `DELETE /api/topics`.

### Changed

- **Web UI scrollbars match the dark theme.**
  - Custom scrollbar styles (`scrollbar-color`, `scrollbar-width: thin`, and `::-webkit-scrollbar` with subtle dark thumb and transparent track) eliminate the jarring contrast between default bright system scrollbars and the pitch-black background across all browsers.
  - `color-scheme: dark` is declared on `:root` to ensure native system controls and browser-level overlays default to dark mode.

- **Topic switching is instant via client-side LRU message caching.**
  - Switching topics previously incurred a noticeable delay while the client tore down its event stream, initiated a new HTTP connection, and waited for the server's compressed `sync` event.
  - The browser now maintains a bounded LRU cache (capped at 10 recent topics and 40 messages each, synchronized to `sessionStorage`) of recent message history. When switching to a cached topic, its messages and status render in 0ms, followed by an immediate background stream reconnect that seamlessly reconciles any newer messages from the server.

## [1.14.0] - 2026-09-18

### Changed

- **The web UI switches to a collapsible left sidebar, distinguishes running from finished topics, and badges unread messages.**
  - Topic navigation moves from the top header bar to a dedicated left sidebar (`#sidebar`) displayed as a vertical list. The sidebar can be collapsed to maximize chat space using `◀` and re-opened via `☰` from the chat header, remembering the user's preference in `localStorage`.
  - Active turns are visually distinct from finished sessions: topics running an agent turn show a bright pulsing status indicator and highlighted title, while finished/idle topics show greyed-out titles and muted status dots.
  - Topic entries in the sidebar badge unread message counts in real-time. Background topics increment unread counts as messages arrive and clear as soon as the user selects the topic.


## [1.13.0] - 2026-09-18

### Added

- **The web UI has topics, and they work the way a Telegram forum topic does.** A row of names
  across the top switches between parallel conversations; each has its own agent session and its
  own context, and each names itself from what it turned out to be about. `+` opens one, the agent
  can open one for itself with `agent-anywhere create-thread`, and write into one with
  `--channel main/<topic id>`.

  A topic is a LANE on the one channel rather than a channel of its own, and the difference is the
  naming: `retitleLane` refuses any address with no lane, so `capabilities.renameThread` can only
  ever be true for a lane. A channel-per-topic design would have given the same conversation
  separation and left the automatic naming permanently inert.

  The `kind` stays `direct` even though a lane is set, which looks wrong and is not. `shouldRespond`
  answers a DM at step 3 and only reaches its mention requirement at step 6; a `kind: 'thread'`
  message that is not a DM, has no active session yet and carries no @ falls through to that step —
  and `chat.requireMention` defaults to true, so the FIRST message in every new topic would have
  been dropped without a word. A DM that has lanes is a shape the gateway already knows: a Telegram
  DM topic is exactly this.

  The topic list is persisted next to the daemon's own state, and that is not cosmetic: losing it
  would leave every one of those conversations still bound and still resumable in
  `conversations.json` under `<instance>#main#<topic id>`, and unreachable because nothing knew the
  ids any more.

  **Upgrading resets the web UI's existing conversation, once.** Its key was `<instance>#main#`
  with no lane; a topic makes it `<instance>#main#<id>`, so the old one is no longer looked up. It
  is one platform, one version old, and a migration shim for a shape published a day earlier costs
  more than starting the conversation again.

- **The web UI is usable on a weak, high-latency link.** Three changes, and together they took a
  thirty-second streamed answer from 13 updates and ~2.6 KB to 3 updates and ~600 bytes:

  Replies are announced when they settle rather than on every flush. Each streaming flush
  re-renders the whole message, so announcing all of them sent the same growing body over and over.
  The settle window is 1500ms *because* `EXPERIENCE.stream.flushIntervalMs` is 1200ms — anything
  below that expires between every pair of edits, announcing each one separately and saving
  nothing. Any non-edit event flushes what is held first, so a tool bubble's final state still
  arrives above the text that followed it.

  A dropped stream resumes. Every event now carries a sequence number as the SSE `id:` field and
  each topic keeps a backlog, so `EventSource`'s own reconnect is answered with the handful of
  events that were missed instead of the entire conversation — which is what every network blip
  used to cost.

  Everything on the wire is compressed, the event stream included. That one has a trap in it: a
  gzip stream buffers until told otherwise, so each event is followed by an explicit
  `Z_SYNC_FLUSH`; without it the page receives nothing until the connection closes, which reads
  exactly like a hung daemon. The test that pins it hangs rather than failing an assertion if the
  flush goes away.

  Sends carry a nonce, so the page can retry one that timed out without risking a double post. The
  daemon's own inbound dedup cannot cover this — it keys on a message id, and a retry mints a fresh
  one.

### Fixed

- **`agent-anywhere create-thread` tells you the thread it just made.** It never has, on any
  platform: the daemon returned the adapter's `{address}` verbatim while the CLI reads
  `data.threadId`, so the command printed an empty id and the help line under it read "send into
  this thread by passing `--channel`" with nothing after it. The daemon now answers in the shape
  the protocol declares, formatting the address the same way `--channel` parses it back — a bare
  channel where a thread is a channel of its own, `<channel>/<lane>` where it is a lane — so the
  help line is true wherever it is printed. Found while making that command do something real on
  the web UI, where it opens a topic.


## [1.12.0] - 2026-09-18

### Added

- **A built-in web UI, so the gateway is usable with no chat platform at all.** Every way into this
  daemon so far needed a bot registered somewhere first — an account, a token, a console, and in
  three cases a public callback URL. `type: webui` needs a port and a password. The daemon serves a
  plain dark chat page itself; you open it, type the token once, and get the same conversation every
  other platform gets: streaming in-place edits, tool bubbles, lifecycle reactions, the `/model`,
  `/cd` and `/setting` button menus, `ask` questions, and attachments in both directions.

  It is deliberately not a Satori adapter. `satori-core.ts` assembles a platform around a `Bot` —
  resolve one, call `bot.sendMessage`, normalise a `Session` — and here the daemon owns both ends of
  the conversation; forced through the profile seam, every method would be a stub around state the
  module holds anyway. So it implements `PlatformAdapter` directly and `platform-factory.ts`
  dispatches it before `PROFILES`, which is typed `Record<Exclude<PlatformType, 'webui'>, …>` so the
  next Satori platform still fails to compile until it is listed. The cost of leaving that seam is
  that everything `satori-core` did for free has to be done again — the `chat.channels` allowlist,
  the `[in]` log line, `measureRendered`, and typed outbound failures — and each is re-implemented
  with a comment naming it, because the failure mode of forgetting one is silence rather than an
  error. `src/platform/webui/README.md` lists all of them.

  The page is one conversation: no sidebar, no room list, no threads, `/new` to start over. Markdown
  is rendered server-side by a new converter alongside the other seven (`web-markdown.ts`), and that
  converter is the repo's only XSS boundary — what it renders is agent output, which carries the
  bytes of every file the agent read, so it escapes every character before building a tag and passes
  no raw HTML through, ever. Transport is server-sent events rather than a WebSocket: Node ships no
  WebSocket server, the browser ships `EventSource`, and the only thing given up is client→server
  streaming, which nothing wanted.

  Security, stated plainly because the defaults are deliberate. `host` is `0.0.0.0`, because a
  gateway for reaching your agent from elsewhere is not useful bound to loopback — which is safe
  only because `token` is mandatory. There is no TLS; put a reverse proxy in front before this
  crosses a network you do not control (and turn its response buffering off, or server-sent events
  arrive all at once at the end of the turn). The secret is compared with `timingSafeEqual` and
  rate-limited to five guesses a minute per source; sessions are `HttpOnly; SameSite=Strict` cookies
  held in memory. Files the agent sends are reachable only through an opaque token and always served
  `attachment` + `nosniff` as `application/octet-stream`, so an agent-sent `.html` can never render
  on this origin. Uploads become `data:` URLs — the shape `adapter-telegram` already produces, so
  they travel the attachment pipeline's existing branch and its SSRF guard has nothing to act on.
  `doctor` gained a check for the three ways this ends up configured but dead: a port already held,
  a non-loopback bind, and an `access.allowFrom` that does not list `<instance id>:owner` — the last
  of which otherwise presents as a page that accepts your messages and never answers one.

### Fixed

- **A conversation on a platform that cannot rename anything no longer pays for a title it will
  throw away.** `nameConversation` summarised a topic name with a model call and only then asked
  `retitleLane` whether the rename could happen — and `retitleLane` refuses both a platform without
  `capabilities.renameThread` and any address with no lane. So QQ, LINE, WeCom and DingTalk, which
  declare no rename at all, and every plain channel on the four platforms that do, spent one
  title-summarising call per new conversation on a string nothing ever read. The capability check now
  happens before the call rather than after it. `retitleLane` still re-checks both conditions itself,
  because `/title` owes the user a sentence naming which one fired, and the two answers send them
  looking in different places.


## [1.11.2] - 2026-09-17

### Fixed

- **Telegram images reach the agent.** Every inbound photo, document and voice note was dropped, and
  almost silently: the log carried one `TypeError: Invalid URL … input: '/photos/file_10.jpg'` and
  the agent simply received a message with no attachment. Two upstream packages disagree, each
  reasonable alone — `adapter-telegram` asks for a file by its API-relative path against an
  `endpoint` carrying the bot token, and `@satorijs/core`'s `http/file` listener runs `new URL()` on
  whatever it is handed. `plugin-http` emits that listener *before* it resolves the path, so satori
  sees `/photos/…`, throws, and the adapter turns the throw into an image element with no `src` at
  all. Not fixable by upgrading: those are the current releases of both (checked 2026-09-17).

  A listener prepended to the same event resolves relative paths first, so satori's own only ever
  sees the absolute URLs it was written for. It is pinned by a contract test that reproduces the
  upstream bug itself, so the day upstream guards that call, the test fails and this workaround can
  be deleted.

  Fixing that exposed the layer behind it. adapter-telegram does not return a link — it downloads the
  file with the bot token and inlines it as `data:<mime>;base64,…`, a shape the attachment pipeline
  had never actually been handed, because nothing had ever got that far. The downloader now returns
  such bytes directly (the SSRF guard has nothing to act on — no host, no DNS, no request — so only
  the size cap applies, and it is enforced), and the ingest names the file from its mime instead of
  the last `/`-separated chunk of the URL, which for one of these is a slice of base64. The failure
  lines quote a truncated form too: quoting a `data:` URL back would paste the entire image into the
  prompt as base64, through the error path, past every size limit meant to prevent exactly that.

## [1.11.1] - 2026-09-17

### Fixed

- **A rate-limited opencode no longer reads as a hung agent.** Reported 2026-09-17: every `oc` turn
  sat at "typing" for ten minutes and then failed with `agent "oc" sent no update for 600000ms;
  treating it as hung and aborting this turn`. The agent was not hung — opencode's free model pool
  was rate-limiting it and opencode was retrying internally, reporting that neither over ACP nor on
  its stderr (which the daemon already forwards; `grep -c "Rate limit" daemon.log` → 0). The only
  record on the machine was opencode's own log file, and the daemon's ACP session id appears in it
  verbatim, so one conversation's errors can be picked out of a log shared by all of them.

  A turn now asks that log. While it runs, each distinct reason is announced once as its own message
  (`⚠️ oc hit an error and is retrying: AI_APICallError: Rate limit exceeded…`), so a ten-minute wait
  explains itself in the first minute instead of at the end. If it does time out, the reason is
  appended to the failure message — read *before* the subprocess is reaped, since disposing it
  destroys the session id the lookup needs.

  Deliberately does not end the turn early: a logged error means something went wrong, not that the
  turn is lost, and opencode often retries and wins. Nothing is guessed either — a moved log, a
  renamed field or an unparsable line yields no reason and the message stays exactly what it was.
  Only opencode has a probe; claude rejects the prompt with its own reason already, and agy speaks
  no ACP. The seam (`daemon/harness-log.ts`) is per-harness so the next silent one is a table entry.

## [1.11.0] - 2026-09-17

### Added

- **agy gets its skills back, and they were never really the problem.** The harness was launched with
  `--disable-slash-commands` because a slash in a stream-json session can kill it — and that is true,
  but of eleven names, not of every `/`. Re-probed on agy 1.2.0: a skill slash expands and answers
  normally, an unrecognised one reaches the model as plain text, and only the commands agy's own CLI
  intercepts are fatal (`status:ERROR` and process exit 2, which takes the conversation's child and
  every turn queued behind it). Those eleven are exactly what `agy -p /help` lists, so the flag is
  gone and the names are kept out of the session by name instead. Typing `/some-skill do the thing`
  on agy now does what it does on claude.

  The same eleven are no longer refused either: each is answered by a one-shot `agy -p=/<name>` run
  in the conversation's directory, which is what agy's error message recommends. `/usage` therefore
  reports real quota — pools, percentages left, and when each resets — and `/credits`, `/effort`,
  `/config` and the rest answer in chat instead of "not supported". No model is invoked and no turn
  is spent: the CLI answers these from local state.

- **`/skills` finds agy's skills.** Five locations, which are agy's own rather than a guess:
  `<cwd>/.agents/skills`, `~/.agents/skills`, `~/.gemini/antigravity-cli/skills`, `~/.gemini/skills`
  and `~/.gemini/config/skills`. Asking agy instead was tried first and is not usable — `agy -p
  /skills` answers with six entries here and omits all 25 under `~/.agents/skills`, skills it
  nonetheless expands when they are typed.

- **The footer finally shows agy's context usage.** agy reports no token counts over its protocol,
  which is why `/context` on it answered "not supported" and the footer had nothing to print. It does
  publish them — to whatever `statusLine` command its settings name, in headless runs as well as the
  TUI (45 invocations across one measured two-turn session, the count climbing from zero to a real
  number). The daemon now installs a shim into that setting and reads the snapshot back at the end of
  each turn, so `used / size` reaches the same footer path the ACP harnesses use and `/context`
  answers like it does everywhere else.

  This writes to another product's config file, which nothing else here does, so: the previous
  settings are backed up once, every other key is preserved, the shim still draws a status line for
  the terminal (the same two lines this machine's operator had), and `AGENT_ANYWHERE_NO_AGY_STATUSLINE=1`
  turns the whole thing off. `doctor` reports whether the setting is wired, since that is the only
  explanation for an agy conversation with no numbers.

## [1.10.0] - 2026-09-14

### Fixed

- **Typing an answer no longer kills the question — or the ones after it.** When the agent asks with
  buttons and none of the options fit, the only usable answer is to type one. That message went to
  the inbound merger, whose job is to interrupt the running turn — and the running turn is the one
  blocked on the question. So on a form that asked three things, answering the second in words threw
  away the first two answers, never asked the third, and re-ran the reply as a fresh instruction
  stripped of the context that made it an answer. Reported from a real session; reproducible on every
  multi-question form.

  A message arriving while a question is on screen is now recorded as the answer to that question and
  consumed there, so the form carries on to the next one. The words travel back under the question's
  own free-text field — `question_<n>_custom`, which claude-agent-acp declares beside every question
  and prefers over the enum — rather than being passed off as an option the model listed; that
  distinction is why the parser now keeps a field it used to drop. Two messages deliberately keep
  their old meaning: one carrying an attachment (the field takes a string, so the image could only be
  dropped in silence), and one answering a question whose form declared no free-text field at all (an
  MCP server's own elicitation). Both interrupt, as before — which is also the way out of a question
  you cannot answer. `/stop`, `/new` and the daemon's other commands are still read as commands.

- **An answered question stops looking like an open one.** The bubble is now edited on every exit —
  tapped, typed, timed out, `/stop`, `/new`, or any interruption of the turn it belonged to — with
  the buttons cleared and the outcome written onto it. Two things were wrong before: the edit went
  through `editMessage`, which only drops components on Discord and Telegram, so on Slack and Lark
  the buttons of an already-answered question stayed clickable against a request that no longer
  existed; and a turn cancelled while blocked on a question left that question behind entirely,
  pinning the agent's child process for the rest of the ten-minute ask timeout.

## [1.9.1] - 2026-09-12

### Fixed

- **A turn reads in the order it happened again.** Tool bubbles are painted asynchronously so that a
  rate-limited chat cannot stall the reply behind a progress write — but the painter runs one write
  *behind* the turn's side-effect chain, so a tool's bubble could be posted below the body text of
  the segment that came after it. A transcript read "now let me check the profile" → "found it,
  three profiles declare it" → and only then the search that found them. Reproduced with no rate
  pressure at all: the normal case, not a congestion edge.

  The fix rests on a distinction that keeps it cheap: only a SEND takes a position in the chat, while
  an edit rewrites a message that already has one. So the body now waits for a bubble to be *placed*
  before sending its next message, and for nothing else — a late ✓ still lands late and unordered, as
  it always did. At most one wait per bubble, started when the tool is registered and therefore
  overlapping the tool's own run, and bounded at two seconds: past that the reply goes on and the
  bubble lands where it lands. Order is what gets given up under a paused chat, never the answer.

  The reason this survived a careful review of that file is worth recording: `tool-flood.test.ts`
  drives the whole stack but asserts on `[...sends, ...edits]` — a shape in which interleaving
  cannot be expressed. The new `render-order.test.ts` logs every write to one array in the order the
  platform saw it.

## [1.9.0] - 2026-09-12

### Changed

- **A menu page holds what the platform can carry, not what the tightest platform can.** Page size
  was one constant (6) shared by `/cd`, `/model` and `/setting`, and a shared constant has to be the
  smallest of the platforms' limits — LINE bundles at most 4 buttons per template, QQ 5 per row. So
  a ten-project workspace was two pages, and *choosing a directory* meant paging, every time, on the
  phone the command exists for. It is now a per-profile capability (`menuPageSize`): Discord,
  Telegram and Slack declare 12, which is one page for a typical workspace and still well inside
  Discord's 25-component message limit. A profile that declares nothing keeps the conservative 6,
  because the way a too-large page fails is the platform rejecting the whole message.

  The resolved size is frozen with the menu when it is posted. A click arrives later, and re-reading
  the size then would draw page boundaries the message on screen was never built with — `Next ▶`
  would skip or repeat entries.

  The `page 1/N` counter now appears only when there is more than one page, which the `/setting`
  menu has always done. On a menu that fits, it was a line of noise above the answer.

- **`/cd` leads with the projects you actually work in.** The list was alphabetical, which is the
  one ordering guaranteed to ignore what the user does: the two projects being worked on this week
  sat wherever the alphabet put them. Directories are now ranked by frecency — how often each has
  been chosen, with every past choice discounted by its age at a fortnight half-life. Neither
  simpler answer works: a visit counter never forgets, so last quarter's project outranks this
  morning's forever, and a plain "most recently used" lets one curious click displace the project
  someone has lived in all month.

  Kept in `<configDir>/workdir-usage.json`, two numbers per directory (exponential decay is
  memoryless, so a running total is a complete stand-in for an unbounded visit log). Separate from
  `conversations.json` because how often a directory is used is a fact about the machine, not about
  one topic — a brand-new conversation gets the benefit on its first menu. A use is counted only
  where a move actually happened, so re-picking the directory already in use (how the menu is
  dismissed) and tapping one that has since been deleted both score nothing. The agent's root keeps
  the first slot: it is the way out of a project rather than one of them. With no usage file the
  order is the scan's alphabetical one, exactly as before.

## [1.8.2] - 2026-09-11

### Fixed

- **`/skills` puts each skill on its own line.** It joined them with commas, which turns 26 names
  into a wall of text with nothing to scan down and no way to pick one out at a glance — unusable
  on the phone the command exists for. The justification given for it was compactness, and that was
  simply wrong: one-per-line only trades `, ` for `\n`, so the real list went from 709 characters to
  684. There was never anything to trade away.

## [1.8.1] - 2026-09-11

### Changed

- **`/skills` reads the skill directories instead of asking the agent.** 1.8.0 answered from
  `available_commands_update`, the list a harness pushes when it BUILDS a session. That list is
  authoritative and it is also missing exactly when someone wants it: the daemon holds it in
  memory, so every restart empties it and the first `/skills` after an update answers "has not
  reported any commands" until some conversation happens to run a turn. Observed within the hour
  on 1.8.0's own deploy, asked in a fresh Telegram topic — the update restarts the daemon, which
  is precisely when a user goes looking.

  Disk has neither problem: it is readable before any agent has started and it survives a restart.
  A skill is a directory containing `SKILL.md`, found under `~/.claude/skills` and the
  conversation's own `<cwd>/.claude/skills` for claude, and under whatever `skills` names in
  `opencode.json` for opencode. Entries are followed through symlinks, because 25 of the 26 here
  are links into a shared tree and an `lstat` check would find none of them.

  What it lists changed with the source, and for the better: the harness's own bundled commands
  are gone. 1.8.0 showed 58 entries for claude, of which only 26 were installed skills and the
  rest (`/compact`, `/deep-research`, …) ship with the product and are already reachable from the
  menu or the harness picker. "The skills I installed" is both what was asked for and the only
  thing disk can answer honestly.

  The cost, taken knowingly: this reads another tool's private layout, so a harness that moves its
  skills directory silently empties the catalogue. An empty answer therefore names the directories
  it searched, and a harness with no known location (agy, dsh) says that rather than implying the
  skills are missing.

## [1.8.0] - 2026-09-11

### Added

- **`/skills` lists the commands the current agent actually offers.** The platform menu is one
  fixed set derived from config, so a harness's own commands — skills above all — have never
  appeared in it, and the only way to see them was the bare agent command (`/cc`), which first
  wants a directory and only then shows a button menu. That left the 26 skills this machine shares
  between claude and opencode effectively undiscoverable from a phone.

  It answers with text, not buttons, and that is the design rather than a shortcut. claude reports
  65 commands here while Discord caps an interactive message at 25 buttons, so a picker is a paging
  UI, and paging through 66 entries to find a name is worse than reading a list. The deeper reason
  is that buttons cannot carry free text: a tapped one would have to park a pending selection on
  the conversation and wait for the next message to complete it, buying a state machine, an expiry
  policy, and a bug where an unrelated message arrives first and gets absorbed. None of it is
  needed — typing `/server-ops check the disk` already reaches the agent untouched, because a name
  outside the generic vocabulary passes straight through. Invocation was never the gap; discovery
  was.

  The list is everything the agent reported minus what the gateway menu already covers (58 of
  claude's 65 here, 1.2 kB — one message on every platform). It is deliberately not narrowed to
  "skills": ACP carries no marker for one, `available_commands_update` sends only
  `{name, description, input}`, and the skill directories cannot stand in for it either, since
  claude reads a tree of symlinks while opencode reads a different tree named in its own config and
  the two sets differ. A hand-kept blacklist of built-ins would rot on every harness release, so
  the catalogue says what it is instead of guessing.

  An agent that has reported nothing gets a reply naming both causes, because the daemon cannot
  tell them apart: no session has been built yet (the list arrives on session build, not at
  startup), or the harness reports none at all — agy speaks no ACP, and dsh sends no
  `available_commands_update`.

## [1.7.1] - 2026-09-11

### Fixed

- **A daemon restart no longer re-narrates the whole conversation into the chat.** Resuming a
  stored session replays its entire history as ordinary `session/update` notifications, and the
  gate that suppresses them (`promptedYet`) was a race: the flag is written by the sender just
  before `prompt()`, but read by the reader at dequeue time, and between the two there are only a
  handful of microtask ticks. The reader dropped whatever it reached in that window and rendered
  everything after it as if it were the new turn's own output.

  The window is proportional to the history, so this was never a rare race — it was one a
  conversation is guaranteed to lose once it gets long enough. Observed on 2026-09-11 after
  restarting into 1.7.0: exactly five replayed updates were suppressed and the remainder, hours of
  conversation, was re-sent to Telegram as one reply.

  The gate is now a fence the reader itself releases. By the time `session/load` returns, every
  replayed notification is already queued — the agent emits them before answering and one JSON-RPC
  stream is ordered — so the replay is a finite buffered prefix and "the reader has caught up" is
  decidable: race each read against a macrotask, which can only win when nothing is buffered.
  `runTurn` waits on that before setting the flag. The regression test replays three hundred
  messages, where the old gate leaks two hundred and ninety-six.

  Not caused by 1.7.0 — the race predates it, and the release only supplied a conversation long
  enough to expose it. The existing test replayed two messages, which always won.

### Changed

- **`ask` is advertised again on harnesses that cannot ask for themselves.** 1.7.0 dropped it from
  the injected hint on the grounds that the model's own question tool had replaced it, which is
  true only where that tool exists. `opencode` and `dsh` send no elicitations, so the change
  silently cost them their buttons: a model that wanted a decision could only ask in prose. The
  `inject` flag now distinguishes `'always'` from `'no-native-ask'`, so claude still gets a
  one-line hint and the others get `ask` back.

## [1.7.0] - 2026-09-11

### Added

- **The agent can ask you a question, and wait.** The daemon now advertises ACP's
  `elicitation.form` capability at `initialize` and renders the resulting
  `elicitation/create` requests as buttons in the chat.

  This was not a missing feature so much as one the gateway had been switching off. The
  claude adapter gates the model's own `AskUserQuestion` tool on that capability
  (`disallowedTools = elicitationSupport.form ? [] : ["AskUserQuestion"]`), so every session
  this daemon ever opened ran with the model's question tool disabled — and the workaround, an
  `ask` reverse command plus the longest entry in the injected hint, existed to replace what one
  line of the handshake had removed. Now the model uses the tool it already knows and nothing is
  injected to teach it.

  Each option's rationale is rendered into the message body above the buttons, because that text
  ("you already run pgvector here, so reusing it costs nothing") is often the most useful part of
  the question and no platform's button label can hold a sentence. Multi-question forms are asked
  one round at a time, and abandoned on the first unanswered round rather than collecting answers
  the agent cannot use. A turn with a question outstanding is no longer treated as hung: the
  silence watchdog re-arms while waiting on a person, which it previously did not, and would have
  aborted the turn mid-decision.

  The capability value must be an object (`{ form: {} }`), not `true` — verified against the ACP
  schema and both harnesses. `form: true` is accepted by claude and by dsh, but opencode
  validates it strictly and rejects the whole `initialize` with `-32602`, which would have taken
  down every opencode session rather than just its elicitations.

  Probed live: `claude` sends real elicitations; **`opencode` 1.18.27 and `dsh` 0.1.2-rc.1 send
  none** (opencode sends no reverse requests at all, not even `session/request_permission`). On
  those two the model asks in prose and ends its turn, which the user answers in the next
  message — no code needed for the fallback.

### Changed

- **The per-turn hint is one line instead of thirteen.** It used to list all nine reverse
  commands with their full usage: roughly 350 tokens of chat-bot operating manual, in the *first
  text block* of every session's opening turn, ahead of whatever the user had actually asked. The
  cost was the framing more than the tokens — a model that opens by reading how to react with
  emoji and page through message history has been told what kind of job this is before it sees
  the job.

  Most of the list was also redundant. Plain text already streams into the chat, so `send-message`
  and `reply` are slower ways to do what happens by itself; `edit-message` duplicates the message
  the daemon already live-edits; `ask` is now the harness's own tool; and `react` / `delete` /
  `create-thread` / `fetch-messages` describe a chat client's chrome rather than the work. What
  remains is `send-file`, the one act the text channel cannot perform.

  The other eight commands are **not removed**. They are still registered, still in
  `agent-anywhere --help`, and still work when typed or scripted — a new `inject` flag on
  `ReverseCommandSpec` governs only what reaches the prompt, so `REVERSE_COMMANDS` stays the
  single source of truth.

- **A DM no longer prefixes every message with your name.** The `[<authorName>] ` prefix exists
  so an agent in a busy group can tell two speakers apart; in a one-to-one conversation it named
  the only human present, on every turn, and opened each turn with chat-transcript formatting
  instead of the question. It is now added in groups and threads only.

  Keyed on the conversation kind rather than on "does this batch contain two speakers": a batch is
  one merge window wide, so in a busy group two people usually land in different batches, and the
  per-batch test would have dropped the names in exactly the conversation that needs them.

## [1.6.0] - 2026-09-09

### Changed

- **A topic takes its name while the turn is still running.** 1.5.0 asked for the name after a
  turn ended successfully, which made it arrive one whole turn late — and a turn is not a moment:
  the ones worth opening a topic for run for minutes, and you spend all of them looking at a topic
  column that still says whatever the topic was created as.

  Nothing in the naming path needed the turn's outcome. The seed is the opening message and the
  lane is recorded before the agent is asked anything, so the call now starts there and the rename
  lands as soon as the model answers — a second or two in, beside the work rather than after it.
  Everything else is unchanged: once per conversation, same endpoint, same fallback, still never
  awaited by the turn.

  One behaviour goes with it. The old trigger required a *successful* turn, so that a topic could
  not be labelled with something that failed; a conversation whose first turn errors is now named
  anyway. That guard was on the wrong text — the name comes from the request, which is no less what
  the topic is about for the harness having failed to answer it, and a topic whose first turn broke
  is exactly the one you need to find again in the column. Slash-command turns are still skipped.

## [1.5.0] - 2026-09-09

### Changed

- **A topic is now named once, by a model, from its opening message.** 1.3.1 named a topic by
  following the harness's ACP `session_info_update` title, and 1.4.0 shipped a fallback for the
  three harnesses out of four that emit none — the first 39 characters of the opening message. Both
  produced names the user could not navigate by. The harness title is regenerated as a session
  moves on, so a topic drifted to whatever had been discussed most recently rather than what the
  topic is for; and the fallback is a substring, not a summary, so `帮我看下这个报错` and the first
  line of a pasted stack trace both became topic names.

  Naming now happens exactly once per conversation — after its first successful turn, from the whole
  opening message — and never again until `/title` or `/new`. The harness's title is no longer read
  at all: `AgentStreamHandlers.onTitle` and the `session_info_update` case in the ACP translator are
  gone, and the notification falls through to `default: break`.

  The summary comes from any OpenAI-compatible endpoint, configured under a new top-level `title`
  block:

  ```yaml
  title:
    llm:
      baseUrl: http://newapi:3000/v1
      apiKey: ${OPENAI_API_KEY}
      model: gemini-3-flash-lite
      timeoutMs: 45000            # optional
  ```

  One call per conversation, ~60 tokens, 1-4s on a flash-tier model, and nothing waits on it — the
  reply has already been delivered. Leave `title.llm` out and the name is the 1.4.0 substring, which
  is also what a failed call falls back to, so naming never depends on the endpoint being up.

- **`/title auto` now re-arms naming instead of releasing a pin.** With naming gated on "does this
  conversation have a name on record", releasing the pin would have changed nothing. It now forgets
  the recorded name, so the next reply names the topic afresh; the lane keeps its current name in
  the meantime, because a topic briefly called nothing is worse than one briefly called the wrong
  thing.

## [1.4.0] - 2026-09-09

### Fixed

- **Tool progress no longer disappears during a long run of tool calls.** IM platforms cap a
  message two ways — how long it may be, and how often it may be rewritten. The length half was
  fixed for the tool bubble in 1.1.1; the rewrite half never was. Under `accumulate` grouping the
  renderer edited one bubble on every tool start *and* every tool finish, with no throttle and no
  backoff, and `paint()` rethrew anything that was not a `MessageNotEditableError`. A run of
  back-to-back tool calls is therefore two writes per tool into one chat: Telegram answered
  `429 Too Many Requests`, the rethrow was swallowed by the render chain as one
  `[turn] render side effect failed:` line, and the update was gone for good — nothing re-triggers
  a paint until the next tool event, so the bubble froze on stale progress. One daemon run logged
  78 of them, with `retry after` climbing to 229 seconds.

  Painting is now asynchronous and retried. `onToolStart`/`onToolFinish` update the line set and
  return, off the turn's side-effect chain, so a rate-limited chat can no longer stall the reply
  behind a progress bubble. Any failure that is not a seal keeps every piece of state and arms a
  retry, and delivery is tracked by a revision watermark rather than a boolean — a ✓ recorded while
  a write is in flight was not delivered by that write, and the old flag claimed it was.

- **All outbound writes to one chat now share one budget.** The 429s were never any single
  writer's fault. `StreamBuffer` throttled itself to ~1 edit/1200 ms, `ToolRenderer` did not
  throttle at all, and the reactions, acks, menus and the agent's own `agent-anywhere send-message`
  calls were unmetered by construction — but the platform counts all of them as a single stream per
  chat, so no writer could see the quantity actually being limited. A new `core/outbound-pacer.ts`
  (token bucket per chat, one FIFO, in-place coalescing of queued edits) is applied once to every
  adapter in `Daemon`'s constructor, so all ~38 outbound call sites are metered without touching
  any of them. Keyed on `platform:channel` and never the thread, because a Telegram forum topic
  shares its parent chat's flood budget.

  Under congestion the lanes differ: the reply is never dropped however long it waits, a tool
  bubble may be superseded by a newer paint or dropped once stale, and a typing beat is dropped
  immediately. A finishing turn stops *waiting* for its bubbles after `outbound.finalizeWaitMs`
  without cancelling them, so a chat paused for 229 s can no longer hold the turn — and the user's
  ✅ — open for the same 229 s. `stop()` drains the queue before the adapters go down.

- **A stated `retry_after` is obeyed instead of guessed at.** `stream.maxBackoffMs` defaults to
  10 s, which is a blind guess about how long a rate limit lasts and was 22× short of the 229 s
  Telegram actually asked for. Profiles now translate their own failures through a
  `PlatformProfile.classifyError` seam applied to *every* outbound call, so Telegram's 429 becomes
  a typed `RateLimitedError` carrying the number and both writers wait exactly that long. The
  number is recovered by regex over the error message because `@satorijs/adapter-telegram` rethrows
  a fresh `Error` and discards `parameters.retry_after`; `telegram.contract.test.ts` fails loudly
  if that format ever changes. Lark's `230072` mapping moves behind the same seam and now covers
  sends and card patches, not just `editMessage`.

- **A backoff holds back the character threshold too.** `StreamBuffer` gated only its idle timer on
  the backoff, so a rate-limited stream that kept producing text still retried every
  `stream.charThreshold` characters — deepening the limit rather than letting it expire.

- **Running the test suite no longer breaks the reverse CLI of the daemon on the same machine.**
  `ensureReverseCliShim()` derives the shim from `process.argv[1]` — a good clue to "how was I
  launched", but only when the process really is the CLI. In a vitest worker `argv[1]` is
  tinypool's worker entry, and the shim is written to `~/.config/agent-anywhere/bin`, a path shared
  with whatever daemon is running on that machine. So `npm test` repointed the live daemon's shim
  at a test-runner entry, and because that directory leads every agent's `PATH`, every
  `send-message` / `ask` / `send-file` from every live conversation began failing instantly with a
  stack from inside tinypool. The shim is now written only when `argv[1]` is recognisably this CLI
  (a global-install symlink, `dist/cli.js`, or `src/cli.ts`); anything else leaves the file
  untouched and falls back to whatever `PATH` already offers.

## [1.3.1] - 2026-09-08

### Fixed

- **Topic names now start with the agent, and no longer leak the speaker's name.** Two problems
  reported against 1.3.0's rename. Names are shaped `[<agent>] <subject>` — `[cc]`, `[oc]`, `[dsh]`,
  `[agy]` — because a column of topics named only after their subject says nothing about who is
  answering in each, which is the first thing you need when several run at once. And a leading
  bracketed group is stripped before the tag goes on: `mergePrompt` prefixes every message with
  `[<authorName>] ` so an agent can tell speakers apart in a group batch, and the harness summarised
  that into the title, producing topics called `[no id] 合并到main并重试` after the user's own
  Telegram display name. Stripping repeatedly also makes the shaping idempotent, so re-titling
  replaces the tag rather than stacking another.

- **`/oc`, `/dsh` and `/agy` topics are named at all.** Only `claude` emits ACP
  `session_info_update`; opencode carries the variant in its schema and never sends one, dsh lacks
  it, and the agy protocol has no notion of a title — so three agents out of four kept their
  creation-time topic name no matter how long they ran. A conversation nothing has named now takes
  one from the user's own opening message after its first successful turn. Strictly subordinate: a
  real harness title always overrides it, and it never fires for a slash command or a failed turn.

## [1.3.0] - 2026-09-08

### Added

- **A conversation's topic takes the name the agent gave it.** A Telegram forum topic keeps whatever
  name it was created with for as long as it exists, so a topic-per-task workflow ends up as a
  column of names typed before any of the work happened. Meanwhile the harness has been generating
  an accurate title the whole time and reporting it over ACP as `session_info_update` — which the
  gateway dropped on the floor (`translateUpdate`'s `default: break`). The title now renames the
  topic, through a new `renameThread` capability on the platform layer implemented for Telegram via
  `editForumTopic`. Off with `platforms.<id>.autoRenameThread: false`.

  Two things were needed to make the signal arrive at all. First, claude-agent-acp sends the
  notification from its turn-end idle handler, which runs *after* the code that settles the prompt —
  so it lands in the SDK's update queue behind the `stop` that ended the read loop, and the next
  turn's `drainResidualUpdates` discarded it unread. The daemon log showed exactly this as
  "dropped 1 residual update(s)" after every single turn; the drain now salvages a title out of the
  residue before clearing it. Second, the title is generated in a background task, so it describes
  the turn *before* the one that reports it — one turn late by construction.

  Only the ACP harnesses report a title (`claude` observed; `opencode`'s schema carries the variant;
  `dsh` does not, and the agy protocol has no notion of one), so a conversation with no title is the
  normal case rather than a failure.

- **`/title`** — name the current topic by hand, `/title auto` to hand naming back to the agent, or
  bare to see what it was last called. A name set this way is *pinned*: the automatic rename stops
  following the harness for that conversation, because an explicit command that the next turn
  silently reverts is indistinguishable from a broken one. Note what cannot be guarded: Telegram
  offers no way to read a topic's current name back, so a rename done in the Telegram UI is
  invisible to the gateway and will be overwritten by the next new title.

### Fixed

- **`dsh` was registered as a harness but not reachable as a command.** `/dsh` was missing from the
  agent-command table, and `/model` / `/context` reported "not supported" for it despite its ACP
  bridge exposing both. (Committed before this release was cut; recorded here so the release notes
  are complete.)

- **`/model` works before a conversation's first turn.** Under ACP the model list arrives in the
  `session/new` response, so `modelSelector()` had nothing to report until a turn had run — and
  `/model` answered "No model selector on this session yet — send a message, then /model". That was
  wrong in the flow it broke most: the directory menu invites picking a project and then a model, and
  `/cd` makes it worse than a fresh conversation by disposing the session, so even an established
  conversation lost its list. `AgentSession` gained `ensureSession()`, and the gateway now starts the
  session to answer the question — the same child the next message would have started anyway, with no
  prompt sent and no context spent. Fixed in the shared layer, so it covers `cc`, `oc` and `dsh`
  alike (`agy` was unaffected: it reads its list from `agy models`, though a `/model` in the first
  moments after a daemon start could previously race the prefetch, which is fixed too).

  A failure to start now reports its real reason ("must be logged in…") instead of sending the user
  to do the one thing guaranteed to fail the same way.

  `/setting`'s model row is deliberately NOT warmed: doing it there would spawn a child to answer
  `/setting banana`, and warming at the click instead would mean making the daemon's synchronous
  menu path async.

- **A second child could be spawned for one ACP session.** `ensureStarted` assigns `active` only at
  the *end* of startup, so with two callers — a turn beginning and a `/model` warm-up — the second
  would see no session, spawn its own child and overwrite `proc`, leaving the first as an orphan that
  no `dispose` could reach while still holding the harness's session. Concurrent callers now share
  one in-flight startup.

- **`ask` no longer looks broken when someone takes more than two minutes to answer.** The default
  timeout was 120s, which is well inside the time it takes to read a notification, switch apps and
  think — and the failure was silent, since `ask` prints an empty line on timeout exactly as it does
  when nothing was chosen. An agent could not tell "nobody clicked" from "this command does not
  work", and would stop using `ask` at all. The default is now 10 minutes, a timeout writes an
  explicit note to stderr, and the hint injected into agent prompts documents both `--timeout` and
  what a blank answer means. The timeout constant also moved to `ipc/protocol.ts`: the daemon and the
  CLI each held their own copy of `120_000` (the CLI sizes its socket deadline from it), and tuning
  one without the other makes the CLI abandon a question the daemon is still waiting on.


## [1.2.1] - 2026-09-06

### Added

- **`dsh` (DeepSeek Harness) harness preset.** The gateway can now drive DeepSeek Harness over ACP
  (`harness: dsh`), the same way it drives opencode — `dsh --profile acp` is the dsh equivalent of
  `opencode acp`. dsh's ACP bridge encodes its model selector as a JSON string (`["provider","model"]`)
  rather than the "provider/model" spelling agent-anywhere uses everywhere else, so the daemon
  translates between the two at every model boundary: a configured `agents[].model` is JSON-encoded
  before `set_config_option` (a bare string is rejected as "unknown model option"), and the `/model`
  menu decodes dsh's values back to "provider/model" for display and for typing a switch. Note dsh
  ignores the ACP `_meta.model` hint entirely, so the model is enforced through the protocol's own
  setter, exactly as for opencode.

- **`/model` support for the `agy` (Google Antigravity CLI) harness.** The AGY harness previously
  answered `/model` with "not supported" because its stream-json protocol has no in-process model
  switch. It now supports runtime model inspection and switching using a kill-and-respawn strategy:
  the available model choices are discovered via `agy models` and cached at factory startup, and
  `/model` (both the paginated button menu and `/model <name>` substring matching) switches the model
  by terminating the resident child and respawning on the next turn with `--model=<new>` and
  `--conversation=<id>`. Conversation context is retained across the switch through agy's native
  conversation recovery.

## [1.2.0] - 2026-09-05

### Added

- **`/cd`: choose the directory a conversation works in.** `agents[].cwd` was the only answer to
  "where does this agent work", so a machine with a dozen projects on it was reachable one project
  at a time, by editing config.yaml and restarting every resident agent. The directory is now a
  property of the CONVERSATION, recorded in `conversations.json` next to the binding and read by
  both runtimes at spawn — so one topic can be about one project and the next about another.

  The candidate list is derived, not declared: the agent's own `cwd` plus the directories one level
  inside it (`daemon/workdir-scan.ts`), so a new project appears in the menu by existing on disk and
  nothing in config can drift out of date with what is there. `/cd` alone opens a paginated button
  menu on the page holding the current directory; `/cd <part of a name>` switches by substring on
  every platform. Both surfaces are built from `core/workdir-menu.ts`, the same split `/model`
  already used.

  The question is asked at the two moments it costs nothing: a bare agent command (`/cc`, `/oc`,
  `/agy`) in a conversation that has never run, and right after `/new`. A conversation already under
  way still gets the harness command list it always got — and "already under way" is read from the
  stored session id rather than from a live child, so an idle-reclaimed conversation resumes where it
  left off instead of being asked to re-pick.

  Moving starts a fresh session in the new directory, which the menu says before the tap: a session
  is pinned to the directory it was created in (ACP takes `cwd` at `session/new`, agy at spawn), so
  the move cannot reach a running process. Every agent's session id is dropped, not just the bound
  one's — the directory belongs to the conversation, so a later `/oc` must not resume opencode's
  thread from the old project. Re-picking the directory already in use (marked ●) costs nothing.

### Changed

- **`/new` keeps the conversation's binding and its working directory.** It always meant "clear the
  context", but for a conversation driven entirely by commands — one whose in-memory state had not
  been built yet — it also dropped the persisted binding. Both are re-recorded now; only the history
  is gone.

- **The footer's `cwd` field reports the directory actually serving the turn**, rather than
  `agents[].cwd`, which after a `/cd` is no longer the same thing.

## [1.1.2] - 2026-09-05

### Added

- **`contextWindow` per-agent override for the footer's context size.** claude-agent-acp carries a
  hardcoded model table and falls back to a 200k window for any id missing from it — so with
  `ANTHROPIC_MODEL=claude-opus-5` (absent from the table) the footer read `/ 200k`, while a session
  that happened to be on `claude-opus-4-8` (present) read `/ 1M`. The same agent showed two different
  windows depending only on which model the session landed on, even though the gateway serves 1M for
  both. The real limit is a local fact, so it is now stated in local config rather than probed: set
  `contextWindow: 1000000` on the agent and `usage_update`'s `size` is overridden before it reaches
  the footer. Unset = trust the harness's number (unchanged behavior).

### Fixed

- **`/model` no longer reports "No model selector" after an idle reclaim.** The choice list is read
  from the session's last-reported config options, but idle reclaim cleared them along with the child
  it stopped — so a conversation that had been talking for an hour, then went quiet past
  `session.idleTimeoutMs`, answered `/model` as if it had never started. `resetHandles` now keeps
  `liveConfigOptions` across a reclaim (only the live model name, which each new child re-reports, is
  cleared), and `setModel` on a stopped child records the choice as the conversation's preference
  instead of throwing `no live session yet` — the same `modelPreference` that already survives a
  crash and is re-applied when the next turn spawns a child. The next spawn refreshes the list either
  way.

## [1.1.1] - 2026-09-05

### Fixed

- **Tool bubbles no longer vanish on a long turn.** A bubble that accumulated past the platform's
  per-message limit is now sealed and continued in a new one, the same way the message body already
  was.

  `core/README.md` has always documented three reasons a message is sealed — budget spent, full,
  not editable — and said the tool bubble follows the same rule. It followed two of them. There was
  no length limit in `ToolRendererOptions` at all, so under `accumulate` grouping the bubble simply
  grew: every tool start and finish repainted it, and a turn with enough tools eventually wrote past
  what one message can hold. Telegram answers `MESSAGE_TOO_LONG` to the edit and `text is too long`
  to the send. Neither is a `MessageNotEditableError`, so `paint()`'s recovery did not catch them and
  rethrew instead — the render side-effect chain swallowed the rejection, and the whole block of tool
  progress disappeared, leaving one `[turn] render side effect failed:` line in the log. One
  operator's daemon log had accumulated 2083 of them.

  `maxMessageLength` and `measureLength` are now wired into the renderer alongside `maxEdits`, from
  the same platform capabilities the body stream already uses — so the length is measured on the
  RENDERED text, which matters wherever markdown rendering expands it (Telegram turns tables into
  bullets, roughly 1.4x). Two cases a seal alone cannot fix are handled explicitly: when the lines
  carried over still overflow, the oldest go first, because those are the ones already readable in
  the sealed bubble above; and a single line longer than the entire limit — a `verbose`-mode JSON
  dump — is clamped, on the grounds that delivering part of it beats having the platform reject all
  of it.

## [1.1.0] - 2026-09-05

### Changed

- **Replies are no longer streamed by default.** A reply now arrives as a whole message once each
  part of it is finished, split across several messages when it exceeds the platform's per-message
  limit. Live streaming is still available as `stream.enabled: true`.

  Streaming was costing more than it returned. Every flush spends a message edit, platforms cap
  those per message — Feishu allows 20, then refuses *that message* permanently — and so the reply
  most likely to run out of edits partway through delivery was the long, considered one that
  mattered most. 1.0.0 made that survivable by sealing the exhausted message and continuing in a new
  one, but the honest fix is not to spend the edits at all: sent-once text has no such ceiling, and
  the only limit left is message length, which splits cleanly.

  The turn does not go quiet in exchange. `TurnRunner` already completes the body buffer at every
  tool boundary, so each finished text segment is sent as it happens — a turn that uses tools still
  reports as it goes, alongside the session header bubble, the 👀 reaction, and the tool bubbles,
  which do still refresh in place.

  The switch is `stream.enabled` (default `false`), also reachable as `/setting stream on|off` and
  in effect on the next reply. It is ignored on platforms that cannot edit messages (QQ, LINE,
  WeCom, DingTalk), which have always delivered whole segments. The knobs that *pace* a stream
  (`charThreshold`, `flushIntervalMs`, the backoff cap) stay frozen in `EXPERIENCE` — only the
  decision crossed onto the user surface, which is why `Config.stream` is now a deep merge of the
  two halves the way `session` already was. A plain spread would have dropped the operator's value
  and reverted it on the next restart; `display.test.ts` pins that, since it is the third feature
  to walk into that trap.

### Added

- **`/setting stream on|off`.** `stream` used to be refused by name with a reason that was not even
  true of it ("not in config.yaml at all — frozen in the code"), which was correct for the
  throttling knobs and wrong for the one field an operator actually decides. It is a fifth editable
  setting now, `live` like the default agent: `TurnRunner` resolves the delivery mode per turn, so
  the next reply uses the new value with no restart and a turn already in flight finishes as it
  started.

### Fixed

- **`agent-anywhere --version` reports the version that is actually installed.** It was a string
  literal and had been wrong for four minor releases — a 0.11.0 install answered `0.2.0`. That is
  worse than having no flag, because it is the first thing you check when a deployment misbehaves:
  it sent an investigation of a live daemon looking for a stale install that did not exist. The
  uniagent image had already worked around it by asserting on the installed `package.json` instead,
  with a comment noting that `--version` "will always pass". Now read at runtime, correct both as
  `dist/cli.js` and under `tsx src/cli.ts`.

## [1.0.0] - 2026-09-05

### Fixed

- **A long reply is no longer truncated where the platform stops accepting edits.** Feishu/Lark
  caps in-place edits at 20 per message and then answers `230072` forever, and streaming a reply
  spends one edit per flush — so any answer past roughly twenty flushes hit the cap mid-delivery.
  What followed was worse than the cap itself: the buffer treated the rejection as a rate limit,
  backed off, "degraded", and on the final flush — the one carrying the complete answer plus footer
  — re-edited that same dead message, swallowed the error, and reported the turn complete. The user
  was left with a reply cut off mid-sentence, a ✅ on it, and no indication anything was missing.
  Observed twice in one evening on a 4.7k-character answer, of which 1.5k arrived.

  The delivery layer now models **one logical reply as an ordered run of messages**, only the last
  of which is still edited. A message is *sealed* — immutable, never touched again — when it fills
  `maxMessageLength`, when its edit budget is spent, or when the platform refuses an edit; in all
  three cases the sealed text counts as delivered and streaming continues into a fresh message.
  Because the length limit and the edit budget are now the same concept ("this message can take no
  more"), `sealedText + open.text` is always exactly what the user can see: nothing is re-sent and
  nothing is lost. Overflow chunks also stream as they arrive instead of waiting for turn end.

  Two things had to exist for that to work. Platforms declare their cap as a capability
  (`maxEditsPerMessage`; Lark: 20), so a message is sealed *before* the platform starts refusing
  rather than after a wasted round trip. And a rejection that means "this message is finished" is
  now a distinct type (`MessageNotEditableError`, translated from Lark's `230072` in the profile)
  instead of being indistinguishable from a rate limit — a distinction only the platform can draw,
  and the one the old code was missing. Genuinely transient failures still back off and keep the
  message open; the final flush, having no later flush to recover, seals and sends the remainder
  rather than leaving the answer truncated.

- **Tool bubbles no longer freeze mid-run on the same cap.** `accumulate` grouping spends an edit
  per progress update, so a ten-tool turn is exactly Lark's twenty. Past that the bubble stopped
  updating with no error in channel — a turn doing real work looked hung. Bubbles now seal on the
  same rule, carrying the lines the frozen bubble doesn't already show (still running, or finished
  since the last write) into a new bubble; lines already fully rendered are dropped rather than
  repeated, so bubbles don't grow by the whole history.

- **Outbound failures log their actual reason.** Satori's `MessageEncoder` throws an
  `AggregateError` whose own `.message` is empty, with the real HTTP error inside `.errors`, so the
  tool-bubble path printed `[turn] render side effect failed:` and nothing after the colon. The
  unwrapping that the stream sink already did is now shared (`describeOutboundError`) and used
  everywhere outbound errors are logged. A sealed message logs as ordinary bookkeeping rather than
  as an error, since the writer continues in a new message.

- **The config-path tests pass on a Windows checkout.** They asserted literal POSIX strings against
  values built with `path.join`/`path.resolve`, so they only ever tested that the suite was running
  on POSIX — and since `npm run release` gates on `npm test`, two green-elsewhere failures blocked
  cutting a release from Windows entirely. The precedence rules they exist to pin are unchanged.

### Removed

- **`stream.maxFailuresBeforeFallback`** and the "degrade to whole-message send" path it drove.
  Sealing replaces it, and it cannot express what the failure actually was. Configs carrying the
  key are unaffected (unknown keys are ignored).
- **`stream.mode`** (`auto` | `edit` | `chunk`) — read by nothing. How a reply is delivered follows
  from what the platform can do (`editMessage`, `maxMessageLength`, `maxEditsPerMessage`), not from
  a preference, and a knob that silently does nothing is worse than no knob.
- **The streaming cursor** (`StreamBufferOptions.cursor`) and `StreamSink.delete`. The cursor had
  already been hardcoded off; both existed only to service the degraded path's "delete the frozen
  preview, or edit the cursor off it" cleanup, which no longer exists — a sealed message is
  complete text, not a frozen preview needing repair.

## [0.11.0] - 2026-09-04

### Added

- **`/setting` changes config.yaml from chat.** A handful of fields in that file are not
  deployment plumbing at all but a decision someone makes on a Tuesday — which agent answers by
  default, what model an agent should start with, how long an idle conversation keeps its process —
  and they were paying the heaviest edit cost in the product: reach the machine, edit YAML, restart
  the daemon, and lose every resident agent child in the process. Those are exactly the fields that
  stayed on the user surface instead of being frozen into `EXPERIENCE`, so the cost was falling on
  the values most likely to be adjusted.

  Four are editable (`routing.default`, `agents[].model` per agent, `session.idleTimeoutMs`,
  `session.scope`), as a two-level button menu where a message's buttons can be replaced, and as
  `/setting <key> <value>` on every platform. Every answer states **when** the change lands,
  because they differ: three take effect immediately, a model applies to the agent's next session,
  and the scope is written but deliberately NOT applied — changing what counts as one conversation
  while conversations are open would silently re-identify all of them, so the file is updated and
  the restart is named.

  What it will not touch is refused *by name*, with the reason, rather than answered "no such
  setting": `access.allowFrom` (one wrong value locks you out of the surface you would use to fix
  it), credentials (a chat log is the wrong place for them), `routing.pipeline` (a rule is a
  structure, not a value a picker can offer), and the frozen `EXPERIENCE` knobs (not in the file at
  all). A real config key deserves better than being told it does not exist.

  Writes go through the YAML document, so comments, key order, hand-edited siblings and `${VAR}`
  templates survive byte-identical, and a change is validated against the whole config *before* the
  file is touched. That check is the point rather than a precaution: this is the only command that
  writes the file the daemon needs in order to start, so a value that parses but fails the schema's
  cross-checks would otherwise leave a deployment that runs until someone restarts it.

## [0.10.0] - 2026-09-04

### Changed

- **A channel entry now covers that channel's topics** — in `chat.channels`,
  `freeResponseChannels` and `ignoredChannels` alike. All three matched the textual address
  exactly, and a whole-chat entry deliberately excluded the chat's lanes on the grounds that each
  topic is its own conversation. That reasoning is right about identity and wrong about these
  lists, which a Feishu **topic-mode group** (话题模式群) makes unmissable: there a topic id is
  minted per root message, so the chat id — the only thing an operator can write down — matched
  nothing at all. `channels: [oc_xxx]` silenced the bot in the very chat it had just been pointed
  at, `freeResponseChannels` could not exempt it from the @mention rule, and `ignoredChannels`
  could not block it; all three failed by doing nothing, which is the hardest failure to read.
  It also disagreed with routing, where `when.channelId` has always covered a channel's topics.

  `<chat>/<thread>` still names exactly one lane, and nothing else changed. What is no longer
  expressible is "the chat root but not its topics" — nobody asked for it, and the previous
  spelling of it was a trap.

### Fixed

- **A Feishu rich-text message is no longer ignored outright.** adapter-lark's decode handles
  `text/image/audio/media/file` and lets everything else fall off the end of the switch, so a
  `msg_type: 'post'` — what a Feishu client sends whenever the message mixes formatting or embeds
  an image — reached the gateway with empty content and was dropped by the inbound gate as
  `empty`. From the chat it looked like the bot ignoring a message that had just @-mentioned it,
  and there was nothing in the log to contradict that reading.

  The profile now rebuilds the content in the same `internal/session` hook that already learns
  topic reply anchors, and two parts of that are load-bearing rather than tidy. A post's `at`
  carries a placeholder (`@_user_1`) with the real `open_id` in the message's `mentions` array, so
  passing it through verbatim would have left mention detection permanently blind in rich text —
  the message would still be dropped in any group that requires a mention. And embedded images
  are addressed exactly like a standalone image message, so they download through the same route
  as everything else, names included. `sticker`, `share_chat` and `merge_forward` are still
  empty, now on purpose and with the reason recorded: Feishu's resource API excludes 表情包, and a
  forwarded bundle needs another API call to read.

- **A Feishu image or file now reaches the agent instead of a "failed to download" line.**
  adapter-lark decodes inbound media into `internal:lark/<selfId>/im/v1/messages/…/resources/…`,
  satori's internal-URL form, which nothing but the bot can resolve — while the daemon's
  downloader speaks http(s) only, deliberately, because it re-validates every hop of a
  user-controlled URL against SSRF. So every attachment anyone sent the bot on Feishu was
  swallowed by that guard and reported as a network flake. Lark is the only one of the eight
  adapters that does this (the other seven emit public https links), and now the only one with a
  `fetchAttachment` override: a profile gets first refusal on each URL and fetches its own
  through the authenticated client, returning `undefined` for anything it does not own.

  The SSRF model is unchanged — those requests go to the endpoint the operator configured, with
  the bot's own token, and the only user-controlled part is a path segment, validated against
  Feishu's id alphabet so a crafted event cannot address a different endpoint. The size cap still
  applies, enforced after the fetch because that route reports no `content-length` to pre-check.

  Two things had to be recovered along the way, because a Feishu attachment declares neither a
  name nor a mime type anywhere the adapter surfaces. The filename comes from the raw event body
  (a `file` message states it; the profile caches it by `file_key` in the same `internal/session`
  hook that already learns topic reply anchors), and for an image — which has no name at all —
  the extension and mime are sniffed from the leading bytes, since the adapter's binary route
  discards the response headers. Without an extension the agent receives a blob it cannot open,
  and guessing `.jpg` for a png is worse than looking. A text file sent on Feishu is now inlined
  into the prompt like anywhere else, because the readable-text decision is re-taken once the
  name is known.

## [0.9.0] - 2026-09-04

### Added

- **The footer now names the model on `agy` conversations.** agy reports the model it is serving
  exactly once, in its `init` frame, and that field was being read for the conversation id and
  thrown away — so the footer fell back to `agents[].model`, i.e. whatever the operator had typed
  in config, and printed nothing at all when they had typed nothing. The value is now stored on the
  session and replayed at the top of every turn (the footer reads a per-turn record, so one emit at
  spawn would have named the model on the first turn and on no other). What the footer prints is
  now agy's own resolved id, including the default nobody configured.

  Still unsupported, and deliberately: `/model` on an agy conversation answers "not supported"
  rather than opening the menu. agy exposes no model selector and no way to switch in-process — the
  model is fixed by `--model=` at spawn — so a menu there could only offer a switch it cannot make.

### Fixed

- **`/context` no longer promises numbers that are never coming.** A harness reports context only as
  ACP `usage_update`, and opencode sends one only for a model whose context window it knows. A model
  declared in a custom `provider` block with no `limit.context` therefore reports nothing at all —
  not a zero window, no notification — so the footer's context segment stayed absent and `/context`
  answered "No context numbers yet — they arrive with the first reply. Send a message, then
  /context." forever, sending the user in a circle. That sentence is still right before the first
  turn; after one has finished, `/context` now says the numbers were not reported and, on opencode,
  names the fix (a `limit` block on that model in `opencode.json`). Verified on opencode 1.18.27 in
  the same session: `opencode/big-pickle` reports `{used, size: 200000}`, a custom-provider model
  reports nothing, and adding `limit.context` to it makes the numbers appear.

- **`/new` and an agent rebind now clear the context snapshot they invalidate.** `/context` reads
  the last `usage_update` and labels it with the currently bound agent, but the snapshot outlived
  both resets — so after `/new` it reported the size of the context that reset had just destroyed,
  and after `/oc` it showed claude's numbers under opencode's name. Both now forget it, which puts
  the pair back in the honest empty state until the new context reports its own.

## [0.8.0] - 2026-09-04

### Added

- **`/stop` ends the current turn without ending the conversation.** Until now the only way to stop
  a running agent from chat was `/new`, which also destroys the context — so "stop, that's the wrong
  file" cost you the whole conversation you were in the middle of. The only other interrupt,
  `inbound.interruptOnNewMessage`, fires as a side effect of sending another message rather than
  because anyone asked. Everything underneath was already there (`AgentSession.abort()`, the
  per-turn `AbortController`, TurnRunner's interrupted branch that keeps the partial reply and drops
  the footer); what was missing was a way to ask for it. `/stop` is intercepted before the merger,
  like `/new`, so it works mid-turn, and it answers with what it actually stopped — a turn, a
  message still inside the merge window, or nothing — because one ack for all three outcomes is how
  a stop command earns a reputation for not stopping anything. The queued backlog is dropped rather
  than promoted to the next turn: those messages were written for the turn being stopped.

- **Idle conversations release their agent process (`session.idleTimeoutMs`, default 1 h).**
  `scope: per_thread` means every topic anyone has ever messaged holds its own resident harness
  child, and a Claude Code process is hundreds of MB; nothing ever reclaimed them, so the only
  ways down were `/new` and restarting the daemon. The hooks for this had been sitting unused since
  the beginning — `InboundMerger.onIdle` documented as "drives idle reclaim" and never wired,
  `PendingAsk.conversationId` documented as an "eviction-guard anchor" with no eviction to guard
  against.

  What made it safe to finish is that reclaim is no longer a new risk: since `conversations.json`
  started recording each agent's own session id per conversation, killing a child and resuming it is
  exactly what a **daemon restart** already does to every conversation at once. This does it to one
  idle conversation on purpose. The conversation, its binding, its token, its stored session ids and
  even the session handle (and with it a runtime `/model` choice) all survive; the next message
  respawns the child and resumes through the harness's own reload — verified available on all three
  harnesses in use (claude and opencode advertise ACP `loadSession`, agy replays `--conversation`).

  It fires only when the conversation is quiet past the deadline AND the merger is idle AND the
  daemon holds no pending `ask` for it AND the session says it can resume. The second condition is
  the one that matters most: the clock starts when the last turn ENDED, so a task that runs for
  hours — subagents included — is never a candidate while it runs. A reverse command counts as
  activity too, so an agent that finished its turn and left a background job reporting through
  `agent-anywhere send` keeps its child. A harness that cannot reload a stored session is left
  resident and said so once, rather than having its context quietly restarted.

## [0.7.0] - 2026-09-04

### Changed

- **`/model` now opens the menu on `claude` too, instead of forwarding to claude's own.** It looked
  like the "a native spelling always wins" rule protecting claude's answer, and it was not: probed
  live against claude-agent-acp 0.58.1, the adapter does not advertise `model` among its commands
  at all, so a forwarded `/model` was a plain prompt — it spent a turn and printed
  `Current model: Opus 4.8 (1M context) … Usage: /model <name>`, text you then had to type against.
  The same session exposes the selector as a config option that `session/set_config_option`
  switches, which is exactly what the gateway already does for opencode. So `/cc` conversations get
  the same tap-to-switch menu, and no turn is spent. The trade: only the options the protocol lists
  can be picked, while claude's prose names a few more aliases (`opusplan`, `best`, a full model
  id) — those stay reachable through `agents[].env.ANTHROPIC_MODEL`.

- **The footer names the model that is running, with its version.** It read `opus[1m]` — the alias
  from `ANTHROPIC_MODEL`, which says which family answers but not which release, so it looked
  identical before and after Opus 4.8 shipped. Neither the option id nor its display name ("Opus")
  carries a version; the description does, verbatim: `Opus 4.8 with 1M context · …`. The footer now
  reads `opus-4-8`. `[1m]` drops out with it and nothing is lost — the context segment beside it
  already reads `/ 1M`, so the qualifier was saying twice what one number says. A `default` pin
  resolves the same way, to whatever it currently points at rather than to the word "default".
  Harnesses whose descriptions state no version (opencode writes none) keep the previous label.

## [0.6.0] - 2026-09-04

### Added

- **`/model` is now a menu you can page through.** It could already show the live model and
  switch by substring, but not *list* — the list is what a phone user actually wants, and
  93 models was past both the 25-button cap and what reads as a message. A bare `/model`
  now posts the models the agent offers as buttons, opening on the page holding the current
  one (naming what you are on is half the question), with ◀ ▶ turning the page on the same
  message and a tap switching the model. `/model <part of a name>` is untouched and still
  works everywhere, including the platforms that get no menu.

  A menu is a snapshot and a click is a later event, so everything the menu assumed is
  re-checked before anything switches: the conversation still exists, the same agent still
  answers it, there is a live selector, and — the load-bearing one — the harness still
  offers that model. The harness can rebuild its list mid-session, and a button index
  resolved against a stale list would otherwise switch to a model nobody saw. Each of those
  gets its own sentence on the menu itself; none of them is a silent no-op, because on a
  button that is indistinguishable from a dead one.

  Reaching Discord, Telegram, Slack and Lark, where a sent message's buttons can be
  replaced. QQ and LINE have no message-edit endpoint at all, so a menu there could never
  be paged *or* retired — its buttons would outlive their own ack — and they keep the text
  answer, which was always the complete answer rather than a degraded one.

### Fixed

- **A mid-session model switch no longer leaves `/model` describing the old one.** The
  harness reports `config_option_update` when its model changes, and the daemon forwarded
  the new name to the footer but dropped the option list that came with it — so the
  session's own selector kept reporting whatever `session/new` had said. The footer was
  right and everything reading the selector was one switch behind.

## [0.5.1] - 2026-09-03

### Fixed

- **An agent command for a harness you never configured no longer dies silently.** `/agy hi`
  in a deployment with no `harness: agy` agent resolved to nobody, so the prefix survived and
  the message reached the *bound* agent still spelled `/agy hi` — which ran it as one of its
  own slash commands, found nothing, and answered "ran a command, but there was no output to
  display". The gateway now names the gap ("No agy agent is configured here…") and runs no
  turn. A `when.command` rule and a configured harness both still outrank the check, so an
  operator's own alias is untouched. Startup also logs the agent commands config produces and
  the agent each selects, which is where the cause is visible.

### Changed

- **One phrasing for every agent command in the platform menu.** `/agy` read "Switch this
  conversation to agy" while `/cc` and `/oc` read "Switch to claude — alone, lists its own
  commands", so a single menu described the same action two ways. All of them now open with
  `Switch to <harness>`, and only a harness that has a command list to show keeps the clause
  about the bare form.

## [0.5.0] - 2026-09-03

### Added

- **`/model` and `/context` now work on opencode**, answered by the gateway itself. Both
  were in the generic vocabulary only to be *refused* there, because the translation layer's
  single mechanism is text: it rewrites `/x` and hands it to the agent as a prompt, so a
  capability the harness exposes over the protocol instead of as a slash command reads as
  "not supported". Probed live against opencode 1.18.18, both are there — a
  `usage_update {used, size}` on every turn, and a `model` select carrying its full 93-model
  list that `session/set_config_option` switches.

  `/context` prints the last snapshot the agent reported, in the same format the footer uses.
  `/model` shows the live model, and `/model <substring>` switches it for that conversation —
  93 models is far past a button menu's 25 and past what is readable as a list, but
  `/model sonnet-5` is one thumb-typed token. An ambiguous query lists the candidates instead
  of guessing. The choice survives the agent child being rebuilt — a crash or an idle eviction
  re-applies it over `agents[].model` on the next `session/new` — and is cleared by `/new` or a
  rebind to another agent, like the rest of that agent's per-conversation state.

  A native spelling still wins: `/model` on claude reaches claude's own model UI. And the
  fallback is a harness LIST rather than a flag, populated only from what was probed — `agy`
  speaks no ACP, so it keeps the honest "not supported" instead of a "no numbers yet" that
  would never resolve.

- **A Feishu topic (话题) is its own conversation.** Lark was the one platform with a real
  thread model that agent-anywhere flattened: the profile reported no lane, so every topic in
  a chat collapsed onto the chat root — one session, one agent binding, and every reply posted
  outside the topic that asked for it. Topics now behave exactly like Telegram topics and Slack
  threads: their own conversation key under `scope: per_thread`, their own `/oc` binding, the
  participated-thread mention exemption, and an address (`<chat>/<thread>`) that
  `chat.channels`, `freeResponseChannels` and `--channel` all accept.

  Getting *into* one is the awkward part, and worth writing down: Feishu's send API has no
  `receive_id_type` for a topic, so a message can only enter by replying to another message
  already inside it. The profile therefore remembers a reply anchor per topic — learned from
  every inbound message and refreshed by every send — and looks one up through the thread
  history API only on a cold miss (a fresh daemon, or a reverse command aimed at a topic
  nobody has spoken in yet). A topic with no reachable anchor raises an error naming it rather
  than quietly posting the agent's answer to the whole chat. `sendFile` carries the lane twice
  on purpose: the adapter's encoder posts the caption and the file separately and drops the
  quote in between, so a single one would thread the caption and leak the file.

  `autoThread: perTurn` works on Lark too. Unlike Telegram, Feishu cannot name an empty topic
  — one exists only once a message opens it — so the thread name is posted as that opening
  message.

### Fixed

- **Clicking a harness-picker button did nothing.** `/oc` posted opencode's commands as
  buttons and a tap produced no reply, no reaction, and no change to the menu. Two causes,
  both silent by construction:

  Telegram's Satori adapter sets `session.messageId` to the **`callback_query` id** on a
  click — not a message id at all — while `ButtonInteraction.messageId` is contractually the
  message the button is on. The click ack (`→ /customize-opencode`) therefore edited a
  non-existent message, 400ed, and was swallowed by the best-effort `catch`; the same bogus
  id also killed the 👀/✅ lifecycle reactions on the resulting turn. So the command *did*
  run, with every trace of it having run suppressed. The ack now edits the menu message
  captured at send time, and the Telegram profile corrects the field at the source
  (`rawCallbackMessageId`).

  Second, a click on an expired menu — the one-shot already consumed, or the daemon restarted
  since (`pendingPicks` is in-memory) — returned silently, which from the chat looks exactly
  like a dead button. It now says so.

  The whole click path had no test coverage; it does now (`daemon/picker-click.test.ts`).

## [0.4.0] - 2026-09-03

### Changed (breaking) — the registered command menu

- **Agent commands are short, and they work without config.** The per-harness entries
  registered into the platform menu were the harness enum value leaking into the UI
  (`/claude`, `/opencode`) — long to type on a phone, and *inert*: they only switched agents
  if an operator had separately hand-written a `when: { command: oc }` rule, so on a fresh
  install tapping one forwarded the literal text `/opencode` to whichever agent was bound.

  They are now `/cc`, `/oc`, `/cx`, `/gm`, `/agy` (claude, opencode, codex, gemini,
  Antigravity), and the daemon resolves them itself — each selects the first configured agent
  of that harness. A hand-written `when.command` rule still outranks the built-in table, so
  existing configs behave exactly as before. The full harness name (`/opencode`) is still
  accepted when typed; it is simply no longer registered, so it costs no menu slot.

- **A bare agent command now opens that harness's own command menu.** `/oc <prompt>` switches
  and asks, as always; `/oc` alone switches and then lists opencode's own commands as buttons
  — which is what `/opencode` used to do. This replaces two things with one: the old picker
  refused to run unless the conversation was *already* on that harness, answering "does not
  apply here, switch with `/<agent>` first" — advice the command itself can now just follow.
  A harness that reports no command list (`agy`) confirms the binding instead of posting an
  empty menu.

  Supersedes 0.3.0's "a bare `/oc` rebinds and says so instead of acking usage".

- **`/agy` is registered.** It had been skipped entirely on the grounds that it reports no
  command list, which conflated "has a menu to show" with "is worth naming" — leaving the one
  harness a user most needs to reach by name with no entry at all. Those are now separate
  fields on the harness table.

  Supersedes 0.3.0's note that agy "gets no `/agy` picker entry": it has a registered command
  now, and only the menu half remains unavailable.

### Added

- **`/help`** — lists every command this gateway understands: its own (`/new`, `/clear`,
  `/help`), one line per configured agent, and the generic vocabulary **filtered to what the
  agent answering right now actually supports**, so it never advertises a `/compact` that the
  next tap will refuse. Built from the same tables that drive registration, so the help text
  and the platform menu cannot drift apart. Answered by the gateway; a harness's own `/help`
  remains one tap away inside its agent-command menu.

## [0.3.0] - 2026-09-03

### Changed (breaking) — conversations, topics and agent binding

- **A topic is now a conversation, and the agent answering it is sticky.**

  The bug: in one Telegram topic, `/oc hi` was answered by opencode and the very next plain
  message by claude — two agents, two empty contexts, one place. The agent id led the session
  key (`<agentId>:<platform>:c:<channel>`) *and* `routing.pipeline` was re-resolved on every
  message, so a follow-up matching no rule fell through to `routing.default` and computed a
  different key. The agent was part of a conversation's identity rather than a property of it,
  so a sticky binding was not expressible.

  Now the key carries no agent. A `when.command` rule (`/oc …`) **binds** the conversation;
  every plain message after it stays with that agent until someone types another `/<agent>`.
  Config chooses a conversation's first agent, the user chooses it thereafter. A bare `/oc`
  rebinds and says so instead of acking usage.

- **Switching agents never restarts your work.** `conversations.json` records, per conversation,
  the bound agent *and* each agent's own session id — so `/oc` → `/cc` → `/oc` resumes
  opencode's existing thread rather than starting the task over. The gateway is a chat client in
  front of the agent; only an explicit `/new` discards context, and it clears the whole
  conversation. Pre-existing `sessions.json` is migrated on first start, so nothing in flight
  restarts on upgrade.

- **`session.scope` now defaults to `per_thread`** (was `per_channel`), and `per_thread` finally
  does something: it was a verbatim copy of `per_channel`, differing only in a letter of the key.
  A Telegram topic / Slack thread / Discord thread is its own conversation, with the channel root
  separate. Set `scope: per_channel` for the old folding behavior.

- **Conversation identity is a struct, not a string.** A topic is a `(channel, thread)` pair, but
  the domain had one opaque `channelId`, so the pair was smuggled through as `"<chat>:<topic>"` —
  built in 5 places, decoded in 17, validated in none. Every path that forgot to decode sent to
  the wrong place, and because Telegram truncates a malformed `chat_id` leniently in private
  chats, half those failures were silent successes. `ConversationRef`/`ConversationAddress`
  replace it; the string form survives only for the `--channel` flag (`<channel>` or
  `<channel>/<thread>`) and the store key, each with one validating parser.

- **The platform seam is one method.** `isDirect`, `isThread`, `inboundChannelId` and
  `decodeChannelKey` collapse into `resolveConversation`, called on all three inbound paths, so a
  profile can no longer wire messages and forget button clicks, and the routing view cannot
  disagree with the addressing.

### Fixed (each previously reachable)

- **Slack threads were invisible inbound.** `isThread()` hardcoded `false` while the outbound side
  emitted thread addresses, so a reply typed inside a thread was routed as channel traffic — and
  answered in the channel.
- **`when.serverId` never matched.** `guildId` was never populated on the message path.
- **A native slash could route differently from the same text typed by hand.** The synthesized
  message carried no `isDirect`/`isThread`/`guildId`, so `when.chat` always read `group`.
- **`when: {chat: private}` had stopped matching** during this refactor (config says `private`,
  the domain says `direct`); caught by a ported test, fixed with an explicit mapping.
- **Telegram `create-thread` from inside a topic** sent `chat_id: "-100123:99"` (400 in a group,
  silent truncation in a DM) and returned a malformed triple whose lane parsed to `NaN`. It was
  the one outbound path that never decoded, and had no test.
- **`autoThread` opened a thread and abandoned it**: the user's first reply inside started a
  fresh, empty conversation. The thread is now adopted by the conversation that opened it.
- **`sendFile` received a decoded channel while every sibling received an undecoded one** — a
  contract mismatch waiting to be got wrong.

### Added
- **`harness: agy` preset**: Google's Antigravity CLI (the Gemini CLI successor). Unlike every
  other preset, `agy` has no ACP mode at all, so it is driven over its own documented headless
  `stream-json` protocol by a sibling runtime (`daemon/agent-agy.ts`) implementing the same
  `AgentFactory` contract — streaming, tool bubbles, multi-turn context, post-restart resume
  (via `--conversation`) and interrupt all behave as they do for the ACP harnesses. Requires the
  `agy` CLI on PATH; auth reuses its own Google sign-in from the OS keyring.

  Its own slash commands are disabled by default (`--disable-slash-commands`): in stream-json
  mode a CLI-answered slash such as `/model` aborts the entire session, which chat users would
  trip constantly. Pass `args: ["--disable-slash-commands=false"]` to opt back in. All default
  flags are overridable through `args`. Consequently agy gets no `/agy` picker entry and the
  generic vocabulary reports "unsupported" for it, rather than forwarding a name that would
  kill the session.

  Note: Google's FAQ states that third-party access to Antigravity violates its Terms of
  Service. This harness calls only agy's official headless interface and never handles
  credentials, but the daemon is still a non-Google client driving the account.

- **Text command routing**: `routing.pipeline` rules with `when.command` now match the leading
  `/name` of plain message text, so command routing works on every platform — no native
  slash-command support needed (previously `when.command` could never match: the command field
  was never populated on the message path). A rule that matches via `command` consumes the
  prefix — the routed agent receives only the rest of the message — and a bare `/name` is
  acked with a usage hint instead of starting an empty turn. Commands matching no rule still
  pass through to the agent untouched (`/model` etc. keep working).

- **`harness: opencode` preset**: OpenCode via its native ACP mode (`opencode acp`, per the
  ACP registry's official launch spec). Requires the opencode CLI on PATH; auth reuses its
  own login state.

- **DingTalk (钉钉) platform** (`type: dingtalk`, via `@satorijs/adapter-dingtalk`): org-internal
  robot with Stream mode by default (outbound WebSocket — no public callback URL), or
  `protocol: http` for a classic webhook. Outbound messages are `sampleMarkdown`, with agent
  CommonMark pre-rendered to DingTalk's markdown subset (tables→bullets, block regrouping for
  the "single `\n` is not a line break" quirk) and sent past the adapter's escaping encoder.
  DMs and group chats both work (group messages reach a robot only when @-mentioned, which the
  mention gate honors). No edit/reaction/typing/buttons — streaming degrades to chunked sends,
  and `ask` is unavailable on this platform.

- **Contributor documentation**: a root `AGENTS.md` (conventions, layering rules, security
  invariants, and an index) plus a `README.md` per module — `src/config`, `src/core`,
  `src/platform`, `src/daemon`, `src/ipc`, `src/commands`, `scripts`. Deliberately distributed
  rather than one file: each module's contract, invariants and extension steps live next to the
  code they describe, so a coding agent reading one module gets its rules without the other six.

### Fixed
- **noEdit platforms never delivered any reply** (DingTalk/QQ/LINE/WeCom — every platform without
  in-place message editing): the StreamBuffer's degraded path recorded mid-stream accumulations as
  "already delivered" without sending them, so the end-of-turn whole-send was skipped as
  "unchanged" and the agent's reply silently vanished. Masked in tests by the old non-empty
  streaming cursor (production streams with `cursor: ''`, making the mid-stream and final renders
  identical). The agent replied every time — the buffer just never flushed it.

- **`harness: codex` actually works now**: it spawned `codex acp`, but the codex CLI has no such
  subcommand — "acp" fell into the TUI, which dies headless with "stdin is not a terminal", so
  every turn failed with "ACP connection closed". The harness now spawns Zed's
  [codex-acp](https://www.npmjs.com/package/@zed-industries/codex-acp) adapter (a declared
  dependency, platform binary resolved directly); auth reuses the codex CLI's own login state.

### Changed
- ~~**Session keys are agent-qualified** (`<agentId>:<platform>:c:<channelId>` …)~~ — superseded
  within this same unreleased cycle, and never shipped. Agent-qualifying the key did stop one
  agent from capturing a channel forever, but it made the agent part of a conversation's
  *identity*: `/oc hi` and the plain message after it became two conversations in one place. The
  conversation refactor above keeps the property that motivated it (two agents in one channel
  don't share a context) while making the conversation, not the agent, the thing being named.

## [0.2.0] - 2026-07-10

### Added
- **Config reference for agents** (`skill/references/config.md`): a complete, schema-accurate
  reference for `config.yaml` (per-platform credentials, routing, session scopes, `access.allowFrom`,
  and what is deliberately not configurable), so an agent can safely edit the gateway config when
  asked from inside the chat.
- **README "Agent skill" section** with a one-line install via
  [vercel-labs/skills](https://github.com/vercel-labs/skills):
  `npx skills add https://github.com/l0ng-ai/agent-anywhere/tree/main/skill -g`.

### Changed
- **Bundled skill rewritten** against the actual implementation: per-command output contracts
  (`messageId` returns, TOON examples, `count: 0` empty state), platform capability fallbacks
  (`reply` degrades to a plain send; `edit-message`/`create-thread`/`ask` fail with
  `unsupported operation`), error handling (`error:`/`help:` on stdout), and a new
  gateway-diagnostics section (`doctor`, config editing, why the agent must never restart
  the daemon it runs inside).
- README reordered install-first: Features → Quick start → Agent skill → Platforms → Configuration.

## [0.1.0] - 2026-07-10

### Changed (design)
- **Removed the per-agent `permission` policy.** The daemon is a headless ACP client and now
  auto-approves every tool call — agents always run with full tool access. Restricting tools, if
  wanted, is delegated to the harness (via `agents[].args`/`env`). The daemon's only access control
  is `access.allowFrom` (who may trigger an agent at all).

### Security
- **Access-control warning.** Because agents always have full tool access, an empty `access.allowFrom`
  means anyone who can message the bot can drive them. `agent-anywhere start` and `agent-anywhere doctor` now warn
  loudly on an empty allowlist (non-blocking); the setup wizard prompts for it.
- **SSRF: redirects are re-validated.** Attachment downloads follow redirects manually and re-run the
  private-address guard on every hop (previously a 3xx could bounce past the initial check).
- Proxy URLs are credential-redacted before logging; session tokens are compared in constant time.

### Changed (agent CLI / AXI)
- **Command surface tightened.** Removed `send-image` (it was a strict subset of `send-file` — both
  encode via `h.file`, so the image never inlined) and `typing` (the daemon already maintains a typing
  keep-alive for the whole turn, so a manual command was dead weight). Added `edit-message <id> <text>`
  so an agent can update a message it sent earlier (e.g. a progress line) in place.
- **`agent-anywhere` with no args now runs `doctor`** (read-only self-check), not `start` — a bare invocation
  shows live state instead of accidentally launching a daemon (AXI §8). `start` is now an explicit
  subcommand; `doctor` prints a `bin:`/`description` header (AXI §10). Start the daemon with `agent-anywhere start`.
- **`fetch-messages --fields attachments`** now emits a separate `attachments[]{messageId,type,url,name}`
  table so an agent can download referenced images/files by URL; a hint flags messages that have
  attachments when the column wasn't requested.
- **Reverse commands now speak [TOON](https://toonformat.dev/) on stdout** (via `@toon-format/toon`),
  not raw JSON — ~40% fewer tokens for the agent that reads them. Conversion happens only at the CLI
  output boundary (`commands/reverse.ts`); the daemon keeps speaking plain JSON over IPC.
- **`fetch-messages` output is now AXI-shaped**: a minimal default schema (`messageId,userId,content`),
  opt-in extra columns via `--fields` (validated; `attachments` renders as a count), per-row content
  truncation to 500 chars (with a count of how many were clipped), a `count` aggregate, paging/widening
  `help` hints, and a definitive empty state (`count: 0` + note) instead of an ambiguous `[]`.
- **Errors go to stdout, structured.** Reverse-command failures, unreachable-daemon hints, usage errors,
  and the top-level catch now emit a TOON `error:`/`help:` on stdout (commander's stderr is redirected),
  so the invoking agent can actually read and act on them. `create-thread`/`send-message`/`reply` etc.
  return actionable fields (`threadId` + a `--channel` hint; `messageId` for follow-ups).

### Added
- **Hung-agent watchdog** (`session.turnTimeoutMs`, default 10 min): aborts a turn after prolonged
  agent silence and reaps the subprocess, so a stuck agent can't pin a session forever.
- In-channel error notices: a failed turn now posts a readable reason, not just a ❌ reaction.
- Bot offline/disconnect/reconnect logging in the Satori adapter.
- Test coverage tooling (`npm run test:coverage` with thresholds), ESLint flat config (`npm run lint`),
  and a GitHub Actions CI workflow (typecheck + lint + test + coverage).
- Table-driven tests for the security-critical pure functions (SSRF guard, filename sanitizer,
  permission gate, IPC request parser, token registry) and the config security gate.
- `LICENSE` (MIT) and this changelog.

### Changed
- Removed dead type imports across platform profiles; tightened a few `let`→`const`.
