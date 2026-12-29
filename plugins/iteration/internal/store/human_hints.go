package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

func (s *Store) SetTaskHumanHint(ctx context.Context, iterationID, taskID, hint string) error {
	hint = strings.TrimSpace(hint)
	if hint == "" {
		return s.ClearTaskHumanHint(ctx, iterationID, taskID)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO task_human_hints (iteration_id, task_id, hint, updated_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(iteration_id, task_id) DO UPDATE SET
			hint = excluded.hint,
			updated_at = excluded.updated_at`,
		iterationID, taskID, hint, s.NowMs(),
	)
	return err
}

func (s *Store) GetTaskHumanHint(ctx context.Context, iterationID, taskID string) (string, error) {
	var hint string
	err := s.db.QueryRowContext(ctx, `
		SELECT hint FROM task_human_hints
		WHERE iteration_id = ? AND task_id = ?`,
		iterationID, taskID,
	).Scan(&hint)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(hint), nil
}

func (s *Store) ClearTaskHumanHint(ctx context.Context, iterationID, taskID string) error {
	_, err := s.db.ExecContext(ctx, `
		DELETE FROM task_human_hints
		WHERE iteration_id = ? AND task_id = ?`,
		iterationID, taskID,
	)
	return err
}
