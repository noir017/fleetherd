import { z } from 'zod';
import type { InboundMessage, IterateTyped } from '../types.js';
import type { PluginMcpToolDescriptor } from './plugin-tool-schema.js';

/**
 * IPC protocol for reverse commands (daemon <-> short-lived CLI process, unix
 * socket, newline-delimited JSON).
 *
 * Reverse commands (send-file / reply / react / fetch-messages …) don't connect to
 * the platform directly; they connect back to the daemon, which resolves them via
 * "turn token -> current session channel" and executes.
 *
 * Trust boundary: the peer is an arbitrary short-lived process (the agent subprocess)
 * and its JSON is untrusted. So before dispatch in server.ts we must validate
 * structure at runtime with this file's zod schema (parseIpcRequest), never
 * `as IpcRequest` blindly — a malformed/missing-field action would otherwise carry
 * undefined all the way down to the platform call layer.
 */

/** Optional channel: empty = current session. Empty string is illegal (treated as unset), hence min(1). */
const channelId = z.string().min(1).optional();

/** `task-new --option`: setting id → value, none blank. The model is `--model`'s, which a harness applies differently. */
const TaskOptionsSchema = z
  .record(
    z.string().regex(/\S/).max(100).refine((k) => k !== 'model', 'the model is set with model, not options'),
    z.string().regex(/\S/).max(500)
  )
  .refine((o) => Object.keys(o).length > 0 && Object.keys(o).length <= 20, 'options names 1 to 20 settings');

/**
 * How long an unanswered `ask` waits before giving up, when the caller names no `--timeout`.
 *
 * Lives in the protocol rather than in either side because BOTH sides need it and they need the
 * same number: the daemon arms its timer with it, and the CLI sizes its own socket deadline as this
 * plus a margin. Default is 1 hour (3,600,000ms), matching session.idleTimeoutMs.
 */
export const DEFAULT_ASK_TIMEOUT_MS = 3_600_000;

/**
 * How long an unanswered `ask` waits before sending an intermediate reminder notice.
 * Default is 30 minutes (1,800,000ms).
 */
export const DEFAULT_ASK_REMINDER_MS = 1_800_000;

/**
 * Intermediate reminder message sent when a question has been pending with no answer for 30 minutes.
 */
export const DEFAULT_ASK_REMINDER_TEXT =
  '⏳ Still waiting for a response to the question above (30 minutes elapsed). Click an option or type a reply; the question will automatically close after 1 hour.';

/** Extra socket-deadline headroom the CLI adds on top of the ask timeout, so the daemon gives up first. */
export const ASK_CLIENT_TIMEOUT_MARGIN_MS = 10_000;

/**
 * The longest `schedule run --wait` may wait, in milliseconds.
 *
 * Here for the reason the ask timeout is: the CLI refuses a longer wait in words the caller can act
 * on, and the boundary refuses the same number — one constant, so the two cannot drift apart.
 */
export const MAX_RUN_WAIT_MS = 60 * 60_000;

/** Most rows `schedule list --archived` prints. */
export const MAX_ARCHIVED_ROWS = 1000;

/**
 * How many topic rows `channels` returns when the caller names no `--limit`. Here for the reason the
 * ask timeout is: the CLI prints it in its help line and the daemon applies it, and they must agree.
 * Thirty is a screenful of recent work; the live deployment had 335 conversations on 2026-09-30.
 */
export const DEFAULT_CHANNEL_LIMIT = 30;

/** A file the web UI published, by its token: what `f/<token>` names (webui/room.ts `publish`). */
export const PUBLISHED_FILE_TOKEN_RE = /^[0-9a-f]{32}$/;

/**
 * The token in what an agent was given for a published file: the bare token, `f/<token>` (what
 * `fetch-messages` prints), a page link `https://…/f/<token>` or its reader `…/view/<token>`.
 * Undefined for anything else, so a typo is refused before it reaches the daemon.
 */
