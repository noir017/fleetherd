package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

type LandingState string

const (
	LandingStateQueued         LandingState = "queued"
	LandingStateMerging        LandingState = "merging"
	LandingStateChecking       LandingState = "checking"
	LandingStateAdvancing      LandingState = "advancing"
	LandingStatePostRunning    LandingState = "post_running"
	LandingStateLanded         LandingState = "landed"
	LandingStateWaitingHuman   LandingState = "waiting_human"
	LandingStateFailedConflict LandingState = "failed_conflict"
	LandingStateFailedCheck    LandingState = "failed_check"
	LandingStateFailedVerify   LandingState = "failed_verify"
	LandingStateFailedCAS      LandingState = "failed_cas"
	LandingStateFailedError    LandingState = "failed_error"
)

func (s LandingState) IsTerminal() bool {
	switch s {
	case LandingStateLanded, LandingStateWaitingHuman, LandingStateFailedConflict, LandingStateFailedCheck,
		LandingStateFailedVerify, LandingStateFailedCAS, LandingStateFailedError:
		return true
	default:
		return false
	}
}

type LandingConfig struct {
	IterationID         string `json:"iterationId"`
	Host                string `json:"host"`
	RepoRoot            string `json:"repoRoot"`
	TargetRef           string `json:"targetRef"`
	GrantID             string `json:"grantId,omitempty"`
	PrepareCommandsJSON string `json:"prepareCommandsJson"`
	CheckCommandsJSON   string `json:"checkCommandsJson"`
	PostCommandsJSON    string `json:"postCommandsJson"`
	PushEnabled         bool   `json:"pushEnabled"`
	PushRemote          string `json:"pushRemote"`
	MaxCASRetries       int    `json:"maxCasRetries"`
	ReclaimTaskWorktree bool   `json:"reclaimTaskWorktree"`
	UpdatedAt           int64  `json:"updatedAt"`
}

type LandingRun struct {
	ID                string       `json:"id"`
	IterationID       string       `json:"iterationId"`
	TaskID            string       `json:"taskId"`
	AttemptNo         int          `json:"attemptNo"`
	RepoKey           string       `json:"repoKey"`
	Host              string       `json:"host"`
	RepoRoot          string       `json:"repoRoot"`
	TargetRef         string       `json:"targetRef"`
	GrantID           string       `json:"grantId,omitempty"`
	TaskBranch        string       `json:"taskBranch,omitempty"`
	TaskHeadCommit    string       `json:"taskHeadCommit,omitempty"`
	RecordVersion     int64        `json:"recordVersion,omitempty"`
	BaseTargetCommit  string       `json:"baseTargetCommit,omitempty"`
	MergedCommit      string       `json:"mergedCommit,omitempty"`
	LandedCommit      string       `json:"landedCommit,omitempty"`
	MergeWorktreeRel  string       `json:"mergeWorktreeRel,omitempty"`
	State             LandingState `json:"state"`
	CASAttempts       int          `json:"casAttempts"`
	ConflictFilesJSON string       `json:"conflictFilesJson"`
	FailedCommand     string       `json:"failedCommand,omitempty"`
	FailureOutput     string       `json:"failureOutput,omitempty"`
	FailureReason     string       `json:"failureReason,omitempty"`
	PostResultsJSON   string       `json:"postResultsJson"`
	PushAttempted     bool         `json:"pushAttempted"`
	PushSucceeded     bool         `json:"pushSucceeded"`
	PushError         string       `json:"pushError,omitempty"`
	WorktreeCleaned   bool         `json:"worktreeCleaned"`
	CreatedAt         int64        `json:"createdAt"`
	UpdatedAt         int64        `json:"updatedAt"`
	FinishedAt        int64        `json:"finishedAt,omitempty"`
}

