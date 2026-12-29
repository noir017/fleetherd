package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

type ScheduleRuleRecord struct {
	IterationID            string          `json:"iterationId"`
	ID                     string          `json:"id"`
	TriggerKey             string          `json:"triggerKey"`
	TriggerID              string          `json:"triggerId,omitempty"`
	Mode                   string          `json:"mode"`
	Cron                   string          `json:"cron,omitempty"`
	At                     string          `json:"at,omitempty"`
	TZ                     string          `json:"tz,omitempty"`
	GraceMs                int64           `json:"graceMs"`
	OverlapPolicy          string          `json:"overlapPolicy"`
	TaskTitle              string          `json:"taskTitle,omitempty"`
	TaskDescription        string          `json:"taskDescription,omitempty"`
	TaskAcceptanceCriteria string          `json:"taskAcceptanceCriteria,omitempty"`
	TaskKind               domain.TaskKind `json:"taskKind"`
	TaskPriority           int             `json:"taskPriority"`
	IncludePayloadAsData   bool            `json:"includePayloadAsData"`
	Enabled                bool            `json:"enabled"`
	LastPlannedAt          string          `json:"lastPlannedAt,omitempty"`
	LastFiredAt            string          `json:"lastFiredAt,omitempty"`
	LastTaskID             string          `json:"lastTaskId,omitempty"`
	LastOutcome            string          `json:"lastOutcome,omitempty"`
	CoalescedCount         int             `json:"coalescedCount"`
	Version                int64           `json:"version"`
	CreatedAt              int64           `json:"createdAt"`
	UpdatedAt              int64           `json:"updatedAt"`
}

type ScheduleOccurrenceRecord struct {
	IterationID           string `json:"iterationId"`
	RuleID                string `json:"ruleId"`
	SlotKey               string `json:"slotKey"`
	TriggerID             string `json:"triggerId,omitempty"`
	PlannedAt             string `json:"plannedAt,omitempty"`
	FiredAt               string `json:"firedAt,omitempty"`
	LateMs                int64  `json:"lateMs,omitempty"`
	Outcome               string `json:"outcome"`
	TaskID                string `json:"taskId,omitempty"`
	PlanVersionNo         int    `json:"planVersionNo,omitempty"`
	RequiresHuman         bool   `json:"requiresHuman,omitempty"`
	UntrustedDataIsolated bool   `json:"untrustedDataIsolated,omitempty"`
	Detail                string `json:"detail,omitempty"`
	CreatedAt             int64  `json:"createdAt"`
}

type ExternalSubmitterRecord struct {
	IterationID      string `json:"iterationId"`
	CallerKind       string `json:"callerKind"`
	CallerID         string `json:"callerId"`
	ScopeLabel       string `json:"scopeLabel,omitempty"`
	AllowedKindsJSON string `json:"allowedKindsJson"`
	MaxPriority      int    `json:"maxPriority"`
	MaxPrioritySet   bool   `json:"maxPrioritySet"`
	Status           string `json:"status"`
	GrantedBy        string `json:"grantedBy"`
	RevokedBy        string `json:"revokedBy,omitempty"`
	RevokedAt        int64  `json:"revokedAt,omitempty"`
	Version          int64  `json:"version"`
	CreatedAt        int64  `json:"createdAt"`
	UpdatedAt        int64  `json:"updatedAt"`
}

type ExternalDeliveryRecord struct {
	IterationID    string `json:"iterationId"`
	CallerKind     string `json:"callerKind"`
	CallerID       string `json:"callerId"`
	DedupKey       string `json:"dedupKey"`
	Originator     string `json:"originator"`
	ScopeLabel     string `json:"scopeLabel,omitempty"`
	ProvenanceJSON string `json:"provenanceJson"`
	TaskID         string `json:"taskId"`
	PlanVersionNo  int    `json:"planVersionNo,omitempty"`
	RequiresHuman  bool   `json:"requiresHuman,omitempty"`
	CreatedAt      int64  `json:"createdAt"`
}

