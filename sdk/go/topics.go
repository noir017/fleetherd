package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
)

const (
	// CapabilityTopicsManage is the capability required for managed topics and work sessions.
	CapabilityTopicsManage = "topics.manage"
	// CapabilityTopicsStop is the separate capability required to stop an ordinary topic's active turn.
	CapabilityTopicsStop = "topics.stop"
	// EventSourceGatewayTopics is the event source for managed topic and turn lifecycle events.
	EventSourceGatewayTopics = "gateway.topics"

	MethodTopicsEnsure  = "topics.ensure"
	MethodTopicsOpen    = "topics.open"
	MethodTopicsSend    = "topics.send"
	MethodTopicsGet     = "topics.get"
	MethodTopicsList    = "topics.list"
	MethodTopicsGetTurn = "topics.turn"
	MethodTopicsClose   = "topics.close"
	MethodTopicsSetTools = "topics.set-tools"
	MethodTopicsControl   = "topics.control"
	MethodTopicsPauseAll  = "topics.pause-all"
	MethodTopicsResumeAll = "topics.resume-all"
	MethodTopicsReset     = "topics.reset"
	MethodTopicsSetVisibility = "topics.set-visibility"
	MethodTopicsSetStatus     = "topics.set-status"
	MethodTopicsCreateOrdinary = "topics.create-ordinary"
	MethodTopicsReadMessages   = "topics.read-messages"
	MethodTopicsDeliver        = "topics.deliver"
	MethodTopicsPresence       = "topics.presence"
	MethodTopicsPermissions    = "topics.permissions"
	MethodTopicsPermissionDecide = "topics.permission-decide"
	MethodTopicsStop           = "topics.stop"

	EventTopicInbound     = "topic.inbound"
	EventTopicOpened      = "topic.opened"
	EventTopicTurnStarted = "topic.turn.started"
	EventTopicTurnEnded   = "topic.turn.ended"
	EventTopicClosed      = "topic.closed"
	EventTopicControlChanged = "topic.control.changed"
	EventTopicSessionReset   = "topic.session.reset"
	EventTopicVisibilityChanged  = "topic.visibility.changed"
	EventTopicPermissionWaiting  = "topic.permission.waiting"
	EventTopicPermissionResolved = "topic.permission.resolved"
	EventHumanActivity           = "human.activity"
)

// ManagedTopicRole distinguishes a plugin's primary topic from its work sessions.
type ManagedTopicRole string

const (
	ManagedTopicRolePrimary ManagedTopicRole = "primary"
	ManagedTopicRoleWork    ManagedTopicRole = "work"
)

// TopicTurnStatus describes the lifecycle state of a turn in a managed topic.
type TopicTurnStatus string

const (
	TopicTurnStatusRunning TopicTurnStatus = "running"
	TopicTurnStatusDone    TopicTurnStatus = "done"
	TopicTurnStatusFailed  TopicTurnStatus = "failed"
	TopicTurnStatusStopped TopicTurnStatus = "stopped"
)


// TopicPermissionOutcome describes how a human tool-permission prompt settled.
type TopicPermissionOutcome string

const (
	TopicPermissionOutcomeApproved    TopicPermissionOutcome = "approved"
	TopicPermissionOutcomeDenied      TopicPermissionOutcome = "denied"
	TopicPermissionOutcomeTimeout     TopicPermissionOutcome = "timeout"
	TopicPermissionOutcomeCancelled   TopicPermissionOutcome = "cancelled"
	TopicPermissionOutcomeUnavailable TopicPermissionOutcome = "unavailable"
)

// TopicPermissionScope describes whether an approval applies once or for subsequent matching calls.
type TopicPermissionScope string

const (
	TopicPermissionScopeOnce   TopicPermissionScope = "once"
	TopicPermissionScopeAlways TopicPermissionScope = "always"
)

// TopicPermissionOption describes one selectable option on a pending permission request.
type TopicPermissionOption struct {
	OptionID string `json:"optionId"`
	Label    string `json:"label"`
	Allows   bool   `json:"allows"`
	Always   bool   `json:"always"`
}

// TopicPermissionPending is the read-only payload emitted when a managed topic waits for human permission.
type TopicPermissionPending struct {
	RequestID string                  `json:"requestId"`
	TopicID   string                  `json:"topicId"`
	TurnID    string                  `json:"turnId,omitempty"`
	AgentID   string                  `json:"agentId"`
	Summary   string                  `json:"summary"`
	AskedAt   int64                   `json:"askedAt"`
	ExpiresAt int64                   `json:"expiresAt,omitempty"`
	Ordinary  bool                    `json:"ordinary,omitempty"`
	Options   []TopicPermissionOption `json:"options,omitempty"`
}

// TopicPermissionResolution is the read-only payload emitted when a pending permission prompt settles.
type TopicPermissionResolution struct {
	RequestID  string                 `json:"requestId"`
	TopicID    string                 `json:"topicId"`
	TurnID     string                 `json:"turnId,omitempty"`
	AgentID    string                 `json:"agentId"`
	Summary    string                 `json:"summary"`
	Outcome    TopicPermissionOutcome `json:"outcome"`
	Scope      TopicPermissionScope   `json:"scope,omitempty"`
	AskedAt    int64                  `json:"askedAt"`
	ResolvedAt int64                  `json:"resolvedAt"`
	WaitedMs   int64                  `json:"waitedMs,omitempty"`
	Reason     string                 `json:"reason,omitempty"`
}

