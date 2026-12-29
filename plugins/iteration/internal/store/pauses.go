package store

import (
	"context"
	"fmt"
)

// StoppedByPause reports whether it was an immediate pause of the whole iteration that stopped the turn a topic had from
// startedAt to endedAt (0: not known). A person who pauses everything has said nothing about that one job, and by the
// time the end of the turn is dealt with the iteration may be running again.
func (s *Store) StoppedByPause(ctx context.Context, iterationID, topicID string, startedAt, endedAt int64) (bool, error) {
	if endedAt <= 0 {
		endedAt = s.NowMs()
	}
	var n int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(1)
		FROM iteration_pause_sessions ps
		JOIN iteration_pause_records r ON r.pause_id = ps.pause_id
		WHERE ps.iteration_id = ? AND ps.topic_id = ? AND ps.pause_action = ? AND r.paused_at BETWEEN ? AND ?
	`, iterationID, topicID, string(PauseActionPaused), startedAt, endedAt).Scan(&n)
	if err != nil {
		return false, fmt.Errorf("look for the pause that stopped a turn: %w", err)
	}
	return n > 0, nil
}
