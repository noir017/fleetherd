package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const (
	DefaultMaxReworks              = 3
	DefaultMaxManagerInterventions = 1
)

type ReworkState string

const (
	ReworkStateIdle            ReworkState = "idle"
	ReworkStateReworking       ReworkState = "reworking"
	ReworkStateAwaitingManager ReworkState = "awaiting_manager"
	ReworkStateManagerActive   ReworkState = "manager_active"
	ReworkStateBlockedHuman    ReworkState = "blocked_human"
	ReworkStateResolved        ReworkState = "resolved"
)

type InterventionState string

const (
	InterventionOpening   InterventionState = "opening"
	InterventionRunning   InterventionState = "running"
	InterventionApplied   InterventionState = "applied"
	InterventionEscalated InterventionState = "escalated"
	InterventionFailed    InterventionState = "failed"
)

func (s InterventionState) IsTerminal() bool {
	return s == InterventionApplied || s == InterventionEscalated || s == InterventionFailed
}

type ReworkPolicy struct {
	IterationID             string `json:"iterationId"`
	MaxReworks              int    `json:"maxReworks"`
	MaxManagerInterventions int    `json:"maxManagerInterventions"`
	UpdatedBy               string `json:"updatedBy,omitempty"`
	UpdatedAt               int64  `json:"updatedAt,omitempty"`
}

type TaskReworkState struct {
	IterationID          string      `json:"iterationId"`
	TaskID               string      `json:"taskId"`
	ReworkCount          int         `json:"reworkCount"`
	ManagerInterventions int         `json:"managerInterventions"`
	MaxReworksOverride   *int        `json:"maxReworksOverride,omitempty"`
	MaxManagerOverride   *int        `json:"maxManagerOverride,omitempty"`
	State                ReworkState `json:"state"`
	LastTriggerSource    string      `json:"lastTriggerSource,omitempty"`
	LastReason           string      `json:"lastReason,omitempty"`
	LastFindingsJSON     string      `json:"lastFindingsJson,omitempty"`
	LastEvidenceJSON     string      `json:"lastEvidenceJson,omitempty"`
	LastManifestHash     string      `json:"lastManifestHash,omitempty"`
	LastReusedSession    bool        `json:"lastReusedSession,omitempty"`
	LastWorkerTopicID    string      `json:"lastWorkerTopicId,omitempty"`
	AssignedAgentID      string      `json:"assignedAgentId,omitempty"`
	AssignedModel        string      `json:"assignedModel,omitempty"`
	AssignedThinking     string      `json:"assignedThinking,omitempty"`
	RevisedApproach      string      `json:"revisedApproach,omitempty"`
	BlockReportJSON      string      `json:"blockReportJson,omitempty"`
	Version              int64       `json:"version"`
	UpdatedAt            int64       `json:"updatedAt"`
}

type ReworkTrigger struct {
	ID             int64  `json:"id"`
	IterationID    string `json:"iterationId"`
	TaskID         string `json:"taskId"`
	TriggerKey     string `json:"triggerKey"`
	Source         string `json:"source"`
	Counted        bool   `json:"counted"`
	ActionTaken    string `json:"actionTaken"`
	AttemptNo      int    `json:"attemptNo,omitempty"`
	InterventionNo int    `json:"interventionNo,omitempty"`
	Reason         string `json:"reason,omitempty"`
	FindingsJSON   string `json:"findingsJson,omitempty"`
	EvidenceJSON   string `json:"evidenceJson,omitempty"`
	ManifestHash   string `json:"manifestHash,omitempty"`
	CreatedAt      int64  `json:"createdAt"`
}

type ReworkIntervention struct {
	IterationID       string            `json:"iterationId"`
	TaskID            string            `json:"taskId"`
	InterventionNo    int               `json:"interventionNo"`
	TriggerKey        string            `json:"triggerKey,omitempty"`
	OperationID       string            `json:"operationId"`
	PlannerSessionID  string            `json:"plannerSessionId,omitempty"`
	PlannerLeaseToken string            `json:"plannerLeaseToken,omitempty"`
	TopicKey          string            `json:"topicKey,omitempty"`
	TopicID           string            `json:"topicId,omitempty"`
	AgentID           string            `json:"agentId"`
	Model             string            `json:"model,omitempty"`
	Thinking          string            `json:"thinking,omitempty"`
	State             InterventionState `json:"state"`
	DecisionAction    string            `json:"decisionAction,omitempty"`
	DecisionID        string            `json:"decisionId,omitempty"`
	DecisionJSON      string            `json:"decisionJson,omitempty"`
	Summary           string            `json:"summary,omitempty"`
	ReminderCount     int               `json:"reminderCount"`
	MaxReminders      int               `json:"maxReminders"`
	LastRemindedTurn  string            `json:"lastRemindedTurnId,omitempty"`
	InputTokens       int64             `json:"inputTokens,omitempty"`
	OutputTokens      int64             `json:"outputTokens,omitempty"`
	TotalTokens       int64             `json:"totalTokens,omitempty"`
	CreatedAt         int64             `json:"createdAt"`
	UpdatedAt         int64             `json:"updatedAt"`
	FinishedAt        int64             `json:"finishedAt,omitempty"`
}

