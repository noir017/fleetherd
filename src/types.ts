/**
 * Domain types shared across modules. Data shapes only; behavior lives in each module.
 */

export type ConversationKind = 'direct' | 'group' | 'thread';

/**
 * WHERE a message lives: identity, not address.
 * Carries routing/gating fields (`space`, `kind`, `user`) that outbound wire addressing does not need.
 */
export interface ConversationRef {
  /** Platform INSTANCE id (the `platforms:` map key) — what routing `when.platform` and `access.allowFrom` match. */
  platform: string;
  /** Real channel/chat id (valid API target on its own): the thread's own id when in a Discord thread; still chat id inside a Telegram topic. */
  channel: string;
  /**
   * Sub-lane needing an extra wire param (Telegram `message_thread_id`, Slack `thread_ts`).
   * Absent when threads are channels: a Discord thread has `kind: 'thread'` with no `thread` (`channel` addresses it).
   */
  thread?: string;
  /** Guild / workspace / team id, when the platform has one. Matched by routing `when.serverId`. */
  space?: string;
  /** Single thread/DM witness for routing and gating. */
  kind: ConversationKind;
  /** Sender id (part of identity under `per_user` scope; also the `access.allowFrom` subject). */
  user: string;
}

/** WHERE to send: the subset of ConversationRef the platform layer puts on the wire. */
export interface ConversationAddress {
  channel: string;
  thread?: string;
}

/**
 * Agent permission tiers, from most to least asked (`agents[].permissions`).
 * Semantics live in core/permission-levels.ts; config/schema.ts mirrors this union with `satisfies`.
 */
export type PermissionLevel = 'plan' | 'ask' | 'edits' | 'auto' | 'full';

/**
 * Supported agent harness presets (`agents[].harness`), plus `'custom'` for arbitrary ACP commands.
 * config/schema.ts mirrors this union with `satisfies`.
 */
export type Harness = 'claude' | 'gemini' | 'codex' | 'opencode' | 'dsh' | 'agy' | 'custom';

/**
 * Conversation session scope (`session.scope`, overridable per route via `use.scope`).
 * config/schema.ts mirrors this union with `satisfies`.
 */
export type SessionScope = 'per_thread' | 'per_channel' | 'per_user' | 'shared';

/**
 * A platform-agnostic message reference, usable for in-place edit / reaction / reply.
 *
 * Carries the full address rather than a channel string so that an operation on a
 * message inside a Telegram topic or a Slack thread still knows its lane. (Edits and
 * reactions happen not to need the lane on either API — but a ref that silently dropped
 * it was a trap for every future operation that does, and `reply` genuinely needs it.)
 */
export interface MessageRef {
  address: ConversationAddress;
  messageId: string;
}

/** Inbound message (already normalized by the Satori adapter core). */
export interface InboundMessage {
  /**
   * Where this message lives: channel, optional sub-lane (topic/thread), space, kind.
   * The single source of truth for routing, gating and every reply — see
   * core/conversation.ts for why this is a struct and not a composite string.
   */
  conversation: ConversationRef;
  /** Platform type ('discord'/'telegram'/…), for logs and type-specific behavior. Optional: absent on synthesized messages. */
  platformType?: string;
  messageId: string;
  /**
   * Which message this is when the gateway sends it again (a Retry rewrites `messageId` and
   * `timestamp`): the original's identity, so the prompt keeps its id (daemon/failed-input.ts).
   */
  deliveryId?: string;
  /** Plain text content (platform markup stripped). */
  content: string;
  /** Target message id of a quote/reply (if any). */
  quoteId?: string;
  /** Original timestamp (ms); injected by the adapter so core logic never reads the system clock. */
  timestamp: number;
  /**
   * Platform URLs of attachments (image/audio/file), fetchable by the agent on demand.
   * mime/size are best-effort from the adapter (undefined if unavailable); used to decide inbound download/injection.
   *
   * `audio` is its own type (rather than folded into `file`, as it was) because it is the one
   * distinction a later decision needs and cannot recover: a voice message is transcribed (see
   * core/voice.ts), and a Feishu voice note declares no mime and no name, so once the element type
   * is flattened nothing short of downloading it says it was audio. Everywhere else it is treated
   * exactly as a file.
   */
  attachments?: Array<{
    type: 'image' | 'audio' | 'file';
    url: string;
    name?: string;
    /** Content type (e.g. `text/plain`, `image/png`), filled if the adapter can obtain it. */
    mime?: string;
    /** Byte size, filled if the adapter can obtain it; used for inline/download threshold decisions. */
    size?: number;
  }>;
  /**
   * The platform's own files the text links to (a web UI `f/<token>` link the person pasted). The agent
   * gets them as it gets attachments; a command, an answer to a question and a voice message still see
   * words only. Set by the platform alone, from what a person sent: nothing checks it again.
   */
  linkedFiles?: InboundMessage['attachments'];
  /** `content` without those links, for the agent that gets the files: it would open an address it cannot log in to. */
  linkedText?: string;

  // ---- Platform-normalized supplementary fields (all optional, backward compatible) ----
  // Filled by the adapter normalization layer for gating / identity labeling / reply backfill.

  /** Sender display name; labels who's speaking in multi-party context for the agent. */
  authorName?: string;
  /** Whether the sender is a bot; used for gating (allowBots: none/mentions/all filters on this). */
  authorIsBot?: boolean;
  /** Whether this message @-mentioned the bot itself; used for gating (guild channels need a mention by default). */
  mentionedSelf?: boolean;
  /** Body of the replied-to message; used for reply backfill (feeds context to the agent). */
  quotedContent?: string;
  /** Sender name of the replied-to message; used for reply backfill (labels the quoted identity). */
  quotedAuthor?: string;
  /** Locale requested by the client (e.g. from an HTTP header or user preference). */
  locale?: string;
  /** Bypass mid-turn pending-steer holding and offer to the running turn immediately. */
  immediate?: boolean;
}

/**
 * Button-click interaction (normalized form of a platform's native interaction).
 * The adapter receives a Discord MESSAGE_COMPONENT interaction, auto-ACKs, and normalizes to this shape.
 */
export interface ButtonInteraction {
  /**
   * Where the click happened — resolved by the SAME profile.resolveConversation as the
   * message path, so a button clicked inside a topic reaches the conversation that
   * posted it. When these disagreed, a blocking `ask` could never match its pending
   * request and sat until timeout.
   */
  conversation: ConversationRef;
  /** Id of the message the clicked button is on. */
  messageId: string;
  /** Button custom_id (the button id given at send time; no prefix added at this layer). */
  buttonId: string;
  /**
   * Text that came with the click. Only the web UI sends one, and only for a control that asks for
   * a typed value (`SettingsScreenTyped`); a chat app's button carries nothing but its id.
   */
  value?: string;
  /** What was filled in, with the submit button of a form card (AskCard.fields); web UI only. */
  form?: FormValues;
  /** Locale requested by the client. */
  locale?: string;
}

/**
 * Normalized form of a slash-command invocation interaction.
 * The adapter receives a Discord APPLICATION_COMMAND interaction, auto-ACKs, and normalizes to this shape.
 */
