import type { IpcAction } from './protocol.js';
import { CHANNEL_OPTION, REVERSE_COMMANDS, channelOptionOf, type ReverseCommandSpec, type ReverseOption } from './commands.js';

/**
 * The reverse commands an agent gets as native tools — served over MCP by `fleetherd mcp`
 * (commands/mcp.ts), which the daemon hands to every ACP session in `session/new`.
 *
 * ── Why three, and why these three ────────────────────────────────────────────────────────────
 * A tool's definition is context the agent pays for whether or not it is used. Measured 2026-10-09:
 * on Claude Code (claude-agent-acp 0.81, which loads MCP tools in full at this size) the first two
 * cost about 1,030 input tokens per request — cached after the first, but every request. Codex
 * 0.159.2 lazy-loads MCP tools behind its own `tool_search`, and OpenCode 2.0.26 exposes them inside
 * its code tool (`tools.chat.send_file(…)`), so there they cost less and are found less directly.
 * So a tool has to earn its place by being something the agent could neither do without nor guess
 * exists:
 *  - `send_file` — the one thing a text reply cannot carry. A file has to be uploaded.
 *  - `schedule` — the one capability an agent reliably gets wrong without being told: asked for
 *    "every morning at 8", it reaches for its own harness's scheduler, which lives inside the agent
 *    process and dies with it (the gateway stops idle sessions after an hour, and on every restart).
 *  - `skills` (2026-11-06) — search and read the skill library. A library skill is linked nowhere,
 *    so no agent can guess it exists; the alternative, linking every skill, puts every description
 *    in every request, which past a few dozen costs more than this one definition. It offers only
 *    `search` and `show` (`options: []`): the writes stay CLI commands behind the bundled skill.
 * Everything else stays a CLI command behind the bundled skill, which costs one line of skill
 * description until it is needed (see HELP_TOPICS). The skill covers these as well, which is
 * what an agent that does not see the tools up front — codex, agy — ends up using.
 *
 * ── One source ────────────────────────────────────────────────────────────────────────────────
 * A tool is a view of its REVERSE_COMMANDS entry, not a second definition of it: the parameters are
 * the command's positionals and options, their descriptions are the option descriptions, and the
 * arguments go through the spec's own `build` — so a tool call is validated exactly as the same
 * command typed into a shell would be, and a new option reaches the tool without anyone remembering
 * to add it. What a tool adds is only what a shell user does not need spelled out: a description
 * written for a model, and the closed sets a few values are checked against anyway.
 *
 * Every parameter is a string. Values are passed to the option's `parse` exactly as commander would
 * pass them (a number the model sends is stringified first), which keeps one parser per option. A
 * repeatable option arrives as that one string, so its `build` must accept one: `skills patch
 * --replace` (the external entrance's trusted tool) reads it as SEARCH/REPLACE blocks.
 */
export interface NativeTool {
  /** The name the model calls. snake_case, which every harness's tool namespace accepts. */
  name: string;
  /** The REVERSE_COMMANDS entry this tool runs, by its command word. */
  command: string;
  description: string;
  /** Descriptions for the command's positionals, keyed by the names its usage string gives them. */
  positionals: Record<string, string>;
  /** Closed sets of accepted values, keyed by parameter name (positional or option). */
  enums?: Record<string, readonly string[]>;
  /**
   * The command's options the tool offers, by key; all of them (and `channel`) when absent. For a
   * command whose other actions the tool does not offer — `skills`, whose writes stay a CLI command
   * — the rest would be schema every request pays for and the model could only misuse.
   */
  options?: readonly string[];
}

/**
 * What the `skills` tool's search and show return — the half of its description that holds for any
 * model. The half before it is about the agent's own skill list, which a caller outside the gateway
 * does not have (ipc/external-tools.ts writes its own opening).
 */
export const SKILLS_TOOL_ACTIONS =
  'search: name is what you need, in a few words; up to 5 skills come back. ' +
  "show: name is a skill; its SKILL.md comes back whole with the list of its other files, which file reads one of.";

