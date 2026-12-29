package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const (
	NonGitLandingStatusLanded   = "landed"
	NonGitLandingStatusTampered = "tampered"
	NonGitLandingStatusFailed   = "failed"

	SessionCollapseStatusPending   = "pending"
	SessionCollapseStatusCollapsed = "collapsed"
	SessionCollapseStatusExempt    = "exempt"

	SessionCollapseExemptAbnormal       = "abnormal"
	SessionCollapseExemptWaitingHuman   = "waiting_human"
	SessionCollapseExemptHumanTakenOver = "human_taken_over"
	SessionCollapseExemptActive         = "active"
	SessionCollapseExemptDisabled       = "policy_disabled"

	DefaultSessionCollapseDelaySeconds = 300
)

type NonGitLandingConfig struct {
	IterationID             string `json:"iterationId"`
	AutoCleanupIsolated     bool   `json:"autoCleanupIsolated"`
	VerifyArtifactsAtAccept bool   `json:"verifyArtifactsAtAccept"`
	UpdatedBy               string `json:"updatedBy,omitempty"`
	UpdatedAt               int64  `json:"updatedAt"`
}

type NonGitLandingRun struct {
	ID                   string        `json:"id"`
	IterationID          string        `json:"iterationId"`
	TaskID               string        `json:"taskId"`
	AttemptNo            int           `json:"attemptNo"`
	WorkspaceMode        WorkspaceMode `json:"workspaceMode"`
	Status               string        `json:"status"`
	Reason               string        `json:"reason,omitempty"`
	Detail               string        `json:"detail,omitempty"`
	Actor                string        `json:"actor,omitempty"`
	PreservedDirRel      string        `json:"preservedDirRel,omitempty"`
	PreservedCount       int           `json:"preservedCount"`
	CleanedIsolated      bool          `json:"cleanedIsolated"`
	DiffSummaryJSON      string        `json:"diffSummaryJson,omitempty"`
	ArtifactManifestHash string        `json:"artifactManifestHash,omitempty"`
	CreatedAt            int64         `json:"createdAt"`
	UpdatedAt            int64         `json:"updatedAt"`
}

type SessionCollapsePolicy struct {
	IterationID  string `json:"iterationId"`
	Enabled      bool   `json:"enabled"`
	DelaySeconds int    `json:"delaySeconds"`
	UpdatedBy    string `json:"updatedBy,omitempty"`
	UpdatedAt    int64  `json:"updatedAt"`
}

type SessionCollapseState struct {
	IterationID                      string `json:"iterationId"`
	TaskID                           string `json:"taskId"`
	AttemptNo                        int    `json:"attemptNo"`
	TopicID                          string `json:"topicId,omitempty"`
	Status                           string `json:"status"`
	ExemptReason                     string `json:"exemptReason,omitempty"`
	CompletedAt                      int64  `json:"completedAt"`
	CollapseAfterAt                  int64  `json:"collapseAfterAt"`
	CollapsedAt                      int64  `json:"collapsedAt"`
	GatewayClosed                    bool   `json:"gatewayClosed"`
	SidebarCollapsePendingGatewayAPI bool   `json:"sidebarCollapsePendingGatewayApi"`
	UpdatedAt                        int64  `json:"updatedAt"`
}

