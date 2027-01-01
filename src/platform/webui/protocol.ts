/**
 * The wire between the browser page and the web UI server.
 *
 * Split out from `server.ts` for the same reason `ipc/protocol.ts` is split out from
 * `ipc/server.ts`: this is a trust boundary, and a trust boundary is worth reading on its
 * own. Everything arriving from the page is untrusted — the page is served over a port that
 * config binds to `0.0.0.0` by default, and behind it sits an agent with full tool access.
 *
 * So every inbound body is validated by a `.strict()` zod schema and never cast. `.strict()`
 * matters as much as the field types: it rejects unknown keys outright, which keeps the
 * shape the server reasons about equal to the shape it declared, forever.
 *
 * The OUTBOUND direction has types but no schemas, and that asymmetry is deliberate: those
 * objects are constructed by this process, so validating them would only assert that the
 * code did what it says. There is nothing to distrust in that direction.
 */
import { z } from 'zod';

import { IterateCron, IterateDirection, IterateName, IterateRoles, IterateSettingsFields, ProjectPlace } from '../../core/iterate-request.js';
import type { ButtonSpec, MessageKind } from '../adapter.js';
import type { TurnChangeEntry } from '../workbench.js';
import type {
  AgentCatalog,
  AgentHandoffAction,
  AgentStatus,
  AskCard,
  BackgroundTasksView,
  OfflineMachine,
  PendingQueueItem,
  PluginCard,
  SettingsScreen,
  SlashCommandSpec,
  SubagentEnd,
  WorkdirScreen,
} from '../../types.js';
import { ABSOLUTE_PATH, BOOKMARK_HOST, MAX_BOOKMARK_NAME, MAX_BOOKMARK_PATH } from './bookmarks.js';
import { MAX_WEBUI_MAX_TOPICS } from '../../config/platform-schemas.js';
import type { Topic } from './topics.js';

/**
 * Hard ceiling on one request body.
 *
 * Sized against `EXPERIENCE.attachments.maxDownloadBytes` (25 MiB — `config/schema.ts`)
 * plus base64's ~4/3 expansion and room for the JSON envelope. Deliberately duplicated as a
 * constant rather than read from the config: an adapter only ever receives its own
 * `platforms.<id>` entry, never the whole `Config` (see `platform/README.md`), and reaching
 * for the rest of it to avoid one documented number would break that seam for nothing.
 */
export const MAX_BODY_BYTES = 36 * 1024 * 1024;

/** Longest message the page may submit. Generous; the point is only to bound the buffer. */
const MAX_TEXT_CHARS = 200_000;

/** One file the page attached to a message, as base64 — see the adapter for why base64. */
const UploadSchema = z
  .object({
    name: z.string().min(1).max(255),
    /** Best-effort from the browser; `''` when it could not tell, which the ingest handles. */
    mime: z.string().max(255),
    /** base64, no data: prefix — the adapter builds the URL so the page cannot pick a scheme. */
    data: z.string().max(MAX_BODY_BYTES),
  })
  .strict();

export const LoginRequestSchema = z.object({ token: z.string().min(1).max(4096) }).strict();

/**
 * Which topic a request is about.
 *
 * Shaped, not free text: the id travels on as the lane half of the address `main/<id>`, which
 * `core/conversation.ts` splits on `/` and refuses to see twice. Rejecting the wrong shape here
 * keeps a malformed lane from ever reaching an address.
 *
 * Exported because a query string is checked by hand rather than by a schema (`api/topic`), and
 * one shape has to hold for both doors.
 */
export const TOPIC_ID = /^[0-9a-f]{8}$/;
const TopicId = z.string().regex(TOPIC_ID, 'not a topic id');

export const SendRequestSchema = z
  .object({
    topic: TopicId,
    text: z.string().max(MAX_TEXT_CHARS),
    files: z.array(UploadSchema).max(10).optional(),
    /**
     * Client-generated, so a retry is safe.
     *
     * The point of the whole weak-network pass: a POST can time out after the server has
     * already accepted it, and a client that retries without this would send the message
     * twice. The daemon's own inbound dedup cannot help — it keys on the message id, and a
     * retry mints a fresh one.
     */
    nonce: z.string().min(1).max(64).optional(),
    /**
     * Deliver this to the daemon without writing it into the conversation.
     *
     * The page's Settings menu sends `/setting` this way: the daemon still has to build the screen
     * from the live config, and it answers with a message of its own, but a page opening must not
     * leave a command nobody typed in the transcript. It still carries a nonce, so a retry after a
     * timeout is deduplicated like any other send.
     *
     * Honoured for a bare `/setting` with no attachments and nothing else — `WebRoom.record` is
     * the judge. Any other text carrying the flag is delivered as an ordinary message; a client
     * must not be able to make something it sent vanish from the conversation by asking.
     */
    quiet: z.boolean().optional(),
    /** Bypass mid-turn pending-steer holding and offer to the running turn immediately. */
    immediate: z.boolean().optional(),
  })
  .strict();

/** Recall or immediately send one (or all/latest) pending mid-turn message(s) in a topic. */
export const PendingActionRequestSchema = z
  .object({
    topic: TopicId,
    messageId: z.string().min(1).max(100).optional(),
    interrupt: z.boolean().optional(),
  })
  .strict();

/**
 * The header of a send that carries its files as bytes (`server.ts` readFramedSend): the send
 * request with each file's base64 `data` replaced by its byte `size`. Only the shape of the
 * envelope is checked here; once the bytes are read the request is rebuilt and goes through
 * `SendRequestSchema` like any other, so every limit there applies unchanged.
 */
export const FramedSendHeaderSchema = SendRequestSchema.omit({ files: true })
  .extend({
    files: z
      .array(
        z
          .object({
            name: z.string().min(1).max(255),
            mime: z.string().max(255),
            size: z.number().int().min(0).max(MAX_BODY_BYTES),
          })
          .strict()
      )
      .min(1)
      .max(10),
  })
  .strict();

const TopicCwd = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s), 'cwd must not contain control characters')
  .refine(
    (s) => s.startsWith('/') || s === '~' || s.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(s),
    'cwd must be an absolute path'
  )
  .refine((s) => !/(?:^|[\\/])\.\.(?:$|[\\/])/.test(s), 'cwd must not contain ".."');

export const CreateTopicRequestSchema = z
  .object({
    title: z.string().max(200).optional(),
    agent: z.string().min(1).max(200).optional(),
    cwd: TopicCwd.optional(),
  })
  .strict();
export const TopicSetupRequestSchema = z
  .object({
    topic: TopicId,
    agent: z.string().min(1).max(200).optional(),
    cwd: TopicCwd.optional(),
  })
  .strict()
  .refine((v) => v.agent !== undefined || v.cwd !== undefined, 'agent or cwd is required');
export const CreateWorkdirRequestSchema = z
  .object({
    /** Absent for a new topic the page has not opened yet: the folder is made for `agent`. */
    topic: TopicId.optional(),
    agent: z.string().min(1).max(200).optional(),
    dir: TopicCwd,
    name: z.string().min(1).max(255),
  })
  .strict()
  .refine((v) => v.topic !== undefined || v.agent !== undefined, 'topic or agent is required');