export interface CommandInteraction {
  /** Where the command was invoked (same resolution as the message path). */
  conversation: ConversationRef;
  /** Interaction message id (the Discord interaction's own id). */
  messageId: string;
  /** Command name, e.g. 'model'. */
  name: string;
  /** Command arguments (e.g. `{ name: 'gpt-x' }`). */
  options: Record<string, unknown>;
  /**
   * Reply closure: replies via followup using the session bound to this interaction.
   * It's a self-contained closure (rather than re-sending by address) because only the
   * original session carries the interaction token needed to hit followup; doing it without
   * the session via internal is possible but requires storing token+app_id ourselves.
   */
  reply: (text: string) => Promise<void>;
}

/**
 * An available command dynamically reported by the agent (ACP).
 * From session/update's `available_commands_update`; a platform-agnostic minimal shape.
 * NOT what the platform menu is built from — that set is fixed at startup from config alone (see
 * daemon buildRegisteredSpecs). This list feeds `/skills` and the harness pickers; when one of its
 * names is invoked the daemon forwards `/<name> <input>` back to the agent as a prompt verbatim
 * (the daemon doesn't interpret the command).
 */
export interface AgentCommand {
  /** Command name (no leading /, e.g. `create_plan`). */
  name: string;
  /** Human-readable description. */
  description: string;
  /** If the command takes input, the hint text shown to the user (ACP unstructured input.hint). */
  hint?: string;
}

/**
 * A question the AGENT asked the user, mid-turn, and is blocked on.
 *
 * From ACP `elicitation/create` (form mode) — the protocol's way for an agent to stop and ask
 * rather than guess. On the `claude` harness this is how the model's own `AskUserQuestion` tool
 * surfaces: the adapter keeps that tool disabled unless the client advertises
 * `clientCapabilities.elicitation.form`, so declaring the capability is what turns "the model
 * guesses, or asks in prose and ends its turn" into "the model asks and waits".
 *
 * Platform-agnostic on purpose: the ACP wire shape (a JSON Schema of `question_<n>` fields with
 * `oneOf` enums) is translated at the protocol boundary, so the daemon renders buttons from this
 * and never sees a schema. Multi-question forms become several rounds, asked in order.
 */
export interface AgentElicitation {
  /** The ask, shown above the first round's buttons (the question text for a single-question form). */
  message: string;
  /** One round per question, in the order the agent listed them. Empty only when `fields` is set. */
  questions: ElicitQuestion[];
  /**
   * The whole form, in the agent's order, when at least one of its fields is filled in rather than
   * picked. It is put to the person at once and answered at once; `questions` is empty then.
   */
  fields?: ElicitField[];
}

/**
 * One field of a form that is filled in. What a password is typed into is a text field like any other;
 * `secret` is the agent's own word for it, and only keeps it off the card of a form it took back.
 */
export type ElicitField = {
  /** Wire field key the value is returned under. */
  key: string;
  label: string;
  description?: string;
  required: boolean;
} & (
  | { kind: 'text'; default?: string; minLength?: number; maxLength?: number; secret?: boolean }
  | { kind: 'number'; integer: boolean; default?: number; min?: number; max?: number }
  | { kind: 'boolean'; default?: boolean }
  | { kind: 'choice'; options: ElicitOption[]; default?: string }
);

/** A form's values by field key; a field left empty has no entry. A choice is its option's `value`. */
export type FormValues = Record<string, string | number | boolean>;

/** One round of an elicitation: what to ask, and the options to offer as buttons. */
export interface ElicitQuestion {
  /** Wire field key the answer must be returned under (`question_<n>`); opaque to the renderer. */
  key: string;
  /** Prompt for this round. For a single-question form this repeats AgentElicitation.message. */
  prompt: string;
  /** Choosable options. Never empty. */
  options: ElicitOption[];
  /**
   * Wire field key for this question's free-text "Other" box (`question_<n>_custom`), when the
   * form offers one. Absent means this question can ONLY be answered by picking an option.
   *
   * This is what makes a typed reply answerable at all: the answer travels under THIS key, and the
   * harness gives it precedence over the enum field (claude-agent-acp's
   * applyAskElicitationResponse: "a typed custom answer wins over the selection"). Without it the
   * only way to honour a typed reply would be to send the enum field a value the agent never
   * offered — which is exactly what ElicitOption's doc says not to do — so a question with no
   * custom key is left un-typeable rather than answered with a guess.
   */
  customKey?: string;
  /**
   * Whether the wire field takes an array (ACP multi-select), i.e. the agent asked "pick every one
   * that applies" and expects however many the user ticks.
   *
   * The daemon honours it by making the question's buttons stateful: a tap toggles a tick and a
   * Done button ends the round. That needs the posted buttons to be redrawable, so it happens only
   * where `capabilities.editButtons` is true — elsewhere the round degrades to one tap (and says
   * so), because a tick the platform can never repaint is worse than no tick at all.
   */
  multi: boolean;
}

/**
 * One choosable option. `label` and `value` are separate because ACP's `EnumOption` separates
 * them: `title` is display text and `const` is what the answer must carry. They happen to be
 * identical for claude's AskUserQuestion bridge (both are the option label), but an MCP server's
 * own elicitation is free to make them differ, and returning the display text as the answer would
 * silently give that server a value it never offered.
 *
 * `description` is the model's own reasoning for this option, and it is the whole point of asking
 * with buttons rather than in prose — a real payload reads "you already run pgvector here, so
 * reusing it costs nothing". Buttons cannot carry it, so the renderer puts it in the message body
 * above them; dropping it would leave the user picking between bare nouns.
 */
export interface ElicitOption {
  label: string;
  value: string;
  description?: string;
}

/**
 * The user's verdict on an elicitation, in ACP's own vocabulary.
 *
 * `cancel` is the answer for "nobody pressed anything": it tells the agent the question was
 * abandoned, which the harness reports back to the model as an unanswered tool call — strictly
 * better than fabricating a choice it will then act on.
 */
export type ElicitAnswer =
  | { action: 'accept'; content: Record<string, string | string[] | number | boolean> }
  | { action: 'decline' }
  | { action: 'cancel' };

/**
 * An agent asking leave to run a tool (ACP `session/request_permission`), as the user is shown it.
 * Only put to the user for an agent whose permission level asks (`plan`, `ask`, `edits`;
 * core/permission-levels.ts).
 */
export interface AgentPermissionRequest {
  /** What the agent wants to do, in its own words — the tool call's title (`touch notes.txt`). */
  title: string;
  /**
   * What the tool will change, beyond the one-line title: the diff of an edit, the text a write
   * will put in the file. Absent when the request carries nothing more than its title (a shell
   * command, whose title already IS the command). Approving a change the user cannot see is not
   * a decision, so this rides under the title rather than being left in the ACP frame.
   */
  detail?: string;
  /**
   * The choices the agent offered, in its order. `label` is the button; `optionId` goes back.
   * `allows` is ACP's option kind as far as a card's colour needs it (allow_* or reject_*), and
   * `always` marks one that also answers the requests after this one (allow_always).
   */
  options: Array<{ optionId: string; label: string; allows?: boolean; always?: boolean }>;
}

