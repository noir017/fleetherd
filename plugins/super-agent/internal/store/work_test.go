package store

import (
	"context"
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
