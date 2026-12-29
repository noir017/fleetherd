package runprofile

import (
	"context"
	"errors"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
)

var (
	ErrInvalidInput          = errors.New("invalid run profile input")
	ErrUnknownPreset         = errors.New("unknown preset template")
	ErrManagerRequired       = errors.New("manager role is required by enabled settings")
	ErrStartValidationFailed = errors.New("iteration failed pre-start validation")
	ErrIterationTerminated   = errors.New("iteration is terminated")
	ErrInvalidTransition     = errors.New("invalid iteration state transition")
)

// PresetID identifies one of the four pre-filled creation templates.
// Templates only pre-populate Sources, Stop, and Limits; runtime behavior never switches on PresetID.
type PresetID string

const (
	PresetChecklist PresetID = "checklist"
	PresetGoal      PresetID = "goal"
	PresetDaemon    PresetID = "daemon"
	PresetExplore   PresetID = "explore"
)

func (p PresetID) Valid() bool {
	switch p {
	case PresetChecklist, PresetGoal, PresetDaemon, PresetExplore:
		return true
	default:
		return false
	}
}

// NewTaskAfterStopPolicy defines what happens when a new task arrives after a natural stop (completed).
type NewTaskAfterStopPolicy string

const (
	AfterStopReject       NewTaskAfterStopPolicy = "reject"
	AfterStopReopen       NewTaskAfterStopPolicy = "reopen"
	AfterStopQueuePending NewTaskAfterStopPolicy = "queue_pending"
)

func (p NewTaskAfterStopPolicy) Valid() bool {
	switch p {
	case AfterStopReject, AfterStopReopen, AfterStopQueuePending:
		return true
	default:
		return false
	}
}

// RuntimeState describes the live operational posture of an iteration.
type RuntimeState string

const (
	StateIdle              RuntimeState = "idle"
	StateActive            RuntimeState = "active"
	StatePlanning          RuntimeState = "planning"
	StateVerifyingGoal     RuntimeState = "verifying_goal"
	StateExploring         RuntimeState = "exploring"
	StateSleeping          RuntimeState = "sleeping"
	StateWaitingLimit      RuntimeState = "waiting_limit"
	StateWaitingHuman      RuntimeState = "waiting_human"
	StateWaitingDependency RuntimeState = "waiting_dependency"
	StatePausedHuman       RuntimeState = "paused_human"
	StateCompleted         RuntimeState = "completed"
	StateTerminated        RuntimeState = "terminated"
)

// StopReason constants recorded on natural completion.
const (
	StopReasonQueueDrained      = "queue_drained"
	StopReasonGoalAchieved      = "goal_achieved"
	StopReasonExploreExhausted  = "explore_exhausted"
	StopReasonDeadlineReached   = "deadline_reached"
	StopReasonTaskLimitReached  = "task_limit_reached"
	StopReasonOutsideTimeWindow = "outside_time_window"
	StopReasonDailyTokenLimit   = "daily_token_limit"
	StopReasonWaitingHuman      = "waiting_human"
	StopReasonWaitingDependency = "waiting_dependency"

	// What the dispatch gates answer when nothing of the iteration can start.
	StopReasonGrantRevoked   = "scope_grant_revoked"
	StopReasonGrantMissing   = "scope_grant_missing"
	StopReasonNoWorker       = "no_available_worker"
	StopReasonNoApprovedPlan = "no_approved_plan"
	codeSharedDirBusy        = "shared_dir_serial_busy"
)

// SourcesConfig is the first composable group: where tasks come from.
type SourcesConfig struct {
	Manual                 bool     `json:"manual"`
	GoalDecompose          bool     `json:"goalDecompose"`
	Explore                bool     `json:"explore"`
	Schedule               bool     `json:"schedule"`
	External               bool     `json:"external"`
	GoalCriteria           string   `json:"goalCriteria,omitempty"`
	ExploreMinReadyTasks   int      `json:"exploreMinReadyTasks,omitempty"`
	ExploreBatchSize       int      `json:"exploreBatchSize,omitempty"`
	ExploreAllowedScopes   []string `json:"exploreAllowedScopes,omitempty"`
	ExploreForbiddenScopes []string `json:"exploreForbiddenScopes,omitempty"`
}

// StopConfig is the second composable group: when the iteration stops or sleeps, and what happens to new work after stop.
type StopConfig struct {
	WhenQueueDrained      bool                   `json:"whenQueueDrained"`
	WhenGoalAchieved      bool                   `json:"whenGoalAchieved"`
	WhenExploreExhausted  bool                   `json:"whenExploreExhausted"`
	ExploreMaxEmptyPasses int                    `json:"exploreMaxEmptyPasses,omitempty"`
	WhenLimitsReached     bool                   `json:"whenLimitsReached"`
	SleepWhenIdle         bool                   `json:"sleepWhenIdle"`
	OnNewTaskAfterStop    NewTaskAfterStopPolicy `json:"onNewTaskAfterStop"`
}

