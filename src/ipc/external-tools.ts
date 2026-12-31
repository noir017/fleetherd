import { REVERSE_COMMANDS, type ReverseCommandSpec, type ReverseOption } from './commands.js';
import { PLUGIN_CALL_MAX_PARAMS_BYTES, publishedFileToken, type IpcAction } from './protocol.js';
import type { McpTool, McpToolAnnotations } from './mcp-rpc.js';
import { findNativeTool, isSwitch, optionKey, SKILLS_TOOL_ACTIONS, toolAction, toolInputSchema, type NativeTool } from './tools.js';

/**
 * The tools the external MCP entrance offers (daemon/external-mcp.ts): what a caller outside the
 * gateway — a web agent behind an MCP proxy — may do here. Three, all views of the reverse
 * commands an agent in a conversation already has, so a call is validated exactly as the same
 * command typed into a shell would be (tools.ts "One source"):
 *
 *  - `skills` — the native tool's schema and actions, `search` and `show`, nothing that writes; its
 *    description alone is written for a caller, which has no skill list of its own. A caller reads
 *    the library; it never adds to what every agent reads (invariant 8).
 *  - `sessions` — read-only conversation library queries (`list`, `search`, `read`) fronted by one
 *    tool with an `action`, reusing `sessions`'s own validation and HistoryStore lookup (including
 *    unambiguous 8-char short topic ids). Strictly read-only, opt-in per caller.
 *  - `fetch_file` — a file the web UI shows in a topic the caller may act from (see `tasks`), read for
 *    it: the web agent cannot pass the page's login any more than an agent's curl can.
 *  - `tasks` — the sub-agent commands (`task-agents`, `tasks`, `task-new`, `task-read`,
 *    `task-status`, `task-stop`) as one tool with an `action`, plus `open`, which a conversation never
 *    needs: an agent in one already has a topic to nest sub-tasks under, and a caller from outside
 *    has to be given one. `task-send` is not among them, nor is anything that sends a file or
 *    schedules a run: a caller reads untrusted pages and mail, and a prompt injected there must not
 *    be able to reach an agent with a shell without a person tapping Start (security invariant 11).
 *
 * One tool with an action rather than seven: an external caller pays for every definition in
 * every request the same way a harness does (tools.ts "Why three"), and seven near-identical
 * schemas cost more than one with an enum.
 */

/** The sub-agent commands the `tasks` tool fronts. */
export type TaskCommand = Extract<
  IpcAction,
  { kind: 'task-agents' | 'task-list' | 'task-new' | 'task-send' | 'task-read' | 'task-status' | 'task-stop' | 'task-verdict' }
>;

/** The read-only conversation-library commands the `sessions` tool fronts. */
export type SessionsCommand = Extract<
  IpcAction,
  { kind: 'sessions-list' | 'sessions-search' | 'sessions-read' }
>;

/** Reverse commands offered to `trusted: true` external callers through `schedule`, `send_file`, `messages`, `gateway`. */
/** `iterate` reverse commands offered to `trusted: true` external callers on hosted topics. */
export type IterateExternalCommand = Extract<IpcAction, { kind: `iterate-${string}` }>;
/** `plugin-tools` / `plugin-call` commands offered to `trusted: true` external callers on hosted topics. */
export type PluginExternalCommand = Extract<IpcAction, { kind: 'plugin-tools' | 'plugin-call' }>;


/** Reverse commands offered to `trusted: true` external callers through `schedule`, `send_file`, `messages`, `gateway`. */
export type ReverseExternalCommand = Extract<
  IpcAction,
  | { kind: 'schedule-add' | 'schedule-edit' | 'schedule-list' | 'schedule-log' | 'schedule-op' | 'schedule-fail' }
  | { kind: 'send-file' }
  | {
      kind:
        | 'list-channels'
        | 'send-message'
        | 'reply'
        | 'edit-message'
        | 'react'
        | 'delete'
        | 'fetch-messages'
        | 'create-thread'
        | 'ask'
        | 'voice-log';
    }
  | { kind: 'sessions-send' }
  | { kind: 'pod-list' | 'pod-add' | 'pod-remove' | 'reload-config' }
>;

/** What one external tool call asks the daemon for. */
export type ExternalAction =
  | { kind: 'skills'; action: Extract<IpcAction, { kind: 'skills' }> }
  | { kind: 'sessions'; action: SessionsCommand }
  /** Open a coordination topic in the web UI, titled for the caller. */
  | { kind: 'open'; title?: string }
  /** The coordination topics this caller opened, and the hosted ones answering now (`list` without a topic). */
  | { kind: 'topics' }
  /**
   * A sub-agent command. `in` is the coordination topic it acts from, for `new` and `list`; the
   * others name a sub-task's topic in the action itself, and act from that topic's parent.
   */
  | { kind: 'task'; in?: string; action: TaskCommand }
  /** A reverse command run on behalf of a trusted external caller, optionally scoped to `topic`. */
  | { kind: 'reverse'; topic?: string; action: ReverseExternalCommand }
  /** An `iterate` command run on behalf of a trusted external caller from a hosted `topic`. */
  | { kind: 'iterate'; topic: string; action: IterateExternalCommand }
  /** A plugin command (`plugin-tools` or `plugin-call`) run on behalf of a trusted external caller from a hosted `topic`. */
  | { kind: 'plugin'; topic: string; action: PluginExternalCommand }
  /** A file the web UI shows (`file` is its token), read from `topic` — one the caller may act from. */
  | { kind: 'file'; topic: string; file: string };

export type ExternalToolName = 'skills' | 'tasks' | 'sessions' | 'fetch_file' | 'schedule' | 'send_file' | 'messages' | 'gateway' | 'iterate' | 'plugins';
export const EXTERNAL_TOOL_NAMES: readonly ExternalToolName[] = [
  'skills',
  'tasks',
  'sessions',
  'fetch_file',
  'schedule',
  'send_file',
  'messages',
  'gateway',
  'iterate',
  'plugins',
];

/** The tools only a `trusted: true` caller may list (config/schema.ts checkMcp) or call. */
const TRUSTED_ONLY_TOOLS: ReadonlySet<ExternalToolName> = new Set(['schedule', 'send_file', 'messages', 'gateway', 'iterate', 'plugins']);

export function isTrustedOnlyExternalTool(name: ExternalToolName): boolean {
  return TRUSTED_ONLY_TOOLS.has(name);
}

/**
 * Hand-in actions excluded from the external `iterate` tool (security invariant 11):
 * agents behind one caller share its token, so one could name another's topic to hand in or pass a verdict.
 */
export const ITERATE_BLOCKED_ACTIONS: ReadonlySet<string> = new Set([
  'next',
  'none',
  'ask',
  'done',
  'unneeded',
  'verdict',
]);