/**
 * What became of a permission request. Kept apart from ElicitAnswer because "nobody answered" is a
 * distinct outcome here, not a kind of cancel: the request is declined, and the agent has to be
 * told that it was NOT the user's refusal (see agent-acp.ts answerPermission).
 */
export type PermissionAnswer =
  /** The user picked one of the agent's options. */
  | { kind: 'selected'; optionId: string }
  /** Nobody answered within `waitedMs`. */
  | { kind: 'unanswered'; waitedMs: number }
  /** It could not be put to anyone (`why` says why: a platform without buttons, no lane, …). */
  | { kind: 'unavailable'; why: string }
  /** Called off with its turn (`/stop`, `/new`), or taken back by the agent. */
  | { kind: 'cancelled' };

/**
 * Slash-command registration spec (platform-agnostic minimal description).
 * The adapter maps it to each platform's native command structure (Discord -> Universal.Command).
 */
export interface SlashCommandSpec {
  /** Command name (1-32 chars, lowercase). */
  name: string;
  /** Command description. */
  description: string;
  /** Command arguments (optional). */
  options?: Array<{
    name: string;
    description: string;
    /** Argument type; defaults to string. */
    type?: 'string' | 'boolean' | 'number' | 'integer';
    /** Whether required; defaults to false. */
    required?: boolean;
  }>;
}

/**
 * Identifier of a conversation: which conversation an inbound message belongs to.
 * Computed by core/conversation.ts conversationKey(scope, ref) per scope
 * (per_thread/per_channel/per_user/shared).
 *
 * Deliberately NOT agent-qualified: the agent answering a conversation is a mutable
 * property of it, not part of its identity (see core/conversation.ts).
 */
export type ConversationId = string;

/**
 * What happened to a message offered to a turn that was already running (see AgentSession.steer and
 * InboundMerger), shared because the merger in core/ decides on it and the runtimes in daemon/ produce it.
 *
 * - `joined`   — the harness took it into the running turn and will see it at its next natural point
 *                (between tool calls, before its next request to the model). The turn's reply now
 *                answers it too, and the turn ends only once it has.
 * - `detached` — the harness took it, but answers it outside the turn: the turn had finished inside
 *                the harness a moment before the message got there, and the harness started a turn of
 *                its own for it (codex-acp does this). The reply arrives as background output.
 * - `refused`  — the harness has it NOT. Nothing to join, a harness that cannot, or a message that
 *                must not (a slash command). The caller still holds it and sends it after the turn.
 */
export type SteerOutcome = 'joined' | 'detached' | 'refused';

/** One message held in the gateway's mid-turn queue, not yet handed to the agent (recallable). */
export interface PendingQueueItem {
  id: string;
  content: string;
  at: number;
  attachments?: number;
  /** Whether the running turn can accept this item via immediate send (steer). */
  canSendNow: boolean;
  /** Why it is waiting: 'tool' (tool running), 'delay' (short window), or 'turn' (waiting for turn end). */
  reason: 'tool' | 'delay' | 'turn';
}

/**
 * Tool-bubble render mode (domain concept shared by the core renderer and config schema).
 * off: no render / all: render every tool / new: dedupe consecutive same-name / verbose: include full args.
 */
export type ToolMode = 'off' | 'all' | 'new' | 'verbose';

/** Tool-call (start) event (from the claude agent sdk stream). */
export interface ToolEvent {
  name: string;
  /** Input summary for preview (the renderer truncates). */
  inputPreview: string;
  /** Full args shown in verbose mode. */
  input?: unknown;
  /**
   * Monotonically increasing index, used to relate the corresponding finish event back to this start.
   * The accumulate grouping mode uses it to locate and edit the same bubble (in-place progress refresh).
   */
  index?: number;
  /**
   * The harness's own id for this call (ACP `toolCallId`), when it has one. Unlike `index`, which
   * restarts with every translation state, it names one call for the life of the session — which is
   * what lets the conversation library keep ONE row per call while the start is re-emitted.
   */
  id?: string;
  /**
   * Name of the subagent that ran this tool; undefined when the main agent ran it. The bubble line
   * leads with it, because otherwise a subagent's tools are indistinguishable from the main agent's
   * (see daemon/agent-acp.ts claudeAttribution).
   */
  agent?: string;
  /**
   * The id of the Agent/Task call whose subagent ran this tool; undefined for the main agent's own.
   * What a subagent's tools are grouped by: two subagents can share a name, never a call.
   */
  parent?: string;
  /**
   * This call starts a subagent: `foreground` when the call lasts as long as the subagent does,
   * `background` when it returns at once and the subagent goes on without it.
   */
  spawns?: 'foreground' | 'background';
  /**
   * The harness started this call after the turn was stopped (`/stop`) — the cancel had not reached
   * it yet, or it had not acted on it. The bubble line says so, since the stop's ack right under the
   * reply says "Stopped".
   */
  afterStop?: boolean;
}

/**
 * Tool-finish event: emitted when a tool call ends, paired with the same-index ToolEvent (start).
 * The renderer uses it to update the matching bubble to a "done/duration" state in accumulate mode.
 */
export interface ToolFinishEvent {
  /** Tool name (same as start). */
  name: string;
  /** Index relating back to start; corresponds to ToolEvent.index. */
  index?: number;
  /** The harness's id for the call, as on its ToolEvent. */
  id?: string;
  /** As on its ToolEvent: the call that started the subagent which ran this one. */
  parent?: string;
  /** As on its ToolEvent, read again from the arguments the call ended with. */
  spawns?: 'foreground' | 'background';
  /**
   * The call's arguments as they stood when it ended. A start is re-emitted only when what the
   * bubble shows changes, so arguments that keep streaming after that (a Write's content) reach the
   * library only here.
   */
  input?: unknown;
  /** Success (true = completed normally, false = errored). */
  ok: boolean;
  /** Duration of this tool call (ms). */
  durationMs: number;
}

/**
 * A session's model selector, as the harness exposes it (ACP session config option `model`).
 *
 * Read off the live session rather than from config: `agents[].model` is an intent a harness may
 * ignore (opencode does — it reported its own default until the daemon set the option explicitly),
 * and a harness that pins its model elsewhere (claude, via ANTHROPIC_MODEL) offers no selector at
 * all, which is a different answer from "the list is empty".
 */
export interface ModelSelector {
  /** The model serving this session right now. */
  current?: string;
  /** Selectable ids with the display names (and what each is for) the harness gave them. May be empty. */
  options: Array<{ value: string; name: string; description?: string }>;
}

/**
 * A session's reasoning-effort selector (the ACP config option in the `thought_level` category).
 *
 * Its own type rather than a second use of ModelSelector, although the shape is the same, because
 * the two are not interchangeable: the effort list belongs to the CURRENT MODEL, not to the session
 * — opencode offers one only for a model with reasoning variants, and codex only for a model in its
 * own catalog — so a model switch can reshape it or take it away entirely.
 *
 * `current` is the raw value, `default` included. The footer drops `default` because it names no
 * level; a selector must not, because on claude and opencode it is one of the choices.
 */
