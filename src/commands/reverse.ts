import os from 'node:os';
import path from 'node:path';
import { encode } from '@toon-format/toon';
import { loadConfig, resolveSocketPath } from '../config/load.js';
import { callDaemon, clientTimeoutFor } from '../ipc/client.js';
import { DEFAULT_FETCH_FIELDS } from '../ipc/commands.js';
import { publishedFileToken } from '../ipc/protocol.js';
import type {
  FetchFileResult,
  IpcAction,
  IterateListResult,
  IterateShowResult,
  IterateTextResult,
  ListChannelsResult,
  PluginActionsResult,
  PluginCallResult,
  ScheduleListResult,
  ScheduleLogResult,
  ScheduleRunView,
  ScheduleTaskView,
  SessionListResult,
  SessionReadResult,
  SessionSearchResult,
  SessionSendResult,
  TaskActionResult,
  TaskAgentDetail,
  TaskAgentsResult,
  TaskListResult,
  TaskNewResult,
  TaskReadResult,
  TaskStatusResult,
  VoiceLogResult,
} from '../ipc/protocol.js';
import { DEFAULT_ASK_TIMEOUT_MS, MAX_ARCHIVED_ROWS, PLUGIN_CALL_EXIT_CODES } from '../ipc/protocol.js';
import type { InboundMessage } from '../types.js';
import { envOf } from '../legacy-name.js';

/**
 * Per-row content truncation for fetch-messages (AXI §3): keeps a history dump token-bounded.
 * 500 chars covers most chat turns while leaving a clear `…` + help marker when clipped.
 */
const CONTENT_LIMIT = 500;

/** Encode a plain JS value to TOON — the format of everything a reverse command prints. */
function toon(value: unknown): string {
  return encode(value);
}

/**
 * What a reverse command answers with: `stdout` is what the agent reads, `stderr` a note that must
 * not corrupt it (see `ask`). Returned rather than printed so the same answer reaches an agent that
 * ran the command in a shell and one that called it as a native tool (commands/mcp.ts).
 */
export interface ReverseOutput {
  stdout: string;
  stderr?: string;
  /** The command did not do what it was asked: a shell sees that in the exit code. */
  failed?: true;
  /** Explicit non-zero process exit code when a command defines distinct failure codes. */
  exitCode?: number;
}

/**
 * Normalize a user/agent-supplied path to absolute: expand a leading `~`, then
 * path.resolve against `base` — the agent's working directory. For a shell command that is this
 * process's CWD (the agent spawned it); for a tool call it is the session's directory, handed to the
 * MCP server by the daemon, because a harness starts its MCP servers wherever it likes. The daemon's
 * CWD may differ from both, and the path is later turned into a file:// URL — a relative path or `~`
 * would become a malformed/wrong address like `file://./x.png` on the daemon side, so we must
 * resolve to absolute here.
 */
function resolvePathArg(p: string, base: string, home: string): string {
  let expanded = p;
  if (p === '~') expanded = home;
  else if (p.startsWith('~/')) expanded = path.posix.join(home, p.slice(2));
  return path.resolve(base, expanded);
}

/**
 * Normalize the relative/`~` path in a send-file action to absolute (see resolvePathArg).
 * Other actions are returned unchanged.
 *
 * `home` is what `~` means. An agent on a remote host has its commands run on the gateway
 * (daemon/remote-hosts.ts), so there it is that host's home: a spawned CLI gets it as
 * FLEETHERD_REMOTE_HOME, and the native-tools server the daemon serves in-process is handed it.
 */
export function normalizeActionPaths(
  action: IpcAction,
  base = process.cwd(),
  home = envOf('REMOTE_HOME') || os.homedir()
): IpcAction {
  if (action.kind === 'send-file') {
    return { ...action, path: resolvePathArg(action.path, base, home) };
  }
  if (action.kind === 'fetch-file' && action.out !== undefined) {
    return { ...action, out: resolvePathArg(action.out, base, home) };
  }
  // Same reason: a schedule's --cwd is read by the daemon, whose own CWD is not the agent's.
  if ((action.kind === 'schedule-add' || action.kind === 'schedule-edit') && action.cwd !== undefined) {
    return { ...action, cwd: resolvePathArg(action.cwd, base, home) };
  }
  return action;
}

/**
 * Unified execution for reverse commands: connect back to the daemon. Reused by the
 * cli.ts subcommands. Reached when the agent runs `fleetherd send-file ./out.png` in a shell.
 *
 * This function is the AXI output boundary: the daemon speaks plain JSON over IPC, and we
 * convert it to token-efficient TOON on stdout here (errors included, so the agent can read them).
 */
export async function runReverse(rawAction: IpcAction): Promise<void> {
  // Every agent is handed its socket (agent-common.ts, remote-hosts.ts). Loading the config instead
  // would look for it under the agent's HOME, which a private agent's is not, and validate it there.
  const socket = envOf('SOCKET') || resolveSocketPath(loadConfig());

  // Resolve send-file paths to absolute here (CWD == agent CWD) to avoid the daemon building
  // file://./x.png (malformed) or a path relative to the daemon CWD (wrong). For an agent on a
  // remote host this process runs on the gateway, not in the agent's directory; the bridge passes
  // that directory as FLEETHERD_CWD (daemon/remote-hosts.ts).
  const action = normalizeActionPaths(rawAction, envOf('REMOTE_HOME') ? envOf('CWD') : undefined);

  // A blocking command needs a longer wait than the client's default: `ask` until the person
  // answers, `schedule add` until a model list is read, `reload` until the pods are. See
  // clientTimeoutFor.
  const resp = await callDaemon(socket, action, undefined, clientTimeoutFor(action));
  if (!resp.ok) {
    // AXI §6: errors go to stdout in the same structured format as data, with an actionable hint.
    console.log(toon(friendlyError(resp.error, socket)));
    process.exitCode = 1;
    return;
  }

  const out = renderResult(action, resp.data);
  console.log(out.stdout);
  if (out.stderr) console.error(out.stderr);
  if (out.exitCode !== undefined) process.exitCode = out.exitCode;
  else if (out.failed) process.exitCode = 1;
}

