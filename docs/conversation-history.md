# Past conversations

English | [简体中文](zh-CN/conversation-history.md)

Every turn that goes through the gateway is kept in a local library, so an agent can look up
something that was said in another topic, on another platform, with another agent — days or
weeks later. It is the gateway's own record, not the harness's: the terminal session you start
yourself in Claude Code or OpenCode is not in it.

The library is `<config dir>/history.db`, a SQLite file the gateway creates on first start. It
is `0600`, beside `conversations.json`, and holds the same kind of text the agents' own session
files do.

## What is recorded

One row per fact, in the conversation it belongs to:

- the prompt a turn gave the agent — an attachment is recorded by file name only, never by
  content;
- the agent's reply, in full;
- every tool call, as one row: its line (`Bash: git status`, `Read: src/daemon/turn-runner.ts`)
  and, under it, its whole arguments — a heredoc, an edit's replacement, a written file's content
  (up to 100,000 characters; a longer one says how much was cut). What the tool printed back is
  not kept: it is several times the size, and what the agent made of it is in its reply.

A harness that streams a call's arguments sends the call several times while they arrive; the
library keeps one row for it and rewrites that row, ending with the arguments the call ran with.
Rows written before this (2026-11-06) may hold several copies of one call, each with the line
only.

Work that happens outside a normal exchange is recorded too, with its kind: a scheduled task's
run (`schedule`), a sub-agent's topic or a `[sub-agent updates]` card (`subagent`), and output
an agent reports after its turn (`background`). A conversation takes the kind of its first turn;
the kind of a later turn is kept on that turn's rows.

**A write failure never fails the turn.** If the disk is full or the database cannot be opened,
the gateway logs it and answers as usual; the answer is the thing that matters, the index is
not.

## Turns

Every row the gateway writes during a turn belongs to it. A turn is one piece of work the gateway gave an agent: the
prompt that opened it (or a mid-turn message merged into it), the tool calls it made, and the
reply it ended with. Each turn also has one row of its own, carrying:

- the agent that answered it, and the conversation's **generation** — a counter `/new` and `/cd`
  bump when they destroy the agent's session, so turns on either side of a reset can be told
  apart;
- when it started and ended;
- what started it: a person's message (`person`), a scheduled run (`schedule`), an automatic
  continue after a failure (`continue`), a task handed to a sub-agent (`delegate`), a
  `[sub-agent updates]` card (`update`), or output the agent reported after its turn
  (`background`);
- how it ended: `done`, `refused`, `stopped` (`/stop`), `failed`, or `restart` — a turn the
  gateway never finished, found at the next start from the row still marked running. Its end time
  is then a lower bound: the newest message it managed to write. `refused` is a turn the model
  declined (ACP `stopReason: "refusal"`) after explaining why: the explanation is its reply, but it
  is not an answer, so `--turn done` and `--reply` pass over it.

Who owns which row:

- a message typed while a turn is running and merged into it belongs to **that** turn;
- a message the harness took but answered in a turn of its own (`detached`) is recorded with no
  turn: its answer arrives as a background burst, and filing the prompt under the turn that had
  just ended would leave that turn holding a question it never answered;
- output an agent reports after its reply was sealed is a turn of its own (`background`):
  filing it with the turn that asked would put words after that turn had ended. A burst cut off
  by `/stop`, by a new turn taking the lane, or by the agent process exiting is `stopped`;
- a scheduled run is a turn of its own (`schedule`), even when it speaks into a normal topic;
- a stopped turn keeps what it had written. The turn ran, and its partial reply is real.
- a failed turn ends with one row of role `error` carrying why it failed — the same words as the
  turn's own record — so `sessions read`, and `sessions read --turn <n>` for that turn, show the
  reason under the prompt that got no answer. Turns that failed before this row existed have the
  reason only in their record (`task-read --turn <n>`).

An existing `history.db` is migrated in place: the `turn` and `call` columns are added and left
empty on old rows, which read as turn `?`, outcome `unknown`. No turn is invented for them. Rows folded in
from web UI transcripts have no turn either — the web UI wrote them, not a turn.

## Reading part of a conversation

```bash
fleetherd sessions read '#12' --turn last
fleetherd sessions read '#12' --turn done
fleetherd sessions read '#12' --turns 3
fleetherd sessions read '#12' --turn 2 --role agent
fleetherd sessions read '#12' --since '#87'
fleetherd sessions read '#12' --grep 超时
fleetherd sessions read '#12' --role tool --tail 20
fleetherd sessions read '#12' --limit 40
fleetherd sessions read '#12' --reply
```