export interface EffortSelector {
  /** The config option's id (`effort`, `reasoning_effort`): the key a pin in `agents[].options` uses. */
  id?: string;
  /** The level this session is on right now. */
  current?: string;
  /** Selectable levels with the display names the harness gave them. */
  options: Array<{ value: string; name: string }>;
}

/**
 * A session's modes (the ACP config option in the `mode` category): what the harness offers to
 * run in, by its own ids — `plan`, `acceptEdits`, `workspace-write`. Read for the permission
 * levels a settings screen can offer an agent (core/permission-levels.ts).
 */
export interface SessionModeSelector {
  /** The mode the session is in right now. */
  current?: string;
  /** Selectable modes with the display names the harness gave them. */
  options: Array<{ value: string; name: string }>;
}

/**
 * One usage-quota pool a harness reports, e.g. agy's `gemini-5h` or `3p-weekly`.
 *
 * Kept in the harness's own vocabulary (`id` is its key, verbatim) rather than mapped onto a fixed
 * set of windows here: agy names four pools today and has renamed them before (`gemini-daily` is
 * in the shim's fallbacks for that reason), and a gateway that only understood the four would drop
 * a fifth on the floor instead of showing it.
 */
export interface QuotaPool {
  /** The harness's pool key, verbatim. */
  id: string;
  /** Fraction of the pool still available, 0…1. */
  remaining: number;
  /**
   * When the pool refills, epoch ms. Absent when the harness did not say. A time already past means
   * the window has refilled since it was read: it is shown full (core/quota-view.ts) until the next
   * reading.
   */
  resetsAt?: number;
  /** When the gateway took this reading, epoch ms. */
  readAt?: number;
  /**
   * Whether the model serving the session spends from this pool. agy keeps separate pools for
   * Gemini and for third-party models, and only one of them moves on any given turn.
   */
  active?: boolean;
  /**
   * Which account this pool belongs to, when one `quotaCommand` reports pools for several accounts
   * (e.g. a multi-account driver). Absent for single-account or already-aggregated readings.
   */
  account?: string;
  /**
   * Opaque upstream account identifier (e.g. a proxy's `auth_index`) matched against an observed
   * response header (`quotaAccountHeader`) while keeping `account` human-readable for tooltips.
   */
  accountKey?: string;
  /** Optional human-readable meter detail shown in the status tooltip (e.g. `$12.50 / $100`). */
  detail?: string;
}

/**
 * What a status bar shows about the agent behind one conversation, continuously rather than once
 * per reply (the footer's job).
 *
 * Every field but `agent` is optional because every harness reports a different subset, and an
 * absent field is rendered as nothing rather than as a zero: claude reports cost and (through its
 * transcript) a prompt-cache expiry but no quota on an API key, agy reports quota but no cost,
 * codex reports context and (on ChatGPT OAuth) quota. A guessed value here would be read as a measurement.
 */
export interface AgentStatus {
  /** Agent id as configured (`cc`, `agy`). */
  agent: string;
  /** Short model name, as the footer prints it. */
  model?: string;
  /**
   * The reasoning-effort level in force, as the harness spells it — `default` included, since the
   * strip shows it as a switch; absent while the current model offers no levels.
   */
  effort?: string;
  /**
   * Tokens in context over the window — the same pair `/context` quotes. `compactAt` is where the
   * harness compacts on its own, when that is known below `size` (HarnessProfile.compactAt).
   */
  context?: { used: number; size: number; compactAt?: number };
  /** The agent's own task list, latest as reported (ACP `plan`). Absent when it has none. */
  plan?: PlanStep[];
  /** The turn in flight (turn-progress.ts). Absent between turns. */
  live?: StatusLive;
  /** Cumulative session cost, as the harness reports it. */
  cost?: { amount: number; currency: string };
  /**
   * When the prompt cache written by the session's last request expires, epoch ms. Past this
   * moment the next message re-reads the whole context at full price, which is the reason anyone
   * wants to see it.
   */
  cacheExpiresAt?: number;
  /** Usage-quota pools, in the order the harness listed them. */
  quota?: QuotaPool[];
  /** The agent's own session settings (SessionOption), as the strip shows them. Absent when it has none. */
  options?: StatusOption[];
  /** The agent's effective permission level and offered levels (from core/permission-levels.ts). */
  permissions?: StatusPermissions;
  /** The goal the agent is pursuing (Claude Code's `/goal`); absent when none is set. */
  goal?: StatusGoal;
}

/** One compaction of an agent's context, as ACP's `compaction_update` reports it (daemon/acp-compaction.ts). */
export interface ContextCompaction {
  id: string;
  status: 'in_progress' | 'completed' | 'failed' | 'cancelled';
  /** Why it failed. */
  error?: string;
  /** ACP has no field for these: only from a harness whose profile reads them (HarnessProfile.compactionTokens). */
  tokens?: CompactionTokens;
}

/** What one compaction freed. */
export interface CompactionTokens {
  before: number;
  after?: number;
  /**
   * `automatic`: the context filled up, so `before` is where the harness compacts. `idle`: the harness
   * did it while nobody was using the session, at whatever size it was. `manual`: a `/compact`.
   */
  trigger: 'manual' | 'automatic' | 'idle';
}

/** Where a goal stands, in claude-agent-acp's words (its GoalSnapshot.status). */
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'limited' | 'complete';

/**
 * A goal the agent reported (claude-agent-acp's `session_info_update._meta.goal`, read in
 * daemon/claude-goal.ts). Read-only here: the gateway shows it and never sets or clears one.
 */
export interface AgentGoal {
  objective: string;
  status: GoalStatus;
  /** How many times the harness has checked the goal against the work so far. */
  iterations?: number;
  /** Why the last check said it is not met yet. */
  lastReason?: string;
  /** The harness's own stamp for when it was set; tells a goal set again with the same words apart. */
  createdAt?: number;
}

/**
 * A goal as the status strip carries it: what the agent reported, plus the time spent on it, which
 * the harness does not report. Time accrues only while the goal is active and a turn runs
 * (core/goal-clock.ts); the page adds the seconds since `since` to `usedSeconds` as it draws.
 */
export interface StatusGoal {
  objective: string;
  status: GoalStatus;
  iterations?: number;
  lastReason?: string;
  /** Seconds spent pursuing it in turns that have ended (and before `since` in the one running). */
  usedSeconds: number;
  /** When the running turn took it up, epoch ms; absent unless it is active and a turn runs. */
  since?: number;
}

