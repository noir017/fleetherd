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
