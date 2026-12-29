package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// RunLimitsRecord stores persisted I31/I32 run-limit settings and latest block state for an iteration.
type RunLimitsRecord struct {
	IterationID             string  `json:"iterationId"`
	Timezone                string  `json:"timezone"`
	WindowsJSON             string  `json:"windowsJson"`
	DeadlineAt              int64   `json:"deadlineAt"`
	MaxTasks                int     `json:"maxTasks"`
	ReviewerDailyTokenLimit int64   `json:"reviewerDailyTokenLimit"`
	MinQuotaRemaining       float64 `json:"minQuotaRemaining"`
	AgentMinQuotaJSON       string  `json:"agentMinQuotaJson"`
	NextRunnableAt          int64   `json:"nextRunnableAt"`
	LastBlockCode           string  `json:"lastBlockCode"`
	LastBlockReason         string  `json:"lastBlockReason"`
	UpdatedAt               int64   `json:"updatedAt"`
}

// TurnUsageReport captures one turn's reported or missing token usage for idempotent accounting.
type TurnUsageReport struct {
	IterationID      string
	Scope            domain.UsageScope
	TaskID           string
	AttemptNo        int
	TopicID          string
	TurnID           string
	AgentID          string
	DayKey           string
	UsageStatus      string // "known" | "partial" | "unknown"
	InputTokens      int64
	OutputTokens     int64
	CacheReadTokens  int64
	CacheWriteTokens int64
	TotalTokens      int64
	TokensShort      bool
	IdempotencyKey   string
	RecordedAt       int64
}

// ScopeDailyUsage holds aggregated token counts and turn-level completeness for one scope and day.
type ScopeDailyUsage struct {
	Scope             domain.UsageScope `json:"scope"`
	InputTokens       int64             `json:"inputTokens"`
	OutputTokens      int64             `json:"outputTokens"`
	TotalTokens       int64             `json:"totalTokens"`
	ReportedTurns     int               `json:"reportedTurns"`
	UnknownUsageTurns int               `json:"unknownUsageTurns"`
	PartialUsageTurns int               `json:"partialUsageTurns"`
}

// TopicUsageTarget identifies which iteration and usage scope a managed topic belongs to.
type TopicUsageTarget struct {
	IterationID string
	Scope       domain.UsageScope
	TaskID      string
	AttemptNo   int
	AgentID     string
}

