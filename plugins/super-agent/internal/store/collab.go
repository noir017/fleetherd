package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	DepthOff     = "off"
	DepthObserve = "observe"
	DepthAssist  = "assist"
	DepthManage  = "manage"

	WildcardTarget = "*"
)

// DepthRank maps an intervention depth to an ordinal for comparison (higher = broader authority).
func DepthRank(depth string) int {
	switch strings.ToLower(strings.TrimSpace(depth)) {
	case DepthObserve:
		return 1
	case DepthAssist:
		return 2
	case DepthManage:
		return 3
	default:
		return 0
	}
}

// IsValidDepth returns true if depth is one of off, observe, assist, manage.
func IsValidDepth(depth string) bool {
	switch strings.ToLower(strings.TrimSpace(depth)) {
	case DepthOff, DepthObserve, DepthAssist, DepthManage:
		return true
	default:
		return false
	}
}

// CollabPolicy stores an intervention depth override for a source (targetRef="*") or specific target.
type CollabPolicy struct {
	Source    string `json:"source"`
	TargetRef string `json:"targetRef"`
	Depth     string `json:"depth"`
	Reason    string `json:"reason,omitempty"`
	UpdatedAt int64  `json:"updatedAt"`
}

// CollabAction stores a queued or resolved external action guarded by Super Agent's intervention depth.
type CollabAction struct {
	ID            int64           `json:"id"`
	DedupeKey     string          `json:"dedupeKey,omitempty"`
	Source        string          `json:"source"`
	TargetRef     string          `json:"targetRef"`
	Action        string          `json:"action"`
	RequiredDepth string          `json:"requiredDepth"`
	Params        json.RawMessage `json:"params,omitempty"`
	Summary       string          `json:"summary,omitempty"`
	Status        string          `json:"status"`
	Reason        string          `json:"reason,omitempty"`
	Result        json.RawMessage `json:"result,omitempty"`
	CreatedAt     int64           `json:"createdAt"`
	UpdatedAt     int64           `json:"updatedAt"`
}

// SourceSnapshot stores the last observed state and timestamp for an external source target.
type SourceSnapshot struct {
	Source        string          `json:"source"`
	TargetRef     string          `json:"targetRef"`
	Status        string          `json:"status"`
	Summary       string          `json:"summary"`
	ReadCmd       string          `json:"readCmd,omitempty"`
	ActionEntry   string          `json:"actionEntry,omitempty"`
	Data          json.RawMessage `json:"data,omitempty"`
	CapturedAt    int64           `json:"capturedAt"`
	CapturedAtISO string          `json:"capturedAtIso"`
	UpdatedAt     int64           `json:"updatedAt"`
}

func formatISO(ms int64) string {
	if ms <= 0 {
		return ""
	}
	return time.UnixMilli(ms).UTC().Format(time.RFC3339)
}

