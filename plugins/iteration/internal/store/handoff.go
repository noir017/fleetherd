package store

import (
	"context"
	"database/sql"
	"fmt"
)

// TaskHandoffBinding records the exact accepted upstream task version, attempt,
// and artifact digest delivered to a downstream task attempt.
type TaskHandoffBinding struct {
	IterationID         string `json:"iterationId"`
	TaskID              string `json:"taskId"`
	AttemptNo           int    `json:"attemptNo"`
	UpstreamTaskID      string `json:"upstreamTaskId"`
	UpstreamTaskVersion int64  `json:"upstreamTaskVersion"`
	UpstreamAttemptNo   int    `json:"upstreamAttemptNo"`
	ArtifactRefID       string `json:"artifactRefId,omitempty"`
	ArtifactDigest      string `json:"artifactDigest,omitempty"`
	BoundAt             int64  `json:"boundAt"`
}

// ListDirectPrerequisiteIDs returns direct upstream task IDs for taskID ordered deterministically.
func (s *Store) ListDirectPrerequisiteIDs(ctx context.Context, iterationID, taskID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT depends_on_task_id
		FROM task_dependencies
		WHERE iteration_id = ? AND task_id = ?
		ORDER BY depends_on_task_id ASC
	`, iterationID, taskID)
	if err != nil {
		return nil, fmt.Errorf("list direct prerequisites: %w", err)
	}
	defer rows.Close()

	var out []string
	for rows.Next() {
		var depID string
		if err := rows.Scan(&depID); err != nil {
			return nil, fmt.Errorf("scan direct prerequisite: %w", err)
		}
		out = append(out, depID)
	}
	return out, rows.Err()
}

// ReplaceHandoffBindings atomically replaces all handoff bindings for a downstream task attempt.
func (s *Store) ReplaceHandoffBindings(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	bindings []TaskHandoffBinding,
) error {
	now := s.NowMs()
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM task_handoff_bindings
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		`, iterationID, taskID, attemptNo); err != nil {
			return fmt.Errorf("clear handoff bindings: %w", err)
		}
		for _, b := range bindings {
			ts := b.BoundAt
			if ts == 0 {
				ts = now
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO task_handoff_bindings (
					iteration_id, task_id, attempt_no,
					upstream_task_id, upstream_task_version, upstream_attempt_no,
					artifact_ref_id, artifact_digest, bound_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
				iterationID, taskID, attemptNo,
				b.UpstreamTaskID, b.UpstreamTaskVersion, b.UpstreamAttemptNo,
				b.ArtifactRefID, b.ArtifactDigest, ts,
			); err != nil {
				return fmt.Errorf("insert handoff binding %s->%s (%s): %w", b.UpstreamTaskID, taskID, b.ArtifactRefID, err)
			}
		}
		return nil
	})
}

// ListHandoffBindings returns all recorded handoff bindings for a downstream task attempt.
func (s *Store) ListHandoffBindings(ctx context.Context, iterationID, taskID string, attemptNo int) ([]TaskHandoffBinding, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, task_id, attempt_no,
		       upstream_task_id, upstream_task_version, upstream_attempt_no,
		       artifact_ref_id, artifact_digest, bound_at
		FROM task_handoff_bindings
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		ORDER BY upstream_task_id ASC, artifact_ref_id ASC
	`, iterationID, taskID, attemptNo)
	if err != nil {
		return nil, fmt.Errorf("list handoff bindings: %w", err)
	}
	defer rows.Close()

	out := make([]TaskHandoffBinding, 0)
	for rows.Next() {
		var b TaskHandoffBinding
		if err := rows.Scan(
			&b.IterationID, &b.TaskID, &b.AttemptNo,
			&b.UpstreamTaskID, &b.UpstreamTaskVersion, &b.UpstreamAttemptNo,
			&b.ArtifactRefID, &b.ArtifactDigest, &b.BoundAt,
		); err != nil {
			return nil, fmt.Errorf("scan handoff binding: %w", err)
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// RebindHandoff has an attempt's bindings name the attempts its prerequisites are accepted with now.
func (s *Store) RebindHandoff(ctx context.Context, iterationID, taskID string, attemptNo int) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE task_handoff_bindings SET upstream_attempt_no = (
		  SELECT u.current_attempt FROM tasks u WHERE u.iteration_id = task_handoff_bindings.iteration_id AND u.id = task_handoff_bindings.upstream_task_id)
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ? AND EXISTS (
		  SELECT 1 FROM tasks u WHERE u.iteration_id = task_handoff_bindings.iteration_id AND u.id = task_handoff_bindings.upstream_task_id AND u.status = 'accepted')
	`, iterationID, taskID, attemptNo)
	if err != nil {
		return fmt.Errorf("rebind handoff: %w", err)
	}
	return nil
}
