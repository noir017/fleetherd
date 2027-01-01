package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

const runCols = `id, iid, task, role, agent, topic_key, topic_id, turn_id, turn_seq, state, input, result, started_at, sent_at, ended_at`

func scanRun(r scanner) (Run, error) {
	var run Run
	var task, topic, turn, input, result sql.NullString
	var seq, sent, ended sql.NullInt64
	if err := r.Scan(&run.ID, &run.IID, &task, &run.Role, &run.Agent, &run.TopicKey, &topic, &turn, &seq, &run.State, &input, &result,
		&run.StartedAt, &sent, &ended); err != nil {
		return run, err
	}
	in, err := fromJSON[RunInput](input)
	if err != nil {
		return run, err
	}
	res, err := fromJSON[RunResult](result)
	if err != nil {
		return run, err
	}
	run.Task, run.TopicID, run.TurnID, run.TurnSeq = task.String, topic.String, turn.String, int(seq.Int64)
	run.Input, run.Result, run.SentAt, run.EndedAt = in, res, sent.Int64, ended.Int64
	return run, nil
}

func queryRuns(ctx context.Context, q queryer, where string, args ...any) ([]Run, error) {
	rows, err := q.QueryContext(ctx, "SELECT "+runCols+" FROM runs WHERE "+where+" ORDER BY started_at, id", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Run
	for rows.Next() {
		run, err := scanRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, run)
	}
	return out, rows.Err()
}

func (s *Store) ActiveRuns(ctx context.Context, iid string) ([]Run, error) {
	return queryRuns(ctx, s.db, "iid = ? AND ended_at IS NULL", iid)
}

func (t *Tx) ActiveRuns(ctx context.Context, iid string) ([]Run, error) {
	return queryRuns(ctx, t.tx, "iid = ? AND ended_at IS NULL", iid)
}

func (s *Store) TaskRuns(ctx context.Context, iid, task string) ([]Run, error) {
	return queryRuns(ctx, s.db, "iid = ? AND task = ?", iid, task)
}

func (t *Tx) TaskRuns(ctx context.Context, iid, task string) ([]Run, error) {
	return queryRuns(ctx, t.tx, "iid = ? AND task = ?", iid, task)
}

// RoleRuns lists an iteration's runs of one role that serve no task: the main agent's.
func (t *Tx) RoleRuns(ctx context.Context, iid, role string) ([]Run, error) {
	return queryRuns(ctx, t.tx, "iid = ? AND role = ? AND task IS NULL", iid, role)
}

func (s *Store) IterationRuns(ctx context.Context, iid string) ([]Run, error) {
	return queryRuns(ctx, s.db, "iid = ?", iid)
}

// RunsByTopic lists the runs a topic served, newest last.
func (s *Store) RunsByTopic(ctx context.Context, topicID string) ([]Run, error) {
	return queryRuns(ctx, s.db, "topic_id = ?", topicID)
}

func (t *Tx) Run(ctx context.Context, id string) (Run, error) {
	run, err := scanRun(t.tx.QueryRowContext(ctx, "SELECT "+runCols+" FROM runs WHERE id = ?", id))
	if errors.Is(err, sql.ErrNoRows) {
		return run, ErrNotFound
	}
	return run, err
}

func (s *Store) Run(ctx context.Context, id string) (Run, error) {
	run, err := scanRun(s.db.QueryRowContext(ctx, "SELECT "+runCols+" FROM runs WHERE id = ?", id))
	if errors.Is(err, sql.ErrNoRows) {
		return run, ErrNotFound
	}
	return run, err
}

func (t *Tx) CountRuns(ctx context.Context, iid, task, role string) (int, error) {
	var n int
	err := t.tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM runs WHERE iid = ? AND task = ? AND role = ?", iid, task, role).Scan(&n)
	return n, err
}