export function publishedFileToken(ref: string): string | undefined {
  const s = ref.trim();
  if (PUBLISHED_FILE_TOKEN_RE.test(s)) return s;
  const m = /(?:^|\/)(?:f|view)\/([0-9a-f]{32})(?:[?#].*)?$/.exec(s);
  return m?.[1];
}

/** Response body for fetch-file: where the file was written, on the agent's own machine. */
export interface FetchFileResult {
  path: string;
  name: string;
  size: number;
}

/** One `skills patch --replace` edit: `old` must occur exactly once in SKILL.md (skills-store.ts). */
export interface SkillReplacement {
  old: string;
  new: string;
}

/** How many replacements one `skills patch --replace` may carry; the CLI refuses more in words. */
export const SKILL_REPLACE_MAX = 50;

/** Max JSON payload size (bytes) for `fleetherd plugin-call` params and stdin. */
export const PLUGIN_CALL_MAX_PARAMS_BYTES = 64 * 1024;

/** Default timeout (ms) for a session-authenticated plugin action call. */
export const PLUGIN_CALL_DEFAULT_TIMEOUT_MS = 5_000;

/** Upper bound (ms) for a single plugin action call timeout. */
export const PLUGIN_CALL_MAX_TIMEOUT_MS = 30_000;

/** Client IPC headroom on top of the daemon's plugin-call timeout so the daemon cancels first (5s + 0.8s < 6s). */
export const PLUGIN_CALL_CLIENT_TIMEOUT_MARGIN_MS = 800;

export type PluginCallErrorCode =
  | 'invalid_params'
  | 'plugin_unavailable'
  | 'action_not_found'
  | 'plugin_rejected'
  | 'timeout';

/** Distinct process exit codes for `fleetherd plugin-call` so wrapper scripts can branch without parsing stderr. */
export const PLUGIN_CALL_EXIT_CODES: Readonly<Record<PluginCallErrorCode, number>> = {
  invalid_params: 2,
  plugin_unavailable: 3,
  action_not_found: 4,
  plugin_rejected: 5,
  timeout: 6,
};

export type PluginCallResult =
  | { ok: true; result: unknown }
  | { ok: false; code: PluginCallErrorCode; error: string; rpcCode?: number };

export interface PluginToolsResult {
  tools: PluginMcpToolDescriptor[];
}

/** One running plugin's session actions this conversation may call, as its manifest declares them. */
export interface PluginActionsEntry {
  plugin: string;
  actions: Array<{ id: string; title: string; params?: string }>;
}

export interface PluginActionsResult {
  plugins: PluginActionsEntry[];
}

/**
 * Zod schema per action kind. Each arm maps one-to-one to the IpcAction union below;
 * a new action must be added in both, kept aligned at compile time via z.infer.
 * strict() rejects extra fields, narrowing the trusted input surface.
 */
const TypedText = z.string().max(60_000).optional();
/** An iteration's settings as typed: core/iterate-typed.ts reads them, by the same rules as the web UI's. */
const IterateTypedSchema = z
  .object({
    name: TypedText,
    main: TypedText,
    worker: TypedText,
    reviewer: TypedText,
    look: TypedText,
    'look-max': TypedText,
    hours: TypedText,
    lines: TypedText,
    verify: TypedText,
    merge: TypedText,
    only: TypedText,
    'work-rules': TypedText,
    'check-rules': TypedText,
    setup: TypedText,
    checks: TypedText,
    after: TypedText,
    'after-auto': TypedText,
    'card-at': TypedText,
    'quota-floor': TypedText,
    'daily-tokens': TypedText,
  } satisfies Record<keyof IterateTyped, typeof TypedText>)
  .strict();

const IpcActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('send-message'), channelId, text: z.string() }).strict(),
  z
    .object({ kind: z.literal('reply'), messageId: z.string().min(1), channelId, text: z.string() })
    .strict(),
  z
    .object({ kind: z.literal('edit-message'), messageId: z.string().min(1), channelId, text: z.string() })
    .strict(),
  z
    .object({
      kind: z.literal('send-file'),
      path: z.string().min(1),
      name: z.string().optional(),
      caption: z.string().optional(),
      channelId,
    })
    .strict(),
  z
    .object({
      kind: z.literal('react'),
      messageId: z.string().min(1),
      emoji: z.string().min(1),
      channelId,
    })
    .strict(),
  z.object({ kind: z.literal('delete'), messageId: z.string().min(1), channelId }).strict(),
  z
    .object({
      kind: z.literal('fetch-messages'),
      channelId,
      limit: z.number().int().positive().optional(),
      before: z.string().min(1).optional(),
      // Presentation-only: which columns the CLI renders to stdout. The daemon returns full
      // messages regardless; field selection + truncation + TOON happen at the CLI boundary.
      fields: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('create-thread'),
      messageId: z.string().min(1),
      name: z.string().min(1),
      channelId,
    })
    .strict(),
  z
    .object({
      kind: z.literal('ask'),
      prompt: z.string(),
      options: z.array(z.string()),
      channelId,
      timeoutMs: z.number().int().positive().optional(),
    })
    .strict(),
  // Reads the calling conversation's own transcripts only — there is no channel override, because
  // the log is keyed by conversation, and another conversation's voice notes are not this agent's.
  z.object({ kind: z.literal('voice-log'), limit: z.number().int().positive().optional() }).strict(),
  // No channelId for the same reason: what may be fetched is decided by the calling conversation.
  z
    .object({
      kind: z.literal('fetch-file'),
      file: z.string().regex(PUBLISHED_FILE_TOKEN_RE),
      out: z.string().min(1).optional(),
    })
    .strict(),
  // Lists places, so it has no target of its own — no channelId, for the same reason voice-log has none.
  z
    .object({
      kind: z.literal('list-channels'),
      platform: z.string().min(1).optional(),
      query: z.string().min(1).optional(),
      limit: z.number().int().positive().optional(),
    })
    .strict(),
  // channelId here is where the task's output goes (and, for a fixed session, the conversation it
  // runs in). Which of prompt/bash, cron/at is present — and every rule linking them — is checked by
  // core/schedule.ts buildTask, which can say which flag is wrong; the boundary checks shape only.
  z
    .object({
      kind: z.literal('schedule-add'),
      channelId,
      name: z.string().min(1).max(200).optional(),
      // Shape only: core/schedule.ts normalizeTags owns the trim/lowercase/dedupe and the limits.
      tags: z.array(z.string().max(200)).max(50).optional(),
      priority: z.number().int().safe().optional(),
      cron: z.string().min(1).max(200).optional(),
      at: z.string().min(1).max(100).optional(),
      tz: z.string().min(1).max(64).optional(),
      prompt: z.string().min(1).max(20_000).optional(),
      bash: z.string().min(1).max(20_000).optional(),
      agent: z.string().min(1).optional(),
      session: z.enum(['fixed', 'new', 'daily']).optional(),
      cwd: z.string().min(1).optional(),
      host: z.string().min(1).max(64).optional(),
      model: z.string().min(1).max(200).optional(),
      timeoutMs: z.number().int().positive().optional(),
      notify: z.string().min(1).max(100).optional(),
      notifyChannels: z.array(z.string().min(1).max(200)).max(20).optional(),
      wake: z.boolean().optional(),
      wakeOn: z.string().min(1).max(100).optional(),
      wakeMax: z.number().int().positive().max(100).optional(),
      wakePrompt: z.string().min(1).max(20_000).optional(),
      // Shape only: core/schedule.ts withReason reads a blank one as none, and says how long one may be.
      keepContext: z.string().max(20_000).optional(),
      iterate: z.string().min(1).max(64).nullable().optional(),
    })
    .strict(),
  // The same fields as schedule-add, plus the task's id. `channelId` moves the task: it is where its
  // output goes from now on, resolved like add's (and, without it, the task keeps its own target).
  // Cross-field rules — a prompt turning a bash task into a prompt one, a session the new shape has
  // no place for — are core/schedule.ts editTask's, exactly as buildTask's are for add.
  z
    .object({
      kind: z.literal('schedule-edit'),
      id: z.string().min(1),
      channelId,
      session: z.enum(['fixed', 'new', 'daily']).optional(),
      name: z.string().min(1).max(200).optional(),
      /** An empty list clears the task's tags; absent keeps them. */
      tags: z.array(z.string().max(200)).max(50).optional(),
      priority: z.number().int().safe().optional(),
      cron: z.string().min(1).max(200).optional(),
      at: z.string().min(1).max(100).optional(),
      tz: z.string().min(1).max(64).optional(),
      prompt: z.string().min(1).max(20_000).optional(),
      bash: z.string().min(1).max(20_000).optional(),
      agent: z.string().min(1).optional(),
      cwd: z.string().min(1).optional(),
      host: z.string().min(1).max(64).optional(),
      model: z.string().min(1).max(200).optional(),
      timeoutMs: z.number().int().positive().optional(),
      notify: z.string().min(1).max(100).optional(),
      notifyChannels: z.array(z.string().max(200)).max(20).optional(),
      wake: z.boolean().optional(),
      wakeOn: z.string().min(1).max(100).optional(),
      wakeMax: z.number().int().positive().max(100).optional(),
      wakePrompt: z.string().min(1).max(20_000).optional(),
      // Shape only: core/schedule.ts withReason reads a blank one as none, and says how long one may be.
      keepContext: z.string().max(20_000).optional(),
      iterate: z.string().min(1).max(64).nullable().optional(),
    })
    .strict(),
  z.object({ kind: z.literal('schedule-list'), id: z.string().min(1).optional(), archived: z.number().int().min(1).max(MAX_ARCHIVED_ROWS).optional() }).strict(),
  z.object({ kind: z.literal('schedule-log'), id: z.string().min(1), run: z.number().int().positive().max(1000).optional() }).strict(),
  // From inside a scheduled run: the conversation it is asked from is the run (ScheduleService.fail).
  z.object({ kind: z.literal('schedule-fail'), reason: z.string().trim().min(1).max(2_000) }).strict(),
  // About the whole deployment: no target, so no channelId.
  z.object({ kind: z.literal('reload-config') }).strict(),
  // The hosts (pods) agents run on (daemon/pod-admin.ts). The daemon validates the values in full;
  // these bounds only keep a malformed request from carrying a megabyte.
  z.object({ kind: z.literal('pod-list') }).strict(),
  z
    .object({
      kind: z.literal('pod-add'),
      name: z.string().min(1).max(32),
      ssh: z.string().min(1).max(300),
      hostKey: z.string().min(1).max(16_000),
    })
    .strict(),
  z.object({ kind: z.literal('pod-remove'), name: z.string().min(1).max(32) }).strict(),
  // The gateway's own skills (daemon/skills-store.ts). `action` decides which of the optional
  // fields matter; the store validates names, paths, versions and content in full, with a message
  // that says what is wrong. Bounds here only keep a malformed request from carrying a megabyte.
  z
    .object({
      kind: z.literal('skills'),
      action: z.enum([
        'list',
        'search',
        'categories',
        'show',
        'create',
        'patch',
        'write-file',
        'remove-file',
        'category',
        'archive',
        'restore',
        'pin',
        'unpin',
        'history',
        'revert',
      ]),
      name: z.string().min(1).max(64).optional(),
      file: z.string().min(1).max(300).optional(),
      version: z.string().min(1).max(64).optional(),
      content: z.string().max(1_048_576).optional(),
      description: z.string().min(1).max(2_000).optional(),
      body: z.string().max(32_000).optional(),
      category: z.string().max(64).optional(),
      id: z.string().min(1).max(64).optional(),
      query: z.string().min(1).max(500).optional(),
      again: z.boolean().optional(),
      raw: z.boolean().optional(),
      replace: z
        .array(z.object({ old: z.string().min(1).max(65_536), new: z.string().max(65_536) }).strict())
        .min(1)
        .max(SKILL_REPLACE_MAX)
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('schedule-op'),
      id: z.string().min(1),
      op: z.enum(['remove', 'pause', 'resume', 'run']),
      /** `run` only: wait this long for the run to end before answering (see ScheduleOpResult). */
      waitMs: z.number().int().positive().max(MAX_RUN_WAIT_MS).optional(),
    })
    .strict(),
  // Sub-agents (daemon/delegation.ts). None takes a channelId: they act from the asking conversation
  // on the topics it opened, each named as `topic`, and the daemon refuses any other. Bounds are
  // generous but present — `text` is a whole task, written for an agent that has seen nothing else.
  /** With `agent`, that one agent in full, read off a session started to ask it (TaskAgentDetail). */
  z.object({ kind: z.literal('task-agents'), agent: z.string().min(1).max(100).optional() }).strict(),
  z.object({ kind: z.literal('task-list'), limit: z.number().int().positive().max(200).optional() }).strict(),
  z
    .object({
      kind: z.literal('task-new'),
      agent: z.string().min(1).max(100).optional(),
      text: z.string().min(1).max(20_000),
      cwd: z.string().min(1).max(4_096).optional(),
      title: z.string().min(1).max(200).optional(),
      model: z.string().min(1).max(200).optional(),
      /** `--option`: the agent's own ACP settings (SessionOption) by id, e.g. `account`. */
      options: TaskOptionsSchema.optional(),
      /**
       * `--review-by`: the agent that reviews the work on its own whenever one of its turns ends
       * with new commits (delegation.ts, the review loop). Comes with `review`, its whole task.
       */
      reviewBy: z.string().min(1).max(100).optional(),
      review: z.string().min(1).max(20_000).optional(),
      /** How many times the review may send the work back on its own before the asking agent is told. */
      rounds: z.number().int().min(1).max(10).optional(),
      /**
       * `--worktree [name]`: create `<repo>/.worktrees/<name>` on a new branch when the part starts.
       * `true` derives the name from `title`; a string names it explicitly.
       */
      worktree: z.union([z.literal(true), z.string().min(1).max(120)]).optional(),
    })
    .strict(),
  // A reviewer the review loop started answers with this, from its own topic, before its turn ends.
  z.object({ kind: z.literal('task-verdict'), verdict: z.enum(['pass', 'nits', 'changes']) }).strict(),
  z
    .object({
      kind: z.literal('task-send'),
      topic: z.string().min(1).max(200),
      text: z.string().min(1).max(20_000),
      interrupt: z.boolean().optional(),
      /**
       * Another of this conversation's topics, whose last normally-ended reply is attached to the
       * message whole (`task-send --forward`). The daemon refuses one this conversation did not
       * open, like `topic` itself.
       */
      forward: z.string().min(1).max(200).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('task-read'),
      topic: z.string().min(1).max(200),
      limit: z.number().int().positive().max(100).optional(),
      full: z.boolean().optional(),
      // task-read's own `--tail`: the last n lines of each message. Not sessions read's, which
      // counts tool rows and is refused without --role tool (ipc/commands.ts).
      tail: z.number().int().positive().max(500).optional(),
      // The library's read filters, shared with `sessions read` (READ_FILTER_OPTIONS).
      role: z.enum(['user', 'agent', 'tool']).optional(),
      turn: z.string().min(1).max(20).optional(),
      turns: z.number().int().positive().optional(),
      since: z.number().int().positive().optional(),
      grep: z.string().min(1).max(200).optional(),
      /** The last normally-ended turn's reply, whole — stands alone, selecting the turn itself. */
      reply: z.boolean().optional(),
    })
    .strict(),
  // An iteration's agent hands in: `words` are the command's (`next`, `verdict pass`, `move 12 before 7`), read with the
  // text by core/iterate-hand-in.ts parseHandIn, as a block at the end of a reply is.
  z
    .object({
      kind: z.literal('iterate-hand-in'),
      // One word may be all that stood on the line before a text of several lines.
      words: z.array(z.string().min(1).max(400)).min(1).max(4),
      text: z.string().max(60_000),
      /** Target iteration when acting on its list (`add|move|decline|pause`) from outside its topic. */
      id: z.string().min(1).max(40).optional(),
      /** `add --each`: each non-empty line is added as its own job. */
      each: z.literal(true).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('iterate-list') }).strict(),
  z.object({ kind: z.literal('iterate-show'), id: z.string().min(1).max(40).optional() }).strict(),
  z.object({ kind: z.literal('iterate-page'), id: z.string().min(1).max(40).optional() }).strict(),
  // Always the page of the iteration it is sent from: it names none.
  z.object({ kind: z.literal('iterate-page-write'), text: z.string().max(60_000) }).strict(),
  z
    .object({
      kind: z.literal('iterate-records'),
      id: z.string().min(1).max(40).optional(),
      /** `12` for a job, `r3` for a round that found none. */
      job: z.string().regex(/^r?\d{1,9}$/).optional(),
      all: z.boolean().optional(),
    })
    .strict(),
  // Done for the person who asked for it, or once they tap a card (daemon/iterate-asked.ts, security invariant 6).
  z.object({ kind: z.literal('iterate-set'), id: z.string().min(1).max(40).optional(), typed: IterateTypedSchema }).strict(),
  z
    .object({
      kind: z.literal('iterate-new'),
      dir: z.string().min(1).max(4096),
      host: z.string().min(1).max(200).optional(),
      direction: z.string().max(60_000).optional(),
      inPlace: z.literal(true).optional(),
      typed: IterateTypedSchema,
    })
    .strict(),
  z.object({ kind: z.literal('iterate-start'), id: z.string().min(1).max(40).optional() }).strict(),
  z.object({ kind: z.literal('iterate-resume'), id: z.string().min(1).max(40).optional() }).strict(),
  z
    .object({
      kind: z.literal('iterate-op'),
      id: z.string().min(1).max(40).optional(),
      op: z.discriminatedUnion('op', [
        z.object({ op: z.literal('accept'), items: z.array(z.number().int().positive().max(99_999)).min(1).max(100) }).strict(),
        z.object({ op: z.literal('refuse'), item: z.number().int().positive().max(99_999), reason: z.string().min(1).max(60_000) }).strict(),
        z.object({ op: z.literal('back'), item: z.number().int().positive().max(99_999), text: z.string().min(1).max(60_000) }).strict(),
        z.object({ op: z.literal('skip'), item: z.number().int().positive().max(99_999).optional(), reason: z.string().max(60_000).optional() }).strict(),
        z.object({ op: z.literal('go'), item: z.number().int().positive().max(99_999).optional() }).strict(),
        z.object({ op: z.literal('after') }).strict(),
        z.object({ op: z.literal('when'), item: z.number().int().positive().max(99_999), at: z.string().min(1).max(200).nullable() }).strict(),
        z.object({ op: z.literal('verify'), item: z.number().int().positive().max(99_999), need: z.boolean() }).strict(),
        z.object({ op: z.literal('routineList') }).strict(),
        z
          .object({
            op: z.literal('routine'),
            cron: z.string().min(1).max(200),
            what: z.string().min(1).max(8000),
            verify: z.string().min(1).max(8000),
            done: z.string().min(1).max(8000).optional(),
            touches: z.array(z.string().min(1).max(500)).max(50).optional(),
            check: z.boolean().optional(),
            off: z.boolean().optional(),
          })
          .strict(),
        z
          .object({
            op: z.literal('routineEdit'),
            id: z.string().min(1).max(40),
            cron: z.string().min(1).max(200).optional(),
            what: z.string().min(1).max(8000).optional(),
            verify: z.string().min(1).max(8000).optional(),
            done: z.string().min(1).max(8000).nullable().optional(),
            touches: z.array(z.string().min(1).max(500)).max(50).nullable().optional(),
            check: z.boolean().nullable().optional(),
            off: z.boolean().optional(),
          })
          .strict(),
        z.object({ op: z.literal('routineDrop'), id: z.string().min(1).max(40) }).strict(),
      ]),
    })
    .strict(),
  z.object({ kind: z.literal('iterate-jobs'), id: z.string().min(1).max(40).optional(), n: z.number().int().positive().max(99_999).optional() }).strict(),
  z.object({ kind: z.literal('task-status'), topic: z.string().min(1).max(200) }).strict(),
  z.object({ kind: z.literal('task-stop'), topic: z.string().min(1).max(200) }).strict(),
  // The conversation library (history/store.ts). A search query is words, not SQL; the bounds
  // only keep a malformed request from carrying a megabyte. None takes a channel: the library is
  // every conversation the gateway has carried, and a target would mean "search somewhere else".
  z
    .object({
      kind: z.literal('sessions-search'),
      query: z.string().min(1).max(2_000),
      agent: z.string().min(1).max(100).optional(),
      days: z.number().int().positive().max(3_650).optional(),
      limit: z.number().int().positive().max(100).optional(),
      tools: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('sessions-read'),
      session: z.string().min(1).max(200),
      around: z.number().int().positive().optional(),
      window: z.number().int().min(0).max(100).optional(),
      // The read filters. `turn` is a word (`last`/`done`) or a turn number as text, so one field
      // carries both without a second flag; the store validates which it is and says so.
      role: z.enum(['user', 'agent', 'tool']).optional(),
      turn: z.string().min(1).max(20).optional(),
      // No upper bound here: the store keeps the newest 100 and says so in the answer's note,
      // which is more useful to an agent than a schema rejection naming a number it cannot see.
      // The lower bound is stated for the same reason — "too small" alone does not say what to
      // ask for.
      turns: z.number().int().positive('must be at least 1 (the store keeps the newest 100)').optional(),
      since: z.number().int().positive().optional(),
      grep: z.string().min(1).max(200).optional(),
      tail: z.number().int().positive().max(500).optional(),
      // The newest n rows, as `task-read --limit` means it. A row filter of its own, so it is
      // refused beside --since, which reads forward from a cursor.
      limit: z.number().int().positive().max(500).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('sessions-list'),
      days: z.number().int().positive().max(3_650).optional(),
      limit: z.number().int().positive().max(200).optional(),
      /** Resume after this conversation id: the page before it ended there (`sessions list --before`). */
      before: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('sessions-send'),
      session: z.string().min(1).max(200),
      text: z
        .string()
        .min(1)
        .max(20_000)
        .refine((s) => s.trim().length > 0, 'text must not be blank'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('plugin-call'),
      plugin: z.string().min(1).max(64),
      action: z.string().min(1).max(128),
      params: z.record(z.string(), z.unknown()).optional(),
      timeoutMs: z.number().int().positive().max(PLUGIN_CALL_MAX_TIMEOUT_MS).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('plugin-tools'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('plugin-actions'),
      plugin: z.string().min(1).max(64).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('plugin-manage'),
      op: z.enum(['list', 'enable', 'disable', 'settings', 'set', 'instructions']),
      plugin: z.string().min(1).max(64).optional(),
      values: z.record(z.string(), z.unknown()).optional(),
      unset: z.array(z.string().min(1).max(128)).max(100).optional(),
      expectedRevision: z.number().int().min(0).optional(),
      subop: z.enum(['get', 'propose', 'proposals', 'versions', 'apply', 'reject', 'rollback']).optional(),
      content: z.string().max(64 * 1024).optional(),
      reason: z.string().min(1).max(512).optional(),
      proposalId: z.string().min(1).max(128).optional(),
      baseVersion: z.number().int().min(0).optional(),
      targetVersion: z.number().int().min(0).optional(),
      ttlMs: z.number().int().positive().max(7 * 24 * 60 * 60 * 1000).optional(),
      status: z.enum(['pending', 'applied', 'rejected', 'expired', 'superseded']).optional(),
      confirm: z.boolean().optional(),
    })
    .strict(),
]);

