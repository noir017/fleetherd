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

type AcceptanceMode string

const (
	AcceptanceAuto       AcceptanceMode = "auto"
	AcceptanceOnDemand   AcceptanceMode = "on_demand"
	AcceptanceAllConfirm AcceptanceMode = "all_confirm"
)

func (m AcceptanceMode) Valid() bool {
	switch m {
	case AcceptanceAuto, AcceptanceOnDemand, AcceptanceAllConfirm:
		return true
	default:
		return false
	}
}

type TaskAcceptanceHumanDecision string

const (
	TaskAcceptHumanUnset   TaskAcceptanceHumanDecision = ""
	TaskAcceptHumanRequire TaskAcceptanceHumanDecision = "require_human"
)

func (d TaskAcceptanceHumanDecision) Valid() bool {
	switch d {
	case TaskAcceptHumanUnset, TaskAcceptHumanRequire:
		return true
	default:
		return false
	}
}

type NLRuleJudgment string

const (
	NLRuleUnset      NLRuleJudgment = ""
	NLRuleMatched    NLRuleJudgment = "matched"
	NLRuleNotMatched NLRuleJudgment = "not_matched"
	NLRuleUncertain  NLRuleJudgment = "uncertain"
)

func (j NLRuleJudgment) Valid() bool {
	switch j {
	case NLRuleUnset, NLRuleMatched, NLRuleNotMatched, NLRuleUncertain:
		return true
	default:
		return false
	}
}

type AcceptanceStatus string

const (
	AcceptanceStatusPendingHuman  AcceptanceStatus = "pending_human"
	AcceptanceStatusAccepted      AcceptanceStatus = "accepted"
	AcceptanceStatusRejected      AcceptanceStatus = "rejected"
	AcceptanceStatusLandingFailed AcceptanceStatus = "landing_failed"
	AcceptanceStatusInvalidated   AcceptanceStatus = "invalidated"
)

func (s AcceptanceStatus) Valid() bool {
	switch s {
	case AcceptanceStatusPendingHuman, AcceptanceStatusAccepted, AcceptanceStatusRejected,
		AcceptanceStatusLandingFailed, AcceptanceStatusInvalidated:
		return true
	default:
		return false
	}
}

type AcceptancePolicy struct {
	IterationID         string         `json:"iterationId"`
	Mode                AcceptanceMode `json:"mode"`
	RequireHumanPaths   []string       `json:"requireHumanPaths,omitempty"`
	AutoAcceptPaths     []string       `json:"autoAcceptPaths,omitempty"`
	RequireHumanKinds   []string       `json:"requireHumanKinds,omitempty"`
	NaturalLanguageRule string         `json:"naturalLanguageRule,omitempty"`
	UpdatedBy           string         `json:"updatedBy,omitempty"`
	UpdatedAt           int64          `json:"updatedAt,omitempty"`
}

type TaskAcceptanceOverride struct {
	IterationID                 string                      `json:"iterationId"`
	TaskID                      string                      `json:"taskId"`
	HumanDecision               TaskAcceptanceHumanDecision `json:"humanDecision,omitempty"`
	HumanReason                 string                      `json:"humanReason,omitempty"`
	HumanUpdatedBy              string                      `json:"humanUpdatedBy,omitempty"`
	HumanUpdatedAt              int64                       `json:"humanUpdatedAt,omitempty"`
	AgentEscalated              bool                        `json:"agentEscalated,omitempty"`
	AgentEscalationRole         string                      `json:"agentEscalationRole,omitempty"`
	AgentEscalationReason       string                      `json:"agentEscalationReason,omitempty"`
	AgentEscalatedBy            string                      `json:"agentEscalatedBy,omitempty"`
	AgentEscalatedAt            int64                       `json:"agentEscalatedAt,omitempty"`
	AgentEscalationManifestHash string                      `json:"agentEscalationManifestHash,omitempty"`
	NLRuleJudgment              NLRuleJudgment              `json:"nlRuleJudgment,omitempty"`
	NLRuleReason                string                      `json:"nlRuleReason,omitempty"`
	NLRuleJudgedBy              string                      `json:"nlRuleJudgedBy,omitempty"`
	NLRuleJudgedAt              int64                       `json:"nlRuleJudgedAt,omitempty"`
	NLRuleManifestHash          string                      `json:"nlRuleManifestHash,omitempty"`
}

