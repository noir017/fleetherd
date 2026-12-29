package permissions

import (
	"context"
	"errors"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

const (
	WaitReasonWaitingPermission     = "waiting_permission"
	WaitReasonPermissionDenied      = "permission_denied"
	WaitReasonPermissionTimeout     = "permission_timeout"
	WaitReasonPermissionUnavailable = "permission_unavailable"
	WaitReasonPermissionCancelled   = "permission_cancelled"
	WaitReasonPermissionInterrupted = "permission_interrupted"

	ReviewModeHumanOnly = "human_only"

	// ReasonNoAnswerWhileDown is written on a request whose card went down with the gateway: no answer is known.
	ReasonNoAnswerWhileDown = "no_answer_while_gateway_was_down"
)

var (
	ErrInvalidInput      = errors.New("permissions: invalid input")
	ErrHumanActorOnly    = errors.New("permissions: only a human actor may perform this action")
	ErrNotRetryableState = errors.New("permissions: task is not blocked on a retryable permission outcome")
)

// IsPermissionWaitReason reports whether waitReason belongs to gateway permission handling.
func IsPermissionWaitReason(waitReason string) bool {
	switch waitReason {
	case WaitReasonWaitingPermission,
		WaitReasonPermissionDenied,
		WaitReasonPermissionTimeout,
		WaitReasonPermissionUnavailable,
		WaitReasonPermissionCancelled,
		WaitReasonPermissionInterrupted:
		return true
	default:
		return false
	}
}

// IsRetryablePermissionWaitReason reports whether a human may explicitly requeue a task with this waitReason.
func IsRetryablePermissionWaitReason(waitReason string) bool {
	switch waitReason {
	case WaitReasonPermissionDenied,
		WaitReasonPermissionTimeout,
		WaitReasonPermissionUnavailable,
		WaitReasonPermissionCancelled,
		WaitReasonPermissionInterrupted:
		return true
	default:
		return false
	}
}

// SchedulerWaker wakes the iteration scheduler when a waiting task yields its concurrency slot
// or when a human retries a permission-blocked task.
type SchedulerWaker interface {
	WakeIteration(ctx context.Context, iterationID, reason string) error
}

// SchedulerWakerFunc adapts a function to SchedulerWaker.
type SchedulerWakerFunc func(ctx context.Context, iterationID, reason string) error

func (f SchedulerWakerFunc) WakeIteration(ctx context.Context, iterationID, reason string) error {
	return f(ctx, iterationID, reason)
}

// DutyReviewer is a reserved read-only seam for future on-duty review (not enabled in C7c).
// In C7c all tool permissions strictly follow the gateway's human permission card.
type DutyReviewer interface {
	Mode() string
}

// Dependencies wires storage, gateway topics client, and scheduler waker into Manager.
type Dependencies struct {
	Store  *store.Store
	Topics topicsclient.Client
	Waker  SchedulerWaker
	Now    func() int64
	// DutyReview is reserved for future on-duty review packages; nil means human_only.
	DutyReview DutyReviewer
}

// RetryRequest asks to requeue a task that was left in blocked ("waiting for human") after
// a permission denial, timeout, unavailability, or restart interruption. Human actor only.
type RetryRequest struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	Actor       string `json:"actor"`
	Note        string `json:"note,omitempty"`
}

// RetryResult summarizes the result of a human-triggered retry of a permission-blocked task.
type RetryResult struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	Requeued    bool   `json:"requeued"`
	Woken       bool   `json:"woken"`
}

// ReconcileReport summarizes permission wait reconciliation across plugin or gateway restarts.
type ReconcileReport struct {
	Checked             int `json:"checked"`
	StillWaiting        int `json:"stillWaiting"`
	RecoveredWaiting    int `json:"recoveredWaiting"`
	ResolvedInterrupted int `json:"resolvedInterrupted"`
	Errors              int `json:"errors"`
}