- `--role user|agent|tool` — only rows of that role.
- `--turn last|done|<n>` — the newest turn, the last turn **of the current agent and
  generation** that ended normally and said something, or turn number `n` counted from 1 in that
  conversation. After its reply an agent can go on by itself and only run tools; `done` passes over
  those turns, `last` does not. When no turn that ended normally said anything, `done` is the one
  that ended last, and the note says so.
  `--turns <n>` takes the last `n` (at most 100; the note says when it cut). Right after `/new`
  there is no finished turn in the new generation yet, so `--turn done` answers empty with a
  note saying so.
- `--since <message>` — rows after that message id (exclusive), from an earlier read. They come
  in the order they were written (by id, the same thing you resume with), so a transcript
  imported later can appear out of time order. When a bound cuts the answer, its note names the
  id to pass back as the next `--since`. With `--limit <n>` it reads a page: the first `n` rows
  after that id, and when more follow, the note names the id the next page starts after. It cannot
  be combined with `--turn`, `--turns` or `--tail`: those read from the newest end, and one cursor
  cannot serve both directions.
- `--grep <text>` — rows containing this text, in this conversation only.
- `--tail <n>` — the newest `n` matching messages, oldest first (same as `--limit`; with `--role tool`, the newest `n` tool lines). Cannot be combined with `--since` or `--limit`.
- `--limit <n>` — the newest `n` messages; with `--since`, the first `n` after that id instead.
- `--reply` — the reply of the last turn that ended normally and said something: the same selection as
  `--turn done --role agent`, so one word means the same thing here and in `task-read`.
- `--full` — accepted and changes nothing: a read is already whole.

The filters combine (AND), except `--since` with the turn filters or `--tail`, which is refused
rather than guessed at. A filtered read prints each row's turn number, that turn's outcome and
the agent that ran it. `--around` cannot be combined with them: it selects a window of its own.

**Tool calls are folded.** A read that does not choose rows by `--role` or `--grep` turns each
run of consecutive tool calls into one line, and a single call into its first line:

```text
[37 tool calls: Bash ×20, Edit ×12, Write ×5]
```

Tool calls are most of what a working conversation holds — 94% of the rows recorded on two days
in November — so an unfolded read was a page of commands with the person's words somewhere in
it. A run never spans two turns. `--role tool` lists the calls with their arguments, `--grep`
shows a matching call whole, and an `--around` window is not folded; the note says when a read
folded anything.

Every read is bounded: 500 rows (folded rows count as one) and 200,000 characters. A read that hits a bound says how many
rows it left out and which end it cut — a tail read (`--turn`, `--turns`, `--tail`, `--limit`) keeps the
newest rows, an ordinary or `--since` read (with or without `--limit`) keeps the oldest. A `--role tool` answer over 50 KB says so
and points at `--tail` and `--since`, because a harness may push an answer that size out of context.

## Searching it

```bash
fleetherd sessions search 跨会话查询
fleetherd sessions search 部署 --agent cc --days 30 --limit 20
fleetherd sessions search 'git push' --tools
fleetherd sessions read '#12' --around '#87' --window 10
fleetherd sessions list --days 7
```

`search` answers with the conversation id, the message id, the date, the title, the agent, the
platform and a matching excerpt. It searches what the person and the agents said; `--tools`
searches the tool calls too, arguments included. `--agent` is an exact match — a short name such as
`ag` for `ag@laptop` finds nothing, and the note then lists the agent ids the library holds.
`read` takes a session id (`#12` or `12`) or the topic id other commands print
(`web:main/c962cd3f`), or an unambiguous 8-character short topic id (`c962cd3f`), and prints it oldest first; `--around <message>` shows a window of `--window`
messages on each side (10 by default). `list` is the recently active conversations, each with its
id and key; a full page says there may be more and gives the `--days … --before <id>` that
continues after its last row.

Search is keyword search (BM25), not embeddings. Two details make it work in Chinese:

- **A run of Han characters is indexed as overlapping two-character words** — 「跨会话查询」
  becomes `跨会 会话 话查 查询`. SQLite's default tokenizer treats the whole run as one token
  and cannot find 「查询」 inside it; its `trigram` mode cannot match a two-character word.
  The split happens in JavaScript on the way in and on the way out, so a two-character search
  word is one of the indexed tokens.
- **A single character falls back to a substring match**, because one character is too common
  for a full-text hit to mean anything.

Scheduled-task output sorts after ordinary conversations, then by relevance, then newest
first — a noisy every-minute task would otherwise bury the conversation someone is looking
for.

