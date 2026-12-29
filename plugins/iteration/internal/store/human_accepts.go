package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// HumanAccept is a person's "accept" whose landing is not over yet. CreateAcceptanceRecord removes it.
type HumanAccept struct {
	IterationID  string
	TaskID       string
	AttemptNo    int
	ManifestHash string
	Actor        string
	Reason       string
	Override     bool // accepted over the reviewer's verdict
	CreatedAt    int64
}

func (s *Store) PutHumanAccept(ctx context.Context, a HumanAccept) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT OR REPLACE INTO human_accepts (iteration_id, task_id, attempt_no, manifest_hash, actor, reason, override_verification, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, a.IterationID, a.TaskID, a.AttemptNo, a.ManifestHash, a.Actor, a.Reason, a.Override, s.NowMs())
	if err != nil {
		return fmt.Errorf("put human accept: %w", err)
	}
	return nil
}

func (s *Store) GetHumanAccept(ctx context.Context, iterationID, taskID string) (HumanAccept, bool, error) {
	var a HumanAccept
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, task_id, attempt_no, manifest_hash, actor, reason, override_verification, created_at
		FROM human_accepts WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID).Scan(&a.IterationID, &a.TaskID, &a.AttemptNo, &a.ManifestHash, &a.Actor, &a.Reason, &a.Override, &a.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return HumanAccept{}, false, nil
	}
	if err != nil {
		return HumanAccept{}, false, fmt.Errorf("get human accept: %w", err)
	}
	return a, true, nil
}

func (s *Store) DeleteHumanAccept(ctx context.Context, iterationID, taskID string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM human_accepts WHERE iteration_id = ? AND task_id = ?`, iterationID, taskID); err != nil {
		return fmt.Errorf("delete human accept: %w", err)
	}
	return nil
}