// TopicSummary describes a plugin-owned managed topic or work session.
type TopicSummary struct {
	TopicID       string           `json:"topicId"`
	Key           string           `json:"key"`
	Role          ManagedTopicRole `json:"role"`
	PluginID      string           `json:"pluginId"`
	AgentID       string           `json:"agentId"`
	Ordinary      bool             `json:"ordinary,omitempty"`
	Platform      string           `json:"platform,omitempty"`
	Channel       string           `json:"channel,omitempty"`
	Thread        string           `json:"thread,omitempty"`
	ParentTopicID string           `json:"parentTopicId,omitempty"`
	Title         string           `json:"title,omitempty"`
	Cwd           string           `json:"cwd,omitempty"`
	ChangesDir    string           `json:"changesDir,omitempty"`
	Model         string           `json:"model,omitempty"`
	Effort        string           `json:"effort,omitempty"`
	Tools         []string         `json:"tools,omitempty"`
	Pinned        bool             `json:"pinned,omitempty"`
	Visibility    TopicVisibility  `json:"visibility,omitempty"`
	Status        *TopicStatus     `json:"status,omitempty"`
	Busy          bool             `json:"busy"`
	// BackgroundTasks counts what will bring the agent back by itself between its turns: commands, watchers and sub-agents it
	// left running, and its answer to one that has just ended. nil when the gateway cannot tell: the agent does not say.
	BackgroundTasks *int `json:"backgroundTasks,omitempty"`
	// Broken says why nobody works in the topic (TopicBroken...), "" when it is whole. Opening it again under its key,
	// or ensuring it, makes it whole in its place; until then a message to it is refused with reason "topic_broken".
	Broken string `json:"broken,omitempty"`
	ControlStatus TopicControlStatus `json:"controlStatus,omitempty"`
	PausedBy      TopicControlActor  `json:"pausedBy,omitempty"`
	PausedAll     bool               `json:"pausedAll,omitempty"`
	Generation    int                `json:"generation,omitempty"`
	CreatedAt     int64            `json:"createdAt"`
	PendingPermission *TopicPermissionPending `json:"pendingPermission,omitempty"`
	ReconnectStalls   int                     `json:"reconnectStalls,omitempty"`
}

const (
	// TopicBrokenNoDirectory: the gateway has no directory on record for the topic.
	TopicBrokenNoDirectory = "no_directory"
	// TopicBrokenNoAgent: the topic's agent is no longer configured.
	TopicBrokenNoAgent = "no_agent"
)

// TopicInboundMessage is an inbound user message recorded on a managed primary topic.
type TopicInboundMessage struct {
	InboundID string `json:"inboundId"`
	TopicID   string `json:"topicId"`
	Text      string `json:"text"`
	Sender    string `json:"sender"`
	Platform  string `json:"platform"`
	Channel   string `json:"channel"`
	Thread    string `json:"thread,omitempty"`
	MessageID string `json:"messageId"`
	At        int64  `json:"at"`
	Consumed  bool   `json:"consumed"`
	Source    string `json:"source"`
}

// TopicTurnTokenCount reports billed token counts for a turn.
type TopicTurnTokenCount struct {
	Total      int `json:"total"`
	Input      int `json:"input"`
	CacheRead  int `json:"cacheRead"`
	CacheWrite int `json:"cacheWrite"`
	Output     int `json:"output"`
}

// TopicTurnMoney reports monetary cost in a currency code.
type TopicTurnMoney struct {
	Amount   float64 `json:"amount"`
	Currency string  `json:"currency"`
}

// TopicTurnUsage reports read-only token, cost, and subagent usage for a turn.
type TopicTurnUsage struct {
	Tokens      *TopicTurnTokenCount `json:"tokens,omitempty"`
	TokensShort bool                 `json:"tokensShort,omitempty"`
	SessionCost *TopicTurnMoney      `json:"sessionCost,omitempty"`
	Subagents   int                  `json:"subagents"`
	Unseen      *int64               `json:"unseen,omitempty"`
}

// TopicTurnRecord describes a tracked turn and its outcome/reply.
type TopicTurnRecord struct {
	TurnID        string          `json:"turnId"`
	TopicID       string          `json:"topicId"`
	AgentID       string          `json:"agentId"`
	Source        string          `json:"source"`
	Status        TopicTurnStatus `json:"status"`
	StartedAt     int64           `json:"startedAt"`
	EndedAt       int64           `json:"endedAt,omitempty"`
	Reply         string          `json:"reply,omitempty"`
	Error         string          `json:"error,omitempty"`
	FailureReason string          `json:"failureReason,omitempty"`
	Refused       string          `json:"refused,omitempty"`
	TurnSeq       int             `json:"turnSeq,omitempty"`
	Usage         *TopicTurnUsage `json:"usage,omitempty"`
	// BackgroundTasks is TopicSummary.BackgroundTasks as the turn ended.
	BackgroundTasks *int `json:"backgroundTasks,omitempty"`
}

type EnsureTopicParams struct {
	OperationID string           `json:"operationId"`
	Key         string           `json:"key"`
	Role        ManagedTopicRole `json:"role,omitempty"`
	AgentID     string           `json:"agentId"`
	Platform    string           `json:"platform,omitempty"`
	Channel     string           `json:"channel,omitempty"`
	Title       string           `json:"title,omitempty"`
	Cwd         string           `json:"cwd,omitempty"`
	ChangesDir  string           `json:"changesDir,omitempty"`
	Model       string           `json:"model,omitempty"`
	Effort      string           `json:"effort,omitempty"`
	Tools       []string         `json:"tools,omitempty"`
	ScopeID     string           `json:"scopeId,omitempty"`
	Pinned      *bool            `json:"pinned,omitempty"`
}

