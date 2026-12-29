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

// EventCursor tracks the last processed cursor for one gateway event source.
type EventCursor struct {
	Source        string `json:"source"`
	Cursor        string `json:"cursor"`
	LastEventID   string `json:"lastEventId,omitempty"`
	GapCount      int    `json:"gapCount"`
	LastGapReason string `json:"lastGapReason,omitempty"`
	UpdatedAt     int64  `json:"updatedAt"`
}

// StaleWriteRejection records a late or superseded write that was rejected without mutating state.
type StaleWriteRejection struct {
	ID             int64  `json:"id"`
	IterationID    string `json:"iterationId,omitempty"`
	TaskID         string `json:"taskId,omitempty"`
	Kind           string `json:"kind"`
	SourceRef      string `json:"sourceRef,omitempty"`
	ExpectedRef    string `json:"expectedRef,omitempty"`
	Reason         string `json:"reason"`
	Actor          string `json:"actor,omitempty"`
	PayloadSummary string `json:"payloadSummary,omitempty"`
	RecordedAt     int64  `json:"recordedAt"`
}

// ReconcileRunRecord persists an audit entry for one startup, gap, or manual reconciliation run.
type ReconcileRunRecord struct {
	ID          int64  `json:"id"`
	TriggerKind string `json:"triggerKind"`
	Reason      string `json:"reason,omitempty"`
	StatsJSON   string `json:"statsJson"`
	StartedAt   int64  `json:"startedAt"`
	FinishedAt  int64  `json:"finishedAt"`
}

// SaveEventCursor upserts the last processed cursor for an event source.
func (s *Store) SaveEventCursor(ctx context.Context, source, cursor, lastEventID string) (EventCursor, error) {
	source = strings.TrimSpace(source)
	cursor = strings.TrimSpace(cursor)
	if source == "" || cursor == "" {
		return EventCursor{}, fmt.Errorf("%w: source and cursor are required", domain.ErrInvalidInput)
	}
	now := s.NowMs()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO event_cursors (source, cursor, last_event_id, gap_count, last_gap_reason, updated_at)
		VALUES (?, ?, ?, 0, '', ?)
		ON CONFLICT(source) DO UPDATE SET
			cursor = excluded.cursor,
			last_event_id = CASE WHEN excluded.last_event_id != '' THEN excluded.last_event_id ELSE event_cursors.last_event_id END,
			updated_at = excluded.updated_at
	`, source, cursor, strings.TrimSpace(lastEventID), now)
	if err != nil {
		return EventCursor{}, fmt.Errorf("save event cursor: %w", err)
	}
	return s.GetEventCursor(ctx, source)
}

// RecordEventGap increments the gap counter and records the latest gap reason for an event source.
func (s *Store) RecordEventGap(ctx context.Context, source, afterCursor, reason string) error {
	source = strings.TrimSpace(source)
	if source == "" {
		source = "_all"
	}
	now := s.NowMs()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO event_cursors (source, cursor, last_event_id, gap_count, last_gap_reason, updated_at)
		VALUES (?, ?, '', 1, ?, ?)
		ON CONFLICT(source) DO UPDATE SET
			gap_count = event_cursors.gap_count + 1,
			last_gap_reason = excluded.last_gap_reason,
			updated_at = excluded.updated_at
	`, source, strings.TrimSpace(afterCursor), strings.TrimSpace(reason), now)
	if err != nil {
		return fmt.Errorf("record event gap: %w", err)
	}
	return nil
}

// GetEventCursor fetches the saved cursor for one event source.
func (s *Store) GetEventCursor(ctx context.Context, source string) (EventCursor, error) {
	var out EventCursor
	err := s.db.QueryRowContext(ctx, `
		SELECT source, cursor, last_event_id, gap_count, last_gap_reason, updated_at
		FROM event_cursors
		WHERE source = ?
	`, strings.TrimSpace(source)).Scan(
		&out.Source, &out.Cursor, &out.LastEventID, &out.GapCount, &out.LastGapReason, &out.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return EventCursor{}, domain.ErrNotFound
	}
	if err != nil {
		return EventCursor{}, fmt.Errorf("get event cursor: %w", err)
	}
	return out, nil
}