func (s *Store) UpsertScheduleRuleTx(ctx context.Context, tx *sql.Tx, rec ScheduleRuleRecord) (ScheduleRuleRecord, bool, error) {
	now := s.NowMs()
	existing, err := s.GetScheduleRuleTx(ctx, tx, rec.IterationID, rec.ID)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return ScheduleRuleRecord{}, false, err
	}
	if errors.Is(err, domain.ErrNotFound) {
		rec.Version = 1
		rec.CreatedAt = now
		rec.UpdatedAt = now
		_, execErr := tx.ExecContext(ctx, `
			INSERT INTO schedule_rules (
				iteration_id, id, trigger_key, trigger_id, mode, cron, at, tz, grace_ms,
				overlap_policy, task_title, task_description, task_acceptance_criteria,
				task_kind, task_priority, include_payload_as_data, enabled,
				last_planned_at, last_fired_at, last_task_id, last_outcome, coalesced_count,
				version, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			rec.IterationID, rec.ID, rec.TriggerKey, rec.TriggerID, rec.Mode, rec.Cron, rec.At, rec.TZ, rec.GraceMs,
			rec.OverlapPolicy, rec.TaskTitle, rec.TaskDescription, rec.TaskAcceptanceCriteria,
			string(rec.TaskKind), rec.TaskPriority, boolToInt(rec.IncludePayloadAsData), boolToInt(rec.Enabled),
			rec.LastPlannedAt, rec.LastFiredAt, rec.LastTaskID, rec.LastOutcome, rec.CoalescedCount,
			rec.Version, rec.CreatedAt, rec.UpdatedAt,
		)
		if execErr != nil {
			return ScheduleRuleRecord{}, false, fmt.Errorf("insert schedule rule %s/%s: %w", rec.IterationID, rec.ID, execErr)
		}
		return rec, true, nil
	}

	rec.TriggerKey = existing.TriggerKey
	if rec.TriggerID == "" {
		rec.TriggerID = existing.TriggerID
	}
	rec.LastPlannedAt = existing.LastPlannedAt
	rec.LastFiredAt = existing.LastFiredAt
	rec.LastTaskID = existing.LastTaskID
	rec.LastOutcome = existing.LastOutcome
	rec.CoalescedCount = existing.CoalescedCount
	rec.Version = existing.Version + 1
	rec.CreatedAt = existing.CreatedAt
	rec.UpdatedAt = now

	_, execErr := tx.ExecContext(ctx, `
		UPDATE schedule_rules
		SET trigger_id = ?, mode = ?, cron = ?, at = ?, tz = ?, grace_ms = ?,
		    overlap_policy = ?, task_title = ?, task_description = ?, task_acceptance_criteria = ?,
		    task_kind = ?, task_priority = ?, include_payload_as_data = ?, enabled = ?,
		    version = ?, updated_at = ?
		WHERE iteration_id = ? AND id = ?
	`,
		rec.TriggerID, rec.Mode, rec.Cron, rec.At, rec.TZ, rec.GraceMs,
		rec.OverlapPolicy, rec.TaskTitle, rec.TaskDescription, rec.TaskAcceptanceCriteria,
		string(rec.TaskKind), rec.TaskPriority, boolToInt(rec.IncludePayloadAsData), boolToInt(rec.Enabled),
		rec.Version, rec.UpdatedAt,
		rec.IterationID, rec.ID,
	)
	if execErr != nil {
		return ScheduleRuleRecord{}, false, fmt.Errorf("update schedule rule %s/%s: %w", rec.IterationID, rec.ID, execErr)
	}
	return rec, false, nil
}

func (s *Store) GetScheduleRule(ctx context.Context, iterationID, ruleID string) (ScheduleRuleRecord, error) {
	return getScheduleRuleQuery(ctx, s.db, `WHERE iteration_id = ? AND id = ?`, iterationID, ruleID)
}

func (s *Store) GetScheduleRuleTx(ctx context.Context, tx *sql.Tx, iterationID, ruleID string) (ScheduleRuleRecord, error) {
	return getScheduleRuleQuery(ctx, tx, `WHERE iteration_id = ? AND id = ?`, iterationID, ruleID)
}

func (s *Store) GetScheduleRuleByTriggerKeyTx(ctx context.Context, tx *sql.Tx, triggerKey string) (ScheduleRuleRecord, error) {
	return getScheduleRuleQuery(ctx, tx, `WHERE trigger_key = ?`, triggerKey)
}

func (s *Store) GetScheduleRuleByTriggerIDTx(ctx context.Context, tx *sql.Tx, triggerID string) (ScheduleRuleRecord, error) {
	return getScheduleRuleQuery(ctx, tx, `WHERE trigger_id = ?`, triggerID)
}

func getScheduleRuleQuery(ctx context.Context, q queryRower, where string, args ...any) (ScheduleRuleRecord, error) {
	row := q.QueryRowContext(ctx, `
		SELECT iteration_id, id, trigger_key, trigger_id, mode, cron, at, tz, grace_ms,
		       overlap_policy, task_title, task_description, task_acceptance_criteria,
		       task_kind, task_priority, include_payload_as_data, enabled,
		       last_planned_at, last_fired_at, last_task_id, last_outcome, coalesced_count,
		       version, created_at, updated_at
		FROM schedule_rules
		`+where, args...)
	rec, err := scanScheduleRule(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ScheduleRuleRecord{}, fmt.Errorf("%w: schedule rule", domain.ErrNotFound)
	}
	return rec, err
}

func (s *Store) ListScheduleRules(ctx context.Context, iterationID string) ([]ScheduleRuleRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, id, trigger_key, trigger_id, mode, cron, at, tz, grace_ms,
		       overlap_policy, task_title, task_description, task_acceptance_criteria,
		       task_kind, task_priority, include_payload_as_data, enabled,
		       last_planned_at, last_fired_at, last_task_id, last_outcome, coalesced_count,
		       version, created_at, updated_at
		FROM schedule_rules
		WHERE iteration_id = ?
		ORDER BY created_at ASC, id ASC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list schedule rules: %w", err)
	}
	defer rows.Close()
	var out []ScheduleRuleRecord
	for rows.Next() {
		rec, err := scanScheduleRule(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (s *Store) SetScheduleRuleEnabledTx(ctx context.Context, tx *sql.Tx, iterationID, ruleID string, enabled bool) (ScheduleRuleRecord, error) {
	now := s.NowMs()
	res, err := tx.ExecContext(ctx, `
		UPDATE schedule_rules
		SET enabled = ?, version = version + 1, updated_at = ?
		WHERE iteration_id = ? AND id = ?
	`, boolToInt(enabled), now, iterationID, ruleID)
	if err != nil {
		return ScheduleRuleRecord{}, fmt.Errorf("set schedule rule enabled: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return ScheduleRuleRecord{}, err
	}
	if n == 0 {
		return ScheduleRuleRecord{}, fmt.Errorf("%w: schedule rule %s/%s", domain.ErrNotFound, iterationID, ruleID)
	}
	return s.GetScheduleRuleTx(ctx, tx, iterationID, ruleID)
}

func (s *Store) DeleteScheduleRuleTx(ctx context.Context, tx *sql.Tx, iterationID, ruleID string) (bool, error) {
	res, err := tx.ExecContext(ctx, `DELETE FROM schedule_rules WHERE iteration_id = ? AND id = ?`, iterationID, ruleID)
	if err != nil {
		return false, fmt.Errorf("delete schedule rule: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

func (s *Store) UpdateScheduleRuleRunStateTx(
	ctx context.Context,
	tx *sql.Tx,
	iterationID, ruleID, plannedAt, firedAt, lastTaskID, outcome string,
	incCoalesced bool,
) error {
	now := s.NowMs()
	coalesceAdd := 0
	if incCoalesced {
		coalesceAdd = 1
	}
	_, err := tx.ExecContext(ctx, `
		UPDATE schedule_rules
		SET last_planned_at = CASE WHEN ? <> '' THEN ? ELSE last_planned_at END,
		    last_fired_at = CASE WHEN ? <> '' THEN ? ELSE last_fired_at END,
		    last_task_id = CASE WHEN ? <> '' THEN ? ELSE last_task_id END,
		    last_outcome = ?,
		    coalesced_count = CASE WHEN ? > 0 THEN coalesced_count + ? ELSE 0 END,
		    version = version + 1,
		    updated_at = ?
		WHERE iteration_id = ? AND id = ?
	`, plannedAt, plannedAt, firedAt, firedAt, lastTaskID, lastTaskID, outcome, coalesceAdd, coalesceAdd, now, iterationID, ruleID)
	if err != nil {
		return fmt.Errorf("update schedule rule run state: %w", err)
	}
	return nil
}

func (s *Store) GetScheduleOccurrenceTx(ctx context.Context, tx *sql.Tx, iterationID, ruleID, slotKey string) (ScheduleOccurrenceRecord, error) {
	row := tx.QueryRowContext(ctx, `
		SELECT iteration_id, rule_id, slot_key, trigger_id, planned_at, fired_at, late_ms,
		       outcome, task_id, plan_version_no, requires_human, untrusted_data_isolated, detail, created_at
		FROM schedule_occurrences
		WHERE iteration_id = ? AND rule_id = ? AND slot_key = ?
	`, iterationID, ruleID, slotKey)
	rec, err := scanScheduleOccurrence(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ScheduleOccurrenceRecord{}, fmt.Errorf("%w: schedule occurrence", domain.ErrNotFound)
	}
	return rec, err
}

func (s *Store) InsertScheduleOccurrenceTx(ctx context.Context, tx *sql.Tx, rec ScheduleOccurrenceRecord) (ScheduleOccurrenceRecord, error) {
	rec.CreatedAt = s.NowMs()
	_, err := tx.ExecContext(ctx, `
		INSERT INTO schedule_occurrences (
			iteration_id, rule_id, slot_key, trigger_id, planned_at, fired_at, late_ms,
			outcome, task_id, plan_version_no, requires_human, untrusted_data_isolated, detail, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		rec.IterationID, rec.RuleID, rec.SlotKey, rec.TriggerID, rec.PlannedAt, rec.FiredAt, rec.LateMs,
		rec.Outcome, rec.TaskID, rec.PlanVersionNo, boolToInt(rec.RequiresHuman), boolToInt(rec.UntrustedDataIsolated),
		rec.Detail, rec.CreatedAt,
	)
	if err != nil {
		return ScheduleOccurrenceRecord{}, fmt.Errorf("insert schedule occurrence: %w", err)
	}
	return rec, nil
}

func (s *Store) UpdateScheduleOccurrencePlan(
	ctx context.Context,
	iterationID, ruleID, slotKey string,
	planVersionNo int,
	requiresHuman bool,
) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE schedule_occurrences
		SET plan_version_no = ?, requires_human = ?
		WHERE iteration_id = ? AND rule_id = ? AND slot_key = ?
	`, planVersionNo, boolToInt(requiresHuman), iterationID, ruleID, slotKey)
	if err != nil {
		return fmt.Errorf("update schedule occurrence plan: %w", err)
	}
	return nil
}

func (s *Store) ListScheduleOccurrences(ctx context.Context, iterationID, ruleID string, limit int) ([]ScheduleOccurrenceRecord, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var (
		rows *sql.Rows
		err  error
	)
	if strings.TrimSpace(ruleID) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT iteration_id, rule_id, slot_key, trigger_id, planned_at, fired_at, late_ms,
			       outcome, task_id, plan_version_no, requires_human, untrusted_data_isolated, detail, created_at
			FROM schedule_occurrences
			WHERE iteration_id = ? AND rule_id = ?
			ORDER BY created_at DESC, slot_key DESC
			LIMIT ?
		`, iterationID, ruleID, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT iteration_id, rule_id, slot_key, trigger_id, planned_at, fired_at, late_ms,
			       outcome, task_id, plan_version_no, requires_human, untrusted_data_isolated, detail, created_at
			FROM schedule_occurrences
			WHERE iteration_id = ?
			ORDER BY created_at DESC, slot_key DESC
			LIMIT ?
		`, iterationID, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("list schedule occurrences: %w", err)
	}
	defer rows.Close()
	var out []ScheduleOccurrenceRecord
	for rows.Next() {
		rec, err := scanScheduleOccurrence(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// FindActiveTaskByOriginatorTx returns the first non-terminal task matching (iterationID, source, originator), if any.
func (s *Store) FindActiveTaskByOriginatorTx(
	ctx context.Context,
	tx *sql.Tx,
	iterationID string,
	source domain.TaskSource,
	originator string,
) (domain.Task, bool, error) {
	row := tx.QueryRowContext(ctx, `
		SELECT iteration_id, id, title, description, acceptance_criteria, kind,
		       source, raw_request, originator, dedup_key, priority, seq, status,
		       wait_reason, version, current_attempt, needs_recheck, recheck_reason,
		       recheck_source_task_id, created_at, updated_at
		FROM tasks
		WHERE iteration_id = ? AND source = ? AND originator = ?
		  AND status NOT IN ('accepted', 'failed', 'skipped', 'cancelled')
		ORDER BY seq DESC
		LIMIT 1
	`, iterationID, string(source), originator)
	t, err := scanTask(row)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Task{}, false, nil
	}
	if err != nil {
		return domain.Task{}, false, err
	}
	return t, true, nil
}

func (s *Store) UpsertExternalSubmitterTx(ctx context.Context, tx *sql.Tx, rec ExternalSubmitterRecord) (ExternalSubmitterRecord, error) {
	now := s.NowMs()
	existing, err := s.GetExternalSubmitterTx(ctx, tx, rec.IterationID, rec.CallerKind, rec.CallerID)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return ExternalSubmitterRecord{}, err
	}
	if errors.Is(err, domain.ErrNotFound) {
		rec.Status = "active"
		rec.RevokedBy = ""
		rec.RevokedAt = 0
		rec.Version = 1
		rec.CreatedAt = now
		rec.UpdatedAt = now
		_, execErr := tx.ExecContext(ctx, `
			INSERT INTO external_submitters (
				iteration_id, caller_kind, caller_id, scope_label, allowed_kinds_json,
				max_priority, max_priority_set, status, granted_by, revoked_by, revoked_at,
				version, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			rec.IterationID, rec.CallerKind, rec.CallerID, rec.ScopeLabel, rec.AllowedKindsJSON,
			rec.MaxPriority, boolToInt(rec.MaxPrioritySet), rec.Status, rec.GrantedBy, rec.RevokedBy, rec.RevokedAt,
			rec.Version, rec.CreatedAt, rec.UpdatedAt,
		)
		if execErr != nil {
			return ExternalSubmitterRecord{}, fmt.Errorf("insert external submitter: %w", execErr)
		}
		return rec, nil
	}

	rec.Status = "active"
	rec.RevokedBy = ""
	rec.RevokedAt = 0
	rec.Version = existing.Version + 1
	rec.CreatedAt = existing.CreatedAt
	rec.UpdatedAt = now
	_, execErr := tx.ExecContext(ctx, `
		UPDATE external_submitters
		SET scope_label = ?, allowed_kinds_json = ?, max_priority = ?, max_priority_set = ?,
		    status = 'active', granted_by = ?, revoked_by = '', revoked_at = 0,
		    version = ?, updated_at = ?
		WHERE iteration_id = ? AND caller_kind = ? AND caller_id = ?
	`,
		rec.ScopeLabel, rec.AllowedKindsJSON, rec.MaxPriority, boolToInt(rec.MaxPrioritySet),
		rec.GrantedBy, rec.Version, rec.UpdatedAt,
		rec.IterationID, rec.CallerKind, rec.CallerID,
	)
	if execErr != nil {
		return ExternalSubmitterRecord{}, fmt.Errorf("update external submitter: %w", execErr)
	}
	return rec, nil
}