const IpcRequestSchema = z
  .object({
    token: z.string().min(1),
    action: IpcActionSchema,
  })
  .strict();

/**
 * Security invariant 2: peer JSON enters only through here, never by a cast.
 * Validate one IPC request from the peer. On success returns a type-safe IpcRequest;
 * on failure returns an error with the offending path (for the server to reply { ok:false }).
 */
export function parseIpcRequest(
  raw: unknown
): { ok: true; req: IpcRequest } | { ok: false; error: string } {
  const result = IpcRequestSchema.safeParse(raw);
  if (result.success) return { ok: true, req: result.data };
  const first = result.error.issues[0];
  const where = first?.path.join('.') || '(root)';
  return { ok: false, error: `malformed action: ${where} ${first?.message ?? ''}`.trim() };
}

export type IpcAction =
  | { kind: 'send-message'; channelId?: string; text: string }
  | { kind: 'reply'; messageId: string; channelId?: string; text: string }
  | { kind: 'edit-message'; messageId: string; channelId?: string; text: string }
  | { kind: 'send-file'; path: string; name?: string; caption?: string; channelId?: string }
  | { kind: 'react'; messageId: string; emoji: string; channelId?: string }
  | { kind: 'delete'; messageId: string; channelId?: string }
  | { kind: 'fetch-messages'; channelId?: string; limit?: number; before?: string; fields?: string[] }
  | { kind: 'create-thread'; messageId: string; name: string; channelId?: string }
  | { kind: 'ask'; prompt: string; options: string[]; channelId?: string; timeoutMs?: number }
  | { kind: 'voice-log'; limit?: number }
  | { kind: 'fetch-file'; file: string; out?: string }
  | { kind: 'list-channels'; platform?: string; query?: string; limit?: number }
  | {
      kind: 'schedule-add';
      channelId?: string;
      name?: string;
      tags?: string[];
      priority?: number;
      cron?: string;
      at?: string;
      tz?: string;
      prompt?: string;
      bash?: string;
      agent?: string;
      session?: 'fixed' | 'new' | 'daily';
      cwd?: string;
      host?: string;
      model?: string;
      timeoutMs?: number;
      notify?: string;
      notifyChannels?: string[];
      wake?: boolean;
      wakeOn?: string;
      wakeMax?: number;
      wakePrompt?: string;
      keepContext?: string;
      iterate?: string | null;
    }
  | {
      kind: 'schedule-edit';
      id: string;
      channelId?: string;
      session?: 'fixed' | 'new' | 'daily';
      name?: string;
      tags?: string[];
      priority?: number;
      cron?: string;
      at?: string;
      tz?: string;
      prompt?: string;
      bash?: string;
      agent?: string;
      cwd?: string;
      host?: string;
      model?: string;
      timeoutMs?: number;
      notify?: string;
      notifyChannels?: string[];
      wake?: boolean;
      wakeOn?: string;
      wakeMax?: number;
      wakePrompt?: string;
      keepContext?: string;
      iterate?: string | null;
    }
  | { kind: 'schedule-list'; id?: string; /** The newest this many archived tasks, instead of the list. */ archived?: number }
  | { kind: 'schedule-log'; id: string; run?: number }
  | { kind: 'schedule-fail'; reason: string }
  | { kind: 'reload-config' }
  | { kind: 'pod-list' }
  | { kind: 'pod-add'; name: string; ssh: string; hostKey: string }
  | { kind: 'pod-remove'; name: string }
  | {
      kind: 'skills';
      action:
        | 'list'
        | 'search'
        | 'categories'
        | 'show'
        | 'create'
        | 'patch'
        | 'write-file'
        | 'remove-file'
        | 'category'
        | 'archive'
        | 'restore'
        | 'pin'
        | 'unpin'
        | 'history'
        | 'revert';
      name?: string;
      file?: string;
      version?: string;
      content?: string;
      description?: string;
      body?: string;
      category?: string;
      id?: string;
      /** search: what the agent needs, in its own words. */
      query?: string;
      /** show: read it whole even if this conversation already read this version. */
      again?: boolean;
      /** show: the file alone, always whole, and not remembered as read by this conversation. */
      raw?: boolean;
      /** patch: replace each `old` (which must occur exactly once) with `new`, in order, instead of `content`. */
      replace?: SkillReplacement[];
    }
  | { kind: 'schedule-op'; id: string; op: 'remove' | 'pause' | 'resume' | 'run'; waitMs?: number }
  | { kind: 'task-agents'; agent?: string }
  | { kind: 'task-list'; limit?: number }
  | {
      kind: 'task-new';
      agent?: string;
      text: string;
      cwd?: string;
      title?: string;
      model?: string;
      options?: Record<string, string>;
      reviewBy?: string;
      review?: string;
      rounds?: number;
      worktree?: true | string;
    }
  | { kind: 'task-verdict'; verdict: TaskVerdict }
  | { kind: 'task-send'; topic: string; text: string; interrupt?: boolean; forward?: string }
  | { kind: 'task-read'; topic: string; limit?: number; full?: boolean; tail?: number; role?: 'user' | 'agent' | 'tool'; turn?: string; turns?: number; since?: number; grep?: string; reply?: boolean }
  | { kind: 'iterate-hand-in'; words: string[]; text: string; id?: string; each?: true }
  | { kind: 'iterate-list' }
  | { kind: 'iterate-show'; id?: string }
  | { kind: 'iterate-page'; id?: string }
  | { kind: 'iterate-page-write'; text: string }
  | { kind: 'iterate-records'; id?: string; job?: string; all?: boolean }
  | { kind: 'iterate-jobs'; id?: string; n?: number }
  | { kind: 'iterate-set'; id?: string; typed: IterateTyped }
  | { kind: 'iterate-new'; dir: string; host?: string; direction?: string; inPlace?: true; typed: IterateTyped }
  | { kind: 'iterate-start' | 'iterate-resume'; id?: string }
  | { kind: 'iterate-op'; id?: string; op: IterateOp }
  | { kind: 'task-status'; topic: string }
  | { kind: 'task-stop'; topic: string }
  | { kind: 'sessions-search'; query: string; agent?: string; days?: number; limit?: number; tools?: boolean }
  | {
      kind: 'sessions-read';
      session: string;
      around?: number;
      window?: number;
      role?: 'user' | 'agent' | 'tool';
      turn?: string;
      turns?: number;
      since?: number;
      grep?: string;
      tail?: number;
      limit?: number;
    }
  | { kind: 'sessions-list'; days?: number; limit?: number; before?: number }
  | { kind: 'sessions-send'; session: string; text: string }
  | { kind: 'plugin-call'; plugin: string; action: string; params?: Record<string, unknown>; timeoutMs?: number }
  | { kind: 'plugin-tools' }
  | { kind: 'plugin-actions'; plugin?: string }
  | {
      kind: 'plugin-manage';
      op: 'list' | 'enable' | 'disable' | 'settings' | 'set' | 'instructions';
      plugin?: string;
      values?: Record<string, unknown>;
      unset?: string[];
      expectedRevision?: number;
      subop?: 'get' | 'propose' | 'proposals' | 'versions' | 'apply' | 'reject' | 'rollback';
      content?: string;
      reason?: string;
      proposalId?: string;
      baseVersion?: number;
      targetVersion?: number;
      ttlMs?: number;
      status?: 'pending' | 'applied' | 'rejected' | 'expired' | 'superseded';
      confirm?: boolean;
    };

