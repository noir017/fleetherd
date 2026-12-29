package runprofile

import (
	"context"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// E1a #7: Explore reports noMoreWork while tasks are still in flight; once those tasks settle,
// the periodic sweep re-evaluates and completes the iteration without calling the manager again.
func TestExploreExhaustedMidFlightCompletesOnceTasksSettle(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	settled := false
	h.profMgr.settled = func(context.Context, string, string) (bool, error) { return settled, nil }

	seedDraftIteration(t, ctx, h.st, "it-exp", "find improvements", true)
	addTask(t, ctx, h.st, "it-exp", "T1", domain.SourceExplore, domain.TaskQueued)
	addTask(t, ctx, h.st, "it-exp", "T2", domain.SourceExplore, domain.TaskQueued)

	if _, err := h.profMgr.ApplyPreset(ctx, "it-exp", PresetExplore, nil); err != nil {
		t.Fatalf("ApplyPreset explore: %v", err)
	}
	if _, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "it-exp", Actor: "human:alice"}); err != nil {
		t.Fatalf("StartIteration: %v", err)
	}

	// Both T1 and T2 are now running (in-flight). Simulate manager returning noMoreWork during that time.
	if _, err := h.st.UpsertManagerSession(ctx, store.ManagerSession{
		IterationID:             "it-exp",
		TopicID:                 "mgr-topic",
		TopicKey:                "iter:it-exp:main",
		AgentID:                 "mgr-a",
		ExploreConsecutiveEmpty: 1,
	}); err != nil {
		t.Fatalf("UpsertManagerSession: %v", err)
	}
	exploreBefore := h.planner.exploreCalls

	// While T1 and T2 are still running, sweep must stay active and NOT invoke explore again.
	evActive, err := h.profMgr.Evaluate(ctx, "it-exp", "sweep")
	if err != nil || evActive.Completed || evActive.RuntimeState != StateActive {
		t.Fatalf("while running: got %+v err=%v, want active/not completed", evActive, err)
	}
	if h.planner.exploreCalls != exploreBefore {
		t.Fatalf("exhausted explore should not invoke manager again, calls=%d before=%d", h.planner.exploreCalls, exploreBefore)
	}

	// T1 accepted, T2 still pending_accept (unsettled) -> still active, must not complete yet.
	finishTask(t, ctx, h.st, "it-exp", "T1", domain.TaskAccepted)
	finishTask(t, ctx, h.st, "it-exp", "T2", domain.TaskPendingAccept)
	evUnsettled, err := h.profMgr.Evaluate(ctx, "it-exp", "sweep")
	if err != nil || evUnsettled.Completed || evUnsettled.RuntimeState != StateActive {
		t.Fatalf("while unsettled: got %+v err=%v, want active/not completed", evUnsettled, err)
	}

	// Both settled and accepted -> next sweep completes with explore_exhausted and zero extra manager calls.
	settled = true
	finishTask(t, ctx, h.st, "it-exp", "T2", domain.TaskAccepted)
	evDone, err := h.profMgr.Evaluate(ctx, "it-exp", "sweep")
	if err != nil || !evDone.Completed || evDone.Summary == nil || evDone.Summary.StopReason != StopReasonExploreExhausted {
		t.Fatalf("after settle: got %+v err=%v, want completed explore_exhausted", evDone, err)
	}
	if h.planner.exploreCalls != exploreBefore {
		t.Fatalf("completion must not re-invoke manager, calls=%d before=%d", h.planner.exploreCalls, exploreBefore)
	}
	it, err := h.st.GetIteration(ctx, "it-exp")
	if err != nil || it.Status != domain.IterationCompleted {
		t.Fatalf("iteration status = %v err=%v, want completed", it.Status, err)
	}
}

// When ExploreMaxEmptyPasses > 1, backoff skip reason "explore_backoff_active" puts the iteration to sleep
// with NextWakeAt set, and once consecutive empty passes reach the threshold, sweep completes it.
func TestExploreBackoffSleepThenExhaustedCompletes(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	h := newHarness(t, now)

	seedDraftIteration(t, ctx, h.st, "it-exp2", "find more", true)
	if _, err := h.profMgr.ApplyPreset(ctx, "it-exp2", PresetExplore, &ProfileOverrides{
		Stop: &StopConfig{WhenExploreExhausted: true, ExploreMaxEmptyPasses: 2},
	}); err != nil {
		t.Fatalf("ApplyPreset: %v", err)
	}
	if _, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "it-exp2", Actor: "human:alice"}); err != nil {
		t.Fatalf("StartIteration: %v", err)
	}

	wakeAt := now.Add(5 * time.Minute).UnixMilli()
	h.planner.onExplore = func(_ context.Context, req planner.TriggerRequest) (planner.TriggerResult, error) {
		return planner.TriggerResult{
			IterationID:   req.IterationID,
			RunKind:       planner.RunKindExplore,
			Invoked:       false,
			SkipReason:    "explore_backoff_active",
			NextAllowedAt: wakeAt,
		}, nil
	}
	if _, err := h.st.UpsertManagerSession(ctx, store.ManagerSession{
		IterationID:             "it-exp2",
		TopicID:                 "mgr-topic",
		TopicKey:                "iter:it-exp2:main",
		AgentID:                 "mgr-a",
		ExploreConsecutiveEmpty: 1,
		ExploreNextAllowedAt:    wakeAt,
	}); err != nil {
		t.Fatalf("UpsertManagerSession: %v", err)
	}

	evSleep, err := h.profMgr.Evaluate(ctx, "it-exp2", "sweep")
	if err != nil || evSleep.Completed || evSleep.RuntimeState != StateSleeping || evSleep.WaitReason != "explore_backoff" || evSleep.NextWakeAt != wakeAt {
		t.Fatalf("expected sleeping with explore_backoff and nextWakeAt=%d, got %+v err=%v", wakeAt, evSleep, err)
	}

	// Second consecutive empty pass reaches threshold -> next sweep completes.
	sess, err := h.st.GetManagerSession(ctx, "it-exp2")
	if err != nil {
		t.Fatalf("GetManagerSession: %v", err)
	}
	sess.ExploreConsecutiveEmpty = 2
	if _, err := h.st.SaveManagerSession(ctx, sess); err != nil {
		t.Fatalf("SaveManagerSession 2: %v", err)
	}
	evDone, err := h.profMgr.Evaluate(ctx, "it-exp2", "sweep")
	if err != nil || !evDone.Completed || evDone.Summary == nil || evDone.Summary.StopReason != StopReasonExploreExhausted {
		t.Fatalf("expected completed explore_exhausted, got %+v err=%v", evDone, err)
	}
}