func (s *Store) UpsertLandingConfig(ctx context.Context, cfg LandingConfig) (LandingConfig, error) {
	if strings.TrimSpace(cfg.IterationID) == "" {
		return LandingConfig{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(cfg.Host) == "" {
		cfg.Host = "local"
	}
	if cfg.PrepareCommandsJSON == "" {
		cfg.PrepareCommandsJSON = "[]"
	}
	if cfg.CheckCommandsJSON == "" {
		cfg.CheckCommandsJSON = "[]"
	}
	if cfg.PostCommandsJSON == "" {
		cfg.PostCommandsJSON = "[]"
	}
	if strings.TrimSpace(cfg.PushRemote) == "" {
		cfg.PushRemote = "origin"
	}
	if cfg.MaxCASRetries <= 0 {
		cfg.MaxCASRetries = 3
	}
	cfg.UpdatedAt = s.NowMs()

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO landing_configs (
				iteration_id, host, repo_root, target_ref, grant_id,
				prepare_commands_json, check_commands_json, post_commands_json,
				push_enabled, push_remote, max_cas_retries, reclaim_task_worktree, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				host = excluded.host,
				repo_root = excluded.repo_root,
				target_ref = excluded.target_ref,
				grant_id = excluded.grant_id,
				prepare_commands_json = excluded.prepare_commands_json,
				check_commands_json = excluded.check_commands_json,
				post_commands_json = excluded.post_commands_json,
				push_enabled = excluded.push_enabled,
				push_remote = excluded.push_remote,
				max_cas_retries = excluded.max_cas_retries,
				reclaim_task_worktree = excluded.reclaim_task_worktree,
				updated_at = excluded.updated_at
		`,
			cfg.IterationID, cfg.Host, cfg.RepoRoot, cfg.TargetRef, cfg.GrantID,
			cfg.PrepareCommandsJSON, cfg.CheckCommandsJSON, cfg.PostCommandsJSON,
			boolToInt(cfg.PushEnabled), cfg.PushRemote, cfg.MaxCASRetries, boolToInt(cfg.ReclaimTaskWorktree), cfg.UpdatedAt,
		)
		return err
	})
	if err != nil {
		return LandingConfig{}, fmt.Errorf("upsert landing config: %w", err)
	}
	return cfg, nil
}

func (s *Store) GetLandingConfig(ctx context.Context, iterationID string) (LandingConfig, error) {
	var cfg LandingConfig
	var pushEnabled, reclaim int
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, host, repo_root, target_ref, grant_id,
		       prepare_commands_json, check_commands_json, post_commands_json,
		       push_enabled, push_remote, max_cas_retries, reclaim_task_worktree, updated_at
		FROM landing_configs
		WHERE iteration_id = ?
	`, iterationID).Scan(
		&cfg.IterationID, &cfg.Host, &cfg.RepoRoot, &cfg.TargetRef, &cfg.GrantID,
		&cfg.PrepareCommandsJSON, &cfg.CheckCommandsJSON, &cfg.PostCommandsJSON,
		&pushEnabled, &cfg.PushRemote, &cfg.MaxCASRetries, &reclaim, &cfg.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return LandingConfig{}, domain.ErrNotFound
	}
	if err != nil {
		return LandingConfig{}, fmt.Errorf("get landing config: %w", err)
	}
	cfg.PushEnabled = pushEnabled != 0
	cfg.ReclaimTaskWorktree = reclaim != 0
	return cfg, nil
}

func (s *Store) CreateLandingRun(ctx context.Context, run LandingRun) (LandingRun, error) {
	if strings.TrimSpace(run.ID) == "" || strings.TrimSpace(run.IterationID) == "" || strings.TrimSpace(run.TaskID) == "" {
		return LandingRun{}, fmt.Errorf("%w: id, iterationId, and taskId are required", domain.ErrInvalidInput)
	}
	now := s.NowMs()
	if run.CreatedAt == 0 {
		run.CreatedAt = now
	}
	run.UpdatedAt = now
	if run.ConflictFilesJSON == "" {
		run.ConflictFilesJSON = "[]"
	}
	if run.PostResultsJSON == "" {
		run.PostResultsJSON = "[]"
	}

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO landing_runs (
				id, iteration_id, task_id, attempt_no, repo_key, host, repo_root, target_ref,
				grant_id, task_branch, task_head_commit, record_version,
				base_target_commit, merged_commit, landed_commit, merge_worktree_rel,
				state, cas_attempts, conflict_files_json, failed_command, failure_output, failure_reason,
				post_results_json, push_attempted, push_succeeded, push_error, worktree_cleaned,
				created_at, updated_at, finished_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			run.ID, run.IterationID, run.TaskID, run.AttemptNo, run.RepoKey, run.Host, run.RepoRoot, run.TargetRef,
			run.GrantID, run.TaskBranch, run.TaskHeadCommit, run.RecordVersion,
			run.BaseTargetCommit, run.MergedCommit, run.LandedCommit, run.MergeWorktreeRel,
			string(run.State), run.CASAttempts, run.ConflictFilesJSON, run.FailedCommand, run.FailureOutput, run.FailureReason,
			run.PostResultsJSON, boolToInt(run.PushAttempted), boolToInt(run.PushSucceeded), run.PushError, boolToInt(run.WorktreeCleaned),
			run.CreatedAt, run.UpdatedAt, run.FinishedAt,
		)
		return err
	})
	if err != nil {
		return LandingRun{}, fmt.Errorf("create landing run: %w", err)
	}
	return run, nil
}

