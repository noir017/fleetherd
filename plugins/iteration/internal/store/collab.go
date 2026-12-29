package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// CollabGrant stores the per-iteration, per-caller-plugin collaboration authorization level.
type CollabGrant struct {
	IterationID    string `json:"iterationId"`
	CallerPluginID string `json:"callerPluginId"`
	Level          string `json:"level"`
	Version        int64  `json:"version"`
	UpdatedBy      string `json:"updatedBy"`
	Reason         string `json:"reason,omitempty"`
	CreatedAt      int64  `json:"createdAt"`
	UpdatedAt      int64  `json:"updatedAt"`
}

// CollabSuggestion stores an advisory suggestion submitted by an authorized peer plugin.
type CollabSuggestion struct {
	ID             string `json:"id"`
	IterationID    string `json:"iterationId"`
	TaskID         string `json:"taskId,omitempty"`
	CallerPluginID string `json:"callerPluginId"`
	Kind           string `json:"kind"`
	Title          string `json:"title"`
	Body           string `json:"body"`
	Status         string `json:"status"`
	OperationID    string `json:"operationId,omitempty"`
	CreatedAt      int64  `json:"createdAt"`
	UpdatedAt      int64  `json:"updatedAt"`
}

// CollabOperation stores an idempotent collaboration action result keyed by dedup_key.
type CollabOperation struct {
	IterationID    string `json:"iterationId"`
	CallerPluginID string `json:"callerPluginId"`
	Action         string `json:"action"`
	DedupKey       string `json:"dedupKey"`
	ResponseJSON   string `json:"responseJson"`
	CreatedAt      int64  `json:"createdAt"`
}

// CollabEventState tracks published supervision events and stall/cooldown windows per iteration.
type CollabEventState struct {
	IterationID             string `json:"iterationId"`
	LastStatus              string `json:"lastStatus"`
	LastStatusFingerprint   string `json:"lastStatusFingerprint"`
	LastStatusEmittedAt     int64  `json:"lastStatusEmittedAt"`
	LastDecisionFingerprint string `json:"lastDecisionFingerprint"`
	LastDecisionEmittedAt   int64  `json:"lastDecisionEmittedAt"`
	CompletedEmittedAt      int64  `json:"completedEmittedAt"`
	LastProgressAt          int64  `json:"lastProgressAt"`
	LastProgressSeq         int64  `json:"lastProgressSeq"`
	LastStalledEmittedAt    int64  `json:"lastStalledEmittedAt"`
	LastStalledForProgress  int64  `json:"lastStalledForProgressAt"`
	UpdatedAt               int64  `json:"updatedAt"`
}

// CollabTaskAssignment stores a manage-level reassignment to an already-approved worker agent.
type CollabTaskAssignment struct {
	IterationID      string `json:"iterationId"`
	TaskID           string `json:"taskId"`
	PreferredAgentID string `json:"preferredAgentId"`
	AssignedBy       string `json:"assignedBy"`
	Reason           string `json:"reason,omitempty"`
	UpdatedAt        int64  `json:"updatedAt"`
}

