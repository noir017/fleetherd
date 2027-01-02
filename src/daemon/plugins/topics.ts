import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { secrets } from '../../config/redact.js';
import type { ConversationAddress } from '../../core/conversation.js';
import { formatLaneTitle } from '../../core/lane-title.js';
import type { Locale } from '../../core/i18n/index.js';
import { resolveLocalizedText, sameLocalizedText, type LocalizedText } from '../../core/localized-text.js';
import {
  blocksIdleReclaim,
  canPluginSchedule,
  canResetManagedSession,
  controlStatusOf,
  ignoresLateEvents,
  interceptsForPlugin,
  transitionManagedTopicControl,
  transitionPluginPauseAll,
  type ManagedTopicControlAction,
  type ManagedTopicControlActor,
  type ManagedTopicControlStatus,
} from '../../core/managed-topic-control.js';
import type { PlatformAdapter } from '../../platform/adapter.js';
import type {
  AgentPermissionRequest,
  ButtonInteraction,
  ConversationId,
  InboundMessage,
  PermissionAnswer,
  TurnUsage,
} from '../../types.js';
import { CLOSED_BEFORE_DONE, GatewayRestarting, TurnFailure, turnFailureReason } from '../agent.js';
import type { HumanPresenceSnapshot, HumanPresenceTracker } from '../human-presence.js';
import type {
  PermissionDecisionResult,
  PermissionHub,
  PendingPermissionView,
  PermissionProxyPolicy,
} from '../permission-hub.js';
import type {
  ConversationRecord,
  ConversationStore,
  ManagedTopicDefect,
  ManagedTopicRecord,
  ManagedTopicRole,
  ManagedTopicStatusRecord,
  ManagedTopicVisibility,
} from '../conversation-store.js';
import type { HistoryReadResult, HistoryTurnReply } from '../../history/store.js';
import type { TurnEnd } from '../turn-runner.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import { isSuperAgentDutyTopic } from './duty-topics.js';
import type { PluginEvent, PluginEventBus } from './events.js';
import { localizedTextSchema } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { SessionActionContext } from './session-actions.js';
import {
  buildControlCard,
  parseControlButtonId,
  PLUGIN_TOPIC_CONTROL_PREFIX,
  PluginPauseStore,
  type ControlButtonAction,
} from './topics-control.js';

export { PLUGIN_TOPIC_CONTROL_PREFIX };

export const TOPICS_MANAGE_CAPABILITY = 'topics.manage' as const;
export const TOPICS_STOP_CAPABILITY = 'topics.stop' as const;
export const TOPICS_EVENT_SOURCE = 'gateway.topics' as const;

export const TOPICS_STOP_METHODS = {
  stop: 'topics.stop',
} as const;

export const TOPICS_METHODS = {
  ensure: 'topics.ensure',
  open: 'topics.open',
  send: 'topics.send',
  get: 'topics.get',
  list: 'topics.list',
  getTurn: 'topics.turn',
  close: 'topics.close',
  setTools: 'topics.set-tools',
  control: 'topics.control',
  pauseAll: 'topics.pause-all',
  resumeAll: 'topics.resume-all',
  reset: 'topics.reset',
  setVisibility: 'topics.set-visibility',
  setStatus: 'topics.set-status',
  createOrdinary: 'topics.create-ordinary',
  readMessages: 'topics.read-messages',
  deliver: 'topics.deliver',
  presence: 'topics.presence',
  permissions: 'topics.permissions',
  permissionDecide: 'topics.permission-decide',
} as const;

export const TOPIC_EVENT_TYPES = {
  inbound: 'topic.inbound',
  opened: 'topic.opened',
  turnStarted: 'topic.turn.started',
  turnEnded: 'topic.turn.ended',
  closed: 'topic.closed',
  controlChanged: 'topic.control.changed',
  sessionReset: 'topic.session.reset',
  visibilityChanged: 'topic.visibility.changed',
  permissionWaiting: 'topic.permission.waiting',
  permissionResolved: 'topic.permission.resolved',
  humanActivity: 'human.activity',
} as const;

export const PLUGIN_TOPIC_CONFIRM_PREFIX = 'ptp:' as const;
export const DEFAULT_CONFIRM_TIMEOUT_MS = 60 * 60 * 1_000;
export const DEFAULT_HUMAN_VISIBILITY_HOLD_MS = 10 * 60 * 1_000;
const MAX_PENDING_INBOUND_PER_TOPIC = 100;
const MAX_TURNS_PER_TOPIC = 50;
const PROMPT_PREVIEW_CHARS = 400;
const PERMISSION_SUMMARY_MAX_CHARS = 120;
const DEFAULT_HISTORY_REPLY_KEEP = 4_000;
const DEFAULT_LIST_TOPICS_LIMIT = 100;
const MAX_LIST_TOPICS_LIMIT = 500;
// Keep paginated topics.list responses well under MAX_FRAME_BYTES (1 MiB) even with long titles/paths.
const LIST_TOPICS_PAGE_BUDGET_BYTES = 512 * 1024;
export const MAX_TOPIC_STATUS_TEXT_LENGTH = 160;
export const MAX_TOPIC_STATUS_TOOLTIP_LENGTH = 500;
const STATUS_TEXT_FORBIDDEN_CONTROL_RE = /[\x00-\x1f\x7f]/;
const STATUS_TOOLTIP_FORBIDDEN_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export type TopicFullReplyStatus = 'complete' | 'empty' | 'truncated' | 'unavailable';
export type TopicPermissionOutcome = 'approved' | 'denied' | 'timeout' | 'cancelled' | 'unavailable';
export type TopicPermissionScope = 'once' | 'always';

export interface TopicPermissionPending {
  readonly requestId: string;
  readonly topicId: ConversationId;
  readonly turnId?: string;
  readonly agentId: string;
  readonly summary: string;
  readonly askedAt: number;
  readonly expiresAt?: number;
  readonly ordinary?: boolean;
  readonly options?: readonly {
    readonly optionId: string;
    readonly label: string;
    readonly allows: boolean;
    readonly always: boolean;
  }[];
}

export interface TopicPermissionResolution {
  readonly requestId: string;
  readonly topicId: ConversationId;
  readonly turnId?: string;
  readonly agentId: string;
  readonly summary: string;
  readonly outcome: TopicPermissionOutcome;
  readonly scope?: TopicPermissionScope;
  readonly askedAt: number;
  readonly resolvedAt: number;
  readonly waitedMs?: number;
  readonly reason?: string;
}

const PERMISSION_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [^-]+-----[\s\S]*/gi, '[redacted]'],
  [/\b(Bearer|Basic|Token)\s+[^\s"'`]+/gi, '$1 ***'],
  [/\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|auth|credential)[A-Za-z0-9_.-]*)\s*([:=])\s*[^\s"'`,;)]+/gi, '$1$2***'],
  [/\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|xox[baprs]|AIza)[A-Za-z0-9_-]{8,}\b/g, '***'],
];