// Compile-time alignment: the zod-inferred type must equal the hand-written union;
// if either side drifts, this type errors.
type _AssertActionAligned = [
  IpcAction extends z.infer<typeof IpcActionSchema> ? true : never,
  z.infer<typeof IpcActionSchema> extends IpcAction ? true : never,
];
const _assertActionAligned: _AssertActionAligned = [true, true];

export interface IpcRequest {
  /** From FLEETHERD_TURN_TOKEN; used to authenticate and locate the current session/channel. */
  token: string;
  action: IpcAction;
}

export type IpcResponse =
  | { ok: true; data?: unknown }
  | { ok: false; error: string };

/** Response body for fetch-messages. */
export interface FetchMessagesResult {
  messages: InboundMessage[];
}

/** Response body for create-thread (the data field). */
export interface CreateThreadResult {
  threadId: string;
}

/** Response body for ask (blocking clarify): chosen = selected label; null = timeout/unselected. */
export interface AskResult {
  chosen: string | null;
}

/**
 * Response body for voice-log: the calling conversation's recent voice transcripts, newest last.
 * Shaped like core/voice.ts VoiceHistoryItem, restated here because ipc/ imports nothing but types.ts.
 */
export interface VoiceLogResult {
  /** False when voice transcription is not configured on this daemon at all. */
  enabled: boolean;
  entries: Array<{
    id: string;
    at: string;
    status: string;
    /** The words as heard. */
    text: string;
    /** The cleaned-up message, when there was one. */
    cleaned?: string;
    model: string;
    latencyMs?: number;
    messageId: string;
    audio: string;
    reason?: string;
  }>;
}

