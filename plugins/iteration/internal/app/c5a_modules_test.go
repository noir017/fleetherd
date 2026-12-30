package app

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

func TestC5aRecoveryRPCsAndTriggerRouting(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 18, 0, 0, 0, time.UTC)
	a := New(Options{Now: func() time.Time { return now }})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID: "iter-c5a", Title: "C5a RPC test", Status: domain.IterationRunning, Version: 1,
	}, "evt-iter", "tester"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID: "t-1", IterationID: "iter-c5a", Title: "Task 1", Source: domain.SourceManual, Status: domain.TaskRunning, Version: 1,
	}, "evt-t1", "tester"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, "iter-c5a", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 0, AgentID: "agent-1"},
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "agent-2"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	for _, method := range []string{
		"iteration.recovery.handle-failure",
		"iteration.recovery.reconcile",
		"iteration.recovery.tick",
		"iteration.recovery.get",
		"iteration.recovery.health.list",
		"iteration.recovery.health.record",
		"iteration.recovery.audit.list",
	} {
		if _, ok := handlers[method]; !ok {
			t.Fatalf("missing handler registration for %s", method)
		}
	}

	// 1. Trigger quota failure on agent-1 -> fails over to agent-2
	failRaw, _ := json.Marshal(map[string]any{
		"iterationId": "iter-c5a",
		"taskId":      "t-1",
		"attemptNo":   1,
		"agentId":     "agent-1",
		"cwd":         "/tmp/wt-c5a",
		"signal": map[string]any{
			"turnFailureReason": "limit",
			"errorMessage":      "quota exceeded",
		},
	})
	out, err := handlers["iteration.recovery.handle-failure"](ctx, failRaw)
	if err != nil {
		t.Fatalf("handleFailure RPC: %v", err)
	}
	res := out.(*recovery.HandleFailureResult)
	if res.Action != "handoff" || res.NextCandidate == nil || res.NextCandidate.AgentID != "agent-2" {
		t.Fatalf("expected handoff to agent-2, got %+v", res)
	}

	// 2. Verify health list shows agent-1 in quota_exhausted
	healthOut, err := handlers["iteration.recovery.health.list"](ctx, json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("health.list RPC: %v", err)
	}
	healthItems := healthOut.(map[string]any)["items"].([]store.AgentHealthRecord)
	if len(healthItems) != 1 || healthItems[0].AgentID != store.AgentIn("iter-c5a", "agent-1") {
		t.Fatalf("unexpected health items: %+v", healthItems)
	}

	// 3. Verify events.deliver routes recovery: trigger to RecoveryManager
	trigData, _ := json.Marshal(gatewayplugin.TriggerFiredEventData{
		Key: "recovery:check:iter-c5a",
		Payload: map[string]any{
			"kind":        "recovery_check",
			"iterationId": "iter-c5a",
		},
	})
	deliverRaw, _ := json.Marshal(map[string]any{
		"subscriptionId": "sub-1",
		"events": []map[string]any{
			{
				"id":     "ev-1",
				"source": gatewayplugin.TriggersEventSource,
				"type":   gatewayplugin.TriggerEventFired,
				"data":   json.RawMessage(trigData),
			},
		},
	})
	evOut, err := handlers[gatewayplugin.MethodEventsDeliver](ctx, deliverRaw)
	if err != nil {
		t.Fatalf("events.deliver recovery trigger: %v", err)
	}
	if evOut.(map[string]any)["processed"].(int) != 1 {
		t.Fatalf("expected 1 recovery trigger processed, got %+v", evOut)
	}
}