// GetReworkPolicy returns the iteration's rework policy or defaults (3 reworks, 1 manager intervention).
func (s *Store) GetReworkPolicy(ctx context.Context, iterationID string) (ReworkPolicy, error) {
	if _, err := s.GetIteration(ctx, iterationID); err != nil {
		return ReworkPolicy{}, err
	}
	var p ReworkPolicy
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, max_reworks, max_manager_interventions, updated_by, updated_at
		FROM rework_policies
		WHERE iteration_id = ?
	`, iterationID).Scan(&p.IterationID, &p.MaxReworks, &p.MaxManagerInterventions, &p.UpdatedBy, &p.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return ReworkPolicy{
			IterationID:             iterationID,
			MaxReworks:              DefaultMaxReworks,
			MaxManagerInterventions: DefaultMaxManagerInterventions,
		}, nil
	}
	if err != nil {
		return ReworkPolicy{}, fmt.Errorf("get rework policy: %w", err)
	}
	return p, nil
}

// UpsertReworkPolicy saves the iteration's rework and manager-intervention limits.
func (s *Store) UpsertReworkPolicy(ctx context.Context, p ReworkPolicy) (ReworkPolicy, error) {
	if strings.TrimSpace(p.IterationID) == "" {
		return ReworkPolicy{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if p.MaxReworks < 0 || p.MaxManagerInterventions < 0 {
		return ReworkPolicy{}, fmt.Errorf("%w: maxReworks and maxManagerInterventions must be >= 0", domain.ErrInvalidInput)
	}
	if _, err := s.GetIteration(ctx, p.IterationID); err != nil {
		return ReworkPolicy{}, err
	}
	now := s.NowMs()
	p.UpdatedAt = now
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, txErr := tx.ExecContext(ctx, `
			INSERT INTO rework_policies (
				iteration_id, max_reworks, max_manager_interventions, updated_by, updated_at
			) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				max_reworks = excluded.max_reworks,
				max_manager_interventions = excluded.max_manager_interventions,
				updated_by = excluded.updated_by,
				updated_at = excluded.updated_at
		`, p.IterationID, p.MaxReworks, p.MaxManagerInterventions, p.UpdatedBy, p.UpdatedAt)
		if txErr != nil {
			return fmt.Errorf("upsert rework_policies: %w", txErr)
		}
		payload, _ := json.Marshal(p)
		_, txErr = s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("evt-rework-policy:%s:%d", p.IterationID, now),
			IterationID: p.IterationID,
			Kind:        "rework.policy_updated",
			Actor:       p.UpdatedBy,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		})
		return txErr
	})
	return p, err
}

const taskReworkColumns = `
	iteration_id, task_id, rework_count, manager_interventions,
	max_reworks_override, max_manager_override, state,
	last_trigger_source, last_reason, last_findings_json, last_evidence_json, last_manifest_hash,
	last_reused_session, last_worker_topic_id,
	assigned_agent_id, assigned_model, assigned_thinking,
	revised_approach, block_report_json, version, updated_at
`

func scanTaskReworkState(sc interface{ Scan(...any) error }) (TaskReworkState, error) {
	var st TaskReworkState
	var maxRew, maxMgr sql.NullInt64
	var reused int
	var stateStr string
	err := sc.Scan(
		&st.IterationID, &st.TaskID, &st.ReworkCount, &st.ManagerInterventions,
		&maxRew, &maxMgr, &stateStr,
		&st.LastTriggerSource, &st.LastReason, &st.LastFindingsJSON, &st.LastEvidenceJSON, &st.LastManifestHash,
		&reused, &st.LastWorkerTopicID,
		&st.AssignedAgentID, &st.AssignedModel, &st.AssignedThinking,
		&st.RevisedApproach, &st.BlockReportJSON, &st.Version, &st.UpdatedAt,
	)
	if err != nil {
		return TaskReworkState{}, err
	}
	st.State = ReworkState(stateStr)
	st.LastReusedSession = reused != 0
	if maxRew.Valid {
		v := int(maxRew.Int64)
		st.MaxReworksOverride = &v
	}
	if maxMgr.Valid {
		v := int(maxMgr.Int64)
		st.MaxManagerOverride = &v
	}
	return st, nil
}

// GetTaskReworkState returns the task's rework state or a default idle state if none exists yet.
func (s *Store) GetTaskReworkState(ctx context.Context, iterationID, taskID string) (TaskReworkState, error) {
	if _, err := s.GetTask(ctx, iterationID, taskID); err != nil {
		return TaskReworkState{}, err
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+taskReworkColumns+`
		FROM task_rework_states
		WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID)
	st, err := scanTaskReworkState(row)
	if errors.Is(err, sql.ErrNoRows) {
		return TaskReworkState{
			IterationID:      iterationID,
			TaskID:           taskID,
			State:            ReworkStateIdle,
			LastFindingsJSON: "[]",
			LastEvidenceJSON: "[]",
		}, nil
	}
	return st, err
}

