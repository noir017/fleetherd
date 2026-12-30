package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// BoardTaskAttemptBrief holds the latest execution session metadata for one task on the board.
type BoardTaskAttemptBrief struct {
	TaskID    string
	AttemptNo int
	AgentID   string
	TopicID   string
	State     string
	// What came of the latest attempt, so a row can say where it stopped without a per-task request.
	OutcomeReason     string
	TurnFailureReason string
	ReceiptSummary    string
	ReceiptAt         int64
	FinishedAt        int64
	AttemptStatus     string
	AttemptSummary    string
	ErrorMessage      string
}

// BoardTaskVerificationBrief holds the latest verification verdict and rejection count for one task.
type BoardTaskVerificationBrief struct {
	TaskID         string
	TopicID        string
	AgentID        string
	Outcome        VerificationOutcome
	OutcomeReason  string
	VerdictSummary string
	RejectedCount  int
}

// BoardTaskAcceptanceBrief holds the latest acceptance record metadata for one task.
type BoardTaskAcceptanceBrief struct {
	TaskID           string
	Status           AcceptanceStatus
	Reason           string
	TriggersJSON     string
	ChangedFilesJSON string
	RejectedCount    int
	AcceptedAnyway   bool
	LandingStatus    string
}

// BoardTaskGitBrief is the latest git record of a task: what it changed and the commit it ended on.
type BoardTaskGitBrief struct {
	ChangedFilesJSON string
	BaseCommit       string
	HeadCommit       string
}

// UpdateTaskPriority updates a task's priority atomically and appends an audit event.
// When expectedVersion > 0, it enforces optimistic concurrency against tasks.version.
func (s *Store) UpdateTaskPriority(
	ctx context.Context,
	iterationID, taskID string,
	expectedVersion int64,
	priority int,
	eventID, actor string,
) (domain.Task, error) {
	var updated domain.Task
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := getTaskTx(ctx, tx, iterationID, taskID)
		if err != nil {
			return err
		}
		if expectedVersion > 0 && cur.Version != expectedVersion {
			return fmt.Errorf("%w: task %s/%s expected version %d", domain.ErrVersionConflict, iterationID, taskID, expectedVersion)
		}
		now := s.NowMs()
		res, err := tx.ExecContext(ctx, `
			UPDATE tasks
			SET priority = ?, version = version + 1, updated_at = ?
			WHERE iteration_id = ? AND id = ? AND version = ?
		`, priority, now, iterationID, taskID, cur.Version)
		if err != nil {
			return fmt.Errorf("update task priority: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("%w: task %s/%s version changed concurrently", domain.ErrVersionConflict, iterationID, taskID)
		}
		if eventID != "" {
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				TaskID:      taskID,
				Kind:        "task.priority_changed",
				Actor:       actor,
				PayloadJSON: fmt.Sprintf(`{"from":%d,"to":%d}`, cur.Priority, priority),
			}); err != nil {
				return err
			}
		}
		if _, err := s.RefreshPlanFingerprintTx(ctx, tx, iterationID); err != nil {
			return err
		}
		updated, err = getTaskTx(ctx, tx, iterationID, taskID)
		return err
	})
	return updated, err
}

