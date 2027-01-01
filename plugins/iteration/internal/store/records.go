package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

const iterationCols = `id, create_key, state, state_reason, revision, config, grant_id, baseline_oid, main_topic_id, main_last_active_at, wake_at, created_at, updated_at`

type scanner interface{ Scan(dest ...any) error }

func scanIteration(r scanner) (Iteration, error) {
	var it Iteration
	var reason, cfg, grant, base, mainTopic sql.NullString
	var mainActive, wake sql.NullInt64
	if err := r.Scan(&it.ID, &it.CreateKey, &it.State, &reason, &it.Revision, &cfg, &grant, &base, &mainTopic, &mainActive, &wake, &it.CreatedAt, &it.UpdatedAt); err != nil {
		return it, err
	}
	c, err := fromJSON[Config](cfg)
	if err != nil {
		return it, fmt.Errorf("iteration %s config: %w", it.ID, err)
	}
	it.Config, it.StateReason, it.GrantID, it.BaselineOID, it.MainTopicID, it.MainLastActiveAt, it.WakeAt = c, readMsg(reason), grant.String, base.String, mainTopic.String, mainActive.Int64, wake.Int64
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

func (s *Store) IterationByMainTopic(ctx context.Context, topicID string) (Iteration, error) {
	return getIteration(ctx, s.db, "main_topic_id = ?", topicID)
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
	_, err := t.tx.ExecContext(ctx, `INSERT INTO iterations (`+iterationCols+`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		it.ID, it.CreateKey, it.State, msgCol(it.StateReason), it.Revision, toJSON(it.Config), nullStr(it.GrantID),
		nullStr(it.BaselineOID), nullStr(it.MainTopicID), nullInt(it.MainLastActiveAt), nullInt(it.WakeAt), it.CreatedAt, it.UpdatedAt)
	return it, true, err
}

// IterationUpdate changes the fields that are set. A Reason that says nothing clears the one there.
type IterationUpdate struct {
	State       string
	Reason      *Msg
	GrantID     *string
	BaselineOID *string
	WakeAt      *int64
	Config      *Config
}

func (t *Tx) UpdateIteration(ctx context.Context, id string, u IterationUpdate) error {
	sets := []string{"revision = revision + 1", "updated_at = ?"}
	args := []any{t.now}
	if u.State != "" {
		sets, args = append(sets, "state = ?"), append(args, u.State)
	}
	if u.Reason != nil {
		sets, args = append(sets, "state_reason = ?"), append(args, msgCol(u.Reason))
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
	res, err := t.tx.ExecContext(ctx, "UPDATE iterations SET "+strings.Join(sets, ", ")+" WHERE id = ?", append(args, id)...)
	return mustOne(res, err)
}

func (s *Store) SetMainTopicID(ctx context.Context, id, topicID string) error {
	res, err := s.db.ExecContext(ctx, "UPDATE iterations SET main_topic_id = ?, updated_at = ? WHERE id = ?", nullStr(topicID), s.now(), id)
	return mustOne(res, err)
}

// SetMainLastActiveAt advances the persistent main chat's last-activity timestamp monotonically.
func (s *Store) SetMainLastActiveAt(ctx context.Context, id string, at int64) error {
	if at <= 0 {
		return nil
	}
	res, err := s.db.ExecContext(ctx,
		"UPDATE iterations SET main_last_active_at = CASE WHEN main_last_active_at IS NULL OR main_last_active_at < ? THEN ? ELSE main_last_active_at END WHERE id = ?",
		at, at, id)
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

const taskCols = `iid, id, seq, source_key, spec, priority, position, approved, phase, wait_reason, wait_detail, wake_at, revision, spec_rev, output_rev, reworks, created_at, updated_at`

func scanTask(r scanner) (Task, error) {
	var t Task
	var spec, wait, detail sql.NullString
	var wake, outRev sql.NullInt64
	var approved int
	if err := r.Scan(&t.IID, &t.ID, &t.Seq, &t.SourceKey, &spec, &t.Priority, &t.Position, &approved, &t.Phase, &wait, &detail,
		&wake, &t.Revision, &t.SpecRev, &outRev, &t.Reworks, &t.CreatedAt, &t.UpdatedAt); err != nil {
		return t, err
	}
	sp, err := fromJSON[TaskSpec](spec)
	if err != nil {
		return t, fmt.Errorf("task %s/%s spec: %w", t.IID, t.ID, err)
	}
	t.Spec, t.Approved, t.WaitReason, t.WaitDetail, t.WakeAt, t.OutputRev = sp, approved == 1, wait.String, readMsg(detail), wake.Int64, int(outRev.Int64)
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

// TaskUpdate changes the fields that are set. Wait is always written with Phase, so a new phase never keeps an old reason.
type TaskUpdate struct {
	Phase     string
	Wait      *string
	Detail    *Msg
	WakeAt    *int64
	OutputRev *int
	Approved  *bool
	Reworks   *int
	Priority  *int
	Position  *int
	Spec      *TaskSpec
	BumpSpecRev bool
}

func (t *Tx) UpdateTask(ctx context.Context, iid, id string, u TaskUpdate) error {
	sets := []string{"revision = revision + 1", "updated_at = ?"}
	args := []any{t.now}
	if u.Phase != "" {
		sets, args = append(sets, "phase = ?"), append(args, u.Phase)
		if IsFinishedPhase(u.Phase) {
			empty := ""
			var zero int64
			u.Wait, u.Detail, u.WakeAt = &empty, &Msg{}, &zero
		} else if u.Wait == nil {
			empty := ""
			u.Wait = &empty
		}
	}
	if u.Wait != nil {
		sets, args = append(sets, "wait_reason = ?"), append(args, nullStr(*u.Wait))
		if u.Detail == nil {
			u.Detail = &Msg{}
		}
		if u.WakeAt == nil {
			var zero int64
			u.WakeAt = &zero
		}
	}
	if u.Detail != nil {
		sets, args = append(sets, "wait_detail = ?"), append(args, msgCol(u.Detail))
	}
	if u.WakeAt != nil {
		sets, args = append(sets, "wake_at = ?"), append(args, nullInt(*u.WakeAt))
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
	if u.Priority != nil {
		sets, args = append(sets, "priority = ?"), append(args, *u.Priority)
	}
	if u.Position != nil {
		sets, args = append(sets, "position = ?"), append(args, *u.Position)
	}
	if u.Spec != nil {
		sets, args = append(sets, "spec = ?"), append(args, toJSON(*u.Spec))
	}
	if u.BumpSpecRev {
		sets = append(sets, "spec_rev = spec_rev + 1")
	}
	res, err := t.tx.ExecContext(ctx, "UPDATE tasks SET "+strings.Join(sets, ", ")+" WHERE iid = ? AND id = ?", append(args, iid, id)...)
	return mustOne(res, err)
}

// SetTaskPosition adjusts a task's queue position without bumping its revision or spec_rev.
func (t *Tx) SetTaskPosition(ctx context.Context, iid, id string, pos int) error {
	res, err := t.tx.ExecContext(ctx, "UPDATE tasks SET position = ? WHERE iid = ? AND id = ?", pos, iid, id)
	return mustOne(res, err)
}

// ReplaceNeeds replaces all prerequisite edges of one task within the current transaction.
func (t *Tx) ReplaceNeeds(ctx context.Context, iid, task string, parents []string) error {
	if _, err := t.tx.ExecContext(ctx, "DELETE FROM needs WHERE iid = ? AND task = ?", iid, task); err != nil {
		return err
	}
	for _, parent := range parents {
		if _, err := t.tx.ExecContext(ctx, "INSERT INTO needs (iid, task, parent) VALUES (?,?,?)", iid, task, parent); err != nil {
			return fmt.Errorf("task %s needs %q: %w", task, parent, err)
		}
	}
	return nil
}

// Ready lists the approved tasks that wait for a session, in dispatch order: highest priority first; at the same
// priority, tasks waiting for review precede tasks waiting to start; within the same group, by position then seq.
func (t *Tx) Ready(ctx context.Context, iid string) ([]Task, error) {
	rows, err := t.tx.QueryContext(ctx, `SELECT `+prefixed("t.", taskCols)+` FROM tasks AS t
		WHERE t.iid = ? AND t.approved = 1 AND t.wait_reason IS NULL
		  AND NOT EXISTS (SELECT 1 FROM runs AS r WHERE r.iid = t.iid AND r.task = t.id AND r.ended_at IS NULL)
		  AND ((t.phase = ? AND NOT EXISTS (SELECT 1 FROM needs AS n JOIN tasks AS p ON p.iid = n.iid AND p.id = n.parent
		                  WHERE n.iid = t.iid AND n.task = t.id AND p.phase <> ?))
		       OR (t.phase = ? AND t.output_rev IS NOT NULL))
		ORDER BY t.priority DESC, CASE WHEN t.phase = ? THEN 0 ELSE 1 END, t.position, t.seq`,
		iid, PhaseWork, PhaseDone, PhaseReview, PhaseReview)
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

func prefixed(p, cols string) string {
	parts := strings.Split(cols, ", ")
	for i := range parts {
		parts[i] = p + parts[i]
	}
	return strings.Join(parts, ", ")
}
