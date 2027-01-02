package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

// ErrWorkTerminated is returned when a caller tries to revive or mutate a terminated work session.
var ErrWorkTerminated = errors.New("work session is terminated and cannot be revived")

// WorkSession tracks a parallel background work session managed by Super Agent.
type WorkSession struct {
	WorkKey       string `json:"workKey"`
	TopicID       string `json:"topicId,omitempty"`
	ParentTopicID string `json:"parentTopicId,omitempty"`
	Title         string `json:"title,omitempty"`
	AgentID       string `json:"agentId,omitempty"`
	Cwd           string `json:"cwd,omitempty"`
	Model         string `json:"model,omitempty"`
	Effort        string `json:"effort,omitempty"`
	Status        string `json:"status"`        // running | completed | failed | terminated | archived
	Outcome       string `json:"outcome,omitempty"`
	ControlStatus string `json:"controlStatus"` // active | paused | taken_over | terminated
	PausedBy      string `json:"pausedBy,omitempty"`
	Visibility    string `json:"visibility"` // visible | collapsed
	LastTurnID    string `json:"lastTurnId,omitempty"`
	ResultSummary string `json:"resultSummary,omitempty"`
	CompletedAt   int64  `json:"completedAt,omitempty"`
	ArchiveAfter  int64  `json:"archiveAfter,omitempty"`
	ArchivedAt    int64  `json:"archivedAt,omitempty"`
	ClosedAt      int64  `json:"closedAt,omitempty"`
	TerminatedAt  int64  `json:"terminatedAt,omitempty"`
	CreatedAt     int64  `json:"createdAt"`
	UpdatedAt     int64  `json:"updatedAt"`
}

// InflightOp records an in-flight side-effecting gateway operation so restarts can reconcile
// its outcome without blindly resending.
type InflightOp struct {
	OperationID    string `json:"operationId"`
	Kind           string `json:"kind"` // work_open | work_send | deliver
	TargetTopicID  string `json:"targetTopicId,omitempty"`
	WorkKey        string `json:"workKey,omitempty"`
	WorkID         string `json:"workId,omitempty"`
	PayloadSummary string `json:"payloadSummary,omitempty"`
	Status         string `json:"status"` // inflight | succeeded | failed | reconciled_delivered | needs_retry
	Detail         string `json:"detail,omitempty"`
	CreatedAt      int64  `json:"createdAt"`
	UpdatedAt      int64  `json:"updatedAt"`
}

const workSessionCols = `work_key, topic_id, parent_topic_id, title, agent_id, cwd, model, effort,
	status, outcome, control_status, paused_by, visibility, last_turn_id, result_summary,
	completed_at, archive_after, archived_at, closed_at, terminated_at, created_at, updated_at`

func scanWorkSession(scan func(dest ...any) error) (WorkSession, error) {
	var w WorkSession
	err := scan(
		&w.WorkKey, &w.TopicID, &w.ParentTopicID, &w.Title, &w.AgentID, &w.Cwd, &w.Model, &w.Effort,
		&w.Status, &w.Outcome, &w.ControlStatus, &w.PausedBy, &w.Visibility, &w.LastTurnID, &w.ResultSummary,
		&w.CompletedAt, &w.ArchiveAfter, &w.ArchivedAt, &w.ClosedAt, &w.TerminatedAt, &w.CreatedAt, &w.UpdatedAt,
	)
	return w, err
}

