package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// RecoveryState represents the persisted recovery/failover lifecycle of one task.
type RecoveryState string

const (
	RecoveryStateNormal                RecoveryState = "normal"
	RecoveryStateBackoffWaiting        RecoveryState = "backoff_waiting"
	RecoveryStateReconciling           RecoveryState = "reconciling"
	RecoveryStateWaitingHumanReconcile RecoveryState = "waiting_human_reconcile"
	RecoveryStateHandoffPending        RecoveryState = "handoff_pending"
	RecoveryStateWaitingCandidates     RecoveryState = "waiting_candidates"
	RecoveryStateResumed               RecoveryState = "resumed"
	RecoveryStateExhausted             RecoveryState = "exhausted"
	// Waiting for the person's permission for the iteration, taken back while the job was under way.
	RecoveryStateWaitingAuthorization RecoveryState = "waiting_authorization"
)

// RecoveryWaitingStates are the states in which recovery itself takes the next step: nobody else starts anything for the
// task's stage meanwhile.
var RecoveryWaitingStates = []RecoveryState{
	RecoveryStateBackoffWaiting, RecoveryStateHandoffPending, RecoveryStateWaitingCandidates, RecoveryStateWaitingAuthorization,
}

// Waits reports whether s is one of RecoveryWaitingStates.
func (s RecoveryState) Waits() bool { return slices.Contains(RecoveryWaitingStates, s) }

// RecoveryStage is the part of a job that failed, and the only part that is done again.
type RecoveryStage string

const (
	RecoveryStageWork   RecoveryStage = "work"
	RecoveryStageReview RecoveryStage = "review"
	RecoveryStageLand   RecoveryStage = "land"
)

// AgentHealthRecord persists an agent's observed availability and cooldown window.
type AgentHealthRecord struct {
	AgentID             string `json:"agentId"`
	Status              string `json:"status"`
	Reason              string `json:"reason,omitempty"`
	FailureCategory     string `json:"failureCategory,omitempty"`
	LastError           string `json:"lastError,omitempty"`
	CooldownUntil       int64  `json:"cooldownUntil,omitempty"`
	NextCheckAt         int64  `json:"nextCheckAt,omitempty"`
	CheckCount          int    `json:"checkCount,omitempty"`
	ProbeInFlightTaskID string `json:"probeInFlightTaskId,omitempty"`
	FailedJob           string `json:"failedJob,omitempty"` // the one job that failed with it since it last did one
	FailedAt            int64  `json:"failedAt,omitempty"`
	UpdatedAt           int64  `json:"updatedAt"`
}

// TaskRecoveryRecord persists per-task backoff, unknown-outcome reconciliation, and handoff state.
type TaskRecoveryRecord struct {
	IterationID string        `json:"iterationId"`
	TaskID      string        `json:"taskId"`
	Stage       RecoveryStage `json:"stage"`
	State       RecoveryState `json:"state"`
	// LastAttemptNo numbers the try that failed: the attempt, the verification or the acceptance, by Stage.
	LastAttemptNo int `json:"lastAttemptNo"`
	// TriedAgentsJSON lists who has had this stage since it last went well.
	TriedAgentsJSON        string `json:"triedAgentsJson,omitempty"`
	LastAgentID            string `json:"lastAgentId,omitempty"`
	FailureClass           string `json:"failureClass,omitempty"`
	FailureReason          string `json:"failureReason,omitempty"`
	LastError              string `json:"lastError,omitempty"`
	ExternalEffectRisk     int    `json:"externalEffectRisk,omitempty"`
	OperationID            string `json:"operationId,omitempty"`
	RetryCount             int    `json:"retryCount"`
	MaxRetries             int    `json:"maxRetries"`
	NextRetryAt            int64  `json:"nextRetryAt,omitempty"`
	HandoffCount           int    `json:"handoffCount"`
	PreservedCwd           string `json:"preservedCwd,omitempty"`
	PreservedWorktreeRel   string `json:"preservedWorktreeRel,omitempty"`
	PreservedTopicID       string `json:"preservedTopicId,omitempty"`
	PreservedSummary       string `json:"preservedSummary,omitempty"`
	PreservedArtifactsJSON string `json:"preservedArtifactsJson,omitempty"`
	SiteSnapshotJSON       string `json:"siteSnapshotJson,omitempty"`
	ResumeToken            string `json:"resumeToken,omitempty"`
	Version                int    `json:"version"`
	UpdatedAt              int64  `json:"updatedAt"`
}