## Sending to another session

```bash
fleetherd sessions send web:main/c962cd3f "The build finished; artifacts are ready."
fleetherd sessions send c962cd3f - <<'EOF'
Multi-line note for the other session's agent.
EOF
fleetherd sessions send '#12' "Check the latest migration log."
```

`sessions send <target> <text>` delivers a one-way message into another conversation's agent
(by full topic id `web:main/c962cd3f`, unambiguous 8-char short topic id, or `#sessionId`).
Unlike `send-message --channel` (which only posts chat text), `sessions send` wakes the target
agent: it starts a turn immediately when the target is idle, or queues behind the running turn
without interrupting it, and returns `{ target, status: 'started' | 'queued', messageId? }`.

The target chat shows a visible header (`↳ Message from <source> (<agent>)`, linked on the web
UI), and the target agent receives the text under a single-line source label with no gateway
instructions around it. Six guardrails apply:

- **Confirmation gating**: reuses `delegation.confirm` (`true` confirms every send with Send /
  Cancel buttons in the source conversation — typed replies never confirm; `'first'` confirms
  once per source conversation; `false` sends directly and posts a concise record line).
  An [external MCP caller](external-mcp.md#trusted-callers-trusted-true) (`trusted: true`) goes by it in a topic one of its `agents:`
  answers in, and always waits on the card from anywhere else. On the web UI it is
  [a card](web-ui.md) that also says what became of the message; a chat app shows the text and two buttons.
- **No self-delivery or external coordination topics**: sending to the current conversation or
  to an external caller's coordination topic is refused.
- **Private agent isolation**: private agents cannot send to or receive from other sessions.
- **Iterations**: of an [iteration](iterations.md#asking-for-a-job-from-anywhere) only the main agent can be written to, in the
  main topic; from a turn no person is in (or when sending out of an iteration topic), that waits
  for a tap under `true` or `'first'`, and sends directly with a record under `false`.
- **No slash commands**: delivery goes through the internal dispatch path, so `/setting` or
  `/kill` in the payload is never executed as a user command.
- **Anti-loop circuit breaker**: capped at 5 sends per 60 seconds per source conversation, and
  at 20 consecutive hops between any pair of conversations without a human message in either
  (a human message in either conversation resets the pair's hop counter).

## What is imported

The web UI has kept each topic's transcript on disk since 2.13.0
([Web UI](web-ui.md#what-to-expect)). On the first start with a library, those
transcripts are folded in, with their topic titles, so the history does not begin empty. The
import records each file once, and takes nothing of a topic the library already recorded as it
happened, so a restart does not duplicate anything. (Before 2026-11-06 it did: a topic opened
after the library existed was imported again at the next restart, and those copies are still in
a library that ran then.) Conversations on Telegram,
Discord, Slack and the rest cannot be read back from those platforms, so for them the library
begins the day it is turned on.

## Privacy

The file holds the full text of every prompt and reply, including whatever an agent read out
loud. That is the same sensitivity as the harnesses' own session files, which is why it is
`0600` and why the import and the library live in the gateway's config directory. Deleting
`history.db` deletes the library; the web UI transcripts are untouched, and a later start
imports them again (their once-only marks went with the file).

## If `conversations.json` cannot be read

`conversations.json`, beside the library, ties each conversation to its agent: which one answers it,
which of that agent's sessions it continues, in which directory and with which model. If the gateway
cannot read it at start — cut short, edited wrong by hand, owned by another user after a run with
`sudo` — it starts all the same:

- The file is renamed to `conversations.json.damaged-<time>` in the same directory, its content
  unchanged and closed to other users. The log says which file, why, and the new name. The gateway
  never touches that copy again.
- If only some of its records are bad, the log says how many, and every other conversation goes on as
  before.
- A conversation whose record was lost starts over with its next message, as a new one would: with the
  agent your routing picks, in a new session. The old session is still on the agent's own disk.
- If the file cannot be renamed, because the directory is not writable for instance, it is left as it
  is and nothing is written over it. The gateway works, but forgets at the next restart what changed
  since this one. The log says that too.

To get the lost conversations back:

1. Stop the gateway; a running one writes over the file you put back.
2. Repair the `.damaged-…` file: fix its owner or mode, or complete the JSON. Every record needs its
   `agent`.
3. Rename it to `conversations.json` and start the gateway. Its conversations continue their old
   sessions.

Step 3 replaces what was recorded in the meantime: a conversation opened since then loses its agent and
session and starts over with its next message. To keep those, copy their records from the current
`conversations.json` into the repaired file first.
