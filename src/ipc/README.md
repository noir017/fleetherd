# `src/ipc/` — reverse commands

The channel that lets a running agent act on the chat beyond streaming text: send a
file, react, reply, open a thread, read history, ask a button question.

A reverse command never touches the platform API. It connects **back** to the daemon over
a unix socket, and the daemon resolves "which conversation is this?" from the turn token
and executes on the right adapter.

```
agent (Bash)                                  agent (native tool, via MCP)
  └─ fleetherd send-file ./report.pdf      └─ send_file {path: "./report.pdf"}
        │  commands/reverse.ts                        │  commands/mcp.ts (fleetherd mcp)
        │    → builds an IpcAction                    │    → ipc/tools.ts → the same spec's build
        └──────────────┬──────────────────────────────┘
                       │  ipc/client.ts → connects, sends {token, action} as one JSON line
                       ▼
    unix socket  (<configDir>/daemon.sock, umask 0o077 + chmod 0600)
        │
        ▼  ipc/server.ts  → parseIpcRequest (zod, strict)
    daemon.resolveChannel(token)  → token → session → activeChannel
    daemon.handleReverse(action, address)    → platform.sendFile(...)
        │
        ▼  {ok: true, data} back as one JSON line → rendered as TOON (stdout, or the tool result)
```

This module imports nothing from the project except `types.ts` and `legacy-name.ts`.

## Files

| File | Role |
|---|---|
| `commands.ts` | `REVERSE_COMMANDS` — the single source of truth for the command catalog |
| `tools.ts` | `NATIVE_TOOLS` — the commands an agent also gets as native tools, as views of their specs |
| `external-tools.ts` | The external MCP entrance's tools (`skills`, `tasks`, `sessions`, `fetch_file`, and trusted-only `schedule`, `send_file`, `messages`, `gateway`, `iterate`), as views of the same specs |
| `mcp-rpc.ts` | MCP's JSON-RPC half (initialize, ping, tools/list, tools/call), shared by `fleetherd mcp` on stdio and the external entrance over HTTP |
| `protocol.ts` | The `IpcAction` union + its zod validation schema |
| `server.ts` | Daemon-side socket server |
| `client.ts` | CLI-side client used by short-lived reverse-command processes |

## `REVERSE_COMMANDS` is the single source of truth

One spec array drives four places, so they cannot drift:

- `cli.ts` registers commander subcommands from it (usage string, options, `build`).
- `fleetherd help <topic>` renders each spec's usage and options onto the page its
  `topic` names (see below), and `fleetherd help <topic> <command>` one of them: a command, or one
  action of a command typed `<command> <action>`. An action's synopsis is read off the command's
  description (`…: add | list | show <id> | …`) and its options off their `add/edit:` prefixes, so a
  multi-action command's new option needs that prefix (a test refuses one without).
- `tools.ts` builds the native tools from the specs they name: a tool's parameters are the
  command's positionals and options, its parameter descriptions are the option descriptions, and
  its arguments go through the spec's own `build` — a tool call is validated exactly as the same
  command typed into a shell.
- `daemon.ts` `handleReverse` dispatches, with an exhaustive `never` guard.