func (s *Store) UpdateLandingRun(ctx context.Context, run LandingRun) (LandingRun, error) {
	if strings.TrimSpace(run.ID) == "" {
		return LandingRun{}, fmt.Errorf("%w: id is required", domain.ErrInvalidInput)
	}
	run.UpdatedAt = s.NowMs()
	if run.ConflictFilesJSON == "" {
		run.ConflictFilesJSON = "[]"
	}
	if run.PostResultsJSON == "" {
		run.PostResultsJSON = "[]"
	}

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE landing_runs SET
				grant_id = ?,
				task_branch = ?,
				task_head_commit = ?,
				record_version = ?,
				base_target_commit = ?,
				merged_commit = ?,
				landed_commit = ?,
				merge_worktree_rel = ?,
				state = ?,
				cas_attempts = ?,
				conflict_files_json = ?,
				failed_command = ?,
				failure_output = ?,
				failure_reason = ?,
				post_results_json = ?,
				push_attempted = ?,
				push_succeeded = ?,
				push_error = ?,
				worktree_cleaned = ?,
				updated_at = ?,
				finished_at = ?
			WHERE id = ?
		`,
			run.GrantID, run.TaskBranch, run.TaskHeadCommit, run.RecordVersion,
			run.BaseTargetCommit, run.MergedCommit, run.LandedCommit, run.MergeWorktreeRel,
			string(run.State), run.CASAttempts, run.ConflictFilesJSON, run.FailedCommand, run.FailureOutput, run.FailureReason,
			run.PostResultsJSON, boolToInt(run.PushAttempted), boolToInt(run.PushSucceeded), run.PushError, boolToInt(run.WorktreeCleaned),
			run.UpdatedAt, run.FinishedAt, run.ID,
		)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return domain.ErrNotFound
		}
		return nil
	})
	if err != nil {
		return LandingRun{}, fmt.Errorf("update landing run %q: %w", run.ID, err)
	}
	return run, nil
}

func scanLandingRun(scanner interface{ Scan(...any) error }) (LandingRun, error) {
	var run LandingRun
	var state string
	var pushAttempted, pushSucceeded, cleaned int
	err := scanner.Scan(
		&run.ID, &run.IterationID, &run.TaskID, &run.AttemptNo, &run.RepoKey, &run.Host, &run.RepoRoot, &run.TargetRef,
		&run.GrantID, &run.TaskBranch, &run.TaskHeadCommit, &run.RecordVersion,
		&run.BaseTargetCommit, &run.MergedCommit, &run.LandedCommit, &run.MergeWorktreeRel,
		&state, &run.CASAttempts, &run.ConflictFilesJSON, &run.FailedCommand, &run.FailureOutput, &run.FailureReason,
		&run.PostResultsJSON, &pushAttempted, &pushSucceeded, &run.PushError, &cleaned,
		&run.CreatedAt, &run.UpdatedAt, &run.FinishedAt,
	)
	if err != nil {
		return LandingRun{}, err
	}
	run.State = LandingState(state)
	run.PushAttempted = pushAttempted != 0
	run.PushSucceeded = pushSucceeded != 0
	run.WorktreeCleaned = cleaned != 0
	return run, nil
}

const landingRunSelectCols = `
	id, iteration_id, task_id, attempt_no, repo_key, host, repo_root, target_ref,
	grant_id, task_branch, task_head_commit, record_version,
	base_target_commit, merged_commit, landed_commit, merge_worktree_rel,
	state, cas_attempts, conflict_files_json, failed_command, failure_output, failure_reason,
	post_results_json, push_attempted, push_succeeded, push_error, worktree_cleaned,
	created_at, updated_at, finished_at
`

func (s *Store) GetLandingRun(ctx context.Context, id string) (LandingRun, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+landingRunSelectCols+` FROM landing_runs WHERE id = ?`, id)
	run, err := scanLandingRun(row)
	if errors.Is(err, sql.ErrNoRows) {
		return LandingRun{}, domain.ErrNotFound
	}
	if err != nil {
		return LandingRun{}, fmt.Errorf("get landing run: %w", err)
	}
	return run, nil
}

func (s *Store) GetLatestLandingRun(ctx context.Context, iterationID, taskID string, attemptNo int) (LandingRun, error) {
	var row *sql.Row
	if attemptNo > 0 {
		row = s.db.QueryRowContext(ctx,
			`SELECT `+landingRunSelectCols+` FROM landing_runs WHERE iteration_id = ? AND task_id = ? AND attempt_no = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
			iterationID, taskID, attemptNo,
		)
	} else {
		row = s.db.QueryRowContext(ctx,
			`SELECT `+landingRunSelectCols+` FROM landing_runs WHERE iteration_id = ? AND task_id = ? ORDER BY attempt_no DESC, created_at DESC, id DESC LIMIT 1`,
			iterationID, taskID,
		)
	}
	run, err := scanLandingRun(row)
	if errors.Is(err, sql.ErrNoRows) {
		return LandingRun{}, domain.ErrNotFound
	}
	if err != nil {
		return LandingRun{}, fmt.Errorf("get latest landing run: %w", err)
	}
	return run, nil
}

