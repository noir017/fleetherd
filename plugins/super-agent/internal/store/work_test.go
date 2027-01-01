package store

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
)

func TestWorkSessionsAndTerminalFinality(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	w1, err := st.UpsertWorkSession(ctx, WorkSession{
		WorkKey:       "w1",
		TopicID:       "web:main/w1",
		ParentTopicID: "web:main/primary",
		Title:         "Audit repo",
		AgentID:       "worker-1",
	})
	if err != nil {
		t.Fatalf("UpsertWorkSession: %v", err)
	}
	if w1.Status != "running" || w1.ControlStatus != "active" || w1.Visibility != "visible" {
		t.Fatalf("unexpected defaults: %+v", w1)
	}

	cnt, err := st.CountRunningWorkSessions(ctx)
	if err != nil || cnt != 1 {
		t.Fatalf("CountRunningWorkSessions = %d, err=%v", cnt, err)
	}

	// Terminate w1 and verify it cannot be revived.
	w1.Status = "terminated"
	w1.ControlStatus = "terminated"
	if _, err := st.UpsertWorkSession(ctx, w1); err != nil {
		t.Fatalf("terminate upsert: %v", err)
	}
	_, err = st.UpsertWorkSession(ctx, WorkSession{
		WorkKey:       "w1",
		Status:        "running",
		ControlStatus: "active",
	})
	if !errors.Is(err, ErrWorkTerminated) {
		t.Fatalf("expected ErrWorkTerminated, got %v", err)
	}

	// Due archive selection.
	w2, err := st.UpsertWorkSession(ctx, WorkSession{
		WorkKey:      "w2",
		TopicID:      "web:main/w2",
		Status:       "completed",
		ArchiveAfter: 1000,
	})
	if err != nil {
		t.Fatalf("upsert w2: %v", err)
	}
	due, err := st.ListDueArchiveWorkSessions(ctx, 2000)
	if err != nil || len(due) != 1 || due[0].WorkKey != w2.WorkKey {
		t.Fatalf("ListDueArchiveWorkSessions: due=%+v err=%v", due, err)
	}

	// Inflight ops.
	op, err := st.RecordInflightOp(ctx, InflightOp{
		OperationID:    "op-1",
		Kind:           "deliver",
		TargetTopicID:  "web:main/t1",
		PayloadSummary: "hello world",
	})
	if err != nil || op.Status != "inflight" {
		t.Fatalf("RecordInflightOp: op=%+v err=%v", op, err)
	}
	inflight, err := st.ListInflightOps(ctx, "inflight", 10)
	if err != nil || len(inflight) != 1 {
		t.Fatalf("ListInflightOps: %+v err=%v", inflight, err)
	}
	if err := st.UpdateInflightOpStatus(ctx, "op-1", "reconciled_delivered", "verified on target"); err != nil {
		t.Fatalf("UpdateInflightOpStatus: %v", err)
	}
	inflight, err = st.ListInflightOps(ctx, "inflight", 10)
	if err != nil || len(inflight) != 0 {
		t.Fatalf("expected 0 inflight ops after reconcile, got %+v", inflight)
	}
}

