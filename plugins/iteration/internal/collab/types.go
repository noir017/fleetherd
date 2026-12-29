package collab

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	// ServiceID is the public inter-plugin service ID exposed for iteration supervision and collaboration.
	ServiceID      = "iteration.supervision"
	ServiceVersion = "1.0.0"

	// Public service actions (Observe / Assist / Manage).
	ActionAddTask            = "task.add"
	ActionCreateDraft        = "draft.create"
	ActionGetAnomalies       = "anomalies.get"
	ActionGetProgress        = "progress.get"
	ActionGetResults         = "results.get"
	ActionListIterations     = "iterations.list"
	ActionPause              = "iteration.pause"
	ActionReassignTask       = "task.reassign"
	ActionReorderTasks       = "tasks.reorder"
	ActionResume             = "iteration.resume"
	ActionRetryTask          = "task.retry"
	ActionSubmitSuggestion   = "suggestion.submit"
	ActionUpdateDependencies = "dependencies.update"

	// Public service events.
	EventCompleted      = "completed"
	EventDecisionNeeded = "decision.needed"
	EventStalled        = "stalled"
	EventStatusChanged  = "status.changed"

	// Default timing windows for anti-spam throttling and stall detection.
	DefaultStallThreshold    = 30 * time.Minute
	DefaultStallCooldown     = 30 * time.Minute
	DefaultStatusMinInterval = 15 * time.Second
	DefaultDecisionCooldown  = 5 * time.Minute

	globalOperationScope = "_global"
)

// Level represents the per-iteration collaboration authorization level granted to a calling plugin.
type Level string

const (
	LevelNone    Level = "none"
	LevelObserve Level = "observe"
	LevelAssist  Level = "assist"
	LevelManage  Level = "manage"

	// DefaultLevel applies when both plugins are enabled and no explicit per-iteration override exists.
	DefaultLevel Level = LevelAssist
)

func (l Level) Valid() bool {
	switch l {
	case LevelNone, LevelObserve, LevelAssist, LevelManage:
		return true
	default:
		return false
	}
}

func (l Level) Rank() int {
	switch l {
	case LevelNone:
		return 0
	case LevelObserve:
		return 1
	case LevelAssist:
		return 2
	case LevelManage:
		return 3
	default:
		return -1
	}
}

func (l Level) AtLeast(required Level) bool {
	return l.Rank() >= required.Rank()
}

var (
	ErrPermissionDenied          = errors.New(gatewayplugin.UniformAccessDeniedMessage)
	ErrHumanActorRequired        = errors.New("human actor required to change collaboration authorization")
	ErrHumanConfirmationRequired = errors.New("human confirmation required; cannot bypass human restrictions")
	ErrImpersonation             = errors.New("caller impersonation is forbidden")
	ErrInvalidInput              = errors.New("invalid collaboration input")
	ErrScopeViolation            = errors.New("collaboration scope violation")
)

// LifecycleController abstracts C5b pause/resume operations for manage-level collaboration.
type LifecycleController interface {
	PauseScheduling(ctx context.Context, req lifecycle.PauseRequest) (*lifecycle.LifecycleResult, error)
	PauseImmediate(ctx context.Context, req lifecycle.PauseRequest) (*lifecycle.LifecycleResult, error)
	Resume(ctx context.Context, req lifecycle.ResumeRequest) (*lifecycle.LifecycleResult, error)
}

// SchedulerWaker abstracts waking the scheduler after task/retry mutations.
type SchedulerWaker interface {
	Wake(ctx context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error)
}

// GrantReader abstracts checking whether an iteration's startup scope grant is still active.
type GrantReader interface {
	GetScopeGrant(ctx context.Context, params gatewayplugin.GetScopeGrantParams) (gatewayplugin.GetScopeGrantResult, error)
}

