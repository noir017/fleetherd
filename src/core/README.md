# `src/core/` — platform-agnostic logic

The pure layer. Every decision here is made from its inputs alone: **no clock, no
`process.env`, no IO, no globals.** Anything time- or IO-dependent is injected
(`now()`, `schedule()`, `download()`, `save()`).

That constraint is the whole point of the module. It means every branch is reachable in
a unit test without mocking the Satori stack or an agent subprocess, and it is why
`core/` sits below `platform/` and `daemon/` in the
[dependency stack](../../AGENTS.md#layering). `core/` imports only `types.ts` and
`config/schema.ts` — for types, and in `settings.ts`, `permission-levels.ts` and `i18n/index.ts` for
its lists and lookups (`PERMISSION_LEVELS`, `LOCALES`, `findAgent`, …). `src/layering.test.ts` holds
that.

**Do not add an import of `platform/`, `daemon/` or any Satori package here.** If a piece of logic
needs a platform capability, take it as a parameter or a DI interface — that is how
`StreamBuffer` gets `StreamSink`, `ToolRenderer` gets `BubbleSink`, `InboundMerger` gets
`MergerDeps`, and `ingestAttachments` gets `AttachmentIngestDeps`.

## `conversation.ts` — what "where" means

The type the whole gateway is organized around. A chat platform's location is not always
one id: a Telegram topic and a Slack thread are a `(channel, lane)` **pair**, where the
lane is a separate wire parameter. `ConversationRef` models that as a struct
(`platform` / `channel` / `thread?` / `space?` / `kind` / `user`), and
`ConversationAddress` is the subset an outbound call puts on the wire.

It replaced a composite string (`"<chat>:<topic>"` stuffed into a single `channelId`)
that was built in 5 places, decoded in 17, and validated in none — so any path that
forgot to decode sent to the wrong place, silently in private chats. The string form now
survives at exactly two boundaries, each with one tested formatter and one **validating**
parser: the `--channel` CLI flag and the persisted store key.

`conversationKey(scope, ref)` carries **no agent id**. That absence is deliberate and is
the fix for the reported bug: when the agent led the key, `/oc hi` and the plain message
after it were two conversations in one topic. Who answers is a mutable property *of* a
conversation, not part of its name — see [`daemon/README.md`](../daemon/README.md).

## Files

| File | Role |
|---|---|
| `conversation.ts` | Conversation identity: `ConversationRef` / `ConversationAddress`, the key function, the address parser, and the platform-qualified target (`tg:586/8068`) `--channel` accepts |
| `channel-list.ts` | `fleetherd channels` as data: the places a turn has run, in the qualified id form, roots first then recent topics |
| `schedule.ts` | Scheduled tasks as data: building one from `schedule add`, changing one with `schedule edit`, when it runs next, catch-up and expiry, every sentence about one |
| `schedule-time.ts` | When a task runs, from its cron or one time alone, and the rule on long gaps. The web UI's page bundles it, so it imports nothing a browser has not got |
| `schedule-result.ts` | What a run of a scheduled task puts on an iteration's list: the end of a command's output, the beginning of an agent's reply |
| `iterate-list.ts` | What is on an iteration's list, as types: the states and sources of an entry, and what a queued one waits for |
| `iterate-record.ts` | What stays on record of a job: what was asked, each step with its times and reasons, the short form the state keeps, and the steps as text |
| `iterate-check.ts` | Whether a job of an iteration is checked: who said so, whether that counts, and which one nobody looked at |
| `iterate-tally.ts` | What an iteration, a job or a step comes to: tallies that add up, how long a job took, and the words for both, for the gateway's texts and the page alike |
| `iterate-usage.ts` | What the agents of an iteration used: one turn against the last of its conversation, and the tallies as the gateway's text |
| `token-count.ts` | Adding up tokens |
| `iterate.ts` | An iteration as data: the state and what is read of it everywhere |
| `iterate-reduce.ts` | Every event of an iteration and `reduce`, the only writer of its state |
| `iterate-due.ts` | `stepsOf`: what is due in an iteration, for the main topic, each line and the picking, or what it waits for; and when jobs are picked and which is done next |
| `iterate-entries.ts` | The changes of the list `reduce` makes: one more on it, one written out, one crossed off |
| `iterate-when.ts` | The times an iteration goes by: its hours, when jobs are looked for and up to how many, what is still made up for |
| `iterate-routine.ts` | What has come due (`dueNow`), and its routines in `reduce` |
| `iterate-picking.ts` | The picking of jobs in `reduce`: how it begins, what it hands in, and what becomes of it |
| `iterate-merging.ts` | What of a checked job may land and whether the person is asked: documentation, listed paths, the project's checks, commits that went around the program |
| `iterate-messages.ts` | Every message the loop sends its agents, its records as text, the results card |
| `iterate-list.ts` | The list of jobs that are not over: the order they are handed out in, what each waits for, which two change the same place, who may do what to it |
| `iterate-entries.ts` | What `reduce` does to that list: one more, one written out, crossed off or moved, the small things of a check, and what a scheduled task brings |
| `iterate-work.ts` | What the worker and the checker are told of a job, and where changes may be made |
| `iterate-list-text.ts` | That list in words, for `iterate jobs` and for the messages |
| `iterate-pick.ts` | What the main agent is sent once there is a list: the one that picks, and before the person's first words in a main topic that was cleared |
| `iterate-hand-in.ts` | What an agent hands in, read from its command or a block at the end of its reply, and who may hand in what now |
| `iterate-request.ts` | What the name, agents and settings of an iteration may be, as shapes: for the page's requests and for `iterate set` alike |
| `iterate-typed.ts` | The settings as they are typed (`iterate set`, `new`), as `iterate show` prints them, and what a change comes to: which of it waits for the person's tap, and how they read it |
| `iterate-older.ts` | The state as versions 1 and 2 have it, and `fromOlder`, which makes it into this one's |
| `iterate-text.ts` | The small pieces those texts are made of, and how a job gets its name |
| `project-path.ts` | A file or directory of a project as a person writes it, the way git names it; imported by the page too, so it imports nothing |
| `named-docs.ts` | Which documents a project's agents are sent to by what their rule files say: by path, name, a list in braces, a pattern or a directory |
| `schedule-card.ts` | The card a task's change posts: built once as data (`taskCard`), said as chat text (`cardText`) or handed whole to a platform that draws it |
| `schedule-menu.ts` | `/setting` → ⏰ Scheduled tasks: the list, one task, the delete confirmation, their button ids |
| `inbound-gate.ts` | "Should we respond to this message?" — a pure decision tree |
| `inbound-merger.ts` | Per-conversation state machine: coalesce bursts, hand mid-turn messages to the turn or queue them, `/stop` |
| `stream-buffer.ts` | Outbound text: throttled in-place editing, chunking, backoff, degradation |
| `code-fence.ts` | A fenced code block across a message boundary: which fence a text leaves open, closing it, carrying it into the next message; and `fenced`, a block nothing in it can close |
| `tool-renderer.ts` | Tool-call bubbles: 4 modes × 2 grouping strategies |
| `outbound-pacer.ts` | One write budget per chat: token buckets, one FIFO, in-place edit coalescing |
| `outbound-errors.ts` | The four failure classes the delivery layer needs from the platforms |
| `runtime-footer.ts` | The `cc · 18k / 1M (2%) · claude-opus-4-5` tagline |
| `quota-view.ts` | What one conversation shows of its agent's shared quota reading: its account's pools, its model's marked, windows past their reset shown refilled |
| `busy-snapshot.ts` | The gateway's own `/usage` answer while a turn runs, and the note saying whose answer it is |
| `attachment-ingest.ts` | Inbound attachment orchestration (download/save injected) |
| `voice.ts` | Voice messages as data: what counts as one, container sniffing, the transcriber request and response, the confirmation card, the log fold |
| `command-translate.ts` | The generic slash vocabulary and its per-harness translation |
| `harness-facts.ts` | Exhaustive per-harness pure data (`HARNESS_FACTS`): display names, agent switch commands, generic native/local command maps, CLI-answered commands, effort hints, and permission-level mode tables |
| `skills-catalog.ts` | `/skills`: the bound agent's own commands as text |
| `settings.ts` | `/setting` as data: which config.yaml fields are editable, what they accept, when a change lands |
| `permission-levels.ts` | `agents[].permissions` as data: what each level asks of the gateway and which harness mode means it |
| `model-menu.ts` | `/model` as data: paging, labels, button ids, matching, and every string it says |
| `effort-menu.ts` | `/effort` as data: the one-page level menu, prefix matching, and the per-harness "no levels" answers |
| `workdir-menu.ts` | `/cd` as data: the same shape, for the directory a conversation works in |
| `paging.ts` | The platform-imposed shape of a button menu: page size, page arithmetic, label budget |
| `frecency.ts` | How often a thing was chosen, discounted by how long ago — what orders the `/cd` list |
| `button-id.ts` | The `<prefix><reqId>:<n>` button id grammar every menu shares |
| `turn-retry.ts` | The Retry buttons on a failed turn's ❌ notice (`rty:`); the input they resend is the daemon's (`daemon/failed-input.ts`) |
| `decision.ts` | Whether the end of a reply asks the person to say one of the operator's go-ahead words, by literal match, and the sentence before it |
| `topic-stage.ts` | Where a conversation stands for a person (answer / failed / decide / review / retrying / working / monitoring / idle), from facts alone; the line that goes with it; the continue backoff |
| `background-tasks.ts` | A session's background tasks (claude's AIR asyncTasks) and its harness's own subagents as a board: live ones kept until their own end, the last few ended kept apart; which kind the agent waits on (`holdsWork`, `isSleepTimer`, after T3 Code) |
| `agent-menu.ts` | `/agent` and the web UI's new-topic catalog: agents grouped by machine, matching a typed name |
| `title-namer.ts` | A topic's automatic name: the request to the namer model, cleaning its answer, the fallback from the first message |
| `plugin-roots.ts` | Shared `forbiddenPluginRoots` calculation (every Web UI `files.roots` plus every local agent `cwd` and `~/.fleetherd/agents/<id>`) used by Web UI and gateway plugin loaders (invariant 12) |
| `i18n/plugins.ts` | `en` / `zh-CN` strings for gateway plugin panel errors and settings save outcomes |
| `proxy.ts` | The one impure file — see below |

`proxy.ts` is the deliberate exception: it patches undici's global dispatcher and the
`ws` package so outbound HTTP/WebSocket honor `HTTPS_PROXY`. It reads env and mutates
globals, which no other file here does. It lives in `core/` because `platform/` is its
only consumer and it has no platform-specific content; `redactProxyUrl` (which strips
credentials before logging) is pure and tested.

## `inbound-gate.ts`

`shouldRespond(msg, config, context)` → `{ respond, reason }`. The `reason` string is
stable and asserted in tests and printed in logs — treat it as an interface.

