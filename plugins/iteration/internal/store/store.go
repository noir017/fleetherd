package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"

	_ "modernc.org/sqlite"
)

const schemaVersion = 6

const schema = `
CREATE TABLE iterations (
  id TEXT PRIMARY KEY,
  create_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  state_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL,
  grant_id TEXT,
  baseline_oid TEXT,
  main_topic_id TEXT,
  main_last_active_at INTEGER,
  wake_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX main_topic ON iterations(main_topic_id) WHERE main_topic_id IS NOT NULL;
CREATE TABLE tasks (
  iid TEXT NOT NULL REFERENCES iterations(id),
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  source_key TEXT NOT NULL,
  spec TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  phase TEXT NOT NULL,
  wait_reason TEXT,
  wait_detail TEXT,
  wake_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  spec_rev INTEGER NOT NULL DEFAULT 1,
  output_rev INTEGER,
  reworks INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (iid, id),
  UNIQUE (iid, source_key),
  UNIQUE (iid, seq)
);
CREATE TABLE needs (
  iid TEXT NOT NULL,
  task TEXT NOT NULL,
  parent TEXT NOT NULL,
  PRIMARY KEY (iid, task, parent),
  CHECK (task <> parent),
  FOREIGN KEY (iid, task) REFERENCES tasks(iid, id),
  FOREIGN KEY (iid, parent) REFERENCES tasks(iid, id)
);
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  iid TEXT NOT NULL REFERENCES iterations(id),
  task TEXT,
  role TEXT NOT NULL,
  agent TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  topic_id TEXT,
  turn_id TEXT,
  turn_seq INTEGER,
  state TEXT NOT NULL,
  input TEXT NOT NULL,
  result TEXT,
  started_at INTEGER NOT NULL,
  sent_at INTEGER,
  ended_at INTEGER,
  FOREIGN KEY (iid, task) REFERENCES tasks(iid, id)
);
CREATE UNIQUE INDEX one_task_run ON runs(iid, task, role) WHERE ended_at IS NULL AND task IS NOT NULL;
CREATE UNIQUE INDEX one_role_run ON runs(iid, role) WHERE ended_at IS NULL AND task IS NULL;
CREATE TABLE outputs (
  iid TEXT NOT NULL,
  task TEXT NOT NULL,
  rev INTEGER NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id),
  spec_rev INTEGER NOT NULL,
  manifest TEXT NOT NULL,
  body TEXT,
  review TEXT,
  acceptance TEXT,
  delivery TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (iid, task, rev),
  FOREIGN KEY (iid, task) REFERENCES tasks(iid, id)
);
CREATE TABLE actions (
  id TEXT PRIMARY KEY,
  iid TEXT NOT NULL REFERENCES iterations(id),
  task TEXT,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  expected TEXT NOT NULL,
  request TEXT NOT NULL,
  result TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (iid, task) REFERENCES tasks(iid, id)
);
CREATE TABLE history (
  seq INTEGER PRIMARY KEY,
  iid TEXT REFERENCES iterations(id),
  task TEXT,
  event_key TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX queue ON tasks(iid, phase, priority DESC, position, id);
CREATE INDEX downstream ON needs(iid, parent);
CREATE INDEX topic_runs ON runs(topic_id, turn_seq);
CREATE INDEX pending_actions ON actions(state, due_at);
CREATE INDEX timeline ON history(iid, seq);
CREATE TABLE turn_usage (
  iid TEXT NOT NULL REFERENCES iterations(id) ON DELETE CASCADE,
  turn_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  turn_id TEXT,
  turn_seq INTEGER NOT NULL,
  agent TEXT NOT NULL,
  role TEXT NOT NULL,
  tokens INTEGER,
  tokens_short INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL,
  PRIMARY KEY (iid, turn_key)
);
CREATE INDEX turn_usage_at ON turn_usage(iid, at);
`

var ErrNotFound = errors.New("not found")

type Store struct {
	db  *sql.DB
	now func() int64
}

