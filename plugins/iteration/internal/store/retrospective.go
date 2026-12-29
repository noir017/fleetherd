package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const (
	DefaultRetroCompletedThreshold = 10
	DefaultRetroIntervalMs         = int64(6 * 60 * 60 * 1000) // 6 hours
	DefaultRetroAnomalyThreshold   = 3
	DefaultRetroAnomalyWindowMs    = int64(60 * 60 * 1000) // 1 hour
	DefaultRetroLeaseTTLMs         = int64(10 * 60 * 1000) // 10 minutes
	DefaultRetroPurpose            = domain.PurposeManager
)

type RetrospectiveRunState string

const (
	RetroRunOpening   RetrospectiveRunState = "opening"
	RetroRunRunning   RetrospectiveRunState = "running"
	RetroRunCompleted RetrospectiveRunState = "completed"
	RetroRunFailed    RetrospectiveRunState = "failed"
	RetroRunSkipped   RetrospectiveRunState = "skipped"
)

func (s RetrospectiveRunState) IsActive() bool {
	return s == RetroRunOpening || s == RetroRunRunning
}

type RetrospectiveConfig struct {
	IterationID        string `json:"iterationId"`
	Enabled            bool   `json:"enabled"`
	CompletedThreshold int    `json:"completedThreshold"`
	IntervalMs         int64  `json:"intervalMs"`
	AnomalyThreshold   int    `json:"anomalyThreshold"`
	AnomalyWindowMs    int64  `json:"anomalyWindowMs"`
	LeaseTTLMs         int64  `json:"leaseTtlMs"`
	Timezone           string `json:"timezone"`
	Purpose            string `json:"purpose"`
	UpdatedAt          int64  `json:"updatedAt"`
}

func DefaultRetrospectiveConfig(iterationID string) RetrospectiveConfig {
	return RetrospectiveConfig{
		IterationID:        iterationID,
		Enabled:            true,
		CompletedThreshold: DefaultRetroCompletedThreshold,
		IntervalMs:         DefaultRetroIntervalMs,
		AnomalyThreshold:   DefaultRetroAnomalyThreshold,
		AnomalyWindowMs:    DefaultRetroAnomalyWindowMs,
		LeaseTTLMs:         DefaultRetroLeaseTTLMs,
		Timezone:           "UTC",
		Purpose:            DefaultRetroPurpose,
	}
}

type RetrospectiveState struct {
	IterationID           string `json:"iterationId"`
	LastRetroAt           int64  `json:"lastRetroAt"`
	LastRetroRunNo        int    `json:"lastRetroRunNo"`
	LastCompletedCount    int    `json:"lastCompletedCount"`
	LastEventSeq          int64  `json:"lastEventSeq"`
	LastStateDigest       string `json:"lastStateDigest"`
	LastAnomalyRetroAt    int64  `json:"lastAnomalyRetroAt"`
	NextIntervalTriggerAt int64  `json:"nextIntervalTriggerAt"`
	UpdatedAt             int64  `json:"updatedAt"`
}

type RetrospectiveRun struct {
	IterationID           string                `json:"iterationId"`
	RunNo                 int                   `json:"runNo"`
	OperationID           string                `json:"operationId"`
	State                 RetrospectiveRunState `json:"state"`
	TriggerReasonsJSON    string                `json:"triggerReasonsJson"`
	StateDigest           string                `json:"stateDigest"`
	CompletedCountSnap    int                   `json:"completedCountSnapshot"`
	AnomalyCountSnap      int                   `json:"anomalyCountSnapshot"`
	PlannerSessionID      string                `json:"plannerSessionId,omitempty"`
	PlannerLeaseToken     string                `json:"plannerLeaseToken,omitempty"`
	TopicKey              string                `json:"topicKey,omitempty"`
	TopicID               string                `json:"topicId,omitempty"`
	TurnID                string                `json:"turnId,omitempty"`
	AgentID               string                `json:"agentId,omitempty"`
	Model                 string                `json:"model,omitempty"`
	Thinking              string                `json:"thinking,omitempty"`
	ReportJSON            string                `json:"reportJson"`
	ReportMarkdown        string                `json:"reportMarkdown"`
	MemoryResultsJSON     string                `json:"memoryResultsJson"`
	ReworkAnalysesJSON    string                `json:"reworkAnalysesJson"`
	PlanChangesJSON       string                `json:"planChangesJson"`
	PlanVersionNo         int                   `json:"planVersionNo,omitempty"`
	PlanStatus            string                `json:"planStatus,omitempty"`
	EscalationReasonsJSON string                `json:"escalationReasonsJson"`
	ErrorMessage          string                `json:"errorMessage,omitempty"`
	InputTokens           int64                 `json:"inputTokens,omitempty"`
	OutputTokens          int64                 `json:"outputTokens,omitempty"`
	TotalTokens           int64                 `json:"totalTokens,omitempty"`
	StartedAt             int64                 `json:"startedAt"`
	FinishedAt            int64                 `json:"finishedAt,omitempty"`
}