// LandingNext says what follows a failed landing. Empty: nothing by itself, a person or a new grant is needed.
type LandingNext string

const (
	LandingNextRework LandingNext = "rework"
	LandingNextRetry  LandingNext = "retry"
)

type AcceptanceRecord struct {
	IterationID          string              `json:"iterationId"`
	TaskID               string              `json:"taskId"`
	AcceptanceNo         int                 `json:"acceptanceNo"`
	AttemptNo            int                 `json:"attemptNo"`
	VerificationNo       int                 `json:"verificationNo"`
	VerificationOutcome  VerificationOutcome `json:"verificationOutcome,omitempty"`
	PolicyMode           AcceptanceMode      `json:"policyMode"`
	Status               AcceptanceStatus    `json:"status"`
	DecisionSource       string              `json:"decisionSource,omitempty"`
	DecidedBy            string              `json:"decidedBy,omitempty"`
	DecidedAt            int64               `json:"decidedAt,omitempty"`
	Reason               string              `json:"reason,omitempty"`
	HumanReason          string              `json:"humanReason,omitempty"` // the person's own, where Reason says why the landing failed
	TriggersJSON         string              `json:"triggersJson"`
	ArtifactManifestHash string              `json:"artifactManifestHash,omitempty"`
	ArtifactSnapshotJSON string              `json:"artifactSnapshotJson"`
	ChangedFilesJSON     string              `json:"changedFilesJson"`
	LandingStatus        string              `json:"landingStatus,omitempty"`
	LandingDetail        string              `json:"landingDetail,omitempty"`
	LandingNext          LandingNext         `json:"landingNext,omitempty"`
	InvalidatedReason    string              `json:"invalidatedReason,omitempty"`
	InvalidatedBy        string              `json:"invalidatedBy,omitempty"`
	InvalidatedAt        int64               `json:"invalidatedAt,omitempty"`
	CreatedAt            int64               `json:"createdAt"`
	UpdatedAt            int64               `json:"updatedAt"`
}

// AcceptedAnyway: a person took the result although no verification had passed it.
func (r AcceptanceRecord) AcceptedAnyway() bool {
	return r.Status == AcceptanceStatusAccepted && r.DecisionSource == "human_override_accept" &&
		r.VerificationOutcome != VerificationPassed && r.VerificationOutcome != VerificationWaived
}