func TestHasPendingArchiveWorkSessions(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	has, err := st.HasPendingArchiveWorkSessions(ctx)
	if err != nil || has {
		t.Fatalf("empty store: has=%v err=%v, want false", has, err)
	}

	// Taken-over, terminated, collapsed, or zero-archive-after sessions do not count.
	_, _ = st.UpsertWorkSession(ctx, WorkSession{WorkKey: "w-taken", TopicID: "web:main/t1", Status: "completed", ControlStatus: "taken_over", ArchiveAfter: 1000})
	_, _ = st.UpsertWorkSession(ctx, WorkSession{WorkKey: "w-term", TopicID: "web:main/t2", Status: "terminated", ControlStatus: "terminated", ArchiveAfter: 1000})
	_, _ = st.UpsertWorkSession(ctx, WorkSession{WorkKey: "w-collapsed", TopicID: "web:main/t3", Status: "completed", Visibility: "collapsed", ArchiveAfter: 1000})
	_, _ = st.UpsertWorkSession(ctx, WorkSession{WorkKey: "w-notopic", TopicID: "", Status: "completed", ArchiveAfter: 1000})
	_, _ = st.UpsertWorkSession(ctx, WorkSession{WorkKey: "w-zero", TopicID: "web:main/t4", Status: "completed", ArchiveAfter: 0})
	has, err = st.HasPendingArchiveWorkSessions(ctx)
	if err != nil || has {
		t.Fatalf("only excluded sessions: has=%v err=%v, want false", has, err)
	}

	// Completed visible active session with archive_after > 0 counts.
	_, _ = st.UpsertWorkSession(ctx, WorkSession{WorkKey: "w-pending", TopicID: "web:main/t5", Status: "completed", ArchiveAfter: 5000})
	has, err = st.HasPendingArchiveWorkSessions(ctx)
	if err != nil || !has {
		t.Fatalf("with pending session: has=%v err=%v, want true", has, err)
	}
}

func TestWorkSessionOutcomeMigration(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy.db")

	// Create a pre-upgrade work_sessions table without the outcome column.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	_, err = rawDB.Exec(`
		CREATE TABLE work_sessions (
			work_key TEXT PRIMARY KEY,
			topic_id TEXT NOT NULL DEFAULT '',
			parent_topic_id TEXT NOT NULL DEFAULT '',
			title TEXT NOT NULL DEFAULT '',
			agent_id TEXT NOT NULL DEFAULT '',
			cwd TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			effort TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'running',
			control_status TEXT NOT NULL DEFAULT 'active',
			paused_by TEXT NOT NULL DEFAULT '',
			visibility TEXT NOT NULL DEFAULT 'visible',
			last_turn_id TEXT NOT NULL DEFAULT '',
			result_summary TEXT NOT NULL DEFAULT '',
			completed_at INTEGER NOT NULL DEFAULT 0,
			archive_after INTEGER NOT NULL DEFAULT 0,
			archived_at INTEGER NOT NULL DEFAULT 0,
			closed_at INTEGER NOT NULL DEFAULT 0,
			terminated_at INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		INSERT INTO work_sessions (work_key, topic_id, title, status, visibility, result_summary, completed_at, created_at, updated_at)
		VALUES
			('legacy-archived', 'web:main/la', 'Old archived', 'archived', 'collapsed', '', 1000, 900, 1000),
			('legacy-failed', 'web:main/lf', 'Old failed', 'failed', 'visible', 'disk full', 1100, 950, 1100);
	`)
	_ = rawDB.Close()
	if err != nil {
		t.Fatalf("seed legacy table: %v", err)
	}

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open migrated db: %v", err)
	}
	defer st.Close()

	// Legacy already-archived row keeps empty Outcome (never guessed).
	la, ok, err := st.GetWorkSession(ctx, "legacy-archived")
	if err != nil || !ok {
		t.Fatalf("GetWorkSession(legacy-archived): ok=%v err=%v", ok, err)
	}
	if la.Status != "archived" || la.Outcome != "" {
		t.Fatalf("expected legacy archived row to have empty outcome, got %+v", la)
	}

	// Legacy failed row archived after upgrade preserves its failed outcome.
	lf, ok, err := st.GetWorkSession(ctx, "legacy-failed")
	if err != nil || !ok {
		t.Fatalf("GetWorkSession(legacy-failed): ok=%v err=%v", ok, err)
	}
	lf.Status = "archived"
	lf.Visibility = "collapsed"
	lf.ArchivedAt = 2000
	saved, err := st.UpsertWorkSession(ctx, lf)
	if err != nil {
		t.Fatalf("archive legacy-failed: %v", err)
	}
	if saved.Status != "archived" || saved.Outcome != "failed" {
		t.Fatalf("expected archived legacy-failed to preserve outcome=failed, got %+v", saved)
	}
}
