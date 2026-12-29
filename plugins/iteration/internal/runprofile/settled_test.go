package runprofile

import (
	"context"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

func startChecklist(t *testing.T, h *testHarness, tasks ...string) {
	t.Helper()
	ctx := context.Background()
	seedDraftIteration(t, ctx, h.st, "it", "", false)
	for _, id := range tasks {
		addTask(t, ctx, h.st, "it", id, domain.SourceManual, domain.TaskQueued)
	}
	if _, err := h.profMgr.ApplyPreset(ctx, "it", PresetChecklist, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "it", Actor: "human:alice"}); err != nil {
		t.Fatal(err)
	}
}

// Two lanes: what became ready goes into the free one while the other still works.
func TestEvaluateFillsAFreeSlotBesideALongTask(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	startChecklist(t, h, "T1", "T2", "T3")
	if n := h.starter.Count(); n != 2 {
		t.Fatalf("started %d, want 2", n)
	}
	finishTask(t, ctx, h.st, "it", "T1", domain.TaskAccepted)
	res, err := h.profMgr.Evaluate(ctx, "it", "sweep")
	if err != nil || res.DispatchedCount != 1 || h.starter.Count() != 3 {
		t.Fatalf("dispatched %d, started %d, %v; want T3 beside T2", res.DispatchedCount, h.starter.Count(), err)
	}
}

// A failure nobody has decided about yet, or a landing under way, does not end the iteration.
func TestEvaluateDoesNotCompleteOverAnUnsettledTask(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	settled := false
	h.profMgr.settled = func(context.Context, string, string) (bool, error) { return settled, nil }
	startChecklist(t, h, "T1")
	finishTask(t, ctx, h.st, "it", "T1", domain.TaskFailed)
	if res, err := h.profMgr.Evaluate(ctx, "it", "sweep"); err != nil || res.Completed || res.RuntimeState != StateActive {
		t.Fatalf("unsettled: %+v, %v", res, err)
	}
	settled = true
	if res, err := h.profMgr.Evaluate(ctx, "it", "sweep"); err != nil || !res.Completed {
		t.Fatalf("settled: %+v, %v", res, err)
	}
}
