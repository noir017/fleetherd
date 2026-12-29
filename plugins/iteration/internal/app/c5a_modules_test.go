package app

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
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
	if len(healthItems) != 1 || healthItems[0].AgentID != "agent-1" {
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
