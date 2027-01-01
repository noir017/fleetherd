import type { IterateTyped } from '../types.js';
import type { IpcAction, SkillReplacement } from './protocol.js';
import {
  DEFAULT_ASK_TIMEOUT_MS,
  DEFAULT_CHANNEL_LIMIT,
  MAX_ARCHIVED_ROWS,
  MAX_RUN_WAIT_MS,
  PLUGIN_CALL_EXIT_CODES,
  PLUGIN_CALL_MAX_PARAMS_BYTES,
  publishedFileToken,
  SKILL_REPLACE_MAX,
} from './protocol.js';

/** Error thrown during CLI argument parsing when the command specifies a non-1 exit code. */
export class CliExitError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string) {
    super(message);
    this.name = 'CliExitError';
    this.exitCode = exitCode;
  }
}

/**
 * Reverse-command catalog: single source of truth.
 *
 * One spec drives every place a command surfaces, avoiding scattered lists and silent drift:
 *  - `cli.ts`: registers commander subcommands from it.
 *  - `fleetherd help <topic>`: renders each spec onto the page its `topic` names.
 *  - `tools.ts`: the few commands an agent gets as native tools take their parameters and their
 *    validation (`build`) from here.
 *  - Execution dispatch stays in `daemon.ts` handleReverse (with exhaustive type guard).
 *
 * Adding a reverse action = one arm in the IpcAction union + one entry here; cli
 * registration and the help page follow automatically, and missing handleReverse fails to compile.
 */

export interface ReverseOption {
  /** Commander option flags, e.g. '-n, --name <name>'. */
  flags: string;
  description?: string;
  /** Value parser (e.g. parse --limit to number). */
  parse?: (value: string) => unknown;
  /** Left out of the native tool made from the command (tools.ts): every request pays for a parameter there. */
  cliOnly?: true;
}

/** A positional or option slot whose CLI value `-` reads long text from stdin. */
export type StdinTarget =
  | { kind: 'positional'; index: number; label: string; actions?: readonly string[]; maxBytes?: number; oversizeExitCode?: number }
  | { kind: 'option'; key: string; flag: string; actions?: readonly string[]; maxBytes?: number; oversizeExitCode?: number };

export interface ReverseCommandSpec {
  /** Commander command signature, e.g. 'send-file <path>'. */
  usage: string;
  description: string;
  /** Options specific to this command (the shared --channel is added via CHANNEL_OPTION). */
  options: ReverseOption[];
  /** Build one IpcAction from positionals + options. */
  build(positionals: string[], opts: Record<string, unknown>): IpcAction;
  /**
   * Which `fleetherd help <topic>` page documents this command. Required, so a new command
   * cannot be added without deciding where an agent will find it — the help pages, reached from the
   * bundled skill, are how every command that is not a native tool gets discovered (see HELP_TOPICS).
   */
  topic: HelpTopicName;
  /**
   * `false` for a command that does not accept `--channel` — a gateway-wide one, or one acting on
   * what this conversation owns. The flag stays registered (so passing it gets a sentence rather
   * than commander's "unknown option"), but the help pages leave it out: a page that advertises a
   * flag the command refuses teaches an agent to distrust the page.
   *
   * `'read'` for a command that reads from the conversation `--channel` names instead of posting
   * there: the flag is described as what it reads (READ_CHANNEL_OPTION), not "where to post".
   */
  channel?: false | 'read';
  /** Positional/option slots that accept `-` on the CLI to read text from stdin (MCP tools ignore this). */
  stdin?: readonly StdinTarget[];
}

/**
 * The pages of `fleetherd help`: the reference an agent loads when it needs one.
 *
 * ── Nothing about the gateway is put in the agent's prompt ────────────────────────────────────
 * The gateway aims to be invisible to the agent: no text of its own in the conversation, ever. What
 * an agent can do here reaches it through its harness's own mechanisms instead — the two commands it
 * could not do without are native tools (`tools.ts`), and the rest are behind a skill whose one-line
 * description is all that sits in context (`skill/SKILL.md`, linked into each harness's skill
 * directory by `daemon/skill-link.ts`). The skill's body sends the agent here, so these pages stay
 * the one place a command's usage and rules are written down — rendered from the specs, so they
 * cannot drift from what the CLI accepts.
 *
 * This replaced a `<system-reminder>` prepended to the first turn of every session (2026-10-09). It
 * had already been cut from thirteen lines to three, but three lines opening with "your replies
 * reach the user automatically" still told the model what kind of job this was before it read the
 * job — and no wording of an injected block avoids that, because the injection is the framing.
 */
export type HelpTopicName =
  | 'files'
  | 'schedule'
  | 'channels'
  | 'history'
  | 'sessions'
  | 'messages'
  | 'threads'
  | 'ask'
  | 'voice'
  | 'config'
  | 'pods'
  | 'skills'
  | 'tasks'
  | 'iterate'
  | 'plugins';

export interface HelpTopic {
  name: HelpTopicName;
  /** One line on the index page. */
  summary: string;
  /**
   * The top of the page: the commands used most, as typed, each with what it does — read before
   * the full reference, which an agent used to cut off with `head -60`. With its heading at most
   * HELP_QUICK_MAX lines; every example goes through the CLI's own parser in a test
   * (commands/reverse-cli.test.ts), so it cannot drift from what the command accepts.
   */
  quick?: ReadonlyArray<readonly [example: string, what: string]>;
  /** What to know beyond each command's usage line: the rules, the traps, the defaults. */
  notes: string[];
}

/** The most lines a page's quick reference takes, its heading included. */
export const HELP_QUICK_MAX = 10;

