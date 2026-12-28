# Settings from chat (`/setting`)

English | [简体中文](zh-CN/settings.md)

`/setting` edits **config.yaml itself**, so a change outlives the conversation and
the daemon — the counterpart to `/model`, which overrides one conversation until
it is reset. The alternative it replaces is reaching the machine, editing YAML,
and restarting the gateway.

| what | in config.yaml | accepts | takes effect |
|---|---|---|---|
| default agent | `routing.default` | any configured agent id | immediately |
| an agent's default model | `agents[].model`, or `podModels` for an agent a host's pod declares | that agent's reported models, any name, or `-` to clear | its next agent session (`/new` starts one) |
| an agent's [permission level](agents.md#permission-levels) | `agents[].permissions`, or `podPermissions` for an agent a host's pod declares | the levels that agent's harness has a mode for: `plan`, `ask`, `edits`, `auto`, `full` | immediately — running sessions switch mode, and the next request is answered the new way |
| confirm agent actions | `delegation.confirm` | `on`, `first`, `off` (default `on`) | immediately — governs sub-agent starts (`task-new`), agent-requested iteration changes (`iterate`), and cross-session sends (`sessions send`). `first` asks once per agent per conversation for sub-tasks (in memory only, so a restart, another conversation, or a change of tier asks again; two levels down and merging iterations still ask). `off` runs your own agents' actions at once and posts a record; external coordination topics still ask |
| idle reclaim window | `session.idleTimeoutMs` | `off`, `15m`, `4h`, … | immediately |
| [how long after which](scheduled-tasks.md#when-the-next-run-is-a-long-way-off) an agent is advised to use a new session for a scheduled prompt (also used for the fixed-session reminder in the web task form) | `schedule.keepContextMs` | `5m`, `15m`, `30m`, `50m`, `2h`, any other duration, or `off` (default `50m`) | immediately — the next task an agent registers or changes, or when the web task form is opened |
| conversation scope | `session.scope` | `per_thread`, `per_channel`, `per_user`, `shared` | after a restart |
| live streaming | `stream.enabled` | `on`, `off` (default `off`) | immediately — the next reply |
| confirm voice transcripts | `voice.confirm` | `on`, `off` (default `on`; only with a `voice:` block) | immediately — the next voice message |
| clean up voice transcripts | `voice.cleanup` | `on`, `off` (default `on`; only with a `voice:` block) | immediately — the next voice message |
| auto review | `review.agent` | `off`, or an agent id | immediately — the next sweep, within a minute |
| review model | `review.model` | the reviewer's reported models, any name, or `-` to follow the reviewer's own | immediately — the next review |
| who does what in an [iteration](iterations.md) | `iterate.main`, `iterate.worker`, `iterate.reviewer`, each with `agent`, `model` and `effort` | any configured agent id, that agent's models and effort levels, any name, or `-` to clear | the next conversation an iteration starts for that role |
| language | `locale` | `en`, `zh-CN` | immediately |

```
/setting                       →  the whole screen (a settings page in the web UI, buttons elsewhere)
/setting idle                  →  what that one accepts, and its current value
/setting idle 4h               →  set it, on any platform
/setting keep-context 2h       →  how long after which a scheduled prompt should get a new session
/setting model.cc opus         →  the model an agent starts its sessions with
/setting permissions.cx ask    →  how much an agent may do without you
/setting iterate.worker.agent cx   →  who does the work in an iteration
```

Where buttons can be posted *and* replaced (Discord, Telegram, Slack, Lark) the
bare form opens a two-level menu — tap a setting, tap a value, and the screen
returns to the list with the new value on it. Everywhere else the same commands
work as text. A long list of models is paged, and a name your harness accepts but
never advertised (`opusplan`) is taken as typed.

In the web UI `/setting` is a settings page: **All settings** in the ⚙ menu at the
foot of the topic list opens it, and typing `/setting` does the same. It is one
column of sections — Agents, Sub-agents, Conversations, Replies, Voice, Reviews, Iterations, General — and
each row is changed in place with the control that fits it:

- **on/off** (live streaming, the two voice switches) is a
  switch: one tap writes it;
- **a short list** is a segmented control with the current value in white on blue (idle reclaim: off, 15m, 1h, 4h, 12h; any other duration is typed, as `/setting idle 90m`) or a
  dropdown (default agent, conversation scope), written as soon as you pick;
- **the agents** are cards under **Agents**, one per agent, under a heading per
  machine when they run on more than one. A card shows the agent's id, its harness
  (in a colour of its own, the same on every card of that harness), its model and
  its permission level; *this topic* marks the agent answering the topic you opened
  the page from, and *default* the one a new conversation gets. A value that is not
  set is in italics and is what applies (*harness default*, or the level the agent
  is at). Tap a card to open it — one at a time:
  - **Model** is the whole model id, with a pod's value marked as such. Tapping it
    opens that agent's models, with the current one ticked, and a field that filters
    them as you type and takes a name the list does not have (**Use**); coming back
    lands on the same card, still open.
  - **Permissions** is the levels its harness has a mode for, side by side (a
    dropdown where one has a long name), with what the chosen level does under it —
    or the level as plain text where it is the only one.
  - **Instructions**, with the [instruction editor](instructions.md#editing-them-in-the-web-ui)
    on: every file that agent reads — the shared ones kept on the gateway, marked with who
    reads them and how many (`every Claude Code agent`, or `the claude layer` when another
    kind of agent shares it), then its own on its machine. A layer file no agent reads — left
    by an agent that is gone, or one whose delivery is off — is listed once under the cards, as
    *Instructions no agent reads* — or at the foot of the page when there are no agent cards.

What each change did is said in a banner at the top — saved, already set, or why
it was refused — and a request that never reached the gateway puts the control
back and says so. The page says where these live — config.yaml, every topic —
because none of them is the topic's own: `/model` and `/agent` are how one topic
differs. A change applies at once unless its row says otherwise: a model applies
from that agent's next session, and conversation scope is marked *after restart*. The page is not a message in the transcript: a typed `/setting` stays as
your message, the page does not.

**Any agent's model list, not only the one answering here.** A list comes from a
running session of that agent, so where none is running the gateway starts one just
to ask, then stops it — a second or two, once per agent until it is redefined — and
the screen says *Asking … for its models* meanwhile. An agent whose harness offers
no model choice, or that does not start, says which, and a name can still be typed.

**Permissions** is a setting on each agent's card. Its levels are the ones that agent's harness has a
mode for, so they come from a running session the same way a model list does: until the gateway
knows them the field opens a screen of its own, which asks (*Asking … for its modes*), and from
then on the levels are on the card itself. Each level names the harness's mode it means — *ask
(Read-only)* on Codex, *ask (Manual)* on Claude Code. Changing it from chat is safe enough to offer
because only a person reaches `/setting` — nothing an agent sends, schedules or hands a sub-agent is
read as a command — and anyone who can type here could already answer the agent's permission
buttons.

**An agent a host's pod declares** (`<id>@<host>`, see [remote hosts](remote-hosts.md))
is set the same way. Its value is written to `podModels` in the gateway's config.yaml,
over the `model:` in the host's pod.yaml, and the row says whether the value is the
pod's or set here; clearing it goes back to the pod's. Which model a conversation
starts with, from highest: its `/model` → `podModels` → pod.yaml → the harness's
default.

**Auto review** is set here too. `/setting review.agent ag@buildbox` turns it on,
`/setting review.agent off` turns it off, and the row offers every agent: what a
reviewer may do is decided by the review, not the agent — its tools are switched off
where the harness allows it and every permission it asks for is refused. Naming an
agent replaces a `review.api` endpoint, which is set in config.yaml only, beside its
key. `/setting review.model` gives reviews a model of their own; left unset, reviews
use the reviewer's own model, which the row says as *agent's own*; with an endpoint,
its model is `review.api.model` and the row only shows it. The list offered is that reviewer's, and when it cannot
be obtained the name is taken as typed. Both fields are read from the live config
at the start of every sweep, so a change lands within a minute — no restart. The
reviewer is checked against the agents config.yaml and each host's pod.yaml
actually declare, not only against the running config, so a row left behind by a
failed `/reload` is refused instead of being written into a file the next start
would reject. See [auto review](skills.md#auto-review).

**Iterations** has a row for each of the three agents of an [iteration](iterations.md): the main
agent, the worker and the reviewer, each with its agent, its model and its thinking effort side by
side. They apply to every iteration that follows the default for that role. A role with no agent
chosen goes to the default agent; choose one to be able to set its model and effort, which are cleared
again when you change the agent, since they were chosen for the other one. The effort levels listed are
those of the agent's own model, asked for with its models, and any other can be typed. The key is the
one in config.yaml: `/setting iterate.reviewer.effort high`.

Each answer says **when** the change lands, because they differ: the scope is
written but not applied until a restart, since changing what counts as one
conversation while conversations are open would silently re-identify all of them.

The rest of the file stays hand-edited on purpose, and `/setting` says so by name
rather than pretending the key does not exist. `access.allowFrom` is the one worth
spelling out: one wrong value there locks you out of the very surface you would
use to fix it.

Writes go through the YAML document, so your comments, key order and `${VAR}`
templates survive untouched, and a change is validated against the whole config
before the file is written — `/setting` will not leave you a config.yaml that
fails to load on the next restart.

`/setting` is also where [scheduled tasks](scheduled-tasks.md) are managed.