type RetrospectiveTriggerRecord struct {
	ID          int64  `json:"id"`
	IterationID string `json:"iterationId"`
	TriggerKey  string `json:"triggerKey"`
	TriggerKind string `json:"triggerKind"`
	Outcome     string `json:"outcome"`
	RunNo       int    `json:"runNo,omitempty"`
	SkipReason  string `json:"skipReason,omitempty"`
	CreatedAt   int64  `json:"createdAt"`
}

type RetrospectiveActivityStats struct {
	AcceptedCount int    `json:"acceptedCount"`
	AttemptCount  int    `json:"attemptCount"`
	ReworkCount   int    `json:"reworkCount"`
	AnomalyCount  int    `json:"anomalyCount"`
	MaxEventSeq   int64  `json:"maxEventSeq"`
	StateDigest   string `json:"stateDigest"`
}

func (s *Store) GetRetrospectiveConfig(ctx context.Context, iterationID string) (RetrospectiveConfig, bool, error) {
	var cfg RetrospectiveConfig
	var enabled int
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, enabled, completed_threshold, interval_ms, anomaly_threshold,
		       anomaly_window_ms, lease_ttl_ms, timezone, purpose, updated_at
		FROM retrospective_configs
		WHERE iteration_id = ?
	`, iterationID).Scan(
		&cfg.IterationID, &enabled, &cfg.CompletedThreshold, &cfg.IntervalMs, &cfg.AnomalyThreshold,
		&cfg.AnomalyWindowMs, &cfg.LeaseTTLMs, &cfg.Timezone, &cfg.Purpose, &cfg.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return DefaultRetrospectiveConfig(iterationID), false, nil
	}
	if err != nil {
		return RetrospectiveConfig{}, false, fmt.Errorf("get retrospective_config %q: %w", iterationID, err)
	}
	cfg.Enabled = enabled != 0
	return cfg, true, nil
}

func (s *Store) UpsertRetrospectiveConfig(ctx context.Context, cfg RetrospectiveConfig) (RetrospectiveConfig, error) {
	if strings.TrimSpace(cfg.IterationID) == "" {
		return RetrospectiveConfig{}, fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	if cfg.CompletedThreshold < 0 || cfg.IntervalMs < 0 || cfg.AnomalyThreshold < 0 || cfg.AnomalyWindowMs < 0 {
		return RetrospectiveConfig{}, fmt.Errorf("%w: retrospective thresholds and intervals must be non-negative", domain.ErrInvalidInput)
	}
	if cfg.AnomalyWindowMs == 0 {
		cfg.AnomalyWindowMs = DefaultRetroAnomalyWindowMs
	}
	if cfg.LeaseTTLMs <= 0 {
		cfg.LeaseTTLMs = DefaultRetroLeaseTTLMs
	}
	cfg.Timezone = strings.TrimSpace(cfg.Timezone)
	if cfg.Timezone == "" {
		cfg.Timezone = "UTC"
	}
	cfg.Purpose = strings.TrimSpace(cfg.Purpose)
	if cfg.Purpose == "" {
		cfg.Purpose = DefaultRetroPurpose
	}
	cfg.UpdatedAt = s.NowMs()

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getIterationTx(ctx, tx, cfg.IterationID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO retrospective_configs (
				iteration_id, enabled, completed_threshold, interval_ms, anomaly_threshold,
				anomaly_window_ms, lease_ttl_ms, timezone, purpose, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				enabled = excluded.enabled,
				completed_threshold = excluded.completed_threshold,
				interval_ms = excluded.interval_ms,
				anomaly_threshold = excluded.anomaly_threshold,
				anomaly_window_ms = excluded.anomaly_window_ms,
				lease_ttl_ms = excluded.lease_ttl_ms,
				timezone = excluded.timezone,
				purpose = excluded.purpose,
				updated_at = excluded.updated_at
		`,
			cfg.IterationID, boolToInt(cfg.Enabled), cfg.CompletedThreshold, cfg.IntervalMs,
			cfg.AnomalyThreshold, cfg.AnomalyWindowMs, cfg.LeaseTTLMs, cfg.Timezone, cfg.Purpose, cfg.UpdatedAt,
		)
		return err
	})
	if err != nil {
		return RetrospectiveConfig{}, err
	}
	return cfg, nil
}

