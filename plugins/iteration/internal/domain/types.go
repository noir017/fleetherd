package domain

import (
	"errors"
	"regexp"
)

var (
	ErrNotFound        = errors.New("not found")
	ErrVersionConflict = errors.New("version conflict")
	ErrDuplicate       = errors.New("duplicate")
	ErrInvalidInput    = errors.New("invalid input")
	ErrSymlinkRefused  = errors.New("symlink refused in storage path")
	ErrInvalidDataDir  = errors.New("invalid plugin data directory")
)

var StableIDRegexp = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

type IterationStatus string

const (
	IterationDraft            IterationStatus = "draft"
	IterationRunning          IterationStatus = "running"
	IterationPausedScheduling IterationStatus = "paused_scheduling"
	IterationPausedImmediate  IterationStatus = "paused_immediate"
	IterationCompleted        IterationStatus = "completed"
	IterationTerminated       IterationStatus = "terminated"
)

func (s IterationStatus) Valid() bool {
	switch s {
	case IterationDraft, IterationRunning, IterationPausedScheduling,
		IterationPausedImmediate, IterationCompleted, IterationTerminated:
		return true
	default:
		return false
	}
}

type VerificationMode string

const (
	VerifyAll      VerificationMode = "all"
	VerifyOnDemand VerificationMode = "on_demand"
	VerifyNone     VerificationMode = "none"
)

func (m VerificationMode) Valid() bool {
	switch m {
	case VerifyAll, VerifyOnDemand, VerifyNone:
		return true
	default:
		return false
	}
}

type TaskSource string

const (
	SourceManual   TaskSource = "manual"
	SourceGoal     TaskSource = "goal"
	SourceExplore  TaskSource = "explore"
	SourceSchedule TaskSource = "schedule"
	SourceExternal TaskSource = "external"
)

func (s TaskSource) Valid() bool {
	switch s {
	case SourceManual, SourceGoal, SourceExplore, SourceSchedule, SourceExternal:
		return true
	default:
		return false
	}
}

type TaskKind string

const (
	TaskKindComplete    TaskKind = "complete"
	TaskKindRequirement TaskKind = "requirement"
)

func (k TaskKind) Valid() bool {
	switch k {
	case TaskKindComplete, TaskKindRequirement:
		return true
	default:
		return false
	}
}

type TaskStatus string

const (
	TaskPendingApproval TaskStatus = "pending_approval"
	TaskQueued          TaskStatus = "queued"
	TaskRunning         TaskStatus = "running"
	TaskVerifying       TaskStatus = "verifying"
	TaskPendingAccept   TaskStatus = "pending_accept"
	TaskAccepted        TaskStatus = "accepted"
	TaskFailed          TaskStatus = "failed"
	TaskBlocked         TaskStatus = "blocked"
	TaskReopened        TaskStatus = "reopened"
	TaskSkipped         TaskStatus = "skipped"
	TaskCancelled       TaskStatus = "cancelled"
)

func (s TaskStatus) Valid() bool {
	switch s {
	case TaskPendingApproval, TaskQueued, TaskRunning, TaskVerifying,
		TaskPendingAccept, TaskAccepted, TaskFailed, TaskBlocked,
		TaskReopened, TaskSkipped, TaskCancelled:
		return true
	default:
		return false
	}
}

// AllTaskStatuses returns every valid TaskStatus in canonical order.
func AllTaskStatuses() []TaskStatus {
	return []TaskStatus{
		TaskPendingApproval,
		TaskQueued,
		TaskRunning,
		TaskVerifying,
		TaskPendingAccept,
		TaskAccepted,
		TaskFailed,
		TaskBlocked,
		TaskReopened,
		TaskSkipped,
		TaskCancelled,
	}
}

// TaskStatusNeedsHuman reports whether a task in this status cannot advance
// without human intervention and therefore must appear in the pending-decisions inbox.
func TaskStatusNeedsHuman(s TaskStatus) bool {
	switch s {
	case TaskPendingApproval, TaskPendingAccept, TaskFailed, TaskBlocked:
		return true
	case TaskQueued, TaskRunning, TaskVerifying, TaskReopened, TaskAccepted, TaskSkipped, TaskCancelled:
		return false
	default:
		return false
	}
}

type AttemptStatus string

const (
	AttemptStarting  AttemptStatus = "starting"
	AttemptRunning   AttemptStatus = "running"
	AttemptSucceeded AttemptStatus = "succeeded"
	AttemptFailed    AttemptStatus = "failed"
	AttemptCancelled AttemptStatus = "cancelled"
	AttemptUnknown   AttemptStatus = "unknown"
)

func (s AttemptStatus) Valid() bool {
	switch s {
	case AttemptStarting, AttemptRunning, AttemptSucceeded,
		AttemptFailed, AttemptCancelled, AttemptUnknown:
		return true
	default:
		return false
	}
}

type RoleName string

const (
	RoleManager  RoleName = "manager"
	RoleWorker   RoleName = "worker"
	RoleReviewer RoleName = "reviewer"
)

func (r RoleName) Valid() bool {
	switch r {
	case RoleManager, RoleWorker, RoleReviewer:
		return true
	default:
		return false
	}
}

type UsageScope string

const (
	UsageScopeManager  UsageScope = "manager"
	UsageScopeWorker   UsageScope = "worker"
	UsageScopeReviewer UsageScope = "reviewer"
)

