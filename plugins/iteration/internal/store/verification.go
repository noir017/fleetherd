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

type TaskVerificationDecision string

const (
	TaskVerifyUnset   TaskVerificationDecision = ""
	TaskVerifyRequire TaskVerificationDecision = "require"
	TaskVerifyWaive   TaskVerificationDecision = "waive"
)

func (d TaskVerificationDecision) Valid() bool {
	switch d {
	case TaskVerifyUnset, TaskVerifyRequire, TaskVerifyWaive:
		return true
	default:
		return false
	}
}

type VerificationOutcome string

const (
	VerificationOpening     VerificationOutcome = "opening"
	VerificationRunning     VerificationOutcome = "running"
	VerificationPaused      VerificationOutcome = "paused"
	VerificationTakenOver   VerificationOutcome = "taken_over"
	VerificationPassed      VerificationOutcome = "passed"
	VerificationRejected    VerificationOutcome = "rejected"
	VerificationWaived      VerificationOutcome = "waived"
	VerificationInvalidated VerificationOutcome = "invalidated"
	VerificationFailed      VerificationOutcome = "failed"
)

func (o VerificationOutcome) IsTerminal() bool {
	switch o {
	case VerificationPassed, VerificationRejected, VerificationWaived, VerificationInvalidated, VerificationFailed:
		return true
	default:
		return false
	}
}

func (o VerificationOutcome) IsActive() bool {
	switch o {
	case VerificationOpening, VerificationRunning, VerificationPaused, VerificationTakenOver:
		return true
	default:
		return false
	}
}

type VerificationPolicy struct {
	IterationID         string                  `json:"iterationId"`
	Mode                domain.VerificationMode `json:"mode"`
	AllowManagerDecide  bool                    `json:"allowManagerDecide"`
	UnifiedRequirements string                  `json:"unifiedRequirements,omitempty"`
	UpdatedBy           string                  `json:"updatedBy,omitempty"`
	UpdatedAt           int64                   `json:"updatedAt"`
}

type TaskVerificationOverride struct {
	IterationID      string                   `json:"iterationId"`
	TaskID           string                   `json:"taskId"`
	HumanDecision    TaskVerificationDecision `json:"humanDecision,omitempty"`
	HumanReason      string                   `json:"humanReason,omitempty"`
	HumanActor       string                   `json:"humanActor,omitempty"`
	HumanUpdatedAt   int64                    `json:"humanUpdatedAt,omitempty"`
	ManagerDecision  TaskVerificationDecision `json:"managerDecision,omitempty"`
	ManagerReason    string                   `json:"managerReason,omitempty"`
	ManagerActor     string                   `json:"managerActor,omitempty"`
	ManagerUpdatedAt int64                    `json:"managerUpdatedAt,omitempty"`
}

type VerificationRun struct {
	IterationID          string                  `json:"iterationId"`
	TaskID               string                  `json:"taskId"`
	VerificationNo       int                     `json:"verificationNo"`
	AttemptNo            int                     `json:"attemptNo"`
	PolicyMode           domain.VerificationMode `json:"policyMode"`
	DecisionSource       string                  `json:"decisionSource"`
	DecisionReason       string                  `json:"decisionReason,omitempty"`
	Outcome              VerificationOutcome     `json:"outcome"`
	ControlStatus        string                  `json:"controlStatus"`
	OutcomeReason        string                  `json:"outcomeReason,omitempty"`
	TopicKey             string                  `json:"topicKey,omitempty"`
	TopicID              string                  `json:"topicId,omitempty"`
	AgentID              string                  `json:"agentId,omitempty"`
	Model                string                  `json:"model,omitempty"`
	Thinking             string                  `json:"thinking,omitempty"`
	Host                 string                  `json:"host,omitempty"`
	Cwd                  string                  `json:"cwd,omitempty"`
	GrantID              string                  `json:"grantId,omitempty"`
	ScopeID              string                  `json:"scopeId,omitempty"`
	Purpose              string                  `json:"purpose,omitempty"`
	ParentTopicID        string                  `json:"parentTopicId,omitempty"`
	OpenOperationID      string                  `json:"openOperationId,omitempty"`
	AgentSessionID       string                  `json:"agentSessionId,omitempty"`
	LastTurnID           string                  `json:"lastTurnId,omitempty"`
	ReminderCount        int                     `json:"reminderCount"`
	MaxReminders         int                     `json:"maxReminders"`
	LastRemindedTurnID   string                  `json:"lastRemindedTurnId,omitempty"`
	PromptTruncated      bool                    `json:"promptTruncated,omitempty"`
	PromptRunes          int                     `json:"promptRunes,omitempty"`
	ArtifactSnapshotJSON string                  `json:"artifactSnapshotJson"`
	ArtifactManifestHash string                  `json:"artifactManifestHash"`
	VerdictID            string                  `json:"verdictId,omitempty"`
	VerdictSummary       string                  `json:"verdictSummary,omitempty"`
	EvidenceJSON         string                  `json:"evidenceJson"`
	FindingsJSON         string                  `json:"findingsJson"`
	RequestHumanAccept   bool                    `json:"requestHumanAccept,omitempty"`
	HumanAcceptReason    string                  `json:"humanAcceptReason,omitempty"`
	VerdictTurn          int                     `json:"verdictTurn,omitempty"`
	VerdictAt            int64                   `json:"verdictAt,omitempty"`
	InvalidatedAt        int64                   `json:"invalidatedAt,omitempty"`
	InvalidatedReason    string                  `json:"invalidatedReason,omitempty"`
	CreatedAt            int64                   `json:"createdAt"`
	UpdatedAt            int64                   `json:"updatedAt"`
	FinishedAt           int64                   `json:"finishedAt,omitempty"`
}