export const NATIVE_TOOLS: readonly NativeTool[] = [
  {
    name: 'send_file',
    command: 'send-file',
    description:
      'Send a file to the user: it is uploaded into the conversation as an attachment, and images are ' +
      'shown inline. Use it whenever what the user should get is a file (an image, a PDF, a log, an ' +
      'archive) rather than text.',
    positionals: { path: 'the file: absolute, or relative to your working directory (~ allowed)' },
  },
  {
    name: 'schedule',
    command: 'schedule',
    description:
      'A command longer than this turn can wait for (a build, a backup, a batch job): action ' +
      'background with bash — it runs now, outside your session, and you are woken here with its ' +
      'exit code and output when it ends; end your turn instead of polling it. Otherwise, tasks ' +
      'that run later or repeatedly — a prompt an agent answers, or a bash command — kept ' +
      'outside this session, so they survive restarts and idle shutdowns, unlike a session\'s own ' +
      'scheduler. A wait longer than this turn, or a result that should arrive later as a message, ' +
      'is a task here: a background process your shell starts dies with the session. Output goes to ' +
      'this conversation unless channel names another — except a bash task that wakes nobody, which ' +
      'opens a new topic per run unless channel or session says otherwise. If the time, time ' +
      'zone or destination is unclear, ask first. add needs cron or at, and prompt or bash; tag ' +
      'labels a task for the web UI task list (comma-separated, max 5); edit changes fields of an ' +
      'existing task and keeps its id and history; show, pause, resume, run (now, once) and rm ' +
      'take the id that add and list print. Inside a scheduled run, fail records that run as failed ' +
      'when you cannot do what it asks (a tool missing, data unavailable), with id carrying why.',
    positionals: {
      action: 'what to do',
      id: 'the task id, for show / edit / pause / resume / run / rm; for fail, why this run could not do its job',
    },
    enums: {
      action: ['background', 'add', 'list', 'show', 'edit', 'pause', 'resume', 'run', 'rm', 'fail'],
      session: ['fixed', 'new', 'daily'],
    },
  },
  {
    name: 'skills',
    command: 'skills',
    description:
      'The skill library. Most skills are not in your skill list: before work your listed skills do not ' +
      `cover, search here. ${SKILLS_TOOL_ACTIONS}`,
    positionals: {
      action: 'search or show',
      name: 'search: what you need, in a few words. show: the skill',
      file: 'show: one of the skill\'s other files (default SKILL.md)',
    },
    enums: { action: ['search', 'show'] },
    options: [],
  },
];

/** A positional as the usage string declares it: `<name>` is required, `[name]` is not. */
interface Positional {
  name: string;
  required: boolean;
}

function specOf(tool: NativeTool): ReverseCommandSpec {
  const spec = REVERSE_COMMANDS.find((s) => s.usage.split(' ')[0] === tool.command);
  if (!spec) throw new Error(`internal: tool ${tool.name} names no reverse command "${tool.command}"`);
  return spec;
}

function positionalsOf(spec: ReverseCommandSpec): Positional[] {
  return spec.usage
    .split(' ')
    .slice(1)
    .map((t) => ({ name: t.slice(1, -1), required: t.startsWith('<') }));
}

/**
 * The key commander gives an option's value, which is the key `build` reads: the long flag,
 * camel-cased (`--channel <id>` → `channel`, `--dry-run` → `dryRun`).
 */