/**
 * Response body for list-channels. Shaped like core/channel-list.ts ChannelRow, restated here because
 * ipc/ imports nothing but types.ts (the same arrangement VoiceLogResult has).
 */
export interface ListChannelsResult {
  channels: Array<{
    id: string;
    kind: 'channel' | 'topic';
    platform: string;
    title: string;
    agent: string;
    lastAt: string;
    current: boolean;
  }>;
  /** Topic rows that matched before `limit` cut them. */
  totalTopics: number;
  limit: number;
}

/**
 * One run of a task, as `schedule show` prints it and `schedule run --wait` answers with
 * (core/schedule.ts runView): flat strings, one row of a table. `conversation` is the conversation
 * its output went to — the topic a new/daily run opened, or the one a fixed run answered in; empty
 * for a bash run, which has none.
 */
export interface ScheduleRunView {
  at: string;
  status: string;
  took: string;
  conversation: string;
  error: string;
}

/**
 * One scheduled task as the CLI prints it (core/schedule.ts taskView). Flat, so a list renders as
 * one TOON table; the detail fields (prompt or command, cwd) appear only on `schedule show`, `add`
 * and `edit`, and `history` only on `show` — `list` stays one row a task.
 */
export interface ScheduleTaskView {
  id: string;
  name: string;
  /** Comma-separated, as one TOON cell; empty when the task has none. */
  tags: string;
  /** 0 when the task never set one. */
  priority: number;
  state: string;
  /** A run going now (core/schedule.ts runningText); empty when none is. */
  running: string;
  when: string;
  next: string;
  runs: string;
  target: string;
  /** The iteration its results go to as well: its id, its name, and that it is over where it is. Empty without one. */
  iterate: string;
  last: string;
  count: number;
  expires: string;
  here: boolean;
  /** On the answer to a change: the conversations its card was posted in. Empty when nobody was shown one. */
  carded?: string[];
  prompt?: string;
  /** A new- or daily-session task's model, on `show` and `add`. */
  model?: string;
  command?: string;
  timeout?: string;
  session?: string;
  notify?: string;
  notifyChannels?: string;
  wakeOn?: string;
  wakeMax?: number;
  wakeAgent?: string;
  wakePrompt?: string;
  wakes?: number;
  /** Why a fixed-session prompt runs in its conversation although it comes long after (`--keep-context`). */
  keepContext?: string;
  cwd?: string;
  /** `show` only: the last runs, newest first (core/schedule.ts MAX_RUN_HISTORY). */
  history?: ScheduleRunView[];
  /** `show` of an archived task. */
  archived?: true;
}