func (s *Store) ListLandingRuns(ctx context.Context, iterationID, taskID string, limit int) ([]LandingRun, error) {
	if limit <= 0 {
		limit = 100
	}
	var rows *sql.Rows
	var err error
	if strings.TrimSpace(taskID) != "" {
		rows, err = s.db.QueryContext(ctx,
			`SELECT `+landingRunSelectCols+` FROM landing_runs WHERE iteration_id = ? AND task_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
			iterationID, taskID, limit,
		)
	} else {
		rows, err = s.db.QueryContext(ctx,
			`SELECT `+landingRunSelectCols+` FROM landing_runs WHERE iteration_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
			iterationID, limit,
		)
	}
	if err != nil {
		return nil, fmt.Errorf("list landing runs: %w", err)
	}
	defer rows.Close()
	var out []LandingRun
	for rows.Next() {
		run, err := scanLandingRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, run)
	}
	return out, rows.Err()
}

// LandedRepo is a repository something was landed in.
type LandedRepo struct{ Host, Root string }

// ListLandedRepos lists the repositories landings since then were about.
func (s *Store) ListLandedRepos(ctx context.Context, sinceMs int64) ([]LandedRepo, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT CASE WHEN host = '' THEN 'local' ELSE host END, repo_root
		FROM landing_runs WHERE updated_at >= ? AND repo_root <> '' ORDER BY 1, 2`, sinceMs)
	if err != nil {
		return nil, fmt.Errorf("list landed repositories: %w", err)
	}
	defer rows.Close()
	var out []LandedRepo
	for rows.Next() {
		var r LandedRepo
		if err := rows.Scan(&r.Host, &r.Root); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ListIncompleteLandingRuns returns runs that were interrupted before reaching a terminal state
// or still have an uncleaned merge worktree on disk.
func (s *Store) ListIncompleteLandingRuns(ctx context.Context) ([]LandingRun, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+landingRunSelectCols+`
		FROM landing_runs
		WHERE state IN ('queued', 'merging', 'checking', 'advancing', 'post_running')
		   OR (merge_worktree_rel <> '' AND worktree_cleaned = 0)
		ORDER BY created_at ASC, id ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("list incomplete landing runs: %w", err)
	}
	defer rows.Close()
	var out []LandingRun
	for rows.Next() {
		run, err := scanLandingRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, run)
	}
	return out, rows.Err()
}