// RecoveryAuditEntry records one idempotent classification, reconciliation, handoff, or resume action.
type RecoveryAuditEntry struct {
	ID          string `json:"id"`
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	AttemptNo   int    `json:"attemptNo,omitempty"`
	Action      string `json:"action"`
	FromAgentID string `json:"fromAgentId,omitempty"`
	ToAgentID   string `json:"toAgentId,omitempty"`
	DetailJSON  string `json:"detailJson,omitempty"`
	CreatedAt   int64  `json:"createdAt"`
}

// UpsertAgentHealth writes or updates an agent's persisted availability state.
func (s *Store) UpsertAgentHealth(ctx context.Context, rec AgentHealthRecord) (AgentHealthRecord, error) {
	if strings.TrimSpace(rec.AgentID) == "" {
		return AgentHealthRecord{}, fmt.Errorf("%w: agentId is required", domain.ErrInvalidInput)
	}
	if rec.Status == "" {
		rec.Status = "available"
	}
	rec.UpdatedAt = s.now().UnixMilli()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO agent_health (
			agent_id, status, reason, failure_category, last_error,
			cooldown_until, next_check_at, check_count, probe_in_flight_task_id, failed_job, failed_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(agent_id) DO UPDATE SET
			status = excluded.status,
			reason = excluded.reason,
			failure_category = excluded.failure_category,
			last_error = excluded.last_error,
			cooldown_until = excluded.cooldown_until,
			next_check_at = excluded.next_check_at,
			check_count = excluded.check_count,
			probe_in_flight_task_id = excluded.probe_in_flight_task_id,
			failed_job = excluded.failed_job,
			failed_at = excluded.failed_at,
			updated_at = excluded.updated_at
	`,
		rec.AgentID, rec.Status, rec.Reason, rec.FailureCategory, rec.LastError,
		rec.CooldownUntil, rec.NextCheckAt, rec.CheckCount, rec.ProbeInFlightTaskID, rec.FailedJob, rec.FailedAt, rec.UpdatedAt,
	)
	if err != nil {
		return AgentHealthRecord{}, fmt.Errorf("upsert agent_health: %w", err)
	}
	return rec, nil
}

// GetAgentHealth retrieves an agent's persisted health state, or domain.ErrNotFound.
func (s *Store) GetAgentHealth(ctx context.Context, agentID string) (AgentHealthRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT agent_id, status, reason, failure_category, last_error,
		       cooldown_until, next_check_at, check_count, probe_in_flight_task_id, failed_job, failed_at, updated_at
		FROM agent_health
		WHERE agent_id = ?
	`, agentID)
	var rec AgentHealthRecord
	if err := row.Scan(
		&rec.AgentID, &rec.Status, &rec.Reason, &rec.FailureCategory, &rec.LastError,
		&rec.CooldownUntil, &rec.NextCheckAt, &rec.CheckCount, &rec.ProbeInFlightTaskID, &rec.FailedJob, &rec.FailedAt, &rec.UpdatedAt,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return AgentHealthRecord{}, domain.ErrNotFound
		}
		return AgentHealthRecord{}, fmt.Errorf("get agent_health: %w", err)
	}
	return rec, nil
}

