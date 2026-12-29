package ingest_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/ingest"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func setupStoreWithIter(t *testing.T) *store.Store {
	t.Helper()
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "files")
	st, err := store.Open(ctx, dir, store.Options{Now: func() time.Time { return time.UnixMilli(1_700_000_000_000) }})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:    "iter-import",
		Title: "Import Test",
	}, "ev-init", "user"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	return st
}

// I03: manual & batch import preserves source/originator/rawRequest/stable ID; re-import does not duplicate.
func TestBatchImportAndDedup(t *testing.T) {
	ctx := context.Background()
	st := setupStoreWithIter(t)

	items := []ingest.TaskInput{
		{
			ID:         "I01",
			Title:      "Plugin skeleton",
			Kind:       domain.TaskKindComplete,
			Source:     domain.SourceManual,
			RawRequest: "Build Go plugin skeleton",
			Originator: "operator",
			DedupKey:   "manual:I01",
			Priority:   10,
		},
		{
			Title:      "Break down auth flow",
			Kind:       domain.TaskKindRequirement,
			Source:     domain.SourceManual,
			RawRequest: "Need auth breakdown",
			Originator: "operator",
			DedupKey:   "manual:req-auth",
		},
	}

	res1, err := ingest.BatchImport(ctx, st, ingest.ImportRequest{
		IterationID: "iter-import",
		Actor:       "operator",
		EventPrefix: "imp-1",
		Items:       items,
	})
	if err != nil {
		t.Fatalf("BatchImport 1: %v", err)
	}
	if len(res1.Created) != 2 || len(res1.Skipped) != 0 {
		t.Fatalf("first import = (%d created, %d skipped), want (2, 0)", len(res1.Created), len(res1.Skipped))
	}
	if res1.Created[0].ID != "I01" || res1.Created[0].Originator != "operator" || res1.Created[0].RawRequest != "Build Go plugin skeleton" {
		t.Fatalf("unexpected task 0: %+v", res1.Created[0])
	}
	if res1.Created[1].Kind != domain.TaskKindRequirement || res1.Created[1].ID == "" {
		t.Fatalf("unexpected task 1: %+v", res1.Created[1])
	}

	// Re-importing the exact same batch must create 0 new tasks and emit 0 new events.
	eventsBefore, err := st.ListEvents(ctx, "iter-import", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	res2, err := ingest.BatchImport(ctx, st, ingest.ImportRequest{
		IterationID: "iter-import",
		Actor:       "operator",
		EventPrefix: "imp-2",
		Items:       items,
	})
	if err != nil {
		t.Fatalf("BatchImport 2: %v", err)
	}
	if len(res2.Created) != 0 || len(res2.Skipped) != 2 {
		t.Fatalf("re-import = (%d created, %d skipped), want (0, 2)", len(res2.Created), len(res2.Skipped))
	}
	eventsAfter, err := st.ListEvents(ctx, "iter-import", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(eventsAfter) != len(eventsBefore) {
		t.Fatalf("re-import emitted %d extra events, want 0", len(eventsAfter)-len(eventsBefore))
	}
}

// I03 failure/rejection: error lines are locatable, external callers cannot spoof manual, and batch is atomic.
func TestBatchImportErrorLocalizationAndSpoofRejection(t *testing.T) {
	ctx := context.Background()
	st := setupStoreWithIter(t)

	_, err := ingest.BatchImport(ctx, st, ingest.ImportRequest{
		IterationID:  "iter-import",
		CallerSource: domain.SourceExternal,
		Actor:        "other-plugin",
		Items: []ingest.TaskInput{
			{Line: 1, ID: "OK-1", Title: "Valid external", Source: domain.SourceExternal},
			{Line: 2, ID: "BAD-2", Title: "   ", Source: domain.SourceExternal},
			{Line: 3, ID: "bad id!", Title: "Invalid ID chars", Source: domain.SourceExternal},
			{Line: 4, ID: "SPOOF-4", Title: "Spoof manual", Source: domain.SourceManual},
			{Line: 5, ID: "OK-1", Title: "Duplicate in batch", Source: domain.SourceExternal},
		},
	})
	var bErr *ingest.BatchValidationError
	if !errors.As(err, &bErr) {
		t.Fatalf("expected *BatchValidationError, got %v", err)
	}
	if len(bErr.Errors) != 4 {
		t.Fatalf("expected 4 row errors, got %d: %+v", len(bErr.Errors), bErr.Errors)
	}
	wantLines := []int{2, 3, 4, 5}
	for i, want := range wantLines {
		if bErr.Errors[i].Line != want {
			t.Fatalf("error[%d].Line = %d, want %d (err=%+v)", i, bErr.Errors[i].Line, want, bErr.Errors[i])
		}
	}

	// Atomicity: even line 1 must not have been written.
	tasks, err := st.ListTasks(ctx, "iter-import")
	if err != nil || len(tasks) != 0 {
		t.Fatalf("expected 0 tasks persisted after invalid batch, got %d (err=%v)", len(tasks), err)
	}

	// JSONL line localization.
	_, err = ingest.ParseJSONLines("{\"id\":\"A\",\"title\":\"ok\"}\nnot-json\n{\"id\":\"B\",\"title\":\"ok\"}")
	if !errors.As(err, &bErr) || len(bErr.Errors) != 1 || bErr.Errors[0].Line != 2 {
		t.Fatalf("expected line 2 json error, got %v", err)
	}
}
