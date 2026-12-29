package reconcile

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Rethink is for a task that is not done, that nobody is at and nothing is due for. Whatever was to come back to it will
// not. What is on record about who has it is cleared away, so far as nobody does have it, and its next step is worked
// out from what has really been done: a result that was handed in is kept. did says in words what was changed, "" when
// there was nothing to change.
func (c *Coordinator) Rethink(ctx context.Context, iterationID, taskID string) (did string, err error) {
	var changes []string
	note := func(format string, args ...any) { changes = append(changes, fmt.Sprintf(format, args...)) }
	defer func() { did = strings.Join(changes, "; ") }()

	unlock, err := c.tasks.LockCtx(ctx, iterationID+"/"+taskID)
	if err != nil {
		return "", err
	}
	defer unlock()
	sessions, err := c.store.ListAttemptSessions(ctx, iterationID, taskID)
	if err != nil {
		return "", err
	}
	var last store.AttemptSession
	if len(sessions) > 0 {
		last = sessions[len(sessions)-1]
	}
	if last.TaskID != "" && !last.State.IsTerminal() && c.execution != nil {
		note("gave up the session of attempt #%d, which was %q with nothing going on in it", last.AttemptNo, last.State)
		if err := c.execution.GiveUp(ctx, last, "nothing went on in the session, and it could not be made to go on"); err != nil {
			return "", err
		}
		return "", nil // a failure like any other from here on
	}
	runs, err := c.store.ListVerificationRuns(ctx, iterationID, taskID)
	if err != nil {
		return "", err
	}
	if n := len(runs); n > 0 && !runs[n-1].Outcome.IsTerminal() && c.verification != nil {
		note("gave up the session of verification #%d, which was %q with nothing going on in it", runs[n-1].VerificationNo, runs[n-1].Outcome)
		if err := c.verification.GiveUp(ctx, runs[n-1], "nothing went on in the session, and it could not be made to go on"); err != nil {
			return "", err
		}
		return "", nil
	}

	claim, err := c.store.GetActiveDispatchClaimByTask(ctx, iterationID, taskID)
	if err == nil {
		note("gave back its slot (%s, attempt #%d)", claim.State, claim.AttemptNo)
		_, _, err = c.store.ReleaseDispatchClaim(ctx, claim.ID, store.ClaimStateAbandoned, "nobody_at_work", "", "", "", "", "system:reconcile")
	}
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return "", err
	}
	rec, err := c.store.GetTaskRecovery(ctx, iterationID, taskID)
	if err == nil && rec.State != store.RecoveryStateNormal && rec.State != store.RecoveryStateWaitingHumanReconcile {
		note("dropped what recovery had planned (%s)", rec.State)
		rec.State, rec.NextRetryAt = store.RecoveryStateNormal, 0
		_, err = c.store.UpsertTaskRecovery(ctx, rec)
	}
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return "", err
	}

	task, err := c.store.GetTask(ctx, iterationID, taskID)
	if err != nil {
		return "", err
	}
	next := task.Status
	done := last.State == store.SessionStateSucceeded && last.AttemptNo == task.CurrentAttempt
	switch task.Status {
	case domain.TaskRunning, domain.TaskVerifying:
		// Without a result it is to be done; with one, looking at it says what is next.
		if next = domain.TaskQueued; done {
			next = domain.TaskVerifying
		}
	case domain.TaskFailed:
		if next = domain.TaskQueued; done {
			next = domain.TaskVerifying
		}
	}
	if next != task.Status || task.WaitReason != "" && (next == domain.TaskQueued || next == domain.TaskVerifying) {
		note("put it from %s(%s) to %s", task.Status, task.WaitReason, next)
		if _, err := c.store.UpdateTaskStatus(ctx, iterationID, taskID, task.Version, next, "", "", "system:reconcile"); err != nil {
			return "", err
		}
	}
	return "", nil
}