/** One entry of an ACP `plan` (PlanEntry), as the web UI's status area lists it. */
export interface PlanStep {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** The turn in flight as the status strip shows it: `Step 12 · Bash (8s)`. Epoch ms, daemon clock. */
export interface StatusLive {
  startedAt: number;
  /** Tool calls started this turn. */
  steps: number;
  /** The last tool started, and when; absent before the first. */
  tool?: string;
  detail?: string;
  toolAt?: number;
}

export interface StatusPermissions {
  level: PermissionLevel;
  unset?: boolean;
  offered: PermissionLevel[];
}

/**
 * A session setting the agent defines itself, beyond the model, effort and mode the gateway knows by
 * name: an ACP `select` config option whose category starts with `_`, which the spec leaves to the
 * agent ("Category names beginning with `_` are free for custom use", SessionConfigOptionCategory,
 * @agentclientprotocol/sdk 0.29.0). A web agent driver uses one for the account a session runs on.
 *
 * The gateway knows nothing of what any of them means. It shows them, offers their choices and sends
 * a pick back; whether a value can be changed, and when, is the agent's to say — by what it lists.
 * Nothing is remembered here: the agent keeps its own setting across a reload, so a rebuilt child
 * reports it again rather than being told it.
 */
export interface SessionOption {
  /** The config option's id, which `session/set_config_option` takes. */
  id: string;
  /** Its label, as the agent named it ("Account"). */
  name: string;
  /** The value the session is on now. */
  current?: string;
  /**
   * What it can be set to now. One entry means it cannot be changed at this point — ACP has no
   * "disabled" flag, so an agent that locks a setting lists only the value it is locked on.
   */
  options: Array<{ value: string; name: string; description?: string }>;
}

/**
 * One SessionOption as a status bar shows it: its label, the current choice's name, whether there is
 * anything else to pick, and the current choice's description (the agent's own note on it, e.g. that
 * an account's quota is used up). Only `id` and `name` when the setting is known to exist but its
 * state is not — a conversation whose session has not started.
 */
export interface StatusOption {
  id: string;
  name: string;
  /** The current choice's display name. */
  value?: string;
  /** Only one choice is offered: the setting cannot be changed now. */
  fixed?: boolean;
  /** The current choice's description, when the agent gave one. */
  note?: string;
}

/**
 * The agents a conversation that has not started yet could be handed to, grouped by machine — what
 * a page with room for it lays out instead of an empty transcript (the web UI's new topic).
 *
 * Built by `core/agent-menu.ts` agentCatalog from the same grouping the `/agent` menu uses, so the
 * two cannot call one machine different things.
 */
export interface AgentCatalog {
  /**
   * The agent that answers if nobody chooses: the conversation's binding, else where it routes by
   * default. The page marks it, because "just type" is an answer too and this is who it reaches.
   */
  current: string;
  /** True when an agent has been explicitly bound to this conversation (not just the route default). */
  agentChosen?: boolean;
  /** True when a working directory has been explicitly chosen for this conversation. */
  cwdChosen?: boolean;
  groups: AgentCatalogGroup[];
}

export interface AgentCatalogGroup {
  /** The machine: `agents[].group`, else its host, else `LOCAL_GROUP`. */
  name: string;
  agents: AgentCatalogEntry[];
}

/**
 * A machine the gateway cannot reach right now, named the way the agent menus and the web UI's topic
 * list name it (`core/agent-menu.ts` agentPlaceOf: an agent's group, else its host).
 *
 * Built by `core/agent-menu.ts` offlinePlaces from what `daemon/host-availability.ts` measured. A
 * place is listed only when EVERY agent placed there runs on a host that cannot be reached: a group
 * spanning two hosts with one of them down still has agents that answer.
 */
export interface OfflineMachine {
  name: string;
  /** Epoch ms of the first failed check of the outage (of the last of its hosts to go, for a group). */
  since: number;
}

export interface AgentCatalogEntry {
  /** The id `/agent <id>` takes. */
  id: string;
  /** `agents[].harness` as configured: a stable key to draw by, where `kind` is words to read. */
  harness: string;
  /** What it is, as its project names it (`Claude Code`), or the command for a custom harness. */
  kind: string;
  /** The model configured for it, when there is one — short, as the footer says it (no vendor prefix). */
  model?: string;
}

/**
 * Why a turn failed, as precisely as the runtime could tell. What `agents[].hooks.turnFailed`
 * matches `continue.on` against, so the words are the operator's vocabulary as much as ours.
 *
 * The first five are claude-agent-acp's own failure lanes (its AIR `sessionFailure` category, see
 * daemon/session-failure.ts). A refusal that names its cause is classified into the same five —
 * CodeBuddy's quota rejection is `limit` — and always fails, however much the turn had already
 * streamed, so `hooks.turnFailed.continue` can continue the ones worth continuing. An unnamed
 * refusal (a model declining) fails only when the turn showed nothing; one that explained itself
 * is a normal end. Anything else a harness reports as text alone is `other`. The rest are the
 * gateway's:
 *  - `provider` — the model provider failed in a lane the harness did not name;
 *  - `hung`     — the silence watchdog gave up on the turn (session.turnTimeoutMs of nothing);
 *  - `startup`  — the agent's child could not be started at all;
 *  - `preLaunch`— the operator's `hooks.preLaunch` command failed;
 *  - `restart`  — the gateway went down while the turn was running (found on the next start);
 *  - `other`    — anything else.
 */
export type TurnFailureReason =
  | 'service'
  | 'limit'
  | 'connection'
  | 'access'
  | 'request'
  | 'provider'
  | 'hung'
  | 'startup'
  | 'preLaunch'
  | 'restart'
  | 'other';

/**
 * How a conversation's last turn ended, for a surface that lists what is waiting on a person.
 *
 * Only the two endings that leave something for a person: a stopped turn leaves nothing (the person
 * stopped it), and a turn still running has no ending yet.
 */
export interface TurnOutcome {
  kind: 'done' | 'failed';
  /** When it ended, epoch ms. Compared against when the person last looked (`TopicFacts.seenAt`). */
  at: number;
  /**
   * One line to show beside the conversation's name: the reply's first line for `done` — replies
   * here are written conclusion-first — and what went wrong for `failed`. Absent when there is none.
   */
  line?: string;
  /**
   * Only on `failed`, and always there when a turn failed: one without it is a scheduled run's
   * (daemon/schedule-outbox.ts), which tells its own mark from an agent's by that.
   */
  reason?: TurnFailureReason;
  /**
   * Only on `done`: the model declined and its explanation is the reply. A chat shows it as any
   * other end; a sub-agent's parent is told it was refused, and that it can be handed out again.
   */
  refused?: boolean;
}

/** Tokens by what they are billed as: `input` is without the two cached kinds, `output` includes thinking. */
export interface TokenCount {
  total: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** An amount in a currency by its three-letter code. */
export interface Money {
  amount: number;
  currency: string;
}

/**
 * What one turn of an agent came to: from when it is handed something, or sets to work by itself, to
 * its end, however that came. As far as its harness says; what that left out is absent, never a zero.
 */
export interface TurnUsage {
  /** The harness's id of the conversation it was in. A cleared one is another. */
  session: string;
  /** That conversation began with this turn, so what it has cost so far is all this turn's. */
  opened?: true;
  tokens?: TokenCount;
  /** `tokens` is known not to be all of it. */
  tokensShort?: true;
  /** What the whole conversation has cost by now, not this turn alone. */
  sessionCost?: Money;
  /** Sub-agents of its own it started. */
  subagents: number;
  /** Nobody saw the end of it, the gateway went away before: when it began. */
  unseen?: number;
}

/**
 * What the gateway knows about a conversation that a platform does not: how its last turn ended, and
 * whether a turn is about to be continued automatically (`hooks.turnFailed.continue`). Pushed to a
 * platform that lists its conversations (`TopicPresence.setActivity`); whether a turn is running
 * or a question is on screen the platform already knows from typing and buttons.
 */
export interface TopicActivity {
  outcome?: TurnOutcome;
  /** An automatic continue is scheduled: which attempt, out of how many, due when (epoch ms). */
  retry?: { attempt: number; max: number; at: number };
}

/**
 * Where a conversation stands, from a person's point of view (core/topic-stage.ts). The first four
 * are the only ones a list of things to do shows; see `needsPerson`.
 */
export type TopicStage = 'answer' | 'decide' | 'failed' | 'review' | 'retrying' | 'working' | 'monitoring' | 'idle';

/**
 * One row of the settings screen the web UI draws for `/setting`.
 *
 * A chat app gets a grid of buttons and has to put the label and the value into one string, which
 * is why a model row there reads `Default model · cc · (harness default)` and loses its tail to the
 * 40-character label budget. A page has room for two lines and a whole row to tap, so the menu
 * builder splits the same data into fields instead of leaving the page to find the separator again.
 *
 * `buttonId` is what a tap posts, exactly as a button's id would be: the page never derives it.
 */
export interface SettingsScreenRow {
  /** The button id that opens this row — a setting's values, or another menu. */
  buttonId: string;
  /**
   * What the row is called. A setting's name (`Idle reclaim`); for a per-agent row the agent's id,
   * since the group heading already says which setting the rows under it are.
   */
  label: string;
  /** The agent a per-agent setting applies to (`cc`, `cbc@uniagent`); absent for global ones. */
  target?: string;
  /** What that agent is — its harness as its project names it, a custom harness's command. */
  targetKind?: string;
  /**
   * Where that agent runs, as the `/agent` menu names it (core/agent-menu.ts agentGroupOf): its
   * group, else its host, else `this machine`. Only on an `agent` row, which the page groups by it.
   */
  place?: string;
  /** The target is the agent answering the conversation this screen was opened in. */
  here?: boolean;
  /** Only on an `agent` row: it is `routing.default`, the agent a new conversation gets. */
  defaultAgent?: boolean;
  /**
   * The current value, already formatted for display. Absent on a row that opens another menu, and
   * on an `agent` row — the values there are its fields'.
   */
  value?: string;
  /** Nothing is set, and `value` says what that means (`harness default`): drawn as a placeholder. */
  unset?: boolean;
  /** Where the value comes from, when that is not simply config.yaml (`from pod.yaml`, `set here`). */
  valueNote?: string;
  /** One line on what the setting decides. Absent where the group's note says it for every row. */
  hint?: string;
  /**
   * When a change lands, where that is not "at once" and the group does not already say it
   * (`after restart`). Live settings carry none: a badge on every row would stop meaning anything.
   */
  effectLabel?: string;
  /** The whole sentence behind `effectLabel`. */
  effectDetail?: string;
  /** The section this row belongs to; consecutive rows with the same group share a heading. */
  group: string;
  /** How the value is changed from the screen. */
  control: SettingsScreenControl;
}

/**
 * How a settings row is changed, decided by the settings table (core/settings.ts settingControl)
 * rather than by the page — the page draws the kind it is given.
 *
 * - `switch`: two states. `set` is the button id that writes the OTHER one, so a tap names the
 *   value it wants rather than asking for a flip — a retried request cannot undo itself.
 * - `choice`: a short closed list, every option writable from the row itself.
 * - `list`: the row opens the setting's own value screen (`buttonId`) — a list that is long, has
 *   to be fetched, or accepts a typed value (a model).
 * - `link`: the row leads to another menu, not to a value (the scheduled tasks).
 * - `agent`: the row is one agent, and every setting it has is a `SettingsScreenField` inside it
 *   (its model and permission level today). `buttonId` is the first field's, so a tap on the row
 *   opens the same setting it always did.
 * - `fields`: a row that is not an agent and has several settings of its own, side by side: one role
 *   of an iteration, with its agent, model and effort.
 */
export type SettingsScreenControl =
  | { kind: 'switch'; on: boolean; set: string }
  | { kind: 'choice'; options: SettingsScreenOption[] }
  | { kind: 'list' }
  | { kind: 'link' }
  | { kind: 'agent'; fields: SettingsScreenField[] }
  | { kind: 'fields'; fields: SettingsScreenField[] };

/**
 * One setting of a row that has several (`SettingsScreenControl`'s `agent` and `fields`).
 *
 * The same facts a top-level row carries, without the group: the field's own label names the
 * setting, and the group's note says when a change lands. `buttonId` is the `stg:` id the setting
 * had as a row of its own — a field is where that row went, not a new control — so a tap opens
 * exactly the value screen it did before the rows were merged.
 */
export interface SettingsScreenField {
  /** What the setting is called. A new per-agent setting widens this union with its own name. */
  label: 'Model' | 'Permissions' | string;
  /** The `stg:` id of the setting's own row; a tap posts it to open that setting's values. */
  buttonId: string;
  /** The current value, already formatted for display. */
  value?: string;
  /** Nothing is set, and `value` says what that means (`harness default`): drawn as a placeholder. */
  unset?: boolean;
  /** Where the value comes from, when that is not simply config.yaml (`from pod.yaml`, `set here`). */
  valueNote?: string;
  /** When a change lands, where the group's note does not already say it. */
  effectLabel?: string;
  /** The whole sentence behind `effectLabel`. */
  effectDetail?: string;
  /** How the field is changed from the agent's row. */
  control: SettingsScreenFieldControl;
}

/**
 * How a field is changed: the subset of `SettingsScreenControl` that fits beside others. A switch or
 * a link belongs to a row of its own. `fixed`: nothing changes it here yet, only `value` is shown.
 */
export type SettingsScreenFieldControl =
  | { kind: 'choice'; options: SettingsScreenOption[] }
  | { kind: 'list' }
  | { kind: 'fixed' };

/** A section of the list: its heading, and a sentence that applies to every row in it. */
export interface SettingsScreenGroup {
  name: string;
  note?: string;
}

/** What the last action on this screen did — the ack a chat app gets above the menu, as a banner. */
export interface SettingsScreenNotice {
  tone: 'ok' | 'info' | 'error';
  /** Plain text; `code` spans in backticks and line breaks are kept. */
  text: string;
}

/** The setting a value screen is about, drawn above its values. */
export interface SettingsScreenHead {
  label: string;
  target?: string;
  targetKind?: string;
  value: string;
  unset?: boolean;
  /** What the setting decides (core/settings.ts settingDescription). */
  description: string;
  /** Why the list is not the whole answer, and what to type instead (settingTypedOnlyHint). */
  hint?: string;
  /** When a change lands, as a sentence. */
  effect: string;
  /** Where the current value comes from, as a sentence — for an agent a pod declares. */
  source?: string;
}

/**
 * A value typed rather than picked, for a setting whose list is not the whole answer (a model: a
 * harness takes names it never lists). A tap on `buttonId` carries the text as the click's `value`.
 */
export interface SettingsScreenTyped {
  buttonId: string;
  placeholder: string;
}

/** One value of an open setting, as the web UI's value list draws it. */
export interface SettingsScreenOption {
  /** The button id that writes this value. */
  buttonId: string;
  /** The value itself (`15m`, `per_thread`, a model id). */
  label: string;
  /** What the value means, when it needs a sentence. */
  detail?: string;
  /** Whether this is the value the setting holds now. */
  current: boolean;
}

/** Paging and the way back, at the foot of a value list. */
export interface SettingsScreenNav {
  /** 1-based, for display. */
  page: number;
  pageCount: number;
  prev?: string;
  next?: string;
  back?: string;
}

/**
 * The `/setting` menu as data, for a platform that draws its own screen instead of a button grid.
 *
 * Sent only to a platform declaring `capabilities.settingsScreen` (the web UI), so a chat app's
 * output is exactly what it was: the same `text` and the same `buttons`.
 */
export type SettingsScreen =
  | {
      level: 'list';
      /** Where these settings are kept and when a change lands, said once for the whole screen. */
      about?: string;
      groups: SettingsScreenGroup[];
      rows: SettingsScreenRow[];
      notice?: SettingsScreenNotice;
    }
  | {
      level: 'values';
      head?: SettingsScreenHead;
      /** The list is being fetched; it will arrive as an edit of this screen. */
      loading?: boolean;
      typed?: SettingsScreenTyped;
      options: SettingsScreenOption[];
      nav: SettingsScreenNav;
      notice?: SettingsScreenNotice;
    };

export interface WorkdirBreadcrumb {
  name: string;
  path: string;
  buttonId: string;
}

export interface WorkdirScreenEntry {
  name: string;
  path: string;
  current?: boolean;
  root?: boolean;
  pickId: string;
  enterId: string;
}

/** Structured `/cd` directory browser payload for platforms declaring `capabilities.workdirScreen`. */
export interface WorkdirScreen {
  agentId: string;
  host?: string;
  root: string;
  current: string;
  browsing: string;
  breadcrumbs: WorkdirBreadcrumb[];
  parent?: { path: string; buttonId: string };
  home?: { path: string; name: string; buttonId: string };
  refreshId?: string;
  selectCurrent: { path: string; buttonId: string; current: boolean; root: boolean };
  entries: WorkdirScreenEntry[];
  truncated: number;
  error?: string;
  /** Set when `entries` are in most-used order (`workdir.sort: frecency`) rather than by name. */
  order?: 'frecency';
}

/**
 * Structured handoff payload attached to a refused agent-switch message for platforms declaring
 * `capabilities.handoffAction`. The UI offers a one-tap action that opens a new topic bound to
 * `agentId` with an editable, unsent draft — never injecting gateway text into the new agent's prompt.
 */
export interface AgentHandoffAction {
  agentId: string;
  agentName: string;
  fromAgent: string;
  sessionId: string;
  workdir?: string;
  sameHost?: boolean;
  fromTopicId?: string;
  fromTopicTitle?: string;
}

/**
 * A scheduled task's card (core/schedule-card.ts `taskCard`) as data, for a platform declaring
 * `capabilities.scheduleCard` (the web UI), which draws it instead of showing its text. Every string
 * is already in the gateway's language; a row's `value` and `was` are the inline markdown the text
 * card prints, and `body.text` is the task's prompt or command whole.
 */
export interface ScheduleCard {
  verb: 'registered' | 'updated' | 'removed' | 'paused' | 'resumed';
  /** The header: "Scheduled task updated". */
  title: string;
  id: string;
  name: string;
  state: 'active' | 'paused' | 'expired' | 'done';
  /** The state as a word, without the glyph the text card puts before it. */
  stateLabel: string;
  /** An update's changed fields by name, in the card's order; empty when nothing changed. Absent on other verbs. */
  changes?: string[];
  rows: ScheduleCardRow[];
  body: ScheduleCardBody;
  /** The card's own words, in the same language. */
  words: { changes: string; noChanges: string; changed: string; unchanged: string; newText: string };
  footer: string;
}

export interface ScheduleCardRow {
  key: ScheduleCardRowKey;
  label: string;
  /** `—` for a setting an update took away. */
  value: string;
  /** An update only: whether this row changed. */
  changed?: boolean;
  /** A changed row: its value before (`—` for a setting the update added). */
  was?: string;
}

export type ScheduleCardRowKey =
  | 'name'
  | 'when'
  | 'runs'
  | 'keepContext'
  | 'postsTo'
  | 'iterate'
  | 'notifyChannels'
  | 'tags'
  | 'priority'
  | 'cwd'
  | 'host'
  | 'timeout'
  | 'notify'
  | 'wakePrompt';

export interface ScheduleCardBody {
  label: string;
  text: string;
  /** A command, shown monospaced; a prompt is prose. */
  code: boolean;
  /** An update only: whether the text changed. */
  changed?: boolean;
  /** A text an update changed, line by line against the old one; `skip` stands for unchanged lines left out. */
  diff?: ScheduleCardDiffLine[];
}

export interface ScheduleCardDiffLine {
  op: 'same' | 'add' | 'del' | 'skip';
  text: string;
}

/**
 * A question put to the person — an elicitation round, `fleetherd ask`, a permission request, or a
 * message an agent wants to send another topic (`relay`) — as data, sent beside its text (SendOptions.ask) on its post and on every edit after it. A
 * platform that draws it (the web UI) shows a card from it; every other platform shows the text.
 * `options[i]` is the posted button `i`; a multi-select's Done button is the one after the last.
 * Words are the page's own: the card carries facts, not sentences.
 */
export interface AskCard {
  variant: 'question' | 'permission' | 'form' | 'relay';
  /** A question's markdown, or that of the message to relay; a permission request's tool title, already kept from closing a code fence. */
  prompt: string;
  /** Where a relayed message goes, and which agent answers there; `topic` is its id where the platform that draws the card has it. */
  target?: { title: string; agent: string; topic?: string };
  /** A permission request's change (diff or command), fenced the same way. */
  detail?: string;
  /** Where this round sits in a form of several questions, 1-based. */
  step?: { n: number; of: number };
  options: AskCardOption[];
  multi: boolean;
  /** A typed reply answers it. */
  acceptsText: boolean;
  /** Minutes until a permission request nobody answered is declined, or a message nobody let through is dropped. */
  timeoutMin?: number;
  state: AskCardState;
  /** Ticked so far (an open multi-select) or chosen (answered), by option index. */
  picked?: number[];
  /** The typed reply that answered it. */
  typed?: string;
  /** Why it was called off (`cancelled`), or not sent (`failed`), as the gateway said it. */
  reason?: string;
  /** Done was tapped with nothing ticked. */
  emptyDone?: boolean;
  /**
   * A form's fields; `options` is empty then, and the message carries two buttons while it is open:
   * submit (index 0, clicked with ButtonInteraction.form) and cancel (index 1).
   */
  fields?: ElicitField[];
  /** What an answered form was sent with. */
  submitted?: FormValues;
  /** Why the last submit was not taken (the form is still open), as the gateway said it. */
  problem?: string;
}

export interface AskCardOption {
  label: string;
  description?: string;
  /** A permission request's option, or a relayed message's: whether picking it lets the call run, or the message go. */
  allows?: boolean;
  /** An allowing option that also answers the requests after this one. */
  always?: boolean;
}

/**
 * `withdrawn`: the agent that asked took it back or went away. `replaced`: a newer card of the gateway's stands for it.
 * `sent`, `failed`: what became of a relayed message the person let go; until then it is `answered`, which says no such thing.
 */
export type AskCardState = 'open' | 'answered' | 'timeout' | 'replaced' | 'withdrawn' | 'cancelled' | 'sent' | 'failed';

// ───────────────────────── Declarative plugin cards (R01) ─────────────────────────

export const PLUGIN_CARD_ICONS = [
  'bell',
  'bolt',
  'check',
  'clock',
  'done',
  'failed',
  'folder',
  'git',
  'note',
  'pause',
  'play',
  'search',
  'star',
  'tag',
] as const;

export type PluginCardIcon = (typeof PLUGIN_CARD_ICONS)[number];
export type PluginCardTone = 'neutral' | 'info' | 'warning' | 'danger' | 'success';
export type PluginCardState = 'open' | 'resolved' | 'dismissed' | 'expired' | 'unavailable';

export interface PluginCardRow {
  label: string;
  value: string;
}

/** One of the card's plugin's own views; `key` picks the tab to reuse, as in `client.openView`. */
export interface PluginCardOpenView {
  view: string;
  params?: Record<string, unknown>;
  key?: string;
}

export interface PluginCardAction {
  id: string;
  label: string;
  style?: 'primary' | 'secondary' | 'danger';
  disabled?: boolean;
  /** The page opens this view itself: no `card.action`, and the card does not wait for the person. */
  openView?: PluginCardOpenView;
}

export interface PluginCardForm {
  fields: ElicitField[];
  submitLabel?: string;
  cancelLabel?: string;
  submitted?: FormValues;
  problem?: string;
}

/**
 * A declarative card posted into a topic by a gateway plugin (`ui.cards`).
 * The web UI draws the card, buttons, and optional form from this data; other platforms show the fallback text.
 * Open persistent cards keep their live buttons across gateway restarts.
 */
export interface PluginCard {
  cardId: string;
  pluginId: string;
  pluginName?: string;
  title: string;
  subtitle?: string;
  body?: string;
  icon?: PluginCardIcon;
  tone?: PluginCardTone;
  badge?: string;
  rows?: PluginCardRow[];
  actions?: PluginCardAction[];
  form?: PluginCardForm;
  statusText?: string;
  state: PluginCardState;
  version: number;
}

/**
 * One topic in an "end this topic and everything under it" answer, from
 * `WorkbenchHost.useTopicKill` (the web UI's row menu).
 *
 * `ended` covers every StopOutcome — a turn, a background burst or an idle child — because the
 * page only needs to know whether a process was ended and the conversation kept. The other two
 * are the refusals `/kill` already has: nothing was resident, or the runtime cannot resume a
 * session, so ending it would silently start a fresh conversation.
 */
export type TopicKillOutcome = 'ended' | 'no-child' | 'unresumable';

/** What became of one topic's agent process. `topic` is the platform's own id for it. */
export interface TopicKillResult {
  topic: string;
  outcome: TopicKillOutcome;
}

// ───────────────────────── Background tasks (claude's AIR asyncTasks) ─────────────────────────

/**
 * What a harness's background task is, in the vocabulary of Orca's worker dock
 * (`agent-session-background-task-wire.ts`): a subagent, a workflow, a shell command, a monitor
 * (a watcher Claude Code runs and reads), or anything else the harness names — or `scheduled`, a
 * scheduled bash run the gateway itself is making for the conversation (daemon/schedule-service.ts).
 */
export type BackgroundTaskKind = 'agent' | 'workflow' | 'command' | 'monitor' | 'unknown' | 'scheduled';

/** Who reported a topic's background tasks: its agent's harness, or the gateway's scheduled runs. */
export type BackgroundTaskSource = 'agent' | 'schedule';

/** claude-agent-acp's own task states (`AsyncTaskState`, its acp-subagents.d.ts). */
export type BackgroundTaskState = 'running' | 'paused' | 'completed' | 'failed' | 'stopped';

/**
 * One background task as a page is shown it (core/background-tasks.ts BackgroundTaskBoard.view).
 * Never carries the task's output file: the page asks for the output by `id`, and the gateway reads
 * the path it recorded from the harness itself.
 */
export interface BackgroundTask {
  id: string;
  kind: BackgroundTaskKind;
  /** The harness's name for it (a workflow's name, else its description). */
  name: string;
  /** What it is doing, as the harness last described it; the row's label. */
  description?: string;
  state: BackgroundTaskState;
  /** Epoch ms when the gateway first heard of it. */
  startedAt: number;
  /** Epoch ms when it ended; only on a settled task. */
  endedAt?: number;
  /** Epoch ms of the last word from it (spawn, progress or state). */
  lastAt: number;
  /** How long it may run before it is cut off (a scheduled run's timeout), when there is a limit. */
  limitMs?: number;
  totalTokens?: number;
  toolUses?: number;
  lastToolName?: string;
  /** The harness's own summary, on progress or at the end. */
  summary?: string;
  /** The harness said it can stop it, and it is still running. */
  stoppable: boolean;
  /** The tool call that started it, which the page merges a subagent row with. */
  toolCallId?: string;
  /** The harness named an output file the gateway can read on request. */
  hasOutput: boolean;
  /**
   * It is work the agent is waiting on rather than something it left running (a dev server, a
   * watcher): a restart waits for it (core/background-tasks.ts holdsWork).
   */
  holds: boolean;
}

/** How one of the harness's own subagents ended, and how long that run took. */
export interface SubagentEnd {
  state: Extract<BackgroundTaskState, 'completed' | 'failed' | 'stopped'>;
  ms: number;
}

/** A conversation's background tasks: the ones still going, and the last few that ended. */
export interface BackgroundTasksView {
  tasks: BackgroundTask[];
  settled: BackgroundTask[];
}

/** The tail of a background task's output file, read on the agent's machine on request. */
export interface BackgroundTaskOutput {
  text: string;
  /** The file holds more than `text`: only its end was read. */
  truncated: boolean;
  /** The file's size in bytes, when the machine said. */
  bytes?: number;
}

/** An iteration's settings as they are typed, by option (`fleetherd iterate set`): core/iterate-typed.ts reads them. An empty text takes away what may be absent. */
export type IterateTyped = Partial<
  Record<
    | 'name' | 'main' | 'worker' | 'reviewer' | 'look' | 'look-max' | 'hours' | 'lines' | 'verify' | 'merge' | 'only'
    | 'work-rules' | 'check-rules' | 'setup' | 'checks' | 'after' | 'after-auto' | 'card-at' | 'quota-floor' | 'daily-tokens',
    string
  >
>;