func (s *Store) GetRetrospectiveState(ctx context.Context, iterationID string) (RetrospectiveState, bool, error) {
	var st RetrospectiveState
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, last_retro_at, last_retro_run_no, last_completed_count,
		       last_event_seq, last_state_digest, last_anomaly_retro_at,
		       next_interval_trigger_at, updated_at
		FROM retrospective_states
		WHERE iteration_id = ?
	`, iterationID).Scan(
		&st.IterationID, &st.LastRetroAt, &st.LastRetroRunNo, &st.LastCompletedCount,
		&st.LastEventSeq, &st.LastStateDigest, &st.LastAnomalyRetroAt,
		&st.NextIntervalTriggerAt, &st.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return RetrospectiveState{IterationID: iterationID}, false, nil
	}
	if err != nil {
		return RetrospectiveState{}, false, fmt.Errorf("get retrospective_state %q: %w", iterationID, err)
	}
	return st, true, nil
}

func (s *Store) UpsertRetrospectiveState(ctx context.Context, st RetrospectiveState) (RetrospectiveState, error) {
	st.UpdatedAt = s.NowMs()
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO retrospective_states (
				iteration_id, last_retro_at, last_retro_run_no, last_completed_count,
				last_event_seq, last_state_digest, last_anomaly_retro_at,
				next_interval_trigger_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				last_retro_at = excluded.last_retro_at,
				last_retro_run_no = excluded.last_retro_run_no,
				last_completed_count = excluded.last_completed_count,
				last_event_seq = excluded.last_event_seq,
				last_state_digest = excluded.last_state_digest,
				last_anomaly_retro_at = excluded.last_anomaly_retro_at,
				next_interval_trigger_at = excluded.next_interval_trigger_at,
				updated_at = excluded.updated_at
		`,
			st.IterationID, st.LastRetroAt, st.LastRetroRunNo, st.LastCompletedCount,
			st.LastEventSeq, st.LastStateDigest, st.LastAnomalyRetroAt,
			st.NextIntervalTriggerAt, st.UpdatedAt,
		)
		return err
	})
	return st, err
}

func (s *Store) CreateRetrospectiveRun(ctx context.Context, run RetrospectiveRun) (RetrospectiveRun, bool, error) {
	if strings.TrimSpace(run.IterationID) == "" || strings.TrimSpace(run.OperationID) == "" {
		return RetrospectiveRun{}, false, fmt.Errorf("%w: iteration_id and operation_id are required", domain.ErrInvalidInput)
	}
	if run.TriggerReasonsJSON == "" {
		run.TriggerReasonsJSON = "[]"
	}
	if run.ReportJSON == "" {
		run.ReportJSON = "{}"
	}
	if run.MemoryResultsJSON == "" {
		run.MemoryResultsJSON = "[]"
	}
	if run.ReworkAnalysesJSON == "" {
		run.ReworkAnalysesJSON = "[]"
	}
	if run.PlanChangesJSON == "" {
		run.PlanChangesJSON = "{}"
	}
	if run.EscalationReasonsJSON == "" {
		run.EscalationReasonsJSON = "[]"
	}
	if run.StartedAt == 0 {
		run.StartedAt = s.NowMs()
	}

	var created RetrospectiveRun
	var replayed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		// Check idempotency by operation_id first.
		existing, err := scanRetrospectiveRunRow(tx.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE operation_id = ?`, run.OperationID))
		if err == nil {
			created = existing
			replayed = true
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}

		if run.RunNo <= 0 {
			var maxNo int
			if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(run_no), 0) FROM retrospective_runs WHERE iteration_id = ?`, run.IterationID).Scan(&maxNo); err != nil {
				return err
			}
			run.RunNo = maxNo + 1
		}

		_, err = tx.ExecContext(ctx, `
			INSERT INTO retrospective_runs (
				iteration_id, run_no, operation_id, state, trigger_reasons_json,
				state_digest, completed_count_snapshot, anomaly_count_snapshot,
				planner_session_id, planner_lease_token, topic_key, topic_id, turn_id,
				agent_id, model, thinking, report_json, report_markdown,
				memory_results_json, rework_analyses_json, plan_changes_json,
				plan_version_no, plan_status, escalation_reasons_json, error_message,
				input_tokens, output_tokens, total_tokens, started_at, finished_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			run.IterationID, run.RunNo, run.OperationID, string(run.State), run.TriggerReasonsJSON,
			run.StateDigest, run.CompletedCountSnap, run.AnomalyCountSnap,
			run.PlannerSessionID, run.PlannerLeaseToken, run.TopicKey, run.TopicID, run.TurnID,
			run.AgentID, run.Model, run.Thinking, run.ReportJSON, run.ReportMarkdown,
			run.MemoryResultsJSON, run.ReworkAnalysesJSON, run.PlanChangesJSON,
			run.PlanVersionNo, run.PlanStatus, run.EscalationReasonsJSON, run.ErrorMessage,
			run.InputTokens, run.OutputTokens, run.TotalTokens, run.StartedAt, run.FinishedAt,
		)
		if err != nil {
			return fmt.Errorf("insert retrospective_run: %w", err)
		}
		created = run
		return nil
	})
	return created, replayed, err
}

func (s *Store) BindRetrospectiveTopic(ctx context.Context, iterationID string, runNo int, topicID, turnID string) (RetrospectiveRun, error) {
	var updated RetrospectiveRun
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			UPDATE retrospective_runs
			SET topic_id = ?, turn_id = ?, state = ?
			WHERE iteration_id = ? AND run_no = ?
		`, topicID, turnID, string(RetroRunRunning), iterationID, runNo)
		if err != nil {
			return err
		}
		updated, err = scanRetrospectiveRunRow(tx.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE iteration_id = ? AND run_no = ?`, iterationID, runNo))
		return err
	})
	return updated, err
}

func (s *Store) MergeRetrospectiveTriggerReasons(ctx context.Context, iterationID string, runNo int, addReasons []string) (RetrospectiveRun, error) {
	var updated RetrospectiveRun
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := scanRetrospectiveRunRow(tx.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE iteration_id = ? AND run_no = ?`, iterationID, runNo))
		if err != nil {
			return err
		}
		var reasons []string
		_ = json.Unmarshal([]byte(cur.TriggerReasonsJSON), &reasons)
		seen := make(map[string]struct{}, len(reasons))
		for _, r := range reasons {
			seen[r] = struct{}{}
		}
		for _, r := range addReasons {
			r = strings.TrimSpace(r)
			if r == "" {
				continue
			}
			if _, ok := seen[r]; !ok {
				seen[r] = struct{}{}
				reasons = append(reasons, r)
			}
		}
		sort.Strings(reasons)
		raw, _ := json.Marshal(reasons)
		if _, err := tx.ExecContext(ctx, `
			UPDATE retrospective_runs SET trigger_reasons_json = ?
			WHERE iteration_id = ? AND run_no = ?
		`, string(raw), iterationID, runNo); err != nil {
			return err
		}
		cur.TriggerReasonsJSON = string(raw)
		updated = cur
		return nil
	})
	return updated, err
}