export function blockedIterateAction(raw: string): string | undefined {
  const head = raw.trim().toLowerCase().split(/\s+/)[0] ?? '';
  return ITERATE_BLOCKED_ACTIONS.has(head) ? head : undefined;
}

export function blockedIterateError(verb: string): Error {
  return new Error(
    `iterate: "${verb}" is not available through the MCP tool; end your reply with a fenced code block starting with \`iterate ${verb}\` instead`
  );
}

export interface ExternalToolOptions {
  trusted?: boolean;
}

/** One `tasks` action: the reverse command it runs (none for `open`), and the parameters it takes. */
interface TasksAction {
  command?: string;
  params: readonly string[];
}

const TASKS_ACTIONS = {
  open: { params: ['title'] },
  agents: { command: 'task-agents', params: ['agent'] },
  new: { command: 'task-new', params: ['topic', 'text', 'agent', 'cwd', 'title', 'model', 'option'] },
  list: { command: 'tasks', params: ['topic', 'limit'] },
  status: { command: 'task-status', params: ['topic'] },
  read: { command: 'task-read', params: ['topic', 'reply', 'turn', 'full', 'tail', 'limit'] },
  stop: { command: 'task-stop', params: ['topic'] },
} as const satisfies Record<string, TasksAction>;

const TRUSTED_TASKS_ACTIONS = {
  open: { params: ['title'] },
  agents: { command: 'task-agents', params: ['agent'] },
  new: {
    command: 'task-new',
    params: ['topic', 'text', 'agent', 'cwd', 'title', 'model', 'option', 'reviewBy', 'review', 'rounds'],
  },
  send: { command: 'task-send', params: ['topic', 'text', 'interrupt', 'forward'] },
  list: { command: 'tasks', params: ['topic', 'limit'] },
  status: { command: 'task-status', params: ['topic'] },
  read: {
    command: 'task-read',
    params: ['topic', 'reply', 'turn', 'turns', 'role', 'since', 'grep', 'full', 'tail', 'limit'],
  },
  stop: { command: 'task-stop', params: ['topic'] },
  verdict: { command: 'task-verdict', params: ['topic', 'verdict'] },
} as const satisfies Record<string, TasksAction>;

type TasksActionName = keyof typeof TRUSTED_TASKS_ACTIONS;
const UNTRUSTED_TASKS_ACTION_NAMES = Object.keys(TASKS_ACTIONS) as Array<keyof typeof TASKS_ACTIONS>;
const TRUSTED_TASKS_ACTION_NAMES = Object.keys(TRUSTED_TASKS_ACTIONS) as TasksActionName[];

/**
 * The parameters, described for a model that has none of the CLI's context: `topic` in particular
 * means the coordination topic for `new` and `list`, and a sub-task's topic for the rest.
 */
const TASKS_PARAMS: Record<string, ParamSpec> = {
  action: {
    description:
      'open: a topic of your own in the web UI to propose sub-tasks in (returns its topic id). agents: who can take a sub-task; with agent, that one in full. ' +
      'new: propose/start one sub-task under your topic. send (trusted): follow up on an existing sub-task. list: with topic, its sub-tasks; without, your topics and the one you are in. ' +
      'status / read / stop: one sub-task, by the topic id list printed. verdict (trusted): record a review-loop verdict (pass, nits, or changes) from the hosted reviewer topic you are in.',
  },
  topic: {
    description:
      'new, list, verdict: the topic you are in (list without a topic shows it), or (for new/list) the id open returned. send, status, read, stop: a sub-task\'s topic id, as list prints it (web:main/3a9f0c12).',
  },
  text: { description: 'new: the whole task (the agent sees nothing else). send: the follow-up message to send to that sub-task.' },
  agent: {
    description:
      'agents: one agent in full — its models, every setting with its values and notes, how busy it is (it is started to ask). new: who does the work, an id from agents.',
  },
  cwd: { description: 'new: where it starts on that agent\'s machine: a directory name from agents, or an absolute path.' },
  title: { description: 'open: the topic\'s name. new: the sub-task topic\'s name (default: named from text).' },
  model: { description: 'new: the model it runs on, from that agent\'s model list (default: its configured model).' },
  option: {
    description:
      'new: the agent\'s own settings, key=value, comma-separated, e.g. account=alice@example.com. A setting or value it does not offer is refused with the choices.',
  },
  reviewBy: { description: 'new (trusted): reviewer agent id on the same machine for automatic review on new commits.' },
  review: { description: 'new (trusted): with reviewBy, the reviewer\'s instructions (must ask for `fleetherd task-verdict pass|nits|changes`).' },
  rounds: { description: 'new (trusted): with reviewBy, max automatic review rounds (default 3).' },
  interrupt: { description: 'send (trusted): stop the sub-agent\'s running turn first, then send text as its next turn.', type: 'boolean' },
  forward: { description: 'send (trusted): attach another sub-task topic\'s last normally-ended reply whole.' },
  limit: { description: 'list: how many (default 30). read: how many messages (default 10).' },
  reply: { description: 'read: the reply of the last turn that ended normally and said something, whole — what a finished sub-task concluded.', type: 'boolean' },
  turn: { description: 'read: one turn, by number (or last, done).' },
  turns: { description: 'read (trusted): the last n turns (at most 100).' },
  role: { description: 'read (trusted): only user, agent, or tool rows.', enum: ['user', 'agent', 'tool'] },
  since: { description: 'read (trusted): rows after this message #id, oldest first.' },
  grep: { description: 'read (trusted): only rows containing this text.' },
  full: { description: 'read: raise the per-message cut from 1500 to 20000 characters.', type: 'boolean' },
  tail: { description: 'read: the last n lines of each returned message (use limit to pick how many newest messages).' },
  verdict: {
    description: 'verdict (trusted): review outcome for the review loop running in this hosted topic.',
    enum: ['pass', 'nits', 'changes'],
  },
};

const TASKS_DESCRIPTION =
  'Hand work to the agents behind this gateway, each in a topic of its own in its web UI, and follow it. ' +
  'Act from the topic you are in (list without a topic shows it when you do not know it), or open one when you are in none; ' +
  'new proposes one sub-task there, and nothing starts until the person taps Start on the card it ' +
  'puts up. Nobody tells you when a sub-task ends: check with list, then read (reply: true for what it concluded). ' +
  'You see and stop only sub-tasks under topics you opened.';

const TRUSTED_TASKS_DESCRIPTION =
  'Hand work to the agents behind this gateway, each in a topic of its own in its web UI, and follow or steer it. ' +
  'Pass the topic you are in to new/list (list without a topic shows it when you do not know it), or open one when you are in none; use send to continue, interrupt, or forward a review to an existing sub-task; ' +
  'use reviewBy/review on new for automatic review loops, and verdict from a hosted reviewer topic to hand in pass/nits/changes. Check progress with list/status and read results with read (reply: true).';