/** Response body for schedule-list. */
export interface ScheduleListResult {
  tasks: ScheduleTaskView[];
  /** How many tasks the archive holds; absent on `show`. */
  archived?: number;
}

/** Response body for `schedule log <id> [--run <n>]`. */
export interface ScheduleLogResult {
  id: string;
  name: string;
  run: number;
  total: number;
  at: string;
  status: string;
  took: string;
  exitCode?: number;
  error?: string;
  /** Where the run's output went, as `schedule show` lists it. */
  conversation?: string;
  log?: string;
  bytes?: number;
  truncated?: boolean;
  content?: string;
  note?: string;
  /** A run going now, which has no log yet (core/schedule.ts runningText). */
  running?: string;
}

/**
 * Response body for `schedule run --wait`: the task as it stands after the run, plus the run's own
 * record when it ended inside the wait. `note` explains a wait that ran out — the run goes on and
 * its output still reaches the conversation.
 */
export interface ScheduleOpResult {
  task: ScheduleTaskView;
  run?: ScheduleRunView;
  /** A prompt run's: the last lines of the reply it ended on (the whole run is `run.conversation`). */
  reply?: string;
  note?: string;
}

/**
 * One sub-agent's topic as the agent that opened it sees it (`tasks`, and the updates it is sent).
 * Flat, so a list renders as one TOON table.
 */