// SetCollabPolicy upserts an intervention depth policy for (source, targetRef).
func (s *Store) SetCollabPolicy(ctx context.Context, p CollabPolicy) (CollabPolicy, error) {
	p.Source = strings.TrimSpace(p.Source)
	p.TargetRef = strings.TrimSpace(p.TargetRef)
	p.Depth = strings.ToLower(strings.TrimSpace(p.Depth))
	p.Reason = strings.TrimSpace(p.Reason)
	if p.Source == "" {
		return CollabPolicy{}, errors.New("collab policy source is required")
	}
	if p.TargetRef == "" {
		p.TargetRef = WildcardTarget
	}
	if !IsValidDepth(p.Depth) {
		return CollabPolicy{}, fmt.Errorf("invalid collaboration depth: %q", p.Depth)
	}
	p.UpdatedAt = s.now()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO collab_policies (source, target_ref, depth, reason, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(source, target_ref) DO UPDATE SET
			depth = excluded.depth,
			reason = excluded.reason,
			updated_at = excluded.updated_at
	`, p.Source, p.TargetRef, p.Depth, p.Reason, p.UpdatedAt)
	if err != nil {
		return CollabPolicy{}, fmt.Errorf("set collab policy: %w", err)
	}
	return p, nil
}

// GetCollabPolicy fetches the exact policy row for (source, targetRef).
func (s *Store) GetCollabPolicy(ctx context.Context, source, targetRef string) (CollabPolicy, bool, error) {
	source = strings.TrimSpace(source)
	targetRef = strings.TrimSpace(targetRef)
	if targetRef == "" {
		targetRef = WildcardTarget
	}
	var p CollabPolicy
	err := s.db.QueryRowContext(ctx, `
		SELECT source, target_ref, depth, reason, updated_at
		FROM collab_policies WHERE source = ? AND target_ref = ?
	`, source, targetRef).Scan(&p.Source, &p.TargetRef, &p.Depth, &p.Reason, &p.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return CollabPolicy{}, false, nil
	}
	if err != nil {
		return CollabPolicy{}, false, err
	}
	return p, true, nil
}

// ListCollabPolicies returns saved depth overrides, optionally filtered by source.
func (s *Store) ListCollabPolicies(ctx context.Context, source string) ([]CollabPolicy, error) {
	source = strings.TrimSpace(source)
	var rows *sql.Rows
	var err error
	if source != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT source, target_ref, depth, reason, updated_at
			FROM collab_policies WHERE source = ? ORDER BY target_ref ASC
		`, source)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT source, target_ref, depth, reason, updated_at
			FROM collab_policies ORDER BY source ASC, target_ref ASC
		`)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]CollabPolicy, 0)
	for rows.Next() {
		var p CollabPolicy
		if err := rows.Scan(&p.Source, &p.TargetRef, &p.Depth, &p.Reason, &p.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// ResolveCollabDepth computes the effective depth for (source, targetRef) using target -> source -> global precedence.
func (s *Store) ResolveCollabDepth(ctx context.Context, source, targetRef, globalDefault string) (depth string, scope string, err error) {
	source = strings.TrimSpace(source)
	targetRef = strings.TrimSpace(targetRef)
	if !IsValidDepth(globalDefault) {
		globalDefault = DepthAssist
	}
	if source != "" && targetRef != "" && targetRef != WildcardTarget {
		for _, alias := range collectTopicAliases(targetRef) {
			if p, ok, gerr := s.GetCollabPolicy(ctx, source, alias); gerr != nil {
				return "", "", gerr
			} else if ok {
				return p.Depth, "target", nil
			}
		}
	}
	if source != "" {
		if p, ok, gerr := s.GetCollabPolicy(ctx, source, WildcardTarget); gerr != nil {
			return "", "", gerr
		} else if ok {
			return p.Depth, "source", nil
		}
	}
	return strings.ToLower(strings.TrimSpace(globalDefault)), "global", nil
}

// EnqueueCollabAction inserts a pending action unless an identical pending dedupeKey already exists.
func (s *Store) EnqueueCollabAction(ctx context.Context, a CollabAction) (CollabAction, bool, error) {
	a.Source = strings.TrimSpace(a.Source)
	a.TargetRef = strings.TrimSpace(a.TargetRef)
	a.Action = strings.TrimSpace(a.Action)
	a.RequiredDepth = strings.ToLower(strings.TrimSpace(a.RequiredDepth))
	a.DedupeKey = strings.TrimSpace(a.DedupeKey)
	a.Summary = strings.TrimSpace(a.Summary)
	if a.Source == "" || a.TargetRef == "" || a.Action == "" {
		return CollabAction{}, false, errors.New("source, targetRef, and action are required")
	}
	if !IsValidDepth(a.RequiredDepth) || a.RequiredDepth == DepthOff {
		return CollabAction{}, false, fmt.Errorf("invalid requiredDepth: %q", a.RequiredDepth)
	}
	if a.DedupeKey != "" {
		var existingID int64
		err := s.db.QueryRowContext(ctx, `
			SELECT id FROM collab_actions WHERE dedupe_key = ? AND status = 'pending' LIMIT 1
		`, a.DedupeKey).Scan(&existingID)
		if err == nil {
			existing, ok, gerr := s.GetCollabAction(ctx, existingID)
			if gerr == nil && ok {
				return existing, false, nil
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return CollabAction{}, false, err
		}
	}
	paramsStr := normalizeMeta(a.Params)
	now := s.now()
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO collab_actions (
			dedupe_key, source, target_ref, action, required_depth,
			params_json, summary, status, reason, result_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', '', ?, ?)
	`, a.DedupeKey, a.Source, a.TargetRef, a.Action, a.RequiredDepth, paramsStr, a.Summary, now, now)
	if err != nil {
		return CollabAction{}, false, fmt.Errorf("enqueue collab action: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return CollabAction{}, false, err
	}
	a.ID = id
	a.Params = json.RawMessage(paramsStr)
	a.Status = "pending"
	a.CreatedAt = now
	a.UpdatedAt = now
	return a, true, nil
}