// RunProfile holds the three independently editable groups for an iteration.
type RunProfile struct {
	IterationID string        `json:"iterationId"`
	PresetID    PresetID      `json:"presetId,omitempty"`
	Sources     SourcesConfig `json:"sources"`
	Stop        StopConfig    `json:"stop"`
	Limits      limits.Config `json:"limits"`
}

// ProfileOverrides allows overriding individual fields after applying a preset template.
type ProfileOverrides struct {
	Sources *SourcesConfig `json:"sources,omitempty"`
	Stop    *StopConfig    `json:"stop,omitempty"`
	Limits  *limits.Config `json:"limits,omitempty"`
}

// PresetTemplate describes a pre-filled template exposed to UI (D1b, D2a).
type PresetTemplate struct {
	ID                    PresetID      `json:"id"`
	Name                  string        `json:"name"`
	Description           string        `json:"description"`
	Sources               SourcesConfig `json:"sources"`
	Stop                  StopConfig    `json:"stop"`
	Limits                limits.Config `json:"limits"`
	NeedsManagerByDefault bool          `json:"needsManagerByDefault"`
	AfterStopDescription  string        `json:"afterStopDescription"`
	EditableFields        []string      `json:"editableFields"`
}

// ManagerRequirement explains whether a manager role is required and exactly which settings require it.
type ManagerRequirement struct {
	Required bool     `json:"required"`
	Reasons  []string `json:"reasons,omitempty"`
	Message  string   `json:"message,omitempty"`
}

// ValidationIssue is a single pre-start configuration issue shown before starting an iteration.
type ValidationIssue struct {
	Code    string `json:"code"`
	Field   string `json:"field,omitempty"`
	Message string `json:"message"`
}

// StartValidationResult reports whether an iteration is ready to start.
type StartValidationResult struct {
	IterationID        string             `json:"iterationId"`
	Valid              bool               `json:"valid"`
	ManagerRequirement ManagerRequirement `json:"managerRequirement"`
	Issues             []ValidationIssue  `json:"issues,omitempty"`
}

type StartRequest struct {
	IterationID string `json:"iterationId"`
	Actor       string `json:"actor,omitempty"`
}

type StartResult struct {
	IterationID string                 `json:"iterationId"`
	Status      domain.IterationStatus `json:"status"`
	Validation  StartValidationResult  `json:"validation"`
	Evaluation  *EvaluateResult        `json:"evaluation,omitempty"`
}

// TaskOutcomeItem summarizes one failed or waiting-human task in a completion summary.
type TaskOutcomeItem struct {
	TaskID string            `json:"taskId"`
	Title  string            `json:"title"`
	Status domain.TaskStatus `json:"status"`
	Reason string            `json:"reason,omitempty"`

	AttemptNo int `json:"attemptNo,omitempty"`
}

// CompletionUsageSummary summarizes cumulative token spend at completion.
type CompletionUsageSummary struct {
	TotalTokens      int64  `json:"totalTokens"`
	ManagerTokens    int64  `json:"managerTokens"`
	WorkerTokens     int64  `json:"workerTokens"`
	ReviewerTokens   int64  `json:"reviewerTokens"`
	UnknownTurnCount int    `json:"unknownTurnCount"`
	Warning          string `json:"warning,omitempty"`
}

// CompletionSummary is the concise outcome written when a stop condition naturally ends an iteration.
type CompletionSummary struct {
	ID                      int64                  `json:"id,omitempty"`
	IterationID             string                 `json:"iterationId"`
	Active                  bool                   `json:"active"`
	ReportKey               string                 `json:"reportKey,omitempty"`
	StopReason              string                 `json:"stopReason"`
	StopDetail              string                 `json:"stopDetail,omitempty"`
	CompletedAt             int64                  `json:"completedAt"`
	SucceededCount          int                    `json:"succeededCount"`
	SucceededTaskIDs        []string               `json:"succeededTaskIds,omitempty"`
	PendingAcceptCount      int                    `json:"pendingAcceptCount"`
	BlockedCount            int                    `json:"blockedCount"`
	FailedCount             int                    `json:"failedCount"`
	FailedTasks             []TaskOutcomeItem      `json:"failedTasks,omitempty"`
	WaitingHumanCount       int                    `json:"waitingHumanCount"`
	WaitingHumanTasks       []TaskOutcomeItem      `json:"waitingHumanTasks,omitempty"`
	SkippedOrCancelledCount int                    `json:"skippedOrCancelledCount"`
	TotalTasks              int                    `json:"totalTasks"`
	NextWakeAt              int64                  `json:"nextWakeAt,omitempty"`
	NextStep                string                 `json:"nextStep,omitempty"`
	Usage                   CompletionUsageSummary `json:"usage"`
	OnNewTaskAfterStop      NewTaskAfterStopPolicy `json:"onNewTaskAfterStop"`
	FallbackBranch          string                 `json:"fallbackBranch,omitempty"`
	FallbackTargetRef       string                 `json:"fallbackTargetRef,omitempty"`
	FallbackTaskIDs         []string               `json:"fallbackTaskIds,omitempty"` // done, but not in the target branch yet
	SummaryText             string                 `json:"summaryText"`
}

