package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

// DutyEvent represents one queued signal awaiting or processed by the duty agent.
type DutyEvent struct {
	ID        int64           `json:"id"`
	DedupeKey string          `json:"dedupeKey,omitempty"`
	Kind      string          `json:"kind"`
	TopicID   string          `json:"topicId,omitempty"`
	Summary   string          `json:"summary"`
	Payload   json.RawMessage `json:"payload,omitempty"`
	Status    string          `json:"status"`
	BatchID   string          `json:"batchId,omitempty"`
	CreatedAt int64           `json:"createdAt"`
	UpdatedAt int64           `json:"updatedAt"`
}

// DutyIntervention tracks automated nudge/retry/anti-loop/quota state for one target.
type DutyIntervention struct {
	TargetKey            string `json:"targetKey"`
	NudgeCount           int    `json:"nudgeCount"`
	RetryCount           int    `json:"retryCount"`
	LastNudgeAt          int64  `json:"lastNudgeAt"`
	LastRetryAt          int64  `json:"lastRetryAt"`
	LastFingerprint      string `json:"lastFingerprint,omitempty"`
	SameFingerprintCount int    `json:"sameFingerprintCount"`
	QuotaExhausted       bool   `json:"quotaExhausted"`
	QuotaError           string `json:"quotaError,omitempty"`
	QuotaAt              int64  `json:"quotaAt,omitempty"`
	UpdatedAt            int64  `json:"updatedAt"`
}

// AlertState tracks duplicate-anomaly merging for one alertKey.
type AlertState struct {
	AlertKey       string `json:"alertKey"`
	Tier           string `json:"tier"`
	Summary        string `json:"summary"`
	MergedCount    int    `json:"mergedCount"`
	LastNotifiedAt int64  `json:"lastNotifiedAt"`
	PushStatus     string `json:"pushStatus,omitempty"`
	ReceiptID      string `json:"receiptId,omitempty"`
	UpdatedAt      int64  `json:"updatedAt"`
}

// PendingNotification is an important/urgent notification persisted while the primary topic is unavailable.
type PendingNotification struct {
	AlertKey         string `json:"alertKey"`
	Tier             string `json:"tier"`
	Summary          string `json:"summary"`
	Detail           string `json:"detail,omitempty"`
	TopicID          string `json:"topicId,omitempty"`
	Title            string `json:"title,omitempty"`
	StateFingerprint string `json:"stateFingerprint,omitempty"`
	OperationID      string `json:"operationId,omitempty"`
	CreatedAt        int64  `json:"createdAt"`
	UpdatedAt        int64  `json:"updatedAt"`
}

// ReviewSchedule tracks an idempotent recheck or periodic briefing backed by a gateway trigger.
type ReviewSchedule struct {
	ReviewKey    string `json:"reviewKey"`
	TriggerKey   string `json:"triggerKey"`
	TriggerID    string `json:"triggerId,omitempty"`
	Kind         string `json:"kind"`
	ScheduleSpec string `json:"scheduleSpec"`
	TZ           string `json:"tz,omitempty"`
	TopicID      string `json:"topicId,omitempty"`
	WorkID       string `json:"workId,omitempty"`
	Summary      string `json:"summary,omitempty"`
	Status       string `json:"status"`
	FireCount    int    `json:"fireCount"`
	CreatedAt    int64  `json:"createdAt"`
	UpdatedAt    int64  `json:"updatedAt"`
}

