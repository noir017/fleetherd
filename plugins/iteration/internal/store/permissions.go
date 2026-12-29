package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// PermissionWaitStatus tracks the lifecycle of one gateway human permission prompt for a task attempt.
type PermissionWaitStatus string

const (
	PermissionWaitWaiting     PermissionWaitStatus = "waiting"
	PermissionWaitApproved    PermissionWaitStatus = "approved"
	PermissionWaitDenied      PermissionWaitStatus = "denied"
	PermissionWaitTimeout     PermissionWaitStatus = "timeout"
	PermissionWaitCancelled   PermissionWaitStatus = "cancelled"
	PermissionWaitUnavailable PermissionWaitStatus = "unavailable"
	PermissionWaitInterrupted PermissionWaitStatus = "interrupted"
)

// IsBlockingOutcome reports whether this permission outcome requires human attention and must not trigger
// missing-receipt reminders, rework counting, or agent failover.
func (s PermissionWaitStatus) IsBlockingOutcome() bool {
	switch s {
	case PermissionWaitDenied, PermissionWaitTimeout, PermissionWaitUnavailable:
		return true
	default:
		return false
	}
}

// PermissionWait persists one read-only gateway permission wait record for an iteration work session.
type PermissionWait struct {
	ID            int64                `json:"id"`
	RequestID     string               `json:"requestId"`
	IterationID   string               `json:"iterationId"`
	TaskID        string               `json:"taskId"`
	AttemptNo     int                  `json:"attemptNo"`
	TopicID       string               `json:"topicId"`
	TurnID        string               `json:"turnId,omitempty"`
	AgentID       string               `json:"agentId"`
	Summary       string               `json:"summary"`
	Status        PermissionWaitStatus `json:"status"`
	Scope         string               `json:"scope,omitempty"`
	Reason        string               `json:"reason,omitempty"`
	RetryGuidance string               `json:"retryGuidance,omitempty"`
	ReworkExempt  bool                 `json:"reworkExempt"`
	NoFailover    bool                 `json:"noFailover"`
	ReviewMode    string               `json:"reviewMode"`
	AskedAt       int64                `json:"askedAt"`
	ExpiresAt     int64                `json:"expiresAt,omitempty"`
	ResolvedAt    int64                `json:"resolvedAt,omitempty"`
	CreatedAt     int64                `json:"createdAt"`
	UpdatedAt     int64                `json:"updatedAt"`
}

const permissionWaitColumns = `
	id, request_id, iteration_id, task_id, attempt_no, topic_id, turn_id, agent_id,
	summary, status, scope, reason, retry_guidance, rework_exempt, no_failover,
	review_mode, asked_at, expires_at, resolved_at, created_at, updated_at
`

func scanPermissionWait(row interface{ Scan(...any) error }) (PermissionWait, error) {
	var p PermissionWait
	var status string
	var reworkExempt, noFailover int
	err := row.Scan(
		&p.ID, &p.RequestID, &p.IterationID, &p.TaskID, &p.AttemptNo, &p.TopicID, &p.TurnID, &p.AgentID,
		&p.Summary, &status, &p.Scope, &p.Reason, &p.RetryGuidance, &reworkExempt, &noFailover,
		&p.ReviewMode, &p.AskedAt, &p.ExpiresAt, &p.ResolvedAt, &p.CreatedAt, &p.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return PermissionWait{}, domain.ErrNotFound
		}
		return PermissionWait{}, err
	}
	p.Status = PermissionWaitStatus(status)
	p.ReworkExempt = reworkExempt != 0
	p.NoFailover = noFailover != 0
	return p, nil
}