// ListAgentHealth returns all persisted agent health records ordered by agent_id.
func (s *Store) ListAgentHealth(ctx context.Context) ([]AgentHealthRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT agent_id, status, reason, failure_category, last_error,
		       cooldown_until, next_check_at, check_count, probe_in_flight_task_id, failed_job, failed_at, updated_at
		FROM agent_health
		ORDER BY agent_id ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("list agent_health: %w", err)
	}
	defer rows.Close()

	var out []AgentHealthRecord
	for rows.Next() {
		var rec AgentHealthRecord
		if err := rows.Scan(
			&rec.AgentID, &rec.Status, &rec.Reason, &rec.FailureCategory, &rec.LastError,
			&rec.CooldownUntil, &rec.NextCheckAt, &rec.CheckCount, &rec.ProbeInFlightTaskID, &rec.FailedJob, &rec.FailedAt, &rec.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan agent_health: %w", err)
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// AgentIn is what an agent's failures in one iteration are on record under. What the gateway says of it is under its own id.
func AgentIn(iterationID, agentID string) string { return iterationID + "/" + agentID }

// AgentHealthIn returns the agents that are not simply well for an iteration: what the gateway said of them goes before
// what their failures there came to. Failures on record under an agent's own id are of a version before, and past.
func (s *Store) AgentHealthIn(ctx context.Context, iterationID string, nowMs int64) (map[string]AgentHealthRecord, error) {
	all, err := s.ListAgentHealth(ctx)
	if err != nil {
		return nil, err
	}
	out := make(map[string]AgentHealthRecord, len(all))
	for _, h := range all {
		id, here := strings.CutPrefix(h.AgentID, iterationID+"/")
		_, said := out[id]
		switch {
		case h.Status == "available":
		case here && !said, !here && !strings.Contains(id, "/") && h.FailureCategory == "" && h.CooldownUntil > nowMs:
			out[id] = h
		}
	}
	return out, nil
}

// ClaimAgentProbeLock gives one job the trial of an agent whose rest is over. True only for the caller that got it.
func (s *Store) ClaimAgentProbeLock(ctx context.Context, agentID, taskID string, nowMs int64) (bool, error) {
	if strings.TrimSpace(agentID) == "" || strings.TrimSpace(taskID) == "" {
		return false, fmt.Errorf("%w: agentId and taskId are required", domain.ErrInvalidInput)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE agent_health
		SET probe_in_flight_task_id = ?, updated_at = ?
		WHERE agent_id = ?
		  AND status <> 'available'
		  AND probe_in_flight_task_id = ''
		  AND cooldown_until <= ?
	`, taskID, nowMs, agentID, nowMs)
	if err != nil {
		return false, fmt.Errorf("claim agent probe lock: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n == 1, nil
}

// AgentAtWork reports whether an agent has a slot, a work session or a review of a task, or is just getting one.
func (s *Store) AgentAtWork(ctx context.Context, agentID, iterationID, taskID string) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `
		SELECT (SELECT COUNT(1) FROM dispatch_claims WHERE iteration_id = ?1 AND task_id = ?2 AND agent_id = ?3 AND state IN ('claimed', 'dispatched'))
		     + (SELECT COUNT(1) FROM attempt_sessions WHERE iteration_id = ?1 AND task_id = ?2 AND agent_id = ?3 AND state IN ('opening', 'running', 'reminding', 'paused', 'taken_over'))
		     + (SELECT COUNT(1) FROM verification_runs WHERE iteration_id = ?1 AND task_id = ?2 AND agent_id = ?3 AND outcome IN ('opening', 'running', 'paused', 'taken_over'))
	`, iterationID, taskID, agentID).Scan(&n)
	if err != nil {
		return false, fmt.Errorf("look whether an agent is at work: %w", err)
	}
	return n > 0, nil
}

// UpsertTaskRecovery persists a task's recovery/failover state.
func (s *Store) UpsertTaskRecovery(ctx context.Context, rec TaskRecoveryRecord) (TaskRecoveryRecord, error) {
	if strings.TrimSpace(rec.IterationID) == "" || strings.TrimSpace(rec.TaskID) == "" {
		return TaskRecoveryRecord{}, fmt.Errorf("%w: iterationId and taskId are required", domain.ErrInvalidInput)
	}
	if rec.State == "" {
		rec.State = RecoveryStateNormal
	}
	if rec.Stage == "" {
		rec.Stage = RecoveryStageWork
	}
	if rec.TriedAgentsJSON == "" {
		rec.TriedAgentsJSON = "[]"
	}
	if rec.PreservedArtifactsJSON == "" {
		rec.PreservedArtifactsJSON = "[]"
	}
	if rec.SiteSnapshotJSON == "" {
		rec.SiteSnapshotJSON = "{}"
	}
	if rec.Version <= 0 {
		rec.Version = 1
	}
	rec.UpdatedAt = s.now().UnixMilli()

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var curVer int
		err := tx.QueryRowContext(ctx, `
			SELECT version FROM task_recovery_states
			WHERE iteration_id = ? AND task_id = ?
		`, rec.IterationID, rec.TaskID).Scan(&curVer)
		if errors.Is(err, sql.ErrNoRows) {
			rec.Version = 1
			_, err = tx.ExecContext(ctx, `
				INSERT INTO task_recovery_states (
					iteration_id, task_id, state, last_attempt_no, last_agent_id,
					failure_class, failure_reason, last_error, external_effect_risk, operation_id,
					retry_count, max_retries, next_retry_at, handoff_count,
					preserved_cwd, preserved_worktree_rel, preserved_topic_id,
					preserved_summary, preserved_artifacts_json, site_snapshot_json,
					resume_token, version, updated_at, stage, tried_agents_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
				rec.IterationID, rec.TaskID, string(rec.State), rec.LastAttemptNo, rec.LastAgentID,
				rec.FailureClass, rec.FailureReason, rec.LastError, rec.ExternalEffectRisk, rec.OperationID,
				rec.RetryCount, rec.MaxRetries, rec.NextRetryAt, rec.HandoffCount,
				rec.PreservedCwd, rec.PreservedWorktreeRel, rec.PreservedTopicID,
				rec.PreservedSummary, rec.PreservedArtifactsJSON, rec.SiteSnapshotJSON,
				rec.ResumeToken, rec.Version, rec.UpdatedAt, string(rec.Stage), rec.TriedAgentsJSON,
			)
			if err != nil {
				return fmt.Errorf("insert task_recovery_states: %w", err)
			}
			return nil
		}
		if err != nil {
			return fmt.Errorf("check task_recovery_states version: %w", err)
		}
		rec.Version = curVer + 1
		_, err = tx.ExecContext(ctx, `
			UPDATE task_recovery_states
			SET state = ?, last_attempt_no = ?, last_agent_id = ?,
			    failure_class = ?, failure_reason = ?, last_error = ?,
			    external_effect_risk = ?, operation_id = ?,
			    retry_count = ?, max_retries = ?, next_retry_at = ?, handoff_count = ?,
			    preserved_cwd = ?, preserved_worktree_rel = ?, preserved_topic_id = ?,
			    preserved_summary = ?, preserved_artifacts_json = ?, site_snapshot_json = ?,
			    resume_token = ?, version = ?, updated_at = ?, stage = ?, tried_agents_json = ?
			WHERE iteration_id = ? AND task_id = ?
		`,
			string(rec.State), rec.LastAttemptNo, rec.LastAgentID,
			rec.FailureClass, rec.FailureReason, rec.LastError,
			rec.ExternalEffectRisk, rec.OperationID,
			rec.RetryCount, rec.MaxRetries, rec.NextRetryAt, rec.HandoffCount,
			rec.PreservedCwd, rec.PreservedWorktreeRel, rec.PreservedTopicID,
			rec.PreservedSummary, rec.PreservedArtifactsJSON, rec.SiteSnapshotJSON,
			rec.ResumeToken, rec.Version, rec.UpdatedAt, string(rec.Stage), rec.TriedAgentsJSON,
			rec.IterationID, rec.TaskID,
		)
		if err != nil {
			return fmt.Errorf("update task_recovery_states: %w", err)
		}
		return nil
	})
	if err != nil {
		return TaskRecoveryRecord{}, err
	}
	return rec, nil
}