export const DeleteTopicRequestSchema = z.object({ topic: TopicId }).strict();
export const PromoteTopicRequestSchema = z.object({ topic: TopicId }).strict();
/**
 * Star or unstar a topic. The state is stated rather than toggled, so a retried request — `post`
 * retries on a dropped link — lands where it was meant to instead of flipping back.
 */
export const StarTopicRequestSchema = z.object({ topic: TopicId, starred: z.boolean() }).strict();
/**
 * The operator is looking at a topic. Carries no time: the server stamps its own (WebRoom.markSeen),
 * because what it is compared with — when a turn ended — is the server's time too.
 *
 * `notNow` puts the topic's proposal aside as well. It names which: the `outcome.at` on the row the
 * page showed, so a tap that arrives late never drops a newer one.
 */
export const SeenRequestSchema = z.object({ topic: TopicId, notNow: z.number().optional() }).strict();
/**
 * Real human interaction on the web page (`POST /api/activity`). Carries only the coarse input kind
 * (never keystroke content or client timestamps — the gateway stamps its own clock).
 */
export const ActivityRequestSchema = z
  .object({
    kind: z.enum(['pointer', 'keyboard', 'touch', 'scroll', 'topic']),
  })
  .strict();
/**
 * A device asking to be notified: `PushSubscription.toJSON()` as the browser makes it. Shape only
 * here; whether the endpoint is a push service this server will POST to is webpush.ts's call
 * (allowedEndpoint), because that is the check that matters and it must not live in two places.
 */
export const PushSubscribeSchema = z
  .object({
    endpoint: z.string().min(1).max(2_048),
    expirationTime: z.number().nullable().optional(),
    keys: z.object({ p256dh: z.string().min(1).max(256), auth: z.string().min(1).max(64) }).strict(),
  })
  .strict();
export const PushUnsubscribeSchema = z.object({ endpoint: z.string().min(1).max(2_048) }).strict();
/**
 * End one topic's terminal session.
 *
 * Same shape as deleting a topic and deliberately a schema of its own rather than a shared
 * one: the id here is substituted into a command the operator configured, and a schema shared
 * between "forget a row" and "run a program" is one rename away from loosening the second to
 * suit the first.
 */
export const EndTerminalRequestSchema = z.object({ topic: TopicId }).strict();

/**
 * On-demand voice dictation for the web UI composer (`POST /api/voice/transcribe`).
 * Carries raw base64 audio bytes + declared mime; the daemon sniffs the container and enforces
 * `VOICE_MAX_BYTES`.
 */
export const VoiceTranscribeRequestSchema = z
  .object({
    mime: z.string().max(255).optional(),
    data: z.string().min(1),
  })
  .strict();
/**
 * Clear every topic. Takes no fields, and is still a schema rather than an ignored body:
 * `.strict()` is what makes "no fields" mean it, so a request carrying one is refused instead
 * of quietly discarded by the most destructive route here.
 */
export const ClearTopicsRequestSchema = z.object({}).strict();
/**
 * End the agent process of each of these topics that is still idle. The ids are the list the
 * operator was shown and confirmed, so the server acts on exactly those and never on a scan of its
 * own — bounded by the store's cap, since a topic cannot be listed that the store does not hold.
 */
export const CloseIdleRequestSchema = z.object({ topics: z.array(TopicId).min(1).max(MAX_WEBUI_MAX_TOPICS) }).strict();
/**
 * One background task of one topic: stop it, or read the end of its output. The task id is the
 * harness's own (claude-agent-acp's `asyncTaskId`, a short token); the page sends nothing else —
 * no path — and the daemon looks the task up in the topic's own session.
 */
export const BackgroundTaskRequestSchema = z
  .object({ topic: TopicId, task: z.string().regex(/^[\w.:-]{1,128}$/, 'not a task id') })
  .strict();
export type BackgroundTaskRequest = z.infer<typeof BackgroundTaskRequestSchema>;
/**
 * End the agent process behind one topic and the sub-agent topics under it — the row menu's
 * "End agent", which acts on the click. `topic` is the row the menu was opened on and `topics`
 * is the list the page held then: the daemon walks `topic`'s subtree from its own record
 * (`TopicTree.childrenOf`) and ends only the intersection. That is what keeps a sub-agent
 * opened since out of the kill, and it is why the list travels rather than being re-derived from
 * the page. Bounded by the store's cap, as a topic cannot be listed that the store does not hold.
 */
export const KillTopicRequestSchema = z
  .object({ topic: TopicId, topics: z.array(TopicId).min(1).max(MAX_WEBUI_MAX_TOPICS) })
  .strict();

/**
 * One action on one scheduled task.
 *
 * The id is the daemon's own alphabet (`schedule-store.ts` TaskSchema), not the page's: a task id
 * travels into `ScheduleService.op`, and accepting a shape the store cannot hold would only reach
 * a "no such task" one layer later. The action is a closed set rather than a string — `run` starts
 * an unattended process, and the four verbs are the only things the service accepts.
 *
 * No free text anywhere in this body: creating a task and changing what it says are the add and the
 * edit below, requests of their own with the form's fields.
 */
export const ScheduleTaskId = z.string().regex(/^[a-z0-9]{4,16}$/, 'not a task id');

export const ScheduleOpRequestSchema = z.discriminatedUnion('action', [
  z.object({ id: ScheduleTaskId, action: z.enum(['pause', 'resume', 'run', 'remove']) }).strict(),
  // The tag editor sends the whole set. Its normalized form (trim/lowercase/dedupe, limits) is
  // core/schedule.ts's normalizeTags, reached through ScheduleService.setTags — the same rule the
  // CLI and the native tool use. Here only the shape: an array of strings, bounded.
  z
    .object({ id: ScheduleTaskId, action: z.literal('tags'), tags: z.array(z.string().max(200)).max(50) })
    .strict(),
]);

/**
 * Where the page says a task posts: one of its own topics, by id, or any place `fleetherd channels`
 * lists, by that id. The room turns a topic into its lane; the id is parsed by the daemon the way
 * `--channel` is, so a malformed one is refused there in the CLI's words.
 */
export const ScheduleTargetRequestSchema = z.union([
  z.object({ topic: TopicId }).strict(),
  z.object({ channel: z.string().min(1).max(512) }).strict(),
]);
export type ScheduleTargetRequest = z.infer<typeof ScheduleTargetRequestSchema>;

/**
 * The fields of the task form, each optional: an edit sends what changed, a new task what was filled
 * in. Free text, unlike the op above — a prompt an agent will run, a command the gateway will — and
 * that is no new reach: whoever holds this page's session can already ask an agent to do the same in
 * any topic. Every value is only bounded in size here; what it may be is `schedule add` / `edit`'s
 * to say, in the CLI's words (ScheduleService.addFromPanel / editFromPanel). `null` empties a
 * directory or a model, and is a bash task's `host` for the gateway's own machine.
 */