Gating config is **split in two on purpose**:

- The deployment-facing half comes from `platforms.<id>.chat`:
  `requireMention`, `freeResponseChannels`, `ignoredChannels`, `allowBots`.
- The frozen half comes from `EXPERIENCE.inbound.gating`:
  `respondInDirect`, `threadParticipationExempt`.

`ConversationRegistry.gateFor(platformId)` assembles both into one `GateConfig`, per platform
instance. An unknown instance id falls back to "mention required" — the safe default.

Both channel lists are matched with `addressSelects` (`conversation.ts`), not string equality:
an entry naming a chat covers the chat **and its topics**, while `<chat>/<thread>` names one
lane. That is the same rule routing's `when.channelId` has always used, and it is not a
convenience — in a Feishu topic-mode group every message carries a freshly minted topic lane, so
under exact matching the chat id (the only thing an operator can write down) matched nothing:
`channels` silenced the bot in the allowlisted chat, and neither list could reach it.

`GateContext.hasActiveSession` is a proxy for "the bot is already participating in this
thread". The caller must read it **before** creating a merger, or it is always true once
a session exists and the thread-participation exemption is distorted. That ordering
constraint lives in `ConversationRegistry.route`; do not move the read.

## `inbound-merger.ts`

One instance per session. A three-phase state machine:

```
idle ──ingest──► collecting ──window elapsed──► running ──turn ends──► idle
                      ▲                            │  ▲
                      └──── queued batch ◄─────────┘  └── joined (steer)   (messages arriving mid-turn)
```

- **Collecting**: a sliding merge window (`mergeWindowMs`, default 1.5 s) coalesces
  rapid consecutive messages into one turn, capped by `maxMergeWindowMs` (5 s) so a
  steady typist cannot starve the turn forever. It is there for a chat app that splits a long text
  or sends a picture apart from its words; a message that arrives whole (`deps.isWhole`, the web UI)
  does not wait. It still goes through the timer, at 0 ms, so what `restore()` puts back in one tick
  is one turn.
- **Running**: a new message **never cancels the turn**. It is offered to the running turn
  (`deps.steer` → `SteerOutcome`): `joined` means the agent took it and will see it at its next
  natural point (between tool calls), so it is not run again and gets the turn's ✅/❌; `refused`
  sends it to the queue, which holds the **latest batch** — never dropped, never unbounded — and
  starts it as a fresh turn once this one ends. Offers are decided on a chain, strictly in arrival
  order, and once a message is queued everything after it queues too, so nothing overtakes it. An
  offer still undecided when its turn ends starts the next turn itself; until it is decided
  `isIdle()` stays false and `onIdle` is held back, so the registry never reclaims the child that
  next turn needs. Which harnesses can take a message mid-turn, and how, is the runtime's business
  (see [`daemon/acp-steering.ts`](../daemon/acp-steering.ts)).
- **Interrupt** is `/stop` (`interrupt()`) alone — through 2.0.0 every new message did it
  (`interruptOnNewMessage`). It trips the turn's `AbortSignal`; `TurnRunner` reads it to finalize
  the partial reply cleanly — no footer, no ✅ (a user must not see a ✅ on a turn that never
  finished, including on a message that had joined it). The queued backlog, any message still
  being offered, and the turn's own input while the agent has not been sent it (`deps.unsentInput`:
  the prompt being built, the agent starting — `outcome` is then `collecting`), is **kept**: not run as a turn of its own, not dropped, but put in front of the
  next batch the person starts. `interrupt()` returns a `StopReport` naming what it kept and what it
  dropped, and the caller says both in the chat (`stopInputNote`) — through 3.2.0 the backlog was
  dropped without a word, and a correction typed into a turn that went on after a stop was lost that way.
  A message that arrives after the stop, while the turn unwinds (`stopping`), is not offered to the
  dying turn; it starts the next one as soon as it ends. A `/stop` mid merge window drops the batch;
  a `/stop` with nothing running drops what an earlier one kept. `dropKept()` is `/new`'s.
- **Lifecycle reactions**: 👀 received, ✅ done, ❌ error, gated by `reactionsEnabled`
  (`display.reactions.enabled`) independently of the emoji themselves, which stay
  frozen.
- **`runningSince()`**: when the running turn began, on the injected clock — undefined while idle
  *or* collecting, since a batch in its merge window is busy but has not started. Read only by a
  busy `/usage`, to say how long the turn has been going.
- **Solo turns** (`enqueueSolo`): input nobody typed — a scheduled task firing. It runs as a
  batch of one, is never offered to a running turn, waits behind it and behind the user's
  own queued messages (a person waiting outranks a clock), gets no reactions, and resolves with
  how its turn ended. A message typed while it runs is offered to it like to any turn: the person
  is there, the schedule is not. `/stop` stops a running solo turn but keeps queued ones, since the
  backlog it keeps is what the user typed — and what it kept is never handed to a solo turn, only to
  the person's next batch.

## `schedule.ts` and `schedule-menu.ts`