// EvaluateResult reports the outcome of one Evaluate call.
type EvaluateResult struct {
	IterationID       string                 `json:"iterationId"`
	IterationStatus   domain.IterationStatus `json:"iterationStatus"`
	RuntimeState      RuntimeState           `json:"runtimeState"`
	WaitReason        string                 `json:"waitReason,omitempty"`
	NextWakeAt        int64                  `json:"nextWakeAt,omitempty"`
	DispatchedCount   int                    `json:"dispatchedCount"`
	ManagerInvoked    bool                   `json:"managerInvoked"`
	ManagerRunKind    string                 `json:"managerRunKind,omitempty"`
	ManagerSkipReason string                 `json:"managerSkipReason,omitempty"`
	Completed         bool                   `json:"completed"`
	AlreadyCompleted  bool                   `json:"alreadyCompleted,omitempty"`
	Summary           *CompletionSummary     `json:"summary,omitempty"`
	Report            *CompletionSummary     `json:"report,omitempty"`
	ReportAlreadySent bool                   `json:"reportAlreadySent,omitempty"`
}

type NewTaskArrivedRequest struct {
	IterationID string            `json:"iterationId"`
	Source      domain.TaskSource `json:"source,omitempty"`
	TaskID      string            `json:"taskId,omitempty"`
	Actor       string            `json:"actor,omitempty"`
	Reason      string            `json:"reason,omitempty"`
	// ByPerson says that the person brought it: it is done, whatever the setting, which is for what others bring.
	ByPerson bool `json:"-"`
}

// NewTaskDecision reports how the iteration responded to a new task arriving while sleeping or after stop.
type NewTaskDecision struct {
	IterationID     string                 `json:"iterationId"`
	IterationStatus domain.IterationStatus `json:"iterationStatus"`
	Allowed         bool                   `json:"allowed"`
	Action          string                 `json:"action"` // woken_from_sleep | active_woken | reopened | queued_pending_approval | rejected | deferred_human_paused
	Reopened        bool                   `json:"reopened"`
	Woken           bool                   `json:"woken"`
	DispatchedCount int                    `json:"dispatchedCount"`
	Reason          string                 `json:"reason,omitempty"`
}

// StatusSnapshot is the complete I33 status view for UI and callers.
type StatusSnapshot struct {
	IterationID        string                 `json:"iterationId"`
	IterationStatus    domain.IterationStatus `json:"iterationStatus"`
	RuntimeState       RuntimeState           `json:"runtimeState"`
	WaitReason         string                 `json:"waitReason,omitempty"`
	SleepingSince      int64                  `json:"sleepingSince,omitempty"`
	LastEvaluatedAt    int64                  `json:"lastEvaluatedAt,omitempty"`
	Profile            RunProfile             `json:"profile"`
	ManagerRequirement ManagerRequirement     `json:"managerRequirement"`
	LimitsStatus       *limits.Status         `json:"limitsStatus,omitempty"`
	ActiveSummary      *CompletionSummary     `json:"activeSummary,omitempty"`
}

// External interfaces for clean dependency injection and fake-clock testing.
type SchedulerWaker interface {
	Wake(ctx context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error)
}

type PlannerCaller interface {
	TriggerPlan(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error)
	TriggerGoalCheck(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error)
	TriggerExplore(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error)
}

type LimitsService interface {
	SetConfig(ctx context.Context, cfg limits.Config) (limits.Config, error)
	GetConfig(ctx context.Context, iterationID string) (limits.Config, error)
	Status(ctx context.Context, iterationID string) (limits.Status, error)
	WakeWhenAllowed(ctx context.Context, iterationID string, nextRunnableAt int64, code, reason string) error
}

type TriggerCanceler interface {
	CancelResume(ctx context.Context, key string) error
}