func TestC5aFailoverPreservesSingleSlotWithC3c(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 19, 0, 0, 0, time.UTC)
	a := New(Options{Now: func() time.Time { return now }})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()

	topics := &fakeC3cTopics{}
	a.mu.Lock()
	a.topics = topics
	a.mu.Unlock()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:             "iter-slot",
		Title:          "Slot continuity test",
		Status:         domain.IterationRunning,
		MaxConcurrency: 2,
		Version:        1,
	}, "evt-iter-slot", "tester"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID: "t-1", IterationID: "iter-slot", Title: "Task 1", Source: domain.SourceManual, Status: domain.TaskQueued, Version: 1,
	}, "evt-t1", "tester"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, "iter-slot", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 0, AgentID: "worker-a"},
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "worker-b"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}
	pr := planreview.NewManager(st)
	prop, err := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-slot", CreatedBy: "human:tester"})
	if err != nil {
		t.Fatalf("ProposeVersion: %v", err)
	}
	if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{IterationID: "iter-slot", VersionNo: prop.Version.VersionNo, HumanActor: "human:tester"}); err != nil {
		t.Fatalf("ApproveVersion: %v", err)
	}

	schedMgr, err := a.SchedulerManager()
	if err != nil {
		t.Fatalf("SchedulerManager: %v", err)
	}
	if _, err := schedMgr.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID: "iter-slot",
		Cwd:         "/tmp/wt-slot",
		GrantID:     "grant-1",
		ScopeID:     "scope-1",
		Purpose:     "work",
	}); err != nil {
		t.Fatalf("SaveDispatchConfig: %v", err)
	}
	wakeRes, err := schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-slot", Reason: "initial"})
	if err != nil || len(wakeRes.Dispatched) != 1 {
		t.Fatalf("initial Wake: res=%+v err=%v", wakeRes, err)
	}

	// Failover worker-a -> worker-b while claim is active.
	recMgr, err := a.RecoveryManager()
	if err != nil {
		t.Fatalf("RecoveryManager: %v", err)
	}
	failRes, err := recMgr.HandleFailure(ctx, recovery.HandleFailureRequest{
		IterationID: "iter-slot",
		TaskID:      "t-1",
		AttemptNo:   1,
		AgentID:     "worker-a",
		Cwd:         "/tmp/wt-slot",
		Signal: recovery.FailureSignal{
			TurnFailureReason: "limit",
			ErrorMessage:      "quota exceeded",
		},
	})
	if err != nil {
		t.Fatalf("HandleFailure: %v", err)
	}
	if failRes.Action != "handoff" || failRes.Dispatched == nil || failRes.Dispatched.AttemptNo != 2 {
		t.Fatalf("expected handoff dispatch attempt 2, got %+v", failRes)
	}

	// Exactly 1 active claim must remain, updated in-place to worker-b / attempt 2.
	claims, err := st.ListActiveDispatchClaims(ctx, "iter-slot")
	if err != nil {
		t.Fatalf("ListActiveDispatchClaims: %v", err)
	}
	if len(claims) != 1 {
		t.Fatalf("expected 1 active claim after failover, got %d (%+v)", len(claims), claims)
	}
	if claims[0].AgentID != "worker-b" || claims[0].AttemptNo != 2 {
		t.Fatalf("expected claim updated to worker-b attempt 2, got %+v", claims[0])
	}

	// Late HandleAttemptFinished for stale attempt #1 must NOT release attempt #2's slot.
	staleRes, err := schedMgr.HandleAttemptFinished(ctx, execution.AttemptFinishedEvent{
		IterationID:   "iter-slot",
		TaskID:        "t-1",
		AttemptNo:     1,
		AgentID:       "worker-a",
		State:         store.SessionStateFailed,
		OutcomeReason: "limit",
	})
	if err != nil {
		t.Fatalf("HandleAttemptFinished stale: %v", err)
	}
	if staleRes.Reason != "stale_attempt_ignored" {
		t.Fatalf("expected stale_attempt_ignored, got %+v", staleRes)
	}
	claimsAfter, err := st.ListActiveDispatchClaims(ctx, "iter-slot")
	if err != nil || len(claimsAfter) != 1 || claimsAfter[0].AttemptNo != 2 {
		t.Fatalf("stale finish corrupted active claim: %+v err=%v", claimsAfter, err)
	}
}

func TestC5aVerificationFailureUsesSameClassificationAndFailover(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 19, 30, 0, 0, time.UTC)
	a := New(Options{Now: func() time.Time { return now }})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()

	topics := &fakeC3cTopics{}
	a.mu.Lock()
	a.topics = topics
	a.mu.Unlock()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-ver",
		Title:            "Verification failover test",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
		MaxConcurrency:   2,
		Version:          1,
	}, "evt-iter-ver", "tester"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID: "t-v1", IterationID: "iter-ver", Title: "Verify me", Source: domain.SourceManual, Status: domain.TaskVerifying, Version: 1,
	}, "evt-tv1", "tester"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, "iter-ver", []domain.RoleCandidate{
		{Role: domain.RoleReviewer, Ordinal: 0, AgentID: "reviewer-1"},
		{Role: domain.RoleReviewer, Ordinal: 1, AgentID: "reviewer-2"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}

	vMgr, err := a.VerificationManager()
	if err != nil {
		t.Fatalf("VerificationManager: %v", err)
	}
	startRes, err := vMgr.StartVerification(ctx, verification.StartVerificationRequest{
		IterationID:         "iter-ver",
		TaskID:              "t-v1",
		Cwd:                 "/tmp/wt-ver",
		GrantID:             "grant-v",
		ScopeID:             "scope-v",
		SkipArtifactRecheck: true,
	})
	if err != nil || startRes.Run == nil || startRes.Run.AgentID != "reviewer-1" {
		t.Fatalf("StartVerification: res=%+v err=%v", startRes, err)
	}

	// Deliver a topic.turn.ended failure with failureReason=limit for reviewer-1's topic.
	turnData, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
		TopicID:       startRes.Run.TopicID,
		TurnID:        "turn-v1",
		Status:        gatewayplugin.TopicTurnStatusFailed,
		FailureReason: "limit",
		Error:         "quota exceeded",
	})
	turnEnded(a, turnData)
	if err := vMgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		ID:     "ev-vfail-1",
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicTurnEnded,
		Object: startRes.Run.TopicID,
		Data:   turnData,
	}); err != nil {
		t.Fatalf("HandleTopicEvent: %v", err)
	}

	// reviewer-1 should be recorded in agent_health as quota_exhausted.
	h, err := st.GetAgentHealth(ctx, store.AgentIn("iter-ver", "reviewer-1"))
	if err != nil {
		t.Fatalf("GetAgentHealth(reviewer-1): %v", err)
	}
	if h.Status != "quota_exhausted" {
		t.Fatalf("expected reviewer-1 quota_exhausted, got %+v", h)
	}

	// A second verification run should have been handed off to reviewer-2 without creating worker claims.
	runs, err := vMgr.ListRuns(ctx, "iter-ver", "t-v1")
	if err != nil {
		t.Fatalf("ListRuns: %v", err)
	}
	if len(runs) != 2 || runs[1].AgentID != "reviewer-2" {
		t.Fatalf("expected failover verification run #2 on reviewer-2, got %+v", runs)
	}
	claims, err := st.ListActiveDispatchClaims(ctx, "iter-ver")
	if err != nil || len(claims) != 0 {
		t.Fatalf("reviewer failover must not occupy worker dispatch slots, got %+v err=%v", claims, err)
	}
}