export const HELP_TOPICS: HelpTopic[] = [
  {
    name: 'files',
    summary: 'Send a file or image into the chat, or fetch one the web UI shows',
    notes: [
      'Relative paths and ~ resolve against your working directory. --name overrides the displayed filename.',
      'A web UI file link (…/f/<id>) is behind the page\'s login: curl gets a login page, not the file. `fetch-file <link>` has the gateway hand it to you instead — only a file shown in this conversation, the one it sits under, or a sub-task it opened (sent by an agent there, or by the person), up to the attachment size limit — and prints the local path. A link keeps working across gateway restarts for 30 days, among the page\'s newest 200 files.',
      'A report or plan you wrote for the user is a file to send, not a path to paste: a path on this machine, or a file:// link, points at the reader\'s own machine and reaches nobody. Send it here.',
      'Where you have a send_file tool, it is this same command.',
    ],
  },
  {
    name: 'schedule',
    summary: 'Scheduled and recurring tasks that survive restarts — an agent prompt or a bash command, output to any chat',
    quick: [
      ['fleetherd schedule background --bash "make release" --timeout 2h', 'a command longer than this turn, run now outside it; you are woken here with its result'],
      ['fleetherd schedule add --at +30m --prompt "Check the deploy and report"', 'once, as a turn in this conversation'],
      ['fleetherd schedule add --cron "0 8 * * *" --session new --prompt - <<\'EOF\'', 'every day at 08:00, a fresh session each run; the prompt on stdin'],
      ['fleetherd schedule add --cron "*/10 * * * *" --bash "./check.sh" --notify nonzero', 'a command every 10 minutes, the person told only when it fails'],
      ['fleetherd schedule list', 'every task, its next run and last result; show <id> for one and its recent runs'],
      ['fleetherd schedule run <id> --wait', 'run it once now and wait for the result'],
      ['fleetherd schedule edit <id> --at 09:00', 'change a task in place, with any option add takes'],
      ['fleetherd schedule rm <id>', 'delete it; pause <id> and resume <id> stop and restart it'],
      ['fleetherd schedule fail "<why>"', 'inside a scheduled run that cannot do its job (a tool missing, no data): record it failed'],
    ],
    notes: [
      'Use this rather than a scheduling tool built into your own harness: those live inside your process, which the gateway stops after an idle hour and on every restart. Tasks here are kept on disk by the gateway and run from it. A wait longer than this turn, or a check whose result should arrive later as a message, is a task here — a background process your shell starts dies with the session.',
      'When the time, the time zone, or where the output should go is not clear from what the user said, ask before adding. The gateway posts a card with the task\'s details when it is registered, changed or deleted — in this conversation and in the one the task posts to, with the prompt in full — and the user can list, pause and delete tasks with /setting schedule.',
      '`background --bash <command>` runs a command now, outside your session, and wakes you in this conversation with its exit code and the end of its output when it ends — for anything longer than this turn can wait (a build, a backup, a batch job), instead of a background process of your own that you poll or that dies with the session. It is a one-time waking --bash task (`--at +1s --wake`) with --timeout 1h unless given, so `show`, `log` and the web UI list it like one; it also takes --name, --tag, --priority, --cwd, --host, --wake-prompt and --channel. While it runs, the web UI shows it in the conversation\'s background tasks, and `show <id>` says how long it has been going. End your turn after starting it; do not poll.',
      '--prompt with --session fixed (the default): each run is a turn in THIS conversation (or the one --channel names), with the agent answering it — context accumulates and the user can follow up in place. A fixed-session task lives 24h from registration, then expires; anything longer needs --session new.',
      '--keep-context "<why>" (on --prompt with --session fixed): a run that comes long after the last turn finds the model\'s cache of the conversation expired, and the whole conversation is read again at full price. So a fixed-session prompt whose first run is further away than a limit the person sets (50m by default), or two of whose runs in its 24h are further apart than that, is refused without a reason: use --session new instead (or daily, when it recurs), with the background it needs written into the prompt, since a new session cannot see this conversation. When it really has to run in this conversation, say why in at most 200 characters: it is registered and runs as any other, and the reason is shown on its card and in `show`. On edit this is asked only when the time, the session, the conversation or the kind of task changes, and a reason given before stands while the task stays in its conversation. A schedule tool has no such parameter: give it here, on the command line.',
      '--prompt with --session new: every run is a fresh session, in a new topic where the platform can open one without a message (web UI, Telegram forum groups), otherwise posted straight into the chat. --agent picks who answers; --cwd where it starts.',
      '--prompt with --session daily: the first run of each day opens a new topic, and later runs that day join it — one conversation per day, named with the date. The day is counted in --tz, by each run\'s planned time, so a catch-up after midnight joins the day it was meant for. Needs --cron and a platform that can open a topic with no message to reply to (web UI, Telegram forum groups); --agent and --cwd work as with new.',
      '--model names the model a --session new or daily task\'s conversations use. A fixed-session task runs in this conversation and keeps the model /model set here, so --model there is refused. The id must be in the agent\'s own /model list — `fleetherd task-agents <agent>` prints it, so read it there rather than guessing: a name it does not offer is refused when the task is added, with the list, and a run that cannot apply the model fails with the reason instead of quietly using another.',
      '--bash: the gateway runs the command with `bash -lc` in --cwd (default: your working directory) and posts the exit code, duration and the end of the output; long output is attached as a file. --timeout takes a duration with a unit (ms, s, m, h, e.g. 90s, 10m, 1h; default 10m, at most 6h). Without --wake, --session or --channel, each run\'s output opens a new topic (--session new) where the platform can open one (web UI, Telegram forum groups), not this conversation; to post every run into one conversation, name it with --channel. --session daily opens one topic a day and reuses it. --notify says which runs the person is told of: always (default), never (silent), nonempty, zero, nonzero, or exit codes (e.g. 1,2). On the web UI every run has a topic all the same, one per run or one a day, and one --notify does not pick is kept there quietly: not unread, not pushed, not marked failed. A task that posts into a topic named with --channel posts there by --notify, and leaves a quiet copy a day beside. In other chat apps a run it does not pick posts nothing. --notify-channel fans output out to extra channels (comma-separated ids from `fleetherd channels`).',
      '--wake (on --bash): wake an agent with the run\'s output tail under a one-line `↳ Scheduled task "<name>" · exit <code> · <duration>` label (plus optional --wake-prompt). --wake-on picks which runs wake it: any (default with --wake), zero, nonzero, nonempty, or comma-separated exit codes such as 1,2 (non-waking runs stay quiet in chat unless --notify says otherwise; pass --wake-on off on edit to disable waking). With --session fixed (default), lifetime is 24h and --wake-max defaults to 3 (max 100). With --session new or --session daily, there is no 24h limit, --wake-max is optional (unlimited when omitted), and --agent / --model pick who handles the wake.',
      '--at takes +30m / +2h / 08:00 (the next time the clock reads that) / "2026-10-01 08:00" / an ISO time with a zone. --cron takes 5 fields (minute hour day month weekday); several 5-field expressions separated by `;` are one schedule that runs at whichever comes next (`0 9 * * *; 0 15 * * *` is twice a day). Both are read in --tz, default the gateway\'s own zone.',
      'For a long prompt, pass `--prompt -` and pipe it or use a heredoc (`fleetherd schedule add ... --prompt - <<\'EOF\'` or `< prompt.md`). Works on both local and remote hosts.',
      '--channel is where output goes (ids from `fleetherd channels`); default this conversation — for a --bash task without --wake, a new topic per run instead. On edit it moves the task there.',
      'A run missed while the gateway was down is made once if it is less than an hour late, otherwise recorded as missed. A run that comes due while the previous one is still going is skipped. A run that is missed, skipped or fails says so in the conversation it posts to, once per reason — silence now means it ran. Where that takes no messages (`web:main` with no topic, or a topic since deleted), each run opens a topic for its result, and the rest is said in an alert topic the task keeps.',
      '`add` and `show` print the task id; `list` shows every task with its next run and last result; `show` also prints the last 20 runs with their time, result, duration and the topic each output went to; pause / resume / run / rm take the id.',
      'A task that has ended (done or expired) is archived a day later: `list` leaves it out and says how many there are, `list --archived [n]` shows the newest n, and show, log and rm still take its id. It cannot be run or changed any more; add a new one instead. The archive keeps a task for 180 days, less when it passes 200 MB.',
      '`log <id> [--run <n>]` prints the full log of a bash run (n=1 is the latest run, the default; large logs show the end with a truncation note; runs without a log explain why); for a prompt run, the end of its reply and the conversation it ran in.',
      '`run <id>` runs it once, now, without touching its schedule; `--wait` waits for it to end and prints the result (status, exit code, duration; for a prompt task, the conversation it ran in and the last lines of its reply) instead of making you poll. `--wait 30m` waits that long; it gives up after 10m by default and says the run is still going. A wait is at most 1h, and at least 1s.',
      '`fail "<why>"`, from inside a scheduled run\'s own turn, records that run as failed with your reason. Call it when you cannot do what the task asks — a tool is missing, the data is not available, a service is down — as well as saying so in your reply: a run that ends with a reply is otherwise recorded as ok. The reason shows in `show`, in `list`\'s last result and in the line the chat gets. Anywhere else it is refused.',
      '--priority <n> orders a task\'s sessions in the web UI: any integer, default 0, higher first; the page folds the tasks below a threshold set on its settings page (default: below 0). Use it to push routine output (a log every few minutes) down and what someone must read up. edit --priority 0 puts it back.',
      '--tag labels a task for the web UI\'s task list: one comma-separated list, at most 5 tags of up to 24 characters each. A tag is letters (Chinese included), digits and - _ . / — no spaces or commas; it is trimmed and lowercased. edit replaces the whole set; --tag "" clears it.',
      '`edit <id> [options]` changes a task in place, with any option add takes: --prompt on a --bash task makes it a prompt task (and --bash the reverse), --session changes the mode, --channel moves where it posts. What is not given stays, where the task\'s new shape still has a place for it: a task turned into a fixed session drops its own --cwd and --model (its topic\'s apply), and one turned into --bash drops its agent and model. The id, the tags, the run count, the history and the last result stay; the next run is recomputed from now under a new time rule. A task that becomes a fixed session, or moves to another conversation as one, gets 24h from the edit; one that stays in its conversation keeps its window. The gateway posts the updated card where it posts now, and where it posted before when --channel moved it. A daily task whose agent, directory or target changes opens a new topic for the rest of today; the day\'s earlier topic is left as it is.',
      'A task\'s --cwd is a path on one machine, and the task runs on its agent\'s machine. A --cwd you give without --host is read as a path on the machine this command runs on; for an agent on another host, either run the command from a conversation there, or give --host <that host> — which also checks the directory exists there, and with no --cwd lets the task start in that machine\'s own directory. A fixed-session task has no directory of its own. A --bash task runs where the agent that registers it does, unless --host names another machine; edit --host moves it. `--host gateway` is the gateway\'s own machine, and under default confirmation (`delegation.confirm` not `false`) a --bash task may be put there only by a person (the web UI\'s Scheduled page) or by an agent that runs on that machine; when `delegation.confirm` is `false`, an own agent on a host may register and edit one too (non-hosted external callers are still refused, and gateway secrets are never passed to the command).',
      'A task\'s results can go on the list of an iteration as well: `iterate` in list and show says which. When `delegation.confirm` is `false`, an authorized agent may pass `--iterate <id>` on add or edit (`--iterate none` to disconnect) and edit what a connected task runs; under `true` or `first`, only the person can connect a task or change what it runs on the web UI, while its time, name, tags and the rest can still be changed from here.',
      'Where you have a schedule tool, it is this same command.',
    ],
  },
  {
    name: 'channels',
    summary: 'Post to another chat or topic, on any platform',
    notes: [
      'Most commands take --channel <id>; the gateway-wide ones and the ones acting on what this conversation owns do not — `task-*`, `pods`, `skills`, `sessions`, `channels`, `voice`, `reload`. A bare <channel>[/<thread>] stays on the platform you are answering on; <instance>:<channel>[/<thread>] (what `channels` prints) names any platform.',
      'The list only holds places the gateway has answered in — most platforms cannot enumerate a bot\'s chats. kind=channel rows are chat roots (where a new topic would be opened); current=true is this conversation.',
    ],
  },
  {
    name: 'history',
    summary: 'Read earlier messages in the chat',
    notes: [
      'Use it when the user refers to something outside your context ("the file I sent above"). Content is cut at 500 characters per message; `--fields attachments` adds the attachment URLs. A web UI one (f/<id>) is fetched with `fleetherd fetch-file <url>`, not curl.',
      'Page further back with --before <the oldest messageId you have>. count: 0 means the channel really is empty.',
    ],
  },
  {
    name: 'sessions',
    summary: 'Search every earlier conversation the gateway has carried — all agents, all platforms',
    quick: [
      ['fleetherd sessions search "deploy failed" -d 7', 'conversations that mention it, in the last 7 days'],
      ['fleetherd sessions read <session> --around <message>', 'the messages around a search hit'],
      ['fleetherd sessions read <session> --reply', 'its last finished reply, whole'],
      ['fleetherd sessions read <session> --since <message> --limit 20', 'the next 20 rows after a message'],
      ['fleetherd sessions list -d 3', 'the conversations of the last 3 days'],
      ['fleetherd sessions send <session> "The build is green"', 'a one-way message to another conversation\'s agent'],
    ],
    notes: [
      'When the person says "yesterday", "last time" or asks you to look something up, search here first: your harness\'s own transcripts cover one agent on one machine, and may be a stale copy.',
      'This is the gateway\'s own library, not the chat you are in: it holds every prompt, reply and tool call that went through fleetherd, including topics you cannot see from here. Terminal sessions started directly in a harness are not in it.',
      'search "<words>" returns the conversation id, the message id, the title, the agent and a matching excerpt. Quote a multi-word query — it is one argument. Two-character Chinese words work; a single character falls back to a substring match. Scheduled-task output sorts after ordinary conversations. Tool calls are left out; --tools searches them too, arguments included.',
      'read <session> prints the whole conversation (up to 500 messages), each run of tool calls folded into one line; --around <message> --window <n> shows n messages on each side of a hit, calls included. Adding --role, --turn (last | done | n), --turns (at most 100), --since (in write order; its note names the id to continue from; not with --turn/--turns/--tail; with --limit <n>, the first n after it — a page), --grep, --tail or --limit selects rows instead, and each row then prints its turn number, that turn\'s outcome (done | stopped | failed | restart | running) and the agent. --tail <n> (like --limit <n>) keeps the newest n matching messages, oldest first (with --role tool, the newest n tool calls). --role tool lists the calls with their arguments. --full is accepted for task-read\'s sake and changes nothing. list [--days <n>] [--limit <n>] is the recent conversations; a full page says how to continue with --before <id>.',
      'read takes a session id (#12 or 12), the topic id other commands print (web:main/c962cd3f), or an unambiguous 8-char short topic id (c962cd3f). `sessions list` prints both id and key.',
      'send <session> <text> delivers a one-way message to another conversation\'s agent (starts a turn when idle, queues behind a running turn, never interrupts). Accepts web:main/xxxxxxxx, an 8-char short topic id, or #sessionId. Pass `-` for <text> to read from stdin. Subject to confirmation gating (`delegation.confirm`), private-agent isolation, and anti-loop limits. Of an iteration made with `iterate new` only the main agent takes one, in its main topic: that is how a job gets on its list, or first on it, when the person asks you for that (`iterate list` has the topic). An iteration a plugin runs is not reached this way: call the plugin yourself (`fleetherd help plugins`).',
    ],
  },
  {
    name: 'messages',
    summary: 'Extra messages, quote-replies, edits, reactions and deletes',
    notes: [
      'A normal reply already appears in the conversation, so re-sending it with send-message shows it twice. These are for something in addition to it: a completion notice from a background job, a status message you keep editing.',
      'send-message, reply and send-file print the messageId; keep it if you will edit, react to or delete that message.',
      'send-message, reply and edit-message accept `-` for <text> to read from stdin (e.g. `<<\'EOF\'`).',
    ],
  },
  {
    name: 'threads',
    summary: 'Open a thread from a message',
    notes: ['Prints the thread id; pass it as --channel to post inside the thread.'],
  },
  {
    name: 'ask',
    summary: 'A blocking button question — only if you have no question tool of your own',
    notes: [
      'If your harness has a question tool (Claude Code\'s AskUserQuestion), use that: the gateway renders it as the same buttons.',
      'stdout is the chosen label, or the user\'s typed answer. Empty stdout plus a stderr note means nobody answered in time — the question WAS delivered; follow up in plain text.',
    ],
  },
  {
    name: 'config',
    summary: 'Apply an edited config.yaml without restarting the gateway',
    notes: [
      'The config is `config.yaml` in the gateway\'s config directory (`~/.config/fleetherd/` unless FLEETHERD_CONFIG_FILE or FLEETHERD_CONFIG_DIR says otherwise), with secrets in `.env` beside it. Edit the file, then run reload — the user can do the same with /reload.',
      'Nothing is applied when the file does not load: the error says what is wrong and the gateway keeps running on the old config. Fix it and reload again.',
      'Agents, routing, access, session, display, title and voice apply at once. A changed agent restarts its process on the conversation\'s next message and resumes its session — including the agent you are, if you change your own definition. A turn already running finishes on the old definition. A new `model` only applies to new sessions (/new).',
      'platforms (credentials, instances) only change on a daemon restart, which ends every conversation\'s agent process, yours included; reload says when one is needed. Restarting is the user\'s call, not yours.',
    ],
  },
  {
    name: 'pods',
    summary: 'The machines agents run on: add one, remove one, declare its agents, ssh between them',
    notes: [
      'A pod is a machine the gateway reaches over ssh to run agents (the `hosts:` of its config). `pods` lists them with their agents; the `gatewayKey` line a new machine needs in its ~/.ssh/authorized_keys comes after the table.',
      'Adding one: on the machine, append `gatewayKey` to ~/.ssh/authorized_keys and read its host key there (`cat /etc/ssh/ssh_host_ed25519_key.pub`, or wherever its sshd keeps it) — read it on the machine, not with ssh-keyscan, since this is what every connection will be checked against. Then `pod-add <name> <user@address[:port]> --host-key "<that line>"`. It answers with the agents found there.',
      'Its agents: ~/.fleetherd/pod.yaml on the machine lists them (`agents:`, the fields of a config.yaml agent without `host`); the gateway names them `<id>@<name>`. Without the file it offers each harness command it finds on the login PATH (claude-agent-acp, codex-acp, opencode, agy, codebuddy). After editing the file, `reload`. Values are used as written: ${VAR} is refused.',
      'Pod-to-pod ssh: `peer:` in a machine\'s pod.yaml puts it in the mesh — after a `reload`, every pod with `peer:` can `ssh <name>.pod` (and scp, rsync, git) to every other. `peer: { ssh: user@address:port }` when the others reach it differently from the gateway. Needs the machine\'s sshd to read ~/.fleetherd/ssh/authorized_keys and its ssh to include ~/.fleetherd/ssh/config (uniagent images do).',
      '`pod-remove <name>` takes a machine out (its agents go with it). Refused while config.yaml itself still names it.',
    ],
  },
  {
    name: 'skills',
    summary: "The skills the gateway keeps for every agent: read, write, archive, restore, roll back",
    quick: [
      ['fleetherd skills search "deploy check"', 'up to 5 library skills that fit'],
      ['fleetherd skills show <name>', 'SKILL.md whole, with its version and other files'],
      ['fleetherd skills show <name> --raw > SKILL.md', 'the file alone, to save or diff'],
      ["fleetherd skills patch <name> --version <v> --replace 'old text' 'new text'", 'change text that occurs exactly once'],
      ['fleetherd skills patch <name> --version <v> --content - < SKILL.md', 'replace the whole SKILL.md'],
      ['fleetherd skills create <name> --description "Use when …" --body - <<\'EOF\'', 'a new skill, its body on stdin'],
    ],
    notes: [
      'These are the gateway\'s own skills, not the harness\'s installed ones. Each one is delivered to every agent on every host, so what you write here reaches all of them: keep it about a kind of task, not about one conversation. It acts on the whole gateway, so --channel does not apply.',
      'Most skills are in the library, not in your skill list: `search <what you need>` finds them (up to 5), and `show <name>` reads one — SKILL.md whole, with the list of its other files. A skill already in your list says so; use it from there. `show` of a version this conversation already read answers "unchanged"; add --again if it is no longer in your context. `show --raw` prints the file alone on stdout (the header goes to stderr), always whole, for redirecting into a file or a pipe; it does not count as this conversation having read it. Resident skills — the ones in every agent\'s list — carry `fleetherd-resident: "true"` in frontmatter metadata (kept to a short description).',
      'Names are lowercase words joined by hyphens (a-z, 0-9). `fleetherd` and `super` are the bundled skills and cannot be reused. `SKILL.md` is at most 64 KB and must begin with frontmatter naming the skill and a one-line description of when to use it; files beyond it go only in references/, templates/ or scripts/.',
      'Read before you write: `show <name>` prints the content and a version. `patch <name> --version <that version> --content <full SKILL.md>` is refused if the skill has changed since — run show again, re-apply your edit, and patch with the new version. To change part of it, `patch <name> --version <v> --replace \'<old>\' \'<new>\'` (repeat the flag for more) replaces text that occurs exactly once; text found nowhere or more than once is refused, nothing is written, and the version check is the same. For several lines, or text beginning with `-`, pass `--replace -` with SEARCH/REPLACE blocks on stdin: `<<<<<<< SEARCH`, the old text, `=======`, the new text, `>>>>>>> REPLACE`.',
      '`create <name> --description "<when to use it>" [--category <group>] [--body <markdown>]` starts a skill; `category <name> [group]` (or `--category <group>`, omit to clear) sets a custom category; `write-file` and `remove-file` add or remove a reference, template or script. Pass `-` to `--body` (create) or `--content` (patch / write-file) to read from stdin (`<<\'EOF\'` or `< file`). Every change is a commit in the skills repository, a person\'s included; `history <name>` lists them and `revert <name> <id>` puts back the files as they were before that one.',
      '14 days without a use marks a skill an agent created expired; 30 days moves it to the archive and takes it off every agent at its next start. A skill a person wrote is never expired. `pin` keeps a skill out of that check; `restore` brings an archived one back. Nothing is deleted.',
      'A skill counts as used when an agent calls it as a Skill tool, when a message starts with /<name>, or when a tool call touches a file under ~/.fleetherd/skills/<name>/. Running `fleetherd skills` itself does not count.',
    ],
  },
  {
    name: 'tasks',
    summary: 'Hand parts of a job to other agents (sub-agents), in parallel, and follow them',
    quick: [
      ['fleetherd task-agents', 'who can take a sub-task: agents, their machines and directories'],
      ['fleetherd task-agents <agent>', 'one agent in full: its models, settings and how busy it is'],
      ['fleetherd task-new --agent <agent> --title "Fix the login test" - <<\'EOF\'', 'propose one sub-task, its whole brief on stdin'],
      ['fleetherd tasks', 'this conversation\'s sub-agents and what each is doing now'],
      ['fleetherd task-read <topic> --reply', 'a finished sub-agent\'s last reply, whole'],
      ['fleetherd task-read <topic> --tail 20', 'the last 20 lines of each recent message'],
      ['fleetherd task-send <topic> "Also update the docs"', 'a follow-up: into its running turn, or as its next one'],
      ['fleetherd task-stop <topic>', 'stop what it is doing; its topic and context stay'],
    ],
    notes: [
      'Web UI only: each sub-agent gets a topic of its own, nested under this one, where the person can also talk to it directly.',
      'task-new proposes ONE sub-task; call it once per sub-task. Everything proposed before the person answers goes on one card, however far apart the calls are. Nothing starts until the person confirms the card — unless confirmation is off, then task-new starts each one at once and a card lists what started, and its result says it is running. Confirmation off reaches the conversations the person talks to directly and the sub-agents they open; a sub-agent of a sub-agent still waits on the card. Once confirmed (or started), they all run in parallel. With confirmation on, if the person writes instead, they want changes: propose again, and the new card replaces the old one.',
      'Without --agent, task-new gives the sub-task to the agent answering this conversation. --model names the model it runs on, and must be in that agent\'s own /model list (`task-agents <agent>` prints it): a name it does not offer is refused at once, with the list. The card shows the model, and a sub-task that cannot switch to it when it starts fails with the reason instead of quietly using another. Without --model it runs on the agent\'s configured model.',
      '--option key=value[,key=value] sets the agent\'s own settings for the sub-task — the account it works under, say — and is refused at once unless the agent offers that setting with that value. `task-agents <agent>` lists its models, its settings and every value with the agent\'s note on it (an account\'s quota, say), so read that first instead of guessing. The card shows them, and a sub-task that cannot apply one when it starts fails with the reason instead of running on the agent\'s default. The model is --model\'s, never --option\'s.',
      'A sub-agent sees nothing of this conversation: <text> is all it gets. Make it whole — the goal, the constraints, how to tell it is done, and what you already know: the files involved, the cause you found, what you ruled out, the approach already settled. Leave only the steps nobody has worked out to the agent.',
      'For long prompts, pass `-` for <text> (or `--review -`) on `task-new` and `task-send` to read from stdin (`fleetherd task-new --title "x" - <<\'EOF\'` or `< task.md`) instead of shell-quoting or temp files.',
      'The first row of task-agents is the agent answering this conversation; the next ones with here=true are on the same machine. Those are the ones to prefer — they have the same checkouts and tools. Agents on other machines work in their own checkouts.',
      '`task-agents <agent>` is one agent in full: its models (default marks the one used without --model), every setting with its values and the agent\'s note on each, its permission level (plan, ask and edits put its requests to the person, so it may stop and wait), how many turns are running on it now across the gateway, and whether it is cooling down from a usage limit. It starts a session of that agent to ask, so call it for the agent you mean to use, not for every row.',
      'When a sub-agent finishes, fails or asks something, you are told here in a message beginning `[sub-agent updates]`, which says how many are still working. Its questions are the person\'s to answer in its topic unless they are only about what your task meant.',
      'A topic is the id `tasks` and the updates print. task-send, task-read, task-status and task-stop act only on topics this conversation opened.',
      '`tasks` shows what a working sub-agent is doing now: the tool it is running, its step count, how long the turn has gone and its context. `task-status` is one topic in detail, with its last three tool calls. `task-read <topic>` reads its messages from the conversation library (newest 10 by default; `--limit <n>` for more), cut at 1500 characters each; `--tail 20` keeps the last 20 lines of each message, `--full` raises the cut, `--role`/`--turn`/`--turns`/`--since`/`--grep` select rows as they do for `sessions read`.',
      '`task-read <topic> --reply` is the last turn that ended normally and said something, its reply whole — what a finished sub-agent concluded, whatever tools it ran by itself afterwards. `--turn <n>` is one turn\'s record, including the whole error when it failed. A cut update card names the turn it quoted (`--turn <n>`): read that one, not `--turn last` — the topic may have run again since.',
      'task-send only reaches a turn that is still running when the harness accepts input mid-turn (claude and codex do; agy does not). The answer says which happened: joined, queued behind the turn, or started. To redirect a harness that is not listening, `--interrupt` stops the turn and sends the message as the next one — its context is kept.',
      '`task-send <topic> --forward <other>` sends <text> with <other>\'s last normally-ended reply attached whole, under a heading naming the topic and its turn: a review verdict reaches the agent that must act on it without being retyped. Both topics must be ones this conversation opened; a topic with no normally-ended reply yet is refused.',
      '`task-new --review-by <agent> --review "<what to check>"` gives a part that changes code a review that runs without you: whenever one of its turns ends with new commits in its directory, the reviewer gets your --review text (the first time), the author\'s reply and the commit range, in a topic of its own beside it. The reviewer ends its turn with `fleetherd task-verdict pass|nits|changes`: pass ends the loop; nits sends its reply to the author to fix, with no further review; changes sends it back, and the author\'s fix returns to the same reviewer — at most --rounds times (default 3). You are told once, when it passes or when the loop stops: a turn that ends with no new commits, a review with no verdict, the rounds used up, a failure or question, the person writing in either topic, task-stop. Leave --review-by out for parts that change nothing or need no review. The reviewer must be on the author\'s machine; the person confirms both on one card.',
      '`task-new --worktree [name]` asks the gateway to create `<repo>/.worktrees/<name>` on a new branch from HEAD on the agent\'s machine when the part starts (nothing is created at proposal time; the card shows the path and branch). `<name>` defaults to a slug of `--title`. The directory (`--cwd` or the agent\'s root) must be inside a git repository, and an existing worktree or branch name is refused. Merged, clean worktrees are removed automatically once idle for 1h; unmerged or dirty ones, and ones holding ignored files no build makes again, stay and appear in `tasks` with the reason.',
      'A reply that says it will carry on is not a finished job: the update card says `turn ended`, not done. A turn that ends while the sub-agent\'s background work still runs is not reported until that work wakes it and the woken turn ends; after 30 minutes the card says its background tasks are still running.',
    ],
  },
  {
    name: 'iterate',
    summary: 'Iterations: agents that improve one project job by job — what their agents hand in, and how one stands',
    quick: [
      ["fleetherd iterate next - <<'EOF'", 'main agent, picking: a job, as what: evidence: done: verify: touches:; next 12 - writes out #12'],
      ["fleetherd iterate decline 12 - <<'EOF'", 'main agent: #12 is not to be done, and why; without a number, something it looked at'],
      ["fleetherd iterate ask - <<'EOF'", 'main agent: something for the person to decide, as question: and options:; none - when nothing is worth doing'],
      ["fleetherd iterate add [--id <id>] [--each] - <<'EOF'", 'add a job (or one per line with --each); move 12 before 7 orders it, pause begins nothing new. Pass --id from outside the iteration'],
      ["fleetherd iterate unneeded - <<'EOF'", 'the agent doing the job: nothing needs changing, and why; without a commit. done - where there are no commits: it is done'],
      ["fleetherd iterate verdict pass - <<'EOF'", 'the agent checking a job: pass, redo or drop, and the reason'],
      ['fleetherd iterate set a1b2c3 --lines 2 --quota-floor 0 --merge src,test', 'the person asked for it: change these settings and no other; new <dir>, start <id> and resume <id> likewise'],
      ['fleetherd iterate jobs', 'what is not over, and what it waits for; jobs 12 is all of #12. records is the same for what is over'],
      ['fleetherd iterate show', 'this conversation\'s iteration, whole, with its settings; show <id> for another, list for all; page is its status page'],
    ],
    notes: [
      'An iteration has three agents: the main one talks with the person in the main topic and picks jobs in a topic of their own, a second does a job, a third checks it. The gateway starts each turn with a message that says what is due and how to hand it in; that message is enough, and this page only repeats it.',
      '`next` takes four parts, each starting on a line of its own: `what:` to do, `evidence:` of the problem (something seen, not guessed), `done:` for what it looks like when it is right, `verify:` for how to check it. The agent doing the job is shown the first three; `verify:` goes to the one checking it. A fifth, `touches:`, may be left out: the files and directories it will change, one a line or by commas, from the project\'s root (`src/core/`). Two jobs that change the same place are not done at once. Where the person lets the main agent decide which jobs are checked, `check: not needed, <why>` says that a simple one needs none; anywhere else, or without a reason, that is not taken, and the job is checked. The worker of a job nobody checks is shown `verify:` too. One job a command; for several, run it as often.',
      '`add` with a sentence puts it on the list to be written out the next time jobs are picked; with the four parts of `next` it is queued as it stands; `--each` adds each non-empty line as its own job. `decline 12` crosses a job off, with the reason, before it is begun (entries added by the person or a routine require `delegation.confirm: false` to cross off). Without a number its first line says what was looked at and the rest why it is not worth doing, so that nobody looks again.',
      '`move 12 first`, `last` or `before 7` changes the order jobs are done in. `pause` lets what is under way be finished and begins nothing new; the reason may be left out. `add`, `move`, `decline` and `pause` work in the main topic, or from another topic with `--id <id>` (following `delegation.confirm`); `next` and `none` are for where it picks.',
      '`ask` takes `question:` and, if there are any, `options:`, one a line. `direction:` last, with the whole new page after it, suggests a change to the direction; it takes effect once the person agrees. An answer reaches the main agent at the start of a later round, so pick something else meanwhile.',
      '`none` takes prose: where you looked, and why none of it is worth doing.',
      '`verdict` is about the commit under check. Put what you saw (a recording, screenshots, command output) into the evidence directory your message names first: a pass with that directory empty is refused. The reason is all the agent fixing it is shown on a redo. What stands under `Notes:`, one a line, goes on the list by itself as small things to be looked at; `none` is none.',
      '`page` with a text replaces the whole page of what was found out, at most 1500 characters; only the main agent writes it. If it was changed since the main agent last saw it, by the person on the web UI say, nothing is saved and the answer holds the page as it is now: work the change in and send it again.',
      '`records` prints one line per job, newest first, the latest 50 unless `--all` is given (which goes well with grep). `records 12` is everything about job #12: what was asked, word for word, how long each step took and every reason it was sent back for, how it ended, its commits, the evidence, what it used. `r3` stands for the third round, where that found nothing to do.',
      'The agents of an iteration leave the id out of `page`, `records` and `show`; any other conversation gives it, as in `records <id> 12`. The agent doing the job is not shown the direction, the status page or the records: what only its check goes by may be on them.',
      'In an iteration set up with `new <dir> --in-place` the jobs are done in that directory itself, whatever is in it: no copies, no commits, nothing to merge, one job at a time. The agent doing one hands it in with `done`, saying what it did and where to look at it. A job there needs no more than `what:`, `add` queues it as it stands, and a verdict needs no evidence. One that gets no further waits for the person, and so do all after it. --lines, --only, --setup, --checks, --after and paths in --merge say nothing there; `--merge ask` has each job wait for the person, `--merge all` none.',
      'Everywhere else the agent doing the job hands in by committing with git; the one command it has is `unneeded`, for when nothing needs changing, and that is refused once there is a commit. One that cannot run commands ends its reply with a code block instead: `iterate next` (or ask, none, decline 12, verdict pass, page) on the first line in it, the same text under it, and a block for each when there are several.',
      '`jobs` lists what is not over, in the order it is done in, with where each stands; `jobs 12` prints one whole, with what the person wrote. Like the records, it is not shown to the agent doing a job.',
      'Any other agent has a job put on the list of an iteration made here by telling the main agent in words, when the person asks for it: `fleetherd sessions send <topic> <text>`, with the topic from `iterate list`. Say what is wrong, where you saw it and how soon it is wanted; it answers in its own topic. This page is only about iterations made with `iterate new`; one a plugin runs (the iteration plugin\'s, on its own page) you operate yourself with `plugin-call`, never through its agents (`fleetherd help plugins`).',
      '`set`, `new`, `start` and `resume` are for when the person asks you for it. In a turn they wrote something in it is done at once; in any other (a scheduled run, a sub-agent, a turn another agent began) they get a card in this conversation and it is done once they tap it: a card that is cancelled, that nobody taps for an hour or that cannot be shown is a no, and nothing is done. What the machine is made to run (`--setup`, `--checks`, `--after`, `--after-auto`) and `--verify none` always wait for that card, and whatever is given with them waits too. Each change is told in the iteration\'s main topic, with who made it. The command answers only then, so give it time or run it in the background.',
      '`set <id>` changes what you give and leaves the rest; `show <id>` prints all of it the way `set` takes it. An option takes the whole new value: for one more directory in --merge give the ones that are there too. An option given `""` is taken away where it may be absent. A long text comes on stdin, one option at a time: `fleetherd iterate set a1b2c3 --work-rules - <<\'EOF\'`. It counts from the next job, or the next message to that agent.',
      '`new <dir>` sets one up for the git project in that directory, absolute on its machine: the one your agent runs on, or --host (`gateway` for the gateway\'s own). It takes every option of `set` too, and --direction, what it is to work towards; without that its main agent drafts one. Nothing runs until `start <id>`, and that is the person\'s yes for its three agents: every job from then on is done without asking them. `resume <id>` goes on with one that is paused or over.',
      '--main, --worker and --reviewer take an agent on the project\'s machine, with a model and an effort after commas if it is not to use its own: `--worker cx,gpt-5,high`, `--reviewer cc,,high`. `fleetherd task-agents <agent>` prints the models. `default` follows the default for new iterations.',
      'Of an iteration\'s own agents the main one alone may do this, where it talks with the person, with its own iteration and without giving the id. Whoever picks, does or checks a job, and any sub-agent of theirs, is refused.',
      '`accept <n…>`, `refuse <n> <reason>`, `back <n> <text>`, `skip [n] [reason]`, `go [n]`, `after`, `when <n> <time>|now`, `routine add|edit|drop|list`, `verify <n> on|off` and `set --daily-tokens <n>|none` run the same panel operations as the web UI when `delegation.confirm` is `false` (otherwise refused without a card). Pass `--id <id>` from outside the iteration\'s main topic; `-` reads the reason or instructions from stdin for `refuse`, `back` and `skip`, and `--what -`, `--done -` or `--verify -` for `routine add|edit`. `iterate verify <n> on|off` toggles checking on one job (unlike `iterate set --verify all|some|none`, which sets the iteration-wide rule). Worker, reviewer, picker, their sub-agents and external coordination topics are always refused.',
      'Only the person changes the direction of an iteration that is there, answers questions, clears its conversation, ends or deletes it, on the web UI. No command does any of that: say what you would do, and leave it to them.',
    ],
  },
  {
    name: 'plugins',
    summary: 'What the gateway\'s plugins run (an iteration of the iteration plugin, say): what you may call, and calling it yourself',
    quick: [
      ['fleetherd plugin-actions', 'every running plugin\'s actions you may call, with the JSON each takes'],
      ['fleetherd plugin-actions iteration', 'one plugin\'s actions'],
      ['fleetherd plugin-call iteration manage.view', 'call one; a JSON object after it is its params'],
      ['fleetherd plugins list', 'configured and bundled gateway plugins and their states'],
      ['fleetherd plugins enable super-agent', 'enable or disable a bundled/configured plugin from chat'],
      ['fleetherd plugins settings super-agent', 'inspect or update plugin settings (same store as WebUI)'],
      ['fleetherd plugins instructions super-agent get', 'read, propose, confirm, or roll back behavioral instructions'],
    ],
    notes: [
      'When the person asks for something a plugin runs to change — work added to it, a decision on it, its settings — make the call yourself. Do not ask an agent that works for the plugin to do it for you: that spends a turn of its on the same call.',
      '`plugin-actions [plugin]` lists, for each running plugin, the actions this conversation may call: the id, what it does, and the JSON object it takes where the plugin says. An action reached only through a tool bound to a plugin\'s own sessions is listed only there.',
      '`plugin-call <plugin> <action> [json]` invokes one on behalf of this session (pass `-` for [json] to read a JSON object up to 64 KiB from stdin). The gateway attaches your verified session identity; concurrent calls within one session have no ordering guarantee. Exit codes: 0 ok, 1 auth/IPC error, 2 invalid/oversized params, 3 plugin not enabled or not running, 4 undeclared action, 5 plugin rejected, 6 timeout (5 s default).',
      '`plugins <op> [args...]` manages bundled or configured gateway plugins directly from chat without the Web UI: `list`, `enable <id>`, `disable <id>`, `settings <id>`, `set <id> <json> [--unset k1,k2] [--revision n]`, and `instructions <id> <get|propose|proposals|versions|apply|reject|rollback>`. Applying or rolling back behavioral instructions requires `--confirm` after user approval and is refused from duty/work sessions or the same turn that proposed the change.',
    ],
  },
  {
    name: 'voice',
    summary: 'What a voice message actually said',
    notes: [
      'Some user messages were spoken: the user saw the transcript (often tidied up from the words as heard) and approved it, so treat it as what they said. This is for the rare message that reads like a mishearing, or like something was lost in the tidying.',
    ],
  },
];

