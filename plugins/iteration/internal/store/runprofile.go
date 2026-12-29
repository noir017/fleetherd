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

type RunProfileRecord struct {
	IterationID     string `json:"iterationId"`
	PresetID        string `json:"presetId,omitempty"`
	SourcesJSON     string `json:"sourcesJson"`
	StopJSON        string `json:"stopJson"`
	RuntimeState    string `json:"runtimeState"`
	WaitReason      string `json:"waitReason,omitempty"`
	SleepingSince   int64  `json:"sleepingSince,omitempty"`
	LastEvaluatedAt int64  `json:"lastEvaluatedAt,omitempty"`
	UpdatedAt       int64  `json:"updatedAt"`
}

type CompletionSummaryRecord struct {
	ID                      int64  `json:"id"`
	IterationID             string `json:"iterationId"`
	Active                  bool   `json:"active"`
	StopReason              string `json:"stopReason"`
	StopDetail              string `json:"stopDetail,omitempty"`
	SucceededCount          int    `json:"succeededCount"`
	FailedCount             int    `json:"failedCount"`
	WaitingHumanCount       int    `json:"waitingHumanCount"`
	SkippedOrCancelledCount int    `json:"skippedOrCancelledCount"`
	TotalTasks              int    `json:"totalTasks"`
	TotalTokens             int64  `json:"totalTokens"`
	ManagerTokens           int64  `json:"managerTokens"`
	WorkerTokens            int64  `json:"workerTokens"`
	ReviewerTokens          int64  `json:"reviewerTokens"`
	UnknownTurnCount        int    `json:"unknownTurnCount"`
	OnNewTaskAfterStop      string `json:"onNewTaskAfterStop"`
	SummaryText             string `json:"summaryText"`
	PayloadJSON             string `json:"payloadJson"`
	PlanFingerprint         string `json:"-"` // of the plan that was found to be done; "" when nobody looked
	CompletedAt             int64  `json:"completedAt"`
}

type TotalUsageSummary struct {
	ManagerTokens    int64
	WorkerTokens     int64
	ReviewerTokens   int64
	TotalTokens      int64
	UnknownTurnCount int
}

