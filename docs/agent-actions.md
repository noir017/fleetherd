# What the agent can do in the chat

English | [简体中文](zh-CN/agent-actions.md)

## Asking you something

When the agent needs a decision it cannot make for you, it asks — as buttons, in the
chat, and it waits for the tap:

> **Which database should this project use?**
> **PostgreSQL** — you already run pgvector here, so reusing it costs nothing.
> **MySQL** — wider ecosystem, but there is no instance on this box yet.
>
> `[ PostgreSQL ]` `[ MySQL ]`

This is the model's own question tool, not a gateway feature bolted on top: the daemon
advertises ACP's `elicitation.form` capability, which is what unlocks Claude Code's
`AskUserQuestion` (the adapter keeps it disabled otherwise). Nothing is injected into the
prompt to make it work.

**When none of the options fit, just type the answer.** A message sent while a question is on
screen is recorded as the answer to that question instead of starting a new turn — so a form that
asks three things still asks all three, even if you answer the second one in your own words. Either
way the question is edited in place: the buttons come off and what you answered is written onto it.
`/stop` (or `/new`) calls the question off if you would rather not answer it at all. The agent can take it back as well,
when it no longer needs the answer: the buttons come off, the message says so, and what you type next is an ordinary message. A question also closes
this way when the agent's process ends before you answered.

In the web UI a question is a card: which question of how many, each option on a row of its own
with the model's reason under it — a multi-select is ticked and then sent with **Done** — and
whether typing an answer works. Once answered, the card keeps only what you chose. A permission
request is the same card, with the options that let the call run in the accent colour. A restart of
the gateway leaves the cards as they were; one nobody had answered by then reads **Unanswered** and
can no longer be answered.

**Some agents ask for more than a choice: a name, a number, a box to tick.** In the web UI all of it is one form in one
card. Fill it in and press **Submit**, and the agent gets it all at once. A field that has to be filled in says so.
If a value does not fit, the card stays open and tells you which and why. **Cancel** tells the agent it got no answer.
What you type in the message box meanwhile is an ordinary message to the agent, not part of the form.

In a chat app the same form comes one field at a time: type what is asked for, or tap where there is something to choose. You can skip
what is optional and call the whole form off at any step. Nothing goes to the agent before the last field.

What you filled in stays readable on the card afterwards, a password too.

Harnesses that do not implement elicitation — `dsh` (as of 0.1.2-rc.1), or `opencode`
before 2.6.7 — can still put buttons in front of you with the `ask` CLI, which their models find
through the bundled skill. Failing that, the model asks in plain text and ends its turn, and
you answer in the next message.

## Acting in the chat

Plain text streams back automatically. The gateway adds **nothing** to what the agent reads — no
preamble, no reminder about where it is running; it gets your words and your attachments. (In the
topics of an [iteration](iterations.md) the gateway writes the messages itself, and you can read
them there.) What it can do beyond answering reaches it the way any capability does, through its own harness:

- **Three native tools**, `send_file`, `schedule` and `skills`, on every ACP agent (Claude Code,
  Codex, OpenCode, Antigravity, …): the daemon hands each session a small MCP server, so they sit in
  the agent's tool list like any other — marked to load up front, so Claude Code does not hold them
  back behind its tool search. `skills` searches and reads the
  [skill library](skills.md#resident-and-library) — the skills not in the agent's own list.
- **A skill** for the rest — posting to other chats, reading history, replies, edits, threads,
  button questions, voice transcripts. The daemon links the bundled [skill](../skill/SKILL.md) where each harness
  reads skills — `~/.claude/skills` for Claude Code, `~/.agents/skills` for Codex and OpenCode,
  `~/.gemini/config/skills` for Antigravity — once that harness has been run on the machine. Until it is
  needed, it costs the one line of description every skill costs, which ends with the library
  skills that agent can reach ([how](skills.md#how-it-reaches-an-agent)). Its body points at
  `fh help <topic>` (`fh` is the short alias for `fleetherd`; both work identically) — `files`, `schedule`, `channels`, `history`, `messages`,
  `threads`, `ask`, `voice`, `sessions`, `tasks`, `iterate` — which prints that topic's commands and rules,
  the long pages opening with a few lines of the commands used most; `fh help <topic>
  <command>` (`help schedule add`, `help tasks task-read`) prints one command's options and the
  notes about it.
  `sessions` covers both reading past conversations and delivering one-way messages to another
  session's agent (`sessions send <target> <text>`, see [Past conversations](conversation-history.md#sending-to-another-session)). A second
  skill, `super`, is linked beside it: how to split a job across [sub-agents](sub-agents.md) when
  you write `/super`. `iterate list` and `iterate show` read how an [iteration](iterations.md)
  stands; `iterate set`, `new`, `start` and `resume` [change one for you](iterations.md#having-an-agent-change-it) when you ask
  for it, and the rest of `iterate` is how its three agents hand in their part.

Antigravity (`agy`) has the tools too, because it runs as `agy acp`. See
[`src/ipc/README.md`](../src/ipc/README.md) for why exactly these tools, and how the prompt injection
this replaced was retired.

**Pictures arrive as pictures.** A screenshot or photo you send is put in front of Claude Code,
Codex and OpenCode as an image, so the agent sees it without opening a file — and the message
still says where it was saved, for an agent that wants the file itself. PNG, JPEG, GIF and WebP,
up to about 3.75 MB each and 15 MB across the pictures sent together; anything past that, in
another format (HEIC, say) goes by path only, as every picture did before 2.4.0. Antigravity is
sent the picture too, though a model that cannot see (GPT-OSS) answers that it cannot and is left
with the path.

**And the agent's pictures come back as pictures.** An image the agent puts in its reply (an ACP
`image` block) is sent into the chat as a file of its own, where it falls between the text around
it — the web UI and the chat apps show it inline. PNG, JPEG, GIF and WebP, read off the bytes rather
than taken from what the agent called it, up to 15 MB; anything else is left out and logged. The
turn is marked done only once its pictures have been sent. A sub-agent's pictures stay out of the
reply, like its text.

What the `schedule` tool registers is described in [Scheduled tasks](scheduled-tasks.md).
