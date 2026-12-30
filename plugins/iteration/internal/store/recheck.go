package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// PrerequisiteChanged begins the reason an acceptance was taken back for because what the task had been given was done
// over since, and came out different. The result itself is as it was, and the person need not accept it a second time.
const PrerequisiteChanged = "prerequisite_changed:"

// Rechecking reports whether the record was taken back for that.
func (r AcceptanceRecord) Rechecking() bool {
	return r.Status == AcceptanceStatusInvalidated && strings.HasPrefix(r.InvalidatedReason, PrerequisiteChanged)
}

// markStaleInputsTx is called when a task was accepted: accepted tasks that worked with an earlier result of it are to be
// looked at again, and so is this one, if something it had been given has been accepted anew in the meantime.
func (s *Store) markStaleInputsTx(ctx context.Context, tx *sql.Tx, iterationID, taskID string, now int64) error {
	_, err := tx.ExecContext(ctx, `
		UPDATE tasks
		SET needs_recheck = 1, recheck_reason = 'prerequisite_done_over', version = version + 1, updated_at = ?1,
		    recheck_source_task_id = (
		      SELECT b.upstream_task_id FROM task_handoff_bindings b
		      JOIN tasks u ON u.iteration_id = b.iteration_id AND u.id = b.upstream_task_id
		      WHERE b.iteration_id = tasks.iteration_id AND b.task_id = tasks.id AND b.attempt_no = tasks.current_attempt
		        AND u.status = 'accepted' AND u.current_attempt > b.upstream_attempt_no LIMIT 1)
		WHERE iteration_id = ?2 AND status = 'accepted' AND needs_recheck = 0 AND EXISTS (
		  SELECT 1 FROM task_handoff_bindings b
		  JOIN tasks u ON u.iteration_id = b.iteration_id AND u.id = b.upstream_task_id
		  WHERE b.iteration_id = tasks.iteration_id AND b.task_id = tasks.id AND b.attempt_no = tasks.current_attempt
		    AND u.status = 'accepted' AND u.current_attempt > b.upstream_attempt_no
		    AND (tasks.id = ?3 OR b.upstream_task_id = ?3))
	`, now, iterationID, taskID)
	if err != nil {
		return fmt.Errorf("mark tasks whose inputs were done over: %w", err)
	}
	return nil
}

// SettleRecheck ends a recheck: the task counts as it is. why goes into the history.
func (s *Store) SettleRecheck(ctx context.Context, task domain.Task, why string) error {
	return s.recheckTx(ctx, task, "task.recheck_settled", map[string]any{"why": why, "source": task.RecheckSourceID},
		`needs_recheck = 0, recheck_reason = ''`, nil)
}

// BeginRecheck has an accepted task verified once more, or put before the person, because what it had been given has
// changed. Its verdict and its acceptance no longer hold; its result stays where it is.
func (s *Store) BeginRecheck(ctx context.Context, task domain.Task, changed []string, status domain.TaskStatus, wait string) error {
	return s.recheckTx(ctx, task, "task.recheck_started", map[string]any{"changed": changed},
		`needs_recheck = 0, recheck_reason = ''`, func(tx *sql.Tx, now int64) error {
			if _, err := tx.ExecContext(ctx, `UPDATE tasks SET status = ?, wait_reason = ? WHERE iteration_id = ? AND id = ?`,
				string(status), wait, task.IterationID, task.ID); err != nil {
				return err
			}
			reason := PrerequisiteChanged + strings.Join(changed, ",")
			if _, err := tx.ExecContext(ctx, `
				UPDATE verification_runs
				SET outcome = ?, outcome_reason = ?, invalidated_at = ?, invalidated_reason = ?, updated_at = ?
				WHERE iteration_id = ? AND task_id = ? AND outcome IN (?, ?)
			`, string(VerificationInvalidated), reason, now, reason, now, task.IterationID, task.ID,
				string(VerificationPassed), string(VerificationWaived)); err != nil {
				return err
			}
			_, err := tx.ExecContext(ctx, `
				UPDATE acceptance_records
				SET status = ?, invalidated_reason = ?, invalidated_by = 'system:recheck', invalidated_at = ?, updated_at = ?
				WHERE iteration_id = ? AND task_id = ? AND status = ?
			`, string(AcceptanceStatusInvalidated), reason, now, now, task.IterationID, task.ID, string(AcceptanceStatusAccepted))
			return err
		})
}

func (s *Store) recheckTx(ctx context.Context, task domain.Task, kind string, payload map[string]any, set string, more func(tx *sql.Tx, now int64) error) error {
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		now := s.NowMs()
		res, err := tx.ExecContext(ctx, `UPDATE tasks SET `+set+`, version = version + 1, updated_at = ?
			WHERE iteration_id = ? AND id = ? AND version = ? AND needs_recheck = 1`, now, task.IterationID, task.ID, task.Version)
		if err != nil {
			return fmt.Errorf("%s: %w", kind, err)
		}
		if n, err := res.RowsAffected(); err != nil || n == 0 {
			return err // somebody was faster: the next look sees what they made of it
		}
		if more != nil {
			if err := more(tx, now); err != nil {
				return fmt.Errorf("%s: %w", kind, err)
			}
		}
		raw, _ := json.Marshal(payload)
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("%s:%s:%s:%d", kind, task.IterationID, task.ID, task.Version),
			IterationID: task.IterationID, TaskID: task.ID, AttemptNo: task.CurrentAttempt,
			Kind: kind, Actor: "system:recheck", PayloadJSON: string(raw), CreatedAt: now,
		}); err != nil {
			return err
		}
		_, err = s.RefreshPlanFingerprintTx(ctx, tx, task.IterationID)
		return err
	})
}
