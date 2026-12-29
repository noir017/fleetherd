package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const (
	WorktreeStatusActive    = "active"
	WorktreeStatusReclaimed = "reclaimed"
	WorktreeStatusFailed    = "failed"
)

type TaskWorktree struct {
	ID          string `json:"id"`
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	AttemptNo   int    `json:"attemptNo"`
	Host        string `json:"host"`
	RepoRoot    string `json:"repoRoot"`
	WorktreeRel string `json:"worktreeRel"`
	WorktreeAbs string `json:"worktreeAbs"`
	Branch      string `json:"branch"`
	BaseRef     string `json:"baseRef"`
	BaseCommit  string `json:"baseCommit"`
	Status      string `json:"status"`
	CreatedAt   int64  `json:"createdAt"`
	UpdatedAt   int64  `json:"updatedAt"`
	ReclaimedAt int64  `json:"reclaimedAt,omitempty"`
}

func (s *Store) CreateWorktree(ctx context.Context, wt TaskWorktree) (TaskWorktree, error) {
	now := s.now().UnixMilli()
	if wt.Status == "" {
		wt.Status = WorktreeStatusActive
	}
	if wt.CreatedAt == 0 {
		wt.CreatedAt = now
	}
	wt.UpdatedAt = now

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO task_worktrees (
			id, iteration_id, task_id, attempt_no, host, repo_root,
			worktree_rel, worktree_abs, branch, base_ref, base_commit,
			status, created_at, updated_at, reclaimed_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		wt.ID, wt.IterationID, wt.TaskID, wt.AttemptNo, wt.Host, wt.RepoRoot,
		wt.WorktreeRel, wt.WorktreeAbs, wt.Branch, wt.BaseRef, wt.BaseCommit,
		wt.Status, wt.CreatedAt, wt.UpdatedAt, wt.ReclaimedAt,
	)
	if err != nil {
		return TaskWorktree{}, fmt.Errorf("insert task_worktree: %w", err)
	}
	return wt, nil
}

func (s *Store) GetWorktreeByAttempt(ctx context.Context, iterationID, taskID string, attemptNo int) (TaskWorktree, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, iteration_id, task_id, attempt_no, host, repo_root,
		       worktree_rel, worktree_abs, branch, base_ref, base_commit,
		       status, created_at, updated_at, reclaimed_at
		FROM task_worktrees
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, iterationID, taskID, attemptNo)
	return scanWorktree(row)
}

// GetWorktreeForAttemptOrLatest returns the worktree bound to attemptNo, or if none
// exists (for example when rework reuses an earlier attempt's worktree), falls back to
// the latest active worktree for the task with attempt_no <= attemptNo.
func (s *Store) GetWorktreeForAttemptOrLatest(ctx context.Context, iterationID, taskID string, attemptNo int) (TaskWorktree, error) {
	if attemptNo > 0 {
		if wt, err := s.GetWorktreeByAttempt(ctx, iterationID, taskID, attemptNo); err == nil {
			return wt, nil
		} else if !errors.Is(err, domain.ErrNotFound) {
			return TaskWorktree{}, err
		}
		row := s.db.QueryRowContext(ctx, `
			SELECT id, iteration_id, task_id, attempt_no, host, repo_root,
			       worktree_rel, worktree_abs, branch, base_ref, base_commit,
			       status, created_at, updated_at, reclaimed_at
			FROM task_worktrees
			WHERE iteration_id = ? AND task_id = ? AND status = ? AND attempt_no <= ?
			ORDER BY attempt_no DESC, created_at DESC
			LIMIT 1
		`, iterationID, taskID, WorktreeStatusActive, attemptNo)
		return scanWorktree(row)
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT id, iteration_id, task_id, attempt_no, host, repo_root,
		       worktree_rel, worktree_abs, branch, base_ref, base_commit,
		       status, created_at, updated_at, reclaimed_at
		FROM task_worktrees
		WHERE iteration_id = ? AND task_id = ? AND status = ?
		ORDER BY attempt_no DESC, created_at DESC
		LIMIT 1
	`, iterationID, taskID, WorktreeStatusActive)
	return scanWorktree(row)
}

func (s *Store) ListWorktrees(ctx context.Context, iterationID string) ([]TaskWorktree, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, task_id, attempt_no, host, repo_root,
		       worktree_rel, worktree_abs, branch, base_ref, base_commit,
		       status, created_at, updated_at, reclaimed_at
		FROM task_worktrees
		WHERE iteration_id = ?
		ORDER BY created_at ASC, id ASC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list task_worktrees: %w", err)
	}
	defer rows.Close()

	out := make([]TaskWorktree, 0)
	for rows.Next() {
		wt, err := scanWorktree(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, wt)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate task_worktrees: %w", err)
	}
	return out, nil
}

func (s *Store) MarkWorktreeReclaimed(ctx context.Context, id string) (TaskWorktree, error) {
	now := s.now().UnixMilli()
	res, err := s.db.ExecContext(ctx, `
		UPDATE task_worktrees
		SET status = ?, updated_at = ?, reclaimed_at = ?
		WHERE id = ?
	`, WorktreeStatusReclaimed, now, now, id)
	if err != nil {
		return TaskWorktree{}, fmt.Errorf("mark worktree reclaimed: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return TaskWorktree{}, fmt.Errorf("rows affected: %w", err)
	}
	if n == 0 {
		return TaskWorktree{}, domain.ErrNotFound
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT id, iteration_id, task_id, attempt_no, host, repo_root,
		       worktree_rel, worktree_abs, branch, base_ref, base_commit,
		       status, created_at, updated_at, reclaimed_at
		FROM task_worktrees
		WHERE id = ?
	`, id)
	return scanWorktree(row)
}

func scanWorktree(sc rowScanner) (TaskWorktree, error) {
	var wt TaskWorktree
	err := sc.Scan(
		&wt.ID, &wt.IterationID, &wt.TaskID, &wt.AttemptNo, &wt.Host, &wt.RepoRoot,
		&wt.WorktreeRel, &wt.WorktreeAbs, &wt.Branch, &wt.BaseRef, &wt.BaseCommit,
		&wt.Status, &wt.CreatedAt, &wt.UpdatedAt, &wt.ReclaimedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return TaskWorktree{}, domain.ErrNotFound
	}
	if err != nil {
		return TaskWorktree{}, fmt.Errorf("scan task_worktree: %w", err)
	}
	return wt, nil
}
