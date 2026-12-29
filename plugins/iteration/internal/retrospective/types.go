package retrospective

import (
	"context"
	"errors"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	ActionSubmitRetrospective  = "manager.submit_retrospective"
	ToolSubmitRetrospective    = "submit_retrospective"
	IntervalTriggerKeyPrefix   = "iter:"
	IntervalTriggerKeySuffix   = ":retro:interval"
	MaxReportItemsPerSection   = 8
	MaxReportItemRunes         = 240
	MaxReportSummaryRunes      = 360
	MaxBriefTasks              = 40
	MaxBriefReworkTriggers     = 25
	DefaultManagerContextBytes = 6 * 1024
	DefaultManagerContextItems = 20
)

const (
	ReasonCompletedCount = "completed_count"
	ReasonInterval       = "interval"
	ReasonAnomalyBurst   = "anomaly_burst"
	ReasonHuman          = "human"
)

var (
	ErrInvalidInput      = errors.New("invalid retrospective input")
	ErrTopicsUnavailable = errors.New("topics client unavailable")
	ErrSessionNotBound   = errors.New("topic is not bound to an active retrospective run")
	ErrAgentMismatch     = errors.New("session agent does not match retrospective manager agent")
	ErrRunAlreadyClosed  = errors.New("retrospective run is already closed")
	ErrPlanNotPending    = errors.New("retrospective plan is not pending human approval")
)

type TopicsClient interface {
	OpenWorkSession(ctx context.Context, params gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error)
	GetTopicTurn(ctx context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error)
	SetTopicTools(ctx context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error)
	GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error)
	CloseTopic(ctx context.Context, params gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error)
}

type TriggerScheduler interface {
	ScheduleInterval(ctx context.Context, key string, at time.Time, payload map[string]any) error
	CancelInterval(ctx context.Context, key string) error
}

type SchedulerWaker interface {
	Wake(ctx context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error)
}

type AvailabilityProvider interface {
	States(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error)
}

type AvailabilityFunc func(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error)

func (f AvailabilityFunc) States(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error) {
	return f(ctx, iterationID)
}

type Dependencies struct {
	Store        *store.Store
	PlanReview   *planreview.Manager
	Memory       *itermemory.Manager
	Topics       TopicsClient
	Triggers     TriggerScheduler
	Scheduler    SchedulerWaker
	Availability AvailabilityProvider
	// Authorized says whether anything of the iteration may be begun right now. nil: yes.
	Authorized func(ctx context.Context, iterationID string) bool
}

func IntervalTriggerKey(iterationID string) string {
	return IntervalTriggerKeyPrefix + iterationID + IntervalTriggerKeySuffix
}

type ConfigInput struct {
	IterationID        string `json:"iterationId"`
	Enabled            *bool  `json:"enabled,omitempty"`
	CompletedThreshold *int   `json:"completedThreshold,omitempty"`
	IntervalMs         *int64 `json:"intervalMs,omitempty"`
	AnomalyThreshold   *int   `json:"anomalyThreshold,omitempty"`
	AnomalyWindowMs    *int64 `json:"anomalyWindowMs,omitempty"`
	LeaseTTLMs         *int64 `json:"leaseTtlMs,omitempty"`
	Timezone           string `json:"timezone,omitempty"`
	Purpose            string `json:"purpose,omitempty"`
}

type TriggerRequest struct {
	IterationID string `json:"iterationId"`
	TriggerKind string `json:"triggerKind,omitempty"` // "", "auto", "human", "completed_count", "interval", "anomaly_burst"
	TriggerKey  string `json:"triggerKey,omitempty"`
	Force       bool   `json:"force,omitempty"`
	Actor       string `json:"actor,omitempty"`
	ExtraNotes  string `json:"extraNotes,omitempty"`
}

type TriggerResult struct {
	IterationID      string   `json:"iterationId"`
	Action           string   `json:"action"` // "started", "coalesced", "skipped", "replayed"
	Skipped          bool     `json:"skipped"`
	SkipReason       string   `json:"skipReason,omitempty"`
	Coalesced        bool     `json:"coalesced,omitempty"`
	Replayed         bool     `json:"replayed,omitempty"`
	RunNo            int      `json:"runNo,omitempty"`
	TopicID          string   `json:"topicId,omitempty"`
	AgentID          string   `json:"agentId,omitempty"`
	TriggerReasons   []string `json:"triggerReasons,omitempty"`
	DailyUsageTokens int64    `json:"dailyUsageTokens,omitempty"`
	DailyLimitTokens int64    `json:"dailyLimitTokens,omitempty"`
	LeaseHeldBy      string   `json:"leaseHeldBy,omitempty"`
	ProgrammaticNote string   `json:"programmaticNote,omitempty"`
}

type MemoryUpdateInput struct {
	Key        string `json:"key"`
	Category   string `json:"category"` // experience | rejection | constraint | decision | open_issue
	Title      string `json:"title,omitempty"`
	Content    string `json:"content,omitempty"`
	SourceRef  string `json:"sourceRef,omitempty"`
	SourceNote string `json:"sourceNote,omitempty"`
	Action     string `json:"action,omitempty"` // put (default) | archive
}

type MemoryUpdateResult struct {
	Key      string `json:"key"`
	Category string `json:"category,omitempty"`
	Action   string `json:"action"`
	Applied  bool   `json:"applied"`
	Version  int    `json:"version,omitempty"`
	Skipped  string `json:"skipped,omitempty"` // e.g. "human_owned", "authority_boundary", "invalid"
}

