package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

type WorkspaceMode string

const (
	WorkspaceModeSharedDir   WorkspaceMode = "shared_dir"
	WorkspaceModeIsolatedDir WorkspaceMode = "isolated_dir"
	WorkspaceModeGitWorktree WorkspaceMode = "git_worktree"

	DefaultIsolatedRootRel  = ".fleetherd-iter/tasks"
	DefaultPreservedRootRel = ".fleetherd-iter/preserved"

	TaskWorkspaceStatusActive    = "active"
	TaskWorkspaceStatusPreserved = "preserved"
	TaskWorkspaceStatusCleaned   = "cleaned"
	TaskWorkspaceStatusReleased  = "released"
)

func (m WorkspaceMode) Valid() bool {
	switch m {
	case WorkspaceModeSharedDir, WorkspaceModeIsolatedDir, WorkspaceModeGitWorktree:
		return true
	default:
		return false
	}
}

// NormalizeWorkspaceRoot normalizes host/path comparisons across policies and task allocations.
func NormalizeWorkspaceRoot(root string) string {
	trimmed := strings.TrimSpace(root)
	if trimmed == "" {
		return ""
	}
	normalized := strings.ReplaceAll(trimmed, "\\", "/")
	clean := path.Clean(normalized)
	if clean == "." {
		return ""
	}
	return clean
}

// WorkspacePolicy configures how an iteration allocates task working directories across
// shared_dir (I17), isolated_dir (I18), and git_worktree (I19/I20).
type WorkspacePolicy struct {
	IterationID        string        `json:"iterationId"`
	Mode               WorkspaceMode `json:"mode"`
	Host               string        `json:"host"`
	BaseRoot           string        `json:"baseRoot"`
	AllowParallel      bool          `json:"allowParallel"`
	ParallelRiskAcked  bool          `json:"parallelRiskAcked"`
	ConflictRiskNotice string        `json:"conflictRiskNotice,omitempty"`
	IsolatedRootRel    string        `json:"isolatedRootRel,omitempty"`
	PreservedRootRel   string        `json:"preservedRootRel,omitempty"`
	UpdatedBy          string        `json:"updatedBy,omitempty"`
	UpdatedAt          int64         `json:"updatedAt"`
}

// TaskWorkspace persists the workspace allocation, baseline snapshot, diff, and
// deliverable preservation state for one (iteration, task, attempt).
type TaskWorkspace struct {
	ID                     string        `json:"id"`
	IterationID            string        `json:"iterationId"`
	TaskID                 string        `json:"taskId"`
	AttemptNo              int           `json:"attemptNo"`
	Mode                   WorkspaceMode `json:"mode"`
	Host                   string        `json:"host"`
	BaseRoot               string        `json:"baseRoot"`
	WorkDirRel             string        `json:"workDirRel,omitempty"`
	WorkDirAbs             string        `json:"workDirAbs"`
	GrantID                string        `json:"grantId,omitempty"`
	Status                 string        `json:"status"`
	AllowParallelSnapshot  bool          `json:"allowParallelSnapshot,omitempty"`
	InPlaceNotice          string        `json:"inPlaceNotice,omitempty"`
	BaselineSnapshotJSON   string        `json:"baselineSnapshotJson,omitempty"`
	BaselineCapturedAt     int64         `json:"baselineCapturedAt,omitempty"`
	BaselineTruncated      bool          `json:"baselineTruncated,omitempty"`
	LastDiffJSON           string        `json:"lastDiffJson,omitempty"`
	LastDiffAt             int64         `json:"lastDiffAt,omitempty"`
	PreservedDirRel        string        `json:"preservedDirRel,omitempty"`
	PreservedArtifactsJSON string        `json:"preservedArtifactsJson,omitempty"`
	PreservedAt            int64         `json:"preservedAt,omitempty"`
	CleanedAt              int64         `json:"cleanedAt,omitempty"`
	CreatedAt              int64         `json:"createdAt"`
	UpdatedAt              int64         `json:"updatedAt"`
}