export interface TaskRow {
  /** What every other task command takes as `topic`: the conversation's `--channel` id. */
  topic: string;
  title: string;
  agent: string;
  /** The directory it works in, short (`~/workspace/fleetherd`); empty when unknown. */
  cwd: string;
  /** TopicStage except `decide`, which is only the person's: answer | failed | review | retrying | working | monitoring | idle; `refused` for a review the model declined. */
  stage: string;
  /**
   * The line beside it: the question, the failure, the reply's first line — or, while it works,
   * the tool it is running now (`Bash: sed -n …`). The live half is why this is not empty during a
   * long turn, which is exactly when the agent that opened the topic needs to know what it is doing.
   */
  line: string;
  /** Tool calls in the turn now running; 0 when it is not working. */
  step: number;
  /** How long the running turn has been going (`4m 12s`); empty when it is not working. */
  elapsed: string;
  /** Context used, as the footer prints it (`18k / 1M (2%)`); empty when the harness reports none. */
  context: string;
  /** Cumulative session cost (`$0.42`); empty when the harness reports none. */
  cost: string;
  /** When it last did anything, ISO. */
  lastAt: string;
  /**
   * Its part in an automatic review (`task-new --review-by`): who reviews it and where the loop
   * stands, or which work it reviews. Empty for a topic in no review — always present, because a
   * TOON table needs every row to carry the same columns and a missing one turns it into a list.
   */
  review: string;
  /**
   * A gateway-created worktree (`task-new --worktree`) still present for this topic: its path and
   * branch. Empty when the topic has none — always present for TOON table alignment.
   */
  worktree: string;
  /** A link that opens it on the platform it is on, where there is one (the web UI's `?t=<topic>`). */
  link?: string;
}

/**
 * A reviewer's answer in the review loop (`task-verdict`): `pass` ends it, `nits` sends the reply to
 * the author with no further review, `changes` sends it back and the fix returns to the reviewer.
 */
export type TaskVerdict = 'pass' | 'nits' | 'changes';

/** Panel operations an agent may invoke via `fleetherd iterate` when `delegation.confirm` is `false`. */
export type IterateOp =
  | { op: 'accept'; items: number[] }
  | { op: 'refuse'; item: number; reason: string }
  | { op: 'back'; item: number; text: string }
  | { op: 'skip'; item?: number; reason?: string }
  | { op: 'go'; item?: number }
  | { op: 'after' }
  | { op: 'when'; item: number; at: string | null }
  | { op: 'verify'; item: number; need: boolean }
  | { op: 'routineList' }
  | { op: 'routine'; cron: string; what: string; verify: string; done?: string; touches?: string[]; check?: boolean; off?: boolean }
  | { op: 'routineEdit'; id: string; cron?: string; what?: string; verify?: string; done?: string | null; touches?: string[] | null; check?: boolean | null; off?: boolean }
  | { op: 'routineDrop'; id: string };

/** What an agent does with an iteration for the person who asked for it. */
export type IterateAskedAction = Extract<IpcAction, { kind: 'iterate-set' | 'iterate-new' | 'iterate-start' | 'iterate-resume' | 'iterate-op' }>;
/** Cross-topic list action (`add|move|decline|pause --id <id>`) handled through the asked-for confirmation path. */
export type IterateListAskedAction = Extract<IpcAction, { kind: 'iterate-hand-in' }> & { id: string };

/** Response body for every iterate command but list and show: what to print, as it is. */
export interface IterateTextResult {
  text: string;
  /** Nothing was saved: the command fails, though what it prints is more than an error's one line. */
  refused?: true;
}

/** One iteration as `iterate list` prints it. */
export interface IterateRow {
  id: string;
  name: string;
  /** `<machine>:<directory>` */
  project: string;
  status: string;
  /** What it is doing, or waits for. */
  now: string;
  /** The job under way, `#12 title`; empty when there is none. */
  job: string;
  /** Finished jobs waiting for the person, and questions waiting for an answer. */
  waiting: number;
  asks: number;
  /** Its main topic, as other commands take one. */
  topic: string;
}

/** Response body for iterate-list. */
export interface IterateListResult {
  iterations: IterateRow[];
}