// GetTaskRecovery loads a task's recovery state, or domain.ErrNotFound.
func (s *Store) GetTaskRecovery(ctx context.Context, iterationID, taskID string) (TaskRecoveryRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, task_id, state, last_attempt_no, last_agent_id,
		       failure_class, failure_reason, last_error, external_effect_risk, operation_id,
		       retry_count, max_retries, next_retry_at, handoff_count,
		       preserved_cwd, preserved_worktree_rel, preserved_topic_id,
		       preserved_summary, preserved_artifacts_json, site_snapshot_json,
		       resume_token, version, updated_at, stage, tried_agents_json
		FROM task_recovery_states
		WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID)
	return scanTaskRecovery(row)
}

// ListTaskRecoveriesByState lists the tasks of an iteration in any of the given states, the earliest due first.
func (s *Store) ListTaskRecoveriesByState(ctx context.Context, iterationID string, states ...RecoveryState) ([]TaskRecoveryRecord, error) {
	if len(states) == 0 {
		return nil, nil
	}
	args := []any{iterationID}
	for _, st := range states {
		args = append(args, string(st))
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, task_id, state, last_attempt_no, last_agent_id,
		       failure_class, failure_reason, last_error, external_effect_risk, operation_id,
		       retry_count, max_retries, next_retry_at, handoff_count,
		       preserved_cwd, preserved_worktree_rel, preserved_topic_id,
		       preserved_summary, preserved_artifacts_json, site_snapshot_json,
		       resume_token, version, updated_at, stage, tried_agents_json
		FROM task_recovery_states
		WHERE iteration_id = ? AND state IN (?`+strings.Repeat(", ?", len(states)-1)+`)
		ORDER BY next_retry_at ASC, task_id ASC
	`, args...)
	if err != nil {
		return nil, fmt.Errorf("list task_recovery_states: %w", err)
	}
	defer rows.Close()

	var out []TaskRecoveryRecord
	for rows.Next() {
		rec, err := scanTaskRecovery(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// RecordRecoveryAudit inserts an idempotent audit entry. Returns replayed=true if ID already exists.
func (s *Store) RecordRecoveryAudit(ctx context.Context, entry RecoveryAuditEntry) (bool, error) {
	if strings.TrimSpace(entry.ID) == "" {
		return false, fmt.Errorf("%w: audit entry id is required", domain.ErrInvalidInput)
	}
	if entry.DetailJSON == "" {
		entry.DetailJSON = "{}"
	}
	if entry.CreatedAt == 0 {
		entry.CreatedAt = s.now().UnixMilli()
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO recovery_audit_log (
			id, iteration_id, task_id, attempt_no, action,
			from_agent_id, to_agent_id, detail_json, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		entry.ID, entry.IterationID, entry.TaskID, entry.AttemptNo, entry.Action,
		entry.FromAgentID, entry.ToAgentID, entry.DetailJSON, entry.CreatedAt,
	)
	if err != nil {
		return false, fmt.Errorf("insert recovery_audit_log: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n == 0, nil
}

// ListRecoveryAudit returns audit entries for an iteration (and optional taskID) ordered chronologically.
func (s *Store) ListRecoveryAudit(ctx context.Context, iterationID, taskID string) ([]RecoveryAuditEntry, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if taskID != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, iteration_id, task_id, attempt_no, action,
			       from_agent_id, to_agent_id, detail_json, created_at
			FROM recovery_audit_log
			WHERE iteration_id = ? AND task_id = ?
			ORDER BY created_at ASC, id ASC
		`, iterationID, taskID)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, iteration_id, task_id, attempt_no, action,
			       from_agent_id, to_agent_id, detail_json, created_at
			FROM recovery_audit_log
			WHERE iteration_id = ?
			ORDER BY created_at ASC, id ASC
		`, iterationID)
	}
	if err != nil {
		return nil, fmt.Errorf("list recovery_audit_log: %w", err)
	}
	defer rows.Close()

	var out []RecoveryAuditEntry
	for rows.Next() {
		var e RecoveryAuditEntry
		if err := rows.Scan(
			&e.ID, &e.IterationID, &e.TaskID, &e.AttemptNo, &e.Action,
			&e.FromAgentID, &e.ToAgentID, &e.DetailJSON, &e.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan recovery_audit_log: %w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

type recoveryScanner interface {
	Scan(dest ...any) error
}

func scanTaskRecovery(sc recoveryScanner) (TaskRecoveryRecord, error) {
	var rec TaskRecoveryRecord
	var state string
	if err := sc.Scan(
		&rec.IterationID, &rec.TaskID, &state, &rec.LastAttemptNo, &rec.LastAgentID,
		&rec.FailureClass, &rec.FailureReason, &rec.LastError, &rec.ExternalEffectRisk, &rec.OperationID,
		&rec.RetryCount, &rec.MaxRetries, &rec.NextRetryAt, &rec.HandoffCount,
		&rec.PreservedCwd, &rec.PreservedWorktreeRel, &rec.PreservedTopicID,
		&rec.PreservedSummary, &rec.PreservedArtifactsJSON, &rec.SiteSnapshotJSON,
		&rec.ResumeToken, &rec.Version, &rec.UpdatedAt, &rec.Stage, &rec.TriedAgentsJSON,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TaskRecoveryRecord{}, domain.ErrNotFound
		}
		return TaskRecoveryRecord{}, fmt.Errorf("scan task_recovery_states: %w", err)
	}
	rec.State = RecoveryState(state)
	return rec, nil
}
