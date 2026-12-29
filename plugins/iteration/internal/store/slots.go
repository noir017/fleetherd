package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// SlotRequest asks for a work slot for one attempt that does not come out of the ready queue: a rework, a retry, a
// successor after a failure. OperationID is the one the attempt will be started with.
type SlotRequest struct {
	IterationID string
	TaskID      string
	AgentID     string
	Model       string
	Thinking    string
	OperationID string
	Limit       int // work sessions allowed at once; the slot the task already holds does not count
}

// TakeDispatchSlot hands the task the slot it already holds, or a free one, in one transaction. ok is false when
// the iteration is not running or every slot is taken.
func (s *Store) TakeDispatchSlot(ctx context.Context, in SlotRequest) (claim DispatchClaim, ok bool, err error) {
	if strings.TrimSpace(in.IterationID) == "" || strings.TrimSpace(in.TaskID) == "" || strings.TrimSpace(in.OperationID) == "" {
		return DispatchClaim{}, false, fmt.Errorf("%w: iterationId, taskId and operationId are required", domain.ErrInvalidInput)
	}
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		it, err := getIterationTx(ctx, tx, in.IterationID)
		if err != nil || it.Status != domain.IterationRunning {
			return err
		}
		active, err := listActiveDispatchClaimsQuery(ctx, tx, in.IterationID)
		if err != nil {
			return err
		}
		now, taken := s.NowMs(), len(active)
		var claimID int64
		for _, c := range active {
			if c.TaskID != in.TaskID {
				continue
			}
			claimID = c.ID
			if c.OperationID == in.OperationID {
				claim, ok = c, true
				return nil
			}
			var before int
			if err := tx.QueryRowContext(ctx, `
				SELECT COUNT(*) FROM dispatch_claims WHERE operation_id = ? AND iteration_id = ? AND task_id = ?
			`, in.OperationID, in.IterationID, in.TaskID).Scan(&before); err != nil {
				return fmt.Errorf("look for the slot of an operation: %w", err)
			}
			if before > 0 { // begun before under this operation: the slot goes back to that claim, below
				if _, err := tx.ExecContext(ctx, `
					UPDATE dispatch_claims SET state = 'released', release_reason = 'handed_on', finished_at = ?, updated_at = ? WHERE id = ?
				`, now, now, claimID); err != nil {
					return fmt.Errorf("hand back dispatch slot: %w", err)
				}
				taken, claimID = taken-1, 0
				break
			}
			if _, err := tx.ExecContext(ctx, `
				UPDATE dispatch_claims
				SET state = 'claimed', operation_id = ?, agent_id = ?, model = ?, thinking = ?,
				    attempt_no = 0, topic_id = '', dispatched_at = 0, updated_at = ?
				WHERE id = ?
			`, in.OperationID, in.AgentID, in.Model, in.Thinking, now, claimID); err != nil {
				return fmt.Errorf("hand on dispatch slot: %w", err)
			}
		}
		if claimID == 0 {
			if taken >= in.Limit {
				return nil
			}
			var no int
			if err := tx.QueryRowContext(ctx, `
				SELECT COALESCE(MAX(claim_no), 0) + 1 FROM dispatch_claims WHERE iteration_id = ? AND task_id = ?
			`, in.IterationID, in.TaskID).Scan(&no); err != nil {
				return fmt.Errorf("next claim no: %w", err)
			}
			// Started before under this operation: its slot was given back, take the same one again.
			res, err := tx.ExecContext(ctx, `
				UPDATE dispatch_claims
				SET state = 'claimed', release_reason = '', error_message = '', finished_at = 0, updated_at = ?
				WHERE operation_id = ? AND iteration_id = ? AND task_id = ?
			`, now, in.OperationID, in.IterationID, in.TaskID)
			if err != nil {
				return fmt.Errorf("take dispatch slot again: %w", err)
			}
			if n, _ := res.RowsAffected(); n == 0 {
				if _, err := tx.ExecContext(ctx, `
					INSERT INTO dispatch_claims (
						iteration_id, task_id, claim_no, operation_id, agent_id, model, thinking,
						planner_session_id, planner_lease_token, state, claimed_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', 'claimed', ?, ?)
				`, in.IterationID, in.TaskID, no, in.OperationID, in.AgentID, in.Model, in.Thinking, now, now); err != nil {
					return fmt.Errorf("take dispatch slot: %w", err)
				}
			}
		}
		c, err := scanDispatchClaim(tx.QueryRowContext(ctx, `
			SELECT `+dispatchClaimColumns+` FROM dispatch_claims
			WHERE iteration_id = ? AND task_id = ? AND state IN ('claimed', 'dispatched')
		`, in.IterationID, in.TaskID))
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("%w: dispatch slot of %s/%s", domain.ErrNotFound, in.IterationID, in.TaskID)
		}
		claim, ok = c, err == nil
		return err
	})
	if err != nil {
		ok = false
	}
	return claim, ok, err
}
