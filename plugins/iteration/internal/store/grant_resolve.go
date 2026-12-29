package store

import (
	"context"
	"database/sql"
	"strings"
)

// IterationGrant holds the resolved startup scope grant and dispatch context for an iteration.
type IterationGrant struct {
	GrantID       string
	ScopeID       string
	Purpose       string
	Host          string
	Cwd           string
	ParentTopicID string
	Platform      string
	Channel       string
}

// ResolveIterationGrant returns the canonical startup scope grant and dispatch context
// for an iteration. Explicit overrides take precedence when non-empty; otherwise values
// are resolved from DispatchConfig, falling back to ManagerConfig and LandingConfig.
// When GrantID is non-empty and ScopeID is still empty, ScopeID defaults to iterationID.
func (s *Store) ResolveIterationGrant(
	ctx context.Context,
	iterationID string,
	overrideGrantID string,
	overrideScopeID string,
	defaultPurpose string,
) IterationGrant {
	iterID := strings.TrimSpace(iterationID)
	res := IterationGrant{
		GrantID: strings.TrimSpace(overrideGrantID),
		ScopeID: strings.TrimSpace(overrideScopeID),
		Purpose: strings.TrimSpace(defaultPurpose),
	}
	if s == nil || iterID == "" {
		if res.GrantID != "" && res.ScopeID == "" {
			res.ScopeID = iterID
		}
		if res.Host == "" {
			res.Host = "local"
		}
		return res
	}
	if cfg, ok, err := s.GetDispatchConfig(ctx, iterID); err == nil && ok {
		if res.GrantID == "" {
			res.GrantID = strings.TrimSpace(cfg.GrantID)
		}
		if res.ScopeID == "" {
			res.ScopeID = strings.TrimSpace(cfg.ScopeID)
		}
		if res.Purpose == "" {
			res.Purpose = strings.TrimSpace(cfg.Purpose)
		}
		res.Host = strings.TrimSpace(cfg.Host)
		res.Cwd = strings.TrimSpace(cfg.Cwd)
		res.ParentTopicID = strings.TrimSpace(cfg.ParentTopicID)
		res.Platform = strings.TrimSpace(cfg.Platform)
		res.Channel = strings.TrimSpace(cfg.Channel)
	}
	if res.GrantID == "" || res.ScopeID == "" || res.Cwd == "" || res.Platform == "" || res.Channel == "" {
		if mcfg, ok, err := s.GetManagerConfig(ctx, iterID); err == nil && ok {
			if res.GrantID == "" {
				res.GrantID = strings.TrimSpace(mcfg.GrantID)
			}
			if res.ScopeID == "" {
				res.ScopeID = strings.TrimSpace(mcfg.ScopeID)
			}
			if res.Cwd == "" {
				res.Cwd = strings.TrimSpace(mcfg.Cwd)
			}
			if res.Platform == "" {
				res.Platform = strings.TrimSpace(mcfg.Platform)
			}
			if res.Channel == "" {
				res.Channel = strings.TrimSpace(mcfg.Channel)
			}
		}
	}
	if res.GrantID == "" {
		if lcfg, err := s.GetLandingConfig(ctx, iterID); err == nil {
			res.GrantID = strings.TrimSpace(lcfg.GrantID)
			if res.Host == "" {
				res.Host = strings.TrimSpace(lcfg.Host)
			}
			if res.Cwd == "" {
				res.Cwd = strings.TrimSpace(lcfg.RepoRoot)
			}
		}
	}
	if res.ParentTopicID == "" {
		if sess, err := s.GetManagerSession(ctx, iterID); err == nil && strings.TrimSpace(sess.TopicID) != "" {
			res.ParentTopicID = strings.TrimSpace(sess.TopicID)
		}
	}
	if res.GrantID != "" && res.ScopeID == "" {
		res.ScopeID = iterID
	}
	if res.Host == "" {
		res.Host = "local"
	}
	return res
}

