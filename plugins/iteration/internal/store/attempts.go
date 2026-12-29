package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// CreateAttempt persists a new task attempt and bumps task.current_attempt atomically.
// If OperationID is set and already exists, returns the existing attempt with replayed=true
// without incrementing current_attempt or appending a duplicate event.
func (s *Store) CreateAttempt(
	ctx context.Context,
	att domain.TaskAttempt,
	eventID, actor string,
) (created domain.TaskAttempt, replayed bool, err error) {
	if !att.Role.Valid() {
		return domain.TaskAttempt{}, false, fmt.Errorf("%w: invalid role %q", domain.ErrInvalidInput, att.Role)
	}
	if strings.TrimSpace(att.AgentID) == "" {
		return domain.TaskAttempt{}, false, fmt.Errorf("%w: agent_id is required", domain.ErrInvalidInput)
	}
	if att.Status == "" {
		att.Status = domain.AttemptStarting
	}
	if !att.Status.Valid() {
		return domain.TaskAttempt{}, false, fmt.Errorf("%w: invalid attempt status %q", domain.ErrInvalidInput, att.Status)
	}

	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		if att.OperationID != "" {
			existing, getErr := getAttemptByOperationTx(ctx, tx, att.OperationID)
			if getErr == nil {
				created = existing
				replayed = true
				return nil
			}
			if !errors.Is(getErr, domain.ErrNotFound) {
				return getErr
			}
		}

		var nextAttempt int
		if err := tx.QueryRowContext(
			ctx,
			`SELECT COALESCE(MAX(attempt_no), 0) + 1 FROM task_attempts WHERE iteration_id = ? AND task_id = ?`,
			att.IterationID, att.TaskID,
		).Scan(&nextAttempt); err != nil {
			return fmt.Errorf("next attempt no: %w", err)
		}

		now := s.NowMs()
		att.AttemptNo = nextAttempt
		att.Version = 1
		if att.StartedAt == 0 {
			att.StartedAt = now
		}

		var opID sql.NullString
		if att.OperationID != "" {
			opID = sql.NullString{String: att.OperationID, Valid: true}
		}

		if _, err := tx.ExecContext(ctx, `
			INSERT INTO task_attempts (
				iteration_id, task_id, attempt_no, role, agent_id, model, thinking,
				status, version, session_id, operation_id, summary, error_message,
				started_at, finished_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			att.IterationID, att.TaskID, att.AttemptNo, string(att.Role), att.AgentID,
			att.Model, att.Thinking, string(att.Status), att.Version, att.SessionID,
			opID, att.Summary, att.ErrorMessage, att.StartedAt, att.FinishedAt,
		); err != nil {
			return fmt.Errorf("insert attempt: %w", err)
		}

		if _, err := tx.ExecContext(ctx, `
			UPDATE tasks
			SET current_attempt = ?, version = version + 1, updated_at = ?
			WHERE iteration_id = ? AND id = ?
		`, att.AttemptNo, now, att.IterationID, att.TaskID); err != nil {
			return fmt.Errorf("bump current_attempt: %w", err)
		}

		if eventID != "" {
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: att.IterationID,
				TaskID:      att.TaskID,
				AttemptNo:   att.AttemptNo,
				Kind:        "attempt.created",
				Actor:       actor,
				PayloadJSON: fmt.Sprintf(`{"role":%q,"agentId":%q,"status":%q}`, att.Role, att.AgentID, att.Status),
			}); err != nil {
				return err
			}
		}
		created = att
		return nil
	})
	return created, replayed, err
}

// UpdateAttemptStatus transitions an attempt with optimistic version checking.
func (s *Store) UpdateAttemptStatus(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	expectedVersion int64,
	nextStatus domain.AttemptStatus,
	summary, errMsg, eventID, actor string,
) (domain.TaskAttempt, error) {
	if !nextStatus.Valid() {
		return domain.TaskAttempt{}, fmt.Errorf("%w: invalid attempt status %q", domain.ErrInvalidInput, nextStatus)
	}
	var updated domain.TaskAttempt
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var finishedAt int64
		if nextStatus == domain.AttemptSucceeded || nextStatus == domain.AttemptFailed || nextStatus == domain.AttemptCancelled {
			finishedAt = s.NowMs()
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE task_attempts
			SET status = ?, summary = ?, error_message = ?,
			    finished_at = CASE WHEN ? > 0 THEN ? ELSE finished_at END,
			    version = version + 1
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ? AND version = ?
		`, string(nextStatus), summary, errMsg, finishedAt, finishedAt, iterationID, taskID, attemptNo, expectedVersion)
		if err != nil {
			return fmt.Errorf("update attempt: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			if _, getErr := getAttemptTx(ctx, tx, iterationID, taskID, attemptNo); errors.Is(getErr, domain.ErrNotFound) {
				return getErr
			}
			return fmt.Errorf("%w: attempt %s/%s#%d expected version %d",
				domain.ErrVersionConflict, iterationID, taskID, attemptNo, expectedVersion)
		}
		if eventID != "" {
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				TaskID:      taskID,
				AttemptNo:   attemptNo,
				Kind:        "attempt.status_changed",
				Actor:       actor,
				PayloadJSON: fmt.Sprintf(`{"status":%q}`, nextStatus),
			}); err != nil {
				return err
			}
		}
		updated, err = getAttemptTx(ctx, tx, iterationID, taskID, attemptNo)
		return err
	})
	return updated, err
}

