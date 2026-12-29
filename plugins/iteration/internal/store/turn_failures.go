package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// SetAttemptTurnFailure keeps the gateway's reason for a failed turn with the attempt's session.
func (s *Store) SetAttemptTurnFailure(ctx context.Context, iterationID, taskID string, attemptNo int, reason string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE attempt_sessions SET turn_failure_reason = ? WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, reason, iterationID, taskID, attemptNo)
	if err != nil {
		return fmt.Errorf("set turn failure reason: %w", err)
	}
	return nil
}

// GetAttemptFailure returns the gateway's reason and the error text of a failed attempt.
func (s *Store) GetAttemptFailure(ctx context.Context, iterationID, taskID string, attemptNo int) (turnFailureReason, errorMessage string, err error) {
	err = s.db.QueryRowContext(ctx, `
		SELECT ss.turn_failure_reason, ta.error_message
		FROM attempt_sessions ss
		JOIN task_attempts ta ON ta.iteration_id = ss.iteration_id AND ta.task_id = ss.task_id AND ta.attempt_no = ss.attempt_no
		WHERE ss.iteration_id = ? AND ss.task_id = ? AND ss.attempt_no = ?
	`, iterationID, taskID, attemptNo).Scan(&turnFailureReason, &errorMessage)
	return turnFailureReason, errorMessage, failureErr(err, iterationID, taskID)
}

// SetVerificationTurnFailure keeps the gateway's reason for a failed turn with the verification run.
func (s *Store) SetVerificationTurnFailure(ctx context.Context, iterationID, taskID string, verificationNo int, reason string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE verification_runs SET turn_failure_reason = ? WHERE iteration_id = ? AND task_id = ? AND verification_no = ?
	`, reason, iterationID, taskID, verificationNo)
	if err != nil {
		return fmt.Errorf("set turn failure reason: %w", err)
	}
	return nil
}

// GetVerificationTurnFailure returns the gateway's reason for the failed turn of a verification run.
func (s *Store) GetVerificationTurnFailure(ctx context.Context, iterationID, taskID string, verificationNo int) (string, error) {
	var reason string
	err := s.db.QueryRowContext(ctx, `
		SELECT turn_failure_reason FROM verification_runs WHERE iteration_id = ? AND task_id = ? AND verification_no = ?
	`, iterationID, taskID, verificationNo).Scan(&reason)
	return reason, failureErr(err, iterationID, taskID)
}

func failureErr(err error, iterationID, taskID string) error {
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("%w: failure of %s/%s", domain.ErrNotFound, iterationID, taskID)
	}
	if err != nil {
		return fmt.Errorf("get turn failure: %w", err)
	}
	return nil
}