// SetTaskReworkOverrides sets optional per-task maxReworks and maxManagerInterventions overrides.
func (s *Store) SetTaskReworkOverrides(
	ctx context.Context,
	iterationID, taskID string,
	maxReworks, maxManager *int,
	actor string,
) (TaskReworkState, error) {
	if maxReworks != nil && *maxReworks < 0 {
		return TaskReworkState{}, fmt.Errorf("%w: maxReworks must be >= 0", domain.ErrInvalidInput)
	}
	if maxManager != nil && *maxManager < 0 {
		return TaskReworkState{}, fmt.Errorf("%w: maxManagerInterventions must be >= 0", domain.ErrInvalidInput)
	}
	if _, err := s.GetTask(ctx, iterationID, taskID); err != nil {
		return TaskReworkState{}, err
	}
	now := s.NowMs()
	var maxRewVal, maxMgrVal sql.NullInt64
	if maxReworks != nil {
		maxRewVal = sql.NullInt64{Int64: int64(*maxReworks), Valid: true}
	}
	if maxManager != nil {
		maxMgrVal = sql.NullInt64{Int64: int64(*maxManager), Valid: true}
	}
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, txErr := tx.ExecContext(ctx, `
			INSERT INTO task_rework_states (
				iteration_id, task_id, max_reworks_override, max_manager_override, updated_at
			) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id, task_id) DO UPDATE SET
				max_reworks_override = excluded.max_reworks_override,
				max_manager_override = excluded.max_manager_override,
				version = task_rework_states.version + 1,
				updated_at = excluded.updated_at
		`, iterationID, taskID, maxRewVal, maxMgrVal, now)
		if txErr != nil {
			return fmt.Errorf("upsert task_rework_states overrides: %w", txErr)
		}
		return nil
	})
	if err != nil {
		return TaskReworkState{}, err
	}
	return s.GetTaskReworkState(ctx, iterationID, taskID)
}

// GetReworkTrigger looks up a previously processed trigger by its idempotency key.
func (s *Store) GetReworkTrigger(ctx context.Context, iterationID, taskID, triggerKey string) (ReworkTrigger, bool, error) {
	var tr ReworkTrigger
	var counted int
	err := s.db.QueryRowContext(ctx, `
		SELECT id, iteration_id, task_id, trigger_key, source, counted, action_taken,
		       attempt_no, intervention_no, reason, findings_json, evidence_json, manifest_hash, created_at
		FROM rework_triggers
		WHERE iteration_id = ? AND task_id = ? AND trigger_key = ?
	`, iterationID, taskID, triggerKey).Scan(
		&tr.ID, &tr.IterationID, &tr.TaskID, &tr.TriggerKey, &tr.Source, &counted, &tr.ActionTaken,
		&tr.AttemptNo, &tr.InterventionNo, &tr.Reason, &tr.FindingsJSON, &tr.EvidenceJSON, &tr.ManifestHash, &tr.CreatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return ReworkTrigger{}, false, nil
	}
	if err != nil {
		return ReworkTrigger{}, false, fmt.Errorf("get rework trigger: %w", err)
	}
	tr.Counted = counted != 0
	return tr, true, nil
}

