package store

import (
	"context"
	"fmt"
	"time"
)

// Sessions that ended longer ago than this are left to the gateway, which ends an idle process after an hour itself.
const closeWithin = 24 * time.Hour

// ListTopicsToClose lists the topics in which nothing is left to do and whose process may still be there: every session
// this plugin had in one is over, or it is the main agent's and its iteration is, and none was closed since.
func (s *Store) ListTopicsToClose(ctx context.Context, limit int) ([]string, error) {
	now := s.NowMs()
	rows, err := s.db.QueryContext(ctx, `
		SELECT t.topic_id
		FROM (
			SELECT topic_id, state IN ('succeeded', 'failed', 'stopped') AS over, finished_at AS at FROM attempt_sessions
			UNION ALL
			SELECT topic_id, outcome IN ('passed', 'rejected', 'waived', 'invalidated', 'failed'), finished_at FROM verification_runs
			UNION ALL
			SELECT topic_id, state IN ('applied', 'escalated', 'failed'), finished_at FROM rework_interventions
			UNION ALL
			SELECT topic_id, state NOT IN ('opening', 'running'), finished_at FROM retrospective_runs
			UNION ALL
			SELECT m.topic_id, it.status IN ('completed', 'terminated'), it.updated_at FROM manager_sessions m JOIN iterations it ON it.id = m.iteration_id
		) t
		LEFT JOIN closed_topics c ON c.topic_id = t.topic_id
		WHERE t.topic_id <> ''
		GROUP BY t.topic_id
		HAVING MIN(t.over) = 1 AND MAX(t.at) > COALESCE(MAX(c.closed_at), 0) AND MAX(t.at) > ? AND MAX(t.at) <= ?
		ORDER BY MAX(t.at) LIMIT ?
	`, now-closeWithin.Milliseconds(), now-closeAfter.Milliseconds(), limit)
	if err != nil {
		return nil, fmt.Errorf("list topics to close: %w", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// closeAfter leaves whoever hears of the end the time to close the session itself.
const closeAfter = 10 * time.Second

// MarkTopicClosed records that the process of a topic was ended, or is not there any more.
func (s *Store) MarkTopicClosed(ctx context.Context, topicID string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO closed_topics (topic_id, closed_at) VALUES (?, ?) ON CONFLICT(topic_id) DO UPDATE SET closed_at = excluded.closed_at
	`, topicID, s.NowMs())
	if err != nil {
		return fmt.Errorf("mark topic closed: %w", err)
	}
	return nil
}