const MESSAGES_ACTIONS = {
  channels: { command: 'channels', params: ['platform', 'query', 'limit'] },
  send: { command: 'send-message', params: ['topic', 'channel', 'text'] },
  reply: { command: 'reply', params: ['topic', 'channel', 'messageId', 'text'] },
  edit: { command: 'edit-message', params: ['topic', 'channel', 'messageId', 'text'] },
  react: { command: 'react', params: ['topic', 'channel', 'messageId', 'emoji'] },
  delete: { command: 'delete', params: ['topic', 'channel', 'messageId'] },
  fetch: { command: 'fetch-messages', params: ['topic', 'channel', 'limit', 'before', 'fields'] },
  thread: { command: 'create-thread', params: ['topic', 'channel', 'messageId', 'name'] },
  ask: { params: ['topic', 'channel', 'prompt', 'options', 'timeout'] },
  voice_log: { command: 'voice-log', params: ['topic', 'limit'] },
} as const satisfies Record<string, TasksAction>;

type MessagesActionName = keyof typeof MESSAGES_ACTIONS;
const MESSAGES_ACTION_NAMES = Object.keys(MESSAGES_ACTIONS) as MessagesActionName[];

const MESSAGES_PARAMS: Record<string, ParamSpec> = {
  action: {
    description:
      'channels: list chat/topic ids. send/reply/edit/react/delete: post or update messages. ' +
      'fetch: read earlier channel messages. thread: open a thread from a message. ask: blocking button question. voice_log: recent voice transcripts.',
  },
  topic: { description: 'the topic to act in (e.g. web:main/3a9f0c12) when channel is omitted.' },
  channel: { description: 'target channel/topic id from channels (overrides topic).' },
  platform: { description: 'channels: filter by platform instance (e.g. web, tg).' },
  query: { description: 'channels: filter by id, title, or agent.' },
  limit: { description: 'channels/fetch/voice_log: max rows to return.' },
  text: { description: 'send/reply/edit: message text.' },
  messageId: { description: 'reply/edit/react/delete/thread: target message id.' },
  emoji: { description: 'react: emoji reaction.' },
  before: { description: 'fetch: paginate older than this message id.' },
  fields: { description: 'fetch: comma-separated fields (id, author, time, text, attachments).' },
  name: { description: 'thread: new thread name.' },
  prompt: { description: 'ask: question prompt shown with buttons.' },
  options: { description: 'ask: comma-separated button labels (e.g. "Yes, No").' },
  timeout: { description: 'ask: wait timeout in milliseconds.' },
};

const MESSAGES_DESCRIPTION =
  'List gateway channels/topics, send/edit/reply/react/delete messages, fetch chat history, create threads, ask blocking button questions, or read voice logs.';

const GATEWAY_ACTIONS = {
  pods: { command: 'pods', params: [] },
  pod_add: { command: 'pod-add', params: ['name', 'ssh', 'hostKey'] },
  pod_remove: { command: 'pod-remove', params: ['name'] },
  reload: { command: 'reload', params: [] },
} as const satisfies Record<string, TasksAction>;

type GatewayActionName = keyof typeof GATEWAY_ACTIONS;
const GATEWAY_ACTION_NAMES = Object.keys(GATEWAY_ACTIONS) as GatewayActionName[];

const GATEWAY_PARAMS: Record<string, ParamSpec> = {
  action: { description: 'pods: list remote hosts and agents. pod_add/pod_remove: manage remote hosts. reload: hot-reload config.yaml.' },
  name: { description: 'pod_add/pod_remove: host name.' },
  ssh: { description: 'pod_add: user@address[:port].' },
  hostKey: { description: 'pod_add: pinned public host key line read from the host.' },
};

const GATEWAY_DESCRIPTION = 'Manage gateway remote hosts (pods) and hot-reload config.yaml without restarting.';

const FETCH_FILE_DESCRIPTION =
  'Read a file the web UI shows — one a sub-agent sent, a picture or link the person posted — by its f/<id> link ' +
  '(or the page URL, or the bare id), from one of your topics, a sub-task under it, or the topic it sits under. ' +
  'Text up to about 100 KB comes back as text; anything else as an embedded resource (binary as a base64 blob), up to 5 MB.';

const FETCH_FILE_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string', description: 'the topic you are in, one open returned, or a sub-task\'s topic under one (web:main/3a9f0c12).' },
    file: { type: 'string', description: 'the file: an f/<id> link as shown, the page URL ending in it, or the 32-character id.' },
  },
  required: ['topic', 'file'],
  additionalProperties: false,
};

const PLUGINS_DESCRIPTION =
  'List and invoke gateway plugin tools available in the hosted topic you are answering in. ' +
  'Pass topic (the topic you are answering in; tasks list without a topic lists it under answering). ' +
  'Use op "tools" to see the plugin tools available in this topic (same list a local agent gets), ' +
  'and op "call" with plugin, action, and optional params (JSON object) to invoke one.';

const PLUGINS_SCHEMA = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: ['tools', 'call'],
      description: 'tools: list plugin tools available in this topic. call: invoke a plugin action.',
    },
    topic: {
      type: 'string',
      description:
        'The hosted topic you are answering in (e.g. web:main/3a9f0c12); required. When you do not know it, tasks list without a topic lists it under answering.',
    },
    plugin: {
      type: 'string',
      description: 'call: plugin id (e.g. pluginId from op "tools").',
    },
    action: {
      type: 'string',
      description: 'call: declared plugin action name (e.g. action from op "tools").',
    },
    params: {
      type: 'object',
      additionalProperties: true,
      description: 'call: optional JSON object of arguments for the plugin action.',
    },
  },
  required: ['op', 'topic'],
  additionalProperties: false,
};

const TRUSTED_SKILLS_TOOL: NativeTool = {
  name: 'skills',
  command: 'skills',
  description:
    'The skill library: read and manage gateway skills (search, show, list, categories, create, category, patch, write-file, remove-file, archive, restore, pin, unpin, history, revert). ' +
    SKILLS_TOOL_ACTIONS,
  positionals: {
    action: 'search | show | list | categories | create | category | patch | write-file | remove-file | archive | restore | pin | unpin | history | revert',
    name: 'search: query words; show/write/admin: skill name',
    file: 'show/write-file/remove-file: relative file path; revert: history commit id',
  },
  enums: {
    action: [
      'search',
      'show',
      'list',
      'categories',
      'create',
      'category',
      'patch',
      'write-file',
      'remove-file',
      'archive',
      'restore',
      'pin',
      'unpin',
      'history',
      'revert',
    ],
  },
  // `raw` is not here: a caller has no conversation (show always answers whole, remembered by
  // nobody) and no stdout to keep apart from the header, so it would change nothing.
  options: ['again', 'description', 'body', 'category', 'version', 'content', 'replace'],
};

interface ParamSpec {
  description: string;
  type?: 'boolean';
  enum?: readonly string[];
}