type CompleteRetrospectiveInput struct {
	IterationID           string
	RunNo                 int
	ReportJSON            string
	ReportMarkdown        string
	MemoryResultsJSON     string
	ReworkAnalysesJSON    string
	PlanChangesJSON       string
	PlanVersionNo         int
	PlanStatus            string
	EscalationReasonsJSON string
	InputTokens           int64
	OutputTokens          int64
	TotalTokens           int64
	StateDigest           string
	CompletedCount        int
	MaxEventSeq           int64
	HadAnomalyReason      bool
	NextIntervalTriggerAt int64
}

func (s *Store) CompleteRetrospectiveRun(ctx context.Context, in CompleteRetrospectiveInput) (RetrospectiveRun, error) {
	now := s.NowMs()
	var updated RetrospectiveRun
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if in.ReportJSON == "" {
			in.ReportJSON = "{}"
		}
		if in.MemoryResultsJSON == "" {
			in.MemoryResultsJSON = "[]"
		}
		if in.ReworkAnalysesJSON == "" {
			in.ReworkAnalysesJSON = "[]"
		}
		if in.PlanChangesJSON == "" {
			in.PlanChangesJSON = "{}"
		}
		if in.EscalationReasonsJSON == "" {
			in.EscalationReasonsJSON = "[]"
		}
		_, err := tx.ExecContext(ctx, `
			UPDATE retrospective_runs
			SET state = ?, report_json = ?, report_markdown = ?, memory_results_json = ?,
			    rework_analyses_json = ?, plan_changes_json = ?, plan_version_no = ?,
			    plan_status = ?, escalation_reasons_json = ?,
			    input_tokens = CASE WHEN ? > 0 THEN ? ELSE input_tokens END,
			    output_tokens = CASE WHEN ? > 0 THEN ? ELSE output_tokens END,
			    total_tokens = CASE WHEN ? > 0 THEN ? ELSE total_tokens END,
			    finished_at = ?
			WHERE iteration_id = ? AND run_no = ?
		`,
			string(RetroRunCompleted), in.ReportJSON, in.ReportMarkdown, in.MemoryResultsJSON,
			in.ReworkAnalysesJSON, in.PlanChangesJSON, in.PlanVersionNo,
			in.PlanStatus, in.EscalationReasonsJSON,
			in.InputTokens, in.InputTokens,
			in.OutputTokens, in.OutputTokens,
			in.TotalTokens, in.TotalTokens,
			now, in.IterationID, in.RunNo,
		)
		if err != nil {
			return err
		}

		// Update watermark state atomically so subsequent checks know nothing new happened.
		var prevAnomalyAt int64
		_ = tx.QueryRowContext(ctx, `SELECT last_anomaly_retro_at FROM retrospective_states WHERE iteration_id = ?`, in.IterationID).Scan(&prevAnomalyAt)
		anomalyAt := prevAnomalyAt
		if in.HadAnomalyReason {
			anomalyAt = now
		}
		_, err = tx.ExecContext(ctx, `
			INSERT INTO retrospective_states (
				iteration_id, last_retro_at, last_retro_run_no, last_completed_count,
				last_event_seq, last_state_digest, last_anomaly_retro_at,
				next_interval_trigger_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				last_retro_at = excluded.last_retro_at,
				last_retro_run_no = excluded.last_retro_run_no,
				last_completed_count = excluded.last_completed_count,
				last_event_seq = excluded.last_event_seq,
				last_state_digest = excluded.last_state_digest,
				last_anomaly_retro_at = excluded.last_anomaly_retro_at,
				next_interval_trigger_at = excluded.next_interval_trigger_at,
				updated_at = excluded.updated_at
		`,
			in.IterationID, now, in.RunNo, in.CompletedCount,
			in.MaxEventSeq, in.StateDigest, anomalyAt,
			in.NextIntervalTriggerAt, now,
		)
		if err != nil {
			return err
		}

		_, _ = s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("retro-complete:%s:r%d", in.IterationID, in.RunNo),
			IterationID: in.IterationID,
			Kind:        "retrospective.completed",
			Actor:       "manager:retrospective",
			PayloadJSON: in.ReportJSON,
			CreatedAt:   now,
		})

		updated, err = scanRetrospectiveRunRow(tx.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE iteration_id = ? AND run_no = ?`, in.IterationID, in.RunNo))
		return err
	})
	return updated, err
}

func (s *Store) FailRetrospectiveRun(ctx context.Context, iterationID string, runNo int, errMsg string) (RetrospectiveRun, error) {
	now := s.NowMs()
	var updated RetrospectiveRun
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			UPDATE retrospective_runs
			SET state = ?, error_message = ?, finished_at = ?
			WHERE iteration_id = ? AND run_no = ? AND state IN ('opening', 'running')
		`, string(RetroRunFailed), errMsg, now, iterationID, runNo)
		if err != nil {
			return err
		}
		updated, err = scanRetrospectiveRunRow(tx.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE iteration_id = ? AND run_no = ?`, iterationID, runNo))
		return err
	})
	return updated, err
}

func (s *Store) UpdateRetrospectiveRunPlanStatus(ctx context.Context, iterationID string, runNo int, planStatus string) (RetrospectiveRun, error) {
	var updated RetrospectiveRun
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			UPDATE retrospective_runs SET plan_status = ?
			WHERE iteration_id = ? AND run_no = ?
		`, planStatus, iterationID, runNo)
		if err != nil {
			return err
		}
		updated, err = scanRetrospectiveRunRow(tx.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE iteration_id = ? AND run_no = ?`, iterationID, runNo))
		return err
	})
	return updated, err
}

func (s *Store) RecordRetrospectiveRunTokens(ctx context.Context, iterationID string, runNo int, inTok, outTok, totalTok int64) error {
	if totalTok == 0 {
		totalTok = inTok + outTok
	}
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			UPDATE retrospective_runs
			SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, total_tokens = total_tokens + ?
			WHERE iteration_id = ? AND run_no = ?
		`, inTok, outTok, totalTok, iterationID, runNo)
		return err
	})
}