// ListReworkTriggers returns all recorded rework triggers for a task in chronological order.
func (s *Store) ListReworkTriggers(ctx context.Context, iterationID, taskID string) ([]ReworkTrigger, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, task_id, trigger_key, source, counted, action_taken,
		       attempt_no, intervention_no, reason, findings_json, evidence_json, manifest_hash, created_at
		FROM rework_triggers
		WHERE iteration_id = ? AND task_id = ?
		ORDER BY id ASC
	`, iterationID, taskID)
	if err != nil {
		return nil, fmt.Errorf("list rework triggers: %w", err)
	}
	defer rows.Close()
	var out []ReworkTrigger
	for rows.Next() {
		var tr ReworkTrigger
		var counted int
		if err := rows.Scan(
			&tr.ID, &tr.IterationID, &tr.TaskID, &tr.TriggerKey, &tr.Source, &counted, &tr.ActionTaken,
			&tr.AttemptNo, &tr.InterventionNo, &tr.Reason, &tr.FindingsJSON, &tr.EvidenceJSON, &tr.ManifestHash, &tr.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan rework trigger: %w", err)
		}
		tr.Counted = counted != 0
		out = append(out, tr)
	}
	return out, rows.Err()
}

// RecordReworkDecisionInput describes an atomic rework state transition + trigger insert.
type RecordReworkDecisionInput struct {
	IterationID          string
	TaskID               string
	TriggerKey           string
	Source               string
	Counted              bool
	IncrementRework      bool
	IncrementManager     bool
	ActionTaken          string
	NewState             ReworkState
	Reason               string
	FindingsJSON         string
	EvidenceJSON         string
	ManifestHash         string
	BlockReportJSON      string
	TaskStatus           domain.TaskStatus // optional; when non-empty updates tasks.status & wait_reason
	TaskWaitReason       string
	EventKind            string
	Actor                string
}

// RecordReworkDecision atomically deduplicates by (iteration_id, task_id, trigger_key),
// inserts the trigger record, updates task_rework_states counters/state, optionally transitions
// tasks.status, and appends an audit event.
func (s *Store) RecordReworkDecision(ctx context.Context, in RecordReworkDecisionInput) (ReworkTrigger, TaskReworkState, bool, error) {
	if strings.TrimSpace(in.IterationID) == "" || strings.TrimSpace(in.TaskID) == "" || strings.TrimSpace(in.TriggerKey) == "" {
		return ReworkTrigger{}, TaskReworkState{}, false, fmt.Errorf("%w: iterationId, taskId, and triggerKey are required", domain.ErrInvalidInput)
	}
	if in.FindingsJSON == "" {
		in.FindingsJSON = "[]"
	}
	if in.EvidenceJSON == "" {
		in.EvidenceJSON = "[]"
	}
	now := s.NowMs()
	var trigger ReworkTrigger
	var replayed bool

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var existingCounted int
		scanErr := tx.QueryRowContext(ctx, `
			SELECT id, iteration_id, task_id, trigger_key, source, counted, action_taken,
			       attempt_no, intervention_no, reason, findings_json, evidence_json, manifest_hash, created_at
			FROM rework_triggers
			WHERE iteration_id = ? AND task_id = ? AND trigger_key = ?
		`, in.IterationID, in.TaskID, in.TriggerKey).Scan(
			&trigger.ID, &trigger.IterationID, &trigger.TaskID, &trigger.TriggerKey, &trigger.Source,
			&existingCounted, &trigger.ActionTaken, &trigger.AttemptNo, &trigger.InterventionNo,
			&trigger.Reason, &trigger.FindingsJSON, &trigger.EvidenceJSON, &trigger.ManifestHash, &trigger.CreatedAt,
		)
		if scanErr == nil {
			trigger.Counted = existingCounted != 0
			replayed = true
			return nil
		}
		if !errors.Is(scanErr, sql.ErrNoRows) {
			return fmt.Errorf("check existing rework trigger: %w", scanErr)
		}

		countedInt := 0
		if in.Counted {
			countedInt = 1
		}
		res, txErr := tx.ExecContext(ctx, `
			INSERT INTO rework_triggers (
				iteration_id, task_id, trigger_key, source, counted, action_taken,
				reason, findings_json, evidence_json, manifest_hash, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, in.IterationID, in.TaskID, in.TriggerKey, in.Source, countedInt, in.ActionTaken,
			in.Reason, in.FindingsJSON, in.EvidenceJSON, in.ManifestHash, now)
		if txErr != nil {
			return fmt.Errorf("insert rework_triggers: %w", txErr)
		}
		id, _ := res.LastInsertId()
		trigger = ReworkTrigger{
			ID:           id,
			IterationID:  in.IterationID,
			TaskID:       in.TaskID,
			TriggerKey:   in.TriggerKey,
			Source:       in.Source,
			Counted:      in.Counted,
			ActionTaken:  in.ActionTaken,
			Reason:       in.Reason,
			FindingsJSON: in.FindingsJSON,
			EvidenceJSON: in.EvidenceJSON,
			ManifestHash: in.ManifestHash,
			CreatedAt:    now,
		}

		rewInc := 0
		if in.IncrementRework {
			rewInc = 1
		}
		mgrInc := 0
		if in.IncrementManager {
			mgrInc = 1
		}
		if in.NewState == "" {
			in.NewState = ReworkStateIdle
		}

		if in.Counted || in.IncrementRework || in.IncrementManager || in.BlockReportJSON != "" {
			_, txErr = tx.ExecContext(ctx, `
				INSERT INTO task_rework_states (
					iteration_id, task_id, rework_count, manager_interventions, state,
					last_trigger_source, last_reason, last_findings_json, last_evidence_json, last_manifest_hash,
					block_report_json, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(iteration_id, task_id) DO UPDATE SET
					rework_count = task_rework_states.rework_count + ?,
					manager_interventions = task_rework_states.manager_interventions + ?,
					state = ?,
					last_trigger_source = ?,
					last_reason = ?,
					last_findings_json = ?,
					last_evidence_json = ?,
					last_manifest_hash = ?,
					block_report_json = CASE WHEN ? <> '' THEN ? ELSE task_rework_states.block_report_json END,
					version = task_rework_states.version + 1,
					updated_at = ?
			`, in.IterationID, in.TaskID, rewInc, mgrInc, string(in.NewState),
				in.Source, in.Reason, in.FindingsJSON, in.EvidenceJSON, in.ManifestHash, in.BlockReportJSON, now,
				rewInc, mgrInc, string(in.NewState),
				in.Source, in.Reason, in.FindingsJSON, in.EvidenceJSON, in.ManifestHash,
				in.BlockReportJSON, in.BlockReportJSON, now)
			if txErr != nil {
				return fmt.Errorf("upsert task_rework_states: %w", txErr)
			}
		}

		if in.TaskStatus != "" {
			_, txErr = tx.ExecContext(ctx, `
				UPDATE tasks
				SET status = ?, wait_reason = ?, version = version + 1, updated_at = ?
				WHERE iteration_id = ? AND id = ?
			`, string(in.TaskStatus), in.TaskWaitReason, now, in.IterationID, in.TaskID)
			if txErr != nil {
				return fmt.Errorf("update task status: %w", txErr)
			}
		}

		if in.EventKind != "" {
			payload, _ := json.Marshal(map[string]any{
				"triggerKey":  in.TriggerKey,
				"source":      in.Source,
				"counted":     in.Counted,
				"actionTaken": in.ActionTaken,
				"reason":      in.Reason,
			})
			_, txErr = s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     fmt.Sprintf("evt-rework:%s:%s:%s", in.IterationID, in.TaskID, in.TriggerKey),
				IterationID: in.IterationID,
				TaskID:      in.TaskID,
				Kind:        in.EventKind,
				Actor:       in.Actor,
				PayloadJSON: string(payload),
				CreatedAt:   now,
			})
			if txErr != nil {
				return txErr
			}
		}
		return nil
	})
	if err != nil {
		return ReworkTrigger{}, TaskReworkState{}, false, err
	}
	st, err := s.GetTaskReworkState(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return ReworkTrigger{}, TaskReworkState{}, false, err
	}
	return trigger, st, replayed, nil
}