// UpsertCollabGrant sets or updates the collaboration level for (iterationID, callerPluginID).
// When expectedVersion > 0, optimistic locking rejects stale updates with domain.ErrVersionConflict.
func (s *Store) UpsertCollabGrant(
	ctx context.Context,
	g CollabGrant,
	expectedVersion int64,
	eventID string,
) (CollabGrant, error) {
	if strings.TrimSpace(g.IterationID) == "" || strings.TrimSpace(g.CallerPluginID) == "" || strings.TrimSpace(g.Level) == "" {
		return CollabGrant{}, fmt.Errorf("%w: iterationId, callerPluginId, and level are required", domain.ErrInvalidInput)
	}
	now := s.NowMs()
	var saved CollabGrant
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getIterationTx(ctx, tx, g.IterationID); err != nil {
			return err
		}
		var cur CollabGrant
		err := tx.QueryRowContext(ctx, `
			SELECT iteration_id, caller_plugin_id, level, version, updated_by, reason, created_at, updated_at
			FROM collab_grants
			WHERE iteration_id = ? AND caller_plugin_id = ?
		`, g.IterationID, g.CallerPluginID).Scan(
			&cur.IterationID, &cur.CallerPluginID, &cur.Level, &cur.Version,
			&cur.UpdatedBy, &cur.Reason, &cur.CreatedAt, &cur.UpdatedAt,
		)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("select collab grant: %w", err)
		}
		if errors.Is(err, sql.ErrNoRows) {
			if expectedVersion > 0 {
				return fmt.Errorf("%w: grant does not exist (expected version %d)", domain.ErrVersionConflict, expectedVersion)
			}
			saved = CollabGrant{
				IterationID:    g.IterationID,
				CallerPluginID: g.CallerPluginID,
				Level:          g.Level,
				Version:        1,
				UpdatedBy:      g.UpdatedBy,
				Reason:         g.Reason,
				CreatedAt:      now,
				UpdatedAt:      now,
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO collab_grants (
					iteration_id, caller_plugin_id, level, version, updated_by, reason, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`, saved.IterationID, saved.CallerPluginID, saved.Level, saved.Version, saved.UpdatedBy, saved.Reason, saved.CreatedAt, saved.UpdatedAt); err != nil {
				return fmt.Errorf("insert collab grant: %w", err)
			}
		} else {
			if expectedVersion > 0 && cur.Version != expectedVersion {
				return fmt.Errorf("%w: grant version mismatch (got %d, want %d)", domain.ErrVersionConflict, cur.Version, expectedVersion)
			}
			saved = CollabGrant{
				IterationID:    cur.IterationID,
				CallerPluginID: cur.CallerPluginID,
				Level:          g.Level,
				Version:        cur.Version + 1,
				UpdatedBy:      g.UpdatedBy,
				Reason:         g.Reason,
				CreatedAt:      cur.CreatedAt,
				UpdatedAt:      now,
			}
			if _, err := tx.ExecContext(ctx, `
				UPDATE collab_grants
				SET level = ?, version = ?, updated_by = ?, reason = ?, updated_at = ?
				WHERE iteration_id = ? AND caller_plugin_id = ?
			`, saved.Level, saved.Version, saved.UpdatedBy, saved.Reason, saved.UpdatedAt, saved.IterationID, saved.CallerPluginID); err != nil {
				return fmt.Errorf("update collab grant: %w", err)
			}
		}
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"callerPluginId": saved.CallerPluginID,
				"level":          saved.Level,
				"version":        saved.Version,
				"reason":         saved.Reason,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: saved.IterationID,
				Kind:        "collab.grant_updated",
				Actor:       saved.UpdatedBy,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return CollabGrant{}, err
	}
	return saved, nil
}

// GetCollabGrant retrieves an explicit collaboration grant if one exists.
func (s *Store) GetCollabGrant(ctx context.Context, iterationID, callerPluginID string) (CollabGrant, bool, error) {
	var g CollabGrant
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, caller_plugin_id, level, version, updated_by, reason, created_at, updated_at
		FROM collab_grants
		WHERE iteration_id = ? AND caller_plugin_id = ?
	`, iterationID, callerPluginID).Scan(
		&g.IterationID, &g.CallerPluginID, &g.Level, &g.Version,
		&g.UpdatedBy, &g.Reason, &g.CreatedAt, &g.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return CollabGrant{}, false, nil
	}
	if err != nil {
		return CollabGrant{}, false, fmt.Errorf("get collab grant: %w", err)
	}
	return g, true, nil
}

// ListCollabGrants lists all explicit collaboration grants for an iteration ordered by caller_plugin_id.
func (s *Store) ListCollabGrants(ctx context.Context, iterationID string) ([]CollabGrant, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, caller_plugin_id, level, version, updated_by, reason, created_at, updated_at
		FROM collab_grants
		WHERE iteration_id = ?
		ORDER BY caller_plugin_id ASC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list collab grants: %w", err)
	}
	defer rows.Close()

	out := make([]CollabGrant, 0)
	for rows.Next() {
		var g CollabGrant
		if err := rows.Scan(
			&g.IterationID, &g.CallerPluginID, &g.Level, &g.Version,
			&g.UpdatedBy, &g.Reason, &g.CreatedAt, &g.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan collab grant: %w", err)
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// CreateCollabSuggestion persists a new peer-plugin suggestion and audit event atomically.
func (s *Store) CreateCollabSuggestion(ctx context.Context, sg CollabSuggestion, eventID string) (CollabSuggestion, error) {
	now := s.NowMs()
	if sg.Kind == "" {
		sg.Kind = "general"
	}
	if sg.Status == "" {
		sg.Status = "open"
	}
	sg.CreatedAt = now
	sg.UpdatedAt = now
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getIterationTx(ctx, tx, sg.IterationID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO collab_suggestions (
				id, iteration_id, task_id, caller_plugin_id, kind, title, body, status, operation_id, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, sg.ID, sg.IterationID, sg.TaskID, sg.CallerPluginID, sg.Kind, sg.Title, sg.Body, sg.Status, sg.OperationID, sg.CreatedAt, sg.UpdatedAt); err != nil {
			return fmt.Errorf("insert collab suggestion: %w", err)
		}
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"suggestionId":   sg.ID,
				"taskId":         sg.TaskID,
				"callerPluginId": sg.CallerPluginID,
				"kind":           sg.Kind,
				"title":          sg.Title,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: sg.IterationID,
				TaskID:      sg.TaskID,
				Kind:        "collab.suggestion_submitted",
				Actor:       "plugin:" + sg.CallerPluginID,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return CollabSuggestion{}, err
	}
	return sg, nil
}

// ListCollabSuggestions lists suggestions for an iteration ordered newest first.
func (s *Store) ListCollabSuggestions(ctx context.Context, iterationID string, limit int) ([]CollabSuggestion, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, task_id, caller_plugin_id, kind, title, body, status, operation_id, created_at, updated_at
		FROM collab_suggestions
		WHERE iteration_id = ?
		ORDER BY created_at DESC, id DESC
		LIMIT ?
	`, iterationID, limit)
	if err != nil {
		return nil, fmt.Errorf("list collab suggestions: %w", err)
	}
	defer rows.Close()

	out := make([]CollabSuggestion, 0)
	for rows.Next() {
		var sg CollabSuggestion
		if err := rows.Scan(
			&sg.ID, &sg.IterationID, &sg.TaskID, &sg.CallerPluginID,
			&sg.Kind, &sg.Title, &sg.Body, &sg.Status, &sg.OperationID,
			&sg.CreatedAt, &sg.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan collab suggestion: %w", err)
		}
		out = append(out, sg)
	}
	return out, rows.Err()
}

// GetCollabOperation looks up a previously completed idempotent collaboration operation.
func (s *Store) GetCollabOperation(ctx context.Context, iterationID, callerPluginID, action, dedupKey string) (CollabOperation, bool, error) {
	var op CollabOperation
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, caller_plugin_id, action, dedup_key, response_json, created_at
		FROM collab_operations
		WHERE iteration_id = ? AND caller_plugin_id = ? AND action = ? AND dedup_key = ?
	`, iterationID, callerPluginID, action, dedupKey).Scan(
		&op.IterationID, &op.CallerPluginID, &op.Action, &op.DedupKey, &op.ResponseJSON, &op.CreatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return CollabOperation{}, false, nil
	}
	if err != nil {
		return CollabOperation{}, false, fmt.Errorf("get collab operation: %w", err)
	}
	return op, true, nil
}

// SaveCollabOperation stores an idempotent collaboration operation result (ignore if already saved).
func (s *Store) SaveCollabOperation(ctx context.Context, op CollabOperation) error {
	if op.CreatedAt == 0 {
		op.CreatedAt = s.NowMs()
	}
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO collab_operations (
				iteration_id, caller_plugin_id, action, dedup_key, response_json, created_at
			) VALUES (?, ?, ?, ?, ?, ?)
		`, op.IterationID, op.CallerPluginID, op.Action, op.DedupKey, op.ResponseJSON, op.CreatedAt)
		if err != nil {
			return fmt.Errorf("insert collab operation: %w", err)
		}
		return nil
	})
}

// GetCollabEventState retrieves the persisted event/throttle state for an iteration.
func (s *Store) GetCollabEventState(ctx context.Context, iterationID string) (CollabEventState, bool, error) {
	var st CollabEventState
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, last_status, last_status_fingerprint, last_status_emitted_at,
			last_decision_fingerprint, last_decision_emitted_at, completed_emitted_at,
			last_progress_at, last_progress_seq, last_stalled_emitted_at,
			last_stalled_for_progress_at, updated_at
		FROM collab_event_state
		WHERE iteration_id = ?
	`, iterationID).Scan(
		&st.IterationID, &st.LastStatus, &st.LastStatusFingerprint, &st.LastStatusEmittedAt,
		&st.LastDecisionFingerprint, &st.LastDecisionEmittedAt, &st.CompletedEmittedAt,
		&st.LastProgressAt, &st.LastProgressSeq, &st.LastStalledEmittedAt,
		&st.LastStalledForProgress, &st.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return CollabEventState{}, false, nil
	}
	if err != nil {
		return CollabEventState{}, false, fmt.Errorf("get collab event state: %w", err)
	}
	return st, true, nil
}

// UpsertCollabEventState saves the event/throttle state for an iteration.
func (s *Store) UpsertCollabEventState(ctx context.Context, st CollabEventState) error {
	st.UpdatedAt = s.NowMs()
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO collab_event_state (
				iteration_id, last_status, last_status_fingerprint, last_status_emitted_at,
				last_decision_fingerprint, last_decision_emitted_at, completed_emitted_at,
				last_progress_at, last_progress_seq, last_stalled_emitted_at,
				last_stalled_for_progress_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				last_status = excluded.last_status,
				last_status_fingerprint = excluded.last_status_fingerprint,
				last_status_emitted_at = excluded.last_status_emitted_at,
				last_decision_fingerprint = excluded.last_decision_fingerprint,
				last_decision_emitted_at = excluded.last_decision_emitted_at,
				completed_emitted_at = excluded.completed_emitted_at,
				last_progress_at = excluded.last_progress_at,
				last_progress_seq = excluded.last_progress_seq,
				last_stalled_emitted_at = excluded.last_stalled_emitted_at,
				last_stalled_for_progress_at = excluded.last_stalled_for_progress_at,
				updated_at = excluded.updated_at
		`,
			st.IterationID, st.LastStatus, st.LastStatusFingerprint, st.LastStatusEmittedAt,
			st.LastDecisionFingerprint, st.LastDecisionEmittedAt, st.CompletedEmittedAt,
			st.LastProgressAt, st.LastProgressSeq, st.LastStalledEmittedAt,
			st.LastStalledForProgress, st.UpdatedAt,
		)
		if err != nil {
			return fmt.Errorf("upsert collab event state: %w", err)
		}
		return nil
	})
}

// UpsertCollabTaskAssignment records a preferred approved worker agent for a task.
func (s *Store) UpsertCollabTaskAssignment(ctx context.Context, a CollabTaskAssignment, eventID string) (CollabTaskAssignment, error) {
	a.UpdatedAt = s.NowMs()
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getTaskTx(ctx, tx, a.IterationID, a.TaskID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO collab_task_assignments (
				iteration_id, task_id, preferred_agent_id, assigned_by, reason, updated_at
			) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id, task_id) DO UPDATE SET
				preferred_agent_id = excluded.preferred_agent_id,
				assigned_by = excluded.assigned_by,
				reason = excluded.reason,
				updated_at = excluded.updated_at
		`, a.IterationID, a.TaskID, a.PreferredAgentID, a.AssignedBy, a.Reason, a.UpdatedAt); err != nil {
			return fmt.Errorf("upsert collab task assignment: %w", err)
		}
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"taskId":           a.TaskID,
				"preferredAgentId": a.PreferredAgentID,
				"reason":           a.Reason,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: a.IterationID,
				TaskID:      a.TaskID,
				Kind:        "collab.task_reassigned",
				Actor:       a.AssignedBy,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return CollabTaskAssignment{}, err
	}
	return a, nil
}

