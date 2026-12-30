package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

const iterationCols = `id, create_key, state, state_reason, revision, config, grant_id, baseline_oid, wake_at, created_at, updated_at, control`

type scanner interface{ Scan(dest ...any) error }

func scanIteration(r scanner) (Iteration, error) {
	var it Iteration
	var reason, cfg, grant, base, control sql.NullString
	var wake sql.NullInt64
	if err := r.Scan(&it.ID, &it.CreateKey, &it.State, &reason, &it.Revision, &cfg, &grant, &base, &wake, &it.CreatedAt, &it.UpdatedAt, &control); err != nil {
		return it, err
	}
	c, err := fromJSON[Config](cfg)
	if err != nil {
		return it, fmt.Errorf("iteration %s config: %w", it.ID, err)
	}
	if it.Control, err = fromJSON[Control](control); err != nil {
		return it, fmt.Errorf("iteration %s control: %w", it.ID, err)
	}
	it.Config, it.StateReason, it.GrantID, it.BaselineOID, it.WakeAt = c, reason.String, grant.String, base.String, wake.Int64
	return it, nil
}

func getIteration(ctx context.Context, q queryer, where string, arg any) (Iteration, error) {
	it, err := scanIteration(q.QueryRowContext(ctx, "SELECT "+iterationCols+" FROM iterations WHERE "+where, arg))
	if errors.Is(err, sql.ErrNoRows) {
		return it, ErrNotFound
	}
	return it, err
}

func (s *Store) Iteration(ctx context.Context, id string) (Iteration, error) {
	return getIteration(ctx, s.db, "id = ?", id)
}

func (s *Store) IterationByCreateKey(ctx context.Context, key string) (Iteration, error) {
	return getIteration(ctx, s.db, "create_key = ?", key)
}

func (t *Tx) Iteration(ctx context.Context, id string) (Iteration, error) {
	return getIteration(ctx, t.tx, "id = ?", id)
}

