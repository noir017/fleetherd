package store

import (
	"context"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// IterationUsageSummary holds today's token usage split across manager, worker, and reviewer scopes.
type IterationUsageSummary struct {
	DayKey            string `json:"dayKey"`
	ManagerTokens     int64  `json:"managerTokens"`
	WorkerTokens      int64  `json:"workerTokens"`
	ReviewerTokens    int64  `json:"reviewerTokens"`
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
	LandingHold       *HeldWork               `json:"landingHold,omitempty"` // done, but not in the target branch yet
	TodayUsage        IterationUsageSummary   `json:"todayUsage"`
	Current           []CurrentTask           `json:"current,omitempty"` // first few tasks being done or checked
	CreatedAt         int64                   `json:"createdAt"`
	UpdatedAt         int64                   `json:"updatedAt"`
}

// CurrentTask is a task being done or checked, with the agent at it, for the list of iterations.
type CurrentTask struct {
	ID      string            `json:"id"`
	Title   string            `json:"title"`
	Status  domain.TaskStatus `json:"status"`
	AgentID string            `json:"agentId,omitempty"`
}

const maxCurrentTasks = 3

type taskCounts struct {
	active       int
	waitingHuman int
	queued       int
	done         int
	failed       int
	total        int
}

type usageTotals struct {
	manager  int64
	worker   int64
	reviewer int64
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
	current, err := s.queryCurrentTasks(ctx, "")
	if err != nil {
		return nil, err
	}
	for i := range summaries {
		applySummaryMetrics(&summaries[i], countsByIter[summaries[i].ID], usageByIter[summaries[i].ID])
		summaries[i].Current = current[summaries[i].ID]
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
	current, err := s.queryCurrentTasks(ctx, id)
	if err != nil {
		return IterationSummary{}, err
	}
	item.Current = current[id]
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
	item.TodayUsage.ReviewerTokens = u.reviewer
	item.TodayUsage.TotalTokens = u.manager + u.worker + u.reviewer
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
	// What waits on a branch of its own waits for the person too, as in ListPendingDecisions.
	holds, err := s.db.QueryContext(ctx, `
		SELECT h.iteration_id FROM landing_fallback_holds h
		JOIN iterations i ON i.id = h.iteration_id
		WHERE h.status = 'active' AND i.status != 'terminated' AND (? = '' OR h.iteration_id = ?)
	`, iterationID, iterationID)
	if err != nil {
		return nil, fmt.Errorf("count fallback holds: %w", err)
	}
	defer holds.Close()
	for holds.Next() {
		var id string
		if err := holds.Scan(&id); err != nil {
			return nil, err
		}
		c := out[id]
		c.waitingHuman++
		out[id] = c
	}
	return out, holds.Err()
}

// queryCurrentTasks returns, per iteration, the first tasks being done or checked and the agent at each:
// the worker of the latest attempt while it runs, the reviewer of the latest check while it is checked.
func (s *Store) queryCurrentTasks(ctx context.Context, iterationID string) (map[string][]CurrentTask, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT t.iteration_id, t.id, t.title, t.status,
			CASE t.status
				WHEN 'verifying' THEN COALESCE((SELECT v.agent_id FROM verification_runs v
					WHERE v.iteration_id = t.iteration_id AND v.task_id = t.id ORDER BY v.verification_no DESC LIMIT 1), '')
				ELSE COALESCE((SELECT a.agent_id FROM attempt_sessions a
					WHERE a.iteration_id = t.iteration_id AND a.task_id = t.id ORDER BY a.attempt_no DESC LIMIT 1), '')
			END
		FROM tasks t
		WHERE t.status IN ('running', 'verifying') AND (? = '' OR t.iteration_id = ?)
		ORDER BY t.iteration_id ASC, t.priority DESC, t.seq ASC
	`, iterationID, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list current tasks: %w", err)
	}
	defer rows.Close()

	out := make(map[string][]CurrentTask)
	for rows.Next() {
		var iterID, status string
		var c CurrentTask
		if err := rows.Scan(&iterID, &c.ID, &c.Title, &status, &c.AgentID); err != nil {
			return nil, fmt.Errorf("scan current task: %w", err)
		}
		if len(out[iterID]) >= maxCurrentTasks {
			continue
		}
		c.Status = domain.TaskStatus(status)
		out[iterID] = append(out[iterID], c)
	}
	return out, rows.Err()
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
		switch domain.UsageScope(scope) {
		case domain.UsageScopeManager:
			u.manager += total
		case domain.UsageScopeReviewer:
			u.reviewer += total
		default:
			u.worker += total
		}
		out[iterID] = u
	}
	return out, rows.Err()
}