// RecordPermissionWaiting inserts a waiting permission record idempotently by request_id.
// Returns (record, created, error). If request_id already exists, returns the existing row without overwriting.
func (s *Store) RecordPermissionWaiting(ctx context.Context, p PermissionWait) (PermissionWait, bool, error) {
	if strings.TrimSpace(p.RequestID) == "" || strings.TrimSpace(p.IterationID) == "" ||
		strings.TrimSpace(p.TaskID) == "" || strings.TrimSpace(p.TopicID) == "" {
		return PermissionWait{}, false, fmt.Errorf("%w: requestId, iterationId, taskId, and topicId are required", domain.ErrInvalidInput)
	}
	now := s.now().UnixMilli()
	if p.AskedAt == 0 {
		p.AskedAt = now
	}
	if p.ReviewMode == "" {
		p.ReviewMode = "human_only"
	}
	if p.Summary == "" {
		p.Summary = "tool permission request"
	}
	var out PermissionWait
	var created bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		existing, err := scanPermissionWait(tx.QueryRowContext(ctx,
			`SELECT `+permissionWaitColumns+` FROM permission_waits WHERE request_id = ?`, p.RequestID))
		if err == nil {
			out = existing
			created = false
			return nil
		}
		if !errors.Is(err, domain.ErrNotFound) {
			return err
		}
		res, err := tx.ExecContext(ctx, `
			INSERT INTO permission_waits (
				request_id, iteration_id, task_id, attempt_no, topic_id, turn_id, agent_id,
				summary, status, scope, reason, retry_guidance, rework_exempt, no_failover,
				review_mode, asked_at, expires_at, resolved_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', 1, 1, ?, ?, ?, 0, ?, ?)`,
			p.RequestID, p.IterationID, p.TaskID, p.AttemptNo, p.TopicID, p.TurnID, p.AgentID,
			p.Summary, string(PermissionWaitWaiting), p.ReviewMode, p.AskedAt, p.ExpiresAt, now, now,
		)
		if err != nil {
			return err
		}
		id, _ := res.LastInsertId()
		out = p
		out.ID = id
		out.Status = PermissionWaitWaiting
		out.ReworkExempt = true
		out.NoFailover = true
		out.CreatedAt = now
		out.UpdatedAt = now
		created = true
		return nil
	})
	return out, created, err
}

// ResolvePermissionWait transitions a permission wait record to a terminal outcome idempotently.
// If the waiting record was missed, inserts the resolved record directly so no outcome is lost.
func (s *Store) ResolvePermissionWait(
	ctx context.Context,
	p PermissionWait,
) (PermissionWait, bool, error) {
	if strings.TrimSpace(p.RequestID) == "" || p.Status == "" || p.Status == PermissionWaitWaiting {
		return PermissionWait{}, false, fmt.Errorf("%w: requestId and terminal status are required", domain.ErrInvalidInput)
	}
	now := s.now().UnixMilli()
	if p.ResolvedAt == 0 {
		p.ResolvedAt = now
	}
	if p.AskedAt == 0 {
		p.AskedAt = p.ResolvedAt
	}
	if p.ReviewMode == "" {
		p.ReviewMode = "human_only"
	}
	if p.Summary == "" {
		p.Summary = "tool permission request"
	}

	var out PermissionWait
	var changed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		existing, err := scanPermissionWait(tx.QueryRowContext(ctx,
			`SELECT `+permissionWaitColumns+` FROM permission_waits WHERE request_id = ?`, p.RequestID))
		if err == nil {
			if existing.Status != PermissionWaitWaiting {
				out = existing
				changed = false
				return nil
			}
			_, err = tx.ExecContext(ctx, `
				UPDATE permission_waits
				SET status = ?, scope = ?, reason = ?, retry_guidance = ?, resolved_at = ?, updated_at = ?
				WHERE request_id = ? AND status = ?`,
				string(p.Status), p.Scope, p.Reason, p.RetryGuidance, p.ResolvedAt, now,
				p.RequestID, string(PermissionWaitWaiting),
			)
			if err != nil {
				return err
			}
			existing.Status = p.Status
			existing.Scope = p.Scope
			existing.Reason = p.Reason
			existing.RetryGuidance = p.RetryGuidance
			existing.ResolvedAt = p.ResolvedAt
			existing.UpdatedAt = now
			out = existing
			changed = true
			return nil
		}
		if !errors.Is(err, domain.ErrNotFound) {
			return err
		}
		if strings.TrimSpace(p.IterationID) == "" || strings.TrimSpace(p.TaskID) == "" || strings.TrimSpace(p.TopicID) == "" {
			return domain.ErrNotFound
		}
		res, err := tx.ExecContext(ctx, `
			INSERT INTO permission_waits (
				request_id, iteration_id, task_id, attempt_no, topic_id, turn_id, agent_id,
				summary, status, scope, reason, retry_guidance, rework_exempt, no_failover,
				review_mode, asked_at, expires_at, resolved_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?)`,
			p.RequestID, p.IterationID, p.TaskID, p.AttemptNo, p.TopicID, p.TurnID, p.AgentID,
			p.Summary, string(p.Status), p.Scope, p.Reason, p.RetryGuidance, p.ReviewMode,
			p.AskedAt, p.ExpiresAt, p.ResolvedAt, now, now,
		)
		if err != nil {
			return err
		}
		id, _ := res.LastInsertId()
		out = p
		out.ID = id
		out.ReworkExempt = true
		out.NoFailover = true
		out.CreatedAt = now
		out.UpdatedAt = now
		changed = true
		return nil
	})
	return out, changed, err
}