/**
 * Render a successful response as TOON, shaped per command (AXI §1/§2/§9).
 * `ask` is the one exception: its result is the user's chosen label, printed verbatim so
 * the agent can branch on it directly (an empty line means timeout/no-selection).
 */
function renderAsk(action: Extract<IpcAction, { kind: 'ask' }>, data: unknown): ReverseOutput {
  const chosen = (data as { chosen?: string | null } | undefined)?.chosen ?? null;
  // An empty stdout line is a legitimate answer shape, which makes it a poor way to learn that
  // nobody answered at all — the agent sees the same blank either way and reasonably concludes
  // the command is broken. Say so on stderr, where it cannot corrupt the label on stdout.
  if (chosen !== null) return { stdout: chosen };
  const waited = Math.round((action.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS) / 1000);
  return {
    stdout: '',
    stderr:
      `ask: no option was chosen within ${waited}s (the buttons have been withdrawn). ` +
      `The question was delivered — nobody clicked. Ask again in plain text, or retry with ` +
      `--timeout <ms> for longer.`,
  };
}

function renderPluginCall(data: unknown): ReverseOutput {
  const res = data as PluginCallResult;
  if (res.ok) {
    const text = typeof res.result === 'string' ? res.result : JSON.stringify(res.result ?? null);
    return { stdout: text };
  }
  const errObj: Record<string, unknown> = { error: res.error, code: res.code };
  if (res.rpcCode !== undefined) errObj.rpcCode = res.rpcCode;
  return {
    stdout: JSON.stringify(errObj),
    failed: true,
    exitCode: PLUGIN_CALL_EXIT_CODES[res.code] ?? 1,
  };
}

function renderPluginTools(data: unknown): ReverseOutput {
  const tools = (data as { tools?: unknown[] } | undefined)?.tools ?? [];
  return { stdout: JSON.stringify({ tools }) };
}

export function renderResult(action: IpcAction, data: unknown): ReverseOutput {
  // Commands whose answer depends only on the data, not on the options that asked for it.
  const tabular = DATA_PRINTERS[action.kind];
  if (tabular) return withOutcome({ stdout: tabular(data, action) }, action, data);
  switch (action.kind) {
    case 'skills':
      return renderSkills(action, data);
    case 'plugin-call':
      return renderPluginCall(data);
    case 'plugin-tools':
      return renderPluginTools(data);
    case 'ask':
      return renderAsk(action, data);
    case 'fetch-messages':
      return { stdout: renderFetchMessages(action, data) };
    case 'create-thread': {
      const threadId = (data as { threadId?: string } | undefined)?.threadId;
      // Contextual disclosure (AXI §9): the next step is almost always sending into the thread.
      return {
        stdout: toon({
          threadId: threadId ?? '',
          help: `Send into this thread by passing --channel ${threadId ?? '<threadId>'}.`,
        }),
      };
    }
    case 'send-message':
    case 'reply':
    case 'send-file': {
      // These return a MessageRef; surface messageId so the agent can react/reply/edit/delete it later.
      const messageId = (data as { messageId?: string } | undefined)?.messageId;
      return { stdout: toon(messageId ? { ok: true, messageId } : { ok: true }) };
    }
    default:
      // edit-message / react / delete return nothing actionable — a definitive ack is enough.
      return { stdout: toon({ ok: true }) };
  }
}

/**
 * Shape fetch-messages into a compact TOON table (AXI §1/§2/§3/§4/§5/§9):
 *  - minimal default schema (messageId,userId,content), widenable via --fields;
 *  - per-row content truncation with a count of how many were clipped;
 *  - attachment URLs rendered as a separate `attachments` table (a nested array would break the
 *    main tabular block) when requested, plus a hint when attachments exist but weren't requested;
 *  - a definitive empty state;
 *  - a `count` aggregate plus paging/widening hints when relevant.
 */