func (s *Store) UpsertNonGitLandingConfig(ctx context.Context, cfg NonGitLandingConfig) (NonGitLandingConfig, error) {
	if strings.TrimSpace(cfg.IterationID) == "" {
		return NonGitLandingConfig{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	now := s.now().UnixMilli()
	if cfg.UpdatedAt == 0 {
		cfg.UpdatedAt = now
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO nongit_landing_configs (
			iteration_id, auto_cleanup_isolated, verify_artifacts_at_accept, updated_by, updated_at
		) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(iteration_id) DO UPDATE SET
			auto_cleanup_isolated = excluded.auto_cleanup_isolated,
			verify_artifacts_at_accept = excluded.verify_artifacts_at_accept,
			updated_by = excluded.updated_by,
			updated_at = excluded.updated_at
	`, cfg.IterationID, boolToInt(cfg.AutoCleanupIsolated), boolToInt(cfg.VerifyArtifactsAtAccept), cfg.UpdatedBy, cfg.UpdatedAt)
	if err != nil {
		return NonGitLandingConfig{}, err
	}
	return cfg, nil
}

func (s *Store) GetNonGitLandingConfig(ctx context.Context, iterationID string) (NonGitLandingConfig, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, auto_cleanup_isolated, verify_artifacts_at_accept, updated_by, updated_at
		FROM nongit_landing_configs
		WHERE iteration_id = ?
	`, iterationID)
	var cfg NonGitLandingConfig
	var autoClean, verifyAccept int
	err := row.Scan(&cfg.IterationID, &autoClean, &verifyAccept, &cfg.UpdatedBy, &cfg.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return NonGitLandingConfig{
			IterationID:             iterationID,
			AutoCleanupIsolated:     true,
			VerifyArtifactsAtAccept: true,
		}, nil
	}
	if err != nil {
		return NonGitLandingConfig{}, err
	}
	cfg.AutoCleanupIsolated = autoClean != 0
	cfg.VerifyArtifactsAtAccept = verifyAccept != 0
	return cfg, nil
}

func (s *Store) CreateNonGitLandingRun(ctx context.Context, run NonGitLandingRun) (NonGitLandingRun, error) {
	if strings.TrimSpace(run.ID) == "" || strings.TrimSpace(run.IterationID) == "" || strings.TrimSpace(run.TaskID) == "" {
		return NonGitLandingRun{}, fmt.Errorf("%w: id, iterationId, and taskId are required", domain.ErrInvalidInput)
	}
	now := s.now().UnixMilli()
	if run.CreatedAt == 0 {
		run.CreatedAt = now
	}
	if run.UpdatedAt == 0 {
		run.UpdatedAt = now
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO nongit_landing_runs (
			id, iteration_id, task_id, attempt_no, workspace_mode, status, reason, detail, actor,
			preserved_dir_rel, preserved_count, cleaned_isolated, diff_summary_json, artifact_manifest_hash,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, run.ID, run.IterationID, run.TaskID, run.AttemptNo, string(run.WorkspaceMode), run.Status,
		run.Reason, run.Detail, run.Actor, run.PreservedDirRel, run.PreservedCount,
		boolToInt(run.CleanedIsolated), run.DiffSummaryJSON, run.ArtifactManifestHash,
		run.CreatedAt, run.UpdatedAt)
	if err != nil {
		return NonGitLandingRun{}, err
	}
	return run, nil
}

func (s *Store) GetLatestNonGitLandingRun(ctx context.Context, iterationID, taskID string, attemptNo int) (NonGitLandingRun, error) {
	var row *sql.Row
	if attemptNo > 0 {
		row = s.db.QueryRowContext(ctx, `
			SELECT id, iteration_id, task_id, attempt_no, workspace_mode, status, reason, detail, actor,
			       preserved_dir_rel, preserved_count, cleaned_isolated, diff_summary_json, artifact_manifest_hash,
			       created_at, updated_at
			FROM nongit_landing_runs
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
			ORDER BY created_at DESC, rowid DESC
			LIMIT 1
		`, iterationID, taskID, attemptNo)
	} else {
		row = s.db.QueryRowContext(ctx, `
			SELECT id, iteration_id, task_id, attempt_no, workspace_mode, status, reason, detail, actor,
			       preserved_dir_rel, preserved_count, cleaned_isolated, diff_summary_json, artifact_manifest_hash,
			       created_at, updated_at
			FROM nongit_landing_runs
			WHERE iteration_id = ? AND task_id = ?
			ORDER BY created_at DESC, rowid DESC
			LIMIT 1
		`, iterationID, taskID)
	}
	return scanNonGitLandingRun(row)
}

func (s *Store) ListNonGitLandingRuns(ctx context.Context, iterationID, taskID string, limit int) ([]NonGitLandingRun, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var (
		rows *sql.Rows
		err  error
	)
	if strings.TrimSpace(taskID) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, iteration_id, task_id, attempt_no, workspace_mode, status, reason, detail, actor,
			       preserved_dir_rel, preserved_count, cleaned_isolated, diff_summary_json, artifact_manifest_hash,
			       created_at, updated_at
			FROM nongit_landing_runs
			WHERE iteration_id = ? AND task_id = ?
			ORDER BY created_at DESC, rowid DESC
			LIMIT ?
		`, iterationID, taskID, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, iteration_id, task_id, attempt_no, workspace_mode, status, reason, detail, actor,
			       preserved_dir_rel, preserved_count, cleaned_isolated, diff_summary_json, artifact_manifest_hash,
			       created_at, updated_at
			FROM nongit_landing_runs
			WHERE iteration_id = ?
			ORDER BY created_at DESC, rowid DESC
			LIMIT ?
		`, iterationID, limit)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := make([]NonGitLandingRun, 0)
	for rows.Next() {
		rec, serr := scanNonGitLandingRun(rows)
		if serr != nil {
			return nil, serr
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func scanNonGitLandingRun(sc interface{ Scan(dest ...any) error }) (NonGitLandingRun, error) {
	var rec NonGitLandingRun
	var mode string
	var cleaned int
	err := sc.Scan(
		&rec.ID, &rec.IterationID, &rec.TaskID, &rec.AttemptNo, &mode, &rec.Status,
		&rec.Reason, &rec.Detail, &rec.Actor, &rec.PreservedDirRel, &rec.PreservedCount,
		&cleaned, &rec.DiffSummaryJSON, &rec.ArtifactManifestHash, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return NonGitLandingRun{}, domain.ErrNotFound
	}
	if err != nil {
		return NonGitLandingRun{}, err
	}
	rec.WorkspaceMode = WorkspaceMode(mode)
	rec.CleanedIsolated = cleaned != 0
	return rec, nil
}

func (s *Store) UpsertSessionCollapsePolicy(ctx context.Context, p SessionCollapsePolicy) (SessionCollapsePolicy, error) {
	if strings.TrimSpace(p.IterationID) == "" {
		return SessionCollapsePolicy{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if p.DelaySeconds < 0 {
		return SessionCollapsePolicy{}, fmt.Errorf("%w: delaySeconds must be >= 0", domain.ErrInvalidInput)
	}
	now := s.now().UnixMilli()
	if p.UpdatedAt == 0 {
		p.UpdatedAt = now
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO session_collapse_policies (
			iteration_id, enabled, delay_seconds, updated_by, updated_at
		) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(iteration_id) DO UPDATE SET
			enabled = excluded.enabled,
			delay_seconds = excluded.delay_seconds,
			updated_by = excluded.updated_by,
			updated_at = excluded.updated_at
	`, p.IterationID, boolToInt(p.Enabled), p.DelaySeconds, p.UpdatedBy, p.UpdatedAt)
	if err != nil {
		return SessionCollapsePolicy{}, err
	}
	return p, nil
}

func (s *Store) GetSessionCollapsePolicy(ctx context.Context, iterationID string) (SessionCollapsePolicy, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, enabled, delay_seconds, updated_by, updated_at
		FROM session_collapse_policies
		WHERE iteration_id = ?
	`, iterationID)
	var p SessionCollapsePolicy
	var enabled int
	err := row.Scan(&p.IterationID, &enabled, &p.DelaySeconds, &p.UpdatedBy, &p.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return SessionCollapsePolicy{
			IterationID:  iterationID,
			Enabled:      true,
			DelaySeconds: DefaultSessionCollapseDelaySeconds,
		}, nil
	}
	if err != nil {
		return SessionCollapsePolicy{}, err
	}
	p.Enabled = enabled != 0
	return p, nil
}

func (s *Store) UpsertSessionCollapseState(ctx context.Context, st SessionCollapseState) (SessionCollapseState, error) {
	if strings.TrimSpace(st.IterationID) == "" || strings.TrimSpace(st.TaskID) == "" || st.AttemptNo == 0 {
		return SessionCollapseState{}, fmt.Errorf("%w: iterationId, taskId, and non-zero attemptNo are required", domain.ErrInvalidInput)
	}
	now := s.now().UnixMilli()
	if st.UpdatedAt == 0 {
		st.UpdatedAt = now
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO session_collapse_states (
			iteration_id, task_id, attempt_no, topic_id, status, exempt_reason,
			completed_at, collapse_after_at, collapsed_at, gateway_closed,
			sidebar_collapse_pending_gateway_api, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(iteration_id, task_id, attempt_no) DO UPDATE SET
			topic_id = excluded.topic_id,
			status = excluded.status,
			exempt_reason = excluded.exempt_reason,
			completed_at = excluded.completed_at,
			collapse_after_at = excluded.collapse_after_at,
			collapsed_at = excluded.collapsed_at,
			gateway_closed = excluded.gateway_closed,
			sidebar_collapse_pending_gateway_api = excluded.sidebar_collapse_pending_gateway_api,
			updated_at = excluded.updated_at
	`, st.IterationID, st.TaskID, st.AttemptNo, st.TopicID, st.Status, st.ExemptReason,
		st.CompletedAt, st.CollapseAfterAt, st.CollapsedAt, boolToInt(st.GatewayClosed),
		boolToInt(st.SidebarCollapsePendingGatewayAPI), st.UpdatedAt)
	if err != nil {
		return SessionCollapseState{}, err
	}
	return st, nil
}

func (s *Store) GetSessionCollapseState(ctx context.Context, iterationID, taskID string, attemptNo int) (SessionCollapseState, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, task_id, attempt_no, topic_id, status, exempt_reason,
		       completed_at, collapse_after_at, collapsed_at, gateway_closed,
		       sidebar_collapse_pending_gateway_api, updated_at
		FROM session_collapse_states
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, iterationID, taskID, attemptNo)
	return scanSessionCollapseState(row)
}

func (s *Store) ListSessionCollapseStates(ctx context.Context, iterationID, status string) ([]SessionCollapseState, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if strings.TrimSpace(status) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT iteration_id, task_id, attempt_no, topic_id, status, exempt_reason,
			       completed_at, collapse_after_at, collapsed_at, gateway_closed,
			       sidebar_collapse_pending_gateway_api, updated_at
			FROM session_collapse_states
			WHERE iteration_id = ? AND status = ?
			ORDER BY updated_at DESC, task_id ASC, attempt_no DESC
		`, iterationID, status)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT iteration_id, task_id, attempt_no, topic_id, status, exempt_reason,
			       completed_at, collapse_after_at, collapsed_at, gateway_closed,
			       sidebar_collapse_pending_gateway_api, updated_at
			FROM session_collapse_states
			WHERE iteration_id = ?
			ORDER BY updated_at DESC, task_id ASC, attempt_no DESC
		`, iterationID)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]SessionCollapseState, 0)
	for rows.Next() {
		st, serr := scanSessionCollapseState(rows)
		if serr != nil {
			return nil, serr
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

func (s *Store) ListDueSessionCollapses(ctx context.Context, nowMs int64, iterationID string) ([]SessionCollapseState, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if strings.TrimSpace(iterationID) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT iteration_id, task_id, attempt_no, topic_id, status, exempt_reason,
			       completed_at, collapse_after_at, collapsed_at, gateway_closed,
			       sidebar_collapse_pending_gateway_api, updated_at
			FROM session_collapse_states
			WHERE status = ? AND collapse_after_at <= ? AND iteration_id = ?
			ORDER BY collapse_after_at ASC
		`, SessionCollapseStatusPending, nowMs, iterationID)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT iteration_id, task_id, attempt_no, topic_id, status, exempt_reason,
			       completed_at, collapse_after_at, collapsed_at, gateway_closed,
			       sidebar_collapse_pending_gateway_api, updated_at
			FROM session_collapse_states
			WHERE status = ? AND collapse_after_at <= ?
			ORDER BY collapse_after_at ASC
		`, SessionCollapseStatusPending, nowMs)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]SessionCollapseState, 0)
	for rows.Next() {
		st, serr := scanSessionCollapseState(rows)
		if serr != nil {
			return nil, serr
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

func scanSessionCollapseState(sc interface{ Scan(dest ...any) error }) (SessionCollapseState, error) {
	var st SessionCollapseState
	var gwClosed, sidebarPending int
	err := sc.Scan(
		&st.IterationID, &st.TaskID, &st.AttemptNo, &st.TopicID, &st.Status, &st.ExemptReason,
		&st.CompletedAt, &st.CollapseAfterAt, &st.CollapsedAt, &gwClosed, &sidebarPending, &st.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return SessionCollapseState{}, domain.ErrNotFound
	}
	if err != nil {
		return SessionCollapseState{}, err
	}
	st.GatewayClosed = gwClosed != 0
	st.SidebarCollapsePendingGatewayAPI = sidebarPending != 0
	return st, nil
}

// ListUnscheduledTerminalVerificationRuns returns terminal verification runs with a topicId
// that do not yet have a corresponding session_collapse_states row (keyed by attempt_no = -verification_no).
func (s *Store) ListUnscheduledTerminalVerificationRuns(ctx context.Context, iterationID string) ([]VerificationRun, error) {
	var (
		rows *sql.Rows
		err  error
	)
	base := `
		SELECT v.iteration_id, v.task_id, v.verification_no, v.attempt_no, v.topic_id,
		       v.outcome, v.control_status, v.finished_at
		FROM verification_runs v
		LEFT JOIN session_collapse_states s
		  ON s.iteration_id = v.iteration_id
		 AND s.task_id = v.task_id
		 AND s.attempt_no = -v.verification_no
		WHERE s.iteration_id IS NULL
		  AND v.topic_id != ''
		  AND v.outcome IN ('passed', 'rejected', 'invalidated')
		  AND v.control_status != 'taken_over'
	`
	if strings.TrimSpace(iterationID) != "" {
		rows, err = s.db.QueryContext(ctx, base+` AND v.iteration_id = ? ORDER BY v.finished_at ASC`, strings.TrimSpace(iterationID))
	} else {
		rows, err = s.db.QueryContext(ctx, base+` ORDER BY v.finished_at ASC`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []VerificationRun
	for rows.Next() {
		var r VerificationRun
		var outcome string
		if err := rows.Scan(&r.IterationID, &r.TaskID, &r.VerificationNo, &r.AttemptNo, &r.TopicID, &outcome, &r.ControlStatus, &r.FinishedAt); err != nil {
			return nil, err
		}
		r.Outcome = VerificationOutcome(outcome)
		out = append(out, r)
	}
	return out, rows.Err()
}
