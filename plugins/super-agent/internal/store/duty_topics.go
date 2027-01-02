package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

// A duty topic's life: opened but not yet given its batch, at work on it, and how that ended.
const (
	DutyTopicOpen   = "open"
	DutyTopicActive = "active"
	DutyTopicDone   = "done"
	DutyTopicFailed = "failed"
)

// DutyTopic is the topic one duty batch was handled in.
type DutyTopic struct {
	TopicID       string `json:"topicId"`
	TopicKey      string `json:"topicKey"`
	BatchID       string `json:"batchId"`
	Title         string `json:"title"`
	Status        string `json:"status"`
	Notices       int    `json:"notices"`
	NoticeSummary string `json:"noticeSummary,omitempty"`
	ArchiveAfter  int64  `json:"archiveAfter,omitempty"`
	ArchivedAt    int64  `json:"archivedAt,omitempty"`
	CreatedAt     int64  `json:"createdAt"`
	UpdatedAt     int64  `json:"updatedAt"`
}

const dutyTopicColumns = `topic_id, topic_key, batch_id, title, status, notices, notice_summary, archive_after, archived_at, created_at, updated_at`

func scanDutyTopic(row interface{ Scan(...any) error }) (DutyTopic, error) {
	var t DutyTopic
	err := row.Scan(&t.TopicID, &t.TopicKey, &t.BatchID, &t.Title, &t.Status, &t.Notices, &t.NoticeSummary,
		&t.ArchiveAfter, &t.ArchivedAt, &t.CreatedAt, &t.UpdatedAt)
	return t, err
}

// SaveDutyTopic inserts or replaces a duty topic; CreatedAt is kept from the first save.
func (s *Store) SaveDutyTopic(ctx context.Context, t DutyTopic) error {
	id := CanonicalConversationKey(t.TopicID)
	if id == "" {
		return errors.New("duty topic id is required")
	}
	now := s.now()
	if t.CreatedAt <= 0 {
		t.CreatedAt = now
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO duty_topics (`+dutyTopicColumns+`)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(topic_id) DO UPDATE SET
			topic_key = excluded.topic_key,
			batch_id = excluded.batch_id,
			title = excluded.title,
			status = excluded.status,
			notices = excluded.notices,
			notice_summary = excluded.notice_summary,
			archive_after = excluded.archive_after,
			archived_at = excluded.archived_at,
			updated_at = excluded.updated_at
	`, id, t.TopicKey, t.BatchID, t.Title, t.Status, t.Notices, t.NoticeSummary, t.ArchiveAfter, t.ArchivedAt, t.CreatedAt, now)
	if err != nil {
		return fmt.Errorf("save duty topic: %w", err)
	}
	return nil
}

// GetDutyTopic looks a duty topic up by any form of its topic ID.
func (s *Store) GetDutyTopic(ctx context.Context, topicID string) (DutyTopic, bool, error) {
	id := CanonicalConversationKey(topicID)
	if id == "" {
		return DutyTopic{}, false, nil
	}
	return dutyTopicRow(s.db.QueryRowContext(ctx, `SELECT `+dutyTopicColumns+` FROM duty_topics WHERE topic_id = ?`, id))
}

// LatestDutyTopic returns the duty topic opened last.
func (s *Store) LatestDutyTopic(ctx context.Context) (DutyTopic, bool, error) {
	return dutyTopicRow(s.db.QueryRowContext(ctx, `SELECT `+dutyTopicColumns+` FROM duty_topics ORDER BY created_at DESC, rowid DESC LIMIT 1`))
}

func dutyTopicRow(row *sql.Row) (DutyTopic, bool, error) {
	t, err := scanDutyTopic(row)
	if errors.Is(err, sql.ErrNoRows) {
		return DutyTopic{}, false, nil
	}
	return t, err == nil, err
}

// AddDutyTopicNotice counts one notice sent to the user while the topic's batch was handled.
func (s *Store) AddDutyTopicNotice(ctx context.Context, topicID, summary string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE duty_topics SET
			notices = notices + 1,
			notice_summary = CASE WHEN notice_summary = '' THEN ? ELSE notice_summary END,
			updated_at = ?
		WHERE topic_id = ? AND status = ?
	`, strings.TrimSpace(summary), s.now(), CanonicalConversationKey(topicID), DutyTopicActive)
	return err
}

// ListDueDutyTopicArchives returns finished duty topics whose time to be put away has come.
func (s *Store) ListDueDutyTopicArchives(ctx context.Context, nowMs int64) ([]DutyTopic, error) {
	if nowMs <= 0 {
		nowMs = s.now()
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+dutyTopicColumns+` FROM duty_topics
		WHERE status = ? AND archived_at = 0 AND archive_after > 0 AND archive_after <= ?
		ORDER BY created_at ASC LIMIT 200
	`, DutyTopicDone, nowMs)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []DutyTopic
	for rows.Next() {
		t, err := scanDutyTopic(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// HasPendingDutyTopicArchives says whether any finished duty topic is still to be put away.
func (s *Store) HasPendingDutyTopicArchives(ctx context.Context) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM duty_topics WHERE status = ? AND archived_at = 0 AND archive_after > 0
	`, DutyTopicDone).Scan(&n)
	return n > 0, err
}