const ScheduleFormFields = z
  .object({
    name: z.string().max(200),
    cron: z.string().max(200),
    at: z.string().max(64),
    tz: z.string().max(64),
    prompt: z.string().max(100_000),
    command: z.string().max(100_000),
    agent: z.string().max(200),
    session: z.enum(['fixed', 'new', 'daily']),
    model: z.string().max(200).nullable(),
    cwd: z.string().max(4096).nullable(),
    host: z.string().max(64).nullable(),
    timeoutMs: z.number().int().positive().max(1e9),
    notify: z.string().max(100).nullable(),
    notifyChannels: z.array(z.string().max(200)).max(20),
    wake: z.boolean(),
    wakeOn: z.string().max(100).nullable(),
    wakeMax: z.number().int().positive().max(100).nullable(),
    wakePrompt: z.string().max(20_000).nullable(),
    // Shape only, as for the tag editor's op: normalizeTags owns the rule.
    tags: z.array(z.string().max(200)).max(50),
    priority: z.number().int().safe(),
    /** Which iteration its results go to as well: here alone (security invariant 6). */
    iterate: z.string().regex(/^[a-z0-9]{6}$/).nullable(),
    target: ScheduleTargetRequestSchema,
  })
  .partial()
  .strict();

/**
 * One edit from a task's page: the fields the person changed, and nothing else — which may now be
 * what the task is (`prompt` for a bash task, `command` for a prompt task, `session`) and where it
 * posts (`target`). Strict, and at least one field: an empty edit would post an "updated" card for
 * nothing.
 */
export const ScheduleEditRequestSchema = z
  .object({
    id: ScheduleTaskId,
    edit: ScheduleFormFields.refine((e) => Object.keys(e).length > 0, 'nothing to change'),
  })
  .strict();

/**
 * A new task from the page: what `schedule add` takes, and a target, which add always has — the
 * conversation it was typed in, for an agent; the form's "Posts to", for a person.
 */
export const ScheduleAddRequestSchema = z
  .object({ task: ScheduleFormFields.extend({ target: ScheduleTargetRequestSchema }) })
  .strict();

/**
 * The status line's model switch: this topic, this model. The value is matched by the daemon
 * against the list the agent offers right now (applyModelChoice), exactly as a `/model` menu tap
 * is, so a name the agent does not list is refused there rather than here.
 */
export const ModelChooseRequestSchema = z
  .object({
    topic: TopicId,
    value: z.string().min(1).max(200),
  })
  .strict();

/**
 * The status line's switch for one of the agent's own settings: this topic, this setting, this
 * value. Checked by the daemon against what the agent lists now, and then by the agent itself,
 * which may refuse a value it lists (a setting it has just locked) — so the bounds here are only
 * sizes.
 */
export const OptionChooseRequestSchema = z
  .object({
    topic: TopicId,
    id: z.string().min(1).max(200),
    value: z.string().min(1).max(200),
  })
  .strict();

/**
 * The git window's query string (`GET api/git/status`, `api/git/file`).
 *
 * The query is checked by hand rather than by a schema because these are GETs, but the three
 * values still go through zod so the vocabulary lives in one place: the mode is the closed set the
 * panel understands, and the base and path are bounded strings. Neither is trusted by the daemon:
 * the base has to name a branch the repository lists, and the path has to be one the change list
 * returned, before either reaches a git command.
 */
export const GIT_MODES = ['working', 'branch', 'committed'] as const;

export const GitStatusQuerySchema = z
  .object({
    mode: z.enum(GIT_MODES),
    base: z.string().min(1).max(300).optional(),
  })
  .strict();

export const GitFileQuerySchema = z
  .object({
    mode: z.enum(GIT_MODES),
    base: z.string().min(1).max(300).optional(),
    path: z.string().min(1).max(4096),
  })
  .strict();

export type GitStatusQuery = z.infer<typeof GitStatusQuerySchema>;
export type GitFileQuery = z.infer<typeof GitFileQuerySchema>;

/**
 * The history routes' query strings (`api/git/log`, `api/git/commit`, `api/git/commit-file`).
 *
 * A commit id is hex only, seven to sixty-four characters: forty is a SHA-1 id and sixty-four a
 * SHA-256 one, so it can never be read as an option and never as a revision expression like
 * `HEAD~3`; the daemon resolves it with `rev-parse --verify` and refuses anything that does not
 * name a commit. `skip` is bounded because the page scrolls a list, not a repository: past this
 * many commits nobody is reading and a query is only a way to make the daemon walk a history
 * twice.
 */
const GitSha = z.string().regex(/^[0-9a-f]{7,64}$/);

export const GitLogQuerySchema = z
  .object({
    skip: z.coerce.number().int().min(0).max(100_000),
  })
  .strict();

export const GitCommitQuerySchema = z
  .object({
    sha: GitSha,
  })
  .strict();

export const GitCommitFileQuerySchema = z
  .object({
    sha: GitSha,
    path: z.string().min(1).max(4096),
  })
  .strict();

export type GitLogQuery = z.infer<typeof GitLogQuerySchema>;
export type GitCommitQuery = z.infer<typeof GitCommitQuerySchema>;
export type GitCommitFileQuery = z.infer<typeof GitCommitFileQuerySchema>;

/**
 * One operation on one managed skill.
 *
 * A discriminated union, so each verb carries exactly the fields it needs and a body carrying
 * another verb's field is refused rather than ignored. The bounds here are the request's outer
 * envelope, not the rules: `daemon/skills-store.ts` still validates the name, the path, the
 * frontmatter and the 64 KB / 1 MB limits, `patch` still refuses a version that is not the one
 * `show` printed, and `write-file` a file that is not the one `fileVersion` names. Keeping the numbers in step matters only so a page cannot make the daemon
 * buffer something the store will reject a moment later.
 *
 * There is no `delete`: the store has no hard delete, and the page's "Off" switch is `archive`.
 */
const SkillName = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'not a skill name');
const SkillFilePath = z.string().min(1).max(300);
const SkillVersion = z.string().regex(/^[0-9a-f]{12}$/, 'not a skill version');
const SkillMd = z.string().max(64 * 1024);
const SkillExtra = z.string().max(1024 * 1024);
/** A history entry is a commit in the skills repository: what `skillHistory` prints is 12 hex, git takes 7–40. */
const SkillHistoryId = z.string().regex(/^[0-9a-f]{7,40}$/, 'not a history id');

export const SkillOpRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('show'), name: SkillName, file: SkillFilePath.optional() }).strict(),
  z
    .object({
      action: z.literal('create'),
      name: SkillName,
      description: z.string().min(1).max(2000),
      body: SkillMd.optional(),
      category: z.string().max(64).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('patch'),
      name: SkillName,
      version: SkillVersion,
      content: SkillMd,
    })
    .strict(),
  z
    .object({
      action: z.literal('write-file'),
      name: SkillName,
      file: SkillFilePath,
      content: SkillExtra,
      fileVersion: SkillVersion.optional(),
    })
    .strict(),
  z.object({ action: z.literal('remove-file'), name: SkillName, file: SkillFilePath }).strict(),
  z.object({ action: z.literal('archive'), name: SkillName }).strict(),
  z.object({ action: z.literal('restore'), name: SkillName }).strict(),
  z.object({ action: z.literal('pin'), name: SkillName, pinned: z.boolean() }).strict(),
  z.object({ action: z.literal('resident'), name: SkillName, resident: z.boolean() }).strict(),
  z.object({ action: z.literal('resident-agents'), name: SkillName, agents: z.array(z.string().min(1).max(64)).max(50) }).strict(),
  z.object({ action: z.literal('category'), name: SkillName, category: z.string().max(64) }).strict(),
  z.object({ action: z.literal('revert'), name: SkillName, id: SkillHistoryId }).strict(),
]);

