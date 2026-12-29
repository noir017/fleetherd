package store

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// HistoryEventRow represents an execution timeline event enriched with task title and topic link.
type HistoryEventRow struct {
	Seq         int64  `json:"seq"`
	EventID     string `json:"eventId"`
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId,omitempty"`
	TaskTitle   string `json:"taskTitle,omitempty"`
	AttemptNo   int    `json:"attemptNo,omitempty"`
	Kind        string `json:"kind"`
	Actor       string `json:"actor,omitempty"`
	TopicID     string `json:"topicId,omitempty"`
	PayloadJSON string `json:"payloadJson"`
	CreatedAt   int64  `json:"createdAt"`
}

// HistoryFilter controls filtering for ListIterationHistoryEvents.
type HistoryFilter struct {
	TaskID string
	Actor  string
	Query  string
	Limit  int
	Offset int
}

// ManagerCallRow records one manager invocation with reason and token cost.
type ManagerCallRow struct {
	ID           string `json:"id"`
	IterationID  string `json:"iterationId"`
	TaskID       string `json:"taskId,omitempty"`
	Kind         string `json:"kind"`
	Reason       string `json:"reason"`
	AgentID      string `json:"agentId,omitempty"`
	TopicID      string `json:"topicId,omitempty"`
	TurnID       string `json:"turnId,omitempty"`
	InputTokens  int64  `json:"inputTokens"`
	OutputTokens int64  `json:"outputTokens"`
	TotalTokens  int64  `json:"totalTokens"`
	UsageStatus  string `json:"usageStatus,omitempty"`
	CreatedAt    int64  `json:"createdAt"`
}

// RetrospectiveReportRow is a read-only projection of C9c's retrospective_runs table.
type RetrospectiveReportRow struct {
	IterationID       string   `json:"iterationId"`
	RunNo             int      `json:"runNo"`
	State             string   `json:"state"`
	TriggerReasons    []string `json:"triggerReasons"`
	AgentID           string   `json:"agentId,omitempty"`
	Model             string   `json:"model,omitempty"`
	TopicID           string   `json:"topicId,omitempty"`
	ReportMarkdown    string   `json:"reportMarkdown"`
	ReportJSON        string   `json:"reportJson,omitempty"`
	PlanVersionNo     int      `json:"planVersionNo,omitempty"`
	PlanStatus        string   `json:"planStatus,omitempty"`
	EscalationReasons []string `json:"escalationReasons,omitempty"`
	ErrorMessage      string   `json:"errorMessage,omitempty"`
	InputTokens       int64    `json:"inputTokens"`
	OutputTokens      int64    `json:"outputTokens"`
	TotalTokens       int64    `json:"totalTokens"`
	StartedAt         int64    `json:"startedAt"`
	FinishedAt        int64    `json:"finishedAt"`
}

// HistoryTaskOption is a lightweight task item for history filtering.
type HistoryTaskOption struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// PendingDecisionRow represents one unified item waiting for human decision across all iterations.
type PendingDecisionRow struct {
	ID              string `json:"id"`
	Kind            string `json:"kind"`
	IterationID     string `json:"iterationId"`
	IterationTitle  string `json:"iterationTitle"`
	TaskID          string `json:"taskId,omitempty"`
	TaskTitle       string `json:"taskTitle,omitempty"`
	VersionNo       int    `json:"versionNo,omitempty"`
	PlanFingerprint string `json:"planFingerprint,omitempty"`
	RequestID       string `json:"requestId,omitempty"`
	SuggestionID    string `json:"suggestionId,omitempty"`
	CallerPluginID  string `json:"callerPluginId,omitempty"`
	TopicID         string `json:"topicId,omitempty"`
	AgentID         string `json:"agentId,omitempty"`
	FallbackBranch  string `json:"fallbackBranch,omitempty"`
	TargetRef       string `json:"targetRef,omitempty"`
	BlockingDir     string `json:"blockingDir,omitempty"`
	BlockingReason  string `json:"blockingReason,omitempty"`
	// TaskIDs are the tasks a landing_hold is about.
	TaskIDs []string `json:"taskIds,omitempty"`
	Summary         string `json:"summary"`
	// WaitCode is the task\'s wait reason as recorded: a code the page has its own words for, or empty.
	WaitCode  string   `json:"waitCode,omitempty"`
	Detail    string   `json:"detail,omitempty"`
	Reasons   []string `json:"reasons,omitempty"`
	CanInline bool     `json:"canInline"`
	TargetTab string   `json:"targetTab,omitempty"`
	CreatedAt int64    `json:"createdAt"`
}

// ScopeCommandMetadata holds human-readable command strings recorded on an iteration's scope.
type ScopeCommandMetadata struct {
	GrantID string   `json:"grantId,omitempty"`
	Prepare []string `json:"prepare,omitempty"`
	Check   []string `json:"check,omitempty"`
	Post    []string `json:"post,omitempty"`
}