// EnqueueDutyEvent inserts a pending duty event unless an identical pending dedupeKey already exists.
func (s *Store) EnqueueDutyEvent(ctx context.Context, ev DutyEvent) (DutyEvent, bool, error) {
	ev.Kind = strings.TrimSpace(ev.Kind)
	ev.Summary = strings.TrimSpace(ev.Summary)
	ev.DedupeKey = strings.TrimSpace(ev.DedupeKey)
	ev.TopicID = strings.TrimSpace(ev.TopicID)
	if ev.Kind == "" || ev.Summary == "" {
		return DutyEvent{}, false, errors.New("duty event kind and summary are required")
	}
	if ev.DedupeKey != "" {
		var existingID int64
		err := s.db.QueryRowContext(ctx,
			`SELECT id FROM duty_queue WHERE dedupe_key = ? AND status = 'pending' LIMIT 1`,
			ev.DedupeKey,
		).Scan(&existingID)
		if err == nil {
			existing, ok, gerr := s.GetDutyEvent(ctx, existingID)
			if gerr == nil && ok {
				return existing, false, nil
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return DutyEvent{}, false, err
		}
	}
	payloadStr := "{}"
	if len(ev.Payload) > 0 {
		payloadStr = string(ev.Payload)
	}
	now := s.now()
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO duty_queue (dedupe_key, kind, topic_id, summary, payload_json, status, batch_id, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, 'pending', '', ?, ?)
	`, ev.DedupeKey, ev.Kind, ev.TopicID, ev.Summary, payloadStr, now, now)
	if err != nil {
		return DutyEvent{}, false, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return DutyEvent{}, false, err
	}
	ev.ID = id
	ev.Status = "pending"
	ev.CreatedAt = now
	ev.UpdatedAt = now
	ev.Payload = json.RawMessage(payloadStr)
	return ev, true, nil
}

// GetDutyEvent fetches a duty event by ID.
func (s *Store) GetDutyEvent(ctx context.Context, id int64) (DutyEvent, bool, error) {
	var ev DutyEvent
	var payloadStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, dedupe_key, kind, topic_id, summary, payload_json, status, batch_id, created_at, updated_at
		FROM duty_queue WHERE id = ?
	`, id).Scan(&ev.ID, &ev.DedupeKey, &ev.Kind, &ev.TopicID, &ev.Summary, &payloadStr, &ev.Status, &ev.BatchID, &ev.CreatedAt, &ev.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return DutyEvent{}, false, nil
	}
	if err != nil {
		return DutyEvent{}, false, err
	}
	ev.Payload = json.RawMessage(payloadStr)
	return ev, true, nil
}

// ClaimPendingDutyEvents atomically assigns all currently pending duty events to batchID.
func (s *Store) ClaimPendingDutyEvents(ctx context.Context, batchID string, limit int) ([]DutyEvent, error) {
	batchID = strings.TrimSpace(batchID)
	if batchID == "" {
		return nil, errors.New("batch id is required")
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `
		SELECT id, dedupe_key, kind, topic_id, summary, payload_json, status, batch_id, created_at, updated_at
		FROM duty_queue
		WHERE status = 'pending'
		ORDER BY id ASC
		LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	var out []DutyEvent
	for rows.Next() {
		var ev DutyEvent
		var payloadStr string
		if err := rows.Scan(&ev.ID, &ev.DedupeKey, &ev.Kind, &ev.TopicID, &ev.Summary, &payloadStr, &ev.Status, &ev.BatchID, &ev.CreatedAt, &ev.UpdatedAt); err != nil {
			_ = rows.Close()
			return nil, err
		}
		ev.Payload = json.RawMessage(payloadStr)
		out = append(out, ev)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return nil, nil
	}
	now := s.now()
	for i := range out {
		if _, err := tx.ExecContext(ctx, `
			UPDATE duty_queue SET status = 'processing', batch_id = ?, updated_at = ? WHERE id = ?
		`, batchID, now, out[i].ID); err != nil {
			return nil, err
		}
		out[i].Status = "processing"
		out[i].BatchID = batchID
		out[i].UpdatedAt = now
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// CompleteDutyBatch marks all processing events in batchID as done (or pending on rollback).
func (s *Store) CompleteDutyBatch(ctx context.Context, batchID, nextStatus string) (int64, error) {
	if nextStatus != "done" && nextStatus != "pending" && nextStatus != "dropped" {
		nextStatus = "done"
	}
	nextBatch := batchID
	if nextStatus == "pending" {
		nextBatch = ""
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE duty_queue SET status = ?, batch_id = ?, updated_at = ?
		WHERE batch_id = ? AND status = 'processing'
	`, nextStatus, nextBatch, s.now(), batchID)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// ListDutyEvents lists duty queue items optionally filtered by status.
func (s *Store) ListDutyEvents(ctx context.Context, status string, limit int) ([]DutyEvent, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	if strings.TrimSpace(status) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, dedupe_key, kind, topic_id, summary, payload_json, status, batch_id, created_at, updated_at
			FROM duty_queue WHERE status = ? ORDER BY id ASC LIMIT ?
		`, strings.TrimSpace(status), limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, dedupe_key, kind, topic_id, summary, payload_json, status, batch_id, created_at, updated_at
			FROM duty_queue ORDER BY id DESC LIMIT ?
		`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]DutyEvent, 0)
	for rows.Next() {
		var ev DutyEvent
		var payloadStr string
		if err := rows.Scan(&ev.ID, &ev.DedupeKey, &ev.Kind, &ev.TopicID, &ev.Summary, &payloadStr, &ev.Status, &ev.BatchID, &ev.CreatedAt, &ev.UpdatedAt); err != nil {
			return nil, err
		}
		ev.Payload = json.RawMessage(payloadStr)
		out = append(out, ev)
	}
	return out, rows.Err()
}