export const ClickRequestSchema = z
  .object({
    topic: TopicId,
    messageId: z.string().min(1).max(256),
    buttonId: z.string().min(1).max(512),
    /**
     * Text typed into the control that was used (a model name on the settings page's value screen,
     * ButtonInteraction.value). Bounded like a value, not a message: what it can become is one
     * scalar in config.yaml, parsed by the same function a typed `/setting` goes through.
     */
    value: z.string().min(1).max(200).optional(),
    /** A form card's values, with its submit button (ButtonInteraction.form). The daemon checks them against the fields it asked for. */
    form: z
      .record(z.string().min(1).max(256), z.union([z.string().max(16_384), z.number().finite(), z.boolean()]))
      .refine((v) => Object.keys(v).length <= 64)
      .optional(),
  })
  .strict();

export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export type SendRequest = z.infer<typeof SendRequestSchema>;
export type ClickRequest = z.infer<typeof ClickRequestSchema>;
export type CreateTopicRequest = z.infer<typeof CreateTopicRequestSchema>;
export type TopicSetupRequest = z.infer<typeof TopicSetupRequestSchema>;
export type CreateWorkdirRequest = z.infer<typeof CreateWorkdirRequestSchema>;
export type DeleteTopicRequest = z.infer<typeof DeleteTopicRequestSchema>;
export type PromoteTopicRequest = z.infer<typeof PromoteTopicRequestSchema>;
export type StarTopicRequest = z.infer<typeof StarTopicRequestSchema>;
export type SeenRequest = z.infer<typeof SeenRequestSchema>;
export type PushSubscribeRequest = z.infer<typeof PushSubscribeSchema>;
export type EndTerminalRequest = z.infer<typeof EndTerminalRequestSchema>;
export type ClearTopicsRequest = z.infer<typeof ClearTopicsRequestSchema>;
export type CloseIdleRequest = z.infer<typeof CloseIdleRequestSchema>;
export type KillTopicRequest = z.infer<typeof KillTopicRequestSchema>;
export type PendingActionRequest = z.infer<typeof PendingActionRequestSchema>;

/** Pending mid-turn queue item as sent to the WebUI client (carries client nonce to retire optimistic bubble). */
export interface WebPendingItem extends PendingQueueItem {
  nonce?: string;
}
/** One unanswered ask card in a topic, oldest first, for the composer jump bar. */
export interface WebPendingAsk {
  id: string;
  line: string;
}
export type ScheduleOpRequest = z.infer<typeof ScheduleOpRequestSchema>;
export type ScheduleEditRequest = z.infer<typeof ScheduleEditRequestSchema>;
export type ModelChooseRequest = z.infer<typeof ModelChooseRequestSchema>;
export type OptionChooseRequest = z.infer<typeof OptionChooseRequestSchema>;
export type SkillOpRequest = z.infer<typeof SkillOpRequestSchema>;

/**
 * An iteration's requests (platform/workbench.ts `IteratePanel`). Shapes and sizes only: what may be
 * done to it now, on which machine and to which file is the daemon's to say.
 */
export const IterateId = z.string().regex(/^[a-z0-9]{6}$/, 'not an iteration id');

const IterateReason = z.string().trim().min(1).max(4000);
const IterateItemNo = z.number().int().min(1);
/** One part of a job, as long as an agent may write it. */
const IteratePart = z.string().trim().min(1).max(8000);
/** Up to the end of 2099. */
const IterateTime = z.number().int().min(0).max(4_102_444_800_000);

/** Person-only settings accepted from the web UI page (security invariant 6). */
const IteratePageSettingsFields = IterateSettingsFields.extend({
  /** `null` clears the daily limit; 0 is rejected to avoid stop-vs-unlimited ambiguity. */
  dailyTokenBudget: z.number().int().min(1).max(1_000_000_000_000).nullable().optional(),
}).strict();

export const IterateNewRequestSchema = z
  .object({
    name: IterateName.optional(),
    host: z.string().regex(BOOKMARK_HOST, 'not a machine id').optional(),
    dir: z.string().min(1).max(4096),
    inPlace: z.boolean().optional(),
    roles: IterateRoles.optional(),
    settings: IteratePageSettingsFields.optional(),
    direction: IterateDirection.optional(),
  })
  .strict();

export const IterateEditRequestSchema = z
  .object({ id: IterateId, name: IterateName.optional(), roles: IterateRoles.optional(), settings: IteratePageSettingsFields.optional() })
  .strict();

/** The judgements under the direction: the one file a page writes here, checked like any (security invariant 9). */
export const IteratePageRequestSchema = z
  .object({
    id: IterateId,
    text: z.string().max(1500),
    expect: z
      .object({
        mtimeMs: z.number().int().min(0).optional(),
        size: z.number().int().min(0).optional(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/, 'not a sha256').optional(),
        missing: z.boolean().optional(),
        force: z.boolean().optional(),
      })
      .strict(),
  })
  .strict();

export const IterateOpRequestSchema = z.discriminatedUnion('op', [
  z.object({ id: IterateId, op: z.enum(['start', 'pause', 'resume', 'clear', 'end', 'after']) }).strict(),
  z.object({ id: IterateId, op: z.literal('go'), item: IterateItemNo.optional() }).strict(),
  z.object({ id: IterateId, op: z.literal('skip'), item: IterateItemNo.optional(), reason: IterateReason.optional() }).strict(),
  z.object({ id: IterateId, op: z.literal('accept'), items: z.array(IterateItemNo).min(1).max(100) }).strict(),
  z.object({ id: IterateId, op: z.literal('refuse'), item: IterateItemNo, reason: IterateReason }).strict(),
  z.object({ id: IterateId, op: z.literal('back'), item: IterateItemNo, text: IterateReason }).strict(),
  z.object({ id: IterateId, op: z.literal('direction'), text: IterateDirection, version: z.number().int().min(0) }).strict(),
  z.object({ id: IterateId, op: z.literal('dismiss'), ask: z.number().int().min(0), agree: z.boolean() }).strict(),
  z.object({ id: IterateId, op: z.literal('add'), text: IterateReason, at: IterateTime.optional(), each: z.boolean().optional() }).strict(),
  z.object({ id: IterateId, op: z.literal('when'), item: IterateItemNo, at: IterateTime.nullable() }).strict(),
  // `id` is the iteration's here as everywhere, and `routine` the routine's (iterate-routes.ts `opOf`).
  z
    .object({
      id: IterateId,
      op: z.literal('routine'),
      routine: IterateId.optional(),
      cron: IterateCron,
      what: IteratePart,
      done: IteratePart.optional(),
      verify: IteratePart,
      touches: z.array(ProjectPlace).max(50).optional(),
      check: z.boolean().optional(),
      off: z.boolean().optional(),
    })
    .strict(),
  z.object({ id: IterateId, op: z.literal('routineDrop'), routine: IterateId }).strict(),
  z.object({ id: IterateId, op: z.literal('move'), item: IterateItemNo, before: IterateItemNo.nullable() }).strict(),
  z.object({ id: IterateId, op: z.literal('verify'), item: IterateItemNo, need: z.boolean() }).strict(),
  z.object({ id: IterateId, op: z.literal('cross'), item: IterateItemNo, reason: IterateReason.optional() }).strict(),
  z.object({ id: IterateId, op: z.literal('delete'), waiting: z.array(IterateItemNo).max(100) }).strict(),
]);