// UpdateReworkTriggerOutcome records the dispatched attemptNo/interventionNo and final actionTaken on a trigger.
func (s *Store) UpdateReworkTriggerOutcome(
	ctx context.Context,
	iterationID, taskID, triggerKey, actionTaken string,
	attemptNo, interventionNo int,
	reusedSession bool,
	workerTopicID string,
) error {
	now := s.NowMs()
	reusedInt := 0
	if reusedSession {
		reusedInt = 1
	}
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			UPDATE rework_triggers
			SET action_taken = ?, attempt_no = ?, intervention_no = ?
			WHERE iteration_id = ? AND task_id = ? AND trigger_key = ?
		`, actionTaken, attemptNo, interventionNo, iterationID, taskID, triggerKey); err != nil {
			return fmt.Errorf("update rework_triggers: %w", err)
		}
		if workerTopicID != "" || attemptNo > 0 {
			if _, err := tx.ExecContext(ctx, `
				UPDATE task_rework_states
				SET last_reused_session = ?,
				    last_worker_topic_id = CASE WHEN ? <> '' THEN ? ELSE last_worker_topic_id END,
				    updated_at = ?
				WHERE iteration_id = ? AND task_id = ?
			`, reusedInt, workerTopicID, workerTopicID, now, iterationID, taskID); err != nil {
				return fmt.Errorf("update task_rework_states dispatch meta: %w", err)
			}
		}
		return nil
	})
}

// UpdateTaskReworkDirective stores manager-provided reassignment or revised approach, or blocks the task for human.
func (s *Store) UpdateTaskReworkDirective(
	ctx context.Context,
	iterationID, taskID string,
	newState ReworkState,
	assignedAgent, assignedModel, assignedThinking, revisedApproach, blockReportJSON string,
	taskStatus domain.TaskStatus,
	taskWaitReason string,
	eventKind, eventID, actor string,
) (TaskReworkState, error) {
	now := s.NowMs()
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, txErr := tx.ExecContext(ctx, `
			INSERT INTO task_rework_states (
				iteration_id, task_id, state,
				assigned_agent_id, assigned_model, assigned_thinking,
				revised_approach, block_report_json, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id, task_id) DO UPDATE SET
				state = ?,
				assigned_agent_id = CASE WHEN ? <> '' THEN ? ELSE task_rework_states.assigned_agent_id END,
				assigned_model = CASE WHEN ? <> '' THEN ? ELSE task_rework_states.assigned_model END,
				assigned_thinking = CASE WHEN ? <> '' THEN ? ELSE task_rework_states.assigned_thinking END,
				revised_approach = CASE WHEN ? <> '' THEN ? ELSE task_rework_states.revised_approach END,
				block_report_json = CASE WHEN ? <> '' THEN ? ELSE task_rework_states.block_report_json END,
				version = task_rework_states.version + 1,
				updated_at = ?
		`, iterationID, taskID, string(newState),
			assignedAgent, assignedModel, assignedThinking, revisedApproach, blockReportJSON, now,
			string(newState),
			assignedAgent, assignedAgent,
			assignedModel, assignedModel,
			assignedThinking, assignedThinking,
			revisedApproach, revisedApproach,
			blockReportJSON, blockReportJSON,
			now)
		if txErr != nil {
			return fmt.Errorf("update task_rework_states directive: %w", txErr)
		}
		if taskStatus != "" {
			_, txErr = tx.ExecContext(ctx, `
				UPDATE tasks
				SET status = ?, wait_reason = ?, version = version + 1, updated_at = ?
				WHERE iteration_id = ? AND id = ?
			`, string(taskStatus), taskWaitReason, now, iterationID, taskID)
			if txErr != nil {
				return fmt.Errorf("update task status: %w", txErr)
			}
		}
		if eventKind != "" && eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"state":           newState,
				"assignedAgentId": assignedAgent,
				"taskStatus":      taskStatus,
				"waitReason":      taskWaitReason,
			})
			_, txErr = s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				TaskID:      taskID,
				Kind:        eventKind,
				Actor:       actor,
				PayloadJSON: string(payload),
				CreatedAt:   now,
			})
			if txErr != nil {
				return txErr
			}
		}
		return nil
	})
	if err != nil {
		return TaskReworkState{}, err
	}
	return s.GetTaskReworkState(ctx, iterationID, taskID)
}

const reworkInterventionColumns = `
	iteration_id, task_id, intervention_no, trigger_key, operation_id,
	planner_session_id, planner_lease_token, topic_key, topic_id,
	agent_id, model, thinking, state,
	decision_action, decision_id, decision_json, summary,
	reminder_count, max_reminders, last_reminded_turn_id,
	input_tokens, output_tokens, total_tokens,
	created_at, updated_at, finished_at
`

func scanReworkIntervention(sc interface{ Scan(...any) error }) (ReworkIntervention, error) {
	var iv ReworkIntervention
	var stateStr string
	err := sc.Scan(
		&iv.IterationID, &iv.TaskID, &iv.InterventionNo, &iv.TriggerKey, &iv.OperationID,
		&iv.PlannerSessionID, &iv.PlannerLeaseToken, &iv.TopicKey, &iv.TopicID,
		&iv.AgentID, &iv.Model, &iv.Thinking, &stateStr,
		&iv.DecisionAction, &iv.DecisionID, &iv.DecisionJSON, &iv.Summary,
		&iv.ReminderCount, &iv.MaxReminders, &iv.LastRemindedTurn,
		&iv.InputTokens, &iv.OutputTokens, &iv.TotalTokens,
		&iv.CreatedAt, &iv.UpdatedAt, &iv.FinishedAt,
	)
	if err != nil {
		return ReworkIntervention{}, err
	}
	iv.State = InterventionState(stateStr)
	return iv, nil
}

// CreateReworkIntervention creates a manager intervention record idempotently by operation_id.
func (s *Store) CreateReworkIntervention(ctx context.Context, iv ReworkIntervention) (ReworkIntervention, bool, error) {
	if strings.TrimSpace(iv.IterationID) == "" || strings.TrimSpace(iv.TaskID) == "" || strings.TrimSpace(iv.OperationID) == "" {
		return ReworkIntervention{}, false, fmt.Errorf("%w: iterationId, taskId, and operationId are required", domain.ErrInvalidInput)
	}
	now := s.NowMs()
	var out ReworkIntervention
	var replayed bool

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		row := tx.QueryRowContext(ctx, `
			SELECT `+reworkInterventionColumns+`
			FROM rework_interventions
			WHERE operation_id = ?
		`, iv.OperationID)
		existing, scanErr := scanReworkIntervention(row)
		if scanErr == nil {
			out = existing
			replayed = true
			return nil
		}
		if !errors.Is(scanErr, sql.ErrNoRows) {
			return scanErr
		}

		nextNo := iv.InterventionNo
		if nextNo <= 0 {
			var maxNo int
			if err := tx.QueryRowContext(ctx, `
				SELECT COALESCE(MAX(intervention_no), 0)
				FROM rework_interventions
				WHERE iteration_id = ? AND task_id = ?
			`, iv.IterationID, iv.TaskID).Scan(&maxNo); err != nil {
				return fmt.Errorf("next intervention_no: %w", err)
			}
			nextNo = maxNo + 1
		}
		if iv.State == "" {
			iv.State = InterventionOpening
		}
		if iv.DecisionJSON == "" {
			iv.DecisionJSON = "{}"
		}
		if iv.MaxReminders == 0 {
			iv.MaxReminders = 2
		}
		iv.InterventionNo = nextNo
		iv.CreatedAt = now
		iv.UpdatedAt = now

		_, txErr := tx.ExecContext(ctx, `
			INSERT INTO rework_interventions (
				iteration_id, task_id, intervention_no, trigger_key, operation_id,
				planner_session_id, planner_lease_token, topic_key, topic_id,
				agent_id, model, thinking, state,
				decision_action, decision_id, decision_json, summary,
				reminder_count, max_reminders, last_reminded_turn_id,
				input_tokens, output_tokens, total_tokens,
				created_at, updated_at, finished_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, iv.IterationID, iv.TaskID, iv.InterventionNo, iv.TriggerKey, iv.OperationID,
			iv.PlannerSessionID, iv.PlannerLeaseToken, iv.TopicKey, iv.TopicID,
			iv.AgentID, iv.Model, iv.Thinking, string(iv.State),
			iv.DecisionAction, iv.DecisionID, iv.DecisionJSON, iv.Summary,
			iv.ReminderCount, iv.MaxReminders, iv.LastRemindedTurn,
			iv.InputTokens, iv.OutputTokens, iv.TotalTokens,
			iv.CreatedAt, iv.UpdatedAt, iv.FinishedAt)
		if txErr != nil {
			return fmt.Errorf("insert rework_interventions: %w", txErr)
		}
		out = iv
		return nil
	})
	return out, replayed, err
}