// ListDutyEventsSince returns duty queue events created at or after sinceMs, newest first.
func (s *Store) ListDutyEventsSince(ctx context.Context, sinceMs int64, limit int) ([]DutyEvent, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, dedupe_key, kind, topic_id, summary, payload_json, status, batch_id, created_at, updated_at
		FROM duty_queue WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?
	`, sinceMs, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]DutyEvent, 0)
	for rows.Next() {
		var ev DutyEvent
		var payloadStr string
		if err := rows.Scan(&ev.ID, &ev.DedupeKey, &ev.Kind, &ev.TopicID, &ev.Summary, &payloadStr, &ev.Status, &ev.BatchID, &ev.CreatedAt, &ev.UpdatedAt); err != nil {
			return nil, err
		}
		ev.Payload = json.RawMessage(payloadStr)
		out = append(out, ev)
	}
	return out, rows.Err()
}

// CountDutyEvents returns pending and processing counts.
func (s *Store) CountDutyEvents(ctx context.Context) (pending int, processing int, done int, err error) {
	rows, err := s.db.QueryContext(ctx, `SELECT status, COUNT(*) FROM duty_queue GROUP BY status`)
	if err != nil {
		return 0, 0, 0, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var st string
		var n int
		if err := rows.Scan(&st, &n); err != nil {
			return 0, 0, 0, err
		}
		switch st {
		case "pending":
			pending = n
		case "processing":
			processing = n
		case "done":
			done = n
		}
	}
	return pending, processing, done, rows.Err()
}

// GetDutyIntervention reads intervention counters/quota state for a target.
func (s *Store) GetDutyIntervention(ctx context.Context, targetKey string) (DutyIntervention, bool, error) {
	targetKey = strings.TrimSpace(targetKey)
	if targetKey == "" {
		return DutyIntervention{}, false, nil
	}
	aliases := collectTopicAliases(targetKey)
	ph := sqlPlaceholders(len(aliases))
	args := make([]any, 0, len(aliases))
	for _, a := range aliases {
		args = append(args, a)
	}
	var rec DutyIntervention
	var q int
	err := s.db.QueryRowContext(ctx, `
		SELECT target_key, nudge_count, retry_count, last_nudge_at, last_retry_at,
		       last_fingerprint, same_fingerprint_count, quota_exhausted, quota_error, quota_at, updated_at
		FROM duty_interventions WHERE target_key IN (`+ph+`)
		ORDER BY updated_at DESC LIMIT 1
	`, args...).Scan(
		&rec.TargetKey, &rec.NudgeCount, &rec.RetryCount, &rec.LastNudgeAt, &rec.LastRetryAt,
		&rec.LastFingerprint, &rec.SameFingerprintCount, &q, &rec.QuotaError, &rec.QuotaAt, &rec.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return DutyIntervention{}, false, nil
	}
	if err != nil {
		return DutyIntervention{}, false, err
	}
	rec.QuotaExhausted = q != 0
	return rec, true, nil
}

// UpsertDutyIntervention persists updated intervention state for a target.
func (s *Store) UpsertDutyIntervention(ctx context.Context, rec DutyIntervention) (DutyIntervention, error) {
	rec.TargetKey = strings.TrimSpace(rec.TargetKey)
	if rec.TargetKey == "" {
		return DutyIntervention{}, errors.New("target key is required")
	}
	if existing, ok, err := s.GetDutyIntervention(ctx, rec.TargetKey); err == nil && ok && existing.TargetKey != "" {
		rec.TargetKey = existing.TargetKey
	}
	rec.UpdatedAt = s.now()
	q := 0
	if rec.QuotaExhausted {
		q = 1
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO duty_interventions (
			target_key, nudge_count, retry_count, last_nudge_at, last_retry_at,
			last_fingerprint, same_fingerprint_count, quota_exhausted, quota_error, quota_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(target_key) DO UPDATE SET
			nudge_count = excluded.nudge_count,
			retry_count = excluded.retry_count,
			last_nudge_at = excluded.last_nudge_at,
			last_retry_at = excluded.last_retry_at,
			last_fingerprint = excluded.last_fingerprint,
			same_fingerprint_count = excluded.same_fingerprint_count,
			quota_exhausted = excluded.quota_exhausted,
			quota_error = excluded.quota_error,
			quota_at = excluded.quota_at,
			updated_at = excluded.updated_at
	`, rec.TargetKey, rec.NudgeCount, rec.RetryCount, rec.LastNudgeAt, rec.LastRetryAt,
		rec.LastFingerprint, rec.SameFingerprintCount, q, rec.QuotaError, rec.QuotaAt, rec.UpdatedAt)
	return rec, err
}

