package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

type FallbackHoldStatus string

const (
	FallbackHoldStatusActive   FallbackHoldStatus = "active"
	FallbackHoldStatusResolved FallbackHoldStatus = "resolved"
)

type LandingFallbackHold struct {
	IterationID       string             `json:"iterationId"`
	Host              string             `json:"host"`
	RepoRoot          string             `json:"repoRoot"`
	TargetRef         string             `json:"targetRef"`
	FallbackBranch    string             `json:"fallbackBranch"`
	FallbackCommit    string             `json:"fallbackCommit"`
	BlockingDir       string             `json:"blockingDir"`
	BlockingReason    string             `json:"blockingReason"`
	BlockingFilesJSON string             `json:"blockingFilesJson"`
	Detail            string             `json:"detail"`
	Status            FallbackHoldStatus `json:"status"`
	LastTaskID        string             `json:"lastTaskId,omitempty"`
	LastAttemptNo     int                `json:"lastAttemptNo,omitempty"`
	CreatedAt         int64              `json:"createdAt"`
	UpdatedAt         int64              `json:"updatedAt"`
	ResolvedAt        int64              `json:"resolvedAt,omitempty"`
}

type LandingCheckoutAttempt struct {
	RunID          string `json:"runId"`
	IterationID    string `json:"iterationId"`
	CheckoutDir    string `json:"checkoutDir"`
	TargetRef      string `json:"targetRef"`
	BaseCommit     string `json:"baseCommit"`
	MergedCommit   string `json:"mergedCommit"`
	FallbackBranch string `json:"fallbackBranch,omitempty"`
	UpdatedAt      int64  `json:"updatedAt"`
}

func (s *Store) UpsertLandingFallbackHold(ctx context.Context, h LandingFallbackHold) (LandingFallbackHold, error) {
	if strings.TrimSpace(h.IterationID) == "" || strings.TrimSpace(h.FallbackBranch) == "" {
		return LandingFallbackHold{}, fmt.Errorf("%w: iterationId and fallbackBranch are required", domain.ErrInvalidInput)
	}
	if h.Host == "" {
		h.Host = "local"
	}
	if h.BlockingFilesJSON == "" {
		h.BlockingFilesJSON = "[]"
	}
	if h.Status == "" {
		h.Status = FallbackHoldStatusActive
	}
	now := s.NowMs()
	if h.CreatedAt == 0 {
		h.CreatedAt = now
	}
	h.UpdatedAt = now
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO landing_fallback_holds (
			iteration_id, host, repo_root, target_ref, fallback_branch, fallback_commit,
			blocking_dir, blocking_reason, blocking_files_json, detail, status,
			last_task_id, last_attempt_no, created_at, updated_at, resolved_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(iteration_id) DO UPDATE SET
			host = excluded.host,
			repo_root = excluded.repo_root,
			target_ref = excluded.target_ref,
			fallback_branch = excluded.fallback_branch,
			fallback_commit = excluded.fallback_commit,
			blocking_dir = excluded.blocking_dir,
			blocking_reason = excluded.blocking_reason,
			blocking_files_json = excluded.blocking_files_json,
			detail = excluded.detail,
			status = excluded.status,
			last_task_id = excluded.last_task_id,
			last_attempt_no = excluded.last_attempt_no,
			created_at = CASE WHEN landing_fallback_holds.status = 'active' THEN landing_fallback_holds.created_at ELSE excluded.created_at END,
			updated_at = excluded.updated_at,
			resolved_at = excluded.resolved_at
	`,
		h.IterationID, h.Host, h.RepoRoot, h.TargetRef, h.FallbackBranch, h.FallbackCommit,
		h.BlockingDir, h.BlockingReason, h.BlockingFilesJSON, h.Detail, string(h.Status),
		h.LastTaskID, h.LastAttemptNo, h.CreatedAt, h.UpdatedAt, h.ResolvedAt,
	)
	if err != nil {
		return LandingFallbackHold{}, err
	}
	return s.GetLandingFallbackHold(ctx, h.IterationID)
}

func (s *Store) GetLandingFallbackHold(ctx context.Context, iterationID string) (LandingFallbackHold, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, host, repo_root, target_ref, fallback_branch, fallback_commit,
		       blocking_dir, blocking_reason, blocking_files_json, detail, status,
		       last_task_id, last_attempt_no, created_at, updated_at, resolved_at
		FROM landing_fallback_holds
		WHERE iteration_id = ?
	`, iterationID)
	var h LandingFallbackHold
	var status string
	if err := row.Scan(
		&h.IterationID, &h.Host, &h.RepoRoot, &h.TargetRef, &h.FallbackBranch, &h.FallbackCommit,
		&h.BlockingDir, &h.BlockingReason, &h.BlockingFilesJSON, &h.Detail, &status,
		&h.LastTaskID, &h.LastAttemptNo, &h.CreatedAt, &h.UpdatedAt, &h.ResolvedAt,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return LandingFallbackHold{}, domain.ErrNotFound
		}
		return LandingFallbackHold{}, err
	}
	h.Status = FallbackHoldStatus(status)
	return h, nil
}