func (s *Store) BindReworkInterventionTopic(ctx context.Context, iterationID, taskID string, interventionNo int, topicID string) (ReworkIntervention, error) {
	now := s.NowMs()
	if _, err := s.db.ExecContext(ctx, `
		UPDATE rework_interventions
		SET topic_id = ?, state = ?, updated_at = ?
		WHERE iteration_id = ? AND task_id = ? AND intervention_no = ?
	`, topicID, string(InterventionRunning), now, iterationID, taskID, interventionNo); err != nil {
		return ReworkIntervention{}, fmt.Errorf("bind rework intervention topic: %w", err)
	}
	return s.GetReworkIntervention(ctx, iterationID, taskID, interventionNo)
}

func (s *Store) FinishReworkIntervention(
	ctx context.Context,
	iterationID, taskID string,
	interventionNo int,
	state InterventionState,
	decisionAction, decisionID, decisionJSON, summary string,
	inputTokens, outputTokens, totalTokens int64,
) (ReworkIntervention, error) {
	now := s.NowMs()
	if decisionJSON == "" {
		decisionJSON = "{}"
	}
	if totalTokens == 0 {
		totalTokens = inputTokens + outputTokens
	}
	if _, err := s.db.ExecContext(ctx, `
		UPDATE rework_interventions
		SET state = ?, decision_action = ?, decision_id = ?, decision_json = ?, summary = ?,
		    input_tokens = ?, output_tokens = ?, total_tokens = ?,
		    updated_at = ?, finished_at = ?
		WHERE iteration_id = ? AND task_id = ? AND intervention_no = ?
	`, string(state), decisionAction, decisionID, decisionJSON, summary,
		inputTokens, outputTokens, totalTokens,
		now, now, iterationID, taskID, interventionNo); err != nil {
		return ReworkIntervention{}, fmt.Errorf("finish rework intervention: %w", err)
	}
	return s.GetReworkIntervention(ctx, iterationID, taskID, interventionNo)
}

