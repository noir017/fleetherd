package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// Record appends to the history once per event key; a key seen before is a duplicate and adds nothing.
func (t *Tx) Record(ctx context.Context, e HistoryEntry) (bool, error) {
	if e.At == 0 {
		e.At = t.now
	}
	if len(e.Detail) == 0 {
		e.Detail = json.RawMessage("{}")
	}
	res, err := t.tx.ExecContext(ctx, `INSERT OR IGNORE INTO history (iid, task, event_key, actor, kind, detail, at) VALUES (?,?,?,?,?,?,?)`,
		nullStr(e.IID), nullStr(e.Task), e.EventKey, e.Actor, e.Kind, string(e.Detail), e.At)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

func (t *Tx) Seen(ctx context.Context, eventKey string) (bool, error) {
	var one int
	err := t.tx.QueryRowContext(ctx, "SELECT 1 FROM history WHERE event_key = ?", eventKey).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (t *Tx) HistoryByKey(ctx context.Context, eventKey string) (HistoryEntry, error) {
	var e HistoryEntry
	var iidCol, task sql.NullString
	var detail string
	err := t.tx.QueryRowContext(ctx, `SELECT seq, iid, task, event_key, actor, kind, detail, at FROM history WHERE event_key = ?`, eventKey).
		Scan(&e.Seq, &iidCol, &task, &e.EventKey, &e.Actor, &e.Kind, &detail, &e.At)
	if errors.Is(err, sql.ErrNoRows) {
		return e, ErrNotFound
	}
	if err != nil {
		return e, err
	}
	e.IID, e.Task, e.Detail = iidCol.String, task.String, json.RawMessage(detail)
	return e, nil
}

func (s *Store) History(ctx context.Context, iid string, after int64, limit int) ([]HistoryEntry, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `SELECT seq, iid, task, event_key, actor, kind, detail, at FROM history
		WHERE iid = ? AND seq > ? ORDER BY seq LIMIT ?`, iid, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []HistoryEntry
	for rows.Next() {
		var e HistoryEntry
		var iidCol, task sql.NullString
		var detail string
		if err := rows.Scan(&e.Seq, &iidCol, &task, &e.EventKey, &e.Actor, &e.Kind, &detail, &e.At); err != nil {
			return nil, err
		}
		e.IID, e.Task, e.Detail = iidCol.String, task.String, json.RawMessage(detail)
		out = append(out, e)
	}
	return out, rows.Err()
}

// HistoryBefore pages back through an iteration's history, newest first; before 0 starts at the newest.
func (s *Store) HistoryBefore(ctx context.Context, iid string, before int64, limit int) ([]HistoryEntry, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	if before <= 0 {
		before = 1 << 62
	}
	rows, err := s.db.QueryContext(ctx, `SELECT seq, iid, task, event_key, actor, kind, detail, at FROM history
		WHERE iid = ? AND seq < ? ORDER BY seq DESC LIMIT ?`, iid, before, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []HistoryEntry
	for rows.Next() {
		var e HistoryEntry
		var iidCol, task sql.NullString
		var detail string
		if err := rows.Scan(&e.Seq, &iidCol, &task, &e.EventKey, &e.Actor, &e.Kind, &detail, &e.At); err != nil {
			return nil, err
		}
		e.IID, e.Task, e.Detail = iidCol.String, task.String, json.RawMessage(detail)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) Seen(ctx context.Context, eventKey string) (bool, error) {
	var one int
	err := s.db.QueryRowContext(ctx, "SELECT 1 FROM history WHERE event_key = ?", eventKey).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (s *Store) LatestSeq(ctx context.Context) (int64, error) {
	var n int64
	err := s.db.QueryRowContext(ctx, "SELECT COALESCE(MAX(seq),0) FROM history").Scan(&n)
	return n, err
}

const actionCols = `id, iid, task, kind, state, expected, request, result, attempts, due_at, updated_at`

func scanAction(r scanner) (Action, error) {
	var a Action
	var task, result sql.NullString
	var expected, request string
	var due sql.NullInt64
	if err := r.Scan(&a.ID, &a.IID, &task, &a.Kind, &a.State, &expected, &request, &result, &a.Attempts, &due, &a.UpdatedAt); err != nil {
		return a, err
	}
	a.Task, a.Expected, a.Request, a.DueAt = task.String, json.RawMessage(expected), json.RawMessage(request), due.Int64
	if result.Valid {
		a.Result = json.RawMessage(result.String)
	}
	return a, nil
}

func (t *Tx) Action(ctx context.Context, id string) (Action, error) {
	a, err := scanAction(t.tx.QueryRowContext(ctx, "SELECT "+actionCols+" FROM actions WHERE id = ?", id))
	if errors.Is(err, sql.ErrNoRows) {
		return a, ErrNotFound
	}
	return a, err
}

func (s *Store) Action(ctx context.Context, id string) (Action, error) {
	a, err := scanAction(s.db.QueryRowContext(ctx, "SELECT "+actionCols+" FROM actions WHERE id = ?", id))
	if errors.Is(err, sql.ErrNoRows) {
		return a, ErrNotFound
	}
	return a, err
}

// ReadyActions lists ready actions of one kind for an iteration, oldest first.
func (s *Store) ReadyActions(ctx context.Context, iid, kind string) ([]Action, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+actionCols+` FROM actions WHERE iid = ? AND kind = ? AND state = ? ORDER BY updated_at, id`,
		iid, kind, ActionReady)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Action
	for rows.Next() {
		a, err := scanAction(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// PutAction writes an action the first time its id is seen; later calls leave it as it is.
func (t *Tx) PutAction(ctx context.Context, a Action) error {
	if len(a.Expected) == 0 {
		a.Expected = json.RawMessage("{}")
	}
	if len(a.Request) == 0 {
		a.Request = json.RawMessage("{}")
	}
	_, err := t.tx.ExecContext(ctx, `INSERT OR IGNORE INTO actions (`+actionCols+`) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
		a.ID, a.IID, nullStr(a.Task), a.Kind, a.State, string(a.Expected), string(a.Request), nil, 0, nullInt(a.DueAt), t.now)
	return err
}

// Claim moves a ready action to running and counts the attempt; it reports false when someone else has it.
func (t *Tx) Claim(ctx context.Context, id string) (bool, error) {
	res, err := t.tx.ExecContext(ctx, `UPDATE actions SET state = ?, attempts = attempts + 1, updated_at = ?
		WHERE id = ? AND state = ? AND (due_at IS NULL OR due_at <= ?)`, ActionRunning, t.now, id, ActionReady, t.now)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

func (t *Tx) FinishAction(ctx context.Context, id, state string, result any, dueAt int64) error {
	res, err := t.tx.ExecContext(ctx, `UPDATE actions SET state = ?, result = ?, due_at = ?, updated_at = ? WHERE id = ?`,
		state, toJSON(result), nullInt(dueAt), t.now, id)
	return mustOne(res, err)
}

// ReleaseAction returns a running action to ready without counting the attempt.
func (t *Tx) ReleaseAction(ctx context.Context, id string) error {
	res, err := t.tx.ExecContext(ctx, `UPDATE actions SET state = ?, attempts = MAX(attempts - 1, 0), updated_at = ? WHERE id = ?`,
		ActionReady, t.now, id)
	return mustOne(res, err)
}

// RunningToReady puts back what was under way when the plugin stopped, to be checked before it is tried again.
func (s *Store) RunningToReady(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, "UPDATE actions SET state = ? WHERE state = ?", ActionReady, ActionRunning)
	return err
}
