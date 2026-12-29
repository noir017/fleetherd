package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

const (
	reportCardNone = "none"
	reportCardOwed = "owed"
	reportCardSent = "sent"
)

// reportCardDueTx decides about a stop that is being recorded. The person is told of it when it is for another reason
// than the last one they were told of, or when agents have worked since; what they did themselves is no news to them.
func reportCardDueTx(ctx context.Context, tx *sql.Tx, iterationID, stopReason string) (string, error) {
	var told string
	var at int64
	err := tx.QueryRowContext(ctx, `
		SELECT stop_reason, completed_at FROM iteration_completion_summaries
		WHERE iteration_id = ? AND card_state = ? ORDER BY id DESC LIMIT 1
	`, iterationID, reportCardSent).Scan(&told, &at)
	if errors.Is(err, sql.ErrNoRows) || err == nil && told != stopReason {
		return reportCardOwed, nil
	}
	if err != nil {
		return "", fmt.Errorf("last report card: %w", err)
	}
	var worked bool
	if err := tx.QueryRowContext(ctx, `
		SELECT EXISTS (SELECT 1 FROM task_attempts WHERE iteration_id = ? AND started_at > ?)
	`, iterationID, at).Scan(&worked); err != nil {
		return "", fmt.Errorf("work since the last report card: %w", err)
	}
	if worked {
		return reportCardOwed, nil
	}
	return reportCardNone, nil
}

// ListStopsSince returns the latest stop of every iteration that came after sinceMs and that no work has followed.
func (s *Store) ListStopsSince(ctx context.Context, sinceMs int64) ([]CompletionSummaryRecord, error) {
	return s.listStops(ctx, `
		SELECT iteration_id FROM iteration_completion_summaries s
		WHERE active = 1 AND completed_at > ? AND NOT EXISTS (
			SELECT 1 FROM task_attempts a WHERE a.iteration_id = s.iteration_id AND a.started_at > s.completed_at)
	`, sinceMs)
}

// SetStopUsage puts the usage of a stop right. A card that has told the old figures is owed again.
func (s *Store) SetStopUsage(ctx context.Context, rec CompletionSummaryRecord) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE iteration_completion_summaries
		SET total_tokens = ?, manager_tokens = ?, worker_tokens = ?, reviewer_tokens = ?, unknown_turn_count = ?,
		    summary_text = ?, payload_json = ?, card_state = CASE card_state WHEN ? THEN ? ELSE card_state END
		WHERE id = ?
	`, rec.TotalTokens, rec.ManagerTokens, rec.WorkerTokens, rec.ReviewerTokens, rec.UnknownTurnCount,
		rec.SummaryText, rec.PayloadJSON, reportCardSent, reportCardOwed, rec.ID)
	return err
}

// OweReportCardAgain has the card about the latest stop posted once more, if there is one: what it says has changed.
func (s *Store) OweReportCardAgain(ctx context.Context, iterationID string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE iteration_completion_summaries SET card_state = ? WHERE iteration_id = ? AND active = 1 AND card_state = ?`,
		reportCardOwed, iterationID, reportCardSent)
	return err
}

// ListOwedReportCards returns the stops the person has not been told of. One that is no longer the latest is not listed.
func (s *Store) ListOwedReportCards(ctx context.Context) ([]CompletionSummaryRecord, error) {
	return s.listStops(ctx, `SELECT iteration_id FROM iteration_completion_summaries WHERE active = 1 AND card_state = ? ORDER BY id`, reportCardOwed)
}

func (s *Store) listStops(ctx context.Context, iterationIDs string, arg any) ([]CompletionSummaryRecord, error) {
	rows, err := s.db.QueryContext(ctx, iterationIDs, arg)
	if err != nil {
		return nil, fmt.Errorf("list stops: %w", err)
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return nil, err
	}
	out := make([]CompletionSummaryRecord, 0, len(ids))
	for _, id := range ids {
		rec, ok, err := s.GetActiveCompletionSummary(ctx, id)
		if err != nil {
			return nil, err
		}
		if ok {
			out = append(out, rec)
		}
	}
	return out, nil
}

// MarkReportCardSent records that the card about this stop is in the topic.
func (s *Store) MarkReportCardSent(ctx context.Context, summaryID int64) error {
	_, err := s.db.ExecContext(ctx, `UPDATE iteration_completion_summaries SET card_state = ? WHERE id = ?`, reportCardSent, summaryID)
	return err
}

// PluginSetting returns what was last saved under key, or "".
func (s *Store) PluginSetting(ctx context.Context, key string) (string, error) {
	var value string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM plugin_settings WHERE key = ?`, key).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return value, err
}

// SetPluginSetting saves value under key.
func (s *Store) SetPluginSetting(ctx context.Context, key, value string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO plugin_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
	`, key, value)
	return err
}
