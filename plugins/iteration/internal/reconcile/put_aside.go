package reconcile

import (
	"context"
	"errors"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// PutAside is for a task nobody is at and nothing is due for. block puts it before the person; whoever is on record as
// having it, or as about to, no longer does, and holds no slot.
func (c *Coordinator) PutAside(ctx context.Context, iterationID, taskID string, block func() error) error {
	unlock, err := c.tasks.LockCtx(ctx, iterationID+"/"+taskID)
	if err != nil {
		return err
	}
	defer unlock()
	// First what would have the task go on by itself: its slot, and what recovery had planned.
	claim, err := c.store.GetActiveDispatchClaimByTask(ctx, iterationID, taskID)
	if err == nil {
		_, _, err = c.store.ReleaseDispatchClaim(ctx, claim.ID, store.ClaimStateAbandoned, "nobody_at_work", "", "", "", "", "system:reconcile")
	}
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return err
	}
	rec, err := c.store.GetTaskRecovery(ctx, iterationID, taskID)
	if err == nil && rec.State != store.RecoveryStateNormal && rec.State != store.RecoveryStateWaitingHumanReconcile {
		rec.State, rec.NextRetryAt = store.RecoveryStateNormal, 0
		_, err = c.store.UpsertTaskRecovery(ctx, rec)
	}
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return err
	}
	if err := block(); err != nil {
		return err
	}
	const why = "nothing went on in the session"
	sessions, err := c.store.ListAttemptSessions(ctx, iterationID, taskID)
	if err != nil {
		return err
	}
	if n := len(sessions); n > 0 && !sessions[n-1].State.IsTerminal() && c.execution != nil {
		if err := c.execution.GiveUp(ctx, sessions[n-1], why); err != nil {
			return err
		}
	}
	runs, err := c.store.ListVerificationRuns(ctx, iterationID, taskID)
	if n := len(runs); err == nil && n > 0 && !runs[n-1].Outcome.IsTerminal() && c.verification != nil {
		err = c.verification.GiveUp(ctx, runs[n-1], why)
	}
	return err
}
