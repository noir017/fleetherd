package store

import (
	"context"
	"fmt"
	"strings"
)

// ListHeldSessions lists the sessions that the person has paused or taken over in an iteration that goes on. Each keeps
// its place until it is given back, so whatever comes after it may be waiting for the person as well.
func (s *Store) ListHeldSessions(ctx context.Context, filterIterationID string) ([]PendingDecisionRow, error) {
	filter := strings.TrimSpace(filterIterationID)
	rows, err := s.db.QueryContext(ctx, `
		SELECT h.iteration_id, i.title, h.task_id, t.title, h.topic_id, h.agent_id, h.held, h.since
		FROM (
			SELECT iteration_id, task_id, topic_id, agent_id, state AS held, updated_at AS since
			FROM attempt_sessions WHERE state IN ('paused', 'taken_over')
			UNION ALL
			SELECT iteration_id, task_id, topic_id, agent_id, outcome, updated_at
			FROM verification_runs WHERE outcome IN ('paused', 'taken_over')
		) h
		JOIN iterations i ON i.id = h.iteration_id AND i.status IN ('running', 'paused_scheduling')
		JOIN tasks t ON t.iteration_id = h.iteration_id AND t.id = h.task_id
		WHERE ?1 = '' OR h.iteration_id = ?1
		ORDER BY h.since DESC
	`, filter)
	if err != nil {
		return nil, fmt.Errorf("list held sessions: %w", err)
	}
	defer rows.Close()
	var out []PendingDecisionRow
	for rows.Next() {
		r := PendingDecisionRow{Kind: "held_session", TargetTab: "board"}
		if err := rows.Scan(&r.IterationID, &r.IterationTitle, &r.TaskID, &r.TaskTitle, &r.TopicID, &r.AgentID, &r.Summary, &r.CreatedAt); err != nil {
			return nil, fmt.Errorf("read held session: %w", err)
		}
		r.ID = "held:" + r.TopicID
		out = append(out, r)
	}
	return out, rows.Err()
}