/** Response body for iterate-show: the iteration named, or the one this conversation belongs to. */
export interface IterateShowResult {
  iteration: IterateRow;
  /** Both absent for the agent doing the job, with the reason in `withheld`. */
  direction?: string;
  page?: string;
  withheld?: string;
  /** Every setting, a line each as `iterate set` takes it; withheld with those two, and absent from a gateway of 3.119.2 or before. */
  settings?: string[];
  /** What its agents used, whole and by role, one a line; absent from a gateway of 3.113.0 or before. */
  usage?: string[];
  /** Finished jobs waiting for the person, and the latest records, one a line. */
  shelf: string[];
  records: string[];
}

/** Response body for task-list. */
export interface TaskListResult {
  tasks: TaskRow[];
  /** How many conversations there were before `limit`. */
  total: number;
}

/** One agent a sub-task can be handed to (task-agents). */
export interface TaskAgentRow {
  id: string;
  harness: string;
  /** The machine it runs on: its `host`, or `gateway` for the gateway's own. */
  where: string;
  /**
   * Whether it runs on the same machine as the agent asking. Listed first, and the ones to prefer:
   * the same checkouts, the same tools, and no second copy of a repository to keep in step.
   */
  here: boolean;
  model: string;
  /** Its configured working directory. */
  root: string;
  /** Projects one level inside it, most used first (what `/cd` offers). */
  dirs: string[];
}

/** Response body for task-agents. */
export interface TaskAgentsResult {
  agents: TaskAgentRow[];
}

/**
 * Response body for `task-agents <id>`: the row, what decides whether to hand it work now, and what
 * `task-new --model` / `--option` can name — read off a fresh session, since one that has run may
 * list only the setting value it locked. Flat rows, so each list prints as one table.
 */
export interface TaskAgentDetail {
  agent: TaskAgentRow & {
    /** Its `permissions` level; '' when unset. `plan`, `ask` and `edits` put its requests to the person. */
    permissions: string;
    /** Turns in progress on this agent now, across the gateway. */
    running: number;
    /** It hit a usage limit and is waiting it out. */
    cooling: boolean;
  };
  /** `default` marks the one a sub-task runs on without `--model`. */
  models: Array<{ value: string; name: string; default: boolean }>;
  /** One row per value of each setting (`id`, labelled `label`); `note` is the agent's own word on it. */
  settings: Array<{ id: string; label: string; value: string; name: string; note: string; default: boolean }>;
  /** Why the lists are empty: the session to read them from did not start. */
  error?: string;
}

/**
 * Response body for task-read: one conversation's messages, oldest first, read from the library
 * (`history.db`) rather than the platform's own history — so `--role`/`--turn`/`--turns`/`--since`/
 * `--grep` select exactly what they select for `sessions read`.
 */
export interface TaskReadResult {
  topic: string;
  messages: Array<{
    /** The library's message id, which `--since` resumes from. */
    id: number;
    /** The library's role: a prompt, a reply, a tool line, or why the turn failed. */
    role: 'user' | 'agent' | 'tool' | 'error';
    at: string;
    text: string;
    /** The turn it belongs to (1 = the first) and how that turn ended; absent for a pre-turns row. */
    turn?: number | null;
    outcome?: string | null;
  }>;
  /** With `--reply`: the last turn that ended normally and said something, and its reply whole. */
  reply?: { turn: number; at: string; text: string };
  /** With `--turn`: that turn's record, with a failure's whole error in `detail`. */
  turn?: { turn: number; at: string; outcome: string; agent: string; detail?: string };
  /** What was left out, when a budget cut it (`full`, `--tail`, `--limit`): said so nobody reads it as whole. */
  note?: string;
}

/** Response body for task-status: one sub-agent topic, in detail. */
export interface TaskStatusResult {
  task: TaskRow;
  /** The last few tool calls of the running turn (or the last one), oldest first. */
  recent: Array<{ at: string; tool: string; detail: string }>;
  /** The head of its last finished reply, when that is the last thing it did; empty otherwise. */
  reply: string;
}

/** Response body for task-new: which line of the confirmation card it is, and what happens next. */
export interface TaskNewResult {
  item: number;
  result: string;
}

/** Response body for task-send and task-stop: what happened, in a sentence for the agent that asked. */
export interface TaskActionResult {
  topic: string;
  result: string;
}

/**
 * One conversation as the library lists it. Flat, so a list renders as one TOON table.
 * Shaped like history/store.ts HistorySessionRow, restated here because ipc/ imports nothing but
 * types.ts (the same arrangement ListChannelsResult has).
 */
export interface SessionRow {
  /** What `sessions read` takes: the id, printed as `#<id>`. */
  id: number;
  key: string;
  platform: string;
  title: string;
  agent: string;
  /** The machine the agent runs on; empty for the gateway's own. */
  host: string;
  cwd: string;
  kind: string;
  startedAt: string;
  lastAt: string;
  messages: number;
}

/** Response body for sessions-search: one row per hit, best first. */
export interface SessionSearchResult {
  hits: Array<{
    /** The conversation to read: `sessions read <session>`. */
    session: number;
    /** The message to read around: `sessions read <session> --around <message>`. */
    message: number;
    at: string;
    title: string;
    agent: string;
    platform: string;
    /** The turn kind: normal | schedule | subagent | background. */
    kind: string;
    role: string;
    excerpt: string;
  }>;
  /** The row bound that was applied, so the CLI can say when the list may have been cut. */
  limit: number;
  /**
   * With `--agent` and no hits: every agent id the library holds. The filter is an exact match, and
   * a bare `ag` for `ag@uniagent` used to look like "this history is not in the library".
   */
  agents?: string[];
}

/** Response body for sessions-list. */
export interface SessionListResult {
  sessions: SessionRow[];
  /** The window that was applied, so the CLI can say what it left out. */
  days: number;
  /** The row bound that was applied; a full page means there may be more behind it. */
  limit: number;
}

/** Response body for sessions-read. */
export interface SessionReadResult {
  session: SessionRow;
  /**
   * The rows read. `turn`/`outcome`/`agent` are present only on a filtered read: the unfiltered
   * `sessions read <id>` prints exactly what it always has.
   */
  messages: Array<{
    id: number;
    at: string;
    role: string;
    kind: string;
    text: string;
    turn?: number | null;
    outcome?: string | null;
    agent?: string;
  }>;
  note?: string;
}

/** Response body for sessions-send: one-way asynchronous delivery into another session's agent. */
export interface SessionSendResult {
  target: string;
  status: 'started' | 'queued';
  messageId?: string;
}
