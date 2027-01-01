---
name: fleetherd
description: >-
  Send the user a file; run a long command in the background and be woken when it ends; schedule a
  prompt or a command; before grepping harness logs or asking the user to repeat, search earlier
  conversations (every agent, every platform); post to another chat or topic; ask with buttons;
  read and write the skills every agent shares — all through the `fh` (`fleetherd`) command. Also for
  diagnosing or reconfiguring fleetherd itself and the machines its agents run on.
---

# fleetherd

The `fh` command (short for `fleetherd`) on your PATH acts on the conversation you are answering
in. It is already authenticated for it, and every command targets it unless `--channel` names
another.

If you have `send_file`, `schedule` and `skills` tools, they are the `send-file`, `schedule` and
`skills search` / `skills show` commands below — use the tools.

## Commands, by topic

Common commands for `tasks`, `sessions`, and `skills` are summarized right below — use them
directly without running `fh help` first. For other topics or full rules, run
`fh help <topic>` (generated from the commands, always current; it opens with a quick
reference), or `fh help <topic> <command>` for one command's options and notes
(`help schedule add`, `help tasks task-read`). `fh help` lists the topics.

| topic | for |
|---|---|
| `files` | sending a file or image to the user; fetching a web UI file link (`…/f/<id>`), which curl cannot |
| `schedule` | a long command run now in the background, waking you here when it ends (`schedule background`); a prompt or a bash command that runs later or repeatedly, and survives restarts |
| `channels` | posting to another chat or topic, on any platform |
| `history` | reading earlier messages the user refers to ("the file I sent above") |
| `sessions` | searching earlier conversations and delivering one-way messages to another session's agent |
| `messages` | an extra message, a quote-reply, editing, reacting, deleting |
| `threads` | opening a thread from a message |
| `ask` | a question with buttons that blocks until answered — only without a question tool of your own |
| `voice` | what a voice message actually said, when one reads like a mishearing |
| `config` | applying an edited config.yaml without a restart |
| `pods` | the machines agents run on: adding or removing one, the agents it declares, ssh between them |
| `skills` | the skills the gateway keeps for every agent: reading one, writing or changing one, archiving |
| `tasks` | handing parts of a job to other agents (sub-agents) that run in parallel — the person confirms starts according to `delegation.confirm` (every time, once per agent per conversation, or never); web UI only |
| `iterate` | an iteration made with `iterate new`, the loop in which agents do one job after another in a project, or with `new <dir> --in-place` in any directory: reading how one stands (`iterate list`, `iterate show`, `iterate page`, `iterate jobs`, `iterate records`), handing in or writing its page for the agents that are part of one, updating the list from elsewhere (`iterate add|move|decline|pause --id <id>`, or `sessions send <topic from iterate list> <text>` when discussion is needed; an iteration a plugin runs is not one of these: see `plugins`), and managing settings/lifecycle (`iterate new`, `set`, `start`, `resume`: `fh help iterate set`). Under `delegation.confirm: false`, eligible agents can also run panel operations (`accept/refuse/back/skip/go/after/when/routine/verify`) and `set --daily-tokens`; changing direction, answering asks, clearing, ending, and deleting stay on the web UI |
| `plugins` | what a gateway plugin runs, such as an iteration of the iteration plugin: `plugin-actions` lists what you may call, its standalone CLI command (if declared — run `<command> --help` and call it directly, with `--json -` for large stdin payloads), and `plugin-call <plugin> <action> [json]`. Asked to add to, decide on or change something a plugin runs, make the call yourself, never through an agent that works for it |

### Common commands

- **`tasks`**: `task-new [--agent <id>] [--cwd <dir>] [--worktree [name]] [--title <t>] [--model <m>] [--option k=v] <text|->` · `task-send <topic> [--interrupt] [--forward <other>] <text|->` · `task-read <topic> [--reply | --limit <n> --tail <n> --full --role <r> --turn <w> --turns <n> --since <id> --grep <t>]` · `task-reconnect <topic>` · `tasks [-l <n>]` · `task-agents [id]`
- **`sessions`**: `sessions search "<words>" [-a <agent>] [-d <days>] [-l <n>] [--tools]` · `sessions list [-d <days>] [-l <n>] [--before <id>]` · `sessions read <id|key|8hex> [--reply | --tail <n> --limit <n> --role <r> --turn <w> --turns <n> --since <id> --grep <t> | --around <msg> --window <n>]` · `sessions send <id|key|8hex> <text|->`
- **`skills`**: `skills search <words>` · `skills show <name> [file] [--again | --raw]` · `skills patch <name> --version <v> (--content <text|-> | --replace <old> <new> | --replace -)`

Commands accepting long text (`task-new`, `task-send`, `sessions send`, `schedule add/edit --prompt`, `skills create --body` / `patch --content` / `write-file --content`, `send-message`, `reply`, `edit-message`, `iterate next/ask/none/verdict/page`, `iterate set/new --work-rules`, `--after` and the other long ones) accept `-` to read from stdin (e.g. `fh task-new --title "x" - <<'EOF'`).

## Output and errors

Most commands print TOON on stdout, failures included (with exit code 1). `skills show`,
`iterate show`, `iterate page`, `task-read --reply` and `--turn <n> --full` print a header and then plain
text, and so does an iteration's page that was not saved because somebody had changed it (exit code 1);
`iterate records` prints one line per job;
`ask` prints the chosen label.

- `unsupported operation: …` — this platform cannot do that (editing, threads and buttons vary).
  Don't retry; fall back to the nearest thing that works, such as a new message instead of an edit.
- `FLEETHERD_TURN_TOKEN is not set` — this shell is not inside a fleetherd session, so
  these commands are unavailable here.
- `cannot reach the daemon` — fleetherd is not running; tell the user.

## Skills for every agent

A managed skill is one the gateway keeps and gives to every agent on every host. When the user
says "remember this as a skill", write it with `fh skills create`; read it with `show`
before changing it — `patch` needs the version `show` printed, so a stale edit is refused rather
than silently undoing a newer one. Keep it about a kind of task, not about this conversation.
`fh help skills` has the rules (names, size, the three file directories) and the history
commands.

## Diagnosing and configuring fleetherd

When the user reports fleetherd itself misbehaving ("Slack stopped responding", "add my
Telegram bot", "why can't you edit messages here?"):

```bash
fh doctor
```

`doctor` is a read-only self-check — config validity, platform credentials, daemon socket, and
whether each agent harness is installed and signed in. Run it first and report what it finds.

- **Config file**: `$FLEETHERD_CONFIG_FILE` if set (you inherit the daemon's environment, so
  this is the file it loaded), else `~/.config/fleetherd/config.yaml`. **Before writing any
  config, read [references/config.md](references/config.md)**: it is the complete field reference,
  and the loader rejects keys that are not in it. Validate with `fh doctor` afterwards.
- **Apply an edit with `fh reload` — never restart the daemon yourself.** Reload applies
  everything except `platforms` at once and prints what changed (`fh help config`). A
  platform change still needs a restart: you are running as a child of that daemon, so stopping it
  ends your own session mid-answer — tell the user to restart it.
- **`fh setup`** (`fleetherd setup`) is an interactive wizard for a person at a terminal. Don't run it — it
  waits for keyboard input you cannot give. Edit the config file instead.