func cleanStringList(items []string) []string {
	if len(items) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, raw := range items {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func marshalStringSlice(items []string) string {
	if len(items) == 0 {
		return "[]"
	}
	b, err := json.Marshal(items)
	if err != nil {
		return "[]"
	}
	return string(b)
}

func unmarshalStringSlice(raw string) []string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "[]" || trimmed == "null" {
		return nil
	}
	var out []string
	if err := json.Unmarshal([]byte(trimmed), &out); err != nil {
		return nil
	}
	return cleanStringList(out)
}

// UpsertAcceptancePolicy persists an iteration's acceptance policy atomically with an audit event.
func (s *Store) UpsertAcceptancePolicy(ctx context.Context, p AcceptancePolicy, eventID string) (AcceptancePolicy, error) {
	p.IterationID = strings.TrimSpace(p.IterationID)
	if p.IterationID == "" {
		return AcceptancePolicy{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if !p.Mode.Valid() {
		return AcceptancePolicy{}, fmt.Errorf("%w: invalid acceptance mode %q", domain.ErrInvalidInput, p.Mode)
	}
	p.RequireHumanPaths = cleanStringList(p.RequireHumanPaths)
	p.AutoAcceptPaths = cleanStringList(p.AutoAcceptPaths)
	p.RequireHumanKinds = cleanStringList(p.RequireHumanKinds)
	for _, kind := range p.RequireHumanKinds {
		switch kind {
		case ArtifactKindFile, ArtifactKindDirectory, ArtifactKindGitCommit, ArtifactKindLink:
		default:
			return AcceptancePolicy{}, fmt.Errorf("%w: invalid requireHumanKind %q", domain.ErrInvalidInput, kind)
		}
	}
	p.NaturalLanguageRule = strings.TrimSpace(p.NaturalLanguageRule)
	p.UpdatedBy = strings.TrimSpace(p.UpdatedBy)

	var saved AcceptancePolicy
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getIterationQuery(ctx, tx, p.IterationID); err != nil {
			return err
		}
		now := s.now().UnixMilli()
		p.UpdatedAt = now
		_, err := tx.ExecContext(ctx, `
			INSERT INTO acceptance_policies (
				iteration_id, mode, require_human_paths_json, auto_accept_paths_json,
				require_human_kinds_json, natural_language_rule, updated_by, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				mode = excluded.mode,
				require_human_paths_json = excluded.require_human_paths_json,
				auto_accept_paths_json = excluded.auto_accept_paths_json,
				require_human_kinds_json = excluded.require_human_kinds_json,
				natural_language_rule = excluded.natural_language_rule,
				updated_by = excluded.updated_by,
				updated_at = excluded.updated_at
		`,
			p.IterationID,
			string(p.Mode),
			marshalStringSlice(p.RequireHumanPaths),
			marshalStringSlice(p.AutoAcceptPaths),
			marshalStringSlice(p.RequireHumanKinds),
			p.NaturalLanguageRule,
			p.UpdatedBy,
			now,
		)
		if err != nil {
			return fmt.Errorf("upsert acceptance_policy: %w", err)
		}
		if strings.TrimSpace(eventID) == "" {
			eventID = fmt.Sprintf("acceptance.policy:%s:%d", p.IterationID, now)
		}
		payload, _ := json.Marshal(map[string]any{
			"mode":                p.Mode,
			"requireHumanPaths":   p.RequireHumanPaths,
			"autoAcceptPaths":     p.AutoAcceptPaths,
			"requireHumanKinds":   p.RequireHumanKinds,
			"naturalLanguageRule": p.NaturalLanguageRule,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: p.IterationID,
			Kind:        "acceptance.policy_updated",
			Actor:       p.UpdatedBy,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		saved = p
		return nil
	})
	return saved, err
}

// GetAcceptancePolicy returns the iteration's acceptance policy, defaulting to on_demand if unset.
func (s *Store) GetAcceptancePolicy(ctx context.Context, iterationID string) (AcceptancePolicy, error) {
	iterationID = strings.TrimSpace(iterationID)
	if iterationID == "" {
		return AcceptancePolicy{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if _, err := s.GetIteration(ctx, iterationID); err != nil {
		return AcceptancePolicy{}, err
	}
	var p AcceptancePolicy
	var mode, reqPaths, autoPaths, reqKinds string
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, mode, require_human_paths_json, auto_accept_paths_json,
		       require_human_kinds_json, natural_language_rule, updated_by, updated_at
		FROM acceptance_policies
		WHERE iteration_id = ?
	`, iterationID).Scan(
		&p.IterationID, &mode, &reqPaths, &autoPaths,
		&reqKinds, &p.NaturalLanguageRule, &p.UpdatedBy, &p.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return AcceptancePolicy{
			IterationID: iterationID,
			Mode:        AcceptanceOnDemand,
		}, nil
	}
	if err != nil {
		return AcceptancePolicy{}, fmt.Errorf("get acceptance_policy: %w", err)
	}
	p.Mode = AcceptanceMode(mode)
	p.RequireHumanPaths = unmarshalStringSlice(reqPaths)
	p.AutoAcceptPaths = unmarshalStringSlice(autoPaths)
	p.RequireHumanKinds = unmarshalStringSlice(reqKinds)
	return p, nil
}

// SetTaskAcceptanceHumanOverride writes the human-controlled acceptance override column only.
func (s *Store) SetTaskAcceptanceHumanOverride(
	ctx context.Context,
	iterationID, taskID string,
	decision TaskAcceptanceHumanDecision,
	reason, actor, eventID string,
) (TaskAcceptanceOverride, error) {
	if !decision.Valid() {
		return TaskAcceptanceOverride{}, fmt.Errorf("%w: invalid human acceptance decision %q", domain.ErrInvalidInput, decision)
	}
	var saved TaskAcceptanceOverride
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getTaskQuery(ctx, tx, iterationID, taskID); err != nil {
			return err
		}
		now := s.now().UnixMilli()
		reason = strings.TrimSpace(reason)
		actor = strings.TrimSpace(actor)
		_, err := tx.ExecContext(ctx, `
			INSERT INTO task_acceptance_overrides (
				iteration_id, task_id, human_decision, human_reason, human_updated_by, human_updated_at
			) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id, task_id) DO UPDATE SET
				human_decision = excluded.human_decision,
				human_reason = excluded.human_reason,
				human_updated_by = excluded.human_updated_by,
				human_updated_at = excluded.human_updated_at
		`, iterationID, taskID, string(decision), reason, actor, now)
		if err != nil {
			return fmt.Errorf("upsert task_acceptance_override human: %w", err)
		}
		if strings.TrimSpace(eventID) == "" {
			eventID = fmt.Sprintf("acceptance.human_override:%s:%s:%d", iterationID, taskID, now)
		}
		payload, _ := json.Marshal(map[string]any{
			"decision": decision,
			"reason":   reason,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			TaskID:      taskID,
			Kind:        "acceptance.human_override_updated",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		ov, err := getTaskAcceptanceOverrideQuery(ctx, tx, iterationID, taskID)
		if err != nil {
			return err
		}
		saved = ov
		return nil
	})
	return saved, err
}

// SetTaskAcceptanceAgentEscalation records a manager/reviewer escalation without touching human columns.
func (s *Store) SetTaskAcceptanceAgentEscalation(
	ctx context.Context,
	iterationID, taskID, role, reason, actor, manifestHash, eventID string,
) (TaskAcceptanceOverride, error) {
	role = strings.TrimSpace(role)
	if role != string(domain.RoleManager) && role != string(domain.RoleReviewer) {
		return TaskAcceptanceOverride{}, fmt.Errorf("%w: escalation role must be manager or reviewer", domain.ErrInvalidInput)
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return TaskAcceptanceOverride{}, fmt.Errorf("%w: escalation reason is required", domain.ErrInvalidInput)
	}
	var saved TaskAcceptanceOverride
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getTaskQuery(ctx, tx, iterationID, taskID); err != nil {
			return err
		}
		now := s.now().UnixMilli()
		actor = strings.TrimSpace(actor)
		manifestHash = strings.TrimSpace(manifestHash)
		_, err := tx.ExecContext(ctx, `
			INSERT INTO task_acceptance_overrides (
				iteration_id, task_id,
				agent_escalated, agent_escalation_role, agent_escalation_reason,
				agent_escalated_by, agent_escalated_at, agent_escalation_manifest_hash
			) VALUES (?, ?, 1, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id, task_id) DO UPDATE SET
				agent_escalated = 1,
				agent_escalation_role = excluded.agent_escalation_role,
				agent_escalation_reason = excluded.agent_escalation_reason,
				agent_escalated_by = excluded.agent_escalated_by,
				agent_escalated_at = excluded.agent_escalated_at,
				agent_escalation_manifest_hash = excluded.agent_escalation_manifest_hash
		`, iterationID, taskID, role, reason, actor, now, manifestHash)
		if err != nil {
			return fmt.Errorf("upsert task_acceptance_override escalation: %w", err)
		}
		if strings.TrimSpace(eventID) == "" {
			eventID = fmt.Sprintf("acceptance.escalated:%s:%s:%d", iterationID, taskID, now)
		}
		payload, _ := json.Marshal(map[string]any{
			"role":         role,
			"reason":       reason,
			"manifestHash": manifestHash,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			TaskID:      taskID,
			Kind:        "acceptance.agent_escalated",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		ov, err := getTaskAcceptanceOverrideQuery(ctx, tx, iterationID, taskID)
		if err != nil {
			return err
		}
		saved = ov
		return nil
	})
	return saved, err
}

// SetTaskAcceptanceNLJudgment stores a version-bound natural-language rule judgment without touching human columns.
func (s *Store) SetTaskAcceptanceNLJudgment(
	ctx context.Context,
	iterationID, taskID string,
	judgment NLRuleJudgment,
	reason, actor, manifestHash, eventID string,
) (TaskAcceptanceOverride, error) {
	if !judgment.Valid() || judgment == NLRuleUnset {
		return TaskAcceptanceOverride{}, fmt.Errorf("%w: invalid natural language rule judgment %q", domain.ErrInvalidInput, judgment)
	}
	var saved TaskAcceptanceOverride
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getTaskQuery(ctx, tx, iterationID, taskID); err != nil {
			return err
		}
		now := s.now().UnixMilli()
		reason = strings.TrimSpace(reason)
		actor = strings.TrimSpace(actor)
		manifestHash = strings.TrimSpace(manifestHash)
		_, err := tx.ExecContext(ctx, `
			INSERT INTO task_acceptance_overrides (
				iteration_id, task_id,
				nl_rule_judgment, nl_rule_reason, nl_rule_judged_by, nl_rule_judged_at, nl_rule_manifest_hash
			) VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id, task_id) DO UPDATE SET
				nl_rule_judgment = excluded.nl_rule_judgment,
				nl_rule_reason = excluded.nl_rule_reason,
				nl_rule_judged_by = excluded.nl_rule_judged_by,
				nl_rule_judged_at = excluded.nl_rule_judged_at,
				nl_rule_manifest_hash = excluded.nl_rule_manifest_hash
		`, iterationID, taskID, string(judgment), reason, actor, now, manifestHash)
		if err != nil {
			return fmt.Errorf("upsert task_acceptance_override nl_judgment: %w", err)
		}
		if strings.TrimSpace(eventID) == "" {
			eventID = fmt.Sprintf("acceptance.nl_judgment:%s:%s:%d", iterationID, taskID, now)
		}
		payload, _ := json.Marshal(map[string]any{
			"judgment":     judgment,
			"reason":       reason,
			"manifestHash": manifestHash,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			TaskID:      taskID,
			Kind:        "acceptance.nl_rule_judged",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		ov, err := getTaskAcceptanceOverrideQuery(ctx, tx, iterationID, taskID)
		if err != nil {
			return err
		}
		saved = ov
		return nil
	})
	return saved, err
}

// GetTaskAcceptanceOverride returns the per-task acceptance overrides (empty if unset).
func (s *Store) GetTaskAcceptanceOverride(ctx context.Context, iterationID, taskID string) (TaskAcceptanceOverride, error) {
	if _, err := s.GetTask(ctx, iterationID, taskID); err != nil {
		return TaskAcceptanceOverride{}, err
	}
	return getTaskAcceptanceOverrideQuery(ctx, s.db, iterationID, taskID)
}

func getTaskAcceptanceOverrideQuery(ctx context.Context, q queryRower, iterationID, taskID string) (TaskAcceptanceOverride, error) {
	var ov TaskAcceptanceOverride
	var humanDec, nlJudg string
	var escalated int
	err := q.QueryRowContext(ctx, `
		SELECT iteration_id, task_id,
		       human_decision, human_reason, human_updated_by, human_updated_at,
		       agent_escalated, agent_escalation_role, agent_escalation_reason,
		       agent_escalated_by, agent_escalated_at, agent_escalation_manifest_hash,
		       nl_rule_judgment, nl_rule_reason, nl_rule_judged_by, nl_rule_judged_at, nl_rule_manifest_hash
		FROM task_acceptance_overrides
		WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID).Scan(
		&ov.IterationID, &ov.TaskID,
		&humanDec, &ov.HumanReason, &ov.HumanUpdatedBy, &ov.HumanUpdatedAt,
		&escalated, &ov.AgentEscalationRole, &ov.AgentEscalationReason,
		&ov.AgentEscalatedBy, &ov.AgentEscalatedAt, &ov.AgentEscalationManifestHash,
		&nlJudg, &ov.NLRuleReason, &ov.NLRuleJudgedBy, &ov.NLRuleJudgedAt, &ov.NLRuleManifestHash,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return TaskAcceptanceOverride{IterationID: iterationID, TaskID: taskID}, nil
	}
	if err != nil {
		return TaskAcceptanceOverride{}, fmt.Errorf("get task_acceptance_override: %w", err)
	}
	ov.HumanDecision = TaskAcceptanceHumanDecision(humanDec)
	ov.AgentEscalated = escalated != 0
	ov.NLRuleJudgment = NLRuleJudgment(nlJudg)
	return ov, nil
}

// TaskAcceptanceUpdate controls the atomic task status update paired with recording an acceptance decision.
type TaskAcceptanceUpdate struct {
	Apply         bool
	Status        domain.TaskStatus
	WaitReason    string
	NeedsRecheck  bool
	RecheckReason string
}

// CreateAcceptanceRecord atomically inserts a new acceptance_records row, updates the task if requested,
// and appends an audit event.
func (s *Store) CreateAcceptanceRecord(
	ctx context.Context,
	rec AcceptanceRecord,
	taskUpd TaskAcceptanceUpdate,
	eventKind, eventID, actor string,
) (AcceptanceRecord, domain.Task, error) {
	if !rec.PolicyMode.Valid() {
		return AcceptanceRecord{}, domain.Task{}, fmt.Errorf("%w: invalid policyMode %q", domain.ErrInvalidInput, rec.PolicyMode)
	}
	if !rec.Status.Valid() {
		return AcceptanceRecord{}, domain.Task{}, fmt.Errorf("%w: invalid acceptance status %q", domain.ErrInvalidInput, rec.Status)
	}
	if strings.TrimSpace(rec.TriggersJSON) == "" {
		rec.TriggersJSON = "[]"
	}
	if strings.TrimSpace(rec.ArtifactSnapshotJSON) == "" {
		rec.ArtifactSnapshotJSON = "[]"
	}
	if strings.TrimSpace(rec.ChangedFilesJSON) == "" {
		rec.ChangedFilesJSON = "[]"
	}

	var saved AcceptanceRecord
	var updatedTask domain.Task
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		task, err := getTaskQuery(ctx, tx, rec.IterationID, rec.TaskID)
		if err != nil {
			return err
		}
		var maxNo sql.NullInt64
		if err := tx.QueryRowContext(ctx, `
			SELECT MAX(acceptance_no) FROM acceptance_records WHERE iteration_id = ? AND task_id = ?
		`, rec.IterationID, rec.TaskID).Scan(&maxNo); err != nil {
			return fmt.Errorf("next acceptance_no: %w", err)
		}
		now := s.now().UnixMilli()
		rec.AcceptanceNo = int(maxNo.Int64) + 1
		rec.CreatedAt = now
		rec.UpdatedAt = now
		if rec.DecidedAt == 0 && (rec.Status == AcceptanceStatusAccepted || rec.Status == AcceptanceStatusRejected || rec.Status == AcceptanceStatusLandingFailed) {
			rec.DecidedAt = now
		}

		_, err = tx.ExecContext(ctx, `
			INSERT INTO acceptance_records (
				iteration_id, task_id, acceptance_no, attempt_no, verification_no, verification_outcome,
				policy_mode, status, decision_source, decided_by, decided_at, reason,
				triggers_json, artifact_manifest_hash, artifact_snapshot_json, changed_files_json,
				landing_status, landing_detail, landing_next, invalidated_reason, invalidated_by, invalidated_at,
				created_at, updated_at, human_reason
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			rec.IterationID, rec.TaskID, rec.AcceptanceNo, rec.AttemptNo, rec.VerificationNo, string(rec.VerificationOutcome),
			string(rec.PolicyMode), string(rec.Status), rec.DecisionSource, rec.DecidedBy, rec.DecidedAt, rec.Reason,
			rec.TriggersJSON, rec.ArtifactManifestHash, rec.ArtifactSnapshotJSON, rec.ChangedFilesJSON,
			rec.LandingStatus, rec.LandingDetail, string(rec.LandingNext), rec.InvalidatedReason, rec.InvalidatedBy, rec.InvalidatedAt,
			rec.CreatedAt, rec.UpdatedAt, rec.HumanReason,
		)
		if err != nil {
			return fmt.Errorf("insert acceptance_record: %w", err)
		}
		// Whatever the record says, it answers a person's pending "accept".
		if _, err := tx.ExecContext(ctx, `DELETE FROM human_accepts WHERE iteration_id = ? AND task_id = ?`, rec.IterationID, rec.TaskID); err != nil {
			return fmt.Errorf("clear human accept: %w", err)
		}

		if taskUpd.Apply {
			recheckInt := 0
			if taskUpd.NeedsRecheck {
				recheckInt = 1
			}
			_, err = tx.ExecContext(ctx, `
				UPDATE tasks
				SET status = ?,
				    wait_reason = ?,
				    needs_recheck = ?,
				    recheck_reason = ?,
				    version = version + 1,
				    updated_at = ?
				WHERE iteration_id = ? AND id = ?
			`, string(taskUpd.Status), taskUpd.WaitReason, recheckInt, taskUpd.RecheckReason, now, rec.IterationID, rec.TaskID)
			if err != nil {
				return fmt.Errorf("update task for acceptance: %w", err)
			}
			if taskUpd.Status == domain.TaskAccepted {
				// Tasks that have not begun yet were held back only because this one was being done over.
				if _, err := tx.ExecContext(ctx, `
					UPDATE tasks SET needs_recheck = 0, recheck_reason = '', version = version + 1, updated_at = ?
					WHERE iteration_id = ? AND recheck_source_task_id = ? AND needs_recheck = 1 AND status = ? AND current_attempt = 0
				`, now, rec.IterationID, rec.TaskID, string(domain.TaskQueued)); err != nil {
					return fmt.Errorf("release downstream recheck: %w", err)
				}
				if err := s.markStaleInputsTx(ctx, tx, rec.IterationID, rec.TaskID, now); err != nil {
					return err
				}
			}
			task, err = getTaskQuery(ctx, tx, rec.IterationID, rec.TaskID)
			if err != nil {
				return err
			}
		}

		if strings.TrimSpace(eventKind) != "" {
			if strings.TrimSpace(eventID) == "" {
				eventID = fmt.Sprintf("%s:%s:%s:%d:%d", eventKind, rec.IterationID, rec.TaskID, rec.AcceptanceNo, now)
			}
			payload, _ := json.Marshal(map[string]any{
				"acceptanceNo":         rec.AcceptanceNo,
				"attemptNo":            rec.AttemptNo,
				"verificationNo":       rec.VerificationNo,
				"verificationOutcome":  rec.VerificationOutcome,
				"policyMode":           rec.PolicyMode,
				"status":               rec.Status,
				"decisionSource":       rec.DecisionSource,
				"decidedBy":            rec.DecidedBy,
				"decidedAt":            rec.DecidedAt,
				"reason":               rec.Reason,
				"artifactManifestHash": rec.ArtifactManifestHash,
				"landingStatus":        rec.LandingStatus,
				"landingDetail":        rec.LandingDetail,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: rec.IterationID,
				TaskID:      rec.TaskID,
				AttemptNo:   rec.AttemptNo,
				Kind:        eventKind,
				Actor:       actor,
				PayloadJSON: string(payload),
				CreatedAt:   now,
			}); err != nil {
				return err
			}
		}
		saved = rec
		updatedTask = task
		return nil
	})
	return saved, updatedTask, err
}

func scanAcceptanceRecord(row interface{ Scan(dest ...any) error }) (AcceptanceRecord, error) {
	var rec AcceptanceRecord
	var vOutcome, mode, status string
	err := row.Scan(
		&rec.IterationID, &rec.TaskID, &rec.AcceptanceNo, &rec.AttemptNo, &rec.VerificationNo, &vOutcome,
		&mode, &status, &rec.DecisionSource, &rec.DecidedBy, &rec.DecidedAt, &rec.Reason,
		&rec.TriggersJSON, &rec.ArtifactManifestHash, &rec.ArtifactSnapshotJSON, &rec.ChangedFilesJSON,
		&rec.LandingStatus, &rec.LandingDetail, &rec.LandingNext, &rec.InvalidatedReason, &rec.InvalidatedBy, &rec.InvalidatedAt,
		&rec.CreatedAt, &rec.UpdatedAt, &rec.HumanReason,
	)
	if err != nil {
		return AcceptanceRecord{}, err
	}
	rec.VerificationOutcome = VerificationOutcome(vOutcome)
	rec.PolicyMode = AcceptanceMode(mode)
	rec.Status = AcceptanceStatus(status)
	return rec, nil
}

const acceptanceRecordSelectColumns = `
	iteration_id, task_id, acceptance_no, attempt_no, verification_no, verification_outcome,
	policy_mode, status, decision_source, decided_by, decided_at, reason,
	triggers_json, artifact_manifest_hash, artifact_snapshot_json, changed_files_json,
	landing_status, landing_detail, landing_next, invalidated_reason, invalidated_by, invalidated_at,
	created_at, updated_at, human_reason
`

func (s *Store) GetAcceptanceRecord(ctx context.Context, iterationID, taskID string, acceptanceNo int) (AcceptanceRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+acceptanceRecordSelectColumns+`
		FROM acceptance_records
		WHERE iteration_id = ? AND task_id = ? AND acceptance_no = ?
	`, iterationID, taskID, acceptanceNo)
	rec, err := scanAcceptanceRecord(row)
	if errors.Is(err, sql.ErrNoRows) {
		return AcceptanceRecord{}, domain.ErrNotFound
	}
	if err != nil {
		return AcceptanceRecord{}, fmt.Errorf("get acceptance_record: %w", err)
	}
	return rec, nil
}

func (s *Store) GetLatestAcceptanceRecord(ctx context.Context, iterationID, taskID string) (AcceptanceRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+acceptanceRecordSelectColumns+`
		FROM acceptance_records
		WHERE iteration_id = ? AND task_id = ?
		ORDER BY acceptance_no DESC
		LIMIT 1
	`, iterationID, taskID)
	rec, err := scanAcceptanceRecord(row)
	if errors.Is(err, sql.ErrNoRows) {
		return AcceptanceRecord{}, domain.ErrNotFound
	}
	if err != nil {
		return AcceptanceRecord{}, fmt.Errorf("get latest acceptance_record: %w", err)
	}
	return rec, nil
}

func (s *Store) ListAcceptanceRecords(ctx context.Context, iterationID, taskID string, status AcceptanceStatus) ([]AcceptanceRecord, error) {
	query := `SELECT ` + acceptanceRecordSelectColumns + ` FROM acceptance_records WHERE iteration_id = ?`
	args := []any{iterationID}
	if strings.TrimSpace(taskID) != "" {
		query += ` AND task_id = ?`
		args = append(args, taskID)
	}
	if status != "" {
		query += ` AND status = ?`
		args = append(args, string(status))
	}
	query += ` ORDER BY updated_at DESC, acceptance_no DESC`

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("list acceptance_records: %w", err)
	}
	defer rows.Close()

	var out []AcceptanceRecord
	for rows.Next() {
		rec, err := scanAcceptanceRecord(rows)
		if err != nil {
			return nil, fmt.Errorf("scan acceptance_record: %w", err)
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate acceptance_records: %w", err)
	}
	return out, nil
}

// InvalidateAcceptanceRecord marks an accepted or pending_human record as invalidated.
// Returns changed=true when the record transitioned to invalidated.
func (s *Store) InvalidateAcceptanceRecord(
	ctx context.Context,
	iterationID, taskID string,
	acceptanceNo int,
	reason, actor, eventID string,
) (AcceptanceRecord, bool, error) {
	var updated AcceptanceRecord
	var changed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		row := tx.QueryRowContext(ctx, `
			SELECT `+acceptanceRecordSelectColumns+`
			FROM acceptance_records
			WHERE iteration_id = ? AND task_id = ? AND acceptance_no = ?
		`, iterationID, taskID, acceptanceNo)
		rec, err := scanAcceptanceRecord(row)
		if errors.Is(err, sql.ErrNoRows) {
			return domain.ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("read acceptance_record for invalidation: %w", err)
		}
		if rec.Status != AcceptanceStatusAccepted && rec.Status != AcceptanceStatusPendingHuman && rec.Status != AcceptanceStatusLandingFailed {
			updated = rec
			return nil
		}
		now := s.now().UnixMilli()
		reason = strings.TrimSpace(reason)
		if reason == "" {
			reason = "artifacts_changed"
		}
		actor = strings.TrimSpace(actor)
		if actor == "" {
			actor = "system:acceptance"
		}
		_, err = tx.ExecContext(ctx, `
			UPDATE acceptance_records
			SET status = ?,
			    invalidated_reason = ?,
			    invalidated_by = ?,
			    invalidated_at = ?,
			    updated_at = ?
			WHERE iteration_id = ? AND task_id = ? AND acceptance_no = ?
		`, string(AcceptanceStatusInvalidated), reason, actor, now, now, iterationID, taskID, acceptanceNo)
		if err != nil {
			return fmt.Errorf("invalidate acceptance_record: %w", err)
		}
		rec.Status = AcceptanceStatusInvalidated
		rec.InvalidatedReason = reason
		rec.InvalidatedBy = actor
		rec.InvalidatedAt = now
		rec.UpdatedAt = now
		changed = true

		if strings.TrimSpace(eventID) == "" {
			eventID = fmt.Sprintf("acceptance.invalidated:%s:%s:%d:%d", iterationID, taskID, acceptanceNo, now)
		}
		payload, _ := json.Marshal(map[string]any{
			"acceptanceNo":         acceptanceNo,
			"reason":               reason,
			"artifactManifestHash": rec.ArtifactManifestHash,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			TaskID:      taskID,
			AttemptNo:   rec.AttemptNo,
			Kind:        "acceptance.invalidated",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		updated = rec
		return nil
	})
	return updated, changed, err
}