// SaveRunLimits upserts iteration_run_limits and optionally updates the iteration's daily token limits atomically.
func (s *Store) SaveRunLimits(
	ctx context.Context,
	rec RunLimitsRecord,
	managerDailyLimit int64,
	workerDailyLimit int64,
	updateTokenLimits bool,
) (RunLimitsRecord, error) {
	if strings.TrimSpace(rec.IterationID) == "" {
		return RunLimitsRecord{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if rec.Timezone == "" {
		rec.Timezone = "UTC"
	}
	if rec.WindowsJSON == "" {
		rec.WindowsJSON = "[]"
	}
	if rec.AgentMinQuotaJSON == "" {
		rec.AgentMinQuotaJSON = "{}"
	}
	if rec.DeadlineAt < 0 || rec.MaxTasks < 0 || rec.ReviewerDailyTokenLimit < 0 {
		return RunLimitsRecord{}, fmt.Errorf("%w: limits must be non-negative", domain.ErrInvalidInput)
	}
	if rec.MinQuotaRemaining < 0 || rec.MinQuotaRemaining > 1 {
		return RunLimitsRecord{}, fmt.Errorf("%w: minQuotaRemaining must be within [0, 1]", domain.ErrInvalidInput)
	}
	if updateTokenLimits && (managerDailyLimit < 0 || workerDailyLimit < 0) {
		return RunLimitsRecord{}, fmt.Errorf("%w: daily token limits must be non-negative", domain.ErrInvalidInput)
	}

	now := s.NowMs()
	rec.UpdatedAt = now

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getIterationTx(ctx, tx, rec.IterationID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_run_limits (
				iteration_id, timezone, windows_json, deadline_at, max_tasks,
				reviewer_daily_token_limit, min_quota_remaining, agent_min_quota_json,
				next_runnable_at, last_block_code, last_block_reason, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				timezone = excluded.timezone,
				windows_json = excluded.windows_json,
				deadline_at = excluded.deadline_at,
				max_tasks = excluded.max_tasks,
				reviewer_daily_token_limit = excluded.reviewer_daily_token_limit,
				min_quota_remaining = excluded.min_quota_remaining,
				agent_min_quota_json = excluded.agent_min_quota_json,
				updated_at = excluded.updated_at
		`,
			rec.IterationID, rec.Timezone, rec.WindowsJSON, rec.DeadlineAt, rec.MaxTasks,
			rec.ReviewerDailyTokenLimit, rec.MinQuotaRemaining, rec.AgentMinQuotaJSON,
			rec.NextRunnableAt, rec.LastBlockCode, rec.LastBlockReason, rec.UpdatedAt,
		); err != nil {
			return fmt.Errorf("upsert iteration_run_limits: %w", err)
		}
		if updateTokenLimits {
			if _, err := tx.ExecContext(ctx, `
				UPDATE iterations
				SET manager_daily_token_limit = ?, worker_daily_token_limit = ?, updated_at = ?
				WHERE id = ?
			`, managerDailyLimit, workerDailyLimit, now, rec.IterationID); err != nil {
				return fmt.Errorf("update iteration token limits: %w", err)
			}
		}
		return nil
	})
	if err != nil {
		return RunLimitsRecord{}, err
	}
	got, _, err := s.GetRunLimits(ctx, rec.IterationID)
	return got, err
}

// GetRunLimits returns the persisted run limits for an iteration if configured.
func (s *Store) GetRunLimits(ctx context.Context, iterationID string) (RunLimitsRecord, bool, error) {
	var rec RunLimitsRecord
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, timezone, windows_json, deadline_at, max_tasks,
		       reviewer_daily_token_limit, min_quota_remaining, agent_min_quota_json,
		       next_runnable_at, last_block_code, last_block_reason, updated_at
		FROM iteration_run_limits
		WHERE iteration_id = ?
	`, iterationID).Scan(
		&rec.IterationID, &rec.Timezone, &rec.WindowsJSON, &rec.DeadlineAt, &rec.MaxTasks,
		&rec.ReviewerDailyTokenLimit, &rec.MinQuotaRemaining, &rec.AgentMinQuotaJSON,
		&rec.NextRunnableAt, &rec.LastBlockCode, &rec.LastBlockReason, &rec.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return RunLimitsRecord{
			IterationID:       iterationID,
			Timezone:          "UTC",
			WindowsJSON:       "[]",
			AgentMinQuotaJSON: "{}",
		}, false, nil
	}
	if err != nil {
		return RunLimitsRecord{}, false, fmt.Errorf("select iteration_run_limits: %w", err)
	}
	return rec, true, nil
}

// UpdateRunLimitsBlockState records the latest limit block status and next runnable timestamp.
func (s *Store) UpdateRunLimitsBlockState(ctx context.Context, iterationID string, nextRunnableAt int64, blockCode, blockReason string) error {
	now := s.NowMs()
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_run_limits (
				iteration_id, next_runnable_at, last_block_code, last_block_reason, updated_at
			) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				next_runnable_at = excluded.next_runnable_at,
				last_block_code = excluded.last_block_code,
				last_block_reason = excluded.last_block_reason,
				updated_at = excluded.updated_at
		`, iterationID, nextRunnableAt, blockCode, blockReason, now); err != nil {
			return fmt.Errorf("update run limits block state: %w", err)
		}
		return nil
	})
}

// ListRunningIterationIDs returns IDs of all iterations currently in "running" status.
func (s *Store) ListRunningIterationIDs(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id FROM iterations WHERE status = 'running' ORDER BY id ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("list running iterations: %w", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// CountIterationUsedTasks counts distinct tasks that are either in-flight or have completed
// execution (running, verifying, pending_accept, accepted, or holding an active dispatch claim).
func (s *Store) CountIterationUsedTasks(ctx context.Context, iterationID string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(DISTINCT t.id)
		FROM tasks t
		WHERE t.iteration_id = ?
		  AND (
		      t.status IN ('running', 'verifying', 'pending_accept', 'accepted')
		      OR EXISTS (
		          SELECT 1 FROM dispatch_claims c
		          WHERE c.iteration_id = t.iteration_id
		            AND c.task_id = t.id
		            AND c.state IN ('claimed', 'dispatched')
		      )
		  )
	`, iterationID).Scan(&count)
	if err != nil {
		return 0, fmt.Errorf("count iteration used tasks: %w", err)
	}
	return count, nil
}

// RecordTurnUsage records a turn's token usage (or explicitly unknown usage) idempotently.
// When UsageStatus is "known" or "partial", it also inserts into usage_ledger under the same
// idempotency_key so no turn is ever double-counted. Unknown usage is never treated as 0 tokens.
func (s *Store) RecordTurnUsage(ctx context.Context, rep TurnUsageReport) (replayed bool, err error) {
	if strings.TrimSpace(rep.IterationID) == "" {
		return false, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if !rep.Scope.Valid() {
		return false, fmt.Errorf("%w: invalid usage scope %q", domain.ErrInvalidInput, rep.Scope)
	}
	if strings.TrimSpace(rep.DayKey) == "" {
		return false, fmt.Errorf("%w: dayKey is required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(rep.IdempotencyKey) == "" {
		return false, fmt.Errorf("%w: idempotencyKey is required", domain.ErrInvalidInput)
	}
	switch rep.UsageStatus {
	case "known", "partial", "unknown":
	default:
		return false, fmt.Errorf("%w: invalid usageStatus %q", domain.ErrInvalidInput, rep.UsageStatus)
	}
	if rep.InputTokens < 0 || rep.OutputTokens < 0 || rep.CacheReadTokens < 0 || rep.CacheWriteTokens < 0 || rep.TotalTokens < 0 {
		return false, fmt.Errorf("%w: token counts must be non-negative", domain.ErrInvalidInput)
	}
	if rep.UsageStatus != "unknown" && rep.TotalTokens == 0 {
		rep.TotalTokens = rep.InputTokens + rep.OutputTokens + rep.CacheReadTokens + rep.CacheWriteTokens
	}
	if rep.RecordedAt == 0 {
		rep.RecordedAt = s.NowMs()
	}

	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		res, txErr := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO usage_turn_reports (
				iteration_id, scope, task_id, attempt_no, topic_id, turn_id, agent_id,
				day_key, usage_status, input_tokens, output_tokens, cache_read_tokens,
				cache_write_tokens, total_tokens, tokens_short, idempotency_key, recorded_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			rep.IterationID, string(rep.Scope), rep.TaskID, rep.AttemptNo, rep.TopicID, rep.TurnID, rep.AgentID,
			rep.DayKey, rep.UsageStatus, rep.InputTokens, rep.OutputTokens, rep.CacheReadTokens,
			rep.CacheWriteTokens, rep.TotalTokens, boolToInt(rep.TokensShort), rep.IdempotencyKey, rep.RecordedAt,
		)
		if txErr != nil {
			return fmt.Errorf("insert usage_turn_reports: %w", txErr)
		}
		n, txErr := res.RowsAffected()
		if txErr != nil {
			return txErr
		}
		if n == 0 {
			replayed = true
			return nil
		}
		if rep.UsageStatus != "unknown" {
			if _, txErr = tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO usage_ledger (
					iteration_id, scope, task_id, attempt_no, session_id, day_key,
					input_tokens, output_tokens, total_tokens, idempotency_key, recorded_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
				rep.IterationID, string(rep.Scope), rep.TaskID, rep.AttemptNo, rep.TopicID,
				rep.DayKey, rep.InputTokens, rep.OutputTokens, rep.TotalTokens, rep.IdempotencyKey, rep.RecordedAt,
			); txErr != nil {
				return fmt.Errorf("insert usage_ledger from turn report: %w", txErr)
			}
		}
		return nil
	})
	return replayed, err
}

// SummarizeDailyUsage returns per-scope daily token sums (from usage_ledger) combined with
// turn-level completeness counters (from usage_turn_reports).
func (s *Store) SummarizeDailyUsage(ctx context.Context, iterationID, dayKey string) (map[domain.UsageScope]ScopeDailyUsage, error) {
	out := map[domain.UsageScope]ScopeDailyUsage{
		domain.UsageScopeManager:  {Scope: domain.UsageScopeManager},
		domain.UsageScopeWorker:   {Scope: domain.UsageScopeWorker},
		domain.UsageScopeReviewer: {Scope: domain.UsageScopeReviewer},
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT scope,
		       COALESCE(SUM(input_tokens), 0),
		       COALESCE(SUM(output_tokens), 0),
		       COALESCE(SUM(total_tokens), 0)
		FROM usage_ledger
		WHERE iteration_id = ? AND day_key = ?
		GROUP BY scope
	`, iterationID, dayKey)
	if err != nil {
		return nil, fmt.Errorf("summarize usage_ledger: %w", err)
	}
	for rows.Next() {
		var scopeStr string
		var inTok, outTok, totTok int64
		if scanErr := rows.Scan(&scopeStr, &inTok, &outTok, &totTok); scanErr != nil {
			_ = rows.Close()
			return nil, scanErr
		}
		sc := domain.UsageScope(scopeStr)
		entry := out[sc]
		entry.Scope = sc
		entry.InputTokens = inTok
		entry.OutputTokens = outTok
		entry.TotalTokens = totTok
		out[sc] = entry
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	repRows, err := s.db.QueryContext(ctx, `
		SELECT scope,
		       SUM(CASE WHEN usage_status IN ('known', 'partial') THEN 1 ELSE 0 END),
		       SUM(CASE WHEN usage_status = 'unknown' THEN 1 ELSE 0 END),
		       SUM(CASE WHEN usage_status = 'partial' THEN 1 ELSE 0 END)
		FROM usage_turn_reports
		WHERE iteration_id = ? AND day_key = ?
		GROUP BY scope
	`, iterationID, dayKey)
	if err != nil {
		return nil, fmt.Errorf("summarize usage_turn_reports: %w", err)
	}
	defer repRows.Close()
	for repRows.Next() {
		var scopeStr string
		var reported, unknown, partial int
		if scanErr := repRows.Scan(&scopeStr, &reported, &unknown, &partial); scanErr != nil {
			return nil, scanErr
		}
		sc := domain.UsageScope(scopeStr)
		entry := out[sc]
		entry.Scope = sc
		entry.ReportedTurns = reported
		entry.UnknownUsageTurns = unknown
		entry.PartialUsageTurns = partial
		out[sc] = entry
	}
	return out, repRows.Err()
}

// BindUsageTopic associates a managed topic ID (e.g. a manager/primary topic) with an iteration and usage scope.
func (s *Store) BindUsageTopic(ctx context.Context, topicID, iterationID string, scope domain.UsageScope) error {
	topicID = strings.TrimSpace(topicID)
	iterationID = strings.TrimSpace(iterationID)
	if topicID == "" || iterationID == "" || !scope.Valid() {
		return fmt.Errorf("%w: topicId, iterationId, and valid scope are required", domain.ErrInvalidInput)
	}
	now := s.NowMs()
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getIterationTx(ctx, tx, iterationID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_usage_topics (topic_id, iteration_id, scope, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(topic_id) DO UPDATE SET
				iteration_id = excluded.iteration_id,
				scope = excluded.scope,
				updated_at = excluded.updated_at
		`, topicID, iterationID, string(scope), now)
		if err != nil {
			return fmt.Errorf("upsert iteration_usage_topics: %w", err)
		}
		return nil
	})
}