/**
 * The file window's writes.
 *
 * Every one names exactly one of a topic (its agent's machine; a relative path is against its
 * working directory) or a machine (`host`: `local` or a configured host id; absolute paths only).
 * `path` is a path, not free text: the daemon normalizes it against what that target may reach and
 * refuses anything outside, so the check that matters is there, not here; what this bounds is only
 * the buffer a body can be.
 *
 * `mtimeMs` and `size` are the version check: the file as the page last read it. `missing: true`
 * is the create case. A missing expectation would be a write with no check at all, so the schema
 * asks for both, and the page sends what it read.
 */
const FilesHost = z.string().regex(BOOKMARK_HOST, 'not a machine id');
const FilesSelector = { topic: TopicId.optional(), host: FilesHost.optional() };

/** Both or neither is a request that does not say where it is aimed. */
function oneSelector(v: { topic?: string; host?: string }, ctx: z.RefinementCtx): void {
  if ((v.topic === undefined) === (v.host === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['topic'], message: 'name exactly one of topic and host' });
  }
}

export const FilesWriteRequestSchema = z
  .object({
    ...FilesSelector,
    path: z.string().min(1).max(4096),
    /** Characters, not bytes; the daemon refuses one over 1 MiB of UTF-8. */
    text: z.string().max(1_100_000),
    mtimeMs: z.number().int().min(0).optional(),
    size: z.number().int().min(0).optional(),
    /** The content version read with the file: what a same-length edit cannot change unnoticed. */
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/, 'not a sha256')
      .optional(),
    missing: z.boolean().optional(),
    /** The person chose "overwrite" after a conflict: skip the version check, nothing else. */
    force: z.boolean().optional(),
  })
  .strict()
  .superRefine(oneSelector);
export type FilesWriteRequest = z.infer<typeof FilesWriteRequestSchema>;

export const FilesCreateRequestSchema = z
  .object({
    ...FilesSelector,
    path: z.string().min(1).max(4096),
    /** A directory, rather than an empty file. */
    dir: z.boolean().default(false),
  })
  .strict()
  .superRefine(oneSelector);
export type FilesCreateRequest = z.infer<typeof FilesCreateRequestSchema>;

export const FilesRenameRequestSchema = z
  .object({
    ...FilesSelector,
    from: z.string().min(1).max(4096),
    to: z.string().min(1).max(4096),
  })
  .strict()
  .superRefine(oneSelector);
export type FilesRenameRequest = z.infer<typeof FilesRenameRequestSchema>;

export const FilesRemoveRequestSchema = z
  .object({ ...FilesSelector, path: z.string().min(1).max(4096) })
  .strict()
  .superRefine(oneSelector);
export type FilesRemoveRequest = z.infer<typeof FilesRemoveRequestSchema>;

/**
 * One change to the file window's bookmarks (bookmarks.ts): by operation, so two devices do not
 * clobber each other. A bookmark is a label — opening it is checked like any path.
 */
export const FilesBookmarkRequestSchema = z
  .object({
    op: z.enum(['add', 'remove']),
    host: FilesHost,
    path: z
      .string()
      .min(1)
      .max(MAX_BOOKMARK_PATH)
      .refine((p) => ABSOLUTE_PATH.test(p) && !p.includes('\0'), 'not an absolute path'),
    name: z.string().max(MAX_BOOKMARK_NAME).optional(),
    kind: z.enum(['dir', 'file']).optional(),
  })
  .strict();
export type FilesBookmarkRequest = z.infer<typeof FilesBookmarkRequestSchema>;

/**
 * One save of an instruction file (daemon/instructions-panel.ts). The target is a closed union —
 * a global file by name, or an agent and a path the daemon checks against what that agent's
 * harness references now — and the version fields are the file window's, for the same check.
 */
const InstructionsVersion = {
  /** Characters, not bytes; the daemon refuses one over 1 MiB of UTF-8. */
  text: z.string().max(1_100_000),
  mtimeMs: z.number().int().min(0).optional(),
  size: z.number().int().min(0).optional(),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'not a sha256')
    .optional(),
  missing: z.boolean().optional(),
  force: z.boolean().optional(),
};
export const InstructionsWriteRequestSchema = z.discriminatedUnion('scope', [
  z
    .object({ scope: z.literal('global'), name: z.string().min(1).max(64), ...InstructionsVersion })
    .strict(),
  z
    .object({
      scope: z.literal('agent'),
      agent: z.string().min(1).max(128),
      path: z.string().min(1).max(4096),
      ...InstructionsVersion,
    })
    .strict(),
]);
export type InstructionsWriteRequest = z.infer<typeof InstructionsWriteRequestSchema>;

/** Gateway plugin id (manifest id or stable `unidentified:<hash>` fallback for unreadable entries). */
export const GATEWAY_PLUGIN_ID_RE = /^(?:[a-z][a-z0-9-]{0,63}|unidentified:[0-9a-f]{12}(?:-\d{1,6})?)$/;
export const GatewayPluginId = z.string().regex(GATEWAY_PLUGIN_ID_RE, 'not a gateway plugin id');

export const GatewayPluginSettingsUpdateRequestSchema = z
  .object({
    id: GatewayPluginId,
    revision: z.number().int().min(0),
    set: z.record(z.string().min(1).max(64), z.unknown()).optional(),
    unset: z.array(z.string().min(1).max(64)).max(200).optional(),
  })
  .strict();
export type GatewayPluginSettingsUpdateRequest = z.infer<typeof GatewayPluginSettingsUpdateRequestSchema>;

export const GATEWAY_PLUGIN_VIEW_ID_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
export const GATEWAY_PLUGIN_VIEW_INSTANCE_RE = /^[0-9a-f]{64}$/;
export const GATEWAY_PLUGIN_VIEW_STREAM_ID_RE = /^[0-9a-f]{64}$/;
export const GATEWAY_PLUGIN_VIEW_STREAM_PURPOSE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;

export const GatewayPluginViewOpenRequestSchema = z
  .object({
    plugin: GatewayPluginId,
    view: z.string().regex(GATEWAY_PLUGIN_VIEW_ID_RE, 'not a gateway plugin view id'),
    params: z.record(z.string(), z.unknown()).optional(),
    topic: z.string().min(1).max(64).optional(),
  })
  .strict();

export const GatewayPluginViewCallRequestSchema = z
  .object({
    instance: z.string().regex(GATEWAY_PLUGIN_VIEW_INSTANCE_RE, 'not a gateway plugin view instance'),
    method: z.string().min(1).max(128),
    params: z.unknown().optional(),
    timeoutMs: z.number().int().min(1).max(30_000).optional(),
  })
  .strict();