type RecordVerificationVerdictInput struct {
	IterationID        string
	TaskID             string
	VerificationNo     int
	VerdictID          string
	Outcome            VerificationOutcome // VerificationPassed or VerificationRejected
	Summary            string
	EvidenceJSON       string
	FindingsJSON       string
	RequestHumanAccept bool
	HumanAcceptReason  string
	AgentSessionID     string
	TurnNo             int
	Actor              string
}

// SetVerificationPolicy persists the iteration verification policy and syncs iterations.verification_mode.
func (s *Store) SetVerificationPolicy(
	ctx context.Context,
	policy VerificationPolicy,
	eventID string,
) (VerificationPolicy, error) {
	if strings.TrimSpace(policy.IterationID) == "" {
		return VerificationPolicy{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if policy.Mode == "" {
		policy.Mode = domain.VerifyAll
	}
	if !policy.Mode.Valid() {
		return VerificationPolicy{}, fmt.Errorf("%w: invalid verification mode %q", domain.ErrInvalidInput, policy.Mode)
	}
	now := s.NowMs()
	policy.UpdatedAt = now
	if eventID == "" {
		eventID = fmt.Sprintf("evt-verify-policy:%s:%d", policy.IterationID, now)
	}

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := s.GetIterationTx(ctx, tx, policy.IterationID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO verification_policies (
				iteration_id, mode, allow_manager_decide, unified_requirements, updated_by, updated_at
			) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (iteration_id) DO UPDATE SET
				mode = excluded.mode,
				allow_manager_decide = excluded.allow_manager_decide,
				unified_requirements = excluded.unified_requirements,
				updated_by = excluded.updated_by,
				updated_at = excluded.updated_at
		`, policy.IterationID, string(policy.Mode), boolToInt(policy.AllowManagerDecide),
			policy.UnifiedRequirements, policy.UpdatedBy, now); err != nil {
			return fmt.Errorf("upsert verification_policy: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET verification_mode = ?, version = version + 1, updated_at = ?
			WHERE id = ?
		`, string(policy.Mode), now, policy.IterationID); err != nil {
			return fmt.Errorf("sync iterations.verification_mode: %w", err)
		}
		payload, _ := json.Marshal(map[string]any{
			"mode":               policy.Mode,
			"allowManagerDecide": policy.AllowManagerDecide,
		})
		_, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: policy.IterationID,
			Kind:        "verification.policy.updated",
			Actor:       policy.UpdatedBy,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		})
		return err
	})
	if err != nil {
		return VerificationPolicy{}, err
	}
	return policy, nil
}

