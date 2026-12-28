# Scheduled tasks

English | [简体中文](zh-CN/scheduled-tasks.md)

Ask for it in plain words — *"every morning at 8, summarise the overnight CI failures"*,
*"in 30 minutes, run the backup and tell me how it went"* — and the agent registers a task the
gateway keeps. Tasks survive the agent's process being reclaimed and the daemon restarting,
which the harnesses' own schedulers do not.

| kind | what runs | where it answers |
|---|---|---|
| prompt, **fixed session** (default) | a turn in this conversation, by its agent — context accumulates, you can follow up in place | here, for **24 h** from registration; then it is marked expired |
| prompt, **new session** | a fresh session each run, by any agent | a new topic per run where the platform can open one without a message (the web UI, a Telegram forum group), else this chat; no time limit |
| prompt, **daily session** | one session per day: the first run opens it, later runs that day join it | its own topic per day, named with the date; needs a platform that can open a topic without a message (the web UI, a Telegram forum group); no time limit |
| **bash** | a command, run by the gateway itself — no agent (or wakes the conversation's agent with `--wake`) | exit code, duration and the end of the output, long output attached — in a new topic per run where the platform can open one, unless `--channel` names a conversation to post into (or `--session daily` asks for one topic a day); with `--wake`, matching runs post here and also wake the agent for up to 24 h |

Output can go to any chat the gateway has answered in, on any platform (`fleetherd
channels` lists them). A run the gateway missed by less than an hour — it was restarting — is
made when it comes back; older is recorded as missed. Every change posts a card with the task's
details, written by the gateway rather than the agent, so what you read is what will run — in the
conversation the change was made in and in the one the task posts to, if that is one that takes
messages ([below](#when-there-is-no-topic-to-post-in)). A new task's card quotes the
prompt in full rather than cut at the first 200 characters. An edit's card says what changed —
`Changed: Prompt, When` under its header — and quotes the prompt in full only when the edit changed
it; one it left alone is a single `Prompt: unchanged` line, and an edit that changed nothing says
only that. A pause, resume or delete card names the task and where it posts, without the prompt.
The web UI draws the card as a card: the task's name, id and state in its header, the details in
two columns, and the prompt or command as written, folded to its first five lines until you open
it. On an edit's card each changed detail is marked and shown old → new, the rest dimmed, and a
changed prompt is shown as a line diff above the new text in full; a prompt the edit left alone is
folded away.

### When the next run is a long way off

A model keeps a conversation it has just read in a cache for a while, commonly up to an hour. A prompt that runs in the same
conversation after that pays full price to read all of it again. So when an agent registers a **fixed-session** prompt whose
first run is more than **50 minutes** away, or two of whose runs in its 24 hours are further apart than that, the gateway
turns it down once and says what to do instead: use `--session new` (or `daily`, when it recurs) and write the background
into the prompt, because a new session cannot see the conversation. `--at +30m` and `*/30 * * * *` are not affected; `--at +3h`
and `0 */3 * * *` are.

It is advice, not a ban. When the task does need the conversation, the agent says why on the command line, and it is registered
and runs there like any other:

```bash
fleetherd schedule add --at +3h --prompt "Compare with the numbers above" --keep-context "it needs the table we just worked out"
```

The reason, at most 200 characters, is on the task's card, on its page in the web UI and in `schedule show`. The `schedule` tool has no such parameter, so
an agent that used it is told the command, with the `--channel` it gave; a program on the [MCP entrance](external-mcp.md) has
no command line and is told only of the new session. An edit is checked the same way when it changes the time, the session,
where the task posts, or turns a command into a prompt, and a reason given before stands while the task stays in its
conversation. Tasks registered earlier are left as they are, and so is what you add or change on the web page: with **In its topic** and runs that
far apart, the form says what it costs, and saves the task all the same. `--bash --wake`
and `schedule background` are not checked: they go on with work already in hand.

Change the 50 minutes under `/setting keep-context` or on the settings page (`schedule.keepContextMs` in
[config.yaml](configuration.md)); `off` checks nothing. Set it to about how long your model's cache lasts. It is one value for
every agent.

### When there is no topic to post in

In the web UI only a topic takes messages; `web:main`, the channel itself, does not. A task may still
be registered there, or post to a topic you have since deleted:

- **Results** get a topic of their own. Each run opens a new one, as `--session new` does, whether the
  task asked for that or not. With `--wake`, the agent is woken in it.
- **Failures** that have no topic, runs that were skipped or missed, and a task that expired are said
  in the task's alert topic, `⏰ <name> · alerts`. It is opened the first time there is something to
  say, used from then on, and opened again if you delete it. No agent runs in it, and it stays when
  the task is deleted. You find it under **Sessions**, with the task's runs.
- **Cards** are not posted there. The conversation the change was made in has the card, and the task's
  page shows the task.

Nothing is sent to the conversation the task was registered in unless the task posts there. If the
alert topic cannot be opened either, the run's record says `the result was not delivered`, and why: on
the task's page, in `schedule show` and in `list`. Chats whose channel takes messages (Telegram,
Discord, Slack, Lark and the rest) are posted to directly.

### A topic for every run on the web UI

A task that posts to the web UI leaves a topic for every run that was made, commands with no agent included, and you find
them all under **Sessions**: one per run, or one a day with `--session daily`. What it says is the same either way: the exit
code, how long it took and the end of the output, or that there was none, with the log attached when it is long.

`--notify` says only **which of them you are told of**. A run it does not pick is a **quiet run**: it is not unread, not
pushed, not marked failed, not in the topic list and not under **Needs you**, and it does not move its task up the list.
You are told of the others exactly as before.

- **A task that posts into a topic you named** (`--channel`) posts there as `--notify` says, and also leaves a quiet copy
  in **Sessions**, one topic a day.
- **A command a conversation waits for** (`schedule background`, or `--wake` in its own conversation) opens none: what
  there is to say is said in that conversation, and the run's **Open** leads there.
- **A run that was skipped or missed** was not made and has no topic; what happens when there is
  [nowhere to post](#when-there-is-no-topic-to-post-in) or a [host is offline](#when-the-host-is-offline) is unchanged.
- **You can go on in any of them.** The default agent answers, as in every command's topic. Until you say something no
  agent runs there.

Quiet runs do not pile up. A task keeps the topics of its last 30, and when the topic list is full
([`maxTopics`](web-ui.md)) they are the first to go, before any other topic. One you opened, starred or spoke in does not
count among them. A run whose topic was cleared keeps its line on the task's page, with its result and the end of its
output there and the full log of the last 20.

With none of them left in a full list, a quiet run takes the place only of an older run that you opened, that did not fail
and that you said nothing in, and never of one with sub-agents under it. A conversation, or a failure or result you have not
read, never goes for it: if nothing else can, it has no topic, and its line on the task's page says so. A run you are told of
needs a topic, so it may take that of any older run you said nothing in, those you need not look at first, and a conversation's
only when there is none.

In the other chat apps nothing changes: a new topic rings there, so a run `--notify` does not pick posts nothing.

### When a run fails

A run that does not deliver says so in the conversation it posts to, as one line:
`⏰ #id name failed at 09:26 — reason`. That covers a turn that ended failed (which used to leave
the start notice as the only message), a run skipped because the previous one of the same task was
still going, and one missed because the gateway was down. A prompt run the model declined
(`stopReason: refusal`) is recorded as `refused`, not `ok`: nothing broke, and the line says it can
simply run again or the prompt be reworded. A run whose agent could not do the job — a tool
missing, the data not there — but answered anyway would read `ok`, so the agent says so with
`fleetherd schedule fail "<why>"` from inside that run's turn: the run is recorded `failed` with
`reported by the agent: <why>`, in `show`, in `list` and in the line above. Outside a scheduled
run, or in a person's turn in the same topic, it is refused. The same reason twice in a row is
reported once, so a task that keeps failing does not fill the chat. `schedule show <id>` prints the
last 20 runs — when each ran, how it ended, how long it took, and the topic its output went to —
so "how did the last few days go" is one command, not a reading of the conversation library per
day. Missed and skipped runs are in that list too. Every bash run — including those that posted
nothing in the chat (`--notify never`, a conditional `--notify`, or a `--wake-on` that did not match) — also keeps its
log stamp and the last 2 KB of output, and `fleetherd schedule log <id> [--run <n>]` prints the
full log of the `n`th most recent run (`1` by default, truncated to the tail if oversized, or
explaining why a run has no log or was rotated out). A prompt run keeps the last 2 KB of the
reply it ended on instead: `schedule log` prints that with the conversation the run happened in,
which `fleetherd sessions read` opens whole. While a run is going, `list` and `show` say so in their
`running` column — *since 2026-12-18 21:03:06, 8m so far, times out at 1.0h* — and `log` says it too,
beside the last run that ended (or, before the first one ends, instead of it).

In the web UI a failed command also asks for you, as a failed agent turn does: the topic the task
opened for it (the run's own, or the day's) is marked failed, stands under **Failed** at the top of the
topic list and under **Needs you** in **Sessions** with the reason beside it, and is pushed to your
devices. Once you have opened it, it leaves the topic list and goes back to its place in **Sessions**.
What asks for you and what does not:

| the run | asks for you |
|---|---|
| the command never finished: it could not start, its host could not be reached or [stayed away](#when-the-host-is-offline), it timed out, or a gateway restart cut it off | yes, with a `--notify` condition too, as long as the run posts something |
| the command ended with an exit code other than 0 | yes, unless `--notify` names a condition (`nonzero`, `zero`, `nonempty`, exit codes): then you have said yourself what the codes mean |
| it was missed, or failed with no topic of its own to say so in, and its alert topic says it (commands and prompts alike) | yes, in the alert topic |
| a prompt was not run because its agent's host stayed offline | yes, in the conversation it would have run in, else in the alert topic |
| it woke an agent (`--wake`, `schedule background`) | when that agent's turn fails, or leaves a reply to read |
| you stopped it, it was skipped because the previous run was still going, or the task has `--notify never` | no |

The same reason twice in a row asks once; after a run that went well it is news again. In a daily
topic, a later run that succeeds takes the task's own mark off, and leaves what an agent's turn left
there. A task that posts into a topic you named with `--channel` never changes how that topic stands.

To hear less: `--notify nonzero` still posts the output of every run that fails, and asks for you only
when the command never finished; `--notify never` tells you of no run and does not ask for you (an agent it
wakes still does). On the web UI the runs you are not told of still have [a topic each](#a-topic-for-every-run-on-the-web-ui).

### When the host is offline

A command with `--host`, or a prompt for an agent that runs on a host, needs that machine to be there:

- **Offline when the run is due.** The run waits up to **10 minutes** for the host. If it is back by
  then, the run is made as usual. If not, the run is recorded as failed, with
  `host "devbox" is offline: it did not come back within 10m, so this run was not made`, and it is
  void: it is not made up for once the host returns. The next run is made at its own time. A prompt that
  was not run gets no topic of its own: the failure is said in the conversation it would have run in,
  or in the task's alert topic when there is none yet.
- **Gone while the command runs.** The command carries on over there. If the host is back within the
  command's `--timeout` plus 10 minutes, you get the result as usual. If not, the run is recorded as
  failed and its result as unknown: the command may have finished, or not.

Such a failure is treated as any command that could not reach its host: it asks for you, is pushed, and
wakes the agent the task was to wake, while `--notify never` keeps it quiet. If that agent is on the offline
machine itself, its topic says so and asks for you, and the agent is woken, once however many runs
failed, when the machine is back (a gateway restart meanwhile forgets it). A host the gateway has not
reached since it started fails the run at once, with the reason. The 10 minutes cannot be changed.

### When the gateway goes down while a command runs

A restart or an update waits for a command on the gateway's own machine (`update --force` stops it), and
one on a host [goes on without the gateway](remote-hosts.md#when-the-gateway-restarts). If the gateway is
killed or crashes, or its machine restarts, nobody sees how such a command ends. The next gateway then
records the run as **interrupted**, with when it started, the reason and the output it had logged by then,
and says so once, where its result would have gone and as `--notify` has it:
`⏰ #id name · ⏹ the gateway went down while it ran, so the result is unknown; this run is not made again`.
An agent waiting for it (`schedule background`, `--wake`) is woken once with the same words, unless
`--wake-on` names a success or exit codes.

- **The command is not run again.** It may have done part of its work, or even have gone on by itself, so
  look before you start it again. A one-time task is over with it; a recurring one runs next at its own time.
- **If the command had ended and only its agent was still at work on the result**, the run is recorded the
  way the command ended, and the agent is not woken a second time.

A task that is over — its one run made, or its 24 hours up, paused or not — stays in the list for a
day and is then **archived**. `list` leaves archived tasks out and says how many there are;
`fleetherd schedule list --archived [n]` shows the last `n` to end (50 by default). `show`, `log` and
`rm` still take an archived task's id, but it cannot run or be changed again: add a new one. The
archive keeps a task, with its run logs, for 180 days, or less when all of it passes 200 MB — the
oldest go first. Deleting a task deletes its logs within the hour. A paused task with no time limit
is never archived. Resuming a paused one-time task whose scheduled time has already passed is
refused and leaves it paused so you can edit it to a future time first.

A daily task counts days in **its own time zone**, by each run's planned time: the first run of
2026-11-04 opens `⏰ name · 2026-11-04`, the rest of that day's runs reply into it, and the first
run of the 5th opens a new one. A run caught up after midnight still joins the day it was meant
for. Yesterday's topic is left as it is. The task remembers today's topic, so restarting the
gateway mid-day does not start a second conversation; if the topic is deleted, the next run opens
a new one — a platform that cannot say whether it still exists is caught when posting into it
fails, which clears the record. It cannot run where no topic can be opened: a target whose
platform cannot open one without a message is refused when the task is added. Telegram is the one
case that is knowable only at run time — only a forum supergroup has topics — so a run in an
ordinary group fails and says why, and consecutive runs failing the same way report it once
instead of on every run. A create that fails — or a topic that comes back empty — fails that run
and says so in the chat, rather than posting into a conversation nobody can reply into.

A **new-session** or **daily** task can name the model its conversations use with `--model <id>`.
The id must be one the agent's own `/model` list offers — `fleetherd task-agents <agent>` prints
that list: a name it does not offer is refused when the task is registered, and the error lists what it does offer. Its display
name is taken too, read the way `/model` reads one (in any case, or a part that fits only that model), and stored as the id. A harness with no model selector
cannot take one at all. Each conversation the task opens starts on that model — in a daily task,
when the day's session opens — and a model the agent refuses fails that run with the reason, never
a silent fallback to another model. A **fixed-session** task runs in your own conversation and
keeps that conversation's model (set it with `/model` there), so `--model` is refused for it. In a
daily topic, a `/model` you type during the day wins over the task's choice for the rest of that
day, including after the gateway restarts: the task records that the topic was set by hand and
stops applying its own model.

Change a task in place with `fleetherd schedule edit <id>` and any option `add` takes: `--agent`,
`--cwd`, `--host`, `--model`, `--cron` / `--at` / `--tz`, `--name`, `--tag`, `--priority`, `--prompt` or `--bash`,
`--timeout`, `--session` and `--channel`. For a long prompt, pass `--prompt -` and pipe it or use
a heredoc (`fleetherd schedule add ... --prompt - <<'EOF'` or `< prompt.md`), which works on both
local and remote hosts. What a task *is* can change too: `--prompt` turns a bash task into a prompt task (a
fixed session unless `--session` says otherwise, as with `add`), `--bash` turns a prompt task into a
command, `--session` changes the mode, and `--channel` moves where it posts. The id, the tags, the
run count, the run history and the last result stay whatever changed — the history still says what
each earlier run did and where — and the next run is computed from the edit under the new time
rule: a task edited to a time that already passed today waits for tomorrow instead of firing at
once. Anything you do not give stays, where the task's new shape has a place for it: a task turned
into a fixed session leaves its own directory and model behind (its topic's apply), one turned into
a command leaves its agent and model, and one turned into a prompt task leaves its timeout. A
fixed-session task keeps its 24-hour window while it stays in the same conversation; one that
becomes a fixed session — from another mode, or moved to another conversation — gets 24 hours from
the edit, as a new one would. A moved task's card is posted where it posted before as well as where
it posts now, and names `Posts to` among what changed. A daily task whose agent, directory or target changes cannot go on in the topic it
already opened today — a topic keeps its agent and its directory — so the next run opens a new topic
for the rest of the day, and the earlier one is left as it is.

`fleetherd schedule run <id>` runs a task once, now, without touching its schedule. With
`--wait` it answers when the run has ended, with the status, exit code and duration — and for a
prompt task the conversation it ran in and the last lines of its reply — instead of
leaving you (or an agent) to poll: `--wait 30m` waits that long, and bare `--wait` ten minutes.
When the wait runs out the answer says the run is still going; it finishes and posts its output as
any other run does. A wait is at most an hour and at least a second.

### Running a long command in the background

`fleetherd schedule background --bash '<command>'` (the `schedule` tool's `background` action) is for
a command that takes longer than the agent's turn can wait for — a build, a backup, a batch job. The
gateway runs it now, outside the agent's session, and when it ends wakes the agent in the same
conversation with its exit code and the end of its output, as [below](#waking-the-conversations-agent-from-a-bash-task).
The agent ends its turn instead of polling, and nothing it started dies with its process. It is a
one-time waking bash task — `--at +1s --wake` — with a `--timeout` of 1h unless given (include a unit: `ms`, `s`, `m`, or `h`, e.g. `90s`, `10m`, `2h`; between 1s and 6h);
it takes `--name`, `--tag`, `--priority`, `--cwd`, `--host`, `--wake-prompt` and `--channel`, and
refuses the rest of `add`'s options. While it runs, the web UI lists it among the conversation's
background tasks, where it can be stopped ([web UI](web-ui.md)); the **Scheduled** list keeps such
runs in a **Background commands** group of their own, folded. One running on a host goes on through a
gateway restart or update, and the restarted gateway wakes the agent when it ends
([When the gateway restarts](remote-hosts.md#when-the-gateway-restarts)). If the gateway is killed while one
runs on its own machine, the next one wakes the agent and says it was
[cut off](#when-the-gateway-goes-down-while-a-command-runs).

```bash
fleetherd schedule background --bash 'make release' --timeout 2h --name release
```

### Waking the conversation's agent from a bash task

Add `--wake` (or `--wake-on <rule>`) to a `--bash` task when a command's result should wake the
conversation's agent as a turn — for example, watching a pull request's checks, a CI run, or a
deploy — without teaching the gateway about any external service. When a run matches, the gateway
posts the result card to the chat and sends the run's output tail to that conversation's agent
under a single source-label line (`↳ Scheduled task "<name>" · exit <code> · <duration>`) and
nothing else.

- **Which runs wake (`--wake-on <rule>`)**: `any` (the default with `--wake`), `zero` (exit 0),
  `nonzero` (non-zero exit, signal, timeout, or spawn failure), or comma-separated exit codes such
  as `1,2`. Runs that do not match stay **quiet** in the chat so polling schedules do not spam the
  conversation, and in a new or daily session on the web UI they are kept as [quiet runs](#a-topic-for-every-run-on-the-web-ui); every run is still recorded in `lastRun` and `schedule show <id>`'s history. Pass
  `--wake-on off` on `schedule edit` to disable waking while keeping the bash task.
- **Stop-loss (`--wake-max <n>`)**: caps how many times the task may wake the agent (default **3**,
  max **100**), after which the task transitions to `done` and posts a notice, preventing an
  unbounded watch → fix → watch loop.
- **Lifetime and safety**: like a fixed-session prompt task, a waking bash task targets one
  conversation, lives **24 h** from registration (or from an edit that enables waking or moves it to
  another conversation), is refused on external coordination topics, and runs the woken turn under
  the agent's configured permission level.

Worked examples:

```bash
# Watch a pull request's checks once and wake the agent when they finish
fleetherd schedule add \
  --at +1s \
  --name "watch PR #42" \
  --bash 'gh pr checks 42 --watch' \
  --timeout 30m \
  --wake

# Fetch the end of a failed CI run's log and hand it back to the agent
fleetherd schedule add \
  --at +1s \
  --name "CI log 123456" \
  --bash 'gh run view 123456 --log-failed | tail -n 150' \
  --wake

# Poll every 5 minutes and wake only on failure, stopping after 3 wakes
fleetherd schedule add \
  --cron '*/5 * * * *' \
  --name "staging health" \
  --bash 'curl -sf https://staging.example.com/health' \
  --wake-on nonzero \
  --wake-max 3
```

Label a task with `--tag ci,release` when it is registered, or with `fleetherd schedule edit <id>
--tag …` later: up to five tags, each at most 24 characters, lowercased, made of letters (Chinese
included), digits and `- _ . /`. `edit` replaces the whole set, and `--tag ""` clears it. The tags
are shown under the task's name and on the card posted for the change; the web UI's Tasks list
filters by them.

Give a task a **priority** with `--priority <n>` — any whole number, 0 when not given. It orders the
web UI's **Sessions**: a task with a higher one comes first, and the tasks below a threshold (by
default, below 0) are folded into one **Low priority** group at the bottom. Push routine output — a
log every few minutes, a keep-alive — down with a negative number, and lift what someone has to read.
`edit --priority 0` puts a task back. The card shows a priority that is not 0, and `list` has it as
a column. The threshold is the web UI's, set per browser on its settings page (**Scheduled
sessions → Fold low-priority tasks**: a number, or off to fold nothing).

A task's directory is a path on one machine, and the task has to run on that machine. A `--cwd` is
a path on the machine you type the command on, and without one `add` takes your conversation's
directory. So when the task runs on another machine — an agent on a [remote host](remote-hosts.md)
— the command is refused rather than storing a directory that means something else there: an `add`
for that agent, an edit giving it a `--cwd`, and an edit moving a task to it with `--agent` while
the task keeps a directory from the old machine. `--host <id>` is the way through: it says the
`--cwd` you are giving belongs to that machine, and that path must be absolute — a relative one or
`~` would be resolved here, on the wrong machine — and the gateway checks it exists there before
storing anything; with no `--cwd` at all, `--host` makes the task start in that machine's own
default directory instead of this conversation's. Without `--host`, a `--cwd` is still read as this
machine's — run the command from a conversation on that machine if you would rather do it there
(moving a task, add a `--cwd` there). A task with no directory is not affected. A bash task runs on
the machine of the agent that registered it, where its directory came from, unless `--host` names
another — for a bash task `--host` is the machine that runs the command, on `add` and on `edit`.
`--host gateway` is the gateway's own machine, so `edit <id> --host gateway --cwd /srv/app` brings a
command back from a remote host.

Under default confirmation (`delegation.confirm: true` or `'first'`), only you, on the web UI's
Scheduled page, and the agents that run on the gateway's own machine can put a command there. An
agent on a remote host, or a program on the [external MCP entrance](external-mcp.md), is refused,
whether it named `--host gateway` or the command would have ended up there by default: it runs
commands on its own machine, or on another host it names, as before. It can still list, pause, run
and delete a task that runs on the gateway's machine, and change its time, name, notifications,
priority and tags, but not the command, its directory or its machine. When `delegation.confirm` is
`false`, an own agent on a remote host (including a trusted hosted topic bound to one) may also
register and edit commands on the gateway's machine; non-hosted external callers are still refused.

A command on the gateway's machine gets the gateway's environment without its secrets: the variables
in `<configDir>/.env` and those `config.yaml` refers to as `${VAR}` are left out. A command that needs
a secret reads it itself, from a file or a password store.

On the web UI, the clock in the right activity bar (opened with the button at the top-right corner
of the editor area) opens **Scheduled** in the side bar on the right,
beside the topic list, and the same clock closes it; on a phone the right side opens from the toggle
at the right end of the topic header, and its bottom tab bar has the clock. The sessions its runs opened are behind the button below it, **Sessions**. **Scheduled** shows collapsible task groups, plus "run now", a search field, filters and a sort. By default tasks are grouped by their first tag, in alphabetical order (a Chinese tag sorts under the initial of its pinyin, and a tag that starts with neither a letter nor a Chinese character comes after Z), with untagged tasks in **Uncategorized** at the end; **Filter** lets you switch **Group by** to **Type** (Agent vs Bash), **Agent**, or **None**, and each group header shows its task count and how many are failing. Expired and done tasks are folded into a single **Ended** group at the bottom (collapsed by default; temporarily expanded when searching or when **Status** is filtered to Ended only, without overwriting saved fold state). One-time waking bash tasks — what `schedule background` registers — are in a **Background commands** group of their own above it, running or ended, also folded until you open it; folded, its header says how many are running. Last comes **Archived**, the tasks that ended more than a day ago: opening it loads the latest hundred, **Show more** the next, and search and filters look through what is loaded. When the list is long enough to scroll, a column of initials runs down its right edge, one for each group (**#** for the rest, **Uncategorized** and **Ended** among them); click one, or drag along the column, to bring that group to the top — on a phone the letter under your finger shows beside it. Each row shows a compact recent-run health bar (oldest to newest on desktop; runs that went fine are grey, only a failed, interrupted or missed one has a colour) and a consecutive failure badge when failing. Under its name a row says when it runs in plain words — *Daily at 08:00*, *Every 30 min*, *Weekdays at 09:30*, *Once, Fri Dec 11, 10:30* (a cron with no plainer form is shown as written, and the time zone only when it is not your browser's) — then where it posts, how the last run went and its tags; on the right, the time left to its next run, or its state (Paused, Expired, Done). Every time on these pages is the task's own zone, written one way: *Today 08:00*, *Tomorrow 08:00*, or *Fri Dec 11, 10:30*, with the year only when it is not this one. The search matches the task's
name, its prompt or command, and its target. **Filter** narrows by **Status** — Running, Active,
Failing, Paused, and Ended (expired and done together) — and by **Tags**, which offers every tag in use plus
**Untagged**. The sort is Status (the default, the list's own order), Next run, Last run, Created or
Priority (highest first),
ascending or descending; a task with no next run, or one that has never run, stays at the bottom
either way. The keyword, filters, grouping, sort and group fold states are kept in this browser. A task is a row like a topic's:
its ⋯ holds Pause or Resume, Run now, Edit and Delete. Only **Scheduled** has this bar —
**Sessions** does not — and the **+** in the side bar's head, which adds a task.

A tap on a task opens **its page**. Its head says when it runs next and how the last run went, beside
the same actions as buttons. A summary below lists the schedule, the next run, the agent and model
(for a command: its machine, timeout, wake and notify rules), the session, where it posts — a tap
opens that topic — the directory, the priority, the tags and the id; a daily task's summary also links to the topic
it is using today. The tags are edited there — the × removes one, and typing in **+ tag** and
pressing Enter adds one. The prompt is shown the way a chat message is, Markdown and all, folded to
about twelve lines with **Show all** when it is longer; a command is shown as typed. Below is
**Runs**, the last twenty with how each ended, how long it took, and an **Open** for the topic it
posted into; a task that has not run yet says so in one line, with its first run. Bash runs can be
expanded inline to inspect their saved output tail, with a **Full log** link beside each row that
opens the complete log file in a reader tab beside the task, with **Download** for the file itself. On a phone the summary is one column and each run two lines.

**+** opens an empty form for a new task, and **Edit** — on the page, or in the row's ⋯ — the same
form filled from the task. It holds everything `schedule add` takes: what it runs (an agent prompt
or a bash command), the session (a new topic each run, one topic a day, or a turn in the topic it
posts to), the agent and the model, the machine a command runs on (the gateway's, or a [remote
host](remote-hosts.md)), the directory, a command's timeout (with a unit such as `90s`, `10m`, or `1h`), the time (a cron, or one run at a date
and time) and its zone, where it posts, the iteration its [results go to](#sending-the-results-to-an-iteration), the tags and the priority. **Posts to** lists the web UI's topics by name;
**Another chat…** takes any id `fleetherd channels` prints, so a task can post to Telegram or any
other chat the gateway has answered in. The form shows only the fields the kind and session you pick
have a place for: a fixed session has no directory or model of its own (they are its topic's,
changed with `/cd` and `/model` there), a daily task takes only a cron, and a command has no agent.
A new task starts on a new session, the gateway's time zone and agent, and the topic you are in.
Saving checks it by the same rules as `schedule add` or `schedule edit`, so a refusal says what the
CLI would, and an edit sends only what you changed. An empty model or directory goes back to the
agent's own. Click into the model field and it lists the agent's models, ids with their names —
the gateway starts a session of that agent to ask, as `/model` does, so not before — and a pick
fills in the id. A directory is a path on the machine the task runs on and must be absolute; it is
checked there before anything is stored. The conversation the task posts to gets the card, and a
task moved elsewhere also tells the conversation it left. A task that is running cannot be edited
until the run ends, and one that has expired or had its one run cannot be edited at all. Closing a
form with changes asks first, and so does its **Cancel**, where **Discard changes** (**Discard new
task** for a new one) throws them away. On a phone the same list is a drawer from the right, with the chat
still visible behind it and a tap on the dimmed area to close it. A task that runs in a new or daily
session opens topics; **Sessions**, the button below the clock, lists them. The ordinary topic list has
only those that ask you something, wait for your go-ahead or failed, with a clock in front of the title,
and only until you have answered or read them; of a task's failures it has the latest alone. In
**Sessions** they are grouped **by task**: one group per task, the highest priority
first and then the task whose run you were told of last, each folded to two lines — the task's name, how many runs,
when the latest ran, and the first line of what that run came to (a failure in red, a bash run with
no agent reply said so), with how many are unread, waiting for you or failed. Opened, a group lists
its runs by day, each with what it came to and any sub-agents it opened nested under it, and the
[runs you were not told of](#a-topic-for-every-run-on-the-web-ui) folded at the end as **Quiet runs**; those move no
group up. The tasks
below the fold threshold are in the **Low priority** group at the bottom, folded, its head still
counting what is unread or failed. **By day** beside the search lists the runs by day instead, each
by its task's name and time, in the same priority order within a day, the low ones folded at the end
of each day. Above either, as in the topic list, the runs that need you — a question, a
plan waiting for your [go-ahead](web-ui.md), a failure, or a result you have not opened — are listed under **Needs you**, and the ones still going (a turn, or a
sub-agent waiting on background work) under **Running**, each with its day and time; the rest follow
under **Idle**. A low-priority task's run is lifted only for a question, a plan or a failure. The choice and
which groups are open are kept in this browser.
`/setting` has a **⏰ Scheduled tasks** button everywhere: every task with its
next and last run, and pause, resume and delete (delete asks twice). Where there are no buttons,
`/setting schedule [pause|resume|delete|run <id>]` does the same by typing.

### Sending the results to an iteration

A task can feed an [iteration](iterations.md): a nightly test run, a scan of the logs, a look at what users wrote. In
the task's form on the web UI, **Results go to iteration** lists the iterations that have not ended; choose one, or
**None** to stop. The field is not there while you have no iteration. The task runs and posts as before, and each run
brings one thing more to that iteration's list:

- **a command its output**, the end of it when it is long, also when it wakes an agent and whatever `--notify` says;
- **a prompt the last reply** of that run's turn, the beginning of it when it is long.

At most 4,000 characters go there, and the text says how much was left out. A run that says nothing brings nothing, so
have a check print only what is wrong. Codes for colours are taken out. One that failed, timed out or was reported
failed brings what there is, and says so on the first line, with the reason where there is one. One that was stopped
brings nothing, and its record says so; so does the record of a run that was cut off because the gateway went away.

On the list it is marked **Rough**, under the task's name, and is worked out the next time jobs are picked. Where there is
nothing to do about it, the main agent crosses it off and says why; you find it under **Done**. While
nobody has done anything about it, the next result takes its place, so there is one for each task and not one for each
run. While jobs are being picked there may be two: the one that is being read, and the latest. A result that says the
same as the one before only changes its time, and has no jobs picked for it. One that says something else does, each
time, so leave out what changes with every run, like the time of day. A paused iteration, or one that is still being
set up, takes results too.

Once the iteration has ended or is deleted, the task goes on without it: its row and its page say **ended** or
**deleted**, and each run's record says that nothing was sent. An ended one you go on with takes results again.

**Under default confirmation (`delegation.confirm: true` or `'first'`), only you can connect a task, on the web UI.**
Agents see which iteration it is in `schedule list` and `show`, and any agent that tries to pass `--iterate` or change
what a connected task runs (its command, prompt, agent, model, session, directory or machine) is refused; it can still
change its time, name and tags, pause it and delete it. When `delegation.confirm` is `false`, an authorized own agent
can also pass `--iterate <id>` on `schedule add` / `edit` (`--iterate none` to disconnect; ended or unknown iterations
are still refused) and edit what a connected task runs, with an audit note posted in the iteration's main topic.
Non-hosted external callers, private agents, and an iteration's picker, worker, or reviewer (and their sub-agents) are
always refused. This guards the task, not what it runs: a script on the disk can be changed by any agent that can write
there.

## If `schedules.json` cannot be read

The tasks are kept in `schedules.json` in the gateway's config directory. If the gateway cannot read it
at start, or not all of it — cut short, edited wrong by hand, owned by another user after a run with
`sudo`, or written by a newer version than the one you went back to — it starts all the same:

- The file is renamed to `schedules.json.damaged-<time>` in the same directory, its content unchanged and
  closed to other users. The log says which file, why, and the new name. The gateway never touches that
  copy again.
- If only some of its tasks are bad, the log names each by its id with what is wrong with it, and every
  other task goes on as before. A task that could not be read does not run and is in no list.
- While the copy is there, no run log of a task that is not in the list is deleted. Once you have put it
  back or deleted it, that clearing resumes with the next start.
- If the file cannot be renamed, because it is mounted on its own into a container for instance, it is left
  as it is and nothing is written over it. The gateway works, but until the file can be moved it forgets at
  a restart which tasks were added or changed and which runs were made. It tries again with every change.
  The log says that too.

To get the lost tasks back:

1. Stop the gateway; a running one writes over the file you put back.
2. Repair the `.damaged-…` file: fix its owner or mode, complete the JSON, or correct what the log says is
   wrong with a task. A field an older version does not know can be deleted.
3. Rename it to `schedules.json` and start the gateway. The tasks are back with their ids, run counts,
   history and logs.

Step 3 puts every task back as it was when the file broke:

- **A task added since is gone**, and its run logs with it. To keep it, copy its entry from the `tasks` list
  of the current `schedules.json` into the repaired file first. A task deleted, paused or edited since is
  back as it was.
- **Runs that fell due since** go by the last run the restored file knows of. For each task only the latest
  counts: less than an hour ago, it is made at once; older, it is recorded as missed. That includes a run
  already made in the meantime, by a task that could be read: it is made a second time. A one-time task is
  treated the same.

When only some tasks were lost, you can avoid both. Instead of step 3, copy just their repaired entries into
the `tasks` list of the current `schedules.json`, each id once, and delete the `.damaged-…` file. Every other
task keeps what it has recorded since, and only the tasks you copied catch up.