const selectRetrospectiveRunSQL = `
	SELECT iteration_id, run_no, operation_id, state, trigger_reasons_json,
	       state_digest, completed_count_snapshot, anomaly_count_snapshot,
	       planner_session_id, planner_lease_token, topic_key, topic_id, turn_id,
	       agent_id, model, thinking, report_json, report_markdown,
	       memory_results_json, rework_analyses_json, plan_changes_json,
	       plan_version_no, plan_status, escalation_reasons_json, error_message,
	       input_tokens, output_tokens, total_tokens, started_at, finished_at
	FROM retrospective_runs
`

func scanRetrospectiveRunRow(row *sql.Row) (RetrospectiveRun, error) {
	var r RetrospectiveRun
	var state string
	err := row.Scan(
		&r.IterationID, &r.RunNo, &r.OperationID, &state, &r.TriggerReasonsJSON,
		&r.StateDigest, &r.CompletedCountSnap, &r.AnomalyCountSnap,
		&r.PlannerSessionID, &r.PlannerLeaseToken, &r.TopicKey, &r.TopicID, &r.TurnID,
		&r.AgentID, &r.Model, &r.Thinking, &r.ReportJSON, &r.ReportMarkdown,
		&r.MemoryResultsJSON, &r.ReworkAnalysesJSON, &r.PlanChangesJSON,
		&r.PlanVersionNo, &r.PlanStatus, &r.EscalationReasonsJSON, &r.ErrorMessage,
		&r.InputTokens, &r.OutputTokens, &r.TotalTokens, &r.StartedAt, &r.FinishedAt,
	)
	if err != nil {
		return RetrospectiveRun{}, err
	}
	r.State = RetrospectiveRunState(state)
	return r, nil
}