// GetVerificationPolicy returns the iteration verification policy, falling back to iterations.verification_mode.
func (s *Store) GetVerificationPolicy(ctx context.Context, iterationID string) (VerificationPolicy, error) {
	if strings.TrimSpace(iterationID) == "" {
		return VerificationPolicy{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	var p VerificationPolicy
	var mode string
	var allowMgr int
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, mode, allow_manager_decide, unified_requirements, updated_by, updated_at
		FROM verification_policies
		WHERE iteration_id = ?
	`, iterationID).Scan(&p.IterationID, &mode, &allowMgr, &p.UnifiedRequirements, &p.UpdatedBy, &p.UpdatedAt)
	if err == nil {
		p.Mode = domain.VerificationMode(mode)
		p.AllowManagerDecide = allowMgr != 0
		return p, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return VerificationPolicy{}, fmt.Errorf("get verification_policy: %w", err)
	}

	it, err := s.GetIteration(ctx, iterationID)
	if err != nil {
		return VerificationPolicy{}, err
	}
	fallbackMode := it.VerificationMode
	if fallbackMode == "" {
		fallbackMode = domain.VerifyAll
	}
	return VerificationPolicy{
		IterationID: it.ID,
		Mode:        fallbackMode,
		UpdatedAt:   it.UpdatedAt,
	}, nil
}

// SetTaskVerificationHumanOverride sets or clears the human's per-task verification requirement/waiver.
func (s *Store) SetTaskVerificationHumanOverride(
	ctx context.Context,
	iterationID, taskID string,
	decision TaskVerificationDecision,
	reason, actor, eventID string,
) (TaskVerificationOverride, error) {
	if !decision.Valid() {
		return TaskVerificationOverride{}, fmt.Errorf("%w: invalid human verification decision %q", domain.ErrInvalidInput, decision)
	}
	now := s.NowMs()
	if eventID == "" {
		eventID = fmt.Sprintf("evt-verify-human:%s:%s:%d", iterationID, taskID, now)
	}
	var out TaskVerificationOverride
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := s.GetTaskTx(ctx, tx, iterationID, taskID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO task_verification_overrides (
				iteration_id, task_id, human_decision, human_reason, human_actor, human_updated_at
			) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (iteration_id, task_id) DO UPDATE SET
				human_decision = excluded.human_decision,
				human_reason = excluded.human_reason,
				human_actor = excluded.human_actor,
				human_updated_at = excluded.human_updated_at
		`, iterationID, taskID, string(decision), strings.TrimSpace(reason), strings.TrimSpace(actor), now); err != nil {
			return fmt.Errorf("upsert human verification override: %w", err)
		}
		payload, _ := json.Marshal(map[string]any{
			"decision": decision,
			"reason":   strings.TrimSpace(reason),
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			TaskID:      taskID,
			Kind:        "verification.override.human",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		var err error
		out, err = getTaskVerificationOverrideTx(ctx, tx, iterationID, taskID)
		return err
	})
	return out, err
}

// SetTaskVerificationManagerDecision records the manager agent's per-task suggestion without touching human overrides.
func (s *Store) SetTaskVerificationManagerDecision(
	ctx context.Context,
	iterationID, taskID string,
	decision TaskVerificationDecision,
	reason, actor, eventID string,
) (TaskVerificationOverride, error) {
	if !decision.Valid() {
		return TaskVerificationOverride{}, fmt.Errorf("%w: invalid manager verification decision %q", domain.ErrInvalidInput, decision)
	}
	now := s.NowMs()
	if eventID == "" {
		eventID = fmt.Sprintf("evt-verify-mgr:%s:%s:%d", iterationID, taskID, now)
	}
	var out TaskVerificationOverride
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := s.GetTaskTx(ctx, tx, iterationID, taskID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO task_verification_overrides (
				iteration_id, task_id, manager_decision, manager_reason, manager_actor, manager_updated_at
			) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (iteration_id, task_id) DO UPDATE SET
				manager_decision = excluded.manager_decision,
				manager_reason = excluded.manager_reason,
				manager_actor = excluded.manager_actor,
				manager_updated_at = excluded.manager_updated_at
		`, iterationID, taskID, string(decision), strings.TrimSpace(reason), strings.TrimSpace(actor), now); err != nil {
			return fmt.Errorf("upsert manager verification decision: %w", err)
		}
		payload, _ := json.Marshal(map[string]any{
			"decision": decision,
			"reason":   strings.TrimSpace(reason),
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			TaskID:      taskID,
			Kind:        "verification.override.manager",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		var err error
		out, err = getTaskVerificationOverrideTx(ctx, tx, iterationID, taskID)
		return err
	})
	return out, err
}

// GetTaskVerificationOverride returns the override record for a task, or an empty override if unset.
func (s *Store) GetTaskVerificationOverride(ctx context.Context, iterationID, taskID string) (TaskVerificationOverride, error) {
	if _, err := s.GetTask(ctx, iterationID, taskID); err != nil {
		return TaskVerificationOverride{}, err
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, task_id,
		       human_decision, human_reason, human_actor, human_updated_at,
		       manager_decision, manager_reason, manager_actor, manager_updated_at
		FROM task_verification_overrides
		WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID)
	out, err := scanTaskVerificationOverride(row)
	if errors.Is(err, domain.ErrNotFound) {
		return TaskVerificationOverride{IterationID: iterationID, TaskID: taskID}, nil
	}
	return out, err
}

func getTaskVerificationOverrideTx(ctx context.Context, tx *sql.Tx, iterationID, taskID string) (TaskVerificationOverride, error) {
	row := tx.QueryRowContext(ctx, `
		SELECT iteration_id, task_id,
		       human_decision, human_reason, human_actor, human_updated_at,
		       manager_decision, manager_reason, manager_actor, manager_updated_at
		FROM task_verification_overrides
		WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID)
	out, err := scanTaskVerificationOverride(row)
	if errors.Is(err, domain.ErrNotFound) {
		return TaskVerificationOverride{IterationID: iterationID, TaskID: taskID}, nil
	}
	return out, err
}

func scanTaskVerificationOverride(sc rowScanner) (TaskVerificationOverride, error) {
	var o TaskVerificationOverride
	var hDec, mDec string
	err := sc.Scan(
		&o.IterationID, &o.TaskID,
		&hDec, &o.HumanReason, &o.HumanActor, &o.HumanUpdatedAt,
		&mDec, &o.ManagerReason, &o.ManagerActor, &o.ManagerUpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return TaskVerificationOverride{}, domain.ErrNotFound
	}
	if err != nil {
		return TaskVerificationOverride{}, fmt.Errorf("scan task_verification_override: %w", err)
	}
	o.HumanDecision = TaskVerificationDecision(hDec)
	o.ManagerDecision = TaskVerificationDecision(mDec)
	return o, nil
}

// CreateVerificationRun atomically allocates the next verification_no and inserts a run.
// If openOperationID already exists, returns the existing run with existed=true.
func (s *Store) CreateVerificationRun(
	ctx context.Context,
	run VerificationRun,
	eventID, actor string,
) (VerificationRun, bool, error) {
	now := s.NowMs()
	if run.ArtifactSnapshotJSON == "" {
		run.ArtifactSnapshotJSON = "[]"
	}
	if run.EvidenceJSON == "" {
		run.EvidenceJSON = "[]"
	}
	if run.FindingsJSON == "" {
		run.FindingsJSON = "[]"
	}
	if run.ControlStatus == "" {
		run.ControlStatus = "active"
	}
	if run.Host == "" {
		run.Host = "local"
	}
	if run.Purpose == "" {
		run.Purpose = "review"
	}
	run.CreatedAt = now
	run.UpdatedAt = now
	if run.Outcome == VerificationWaived {
		run.FinishedAt = now
	}

	var out VerificationRun
	var existed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := s.GetTaskTx(ctx, tx, run.IterationID, run.TaskID); err != nil {
			return err
		}
		if run.OpenOperationID != "" {
			existing, err := getVerificationRunByOpenOpTx(ctx, tx, run.OpenOperationID)
			if err == nil {
				out = existing
				existed = true
				return nil
			}
			if !errors.Is(err, domain.ErrNotFound) {
				return err
			}
		}

		var maxNo int
		if err := tx.QueryRowContext(ctx, `
			SELECT COALESCE(MAX(verification_no), 0)
			FROM verification_runs
			WHERE iteration_id = ? AND task_id = ?
		`, run.IterationID, run.TaskID).Scan(&maxNo); err != nil {
			return fmt.Errorf("next verification_no: %w", err)
		}
		run.VerificationNo = maxNo + 1
		if run.Outcome != VerificationWaived && run.TopicKey == "" {
			run.TopicKey = fmt.Sprintf("iter:%s:task:%s:v%d", run.IterationID, run.TaskID, run.VerificationNo)
		}

		_, err := tx.ExecContext(ctx, `
			INSERT INTO verification_runs (
				iteration_id, task_id, verification_no, attempt_no,
				policy_mode, decision_source, decision_reason,
				outcome, control_status, outcome_reason,
				topic_key, topic_id, agent_id, model, thinking,
				host, cwd, grant_id, scope_id, purpose, parent_topic_id, open_operation_id,
				agent_session_id, last_turn_id, reminder_count, max_reminders, last_reminded_turn_id,
				prompt_truncated, prompt_runes,
				artifact_snapshot_json, artifact_manifest_hash,
				verdict_id, verdict_summary, evidence_json, findings_json,
				request_human_accept, human_accept_reason, verdict_turn, verdict_at,
				invalidated_at, invalidated_reason,
				created_at, updated_at, finished_at
			) VALUES (
				?, ?, ?, ?,
				?, ?, ?,
				?, ?, ?,
				?, ?, ?, ?, ?,
				?, ?, ?, ?, ?, ?, ?,
				?, ?, ?, ?, ?,
				?, ?,
				?, ?,
				?, ?, ?, ?,
				?, ?, ?, ?,
				?, ?,
				?, ?, ?
			)
		`,
			run.IterationID, run.TaskID, run.VerificationNo, run.AttemptNo,
			string(run.PolicyMode), run.DecisionSource, run.DecisionReason,
			string(run.Outcome), run.ControlStatus, run.OutcomeReason,
			run.TopicKey, run.TopicID, run.AgentID, run.Model, run.Thinking,
			run.Host, run.Cwd, run.GrantID, run.ScopeID, run.Purpose, run.ParentTopicID, run.OpenOperationID,
			run.AgentSessionID, run.LastTurnID, run.ReminderCount, run.MaxReminders, run.LastRemindedTurnID,
			boolToInt(run.PromptTruncated), run.PromptRunes,
			run.ArtifactSnapshotJSON, run.ArtifactManifestHash,
			run.VerdictID, run.VerdictSummary, run.EvidenceJSON, run.FindingsJSON,
			boolToInt(run.RequestHumanAccept), run.HumanAcceptReason, run.VerdictTurn, run.VerdictAt,
			run.InvalidatedAt, run.InvalidatedReason,
			run.CreatedAt, run.UpdatedAt, run.FinishedAt,
		)
		if err != nil {
			return fmt.Errorf("insert verification_run: %w", err)
		}

		nextTaskStatus := domain.TaskVerifying
		waitReason := ""
		eventKind := "verification.started"
		if run.Outcome == VerificationWaived {
			nextTaskStatus = domain.TaskPendingAccept
			waitReason = "verification_waived"
			eventKind = "verification.waived"
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE tasks
			SET status = ?, wait_reason = ?, needs_recheck = 0, recheck_reason = '', version = version + 1, updated_at = ?
			WHERE iteration_id = ? AND id = ?
		`, string(nextTaskStatus), waitReason, now, run.IterationID, run.TaskID); err != nil {
			return fmt.Errorf("update task status for verification: %w", err)
		}

		if eventID == "" {
			eventID = fmt.Sprintf("evt-%s:%s:%s:v%d", eventKind, run.IterationID, run.TaskID, run.VerificationNo)
		}
		payload, _ := json.Marshal(map[string]any{
			"verificationNo":       run.VerificationNo,
			"attemptNo":            run.AttemptNo,
			"policyMode":           run.PolicyMode,
			"decisionSource":       run.DecisionSource,
			"decisionReason":       run.DecisionReason,
			"outcome":              run.Outcome,
			"agentId":              run.AgentID,
			"artifactManifestHash": run.ArtifactManifestHash,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: run.IterationID,
			TaskID:      run.TaskID,
			AttemptNo:   run.AttemptNo,
			Kind:        eventKind,
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		out = run
		return nil
	})
	return out, existed, err
}

// BindVerificationTopic records the gateway topicId and initial turnId after topics.open succeeds.
func (s *Store) BindVerificationTopic(
	ctx context.Context,
	iterationID, taskID string,
	verificationNo int,
	topicID, turnID, eventID, actor string,
) (VerificationRun, error) {
	now := s.NowMs()
	var out VerificationRun
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		if err != nil {
			return err
		}
		nextOutcome := cur.Outcome
		if cur.Outcome == VerificationOpening {
			nextOutcome = VerificationRunning
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE verification_runs
			SET topic_id = ?, last_turn_id = CASE WHEN ? <> '' THEN ? ELSE last_turn_id END,
			    outcome = ?, updated_at = ?
			WHERE iteration_id = ? AND task_id = ? AND verification_no = ?
		`, topicID, turnID, turnID, string(nextOutcome), now, iterationID, taskID, verificationNo); err != nil {
			return fmt.Errorf("bind verification topic: %w", err)
		}
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"verificationNo": verificationNo,
				"topicId":        topicID,
				"turnId":         turnID,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				TaskID:      taskID,
				AttemptNo:   cur.AttemptNo,
				Kind:        "verification.session.opened",
				Actor:       actor,
				PayloadJSON: string(payload),
				CreatedAt:   now,
			}); err != nil {
				return err
			}
		}
		out, err = getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		return err
	})
	return out, err
}