function renderFetchMessages(
  action: Extract<IpcAction, { kind: 'fetch-messages' }>,
  data: unknown
): string {
  const messages = (data as { messages?: InboundMessage[] } | undefined)?.messages ?? [];

  // AXI §5: state the zero explicitly so the agent doesn't re-run with different flags to verify.
  if (messages.length === 0) {
    return toon({ count: 0, note: 'no messages found in this channel' });
  }

  const requested = action.fields?.length ? action.fields : [...DEFAULT_FETCH_FIELDS];
  const wantAttachments = requested.includes('attachments');
  // `attachments` is rendered as its own table below, so it's not a main-table column; keep at
  // least messageId there as the key that links a row to its attachments.
  let columns = requested.filter((f) => f !== 'attachments');
  if (columns.length === 0) columns = ['messageId'];

  let truncated = 0;
  const rows = messages.map((m) => {
    const row: Record<string, unknown> = {};
    for (const f of columns) {
      if (f === 'content') {
        const c = m.content ?? '';
        if (c.length > CONTENT_LIMIT) {
          truncated++;
          row.content = `${c.slice(0, CONTENT_LIMIT)}…`;
        } else {
          row.content = c;
        }
      } else {
        const v = (m as unknown as Record<string, unknown>)[f];
        row[f] = v ?? '';
      }
    }
    return row;
  });

  const out: Record<string, unknown> = { count: rows.length, messages: rows };

  // Attachment URLs as a separate table, keyed by messageId (AXI §4: spare the agent a follow-up call).
  if (wantAttachments) {
    const atts = messages.flatMap((m) =>
      (m.attachments ?? []).map((a) => ({
        messageId: m.messageId,
        type: a.type,
        url: a.url,
        name: a.name ?? '',
      }))
    );
    out.attachments = atts.length ? atts : 'none'; // AXI §5: definitive empty state
  }
  const fetchHint = fetchFileHint(messages, wantAttachments);

  const help: string[] = [];
  if (action.limit && rows.length >= action.limit) {
    help.push(
      `Showing the latest ${action.limit}; page further back with --before <the oldest messageId above>.`
    );
  }
  if (truncated > 0) {
    help.push(`${truncated} message(s) had content truncated to ${CONTENT_LIMIT} chars.`);
  }
  if (fetchHint) help.push(fetchHint);
  if (!wantAttachments) {
    const withAtt = messages.filter((m) => (m.attachments?.length ?? 0) > 0).length;
    if (withAtt > 0) {
      help.push(`${withAtt} message(s) have attachments; add --fields attachments to get their URLs.`);
    }
  }
  if (help.length) out.help = help;
  return toon(out);
}

/**
 * A web UI file among these messages — an attachment listed above, or a link someone pasted — and
 * how to get it: the link sits behind the page's login, so curl gets a login page instead.
 */
function fetchFileHint(messages: InboundMessage[], wantAttachments: boolean): string | undefined {
  const attached = wantAttachments
    ? messages.flatMap((m) => m.attachments ?? []).find((a) => publishedFileToken(a.url) !== undefined)?.url
    : undefined;
  const linked = attached ?? messages.map((m) => /\bf\/[0-9a-f]{32}\b/.exec(m.content ?? '')?.[0]).find((l) => l !== undefined);
  if (!linked) return undefined;
  return `An f/<id> link is behind the web UI's login, so curl gets a login page: fetch it with \`fleetherd fetch-file ${linked}\`.`;
}

/** plugin-actions: one row per action, so the id to pass to plugin-call and its params sit side by side. */
function renderPluginActions(data: unknown, action: IpcAction): string {
  const plugins = (data as Partial<PluginActionsResult> | undefined)?.plugins ?? [];
  const asked = action.kind === 'plugin-actions' ? action.plugin : undefined;
  if (plugins.length === 0) {
    return toon({
      count: 0,
      note: asked
        ? `plugin ${asked} is not enabled, not running, or has no action this conversation may call`
        : 'no running plugin has an action this conversation may call',
    });
  }
  const hasCli = plugins.some((p) => p.actions.some((a) => a.cli));
  const actions = plugins.flatMap((p) =>
    p.actions.map((a) =>
      hasCli
        ? { plugin: p.plugin, id: a.id, cli: a.cli ?? '', does: a.title, params: a.params ?? '' }
        : { plugin: p.plugin, id: a.id, does: a.title, params: a.params ?? '' }
    )
  );
  return toon({
    count: actions.length,
    actions,
    help: hasCli
      ? "Run a listed `cli` command directly (pass `--help` for details), or call any action with `fleetherd plugin-call <plugin> <id> '<json>'`."
      : "Call one with `fleetherd plugin-call <plugin> <id> '<json>'`, or `-` for the JSON and it on stdin.",
  });
}

/** fetch-file: where the file now is, which is the one thing the agent does anything with. */
function renderFetchFile(data: unknown): string {
  const r = data as Partial<FetchFileResult> | undefined;
  return toon({ path: r?.path ?? '', name: r?.name ?? '', size: r?.size ?? 0 });
}

/**
 * Shape voice-log into a TOON table (AXI §1/§5/§9): one row per transcript, oldest first, with
 * the text in full — the reason to run this is to read exactly what was heard, so clipping it
 * would defeat the command. A definitive empty state, and a different one when the feature is
 * off, so the agent does not go looking for transcripts that were never made.
 */
function renderVoiceLog(data: unknown): string {
  const result = (data as VoiceLogResult | undefined) ?? { enabled: false, entries: [] };
  if (!result.enabled) {
    return toon({ count: 0, note: 'voice transcription is not configured on this gateway (no voice: block in config.yaml)' });
  }
  if (result.entries.length === 0) {
    return toon({ count: 0, note: 'no voice messages have been transcribed in this conversation' });
  }
  const rows = result.entries.map((e) => ({
    at: e.at,
    status: e.status,
    text: e.text,
    cleaned: e.cleaned ?? '',
    model: e.model,
    latencyMs: e.latencyMs ?? '',
    messageId: e.messageId,
    audio: e.audio,
    reason: e.reason ?? '',
  }));
  return toon({
    count: rows.length,
    transcripts: rows,
    help: [
      'text is the words as heard; cleaned is the same message with fillers and self-corrections removed, when there was one.',
      'status: sent/auto = cleaned (or text, when cleaned is empty) reached you as the user message; sent-as-spoken = text did; cancelled/superseded/expired/called-off = nothing did; failed/no-speech = there was no transcript.',
      'audio is the saved recording; you can re-listen or re-transcribe it if a transcript looks misheard.',
    ],
  });
}