func scanRetrospectiveRuns(rows *sql.Rows) ([]RetrospectiveRun, error) {
	defer rows.Close()
	var out []RetrospectiveRun
	for rows.Next() {
		var r RetrospectiveRun
		var state string
		if err := rows.Scan(
			&r.IterationID, &r.RunNo, &r.OperationID, &state, &r.TriggerReasonsJSON,
			&r.StateDigest, &r.CompletedCountSnap, &r.AnomalyCountSnap,
			&r.PlannerSessionID, &r.PlannerLeaseToken, &r.TopicKey, &r.TopicID, &r.TurnID,
			&r.AgentID, &r.Model, &r.Thinking, &r.ReportJSON, &r.ReportMarkdown,
			&r.MemoryResultsJSON, &r.ReworkAnalysesJSON, &r.PlanChangesJSON,
			&r.PlanVersionNo, &r.PlanStatus, &r.EscalationReasonsJSON, &r.ErrorMessage,
			&r.InputTokens, &r.OutputTokens, &r.TotalTokens, &r.StartedAt, &r.FinishedAt,
		); err != nil {
			return nil, err
		}
		r.State = RetrospectiveRunState(state)
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) GetRetrospectiveRun(ctx context.Context, iterationID string, runNo int) (RetrospectiveRun, error) {
	r, err := scanRetrospectiveRunRow(s.db.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE iteration_id = ? AND run_no = ?`, iterationID, runNo))
	if errors.Is(err, sql.ErrNoRows) {
		return RetrospectiveRun{}, fmt.Errorf("%w: retrospective run %s#%d", domain.ErrNotFound, iterationID, runNo)
	}
	return r, err
}

func (s *Store) GetRetrospectiveRunByTopicID(ctx context.Context, topicID string) (RetrospectiveRun, error) {
	r, err := scanRetrospectiveRunRow(s.db.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE topic_id = ? ORDER BY run_no DESC LIMIT 1`, topicID))
	if errors.Is(err, sql.ErrNoRows) {
		return RetrospectiveRun{}, fmt.Errorf("%w: retrospective topic %q", domain.ErrNotFound, topicID)
	}
	return r, err
}

func (s *Store) GetActiveRetrospectiveRun(ctx context.Context, iterationID string) (RetrospectiveRun, bool, error) {
	r, err := scanRetrospectiveRunRow(s.db.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE iteration_id = ? AND state IN ('opening', 'running') ORDER BY run_no DESC LIMIT 1`, iterationID))
	if errors.Is(err, sql.ErrNoRows) {
		return RetrospectiveRun{}, false, nil
	}
	if err != nil {
		return RetrospectiveRun{}, false, err
	}
	return r, true, nil
}

func (s *Store) GetLatestCompletedRetrospectiveRun(ctx context.Context, iterationID string) (RetrospectiveRun, bool, error) {
	r, err := scanRetrospectiveRunRow(s.db.QueryRowContext(ctx, selectRetrospectiveRunSQL+` WHERE iteration_id = ? AND state = 'completed' ORDER BY run_no DESC LIMIT 1`, iterationID))
	if errors.Is(err, sql.ErrNoRows) {
		return RetrospectiveRun{}, false, nil
	}
	if err != nil {
		return RetrospectiveRun{}, false, err
	}
	return r, true, nil
}

func (s *Store) ListRetrospectiveRuns(ctx context.Context, iterationID string, limit int) ([]RetrospectiveRun, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.db.QueryContext(ctx, selectRetrospectiveRunSQL+` WHERE iteration_id = ? ORDER BY run_no DESC LIMIT ?`, iterationID, limit)
	if err != nil {
		return nil, err
	}
	return scanRetrospectiveRuns(rows)
}

func (s *Store) ListActiveRetrospectiveRuns(ctx context.Context) ([]RetrospectiveRun, error) {
	rows, err := s.db.QueryContext(ctx, selectRetrospectiveRunSQL+` WHERE state IN ('opening', 'running') ORDER BY started_at ASC`)
	if err != nil {
		return nil, err
	}
	return scanRetrospectiveRuns(rows)
}

func (s *Store) GetRetrospectiveTrigger(ctx context.Context, iterationID, triggerKey string) (RetrospectiveTriggerRecord, bool, error) {
	var rec RetrospectiveTriggerRecord
	err := s.db.QueryRowContext(ctx, `
		SELECT id, iteration_id, trigger_key, trigger_kind, outcome, run_no, skip_reason, created_at
		FROM retrospective_triggers
		WHERE iteration_id = ? AND trigger_key = ?
	`, iterationID, triggerKey).Scan(
		&rec.ID, &rec.IterationID, &rec.TriggerKey, &rec.TriggerKind,
		&rec.Outcome, &rec.RunNo, &rec.SkipReason, &rec.CreatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return RetrospectiveTriggerRecord{}, false, nil
	}
	if err != nil {
		return RetrospectiveTriggerRecord{}, false, err
	}
	return rec, true, nil
}

func (s *Store) RecordRetrospectiveTrigger(ctx context.Context, rec RetrospectiveTriggerRecord) (RetrospectiveTriggerRecord, bool, error) {
	if strings.TrimSpace(rec.TriggerKey) == "" {
		return rec, false, nil
	}
	if rec.CreatedAt == 0 {
		rec.CreatedAt = s.NowMs()
	}
	var replayed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO retrospective_triggers (
				iteration_id, trigger_key, trigger_kind, outcome, run_no, skip_reason, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?)
		`, rec.IterationID, rec.TriggerKey, rec.TriggerKind, rec.Outcome, rec.RunNo, rec.SkipReason, rec.CreatedAt)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			replayed = true
			return tx.QueryRowContext(ctx, `
				SELECT id, iteration_id, trigger_key, trigger_kind, outcome, run_no, skip_reason, created_at
				FROM retrospective_triggers
				WHERE iteration_id = ? AND trigger_key = ?
			`, rec.IterationID, rec.TriggerKey).Scan(
				&rec.ID, &rec.IterationID, &rec.TriggerKey, &rec.TriggerKind,
				&rec.Outcome, &rec.RunNo, &rec.SkipReason, &rec.CreatedAt,
			)
		}
		id, _ := res.LastInsertId()
		rec.ID = id
		return nil
	})
	return rec, replayed, err
}