// UpsertWorkSession inserts or updates a work session, refusing to revive a terminated session.
func (s *Store) UpsertWorkSession(ctx context.Context, w WorkSession) (WorkSession, error) {
	w.WorkKey = strings.TrimSpace(w.WorkKey)
	if w.WorkKey == "" {
		return WorkSession{}, fmt.Errorf("workKey is required")
	}
	existing, found, err := s.GetWorkSession(ctx, w.WorkKey)
	if err != nil {
		return WorkSession{}, err
	}
	if found && (existing.Status == "terminated" || existing.ControlStatus == "terminated") {
		if w.Status != "terminated" && w.ControlStatus != "terminated" {
			return WorkSession{}, ErrWorkTerminated
		}
	}
	now := s.now()
	if w.Status == "" {
		w.Status = "running"
	}
	if w.ControlStatus == "" {
		w.ControlStatus = "active"
	}
	if w.Visibility == "" {
		w.Visibility = "visible"
	}
	if found {
		if w.CreatedAt == 0 {
			w.CreatedAt = existing.CreatedAt
		}
		if w.TopicID == "" {
			w.TopicID = existing.TopicID
		}
		if w.ParentTopicID == "" {
			w.ParentTopicID = existing.ParentTopicID
		}
		if w.Title == "" {
			w.Title = existing.Title
		}
		if w.AgentID == "" {
			w.AgentID = existing.AgentID
		}
		if w.Cwd == "" {
			w.Cwd = existing.Cwd
		}
		if w.Model == "" {
			w.Model = existing.Model
		}
		if w.Effort == "" {
			w.Effort = existing.Effort
		}
		if w.LastTurnID == "" {
			w.LastTurnID = existing.LastTurnID
		}
		if w.ResultSummary == "" {
			w.ResultSummary = existing.ResultSummary
		}
		if w.CompletedAt == 0 {
			w.CompletedAt = existing.CompletedAt
		}
		if w.ArchiveAfter == 0 {
			w.ArchiveAfter = existing.ArchiveAfter
		}
		if w.ArchivedAt == 0 {
			w.ArchivedAt = existing.ArchivedAt
		}
		if w.ClosedAt == 0 {
			w.ClosedAt = existing.ClosedAt
		}
		if w.TerminatedAt == 0 {
			w.TerminatedAt = existing.TerminatedAt
		}
	} else if w.CreatedAt == 0 {
		w.CreatedAt = now
	}
	w.UpdatedAt = now
	switch w.Status {
	case "completed", "failed":
		w.Outcome = w.Status
	case "running":
		w.Outcome = ""
	case "archived":
		if w.Outcome == "" && found {
			if existing.Outcome != "" {
				w.Outcome = existing.Outcome
			} else if existing.Status == "completed" || existing.Status == "failed" {
				w.Outcome = existing.Status
			}
		}
	default:
		if w.Outcome == "" && found {
			w.Outcome = existing.Outcome
		}
	}
	if w.Status == "terminated" || w.ControlStatus == "terminated" {
		w.Status = "terminated"
		w.ControlStatus = "terminated"
		if w.TerminatedAt == 0 {
			w.TerminatedAt = now
		}
	}

	_, err = s.db.ExecContext(ctx, `
		INSERT INTO work_sessions (
			`+workSessionCols+`
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(work_key) DO UPDATE SET
			topic_id = excluded.topic_id,
			parent_topic_id = excluded.parent_topic_id,
			title = excluded.title,
			agent_id = excluded.agent_id,
			cwd = excluded.cwd,
			model = excluded.model,
			effort = excluded.effort,
			status = excluded.status,
			outcome = excluded.outcome,
			control_status = excluded.control_status,
			paused_by = excluded.paused_by,
			visibility = excluded.visibility,
			last_turn_id = excluded.last_turn_id,
			result_summary = excluded.result_summary,
			completed_at = excluded.completed_at,
			archive_after = excluded.archive_after,
			archived_at = excluded.archived_at,
			closed_at = excluded.closed_at,
			terminated_at = excluded.terminated_at,
			updated_at = excluded.updated_at
	`,
		w.WorkKey, w.TopicID, w.ParentTopicID, w.Title, w.AgentID, w.Cwd, w.Model, w.Effort,
		w.Status, w.Outcome, w.ControlStatus, w.PausedBy, w.Visibility, w.LastTurnID, w.ResultSummary,
		w.CompletedAt, w.ArchiveAfter, w.ArchivedAt, w.ClosedAt, w.TerminatedAt, w.CreatedAt, w.UpdatedAt,
	)
	if err != nil {
		return WorkSession{}, err
	}
	return w, nil
}

// GetWorkSession looks up a work session by its workKey.
func (s *Store) GetWorkSession(ctx context.Context, workKey string) (WorkSession, bool, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+workSessionCols+` FROM work_sessions WHERE work_key = ?`, strings.TrimSpace(workKey))
	w, err := scanWorkSession(row.Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkSession{}, false, nil
	}
	if err != nil {
		return WorkSession{}, false, err
	}
	return w, true, nil
}

// GetWorkSessionByTopicID looks up a work session by its gateway topicId.
func (s *Store) GetWorkSessionByTopicID(ctx context.Context, topicID string) (WorkSession, bool, error) {
	aliases := collectTopicAliases(topicID)
	if len(aliases) == 0 {
		return WorkSession{}, false, nil
	}
	ph := sqlPlaceholders(len(aliases))
	args := make([]any, 0, len(aliases))
	for _, a := range aliases {
		args = append(args, a)
	}
	row := s.db.QueryRowContext(ctx, `SELECT `+workSessionCols+` FROM work_sessions WHERE topic_id IN (`+ph+`) ORDER BY updated_at DESC LIMIT 1`, args...)
	w, err := scanWorkSession(row.Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkSession{}, false, nil
	}
	if err != nil {
		return WorkSession{}, false, err
	}
	return w, true, nil
}