// ListIterationHistoryEvents returns newest-first events for an iteration with task titles and topic links.
func (s *Store) ListIterationHistoryEvents(ctx context.Context, iterationID string, filter HistoryFilter) ([]HistoryEventRow, error) {
	limit := filter.Limit
	if limit <= 0 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}

	where := []string{"e.iteration_id = ?"}
	args := []any{iterationID}
	if tid := strings.TrimSpace(filter.TaskID); tid != "" {
		where = append(where, "e.task_id = ?")
		args = append(args, tid)
	}
	if act := strings.TrimSpace(filter.Actor); act != "" {
		where = append(where, "e.actor = ?")
		args = append(args, act)
	}
	if q := strings.TrimSpace(filter.Query); q != "" {
		like := "%" + strings.ToLower(q) + "%"
		where = append(where, "(LOWER(e.kind) LIKE ? OR LOWER(e.actor) LIKE ? OR LOWER(e.task_id) LIKE ? OR LOWER(COALESCE(t.title, '')) LIKE ? OR LOWER(e.payload_json) LIKE ?)")
		args = append(args, like, like, like, like, like)
	}
	args = append(args, limit, offset)

	query := fmt.Sprintf(`
		SELECT e.seq, e.event_id, e.iteration_id, e.task_id, COALESCE(t.title, ''),
		       e.attempt_no, e.kind, e.actor, e.payload_json, e.created_at
		FROM events e
		LEFT JOIN tasks t ON t.iteration_id = e.iteration_id AND t.id = e.task_id
		WHERE %s
		ORDER BY e.seq DESC
		LIMIT ? OFFSET ?`, strings.Join(where, " AND "))

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("list history events: %w", err)
	}
	defer rows.Close()

	out := make([]HistoryEventRow, 0)
	for rows.Next() {
		var r HistoryEventRow
		if err := rows.Scan(
			&r.Seq, &r.EventID, &r.IterationID, &r.TaskID, &r.TaskTitle,
			&r.AttemptNo, &r.Kind, &r.Actor, &r.PayloadJSON, &r.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan history event: %w", err)
		}
		r.TopicID = extractTopicIDFromPayload(r.PayloadJSON)
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate history events: %w", err)
	}
	_ = rows.Close()

	if len(out) > 0 {
		attemptTopics, err := s.loadAttemptTopicMap(ctx, iterationID)
		if err == nil {
			for i := range out {
				if out[i].TopicID == "" && out[i].TaskID != "" && out[i].AttemptNo > 0 {
					key := fmt.Sprintf("%s#%d", out[i].TaskID, out[i].AttemptNo)
					if tid, ok := attemptTopics[key]; ok {
						out[i].TopicID = tid
					}
				}
			}
		}
		if mgrTopic, err := s.loadManagerTopicID(ctx, iterationID); err == nil && mgrTopic != "" {
			for i := range out {
				if out[i].TopicID == "" && strings.HasPrefix(out[i].Kind, "manager.") {
					out[i].TopicID = mgrTopic
				}
			}
		}
	}
	return out, nil
}

func (s *Store) loadAttemptTopicMap(ctx context.Context, iterationID string) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT task_id, attempt_no, topic_id
		FROM attempt_sessions
		WHERE iteration_id = ? AND topic_id <> ''`, iterationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	m := make(map[string]string)
	for rows.Next() {
		var tid, topicID string
		var no int
		if err := rows.Scan(&tid, &no, &topicID); err != nil {
			return nil, err
		}
		m[fmt.Sprintf("%s#%d", tid, no)] = topicID
	}
	return m, rows.Err()
}

func (s *Store) loadManagerTopicID(ctx context.Context, iterationID string) (string, error) {
	var topicID string
	err := s.db.QueryRowContext(ctx, `SELECT topic_id FROM manager_sessions WHERE iteration_id = ?`, iterationID).Scan(&topicID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return topicID, err
}

func extractTopicIDFromPayload(raw string) string {
	if strings.TrimSpace(raw) == "" || raw == "{}" {
		return ""
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return ""
	}
	for _, k := range []string{"topicId", "topic_id", "workTopicId"} {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// ListHistoryFilterOptions returns distinct tasks and actors appearing in an iteration.
func (s *Store) ListHistoryFilterOptions(ctx context.Context, iterationID string) ([]HistoryTaskOption, []string, error) {
	tRows, err := s.db.QueryContext(ctx, `
		SELECT id, title FROM tasks WHERE iteration_id = ? ORDER BY seq ASC`, iterationID)
	if err != nil {
		return nil, nil, fmt.Errorf("list history tasks: %w", err)
	}
	defer tRows.Close()
	tasks := make([]HistoryTaskOption, 0)
	for tRows.Next() {
		var t HistoryTaskOption
		if err := tRows.Scan(&t.ID, &t.Title); err != nil {
			return nil, nil, err
		}
		tasks = append(tasks, t)
	}
	if err := tRows.Err(); err != nil {
		return nil, nil, err
	}
	_ = tRows.Close()

	aRows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT actor FROM events WHERE iteration_id = ? AND actor <> '' ORDER BY actor ASC`, iterationID)
	if err != nil {
		return nil, nil, fmt.Errorf("list history actors: %w", err)
	}
	defer aRows.Close()
	actors := make([]string, 0)
	for aRows.Next() {
		var a string
		if err := aRows.Scan(&a); err != nil {
			return nil, nil, err
		}
		actors = append(actors, a)
	}
	return tasks, actors, aRows.Err()
}