Scheduled tasks as data — see [`daemon/README.md`](../daemon/README.md#scheduled-tasks) for the
running half. `buildTask` turns `schedule add` into a task or into a sentence naming the flag and
the fix (the reader is an agent that retries with whatever it is told). `editTask` changes an
existing one by merging it with what was given and running the result through the same `buildTask`
— so the rules are add's, word for word — then putting back what an edit must not touch: the id,
`createdAt`, the tags, the run count, the history, the last result and the state. An edit may change
what a task IS: `--prompt` on a bash task, `--bash` on a prompt task, `--session`, and the target
(the context's, as for add). What the task had carries over only where its new shape keeps a place
for it — `SHAPE_SETTINGS`, the table of which settings each of bash/fixed/new/daily keeps, checked
against `buildTask` setting by setting in the tests and handed to the web UI's form so it shows the
same fields. A fixed-session task keeps its original 24 h window only while it stays a fixed session
in the same conversation; one that becomes fixed (from another mode, or moved to another
conversation) gets add's window from the edit, and one that stops being fixed has none. A changed
time rule resets `lastPlannedAt` to now, so an edit never catches up a run that never existed; an
unchanged one keeps it — a change of kind or target included — so an edit cannot swallow a due run.
A daily task whose agent, directory or target changes, or that stops being daily, drops today's
`daySession`, because the topic keeps its agent and was opened under the old target: the next run
opens a new topic for the rest of the day. `decide` is the whole
timing policy: the next planned time strictly after the last one handled, catch-up to the
LATEST missed time within an hour, a fixed-session window of 24 h. Times are computed with
[croner](https://github.com/hexagon/croner) (MIT, no dependencies, time-zone and DST aware) given
an explicit reference date; nothing here reads a clock, and croner is constructed without a
callback so it arms no timer. `--at` accepts relative (`+30m`), clock (`08:00`, the next time the
clock reads it), wall-clock (`2026-10-01 08:00`, in `--tz`) and zoned ISO forms; a zoneless ISO
time is read as wall-clock in `--tz`, never silently as UTC. Displayed times carry seconds when
they are not on a minute — `11:28` for a run due at 11:28:28 once led the registering agent to
tell the user the task would fire early. A daily-session task keys its topic on
`formatDay(planned, tz)`: the task's own calendar day of the run's PLANNED time, so a catch-up
after midnight still joins the day it was meant for.

`withReason` is the rule on a prompt that comes back to a conversation long after its last turn: by then the
model's cache of it has most likely expired, and the run pays for the whole conversation again. A
fixed-session prompt with a gap over the context's `longGap.limitMs` (`schedule.keepContextMs`) — up to its
first run, or between two in its window — is refused once, with a new session as the way out and
`--keep-context "<why>"` as the way through; a reason is kept on the task (`keepContext`) for the card and
`schedule show` for as long as there is such a gap. It looks at times alone: no harness, no agent's cache
figures. `asker` says who gave the task: a person is never refused, and a caller from outside, which has no
command line, is not told of the option. The command it gives repeats the `--channel` as typed
(`longGap.given`), and the sentence names the conversation meant when that is not the asker's own. `editTask`
asks again only when the edit changes the time, the session, the kind or the target, or gives a reason
(`editedReason`), so renaming an old task never fails over it; a reason given before carries over within one
conversation. `longGapOf` leaps from run to run by the limit rather than through every one, because croner costs
about 1 ms a run and `* * * * *` has 1440 of them. It is in `schedule-time.ts` because the task form asks it too, in the
browser: there a person is told what a long gap costs and saves the task all the same.

`countsAsFailure` says which runs ask for a person: a command that never finished always does, an exit
code only where `--notify` names no condition, a notice when the run failed or was missed, and nothing
under `--notify never`, once a person stopped it, or when an agent's turn reports it.

`--model` is accepted only for a new- or daily-session task: the model belongs to the
conversations the task opens, not to the person's topic a fixed-session task runs in, so
`buildTask` refuses it there (and on a bash task, which has no model). A bash task's `--host` is the
machine it runs on (by default the registering agent's); `null` — `--host gateway` — is the gateway's
own machine. `describeRun` and
`taskView` carry it, so the card, the list, the panel and `schedule show` say what the run will
use.

`schedule-card.ts` is the card a register, edit, pause, resume or delete posts. `taskCard` builds it
as data — a header, the facts as label/value rows (inline markdown, in the gateway's language), the
prompt or command whole — and `cardText` says it as the chat message every platform got before:
the rows a line each and the prompt quoted in full. Rows only a page shows (directory, machine,
timeout, output rule, wake prompt) are in the data and left out of the text.
`ScheduleCard` lives in `types.ts` because it crosses to the platform (`SendOptions.schedule`).

An update is told against the task the edit started from. `taskChanges` names every field an edit
can change that differs — text, time, name, kind, agent, model, session, target, notify targets,
tags, directory, machine, timeout, output rule, wake settings, window, the reason for a long gap — and never run state. The
card lists them under its header, marks each row changed (with its old value) or not, and for a
changed text carries `lineDiff`: removed lines before added ones, two lines of context, longer
unchanged runs as one `skip`, and past 250k cells the middle said as all removed then all added.
The text quotes the prompt only where it is new to the reader — a registration, or an update that
changed it (the 2026-11-13 rule: a changed prompt is never cut); an update that left it is one
`Prompt: unchanged` line, one that changed nothing says only that, and pause, resume and delete say
which task and where without it.

`schedule-menu.ts` is the `/setting` → ⏰ task menu: list, one task, the delete confirmation,
and the append-only `sca:` action indices (a posted menu's buttons carry them).

## `iterate.ts`

The iteration loop (daemon README, *Iterations*) without the daemon, in `iterate.ts` and the `iterate-*.ts`
beside it. `reduce(state, event, now)` (`iterate-reduce.ts`) returns the next state, the records for the log and
what to say, and is the only thing that changes a state. `stepsOf(state, facts, now)` (`iterate-due.ts`) names
what is due, or what is being waited for and until when, for each of the things that go on side by side: the
main topic, each line of jobs, the picking. The facts are the few that are not in the
state: who is busy, whether the machine is away, a quota. The others import from `iterate.ts` and it from none
of them.

- **What is stored is what should happen, never what is going on.** A message that is owed is
  `turn: { sent: false }` and an effect has no entry of its own, so a restart needs no recovery: the same
  state gives the same step. At worst a message goes out twice, and each that begins a piece of work
  clears its conversation first.
- **The main agent has two desks** (`Desk`): the topic a person talks to it in, `main`, and the one it picks jobs in, `pick`,
  a new one each time. Whatever is asked, counted or tried again says at which: `owedOf(it, desk, n)`, `turnOf(it, desk, n)`,
  `placeOf(it, desk, n)`, where `n` is the job for one of a job's two desks. Left out it is the job taken up first, for tests with
  one line; the daemon always gives it. `roleAt` is whose settings and quota go for it.
- **`gen` moves whenever what is asked changes**, and whoever something is asked of has one of its own: each line, the
  picking (`pick`) and the main topic. The numbers all come from one count (`gens`), so no two are ever the same: an
  answer brings the one it was begun under, `owedAt` finds who it is for by that alone, and for what has moved on there
  is nobody. A merge that was called off half-way cannot land on the next job, and a picking that goes on does not call
  off the merge beside it. How often something failed, when it is tried again and which quota it waits for go by the same three.
- **Every job that is not over is in `entries`, in the order the person sees them**; one that is over is in the log
  alone. `state` says how far it is, and what waits for the person has `shelf` for how it stands. An entry keeps its
  number whatever becomes of it. What the person adds is `rough` and what a check came across is a `candidate`, until
  they are written out and `queued`. An entry has no `steps`, and with them no card, before it is begun.
- **A move is counted from what the person sees, and leaves the list like that** (`iterate-entries.ts` `asSeen`,
  `moveEntry`). The page is sent the same order. What is begun stands behind everything that is not: `inOrder` keeps
  one that was moved behind all it stands behind, so a finished job in front of it would hold it back. The reason a
  person gives for crossing one off goes to whoever picks (`Iteration.words`).
- **The words an entry came in stay with it to its record** (`IterateRecord.words`), beside the four parts that were made
  of them. One that was crossed off before that has only these.
- **What a check names under "Notes" is put on the list as it is handed in** (`addNotes`), whatever the verdict and
  whatever becomes of the job. Its words say which job it was found with, in the gateway's language, so the service
  writes them (`foundIn`). Where a job is sent back, its worker and its next check are told the rest of the verdict
  (`withoutNotes`), or it would be done twice; its record has all of it. A paragraph below the notes is one or the
  other, never both. The same line is not added twice, and only the latest 50 are kept (`Reduced.dropped`, which
  goes to the log).
- **A job under way holds a line** (`lines`, at most `settings.lines` of them): its phase, the turn that is owed for it, how often
  that failed and when it is tried again. What stays with the job when it is off the line is in its entry. The same
  fields beside `lines` are the main topic's, which is asked something only for the draft of the direction.
  Nobody but `reduce` goes into `lines`: `jobOf(it, n)` and `lineOf(it, n)` give the job and
  the line, `phaseOf` the iteration in one word, `shelfOf` and `waitingItems` what is done.
- **Which line a job is on is in its entry** (`IterateEntry.line`, absent for the first): it says whose copies its agents have, and stays
  when the job is off the line, for they may still be busy in those. A job that is done over goes back to that one, or
  leaves its topics behind where another is on it by now (`freeLine`). An event of one of a job's two desks names the job (`n`), and
  one about a job that is not under way is about nobody (`onLine`): with several, "the one there is" would be somebody else's.
- **Lines have nothing to do with each other** but for what `nextJob` begins: failures, retries, waits and `gen` are each line's
  own. With several (`several`) a `/stop` holds that line (`stopped`) where with one it is a pause; a job that got through ends
  `slow`, which can only have been about the others; and a collision counts against a job only when its worker had been given
  that very commit to merge, since the others go in all the time.
- **What goes side by side is decided before a job is begun** (`iterate-list.ts` `handedOut`). What waits for nothing but a job under way
  keeps its place, or a job that changes much would never find all of it free; and one that does not say what it changes is
  begun when nothing else is under way, with nothing behind it going first. It is known once its worker has committed (`files`). `lineFree`
  is one line while the quota is near its floor (`quotaNear`), and none beside those there are once the shelf is full, or the pause for that would never come.
- **What waits for the person and collides goes back by itself** (`collides`), as one they took does, but waits for them
  again after that: `accepted` is not set. It has all its `conflicts` before it again.
- **A job is handed out as soon as a line is free** (`nextJob`): one that has to be done over, then
  the first of the queue that nothing holds (`nextUp`). It stays on the list while its worker's quota is short, where the
  person sees what it waits for. Nobody is told how a job came out: whoever picks next has the records.
- **Jobs are picked beside the one being done** (`pickStep`), one picking at a time, for one of two reasons. Something
  was put on the list as a sentence since the last picking began (`round.items`, a number and no time, so that two
  events in one moment cannot be confused): then at once, whatever else is waited for. Or no more are left in the queue than there are
  lines (`isShort`): then up to two more than that again (`lowStock`, `stockFor`; three with one line), since whoever picks reads everything anew and would
  else be woken for each job. So it is where all that is queued waits for something of its own and a line would be
  idle, while there are fewer than that. This is not done in the wait after none were found (`rest`) or after jobs
  that came to nothing (`slow`). A sentence the last picking left as it was is no reason by itself, or it would be asked
  about it over and over; but while hardly any job is queued it is taken up again after the same waits, also where no jobs
  may be looked for (`why: 'rough'`), or nobody would ever write it out.
- **When jobs are looked for can be limited** (`settings.look`, `lookingOf`), and what limits it is given to the picking as
  it is opened (`Picking.room`), since the zone is known there and not in `reduce`; a change of the settings brings the zone
  along and gives it anew (`roomLeft`). Only what the main agent finds by
  itself counts (`findsOne`): a new job, one it puts on the list as a sentence to write out later, a candidate it takes
  up. With no limit there is no `room`, and nothing is refused. With times that are set the waits after nothing was
  found do not apply, nor does the threshold: each time is one picking, up to `max`. One the hours do not let is skipped as `hours`, and the next
  that is told of is one they do (`lookable`, `nextLook`). The person's `go` is a picking with
  as much room as there is, whatever is set.
- **A time is dealt with once**: `last.planned` of a routine, `looks.last` for the looking. From before `since` nothing is
  made up for, which moves when the time is changed and when the iteration starts or goes on (`fromNow`). What a cron
  means, and that a time counts for an hour, is `schedule.ts`'s, asked with a task made up for it (`comeDue`).
- **A job of a routine and one with a time of its own go before all others and whatever the hours** (`shut`). A sentence that has a
  time is written out at once, also outside them; that picking may find nothing (`room` 0).
- **What the person says has jobs picked, but not with every sentence** (`heard`). The answer to a question does at once.
  Anything else ends the wait after nothing was found half an hour after that began, and has a sentence that was left
  as it was looked at again as late. Nobody waits for them to be quiet: what is decided in a talk the main agent puts on the
  list, and that is picked up at once.
- **`rest` holds back the looking, `slow` also what an agent queued.** After nothing was found, what is queued is still done.
  A picking that took as many off the list as it queued (`Picking.crossed`) found nothing: it could be followed by the like
  of it without end, each in a conversation of its own.
  After jobs that came to nothing the loop as a whole slows down, but for what the person put on the list.
- **The main topic is asked nothing once it has started.** `chat` is all there is of it beside `talk`: that the person
  cleared it (`clear`), or that its agent has not been told how things stand (`brief`), which goes with their next words
  (`briefed`). Also after the first picking put it in the project, where it begins anew like that; not after a
  draft, whose agent knows. What it does to the list from there is no picking's (`takeTalked`).
- **What a picking hands in counts at once**, one by one, and may be begun before it is over (`takePicked`). It is over when
  its turn is and all it handed in was taken; what was not is asked for again, and only that (`IterateTurn.took`, `wrong`).
  Past the last reminder the rest stands by itself.
- **A picking always leaves its topic on record** (`endPicking`): with the job when there is one, otherwise on a record of
  its own, `r5`. After a restart that is all there is to know a topic by that is off the list (security invariant 6).
- **"Nothing to change" ends a job on the spot** (`unneeded`), without a check. An agent could make it easy for itself with
  that, so a job an agent picked counts as one that came to nothing; the person's does not.
- **In place a hand-in stands where a commit does** (`inPlace`, `handedAt`). The worker says that it is done (`iterate done`), each
  time under a new number, and that is `commit`: what is under check, what a verdict is about, and whether a turn brought
  anything are told by it like elsewhere. There is no `prepare` and no `merge`. Nothing is dropped (`stuck`): what was done of a
  job is there, and the next may build on it, so it waits for the person and `holdsAll` holds up what comes after. What is said
  otherwise there has a text of its own under the same key with `here.` before it (`tIterateOn`).
- **A job that waits goes back to its worker when the person says so** (`back`), in either kind. It is a `rework` like one that
  collided, but in place in the conversation it had. With a commit it is kept as it was (`passed`), should nothing come of that.
- **An older state is made into this one's shape when it is read** (`fromOlder`), so nothing else has to know that
  there was another. A job goes on from where it was; of the main agent's part what it had handed in is on the list, and
  the rest is done over by the first picking: `iterate-store.test.ts` has states that gateways of
  3.109.0, 3.113.0, 3.115.0 and 3.117.0 wrote in every phase (`daemon/fixtures/`). A new version of the state needs its
  own. Versions 3 and 4 differ from this one only by what they do not know (`fromLast`): 3 a reason to pause, both a project without
  a branch and what goes with that. A file of theirs that has it is damaged.
- **A job carries what is its own**: the topics it is done and checked in (`topics`, by address) and what
  happened to it so far (`steps`). They stay with it on the shelf and when it is taken up again. Once nothing
  more happens to it, its topics are in `gone` until they are off the list (`cleared`), its steps in `over`
  for its card, and the topic ids on its record for good. `placeOf` is where a role works now.
- **The cards are made from the state each time** (`iterate-cards.ts` `jobCards`), so there is nothing to
  keep in step with it. They are for the person alone: no message to an agent has anything of them. A merge has
  a line there only when the job had to go back for it, and the wait for the person has none.
- **What is long about a record is in the log alone** (`iterate-record.ts`): the words it came in, what was asked, and what was said of
  each step. A job has it in the state for as long as something can still happen to it, so whatever is written
  under its key last has all that came before, and the files it changed, 200 at most. `recent` goes without (`briefOf`) and `over` has as much of a
  reason as a card shows, because the state is written whole at every event and `recent` is sent to every open
  page. A record written again from there is short, and whoever keeps the log puts back what the line before had
  (`refilled`, by the number of the step). A text is cut at 20,000 characters, and `whyMore` / `noteMore` say how
  much is missing.
- **Whether a job is checked is asked of `needsCheck` alone** (`iterate-check.ts`), each time and never stored: what the
  person said of the job, then `settings.verify`, and under `some` what the main agent said (`EntryBase.check`). So a
  change holds for the job under way too (`checkOrNot`): its check is called off and it goes on to the merge, or the
  other way round. One that has a verdict on the commit at hand (`judged`) stays as it is. What was committed goes to
  `check` or `merge` in one place (`committedAt`). A job whose worker broke off for good goes on to its check, which tells
  whether it is whole, and without one is dropped.
- **A job nobody checked is told by what it has not** (`unchecked`): a commit, no verdict, and no check as its last step.
  Its record has `unchecked`, since the state it was in is gone by then. Its worker's words (`triedOf`) are the `why` of its last
  piece of work, which no checked job has; while there is a check they wait in `said`, for when that is called off. A text that says how a job ended has two forms (`outcome.…Alone`), so that none
  says of such a job that it passed.
- **The person's command for once work is in is owed with the landing, in the same event** (`Iteration.after`,
  `iterate-after.ts`), so a crash between the two is none. Only for a job they took (`accepted`), or with `afterAuto` for any.
  What goes in before it began joins the one that is owed, and it waits for all that is `accepted`, not for what has to go back
  to the worker (`afterOwed`). `ran` is set right before the command starts: with it and no result nobody can say what
  happened, and it is not owed again. What came of a run is on the record of each of its jobs, and what may be run again is read from
  there (`failedAfter`), so `after` in the state always means owed or running. A failure is a pause over any there is, which
  is kept below it (`pause.over`). The next run that goes through ends the pause for the failure and no other: what stood below stands again.
- **A merge begins with an event of its own** (`merging`), or one that is called off would leave no trace, and is
  one step however often it is tried again. A step begins when its agent is asked; one that was called off before
  that, with its copy being made ready, begins when it was due. The wait begins when the job is shelved and ends when the person
  decides, not when it is in; one that could not be put in then waits anew.
- **The loop never waits for the person** except in a pause, and where all that is queued changes what a job they have not
  taken changes too (`WaitWhy` `entry`). A question goes on the page and others are picked; a finished job goes on
  the shelf, and from twenty there only what lands by itself is asked for.
- **The page of what was found out is written over what the main agent last saw, and nothing else** (`knownPage`), at each
  desk by itself: what whoever picks has written, the one the person talks to has not seen.
  `pageSeen` moves with every way it gets to see the page: a message that shows it whole (`shownPage`), the
  command, a refusal that has it, its own writing. The person's save (`page`) leaves it where it was, and
  where a state does not have it, what was last read stands in. A message that asks for the page shows it
  when it was changed since, or an agent that can run nothing would be refused first.
- **Nobody is asked to write it while jobs are picked**; a page that could not be saved is asked for again with the
  reason. An agent that writes the file itself is noticed by the difference (`pageLeft`).
- **The status page of before there was a list is not written over before it is kept** (`oldPage`). `here` until all that is on
  the project's machine is in the copy, and no picking is opened before; then `kept`, and it is shown whole, to be
  boiled down, until somebody writes the page.
- **The command and a block at the end of a reply are one format** (`iterate-hand-in.ts`: `parseHandIn`, `handInBlock`,
  `refusalOf`, and `pageBlock` for the page, which may stand beside a hand-in), so an agent that can run
  nothing takes part all the same. A page block counts only at the reply's end: a reply that shows somebody
  the command must not replace the page with the example. What stands beside the fence
  may not arrive (Gemini's page drops it), so the command's words are asked for inside the block, and one
  that begins with a part's name is known by that.
- **Nothing that is handed in is lost without a word** (`handInBlocks`). A picking's reply may have as many blocks as it
  hands in, what was handed in before is known when it comes again (`repeats`), and a block may hold several commands. One that is not taken names itself (which block of how many,
  its command, its first line) and what is wrong with it, and costs the others nothing; so does what is left over
  after a text that has ended. A text may begin on the line of its command, as on the command line, which
  `commands/reverse-cli.test.ts` holds the two to for some thousands of lines. A block without its closing fence ends where the next begins, told from one quoted inside a part by
  the number of fences up to there. `last` says whether the reply ends with them: one that goes on may only
  show somebody the command, which must not pause anything.
- **What a text only speaks of is never done** (`endOfText`). A job about the loop itself quotes its commands, so
  in a block a line that begins with one is a part of the text, unless nothing else is possible: the text before
  it ended on the mark of its here-document, a whole job is followed by `iterate next` with a job under it, or
  one-liners of a kind follow each other. A line that is a bare command is left in the text and asked about
  (`refuse.inText`). The words of a verdict are never taken apart.
- **An entry is found however its number is written** (`ENTRY`: `12`, `#12:`, `第 12 条`). What stands in its place
  and is none is refused, or the job would be a new one and the entry stay as it was.
- **Why a hand-in is refused is found in two steps**: `refusalOf` goes by the role and where the round stands,
  `listRefusal` by what `mayDo` lets that conversation of the main agent's do, and by the entry it names. What only the
  person does (`start`, `accept`, `settings` …) has a refusal of its own that says so.
- **In a talk with the person only what the reply ends with is handed in** (`talkBlocks`, for `handInBlocks` and `pageBlock`
  with `chat`), and it has to say what it is: anything else may be something they asked to see. There a block ends at the first
  bare fence that closes it, not at the last one there is: what it only shows, some words and another block after
  it look the same as one block with a block in its text. So one whose text has a fence without a word beside it is
  not taken either, and a reply that ends in a block says so for each that was not (`refuse.shown`), unless the turn did the
  same by command (`sameDeed`): an agent often shows what it ran.
- **Documentation is told by where a file stands, and in doubt it is not** (`docsOnly`): it goes in without
  the person, and Markdown is also what agents are run by. The project's own rule files say which
  documents those are (`AgentRules`, read by `iterate-git.ts` from the merged result, understood by
  `named-docs.ts`). A directory or a pattern there stands for all it covers, but the documentation as a
  whole (`docs/`, a translation's directory, `docs/*.md`) only in a sentence that says to read or follow
  it: this repository's own AGENTS.md says that `docs/` is for users, and is the test for that.
- **Code lands by itself only from paths a person listed** (`landsItself`, `settings.paths`), by whole
  directories and exact files. `project-path.ts` cleans them, for the page's form too, and refuses a pattern:
  nobody sees what one covers next month. A check that failed before the job as well is no fault of the job, but
  then nothing vouches for the code, so it waits. The rule files are asked about documents alone, since they
  speak of most directories there are.
- **Every turn of its agents is counted once, where it belongs** (`used`, `iterate-usage.ts`): with the step of
  the job whose topic it was in, with the picking (`pick.spent`, which goes to the job when that queued one and to
  its own record otherwise, since nobody can tell how much of it was for which), or in `spent.other`. `spent.roles` has all of them, so
  the whole is its jobs, those crossed off before they were begun among them, its pickings that queued none or several and the rest, in every number; `iterate-usage.test.ts` adds
  them up after each case. That is why an agent counts only where it was first at work.
- **A cost is measured against the last one of the same conversation** (`sessions`), which is in the state, so a
  restart does not count it again. One the loop cleared itself began with nothing (`fresh`), also when the gateway
  was killed in its first turn. Any other that was not seen from its start only gives a point to measure from, and
  what is missing for that or any other reason is said (`tokensShort`, `costShort`), never guessed.
- **What a job took is worked out in one place** (`iterate-tally.ts`): the sums, the `-` where nobody reported, the
  "at least" where something is missing, and the time from the start of the work to the end of its last check
  without the wait for the person. `iterate records` and the page both say it from there, each with words of its own
  (`SayTook`), so the two cannot differ. The page is why it takes nothing from `i18n/`: every message of the loop
  would be in the page's script.
- **A turn may be told of after its job is over**, from the turn that was stopped for that. The record is then
  written again under its key. A job without `picked` is from before anything was counted.
- **`reviewer.*` in `i18n/iterate.ts` was tried against known good and bad changes.** A change to its
  wording is a change of behaviour: run those again first. What the checker is told beside it goes after the
  whole message (`iterate-work.ts` `checkMessage`): to start no sub-agents, what the notes are for, and what the person
  wants of every check. `iterate-messages.test.ts` holds the tried part to its hash.
- **What is sent is held word for word** (`iterate-messages.test.ts`: a hash for each message, in both
  languages). A change that is meant to alter a message changes its hash.
- **What the picking agent is shown has an end** (`iterate-list-text.ts` `ALL_WORDS_CHARS`): the person's words
  first, and of what does not fit the beginning and the command that prints the rest.
- **What a scheduled task sent is said to be that wherever an agent reads it** (`iterate-messages.ts`, for the list and the
  records alike): whole, it is in a block nothing in it can close (`sentWhole`), and in part on one line in quotes
  (`sentPart`). None of it is ever in a title: titles are printed as they are.
- **The order of the list is worked out, not stored** (`iterate-list.ts` `inOrder`), from whose an entry is, when
  it is due and which ones the person moved. Neither is what one waits for (`waitOf`): a wait that is stored is
  wrong the moment the other job is taken. `nextUp` hands out and `waitOf` tells by the same facts (`iterate-due.ts`
  `waitFacts`), so what is said to be next is: what an agent added rests after jobs that came to nothing, and not
  when only the picking found none.

## `stream-buffer.ts`

The most subtle file in the module. It buffers one turn's reply text and delivers it,
in one of two modes.

### `'once'` — the default (`stream.enabled: false`)

```
push … push … complete({footer}) ─▶ [ message ][ message ]…
```

Nothing goes out until the buffer completes; then the accumulated text is split by
`maxMessageLength` and sent as one message, or several. No message is ever edited.

This is the default because live editing costs more than it returns. Every flush spends an
edit and platforms cap them per message — Feishu allows 20 and then refuses *that message*
forever — so the reply most likely to run out of edits mid-delivery is the long, considered
one that matters most. Finished text sent once has no such ceiling: the only limit left is
message length, which splits cleanly.

The turn is not silent in the meantime. `TurnRunner` completes the body buffer at every
tool boundary and rotates in a fresh one, so a turn that uses tools reports as it goes —
each finished text segment arrives as its own message, alongside the session header bubble,
the 👀 reaction, and the tool bubbles (which *do* refresh in place).

### `'live'` (`stream.enabled: true`)

```
[ sealed ][ sealed ][ open ]
                       ↑ still edited in place as text arrives
```

Dual-trigger throttle: flush when `charThreshold` (200) chars accumulate **or**
`flushIntervalMs` (1200 ms) elapses since the last write. 1200 ms tracks the ~1 edit/sec
rate limit most IM platforms impose. Requires `capabilities.editMessage`, so the daemon
resolves the mode from `stream.enabled` **and** the capability: a platform that cannot edit
(QQ, LINE, WeCom, DingTalk) always gets `'once'`, which also fits its 1–2 message quota.

### Sealing (both modes)

A message is **sealed** — immutable, never touched again — for one of three reasons, all
handled identically:

| reason | trigger |
|---|---|
| full | the text outgrew `maxMessageLength` |
| budget spent | `maxEditsPerMessage` in-place edits used up |
| not editable | the platform rejected an edit with `MessageNotEditableError` |

Sealing is never a failure: the sealed text counts as delivered and delivery continues into
a fresh message, so `sealedText + open.text` is always exactly what the user can see.
Nothing is re-sent, nothing is lost. In `'once'` mode only the first reason can occur, which
is why that mode cannot lose the tail of a reply at all.

Folding the edit budget into the same concept as the length limit is what makes that
invariant hold — both are just *"this message can take no more"*. The previous design had
only "back off, then degrade to whole-message send", which could not express *permanently
un-editable*: past Lark's cap the final flush re-edited the dead message, swallowed the
rejection, and reported the turn complete. Everything after the cap was lost, and the user
saw a reply truncated mid-sentence with a ✅ on it.

- **First write sends** (to obtain a `MessageRef`); later writes **edit in place**. Text
  already on screen verbatim skips the API call — and, importantly, does not spend budget.
- **Transient failures** (rate limit, network) back the interval off exponentially up to
  `maxBackoffMs` and keep the message open. Only the platform can say a failure is
  permanent, which is what `MessageNotEditableError` is for (see `outbound-errors.ts`).
  When the platform states a **number** (`RateLimitedError.retryAfterMs`), that number wins
  over `maxBackoffMs`: the cap is a guess about how long a limit lasts, and Telegram has
  been observed asking for 229 s against a 10 s default. The backoff holds back **both**
  triggers, not just the timer — gating only the timer left the char threshold as an open
  door, so a stream that kept producing text retried every `charThreshold` characters
  straight through the wait and deepened the limit instead of letting it expire.
- **The final flush never gives up**: with no later flush to recover, any failure it can
  route around is routed around — it seals the open message and sends the remainder rather
  than leaving the answer truncated.
- **Chunking** splits overflow without breaking code fences. Critically, it splits the
  **raw** text while the platform limit applies to the **rendered** output — so
  `measureLength` (wired to `PlatformAdapter.measureRendered`) reports the post-render
  length of a raw substring. A Telegram table→bullets rewrite expands ~1.4×; WeCom
  counts UTF-8 bytes, not chars. Without this a chunk overflows after rendering.
- **Where a cut lands** is a reading decision, not just a fitting one. A cut prefers a
  block boundary (a blank line or a title follows) as long as the message stays at least
  ¾ full, then the last line break; it never leaves a title — an ATX heading or a
  bold-only line — as a message's last line. The ¾ floor bounds the cost at a third more
  messages, which matters where each one spends quota (QQ, LINE). The newlines at a seam
  are consumed, not sent, so no continuation opens with a blank line — in both modes and
  whatever sealed the previous message.
- **`[SILENT]`** as the entire reply suppresses all output.
- **A code block across buffers.** One buffer is one stretch of a reply between tool calls, and a
  harness may call a tool in the middle of a code block — a browser-driven one reports a page's
  steps wherever they fall. The final render closes a fence the text left open (so a footer after it
  is not taken for code), and `TurnRunner` makes the next buffer with the previous one's
  `openFence()`. That buffer drops the closing line its text starts with, or else reopens the block
  with the same fence and info string (`code-fence.ts`). Until its first non-blank line is whole it
  shows nothing, because a closer arrives one backtick at a time, and once it has decided its body
  only grows. The sealed-prefix rule depends on that.

## `outbound-errors.ts`

The vocabulary the delivery layer needs from the platforms. It started as two words and is
now four, because two turned out to hide two different distinctions:

| class | meaning | what the writer does |
|---|---|---|
| *(untyped)* | transient, unquantified — 5xx, socket reset | back off blindly, keep the message |
| `MessageNotEditableError` | permanent, **message**-scoped | seal it, continue in a new message |
| `RateLimitedError` | transient, **chat**-scoped, and *quantified* | wait exactly `retryAfterMs` |
| `WriteDroppedError` | never attempted — the pacer discarded it | state is untouched; write again |

Profiles translate their own codes through `PlatformProfile.classifyError`: Lark maps
`230072`, Telegram maps `429` (and recovers `retry after N` from the message text, because
satori's adapter throws away `parameters.retry_after` — see the contract test). Everything
else stays untyped on purpose, so a rate limit never fragments a reply into extra messages.

`retryAfterMsOf(e)` reads the stated wait, walking `AggregateError.errors` for it — the
profile's typed error can reach the writer as a *child* rather than as the thrown value.

Also home to `describeOutboundError`, which walks the same tree — satori's
MessageEncoder throws an AggregateError whose own `.message` is empty, so logging
`e.message` yielded a blank reason and failing tool bubbles logged as
`[turn] render side effect failed: ` with nothing after the colon.

## Sealing vs. pacing

The two concepts most easily confused, and conflating them is exactly the mistake the old
`ToolRenderer.paint()` encoded when it rethrew a 429:

|  | **sealing** | **pacing** |
|---|---|---|
| scope | one message | one chat |
| duration | permanent | temporary |
| question | "can this message take more?" | "can this chat take more *right now*?" |
| answer | continue in a NEW message | wait, then send the SAME thing |
| lives in | `stream-buffer.ts` / `tool-renderer.ts` | `outbound-pacer.ts` |

The three sealing rules stay three. Pacing is not a fourth: a rate limit never means a
message is finished, and treating it that way either fragments a reply into extra messages
or — the bug that was actually shipped — drops the write entirely.

## `outbound-pacer.ts`

One write budget per chat, shared by *everything*: the reply, the tool bubbles, the
reactions, the acks, the menus, and the agent's own reverse commands. The platform counts
them as a single stream, so a per-writer throttle cannot bound them no matter how it is
tuned — the quantity being limited is a sum, and no summand can see it. That is how a
`StreamBuffer` politely throttled to 1 edit/1200 ms and a `ToolRenderer` with no throttle at
all combined into 78 × `429 Too Many Requests` in one daemon run, `retry after` reaching
229 seconds.

```
submit(job) ─▶ [ per-chat FIFO ] ─▶ bucket (chat) ─▶ bucket (instance) ─▶ run()
                     │
                     └─ a queued EDIT is replaced in place by a newer edit to the same message
```

- **Keyed on `<platformInstance>:<channel>`, never the thread.** A Telegram forum topic
  shares its parent chat's flood budget; keying by lane would hand every topic a full
  allowance and reproduce the flood one level down. The exception is a platform that declares
  `paceByLane` — the web UI, which has no flood budget at all and puts every topic on one
  channel, so on the channel key a menu tap in one topic queued behind every other topic's
  streaming. `daemon/paced-adapter.ts` builds the key; this module only sees the string.
- **Token bucket, not a fixed interval.** An idle chat writes immediately; a busy one
  paces. `burst` is sized so a whole ordinary turn goes out with no delay at all and only
  sustained traffic is metered — the failure this exists to prevent was hundreds of writes,
  not a dozen.
- **Coalescing needs no API.** An edit is a statement about a message's final content, so
  two queued edits to one message collapse to the newer; a send creates a new object whose
  ref the caller needs back, so a send is never coalesced. The replacement keeps the queue
  **position** the older version earned, which is what keeps a bubble above the text
  submitted after it.
- **Only some writes may be dropped.** `reply` never is, however long the lane is stuck.
  `progress` (tool bubbles) is dropped when superseded or stale — the next paint carries
  the current state, and a bubble showing where the agent was eight seconds ago is worse
  than one that skips ahead. `typing` is dropped the moment it cannot go out immediately.
- **A drop is reported, never swallowed.** `WriteDroppedError` leaves the caller's state
  untouched, which is what makes "a progress update is never lost" structural rather than
  lucky.
- **An idle lane is forgotten** (since 2.47.0). Under `paceByLane` every web UI topic — each
  sub-agent's, each scheduled run's — is a lane, so the map grew for the daemon's whole life. At
  most once a minute, `submit` drops the lanes a fresh one would equal: nothing queued or running,
  no timer, not paused, bucket full. A paused lane or one still refilling is kept, or forgetting it
  would hand the chat a fresh allowance.

The pacer is pure; `daemon/paced-adapter.ts` applies it to every `PlatformAdapter` method
and is the one place a `RateLimitedError` becomes a lane pause.

## `tool-renderer.ts`

Renders tool progress as bubbles *separate from the body*: `{emoji} {tool}: "{preview}"`.

The line format is read back by one consumer: the web UI's `renderWebToolLines`
(`platform/web-markdown.ts`) splits a finished line's ` ✓ 1.2s` off its end, so a folded row
cuts the command and not the mark. A change to the suffix or to `formatDuration` fails
`web-markdown.test.ts` rather than the page; the preview length itself is the larger of
`tools.previewLimit` and the platform's `toolPreviewLimit` (the web UI asks for 2000).

Two variants of the line, both read back by the same splitter. A preview that only repeats the
name is left out (`💻 Bash`, not `💻 Bash: "Bash"`): harnesses that title a call with the tool's
own name fall back to that title before the parameters stream. And `onToolStart` may arrive
**twice for the same `index`** — a harness that announces a call before its parameters, then
sends them — in which case the second rewrites the row in place instead of adding one. That is
how a CodeBuddy Code row stops reading `Tool: "Bash"` and starts naming the command; under
`separate` grouping there is no line set to rewrite, so the repeat is dropped rather than posted
as a second run. See `daemon/agent-acp.ts` `upgradeToolRow` for what makes a call re-emit.

A tool a **subagent** ran (`ToolEvent.agent` set) is drawn `↳ {subagent} · {emoji} {tool}:
"{preview}"`, and the lines under it from the same subagent just `↳ {emoji} {tool}: "{preview}"`:
the name is written once per run, and again wherever the owner changes and at the top of every
bubble. That is decided in `renderBlock`, not when a line is added, because a seal or `fitBlock`
changes which line is on top. The marker is text, not indentation or styling, because it has to
survive every renderer — chat markdown collapses leading whitespace, and only the web UI could
style a line. The name is cut to 16 characters so the preview after it stays visible, and `new`
mode compares owner + name, so a subagent's `Bash` right after the main agent's is not swallowed
as a repeat. Where the attribution comes from is `daemon/agent-acp.ts` `claudeAttribution`.

That prefix is what a subagent's line looks like in a bubble it shares. A `claude` turn gives
each subagent a renderer of its own (`daemon/subagent-cards.ts`), and such a renderer is given a
**header** (`setHeader`, written by `subagentHeader`): `↳ {name}` on the first line of every bubble
it paints, the owner prefix dropped from the lines under it, and — once the subagent has ended —
the same ` ✓ 13.2s` / ` ✗ 13.2s` a tool line ends with, so the web UI reads it back with the tool
line's own pattern (`web-markdown.ts` `renderWebSubagent`). Changing the header repaints the open
bubble with no tool event; a header that changes after a seal took every line still paints, alone,
in a new bubble, or the sealed one would say the subagent is running for good. A header paints a
bubble on its own before the first tool only when it is set with `alone` (a resumed subagent, whose
tools are not reported), and `separate` grouping ignores it — every
standalone bubble keeps its prefix, since there is no bubble to keep a header on.

Four modes: `off`, `all`, `new` (dedupe consecutive same-name calls), `verbose`
(append full args JSON). Two groupings:

- `separate` — one new message per tool call.
- `accumulate` (default) — edit all progress into **one** bubble, multi-line, refreshed
  in place; `onToolFinish` updates the matching line to `✓/✗ + duration` using the
  event's `index`. Requires `editBubble`; degrades to `separate` when absent.

`accumulate` spends one edit per update, so a ten-tool turn is 20 edits — exactly Lark's
cap. The bubble is therefore **sealed** on the same three rules as a message in
`StreamBuffer` — budget spent, full, not editable: stop editing it, carry the lines whose
state it does not already show (still running, or finished since the last write) into a
fresh bubble, and keep going. Lines already fully rendered are dropped rather than
repeated, so bubbles don't grow by the whole history.

The "full" rule is why `maxMessageLength` and `measureLength` are wired in alongside
`maxEdits`. Without them a busy turn grew one bubble until the platform refused the write
outright — Telegram answers `MESSAGE_TOO_LONG` to the edit and `text is too long` to the
send — and because neither is a `MessageNotEditableError`, `paint()` rethrew and the whole
block of progress was dropped with only a `[turn] render side effect failed:` line to show
for it. When the surviving lines *alone* still overflow (a burst of parallel tools, none
finished), the oldest go first: they are the ones already readable in the sealed bubble
above. A single line over the limit — a verbose-mode JSON dump — is clamped, because
delivering part of it beats having the platform reject all of it.

The renderer owns **only** the bubbles. The message body belongs to `StreamBuffer`.
`TurnRunner` coordinates the handoff: complete the current body buffer, emit the bubble,
then rotate in a fresh body buffer so trailing text becomes a new message instead of
editing the one above the bubble.

### Painting is asynchronous, and a failed write is never lost

Sealing answers "this bubble can take no more". It does not answer "this **chat** can take
no more right now", and the renderer used to have no answer for that at all: it repainted
synchronously on every tool start *and* every finish, with no throttle, and rethrew
anything that was not a `MessageNotEditableError`. Under a run of back-to-back tool calls
that is two writes per tool into one chat. Telegram answered `429`, the rethrow reached the
turn's side-effect chain, and the update was gone — nothing re-triggers a paint until the
next tool event, so the bubble sat frozen on stale progress for minutes.

So `onToolStart` / `onToolFinish` are now `void`: they mutate the line set and return, and a
single painter drains it. Three consequences worth knowing:

- **Nothing blocks the reply.** Painting is off `TurnRunner`'s side-effect chain, so a
  paused lane cannot stall the body text behind a progress bubble. `finalize` calls
  `settle(finalizeWaitMs)`, which stops *waiting* without *cancelling* — a queued write
  still lands, just after the ✅.
- **Every failure that is not a seal arms a retry**, at the platform's own `retryAfterMs`
  when it named one, else an exponential backoff. A write the pacer discarded
  (`WriteDroppedError`) is treated identically: not delivered, therefore still pending.
- **Delivery is a revision watermark, not a flag.** `deliveredRev` is the highest revision
  of the line set that actually reached the platform. A `finishDelivered` boolean was
  correct only while writes were synchronous: a ✓ recorded *while* a paint is in flight is
  not delivered by that paint, and marking it so would let the next seal drop a line the
  user never saw finish. For the same reason `resetSegment()` defers its clear until the
  segment's final state has landed.

`onToolStart` used to return "did a new bubble appear", documented as driving the segment
break. `TurnRunner` never read it, and it cannot be answered synchronously now. It is gone.

### One thing is still ordered: taking a position

Asynchronous painting bought a flood fix and sold a reordering, and the second half went
unnoticed for a while because no test looked at interleaving. The painter runs one write
*behind* the turn's side-effect chain, so the bubble for a tool could be posted after the
body text of the segment that came next — a turn reading "now let me check the profile" →
"found it, three profiles declare it" → and only then the search that found them. With no
rate pressure at all; the normal case, not a congestion edge.

`placed(timeoutMs)` is the barrier, and the distinction it rests on is what keeps it cheap:
**only a SEND takes a position in the chat.** An edit rewrites a message that already holds
one, so a late ✓ is harmless and stays off the chain exactly as before. So `TurnRunner`
waits for placement — and for nothing else — before sending the next body message: at most
one wait per bubble, started the moment the tool is registered and therefore overlapping the
tool's own execution.

Bounded, like `settle`, and with the same preference: past the deadline the reply goes on
and the bubble lands where it lands. Order is what gets given up under a paused chat; the
answer never is.

## `command-translate.ts`

Read the header comment in the file — it records the bug that motivated the design.

The problem: native platform slash commands are **global** (Telegram `setMyCommands` is
per-bot, Discord per-application), while agents are **per-session**. Registering the
union of what every agent reports produces a menu that cannot say who owns an entry, and
an entry invoked from it routes like any other message — i.e. to `routing.default`, not
to the agent that offered it. Concretely: opencode's `customize-opencode` was landing on
the `claude` agent.

The fix, four layers, all fixed at startup from config alone:

1. `DAEMON_COMMANDS` (`/new`, `/clear`, `/stop`, `/kill`, `/setting`, `/help`) — intercepted before any
   agent. `/new` and `/stop` are separate because they answer separate asks: both end the running
   turn, only `/new` also ends the conversation. `/kill` is the rung between them — it ends the
   agent's process and keeps the conversation, for the harness `/stop`'s cooperative cancel cannot
   reach. `/setting` is the odd one out — it is the only
   command whose effect outlives the conversation, because it writes config.yaml (see
   [`settings.ts`](#settingsts)).
2. `GENERIC_COMMANDS` — a small fixed vocabulary meaning the same thing everywhere,
   translated to the target harness's native spelling at invocation time. One entry also depends
   on the platform: `/super` (`nested`) needs topics nested under one another, so it is registered,
   listed in `/help` and accepted only where the platform has them (`CommandSurface`, which
   `daemon/delegation.ts` `commandSurface` reads off the adapter) — the web UI.
3. `HARNESS_FACTS[h].command` (in `core/harness-facts.ts`) — one agent command per configured harness (`/cc`, `/oc`, `/agy`).
   `/oc <prompt>` switches the conversation and asks; bare `/oc` switches and offers that
   agent's own commands, which are the ones not registered globally.
4. `routeCommandSpecs` — the names `routing.pipeline` gives particular agents
   (`when: { command: oc2 }`): the agent command of an agent the harness table cannot name, such
   as a second opencode on another host. Only a rule whose one condition is the command, and only
   ahead of the first rule with no command condition — the menu is global, so it offers only names
   that route the same way in every chat. Names layers 1-3 already answer are left to them, which
   keeps an old `when.command: opencode` rule from bringing back a slot the short names saved.

`translateCommand` returns `passthrough` (not generic — forward untouched, power users
can type native names), `translated` (forward as the native name), `local` (**the daemon
answers it, no turn** — see below), or `unsupported` (**refuse with a message, run no
turn**). Refusing is the feature: `/compact` on a harness with no compact is a mistake
worth naming, not a prompt worth a turn on.

Provenance of the table is documented per harness and must stay honest: `claude` and
`opencode` were captured live over ACP; `gemini` is unverified; `codex` is deliberately
**empty**, because inventing a native name would send a command the agent may silently
misinterpret — strictly worse than telling the user it is unsupported.

### The `local` fallback

The table's only mechanism is TEXT: it rewrites `/x` and hands it to the agent as a
prompt. So a capability the harness exposes over the **protocol** rather than as a slash
command has no native name to translate to, and used to read as "not supported" — even
though the gateway could answer it outright. Five do:

| command | why there is no native name to translate to | what answers it |
|---|---|---|
| `/context` (opencode, dsh) | neither exposes a `/context` slash command over ACP (opencode 2.6.7+ exposes `/compact` only) | the last `usage_update {used, size}` the agent sent, the same numbers the footer prints |
| `/context` (agy) | `agy acp` sends no `usage_update`, only a per-turn sum in the prompt response (`daemon/agy-acp.ts`) | the last context the runtime could vouch for — after a turn of one model call |
| `/usage` (agy) | agy's own CLI answers it: forwarded, `agy acp` hands it to the model as a question | a one-shot `agy -p=/usage`, rendered as quota bars |
| `/model` (opencode, claude, agy) | all three expose the selector as a config option (`agy acp` since 1.5) | `ConversationRegistry.applyModelCommand` via `AgentSession.modelSelector()` / `setModel()` |
| `/effort` (claude, codex, opencode, agy) | all four expose the level as a config option in category `thought_level` (ids differ: `effort`, `reasoning_effort`, `thought_level`); none advertises a command for it | `ConversationRegistry.applyEffortCommand` via `AgentSession.effortSelector()` / `setEffort()` |
| `/btw` (claude, codex, opencode, custom) | ACP has no side question, only `session/fork`; Claude Code's own `/btw` is a TUI panel the adapter never drives | `ConversationRegistry.answerSideQuestion` via `AgentSession.sideQuestion()` (see daemon README, *A side question*) |

`/btw` is the one `local` entry that lists `custom`: whether a custom agent can fork is something
it declares at `initialize`, and the runtime refuses by name when it does not. Forwarded, as
every other command to a custom agent is, the question would land in the very context it promises
to stay out of.

### `HARNESS_FACTS[h].cliAnsweredCommands` — the names that must not be forwarded

A separate list from the vocabulary above, answering a different question: not "can this
be translated" but "would sending this anywhere near the agent break it". On `agy` the
twelve commands its own CLI answers (`agy -p /help` prints them) reach `agy acp` as a
question the model can only guess at, so `isCliAnsweredCommand` diverts them to a one-shot
process instead. Everything else, skills above all, passes through untouched; both halves of
that were probed on agy 1.2.0 and the evidence is in the file. It is a static copy of a list
the CLI can produce, and the header says what that costs if agy adds another (1.5.1 added
`/plugin`).

`/model` has two surfaces, both built from `model-menu.ts` so they cannot disagree about
what happened. On a platform that can post buttons **and** edit them afterwards, a bare
`/model` opens a paginated menu — on the page holding the current model, since "what am I
on" is half the question. Everywhere else it prints the summary line it always did.
`/model <part of a name>` stays a pure text path on all eight platforms.

Both surfaces go through `ConversationRegistry.warmModelSelector`, which **starts the session**
when there is no list yet. Under ACP the list arrives in the `session/new` response, so a
conversation that has not run a turn has none — and the old answer, "No model selector on this
session yet, send a message then /model", was wrong in the flow it broke most: the `/cd` menu
invites picking a project and then a model, and `/cd` disposes the session, so even an established
conversation lost its list. Starting a child to answer the question brings forward the one the next
message would have started anyway; nothing is prompted and no context is spent. A failure to start
reports its real reason (`modelStartFailedText`), and `modelNoSelectorText` now means what it says:
this harness offers no model choice at all.

`/setting`'s model row deliberately does NOT warm — it reads through `peek`. Warming there would
spawn a child to answer `/setting banana`, and warming at the button click instead would mean making
the daemon's synchronous settings-menu path async.

`modelMenuSurface()` requires both capabilities, and the second is the interesting one: on
a platform that cannot edit (LINE, QQ) a menu could never be paged and — worse — never
retired, so after a pick its buttons would sit live above the ack answering "expired"
forever. A text answer there is not a degraded menu; it is the whole answer.

Two rules keep this honest:

- **A native spelling wins.** `/context` on claude still reaches claude's own `/context`,
  which knows more about claude than this gateway does. The fallback fills a hole; it
  never covers a harness that solved the problem itself. The one exception is a busy
  conversation, and only for the two session queries — see
  [below](#session-queries-while-busy). `/model` on claude looks like an
  exception and is not: probed live, the adapter does not advertise `model` at all, so a
  forwarded `/model` is a plain prompt — it spends a turn and prints
  `Current model: … Usage: /model <name>`, i.e. text to type against — while the same
  session exposes the selector as a config option the daemon can switch in one tap. The
  cost is that only the options the protocol lists can be chosen; claude's prose names
  more aliases (`opusplan`, `best`, a full model id), which stay reachable through
  `agents[].env.ANTHROPIC_MODEL`.
- **`local` is a harness LIST, not a flag**, populated only from what was probed live.
  `agy` spoke no ACP before 1.5 and reported no usage numbers, so claiming a local
  answer for `/context` there would have handed the user "no numbers yet, send a message first"
  forever — it was added once a channel that carries them was found. An honest "not supported"
  beats an answer that never arrives.

### Session queries while busy

`/usage` and `/context` are marked `query` in `GENERIC_COMMANDS` (`isSessionQuery`): they ask
*about* the session and do no work *for* it. Forwarding one is still what the table does, and a
forwarded command is just another inbound message — which through 2.0.0 meant it cancelled the
running turn (`interruptOnNewMessage`). Seen live on 2026-09-30: a cc turn running typecheck + the
full suite was cancelled mid-Bash by a `/usage` that Claude Code answered in under 50 ms without
calling the model, and the work stayed stopped until the user typed "继续". A mid-turn message no
longer cancels anything, but a command never joins a running turn (it has to start a prompt to run
as one), so a forwarded `/usage` would now wait out the whole turn instead.

So while the conversation's merger is not idle, `ConversationRegistry.answersWhileBusy` keeps a
forwarded query (translated, or passed through to `custom`) out of the session, and the gateway
answers from what it already holds: `/context` with the same `describeContext` the `local`
harnesses always get, `/usage` with `busy-snapshot.ts` — the live context numbers, the last
cumulative cost the harness reported (claude-agent-acp only, attached to its result-tied
`usage_update`; probed to survive a `session/load`), and how long the turn has run. Every such
answer ends with `busyNote`, which says the snapshot is the gateway's and how to get the
harness's own once the turn ends. Collecting counts as busy too: a command forwarded inside the
merge window is glued onto the waiting message and stops being a command.

Idle conversations are unchanged — the harness's own answer knows more (claude's adds per-model
tokens, cache and API time). `local` and `unsupported` answers are unchanged too: neither touches
the session, and a snapshot of a harness with no `/usage` would answer a question nobody asked it.

The same registered vocabulary is also why a pending question (`answersPendingQuestion`) no longer
takes a generic command as its answer: a tapped `/usage` is someone asking the gateway, not answering
the agent. Only registered names — `TEXT_COMMAND_RE` needs whitespace after the name, so a path like
`/srv/data` is not command-shaped and still answers "where should it go?".

`/model` matches on any substring that picks exactly one model, because opencode offers
93 of them: far past a button menu's 25 and past what is readable as a list, but
`/model sonnet-5` is one thumb-typed token. An ambiguous query lists the candidates
rather than guessing — picking one silently would change which model answers.

`/effort` (`effort-menu.ts`) is `/model`'s shape with two deliberate differences. Its list
is a handful of levels, so the menu has no pages — a list longer than one page on the
posting platform falls back to text rather than drawing past the limit. And a level is
matched by PREFIX, not substring, because the words contain each other: `high` is inside
`xhigh`, so a substring rule would make every non-exact query ambiguous, while a prefix
keeps `/effort x` meaning `xhigh`. The levels belong to the current *model*, not the
harness — opencode offers them only for models with reasoning variants, codex only for
models in the installed codex-cli's catalog — which is why "no levels" is a per-harness
sentence naming the model and the way out, not one line for everyone.

`custom` always passes through — nothing is known about a user-supplied executable, so
rejecting its commands would break a working setup on a guess.

### `HARNESS_FACTS[h].command`

The single source for what each harness's command is called, which spellings resolve to
it, and whether a bare invocation can show a menu.

| harness | registered | also accepts | bare form |
|---|---|---|---|
| `claude` | `/cc` | `/claude` | its command menu |
| `opencode` | `/oc` | `/opencode` | its command menu |
| `codex` | `/cx` | `/codex` | its command menu |
| `gemini` | `/gm` | `/gemini` | its command menu |
| `agy` | `/agy` | — | binding ack |
| `custom` | — | — | — |

Short names because these are typed on a phone, mid-conversation, many times a day;
`/opencode` was the harness enum value leaking into the UI. The full harness name stays
as an unregistered alias so existing muscle memory and any `when: { command: opencode }`
already in a config keep working — it simply costs no slot in the platform menu.

**`name` and `picker` are separate fields on purpose.** Registering a command and having
a command list to show are different questions, and `agy` is the case that proves it: it
reports no command list and runs with `--disable-slash-commands`, so a bare `/agy` could
only ever say "none yet" — but switching a conversation *to* agy is the useful half, and
skipping registration entirely left the one harness a user most needs to reach by name
with no menu entry at all. `custom` is absent from both: the harness name carries no
meaning to a reader and the executable advertises no stable command set.

`agentForCommand` resolves a command to the **first configured agent of that harness**,
which is what lets a registered command work with no `routing.pipeline` entry. Before
this, `/oc` meant something only because an operator had hand-written
`when: { command: oc }`, so a fresh install registered a menu whose agent commands were
inert and reached the bound agent as the literal text `/oc`. A pipeline rule still
outranks the table — see `daemon/routing.ts` `resolveAgent`.

`unconfiguredHarnessCommand` is the other side of that lookup: a name that IS in the
vocabulary but selects nothing here, because this deployment configures no agent of that
harness. `daemon/conversation-commands.ts` answers it instead of forwarding — a declined name keeps
its `/agy` prefix, so the bound agent would run it as one of its own slash commands, find
nothing, and produce no output at all.

A `custom` harness passes every command through — nothing is known about a person's own ACP
program — with one exception, and it is evidence rather than a guess: a command whose answer comes
from an ACP config option (`GenericCommand.customOption`, today only `/model` → `model`) is
answered by the gateway when the agent has declared that option. `translateCommand` takes a
`declares` callback for it; the daemon answers from the live session or what ModelCatalog learned,
and when neither has seen the agent it brings the conversation's session up first
(`ConversationRegistry.deferCustomCommand`) — the start the forwarded message would have caused.

`buildHelpText` renders `/help` from these same tables, so a command cannot reach the
platform menu without reaching the help text. It filters the generic section to what the
*currently bound* harness actually supports, because listing `/usage` to an opencode
user who will be told "not supported" the moment they tap it is precisely the silent
degradation this project avoids.

### Per-harness caveats recorded in `harness-facts.ts`

- **codex `/model` & effort**: `codex-acp` 1.12.0 rejects `session/set_config_option` with `-32602` when given an effort-suffixed id such as `gpt-5.6-terra[high]`, even though `availableModels` lists it. `agents[].model` must be a bare id; when setting effort via `~/.codex/config.toml`, `model_reasoning_effort` must sit at top level (placing it after a `[model_providers.x]` table silently scopes it to that table).
- **codex `/doctor`**: left unmapped because `status` is already used for `/usage`; mapping both to `status` would answer the wrong question.
- **`/super` on `gemini` / `dsh`**: omitted as a cross-file contract with skill linking — neither harness receives linked skills, so forwarding `/super` would spend a turn on an unknown command.
- **dsh model wire encoding**: `dshModelSelectorValue` (`daemon/harness/dsh.ts`) encodes a bare model id without a provider as `["", model]` so `applyModelPreference`'s offer check rejects it with the real choices instead of DSH's opaque `"unknown model option"`.
- **permission level `auto`**: explicitly maps to a mode (`default` / `workspace-write` / `build`) rather than leaving the session untouched, because `opencode` persists a session's mode across `session/load` and a session previously moved to `plan` would otherwise stay in `plan`.

## `settings.ts`

`/setting` as data. One `SETTINGS`-style table drives the menu rows, the text list, value
validation, the config path that gets patched, and the ack sentence — so a settings screen
cannot list a field it will not write, or write one it never listed.

Adding an entry is a row in that table plus an arm in `applyToConfig` (`daemon/settings-store.ts`),
which is exhaustive so the live-apply behavior cannot be left undecided. Only fields where a chat-side
edit is *safe* belong here; the deliberate exclusions and their reasons are in the same file
(`NOT_EDITABLE`).

The editable set is deliberately narrow (`model` expands to one row per configured agent):

| key | config path | accepts | takes effect |
|---|---|---|---|
| `agent` | `routing.default` | a configured agent id | **now** — `resolveAgent` re-reads it per message |
| `model` / `model.<agent>` | `agents[<id>].model` | the agent's reported list, any name, or `-` to clear | **next agent session** — the value is read at spawn |
| `permissions` / `permissions.<agent>` | `agents[<id>].permissions` (`podPermissions` for a pod's) | the levels its harness has a mode for | **now** — the runtime reads the level per request, and `onPermissionsChanged` moves running sessions to its mode |
| `delegation` | `delegation.confirm` | `on` / `first` / `off` | **now** — read per `task-new`; `first` asks once per agent per conversation and keeps that in memory, `off` starts each sub-task at once and posts a card without buttons; both only in a conversation with no parent |
| `idle` | `session.idleTimeoutMs` | `off`, `<n>m`, `<n>h` | **now** — the sweeper is re-armed |
| `keep-context` | `schedule.keepContextMs` | `off`, `<n>m`, `<n>h` | **now** — `ScheduleService` reads it for each task an agent adds or edits. `/setting schedule` is the task list, hence the name |
| `scope` | `session.scope` | the four `SessionScope` values | **on restart** — file only |
| `stream` | `stream.enabled` | `on` / `off` | **now** — `TurnRunner` resolves the delivery mode per turn |
| `voice` | `voice.confirm` | `on` / `off` | **now** — read when each transcript is ready. A row only where a `voice:` block exists |
| `cleanup` | `voice.cleanup` | `on` / `off` | **now** — read when each voice note's transcription starts. A row only where a `voice:` block exists |
| `review.agent` | `review.agent` | `off`, or a configured `agy` agent id | **now** — `ReviewService.reviewer()` re-reads it at the start of every sweep (within a minute) |
| `review.model` | `review.model` | the reviewer's reported list, any name, or `-` to follow its own | **now** — read before each review |
| `iterate.<role>.agent` | `iterate.<role>.agent` | a configured agent id, or `-` for the default agent | **the role's next conversation** — `resolveRole` reads it when one starts. A new agent takes the model and effort with it |
| `iterate.<role>.model`, `.effort` | the same path | the agent's reported models or levels, any name, or `-` to clear | the same. A row only once the role has an agent |

`scope` is the one that is written but not applied, and that is the interesting decision.
The scope decides how `conversationKey` is computed, so changing it live would silently
re-identify every existing conversation: the next message in a topic would land in a brand
new one with no context, while the old agent child sat resident until reclaim. Writing the
durable answer and saying "on restart" is the honest version.

`model` and `permissions` are the per-target settings. A permission row's levels come from the
agent's session modes, asked for by the same `ModelCatalog` probe as a model list; until they are
known the row has no options, so it is drawn as a screen of its own that asks. The model's option
list has a condition worth remembering: a model list exists only on a **live ACP session**, and a conversation has at
most one — so buttons are offered for the agent answering *here*, and any other agent's
model is set by typing the name. The empty case gets a sentence naming which condition is
missing (`settingTypedOnlyHint`), never a blank menu. An unrecognized name is **accepted**
rather than refused: the selector is not the set of names a harness takes (claude documents
`opusplan`, `best`, a full model id, none of which the ACP config option lists), so the ack
says it was not advertised instead.

What is **not** editable is refused *by name* (`NOT_EDITABLE`), with the reason, rather than
answered "no such setting" — a real config key deserves better than being told it does not
exist. `access.allowFrom` is out because one wrong value locks the operator out of the
surface they would use to fix it; credentials because a chat log is the wrong place for
them; `routing.pipeline` because a rule is a structure, not a value a picker can offer; and
the `EXPERIENCE` knobs because they are not in the file at all.

A platform that draws its own screen (the web UI, `capabilities.settingsScreen`) gets the same
table as data as well (`SettingsScreen`): the group each row sits under, a one-line hint, when a
change lands where that is not "now", and the control it is changed with (`settingControl` —
switch, choice, or a screen of its own). Rows for the same agent are merged into one row whose
control is `agent`, with a `SettingsScreenField` per setting — the agent's model and permission
level today — and the fields keep the `stg:` ids their own rows had, so a tap opens the same
value screen it did before. An iteration's role is a row of the same kind, control `fields`: its
`target` is the role and never an agent (`iterateSetting`), since an agent may be called `main`. Those are presentation, but they are decided here with the
rest of the table so a new setting cannot compile without them. A switch or a choice posts
`sts:<reqId>:<n>`, an index into the `choices` the list was drawn with, which the daemon freezes
with the menu exactly as it freezes `stv:` options. A chat platform never builds any of it.

The write half lives in [`daemon/settings-store.ts`](../daemon/README.md) — this module
decides, that one touches the file.

## `skills-catalog.ts`

The rendering half of `/skills`; the data comes from [`daemon/skills-scan.ts`](../daemon/README.md),
which reads the skill directories off disk. Read the header comments in both — between them
they record why this is text rather than a picker, and why it is disk rather than the agent's
own ACP report.

The short version of each. **Text, not buttons:** 26 skills are installed here against
Discord's cap of 25 buttons per message, so a picker is a paging UI first; and buttons cannot
carry free text, so a tapped one would have to park a pending selection and wait for the next
message to complete it, buying a state machine and an expiry policy. None of that is needed,
because typing `/server-ops check the disk` already reaches the agent — a name outside the
generic vocabulary passes through untouched (`ConversationRegistry.route`). Invocation was
never the gap; discovery was.

**Disk, not the agent's report:** `available_commands_update` is authoritative but only exists
once a session has been built, and the daemon holds it in memory — so every restart emptied it
and the first `/skills` after an update reported nothing. Disk is readable cold.

Names only, no descriptions, **one per line**. A skill's `description` frontmatter is written
for a model deciding whether to load it and runs to hundreds of characters (`server-ops` alone
is over 300), so 26 of them fit in no platform's message. One-per-line costs nothing over a
comma-joined run — it trades `, ` for `\n`, 560 bytes against 709 — and a comma-joined run of
26 names is unscannable on a phone. The daemon still chunks the result, for a machine with more
skills than any seen so far.

## `paging.ts`

Page size, page arithmetic and the label budget, shared by the `/model`, `/setting` and
`/cd` menus. Page navigation **wraps** rather than disappearing at the edges — hiding ◀ on
the first page shifts every other button by one position between pages, and a disabled
button does not exist on Telegram at all.

**The page size comes from the platform, not from here.** `PAGE_SIZE` (6) is only the
default for a profile that declares no `menuPageSize`, because the limits are nowhere near
each other: Discord allows 25 components per message, Telegram's inline keyboard is
effectively unbounded but costs one screen row per button, LINE bundles at most 4 per
template. One shared number has to be the smallest of those, and the smallest is what made
`/cd` page through a ten-project workspace two items at a time. `resolvePageSize` applies
the default and clamps a declared number to the ceiling passed with it — `PAGE_SIZE_MAX` (24,
the largest page that is still one phone screen) for every menu, or `WORKDIR_PAGE_SIZE_MAX`
(61 — the scan's 60 sub-directories plus the root it prepends) for `/cd` when a platform
declares `workdirPageSize`. The two ceilings differ because the menus are bounded by
different things: a page of long model ids must fit a phone screen, a page of short directory
names only has the scan.

Every function here takes the size as a parameter, and the daemon **freezes** the resolved
number alongside the option snapshot when it posts a menu (`PendingModelMenu.pageSize` and
its siblings). A click arrives later; re-deriving the size then would compute page
boundaries the message on screen was never drawn with, so `Next ▶` would skip or repeat
entries.

## `frecency.ts`

`decayedScore` / `bumpedScore` / `rankByFrecency` — the ordering behind the `/cd` menu, so
the projects this machine actually works in come first. Alphabetical is the one ordering
guaranteed to ignore what the user does, and on a phone that meant paging to reach the
directory you reach every day.

Neither half of the obvious pair works on its own: a plain visit counter never forgets, so
last quarter's project outranks this morning's forever; a plain timestamp forgets
everything else, so one curious click displaces the project someone has lived in all month.
The score is therefore a sum over past visits, each discounted by its own age with a
fortnight half-life.

That sum looks like it needs every visit's timestamp. It does not: exponential decay is
memoryless, so decaying the running total to `now` and adding 1 gives exactly the same
number as decaying each visit separately — which is why
[`daemon/workdir-usage.ts`](../daemon/README.md) stores two numbers per directory instead
of a log that grows forever. That identity is the whole design and is not visible from
reading either function, so `frecency.test.ts` pins it against a brute-force sum.

`now` is a parameter, like every other clock in `core/`.

## `attachment-ingest.ts`

Pure orchestration; `download` and `save` are injected (the real IO, including the SSRF
guards, lives in [`daemon/attachment-io.ts`](../daemon/README.md)). Platform CDN URLs
expire, so attachments are downloaded and cached. Readable text ≤ `maxInjectBytes`
(100 KB) is inlined into the prompt; anything larger or binary gets a local path for the
agent to open itself. Above `maxDownloadBytes` (25 MB) nothing is fetched and only a
metadata line is emitted.

`download` may report a `name` and a `contentType` alongside the bytes, and both are
**fallbacks** — what the message element declared wins. They exist because the platforms whose
media needs a platform-specific fetch (Lark) are exactly the ones whose elements declare
neither, so the fetch is the only place either can be learned: a Feishu image has no filename at
all. Learning them late changes two decisions, which is why they are not merely logged — what
the saved file is called, and whether this was readable text after all.

**Pictures are also returned as bytes** (`images`), for a harness that takes them as prompt blocks
(see `promptBlocks` in [`daemon/`](../daemon/README.md)). Each keeps its path line unchanged. Only
what was sent *as* a picture qualifies (element type `image`, or an `image/*` mime), and only
PNG/JPEG/GIF/WebP, ≤ 3.75 MB each and 15 MB together — the strictest per-image cap among the APIs
a relay might front, and room left in a 32 MB request for the history. The type comes from the
bytes (`sniffImageType`), never the platform's label: a mismatched `media_type` is a 400, and a
prompt already in the harness's history is re-sent on every later turn of that session. Whatever
misses a cap or the format list is reported in `heldBack` for the daemon to log.

**Other files are returned as bytes too** (`promptFiles`, ≤ 10 MB each and 20 MB together), for a
harness that takes embedded resources. Inlined text, pictures and files share one more cap,
`MAX_PROMPT_INLINE_TOTAL_BYTES` (22 MB raw, 29.3 MB as base64): newer claude-agent-acp versions close
the connection on an ACP message over 32 MiB. What does not fit goes by path, which costs nothing on
the wire, and is in `heldBack`.

## `runtime-footer.ts`

Renders the trailing tagline from `FooterField`s, joined by ` · `, empty when no field is
available. `formatTokens` uses the same units the harnesses and Claude Code's own status
line use (`18k`, `324k`, `1.2M`) so numbers are comparable across surfaces. The home
directory is **passed in**, not read — that is the module's purity rule in miniature.

The context fields require the harness to report ACP `usage_update`. A harness that
does not renders no context segment rather than a guessed number.
The `effort` field is the same bargain: it prints only a level the harness reported, and
nothing for a harness with no level or one sitting at `default`.

## Tests

One test file per non-trivial file here. This module carries the repo's only enforced
coverage floor: **70%** statements/branches/functions/lines on `src/core/**`
(`vitest.config.ts`). When you add logic here, add the test — the threshold will fail CI
otherwise, and that is intended.
