# Chat commands

English | [简体中文](zh-CN/chat-commands.md)

Registered as native slash commands where the platform supports them (Telegram,
Discord, Slack), and equally usable as plain text everywhere else.

| | |
|---|---|
| `/help` | everything below, for the agent currently answering |
| `/new`, `/clear` | start a fresh conversation (clears context) |
| `/stop` | stop the current turn — or background work reporting in after one — keeping the conversation |
| `/reconnect` | follow the agent's last turn again after its connection was lost, sending nothing (web agents) — see [below](#reconnecting-to-a-turn-reconnect) |
| `/kill` | end the agent process, keeping the conversation — the next message resumes it |
| `/recall [all]` (`/unqueue`) | withdraw the message you sent mid-turn that has not reached the agent yet (`all`: every such message) — see [below](#sending-while-the-agent-works) |
| `/sendnow` | send the held mid-turn messages to the agent at once (agents that accept mid-turn messages only) — see [below](#sending-while-the-agent-works) |
| `/cd` | choose the directory this conversation works in — see [Working directory](working-directory.md) |
| `/agent` | choose which agent answers this topic, by id, grouped by machine — see [Remote hosts](remote-hosts.md#choosing-an-agent-agent) |
| `/title` | name this topic; it is named automatically otherwise — see [Topic names](topic-names.md) |
| `/setting` | change a saved setting in config.yaml — see [Settings from chat](settings.md) |
| `/reload` | apply an edited config.yaml without restarting — see [Configuration](configuration.md#changing-it-while-the-daemon-runs) |
| `/cc`, `/oc`, `/cx`, `/gm`, `/agy` | one per configured harness — see [below](#agent-commands) |
| `/compact`, `/context`, `/model`, `/effort`, `/usage`, `/doctor`, `/mcp`, `/init`, `/review` | a generic vocabulary, translated to each harness's own spelling — see [below](#generic-commands) |
| `/super <job>` | split a job across agents working in parallel — web UI only, see [Sub-agents](sub-agents.md) |
| `/btw <question>` | ask something on the side, even mid-turn — answered apart and kept out of the conversation, see [below](#side-questions-btw) |
| `/fork` | copy this conversation into a new topic beside it, to carry on two ways from here — web UI only, see [below](#forking-a-topic-fork) |
| `/fork <N>` | copy this conversation truncated after turn N into a new topic beside it — web UI only, see [below](#forking-a-topic-fork) |
| `/rewind [N]` | rewind this conversation in place to before turn N (conversation only; files on disk are kept), see [below](#rewinding-a-conversation-rewind) |

`/usage` and `/context` sent while the agent is in the middle of a turn are answered by the
gateway itself — context, cost so far, how long the turn has run — instead of being passed to the
agent, where they would wait for the whole turn to end. Send them again once it finishes for the
agent's own, fuller answer.

## Sending while the agent works

A message sent while the agent is in the middle of a turn **does not stop it**. Like typing into
Claude Code's own CLI while it works, the message is handed to the agent, which reads it at its
next natural point — after the command it is running finishes, before it decides what to do next —
and answers it as part of the same reply:

```
you    run the full test suite
agent  ⚙ npm test …                  ← still running
you    and check the docs build too   ← the tests keep running
agent  All 2070 tests pass, and the docs build is clean.
```

Not every agent can take a message mid-turn. Where one cannot, the message waits and is sent as
soon as the turn ends — still without stopping anything:

| Harness | A message sent mid-turn |
|---|---|
| `claude` | joins the running turn |
| `codex` | joins the running turn |
| `opencode` | joins the running turn (2.6.7+; older releases wait for the turn to end) |
| `agy`, `custom` (e.g. CodeBuddy Code) | waits for the turn to end |

Every other harness waits too — `custom` is any ACP program, and only one that declares it can take
a message is the exception. Waiting is not a way to stop or redirect a long turn: if it is urgent,
send **`/stop`** first — it ends the turn at once — then the message, which starts a fresh turn.

A message that has not reached the agent yet can be withdrawn with **`/recall`** (`/recall all` for
every one; `/unqueue` is the same). A message the gateway is holding for the running turn can also be
sent at once with **`/sendnow`**, but only on an agent that accepts messages mid-turn; on any other the
reply says so and the message runs after the turn. Neither command stops the turn.

Slash commands (`/compact`, …) always wait for the turn to end: a command only runs as one at the
start of a message. To actually stop the agent, use **`/stop`** — it is the only thing that does.

What `/stop` does with the rest:

- **Messages that had not reached the agent yet are kept**, not sent and not lost — the one that
  started the turn too, if the agent was still starting or its files were still on the way. The stop's
  answer quotes them; they go in ahead of whatever you send next. `/stop` again drops them, and
  `/new` does too — either way the answer says which. A slash command that had only just been sent is
  dropped, and named, rather than put in front of your next message as if that were its argument.
- **A message you send after `/stop`**, while the agent is still winding down, starts the next turn
  as soon as the stopped one ends.
- **An agent that does not stop within 20 seconds** has its process ended, and the chat says so;
  the next message picks the conversation up where it was (as with `/kill`). Anything it did after
  the stop is shown, each tool marked `still running after /stop`.

## Side questions (`/btw`)

`/btw <question>` asks the agent something without touching the work in progress — like Claude
Code's own `/btw`. The question goes to a **copy** of the conversation, so the answer knows
everything said so far; the copy is deleted afterwards, so neither the question nor the answer
becomes part of the conversation, and the agent's next turn has never heard of them. A turn that
is running carries on: nothing is stopped, and the question does not wait for it.

```
you    refactor the session store
agent  ⚙ npm test …                      ← still running
you    /btw which branch is this on?
agent  ↪ btw: which branch is this on?    ← a message of its own
       feat/session-store
       side question — not kept in this conversation
```

The answer is its own message, opening with the question. Where the platform has replies it is a
reply to your `/btw` (a quote on Telegram, Discord, Lark and QQ, the question's thread on Slack), so it
hangs off the question rather than following the conversation; a refusal is sent the same way. The
web UI keeps both out of the transcript: the question stays as one line, and the answer is read in a
card over the composer — see [the web UI](web-ui.md). It costs a full turn's worth of tokens — the copy reads the whole conversation — but
is asked of the agent already running rather than a new one. `/stop` stops it along with anything
else running. It takes words only;
send pictures as an ordinary message.

| Harness | `/btw` |
|---|---|
| `claude` | yes |
| `codex` | yes |
| `opencode` | between turns only — a copy taken mid-turn carries on with that turn too, repeating its commands, so a `/btw` sent while one runs is queued (it says so) and asked as soon as the turn ends; `/stop`, or the conversation ending first, drops it and says so |
| `agy`, `gemini`, `dsh` | not supported |
| `custom` | if the agent declares `session/fork` (CodeBuddy does not); otherwise it says so |

A conversation that has not started yet has nothing to ask about, and says so.

## Reconnecting to a turn (`/reconnect`)

An agent that is a service of its own — one on a web page, say — can go on working after the gateway
lost sight of it. `/reconnect`, or **Reconnect** in the web UI's topic toolbar, follows its last turn
again and shows what is still missing of the reply. It never sends the agent anything: not your last
message again, nor one it refused in the meantime.

- **Where**: agents that can pick a turn up — a [`connect` agent](agents.md#an-agent-that-is-already-running-connect),
  or one that declares `reconnectTurn` — in any topic that was sent a message. It needs no ❌ notice,
  and works after `/stop`, after a finished turn and right after a gateway restart.
- **While a turn runs** the button is greyed and the command says so.
- **A finished turn** is not repeated: an agent that takes each message by an id adds only what you
  have not seen.
- **When there is nothing to follow** — the agent never got the message, or its session is gone — it
  says so, and sends nothing. The message is yours to send again.
- **After `/new` or `/cd`** there is nothing to reconnect to until the next message.

A message the agent refuses because it is still on the one before gets a ❌ of its own. **Reconnect**
there is to the earlier turn; **Resend** is the refused message, which otherwise goes with your next one.

## Forking a topic (`/fork`)

`/fork` copies the conversation into a **new topic beside this one**, so you can try something
else from here without losing the way you were going. The new topic is an ordinary conversation:
the same agent, directory, model and effort, the same permission level, and everything said so
far — the agent's own copy of its session, not a summary. Carry on in either; neither sees the
other's turns. It is also in each topic's ⋯ menu as **Fork**.

Pass a turn number (`/fork <N>`) to fork the conversation **truncated after turn N** (keeping turn
N and discarding later turns in the copy). Turn numbers follow the same 1-based numbering shown in
the `/fork` receipt (`at turn N`). Truncated `/fork <N>` uses the same anchor mechanism as
`/rewind` and requires `claude` or `codex` plus a recorded anchor on turn N (turns from before the
upgrade have no anchor and cannot be used).

```
you    /fork
agent  Forked into fix login (fork) at turn 6: it carries on from everything said here so far,
       as a conversation of its own. This topic is unchanged.
```

In the list the fork sits right after the topic it came from, with a fork mark, and its page opens
with a line saying where it came from and at which turn — tap it to go back. The messages are not
copied onto the new page; the agent has them. A fork is yours, not a sub-agent: forking an agent's
sub-agent topic does not put the copy under that agent, and the copy has its own sub-agents —
it cannot reach the ones the original started, even though its context mentions them, so asking it
to message one of those is refused. Deleting the original keeps the fork, which then no longer
says where it came from.

It is refused, with the reason, while a turn or background work is running (a copy taken then
would hold half of it — fork once it ends), in a topic that has not started yet, and on agents
that cannot copy a session:

| Harness | `/fork` |
|---|---|
| `claude`, `codex`, `opencode` | yes |
| `agy`, `gemini`, `dsh` | not supported |
| `custom` | if the agent declares `session/fork` (CodeBuddy does not); otherwise it says so |

Only the web UI has a topic list to put the copy in; anywhere else `/fork` says so. Only you can
fork a topic — no agent can, so an agent cannot open conversations of its own without the
[sub-agent](sub-agents.md) card.

## Rewinding a conversation (`/rewind`)

`/rewind <N>` rewinds the current conversation **in place** to **before turn N** — discarding turn N
and every turn after it from the agent's context so you can rephrase and retry without opening a
new topic. **Files on disk are never reverted** (only the conversation context is rewound; on chat
platforms, already-sent messages also stay in the chat history).

- `/rewind` (no argument): lists up to the 8 most recent rewindable turns in the current context
  (turn number, time, and first 60 characters of your message). Platforms with interactive buttons
  show a clickable menu; others prompt you to send `/rewind <N>`.
- `/rewind <N>`: rewinds to before turn `N` (1-based turn number in the current context). When `N`
  is the first turn of the current context (e.g. `/rewind 1`), context is cleared in place (same
  session effect as `/new`, keeping the same topic). The previous agent session is kept on disk and
  not deleted.
- On IM platforms, the gateway replies with a confirmation quoting your original prompt(s) from
  turn `N` (including any mid-turn messages merged into that turn). In the web UI, messages from
  turn `N` onward are removed from the transcript and the prompt text is placed back in the composer
  for editing.

| Harness | `/rewind` & `/fork <N>` |
|---|---|
| `claude` | yes (`claude-agent-acp` 0.81.2 and 0.119.2) |
| `codex` | yes (`codex-acp 2.5.0`) |
| `opencode`, `agy`, `gemini`, `dsh`, `custom` | not supported (refused with reason) |

It is refused without side effects when:
- a turn or background task is currently running in the conversation;
- the conversation still has unfinished sub-agents;
- turn `N` is not in the current context (predates `/new` or `/cd`), was already rewound, or its
  preceding turn has no recorded anchor (turns recorded before the upgrade cannot be used as rewind
  points);
- the bound harness does not support truncated fork.

Only a person can trigger `/rewind` — no agent, reverse command, or MCP tool can invoke it.

## Agent commands

An **agent command** is named after its harness — `/cc` claude, `/oc` opencode,
`/cx` codex, `/gm` gemini, `/agy` Antigravity. Only the harnesses you configure
are registered. It does two things:

```
/oc fix the failing test    →  answer this conversation with opencode, and ask it
/oc                         →  choose opencode, then ask WHERE (a new conversation),
                               or list opencode's own commands (an ongoing one)
```

The binding is **sticky**: everything after `/oc` keeps going to opencode. And
once that agent has a session in the topic, **the topic keeps it** — naming a
different agent there is refused, with the session id and working directory of
the one that is answering. To carry the work on with another agent, open a new
topic, start it with that agent's command, and hand it the id: it can read the
earlier conversation itself. In the [web UI](web-ui.md), the refusal also
carries a **Continue with `<agent>` in a new topic** button that opens a new
topic bound to the wanted agent in the same working directory and seeds the
composer with an editable draft naming the earlier agent, session id, working
directory, and topic link — nothing is sent until you send it. `/new` clears a
topic, after which any agent can take it. The full harness name (`/opencode`)
still works if you type it — it is just not registered, so it costs no slot in
the platform menu.

An agent the harness table cannot name — a second opencode, say, on another
[host](remote-hosts.md) — gets a name of its own from a routing rule:

```yaml
routing:
  pipeline:
    - when: { command: oc2 }
      use: { agent: opencode-devbox }
```

`/oc2` then does for that agent what `/oc` does for the first opencode, and it is
registered too, listed in `/help` by the agent it selects. Only a rule whose one
condition is `command` is registered, and only if it comes before every rule that
matches on something else: the menu is the same in every chat, and an earlier
`when: { platform: … }` rule would answer `/oc2` itself in the chats it covers.

A name whose harness you have **not** configured (`/agy` with no `harness: agy`
agent) is answered with exactly that, and runs no turn — otherwise it reaches
whichever agent is bound still spelled `/agy …`, which reads it as one of its own
slash commands, finds nothing, and replies that a command ran and produced no
output.

The bare form is also how you reach a harness's *own* commands
(`/customize-opencode`, and friends) — once the conversation is under way. They
are deliberately not registered globally: native slash is per-bot while agents
are per-conversation, so a merged menu could neither say who owned an entry nor
route it to them. A harness that reports no command list (`agy`) simply confirms
the switch.

## Generic commands

Generic commands are rewritten to the target harness's native spelling
(`/compact` → gemini's `/compress`), and a harness with no equivalent says so
instead of spending a turn on a prompt it will misread.

Some of them the gateway answers itself where the harness has no command for it,
because the capability is there over the protocol rather than as a slash:
`/context` prints the last usage the agent reported, `/model` shows and switches
the model, and `/effort` shows and switches the reasoning effort.

### `/model`

`/model` alone opens a **paginated button menu** of the models the agent offers,
starting on the page holding the current one; ◀ ▶ turn the page on the same
message, and tapping a model switches it for that conversation. On Discord,
Telegram, Slack and Lark, which is where a message's buttons can be replaced —
elsewhere it prints the same summary line as before. `/model <part of a name>`
switches by substring on every platform, listing the candidates when the query is
ambiguous rather than guessing. Both work on `opencode` and `claude`; neither
advertises a `/model` command, and both expose the selector over ACP.

A `custom` agent — your own ACP program — gets the same menu when its session
declares a `model` option (CodeBuddy does), and otherwise `/model` is passed to it
as typed, as every command to a custom agent is. The first `/model` in a
conversation whose agent has not started yet starts it to find out, which is the
same start the forwarded message would have caused.

The model you pick is remembered for the conversation, not just for the running
agent: it is still in force after `/new`, after `/cd`, after the agent was stopped
for idleness and after a daemon restart — the gateway sets it again on the new
session where the harness would have started on its default. Choosing another agent
for the conversation forgets it, since the next agent's list is a different one.

### `/effort`

`/effort` works the same way on `claude`, `codex` and `opencode`: alone it opens a
menu of the levels with the current one marked (a line of text where buttons
cannot be edited), and `/effort high` — or any unique start of a level, `/effort x`
for `xhigh` — switches it for the conversation from the next message on. The
levels come from the model, not the harness, so they change with `/model`, and a
model can have none: opencode offers them only for models with reasoning variants,
and codex only for models in the installed codex-cli's own catalog (on 0.155.1,
`gpt-6-luna` is not one; 0.156.1 knows it). The reply says which case you are in.
The choice is remembered like the model's: it survives the agent being stopped for
idleness — the gateway re-applies it, since claude and codex come back at their
default level — and `/new`, `/cd` and a daemon restart, until another agent is chosen.
`agy` offers levels only on its Gemini models.
