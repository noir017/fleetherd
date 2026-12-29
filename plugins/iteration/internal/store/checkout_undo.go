package store

import "context"

// CheckoutUndo is a fast-forward of a directory the person works in that is not known to be through.
type CheckoutUndo struct {
	RepoKey      string
	MergedCommit string
	IterationID  string
	Host         string
	RepoRoot     string
	CheckoutDir  string // relative to RepoRoot
}

func (s *Store) SaveCheckoutUndo(ctx context.Context, u CheckoutUndo) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT OR REPLACE INTO landing_checkout_undos (repo_key, merged_commit, iteration_id, host, repo_root, checkout_dir, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`, u.RepoKey, u.MergedCommit, u.IterationID, u.Host, u.RepoRoot, u.CheckoutDir, s.NowMs())
	return err
}

func (s *Store) DropCheckoutUndo(ctx context.Context, u CheckoutUndo) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM landing_checkout_undos WHERE repo_key = ? AND merged_commit = ?`, u.RepoKey, u.MergedCommit)
	return err
}

// ListCheckoutUndos lists those of an iteration, or of all, or of a repository's target branch.
func (s *Store) ListCheckoutUndos(ctx context.Context, iterationID, repoKey string) ([]CheckoutUndo, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT repo_key, merged_commit, iteration_id, host, repo_root, checkout_dir FROM landing_checkout_undos
		WHERE (? = '' OR iteration_id = ?) AND (? = '' OR repo_key = ?) ORDER BY created_at DESC
	`, iterationID, iterationID, repoKey, repoKey)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CheckoutUndo
	for rows.Next() {
		var u CheckoutUndo
		if err := rows.Scan(&u.RepoKey, &u.MergedCommit, &u.IterationID, &u.Host, &u.RepoRoot, &u.CheckoutDir); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}