// ServiceEventBridge abstracts best-effort inter-plugin event publish and subscription revocation.
type ServiceEventBridge interface {
	PublishServiceEvent(ctx context.Context, params gatewayplugin.ServicePublishParams, opts ...gatewayplugin.CallOptions) (gatewayplugin.ServicePublishResult, error)
	RevokeServiceSubscriptions(ctx context.Context, params gatewayplugin.ServiceRevokeParams, opts ...gatewayplugin.CallOptions) (gatewayplugin.ServiceRevokeResult, error)
}

// Dependencies wires storage, lifecycle, scheduler, grant verification, and event bridge into Manager.
type Dependencies struct {
	Store             *store.Store
	Lifecycle         LifecycleController
	Scheduler         SchedulerWaker
	Grants            GrantReader
	Events            ServiceEventBridge
	Now               func() time.Time
	StallThreshold    time.Duration
	StallCooldown     time.Duration
	StatusMinInterval time.Duration
	DecisionCooldown  time.Duration
}

// EffectiveGrant describes the resolved collaboration grant for one (iteration, callerPlugin) pair.
type EffectiveGrant struct {
	IterationID    string `json:"iterationId"`
	CallerPluginID string `json:"callerPluginId"`
	Level          Level  `json:"level"`
	IsDefault      bool   `json:"isDefault"`
	Version        int64  `json:"version"`
	UpdatedBy      string `json:"updatedBy,omitempty"`
	Reason         string `json:"reason,omitempty"`
	UpdatedAt      int64  `json:"updatedAt,omitempty"`
}

type SetGrantInput struct {
	IterationID     string `json:"iterationId"`
	CallerPluginID  string `json:"callerPluginId"`
	Level           Level  `json:"level"`
	Actor           string `json:"actor"`
	Reason          string `json:"reason,omitempty"`
	ExpectedVersion int64  `json:"expectedVersion,omitempty"`
}

type RevokeGrantInput struct {
	IterationID     string `json:"iterationId"`
	CallerPluginID  string `json:"callerPluginId"`
	Actor           string `json:"actor"`
	Reason          string `json:"reason,omitempty"`
	ExpectedVersion int64  `json:"expectedVersion,omitempty"`
}

type GrantListResult struct {
	IterationID  string              `json:"iterationId"`
	DefaultLevel Level               `json:"defaultLevel"`
	Grants       []store.CollabGrant `json:"grants"`
}

// --- Observe outputs ---

type VisibleIteration struct {
	Summary       store.IterationSummary `json:"summary"`
	EffectiveRole Level                  `json:"level"`
	IsDefault     bool                   `json:"isDefault"`
}

type ListIterationsResult struct {
	CallerPluginID string             `json:"callerPluginId"`
	SnapshotAt     int64              `json:"snapshotAt"`
	Iterations     []VisibleIteration `json:"iterations"`
}

type TaskProgressItem struct {
	ID             string            `json:"id"`
	Title          string            `json:"title"`
	Status         domain.TaskStatus `json:"status"`
	Priority       int               `json:"priority"`
	Source         domain.TaskSource `json:"source"`
	WaitReason     string            `json:"waitReason,omitempty"`
	CurrentAttempt int               `json:"currentAttempt"`
	UpdatedAt      int64             `json:"updatedAt"`
}

type ProgressResult struct {
	IterationID   string                        `json:"iterationId"`
	Title         string                        `json:"title"`
	Status        domain.IterationStatus        `json:"status"`
	Level         Level                         `json:"level"`
	Summary       store.IterationSummary        `json:"summary"`
	ActivePause   *store.IterationPauseRecord   `json:"activePause,omitempty"`
	Tasks         []TaskProgressItem            `json:"tasks"`
	Dependencies  []domain.TaskEdge             `json:"dependencies"`
	LastProgress  int64                         `json:"lastProgressAt"`
	EventSeq      int64                         `json:"eventSeq"`
	SnapshotAt    int64                         `json:"snapshotAt"`
}