// ListManagerCalls returns manager invocations with wake reason and token usage.
func (s *Store) ListManagerCalls(ctx context.Context, iterationID string, limit int) ([]ManagerCallRow, error) {
	if limit <= 0 {
		limit = 100
	}
	if limit > 300 {
		limit = 300
	}

	out := make([]ManagerCallRow, 0)
	mgrTopic, _ := s.loadManagerTopicID(ctx, iterationID)

	// 1. Usage turn reports for manager scope (has exact token costs & topic/turn).
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, task_id, topic_id, turn_id, agent_id,
		       usage_status, input_tokens, output_tokens, total_tokens, recorded_at
		FROM usage_turn_reports
		WHERE iteration_id = ? AND scope = 'manager'
		ORDER BY recorded_at DESC, id DESC
		LIMIT ?`, iterationID, limit)
	if err != nil {
		return nil, fmt.Errorf("list manager usage turns: %w", err)
	}

	seenTurns := make(map[string]struct{})
	for rows.Next() {
		var id int64
		var r ManagerCallRow
		if err := rows.Scan(
			&id, &r.IterationID, &r.TaskID, &r.TopicID, &r.TurnID, &r.AgentID,
			&r.UsageStatus, &r.InputTokens, &r.OutputTokens, &r.TotalTokens, &r.CreatedAt,
		); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("scan manager usage turn: %w", err)
		}
		r.ID = fmt.Sprintf("usage-%d", id)
		r.Kind = "manager_turn"
		if r.TaskID != "" {
			r.Reason = "rework_or_task"
		} else {
			r.Reason = "plan_or_review"
		}
		if r.TurnID != "" {
			seenTurns[r.TurnID] = struct{}{}
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	// 2. What it was asked about a rework, and what it decided.
	rwRows, err := s.db.QueryContext(ctx, `
		SELECT intervention_no, task_id, topic_id, agent_id, decision_action, summary, created_at
		FROM rework_interventions
		WHERE iteration_id = ?
		ORDER BY created_at DESC
		LIMIT ?`, iterationID, limit)
	if err != nil {
		return nil, fmt.Errorf("list rework interventions: %w", err)
	}
	defer rwRows.Close()
	for rwRows.Next() {
		r := ManagerCallRow{IterationID: iterationID, Kind: "rework_intervention"}
		var no int
		var action, summary string
		if err := rwRows.Scan(&no, &r.TaskID, &r.TopicID, &r.AgentID, &action, &summary, &r.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan rework intervention: %w", err)
		}
		r.ID, r.Reason = fmt.Sprintf("rework-%s-%d", r.TaskID, no), cmp.Or(strings.TrimSpace(summary), action)
		known := false
		for i := range out {
			if r.TopicID != "" && out[i].TopicID == r.TopicID {
				known, out[i].Kind = true, r.Kind
				out[i].Reason = cmp.Or(r.Reason, out[i].Reason)
			}
		}
		if !known {
			out = append(out, r)
		}
	}
	if err := rwRows.Err(); err != nil {
		return nil, err
	}

	// 3. Goal assessments by manager.
	gaRows, err := s.db.QueryContext(ctx, `
		SELECT id, turn_id, agent_id, summary, created_at
		FROM manager_goal_assessments
		WHERE iteration_id = ?
		ORDER BY created_at DESC, id DESC
		LIMIT ?`, iterationID, limit)
	if err == nil {
		for gaRows.Next() {
			var id int64
			var r ManagerCallRow
			if err := gaRows.Scan(&id, &r.TurnID, &r.AgentID, &r.Reason, &r.CreatedAt); err != nil {
				break
			}
			if r.TurnID != "" {
				if _, exists := seenTurns[r.TurnID]; exists {
					for i := range out {
						if out[i].TurnID == r.TurnID {
							out[i].Kind = "goal_assessment"
							if strings.TrimSpace(r.Reason) != "" {
								out[i].Reason = r.Reason
							}
						}
					}
					continue
				}
				seenTurns[r.TurnID] = struct{}{}
			}
			r.ID = fmt.Sprintf("goal-%d", id)
			r.IterationID = iterationID
			r.Kind = "goal_assessment"
			r.TopicID = mgrTopic
			out = append(out, r)
		}
		_ = gaRows.Close()
	}

	// 4. Manager-related events (plan/explore/retrospective wakeups) without duplicate turn IDs.
	// Exclude human/system plan approvals and config updates so iterations that never called
	// the manager report 0 manager calls.
	evRows, err := s.db.QueryContext(ctx, `
		SELECT seq, task_id, kind, actor, payload_json, created_at
		FROM events
		WHERE iteration_id = ?
		  AND (
		    (kind LIKE 'manager.%' AND kind <> 'manager.token_limit_updated')
		    OR kind LIKE 'retrospective.%'
		    OR (kind LIKE 'plan.%' AND (actor LIKE 'manager:%' OR actor LIKE 'agent:%'))
		  )
		  AND kind NOT IN ('plan.version_approved', 'plan.approved', 'plan.rejected', 'plan.policy_changed')
		ORDER BY seq DESC
		LIMIT ?`, iterationID, limit)
	if err == nil {
		for evRows.Next() {
			var seq int64
			var taskID, kind, actor, payload string
			var createdAt int64
			if err := evRows.Scan(&seq, &taskID, &kind, &actor, &payload, &createdAt); err != nil {
				break
			}
			var pm map[string]any
			_ = json.Unmarshal([]byte(payload), &pm)
			turnID, _ := pm["turnId"].(string)
			if turnID != "" {
				if _, exists := seenTurns[turnID]; exists {
					for i := range out {
						if out[i].TurnID == turnID && out[i].Kind == "manager_turn" {
							out[i].Kind = kind
							if reason := extractManagerReason(pm); reason != "" {
								out[i].Reason = reason
							}
						}
					}
					continue
				}
				seenTurns[turnID] = struct{}{}
			}
			topicID := extractTopicIDFromPayload(payload)
			if topicID == "" {
				topicID = mgrTopic
			}
			reason := extractManagerReason(pm)
			if reason == "" {
				reason = kind
			}
			out = append(out, ManagerCallRow{
				ID:          fmt.Sprintf("ev-%d", seq),
				IterationID: iterationID,
				TaskID:      taskID,
				Kind:        kind,
				Reason:      reason,
				AgentID:     actor,
				TopicID:     topicID,
				TurnID:      turnID,
				CreatedAt:   createdAt,
			})
		}
		_ = evRows.Close()
	}

	// Sort newest first.
	for i := 1; i < len(out); i++ {
		for j := i; j > 0 && out[j].CreatedAt > out[j-1].CreatedAt; j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func extractManagerReason(pm map[string]any) string {
	for _, k := range []string{"reason", "runKind", "triggerReason", "summary"} {
		if v, ok := pm[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// ListRetrospectiveReports reads retrospective reports via C9c's store.ListRetrospectiveRuns.
func (s *Store) ListRetrospectiveReports(ctx context.Context, iterationID string, limit int) ([]RetrospectiveReportRow, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	runs, err := s.ListRetrospectiveRuns(ctx, iterationID, limit)
	if err != nil {
		return nil, fmt.Errorf("list retrospective runs: %w", err)
	}

	out := make([]RetrospectiveReportRow, 0, len(runs))
	for _, run := range runs {
		row := RetrospectiveReportRow{
			IterationID:    run.IterationID,
			RunNo:          run.RunNo,
			State:          string(run.State),
			AgentID:        run.AgentID,
			Model:          run.Model,
			TopicID:        run.TopicID,
			ReportMarkdown: run.ReportMarkdown,
			ReportJSON:     run.ReportJSON,
			PlanVersionNo:  run.PlanVersionNo,
			PlanStatus:     run.PlanStatus,
			ErrorMessage:   run.ErrorMessage,
			InputTokens:    run.InputTokens,
			OutputTokens:   run.OutputTokens,
			TotalTokens:    run.TotalTokens,
			StartedAt:      run.StartedAt,
			FinishedAt:     run.FinishedAt,
		}
		if run.TriggerReasonsJSON != "" {
			_ = json.Unmarshal([]byte(run.TriggerReasonsJSON), &row.TriggerReasons)
		}
		if run.EscalationReasonsJSON != "" {
			_ = json.Unmarshal([]byte(run.EscalationReasonsJSON), &row.EscalationReasons)
		}
		out = append(out, row)
	}
	return out, nil
}

var waitCodePattern = regexp.MustCompile(`^(waiting_human_|unknown_external_)[a-z_]+$`)

func waitCode(reason string) string {
	return waitCodePattern.FindString(strings.TrimSpace(reason))
}

// ListPendingDecisions aggregates all items waiting for human decisions across all non-terminated iterations.
func (s *Store) ListPendingDecisions(ctx context.Context, filterIterationID string) ([]PendingDecisionRow, error) {
	items := make([]PendingDecisionRow, 0)

	// 1. Plan versions pending human review.
	planArgs := []any{string(PlanVersionPendingApproval)}
	planIterFilter := ""
	if strings.TrimSpace(filterIterationID) != "" {
		planIterFilter = " AND pv.iteration_id = ?"
		planArgs = append(planArgs, strings.TrimSpace(filterIterationID))
	}
	pRows, err := s.db.QueryContext(ctx, `
		SELECT pv.iteration_id, i.title, pv.version_no, pv.plan_fingerprint, pv.direction, pv.human_reasons_json,
		       pv.created_by, pv.created_at
		FROM plan_versions pv
		JOIN iterations i ON i.id = pv.iteration_id
		WHERE pv.status = ? AND i.status NOT IN ('terminated')`+planIterFilter+`
		ORDER BY pv.created_at DESC`, planArgs...)
	if err != nil {
		return nil, fmt.Errorf("query pending plans: %w", err)
	}
	pendingPlanIters := make(map[string]struct{})
	for pRows.Next() {
		var iterID, iterTitle, planFingerprint, direction, reasonsJSON, createdBy string
		var versionNo int
		var createdAt int64
		if err := pRows.Scan(&iterID, &iterTitle, &versionNo, &planFingerprint, &direction, &reasonsJSON, &createdBy, &createdAt); err != nil {
			_ = pRows.Close()
			return nil, err
		}
		var reasons []string
		_ = json.Unmarshal([]byte(reasonsJSON), &reasons)
		pendingPlanIters[iterID] = struct{}{}
		items = append(items, PendingDecisionRow{
			ID:              fmt.Sprintf("plan:%s:%d", iterID, versionNo),
			Kind:            "plan_review",
			IterationID:     iterID,
			IterationTitle:  iterTitle,
			VersionNo:       versionNo,
			PlanFingerprint: planFingerprint,
			AgentID:         createdBy,
			Summary:         direction,
			Reasons:         reasons,
			CanInline:       true,
			TargetTab:       "plan",
			CreatedAt:       createdAt,
		})
	}
	_ = pRows.Close()

	// Fallback: tasks in pending_approval whose iteration has no pending plan_version row
	// (e.g. a new task queued after goal completion waiting for human approval).
	tpaArgs := []any{string(domain.TaskPendingApproval)}
	tpaIterFilter := ""
	if strings.TrimSpace(filterIterationID) != "" {
		tpaIterFilter = " AND t.iteration_id = ?"
		tpaArgs = append(tpaArgs, strings.TrimSpace(filterIterationID))
	}
	tpaRows, err := s.db.QueryContext(ctx, `
		SELECT t.iteration_id, i.title, t.id, t.title, t.wait_reason, t.updated_at
		FROM tasks t
		JOIN iterations i ON i.id = t.iteration_id
		WHERE t.status = ? AND i.status NOT IN ('terminated')`+tpaIterFilter+`
		ORDER BY t.updated_at DESC`, tpaArgs...)
	if err != nil {
		return nil, fmt.Errorf("query pending_approval tasks: %w", err)
	}
	for tpaRows.Next() {
		var iterID, iterTitle, taskID, taskTitle, waitReason string
		var updatedAt int64
		if err := tpaRows.Scan(&iterID, &iterTitle, &taskID, &taskTitle, &waitReason, &updatedAt); err != nil {
			_ = tpaRows.Close()
			return nil, err
		}
		held := waitReason == WaitArrivedAfterStop
		if _, covered := pendingPlanIters[iterID]; covered && !held {
			continue
		}
		summary := strings.TrimSpace(waitReason)
		if summary == "" {
			summary = string(domain.TaskPendingApproval)
		}
		items = append(items, PendingDecisionRow{
			ID:             fmt.Sprintf("plan_task:%s:%s", iterID, taskID),
			Kind:           "plan_review",
			IterationID:    iterID,
			IterationTitle: iterTitle,
			TaskID:         taskID,
			TaskTitle:      taskTitle,
			Summary:        summary,
			CanInline:      held,
			TargetTab:      "plan",
			CreatedAt:      updatedAt,
		})
	}
	_ = tpaRows.Close()

	// 2. Results waiting human acceptance (latest acceptance record per task is waiting_human).
	accArgs := []any{}
	accIterFilter := ""
	if strings.TrimSpace(filterIterationID) != "" {
		accIterFilter = " AND ar.iteration_id = ?"
		accArgs = append(accArgs, strings.TrimSpace(filterIterationID))
	}
	aRows, err := s.db.QueryContext(ctx, `
		SELECT ar.iteration_id, i.title, ar.task_id, t.title, ar.reason, ar.triggers_json, ar.updated_at
		FROM acceptance_records ar
		JOIN (
			SELECT iteration_id, task_id, MAX(acceptance_no) AS max_no
			FROM acceptance_records
			GROUP BY iteration_id, task_id
		) latest ON latest.iteration_id = ar.iteration_id
		        AND latest.task_id = ar.task_id
		        AND latest.max_no = ar.acceptance_no
		JOIN iterations i ON i.id = ar.iteration_id
		JOIN tasks t ON t.iteration_id = ar.iteration_id AND t.id = ar.task_id
		WHERE ar.status = 'waiting_human' AND t.status = 'pending_accept' AND i.status NOT IN ('terminated')
		  AND NOT EXISTS (
		      SELECT 1 FROM human_accepts ha
		      WHERE ha.iteration_id = ar.iteration_id AND ha.task_id = ar.task_id
		  )`+accIterFilter+`
		ORDER BY ar.updated_at DESC`, accArgs...)
	if err != nil {
		return nil, fmt.Errorf("query pending acceptances: %w", err)
	}
	acceptTaskKeys := make(map[string]struct{})
	for aRows.Next() {
		var iterID, iterTitle, taskID, taskTitle, reason, triggersJSON string
		var updatedAt int64
		if err := aRows.Scan(&iterID, &iterTitle, &taskID, &taskTitle, &reason, &triggersJSON, &updatedAt); err != nil {
			_ = aRows.Close()
			return nil, err
		}
		var triggers []string
		_ = json.Unmarshal([]byte(triggersJSON), &triggers)
		acceptTaskKeys[iterID+":"+taskID] = struct{}{}
		items = append(items, PendingDecisionRow{
			ID:             fmt.Sprintf("accept:%s:%s", iterID, taskID),
			Kind:           "acceptance",
			IterationID:    iterID,
			IterationTitle: iterTitle,
			TaskID:         taskID,
			TaskTitle:      taskTitle,
			Summary:        reason,
			Reasons:        triggers,
			CanInline:      true,
			TargetTab:      "board",
			CreatedAt:      updatedAt,
		})
	}
	_ = aRows.Close()

	// Fallback: tasks marked pending_accept without an explicit waiting_human acceptance_record.
	paArgs := []any{string(domain.TaskPendingAccept)}
	paIterFilter := ""
	if strings.TrimSpace(filterIterationID) != "" {
		paIterFilter = " AND t.iteration_id = ?"
		paArgs = append(paArgs, strings.TrimSpace(filterIterationID))
	}
	paRows, err := s.db.QueryContext(ctx, `
		SELECT t.iteration_id, i.title, t.id, t.title, t.wait_reason, t.updated_at,
		       COALESCE((
		           SELECT ar.reason FROM acceptance_records ar
		           WHERE ar.iteration_id = t.iteration_id AND ar.task_id = t.id
		           ORDER BY ar.acceptance_no DESC LIMIT 1
		       ), '')
		FROM tasks t
		JOIN iterations i ON i.id = t.iteration_id
		WHERE t.status = ? AND i.status NOT IN ('terminated')
		  AND NOT EXISTS (
		      SELECT 1 FROM human_accepts ha
		      WHERE ha.iteration_id = t.iteration_id AND ha.task_id = t.id
		  )`+paIterFilter+`
		ORDER BY t.updated_at DESC`, paArgs...)
	if err != nil {
		return nil, fmt.Errorf("query pending_accept tasks: %w", err)
	}
	for paRows.Next() {
		var iterID, iterTitle, taskID, taskTitle, waitReason, latestReason string
		var updatedAt int64
		if err := paRows.Scan(&iterID, &iterTitle, &taskID, &taskTitle, &waitReason, &updatedAt, &latestReason); err != nil {
			_ = paRows.Close()
			return nil, err
		}
		if _, exists := acceptTaskKeys[iterID+":"+taskID]; exists {
			continue
		}
		summary := strings.TrimSpace(latestReason)
		detail := ""
		if summary == "" {
			summary = strings.TrimSpace(waitReason)
		} else if wr := strings.TrimSpace(waitReason); wr != "" && wr != summary {
			detail = wr
		}
		items = append(items, PendingDecisionRow{
			ID:             fmt.Sprintf("accept:%s:%s", iterID, taskID),
			Kind:           "acceptance",
			IterationID:    iterID,
			IterationTitle: iterTitle,
			TaskID:         taskID,
			TaskTitle:      taskTitle,
			Summary:        summary,
			WaitCode:       waitCode(waitReason),
			Detail:         detail,
			CanInline:      true,
			TargetTab:      "board",
			CreatedAt:      updatedAt,
		})
	}
	_ = paRows.Close()

	// 3. Gateway tool-permission waits (cannot approve in webview; jumps back to original permission card topic).
	permTaskKeys := make(map[string]struct{})
	permArgs := []any{}
	permIterFilter := ""
	if strings.TrimSpace(filterIterationID) != "" {
		permIterFilter = " AND pw.iteration_id = ?"
		permArgs = append(permArgs, strings.TrimSpace(filterIterationID))
	}
	pwRows, err := s.db.QueryContext(ctx, `
		SELECT pw.request_id, pw.iteration_id, i.title, pw.task_id, t.title,
		       pw.topic_id, pw.agent_id, pw.summary, pw.asked_at
		FROM permission_waits pw
		JOIN iterations i ON i.id = pw.iteration_id
		JOIN tasks t ON t.iteration_id = pw.iteration_id AND t.id = pw.task_id
		WHERE pw.status = 'waiting' AND i.status NOT IN ('terminated')`+permIterFilter+`
		ORDER BY pw.asked_at DESC`, permArgs...)
	if err != nil {
		return nil, fmt.Errorf("query pending permissions: %w", err)
	}
	for pwRows.Next() {
		var reqID, iterID, iterTitle, taskID, taskTitle, topicID, agentID, summary string
		var askedAt int64
		if err := pwRows.Scan(&reqID, &iterID, &iterTitle, &taskID, &taskTitle, &topicID, &agentID, &summary, &askedAt); err != nil {
			_ = pwRows.Close()
			return nil, err
		}
		permTaskKeys[iterID+":"+taskID] = struct{}{}
		items = append(items, PendingDecisionRow{
			ID:             fmt.Sprintf("perm:%s", reqID),
			Kind:           "permission",
			IterationID:    iterID,
			IterationTitle: iterTitle,
			TaskID:         taskID,
			TaskTitle:      taskTitle,
			RequestID:      reqID,
			TopicID:        topicID,
			AgentID:        agentID,
			Summary:        summary,
			CanInline:      false,
			TargetTab:      "board",
			CreatedAt:      askedAt,
		})
	}
	_ = pwRows.Close()

	// 4. Blocked or failed tasks (excluding tasks already represented by an active permission wait).
	blkArgs := []any{
		string(domain.TaskBlocked),
		string(domain.TaskFailed),
	}
	blkIterFilter := ""
	if strings.TrimSpace(filterIterationID) != "" {
		blkIterFilter = " AND t.iteration_id = ?"
		blkArgs = append(blkArgs, strings.TrimSpace(filterIterationID))
	}
	bRows, err := s.db.QueryContext(ctx, `
		SELECT t.iteration_id, i.title, t.id, t.title, t.status, t.wait_reason, t.updated_at,
		       COALESCE((
		           SELECT a.error_message FROM task_attempts a
		           WHERE a.iteration_id = t.iteration_id AND a.task_id = t.id
		           ORDER BY a.attempt_no DESC LIMIT 1
		       ), ''),
		       COALESCE(rs.block_report_json, '')
		FROM tasks t
		JOIN iterations i ON i.id = t.iteration_id
		LEFT JOIN task_rework_states rs ON rs.iteration_id = t.iteration_id AND rs.task_id = t.id
		WHERE t.status IN (?, ?) AND i.status NOT IN ('terminated')
		  AND NOT EXISTS (
		      SELECT 1 FROM human_accepts ha
		      WHERE ha.iteration_id = t.iteration_id AND ha.task_id = t.id
		  )`+blkIterFilter+`
		ORDER BY t.updated_at DESC`, blkArgs...)
	if err != nil {
		return nil, fmt.Errorf("query blocked tasks: %w", err)
	}
	for bRows.Next() {
		var iterID, iterTitle, taskID, taskTitle, taskStatus, waitReason, lastErr, blockReportJSON string
		var updatedAt int64
		if err := bRows.Scan(&iterID, &iterTitle, &taskID, &taskTitle, &taskStatus, &waitReason, &updatedAt, &lastErr, &blockReportJSON); err != nil {
			_ = bRows.Close()
			return nil, err
		}
		if _, hasPerm := permTaskKeys[iterID+":"+taskID]; hasPerm {
			continue
		}
		var br struct {
			Reason         string `json:"reason"`
			StuckOn        string `json:"stuckOn"`
			DecisionNeeded string `json:"decisionNeeded"`
		}
		if strings.TrimSpace(blockReportJSON) != "" {
			_ = json.Unmarshal([]byte(blockReportJSON), &br)
		}
		summary := strings.TrimSpace(br.Reason)
		if summary == "" {
			summary = strings.TrimSpace(br.StuckOn)
		}
		if summary == "" {
			summary = strings.TrimSpace(waitReason)
		}
		if summary == "" {
			summary = strings.TrimSpace(lastErr)
		}
		if summary == "" {
			summary = taskStatus
		}
		detailParts := make([]string, 0, 2)
		if stuck := strings.TrimSpace(br.StuckOn); stuck != "" && stuck != summary {
			detailParts = append(detailParts, stuck)
		}
		if dec := strings.TrimSpace(br.DecisionNeeded); dec != "" && dec != summary {
			detailParts = append(detailParts, dec)
		}
		detail := strings.Join(detailParts, " · ")
		if detail == "" && strings.TrimSpace(lastErr) != "" && strings.TrimSpace(lastErr) != summary {
			detail = strings.TrimSpace(lastErr)
		}
		items = append(items, PendingDecisionRow{
			ID:             fmt.Sprintf("blocked:%s:%s", iterID, taskID),
			Kind:           "blocked",
			IterationID:    iterID,
			IterationTitle: iterTitle,
			TaskID:         taskID,
			TaskTitle:      taskTitle,
			Summary:        summary,
			WaitCode:       waitCode(waitReason),
			Detail:         detail,
			CanInline:      true,
			TargetTab:      "board",
			CreatedAt:      updatedAt,
		})
	}
	_ = bRows.Close()

	// 5. Open suggestions from external plugins (e.g. Super Agent).
	sugArgs := []any{}
	sugIterFilter := ""
	if strings.TrimSpace(filterIterationID) != "" {
		sugIterFilter = " AND cs.iteration_id = ?"
		sugArgs = append(sugArgs, strings.TrimSpace(filterIterationID))
	}
	sRows, err := s.db.QueryContext(ctx, `
		SELECT cs.id, cs.iteration_id, i.title, cs.task_id, COALESCE(t.title, ''),
		       cs.caller_plugin_id, cs.title, cs.body, cs.created_at
		FROM collab_suggestions cs
		JOIN iterations i ON i.id = cs.iteration_id
		LEFT JOIN tasks t ON t.iteration_id = cs.iteration_id AND t.id = cs.task_id
		WHERE cs.status = 'open' AND i.status NOT IN ('terminated')`+sugIterFilter+`
		ORDER BY cs.created_at DESC`, sugArgs...)
	if err != nil {
		return nil, fmt.Errorf("query open collab suggestions: %w", err)
	}
	for sRows.Next() {
		var sugID, iterID, iterTitle, taskID, taskTitle, caller, title, body string
		var createdAt int64
		if err := sRows.Scan(&sugID, &iterID, &iterTitle, &taskID, &taskTitle, &caller, &title, &body, &createdAt); err != nil {
			_ = sRows.Close()
			return nil, err
		}
		items = append(items, PendingDecisionRow{
			ID:             fmt.Sprintf("suggestion:%s", sugID),
			Kind:           "suggestion",
			IterationID:    iterID,
			IterationTitle: iterTitle,
			TaskID:         taskID,
			TaskTitle:      taskTitle,
			SuggestionID:   sugID,
			CallerPluginID: caller,
			Summary:        title,
			Detail:         body,
			CanInline:      true,
			TargetTab:      "board",
			CreatedAt:      createdAt,
		})
	}
	_ = sRows.Close()

	// 6. Active landing fallback holds (checked-out target branch blocked fast-forward).
	holdArgs := []any{}
	holdIterFilter := ""
	if strings.TrimSpace(filterIterationID) != "" {
		holdIterFilter = " AND h.iteration_id = ?"
		holdArgs = append(holdArgs, strings.TrimSpace(filterIterationID))
	}
	hRows, err := s.db.QueryContext(ctx, `
		SELECT h.iteration_id, i.title, h.target_ref, h.fallback_branch, h.blocking_dir,
		       h.blocking_reason, h.blocking_files_json, h.detail, h.last_task_id, h.updated_at
		FROM landing_fallback_holds h
		JOIN iterations i ON i.id = h.iteration_id
		WHERE h.status = 'active' AND i.status NOT IN ('terminated')`+holdIterFilter+`
		ORDER BY h.updated_at DESC`, holdArgs...)
	if err != nil {
		return nil, fmt.Errorf("query active landing fallback holds: %w", err)
	}
	for hRows.Next() {
		var iterID, iterTitle, targetRef, fallbackBranch, blockingDir, blockingReason, blockingFilesJSON, detail, lastTaskID string
		var updatedAt int64
		if err := hRows.Scan(&iterID, &iterTitle, &targetRef, &fallbackBranch, &blockingDir, &blockingReason, &blockingFilesJSON, &detail, &lastTaskID, &updatedAt); err != nil {
			_ = hRows.Close()
			return nil, err
		}
		var files []string
		_ = json.Unmarshal([]byte(blockingFilesJSON), &files)
		items = append(items, PendingDecisionRow{
			ID:             fmt.Sprintf("landing_hold:%s", iterID),
			Kind:           "landing_hold",
			IterationID:    iterID,
			IterationTitle: iterTitle,
			TaskID:         lastTaskID,
			FallbackBranch: fallbackBranch,
			TargetRef:      targetRef,
			BlockingDir:    blockingDir,
			BlockingReason: blockingReason,
			Summary:        fmt.Sprintf("%s → %s (%s)", fallbackBranch, targetRef, blockingDir),
			Detail:         detail,
			Reasons:        files,
			CanInline:      true,
			TargetTab:      "board",
			CreatedAt:      updatedAt,
		})
	}
	_ = hRows.Close()
	held, err := s.HeldWork(ctx, strings.TrimSpace(filterIterationID))
	if err != nil {
		return nil, err
	}
	for i := range items {
		if h := held[items[i].IterationID]; h != nil && items[i].Kind == "landing_hold" {
			items[i].TaskIDs = h.TaskIDs
		}
	}

	stray, err := s.listStrayFiles(ctx, strings.TrimSpace(filterIterationID))
	if err != nil {
		return nil, err
	}
	items = append(items, stray...)

	// Sort newest first across all kinds.
	for i := 1; i < len(items); i++ {
		for j := i; j > 0 && items[j].CreatedAt > items[j-1].CreatedAt; j-- {
			items[j], items[j-1] = items[j-1], items[j]
		}
	}
	return items, nil
}

// UpdateCollabSuggestionStatus updates an external plugin suggestion to accepted or dismissed by a human.
func (s *Store) UpdateCollabSuggestionStatus(
	ctx context.Context,
	suggestionID, status, actor, reason, eventID string,
) (CollabSuggestion, error) {
	if status != "accepted" && status != "dismissed" {
		return CollabSuggestion{}, fmt.Errorf("invalid suggestion status %q", status)
	}
	var updated CollabSuggestion
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var cur CollabSuggestion
		err := tx.QueryRowContext(ctx, `
			SELECT id, iteration_id, task_id, caller_plugin_id, kind, title, body, status, operation_id, created_at, updated_at
			FROM collab_suggestions
			WHERE id = ?`, suggestionID).Scan(
			&cur.ID, &cur.IterationID, &cur.TaskID, &cur.CallerPluginID, &cur.Kind,
			&cur.Title, &cur.Body, &cur.Status, &cur.OperationID, &cur.CreatedAt, &cur.UpdatedAt,
		)
		if errors.Is(err, sql.ErrNoRows) {
			return domain.ErrNotFound
		}
		if err != nil {
			return err
		}
		now := s.NowMs()
		if _, err := tx.ExecContext(ctx, `
			UPDATE collab_suggestions SET status = ?, updated_at = ? WHERE id = ?`,
			status, now, suggestionID); err != nil {
			return err
		}
		cur.Status = status
		cur.UpdatedAt = now
		updated = cur

		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"suggestionId":   suggestionID,
				"callerPluginId": cur.CallerPluginID,
				"status":         status,
				"reason":         strings.TrimSpace(reason),
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: cur.IterationID,
				TaskID:      cur.TaskID,
				Kind:        "collab.suggestion." + status,
				Actor:       actor,
				PayloadJSON: string(payload),
				CreatedAt:   now,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	return updated, err
}

// LoadScopeCommandMetadata extracts recorded prepare/check/post command names and grantId for an iteration.
func (s *Store) LoadScopeCommandMetadata(ctx context.Context, iterationID string) ScopeCommandMetadata {
	var meta ScopeCommandMetadata

	// Check scheduler/workspace/manager config for stored grantId.
	var gid string
	for _, q := range []string{
		`SELECT grant_id FROM iteration_manager_configs WHERE iteration_id = ? AND grant_id <> ''`,
		`SELECT grant_id FROM iteration_dispatch_configs WHERE iteration_id = ? AND grant_id <> ''`,
		`SELECT grant_id FROM iteration_workspaces WHERE iteration_id = ? AND grant_id <> ''`,
	} {
		if err := s.db.QueryRowContext(ctx, q, iterationID).Scan(&gid); err == nil && strings.TrimSpace(gid) != "" {
			meta.GrantID = strings.TrimSpace(gid)
			break
		}
	}

	// Read approved command names from latest approved plan snapshot if present.
	var snapJSON string
	err := s.db.QueryRowContext(ctx, `
		SELECT snapshot_json FROM plan_versions
		WHERE iteration_id = ? AND status = 'approved'
		ORDER BY version_no DESC LIMIT 1`, iterationID).Scan(&snapJSON)
	if err == nil && strings.TrimSpace(snapJSON) != "" {
		var snap struct {
			Scope struct {
				Commands []string `json:"commands"`
			} `json:"scope"`
		}
		if json.Unmarshal([]byte(snapJSON), &snap) == nil && len(snap.Scope.Commands) > 0 {
			meta.Check = snap.Scope.Commands
		}
	}
	return meta
}