// ListAttempts returns all attempts for a task ordered by attempt_no ASC.
func (s *Store) ListAttempts(ctx context.Context, iterationID, taskID string) ([]domain.TaskAttempt, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, task_id, attempt_no, role, agent_id, model, thinking,
			status, version, session_id, operation_id, summary, error_message,
			started_at, finished_at
		FROM task_attempts
		WHERE iteration_id = ? AND task_id = ?
		ORDER BY attempt_no ASC
	`, iterationID, taskID)
	if err != nil {
		return nil, fmt.Errorf("list attempts: %w", err)
	}
	defer rows.Close()

	var out []domain.TaskAttempt
	for rows.Next() {
		a, err := scanAttempt(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// GetAttempt fetches a single task attempt by (iterationID, taskID, attemptNo).
func (s *Store) GetAttempt(ctx context.Context, iterationID, taskID string, attemptNo int) (domain.TaskAttempt, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, task_id, attempt_no, role, agent_id, model, thinking,
			status, version, session_id, operation_id, summary, error_message,
			started_at, finished_at
		FROM task_attempts
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, iterationID, taskID, attemptNo)
	a, err := scanAttempt(row)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.TaskAttempt{}, fmt.Errorf("%w: attempt %s/%s#%d", domain.ErrNotFound, iterationID, taskID, attemptNo)
	}
	return a, err
}

func getAttemptTx(ctx context.Context, tx *sql.Tx, iterationID, taskID string, attemptNo int) (domain.TaskAttempt, error) {
	row := tx.QueryRowContext(ctx, `
		SELECT iteration_id, task_id, attempt_no, role, agent_id, model, thinking,
			status, version, session_id, operation_id, summary, error_message,
			started_at, finished_at
		FROM task_attempts
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, iterationID, taskID, attemptNo)
	a, err := scanAttempt(row)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.TaskAttempt{}, fmt.Errorf("%w: attempt %s/%s#%d", domain.ErrNotFound, iterationID, taskID, attemptNo)
	}
	return a, err
}

func getAttemptByOperationTx(ctx context.Context, tx *sql.Tx, operationID string) (domain.TaskAttempt, error) {
	row := tx.QueryRowContext(ctx, `
		SELECT iteration_id, task_id, attempt_no, role, agent_id, model, thinking,
			status, version, session_id, operation_id, summary, error_message,
			started_at, finished_at
		FROM task_attempts
		WHERE operation_id = ?
	`, operationID)
	a, err := scanAttempt(row)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.TaskAttempt{}, fmt.Errorf("%w: operation %q", domain.ErrNotFound, operationID)
	}
	return a, err
}

func scanAttempt(row rowScanner) (domain.TaskAttempt, error) {
	var a domain.TaskAttempt
	var role, status string
	var opID sql.NullString
	err := row.Scan(
		&a.IterationID, &a.TaskID, &a.AttemptNo, &role, &a.AgentID, &a.Model, &a.Thinking,
		&status, &a.Version, &a.SessionID, &opID, &a.Summary, &a.ErrorMessage,
		&a.StartedAt, &a.FinishedAt,
	)
	if err != nil {
		return domain.TaskAttempt{}, err
	}
	a.Role = domain.RoleName(role)
	a.Status = domain.AttemptStatus(status)
	if opID.Valid {
		a.OperationID = opID.String
	}
	return a, nil
}

// FailUnstartedAttempt closes an attempt whose session never came to be, and its session row when there is one.
func (s *Store) FailUnstartedAttempt(ctx context.Context, iterationID, taskID string, attemptNo int, errMsg string) error {
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		now := s.NowMs()
		if _, err := tx.ExecContext(ctx, `
			UPDATE attempt_sessions SET state = 'failed', outcome_reason = 'open_failed', finished_at = ?, updated_at = ?
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ? AND state = 'opening'
		`, now, now, iterationID, taskID, attemptNo); err != nil {
			return fmt.Errorf("fail unstarted session: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE task_attempts SET status = 'failed', error_message = ?, finished_at = ?, version = version + 1
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ? AND status IN ('starting', 'running')
		`, errMsg, now, iterationID, taskID, attemptNo); err != nil {
			return fmt.Errorf("fail unstarted attempt: %w", err)
		}
		return nil
	})
}