const SESSIONS_ACTIONS = {
  list: { params: ['days', 'limit', 'before'] },
  search: { params: ['query', 'agent', 'days', 'limit', 'tools'] },
  read: { params: ['session', 'around', 'window', 'role', 'turn', 'turns', 'since', 'grep', 'tail', 'limit', 'full', 'reply'] },
} as const satisfies Record<string, { params: readonly string[] }>;

const TRUSTED_SESSIONS_ACTIONS = {
  ...SESSIONS_ACTIONS,
  send: { params: ['topic', 'session', 'text'] },
} as const satisfies Record<string, { params: readonly string[] }>;

type SessionsActionName = keyof typeof SESSIONS_ACTIONS;
type TrustedSessionsActionName = keyof typeof TRUSTED_SESSIONS_ACTIONS;
const SESSIONS_ACTION_NAMES = Object.keys(SESSIONS_ACTIONS) as SessionsActionName[];
const TRUSTED_SESSIONS_ACTION_NAMES = Object.keys(TRUSTED_SESSIONS_ACTIONS) as TrustedSessionsActionName[];

const SESSIONS_PARAMS: Record<string, ParamSpec> = {
  action: {
    description:
      'list: recent conversations (returns #id and topic key). ' +
      'search: keyword search across past conversations (returns session #id, message #id, and excerpt). ' +
      'read: open one conversation by #id, full topic key (e.g. web:main/3a9f0c12), or unambiguous 8-char short topic id.',
  },
  topic: { description: 'send (trusted): the topic you are in (e.g. web:main/3a9f0c12). The message goes out as from there, and a confirmation card, where one is needed, is posted there.' },
  query: { description: 'search: keyword or phrase to look for (required).' },
  session: { description: 'read: conversation #id (e.g. #12 or 12), full topic key (web:main/3a9f0c12), or unambiguous 8-char short topic id (required).' },
  text: { description: 'send (trusted): non-empty message text to deliver to the target session\'s agent.' },
  agent: { description: 'search: only conversations answered by this agent.' },
  days: { description: 'list/search: only conversations or messages from the last n days (list default 7).' },
  limit: { description: 'list: how many rows (default 30, max 200). search: how many hits (default 10, max 100). read: newest n messages (max 500).' },
  before: { description: 'list: continue after this conversation #id (the last row of a full page).' },
  tools: { description: 'search: include tool calls and their arguments (off by default).', type: 'boolean' },
  around: { description: 'read: a message #id from a search hit, to read messages around it.' },
  window: { description: 'read: messages on each side of around (default 10, max 100).' },
  role: { description: 'read: only user, agent, or tool rows.', enum: ['user', 'agent', 'tool'] },
  turn: { description: 'read: one turn — last, done (the last that ended normally and said something), or a 1-based turn number.' },
  turns: { description: 'read: the last n turns (at most 100).' },
  since: { description: 'read: rows after this message #id, oldest first (not combinable with turn/turns/tail; with limit, the first n after it).' },
  grep: { description: 'read: only rows of this conversation containing this text.' },
  tail: { description: 'read: newest n matching messages, oldest first (max 500).' },
  full: { description: 'read: accepted for parity with task read; a session read is already whole.', type: 'boolean' },
  reply: { description: 'read: the reply of the last turn that ended normally and said something, whole (stands alone).', type: 'boolean' },
};

const SESSIONS_DESCRIPTION =
  'Read-only access to the gateway\'s library of past conversations across all agents and platforms. ' +
  'Use list to browse recent topics, search to find hits by keyword, and read to inspect a referenced conversation ' +
  'by #id, full topic key (web:main/3a9f0c12), or unambiguous 8-char short topic id.';

const TRUSTED_SESSIONS_DESCRIPTION =
  'Access the gateway\'s library of past conversations across all agents and platforms (list, search, read) ' +
  'and deliver one-way messages to another session\'s agent (send, subject to confirmation and anti-loop guards).';

const TRUSTED_SESSIONS_PARAMS: Record<string, ParamSpec> = {
  ...SESSIONS_PARAMS,
  action: {
    description:
      `${SESSIONS_PARAMS.action!.description} ` +
      'send (trusted): deliver a one-way message to another session\'s agent by #id, full topic key, or 8-char short topic id.',
  },
  session: {
    description:
      'read/send: conversation #id (e.g. #12 or 12), full topic key (web:main/3a9f0c12), or unambiguous 8-char short topic id (required).',
  },
};

/** Build an action-dispatched JSON Schema from an action map and parameter descriptions. */
function actionInputSchema(
  tool: string,
  actions: Record<string, { params: readonly string[] }>,
  params: Record<string, ParamSpec>
): Record<string, unknown> {
  const actionNames = Object.keys(actions);
  const properties: Record<string, Record<string, unknown>> = {
    action: { type: 'string', enum: actionNames, description: params.action!.description },
  };
  const names = new Set(actionNames.flatMap((a) => [...actions[a]!.params]));
  for (const name of names) {
    const p = params[name];
    if (!p) throw new Error(`internal: ${tool} parameter "${name}" has no description`);
    properties[name] = {
      type: p.type ?? 'string',
      description: p.description,
      ...(p.enum ? { enum: [...p.enum] } : {}),
    };
  }
  return { type: 'object', properties, required: ['action'], additionalProperties: false };
}

/** The native `skills` tool, whose schema and actions the entrance offers as they are. */
function skillsTool(): NativeTool {
  const tool = findNativeTool('skills');
  if (!tool) throw new Error('internal: no native skills tool');
  return tool;
}

function requireNativeTool(name: string): NativeTool {
  const tool = findNativeTool(name);
  if (!tool) throw new Error(`internal: no native ${name} tool`);
  return tool;
}

function withTopicParam(schema: Record<string, unknown>, description: string): Record<string, unknown> {
  const props = (schema.properties ?? {}) as Record<string, unknown>;
  return { ...schema, properties: { topic: { type: 'string', description }, ...props } };
}

/**
 * The `skills` description a caller outside the gateway is given. The native text opens with the
 * agent's own skill list, which a caller has none of, so that opening is replaced; the rest — what
 * search and show return — is `SKILLS_TOOL_ACTIONS`, the native tool's own text rather than a
 * second copy, so a change there still reaches a caller.
 */
const SKILLS_DESCRIPTION_FOR_CALLERS =
  'The skill library. Search it when the task needs a procedure or setup you do not have. ' + SKILLS_TOOL_ACTIONS;

/**
 * MCP clients treat tools without `readOnlyHint: true` as write actions and prompt on every call.
 * `skills` and `sessions` are strictly read-only; `tasks` mixes reads with proposing/stopping
 * sub-tasks (`open` / `new` / `stop`), so it cannot claim read-only, though nothing it does is
 * destructive (sub-tasks wait on a confirmation card).
 */