func Open(dir string, now func() int64) (*Store, error) {
	dsn := "file:" + filepath.Join(dir, "iteration-v2.db") +
		"?_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &Store{db: db, now: now}
	if err := s.migrate(context.Background()); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate(ctx context.Context) error {
	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return err
	}
	switch {
	case v == schemaVersion:
		return nil
	case v > schemaVersion:
		return fmt.Errorf("iteration database is version %d, this plugin knows up to %d", v, schemaVersion)
	case v == 1, v == 2, v == 3, v == 4, v == 5:
		return s.tx(ctx, func(tx *sql.Tx) error {
			if v == 1 {
				if _, err := tx.ExecContext(ctx, `DROP INDEX IF EXISTS one_manager_run; CREATE UNIQUE INDEX one_role_run ON runs(iid, role) WHERE ended_at IS NULL AND task IS NULL;`); err != nil {
					return err
				}
			}
			if v < 3 {
				if _, err := tx.ExecContext(ctx, `ALTER TABLE iterations ADD COLUMN main_topic_id TEXT; CREATE INDEX IF NOT EXISTS main_topic ON iterations(main_topic_id) WHERE main_topic_id IS NOT NULL;`); err != nil {
					return err
				}
			}
			if v < 4 {
				if _, err := tx.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS turn_usage (
  iid TEXT NOT NULL REFERENCES iterations(id) ON DELETE CASCADE,
  turn_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  turn_id TEXT,
  turn_seq INTEGER NOT NULL,
  agent TEXT NOT NULL,
  role TEXT NOT NULL,
  tokens INTEGER,
  tokens_short INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL,
  PRIMARY KEY (iid, turn_key)
);
CREATE INDEX IF NOT EXISTS turn_usage_at ON turn_usage(iid, at);`); err != nil {
					return err
				}
			}
			if v < 5 {
				if _, err := tx.ExecContext(ctx, `ALTER TABLE iterations ADD COLUMN main_last_active_at INTEGER;`); err != nil {
					return err
				}
			}
			if v < 6 {
				if _, err := tx.ExecContext(ctx, `UPDATE tasks SET wait_reason = NULL, wait_detail = NULL, wake_at = NULL WHERE phase IN ('done', 'skipped', 'cancelled') AND (wait_reason IS NOT NULL OR wait_detail IS NOT NULL OR wake_at IS NOT NULL);`); err != nil {
					return err
				}
			}
			_, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", schemaVersion))
			return err
		})
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, schema); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", schemaVersion))
		return err
	})
}

func (s *Store) tx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

// Tx runs fn in one transaction; the engine uses it to change several records together.
func (s *Store) Tx(ctx context.Context, fn func(*Tx) error) error {
	return s.tx(ctx, func(tx *sql.Tx) error { return fn(&Tx{tx: tx, now: s.now()}) })
}

type Tx struct {
	tx  *sql.Tx
	now int64
}

func (t *Tx) Now() int64 { return t.now }

type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

func toJSON(v any) string {
	if v == nil {
		return "null"
	}
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}

func fromJSON[T any](s sql.NullString) (T, error) {
	var out T
	if !s.Valid || s.String == "" || s.String == "null" {
		return out, nil
	}
	err := json.Unmarshal([]byte(s.String), &out)
	return out, err
}

func msgCol(m *Msg) sql.NullString {
	if !m.Set() {
		return sql.NullString{}
	}
	return sql.NullString{String: toJSON(m), Valid: true}
}

// readMsg reads back what msgCol wrote; plain text from before is said as it is.
func readMsg(s sql.NullString) *Msg {
	if !s.Valid || s.String == "" {
		return nil
	}
	var m Msg
	if json.Unmarshal([]byte(s.String), &m) == nil && m.Code != "" {
		return &m
	}
	return &Msg{Code: "text", Params: map[string]any{"text": s.String}}
}

func nullStr(s string) sql.NullString { return sql.NullString{String: s, Valid: s != ""} }

func nullInt(v int64) sql.NullInt64 { return sql.NullInt64{Int64: v, Valid: v != 0} }