export function optionKey(opt: ReverseOption): string {
  const long = /--([a-z0-9-]+)/i.exec(opt.flags)?.[1];
  if (!long) throw new Error(`internal: option "${opt.flags}" has no long flag`);
  return long.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

function optionsOf(spec: ReverseCommandSpec, tool?: NativeTool): ReverseOption[] {
  const all = [...spec.options, channelOptionOf(spec) ?? CHANNEL_OPTION];
  return tool?.options ? all.filter((o) => tool.options!.includes(optionKey(o))) : all;
}

/** JSON Schema for a tool's arguments, as MCP `tools/list` carries it. */
export function toolInputSchema(tool: NativeTool): Record<string, unknown> {
  const spec = specOf(tool);
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  const prop = (name: string, description: string | undefined, type = 'string'): Record<string, unknown> => ({
    type,
    ...(description ? { description } : {}),
    ...(tool.enums?.[name] ? { enum: [...tool.enums[name]] } : {}),
  });
  for (const p of positionalsOf(spec)) {
    properties[p.name] = prop(p.name, tool.positionals[p.name]);
    if (p.required) required.push(p.name);
  }
  for (const opt of optionsOf(spec, tool)) {
    const key = optionKey(opt);
    properties[key] = prop(key, opt.description, isSwitch(opt) ? 'boolean' : 'string');
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

/**
 * An option that takes no value (`--reply`, `--full`): commander gives it `true`, and so does a
 * tool call — a boolean, or the string a model may send instead. Every other option is a string.
 */
export function isSwitch(opt: ReverseOption): boolean {
  return !/[<[]/.test(opt.flags);
}

/** A switch's value from a tool call: true, or absent (undefined) for false and its spellings. */
function switchValue(name: string, v: unknown, tool: string): true | undefined {
  if (v === true || v === 'true') return true;
  if (v === undefined || v === null || v === false || v === 'false' || v === '') return undefined;
  throw new Error(`${tool}: ${name} is true or false`);
}

/**
 * Turn one tool call's arguments into the IpcAction the same command would build from a shell.
 *
 * Throws a message written for the model on anything the schema promised to refuse — an unknown
 * parameter, a missing required one, a value outside its set — and lets `build` refuse the rest
 * (e.g. `cron` on `schedule list`), so the tool and the CLI reject the same calls with the same words.
 *
 * An empty string or null counts as absent: models fill optional parameters with them, and treating
 * `cron: ""` on a `list` as "a cron was given" would refuse a call that asked for nothing wrong.
 * `tag` is the exception — `schedule edit --tag ""` is how a task's tags are cleared, so that one
 * empty value is passed through and becomes an empty list.
 */
export function toolAction(tool: NativeTool, args: unknown): IpcAction {
  const spec = specOf(tool);
  const input = args ?? {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error(`${tool.name}: arguments must be an object`);
  const given = input as Record<string, unknown>;

  const positionals = positionalsOf(spec);
  const options = optionsOf(spec, tool);
  const known = new Set([...positionals.map((p) => p.name), ...options.map(optionKey)]);
  const unknown = Object.keys(given).filter((k) => !known.has(k));
  if (unknown.length) {
    throw new Error(`${tool.name}: unknown parameter(s) ${unknown.join(', ')}; accepted: ${[...known].join(', ')}`);
  }

  // An empty tag clears a set only where tags can be set; on any other action the model's habit
  // of filling every optional parameter with "" must not turn into a refusal.
  const action = typeof given.action === 'string' ? given.action : '';
  const value = (name: string): string | undefined => {
    const v = given[name];
    if (v === undefined || v === null) return undefined;
    if (v === '' && !(name === 'tag' && (action === 'add' || action === 'edit'))) return undefined;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      throw new Error(`${tool.name}: ${name} must be a string`);
    }
    const s = String(v);
    const allowed = tool.enums?.[name];
    if (allowed && !allowed.includes(s)) throw new Error(`${tool.name}: ${name} must be one of ${allowed.join(', ')}`);
    return s;
  };

  const pos: string[] = [];
  for (const p of positionals) {
    const v = value(p.name);
    if (v === undefined) {
      if (p.required) throw new Error(`${tool.name}: ${p.name} is required`);
      // A later positional cannot be given without this one; none of the usages here has one.
      break;
    }
    pos.push(v);
  }

  const opts: Record<string, unknown> = {};
  for (const opt of options) {
    const key = optionKey(opt);
    if (isSwitch(opt)) {
      const on = switchValue(key, given[key], tool.name);
      if (on) opts[key] = true;
      continue;
    }
    const v = value(key);
    if (v !== undefined) opts[key] = opt.parse ? opt.parse(v) : v;
  }
  return spec.build(pos, opts);
}

export function findNativeTool(name: string): NativeTool | undefined {
  return NATIVE_TOOLS.find((t) => t.name === name);
}

/** How many library skills the `skills` tool's description names before it falls back to counts. */
export const LIBRARY_NAMES_MAX = 40;

/**
 * The daemon's refusal of every `skills` action from a private agent's session (daemon-reverse.ts),
 * matched verbatim by `fleetherd mcp` (commands/mcp.ts listTools) to leave the tool out: the server
 * cannot otherwise tell whose session it serves, locally or through a host's shim.
 */
export const PRIVATE_NO_SKILLS = 'skills are not available to a private agent';

/**
 * From the daemon's `skills categories` answer: `In the library: 协作: grilling, siyuan-notes;
 * other: email-reader.` — the library skills that reach this agent, by category — or
 * `In the library: 运维 6, 开发 2, other 3.` past `maxNames` names, or from a daemon that
 * does not send names. Empty when the library has nothing for this agent.
 */
export function libraryLine(result: unknown, maxNames = LIBRARY_NAMES_MAX): string {
  const r = result as { library?: number; categories?: Array<{ name: string; count: number; library?: unknown }> } | undefined;
  if (!r?.library || !Array.isArray(r.categories) || r.categories.length === 0) return '';
  const named = r.categories.map((c) => ({
    name: c.name,
    skills: Array.isArray(c.library) ? c.library.filter((n): n is string => typeof n === 'string') : undefined,
  }));
  if (named.every((c) => c.skills !== undefined)) {
    const total = named.reduce((n, c) => n + c.skills!.length, 0);
    if (total === 0) return '';
    if (total <= maxNames) {
      return `In the library: ${named
        .filter((c) => c.skills!.length > 0)
        .map((c) => `${c.name}: ${c.skills!.join(', ')}`)
        .join('; ')}.`;
    }
  }
  return `In the library: ${r.categories.map((c) => `${c.name} ${c.count}`).join(', ')}.`;
}
