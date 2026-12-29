package app

import (
	"context"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// putAcceptance gives a task that reads pending_accept the record it has in real life: without one the plugin is about
// to accept it by itself.
func putAcceptance(t *testing.T, st *store.Store, iterID, taskID string, status store.AcceptanceStatus) {
	t.Helper()
	task, err := st.GetTask(context.Background(), iterID, taskID)
	if err != nil {
		t.Fatalf("GetTask %s: %v", taskID, err)
	}
	if _, _, err := st.CreateAcceptanceRecord(context.Background(), store.AcceptanceRecord{
		IterationID:    iterID,
		TaskID:         taskID,
		AttemptNo:      task.CurrentAttempt,
		PolicyMode:     store.AcceptanceAllConfirm,
		Status:         status,
		DecisionSource: "policy",
		DecidedBy:      "system:acceptance",
		TriggersJSON:   "[]",
		LandingNext:    "",
	}, store.TaskAcceptanceUpdate{}, "acceptance."+string(status), "", "system:acceptance"); err != nil {
		t.Fatalf("CreateAcceptanceRecord %s: %v", taskID, err)
	}
}

// What the plugin is still landing reads pending_accept like what waits for the person, and is not to be put to them.
func TestLandingByItselfIsNotWaitingForThePerson(t *testing.T) {
	a, st := newD2cTestApp(t)
	ctx := context.Background()
	seedD2cIteration(t, st, "iter-l", "Landing")
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-l", ID: "T1", Title: "Being landed", Source: domain.SourceManual, Status: domain.TaskPendingAccept,
	}, "ev-l-t1", "human:owner"); err != nil {
		t.Fatal(err)
	}
	look := func() (inbox int, column string) {
		t.Helper()
		items, err := a.waiting(ctx, st, "iter-l")
		if err != nil {
			t.Fatal(err)
		}
		n := 0
		for _, it := range items["iter-l"] {
			if it.TaskID == "T1" {
				n++
			}
		}
		return n, string(classifyTaskBoardColumn(domain.TaskPendingAccept, items.task("iter-l", "T1")))
	}
	if n, col := look(); n != 0 || col != string(boardColVerifying) {
		t.Fatalf("while it is landed by itself: inbox %d, column %s", n, col)
	}
	putAcceptance(t, st, "iter-l", "T1", store.AcceptanceStatusPendingHuman)
	if n, col := look(); n != 1 || col != string(boardColWaitingHuman) {
		t.Fatalf("once it waits for the person: inbox %d, column %s", n, col)
	}
}