/**
 * Shape list-channels into a TOON table (AXI §1/§5/§9): channel roots, then recent topics, each with
 * the id `--channel` takes. The help lines say what an id is for and when the list was cut, because
 * the next step is always "use one of these", and a cut list that looks complete sends an agent
 * looking for a topic it was never shown.
 */
function renderChannels(data: unknown): string {
  const result = (data as ListChannelsResult | undefined) ?? { channels: [], totalTopics: 0, limit: 0 };
  if (result.channels.length === 0) {
    return toon({ count: 0, note: 'no chats or topics match; the list only holds places this gateway has answered in' });
  }
  const shown = result.channels.filter((c) => c.kind === 'topic').length;
  const help = [
    'Pass an id to --channel on any command (send-message, send-file …) to post there.',
    'kind=channel is a chat root: where a new topic would be opened. current=true is this conversation.',
  ];
  if (result.totalTopics > shown) {
    help.push(`Showing the ${shown} most recent of ${result.totalTopics} topics; narrow with --query or raise --limit.`);
  }
  return toon({ count: result.channels.length, channels: result.channels, help });
}

/**
 * schedule-add / schedule-edit / schedule-op: the one task, in full, and the next step. The id is
 * the thing to keep, and the card the gateway posted is what the user sees — said so, so the agent
 * does not restate every field in its reply, and said when there was none, so it does. A run has no card.
 *
 * The next step is worded for both ways in (`schedule pause <id>` in a shell, `action: pause` with
 * `id` as a tool), since this exact text reaches both.
 */
function renderScheduleTask(data: unknown): string {
  const result = data as { task?: ScheduleTaskView; run?: ScheduleRunView; reply?: string; note?: string } | undefined;
  if (!result?.task) return toon({ ok: true });
  const { carded, ...task } = result.task;
  const card = !carded
    ? ''
    : carded.length > 0
      ? `A card with this task was posted in ${carded.join(' and ')}. `
      : 'No card was posted, so the person has not been shown this: say in your reply what changed, with the name, the times and the id. ';
  return toon({
    task,
    ...(result.run ? { run: result.run } : {}),
    ...(result.reply ? { reply: result.reply } : {}),
    ...(result.note ? { note: result.note } : {}),
    help: [`${card}Manage it by its id (${task.id}): pause, resume, run (now, once) or rm.`],
  });
}

/** schedule-list: every task as one table, the newest archived ones, or one task in full for `show`. */
function renderScheduleList(data: unknown, action: Extract<IpcAction, { kind: 'schedule-list' }>): string {
  const { tasks = [], archived = 0 } = (data as Partial<ScheduleListResult> | undefined) ?? {};
  if (action.archived !== undefined) {
    if (tasks.length === 0) return toon({ count: 0, note: 'no archived tasks' });
    const more = archived > tasks.length ? ` These are the newest ${tasks.length} of ${archived}; --archived ${Math.min(archived, MAX_ARCHIVED_ROWS)} shows more.` : '';
    return toon({ count: tasks.length, tasks, help: [`Ended and archived: show, log and rm <id> take them, nothing runs them.${more}`] });
  }
  const elsewhere = archived > 0 ? [`${archived} ended task(s) are archived and not shown: schedule list --archived`] : [];
  if (tasks.length === 0) return toon({ count: 0, note: 'no scheduled tasks', ...(elsewhere.length ? { help: elsewhere } : {}) });
  if (tasks.length === 1 && (tasks[0]!.prompt !== undefined || tasks[0]!.command !== undefined)) {
    return toon({ task: tasks[0] });
  }
  return toon({
    count: tasks.length,
    tasks,
    help: ['here=true: registered from, or running in, this conversation. show <id> prints one task with its prompt or command.', ...elsewhere],
  });
}

/** schedule-log: metadata header followed by the run's verbatim log output (or why none exists). */
function renderScheduleLog(data: unknown): string {
  const result = data as ScheduleLogResult | undefined;
  if (!result) return toon({ ok: true });
  const header = [
    `task: #${result.id} ${result.name}`,
    `run: ${result.run}/${result.total} · ${result.at} · ${result.status}${result.took ? ` · ${result.took}` : ''}${result.exitCode !== undefined ? ` · exit ${result.exitCode}` : ''}`,
    ...(result.error ? [`error: ${result.error}`] : []),
    ...(result.log ? [`log: ${result.log}${result.bytes !== undefined ? ` (${result.bytes} bytes)` : ''}`] : []),
    ...(result.note ? [`note: ${result.note}`] : []),
  ];
  if (!result.content) return header.join('\n');
  return [...header, '', result.content].join('\n');
}

/**
 * sessions search: one row per hit, with the ids that take the agent to the next step. A hit
 * without its conversation id would only be a tease — the excerpt is where to look, and the id
 * is how to read the rest.
 *
 * An empty answer has two very different causes, and the note must not confuse them: a query that
 * matched nothing, and an `--agent` the library does not know. The old single note ("the library
 * only holds what went through this gateway") answered both, and sent an agent looking for a
 * missing history when the id was simply spelled `ag` for `ag@uniagent`.
 */