const READ_ONLY_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const TASKS_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

function skillsToolDefinition(trusted: boolean): McpTool {
  if (trusted) {
    return {
      name: 'skills',
      description: TRUSTED_SKILLS_TOOL.description,
      inputSchema: toolInputSchema(TRUSTED_SKILLS_TOOL),
      annotations: TASKS_ANNOTATIONS,
    };
  }
  return { name: 'skills', description: SKILLS_DESCRIPTION_FOR_CALLERS, inputSchema: toolInputSchema(skillsTool()), annotations: READ_ONLY_ANNOTATIONS };
}

function skillsExternalAction(args: unknown, trusted: boolean): ExternalAction {
  const action = toolAction(trusted ? TRUSTED_SKILLS_TOOL : skillsTool(), args);
  // The tool's enum already holds `action` to search and show; this is the second lock, so a
  // change to the native tool cannot quietly hand a caller from outside the writes.
  if (action.kind !== 'skills' || (!trusted && action.action !== 'search' && action.action !== 'show')) {
    throw new Error('skills: only search and show are offered here');
  }
  return { kind: 'skills', action };
}

/** One tool as `tools/list` carries it; the `skills` description is extended by the caller. */
export function externalToolDefinition(name: ExternalToolName, opts?: ExternalToolOptions): McpTool {
  const trusted = opts?.trusted === true;
  switch (name) {
    case 'skills':
      return skillsToolDefinition(trusted);
    case 'sessions':
      return {
        name,
        description: trusted ? TRUSTED_SESSIONS_DESCRIPTION : SESSIONS_DESCRIPTION,
        inputSchema: actionInputSchema(
          'sessions',
          trusted ? TRUSTED_SESSIONS_ACTIONS : SESSIONS_ACTIONS,
          trusted ? TRUSTED_SESSIONS_PARAMS : SESSIONS_PARAMS
        ),
        annotations: trusted ? TASKS_ANNOTATIONS : READ_ONLY_ANNOTATIONS,
      };
    case 'tasks':
      return {
        name,
        description: trusted ? TRUSTED_TASKS_DESCRIPTION : TASKS_DESCRIPTION,
        inputSchema: actionInputSchema('tasks', trusted ? TRUSTED_TASKS_ACTIONS : TASKS_ACTIONS, TASKS_PARAMS),
        annotations: TASKS_ANNOTATIONS,
      };
    case 'fetch_file':
      return { name, description: FETCH_FILE_DESCRIPTION, inputSchema: FETCH_FILE_SCHEMA, annotations: READ_ONLY_ANNOTATIONS };
    case 'schedule': {
      const tool = requireNativeTool('schedule');
      return {
        name,
        description: tool.description,
        inputSchema: withTopicParam(
          toolInputSchema(tool),
          'the topic you are in (web:main/<id>). Pass it with every background, add, edit, pause, resume and rm, also when channel is given: ' +
            'the card that shows the person the change is posted there, and without it they may see none. channel is only where the task posts ' +
            '(the topic itself when left out). fail needs it: it reports the scheduled run going on there. When you do not know it, the tasks tool\'s list without a topic shows it. Leave it out only when you are in no topic'
        ),
        annotations: TASKS_ANNOTATIONS,
      };
    }
    case 'send_file': {
      const tool = requireNativeTool('send_file');
      return {
        name,
        description: tool.description,
        inputSchema: withTopicParam(toolInputSchema(tool), 'the topic to send the file into (used when channel is omitted)'),
        annotations: TASKS_ANNOTATIONS,
      };
    }
    case 'messages':
      return {
        name,
        description: MESSAGES_DESCRIPTION,
        inputSchema: actionInputSchema('messages', MESSAGES_ACTIONS, MESSAGES_PARAMS),
        annotations: TASKS_ANNOTATIONS,
      };
    case 'gateway':
      return {
        name,
        description: GATEWAY_DESCRIPTION,
        inputSchema: actionInputSchema('gateway', GATEWAY_ACTIONS, GATEWAY_PARAMS),
        annotations: TASKS_ANNOTATIONS,
      };
    case 'iterate':
      return iterateToolDefinition();
    case 'plugins':
      return {
        name,
        description: PLUGINS_DESCRIPTION,
        inputSchema: PLUGINS_SCHEMA,
        annotations: TASKS_ANNOTATIONS,
      };
    default: {
      const _exhaustive: never = name;
      throw new Error(`unknown external tool ${String(_exhaustive)}`);
    }
  }
}

/**
 * One external tool call's arguments as the action the daemon carries out. Throws a message for
 * the model on anything it refuses — the same words the CLI uses wherever a reverse command builds
 * the action.
 */
export function externalAction(name: ExternalToolName, args: unknown, opts?: ExternalToolOptions): ExternalAction {
  const trusted = opts?.trusted === true;
  if (!trusted && TRUSTED_ONLY_TOOLS.has(name)) throw new Error(`${name}: requires a trusted caller`);
  switch (name) {
    case 'skills':
      return skillsExternalAction(args, trusted);
    case 'sessions':
      return sessionsAction(args, trusted);
    case 'tasks':
      return tasksAction(args, trusted);
    case 'fetch_file':
      return fileAction(args);
    case 'schedule':
      return nativeReverseAction('schedule', args);
    case 'send_file':
      return nativeReverseAction('send_file', args);
    case 'messages':
      return messagesAction(args);
    case 'gateway':
      return gatewayAction(args);
    case 'iterate':
      return iterateActionFor(args);
    case 'plugins':
      return pluginsAction(args);
    default: {
      const _exhaustive: never = name;
      throw new Error(`unknown external tool ${String(_exhaustive)}`);
    }
  }
}

function sessionsAction(args: unknown, trusted: boolean): ExternalAction {
  const actions: Record<string, { params: readonly string[] }> = trusted ? TRUSTED_SESSIONS_ACTIONS : SESSIONS_ACTIONS;
  const names: readonly string[] = trusted ? TRUSTED_SESSIONS_ACTION_NAMES : SESSIONS_ACTION_NAMES;
  const { which, given } = parseActionArgs(
    'sessions',
    names as readonly TrustedSessionsActionName[],
    actions as Record<TrustedSessionsActionName, { params: readonly string[] }>,
    args
  );
  const str = (k: string): string | undefined => (given[k] === undefined ? undefined : String(given[k]));
  if (which === 'send') {
    // Second lock: untrusted callers must never deliver messages to another session.
    if (!trusted) throw new Error('sessions: send requires a trusted caller');
    const session = str('session');
    if (session === undefined) throw new Error('sessions: send needs session');
    const text = str('text');
    if (text === undefined || !text.trim()) throw new Error('sessions: send needs non-empty text');
    const topic = str('topic');
    return {
      kind: 'reverse',
      ...(topic ? { topic } : {}),
      action: { kind: 'sessions-send', session, text },
    };
  }
  let mapped: Record<string, unknown>;
  switch (which) {
    case 'list':
      mapped = { action: 'list', ...given };
      break;
    case 'search': {
      const query = str('query');
      if (query === undefined) throw new Error('sessions: search needs query');
      mapped = { action: 'search', arg: query, ...without(given, 'query') };
      break;
    }
    case 'read': {
      const session = str('session');
      if (session === undefined) throw new Error('sessions: read needs session');
      mapped = { action: 'read', arg: session, ...without(given, 'session') };
      break;
    }
    default: {
      const _exhaustive: never = which;
      throw new Error(`sessions: unknown action ${String(_exhaustive)}`);
    }
  }
  const view: NativeTool = {
    name: 'sessions',
    command: 'sessions',
    description: '',
    positionals: {},
    options: SESSIONS_ACTIONS[which].params.filter((p) => p !== 'query' && p !== 'session'),
  };
  const action = toolAction(view, mapped);
  if (action.kind !== 'sessions-list' && action.kind !== 'sessions-search' && action.kind !== 'sessions-read') {
    throw new Error('sessions: only list, search and read are offered here');
  }
  return { kind: 'sessions', action };
}

