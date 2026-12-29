package scheduler

import (
	"context"
	"errors"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	// DefaultPlannerLeaseTTL is the default lease duration for a single active planning/scheduling session.
	DefaultPlannerLeaseTTL = 30 * time.Second
)

var (
	ErrInvalidInput         = errors.New("scheduler: invalid input")
	ErrExecutionUnavailable = errors.New("scheduler: execution starter is unavailable")
)

// AttemptStarter abstracts execution.Manager.StartAttempt so scheduling can be tested without live topics.
type AttemptStarter interface {
	StartAttempt(ctx context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error)
}

// AgentAvailabilityProvider reports runtime availability/quota states for candidate agents.
type AgentAvailabilityProvider interface {
	AgentStates(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error)
}

// AgentAvailabilityFunc adapts a function to AgentAvailabilityProvider.
type AgentAvailabilityFunc func(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error)

func (f AgentAvailabilityFunc) AgentStates(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error) {
	return f(ctx, iterationID)
}

// Dependencies wires required and optional collaborators into Manager.
type Dependencies struct {
	Store        *store.Store
	PlanReview   *planreview.Manager
	Starter      AttemptStarter
	Availability AgentAvailabilityProvider
	// Trial gives a job the one try of an agent that is on trial (roles.AgentAvailability); false: another has it.
	Trial    func(ctx context.Context, agentID, iterationID, taskID string) (bool, error)
	LeaseTTL time.Duration
	// OnTaskAttemptSucceeded optionally chooses the next TaskStatus and waitReason
	// when an execution attempt finishes with SessionStateSucceeded.
	// If nil or returning "", defaults to TaskVerifying (or TaskPendingAccept when VerificationMode == VerifyNone).
	OnTaskAttemptSucceeded func(ctx context.Context, it domain.Iteration, ev execution.AttemptFinishedEvent) (domain.TaskStatus, string)
	// KeepFailedClaims leaves the slot of an attempt that failed while nobody ran to whoever asks recovery about it.
	KeepFailedClaims bool
	// OnEnded is called for an attempt that had ended by the time its slot was marked as used by it: it did not start.
	OnEnded func(iterationID, taskID string)
}

// WakeRequest asks the scheduler to evaluate ready tasks and fill available concurrency slots.
type WakeRequest struct {
	IterationID      string `json:"iterationId"`
	Reason           string `json:"reason,omitempty"`
	PlannerSessionID string `json:"plannerSessionId,omitempty"`
	LeaseToken       string `json:"leaseToken,omitempty"`
	Actor            string `json:"actor,omitempty"`
}

// DispatchedItem describes one task claimed and dispatched during a Wake pass.
type DispatchedItem struct {
	Claim             store.DispatchClaim      `json:"claim"`
	AttemptNo         int                      `json:"attemptNo"`
	TopicID           string                   `json:"topicId,omitempty"`
	Replayed          bool                     `json:"replayed,omitempty"`
	SkippedCandidates []roles.SkippedCandidate `json:"skippedCandidates,omitempty"`
}

// BlockedItem records why an iteration, task, or candidate was prevented from dispatching.
type BlockedItem struct {
	TaskID string    `json:"taskId,omitempty"`
	Gate   string    `json:"gate"`
	Code   string    `json:"code"`
	Reason string    `json:"reason,omitempty"`
	Scope  GateScope `json:"scope"`
}

// FailedStartItem records a claimed task whose execution session failed to open.
type FailedStartItem struct {
	TaskID  string `json:"taskId"`
	ClaimID int64  `json:"claimId"`
	AgentID string `json:"agentId"`
	Error   string `json:"error"`
}

// WakeResult summarizes one scheduling pass for an iteration.
type WakeResult struct {
	IterationID    string            `json:"iterationId"`
	Reason         string            `json:"reason,omitempty"`
	MaxConcurrency int               `json:"maxConcurrency"`
	ActiveBefore   int               `json:"activeBefore"`
	ActiveAfter    int               `json:"activeAfter"`
	ReadyCount     int               `json:"readyCount"`
	Dispatched     []DispatchedItem  `json:"dispatched,omitempty"`
	Blocked        []BlockedItem     `json:"blocked,omitempty"`
	FailedStarts   []FailedStartItem `json:"failedStarts,omitempty"`
}

// QueueStatus is a read-only snapshot of an iteration's priority queue, active claims, and planner lease.
type QueueStatus struct {
	IterationID        string                   `json:"iterationId"`
	IterationStatus    domain.IterationStatus   `json:"iterationStatus"`
	MaxConcurrency     int                      `json:"maxConcurrency"`
	ActiveCount        int                      `json:"activeCount"`
	AvailableSlots     int                      `json:"availableSlots"`
	ActiveClaims       []store.DispatchClaim    `json:"activeClaims,omitempty"`
	ReadyQueue         []domain.Task            `json:"readyQueue,omitempty"`
	BlockedCount       int                      `json:"blockedCount"`
	Lease              store.PlannerLeaseStatus `json:"lease"`
	PlanApproved       bool                     `json:"planApproved"`
	ActivePlanVersion  int                      `json:"activePlanVersion"`
	PendingPlanVersion int                      `json:"pendingPlanVersion"`
}

// RecoverReport summarizes post-restart claim reconciliation and scheduling resumption.
type RecoverReport struct {
	ClaimsChecked    int `json:"claimsChecked"`
	ClaimsReattached int `json:"claimsReattached"`
	ClaimsReleased   int `json:"claimsReleased"`
	ClaimsAbandoned  int `json:"claimsAbandoned"`
	IterationsWoken  int `json:"iterationsWoken"`
	TasksDispatched  int `json:"tasksDispatched"`
	Errors           int `json:"errors"`
}