func (s *Store) RecordReworkInterventionReminder(ctx context.Context, iterationID, taskID string, interventionNo int, endedTurnID string) (ReworkIntervention, error) {
	now := s.NowMs()
	if _, err := s.db.ExecContext(ctx, `
		UPDATE rework_interventions
		SET reminder_count = reminder_count + 1, last_reminded_turn_id = ?, updated_at = ?
		WHERE iteration_id = ? AND task_id = ? AND intervention_no = ?
	`, endedTurnID, now, iterationID, taskID, interventionNo); err != nil {
		return ReworkIntervention{}, fmt.Errorf("record rework intervention reminder: %w", err)
	}
	return s.GetReworkIntervention(ctx, iterationID, taskID, interventionNo)
}

func (s *Store) GetReworkIntervention(ctx context.Context, iterationID, taskID string, interventionNo int) (ReworkIntervention, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+reworkInterventionColumns+`
		FROM rework_interventions
		WHERE iteration_id = ? AND task_id = ? AND intervention_no = ?
	`, iterationID, taskID, interventionNo)
	iv, err := scanReworkIntervention(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ReworkIntervention{}, fmt.Errorf("%w: rework intervention %s/%s#%d", domain.ErrNotFound, iterationID, taskID, interventionNo)
	}
	return iv, err
}