// GetCollabTaskAssignment returns a task's preferred worker assignment if set.
func (s *Store) GetCollabTaskAssignment(ctx context.Context, iterationID, taskID string) (CollabTaskAssignment, bool, error) {
	var a CollabTaskAssignment
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, task_id, preferred_agent_id, assigned_by, reason, updated_at
		FROM collab_task_assignments
		WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID).Scan(
		&a.IterationID, &a.TaskID, &a.PreferredAgentID, &a.AssignedBy, &a.Reason, &a.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return CollabTaskAssignment{}, false, nil
	}
	if err != nil {
		return CollabTaskAssignment{}, false, fmt.Errorf("get collab task assignment: %w", err)
	}
	return a, true, nil
}

// TaskPriorityUpdate specifies a priority update for one task.
type TaskPriorityUpdate struct {
	TaskID   string `json:"taskId"`
	Priority int    `json:"priority"`
}

// ReorderTasks atomically updates priorities for the given non-terminal tasks and refreshes plan_fingerprint.
func (s *Store) ReorderTasks(ctx context.Context, iterationID string, updates []TaskPriorityUpdate, actor, eventID string) ([]domain.Task, error) {
	if len(updates) == 0 {
		return nil, fmt.Errorf("%w: updates must not be empty", domain.ErrInvalidInput)
	}
	now := s.NowMs()
	var updatedTasks []domain.Task
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getIterationTx(ctx, tx, iterationID); err != nil {
			return err
		}
		for _, u := range updates {
			t, err := getTaskTx(ctx, tx, iterationID, u.TaskID)
			if err != nil {
				return err
			}
			switch t.Status {
			case domain.TaskAccepted, domain.TaskSkipped, domain.TaskCancelled:
				return fmt.Errorf("%w: cannot reorder terminal task %s (%s)", domain.ErrInvalidInput, t.ID, t.Status)
			}
			if _, err := tx.ExecContext(ctx, `
				UPDATE tasks SET priority = ?, version = version + 1, updated_at = ?
				WHERE iteration_id = ? AND id = ?
			`, u.Priority, now, iterationID, u.TaskID); err != nil {
				return fmt.Errorf("update task priority %s: %w", u.TaskID, err)
			}
			t.Priority = u.Priority
			t.Version++
			t.UpdatedAt = now
			updatedTasks = append(updatedTasks, t)
		}
		if _, err := s.RefreshPlanFingerprintTx(ctx, tx, iterationID); err != nil {
			return err
		}
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{"updates": updates})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				Kind:        "collab.tasks_reordered",
				Actor:       actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return updatedTasks, nil
}