// ListDutyInterventions returns tracked intervention states.
func (s *Store) ListDutyInterventions(ctx context.Context, limit int) ([]DutyIntervention, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT target_key, nudge_count, retry_count, last_nudge_at, last_retry_at,
		       last_fingerprint, same_fingerprint_count, quota_exhausted, quota_error, quota_at, updated_at
		FROM duty_interventions ORDER BY updated_at DESC LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]DutyIntervention, 0)
	for rows.Next() {
		var rec DutyIntervention
		var q int
		if err := rows.Scan(
			&rec.TargetKey, &rec.NudgeCount, &rec.RetryCount, &rec.LastNudgeAt, &rec.LastRetryAt,
			&rec.LastFingerprint, &rec.SameFingerprintCount, &q, &rec.QuotaError, &rec.QuotaAt, &rec.UpdatedAt,
		); err != nil {
			return nil, err
		}
		rec.QuotaExhausted = q != 0
		out = append(out, rec)
	}
	return out, rows.Err()
}

// GetAlertState retrieves the merge state for alertKey.
func (s *Store) GetAlertState(ctx context.Context, alertKey string) (AlertState, bool, error) {
	alertKey = strings.TrimSpace(alertKey)
	if alertKey == "" {
		return AlertState{}, false, nil
	}
	var st AlertState
	err := s.db.QueryRowContext(ctx, `
		SELECT alert_key, tier, summary, merged_count, last_notified_at, push_status, receipt_id, updated_at
		FROM alert_state WHERE alert_key = ?
	`, alertKey).Scan(&st.AlertKey, &st.Tier, &st.Summary, &st.MergedCount, &st.LastNotifiedAt, &st.PushStatus, &st.ReceiptID, &st.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return AlertState{}, false, nil
	}
	if err != nil {
		return AlertState{}, false, err
	}
	return st, true, nil
}