type PendingDecisionItem struct {
	Kind      string `json:"kind"`
	RefID     string `json:"refId"`
	TaskID    string `json:"taskId,omitempty"`
	Summary   string `json:"summary"`
	CreatedAt int64  `json:"createdAt"`
}

type AnomaliesResult struct {
	IterationID          string                      `json:"iterationId"`
	Status               domain.IterationStatus      `json:"status"`
	BlockedTasks         []TaskProgressItem          `json:"blockedTasks"`
	FailedTasks          []TaskProgressItem          `json:"failedTasks"`
	PendingDecisions     []PendingDecisionItem       `json:"pendingDecisions"`
	StaleWriteRejections []store.StaleWriteRejection `json:"staleWriteRejections"`
	Stalled              bool                        `json:"stalled"`
	StalledForMs         int64                       `json:"stalledForMs,omitempty"`
	SnapshotAt           int64                       `json:"snapshotAt"`
}

type TaskResultEntry struct {
	TaskID           string               `json:"taskId"`
	Title            string               `json:"title"`
	Status           domain.TaskStatus    `json:"status"`
	Artifacts        []store.TaskArtifact `json:"artifacts"`
	LatestAcceptance *store.AcceptanceRecord `json:"latestAcceptance,omitempty"`
}

type ResultsResult struct {
	IterationID string            `json:"iterationId"`
	Status      domain.IterationStatus `json:"status"`
	Results     []TaskResultEntry `json:"results"`
	SnapshotAt  int64             `json:"snapshotAt"`
}

// --- Assist inputs & outputs ---

type AddTaskInput struct {
	IterationID        string `json:"iterationId"`
	ID                 string `json:"id,omitempty"`
	Title              string `json:"title"`
	Description        string `json:"description,omitempty"`
	AcceptanceCriteria string `json:"acceptanceCriteria,omitempty"`
	Kind               string `json:"kind,omitempty"`
	Priority           int    `json:"priority,omitempty"`
	DedupKey           string `json:"dedupKey,omitempty"`
	OperationID        string `json:"operationId,omitempty"`
}

type AddTaskResult struct {
	IterationID    string      `json:"iterationId"`
	Task           domain.Task `json:"task"`
	PlanVersion    int         `json:"planVersion,omitempty"`
	PlanStatus     string      `json:"planStatus,omitempty"`
	Deduplicated   bool        `json:"deduplicated"`
	CallerPluginID string      `json:"callerPluginId"`
}

type ReorderTasksInput struct {
	IterationID string                     `json:"iterationId"`
	Updates     []store.TaskPriorityUpdate `json:"updates"`
	Reason      string                     `json:"reason,omitempty"`
	OperationID string                     `json:"operationId,omitempty"`
}

type ReorderTasksResult struct {
	IterationID  string        `json:"iterationId"`
	UpdatedTasks []domain.Task `json:"updatedTasks"`
	Deduplicated bool          `json:"deduplicated"`
}

type SubmitSuggestionInput struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId,omitempty"`
	Kind        string `json:"kind,omitempty"`
	Title       string `json:"title"`
	Body        string `json:"body"`
	OperationID string `json:"operationId,omitempty"`
}

type SubmitSuggestionResult struct {
	Suggestion   store.CollabSuggestion `json:"suggestion"`
	Deduplicated bool                   `json:"deduplicated"`
}

type CreateDraftInput struct {
	ID               string `json:"id,omitempty"`
	Title            string `json:"title"`
	Direction        string `json:"direction,omitempty"`
	MaxConcurrency   int    `json:"maxConcurrency,omitempty"`
	VerificationMode string `json:"verificationMode,omitempty"`
	OperationID      string `json:"operationId,omitempty"`
}

type CreateDraftResult struct {
	Iteration                  domain.Iteration `json:"iteration"`
	RequiresHumanStartApproval bool             `json:"requiresHumanStartApproval"`
	Deduplicated               bool             `json:"deduplicated"`
	CallerPluginID             string           `json:"callerPluginId"`
}

// --- Manage inputs & outputs ---