type EnsureTopicResult struct {
	Topic   TopicSummary `json:"topic"`
	Created bool         `json:"created"`
}

type OpenWorkSessionParams struct {
	OperationID   string `json:"operationId"`
	Key           string `json:"key"`
	AgentID       string `json:"agentId"`
	ParentTopicID string `json:"parentTopicId,omitempty"`
	Platform      string `json:"platform,omitempty"`
	Channel       string `json:"channel,omitempty"`
	Title         string `json:"title,omitempty"`
	Cwd           string `json:"cwd,omitempty"`
	ChangesDir    string `json:"changesDir,omitempty"`
	Model         string `json:"model,omitempty"`
	Effort        string `json:"effort,omitempty"`
	Prompt        string `json:"prompt,omitempty"`
	GrantID       string   `json:"grantId,omitempty"`
	ScopeID       string   `json:"scopeId,omitempty"`
	Purpose       string   `json:"purpose,omitempty"`
	Host          string   `json:"host,omitempty"`
	Tools         []string `json:"tools,omitempty"`
}

type SendTopicMessageResult struct {
	TopicID      string `json:"topicId"`
	TurnID       string `json:"turnId"`
	Status       string `json:"status"`
	Source       string `json:"source,omitempty"`
	AgentID      string `json:"agentId,omitempty"`
	Deduplicated bool   `json:"deduplicated"`
}

type OpenWorkSessionResult struct {
	Topic   TopicSummary    `json:"topic"`
	Created bool            `json:"created"`
	Turn    json.RawMessage `json:"turn,omitempty"`
}

type SendTopicMessageParams struct {
	OperationID string `json:"operationId"`
	TopicID     string `json:"topicId"`
	Text        string `json:"text,omitempty"`
	Instructions string `json:"instructions,omitempty"`
	InboundID   string `json:"inboundId,omitempty"`
	AgentID     string `json:"agentId,omitempty"`
	Model       string `json:"model,omitempty"`
	Effort      string `json:"effort,omitempty"`
	Queue       bool   `json:"queue,omitempty"`
	ChangesDir  string `json:"changesDir,omitempty"`
	GrantID     string `json:"grantId,omitempty"`
	ScopeID     string `json:"scopeId,omitempty"`
	Purpose     string `json:"purpose,omitempty"`
}

type GetTopicParams struct {
	TopicID string `json:"topicId,omitempty"`
	Key     string `json:"key,omitempty"`
}

type GetTopicResult struct {
	Topic          TopicSummary          `json:"topic"`
	LatestTurn     *TopicTurnRecord      `json:"latestTurn,omitempty"`
	PendingInbound []TopicInboundMessage `json:"pendingInbound"`
}

type ListTopicsParams struct {
	Role            ManagedTopicRole `json:"role,omitempty"`
	ParentTopicID   string           `json:"parentTopicId,omitempty"`
	IncludeOrdinary bool             `json:"includeOrdinary,omitempty"`
	Limit           int              `json:"limit,omitempty"`
	Cursor          string           `json:"cursor,omitempty"`
}

type ListTopicsResult struct {
	Topics     []TopicSummary `json:"topics"`
	NextCursor string         `json:"nextCursor,omitempty"`
}

// TopicFullReplyStatus distinguishes full-reply read outcomes when IncludeFullReply is set.
type TopicFullReplyStatus string

const (
	TopicFullReplyStatusComplete    TopicFullReplyStatus = "complete"
	TopicFullReplyStatusEmpty       TopicFullReplyStatus = "empty"
	TopicFullReplyStatusTruncated   TopicFullReplyStatus = "truncated"
	TopicFullReplyStatusUnavailable TopicFullReplyStatus = "unavailable"
)

type GetTopicTurnParams struct {
	TopicID          string `json:"topicId"`
	TurnID           string `json:"turnId,omitempty"`
	TurnSeq          *int   `json:"turnSeq,omitempty"`
	IncludeFullReply bool   `json:"includeFullReply,omitempty"`
}

type GetTopicTurnResult struct {
	Turn            *TopicTurnRecord     `json:"turn,omitempty"`
	FullReplyStatus TopicFullReplyStatus `json:"fullReplyStatus,omitempty"`
	FullReply       *string              `json:"fullReply,omitempty"`
}

type CloseTopicParams struct {
	OperationID string `json:"operationId"`
	TopicID     string `json:"topicId"`
}

type CloseTopicResult struct {
	TopicID string `json:"topicId"`
	Closed  bool   `json:"closed"`
}

type SetTopicToolsParams struct {
	OperationID string   `json:"operationId"`
	TopicID     string   `json:"topicId"`
	Tools       []string `json:"tools"`
}

type SetTopicToolsResult struct {
	TopicID string   `json:"topicId"`
	Tools   []string `json:"tools"`
}

func callTopicRPC[T any](p *Plugin, ctx context.Context, method string, params any, opts ...CallOptions) (T, error) {
	var zero T
	raw, err := p.Call(ctx, method, params, opts...)
	if err != nil {
		return zero, err
	}
	var out T
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, fmt.Errorf("decode %s result: %w", method, err)
	}
	return out, nil
}