// QueryRetrospectiveActivityStats computes current completion counts, recent anomaly counts,
// and a deterministic digest of all work activity so retrospectives skip when nothing changed.
func (s *Store) QueryRetrospectiveActivityStats(ctx context.Context, iterationID string, anomalySinceMs int64) (RetrospectiveActivityStats, error) {
	it, err := s.GetIteration(ctx, iterationID)
	if err != nil {
		return RetrospectiveActivityStats{}, err
	}
	tasks, err := s.ListTasks(ctx, iterationID)
	if err != nil {
		return RetrospectiveActivityStats{}, err
	}

	var stats RetrospectiveActivityStats
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "iter:%s|dir:%s|fp:%s\n", it.ID, it.Direction, it.PlanFingerprint)

	sort.Slice(tasks, func(i, j int) bool { return tasks[i].ID < tasks[j].ID })
	var anomalyTasks int
	for _, t := range tasks {
		if t.Status == domain.TaskAccepted {
			stats.AcceptedCount++
		}
		if (t.Status == domain.TaskFailed || t.Status == domain.TaskBlocked) && t.UpdatedAt > anomalySinceMs {
			anomalyTasks++
		}
		_, _ = fmt.Fprintf(h, "task:%s|st:%s|v:%d|p:%d|att:%d|wr:%s\n",
			t.ID, t.Status, t.Version, t.Priority, t.CurrentAttempt, t.WaitReason)
	}

	var failedAttemptsSince int
	var maxAttemptUpdated int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*),
		       COALESCE(SUM(CASE WHEN status IN ('failed', 'unknown') AND (CASE WHEN finished_at > 0 THEN finished_at ELSE started_at END) > ? THEN 1 ELSE 0 END), 0),
		       COALESCE(MAX(CASE WHEN finished_at > 0 THEN finished_at ELSE started_at END), 0)
		FROM task_attempts
		WHERE iteration_id = ?
	`, anomalySinceMs, iterationID).Scan(&stats.AttemptCount, &failedAttemptsSince, &maxAttemptUpdated); err != nil {
		return RetrospectiveActivityStats{}, fmt.Errorf("query attempt stats: %w", err)
	}

	var reworkSince int
	var maxReworkID int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*),
		       COALESCE(SUM(CASE WHEN counted = 1 AND created_at > ? THEN 1 ELSE 0 END), 0),
		       COALESCE(MAX(id), 0)
		FROM rework_triggers
		WHERE iteration_id = ?
	`, anomalySinceMs, iterationID).Scan(&stats.ReworkCount, &reworkSince, &maxReworkID); err != nil {
		return RetrospectiveActivityStats{}, fmt.Errorf("query rework stats: %w", err)
	}

	// Exclude retrospective.*, planner.lease* (lease_acquired / lease_taken_over), scheduler.*,
	// and limits.* bookkeeping events from the activity digest so completing a retrospective,
	// releasing/acquiring leases on scheduler wake, or recording turn usage doesn't look like new work.
	var maxWorkEventSeq int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(MAX(seq), 0)
		FROM events
		WHERE iteration_id = ?
		  AND kind NOT LIKE 'retrospective.%'
		  AND kind NOT LIKE 'planner.lease%'
		  AND kind NOT LIKE 'scheduler.%'
		  AND kind NOT LIKE 'limits.%'
	`, iterationID).Scan(&maxWorkEventSeq); err != nil {
		return RetrospectiveActivityStats{}, fmt.Errorf("query max event seq: %w", err)
	}
	stats.MaxEventSeq = maxWorkEventSeq
	stats.AnomalyCount = failedAttemptsSince + reworkSince + anomalyTasks

	_, _ = fmt.Fprintf(h, "att:%d:%d|rew:%d:%d|ev:%d\n",
		stats.AttemptCount, maxAttemptUpdated, stats.ReworkCount, maxReworkID, maxWorkEventSeq)
	stats.StateDigest = hex.EncodeToString(h.Sum(nil))
	return stats, nil
}

// ListAllReworkTriggersForIteration returns all rework triggers across all tasks in an iteration.
func (s *Store) ListAllReworkTriggersForIteration(ctx context.Context, iterationID string, limit int) ([]ReworkTrigger, error) {
	if limit <= 0 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, task_id, trigger_key, source, counted, action_taken,
		       reason, findings_json, evidence_json, manifest_hash, created_at
		FROM rework_triggers
		WHERE iteration_id = ?
		ORDER BY id DESC
		LIMIT ?
	`, iterationID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ReworkTrigger
	for rows.Next() {
		var r ReworkTrigger
		var counted int
		if err := rows.Scan(
			&r.ID, &r.IterationID, &r.TaskID, &r.TriggerKey, &r.Source, &counted,
			&r.ActionTaken, &r.Reason, &r.FindingsJSON, &r.EvidenceJSON, &r.ManifestHash, &r.CreatedAt,
		); err != nil {
			return nil, err
		}
		r.Counted = counted != 0
		out = append(out, r)
	}
	return out, rows.Err()
}