/** Redact and bound a permission request title for read-only plugin events; never carry raw detail/diffs. */
export function sanitizePermissionSummary(raw: string | undefined): string {
  let text = secrets.redact(raw ?? '');
  for (const [pattern, mask] of PERMISSION_SECRET_PATTERNS) {
    text = text.replace(pattern, mask);
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return 'tool permission request';
  if (text.length > PERMISSION_SUMMARY_MAX_CHARS) {
    return `${text.slice(0, PERMISSION_SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
  }
  return text;
}

export type PluginTurnStatus = 'running' | 'done' | 'failed' | 'stopped';
export type PluginTurnSource = 'user' | 'plugin';

export interface PluginTopicSummary {
  readonly topicId: ConversationId;
  readonly key: string;
  readonly role: ManagedTopicRole;
  readonly pluginId: string;
  readonly agentId: string;
  readonly ordinary?: boolean;
  readonly platform?: string;
  readonly channel?: string;
  readonly thread?: string;
  readonly parentTopicId?: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly changesDir?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly pinned?: boolean;
  readonly visibility: ManagedTopicVisibility;
  readonly status?: ManagedTopicStatusRecord;
  readonly busy: boolean;
  /** What will bring the agent back by itself between its turns. Absent when the gateway cannot tell. */
  readonly backgroundTasks?: number;
  /** Nobody works there: `topics.open` or `topics.ensure` under its key makes it whole, in its place. */
  readonly broken?: ManagedTopicDefect;
  readonly controlStatus: ManagedTopicControlStatus;
  readonly pausedBy?: ManagedTopicControlActor;
  readonly pausedAll: boolean;
  readonly generation: number;
  readonly createdAt: number;
  readonly tools?: readonly string[];
  readonly pendingPermission?: TopicPermissionPending;
  readonly reconnectStalls?: number;
}

export interface PendingInboundItem {
  readonly inboundId: string;
  readonly topicId: ConversationId;
  readonly text: string;
  readonly sender: string;
  readonly platform: string;
  readonly channel: string;
  readonly thread?: string;
  readonly messageId: string;
  readonly at: number;
  readonly attachments?: InboundMessage['attachments'];
  readonly linkedFiles?: InboundMessage['linkedFiles'];
  readonly linkedText?: string;
  consumed: boolean;
  dispatchedTurnId?: string;
}

export interface TopicTurnTokenCount {
  readonly total: number;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

export interface TopicTurnMoney {
  readonly amount: number;
  readonly currency: string;
}

export interface TopicTurnUsage {
  readonly tokens?: TopicTurnTokenCount;
  readonly tokensShort?: boolean;
  readonly sessionCost?: TopicTurnMoney;
  readonly subagents: number;
  readonly unseen?: number;
}

export interface PluginTurnRecord {
  readonly turnId: string;
  readonly topicId: ConversationId;
  readonly agentId: string;
  readonly source: PluginTurnSource;
  status: PluginTurnStatus;
  readonly startedAt: number;
  endedAt?: number;
  reply?: string;
  error?: string;
  failureReason?: string;
  refused?: string;
  turnSeq?: number;
  usage?: TopicTurnUsage;
  /** PluginTopicSummary.backgroundTasks as the turn ended. */
  backgroundTasks?: number;
}

export interface WorkSessionLaunchRequest {
  readonly pluginId: string;
  readonly key: string;
  readonly agentId: string;
  readonly model?: string;
  readonly effort?: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly parentTopicId?: string;
  readonly prompt?: string;
  readonly grantId?: string;
  readonly scopeId?: string;
  readonly purpose?: string;
  readonly host?: string;
  readonly tools?: readonly string[];
}

export type WorkSessionAuthorization =
  | { readonly decision: 'allow' }
  | { readonly decision: 'confirm'; readonly fallbackReason?: string }
  | { readonly decision: 'deny'; readonly reason: string };

export type WorkSessionAuthorizer = (
  request: WorkSessionLaunchRequest
) => WorkSessionAuthorization | Promise<WorkSessionAuthorization>;

export const SUPER_AGENT_PLUGIN_ID = 'super-agent';

/**
 * Unified work-session authorizer for the built-in `super-agent` plugin (Security invariant #6):
 * enabling `super-agent` grants autonomous dispatch without weakening ordinary `delegation.confirm`
 * or other plugins' scope-grant/confirmation-card requirements, and never allows `private: true` agents.
 */
export function createSuperAgentWorkSessionAuthorizer(opts: {
  readonly isPluginReady: (pluginId: string) => boolean;
  readonly isPrivateAgent?: (agentId: string) => boolean;
  readonly fallback?: WorkSessionAuthorizer;
}): WorkSessionAuthorizer {
  return (request) => {
    if (opts.isPrivateAgent?.(request.agentId)) {
      return { decision: 'deny', reason: `agent "${request.agentId}" is private` };
    }
    if (request.pluginId === SUPER_AGENT_PLUGIN_ID && opts.isPluginReady(SUPER_AGENT_PLUGIN_ID)) {
      return { decision: 'allow' };
    }
    return opts.fallback ? opts.fallback(request) : { decision: 'confirm' };
  };
}

export interface PluginTopicClock {
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
}

const DEFAULT_CLOCK: PluginTopicClock = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

export interface PluginTopicManagerDeps {
  readonly store: ConversationStore;
  readonly eventBus: PluginEventBus;
  readonly isPluginReady: (pluginId: string) => boolean;
  readonly platforms: ReadonlyMap<string, PlatformAdapter>;
  readonly isUserAllowed?: (platform: string, userId: string) => boolean;
  readonly locale?: () => Locale;
  readonly defaultPlatform?: () => { platform: string; channel: string; thread?: string } | undefined;
  readonly conversationKeyForMessage: (msg: InboundMessage) => ConversationId;
  readonly openManagedTopic: (opts: {
    platform: string;
    channel: string;
    under?: ConversationAddress;
    agentId: string;
    managed: ManagedTopicRecord;
    title?: string;
    cwd?: string;
    model?: string;
    effort?: string;
  }) => Promise<{ key: ConversationId; platform: string; address: ConversationAddress; title: string }>;
  readonly sendManagedMessage: (opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId: string;
    text: string;
    source: PluginTurnSource;
    sender: string;
    pluginId: string;
    instructions?: string;
    attachments?: InboundMessage['attachments'];
    linkedFiles?: InboundMessage['linkedFiles'];
    linkedText?: string;
    messageId?: string;
    model?: string;
    effort?: string;
    queue?: boolean;
    assertOpen?: () => void;
    goesIn?: (messageId: string) => void;
  }) => Promise<'started' | 'joined' | 'queued'>;
  /** The messages of a topic that no turn has been given yet (ConversationRegistry.awaitingMessages). */
  readonly awaitingMessages?: (key: ConversationId) => ReadonlySet<string>;
  /** Whether the agent of a topic has been given the text of the turn that runs there (ConversationRegistry.isPrompted). */
  readonly isPrompted?: (key: ConversationId) => boolean;
  /** Why a topic cannot be worked in (ConversationRegistry.managedDefect). */
  readonly defectOf?: (key: ConversationId) => ManagedTopicDefect | undefined;
  readonly mendManagedTopic?: (opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId: string;
    managed: ManagedTopicRecord;
    cwd?: string;
    model?: string;
    effort?: string;
  }) => Promise<void>;
  /** `undelivered`: a message waited there, and no turn had begun for it, so no turn's end told of it. */
  readonly closeManagedSession: (key: ConversationId) => { undelivered: boolean } | void;
  readonly stopManagedTopic?: (
    key: ConversationId,
    opts?: { stopRunning?: boolean; stopBackground?: boolean; dropAll?: boolean }
  ) => { stopped: boolean; discarded: number; backgroundStopped: boolean };
  readonly hasActiveWork?: (key: ConversationId) => boolean;
  readonly isWaitingForHuman?: (key: ConversationId) => boolean;
  readonly isTopicFailed?: (key: ConversationId) => boolean;
  readonly humanVisibilityHoldMs?: number;
  readonly replaceManagedSession?: (opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId?: string;
    cwd?: string;
    model?: string;
    effort?: string;
  }) => Promise<{ agentId: string; generation: number; sessionId?: string }>;
  readonly controlStateFile?: string;
  readonly isBusy?: (key: ConversationId) => boolean;
  readonly backgroundTasks?: (key: ConversationId) => number | undefined;
  readonly lastReplyFromHistory?: (
    key: ConversationId
  ) => { text: string; outcome?: PluginTurnStatus; turnSeq?: number; at?: number } | undefined;
  /** Read a turn's stored reply (up to 200k) from the conversation history database. */
  readonly readTurnFromHistory?: (
    key: ConversationId,
    turnSeq?: number
  ) => HistoryTurnReply | undefined;
  readonly createOrdinaryTopic?: (opts: {
    platform: string;
    channel: string;
    under?: ConversationAddress;
    agentId?: string;
    host?: string;
    cwd?: string;
    project?: string;
    title?: string;
    task?: string;
    source?: string;
    workId?: string;
    model?: string;
    effort?: string;
  }) => Promise<OrdinaryTopicCreated>;
  readonly resolveTopicTarget?: (ref: string) => ResolvedTopicTarget | undefined;
  readonly readTopicHistory?: (
    key: ConversationId,
    opts: { since?: number; limit: number }
  ) => HistoryReadResult | undefined;
  readonly deliverToTopic?: (opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    text: string;
    /** What the topic's page shows in place of `text`; the agent is given `text`. */
    display?: string;
    source: string;
    workId?: string;
  }) => Promise<'started' | 'queued'>;
  readonly setTopicHistoryTitle?: (key: ConversationId, title: string) => void;
  readonly isExternalTopic?: (platform: string, address: ConversationAddress) => boolean;
  readonly checkCrossSession?: (sourceKey: string, targetKey: string) => string | undefined;
  readonly recordCrossSession?: (sourceKey: string, targetKey: string) => void;
  readonly isPrivateAgent?: (agentId: string) => boolean;
  readonly canObserveOrdinaryTopics?: (pluginId: string) => boolean;
  readonly listOrdinaryTopics?: () => Array<{ conversationId: ConversationId; record: ConversationRecord }>;
  readonly sendUrgentPush?: (opts: {
    platform: string;
    address: ConversationAddress;
    title: string;
    body: string;
  }) => Promise<boolean>;
  readonly authorizer?: WorkSessionAuthorizer;
  readonly onGrantRevoked?: (listener: (grantId: string) => void) => () => void;
  readonly clock?: PluginTopicClock;
  readonly confirmTimeoutMs?: number;
  readonly onLog?: (message: string) => void;
  readonly validateTools?: (
    pluginId: string,
    tools: readonly string[]
  ) => { ok: true; tools: string[] } | { ok: false; error: string };
  readonly humanPresence?: HumanPresenceTracker;
  readonly permissionHub?: PermissionHub;
  readonly askedByPerson?: (key: ConversationId) => boolean;
  readonly consumeSessionCallToken?: (pluginId: string, token: string) => SessionActionContext | undefined;
  readonly consumeCardActionToken?: (
    pluginId: string,
    token: string
  ) =>
    | {
        readonly cardId: string;
        readonly cardKey?: string;
        readonly topicId: string;
        readonly actionId: string;
        readonly actor: { readonly platform: string; readonly userId: string };
        readonly clickedAt: number;
      }
    | undefined;
  readonly stopOrdinaryTopic?: (
    key: ConversationId,
    actor: string
  ) => {
    readonly stopped: boolean;
    readonly outcome: string;
    readonly calledOff: number;
    readonly transcripts: number;
    readonly subAgentsStopped: number;
    readonly sideQuestionsStopped: number;
  };
}

type ConfirmationOutcome = 'approved' | 'declined' | 'timeout' | 'withdrawn';

const CONFIRMATION_STATUS: Readonly<Record<ConfirmationOutcome, string>> = {
  approved: '✓ Started',
  declined: '✕ Cancelled',
  timeout: '⏱ Confirmation timed out',
  withdrawn: '✕ No longer needed',
};

interface PendingConfirmation {
  readonly confirmId: string;
  readonly platform: string;
  readonly pluginId: string;
  /** The session it asks about. */
  readonly key: string;
  readonly grantId?: string;
  readonly resolve: (outcome: ConfirmationOutcome) => void;
  readonly cancelTimer: () => void;
  settled: boolean;
}

const KeySchema = z.string().min(1).max(128);
const AgentIdSchema = z.string().min(1).max(128);
const OptionalShortString = z.string().min(1).max(256).optional();

const EnsureParamsSchema = z
  .object({
    key: KeySchema,
    role: z.literal('primary').optional(),
    agentId: AgentIdSchema,
    platform: OptionalShortString,
    channel: OptionalShortString,
    title: OptionalShortString,
    cwd: z.string().min(1).max(1024).optional(),
    changesDir: z.string().min(1).max(1024).optional(),
    model: OptionalShortString,
    effort: OptionalShortString,
    tools: z.array(z.string().min(1).max(64)).max(64).optional(),
    scopeId: z.string().min(1).max(128).optional(),
    pinned: z.boolean().optional(),
  })
  .strict();

const OpenParamsSchema = z
  .object({
    key: KeySchema,
    agentId: AgentIdSchema,
    parentTopicId: z.string().min(1).max(256).optional(),
    platform: OptionalShortString,
    channel: OptionalShortString,
    title: OptionalShortString,
    cwd: z.string().min(1).max(1024).optional(),
    changesDir: z.string().min(1).max(1024).optional(),
    model: OptionalShortString,
    effort: OptionalShortString,
    prompt: z.string().min(1).max(65_536).optional(),
    grantId: z.string().min(1).max(128).optional(),
    scopeId: z.string().min(1).max(128).optional(),
    purpose: z.string().min(1).max(128).optional(),
    host: z.string().min(1).max(128).optional(),
    tools: z.array(z.string().min(1).max(64)).max(64).optional(),
  })
  .strict();

const SendParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    text: z.string().min(1).max(65_536).optional(),
    instructions: z.string().min(1).max(65_536).optional(),
    inboundId: z.string().min(1).max(128).optional(),
    agentId: AgentIdSchema.optional(),
    model: OptionalShortString,
    effort: OptionalShortString,
    queue: z.boolean().optional(),
    changesDir: z.string().min(1).max(1024).optional(),
    grantId: z.string().min(1).max(128).optional(),
    scopeId: z.string().min(1).max(128).optional(),
    purpose: z.string().min(1).max(128).optional(),
  })
  .strict();

const GetParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256).optional(),
    key: KeySchema.optional(),
  })
  .strict()
  .refine((v) => v.topicId !== undefined || v.key !== undefined, {
    message: 'topicId or key is required',
  });

const ListParamsSchema = z
  .object({
    role: z.enum(['primary', 'work']).optional(),
    parentTopicId: z.string().min(1).max(256).optional(),
    includeOrdinary: z.boolean().optional(),
    limit: z.number().int().min(1).max(MAX_LIST_TOPICS_LIMIT).optional(),
    cursor: z.string().min(1).max(256).optional(),
  })
  .strict();

const GetTurnParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    turnId: z.string().min(1).max(128).optional(),
    turnSeq: z.number().int().min(1).optional(),
    includeFullReply: z.boolean().optional(),
  })
  .strict();

const CloseParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
  })
  .strict();

const SetToolsParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    tools: z.array(z.string().min(1).max(64)).max(64),
  })
  .strict();

const ControlParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    action: z.enum(['pause', 'resume', 'takeover', 'handback', 'terminate']),
    reason: OptionalShortString,
  })
  .strict();

const PauseAllParamsSchema = z
  .object({
    reason: OptionalShortString,
  })
  .strict();

const ResetParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    agentId: AgentIdSchema.optional(),
    cwd: z.string().min(1).max(1024).optional(),
    model: OptionalShortString,
    effort: OptionalShortString,
    reason: OptionalShortString,
  })
  .strict();

const ManagedTopicFinishedSchema = z
  .object({
    badge: z.string().min(1).max(32).optional(),
    title: z.string().min(1).max(200).optional(),
    finishedAt: z.number().int().nonnegative().optional(),
  })
  .strict();

const SetVisibilityParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    visibility: z.enum(['visible', 'collapsed']),
    reason: OptionalShortString,
    finished: ManagedTopicFinishedSchema.optional(),
  })
  .strict();

function hasForbiddenControlChars(value: LocalizedText, re: RegExp): boolean {
  if (typeof value === 'string') return re.test(value);
  return Object.values(value).some((v) => re.test(v));
}

function sameManagedStatus(
  a: ManagedTopicStatusRecord | undefined,
  b: ManagedTopicStatusRecord | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.tone !== b.tone || !sameLocalizedText(a.text, b.text)) return false;
  if (a.tooltip === b.tooltip) return true;
  if (!a.tooltip || !b.tooltip) return false;
  return sameLocalizedText(a.tooltip, b.tooltip);
}

const StatusTextSchema = localizedTextSchema({
  trim: true,
  min: 1,
  max: MAX_TOPIC_STATUS_TEXT_LENGTH,
}).refine((v) => !hasForbiddenControlChars(v, STATUS_TEXT_FORBIDDEN_CONTROL_RE), {
  message: 'status text must not contain control characters or newlines',
});

const StatusTooltipSchema = localizedTextSchema({
  trim: true,
  min: 1,
  max: MAX_TOPIC_STATUS_TOOLTIP_LENGTH,
}).refine((v) => !hasForbiddenControlChars(v, STATUS_TOOLTIP_FORBIDDEN_CONTROL_RE), {
  message: 'status tooltip must not contain control characters',
});

const SetStatusParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    text: StatusTextSchema.nullable().optional(),
    tooltip: StatusTooltipSchema.nullable().optional(),
    tone: z.enum(['warn']).nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if ((val.text === undefined || val.text === null) && val.tooltip !== undefined && val.tooltip !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['tooltip'],
        message: 'tooltip requires text',
      });
    }
  });

export interface OrdinaryTopicCreated {
  readonly key: ConversationId;
  readonly topicId: string;
  readonly platform: string;
  readonly address: ConversationAddress;
  readonly link: string;
  readonly agentId: string;
  readonly host?: string;
  readonly cwd: string;
  readonly title: string;
  readonly deliveryStatus?: 'started' | 'queued';
}

export interface ResolvedTopicTarget {
  readonly key: ConversationId;
  readonly topicId: string;
  readonly platform: string;
  readonly address: ConversationAddress;
  readonly link: string;
  readonly agentId: string;
  readonly host?: string;
  readonly cwd: string;
  readonly title?: string;
  readonly isPrivate: boolean;
}

export interface CreateOrdinaryTopicResult {
  readonly topicId: string;
  readonly conversationKey: ConversationId;
  readonly platform: string;
  readonly channel: string;
  readonly thread?: string;
  readonly link: string;
  readonly agentId: string;
  readonly host?: string;
  readonly cwd: string;
  readonly title: string;
  readonly deliveryStatus?: 'started' | 'queued';
  readonly deduplicated: boolean;
}

export interface TopicMessageItem {
  readonly id: number;
  readonly at: string;
  readonly role: string;
  readonly kind: string;
  readonly text: string;
  readonly turn?: number | null;
  readonly outcome?: string | null;
  readonly agent?: string;
}

export interface ReadTopicMessagesResult {
  readonly topicId: string;
  readonly conversationKey: ConversationId;
  readonly link: string;
  readonly agentId: string;
  readonly host?: string;
  readonly cwd: string;
  readonly title?: string;
  readonly busy: boolean;
  readonly backgroundTasks?: number;
  readonly waitingForHuman: boolean;
  readonly latestTurn?: {
    readonly turnSeq: number;
    readonly agent: string;
    readonly outcome?: string;
    readonly detail?: string;
    readonly endedAt?: number;
  };
  readonly messages: readonly TopicMessageItem[];
  readonly nextMessageId: number;
  readonly hasMore: boolean;
}

export interface DeliverTopicMessageResult {
  readonly topicId: string;
  readonly conversationKey: ConversationId;
  readonly status: 'started' | 'queued' | 'posted';
  readonly source: string;
  readonly workId?: string;
  readonly deduplicated: boolean;
  readonly pushStatus?: 'sent' | 'unavailable';
}

export interface StopTopicResult {
  readonly topicId: string;
  readonly conversationKey: ConversationId;
  readonly status: 'stopped' | 'idle';
  readonly stopped: boolean;
  readonly outcome: string;
  readonly actor: string;
  readonly stoppedAt: number;
  readonly subAgentsStopped?: number;
  readonly sideQuestionsStopped?: number;
}

const CreateOrdinaryParamsSchema = z
  .object({
    operationId: z.string().trim().min(1).max(128).optional(),
    agentId: z.string().trim().min(1).max(128).optional(),
    host: z.string().trim().min(1).max(128).optional(),
    cwd: z.string().trim().min(1).max(512).optional(),
    project: z.string().trim().min(1).max(256).optional(),
    platform: z.string().trim().min(1).max(128).optional(),
    channel: z.string().trim().min(1).max(256).optional(),
    under: z.string().trim().min(1).max(256).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    task: z.string().min(1).max(65_536).optional(),
    source: z.string().trim().min(1).max(128).optional(),
    workId: z.string().trim().min(1).max(128).optional(),
    model: z.string().trim().min(1).max(128).optional(),
    effort: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

const ReadMessagesParamsSchema = z
  .object({
    topicId: z.string().trim().min(1).max(256),
    sinceMessageId: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    includeTools: z.boolean().optional(),
  })
  .strict();

const DeliverParamsSchema = z
  .object({
    operationId: z.string().trim().min(1).max(128).optional(),
    topicId: z.string().trim().min(1).max(256),
    text: localizedTextSchema({ min: 1, max: 65_536 }),
    display: localizedTextSchema({ min: 1, max: 1_000 }).optional(),
    source: z.string().trim().min(1).max(128),
    sourceTopicId: z.string().trim().min(1).max(256).optional(),
    workId: z.string().trim().min(1).max(128).optional(),
    noticeOnly: z.boolean().optional(),
    urgent: z.boolean().optional(),
    notifyTitle: OptionalShortString,
  })
  .strict();

const PresenceParamsSchema = z
  .object({
    offlineThresholdMs: z.number().int().min(1).max(86_400_000).optional(),
  })
  .strict();

const PermissionsParamsSchema = z
  .object({
    topicId: z.string().trim().min(1).max(256).optional(),
  })
  .strict();

const PermissionProxyPolicySchema = z
  .object({
    enabled: z.boolean(),
    scope: z.enum(['work_sessions', 'agents', 'all_except']),
    allowedAgents: z.array(z.string().trim().min(1).max(128)).max(128).default([]),
    excludedAgents: z.array(z.string().trim().min(1).max(128)).max(128).default([]),
    offlineThresholdMs: z.number().int().min(1).max(86_400_000),
  })
  .strict();

const PermissionDecideParamsSchema = z
  .object({
    operationId: z.string().trim().min(1).max(128).optional(),
    requestId: z.string().trim().min(1).max(128),
    mode: z.enum(['duty_proxy', 'chat_user']),
    decision: z.enum(['select', 'escalate']),
    optionId: z.string().trim().min(1).max(128).optional(),
    reason: z.string().trim().min(1).max(512),
    sessionCallToken: z.string().min(16).max(128).optional(),
    callerTopicId: z.string().trim().min(1).max(256).optional(),
    expectedTopicId: z.string().trim().min(1).max(256).optional(),
    expectedAgentId: z.string().trim().min(1).max(128).optional(),
    policy: PermissionProxyPolicySchema.optional(),
  })
  .strict();

const StopTopicParamsSchema = z
  .object({
    topicId: z.string().trim().min(1).max(256),
    reason: z.string().trim().min(1).max(512).optional(),
    sessionCallToken: z.string().min(16).max(128).optional(),
    cardActionToken: z.string().min(16).max(128).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.sessionCallToken || v.cardActionToken), {
    message: 'either sessionCallToken or cardActionToken is required',
  });

const MAX_ORDINARY_OP_CACHE = 512;

function deny(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, message, data);
}

function invalidParams(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, message, data);
}

function pickGrantMeta(
  params: Pick<z.infer<typeof OpenParamsSchema>, 'grantId' | 'scopeId' | 'purpose' | 'host'>
): Partial<Pick<ManagedTopicRecord, 'grantId' | 'scopeId' | 'purpose' | 'host'>> {
  return {
    ...(params.grantId ? { grantId: params.grantId } : {}),
    ...(params.scopeId ? { scopeId: params.scopeId } : {}),
    ...(params.purpose ? { purpose: params.purpose } : {}),
    ...(params.host ? { host: params.host } : {}),
  };
}

function buildWorkManagedRecord(
  pluginId: string,
  params: z.infer<typeof OpenParamsSchema>,
  authVia: string,
  createdAt: number,
  validatedTools?: readonly string[]
): ManagedTopicRecord {
  const managedTitle =
    isSuperAgentDutyTopic(pluginId, params.key) ? params.title?.trim() || params.key : undefined;
  return {
    pluginId,
    key: params.key,
    role: 'work',
    ...(params.parentTopicId ? { parentTopicId: params.parentTopicId } : {}),
    ...(authVia === 'grant' ? pickGrantMeta(params) : {}),
    ...(params.scopeId ? { scopeId: params.scopeId } : {}),
    ...(params.purpose ? { purpose: params.purpose } : {}),
    ...(params.changesDir ? { changesDir: params.changesDir } : {}),
    ...(managedTitle ? { managedTitle } : {}),
    createdAt,
    ...(validatedTools && validatedTools.length > 0 ? { tools: validatedTools } : {}),
  };
}

function laneToAddress(lane: NonNullable<ConversationRecord['lane']>): ConversationAddress {
  return lane.thread ? { channel: lane.channel, thread: lane.thread } : { channel: lane.channel };
}

function buildWorkSessionAuthRequest(
  pluginId: string,
  params: z.infer<typeof OpenParamsSchema>
): WorkSessionLaunchRequest {
  return {
    pluginId,
    key: params.key,
    agentId: params.agentId,
    ...(params.model ? { model: params.model } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.title ? { title: params.title } : {}),
    ...(params.parentTopicId ? { parentTopicId: params.parentTopicId } : {}),
    ...(params.prompt ? { prompt: params.prompt } : {}),
    ...(params.grantId ? { grantId: params.grantId } : {}),
    ...(params.scopeId ? { scopeId: params.scopeId } : {}),
    ...(params.purpose ? { purpose: params.purpose } : {}),
    ...(params.host ? { host: params.host } : {}),
    ...(params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
  };
}

function buildOpenTopicRequest(
  target: { platform: string; channel: string; under?: ConversationAddress },
  params: z.infer<typeof OpenParamsSchema>,
  managed: ManagedTopicRecord
): Parameters<PluginTopicManagerDeps['openManagedTopic']>[0] {
  return {
    platform: target.platform,
    channel: target.channel,
    agentId: params.agentId,
    managed,
    ...(target.under ? { under: target.under } : {}),
    ...(params.title ? { title: params.title } : {}),
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
  };
}

function toPublicInbound(item: PendingInboundItem): Record<string, unknown> {
  return {
    inboundId: item.inboundId,
    topicId: item.topicId,
    text: item.text,
    sender: item.sender,
    platform: item.platform,
    channel: item.channel,
    ...(item.thread ? { thread: item.thread } : {}),
    messageId: item.messageId,
    at: item.at,
    consumed: item.consumed,
    source: 'user',
  };
}

function toPublicTurnUsage(used: TurnUsage): TopicTurnUsage {
  return {
    ...(used.tokens
      ? {
          tokens: {
            total: used.tokens.total,
            input: used.tokens.input,
            cacheRead: used.tokens.cacheRead,
            cacheWrite: used.tokens.cacheWrite,
            output: used.tokens.output,
          },
        }
      : {}),
    ...(used.tokensShort ? { tokensShort: true } : {}),
    ...(used.sessionCost
      ? {
          sessionCost: {
            amount: used.sessionCost.amount,
            currency: used.sessionCost.currency,
          },
        }
      : {}),
    subagents: used.subagents,
    ...(used.unseen !== undefined ? { unseen: used.unseen } : {}),
  };
}

function toPublicTurn(turn: PluginTurnRecord): Record<string, unknown> {
  return {
    turnId: turn.turnId,
    topicId: turn.topicId,
    agentId: turn.agentId,
    source: turn.source,
    status: turn.status,
    startedAt: turn.startedAt,
    ...(turn.endedAt !== undefined ? { endedAt: turn.endedAt } : {}),
    ...(turn.reply !== undefined ? { reply: turn.reply } : {}),
    ...(turn.error !== undefined ? { error: turn.error } : {}),
    ...(turn.failureReason !== undefined ? { failureReason: turn.failureReason } : {}),
    ...(turn.refused !== undefined ? { refused: turn.refused } : {}),
    ...(turn.turnSeq !== undefined ? { turnSeq: turn.turnSeq } : {}),
    ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
    ...(turn.backgroundTasks !== undefined ? { backgroundTasks: turn.backgroundTasks } : {}),
  };
}

function parseHistoryTurnId(turnId: string): number | undefined {
  const match = /^history-([1-9]\d*)$/.exec(turnId);
  if (!match) return undefined;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) && seq >= 1 ? seq : undefined;
}

function historyOutcomeToStatus(outcome: string | undefined): PluginTurnStatus {
  switch (outcome) {
    case 'done':
    case 'refused':
      return 'done';
    case 'stopped':
      return 'stopped';
    case 'failed':
    case 'restart':
      return 'failed';
    default:
      return 'running';
  }
}

function turnRecordFromHistory(
  topicId: ConversationId,
  record: ConversationRecord,
  row: HistoryTurnReply,
  fullReply: boolean
): PluginTurnRecord {
  const status = historyOutcomeToStatus(row.outcome);
  const reply =
    !fullReply && row.text.length > DEFAULT_HISTORY_REPLY_KEEP
      ? row.text.slice(0, DEFAULT_HISTORY_REPLY_KEEP)
      : row.text;
  return {
    turnId: `history-${row.turnSeq}`,
    topicId,
    agentId: row.agent || record.agent,
    source: 'plugin',
    status,
    startedAt: row.startedAt || record.lastAt || record.managed?.createdAt || 0,
    ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}),
    ...(status === 'done' ? { reply } : {}),
    ...(row.outcome === 'refused' && row.detail ? { refused: row.detail } : {}),
    ...((row.outcome === 'failed' || row.outcome === 'restart') && row.detail
      ? { error: row.detail }
      : {}),
    turnSeq: row.turnSeq,
  };
}

function fullReplyEnvelope(
  turn: PluginTurnRecord,
  historyRow: HistoryTurnReply | undefined
): Record<string, unknown> {
  if (!historyRow || (historyRow.text.length === 0 && historyRow.outcome === undefined)) {
    return {
      turn: toPublicTurn(turn),
      fullReplyStatus: 'unavailable' satisfies TopicFullReplyStatus,
    };
  }
  const fullReplyStatus: TopicFullReplyStatus = historyRow.truncated
    ? 'truncated'
    : historyRow.text.length > 0
      ? 'complete'
      : 'empty';
  const enriched: PluginTurnRecord = { ...turn, reply: historyRow.text };
  return {
    turn: toPublicTurn(enriched),
    fullReplyStatus,
    fullReply: historyRow.text,
  };
}

function formatConfirmCard(req: WorkSessionLaunchRequest): string {
  const lines = [
    `Plugin "${req.pluginId}" requests to start a work session:`,
    `• Agent: ${req.agentId}`,
    ...(req.model ? [`• Model: ${req.model}`] : []),
    ...(req.effort ? [`• Effort: ${req.effort}`] : []),
    ...(req.cwd ? [`• Directory: ${req.cwd}`] : []),
    ...(req.title ? [`• Title: ${req.title}`] : []),
  ];
  if (req.prompt) {
    const preview =
      req.prompt.length > PROMPT_PREVIEW_CHARS
        ? `${req.prompt.slice(0, PROMPT_PREVIEW_CHARS - 1)}…`
        : req.prompt;
    lines.push(`• Task: ${preview}`);
  }
  return lines.join('\n');
}

function optionalRecordTopicFields(
  record: ConversationRecord
): Partial<PluginTopicSummary> {
  return {
    ...(record.lane ? { platform: record.lane.platform, channel: record.lane.channel } : {}),
    ...(record.lane?.thread ? { thread: record.lane.thread } : {}),
    ...(record.title ? { title: record.title } : {}),
    ...(record.cwd ? { cwd: record.cwd } : {}),
    ...(record.model ? { model: record.model } : {}),
    ...(record.effort ? { effort: record.effort } : {}),
    ...(record.reconnectStalls && record.reconnectStalls > 0 ? { reconnectStalls: record.reconnectStalls } : {}),
  };
}

function optionalManagedTopicFields(
  managed: ManagedTopicRecord,
  pausedBy: ManagedTopicControlActor | undefined,
  pendingPermission: TopicPermissionPending | undefined
): Partial<PluginTopicSummary> {
  return {
    ...(managed.parentTopicId ? { parentTopicId: managed.parentTopicId } : {}),
    ...(managed.changesDir ? { changesDir: managed.changesDir } : {}),
    ...(managed.pinned ? { pinned: true } : {}),
    ...(managed.status ? { status: managed.status } : {}),
    ...(pausedBy ? { pausedBy } : {}),
    ...(managed.tools && managed.tools.length > 0 ? { tools: [...managed.tools] } : {}),
    ...(pendingPermission ? { pendingPermission } : {}),
  };
}

function buildPermissionResolution(input: {
  topicId: ConversationId;
  requestId: string;
  record: ConversationRecord;
  current: TopicPermissionPending | undefined;
  activeTurnId: string | undefined;
  request: AgentPermissionRequest;
  answer: PermissionAnswer;
  resolvedAt: number;
}): TopicPermissionResolution {
  const { topicId, requestId, record, current, activeTurnId, request, answer, resolvedAt } = input;
  const askedAt = current?.askedAt ?? resolvedAt;
  const turnId = current?.turnId ?? activeTurnId;
  const summary = current?.summary ?? sanitizePermissionSummary(request.title);
  const mapped = mapPermissionAnswer(request, answer);
  return {
    requestId,
    topicId,
    ...(turnId ? { turnId } : {}),
    agentId: current?.agentId ?? record.agent,
    summary,
    outcome: mapped.outcome,
    ...(mapped.scope ? { scope: mapped.scope } : {}),
    askedAt,
    resolvedAt,
    ...(mapped.waitedMs !== undefined ? { waitedMs: mapped.waitedMs } : {}),
    ...(mapped.reason ? { reason: mapped.reason } : {}),
  };
}

function optionalManagedSendFields(
  params: z.infer<typeof SendParamsSchema>,
  extra: {
    messageId?: string;
    attachments?: InboundMessage['attachments'];
    linkedFiles?: InboundMessage['linkedFiles'];
    linkedText?: string;
  }
) {
  return {
    ...(params.instructions ? { instructions: params.instructions } : {}),
    ...(extra.attachments?.length ? { attachments: extra.attachments } : {}),
    ...(extra.linkedFiles?.length ? { linkedFiles: extra.linkedFiles } : {}),
    ...(extra.linkedText !== undefined ? { linkedText: extra.linkedText } : {}),
    ...(extra.messageId ? { messageId: extra.messageId } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
    ...(params.queue ? { queue: true } : {}),
  };
}

export class PluginTopicManager {
  private readonly clock: PluginTopicClock;
  private readonly confirmTimeoutMs: number;
  private readonly humanVisibilityHoldMs: number;
  private readonly pendingInbounds = new Map<ConversationId, PendingInboundItem[]>();
  private readonly turnsByTopic = new Map<ConversationId, PluginTurnRecord[]>();
  /** The messages of records on their way into the topic, and what the others went in as. */
  private readonly sending = new Set<PluginTurnRecord>();
  private readonly messageOf = new WeakMap<PluginTurnRecord, string>();
  /** The permission a turn was asked for under; one the person allowed by itself has none. */
  private readonly grantOf = new WeakMap<PluginTurnRecord, string>();
  /** How often each topic was closed: a send that sees it change is refused, not delivered into a closed topic. */
  private readonly closings = new Map<ConversationId, number>();
  private readonly pendingPermissionByTopic = new Map<ConversationId, TopicPermissionPending>();
  private readonly controlListeners = new Set<() => void>();
  private readonly confirmations = new Map<string, PendingConfirmation>();
  private readonly unsubGrantRevoked: (() => void) | undefined;
  private readonly unsubHumanActivity: (() => void) | undefined;
  private readonly pauseStore: PluginPauseStore;
  private eventSourceRegistered = false;
  private readonly ordinaryOpCache = new Map<string, CreateOrdinaryTopicResult>();
  private readonly deliverOpCache = new Map<string, DeliverTopicMessageResult>();

  constructor(private readonly deps: PluginTopicManagerDeps) {
    this.clock = deps.clock ?? DEFAULT_CLOCK;
    this.confirmTimeoutMs = deps.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
    this.humanVisibilityHoldMs = deps.humanVisibilityHoldMs ?? DEFAULT_HUMAN_VISIBILITY_HOLD_MS;
    this.pauseStore = new PluginPauseStore(deps.controlStateFile);
    this.registerEventSource();
    for (const { conversationId, record } of deps.store.listManaged()) {
      const defect = deps.defectOf?.(conversationId);
      if (defect) console.warn(`[topics] ${conversationId}: nobody works in this topic of "${record.managed?.pluginId}" until it opens it again: ${defect}`);
    }
    this.unsubGrantRevoked = deps.onGrantRevoked?.((grantId) => {
      this.cancelPendingForGrant(grantId);
      this.callOffUnprompted(grantId);
    });
    this.unsubHumanActivity = deps.humanPresence?.onActivity((ev) => {
      this.deps.eventBus.publish({
        source: TOPICS_EVENT_SOURCE,
        object: '*',
        type: TOPIC_EVENT_TYPES.humanActivity,
        data: {
          at: ev.at,
          source: ev.source,
          ...(ev.platform !== undefined ? { platform: ev.platform } : {}),
          ordinary: true,
        },
      });
    });
  }

  private registerEventSource(): void {
    if (this.eventSourceRegistered) return;
    this.eventSourceRegistered = true;
    this.deps.eventBus.registerSource({
      name: TOPICS_EVENT_SOURCE,
      canReceive: (pluginId, event) => this.canReceiveEvent(pluginId, event),
      snapshot: (object, ctx) => this.buildSnapshot(object, ctx?.pluginId),
    });
  }

  private canReceiveEvent(pluginId: string, event: PluginEvent): boolean {
    if (event.type === TOPIC_EVENT_TYPES.humanActivity) {
      return this.canObserveOrdinary(pluginId);
    }
    const managed = this.deps.store.managedOf(event.object);
    if (managed) return managed.pluginId === pluginId;
    const data = event.data as { ordinary?: unknown } | undefined;
    if (data?.ordinary === true) {
      return this.canObserveOrdinary(pluginId);
    }
    return false;
  }

  private canObserveOrdinary(pluginId: string): boolean {
    if (this.deps.canObserveOrdinaryTopics) return this.deps.canObserveOrdinaryTopics(pluginId);
    return pluginId === 'super-agent';
  }

  private buildSnapshot(object: string, pluginId: string | undefined): Record<string, unknown> {
    if (!pluginId) deny('plugin identity is required for topic snapshot');
    if (object === '*' || object === '') {
      const topics = this.listTopics(pluginId, {});
      return { topics };
    }
    this.requireOwned(pluginId, object);
    return this.buildTopicDetail(object);
  }

  private requireOwned(
    pluginId: string,
    topicId: ConversationId
  ): { record: ConversationRecord; managed: ManagedTopicRecord } {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed || record.managed.pluginId !== pluginId) {
      deny('topic is not owned by this plugin', { reason: 'not_topic_owner' });
    }
    return { record, managed: record.managed };
  }

  private describeTopic(topicId: ConversationId, record: ConversationRecord): PluginTopicSummary {
    const managed = record.managed!;
    const controlStatus = controlStatusOf(managed.control);
    const pausedBy = controlStatus === 'paused' ? managed.control?.pausedBy : undefined;
    const pendingPermission = this.pendingPermissionByTopic.get(topicId);
    const broken = this.deps.defectOf?.(topicId);
    const backgroundTasks = this.deps.backgroundTasks?.(topicId);
    return {
      topicId,
      ...(broken ? { broken } : {}),
      key: managed.key,
      role: managed.role,
      pluginId: managed.pluginId,
      agentId: record.agent,
      ...optionalRecordTopicFields(record),
      ...optionalManagedTopicFields(managed, pausedBy, pendingPermission),
      visibility: managed.visibility ?? 'visible',
      busy: this.deps.isBusy?.(topicId) ?? this.unended(topicId).length > 0,
      ...(backgroundTasks !== undefined ? { backgroundTasks } : {}),
      controlStatus,
      pausedAll: this.pauseStore.isPaused(managed.pluginId),
      generation: record.generation ?? 0,
      createdAt: managed.createdAt,
    };
  }

  private describeOrdinaryTopic(topicId: ConversationId, record: ConversationRecord): PluginTopicSummary {
    const backgroundTasks = this.deps.backgroundTasks?.(topicId);
    return {
      topicId,
      key: topicId,
      role: 'work',
      pluginId: '',
      agentId: record.agent,
      ordinary: true,
      ...optionalRecordTopicFields(record),
      visibility: 'visible',
      busy: this.deps.isBusy?.(topicId) ?? false,
      ...(backgroundTasks !== undefined ? { backgroundTasks } : {}),
      controlStatus: 'active',
      pausedAll: false,
      generation: record.generation ?? 0,
      createdAt: 0,
    };
  }

  private buildTopicDetail(topicId: ConversationId): Record<string, unknown> {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed) deny('topic is not owned by this plugin', { reason: 'not_topic_owner' });
    const latest = this.latestTurnFor(topicId);
    const pending = (this.pendingInbounds.get(topicId) ?? [])
      .filter((item) => !item.consumed)
      .map(toPublicInbound);
    return {
      topic: this.describeTopic(topicId, record),
      ...(latest ? { latestTurn: toPublicTurn(latest) } : {}),
      pendingInbound: pending,
    };
  }

  private resolveTargetLane(opts: {
    platform?: string;
    channel?: string;
    parentRecord?: ConversationRecord;
  }): {
    platform: string;
    channel: string;
    under?: ConversationAddress;
    confirmAddress?: ConversationAddress;
  } {
    if (opts.parentRecord?.lane) {
      const parentLane = opts.parentRecord.lane;
      return {
        platform: opts.platform ?? parentLane.platform,
        channel: opts.channel ?? parentLane.channel,
        under: parentLane.thread
          ? { channel: parentLane.channel, thread: parentLane.thread }
          : { channel: parentLane.channel },
      };
    }
    if (opts.platform && opts.channel) {
      return { platform: opts.platform, channel: opts.channel };
    }
    const fallback = this.deps.defaultPlatform?.();
    if (!fallback) {
      invalidParams('platform and channel are required when no default platform is configured');
    }
    const channel = opts.channel ?? fallback.channel;
    const confirmAddress: ConversationAddress =
      !opts.channel && fallback.thread ? { channel, thread: fallback.thread } : { channel };
    return {
      platform: opts.platform ?? fallback.platform,
      channel,
      confirmAddress,
    };
  }

  async ensureTopic(
    pluginId: string,
    params: z.infer<typeof EnsureParamsSchema>
  ): Promise<Record<string, unknown>> {
    this.assertAgentNotPrivate(params.agentId);
    const validatedTools =
      params.tools !== undefined ? this.validateRequestedTools(pluginId, params.tools) : undefined;
    const existing = this.deps.store.findManaged(pluginId, params.key);
    if (existing) {
      const updated = await this.updateExistingPrimaryTopic(existing, params, validatedTools);
      if (!this.deps.defectOf?.(existing.conversationId)) return updated;
      await this.mendTopic(existing, params, this.deps.store.managedOf(existing.conversationId)!);
      return { topic: this.describeTopic(existing.conversationId, this.deps.store.recordOf(existing.conversationId)!), created: false };
    }

    return this.createPrimaryTopic(pluginId, params, validatedTools);
  }

  private buildUpdatedPrimaryManaged(
    cur: ManagedTopicRecord,
    desiredPinned: boolean | undefined,
    desiredScopeId: string | undefined,
    desiredChangesDir: string | undefined,
    desiredManagedTitle: string | undefined
  ): ManagedTopicRecord {
    const next: ManagedTopicRecord = {
      pluginId: cur.pluginId,
      key: cur.key,
      role: cur.role,
      createdAt: cur.createdAt,
      ...(cur.parentTopicId ? { parentTopicId: cur.parentTopicId } : {}),
      ...(desiredScopeId ? { scopeId: desiredScopeId } : {}),
      ...(cur.purpose ? { purpose: cur.purpose } : {}),
      ...(desiredChangesDir ? { changesDir: desiredChangesDir } : {}),
      ...(desiredManagedTitle ? { managedTitle: desiredManagedTitle } : {}),
      ...(desiredPinned ? { pinned: true } : {}),
      ...(cur.tools?.length ? { tools: cur.tools } : {}),
      ...(cur.control ? { control: cur.control } : {}),
      ...(cur.status ? { status: cur.status } : {}),
    };
    return next;
  }

  private async syncManagedPrimaryTitle(
    existing: { conversationId: ConversationId; record: ConversationRecord },
    cur: ManagedTopicRecord,
    params: z.infer<typeof EnsureParamsSchema>
  ): Promise<string | undefined> {
    const desiredTitle = desiredPrimaryManagedTitle(cur.pluginId, params.agentId, cur.key, params.title);
    if (!desiredTitle) return cur.managedTitle;
    if (!isPluginManagedPrimaryTitle(existing.record.title, cur, existing.record.agent, params.title)) {
      return cur.managedTitle;
    }
    if (existing.record.title !== desiredTitle) {
      const lane = existing.record.lane;
      const adapter = lane ? this.deps.platforms.get(lane.platform) : undefined;
      if (lane?.thread && adapter?.capabilities.renameThread && adapter.renameThread) {
        try {
          await adapter.renameThread({ channel: lane.channel, thread: lane.thread }, desiredTitle);
        } catch (err) {
          console.warn(
            `[plugin:${cur.pluginId}] failed to rename primary topic ${existing.conversationId}: ${err instanceof Error ? err.message : err}`
          );
        }
      }
      this.deps.store.setConversationTitle(existing.conversationId, params.agentId, desiredTitle, true);
      this.deps.setTopicHistoryTitle?.(existing.conversationId, desiredTitle);
    }
    return desiredTitle;
  }

  private async updateExistingPrimaryTopic(
    existing: { conversationId: ConversationId; record: ConversationRecord },
    params: z.infer<typeof EnsureParamsSchema>,
    validatedTools?: readonly string[]
  ): Promise<Record<string, unknown>> {
    const cur = existing.record.managed;
    if (cur?.role !== 'primary') {
      invalidParams(`key "${params.key}" is already bound to a work session`);
    }
    if (ignoresLateEvents(cur.control)) {
      deny('topic is terminated', { reason: 'control_blocked', controlStatus: 'terminated' });
    }
    const desiredPinned = params.pinned ?? cur.pinned;
    const desiredScopeId = params.scopeId ?? cur.scopeId;
    const desiredChangesDir = params.changesDir ?? cur.changesDir;
    const desiredManagedTitle = await this.syncManagedPrimaryTitle(existing, cur, params);
    if (
      Boolean(desiredPinned) !== Boolean(cur.pinned) ||
      desiredScopeId !== cur.scopeId ||
      desiredChangesDir !== cur.changesDir ||
      desiredManagedTitle !== cur.managedTitle
    ) {
      const nextManaged = this.buildUpdatedPrimaryManaged(
        cur,
        desiredPinned,
        desiredScopeId,
        desiredChangesDir,
        desiredManagedTitle
      );
      this.deps.store.setManaged(existing.conversationId, params.agentId, nextManaged, existing.record.lane);
      const lane = existing.record.lane;
      if (lane) {
        this.deps.platforms
          .get(lane.platform)
          ?.workbench?.refreshWorkdir({ channel: lane.channel, ...(lane.thread ? { thread: lane.thread } : {}) });
      }
    } else if (existing.record.agent !== params.agentId) {
      this.deps.store.bind(existing.conversationId, params.agentId);
    }
    if (validatedTools !== undefined) {
      this.deps.store.setManagedTools(existing.conversationId, cur.pluginId, validatedTools);
    }
    const updated = this.deps.store.recordOf(existing.conversationId) ?? existing.record;
    return { topic: this.describeTopic(existing.conversationId, updated), created: false };
  }

  private async createPrimaryTopic(
    pluginId: string,
    params: z.infer<typeof EnsureParamsSchema>,
    validatedTools?: readonly string[]
  ): Promise<Record<string, unknown>> {

    const target = this.resolveTargetLane({
      ...(params.platform ? { platform: params.platform } : {}),
      ...(params.channel ? { channel: params.channel } : {}),
    });
    const managedTitle = desiredPrimaryManagedTitle(pluginId, params.agentId, params.key, params.title);
    const managed: ManagedTopicRecord = {
      pluginId,
      key: params.key,
      role: 'primary',
      ...(params.scopeId ? { scopeId: params.scopeId } : {}),
      ...(params.changesDir ? { changesDir: params.changesDir } : {}),
      ...(managedTitle ? { managedTitle } : {}),
      ...(params.pinned ? { pinned: true } : {}),
      createdAt: this.clock.now(),
      ...(validatedTools && validatedTools.length > 0 ? { tools: validatedTools } : {}),
    };
    const opened = await this.openTopicOnRegistry({
      platform: target.platform,
      channel: target.channel,
      agentId: params.agentId,
      managed,
      ...(params.title ? { title: params.title } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
    });
    const record = this.deps.store.recordOf(opened.key)!;
    const summary = this.describeTopic(opened.key, record);
    this.publishEvent(opened.key, TOPIC_EVENT_TYPES.opened, { topic: summary });
    return { topic: summary, created: true };
  }

  async openWorkSession(
    pluginId: string,
    params: z.infer<typeof OpenParamsSchema>
  ): Promise<Record<string, unknown>> {
    const validatedTools =
      params.tools !== undefined ? this.validateRequestedTools(pluginId, params.tools) : undefined;
    const existing = this.deps.store.findManaged(pluginId, params.key);
    const broken = existing !== undefined && this.deps.defectOf?.(existing.conversationId) !== undefined;
    if (existing) {
      const found = this.existingWorkSessionResult(existing, params.key);
      if (!broken) {
        if (await this.syncExistingWorkSession(existing, pluginId, params)) {
          const updated = this.deps.store.recordOf(existing.conversationId) ?? existing.record;
          return { ...found, topic: this.describeTopic(existing.conversationId, updated) };
        }
        return found;
      }
    }
    if (this.pauseStore.isPaused(pluginId)) {
      deny('plugin automation is paused', { reason: 'control_blocked', pausedAll: true });
    }

    const parentRecord = params.parentTopicId ? this.openParent(pluginId, params.parentTopicId) : undefined;

    const target = this.resolveTargetLane({
      ...(params.platform ? { platform: params.platform } : {}),
      ...(params.channel ? { channel: params.channel } : {}),
      ...(parentRecord ? { parentRecord } : {}),
    });

    this.assertAgentNotPrivate(params.agentId);
    const authReq = buildWorkSessionAuthRequest(pluginId, params);
    const authVia = await this.authorizeWorkSession(
      authReq,
      target.platform,
      target.under ?? target.confirmAddress ?? { channel: target.channel }
    );

    const managed = buildWorkManagedRecord(pluginId, params, authVia, this.clock.now(), validatedTools);
    const opened = await this.openOrMend(existing, buildOpenTopicRequest(target, params, managed));
    // An earlier call may still be asking about it, under a permission that has since been taken back and given anew.
    this.settleConfirmations('withdrawn', (p) => p.pluginId === pluginId && p.key === params.key);
    const record = this.deps.store.recordOf(opened.key)!;
    const summary = this.describeTopic(opened.key, record);

    if (params.prompt) {
      const sent = await this.dispatchInitialPrompt(pluginId, opened.key, params.prompt, params.agentId, authVia);
      this.publishEvent(opened.key, TOPIC_EVENT_TYPES.opened, { topic: summary });
      return { topic: summary, created: true, turn: sent };
    }
    this.publishEvent(opened.key, TOPIC_EVENT_TYPES.opened, { topic: summary });
    return { topic: summary, created: true };
  }

  private openOrMend(
    broken: { conversationId: ConversationId; record: ConversationRecord } | undefined,
    request: Parameters<PluginTopicManagerDeps['openManagedTopic']>[0]
  ): Promise<{ key: ConversationId }> {
    return broken ? this.mendTopic(broken, request, request.managed) : this.openTopicOnRegistry(request);
  }

  private openParent(pluginId: string, topicId: ConversationId): ConversationRecord {
    const { record } = this.requireOwned(pluginId, topicId);
    // Single-session pause/takeover on the primary topic affects only that topic;
    // only a terminated parent (or plugin-wide pauseAll above) blocks new work sessions.
    if (ignoresLateEvents(record.managed?.control)) {
      deny('parent topic is terminated', { reason: 'control_blocked', controlStatus: 'terminated' });
    }
    return record;
  }

  /** A topic whose record is not whole becomes what is asked for now, in its place. What went on there before does not count for it. */
  private async mendTopic(
    { conversationId: key, record }: { conversationId: ConversationId; record: ConversationRecord },
    params: { agentId: string; cwd?: string; model?: string; effort?: string },
    managed: ManagedTopicRecord
  ): Promise<{ key: ConversationId }> {
    if (!record.lane || !this.deps.mendManagedTopic) invalidParams('managed topic has no persisted platform lane');
    this.turnsByTopic.delete(key);
    try {
      await this.deps.mendManagedTopic({
        key,
        platform: record.lane.platform,
        address: laneToAddress(record.lane),
        agentId: params.agentId,
        managed,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.effort ? { effort: params.effort } : {}),
      });
    } catch (err) {
      if (err instanceof GatewayRestarting) throw gatewayRestartingError(err);
      invalidParams(err instanceof Error ? err.message : String(err));
    }
    console.log(`[topics] ${key}: made whole again for "${params.agentId}"`);
    return { key };
  }

  private existingWorkSessionResult(
    existing: { conversationId: ConversationId; record: ConversationRecord },
    key: string
  ): Record<string, unknown> {
    if (existing.record.managed?.role !== 'work') {
      invalidParams(`key "${key}" is already bound to a primary topic`);
    }
    if (ignoresLateEvents(existing.record.managed.control)) {
      deny('topic is terminated', { reason: 'control_blocked', controlStatus: 'terminated' });
    }
    const latest = this.latestTurnFor(existing.conversationId);
    return {
      topic: this.describeTopic(existing.conversationId, existing.record),
      created: false,
      ...(latest ? { turn: toPublicTurn(latest) } : {}),
    };
  }

  /** Record that the operator explicitly promoted a managed topic to top-level. */
  markTopicPromoted(topicId: ConversationId): boolean {
    return this.deps.store.markManagedPromoted(topicId);
  }

  private async syncSuperAgentDutyTitle(
    existing: { conversationId: ConversationId; record: ConversationRecord },
    cur: ManagedTopicRecord,
    params: z.infer<typeof OpenParamsSchema>
  ): Promise<string | undefined> {
    if (!isSuperAgentDutyTopic(cur.pluginId, cur.key)) return cur.managedTitle;
    if (!isPluginManagedDutyTitle(existing.record.title, cur, existing.record.agent)) {
      return cur.managedTitle;
    }
    const desiredTitle = params.title?.trim() || cur.key;
    if (existing.record.title !== desiredTitle) {
      const lane = existing.record.lane;
      const adapter = lane ? this.deps.platforms.get(lane.platform) : undefined;
      if (lane?.thread && adapter?.capabilities.renameThread && adapter.renameThread) {
        try {
          await adapter.renameThread({ channel: lane.channel, thread: lane.thread }, desiredTitle);
        } catch (err) {
          console.warn(
            `[plugin:${cur.pluginId}] failed to rename duty topic ${existing.conversationId}: ${err instanceof Error ? err.message : err}`
          );
        }
      }
      this.deps.store.setConversationTitle(existing.conversationId, existing.record.agent, desiredTitle, true);
      this.deps.setTopicHistoryTitle?.(existing.conversationId, desiredTitle);
    }
    return desiredTitle;
  }

  private syncExistingWorkParent(
    existing: { conversationId: ConversationId; record: ConversationRecord },
    pluginId: string,
    cur: ManagedTopicRecord,
    desiredParentId: string | undefined
  ): string | undefined {
    if (!desiredParentId || cur.userPromoted) return cur.parentTopicId;
    if (cur.parentTopicId === desiredParentId) return cur.parentTopicId;
    const parentRecord = this.openParent(pluginId, desiredParentId);
    const lane = existing.record.lane;
    const parentLane = parentRecord.lane;
    if (lane?.thread && parentLane?.thread && lane.platform === parentLane.platform && lane.channel === parentLane.channel) {
      const adapter = this.deps.platforms.get(lane.platform);
      adapter?.topics?.reparentThread?.(
        { channel: lane.channel, thread: lane.thread },
        { channel: parentLane.channel, thread: parentLane.thread }
      );
    }
    return desiredParentId;
  }

  private async syncExistingWorkSession(
    existing: { conversationId: ConversationId; record: ConversationRecord },
    pluginId: string,
    params: z.infer<typeof OpenParamsSchema>
  ): Promise<boolean> {
    let changed = this.maybeUpdateChangesDir(existing.conversationId, pluginId, existing.record.managed, params.changesDir);
    const latest = this.deps.store.recordOf(existing.conversationId) ?? existing.record;
    const cur = latest.managed;
    if (!cur) return changed;
    const desiredManagedTitle = await this.syncSuperAgentDutyTitle({ conversationId: existing.conversationId, record: latest }, cur, params);
    const desiredParentId = this.syncExistingWorkParent({ conversationId: existing.conversationId, record: latest }, pluginId, cur, params.parentTopicId);
    if (desiredManagedTitle !== cur.managedTitle || desiredParentId !== cur.parentTopicId) {
      const nextManaged: ManagedTopicRecord = {
        ...cur,
        ...(desiredParentId ? { parentTopicId: desiredParentId } : {}),
        ...(desiredManagedTitle ? { managedTitle: desiredManagedTitle } : {}),
      };
      this.deps.store.setManaged(existing.conversationId, latest.agent, nextManaged, latest.lane);
      const lane = latest.lane;
      if (lane) {
        this.deps.platforms
          .get(lane.platform)
          ?.workbench?.refreshWorkdir({ channel: lane.channel, ...(lane.thread ? { thread: lane.thread } : {}) });
      }
      changed = true;
    }
    return changed;
  }

  private async dispatchInitialPrompt(
    pluginId: string,
    topicId: ConversationId,
    prompt: string,
    agentId: string,
    authVia: 'grant' | 'confirmed'
  ): Promise<Record<string, unknown>> {
    try {
      return await this.dispatchMessage(
        pluginId,
        topicId,
        { topicId, text: prompt, agentId },
        { alreadyAuthorized: authVia === 'confirmed' }
      );
    } catch (err) {
      this.deps.store.clear(topicId);
      this.turnsByTopic.delete(topicId);
      this.closeSession(topicId);
      throw err;
    }
  }

  private async openTopicOnRegistry(
    opts: Parameters<PluginTopicManagerDeps['openManagedTopic']>[0]
  ): Promise<{ key: ConversationId; platform: string; address: ConversationAddress; title: string }> {
    try {
      return await this.deps.openManagedTopic(opts);
    } catch (err) {
      if (err instanceof GatewayRestarting) throw gatewayRestartingError(err);
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('already owned')) deny(message, { reason: 'not_topic_owner' });
      invalidParams(message);
    }
  }

  private async authorizeWorkSession(
    req: WorkSessionLaunchRequest,
    confirmPlatform: string,
    confirmAddress: ConversationAddress
  ): Promise<'grant' | 'confirmed'> {
    const auth: WorkSessionAuthorization = this.deps.authorizer
      ? await this.deps.authorizer(req)
      : { decision: 'confirm' };
    if (auth.decision === 'allow') return 'grant';
    if (auth.decision === 'deny') {
      deny(auth.reason || 'work session launch denied', { reason: 'launch_denied' });
    }
    await this.requestHumanConfirmation(req, confirmPlatform, confirmAddress);
    return 'confirmed';
  }

  private async requestHumanConfirmation(
    req: WorkSessionLaunchRequest,
    platformId: string,
    address: ConversationAddress
  ): Promise<void> {
    const adapter = this.deps.platforms.get(platformId);
    if (!adapter?.capabilities.buttons) {
      deny('human confirmation is required but no interactive channel is available', {
        reason: 'confirmation_unavailable',
      });
    }

    const confirmId = randomUUID().slice(0, 12);
    const cardText = formatConfirmCard(req);
    const buttons = [
      { id: `${PLUGIN_TOPIC_CONFIRM_PREFIX}${confirmId}:start`, label: 'Start', style: 'primary' as const },
      { id: `${PLUGIN_TOPIC_CONFIRM_PREFIX}${confirmId}:cancel`, label: 'Cancel', style: 'danger' as const },
    ];

    // Asked again under another call: one card for one session.
    this.settleConfirmations('withdrawn', (p) => p.pluginId === req.pluginId && p.key === req.key);
    // On the books before it is posted: the permission may be taken back, or the session opened, while it goes out.
    const answered = new Promise<ConfirmationOutcome>((resolve) => {
      this.confirmations.set(confirmId, {
        confirmId,
        platform: platformId,
        pluginId: req.pluginId,
        key: req.key,
        ...(req.grantId ? { grantId: req.grantId } : {}),
        cancelTimer: this.clock.schedule(
          () => this.settleConfirmations('timeout', (p) => p.confirmId === confirmId),
          this.confirmTimeoutMs
        ),
        settled: false,
        resolve,
      });
    });

    let msgRef;
    try {
      msgRef = await adapter.sendButtons(address, cardText, buttons, undefined, { kind: 'dispatch' });
    } catch {
      this.settleConfirmations('withdrawn', (p) => p.confirmId === confirmId);
      deny('failed to post confirmation card', { reason: 'confirmation_unavailable' });
    }

    const outcome = await answered;
    if (adapter.capabilities.editButtons) {
      void adapter.editButtons(msgRef, `${cardText}\n\n${CONFIRMATION_STATUS[outcome]}`, []).catch(() => {});
    }

    if (outcome === 'declined') {
      deny('work session cancelled by user', { reason: 'confirmation_declined' });
    }
    if (outcome === 'timeout') {
      deny('work session confirmation timed out', { reason: 'confirmation_timeout' });
    }
    if (outcome === 'withdrawn') {
      deny('work session launch denied: it was opened, or asked about, again since', { reason: 'confirmation_withdrawn' });
    }
  }

  /** Handle a button click on confirmation (`ptp:`) or human control (`ptc:`) cards. */
  onButton(ev: ButtonInteraction): boolean {
    if (ev.buttonId.startsWith(PLUGIN_TOPIC_CONTROL_PREFIX)) {
      return this.handleControlButton(ev);
    }
    if (!ev.buttonId.startsWith(PLUGIN_TOPIC_CONFIRM_PREFIX)) return false;
    const rest = ev.buttonId.slice(PLUGIN_TOPIC_CONFIRM_PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) return false;
    const confirmId = rest.slice(0, sep);
    const action = rest.slice(sep + 1);
    if (action !== 'start' && action !== 'cancel') return false;

    const pending = this.confirmations.get(confirmId);
    if (!pending || pending.settled) {
      return true;
    }
    if (ev.conversation.platform !== pending.platform) return true;
    if (this.deps.isUserAllowed && !this.deps.isUserAllowed(ev.conversation.platform, ev.conversation.user)) {
      return true;
    }

    this.settleConfirmations(action === 'start' ? 'approved' : 'declined', (p) => p === pending);
    return true;
  }

  private settleConfirmations(outcome: ConfirmationOutcome, which: (pending: PendingConfirmation) => boolean): void {
    for (const [id, pending] of this.confirmations) {
      if (pending.settled || !which(pending)) continue;
      pending.settled = true;
      pending.cancelTimer();
      this.confirmations.delete(id);
      pending.resolve(outcome);
    }
  }

  async dispatchMessage(
    pluginId: string,
    topicId: ConversationId,
    params: z.infer<typeof SendParamsSchema>,
    opts?: { readonly alreadyAuthorized?: boolean }
  ): Promise<Record<string, unknown>> {
    const { record, managed } = this.requireOwned(pluginId, topicId);
    if (!record.lane) invalidParams('managed topic has no persisted platform lane');
    this.assertCanSchedule(pluginId, record.managed?.control);
    const closings = this.closings.get(topicId);
    const assertOpen = (): void => {
      if (this.closings.get(topicId) !== closings) deny('the topic was closed while this message was on its way; send it again', { reason: 'topic_closed' });
    };

    const resolved = this.resolveDispatchInput(topicId, params);
    if (resolved.deduplicated) return resolved.response;
    const { source, sender, text, messageId, inboundItem, attachments, linkedFiles, linkedText } = resolved;

    const targetAgentId = params.agentId ?? record.agent;
    this.assertAgentNotPrivate(targetAgentId);
    const broken = this.deps.defectOf?.(topicId);
    if (broken) deny(`nobody works in this topic (${broken}); open it again under its key "${managed.key}"`, { reason: 'topic_broken', broken });
    const address = laneToAddress(record.lane);
    const grantId = await this.maybeAuthorizeWorkSend(opts?.alreadyAuthorized, pluginId, record, managed, params, targetAgentId, text!, address);
    assertOpen();

    this.maybeUpdateChangesDir(topicId, pluginId, managed, params.changesDir);

    const turnId = `turn-${randomUUID().slice(0, 12)}`;
    const turnRecord: PluginTurnRecord = {
      turnId,
      topicId,
      agentId: targetAgentId,
      source,
      status: 'running',
      startedAt: this.clock.now(),
    };
    if (inboundItem) {
      inboundItem.consumed = true;
      inboundItem.dispatchedTurnId = turnId;
    }
    if (grantId) this.grantOf.set(turnRecord, grantId);
    this.recordTurn(topicId, turnRecord);
    this.sending.add(turnRecord);

    let delivery: 'started' | 'joined' | 'queued';
    try {
      delivery = await this.deps.sendManagedMessage({
        key: topicId,
        platform: record.lane.platform,
        address,
        agentId: targetAgentId,
        text,
        source,
        sender,
        pluginId,
        ...optionalManagedSendFields(params, { messageId, attachments, linkedFiles, linkedText }),
        assertOpen,
        goesIn: (id) => {
          assertOpen();
          if (id) this.messageOf.set(turnRecord, id);
          this.sending.delete(turnRecord);
        },
      });
      this.sending.delete(turnRecord);
      this.restoreVisibilityOnResume(topicId);
    } catch (err) {
      this.sending.delete(turnRecord);
      if (inboundItem) {
        inboundItem.consumed = false;
        inboundItem.dispatchedTurnId = undefined;
      }
      if (err instanceof GatewayRestarting) {
        this.unrecordTurn(topicId, turnRecord);
        throw gatewayRestartingError(err);
      }
      turnRecord.status = 'failed';
      turnRecord.error = err instanceof Error ? err.message : String(err);
      turnRecord.endedAt = this.clock.now();
      if (err instanceof PluginRpcError) throw err;
      invalidParams(turnRecord.error);
    }

    return {
      topicId,
      turnId,
      status: delivery,
      source,
      agentId: targetAgentId,
      deduplicated: false,
    };
  }

  private maybeUpdateChangesDir(
    topicId: ConversationId,
    pluginId: string,
    managed: ManagedTopicRecord | undefined,
    changesDir: string | undefined
  ): boolean {
    if (changesDir === undefined || managed?.changesDir === changesDir) return false;
    return this.deps.store.setManagedChangesDir(topicId, pluginId, changesDir);
  }

  private restoreVisibilityOnResume(topicId: string): void {
    const latestManaged = this.deps.store.managedOf(topicId);
    if (latestManaged?.role !== 'work') return;
    if (latestManaged.visibility !== 'collapsed' && !latestManaged.finished) return;
    this.deps.store.setManagedVisibility(topicId, 'visible');
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.visibilityChanged, {
      topicId,
      visibility: 'visible',
      actor: 'plugin',
      reason: 'work_resumed',
      at: this.clock.now(),
    });
    this.notifyControlListeners();
  }

  private assertCanSchedule(
    pluginId: string,
    control: ManagedTopicRecord['control']
  ): void {
    const gate = canPluginSchedule(control, this.pauseStore.get(pluginId));
    if (!gate.allowed) {
      deny(gate.reason, {
        reason: 'control_blocked',
        controlStatus: controlStatusOf(control),
        pausedAll: this.pauseStore.isPaused(pluginId),
      });
    }
  }

  private assertAgentNotPrivate(agentId: string): void {
    if (this.deps.isPrivateAgent?.(agentId)) {
      deny(`agent "${agentId}" is private`, { reason: 'private_agent' });
    }
  }

  private resolveDispatchInput(
    topicId: ConversationId,
    params: z.infer<typeof SendParamsSchema>
  ):
    | { deduplicated: true; response: Record<string, unknown> }
    | {
        deduplicated: false;
        source: PluginTurnSource;
        sender: string;
        text: string;
        messageId?: string;
        inboundItem?: PendingInboundItem;
        attachments?: InboundMessage['attachments'];
        linkedFiles?: InboundMessage['linkedFiles'];
        linkedText?: string;
      } {
    if (params.inboundId !== undefined) {
      const inboundItem = (this.pendingInbounds.get(topicId) ?? []).find(
        (item) => item.inboundId === params.inboundId
      );
      if (!inboundItem) invalidParams(`unknown inboundId "${params.inboundId}" for topic`);
      if (inboundItem.consumed) {
        return {
          deduplicated: true,
          response: {
            topicId,
            turnId: inboundItem.dispatchedTurnId ?? '',
            status: 'deduplicated',
            deduplicated: true,
          },
        };
      }
      return {
        deduplicated: false,
        source: 'user',
        sender: inboundItem.sender,
        text: inboundItem.text,
        messageId: inboundItem.messageId,
        inboundItem,
        ...(inboundItem.attachments?.length ? { attachments: inboundItem.attachments } : {}),
        ...(inboundItem.linkedFiles?.length ? { linkedFiles: inboundItem.linkedFiles } : {}),
        ...(inboundItem.linkedText !== undefined ? { linkedText: inboundItem.linkedText } : {}),
      };
    }
    if (!params.text) invalidParams('text is required when inboundId is not provided');
    return { deduplicated: false, source: 'plugin', sender: 'delegated', text: params.text };
  }

  getTopic(pluginId: string, params: z.infer<typeof GetParamsSchema>): Record<string, unknown> {
    if (params.topicId) {
      this.requireOwned(pluginId, params.topicId);
      return this.buildTopicDetail(params.topicId);
    }
    const found = this.deps.store.findManaged(pluginId, params.key!);
    if (!found) {
      deny('topic is not owned by this plugin', { reason: 'not_topic_owner' });
    }
    return this.buildTopicDetail(found.conversationId);
  }

  listTopics(pluginId: string, params: z.infer<typeof ListParamsSchema>): PluginTopicSummary[] {
    const managed = this.deps.store
      .listManaged(pluginId)
      .filter(({ record }) => {
        if (params.role && record.managed?.role !== params.role) return false;
        if (params.parentTopicId && record.managed?.parentTopicId !== params.parentTopicId) return false;
        return true;
      })
      .map(({ conversationId, record }) => this.describeTopic(conversationId, record));
    if (params.includeOrdinary !== true || !this.canObserveOrdinary(pluginId)) {
      return managed;
    }
    const ordinarySource = this.deps.listOrdinaryTopics
      ? this.deps.listOrdinaryTopics()
      : this.deps.store.listOrdinary();
    const ordinary = ordinarySource
      .filter(({ record }) => !record.managed && !this.deps.isPrivateAgent?.(record.agent))
      .map(({ conversationId, record }) => this.describeOrdinaryTopic(conversationId, record));
    return [...managed, ...ordinary];
  }

  listTopicsPage(
    pluginId: string,
    params: z.infer<typeof ListParamsSchema>
  ): { topics: PluginTopicSummary[]; nextCursor?: string } {
    const all = this.listTopics(pluginId, params);
    if (params.limit === undefined && params.cursor === undefined) {
      return { topics: all };
    }
    const sorted = [...all].sort((a, b) => (a.topicId < b.topicId ? -1 : a.topicId > b.topicId ? 1 : 0));
    const startIdx =
      params.cursor !== undefined
        ? sorted.findIndex((t) => t.topicId > params.cursor!)
        : 0;
    if (startIdx === -1) {
      return { topics: [] };
    }
    const limit = params.limit ?? DEFAULT_LIST_TOPICS_LIMIT;
    const page: PluginTopicSummary[] = [];
    let approxBytes = 64;
    let idx = startIdx;
    while (idx < sorted.length && page.length < limit) {
      const item = sorted[idx]!;
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
      if (page.length > 0 && approxBytes + itemBytes > LIST_TOPICS_PAGE_BUDGET_BYTES) {
        break;
      }
      page.push(item);
      approxBytes += itemBytes;
      idx += 1;
    }
    const hasMore = idx < sorted.length;
    return hasMore && page.length > 0
      ? { topics: page, nextCursor: page[page.length - 1]!.topicId }
      : { topics: page };
  }

  getTurn(pluginId: string, params: z.infer<typeof GetTurnParamsSchema>): Record<string, unknown> {
    const { record } = this.requireOwned(pluginId, params.topicId);
    const full = params.includeFullReply === true;
    const resolved = this.resolveTurn(params.topicId, record, params.turnId, params.turnSeq, full);
    if (!resolved) {
      if (full) return { fullReplyStatus: 'unavailable' satisfies TopicFullReplyStatus };
      if (params.turnId !== undefined) invalidParams(`turn "${params.turnId}" not found for topic`);
      if (params.turnSeq !== undefined) invalidParams(`turn seq ${params.turnSeq} not found for topic`);
      return {};
    }
    return full ? fullReplyEnvelope(resolved.turn, resolved.history) : { turn: toPublicTurn(resolved.turn) };
  }

  private resolveTurn(
    topicId: ConversationId,
    record: ConversationRecord,
    turnId: string | undefined,
    turnSeq: number | undefined,
    full: boolean
  ): { turn: PluginTurnRecord; history?: HistoryTurnReply } | undefined {
    const historySeq = turnId !== undefined ? parseHistoryTurnId(turnId) : undefined;
    if (historySeq !== undefined && turnSeq !== undefined && historySeq !== turnSeq) return undefined;
    const list = this.turnsByTopic.get(topicId) ?? [];
    if (turnId !== undefined) return this.resolveTurnById(topicId, record, list, turnId, turnSeq, historySeq, full);
    if (turnSeq !== undefined) return this.resolveTurnBySeq(topicId, record, list, turnSeq, full);
    return this.resolveLatestTurn(topicId, record, list, full);
  }

  private resolveTurnById(
    topicId: ConversationId,
    record: ConversationRecord,
    list: readonly PluginTurnRecord[],
    turnId: string,
    turnSeq: number | undefined,
    historySeq: number | undefined,
    full: boolean
  ): { turn: PluginTurnRecord; history?: HistoryTurnReply } | undefined {
    const match = list.find((t) => t.turnId === turnId);
    if (match) {
      if (turnSeq !== undefined && match.turnSeq !== undefined && match.turnSeq !== turnSeq) return undefined;
      const seq = match.turnSeq ?? turnSeq;
      const history = full && seq !== undefined ? this.deps.readTurnFromHistory?.(topicId, seq) : undefined;
      return { turn: match, history };
    }
    const requestedSeq = turnSeq ?? historySeq;
    if (requestedSeq === undefined) return undefined;
    return this.resolveTurnBySeq(topicId, record, list, requestedSeq, full);
  }

  private resolveLatestTurn(
    topicId: ConversationId,
    record: ConversationRecord,
    list: readonly PluginTurnRecord[],
    full: boolean
  ): { turn: PluginTurnRecord; history?: HistoryTurnReply } | undefined {
    if (list.length > 0) {
      const latest = list[list.length - 1]!;
      const history =
        full && latest.turnSeq !== undefined
          ? this.deps.readTurnFromHistory?.(topicId, latest.turnSeq)
          : undefined;
      return { turn: latest, history };
    }
    const fromHistory = this.deps.readTurnFromHistory?.(topicId);
    if (fromHistory) return { turn: turnRecordFromHistory(topicId, record, fromHistory, full), history: fromHistory };
    const legacy = this.latestFromLegacyHistory(topicId, record);
    return legacy ? { turn: legacy } : undefined;
  }

  private resolveTurnBySeq(
    topicId: ConversationId,
    record: ConversationRecord,
    list: readonly PluginTurnRecord[],
    turnSeq: number,
    full: boolean
  ): { turn: PluginTurnRecord; history?: HistoryTurnReply } | undefined {
    const match = list.find((t) => t.turnSeq === turnSeq);
    if (match) {
      const history = full ? this.deps.readTurnFromHistory?.(topicId, turnSeq) : undefined;
      return { turn: match, history };
    }
    const fromHistory = this.deps.readTurnFromHistory?.(topicId, turnSeq);
    if (!fromHistory) return undefined;
    return { turn: turnRecordFromHistory(topicId, record, fromHistory, full), history: fromHistory };
  }

  closeTopic(pluginId: string, topicId: ConversationId): Record<string, unknown> {
    const { managed } = this.requireOwned(pluginId, topicId);
    if (controlStatusOf(managed.control) === 'taken_over') {
      deny('topic is taken over by a human', {
        reason: 'control_blocked',
        controlStatus: 'taken_over',
      });
    }
    this.deps.store.setManagedTools(topicId, pluginId, []);
    this.endSession(topicId);
    return { topicId, closed: true };
  }

  private endSession(topicId: ConversationId): void {
    if (this.closeSession(topicId) && this.begun(topicId).length > 0) {
      this.onTurnEnded(topicId, { kind: 'failed', error: new TurnFailure(CLOSED_BEFORE_DONE, 'other') });
    }
    this.pendingPermissionByTopic.delete(topicId);
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.closed, { topicId });
  }

  /**
   * A permission was taken back while an agent that was given work under it is still starting up: it is not given it any
   * more. The plugin hears what it hears of a topic that was closed, and asks again. An agent that has its text goes on.
   */
  private callOffUnprompted(grantId: string): void {
    for (const topicId of [...this.turnsByTopic.keys()]) {
      if (!this.unended(topicId).some((t) => this.grantOf.get(t) === grantId) || this.deps.isPrompted?.(topicId)) continue;
      console.log(`[topics] ${topicId}: its permission was taken back before the agent had its message; it does not get it`);
      this.endSession(topicId);
    }
  }

  /** True when a message was waiting there for a turn, and its sender has yet to be told that there will be none. */
  private closeSession(topicId: ConversationId): boolean {
    this.closings.set(topicId, (this.closings.get(topicId) ?? 0) + 1);
    return this.deps.closeManagedSession(topicId)?.undelivered === true;
  }

  setTopicTools(
    pluginId: string,
    params: z.infer<typeof SetToolsParamsSchema>
  ): Record<string, unknown> {
    this.requireOwned(pluginId, params.topicId);
    const tools = this.validateRequestedTools(pluginId, params.tools);
    this.deps.store.setManagedTools(params.topicId, pluginId, tools);
    return { topicId: params.topicId, tools };
  }

  /** Plugin RPC: hide/collapse or show an owned work-session topic in the sidebar. */
  setTopicVisibility(
    pluginId: string,
    params: z.infer<typeof SetVisibilityParamsSchema>
  ): Record<string, unknown> {
    const { managed } = this.requireOwned(pluginId, params.topicId);
    const prev: ManagedTopicVisibility = managed.visibility ?? 'visible';
    if (params.visibility === 'collapsed') {
      this.assertCanCollapseTopic(params.topicId, managed);
    }
    const nextFinished =
      params.visibility === 'collapsed' && params.finished && Object.keys(params.finished).length > 0
        ? params.finished
        : undefined;
    const finishedChanged =
      params.visibility === 'visible'
        ? managed.finished !== undefined
        : nextFinished !== undefined &&
          (managed.finished?.badge !== nextFinished.badge ||
            managed.finished?.title !== nextFinished.title ||
            managed.finished?.finishedAt !== nextFinished.finishedAt);
    const changed = prev !== params.visibility || finishedChanged;
    if (changed) {
      this.deps.store.setManagedVisibility(params.topicId, params.visibility, undefined, nextFinished);
      const now = this.clock.now();
      this.publishEvent(params.topicId, TOPIC_EVENT_TYPES.visibilityChanged, {
        topicId: params.topicId,
        visibility: params.visibility,
        actor: 'plugin',
        ...(params.reason ? { reason: params.reason } : {}),
        at: now,
      });
      this.notifyControlListeners();
    }
    return {
      topicId: params.topicId,
      visibility: params.visibility,
      changed,
    };
  }

  /** Plugin RPC: set or clear a short plain-text sidebar status and optional hover tooltip on an owned topic. */
  setTopicStatus(
    pluginId: string,
    params: z.infer<typeof SetStatusParamsSchema>
  ): Record<string, unknown> {
    const { managed } = this.requireOwned(pluginId, params.topicId);
    const next: ManagedTopicStatusRecord | undefined =
      params.text === undefined || params.text === null
        ? undefined
        : {
            text: params.text,
            ...(params.tooltip ? { tooltip: params.tooltip } : {}),
            ...(params.tone ? { tone: params.tone } : {}),
          };
    const changed = !sameManagedStatus(managed.status, next);
    if (changed) {
      this.deps.store.setManagedStatus(params.topicId, next);
      this.notifyControlListeners();
    }
    return {
      topicId: params.topicId,
      ...(next ? { status: next } : {}),
      changed,
    };
  }

  /** Human entry: reveal a managed work session and protect it from immediate re-collapse. */
  humanRevealTopic(
    topicId: ConversationId,
    reason: 'human_message' | 'human_opened'
  ): { visibility: ManagedTopicVisibility; changed: boolean } {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed || record.managed.role !== 'work') {
      return { visibility: record?.managed?.visibility ?? 'visible', changed: false };
    }
    const prev: ManagedTopicVisibility = record.managed.visibility ?? 'visible';
    const now = this.clock.now();
    this.deps.store.setManagedVisibility(topicId, 'visible', now);
    const changed = prev !== 'visible';
    if (changed) {
      this.publishEvent(topicId, TOPIC_EVENT_TYPES.visibilityChanged, {
        topicId,
        visibility: 'visible',
        actor: 'human',
        reason,
        at: now,
      });
      this.notifyControlListeners();
    }
    return { visibility: 'visible', changed };
  }

  private assertCanCollapseTopic(topicId: ConversationId, managed: ManagedTopicRecord): void {
    if (managed.role !== 'work') {
      deny('primary topics cannot be collapsed', { reason: 'primary_topic' });
    }
    const controlStatus = controlStatusOf(managed.control);
    if (controlStatus === 'taken_over') {
      deny('topic is taken over by a human', { reason: 'control_blocked', controlStatus });
    }
    if (controlStatus === 'paused') {
      deny('topic is paused and waiting for a human', { reason: 'waiting_human', controlStatus });
    }
    if (this.deps.hasActiveWork?.(topicId) || this.deps.isBusy?.(topicId) || this.unended(topicId).length > 0) {
      deny('topic has active work and cannot be collapsed', { reason: 'topic_running' });
    }
    if (this.pendingPermissionByTopic.has(topicId) || this.deps.isWaitingForHuman?.(topicId)) {
      deny('topic is waiting for human input and cannot be collapsed', { reason: 'waiting_human' });
    }
    const latest = this.latestTurnFor(topicId);
    if (latest?.status === 'failed' || this.deps.isTopicFailed?.(topicId)) {
      deny('topic ended with an error and cannot be collapsed', { reason: 'topic_failed' });
    }
    this.assertHumanVisibilityHold(managed);
  }

  private assertHumanVisibilityHold(managed: ManagedTopicRecord): void {
    if (managed.humanRevealedAt !== undefined && this.humanVisibilityHoldMs > 0) {
      const elapsed = this.clock.now() - managed.humanRevealedAt;
      if (elapsed >= 0 && elapsed < this.humanVisibilityHoldMs) {
        deny('topic was recently opened or messaged by a human', {
          reason: 'human_active',
          retryAfterMs: this.humanVisibilityHoldMs - elapsed,
        });
      }
    }
  }

  private notifyControlListeners(): void {
    for (const listener of this.controlListeners) listener();
  }

  private validateRequestedTools(pluginId: string, tools: readonly string[]): string[] {
    if (this.deps.validateTools) {
      const checked = this.deps.validateTools(pluginId, tools);
      if (!checked.ok) invalidParams(checked.error);
      return checked.tools;
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of tools) {
      const name = raw.trim();
      if (!name) invalidParams('tool name must not be empty');
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
    return out;
  }

  /** Plugin RPC: apply `pause`, `resume`, or `terminate` to an owned topic (B17/B18). */
  controlTopic(
    pluginId: string,
    params: z.infer<typeof ControlParamsSchema>
  ): Record<string, unknown> {
    this.requireOwned(pluginId, params.topicId);
    return this.applyTopicControl(params.topicId, params.action, 'plugin', params.reason);
  }

  subscribeControlChange(listener: () => void): () => void {
    this.controlListeners.add(listener);
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  isPluginPausedAll(pluginId: string): boolean {
    return this.pauseStore.isPaused(pluginId);
  }

  isOwnedBy(pluginId: string, topicId: ConversationId): boolean {
    return this.deps.store.recordOf(topicId)?.managed?.pluginId === pluginId;
  }

  /** Human control entry: works even when the owning plugin is offline (B17/B18). */
  humanControlTopic(
    topicId: ConversationId,
    action: ManagedTopicControlAction,
    reason?: string
  ): Record<string, unknown> {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed) {
      invalidParams('topic is not a managed topic');
    }
    return this.applyTopicControl(topicId, action, 'human', reason);
  }

  private applyTopicControl(
    topicId: ConversationId,
    action: ManagedTopicControlAction,
    actor: ManagedTopicControlActor,
    reason?: string
  ): Record<string, unknown> {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed) invalidParams('topic is not a managed topic');
    const next = transitionManagedTopicControl(
      record.managed.control,
      action,
      actor,
      this.clock.now(),
      reason
    );
    if (!next.ok) {
      if (next.code === 'FORBIDDEN' || next.code === 'TERMINATED') {
        deny(next.message, { reason: next.code.toLowerCase(), controlStatus: controlStatusOf(record.managed.control) });
      }
      invalidParams(next.message, { reason: next.code.toLowerCase(), controlStatus: controlStatusOf(record.managed.control) });
    }

    if (next.changed) {
      this.deps.store.setManagedControl(topicId, next.state);
    }

    const stopInfo = this.stopForTopicControl(topicId, action);
    const updated = this.deps.store.recordOf(topicId) ?? record;
    const summary = this.describeTopic(topicId, updated);
    if (next.changed) {
      this.publishEvent(topicId, TOPIC_EVENT_TYPES.controlChanged, {
        topicId,
        action,
        actor,
        controlStatus: summary.controlStatus,
        ...(summary.pausedBy ? { pausedBy: summary.pausedBy } : {}),
        pausedAll: summary.pausedAll,
        ...(reason ? { reason } : {}),
      });
      for (const listener of this.controlListeners) listener();
    }
    this.settleDropped(topicId);
    return {
      topic: summary,
      changed: next.changed,
      stopped: stopInfo.stopped,
      discarded: stopInfo.discarded,
      backgroundStopped: stopInfo.backgroundStopped,
    };
  }

  private stopForTopicControl(
    topicId: ConversationId,
    action: ManagedTopicControlAction
  ): { stopped: boolean; discarded: number; backgroundStopped: boolean } {
    const empty = { stopped: false, discarded: 0, backgroundStopped: false };
    if (action === 'pause' || action === 'takeover') {
      this.pendingInbounds.delete(topicId);
      return this.deps.stopManagedTopic?.(topicId, { stopRunning: true, stopBackground: true }) ?? empty;
    }
    if (action === 'terminate') {
      this.pendingInbounds.delete(topicId);
      // Nothing is told of a topic that is over; its records say so all the same.
      for (const turn of this.unended(topicId)) this.settle(turn, { kind: 'stopped' });
      const info =
        this.deps.stopManagedTopic?.(topicId, { stopRunning: true, stopBackground: true, dropAll: true }) ?? empty;
      this.closeSession(topicId);
      return info;
    }
    return empty;
  }

  /** Plugin RPC: pause all automated execution for this plugin (B18). */
  pauseAll(pluginId: string, params: z.infer<typeof PauseAllParamsSchema>): Record<string, unknown> {
    return this.applyPauseAll(pluginId, 'pause', 'plugin', params.reason);
  }

  /** Plugin RPC: resume plugin-wide pause (cannot override human pause-all; preserves per-topic states). */
  resumeAll(pluginId: string, params: z.infer<typeof PauseAllParamsSchema>): Record<string, unknown> {
    return this.applyPauseAll(pluginId, 'resume', 'plugin', params.reason);
  }

  /** Human control entry: pause all automated work for a plugin (works offline). */
  humanPauseAll(pluginId: string, reason?: string): Record<string, unknown> {
    return this.applyPauseAll(pluginId, 'pause', 'human', reason);
  }

  /** Human control entry: resume plugin-wide pause while preserving per-topic paused/taken_over/terminated states. */
  humanResumeAll(pluginId: string, reason?: string): Record<string, unknown> {
    return this.applyPauseAll(pluginId, 'resume', 'human', reason);
  }

  private applyPauseAll(
    pluginId: string,
    action: 'pause' | 'resume',
    actor: ManagedTopicControlActor,
    reason?: string
  ): Record<string, unknown> {
    const current = this.pauseStore.get(pluginId);
    const next = transitionPluginPauseAll(current, action, actor, this.clock.now(), reason);
    if (!next.ok) {
      deny(next.message, { reason: next.code.toLowerCase(), pausedAll: current?.paused === true });
    }
    if (next.changed) {
      this.pauseStore.set(pluginId, next.state);
    }

    const owned = this.deps.store.listManaged(pluginId);
    const counts =
      action === 'pause'
        ? this.stopOwnedTopicsForPauseAll(owned)
        : { stoppedTopics: 0, discardedQueued: 0, backgroundStopped: 0 };
    if (next.changed) {
      this.publishPauseAllChanged(owned, action, actor, next.state.paused, reason);
      for (const listener of this.controlListeners) listener();
    }
    if (action === 'pause') for (const { conversationId } of owned) this.settleDropped(conversationId);

    return {
      pluginId,
      pausedAll: next.state.paused,
      ...(next.state.pausedBy ? { pausedBy: next.state.pausedBy } : {}),
      changed: next.changed,
      affectedTopics: owned.length,
      ...counts,
    };
  }

  private stopOwnedTopicsForPauseAll(
    owned: Array<{ conversationId: string; record: ConversationRecord }>
  ): { stoppedTopics: number; discardedQueued: number; backgroundStopped: number } {
    let stoppedTopics = 0;
    let discardedQueued = 0;
    let backgroundStopped = 0;
    for (const { conversationId, record } of owned) {
      const status = controlStatusOf(record.managed?.control);
      if (status === 'terminated') continue;
      this.pendingInbounds.delete(conversationId);
      // Never interrupt a human's active takeover turn; only purge stray automated backlog there.
      const stopHumanSurface = status !== 'taken_over';
      const info = this.deps.stopManagedTopic?.(conversationId, {
        stopRunning: stopHumanSurface,
        stopBackground: stopHumanSurface,
      });
      if (info?.stopped) stoppedTopics++;
      if (info?.discarded) discardedQueued += info.discarded;
      if (info?.backgroundStopped) backgroundStopped++;
    }
    return { stoppedTopics, discardedQueued, backgroundStopped };
  }

  private publishPauseAllChanged(
    owned: Array<{ conversationId: string; record: ConversationRecord }>,
    action: 'pause' | 'resume',
    actor: ManagedTopicControlActor,
    pausedAll: boolean,
    reason?: string
  ): void {
    for (const { conversationId, record } of owned) {
      if (ignoresLateEvents(record.managed?.control)) continue;
      this.publishEvent(conversationId, TOPIC_EVENT_TYPES.controlChanged, {
        topicId: conversationId,
        action: action === 'pause' ? 'pause-all' : 'resume-all',
        actor,
        controlStatus: controlStatusOf(record.managed?.control),
        pausedAll,
        ...(reason ? { reason } : {}),
      });
    }
  }

  /** Plugin RPC: turn-boundary underlying session replacement keeping topic identity & history (B28). */
  async resetTopic(
    pluginId: string,
    params: z.infer<typeof ResetParamsSchema>
  ): Promise<Record<string, unknown>> {
    const { record, address, replace } = this.prepareResetTopic(pluginId, params.topicId);
    if (params.agentId) this.assertAgentNotPrivate(params.agentId);

    let replaced: { agentId: string; generation: number; sessionId?: string };
    try {
      replaced = await replace({
        key: params.topicId,
        platform: record.lane!.platform,
        address,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.effort ? { effort: params.effort } : {}),
      });
    } catch (err) {
      if (err instanceof PluginRpcError) throw err;
      if (err instanceof GatewayRestarting) throw gatewayRestartingError(err);
      const message = err instanceof Error ? err.message : String(err);
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, message, {
        reason: 'session_reset_failed',
      });
    }

    const updated = this.deps.store.recordOf(params.topicId) ?? record;
    const summary = this.describeTopic(params.topicId, updated);
    this.publishEvent(params.topicId, TOPIC_EVENT_TYPES.sessionReset, {
      topicId: params.topicId,
      agentId: replaced.agentId,
      generation: replaced.generation,
      ...(replaced.sessionId ? { sessionId: replaced.sessionId } : {}),
      ...(params.reason ? { reason: params.reason } : {}),
    });
    return {
      topic: summary,
      generation: replaced.generation,
      ...(replaced.sessionId ? { sessionId: replaced.sessionId } : {}),
    };
  }

  private prepareResetTopic(pluginId: string, topicId: ConversationId): {
    record: ConversationRecord;
    address: ConversationAddress;
    replace: NonNullable<PluginTopicManagerDeps['replaceManagedSession']>;
  } {
    const { record, managed } = this.requireOwned(pluginId, topicId);
    if (!record.lane) invalidParams('managed topic has no persisted platform lane');
    const gate = canResetManagedSession(managed.control, this.pauseStore.get(pluginId));
    if (!gate.allowed) {
      deny(gate.reason, {
        reason: 'control_blocked',
        controlStatus: controlStatusOf(managed.control),
        pausedAll: this.pauseStore.isPaused(pluginId),
      });
    }
    if (this.deps.hasActiveWork?.(topicId) || this.deps.isBusy?.(topicId)) {
      deny('topic is busy; wait for turn boundary before replacing session', { reason: 'topic_busy' });
    }
    if (!this.deps.replaceManagedSession) {
      invalidParams('session replacement is not available');
    }
    const address: ConversationAddress = record.lane.thread
      ? { channel: record.lane.channel, thread: record.lane.thread }
      : { channel: record.lane.channel };
    return { record, address, replace: this.deps.replaceManagedSession };
  }

  /** Post a human control button card on a managed topic (works even when the plugin is offline). */
  async postControlCard(topicId: ConversationId): Promise<boolean> {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed || !record.lane) return false;
    const adapter = this.deps.platforms.get(record.lane.platform);
    if (!adapter?.capabilities.buttons) return false;
    const address: ConversationAddress = record.lane.thread
      ? { channel: record.lane.channel, thread: record.lane.thread }
      : { channel: record.lane.channel };
    const card = buildControlCard({
      topicId,
      key: record.managed.key,
      role: record.managed.role,
      status: controlStatusOf(record.managed.control),
      pausedAll: this.pauseStore.isPaused(record.managed.pluginId),
      ...(record.title ? { title: record.title } : {}),
    });
    await adapter.sendButtons(address, card.text, card.buttons);
    return true;
  }

  private handleControlButton(ev: ButtonInteraction): boolean {
    const parsed = parseControlButtonId(ev.buttonId);
    if (!parsed) return false;
    if (this.deps.isUserAllowed && !this.deps.isUserAllowed(ev.conversation.platform, ev.conversation.user)) {
      return true;
    }
    const record = this.deps.store.recordOf(parsed.topicId);
    if (!record?.managed) return true;

    let note: string | undefined;
    try {
      this.executeControlButtonAction(parsed.topicId, record.managed.pluginId, parsed.action);
    } catch (err) {
      note = err instanceof Error ? err.message : String(err);
    }

    const updated = this.deps.store.recordOf(parsed.topicId) ?? record;
    const adapter = this.deps.platforms.get(ev.conversation.platform);
    if (adapter?.capabilities.editButtons && ev.messageId) {
      const address: ConversationAddress = ev.conversation.thread
        ? { channel: ev.conversation.channel, thread: ev.conversation.thread }
        : { channel: ev.conversation.channel };
      const card = buildControlCard({
        topicId: parsed.topicId,
        key: updated.managed!.key,
        role: updated.managed!.role,
        status: controlStatusOf(updated.managed!.control),
        pausedAll: this.pauseStore.isPaused(updated.managed!.pluginId),
        ...(updated.title ? { title: updated.title } : {}),
        ...(note ? { note } : {}),
      });
      void adapter.editButtons({ address, messageId: ev.messageId }, card.text, card.buttons).catch(() => {});
    }
    return true;
  }

  private executeControlButtonAction(
    topicId: ConversationId,
    pluginId: string,
    action: ControlButtonAction
  ): void {
    if (action === 'pause-all') {
      this.humanPauseAll(pluginId);
      return;
    }
    if (action === 'resume-all') {
      this.humanResumeAll(pluginId);
      return;
    }
    this.humanControlTopic(topicId, action);
  }

  /** Execution-time hook (ConversationHooks.refusesAutomatedTurn): blocks automated turns on paused/taken_over/terminated/paused-all topics. */
  refusesAutomatedTurn(topicId: ConversationId): string | undefined {
    const managed = this.deps.store.managedOf(topicId);
    if (!managed) return undefined;
    const gate = canPluginSchedule(managed.control, this.pauseStore.get(managed.pluginId));
    return gate.allowed ? undefined : gate.reason;
  }

  /** Execution-time hook (ConversationHooks.keepsFromReclaim): blocks idle reclaim while a human has taken over. */
  keepsFromReclaim(topicId: ConversationId): boolean {
    const managed = this.deps.store.managedOf(topicId);
    return managed ? blocksIdleReclaim(managed.control) : false;
  }

  /** Execution-time hook (ConversationHooks.overIn): prevents any late turn from reviving a terminated managed topic. */
  overIn(topicId: ConversationId): string | undefined {
    const managed = this.deps.store.managedOf(topicId);
    return managed && ignoresLateEvents(managed.control) ? 'This managed topic has been terminated.' : undefined;
  }

  /**
   * Intercept inbound user messages for managed primary topics (B03).
   * Returns true if the message belongs to a managed primary topic and was handled here.
   */
  interceptInbound(msg: InboundMessage): boolean {
    const topicId = this.deps.conversationKeyForMessage(msg);
    const managed = this.deps.store.managedOf(topicId);
    if (managed?.role === 'work') {
      this.humanRevealTopic(topicId, 'human_message');
      return false;
    }
    if (!managed) {
      this.publishOrdinaryInbound(topicId, msg);
      return false;
    }
    if (managed.role !== 'primary') return false;
    if (ignoresLateEvents(managed.control)) return false;
    if (!interceptsForPlugin(managed.control, this.pauseStore.get(managed.pluginId))) return false;

    const item: PendingInboundItem = {
      inboundId: `inb-${randomUUID().slice(0, 12)}`,
      topicId,
      text: msg.content,
      sender: msg.conversation.user,
      platform: msg.conversation.platform,
      channel: msg.conversation.channel,
      ...(msg.conversation.thread ? { thread: msg.conversation.thread } : {}),
      messageId: msg.messageId,
      at: msg.timestamp,
      ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
      ...(msg.linkedFiles?.length ? { linkedFiles: msg.linkedFiles } : {}),
      ...(msg.linkedText !== undefined ? { linkedText: msg.linkedText } : {}),
      consumed: false,
    };
    const queue = this.pendingInbounds.get(topicId) ?? [];
    queue.push(item);
    while (queue.length > MAX_PENDING_INBOUND_PER_TOPIC) queue.shift();
    this.pendingInbounds.set(topicId, queue);

    if (this.deps.isPluginReady(managed.pluginId)) {
      this.publishEvent(topicId, TOPIC_EVENT_TYPES.inbound, toPublicInbound(item));
      return true;
    }

    const adapter = this.deps.platforms.get(msg.conversation.platform);
    if (adapter) {
      const address: ConversationAddress = msg.conversation.thread
        ? { channel: msg.conversation.channel, thread: msg.conversation.thread }
        : { channel: msg.conversation.channel };
      void adapter
        .sendMessage(
          address,
          `Plugin "${managed.pluginId}" is currently offline. Your message was kept and will be processed when it reconnects.`
        )
        .catch(() => {});
    }
    return true;
  }

  /** Hook called when a managed topic's underlying session is reset or rebound outside topics.reset (e.g. /new, agent switch). */
  onSessionReset(topicId: ConversationId, reason?: string): void {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed) return;
    if (ignoresLateEvents(record.managed.control)) return;
    const generation = this.deps.store.conversationGeneration?.(topicId) ?? 0;
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.sessionReset, {
      topicId,
      agentId: record.agent,
      generation,
      ...(reason ? { reason } : {}),
    });
  }

  /** Hook called by ConversationTurns when any turn begins running. */
  onTurnStarted(topicId: ConversationId): void {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed) return;
    if (ignoresLateEvents(record.managed.control)) return;
    const active = this.begun(topicId).at(-1) ?? this.recordOwnTurn(topicId, record.agent);
    if (active.source === 'user' && record.managed.role === 'work') {
      this.humanRevealTopic(topicId, 'human_message');
    }
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.turnStarted, {
      topicId,
      turnId: active.turnId,
      agentId: active.agentId,
      source: active.source,
      startedAt: active.startedAt,
    });
  }

  /** Hook called by ConversationTurns when a turn reports token/cost usage. */
  onTurnUsage(topicId: ConversationId, used: TurnUsage): void {
    const record = this.deps.store.recordOf(topicId);
    if (!record?.managed) return;
    if (ignoresLateEvents(record.managed.control)) return;
    const target = this.begun(topicId).at(-1) ?? this.latestTurnFor(topicId);
    if (!target) return;
    target.usage = toPublicTurnUsage(used);
  }

  /**
   * Hook called by ConversationTurns when any turn ends (done, failed, or stopped). It ends for every message that was
   * in it, one that joined it on the way included, and is told of once, under the last of them.
   */
  onTurnEnded(topicId: ConversationId, end: TurnEnd): void {
    const record = this.deps.store.recordOf(topicId);
    if (!record) return;
    if (!record.managed) {
      this.publishOrdinaryTurnEnded(topicId, record, end);
      return;
    }
    if (ignoresLateEvents(record.managed.control)) return;
    const begun = this.begun(topicId);
    if (begun.length === 0) begun.push(this.recordOwnTurn(topicId, record.agent));
    this.pendingPermissionByTopic.delete(topicId);
    for (const turn of begun) this.settle(turn, end);
    begun.at(-1)!.backgroundTasks = this.deps.backgroundTasks?.(topicId);
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.turnEnded, toPublicTurn(begun.at(-1)!));
  }

  /** Hook called when the agent took messages into a turn of its own making: they are answered, and no end is told of. */
  onAnsweredApart(topicId: ConversationId, messageIds: readonly string[]): void {
    const taken = this.unended(topicId).filter((t) => messageIds.includes(this.messageOf.get(t) ?? ''));
    for (const turn of taken) this.settle(turn, { kind: 'done', text: '' });
    const last = taken.at(-1);
    if (last) this.publishEvent(topicId, TOPIC_EVENT_TYPES.turnEnded, toPublicTurn(last));
  }

  /** What a pause or a takeover dropped before a turn had begun for it has no other end than this. */
  private settleDropped(topicId: ConversationId): void {
    if (this.deps.isBusy?.(topicId) === false && this.begun(topicId).length > 0) this.onTurnEnded(topicId, { kind: 'stopped' });
  }

  private publishOrdinaryInbound(topicId: ConversationId, msg: InboundMessage): void {
    const record = this.deps.store.recordOf(topicId);
    if (record && this.deps.isPrivateAgent?.(record.agent)) return;
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.inbound, {
      inboundId: `ord-${randomUUID().slice(0, 12)}`,
      topicId,
      text: msg.content,
      sender: msg.conversation.user,
      platform: msg.conversation.platform,
      channel: msg.conversation.channel,
      ...(msg.conversation.thread ? { thread: msg.conversation.thread } : {}),
      messageId: msg.messageId,
      at: msg.timestamp,
      ordinary: true,
    });
  }

  private publishOrdinaryTurnEnded(topicId: ConversationId, record: ConversationRecord, end: TurnEnd): void {
    if (this.deps.isPrivateAgent?.(record.agent)) return;
    const now = this.clock.now();
    const turn: PluginTurnRecord = {
      turnId: `ord-turn-${randomUUID().slice(0, 12)}`,
      topicId,
      agentId: record.agent,
      source: 'user',
      status: 'running',
      startedAt: now,
      backgroundTasks: this.deps.backgroundTasks?.(topicId),
    };
    this.settle(turn, end);
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.turnEnded, {
      ...toPublicTurn(turn),
      ordinary: true,
    });
  }

  private settle(turn: PluginTurnRecord, end: TurnEnd): void {
    turn.endedAt = this.clock.now();
    if (end.turn !== undefined) turn.turnSeq = end.turn;
    switch (end.kind) {
      case 'done':
        turn.status = 'done';
        turn.reply = end.text;
        if (end.refused !== undefined) turn.refused = end.refused;
        break;
      case 'failed':
        turn.status = 'failed';
        turn.error = end.error instanceof Error ? end.error.message : String(end.error);
        turn.failureReason = turnFailureReason(end.error);
        break;
      case 'stopped':
        turn.status = 'stopped';
        break;
      default: {
        const _exhaustive: never = end;
        throw new Error(`unknown TurnEnd: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /**
   * Read-only hook called when a managed topic is about to ask a human for tool permission
   * (Security invariant #1: plugins only observe, never approve or see raw request detail/secrets).
   */
  onPermissionWaiting(
    topicId: ConversationId,
    request: AgentPermissionRequest,
    timeoutMs?: number,
    explicitRequestId?: string
  ): string | undefined {
    const record = this.deps.store.recordOf(topicId);
    if (!record) return undefined;
    if (this.deps.isPrivateAgent?.(record.agent)) return undefined;
    const isManaged = record.managed !== undefined;
    if (isManaged && ignoresLateEvents(record.managed!.control)) return undefined;
    const askedAt = this.clock.now();
    const turnId = this.begun(topicId).at(-1)?.turnId;
    const pending: TopicPermissionPending = {
      requestId: explicitRequestId ?? `perm-${randomUUID().slice(0, 12)}`,
      topicId,
      ...(turnId ? { turnId } : {}),
      agentId: record.agent,
      summary: sanitizePermissionSummary(request.title),
      askedAt,
      ...(timeoutMs !== undefined && timeoutMs > 0 ? { expiresAt: askedAt + timeoutMs } : {}),
      ...(!isManaged ? { ordinary: true } : {}),
      options: request.options.map((o) => ({
        optionId: o.optionId,
        label: sanitizePermissionSummary(o.label),
        allows: Boolean(o.allows),
        always: Boolean(o.always),
      })),
    };
    if (isManaged) this.pendingPermissionByTopic.set(topicId, pending);
    this.publishEvent(topicId, TOPIC_EVENT_TYPES.permissionWaiting, pending);
    return pending.requestId;
  }

  /** Read-only hook called when a pending human permission prompt reaches a decision or expires. */
  onPermissionResolved(
    topicId: ConversationId,
    requestId: string,
    request: AgentPermissionRequest,
    answer: PermissionAnswer
  ): void {
    const current = this.pendingPermissionByTopic.get(topicId);
    if (current?.requestId === requestId) {
      this.pendingPermissionByTopic.delete(topicId);
    }
    const record = this.deps.store.recordOf(topicId);
    if (!record) return;
    if (this.deps.isPrivateAgent?.(record.agent)) return;
    const isManaged = record.managed !== undefined;
    if (isManaged && ignoresLateEvents(record.managed!.control)) return;

    const resolvedAt = this.clock.now();
    const payload = buildPermissionResolution({
      topicId,
      requestId,
      record,
      current,
      activeTurnId: this.begun(topicId).at(-1)?.turnId,
      request,
      answer,
      resolvedAt,
    });
    this.publishEvent(
      topicId,
      TOPIC_EVENT_TYPES.permissionResolved,
      isManaged ? payload : { ...payload, ordinary: true }
    );
  }

  getHumanPresence(
    pluginId: string,
    params: z.infer<typeof PresenceParamsSchema>
  ): HumanPresenceSnapshot {
    if (!this.canObserveOrdinary(pluginId)) {
      deny('plugin is not allowed to query human presence', { reason: 'presence_forbidden' });
    }
    if (!this.deps.humanPresence) {
      return { known: false, offline: false, serverNow: this.clock.now() };
    }
    return this.deps.humanPresence.snapshot(params.offlineThresholdMs);
  }

  listPendingPermissions(
    pluginId: string,
    params: z.infer<typeof PermissionsParamsSchema>
  ): { readonly permissions: readonly PendingPermissionView[] } {
    if (!this.deps.permissionHub) return { permissions: [] };
    const canSeeOrdinary = this.canObserveOrdinary(pluginId);
    const list = this.deps.permissionHub.listPending().filter((p) => {
      if (params.topicId && p.topicId !== params.topicId) return false;
      if (p.ownerPluginId === pluginId) return true;
      return canSeeOrdinary;
    });
    return { permissions: list };
  }

  decidePermission(
    pluginId: string,
    params: z.infer<typeof PermissionDecideParamsSchema>
  ): PermissionDecisionResult {
    if (!this.canObserveOrdinary(pluginId)) {
      return {
        ok: false,
        requestId: params.requestId,
        code: 'plugin_forbidden',
        message: 'only super-agent may decide permissions via topics.permission-decide',
      };
    }
    if (!this.deps.permissionHub) {
      return {
        ok: false,
        requestId: params.requestId,
        code: 'not_found',
        message: 'permission hub is not available',
      };
    }
    const resolved = this.resolvePermissionCaller(pluginId, params);
    return this.deps.permissionHub.decide({
      requestId: params.requestId,
      mode: params.mode,
      decision: params.decision,
      ...(params.optionId !== undefined ? { optionId: params.optionId } : {}),
      reason: params.reason,
      pluginId,
      ...(resolved.callerTopicId !== undefined ? { callerTopicId: resolved.callerTopicId } : {}),
      ...(resolved.callerAgentId !== undefined ? { callerAgentId: resolved.callerAgentId } : {}),
      identityVerified: resolved.identityVerified,
      ...(resolved.callerIsBackgroundTopic !== undefined
        ? { callerIsBackgroundTopic: resolved.callerIsBackgroundTopic }
        : {}),
      callerAskedByPerson: resolved.callerAskedByPerson,
      ...(params.expectedTopicId !== undefined ? { expectedTopicId: params.expectedTopicId } : {}),
      ...(params.expectedAgentId !== undefined ? { expectedAgentId: params.expectedAgentId } : {}),
      ...(params.policy !== undefined ? { policy: params.policy as PermissionProxyPolicy } : {}),
    });
  }

  private resolvePermissionCaller(
    pluginId: string,
    params: z.infer<typeof PermissionDecideParamsSchema>
  ): {
    identityVerified: boolean;
    callerTopicId?: string;
    callerAgentId?: string;
    callerIsBackgroundTopic?: boolean;
    callerAskedByPerson: boolean;
  } {
    if (params.sessionCallToken !== undefined) {
      const ctx = this.deps.consumeSessionCallToken?.(pluginId, params.sessionCallToken);
      if (!ctx) return { identityVerified: false, callerAskedByPerson: false };
      const rec = this.deps.store.recordOf(ctx.conversation as ConversationId);
      const callerAskedByPerson = this.deps.askedByPerson?.(ctx.conversation as ConversationId) === true;
      return {
        identityVerified: true,
        callerTopicId: ctx.conversation,
        callerAgentId: ctx.agent,
        callerIsBackgroundTopic: rec?.managed?.role === 'work',
        callerAskedByPerson,
      };
    }
    if (params.mode === 'duty_proxy' && params.callerTopicId) {
      const rec = this.deps.store.recordOf(params.callerTopicId as ConversationId);
      if (rec?.managed && rec.managed.pluginId === pluginId && rec.managed.role === 'work') {
        return {
          identityVerified: true,
          callerTopicId: params.callerTopicId,
          callerAgentId: rec.agent,
          callerIsBackgroundTopic: true,
          callerAskedByPerson: false,
        };
      }
    }
    return { identityVerified: false, callerAskedByPerson: false };
  }

  private recordTurn(topicId: ConversationId, turn: PluginTurnRecord): void {
    const list = this.turnsByTopic.get(topicId) ?? [];
    list.push(turn);
    while (list.length > MAX_TURNS_PER_TOPIC) list.shift();
    this.turnsByTopic.set(topicId, list);
  }

  private unrecordTurn(topicId: ConversationId, turn: PluginTurnRecord): void {
    this.grantOf.delete(turn);
    this.messageOf.delete(turn);
    const list = this.turnsByTopic.get(topicId);
    if (!list) return;
    const idx = list.indexOf(turn);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) this.turnsByTopic.delete(topicId);
  }

  /** A turn no plugin asked for: a person's words, or the agent's own doing. */
  private recordOwnTurn(topicId: ConversationId, agentId: string): PluginTurnRecord {
    const turn: PluginTurnRecord = {
      turnId: `turn-${randomUUID().slice(0, 12)}`,
      topicId,
      agentId,
      source: 'user',
      status: 'running',
      startedAt: this.clock.now(),
    };
    this.recordTurn(topicId, turn);
    return turn;
  }

  private unended(topicId: ConversationId): PluginTurnRecord[] {
    return (this.turnsByTopic.get(topicId) ?? []).filter((t) => t.status === 'running');
  }

  /** Those of them whose message is in the turn that runs, or was in the one that ended: not on its way, nor waiting for a turn. */
  private begun(topicId: ConversationId): PluginTurnRecord[] {
    const waiting = this.deps.awaitingMessages?.(topicId);
    return this.unended(topicId).filter((t) => !this.sending.has(t) && !waiting?.has(this.messageOf.get(t) ?? ''));
  }

  private latestTurnFor(topicId: ConversationId): PluginTurnRecord | undefined {
    const list = this.turnsByTopic.get(topicId);
    if (list && list.length > 0) return list[list.length - 1];
    const record = this.deps.store.recordOf(topicId);
    if (!record) return undefined;
    const fromHistory = this.deps.readTurnFromHistory?.(topicId);
    if (fromHistory) return turnRecordFromHistory(topicId, record, fromHistory, false);
    return this.latestFromLegacyHistory(topicId, record);
  }

  private latestFromLegacyHistory(
    topicId: ConversationId,
    record: ConversationRecord
  ): PluginTurnRecord | undefined {
    const fromHistory = this.deps.lastReplyFromHistory?.(topicId);
    if (!fromHistory) return undefined;
    return {
      turnId: `history-${fromHistory.turnSeq ?? 0}`,
      topicId,
      agentId: record.agent,
      source: 'plugin',
      status: fromHistory.outcome ?? 'done',
      startedAt: fromHistory.at ?? record.lastAt ?? record.managed?.createdAt ?? 0,
      ...(fromHistory.at !== undefined ? { endedAt: fromHistory.at } : {}),
      reply: fromHistory.text,
      ...(fromHistory.turnSeq !== undefined ? { turnSeq: fromHistory.turnSeq } : {}),
    };
  }

  private publishEvent(topicId: ConversationId, type: string, data: unknown): void {
    this.deps.eventBus.publish({
      source: TOPICS_EVENT_SOURCE,
      object: topicId,
      type,
      data,
    });
  }

  /** Cancel any in-flight confirmation timers on daemon shutdown. */
  dispose(): void {
    this.unsubGrantRevoked?.();
    for (const pending of this.confirmations.values()) {
      if (!pending.settled) {
        pending.settled = true;
        pending.cancelTimer();
        pending.resolve('declined');
      }
    }
    this.confirmations.clear();
    this.pendingPermissionByTopic.clear();
  }

  private async maybeAuthorizeWorkSend(
    alreadyAuthorized: boolean | undefined,
    pluginId: string,
    record: ConversationRecord,
    managed: ManagedTopicRecord,
    params: z.infer<typeof SendParamsSchema>,
    targetAgentId: string,
    text: string,
    address: ConversationAddress
  ): Promise<string | undefined> {
    if (alreadyAuthorized || managed.role !== 'work') return undefined;
    const grantId = params.grantId ?? managed.grantId;
    if (!grantId && params.scopeId === undefined && params.purpose === undefined) return undefined;
    const scopeId = params.scopeId ?? managed.scopeId;
    const purpose = params.purpose ?? managed.purpose;
    const req: WorkSessionLaunchRequest = {
      pluginId,
      key: managed.key,
      agentId: targetAgentId,
      ...(record.cwd ? { cwd: record.cwd } : {}),
      ...(managed.parentTopicId ? { parentTopicId: managed.parentTopicId } : {}),
      ...(grantId ? { grantId } : {}),
      ...(scopeId ? { scopeId } : {}),
      ...(purpose ? { purpose } : {}),
      ...(managed.host ? { host: managed.host } : {}),
      prompt: text,
    };
    if ((await this.authorizeWorkSession(req, record.lane!.platform, address)) !== 'grant') return undefined;
    // A card asked for under a permission that has been taken back since would outlive the answer to it.
    this.settleConfirmations('withdrawn', (p) => p.pluginId === pluginId && p.key === managed.key && p.grantId !== undefined && p.grantId !== grantId);
    return grantId;
  }

  private cancelPendingForGrant(grantId: string): void {
    this.settleConfirmations('declined', (p) => p.grantId === grantId);
  }

  async createOrdinaryTopic(
    pluginId: string,
    params: z.infer<typeof CreateOrdinaryParamsSchema>
  ): Promise<CreateOrdinaryTopicResult> {
    if (!this.deps.createOrdinaryTopic) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, 'ordinary topic creation is unavailable');
    }
    const cacheKey = params.operationId ? `${pluginId}\0${params.operationId}` : undefined;
    if (cacheKey) {
      const cached = this.ordinaryOpCache.get(cacheKey);
      if (cached) return { ...cached, deduplicated: true };
    }
    if (this.pauseStore.isPaused(pluginId)) {
      deny(`plugin "${pluginId}" is paused; ordinary topic creation refused`, { reason: 'plugin_paused' });
    }
    const targetPlatform = this.resolveOrdinaryPlatformChannel(params.platform, params.channel);
    const underAddress = this.resolveOrdinaryParentAddress(params.under);
    const opts = buildOrdinaryCreateOpts(pluginId, targetPlatform, underAddress, params);
    let created: OrdinaryTopicCreated;
    try {
      created = await this.deps.createOrdinaryTopic(opts);
    } catch (err) {
      if (err instanceof PluginRpcError) throw err;
      if (err instanceof GatewayRestarting) throw gatewayRestartingError(err);
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('is private')) deny(message);
      invalidParams(message);
    }
    const result = formatOrdinaryCreateResult(created);
    if (cacheKey) rememberBounded(this.ordinaryOpCache, cacheKey, result, MAX_ORDINARY_OP_CACHE);
    return result;
  }

  private resolveOrdinaryParentAddress(under?: string): ConversationAddress | undefined {
    if (!under) return undefined;
    const parent = this.deps.resolveTopicTarget?.(under);
    if (!parent) invalidParams(`parent topic "${under}" not found`);
    if (parent.isPrivate) deny(`parent topic "${under}" belongs to a private agent`);
    return parent.address;
  }

  readTopicMessages(
    _pluginId: string,
    params: z.infer<typeof ReadMessagesParamsSchema>
  ): ReadTopicMessagesResult {
    if (!this.deps.resolveTopicTarget || !this.deps.readTopicHistory) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, 'topic message reading is unavailable');
    }
    const target = this.deps.resolveTopicTarget(params.topicId);
    if (!target) invalidParams(`topic "${params.topicId}" not found`);
    if (target.isPrivate) deny(`topic "${params.topicId}" belongs to a private agent`);

    const limit = params.limit ?? 50;
    const includeTools = params.includeTools === true;
    const since = params.sinceMessageId;
    const history = this.deps.readTopicHistory(target.key, {
      ...(since !== undefined && since >= 0 ? { since } : {}),
      limit,
    });
    const { messages, nextMessageId } = filterHistoryMessages(history?.messages ?? [], since ?? 0, includeTools);
    return buildReadTopicMessagesResult({
      target,
      busy: this.deps.isBusy?.(target.key) ?? false,
      waitingForHuman: this.deps.isWaitingForHuman?.(target.key) ?? false,
      backgroundTasks: this.deps.backgroundTasks?.(target.key),
      latestTurnReply: this.deps.readTurnFromHistory?.(target.key),
      messages,
      nextMessageId,
      hasMore: Boolean(history?.truncated),
    });
  }

  async deliverTopicMessage(
    pluginId: string,
    params: z.infer<typeof DeliverParamsSchema>
  ): Promise<DeliverTopicMessageResult> {
    if (!this.deps.resolveTopicTarget || !this.deps.deliverToTopic) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, 'topic delivery is unavailable');
    }
    const cacheKey = params.operationId ? `${pluginId}\0${params.operationId}` : undefined;
    if (cacheKey) {
      const cached = this.deliverOpCache.get(cacheKey);
      if (cached) return { ...cached, deduplicated: true };
    }
    if (this.pauseStore.isPaused(pluginId)) {
      deny(`plugin "${pluginId}" is paused; message delivery refused`, { reason: 'plugin_paused' });
    }
    const target = this.resolveDeliverableTarget(params.topicId);
    const text = resolveLocalizedText(params.text, this.deps.locale?.() ?? 'en');
    const status = params.noticeOnly
      ? await this.postNoticeOnly(target, text)
      : await this.deliverToTopicSession(pluginId, target, params, text);
    const pushStatus = params.urgent
      ? await this.tryUrgentPush(target, params.notifyTitle, text)
      : undefined;
    const result: DeliverTopicMessageResult = {
      topicId: target.topicId,
      conversationKey: target.key,
      status,
      source: params.source,
      ...(params.workId ? { workId: params.workId } : {}),
      deduplicated: false,
      ...(pushStatus ? { pushStatus } : {}),
    };
    if (cacheKey) rememberBounded(this.deliverOpCache, cacheKey, result, MAX_ORDINARY_OP_CACHE);
    return result;
  }

  private async deliverToTopicSession(
    pluginId: string,
    target: ResolvedTopicTarget,
    params: z.infer<typeof DeliverParamsSchema>,
    text: string
  ): Promise<'started' | 'queued'> {
    const sourceKey = params.sourceTopicId
      ? (this.deps.resolveTopicTarget?.(params.sourceTopicId)?.key ?? params.sourceTopicId)
      : `plugin:${pluginId}:${params.source}`;
    const guardRefusal = this.deps.checkCrossSession?.(sourceKey, target.key);
    if (guardRefusal) deny(guardRefusal, { reason: 'cross_session_guard' });
    let status: 'started' | 'joined' | 'queued';
    try {
      status = await this.deps.deliverToTopic!({
        key: target.key,
        platform: target.platform,
        address: target.address,
        text,
        ...(params.display ? { display: resolveLocalizedText(params.display, this.deps.locale?.() ?? 'en') } : {}),
        source: params.source,
        ...(params.workId ? { workId: params.workId } : {}),
      });
    } catch (err) {
      if (err instanceof PluginRpcError) throw err;
      if (err instanceof GatewayRestarting) throw gatewayRestartingError(err);
      throw err;
    }
    this.deps.recordCrossSession?.(sourceKey, target.key);
    return status;
  }

  stopTopicTurn(
    pluginId: string,
    params: z.infer<typeof StopTopicParamsSchema>
  ): StopTopicResult {
    if (!this.deps.resolveTopicTarget || !this.deps.stopOrdinaryTopic) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, 'topic stopping is unavailable');
    }
    const actor = this.verifyStopAuthorization(pluginId, params);
    const target = this.deps.resolveTopicTarget(params.topicId);
    if (!target) invalidParams(`topic "${params.topicId}" not found`);
    if (target.isPrivate) {
      deny(`topic "${params.topicId}" belongs to a private agent`, { reason: 'private_agent_forbidden' });
    }
    const targetRec = this.deps.store.recordOf(target.key);
    if (targetRec?.managed) {
      deny(`topic "${params.topicId}" is a managed topic; topics.stop only stops ordinary topics`, {
        reason: 'managed_topic_forbidden',
      });
    }
    if (targetRec && this.deps.isPrivateAgent?.(targetRec.agent)) {
      deny(`topic "${params.topicId}" belongs to a private agent`, { reason: 'private_agent_forbidden' });
    }
    const res = this.deps.stopOrdinaryTopic(target.key, actor);
    return {
      topicId: target.topicId,
      conversationKey: target.key,
      status: res.stopped ? 'stopped' : 'idle',
      stopped: res.stopped,
      outcome: res.outcome,
      actor,
      stoppedAt: this.clock.now(),
      ...(res.subAgentsStopped > 0 ? { subAgentsStopped: res.subAgentsStopped } : {}),
      ...(res.sideQuestionsStopped > 0 ? { sideQuestionsStopped: res.sideQuestionsStopped } : {}),
    };
  }

  private verifyStopAuthorization(
    pluginId: string,
    params: z.infer<typeof StopTopicParamsSchema>
  ): string {
    if (params.cardActionToken !== undefined) {
      const cardCtx = this.deps.consumeCardActionToken?.(pluginId, params.cardActionToken);
      if (!cardCtx) {
        deny('invalid or expired cardActionToken; human button click is required to stop a topic', {
          reason: 'invalid_card_action_token',
        });
      }
      return `card:${cardCtx.actor.platform}:${cardCtx.actor.userId}`;
    }
    if (params.sessionCallToken !== undefined) {
      const callCtx = this.deps.consumeSessionCallToken?.(pluginId, params.sessionCallToken);
      if (!callCtx) {
        deny('invalid or expired sessionCallToken; human authorization is required to stop a topic', {
          reason: 'invalid_session_call_token',
        });
      }
      const callerRec = this.deps.store.recordOf(callCtx.conversation as ConversationId);
      if (callerRec?.managed?.role === 'work') {
        deny(
          'duty and background work sessions cannot stop ordinary topics; only a human in chat or a card button click can authorize stopping a topic',
          { reason: 'work_session_forbidden' }
        );
      }
      if (this.deps.askedByPerson?.(callCtx.conversation as ConversationId) !== true) {
        deny('stopping an ordinary topic requires an active human-initiated turn', {
          reason: 'human_turn_required',
        });
      }
      return `session:${callCtx.conversation}`;
    }
    deny('human authorization token is required to stop a topic', { reason: 'authorization_required' });
  }

  private async postNoticeOnly(target: ResolvedTopicTarget, text: string): Promise<'posted'> {
    const adapter = this.deps.platforms.get(target.platform);
    if (!adapter) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, `platform "${target.platform}" is unavailable`);
    }
    await adapter.sendMessage(target.address, text);
    return 'posted';
  }

  private async tryUrgentPush(
    target: ResolvedTopicTarget,
    notifyTitle: string | undefined,
    text: string
  ): Promise<'sent' | 'unavailable'> {
    const title = notifyTitle?.trim() || 'Super Agent';
    const plain = text.replace(/\[([^\]\n]+)\]\([^)\s]*\)/g, '$1');
    const body = plain.length > 240 ? `${plain.slice(0, 239)}…` : plain;
    try {
      const sent = this.deps.sendUrgentPush
        ? await this.deps.sendUrgentPush({ platform: target.platform, address: target.address, title, body })
        : await (this.deps.platforms.get(target.platform)?.sendUrgentPush?.(target.address, { title, body }) ?? false);
      return sent ? 'sent' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  private resolveDeliverableTarget(topicId: string): ResolvedTopicTarget {
    const target = this.deps.resolveTopicTarget?.(topicId);
    if (!target) invalidParams(`topic "${topicId}" not found`);
    if (target.isPrivate) deny(`topic "${topicId}" belongs to a private agent`);
    if (this.deps.isExternalTopic?.(target.platform, target.address)) {
      deny(`topic "${topicId}" is an external coordination topic`);
    }
    return target;
  }

  private resolveOrdinaryPlatformChannel(
    platform?: string,
    channel?: string
  ): { platform: string; channel: string } {
    if (platform && channel) return { platform, channel };
    const def = this.deps.defaultPlatform?.();
    const resolvedPlatform = platform ?? def?.platform;
    const resolvedChannel = channel ?? def?.channel;
    if (!resolvedPlatform || !resolvedChannel) {
      invalidParams('platform and channel are required when no default platform is configured');
    }
    return { platform: resolvedPlatform, channel: resolvedChannel };
  }
}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function clipRunes(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join('')}…`;
}

function desiredPrimaryManagedTitle(
  pluginId: string,
  agentId: string,
  key: string,
  title?: string
): string | undefined {
  const bare = title?.trim() || key;
  if (pluginId === 'super-agent') return bare;
  if (pluginId === 'iteration') return formatLaneTitle(agentId, bare);
  return undefined;
}

function isPluginManagedPrimaryTitle(
  currentTitle: string | undefined,
  cur: ManagedTopicRecord,
  currentAgent: string,
  requestedTitle?: string
): boolean {
  if (!currentTitle) return true;
  if (cur.managedTitle !== undefined) return currentTitle === cur.managedTitle;
  if (cur.pluginId === 'super-agent') {
    return (
      currentTitle === '管家' ||
      /^\[[^\]]+\]\s+管家$/.test(currentTitle) ||
      currentTitle === formatLaneTitle(currentAgent, cur.key)
    );
  }
  if (cur.pluginId === 'iteration') {
    const bare = requestedTitle?.trim() || cur.key;
    const legacyClipped = clipRunes(`${bare} · main chat`, 120);
    return (
      currentTitle.endsWith(' · main chat') ||
      currentTitle === formatLaneTitle(currentAgent, legacyClipped) ||
      currentTitle === legacyClipped ||
      currentTitle === formatLaneTitle(currentAgent, cur.key)
    );
  }
  return false;
}

function isPluginManagedDutyTitle(
  currentTitle: string | undefined,
  cur: ManagedTopicRecord,
  currentAgent: string
): boolean {
  if (!currentTitle) return true;
  if (cur.managedTitle !== undefined) return currentTitle === cur.managedTitle;
  return (
    currentTitle === 'Duty' ||
    /^\[[^\]]+\]\s+Duty$/.test(currentTitle) ||
    currentTitle === '值班' ||
    /^\[[^\]]+\]\s+值班$/.test(currentTitle) ||
    currentTitle === formatLaneTitle(currentAgent, cur.key)
  );
}

function buildOrdinaryCreateOpts(
  pluginId: string,
  targetPlatform: { platform: string; channel: string },
  underAddress: ConversationAddress | undefined,
  params: z.infer<typeof CreateOrdinaryParamsSchema>
): Parameters<NonNullable<PluginTopicManagerDeps['createOrdinaryTopic']>>[0] {
  return {
    platform: targetPlatform.platform,
    channel: targetPlatform.channel,
    ...(underAddress ? { under: underAddress } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.host ? { host: params.host } : {}),
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.project ? { project: params.project } : {}),
    ...(params.title ? { title: params.title } : {}),
    ...(params.task ? { task: params.task } : {}),
    source: params.source ?? `plugin:${pluginId}`,
    ...(params.workId ? { workId: params.workId } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
  };
}

function formatOrdinaryCreateResult(created: OrdinaryTopicCreated): CreateOrdinaryTopicResult {
  return {
    topicId: created.topicId,
    conversationKey: created.key,
    platform: created.platform,
    channel: created.address.channel,
    ...(created.address.thread ? { thread: created.address.thread } : {}),
    link: created.link,
    agentId: created.agentId,
    ...(created.host ? { host: created.host } : {}),
    cwd: created.cwd,
    title: created.title,
    ...(created.deliveryStatus ? { deliveryStatus: created.deliveryStatus } : {}),
    deduplicated: false,
  };
}

function filterHistoryMessages(
  rawMessages: readonly {
    id: number;
    at: string;
    role: string;
    kind: string;
    text: string;
    turn?: number | null;
    outcome?: string | null;
    agent?: string | null;
  }[],
  initialCursor: number,
  includeTools: boolean
): { messages: TopicMessageItem[]; nextMessageId: number } {
  let nextMessageId = initialCursor;
  const messages: TopicMessageItem[] = [];
  for (const row of rawMessages) {
    if (row.id > nextMessageId) nextMessageId = row.id;
    if (!includeTools && row.role === 'tool') continue;
    messages.push({
      id: row.id,
      at: row.at,
      role: row.role,
      kind: row.kind,
      text: row.text,
      ...(row.turn != null ? { turn: row.turn } : {}),
      ...(row.outcome ? { outcome: row.outcome } : {}),
      ...(row.agent ? { agent: row.agent } : {}),
    });
  }
  return { messages, nextMessageId };
}

function formatLatestTurnSummary(reply: {
  turnSeq: number;
  agent: string;
  outcome?: string;
  detail?: string;
  endedAt?: number;
}): NonNullable<ReadTopicMessagesResult['latestTurn']> {
  return {
    turnSeq: reply.turnSeq,
    agent: reply.agent,
    ...(reply.outcome ? { outcome: reply.outcome } : {}),
    ...(reply.detail ? { detail: reply.detail } : {}),
    ...(reply.endedAt !== undefined ? { endedAt: reply.endedAt } : {}),
  };
}

function buildReadTopicMessagesResult(input: {
  target: ResolvedTopicTarget;
  busy: boolean;
  waitingForHuman: boolean;
  backgroundTasks?: number | undefined;
  latestTurnReply?: {
    turnSeq: number;
    agent: string;
    outcome?: string;
    detail?: string;
    endedAt?: number;
  } | undefined;
  messages: TopicMessageItem[];
  nextMessageId: number;
  hasMore: boolean;
}): ReadTopicMessagesResult {
  const { target } = input;
  return {
    topicId: target.topicId,
    conversationKey: target.key,
    link: target.link,
    agentId: target.agentId,
    ...(target.host ? { host: target.host } : {}),
    cwd: target.cwd,
    ...(target.title ? { title: target.title } : {}),
    busy: input.busy,
    ...(input.backgroundTasks !== undefined ? { backgroundTasks: input.backgroundTasks } : {}),
    waitingForHuman: input.waitingForHuman,
    ...(input.latestTurnReply ? { latestTurn: formatLatestTurnSummary(input.latestTurnReply) } : {}),
    messages: input.messages,
    nextMessageId: input.nextMessageId,
    hasMore: input.hasMore,
  };
}

function mapPermissionAnswer(
  request: AgentPermissionRequest,
  answer: PermissionAnswer
): { outcome: TopicPermissionOutcome; scope?: TopicPermissionScope; waitedMs?: number; reason?: string } {
  switch (answer.kind) {
    case 'selected': {
      const picked = request.options.find((o) => o.optionId === answer.optionId);
      if (picked?.allows === true) {
        return { outcome: 'approved', scope: picked.always ? 'always' : 'once' };
      }
      return { outcome: 'denied' };
    }
    case 'unanswered':
      return { outcome: 'timeout', waitedMs: answer.waitedMs };
    case 'unavailable':
      return { outcome: 'unavailable', reason: sanitizePermissionSummary(answer.why) };
    case 'cancelled':
      return { outcome: 'cancelled' };
    default: {
      const _exhaustive: never = answer;
      throw new Error(`unknown permission answer: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

