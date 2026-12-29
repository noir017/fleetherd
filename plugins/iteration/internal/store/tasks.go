package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

type queryExecer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// CreateTaskTx inserts a task inside an existing transaction and returns the persisted row.
// If dedupKey is non-empty and already exists in the iteration, returns the existing task with duplicate=true.
func (s *Store) CreateTaskTx(
	ctx context.Context,
	tx *sql.Tx,
	t domain.Task,
	eventID, actor string,
) (created domain.Task, duplicate bool, err error) {
	if !domain.StableIDRegexp.MatchString(t.ID) {
		return domain.Task{}, false, fmt.Errorf("%w: invalid task id %q", domain.ErrInvalidInput, t.ID)
	}
	if strings.TrimSpace(t.Title) == "" {
		return domain.Task{}, false, fmt.Errorf("%w: task title is required", domain.ErrInvalidInput)
	}
	if t.Kind == "" {
		t.Kind = domain.TaskKindComplete
	}
	if !t.Kind.Valid() {
		return domain.Task{}, false, fmt.Errorf("%w: invalid task kind %q", domain.ErrInvalidInput, t.Kind)
	}
	if !t.Source.Valid() {
		return domain.Task{}, false, fmt.Errorf("%w: invalid task source %q", domain.ErrInvalidInput, t.Source)
	}
	if t.Status == "" {
		t.Status = domain.TaskQueued
	}
	if !t.Status.Valid() {
		return domain.Task{}, false, fmt.Errorf("%w: invalid task status %q", domain.ErrInvalidInput, t.Status)
	}

	if t.DedupKey != "" {
		existing, getErr := getTaskByDedupKeyTx(ctx, tx, t.IterationID, t.DedupKey)
		if getErr == nil {
			return existing, true, nil
		}
		if !errors.Is(getErr, domain.ErrNotFound) {
			return domain.Task{}, false, getErr
		}
	}

	if existing, getErr := getTaskTx(ctx, tx, t.IterationID, t.ID); getErr == nil {
		return existing, true, nil
	} else if !errors.Is(getErr, domain.ErrNotFound) {
		return domain.Task{}, false, getErr
	}

	var nextSeq int64
	if err := tx.QueryRowContext(
		ctx,
		`SELECT COALESCE(MAX(seq), 0) + 1 FROM tasks WHERE iteration_id = ?`,
		t.IterationID,
	).Scan(&nextSeq); err != nil {
		return domain.Task{}, false, fmt.Errorf("next task seq: %w", err)
	}

	now := s.NowMs()
	t.Seq = nextSeq
	t.Version = 1
	t.CreatedAt = now
	t.UpdatedAt = now

	var dedup sql.NullString
	if t.DedupKey != "" {
		dedup = sql.NullString{String: t.DedupKey, Valid: true}
	}

	_, err = tx.ExecContext(ctx, `
		INSERT INTO tasks (
			iteration_id, id, title, description, acceptance_criteria, kind,
			source, raw_request, originator, dedup_key, priority, seq, status,
			wait_reason, version, current_attempt, needs_recheck, recheck_reason,
			recheck_source_task_id, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		t.IterationID, t.ID, t.Title, t.Description, t.AcceptanceCriteria, string(t.Kind),
		string(t.Source), t.RawRequest, t.Originator, dedup, t.Priority, t.Seq, string(t.Status),
		t.WaitReason, t.Version, t.CurrentAttempt, boolToInt(t.NeedsRecheck), t.RecheckReason,
		t.RecheckSourceID, t.CreatedAt, t.UpdatedAt,
	)
	if err != nil {
		return domain.Task{}, false, fmt.Errorf("insert task %q: %w", t.ID, err)
	}

	if eventID != "" {
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: t.IterationID,
			TaskID:      t.ID,
			Kind:        "task.created",
			Actor:       actor,
			PayloadJSON: fmt.Sprintf(`{"source":%q,"status":%q}`, t.Source, t.Status),
		}); err != nil {
			return domain.Task{}, false, err
		}
	}
	return t, false, nil
}

// CreateTask persists a single task and refreshes the iteration's plan fingerprint atomically.
func (s *Store) CreateTask(ctx context.Context, t domain.Task, eventID, actor string) (domain.Task, bool, error) {
	var created domain.Task
	var dup bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var txErr error
		created, dup, txErr = s.CreateTaskTx(ctx, tx, t, eventID, actor)
		if txErr != nil || dup {
			return txErr
		}
		_, txErr = s.RefreshPlanFingerprintTx(ctx, tx, t.IterationID)
		return txErr
	})
	return created, dup, err
}

// GetTask fetches a single task by (iterationID, taskID).
func (s *Store) GetTask(ctx context.Context, iterationID, taskID string) (domain.Task, error) {
	return getTaskQuery(ctx, s.db, iterationID, taskID)
}

// GetTaskTx fetches a single task inside an existing transaction.
func (s *Store) GetTaskTx(ctx context.Context, tx *sql.Tx, iterationID, taskID string) (domain.Task, error) {
	return getTaskQuery(ctx, tx, iterationID, taskID)
}

func getTaskTx(ctx context.Context, tx *sql.Tx, iterationID, taskID string) (domain.Task, error) {
	return getTaskQuery(ctx, tx, iterationID, taskID)
}

func getTaskQuery(ctx context.Context, q queryRower, iterationID, taskID string) (domain.Task, error) {
	row := q.QueryRowContext(ctx, `
		SELECT iteration_id, id, title, description, acceptance_criteria, kind,
			source, raw_request, originator, dedup_key, priority, seq, status,
			wait_reason, version, current_attempt, needs_recheck, recheck_reason,
			recheck_source_task_id, created_at, updated_at
		FROM tasks
		WHERE iteration_id = ? AND id = ?
	`, iterationID, taskID)
	t, err := scanTask(row)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Task{}, fmt.Errorf("%w: task %s/%s", domain.ErrNotFound, iterationID, taskID)
	}
	return t, err
}

func getTaskByDedupKeyTx(ctx context.Context, tx *sql.Tx, iterationID, dedupKey string) (domain.Task, error) {
	row := tx.QueryRowContext(ctx, `
		SELECT iteration_id, id, title, description, acceptance_criteria, kind,
			source, raw_request, originator, dedup_key, priority, seq, status,
			wait_reason, version, current_attempt, needs_recheck, recheck_reason,
			recheck_source_task_id, created_at, updated_at
		FROM tasks
		WHERE iteration_id = ? AND dedup_key = ?
	`, iterationID, dedupKey)
	t, err := scanTask(row)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Task{}, fmt.Errorf("%w: dedup_key %q", domain.ErrNotFound, dedupKey)
	}
	return t, err
}

// ListTasks returns all tasks in an iteration ordered by priority DESC, seq ASC, id ASC.
func (s *Store) ListTasks(ctx context.Context, iterationID string) ([]domain.Task, error) {
	return listTasksQuery(ctx, s.db, iterationID)
}

// ListTasksTx returns all tasks in an iteration inside an existing transaction.
func (s *Store) ListTasksTx(ctx context.Context, tx *sql.Tx, iterationID string) ([]domain.Task, error) {
	return listTasksQuery(ctx, tx, iterationID)
}

func listTasksTx(ctx context.Context, tx *sql.Tx, iterationID string) ([]domain.Task, error) {
	return listTasksQuery(ctx, tx, iterationID)
}

func listTasksQuery(ctx context.Context, q queryExecer, iterationID string) ([]domain.Task, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT iteration_id, id, title, description, acceptance_criteria, kind,
			source, raw_request, originator, dedup_key, priority, seq, status,
			wait_reason, version, current_attempt, needs_recheck, recheck_reason,
			recheck_source_task_id, created_at, updated_at
		FROM tasks
		WHERE iteration_id = ?
		ORDER BY priority DESC, seq ASC, id ASC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list tasks: %w", err)
	}
	defer rows.Close()

	var out []domain.Task
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// UpdateTaskStatus transitions a task's status with optimistic version checking and an atomic audit event.
func (s *Store) UpdateTaskStatus(
	ctx context.Context,
	iterationID, taskID string,
	expectedVersion int64,
	nextStatus domain.TaskStatus,
	waitReason, eventID, actor string,
) (domain.Task, error) {
	if !nextStatus.Valid() {
		return domain.Task{}, fmt.Errorf("%w: invalid task status %q", domain.ErrInvalidInput, nextStatus)
	}
	var updated domain.Task
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var txErr error
		updated, txErr = s.UpdateTaskStatusTx(ctx, tx, iterationID, taskID, expectedVersion, nextStatus, waitReason, eventID, actor)
		if txErr != nil {
			return txErr
		}
		_, txErr = s.RefreshPlanFingerprintTx(ctx, tx, iterationID)
		return txErr
	})
	return updated, err
}

// UpdateTaskStatusTx updates a task's status inside tx with optimistic version check.
func (s *Store) UpdateTaskStatusTx(
	ctx context.Context,
	tx *sql.Tx,
	iterationID, taskID string,
	expectedVersion int64,
	nextStatus domain.TaskStatus,
	waitReason, eventID, actor string,
) (domain.Task, error) {
	if !nextStatus.Valid() {
		return domain.Task{}, fmt.Errorf("%w: invalid task status %q", domain.ErrInvalidInput, nextStatus)
	}
	now := s.NowMs()
	res, err := tx.ExecContext(ctx, `
		UPDATE tasks
		SET status = ?, wait_reason = ?, version = version + 1, updated_at = ?
		WHERE iteration_id = ? AND id = ? AND version = ?
	`, string(nextStatus), waitReason, now, iterationID, taskID, expectedVersion)
	if err != nil {
		return domain.Task{}, fmt.Errorf("update task status: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return domain.Task{}, err
	}
	if n == 0 {
		if _, getErr := getTaskTx(ctx, tx, iterationID, taskID); errors.Is(getErr, domain.ErrNotFound) {
			return domain.Task{}, getErr
		}
		return domain.Task{}, fmt.Errorf("%w: task %s/%s expected version %d", domain.ErrVersionConflict, iterationID, taskID, expectedVersion)
	}
	if eventID != "" {
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			TaskID:      taskID,
			Kind:        "task.status_changed",
			Actor:       actor,
			PayloadJSON: fmt.Sprintf(`{"status":%q,"waitReason":%q}`, nextStatus, waitReason),
		}); err != nil {
			return domain.Task{}, err
		}
	}
	return getTaskTx(ctx, tx, iterationID, taskID)
}

// MarkTasksRecheckTx marks downstream tasks as needing recheck after an upstream reopen.
func (s *Store) MarkTasksRecheckTx(
	ctx context.Context,
	tx *sql.Tx,
	iterationID string,
	taskIDs []string,
	sourceTaskID, reason string,
) error {
	now := s.NowMs()
	for _, id := range taskIDs {
		if _, err := tx.ExecContext(ctx, `
			UPDATE tasks
			SET needs_recheck = 1, recheck_reason = ?, recheck_source_task_id = ?,
			    version = version + 1, updated_at = ?
			WHERE iteration_id = ? AND id = ?
		`, reason, sourceTaskID, now, iterationID, id); err != nil {
			return fmt.Errorf("mark recheck %s: %w", id, err)
		}
	}
	return nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanTask(row rowScanner) (domain.Task, error) {
	var t domain.Task
	var kind, source, status string
	var dedup sql.NullString
	var needsRecheck int
	err := row.Scan(
		&t.IterationID, &t.ID, &t.Title, &t.Description, &t.AcceptanceCriteria, &kind,
		&source, &t.RawRequest, &t.Originator, &dedup, &t.Priority, &t.Seq, &status,
		&t.WaitReason, &t.Version, &t.CurrentAttempt, &needsRecheck, &t.RecheckReason,
		&t.RecheckSourceID, &t.CreatedAt, &t.UpdatedAt,
	)
	if err != nil {
		return domain.Task{}, err
	}
	t.Kind = domain.TaskKind(kind)
	t.Source = domain.TaskSource(source)
	t.Status = domain.TaskStatus(status)
	if dedup.Valid {
		t.DedupKey = dedup.String
	}
	t.NeedsRecheck = needsRecheck != 0
	return t, nil
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
