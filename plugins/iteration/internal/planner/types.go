package planner

import (
	"context"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	ActionProposePlan        = "manager.propose_plan"
	ActionAssessGoal         = "manager.assess_goal"
	ActionProposeExploration = "manager.propose_exploration"

	ToolProposePlan        = "propose_plan"
	ToolAssessGoal         = "assess_goal"
	ToolProposeExploration = "propose_exploration"

	RunKindInbound   = "inbound"
	RunKindDecompose = "decompose"
	RunKindGoalCheck = "goal_check"
	RunKindExplore   = "explore"
)

var BoundManagerTools = []string{
	ToolProposePlan,
	ToolAssessGoal,
	ToolProposeExploration,
}

var (
	ErrInvalidInput       = errors.New("invalid planner input")
	ErrTopicsUnavailable  = errors.New("gateway topics client is unavailable")
	ErrNoManagerCandidate = errors.New("no available manager candidate")
	ErrSessionNotBound    = errors.New("conversation is not bound to an active manager session")
	ErrAgentMismatch      = errors.New("calling agent does not match bound manager agent")
	ErrSessionClosed      = errors.New("manager session is paused, taken over, or terminated")
	ErrLeaseMismatch      = errors.New("planner lease is not held by this manager session")
)

// TopicsClient abstracts the gateway topics.manage RPC methods needed by the manager planner.
type TopicsClient interface {
	EnsureTopic(ctx context.Context, params gatewayplugin.EnsureTopicParams) (gatewayplugin.EnsureTopicResult, error)
	SendTopicMessage(ctx context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error)
	GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error)
	GetTopicTurn(ctx context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error)
	SetTopicTools(ctx context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error)
	ResetTopicSession(ctx context.Context, params gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error)
}

// SchedulerWaker notifies the dispatch scheduler when approved tasks become ready.
type SchedulerWaker interface {
	Wake(ctx context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error)
}

// Dependencies wires the planner Manager to store, planreview, memory, topics, and scheduler.
type Dependencies struct {
	Store        *store.Store
	PlanReview   *planreview.Manager
	Memory       *itermemory.Manager
	Topics       TopicsClient
	Scheduler    SchedulerWaker
	Availability scheduler.AgentAvailabilityProvider
	Locale       func() string
}

type EnsureTopicRequest struct {
	IterationID string `json:"iterationId"`
	Platform    string `json:"platform,omitempty"`
	Channel     string `json:"channel,omitempty"`
	Cwd         string `json:"cwd,omitempty"`
}

type EnsureTopicResult struct {
	Session store.ManagerSession `json:"session"`
	Created bool                 `json:"created"`
}

type TriggerRequest struct {
	IterationID      string `json:"iterationId"`
	Reason           string `json:"reason,omitempty"`
	PlannerSessionID string `json:"plannerSessionId,omitempty"`
	Force            bool   `json:"force,omitempty"`
}

type TriggerResult struct {
	IterationID      string `json:"iterationId"`
	RunKind          string `json:"runKind"`
	Invoked          bool   `json:"invoked"`
	Skipped          bool   `json:"skipped"`
	SkipReason       string `json:"skipReason,omitempty"`
	TopicID          string `json:"topicId,omitempty"`
	TurnID           string `json:"turnId,omitempty"`
	AgentID          string `json:"agentId,omitempty"`
	LeaseToken       string `json:"leaseToken,omitempty"`
	LeaseHeldBy      string `json:"leaseHeldBy,omitempty"`
	PlanFingerprint  string `json:"planFingerprint,omitempty"`
	SessionReset     bool   `json:"sessionReset,omitempty"`
	Generation       int    `json:"generation,omitempty"`
	DailyUsageTokens int64  `json:"dailyUsageTokens,omitempty"`
	DailyLimitTokens int64  `json:"dailyLimitTokens,omitempty"`
	ReadyTaskCount   int    `json:"readyTaskCount,omitempty"`
	NextAllowedAt    int64  `json:"nextAllowedAt,omitempty"`
}

type ProposePlanTaskInput struct {
	ID                 string            `json:"id"`
	Title              string            `json:"title"`
	Description        string            `json:"description,omitempty"`
	AcceptanceCriteria string            `json:"acceptanceCriteria"`
	Kind               domain.TaskKind   `json:"kind,omitempty"`
	Source             domain.TaskSource `json:"source,omitempty"`
	Priority           int               `json:"priority,omitempty"`
	RawRequest         string            `json:"rawRequest,omitempty"`
	DedupKey           string            `json:"dedupKey,omitempty"`
}

type ProposePlanInput struct {
	Direction     string                   `json:"direction,omitempty"`
	Tasks         []ProposePlanTaskInput   `json:"tasks,omitempty"`
	TasksJSON     string                   `json:"tasksJson,omitempty"`
	Edges         []planreview.EdgeSnapshot `json:"edges,omitempty"`
	EdgesJSON     string                   `json:"edgesJson,omitempty"`
	CancelTaskIDs []string                 `json:"cancelTaskIds,omitempty"`
	CancelJSON    string                   `json:"cancelTaskIdsJson,omitempty"`
	Scope         *planreview.ScopeSnapshot `json:"scope,omitempty"`
	ScopeJSON     string                   `json:"scopeJson,omitempty"`
	Summary       string                   `json:"summary,omitempty"`
}

type ProposePlanResult struct {
	IterationID     string                   `json:"iterationId"`
	PlanVersionNo   int                      `json:"planVersionNo"`
	ActiveVersionNo int                      `json:"activeVersionNo"`
	RequiresHuman   bool                     `json:"requiresHuman"`
	HumanReasons    []string                 `json:"humanReasons,omitempty"`
	CreatedTasks    []string                 `json:"createdTasks,omitempty"`
	UpdatedTasks    []string                 `json:"updatedTasks,omitempty"`
	Dispatched      bool                     `json:"dispatched"`
	Diff            planreview.PlanDiff      `json:"diff"`
	Version         store.PlanVersionRecord  `json:"version"`
}