**Adding a reverse command is two edits**: one arm in the `IpcAction` union
(`protocol.ts`) and one entry in `REVERSE_COMMANDS`, whose `topic` is required — a command
has to say which help page an agent will find it on. CLI registration and the help page
follow automatically, and a missing `handleReverse` arm **fails to compile**.
Do not make it a native tool (`NATIVE_TOOLS` in `tools.ts`) by default: every tool's schema rides
along in every request on every harness ([below](#why-exactly-these-three-tools)).
Do not add a command by hand-registering it in `cli.ts`. (`help` and `mcp` are the commands
registered there by hand: `help` is local and never reaches the daemon, and `mcp` is the tools'
front door rather than a command of its own.)

The catalog: `send-message`, `reply`, `edit-message`, `send-file`, `fetch-file` (a web UI
`f/<id>` file, written where the agent runs — `daemon/fetch-file.ts`), `react`, `delete`,
`fetch-messages`, `create-thread`, `ask`, `voice-log`, `channels`, `sessions`, `schedule`, the
sub-agent `task-*` commands, `iterate` (what an iteration's agents hand in, the main agent's status
page, and read-only `list` / `show` / `page` / `records`), `reload`, `pods` / `pod-add` / `pod-remove`
(the machines agents run on, `daemon/pod-admin.ts`), and `skills` (the gateway's own skills: list, show, create, patch,
archive, history, revert — `daemon/skills-store.ts`, each write a commit in the skills repository).

## What an agent is told: nothing. What it can find

The gateway puts no text of its own into the agent's prompt — no preamble, no reminder (see
"Nothing of the gateway's in the agent's prompt" in [AGENTS.md](../../AGENTS.md)). What an
agent can do here reaches it through its harness's own mechanisms, in three layers:

1. **Three native tools**, `send_file`, `schedule` and `skills` (`tools.ts`). `fleetherd mcp`
   (`commands/mcp.ts`) serves them over MCP on stdio, and the daemon lists that server in every
   ACP session's `session/new` (`daemon/agent-acp.ts` `acpMcpServers`), so the harness starts one
   per session. Same socket, same session token, same TOON answer as the shell command. An agent
   on a remote host starts its host's shim instead, and the gateway serves that session in its own
   process rather than spawning the server (`daemon/remote-hosts.ts` runCli, `mcpSession`).
2. **The bundled skill** (`skill/SKILL.md`), whose one-line description is the only thing in
   context until an agent needs it. Its body sends the agent to `fleetherd help`. The daemon
   links it into the skill directories the harnesses read (`daemon/skill-link.ts`), as a copy
   whose description ends with the same library line as the `skills` tool
   (`daemon/bundled-skill.ts`, below).
3. **`fleetherd help <topic>`**, the reference: each topic's commands rendered from the
   specs, plus its `notes` — the rules, the traps, the defaults. A long page opens with `quick`, at
   most ten lines of the commands used most, each example parsed by the CLI in a test; `help <topic>
   <command>` is one command's part of the page, with the notes that name it or its flags and the
   ones that name nothing in particular.

### Why exactly these three tools

A tool's definition is context the agent pays for whether or not it is used. Measured 2026-10-09
(`project-scripts/aa-native-tools/probe-tokens.mjs`): on Claude Code the first two add about 1,030 input
tokens to every request — cached after the first, but every request; the `<system-reminder>` they
replace was about 80. Codex 0.159.2 lazy-loads MCP tools behind its own `tool_search` and OpenCode
2.0.26 exposes them inside its code tool, so there they cost less. So a tool has to be something an
agent can neither do without nor guess exists:

- `send_file` is the one act a text reply cannot perform: a file has to be uploaded, not
  described.
- `schedule` is the one capability agents reliably get wrong without being told. Asked for "every
  morning at 8", a model reaches for its own harness's scheduler, which lives inside the agent
  process and dies with it — the gateway stops idle sessions after an hour, and on every restart.
- `skills` (2026-11-06) searches and reads the skill library. A library skill is linked into no
  harness's skill directory, so nothing tells an agent it exists; linking every skill instead puts
  every description in every request, which past a few dozen skills costs more than one tool. It
  offers only `search` and `show` — `NativeTool.options: []` keeps the command's write options out
  of the schema — and its description ends with what the library holds for that agent — its
  library skills' names, the most used first, up to `LIBRARY_NAMES_MAX` (`tools.ts` libraryLine) —
  asked of the daemon at `tools/list`. That line is a fact about the deployment, not instructions:
  the same rule as every other description here. A search that finds nothing answers with the
  same line (`daemon/skill-library.ts`), so a miss names what there is instead of counting it.

A command's option becomes a tool parameter by itself, except one marked `cliOnly` (`ReverseOption`): `schedule
--keep-context`, which an agent needs only after a refusal that spells the command out (`core/schedule.ts`
`withReason`). A parameter would be paid for in every request to say what that sentence says when it matters, so the
option is on the help page and in the refusal, and nowhere in the tool, whose description and schema a test holds free
of it (`tools.test.ts`).

Every native tool carries `_meta: {"anthropic/alwaysLoad": true}` (`commands/mcp.ts`). Claude Code
defers MCP tools behind its ToolSearch, which kept these three — and the library line — out of the
first turn; with that key (2.1.330, measured) it loads them up front. A harness that does not know
the key ignores it (MCP's `_meta` is an open map), so it is not a per-harness switch. The external
entrance's tools (`external-tools.ts`) do not carry it: their caller is a program the operator
connects, and whether its tools load eagerly is that client's to decide.

The harnesses that do not show a deferred tool's description before the first turn — codex,
opencode, agy, CodeBuddy — list skills instead, so the bundled skill carries the line too: the
daemon renders a copy of `skill/` per skill directory with `libraryLine` appended to the frontmatter
description and links that copy, never the package's file (`daemon/bundled-skill.ts`). One copy per
directory rather than per harness because `~/.agents/skills` is read by codex and opencode alike:
the line names what reaches every harness reading it. It names as many skills as the Agent Skills
spec's 1,024-character description has room for and says how many more there are, never counts alone:
from 2026-12-13, when the library passed the old limit of 40 and the line became counts, sessions
opening a library skill by name fell from 25% to 1%. The rewrite is parsed back as YAML and dropped
unless only the description changed.

The skill documents these as CLI commands as well, and an agent that does not see the tools up
front takes that route: in the 2026-10-09 end-to-end run, Claude Code called `mcp__chat__send_file`
and `mcp__chat__schedule`, OpenCode called `tools.chat.send_file`, and Codex — whose tool list
starts without them — read the skill and ran `fleetherd send-file`. Same command, same result.

The rest stay CLI commands behind the skill:

| Command | Why it is not a tool |
|---|---|
| `send-message`, `reply` | The agent's plain text already streams into the chat. A command to send text is a slower way to do what happens by itself. |
| `edit-message` | The daemon already live-edits the turn's message. |
| `react`, `delete`, `create-thread`, `fetch-messages` | Chat-client chrome, not the work the agent was asked to do. |
| `channels` | Only needed to post somewhere other than here, which is rare and always deliberate. |
| `voice-log` | A confirmed voice transcript reaches the agent as the user's own typed words — the user read and approved them — so advertising that some messages were spoken would only invite second-guessing text that was already checked. It exists for the rare turn where a message reads like a mishearing. |
| `ask` | On `claude` and `opencode` (2.6.7+) the model asks with its own question tool over ACP `elicitation/create`, rendered as the same buttons. `dsh` (and older `opencode` such as 1.18.27) has no such tool; its models find `ask` through the skill, or ask in prose. |

### The task commands are commands, not tools

`task-agents`, `tasks`, `task-new`, `task-send`, `task-read`, `task-stop` and `task-verdict` (sub-agents —
daemon/delegation.ts) are reverse commands on the `tasks` help page, found through the skills: the
`fleetherd` skill's table, and the `super` skill (`skill-super/`), which is what `/super` loads.
2.18.0 served them as native tools to one dispatcher session (`mcp --dispatch`); with any agent able
to start sub-agents, the same reasoning as above applies — six schemas on every request of every
agent, for the few turns that split a job. They take no `--channel`: each acts from the asking
conversation, on a topic it opened, named as `topic`. `task-read` reads that topic from the
conversation library (`history/`), so its `--role`/`--turn`/`--turns`/`--since`/`--grep` are
`READ_FILTER_OPTIONS`, the same definitions `sessions read` uses. `task-verdict` is the one run from
the other side: a reviewer the review loop started (`task-new --review-by`) answers with it from its
own topic, and the daemon refuses it anywhere else.

### `iterate`: hand-ins, one page, five reads, and four things done for the person

`iterate next|ask|none|decline|add|move|pause|unneeded|verdict` is how an iteration's agents hand in (`daemon/iterate-service.ts`). The
spec checks the shape only and sends the command's words and the text as they are: what a hand-in must
hold, and who may give it now, is `core/iterate-hand-in.ts` (`parseHandIn`, `refusalOf`), because an agent that
cannot run commands ends its reply with a block holding the same words and text. The messages those
agents are sent show the command (`core/i18n/iterate.ts`); `commands/reverse-cli.test.ts` parses every
one of them, so the two cannot drift. Not a native tool: only the agents of an iteration need it, and each is told in the
message that starts its turn. Offered to the external entrance only for `trusted: true` callers granted `iterate` on a `hosted` topic, excluding the six hand-in actions (`next`, `none`, `ask`, `done`, `unneeded`, `verdict`).

A number after `next` or `decline` is the entry it is about, and only where a text follows it. `move` has all it
says in its words, so `words` holds up to four, and `pause` may come without a text. In a block the same line is read by
`parseHandIn` alone, so what the spec does with words that are not quoted it does too, and a test compares them. `next`, `none`,
`decline` and `add` are taken where jobs are picked, `unneeded` from the worker. In the main topic the ones that change the list have no
place in the state yet: they are read, checked for who sends them, and answered that they cannot be used yet
(`takenNow`), so that a command never seems to have worked.

`page` with a text is the main agent's page of what it found out written anew (`iterate-page-write`), taken from no
other conversation and for no other iteration: the action names none. Without a text it reads
(`iterate-page`), as do `records`, `jobs`, `list` and `show`. **A single word after `page` is an id, never a
page**, or `iterate page <id>`, typed after the pattern of `show <id>`, would leave a main agent with that
id for its whole memory. What a read or a write answers is written by the daemon
(`daemon/iterate-page.ts`), in the person's language, and printed as it is. A page that was not saved
because it had been changed is answered with the page as it is now, so it is a result and no error, which
would be one quoted line; `refused` makes the command exit with 1 all the same.

Who may read what is the daemon's (`IterateService.look`). The agent doing the job gets neither page nor
records nor the list of jobs, and `show` without the direction, the page and the settings: the person may have written there what only its
check is to go by, and a record says how its job is checked. It keeps that agent from coming across them and is no more than that.

`iterate set|new|start|resume` are what an agent does when the person asks it to. The options are sent as they were typed
(`IterateTyped` in `types.ts`, by option): `core/iterate-typed.ts` reads them, and what each may be is the page's own shape.
Whether it is done at once, waits for a tap or is refused is `daemon/iterate-asked.ts`'s to say. They are commands alone: the same
words in a block are refused, since a block is read when the turn is over and nobody can tell any more who asked.

There is no action that accepts, turns down, ends, clears or deletes one, or changes its direction or its routines, and none may be added
(AGENTS.md security invariant 6). `pause` is for the main agent where the person talks to it, and only stops what they started.

### The external entrance: the same commands, a third door

`daemon/external-mcp.ts` serves MCP over HTTP to callers outside the gateway (docs/external-mcp.md,
AGENTS.md security invariant 11). Its tools are `external-tools.ts`: `skills` is the native tool's
schema and actions (search and show), its description alone written for a caller that has no skill
list of its own, and `tasks` is the sub-agent commands as one tool with an `action`
(`agents` → `task-agents`, `list` → `tasks`, `new` → `task-new`, `read`/`status`/`stop` → their
commands), each built by the spec's own `build` through a tool view offering only that action's
options — an option's `parse` included, so `new`'s `option` string is split and refused exactly as
`task-new --option` is. `open` is the one action with no reverse command: an agent in a conversation already has a
topic to nest sub-tasks under, and a caller from outside has to be given one. `task-send` is not an
action, and the daemon refuses it from a caller anyway (`Delegation.handleExternal`): a caller reads
untrusted pages, and an injected instruction must not reach a running sub-agent without a tap. For
the same reason `new` offers no `--review-by` (the loop sends one sub-agent's words into another's
session) and `task-verdict` is no action; `handleExternal` refuses both too.

The calls do not cross the socket: the entrance is in the daemon, so it calls the handlers directly
(`daemon/external-calls.ts`). The trust boundary there is the caller's bearer token and the topics
it opened, not a conversation's turn token.

Trusted callers (`trusted: true`) may additionally be granted `schedule`, `send_file`, `messages`,
`gateway`, and `iterate`. `iterate` is built directly from `REVERSE_COMMANDS`'s `iterate` spec
without hardcoding an action enum, taking `topic` (required, must be a `hosted` topic matching
`agents:`), `action`, `args` (string array for multi-argument and multiline actions), `clear` (on
`set`, to clear optional settings while empty strings on other parameters are ignored), and all
non-`cliOnly` command options. The six hand-in actions (`next`, `none`, `ask`, `done`, `unneeded`,
`verdict`) are excluded from its description and refused in both `external-tools.ts` and
`daemon/external-calls.ts` because agents behind one caller share a single token.

### How it got here

Until 1.40 a `<system-reminder>` went in front of the first turn of every session. It started as
all nine commands with full usage — about 350 tokens of chat-bot operating manual ahead of what
the user asked — was cut to `send-file`, `ask` where needed, and one line pointing at
`fleetherd help` (2026-09-11 and 2026-09-30), and was removed on 2026-10-09. The pointer had
worked — asked in plain Chinese to "run this command in two minutes", claude ran `help`, `help
schedule` and a correct `schedule add` — but three lines opening with "your replies reach the user
automatically" still told the model what kind of job this was before it read the job. Any text
the gateway puts there does that; the harness's own tool list and skill list do not.

`CHANNEL_OPTION` (`-c, --channel <id>`) is appended to every command. Empty means "the
current conversation", which is the default an agent should almost always use — the
`--channel` override exists for pushing proactively somewhere else.

Its value is `<channel>` or `<channel>/<thread>`, so an agent can target one topic or
thread rather than only a channel root. `server.ts` parses it through `parseTarget`, which
**validates**: a malformed value fails at the boundary with the input named,
instead of reaching a platform API as a garbled id (Telegram answers those with an opaque
400 far from the cause).

Either form can be **qualified** with a platform instance — `<instance>:<channel>[/<thread>]`,
e.g. `tg:5865716608/8068` — to post on a platform other than the caller's. An address alone
cannot say which platform it is on, so before this every override went to the calling
conversation's own instance, and an agent answering on the web UI had no way to post to
Telegram. The prefix is recognised only when it is a **configured** instance id (the server
is constructed with the set), because channel ids may themselves contain `:`; an unqualified
value means exactly what it always did. `fleetherd channels` prints ids in the
qualified form: every place a turn has run, from `conversations.json` (most platforms cannot
enumerate a bot's chats — the Telegram Bot API has no such call), channel roots first, then
the most recent topics. See `core/channel-list.ts`.

## The trust boundary

**The peer is an arbitrary short-lived process and its JSON is untrusted.** The agent
subprocess is what connects, but nothing about the socket guarantees that.

So `server.ts` validates structure at runtime with `parseIpcRequest` before dispatch, and
never casts `as IpcRequest`. A malformed or missing field would otherwise carry
`undefined` all the way down to the platform call layer. The schema uses `.strict()` to
reject extra fields, narrowing the trusted input surface, and each arm maps one-to-one to
an `IpcAction` variant — kept aligned at compile time via `z.infer`.

Optional `channelId` is `z.string().min(1)` rather than plain optional: an empty string is
illegal, not a synonym for unset. It stays a *string* on the wire and is parsed into a
`ConversationAddress` at dispatch — the protocol keeps one textual form, the daemon works
in the domain type.

Other hardening in `server.ts`:

- The socket is created under `umask(0o077)` **before** `listen()`, then chmod'd `0600`.
  The umask is what actually closes the hole — the file is created at `listen()` time
  under the ambient umask, leaving a world-accessible window that a later chmod alone
  cannot prevent. The chmod stays as a fallback for umask residue.
- `MAX_LINE_BYTES` (1 MiB) caps a single request line.
- `IDLE_TIMEOUT_MS` (30 s) drops connections that hang without sending, avoiding fd
  leaks.
- Per-connection `error` handlers, so one bad connection cannot take down the server.
- Secrets are masked in every error answered (`redact`, handed in by the daemon): a platform client's
  error names the URL it called, bot token included, and the agent keeps what it reads.

Token comparison happens in `SessionTokenRegistry` (`timingSafeEqual`, see
[`src/daemon/README.md`](../daemon/README.md)), not here — this module delegates both
token validation and channel resolution to the handler.

## Client timeouts

`client.ts` reads the token from `FLEETHERD_TURN_TOKEN`, injected by the daemon when
it spawned the agent. A missing token returns a clear structured error rather than
hanging: reverse commands are only meaningful inside a daemon-driven turn.

Timeout precedence is deliberate:

- `FLEETHERD_IPC_TIMEOUT_MS` accepts only finite positive numbers. A bad value
  (`NaN`, negative, non-numeric) is **warned about and ignored**, not silently swallowed
  into `undefined` — otherwise a valid `0` and a garbage `NaN` are indistinguishable and
  an operator's misconfiguration gets no feedback.
- Blocking commands pass an explicit larger `timeoutMs`; the effective value is
  `max(env, explicit)`, so a small operator-set env cannot truncate a long wait and make
  the client give up before the daemon does. `ask` relies on this, and what may wait for a tap (`sessions send`,
  `iterate set`, `new`, `start`, `resume`).
- Otherwise: env, or a 10 s default. The actions that outlast it — `schedule add`/`edit`,
  `task-new`, `reload`, `pod-add`, `fetch-file`, `iterate-hand-in` (a verdict's evidence is copied off
  the machine first), `iterate-page` and `iterate-page-write` (a file on the project's machine), and a
  `skills` WRITE (which ends in a commit in the skills
  repository) — get 60 s instead; a `skills` read is a local file read and stays on the default.
  The write's failure mode is the bad one: the daemon finishes and the change lands after the
  client has given up, so a retry leaves a second commit.

## Capability gating in the handler

`daemon.ts` `handleReverse` decides per action how to handle a platform that lacks the
capability. The three outcomes are chosen per action, not uniformly:

- **Degrade** — `reply` on a platform without native replies becomes a plain send. The
  message still reaches the channel with the closest available semantics.
- **Throw a written message** — `edit-message` and `create-thread`. Editing cannot be
  degraded to a fresh send (different message, wrong semantics), so the user gets
  `unsupported operation: …` instead of a low-level adapter stack.
- **Throw rather than return empty** — `ask` on a platform without buttons. Returning
  `{ chosen: null }` would look like "the user declined" and mask the real problem.

If you add an action, pick one of these three and say why in a comment.

## Output format

Reverse commands print **TOON** (`@toon-format/toon`) to **stdout**, never stderr —
stdout is the agent's only data channel. A tool call gets the same text as its result: `commands/reverse.ts`
renders an answer once (`renderResult`) and both front doors print it. `cli.ts` reroutes commander's usage and
validation errors to stdout for the same reason, and the top-level catch emits
`{ error }` structured rather than throwing a stack.

Some answers are deliberately not TOON, because the text itself is the answer: `skills show`
prints the file, `task-read --reply` / `--turn <n> --full` print a header line and then the
reply or the turn verbatim, `iterate show` prints a header and then the direction, the status page,
what was used and the records, and `iterate page` / `records` print what the daemon wrote — prose in a TOON cell becomes
one quoted line of `\n` escapes.

`fetch-messages` truncates each row's content at 500 chars with a `…` marker, keeping a
history dump token-bounded.

## Tests

`protocol.test.ts` — the validation schema, with an enforced coverage threshold
(`vitest.config.ts`) because it is the trust boundary. `tools.test.ts` — that a tool's schema says what its
command accepts and that a call builds the action the shell command would. `server.ts` and `client.ts` are
exercised indirectly through the daemon tests; the socket paths themselves have no
integration harness.
