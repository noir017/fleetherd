package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// GitScopePolicy persists allowed/denied path globs and baseline rules for an iteration
// (TaskID == "") or for a specific task (TaskID != "").
type GitScopePolicy struct {
	IterationID         string `json:"iterationId"`
	TaskID              string `json:"taskId,omitempty"`
	TargetRef           string `json:"targetRef,omitempty"`
	AllowedPathsJSON    string `json:"allowedPathsJson"`
	DeniedPathsJSON     string `json:"deniedPathsJson"`
	RequireCommits      bool   `json:"requireCommits"`
	ForbidBaselineDrift bool   `json:"forbidBaselineDrift"`
	UpdatedAt           int64  `json:"updatedAt"`
}

// TaskGitRecord persists the git-inspected baseline, commits, changed files, uncommitted state,
// scope compliance, and direct-acceptance eligibility for one task attempt.
type TaskGitRecord struct {
	ID                   string `json:"id"`
	IterationID          string `json:"iterationId"`
	TaskID               string `json:"taskId"`
	AttemptNo            int    `json:"attemptNo"`
	WorktreeID           string `json:"worktreeId,omitempty"`
	Host                 string `json:"host"`
	RepoRoot             string `json:"repoRoot"`
	WorktreeRel          string `json:"worktreeRel,omitempty"`
	Branch               string `json:"branch,omitempty"`
	ObservedBranch       string `json:"observedBranch,omitempty"`
	BaseRef              string `json:"baseRef,omitempty"`
	BaseCommit           string `json:"baseCommit"`
	TargetRef            string `json:"targetRef,omitempty"`
	TargetRefCommit      string `json:"targetRefCommit,omitempty"`
	MergeBaseCommit      string `json:"mergeBaseCommit,omitempty"`
	HeadCommit           string `json:"headCommit"`
	BaselineIntact       bool   `json:"baselineIntact"`
	BaselineDrifted      bool   `json:"baselineDrifted"`
	CommitsJSON          string `json:"commitsJson"`
	CommittedFilesJSON   string `json:"committedFilesJson"`
	UncommittedFilesJSON string `json:"uncommittedFilesJson"`
	ChangedFilesJSON     string `json:"changedFilesJson"`
	OutOfScopeFilesJSON  string `json:"outOfScopeFilesJson"`
	ScopeAllowedJSON     string `json:"scopeAllowedJson"`
	ScopeDeniedJSON      string `json:"scopeDeniedJson"`
	ReportedCommitsJSON  string `json:"reportedCommitsJson"`
	ReportedMismatch     bool   `json:"reportedMismatch"`
	DirectAcceptAllowed  bool   `json:"directAcceptAllowed"`
	PreserveWorktree     bool   `json:"preserveWorktree"`
	ViolationsJSON       string `json:"violationsJson"`
	RecordVersion        int64  `json:"recordVersion"`
	RecordedAt           int64  `json:"recordedAt"`
	UpdatedAt            int64  `json:"updatedAt"`
}