/**
 * `fleetherd help`: one line per topic, and under it the command names that topic documents.
 *
 * The names are the point. The index used to give only the topics, and an agent read `history` and
 * `sessions` as commands and typed them — `fleetherd history` is not one, and cost seven calls in a
 * week. Rendered from the catalog, so a new command appears without a second list.
 */
export function renderHelpIndex(): string {
  const width = Math.max(...HELP_TOPICS.map((t) => t.name.length));
  return [
    'fleetherd commands, by topic.',
    'Run `fleetherd help <topic>` for a topic\'s commands and rules, `fleetherd help <topic> <command>` for one of them.',
    '',
    ...HELP_TOPICS.flatMap((t) => {
      const commands = REVERSE_COMMANDS.filter((c) => c.topic === t.name).map((c) => c.usage.split(' ')[0]!);
      return [
        `  ${t.name.padEnd(width)}  ${t.summary}`,
        ...(commands.length ? [`  ${' '.repeat(width)}  commands: ${commands.join(', ')}`] : []),
      ];
    }),
  ].join('\n');
}

/** `fleetherd help <topic>`: its quick reference, its commands rendered from the specs, then its notes. */
export function renderHelpTopic(name: string): string | undefined {
  const topic = HELP_TOPICS.find((t) => t.name === name.toLowerCase());
  if (!topic) return undefined;
  const specs = specsOf(topic);
  const lines = [`${topic.name} — ${topic.summary}`, ''];
  if (topic.quick?.length) {
    const part = specs.length === 1 && actionsOf(specs[0]!) ? '<action>' : '<command>';
    lines.push(`Quick reference (\`fleetherd help ${topic.name} ${part}\`: one ${part.slice(1, -1)} with its options and notes):`);
    lines.push(...quickLines(topic.quick), '');
  }
  for (const spec of specs) lines.push(...specLines([spec.usage], spec.description, pageOptions(spec)));
  if (topic.notes.length) lines.push('Notes:', ...topic.notes.map((n) => `  - ${n}`));
  return lines.join('\n');
}

/**
 * `fleetherd help <topic> <command>`: one command of the page — or one action of a command typed
 * `<command> <action>` (`help schedule add`) — with only its options, the page's examples of it and
 * the notes that name it or one of its flags. Everything is taken from the page itself, so a note or
 * an option added there reaches this view without a second list. Undefined when the topic has no
 * such command or action.
 */
export function renderHelpCommand(topicName: string, word: string): string | undefined {
  const topic = HELP_TOPICS.find((t) => t.name === topicName.toLowerCase());
  if (!topic) return undefined;
  const w = word.toLowerCase();
  const specs = specsOf(topic);
  const spec = specs.find((c) => commandName(c) === w);
  if (spec) return commandPage(topic, spec, undefined);
  for (const s of specs) {
    const action = actionsOf(s)?.find((a) => a.name === w);
    if (action) return commandPage(topic, s, action);
  }
  return undefined;
}

/** What `help <topic> <command>` accepts for a topic: its commands' names and their actions. */
export function helpCommandWords(topicName: string): string[] {
  const topic = HELP_TOPICS.find((t) => t.name === topicName.toLowerCase());
  if (!topic) return [];
  return specsOf(topic).flatMap((s) => {
    const actions = actionsOf(s);
    return actions ? actions.map((a) => a.name) : [commandName(s)];
  });
}

/** One action of a command typed `<command> <action> …`, and how it is typed. */
export interface HelpAction {
  name: string;
  /** From the command's description: `log <id> [--run <n>]`. `sessions read` has two. */
  synopses: string[];
}

/**
 * The actions of a command typed `<command> <action> …`, read off its description, whose part after
 * the first ": " lists them as `synopsis | synopsis | …` — the line its page already prints, so the
 * list cannot disagree with it. Undefined for a command with no `<action>` positional.
 */
export function actionsOf(spec: ReverseCommandSpec): HelpAction[] | undefined {
  if (spec.usage.split(' ')[1] !== '<action>') return undefined;
  const actions: HelpAction[] = [];
  for (const synopsis of splitTopLevel(spec.description.slice(spec.description.indexOf(': ') + 2))) {
    const name = /^[a-z][a-z-]*/.exec(synopsis)?.[0];
    if (!name) continue;
    const known = actions.find((a) => a.name === name);
    if (known) known.synopses.push(synopsis);
    else actions.push({ name, synopses: [synopsis] });
  }
  return actions;
}

/**
 * The actions an option of such a command is for, read off the prefix its description opens with —
 * `add/edit:`, `log only:`, `patch / write-file:`, and a later `| read:` part — the convention its
 * page already follows. Undefined for an option that names none of them: it is for every action.
 */
export function optionActions(opt: ReverseOption, actions: readonly HelpAction[]): string[] | undefined {
  const names = new Set(actions.map((a) => a.name));
  const found: string[] = [];
  for (const part of splitTopLevel(opt.description ?? '')) {
    const named = /^([a-z][a-z-]*(?:\s*\/\s*[a-z][a-z-]*)*)(?: only)?:\s/.exec(part)?.[1]?.split('/').map((n) => n.trim());
    if (named?.every((n) => names.has(n))) found.push(...named);
  }
  return found.length ? found : undefined;
}

const QUICK_COLUMN = 56;

function quickLines(quick: NonNullable<HelpTopic['quick']>): string[] {
  const width = Math.min(QUICK_COLUMN, Math.max(...quick.map(([example]) => example.length)));
  return quick.map(([example, what]) => `  ${example.padEnd(width)}  # ${what}`);
}

function specsOf(topic: HelpTopic): ReverseCommandSpec[] {
  return REVERSE_COMMANDS.filter((c) => c.topic === topic.name);
}

function commandName(spec: ReverseCommandSpec): string {
  return spec.usage.split(' ')[0]!;
}

/** A command's options as its page lists them: its own, and --channel where it takes one. */
function pageOptions(spec: ReverseCommandSpec): ReverseOption[] {
  const channel = channelOptionOf(spec);
  return channel ? [...spec.options, channel] : spec.options;
}

function specLines(usages: string[], description: string, options: readonly ReverseOption[]): string[] {
  return [
    ...usages.map((u) => `  fleetherd ${u}`),
    `    ${description}`,
    ...options.map((opt) => `      ${opt.flags}${opt.description ? `  ${opt.description}` : ''}`),
    '',
  ];
}

function commandPage(topic: HelpTopic, spec: ReverseCommandSpec, action: HelpAction | undefined): string {
  const name = commandName(spec);
  const typed = action ? `${name} ${action.name}` : name;
  const all = pageOptions(spec);
  const actions = actionsOf(spec) ?? [];
  // An action's own options name it; the rest (--channel) are every action's.
  const own = action ? spec.options.filter((o) => optionActions(o, actions)?.includes(action.name)) : spec.options;
  const options = action ? all.filter((o) => own.includes(o) || !optionActions(o, actions)) : all;
  const lines = [`${typed} — one part of \`fleetherd help ${topic.name}\``, ''];
  if (action) {
    const general = spec.description.slice(0, Math.max(0, spec.description.indexOf(': '))) || spec.description;
    lines.push(...specLines(action.synopses.map((s) => `${name} ${s}`), general, options));
  } else {
    lines.push(...specLines([spec.usage], spec.description, options));
  }
  const examples = (topic.quick ?? []).filter(([example]) => new RegExp(`^fleetherd ${escapeRe(typed)}(?![\\w-])`).test(example));
  if (examples.length) lines.push('Examples:', ...quickLines(examples), '');
  const notes = relatedNotes(topic, spec, action, own);
  if (notes.length) lines.push('Notes:', ...notes.map((n) => `  - ${n}`));
  return lines.join('\n').trimEnd();
}

/**
 * The page's notes about one command or action: those naming it or one of its own flags, and those
 * naming no command, action or flag of the page at all — the topic's general rules ("use this rather
 * than your harness's scheduler"). A topic with a single command and no action asked for is all of
 * its notes.
 */
function relatedNotes(topic: HelpTopic, spec: ReverseCommandSpec, action: HelpAction | undefined, own: readonly ReverseOption[]): string[] {
  const specs = specsOf(topic);
  if (!action && specs.length === 1) return topic.notes;
  const mine = termsOf(spec, action, own);
  const every = specs.flatMap((s) => {
    const actions = actionsOf(s);
    if (!actions) return termsOf(s, undefined, s.options);
    return actions.flatMap((a) => termsOf(s, a, s.options.filter((o) => optionActions(o, actions)?.includes(a.name))));
  });
  return topic.notes.filter((n) => mine.some((t) => t.test(n)) || !every.some((t) => t.test(n)));
}

/** What a note names one command or action by: its name, and its own options' long flags. */
function termsOf(spec: ReverseCommandSpec, action: HelpAction | undefined, own: readonly ReverseOption[]): RegExp[] {
  const name = escapeRe(commandName(spec));
  const named = action
    ? // `add …`, "`add` and `show` print", "fleetherd schedule add": an action is a common word, so only where it is code.
      new RegExp(`(?:^|\`|\\b${name} )${escapeRe(action.name)}(?![\\w-])`)
    : new RegExp(`(?<![\\w-])${name}(?![\\w-])`);
  const flags = own.flatMap((o) => /--[a-z0-9-]+/i.exec(o.flags) ?? []).map((f) => new RegExp(`${escapeRe(f)}(?![\\w-])`));
  return [named, ...flags];
}

/** `a | b (c | d) | e` → `a`, `b (c | d)`, `e`: a `|` inside brackets belongs to one part. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === '|' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * What an agent probably meant by a name that is not a command.
 *
 * The refusals used to say only "not a command an agent can run here; `fleetherd help` lists
 * them", which is true and useless: `history` and `sessions` are help TOPICS, and `status` /
 * `agents` are the tails of `task-status` / `task-agents` (seven calls lost to this in a week).
 * A topic gets the page that lists its commands; anything else gets the nearest command name.
 */
export function commandHint(name: string): string | undefined {
  const word = name.trim().toLowerCase();
  if (!word) return undefined;
  if (HELP_TOPICS.some((t) => t.name === word)) {
    return `\`${name}\` is a help topic, not a command; \`fleetherd help ${word}\` lists its commands.`;
  }
  const names = [...new Set(REVERSE_COMMANDS.map((c) => c.usage.split(' ')[0]!))];
  // `status` is inside `task-status` and `agents` inside `task-agents`, while `task` is inside
  // both `ask` and `tasks` — the longer overlap is the better guess.
  const scored = names
    .map((n) => ({ n, score: n.includes(word) ? word.length : word.includes(n) ? n.length : 0 }))
    .filter((c) => c.score >= 3)
    // On a tie the shorter name is the closer word: `task` is `tasks` before `task-agents`.
    .sort((a, b) => b.score - a.score || a.n.length - b.n.length);
  const near = scored[0]?.n ?? names.find((n) => editDistance(n, word) <= 2);
  return near ? `Did you mean \`${near}\`?` : undefined;
}

/** Levenshtein distance, for a mistyped command name (`sesions`). */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length]!;
}

/**
 * The "target channel" option shared by all reverse commands; empty = current session.
 *
 * The description is short because it is paid for twice over: it is a parameter of both native
 * tools, whose schemas ride along in every request. The id format it used to spell out here is on
 * the `channels` help page, which is where an agent gets an id from anyway.
 */
export const CHANNEL_OPTION: ReverseOption = {
  flags: '-c, --channel <id>',
  description: 'where to post, as an id from `fleetherd channels` (default: this conversation)',
};

/** `--channel` on a command that reads (`channel: 'read'`): the same flag, said as what it reads. */
export const READ_CHANNEL_OPTION: ReverseOption = {
  flags: CHANNEL_OPTION.flags,
  description: 'which conversation to read, as an id from `fleetherd channels` (default: this conversation)',
};

