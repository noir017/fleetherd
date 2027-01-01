package store

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
)

func TestStorePersistenceAcrossReopen(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "super-agent.db")

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	rec, err := st.UpsertWorkRecord(ctx, WorkRecord{
		ID:      "w-1",
		Title:   "Check nightly backup",
		Status:  "running",
		Summary: "Inspecting backup logs",
		TopicID: "web:main/t1",
		Meta:    json.RawMessage(`{"priority":1}`),
	})
	if err != nil {
		t.Fatalf("UpsertWorkRecord: %v", err)
	}
	if rec.ID != "w-1" || rec.Status != "running" {
		t.Fatalf("unexpected record: %+v", rec)
	}

	if _, err := st.SetCursor(ctx, "events.main", "seq-42", json.RawMessage(`{"source":"chat"}`)); err != nil {
		t.Fatalf("SetCursor: %v", err)
	}

	r1, created1, err := st.RecordReceipt(ctx, Receipt{
		ID:     "rcpt-1",
		Kind:   "delivery",
		Target: "web:main/t1",
		Status: "sent",
		Detail: "delivered summary",
	})
	if err != nil || !created1 || r1.ID != "rcpt-1" {
		t.Fatalf("RecordReceipt 1: got=(%+v, %v, %v)", r1, created1, err)
	}
	r2, created2, err := st.RecordReceipt(ctx, Receipt{
		ID:     "rcpt-1",
		Kind:   "delivery",
		Target: "web:main/t1",
		Status: "duplicate",
	})
	if err != nil || created2 || r2.Status != "sent" {
		t.Fatalf("RecordReceipt duplicate should be idempotent: got=(%+v, %v, %v)", r2, created2, err)
	}

	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Reopen and verify all records survived restart.
	st2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Reopen: %v", err)
	}
	defer st2.Close()

	gotRec, ok, err := st2.GetWorkRecord(ctx, "w-1")
	if err != nil || !ok || gotRec.Summary != "Inspecting backup logs" {
		t.Fatalf("GetWorkRecord after reopen: got=(%+v, %v, %v)", gotRec, ok, err)
	}
	gotCur, ok, err := st2.GetCursor(ctx, "events.main")
	if err != nil || !ok || gotCur.Value != "seq-42" {
		t.Fatalf("GetCursor after reopen: got=(%+v, %v, %v)", gotCur, ok, err)
	}
	receipts, err := st2.ListReceipts(ctx, "delivery", 10)
	if err != nil || len(receipts) != 1 || receipts[0].ID != "rcpt-1" {
		t.Fatalf("ListReceipts after reopen: got=(%+v, %v)", receipts, err)
	}
	counts, err := st2.Counts(ctx)
	if err != nil || counts.WorkRecords != 1 || counts.Cursors != 1 || counts.Receipts != 1 {
		t.Fatalf("Counts after reopen: got=(%+v, %v)", counts, err)
	}
}

func TestWatchLifecycleAndMonotonicCursor(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "super-agent.db")
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	w, created, err := st.UpsertWatch(ctx, WatchRecord{
		TopicID:       "web:main/th-1",
		WorkID:        "work-1",
		Level:         "focus",
		SourceTopicID: "web:main/th-main",
		TopicLink:     "?t=th-1",
		AgentID:       "worker",
		Cwd:           "/tmp/demo",
		Title:         "Demo task",
	})
	if err != nil || !created || w.Status != "active" || w.LastMessageID != 0 {
		t.Fatalf("UpsertWatch: got=(%+v, %v, %v)", w, created, err)
	}

	// Cursor advances monotonically and never decreases.
	w, err = st.UpdateWatchCursor(ctx, "web:main/th-1", 12)
	if err != nil || w.LastMessageID != 12 {
		t.Fatalf("UpdateWatchCursor(12): got=(%+v, %v)", w, err)
	}
	w, err = st.UpdateWatchCursor(ctx, "web:main/th-1", 5)
	if err != nil || w.LastMessageID != 12 {
		t.Fatalf("UpdateWatchCursor(5) should not regress: got=(%+v, %v)", w, err)
	}

	// MarkWatchCompleted transitions active -> completed at most once.
	w, changed, err := st.MarkWatchCompleted(ctx, "web:main/th-1", 15, "report:work-1")
	if err != nil || !changed || w.Status != "completed" || w.LastMessageID != 15 || w.ReportReceipt != "report:work-1" {
		t.Fatalf("MarkWatchCompleted first: got=(%+v, %v, %v)", w, changed, err)
	}
	w2, changed2, err := st.MarkWatchCompleted(ctx, "web:main/th-1", 15, "report:work-1")
	if err != nil || changed2 || w2.Status != "completed" {
		t.Fatalf("MarkWatchCompleted second should be no-op: got=(%+v, %v, %v)", w2, changed2, err)
	}

	// RemoveWatch marks removed while preserving cursor.
	_, _, err = st.UpsertWatch(ctx, WatchRecord{TopicID: "web:main/th-2", Level: "focus", LastMessageID: 7})
	if err != nil {
		t.Fatalf("UpsertWatch th-2: %v", err)
	}
	removedRec, removed, err := st.RemoveWatch(ctx, "web:main/th-2")
	if err != nil || !removed || removedRec.Status != "removed" || removedRec.LastMessageID != 7 {
		t.Fatalf("RemoveWatch: got=(%+v, %v, %v)", removedRec, removed, err)
	}

	counts, err := st.Counts(ctx)
	if err != nil || counts.Watches != 2 {
		t.Fatalf("Counts watches: got=(%+v, %v)", counts, err)
	}
}