func (s *Store) UpsertGitScopePolicy(ctx context.Context, p GitScopePolicy) (GitScopePolicy, error) {
	if strings.TrimSpace(p.IterationID) == "" {
		return GitScopePolicy{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if p.AllowedPathsJSON == "" {
		p.AllowedPathsJSON = "[]"
	}
	if p.DeniedPathsJSON == "" {
		p.DeniedPathsJSON = "[]"
	}
	p.UpdatedAt = s.now().UnixMilli()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO git_scope_policies (
			iteration_id, task_id, target_ref, allowed_paths_json, denied_paths_json,
			require_commits, forbid_baseline_drift, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(iteration_id, task_id) DO UPDATE SET
			target_ref = excluded.target_ref,
			allowed_paths_json = excluded.allowed_paths_json,
			denied_paths_json = excluded.denied_paths_json,
			require_commits = excluded.require_commits,
			forbid_baseline_drift = excluded.forbid_baseline_drift,
			updated_at = excluded.updated_at
	`,
		p.IterationID, p.TaskID, p.TargetRef, p.AllowedPathsJSON, p.DeniedPathsJSON,
		boolToInt(p.RequireCommits), boolToInt(p.ForbidBaselineDrift), p.UpdatedAt,
	)
	if err != nil {
		return GitScopePolicy{}, fmt.Errorf("upsert git_scope_policy: %w", err)
	}
	return p, nil
}

func (s *Store) GetGitScopePolicy(ctx context.Context, iterationID, taskID string) (GitScopePolicy, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, task_id, target_ref, allowed_paths_json, denied_paths_json,
		       require_commits, forbid_baseline_drift, updated_at
		FROM git_scope_policies
		WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID)
	return scanGitScopePolicy(row)
}

func scanGitScopePolicy(sc rowScanner) (GitScopePolicy, error) {
	var p GitScopePolicy
	var reqCommits, forbidDrift int
	err := sc.Scan(
		&p.IterationID, &p.TaskID, &p.TargetRef, &p.AllowedPathsJSON, &p.DeniedPathsJSON,
		&reqCommits, &forbidDrift, &p.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return GitScopePolicy{}, domain.ErrNotFound
	}
	if err != nil {
		return GitScopePolicy{}, fmt.Errorf("scan git_scope_policy: %w", err)
	}
	p.RequireCommits = reqCommits != 0
	p.ForbidBaselineDrift = forbidDrift != 0
	return p, nil
}

func defaultJSONArray(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return "[]"
	}
	return raw
}

func (s *Store) UpsertTaskGitRecord(ctx context.Context, rec TaskGitRecord) (TaskGitRecord, error) {
	if strings.TrimSpace(rec.IterationID) == "" || strings.TrimSpace(rec.TaskID) == "" || rec.AttemptNo <= 0 {
		return TaskGitRecord{}, fmt.Errorf("%w: iterationId, taskId, and positive attemptNo are required", domain.ErrInvalidInput)
	}
	now := s.now().UnixMilli()
	if rec.ID == "" {
		rec.ID = fmt.Sprintf("gitrec_%s_%s_a%d", rec.IterationID, rec.TaskID, rec.AttemptNo)
	}
	rec.CommitsJSON = defaultJSONArray(rec.CommitsJSON)
	rec.CommittedFilesJSON = defaultJSONArray(rec.CommittedFilesJSON)
	rec.UncommittedFilesJSON = defaultJSONArray(rec.UncommittedFilesJSON)
	rec.ChangedFilesJSON = defaultJSONArray(rec.ChangedFilesJSON)
	rec.OutOfScopeFilesJSON = defaultJSONArray(rec.OutOfScopeFilesJSON)
	rec.ScopeAllowedJSON = defaultJSONArray(rec.ScopeAllowedJSON)
	rec.ScopeDeniedJSON = defaultJSONArray(rec.ScopeDeniedJSON)
	rec.ReportedCommitsJSON = defaultJSONArray(rec.ReportedCommitsJSON)
	rec.ViolationsJSON = defaultJSONArray(rec.ViolationsJSON)
	if rec.RecordedAt == 0 {
		rec.RecordedAt = now
	}
	rec.UpdatedAt = now
	if rec.RecordVersion <= 0 {
		rec.RecordVersion = 1
	}

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO task_git_records (
			id, iteration_id, task_id, attempt_no, worktree_id, host, repo_root, worktree_rel,
			branch, observed_branch, base_ref, base_commit, target_ref, target_ref_commit,
			merge_base_commit, head_commit, baseline_intact, baseline_drifted,
			commits_json, committed_files_json, uncommitted_files_json, changed_files_json,
			out_of_scope_files_json, scope_allowed_json, scope_denied_json,
			reported_commits_json, reported_mismatch,
			direct_accept_allowed, preserve_worktree, violations_json,
			record_version, recorded_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(iteration_id, task_id, attempt_no) DO UPDATE SET
			worktree_id = excluded.worktree_id,
			host = excluded.host,
			repo_root = excluded.repo_root,
			worktree_rel = excluded.worktree_rel,
			branch = excluded.branch,
			observed_branch = excluded.observed_branch,
			base_ref = excluded.base_ref,
			base_commit = excluded.base_commit,
			target_ref = excluded.target_ref,
			target_ref_commit = excluded.target_ref_commit,
			merge_base_commit = excluded.merge_base_commit,
			head_commit = excluded.head_commit,
			baseline_intact = excluded.baseline_intact,
			baseline_drifted = excluded.baseline_drifted,
			commits_json = excluded.commits_json,
			committed_files_json = excluded.committed_files_json,
			uncommitted_files_json = excluded.uncommitted_files_json,
			changed_files_json = excluded.changed_files_json,
			out_of_scope_files_json = excluded.out_of_scope_files_json,
			scope_allowed_json = excluded.scope_allowed_json,
			scope_denied_json = excluded.scope_denied_json,
			reported_commits_json = excluded.reported_commits_json,
			reported_mismatch = excluded.reported_mismatch,
			direct_accept_allowed = excluded.direct_accept_allowed,
			preserve_worktree = excluded.preserve_worktree,
			violations_json = excluded.violations_json,
			record_version = task_git_records.record_version + 1,
			updated_at = excluded.updated_at
	`,
		rec.ID, rec.IterationID, rec.TaskID, rec.AttemptNo, rec.WorktreeID, rec.Host, rec.RepoRoot, rec.WorktreeRel,
		rec.Branch, rec.ObservedBranch, rec.BaseRef, rec.BaseCommit, rec.TargetRef, rec.TargetRefCommit,
		rec.MergeBaseCommit, rec.HeadCommit, boolToInt(rec.BaselineIntact), boolToInt(rec.BaselineDrifted),
		rec.CommitsJSON, rec.CommittedFilesJSON, rec.UncommittedFilesJSON, rec.ChangedFilesJSON,
		rec.OutOfScopeFilesJSON, rec.ScopeAllowedJSON, rec.ScopeDeniedJSON,
		rec.ReportedCommitsJSON, boolToInt(rec.ReportedMismatch),
		boolToInt(rec.DirectAcceptAllowed), boolToInt(rec.PreserveWorktree), rec.ViolationsJSON,
		rec.RecordVersion, rec.RecordedAt, rec.UpdatedAt,
	)
	if err != nil {
		return TaskGitRecord{}, fmt.Errorf("upsert task_git_record: %w", err)
	}
	return s.GetTaskGitRecord(ctx, rec.IterationID, rec.TaskID, rec.AttemptNo)
}

const taskGitRecordSelectCols = `
	id, iteration_id, task_id, attempt_no, worktree_id, host, repo_root, worktree_rel,
	branch, observed_branch, base_ref, base_commit, target_ref, target_ref_commit,
	merge_base_commit, head_commit, baseline_intact, baseline_drifted,
	commits_json, committed_files_json, uncommitted_files_json, changed_files_json,
	out_of_scope_files_json, scope_allowed_json, scope_denied_json,
	reported_commits_json, reported_mismatch,
	direct_accept_allowed, preserve_worktree, violations_json,
	record_version, recorded_at, updated_at`

func (s *Store) GetTaskGitRecord(ctx context.Context, iterationID, taskID string, attemptNo int) (TaskGitRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+taskGitRecordSelectCols+`
		FROM task_git_records
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, iterationID, taskID, attemptNo)
	return scanTaskGitRecord(row)
}

func (s *Store) GetLatestTaskGitRecord(ctx context.Context, iterationID, taskID string) (TaskGitRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+taskGitRecordSelectCols+`
		FROM task_git_records
		WHERE iteration_id = ? AND task_id = ?
		ORDER BY attempt_no DESC
		LIMIT 1
	`, iterationID, taskID)
	return scanTaskGitRecord(row)
}

func (s *Store) ListTaskGitRecords(ctx context.Context, iterationID, taskID string) ([]TaskGitRecord, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if strings.TrimSpace(taskID) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT `+taskGitRecordSelectCols+`
			FROM task_git_records
			WHERE iteration_id = ? AND task_id = ?
			ORDER BY attempt_no ASC
		`, iterationID, taskID)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT `+taskGitRecordSelectCols+`
			FROM task_git_records
			WHERE iteration_id = ?
			ORDER BY recorded_at ASC, task_id ASC, attempt_no ASC
		`, iterationID)
	}
	if err != nil {
		return nil, fmt.Errorf("list task_git_records: %w", err)
	}
	defer rows.Close()

	out := make([]TaskGitRecord, 0)
	for rows.Next() {
		rec, scanErr := scanTaskGitRecord(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate task_git_records: %w", err)
	}
	return out, nil
}

func scanTaskGitRecord(sc rowScanner) (TaskGitRecord, error) {
	var rec TaskGitRecord
	var baselineIntact, baselineDrifted, reportedMismatch, directAccept, preserveWT int
	err := sc.Scan(
		&rec.ID, &rec.IterationID, &rec.TaskID, &rec.AttemptNo, &rec.WorktreeID,
		&rec.Host, &rec.RepoRoot, &rec.WorktreeRel,
		&rec.Branch, &rec.ObservedBranch, &rec.BaseRef, &rec.BaseCommit,
		&rec.TargetRef, &rec.TargetRefCommit, &rec.MergeBaseCommit, &rec.HeadCommit,
		&baselineIntact, &baselineDrifted,
		&rec.CommitsJSON, &rec.CommittedFilesJSON, &rec.UncommittedFilesJSON, &rec.ChangedFilesJSON,
		&rec.OutOfScopeFilesJSON, &rec.ScopeAllowedJSON, &rec.ScopeDeniedJSON,
		&rec.ReportedCommitsJSON, &reportedMismatch,
		&directAccept, &preserveWT, &rec.ViolationsJSON,
		&rec.RecordVersion, &rec.RecordedAt, &rec.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return TaskGitRecord{}, domain.ErrNotFound
	}
	if err != nil {
		return TaskGitRecord{}, fmt.Errorf("scan task_git_record: %w", err)
	}
	rec.BaselineIntact = baselineIntact != 0
	rec.BaselineDrifted = baselineDrifted != 0
	rec.ReportedMismatch = reportedMismatch != 0
	rec.DirectAcceptAllowed = directAccept != 0
	rec.PreserveWorktree = preserveWT != 0
	return rec, nil
}