// ListLatestAttemptBriefsByIteration returns the latest attempt session summary per task in one query.
func (s *Store) ListLatestAttemptBriefsByIteration(ctx context.Context, iterationID string) (map[string]BoardTaskAttemptBrief, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT a.task_id, a.attempt_no, a.agent_id, a.topic_id, a.state,
			a.outcome_reason, a.turn_failure_reason, a.receipt_summary, a.receipt_at, a.finished_at,
			COALESCE(t.status, ''), COALESCE(t.summary, ''), COALESCE(t.error_message, '')
		FROM attempt_sessions a
		INNER JOIN (
			SELECT task_id, MAX(attempt_no) AS max_no
			FROM attempt_sessions
			WHERE iteration_id = ?
			GROUP BY task_id
		) m ON a.task_id = m.task_id AND a.attempt_no = m.max_no
		LEFT JOIN task_attempts t ON t.iteration_id = a.iteration_id AND t.task_id = a.task_id AND t.attempt_no = a.attempt_no
		WHERE a.iteration_id = ?
	`, iterationID, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list latest attempt briefs: %w", err)
	}
	defer rows.Close()

	out := make(map[string]BoardTaskAttemptBrief)
	for rows.Next() {
		var b BoardTaskAttemptBrief
		if err := rows.Scan(&b.TaskID, &b.AttemptNo, &b.AgentID, &b.TopicID, &b.State,
			&b.OutcomeReason, &b.TurnFailureReason, &b.ReceiptSummary, &b.ReceiptAt, &b.FinishedAt,
			&b.AttemptStatus, &b.AttemptSummary, &b.ErrorMessage); err != nil {
			return nil, fmt.Errorf("scan attempt brief: %w", err)
		}
		out[b.TaskID] = b
	}
	return out, rows.Err()
}

// ListLatestVerificationBriefsByIteration returns the latest verification run and rejection count per task.
func (s *Store) ListLatestVerificationBriefsByIteration(ctx context.Context, iterationID string) (map[string]BoardTaskVerificationBrief, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT v.task_id, v.topic_id, v.agent_id, v.outcome, v.outcome_reason, v.verdict_summary,
			(SELECT COUNT(*) FROM verification_runs r
			 WHERE r.iteration_id = v.iteration_id AND r.task_id = v.task_id AND r.outcome IN ('rejected', 'failed')) AS rejected_cnt
		FROM verification_runs v
		INNER JOIN (
			SELECT task_id, MAX(verification_no) AS max_no
			FROM verification_runs
			WHERE iteration_id = ?
			GROUP BY task_id
		) m ON v.task_id = m.task_id AND v.verification_no = m.max_no
		WHERE v.iteration_id = ?
	`, iterationID, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list latest verification briefs: %w", err)
	}
	defer rows.Close()

	out := make(map[string]BoardTaskVerificationBrief)
	for rows.Next() {
		var b BoardTaskVerificationBrief
		var outcome string
		if err := rows.Scan(&b.TaskID, &b.TopicID, &b.AgentID, &outcome, &b.OutcomeReason, &b.VerdictSummary, &b.RejectedCount); err != nil {
			return nil, fmt.Errorf("scan verification brief: %w", err)
		}
		b.Outcome = VerificationOutcome(outcome)
		out[b.TaskID] = b
	}
	return out, rows.Err()
}