// SyncIterationGrantID writes an approved startup scope grant ID back across all
// iteration config tables that exist for iterationID (dispatch, manager, landing), and
// into what it has under way: a directory or a landing is still to be opened with it.
func (s *Store) SyncIterationGrantID(ctx context.Context, iterationID, grantID, scopeID string) error {
	iterID := strings.TrimSpace(iterationID)
	gid := strings.TrimSpace(grantID)
	if s == nil || iterID == "" || gid == "" {
		return nil
	}
	sid := strings.TrimSpace(scopeID)
	if sid == "" {
		sid = iterID
	}
	now := s.NowMs()
	var changed int64
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		for _, q := range []struct {
			sql  string
			args []any
		}{
			{
				sql:  `UPDATE iteration_dispatch_configs SET grant_id = ?, scope_id = CASE WHEN scope_id = '' THEN ? ELSE scope_id END, updated_at = ? WHERE iteration_id = ?`,
				args: []any{gid, sid, now, iterID},
			},
			{
				sql:  `UPDATE iteration_manager_configs SET grant_id = ?, scope_id = CASE WHEN scope_id = '' THEN ? ELSE scope_id END, updated_at = ? WHERE iteration_id = ?`,
				args: []any{gid, sid, now, iterID},
			},
			{
				sql:  `UPDATE landing_configs SET grant_id = ?, updated_at = ? WHERE iteration_id = ?`,
				args: []any{gid, now, iterID},
			},
			{
				sql:  `UPDATE task_workspaces SET grant_id = ? WHERE iteration_id = ?`,
				args: []any{gid, iterID},
			},
			{
				sql:  `UPDATE landing_runs SET grant_id = ? WHERE iteration_id = ?`,
				args: []any{gid, iterID},
			},
		} {
			res, err := tx.ExecContext(ctx, q.sql, q.args...)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n > 0 {
				changed += n
			}
		}
		return askGrantHandoverTx(ctx, tx, iterID)
	})
	if err != nil {
		return err
	}
	if changed > 0 {
		s.notifyChange()
	}
	return nil
}

// ClearIterationGrantID removes a revoked startup scope grant ID from all iteration
// config tables. When revokedGrantID is non-empty, only rows matching that grant ID
// are cleared so an out-of-order revoke for an older grant never wipes a newer grant.
// Returns the affected iteration IDs.
func (s *Store) ClearIterationGrantID(ctx context.Context, iterationID, revokedGrantID string) ([]string, error) {
	iterID := strings.TrimSpace(iterationID)
	gid := strings.TrimSpace(revokedGrantID)
	if s == nil || (iterID == "" && gid == "") {
		return nil, nil
	}
	now := s.NowMs()
	affectedSet := make(map[string]struct{})
	var changed int64
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if iterID != "" {
			for _, tbl := range []string{"iteration_dispatch_configs", "iteration_manager_configs", "landing_configs"} {
				res, err := tx.ExecContext(
					ctx,
					`UPDATE `+tbl+` SET grant_id = '', updated_at = ? WHERE iteration_id = ? AND grant_id <> '' AND (? = '' OR grant_id = ?)`,
					now, iterID, gid, gid,
				)
				if err != nil {
					return err
				}
				if n, _ := res.RowsAffected(); n > 0 {
					changed += n
					affectedSet[iterID] = struct{}{}
				}
			}
			return nil
		}
		for _, tbl := range []string{"iteration_dispatch_configs", "iteration_manager_configs", "landing_configs"} {
			rows, err := tx.QueryContext(ctx, `SELECT iteration_id FROM `+tbl+` WHERE grant_id = ?`, gid)
			if err != nil {
				return err
			}
			for rows.Next() {
				var id string
				if err := rows.Scan(&id); err == nil && strings.TrimSpace(id) != "" {
					affectedSet[strings.TrimSpace(id)] = struct{}{}
				}
			}
			_ = rows.Close()
			res, err := tx.ExecContext(ctx, `UPDATE `+tbl+` SET grant_id = '', updated_at = ? WHERE grant_id = ?`, now, gid)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n > 0 {
				changed += n
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if changed > 0 {
		s.notifyChange()
	}
	out := make([]string, 0, len(affectedSet))
	for id := range affectedSet {
		out = append(out, id)
	}
	return out, nil
}
