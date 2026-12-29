package store

import "context"

// HeldWork is work that is accepted and landed, but on a branch of its own: the target branch does not have it yet.
type HeldWork struct {
	Branch    string   `json:"branch"`
	TargetRef string   `json:"targetRef"`
	TaskIDs   []string `json:"taskIds"`
}

// HeldTasks lists the tasks that have landed on hold's branch since it is held.
func (s *Store) HeldTasks(ctx context.Context, hold LandingFallbackHold) ([]string, error) {
	return s.ids(ctx, `
		SELECT r.task_id FROM landing_runs r JOIN landing_checkout_attempts c ON c.run_id = r.id
		WHERE r.iteration_id = ? AND r.state = 'landed' AND c.fallback_branch = ? AND r.finished_at >= ?
		GROUP BY r.task_id ORDER BY MIN(r.finished_at), r.task_id
	`, hold.IterationID, hold.FallbackBranch, hold.CreatedAt)
}

// HeldWork returns what the target branch of each iteration does not have yet; of one iteration when it is named.
func (s *Store) HeldWork(ctx context.Context, iterationID string) (map[string]*HeldWork, error) {
	holds, err := s.ListActiveLandingFallbackHolds(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]*HeldWork, len(holds))
	for _, h := range holds {
		ids, err := s.HeldTasks(ctx, h)
		if err != nil {
			return nil, err
		}
		out[h.IterationID] = &HeldWork{Branch: h.FallbackBranch, TargetRef: h.TargetRef, TaskIDs: ids}
	}
	return out, nil
}
