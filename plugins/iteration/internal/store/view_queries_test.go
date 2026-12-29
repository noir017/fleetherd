package store_test

import (
	"context"
	"database/sql"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

func TestListAndGetIterationSummaries(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	empty, err := st.ListIterationSummaries(ctx, "")
	if err != nil {
		t.Fatalf("ListIterationSummaries(empty): %v", err)
	}
	if len(empty) != 0 {
		t.Fatalf("expected 0 iterations, got %d", len(empty))
	}

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:                     "iter-draft",
		Title:                  "Draft Iter",
		Status:                 domain.IterationDraft,
		MaxConcurrency:         2,
		ManagerDailyTokenLimit: 10000,
		WorkerDailyTokenLimit:  50000,
	}, "ev-c1", "human:owner"); err != nil {
		t.Fatalf("CreateIteration draft: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:                     "iter-run",
		Title:                  "Active Iter",
		Direction:              "Ship D1a cleanly",
		Status:                 domain.IterationRunning,
		MaxConcurrency:         3,
		ManagerDailyTokenLimit: 20000,
		WorkerDailyTokenLimit:  100000,
	}, "ev-c2", "human:owner"); err != nil {
		t.Fatalf("CreateIteration run: %v", err)
	}

	statuses := []struct {
		id     string
		status domain.TaskStatus
	}{
		{"T1", domain.TaskRunning},
		{"T2", domain.TaskVerifying},
		{"T3", domain.TaskPendingApproval},
		{"T4", domain.TaskPendingAccept},
		{"T5", domain.TaskBlocked},
		{"T6", domain.TaskReopened},
		{"T7", domain.TaskQueued},
		{"T8", domain.TaskAccepted},
		{"T9", domain.TaskFailed},
	}
	for _, tc := range statuses {
		if _, _, err := st.CreateTask(ctx, domain.Task{
			IterationID: "iter-run",
			ID:          tc.id,
			Title:       "Task " + tc.id,
			Source:      domain.SourceManual,
			Status:      tc.status,
		}, "ev-task-"+tc.id, "human:owner"); err != nil {
			t.Fatalf("CreateTask %s: %v", tc.id, err)
		}
	}

	dayKey := st.TodayDayKey()
	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-run",
		Scope:          domain.UsageScopeManager,
		DayKey:         dayKey,
		TotalTokens:    1500,
		IdempotencyKey: "u-mgr-1",
	}); err != nil {
		t.Fatalf("RecordUsage manager: %v", err)
	}
	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-run",
		Scope:          domain.UsageScopeWorker,
		DayKey:         dayKey,
		TotalTokens:    4000,
		IdempotencyKey: "u-wrk-1",
	}); err != nil {
		t.Fatalf("RecordUsage worker: %v", err)
	}
	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-run",
		Scope:          domain.UsageScopeReviewer,
		DayKey:         dayKey,
		TotalTokens:    500,
		IdempotencyKey: "u-rev-1",
	}); err != nil {
		t.Fatalf("RecordUsage reviewer: %v", err)
	}
	// Yesterday's usage must not be counted in today's summary.
	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-run",
		Scope:          domain.UsageScopeWorker,
		DayKey:         "2000-01-01",
		TotalTokens:    99999,
		IdempotencyKey: "u-old-1",
	}); err != nil {
		t.Fatalf("RecordUsage old: %v", err)
	}

	list, err := st.ListIterationSummaries(ctx, dayKey)
	if err != nil {
		t.Fatalf("ListIterationSummaries: %v", err)
	}
	if len(list) != 2 {
		t.Fatalf("expected 2 iterations, got %d", len(list))
	}
	// Running must sort before draft.
	if list[0].ID != "iter-run" || list[1].ID != "iter-draft" {
		t.Fatalf("unexpected sort order: got [%s, %s]", list[0].ID, list[1].ID)
	}
	got := list[0]
	if got.ActiveCount != 2 || got.WaitingHumanCount != 4 || got.QueuedCount != 1 || got.DoneCount != 1 || got.FailedCount != 1 || got.TotalCount != 9 {
		t.Fatalf("unexpected counts: %+v", got)
	}
	if got.TodayUsage.ManagerTokens != 1500 || got.TodayUsage.WorkerTokens != 4000 || got.TodayUsage.ReviewerTokens != 500 || got.TodayUsage.TotalTokens != 6000 {
		t.Fatalf("unexpected usage: %+v", got.TodayUsage)
	}

	single, err := st.GetIterationSummary(ctx, "iter-run", dayKey)
	if err != nil {
		t.Fatalf("GetIterationSummary: %v", err)
	}
	if single.ID != "iter-run" || single.ActiveCount != 2 || single.TodayUsage.TotalTokens != 6000 {
		t.Fatalf("unexpected single summary: %+v", single)
	}

	if _, err := st.GetIterationSummary(ctx, "missing", dayKey); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing iteration, got %v", err)
	}
}

func TestStoreOnChangeAndEventsSince(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	var hits atomic.Int32
	unsub := st.OnChange(func() {
		hits.Add(1)
	})
	defer unsub()

	// Rolled-back transaction must NOT notify listeners.
	_ = st.WithTx(ctx, func(_ *sql.Tx) error {
		return errors.New("abort")
	})
	if hits.Load() != 0 {
		t.Fatalf("expected 0 notifications on rollback, got %d", hits.Load())
	}

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:    "iter-1",
		Title: "One",
	}, "ev-1", "human:owner"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 notification after commit, got %d", hits.Load())
	}

	seq, err := st.LatestEventSeq(ctx)
	if err != nil || seq <= 0 {
		t.Fatalf("LatestEventSeq: seq=%d err=%v", seq, err)
	}
	evs, err := st.ListEventsSince(ctx, 0, 10)
	if err != nil || len(evs) != 1 || evs[0].Seq != seq {
		t.Fatalf("ListEventsSince: len=%d err=%v", len(evs), err)
	}

	unsub()
	if _, err := st.AppendEvent(ctx, domain.Event{
		EventID:     "ev-2",
		IterationID: "iter-1",
		Kind:        "test.ping",
	}); err != nil {
		t.Fatalf("AppendEvent: %v", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected no notification after unsub, got %d", hits.Load())
	}
}