function renderSessionSearch(data: unknown, action: Extract<IpcAction, { kind: 'sessions-search' }>): string {
  const result = data as SessionSearchResult | undefined;
  const hits = result?.hits ?? [];
  if (hits.length === 0) {
    return toon({ count: 0, note: emptySearchNote(result, action) });
  }
  const help = [
    'Read the whole conversation with `sessions read <session>`; read around a hit with `--around <message> --window 10`.',
    'kind=schedule rows are scheduled-task output and sort after ordinary conversations; kind=background is work reported after its turn.',
  ];
  const limit = result?.limit;
  if (limit !== undefined && hits.length >= limit) {
    help.push(
      `Showing the best ${limit}; there may be more — narrow with --days or --agent, or raise --limit (at most 100).`
    );
  }
  return toon({
    count: hits.length,
    hits: hits.map((h) => ({
      session: `#${h.session}`,
      message: `#${h.message}`,
      at: h.at,
      title: h.title || '(unnamed)',
      agent: h.agent,
      platform: h.platform,
      kind: h.kind,
      role: h.role,
      excerpt: h.excerpt,
    })),
    help,
  });
}

/** The note for a search that returned nothing — which of the two empties this is. */
function emptySearchNote(
  result: SessionSearchResult | undefined,
  action: Extract<IpcAction, { kind: 'sessions-search' }>
): string {
  const known = result?.agents;
  if (action.agent !== undefined && known !== undefined) {
    return known.includes(action.agent)
      ? `nothing matches those words for agent ${action.agent} in this window; drop --agent or widen --days`
      : `no agent ${action.agent} in the library; its agents are: ${known.length ? known.join(', ') : '(none recorded yet)'}`;
  }
  return 'nothing matches; the library only holds conversations that went through this gateway, from the upgrade onward';
}

type SessionsReadAction = Extract<IpcAction, { kind: 'sessions-read' }>;

/**
 * What a `--role tool` answer may be before it stops being readable in context: harnesses persist
 * a result past ~50 KB to a file the model never sees, and the agent then greps the same calls
 * again. The note names the flag that was built for exactly this (measured 2026-11-13: two 50–60 KB
 * tool reads were persisted, followed by six re-reads of the same conversations).
 */
const TOOL_READ_NOTE_CHARS = 50_000;

/**
 * sessions read: the conversation header, then its messages oldest first.
 *
 * An unfiltered read prints exactly the fields it always has. A filtered one adds the turn each
 * row belongs to, that turn's outcome and the agent — and says "?" / "unknown" for a row written
 * before turns existed, rather than inventing a number.
 */
function renderSessionRead(action: SessionsReadAction, data: unknown): string {
  const result = data as SessionReadResult | undefined;
  if (!result) return toon({ ok: true });
  if (result.messages.length === 0) {
    // The store's note is the answer when it has one — `--turn done` right after `/new` is
    // empty because nothing has finished yet. Without one, say which kind of empty this is:
    // a conversation with no messages, or a filter that matched none of them.
    const filtered =
      action.role !== undefined ||
      action.turn !== undefined ||
      action.turns !== undefined ||
      action.since !== undefined ||
      action.grep !== undefined ||
      action.tail !== undefined ||
      action.limit !== undefined;
    return toon({
      session: { ...result.session, id: `#${result.session.id}` },
      count: 0,
      note: result.note ?? (filtered ? 'no rows match this filter' : 'this conversation has no messages'),
    });
  }
  const out: Record<string, unknown> = {
    session: {
      id: `#${result.session.id}`,
      title: result.session.title || '(unnamed)',
      platform: result.session.platform,
      agent: result.session.agent,
      host: result.session.host,
      cwd: result.session.cwd,
      kind: result.session.kind,
      startedAt: result.session.startedAt,
      lastAt: result.session.lastAt,
    },
    count: result.messages.length,
    messages: result.messages.map((m) =>
      m.turn === undefined
        ? { ...m, id: `#${m.id}` }
        : {
            id: `#${m.id}`,
            at: m.at,
            role: m.role,
            turn: m.turn ?? '?',
            outcome: m.outcome ?? 'unknown',
            agent: m.agent ?? '',
            kind: m.kind,
            text: m.text,
          }
    ),
    ...(result.note ? { note: result.note } : {}),
  };
  let text = toon(out);
  if (action.role === 'tool' && Buffer.byteLength(text, 'utf8') > TOOL_READ_NOTE_CHARS) {
    const hint =
      'this answer is over 50 KB and a harness may push it out of context; --tail <n> shows only the newest n calls, and --since <id> continues from the last row shown';
    out.note = out.note ? `${out.note} ${hint}` : hint;
    text = toon(out);
  }
  return text;
}

/** sessions list: recent conversations, newest first, each with the key `sessions read` also takes. */
function renderSessionList(data: unknown): string {
  const result = (data as SessionListResult | undefined) ?? { sessions: [], days: 7, limit: 30 };
  if (result.sessions.length === 0) {
    return toon({ count: 0, note: `no conversations in the last ${result.days} day(s)` });
  }
  const help = ['`sessions read <id>` opens one; `sessions search <words>` looks inside them.'];
  if (result.sessions.length >= result.limit) {
    const oldest = result.sessions[result.sessions.length - 1]!;
    // The window is carried into the next page: `--before` alone would fall back to the default
    // 7 days, and a `--days 30` page would continue in a window its rows are not in — an empty
    // page that reads as "there is nothing older".
    help.push(
      `Showing the newest ${result.limit} of the last ${result.days} day(s); there may be older ones — continue with --days ${result.days} --before ${oldest.id}.`
    );
  }
  return toon({
    count: result.sessions.length,
    days: result.days,
    sessions: result.sessions.map((s) => ({
      id: `#${s.id}`,
      key: s.key,
      at: s.lastAt,
      title: s.title || '(unnamed)',
      agent: s.agent,
      platform: s.platform,
      kind: s.kind,
      messages: s.messages,
    })),
    help,
  });
}

