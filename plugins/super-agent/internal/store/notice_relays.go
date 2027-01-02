package store

import "context"

// NoticeRelay is a notice handed to the main agent to tell the user of. Text is what the user gets, as it stands,
// when the main agent does not.
type NoticeRelay struct {
	ID        string
	Text      string
	Title     string
	CreatedAt int64
}

// SaveNoticeRelay records a notice before it is handed over.
func (s *Store) SaveNoticeRelay(ctx context.Context, r NoticeRelay) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO notice_relays (id, text, title, created_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET text = excluded.text, title = excluded.title, created_at = excluded.created_at
	`, r.ID, r.Text, r.Title, r.CreatedAt)
	return err
}

// ListNoticeRelays returns the notices the main agent has not told the user of yet, oldest first.
func (s *Store) ListNoticeRelays(ctx context.Context) ([]NoticeRelay, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, text, title, created_at FROM notice_relays ORDER BY created_at ASC, rowid ASC`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []NoticeRelay
	for rows.Next() {
		var r NoticeRelay
		if err := rows.Scan(&r.ID, &r.Text, &r.Title, &r.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// TakeNoticeRelay removes a notice and says whether it was still there, so that only one caller settles it.
func (s *Store) TakeNoticeRelay(ctx context.Context, id string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM notice_relays WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}