func (s *Store) SaveRunProfile(ctx context.Context, rec RunProfileRecord) (RunProfileRecord, error) {
	iterID := strings.TrimSpace(rec.IterationID)
	if iterID == "" {
		return RunProfileRecord{}, fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(rec.SourcesJSON) == "" {
		rec.SourcesJSON = "{}"
	}
	if strings.TrimSpace(rec.StopJSON) == "" {
		rec.StopJSON = "{}"
	}
	if strings.TrimSpace(rec.RuntimeState) == "" {
		rec.RuntimeState = "idle"
	}
	now := s.NowMs()
	var saved RunProfileRecord
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := s.GetIterationTx(ctx, tx, iterID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_run_profiles (
				iteration_id, preset_id, sources_json, stop_json,
				runtime_state, wait_reason, sleeping_since, last_evaluated_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				preset_id = excluded.preset_id,
				sources_json = excluded.sources_json,
				stop_json = excluded.stop_json,
				updated_at = excluded.updated_at
		`,
			iterID,
			strings.TrimSpace(rec.PresetID),
			rec.SourcesJSON,
			rec.StopJSON,
			rec.RuntimeState,
			rec.WaitReason,
			rec.SleepingSince,
			rec.LastEvaluatedAt,
			now,
		); err != nil {
			return fmt.Errorf("upsert iteration_run_profiles: %w", err)
		}
		got, err := getRunProfileTx(ctx, tx, iterID)
		if err != nil {
			return err
		}
		saved = got
		return nil
	})
	return saved, err
}

func (s *Store) GetRunProfile(ctx context.Context, iterationID string) (RunProfileRecord, bool, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return RunProfileRecord{}, false, fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	var rec RunProfileRecord
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, preset_id, sources_json, stop_json,
		       runtime_state, wait_reason, sleeping_since, last_evaluated_at, updated_at
		FROM iteration_run_profiles
		WHERE iteration_id = ?
	`, iterID).Scan(
		&rec.IterationID,
		&rec.PresetID,
		&rec.SourcesJSON,
		&rec.StopJSON,
		&rec.RuntimeState,
		&rec.WaitReason,
		&rec.SleepingSince,
		&rec.LastEvaluatedAt,
		&rec.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return RunProfileRecord{}, false, nil
	}
	if err != nil {
		return RunProfileRecord{}, false, fmt.Errorf("get iteration_run_profiles: %w", err)
	}
	return rec, true, nil
}

func getRunProfileTx(ctx context.Context, tx *sql.Tx, iterID string) (RunProfileRecord, error) {
	var rec RunProfileRecord
	err := tx.QueryRowContext(ctx, `
		SELECT iteration_id, preset_id, sources_json, stop_json,
		       runtime_state, wait_reason, sleeping_since, last_evaluated_at, updated_at
		FROM iteration_run_profiles
		WHERE iteration_id = ?
	`, iterID).Scan(
		&rec.IterationID,
		&rec.PresetID,
		&rec.SourcesJSON,
		&rec.StopJSON,
		&rec.RuntimeState,
		&rec.WaitReason,
		&rec.SleepingSince,
		&rec.LastEvaluatedAt,
		&rec.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return RunProfileRecord{}, domain.ErrNotFound
	}
	if err != nil {
		return RunProfileRecord{}, fmt.Errorf("get iteration_run_profiles tx: %w", err)
	}
	return rec, nil
}

func (s *Store) UpdateRunProfileRuntimeState(
	ctx context.Context,
	iterationID string,
	runtimeState string,
	waitReason string,
	sleepingSince int64,
	evaluatedAt int64,
) error {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	now := s.NowMs()
	if evaluatedAt == 0 {
		evaluatedAt = now
	}
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := s.GetIterationTx(ctx, tx, iterID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_run_profiles (
				iteration_id, preset_id, sources_json, stop_json,
				runtime_state, wait_reason, sleeping_since, last_evaluated_at, updated_at
			) VALUES (?, '', '{}', '{}', ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				runtime_state = excluded.runtime_state,
				wait_reason = excluded.wait_reason,
				sleeping_since = excluded.sleeping_since,
				last_evaluated_at = excluded.last_evaluated_at,
				updated_at = excluded.updated_at
		`, iterID, runtimeState, waitReason, sleepingSince, evaluatedAt, now)
		if err != nil {
			return fmt.Errorf("update iteration_run_profiles runtime state: %w", err)
		}
		return nil
	})
}

// SaveCompletionSummaryAndComplete atomically transitions a running iteration to completed
// and persists its completion summary. If the iteration is already completed, it returns
// the existing active completion summary with alreadyCompleted=true and zero duplicate writes.
func (s *Store) SaveCompletionSummaryAndComplete(
	ctx context.Context,
	rec CompletionSummaryRecord,
	actor string,
) (CompletionSummaryRecord, bool, error) {
	iterID := strings.TrimSpace(rec.IterationID)
	if iterID == "" {
		return CompletionSummaryRecord{}, false, fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(actor) == "" {
		actor = "plugin:iteration"
	}
	now := rec.CompletedAt
	if now == 0 {
		now = s.NowMs()
		rec.CompletedAt = now
	}
	if strings.TrimSpace(rec.PayloadJSON) == "" {
		rec.PayloadJSON = "{}"
	}
	var out CompletionSummaryRecord
	var alreadyCompleted bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		it, err := s.GetIterationTx(ctx, tx, iterID)
		if err != nil {
			return err
		}
		if it.Status == domain.IterationCompleted {
			existing, ok, err := getActiveCompletionSummaryTx(ctx, tx, iterID)
			if err != nil {
				return err
			}
			if ok {
				out = existing
				alreadyCompleted = true
				return nil
			}
		}
		if it.Status != domain.IterationRunning {
			return fmt.Errorf("%w: cannot complete iteration %s in status %s", domain.ErrInvalidInput, iterID, it.Status)
		}
		// A task that came while the summary was being made would be left in a finished iteration.
		if rec.PlanFingerprint != "" && it.PlanFingerprint != rec.PlanFingerprint {
			return fmt.Errorf("%w: iteration %s has changed since it was found to be done", domain.ErrVersionConflict, iterID)
		}

		res, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET status = ?, version = version + 1, updated_at = ?
			WHERE id = ? AND version = ?
		`, string(domain.IterationCompleted), now, iterID, it.Version)
		if err != nil {
			return fmt.Errorf("transition iteration to completed: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return domain.ErrVersionConflict
		}

		if _, err := tx.ExecContext(ctx, `
			UPDATE iteration_completion_summaries SET active = 0 WHERE iteration_id = ? AND active = 1
		`, iterID); err != nil {
			return fmt.Errorf("deactivate prior completion summaries: %w", err)
		}

		ins, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_completion_summaries (
				iteration_id, active, stop_reason, stop_detail,
				succeeded_count, failed_count, waiting_human_count, skipped_or_cancelled_count,
				total_tasks, total_tokens, manager_tokens, worker_tokens, reviewer_tokens,
				unknown_turn_count, on_new_task_after_stop, summary_text, payload_json, completed_at, card_state
			) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'owed')
		`,
			iterID,
			rec.StopReason,
			rec.StopDetail,
			rec.SucceededCount,
			rec.FailedCount,
			rec.WaitingHumanCount,
			rec.SkippedOrCancelledCount,
			rec.TotalTasks,
			rec.TotalTokens,
			rec.ManagerTokens,
			rec.WorkerTokens,
			rec.ReviewerTokens,
			rec.UnknownTurnCount,
			rec.OnNewTaskAfterStop,
			rec.SummaryText,
			rec.PayloadJSON,
			now,
		)
		if err != nil {
			return fmt.Errorf("insert completion summary: %w", err)
		}
		rec.ID, _ = ins.LastInsertId()
		rec.Active = true

		if _, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_run_profiles (
				iteration_id, preset_id, sources_json, stop_json,
				runtime_state, wait_reason, sleeping_since, last_evaluated_at, updated_at
			) VALUES (?, '', '{}', '{}', 'completed', ?, 0, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				runtime_state = 'completed',
				wait_reason = excluded.wait_reason,
				sleeping_since = 0,
				last_evaluated_at = excluded.last_evaluated_at,
				updated_at = excluded.updated_at
		`, iterID, rec.StopReason, now, now); err != nil {
			return fmt.Errorf("update profile runtime_state completed: %w", err)
		}

		payload, _ := json.Marshal(map[string]any{
			"stopReason":        rec.StopReason,
			"stopDetail":        rec.StopDetail,
			"succeededCount":    rec.SucceededCount,
			"failedCount":       rec.FailedCount,
			"waitingHumanCount": rec.WaitingHumanCount,
			"totalTasks":        rec.TotalTasks,
			"totalTokens":       rec.TotalTokens,
			"summaryText":       rec.SummaryText,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("ev-complete:%s:%d:%d", iterID, rec.ID, now),
			IterationID: iterID,
			Kind:        "iteration.completed",
			Actor:       actor,
			PayloadJSON: string(payload),
			CreatedAt:   now,
		}); err != nil {
			return err
		}
		out = rec
		return nil
	})
	return out, alreadyCompleted, err
}