/** The `--channel` a command's help shows, worded for what the command does there; none for `channel: false`. */
export function channelOptionOf(spec: ReverseCommandSpec): ReverseOption | undefined {
  if (spec.channel === false) return undefined;
  return spec.channel === 'read' ? READ_CHANNEL_OPTION : CHANNEL_OPTION;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * Required positional accessor. Commander enforces `<arg>` presence before build() runs, so a
 * missing positional is a programmer error (catalog usage/build mismatch) — fail fast with a clear
 * message rather than letting `undefined` flow into an IpcAction field typed as string.
 */
const pos = (positionals: string[], i: number, name: string): string => {
  const v = positionals[i];
  if (v === undefined) throw new Error(`missing required argument <${name}>`);
  return v;
};

/**
 * Integer option parser for --limit / --timeout etc. Illegal input (empty,
 * non-numeric, fractional, NaN) throws a usage error instead of yielding NaN:
 * `parseInt('x',10)` returns NaN and `typeof NaN === 'number'` is true, which would
 * let NaN slip silently into numeric fields like action.limit. Fail fast at parse time.
 */
const intArg = (label: string) => (value: string): number => {
  const n = Number(value);
  if (!Number.isInteger(n)) {
    throw new Error(`${label} must be an integer, got ${JSON.stringify(value)}`);
  }
  return n;
};

/**
 * A message id, as `sessions read` prints it (`#87`) or bare (`87`). The `#` is display, and the
 * docs quote ids with it; a parser that only took the bare number made the documented example
 * fail. Used by `--around` and `--since`, which both take an id a reader copies from output.
 */
const idArg = (label: string) => {
  const parse = intArg(label);
  return (value: string): number => {
    const n = parse(value.trim().replace(/^#/, ''));
    if (n < 1) throw new Error(`${label} must be a positive message id, got ${JSON.stringify(value)}`);
    return n;
  };
};

/**
 * A conversation id, as `sessions list` prints it (`#42`) or bare (`42`). `--before` continues
 * after a row a reader copied from that page, and the `#` is part of what the page shows.
 */
const sessionArg = (label: string) => {
  const parse = intArg(label);
  return (value: string): number => {
    const n = parse(value.trim().replace(/^#/, ''));
    if (n < 1) throw new Error(`${label} must be a positive conversation id, got ${JSON.stringify(value)}`);
    return n;
  };
};

/**
 * The task commands name the conversation they act on as a positional, and a `--channel` beside it
 * would be a second, contradicting answer to the same question — refused, not ignored.
 */
const refuseChannel = (command: string, opts: Record<string, unknown>): void => {
  if (str(opts.channel) !== undefined) throw new Error(`${command} names its conversation itself; --channel does not apply`);
};

/** Commander collect parser: accumulate a repeatable option (e.g. -o) into an array. */
const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** `task-new --option k=v[,k=v]`, repeatable; the external `tasks` tool's `option` goes through it too. */
const taskOptionsArg = (value: string, previous: Record<string, string> = {}): Record<string, string> => {
  const pairs = new Map(Object.entries(previous));
  for (const part of value.split(',')) {
    const eq = part.indexOf('=');
    const key = eq < 0 ? '' : part.slice(0, eq).trim();
    const val = eq < 0 ? '' : part.slice(eq + 1).trim();
    if (!key || !val) {
      throw new Error(`--option takes key=value pairs separated by commas, e.g. account=alice@example.com; got ${JSON.stringify(part)}`);
    }
    if (key === 'model') throw new Error('--option does not set the model; use --model');
    if (pairs.has(key)) throw new Error(`--option names "${key}" twice`);
    pairs.set(key, val);
  }
  return Object.fromEntries(pairs);
};

/**
 * The READ FILTERS, defined once for every command that selects rows from the library: `sessions
 * read` and `task-read` both build their action from `readFilters()`. A second copy would drift in
 * wording first and in meaning next, and both are consumed by agents that cannot see the source.
 *
 * `--tail` is deliberately NOT in this list. `task-read` already has a `--tail` meaning "the last
 * n lines of each message", which is about a row's text, not about choosing rows — one command
 * cannot carry both under one name. `sessions read` adds its own `SESSIONS_READ_TAIL`; `task-read`
 * keeps its text one.
 */
export const READ_FILTER_OPTIONS: ReverseOption[] = [
  { flags: '--role <role>', description: 'only user | agent | tool rows' },
  {
    flags: '--turn <which>',
    description:
      'last | done (the last turn of this agent and generation that ended normally and said something) | a turn number (1 = the first)',
  },
  {
    flags: '--turns <n>',
    description: 'the last n turns (at most 100; the note says when it cut)',
    parse: intArg('--turns'),
  },
  {
    flags: '--since <message>',
    description: 'rows after this message id, oldest first (from an earlier read); with --limit <n>, the first n of them',
    parse: idArg('--since'),
  },
  { flags: '--grep <text>', description: 'only rows of this conversation containing this text' },
];

/** `sessions read --tail`, which `task-read`'s differently-meant `--tail` keeps out of the list above. */
const SESSIONS_READ_TAIL: ReverseOption = {
  flags: '--tail <n>',
  description: 'read: the newest n matching messages, oldest first (same as --limit; with --role tool, the newest n tool lines)',
  parse: intArg('--tail'),
};

type ReadFilterFields = Pick<
  Extract<IpcAction, { kind: 'sessions-read' }>,
  'role' | 'turn' | 'turns' | 'since' | 'grep' | 'tail'
>;

/**
 * Validate the read filters and turn them into the action's fields. Shared by every command that
 * reads the library, so the rules are one place: a turn is `last`, `done` or a positive number;
 * `--tail` is meaningless without `--role tool` (the only list it shortens), and it is refused
 * rather than ignored, because ignoring it would return 500 rows after someone asked for 20.
 */
export function readFilters(opts: Record<string, unknown>): ReadFilterFields {
  const role = readRole(str(opts.role));
  const turn = readTurn(str(opts.turn));
  const turns = typeof opts.turns === 'number' ? opts.turns : undefined;
  if (turns !== undefined) assertTurnCount(turns);
  if (turn !== undefined && turns !== undefined) {
    throw new Error('--turn and --turns select turns in different ways; use one');
  }
  const tail = typeof opts.tail === 'number' ? opts.tail : undefined;
  if (tail !== undefined && (tail < 1 || tail > 500)) {
    throw new Error(`--tail must be between 1 and 500, got ${tail}`);
  }
  const since = typeof opts.since === 'number' ? opts.since : undefined;
  assertSinceAlone(since, turn, turns, tail);
  const grep = str(opts.grep);
  if (grep !== undefined && !grep.trim()) throw new Error('--grep needs a word to look for');
  return {
    role,
    turn,
    turns,
    since,
    grep,
    tail,
  };
}

/** `--role`, as the union the action carries. */
function readRole(role: string | undefined): ReadFilterFields['role'] {
  if (role !== undefined && role !== 'user' && role !== 'agent' && role !== 'tool') {
    throw new Error(`--role must be user, agent or tool, got ${JSON.stringify(role)}`);
  }
  return role as ReadFilterFields['role'];
}

/** `--turn`: a word or a 1-based number, still as text (the store says which it is). */
function readTurn(turn: string | undefined): string | undefined {
  if (turn !== undefined && turn !== 'last' && turn !== 'done' && !/^[1-9]\d*$/.test(turn)) {
    throw new Error(`--turn takes last, done, or a turn number (1 = the first), got ${JSON.stringify(turn)}`);
  }
  return turn;
}

/** The turn count starts at 1; the store's 100-turn cap is a note, not a rejection. */
function assertTurnCount(turns: number): void {
  if (turns < 1) throw new Error(`--turns must be at least 1, got ${turns}`);
}

/**
 * `--since` resumes forward from a message id; the turn filters and `--tail` keep the newest
 * rows. Refused rather than silently picking one of the two meanings for the answer.
 */
function assertSinceAlone(
  since: number | undefined,
  turn: string | undefined,
  turns: number | undefined,
  tail: number | undefined
): void {
  if (since !== undefined && (turn !== undefined || turns !== undefined || tail !== undefined)) {
    throw new Error(
      '--since resumes forward from a message id; it cannot be combined with --turn, --turns or --tail, which read from the newest end'
    );
  }
}

/** Whether any read filter was given, `--around` excluded (it is a window, not a filter). */
function anyReadFilter(f: ReadFilterFields): boolean {
  return Object.values(f).some((v) => v !== undefined);
}

/**
 * fetch-messages column catalog. DEFAULT_FETCH_FIELDS is the minimal schema (AXI §2): just
 * enough to identify and read a message. ALLOWED extends it with opt-in scalar columns the
 * agent can request via --fields; `attachments` renders as a count (a nested array would break
 * the tabular TOON form). Shared with the CLI output boundary (reverse.ts) so selection and
 * rendering never drift.
 */
export const DEFAULT_FETCH_FIELDS = ['messageId', 'userId', 'content'] as const;
export const ALLOWED_FETCH_FIELDS = [
  'messageId',
  'userId',
  'content',
  'timestamp',
  'quoteId',
  'platform',
  'channelId',
  'attachments',
] as const;

/**
 * --fields parser: split a comma-separated list, validate against ALLOWED_FETCH_FIELDS, and
 * fail fast on an unknown column (AXI §6 — surface the mistake instead of silently dropping it).
 * Repeatable: accumulates across multiple --fields flags.
 */
const fieldsArg = (value: string, previous: string[] = []): string[] => {
  const parts = value.split(',').map((s) => s.trim()).filter(Boolean);
  const invalid = parts.filter((p) => !(ALLOWED_FETCH_FIELDS as readonly string[]).includes(p));
  if (invalid.length) {
    throw new Error(
      `--fields: unknown column(s) ${invalid.join(', ')}; allowed: ${ALLOWED_FETCH_FIELDS.join(', ')}`
    );
  }
  return [...previous, ...parts];
};

const DURATION_UNITS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 } as const;

/**
 * Duration parser for --timeout (unit required: `1500ms`, `90s`, `10m`, `1h`) and --wait (also
 * accepts bare milliseconds). Requiring a unit on --timeout prevents a bare number from meaning
 * milliseconds here and seconds in the web UI.
 */
const duration = (label: string, requireUnit = false) => (value: string): number => {
  const re = requireUnit ? /^(\d+)\s*(ms|s|m|h)$/i : /^(\d+)\s*(ms|s|m|h)?$/i;
  const m = re.exec(value.trim());
  if (!m) {
    const suffix = requireUnit ? ' (include a unit: ms, s, m, h)' : '';
    throw new Error(`${label} must be a duration like 90s, 10m or 1h${suffix}, got ${JSON.stringify(value)}`);
  }
  const unit = DURATION_UNITS[(m[2] ?? 'ms').toLowerCase() as keyof typeof DURATION_UNITS];
  return Number(m[1]) * unit;
};

const durationArg = duration('--timeout', true);

/** How long `schedule run --wait` waits when it is given no duration. The cap is the protocol's. */
export const DEFAULT_RUN_WAIT_MS = 10 * 60_000;

/**
 * `--wait [duration]`: bare means DEFAULT_RUN_WAIT_MS. The tool sends the word "true" for a bare
 * flag (every parameter is a string there), which reads the same as the flag with nothing after it.
 *
 * Bounded and refused in words here, before the daemon sees it: `--wait 0` is not a shorter wait but
 * a meaningless one (the answer would always be "still running"), and a wait of days holds an IPC
 * connection and an agent's turn open for no reason. The IPC schema would say the same thing in
 * zod's words, which is not something to hand an agent.
 */
const waitArg = (value: string): number => {
  if (value === 'true') return DEFAULT_RUN_WAIT_MS;
  const ms = duration('--wait')(value);
  if (ms < 1_000) throw new Error(`--wait ${value} is too short: give at least 1s, or leave it off for ${DEFAULT_RUN_WAIT_MS / 60_000}m`);
  if (ms > MAX_RUN_WAIT_MS) {
    throw new Error(`--wait ${value} is longer than the ${MAX_RUN_WAIT_MS / 60_000}m maximum; the run keeps going after that, and its output still reaches the conversation`);
  }
  return ms;
};

const DEFAULT_ARCHIVED_ROWS = 50;

/** `--archived [n]`: bare (commander's `true`, or the tool's "true") means the default. */
const archivedArg = (value: string): number => {
  if (value === 'true') return DEFAULT_ARCHIVED_ROWS;
  const n = intArg('--archived')(value);
  if (n < 1 || n > MAX_ARCHIVED_ROWS) throw new Error(`--archived takes a number from 1 to ${MAX_ARCHIVED_ROWS}`);
  return n;
};

/** Options one action alone takes, refused on every other. */
const SCHEDULE_OWN_FLAGS = { wait: 'run', run: 'log', archived: 'list' } as const;

function refuseOwnFlags(action: string, opts: Record<string, unknown>): void {
  for (const [flag, owner] of Object.entries(SCHEDULE_OWN_FLAGS)) {
    if (owner !== action && opts[flag] !== undefined) throw new Error(`--${flag} only applies to \`schedule ${owner}\``);
  }
}

/** `schedule add`'s own options, by commander's camel-cased key — refused on every other action. */
const SCHEDULE_ADD_KEYS = [
  'cron',
  'at',
  'tz',
  'name',
  'tag',
  'priority',
  'prompt',
  'bash',
  'agent',
  'session',
  'cwd',
  'host',
  'model',
  'timeout',
  'notify',
  'notifyChannel',
  'wake',
  'wakeOn',
  'wakeMax',
  'wakePrompt',
  'keepContext',
  'iterate',
] as const;

/** What `schedule edit` may set: every one of add's options, `--channel` included (see buildScheduleEdit). */
const SCHEDULE_EDIT_KEYS = SCHEDULE_ADD_KEYS;

/** The add options `schedule background` takes, `--channel` besides; the rest it decides itself. */
const SCHEDULE_BACKGROUND_KEYS: ReadonlySet<string> = new Set(['bash', 'name', 'tag', 'priority', 'cwd', 'host', 'timeout', 'wakePrompt']);

/** A background command's --timeout when none is given: it is there because it takes longer than a turn. */
export const BACKGROUND_TIMEOUT_MS = 60 * 60_000;

/**
 * A `--cwd` given with `--host` has to be absolute.
 *
 * The CLI resolves a relative path or `~` against the directory the command ran in (reverse.ts
 * resolvePathArg) — here, on this machine. A path meant for another machine would then arrive
 * absolute and wrong, naming a place on the wrong host, and nothing downstream could tell. So it is
 * refused while the caller can still type the path it meant.
 */
function checkHostCwd(opts: Record<string, unknown>): void {
  const host = str(opts.host);
  const cwd = str(opts.cwd);
  if (host === undefined || cwd === undefined) return;
  if (!cwd.startsWith('/')) {
    throw new Error(
      `--cwd ${cwd} has to be an absolute path when --host is given: a relative path or ~ is resolved on this machine, not on ${host}; give the path as it is on ${host}`
    );
  }
}

/**
 * `--tag a,b` → the raw pieces. Splitting only: the trim/lowercase/dedupe and the limits are
 * core/schedule.ts's normalizeTags, which every surface (this command, the native tool, the web
 * UI) reaches through one call. An empty string is a defined empty list, which edit reads as
 * "clear the tags"; leaving the flag out is undefined, which keeps them.
 */
const tagList = (v: unknown): string[] | undefined =>
  typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

/** `--session`, checked against the three modes so the refusal names them rather than zod's enum. */
function sessionOf(opts: Record<string, unknown>): 'fixed' | 'new' | 'daily' | undefined {
  const session = str(opts.session);
  if (session !== undefined && session !== 'fixed' && session !== 'new' && session !== 'daily') {
    throw new Error(`--session must be fixed, new or daily, got ${JSON.stringify(session)}`);
  }
  return session;
}

function iterateOf(opts: Record<string, unknown>): string | null | undefined {
  const raw = str(opts.iterate);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('--iterate needs an iteration id (or none to disconnect)');
  return trimmed.toLowerCase() === 'none' ? null : trimmed;
}

function buildScheduleAdd(opts: Record<string, unknown>): IpcAction {
  refuseOwnFlags('add', opts);
  checkHostCwd(opts);
  const session = sessionOf(opts);
  return {
    kind: 'schedule-add',
    channelId: str(opts.channel),
    name: str(opts.name),
    tags: tagList(opts.tag),
    priority: typeof opts.priority === 'number' ? opts.priority : undefined,
    cron: str(opts.cron),
    at: str(opts.at),
    tz: str(opts.tz),
    prompt: str(opts.prompt),
    bash: str(opts.bash),
    agent: str(opts.agent),
    session,
    cwd: str(opts.cwd),
    host: str(opts.host),
    model: str(opts.model),
    timeoutMs: typeof opts.timeout === 'number' ? opts.timeout : undefined,
    notify: str(opts.notify),
    notifyChannels: tagList(opts.notifyChannel),
    wake: opts.wake === true ? true : undefined,
    wakeOn: str(opts.wakeOn),
    wakeMax: typeof opts.wakeMax === 'number' ? opts.wakeMax : undefined,
    wakePrompt: str(opts.wakePrompt),
    keepContext: str(opts.keepContext),
    iterate: iterateOf(opts),
  };
}

/**
 * `schedule edit <id> [options]` — anything `add` takes, applied to an existing task: `--prompt` on
 * a bash task makes it a prompt task (and `--bash` the reverse), `--session` changes the mode, and
 * `--channel` moves where it posts. What the task keeps across such a change, and what it starts
 * afresh, is core/schedule.ts editTask's to decide — the same rule the web UI's form goes through.
 * Here only what one command line cannot mean: two kinds at once, two time rules at once.
 */
function buildScheduleEdit(p: string[], opts: Record<string, unknown>): IpcAction {
  refuseOwnFlags('edit', opts);
  checkHostCwd(opts);
  const taskId = p[1]?.replace(/^#/, '');
  if (!taskId) throw new Error('schedule edit needs a task id (`fleetherd schedule list` shows them)');
  const session = sessionOf(opts);
  if (str(opts.prompt) !== undefined && str(opts.bash) !== undefined) {
    throw new Error('give at most one of --prompt <text> or --bash <command>');
  }
  if (str(opts.cron) !== undefined && str(opts.at) !== undefined) {
    throw new Error('give at most one of --cron <expr> or --at <time>');
  }
  const action: Extract<IpcAction, { kind: 'schedule-edit' }> = {
    kind: 'schedule-edit',
    id: taskId,
    channelId: str(opts.channel),
    session,
    name: str(opts.name),
    tags: tagList(opts.tag),
    priority: typeof opts.priority === 'number' ? opts.priority : undefined,
    cron: str(opts.cron),
    at: str(opts.at),
    tz: str(opts.tz),
    prompt: str(opts.prompt),
    bash: str(opts.bash),
    agent: str(opts.agent),
    cwd: str(opts.cwd),
    host: str(opts.host),
    model: str(opts.model),
    timeoutMs: typeof opts.timeout === 'number' ? opts.timeout : undefined,
    notify: str(opts.notify),
    notifyChannels: tagList(opts.notifyChannel),
    wake: opts.wake === true ? true : undefined,
    wakeOn: str(opts.wakeOn),
    wakeMax: typeof opts.wakeMax === 'number' ? opts.wakeMax : undefined,
    wakePrompt: str(opts.wakePrompt),
    keepContext: str(opts.keepContext),
    iterate: iterateOf(opts),
  };
  const changed = SCHEDULE_EDIT_KEYS.some((k) => opts[k] !== undefined) || str(opts.channel) !== undefined;
  if (!changed) {
    throw new Error(
      'schedule edit needs something to change: --prompt or --bash, --session, --agent, --model, --cwd, --host, --cron, --at, --tz, --name, --tag, --priority, --timeout, --notify, --notify-channel, --wake, --wake-on, --wake-max, --wake-prompt, --keep-context, --iterate or --channel'
    );
  }
  return action;
}

/**
 * `schedule background --bash <command>`: the command now, as a one-time waking bash task — what an
 * agent wants when a command outlasts its turn, said as one action so it need not assemble
 * `--at +1s --wake` (and a longer timeout) itself.
 */
function buildScheduleBackground(p: string[], opts: Record<string, unknown>): IpcAction {
  if (p[1] !== undefined) throw new Error('schedule background takes no id; give the command with --bash');
  if (opts.wait !== undefined) throw new Error('--wait only applies to `schedule run`; a background command wakes you when it ends');
  refuseOwnFlags('background', opts);
  const stray = SCHEDULE_ADD_KEYS.find((k) => opts[k] !== undefined && !SCHEDULE_BACKGROUND_KEYS.has(k));
  if (stray) {
    throw new Error(`--${flagName(stray)} does not apply to \`schedule background\`, which runs the command once, now, and wakes you here when it ends; use \`schedule add\` for anything else`);
  }
  const bash = str(opts.bash);
  if (!bash?.trim()) throw new Error('schedule background needs the command: --bash <command>');
  checkHostCwd(opts);
  return {
    kind: 'schedule-add',
    channelId: str(opts.channel),
    name: str(opts.name),
    tags: tagList(opts.tag),
    priority: typeof opts.priority === 'number' ? opts.priority : undefined,
    at: '+1s',
    bash,
    cwd: str(opts.cwd),
    host: str(opts.host),
    timeoutMs: typeof opts.timeout === 'number' ? opts.timeout : BACKGROUND_TIMEOUT_MS,
    wake: true,
    wakePrompt: str(opts.wakePrompt),
  };
}

/** The actions that write a task, each building its own action from the options it takes. */
const SCHEDULE_WRITES: Record<string, (p: string[], opts: Record<string, unknown>) => IpcAction> = {
  add: (p, opts) => {
    if (p[1] !== undefined) throw new Error('schedule add takes no id; its options describe the task');
    return buildScheduleAdd(opts);
  },
  background: buildScheduleBackground,
  bg: buildScheduleBackground,
  edit: buildScheduleEdit,
};

/** `schedule <action> [id]` → one IpcAction, refusing flags that do not belong to the action. */
function buildSchedule(p: string[], opts: Record<string, unknown>): IpcAction {
  const action = pos(p, 0, 'action').toLowerCase();
  const write = Object.hasOwn(SCHEDULE_WRITES, action) ? SCHEDULE_WRITES[action] : undefined;
  if (write) return write(p, opts);
  refuseStrayFlags(action, opts);
  const id = (): string => {
    const v = p[1]?.replace(/^#/, '');
    if (!v) throw new Error(`schedule ${action} needs a task id (\`fleetherd schedule list\` shows them)`);
    return v;
  };
  switch (action) {
    case 'list':
    case 'ls':
      return buildScheduleList(opts);
    case 'show':
      return { kind: 'schedule-list', id: id() };
    case 'log':
      return buildScheduleLog(id(), opts);
    case 'pause':
    case 'resume':
      return { kind: 'schedule-op', id: id(), op: action };
    case 'run': {
      const waitMs = waitOf(opts);
      return { kind: 'schedule-op', id: id(), op: 'run', ...(waitMs !== undefined ? { waitMs } : {}) };
    }
    case 'rm':
    case 'remove':
    case 'delete':
      return { kind: 'schedule-op', id: id(), op: 'remove' };
    case 'fail': {
      const reason = p[1]?.trim();
      if (!reason) throw new Error('schedule fail needs the reason, quoted: fleetherd schedule fail "<why this run could not do its job>"');
      return { kind: 'schedule-fail', reason };
    }
    default:
      throw new Error(`unknown schedule action "${action}"; use background | add | list | show | log | edit | pause | resume | run | rm | fail`);
  }
}

function buildScheduleLog(id: string, opts: Record<string, unknown>): IpcAction {
  const run = typeof opts.run === 'number' ? opts.run : undefined;
  if (run !== undefined && run < 1) throw new Error('--run must be a positive integer (1 = latest run)');
  return { kind: 'schedule-log', id, ...(run !== undefined ? { run } : {}) };
}

/**
 * `sessions read --reply`: task-read's name for "the last turn that ended normally and said something",
 * as the selection it is made of. Stands alone, like task-read's own — a filter beside it would
 * name a different answer.
 */
function sessionsReply(session: string, opts: Record<string, unknown>): IpcAction | undefined {
  if (opts.reply !== true) return undefined;
  const stray = ['around', 'window', 'role', 'turn', 'turns', 'since', 'grep', 'tail', 'limit'].find(
    (key) => opts[key] !== undefined
  );
  if (stray) throw new Error(`--reply selects one turn's reply itself; --${stray} does not apply`);
  return { kind: 'sessions-read', session, role: 'agent', turn: 'done' };
}

/** Refuse the add/edit flags — and `--channel` — on an action that has no use for them. */
function refuseStrayFlags(action: string, opts: Record<string, unknown>): void {
  refuseOwnFlags(action === 'ls' ? 'list' : action, opts);
  const stray = SCHEDULE_ADD_KEYS.find((k) => opts[k] !== undefined);
  if (stray) throw new Error(`--${flagName(stray)} only applies to \`schedule add\` and \`schedule edit\``);
  if (str(opts.channel) !== undefined) {
    throw new Error('--channel only applies to `schedule add` and `schedule edit` (where output goes)');
  }
}

function buildScheduleList(opts: Record<string, unknown>): IpcAction {
  const archived = opts.archived === true ? DEFAULT_ARCHIVED_ROWS : opts.archived;
  return { kind: 'schedule-list', ...(typeof archived === 'number' ? { archived } : {}) };
}

/** `--wait` as milliseconds: bare (commander's `true`, or the tool's "true") means the default. */
function waitOf(opts: Record<string, unknown>): number | undefined {
  if (opts.wait === true) return DEFAULT_RUN_WAIT_MS;
  return typeof opts.wait === 'number' ? opts.wait : undefined;
}

/** The CLI spelling of a commander key, for a sentence that names the flag the caller typed. */
function flagName(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/** `sessions <action> [arg]` → one IpcAction, refusing flags that do not belong to the action. */
function buildSessionsRead(args: string[], opts: Record<string, unknown>, num: (key: string) => number | undefined): IpcAction {
  if (args.length > 2) throw new Error('sessions read takes one conversation id');
  const session = pos(args, 1, 'session');
  const reply = sessionsReply(session, opts);
  if (reply) return reply;
  const filters = readFilters(opts);
  const around = num('around');
  const limit = num('limit');
  assertLimit(limit, 500, 'sessions read');
  if (filters.tail !== undefined && limit !== undefined) {
    throw new Error('--tail and --limit both select the newest messages; use one');
  }
  if (around !== undefined && (anyReadFilter(filters) || limit !== undefined)) {
    throw new Error('--around reads a window of its own; drop it to use --role/--turn/--turns/--since/--grep/--tail/--limit');
  }
  // `--full` is accepted and does nothing: a read is already whole (its only cut is the
  // library's 200k answer budget). It exists here because it exists on task-read, and the two
  // commands are typed from the same memory.
  return {
    kind: 'sessions-read',
    session,
    around,
    window: num('window'),
    ...(limit !== undefined ? { limit } : {}),
    ...filters,
  };
}

function buildSessions(p: string[], opts: Record<string, unknown>): IpcAction {
  // An omitted optional positional reaches this from commander as `undefined` — `sessions list`
  // is `['list', undefined]`. Every check below is about values the caller gave, not about the
  // slots a parser filled, so the array is narrowed first. (2.31.0 checked `p.length` and made
  // `sessions list` refuse itself.)
  const args = p.filter((v): v is string => typeof v === 'string');
  const action = pos(args, 0, 'action').toLowerCase();
  // The library is every conversation the gateway has carried, so there is no target to name.
  if (str(opts.channel) !== undefined) {
    throw new Error('sessions searches every conversation; --channel does not apply');
  }
  const num = (key: string): number | undefined => (typeof opts[key] === 'number' ? (opts[key] as number) : undefined);
  const refuse = (allowed: readonly string[]): void => {
    const all = ['agent', 'days', 'limit', 'before', 'tools', 'around', 'window', 'role', 'turn', 'turns', 'since', 'grep', 'tail', 'full', 'reply'];
    const stray = all.find((k) => !allowed.includes(k) && opts[k] !== undefined);
    if (stray) throw new Error(`--${stray} does not apply to \`sessions ${action}\``);
  };
  switch (action) {
    case 'search': {
      refuse(['agent', 'days', 'limit', 'tools']);
      // A quoted phrase arrives as one argument; joining keeps several (from a caller that
      // passes them) as the phrase the person typed.
      const query = args.slice(1).join(' ').trim();
      if (!query) throw new Error('sessions search needs a word to look for');
      assertLimit(num('limit'), 100, 'sessions search');
      return {
        kind: 'sessions-search',
        query,
        agent: str(opts.agent),
        days: num('days'),
        limit: num('limit'),
        ...(opts.tools === true ? { tools: true } : {}),
      };
    }
    case 'read': {
      refuse(['around', 'window', 'role', 'turn', 'turns', 'since', 'grep', 'tail', 'limit', 'full', 'reply']);
      return buildSessionsRead(args, opts, num);
    }
    case 'list':
    case 'ls': {
      refuse(['days', 'limit', 'before']);
      if (args.length > 1) throw new Error('sessions list takes no arguments');
      assertLimit(num('limit'), 200, 'sessions list');
      return {
        kind: 'sessions-list',
        days: num('days'),
        limit: num('limit'),
        ...(num('before') !== undefined ? { before: num('before') } : {}),
      };
    }
    case 'send': {
      refuse([]);
      const session = args[1];
      if (!session) throw new Error('sessions send needs <session> <text>');
      const text = args.slice(2).join(' ');
      if (!text.trim()) throw new Error('sessions send needs non-empty <text>');
      return { kind: 'sessions-send', session, text };
    }
    default:
      throw new Error(`unknown sessions action "${action}"; use search <words> | read <session> | list | send <session> <text>`);
  }
}

/**
 * `iterate …`. Only the shape is checked here: which words there are, whose they are and what the
 * text must hold is core/iterate-hand-in.ts's to say (parseHandIn, refusalOf), the same for a command and
 * for a block at the end of a reply.
 */
function readIterateListOpts(action: string, opts: Record<string, unknown>): { id?: string; each?: true } {
  const id = str(opts.id);
  const each = opts.each === true;
  if (id !== undefined && !ITERATE_ID_ACTIONS.has(action)) throw new Error('--id is for `iterate add`, `move`, `decline`, `pause`, `accept`, `refuse`, `back`, `skip`, `go`, `after`, `when`, `routine` or `verify`');
  if (id !== undefined && !ITERATE_WORD.test(id)) throw new Error('invalid iteration id; `iterate list` shows them');
  if (each && action !== 'add') throw new Error('--each is for `iterate add`');
  return { ...(id ? { id } : {}), ...(each ? { each: true as const } : {}) };
}

function buildIterate(p: string[], opts: Record<string, unknown>): IpcAction {
  refuseChannel('iterate', opts);
  const args = p.filter((v): v is string => typeof v === 'string');
  const action = pos(args, 0, 'action').toLowerCase();
  if (opts.all && action !== 'records') throw new Error('--all is for `iterate records`');
  const listOpts = readIterateListOpts(action, opts);
  const asked = buildAsked(action, args.slice(1), opts);
  if (asked) return asked;
  const panelOp = buildIterateOp(action, args.slice(1), opts, listOpts.id);
  if (panelOp) return panelOp;
  const handIn = buildHandIn(action, args.slice(1), listOpts);
  if (handIn) return handIn;
  switch (action) {
    case 'list':
    case 'ls':
      if (args.length > 1) throw new Error('iterate list takes no arguments; `iterate show <id>` is one iteration');
      return { kind: 'iterate-list' };
    case 'show':
      if (args.length > 2) throw new Error('iterate show takes one iteration id, or none for the one this conversation belongs to');
      return { kind: 'iterate-show', ...(args[1] ? { id: args[1] } : {}) };
    case 'page':
      return buildIteratePage(args.slice(1));
    case 'records':
      return buildIterateRecords(args.slice(1), opts.all === true);
    case 'jobs':
      return buildIterateJobs(args.slice(1));
    default:
      if (ITERATE_PERSONS.test(action)) {
        throw new Error(
          `there is no \`iterate ${action}\`: only the person can take a job or turn it down, set a time or a routine, say of one job whether it is checked, change the direction, clear a conversation, end or delete it, on its web page. ` +
            'What an agent can do when they ask for it: `iterate set` changes the settings, `iterate new`, `start` and `resume` set one up, start it and go on with it'
        );
      }
      throw new Error(
        `unknown iterate action "${action}"; use next [n] <text> | ask <text> | none <text> | decline [n] <text> | add <text> | move <n> first|last|before <m> | pause [text] | done <text> | unneeded <text> | verdict pass|redo|drop <text> | page [id | text] | records [id] [n] | jobs [id] [n] | list | show [id] | set [id] <options> | new <dir> [options] | start [id] | resume [id] | accept <n…> | refuse <n> <reason> | back <n> <text> | skip [n] [reason] | go [n] | after | when <n> <time>|now | routine add|edit|drop|list | verify <n> on|off`
      );
  }
}

/** What an agent may take for a command, and only the person can do (security invariant 6). As core/iterate-hand-in.ts has them, which no import reaches from here. */
const ITERATE_PERSONS = /^(?:restart|continue|unpause|take|merge|reject|settings?|edit|rules|delete|remove|rm|end|stop|clear|create|direction|routines|at|time|hours|look|schedule|cron|check|uncheck)$/;

/** The settings by what they are called; what each may be is core/iterate-typed.ts's to say, the same as for the page. */
const ITERATE_SETTINGS: ReadonlyArray<readonly [name: keyof IterateTyped, value: string, description: string]> = [
  ['name', '<name>', 'what it is called'],
  ['main', '<agent[,model[,effort]]>', 'who picks the jobs and talks with the person, or default'],
  ['worker', '<agent[,model[,effort]]>', 'who does a job, or default'],
  ['reviewer', '<agent[,model[,effort]]>', 'who checks it, or default'],
  ['look', '<when>', 'when the main agent looks for jobs by itself: always (whenever hardly any is left), never, or a cron time such as "0 9 * * *"'],
  ['look-max', '<n>', 'at most so many jobs of its own finding: a day with --look always (1 to 50), lined up after each time with a cron time (1 to 20); none for no limit'],
  ['hours', '<from-to [days]>', 'work only then, such as 22:00-07:00 or "22:00-07:00 mon-fri"; always for around the clock'],
  ['lines', '<n>', 'jobs done at a time: 1, 2 or 3'],
  ['verify', '<which>', 'jobs another agent checks before they go in: all, some (the main agent may leave out simple ones) or none; none waits for the person\'s tap (routine add/edit: how to verify the job; - reads stdin)'],
  ['merge', '<what>', 'what goes in without the person taking it: ask (nothing), all (in place only: the next job begins at once), docs (documentation), or files and directories by commas, such as src,test (these and documentation). A directory called docs is docs/'],
  ['only', '<places>', 'the only files and directories a job may change, by commas; "" for the whole project'],
  ['work-rules', '<text>', 'what every job has to keep to; - reads stdin'],
  ['check-rules', '<text>', 'what every check has to do; - reads stdin'],
  ['setup', '<command>', 'installs what the project needs, before each job, check and merge; waits for the person\'s tap'],
  ['checks', '<commands>', 'the project\'s own checks (types, lint, tests), one command a line, run before anything goes in; - reads stdin; waits for the person\'s tap'],
  ['after', '<command>', 'run once what the person took is in, such as a deployment; - reads stdin; waits for the person\'s tap'],
  ['after-auto', '<on|off>', 'run that command also when something goes in by itself; waits for the person\'s tap'],
  ['card-at', '<HH:MM>', 'when the daily summary is posted'],
  ['quota-floor', '<percent>', 'wait while an agent has less of its quota left than this, 0 to 90; 0 never waits'],
  ['daily-tokens', '<n|none>', 'max tokens per calendar day; none for no limit (requires delegation.confirm: false)'],
];
/** `--look-max` as commander has it. */
const optionKey = (name: string): string => name.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
const typedOption = ([name, value, description]: (typeof ITERATE_SETTINGS)[number]): ReverseOption => ({ flags: `--${name} ${value}`, description: `set/new: ${description}` });
const ITERATE_LONG: ReadonlyArray<keyof IterateTyped> = ['work-rules', 'check-rules', 'setup', 'checks', 'after'];

function buildNew([dir, ...more]: string[], typed: IterateTyped, host: string | undefined, direction: string | undefined, inPlace: boolean): IpcAction {
  if (!dir?.trim() || more.length) throw new Error('iterate new takes the project\'s directory, absolute on its machine: `iterate new /srv/app --direction "…"`');
  return { kind: 'iterate-new', dir: dir.trim(), ...(host !== undefined ? { host } : {}), ...(direction !== undefined ? { direction } : {}), ...(inPlace ? { inPlace: true } : {}), typed };
}

/** What the person asked for, or undefined for another action. Whether it is done at once, waits for them or is refused is daemon/iterate-asked.ts's to say (security invariant 6). */
function buildAsked(action: string, args: string[], opts: Record<string, unknown>): IpcAction | undefined {
  const routineOnly = ['cron', 'what', 'done', 'touches', 'check', 'enabled'].filter((name) => opts[name] !== undefined);
  if (action !== 'routine' && routineOnly.length) {
    throw new Error(`--${routineOnly[0]} does not apply to \`iterate ${action}\`; it goes with \`iterate routine add\` or \`iterate routine edit\``);
  }
  const typed = Object.fromEntries(ITERATE_SETTINGS.flatMap(([name]) => (typeof opts[optionKey(name)] === 'string' ? [[name, opts[optionKey(name)]]] : []))) as IterateTyped;
  const given = [...Object.keys(typed), ...['host', 'direction'].filter((name) => opts[name] !== undefined), ...(opts.inPlace ? ['in-place'] : [])];
  const refuse = (names: readonly string[], why: string): void => {
    if (names.length) throw new Error(`--${names[0]} ${why}`);
  };
  if (action === 'new') return buildNew(args, typed, str(opts.host), str(opts.direction), opts.inPlace === true);
  const setOnly = action === 'routine' ? given.filter((name) => name !== 'verify') : given;
  if (action !== 'set') refuse(setOnly, `does not apply to \`iterate ${action}\`; it goes with \`iterate set\` or \`iterate new\``);
  if (action !== 'set' && action !== 'start' && action !== 'resume') return undefined;
  const [id, ...more] = args;
  if (more.length || (id !== undefined && !ITERATE_WORD.test(id))) {
    throw new Error(`iterate ${action} takes an iteration's id${action === 'set' ? ', and what changes as options: `iterate set a1b2c3 --lines 2`' : ''}; \`iterate list\` shows them`);
  }
  if (action !== 'set') return { kind: `iterate-${action}`, ...(id !== undefined ? { id } : {}) };
  refuse(given.filter((name) => name === 'host'), 'is for `iterate new`: an iteration stays on the machine of its project');
  refuse(given.filter((name) => name === 'in-place'), 'is for `iterate new`: where the jobs of an iteration are done stays as it is');
  refuse(given.filter((name) => name === 'direction'), 'is for `iterate new`: the direction of one that is there only the person changes, on its web page');
  if (!given.length) throw new Error('iterate set needs what is to change, such as `iterate set a1b2c3 --lines 2`; `fleetherd help iterate set` lists all there is');
  return { kind: 'iterate-set', ...(id !== undefined ? { id } : {}), typed };
}

/** Actions that accept `--id <id>` from outside an iteration's own topic. */
const ITERATE_ID_ACTIONS: ReadonlySet<string> = new Set(['add', 'move', 'decline', 'pause', 'accept', 'refuse', 'back', 'skip', 'go', 'after', 'when', 'routine', 'verify']);

function parseJobNumber(raw: string, usage: string): number {
  if (!JOB_NUMBER.test(raw)) throw new Error(usage);
  const n = Number(raw.replace('#', ''));
  if (!Number.isInteger(n) || n <= 0) throw new Error(usage);
  return n;
}

type IterateOpPayload = Extract<IpcAction, { kind: 'iterate-op' }>['op'];

function parseItemWithText(args: string[], usage: string): { item: number; text: string } {
  if (args.length < 2) throw new Error(usage);
  const item = parseJobNumber(args[0]!, usage);
  const text = oneText(args.slice(1)).trim();
  if (!text) throw new Error(usage);
  return { item, text };
}

function parseSkipOp(args: string[]): IterateOpPayload {
  const usage = 'iterate skip takes an optional job number and optional reason: `iterate skip [12] ["<reason>"] [--id <id>]`';
  if (!args.length) return { op: 'skip' };
  if (JOB_NUMBER.test(args[0]!)) {
    const item = parseJobNumber(args[0]!, usage);
    const reason = oneText(args.slice(1)).trim();
    return { op: 'skip', item, ...(reason ? { reason } : {}) };
  }
  const reason = oneText(args).trim();
  return { op: 'skip', ...(reason ? { reason } : {}) };
}

function parseRoutineToggle(raw: string | undefined, flag: string, allowDefault: boolean): boolean | null | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'on') return true;
  if (v === 'off') return false;
  if (allowDefault && (v === '' || v === 'default')) return null;
  throw new Error(`--${flag} takes ${allowDefault ? 'on, off or default' : 'on or off'}`);
}

function parseRoutineTouches(raw: string | undefined): string[] | null | undefined {
  if (raw === undefined) return undefined;
  const list = raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  return list.length ? list : null;
}

function parseRoutineAdd(args: string[], opts: Record<string, unknown>): IterateOpPayload {
  if (args.length) throw new Error('iterate routine add takes options (--cron, --what, --verify), not positional arguments');
  const cron = str(opts.cron)?.trim();
  const what = str(opts.what)?.trim();
  const verify = str(opts.verify)?.trim();
  if (!cron || !what || !verify) throw new Error('iterate routine add needs --cron <expr>, --what <text> and --verify <text>');
  const done = str(opts.done)?.trim();
  const touches = parseRoutineTouches(typeof opts.touches === 'string' ? opts.touches : undefined);
  const check = parseRoutineToggle(typeof opts.check === 'string' ? opts.check : undefined, 'check', true);
  const enabled = parseRoutineToggle(typeof opts.enabled === 'string' ? opts.enabled : undefined, 'enabled', false);
  return {
    op: 'routine',
    cron,
    what,
    verify,
    ...(done ? { done } : {}),
    ...(touches ? { touches } : {}),
    ...(typeof check === 'boolean' ? { check } : {}),
    ...(enabled === false ? { off: true } : {}),
  };
}

function readNonEmptyOpt(opts: Record<string, unknown>, key: string): string | undefined {
  if (typeof opts[key] !== 'string') return undefined;
  const trimmed = opts[key].trim();
  if (!trimmed) throw new Error('--cron, --what and --verify cannot be empty');
  return trimmed;
}

function parseRoutineEdit(args: string[], opts: Record<string, unknown>): IterateOpPayload {
  const [rid, ...more] = args;
  if (!rid || more.length || !ITERATE_WORD.test(rid)) throw new Error('iterate routine edit takes a routine id and options to change: `iterate routine edit <rid> --cron "..."`');
  const patch: Record<string, unknown> = {
    cron: readNonEmptyOpt(opts, 'cron'),
    what: readNonEmptyOpt(opts, 'what'),
    verify: readNonEmptyOpt(opts, 'verify'),
    done: typeof opts.done === 'string' ? (opts.done.trim() || null) : undefined,
    touches: parseRoutineTouches(typeof opts.touches === 'string' ? opts.touches : undefined),
    check: parseRoutineToggle(typeof opts.check === 'string' ? opts.check : undefined, 'check', true),
  };
  const enabled = parseRoutineToggle(typeof opts.enabled === 'string' ? opts.enabled : undefined, 'enabled', false);
  if (enabled !== undefined) patch.off = !enabled;
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (!entries.length) {
    throw new Error('iterate routine edit needs at least one option to change (--cron, --what, --verify, --done, --touches, --check or --enabled)');
  }
  return { op: 'routineEdit', id: rid, ...Object.fromEntries(entries) } as IterateOpPayload;
}

function parseRoutineOp(args: string[], opts: Record<string, unknown>): IterateOpPayload {
  const usage = 'iterate routine takes add | edit <rid> | drop <rid> | list';
  const [sub = '', ...rest] = args;
  const verb = sub.toLowerCase();
  const routineOpts = ['cron', 'what', 'verify', 'done', 'touches', 'check', 'enabled'].filter((k) => opts[k] !== undefined);
  if (verb === 'list' || verb === 'ls') {
    if (rest.length || routineOpts.length) throw new Error('iterate routine list takes no arguments (only optional --id <id>)');
    return { op: 'routineList' };
  }
  if (verb === 'drop') {
    if (rest.length !== 1 || !ITERATE_WORD.test(rest[0]!) || routineOpts.length) throw new Error('iterate routine drop takes one routine id: `iterate routine drop <rid> [--id <id>]`');
    return { op: 'routineDrop', id: rest[0]! };
  }
  if (verb === 'add') return parseRoutineAdd(rest, opts);
  if (verb === 'edit') return parseRoutineEdit(rest, opts);
  throw new Error(usage);
}

function parseAcceptOp(args: string[]): IterateOpPayload {
  const usage = 'iterate accept takes one or more job numbers: `iterate accept 1 2 [--id <id>]`';
  if (!args.length) throw new Error(usage);
  const items = [...new Set(args.map((a) => parseJobNumber(a, usage)))];
  if (items.length > 100) throw new Error('iterate accept takes at most 100 job numbers at once');
  return { op: 'accept', items };
}

function parseWhenOp(args: string[]): IterateOpPayload {
  const usage = 'iterate when takes a job number and a time (or now): `iterate when 12 "+2h" [--id <id>]` or `iterate when 12 now [--id <id>]`';
  if (args.length < 2) throw new Error(usage);
  const item = parseJobNumber(args[0]!, usage);
  const raw = args.slice(1).join(' ').trim();
  if (!raw) throw new Error(usage);
  return { op: 'when', item, at: /^now$/i.test(raw) ? null : raw };
}

function parseVerifyOp(args: string[]): IterateOpPayload {
  const usage = 'iterate verify takes a job number and on|off: `iterate verify 12 on [--id <id>]` or `iterate verify 12 off [--id <id>]`';
  if (args.length !== 2) throw new Error(usage);
  const item = parseJobNumber(args[0]!, usage);
  const mode = args[1]!.toLowerCase();
  if (mode !== 'on' && mode !== 'off') throw new Error(usage);
  return { op: 'verify', item, need: mode === 'on' };
}

/** Panel operations (`accept`, `refuse`, `back`, `skip`, `go`, `after`, `when`, `routine`, `verify`), gated in daemon/iterate-asked.ts. */
function buildIterateOp(action: string, args: string[], opts: Record<string, unknown>, id?: string): IpcAction | undefined {
  const wrap = (op: IterateOpPayload): IpcAction => ({ kind: 'iterate-op', ...(id ? { id } : {}), op });
  switch (action) {
    case 'accept':
      return wrap(parseAcceptOp(args));
    case 'refuse': {
      const { item, text } = parseItemWithText(args, 'iterate refuse takes a job number and a reason: `iterate refuse 12 "<reason>" [--id <id>]`');
      return wrap({ op: 'refuse', item, reason: text });
    }
    case 'back': {
      const { item, text } = parseItemWithText(args, 'iterate back takes a job number and rework instructions: `iterate back 12 "<text>" [--id <id>]`');
      return wrap({ op: 'back', item, text });
    }
    case 'skip':
      return wrap(parseSkipOp(args));
    case 'go': {
      const usage = 'iterate go takes at most one job number: `iterate go [12] [--id <id>]`';
      if (args.length > 1) throw new Error(usage);
      return wrap(args.length ? { op: 'go', item: parseJobNumber(args[0]!, usage) } : { op: 'go' });
    }
    case 'after':
      if (args.length) throw new Error('iterate after takes no arguments: `iterate after [--id <id>]`');
      return wrap({ op: 'after' });
    case 'when':
      return wrap(parseWhenOp(args));
    case 'verify':
      return wrap(parseVerifyOp(args));
    case 'routine':
      return wrap(parseRoutineOp(args, opts));
    default:
      return undefined;
  }
}

/** What an agent of an iteration hands in, or undefined for another action. */
function buildHandIn(action: string, args: string[], extra: { id?: string; each?: true } = {}): IpcAction | undefined {
  const onStdin = (typed: string): string => `write it on stdin (\`fleetherd iterate ${typed} - <<'EOF'\`) or quote it as the last argument`;
  const meta = { ...(extra.id ? { id: extra.id } : {}), ...(extra.each ? { each: true as const } : {}) };
  const withText = (words: string[], text: string): IpcAction => {
    if (!text.trim()) throw new Error(`iterate ${words.join(' ')} needs its text: ${onStdin(words.join(' '))}`);
    return { kind: 'iterate-hand-in', words, text, ...meta };
  };
  switch (action) {
    case 'next':
    case 'decline':
      return buildAimed(action, args, withText);
    case 'ask':
    case 'none':
    case 'add':
    case 'done':
    case 'unneeded':
      return withText([action], oneText(args));
    case 'pause':
      return { kind: 'iterate-hand-in', words: [action], text: oneText(args), ...meta };
    case 'move':
      return buildMove(args, meta);
    case 'verdict':
      return buildVerdict(args, onStdin('verdict pass'));
    default:
      return undefined;
  }
}

/** What was typed on the line, and a last argument of several lines, which goes under it. */
function lineAndText(args: readonly string[]): { line: string; text: string } {
  const last = args.at(-1) ?? '';
  return last.includes('\n') ? { line: args.slice(0, -1).join(' '), text: last } : { line: args.join(' '), text: '' };
}

function oneText(args: readonly string[]): string {
  const { line, text } = lineAndText(args);
  return [line, text].filter(Boolean).join('\n');
}

/** A job's number as it is typed: at most five digits, where an iteration's id has six characters. */
const JOB_NUMBER = /^#?\d{1,5}$/;
/** The same, however an agent writes it, before a text on the same line: as core/iterate-hand-in.ts has it, which no import reaches from here. */
const ENTRY = /^[(（[【]?(?:(?:第|no\.?|job)\s*)?#?(\d{1,5})\s?(?:号|条|件)?[)）\]】]?(?:[:：,，、。.]+(?!\d)\s*|\s+|$)([\s\S]*)$/i;
const LINE_CHARS = 400;

/** One that may name a job. Whether what is typed before a text of several lines does is said where a block is read too; of a single line the number is taken off here. */
function buildAimed(action: string, args: string[], withText: (words: string[], text: string) => IpcAction): IpcAction {
  const { line, text } = lineAndText(args);
  const [first = '', second = ''] = args;
  if (line.length > LINE_CHARS && text) throw new Error(`iterate ${action} takes a job's number on its line; the text goes on stdin whole`);
  if (line && text) return withText([action, line], text);
  // A lone word before a quoted text stands where the number goes: what it is not is said there.
  if (args.length === 2 && /^[#\w.+-]{1,40}$/.test(first) && /\s/.test(second.trim())) return withText([action, first], second);
  // One argument with spaces in it was quoted, and is text.
  const rest = /\s/.test(first) ? undefined : ENTRY.exec(line)?.[2];
  return rest === undefined ? withText([action], line || text) : withText([action, line.slice(0, line.length - rest.length).trim()], rest);
}

/** Where to is read with the number, in one place for the command and a block. */
function buildMove(args: string[], meta: { id?: string } = {}): IpcAction {
  const usage = 'iterate move takes a job\'s number and where to: `move 12 first`, `move 12 last` or `iterate move 12 before 7`';
  if (args.length < 2 || args.length > 3 || args.some((a) => !a.trim())) throw new Error(usage);
  return { kind: 'iterate-hand-in', words: ['move', ...args.map((a) => a.slice(0, 40))], text: '', ...meta };
}

function buildVerdict([word = '', ...rest]: string[], how: string): IpcAction {
  const text = oneText(rest);
  if (!word.trim() || !text.trim()) throw new Error(`iterate verdict takes pass, redo or drop, then the reason: ${how}`);
  return { kind: 'iterate-hand-in', words: ['verdict', word.slice(0, 40)], text };
}

/** A single word is an iteration's id, never a page: `iterate page <id>` must not write the id over the caller's own. */
const ITERATE_WORD = /^[\w-]{1,40}$/;

function buildIteratePage(args: string[]): IpcAction {
  const [first] = args;
  if (first === undefined) return { kind: 'iterate-page' };
  if (!ITERATE_WORD.test(first)) return { kind: 'iterate-page-write', text: args.join(' ') };
  if (args.length > 1) {
    throw new Error('iterate page takes an iteration\'s id, to read its page, or the whole new text of your own: on stdin (`fleetherd iterate page - <<\'EOF\'`) or quoted as one argument');
  }
  return { kind: 'iterate-page', id: first };
}

function buildIterateJobs(args: string[]): IpcAction {
  const jobs = args.filter((a) => JOB_NUMBER.test(a));
  const ids = args.filter((a) => !jobs.includes(a));
  if (jobs.length > 1 || ids.length > 1 || ids.some((id) => !ITERATE_WORD.test(id))) {
    throw new Error('iterate jobs takes an iteration\'s id and a job\'s number, either or both: `jobs`, `jobs 12`, `jobs <id> 12`');
  }
  const n = Number(jobs[0]?.replace('#', ''));
  return { kind: 'iterate-jobs', ...(ids[0] ? { id: ids[0] } : {}), ...(n ? { n } : {}) };
}

/** An id has six characters, one of a job's number is at most five. */
function buildIterateRecords(args: string[], all: boolean): IpcAction {
  const usage = 'iterate records takes an iteration\'s id and a job\'s number, either or both: `records`, `records 12`, `records <id> 12`';
  const jobs = args.filter((a) => /^#?r?\d{1,5}$/i.test(a));
  const ids = args.filter((a) => !jobs.includes(a));
  if (jobs.length > 1 || ids.length > 1 || ids.some((id) => !ITERATE_WORD.test(id))) throw new Error(usage);
  if (all && jobs.length) throw new Error('--all lists every job; leave it out to see one');
  const [job] = jobs;
  return {
    kind: 'iterate-records',
    ...(ids[0] ? { id: ids[0] } : {}),
    ...(job ? { job: job.replace('#', '').toLowerCase() } : {}),
    ...(all ? { all } : {}),
  };
}

/**
 * A row bound above the schema's own maximum is refused here, in the words of the command.
 *
 * The IPC boundary would answer `malformed action: action.limit Number must be less than or equal
 * to 200` — an internal path, naming a number the caller never typed. Agents hit it four times in
 * a week with `--limit 300` / `--limit 500`, then lost the error to their own `grep`.
 */
function assertLimit(limit: number | undefined, max: number, command: string): void {
  if (limit !== undefined && limit > max) {
    throw new Error(`--limit is at most ${max} for ${command}, got ${limit}`);
  }
}

/**
 * `task-read`: the shared read filters plus the two things only it has — the last finished reply,
 * and the per-message text cuts (`--full`, its own `--tail`).
 *
 * `--reply` selects a turn by itself, so it stands alone: a filter beside it would name a different
 * selection, and `--tail`/`--limit` would cut the one text it promises whole. `--full` is the
 * exception — it is already true of a reply, so it is accepted and ignored.
 */
function buildTaskRead(positionals: string[], opts: Record<string, unknown>): IpcAction {
  refuseChannel('task-read', opts);
  const topic = pos(positionals, 0, 'topic');
  if (opts.reply === true) {
    // `--full` is accepted and ignored: the reply is already whole, and agents type the two
    // together (one was refused for it on 2026-11-13). The other flags would select or cut a
    // different answer.
    const stray = ['limit', 'tail', 'role', 'turn', 'turns', 'since', 'grep'].find(
      (key) => opts[key] !== undefined
    );
    if (stray) throw new Error(`--reply reads one turn's whole reply; --${stray} does not apply`);
    return { kind: 'task-read', topic, reply: true };
  }
  // The filters are readFilters' own, not a second copy — but task-read's `--tail` is the last
  // lines of each message, so it is not passed in: readFilters would take it for the row count
  // that only `sessions read --role tool` uses.
  const filters = readFilters({
    role: opts.role,
    turn: opts.turn,
    turns: opts.turns,
    since: opts.since,
    grep: opts.grep,
  });
  const limit = typeof opts.limit === 'number' ? opts.limit : undefined;
  const tail = typeof opts.tail === 'number' ? opts.tail : undefined;
  if (tail !== undefined && (tail < 1 || tail > 500)) {
    throw new Error(`--tail must be between 1 and 500, got ${tail}`);
  }
  return {
    kind: 'task-read',
    topic,
    limit,
    full: opts.full === true ? true : undefined,
    tail,
    ...(filters.role !== undefined ? { role: filters.role } : {}),
    ...(filters.turn !== undefined ? { turn: filters.turn } : {}),
    ...(filters.turns !== undefined ? { turns: filters.turns } : {}),
    ...(filters.since !== undefined ? { since: filters.since } : {}),
    ...(filters.grep !== undefined ? { grep: filters.grep } : {}),
  };
}

type SkillsAction = Extract<IpcAction, { kind: 'skills' }>;

function skillsCreate(name: string, opts: Record<string, unknown>): SkillsAction {
  const description = str(opts.description);
  if (!description) throw new Error('skills create needs --description "<when to use it>"');
  const category = str(opts.category);
  return {
    kind: 'skills',
    action: 'create',
    name,
    description,
    ...(str(opts.body) !== undefined ? { body: str(opts.body) } : {}),
    ...(category !== undefined ? { category } : {}),
  };
}

function skillsPatch(name: string, opts: Record<string, unknown>): SkillsAction {
  const version = str(opts.version);
  const content = str(opts.content);
  const replace = replacementsOf(opts.replace);
  if (!version) throw new Error('skills patch needs --version: the version `skills show` printed');
  if (content !== undefined && replace !== undefined) {
    throw new Error('skills patch takes --content (the whole SKILL.md) or --replace (edits to it), not both');
  }
  if (replace !== undefined) return { kind: 'skills', action: 'patch', name, version, replace };
  if (content === undefined) {
    throw new Error('skills patch needs --content <the full SKILL.md>, or --replace <old> <new> to change part of it');
  }
  return { kind: 'skills', action: 'patch', name, version, content };
}

const BLOCK_SEARCH = /^<{7} SEARCH\s*$/;
const BLOCK_DIVIDER = /^={7}\s*$/;
const BLOCK_REPLACE = /^>{7} REPLACE\s*$/;

/**
 * `--replace` as the edits the daemon applies. The CLI gives commander's variadic list: pairs of
 * `<old> <new>` (the flag repeatable), or one value holding SEARCH/REPLACE blocks — what `--replace -`
 * reads from stdin, and what the external `skills` tool passes as its one string. Blocks are the way
 * for text a shell argument cannot carry: commander takes an argument beginning with `-` (a markdown
 * list item) for an option.
 */
export function replacementsOf(value: unknown): SkillReplacement[] | undefined {
  if (value === undefined) return undefined;
  const values = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : typeof value === 'string' ? [value] : [];
  let pairs: SkillReplacement[];
  if (values.length === 1) pairs = parseReplaceBlocks(values[0]!);
  else if (values.length >= 2 && values.length % 2 === 0) {
    pairs = [];
    for (let i = 0; i < values.length; i += 2) pairs.push({ old: values[i]!, new: values[i + 1]! });
  } else {
    throw new Error(`--replace takes <old> <new> pairs; got ${values.length} value(s)`);
  }
  if (pairs.length > SKILL_REPLACE_MAX) throw new Error(`--replace takes at most ${SKILL_REPLACE_MAX} edits at once, got ${pairs.length}`);
  const empty = pairs.findIndex((p) => p.old === '');
  if (empty >= 0) throw new Error(`--replace edit ${empty + 1} has no text to find`);
  return pairs;
}

/**
 * SEARCH/REPLACE blocks, the shape coding agents already write edits in:
 * `<<<<<<< SEARCH`, the text to find, `=======`, its replacement, `>>>>>>> REPLACE`. Anything but
 * blank lines outside a block is refused rather than dropped: it is most likely an edit whose
 * markers were mistyped.
 */
function parseReplaceBlocks(text: string): SkillReplacement[] {
  const usage =
    '--replace takes <old> <new>, or SEARCH/REPLACE blocks (`<<<<<<< SEARCH`, the text, `=======`, the new text, `>>>>>>> REPLACE`; `--replace -` reads them from stdin)';
  const pairs: SkillReplacement[] = [];
  let state: 'outside' | 'search' | 'replace' = 'outside';
  let search: string[] = [];
  let replace: string[] = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (state === 'outside') {
      if (BLOCK_SEARCH.test(line)) {
        state = 'search';
        search = [];
      } else if (line.trim() !== '') {
        throw new Error(`${usage}; line ${i + 1} is outside any block: ${JSON.stringify(line.slice(0, 60))}`);
      }
    } else if (state === 'search') {
      if (BLOCK_DIVIDER.test(line)) {
        state = 'replace';
        replace = [];
      } else search.push(line);
    } else if (BLOCK_REPLACE.test(line)) {
      pairs.push({ old: search.join('\n'), new: replace.join('\n') });
      state = 'outside';
    } else replace.push(line);
  }
  if (state !== 'outside') throw new Error(`${usage}; the last block is not closed with ${state === 'search' ? '=======' : '>>>>>>> REPLACE'}`);
  if (pairs.length === 0) throw new Error(usage);
  return pairs;
}

function skillsWriteFile(name: string, file: string, opts: Record<string, unknown>): SkillsAction {
  const content = str(opts.content);
  if (content === undefined) throw new Error('skills write-file needs --content');
  return { kind: 'skills', action: 'write-file', name, file, content };
}

/** `skills <action> …`: one IpcAction. The store validates every rule; this only maps the words. */
/** The `skills` actions that only read; undefined for the others. */
function buildSkillsRead(action: string, p: string[], opts: Record<string, unknown>): IpcAction | undefined {
  switch (action) {
    case 'list':
    case 'categories':
      return { kind: 'skills', action };
    case 'search': {
      // The rest of the line is the query, so `fleetherd skills search deploy check` needs no quotes.
      const query = p.slice(1).join(' ').trim();
      if (!query) throw new Error('skills search needs what you are looking for, in a few words');
      return { kind: 'skills', action, query };
    }
    case 'show':
      if (!p[1]) throw new Error('skills show needs a <name>');
      return {
        kind: 'skills',
        action,
        name: p[1],
        ...(p[2] ? { file: p[2] } : {}),
        ...(opts.again ? { again: true } : {}),
        ...(opts.raw ? { raw: true } : {}),
      };
    default:
      return undefined;
  }
}

function buildSkills(p: string[], opts: Record<string, unknown>): IpcAction {
  if (str(opts.channel) !== undefined) throw new Error('skills are the whole gateway\'s; --channel does not apply');
  const action = pos(p, 0, 'action').toLowerCase();
  const read = buildSkillsRead(action, p, opts);
  if (read) return read;
  const need = (i: number, name: string): string => {
    const value = p[i];
    if (!value) throw new Error(`skills ${action} needs a <${name}>`);
    return value;
  };
  switch (action) {
    case 'create':
      return skillsCreate(need(1, 'name'), opts);
    case 'patch':
      return skillsPatch(need(1, 'name'), opts);
    case 'write-file':
      return skillsWriteFile(need(1, 'name'), need(2, 'file'), opts);
    case 'remove-file':
      return { kind: 'skills', action, name: need(1, 'name'), file: need(2, 'file') };
    case 'category': {
      const category = p[2] ?? str(opts.category);
      return { kind: 'skills', action, name: need(1, 'name'), ...(category !== undefined ? { category } : {}) };
    }
    case 'revert':
      return { kind: 'skills', action, name: need(1, 'name'), id: need(2, 'id') };
    case 'archive':
    case 'restore':
    case 'pin':
    case 'unpin':
    case 'history':
      return { kind: 'skills', action, name: need(1, 'name') };
    default:
      throw new Error(`unknown skills action "${action}"; use list | search | categories | show | create | patch | write-file | remove-file | category | archive | restore | pin | unpin | history | revert`);
  }
}

export const REVERSE_COMMANDS: ReverseCommandSpec[] = [
  {
    usage: 'send-message <text>',
    topic: 'messages',
    description: 'Send a message to the current session',
    options: [],
    stdin: [{ kind: 'positional', index: 0, label: '<text>' }],
    build: (p, opts) => ({ kind: 'send-message', text: pos(p, 0, 'text'), channelId: str(opts.channel) }),
  },
  {
    usage: 'reply <messageId> <text>',
    topic: 'messages',
    description: 'Reply to a specific message',
    options: [],
    stdin: [{ kind: 'positional', index: 1, label: '<text>' }],
    build: (p, opts) => ({
      kind: 'reply',
      messageId: pos(p, 0, 'messageId'),
      text: pos(p, 1, 'text'),
      channelId: str(opts.channel),
    }),
  },
  {
    usage: 'edit-message <messageId> <text>',
    topic: 'messages',
    description: 'Edit the text of a message you sent earlier (e.g. update a progress/status message)',
    options: [],
    stdin: [{ kind: 'positional', index: 1, label: '<text>' }],
    build: (p, opts) => ({
      kind: 'edit-message',
      messageId: pos(p, 0, 'messageId'),
      text: pos(p, 1, 'text'),
      channelId: str(opts.channel),
    }),
  },
  {
    usage: 'send-file <path>',
    topic: 'files',
    description: 'Send a file to the current session',
    options: [
      { flags: '-n, --name <name>', description: 'filename shown to the user (default: the file\'s own)' },
      { flags: '--caption <caption>', description: 'text shown with the file' },
    ],
    build: (p, opts) => ({
      kind: 'send-file',
      path: pos(p, 0, 'path'),
      name: str(opts.name),
      caption: str(opts.caption),
      channelId: str(opts.channel),
    }),
  },
  {
    usage: 'fetch-file <link>',
    topic: 'files',
    channel: false,
    description:
      'Fetch a file the web UI shows in this conversation (an f/<id> link, the page URL, or the bare id) onto your machine, and print where it went',
    options: [{ flags: '-o, --out <path>', description: 'where to write it: a new file, or an existing directory (default: the attachments directory)' }],
    build: (p, opts) => {
      if (str(opts.channel) !== undefined) {
        throw new Error('fetch-file reads files shown in this conversation (or a sub-task it opened); --channel does not apply');
      }
      const raw = pos(p, 0, 'link');
      const file = publishedFileToken(raw);
      if (!file) throw new Error(`fetch-file takes a web UI file link (…/f/<32 hex characters>) or its id, got ${JSON.stringify(raw)}`);
      return { kind: 'fetch-file', file, out: str(opts.out) };
    },
  },
  {
    usage: 'react <messageId> <emoji>',
    topic: 'messages',
    description: 'Add an emoji reaction to a message',
    options: [],
    build: (p, opts) => ({
      kind: 'react',
      messageId: pos(p, 0, 'messageId'),
      emoji: pos(p, 1, 'emoji'),
      channelId: str(opts.channel),
    }),
  },
  {
    usage: 'delete <messageId>',
    topic: 'messages',
    description: 'Delete a message',
    options: [],
    build: (p, opts) => ({ kind: 'delete', messageId: pos(p, 0, 'messageId'), channelId: str(opts.channel) }),
  },
  {
    usage: 'fetch-messages',
    topic: 'history',
    channel: 'read',
    description: 'Fetch channel message history (TOON table written to stdout for the agent to read)',
    options: [
      { flags: '-l, --limit <n>', description: 'number of messages', parse: intArg('--limit') },
      { flags: '--before <messageId>' },
      {
        flags: '-f, --fields <list>',
        description: `comma-separated columns (default ${DEFAULT_FETCH_FIELDS.join(',')}; available ${ALLOWED_FETCH_FIELDS.join(',')})`,
        parse: fieldsArg,
      },
    ],
    build: (_positionals, opts) => ({
      kind: 'fetch-messages',
      channelId: str(opts.channel),
      limit: typeof opts.limit === 'number' ? opts.limit : undefined,
      before: str(opts.before),
      fields: Array.isArray(opts.fields) ? (opts.fields as string[]) : undefined,
    }),
  },
  {
    usage: 'create-thread <messageId> <name>',
    topic: 'threads',
    description: 'Create a thread from a specific message',
    options: [],
    build: (p, opts) => ({
      kind: 'create-thread',
      messageId: pos(p, 0, 'messageId'),
      name: pos(p, 1, 'name'),
      channelId: str(opts.channel),
    }),
  },
  {
    usage: 'ask <prompt>',
    topic: 'ask',
    description: 'Ask a clarifying question (blocking: sends a message with buttons and waits for the user to choose, returning the chosen label text to stdout)',
    options: [
      // -o is repeatable: one button per label, collected into an array.
      { flags: '-o, --option <label>', description: 'an available option (repeatable)', parse: collect },
      { flags: '--timeout <ms>', description: `wait timeout in milliseconds (default ${DEFAULT_ASK_TIMEOUT_MS})`, parse: intArg('--timeout') },
    ],
    build: (p, opts) => ({
      kind: 'ask',
      prompt: pos(p, 0, 'prompt'),
      options: Array.isArray(opts.option) ? (opts.option as string[]) : [],
      timeoutMs: typeof opts.timeout === 'number' ? opts.timeout : undefined,
      channelId: str(opts.channel),
    }),
  },
  {
    usage: 'voice-log',
    topic: 'voice',
    channel: false,
    description:
      "List this conversation's recent voice-message transcripts: what the user said, what was sent on, and the saved audio file (TOON table on stdout)",
    options: [{ flags: '-l, --limit <n>', description: 'number of transcripts (default 10)', parse: intArg('--limit') }],
    build: (_positionals, opts) => {
      // The log is keyed by conversation and read for the caller's own; there is no other channel
      // to point it at, so a --channel is refused rather than silently ignored.
      if (str(opts.channel) !== undefined) {
        throw new Error("voice-log reads this conversation's own transcripts; --channel does not apply");
      }
      return { kind: 'voice-log', limit: typeof opts.limit === 'number' ? opts.limit : undefined };
    },
    // Nothing tells an agent up front that some messages were spoken, and nothing should: a
    // confirmed transcript reaches it as the user's own typed words — the user read and approved
    // them — so saying so would only invite second-guessing text that has already been checked.
    // The command is for the rare turn where a message reads like a mishearing.
  },
  {
    usage: 'channels',
    topic: 'channels',
    channel: false,
    description:
      'List the chats and topics this gateway can post to, with the ids --channel accepts (TOON table on stdout)',
    options: [
      { flags: '-p, --platform <instance>', description: 'only this platform instance (e.g. tg, web)' },
      { flags: '-q, --query <text>', description: 'filter by id, title or agent' },
      {
        flags: '-l, --limit <n>',
        description: `number of topics (default ${DEFAULT_CHANNEL_LIMIT}, most recent first)`,
        parse: intArg('--limit'),
      },
    ],
    build: (_positionals, opts) => {
      // Lists places rather than acting in one, so a target would mean nothing — refused, not ignored.
      if (str(opts.channel) !== undefined) {
        throw new Error('channels lists places to post to; --channel does not apply');
      }
      return {
        kind: 'list-channels',
        platform: str(opts.platform),
        query: str(opts.query),
        limit: typeof opts.limit === 'number' ? opts.limit : undefined,
      };
    },
  },
  {
    usage: 'sessions <action> [arg] [text]',
    topic: 'sessions',
    channel: false,
    description:
      'The gateway\'s library of past conversations: search "<words>" [--agent] [--days] [--limit] [--tools] | read <session> [--around <message>] [--window] | read <session> [filters] | list [--days] [--limit] [--before] | send <session> <text>',
    stdin: [{ kind: 'positional', index: 2, label: '<text>', actions: ['send'] }],
    options: [
      { flags: '-a, --agent <id>', description: 'search: only conversations answered by this agent' },
      { flags: '-d, --days <n>', description: 'search/list: only the last n days', parse: intArg('--days') },
      {
        flags: '-l, --limit <n>',
        description: 'search/list: how many rows (search default 10, list 30) | read: the newest n messages (with --since: the first n after it)',
        parse: intArg('--limit'),
      },
      { flags: '--before <session>', description: 'list: continue after this conversation id (the last row of a full page)', parse: sessionArg('--before') },
      { flags: '--tools', description: 'search: include tool calls (commands, edits and their arguments); left out by default' },
      { flags: '--around <message>', description: 'read: a message id from a search hit, to read around', parse: idArg('--around') },
      { flags: '--window <n>', description: 'read: messages on each side of --around (default 10)', parse: intArg('--window') },
      { flags: '--full', description: 'read: accepted for task-read\'s sake; a read is already whole' },
      { flags: '--reply', description: 'read: the reply of the last turn that ended normally and said something — the same as --turn done --role agent' },
      // Shared with task-read, which has no actions; here they are read's, and say so.
      ...READ_FILTER_OPTIONS.map((o) => ({ ...o, description: `read: ${o.description ?? ''}` })),
      SESSIONS_READ_TAIL,
    ],
    build: buildSessions,
  },
  {
    usage: 'schedule <action> [id]',
    topic: 'schedule',
    description:
      'Scheduled tasks kept by the gateway (they survive restarts): background --bash <command> (run it now, wake me when it ends) | add | list | show <id> | log <id> [--run <n>] | edit <id> [options] | pause <id> | resume <id> | run <id> [--wait] | rm <id> | fail "<why>" (inside a scheduled run)',
    stdin: [{ kind: 'option', key: 'prompt', flag: '--prompt', actions: ['add', 'edit'] }],
    options: [
      {
        flags: '--cron <expr>',
        description: 'add/edit: recurring, 5-field cron, e.g. "0 8 * * *"; several expressions separated by ; — the task runs at the next one',
      },
      { flags: '--at <time>', description: 'add/edit: once — +30m, +2h, 08:00, "2026-10-01 08:00", or ISO with a zone' },
      { flags: '--tz <zone>', description: "add/edit: IANA zone for --cron/--at (default: the gateway's; edit keeps the task's)" },
      { flags: '--prompt <text>', description: 'add/edit: the text an agent runs (on edit, turns a --bash task into a prompt task)' },
      { flags: '--bash <command>', description: 'add/edit/background: the gateway runs this with bash and posts the output (on edit, turns a prompt task into a bash task)' },
      { flags: '--session <mode>', description: 'add/edit: fixed = a turn in this conversation, 24h max (add\'s default for --prompt) | new = a fresh session each run (add\'s default for --bash without --wake or --channel) | daily = one session a day: the first run opens a topic, later runs that day join it' },
      { flags: '--agent <id>', description: "add/edit: who runs --prompt (default: this conversation's agent; edit keeps the task's)" },
      {
        flags: '--model <id>',
        description:
          "add/edit: model for a --session new or daily task, one `fleetherd task-agents <agent>` lists for that agent (default: the agent's configured model)",
      },
      { flags: '--name <name>', description: 'add/edit/background: short name for lists and cards' },
      { flags: '--tag <a,b>', description: 'add/edit/background: labels for the task list, comma-separated (max 5, 24 chars each, letters/digits/- _ . /); edit replaces the whole set, --tag "" clears it' },
      {
        flags: '--priority <n>',
        description: "add/edit/background: an integer, default 0; the web UI lists a higher one's sessions first and folds those below its threshold",
        parse: intArg('--priority'),
      },
      { flags: '--cwd <dir>', description: 'add/edit/background: working directory for --bash, --session new or --session daily' },
      {
        flags: '--host <id>',
        description:
          'add/edit/background: the machine --cwd is on (a hosts: id, or gateway), for a task whose agent runs there; with no --cwd the task starts in that machine\'s own directory. Without it a --cwd is read as this machine\'s. For --bash, the machine that runs it; gateway only from an agent that runs on the gateway\'s machine',
      },
      { flags: '--timeout <duration>', description: 'add/edit/background: --bash time limit with a unit (ms, s, m, h), e.g. 90s, 10m, 1h (default 10m, background 1h; max 6h)', parse: durationArg },
      {
        flags: '--notify <rule>',
        description: 'add/edit: --bash only — which runs to tell the person of: always (default), never (silent), nonempty, zero, nonzero, or exit codes e.g. 1,2; the web UI keeps the others quietly, other chats get nothing of them',
      },
      {
        flags: '--notify-channel <ids>',
        description: 'add/edit: extra channels to fan out output to (comma-separated ids from `fleetherd channels`; pass "" on edit to clear)',
      },
      {
        flags: '--wake',
        description: 'add/edit: --bash only — wake an agent with the output tail on matching runs (fixed: 24h max; new/daily: long-lived with --agent/--model)',
      },
      {
        flags: '--wake-on <rule>',
        description:
          'add/edit: which --bash runs wake the agent — any (default with --wake), zero, nonzero, nonempty, or exit codes e.g. 1,2; off disables waking on edit',
      },
      {
        flags: '--wake-max <n>',
        description: 'add/edit: max times a waking --bash task may wake the agent before ending (fixed default 3, new/daily unlimited when omitted, max 100)',
        parse: intArg('--wake-max'),
      },
      {
        flags: '--wake-prompt <text>',
        description: 'add/edit/background: --bash wake instruction appended after the command output when waking the agent',
      },
      {
        flags: '--keep-context <why>',
        description:
          'add/edit: --prompt with --session fixed only — why it has to run in its conversation although it comes long after the last run (at most 200 characters); without it such a task is refused',
        cliOnly: true,
      },
      {
        flags: '--iterate <id>',
        description:
          "add/edit: send each run's result to an open iteration's list (none to disconnect); requires delegation.confirm: false",
      },
      {
        flags: '--wait [duration]',
        description: `run only: wait for the run to end and print its result (default ${DEFAULT_RUN_WAIT_MS / 60_000}m, at most ${MAX_RUN_WAIT_MS / 60_000}h)`,
        parse: waitArg,
      },
      {
        flags: '--run <n>',
        description: 'log only: 1-based run index from newest (default 1 = latest)',
        parse: intArg('--run'),
      },
      {
        flags: '--archived [n]',
        description: `list only: the newest n tasks archived a day after they ended, instead of the list (default ${DEFAULT_ARCHIVED_ROWS})`,
        parse: archivedArg,
      },
    ],
    build: buildSchedule,
  },
  {
    usage: 'task-agents [agent]',
    topic: 'tasks',
    channel: false,
    description:
      'The agents a sub-task can go to: the machine each runs on (here=true: yours), its model, and the project directories it can start in. With an agent: that one in full — its models, its settings and their values, its permission level, and how busy it is (it is started to ask)',
    options: [],
    build: (positionals, opts) => {
      refuseChannel('task-agents', opts);
      return { kind: 'task-agents', ...(positionals[0] ? { agent: positionals[0] } : {}) };
    },
  },
  {
    usage: 'tasks',
    topic: 'tasks',
    channel: false,
    description:
      'The sub-agent topics this conversation opened, most recent first: agent, directory, stage (review = its turn ended, answer | failed | retrying | working | idle), one line, and while one works the tool it is running, its step count, elapsed time and context',
    options: [{ flags: '-l, --limit <n>', description: 'how many (default 30)', parse: intArg('--limit') }],
    build: (_positionals, opts) => {
      refuseChannel('tasks', opts);
      return { kind: 'task-list', limit: typeof opts.limit === 'number' ? opts.limit : undefined };
    },
  },
  {
    usage: 'task-new <text>',
    topic: 'tasks',
    channel: false,
    description: 'Propose a sub-task: <text> for one agent, in a topic of its own — started once the person confirms, or at once when confirmation is off',
    stdin: [
      { kind: 'positional', index: 0, label: '<text>' },
      { kind: 'option', key: 'review', flag: '--review' },
    ],
    options: [
      { flags: '--agent <id>', description: "who does the work: an id from task-agents (default: this conversation's agent)" },
      {
        flags: '--cwd <dir>',
        description:
          "where it starts, on the machine that runs it: a directory name from task-agents, or an absolute path such as a git worktree there (default: the agent's own root)",
      },
      { flags: '--title <title>', description: 'the topic’s name (default: named from <text>)' },
      { flags: '--model <id>', description: "the model it runs on, from that agent's /model list (default: the agent's configured model)" },
      {
        flags: '--option <k=v[,k=v]>',
        description: "the agent's own settings, e.g. account=alice@example.com — ids and values it offers (repeatable; default: the agent's own)",
        parse: taskOptionsArg,
      },
      {
        flags: '--review-by <id>',
        description:
          'an agent on the same machine that reviews the work on its own, in the same directory, whenever one of its turns ends with new commits (see `fleetherd help tasks`)',
      },
      {
        flags: '--review <text>',
        description: 'with --review-by: the reviewer\'s whole task — what to check; it must ask for `fleetherd task-verdict pass|nits|changes` at the end',
      },
      {
        flags: '--rounds <n>',
        description: 'with --review-by: how many times the review may send the work back on its own (default 3)',
        parse: intArg('--rounds'),
      },
      {
        flags: '--worktree [name]',
        description:
          'create <repo>/.worktrees/<name> on a new branch from HEAD when the part starts (default <name>: slug of --title)',
      },
    ],
    build: (positionals, opts) => {
      refuseChannel('task-new', opts);
      const reviewBy = str(opts.reviewBy);
      const review = str(opts.review);
      // Caught here as well as in the daemon, so the agent learns it before a card goes up.
      if ((reviewBy === undefined) !== (review === undefined)) {
        throw new Error('--review-by and --review go together: who reviews, and the whole of what it checks');
      }
      if (opts.rounds !== undefined && reviewBy === undefined) throw new Error('--rounds applies only with --review-by');
      let worktree: true | string | undefined;
      if (opts.worktree === true) {
        worktree = true;
      } else if (typeof opts.worktree === 'string') {
        const trimmed = opts.worktree.trim();
        if (!trimmed) throw new Error('--worktree name cannot be empty');
        worktree = trimmed;
      }
      return {
        kind: 'task-new',
        agent: str(opts.agent),
        text: pos(positionals, 0, 'text'),
        cwd: str(opts.cwd),
        title: str(opts.title),
        model: str(opts.model),
        options: opts.option as Record<string, string> | undefined,
        reviewBy,
        review,
        rounds: typeof opts.rounds === 'number' ? opts.rounds : undefined,
        ...(worktree !== undefined ? { worktree } : {}),
      };
    },
  },
  {
    usage: 'task-verdict <verdict>',
    topic: 'tasks',
    channel: false,
    description:
      'For a reviewer the gateway started (task-new --review-by): pass | nits | changes — what is done with the reply this turn ends on',
    options: [],
    build: (positionals, opts) => {
      refuseChannel('task-verdict', opts);
      const verdict = pos(positionals, 0, 'verdict');
      if (verdict !== 'pass' && verdict !== 'nits' && verdict !== 'changes') {
        throw new Error(`task-verdict takes pass, nits or changes, not "${verdict}"`);
      }
      return { kind: 'task-verdict', verdict };
    },
  },
  {
    usage: 'task-send <topic> <text>',
    topic: 'tasks',
    channel: false,
    description:
      "Send <text> to one of this conversation's sub-agents: into its turn when the harness takes input mid-turn, else as its next turn",
    stdin: [{ kind: 'positional', index: 1, label: '<text>' }],
    options: [
      {
        flags: '--interrupt',
        description: 'stop the turn it is running first, then send this as its next one (the only way to redirect a harness with no mid-turn input, such as agy)',
      },
      {
        flags: '--forward <topic>',
        description:
          "attach that topic's last normally-ended reply, whole, under a heading that names it — for passing a review verdict to the agent that must act on it",
      },
    ],
    build: (positionals, opts) => {
      refuseChannel('task-send', opts);
      return {
        kind: 'task-send',
        topic: pos(positionals, 0, 'topic'),
        text: pos(positionals, 1, 'text'),
        interrupt: opts.interrupt === true ? true : undefined,
        forward: str(opts.forward),
      };
    },
  },
  {
    usage: 'task-read <topic>',
    topic: 'tasks',
    channel: false,
    description:
      'A sub-agent topic from the conversation library: its messages, oldest first, cut at 1500 characters each; --full raises the cut, --tail shows the end of each, --reply the last finished reply whole, and the read filters select rows as they do for `sessions read`',
    options: [
      { flags: '-l, --limit <n>', description: 'how many messages (default 10)', parse: intArg('--limit') },
      { flags: '--full', description: 'up to 20000 characters per message, 80000 in all (the whole command list, not just its start); with --turn, that turn whole — up to the library\'s 200000' },
      { flags: '--tail <n>', description: 'the last n lines of each message — what it is doing now, without the earlier ones', parse: intArg('--tail') },
      {
        flags: '--reply',
        description: 'the reply of the last turn that ended normally and said something, whole (stands alone: it selects the turn itself)',
      },
      ...READ_FILTER_OPTIONS,
    ],
    build: buildTaskRead,
  },
  {
    usage: 'task-status <topic>',
    topic: 'tasks',
    channel: false,
    description:
      'One sub-agent topic in detail: stage, current tool, step, elapsed, context and cost, plus the last three tool calls and its last reply',
    options: [],
    build: (positionals, opts) => {
      refuseChannel('task-status', opts);
      return { kind: 'task-status', topic: pos(positionals, 0, 'topic') };
    },
  },
  {
    usage: 'task-stop <topic>',
    topic: 'tasks',
    channel: false,
    description: "Stop what one of this conversation's sub-agents is doing; its topic and context stay",
    options: [],
    build: (positionals, opts) => {
      refuseChannel('task-stop', opts);
      return { kind: 'task-stop', topic: pos(positionals, 0, 'topic') };
    },
  },
  {
    usage: 'iterate <action> [args...]',
    topic: 'iterate',
    channel: false,
    description:
      'An iteration, the loop that improves one project job by job: next [n] <text> | ask <text> | none <text> | decline [n] <text> [--id <id>] | add <text> [--id <id>] [--each] | move <n> (first | last | before <m>) [--id <id>] | pause [text] [--id <id>] | done <text> | unneeded <text> | verdict (pass | redo | drop) <text> | page [id] | page <text> | records [id] [n] [--all] | jobs [id] [n] | list | show [id] | set [id] [options] | new <dir> [options] | start [id] | resume [id] | accept <n…> [--id <id>] | refuse <n> <reason> [--id <id>] | back <n> <text> [--id <id>] | skip [n] [reason] [--id <id>] | go [n] [--id <id>] | after [--id <id>] | when <n> (<time> | now) [--id <id>] | routine (add | edit <rid> | drop <rid> | list) [--id <id>] | verify <n> (on | off) [--id <id>]',
    stdin: [
      { kind: 'positional', index: 1, label: '<text>', actions: ['next', 'ask', 'none', 'decline', 'add', 'pause', 'done', 'unneeded', 'page', 'skip'] },
      { kind: 'positional', index: 2, label: '<text>', actions: ['next', 'decline', 'verdict', 'refuse', 'back', 'skip'] },
      ...[...ITERATE_LONG, 'direction'].map((name) => ({ kind: 'option' as const, key: optionKey(name), flag: `--${name}`, actions: name === 'direction' ? ['new'] : ['set', 'new'] })),
      ...(['what', 'done', 'verify'] as const).map((name) => ({ kind: 'option' as const, key: name, flag: `--${name}`, actions: ['routine'] })),
    ],
    options: [
      { flags: '--id <id>', description: 'add/move/decline/pause/accept/refuse/back/skip/go/after/when/routine/verify: act on this iteration from outside its topic (`iterate list` shows ids)' },
      { flags: '--each', description: 'add: add each non-empty line as its own job' },
      { flags: '--all', description: 'records: every job, not only the latest 50' },
      { flags: '--host <id>', description: 'new: the machine the project is on, gateway for the gateway\'s own (default: the one your agent runs on)' },
      { flags: '--in-place', description: 'new: do the jobs in the directory itself, which need not be a git repository: no copies, no commits, nothing to merge; waits for the person\'s tap' },
      { flags: '--direction <text>', description: 'new: what it is to work towards, at most 8000 characters; - reads stdin (default: its main agent drafts it)' },
      { flags: '--cron <expr>', description: 'routine: 5-field cron expression (or semicolon-separated expressions)' },
      { flags: '--what <text>', description: 'routine: what the routine job does; - reads stdin' },
      { flags: '--done <text>', description: 'routine: what counts as done ("" clears on edit); - reads stdin' },
      { flags: '--touches <places>', description: 'routine: comma-separated files or directories the job touches ("" clears on edit)' },
      { flags: '--check <on|off|default>', description: 'routine: whether its jobs are checked (on, off, or default to follow iteration setting)' },
      { flags: '--enabled <on|off>', description: 'routine: enable (on) or pause (off) the routine' },
      ...ITERATE_SETTINGS.map(typedOption),
    ],
    build: buildIterate,
  },
  {
    usage: 'pods',
    topic: 'pods',
    channel: false,
    description: 'The machines agents run on: address, agents (and where they were read from), whether in the ssh mesh, the last read; and the authorized_keys line for a new one',
    options: [],
    build: (_positionals, opts) => {
      refuseChannel('pods', opts);
      return { kind: 'pod-list' };
    },
  },
  {
    usage: 'pod-add <name> <ssh>',
    topic: 'pods',
    channel: false,
    description: 'Add a machine: <name> for its agents (<id>@<name>), <ssh> as user@address[:port]; prints what was found there',
    options: [{ flags: '--host-key <line>', description: "the machine's public host key line, read on the machine (required)" }],
    build: (positionals, opts) => {
      refuseChannel('pod-add', opts);
      const hostKey = str(opts.hostKey);
      if (!hostKey) throw new Error('pod-add needs --host-key "<type> <base64>", read on the machine itself (e.g. /etc/ssh/ssh_host_ed25519_key.pub)');
      return { kind: 'pod-add', name: pos(positionals, 0, 'name'), ssh: pos(positionals, 1, 'ssh'), hostKey };
    },
  },
  {
    usage: 'pod-remove <name>',
    topic: 'pods',
    channel: false,
    description: 'Remove a machine and its agents from the gateway (the machine itself is not touched)',
    options: [],
    build: (positionals, opts) => {
      refuseChannel('pod-remove', opts);
      return { kind: 'pod-remove', name: pos(positionals, 0, 'name') };
    },
  },
  {
    usage: 'skills <action> [name] [file]',
    topic: 'skills',
    channel: false,
    description:
      'The skills the gateway keeps for every agent: search <what you need> | show <name> [file] | list | categories | create <name> --description … [--category …] | category <name> [group] | patch <name> --version … (--content … | --replace <old> <new>) | write-file | remove-file | archive | restore | pin | unpin | history | revert <name> <id>',
    stdin: [
      { kind: 'option', key: 'body', flag: '--body', actions: ['create'] },
      { kind: 'option', key: 'content', flag: '--content', actions: ['patch', 'write-file'] },
      { kind: 'option', key: 'replace', flag: '--replace', actions: ['patch'] },
    ],
    options: [
      { flags: '--again', description: 'show: read it whole even if this conversation already read this version' },
      {
        flags: '--raw',
        description: 'show: print only the file on stdout (the header goes to stderr), always whole, and not counted as read by this conversation',
      },
      { flags: '--description <text>', description: 'create: one line on when to use the skill (required)' },
      { flags: '--body <markdown>', description: 'create: the SKILL.md body' },
      { flags: '--category <name>', description: 'create / category: custom group name (omit or empty on category to clear)' },
      { flags: '--version <version>', description: 'patch: the version `show` printed (required; the write is refused if it changed)' },
      { flags: '--content <text>', description: 'patch / write-file: the file content (patch: the whole SKILL.md, or use --replace)' },
      {
        flags: '--replace <old_new...>',
        description:
          'patch: change part of SKILL.md instead of sending it whole — SEARCH/REPLACE blocks (`<<<<<<< SEARCH`, the old text, `=======`, the new text, `>>>>>>> REPLACE`; `--replace -` reads them from stdin), or on a command line <old> <new> pairs (repeatable); each old text must occur exactly once',
      },
    ],
    build: buildSkills,
  },
  {
    usage: 'reload',
    topic: 'config',
    channel: false,
    description: 'Apply an edited config.yaml (and its .env) to the running gateway, without a restart; prints what changed',
    options: [],
    build: (_positionals, opts) => {
      // About the whole deployment, like `channels`: a target would mean nothing.
      if (str(opts.channel) !== undefined) throw new Error('reload applies to the whole gateway; --channel does not apply');
      return { kind: 'reload-config' };
    },
  },
  {
    usage: 'plugin-actions [plugin]',
    topic: 'plugins',
    channel: false,
    description: 'List the actions of running gateway plugins that this conversation may call, with the JSON params each takes',
    options: [],
    build: (positionals, opts) => {
      if (str(opts.channel) !== undefined) throw new Error('plugin-actions lists what this session may call; --channel does not apply');
      if (positionals.length > 1) throw new Error('plugin-actions takes at most 1 argument: [plugin]');
      const plugin = positionals[0]?.trim();
      return plugin ? { kind: 'plugin-actions', plugin } : { kind: 'plugin-actions' };
    },
  },
  {
    usage: 'plugin-call <plugin> <action> [json]',
    topic: 'plugins',
    channel: false,
    description: 'Call a session action declared by an enabled gateway plugin; [json] is an optional JSON object (or `-` to read up to 64 KiB from stdin)',
    stdin: [
      {
        kind: 'positional',
        index: 2,
        label: '<json>',
        maxBytes: PLUGIN_CALL_MAX_PARAMS_BYTES,
        oversizeExitCode: PLUGIN_CALL_EXIT_CODES.invalid_params,
      },
    ],
    options: [],
    build: (positionals, opts) => {
      if (str(opts.channel) !== undefined) {
        throw new CliExitError(PLUGIN_CALL_EXIT_CODES.invalid_params, 'plugin-call uses the current session identity; --channel does not apply');
      }
      if (positionals.length > 3) {
        throw new CliExitError(PLUGIN_CALL_EXIT_CODES.invalid_params, 'plugin-call takes at most 3 arguments: <plugin> <action> [json]');
      }
      const plugin = positionals[0]?.trim() ?? '';
      const action = positionals[1]?.trim() ?? '';
      if (!plugin) throw new CliExitError(PLUGIN_CALL_EXIT_CODES.invalid_params, 'plugin-call requires <plugin>');
      if (!action) throw new CliExitError(PLUGIN_CALL_EXIT_CODES.invalid_params, 'plugin-call requires <action>');
      const rawJson = positionals[2];
      if (rawJson === undefined) {
        return { kind: 'plugin-call', plugin, action };
      }
      if (Buffer.byteLength(rawJson, 'utf8') > PLUGIN_CALL_MAX_PARAMS_BYTES) {
        throw new CliExitError(
          PLUGIN_CALL_EXIT_CODES.invalid_params,
          `plugin-call params exceed the ${PLUGIN_CALL_MAX_PARAMS_BYTES} byte limit`
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new CliExitError(PLUGIN_CALL_EXIT_CODES.invalid_params, `plugin-call [json] must be valid JSON: ${msg}`);
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new CliExitError(PLUGIN_CALL_EXIT_CODES.invalid_params, 'plugin-call [json] must be a JSON object');
      }
      return { kind: 'plugin-call', plugin, action, params: parsed as Record<string, unknown> };
    },
  },
  {
    usage: 'plugins <op> [args...]',
    topic: 'plugins',
    channel: false,
    description: 'List, enable, disable, configure settings, or manage behavioral instructions of gateway plugins from chat',
    options: [
      { flags: '--unset <keys>', description: 'Comma-separated setting keys to unset (with `set`)' },
      { flags: '--revision <n>', description: 'Expected settings revision for optimistic concurrency (with `set`)' },
      { flags: '--reason <text>', description: 'Reason for an instruction proposal, apply, reject, or rollback' },
      { flags: '--base-version <n>', description: 'Expected active instruction version (with `instructions ... propose`)' },
      { flags: '--ttl-ms <ms>', description: 'Proposal expiry in milliseconds (with `instructions ... propose`)' },
      { flags: '--status <status>', description: 'Filter proposals by status (pending|applied|rejected|expired|superseded)' },
      { flags: '--confirm', description: 'Confirm applying or rolling back behavioral instructions after user approval' },
    ],
    stdin: [
      { kind: 'positional', index: 3, label: '<content>', actions: ['instructions'], maxBytes: 64 * 1024 },
    ],
    build: (positionals, opts) => buildPluginManageAction(positionals, opts),
  },
];

function parseOptionalNonNegInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} must be a non-negative integer`);
  return n;
}

function buildPluginSetAction(plugin: string, rawJson: string | undefined, opts: Record<string, unknown>): IpcAction {
  let values: Record<string, unknown> | undefined;
  if (rawJson !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(`plugins set <json> must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('plugins set <json> must be a JSON object');
    }
    values = parsed as Record<string, unknown>;
  }
  const rawUnset = str(opts.unset);
  const unset = rawUnset ? rawUnset.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  if (!values && (!unset || unset.length === 0)) {
    throw new Error('plugins set requires <json> or --unset <keys>');
  }
  const expectedRevision = parseOptionalNonNegInt(str(opts.revision), '--revision');
  return {
    kind: 'plugin-manage',
    op: 'set',
    plugin,
    ...(values ? { values } : {}),
    ...(unset?.length ? { unset } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  };
}

function buildPluginInstructionsPropose(
  plugin: string,
  positionals: string[],
  opts: Record<string, unknown>,
  reason: string | undefined
): IpcAction {
  const content = positionals[3];
  if (content === undefined) throw new Error('plugins instructions <plugin> propose requires <content> (or `-` for stdin)');
  if (!reason) throw new Error('plugins instructions propose requires --reason <text>');
  const baseVersion = parseOptionalNonNegInt(str(opts.baseVersion), '--base-version');
  const ttlRaw = str(opts.ttlMs);
  const ttlMs = ttlRaw !== undefined ? Number(ttlRaw) : undefined;
  if (ttlMs !== undefined && (!Number.isInteger(ttlMs) || ttlMs <= 0)) {
    throw new Error('--ttl-ms must be a positive integer');
  }
  return {
    kind: 'plugin-manage',
    op: 'instructions',
    plugin,
    subop: 'propose',
    content,
    reason,
    ...(baseVersion !== undefined ? { baseVersion } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  };
}

function buildPluginInstructionsAction(
  plugin: string,
  positionals: string[],
  opts: Record<string, unknown>
): IpcAction {
  const subop = positionals[2]?.trim() ?? 'get';
  const reason = str(opts.reason);
  const confirm = opts.confirm === true;
  if (subop === 'get' || subop === 'versions') {
    return { kind: 'plugin-manage', op: 'instructions', plugin, subop };
  }
  if (subop === 'proposals') {
    const status = str(opts.status) as 'pending' | 'applied' | 'rejected' | 'expired' | 'superseded' | undefined;
    return { kind: 'plugin-manage', op: 'instructions', plugin, subop, ...(status ? { status } : {}) };
  }
  if (subop === 'propose') {
    return buildPluginInstructionsPropose(plugin, positionals, opts, reason);
  }
  if (subop === 'apply' || subop === 'reject') {
    const proposalId = positionals[3]?.trim();
    if (!proposalId) throw new Error(`plugins instructions ${subop} requires <proposalId>`);
    return {
      kind: 'plugin-manage',
      op: 'instructions',
      plugin,
      subop,
      proposalId,
      ...(reason ? { reason } : {}),
      ...(subop === 'apply' ? { confirm } : {}),
    };
  }
  if (subop === 'rollback') {
    const targetVersion = parseOptionalNonNegInt(positionals[3]?.trim(), '<version>');
    if (targetVersion === undefined) throw new Error('plugins instructions rollback requires <version>');
    return {
      kind: 'plugin-manage',
      op: 'instructions',
      plugin,
      subop,
      targetVersion,
      confirm,
      ...(reason ? { reason } : {}),
    };
  }
  throw new Error(`unknown instructions subcommand "${subop}" (expected get|propose|proposals|versions|apply|reject|rollback)`);
}

function buildPluginManageAction(positionals: string[], opts: Record<string, unknown>): IpcAction {
  if (str(opts.channel) !== undefined) {
    throw new Error('plugins manages gateway plugins; --channel does not apply');
  }
  const op = positionals[0]?.trim() ?? '';
  if (op === 'list') {
    if (positionals.length > 1) throw new Error('plugins list takes no extra arguments');
    return { kind: 'plugin-manage', op: 'list' };
  }
  const plugin = positionals[1]?.trim() ?? '';
  if (!plugin) throw new Error(`plugins ${op || '<op>'} requires <plugin>`);
  if (op === 'enable' || op === 'disable' || op === 'settings') {
    if (positionals.length > 2) throw new Error(`plugins ${op} takes only <plugin>`);
    return { kind: 'plugin-manage', op, plugin };
  }
  if (op === 'set') return buildPluginSetAction(plugin, positionals[2], opts);
  if (op === 'instructions') return buildPluginInstructionsAction(plugin, positionals, opts);
  throw new Error(`unknown plugins op "${op}" (expected list|enable|disable|settings|set|instructions)`);
}

/**
 * The commands an agent on a host the gateway reaches over ssh may run back here: the reverse
 * commands, the native-tools server, and help. Nothing else — the process on the other end is the
 * gateway, and `fleetherd start` or `setup` run by a remote agent would be that agent running the
 * gateway's own administration.
 *
 * Defined here, beside the catalog it is derived from, because two sides refuse with it: the gateway,
 * which turns away anything else a shim sends (daemon/remote-hosts.ts), and the full Node CLI on the
 * host itself, which refuses before forwarding (commands/remote-cli.ts). One list, so a command added
 * to REVERSE_COMMANDS is allowed by both.
 */
const BRIDGED = new Set([...REVERSE_COMMANDS.map((s) => s.usage.split(' ')[0]!), 'mcp', 'help', '--help', '-h', '--version', '-V']);

export function isBridgedCommand(argv: string[]): boolean {
  return argv.length > 0 && BRIDGED.has(argv[0]!);
}
