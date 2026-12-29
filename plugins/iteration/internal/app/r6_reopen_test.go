package app

import (
	"context"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestReopenAcceptedTaskOnCompletedIterationResumesIteration(t *testing.T) {
	ctx := context.Background()
	a, reg := newTestViewApp(t)
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:        "iter-r6-reopen",
		Title:     "Completed iter reopen",
		Direction: "Verify reopening task on completed iteration",
		Status:    domain.IterationRunning,
	}, "ev-r6-reopen-create", "human"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID: "T1", IterationID: "iter-r6-reopen", Title: "First", Source: domain.SourceManual, Status: domain.TaskAccepted,
	}, "ev-r6-t1", "human"); err != nil {
		t.Fatalf("CreateTask T1: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID: "T2", IterationID: "iter-r6-reopen", Title: "Second", Source: domain.SourceManual, Status: domain.TaskAccepted,
	}, "ev-r6-t2", "human"); err != nil {
		t.Fatalf("CreateTask T2: %v", err)
	}
	if _, err := dag.ApplyUpdate(ctx, st, "iter-r6-reopen", dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}},
	}, "ev-r6-e1", "human"); err != nil {
		t.Fatalf("dag.ApplyUpdate: %v", err)
	}
	if _, _, err := st.SaveCompletionSummaryAndComplete(ctx, store.CompletionSummaryRecord{
		IterationID: "iter-r6-reopen",
		StopReason:  "all_done",
		SummaryText: "all done",
	}, "plugin:iteration"); err != nil {
		t.Fatalf("SaveCompletionSummaryAndComplete: %v", err)
	}

	t1, err := st.GetTask(ctx, "iter-r6-reopen", "T1")
	if err != nil {
		t.Fatalf("GetTask T1: %v", err)
	}
	out := mustCallViewJSON(t, reg, "ui.iteration.task.reopen", map[string]any{
		"iterationId":     "iter-r6-reopen",
		"taskId":          "T1",
		"expectedVersion": t1.Version,
		"reason":          "once more",
	})
	if out["task"].(map[string]any)["status"] != "reopened" {
		t.Fatalf("expected T1 reopened, got %v", out["task"])
	}
	itAfter, err := st.GetIteration(ctx, "iter-r6-reopen")
	if err != nil {
		t.Fatalf("GetIteration: %v", err)
	}
	if itAfter.Status != domain.IterationRunning {
		t.Fatalf("expected iteration reopened to running, got %s", itAfter.Status)
	}
	t2After, err := st.GetTask(ctx, "iter-r6-reopen", "T2")
	if err != nil || !t2After.NeedsRecheck {
		t.Fatalf("expected downstream T2 marked needs_recheck, got %+v err=%v", t2After, err)
	}
}