func (s *Store) RevokeExternalSubmitterTx(ctx context.Context, tx *sql.Tx, iterationID, callerKind, callerID, revokedBy string) (ExternalSubmitterRecord, error) {
	now := s.NowMs()
	res, err := tx.ExecContext(ctx, `
		UPDATE external_submitters
		SET status = 'revoked', revoked_by = ?, revoked_at = ?, version = version + 1, updated_at = ?
		WHERE iteration_id = ? AND caller_kind = ? AND caller_id = ?
	`, revokedBy, now, now, iterationID, callerKind, callerID)
	if err != nil {
		return ExternalSubmitterRecord{}, fmt.Errorf("revoke external submitter: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return ExternalSubmitterRecord{}, err
	}
	if n == 0 {
		return ExternalSubmitterRecord{}, fmt.Errorf("%w: external submitter %s:%s", domain.ErrNotFound, callerKind, callerID)
	}
	return s.GetExternalSubmitterTx(ctx, tx, iterationID, callerKind, callerID)
}

func (s *Store) GetExternalSubmitterTx(ctx context.Context, tx *sql.Tx, iterationID, callerKind, callerID string) (ExternalSubmitterRecord, error) {
	row := tx.QueryRowContext(ctx, `
		SELECT iteration_id, caller_kind, caller_id, scope_label, allowed_kinds_json,
		       max_priority, max_priority_set, status, granted_by, revoked_by, revoked_at,
		       version, created_at, updated_at
		FROM external_submitters
		WHERE iteration_id = ? AND caller_kind = ? AND caller_id = ?
	`, iterationID, callerKind, callerID)
	rec, err := scanExternalSubmitter(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ExternalSubmitterRecord{}, fmt.Errorf("%w: external submitter %s:%s", domain.ErrNotFound, callerKind, callerID)
	}
	return rec, err
}

func (s *Store) ListExternalSubmitters(ctx context.Context, iterationID string) ([]ExternalSubmitterRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, caller_kind, caller_id, scope_label, allowed_kinds_json,
		       max_priority, max_priority_set, status, granted_by, revoked_by, revoked_at,
		       version, created_at, updated_at
		FROM external_submitters
		WHERE iteration_id = ?
		ORDER BY created_at ASC, caller_kind ASC, caller_id ASC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list external submitters: %w", err)
	}
	defer rows.Close()
	var out []ExternalSubmitterRecord
	for rows.Next() {
		rec, err := scanExternalSubmitter(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (s *Store) GetExternalDeliveryTx(ctx context.Context, tx *sql.Tx, iterationID, callerKind, callerID, dedupKey string) (ExternalDeliveryRecord, error) {
	row := tx.QueryRowContext(ctx, `
		SELECT iteration_id, caller_kind, caller_id, dedup_key, originator, scope_label,
		       provenance_json, task_id, plan_version_no, requires_human, created_at
		FROM external_deliveries
		WHERE iteration_id = ? AND caller_kind = ? AND caller_id = ? AND dedup_key = ?
	`, iterationID, callerKind, callerID, dedupKey)
	rec, err := scanExternalDelivery(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ExternalDeliveryRecord{}, fmt.Errorf("%w: external delivery", domain.ErrNotFound)
	}
	return rec, err
}

func (s *Store) InsertExternalDeliveryTx(ctx context.Context, tx *sql.Tx, rec ExternalDeliveryRecord) (ExternalDeliveryRecord, error) {
	rec.CreatedAt = s.NowMs()
	_, err := tx.ExecContext(ctx, `
		INSERT INTO external_deliveries (
			iteration_id, caller_kind, caller_id, dedup_key, originator, scope_label,
			provenance_json, task_id, plan_version_no, requires_human, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		rec.IterationID, rec.CallerKind, rec.CallerID, rec.DedupKey, rec.Originator, rec.ScopeLabel,
		rec.ProvenanceJSON, rec.TaskID, rec.PlanVersionNo, boolToInt(rec.RequiresHuman), rec.CreatedAt,
	)
	if err != nil {
		return ExternalDeliveryRecord{}, fmt.Errorf("insert external delivery: %w", err)
	}
	return rec, nil
}

func (s *Store) UpdateExternalDeliveryPlan(
	ctx context.Context,
	iterationID, callerKind, callerID, dedupKey string,
	planVersionNo int,
	requiresHuman bool,
) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE external_deliveries
		SET plan_version_no = ?, requires_human = ?
		WHERE iteration_id = ? AND caller_kind = ? AND caller_id = ? AND dedup_key = ?
	`, planVersionNo, boolToInt(requiresHuman), iterationID, callerKind, callerID, dedupKey)
	if err != nil {
		return fmt.Errorf("update external delivery plan: %w", err)
	}
	return nil
}

func (s *Store) ListExternalDeliveries(ctx context.Context, iterationID string, limit int) ([]ExternalDeliveryRecord, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, caller_kind, caller_id, dedup_key, originator, scope_label,
		       provenance_json, task_id, plan_version_no, requires_human, created_at
		FROM external_deliveries
		WHERE iteration_id = ?
		ORDER BY created_at DESC, task_id DESC
		LIMIT ?
	`, iterationID, limit)
	if err != nil {
		return nil, fmt.Errorf("list external deliveries: %w", err)
	}
	defer rows.Close()
	var out []ExternalDeliveryRecord
	for rows.Next() {
		rec, err := scanExternalDelivery(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func scanScheduleRule(row rowScanner) (ScheduleRuleRecord, error) {
	var rec ScheduleRuleRecord
	var taskKind string
	var includePayload, enabled int
	err := row.Scan(
		&rec.IterationID, &rec.ID, &rec.TriggerKey, &rec.TriggerID, &rec.Mode, &rec.Cron, &rec.At, &rec.TZ, &rec.GraceMs,
		&rec.OverlapPolicy, &rec.TaskTitle, &rec.TaskDescription, &rec.TaskAcceptanceCriteria,
		&taskKind, &rec.TaskPriority, &includePayload, &enabled,
		&rec.LastPlannedAt, &rec.LastFiredAt, &rec.LastTaskID, &rec.LastOutcome, &rec.CoalescedCount,
		&rec.Version, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if err != nil {
		return ScheduleRuleRecord{}, err
	}
	rec.TaskKind = domain.TaskKind(taskKind)
	rec.IncludePayloadAsData = includePayload != 0
	rec.Enabled = enabled != 0
	return rec, nil
}

func scanScheduleOccurrence(row rowScanner) (ScheduleOccurrenceRecord, error) {
	var rec ScheduleOccurrenceRecord
	var requiresHuman, untrustedIsolated int
	err := row.Scan(
		&rec.IterationID, &rec.RuleID, &rec.SlotKey, &rec.TriggerID, &rec.PlannedAt, &rec.FiredAt, &rec.LateMs,
		&rec.Outcome, &rec.TaskID, &rec.PlanVersionNo, &requiresHuman, &untrustedIsolated, &rec.Detail, &rec.CreatedAt,
	)
	if err != nil {
		return ScheduleOccurrenceRecord{}, err
	}
	rec.RequiresHuman = requiresHuman != 0
	rec.UntrustedDataIsolated = untrustedIsolated != 0
	return rec, nil
}

func scanExternalSubmitter(row rowScanner) (ExternalSubmitterRecord, error) {
	var rec ExternalSubmitterRecord
	var maxPrioritySet int
	err := row.Scan(
		&rec.IterationID, &rec.CallerKind, &rec.CallerID, &rec.ScopeLabel, &rec.AllowedKindsJSON,
		&rec.MaxPriority, &maxPrioritySet, &rec.Status, &rec.GrantedBy, &rec.RevokedBy, &rec.RevokedAt,
		&rec.Version, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if err != nil {
		return ExternalSubmitterRecord{}, err
	}
	rec.MaxPrioritySet = maxPrioritySet != 0
	return rec, nil
}

func scanExternalDelivery(row rowScanner) (ExternalDeliveryRecord, error) {
	var rec ExternalDeliveryRecord
	var requiresHuman int
	err := row.Scan(
		&rec.IterationID, &rec.CallerKind, &rec.CallerID, &rec.DedupKey, &rec.Originator, &rec.ScopeLabel,
		&rec.ProvenanceJSON, &rec.TaskID, &rec.PlanVersionNo, &requiresHuman, &rec.CreatedAt,
	)
	if err != nil {
		return ExternalDeliveryRecord{}, err
	}
	rec.RequiresHuman = requiresHuman != 0
	return rec, nil
}
