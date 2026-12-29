package store

import (
	"context"
	"database/sql"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// ListEdges returns all dependency edges for an iteration in deterministic order.
func (s *Store) ListEdges(ctx context.Context, iterationID string) ([]domain.TaskEdge, error) {
	return listEdgesQuery(ctx, s.db, iterationID)
}

// ListEdgesTx returns all dependency edges for an iteration inside an existing transaction.
func (s *Store) ListEdgesTx(ctx context.Context, tx *sql.Tx, iterationID string) ([]domain.TaskEdge, error) {
	return listEdgesQuery(ctx, tx, iterationID)
}

func listEdgesTx(ctx context.Context, tx *sql.Tx, iterationID string) ([]domain.TaskEdge, error) {
	return listEdgesQuery(ctx, tx, iterationID)
}

func listEdgesQuery(ctx context.Context, q queryExecer, iterationID string) ([]domain.TaskEdge, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT iteration_id, task_id, depends_on_task_id, created_at
		FROM task_dependencies
		WHERE iteration_id = ?
		ORDER BY task_id ASC, depends_on_task_id ASC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list edges: %w", err)
	}
	defer rows.Close()

	var out []domain.TaskEdge
	for rows.Next() {
		var e domain.TaskEdge
		if err := rows.Scan(&e.IterationID, &e.TaskID, &e.DependsOnTaskID, &e.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan edge: %w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// ReplaceEdgesTx replaces the full edge set of an iteration inside tx.
func (s *Store) ReplaceEdgesTx(ctx context.Context, tx *sql.Tx, iterationID string, edges []domain.TaskEdge) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM task_dependencies WHERE iteration_id = ?`, iterationID); err != nil {
		return fmt.Errorf("clear edges: %w", err)
	}
	now := s.NowMs()
	for _, e := range edges {
		ts := e.CreatedAt
		if ts == 0 {
			ts = now
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO task_dependencies (iteration_id, task_id, depends_on_task_id, created_at)
			VALUES (?, ?, ?, ?)
		`, iterationID, e.TaskID, e.DependsOnTaskID, ts); err != nil {
			return fmt.Errorf("insert edge %s->%s: %w", e.DependsOnTaskID, e.TaskID, err)
		}
	}
	return nil
}