// EnsureTopic creates or reclaims a managed primary topic owned by this plugin.
func (p *Plugin) EnsureTopic(ctx context.Context, params EnsureTopicParams, opts ...CallOptions) (EnsureTopicResult, error) {
	return callTopicRPC[EnsureTopicResult](p, ctx, MethodTopicsEnsure, params, opts...)
}

// OpenWorkSession opens (or reclaims by key) a work session owned by this plugin.
func (p *Plugin) OpenWorkSession(ctx context.Context, params OpenWorkSessionParams, opts ...CallOptions) (OpenWorkSessionResult, error) {
	return callTopicRPC[OpenWorkSessionResult](p, ctx, MethodTopicsOpen, params, opts...)
}

// SendTopicMessage dispatches a turn into an owned managed topic.
func (p *Plugin) SendTopicMessage(ctx context.Context, params SendTopicMessageParams, opts ...CallOptions) (SendTopicMessageResult, error) {
	return callTopicRPC[SendTopicMessageResult](p, ctx, MethodTopicsSend, params, opts...)
}

// GetTopic fetches metadata, latest turn, and pending inbound messages for an owned topic.
func (p *Plugin) GetTopic(ctx context.Context, params GetTopicParams, opts ...CallOptions) (GetTopicResult, error) {
	return callTopicRPC[GetTopicResult](p, ctx, MethodTopicsGet, params, opts...)
}

// ListTopics lists managed topics owned by this plugin.
func (p *Plugin) ListTopics(ctx context.Context, params ListTopicsParams, opts ...CallOptions) (ListTopicsResult, error) {
	return callTopicRPC[ListTopicsResult](p, ctx, MethodTopicsList, params, opts...)
}

// GetTopicTurn fetches a specific turn's status and reply (or the latest turn when TurnID is empty).
func (p *Plugin) GetTopicTurn(ctx context.Context, params GetTopicTurnParams, opts ...CallOptions) (GetTopicTurnResult, error) {
	return callTopicRPC[GetTopicTurnResult](p, ctx, MethodTopicsGetTurn, params, opts...)
}

// CloseTopic releases runtime resources of an owned work session while preserving history.
func (p *Plugin) CloseTopic(ctx context.Context, params CloseTopicParams, opts ...CallOptions) (CloseTopicResult, error) {
	return callTopicRPC[CloseTopicResult](p, ctx, MethodTopicsClose, params, opts...)
}

// SetTopicTools replaces the bound session tool list for an owned managed topic (empty slice revokes all).
func (p *Plugin) SetTopicTools(ctx context.Context, params SetTopicToolsParams, opts ...CallOptions) (SetTopicToolsResult, error) {
	if params.Tools == nil {
		params.Tools = []string{}
	}
	return callTopicRPC[SetTopicToolsResult](p, ctx, MethodTopicsSetTools, params, opts...)
}

// TopicControlStatus describes the per-session control state of a managed topic.
type TopicControlStatus string

const (
	TopicControlStatusActive     TopicControlStatus = "active"
	TopicControlStatusPaused     TopicControlStatus = "paused"
	TopicControlStatusTakenOver  TopicControlStatus = "taken_over"
	TopicControlStatusTerminated TopicControlStatus = "terminated"
)

// TopicControlAction identifies a control transition requested on a managed topic.
type TopicControlAction string

const (
	TopicControlActionPause     TopicControlAction = "pause"
	TopicControlActionResume    TopicControlAction = "resume"
	TopicControlActionTakeover  TopicControlAction = "takeover"
	TopicControlActionHandback  TopicControlAction = "handback"
	TopicControlActionTerminate TopicControlAction = "terminate"
)

// TopicControlActor distinguishes human actions from plugin actions.
type TopicControlActor string

const (
	TopicControlActorHuman  TopicControlActor = "human"
	TopicControlActorPlugin TopicControlActor = "plugin"
)

type ControlTopicParams struct {
	OperationID string             `json:"operationId"`
	TopicID     string             `json:"topicId"`
	Action      TopicControlAction `json:"action"`
	Reason      string             `json:"reason,omitempty"`
}

type ControlTopicResult struct {
	Topic             TopicSummary `json:"topic"`
	Changed           bool         `json:"changed"`
	Stopped           bool         `json:"stopped"`
	Discarded         int          `json:"discarded"`
	BackgroundStopped bool         `json:"backgroundStopped"`
}

type PauseAllTopicsParams struct {
	OperationID string `json:"operationId"`
	Reason      string `json:"reason,omitempty"`
}

type PauseAllTopicsResult struct {
	PluginID          string            `json:"pluginId"`
	PausedAll         bool              `json:"pausedAll"`
	PausedBy          TopicControlActor `json:"pausedBy,omitempty"`
	Changed           bool              `json:"changed"`
	AffectedTopics    int               `json:"affectedTopics"`
	StoppedTopics     int               `json:"stoppedTopics"`
	DiscardedQueued   int               `json:"discardedQueued"`
	BackgroundStopped int               `json:"backgroundStopped"`
}