// UpsertAlertState inserts or updates an alert merge record.
func (s *Store) UpsertAlertState(ctx context.Context, st AlertState) (AlertState, error) {
	st.AlertKey = strings.TrimSpace(st.AlertKey)
	if st.AlertKey == "" {
		return AlertState{}, errors.New("alert key is required")
	}
	st.UpdatedAt = s.now()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO alert_state (alert_key, tier, summary, merged_count, last_notified_at, push_status, receipt_id, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(alert_key) DO UPDATE SET
			tier = excluded.tier,
			summary = excluded.summary,
			merged_count = excluded.merged_count,
			last_notified_at = excluded.last_notified_at,
			push_status = excluded.push_status,
			receipt_id = excluded.receipt_id,
			updated_at = excluded.updated_at
	`, st.AlertKey, st.Tier, st.Summary, st.MergedCount, st.LastNotifiedAt, st.PushStatus, st.ReceiptID, st.UpdatedAt)
	return st, err
}

// ListAlertStates returns recent alert merge states.
func (s *Store) ListAlertStates(ctx context.Context, limit int) ([]AlertState, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT alert_key, tier, summary, merged_count, last_notified_at, push_status, receipt_id, updated_at
		FROM alert_state ORDER BY updated_at DESC LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]AlertState, 0)
	for rows.Next() {
		var st AlertState
		if err := rows.Scan(&st.AlertKey, &st.Tier, &st.Summary, &st.MergedCount, &st.LastNotifiedAt, &st.PushStatus, &st.ReceiptID, &st.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

// GetReviewSchedule fetches a review schedule by reviewKey.
func (s *Store) GetReviewSchedule(ctx context.Context, reviewKey string) (ReviewSchedule, bool, error) {
	reviewKey = strings.TrimSpace(reviewKey)
	if reviewKey == "" {
		return ReviewSchedule{}, false, nil
	}
	var rec ReviewSchedule
	err := s.db.QueryRowContext(ctx, `
		SELECT review_key, trigger_key, trigger_id, kind, schedule_spec, tz, topic_id, work_id, summary, status, fire_count, created_at, updated_at
		FROM review_schedules WHERE review_key = ?
	`, reviewKey).Scan(
		&rec.ReviewKey, &rec.TriggerKey, &rec.TriggerID, &rec.Kind, &rec.ScheduleSpec, &rec.TZ,
		&rec.TopicID, &rec.WorkID, &rec.Summary, &rec.Status, &rec.FireCount, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return ReviewSchedule{}, false, nil
	}
	if err != nil {
		return ReviewSchedule{}, false, err
	}
	return rec, true, nil
}

// GetReviewScheduleByTriggerKey fetches a review schedule by its gateway trigger key.
func (s *Store) GetReviewScheduleByTriggerKey(ctx context.Context, triggerKey string) (ReviewSchedule, bool, error) {
	triggerKey = strings.TrimSpace(triggerKey)
	if triggerKey == "" {
		return ReviewSchedule{}, false, nil
	}
	var rec ReviewSchedule
	err := s.db.QueryRowContext(ctx, `
		SELECT review_key, trigger_key, trigger_id, kind, schedule_spec, tz, topic_id, work_id, summary, status, fire_count, created_at, updated_at
		FROM review_schedules WHERE trigger_key = ?
	`, triggerKey).Scan(
		&rec.ReviewKey, &rec.TriggerKey, &rec.TriggerID, &rec.Kind, &rec.ScheduleSpec, &rec.TZ,
		&rec.TopicID, &rec.WorkID, &rec.Summary, &rec.Status, &rec.FireCount, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return ReviewSchedule{}, false, nil
	}
	if err != nil {
		return ReviewSchedule{}, false, err
	}
	return rec, true, nil
}

// UpsertReviewSchedule creates or updates a review schedule.
func (s *Store) UpsertReviewSchedule(ctx context.Context, rec ReviewSchedule) (ReviewSchedule, error) {
	rec.ReviewKey = strings.TrimSpace(rec.ReviewKey)
	rec.TriggerKey = strings.TrimSpace(rec.TriggerKey)
	if rec.ReviewKey == "" || rec.TriggerKey == "" {
		return ReviewSchedule{}, errors.New("reviewKey and triggerKey are required")
	}
	if strings.TrimSpace(rec.Kind) == "" {
		rec.Kind = "recheck"
	}
	if strings.TrimSpace(rec.Status) == "" {
		rec.Status = "active"
	}
	now := s.now()
	if rec.CreatedAt == 0 {
		rec.CreatedAt = now
	}
	rec.UpdatedAt = now
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO review_schedules (
			review_key, trigger_key, trigger_id, kind, schedule_spec, tz, topic_id, work_id, summary, status, fire_count, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(review_key) DO UPDATE SET
			trigger_key = excluded.trigger_key,
			trigger_id = excluded.trigger_id,
			kind = excluded.kind,
			schedule_spec = excluded.schedule_spec,
			tz = excluded.tz,
			topic_id = excluded.topic_id,
			work_id = excluded.work_id,
			summary = excluded.summary,
			status = excluded.status,
			fire_count = excluded.fire_count,
			updated_at = excluded.updated_at
	`, rec.ReviewKey, rec.TriggerKey, rec.TriggerID, rec.Kind, rec.ScheduleSpec, rec.TZ,
		rec.TopicID, rec.WorkID, rec.Summary, rec.Status, rec.FireCount, rec.CreatedAt, rec.UpdatedAt)
	return rec, err
}