// UnresolvePermissionWait takes back an interruption that was only concluded, for the given reason, from a card that was
// gone: the answer has come after all.
func (s *Store) UnresolvePermissionWait(ctx context.Context, requestID, reason string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE permission_waits SET status = ?, reason = '', retry_guidance = '', resolved_at = 0, updated_at = ?
		WHERE request_id = ? AND status = ? AND reason = ?
	`, string(PermissionWaitWaiting), s.now().UnixMilli(), requestID, string(PermissionWaitInterrupted), reason)
	if err != nil {
		return fmt.Errorf("take back an interrupted permission wait: %w", err)
	}
	return nil
}

// GetPermissionWait retrieves a permission wait by requestId.
func (s *Store) GetPermissionWait(ctx context.Context, requestID string) (PermissionWait, error) {
	return scanPermissionWait(s.db.QueryRowContext(ctx,
		`SELECT `+permissionWaitColumns+` FROM permission_waits WHERE request_id = ?`, requestID))
}

// ListPermissionWaits returns permission waits for an iteration (and optional taskId / status filter).
func (s *Store) ListPermissionWaits(ctx context.Context, iterationID, taskID string, status PermissionWaitStatus) ([]PermissionWait, error) {
	query := `SELECT ` + permissionWaitColumns + ` FROM permission_waits WHERE 1=1`
	var args []any
	if strings.TrimSpace(iterationID) != "" {
		query += ` AND iteration_id = ?`
		args = append(args, iterationID)
	}
	if strings.TrimSpace(taskID) != "" {
		query += ` AND task_id = ?`
		args = append(args, taskID)
	}
	if status != "" {
		query += ` AND status = ?`
		args = append(args, string(status))
	}
	query += ` ORDER BY id DESC`
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []PermissionWait
	for rows.Next() {
		item, err := scanPermissionWait(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// GetLatestBlockingPermissionForAttempt returns the most recent blocking permission outcome
// (denied, timeout, unavailable, interrupted) for (iterationID, taskID, attemptNo), if any.
func (s *Store) GetLatestBlockingPermissionForAttempt(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
) (PermissionWait, bool, error) {
	p, err := scanPermissionWait(s.db.QueryRowContext(ctx, `
		SELECT `+permissionWaitColumns+`
		FROM permission_waits
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		  AND status IN ('denied', 'timeout', 'unavailable')
		ORDER BY id DESC
		LIMIT 1`,
		iterationID, taskID, attemptNo,
	))
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return PermissionWait{}, false, nil
		}
		return PermissionWait{}, false, err
	}
	return p, true, nil
}