type ResetTopicSessionParams struct {
	OperationID string `json:"operationId"`
	TopicID     string `json:"topicId"`
	AgentID     string `json:"agentId,omitempty"`
	Cwd         string `json:"cwd,omitempty"`
	Model       string `json:"model,omitempty"`
	Effort      string `json:"effort,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

type ResetTopicSessionResult struct {
	Topic      TopicSummary `json:"topic"`
	Generation int          `json:"generation"`
	SessionID  string       `json:"sessionId,omitempty"`
}

// ControlTopic applies a control transition (pause, resume, terminate) to an owned managed topic.
func (p *Plugin) ControlTopic(ctx context.Context, params ControlTopicParams, opts ...CallOptions) (ControlTopicResult, error) {
	return callTopicRPC[ControlTopicResult](p, ctx, MethodTopicsControl, params, opts...)
}

// PauseAllTopics pauses all automated execution across topics owned by this plugin.
func (p *Plugin) PauseAllTopics(ctx context.Context, params PauseAllTopicsParams, opts ...CallOptions) (PauseAllTopicsResult, error) {
	return callTopicRPC[PauseAllTopicsResult](p, ctx, MethodTopicsPauseAll, params, opts...)
}

// ResumeAllTopics lifts plugin-wide pause without overriding per-topic paused/taken_over/terminated states.
func (p *Plugin) ResumeAllTopics(ctx context.Context, params PauseAllTopicsParams, opts ...CallOptions) (PauseAllTopicsResult, error) {
	return callTopicRPC[PauseAllTopicsResult](p, ctx, MethodTopicsResumeAll, params, opts...)
}

// ResetTopicSession replaces the underlying harness session at a turn boundary while keeping topic identity.
func (p *Plugin) ResetTopicSession(ctx context.Context, params ResetTopicSessionParams, opts ...CallOptions) (ResetTopicSessionResult, error) {
	return callTopicRPC[ResetTopicSessionResult](p, ctx, MethodTopicsReset, params, opts...)
}

// TopicVisibility controls whether a managed work session is shown or collapsed in the sidebar.
type TopicVisibility string

const (
	TopicVisibilityVisible   TopicVisibility = "visible"
	TopicVisibilityCollapsed TopicVisibility = "collapsed"
)

type TopicFinishedSummary struct {
	Badge      string `json:"badge,omitempty"`
	Title      string `json:"title,omitempty"`
	FinishedAt int64  `json:"finishedAt,omitempty"`
}

type SetTopicVisibilityParams struct {
	OperationID string                `json:"operationId"`
	TopicID     string                `json:"topicId"`
	Visibility  TopicVisibility       `json:"visibility"`
	Reason      string                `json:"reason,omitempty"`
	Finished    *TopicFinishedSummary `json:"finished,omitempty"`
}

type SetTopicVisibilityResult struct {
	TopicID    string          `json:"topicId"`
	Visibility TopicVisibility `json:"visibility"`
	Changed    bool            `json:"changed"`
}

type TopicVisibilityChangedEvent struct {
	TopicID    string            `json:"topicId"`
	Visibility TopicVisibility   `json:"visibility"`
	Actor      TopicControlActor `json:"actor"`
	Reason     string            `json:"reason,omitempty"`
	At         int64             `json:"at"`
}

// SetTopicVisibility hides (collapses) or restores an owned managed work session in the sidebar.
func (p *Plugin) SetTopicVisibility(ctx context.Context, params SetTopicVisibilityParams, opts ...CallOptions) (SetTopicVisibilityResult, error) {
	return callTopicRPC[SetTopicVisibilityResult](p, ctx, MethodTopicsSetVisibility, params, opts...)
}

// TopicStatusTone says how a topic's status is coloured; empty is the plain one.
type TopicStatusTone string

// TopicStatusToneWarn marks a status that waits for the person.
const TopicStatusToneWarn TopicStatusTone = "warn"

// TopicStatus is a short plain-text sidebar status and optional hover tooltip set on a managed topic.
type TopicStatus struct {
	Text    LocalizedText   `json:"text"`
	Tooltip *LocalizedText  `json:"tooltip,omitempty"`
	Tone    TopicStatusTone `json:"tone,omitempty"`
}

// SetTopicStatusParams sets or clears a managed topic's short sidebar status.
// Omit Text (leave nil) to clear the status.
type SetTopicStatusParams struct {
	TopicID string          `json:"topicId"`
	Text    *LocalizedText  `json:"text,omitempty"`
	Tooltip *LocalizedText  `json:"tooltip,omitempty"`
	Tone    TopicStatusTone `json:"tone,omitempty"`
}

// SetTopicStatusResult is returned by topics.set-status.
type SetTopicStatusResult struct {
	TopicID string       `json:"topicId"`
	Status  *TopicStatus `json:"status,omitempty"`
	Changed bool         `json:"changed"`
}

// SetTopicStatus sets or clears a short plain-text status and optional hover tooltip on an owned topic.
func (p *Plugin) SetTopicStatus(ctx context.Context, params SetTopicStatusParams, opts ...CallOptions) (SetTopicStatusResult, error) {
	return callTopicRPC[SetTopicStatusResult](p, ctx, MethodTopicsSetStatus, params, opts...)
}

// CreateOrdinaryTopicParams creates a normal (non-managed) topic following manual topic creation rules.
type CreateOrdinaryTopicParams struct {
	OperationID string `json:"operationId,omitempty"`
	AgentID     string `json:"agentId,omitempty"`
	Host        string `json:"host,omitempty"`
	Cwd         string `json:"cwd,omitempty"`
	Project     string `json:"project,omitempty"`
	Platform    string `json:"platform,omitempty"`
	Channel     string `json:"channel,omitempty"`
	Under       string `json:"under,omitempty"`
	Title       string `json:"title,omitempty"`
	Task        string `json:"task,omitempty"`
	Source      string `json:"source,omitempty"`
	WorkID      string `json:"workId,omitempty"`
	Model       string `json:"model,omitempty"`
	Effort      string `json:"effort,omitempty"`
}

// CreateOrdinaryTopicResult describes a newly created (or deduplicated) ordinary topic.
type CreateOrdinaryTopicResult struct {
	TopicID         string `json:"topicId"`
	ConversationKey string `json:"conversationKey"`
	Platform        string `json:"platform"`
	Channel         string `json:"channel"`
	Thread          string `json:"thread,omitempty"`
	Link            string `json:"link"`
	AgentID         string `json:"agentId"`
	Host            string `json:"host,omitempty"`
	Cwd             string `json:"cwd"`
	Title           string `json:"title"`
	DeliveryStatus  string `json:"deliveryStatus,omitempty"`
	Deduplicated    bool   `json:"deduplicated"`
}

// ReadTopicMessagesParams reads a topic's live status and incremental messages after SinceMessageID.
type ReadTopicMessagesParams struct {
	TopicID        string `json:"topicId"`
	SinceMessageID int64  `json:"sinceMessageId,omitempty"`
	Limit          int    `json:"limit,omitempty"`
	IncludeTools   bool   `json:"includeTools,omitempty"`
	// FromStart forces sinceMessageId=0 to be serialized on the wire for oldest-first pagination.
	FromStart bool `json:"-"`
}

// TopicMessageItem is one verbatim message row returned by topics.read-messages.
type TopicMessageItem struct {
	ID      int64  `json:"id"`
	At      string `json:"at"`
	Role    string `json:"role"`
	Kind    string `json:"kind"`
	Text    string `json:"text"`
	Turn    *int   `json:"turn,omitempty"`
	Outcome string `json:"outcome,omitempty"`
	Agent   string `json:"agent,omitempty"`
}

// TopicLatestTurnSummary summarizes the most recent turn recorded in history.
type TopicLatestTurnSummary struct {
	TurnSeq int    `json:"turnSeq"`
	Agent   string `json:"agent"`
	Outcome string `json:"outcome,omitempty"`
	Detail  string `json:"detail,omitempty"`
	EndedAt int64  `json:"endedAt,omitempty"`
}

// ReadTopicMessagesResult returns topic status and incremental messages.
type ReadTopicMessagesResult struct {
	TopicID         string                  `json:"topicId"`
	ConversationKey string                  `json:"conversationKey"`
	Link            string                  `json:"link"`
	AgentID         string                  `json:"agentId"`
	Host            string                  `json:"host,omitempty"`
	Cwd             string                  `json:"cwd"`
	Title           string                  `json:"title,omitempty"`
	Busy            bool                    `json:"busy"`
	BackgroundTasks *int                    `json:"backgroundTasks,omitempty"`
	WaitingForHuman bool                    `json:"waitingForHuman"`
	LatestTurn      *TopicLatestTurnSummary `json:"latestTurn,omitempty"`
	Messages        []TopicMessageItem      `json:"messages"`
	NextMessageID   int64                   `json:"nextMessageId"`
	HasMore         bool                    `json:"hasMore"`
}

// DeliverTopicMessageParams delivers a queued cross-session message with explicit source attribution.
type DeliverTopicMessageParams struct {
	OperationID   string         `json:"operationId,omitempty"`
	TopicID       string         `json:"topicId"`
	Text          string         `json:"-"`
	LocalizedText *LocalizedText `json:"-"`
	// Display is what the topic's page shows in place of Text; the agent is given Text.
	Display       *LocalizedText `json:"display,omitempty"`
	Source        string         `json:"source"`
	SourceTopicID string         `json:"sourceTopicId,omitempty"`
	WorkID        string         `json:"workId,omitempty"`
	NoticeOnly    bool           `json:"noticeOnly,omitempty"`
	Urgent        bool           `json:"urgent,omitempty"`
	NotifyTitle   string         `json:"notifyTitle,omitempty"`
}

type deliverTopicMessageWire struct {
	OperationID   string        `json:"operationId,omitempty"`
	TopicID       string        `json:"topicId"`
	Text          LocalizedText `json:"text"`
	Display       *LocalizedText `json:"display,omitempty"`
	Source        string        `json:"source"`
	SourceTopicID string        `json:"sourceTopicId,omitempty"`
	WorkID        string        `json:"workId,omitempty"`
	NoticeOnly    bool          `json:"noticeOnly,omitempty"`
	Urgent        bool          `json:"urgent,omitempty"`
	NotifyTitle   string        `json:"notifyTitle,omitempty"`
}

func (p DeliverTopicMessageParams) MarshalJSON() ([]byte, error) {
	text := PlainText(p.Text)
	if p.LocalizedText != nil && !p.LocalizedText.IsEmpty() {
		text = *p.LocalizedText
	}
	return json.Marshal(deliverTopicMessageWire{
		OperationID:   p.OperationID,
		TopicID:       p.TopicID,
		Text:          text,
		Display:       p.Display,
		Source:        p.Source,
		SourceTopicID: p.SourceTopicID,
		WorkID:        p.WorkID,
		NoticeOnly:    p.NoticeOnly,
		Urgent:        p.Urgent,
		NotifyTitle:   p.NotifyTitle,
	})
}

func (p *DeliverTopicMessageParams) UnmarshalJSON(data []byte) error {
	var wire deliverTopicMessageWire
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	p.OperationID = wire.OperationID
	p.TopicID = wire.TopicID
	p.Display = wire.Display
	p.Source = wire.Source
	p.SourceTopicID = wire.SourceTopicID
	p.WorkID = wire.WorkID
	p.NoticeOnly = wire.NoticeOnly
	p.Urgent = wire.Urgent
	p.NotifyTitle = wire.NotifyTitle
	if len(wire.Text.Translations) > 0 {
		lt := wire.Text
		p.LocalizedText = &lt
		p.Text = lt.Default()
	} else {
		p.LocalizedText = nil
		p.Text = wire.Text.Plain
	}
	return nil
}

// DeliverTopicMessageResult reports how a cross-session delivery was scheduled.
type DeliverTopicMessageResult struct {
	TopicID         string `json:"topicId"`
	ConversationKey string `json:"conversationKey"`
	Status          string `json:"status"`
	Source          string `json:"source"`
	WorkID          string `json:"workId,omitempty"`
	Deduplicated    bool   `json:"deduplicated"`
	PushStatus      string `json:"pushStatus,omitempty"`
}

// CreateOrdinaryTopic opens a non-managed ordinary topic following manual topic creation defaults.
func (p *Plugin) CreateOrdinaryTopic(ctx context.Context, params CreateOrdinaryTopicParams, opts ...CallOptions) (CreateOrdinaryTopicResult, error) {
	return callTopicRPC[CreateOrdinaryTopicResult](p, ctx, MethodTopicsCreateOrdinary, params, opts...)
}

// ReadTopicMessages reads live status and incremental messages from any non-private topic.
func (p *Plugin) ReadTopicMessages(ctx context.Context, params ReadTopicMessagesParams, opts ...CallOptions) (ReadTopicMessagesResult, error) {
	if params.FromStart && params.SinceMessageID == 0 {
		wire := map[string]any{
			"topicId":        params.TopicID,
			"sinceMessageId": int64(0),
		}
		if params.Limit > 0 {
			wire["limit"] = params.Limit
		}
		if params.IncludeTools {
			wire["includeTools"] = true
		}
		return callTopicRPC[ReadTopicMessagesResult](p, ctx, MethodTopicsReadMessages, wire, opts...)
	}
	return callTopicRPC[ReadTopicMessagesResult](p, ctx, MethodTopicsReadMessages, params, opts...)
}

// DeliverTopicMessage delivers a queued cross-session message to a non-private topic with explicit source.
func (p *Plugin) DeliverTopicMessage(ctx context.Context, params DeliverTopicMessageParams, opts ...CallOptions) (DeliverTopicMessageResult, error) {
	return callTopicRPC[DeliverTopicMessageResult](p, ctx, MethodTopicsDeliver, params, opts...)
}

// GetHumanPresenceParams queries merged real-human presence across WebUI and IM platforms.
type GetHumanPresenceParams struct {
	OfflineThresholdMs int64 `json:"offlineThresholdMs,omitempty"`
}

// HumanPresenceSnapshot reports the gateway's merged real-human presence state.
type HumanPresenceSnapshot struct {
	Known          bool   `json:"known"`
	Offline        bool   `json:"offline"`
	LastActivityAt int64  `json:"lastActivityAt,omitempty"`
	IdleMs         int64  `json:"idleMs,omitempty"`
	LastSource     string `json:"lastSource,omitempty"`
	LastPlatform   string `json:"lastPlatform,omitempty"`
	ServerNow      int64  `json:"serverNow"`
}

// HumanActivityEvent is emitted when verified real-human activity occurs on any device or IM platform.
type HumanActivityEvent struct {
	Source   string `json:"source"`
	Platform string `json:"platform,omitempty"`
	ActorID  string `json:"actorId,omitempty"`
	At       int64  `json:"at"`
}

// ListPendingPermissionsParams lists currently pending tool-permission requests visible to the plugin.
type ListPendingPermissionsParams struct {
	TopicID string `json:"topicId,omitempty"`
}

// PendingPermissionView describes a currently pending tool-permission request in the gateway hub.
type PendingPermissionView struct {
	RequestID     string                  `json:"requestId"`
	TopicID       string                  `json:"topicId"`
	AgentID       string                  `json:"agentId"`
	Summary       string                  `json:"summary"`
	Options       []TopicPermissionOption `json:"options"`
	AskedAt       int64                   `json:"askedAt"`
	ExpiresAt     int64                   `json:"expiresAt"`
	IsWorkSession bool                    `json:"isWorkSession"`
	OwnerPluginID string                  `json:"ownerPluginId,omitempty"`
	ControlStatus TopicControlStatus      `json:"controlStatus,omitempty"`
}

// ListPendingPermissionsResult wraps pending permission views.
type ListPendingPermissionsResult struct {
	Permissions []PendingPermissionView `json:"permissions"`
}

// PermissionProxyScope controls which topics are eligible for offline proxy approval.
type PermissionProxyScope string

const (
	PermissionProxyScopeWorkSessions PermissionProxyScope = "work_sessions"
	PermissionProxyScopeAgents       PermissionProxyScope = "agents"
	PermissionProxyScopeAllExcept    PermissionProxyScope = "all_except"
)

// PermissionProxyPolicy carries the plugin's active offline proxy policy for gateway-side enforcement.
type PermissionProxyPolicy struct {
	Enabled            bool                 `json:"enabled"`
	Scope              PermissionProxyScope `json:"scope"`
	AllowedAgents      []string             `json:"allowedAgents"`
	ExcludedAgents     []string             `json:"excludedAgents"`
	OfflineThresholdMs int64                `json:"offlineThresholdMs"`
}

// PermissionDecisionMode identifies whether a decision is an offline duty proxy or an explicit user chat command.
type PermissionDecisionMode string

const (
	PermissionDecisionModeDutyProxy PermissionDecisionMode = "duty_proxy"
	PermissionDecisionModeChatUser  PermissionDecisionMode = "chat_user"
)

// DecidePermissionParams submits a single-use permission decision or escalation to the gateway.
type DecidePermissionParams struct {
	OperationID      string                 `json:"operationId,omitempty"`
	RequestID        string                 `json:"requestId"`
	Mode             PermissionDecisionMode `json:"mode"`
	Decision         string                 `json:"decision"`
	OptionID         string                 `json:"optionId,omitempty"`
	Reason           string                 `json:"reason"`
	SessionCallToken string                 `json:"sessionCallToken,omitempty"`
	CallerTopicID    string                 `json:"callerTopicId,omitempty"`
	ExpectedTopicID  string                 `json:"expectedTopicId,omitempty"`
	ExpectedAgentID  string                 `json:"expectedAgentId,omitempty"`
	Policy           *PermissionProxyPolicy `json:"policy,omitempty"`
}

// PermissionAuditEntry is the gateway's redacted audit record for a permission decision attempt.
type PermissionAuditEntry struct {
	AuditID   string `json:"auditId"`
	RequestID string `json:"requestId"`
	TopicID   string `json:"topicId"`
	AgentID   string `json:"agentId"`
	Mode      string `json:"mode"`
	Decision  string `json:"decision"`
	OptionID  string `json:"optionId,omitempty"`
	Allows    *bool  `json:"allows,omitempty"`
	Decider   string `json:"decider"`
	Executor  string `json:"executor"`
	Reason    string `json:"reason"`
	Outcome   string `json:"outcome"`
	At        int64  `json:"at"`
}

// DecidePermissionResult reports atomic settlement, escalation, or fail-closed rejection.
type DecidePermissionResult struct {
	OK        bool                  `json:"ok"`
	RequestID string                `json:"requestId"`
	Outcome   string                `json:"outcome,omitempty"`
	OptionID  string                `json:"optionId,omitempty"`
	Allows    *bool                 `json:"allows,omitempty"`
	Code      string                `json:"code,omitempty"`
	Message   string                `json:"message,omitempty"`
	Audit     *PermissionAuditEntry `json:"audit,omitempty"`
}

// GetHumanPresence queries the gateway's merged real-human presence snapshot.
func (p *Plugin) GetHumanPresence(ctx context.Context, params GetHumanPresenceParams, opts ...CallOptions) (HumanPresenceSnapshot, error) {
	return callTopicRPC[HumanPresenceSnapshot](p, ctx, MethodTopicsPresence, params, opts...)
}

// ListPendingPermissions returns currently pending permission requests visible to the plugin.
func (p *Plugin) ListPendingPermissions(ctx context.Context, params ListPendingPermissionsParams, opts ...CallOptions) (ListPendingPermissionsResult, error) {
	return callTopicRPC[ListPendingPermissionsResult](p, ctx, MethodTopicsPermissions, params, opts...)
}

// DecidePermission submits a single-use permission decision or escalation to the gateway.
func (p *Plugin) DecidePermission(ctx context.Context, params DecidePermissionParams, opts ...CallOptions) (DecidePermissionResult, error) {
	if params.Policy != nil {
		pol := *params.Policy
		if pol.AllowedAgents == nil {
			pol.AllowedAgents = []string{}
		}
		if pol.ExcludedAgents == nil {
			pol.ExcludedAgents = []string{}
		}
		params.Policy = &pol
	}
	return callTopicRPC[DecidePermissionResult](p, ctx, MethodTopicsPermissionDecide, params, opts...)
}

// StopTopicParams requests stopping the active turn of an ordinary topic (equivalent to `/stop`).
// Requires either SessionCallToken (from an active human-initiated chat turn) or CardActionToken
// (from a human button click on a plugin card).
type StopTopicParams struct {
	OperationID      string `json:"operationId"`
	TopicID          string `json:"topicId"`
	Reason           string `json:"reason,omitempty"`
	SessionCallToken string `json:"sessionCallToken,omitempty"`
	CardActionToken  string `json:"cardActionToken,omitempty"`
}

// StopTopicResult reports whether an ordinary topic's active turn was stopped or was already idle.
type StopTopicResult struct {
	TopicID              string `json:"topicId"`
	ConversationKey      string `json:"conversationKey"`
	Status               string `json:"status"`
	Stopped              bool   `json:"stopped"`
	Outcome              string `json:"outcome"`
	Actor                string `json:"actor"`
	StoppedAt            int64  `json:"stoppedAt"`
	SubAgentsStopped     int    `json:"subAgentsStopped,omitempty"`
	SideQuestionsStopped int    `json:"sideQuestionsStopped,omitempty"`
}

// StopTopic stops the active turn of an ordinary topic while preserving its conversation and context.
func (p *Plugin) StopTopic(ctx context.Context, params StopTopicParams, opts ...CallOptions) (StopTopicResult, error) {
	return callTopicRPC[StopTopicResult](p, ctx, MethodTopicsStop, params, opts...)
}