// RecordVerificationVerdict atomically stores a pass/reject verdict, deduplicating repeats.
func (s *Store) RecordVerificationVerdict(
	ctx context.Context,
	in RecordVerificationVerdictInput,
) (VerificationRun, bool, error) {
	if in.Outcome != VerificationPassed && in.Outcome != VerificationRejected {
		return VerificationRun{}, false, fmt.Errorf("%w: verdict outcome must be passed or rejected", domain.ErrInvalidInput)
	}
	now := s.NowMs()
	var out VerificationRun
	var dedup bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := getVerificationRunTx(ctx, tx, in.IterationID, in.TaskID, in.VerificationNo)
		if err != nil {
			return err
		}
		if cur.VerdictID != "" {
			out = cur
			dedup = true
			return nil
		}
		evJSON := in.EvidenceJSON
		if evJSON == "" {
			evJSON = "[]"
		}
		findJSON := in.FindingsJSON
		if findJSON == "" {
			findJSON = "[]"
		}
		outcomeReason := "verdict_passed"
		nextTaskStatus := domain.TaskPendingAccept
		waitReason := ""
		if in.Outcome == VerificationRejected {
			outcomeReason = "verdict_rejected"
			nextTaskStatus = domain.TaskFailed
			waitReason = "verification_rejected"
		}

		if _, err := tx.ExecContext(ctx, `
			UPDATE verification_runs
			SET outcome = ?, outcome_reason = ?,
			    verdict_id = ?, verdict_summary = ?,
			    evidence_json = ?, findings_json = ?,
			    request_human_accept = ?, human_accept_reason = ?,
			    agent_session_id = CASE WHEN ? <> '' THEN ? ELSE agent_session_id END,
			    verdict_turn = ?, verdict_at = ?, updated_at = ?, finished_at = ?
			WHERE iteration_id = ? AND task_id = ? AND verification_no = ?
		`,
			string(in.Outcome), outcomeReason,
			in.VerdictID, in.Summary,
			evJSON, findJSON,
			boolToInt(in.RequestHumanAccept), in.HumanAcceptReason,
			in.AgentSessionID, in.AgentSessionID,
			in.TurnNo, now, now, now,
			in.IterationID, in.TaskID, in.VerificationNo,
		); err != nil {
			return fmt.Errorf("record verification verdict: %w", err)
		}

		if _, err := tx.ExecContext(ctx, `
			UPDATE tasks
			SET status = ?, wait_reason = ?, version = version + 1, updated_at = ?
			WHERE iteration_id = ? AND id = ?
		`, string(nextTaskStatus), waitReason, now, in.IterationID, in.TaskID); err != nil {
			return fmt.Errorf("update task after verdict: %w", err)
		}

		payload, _ := json.Marshal(map[string]any{
			"verificationNo":       in.VerificationNo,
			"verdictId":            in.VerdictID,
			"outcome":              in.Outcome,
			"requestHumanAccept":   in.RequestHumanAccept,
			"artifactManifestHash": cur.ArtifactManifestHash,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("evt-verify-verdict:%s:%s:v%d", in.IterationID, in.TaskID, in.VerificationNo),
			IterationID: in.IterationID,
			TaskID:      in.TaskID,
			AttemptNo:   cur.AttemptNo,
			Kind:        "verification." + string(in.Outcome),
			Actor:       in.Actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}

		out, err = getVerificationRunTx(ctx, tx, in.IterationID, in.TaskID, in.VerificationNo)
		return err
	})
	return out, dedup, err
}

