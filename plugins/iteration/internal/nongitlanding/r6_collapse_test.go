package nongitlanding

import (
	"context"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestReviewSessionAutoCollapseRespectsDelay(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	iterID := "iter-r6-review-collapse"
	h.seedIterationAndTasks(t, iterID, store.WorkspaceModeSharedDir)

	delay30 := 30
	if _, err := h.mgr.SetCollapsePolicy(ctx, SetCollapsePolicyInput{
		IterationID:  iterID,
		DelaySeconds: &delay30,
		Actor:        "human:alice",
	}); err != nil {
		t.Fatalf("SetCollapsePolicy: %v", err)
	}

	// Seed a finished verification run with a topicId.
	run, _, err := h.st.CreateVerificationRun(ctx, store.VerificationRun{
		IterationID:     iterID,
		TaskID:          "T1",
		AttemptNo:       1,
		AgentID:         "reviewer-1",
		TopicKey:        "verify:r6:1",
		OpenOperationID: "open:r6:1",
		Outcome:         store.VerificationRunning,
		ControlStatus:   "active",
	}, "ev-vr-1", "test")
	if err != nil {
		t.Fatalf("CreateVerificationRun: %v", err)
	}
	if _, err := h.st.BindVerificationTopic(ctx, iterID, "T1", run.VerificationNo, "topic-review-1", "turn-1", "ev-bind", "test"); err != nil {
		t.Fatalf("BindVerificationTopic: %v", err)
	}
	if _, _, err := h.st.RecordVerificationVerdict(ctx, store.RecordVerificationVerdictInput{
		IterationID:    iterID,
		TaskID:         "T1",
		VerificationNo: run.VerificationNo,
		VerdictID:      "vrd-1",
		Outcome:        store.VerificationPassed,
		Summary:        "looks good",
		EvidenceJSON:   "[]",
		FindingsJSON:   "[]",
		Actor:          "agent:reviewer-1",
	}); err != nil {
		t.Fatalf("RecordVerificationVerdict: %v", err)
	}

	// First sweep schedules the review session as pending (not yet due).
	res1, err := h.mgr.SweepDueCollapses(ctx, iterID)
	if err != nil {
		t.Fatalf("SweepDueCollapses(early): %v", err)
	}
	if len(res1.Collapsed) != 0 || len(h.topics.closedTopics) != 0 {
		t.Fatalf("expected review session not collapsed before delay, got %+v closed=%v", res1, h.topics.closedTopics)
	}
	stPending, err := h.st.GetSessionCollapseState(ctx, iterID, "T1", -run.VerificationNo)
	if err != nil || stPending.Status != store.SessionCollapseStatusPending {
		t.Fatalf("expected pending review collapse state, got %+v err=%v", stPending, err)
	}

	// Advance clock past delay -> review session collapses.
	h.now = h.now.Add(40 * time.Second)
	res2, err := h.mgr.SweepDueCollapses(ctx, iterID)
	if err != nil {
		t.Fatalf("SweepDueCollapses(due): %v", err)
	}
	if len(res2.Collapsed) != 1 || res2.Collapsed[0].TopicID != "topic-review-1" {
		t.Fatalf("expected review session collapsed, got %+v", res2)
	}
}
