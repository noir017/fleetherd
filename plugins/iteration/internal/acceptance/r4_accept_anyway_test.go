package acceptance

import (
	"context"
	"errors"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type r4StubPreAcceptHook struct {
	allow  bool
	detail string
	calls  int
}

func (h *r4StubPreAcceptHook) Name() string { return "r4-pre-merge-check" }
func (h *r4StubPreAcceptHook) BeforeAccept(_ context.Context, _ PreAcceptRequest) (PreAcceptResult, error) {
	h.calls++
	if !h.allow {
		return PreAcceptResult{Allowed: false, Reason: "check_failed", Detail: h.detail}, nil
	}
	return PreAcceptResult{Allowed: true, Detail: "checks passed"}, nil
}

func TestR4HumanAcceptAnywayRequiresReasonAndRunsLandingChecks(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, t.TempDir(), store.Options{})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-override",
		Title:            "Override Test",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
	}, "ev-iter-ov", "human:alice")
	if err != nil {
		t.Fatalf("create iteration: %v", err)
	}

	task, _, err := st.CreateTask(ctx, domain.Task{
		ID:             "t-rejected",
		IterationID:    "iter-override",
		Title:          "Rejected by reviewer",
		Kind:           domain.TaskKindComplete,
		Status:         domain.TaskBlocked,
		CurrentAttempt: 2,
		WaitReason:     "rework budget exhausted after reviewer rejection",
		Source:         domain.SourceManual,
	}, "ev-task-ov", "human:alice")
	if err != nil {
		t.Fatalf("create task: %v", err)
	}

	woke := false
	mgr := NewManager(Dependencies{
		Store: st,
		WakeDownstream: func(_ context.Context, iterID, taskID, _ string) {
			if iterID == "iter-override" && taskID == task.ID {
				woke = true
			}
		},
	})
	hook := &r4StubPreAcceptHook{allow: false, detail: "unit tests failed"}
	mgr.RegisterPreAcceptHook(hook)

	// 1. Missing reason -> rejected with ErrReasonRequired.
	if _, err := mgr.HumanAccept(ctx, HumanAcceptRequest{
		IterationID:         "iter-override",
		TaskID:              task.ID,
		Actor:               "human:alice",
		SkipArtifactRecheck: true,
	}); !errors.Is(err, ErrReasonRequired) {
		t.Fatalf("expected ErrReasonRequired without reason, got %v", err)
	}

	// 2. Non-human actor -> rejected with ErrHumanActorRequired.
	if _, err := mgr.HumanAccept(ctx, HumanAcceptRequest{
		IterationID:         "iter-override",
		TaskID:              task.ID,
		Actor:               "worker:bot",
		Reason:              "looks fine",
		SkipArtifactRecheck: true,
	}); !errors.Is(err, ErrHumanActorRequired) {
		t.Fatalf("expected ErrHumanActorRequired for non-human, got %v", err)
	}

	// 3. Pre-merge landing check fails -> MUST NOT accept!
	if _, err := mgr.HumanAccept(ctx, HumanAcceptRequest{
		IterationID:         "iter-override",
		TaskID:              task.ID,
		Actor:               "human:alice",
		Reason:              "reviewer misread spec",
		SkipArtifactRecheck: true,
	}); !errors.Is(err, ErrLandingFailed) {
		t.Fatalf("expected ErrLandingFailed when pre-merge check fails, got %v", err)
	}
	if hook.calls != 1 {
		t.Fatalf("expected pre-accept hook to run once, ran %d times", hook.calls)
	}
	afterFail, _ := st.GetTask(ctx, "iter-override", task.ID)
	if afterFail.Status == domain.TaskAccepted {
		t.Fatalf("task must NOT be accepted when pre-merge check fails")
	}

	// 4. Pre-merge landing check passes -> accepts anyway, records actor & reason, wakes downstream.
	hook.allow = true
	res, err := mgr.HumanAccept(ctx, HumanAcceptRequest{
		IterationID:          "iter-override",
		TaskID:               task.ID,
		Actor:                "human:alice",
		Reason:               "reviewer misread spec",
		OverrideVerification: true,
		SkipArtifactRecheck:  true,
	})
	if err != nil {
		t.Fatalf("HumanAccept override failed: %v", err)
	}
	if !res.Accepted || res.Task.Status != domain.TaskAccepted {
		t.Fatalf("expected accepted task, got %+v", res)
	}
	if res.Record.DecisionSource != "human_override_accept" || res.Record.DecidedBy != "human:alice" || res.Record.Reason != "reviewer misread spec" {
		t.Fatalf("unexpected acceptance record: %+v", res.Record)
	}
	if !woke {
		t.Fatalf("expected downstream wake after override accept")
	}
}