// SaveWrapUpSummary persists a non-terminal wrap-up/morning report (e.g. time window ended or
// stuck waiting on human) without transitioning the iteration to completed. Deduplicates by
// reportKey stored in payload_json so repeated Evaluate passes do not insert or notify twice.
func (s *Store) SaveWrapUpSummary(
	ctx context.Context,
	rec CompletionSummaryRecord,
	reportKey string,
) (CompletionSummaryRecord, bool, error) {
	iterID := strings.TrimSpace(rec.IterationID)
	if iterID == "" {
		return CompletionSummaryRecord{}, false, fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	now := rec.CompletedAt
	if now == 0 {
		now = s.NowMs()
		rec.CompletedAt = now
	}
	if strings.TrimSpace(rec.PayloadJSON) == "" {
		rec.PayloadJSON = "{}"
	}
	var out CompletionSummaryRecord
	var alreadyRecorded bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if existing, ok, err := getActiveCompletionSummaryTx(ctx, tx, iterID); err != nil {
			return err
		} else if ok && reportKey != "" {
			var meta struct {
				ReportKey string `json:"reportKey"`
			}
			if json.Unmarshal([]byte(existing.PayloadJSON), &meta) == nil && meta.ReportKey == reportKey {
				out = existing
				alreadyRecorded = true
				return nil
			}
		}
		card, err := reportCardDueTx(ctx, tx, iterID, rec.StopReason)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE iteration_completion_summaries SET active = 0 WHERE iteration_id = ? AND active = 1
		`, iterID); err != nil {
			return fmt.Errorf("deactivate prior wrap-up summaries: %w", err)
		}
		ins, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_completion_summaries (
				iteration_id, active, stop_reason, stop_detail,
				succeeded_count, failed_count, waiting_human_count, skipped_or_cancelled_count,
				total_tasks, total_tokens, manager_tokens, worker_tokens, reviewer_tokens,
				unknown_turn_count, on_new_task_after_stop, summary_text, payload_json, completed_at, card_state
			) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			iterID,
			rec.StopReason,
			rec.StopDetail,
			rec.SucceededCount,
			rec.FailedCount,
			rec.WaitingHumanCount,
			rec.SkippedOrCancelledCount,
			rec.TotalTasks,
			rec.TotalTokens,
			rec.ManagerTokens,
			rec.WorkerTokens,
			rec.ReviewerTokens,
			rec.UnknownTurnCount,
			rec.OnNewTaskAfterStop,
			rec.SummaryText,
			rec.PayloadJSON,
			now,
			card,
		)
		if err != nil {
			return fmt.Errorf("insert wrap-up summary: %w", err)
		}
		rec.ID, _ = ins.LastInsertId()
		rec.Active = true
		out = rec
		return nil
	})
	return out, alreadyRecorded, err
}

func (s *Store) GetActiveCompletionSummary(ctx context.Context, iterationID string) (CompletionSummaryRecord, bool, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return CompletionSummaryRecord{}, false, fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	var rec CompletionSummaryRecord
	var activeInt int
	err := s.db.QueryRowContext(ctx, `
		SELECT id, iteration_id, active, stop_reason, stop_detail,
		       succeeded_count, failed_count, waiting_human_count, skipped_or_cancelled_count,
		       total_tasks, total_tokens, manager_tokens, worker_tokens, reviewer_tokens,
		       unknown_turn_count, on_new_task_after_stop, summary_text, payload_json, completed_at
		FROM iteration_completion_summaries
		WHERE iteration_id = ? AND active = 1
		ORDER BY completed_at DESC, id DESC
		LIMIT 1
	`, iterID).Scan(
		&rec.ID, &rec.IterationID, &activeInt, &rec.StopReason, &rec.StopDetail,
		&rec.SucceededCount, &rec.FailedCount, &rec.WaitingHumanCount, &rec.SkippedOrCancelledCount,
		&rec.TotalTasks, &rec.TotalTokens, &rec.ManagerTokens, &rec.WorkerTokens, &rec.ReviewerTokens,
		&rec.UnknownTurnCount, &rec.OnNewTaskAfterStop, &rec.SummaryText, &rec.PayloadJSON, &rec.CompletedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return CompletionSummaryRecord{}, false, nil
	}
	if err != nil {
		return CompletionSummaryRecord{}, false, fmt.Errorf("get active completion summary: %w", err)
	}
	rec.Active = activeInt != 0
	return rec, true, nil
}

func getActiveCompletionSummaryTx(ctx context.Context, tx *sql.Tx, iterID string) (CompletionSummaryRecord, bool, error) {
	var rec CompletionSummaryRecord
	var activeInt int
	err := tx.QueryRowContext(ctx, `
		SELECT id, iteration_id, active, stop_reason, stop_detail,
		       succeeded_count, failed_count, waiting_human_count, skipped_or_cancelled_count,
		       total_tasks, total_tokens, manager_tokens, worker_tokens, reviewer_tokens,
		       unknown_turn_count, on_new_task_after_stop, summary_text, payload_json, completed_at
		FROM iteration_completion_summaries
		WHERE iteration_id = ? AND active = 1
		ORDER BY completed_at DESC, id DESC
		LIMIT 1
	`, iterID).Scan(
		&rec.ID, &rec.IterationID, &activeInt, &rec.StopReason, &rec.StopDetail,
		&rec.SucceededCount, &rec.FailedCount, &rec.WaitingHumanCount, &rec.SkippedOrCancelledCount,
		&rec.TotalTasks, &rec.TotalTokens, &rec.ManagerTokens, &rec.WorkerTokens, &rec.ReviewerTokens,
		&rec.UnknownTurnCount, &rec.OnNewTaskAfterStop, &rec.SummaryText, &rec.PayloadJSON, &rec.CompletedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return CompletionSummaryRecord{}, false, nil
	}
	if err != nil {
		return CompletionSummaryRecord{}, false, fmt.Errorf("get active completion summary tx: %w", err)
	}
	rec.Active = activeInt != 0
	return rec, true, nil
}

func (s *Store) ListCompletionSummaries(ctx context.Context, iterationID string) ([]CompletionSummaryRecord, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, active, stop_reason, stop_detail,
		       succeeded_count, failed_count, waiting_human_count, skipped_or_cancelled_count,
		       total_tasks, total_tokens, manager_tokens, worker_tokens, reviewer_tokens,
		       unknown_turn_count, on_new_task_after_stop, summary_text, payload_json, completed_at
		FROM iteration_completion_summaries
		WHERE iteration_id = ?
		ORDER BY completed_at DESC, id DESC
	`, iterID)
	if err != nil {
		return nil, fmt.Errorf("list completion summaries: %w", err)
	}
	defer rows.Close()
	var list []CompletionSummaryRecord
	for rows.Next() {
		var rec CompletionSummaryRecord
		var activeInt int
		if err := rows.Scan(
			&rec.ID, &rec.IterationID, &activeInt, &rec.StopReason, &rec.StopDetail,
			&rec.SucceededCount, &rec.FailedCount, &rec.WaitingHumanCount, &rec.SkippedOrCancelledCount,
			&rec.TotalTasks, &rec.TotalTokens, &rec.ManagerTokens, &rec.WorkerTokens, &rec.ReviewerTokens,
			&rec.UnknownTurnCount, &rec.OnNewTaskAfterStop, &rec.SummaryText, &rec.PayloadJSON, &rec.CompletedAt,
		); err != nil {
			return nil, fmt.Errorf("scan completion summary: %w", err)
		}
		rec.Active = activeInt != 0
		list = append(list, rec)
	}
	return list, rows.Err()
}

