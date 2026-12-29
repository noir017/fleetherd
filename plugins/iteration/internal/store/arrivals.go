package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// WaitArrivedAfterStop is the wait_reason of a task that somebody else brought after the iteration was done, held until
// the person says whether it is to be done. It is in no plan until then.
const WaitArrivedAfterStop = "waiting_human_arrived_after_stop"

// ErrNotTakingTasks is what whoever brings a task to an iteration that takes none is told.
var ErrNotTakingTasks = errors.New("this iteration takes no more tasks")

// ArrivalTx says how a task that somebody other than the person brings comes in: into the queue, held for the person, or
// not at all. For an iteration that is done it is the person's setting "new work after it stopped" that decides; what
// the person adds does not ask it. revives says that the iteration goes on once the task is in its plan.
func (s *Store) ArrivalTx(ctx context.Context, tx *sql.Tx, iterationID string) (status domain.TaskStatus, waitReason string, revives bool, err error) {
	it, err := s.GetIterationTx(ctx, tx, iterationID)
	if err != nil {
		return "", "", false, err
	}
	switch it.Status {
	case domain.IterationTerminated:
		return "", "", false, fmt.Errorf("%w: iteration %q is %s", ErrNotTakingTasks, iterationID, it.Status)
	case domain.IterationCompleted:
	default:
		return domain.TaskQueued, "", false, nil
	}
	var raw string
	err = tx.QueryRowContext(ctx, `SELECT stop_json FROM iteration_run_profiles WHERE iteration_id = ?`, iterationID).Scan(&raw)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", "", false, fmt.Errorf("read what follows new work after the stop: %w", err)
	}
	var stop struct {
		OnNewTaskAfterStop string `json:"onNewTaskAfterStop"`
	}
	_ = json.Unmarshal([]byte(raw), &stop)
	switch stop.OnNewTaskAfterStop {
	case "reopen":
		return domain.TaskQueued, "", true, nil
	case "queue_pending":
		return domain.TaskPendingApproval, WaitArrivedAfterStop, false, nil
	}
	return "", "", false, fmt.Errorf("%w: iteration %q is %s", ErrNotTakingTasks, iterationID, it.Status)
}

// DecideArrival carries out what the person said about a task held by WaitArrivedAfterStop: it joins the queue, or is
// cancelled.
func (s *Store) DecideArrival(ctx context.Context, iterationID, taskID string, take bool, reason, eventID, actor string) (domain.Task, error) {
	var out domain.Task
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		task, err := s.GetTaskTx(ctx, tx, iterationID, taskID)
		if err != nil {
			return err
		}
		if task.Status != domain.TaskPendingApproval || task.WaitReason != WaitArrivedAfterStop {
			return fmt.Errorf("%w: task %s is not waiting to be let in (%s)", domain.ErrVersionConflict, taskID, task.Status)
		}
		status, wait := domain.TaskQueued, ""
		if !take {
			status, wait = domain.TaskCancelled, reason
		}
		if out, err = s.UpdateTaskStatusTx(ctx, tx, iterationID, taskID, task.Version, status, wait, eventID, actor); err != nil {
			return err
		}
		_, err = s.RefreshPlanFingerprintTx(ctx, tx, iterationID)
		return err
	})
	return out, err
}

// GoOnWithApprovedPlanTx has an iteration that was done go on when the person has approved a plan with something left to
// do in it.
func (s *Store) GoOnWithApprovedPlanTx(ctx context.Context, tx *sql.Tx, iterationID, actor string) error {
	it, err := s.GetIterationTx(ctx, tx, iterationID)
	if err != nil || it.Status != domain.IterationCompleted {
		return err
	}
	var left int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM tasks WHERE iteration_id = ? AND status IN (?, ?) AND wait_reason <> ?
	`, iterationID, string(domain.TaskQueued), string(domain.TaskPendingApproval), WaitArrivedAfterStop).Scan(&left); err != nil || left == 0 {
		return err
	}
	_, err = s.ReopenCompletedIterationTx(ctx, tx, iterationID, actor, "plan_approved")
	return err
}