function tasksAction(args: unknown, trusted: boolean): ExternalAction {
  const actions: Record<string, TasksAction> = trusted ? TRUSTED_TASKS_ACTIONS : TASKS_ACTIONS;
  const names: readonly string[] = trusted ? TRUSTED_TASKS_ACTION_NAMES : UNTRUSTED_TASKS_ACTION_NAMES;
  const { which, given } = parseActionArgs('tasks', names as readonly TasksActionName[], actions as Record<TasksActionName, TasksAction>, args);
  const str = (k: string): string | undefined => (given[k] === undefined ? undefined : String(given[k]));
  const spec: TasksAction = actions[which]!;
  switch (which) {
    case 'open':
      return { kind: 'open', ...(str('title') ? { title: str('title') } : {}) };
    case 'list': {
      const topic = str('topic');
      if (topic === undefined) {
        if (given.limit !== undefined) throw new Error('tasks: limit applies to list with a topic');
        return { kind: 'topics' };
      }
      return { kind: 'task', in: topic, action: build(spec, without(given, 'topic')) };
    }
    case 'new': {
      const topic = str('topic');
      if (topic === undefined) throw new Error('tasks: new needs topic — the one you are in (list without a topic shows it), or the id open returned');
      if (!trusted && str('agent') === undefined) throw new Error('tasks: new needs agent — an id from the agents action');
      return { kind: 'task', in: topic, action: build(spec, without(given, 'topic')) };
    }
    case 'agents':
    case 'send':
    case 'status':
    case 'read':
    case 'stop':
      return { kind: 'task', action: build(spec, given) };
    case 'verdict':
      return taskVerdictAction(given, trusted);
    default: {
      const _exhaustive: never = which;
      throw new Error(`tasks: unknown action ${String(_exhaustive)}`);
    }
  }
}

function taskVerdictAction(given: Record<string, unknown>, trusted: boolean): ExternalAction {
  if (!trusted) throw new Error('tasks: verdict requires a trusted caller');
  const topic = given.topic === undefined ? undefined : String(given.topic);
  if (topic === undefined) {
    throw new Error('tasks: verdict needs topic — the hosted topic you are reviewing in (list without a topic shows it)');
  }
  const verdict = given.verdict === undefined ? undefined : String(given.verdict);
  if (verdict !== 'pass' && verdict !== 'nits' && verdict !== 'changes') {
    throw new Error(`tasks: verdict must be pass, nits, or changes, got ${givenValue(given.verdict)}`);
  }
  return { kind: 'task', in: topic, action: { kind: 'task-verdict', verdict } };
}

/** `fetch_file`'s arguments: a topic as the caller names it, and the file's token in whatever it was given. */
function fileAction(args: unknown): ExternalAction {
  const raw = args ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('fetch_file: arguments must be an object');
  const { topic, file, ...rest } = raw as Record<string, unknown>;
  const stray = Object.keys(rest).filter((k) => rest[k] !== undefined && rest[k] !== null && rest[k] !== '');
  if (stray.length) throw new Error(`fetch_file: ${stray.join(', ')} ${stray.length === 1 ? 'does' : 'do'} not apply; it takes topic and file`);
  if (typeof topic !== 'string' || !topic.trim()) {
    throw new Error('fetch_file: topic is required — the topic you are in, one open returned, or a sub-task under one');
  }
  if (typeof file !== 'string' || !file.trim()) throw new Error('fetch_file: file is required — an f/<id> link, the page URL, or the id');
  const token = publishedFileToken(file);
  if (!token) throw new Error(`fetch_file: file takes a web UI file link (…/f/<32 hex characters>) or its id, got ${givenValue(file)}`);
  return { kind: 'file', topic: topic.trim(), file: token };
}

function parsePluginParams(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('plugins: params must be a JSON object');
  }
  const bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  if (bytes > PLUGIN_CALL_MAX_PARAMS_BYTES) {
    throw new Error(`plugins: params exceed the ${PLUGIN_CALL_MAX_PARAMS_BYTES} byte limit`);
  }
  return raw as Record<string, unknown>;
}

function pluginsAction(args: unknown): Extract<ExternalAction, { kind: 'plugin' }> {
  const raw = args ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('plugins: arguments must be an object');
  const { op, topic, plugin, action, params, ...rest } = raw as Record<string, unknown>;
  const stray = Object.keys(rest).filter((k) => rest[k] !== undefined && rest[k] !== null && rest[k] !== '');
  if (stray.length) throw new Error(`plugins: unknown parameter(s) ${stray.join(', ')}`);
  if (op !== 'tools' && op !== 'call') {
    throw new Error(`plugins: op must be "tools" or "call", got ${givenValue(op)}`);
  }
  if (typeof topic !== 'string' || !topic.trim()) {
    throw new Error('plugins: topic is required — pass the hosted topic you are answering in (tasks list without a topic lists it under answering)');
  }
  const trimmedTopic = topic.trim();
  if (op === 'tools') {
    const extra = (['plugin', 'action', 'params'] as const).filter(
      (k) => (raw as Record<string, unknown>)[k] !== undefined && (raw as Record<string, unknown>)[k] !== null && (raw as Record<string, unknown>)[k] !== ''
    );
    if (extra.length) throw new Error(`plugins: ${extra.join(', ')} ${extra.length === 1 ? 'does' : 'do'} not apply to tools; it takes op and topic`);
    return { kind: 'plugin', topic: trimmedTopic, action: { kind: 'plugin-tools' } };
  }
  if (typeof plugin !== 'string' || !plugin.trim()) throw new Error('plugins: call needs plugin');
  if (typeof action !== 'string' || !action.trim()) throw new Error('plugins: call needs action');
  const parsedParams = parsePluginParams(params);
  return {
    kind: 'plugin',
    topic: trimmedTopic,
    action: {
      kind: 'plugin-call',
      plugin: plugin.trim(),
      action: action.trim(),
      ...(parsedParams !== undefined ? { params: parsedParams } : {}),
    },
  };
}