// ReopenCompletedIteration atomically transitions a completed iteration back to running
// and marks its previous active completion summary inactive (preserving history).
func (s *Store) ReopenCompletedIteration(ctx context.Context, iterationID, actor, reason string) (domain.Iteration, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return domain.Iteration{}, fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(actor) == "" {
		actor = "plugin:iteration"
	}
	var updated domain.Iteration
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var err error
		updated, err = s.ReopenCompletedIterationTx(ctx, tx, iterID, actor, reason)
		return err
	})
	return updated, err
}

// ReopenCompletedIterationTx does so inside tx. One that is running already is left as it is.
func (s *Store) ReopenCompletedIterationTx(ctx context.Context, tx *sql.Tx, iterID, actor, reason string) (domain.Iteration, error) {
	now := s.NowMs()
	it, err := s.GetIterationTx(ctx, tx, iterID)
	if err != nil {
		return domain.Iteration{}, err
	}
	if it.Status == domain.IterationRunning {
		return it, nil
	}
	if it.Status != domain.IterationCompleted {
		return domain.Iteration{}, fmt.Errorf("%w: cannot reopen iteration %s in status %s", domain.ErrInvalidInput, iterID, it.Status)
	}
	res, err := tx.ExecContext(ctx, `
		UPDATE iterations
		SET status = ?, version = version + 1, updated_at = ?
		WHERE id = ? AND version = ?
	`, string(domain.IterationRunning), now, iterID, it.Version)
	if err != nil {
		return domain.Iteration{}, fmt.Errorf("reopen iteration: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return domain.Iteration{}, err
	}
	if n == 0 {
		return domain.Iteration{}, domain.ErrVersionConflict
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE iteration_completion_summaries SET active = 0 WHERE iteration_id = ? AND active = 1
	`, iterID); err != nil {
		return domain.Iteration{}, fmt.Errorf("deactivate completion summary on reopen: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE iteration_run_profiles
		SET runtime_state = 'active', wait_reason = '', sleeping_since = 0, last_evaluated_at = ?, updated_at = ?
		WHERE iteration_id = ?
	`, now, now, iterID); err != nil {
		return domain.Iteration{}, fmt.Errorf("update profile on reopen: %w", err)
	}
	payload, _ := json.Marshal(map[string]any{"reason": reason})
	if _, err := s.AppendEventTx(ctx, tx, domain.Event{
		EventID:     fmt.Sprintf("ev-reopen:%s:%d", iterID, now),
		IterationID: iterID,
		Kind:        "runprofile.reopened_on_new_task",
		Actor:       actor,
		PayloadJSON: string(payload),
		CreatedAt:   now,
	}); err != nil {
		return domain.Iteration{}, err
	}
	return s.GetIterationTx(ctx, tx, iterID)
}

// SummarizeTotalUsage sums cumulative token usage across all days for an iteration by scope,
// plus the count of turns with unknown usage reports.
func (s *Store) SummarizeTotalUsage(ctx context.Context, iterationID string) (TotalUsageSummary, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return TotalUsageSummary{}, fmt.Errorf("%w: iteration_id is required", domain.ErrInvalidInput)
	}
	var out TotalUsageSummary
	rows, err := s.db.QueryContext(ctx, `
		SELECT scope, COALESCE(SUM(total_tokens), 0)
		FROM usage_ledger
		WHERE iteration_id = ?
		GROUP BY scope
	`, iterID)
	if err != nil {
		return TotalUsageSummary{}, fmt.Errorf("summarize total usage_ledger: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var scope string
		var total int64
		if err := rows.Scan(&scope, &total); err != nil {
			return TotalUsageSummary{}, err
		}
		switch domain.UsageScope(scope) {
		case domain.UsageScopeManager:
			out.ManagerTokens += total
		case domain.UsageScopeWorker:
			out.WorkerTokens += total
		case domain.UsageScopeReviewer:
			out.ReviewerTokens += total
		}
		out.TotalTokens += total
	}
	if err := rows.Err(); err != nil {
		return TotalUsageSummary{}, err
	}

	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM usage_turn_reports
		WHERE iteration_id = ? AND usage_status = 'unknown'
	`, iterID).Scan(&out.UnknownTurnCount); err != nil {
		return TotalUsageSummary{}, fmt.Errorf("count unknown usage turns: %w", err)
	}
	return out, nil
}