func (s *Store) GetReworkInterventionByTopicID(ctx context.Context, topicID string) (ReworkIntervention, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+reworkInterventionColumns+`
		FROM rework_interventions
		WHERE topic_id = ?
	`, topicID)
	iv, err := scanReworkIntervention(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ReworkIntervention{}, fmt.Errorf("%w: rework intervention for topic %q", domain.ErrNotFound, topicID)
	}
	return iv, err
}

func (s *Store) ListReworkInterventions(ctx context.Context, iterationID, taskID string) ([]ReworkIntervention, error) {
	var rows *sql.Rows
	var err error
	if taskID != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT `+reworkInterventionColumns+`
			FROM rework_interventions
			WHERE iteration_id = ? AND task_id = ?
			ORDER BY intervention_no ASC
		`, iterationID, taskID)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT `+reworkInterventionColumns+`
			FROM rework_interventions
			WHERE iteration_id = ?
			ORDER BY created_at ASC, task_id ASC, intervention_no ASC
		`, iterationID)
	}
	if err != nil {
		return nil, fmt.Errorf("list rework interventions: %w", err)
	}
	defer rows.Close()
	var out []ReworkIntervention
	for rows.Next() {
		iv, scanErr := scanReworkIntervention(rows)
		if scanErr != nil {
			return nil, fmt.Errorf("scan rework intervention: %w", scanErr)
		}
		out = append(out, iv)
	}
	return out, rows.Err()
}

func (s *Store) ListActiveReworkInterventions(ctx context.Context) ([]ReworkIntervention, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+reworkInterventionColumns+`
		FROM rework_interventions
		WHERE state IN ('opening', 'running')
		ORDER BY created_at ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("list active rework interventions: %w", err)
	}
	defer rows.Close()
	var out []ReworkIntervention
	for rows.Next() {
		iv, scanErr := scanReworkIntervention(rows)
		if scanErr != nil {
			return nil, fmt.Errorf("scan active rework intervention: %w", scanErr)
		}
		out = append(out, iv)
	}
	return out, rows.Err()
}