type ReworkAnalysis struct {
	TaskID         string `json:"taskId"`
	ReworkCount    int    `json:"reworkCount,omitempty"`
	RootCause      string `json:"rootCause"`
	Recommendation string `json:"recommendation,omitempty"`
}

type MergeDuplicateInput struct {
	KeepTaskID               string   `json:"keepTaskId"`
	RemoveTaskIDs            []string `json:"removeTaskIds"`
	MergedTitle              string   `json:"mergedTitle,omitempty"`
	MergedDescription        string   `json:"mergedDescription,omitempty"`
	MergedAcceptanceCriteria string   `json:"mergedAcceptanceCriteria,omitempty"`
}

type DropObsoleteInput struct {
	TaskID string `json:"taskId"`
	Reason string `json:"reason,omitempty"`
}

type ReprioritizeInput struct {
	TaskID   string `json:"taskId"`
	Priority int    `json:"priority"`
	Reason   string `json:"reason,omitempty"`
}

type AddTaskInput struct {
	ID                 string   `json:"id"`
	Title              string   `json:"title"`
	Description        string   `json:"description,omitempty"`
	AcceptanceCriteria string   `json:"acceptanceCriteria,omitempty"`
	Priority           int      `json:"priority,omitempty"`
	DependsOn          []string `json:"dependsOn,omitempty"`
}

type PlanEdgeInput struct {
	TaskID          string `json:"taskId"`
	DependsOnTaskID string `json:"dependsOnTaskId"`
}

type PlanChangesInput struct {
	Summary         string                `json:"summary,omitempty"`
	Direction       string                `json:"direction,omitempty"`
	MergeDuplicates []MergeDuplicateInput `json:"mergeDuplicates,omitempty"`
	DropObsolete    []DropObsoleteInput   `json:"dropObsolete,omitempty"`
	Reprioritize    []ReprioritizeInput   `json:"reprioritize,omitempty"`
	AddTasks        []AddTaskInput        `json:"addTasks,omitempty"`
	UpdateEdges     []PlanEdgeInput       `json:"updateEdges,omitempty"`
}

func (p PlanChangesInput) IsEmpty() bool {
	return p.Direction == "" &&
		len(p.MergeDuplicates) == 0 &&
		len(p.DropObsolete) == 0 &&
		len(p.Reprioritize) == 0 &&
		len(p.AddTasks) == 0 &&
		len(p.UpdateEdges) == 0
}

type ShortReport struct {
	Summary         string           `json:"summary,omitempty"`
	Accomplished    []string         `json:"accomplished"`
	Blockers        []string         `json:"blockers"`
	DecisionsNeeded []string         `json:"decisionsNeeded"`
	NextSteps       []string         `json:"nextSteps"`
	ReworkCauses    []ReworkAnalysis `json:"reworkCauses,omitempty"`
}

type SubmitRetrospectiveInput struct {
	Summary            string `json:"summary,omitempty"`
	AccomplishedJson   string `json:"accomplishedJson,omitempty"`
	BlockersJson       string `json:"blockersJson,omitempty"`
	DecisionsJson      string `json:"decisionsJson,omitempty"`
	NextStepsJson      string `json:"nextStepsJson,omitempty"`
	MemoryUpdatesJson  string `json:"memoryUpdatesJson,omitempty"`
	ReworkAnalysesJson string `json:"reworkAnalysesJson,omitempty"`
	PlanChangesJson    string `json:"planChangesJson,omitempty"`
}

type SubmitRetrospectiveResult struct {
	IterationID       string               `json:"iterationId"`
	RunNo             int                  `json:"runNo"`
	Replayed          bool                 `json:"replayed,omitempty"`
	Report            ShortReport          `json:"report"`
	ReportMarkdown    string               `json:"reportMarkdown"`
	MemoryResults     []MemoryUpdateResult `json:"memoryResults"`
	PlanStatus        string               `json:"planStatus"` // "none", "auto_applied", "pending_human"
	PlanVersionNo     int                  `json:"planVersionNo,omitempty"`
	EscalationReasons []string             `json:"escalationReasons,omitempty"`
}

type StatusView struct {
	IterationID            string                    `json:"iterationId"`
	HasManager             bool                      `json:"hasManager"`
	Config                 store.RetrospectiveConfig `json:"config"`
	State                  store.RetrospectiveState  `json:"state"`
	ActiveRun              *store.RetrospectiveRun   `json:"activeRun,omitempty"`
	LatestCompletedRun     *store.RetrospectiveRun   `json:"latestCompletedRun,omitempty"`
	CompletedSinceLast     int                       `json:"completedSinceLast"`
	AnomaliesInWindow      int                       `json:"anomaliesInWindow"`
	HasNewActivity         bool                      `json:"hasNewActivity"`
	ManagerDailyUsage      int64                     `json:"managerDailyUsage"`
	ManagerDailyTokenLimit int64                     `json:"managerDailyTokenLimit"`
	NextIntervalAt         int64                     `json:"nextIntervalAt,omitempty"`
}

type ReconcileReport struct {
	ActiveChecked      int `json:"activeChecked"`
	ActiveStillRunning int `json:"activeStillRunning"`
	ActiveFailed       int `json:"activeFailed"`
	TriggersScheduled  int `json:"triggersScheduled"`
}