// ListRunningIterationsWithRetrospective returns all running iterations for startup/periodic reconciliation.
func (s *Store) ListRunningIterations(ctx context.Context) ([]domain.Iteration, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, title, direction, status, version, max_concurrency, verification_mode,
		       active_planner_session_id, planner_lease_token, planner_lease_expires_at,
		       plan_fingerprint, last_planned_fingerprint, last_planned_at,
		       manager_daily_token_limit, worker_daily_token_limit,
		       created_at, updated_at
		FROM iterations
		WHERE status = ?
		ORDER BY created_at ASC
	`, string(domain.IterationRunning))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []domain.Iteration
	for rows.Next() {
		var it domain.Iteration
		var status, verifyMode string
		if err := rows.Scan(
			&it.ID, &it.Title, &it.Direction, &status, &it.Version, &it.MaxConcurrency, &verifyMode,
			&it.ActivePlannerSessionID, &it.PlannerLeaseToken, &it.PlannerLeaseExpiresAt,
			&it.PlanFingerprint, &it.LastPlannedFingerprint, &it.LastPlannedAt,
			&it.ManagerDailyTokenLimit, &it.WorkerDailyTokenLimit,
			&it.CreatedAt, &it.UpdatedAt,
		); err != nil {
			return nil, err
		}
		it.Status = domain.IterationStatus(status)
		it.VerificationMode = domain.VerificationMode(verifyMode)
		out = append(out, it)
	}
	return out, rows.Err()
}

// ApplyRetrospectivePlanMutation updates tasks, edges, and optionally direction atomically
// after a plan version has been approved (auto or human).
type RetrospectivePlanMutation struct {
	IterationID string
	Direction   string
	CancelIDs   []string
	UpsertTasks []domain.Task
	ReplaceEdges []domain.TaskEdge
	Actor       string
	EventID     string
}

func (s *Store) ApplyRetrospectivePlanMutation(ctx context.Context, m RetrospectivePlanMutation) error {
	now := s.NowMs()
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		if strings.TrimSpace(m.Direction) != "" {
			if _, err := tx.ExecContext(ctx, `
				UPDATE iterations SET direction = ?, version = version + 1, updated_at = ?
				WHERE id = ?
			`, strings.TrimSpace(m.Direction), now, m.IterationID); err != nil {
				return fmt.Errorf("update iteration direction: %w", err)
			}
		}

		for _, id := range m.CancelIDs {
			if _, err := tx.ExecContext(ctx, `
				UPDATE tasks
				SET status = ?, wait_reason = 'cancelled_by_retrospective', version = version + 1, updated_at = ?
				WHERE iteration_id = ? AND id = ? AND status NOT IN ('accepted', 'cancelled')
			`, string(domain.TaskCancelled), now, m.IterationID, id); err != nil {
				return fmt.Errorf("cancel task %q: %w", id, err)
			}
		}

		for _, t := range m.UpsertTasks {
			t.IterationID = m.IterationID
			if _, _, err := s.UpsertTaskForPlanTx(ctx, tx, t, m.Actor); err != nil {
				return err
			}
		}

		if m.ReplaceEdges != nil {
			if _, err := tx.ExecContext(ctx, `DELETE FROM task_dependencies WHERE iteration_id = ?`, m.IterationID); err != nil {
				return fmt.Errorf("clear task_dependencies: %w", err)
			}
			for _, e := range m.ReplaceEdges {
				if e.TaskID == "" || e.DependsOnTaskID == "" || e.TaskID == e.DependsOnTaskID {
					continue
				}
				if _, err := tx.ExecContext(ctx, `
					INSERT OR IGNORE INTO task_dependencies (iteration_id, task_id, depends_on_task_id, created_at)
					VALUES (?, ?, ?, ?)
				`, m.IterationID, e.TaskID, e.DependsOnTaskID, now); err != nil {
					return fmt.Errorf("insert edge %s->%s: %w", e.TaskID, e.DependsOnTaskID, err)
				}
			}
		}

		if _, err := s.RefreshPlanFingerprintTx(ctx, tx, m.IterationID); err != nil {
			return err
		}

		if m.EventID != "" {
			_, _ = s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     m.EventID,
				IterationID: m.IterationID,
				Kind:        "retrospective.plan_applied",
				Actor:       m.Actor,
				PayloadJSON: "{}",
				CreatedAt:   now,
			})
		}
		return nil
	})
}