// GetCollabAction fetches a queued/resolved action by ID.
func (s *Store) GetCollabAction(ctx context.Context, id int64) (CollabAction, bool, error) {
	var a CollabAction
	var paramsStr, resultStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, dedupe_key, source, target_ref, action, required_depth,
		       params_json, summary, status, reason, result_json, created_at, updated_at
		FROM collab_actions WHERE id = ?
	`, id).Scan(
		&a.ID, &a.DedupeKey, &a.Source, &a.TargetRef, &a.Action, &a.RequiredDepth,
		&paramsStr, &a.Summary, &a.Status, &a.Reason, &resultStr, &a.CreatedAt, &a.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return CollabAction{}, false, nil
	}
	if err != nil {
		return CollabAction{}, false, err
	}
	a.Params = json.RawMessage(paramsStr)
	if strings.TrimSpace(resultStr) != "" {
		a.Result = json.RawMessage(resultStr)
	}
	return a, true, nil
}

// ListCollabActions lists actions filtered optionally by source, targetRef, and status.
func (s *Store) ListCollabActions(ctx context.Context, source, targetRef, status string, limit int) ([]CollabAction, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	where := make([]string, 0, 3)
	args := make([]any, 0, 4)
	if v := strings.TrimSpace(source); v != "" {
		where = append(where, "source = ?")
		args = append(args, v)
	}
	if v := strings.TrimSpace(targetRef); v != "" {
		where = append(where, "target_ref = ?")
		args = append(args, v)
	}
	if v := strings.TrimSpace(status); v != "" {
		where = append(where, "status = ?")
		args = append(args, v)
	}
	query := `
		SELECT id, dedupe_key, source, target_ref, action, required_depth,
		       params_json, summary, status, reason, result_json, created_at, updated_at
		FROM collab_actions
	`
	if len(where) > 0 {
		query += " WHERE " + strings.Join(where, " AND ")
	}
	query += " ORDER BY id ASC LIMIT ?"
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]CollabAction, 0)
	for rows.Next() {
		var a CollabAction
		var paramsStr, resultStr string
		if err := rows.Scan(
			&a.ID, &a.DedupeKey, &a.Source, &a.TargetRef, &a.Action, &a.RequiredDepth,
			&paramsStr, &a.Summary, &a.Status, &a.Reason, &resultStr, &a.CreatedAt, &a.UpdatedAt,
		); err != nil {
			return nil, err
		}
		a.Params = json.RawMessage(paramsStr)
		if strings.TrimSpace(resultStr) != "" {
			a.Result = json.RawMessage(resultStr)
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// UpdateCollabActionStatus updates status, reason, and optional result JSON on a collab action.
func (s *Store) UpdateCollabActionStatus(ctx context.Context, id int64, status, reason string, result json.RawMessage) (CollabAction, error) {
	status = strings.TrimSpace(status)
	if status == "" {
		return CollabAction{}, errors.New("status is required")
	}
	resultStr := ""
	if len(result) > 0 && strings.TrimSpace(string(result)) != "null" {
		resultStr = strings.TrimSpace(string(result))
	}
	now := s.now()
	_, err := s.db.ExecContext(ctx, `
		UPDATE collab_actions SET status = ?, reason = ?, result_json = ?, updated_at = ? WHERE id = ?
	`, status, strings.TrimSpace(reason), resultStr, now, id)
	if err != nil {
		return CollabAction{}, err
	}
	got, ok, err := s.GetCollabAction(ctx, id)
	if err != nil {
		return CollabAction{}, err
	}
	if !ok {
		return CollabAction{}, fmt.Errorf("collab action %d not found", id)
	}
	return got, nil
}

// InvalidateOutOfScopeActions marks pending queued actions whose requiredDepth now exceeds effective depth as invalidated.
func (s *Store) InvalidateOutOfScopeActions(ctx context.Context, source, targetRef, globalDefault, reason string) ([]CollabAction, error) {
	filterSource := strings.TrimSpace(source)
	filterTarget := strings.TrimSpace(targetRef)
	if filterTarget == WildcardTarget {
		filterTarget = ""
	}
	pending, err := s.ListCollabActions(ctx, filterSource, filterTarget, "pending", 200)
	if err != nil {
		return nil, err
	}
	invalidated := make([]CollabAction, 0)
	for _, item := range pending {
		eff, _, rerr := s.ResolveCollabDepth(ctx, item.Source, item.TargetRef, globalDefault)
		if rerr != nil {
			return invalidated, rerr
		}
		if DepthRank(eff) < DepthRank(item.RequiredDepth) {
			msg := strings.TrimSpace(reason)
			if msg == "" {
				msg = fmt.Sprintf("depth_lowered: effective=%s required=%s", eff, item.RequiredDepth)
			} else {
				msg = fmt.Sprintf("%s (effective=%s required=%s)", msg, eff, item.RequiredDepth)
			}
			updated, uerr := s.UpdateCollabActionStatus(ctx, item.ID, "invalidated", msg, nil)
			if uerr != nil {
				return invalidated, uerr
			}
			invalidated = append(invalidated, updated)
		}
	}
	return invalidated, nil
}

// InvalidateOutOfScopeDutyEvents drops pending duty_queue events carrying source+requiredDepth that exceed effective depth.
func (s *Store) InvalidateOutOfScopeDutyEvents(ctx context.Context, source, targetRef, globalDefault string) ([]int64, error) {
	filterSource := strings.TrimSpace(source)
	filterTarget := strings.TrimSpace(targetRef)
	if filterTarget == WildcardTarget {
		filterTarget = ""
	}
	pending, err := s.ListDutyEvents(ctx, "pending", 200)
	if err != nil {
		return nil, err
	}
	dropped := make([]int64, 0)
	now := s.now()
	for _, ev := range pending {
		if len(ev.Payload) == 0 {
			continue
		}
		var meta struct {
			Source        string `json:"source"`
			TargetRef     string `json:"targetRef"`
			RequiredDepth string `json:"requiredDepth"`
		}
		if json.Unmarshal(ev.Payload, &meta) != nil {
			continue
		}
		meta.Source = strings.TrimSpace(meta.Source)
		meta.TargetRef = strings.TrimSpace(meta.TargetRef)
		meta.RequiredDepth = strings.ToLower(strings.TrimSpace(meta.RequiredDepth))
		if meta.Source == "" || meta.RequiredDepth == "" {
			continue
		}
		if filterSource != "" && meta.Source != filterSource {
			continue
		}
		if filterTarget != "" && meta.TargetRef != filterTarget {
			continue
		}
		eff, _, rerr := s.ResolveCollabDepth(ctx, meta.Source, meta.TargetRef, globalDefault)
		if rerr != nil {
			return dropped, rerr
		}
		if DepthRank(eff) < DepthRank(meta.RequiredDepth) {
			if _, uerr := s.db.ExecContext(ctx, `
				UPDATE duty_queue SET status = 'dropped', updated_at = ? WHERE id = ? AND status = 'pending'
			`, now, ev.ID); uerr != nil {
				return dropped, uerr
			}
			dropped = append(dropped, ev.ID)
		}
	}
	return dropped, nil
}

// UpsertSourceSnapshot records the latest observed state snapshot and timestamp for (source, targetRef).
func (s *Store) UpsertSourceSnapshot(ctx context.Context, snap SourceSnapshot) (SourceSnapshot, error) {
	snap.Source = strings.TrimSpace(snap.Source)
	snap.TargetRef = strings.TrimSpace(snap.TargetRef)
	snap.Status = strings.TrimSpace(snap.Status)
	snap.Summary = strings.TrimSpace(snap.Summary)
	snap.ReadCmd = strings.TrimSpace(snap.ReadCmd)
	snap.ActionEntry = strings.TrimSpace(snap.ActionEntry)
	if snap.Source == "" || snap.TargetRef == "" {
		return SourceSnapshot{}, errors.New("snapshot source and targetRef are required")
	}
	now := s.now()
	if snap.CapturedAt <= 0 {
		snap.CapturedAt = now
	}
	snap.UpdatedAt = now
	snap.CapturedAtISO = formatISO(snap.CapturedAt)
	dataStr := normalizeMeta(snap.Data)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO source_snapshots (
			source, target_ref, status, summary, read_cmd, action_entry, data_json, captured_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(source, target_ref) DO UPDATE SET
			status = excluded.status,
			summary = excluded.summary,
			read_cmd = excluded.read_cmd,
			action_entry = excluded.action_entry,
			data_json = excluded.data_json,
			captured_at = excluded.captured_at,
			updated_at = excluded.updated_at
	`, snap.Source, snap.TargetRef, snap.Status, snap.Summary, snap.ReadCmd, snap.ActionEntry, dataStr, snap.CapturedAt, snap.UpdatedAt)
	if err != nil {
		return SourceSnapshot{}, fmt.Errorf("upsert source snapshot: %w", err)
	}
	snap.Data = json.RawMessage(dataStr)
	return snap, nil
}