// ListLatestAcceptanceBriefsByIteration returns the latest acceptance record and rejection count per task.
func (s *Store) ListLatestAcceptanceBriefsByIteration(ctx context.Context, iterationID string) (map[string]BoardTaskAcceptanceBrief, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT a.task_id, a.status, a.reason, a.triggers_json, a.changed_files_json, a.decision_source, a.verification_outcome, a.landing_status,
			(SELECT COUNT(*) FROM acceptance_records r
			 WHERE r.iteration_id = a.iteration_id AND r.task_id = a.task_id AND r.status = 'rejected') AS rejected_cnt
		FROM acceptance_records a
		INNER JOIN (
			SELECT task_id, MAX(acceptance_no) AS max_no
			FROM acceptance_records
			WHERE iteration_id = ?
			GROUP BY task_id
		) m ON a.task_id = m.task_id AND a.acceptance_no = m.max_no
		WHERE a.iteration_id = ?
	`, iterationID, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list latest acceptance briefs: %w", err)
	}
	defer rows.Close()

	out := make(map[string]BoardTaskAcceptanceBrief)
	for rows.Next() {
		var b BoardTaskAcceptanceBrief
		var status, source, outcome string
		if err := rows.Scan(&b.TaskID, &status, &b.Reason, &b.TriggersJSON, &b.ChangedFilesJSON, &source, &outcome, &b.LandingStatus, &b.RejectedCount); err != nil {
			return nil, fmt.Errorf("scan acceptance brief: %w", err)
		}
		b.Status = AcceptanceStatus(status)
		b.AcceptedAnyway = AcceptanceRecord{Status: b.Status, DecisionSource: source, VerificationOutcome: VerificationOutcome(outcome)}.AcceptedAnyway()
		out[b.TaskID] = b
	}
	return out, rows.Err()
}

// ListTaskAcceptanceOverridesByIteration returns all task-level acceptance overrides for an iteration.
func (s *Store) ListTaskAcceptanceOverridesByIteration(ctx context.Context, iterationID string) (map[string]TaskAcceptanceOverride, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, task_id, human_decision, human_reason, human_updated_by, human_updated_at,
			agent_escalated, agent_escalation_role, agent_escalation_reason, agent_escalated_by,
			agent_escalated_at, agent_escalation_manifest_hash,
			nl_rule_judgment, nl_rule_reason, nl_rule_judged_by, nl_rule_judged_at, nl_rule_manifest_hash
		FROM task_acceptance_overrides
		WHERE iteration_id = ?
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list task acceptance overrides: %w", err)
	}
	defer rows.Close()

	out := make(map[string]TaskAcceptanceOverride)
	for rows.Next() {
		var o TaskAcceptanceOverride
		var humanDec, nlJudge string
		var escalated int
		if err := rows.Scan(
			&o.IterationID, &o.TaskID, &humanDec, &o.HumanReason, &o.HumanUpdatedBy, &o.HumanUpdatedAt,
			&escalated, &o.AgentEscalationRole, &o.AgentEscalationReason, &o.AgentEscalatedBy,
			&o.AgentEscalatedAt, &o.AgentEscalationManifestHash,
			&nlJudge, &o.NLRuleReason, &o.NLRuleJudgedBy, &o.NLRuleJudgedAt, &o.NLRuleManifestHash,
		); err != nil {
			return nil, fmt.Errorf("scan task acceptance override: %w", err)
		}
		o.HumanDecision = TaskAcceptanceHumanDecision(humanDec)
		o.AgentEscalated = escalated != 0
		o.NLRuleJudgment = NLRuleJudgment(nlJudge)
		out[o.TaskID] = o
	}
	return out, rows.Err()
}

// ListLatestGitBriefsByIteration returns the latest git record of every task in one query.
func (s *Store) ListLatestGitBriefsByIteration(ctx context.Context, iterationID string) (map[string]BoardTaskGitBrief, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT g.task_id, g.changed_files_json, g.base_commit, g.head_commit
		FROM task_git_records g
		INNER JOIN (
			SELECT task_id, MAX(attempt_no) AS max_no
			FROM task_git_records
			WHERE iteration_id = ?
			GROUP BY task_id
		) m ON g.task_id = m.task_id AND g.attempt_no = m.max_no
		WHERE g.iteration_id = ?
	`, iterationID, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list latest git briefs: %w", err)
	}
	defer rows.Close()

	out := make(map[string]BoardTaskGitBrief)
	for rows.Next() {
		var taskID string
		var b BoardTaskGitBrief
		if err := rows.Scan(&taskID, &b.ChangedFilesJSON, &b.BaseCommit, &b.HeadCommit); err != nil {
			return nil, fmt.Errorf("scan git brief: %w", err)
		}
		out[taskID] = b
	}
	return out, rows.Err()
}

func (s *Store) GetIterationMainTopicID(ctx context.Context, iterationID string) string {
	var topicID string
	err := s.db.QueryRowContext(ctx, `
		SELECT topic_id FROM manager_sessions
		WHERE iteration_id = ? AND topic_id != ''
		ORDER BY updated_at DESC LIMIT 1
	`, iterationID).Scan(&topicID)
	if err == nil && strings.TrimSpace(topicID) != "" {
		return strings.TrimSpace(topicID)
	}
	err = s.db.QueryRowContext(ctx, `
		SELECT parent_topic_id FROM iteration_dispatch_configs
		WHERE iteration_id = ? AND parent_topic_id != ''
		LIMIT 1
	`, iterationID).Scan(&topicID)
	if err == nil && strings.TrimSpace(topicID) != "" {
		return strings.TrimSpace(topicID)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return ""
	}
	return ""
}

// GetIterationLatestAttemptTopicID returns the most recent owned task attempt topicId for an iteration.
func (s *Store) GetIterationLatestAttemptTopicID(ctx context.Context, iterationID string) string {
	var topicID string
	err := s.db.QueryRowContext(ctx, `
		SELECT topic_id FROM attempt_sessions
		WHERE iteration_id = ? AND topic_id != ''
		ORDER BY updated_at DESC LIMIT 1
	`, iterationID).Scan(&topicID)
	if err == nil && strings.TrimSpace(topicID) != "" {
		return strings.TrimSpace(topicID)
	}
	return ""
}
