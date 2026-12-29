package store

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// StrayFiles is what an agent left in a directory that was not its own.
type StrayFiles struct {
	TopicKey    string
	IterationID string
	Title       string
	Host        string
	Dir         string
	Files       []string // empty when nobody could look
}

// SaveStrayFiles records them for the person; found again under the same key, they take the place of what was there.
func (s *Store) SaveStrayFiles(ctx context.Context, f StrayFiles) error {
	raw, err := json.Marshal(f.Files)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO stray_files (topic_key, iteration_id, title, host, dir, files_json, found_at) VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(topic_key) DO UPDATE SET files_json = excluded.files_json, found_at = excluded.found_at, seen_at = 0
	`, f.TopicKey, f.IterationID, f.Title, f.Host, f.Dir, string(raw), s.NowMs())
	if err != nil {
		return fmt.Errorf("save stray files: %w", err)
	}
	return nil
}

// listStrayFiles are the rows of "waiting for me" about them.
func (s *Store) listStrayFiles(ctx context.Context, iterationID string) ([]PendingDecisionRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT f.topic_key, f.iteration_id, it.title, f.title, f.dir, f.files_json, f.found_at
		FROM stray_files f JOIN iterations it ON it.id = f.iteration_id
		WHERE f.seen_at = 0 AND (?1 = '' OR f.iteration_id = ?1)
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list stray files: %w", err)
	}
	defer rows.Close()
	var out []PendingDecisionRow
	for rows.Next() {
		r := PendingDecisionRow{Kind: "stray_files", TargetTab: "board", CanInline: true}
		var files string
		if err := rows.Scan(&r.RequestID, &r.IterationID, &r.IterationTitle, &r.Summary, &r.BlockingDir, &files, &r.CreatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(files), &r.Reasons); err != nil {
			return nil, err
		}
		r.ID = "stray:" + r.RequestID
		out = append(out, r)
	}
	return out, rows.Err()
}

// StrayFilesSeen takes them off the person's list.
func (s *Store) StrayFilesSeen(ctx context.Context, topicKey string) error {
	res, err := s.db.ExecContext(ctx, `UPDATE stray_files SET seen_at = ? WHERE topic_key = ?`, s.NowMs(), strings.TrimSpace(topicKey))
	if err != nil {
		return fmt.Errorf("stray files seen: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		return fmt.Errorf("%w: stray files of %q", domain.ErrNotFound, topicKey)
	}
	return nil
}