/**
 * pods: the table first, the `gatewayKey` line after it.
 *
 * The key is 150 characters and only matters while adding a machine, but it was the first line —
 * every one of the 20 calls in a week piped the output through `head`, `tail -4` or `grep -v
 * gatewayKey` to get past it. After the table, the default output is the table.
 */
function renderPodList(data: unknown): string {
  const result = data as { gatewayKey?: string; pods?: Array<Record<string, string>> } | undefined;
  if (!result) return toon({ ok: true });
  return toon({
    pods: result.pods ?? [],
    ...(result.gatewayKey ? { gatewayKey: result.gatewayKey } : {}),
  });
}

/**
 * Printers for the commands whose output is a function of the response alone. A table rather than
 * more switch arms: every gateway query added one, and the switch in renderResult is about the
 * commands whose rendering also depends on what was asked (ask's timeout, fetch's columns).
 */
/** `skills …`: a file read for `show`, TOON for every other action (a table or a record). */
function renderSkills(action: Extract<IpcAction, { kind: 'skills' }>, data: unknown): ReverseOutput {
  if (action.action !== 'show') return { stdout: toon(data ?? {}) };
  return renderSkillFile(data, action.raw === true);
}

interface ShownSkillFile {
  name?: string;
  file?: string;
  version?: string;
  status?: string;
  content?: string;
  files?: string[];
  unchanged?: boolean;
  note?: string;
}

/**
 * `skills show`: metadata a `patch` needs, the skill's other files, then the file itself, verbatim.
 *
 * A version this conversation already read comes back as a stub with a note (skill-library.ts);
 * the note is the answer then, and naming --again is the point of it — printed without it, the
 * stub was an empty status and an empty body, and an agent re-ran the same show four times.
 *
 * `raw` (`show --raw`): the file alone on stdout, so it can be redirected as it is; the header goes
 * to stderr. A console.log adds the final newline back, so one is taken off here.
 */
function renderSkillFile(data: unknown, raw: boolean): ReverseOutput {
  const shown = data as ShownSkillFile | undefined;
  if (!shown) return { stdout: toon({ ok: true }) };
  const header = [
    `skill: ${shown.name ?? ''}`,
    `file: ${shown.file ?? 'SKILL.md'}`,
    `version: ${shown.version ?? ''}`,
    ...(shown.unchanged ? [] : [`status: ${shown.status ?? ''}`]),
    // The skill's other files, which `file` reads one of. Absent for a read of one of them.
    ...(shown.files?.length ? [`files: ${shown.files.join(', ')}`] : []),
  ];
  if (shown.unchanged) return { stdout: [...header, 'unchanged: true', `note: ${shown.note ?? ''}`].join('\n') };
  if (raw) return { stdout: (shown.content ?? '').replace(/\n$/, ''), stderr: header.join('\n') };
  return { stdout: [...header, '', shown.content ?? ''].join('\n') };
}

const DATA_PRINTERS: Partial<Record<IpcAction['kind'], (data: unknown, action: IpcAction) => string>> = {
  'voice-log': renderVoiceLog,
  'fetch-file': renderFetchFile,
  'plugin-actions': renderPluginActions,
  'plugin-manage': (data) => JSON.stringify(data ?? { ok: true }, null, 2),
  'list-channels': renderChannels,
  'schedule-add': renderScheduleTask,
  'schedule-edit': renderScheduleTask,
  'schedule-op': renderScheduleTask,
  'schedule-list': (data, action) => renderScheduleList(data, action as Extract<IpcAction, { kind: 'schedule-list' }>),
  'schedule-log': renderScheduleLog,
  // The run it will be recorded as, and why — the agent's own words back, so a wrong run is caught.
  'schedule-fail': (data) => toon(data ?? { ok: true }),
  // Already a sentence written for a person (it is also the reply to /reload in chat).
  'reload-config': (data) => (data as { summary?: string } | undefined)?.summary ?? '',
  'pod-add': (data) => (data as { summary?: string } | undefined)?.summary ?? '',
  'pod-remove': (data) => (data as { summary?: string } | undefined)?.summary ?? '',
  'pod-list': renderPodList,
  'task-agents': (data, action) => ((action as Extract<IpcAction, { kind: 'task-agents' }>).agent ? renderTaskAgent(data) : renderTaskAgents(data)),
  'task-list': renderTaskList,
  'task-new': renderTaskProposed,
  'task-read': (data, action) => renderTaskRead(action as Extract<IpcAction, { kind: 'task-read' }>, data),
  'task-send': renderTaskAction,
  'task-status': renderTaskStatus,
  'task-stop': renderTaskAction,
  'task-reconnect': renderTaskAction,
  'iterate-hand-in': renderIterateText,
  'iterate-page': renderIterateText,
  'iterate-page-write': renderIterateText,
  'iterate-records': renderIterateText,
  'iterate-jobs': renderIterateText,
  'iterate-set': renderIterateText,
  'iterate-new': renderIterateText,
  'iterate-start': renderIterateText,
  'iterate-resume': renderIterateText,
  'iterate-op': renderIterateText,
  'iterate-list': renderIterateList,
  'iterate-show': renderIterateShow,
  // Both need the action: the empty note depends on which agent was asked for, and the cut note on
  // the limit that was applied.
  'sessions-search': (data, action) =>
    renderSessionSearch(data, action as Extract<IpcAction, { kind: 'sessions-search' }>),
  // Needs the action, not just the data: an empty answer says "no messages" for a whole
  // conversation and "no rows match" for a filtered read, and only the request knows which.
  'sessions-read': (data, action) => renderSessionRead(action as SessionsReadAction, data),
  'sessions-list': renderSessionList,
  'sessions-send': renderSessionSend,
};

