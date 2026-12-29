package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// SessionOpening is what a session was asked for with: the topics.open params as JSON, the brief included.
type SessionOpening struct {
	TopicKey    string
	IterationID string
	ParamsJSON  string
	Opens       int // calls of topics.open so far; each after the first has an operation id of its own
	Briefs      int // times the brief was sent again
	CreatedAt   int64
}

// SaveSessionOpening records an opening before the gateway is asked. The first one under a key stays; saved says whether
// this was it.
func (s *Store) SaveSessionOpening(ctx context.Context, o SessionOpening) (saved bool, err error) {
	if strings.TrimSpace(o.TopicKey) == "" || strings.TrimSpace(o.IterationID) == "" {
		return false, fmt.Errorf("%w: topicKey and iterationId are required", domain.ErrInvalidInput)
	}
	now := s.NowMs()
	res, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO session_openings (topic_key, iteration_id, params_json, opens, briefs, created_at, updated_at)
		VALUES (?, ?, ?, 1, 0, ?, ?)
	`, o.TopicKey, o.IterationID, o.ParamsJSON, now, now)
	if err != nil {
		return false, fmt.Errorf("save session opening: %w", err)
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// GetSessionOpening returns the opening recorded under a topic key, or domain.ErrNotFound.
func (s *Store) GetSessionOpening(ctx context.Context, topicKey string) (SessionOpening, error) {
	o := SessionOpening{TopicKey: topicKey}
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, params_json, opens, briefs, created_at FROM session_openings WHERE topic_key = ?
	`, topicKey).Scan(&o.IterationID, &o.ParamsJSON, &o.Opens, &o.Briefs, &o.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return SessionOpening{}, fmt.Errorf("%w: session opening %q", domain.ErrNotFound, topicKey)
	}
	if err != nil {
		return SessionOpening{}, fmt.Errorf("get session opening: %w", err)
	}
	return o, nil
}

// CountSessionOpen and CountSessionBrief count a call before it is made, so that no two share an operation id.
func (s *Store) CountSessionOpen(ctx context.Context, topicKey string) (int, error) {
	return s.countSessionCall(ctx, "opens", topicKey)
}

func (s *Store) CountSessionBrief(ctx context.Context, topicKey string) (int, error) {
	return s.countSessionCall(ctx, "briefs", topicKey)
}

func (s *Store) countSessionCall(ctx context.Context, column, topicKey string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx,
		`UPDATE session_openings SET `+column+` = `+column+` + 1, updated_at = ? WHERE topic_key = ? RETURNING `+column,
		s.NowMs(), topicKey).Scan(&n)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, fmt.Errorf("%w: session opening %q", domain.ErrNotFound, topicKey)
	}
	if err != nil {
		return 0, fmt.Errorf("count session call: %w", err)
	}
	return n, nil
}

// ForgetAttemptTurn takes back the turn on record as given to an attempt's session: it is owed its brief.
func (s *Store) ForgetAttemptTurn(ctx context.Context, iterationID, taskID string, attemptNo int) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE attempt_sessions SET last_turn_id = '', updated_at = ? WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, s.NowMs(), iterationID, taskID, attemptNo)
	return err
}

// ForgetVerificationTurn does the same for a reviewer's session.
func (s *Store) ForgetVerificationTurn(ctx context.Context, iterationID, taskID string, verificationNo int) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE verification_runs SET last_turn_id = '', updated_at = ? WHERE iteration_id = ? AND task_id = ? AND verification_no = ?
	`, s.NowMs(), iterationID, taskID, verificationNo)
	return err
}
