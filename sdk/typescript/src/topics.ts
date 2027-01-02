import type { LocalizedText } from './localized-text.js';
import type { RequestOptions } from './plugin.js';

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

export type ManagedTopicRole = 'primary' | 'work';
export type TopicVisibility = 'visible' | 'collapsed';
export type TopicTurnStatus = 'running' | 'done' | 'failed' | 'stopped';
export type TopicTurnSource = 'user' | 'plugin';
export type TopicControlStatus = 'active' | 'paused' | 'taken_over' | 'terminated';
export type TopicControlAction = 'pause' | 'resume' | 'takeover' | 'handback' | 'terminate';
export type TopicControlActor = 'human' | 'plugin';
export type TopicPermissionOutcome = 'approved' | 'denied' | 'timeout' | 'cancelled' | 'unavailable';
export type TopicPermissionScope = 'once' | 'always';

export interface TopicPermissionOption {
  readonly optionId: string;
  readonly label: string;
  readonly allows: boolean;
  readonly always: boolean;
}

export interface TopicPermissionPending {
  readonly requestId: string;
  readonly topicId: string;
  readonly turnId?: string;
  readonly agentId: string;
  readonly summary: string;
  readonly askedAt: number;
  readonly expiresAt?: number;
  readonly ordinary?: boolean;
  readonly options?: readonly TopicPermissionOption[];
}

