package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// RecordUsage appends a usage record idempotently by idempotency_key.
// Manager usage is stored with scope="manager" separately from worker/reviewer usage.
func (s *Store) RecordUsage(ctx context.Context, rec domain.UsageRecord) (replayed bool, err error) {
	if !rec.Scope.Valid() {
		return false, fmt.Errorf("%w: invalid usage scope %q", domain.ErrInvalidInput, rec.Scope)
	}
	if strings.TrimSpace(rec.DayKey) == "" {
		return false, fmt.Errorf("%w: day_key is required", domain.ErrInvalidInput)
	}
	if rec.InputTokens < 0 || rec.OutputTokens < 0 || rec.TotalTokens < 0 {
		return false, fmt.Errorf("%w: token counts must be non-negative", domain.ErrInvalidInput)
	}
	if rec.TotalTokens == 0 {
		rec.TotalTokens = rec.InputTokens + rec.OutputTokens
	}
	if rec.RecordedAt == 0 {
		rec.RecordedAt = s.NowMs()
	}

	var idem sql.NullString
	if rec.IdempotencyKey != "" {
		idem = sql.NullString{String: rec.IdempotencyKey, Valid: true}
	}

	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		res, txErr := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO usage_ledger (
				iteration_id, scope, task_id, attempt_no, session_id, day_key,
				input_tokens, output_tokens, total_tokens, idempotency_key, recorded_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			rec.IterationID, string(rec.Scope), rec.TaskID, rec.AttemptNo, rec.SessionID,
			rec.DayKey, rec.InputTokens, rec.OutputTokens, rec.TotalTokens, idem, rec.RecordedAt,
		)
		if txErr != nil {
			return fmt.Errorf("insert usage_ledger: %w", txErr)
		}
		n, txErr := res.RowsAffected()
		if txErr != nil {
			return txErr
		}
		replayed = n == 0
		return nil
	})
	return replayed, err
}

// SumDailyUsage returns the total tokens recorded for an iteration, scope, and day_key.
func (s *Store) SumDailyUsage(ctx context.Context, iterationID string, scope domain.UsageScope, dayKey string) (int64, error) {
	if !scope.Valid() {
		return 0, fmt.Errorf("%w: invalid usage scope %q", domain.ErrInvalidInput, scope)
	}
	var total int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(SUM(total_tokens), 0)
		FROM usage_ledger
		WHERE iteration_id = ? AND scope = ? AND day_key = ?
	`, iterationID, string(scope), dayKey).Scan(&total); err != nil {
		return 0, fmt.Errorf("sum daily usage: %w", err)
	}
	return total, nil
}