// GetSourceSnapshot fetches the latest snapshot for (source, targetRef).
func (s *Store) GetSourceSnapshot(ctx context.Context, source, targetRef string) (SourceSnapshot, bool, error) {
	aliases := collectTopicAliases(targetRef)
	if len(aliases) == 0 {
		return SourceSnapshot{}, false, nil
	}
	ph := sqlPlaceholders(len(aliases))
	args := make([]any, 0, 1+len(aliases))
	args = append(args, strings.TrimSpace(source))
	for _, a := range aliases {
		args = append(args, a)
	}
	var snap SourceSnapshot
	var dataStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT source, target_ref, status, summary, read_cmd, action_entry, data_json, captured_at, updated_at
		FROM source_snapshots WHERE source = ? AND target_ref IN (`+ph+`)
		ORDER BY updated_at DESC LIMIT 1
	`, args...).Scan(
		&snap.Source, &snap.TargetRef, &snap.Status, &snap.Summary,
		&snap.ReadCmd, &snap.ActionEntry, &dataStr, &snap.CapturedAt, &snap.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return SourceSnapshot{}, false, nil
	}
	if err != nil {
		return SourceSnapshot{}, false, err
	}
	snap.Data = json.RawMessage(dataStr)
	snap.CapturedAtISO = formatISO(snap.CapturedAt)
	return snap, true, nil
}

// ListSourceSnapshots returns recorded snapshots, optionally filtered by source.
func (s *Store) ListSourceSnapshots(ctx context.Context, source string) ([]SourceSnapshot, error) {
	source = strings.TrimSpace(source)
	var rows *sql.Rows
	var err error
	if source != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT source, target_ref, status, summary, read_cmd, action_entry, data_json, captured_at, updated_at
			FROM source_snapshots WHERE source = ? ORDER BY captured_at DESC, target_ref ASC
		`, source)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT source, target_ref, status, summary, read_cmd, action_entry, data_json, captured_at, updated_at
			FROM source_snapshots ORDER BY captured_at DESC, source ASC, target_ref ASC
		`)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]SourceSnapshot, 0)
	for rows.Next() {
		var snap SourceSnapshot
		var dataStr string
		if err := rows.Scan(
			&snap.Source, &snap.TargetRef, &snap.Status, &snap.Summary,
			&snap.ReadCmd, &snap.ActionEntry, &dataStr, &snap.CapturedAt, &snap.UpdatedAt,
		); err != nil {
			return nil, err
		}
		snap.Data = json.RawMessage(dataStr)
		snap.CapturedAtISO = formatISO(snap.CapturedAt)
		out = append(out, snap)
	}
	return out, rows.Err()
}