// ListWorkSessions returns work sessions optionally filtered by lifecycle status.
func (s *Store) ListWorkSessions(ctx context.Context, status string, limit int) ([]WorkSession, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	status = strings.TrimSpace(status)
	if status != "" {
		rows, err = s.db.QueryContext(ctx, `SELECT `+workSessionCols+` FROM work_sessions WHERE status = ? ORDER BY updated_at DESC LIMIT ?`, status, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `SELECT `+workSessionCols+` FROM work_sessions ORDER BY updated_at DESC LIMIT ?`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]WorkSession, 0)
	for rows.Next() {
		w, err := scanWorkSession(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

// CountRunningWorkSessions returns how many work sessions are currently active/running (not completed/failed/terminated/archived).
func (s *Store) CountRunningWorkSessions(ctx context.Context) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM work_sessions WHERE status = 'running' AND control_status != 'terminated'`).Scan(&n)
	return n, err
}

// ListDueArchiveWorkSessions returns completed/failed work sessions whose archive_after <= now and not yet archived/terminated.
func (s *Store) ListDueArchiveWorkSessions(ctx context.Context, nowMs int64) ([]WorkSession, error) {
	if nowMs <= 0 {
		nowMs = s.now()
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+workSessionCols+` FROM work_sessions
		WHERE status IN ('completed', 'failed')
		  AND control_status NOT IN ('taken_over', 'terminated')
		  AND visibility != 'collapsed'
		  AND archive_after > 0
		  AND archive_after <= ?
		ORDER BY archive_after ASC
	`, nowMs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]WorkSession, 0)
	for rows.Next() {
		w, err := scanWorkSession(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

// DeleteWorkSession forgets a work session; one that is not there is no error.
func (s *Store) DeleteWorkSession(ctx context.Context, workKey string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM work_sessions WHERE work_key = ?`, strings.TrimSpace(workKey))
	return err
}

// HasPendingArchiveWorkSessions reports whether any non-archived, non-taken-over,
// non-terminated work session has a scheduled archive_after deadline.
func (s *Store) HasPendingArchiveWorkSessions(ctx context.Context) (bool, error) {
	var one int
	err := s.db.QueryRowContext(ctx, `
		SELECT 1 FROM work_sessions
		WHERE status IN ('completed', 'failed')
		  AND control_status NOT IN ('taken_over', 'terminated')
		  AND visibility != 'collapsed'
		  AND topic_id != ''
		  AND archive_after > 0
		LIMIT 1
	`).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// RecordInflightOp inserts or updates an in-flight operation record before invoking a side-effecting gateway RPC.
func (s *Store) RecordInflightOp(ctx context.Context, op InflightOp) (InflightOp, error) {
	op.OperationID = strings.TrimSpace(op.OperationID)
	if op.OperationID == "" {
		return InflightOp{}, fmt.Errorf("operationId is required")
	}
	if strings.TrimSpace(op.Kind) == "" {
		return InflightOp{}, fmt.Errorf("kind is required")
	}
	now := s.now()
	if op.Status == "" {
		op.Status = "inflight"
	}
	if op.CreatedAt == 0 {
		op.CreatedAt = now
	}
	op.UpdatedAt = now
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO inflight_ops (operation_id, kind, target_topic_id, work_key, work_id, payload_summary, status, detail, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(operation_id) DO UPDATE SET
			target_topic_id = CASE WHEN excluded.target_topic_id != '' THEN excluded.target_topic_id ELSE inflight_ops.target_topic_id END,
			work_key = CASE WHEN excluded.work_key != '' THEN excluded.work_key ELSE inflight_ops.work_key END,
			work_id = CASE WHEN excluded.work_id != '' THEN excluded.work_id ELSE inflight_ops.work_id END,
			payload_summary = CASE WHEN excluded.payload_summary != '' THEN excluded.payload_summary ELSE inflight_ops.payload_summary END,
			status = excluded.status,
			detail = excluded.detail,
			updated_at = excluded.updated_at
	`, op.OperationID, op.Kind, op.TargetTopicID, op.WorkKey, op.WorkID, op.PayloadSummary, op.Status, op.Detail, op.CreatedAt, op.UpdatedAt)
	if err != nil {
		return InflightOp{}, err
	}
	return op, nil
}

// UpdateInflightOpStatus updates the status and detail of an existing in-flight operation.
func (s *Store) UpdateInflightOpStatus(ctx context.Context, operationID, status, detail string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE inflight_ops SET status = ?, detail = ?, updated_at = ? WHERE operation_id = ?
	`, strings.TrimSpace(status), detail, s.now(), strings.TrimSpace(operationID))
	return err
}

// ListInflightOps returns in-flight operations filtered by status (empty returns all).
func (s *Store) ListInflightOps(ctx context.Context, status string, limit int) ([]InflightOp, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	status = strings.TrimSpace(status)
	if status != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT operation_id, kind, target_topic_id, work_key, work_id, payload_summary, status, detail, created_at, updated_at
			FROM inflight_ops WHERE status = ? ORDER BY updated_at ASC LIMIT ?
		`, status, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT operation_id, kind, target_topic_id, work_key, work_id, payload_summary, status, detail, created_at, updated_at
			FROM inflight_ops ORDER BY updated_at DESC LIMIT ?
		`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]InflightOp, 0)
	for rows.Next() {
		var op InflightOp
		if err := rows.Scan(
			&op.OperationID, &op.Kind, &op.TargetTopicID, &op.WorkKey, &op.WorkID,
			&op.PayloadSummary, &op.Status, &op.Detail, &op.CreatedAt, &op.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, op)
	}
	return out, rows.Err()
}