type PauseInput struct {
	IterationID string `json:"iterationId"`
	Mode        string `json:"mode,omitempty"` // "scheduling" (default) | "immediate"
	Reason      string `json:"reason,omitempty"`
	OperationID string `json:"operationId,omitempty"`
}

type PauseResult struct {
	IterationID  string                     `json:"iterationId"`
	Status       domain.IterationStatus     `json:"status"`
	Mode         string                     `json:"mode"`
	Changed      bool                       `json:"changed"`
	PauseID      string                     `json:"pauseId,omitempty"`
	SideEffects  lifecycle.SideEffects      `json:"sideEffects"`
	Deduplicated bool                       `json:"deduplicated"`
}

type ResumeInput struct {
	IterationID string `json:"iterationId"`
	Reason      string `json:"reason,omitempty"`
	OperationID string `json:"operationId,omitempty"`
}

type ResumeResult struct {
	IterationID  string                 `json:"iterationId"`
	Status       domain.IterationStatus `json:"status"`
	Changed      bool                   `json:"changed"`
	PauseID      string                 `json:"pauseId,omitempty"`
	SideEffects  lifecycle.SideEffects  `json:"sideEffects"`
	Deduplicated bool                   `json:"deduplicated"`
}

type DependencyEdgeInput struct {
	TaskID          string `json:"taskId"`
	DependsOnTaskID string `json:"dependsOnTaskId"`
}

type UpdateDependenciesInput struct {
	IterationID string                `json:"iterationId"`
	Edges       []DependencyEdgeInput `json:"edges"`
	Reason      string                `json:"reason,omitempty"`
	OperationID string                `json:"operationId,omitempty"`
}

type UpdateDependenciesResult struct {
	IterationID  string            `json:"iterationId"`
	Edges        []domain.TaskEdge `json:"edges"`
	Deduplicated bool              `json:"deduplicated"`
}

type ReassignTaskInput struct {
	IterationID   string `json:"iterationId"`
	TaskID        string `json:"taskId"`
	TargetAgentID string `json:"targetAgentId"`
	Reason        string `json:"reason,omitempty"`
	OperationID   string `json:"operationId,omitempty"`
}

type ReassignTaskResult struct {
	Assignment   store.CollabTaskAssignment `json:"assignment"`
	Deduplicated bool                       `json:"deduplicated"`
}

type RetryTaskInput struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	Reason      string `json:"reason,omitempty"`
	OperationID string `json:"operationId,omitempty"`
}

type RetryTaskResult struct {
	Task          domain.Task `json:"task"`
	SchedulerWoke bool        `json:"schedulerWoke"`
	Deduplicated  bool        `json:"deduplicated"`
}

// SnapshotPayload is returned by services.snapshot for gap recovery.
type SnapshotPayload struct {
	IterationID      string                      `json:"iterationId"`
	Status           domain.IterationStatus      `json:"status"`
	Summary          store.IterationSummary      `json:"summary"`
	ActivePause      *store.IterationPauseRecord `json:"activePause,omitempty"`
	PendingDecisions []PendingDecisionItem       `json:"pendingDecisions"`
	Stalled          bool                        `json:"stalled"`
	StalledForMs     int64                       `json:"stalledForMs,omitempty"`
	LastProgressAt   int64                       `json:"lastProgressAt"`
	EventSeq         int64                       `json:"eventSeq"`
	SnapshotAt       int64                       `json:"snapshotAt"`
}

// EventEvalReport summarizes events emitted during one EvaluateEvents pass.
type EventEvalReport struct {
	IterationID   string   `json:"iterationId"`
	EmittedEvents []string `json:"emittedEvents"`
	PublishErrors int      `json:"publishErrors"`
}

// DispatchServiceRequest is a convenience wrapper for services.invoke handling.
type DispatchServiceRequest struct {
	Action  string
	Params  json.RawMessage
	Context gatewayplugin.ServiceCallContext
}