/** A page that was not saved prints more than an error's one line, and has failed all the same. */
function withOutcome(out: ReverseOutput, action: IpcAction, data: unknown): ReverseOutput {
  const refused = action.kind === 'iterate-page-write' && (data as Partial<IterateTextResult> | undefined)?.refused;
  return refused ? { ...out, failed: true } : out;
}

/** Written for the agent already, prose and all. */
function renderIterateText(data: unknown): string {
  return (data as Partial<IterateTextResult> | undefined)?.text ?? toon({ ok: true });
}

function renderIterateList(data: unknown): string {
  const rows = (data as Partial<IterateListResult> | undefined)?.iterations ?? [];
  if (rows.length === 0) return toon({ count: 0, note: 'no iterations; the person sets one up on the web UI, or asks for one: `fleetherd help iterate new`' });
  return toon({
    count: rows.length,
    iterations: rows,
    help: ['waiting: finished jobs for the person to take. asks: questions for them to answer. show <id> prints one with its direction, status page and records.'],
  });
}

/** iterate show: its row as a header, then the pages as they are written. */
function renderIterateShow(data: unknown): string {
  const result = data as IterateShowResult | undefined;
  if (!result) return toon({ ok: true });
  const { id, name, ...row } = result.iteration;
  const section = (title: string, body: string): string => `# ${title}\n${body.trim() || '(empty)'}`;
  const list = (lines: string[]): string => lines.map((l) => (l.startsWith('- ') ? l : `- ${l}`)).join('\n');
  return verbatim(
    [`iteration: ${id} · ${name}`, ...Object.entries(row).map(([key, value]) => `${key}: ${value}`)],
    [
      ...(result.withheld ? [section('Direction, status page', result.withheld)] : [section('Direction', result.direction ?? ''), section('Status page', result.page ?? '')]),
      ...(result.settings ? [section('Settings, as `iterate set` takes them', result.settings.join('\n'))] : []),
      ...(result.usage ? [section('Usage', list(result.usage))] : []),
      section('Finished, waiting for the person', list(result.shelf)),
      section('Latest records', list(result.records)),
    ].join('\n\n')
  );
}

/** sessions send: target, delivery status (`started` | `queued`), and optional messageId. */
function renderSessionSend(data: unknown): string {
  const result = data as SessionSendResult | undefined;
  if (!result) return toon({ ok: true });
  return toon({
    target: result.target,
    status: result.status,
    ...(result.messageId ? { messageId: result.messageId } : {}),
  });
}

/**
 * task-agents: one row per agent, then each machine's project directories once.
 *
 * The directories used to be a column of every row, and the agents of one machine share a root, so
 * the same list of a few dozen names was printed once per agent — 5.5 KB for 19 agents, nine tenths
 * of it repeats. They are listed per machine and root instead, joined into one cell (a nested list
 * breaks the table).
 */
function renderTaskAgents(data: unknown): string {
  const agents = (data as TaskAgentsResult | undefined)?.agents ?? [];
  if (agents.length === 0) return toon({ count: 0, note: 'no agents are configured' });
  // Merged rather than taken from the first agent: each agent's list is its own top few, and a
  // name only one of them lists must not be lost.
  const dirs = new Map<string, { where: string; root: string; dirs: string[] }>();
  for (const a of agents) {
    if (a.dirs.length === 0) continue;
    const key = `${a.where}\n${a.root}`;
    const group = dirs.get(key) ?? { where: a.where, root: a.root, dirs: [] };
    for (const d of a.dirs) if (!group.dirs.includes(d)) group.dirs.push(d);
    dirs.set(key, group);
  }
  return toon({
    agents: agents.map(({ dirs: _dirs, ...row }) => row),
    ...(dirs.size > 0 ? { dirs: [...dirs.values()].map((g) => ({ ...g, dirs: g.dirs.join(', ') })) } : {}),
    help: [
      'task-new [--agent <id>] [--model <id>] [--cwd <dir>] "<the task>" proposes a sub-task; without --agent it uses this conversation\'s agent. --cwd is the agent\'s root or one of the dirs listed for its machine (where) and root.',
      'here=true: on the same machine as you — prefer these. Another machine has its own checkouts and tools; use one only when the work needs that machine.',
    ],
  });
}

/** task-agents <id>: the row, then its models and every setting value, each a table of its own. */
function renderTaskAgent(data: unknown): string {
  const d = data as TaskAgentDetail;
  return toon({
    agent: { ...d.agent, dirs: d.agent.dirs.join(', ') },
    models: d.models,
    settings: d.settings,
    ...(d.error !== undefined ? { error: d.error } : {}),
    help: [
      'task-new --agent <id> [--model <value>] [--option <id>=<value>[,<id>=<value>]] uses these; default marks what it uses without them. note is the agent\'s own word on a value (an account\'s quota, say).',
      'running: turns in progress on this agent now, across the gateway. cooling: it hit a usage limit and is waiting it out. permissions plan, ask or edits: it puts its requests to the person, so it may stop and wait.',
    ],
  });
}