func (t *Tx) InsertRun(ctx context.Context, run Run) error {
	_, err := t.tx.ExecContext(ctx, `INSERT INTO runs (`+runCols+`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		run.ID, run.IID, nullStr(run.Task), run.Role, run.Agent, run.TopicKey, nullStr(run.TopicID), nullStr(run.TurnID),
		nullInt(int64(run.TurnSeq)), run.State, toJSON(run.Input), toJSON(run.Result), run.StartedAt, nullInt(run.SentAt), nullInt(run.EndedAt))
	return err
}

// SaveRun writes back what changed on a run, provided it is still in the state the caller read it in.
func (t *Tx) SaveRun(ctx context.Context, run Run, fromState string) error {
	res, err := t.tx.ExecContext(ctx, `UPDATE runs SET topic_id = ?, turn_id = ?, turn_seq = ?, state = ?, input = ?, result = ?, sent_at = ?, ended_at = ?
		WHERE id = ? AND state = ?`, nullStr(run.TopicID), nullStr(run.TurnID), nullInt(int64(run.TurnSeq)), run.State, toJSON(run.Input),
		toJSON(run.Result), nullInt(run.SentAt), nullInt(run.EndedAt), run.ID, fromState)
	return mustOne(res, err)
}

const outputCols = `iid, task, rev, run_id, spec_rev, manifest, review, acceptance, delivery, created_at`

func scanOutput(r scanner) (Output, error) {
	var o Output
	var manifest, review, acceptance, delivery sql.NullString
	if err := r.Scan(&o.IID, &o.Task, &o.Rev, &o.RunID, &o.SpecRev, &manifest, &review, &acceptance, &delivery, &o.CreatedAt); err != nil {
		return o, err
	}
	var err error
	if o.Manifest, err = fromJSON[Manifest](manifest); err != nil {
		return o, err
	}
	if o.Review, err = fromJSON[*Verdict](review); err != nil {
		return o, err
	}
	if o.Acceptance, err = fromJSON[*Acceptance](acceptance); err != nil {
		return o, err
	}
	o.Delivery, err = fromJSON[*Delivery](delivery)
	return o, err
}

func getOutput(ctx context.Context, q queryer, iid, task string, rev int) (Output, error) {
	o, err := scanOutput(q.QueryRowContext(ctx, "SELECT "+outputCols+" FROM outputs WHERE iid = ? AND task = ? AND rev = ?", iid, task, rev))
	if errors.Is(err, sql.ErrNoRows) {
		return o, ErrNotFound
	}
	return o, err
}

func (s *Store) Output(ctx context.Context, iid, task string, rev int) (Output, error) {
	return getOutput(ctx, s.db, iid, task, rev)
}

func (t *Tx) Output(ctx context.Context, iid, task string, rev int) (Output, error) {
	return getOutput(ctx, t.tx, iid, task, rev)
}

func (s *Store) OutputBody(ctx context.Context, iid, task string, rev int) (string, error) {
	var body sql.NullString
	err := s.db.QueryRowContext(ctx, "SELECT body FROM outputs WHERE iid = ? AND task = ? AND rev = ?", iid, task, rev).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return body.String, err
}

func (s *Store) Outputs(ctx context.Context, iid string) ([]Output, error) {
	return listOutputs(ctx, s.db, iid)
}

func (t *Tx) Outputs(ctx context.Context, iid string) ([]Output, error) {
	return listOutputs(ctx, t.tx, iid)
}

func (s *Store) TaskOutputs(ctx context.Context, iid, task string) ([]Output, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+outputCols+" FROM outputs WHERE iid = ? AND task = ? ORDER BY rev", iid, task)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Output
	for rows.Next() {
		o, err := scanOutput(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func listOutputs(ctx context.Context, q queryer, iid string) ([]Output, error) {
	rows, err := q.QueryContext(ctx, "SELECT "+outputCols+" FROM outputs WHERE iid = ? ORDER BY task, rev", iid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Output
	for rows.Next() {
		o, err := scanOutput(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func (t *Tx) InsertOutput(ctx context.Context, o Output) error {
	_, err := t.tx.ExecContext(ctx, `INSERT INTO outputs (iid, task, rev, run_id, spec_rev, manifest, body, created_at) VALUES (?,?,?,?,?,?,?,?)`,
		o.IID, o.Task, o.Rev, o.RunID, o.SpecRev, toJSON(o.Manifest), o.Body, t.now)
	return err
}

func (t *Tx) MaxOutputRev(ctx context.Context, iid, task string) (int, error) {
	var n int
	err := t.tx.QueryRowContext(ctx, "SELECT COALESCE(MAX(rev),0) FROM outputs WHERE iid = ? AND task = ?", iid, task).Scan(&n)
	return n, err
}

// OutputUpdate sets the decisions recorded on one output version.
type OutputUpdate struct {
	Review     *Verdict
	Acceptance *Acceptance
	Delivery   *Delivery
}

func (t *Tx) UpdateOutput(ctx context.Context, iid, task string, rev int, u OutputUpdate) error {
	var sets []string
	var args []any
	if u.Review != nil {
		sets, args = append(sets, "review = ?"), append(args, toJSON(u.Review))
	}
	if u.Acceptance != nil {
		sets, args = append(sets, "acceptance = ?"), append(args, toJSON(u.Acceptance))
	}
	if u.Delivery != nil {
		sets, args = append(sets, "delivery = ?"), append(args, toJSON(u.Delivery))
	}
	if len(sets) == 0 {
		return nil
	}
	res, err := t.tx.ExecContext(ctx, "UPDATE outputs SET "+strings.Join(sets, ", ")+" WHERE iid = ? AND task = ? AND rev = ?", append(args, iid, task, rev)...)
	return mustOne(res, err)
}