// RecordVerificationReminder increments reminder_count once per ended turnId.
func (s *Store) RecordVerificationReminder(
	ctx context.Context,
	iterationID, taskID string,
	verificationNo int,
	endedTurnID, newTurnID, actor string,
) (VerificationRun, bool, error) {
	now := s.NowMs()
	var out VerificationRun
	var incremented bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		if err != nil {
			return err
		}
		if endedTurnID != "" && cur.LastRemindedTurnID == endedTurnID {
			out = cur
			return nil
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE verification_runs
			SET reminder_count = reminder_count + 1,
			    last_reminded_turn_id = ?,
			    last_turn_id = CASE WHEN ? <> '' THEN ? ELSE last_turn_id END,
			    updated_at = ?
			WHERE iteration_id = ? AND task_id = ? AND verification_no = ?
		`, endedTurnID, newTurnID, newTurnID, now, iterationID, taskID, verificationNo); err != nil {
			return fmt.Errorf("record verification reminder: %w", err)
		}
		incremented = true
		out, err = getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		if err != nil {
			return err
		}
		payload, _ := json.Marshal(map[string]any{
			"verificationNo": verificationNo,
			"reminderCount":  out.ReminderCount,
			"endedTurnId":    endedTurnID,
		})
		_, err = s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("evt-verify-remind:%s:%s:v%d:r%d", iterationID, taskID, verificationNo, out.ReminderCount),
			IterationID: iterationID,
			TaskID:      taskID,
			AttemptNo:   out.AttemptNo,
			Kind:        "verification.reminder.sent",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		})
		return err
	})
	return out, incremented, err
}

// UpdateVerificationControl applies topic.control.changed transitions.
func (s *Store) UpdateVerificationControl(
	ctx context.Context,
	iterationID, taskID string,
	verificationNo int,
	controlStatus string,
	nextOutcome VerificationOutcome,
	reason, actor string,
) (VerificationRun, error) {
	now := s.NowMs()
	var out VerificationRun
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		if err != nil {
			return err
		}
		if cur.Outcome.IsTerminal() {
			out = cur
			return nil
		}
		finishedAt := cur.FinishedAt
		if nextOutcome.IsTerminal() && finishedAt == 0 {
			finishedAt = now
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE verification_runs
			SET control_status = ?, outcome = ?, outcome_reason = CASE WHEN ? <> '' THEN ? ELSE outcome_reason END,
			    updated_at = ?, finished_at = ?
			WHERE iteration_id = ? AND task_id = ? AND verification_no = ?
		`, controlStatus, string(nextOutcome), reason, reason, now, finishedAt, iterationID, taskID, verificationNo); err != nil {
			return fmt.Errorf("update verification control: %w", err)
		}
		out, err = getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		return err
	})
	return out, err
}