type GoalEvidenceItem struct {
	Kind        string `json:"kind"` // task_accepted | artifact | verification | command | link
	TaskID      string `json:"taskId,omitempty"`
	ArtifactRef string `json:"artifactRef,omitempty"`
	Command     string `json:"command,omitempty"`
	ExitCode    *int   `json:"exitCode,omitempty"`
	LinkURL     string `json:"linkUrl,omitempty"`
	Summary     string `json:"summary"`
}

type AssessGoalInput struct {
	Achieved            bool               `json:"achieved"`
	Summary             string             `json:"summary"`
	Evidence            []GoalEvidenceItem `json:"evidence,omitempty"`
	EvidenceJSON        string             `json:"evidenceJson,omitempty"`
	MissingCriteria     []string           `json:"missingCriteria,omitempty"`
	MissingCriteriaJSON string             `json:"missingCriteriaJson,omitempty"`
}

type AssessGoalResult struct {
	IterationID     string                      `json:"iterationId"`
	Accepted        bool                        `json:"accepted"`
	GoalAchieved    bool                        `json:"goalAchieved"`
	RejectionReason string                      `json:"rejectionReason,omitempty"`
	Assessment      store.ManagerGoalAssessment `json:"assessment"`
}

type ExploreCandidateInput struct {
	ID                 string   `json:"id"`
	Title              string   `json:"title"`
	Description        string   `json:"description,omitempty"`
	AcceptanceCriteria string   `json:"acceptanceCriteria"`
	Scope              string   `json:"scope,omitempty"`
	Paths              []string `json:"paths,omitempty"`
	Priority           int      `json:"priority,omitempty"`
	DedupKey           string   `json:"dedupKey,omitempty"`
	Rationale          string   `json:"rationale,omitempty"`
	OutOfScope         bool     `json:"outOfScope,omitempty"`
}

type ProposeExploreInput struct {
	Candidates     []ExploreCandidateInput `json:"candidates,omitempty"`
	CandidatesJSON string                  `json:"candidatesJson,omitempty"`
	NoMoreWork     bool                    `json:"noMoreWork,omitempty"`
	Summary        string                  `json:"summary,omitempty"`
}

type ExploreItemDecision struct {
	TaskID  string `json:"taskId,omitempty"`
	Title   string `json:"title"`
	Scope   string `json:"scope,omitempty"`
	Outcome string `json:"outcome"` // accepted | pending_human | deduplicated | truncated_batch
	Reason  string `json:"reason,omitempty"`
}

type ProposeExploreResult struct {
	IterationID       string                `json:"iterationId"`
	AddedInScope      []string              `json:"addedInScope,omitempty"`
	PendingHuman      []string              `json:"pendingHuman,omitempty"`
	DeduplicatedCount int                   `json:"deduplicatedCount"`
	OutOfScopeCount   int                   `json:"outOfScopeCount"`
	Decisions         []ExploreItemDecision `json:"decisions,omitempty"`
	ConsecutiveEmpty  int                   `json:"consecutiveEmpty"`
	NextAllowedAt     int64                 `json:"nextAllowedAt,omitempty"`
	Dispatched        bool                  `json:"dispatched"`
}

type RecordUsageInput struct {
	IterationID    string `json:"iterationId"`
	SessionID      string `json:"sessionId,omitempty"`
	InputTokens    int64  `json:"inputTokens"`
	OutputTokens   int64  `json:"outputTokens"`
	TotalTokens    int64  `json:"totalTokens,omitempty"`
	IdempotencyKey string `json:"idempotencyKey,omitempty"`
}

type ManagerUsageStatus struct {
	IterationID            string `json:"iterationId"`
	DayKey                 string `json:"dayKey"`
	ManagerDailyUsedTokens int64  `json:"managerDailyUsedTokens"`
	ManagerDailyLimit      int64  `json:"managerDailyLimit"`
	ManagerLimitReached    bool   `json:"managerLimitReached"`
	WorkerDailyUsedTokens  int64  `json:"workerDailyUsedTokens"`
	WorkerDailyLimit       int64  `json:"workerDailyLimit"`
}

type RejectExploreInput struct {
	IterationID string `json:"iterationId"`
	Title       string `json:"title"`
	Scope       string `json:"scope,omitempty"`
	DedupKey    string `json:"dedupKey,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

type ManagerStatus struct {
	IterationID            string                    `json:"iterationId"`
	HasSession             bool                      `json:"hasSession"`
	Session                *store.ManagerSession     `json:"session,omitempty"`
	Config                 store.ManagerConfig       `json:"config"`
	Lease                  store.PlannerLeaseStatus  `json:"lease"`
	PlanFingerprint        string                    `json:"planFingerprint"`
	LastPlannedFingerprint string                    `json:"lastPlannedFingerprint,omitempty"`
	LastPlannedAt          int64                     `json:"lastPlannedAt,omitempty"`
	Usage                  ManagerUsageStatus        `json:"usage"`
	ReadyTaskCount         int                       `json:"readyTaskCount"`
	PendingInboundCount    int                       `json:"pendingInboundCount"`
	SelectedCandidate      *roles.SelectionResult    `json:"selectedCandidate,omitempty"`
}

// PrimaryTopicKey returns the deterministic managed topic key for an iteration's primary topic.
func PrimaryTopicKey(iterationID string) string {
	return "iter:" + iterationID + ":main"
}