// UpdateIterationDependencies atomically replaces the DAG edges of an iteration and refreshes plan_fingerprint.
func (s *Store) UpdateIterationDependencies(ctx context.Context, iterationID string, edges []domain.TaskEdge, actor, eventID string) error {
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getIterationTx(ctx, tx, iterationID); err != nil {
			return err
		}
		if err := s.ReplaceEdgesTx(ctx, tx, iterationID, edges); err != nil {
			return err
		}
		if _, err := s.RefreshPlanFingerprintTx(ctx, tx, iterationID); err != nil {
			return err
		}
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{"edgeCount": len(edges)})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				Kind:        "collab.dependencies_updated",
				Actor:       actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}
		return nil
	})
}

// RequeueTaskForRetry transitions a failed or blocked task back to queued with an audit event.
func (s *Store) RequeueTaskForRetry(ctx context.Context, iterationID, taskID, actor, reason, eventID string) (domain.Task, error) {
	now := s.NowMs()
	var updated domain.Task
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		t, err := getTaskTx(ctx, tx, iterationID, taskID)
		if err != nil {
			return err
		}
		if t.Status != domain.TaskFailed && t.Status != domain.TaskBlocked {
			return fmt.Errorf("%w: task %s is %s; only failed or blocked tasks can be retried", domain.ErrInvalidInput, taskID, t.Status)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE tasks
			SET status = ?, wait_reason = '', version = version + 1, updated_at = ?
			WHERE iteration_id = ? AND id = ?
		`, string(domain.TaskQueued), now, iterationID, taskID); err != nil {
			return fmt.Errorf("requeue task %s: %w", taskID, err)
		}
		t.Status = domain.TaskQueued
		t.WaitReason = ""
		t.Version++
		t.UpdatedAt = now
		updated = t
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"taskId": taskID,
				"reason": reason,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				TaskID:      taskID,
				Kind:        "collab.task_retried",
				Actor:       actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return domain.Task{}, err
	}
	return updated, nil
}