export type GatewayPluginViewCallRequest = z.infer<typeof GatewayPluginViewCallRequestSchema>;
export type GatewayPluginViewOpenRequest = z.infer<typeof GatewayPluginViewOpenRequestSchema>;

export const GatewayPluginViewInstanceRequestSchema = z
  .object({
    instance: z.string().regex(GATEWAY_PLUGIN_VIEW_INSTANCE_RE, 'not a view instance id'),
  })
  .strict();
export type GatewayPluginViewInstanceRequest = z.infer<typeof GatewayPluginViewInstanceRequestSchema>;

export const GatewayPluginViewStreamOpenRequestSchema = z
  .object({
    instance: z.string().regex(GATEWAY_PLUGIN_VIEW_INSTANCE_RE, 'not a gateway plugin view instance'),
    purpose: z.string().regex(GATEWAY_PLUGIN_VIEW_STREAM_PURPOSE_RE, 'not a valid stream purpose'),
    mode: z.enum(['duplex', 'download']).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    maxBytes: z.number().int().min(1).max(256 * 1024 * 1024).optional(),
    dropPolicy: z.enum(['none', 'drop-oldest']).optional(),
  })
  .strict();
export type GatewayPluginViewStreamOpenRequest = z.infer<typeof GatewayPluginViewStreamOpenRequestSchema>;

export const GatewayPluginEntryActionRequestSchema = z
  .object({
    plugin: GatewayPluginId,
    entry: z.string().regex(GATEWAY_PLUGIN_VIEW_ID_RE, 'not a gateway plugin entry id'),
    topic: z.string().min(1).max(64).optional(),
    message: z.string().min(1).max(128).optional(),
  })
  .strict();
export type GatewayPluginEntryActionRequest = z.infer<typeof GatewayPluginEntryActionRequestSchema>;

export const ManagedTopicControlRequestSchema = z
  .object({
    topic: z.string().min(1).max(64),
    action: z.enum(['pause', 'resume', 'takeover', 'handback', 'terminate', 'pause-all', 'resume-all']),
  })
  .strict();
export type ManagedTopicControlRequest = z.infer<typeof ManagedTopicControlRequestSchema>;

export const ManagedTopicVisibilityRequestSchema = z
  .object({
    topic: z.string().min(1).max(64),
    visibility: z.literal('visible'),
  })
  .strict();
export type ManagedTopicVisibilityRequest = z.infer<typeof ManagedTopicVisibilityRequestSchema>;

/**
 * Validate one inbound body against a schema.
 *
 * Returns a result rather than throwing, and names the offending path, so the server answers
 * `400` with something a person debugging the page can act on — the same contract as
 * `parseIpcRequest`.
 */
export function parseBody<T>(
  schema: z.ZodType<T>,
  raw: unknown
): { ok: true; value: T } | { ok: false; error: string } {
  const result = schema.safeParse(raw);
  if (result.success) return { ok: true, value: result.data };
  const first = result.error.issues[0];
  const where = first?.path.join('.') || '(root)';
  return { ok: false, error: `malformed request: ${where} ${first?.message ?? ''}`.trim() };
}

/**
 * What the server pushes down the SSE stream.
 *
 * `msg` is an UPSERT, not an append: a message the page already holds under that id is
 * replaced in place. One event kind rather than separate send/edit kinds, because the
 * daemon's streaming writer edits the same message dozens of times per turn and the page
 * would have to treat "edit an id I have never seen" as an append anyway — a reconnect
 * mid-turn produces exactly that. With upsert semantics there is no such case to get wrong.
 */
