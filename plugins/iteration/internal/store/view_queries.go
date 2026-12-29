package store

import (
	"context"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// IterationUsageSummary holds today's token usage split between manager and worker/reviewer scopes.
type IterationUsageSummary struct {
	DayKey            string `json:"dayKey"`
	ManagerTokens     int64  `json:"managerTokens"`
	WorkerTokens      int64  `json:"workerTokens"`
	TotalTokens       int64  `json:"totalTokens"`
	ManagerDailyLimit int64  `json:"managerDailyLimit"`
	WorkerDailyLimit  int64  `json:"workerDailyLimit"`
}

// IterationSummary is the server-computed overview of one iteration for UI list and header views.
type IterationSummary struct {
	ID                string                  `json:"id"`
	Title             string                  `json:"title"`
	Direction         string                  `json:"direction"`
	Status            domain.IterationStatus  `json:"status"`
	Version           int64                   `json:"version"`
	MaxConcurrency    int                     `json:"maxConcurrency"`
	VerificationMode  domain.VerificationMode `json:"verificationMode"`
	ActiveCount       int                     `json:"activeCount"`
	WaitingHumanCount int                     `json:"waitingHumanCount"`
	QueuedCount       int                     `json:"queuedCount"`
	DoneCount         int                     `json:"doneCount"`
	FailedCount       int                     `json:"failedCount"`
	TotalCount        int                     `json:"totalCount"`
	TodayUsage        IterationUsageSummary   `json:"todayUsage"`
	CreatedAt         int64                   `json:"createdAt"`
	UpdatedAt         int64                   `json:"updatedAt"`
}

type taskCounts struct {
	active       int
	waitingHuman int
	queued       int
	done         int
	failed       int
	total        int
}

type usageTotals struct {
	manager int64
	worker  int64
}

// ListIterationSummaries returns all iterations with server-computed task counts and daily usage.
func (s *Store) ListIterationSummaries(ctx context.Context, dayKey string) ([]IterationSummary, error) {
	if strings.TrimSpace(dayKey) == "" {
		dayKey = s.TodayDayKey()
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT id, title, direction, status, version, max_concurrency, verification_mode,
			manager_daily_token_limit, worker_daily_token_limit, created_at, updated_at
		FROM iterations
		ORDER BY
			CASE status
				WHEN 'running' THEN 0
				WHEN 'paused_scheduling' THEN 1
				WHEN 'paused_immediate' THEN 2
				WHEN 'draft' THEN 3
				WHEN 'completed' THEN 4
				WHEN 'terminated' THEN 5
				ELSE 6
			END ASC,
			updated_at DESC,
			id ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("list iterations: %w", err)
	}
	defer rows.Close()

	summaries := make([]IterationSummary, 0)
	for rows.Next() {
		var item IterationSummary
		var status, verifyMode string
		if err := rows.Scan(
			&item.ID, &item.Title, &item.Direction, &status, &item.Version,
			&item.MaxConcurrency, &verifyMode,
			&item.TodayUsage.ManagerDailyLimit, &item.TodayUsage.WorkerDailyLimit,
			&item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan iteration summary: %w", err)
		}
		item.Status = domain.IterationStatus(status)
		item.VerificationMode = domain.VerificationMode(verifyMode)
		item.TodayUsage.DayKey = dayKey
		summaries = append(summaries, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(summaries) == 0 {
		return summaries, nil
	}

	countsByIter, err := s.queryTaskCounts(ctx, "")
	if err != nil {
		return nil, err
	}
	usageByIter, err := s.queryDailyUsageByIteration(ctx, "", dayKey)
	if err != nil {
		return nil, err
	}
	for i := range summaries {
		applySummaryMetrics(&summaries[i], countsByIter[summaries[i].ID], usageByIter[summaries[i].ID])
	}
	return summaries, nil
}

// GetIterationSummary returns the server-computed overview of a single iteration.
func (s *Store) GetIterationSummary(ctx context.Context, id, dayKey string) (IterationSummary, error) {
	if strings.TrimSpace(dayKey) == "" {
		dayKey = s.TodayDayKey()
	}
	it, err := s.GetIteration(ctx, id)
	if err != nil {
		return IterationSummary{}, err
	}
	item := IterationSummary{
		ID:               it.ID,
		Title:            it.Title,
		Direction:        it.Direction,
		Status:           it.Status,
		Version:          it.Version,
		MaxConcurrency:   it.MaxConcurrency,
		VerificationMode: it.VerificationMode,
		TodayUsage: IterationUsageSummary{
			DayKey:            dayKey,
			ManagerDailyLimit: it.ManagerDailyTokenLimit,
			WorkerDailyLimit:  it.WorkerDailyTokenLimit,
		},
		CreatedAt: it.CreatedAt,
		UpdatedAt: it.UpdatedAt,
	}
	countsByIter, err := s.queryTaskCounts(ctx, id)
	if err != nil {
		return IterationSummary{}, err
	}
	usageByIter, err := s.queryDailyUsageByIteration(ctx, id, dayKey)
	if err != nil {
		return IterationSummary{}, err
	}
	applySummaryMetrics(&item, countsByIter[id], usageByIter[id])
	return item, nil
}

func applySummaryMetrics(item *IterationSummary, c taskCounts, u usageTotals) {
	item.ActiveCount = c.active
	item.WaitingHumanCount = c.waitingHuman
	item.QueuedCount = c.queued
	item.DoneCount = c.done
	item.FailedCount = c.failed
	item.TotalCount = c.total
	item.TodayUsage.ManagerTokens = u.manager
	item.TodayUsage.WorkerTokens = u.worker
	item.TodayUsage.TotalTokens = u.manager + u.worker
}

func (s *Store) queryTaskCounts(ctx context.Context, iterationID string) (map[string]taskCounts, error) {
	var (
		query string
		args  []any
	)
	if iterationID != "" {
		query = `SELECT iteration_id, status, COUNT(*) FROM tasks WHERE iteration_id = ? GROUP BY iteration_id, status`
		args = []any{iterationID}
	} else {
		query = `SELECT iteration_id, status, COUNT(*) FROM tasks GROUP BY iteration_id, status`
	}
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("count tasks by status: %w", err)
	}
	defer rows.Close()

	out := make(map[string]taskCounts)
	for rows.Next() {
		var iterID, status string
		var cnt int
		if err := rows.Scan(&iterID, &status, &cnt); err != nil {
			return nil, fmt.Errorf("scan task count: %w", err)
		}
		c := out[iterID]
		c.total += cnt
		switch domain.TaskStatus(status) {
		case domain.TaskRunning, domain.TaskVerifying:
			c.active += cnt
		case domain.TaskPendingApproval, domain.TaskPendingAccept, domain.TaskBlocked, domain.TaskReopened:
			c.waitingHuman += cnt
		case domain.TaskQueued:
			c.queued += cnt
		case domain.TaskAccepted:
			c.done += cnt
		case domain.TaskFailed:
			c.failed += cnt
		}
		out[iterID] = c
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Active fallback holds also require human attention (not yet merged to target branch).
	var holdQuery string
	var holdArgs []any
	if iterationID != "" {
		holdQuery = `SELECT iteration_id, COUNT(*) FROM landing_fallback_holds WHERE status = 'active' AND iteration_id = ? GROUP BY iteration_id`
		holdArgs = []any{iterationID}
	} else {
		holdQuery = `SELECT iteration_id, COUNT(*) FROM landing_fallback_holds WHERE status = 'active' GROUP BY iteration_id`
	}
	if hRows, hErr := s.db.QueryContext(ctx, holdQuery, holdArgs...); hErr == nil {
		defer hRows.Close()
		for hRows.Next() {
			var iterID string
			var cnt int
			if hRows.Scan(&iterID, &cnt) == nil && cnt > 0 {
				c := out[iterID]
				c.waitingHuman += cnt
				out[iterID] = c
			}
		}
	}
	return out, nil
}

func (s *Store) queryDailyUsageByIteration(ctx context.Context, iterationID, dayKey string) (map[string]usageTotals, error) {
	var (
		query string
		args  []any
	)
	if iterationID != "" {
		query = `
			SELECT iteration_id, scope, COALESCE(SUM(total_tokens), 0)
			FROM usage_ledger
			WHERE iteration_id = ? AND day_key = ?
			GROUP BY iteration_id, scope
		`
		args = []any{iterationID, dayKey}
	} else {
		query = `
			SELECT iteration_id, scope, COALESCE(SUM(total_tokens), 0)
			FROM usage_ledger
			WHERE day_key = ?
			GROUP BY iteration_id, scope
		`
		args = []any{dayKey}
	}
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("sum daily usage by iteration: %w", err)
	}
	defer rows.Close()

	out := make(map[string]usageTotals)
	for rows.Next() {
		var iterID, scope string
		var total int64
		if err := rows.Scan(&iterID, &scope, &total); err != nil {
			return nil, fmt.Errorf("scan daily usage: %w", err)
		}
		u := out[iterID]
		if domain.UsageScope(scope) == domain.UsageScopeManager {
			u.manager += total
		} else {
			u.worker += total
		}
		out[iterID] = u
	}
	return out, rows.Err()
}