// FinishVerificationFailed transitions a non-terminal verification run to failed.
func (s *Store) FinishVerificationFailed(
	ctx context.Context,
	iterationID, taskID string,
	verificationNo int,
	reason, eventID, actor string,
) (VerificationRun, bool, error) {
	now := s.NowMs()
	var out VerificationRun
	var transitioned bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		if err != nil {
			return err
		}
		if cur.Outcome.IsTerminal() {
			out = cur
			return nil
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE verification_runs
			SET outcome = ?, outcome_reason = ?, updated_at = ?, finished_at = ?
			WHERE iteration_id = ? AND task_id = ? AND verification_no = ?
		`, string(VerificationFailed), reason, now, now, iterationID, taskID, verificationNo); err != nil {
			return fmt.Errorf("finish verification failed: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE tasks
			SET status = ?, wait_reason = ?, version = version + 1, updated_at = ?
			WHERE iteration_id = ? AND id = ? AND status = ?
		`, string(domain.TaskFailed), reason, now, iterationID, taskID, string(domain.TaskVerifying)); err != nil {
			return fmt.Errorf("update task after verification failed: %w", err)
		}
		if eventID == "" {
			eventID = fmt.Sprintf("evt-verify-fail:%s:%s:v%d", iterationID, taskID, verificationNo)
		}
		payload, _ := json.Marshal(map[string]any{
			"verificationNo": verificationNo,
			"reason":         reason,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			TaskID:      taskID,
			AttemptNo:   cur.AttemptNo,
			Kind:        "verification.failed",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		transitioned = true
		out, err = getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		return err
	})
	return out, transitioned, err
}