export type WebEvent =
  /**
   * Full replay of one topic, sent when a client connects without a resumable position.
   *
   * No longer sent on EVERY connect: a stream that reconnects with a `Last-Event-ID` the
   * backlog still covers is caught up with the events it missed instead. Re-sending the whole
   * conversation after every network blip was the single most expensive thing this protocol
   * did on a weak link.
   */
  | {
      t: 'sync';
      topic: string;
      messages: WebMessage[];
      /** Present on the first `sync` of a stream; omitted on subsequent `sync`s of a multiplexed stream. */
      commands?: SlashCommandSpec[];
      /** Present on the first `sync` of a stream; omitted on subsequent `sync`s of a multiplexed stream. */
      topics?: Topic[];
      /** The version of `topics` (see the `topics` event); omitted when `topics` is omitted. */
      tv?: number;
      /** Messages stored in the room ring that count as news (unread.ts); may exceed `messages.length` when windowed. */
      totalCount?: number;
      /** True when older messages exist before `messages[0]` and can be paged via `GET /api/messages`. */
      hasMore?: boolean;
      /** Monotonic room-local sequence cursor of `messages[0]` for `GET /api/messages?before=`. */
      oldestSeq?: number;
      /**
       * Some message before `messages[0]` can still be gone back to (`rewindTurn`). Absent, that mark goes
       * from whatever the page holds up there: it was cleared further back than the backlog reaches.
       */
      rewindAbove?: true;
      /** Send nonces confirmed in messages older than the tail window, so `settleUnsure` does not misclassify them. */
      recentNonces?: string[];
      /**
       * Which run of the daemon these messages come from — `WebRoom`'s construction time.
       *
       * The page caches transcripts locally and paints them before this sync arrives, so it
       * needs to know whether a cached message and an incoming one that share an id are the
       * same message. They are not, necessarily: `nextId` counts from `w1` per process, and a
       * restart hands the same ids out again. Without a generation to key on, the first reply
       * after a restart would silently overwrite a cached message from before it.
       *
       * Epochs are only ever compared for equality — the page reads no meaning into the value.
       */
      epoch: number;
      /**
       * This topic is older than the running daemon and has nothing left in memory.
       *
       * Set so the page can say WHY it is showing an empty room. Before 2.13.0 only a starred
       * topic's transcript was kept (see `room.ts` `TranscriptStore`), so a restart left rows that
       * open onto nothing — which, rendered faithfully, is indistinguishable from a page that failed
       * to load — and those rows are still there. It also covers the milder case of a topic created
       * before the restart and never spoken in; both are honestly described as "older than this
       * process, nothing here".
       */
      stale?: boolean;
      /** The topic's kept transcript file on disk could not be read; the original file is kept aside. */
      transcriptDamaged?: boolean;
      /** The topic's agent status as of this sync; absent when there is none to show. */
      status?: AgentStatus;
      /**
       * The agents this topic could be given to, for a room with nothing in it yet: the page lays
       * them out in place of the empty transcript, and a tap sends `/agent <id>`. Only on a sync,
       * and only for an empty room — once anything has been said the transcript is the page, and a
       * topic that has started with its agent cannot move (see `WorkbenchHost.useAgentCatalog`).
       */
      agents?: AgentCatalog;
      /** Machines the daemon cannot reach right now (`machines` below); absent when there are none. */
      offline?: OfflineMachine[];
      /** Messages currently held in the gateway's mid-turn pending queue for this topic. */
      pending?: WebPendingItem[];
      /** Unanswered ask cards in this topic (oldest first); absent when none. */
      asks?: WebPendingAsk[];
      /** The topic's background tasks as of this sync; absent when it has none, live or ended. */
      bgtasks?: BackgroundTasksView;
    }
  /**
   * A message: a new one, or, with `seq`, a change to one the topic already had. `seq` is where that
   * one stands (the `oldestSeq` cursor): a page that has not loaded that far back leaves the change to
   * paging, or it would add an old message after the newest one.
   */
  | { t: 'msg'; topic?: string; msg: WebMessage; seq?: number }
  | { t: 'del'; topic?: string; id: string }
  | { t: 'react'; topic?: string; id: string; emoji: string; on: boolean }
  | { t: 'typing'; topic?: string; on: boolean }
  /**
   * The topic's agent status changed — the strip above the composer. Absent `status` clears it.
   *
   * STATE, not history, and sent like it: never sequenced or kept in the backlog, so a busy turn's
   * stream of them cannot push the messages a reconnect needs out of it. A resumed stream is handed
   * the current one after its replay instead (see `WebRoom.subscribe`) — the only one it needs.
   */
  | { t: 'status'; topic?: string; status?: AgentStatus }
  | { t: 'pending'; topic?: string; items: WebPendingItem[] }
  /** Unanswered ask cards changed (STATE, never sequenced; also sent on resume). */
  | { t: 'asks'; topic?: string; items: WebPendingAsk[] }
  /**
   * The topic's background tasks changed (the tray above the status line). STATE like `status`:
   * never sequenced or kept in the backlog, and handed to a resumed stream after its replay.
   */
  | { t: 'bgtasks'; topic?: string; tasks: BackgroundTasksView }
  | { t: 'commands'; commands: SlashCommandSpec[] }
  /**
   * The whole topic list, at version `tv`: in a sync, and to a resumed stream whose list is older.
   *
   * Every list event crosses topics — the switcher has to stay current without every client
   * subscribing to rooms nobody is reading — and none is sequenced, since none belongs to a room.
   * A page resuming says which version it holds (`?tv=`), and is sent this only if that moved.
   */
  | { t: 'topics'; topics: Topic[]; tv: number }
  /**
   * What changed in the topic list since the version every client was sent last: the rows that
   * differ (whole rows, replacing the page's by id; a new one is appended), the ids that went, and
   * the order only when the page could not work it out by sorting on `lastAt` (`derivedOrder`).
   *
   * A kind of its own rather than a variant of `topics`, for a page from before it: one still open
   * across the upgrade ignores an event it does not know, where a `topics` without its list would
   * have read as "every topic is gone" — and a page that thinks so opens a new one.
   */
  | { t: 'topic-rows'; tv: number; rows: Topic[]; gone?: string[]; order?: string[] }
  /**
   * A resumed stream has been handed everything it missed (the replay, then the state no backlog
   * keeps). The answer to a page that asked to resume instead of being sent a sync: one that came
   * back to a topic it still held in memory has no sync coming to say it is caught up.
   */
  | { t: 'resumed'; topic?: string; epoch?: number; visibleCount?: number }
  /**
   * The machines the daemon cannot reach changed — every one of them, so an empty list says they
   * are all back. State like `status`, never sequenced, and to every client like `topics`: the
   * topic list marks a row whose machine is gone, whichever topic the page is in.
   */
  | { t: 'machines'; offline: OfflineMachine[] }
  /**
   * The agents a new topic offers changed (`/reload`): to every client like `machines`, so the next
   * new topic draws the list as it is now. No `agents` = one agent, nothing to choose.
   */
  | { t: 'launch'; agents?: AgentCatalog }
  /**
   * A gateway plugin's state or settings changed: tell open pages to re-fetch from `/api/gateway-plugins`.
   */
  | { t: 'gateway-plugins-changed' }
  /**
   * Gateway plugin declarative UI entries changed: tell open pages to re-fetch from `/api/gateway-plugins/entries`.
   */
  | { t: 'gateway-plugin-entries-changed' }
  /**
   * Targeted gateway plugin view event (`ui.emit`), routed only to SSE connections belonging
   * to the login session that owns the target view instance.
   */
  | {
      t: 'gateway-plugin-view-event';
      instance: string;
      plugin: string;
      view: string;
      event: string;
      data?: unknown;
    }
  /**
   * Server-side plugin broadcast event (`PluginHost.events.push`), fanned out to all connected
   * SSE clients without sequence numbering or backlog retention.
   */
  | { t: `plugin:${string}:${string}`; plugin: string; type: string; data: unknown }
  /**
   * The daemon is going away; stop this stream.
   *
   * `EventSource` reconnects after ANY close, including a clean one, so without this a tab left
   * open through a restart retries a dead port on EventSource's own schedule and looks connected
   * meanwhile. The page closes the stream itself, says it is reconnecting, and opens a new one on a
   * back-off — new, so it carries no resume point and the daemon that answers sends a full sync.
   * It used to stop for good and ask for a reload, which on a phone nobody saw until they typed.
   */
  | { t: 'bye' }
  | RewoundEvent;

/**
 * Emitted over SSE when `/rewind <N>` truncates a topic in place.
 */
export interface RewoundEvent {
  t: 'rewound';
  topic: string;
  fromKey: string;
  turn: number;
  text: string;
  attachments?: readonly unknown[];
}

/**
 * One topic's state, as `GET api/topic` answers it.
 *
 * The same three things a sync says about the room itself, plus the event id that sync would
 * have been numbered with. The web UI fetches it for the topics that need a person — the page
 * while it is on screen, the service worker when a push about the topic arrives — and keeps it in
 * the browser's transcript cache, so opening one paints at once and enters it the way a topic held
 * in memory is entered: paint these messages, open the stream with `?last=`.
 *
 * Read-only: asking for one attaches nothing, announces no list, and marks nothing seen.
 */
export interface TopicSnapshot {
  topic: string;
  /** Which run of the daemon these messages belong to — the sync's `epoch`. */
  epoch: number;
  /** `<topic>.<run>.<seq>`, the id a sync of this room would carry; usable as `?last=`. */
  last: string;
  /**
   * The topic row's `lastAt` as of these messages. The page compares it with the row to tell a
   * cached copy that has the latest reply from one that does not; the service worker, which has no
   * topic list, has no other way to stamp what it keeps.
   */
  lastAt: number;
  /** The room is empty because the topic predates this daemon (the sync's `stale`). */
  stale?: boolean;
  /** The topic's kept transcript file on disk could not be read; the original file is kept aside. */
  transcriptDamaged?: boolean;
  messages: WebMessage[];
  totalCount?: number;
  hasMore?: boolean;
  oldestSeq?: number;
  recentNonces?: string[];
  /** Unanswered ask cards in this topic (oldest first); absent when none. */
  asks?: WebPendingAsk[];
  /**
   * The answer to `?since=<last>`: `messages` are only those added, edited or reacted to after
   * `since`, as the room holds them now and in its order, and `gone` the ids removed since. The
   * page merges them into its copy by id instead of replacing it. Absent when the room could not
   * say (another run, or past its backlog), and the answer is then the plain snapshot.
   */
  delta?: true;
  gone?: string[];
  /** On a delta: each message's room-local seq (the `oldestSeq` cursor), in `messages` order. */
  seqs?: number[];
}

/** One older page returned by `GET /api/messages?t=<topic>&before=<seq>&limit=<n>`. */
export interface MessagesPage {
  topic: string;
  epoch: number;
  messages: WebMessage[];
  hasMore: boolean;
  oldestSeq?: number;
  totalCount: number;
}