export interface TopicPermissionResolution {
  readonly requestId: string;
  readonly topicId: string;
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

export interface TopicSummary {
  readonly topicId: string;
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
  readonly tools?: readonly string[];
  readonly pinned?: boolean;
  readonly visibility?: TopicVisibility;
  readonly status?: TopicStatus;
  readonly busy: boolean;
  /**
   * What will bring the agent back by itself between its turns: commands, watchers and sub-agents it left running, and its
   * answer to one that has just ended. Absent when the gateway cannot tell: the agent does not say.
   */
  readonly backgroundTasks?: number;
  /**
   * Why nobody works in the topic, absent when it is whole. Opening it again under its key, or ensuring it, makes it
   * whole in its place; until then a message to it is refused with reason `topic_broken`.
   */
  readonly broken?: 'no_directory' | 'no_agent';
  readonly controlStatus?: TopicControlStatus;
  readonly pausedBy?: TopicControlActor;
  readonly pausedAll?: boolean;
  readonly generation?: number;
  readonly createdAt: number;
  readonly pendingPermission?: TopicPermissionPending;
  readonly reconnectStalls?: number;
}

export interface TopicInboundMessage {
  readonly inboundId: string;
  readonly topicId: string;
  readonly text: string;
  readonly sender: string;
  readonly platform: string;
  readonly channel: string;
  readonly thread?: string;
  readonly messageId: string;
  readonly at: number;
  readonly consumed: boolean;
  readonly source: 'user';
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

export interface TopicTurnRecord {
  readonly turnId: string;
  readonly topicId: string;
  readonly agentId: string;
  readonly source: TopicTurnSource;
  readonly status: TopicTurnStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly reply?: string;
  readonly error?: string;
  readonly failureReason?: string;
  readonly refused?: string;
  readonly turnSeq?: number;
  readonly usage?: TopicTurnUsage;
  /** TopicSummary.backgroundTasks as the turn ended. */
  readonly backgroundTasks?: number;
}

export interface EnsureTopicParams {
  readonly operationId: string;
  readonly key: string;
  readonly role?: 'primary';
  readonly agentId: string;
  readonly platform?: string;
  readonly channel?: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly changesDir?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly tools?: readonly string[];
  readonly scopeId?: string;
  readonly pinned?: boolean;
}

export interface EnsureTopicResult {
  readonly topic: TopicSummary;
  readonly created: boolean;
}

export interface OpenWorkSessionParams {
  readonly operationId: string;
  readonly key: string;
  readonly agentId: string;
  readonly parentTopicId?: string;
  readonly platform?: string;
  readonly channel?: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly changesDir?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly prompt?: string;
  readonly grantId?: string;
  readonly scopeId?: string;
  readonly purpose?: string;
  readonly host?: string;
  readonly tools?: readonly string[];
}

export interface SendTopicMessageResult {
  readonly topicId: string;
  readonly turnId: string;
  readonly status: 'started' | 'joined' | 'queued' | 'deduplicated';
  readonly source?: TopicTurnSource;
  readonly agentId?: string;
  readonly deduplicated: boolean;
}

export interface OpenWorkSessionResult {
  readonly topic: TopicSummary;
  readonly created: boolean;
  readonly turn?: SendTopicMessageResult | TopicTurnRecord;
}

export interface SendTopicMessageParams {
  readonly operationId: string;
  readonly topicId: string;
  readonly text?: string;
  readonly instructions?: string;
  readonly inboundId?: string;
  readonly agentId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly queue?: boolean;
  readonly changesDir?: string;
  readonly grantId?: string;
  readonly scopeId?: string;
  readonly purpose?: string;
}

export interface GetTopicParams {
  readonly topicId?: string;
  readonly key?: string;
}

export interface GetTopicResult {
  readonly topic: TopicSummary;
  readonly latestTurn?: TopicTurnRecord;
  readonly pendingInbound: readonly TopicInboundMessage[];
}

export interface ListTopicsParams {
  readonly role?: ManagedTopicRole;
  readonly parentTopicId?: string;
  readonly includeOrdinary?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ListTopicsResult {
  readonly topics: readonly TopicSummary[];
  readonly nextCursor?: string;
}

export type TopicFullReplyStatus = 'complete' | 'empty' | 'truncated' | 'unavailable';

export interface GetTopicTurnParams {
  readonly topicId: string;
  readonly turnId?: string;
  readonly turnSeq?: number;
  readonly includeFullReply?: boolean;
}

export interface GetTopicTurnResult {
  readonly turn?: TopicTurnRecord;
  readonly fullReplyStatus?: TopicFullReplyStatus;
  readonly fullReply?: string;
}

export interface CloseTopicParams {
  readonly operationId: string;
  readonly topicId: string;
}

export interface CloseTopicResult {
  readonly topicId: string;
  readonly closed: boolean;
}

export interface SetTopicToolsParams {
  readonly operationId: string;
  readonly topicId: string;
  readonly tools: readonly string[];
}

export interface SetTopicToolsResult {
  readonly topicId: string;
  readonly tools: readonly string[];
}

export interface TopicRpcCaller {
  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<TResult>;
}

function toRecord(obj: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function ensureTopic(
  caller: TopicRpcCaller,
  params: EnsureTopicParams,
  options?: RequestOptions
): Promise<EnsureTopicResult> {
  return caller.request<EnsureTopicResult>(TOPICS_METHODS.ensure, toRecord(params), options);
}

export function openWorkSession(
  caller: TopicRpcCaller,
  params: OpenWorkSessionParams,
  options?: RequestOptions
): Promise<OpenWorkSessionResult> {
  return caller.request<OpenWorkSessionResult>(TOPICS_METHODS.open, toRecord(params), options);
}

export function sendTopicMessage(
  caller: TopicRpcCaller,
  params: SendTopicMessageParams,
  options?: RequestOptions
): Promise<SendTopicMessageResult> {
  return caller.request<SendTopicMessageResult>(TOPICS_METHODS.send, toRecord(params), options);
}

export function getTopic(
  caller: TopicRpcCaller,
  params: GetTopicParams,
  options?: RequestOptions
): Promise<GetTopicResult> {
  return caller.request<GetTopicResult>(TOPICS_METHODS.get, toRecord(params), options);
}

export function listTopics(
  caller: TopicRpcCaller,
  params: ListTopicsParams = {},
  options?: RequestOptions
): Promise<ListTopicsResult> {
  return caller.request<ListTopicsResult>(TOPICS_METHODS.list, toRecord(params), options);
}

export function getTopicTurn(
  caller: TopicRpcCaller,
  params: GetTopicTurnParams,
  options?: RequestOptions
): Promise<GetTopicTurnResult> {
  return caller.request<GetTopicTurnResult>(TOPICS_METHODS.getTurn, toRecord(params), options);
}

export function closeTopic(
  caller: TopicRpcCaller,
  params: CloseTopicParams,
  options?: RequestOptions
): Promise<CloseTopicResult> {
  return caller.request<CloseTopicResult>(TOPICS_METHODS.close, toRecord(params), options);
}

export function setTopicTools(
  caller: TopicRpcCaller,
  params: SetTopicToolsParams,
  options?: RequestOptions
): Promise<SetTopicToolsResult> {
  return caller.request<SetTopicToolsResult>(TOPICS_METHODS.setTools, toRecord(params), options);
}

export interface ControlTopicParams {
  readonly operationId: string;
  readonly topicId: string;
  readonly action: TopicControlAction;
  readonly reason?: string;
}

export interface ControlTopicResult {
  readonly topic: TopicSummary;
  readonly changed: boolean;
  readonly stopped: boolean;
  readonly discarded: number;
  readonly backgroundStopped: boolean;
}

export interface PauseAllTopicsParams {
  readonly operationId: string;
  readonly reason?: string;
}

export interface PauseAllTopicsResult {
  readonly pluginId: string;
  readonly pausedAll: boolean;
  readonly pausedBy?: TopicControlActor;
  readonly changed: boolean;
  readonly affectedTopics: number;
  readonly stoppedTopics: number;
  readonly discardedQueued: number;
  readonly backgroundStopped: number;
}

export interface ResetTopicSessionParams {
  readonly operationId: string;
  readonly topicId: string;
  readonly agentId?: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly reason?: string;
}

export interface ResetTopicSessionResult {
  readonly topic: TopicSummary;
  readonly generation: number;
  readonly sessionId?: string;
}

export function controlTopic(
  caller: TopicRpcCaller,
  params: ControlTopicParams,
  options?: RequestOptions
): Promise<ControlTopicResult> {
  return caller.request<ControlTopicResult>(TOPICS_METHODS.control, toRecord(params), options);
}

export function pauseAllTopics(
  caller: TopicRpcCaller,
  params: PauseAllTopicsParams,
  options?: RequestOptions
): Promise<PauseAllTopicsResult> {
  return caller.request<PauseAllTopicsResult>(TOPICS_METHODS.pauseAll, toRecord(params), options);
}

export function resumeAllTopics(
  caller: TopicRpcCaller,
  params: PauseAllTopicsParams,
  options?: RequestOptions
): Promise<PauseAllTopicsResult> {
  return caller.request<PauseAllTopicsResult>(TOPICS_METHODS.resumeAll, toRecord(params), options);
}

export function resetTopicSession(
  caller: TopicRpcCaller,
  params: ResetTopicSessionParams,
  options?: RequestOptions
): Promise<ResetTopicSessionResult> {
  return caller.request<ResetTopicSessionResult>(TOPICS_METHODS.reset, toRecord(params), options);
}

export interface SetTopicVisibilityParams {
  readonly operationId: string;
  readonly topicId: string;
  readonly visibility: TopicVisibility;
  readonly reason?: string;
}

export interface SetTopicVisibilityResult {
  readonly topicId: string;
  readonly visibility: TopicVisibility;
  readonly changed: boolean;
}

export interface TopicVisibilityChangedEvent {
  readonly topicId: string;
  readonly visibility: TopicVisibility;
  readonly actor: TopicControlActor;
  readonly reason?: string;
  readonly at: number;
}

export function setTopicVisibility(
  caller: TopicRpcCaller,
  params: SetTopicVisibilityParams,
  options?: RequestOptions
): Promise<SetTopicVisibilityResult> {
  return caller.request<SetTopicVisibilityResult>(TOPICS_METHODS.setVisibility, toRecord(params), options);
}

/** How a topic's status is coloured: `warn` is one that waits for the person. Left out, it is plain. */
export type TopicStatusTone = 'warn';

export interface TopicStatus {
  readonly text: LocalizedText;
  readonly tooltip?: LocalizedText;
  readonly tone?: TopicStatusTone;
}

export interface SetTopicStatusParams {
  readonly topicId: string;
  readonly text?: LocalizedText | null;
  readonly tooltip?: LocalizedText | null;
  readonly tone?: TopicStatusTone | null;
}

export interface SetTopicStatusResult {
  readonly topicId: string;
  readonly status?: TopicStatus;
  readonly changed: boolean;
}

export function setTopicStatus(
  caller: TopicRpcCaller,
  params: SetTopicStatusParams,
  options?: RequestOptions
): Promise<SetTopicStatusResult> {
  return caller.request<SetTopicStatusResult>(TOPICS_METHODS.setStatus, toRecord(params), options);
}

export interface CreateOrdinaryTopicParams {
  readonly operationId?: string;
  readonly agentId?: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly project?: string;
  readonly platform?: string;
  readonly channel?: string;
  readonly under?: string;
  readonly title?: string;
  readonly task?: string;
  readonly source?: string;
  readonly workId?: string;
  readonly model?: string;
  readonly effort?: string;
}

export interface CreateOrdinaryTopicResult {
  readonly topicId: string;
  readonly conversationKey: string;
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

export interface ReadTopicMessagesParams {
  readonly topicId: string;
  readonly sinceMessageId?: number;
  readonly limit?: number;
  readonly includeTools?: boolean;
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

export interface TopicLatestTurnSummary {
  readonly turnSeq: number;
  readonly agent: string;
  readonly outcome?: string;
  readonly detail?: string;
  readonly endedAt?: number;
}

export interface ReadTopicMessagesResult {
  readonly topicId: string;
  readonly conversationKey: string;
  readonly link: string;
  readonly agentId: string;
  readonly host?: string;
  readonly cwd: string;
  readonly title?: string;
  readonly busy: boolean;
  readonly backgroundTasks?: number;
  readonly waitingForHuman: boolean;
  readonly latestTurn?: TopicLatestTurnSummary;
  readonly messages: readonly TopicMessageItem[];
  readonly nextMessageId: number;
  readonly hasMore: boolean;
}

export interface DeliverTopicMessageParams {
  readonly operationId?: string;
  readonly topicId: string;
  readonly text: LocalizedText;
  /** What the topic's page shows in place of `text`; the agent is given `text`. */
  readonly display?: LocalizedText;
  readonly source: string;
  readonly sourceTopicId?: string;
  readonly workId?: string;
  readonly noticeOnly?: boolean;
  readonly urgent?: boolean;
  readonly notifyTitle?: string;
}

export interface DeliverTopicMessageResult {
  readonly topicId: string;
  readonly conversationKey: string;
  readonly status: 'started' | 'queued' | 'posted';
  readonly source: string;
  readonly workId?: string;
  readonly deduplicated: boolean;
  readonly pushStatus?: 'sent' | 'unavailable';
}

export function createOrdinaryTopic(
  caller: TopicRpcCaller,
  params: CreateOrdinaryTopicParams,
  options?: RequestOptions
): Promise<CreateOrdinaryTopicResult> {
  return caller.request<CreateOrdinaryTopicResult>(TOPICS_METHODS.createOrdinary, toRecord(params), options);
}

export function readTopicMessages(
  caller: TopicRpcCaller,
  params: ReadTopicMessagesParams,
  options?: RequestOptions
): Promise<ReadTopicMessagesResult> {
  return caller.request<ReadTopicMessagesResult>(TOPICS_METHODS.readMessages, toRecord(params), options);
}

export function deliverTopicMessage(
  caller: TopicRpcCaller,
  params: DeliverTopicMessageParams,
  options?: RequestOptions
): Promise<DeliverTopicMessageResult> {
  return caller.request<DeliverTopicMessageResult>(TOPICS_METHODS.deliver, toRecord(params), options);
}

export interface GetHumanPresenceParams {
  readonly offlineThresholdMs?: number;
}

export interface HumanPresenceSnapshot {
  readonly known: boolean;
  readonly offline: boolean;
  readonly lastActivityAt?: number;
  readonly idleMs?: number;
  readonly lastSource?: string;
  readonly lastPlatform?: string;
  readonly serverNow: number;
}

export interface HumanActivityEvent {
  readonly source: string;
  readonly platform?: string;
  readonly actorId?: string;
  readonly at: number;
}

export interface ListPendingPermissionsParams {
  readonly topicId?: string;
}

export interface PendingPermissionView {
  readonly requestId: string;
  readonly topicId: string;
  readonly agentId: string;
  readonly summary: string;
  readonly options: readonly TopicPermissionOption[];
  readonly askedAt: number;
  readonly expiresAt: number;
  readonly isWorkSession: boolean;
  readonly ownerPluginId?: string;
  readonly controlStatus?: TopicControlStatus;
}

export interface ListPendingPermissionsResult {
  readonly permissions: readonly PendingPermissionView[];
}

export type PermissionProxyScope = 'work_sessions' | 'agents' | 'all_except';

export interface PermissionProxyPolicy {
  readonly enabled: boolean;
  readonly scope: PermissionProxyScope;
  readonly allowedAgents: readonly string[];
  readonly excludedAgents: readonly string[];
  readonly offlineThresholdMs: number;
}

export type PermissionDecisionMode = 'duty_proxy' | 'chat_user';

export interface DecidePermissionParams {
  readonly operationId?: string;
  readonly requestId: string;
  readonly mode: PermissionDecisionMode;
  readonly decision: 'select' | 'escalate';
  readonly optionId?: string;
  readonly reason: string;
  readonly sessionCallToken?: string;
  readonly callerTopicId?: string;
  readonly expectedTopicId?: string;
  readonly expectedAgentId?: string;
  readonly policy?: PermissionProxyPolicy;
}

export interface PermissionAuditEntry {
  readonly auditId: string;
  readonly requestId: string;
  readonly topicId: string;
  readonly agentId: string;
  readonly mode: string;
  readonly decision: string;
  readonly optionId?: string;
  readonly allows?: boolean;
  readonly decider: string;
  readonly executor: string;
  readonly reason: string;
  readonly outcome: string;
  readonly at: number;
}

export interface DecidePermissionResult {
  readonly ok: boolean;
  readonly requestId: string;
  readonly outcome?: 'settled' | 'escalated';
  readonly optionId?: string;
  readonly allows?: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly audit?: PermissionAuditEntry;
}

export function getHumanPresence(
  caller: TopicRpcCaller,
  params: GetHumanPresenceParams = {},
  options?: RequestOptions
): Promise<HumanPresenceSnapshot> {
  return caller.request<HumanPresenceSnapshot>(TOPICS_METHODS.presence, toRecord(params), options);
}

export function listPendingPermissions(
  caller: TopicRpcCaller,
  params: ListPendingPermissionsParams = {},
  options?: RequestOptions
): Promise<ListPendingPermissionsResult> {
  return caller.request<ListPendingPermissionsResult>(TOPICS_METHODS.permissions, toRecord(params), options);
}

export function decidePermission(
  caller: TopicRpcCaller,
  params: DecidePermissionParams,
  options?: RequestOptions
): Promise<DecidePermissionResult> {
  return caller.request<DecidePermissionResult>(TOPICS_METHODS.permissionDecide, toRecord(params), options);
}

export interface StopTopicParams {
  readonly operationId: string;
  readonly topicId: string;
  readonly reason?: string;
  readonly sessionCallToken?: string;
  readonly cardActionToken?: string;
}

export interface StopTopicResult {
  readonly topicId: string;
  readonly conversationKey: string;
  readonly status: 'stopped' | 'idle';
  readonly stopped: boolean;
  readonly outcome: string;
  readonly actor: string;
  readonly stoppedAt: number;
  readonly subAgentsStopped?: number;
  readonly sideQuestionsStopped?: number;
}

export function stopTopic(
  caller: TopicRpcCaller,
  params: StopTopicParams,
  options?: RequestOptions
): Promise<StopTopicResult> {
  return caller.request<StopTopicResult>(TOPICS_STOP_METHODS.stop, toRecord(params), options);
}