// ResolveTopicUsageTarget resolves a gateway topicId to its iteration and usage scope
// by checking worker attempt sessions, reviewer verification runs, explicit topic bindings,
// and iteration dispatch parent topics (treated as manager scope).
func (s *Store) ResolveTopicUsageTarget(ctx context.Context, topicID string) (TopicUsageTarget, bool, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return TopicUsageTarget{}, false, nil
	}

	if sess, err := s.GetAttemptSessionByTopicID(ctx, topicID); err == nil {
		return TopicUsageTarget{
			IterationID: sess.IterationID,
			Scope:       domain.UsageScopeWorker,
			TaskID:      sess.TaskID,
			AttemptNo:   sess.AttemptNo,
			AgentID:     sess.AgentID,
		}, true, nil
	} else if !errors.Is(err, domain.ErrNotFound) {
		return TopicUsageTarget{}, false, err
	}

	if run, err := s.GetVerificationRunByTopicID(ctx, topicID); err == nil {
		return TopicUsageTarget{
			IterationID: run.IterationID,
			Scope:       domain.UsageScopeReviewer,
			TaskID:      run.TaskID,
			AttemptNo:   run.VerificationNo,
			AgentID:     run.AgentID,
		}, true, nil
	} else if !errors.Is(err, domain.ErrNotFound) {
		return TopicUsageTarget{}, false, err
	}

	var iterID, scopeStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, scope FROM iteration_usage_topics WHERE topic_id = ?
	`, topicID).Scan(&iterID, &scopeStr)
	if err == nil {
		return TopicUsageTarget{
			IterationID: iterID,
			Scope:       domain.UsageScope(scopeStr),
		}, true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return TopicUsageTarget{}, false, fmt.Errorf("select iteration_usage_topics: %w", err)
	}

	// The main agent's: its own session, a retrospective, a rework it was asked about, the topic above the work sessions.
	var taskID string
	var attemptNo int
	err = s.db.QueryRowContext(ctx, `
		SELECT iteration_id, '', 0 FROM manager_sessions WHERE topic_id = ?1
		UNION ALL SELECT iteration_id, '', 0 FROM retrospective_runs WHERE topic_id = ?1
		UNION ALL SELECT iteration_id, task_id, intervention_no FROM rework_interventions WHERE topic_id = ?1
		UNION ALL SELECT iteration_id, '', 0 FROM iteration_dispatch_configs WHERE parent_topic_id = ?1
		LIMIT 1
	`, topicID).Scan(&iterID, &taskID, &attemptNo)
	if errors.Is(err, sql.ErrNoRows) {
		return TopicUsageTarget{}, false, nil
	}
	if err != nil {
		return TopicUsageTarget{}, false, fmt.Errorf("find whose topic it is: %w", err)
	}
	return TopicUsageTarget{IterationID: iterID, Scope: domain.UsageScopeManager, TaskID: taskID, AttemptNo: attemptNo}, true, nil
}

// SumTopicUsage adds up what the turns of a topic since then used, as far as it is known.
func (s *Store) SumTopicUsage(ctx context.Context, iterationID, topicID string, sinceMs int64) (in, out, total int64, err error) {
	err = s.db.QueryRowContext(ctx, `
		SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0), COALESCE(SUM(total_tokens), 0)
		FROM usage_turn_reports WHERE iteration_id = ? AND topic_id = ? AND recorded_at >= ?`, iterationID, topicID, sinceMs).Scan(&in, &out, &total)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("sum usage of topic %s: %w", topicID, err)
	}
	return in, out, total, nil
}