/** task-list: the table, and the one thing worth knowing about the stages. */
function renderTaskList(data: unknown): string {
  const result = (data as TaskListResult | undefined) ?? { tasks: [], total: 0 };
  if (result.tasks.length === 0) return toon({ count: 0, note: 'this conversation has opened no sub-agent topics' });
  const help = [
    'review: finished. answer: waiting on a question (the person answers it in that topic). failed, retrying, working, idle.',
    'While a sub-agent works, line is the tool it is running now, step counts this turn\'s tool calls, elapsed is this turn, and context/cost are what its harness last reported (empty when it reports none).',
  ];
  if (result.total > result.tasks.length) help.push(`Showing the ${result.tasks.length} most recent of ${result.total}; raise --limit for more.`);
  if (result.tasks.some((t) => t.worktree)) {
    help.push('The worktree column is a gateway-created git worktree (task-new --worktree) still on disk; merged ones with nothing to lose are removed once idle for 1h, and "kept" says why one was not.');
  }
  return toon({ tasks: result.tasks, help });
}

/** task-new: where it went, and what happens next. */
function renderTaskProposed(data: unknown): string {
  const result = data as TaskNewResult | undefined;
  return toon(result ? { item: result.item, result: result.result } : { ok: true });
}

/**
 * Header lines, a blank line, then a body printed as it is — the shape `skills show` uses.
 *
 * A whole reply or a whole turn is prose, and prose in a TOON cell becomes one quoted line of
 * `\n` escapes: unreadable in the terminal, and something every reader has to un-escape before it
 * can find anything (25 of 61 task-read answers over seven days, and six scripts written just to
 * undo it). Only the header is structured; the text is not encoded at all.
 */
function verbatim(header: string[], body: string, note?: string): string {
  const lines = [...header, '', body.replace(/\n+$/, '')];
  if (note) lines.push('', `note: ${note}`);
  return lines.join('\n');
}

/** One message of a whole-turn read: its id, role and time, then its text verbatim. */
function verbatimMessage(m: TaskReadResult['messages'][number]): string {
  return [`#${m.id} ${m.role} ${m.at}`, m.text].join('\n');
}

/**
 * task-read: the reply, or the messages and the turn they were selected from.
 *
 * Two shapes print the text as prose, because that is what the caller came for: `--reply` (one
 * turn's whole reply) and `--turn <n> --full` (that turn whole, which is where an update card
 * points when it had to cut what it quoted). Everything else stays a table.
 */
function renderTaskRead(action: Extract<IpcAction, { kind: 'task-read' }>, data: unknown): string {
  const result = data as TaskReadResult | undefined;
  if (!result) return toon({ ok: true });
  if (result.reply) {
    return verbatim(
      [`topic: ${result.topic}`, `turn: ${result.reply.turn}`, `at: ${result.reply.at}`],
      result.reply.text,
      result.note
    );
  }
  if (action.turn !== undefined && action.full === true && result.turn) {
    const header = [
      `topic: ${result.topic}`,
      `turn: ${result.turn.turn}`,
      `at: ${result.turn.at}`,
      `outcome: ${result.turn.outcome}`,
      `agent: ${result.turn.agent}`,
      `messages: ${result.messages.length}`,
    ];
    const sections = [
      ...(result.turn.detail ? [`detail:\n${result.turn.detail}`] : []),
      ...result.messages.map(verbatimMessage),
    ];
    return verbatim(header, sections.join('\n\n'), result.note);
  }
  if (result.messages.length === 0 && !result.turn) {
    return toon({ count: 0, note: result.note ?? 'nothing has been said there yet' });
  }
  return toon({
    topic: result.topic,
    ...(result.turn ? { turn: result.turn } : {}),
    count: result.messages.length,
    messages: result.messages.map((m) => ({ ...m, id: `#${m.id}` })),
    ...(result.note ? { note: result.note } : {}),
  });
}

/** task-status: one topic's live row, its last few tool calls, and the head of its last reply. */
function renderTaskStatus(data: unknown): string {
  const result = data as TaskStatusResult | undefined;
  if (!result) return toon({ ok: true });
  return toon({
    ...result.task,
    recent: result.recent,
    ...(result.reply ? { reply: result.reply } : {}),
  });
}

/** task-send / task-stop / task-reconnect: what happened. */
function renderTaskAction(data: unknown): string {
  const result = data as TaskActionResult | undefined;
  return toon(result ? { topic: result.topic, result: result.result } : { ok: true });
}

/**
 * Wrap low-level socket errnos like "can't connect to daemon" into an actionable structured
 * error (AXI §6). callDaemon (client.ts) returns only e.message for socket errors (e.g. "connect
 * ENOENT <path>"), dropping the code; so we detect the errno substring in the message — ENOENT
 * (socket missing) / ECONNREFUSED (nobody listening) — and tell the agent how to recover. Other
 * errors pass through as the bare message.
 */
export function friendlyError(error: string, socket: string): { error: string; help?: string } {
  if (error.includes('ENOENT') || error.includes('ECONNREFUSED')) {
    return {
      error: `cannot reach the daemon (socket: ${socket}): ${error}`,
      help: 'Make sure `fleetherd start` is running, then retry.',
    };
  }
  return { error };
}
