package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// ManagerInvocationRecord records one invocation of the iteration manager agent
// along with the day key and reason so the UI can show how many times it was
// called today and why each call happened.
type ManagerInvocationRecord struct {
	ID           int64  `json:"id"`
	IterationID  string `json:"iterationId"`
	DayKey       string `json:"dayKey"`
	RunKind      string `json:"runKind"`
	ReasonCode   string `json:"reasonCode"`
	ReasonDetail string `json:"reasonDetail,omitempty"`
	TurnID       string `json:"turnId,omitempty"`
	TopicID      string `json:"topicId,omitempty"`
	InvokedAt    int64  `json:"invokedAt"`
}

func (s *Store) RecordManagerInvocation(ctx context.Context, rec ManagerInvocationRecord) (ManagerInvocationRecord, error) {
	rec.IterationID = strings.TrimSpace(rec.IterationID)
	rec.DayKey = strings.TrimSpace(rec.DayKey)
	rec.RunKind = strings.TrimSpace(rec.RunKind)
	rec.ReasonCode = strings.TrimSpace(rec.ReasonCode)
	rec.ReasonDetail = strings.TrimSpace(rec.ReasonDetail)
	rec.TurnID = strings.TrimSpace(rec.TurnID)
	rec.TopicID = strings.TrimSpace(rec.TopicID)
	if rec.IterationID == "" || rec.DayKey == "" || rec.RunKind == "" {
		return ManagerInvocationRecord{}, fmt.Errorf("record manager invocation: iterationId, dayKey, and runKind are required")
	}
	if rec.ReasonCode == "" {
		rec.ReasonCode = rec.RunKind
	}
	if rec.InvokedAt <= 0 {
		rec.InvokedAt = s.NowMs()
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO manager_invocation_logs (
			iteration_id, day_key, run_kind, reason_code, reason_detail, turn_id, topic_id, invoked_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, rec.IterationID, rec.DayKey, rec.RunKind, rec.ReasonCode, rec.ReasonDetail, rec.TurnID, rec.TopicID, rec.InvokedAt)
	if err != nil {
		return ManagerInvocationRecord{}, fmt.Errorf("insert manager_invocation_logs: %w", err)
	}
	if id, err := res.LastInsertId(); err == nil {
		rec.ID = id
	}
	return rec, nil
}

// managerInvocations is every time the main agent was called: turns in the main topic are logged when they are sent, a
// retrospective and a look at a job that is stuck are sessions of their own and on record there.
const managerInvocations = `
	SELECT id, iteration_id, day_key, run_kind, reason_code, reason_detail, turn_id, topic_id, invoked_at
	FROM manager_invocation_logs
	WHERE iteration_id = ?1 AND (?2 = '' OR day_key = ?2)
	UNION ALL
	SELECT -2 * run_no, iteration_id, ?2, 'retrospective', 'retrospective', '', turn_id, topic_id, started_at
	FROM retrospective_runs
	WHERE iteration_id = ?1 AND topic_id <> '' AND (?2 = '' OR started_at >= ?3 AND started_at < ?4)
	UNION ALL
	SELECT -2 * rowid - 1, iteration_id, ?2, 'intervene', 'intervene', task_id, '', topic_id, created_at
	FROM rework_interventions
	WHERE iteration_id = ?1 AND topic_id <> '' AND (?2 = '' OR created_at >= ?3 AND created_at < ?4)
`

// ListManagerInvocations returns the calls of one day in the time zone the day is reckoned in, newest first, and how
// many there were. An empty dayKey is every day.
func (s *Store) ListManagerInvocations(ctx context.Context, iterationID, dayKey string, loc *time.Location, limit int) ([]ManagerInvocationRecord, int, error) {
	iterationID = strings.TrimSpace(iterationID)
	dayKey = strings.TrimSpace(dayKey)
	if limit <= 0 {
		limit = 50
	}
	var from, to int64
	if dayKey != "" {
		day, err := time.ParseInLocation("2006-01-02", dayKey, loc)
		if err != nil {
			return nil, 0, fmt.Errorf("day key: %w", err)
		}
		from, to = day.UnixMilli(), day.AddDate(0, 0, 1).UnixMilli()
	}
	var total int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM (`+managerInvocations+`)`, iterationID, dayKey, from, to).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("count manager invocations: %w", err)
	}
	rows, err := s.db.QueryContext(ctx, managerInvocations+` ORDER BY invoked_at DESC, id DESC LIMIT ?5`, iterationID, dayKey, from, to, limit)
	if err != nil {
		return nil, 0, fmt.Errorf("list manager invocations: %w", err)
	}
	defer rows.Close()

	out := make([]ManagerInvocationRecord, 0)
	for rows.Next() {
		var r ManagerInvocationRecord
		if err := rows.Scan(
			&r.ID, &r.IterationID, &r.DayKey, &r.RunKind,
			&r.ReasonCode, &r.ReasonDetail, &r.TurnID, &r.TopicID, &r.InvokedAt,
		); err != nil {
			return nil, 0, err
		}
		out = append(out, r)
	}
	return out, total, rows.Err()
}

// IterationSettingsPatch updates mutable runtime settings of an existing iteration.
type IterationSettingsPatch struct {
	Title                  string
	Direction              string
	MaxConcurrency         int
	VerificationMode       domain.VerificationMode
	ManagerDailyTokenLimit int64
	WorkerDailyTokenLimit  int64
}

func (s *Store) UpdateIterationSettings(
	ctx context.Context,
	iterationID string,
	patch IterationSettingsPatch,
	actor string,
) (domain.Iteration, error) {
	var updated domain.Iteration
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := getIterationTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		title := strings.TrimSpace(patch.Title)
		if title == "" {
			title = cur.Title
		}
		maxConc := patch.MaxConcurrency
		if maxConc <= 0 {
			maxConc = cur.MaxConcurrency
		}
		verifyMode := patch.VerificationMode
		if !verifyMode.Valid() {
			verifyMode = cur.VerificationMode
		}
		now := s.NowMs()
		if _, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET title = ?, direction = ?, max_concurrency = ?, verification_mode = ?,
			    manager_daily_token_limit = ?, worker_daily_token_limit = ?,
			    version = version + 1, updated_at = ?
			WHERE id = ?
		`, title, strings.TrimSpace(patch.Direction), maxConc, string(verifyMode),
			patch.ManagerDailyTokenLimit, patch.WorkerDailyTokenLimit, now, iterationID); err != nil {
			return fmt.Errorf("update iteration settings: %w", err)
		}
		if _, err := s.RefreshPlanFingerprintTx(ctx, tx, iterationID); err != nil {
			return err
		}
		_, _ = s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("d2a:settings:%s:%d", iterationID, now),
			IterationID: iterationID,
			Kind:        "iteration.settings_updated",
			Actor:       actor,
			PayloadJSON: fmt.Sprintf(`{"title":%q,"maxConcurrency":%d,"verificationMode":%q}`, title, maxConc, verifyMode),
		})
		updated, err = getIterationTx(ctx, tx, iterationID)
		return err
	})
	return updated, err
}

// CountManagerInvocationsSince counts how often the main agent was called for runKind after sinceMs, and when last.
func (s *Store) CountManagerInvocationsSince(ctx context.Context, iterationID, runKind string, sinceMs int64) (n int, last int64, err error) {
	err = s.db.QueryRowContext(ctx, `
		SELECT COUNT(*), COALESCE(MAX(invoked_at), 0) FROM manager_invocation_logs
		WHERE iteration_id = ? AND run_kind = ? AND invoked_at > ?
	`, iterationID, runKind, sinceMs).Scan(&n, &last)
	if err != nil {
		return 0, 0, fmt.Errorf("count manager invocations: %w", err)
	}
	return n, last, nil
}