func (s *Store) Iterations(ctx context.Context, states ...string) ([]Iteration, error) {
	q := "SELECT " + iterationCols + " FROM iterations"
	args := make([]any, 0, len(states))
	if len(states) > 0 {
		q += " WHERE state IN (" + strings.TrimSuffix(strings.Repeat("?,", len(states)), ",") + ")"
		for _, st := range states {
			args = append(args, st)
		}
	}
	rows, err := s.db.QueryContext(ctx, q+" ORDER BY created_at DESC, id", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Iteration
	for rows.Next() {
		it, err := scanIteration(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, it)
	}
	return out, rows.Err()
}

// InsertIteration writes a new iteration, or reports the one already made under the same create key.
func (t *Tx) InsertIteration(ctx context.Context, it Iteration) (Iteration, bool, error) {
	if old, err := getIteration(ctx, t.tx, "create_key = ?", it.CreateKey); err == nil {
		return old, false, nil
	} else if !errors.Is(err, ErrNotFound) {
		return it, false, err
	}
	it.CreatedAt, it.UpdatedAt, it.Revision = t.now, t.now, 1
	_, err := t.tx.ExecContext(ctx, `INSERT INTO iterations (`+iterationCols+`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
		it.ID, it.CreateKey, it.State, nullStr(it.StateReason), it.Revision, toJSON(it.Config), nullStr(it.GrantID),
		nullStr(it.BaselineOID), nullInt(it.WakeAt), it.CreatedAt, it.UpdatedAt, toJSON(it.Control))
	return it, true, err
}

// IterationUpdate changes the fields that are set; Reason is written as given whenever State is set.
type IterationUpdate struct {
	State       string
	Reason      *string
	GrantID     *string
	BaselineOID *string
	WakeAt      *int64
	Config      *Config
	Control     *Control
}

func (t *Tx) UpdateIteration(ctx context.Context, id string, u IterationUpdate) error {
	sets := []string{"revision = revision + 1", "updated_at = ?"}
	args := []any{t.now}
	if u.State != "" {
		sets, args = append(sets, "state = ?"), append(args, u.State)
	}
	if u.Reason != nil {
		sets, args = append(sets, "state_reason = ?"), append(args, nullStr(*u.Reason))
	}
	if u.GrantID != nil {
		sets, args = append(sets, "grant_id = ?"), append(args, nullStr(*u.GrantID))
	}
	if u.BaselineOID != nil {
		sets, args = append(sets, "baseline_oid = ?"), append(args, nullStr(*u.BaselineOID))
	}
	if u.WakeAt != nil {
		sets, args = append(sets, "wake_at = ?"), append(args, nullInt(*u.WakeAt))
	}
	if u.Config != nil {
		sets, args = append(sets, "config = ?"), append(args, toJSON(*u.Config))
	}
	if u.Control != nil {
		sets, args = append(sets, "control = ?"), append(args, toJSON(*u.Control))
	}
	res, err := t.tx.ExecContext(ctx, "UPDATE iterations SET "+strings.Join(sets, ", ")+" WHERE id = ?", append(args, id)...)
	return mustOne(res, err)
}

func mustOne(res sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrNotFound
	}
	return nil
}

const taskCols = `iid, id, seq, source_key, spec, priority, position, approved, phase, wait_reason, wait_detail, wake_at, revision, spec_rev, output_rev, reworks, created_at, updated_at, held, wait_args`

func scanTask(r scanner) (Task, error) {
	var t Task
	var spec, wait, detail, held, wargs sql.NullString
	var wake, outRev sql.NullInt64
	var approved int
	if err := r.Scan(&t.IID, &t.ID, &t.Seq, &t.SourceKey, &spec, &t.Priority, &t.Position, &approved, &t.Phase, &wait, &detail,
		&wake, &t.Revision, &t.SpecRev, &outRev, &t.Reworks, &t.CreatedAt, &t.UpdatedAt, &held, &wargs); err != nil {
		return t, err
	}
	sp, err := fromJSON[TaskSpec](spec)
	if err != nil {
		return t, fmt.Errorf("task %s/%s spec: %w", t.IID, t.ID, err)
	}
	if t.Held, err = fromJSON[*Hold](held); err != nil {
		return t, fmt.Errorf("task %s/%s hold: %w", t.IID, t.ID, err)
	}
	if t.WaitArgs, err = fromJSON[map[string]any](wargs); err != nil {
		return t, fmt.Errorf("task %s/%s wait: %w", t.IID, t.ID, err)
	}
	t.Spec, t.Approved, t.WaitReason, t.WaitDetail, t.WakeAt, t.OutputRev = sp, approved == 1, wait.String, detail.String, wake.Int64, int(outRev.Int64)
	return t, nil
}

func listTasks(ctx context.Context, q queryer, iid string) ([]Task, error) {
	rows, err := q.QueryContext(ctx, "SELECT "+taskCols+" FROM tasks WHERE iid = ? ORDER BY priority DESC, position, seq", iid)
	if err != nil {
		return nil, err
	}
	var out []Task
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, t)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	needs, err := listNeeds(ctx, q, iid)
	if err != nil {
		return nil, err
	}
	for i := range out {
		out[i].Needs = needs[out[i].ID]
	}
	return out, nil
}

func listNeeds(ctx context.Context, q queryer, iid string) (map[string][]string, error) {
	rows, err := q.QueryContext(ctx, "SELECT task, parent FROM needs WHERE iid = ? ORDER BY task, parent", iid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][]string{}
	for rows.Next() {
		var task, parent string
		if err := rows.Scan(&task, &parent); err != nil {
			return nil, err
		}
		out[task] = append(out[task], parent)
	}
	return out, rows.Err()
}

func (s *Store) Tasks(ctx context.Context, iid string) ([]Task, error) {
	return listTasks(ctx, s.db, iid)
}

func (t *Tx) Tasks(ctx context.Context, iid string) ([]Task, error) { return listTasks(ctx, t.tx, iid) }

func getTask(ctx context.Context, q queryer, iid, id string) (Task, error) {
	t, err := scanTask(q.QueryRowContext(ctx, "SELECT "+taskCols+" FROM tasks WHERE iid = ? AND id = ?", iid, id))
	if errors.Is(err, sql.ErrNoRows) {
		return t, ErrNotFound
	}
	if err != nil {
		return t, err
	}
	needs, err := listNeeds(ctx, q, iid)
	t.Needs = needs[id]
	return t, err
}

func (s *Store) Task(ctx context.Context, iid, id string) (Task, error) {
	return getTask(ctx, s.db, iid, id)
}

func (t *Tx) Task(ctx context.Context, iid, id string) (Task, error) {
	return getTask(ctx, t.tx, iid, id)
}

// NewTask is a task to add; Needs names tasks already in the iteration, or earlier ones of the same batch by their Ref.
type NewTask struct {
	SourceKey string
	Ref       string
	Spec      TaskSpec
	Priority  int
	Approved  bool
	Needs     []string
}

// AddTasks adds a batch in one go. A source key seen before returns the task made for it, and adds nothing.
func (t *Tx) AddTasks(ctx context.Context, iid string, batch []NewTask) ([]Task, error) {
	var seq, pos int
	if err := t.tx.QueryRowContext(ctx, "SELECT COALESCE(MAX(seq),0), COALESCE(MAX(position),0) FROM tasks WHERE iid = ?", iid).Scan(&seq, &pos); err != nil {
		return nil, err
	}
	refs := map[string]string{}
	out := make([]Task, 0, len(batch))
	for _, n := range batch {
		if old, err := scanTask(t.tx.QueryRowContext(ctx, "SELECT "+taskCols+" FROM tasks WHERE iid = ? AND source_key = ?", iid, n.SourceKey)); err == nil {
			if n.Ref != "" {
				refs[n.Ref] = old.ID
			}
			out = append(out, old)
			continue
		} else if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		seq++
		pos++
		task := Task{IID: iid, ID: fmt.Sprintf("t%d", seq), Seq: seq, SourceKey: n.SourceKey, Spec: n.Spec, Priority: n.Priority,
			Position: pos, Approved: n.Approved, Phase: PhaseWork, Revision: 1, SpecRev: 1, CreatedAt: t.now, UpdatedAt: t.now}
		if _, err := t.tx.ExecContext(ctx, `INSERT INTO tasks (iid, id, seq, source_key, spec, priority, position, approved, phase, revision, spec_rev, created_at, updated_at)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, iid, task.ID, seq, n.SourceKey, toJSON(n.Spec), n.Priority, pos, boolInt(n.Approved), PhaseWork, 1, 1, t.now, t.now); err != nil {
			return nil, err
		}
		if n.Ref != "" {
			refs[n.Ref] = task.ID
		}
		for _, need := range n.Needs {
			parent := need
			if id, ok := refs[need]; ok {
				parent = id
			}
			if _, err := t.tx.ExecContext(ctx, "INSERT OR IGNORE INTO needs (iid, task, parent) VALUES (?,?,?)", iid, task.ID, parent); err != nil {
				return nil, fmt.Errorf("task %q needs %q: %w", task.Spec.Title, need, err)
			}
			task.Needs = append(task.Needs, parent)
		}
		out = append(out, task)
	}
	return out, nil
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// TaskUpdate changes the fields that are set. Wait is always written with Phase, so a new phase never keeps an old
// reason or an old time to wait for; Detail and Args are always written with Wait.
type TaskUpdate struct {
	Phase     string
	Wait      *string
	Detail    *string
	Args      map[string]any
	OutputRev *int
	Approved  *bool
	Reworks   *int
	Spec      *TaskSpec
	WakeAt    *int64
	Position  *int
	// Held sets the hold; Release takes it away.
	Held    *Hold
	Release bool
}

func (t *Tx) UpdateTask(ctx context.Context, iid, id string, u TaskUpdate) error {
	sets := []string{"revision = revision + 1", "updated_at = ?"}
	args := []any{t.now}
	if u.Phase != "" {
		sets, args = append(sets, "phase = ?"), append(args, u.Phase)
		if u.Wait == nil {
			empty := ""
			u.Wait = &empty
		}
		if u.WakeAt == nil {
			var zero int64
			u.WakeAt = &zero
		}
	}
	if u.Wait != nil {
		sets, args = append(sets, "wait_reason = ?"), append(args, nullStr(*u.Wait))
		if u.Detail == nil {
			empty := ""
			u.Detail = &empty
		}
		wa := sql.NullString{}
		if len(u.Args) > 0 {
			wa = sql.NullString{String: toJSON(u.Args), Valid: true}
		}
		sets, args = append(sets, "wait_args = ?"), append(args, wa)
	}
	if u.WakeAt != nil {
		sets, args = append(sets, "wake_at = ?"), append(args, nullInt(*u.WakeAt))
	}
	if u.Position != nil {
		sets, args = append(sets, "position = ?"), append(args, *u.Position)
	}
	if u.Held != nil {
		sets, args = append(sets, "held = ?"), append(args, toJSON(u.Held))
	} else if u.Release {
		sets = append(sets, "held = NULL")
	}
	if u.Detail != nil {
		sets, args = append(sets, "wait_detail = ?"), append(args, nullStr(*u.Detail))
	}
	if u.OutputRev != nil {
		sets, args = append(sets, "output_rev = ?"), append(args, *u.OutputRev)
	}
	if u.Approved != nil {
		sets, args = append(sets, "approved = ?"), append(args, boolInt(*u.Approved))
	}
	if u.Reworks != nil {
		sets, args = append(sets, "reworks = ?"), append(args, *u.Reworks)
	}
	if u.Spec != nil {
		sets, args = append(sets, "spec = ?"), append(args, toJSON(*u.Spec))
	}
	res, err := t.tx.ExecContext(ctx, "UPDATE tasks SET "+strings.Join(sets, ", ")+" WHERE iid = ? AND id = ?", append(args, iid, id)...)
	return mustOne(res, err)
}

// Ready lists the approved tasks that wait for a session, in dispatch order: an executor's when every prerequisite is
// done, a reviewer's when there is a version to look at. A task a person holds, or one that is to wait a while, is not.
func (t *Tx) Ready(ctx context.Context, iid string) ([]Task, error) {
	rows, err := t.tx.QueryContext(ctx, `SELECT `+prefixed("t.", taskCols)+` FROM tasks AS t
		WHERE t.iid = ? AND t.approved = 1 AND t.wait_reason IS NULL AND t.held IS NULL AND (t.wake_at IS NULL OR t.wake_at <= `+fmt.Sprint(t.now)+`)
		  AND NOT EXISTS (SELECT 1 FROM runs AS r WHERE r.iid = t.iid AND r.task = t.id AND r.ended_at IS NULL)
		  AND ((t.phase = ? AND NOT EXISTS (SELECT 1 FROM needs AS n JOIN tasks AS p ON p.iid = n.iid AND p.id = n.parent
		                  WHERE n.iid = t.iid AND n.task = t.id AND p.phase <> ?))
		       OR (t.phase = ? AND t.output_rev IS NOT NULL))
		ORDER BY t.priority DESC, t.position, t.seq`, iid, PhaseWork, PhaseDone, PhaseReview)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Task
	for rows.Next() {
		task, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, task)
	}
	return out, rows.Err()
}

// Wakeable clears the waits of the given kinds whose time has come; they end by themselves.
func (t *Tx) Wakeable(ctx context.Context, iid string, reasons ...string) (int64, error) {
	if len(reasons) == 0 {
		return 0, nil
	}
	q := "UPDATE tasks SET wait_reason = NULL, wait_detail = NULL, wait_args = NULL, wake_at = NULL, revision = revision + 1, updated_at = ? " +
		"WHERE iid = ? AND wake_at IS NOT NULL AND wake_at <= ? AND wait_reason IN (" + strings.TrimSuffix(strings.Repeat("?,", len(reasons)), ",") + ")"
	args := []any{t.now, iid, t.now}
	for _, r := range reasons {
		args = append(args, r)
	}
	res, err := t.tx.ExecContext(ctx, q, args...)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func prefixed(p, cols string) string {
	parts := strings.Split(cols, ", ")
	for i := range parts {
		parts[i] = p + parts[i]
	}
	return strings.Join(parts, ", ")
}
