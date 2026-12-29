package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// AppendEventTx records an event idempotently by event_id inside an existing transaction.
// Returns replayed=true if an event with the same event_id was already recorded.
func (s *Store) AppendEventTx(ctx context.Context, tx *sql.Tx, ev domain.Event) (replayed bool, err error) {
	if strings.TrimSpace(ev.EventID) == "" {
		return false, fmt.Errorf("%w: event_id is required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(ev.IterationID) == "" || strings.TrimSpace(ev.Kind) == "" {
		return false, fmt.Errorf("%w: iteration_id and kind are required", domain.ErrInvalidInput)
	}
	if ev.PayloadJSON == "" {
		ev.PayloadJSON = "{}"
	}
	if ev.CreatedAt == 0 {
		ev.CreatedAt = s.NowMs()
	}

	res, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO events (
			event_id, iteration_id, task_id, attempt_no, kind, actor, payload_json, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, ev.EventID, ev.IterationID, ev.TaskID, ev.AttemptNo, ev.Kind, ev.Actor, ev.PayloadJSON, ev.CreatedAt)
	if err != nil {
		return false, fmt.Errorf("insert event %q: %w", ev.EventID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n == 0, nil
}

// AppendEvent records an event idempotently in its own transaction.
func (s *Store) AppendEvent(ctx context.Context, ev domain.Event) (bool, error) {
	var replayed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var txErr error
		replayed, txErr = s.AppendEventTx(ctx, tx, ev)
		return txErr
	})
	return replayed, err
}

// ListEvents returns events for an iteration ordered by seq ascending.
func (s *Store) ListEvents(ctx context.Context, iterationID string, afterSeq int64, limit int) ([]domain.Event, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT seq, event_id, iteration_id, task_id, attempt_no, kind, actor, payload_json, created_at
		FROM events
		WHERE iteration_id = ? AND seq > ?
		ORDER BY seq ASC
		LIMIT ?
	`, iterationID, afterSeq, limit)
	if err != nil {
		return nil, fmt.Errorf("list events: %w", err)
	}
	defer rows.Close()

	var out []domain.Event
	for rows.Next() {
		var ev domain.Event
		if err := rows.Scan(
			&ev.Seq, &ev.EventID, &ev.IterationID, &ev.TaskID, &ev.AttemptNo,
			&ev.Kind, &ev.Actor, &ev.PayloadJSON, &ev.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan event: %w", err)
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}

// LatestEventSeq returns the highest event seq recorded across all iterations, or 0 if empty.
func (s *Store) LatestEventSeq(ctx context.Context) (int64, error) {
	var seq int64
	if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM events`).Scan(&seq); err != nil {
		return 0, fmt.Errorf("latest event seq: %w", err)
	}
	return seq, nil
}

// ListEventsSince returns events across all iterations with seq > afterSeq ordered ascending.
func (s *Store) ListEventsSince(ctx context.Context, afterSeq int64, limit int) ([]domain.Event, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT seq, event_id, iteration_id, task_id, attempt_no, kind, actor, payload_json, created_at
		FROM events
		WHERE seq > ?
		ORDER BY seq ASC
		LIMIT ?
	`, afterSeq, limit)
	if err != nil {
		return nil, fmt.Errorf("list events since: %w", err)
	}
	defer rows.Close()

	var out []domain.Event
	for rows.Next() {
		var ev domain.Event
		if err := rows.Scan(
			&ev.Seq, &ev.EventID, &ev.IterationID, &ev.TaskID, &ev.AttemptNo,
			&ev.Kind, &ev.Actor, &ev.PayloadJSON, &ev.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan event: %w", err)
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}