/**
 * `GET /api/launch`: what a new topic offers — the agents, and each one's starting folder — as the
 * gateway listed it last. The page keeps it and draws every new topic from it without asking.
 */
export interface LaunchSnapshot {
  /** Absent with one agent: a new topic has nothing to choose. */
  agents?: AgentCatalog;
  /** Each agent's root listing that could be read; an agent whose host did not answer is missing. */
  roots: WorkdirScreen[];
  /** Milliseconds since it was listed — an age, so a page with a different clock can tell. */
  age: number;
}

/** One message as the page holds it. `html` is already rendered and escaped by web-markdown. */
export interface WebMessage {
  id: string;
  /** Whether the operator wrote it — the page's only styling distinction. */
  own: boolean;
  html: string;
  /** Epoch ms, for the dim timestamp. */
  at: number;
  /**
   * Buttons under the message. REQUIRED, and empty rather than absent when there are none.
   *
   * Because the daemon retires a menu by editing it with an EMPTY list — `retireAsk`,
   * `editModelMenu`, `editWorkdirMenu`, `editSettingsMenu` all call
   * `editButtons(ref, text, [])`. If this were optional and an empty list were sent as
   * "absent", the page's `if (msg.buttons)` would leave the old buttons live under an
   * already-answered question. That is the exact bug `editButtons` exists to fix on Slack and
   * Lark (see `daemon.ts` retireAsk), and it would be a shame to reintroduce it here.
   */
  buttons: ButtonSpec[];
  /**
   * The `/setting` screen this message IS, when the daemon sent one (see `SettingsScreen`).
   *
   * The page draws rows of label and value from these fields instead of reading a button's label
   * and guessing where the value begins — which is what produced `Default model · cc · (harness …`
   * on a phone. Present only on a live settings menu: a message that became history loses its
   * buttons and this with them, for the same reason.
   */
  settings?: SettingsScreen;
  /**
   * This message WAS a settings screen and has been retired in place.
   *
   * The page keeps settings screens out of the transcript — it draws them in a page of their own
   * (see page.ts `takeSettings`) — and a retired one would otherwise come back as a line of text
   * the moment the page is reloaded, or the transcript is re-synced. Set by `room.revise` when a
   * screen is removed without the message becoming another menu: the scheduled-task handover
   * keeps its buttons and IS a menu again, so it is not marked and does show.
   */
  wasSettings?: boolean;
  /** Structured directory browser payload for live `/cd` and post-`/agent` placement menus. */
  workdir?: WorkdirScreen;
  /** Structured handoff action attached to a refused agent switch so the page can open a new topic with an unsent draft. */
  handoff?: AgentHandoffAction;
  /**
   * The question this message is (SendOptions.ask), drawn as a card around `html` — which is then
   * the question alone (web-markdown.ts renderWebAsk), not the text other platforms get. Kept
   * after it is settled and across a restart: an answered question is still read as one.
   */
  ask?: AskCard;
  /** Declarative card posted by a gateway plugin (`SendOptions.pluginCard`). */
  pluginCard?: PluginCard;
  /** Lifecycle reactions currently on this message (👀 / ✅ / ❌). Empty, never absent, for the same reason. */
  reactions: string[];
  /**
   * Set when the agent used a native reply; rendered as a quote above the body. `id` is the
   * message replied to, from the same run (`g`) as this one: it is what pairs a side answer
   * (`kind: 'aside'`) with the `/btw` it answers, so the page can take both out of the transcript.
   * Absent on a reply kept from an older version.
   */
  quote?: { html: string; id?: string };
  /**
   * Set when the message IS a file the agent sent.
   *
   * `image` says the download URL may be pointed at an `<img>`: the server will serve that one
   * as itself rather than as an octet-stream attachment. The page does not decide this from the
   * name — `room.ts` `inlineImageType` is the single place that answers it, so the tag the page
   * writes and the headers the server sends can never disagree about the same file.
   *
   * `view` is where the page can fetch the file rendered for reading (`server.ts` `view`), set
   * only for a name `reading.ts` `readableKind` accepts — the same arrangement, so the page offers
   * a reader for exactly the files the server will render.
   */
  file?: { name: string; url: string; image?: boolean; view?: string };
  /**
   * The `nonce` of the send this message is the echo of. Only ever set on the operator's own.
   *
   * The page shows a message the moment it is typed, before the POST has been answered, and
   * that local bubble has to be retired when the real one arrives or the transcript shows it
   * twice. Matching on the text would be a guess; the nonce is already round-tripping for
   * idempotency, so it is the exact answer and costs one field.
   */
  nonce?: string;
  /**
   * The item this message continues (SendOptions.series): every message of one subagent carries
   * the call that started it, so the page draws a card that overflowed into another message, or
   * one resumed in a later turn, as one subagent. A grouping key only — never drawn.
   */
  series?: string;
  /**
   * On a subagent's newest card: how it ended, as its topic's background tasks told it
   * (`WebRoom.setBackgroundTasks`). Kept with the message, since the tasks forget it. That a subagent
   * RUNS is never kept: only `bgtasks` says so, and a card with no end and no task was interrupted.
   */
  subagentEnd?: SubagentEnd;
  /** Left to be looked up, not told (SendOptions.quiet). Kept, or a restart would count it as unread. */
  quiet?: boolean;
  /**
   * What the message is beyond its text (SendOptions.kind): a tool-progress bubble, a sub-agent
   * dispatch, or a sub-agent report.
   *
   * The page needs to know rather than sniff the markup. For `tools` it is what puts the "Show
   * all" control under the bubble and keeps the lines a reader opened open while the bubble is
   * still being edited — most of a tool bubble's life. `dispatch` and `report` are drawn with a
   * mark of their own so they cannot be read as the agent's next reply; `report` also keeps the
   * folded lines of a tool bubble.
   */
  kind?: MessageKind;
  /**
   * What this turn changed in the workspace (`daemon/turn-changes.ts`): how many files, and the
   * line counts. Set on the last message of a finished turn, by `WebRoom.attachTurnChanges`.
   *
   * Part of the message rather than a separate event on purpose: the transcript store and the
   * browser's cache keep the whole message, so the entry is still under the reply after a reload,
   * a reconnect or a daemon restart — and it is drawn only while the page has somewhere to open
   * the diff (`window.openGitWindow`), which is what keeps it off a page without that panel.
   */
  turnChanges?: TurnChangeEntry;
  /** 1-based turn number when this own message opens a rewindable turn in the current generation. */
  rewindTurn?: number;
  /** The name of the card this message is (SendOptions.card): it is found by that to be brought up to date, and a rewind leaves it. */
  card?: string;
  /**
   * The run of the daemon this message was said in (that run's sync `epoch`), set only on a message
   * kept on disk from an EARLIER run — a topic's transcript, restored at startup.
   *
   * The page identifies a message by `<generation>:<id>` and takes the sync's epoch as everyone's
   * generation, so without this a restored message would arrive under the new run's key: a second
   * copy beside the one its own cache kept under the old key, and drawn as live when its buttons
   * name a process that is gone. With it, it has the key the cache already has and is drawn as
   * history.
   */
  g?: number;
}