export function createTopicsManageCapability(manager: PluginTopicManager): PluginCapabilitySpec {
  return {
    name: TOPICS_MANAGE_CAPABILITY,
    methods: {
      [TOPICS_METHODS.ensure]: defineCapabilityMethod({
        paramsSchema: EnsureParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.ensureTopic(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.open]: defineCapabilityMethod({
        paramsSchema: OpenParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.openWorkSession(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.send]: defineCapabilityMethod({
        paramsSchema: SendParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.dispatchMessage(ctx.pluginId, params.topicId, params),
      }),
      [TOPICS_METHODS.get]: defineCapabilityMethod({
        paramsSchema: GetParamsSchema,
        handler: (params, ctx) => manager.getTopic(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.list]: defineCapabilityMethod({
        paramsSchema: ListParamsSchema,
        handler: (params, ctx) => manager.listTopicsPage(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.getTurn]: defineCapabilityMethod({
        paramsSchema: GetTurnParamsSchema,
        handler: (params, ctx) => manager.getTurn(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.close]: defineCapabilityMethod({
        paramsSchema: CloseParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.closeTopic(ctx.pluginId, params.topicId),
      }),
      [TOPICS_METHODS.setTools]: defineCapabilityMethod({
        paramsSchema: SetToolsParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.setTopicTools(ctx.pluginId, params),
      }),

      [TOPICS_METHODS.control]: defineCapabilityMethod({
        paramsSchema: ControlParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.controlTopic(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.pauseAll]: defineCapabilityMethod({
        paramsSchema: PauseAllParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.pauseAll(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.resumeAll]: defineCapabilityMethod({
        paramsSchema: PauseAllParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.resumeAll(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.reset]: defineCapabilityMethod({
        paramsSchema: ResetParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.resetTopic(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.setVisibility]: defineCapabilityMethod({
        paramsSchema: SetVisibilityParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.setTopicVisibility(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.setStatus]: defineCapabilityMethod({
        paramsSchema: SetStatusParamsSchema,
        handler: (params, ctx) => manager.setTopicStatus(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.createOrdinary]: defineCapabilityMethod({
        paramsSchema: CreateOrdinaryParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.createOrdinaryTopic(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.readMessages]: defineCapabilityMethod({
        paramsSchema: ReadMessagesParamsSchema,
        handler: (params, ctx) => manager.readTopicMessages(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.deliver]: defineCapabilityMethod({
        paramsSchema: DeliverParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.deliverTopicMessage(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.presence]: defineCapabilityMethod({
        paramsSchema: PresenceParamsSchema,
        handler: (params, ctx) => manager.getHumanPresence(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.permissions]: defineCapabilityMethod({
        paramsSchema: PermissionsParamsSchema,
        handler: (params, ctx) => manager.listPendingPermissions(ctx.pluginId, params),
      }),
      [TOPICS_METHODS.permissionDecide]: defineCapabilityMethod({
        paramsSchema: PermissionDecideParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.decidePermission(ctx.pluginId, params),
      }),
    },
  };
}

export function registerTopicsManageCapability(
  registry: PluginCapabilityRegistry,
  manager: PluginTopicManager
): void {
  registry.register(createTopicsManageCapability(manager));
}

export function createTopicsStopCapability(manager: PluginTopicManager): PluginCapabilitySpec {
  return {
    name: TOPICS_STOP_CAPABILITY,
    methods: {
      [TOPICS_STOP_METHODS.stop]: defineCapabilityMethod({
        paramsSchema: StopTopicParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.stopTopicTurn(ctx.pluginId, params),
      }),
    },
  };
}

export function registerTopicsStopCapability(
  registry: PluginCapabilityRegistry,
  manager: PluginTopicManager
): void {
  registry.register(createTopicsStopCapability(manager));
}

function gatewayRestartingError(err: GatewayRestarting): PluginRpcError {
  return new PluginRpcError(
    PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    err.message || 'the gateway is restarting',
    { reason: 'gateway_restarting' }
  );
}