// ListEventCursors lists all persisted event cursors ordered by source name.
func (s *Store) ListEventCursors(ctx context.Context) ([]EventCursor, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT source, cursor, last_event_id, gap_count, last_gap_reason, updated_at
		FROM event_cursors
		ORDER BY source ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("list event cursors: %w", err)
	}
	defer rows.Close()
	var out []EventCursor
	for rows.Next() {
		var c EventCursor
		if err := rows.Scan(&c.Source, &c.Cursor, &c.LastEventID, &c.GapCount, &c.LastGapReason, &c.UpdatedAt); err != nil {
			return nil, fmt.Errorf("scan event cursor: %w", err)
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// RecordStaleWriteRejection inserts a stale-write rejection audit row and, when iterationId is present,
// appends a best-effort iteration event entry so late/superseded writes are always observable.
func (s *Store) RecordStaleWriteRejection(ctx context.Context, in StaleWriteRejection) (StaleWriteRejection, error) {
	in.Kind = strings.TrimSpace(in.Kind)
	in.Reason = strings.TrimSpace(in.Reason)
	if in.Kind == "" || in.Reason == "" {
		return StaleWriteRejection{}, fmt.Errorf("%w: kind and reason are required", domain.ErrInvalidInput)
	}
	if in.RecordedAt <= 0 {
		in.RecordedAt = s.NowMs()
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO stale_write_rejections (
			iteration_id, task_id, kind, source_ref, expected_ref,
			reason, actor, payload_summary, recorded_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		strings.TrimSpace(in.IterationID),
		strings.TrimSpace(in.TaskID),
		in.Kind,
		strings.TrimSpace(in.SourceRef),
		strings.TrimSpace(in.ExpectedRef),
		in.Reason,
		strings.TrimSpace(in.Actor),
		strings.TrimSpace(in.PayloadSummary),
		in.RecordedAt,
	)
	if err != nil {
		return StaleWriteRejection{}, fmt.Errorf("record stale write rejection: %w", err)
	}
	id, _ := res.LastInsertId()
	in.ID = id

	if iterID := strings.TrimSpace(in.IterationID); iterID != "" {
		payload, _ := json.Marshal(map[string]any{
			"kind":        in.Kind,
			"sourceRef":   in.SourceRef,
			"expectedRef": in.ExpectedRef,
			"reason":      in.Reason,
		})
		actor := strings.TrimSpace(in.Actor)
		if actor == "" {
			actor = "plugin:iteration"
		}
		_, _ = s.db.ExecContext(ctx, `
			INSERT INTO events (
				iteration_id, task_id, event_id, kind, actor, payload_json, created_at
			) VALUES (?, ?, ?, 'reconcile.stale_write_rejected', ?, ?, ?)
		`, iterID, strings.TrimSpace(in.TaskID), fmt.Sprintf("evt-stale:%d", id), actor, string(payload), in.RecordedAt)
	}
	return in, nil
}

// ListStaleWriteRejections lists recorded stale-write rejections filtered by optional iterationId and taskId.
func (s *Store) ListStaleWriteRejections(ctx context.Context, iterationID, taskID string, limit int) ([]StaleWriteRejection, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	iterID := strings.TrimSpace(iterationID)
	tID := strings.TrimSpace(taskID)
	var (
		rows *sql.Rows
		err  error
	)
	switch {
	case iterID != "" && tID != "":
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, iteration_id, task_id, kind, source_ref, expected_ref, reason, actor, payload_summary, recorded_at
			FROM stale_write_rejections
			WHERE iteration_id = ? AND task_id = ?
			ORDER BY id DESC
			LIMIT ?
		`, iterID, tID, limit)
	case iterID != "":
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, iteration_id, task_id, kind, source_ref, expected_ref, reason, actor, payload_summary, recorded_at
			FROM stale_write_rejections
			WHERE iteration_id = ?
			ORDER BY id DESC
			LIMIT ?
		`, iterID, limit)
	default:
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, iteration_id, task_id, kind, source_ref, expected_ref, reason, actor, payload_summary, recorded_at
			FROM stale_write_rejections
			ORDER BY id DESC
			LIMIT ?
		`, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("list stale write rejections: %w", err)
	}
	defer rows.Close()
	var out []StaleWriteRejection
	for rows.Next() {
		var r StaleWriteRejection
		if err := rows.Scan(
			&r.ID, &r.IterationID, &r.TaskID, &r.Kind, &r.SourceRef, &r.ExpectedRef,
			&r.Reason, &r.Actor, &r.PayloadSummary, &r.RecordedAt,
		); err != nil {
			return nil, fmt.Errorf("scan stale write rejection: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// RecordReconcileRun stores one reconciliation run audit record.
func (s *Store) RecordReconcileRun(ctx context.Context, rec ReconcileRunRecord) (ReconcileRunRecord, error) {
	if strings.TrimSpace(rec.TriggerKind) == "" {
		rec.TriggerKind = "manual"
	}
	if strings.TrimSpace(rec.StatsJSON) == "" {
		rec.StatsJSON = "{}"
	}
	now := s.NowMs()
	if rec.StartedAt <= 0 {
		rec.StartedAt = now
	}
	if rec.FinishedAt <= 0 {
		rec.FinishedAt = now
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO reconcile_runs (trigger_kind, reason, stats_json, started_at, finished_at)
		VALUES (?, ?, ?, ?, ?)
	`, rec.TriggerKind, strings.TrimSpace(rec.Reason), rec.StatsJSON, rec.StartedAt, rec.FinishedAt)
	if err != nil {
		return ReconcileRunRecord{}, fmt.Errorf("record reconcile run: %w", err)
	}
	id, _ := res.LastInsertId()
	rec.ID = id
	return rec, nil
}

// ListReconcileRuns returns recent reconciliation runs ordered newest-first.
func (s *Store) ListReconcileRuns(ctx context.Context, limit int) ([]ReconcileRunRecord, error) {
	if limit <= 0 || limit > 200 {
		limit = 20
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, trigger_kind, reason, stats_json, started_at, finished_at
		FROM reconcile_runs
		ORDER BY id DESC
		LIMIT ?
	`, limit)
	if err != nil {
		return nil, fmt.Errorf("list reconcile runs: %w", err)
	}
	defer rows.Close()
	var out []ReconcileRunRecord
	for rows.Next() {
		var r ReconcileRunRecord
		if err := rows.Scan(&r.ID, &r.TriggerKind, &r.Reason, &r.StatsJSON, &r.StartedAt, &r.FinishedAt); err != nil {
			return nil, fmt.Errorf("scan reconcile run: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// GetLatestAttemptNo returns the highest attempt_no recorded in attempt_sessions for (iterationID, taskID).
func (s *Store) GetLatestAttemptNo(ctx context.Context, iterationID, taskID string) (int, error) {
	var maxNo int
	err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(MAX(attempt_no), 0)
		FROM attempt_sessions
		WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID).Scan(&maxNo)
	if err != nil {
		return 0, fmt.Errorf("get latest attempt no: %w", err)
	}
	return maxNo, nil
}

// IsTurnFromPriorAttempt returns true when turnID matches an earlier attempt's initial or reminder turn
// on the same reused topicId (preventing late turn-ended events from an old attempt from disturbing a newer attempt).
func (s *Store) IsTurnFromPriorAttempt(ctx context.Context, topicID string, currentAttemptNo int, turnID string) (bool, error) {
	turnID = strings.TrimSpace(turnID)
	if topicID == "" || turnID == "" || currentAttemptNo <= 1 {
		return false, nil
	}
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(1)
		FROM attempt_sessions
		WHERE topic_id = ?
		  AND attempt_no < ?
		  AND (initial_turn_id = ? OR last_reminder_turn_id = ?)
	`, topicID, currentAttemptNo, turnID, turnID).Scan(&count)
	if err != nil {
		return false, fmt.Errorf("check prior attempt turn: %w", err)
	}
	return count > 0, nil
}