function nativeReverseAction(name: 'schedule' | 'send_file', args: unknown): ExternalAction {
  const raw = args ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${name}: arguments must be an object`);
  const { topic: rawTopic, ...rest } = raw as Record<string, unknown>;
  const topic = rawTopic === undefined || rawTopic === null || rawTopic === '' ? undefined : String(rawTopic);
  const action = toolAction(requireNativeTool(name), rest) as ReverseExternalCommand;
  return { kind: 'reverse', ...(topic ? { topic } : {}), action };
}

function messagesAction(args: unknown): ExternalAction {
  const { which, given } = parseActionArgs('messages', MESSAGES_ACTION_NAMES, MESSAGES_ACTIONS, args);
  const topic = given.topic === undefined ? undefined : String(given.topic);
  const rest = without(given, 'topic');
  if (which === 'ask') {
    const prompt = rest.prompt === undefined ? undefined : String(rest.prompt);
    if (!prompt) throw new Error('messages: ask needs prompt');
    const rawOpts = rest.options;
    const options = Array.isArray(rawOpts)
      ? rawOpts.map((v) => String(v).trim()).filter(Boolean)
      : typeof rawOpts === 'string'
        ? rawOpts.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
    let timeoutMs: number | undefined;
    if (rest.timeout !== undefined) {
      const n = Number(rest.timeout);
      if (!Number.isInteger(n)) throw new Error(`messages: timeout must be an integer, got ${JSON.stringify(rest.timeout)}`);
      timeoutMs = n;
    }
    const channelId = rest.channel === undefined ? undefined : String(rest.channel);
    return {
      kind: 'reverse',
      ...(topic ? { topic } : {}),
      action: { kind: 'ask', prompt, options, timeoutMs, channelId },
    };
  }
  const spec = MESSAGES_ACTIONS[which];
  const view: NativeTool = {
    name: 'messages',
    command: spec.command,
    description: '',
    positionals: {},
    options: spec.params.filter((p) => !['topic', 'text', 'messageId', 'emoji', 'name'].includes(p)),
  };
  const action = toolAction(view, rest) as ReverseExternalCommand;
  return { kind: 'reverse', ...(topic ? { topic } : {}), action };
}

function gatewayAction(args: unknown): ExternalAction {
  const { which, given } = parseActionArgs('gateway', GATEWAY_ACTION_NAMES, GATEWAY_ACTIONS, args);
  const spec = GATEWAY_ACTIONS[which];
  const view: NativeTool = {
    name: 'gateway',
    command: spec.command,
    description: '',
    positionals: {},
    options: spec.params.filter((p) => p !== 'name' && p !== 'ssh'),
  };
  const action = toolAction(view, given) as ReverseExternalCommand;
  return { kind: 'reverse', action };
}

function iterateSpec(): ReverseCommandSpec {
  const spec = REVERSE_COMMANDS.find((s) => s.usage.split(' ')[0] === 'iterate');
  if (!spec) throw new Error('internal: no iterate reverse command');
  return spec;
}

/** Split top-level ` | ` segments, keeping `|` inside parentheses intact. */
function splitTopLevelPipes(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (depth === 0 && text.slice(i, i + 3) === ' | ') {
      parts.push(text.slice(start, i).trim());
      start = i + 3;
      i += 2;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function formatNameList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

function stripActionFlags(part: string, flagActions: Map<string, string[]>): string {
  const verb = part.split(/\s+/)[0] ?? '';
  const cleaned = part.replace(/\s*\[--([a-z0-9-]+)(?:\s+[^\]]+)?\]/g, (_, rawFlag: string) => {
    const key = rawFlag.replace(/-([a-z])/g, (__, c: string) => c.toUpperCase());
    const verbs = flagActions.get(key) ?? [];
    if (verb && !verbs.includes(verb)) verbs.push(verb);
    flagActions.set(key, verbs);
    return '';
  });
  return cleaned.trim();
}

function iterateOptionDescription(key: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return raw
    .replace(/;\s*`?-`?\s+reads stdin(?=[;\s.(]|$)/gi, '')
    .replace(/\s*\(`?-`?\s+reads stdin\)/gi, '')
    .replace(/`?-`?\s+reads stdin;\s*/gi, '')
    .replace(/,?\s*`?-`?\s+reads stdin\b/gi, '')
    .replace(/;\s*""\s+for\b/g, `; use clear: [${JSON.stringify(key)}] for`)
    .replace(/""/g, `clear: [${JSON.stringify(key)}]`)
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function iterateDescription(raw: string): string {
  const colon = raw.indexOf(': ');
  const head = colon >= 0 ? raw.slice(0, colon) : raw;
  const flagActions = new Map<string, string[]>();
  const actions =
    colon >= 0
      ? splitTopLevelPipes(raw.slice(colon + 2))
          .filter((part) => !blockedIterateAction(part))
          .map((part) => stripActionFlags(part, flagActions))
      : [];
  const summary = actions.length ? `${head}: ${actions.join(' | ')}` : head;
  const flagSummary = flagActions.size
    ? `Pass ${formatNameList([...flagActions.keys()])} as separate parameters, not in args (${[...flagActions.entries()].map(([k, verbs]) => `${k}: ${verbs.join('/')}`).join('; ')}). `
    : 'Pass id, each, and all as separate parameters, not in args. ';
  return (
    `${summary}. ` +
    'Pass topic (the hosted topic you are in; tasks list without a topic shows it) and positional arguments after action in args as a string array. ' +
    flagSummary +
    'To clear a setting on set (such as only, workRules, checkRules, setup, checks, after), list its name in clear; empty strings on other parameters are ignored. ' +
    'Hand-in actions are not offered here; end your reply with a fenced code block instead.'
  );
}

/** Build the external `iterate` tool definition directly from the `iterate` spec in REVERSE_COMMANDS. */
export function iterateToolDefinition(spec: ReverseCommandSpec = iterateSpec()): McpTool {
  const properties: Record<string, Record<string, unknown>> = {
    topic: {
      type: 'string',
      description: 'The hosted topic you are in (e.g. web:main/3a9f0c12); required. Use tasks list without a topic if you do not know it.',
    },
    action: {
      type: 'string',
      description: 'The iterate action to run.',
    },
    args: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Positional arguments after action, one array element per argument (e.g. ["12", "13"] for accept, ["12", "before", "7"] for move, ["12", "reason"] for refuse, ["line 1\\nline 2"] for multiline add or page).',
    },
    clear: {
      type: 'array',
      items: { type: 'string' },
      description:
        'set: option names to clear to empty (e.g. ["only"], ["workRules", "checkRules", "setup", "checks", "after"]); kebab-case (work-rules) or camelCase (workRules) both work. Empty strings on other parameters are ignored.',
    },
  };
  for (const opt of spec.options.filter((o) => !o.cliOnly)) {
    const key = optionKey(opt);
    properties[key] = {
      type: isSwitch(opt) ? 'boolean' : 'string',
      description: iterateOptionDescription(key, opt.description),
    };
  }
  return {
    name: 'iterate',
    description: iterateDescription(spec.description),
    inputSchema: { type: 'object', properties, required: ['topic', 'action'], additionalProperties: false },
    annotations: TASKS_ANNOTATIONS,
  };
}

function parseIterateArgs(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  if (Array.isArray(raw)) {
    return raw.map((el) => {
      if (typeof el !== 'string' && typeof el !== 'number' && typeof el !== 'boolean') {
        throw new Error('iterate: args must be a list of strings');
      }
      return String(el);
    });
  }
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return [String(raw)];
  throw new Error('iterate: args must be a list of strings');
}

function parseIterateClear(raw: unknown, optionByKey: ReadonlyMap<string, ReverseOption>): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : undefined;
  if (!items) throw new Error('iterate: clear must be a list of option names');
  const keys: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') throw new Error('iterate: clear must be a list of option names');
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.replace(/^--/, '').replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    const opt = optionByKey.get(key);
    if (!opt || isSwitch(opt) || key === 'id') throw new Error(`iterate: cannot clear unknown option "${trimmed}"`);
    keys.push(key);
  }
  return keys;
}

function readIterateSwitch(name: string, v: unknown): true | undefined {
  if (v === true || v === 'true') return true;
  if (v === undefined || v === null || v === false || v === 'false' || v === '') return undefined;
  throw new Error(`iterate: ${name} is true or false`);
}

function readIterateOptions(
  given: Record<string, unknown>,
  options: readonly ReverseOption[],
  clearList: readonly string[]
): Record<string, unknown> {
  const opts: Record<string, unknown> = {};
  for (const opt of options) {
    const key = optionKey(opt);
    if (isSwitch(opt)) {
      if (readIterateSwitch(key, given[key])) opts[key] = true;
      continue;
    }
    const v = given[key];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      throw new Error(`iterate: ${key} must be a string`);
    }
    const s = String(v);
    opts[key] = opt.parse ? opt.parse(s) : s;
  }
  for (const key of clearList) {
    if (opts[key] !== undefined) throw new Error(`iterate: cannot both set and clear "${key}"`);
    opts[key] = '';
  }
  return opts;
}

/** Build an `iterate` external action directly through the `iterate` spec's own `build`. */
export function iterateActionFor(args: unknown, spec: ReverseCommandSpec = iterateSpec()): Extract<ExternalAction, { kind: 'iterate' }> {
  const raw = args ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('iterate: arguments must be an object');
  const given = raw as Record<string, unknown>;
  const options = spec.options.filter((o) => !o.cliOnly);
  const optionByKey = new Map(options.map((o) => [optionKey(o), o]));
  const known = new Set(['topic', 'action', 'args', 'clear', ...optionByKey.keys()]);
  const unknown = Object.keys(given).filter((k) => !known.has(k));
  if (unknown.length) throw new Error(`iterate: unknown parameter(s) ${unknown.join(', ')}; accepted: ${[...known].join(', ')}`);

  if (typeof given.topic !== 'string' || !given.topic.trim()) {
    throw new Error('iterate: topic is required — pass the hosted topic you are in (tasks list without a topic shows it)');
  }
  const topic = given.topic.trim();

  if (typeof given.action !== 'string' || !given.action.trim()) throw new Error('iterate: action is required');
  const blocked = blockedIterateAction(given.action);
  if (blocked) throw blockedIterateError(blocked);
  const verb = given.action.trim();

  const clearList = parseIterateClear(given.clear, optionByKey);
  if (clearList.length && verb.toLowerCase() !== 'set') throw new Error('iterate: clear only applies to action "set"');

  const extraArgs = parseIterateArgs(given.args);
  const opts = readIterateOptions(given, options, clearList);
  const built = spec.build([verb, ...extraArgs], opts);
  if (built.kind === 'iterate-hand-in') {
    const b = blockedIterateAction(built.words[0] ?? '');
    if (b) throw blockedIterateError(b);
  }
  return { kind: 'iterate', topic, action: built as IterateExternalCommand };
}

/**
 * The action named, and the parameters given for it — refused when one does not belong to it. A
 * parameter filled with "" or null is not given: models fill every optional one that way.
 */
function parseActionArgs<A extends string>(
  tool: string,
  names: readonly A[],
  actions: Record<A, { params: readonly string[] }>,
  args: unknown
): { which: A; given: Record<string, unknown> } {
  const raw = args ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${tool}: arguments must be an object`);
  const { action, ...rest } = raw as Record<string, unknown>;
  const present = Object.keys(rest).filter((k) => rest[k] !== undefined && rest[k] !== null && rest[k] !== '');
  const choices = names.join(', ');
  // Models do leave the action out of a call whose other fields are all there (Gemini, 2026-11-27),
  // then read "must be one of" as a garbled value; naming what arrived lets them see the gap.
  if (action === undefined || action === null || action === '') {
    throw new Error(`${tool}: action is required — one of ${choices}${present.length ? `; this call carried only ${present.join(', ')}` : ''}`);
  }
  if (typeof action !== 'string' || !(names as readonly string[]).includes(action)) {
    throw new Error(`${tool}: action must be one of ${choices}, got ${givenValue(action)}`);
  }
  const which = action as A;
  const params: readonly string[] = actions[which].params;
  const stray = present.filter((k) => !params.includes(k));
  if (stray.length) {
    throw new Error(
      `${tool}: ${stray.join(', ')} ${stray.length === 1 ? 'does' : 'do'} not apply to ${which}; it takes ${params.length ? params.join(', ') : 'nothing else'}`
    );
  }
  return { which, given: Object.fromEntries(present.map((k) => [k, rest[k]])) };
}

function givenValue(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v);
  return Array.isArray(v) ? 'a list' : `a ${typeof v}`;
}

/** The reverse command's own build, through a tool view offering only this action's options. */
function build(spec: TasksAction, args: Record<string, unknown>): TaskCommand {
  if (!spec.command) throw new Error('internal: this tasks action runs no reverse command');
  const view: NativeTool = {
    name: 'tasks',
    command: spec.command,
    description: '',
    positionals: {},
    // The positional (`text`, or a sub-task's `topic`) is the command's own; the rest are options.
    options: spec.params.filter((p) => p !== 'topic' && p !== 'text'),
  };
  return toolAction(view, args) as TaskCommand;
}

function without(args: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _drop, ...rest } = args;
  return rest;
}
