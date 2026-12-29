package store

import (
	"context"
	"database/sql"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// SaveRoleCandidates replaces the candidate list for an iteration atomically.
func (s *Store) SaveRoleCandidates(ctx context.Context, iterationID string, candidates []domain.RoleCandidate) error {
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM iteration_roles WHERE iteration_id = ?`, iterationID); err != nil {
			return fmt.Errorf("clear iteration_roles: %w", err)
		}
		for _, c := range candidates {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO iteration_roles (iteration_id, role, ordinal, agent_id, model, thinking)
				VALUES (?, ?, ?, ?, ?, ?)
			`, iterationID, string(c.Role), c.Ordinal, c.AgentID, c.Model, c.Thinking); err != nil {
				return fmt.Errorf("insert role candidate %s[%d]: %w", c.Role, c.Ordinal, err)
			}
		}
		return nil
	})
}

// ListRoleCandidates returns all role candidates for an iteration ordered by role and ordinal.
func (s *Store) ListRoleCandidates(ctx context.Context, iterationID string) ([]domain.RoleCandidate, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT role, ordinal, agent_id, model, thinking
		FROM iteration_roles
		WHERE iteration_id = ?
		ORDER BY role ASC, ordinal ASC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list iteration_roles: %w", err)
	}
	defer rows.Close()

	var out []domain.RoleCandidate
	for rows.Next() {
		var c domain.RoleCandidate
		var role string
		if err := rows.Scan(&role, &c.Ordinal, &c.AgentID, &c.Model, &c.Thinking); err != nil {
			return nil, fmt.Errorf("scan role candidate: %w", err)
		}
		c.Role = domain.RoleName(role)
		out = append(out, c)
	}
	return out, rows.Err()
}