// InvalidateVerificationRun marks one specific verification run as invalidated (stale).
func (s *Store) InvalidateVerificationRun(
	ctx context.Context,
	iterationID, taskID string,
	verificationNo int,
	reason, actor string,
) (VerificationRun, bool, error) {
	now := s.NowMs()
	var out VerificationRun
	var changed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		if err != nil {
			return err
		}
		if cur.Outcome == VerificationInvalidated {
			out = cur
			return nil
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE verification_runs
			SET outcome = ?, outcome_reason = ?, invalidated_at = ?, invalidated_reason = ?,
			    updated_at = ?, finished_at = CASE WHEN finished_at = 0 THEN ? ELSE finished_at END
			WHERE iteration_id = ? AND task_id = ? AND verification_no = ?
		`, string(VerificationInvalidated), reason, now, reason, now, now, iterationID, taskID, verificationNo); err != nil {
			return fmt.Errorf("invalidate verification run: %w", err)
		}
		// If the task was sitting in pending_accept relying on this verdict, pull it back to verifying with needs_recheck.
		if _, err := tx.ExecContext(ctx, `
			UPDATE tasks
			SET status = CASE WHEN status = ? THEN ? ELSE status END,
			    wait_reason = CASE WHEN status = ? THEN 'verification_invalidated' ELSE wait_reason END,
			    needs_recheck = 1,
			    recheck_reason = ?,
			    version = version + 1,
			    updated_at = ?
			WHERE iteration_id = ? AND id = ?
		`, string(domain.TaskPendingAccept), string(domain.TaskVerifying), string(domain.TaskPendingAccept),
			reason, now, iterationID, taskID); err != nil {
			return fmt.Errorf("mark task recheck on verification invalidation: %w", err)
		}
		payload, _ := json.Marshal(map[string]any{
			"verificationNo": verificationNo,
			"previousOutcome": cur.Outcome,
			"reason":         reason,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("evt-verify-invalid:%s:%s:v%d:%d", iterationID, taskID, verificationNo, now),
			IterationID: iterationID,
			TaskID:      taskID,
			AttemptNo:   cur.AttemptNo,
			Kind:        "verification.invalidated",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		changed = true
		out, err = getVerificationRunTx(ctx, tx, iterationID, taskID, verificationNo)
		return err
	})
	return out, changed, err
}

// InvalidateTaskVerifications invalidates all passed or waived verification runs for a task.
func (s *Store) InvalidateTaskVerifications(
	ctx context.Context,
	iterationID, taskID, reason, actor string,
) (int, error) {
	runs, err := s.ListVerificationRuns(ctx, iterationID, taskID)
	if err != nil {
		return 0, err
	}
	count := 0
	for _, r := range runs {
		if r.Outcome == VerificationPassed || r.Outcome == VerificationWaived {
			_, changed, err := s.InvalidateVerificationRun(ctx, iterationID, taskID, r.VerificationNo, reason, actor)
			if err != nil {
				return count, err
			}
			if changed {
				count++
			}
		}
	}
	return count, nil
}

const verificationRunSelectCols = `
	iteration_id, task_id, verification_no, attempt_no,
	policy_mode, decision_source, decision_reason,
	outcome, control_status, outcome_reason,
	topic_key, topic_id, agent_id, model, thinking,
	host, cwd, grant_id, scope_id, purpose, parent_topic_id, open_operation_id,
	agent_session_id, last_turn_id, reminder_count, max_reminders, last_reminded_turn_id,
	prompt_truncated, prompt_runes,
	artifact_snapshot_json, artifact_manifest_hash,
	verdict_id, verdict_summary, evidence_json, findings_json,
	request_human_accept, human_accept_reason, verdict_turn, verdict_at,
	invalidated_at, invalidated_reason,
	created_at, updated_at, finished_at
`

func (s *Store) GetVerificationRun(ctx context.Context, iterationID, taskID string, verificationNo int) (VerificationRun, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+verificationRunSelectCols+` FROM verification_runs WHERE iteration_id = ? AND task_id = ? AND verification_no = ?`,
		iterationID, taskID, verificationNo,
	)
	return scanVerificationRun(row)
}

func getVerificationRunTx(ctx context.Context, tx *sql.Tx, iterationID, taskID string, verificationNo int) (VerificationRun, error) {
	row := tx.QueryRowContext(ctx,
		`SELECT `+verificationRunSelectCols+` FROM verification_runs WHERE iteration_id = ? AND task_id = ? AND verification_no = ?`,
		iterationID, taskID, verificationNo,
	)
	return scanVerificationRun(row)
}

func getVerificationRunByOpenOpTx(ctx context.Context, tx *sql.Tx, openOpID string) (VerificationRun, error) {
	row := tx.QueryRowContext(ctx,
		`SELECT `+verificationRunSelectCols+` FROM verification_runs WHERE open_operation_id = ?`,
		openOpID,
	)
	return scanVerificationRun(row)
}

func (s *Store) GetVerificationRunByTopicID(ctx context.Context, topicID string) (VerificationRun, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+verificationRunSelectCols+` FROM verification_runs WHERE topic_id = ?`,
		topicID,
	)
	return scanVerificationRun(row)
}

func (s *Store) GetLatestVerificationRun(ctx context.Context, iterationID, taskID string) (VerificationRun, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+verificationRunSelectCols+` FROM verification_runs WHERE iteration_id = ? AND task_id = ? ORDER BY verification_no DESC LIMIT 1`,
		iterationID, taskID,
	)
	return scanVerificationRun(row)
}

func (s *Store) ListVerificationRuns(ctx context.Context, iterationID, taskID string) ([]VerificationRun, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if taskID != "" {
		rows, err = s.db.QueryContext(ctx,
			`SELECT `+verificationRunSelectCols+` FROM verification_runs WHERE iteration_id = ? AND task_id = ? ORDER BY verification_no ASC`,
			iterationID, taskID,
		)
	} else {
		rows, err = s.db.QueryContext(ctx,
			`SELECT `+verificationRunSelectCols+` FROM verification_runs WHERE iteration_id = ? ORDER BY task_id ASC, verification_no ASC`,
			iterationID,
		)
	}
	if err != nil {
		return nil, fmt.Errorf("list verification_runs: %w", err)
	}
	defer rows.Close()

	out := make([]VerificationRun, 0)
	for rows.Next() {
		r, err := scanVerificationRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) ListActiveVerificationRuns(ctx context.Context) ([]VerificationRun, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+verificationRunSelectCols+` FROM verification_runs WHERE outcome IN ('opening', 'running', 'paused', 'taken_over') ORDER BY updated_at ASC`,
	)
	if err != nil {
		return nil, fmt.Errorf("list active verification_runs: %w", err)
	}
	defer rows.Close()

	out := make([]VerificationRun, 0)
	for rows.Next() {
		r, err := scanVerificationRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func scanVerificationRun(sc rowScanner) (VerificationRun, error) {
	var r VerificationRun
	var policyMode, outcome string
	var promptTrunc, reqHuman int
	err := sc.Scan(
		&r.IterationID, &r.TaskID, &r.VerificationNo, &r.AttemptNo,
		&policyMode, &r.DecisionSource, &r.DecisionReason,
		&outcome, &r.ControlStatus, &r.OutcomeReason,
		&r.TopicKey, &r.TopicID, &r.AgentID, &r.Model, &r.Thinking,
		&r.Host, &r.Cwd, &r.GrantID, &r.ScopeID, &r.Purpose, &r.ParentTopicID, &r.OpenOperationID,
		&r.AgentSessionID, &r.LastTurnID, &r.ReminderCount, &r.MaxReminders, &r.LastRemindedTurnID,
		&promptTrunc, &r.PromptRunes,
		&r.ArtifactSnapshotJSON, &r.ArtifactManifestHash,
		&r.VerdictID, &r.VerdictSummary, &r.EvidenceJSON, &r.FindingsJSON,
		&reqHuman, &r.HumanAcceptReason, &r.VerdictTurn, &r.VerdictAt,
		&r.InvalidatedAt, &r.InvalidatedReason,
		&r.CreatedAt, &r.UpdatedAt, &r.FinishedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return VerificationRun{}, domain.ErrNotFound
	}
	if err != nil {
		return VerificationRun{}, fmt.Errorf("scan verification_run: %w", err)
	}
	r.PolicyMode = domain.VerificationMode(policyMode)
	r.Outcome = VerificationOutcome(outcome)
	r.PromptTruncated = promptTrunc != 0
	r.RequestHumanAccept = reqHuman != 0
	return r, nil
}
