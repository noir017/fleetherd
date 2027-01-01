package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

// ProxyAuditRecord stores a redacted local copy of permission proxy/chat decisions for handover reporting.
type ProxyAuditRecord struct {
	AuditID   string `json:"auditId"`
	RequestID string `json:"requestId"`
	TopicID   string `json:"topicId"`
	AgentID   string `json:"agentId"`
	Mode      string `json:"mode"`
	Decision  string `json:"decision"`
	OptionID  string `json:"optionId,omitempty"`
	Allows    *bool  `json:"allows,omitempty"`
	Decider   string `json:"decider"`
	Reason    string `json:"reason"`
	Outcome   string `json:"outcome"`
	Summary   string `json:"summary,omitempty"`
	At        int64  `json:"at"`
}

// PresenceState persists offline-duty transition and single-handover idempotency state.
type PresenceState struct {
	Offline                  bool   `json:"offline"`
	OfflineEnteredAt         int64  `json:"offlineEnteredAt,omitempty"`
	LastActivityAt           int64  `json:"lastActivityAt,omitempty"`
	LastSource               string `json:"lastSource,omitempty"`
	LastPlatform             string `json:"lastPlatform,omitempty"`
	HandoverSentForOfflineAt int64  `json:"handoverSentForOfflineAt,omitempty"`
	UpdatedAt                int64  `json:"updatedAt,omitempty"`
}

// RecordProxyAudit saves a permission decision audit record idempotently by auditId.
func (s *Store) RecordProxyAudit(ctx context.Context, rec ProxyAuditRecord) error {
	rec.AuditID = strings.TrimSpace(rec.AuditID)
	rec.RequestID = strings.TrimSpace(rec.RequestID)
	if rec.AuditID == "" || rec.RequestID == "" {
		return errors.New("auditId and requestId are required")
	}
	if rec.At == 0 {
		rec.At = s.now()
	}
	var allows sql.NullInt64
	if rec.Allows != nil {
		allows.Valid = true
		if *rec.Allows {
			allows.Int64 = 1
		}
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO proxy_audit (
			audit_id, request_id, topic_id, agent_id, mode, decision, option_id, allows, decider, reason, outcome, summary, at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, rec.AuditID, rec.RequestID, rec.TopicID, rec.AgentID, rec.Mode, rec.Decision, rec.OptionID, allows, rec.Decider, rec.Reason, rec.Outcome, rec.Summary, rec.At)
	return err
}

// ListProxyAuditsSince returns proxy/chat permission audits recorded at or after sinceMs.
func (s *Store) ListProxyAuditsSince(ctx context.Context, sinceMs int64, limit int) ([]ProxyAuditRecord, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT audit_id, request_id, topic_id, agent_id, mode, decision, option_id, allows, decider, reason, outcome, summary, at
		FROM proxy_audit
		WHERE at >= ?
		ORDER BY at ASC
		LIMIT ?
	`, sinceMs, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]ProxyAuditRecord, 0)
	for rows.Next() {
		var rec ProxyAuditRecord
		var allows sql.NullInt64
		if err := rows.Scan(
			&rec.AuditID, &rec.RequestID, &rec.TopicID, &rec.AgentID, &rec.Mode, &rec.Decision,
			&rec.OptionID, &allows, &rec.Decider, &rec.Reason, &rec.Outcome, &rec.Summary, &rec.At,
		); err != nil {
			return nil, err
		}
		if allows.Valid {
			v := allows.Int64 != 0
			rec.Allows = &v
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// GetPresenceState loads the singleton presence/handover state row (zero value if not initialized).
func (s *Store) GetPresenceState(ctx context.Context) (PresenceState, error) {
	var st PresenceState
	var offline int
	err := s.db.QueryRowContext(ctx, `
		SELECT offline, offline_entered_at, last_activity_at, last_source, last_platform, handover_sent_for_offline_at, updated_at
		FROM presence_state WHERE id = 1
	`).Scan(
		&offline, &st.OfflineEnteredAt, &st.LastActivityAt, &st.LastSource, &st.LastPlatform,
		&st.HandoverSentForOfflineAt, &st.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return PresenceState{}, nil
	}
	if err != nil {
		return PresenceState{}, err
	}
	st.Offline = offline != 0
	return st, nil
}

// SavePresenceState persists the singleton presence/handover state row.
func (s *Store) SavePresenceState(ctx context.Context, st PresenceState) error {
	offline := 0
	if st.Offline {
		offline = 1
	}
	st.UpdatedAt = s.now()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO presence_state (
			id, offline, offline_entered_at, last_activity_at, last_source, last_platform, handover_sent_for_offline_at, updated_at
		) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			offline = excluded.offline,
			offline_entered_at = excluded.offline_entered_at,
			last_activity_at = excluded.last_activity_at,
			last_source = excluded.last_source,
			last_platform = excluded.last_platform,
			handover_sent_for_offline_at = excluded.handover_sent_for_offline_at,
			updated_at = excluded.updated_at
	`, offline, st.OfflineEnteredAt, st.LastActivityAt, st.LastSource, st.LastPlatform, st.HandoverSentForOfflineAt, st.UpdatedAt)
	return err
}

// RevokePendingPermissionProxyEvents drops all pending permission_proxy items from duty_queue.
func (s *Store) RevokePendingPermissionProxyEvents(ctx context.Context) (int64, error) {
	res, err := s.db.ExecContext(ctx, `
		UPDATE duty_queue
		SET status = 'dropped', updated_at = ?
		WHERE kind = 'permission_proxy' AND status = 'pending'
	`, s.now())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// DropPermissionProxyEventByRequest drops any pending permission_proxy event for a settled/withdrawn request.
func (s *Store) DropPermissionProxyEventByRequest(ctx context.Context, requestID string) (int64, error) {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" {
		return 0, nil
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE duty_queue
		SET status = 'dropped', updated_at = ?
		WHERE kind = 'permission_proxy' AND dedupe_key = ? AND status = 'pending'
	`, s.now(), "perm_proxy:"+requestID)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// DropDutyEventByID marks a single claimed/pending duty queue item as dropped.
func (s *Store) DropDutyEventByID(ctx context.Context, id int64) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE duty_queue SET status = 'dropped', updated_at = ? WHERE id = ?
	`, s.now(), id)
	return err
}
