package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// GrantHandover says that a new authorization is in force and the ones before it are still to be taken back.
type GrantHandover struct {
	IterationID string
	FromHost    string
	FromDir     string // "" when the directory is the same
	MovedAt     int64
	Seq         int64 // counts how often it was asked for
}

// MoveIteration notes that the work goes on in another directory than fromDir. It is noted before the settings change.
func (s *Store) MoveIteration(ctx context.Context, iterationID, fromHost, fromDir string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO grant_handovers (iteration_id, from_host, from_dir, moved_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(iteration_id) DO UPDATE SET
			from_host = excluded.from_host, from_dir = excluded.from_dir, moved_at = excluded.moved_at, seq = seq + 1
	`, iterationID, fromHost, fromDir, s.NowMs())
	return err
}

func askGrantHandoverTx(ctx context.Context, tx *sql.Tx, iterationID string) error {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO grant_handovers (iteration_id) SELECT id FROM iterations WHERE id = ?
		ON CONFLICT(iteration_id) DO UPDATE SET seq = seq + 1
	`, iterationID)
	return err
}

func (s *Store) GetGrantHandover(ctx context.Context, iterationID string) (GrantHandover, bool, error) {
	h := GrantHandover{IterationID: iterationID}
	err := s.db.QueryRowContext(ctx, `SELECT from_host, from_dir, moved_at, seq FROM grant_handovers WHERE iteration_id = ?`, iterationID).
		Scan(&h.FromHost, &h.FromDir, &h.MovedAt, &h.Seq)
	if errors.Is(err, sql.ErrNoRows) {
		return h, false, nil
	}
	return h, err == nil, err
}

func (s *Store) ListGrantHandovers(ctx context.Context) ([]string, error) {
	return s.ids(ctx, `SELECT iteration_id FROM grant_handovers`)
}

// HasLeft notes that nothing is left to be done about the directory before; the grants may still have to be taken back.
func (s *Store) HasLeft(ctx context.Context, h GrantHandover) error {
	_, err := s.db.ExecContext(ctx, `UPDATE grant_handovers SET from_host = '', from_dir = '' WHERE iteration_id = ? AND seq = ?`, h.IterationID, h.Seq)
	return err
}

// EndGrantHandover forgets h, unless it was asked for again in the meantime.
func (s *Store) EndGrantHandover(ctx context.Context, h GrantHandover) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM grant_handovers WHERE iteration_id = ? AND seq = ?`, h.IterationID, h.Seq)
	return err
}

const leftBehind = `
	FROM tasks t JOIN grant_handovers h ON h.iteration_id = t.iteration_id AND h.from_dir <> ''
	JOIN task_attempts a ON a.iteration_id = t.iteration_id AND a.task_id = t.id AND a.attempt_no = t.current_attempt
	WHERE t.iteration_id = ? AND a.started_at <= h.moved_at
		AND t.status NOT IN ('accepted', 'skipped', 'cancelled', 'pending_approval')
		AND NOT EXISTS (SELECT 1 FROM void_attempts v WHERE v.iteration_id = t.iteration_id AND v.task_id = t.id AND v.attempt_no = t.current_attempt)`

// LeftBehind lists the tasks that were begun in the directory the iteration has moved from, and have to be stopped.
func (s *Store) LeftBehind(ctx context.Context, iterationID string) ([]string, error) {
	return s.ids(ctx, `SELECT t.id`+leftBehind+` ORDER BY t.seq`, iterationID)
}

func (s *Store) IsLeftBehind(ctx context.Context, iterationID, taskID string) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*)`+leftBehind+` AND t.id = ?`, iterationID, taskID).Scan(&n)
	return n > 0, err
}

func (s *Store) ids(ctx context.Context, query string, args ...any) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// LeaveTaskBehind puts a task that is left behind before the person. Opened again it gets an attempt that has nothing to do
// with the ones before it: they, and what was found out about them, count for nothing. Their sessions have to be stopped already.
func (s *Store) LeaveTaskBehind(ctx context.Context, iterationID, taskID, from, to, reason, actor string) error {
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		task, err := s.GetTaskTx(ctx, tx, iterationID, taskID)
		if err != nil {
			return err
		}
		now := s.NowMs()
		for _, q := range []struct {
			sql  string
			args []any
		}{
			{`INSERT OR IGNORE INTO void_attempts (iteration_id, task_id, attempt_no, created_at) VALUES (?, ?, ?, ?)`,
				[]any{iterationID, taskID, task.CurrentAttempt, now}},
			{`UPDATE dispatch_claims SET state = 'released', release_reason = ?, finished_at = ?, updated_at = ?
				WHERE iteration_id = ? AND task_id = ? AND state IN ('claimed', 'dispatched')`, []any{reason, now, now, iterationID, taskID}},
			{`UPDATE acceptance_records SET status = 'invalidated', invalidated_reason = ?, invalidated_by = ?, invalidated_at = ?, updated_at = ?
				WHERE iteration_id = ? AND task_id = ? AND status IN ('pending_human', 'landing_failed')`, []any{reason, actor, now, now, iterationID, taskID}},
			{`DELETE FROM human_accepts WHERE iteration_id = ? AND task_id = ?`, []any{iterationID, taskID}},
			{`UPDATE landing_runs SET state = 'failed_error', failure_reason = ?, worktree_cleaned = 1, finished_at = ?, updated_at = ?
				WHERE iteration_id = ? AND task_id = ? AND state NOT IN ('landed') AND finished_at = 0`, []any{reason, now, now, iterationID, taskID}},
			{`DELETE FROM task_recovery_states WHERE iteration_id = ? AND task_id = ?`, []any{iterationID, taskID}},
			{`UPDATE rework_triggers SET action_taken = 'left_behind' WHERE iteration_id = ? AND task_id = ?
				AND action_taken IN ('rework_dispatched', 'manager_decided')`, []any{iterationID, taskID}},
			{`UPDATE task_rework_states SET rework_count = 0, manager_interventions = 0, state = 'idle', assigned_agent_id = '', assigned_model = '',
				assigned_thinking = '', revised_approach = '', block_report_json = '', last_worker_topic_id = '', version = version + 1, updated_at = ?
				WHERE iteration_id = ? AND task_id = ?`, []any{now, iterationID, taskID}},
			{`UPDATE tasks SET status = 'blocked', wait_reason = ?, needs_recheck = 0, recheck_reason = '', version = version + 1, updated_at = ?
				WHERE iteration_id = ? AND id = ?`, []any{reason, now, iterationID, taskID}},
		} {
			if _, err := tx.ExecContext(ctx, q.sql, q.args...); err != nil {
				return fmt.Errorf("leave task behind: %w", err)
			}
		}
		if _, err := s.RefreshPlanFingerprintTx(ctx, tx, iterationID); err != nil {
			return err
		}
		payload, _ := json.Marshal(map[string]any{"attemptNo": task.CurrentAttempt, "was": task.Status, "from": from, "to": to})
		_, err = s.AppendEventTx(ctx, tx, domain.Event{
			EventID: fmt.Sprintf("evt-left-behind:%s:%s:a%d", iterationID, taskID, task.CurrentAttempt), IterationID: iterationID, TaskID: taskID,
			AttemptNo: task.CurrentAttempt, Kind: "task.left_behind", Actor: actor, PayloadJSON: string(payload),
		})
		return err
	})
}