// ActiveSharedDirOwner identifies an active dispatch claim occupying a shared directory.
type ActiveSharedDirOwner struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	ClaimID     int64  `json:"claimId"`
	AttemptNo   int    `json:"attemptNo"`
	Host        string `json:"host"`
	BaseRoot    string `json:"baseRoot"`
}

func (s *Store) UpsertWorkspacePolicy(ctx context.Context, p WorkspacePolicy) (WorkspacePolicy, error) {
	if strings.TrimSpace(p.IterationID) == "" || !p.Mode.Valid() {
		return WorkspacePolicy{}, fmt.Errorf("%w: iterationId and valid workspace mode are required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(p.Host) == "" {
		p.Host = "local"
	} else {
		p.Host = strings.TrimSpace(p.Host)
	}
	p.BaseRoot = NormalizeWorkspaceRoot(p.BaseRoot)
	if strings.TrimSpace(p.IsolatedRootRel) == "" {
		p.IsolatedRootRel = DefaultIsolatedRootRel
	}
	if strings.TrimSpace(p.PreservedRootRel) == "" {
		p.PreservedRootRel = DefaultPreservedRootRel
	}
	p.UpdatedAt = s.now().UnixMilli()

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO iteration_workspace_policies (
			iteration_id, mode, host, base_root, allow_parallel, parallel_risk_acked,
			conflict_risk_notice, isolated_root_rel, preserved_root_rel, updated_by, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(iteration_id) DO UPDATE SET
			mode = excluded.mode,
			host = excluded.host,
			base_root = excluded.base_root,
			allow_parallel = excluded.allow_parallel,
			parallel_risk_acked = excluded.parallel_risk_acked,
			conflict_risk_notice = excluded.conflict_risk_notice,
			isolated_root_rel = excluded.isolated_root_rel,
			preserved_root_rel = excluded.preserved_root_rel,
			updated_by = excluded.updated_by,
			updated_at = excluded.updated_at
	`,
		p.IterationID, string(p.Mode), p.Host, p.BaseRoot,
		boolToInt(p.AllowParallel), boolToInt(p.ParallelRiskAcked),
		p.ConflictRiskNotice, p.IsolatedRootRel, p.PreservedRootRel,
		strings.TrimSpace(p.UpdatedBy), p.UpdatedAt,
	)
	if err != nil {
		return WorkspacePolicy{}, fmt.Errorf("upsert iteration_workspace_policies: %w", err)
	}
	return p, nil
}

func (s *Store) GetWorkspacePolicy(ctx context.Context, iterationID string) (WorkspacePolicy, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, mode, host, base_root, allow_parallel, parallel_risk_acked,
		       conflict_risk_notice, isolated_root_rel, preserved_root_rel, updated_by, updated_at
		FROM iteration_workspace_policies
		WHERE iteration_id = ?
	`, iterationID)
	var (
		p                 WorkspacePolicy
		mode              string
		allowParallel     int
		parallelRiskAcked int
	)
	err := row.Scan(
		&p.IterationID, &mode, &p.Host, &p.BaseRoot, &allowParallel, &parallelRiskAcked,
		&p.ConflictRiskNotice, &p.IsolatedRootRel, &p.PreservedRootRel, &p.UpdatedBy, &p.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkspacePolicy{}, domain.ErrNotFound
	}
	if err != nil {
		return WorkspacePolicy{}, fmt.Errorf("scan iteration_workspace_policies: %w", err)
	}
	p.Mode = WorkspaceMode(mode)
	p.AllowParallel = allowParallel != 0
	p.ParallelRiskAcked = parallelRiskAcked != 0
	return p, nil
}

func (s *Store) UpsertTaskWorkspace(ctx context.Context, ws TaskWorkspace) (TaskWorkspace, error) {
	if strings.TrimSpace(ws.ID) == "" || strings.TrimSpace(ws.IterationID) == "" || strings.TrimSpace(ws.TaskID) == "" || ws.AttemptNo <= 0 {
		return TaskWorkspace{}, fmt.Errorf("%w: id, iterationId, taskId, and positive attemptNo are required", domain.ErrInvalidInput)
	}
	if !ws.Mode.Valid() {
		return TaskWorkspace{}, fmt.Errorf("%w: invalid workspace mode %q", domain.ErrInvalidInput, ws.Mode)
	}
	now := s.now().UnixMilli()
	if ws.CreatedAt == 0 {
		ws.CreatedAt = now
	}
	ws.UpdatedAt = now
	if strings.TrimSpace(ws.Host) == "" {
		ws.Host = "local"
	} else {
		ws.Host = strings.TrimSpace(ws.Host)
	}
	ws.BaseRoot = NormalizeWorkspaceRoot(ws.BaseRoot)
	ws.WorkDirAbs = NormalizeWorkspaceRoot(ws.WorkDirAbs)
	if strings.TrimSpace(ws.Status) == "" {
		ws.Status = TaskWorkspaceStatusActive
	}

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO task_workspaces (
			id, iteration_id, task_id, attempt_no, mode, host, base_root,
			work_dir_rel, work_dir_abs, grant_id, status,
			allow_parallel_snapshot, in_place_notice,
			baseline_snapshot_json, baseline_captured_at, baseline_truncated,
			last_diff_json, last_diff_at,
			preserved_dir_rel, preserved_artifacts_json, preserved_at,
			cleaned_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(iteration_id, task_id, attempt_no) DO UPDATE SET
			mode = excluded.mode,
			host = excluded.host,
			base_root = excluded.base_root,
			work_dir_rel = excluded.work_dir_rel,
			work_dir_abs = excluded.work_dir_abs,
			grant_id = excluded.grant_id,
			status = excluded.status,
			allow_parallel_snapshot = excluded.allow_parallel_snapshot,
			in_place_notice = excluded.in_place_notice,
			baseline_snapshot_json = excluded.baseline_snapshot_json,
			baseline_captured_at = excluded.baseline_captured_at,
			baseline_truncated = excluded.baseline_truncated,
			last_diff_json = excluded.last_diff_json,
			last_diff_at = excluded.last_diff_at,
			preserved_dir_rel = excluded.preserved_dir_rel,
			preserved_artifacts_json = excluded.preserved_artifacts_json,
			preserved_at = excluded.preserved_at,
			cleaned_at = excluded.cleaned_at,
			updated_at = excluded.updated_at
	`,
		ws.ID, ws.IterationID, ws.TaskID, ws.AttemptNo, string(ws.Mode), ws.Host, ws.BaseRoot,
		ws.WorkDirRel, ws.WorkDirAbs, ws.GrantID, ws.Status,
		boolToInt(ws.AllowParallelSnapshot), ws.InPlaceNotice,
		ws.BaselineSnapshotJSON, ws.BaselineCapturedAt, boolToInt(ws.BaselineTruncated),
		ws.LastDiffJSON, ws.LastDiffAt,
		ws.PreservedDirRel, ws.PreservedArtifactsJSON, ws.PreservedAt,
		ws.CleanedAt, ws.CreatedAt, ws.UpdatedAt,
	)
	if err != nil {
		return TaskWorkspace{}, fmt.Errorf("upsert task_workspaces: %w", err)
	}
	return s.GetTaskWorkspace(ctx, ws.IterationID, ws.TaskID, ws.AttemptNo)
}

func (s *Store) GetTaskWorkspace(ctx context.Context, iterationID, taskID string, attemptNo int) (TaskWorkspace, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, iteration_id, task_id, attempt_no, mode, host, base_root,
		       work_dir_rel, work_dir_abs, grant_id, status,
		       allow_parallel_snapshot, in_place_notice,
		       baseline_snapshot_json, baseline_captured_at, baseline_truncated,
		       last_diff_json, last_diff_at,
		       preserved_dir_rel, preserved_artifacts_json, preserved_at,
		       cleaned_at, created_at, updated_at
		FROM task_workspaces
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, iterationID, taskID, attemptNo)
	return scanTaskWorkspace(row)
}

func (s *Store) GetLatestTaskWorkspace(ctx context.Context, iterationID, taskID string) (TaskWorkspace, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, iteration_id, task_id, attempt_no, mode, host, base_root,
		       work_dir_rel, work_dir_abs, grant_id, status,
		       allow_parallel_snapshot, in_place_notice,
		       baseline_snapshot_json, baseline_captured_at, baseline_truncated,
		       last_diff_json, last_diff_at,
		       preserved_dir_rel, preserved_artifacts_json, preserved_at,
		       cleaned_at, created_at, updated_at
		FROM task_workspaces
		WHERE iteration_id = ? AND task_id = ?
		ORDER BY attempt_no DESC
		LIMIT 1
	`, iterationID, taskID)
	return scanTaskWorkspace(row)
}

func (s *Store) ListTaskWorkspaces(ctx context.Context, iterationID, taskID, status string) ([]TaskWorkspace, error) {
	query := `
		SELECT id, iteration_id, task_id, attempt_no, mode, host, base_root,
		       work_dir_rel, work_dir_abs, grant_id, status,
		       allow_parallel_snapshot, in_place_notice,
		       baseline_snapshot_json, baseline_captured_at, baseline_truncated,
		       last_diff_json, last_diff_at,
		       preserved_dir_rel, preserved_artifacts_json, preserved_at,
		       cleaned_at, created_at, updated_at
		FROM task_workspaces
		WHERE 1 = 1
	`
	args := make([]any, 0, 3)
	if strings.TrimSpace(iterationID) != "" {
		query += ` AND iteration_id = ?`
		args = append(args, strings.TrimSpace(iterationID))
	}
	if strings.TrimSpace(taskID) != "" {
		query += ` AND task_id = ?`
		args = append(args, strings.TrimSpace(taskID))
	}
	if strings.TrimSpace(status) != "" {
		query += ` AND status = ?`
		args = append(args, strings.TrimSpace(status))
	}
	query += ` ORDER BY created_at ASC, id ASC`

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("list task_workspaces: %w", err)
	}
	defer rows.Close()

	out := make([]TaskWorkspace, 0)
	for rows.Next() {
		item, err := scanTaskWorkspace(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate task_workspaces: %w", err)
	}
	return out, nil
}

// FindTaskWorkspacesByDir resolves which iteration/task/attempt owns a given host + directory path
// (exact match on work_dir_abs or preserved directory), surviving gateway/plugin restarts.
func (s *Store) FindTaskWorkspacesByDir(ctx context.Context, host, dirPath string) ([]TaskWorkspace, error) {
	h := strings.TrimSpace(host)
	if h == "" {
		h = "local"
	}
	norm := NormalizeWorkspaceRoot(dirPath)
	if norm == "" {
		return nil, fmt.Errorf("%w: dirPath is required", domain.ErrInvalidInput)
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, task_id, attempt_no, mode, host, base_root,
		       work_dir_rel, work_dir_abs, grant_id, status,
		       allow_parallel_snapshot, in_place_notice,
		       baseline_snapshot_json, baseline_captured_at, baseline_truncated,
		       last_diff_json, last_diff_at,
		       preserved_dir_rel, preserved_artifacts_json, preserved_at,
		       cleaned_at, created_at, updated_at
		FROM task_workspaces
		WHERE host = ? AND (work_dir_abs = ? OR (preserved_dir_rel != '' AND base_root || '/' || preserved_dir_rel = ?))
		ORDER BY created_at DESC, attempt_no DESC
	`, h, norm, norm)
	if err != nil {
		return nil, fmt.Errorf("find task_workspaces by dir: %w", err)
	}
	defer rows.Close()

	out := make([]TaskWorkspace, 0)
	for rows.Next() {
		item, err := scanTaskWorkspace(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate task_workspaces by dir: %w", err)
	}
	return out, nil
}

// ListActiveSharedDirOwners returns active dispatch claims whose iteration or task workspace
// targets the given (host, normalized baseRoot) in shared_dir mode.
// Iterations using a different directory are never returned, so serialization is strictly per-directory.
func (s *Store) ListActiveSharedDirOwners(ctx context.Context, host, baseRoot string) ([]ActiveSharedDirOwner, error) {
	h := strings.TrimSpace(host)
	if h == "" {
		h = "local"
	}
	norm := NormalizeWorkspaceRoot(baseRoot)
	if norm == "" {
		return nil, nil
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT dc.iteration_id, dc.task_id, dc.id, dc.attempt_no,
		       COALESCE(NULLIF(tw.host, ''), NULLIF(wp.host, ''), NULLIF(cfg.host, ''), 'local') AS eff_host,
		       COALESCE(NULLIF(tw.base_root, ''), NULLIF(wp.base_root, ''), NULLIF(cfg.cwd, ''), '') AS eff_root
		FROM dispatch_claims dc
		LEFT JOIN task_workspaces tw
		       ON tw.iteration_id = dc.iteration_id
		      AND tw.task_id = dc.task_id
		      AND tw.attempt_no = dc.attempt_no
		      AND dc.attempt_no > 0
		LEFT JOIN iteration_workspace_policies wp
		       ON wp.iteration_id = dc.iteration_id
		LEFT JOIN iteration_dispatch_configs cfg
		       ON cfg.iteration_id = dc.iteration_id
		WHERE dc.state IN ('claimed', 'dispatched')
		  AND COALESCE(NULLIF(tw.mode, ''), NULLIF(wp.mode, ''), CASE WHEN COALESCE(cfg.use_worktree, 0) != 0 THEN 'git_worktree' ELSE 'shared_dir' END) = 'shared_dir'
		ORDER BY dc.claimed_at ASC, dc.id ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("list active shared dir owners: %w", err)
	}
	defer rows.Close()

	out := make([]ActiveSharedDirOwner, 0)
	for rows.Next() {
		var item ActiveSharedDirOwner
		if err := rows.Scan(&item.IterationID, &item.TaskID, &item.ClaimID, &item.AttemptNo, &item.Host, &item.BaseRoot); err != nil {
			return nil, fmt.Errorf("scan active shared dir owner: %w", err)
		}
		item.BaseRoot = NormalizeWorkspaceRoot(item.BaseRoot)
		if item.Host == h && item.BaseRoot == norm {
			out = append(out, item)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate active shared dir owners: %w", err)
	}
	return out, nil
}

func (s *Store) UpdateTaskWorkspaceDiff(ctx context.Context, iterationID, taskID string, attemptNo int, diffJSON string) (TaskWorkspace, error) {
	now := s.now().UnixMilli()
	res, err := s.db.ExecContext(ctx, `
		UPDATE task_workspaces
		SET last_diff_json = ?, last_diff_at = ?, updated_at = ?
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, diffJSON, now, now, iterationID, taskID, attemptNo)
	if err != nil {
		return TaskWorkspace{}, fmt.Errorf("update task_workspace diff: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return TaskWorkspace{}, err
	}
	if n == 0 {
		return TaskWorkspace{}, domain.ErrNotFound
	}
	return s.GetTaskWorkspace(ctx, iterationID, taskID, attemptNo)
}

func (s *Store) UpdateTaskWorkspacePreserved(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	preservedDirRel, preservedArtifactsJSON string,
) (TaskWorkspace, error) {
	now := s.now().UnixMilli()
	res, err := s.db.ExecContext(ctx, `
		UPDATE task_workspaces
		SET status = CASE WHEN status = 'cleaned' THEN 'cleaned' ELSE ? END,
		    preserved_dir_rel = ?,
		    preserved_artifacts_json = ?,
		    preserved_at = ?,
		    updated_at = ?
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, TaskWorkspaceStatusPreserved, preservedDirRel, preservedArtifactsJSON, now, now, iterationID, taskID, attemptNo)
	if err != nil {
		return TaskWorkspace{}, fmt.Errorf("update task_workspace preserved: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return TaskWorkspace{}, err
	}
	if n == 0 {
		return TaskWorkspace{}, domain.ErrNotFound
	}
	return s.GetTaskWorkspace(ctx, iterationID, taskID, attemptNo)
}

func (s *Store) UpdateTaskWorkspaceCleaned(ctx context.Context, iterationID, taskID string, attemptNo int) (TaskWorkspace, error) {
	now := s.now().UnixMilli()
	res, err := s.db.ExecContext(ctx, `
		UPDATE task_workspaces
		SET status = ?, cleaned_at = ?, updated_at = ?
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, TaskWorkspaceStatusCleaned, now, now, iterationID, taskID, attemptNo)
	if err != nil {
		return TaskWorkspace{}, fmt.Errorf("update task_workspace cleaned: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return TaskWorkspace{}, err
	}
	if n == 0 {
		return TaskWorkspace{}, domain.ErrNotFound
	}
	return s.GetTaskWorkspace(ctx, iterationID, taskID, attemptNo)
}

// RelocateArtifactLocation updates a preserved artifact's workspace_root and rel_path
// while keeping ref_id, digest, and size_bytes intact so downstream readers and verifiers
// continue resolving the stable reference after temporary isolated-dir cleanup.
func (s *Store) RelocateArtifactLocation(ctx context.Context, refID, host, workspaceRoot, relPath, note string) (TaskArtifact, error) {
	now := s.now().UnixMilli()
	res, err := s.db.ExecContext(ctx, `
		UPDATE task_artifacts
		SET host = ?, workspace_root = ?, rel_path = ?, last_check_note = ?, updated_at = ?, verified_at = ?
		WHERE ref_id = ?
	`, strings.TrimSpace(host), NormalizeWorkspaceRoot(workspaceRoot), relPath, note, now, now, refID)
	if err != nil {
		return TaskArtifact{}, fmt.Errorf("relocate artifact location: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return TaskArtifact{}, err
	}
	if n == 0 {
		return TaskArtifact{}, domain.ErrNotFound
	}
	return s.GetArtifact(ctx, refID)
}

func scanTaskWorkspace(sc rowScanner) (TaskWorkspace, error) {
	var (
		ws                    TaskWorkspace
		mode                  string
		allowParallelSnapshot int
		baselineTruncated     int
	)
	err := sc.Scan(
		&ws.ID, &ws.IterationID, &ws.TaskID, &ws.AttemptNo, &mode, &ws.Host, &ws.BaseRoot,
		&ws.WorkDirRel, &ws.WorkDirAbs, &ws.GrantID, &ws.Status,
		&allowParallelSnapshot, &ws.InPlaceNotice,
		&ws.BaselineSnapshotJSON, &ws.BaselineCapturedAt, &baselineTruncated,
		&ws.LastDiffJSON, &ws.LastDiffAt,
		&ws.PreservedDirRel, &ws.PreservedArtifactsJSON, &ws.PreservedAt,
		&ws.CleanedAt, &ws.CreatedAt, &ws.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return TaskWorkspace{}, domain.ErrNotFound
	}
	if err != nil {
		return TaskWorkspace{}, fmt.Errorf("scan task_workspace: %w", err)
	}
	ws.Mode = WorkspaceMode(mode)
	ws.AllowParallelSnapshot = allowParallelSnapshot != 0
	ws.BaselineTruncated = baselineTruncated != 0
	return ws, nil
}