func (u UsageScope) Valid() bool {
	switch u {
	case UsageScopeManager, UsageScopeWorker, UsageScopeReviewer:
		return true
	default:
		return false
	}
}

type Iteration struct {
	ID               string           `json:"id"`
	Title            string           `json:"title"`
	Direction        string           `json:"direction"`
	Status           IterationStatus  `json:"status"`
	Version          int64            `json:"version"`
	MaxConcurrency   int              `json:"maxConcurrency"`
	VerificationMode VerificationMode `json:"verificationMode"`

	// Reserved for single-active-planner coordination (implemented in later packages).
	ActivePlannerSessionID string `json:"activePlannerSessionId,omitempty"`
	PlannerLeaseToken      string `json:"plannerLeaseToken,omitempty"`
	PlannerLeaseExpiresAt  int64  `json:"plannerLeaseExpiresAt,omitempty"`

	// Reserved for skip-manager-when-unchanged detection (implemented in later packages).
	PlanFingerprint        string `json:"planFingerprint"`
	LastPlannedFingerprint string `json:"lastPlannedFingerprint,omitempty"`
	LastPlannedAt          int64  `json:"lastPlannedAt,omitempty"`

	// Reserved for separate manager vs worker/reviewer token limits (implemented in later packages).
	ManagerDailyTokenLimit int64 `json:"managerDailyTokenLimit,omitempty"`
	WorkerDailyTokenLimit  int64 `json:"workerDailyTokenLimit,omitempty"`

	CreatedAt int64 `json:"createdAt"`
	UpdatedAt int64 `json:"updatedAt"`
}

type Task struct {
	IterationID        string     `json:"iterationId"`
	ID                 string     `json:"id"`
	Title              string     `json:"title"`
	Description        string     `json:"description,omitempty"`
	AcceptanceCriteria string     `json:"acceptanceCriteria,omitempty"`
	Kind               TaskKind   `json:"kind"`
	Source             TaskSource `json:"source"`
	RawRequest         string     `json:"rawRequest,omitempty"`
	Originator         string     `json:"originator,omitempty"`
	DedupKey           string     `json:"dedupKey,omitempty"`
	Priority           int        `json:"priority"`
	Seq                int64      `json:"seq"`
	Status             TaskStatus `json:"status"`
	WaitReason         string     `json:"waitReason,omitempty"`
	Version            int64      `json:"version"`
	CurrentAttempt     int        `json:"currentAttempt"`
	NeedsRecheck       bool       `json:"needsRecheck,omitempty"`
	RecheckReason      string     `json:"recheckReason,omitempty"`
	RecheckSourceID    string     `json:"recheckSourceTaskId,omitempty"`
	CreatedAt          int64      `json:"createdAt"`
	UpdatedAt          int64      `json:"updatedAt"`
}

type TaskEdge struct {
	IterationID     string `json:"iterationId"`
	TaskID          string `json:"taskId"`
	DependsOnTaskID string `json:"dependsOnTaskId"`
	CreatedAt       int64  `json:"createdAt"`
}

type TaskAttempt struct {
	IterationID  string        `json:"iterationId"`
	TaskID       string        `json:"taskId"`
	AttemptNo    int           `json:"attemptNo"`
	Role         RoleName      `json:"role"`
	AgentID      string        `json:"agentId"`
	Model        string        `json:"model,omitempty"`
	Thinking     string        `json:"thinking,omitempty"`
	Status       AttemptStatus `json:"status"`
	Version      int64         `json:"version"`
	SessionID    string        `json:"sessionId,omitempty"`
	OperationID  string        `json:"operationId,omitempty"`
	Summary      string        `json:"summary,omitempty"`
	ErrorMessage string        `json:"errorMessage,omitempty"`
	StartedAt    int64         `json:"startedAt"`
	FinishedAt   int64         `json:"finishedAt,omitempty"`
}

type Event struct {
	Seq         int64  `json:"seq"`
	EventID     string `json:"eventId"`
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId,omitempty"`
	AttemptNo   int    `json:"attemptNo,omitempty"`
	Kind        string `json:"kind"`
	Actor       string `json:"actor,omitempty"`
	PayloadJSON string `json:"payloadJson"`
	CreatedAt   int64  `json:"createdAt"`
}

type RoleCandidate struct {
	Role     RoleName `json:"role"`
	Ordinal  int      `json:"ordinal"`
	AgentID  string   `json:"agentId"`
	Model    string   `json:"model,omitempty"`
	Thinking string   `json:"thinking,omitempty"`
}

type UsageRecord struct {
	ID             int64      `json:"id"`
	IterationID    string     `json:"iterationId"`
	Scope          UsageScope `json:"scope"`
	TaskID         string     `json:"taskId,omitempty"`
	AttemptNo      int        `json:"attemptNo,omitempty"`
	SessionID      string     `json:"sessionId,omitempty"`
	DayKey         string     `json:"dayKey"`
	InputTokens    int64      `json:"inputTokens"`
	OutputTokens   int64      `json:"outputTokens"`
	TotalTokens    int64      `json:"totalTokens"`
	IdempotencyKey string     `json:"idempotencyKey,omitempty"`
	RecordedAt     int64      `json:"recordedAt"`
}