func (s *Store) GetActiveLandingFallbackHold(ctx context.Context, iterationID string) (LandingFallbackHold, bool, error) {
	h, err := s.GetLandingFallbackHold(ctx, iterationID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return LandingFallbackHold{}, false, nil
		}
		return LandingFallbackHold{}, false, err
	}
	if h.Status != FallbackHoldStatusActive {
		return LandingFallbackHold{}, false, nil
	}
	return h, true, nil
}

func (s *Store) ResolveLandingFallbackHold(ctx context.Context, iterationID string) error {
	now := s.NowMs()
	_, err := s.db.ExecContext(ctx, `
		UPDATE landing_fallback_holds
		SET status = ?, updated_at = ?, resolved_at = ?
		WHERE iteration_id = ?
	`, string(FallbackHoldStatusResolved), now, now, iterationID)
	return err
}

func (s *Store) ListActiveLandingFallbackHolds(ctx context.Context, filterIterationID string) ([]LandingFallbackHold, error) {
	query := `
		SELECT iteration_id, host, repo_root, target_ref, fallback_branch, fallback_commit,
		       blocking_dir, blocking_reason, blocking_files_json, detail, status,
		       last_task_id, last_attempt_no, created_at, updated_at, resolved_at
		FROM landing_fallback_holds
		WHERE status = 'active'
	`
	args := make([]any, 0, 1)
	if strings.TrimSpace(filterIterationID) != "" {
		query += ` AND iteration_id = ?`
		args = append(args, strings.TrimSpace(filterIterationID))
	}
	query += ` ORDER BY updated_at DESC`
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]LandingFallbackHold, 0)
	for rows.Next() {
		var h LandingFallbackHold
		var status string
		if err := rows.Scan(
			&h.IterationID, &h.Host, &h.RepoRoot, &h.TargetRef, &h.FallbackBranch, &h.FallbackCommit,
			&h.BlockingDir, &h.BlockingReason, &h.BlockingFilesJSON, &h.Detail, &status,
			&h.LastTaskID, &h.LastAttemptNo, &h.CreatedAt, &h.UpdatedAt, &h.ResolvedAt,
		); err != nil {
			return nil, err
		}
		h.Status = FallbackHoldStatus(status)
		out = append(out, h)
	}
	return out, rows.Err()
}

func (s *Store) UpsertLandingCheckoutAttempt(ctx context.Context, a LandingCheckoutAttempt) error {
	if strings.TrimSpace(a.RunID) == "" {
		return fmt.Errorf("%w: runId is required", domain.ErrInvalidInput)
	}
	a.UpdatedAt = s.NowMs()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO landing_checkout_attempts (
			run_id, iteration_id, checkout_dir, target_ref, base_commit, merged_commit, fallback_branch, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(run_id) DO UPDATE SET
			checkout_dir = excluded.checkout_dir,
			target_ref = excluded.target_ref,
			base_commit = excluded.base_commit,
			merged_commit = excluded.merged_commit,
			fallback_branch = excluded.fallback_branch,
			updated_at = excluded.updated_at
	`, a.RunID, a.IterationID, a.CheckoutDir, a.TargetRef, a.BaseCommit, a.MergedCommit, a.FallbackBranch, a.UpdatedAt)
	return err
}

func (s *Store) GetLandingCheckoutAttempt(ctx context.Context, runID string) (LandingCheckoutAttempt, bool, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT run_id, iteration_id, checkout_dir, target_ref, base_commit, merged_commit, fallback_branch, updated_at
		FROM landing_checkout_attempts
		WHERE run_id = ?
	`, runID)
	var a LandingCheckoutAttempt
	if err := row.Scan(
		&a.RunID, &a.IterationID, &a.CheckoutDir, &a.TargetRef,
		&a.BaseCommit, &a.MergedCommit, &a.FallbackBranch, &a.UpdatedAt,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return LandingCheckoutAttempt{}, false, nil
		}
		return LandingCheckoutAttempt{}, false, err
	}
	return a, true, nil
}