// ListReviewSchedules lists review schedules optionally filtered by status.
func (s *Store) ListReviewSchedules(ctx context.Context, status string) ([]ReviewSchedule, error) {
	var rows *sql.Rows
	var err error
	if strings.TrimSpace(status) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT review_key, trigger_key, trigger_id, kind, schedule_spec, tz, topic_id, work_id, summary, status, fire_count, created_at, updated_at
			FROM review_schedules WHERE status = ? ORDER BY updated_at DESC
		`, strings.TrimSpace(status))
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT review_key, trigger_key, trigger_id, kind, schedule_spec, tz, topic_id, work_id, summary, status, fire_count, created_at, updated_at
			FROM review_schedules ORDER BY updated_at DESC
		`)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]ReviewSchedule, 0)
	for rows.Next() {
		var rec ReviewSchedule
		if err := rows.Scan(
			&rec.ReviewKey, &rec.TriggerKey, &rec.TriggerID, &rec.Kind, &rec.ScheduleSpec, &rec.TZ,
			&rec.TopicID, &rec.WorkID, &rec.Summary, &rec.Status, &rec.FireCount, &rec.CreatedAt, &rec.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func pendingTierRank(tier string) int {
	switch tier {
	case "urgent":
		return 3
	case "important":
		return 2
	default:
		return 1
	}
}

// UpsertPendingNotification persists an undelivered notification keyed by alertKey,
// preserving the higher tier and original created_at while refreshing changed content.
func (s *Store) UpsertPendingNotification(ctx context.Context, rec PendingNotification) (PendingNotification, error) {
	rec.AlertKey = strings.TrimSpace(rec.AlertKey)
	rec.Tier = strings.TrimSpace(rec.Tier)
	rec.Summary = strings.TrimSpace(rec.Summary)
	rec.Detail = strings.TrimSpace(rec.Detail)
	rec.TopicID = strings.TrimSpace(rec.TopicID)
	rec.Title = strings.TrimSpace(rec.Title)
	rec.StateFingerprint = strings.TrimSpace(rec.StateFingerprint)
	rec.OperationID = strings.TrimSpace(rec.OperationID)
	if rec.AlertKey == "" || rec.Summary == "" {
		return PendingNotification{}, errors.New("alertKey and summary are required")
	}
	now := s.now()
	var existing PendingNotification
	err := s.db.QueryRowContext(ctx, `
		SELECT alert_key, tier, summary, detail, topic_id, title, state_fingerprint, operation_id, created_at, updated_at
		FROM pending_notifications WHERE alert_key = ?
	`, rec.AlertKey).Scan(
		&existing.AlertKey, &existing.Tier, &existing.Summary, &existing.Detail,
		&existing.TopicID, &existing.Title, &existing.StateFingerprint, &existing.OperationID, &existing.CreatedAt, &existing.UpdatedAt,
	)
	if err == nil {
		if pendingTierRank(existing.Tier) > pendingTierRank(rec.Tier) {
			rec.Tier = existing.Tier
		}
		rec.CreatedAt = existing.CreatedAt
		if existing.Tier == rec.Tier &&
			existing.Summary == rec.Summary &&
			existing.Detail == rec.Detail &&
			existing.TopicID == rec.TopicID &&
			existing.Title == rec.Title &&
			existing.StateFingerprint == rec.StateFingerprint &&
			existing.OperationID != "" {
			rec.OperationID = existing.OperationID
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return PendingNotification{}, err
	} else if rec.CreatedAt <= 0 {
		rec.CreatedAt = now
	}
	rec.UpdatedAt = now
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO pending_notifications (alert_key, tier, summary, detail, topic_id, title, state_fingerprint, operation_id, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(alert_key) DO UPDATE SET
			tier = excluded.tier,
			summary = excluded.summary,
			detail = excluded.detail,
			topic_id = excluded.topic_id,
			title = excluded.title,
			state_fingerprint = excluded.state_fingerprint,
			operation_id = excluded.operation_id,
			updated_at = excluded.updated_at
	`, rec.AlertKey, rec.Tier, rec.Summary, rec.Detail, rec.TopicID, rec.Title, rec.StateFingerprint, rec.OperationID, rec.CreatedAt, rec.UpdatedAt)
	return rec, err
}

// ListPendingNotifications returns persisted undelivered notifications in FIFO order.
func (s *Store) ListPendingNotifications(ctx context.Context, limit int) ([]PendingNotification, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT alert_key, tier, summary, detail, topic_id, title, state_fingerprint, operation_id, created_at, updated_at
		FROM pending_notifications ORDER BY created_at ASC, alert_key ASC LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]PendingNotification, 0)
	for rows.Next() {
		var rec PendingNotification
		if err := rows.Scan(
			&rec.AlertKey, &rec.Tier, &rec.Summary, &rec.Detail,
			&rec.TopicID, &rec.Title, &rec.StateFingerprint, &rec.OperationID, &rec.CreatedAt, &rec.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// DeletePendingNotification removes a pending notification after it has been delivered.
func (s *Store) DeletePendingNotification(ctx context.Context, alertKey string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM pending_notifications WHERE alert_key = ?`, strings.TrimSpace(alertKey))
	return err
}
